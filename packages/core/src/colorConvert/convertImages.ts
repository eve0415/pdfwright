import type { ColorSource } from '../color/createColorTransform.ts';
import type { DocumentInternals } from '../document/documentInternals.ts';
import type { DeclaredImage, StreamProducer } from '../document/editedObjects.ts';
import type { LoadedDocument } from '../document/loadDocument.ts';
import type { PredictorParameters } from '../filter/predictor.ts';
import type { IccProfile } from '../icc/iccProfile.ts';
import type { RenderingIntent } from '../icc/iccStructure.ts';
import type { PdfStream } from '../object/objectValues.ts';
import type { PdfDirectObject, PdfReference } from '../object/pdfObject.ts';
import type { StreamBytes } from '../object/streamBytes.ts';
import type { ResourceVisit } from '../resourceGraph/walkResources.ts';
import type { RowMatte } from './imageRows.ts';
import type { PaintPlan } from './paintScan.ts';
import type { RewriteColorOptions } from './rewriteContent.ts';
import type { SourceSpace } from './sourceSpace.ts';

import { internalsOf } from '../document/documentInternals.ts';
import { allocate, allocateBytes } from '../error/allocation.ts';
import { ParseError } from '../error/parseError.ts';
import { ResourceLimitError } from '../error/resourceLimitError.ts';
import { UnsupportedFeatureError } from '../error/unsupportedFeatureError.ts';
import { ValidationError } from '../error/validationError.ts';
import { undoPredictor } from '../filter/predictor.ts';
import { decodedBytes } from '../filter/readStream.ts';
import { createDeflateStream } from '../flate/deflate.ts';
import { inflateStreamChunksOnce } from '../flate/inflate.ts';
import { decodeJpeg } from '../jpeg/decodeJpeg.ts';
import { PdfDictionaryEntries } from '../object/pdfDictionaryEntries.ts';
import { pdfArray, pdfInteger, pdfName } from '../object/pdfObject.ts';
import { memoryStreamBytes, streamSpans } from '../object/streamBytes.ts';
import { chargeImage, currentMeter } from '../operation/operation.ts';

import { conversionTransform } from './conversionTransforms.ts';
import { deleteDiscarded } from './discardedObjects.ts';
import { chargedRows, chargeImageRead, drainRows } from './drainRows.ts';
import { convertImageRow, imageByteRows, readImageSample } from './imageRows.ts';
import { jpxColorFamily } from './jpxColor.ts';
import { CategoriesSeen, pageResources, pagesWalk } from './pageResources.ts';
import { scanPaint } from './paintScan.ts';
import { resolveSourceSpace, spaceKey } from './sourceSpace.ts';

export interface ImageConversionReport {
  readonly converted: number;
  readonly keptRgbImages: ReadonlyArray<{
    readonly ref: PdfReference;
    readonly filter: 'DCTDecode' | 'JPXDecode';
    readonly tagged: 'added' | 'existing' | 'jpx-colr';
  }>;
}

/** What the resource dictionaries that the image pass goes through hold for the passes after it, so that a document pays for the passes it needs. */
export interface ResourceSurvey {
  /** A ColorSpace category, or an image in an Indexed, Separation or DeviceN space, which the passes over those spaces convert. */
  colorSpaces: boolean;
  /** A Shading or Pattern category, which the shading passes convert. */
  shadings: boolean;
}

interface ImagePlan {
  readonly reference: PdfReference;
  readonly image: PdfStream;
  readonly source: SourceSpace;
  readonly filter: 'DCTDecode' | 'JPXDecode' | undefined;
  readonly converted: StreamProducer | undefined;
  readonly stencil: StreamProducer | undefined;
  readonly outputBits: number | undefined;
  readonly explicitColorSpace: PdfDirectObject | undefined;
  readonly matte: SoftMaskMatte | undefined;
}

interface ImageScan {
  readonly document: LoadedDocument;
  readonly internals: DocumentInternals;
  readonly options: RewriteColorOptions;
  readonly plans: Array<ImagePlan>;
  readonly seen: Map<number, string>;
  /** The intent in force where content paints each image without an Intent entry, by object number, or `conflict` for one painted under more than one. */
  readonly uses: Map<number, RenderingIntent | 'conflict'>;
  readonly categories: CategoriesSeen;
  readonly survey: ResourceSurvey | undefined;
  /** The first resolved space of each colour source, by `spaceKey`, so that the images in one ICC profile hold one parsed copy of it. */
  readonly spaces: Map<string, SourceSpace>;
}

interface EncodedImageData {
  readonly data: StreamProducer;
  readonly bits: number;
  readonly stencil: StreamProducer | undefined;
  readonly matte: SoftMaskMatte | undefined;
}

interface ImageGeometry {
  readonly width: number;
  readonly height: number;
  readonly bits: number;
  readonly channels: number;
  readonly inputRow: number;
  readonly outputBits: number;
  readonly ranges: ReadonlyArray<number> | undefined;
  readonly matte: SoftMaskMatte | undefined;
}

/** A soft mask whose Matte says the parent image's samples were preblended with that colour. */
interface SoftMaskMatte {
  readonly reference: PdfReference;
  readonly mask: PdfStream;
  readonly values: ReadonlyArray<number>;
  readonly geometry: ImageGeometry;
  readonly decode: ReadonlyArray<number>;
}

const XOBJECT = pdfName('XObject').bytes;
const SHADING = pdfName('Shading').bytes;
const PATTERN = pdfName('Pattern').bytes;
const SUBTYPE = pdfName('Subtype').bytes;
const COLOR_SPACE = pdfName('ColorSpace').bytes;
const DEFAULT_RGB = pdfName('DefaultRGB').bytes;
const FILTER = pdfName('Filter').bytes;
const DECODE_PARMS = pdfName('DecodeParms').bytes;
const DECODE = pdfName('Decode').bytes;
const IMAGE_MASK = pdfName('ImageMask').bytes;
const MASK = pdfName('Mask').bytes;
const SOFT_MASK = pdfName('SMask').bytes;
const MATTE = pdfName('Matte').bytes;
const TYPE = pdfName('Type').bytes;
const BITS = pdfName('BitsPerComponent').bytes;
const WIDTH = pdfName('Width').bytes;
const HEIGHT = pdfName('Height').bytes;
const INTENT = pdfName('Intent').bytes;
const N = pdfName('N').bytes;
const COLOR_TRANSFORM = pdfName('ColorTransform').bytes;
const MAX_IMAGE_WORKING_BYTES = 4 * 1024 * 1024;

const invalid = (detail: string): never => {
  throw new ValidationError(detail, 'color-space');
};

const deref = (scan: ImageScan, value: PdfDirectObject | undefined): PdfDirectObject | PdfStream | undefined => scan.internals.objects.deref(value);

const imageNumber = (scan: ImageScan, image: PdfStream, key: Uint8Array): number => {
  const value = deref(scan, image.dictionary.get(key));
  if (value?.kind !== 'integer' || !Number.isSafeInteger(value.value) || value.value < 1) {
    return invalid('image dimensions or bit depth are invalid');
  }
  return value.value;
};

const filterNames = (scan: ImageScan, image: PdfStream): Array<string> => {
  const value = deref(scan, image.dictionary.get(FILTER));
  let entries: ReadonlyArray<PdfDirectObject> = [];
  if (value?.kind === 'array') {
    entries = value.items;
  } else if (value !== undefined) {
    if (value.kind !== 'name') {
      return invalid('image filter is not a name');
    }
    entries = [value];
  }
  return entries.map(item => {
    const resolved = deref(scan, item);
    if (resolved?.kind !== 'name') {
      return invalid('image filter is not a name');
    }
    const name = new TextDecoder('latin1').decode(resolved.bytes);
    if (name === 'DCT') {
      return 'DCTDecode';
    }
    if (name === 'Fl') {
      return 'FlateDecode';
    }
    return name;
  });
};

const compressedFilter = (names: ReadonlyArray<string>): 'DCTDecode' | 'JPXDecode' | undefined => {
  if (names.includes('JPXDecode')) {
    return 'JPXDecode';
  }
  if (names.includes('DCTDecode')) {
    return 'DCTDecode';
  }
  return undefined;
};

const colorSource = (space: SourceSpace): ColorSource | undefined => (space.kind === 'rgb' || space.kind === 'gray' ? space.source : undefined);

const explicitDefaultRgb = (scan: ImageScan, resources: PdfDictionaryEntries): PdfDirectObject => {
  const category = deref(scan, resources.get(COLOR_SPACE));
  if (category?.kind !== 'dictionary') {
    return invalid('DefaultRGB resource is missing');
  }
  const value = category.entries.get(DEFAULT_RGB);
  if (value === undefined) {
    return invalid('DefaultRGB resource is missing');
  }
  const resolved = deref(scan, value);
  if (resolved?.kind === 'array') {
    return resolved;
  }
  if (value.kind === 'reference') {
    return value;
  }
  return invalid('DefaultRGB cannot be made explicit on an image');
};

const intentName = (value: PdfDirectObject | PdfStream | undefined): RenderingIntent | undefined => {
  if (value?.kind !== 'name') {
    return undefined;
  }
  const name = new TextDecoder('latin1').decode(value.bytes);
  if (name === 'Perceptual') {
    return 'perceptual';
  }
  if (name === 'Saturation') {
    return 'saturation';
  }
  if (name === 'AbsoluteColorimetric') {
    return 'absoluteColorimetric';
  }
  return 'relativeColorimetric';
};

// An image's samples are converted with one intent, so an image that content paints under two is refused here, where the conversion takes its intent; an image that keeps its samples takes none.
const paintedIntent = (scan: ImageScan, reference: PdfReference): RenderingIntent | undefined => {
  const intent = scan.uses.get(reference.objectNumber);
  if (intent === 'conflict') {
    throw new ValidationError('shared image is used under different rendering intents', 'color-space');
  }
  return intent;
};

/** The intent an image's samples are converted with. */
const intentFor = (scan: ImageScan, image: PdfStream, reference: PdfReference): RenderingIntent =>
  scan.options.intent === undefined || scan.options.intent === 'document'
    ? (intentName(deref(scan, image.dictionary.get(INTENT))) ?? paintedIntent(scan, reference) ?? 'relativeColorimetric')
    : scan.options.intent;

const decodeArray = (scan: ImageScan, image: PdfStream, channels: number): Array<number> | undefined => {
  const value = deref(scan, image.dictionary.get(DECODE));
  if (value === undefined) {
    return undefined;
  }
  if (value.kind !== 'array' || value.items.length !== channels * 2) {
    return invalid('image Decode array has the wrong length');
  }
  const values: Array<number> = [];
  for (const item of value.items) {
    const component = deref(scan, item);
    if (component?.kind !== 'integer' && component?.kind !== 'real') {
      return invalid('image Decode entry is not numeric');
    }
    if (typeof component.value !== 'number') {
      return invalid('image Decode entry is not numeric');
    }
    values.push(component.value);
  }
  return values;
};

const maskRanges = (scan: ImageScan, image: PdfStream, config: { channels: number; bits: number }): ReadonlyArray<number> | undefined => {
  const { channels, bits } = config;
  const mask = deref(scan, image.dictionary.get(MASK));
  if (mask?.kind !== 'array') {
    return undefined;
  }
  if (mask.items.length !== channels * 2) {
    return invalid('image colour-key mask has the wrong number of ranges');
  }
  const maximum = 2 ** bits - 1;
  const ranges: Array<number> = [];
  for (const item of mask.items) {
    const value = deref(scan, item);
    if (value?.kind !== 'integer' || value.value < 0 || value.value > maximum) {
      return invalid('image colour-key mask range is invalid');
    }
    ranges.push(value.value);
  }
  return ranges;
};

/** The stencil row of a colour-keyed image row, with bit 1 for each keyed pixel. */
export const stencilRow = (row: Uint8Array, config: { width: number; channels: number; bits: number; ranges: ReadonlyArray<number> }): Uint8Array => {
  const { width, channels, bits, ranges } = config;
  // ISO 32000-1:2008, 8.9.6.4 tests the raw samples before Decode; 8.9.6.2 makes stencil bit 1 transparent by default.
  const stencil = allocateBytes(Math.ceil(width / 8), 'a stencil row of a colour-keyed image');
  for (let pixel = 0; pixel < width; pixel++) {
    let keyed = true;
    for (let channel = 0; channel < channels; channel++) {
      const value = readImageSample(row, pixel * channels + channel, bits);
      if (value < (ranges[channel * 2] ?? 0) || value > (ranges[channel * 2 + 1] ?? -1)) {
        keyed = false;
      }
    }
    if (keyed) {
      stencil[Math.floor(pixel / 8)] = (stencil[Math.floor(pixel / 8)] ?? 0) + 2 ** (7 - (pixel % 8));
    }
  }
  return stencil;
};

const imageBits = (scan: ImageScan, image: PdfStream): number => {
  const bits = imageNumber(scan, image, BITS);
  if (![1, 2, 4, 8, 16].includes(bits)) {
    return invalid('image BitsPerComponent is unsupported');
  }
  return bits;
};

const softMaskMatte = (scan: ImageScan, image: PdfStream, parent: { width: number; height: number; channels: number }): SoftMaskMatte | undefined => {
  const reference = image.dictionary.get(SOFT_MASK);
  const mask = deref(scan, reference);
  if (mask?.kind !== 'stream') {
    return undefined;
  }
  const matte = deref(scan, mask.dictionary.get(MATTE));
  if (matte === undefined) {
    return undefined;
  }
  if (reference?.kind !== 'reference') {
    return invalid('soft-mask image must be indirect');
  }
  // ISO 32000-1:2008, 11.6.5.3, Table 146: Matte has one component per component of the parent image's colour space, and a preblended image and its soft mask have the same Width and Height.
  if (matte.kind !== 'array' || matte.items.length !== parent.channels) {
    return invalid('soft-mask Matte does not match the image colour space');
  }
  const values = matte.items.map(item => {
    const component = deref(scan, item);
    if (component?.kind !== 'integer' && component?.kind !== 'real') {
      return invalid('soft-mask Matte entry is not numeric');
    }
    if (typeof component.value !== 'number') {
      return invalid('soft-mask Matte entry is not numeric');
    }
    return component.value;
  });
  const width = imageNumber(scan, mask, WIDTH);
  const height = imageNumber(scan, mask, HEIGHT);
  if (width !== parent.width || height !== parent.height) {
    return invalid('preblended image and its soft mask differ in size');
  }
  const bits = imageBits(scan, mask);
  const geometry: ImageGeometry = {
    width,
    height,
    bits,
    channels: 1,
    inputRow: Math.ceil((width * bits) / 8),
    outputBits: 8,
    ranges: undefined,
    matte: undefined,
  };
  return { reference, mask, values, geometry, decode: decodeArray(scan, mask, 1) ?? [0, 1] };
};

const imageGeometry = (scan: ImageScan, image: PdfStream, space: SourceSpace): ImageGeometry => {
  const width = imageNumber(scan, image, WIDTH);
  const height = imageNumber(scan, image, HEIGHT);
  const bits = imageBits(scan, image);
  const channels = space.kind === 'rgb' ? 3 : 1;
  const inputRow = Math.ceil((width * channels * bits) / 8);
  const outputBits = bits === 16 ? 16 : 8;
  const outputRowBytes = width * 4 * (outputBits / 8);
  const ranges = maskRanges(scan, image, { channels, bits });
  const maskRowBytes = ranges === undefined ? 0 : Math.ceil(width / 8);
  const matte = softMaskMatte(scan, image, { width, height, channels });
  const alphaRowBytes = matte === undefined ? 0 : matte.geometry.inputRow * 3 + width * Float64Array.BYTES_PER_ELEMENT;
  const workingBytes = inputRow * 3 + outputRowBytes + maskRowBytes + alphaRowBytes;
  if (!Number.isSafeInteger(inputRow * height) || !Number.isSafeInteger(workingBytes) || workingBytes > scan.internals.maxDecodedBytes) {
    throw new ResourceLimitError('max-decoded-bytes', `RGB image rows exceed maxDecodedBytes (${String(scan.internals.maxDecodedBytes)} bytes)`);
  }
  return { width, height, bits, channels, inputRow, outputBits, ranges, matte };
};

const imagePredictor = (scan: ImageScan, image: PdfStream): PredictorParameters => {
  const parameters = deref(scan, image.dictionary.get(DECODE_PARMS));
  const parms = parameters?.kind === 'array' ? deref(scan, parameters.items[0]) : parameters;
  const predictorValue = parms?.kind === 'dictionary' ? deref(scan, parms.entries.get(pdfName('Predictor').bytes)) : undefined;
  const colorsValue = parms?.kind === 'dictionary' ? deref(scan, parms.entries.get(pdfName('Colors').bytes)) : undefined;
  const bitsValue = parms?.kind === 'dictionary' ? deref(scan, parms.entries.get(pdfName('BitsPerComponent').bytes)) : undefined;
  const columnsValue = parms?.kind === 'dictionary' ? deref(scan, parms.entries.get(pdfName('Columns').bytes)) : undefined;
  return {
    predictor: predictorValue?.kind === 'integer' ? predictorValue.value : 1,
    colors: colorsValue?.kind === 'integer' ? colorsValue.value : 1,
    bitsPerComponent: bitsValue?.kind === 'integer' ? bitsValue.value : 8,
    columns: columnsValue?.kind === 'integer' ? columnsValue.value : 1,
  };
};

class ImageChunkCursor {
  private readonly iterator: Iterator<Uint8Array>;
  private current: IteratorResult<Uint8Array>;
  private position = 0;

  constructor(chunks: Iterable<Uint8Array>) {
    this.iterator = chunks[Symbol.iterator]();
    this.current = this.iterator.next();
  }

  private advance(): void {
    while (this.current.done !== true && this.position === this.current.value.length) {
      this.current = this.iterator.next();
      this.position = 0;
    }
  }

  take(length: number): Uint8Array {
    const output = allocateBytes(length, 'an encoded image row');
    let filled = 0;
    while (filled < length) {
      this.advance();
      if (this.current.done === true) {
        return invalid('decoded image length does not match its dimensions');
      }
      const count = Math.min(this.current.value.length - this.position, length - filled);
      output.set(this.current.value.subarray(this.position, this.position + count), filled);
      this.position += count;
      filled += count;
    }
    return output;
  }

  hasMore(): boolean {
    this.advance();
    return this.current.done !== true;
  }
}

const flateImageChunks = function* (data: StreamBytes, expected: number): Generator<Uint8Array> {
  try {
    // The rows are charged by chargeImageRead, so the meter here only runs the stop checks.
    yield* inflateStreamChunksOnce(data, { maxOutputBytes: expected, meter: undefined, stops: currentMeter() });
  } catch (error: unknown) {
    // ISO 32000-1:2008, 8.9.3 and 7.4.4.4: the image dimensions and predictor determine the number of bytes in the rows.
    // Only the inflater's output limit means that; a failed or refused read of the source and a spent budget pass through.
    if (error instanceof ResourceLimitError && error.reason === 'max-output-bytes') {
      invalid('decoded image length does not match its dimensions');
    }
    throw error;
  }
};

const imageRows = function* (scan: ImageScan, image: PdfStream, geometry: ImageGeometry): Generator<Uint8Array> {
  const filters = filterNames(scan, image);
  const settings = imagePredictor(scan, image);
  const encodedRow = geometry.inputRow + (settings.predictor >= 10 ? 1 : 0);
  const expected = encodedRow * geometry.height;
  // Other filters charge their encoded input through decodeStream.
  const flate = filters.length === 1 && filters[0] === 'FlateDecode';
  if (filters.length > 0 && !flate) {
    chargeImage(geometry, geometry.inputRow * geometry.height);
    const data = decodedBytes(scan.internals, image);
    if (typeof data === 'string') {
      throw new ValidationError(`image data cannot be decoded: ${data}`, 'color-space');
    }
    if (data.byteLength !== geometry.inputRow * geometry.height) {
      invalid('decoded image length does not match its dimensions');
    }
    yield* imageByteRows(data, geometry.inputRow);
    return;
  }
  chargeImageRead({ image: geometry, declared: geometry.inputRow * geometry.height, encoded: image.data });
  const chunks = flate ? flateImageChunks(image.data, expected) : streamSpans(image.data);
  const cursor = new ImageChunkCursor(chunks);
  let previous: Uint8Array = allocateBytes(geometry.inputRow, 'the row before the first image row');
  for (let row = 0; row < geometry.height; row++) {
    const encoded = cursor.take(encodedRow);
    let decoded: Uint8Array = encoded;
    if (settings.predictor >= 10) {
      const pair = allocateBytes(geometry.inputRow + 1 + encodedRow, 'an image row and the row before it');
      pair.set(previous, 1);
      pair.set(encoded, geometry.inputRow + 1);
      decoded = undoPredictor(pair, settings, undefined).subarray(geometry.inputRow);
    } else if (settings.predictor !== 1) {
      decoded = undoPredictor(encoded, settings, undefined);
    }
    if (decoded.length !== geometry.inputRow) {
      invalid('decoded image row has the wrong width');
    }
    previous = decoded;
    yield decoded;
  }
  if (cursor.hasMore()) {
    invalid('decoded image length does not match its dimensions');
  }
};

const alphaRow = (row: Uint8Array, matte: SoftMaskMatte): Float64Array => {
  const { width, bits } = matte.geometry;
  const maximum = 2 ** bits - 1;
  const start = matte.decode[0] ?? 0;
  const end = matte.decode[1] ?? 1;
  // ISO 32000-1:2008, 8.9.5.2 and 11.6.5.3: soft-mask samples map through the mask's Decode array to alpha.
  const alpha = allocate(Float64Array, width, "a row of a soft mask's alpha");
  for (let pixel = 0; pixel < width; pixel++) {
    alpha[pixel] = start + (readImageSample(row, pixel, bits) / maximum) * (end - start);
  }
  return alpha;
};

/** Pairs each image row with the matte and alpha its samples were preblended with. */
const withMatte = function* (scan: ImageScan, rows: Iterable<Uint8Array>, matte: SoftMaskMatte | undefined): Generator<[Uint8Array, RowMatte | undefined]> {
  if (matte === undefined) {
    for (const row of rows) {
      yield [row, undefined];
    }
    return;
  }
  const alphas = imageRows(scan, matte.mask, matte.geometry);
  for (const row of rows) {
    const alpha = alphas.next();
    if (alpha.done === true) {
      throw new ValidationError('soft-mask data is shorter than its image', 'color-space');
    }
    yield [row, { values: matte.values, alpha: alphaRow(alpha.value, matte) }];
  }
};

const checkSoftMaskRows = (scan: ImageScan, matte: SoftMaskMatte | undefined): void => {
  if (matte === undefined) {
    return;
  }
  const rows = imageRows(scan, matte.mask, matte.geometry);
  drainRows(rows);
};

// The images a converted image's producer reads, keyed and sized as it charges them: the image, then the soft mask whose Matte its rows are blended with.
const declaredImages = (image: DeclaredImage, matte: SoftMaskMatte | undefined): ReadonlyArray<DeclaredImage> =>
  matte === undefined ? [image] : [image, { image: matte.geometry, declared: matte.geometry.inputRow * matte.geometry.height }];

const convertPixels = (scan: ImageScan, image: PdfStream, target: { space: SourceSpace; reference: PdfReference }): EncodedImageData => {
  const { space, reference } = target;
  const source = colorSource(space);
  if (source === undefined) {
    return invalid('image colour space cannot be converted');
  }
  const geometry = imageGeometry(scan, image, space);
  const { width, bits, channels, outputBits, ranges, matte } = geometry;
  const rows = imageRows(scan, image, geometry);
  drainRows(rows);
  checkSoftMaskRows(scan, matte);
  const { options } = scan;
  const intent = intentFor(scan, image, reference);
  // Built here so that a profile no transform can be made from is refused before anything is written.
  conversionTransform(options, source, intent);
  const decode = decodeArray(scan, image, channels);
  // As imageRows charges the image.
  const declared = { image: geometry, declared: geometry.inputRow * geometry.height };
  const data: StreamProducer = Object.assign(
    function* () {
      const transform = conversionTransform(options, source, intent);
      const deflater = createDeflateStream();
      for (const [input, rowMatte] of withMatte(scan, imageRows(scan, image, geometry), matte)) {
        yield* deflater.push(convertImageRow(input, { width, channels, bits, transform, decode, matte: rowMatte }));
      }
      yield deflater.finish();
    },
    { images: declaredImages(declared, matte) },
  );
  const stencil: StreamProducer | undefined =
    ranges === undefined
      ? undefined
      : Object.assign(
          function* () {
            const deflater = createDeflateStream();
            for (const input of imageRows(scan, image, geometry)) {
              yield* deflater.push(stencilRow(input, { width, channels, bits, ranges }));
            }
            yield deflater.finish();
          },
          { images: [declared] },
        );
  return { data, bits: outputBits, stencil, matte };
};

const jpegColorTransform = (scan: ImageScan, image: PdfStream): 0 | 1 | undefined => {
  const parameters = deref(scan, image.dictionary.get(DECODE_PARMS));
  const dictionary = parameters?.kind === 'array' ? deref(scan, parameters.items[0]) : parameters;
  if (dictionary === undefined || dictionary.kind === 'null') {
    return undefined;
  }
  if (dictionary.kind !== 'dictionary') {
    throw new ParseError('JPEG DecodeParms must be a dictionary', 0);
  }
  const value = deref(scan, dictionary.entries.get(COLOR_TRANSFORM));
  if (value === undefined) {
    return undefined;
  }
  if (value.kind !== 'integer' || (value.value !== 0 && value.value !== 1)) {
    throw new ParseError('JPEG ColorTransform must be 0 or 1', 0);
  }
  return value.value;
};

const transcodeJpegImage = (
  scan: ImageScan,
  input: { readonly reference: PdfReference; readonly image: PdfStream; readonly space: SourceSpace },
): EncodedImageData => {
  const { reference, image, space } = input;
  if (space.kind !== 'rgb') {
    throw new UnsupportedFeatureError('compressed non-RGB JPEG conversion is unavailable', 'compressed-rgb-image');
  }
  const geometry = imageGeometry(scan, image, space);
  if (geometry.bits !== 8) {
    return invalid('JPEG image BitsPerComponent must be 8');
  }
  // ISO 32000-1:2008, 7.4.8, Table 13: DecodeParms ColorTransform applies only when Adobe APP14 does not override it.
  const maxRowBytes = Math.min(scan.internals.maxDecodedBytes, MAX_IMAGE_WORKING_BYTES);
  const colorTransform = jpegColorTransform(scan, image);
  const { maxDecodedBytes } = scan.internals;
  const read = { image: geometry, declared: 3 * geometry.width * geometry.height, encoded: image.data };
  // Charged before the JPEG is parsed, so that a declared size past the budget is refused before any of it is decoded.
  chargeImage(read.image, read.declared);
  const jpeg = decodeJpeg(
    memoryStreamBytes(image.data),
    colorTransform === undefined ? { maxRowBytes, maxDecodedBytes } : { maxRowBytes, maxDecodedBytes, colorTransform },
  );
  if (jpeg.components !== 3 || jpeg.width !== geometry.width || jpeg.height !== geometry.height) {
    return invalid('JPEG frame geometry differs from the image dictionary');
  }
  const rows = chargedRows(read, () => jpeg.rows());
  drainRows(rows);
  const { matte } = geometry;
  checkSoftMaskRows(scan, matte);
  const { options } = scan;
  const { source } = space;
  const intent = intentFor(scan, image, reference);
  // Built here so that a profile no transform can be made from is refused before anything is written.
  conversionTransform(options, source, intent);
  const decode = decodeArray(scan, image, 3);
  const data: StreamProducer = Object.assign(
    function* () {
      const transform = conversionTransform(options, source, intent);
      const deflater = createDeflateStream();
      for (const [row, rowMatte] of withMatte(
        scan,
        chargedRows(read, () => jpeg.rows()),
        matte,
      )) {
        yield* deflater.push(convertImageRow(row, { width: geometry.width, channels: 3, bits: 8, transform, decode, matte: rowMatte }));
      }
      yield deflater.finish();
    },
    { images: declaredImages(read, matte) },
  );
  const { ranges } = geometry;
  const stencil: StreamProducer | undefined =
    ranges === undefined
      ? undefined
      : Object.assign(
          function* () {
            const deflater = createDeflateStream();
            for (const row of chargedRows(read, () => jpeg.rows())) {
              yield* deflater.push(stencilRow(row, { width: geometry.width, channels: 3, bits: 8, ranges }));
            }
            yield deflater.finish();
          },
          { images: [read] },
        );
  return { data, bits: 8, stencil, matte };
};

const planUntaggedJpx = (scan: ImageScan, target: { reference: PdfReference; image: PdfStream }): void => {
  const { reference, image } = target;
  if (scan.seen.has(reference.objectNumber)) {
    return;
  }
  const family = jpxColorFamily(image.data, Math.min(scan.internals.maxDecodedBytes, MAX_IMAGE_WORKING_BYTES));
  if (family === undefined) {
    throw new UnsupportedFeatureError('JPX image has no classifiable colour space', 'jpx-color-space');
  }
  scan.seen.set(reference.objectNumber, 'jpx-colr');
  if (family !== 'rgb') {
    return;
  }
  if (scan.options.compressedRgbImages === 'refuse' || scan.options.compressedRgbImages === 'transcode') {
    throw new UnsupportedFeatureError('compressed RGB image conversion is unavailable', 'compressed-rgb-image');
  }
  scan.plans.push({
    reference,
    image,
    source: { kind: 'untouched' },
    filter: 'JPXDecode',
    converted: undefined,
    stencil: undefined,
    outputBits: undefined,
    explicitColorSpace: undefined,
    matte: undefined,
  });
};

const planCompressedRgb = (
  scan: ImageScan,
  input: {
    reference: PdfReference;
    image: PdfStream;
    space: SourceSpace;
    filter: 'DCTDecode' | 'JPXDecode';
    color: PdfDirectObject;
    resources: PdfDictionaryEntries;
    filters: ReadonlyArray<string>;
  },
): void => {
  if (scan.options.compressedRgbImages === 'refuse') {
    throw new UnsupportedFeatureError('compressed RGB image conversion is unavailable', 'compressed-rgb-image');
  }
  if (scan.options.compressedRgbImages === 'transcode') {
    if (input.filter !== 'DCTDecode' || input.filters.length !== 1) {
      throw new UnsupportedFeatureError('only a single DCTDecode filter can be transcoded', 'compressed-rgb-image');
    }
    const converted = transcodeJpegImage(scan, input);
    scan.plans.push({
      reference: input.reference,
      image: input.image,
      source: input.space,
      filter: undefined,
      converted: converted.data,
      stencil: converted.stencil,
      outputBits: converted.bits,
      explicitColorSpace: undefined,
      matte: converted.matte,
    });
    return;
  }
  if (input.space.kind === 'rgb' && input.space.source.kind === 'icc' && input.space.source.profile.bytes.length > MAX_IMAGE_WORKING_BYTES) {
    throw new ResourceLimitError('image-working-bytes', `RGB image profile exceeds the in-memory ceiling (${String(MAX_IMAGE_WORKING_BYTES)} bytes)`);
  }
  const explicitColorSpace =
    deref(scan, input.color)?.kind === 'name' && input.space.kind === 'rgb' && input.space.source.kind === 'calRGB'
      ? explicitDefaultRgb(scan, input.resources)
      : undefined;
  scan.plans.push({
    reference: input.reference,
    image: input.image,
    source: input.space,
    filter: input.filter,
    converted: undefined,
    stencil: undefined,
    outputBits: undefined,
    explicitColorSpace,
    matte: undefined,
  });
};

const planImage = (scan: ImageScan, target: { reference: PdfReference; image: PdfStream }, resources: PdfDictionaryEntries): void => {
  const { reference, image } = target;
  // ISO 32000-1:2008, 8.9.5 Table 89: ColorSpace is required except for JPXDecode images and forbidden for image masks.
  const masked = deref(scan, image.dictionary.get(IMAGE_MASK));
  if (masked?.kind === 'boolean' && masked.value) {
    return;
  }
  const filters = filterNames(scan, image);
  const compressed = compressedFilter(filters);
  const color = image.dictionary.get(COLOR_SPACE);
  if (color === undefined) {
    if (compressed === 'JPXDecode') {
      planUntaggedJpx(scan, target);
      return;
    }
    return invalid('image ColorSpace is missing');
  }
  const resolved = resolveSourceSpace(scan.document, color, {
    resources,
    sourceRgbProfile: scan.options.sourceRgbProfile,
    options: { iccGray: scan.options.iccGray ?? 'convert' },
  });
  if (resolved.kind !== 'rgb' && resolved.kind !== 'gray') {
    if (scan.survey !== undefined && resolved.kind !== 'deviceGray' && resolved.kind !== 'deviceCmyk' && resolved.kind !== 'untouched') {
      scan.survey.colorSpaces = true;
    }
    return;
  }
  const key = spaceKey(resolved);
  const previous = scan.seen.get(reference.objectNumber);
  if (previous !== undefined && previous !== key) {
    throw new ValidationError('shared image has conflicting source colour spaces', 'color-space');
  }
  if (previous !== undefined) {
    return;
  }
  scan.seen.set(reference.objectNumber, key);
  const space = scan.spaces.get(key) ?? resolved;
  scan.spaces.set(key, space);
  if (compressed !== undefined) {
    planCompressedRgb(scan, { reference, image, space, filter: compressed, color, resources, filters });
    return;
  }
  const converted = convertPixels(scan, image, { space, reference });
  scan.plans.push({
    reference,
    image,
    source: space,
    filter: undefined,
    converted: converted.data,
    stencil: converted.stencil,
    outputBits: converted.bits,
    explicitColorSpace: undefined,
    matte: converted.matte,
  });
};

const scanResources = (scan: ImageScan, visit: ResourceVisit): void => {
  if (scan.survey !== undefined) {
    scan.survey.colorSpaces ||= visit.resources.has(COLOR_SPACE);
    scan.survey.shadings ||= visit.resources.has(SHADING) || visit.resources.has(PATTERN);
  }
  for (const [, value] of scan.categories.entries(visit.resources, XOBJECT, COLOR_SPACE)) {
    const image = deref(scan, value);
    if (image?.kind !== 'stream') {
      continue;
    }
    const subtype = deref(scan, image.dictionary.get(SUBTYPE));
    if (subtype?.kind !== 'name' || new TextDecoder('latin1').decode(subtype.bytes) !== 'Image') {
      continue;
    }
    if (value.kind !== 'reference') {
      return invalid('image XObject must be indirect');
    }
    planImage(scan, { reference: value, image }, visit.resources);
  }
};

// ISO 32000-1:2008, 8.6.5.8: an image without an Intent entry is painted with the rendering intent in force at its Do, which the paint plan records for every Do operator of the content it follows, in the resource dictionary the name resolves in.
const collectImageIntents = (scan: ImageScan, plan: PaintPlan): void => {
  for (const { resources, uses } of plan.painted) {
    const category = deref(scan, resources.get(XOBJECT));
    if (category?.kind !== 'dictionary') {
      continue;
    }
    for (const use of uses) {
      const value = category.entries.get(use.name);
      const image = deref(scan, value);
      if (image?.kind !== 'stream' || value?.kind !== 'reference' || image.dictionary.get(INTENT) !== undefined) {
        continue;
      }
      const subtype = deref(scan, image.dictionary.get(SUBTYPE));
      if (subtype?.kind !== 'name' || new TextDecoder('latin1').decode(subtype.bytes) !== 'Image') {
        continue;
      }
      const previous = scan.uses.get(value.objectNumber);
      scan.uses.set(value.objectNumber, previous === undefined || previous === use.entry.intent ? use.entry.intent : 'conflict');
    }
  }
};

const addStencil = (scan: ImageScan, plan: ImagePlan): PdfReference | undefined => {
  if (plan.stencil === undefined) {
    return undefined;
  }
  const dictionary = new PdfDictionaryEntries([
    [TYPE, pdfName('XObject')],
    [SUBTYPE, pdfName('Image')],
    [IMAGE_MASK, { kind: 'boolean', value: true }],
    [WIDTH, pdfInteger(imageNumber(scan, plan.image, WIDTH))],
    [HEIGHT, pdfInteger(imageNumber(scan, plan.image, HEIGHT))],
    [BITS, pdfInteger(1)],
    [FILTER, pdfName('FlateDecode')],
  ]);
  return scan.internals.objects.addProduced(dictionary, plan.stencil);
};

// ISO 32000-1:2008, 11.6.5.3, Table 146: without Matte the image data is not preblended. A converted image holds unblended samples, so it gets a copy of its soft mask without Matte; the original stays for any image that still needs it.
const unblendedSoftMask = (scan: ImageScan, matte: SoftMaskMatte, copies: Map<number, PdfReference>): PdfReference => {
  const existing = copies.get(matte.reference.objectNumber);
  if (existing !== undefined) {
    return existing;
  }
  const dictionary = new PdfDictionaryEntries(matte.mask.dictionary.entries());
  dictionary.delete(MATTE);
  const copy = scan.document.object({ kind: 'stream', dictionary, data: memoryStreamBytes(matte.mask.data) });
  copies.set(matte.reference.objectNumber, copy);
  return copy;
};

const applyPlans = (scan: ImageScan): ImageConversionReport => {
  const profileReferences = new Map<string, PdfReference>();
  const softMaskCopies = new Map<number, PdfReference>();
  const discarded: Array<PdfReference> = [];
  const keptRgbImages: Array<{ ref: PdfReference; filter: 'DCTDecode' | 'JPXDecode'; tagged: 'added' | 'existing' | 'jpx-colr' }> = [];
  let converted = 0;
  let changed = false;
  for (const plan of scan.plans) {
    const dictionary = new PdfDictionaryEntries(plan.image.dictionary.entries());
    if (plan.filter !== undefined) {
      let tagged: 'added' | 'existing' | 'jpx-colr' = 'existing';
      if (plan.source.kind === 'rgb' && plan.source.source.kind === 'icc' && deref(scan, dictionary.get(COLOR_SPACE))?.kind === 'name') {
        const profile: IccProfile = plan.source.source.profile;
        const key = spaceKey(plan.source);
        let profileReference = profileReferences.get(key);
        if (profileReference === undefined) {
          profileReference = scan.document.object({ kind: 'stream', dictionary: new PdfDictionaryEntries([[N, pdfInteger(3)]]), data: profile.bytes });
          profileReferences.set(key, profileReference);
        }
        dictionary.set(COLOR_SPACE, pdfArray([pdfName('ICCBased'), profileReference]));
        scan.document.set(plan.reference, { kind: 'stream', dictionary, data: memoryStreamBytes(plan.image.data) });
        changed = true;
        tagged = 'added';
      } else if (plan.explicitColorSpace !== undefined) {
        dictionary.set(COLOR_SPACE, plan.explicitColorSpace);
        scan.document.set(plan.reference, { kind: 'stream', dictionary, data: memoryStreamBytes(plan.image.data) });
        changed = true;
        tagged = 'added';
      }
      if (dictionary.get(COLOR_SPACE) === undefined) {
        tagged = 'jpx-colr';
      }
      keptRgbImages.push({ ref: plan.reference, filter: plan.filter, tagged });
      continue;
    }
    if (plan.converted === undefined || plan.outputBits === undefined) {
      throw new ValidationError('converted image has no data', 'color-space');
    }
    dictionary.set(COLOR_SPACE, pdfName('DeviceCMYK'));
    dictionary.set(BITS, pdfInteger(plan.outputBits));
    dictionary.set(FILTER, pdfName('FlateDecode'));
    dictionary.delete(DECODE_PARMS);
    dictionary.delete(DECODE);
    const stencil = addStencil(scan, plan);
    if (stencil !== undefined) {
      dictionary.set(MASK, stencil);
    }
    if (plan.matte !== undefined) {
      dictionary.set(SOFT_MASK, unblendedSoftMask(scan, plan.matte, softMaskCopies));
      discarded.push(plan.matte.reference);
    }
    scan.internals.objects.setProduced(plan.reference, dictionary, plan.converted);
    converted++;
    changed = true;
  }
  if (discarded.length > 0) {
    deleteDiscarded(scan.document, scan.internals, discarded);
  }
  if (changed) {
    scan.internals.objects.requireFullRewrite('color-conversion');
  }
  return { converted, keptRgbImages };
};

/** Converts bounded RGB and calibrated gray image data and tags compressed RGB images with their source profile; with the `document` intent, an image without Intent takes the intent in force where the content that `plan` follows paints it, and one whose samples it converts that is painted with two intents throws ValidationError `color-space`. Notes in `survey` what the resources it goes through hold. */
export const convertImages = (document: LoadedDocument, options: RewriteColorOptions, plan?: PaintPlan, survey?: ResourceSurvey): ImageConversionReport => {
  const internals = internalsOf(document);
  if (internals === undefined) {
    throw new ValidationError('document internals are unavailable');
  }
  const scan: ImageScan = {
    document,
    internals,
    options,
    plans: [],
    seen: new Map(),
    uses: new Map(),
    categories: new CategoriesSeen(internals),
    survey,
    spaces: new Map(),
  };
  if (options.intent === undefined || options.intent === 'document') {
    collectImageIntents(scan, plan ?? scanPaint(document, options));
  }
  const visit = (resource: ResourceVisit): void => {
    scanResources(scan, resource);
  };
  const walk = pagesWalk(internals, visit, 'image resources cannot be read');
  for (const page of pageResources(internals)) {
    walk(page);
  }
  const report = applyPlans(scan);
  // The producers hold the scan until the document is saved.
  scan.plans.length = 0;
  scan.spaces.clear();
  return report;
};
