import type { SpotColor } from '../model/illustratorDocument.ts';
import type { RampFunction } from './colourRamp.ts';
import type { Cmyk } from './colours.ts';
import type {
  ImageRows,
  ImageRowsOptions,
  LoadedDocument,
  PdfDirectObject,
  PdfFunction,
  PdfFunctionReader,
  PdfObject,
  PdfReference,
  ReadonlyPdfDictionary,
  ReadonlyPdfDirectObject,
  ReadonlyPdfObjectWithoutData,
} from '@pdfwright/core';

import { ParseError, ResourceLimitError, UnsupportedFeatureError, createPdfFunctionReader, ownedCopy, pdfName } from '@pdfwright/core';
import { allocateBytes, sampleAt } from '@pdfwright/core/codec';

import { IllustratorResourceLimitError } from '../error/illustratorResourceLimitError.ts';
import { coordinateNumber } from '../geometry/coordinateNumber.ts';

import { TINT_TOLERANCE, deviceCmyk, linearTint, spotColour } from './colours.ts';

/** Why an image is refused, whatever placement draws it: each is the `RefusedConstruct` of the same name, which describes it. */
export type ImageRefusal = 'image-data' | 'image-samples' | 'image-alpha' | 'color-space' | 'spot-name';

/**
 * Which of the eight quarter turns and mirrors an image is drawn in, as the samples of the raster the writer draws upright: `swap` makes the image's rows its columns, `flipColumns` reverses its columns and `flipRows` its rows, after the swap.
 * Encoded as a number from 0 to 7, 0 drawing the samples as they are.
 */
export type Orientation = number;

export const orientation = (swap: boolean, flipColumns: boolean, flipRows: boolean): Orientation => (swap ? 4 : 0) + (flipColumns ? 2 : 0) + (flipRows ? 1 : 0);

/** The 8-bit planes of an image in one orientation, the top row first: the samples, none for an image mask, whose paint gives its colour, and the unassociated alpha. */
export interface ImagePlanes {
  readonly samples: Uint8Array;
  readonly alpha: Uint8Array;
}

const NO_SAMPLES = new Uint8Array();

// A Separation's tint transform with its alternate at tint 1.0, what each of its evaluations counts against `maxTintEvaluationBytes`, and whether the transform is linear at each of the 256 levels, judged once.
class TintTransform {
  readonly family: 'DeviceCMYK' | 'DeviceGray';
  readonly tint: PdfFunction;
  readonly weight: number;
  readonly full: Cmyk;
  // The tints at which the transform can jump or bend, none where they are too many.
  private readonly breaks: ReadonlyArray<number>;
  private readonly linear = new Map<number, boolean>();

  constructor(
    family: 'DeviceCMYK' | 'DeviceGray',
    { tint, weight, breaks }: { readonly tint: PdfFunction; readonly weight: number; readonly breaks: ReadonlyArray<number> },
    full: Cmyk,
  ) {
    this.family = family;
    this.breaks = breaks;
    this.tint = tint;
    this.weight = weight;
    this.full = full;
    // Level 255 is tint 1.0, where the alternate is `full` itself.
    this.linear.set(255, true);
  }

  // ISO 32000-1:2008, 8.6.6.4: whether the alternate the transform gives at the level's tint is that tint times the alternate at 1.0, as the model holds it.
  linearAt(reads: ImageReads, level: number): boolean {
    let linear = this.linear.get(level);
    if (linear === undefined) {
      const painted = alternateOf(this.family, reads.evaluate(this.tint, this.weight, level / 255));
      linear = painted === undefined || linearTint(painted, this.full, level / 255);
      this.linear.set(level, linear);
    }
    return linear;
  }

  // The same of every tint from the lowest to the highest of `tints`: at each of them, at each level between and on both sides of each place the transform can break. A transform of more than 4,096 breaks is taken not to be.
  linearOver(reads: ImageReads, tints: ReadonlyArray<number>): boolean {
    const low = Math.min(...tints);
    const high = Math.max(...tints);
    const breaks = [...new Set(this.breaks)].filter(tint => tint >= low && tint <= high);
    if (this.breaks.length === 0 || breaks.length > MAX_FUNCTION_NODES) {
      return false;
    }
    const linear = (tint: number): boolean => {
      const painted = alternateOf(this.family, reads.evaluate(this.tint, this.weight, tint));
      return painted === undefined || linearTint(painted, this.full, tint);
    };
    // A tint short of the last place the comparison keeps.
    const beside = TINT_TOLERANCE / 1000;
    const [first, last] = [Math.ceil(low * 255), Math.floor(high * 255)];
    return (
      tints.every(tint => linear(tint)) &&
      breaks.every(tint => (tint === low || linear(tint - beside)) && (tint === high || linear(tint + beside))) &&
      Array.from({ length: Math.max(0, last - first + 1) }, (_, index) => first + index).every(level => this.linearAt(reads, level))
    );
  }
}

const FUNCTION_TYPE = pdfName('FunctionType').bytes;
const FUNCTIONS = pdfName('Functions').bytes;
const DOMAIN = pdfName('Domain').bytes;
const BOUNDS = pdfName('Bounds').bytes;
const ENCODE = pdfName('Encode').bytes;
const SIZE = pdfName('Size').bytes;
// The parts a shading's colours are read in between two breaks, before any is halved: of exponential functions and between the samples of a table, and where a function is a program, whose own bends are not known.
const SMOOTH_PARTS = 2;
const PROGRAM_PARTS = 256;
// The most breaks a shading's functions may have in all, samples no input reaches among them, past which its colours would take more evaluations than a ramp may.
const MAX_BREAKS = 65_536;
// The most functions a shading's Function may reach, each counted wherever a stitching function names it.
const MAX_FUNCTION_NODES = 4096;

// What a shading's functions are made of: where they can break, how many they are, and whether one is a program.
interface FunctionShape {
  readonly breaks: Array<number>;
  nodes: number;
  samples: number;
  program: boolean;
}

const wellShaped = ({ breaks, nodes, samples }: FunctionShape): boolean => nodes <= MAX_FUNCTION_NODES && breaks.length <= MAX_BREAKS && samples <= MAX_BREAKS;

// What each function object an evaluation may reach counts besides the decoded bytes of its stream.
const FUNCTION_WEIGHT = 64;
// What each decoded byte of a calculator program (ISO 32000-1:2008, 7.10.5) counts besides itself while the call holds the program read into words: 36, above the 31.8 bytes of heap a byte of the densest program, procedures nested 15 deep in `{{}if}if` chains, and the 28 of repeated `{}if`, took on Node 26 with its data excluded, measured as heap used after a forced collection with 200 programs of each of 13,323 and 13,331 bytes kept.
const PROGRAM_BYTES = 36;

/** A reference as a key. */
export const referenceKey = (reference: PdfReference): string => `${String(reference.objectNumber)} ${String(reference.generation)}`;

/**
 * What the reads of one call share: the options each read of an image's rows takes; the bytes of the planes it allocates, counted against `maxRasterBytes` before each allocation; the evaluations of tint transforms, each counted against `maxTintEvaluationBytes` before it runs, and the decoded data of each function stream they read, counted against it once as it is decoded, a calculator program's at PROGRAM_BYTES more for each byte; one function reader, through which each object a tint transform reads is fetched and decoded once and each indirect function built once; and each tint transform read from an object, or from a direct value in a colour space read from one, built once and evaluated once at each level however many images use it.
 */
export class ImageReads {
  private readonly document: LoadedDocument;
  private readonly maxRasterBytes: number;
  private readonly maxTintEvaluationBytes: number;
  private readonly rowOptions: ImageRowsOptions;
  private spent = 0;
  private evaluated = 0;
  private readonly tints = new Map<string, TintTransform | 'color-space'>();
  private readonly objects = new Map<string, PdfObject | { readonly error: unknown }>();
  private readonly weights = new Map<string, number>();
  private readonly reader: PdfFunctionReader;

  constructor(
    document: LoadedDocument,
    {
      maxRasterBytes,
      maxTintEvaluationBytes,
      rows,
    }: { readonly maxRasterBytes: number; readonly maxTintEvaluationBytes: number; readonly rows: ImageRowsOptions },
  ) {
    this.document = document;
    this.maxRasterBytes = maxRasterBytes;
    this.maxTintEvaluationBytes = maxTintEvaluationBytes;
    this.rowOptions = rows;
    this.reader = createPdfFunctionReader(item => this.object(item));
  }

  /** The rows of the image or soft mask `reference`, read with the call's options. */
  rows(reference: PdfReference): ImageRows {
    return this.document.imageRows(reference, this.rowOptions);
  }

  /** A plane of `length` bytes, or IllustratorResourceLimitError `max-raster-bytes` where it would take the call past `maxRasterBytes`. */
  allocate(length: number, what: string): Uint8Array {
    if (length > this.maxRasterBytes - this.spent) {
      throw new IllustratorResourceLimitError(
        'max-raster-bytes',
        `convertPageToItems: raster planes exceed maxRasterBytes (${String(this.maxRasterBytes)} bytes)`,
      );
    }
    this.spent += length;
    return allocateBytes(length, what);
  }

  /** Gives back `length` bytes that `allocate` counted, for a plane dropped before it is used. */
  release(length: number): void {
    this.spent -= length;
  }

  /** The outputs of `transform` at `tint`, counted at `weight`, or IllustratorResourceLimitError `max-tint-evaluation-bytes` where the evaluation would take the call past `maxTintEvaluationBytes`. */
  evaluate(transform: PdfFunction, weight: number, tint: number): ReadonlyArray<number> {
    if (weight > this.maxTintEvaluationBytes - this.evaluated) {
      throw this.pastTintEvaluationBytes();
    }
    this.evaluated += weight;
    return transform([tint]);
  }

  private pastTintEvaluationBytes(cause?: ResourceLimitError): ResourceLimitError {
    return new IllustratorResourceLimitError(
      'max-tint-evaluation-bytes',
      `convertPageToItems: tint transform evaluations and the function streams they decode exceed maxTintEvaluationBytes (${String(this.maxTintEvaluationBytes)} bytes)`,
      undefined,
      cause === undefined ? undefined : { cause },
    );
  }

  // The decoded data of the function stream `reference`, whose dictionary is `dictionary`, counted against `maxTintEvaluationBytes` once, before it is kept, at PROGRAM_BYTES more for each byte where it is a calculator program, and decoded capped at what the allowance left counts for, or at the document's `maxDecodedBytes` where that is smaller, so that a stream past the allowance is refused as its decode grows past it (CWE-770).
  private decodeFunctionStream(reference: PdfReference, dictionary: ReadonlyPdfDictionary): Uint8Array {
    const { maxDecodedBytes } = this.document.limits;
    // ISO 32000-1:2008, 7.10.1, Table 38: FunctionType 4 is a PostScript calculator function, which the reader builds into words and procedures when it reads the stream.
    const perByte = numberOf(resolve(this.document, dictionary.get(FUNCTION_TYPE))) === 4 ? 1 + PROGRAM_BYTES : 1;
    const cap = Math.min(maxDecodedBytes, Math.floor((this.maxTintEvaluationBytes - this.evaluated) / perByte));
    let data: Uint8Array;
    try {
      data = this.document.decodeStream(reference, { maxDecodedBytes: cap }).data;
    } catch (error: unknown) {
      if (error instanceof ResourceLimitError && error.reason === 'max-decoded-bytes' && cap < maxDecodedBytes) {
        throw this.pastTintEvaluationBytes(error);
      }
      throw error;
    }
    this.evaluated += data.byteLength * perByte;
    return data;
  }

  // The object a reference in a function graph names, with a stream's data decoded and counted, fetched once for the call, as is the error its fetch throws.
  private object(item: PdfDirectObject | PdfObject): PdfObject {
    if (item.kind !== 'reference') {
      return item;
    }
    const key = referenceKey(item);
    let known = this.objects.get(key);
    if (known === undefined) {
      try {
        const object: PdfObject = this.document.get(item);
        known = object.kind === 'stream' ? { kind: 'stream', dictionary: object.dictionary, data: this.decodeFunctionStream(item, object.dictionary) } : object;
      } catch (error: unknown) {
        known = { error };
      }
      this.objects.set(key, known);
    }
    if ('error' in known) {
      throw known.error;
    }
    return known;
  }

  // What an evaluation of the function `value` counts: FUNCTION_WEIGHT and the decoded bytes of its stream, and for a stitching function one for each of its subfunctions and what the costliest of them counts, the one subfunction an evaluation evaluates (ISO 32000-1:2008, 7.10.4); kept for each indirect function. Called once the reader has built the function, so that its graph has no cycle and is at most 16 deep.
  private weight(value: PdfDirectObject | PdfObject): number {
    const key = value.kind === 'reference' ? referenceKey(value) : undefined;
    const known = key === undefined ? undefined : this.weights.get(key);
    if (known !== undefined) {
      return known;
    }
    const object = value.kind === 'reference' ? this.object(value) : value;
    const dictionary = object.kind === 'stream' ? object.dictionary : object.kind === 'dictionary' ? object.entries : undefined;
    const entry = (name: Uint8Array): PdfObject | undefined => {
      const item = dictionary?.get(name);
      return item === undefined ? undefined : this.object(item);
    };
    let weight = FUNCTION_WEIGHT + (object.kind === 'stream' ? object.data.byteLength : 0);
    if (numberOf(entry(FUNCTION_TYPE)) === 3) {
      const functions = entry(FUNCTIONS);
      const items = functions?.kind === 'array' ? functions.items : [];
      weight += items.length + items.reduce((most, item) => Math.max(most, this.weight(item)), 0);
    }
    if (key !== undefined) {
      this.weights.set(key, weight);
    }
    return weight;
  }

  /** The colours of a shading along t, from its Function entry, one function of `components` outputs or an array of `components` functions of one (ISO 32000-1:2008, 8.7.4.5.3, Table 80), each evaluation counted as a tint transform's; undefined where there are other than `components` functions in the array, or more than 4,096 functions or 65,536 breaks in all. An evaluation that gives another number of outputs throws ParseError. */
  shadingFunction(value: ReadonlyPdfDirectObject, components: number): RampFunction | undefined {
    const owned = ownedCopy(value);
    const given = this.object(owned);
    const entries = given.kind === 'array' ? given.items : [owned];
    if (entries.length !== (given.kind === 'array' ? components : 1)) {
      return undefined;
    }
    const functions = entries.map(entry => ({ evaluate: this.reader(entry), weight: this.weight(entry) }));
    const shape: FunctionShape = { breaks: [], nodes: 0, samples: 0, program: false };
    for (const entry of entries) {
      this.breaksOf(entry, place => place, shape);
    }
    if (!wellShaped(shape)) {
      return undefined;
    }
    const outputs = components / entries.length;
    const at = (t: number): ReadonlyArray<number> =>
      functions.flatMap(({ evaluate, weight }) => {
        const given = this.evaluate(evaluate, weight, t);
        // A stitching function can give another number in one of its subfunctions alone.
        if (given.length !== outputs) {
          throw new ParseError("a shading's function gives another number of outputs than its colour space has components", 0);
        }
        return given;
      });
    return { at, breaks: shape.breaks, parts: shape.program ? PROGRAM_PARTS : SMOOTH_PARTS };
  }

  // Adds the inputs at which the function `value` can jump or bend, mapped by `outward` to t: the ends of its Domain, to which an input outside is clipped, the samples of a table, and the Bounds of a stitching function with those of the subfunctions between them (ISO 32000-1:2008, 7.10.1, 7.10.2 and 7.10.4). Called once the reader has built the function.
  private breaksOf(value: PdfDirectObject | PdfObject, outward: (place: number) => number, shape: FunctionShape): void {
    shape.nodes++;
    const object = this.object(value);
    const dictionary = object.kind === 'stream' ? object.dictionary : object.kind === 'dictionary' ? object.entries : undefined;
    const items = (name: Uint8Array): ReadonlyArray<PdfObject> => {
      const entry = dictionary?.get(name);
      const array = entry === undefined ? undefined : this.object(entry);
      return array?.kind === 'array' ? array.items.map(item => this.object(item)) : [];
    };
    const numbers = (name: Uint8Array): ReadonlyArray<number> => items(name).map(item => numberOf(item) ?? 0);
    const type = dictionary?.get(FUNCTION_TYPE);
    const kind = type === undefined ? undefined : numberOf(this.object(type));
    const [low = 0, high = 1] = numbers(DOMAIN);
    shape.breaks.push(outward(low), outward(high));
    shape.program ||= kind === 4;
    const encode = numbers(ENCODE);
    if (kind === 0) {
      const [size = 1] = numbers(SIZE);
      const [first = 0, last = size - 1] = encode;
      // Counted before they are gone through, since any number of stitching intervals can name one table and reach none of its samples (CWE-400).
      shape.samples += size;
      for (let sample = 0; sample < size && first !== last && wellShaped(shape); sample++) {
        const place = low + ((sample - first) * (high - low)) / (last - first);
        if (place > low && place < high) {
          shape.breaks.push(outward(place));
        }
      }
    }
    if (kind !== 3) {
      return;
    }
    const places = [low, ...numbers(BOUNDS), high];
    for (const [index, item] of items(FUNCTIONS).entries()) {
      if (!wellShaped(shape)) {
        return;
      }
      const [from = 0, to = 0] = places.slice(index, index + 2);
      const [first = 0, last = 0] = encode.slice(index * 2, index * 2 + 2);
      // Only the inputs the interval is encoded to are reached; at others there is no break.
      const inside = (place: number): number =>
        first !== last && (place - first) * (place - last) <= 0 ? outward(from + ((place - first) * (to - from)) / (last - first)) : outward(from);
      this.breaksOf(item, inside, shape);
    }
  }

  // The tint transform `value` in the alternate space `family`, kept by its object where it is one, and otherwise by `space`, the reference of the colour space it is in, where there is one.
  tintTransform(family: 'DeviceCMYK' | 'DeviceGray', value: ReadonlyPdfDirectObject, space: PdfReference | undefined): TintTransform | 'color-space' {
    const key = value.kind === 'reference' ? `${family} ${referenceKey(value)}` : space === undefined ? undefined : `space ${referenceKey(space)}`;
    let known = key === undefined ? undefined : this.tints.get(key);
    if (known === undefined) {
      known = this.readTintTransform(family, value);
      if (key !== undefined) {
        this.tints.set(key, known);
      }
    }
    return known;
  }

  // The tint transform built, with its alternate at tint 1.0, or `color-space` where it cannot be read or does not give the alternate space's components.
  private readTintTransform(family: 'DeviceCMYK' | 'DeviceGray', value: ReadonlyPdfDirectObject): TintTransform | 'color-space' {
    const owned = ownedCopy(value);
    let tint: PdfFunction;
    let weight: number;
    try {
      tint = this.reader(owned);
      weight = this.weight(owned);
    } catch (error: unknown) {
      if (error instanceof ParseError || error instanceof UnsupportedFeatureError) {
        return 'color-space';
      }
      throw error;
    }
    const outputs = this.evaluate(tint, weight, 1);
    const full = outputs.length === (family === 'DeviceCMYK' ? 4 : 1) ? alternateOf(family, outputs) : undefined;
    if (full === undefined) {
      return 'color-space';
    }
    const shape: FunctionShape = { breaks: [], nodes: 0, samples: 0, program: false };
    this.breaksOf(owned, place => place, shape);
    return new TintTransform(family, { tint, weight, breaks: wellShaped(shape) ? shape.breaks : [] }, full);
  }
}

/** An image XObject read once, with the colour the model holds its samples in. */
export interface PageImage {
  /** Its samples across and down, as the image reader gives them. */
  readonly width: number;
  readonly height: number;
  /** Process CMYK samples, a spot's ink amounts with 255 its full tint, or an image mask, whose paint's colour is painted where its alpha is 255. */
  readonly colour: { readonly kind: 'cmyk' } | { readonly kind: 'spot'; readonly spot: SpotColor } | { readonly kind: 'mask' };
  readonly approximation: 'icc-profile-dropped' | 'tint-transform-linearized' | undefined;
  /** Its planes in an orientation, permuted once for each orientation and shared by every placement drawing it so. */
  readonly oriented: (orientation: Orientation) => ImagePlanes;
}

const key = (name: string): Uint8Array => pdfName(name).bytes;
const FILTER = key('Filter');
const IMAGE_MASK = key('ImageMask');
const COLOR_SPACE = key('ColorSpace');
const DECODE = key('Decode');
const SMASK = key('SMask');
const SMASK_IN_DATA = key('SMaskInData');
const MASK = key('Mask');
const MATTE = key('Matte');
const N = key('N');
const RANGE = key('Range');

// ISO 32000-1:2008, 7.4.1, Table 6: the filters that decode only to images that the image reader does not decode.
const REFUSED_FILTERS: ReadonlySet<string> = new Set(['JPXDecode', 'JBIG2Decode', 'CCITTFaxDecode']);

const decoder = new TextDecoder();
const text = (bytes: Uint8Array): string => decoder.decode(bytes);

/** The value itself, or the object a reference names, a stream without its data. */
export const resolve = (document: LoadedDocument, value: ReadonlyPdfDirectObject | undefined): ReadonlyPdfObjectWithoutData | undefined =>
  value?.kind === 'reference' ? document.read(value, { streamData: 'omit' }) : value;

/** The number a value holds, undefined for another value. */
const numberOf = (value: ReadonlyPdfObjectWithoutData | undefined): number | undefined =>
  value?.kind === 'integer' || value?.kind === 'real' ? coordinateNumber(value.value) : undefined;

/** The name a value holds, undefined for another value. */
export const nameOf = (value: ReadonlyPdfObjectWithoutData | undefined): string | undefined => (value?.kind === 'name' ? text(value.bytes) : undefined);

/** The items of an array, each resolved, none for another value. */
const itemsOf = (document: LoadedDocument, value: ReadonlyPdfObjectWithoutData | undefined): ReadonlyArray<ReadonlyPdfObjectWithoutData | undefined> =>
  value?.kind === 'array' ? value.items.map(item => resolve(document, item)) : [];

/** The numbers of an array, undefined where the value is none or holds anything else. */
export const numbersOf = (document: LoadedDocument, value: ReadonlyPdfDirectObject | undefined): ReadonlyArray<number> | undefined => {
  const array = resolve(document, value);
  const numbers = itemsOf(document, array).map(item => numberOf(item));
  return array?.kind === 'array' && numbers.every(number => number !== undefined) ? numbers : undefined;
};

const refusedFilter = (document: LoadedDocument, dictionary: ReadonlyPdfDictionary): boolean => {
  const filter = resolve(document, dictionary.get(FILTER));
  const names = filter?.kind === 'array' ? itemsOf(document, filter).map(nameOf) : [nameOf(filter)];
  return names.some(name => name !== undefined && REFUSED_FILTERS.has(name));
};

/** How the components of a colour space become the colours the model holds. */
export type Model =
  | { readonly kind: 'cmyk'; readonly icc: boolean }
  | { readonly kind: 'indexed'; readonly icc: boolean; readonly hival: number; readonly lookup: Uint8Array }
  | { readonly kind: 'spot'; readonly spot: SpotColor; readonly transform: TintTransform };

/** The family of a colour space without parameters, its name or an array of that name alone (ISO 32000-1:2008, 8.6.3); undefined for any other. */
export const plainFamily = (document: LoadedDocument, space: ReadonlyPdfObjectWithoutData | undefined): string | undefined =>
  nameOf(space?.kind === 'array' && space.items.length === 1 ? resolve(document, space.items[0]) : space);

// DeviceCMYK, or a four-component ICCBased space whose Range, if any, is 0 to 1 for every component (ISO 32000-1:2008, 8.6.5.5, Table 66), whose components the model holds as they are; undefined for any other space.
const cmykSpace = (document: LoadedDocument, space: ReadonlyPdfObjectWithoutData | undefined): Extract<Model, { kind: 'cmyk' }> | undefined => {
  if (plainFamily(document, space) === 'DeviceCMYK') {
    return { kind: 'cmyk', icc: false };
  }
  const [family, stream] = itemsOf(document, space);
  if (nameOf(family) !== 'ICCBased' || stream?.kind !== 'stream' || numberOf(resolve(document, stream.dictionary.get(N))) !== 4) {
    return undefined;
  }
  const range = resolve(document, stream.dictionary.get(RANGE));
  const bounds = itemsOf(document, range).map(numberOf);
  return range === undefined || (bounds.length === 8 && bounds.every((bound, at) => bound === at % 2)) ? { kind: 'cmyk', icc: true } : undefined;
};

// The colour in the alternate space `family` of a tint transform's outputs, clamped to 0 to 1 as the walk clamps a resolved colour, as the model holds it.
const alternateOf = (family: string, outputs: ReadonlyArray<number>): Cmyk | undefined =>
  deviceCmyk(
    family,
    outputs.map(component => Math.min(1, Math.max(0, component))),
  );

/** The model of the colour space `entry`, the ColorSpace entry of an image or a shading. */
export const modelOf = (document: LoadedDocument, reads: ImageReads, entry: ReadonlyPdfDirectObject | undefined): Model | ImageRefusal => {
  const space = resolve(document, entry);
  const cmyk = cmykSpace(document, space);
  if (cmyk !== undefined) {
    return cmyk;
  }
  const items = space?.kind === 'array' ? space.items : [];
  const [family, ...rest] = items.map(item => resolve(document, item));
  switch (nameOf(family)) {
    case 'Indexed': {
      // ISO 32000-1:2008, 8.6.6.3: [/Indexed base hival lookup], the lookup holding (hival + 1) × m bytes, one per component of the base.
      const [base, hival, table] = rest;
      const baseModel = cmykSpace(document, base);
      const high = numberOf(hival);
      const lookup =
        table?.kind === 'string' ? table.bytes : table?.kind === 'stream' && items[3]?.kind === 'reference' ? document.decodeStream(items[3]).data : undefined;
      if (
        baseModel === undefined ||
        high === undefined ||
        !Number.isInteger(high) ||
        high < 0 ||
        high > 255 ||
        lookup === undefined ||
        lookup.length < (high + 1) * 4
      ) {
        return 'color-space';
      }
      return { kind: 'indexed', icc: baseModel.icc, hival: high, lookup };
    }
    case 'Separation': {
      // ISO 32000-1:2008, 8.6.6.4: [/Separation name alternateSpace tintTransform]; the colorants All and None mean something else.
      const [colorant, alternate] = rest;
      const transform = items[3];
      const familyName = plainFamily(document, alternate);
      if (colorant?.kind !== 'name' || transform === undefined || (familyName !== 'DeviceCMYK' && familyName !== 'DeviceGray')) {
        return 'color-space';
      }
      const name = text(colorant.bytes);
      if (name === 'All' || name === 'None') {
        return 'color-space';
      }
      const tint = reads.tintTransform(familyName, transform, entry?.kind === 'reference' ? entry : undefined);
      if (tint === 'color-space') {
        return tint;
      }
      const spot = spotColour(colorant.bytes.slice(), tint.full);
      return spot === undefined ? 'spot-name' : { kind: 'spot', spot, transform: tint };
    }
    default: {
      return 'color-space';
    }
  }
};

// What each code of `bits` bits decodes to through the pair `low` `high` of a Decode array (ISO 32000-1:2008, 8.9.5.2), times `scale`: 255 for the 8-bit sample of a component from 0 to 1, 1 for an Indexed index; undefined for a code that gives no whole number from 0 to `top`, a component further than `TINT_TOLERANCE` from one of the 256 levels or an index further than that from a whole number.
const levels = (bits: number, [low, high]: readonly [number, number], scale: number, top: number): ReadonlyArray<number | undefined> => {
  const maximum = (1 << bits) - 1;
  return Array.from({ length: maximum + 1 }, (_, code) => {
    const value = low + (code * (high - low)) / maximum;
    const level = Math.round(value * scale);
    return Math.abs(value - level / scale) <= TINT_TOLERANCE && level >= 0 && level <= top ? level : undefined;
  });
};

// The Decode array's pairs, `components` of them, or the default pairs where it is absent; undefined where it is not as many numbers.
const decodePairs = (
  document: LoadedDocument,
  dictionary: ReadonlyPdfDictionary,
  defaults: ReadonlyArray<readonly [number, number]>,
): ReadonlyArray<readonly [number, number]> | undefined => {
  const decode = resolve(document, dictionary.get(DECODE));
  if (decode === undefined) {
    return defaults;
  }
  const values = itemsOf(document, decode).map(numberOf);
  if (values.length !== defaults.length * 2) {
    return undefined;
  }
  return defaults.map((_, at) => [values[at * 2] ?? Number.NaN, values[at * 2 + 1] ?? Number.NaN] as const);
};

// Writes the bytes of one row's pixels to `output` from `at` on, or gives false at a code that has no byte.
type RowExpander = (row: Uint8Array, output: Uint8Array, at: number) => boolean;

// What `levels` gives for the codes of each component, one component after the other, -1 where a code has no level, so that a row is expanded by lookups alone.
const levelTable = (tables: ReadonlyArray<ReadonlyArray<number | undefined>>): Int16Array => Int16Array.from(tables.flat(), level => level ?? -1);

// Expands rows of `samples` samples, `components` a pixel, to the level each code has in `table`.
const levelExpander = (table: Int16Array, samples: number, components: number, bits: number): RowExpander => {
  const mask = components - 1;
  return (row, output, at) => {
    for (let index = 0; index < samples; index++) {
      // An image has one component or four here, so the mask gives the component a sample is of.
      const level = table[((index & mask) << bits) + sampleAt(row, index, bits)] ?? -1;
      if (level < 0) {
        return false;
      }
      output[at + index] = level;
    }
    return true;
  };
};

// Expands rows of `width` codes through `table` to indices, and those to the four bytes each has in `lookup`.
const indexExpander =
  (table: Int16Array, lookup: Uint8Array, width: number, bits: number): RowExpander =>
  (row, output, at) => {
    for (let x = 0; x < width; x++) {
      const index = table[sampleAt(row, x, bits)] ?? -1;
      if (index < 0) {
        return false;
      }
      const from = index * 4;
      const to = at + x * 4;
      output[to] = lookup[from] ?? 0;
      output[to + 1] = lookup[from + 1] ?? 0;
      output[to + 2] = lookup[from + 2] ?? 0;
      output[to + 3] = lookup[from + 3] ?? 0;
    }
    return true;
  };

// A plane of `outputs` bytes a pixel of the image `rows`, reserved within the call's raster allowance before any row is read and filled by `expand` from each row as it is read. `image-data` where the rows end before the last one, with the plane's bytes given back, as they are when a read throws; `image-samples` where a code has no byte, only once every row has been read, so that damaged or truncated data is refused as such first.
const plane = (reads: ImageReads, rows: ImageRows, outputs: number, what: string, expand: RowExpander): Uint8Array | 'image-data' | 'image-samples' => {
  const { width, height } = rows;
  const length = width * height * outputs;
  const output = reads.allocate(length, what);
  let y = 0;
  let coded = true;
  let kept = false;
  try {
    for (const row of rows) {
      if (coded && y < height) {
        coded = expand(row, output, y * width * outputs);
      }
      y++;
    }
    if (y < height) {
      return 'image-data';
    }
    kept = true;
    return coded ? output : 'image-samples';
  } finally {
    if (!kept) {
      reads.release(length);
    }
  }
};

// The samples of `source`, `components` bytes a sample, `width` across and `height` down, permuted into `orientation`.
const permute = (reads: ImageReads, source: Uint8Array, components: number, width: number, height: number, turn: Orientation, what: string): Uint8Array => {
  const swap = turn >= 4;
  const flipColumns = (turn & 2) !== 0;
  const flipRows = (turn & 1) !== 0;
  const across = swap ? height : width;
  const down = swap ? width : height;
  const output = reads.allocate(source.length, what);
  for (let y = 0; y < down; y++) {
    for (let x = 0; x < across; x++) {
      const column = flipColumns ? across - 1 - x : x;
      const row = flipRows ? down - 1 - y : y;
      // Swapped, the raster's columns are the image's rows and its rows the image's columns.
      const from = (swap ? column * width + row : row * width + column) * components;
      const to = (y * across + x) * components;
      for (let component = 0; component < components; component++) {
        output[to + component] = source[from + component] ?? 0;
      }
    }
  }
  return output;
};

const pageImage = (
  reads: ImageReads,
  width: number,
  height: number,
  colour: PageImage['colour'],
  approximation: PageImage['approximation'],
  samples: Uint8Array,
  alpha: Uint8Array,
  opaque: boolean,
): PageImage => {
  const planes = new Map<Orientation, ImagePlanes>([[0, { samples, alpha }]]);
  const components = colour.kind === 'cmyk' ? 4 : 1;
  return {
    width,
    height,
    colour,
    approximation,
    oriented: turn => {
      let known = planes.get(turn);
      if (known === undefined) {
        known = {
          samples: samples.length === 0 ? samples : permute(reads, samples, components, width, height, turn, 'permuted raster samples'),
          // A plane of one value is the same in every orientation.
          alpha: opaque ? alpha : permute(reads, alpha, 1, width, height, turn, 'permuted raster alpha'),
        };
        planes.set(turn, known);
      }
      return known;
    },
  };
};

/** Whether an image XObject has a soft mask, an SMask or the opacity its JPEG 2000 data holds (ISO 32000-1:2008, 11.6.5.3; 8.9.5, Table 89, SMaskInData), or may have one: an SMaskInData that is not a number written in its dictionary is taken for one. */
export const hasSoftMask = (document: LoadedDocument, reference: PdfReference): boolean => {
  const image = document.read(reference, { streamData: 'omit' });
  if (image.kind !== 'stream') {
    return true;
  }
  const inData = image.dictionary.get(SMASK_IN_DATA);
  return image.dictionary.has(SMASK) || (inData !== undefined && numberOf(inData) !== 0);
};

// The alpha plane of the soft mask, or why it is refused; a plane of 255 where there is none.
const softMaskAlpha = (
  document: LoadedDocument,
  reads: ImageReads,
  dictionary: ReadonlyPdfDictionary,
  width: number,
  height: number,
): { readonly alpha: Uint8Array; readonly opaque: boolean } | ImageRefusal => {
  if (dictionary.has(MASK)) {
    return 'image-alpha';
  }
  const reference = dictionary.get(SMASK);
  if (reference === undefined) {
    return { alpha: reads.allocate(width * height, 'raster alpha').fill(255), opaque: true };
  }
  if (reference.kind !== 'reference') {
    return 'image-data';
  }
  const mask = document.read(reference, { streamData: 'omit' });
  if (mask.kind !== 'stream') {
    return 'image-data';
  }
  if (refusedFilter(document, mask.dictionary)) {
    return 'image-data';
  }
  if (mask.dictionary.has(MATTE) || plainFamily(document, resolve(document, mask.dictionary.get(COLOR_SPACE))) !== 'DeviceGray') {
    return 'image-alpha';
  }
  const rows = reads.rows(reference);
  if (rows.width !== width || rows.height !== height) {
    return 'image-alpha';
  }
  if (rows.bitsPerComponent === 16) {
    return 'image-samples';
  }
  const [pair] = decodePairs(document, mask.dictionary, [[0, 1]]) ?? [];
  if (pair === undefined) {
    return 'image-samples';
  }
  const table = levelTable([levels(rows.bitsPerComponent, pair, 255, 255)]);
  const alpha = plane(reads, rows, 1, 'raster alpha', levelExpander(table, width, 1, rows.bitsPerComponent));
  return typeof alpha === 'string' ? alpha : { alpha, opaque: false };
};

const readImage = (document: LoadedDocument, reads: ImageReads, reference: PdfReference): PageImage | ImageRefusal => {
  const image = document.read(reference, { streamData: 'omit' });
  if (image.kind !== 'stream') {
    return 'image-data';
  }
  const { dictionary } = image;
  if (refusedFilter(document, dictionary)) {
    return 'image-data';
  }
  const imageMask = resolve(document, dictionary.get(IMAGE_MASK));
  if (imageMask?.kind === 'boolean' && imageMask.value) {
    // ISO 32000-1:2008, 8.9.6.2: a sample of 0 paints, or of 1 under Decode [1 0].
    const [pair] = decodePairs(document, dictionary, [[0, 1]]) ?? [];
    const table = pair?.[0] === 0 && pair[1] === 1 ? Int16Array.of(255, 0) : pair?.[0] === 1 && pair[1] === 0 ? Int16Array.of(0, 255) : undefined;
    if (table === undefined) {
      return 'image-samples';
    }
    const rows = reads.rows(reference);
    const alpha = plane(reads, rows, 1, 'raster alpha', levelExpander(table, rows.width, 1, rows.bitsPerComponent));
    return typeof alpha === 'string' ? alpha : pageImage(reads, rows.width, rows.height, { kind: 'mask' }, undefined, NO_SAMPLES, alpha, false);
  }
  const model = modelOf(document, reads, dictionary.get(COLOR_SPACE));
  if (typeof model === 'string') {
    return model;
  }
  const rows = reads.rows(reference);
  const { width, height, bitsPerComponent } = rows;
  if (bitsPerComponent === 16) {
    return 'image-samples';
  }
  const maximum = (1 << bitsPerComponent) - 1;
  const components = model.kind === 'cmyk' ? 4 : 1;
  // ISO 32000-1:2008, 8.9.5.2, Table 90: Decode maps a code to a component from 0 to 1, or to an index from 0 to 2^n − 1.
  const pairs = decodePairs(document, dictionary, model.kind === 'indexed' ? [[0, maximum]] : Array.from({ length: components }, () => [0, 1] as const));
  if (pairs === undefined) {
    return 'image-samples';
  }
  const table = levelTable(
    pairs.map(pair => (model.kind === 'indexed' ? levels(bitsPerComponent, pair, 1, model.hival) : levels(bitsPerComponent, pair, 255, 255))),
  );
  const alpha = softMaskAlpha(document, reads, dictionary, width, height);
  if (typeof alpha === 'string') {
    return alpha;
  }
  // The alpha is given back where the samples are refused as damaged or truncated, as the samples are.
  let samples: Uint8Array | 'image-data' | 'image-samples';
  let kept = false;
  try {
    samples =
      model.kind === 'indexed'
        ? plane(reads, rows, 4, 'raster samples', indexExpander(table, model.lookup, width, bitsPerComponent))
        : plane(reads, rows, components, 'raster samples', levelExpander(table, width * components, components, bitsPerComponent));
    kept = samples !== 'image-data';
  } finally {
    if (!kept) {
      reads.release(alpha.alpha.length);
    }
  }
  if (typeof samples === 'string') {
    return samples;
  }
  // A spot image is linearized where the tint transform is not linear at a level its samples hold, each level judged once.
  let approximation: PageImage['approximation'] = model.kind !== 'spot' && model.icc ? 'icc-profile-dropped' : undefined;
  if (model.kind === 'spot') {
    const held = new Uint8Array(256);
    for (const level of samples) {
      held[level] = 1;
    }
    if (held.some((seen, level) => seen === 1 && !model.transform.linearAt(reads, level))) {
      approximation = 'tint-transform-linearized';
    }
  }
  return pageImage(
    reads,
    width,
    height,
    model.kind === 'spot' ? { kind: 'spot', spot: model.spot } : { kind: 'cmyk' },
    approximation,
    samples,
    alpha.alpha,
    alpha.opaque,
  );
};

/**
 * Reads an image XObject and its soft mask once and unpacks them to 8-bit planes within `reads`, or gives why the image is refused.
 * Data that is damaged or that the reader does not decode is refused, not thrown; a limit the reads reach throws, as the reads throw it, and so does `reads` past its `maxRasterBytes` or `maxTintEvaluationBytes`.
 */
export const readPageImage = (document: LoadedDocument, reads: ImageReads, reference: PdfReference): PageImage | ImageRefusal => {
  try {
    return readImage(document, reads, reference);
  } catch (error: unknown) {
    if (error instanceof ParseError || error instanceof UnsupportedFeatureError) {
      return 'image-data';
    }
    throw error;
  }
};
