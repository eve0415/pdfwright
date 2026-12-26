import type { ParseReason } from '../error/parseError.ts';
import type { FlateWarning } from '../flate/inflate.ts';
import type { StreamBytes } from '../object/streamBytes.ts';

import { isUint8Array } from '../bytes/isUint8Array.ts';
import { requireBytes } from '../bytes/requireBytes.ts';
import { allocate, allocateBytes } from '../error/allocation.ts';
import { InvalidArgumentError } from '../error/invalidArgumentError.ts';
import { readLimit } from '../error/optionReader.ts';
import { ParseError } from '../error/parseError.ts';
import { ResourceLimitError } from '../error/resourceLimitError.ts';
import { shownValue } from '../error/shownValue.ts';
import { isTruncatedInput } from '../error/truncatedInput.ts';
import { unreadable } from '../error/unreadable.ts';
import { UnsupportedFeatureError } from '../error/unsupportedFeatureError.ts';
import { undoPngBytes } from '../filter/predictor.ts';
import { decodeChunks, InflateOutput, inflateStreamInto, inflateZlib } from '../flate/inflate.ts';
import { streamBytesFromSpans } from '../object/streamBytes.ts';
import { rowBytes, sampleAt } from '../resample/samples.ts';

import { crc32 } from './crc32.ts';

/** The five PNG colour types of PNG Third Edition, 6.1, Table 9: 0 grey, 2 truecolour, 3 indexed-colour, 4 grey with alpha, 6 truecolour with alpha. */
export type PngColorType = 'gray' | 'rgb' | 'indexed' | 'gray-alpha' | 'rgba';

/** Bits per sample, or per palette index for indexed-colour images (PNG Third Edition, 11.2.1). */
export type PngBitDepth = 1 | 2 | 4 | 8 | 16;

/** The rendering intent an `sRGB` chunk names (PNG Third Edition, 11.3.2.5). */
export type PngRenderingIntent = 'perceptual' | 'relative-colorimetric' | 'saturation' | 'absolute-colorimetric';

/** A `cHRM` chunk's eight values as stored: each chromaticity coordinate times 100,000 (PNG Third Edition, 11.3.2.1). */
export interface PngChromaticities {
  readonly whiteX: number;
  readonly whiteY: number;
  readonly redX: number;
  readonly redY: number;
  readonly greenX: number;
  readonly greenY: number;
  readonly blueX: number;
  readonly blueY: number;
}

/** An `iCCP` chunk's profile name and inflated profile (PNG Third Edition, 11.3.2.3); the profile is returned as bytes and not parsed. */
export interface PngIccProfile<Backing extends ArrayBufferLike = ArrayBufferLike> {
  readonly name: string;
  readonly profile: Uint8Array<Backing>;
}

/**
 * Something damaged in a PNG that leaves its samples whole, which `decodePng` passed over, as libpng does with a warning:
 * - `chunk-ignored`: an ancillary chunk that is malformed, repeated, out of place (PNG Third Edition, 5.6) or whose CRC does not match, so the image is returned as if the file did not hold it;
 * - `trailing-data`: bytes after the zlib datastream of the image data or of an iCCP profile, which is returned.
 */
export interface PngWarning {
  readonly code: 'chunk-ignored' | 'trailing-data';
  /** The chunk's four-letter type; `IDAT` for the image data. */
  readonly chunk: string;
  /** The offset of the chunk in the file; of the first IDAT chunk for the image data. */
  readonly offset: number;
  /** What is wrong with it, for a person. */
  readonly detail: string;
}

/** A decoded PNG: its header, its samples, and the colour chunks it carries, passed through as data. */
export interface DecodedPng<Backing extends ArrayBufferLike = ArrayBufferLike> {
  readonly width: number;
  readonly height: number;
  readonly colorType: PngColorType;
  readonly bitDepth: PngBitDepth;
  /** Samples per pixel: 1 for grey and indexed-colour, 2 for grey with alpha, 3 for truecolour, 4 for truecolour with alpha. */
  readonly channels: 1 | 2 | 3 | 4;
  /** Whether the file stored its pixels in Adam7 order; `samples` is in image order either way. */
  readonly interlaced: boolean;
  /**
   * One element per sample, rows top to bottom, pixels left to right, the channels of a pixel adjacent in the order the colour type names them, alpha last.
   * Bit depths 1 to 8 give a Uint8Array whose elements run from 0 to 2^depth − 1, unscaled; bit depth 16 gives a Uint16Array. Indexed-colour images hold palette indices.
   */
  readonly samples: Uint8Array<Backing> | Uint16Array<Backing>;
  /** The `PLTE` entries as red, green, blue byte triples, or undefined when the file has none; a truecolour image's palette is only a suggestion. */
  readonly palette: Uint8Array<Backing> | undefined;
  /** An indexed-colour image's `tRNS` alpha table; it may be shorter than the palette, and entries past its end are opaque. */
  readonly paletteAlpha: Uint8Array<Backing> | undefined;
  /** A grey or truecolour image's `tRNS` sample value (one value for grey, three for truecolour); pixels equal to it are fully transparent. */
  readonly transparentColor: ReadonlyArray<number> | undefined;
  readonly iccProfile: PngIccProfile<Backing> | undefined;
  readonly srgbIntent: PngRenderingIntent | undefined;
  /** A `gAMA` chunk's value as stored: the image gamma times 100,000 (PNG Third Edition, 11.3.2.2). */
  readonly gamma: number | undefined;
  readonly chromaticities: PngChromaticities | undefined;
  /** What was passed over, in the order it was found, at most the first 100. A caller that needs a chunk, such as the profile or the transparency, looks here before it takes the chunk as absent. */
  readonly warnings: ReadonlyArray<PngWarning>;
}

/** Limits for `decodePng`. */
export interface DecodePngOptions {
  /**
   * Largest size accepted for the inflated image data, the returned samples, and an inflated ICC profile, each in bytes; 16 MiB by default. Larger images throw ResourceLimitError before inflating.
   * Image data past 64 KiB is inflated in pieces and unfiltered a scanline at a time, so beside the input, the samples and the profile, decoding holds at most two scanlines, inflate buffers of under 200 KiB, and a view of each IDAT chunk or, where the chunks are small, a joined copy of their data.
   */
  readonly maxDecodedBytes?: number;
}

interface ColorTypeInfo {
  readonly colorType: PngColorType;
  readonly channels: 1 | 2 | 3 | 4;
  readonly depths: ReadonlyArray<PngBitDepth>;
}

// PNG Third Edition, 6.1, Table 9: the allowed bit depths of each colour type.
const COLOR_TYPES = new Map<number, ColorTypeInfo>([
  [0, { colorType: 'gray', channels: 1, depths: [1, 2, 4, 8, 16] }],
  [2, { colorType: 'rgb', channels: 3, depths: [8, 16] }],
  [3, { colorType: 'indexed', channels: 1, depths: [1, 2, 4, 8] }],
  [4, { colorType: 'gray-alpha', channels: 2, depths: [8, 16] }],
  [6, { colorType: 'rgba', channels: 4, depths: [8, 16] }],
]);

const INTENTS: ReadonlyArray<PngRenderingIntent> = ['perceptual', 'relative-colorimetric', 'saturation', 'absolute-colorimetric'];

// PNG Third Edition, 8.1: Adam7's seven passes as starting column, starting row, column step and row step.
const ADAM7 = [
  [0, 0, 8, 8],
  [4, 0, 8, 8],
  [0, 4, 4, 8],
  [2, 0, 4, 4],
  [0, 2, 2, 4],
  [1, 0, 2, 2],
  [0, 1, 1, 2],
] as const;
const SEQUENTIAL = [[0, 0, 1, 1]] as const;

// PNG Third Edition, 5.2: the eight-byte PNG signature.
const SIGNATURE = [137, 80, 78, 71, 13, 10, 26, 10];
const MAX_CHUNK_LENGTH = 2_147_483_647;
const DEFAULT_MAX_DECODED_BYTES = 16 * 1024 * 1024;

interface Header {
  readonly width: number;
  readonly height: number;
  readonly bitDepth: PngBitDepth;
  readonly info: ColorTypeInfo;
  readonly interlaced: boolean;
}

interface Chunk {
  readonly type: string;
  readonly data: Uint8Array;
  readonly offset: number;
  /** Whether its CRC matches, which only an ancillary chunk may fail to. */
  readonly intact: boolean;
}

// A file can hold a damaged chunk for every 12 of its bytes, so the warnings kept are bounded.
const MAX_WARNINGS = 100;

const warn = (warnings: Array<PngWarning>, warning: PngWarning): void => {
  if (warnings.length < MAX_WARNINGS) {
    warnings.push(warning);
  }
};

interface Pass {
  readonly x: number;
  readonly y: number;
  readonly stepX: number;
  readonly stepY: number;
  readonly width: number;
  readonly height: number;
  readonly rowBytes: number;
}

const fail = (offset: number, detail: string, reason: ParseReason = 'image-invalid'): never => {
  throw new ParseError(`invalid PNG: ${detail}`, offset, reason);
};

const uint32 = (data: Uint8Array, offset: number): number =>
  (data[offset] ?? 0) * 16_777_216 + (data[offset + 1] ?? 0) * 65_536 + (data[offset + 2] ?? 0) * 256 + (data[offset + 3] ?? 0);

const isLetter = (byte: number): boolean => (byte >= 65 && byte <= 90) || (byte >= 97 && byte <= 122);

const isAncillary = (type: string): boolean => (type.codePointAt(0) ?? 0) >= 97;

// PNG Third Edition, 5.3: each chunk is a four-byte length of at most 2^31 − 1, a four-letter type, the data, and a CRC over type and data.
const readChunk = (data: Uint8Array, offset: number): Chunk => {
  if (offset + 8 > data.length) {
    return fail(offset, 'chunk header is truncated', 'image-truncated');
  }
  const length = uint32(data, offset);
  if (length > MAX_CHUNK_LENGTH) {
    return fail(offset, 'chunk length exceeds 2^31 − 1');
  }
  const typeBytes = data.subarray(offset + 4, offset + 8);
  if (!typeBytes.every(byte => isLetter(byte))) {
    return fail(offset + 4, 'chunk type is not four letters');
  }
  const end = offset + 8 + length;
  if (end + 4 > data.length) {
    return fail(offset, 'chunk is truncated', 'image-truncated');
  }
  const type = String.fromCodePoint(...typeBytes);
  // PNG Third Edition, 5.5: the CRC covers the chunk type and data fields, not the length.
  const intact = crc32(data.subarray(offset + 4, end)) === uint32(data, end);
  // PNG Third Edition, 5.4: a lowercase first letter marks an ancillary chunk, which the image is whole without.
  if (!intact && !isAncillary(type)) {
    return fail(end, 'chunk CRC does not match', 'image-crc-mismatch');
  }
  return { type, data: data.subarray(offset + 8, end), offset, intact };
};

// PNG Third Edition, 11.2.1: width and height are 1 to 2^31 − 1; compression, filter and interlace methods are 0, 0 and 0 or 1.
const readHeader = (chunk: Chunk): Header => {
  const { data, offset } = chunk;
  if (data.length !== 13) {
    return fail(offset, 'IHDR length is not 13');
  }
  const width = uint32(data, 0);
  const height = uint32(data, 4);
  if (width === 0 || height === 0 || width > MAX_CHUNK_LENGTH || height > MAX_CHUNK_LENGTH) {
    return fail(offset, 'image dimensions are outside 1 to 2^31 − 1');
  }
  const info = COLOR_TYPES.get(data[9] ?? 0) ?? fail(offset, 'colour type is undefined');
  const bitDepth = info.depths.find(depth => depth === data[8]) ?? fail(offset, 'bit depth is not allowed for the colour type');
  if (data[10] !== 0) {
    return fail(offset, 'compression method is not 0');
  }
  if (data[11] !== 0) {
    return fail(offset, 'filter method is not 0');
  }
  if (data[12] !== 0 && data[12] !== 1) {
    return fail(offset, 'interlace method is not 0 or 1');
  }
  return { width, height, bitDepth, info, interlaced: data[12] === 1 };
};

// PNG Third Edition, 10.1: image data and iCCP profiles are zlib datastreams with deflate compression.
const inflateFailure = (error: unknown, offset: number, what: string): never => {
  if (unreadable(error)) {
    return fail(offset, `${what} is invalid: ${error.message}`, isTruncatedInput(error) ? 'image-truncated' : 'image-invalid');
  }
  throw error;
};

// Their Adler-32 check values are verified here (PNG Third Edition, 10.1); bytes after a datastream leave what it holds whole.
const checkTrailer = (warnings: ReadonlyArray<FlateWarning>, offset: number, what: string, onTrailingData: (detail: string) => void): void => {
  for (const warning of warnings) {
    if (warning.code === 'checksum-mismatch') {
      fail(offset, `${what} Adler-32 check value does not match`, 'image-checksum-mismatch');
    }
    if (warning.code === 'truncated-trailer') {
      fail(offset, `${what} check value is truncated`, 'image-truncated');
    }
    onTrailingData(`data follows the ${what} zlib datastream`);
  }
};

const passes = (header: Header): Array<Pass> => {
  const layout = header.interlaced ? ADAM7 : SEQUENTIAL;
  const result: Array<Pass> = [];
  for (const [x, y, stepX, stepY] of layout) {
    const width = Math.ceil(Math.max(0, header.width - x) / stepX);
    const height = Math.ceil(Math.max(0, header.height - y) / stepY);
    // PNG Third Edition, 9.1: "No filter type bytes are present in an empty pass."
    if (width > 0 && height > 0) {
      result.push({ x, y, stepX, stepY, width, height, rowBytes: rowBytes(width, header.info.channels, header.bitDepth) });
    }
  }
  return result;
};

// Writes one unfiltered scanline of a pass to the pixels it holds.
const placeRow = (line: Uint8Array, row: number, pass: Pass, header: Header, samples: Uint8Array | Uint16Array): void => {
  const { channels } = header.info;
  const first = (pass.y + row * pass.stepY) * header.width + pass.x;
  // A scanline of an image that is not interlaced holds a whole row, whose samples lie in order.
  if (!header.interlaced) {
    const base = first * channels;
    // PNG Third Edition, 7.2: a sample of 16 bits is two bytes, the most significant first; reading them here is faster than a call a sample.
    if (header.bitDepth === 16) {
      for (let index = 0; index < pass.width * channels; index++) {
        samples[base + index] = (line[index * 2] ?? 0) * 256 + (line[index * 2 + 1] ?? 0);
      }
      return;
    }
    for (let index = 0; index < pass.width * channels; index++) {
      samples[base + index] = sampleAt(line, index, header.bitDepth);
    }
    return;
  }
  for (let column = 0; column < pass.width; column++) {
    const pixel = (first + column * pass.stepX) * channels;
    for (let channel = 0; channel < channels; channel++) {
      samples[pixel + channel] = sampleAt(line, column * channels + channel, header.bitDepth);
    }
  }
};

// Unfilters image data as it arrives, a filter type byte and then the bytes of each scanline, pass by pass (PNG Third Edition, 7.2 and 9.2), into `samples`.
const scanlineDecoder = (header: Header, samples: Uint8Array | Uint16Array) => {
  const layout = passes(header);
  const bytesPerPixel = Math.max(1, Math.ceil((header.info.channels * header.bitDepth) / 8));
  // PNG Third Edition, 8.2: without interlacing, one pass holds the scanlines from top to bottom, each from left to right, so 8-bit scanlines are the samples and are unfiltered where they lie.
  const inPlace = header.bitDepth === 8 && !header.interlaced && isUint8Array(samples) ? samples : undefined;
  // Otherwise the filters read the scanline and the one above it (PNG Third Edition, 9.2), which are all that is kept.
  const longest = inPlace === undefined ? Math.max(...layout.map(pass => pass.rowBytes)) : 0;
  let line = allocateBytes(longest, 'a PNG scanline');
  let above = allocateBytes(longest, 'a PNG scanline');
  let passIndex = 0;
  let row = 0;
  let filled = 0;
  let tag: number | undefined;
  let undefinedFilter = false;
  return {
    /** Whether a scanline so far had a filter type past 4. */
    get undefinedFilter(): boolean {
      return undefinedFilter;
    },
    write(chunk: Uint8Array): void {
      let at = 0;
      for (let pass = layout[passIndex]; pass !== undefined && at < chunk.length; pass = layout[passIndex]) {
        if (tag === undefined) {
          tag = chunk[at++] ?? 0;
          // PNG Third Edition, 9.2: filter method 0 defines filter types 0 to 4.
          undefinedFilter ||= tag > 4;
          continue;
        }
        const { rowBytes: length } = pass;
        const end = Math.min(length, filled + chunk.length - at);
        const start = inPlace === undefined ? 0 : row * length;
        const previous = row === 0 ? undefined : (inPlace ?? above);
        // PNG Third Edition, 9.2 to 9.4 define the same None, Sub, Up, Average and Paeth filters as the PDF PNG predictors.
        undoPngBytes(tag, chunk, at - filled, inPlace ?? line, start, previous, inPlace === undefined ? 0 : start - length, filled, end, bytesPerPixel);
        at += end - filled;
        filled = end;
        if (filled < length) {
          continue;
        }
        if (inPlace === undefined) {
          placeRow(line, row, pass, header, samples);
          [line, above] = [above, line];
        }
        tag = undefined;
        filled = 0;
        row++;
        if (row === pass.height) {
          row = 0;
          passIndex++;
        }
      }
    },
  };
};

const readPalette = (chunk: Chunk, header: Header): Uint8Array<ArrayBuffer> => {
  // PNG Third Edition, 11.2.2: 1 to 256 entries of three bytes, no more than the bit depth can index, and none for grey colour types.
  const entries = chunk.data.length / 3;
  if (!Number.isInteger(entries) || entries < 1 || entries > 256) {
    return fail(chunk.offset, 'PLTE length is not 3 to 768 bytes in threes');
  }
  if (header.info.colorType === 'gray' || header.info.colorType === 'gray-alpha') {
    return fail(chunk.offset, 'PLTE appears in a grey image');
  }
  if (header.info.colorType === 'indexed' && entries > 1 << header.bitDepth) {
    return fail(chunk.offset, 'PLTE has more entries than the bit depth can index');
  }
  return Uint8Array.from(chunk.data);
};

interface Transparency {
  readonly paletteAlpha: Uint8Array<ArrayBuffer> | undefined;
  readonly transparentColor: ReadonlyArray<number> | undefined;
}

const readTransparency = (chunk: Chunk, header: Header, palette: Uint8Array | undefined): Transparency => {
  // PNG Third Edition, 11.3.1.1: an alpha table for indexed-colour, one grey or RGB sample value otherwise, and no tRNS where the image has an alpha channel.
  const { data, offset } = chunk;
  const { colorType } = header.info;
  // PNG Third Edition, 11.3.1.1: below 16 bits "the least significant bits are used", and decoders mask the others to 0.
  const key = (index: number): number => ((data[index] ?? 0) * 256 + (data[index + 1] ?? 0)) % 2 ** header.bitDepth;
  if (colorType === 'indexed') {
    if (palette === undefined || data.length > palette.length / 3) {
      return fail(offset, 'tRNS has more entries than PLTE');
    }
    return { paletteAlpha: Uint8Array.from(data), transparentColor: undefined };
  }
  if (colorType === 'gray') {
    if (data.length !== 2) {
      return fail(offset, 'grey tRNS length is not 2');
    }
    return { paletteAlpha: undefined, transparentColor: [key(0)] };
  }
  if (colorType === 'rgb') {
    if (data.length !== 6) {
      return fail(offset, 'truecolour tRNS length is not 6');
    }
    return { paletteAlpha: undefined, transparentColor: [key(0), key(2), key(4)] };
  }
  return fail(offset, 'tRNS appears in an image with an alpha channel');
};

const inflateProfile = (stream: Uint8Array, limit: number, offset: number, onTrailingData: (detail: string) => void): Uint8Array<ArrayBuffer> => {
  const inflated = ((): ReturnType<typeof inflateZlib> => {
    try {
      return inflateZlib(stream, { maxOutputBytes: limit });
    } catch (error: unknown) {
      if (error instanceof ResourceLimitError) {
        throw new ResourceLimitError('max-decoded-bytes', `iCCP profile inflates past maxDecodedBytes (${String(limit)} bytes)`);
      }
      return inflateFailure(error, offset, 'iCCP profile');
    }
  })();
  checkTrailer(inflated.warnings, offset, 'iCCP profile', onTrailingData);
  return inflated.data;
};

const readIcc = (chunk: Chunk, maxBytes: number, warnings: Array<PngWarning>): PngIccProfile<ArrayBuffer> => {
  // PNG Third Edition, 11.3.2.3: a 1-79 byte Latin-1 profile name, a null separator, compression method 0, and a zlib datastream.
  const { data, offset } = chunk;
  const separator = data.indexOf(0);
  if (separator < 1 || separator > 79) {
    return fail(offset, 'iCCP profile name is not 1 to 79 bytes');
  }
  if (data[separator + 1] !== 0) {
    return fail(offset, 'iCCP compression method is not 0');
  }
  const name = String.fromCodePoint(...data.subarray(0, separator));
  const onTrailingData = (detail: string): void => {
    warn(warnings, { code: 'trailing-data', chunk: chunk.type, offset, detail });
  };
  return { name, profile: inflateProfile(data.subarray(separator + 2), maxBytes, offset, onTrailingData) };
};

const readChromaticities = (chunk: Chunk): PngChromaticities => {
  if (chunk.data.length !== 32) {
    return fail(chunk.offset, 'cHRM length is not 32');
  }
  const [whiteX = 0, whiteY = 0, redX = 0, redY = 0, greenX = 0, greenY = 0, blueX = 0, blueY = 0] = Array.from({ length: 8 }, (_, index) =>
    uint32(chunk.data, index * 4),
  );
  return { whiteX, whiteY, redX, redY, greenX, greenY, blueX, blueY };
};

const readIntent = (chunk: Chunk): PngRenderingIntent => {
  if (chunk.data.length !== 1) {
    return fail(chunk.offset, 'sRGB length is not 1');
  }
  return INTENTS[chunk.data[0] ?? INTENTS.length] ?? fail(chunk.offset, 'sRGB rendering intent is undefined');
};

interface Ancillary {
  palette: Uint8Array<ArrayBuffer> | undefined;
  transparency: Transparency | undefined;
  iccProfile: PngIccProfile<ArrayBuffer> | undefined;
  srgbIntent: PngRenderingIntent | undefined;
  gamma: number | undefined;
  chromaticities: PngChromaticities | undefined;
  /** The offset of each colour chunk's first appearance, whether or not it could be read. */
  readonly seen: Map<string, number>;
  readonly warnings: Array<PngWarning>;
}

// PNG Third Edition, 5.6: cHRM, gAMA, iCCP and sRGB precede PLTE and IDAT; tRNS follows PLTE and precedes IDAT; each appears at most once.
const readColorChunk = (chunk: Chunk, state: Ancillary, context: { readonly header: Header; readonly maxBytes: number; readonly afterIdat: boolean }): void => {
  const { type, data, offset } = chunk;
  // A damaged chunk counts as the one its type may have, so that a file of many damaged profiles inflates one.
  if (state.seen.has(type)) {
    fail(offset, `${type} appears more than once`);
  }
  state.seen.set(type, offset);
  if (context.afterIdat) {
    fail(offset, `${type} follows IDAT`);
  }
  if (type !== 'tRNS' && state.palette !== undefined) {
    fail(offset, `${type} follows PLTE`);
  }
  switch (type) {
    case 'tRNS': {
      state.transparency = readTransparency(chunk, context.header, state.palette);
      break;
    }
    case 'gAMA': {
      if (data.length !== 4) {
        fail(offset, 'gAMA length is not 4');
      }
      state.gamma = uint32(data, 0);
      break;
    }
    case 'cHRM': {
      state.chromaticities = readChromaticities(chunk);
      break;
    }
    case 'sRGB': {
      state.srgbIntent = readIntent(chunk);
      break;
    }
    default: {
      state.iccProfile = readIcc(chunk, context.maxBytes, state.warnings);
    }
  }
};

const COLOR_CHUNKS = new Set(['tRNS', 'gAMA', 'cHRM', 'sRGB', 'iCCP']);

interface Datastream {
  readonly state: Ancillary;
  /** The offsets of the first IDAT chunk and of the chunk after the last one, the bytes of data between them, and how many chunks hold some. */
  readonly firstIdat: number;
  readonly endOfIdat: number;
  readonly idatBytes: number;
  readonly idatParts: number;
}

// PNG Third Edition, 5.6: IHDR comes first, PLTE precedes IDAT, the IDAT chunks are consecutive, and IEND comes last.
const readDatastream = (data: Uint8Array, header: Header, context: { readonly start: number; readonly maxBytes: number }): Datastream => {
  const state: Ancillary = {
    palette: undefined,
    transparency: undefined,
    iccProfile: undefined,
    srgbIntent: undefined,
    gamma: undefined,
    chromaticities: undefined,
    seen: new Map(),
    warnings: [],
  };
  const { warnings } = state;
  let idat: 'before' | 'inside' | 'after' = 'before';
  let firstIdat = 0;
  let endOfIdat = 0;
  let idatBytes = 0;
  let idatParts = 0;
  let chunk = readChunk(data, context.start);
  while (chunk.type !== 'IEND') {
    if (idat === 'inside' && chunk.type !== 'IDAT') {
      idat = 'after';
    }
    if (!chunk.intact) {
      warn(warnings, { code: 'chunk-ignored', chunk: chunk.type, offset: chunk.offset, detail: 'chunk CRC does not match' });
    } else if (chunk.type === 'IDAT') {
      if (idat === 'after') {
        fail(chunk.offset, 'IDAT chunks are not consecutive');
      }
      if (idat === 'before') {
        firstIdat = chunk.offset;
      }
      idat = 'inside';
      idatBytes += chunk.data.length;
      idatParts += chunk.data.length > 0 ? 1 : 0;
      endOfIdat = chunk.offset + chunk.data.length + 12;
    } else if (chunk.type === 'IHDR') {
      fail(chunk.offset, 'IHDR appears more than once');
    } else if (chunk.type === 'PLTE') {
      if (state.palette !== undefined || idat !== 'before') {
        fail(chunk.offset, 'PLTE is repeated or follows IDAT');
      }
      // PNG Third Edition, 5.6: tRNS follows PLTE in every colour type that may carry both, so one read before it is out of place.
      if (state.transparency !== undefined) {
        state.transparency = undefined;
        warn(warnings, { code: 'chunk-ignored', chunk: 'tRNS', offset: state.seen.get('tRNS') ?? 0, detail: 'tRNS precedes PLTE' });
      }
      state.palette = readPalette(chunk, header);
    } else if (COLOR_CHUNKS.has(chunk.type)) {
      try {
        readColorChunk(chunk, state, { header, maxBytes: context.maxBytes, afterIdat: idat !== 'before' });
      } catch (error: unknown) {
        // The colour chunks are ancillary, and the samples do not depend on them (PNG Third Edition, 5.4).
        if (!(error instanceof ParseError)) {
          throw error;
        }
        warn(warnings, { code: 'chunk-ignored', chunk: chunk.type, offset: chunk.offset, detail: error.message });
      }
    } else if (!isAncillary(chunk.type)) {
      // PNG Third Edition, 5.4: a chunk whose first letter is upper case is critical, and an unknown critical chunk cannot be safely ignored.
      throw new UnsupportedFeatureError(`PNG critical chunk ${chunk.type} is unsupported`, 'png-critical-chunk');
    }
    chunk = readChunk(data, chunk.offset + chunk.data.length + 12);
  }
  if (chunk.data.length > 0) {
    fail(chunk.offset, 'IEND is not empty');
  }
  if (idat === 'before') {
    fail(chunk.offset, 'IDAT is missing');
  }
  if (header.info.colorType === 'indexed' && state.palette === undefined) {
    fail(chunk.offset, 'indexed-colour image has no PLTE');
  }
  return { state, firstIdat, endOfIdat, idatBytes, idatParts };
};

// The data of each IDAT chunk that holds some, as a view of the file.
// The IDAT chunks are consecutive and were checked as they were read, so their headers alone are walked again.
const idatData = function* (data: Uint8Array, { firstIdat, endOfIdat }: Datastream): Generator<Uint8Array> {
  for (let offset = firstIdat; offset < endOfIdat;) {
    const length = uint32(data, offset);
    if (length > 0) {
      yield data.subarray(offset + 8, offset + 8 + length);
    }
    offset += length + 12;
  }
};

// A view of a chunk takes a few hundred bytes, so chunks of this many bytes on average are cheaper to read where they lie than to join.
const BYTES_PER_VIEW = 1024;

// PNG Third Edition, 10.2: the contents of all the IDAT chunks, concatenated, make up one zlib datastream.
// A file can hold a chunk for every 12 of its bytes, too many to keep a view of each, so small ones are joined.
const imageData = (data: Uint8Array, datastream: Datastream): StreamBytes => {
  const { idatBytes, idatParts } = datastream;
  if (idatParts === 1 || idatParts * BYTES_PER_VIEW <= idatBytes) {
    return streamBytesFromSpans(Array.from(idatData(data, datastream)), idatBytes);
  }
  const joined = allocateBytes(idatBytes, 'the joined PNG image data');
  let written = 0;
  for (const part of idatData(data, datastream)) {
    joined.set(part, written);
    written += part.length;
  }
  return joined;
};

// The chunked decoder's buffers hold about 100 KiB, so data no longer than one of its chunks is inflated in one piece.
const WHOLE_INFLATE_BYTES = 65_536;

// The inflated image data, at most `limit` bytes, in order; the trailer warnings are pushed to `trailer` by the time it ends.
const inflatedPieces = (stream: StreamBytes, limit: number, trailer: Array<FlateWarning>): Iterable<Uint8Array> => {
  if (limit > WHOLE_INFLATE_BYTES) {
    return decodeChunks(stream, limit, 'oversubscribed', trailer);
  }
  const { data, warnings } = inflateStreamInto(stream, new InflateOutput(limit, undefined));
  trailer.push(...warnings);
  return [data];
};

// Inflates the image data and unfilters it into `samples` as it arrives.
const decodeImageData = (input: {
  readonly stream: StreamBytes;
  readonly header: Header;
  readonly samples: Uint8Array | Uint16Array;
  /** The length of the scanlines the header declares, which the caller has checked against maxDecodedBytes. */
  readonly expected: number;
  readonly offset: number;
  readonly warnings: Array<PngWarning>;
}): void => {
  const { stream, header, samples, expected, offset, warnings } = input;
  const lines = scanlineDecoder(header, samples);
  const trailer: Array<FlateWarning> = [];
  let inflated = 0;
  try {
    for (const chunk of inflatedPieces(stream, expected, trailer)) {
      inflated += chunk.length;
      lines.write(chunk);
    }
  } catch (error: unknown) {
    if (error instanceof ResourceLimitError && error.reason === 'max-output-bytes') {
      fail(offset, 'image data is longer than the header declares');
    }
    inflateFailure(error, offset, 'image data');
  }
  checkTrailer(trailer, offset, 'image data', detail => {
    warn(warnings, { code: 'trailing-data', chunk: 'IDAT', offset, detail });
  });
  if (inflated !== expected) {
    fail(offset, 'image data is shorter than the header declares', 'image-truncated');
  }
  if (lines.undefinedFilter) {
    fail(offset, 'filter type is undefined');
  }
};

const checkIndices = (samples: Uint8Array | Uint16Array, palette: Uint8Array, offset: number): void => {
  const entries = palette.length / 3;
  // PNG Third Edition, 11.2.2: an indexed-colour pixel is an index into PLTE, so an index past the last entry names no colour.
  for (let position = 0; position < samples.length; position++) {
    if ((samples[position] ?? 0) >= entries) {
      fail(offset, 'palette index is past the last PLTE entry');
    }
  }
};

const maxBytesOption = (options: DecodePngOptions): number =>
  readLimit('decodePng', 'maxDecodedBytes', options.maxDecodedBytes, 1) ?? DEFAULT_MAX_DECODED_BYTES;

const decodeSamples = (input: {
  readonly data: Uint8Array;
  readonly header: Header;
  readonly datastream: Datastream;
  readonly maxBytes: number;
}): Uint8Array<ArrayBuffer> | Uint16Array<ArrayBuffer> => {
  const { data, header, datastream, maxBytes } = input;
  const filteredLength = passes(header).reduce((sum, pass) => sum + pass.height * (pass.rowBytes + 1), 0);
  const sampleCount = header.width * header.height * header.info.channels;
  const sampleBytes = sampleCount * (header.bitDepth === 16 ? 2 : 1);
  if (!Number.isSafeInteger(filteredLength) || !Number.isSafeInteger(sampleBytes) || Math.max(filteredLength, sampleBytes) > maxBytes) {
    throw new ResourceLimitError('max-decoded-bytes', `PNG image data exceeds maxDecodedBytes (${String(maxBytes)} bytes)`);
  }
  const samples = header.bitDepth === 16 ? allocate(Uint16Array, sampleCount, 'the PNG samples') : allocateBytes(sampleCount, 'the PNG samples');
  decodeImageData({
    stream: imageData(data, datastream),
    header,
    samples,
    expected: filteredLength,
    offset: datastream.firstIdat,
    warnings: datastream.state.warnings,
  });
  const { palette } = datastream.state;
  if (palette !== undefined && header.info.colorType === 'indexed') {
    checkIndices(samples, palette, datastream.firstIdat);
  }
  return samples;
};

/**
 * Decodes a PNG datastream (PNG Third Edition, W3C, which ISO/IEC 15948 standardises): every colour type and bit depth, PLTE and tRNS, Adam7 interlacing, CRC and Adler-32 verification, and the iCCP, sRGB, gAMA and cHRM chunks.
 * An ancillary chunk that is damaged or out of place and bytes after a zlib datastream leave the samples whole, so they are passed over and listed in `warnings`. Files malformed otherwise throw ParseError with an `image-*` reason; an unknown critical chunk throws UnsupportedFeatureError with reason `png-critical-chunk`; an image past `maxDecodedBytes` throws ResourceLimitError; unknown ancillary chunks and bytes after IEND are ignored.
 * `data` that is not a Uint8Array throws InvalidArgumentError with reason `invalid-stream-data`. An array within `maxDecodedBytes` that the engine cannot allocate throws ResourceLimitError with reason `allocation-failed`.
 */
export const decodePng = (data: Uint8Array, options: DecodePngOptions = {}): DecodedPng<ArrayBuffer> => {
  requireBytes('decodePng', data, 'data');
  const maxBytes = maxBytesOption(options);
  if (data.length < SIGNATURE.length) {
    fail(0, 'signature is truncated', 'image-truncated');
  }
  if (SIGNATURE.some((value, index) => data[index] !== value)) {
    fail(0, 'signature is missing');
  }
  const first = readChunk(data, SIGNATURE.length);
  if (first.type !== 'IHDR') {
    fail(first.offset, 'IHDR is not the first chunk');
  }
  const header = readHeader(first);
  const datastream = readDatastream(data, header, { start: first.offset + first.data.length + 12, maxBytes });
  const samples = decodeSamples({ data, header, datastream, maxBytes });
  const { state } = datastream;
  return {
    width: header.width,
    height: header.height,
    colorType: header.info.colorType,
    bitDepth: header.bitDepth,
    channels: header.info.channels,
    interlaced: header.interlaced,
    samples,
    palette: state.palette,
    paletteAlpha: state.transparency?.paletteAlpha,
    transparentColor: state.transparency?.transparentColor,
    iccProfile: state.iccProfile,
    srgbIntent: state.srgbIntent,
    gamma: state.gamma,
    chromaticities: state.chromaticities,
    warnings: state.warnings,
  };
};

// PNG Third Edition, 13.12: 1-, 2- and 4-bit values map exactly onto 0 to 255 by multiplying by 255, 85 and 17; 16-bit values keep their high byte.
const SCALE_TO_8 = [0, 255, 85, 0, 17, 0, 0, 0, 1] as const;

const writeIndexed = (png: DecodedPng, pixels: number, output: Uint8Array): void => {
  const { samples, palette, paletteAlpha } = png;
  for (let pixel = 0; pixel < pixels; pixel++) {
    const index = samples[pixel] ?? 0;
    const target = pixel * 4;
    // An entry past the palette's end copies nothing and leaves its colour bytes zero.
    output[target] = palette?.[index * 3] ?? 0;
    output[target + 1] = palette?.[index * 3 + 1] ?? 0;
    output[target + 2] = palette?.[index * 3 + 2] ?? 0;
    output[target + 3] = paletteAlpha?.[index] ?? 255;
  }
};

const writeGray = (png: DecodedPng, pixels: number, output: Uint8Array): void => {
  const { samples, bitDepth } = png;
  const channels = png.colorType === 'gray-alpha' ? 2 : 1;
  const key = png.transparentColor?.[0];
  const high = bitDepth === 16;
  const scale = high ? 1 : SCALE_TO_8[bitDepth];
  for (let pixel = 0; pixel < pixels; pixel++) {
    const source = pixel * channels;
    const gray = samples[source] ?? 0;
    const level = high ? Math.floor(gray / 256) : gray * scale;
    const target = pixel * 4;
    output[target] = level;
    output[target + 1] = level;
    output[target + 2] = level;
    if (channels === 2) {
      const alpha = samples[source + 1] ?? 0;
      output[target + 3] = high ? Math.floor(alpha / 256) : alpha * scale;
    } else {
      output[target + 3] = gray === key ? 0 : 255;
    }
  }
};

const writeTruecolor = (png: DecodedPng, pixels: number, output: Uint8Array): void => {
  const { samples, bitDepth } = png;
  const channels = png.colorType === 'rgba' ? 4 : 3;
  const key = png.transparentColor;
  const high = bitDepth === 16;
  const scale = high ? 1 : SCALE_TO_8[bitDepth];
  for (let pixel = 0; pixel < pixels; pixel++) {
    const source = pixel * channels;
    const red = samples[source] ?? 0;
    const green = samples[source + 1] ?? 0;
    const blue = samples[source + 2] ?? 0;
    const target = pixel * 4;
    output[target] = high ? Math.floor(red / 256) : red * scale;
    output[target + 1] = high ? Math.floor(green / 256) : green * scale;
    output[target + 2] = high ? Math.floor(blue / 256) : blue * scale;
    if (channels === 4) {
      const alpha = samples[source + 3] ?? 0;
      output[target + 3] = high ? Math.floor(alpha / 256) : alpha * scale;
    } else {
      output[target + 3] = red === key?.[0] && green === key[1] && blue === key[2] ? 0 : 255;
    }
  }
};

const PIXEL_WRITERS = {
  indexed: writeIndexed,
  gray: writeGray,
  'gray-alpha': writeGray,
  rgb: writeTruecolor,
  rgba: writeTruecolor,
} as const satisfies Record<PngColorType, (png: DecodedPng, pixels: number, output: Uint8Array) => void>;

/**
 * Converts a decoded PNG to 8-bit RGBA with straight (unassociated) alpha, four bytes per pixel in image order.
 * 16-bit samples are reduced to their high byte (`v >> 8`), which can differ by one from the rounding PNG Third Edition, 13.12 describes; 1-, 2- and 4-bit samples are scaled exactly. Palette entries and tRNS supply colour and alpha, a colour key is matched at the stored sample depth, and no gamma or colour-space conversion is applied.
 * The samples are read as `colorType` lays them out, with the number of channels PNG Third Edition, 6.1, Table 9 gives it.
 * A `width` or `height` that is not a non-negative safe integer throws InvalidArgumentError with reason `decoded-png` and `argument` `png.width` or `png.height`, and width × height × 4 past 2^53 − 1 throws it with `argument` `png`, before anything is allocated. An output array the engine cannot allocate throws ResourceLimitError with reason `allocation-failed`.
 */
export const pngToRgba8 = (png: DecodedPng): Uint8Array<ArrayBuffer> => {
  for (const name of ['width', 'height'] as const) {
    const value = png[name];
    if (!Number.isSafeInteger(value) || value < 0) {
      throw new InvalidArgumentError(`pngToRgba8: ${name} ${shownValue(value)} is not a non-negative safe integer`, 'decoded-png', `png.${name}`);
    }
  }
  const pixels = png.width * png.height;
  if (!Number.isSafeInteger(pixels * 4)) {
    throw new InvalidArgumentError(
      `pngToRgba8: ${String(png.width)} × ${String(png.height)} pixels of four bytes each pass 2^53 − 1 bytes`,
      'decoded-png',
      'png',
    );
  }
  const output = allocateBytes(pixels * 4, 'the RGBA pixels of a PNG');
  PIXEL_WRITERS[png.colorType](png, pixels, output);
  return output;
};
