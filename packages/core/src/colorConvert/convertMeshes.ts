import type { ColorTransform } from '../color/createColorTransform.ts';
import type { DocumentInternals } from '../document/documentInternals.ts';
import type { LoadedDocument } from '../document/loadDocument.ts';
import type { PdfStream } from '../object/objectValues.ts';
import type { PdfDirectObject, PdfReference } from '../object/pdfObject.ts';
import type { StreamBytes } from '../object/streamBytes.ts';
import type { ResourceVisit } from '../resourceGraph/walkResources.ts';
import type { SpotSpaces } from './convertSpots.ts';
import type { FunctionSource } from './functionSource.ts';
import type { MeshSampleOptions } from './meshSamples.ts';
import type { ShadingIntents } from './paintScan.ts';
import type { RewriteColorOptions } from './rewriteContent.ts';
import type { SampledCmykFunction } from './sampleCmykFunction.ts';
import type { PlannedSpace } from './shadingSpace.ts';
import type { ConvertedCmykFunction, StitchedChildren } from './stitchCmykFunction.ts';

import { internalsOf } from '../document/documentInternals.ts';
import { ValidationError } from '../error/validationError.ts';
import { decodedData } from '../filter/readStream.ts';
import { deflateZlib } from '../flate/deflate.ts';
import { PdfDictionaryEntries } from '../object/pdfDictionaryEntries.ts';
import { pdfArray, pdfName, pdfReal } from '../object/pdfObject.ts';
import { memoryStreamBytes } from '../object/streamBytes.ts';

import { conversionTransform } from './conversionTransforms.ts';
import { spotSpaces } from './convertSpots.ts';
import { deleteDiscarded, discardedFunctionObjects } from './discardedObjects.ts';
import { functionSources } from './functionSource.ts';
import { functionText } from './functionText.ts';
import { integerIn, numbersIn } from './indirectNumbers.ts';
import { convertMeshSamples } from './meshSamples.ts';
import { subdivideMesh } from './meshSubdivision.ts';
import { CategoriesSeen, pageResources, pagesWalk } from './pageResources.ts';
import { shadingIntents } from './paintScan.ts';
import { DEFAULT_GRID, DEFAULT_TOLERANCE, sampleCmykFunction } from './sampleCmykFunction.ts';
import { planShadingSpace } from './shadingSpace.ts';
import { resolveSourceSpace, spaceKey } from './sourceSpace.ts';
import { isStitchingFunction, sampledFunctions, stitchCmykFunction, writeCmykFunction } from './stitchCmykFunction.ts';

export interface MeshConversionReport {
  readonly meshes: number;
  readonly approximations: ReadonlyArray<{
    readonly shading: PdfReference;
    readonly kind: 'mesh-interpolation' | 'function-sampling';
    /** The triangles still above the colour error at the deepest split, or of a patch still off its shape there; absent for a calibrated gray mesh, whose vertices alone are converted and between which no error is measured. */
    readonly cappedTriangles?: number;
  }>;
}

interface MeshScan {
  readonly document: LoadedDocument;
  readonly internals: DocumentInternals;
  readonly options: RewriteColorOptions;
  readonly plans: Map<number, MeshPlan>;
  readonly categories: CategoriesSeen;
  /** The converted functions, by the text of the function and all that sampling it depends on, so that one that several meshes name is sampled and written once, each with the indirect objects of the one it replaces. */
  readonly functions: Map<string, { readonly converted: ConvertedCmykFunction; readonly discarded: ReadonlyArray<PdfReference> }>;
  readonly children: StitchedChildren;
  readonly usage: ShadingIntents;
  readonly spots: SpotSpaces;
}

interface MeshPlan {
  readonly reference: PdfReference;
  readonly shading: PdfStream;
  readonly data: StreamBytes;
  readonly decode: PdfDirectObject | undefined;
  readonly background: PdfDirectObject | undefined;
  readonly discarded: ReadonlyArray<PdfReference>;
  readonly function: ConvertedCmykFunction | undefined;
  /** The space that alone is replaced for a mesh whose vertices or function give tints or indices. */
  readonly space: PlannedSpace | undefined;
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

const integer = (internals: DocumentInternals, value: PdfDirectObject | undefined, name: string): number =>
  integerIn(internals, value) ?? invalid(`mesh ${name} is not an integer`);

const arrayNumbers = (internals: DocumentInternals, value: PdfDirectObject | undefined, length: number): Array<number> =>
  numbersIn(internals, value, length) ?? invalid(`mesh array does not hold ${String(length)} numbers`);

const backgroundFor = (
  internals: DocumentInternals,
  value: PdfDirectObject | undefined,
  config: { readonly channels: number; readonly transform: ColorTransform },
): PdfDirectObject | undefined => {
  const { channels, transform } = config;
  if (value === undefined) {
    return undefined;
  }
  const input = arrayNumbers(internals, value, channels);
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
  internals: DocumentInternals;
  shading: PdfStream;
  type: 4 | 5 | 6 | 7;
  channels: number;
  transform: ColorTransform;
  maxBytes: number;
}): MeshSampleOptions => {
  const { internals, shading, type, channels, transform, maxBytes } = config;
  const coordinateBits = integer(internals, shading.dictionary.get(BITS_PER_COORDINATE), 'BitsPerCoordinate');
  const componentBits = integer(internals, shading.dictionary.get(BITS_PER_COMPONENT), 'BitsPerComponent');
  const flagBits = type === 5 ? 0 : integer(internals, shading.dictionary.get(BITS_PER_FLAG), 'BitsPerFlag');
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
    decode: arrayNumbers(internals, shading.dictionary.get(DECODE), 4 + channels * 2),
    transform,
    maxBytes,
  };
};

const outputDecode = (internals: DocumentInternals, shading: PdfStream): PdfDirectObject => {
  const source = internals.objects.deref(shading.dictionary.get(DECODE));
  if (source?.kind !== 'array') {
    return invalid('mesh Decode is missing');
  }
  const ranges: Array<PdfDirectObject> = source.items.slice(0, 4);
  for (let channel = 0; channel < 4; channel++) {
    ranges.push({ kind: 'integer', value: 0 }, { kind: 'integer', value: 1 });
  }
  return pdfArray(ranges);
};

const convertedMeshFunction = (
  scan: MeshScan,
  config: {
    value: PdfDirectObject;
    channels: number;
    transform: ColorTransform;
    domain: ReadonlyArray<number>;
    /** Text that two transforms share exactly when they are one. */
    key: string;
  },
): ConvertedCmykFunction => {
  const { value, channels, transform, domain } = config;
  const read = functionSources(scan.internals, 'mesh Function');
  const sampled = (fn: FunctionSource, over: ReadonlyArray<number>): SampledCmykFunction =>
    sampleCmykFunction({
      dimensions: 1,
      domain: over,
      evaluate: input => {
        const output = new Float64Array(4);
        transform.convert(Float64Array.from(fn.evaluate(input)), output);
        return output;
      },
      evaluationBytes: fn.evaluationBytes,
      minimumGrid: Math.max(DEFAULT_GRID, fn.minimumGrid(over)),
      destination: scan.options.outputProfile,
    });
  const original = scan.internals.objects.deref(value);
  if (original?.kind === 'dictionary' && isStitchingFunction(scan.internals, original)) {
    return stitchCmykFunction(scan.document, original, { children: scan.children, key: config.key }, child => {
      if (child.kind !== 'dictionary' && child.kind !== 'stream') {
        return invalid('mesh stitching subfunction is invalid');
      }
      const fn = read(child);
      if (fn.domain.length !== 2) {
        return invalid('mesh stitching subfunction must take one input');
      }
      return sampled(fn, fn.domain);
    });
  }
  return sampled(read(value, channels), domain);
};

const functionMesh = (
  scan: MeshScan,
  input: {
    reference: PdfReference;
    shading: PdfStream;
    color: PdfDirectObject;
    channels: number;
    transform: ColorTransform;
    key: string;
    background: PdfDirectObject | undefined;
  },
): MeshPlan => {
  const { reference, shading, color, channels, transform, key, background } = input;
  const functionValue = shading.dictionary.get(FUNCTION);
  if (functionValue === undefined) {
    return invalid('function-driven mesh has no Function');
  }
  const { internals } = scan;
  const decode = arrayNumbers(internals, shading.dictionary.get(DECODE), 6);
  const domain = decode.slice(4, 6);
  const text = `${functionText(functionValue)}|${domain.join(' ')}|${key}`;
  let planned = scan.functions.get(text);
  if (planned === undefined) {
    planned = {
      converted: convertedMeshFunction(scan, { value: functionValue, channels, transform, domain, key }),
      discarded: discardedFunctionObjects(internals, functionValue),
    };
    scan.functions.set(text, planned);
  }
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
    discarded: color.kind === 'reference' ? [color] : [],
    function: planned.converted,
    space: undefined,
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
  const { internals } = scan;
  const data = decodedData(internals, shading);
  if (typeof data === 'string') {
    return invalid(`mesh stream cannot be decoded: ${data}`);
  }
  const maxBytes = Math.min(internals.maxDecodedBytes, MAX_MESH_WORKING_BYTES);
  const parameters = meshParameters({ internals, shading, type, channels, transform, maxBytes });
  const verticesPerRow = type === 5 ? integer(internals, shading.dictionary.get(VERTICES_PER_ROW), 'VerticesPerRow') : undefined;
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

/** The plan of a mesh of which `space` is all that changes. */
const keptMesh = ({ reference, shading }: { reference: PdfReference; shading: PdfStream }, space: PlannedSpace): MeshPlan => ({
  reference,
  shading,
  data: shading.data,
  decode: undefined,
  background: undefined,
  discarded: space.discarded,
  function: undefined,
  space,
  outputComponentBits: undefined,
  outputCoordinateBits: undefined,
  outputType: undefined,
  triangles: undefined,
  cappedTriangles: undefined,
});

const meshPlan = (scan: MeshScan, target: { reference: PdfReference; shading: PdfStream }, resources: PdfDictionaryEntries): MeshPlan | undefined => {
  const { reference, shading } = target;
  const { internals, options, usage } = scan;
  const type = meshKind(integer(internals, shading.dictionary.get(SHADING_TYPE), 'ShadingType'));
  if (type === undefined) {
    return undefined;
  }
  const color = shading.dictionary.get(COLOR_SPACE);
  if (color === undefined) {
    return invalid('mesh ColorSpace is missing');
  }
  const space = resolveSourceSpace(scan.document, color, {
    resources,
    sourceRgbProfile: options.sourceRgbProfile,
    options: { iccGray: options.iccGray ?? 'convert' },
    cache: scan.spots.memo.spaces,
  });
  const intent =
    options.intent === undefined || options.intent === 'document' ? (usage.indirect.get(reference.objectNumber) ?? 'relativeColorimetric') : options.intent;
  if (space.kind !== 'rgb' && space.kind !== 'gray') {
    const planned = planShadingSpace({ document: scan.document, resources, options, spots: scan.spots }, color, { resolved: space, intent });
    return planned === undefined ? undefined : keptMesh(target, planned);
  }
  const channels = sourceChannels(space.kind);
  const transform = conversionTransform(options, space.source, intent);
  const background = backgroundFor(internals, shading.dictionary.get(BACKGROUND), { channels, transform });
  if (shading.dictionary.get(FUNCTION) !== undefined) {
    return functionMesh(scan, { reference, shading, color, channels, transform, key: `${intent}|${spaceKey(space, scan.spots.memo.spaces)}`, background });
  }
  const converted = encodedMesh({ scan, shading, type, channels, transform });
  return {
    reference,
    shading,
    data: converted.data,
    decode: outputDecode(internals, shading),
    background,
    discarded: color.kind === 'reference' ? [color] : [],
    function: undefined,
    space: undefined,
    outputComponentBits: converted.outputComponentBits,
    outputCoordinateBits: converted.outputCoordinateBits,
    outputType: converted.outputType,
    triangles: converted.triangles,
    cappedTriangles: converted.cappedTriangles,
  };
};

const scanResources = (scan: MeshScan, visit: ResourceVisit): void => {
  const { internals } = scan;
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
  for (const [, value] of scan.categories.entries(visit.resources, SHADING, COLOR_SPACE)) {
    planReference(value);
  }
  for (const [, value] of scan.categories.entries(visit.resources, PATTERN, COLOR_SPACE)) {
    const pattern = internals.objects.deref(value);
    if (pattern?.kind !== 'dictionary') {
      continue;
    }
    if (integerIn(internals, pattern.entries.get(PATTERN_TYPE)) !== 2) {
      continue;
    }
    const shading = pattern.entries.get(SHADING);
    if (shading !== undefined) {
      planReference(shading);
    }
  }
};

/** Converts unfunctioned Type 4–7 meshes to adaptively refined CMYK triangles, with the `document` intent under the intent that `usage` holds for each, samples the function of others, and replaces the alternate or base of a Separation, DeviceN or Indexed space. ISO 32000-1:2008, 8.7.4.5.5–8 and Tables 82–86 define their stream fields and patch connections. */
export const convertMeshShadings = (
  document: LoadedDocument,
  options: RewriteColorOptions,
  usage: ShadingIntents = shadingIntents(document, options),
  spots: SpotSpaces = spotSpaces(document),
): MeshConversionReport => {
  const internals = internalsOf(document);
  if (internals === undefined) {
    return invalid('document internals are unavailable');
  }
  const scan: MeshScan = {
    document,
    internals,
    options,
    plans: new Map(),
    categories: new CategoriesSeen(internals),
    functions: new Map(),
    children: new Map(),
    usage,
    spots,
  };
  const visit = (resource: ResourceVisit): void => {
    scanResources(scan, resource);
  };
  const walk = pagesWalk(internals, visit, 'mesh shading resources cannot be read');
  for (const page of pageResources(internals)) {
    walk(page);
  }
  const discarded: Array<PdfReference> = [];
  for (const planned of scan.functions.values()) {
    for (const reference of planned.discarded) {
      discarded.push(reference);
    }
  }
  const functions = new Map<ConvertedCmykFunction, PdfReference>();
  for (const plan of scan.plans.values()) {
    const dictionary = new PdfDictionaryEntries(plan.shading.dictionary.entries());
    dictionary.set(COLOR_SPACE, plan.space === undefined ? pdfName('DeviceCMYK') : plan.space.write());
    if (plan.function !== undefined) {
      dictionary.set(FUNCTION, writeCmykFunction(document, plan.function, functions));
    } else if (plan.decode !== undefined) {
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
    const sampled = plan.space?.functions ?? (plan.function === undefined ? undefined : sampledFunctions(plan.function));
    if (sampled === undefined) {
      if (capped === undefined) {
        approximations.push({ shading: plan.reference, kind: 'mesh-interpolation' });
      } else if (capped > 0) {
        approximations.push({ shading: plan.reference, kind: 'mesh-interpolation', cappedTriangles: capped });
      }
    } else if (sampled.some(item => item.maxDeltaE2000 > DEFAULT_TOLERANCE)) {
      approximations.push({ shading: plan.reference, kind: 'function-sampling' });
    }
  }
  return { meshes: scan.plans.size, approximations };
};
