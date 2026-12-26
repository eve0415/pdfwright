import type { SpotColor } from '../model/illustratorDocument.ts';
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
import type { PaintSource } from '@pdfwright/core/inspect';

import { ParseError, ResourceLimitError, UnsupportedFeatureError, createPdfFunctionReader, ownedCopy, pdfName } from '@pdfwright/core';
import { allocateBytes } from '@pdfwright/core/codec';

import { IllustratorResourceLimitError } from '../error/illustratorResourceLimitError.ts';
import { coordinateNumber } from '../model/coordinateNumber.ts';

import { TINT_TOLERANCE, deviceCmyk, linearTint, spotColour } from './colours.ts';

/**
 * Why an image is refused, whatever placement draws it.
 *
 * - `image-data`: data the image reader does not decode, JPXDecode, JBIG2Decode or CCITTFaxDecode (ISO 32000-1:2008, 7.4), or data that is damaged or ends before its last row, of the image or its soft mask.
 * - `image-samples`: samples the model's 8-bit planes cannot hold exactly: 16 bits per component, or a Decode array that maps a code off the 256 levels from 0 to 1, or an Indexed code off the lookup table (8.9.5.2, 8.6.6.3).
 * - `image-alpha`: a Mask entry (8.9.6.3, 8.9.6.4), or a soft mask with a Matte, of another size than the image's or in another space than DeviceGray (11.6.5.3).
 * - `colour-space`: a colour space other than DeviceCMYK, a four-component ICCBased space with the Range 0 to 1, an Indexed space over one of those, and a Separation whose alternate is DeviceCMYK or DeviceGray and whose tint transform can be evaluated.
 * - `spot-name`: a Separation whose colorant name the writer cannot hold.
 */
export type ImageRefusal = 'image-data' | 'image-samples' | 'image-alpha' | 'colour-space' | 'spot-name';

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
  private readonly linear = new Map<number, boolean>();

  constructor(family: 'DeviceCMYK' | 'DeviceGray', tint: PdfFunction, weight: number, full: Cmyk) {
    this.family = family;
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
}

const FUNCTION_TYPE = pdfName('FunctionType').bytes;
const FUNCTIONS = pdfName('Functions').bytes;
// What each function object an evaluation may reach counts besides the decoded bytes of its stream.
const FUNCTION_WEIGHT = 64;
// What each decoded byte of a calculator program (ISO 32000-1:2008, 7.10.5) counts besides itself while the call holds the program read into words: 36, above the 31.8 bytes of heap a byte of the densest program, procedures nested 15 deep in `{{}if}if` chains, and the 28 of repeated `{}if`, took on Node 26 with its data excluded, measured as heap used after a forced collection with 200 programs of each of 13,323 and 13,331 bytes kept.
const PROGRAM_BYTES = 36;

const referenceKey = (reference: PdfReference): string => `${String(reference.objectNumber)} ${String(reference.generation)}`;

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
  private readonly tints = new Map<string, TintTransform | 'colour-space'>();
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
  private object(item: PdfDirectObject): PdfObject {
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

  // The tint transform `value` in the alternate space `family`, kept by its object where it is one, and otherwise by `space`, the reference of the colour space it is in, where there is one.
  tintTransform(family: 'DeviceCMYK' | 'DeviceGray', value: ReadonlyPdfDirectObject, space: PdfReference | undefined): TintTransform | 'colour-space' {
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

  // The tint transform built, with its alternate at tint 1.0, or `colour-space` where it cannot be read or does not give the alternate space's components.
  private readTintTransform(family: 'DeviceCMYK' | 'DeviceGray', value: ReadonlyPdfDirectObject): TintTransform | 'colour-space' {
    const owned = ownedCopy(value);
    let tint: PdfFunction;
    let weight: number;
    try {
      tint = this.reader(owned);
      weight = this.weight(owned);
    } catch (error: unknown) {
      if (error instanceof ParseError || error instanceof UnsupportedFeatureError) {
        return 'colour-space';
      }
      throw error;
    }
    const outputs = this.evaluate(tint, weight, 1);
    const full = outputs.length === (family === 'DeviceCMYK' ? 4 : 1) ? alternateOf(family, outputs) : undefined;
    return full === undefined ? 'colour-space' : new TintTransform(family, tint, weight, full);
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
  /** The device space a Default colour space would replace (ISO 32000-1:2008, 8.6.5.6): DeviceCMYK for an image in it or Indexed over it, and a Separation image's alternate; undefined for an image mask and an ICCBased image. */
  readonly device: 'DeviceCMYK' | 'DeviceGray' | undefined;
  /** Its planes in an orientation, permuted once for each orientation and shared by every placement drawing it so. */
  readonly oriented: (orientation: Orientation) => ImagePlanes;
}

const key = (name: string): Uint8Array => pdfName(name).bytes;
const FILTER = key('Filter');
const IMAGE_MASK = key('ImageMask');
const COLOR_SPACE = key('ColorSpace');
const DECODE = key('Decode');
const SMASK = key('SMask');
const MASK = key('Mask');
const MATTE = key('Matte');
const N = key('N');
const RESOURCES = key('Resources');
const RANGE = key('Range');

// ISO 32000-1:2008, 7.4.1, Table 6: the filters that decode only to images that the image reader does not decode.
const REFUSED_FILTERS: ReadonlySet<string> = new Set(['JPXDecode', 'JBIG2Decode', 'CCITTFaxDecode']);

const decoder = new TextDecoder();
const text = (bytes: Uint8Array): string => decoder.decode(bytes);

const resolve = (document: LoadedDocument, value: ReadonlyPdfDirectObject | undefined): ReadonlyPdfObjectWithoutData | undefined =>
  value?.kind === 'reference' ? document.read(value, { streamData: 'omit' }) : value;

const numberOf = (value: ReadonlyPdfObjectWithoutData | undefined): number | undefined =>
  value?.kind === 'integer' || value?.kind === 'real' ? coordinateNumber(value.value) : undefined;

const nameOf = (value: ReadonlyPdfObjectWithoutData | undefined): string | undefined => (value?.kind === 'name' ? text(value.bytes) : undefined);

const itemsOf = (document: LoadedDocument, value: ReadonlyPdfObjectWithoutData | undefined): ReadonlyArray<ReadonlyPdfObjectWithoutData | undefined> =>
  value?.kind === 'array' ? value.items.map(item => resolve(document, item)) : [];

const refusedFilter = (document: LoadedDocument, dictionary: ReadonlyPdfDictionary): boolean => {
  const filter = resolve(document, dictionary.get(FILTER));
  const names = filter?.kind === 'array' ? itemsOf(document, filter).map(nameOf) : [nameOf(filter)];
  return names.some(name => name !== undefined && REFUSED_FILTERS.has(name));
};

// How the components of a colour space become the model's samples, read from the image dictionary before any sample is.
type Model =
  | { readonly kind: 'cmyk'; readonly icc: boolean }
  | { readonly kind: 'indexed'; readonly icc: boolean; readonly hival: number; readonly lookup: Uint8Array }
  | { readonly kind: 'spot'; readonly spot: SpotColor; readonly transform: TintTransform };

// A four-component ICCBased space whose Range, if any, is 0 to 1 for every component (ISO 32000-1:2008, 8.6.5.5, Table 66), whose components the model holds as they are; undefined for any other space.
const cmykSpace = (document: LoadedDocument, space: ReadonlyPdfObjectWithoutData | undefined): Extract<Model, { kind: 'cmyk' }> | undefined => {
  if (nameOf(space) === 'DeviceCMYK') {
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

// The model of the colour space `entry`, the image's ColorSpace entry.
const modelOf = (document: LoadedDocument, reads: ImageReads, entry: ReadonlyPdfDirectObject | undefined): Model | ImageRefusal => {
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
        return 'colour-space';
      }
      return { kind: 'indexed', icc: baseModel.icc, hival: high, lookup };
    }
    case 'Separation': {
      // ISO 32000-1:2008, 8.6.6.4: [/Separation name alternateSpace tintTransform]; the colorants All and None mean something else.
      const [colorant, alternate] = rest;
      const transform = items[3];
      const familyName = nameOf(alternate);
      if (colorant?.kind !== 'name' || transform === undefined || (familyName !== 'DeviceCMYK' && familyName !== 'DeviceGray')) {
        return 'colour-space';
      }
      const name = text(colorant.bytes);
      if (name === 'All' || name === 'None') {
        return 'colour-space';
      }
      const tint = reads.tintTransform(familyName, transform, entry?.kind === 'reference' ? entry : undefined);
      if (tint === 'colour-space') {
        return tint;
      }
      const spot = spotColour(colorant.bytes.slice(), tint.full);
      return spot === undefined ? 'spot-name' : { kind: 'spot', spot, transform: tint };
    }
    default: {
      return 'colour-space';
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

// The code of sample `index` in a row of `bits`-bit samples (ISO 32000-1:2008, 8.9.3).
const codeAt = (row: Uint8Array, index: number, bits: number): number => {
  if (bits === 8) {
    return row[index] ?? 0;
  }
  const bit = index * bits;
  return ((row[bit >> 3] ?? 0) >> (8 - bits - (bit & 7))) & ((1 << bits) - 1);
};

// A plane of `outputs` bytes a sample of the image `rows`, reserved within the call's raster allowance before any row is read and filled from each row as it is read: each sample's codes, one for each component, go through `expand`, which writes the sample's bytes at `at`. `image-data` where the rows end before the last one, with the plane's bytes given back, as they are when a read throws; `image-samples` where a code has no byte, only once every row has been read, so that damaged or truncated data is refused as such first.
const plane = (
  reads: ImageReads,
  rows: ImageRows,
  outputs: number,
  what: string,
  expand: (codes: (component: number) => number, output: Uint8Array, at: number) => boolean,
): Uint8Array | 'image-data' | 'image-samples' => {
  const { width, height, components, bitsPerComponent } = rows;
  const length = width * height * outputs;
  const output = reads.allocate(length, what);
  let y = 0;
  let coded = true;
  let kept = false;
  try {
    for (const row of rows) {
      for (let x = 0; coded && y < height && x < width; x++) {
        coded = expand(component => codeAt(row, x * components + component, bitsPerComponent), output, (y * width + x) * outputs);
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
  device: PageImage['device'],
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
    device,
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
  if (mask.dictionary.has(MATTE) || nameOf(resolve(document, mask.dictionary.get(COLOR_SPACE))) !== 'DeviceGray') {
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
  const table = levels(rows.bitsPerComponent, pair, 255, 255);
  const alpha = plane(reads, rows, 1, 'raster alpha', (codes, output, at) => {
    const level = table[codes(0)];
    output[at] = level ?? 0;
    return level !== undefined;
  });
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
    const painting = pair?.[0] === 0 && pair[1] === 1 ? 0 : pair?.[0] === 1 && pair[1] === 0 ? 1 : undefined;
    if (painting === undefined) {
      return 'image-samples';
    }
    const rows = reads.rows(reference);
    const alpha = plane(reads, rows, 1, 'raster alpha', (codes, output, at) => {
      output[at] = codes(0) === painting ? 255 : 0;
      return true;
    });
    return typeof alpha === 'string' ? alpha : pageImage(reads, rows.width, rows.height, { kind: 'mask' }, undefined, undefined, NO_SAMPLES, alpha, false);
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
  const tables = pairs.map(pair => (model.kind === 'indexed' ? levels(bitsPerComponent, pair, 1, model.hival) : levels(bitsPerComponent, pair, 255, 255)));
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
        ? plane(reads, rows, 4, 'raster samples', (codes, output, at) => {
            const index = tables[0]?.[codes(0)];
            if (index === undefined) {
              return false;
            }
            output.set(model.lookup.subarray(index * 4, index * 4 + 4), at);
            return true;
          })
        : plane(reads, rows, components, 'raster samples', (codes, output, at) => {
            for (let component = 0; component < components; component++) {
              const level = tables[component]?.[codes(component)];
              if (level === undefined) {
                return false;
              }
              output[at + component] = level;
            }
            return true;
          });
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
    const held = new Set(samples);
    if ([...held].some(level => !model.transform.linearAt(reads, level))) {
      approximation = 'tint-transform-linearized';
    }
  }
  return pageImage(
    reads,
    width,
    height,
    model.kind === 'spot' ? { kind: 'spot', spot: model.spot } : { kind: 'cmyk' },
    approximation,
    model.kind === 'spot' ? model.transform.family : model.icc ? undefined : 'DeviceCMYK',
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

/**
 * How the Default colour spaces of the resource dictionaries an image is drawn under replace the device space `device` (ISO 32000-1:2008, 8.6.5.6), judged as `walkPaints` judges a paint's: `none` where none does; `icc` where each dictionary gives the same four-component ICCBased space for DeviceCMYK, whose components the model holds as they are; `colour-space` where they agree on another ICCBased space, which the model cannot hold; and `default-colour-space` where they give a space that is not ICCBased or do not all give the same one, which renderers resolve differently.
 */
export type DefaultSpace = 'none' | 'icc' | 'colour-space' | 'default-colour-space';

// The resource dictionary of the page or of a form a paint is in, undefined for a form without one, which draws with those around it (7.8.3).
const resourcesOf = (document: LoadedDocument, pageIndex: number, source: PaintSource): ReadonlyPdfDictionary | undefined => {
  let resources: ReadonlyPdfObjectWithoutData | undefined;
  if (source.kind === 'page') {
    resources = resolve(document, document.page(pageIndex).resourcesEntry().value);
  } else if (source.kind === 'form' && source.objectNumber !== undefined) {
    const location = document.objectLocation({ kind: 'reference', objectNumber: source.objectNumber, generation: 0 });
    const form = document.read(
      { kind: 'reference', objectNumber: source.objectNumber, generation: location.kind === 'other-generation' ? location.generation : 0 },
      { streamData: 'omit' },
    );
    resources = form.kind === 'stream' ? resolve(document, form.dictionary.get(RESOURCES)) : undefined;
  }
  return resources?.kind === 'dictionary' ? resources.entries : undefined;
};

const sameValue = (left: ReadonlyPdfDirectObject | undefined, right: ReadonlyPdfDirectObject | undefined): boolean =>
  left === right ||
  (left?.kind === 'reference' && right?.kind === 'reference' && left.objectNumber === right.objectNumber && left.generation === right.generation);

/** How the Default colour spaces of the page's and forms' resource dictionaries in `sources` replace `device` for an image drawn in them. */
export const defaultSpace = (
  document: LoadedDocument,
  pageIndex: number,
  sources: ReadonlyArray<PaintSource>,
  device: 'DeviceCMYK' | 'DeviceGray',
): DefaultSpace => {
  const name = key(device === 'DeviceCMYK' ? 'DefaultCMYK' : 'DefaultGray');
  const entries = sources.flatMap(source => {
    const resources = resourcesOf(document, pageIndex, source);
    if (resources === undefined) {
      return [];
    }
    const spaces = resolve(document, resources.get(COLOR_SPACE));
    return [spaces?.kind === 'dictionary' ? spaces.entries.get(name) : undefined];
  });
  const innermost = entries.at(-1);
  if (!entries.every(entry => sameValue(entry, innermost))) {
    return 'default-colour-space';
  }
  if (innermost === undefined) {
    return 'none';
  }
  const [family, stream] = itemsOf(document, resolve(document, innermost));
  if (nameOf(family) !== 'ICCBased') {
    return 'default-colour-space';
  }
  return device === 'DeviceCMYK' && stream?.kind === 'stream' && numberOf(resolve(document, stream.dictionary.get(N))) === 4 ? 'icc' : 'colour-space';
};
