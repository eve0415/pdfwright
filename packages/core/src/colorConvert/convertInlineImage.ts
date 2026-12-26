import type { InlineImage } from '../content/contentOperations.ts';
import type { DocumentInternals } from '../document/documentInternals.ts';
import type { StreamProducer } from '../document/editedObjects.ts';
import type { LoadedDocument } from '../document/loadDocument.ts';
import type { IccProfile } from '../icc/iccProfile.ts';
import type { RenderingIntent } from '../icc/iccStructure.ts';
import type { PdfDirectObject } from '../object/pdfObject.ts';
import type { MemoryStreamBytes, StreamBytes } from '../object/streamBytes.ts';
import type { InlineEntries } from './inlineImageEntries.ts';
import type { RewriteColorOptions } from './rewriteContent.ts';
import type { SourceSpace } from './sourceSpace.ts';

import { ByteWriter } from '../bytes/byteWriter.ts';
import { inlineImageKey } from '../content/inlineImageParameters.ts';
import { ParseError } from '../error/parseError.ts';
import { ResourceLimitError } from '../error/resourceLimitError.ts';
import { UnsupportedFeatureError } from '../error/unsupportedFeatureError.ts';
import { ValidationError } from '../error/validationError.ts';
import { knownFilterName } from '../filter/decodeStream.ts';
import { decodedBytes } from '../filter/readStream.ts';
import { createDeflateStream, deflateZlib } from '../flate/deflate.ts';
import { deflateStreamBytes } from '../flate/deflateStreamBytes.ts';
import { decodeJpegRows } from '../jpeg/decodeJpeg.ts';
import { latin1, nameEquals } from '../object/objectValues.ts';
import { pdfArray, pdfName } from '../object/pdfObject.ts';
import { streamSpans } from '../object/streamBytes.ts';
import { chargeImage } from '../operation/operation.ts';
import { serializeValue } from '../serialize/serializeObject.ts';

import { conversionTransform } from './conversionTransforms.ts';
import { chargedRows, drainRows } from './drainRows.ts';
import { asReadText } from './functionText.ts';
import { convertImageRow, imageByteRows } from './imageRows.ts';
import { convertedIndexedSpace } from './indexedSpace.ts';
import { INLINE_FLATE_FILTER, encodeAscii85 } from './inlineAscii85.ts';
import { inlineEntries, interpolateText } from './inlineImageEntries.ts';
import { namedIntent } from './namedIntent.ts';
import { bareSpace, convertsDefinition, convertsSamples, DEFINITION_INTENT, spaceKey } from './sourceSpace.ts';
import { CONVERSION_WORKING_BYTES } from './workingBytes.ts';

/** An entry of an inline image that has the same meaning in an image dictionary (ISO 32000-1:2008, 8.9.7, Table 93). */
export type CarriedEntry = readonly [key: 'Decode' | 'DecodeParms' | 'Intent' | 'Interpolate', value: PdfDirectObject];

export interface ConvertedInlineImage {
  /** The inline image that takes its place, or undefined for one that moves to an image XObject, which the caller names and draws. */
  readonly replacement: string | undefined;
  readonly width: number;
  readonly height: number;
  readonly bits: number;
  readonly data: StreamBytes;
  /** The bytes of samples that converting the image decoded, when it decoded them. */
  readonly decodedBytes?: number;
  /** Whether the samples come from a JPEG whose colour transform was assumed. */
  readonly ambiguousTransform?: boolean;
  /** The profile that tags the image XObject of a compressed image that is kept. */
  readonly keptProfile?: IccProfile;
  /** The colour space of the image XObject of an image whose samples stay, which the passes over images convert there. */
  readonly keptSpace?: PdfDirectObject;
  readonly keptFilter?: PdfDirectObject | undefined;
  /** The other entries that an image XObject it moves to takes from it, since how its samples are read or drawn depends on them. */
  readonly carried?: ReadonlyArray<CarriedEntry>;
  readonly produce?: StreamProducer;
  /** What `produce` writes depends on beyond the content and the conversion options: the rendering intent and the source colour space. */
  readonly produced?: string;
  /** For an image that could also keep the name of its space, whose conversion among the resources has another intent, text that two conversions of the image share when they write it alike. */
  readonly own?: string;
}

interface InlineConfig {
  readonly document: LoadedDocument;
  readonly internals: DocumentInternals;
  readonly image: InlineImage<MemoryStreamBytes>;
  /** Resolves a colour space, or the name of one, against the resources of the content (ISO 32000-1:2008, 8.9.7). */
  readonly resolve: (value: PdfDirectObject) => SourceSpace;
  /** A colour space with the names of the resources of the content written out, as `writtenOut` gives it. */
  readonly writtenOut: (value: PdfDirectObject) => PdfDirectObject;
  /** Whether the resources of the content can be given an image XObject, which those of a glyph cannot. */
  readonly moves: boolean;
  readonly options: RewriteColorOptions;
  readonly intent: RenderingIntent;
}

/** A colour space whose samples are converted. */
type ConvertedSpace = Extract<SourceSpace, { kind: 'rgb' | 'gray' }>;

interface InlineGeometry {
  readonly width: number;
  readonly height: number;
  readonly bits: number;
  readonly inputRow: number;
  readonly outputBits: number;
}

const invalid = (detail: string): never => {
  throw new ValidationError(detail, 'color-space');
};

/** The intent that the samples are converted with: that of the options, or with `document` that of the image's own Intent entry, which "shall override" the one in the graphics state (ISO 32000-1:2008, 8.9.5, Table 89). */
const imageIntent = ({ options, intent }: InlineConfig, entries: InlineEntries): RenderingIntent => {
  if (options.intent !== undefined && options.intent !== 'document') {
    return options.intent;
  }
  const own = entries.value('Intent');
  return own?.kind === 'name' ? namedIntent(own.bytes) : intent;
};

const carriedEntries = (entries: InlineEntries, keys: ReadonlyArray<CarriedEntry[0]>): ReadonlyArray<CarriedEntry> =>
  keys.flatMap((key): ReadonlyArray<CarriedEntry> => {
    const value = entries.value(key);
    return value === undefined ? [] : [[key, value]];
  });

const geometry = (entries: InlineEntries, channels: number, ceiling: number): InlineGeometry => {
  const width = entries.size('Width');
  const height = entries.size('Height');
  const bits = entries.size('BitsPerComponent');
  if (![1, 2, 4, 8, 16].includes(bits)) {
    return invalid('inline image bit depth is unsupported');
  }
  const inputRow = Math.ceil((width * channels * bits) / 8);
  const outputBits = bits === 16 ? 16 : 8;
  const outputRow = width * 4 * (outputBits / 8);
  if (!Number.isSafeInteger((inputRow + outputRow) * height) || (inputRow + outputRow) * height > ceiling) {
    throw new ResourceLimitError('inline-image-working-bytes', `inline image conversion exceeds the in-memory ceiling (${String(ceiling)} decoded bytes)`);
  }
  return { width, height, bits, inputRow, outputBits };
};

const indexedImage = (
  config: InlineConfig,
  entries: InlineEntries,
  { space, named }: { readonly space: Extract<SourceSpace, { kind: 'indexed' }>; readonly named: boolean },
): ConvertedInlineImage | undefined => {
  const converted = convertedIndexedSpace(config.options, space, imageIntent(config, entries));
  if (converted === undefined) {
    return undefined;
  }
  const width = entries.size('Width');
  const height = entries.size('Height');
  const bits = entries.size('BitsPerComponent');
  const tokens: Array<string> = [];
  for (const [key, value] of entries.pairs) {
    const entry = inlineImageKey(key.bytes) === 'ColorSpace' ? converted : value;
    tokens.push(latin1(serializeValue(key, { fractionDigits: 5 })), latin1(serializeValue(entry, { fractionDigits: 5 })));
  }
  return {
    replacement: `BI ${tokens.join(' ')} ID\n${streamSpans(config.image.data)
      .map(span => latin1(span))
      .join('')}\nEI`,
    width,
    height,
    bits,
    data: config.image.data,
    ...(named ? { own: asReadText(converted) } : null),
  };
};

const inlineColorTransform = (entries: InlineEntries): 0 | 1 | undefined => {
  const decodeParameters = entries.value('DecodeParms');
  const dictionary = decodeParameters?.kind === 'array' ? decodeParameters.items[0] : decodeParameters;
  if (dictionary === undefined || dictionary.kind === 'null') {
    return undefined;
  }
  if (dictionary.kind !== 'dictionary') {
    throw new ParseError('inline JPEG DecodeParms must be a dictionary', 0);
  }
  const value = dictionary.entries.get(pdfName('ColorTransform').bytes);
  if (value === undefined) {
    return undefined;
  }
  if (value.kind !== 'integer' || (value.value !== 0 && value.value !== 1)) {
    throw new ParseError('inline JPEG ColorTransform must be 0 or 1', 0);
  }
  return value.value;
};

const transcodeCompressedInline = (config: InlineConfig, entries: InlineEntries, space: ConvertedSpace): ConvertedInlineImage => {
  const { internals, image, options } = config;
  if (space.kind !== 'rgb') {
    throw new UnsupportedFeatureError('compressed non-RGB JPEG conversion is unavailable', 'compressed-rgb-image');
  }
  const width = entries.size('Width');
  const height = entries.size('Height');
  const bits = entries.size('BitsPerComponent');
  if (bits !== 8) {
    return invalid('inline JPEG BitsPerComponent must be 8');
  }
  const maxRowBytes = Math.min(internals.maxDecodedBytes, CONVERSION_WORKING_BYTES);
  const colorTransform = inlineColorTransform(entries);
  // ISO 32000-1:2008, 7.4.8, Table 13: APP14 overrides an inline image's DecodeParms ColorTransform.
  const { maxDecodedBytes } = internals;
  // This conversion of this inline image, charged at its declared size before the JPEG is parsed.
  const read = { image: {}, declared: 3 * width * height, encoded: image.data };
  chargeImage(read.image, read.declared);
  const { jpeg, bandBytes, ambiguousTransform } = decodeJpegRows(
    image.data,
    colorTransform === undefined ? { maxRowBytes, maxDecodedBytes } : { maxRowBytes, maxDecodedBytes, colorTransform },
  );
  if (jpeg.components !== 3 || jpeg.width !== width || jpeg.height !== height) {
    return invalid('inline JPEG frame geometry differs from its dictionary');
  }
  const rows = chargedRows(read, () => jpeg.rows());
  drainRows(rows);
  const { source } = space;
  const intent = imageIntent(config, entries);
  const decode = entries.decode(3);
  const produce: StreamProducer = Object.assign(
    function* () {
      const transform = conversionTransform(options, source, intent);
      const deflater = createDeflateStream();
      for (const row of chargedRows(read, () => jpeg.rows())) {
        yield* deflater.push(convertImageRow(row, { width, channels: 3, bits: 8, transform, decode }));
      }
      yield deflater.finish();
    },
    { images: [read], jpeg: { coefficientBytes: jpeg.coefficientBytes, bandBytes } },
  );
  return {
    replacement: undefined,
    width,
    height,
    bits: 8,
    data: new Uint8Array(),
    // Draining the rows decoded three samples for each pixel.
    decodedBytes: 3 * width * height,
    ambiguousTransform,
    carried: carriedEntries(entries, ['Interpolate']),
    produce,
    produced: `${intent} ${spaceKey(space)}`,
  };
};

const filterItems = (entries: InlineEntries): ReadonlyArray<PdfDirectObject> => {
  const filter = entries.value('Filter');
  if (filter?.kind === 'array') {
    return filter.items;
  }
  return filter === undefined ? [] : [filter];
};

/** An image XObject that takes the place of an inline image with its samples as they are encoded, and so with all that says how they are read, and with the Intent entry `intent`. */
const movedImage = (
  { image }: InlineConfig,
  entries: InlineEntries,
  { filters, intent }: { readonly filters: ReadonlyArray<PdfDirectObject>; readonly intent: PdfDirectObject | undefined },
): ConvertedInlineImage => {
  const width = entries.size('Width');
  const height = entries.size('Height');
  const bits = entries.size('BitsPerComponent');
  const painted: ReadonlyArray<CarriedEntry> = [...(intent === undefined ? [] : [['Intent', intent] as const]), ...carriedEntries(entries, ['Interpolate'])];
  if (filters.length === 0) {
    // Samples without a filter are deflated, which is the filter of an image XObject that names no other.
    const data = deflateStreamBytes(image.data);
    return { replacement: undefined, width, height, bits, data, carried: [...carriedEntries(entries, ['Decode']), ...painted] };
  }
  // The XObject's Filter writes the abbreviations of Table 94 out.
  const expanded = filters.map(item => {
    if (item.kind !== 'name') {
      return invalid('inline image Filter must contain names');
    }
    const full = knownFilterName(item.bytes);
    return full === undefined ? item : pdfName(full);
  });
  const keptFilter = expanded.length === 1 ? expanded[0] : pdfArray(expanded);
  const carried = [...carriedEntries(entries, ['Decode', 'DecodeParms']), ...painted];
  return { replacement: undefined, width, height, bits, data: image.data, keptFilter, carried };
};

/**
 * Converts an image in an Indexed, Separation or DeviceN space, whose samples stay, where the lookup or tint transform it is painted through takes another intent than the space among the resources that it names, which the passes over the resources convert as a definition.
 * ISO 32000-1:2008, 8.9.7: an inline image can hold an Indexed space over a device space and only name any other, so one in a spot space moves to an image XObject; undefined for one that the converted resource serves, and for one that could only move and cannot.
 */
const definedImage = (config: InlineConfig, entries: InlineEntries, color: PdfDirectObject, space: SourceSpace): ConvertedInlineImage | undefined => {
  const intent = imageIntent(config, entries);
  const { options } = config;
  const definition = options.intent === undefined || options.intent === 'document' ? DEFINITION_INTENT : options.intent;
  if (space.kind === 'indexed' && convertsSamples(space.base)) {
    const named = color.kind !== 'array';
    return !named || intent !== definition ? indexedImage(config, entries, { space, named }) : undefined;
  }
  if (!config.moves || intent === definition || !convertsDefinition(space)) {
    return undefined;
  }
  const own = pdfName(`${intent.slice(0, 1).toUpperCase()}${intent.slice(1)}`);
  const keptSpace = config.writtenOut(color);
  return { ...movedImage(config, entries, { filters: filterItems(entries), intent: own }), keptSpace, own: `${intent} ${asReadText(keptSpace)}` };
};

/** Keeps, transcodes or refuses an image that `compressed`, one of its `filters`, encodes, as the options ask; undefined for one left as it is. */
const compressedImage = (
  config: InlineConfig,
  entries: InlineEntries,
  encoding: { readonly filters: ReadonlyArray<PdfDirectObject>; readonly compressed: string; readonly space: ConvertedSpace; readonly device: boolean },
): ConvertedInlineImage | undefined => {
  const { options } = config;
  const { filters, compressed, space, device } = encoding;
  if (options.compressedRgbImages === 'refuse') {
    throw new UnsupportedFeatureError('compressed RGB inline image conversion is unavailable', 'compressed-rgb-image');
  }
  if (options.compressedRgbImages === 'transcode') {
    if (filters.length !== 1 || (compressed !== 'DCT' && compressed !== 'DCTDecode')) {
      throw new UnsupportedFeatureError('only a single DCTDecode inline filter can be transcoded', 'compressed-rgb-image');
    }
    return transcodeCompressedInline(config, entries, space);
  }
  if (space.kind !== 'rgb' || space.source.kind !== 'icc') {
    // An image in a CalRGB or calibrated gray resource is tagged by it already.
    if (!device) {
      return undefined;
    }
    throw new UnsupportedFeatureError('compressed RGB inline image has no ICC profile to keep', 'compressed-rgb-image');
  }
  return { ...movedImage(config, entries, { filters, intent: entries.value('Intent') }), keptProfile: space.source.profile };
};

/** Converts an inline image using its current graphics-state intent and the same row evaluator as image XObjects; undefined for one that needs no conversion, or whose colour space another pass converts among the resources. */
export const convertInlineImage = (config: InlineConfig): ConvertedInlineImage | undefined => {
  const { internals, image, options } = config;
  const entries = inlineEntries(image, 'inline image');
  const color = entries.value('ColorSpace');
  if (color === undefined) {
    return invalid('inline image ColorSpace is missing');
  }
  if (color.kind !== 'name' && color.kind !== 'array') {
    return undefined;
  }
  // ISO 32000-1:2008, 8.9.7: the value is a device space, an Indexed array or the name of a space in the ColorSpace resources.
  const space = config.resolve(color);
  if (space.kind === 'indexed' || space.kind === 'separation' || space.kind === 'deviceN') {
    return definedImage(config, entries, color, space);
  }
  const name = bareSpace(color, item => item);
  const device = nameEquals(name, 'RGB') || nameEquals(name, 'DeviceRGB');
  if (device && space.kind !== 'rgb') {
    return invalid('DefaultRGB is not RGB');
  }
  if (space.kind !== 'rgb' && space.kind !== 'gray') {
    return undefined;
  }
  const filters = filterItems(entries);
  const compressed = filters
    .map(item => (item.kind === 'name' ? latin1(item.bytes) : ''))
    .find(name => name === 'DCT' || name === 'DCTDecode' || name === 'JPXDecode');
  if (compressed !== undefined) {
    return compressedImage(config, entries, { filters, compressed, space, device });
  }
  const channels = space.kind === 'rgb' ? 3 : 1;
  const ceiling = Math.min(internals.maxDecodedBytes, CONVERSION_WORKING_BYTES);
  const { width, height, bits, inputRow, outputBits } = geometry(entries, channels, ceiling);
  // An inline image is converted once, here, and charged at its declared size before it is decoded.
  chargeImage({}, inputRow * height);
  const data = decodedBytes(internals, { kind: 'stream', dictionary: entries.filterDictionary(), data: image.data });
  if (typeof data === 'string') {
    return invalid(`inline image cannot be decoded: ${data}`);
  }
  if (data.byteLength !== inputRow * height) {
    return invalid('inline image data length does not match its dimensions');
  }
  const transform = conversionTransform(options, space.source, imageIntent(config, entries));
  const decode = entries.decode(channels);
  const writer = new ByteWriter();
  for (const row of imageByteRows(data, inputRow)) {
    writer.writeBytes(convertImageRow(row, { width, channels, bits, transform, decode }));
  }
  const output = writer.toUint8Array();
  const deflated = deflateZlib(output);
  // An image stays inline only while both its samples and the ASCII85 text written between ID and EI fit in 4 KB; a larger one becomes an image XObject.
  const encoded = output.length > 4096 ? undefined : encodeAscii85(deflated);
  if (encoded === undefined || encoded.length > 4096) {
    return {
      replacement: undefined,
      width,
      height,
      bits: outputBits,
      data: deflated,
      decodedBytes: data.byteLength,
      carried: carriedEntries(entries, ['Interpolate']),
    };
  }
  const replacement = `BI /W ${String(width)} /H ${String(height)} /BPC ${String(outputBits)} /CS /CMYK${interpolateText(entries)} ${INLINE_FLATE_FILTER} ID\n${latin1(encoded)}\nEI`;
  return { replacement, width, height, bits: outputBits, data: deflated, decodedBytes: data.byteLength };
};
