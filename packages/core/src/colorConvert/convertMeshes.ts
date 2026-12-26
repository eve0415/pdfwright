import type { ColorSource, ColorTransform } from '../color/createColorTransform.ts';
import type { LoadedDocument } from '../document/loadDocument.ts';
import type { PdfFunctionReader } from '../function/pdfFunction.ts';
import type { PdfStream } from '../object/objectValues.ts';
import type { PdfDirectObject, PdfObject, PdfReference } from '../object/pdfObject.ts';
import type { StreamBytes } from '../object/streamBytes.ts';
import type { ResourceVisit } from '../resourceGraph/walkResources.ts';
import type { MeshSampleOptions } from './meshSamples.ts';
import type { RewriteColorOptions } from './rewriteContent.ts';
import type { ConvertedCmykFunction } from './stitchCmykFunction.ts';

import { internalsOf } from '../document/documentInternals.ts';
import { ValidationError } from '../error/validationError.ts';
import { decodedData } from '../filter/readStream.ts';
import { deflateZlib } from '../flate/deflate.ts';
import { pdfFunctionReader } from '../function/pdfFunction.ts';
import { PdfDictionaryEntries } from '../object/pdfDictionaryEntries.ts';
import { pdfArray, pdfName, pdfReal } from '../object/pdfObject.ts';
import { memoryStreamBytes } from '../object/streamBytes.ts';
import { walkResources } from '../resourceGraph/walkResources.ts';

import { conversionTransform } from './conversionTransforms.ts';
import { deleteDiscarded, discardedFunctionObjects } from './discardedObjects.ts';
import { convertMeshSamples } from './meshSamples.ts';
import { subdivideMesh } from './meshSubdivision.ts';
import { checkConversionRefusals } from './preflight.ts';
import { sampleCmykFunction } from './sampleCmykFunction.ts';
import { resolveSourceSpace } from './sourceSpace.ts';
import { stitchCmykFunction, writeCmykFunction } from './stitchCmykFunction.ts';

export interface MeshConversionReport {
  readonly meshes: number;
  readonly approximations: ReadonlyArray<{
    readonly shading: PdfReference;
    readonly kind: 'mesh-interpolation' | 'function-sampling';
    readonly cappedTriangles?: number;
  }>;
}

interface MeshScan {
  readonly document: LoadedDocument;
  readonly options: RewriteColorOptions;
  readonly plans: Map<number, MeshPlan>;
}

interface MeshPlan {
  readonly reference: PdfReference;
  readonly shading: PdfStream;
  readonly data: StreamBytes;
  readonly decode: PdfDirectObject;
  readonly background: PdfDirectObject | undefined;
  readonly discarded: ReadonlyArray<PdfReference>;
  readonly function: ConvertedCmykFunction | undefined;
  readonly outputComponentBits: number | undefined;
  readonly outputCoordinateBits: number | undefined;
  readonly outputType: 4 | undefined;
  readonly triangles: number | undefined;
  readonly cappedTriangles: number | undefined;
}

interface EncodedMesh {
  readonly data: Uint8Array;
  readonly outputComponentBits: number;
  readonly outputCoordinateBits: number | undefined;
  readonly outputType: 4 | undefined;
  readonly triangles: number | undefined;
  readonly cappedTriangles: number | undefined;
}

const SHADING = pdfName('Shading').bytes;
const PATTERN = pdfName('Pattern').bytes;
const PATTERN_TYPE = pdfName('PatternType').bytes;
const SHADING_TYPE = pdfName('ShadingType').bytes;
const COLOR_SPACE = pdfName('ColorSpace').bytes;
const BITS_PER_COORDINATE = pdfName('BitsPerCoordinate').bytes;
const BITS_PER_COMPONENT = pdfName('BitsPerComponent').bytes;
const BITS_PER_FLAG = pdfName('BitsPerFlag').bytes;
const VERTICES_PER_ROW = pdfName('VerticesPerRow').bytes;
const DECODE = pdfName('Decode').bytes;
const BACKGROUND = pdfName('Background').bytes;
const FILTER = pdfName('Filter').bytes;
const DECODE_PARMS = pdfName('DecodeParms').bytes;
const FUNCTION = pdfName('Function').bytes;
const MAX_MESH_WORKING_BYTES = 4 * 1024 * 1024;

const invalid = (detail: string): never => {
  throw new ValidationError(detail, 'color-space');
};

const integer = (value: PdfDirectObject | undefined, name: string): number => {
  if (value?.kind !== 'integer' || !Number.isSafeInteger(value.value)) {
    return invalid(`mesh ${name} is not an integer`);
  }
  return value.value;
};

const numeric = (value: PdfDirectObject): number => {
  if (value.kind === 'integer') {
    return value.value;
  }
  if (value.kind === 'real') {
    return typeof value.value === 'number' ? value.value : Number(value.value.numerator) / Number(value.value.denominator);
  }
  return invalid('mesh Decode has a nonnumeric entry');
};

const arrayNumbers = (value: PdfDirectObject | undefined, length: number): Array<number> => {
  if (value?.kind !== 'array' || value.items.length !== length) {
    return invalid('mesh array has the wrong length');
  }
  return value.items.map(item => numeric(item));
};

const colorTransform = (source: ColorSource, options: RewriteColorOptions): ColorTransform => {
  const intent = options.intent === undefined || options.intent === 'document' ? 'relativeColorimetric' : options.intent;
  return conversionTransform(options, source, intent);
};

const backgroundFor = (value: PdfDirectObject | undefined, channels: number, transform: ColorTransform): PdfDirectObject | undefined => {
  if (value === undefined) {
    return undefined;
  }
  const input = arrayNumbers(value, channels);
  const output = new Float64Array(4);
  transform.convert(Float64Array.from(input), output);
  return pdfArray([...output].map(component => pdfReal(component)));
};

const meshKind = (value: number): 4 | 5 | 6 | 7 | undefined => {
  if (value === 4) {
    return 4;
  }
  if (value === 5) {
    return 5;
  }
  if (value === 6) {
    return 6;
  }
  if (value === 7) {
    return 7;
  }
  return undefined;
};

const sourceChannels = (kind: 'rgb' | 'gray'): 1 | 3 => (kind === 'rgb' ? 3 : 1);

const meshParameters = (config: {
  shading: PdfStream;
  type: 4 | 5 | 6 | 7;
  channels: number;
  transform: ColorTransform;
  maxBytes: number;
}): MeshSampleOptions => {
  const { shading, type, channels, transform, maxBytes } = config;
  const coordinateBits = integer(shading.dictionary.get(BITS_PER_COORDINATE), 'BitsPerCoordinate');
  const componentBits = integer(shading.dictionary.get(BITS_PER_COMPONENT), 'BitsPerComponent');
  const flagBits = type === 5 ? 0 : integer(shading.dictionary.get(BITS_PER_FLAG), 'BitsPerFlag');
  if (
    ![1, 2, 4, 8, 12, 16, 24, 32].includes(coordinateBits) ||
    ![1, 2, 4, 8, 12, 16].includes(componentBits) ||
    (type !== 5 && ![2, 4, 8].includes(flagBits))
  ) {
    return invalid('mesh bit widths are invalid');
  }
  return {
    type,
    coordinateBits,
    componentBits,
    outputComponentBits: Math.max(componentBits, 8),
    flagBits,
    channels,
    outputChannels: 4,
    decode: arrayNumbers(shading.dictionary.get(DECODE), 4 + channels * 2),
    transform,
    maxBytes,
  };
};

const outputDecode = (shading: PdfStream): PdfDirectObject => {
  const source = shading.dictionary.get(DECODE);
  if (source?.kind !== 'array') {
    return invalid('mesh Decode is missing');
  }
  const ranges: Array<PdfDirectObject> = source.items.slice(0, 4);
  for (let channel = 0; channel < 4; channel++) {
    ranges.push({ kind: 'integer', value: 0 }, { kind: 'integer', value: 1 });
  }
  return pdfArray(ranges);
};

const decodedFunction = (scan: MeshScan, value: PdfObject): PdfObject => {
  const internals = internalsOf(scan.document);
  if (internals === undefined) {
    return invalid('document internals are unavailable');
  }
  const object = value.kind === 'stream' ? value : internals.objects.deref(value);
  if (object === undefined) {
    return invalid('mesh Function is missing');
  }
  if (object.kind !== 'stream') {
    return object;
  }
  const data = decodedData(internals, object);
  if (typeof data === 'string') {
    return invalid(`mesh Function cannot be decoded: ${data}`);
  }
  return { kind: 'stream', dictionary: object.dictionary, data };
};

const functionReader = (scan: MeshScan): PdfFunctionReader => pdfFunctionReader(item => decodedFunction(scan, item));

const functionEvaluator = (scan: MeshScan, value: PdfDirectObject, channels: number): ((input: ReadonlyArray<number>) => Array<number>) => {
  const read = functionReader(scan);
  if (value.kind !== 'array') {
    return read(value);
  }
  if (value.items.length !== channels) {
    return invalid('mesh Function array disagrees with its colour space');
  }
  const functions = value.items.map(item => read(item));
  return input => functions.map(fn => fn(input)[0] ?? 0);
};

const convertedMeshFunction = (
  scan: MeshScan,
  config: { value: PdfDirectObject; channels: number; transform: ColorTransform; domain: ReadonlyArray<number> },
): ConvertedCmykFunction => {
  const { value, channels, transform, domain } = config;
  const original = decodedFunction(scan, value);
  if (original.kind === 'dictionary' && original.entries.get(pdfName('FunctionType').bytes)?.kind === 'integer') {
    const type = original.entries.get(pdfName('FunctionType').bytes);
    if (type?.kind === 'integer' && type.value === 3) {
      const read = functionReader(scan);
      return stitchCmykFunction(scan.document, original, child => {
        const decoded = decodedFunction(scan, child);
        if (decoded.kind !== 'dictionary' && decoded.kind !== 'stream') {
          return invalid('mesh stitching subfunction is invalid');
        }
        const fn = read(decoded);
        const childDomain = fn.domain;
        if (childDomain.length !== 2) {
          return invalid('mesh stitching subfunction must take one input');
        }
        const evaluate = (input: ReadonlyArray<number>): Float64Array => {
          const output = new Float64Array(4);
          transform.convert(Float64Array.from(fn(input)), output);
          return output;
        };
        const { outputProfile: destination, lut8LabEncoding } = scan.options;
        return sampleCmykFunction({ dimensions: 1, domain: childDomain, evaluate, destination, lut8LabEncoding });
      });
    }
  }
  const fn = functionEvaluator(scan, value, channels);
  const evaluate = (values: ReadonlyArray<number>): Float64Array => {
    const output = new Float64Array(4);
    transform.convert(Float64Array.from(fn(values)), output);
    return output;
  };
  const { outputProfile: destination, lut8LabEncoding } = scan.options;
  return sampleCmykFunction({ dimensions: 1, domain, evaluate, destination, lut8LabEncoding });
};

const functionMesh = (
  scan: MeshScan,
  input: {
    reference: PdfReference;
    shading: PdfStream;
    color: PdfDirectObject;
    channels: number;
    transform: ColorTransform;
    background: PdfDirectObject | undefined;
  },
): MeshPlan => {
  const { reference, shading, color, channels, transform, background } = input;
  const functionValue = shading.dictionary.get(FUNCTION);
  if (functionValue === undefined) {
    return invalid('function-driven mesh has no Function');
  }
  const decode = arrayNumbers(shading.dictionary.get(DECODE), 6);
  const sampled = convertedMeshFunction(scan, { value: functionValue, channels, transform, domain: decode.slice(4, 6) });
  const discarded: Array<PdfReference> = [];
  if (color.kind === 'reference') {
    discarded.push(color);
  }
  const internals = internalsOf(scan.document);
  if (internals === undefined) {
    return invalid('document internals are unavailable');
  }
  discarded.push(...discardedFunctionObjects(internals, functionValue));
  const originalDecode = shading.dictionary.get(DECODE);
  if (originalDecode === undefined) {
    return invalid('function-driven mesh Decode is missing');
  }
  return {
    reference,
    shading,
    data: shading.data,
    decode: originalDecode,
    background,
    discarded,
    function: sampled,
    outputComponentBits: undefined,
    outputCoordinateBits: undefined,
    outputType: undefined,
    triangles: undefined,
    cappedTriangles: undefined,
  };
};

const validateLattice = (type: 4 | 5 | 6 | 7, verticesPerRow: number | undefined, records: number | undefined): void => {
  if (type !== 5) {
    return;
  }
  if (verticesPerRow === undefined || verticesPerRow < 2 || (records !== undefined && records % verticesPerRow !== 0)) {
    invalid('lattice mesh vertex rows are incomplete');
  }
};

const encodedMesh = (config: { scan: MeshScan; shading: PdfStream; type: 4 | 5 | 6 | 7; channels: number; transform: ColorTransform }): EncodedMesh => {
  const { scan, shading, type, channels, transform } = config;
  const internals = internalsOf(scan.document);
  if (internals === undefined) {
    return invalid('document internals are unavailable');
  }
  const data = decodedData(internals, shading);
  if (typeof data === 'string') {
    return invalid(`mesh stream cannot be decoded: ${data}`);
  }
  const parameters = meshParameters({ shading, type, channels, transform, maxBytes: Math.min(internals.maxDecodedBytes, MAX_MESH_WORKING_BYTES) });
  const verticesPerRow = type === 5 ? integer(shading.dictionary.get(VERTICES_PER_ROW), 'VerticesPerRow') : undefined;
  const refined =
    channels === 3
      ? subdivideMesh(data, {
          type,
          coordinateBits: parameters.coordinateBits,
          componentBits: parameters.componentBits,
          flagBits: parameters.flagBits,
          decode: parameters.decode,
          verticesPerRow,
          transform,
          destination: scan.options.outputProfile,
          lut8LabEncoding: scan.options.lut8LabEncoding,
          maxBytes: parameters.maxBytes,
        })
      : undefined;
  const converted = refined === undefined ? convertMeshSamples(data, parameters) : undefined;
  validateLattice(type, verticesPerRow, converted?.records);
  return {
    data: deflateZlib(refined?.data ?? converted?.data ?? data),
    outputComponentBits: refined?.componentBits ?? parameters.outputComponentBits,
    outputCoordinateBits: refined?.coordinateBits,
    outputType: refined === undefined ? undefined : 4,
    triangles: refined?.triangles,
    cappedTriangles: refined?.cappedTriangles,
  };
};

const meshPlan = (scan: MeshScan, target: { reference: PdfReference; shading: PdfStream }, resources: PdfDictionaryEntries): MeshPlan | undefined => {
  const { reference, shading } = target;
  const type = meshKind(integer(shading.dictionary.get(SHADING_TYPE), 'ShadingType'));
  if (type === undefined) {
    return undefined;
  }
  const color = shading.dictionary.get(COLOR_SPACE);
  if (color === undefined) {
    return invalid('mesh ColorSpace is missing');
  }
  const space = resolveSourceSpace(scan.document, color, {
    resources,
    sourceRgbProfile: scan.options.sourceRgbProfile,
    options: { iccGray: scan.options.iccGray ?? 'convert' },
  });
  if (space.kind !== 'rgb' && space.kind !== 'gray') {
    return undefined;
  }
  const channels = sourceChannels(space.kind);
  const transform = colorTransform(space.source, scan.options);
  const background = backgroundFor(shading.dictionary.get(BACKGROUND), channels, transform);
  if (shading.dictionary.get(FUNCTION) !== undefined) {
    return functionMesh(scan, { reference, shading, color, channels, transform, background });
  }
  const converted = encodedMesh({ scan, shading, type, channels, transform });
  return {
    reference,
    shading,
    data: converted.data,
    decode: outputDecode(shading),
    background,
    discarded: color.kind === 'reference' ? [color] : [],
    function: undefined,
    outputComponentBits: converted.outputComponentBits,
    outputCoordinateBits: converted.outputCoordinateBits,
    outputType: converted.outputType,
    triangles: converted.triangles,
    cappedTriangles: converted.cappedTriangles,
  };
};

const scanResources = (scan: MeshScan, visit: ResourceVisit): void => {
  const internals = internalsOf(scan.document);
  if (internals === undefined) {
    return invalid('document internals are unavailable');
  }
  const planReference = (value: PdfDirectObject): void => {
    if (value.kind !== 'reference' || scan.plans.has(value.objectNumber)) {
      return;
    }
    const shading = internals.objects.deref(value);
    if (shading?.kind !== 'stream') {
      return;
    }
    const plan = meshPlan(scan, { reference: value, shading }, visit.resources);
    if (plan !== undefined) {
      scan.plans.set(value.objectNumber, plan);
    }
  };
  const category = internals.objects.deref(visit.resources.get(SHADING));
  if (category?.kind === 'dictionary') {
    for (const [, value] of category.entries.entries()) {
      planReference(value);
    }
  }
  const patterns = internals.objects.deref(visit.resources.get(PATTERN));
  if (patterns?.kind !== 'dictionary') {
    return;
  }
  for (const [, value] of patterns.entries.entries()) {
    const pattern = internals.objects.deref(value);
    if (pattern?.kind !== 'dictionary') {
      continue;
    }
    const type = pattern.entries.get(PATTERN_TYPE);
    if (type?.kind !== 'integer' || type.value !== 2) {
      continue;
    }
    const shading = pattern.entries.get(SHADING);
    if (shading !== undefined) {
      planReference(shading);
    }
  }
};

/** Converts unfunctioned Type 4–7 meshes to adaptively refined CMYK triangles. ISO 32000-1:2008, 8.7.4.5.5–8 and Tables 82–86 define their stream fields and patch connections. */
export const convertMeshShadings = (document: LoadedDocument, options: RewriteColorOptions): MeshConversionReport => {
  checkConversionRefusals(document, options.outputProfile);
  const internals = internalsOf(document);
  if (internals === undefined) {
    return invalid('document internals are unavailable');
  }
  const scan: MeshScan = { document, options, plans: new Map() };
  for (let page = 0; page < document.pageCount; page++) {
    const entry = internals.pages[page];
    if (entry === undefined) {
      return invalid('page entry is missing');
    }
    const resources: PdfDirectObject = { kind: 'dictionary', entries: document.page(page).resources() };
    const unreadable = walkResources(internals, entry, {
      resources,
      visit: visit => {
        scanResources(scan, visit);
      },
    });
    if (unreadable.length > 0) {
      throw new ValidationError('mesh shading resources cannot be read', 'unreadable-resource');
    }
  }
  const discarded: Array<PdfReference> = [];
  for (const plan of scan.plans.values()) {
    const dictionary = new PdfDictionaryEntries(plan.shading.dictionary.entries());
    dictionary.set(COLOR_SPACE, pdfName('DeviceCMYK'));
    if (plan.function === undefined) {
      dictionary.set(DECODE, plan.decode);
      if (plan.outputComponentBits !== undefined) {
        dictionary.set(BITS_PER_COMPONENT, { kind: 'integer', value: plan.outputComponentBits });
      }
      if (plan.outputCoordinateBits !== undefined) {
        dictionary.set(BITS_PER_COORDINATE, { kind: 'integer', value: plan.outputCoordinateBits });
      }
      if (plan.outputType !== undefined) {
        dictionary.set(SHADING_TYPE, { kind: 'integer', value: plan.outputType });
        dictionary.set(BITS_PER_FLAG, { kind: 'integer', value: 8 });
        dictionary.delete(VERTICES_PER_ROW);
      }
      dictionary.set(FILTER, pdfName('FlateDecode'));
      dictionary.delete(DECODE_PARMS);
    } else {
      dictionary.set(FUNCTION, writeCmykFunction(document, plan.function));
    }
    if (plan.background !== undefined) {
      dictionary.set(BACKGROUND, plan.background);
    }
    document.set(plan.reference, { kind: 'stream', dictionary, data: memoryStreamBytes(plan.data) });
    discarded.push(...plan.discarded);
  }
  if (scan.plans.size > 0) {
    deleteDiscarded(document, internals, discarded);
    internals.objects.requireFullRewrite('color-conversion');
  }
  const approximations: Array<{ shading: PdfReference; kind: 'mesh-interpolation' | 'function-sampling'; cappedTriangles?: number }> = [];
  for (const plan of scan.plans.values()) {
    const capped = plan.cappedTriangles;
    if (plan.function === undefined && capped !== undefined && capped > 0) {
      approximations.push({ shading: plan.reference, kind: 'mesh-interpolation', cappedTriangles: capped });
    } else if (plan.function?.kind === 'sampled' && plan.function.maxDeltaE2000 > 0.1) {
      approximations.push({ shading: plan.reference, kind: 'function-sampling' });
    }
  }
  return { meshes: scan.plans.size, approximations };
};
