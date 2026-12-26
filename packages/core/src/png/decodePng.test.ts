import type { DecodedPng, PngBitDepth, PngColorType } from '../codec.ts';
import type { ParseReason, UnsupportedFeatureReason } from '../index.ts';
import type { TestPng } from './testing/pngTestEncoder.ts';

import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import srgbV4Bytes from '../../../../tests/fixtures/icc/sRGB-v4.icc?icc-bytes';
import { decodePng, pngToRgba8 } from '../codec.ts';
import { deflateZlib } from '../flate/deflate.ts';
import { InvalidArgumentError, ParseError, ResourceLimitError, UnsupportedFeatureError } from '../index.ts';

import { crc32 } from './crc32.ts';
import { asciiBytes, encodeTestPng, filteredImageData, pngChunk, uint32Bytes } from './testing/pngTestEncoder.ts';

// Every fixture here is encoded in the test by pngTestEncoder.ts from sample values computed below, with this repository's deflater and CRC-32, so the decoder is checked against the values the encoder was given.
const CHANNELS = new Map([
  [0, 1],
  [2, 3],
  [3, 1],
  [4, 2],
  [6, 4],
]);

interface Size {
  readonly width: number;
  readonly height: number;
  readonly interlaced?: boolean;
}

const pattern = (count: number, limit: number): Array<number> => Array.from({ length: count }, (_, index) => (index * 7919 + 13) % limit);

const palette = (entries: number): Array<number> => Array.from({ length: entries * 3 }, (_, index) => (index * 37) % 256);

const image = (colorType: number, bitDepth: number, size: Size): TestPng => {
  const count = size.width * size.height * (CHANNELS.get(colorType) ?? 1);
  const levels = Math.min(256, 2 ** bitDepth);
  if (colorType === 3) {
    return { ...size, colorType, bitDepth, samples: pattern(count, levels), before: [pngChunk('PLTE', palette(levels))] };
  }
  return { ...size, colorType, bitDepth, samples: pattern(count, 2 ** bitDepth) };
};

const bytes = (text: string): Uint8Array => Uint8Array.from(asciiBytes(text));

const decodeFailure = (png: Uint8Array): ParseError | UnsupportedFeatureError => {
  try {
    decodePng(png);
  } catch (error: unknown) {
    if (error instanceof ParseError || error instanceof UnsupportedFeatureError) {
      return error;
    }
    throw error;
  }
  throw new Error('PNG was accepted');
};

const decodeReason = (png: Uint8Array): ParseReason | UnsupportedFeatureReason | undefined => decodeFailure(png).reason;

const streamReason = (source: TestPng, stream: Uint8Array): ParseReason | UnsupportedFeatureReason | undefined =>
  decodeReason(encodeTestPng({ ...source, stream }));

const parseFailure = (png: Uint8Array): readonly [ParseReason | undefined, number] => {
  const error = decodeFailure(png);
  if (error instanceof ParseError) {
    return [error.reason, error.offset];
  }
  throw error;
};

const flipped = (png: Uint8Array, index: number): Uint8Array => {
  const copy = Uint8Array.from(png);
  copy[index] = 255 - (copy[index] ?? 0);
  return copy;
};

const rgba = (source: TestPng): Array<number> => [...pngToRgba8(decodePng(encodeTestPng(source)))];

const SIGNATURE = Uint8Array.of(137, 80, 78, 71, 13, 10, 26, 10);

const concat = (...parts: ReadonlyArray<ReadonlyArray<number> | Uint8Array>): Uint8Array => Uint8Array.from(parts.flatMap(part => [...part]));

interface HeaderFields {
  readonly width?: number;
  readonly height?: number;
  readonly bitDepth?: number;
  readonly colorType?: number;
  readonly compression?: number;
  readonly filter?: number;
  readonly interlace?: number;
}

// PNG Third Edition, 11.2.1: width, height, bit depth, colour type, compression method, filter method and interlace method; a 1 × 1 8-bit grey image by default.
const headerData = (fields: HeaderFields): Array<number> => [
  ...uint32Bytes(fields.width ?? 1),
  ...uint32Bytes(fields.height ?? 1),
  fields.bitDepth ?? 8,
  fields.colorType ?? 0,
  fields.compression ?? 0,
  fields.filter ?? 0,
  fields.interlace ?? 0,
];

const GRAY_PIXEL = image(0, 8, { width: 1, height: 1 });

// A file whose IHDR carries `header` and whose image data is one grey pixel unless given.
const withHeader = (header: ReadonlyArray<number>, filtered: Uint8Array = filteredImageData(GRAY_PIXEL)): Uint8Array =>
  concat(SIGNATURE, pngChunk('IHDR', header), pngChunk('IDAT', deflateZlib(filtered)), pngChunk('IEND'));

// Inserts chunks between the last IDAT and IEND, which is the last 12 bytes of an encoded test PNG.
const beforeIend = (png: Uint8Array, ...chunks: ReadonlyArray<Uint8Array>): Uint8Array =>
  concat(png.subarray(0, png.length - 12), ...chunks, png.subarray(png.length - 12));

const RGB_PIXEL = image(2, 8, { width: 1, height: 1 });

const profileChunk = (name: ReadonlyArray<number>, method = 0, stream: Uint8Array = deflateZlib(srgbV4Bytes)): Uint8Array =>
  pngChunk('iCCP', [...name, 0, method, ...stream]);

const SIZES: ReadonlyArray<Size> = [
  { width: 1, height: 1 },
  { width: 3, height: 2 },
  { width: 5, height: 5 },
  { width: 13, height: 9 },
];

const CASES = [
  [0, 1],
  [0, 2],
  [0, 4],
  [0, 8],
  [0, 16],
  [2, 8],
  [2, 16],
  [3, 1],
  [3, 2],
  [3, 4],
  [3, 8],
  [4, 8],
  [4, 16],
  [6, 8],
  [6, 16],
].flatMap(([colorType = 0, bitDepth = 8]) => SIZES.flatMap(size => [false, true].map(interlaced => image(colorType, bitDepth, { ...size, interlaced }))));

// PNG Third Edition, 5.5: the CRC register shifted a bit at a time through the reflected polynomial 0xedb88320, with no table, starting from the complement of `crc` and complemented at the end.
const crcByBit = (bytes: Uint8Array, crc = 0): number => {
  let value = ~crc >>> 0;
  for (const byte of bytes) {
    value = (value ^ byte) >>> 0;
    for (let bit = 0; bit < 8; bit++) {
      value = value % 2 === 1 ? (0xed_b8_83_20 ^ (value >>> 1)) >>> 0 : value >>> 1;
    }
  }
  return ~value >>> 0;
};

describe('png chunk CRC-32', () => {
  it('agrees with the bit-at-a-time CRC for every length from 0 to 12, so that each count of bytes past a multiple of four is folded in', () => {
    const data = Uint8Array.from({ length: 12 }, (_, index) => (index * 151 + 77) % 256);
    for (let length = 0; length <= 12; length++) {
      const prefix = data.subarray(0, length);
      expect([length, crc32(prefix), crc32(prefix, 0x80_00_00_01)]).toStrictEqual([length, crcByBit(prefix), crcByBit(prefix, 0x80_00_00_01)]);
    }
  });

  it('matches the ISO 3309 check value and the IEND chunk CRC', () => {
    const first = crc32(bytes('12345'));
    expect(crc32(bytes('123456789'))).toBe(0xcb_f4_39_26);
    expect(crc32(bytes('IEND'))).toBe(0xae_42_60_82);
    expect(crc32(bytes('6789'), first)).toBe(0xcb_f4_39_26);
  });

  it('is 0 for no bytes', () => {
    expect(crc32(new Uint8Array())).toBe(0);
  });

  it('computes the CRC of a zero byte', () => {
    // PNG Third Edition, 5.5: the initial register is all ones, so a zero byte selects the last CRC table entry.
    expect(crc32(Uint8Array.of(0))).toBe(0xd2_02_ef_8d);
  });
});

describe('decoding PNG datastreams', () => {
  it.each(CASES)('decodes colour type $colorType at bit depth $bitDepth, $width × $height, interlaced $interlaced', source => {
    const decoded = decodePng(encodeTestPng({ ...source, idatChunks: 3 }));
    expect([
      decoded.width,
      decoded.height,
      decoded.bitDepth,
      decoded.interlaced,
      decoded.samples.BYTES_PER_ELEMENT === Uint16Array.BYTES_PER_ELEMENT,
    ]).toStrictEqual([source.width, source.height, source.bitDepth, source.interlaced, source.bitDepth === 16]);
    expect([...decoded.samples]).toStrictEqual(source.samples);
  });

  it('names the colour types and channel counts', () => {
    const names = [0, 2, 3, 4, 6].map(colorType => {
      const decoded = decodePng(encodeTestPng(image(colorType, 8, { width: 2, height: 2 })));
      return [decoded.colorType, decoded.channels];
    });
    expect(names).toStrictEqual([
      ['gray', 1],
      ['rgb', 3],
      ['indexed', 1],
      ['gray-alpha', 2],
      ['rgba', 4],
    ]);
  });

  it('passes iCCP, sRGB, gAMA and cHRM through as data', () => {
    const chromaticities = [31_270, 32_900, 64_000, 33_000, 30_000, 60_000, 15_000, 6000];
    const before = [
      pngChunk('iCCP', [...asciiBytes('sRGB v4'), 0, 0, ...deflateZlib(srgbV4Bytes)]),
      pngChunk('sRGB', [1]),
      pngChunk('gAMA', uint32Bytes(45_455)),
      pngChunk(
        'cHRM',
        chromaticities.flatMap(value => uint32Bytes(value)),
      ),
    ];
    const decoded = decodePng(encodeTestPng({ ...image(2, 8, { width: 2, height: 2 }), before }));
    expect(decoded.iccProfile).toStrictEqual({ name: 'sRGB v4', profile: srgbV4Bytes });
    expect([decoded.srgbIntent, decoded.gamma]).toStrictEqual(['relative-colorimetric', 45_455]);
    expect(decoded.chromaticities).toStrictEqual({
      whiteX: 31_270,
      whiteY: 32_900,
      redX: 64_000,
      redY: 33_000,
      greenX: 30_000,
      greenY: 60_000,
      blueX: 15_000,
      blueY: 6000,
    });
  });

  it('reports no colour or transparency data a file does not carry', () => {
    const plain = decodePng(encodeTestPng(image(2, 8, { width: 2, height: 2 })));
    expect(plain.warnings).toStrictEqual([]);
    const absent = [plain.iccProfile, plain.srgbIntent, plain.gamma, plain.chromaticities, plain.palette, plain.paletteAlpha, plain.transparentColor];
    expect(absent.filter(value => value !== undefined)).toStrictEqual([]);
  });

  it('ignores unknown ancillary chunks and bytes after IEND', () => {
    const source = image(0, 8, { width: 3, height: 3 });
    const png = encodeTestPng({ ...source, before: [pngChunk('tEXt', asciiBytes('Comment\0test')), pngChunk('zzZz', [1, 2, 3])] });
    expect([...decodePng(Uint8Array.from([...png, 0, 1, 2])).samples]).toStrictEqual(source.samples);
  });

  it('refuses a CRC mismatch in a critical chunk and a damaged signature', () => {
    const png = encodeTestPng(image(0, 8, { width: 2, height: 2 }));
    // Byte 29 is the first byte of the IHDR CRC.
    expect(decodeReason(flipped(png, 29))).toBe('image-crc-mismatch');
    expect(decodeReason(flipped(png, 1))).toBe('image-invalid');
  });

  it('refuses an Adler-32 mismatch, truncation, and image data of the wrong length', () => {
    const source = image(2, 8, { width: 4, height: 3 });
    const filtered = filteredImageData(source);
    const stream = deflateZlib(filtered);
    const png = encodeTestPng(source);
    const short = deflateZlib(filtered.subarray(0, 20));
    const long = deflateZlib(Uint8Array.from([...filtered, 0]));
    expect(streamReason(source, flipped(stream, stream.length - 1))).toBe('image-checksum-mismatch');
    for (const length of [4, 20, 40, png.length - 12, png.length - 1]) {
      expect(decodeReason(png.subarray(0, length))).toBe('image-truncated');
    }
    expect(streamReason(source, short)).toBe('image-truncated');
    expect(streamReason(source, long)).toBe('image-invalid');
  });

  it.each([
    ['an undefined filter type', { ...image(0, 8, { width: 2, height: 1 }), stream: deflateZlib(Uint8Array.of(5, 0, 0)) }],
    ['a palette index past PLTE', { ...image(3, 8, { width: 2, height: 1 }), samples: [0, 3], before: [pngChunk('PLTE', palette(3))] }],
    ['an indexed image without PLTE', { ...image(3, 4, { width: 2, height: 1 }), before: [] }],
    ['PLTE in a grey image', { ...image(0, 8, { width: 1, height: 1 }), before: [pngChunk('PLTE', palette(1))] }],
    ['a PLTE larger than the bit depth indexes', { ...image(3, 1, { width: 1, height: 1 }), before: [pngChunk('PLTE', palette(3))] }],
    ['a second IHDR', { ...image(0, 8, { width: 1, height: 1 }), before: [pngChunk('IHDR', [0, 0, 0, 1, 0, 0, 0, 1, 8, 0, 0, 0, 0])] }],
    ['bit depth 16 on an indexed image', { ...image(0, 8, { width: 1, height: 1 }), colorType: 3, bitDepth: 16 }],
    ['bit depth 4 on a truecolour image', { ...image(2, 8, { width: 1, height: 1 }), bitDepth: 4 }],
    ['IDAT chunks that are not consecutive', { ...image(0, 8, { width: 4, height: 4 }), idatChunks: 2, betweenIdat: [pngChunk('tEXt', asciiBytes('a\0b'))] }],
  ] as const)('refuses %s', (_, source) => {
    expect(decodeReason(encodeTestPng(source))).toBe('image-invalid');
  });

  it('refuses an unknown critical chunk by reason', () => {
    const critical = pngChunk('XxXx', [1]);
    const png = encodeTestPng({ ...image(0, 8, { width: 1, height: 1 }), before: [critical] });
    expect(decodeReason(png)).toBe('png-critical-chunk');
  });

  it('refuses images past maxDecodedBytes and invalid limits', () => {
    const png = encodeTestPng(image(6, 16, { width: 4, height: 4 }));
    // Four rows of four 16-bit RGBA pixels inflate to 4 × (1 + 32) bytes, which is more than the 128 sample bytes.
    expect(decodePng(png, { maxDecodedBytes: 132 }).width).toBe(4);
    expect(() => decodePng(png, { maxDecodedBytes: 131 })).toThrow(ResourceLimitError);
    expect(() => decodePng(png, { maxDecodedBytes: 131 })).toThrow(expect.objectContaining({ reason: 'max-decoded-bytes' }));
    for (const value of [0, -1, 0.5, Number.POSITIVE_INFINITY]) {
      expect(() => decodePng(png, { maxDecodedBytes: value })).toThrow(InvalidArgumentError);
    }
    const profile = encodeTestPng({
      ...image(0, 8, { width: 1, height: 1 }),
      before: [pngChunk('iCCP', [...asciiBytes('p'), 0, 0, ...deflateZlib(srgbV4Bytes)])],
    });
    expect(() => decodePng(profile, { maxDecodedBytes: srgbV4Bytes.length - 1 })).toThrow(ResourceLimitError);
    expect(() => decodePng(profile, { maxDecodedBytes: srgbV4Bytes.length - 1 })).toThrow(expect.objectContaining({ reason: 'max-decoded-bytes' }));
    expect(decodePng(profile, { maxDecodedBytes: srgbV4Bytes.length }).iccProfile?.profile).toStrictEqual(srgbV4Bytes);
  });

  it('counts unpacked sample bytes against maxDecodedBytes', () => {
    // Sixteen 1-bit samples filter to 3 bytes but unpack to 16.
    const png = encodeTestPng(image(0, 1, { width: 16, height: 1 }));
    expect(() => decodePng(png, { maxDecodedBytes: 15 })).toThrow(ResourceLimitError);
    expect(() => decodePng(png, { maxDecodedBytes: 15 })).toThrow(expect.objectContaining({ reason: 'max-decoded-bytes' }));
    expect(decodePng(png, { maxDecodedBytes: 16 }).samples).toHaveLength(16);
  });
});

describe('decoding PNG structure', () => {
  it('accepts a lowercase a in an unknown ancillary chunk type', () => {
    // PNG Third Edition, 5.3 and 5.4: a chunk type is four ASCII letters, and a lowercase first letter marks an ancillary chunk.
    const png = encodeTestPng({ ...GRAY_PIXEL, before: [pngChunk('aaAa', [255, 0, 17])] });
    expect(decodePng(png).samples).toStrictEqual(Uint8Array.of(13));
  });

  it('distinguishes a truncated chunk at the length limit from an out-of-range length', () => {
    // PNG Third Edition, 5.3: the 8-byte header holds a length of at most 2^31 − 1 and a four-letter type.
    const header = concat(SIGNATURE, pngChunk('IHDR', headerData({})));
    const chunk = (length: number): Uint8Array => concat(header, uint32Bytes(length), asciiBytes('pRIV'));
    expect([parseFailure(chunk(2 ** 31 - 1)), parseFailure(chunk(2 ** 31))]).toStrictEqual([
      ['image-truncated', header.length],
      ['image-invalid', header.length],
    ]);
  });

  it('reports a missing first chunk after a complete signature', () => {
    // PNG Third Edition, 5.2: the eight-byte signature is followed by the first chunk.
    expect([parseFailure(SIGNATURE.subarray(0, -1)), parseFailure(SIGNATURE)]).toStrictEqual([
      ['image-truncated', 0],
      ['image-truncated', SIGNATURE.length],
    ]);
  });

  it('reports a CRC mismatch at the start of the CRC field', () => {
    const png = encodeTestPng(GRAY_PIXEL);
    // PNG Third Edition, 5.3: the last four bytes of IEND are its CRC.
    const crcStart = png.length - 4;
    expect(parseFailure(flipped(png, crcStart + 3))).toStrictEqual(['image-crc-mismatch', crcStart]);
  });

  it('reports a filter error at the first IDAT even when the zlib datastream is split', () => {
    const comment = pngChunk('tEXt', asciiBytes('Comment\0text'));
    const stream = deflateZlib(Uint8Array.of(5, 13));
    const png = encodeTestPng({ ...GRAY_PIXEL, before: [comment], idatChunks: 2, stream });
    const firstIdat = SIGNATURE.length + pngChunk('IHDR', headerData({})).length + comment.length;
    expect(parseFailure(png)).toStrictEqual(['image-invalid', firstIdat]);
  });

  it('checks the decoded size of an image at the height limit', () => {
    // PNG Third Edition, 11.2.1: the maximum dimension is 2^31 − 1.
    const atLimit = withHeader(headerData({ height: 2 ** 31 - 1, bitDepth: 1 }));
    expect(() => decodePng(atLimit)).toThrow(ResourceLimitError);
    expect(() => decodePng(atLimit)).toThrow(expect.objectContaining({ reason: 'max-decoded-bytes' }));
    expect(parseFailure(withHeader(headerData({ height: 2 ** 31, bitDepth: 1 })))).toStrictEqual(['image-invalid', SIGNATURE.length]);
  });

  it('accepts a safe integer maxDecodedBytes and refuses an integer one past it', () => {
    const png = encodeTestPng(GRAY_PIXEL);
    const max = Number.MAX_SAFE_INTEGER;
    expect(decodePng(png, { maxDecodedBytes: max }).samples).toStrictEqual(Uint8Array.of(13));
    expect(() => decodePng(png, { maxDecodedBytes: max + 1 })).toThrow(InvalidArgumentError);
    expect(() => decodePng(png, { maxDecodedBytes: max + 1 })).toThrow(
      expect.objectContaining({ reason: 'invalid-limit', argument: 'options.maxDecodedBytes' }),
    );
  });

  it('refuses a PLTE in a greyscale image with alpha', () => {
    // PNG Third Edition, 11.2.2: PLTE is forbidden in colour type 4.
    const source = image(4, 8, { width: 1, height: 1 });
    const png = encodeTestPng({ ...source, before: [pngChunk('PLTE', palette(1))] });
    expect(parseFailure(png)).toStrictEqual(['image-invalid', SIGNATURE.length + pngChunk('IHDR', headerData({ colorType: 4 })).length]);
  });

  it('reads a printable Latin-1 iCCP profile name', () => {
    // PNG Third Edition, 11.3.2.3: the name is in Latin-1 and may include bytes from 0xA1 to 0xFF.
    const png = encodeTestPng({ ...RGB_PIXEL, before: [profileChunk([0x63, 0x61, 0x66, 0xe9])] });
    expect(decodePng(png).iccProfile).toStrictEqual({ name: 'café', profile: srgbV4Bytes });
  });

  it.each([
    ['an IHDR of 14 bytes', [...headerData({}), 0]],
    // An empty image has no filtered bytes, so its image data is an empty zlib datastream that a reader accepting the size would decode.
    ['width 0', headerData({ width: 0 }), new Uint8Array()],
    ['height 0', headerData({ height: 0 }), new Uint8Array()],
    ['width 2^31', headerData({ width: 2 ** 31 })],
    ['height 2^31', headerData({ height: 2 ** 31 })],
    // PNG Third Edition, 6.1, Table 9 defines colour types 0, 2, 3, 4 and 6 only.
    ['colour type 1', headerData({ colorType: 1 })],
    ['colour type 5', headerData({ colorType: 5 })],
    ['colour type 7', headerData({ colorType: 7 })],
    ['compression method 1', headerData({ compression: 1 })],
    ['filter method 1', headerData({ filter: 1 })],
    ['interlace method 2', headerData({ interlace: 2 })],
  ])('refuses an IHDR with %s', (_, header, filtered?: Uint8Array) => {
    expect(decodeReason(withHeader(header, filtered))).toBe('image-invalid');
  });

  it('refuses an image of width 2^31 − 1 by its size, not its header', () => {
    expect(() => decodePng(withHeader(headerData({ width: 2 ** 31 - 1, bitDepth: 1 })))).toThrow(ResourceLimitError);
    expect(() => decodePng(withHeader(headerData({ width: 2 ** 31 - 1, bitDepth: 1 })))).toThrow(expect.objectContaining({ reason: 'max-decoded-bytes' }));
  });

  it.each([
    // The first chunk holds a valid IHDR body under another name, and no IHDR follows.
    ['a first chunk that is not IHDR', concat(SIGNATURE, pngChunk('tEXt', headerData({})), encodeTestPng(GRAY_PIXEL).subarray(33))],
    // PNG Third Edition, 5.3: a length above 2^31 − 1 is invalid however many bytes follow it.
    ['a chunk length of 2^31', concat(SIGNATURE, pngChunk('IHDR', headerData({})), [0x80, 0, 0, 0, ...asciiBytes('gAMA'), 0, 0, 0, 0])],
    ['a chunk type with a digit', encodeTestPng({ ...GRAY_PIXEL, before: [pngChunk('ID4T', [1])] })],
    ['an IEND with data', concat(encodeTestPng(GRAY_PIXEL).subarray(0, -12), pngChunk('IEND', [0]))],
    ['no IDAT', concat(SIGNATURE, pngChunk('IHDR', headerData({})), pngChunk('IEND'))],
    // PNG Third Edition, 11.2.2: PLTE holds 1 to 256 entries of three bytes, at most once and before IDAT.
    ['an empty PLTE', encodeTestPng({ ...RGB_PIXEL, before: [pngChunk('PLTE', [])] })],
    ['a PLTE of 4 bytes', encodeTestPng({ ...RGB_PIXEL, before: [pngChunk('PLTE', [1, 2, 3, 4])] })],
    ['a PLTE of 257 entries', encodeTestPng({ ...RGB_PIXEL, before: [pngChunk('PLTE', palette(257))] })],
    ['a repeated PLTE', encodeTestPng({ ...RGB_PIXEL, before: [pngChunk('PLTE', palette(1)), pngChunk('PLTE', palette(1))] })],
    ['a PLTE after IDAT', beforeIend(encodeTestPng(RGB_PIXEL), pngChunk('PLTE', palette(1)))],
    [
      'a 2-bit index past a 3-entry PLTE',
      encodeTestPng({ width: 4, height: 1, colorType: 3, bitDepth: 2, samples: [0, 1, 2, 3], before: [pngChunk('PLTE', palette(3))] }),
    ],
  ])('refuses %s', (_, png) => {
    expect(decodeReason(png)).toBe('image-invalid');
  });

  it('accepts an iCCP name of 79 bytes', () => {
    const name = 'n'.repeat(79);
    expect(decodePng(encodeTestPng({ ...GRAY_PIXEL, before: [profileChunk(asciiBytes(name))] })).iccProfile?.name).toBe(name);
  });

  it.each([
    [0, 'perceptual'],
    [1, 'relative-colorimetric'],
    [2, 'saturation'],
    [3, 'absolute-colorimetric'],
  ] as const)('names sRGB rendering intent %i %s', (intent, name) => {
    expect(decodePng(encodeTestPng({ ...GRAY_PIXEL, before: [pngChunk('sRGB', [intent])] })).srgbIntent).toBe(name);
  });

  it('maps image data zlib failures to the reason that describes them', () => {
    const source = image(2, 8, { width: 4, height: 3 });
    const stream = deflateZlib(filteredImageData(source));
    // PNG Third Edition, 10.1 and RFC 1950, 2.2: a cut datastream and a cut check value are truncation; a bad header or a preset dictionary is invalid data.
    expect(streamReason(source, stream.subarray(0, Math.floor(stream.length / 2)))).toBe('image-truncated');
    expect(streamReason(source, stream.subarray(0, -2))).toBe('image-truncated');
    expect(streamReason(source, Uint8Array.from([0x78, 0x00, ...stream.subarray(2)]))).toBe('image-invalid');
    expect(streamReason(source, Uint8Array.from([0x78, 0x20, ...stream.subarray(2)]))).toBe('image-invalid');
  });

  it('accepts an empty IDAT between two IDAT chunks', () => {
    const source = image(0, 8, { width: 4, height: 4 });
    expect([...decodePng(encodeTestPng({ ...source, idatChunks: 2, betweenIdat: [pngChunk('IDAT')] })).samples]).toStrictEqual(source.samples);
  });

  it('refuses an undefined filter type in the last Adam7 pass', () => {
    const source = image(0, 8, { width: 8, height: 8, interlaced: true });
    const filtered = filteredImageData(source);
    // Pass 7 of an 8 × 8 image is its last four rows of eight bytes, each after a filter type byte.
    filtered[filtered.length - 36] = 5;
    expect(streamReason(source, deflateZlib(filtered))).toBe('image-invalid');
  });

  it('returns a truecolour image’s suggested palette without applying it', () => {
    const source: TestPng = { width: 2, height: 1, colorType: 2, bitDepth: 8, samples: [0, 0, 0, 200, 100, 50], before: [pngChunk('PLTE', [10, 20, 30])] };
    const decoded = decodePng(encodeTestPng(source));
    expect([decoded.palette, [...decoded.samples], [...pngToRgba8(decoded)]]).toStrictEqual([
      Uint8Array.of(10, 20, 30),
      [0, 0, 0, 200, 100, 50],
      [0, 0, 0, 255, 200, 100, 50, 255],
    ]);
  });

  it('reads a truecolour tRNS that follows a suggested palette', () => {
    const before = [pngChunk('PLTE', [10, 20, 30]), pngChunk('tRNS', [0, 1, 0, 2, 0, 3])];
    const decoded = decodePng(encodeTestPng({ ...RGB_PIXEL, before }));
    expect([decoded.palette, decoded.transparentColor]).toStrictEqual([Uint8Array.of(10, 20, 30), [1, 2, 3]]);
  });
});

// The first chunk after the signature and IHDR.
const FIRST = SIGNATURE.length + pngChunk('IHDR', headerData({})).length;
const GAMMA = pngChunk('gAMA', uint32Bytes(45_455));
const CHROMATICITIES = pngChunk(
  'cHRM',
  Array.from({ length: 32 }, (_, index) => index),
);

describe('PNG files with whole samples and a damaged ancillary chunk', () => {
  // PNG Third Edition, 11.3.1.1: tRNS is two bytes for grey, six for truecolour, absent with alpha, at most as long as PLTE and after it (5.6).
  // PNG Third Edition, 11.3.2.1, 11.3.2.2 and 11.3.2.5: cHRM is 32 bytes, gAMA 4 and sRGB 1, and each appears at most once, before PLTE and IDAT (5.6).
  // PNG Third Edition, 11.3.2.3: iCCP holds a 1 to 79 byte name, a null separator, compression method 0 and a zlib datastream.
  const PLTE_1 = pngChunk('PLTE', palette(1));
  const ONE_COLOUR = { ...image(3, 8, { width: 1, height: 1 }), samples: [0] };
  it.each<{ readonly name: string; readonly source: TestPng; readonly chunk: Uint8Array; readonly first?: Uint8Array; readonly last?: Uint8Array }>([
    { name: 'a tRNS of 1 byte in a grey image', source: GRAY_PIXEL, chunk: pngChunk('tRNS', [0]) },
    { name: 'a tRNS of 4 bytes in a truecolour image', source: RGB_PIXEL, chunk: pngChunk('tRNS', [0, 0, 0, 0]) },
    { name: 'a tRNS in a grey image with alpha', source: image(4, 8, { width: 1, height: 1 }), chunk: pngChunk('tRNS', [0, 0]) },
    { name: 'a tRNS in a truecolour image with alpha', source: image(6, 8, { width: 1, height: 1 }), chunk: pngChunk('tRNS', [0, 0, 0, 0, 0, 0]) },
    { name: 'a tRNS longer than PLTE', source: ONE_COLOUR, first: PLTE_1, chunk: pngChunk('tRNS', [0, 0]) },
    { name: 'a tRNS before PLTE in an indexed image', source: ONE_COLOUR, chunk: pngChunk('tRNS', [0]), last: PLTE_1 },
    { name: 'a tRNS before a suggested PLTE', source: RGB_PIXEL, chunk: pngChunk('tRNS', [0, 1, 0, 2, 0, 3]), last: PLTE_1 },
    { name: 'a gAMA after PLTE', source: ONE_COLOUR, first: PLTE_1, chunk: GAMMA },
    { name: 'a gAMA of 3 bytes', source: GRAY_PIXEL, chunk: pngChunk('gAMA', [0, 0, 1]) },
    { name: 'a cHRM of 31 bytes', source: GRAY_PIXEL, chunk: pngChunk('cHRM', CHROMATICITIES.subarray(8, 39)) },
    { name: 'an sRGB of 2 bytes', source: GRAY_PIXEL, chunk: pngChunk('sRGB', [0, 0]) },
    { name: 'an sRGB of an undefined intent', source: GRAY_PIXEL, chunk: pngChunk('sRGB', [4]) },
    { name: 'an iCCP with no name', source: GRAY_PIXEL, chunk: profileChunk([]) },
    { name: 'an iCCP with a name of 80 bytes', source: GRAY_PIXEL, chunk: profileChunk(asciiBytes('n'.repeat(80))) },
    { name: 'an iCCP of compression method 1', source: GRAY_PIXEL, chunk: profileChunk(asciiBytes('p'), 1) },
    // 0x07 opens a final deflate block of the reserved type 3 (RFC 1951, 3.2.3).
    { name: 'an iCCP with a corrupt zlib stream', source: GRAY_PIXEL, chunk: profileChunk(asciiBytes('p'), 0, Uint8Array.of(0x78, 0x9c, 0x07, 0, 0, 0, 0)) },
    {
      name: 'an iCCP whose Adler-32 does not match',
      source: GRAY_PIXEL,
      chunk: profileChunk(asciiBytes('p'), 0, flipped(deflateZlib(srgbV4Bytes), deflateZlib(srgbV4Bytes).length - 1)),
    },
    { name: 'a gAMA whose CRC does not match', source: GRAY_PIXEL, chunk: flipped(GAMMA, 11) },
    { name: 'an unknown ancillary chunk whose CRC does not match', source: GRAY_PIXEL, chunk: flipped(pngChunk('tEXt', [97, 0, 98]), 9) },
  ])('ignores $name, with a warning that names it', ({ source, chunk, first, last }) => {
    const before = [first, chunk, last].filter(part => part !== undefined);
    const decoded = decodePng(encodeTestPng({ ...source, before }));
    const whole = decodePng(encodeTestPng({ ...source, before: [first, last].filter(part => part !== undefined) }));
    const type = String.fromCodePoint(...chunk.subarray(4, 8));
    const detail: unknown = expect.any(String);
    expect(decoded).toStrictEqual({ ...whole, warnings: [{ code: 'chunk-ignored', chunk: type, offset: FIRST + (first?.length ?? 0), detail }] });
    expect(whole.warnings).toStrictEqual([]);
  });

  it.each([
    ['tRNS', pngChunk('tRNS', [0, 13]), pngChunk('tRNS', [0, 14])],
    ['gAMA', GAMMA, pngChunk('gAMA', uint32Bytes(1))],
    ['cHRM', CHROMATICITIES, pngChunk('cHRM', new Uint8Array(32))],
    ['sRGB', pngChunk('sRGB', [1]), pngChunk('sRGB', [2])],
    ['iCCP', profileChunk(asciiBytes('a')), profileChunk(asciiBytes('b'))],
  ])('keeps the first %s of two', (type, one, other) => {
    const decoded = decodePng(encodeTestPng({ ...GRAY_PIXEL, before: [one, other] }));
    const detail: unknown = expect.any(String);
    expect(decoded).toStrictEqual({
      ...decodePng(encodeTestPng({ ...GRAY_PIXEL, before: [one] })),
      warnings: [{ code: 'chunk-ignored', chunk: type, offset: FIRST + one.length, detail }],
    });
  });

  it('reads no second iCCP after a damaged one, which it inflates only once', () => {
    const damaged = profileChunk(asciiBytes('a'), 1);
    const decoded = decodePng(encodeTestPng({ ...GRAY_PIXEL, before: [damaged, profileChunk(asciiBytes('b'))] }));
    expect([decoded.iccProfile, decoded.warnings.map(({ offset }) => offset)]).toStrictEqual([undefined, [FIRST, FIRST + damaged.length]]);
  });

  it('ignores a gAMA after IDAT', () => {
    const png = encodeTestPng(GRAY_PIXEL);
    const decoded = decodePng(beforeIend(png, GAMMA));
    const detail: unknown = expect.any(String);
    expect(decoded).toStrictEqual({ ...decodePng(png), warnings: [{ code: 'chunk-ignored', chunk: 'gAMA', offset: png.length - 12, detail }] });
  });

  it('returns image data and a profile with bytes after their zlib datastreams, with a warning for each', () => {
    const icc = profileChunk(asciiBytes('p'), 0, concat(deflateZlib(srgbV4Bytes), [0]));
    const decoded = decodePng(encodeTestPng({ ...GRAY_PIXEL, before: [icc], stream: concat(deflateZlib(filteredImageData(GRAY_PIXEL)), [0]) }));
    const detail: unknown = expect.any(String);
    expect([decoded.samples, decoded.iccProfile, decoded.warnings]).toStrictEqual([
      Uint8Array.from(GRAY_PIXEL.samples),
      { name: 'p', profile: srgbV4Bytes },
      [
        { code: 'trailing-data', chunk: 'iCCP', offset: FIRST, detail },
        { code: 'trailing-data', chunk: 'IDAT', offset: FIRST + icc.length, detail },
      ],
    ]);
  });

  it('keeps the first 100 warnings', () => {
    const bad = pngChunk('gAMA', [0]);
    const offsets = (count: number): Array<number> =>
      decodePng(encodeTestPng({ ...GRAY_PIXEL, before: Array.from({ length: count }, () => bad) })).warnings.map(({ offset }) => offset);
    const first = Array.from({ length: 100 }, (_, index) => FIRST + index * bad.length);
    expect([offsets(99), offsets(100), offsets(101)]).toStrictEqual([first.slice(0, 99), first, first]);
  });
});

// A hand-built truecolour value for tests that replace its dimensions; it holds no samples, since those dimensions are refused, or give no pixels, before any is read.
const TRUECOLOR: DecodedPng = {
  width: 2,
  height: 1,
  colorType: 'rgb',
  bitDepth: 8,
  channels: 3,
  interlaced: false,
  samples: new Uint8Array(),
  palette: undefined,
  paletteAlpha: undefined,
  transparentColor: undefined,
  iccProfile: undefined,
  srgbIntent: undefined,
  gamma: undefined,
  chromaticities: undefined,
  warnings: [],
};

// 2^24 × 2^24 pixels of four bytes each, 2^50 bytes, past the memory any engine maps for one array (ECMA-262 16th edition (ES2025), 6.2.9.1).
const convertTooMuch = (): void => {
  pngToRgba8({ ...TRUECOLOR, width: 2 ** 24, height: 2 ** 24 });
};

// 2^51 − 1 pixels of four bytes each, 2^53 − 4 bytes, the largest count a width gives that does not pass 2^53 − 1.
const convertAtLimit = (): void => {
  pngToRgba8({ ...TRUECOLOR, width: 2 ** 51 - 1, height: 1 });
};

// The reason and argument of the InvalidArgumentError converting these dimensions throws, or the name of another error, or `returned`.
const refusal = (width: number, height: number): Array<string | undefined> => {
  try {
    pngToRgba8({ ...TRUECOLOR, width, height });
  } catch (error: unknown) {
    return error instanceof InvalidArgumentError ? [error.reason, error.argument] : [error instanceof Error ? error.name : 'thrown'];
  }
  return ['returned'];
};

// A multiplicative generator, so that the image data hardly compresses and every filter has something to predict.
const noise = (count: number, limit: number): Array<number> => {
  let state = 1;
  return Array.from({ length: count }, () => {
    state = (state * 75) % 65_537;
    return state % limit;
  });
};

// An image whose scanlines take more than the 64 KiB that is inflated in one piece.
const large = (colorType: number, bitDepth: number, size: Size): TestPng => ({
  ...size,
  colorType,
  bitDepth,
  samples: noise(size.width * size.height * (CHANNELS.get(colorType) ?? 1), 2 ** bitDepth),
});

const LARGE = large(2, 8, { width: 200, height: 150 });

describe('decoding image data past 64 KiB', () => {
  it.each([
    { name: '8-bit truecolour', source: LARGE },
    { name: '8-bit truecolour with scanlines past 64 KiB', source: large(2, 8, { width: 30_000, height: 5 }) },
    { name: '16-bit grey with alpha', source: large(4, 16, { width: 150, height: 150 }) },
    { name: '1-bit grey', source: large(0, 1, { width: 1021, height: 600 }) },
    { name: 'interlaced truecolour', source: large(2, 8, { width: 201, height: 151, interlaced: true }) },
  ])('decodes $name from one IDAT chunk, from a few and from many small ones', ({ source }) => {
    for (const idatChunks of [1, 3, 1000]) {
      const { samples } = decodePng(encodeTestPng({ ...source, idatChunks }));
      // The first sample that differs stands for them all, since a diff of arrays this long takes minutes to print.
      expect({
        idatChunks,
        bytesPerSample: samples.BYTES_PER_ELEMENT,
        length: samples.length,
        firstDifference: samples.findIndex((sample, index) => sample !== source.samples[index]),
      }).toStrictEqual({ idatChunks, bytesPerSample: source.bitDepth === 16 ? 2 : 1, length: source.samples.length, firstDifference: -1 });
    }
  });

  const data = filteredImageData(LARGE);
  // The filter type byte of the last scanline is followed by its 600 bytes.
  const badFilter = data.with(data.length - 601, 5);
  const stream = deflateZlib(data);

  it.each([
    { name: 'a scanline more than the header declares', source: { ...LARGE, height: 149 }, stream, reason: 'image-invalid' },
    { name: 'a scanline less than the header declares', source: { ...LARGE, height: 151 }, stream, reason: 'image-truncated' },
    {
      name: 'a short datastream that also has an undefined filter type',
      source: { ...LARGE, height: 151 },
      stream: deflateZlib(badFilter),
      reason: 'image-truncated',
    },
    { name: 'an undefined filter type in the last scanline', source: LARGE, stream: deflateZlib(badFilter), reason: 'image-invalid' },
    { name: 'a wrong Adler-32 check value', source: LARGE, stream: flipped(stream, stream.length - 1), reason: 'image-checksum-mismatch' },
    { name: 'a cut check value', source: LARGE, stream: stream.subarray(0, -1), reason: 'image-truncated' },
    { name: 'a cut datastream', source: LARGE, stream: stream.subarray(0, stream.length / 2), reason: 'image-truncated' },
  ])('refuses $name', ({ source, stream, reason }) => {
    expect(streamReason(source, stream)).toBe(reason);
  });

  it('warns of bytes after the datastream', () => {
    const png = encodeTestPng({ ...LARGE, stream: concat(stream, [0]), idatChunks: 3 });
    expect(decodePng(png).warnings.map(warning => [warning.code, warning.chunk])).toStrictEqual([['trailing-data', 'IDAT']]);
  });
});

describe('converting decoded PNG to 8-bit RGBA', () => {
  it('scales low bit depths exactly and reduces 16-bit samples by their high byte', () => {
    expect(rgba({ width: 2, height: 1, colorType: 0, bitDepth: 1, samples: [0, 1] })).toStrictEqual([0, 0, 0, 255, 255, 255, 255, 255]);
    expect(rgba({ width: 4, height: 1, colorType: 0, bitDepth: 2, samples: [0, 1, 2, 3] })).toStrictEqual([
      0, 0, 0, 255, 85, 85, 85, 255, 170, 170, 170, 255, 255, 255, 255, 255,
    ]);
    expect(rgba({ width: 2, height: 1, colorType: 0, bitDepth: 4, samples: [1, 15] })).toStrictEqual([17, 17, 17, 255, 255, 255, 255, 255]);
    expect(rgba({ width: 1, height: 1, colorType: 6, bitDepth: 16, samples: [0x12_ff, 0xff_ff, 0x00_80, 0x80_00] })).toStrictEqual([0x12, 0xff, 0x00, 0x80]);
    expect(rgba({ width: 1, height: 1, colorType: 4, bitDepth: 16, samples: [0xab_cd, 0x01_ff] })).toStrictEqual([0xab, 0xab, 0xab, 0x01]);
  });

  it('applies tRNS colour keys at the stored sample depth', () => {
    const grayKey = pngChunk('tRNS', [0x12, 0x34]);
    expect(rgba({ width: 2, height: 1, colorType: 0, bitDepth: 16, samples: [0x12_34, 0x12_35], before: [grayKey] })).toStrictEqual([
      0x12, 0x12, 0x12, 0, 0x12, 0x12, 0x12, 255,
    ]);
    // Each opaque pixel differs from the key in one channel only, so the key must match red, green and blue together.
    const rgbKey = pngChunk('tRNS', [0, 1, 0, 2, 0, 3]);
    expect(rgba({ width: 4, height: 1, colorType: 2, bitDepth: 8, samples: [1, 2, 3, 1, 2, 4, 9, 2, 3, 1, 9, 3], before: [rgbKey] })).toStrictEqual([
      1, 2, 3, 0, 1, 2, 4, 255, 9, 2, 3, 255, 1, 9, 3, 255,
    ]);
  });

  it.each([
    // PNG Third Edition, 11.3.1.1: 0x05fd and 0x0305 hold a key in their low 2 and 8 bits, with other bits set above it.
    { name: '2-bit grey', source: { width: 2, height: 1, colorType: 0, bitDepth: 2, samples: [1, 2] }, key: [0x05, 0xfd], color: [1] },
    { name: '8-bit grey', source: { width: 2, height: 1, colorType: 0, bitDepth: 8, samples: [5, 6] }, key: [0x03, 0x05], color: [5] },
    { name: '16-bit grey', source: { width: 2, height: 1, colorType: 0, bitDepth: 16, samples: [0x03_05, 5] }, key: [0x03, 0x05], color: [0x03_05] },
    {
      name: '8-bit truecolour',
      source: { width: 2, height: 1, colorType: 2, bitDepth: 8, samples: [5, 6, 7, 5, 6, 8] },
      key: [1, 5, 2, 6, 3, 7],
      color: [5, 6, 7],
    },
  ])('masks a tRNS colour key to the bits of a $name sample', ({ source, key, color }) => {
    const png = decodePng(encodeTestPng({ ...source, before: [pngChunk('tRNS', key)] }));
    const pixels = pngToRgba8(png);
    expect([png.transparentColor, pixels[3], pixels[7]]).toStrictEqual([color, 0, 255]);
  });

  it('applies palette alpha with opaque entries past the end of tRNS', () => {
    const before = [pngChunk('PLTE', [10, 20, 30, 40, 50, 60, 70, 80, 90]), pngChunk('tRNS', [0, 128])];
    const indexed: TestPng = { width: 3, height: 1, colorType: 3, bitDepth: 2, samples: [0, 1, 2], before };
    expect(rgba(indexed)).toStrictEqual([10, 20, 30, 0, 40, 50, 60, 128, 70, 80, 90, 255]);
    const decoded = decodePng(encodeTestPng(indexed));
    expect([decoded.palette, decoded.paletteAlpha]).toStrictEqual([Uint8Array.of(10, 20, 30, 40, 50, 60, 70, 80, 90), Uint8Array.of(0, 128)]);
  });

  it('accepts a palette alpha table as long as PLTE', () => {
    const before = [pngChunk('PLTE', [10, 20, 30, 40, 50, 60, 70, 80, 90]), pngChunk('tRNS', [0, 128, 200])];
    expect(rgba({ width: 3, height: 1, colorType: 3, bitDepth: 2, samples: [0, 1, 2], before })).toStrictEqual([
      10, 20, 30, 0, 40, 50, 60, 128, 70, 80, 90, 200,
    ]);
  });

  it('throws ResourceLimitError allocation-failed with the bytes of an RGBA buffer the engine cannot allocate', () => {
    expect(convertTooMuch).toThrow(ResourceLimitError);
    expect(convertTooMuch).toThrow(expect.objectContaining({ reason: 'allocation-failed', length: 2 ** 50 }));
  });

  it('refuses dimensions that are not non-negative safe integers, naming the field', () => {
    // 2^53 − 1 passes the per-field check and is then refused by the byte count, which names `png` alone.
    expect([
      refusal(Number.NaN, 1),
      refusal(-1, 1),
      refusal(0, 1),
      refusal(1, 0),
      refusal(2 ** 53, 1),
      refusal(2 ** 53 - 1, 1),
      refusal(1, 1.1),
      refusal(1, Number.POSITIVE_INFINITY),
    ]).toStrictEqual([
      ['decoded-png', 'png.width'],
      ['decoded-png', 'png.width'],
      ['returned'],
      ['returned'],
      ['decoded-png', 'png.width'],
      ['decoded-png', 'png'],
      ['decoded-png', 'png.height'],
      ['decoded-png', 'png.height'],
    ]);
  });

  it('refuses a byte count past 2^53 - 1 and asks the engine for one at 2^53 - 4', () => {
    // 2^27 × 2^27 × 4 is 2^56 bytes, and 2^51 × 1 × 4 is 2^53, the first count past 2^53 − 1 a width gives.
    for (const [width, height] of [
      [2 ** 27, 2 ** 27],
      [2 ** 51, 1],
    ] as const) {
      const convert = (): void => {
        pngToRgba8({ ...TRUECOLOR, width, height });
      };
      expect(convert).toThrow(InvalidArgumentError);
      expect(convert).toThrow(expect.objectContaining({ reason: 'decoded-png', argument: 'png' }));
    }
    expect(convertAtLimit).toThrow(ResourceLimitError);
    expect(convertAtLimit).toThrow(expect.objectContaining({ reason: 'allocation-failed', length: 2 ** 53 - 4 }));
  });

  it('passes 8-bit grey through and matches low-depth and 16-bit colour keys exactly', () => {
    expect(rgba({ width: 4, height: 1, colorType: 0, bitDepth: 8, samples: [0, 17, 200, 255] })).toStrictEqual([
      0, 0, 0, 255, 17, 17, 17, 255, 200, 200, 200, 255, 255, 255, 255, 255,
    ]);
    // The second pixel differs from the 16-bit key only in the low byte of red, which the 8-bit output drops.
    const rgbKey = pngChunk('tRNS', [0x12, 0x34, 0x56, 0x78, 0x9a, 0xbc]);
    expect(
      rgba({ width: 2, height: 1, colorType: 2, bitDepth: 16, samples: [0x12_34, 0x56_78, 0x9a_bc, 0x12_35, 0x56_78, 0x9a_bc], before: [rgbKey] }),
    ).toStrictEqual([0x12, 0x56, 0x9a, 0, 0x12, 0x56, 0x9a, 255]);
    expect(rgba({ width: 3, height: 1, colorType: 0, bitDepth: 2, samples: [1, 2, 3], before: [pngChunk('tRNS', [0, 2])] })).toStrictEqual([
      85, 85, 85, 255, 170, 170, 170, 0, 255, 255, 255, 255,
    ]);
  });
});

const KINDS = [
  [0, 1],
  [0, 2],
  [0, 4],
  [0, 8],
  [0, 16],
  [2, 8],
  [2, 16],
  [3, 1],
  [3, 2],
  [3, 4],
  [3, 8],
  [4, 8],
  [4, 16],
  [6, 8],
  [6, 16],
] as const;

// Random images of every colour type and bit depth, with a random filter type for each written row; Adam7 writes at most 2 × height + 7 rows.
// Some carry an ancillary gAMA chunk, which PNG Third Edition, 5.6 places before PLTE.
const pngImages = (side: number): fc.Arbitrary<TestPng> =>
  fc
    .record({
      kind: fc.constantFrom(...KINDS),
      width: fc.integer({ min: 1, max: side }),
      height: fc.integer({ min: 1, max: side }),
      interlaced: fc.boolean(),
      gamma: fc.boolean(),
    })
    .chain(({ kind: [colorType, bitDepth], width, height, interlaced, gamma }) => {
      const count = width * height * (CHANNELS.get(colorType) ?? 1);
      const levels = 2 ** bitDepth;
      const rows = 2 * height + 7;
      return fc
        .record({
          samples: fc.array(fc.integer({ min: 0, max: levels - 1 }), { minLength: count, maxLength: count }),
          filters: fc.array(fc.integer({ min: 0, max: 4 }), { minLength: rows, maxLength: rows }),
        })
        .map(({ samples, filters }): TestPng => ({
          width,
          height,
          colorType,
          bitDepth,
          interlaced,
          samples,
          filters,
          before: [...(gamma ? [pngChunk('gAMA', uint32Bytes(45_455))] : []), ...(colorType === 3 ? [pngChunk('PLTE', palette(levels))] : [])],
        }));
    });

const smallImages = pngImages(8);

interface Field {
  readonly start: number;
  readonly end: number;
}

// The byte range of each chunk's type, data and CRC, which PNG Third Edition, 5.3 places after a four-byte length.
const chunkFields = (png: Uint8Array): Array<Field> => {
  const fields: Array<Field> = [];
  for (let offset = 8; offset < png.length;) {
    const length = (png[offset] ?? 0) * 16_777_216 + (png[offset + 1] ?? 0) * 65_536 + (png[offset + 2] ?? 0) * 256 + (png[offset + 3] ?? 0);
    fields.push({ start: offset + 4, end: offset + 12 + length });
    offset += 12 + length;
  }
  return fields;
};

const isLetter = (value: number): boolean => (value >= 65 && value <= 90) || (value >= 97 && value <= 122);

const CHANNELS_OF = { gray: 1, 'gray-alpha': 2, rgb: 3, rgba: 4, indexed: 1 } as const satisfies Record<PngColorType, 1 | 2 | 3 | 4>;
const DEPTHS = {
  gray: [1, 2, 4, 8, 16],
  'gray-alpha': [8, 16],
  rgb: [8, 16],
  rgba: [8, 16],
  indexed: [1, 2, 4, 8],
} as const satisfies Record<PngColorType, Array<PngBitDepth>>;
// Values drawn from 0 to 3 as often as from the whole range, so that a colour key meets samples equal to it in some channels and not others.
const sample = (levels: number): fc.Arbitrary<number> =>
  fc.oneof(fc.integer({ min: 0, max: Math.min(3, levels - 1) }), fc.integer({ min: 0, max: levels - 1 }));
const optionalBytes = (maxLength: number): fc.Arbitrary<Uint8Array | undefined> => fc.option(fc.uint8Array({ maxLength }), { nil: undefined });

describe('properties', () => {
  it('decodes every colour type, bit depth, size, interlace and filter choice to the encoded samples', async () => {
    await fc.assert(
      fc.property(pngImages(40), source => {
        expect([...decodePng(encodeTestPng(source)).samples]).toStrictEqual(source.samples);
      }),
    );
  });

  it('refuses a change to any byte of a critical chunk’s type, data or CRC by CRC, or by type when it stops being a letter', async () => {
    await fc.assert(
      fc.property(smallImages, fc.nat(), fc.nat(), fc.integer({ min: 1, max: 255 }), (source, chunk, position, delta) => {
        const png = encodeTestPng(source);
        const fields = chunkFields(png).filter(({ start }) => (png[start] ?? 0) < 97);
        const field = fields[chunk % fields.length] ?? { start: 8, end: 9 };
        const offset = field.start + (position % (field.end - field.start));
        const changed = Uint8Array.from(png);
        changed[offset] = ((png[offset] ?? 0) + delta) % 256;
        // PNG Third Edition, 5.3 and 5.5: the type is four ASCII letters, and the CRC covers the type and the data.
        const letter = isLetter(changed[offset] ?? 0);
        const expected = offset < field.start + 4 && !letter ? 'image-invalid' : 'image-crc-mismatch';
        // A lowercase first letter makes the chunk ancillary (5.4), so it is passed over, and the file is refused for the critical chunk it then lacks.
        const lacking = offset === field.start && letter && (changed[offset] ?? 0) >= 97;
        expect(decodeReason(changed)).toBeOneOf(lacking ? ['image-invalid', 'image-truncated'] : [expected]);
      }),
    );
  });

  it('returns the samples with a warning after a change to any byte of an ancillary chunk’s data or CRC', async () => {
    await fc.assert(
      fc.property(smallImages, fc.nat(), fc.integer({ min: 1, max: 255 }), (source, position, delta) => {
        const png = encodeTestPng({ ...source, before: [GAMMA, ...(source.before ?? [])] });
        // The four bytes of the gAMA chunk's data and the four of its CRC follow its length and type.
        const offset = FIRST + 8 + (position % 8);
        png[offset] = ((png[offset] ?? 0) + delta) % 256;
        const decoded = decodePng(png);
        const { code, chunk, offset: at } = decoded.warnings[0] ?? {};
        expect([[...decoded.samples], code, chunk, at]).toStrictEqual([source.samples, 'chunk-ignored', 'gAMA', FIRST]);
      }),
    );
  });

  it('reports every prefix of a valid PNG as truncated', async () => {
    await fc.assert(
      fc.property(smallImages, fc.nat(), (source, cut) => {
        const png = encodeTestPng(source);
        expect(decodeReason(png.subarray(0, cut % png.length))).toBe('image-truncated');
      }),
    );
  });

  it('scales grey samples below 16 bits to v × 255 / (2^d − 1) with opaque alpha', async () => {
    const greyRows = fc
      .constantFrom(1, 2, 4, 8)
      .chain(bitDepth => fc.array(fc.integer({ min: 0, max: 2 ** bitDepth - 1 }), { minLength: 1, maxLength: 40 }).map(samples => ({ bitDepth, samples })));
    await fc.assert(
      fc.property(greyRows, ({ bitDepth, samples }) => {
        // PNG Third Edition, 13.12: at these depths the scaled value is an exact integer.
        const expected = samples.flatMap(value => {
          const scaled = (value * 255) / (2 ** bitDepth - 1);
          return [scaled, scaled, scaled, 255];
        });
        expect(rgba({ width: samples.length, height: 1, colorType: 0, bitDepth, samples })).toStrictEqual(expected);
      }),
    );
  });

  it('expands any decoded PNG to the RGBA that PNG Third Edition, 13.12 and 11.3.2 describe, including a palette shorter than its indices', async () => {
    const images = fc
      .constantFrom<PngColorType>('gray', 'gray-alpha', 'rgb', 'rgba', 'indexed')
      .chain(colorType =>
        fc.record({
          colorType: fc.constant(colorType),
          bitDepth: fc.constantFrom<PngBitDepth>(...DEPTHS[colorType]),
          width: fc.integer({ min: 1, max: 6 }),
          height: fc.integer({ min: 1, max: 4 }),
        }),
      )
      .chain(({ colorType, bitDepth, width, height }) => {
        const channels = CHANNELS_OF[colorType];
        const levels = 2 ** bitDepth;
        const keyLength = colorType === 'gray' ? 1 : 3;
        return fc.record({
          colorType: fc.constant(colorType),
          bitDepth: fc.constant(bitDepth),
          width: fc.constant(width),
          height: fc.constant(height),
          samples: fc.array(sample(colorType === 'indexed' ? Math.min(levels, 8) : levels), {
            minLength: width * height * channels,
            maxLength: width * height * channels,
          }),
          palette: optionalBytes(18),
          paletteAlpha: optionalBytes(6),
          transparentColor: fc.option(fc.array(sample(levels), { minLength: keyLength, maxLength: keyLength }), { nil: undefined }),
        });
      });
    await fc.assert(
      fc.property(images, ({ colorType, bitDepth, width, height, samples, palette, paletteAlpha, transparentColor }) => {
        const channels = CHANNELS_OF[colorType];
        const png: DecodedPng = {
          width,
          height,
          colorType,
          bitDepth,
          channels,
          interlaced: false,
          samples: bitDepth === 16 ? Uint16Array.from(samples) : Uint8Array.from(samples),
          palette,
          paletteAlpha,
          transparentColor: colorType === 'indexed' || colorType === 'gray-alpha' || colorType === 'rgba' ? undefined : transparentColor,
          iccProfile: undefined,
          srgbIntent: undefined,
          gamma: undefined,
          chromaticities: undefined,
          warnings: [],
        };
        const to8 = (value: number): number => (bitDepth === 16 ? value >> 8 : (value * 255) / (2 ** bitDepth - 1));
        const expected: Array<number> = [];
        for (let pixel = 0; pixel < width * height; pixel++) {
          const own = samples.slice(pixel * channels, (pixel + 1) * channels);
          if (colorType === 'indexed') {
            const [index = 0] = own;
            // An entry the palette does not fully hold leaves its missing bytes zero; a tRNS table shorter than the palette leaves the rest opaque.
            const entry = [0, 1, 2].map(offset => palette?.[index * 3 + offset] ?? 0);
            expected.push(...entry, paletteAlpha?.[index] ?? 255);
          } else if (channels <= 2) {
            const [gray = 0, alpha] = own;
            const keyed = transparentColor !== undefined && gray === transparentColor[0];
            expected.push(to8(gray), to8(gray), to8(gray), alpha === undefined ? (keyed ? 0 : 255) : to8(alpha));
          } else {
            const [red = 0, green = 0, blue = 0, alpha] = own;
            const keyed = transparentColor !== undefined && red === transparentColor[0] && green === transparentColor[1] && blue === transparentColor[2];
            expected.push(to8(red), to8(green), to8(blue), alpha === undefined ? (keyed ? 0 : 255) : to8(alpha));
          }
        }
        expect([...pngToRgba8(png)]).toStrictEqual(expected);
      }),
      { numRuns: 1500 },
    );
  });

  it('agrees with the bit-at-a-time CRC for any bytes, continuing from any CRC', async () => {
    await fc.assert(
      fc.property(fc.uint8Array({ maxLength: 40 }), fc.integer({ min: 0, max: 0xff_ff_ff_ff }), (bytes, crc) => {
        expect(crc32(bytes, crc)).toBe(crcByBit(bytes, crc));
      }),
    );
  });

  it('continues a CRC-32 across a split', async () => {
    await fc.assert(
      fc.property(fc.uint8Array({ maxLength: 64 }), fc.uint8Array({ maxLength: 64 }), (first, second) => {
        expect(crc32(Uint8Array.from([...first, ...second]))).toBe(crc32(second, crc32(first)));
      }),
    );
  });
});
