import { execFile } from 'node:child_process';
import { mkdtempDisposable, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

import { describe, expect, it } from 'vitest';

import { magick, runChecked } from '../../../../scripts/readerOracle.ts';
import { ParseError } from '../error/parseError.ts';
import { ResourceLimitError } from '../error/resourceLimitError.ts';
import { UnsupportedFeatureError } from '../error/unsupportedFeatureError.ts';

import { decodeJpeg } from './decodeJpeg.ts';

const rgb = (width = 32, height = 32): Uint8Array => {
  const bytes = new Uint8Array(width * height * 3);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const offset = (y * width + x) * 3;
      bytes[offset] = (x * 7 + y * 3) % 256;
      bytes[offset + 1] = (x * 2 + y * 6) % 256;
      bytes[offset + 2] = (x * 3 + y * 4) % 256;
    }
  }
  return bytes;
};

// Four 16 × 16 quadrants of blue, yellow, red and cyan put Cb and Cr near both ends of their range, where an error of 0.02 in a conversion coefficient moves a sample by more than 2.
const saturated = (): Uint8Array => {
  const colours = [
    [0, 0, 255],
    [255, 255, 0],
    [255, 0, 0],
    [0, 255, 255],
  ];
  return Uint8Array.from(Array.from({ length: 32 * 32 }, (_, index) => colours[Math.floor(index / 512) * 2 + Math.floor((index % 32) / 16)] ?? []).flat());
};

const decoded = (bytes: Uint8Array): Uint8Array => {
  const result = decodeJpeg(bytes);
  const output = new Uint8Array(result.width * result.height * result.components);
  let offset = 0;
  for (const row of result.rows()) {
    output.set(row, offset);
    offset += row.length;
  }
  expect(offset).toBe(output.length);
  return output;
};

const maximumDifference = (actual: Uint8Array, reference: Uint8Array): number => {
  let maximum = 0;
  for (let index = 0; index < actual.length; index++) {
    maximum = Math.max(maximum, Math.abs((actual[index] ?? 0) - (reference[index] ?? 0)));
  }
  return maximum;
};

const markerOffset = (bytes: Uint8Array, marker: number): number => {
  for (let index = 0; index < bytes.length - 1; index++) {
    if (bytes[index] === 0xff && bytes[index + 1] === marker) {
      return index;
    }
  }
  throw new Error(`marker ${String(marker)} is missing`);
};

const withAdobe = (jpeg: Uint8Array, transform: number): Uint8Array =>
  Uint8Array.from([0xff, 0xd8, 0xff, 0xee, 0, 14, 65, 100, 111, 98, 101, 0, 100, 0, 0, 0, 0, transform, ...jpeg.subarray(2)]);

const gray = (): Uint8Array => Uint8Array.from(Array.from({ length: 32 * 32 }, (_, index) => (index * 31) % 256));

const fullyDecode = (jpeg: Uint8Array): void => {
  const rows = decodeJpeg(jpeg).rows();
  while (rows.next().done !== true) {
    // Decoding each row is the check: a malformed row throws, and the rows themselves are not kept.
  }
};

const rowsWith = (jpeg: Uint8Array, colorTransform: 0 | 1): Uint8Array => {
  const image = decodeJpeg(jpeg, { colorTransform });
  const output = new Uint8Array(image.width * image.height * image.components);
  let offset = 0;
  for (const row of image.rows()) {
    output.set(row, offset);
    offset += row.length;
  }
  return output;
};

// ITU-T T.81 (1992), B.1.1.4: a marker, then a two-byte length that counts itself, then the parameters.
const jpegSegment = (marker: number, payload: ReadonlyArray<number>): Array<number> => [
  255,
  marker,
  Math.floor((payload.length + 2) / 256),
  (payload.length + 2) % 256,
  ...payload,
];

const clamped = (value: number): number => Math.max(0, Math.min(255, Math.round(value)));

// ITU-T T.871 (2011), 7: R = Y + 1.402 (Cr − 128), G = Y − 0.344136 (Cb − 128) − 0.714136 (Cr − 128), B = Y + 1.772 (Cb − 128).
const ycbcrToRgb = (samples: Uint8Array): Uint8Array =>
  Uint8Array.from({ length: samples.length }, (_, index) => {
    const pixel = index - (index % 3);
    const [y = 0, cb = 128, cr = 128] = samples.subarray(pixel, pixel + 3);
    return clamped([y + 1.402 * (cr - 128), y - 0.344136 * (cb - 128) - 0.714136 * (cr - 128), y + 1.772 * (cb - 128)][index % 3] ?? 0);
  });

const parseReason = (run: () => void): string | undefined => {
  try {
    run();
  } catch (error: unknown) {
    if (error instanceof ParseError) {
      return error.reason;
    }
    throw error;
  }
  throw new Error('JPEG was accepted');
};

const unsupportedReason = (run: () => void): string | undefined => {
  try {
    run();
  } catch (error: unknown) {
    if (error instanceof UnsupportedFeatureError) {
      return error.reason;
    }
    throw error;
  }
  throw new Error('JPEG was accepted');
};

const djpeg = async (jpeg: Uint8Array): Promise<Uint8Array> => {
  const { stdout, stderr } = await runChecked('djpeg', ['-pnm'], jpeg);
  expect(stderr).toBe('');
  const header = new TextEncoder().encode('P5\n8 8\n255\n');
  expect(stdout.subarray(0, header.length)).toStrictEqual(header);
  expect(stdout).toHaveLength(header.length + 64);
  return stdout.subarray(header.length);
};

interface Raster {
  readonly width: number;
  readonly height: number;
  readonly channels: number;
  readonly samples: Uint8Array;
}

// Netpbm P5 and P6 headers: the magic number, width, height and maximum value, separated by whitespace, then one byte per sample.
const pnm = (bytes: Uint8Array): Raster => {
  const match = /^P([56])\s+(\d+)\s+(\d+)\s+255\s/u.exec(new TextDecoder('latin1').decode(bytes.subarray(0, 32)));
  if (match === null) {
    throw new Error('djpeg did not write an 8-bit PGM or PPM');
  }
  const [header = '', kind, width, height] = match;
  return { width: Number(width), height: Number(height), channels: kind === '5' ? 1 : 3, samples: bytes.subarray(header.length) };
};

// djpeg -nosmooth upsamples by replication, as decodeJpeg does.
const djpegRaster = async (jpeg: Uint8Array): Promise<Raster> => {
  const { stdout, stderr } = await runChecked('djpeg', ['-nosmooth', '-pnm'], jpeg);
  expect(stderr).toBe('');
  return pnm(stdout);
};

const netpbm = (width: number, height: number, samples: Uint8Array): Uint8Array =>
  Uint8Array.from([...new TextEncoder().encode(`P${samples.length === width * height ? '5' : '6'}\n${String(width)} ${String(height)}\n255\n`), ...samples]);

const cjpeg = async (args: ReadonlyArray<string>, input: Uint8Array): Promise<Uint8Array> => {
  const { stdout, stderr } = await runChecked('cjpeg', [...args, '-quality', '90'], input);
  expect(stderr).toBe('');
  return stdout;
};

// jpegtran with plain options, which writes a sequential file unless `-progressive` is among them.
const jpegtran = async (args: ReadonlyArray<string>, input: Uint8Array): Promise<Uint8Array> => {
  const { stdout, stderr } = await runChecked('jpegtran', args, input);
  expect(stderr).toBe('');
  return stdout;
};

interface Segment {
  readonly marker: number;
  readonly payload: Uint8Array;
}

// The marker segments of a file up to EOI, with the entropy-coded data after each SOS skipped. ITU-T T.81 (1992), B.1.1.4 and B.1.1.5: the data runs to the next marker that is not a stuffed 0xFF00 or an RSTm.
const segments = (jpeg: Uint8Array): Array<Segment> => {
  const found: Array<Segment> = [];
  let offset = 2;
  while (offset + 4 <= jpeg.length && jpeg[offset + 1] !== 0xd9) {
    const marker = jpeg[offset + 1] ?? 0;
    const length = (jpeg[offset + 2] ?? 0) * 256 + (jpeg[offset + 3] ?? 0);
    found.push({ marker, payload: jpeg.subarray(offset + 4, offset + 2 + length) });
    offset += 2 + length;
    while (
      marker === 0xda &&
      offset + 1 < jpeg.length &&
      !(jpeg[offset] === 0xff && jpeg[offset + 1] !== 0 && !((jpeg[offset + 1] ?? 0) >= 0xd0 && (jpeg[offset + 1] ?? 0) <= 0xd7))
    ) {
      offset++;
    }
  }
  return found;
};

// The marker of the frame header: SOF0 and SOF1 are sequential, SOF2 progressive, ITU-T T.81 (1992), Table B.1.
const frameMarker = (jpeg: Uint8Array): number | undefined => segments(jpeg).find(({ marker }) => marker >= 0xc0 && marker <= 0xc3)?.marker;

// Ns, then Csj and Tdj, Taj for each component, then Ss, Se and Ah, Al, ITU-T T.81 (1992), B.2.3.
const scanHeaders = (jpeg: Uint8Array): Array<{ components: number; start: number; end: number; high: number; low: number }> =>
  segments(jpeg)
    .filter(({ marker }) => marker === 0xda)
    .map(({ payload }) => {
      const components = payload[0] ?? 0;
      const approximation = payload[3 + components * 2] ?? 0;
      return {
        components,
        start: payload[1 + components * 2] ?? 0,
        end: payload[2 + components * 2] ?? 0,
        high: Math.floor(approximation / 16),
        low: approximation % 16,
      };
    });

// The sampling factor bytes of a baseline frame header, ITU-T T.81 (1992), B.2.2.
const samplingFactors = (jpeg: Uint8Array): Array<string> => {
  const frame = markerOffset(jpeg, 0xc0);
  return Array.from({ length: jpeg[frame + 9] ?? 0 }, (_, index) => {
    const factors = jpeg[frame + 11 + index * 3] ?? 0;
    return `${String(Math.floor(factors / 16))}x${String(factors % 16)}`;
  });
};

// Rewrites the transform flag of the APP14 segment in place.
const withTransform = (jpeg: Uint8Array, transform: number): Uint8Array => {
  const bytes = Uint8Array.from(jpeg);
  bytes[markerOffset(bytes, 0xee) + 15] = transform;
  return bytes;
};

const withoutAdobe = (jpeg: Uint8Array): Uint8Array => {
  const offset = markerOffset(jpeg, 0xee);
  return Uint8Array.from([...jpeg.subarray(0, offset), ...jpeg.subarray(offset + 2 + (jpeg[offset + 2] ?? 0) * 256 + (jpeg[offset + 3] ?? 0))]);
};

// ImageMagick reads every CMYK JPEG as the complement of its stored samples, so 255 minus its output is the samples as stored.
const magickStoredCmyk = async (jpeg: Uint8Array): Promise<Uint8Array> =>
  (await magick(['-define', 'jpeg:fancy-upsampling=off', 'jpeg:-', '-depth', '8', 'cmyk:-'], jpeg)).map(value => 255 - value);

const cmykJpeg = async (sampling: string): Promise<Uint8Array> =>
  magick(['-size', '37x21', '-depth', '8', 'rgb:-', '-colorspace', 'CMYK', '-sampling-factor', sampling, '-quality', '90', 'jpeg:-'], rgb(37, 21));

// libjpeg-turbo's djpeg writes four-component output as RGB with R = C × K / 255, and likewise for G and B (cmyk.h), which is the complement of full ink when C and K are stored inverted.
const djpegRgbFromStored = (cmyk: Uint8Array): Uint8Array =>
  Uint8Array.from({ length: (cmyk.length / 4) * 3 }, (_, index) => {
    const pixel = Math.floor(index / 3) * 4;
    return Math.round(((cmyk[pixel + (index % 3)] ?? 0) * (cmyk[pixel + 3] ?? 0)) / 255);
  });

const zrlJpeg = (nonzeroAc = 47, finalSymbol = 0xf0): Uint8Array => {
  const bits = `0${'001'.repeat(nonzeroAc)}01${finalSymbol === 0xf1 ? '1' : ''}`;
  const padded = bits.padEnd(Math.ceil(bits.length / 8) * 8, '1');
  // ITU-T T.81 (1992), F.1.2.3: a 0xFF byte of entropy-coded data is followed by a stuffed 0x00.
  const entropy = Array.from({ length: padded.length / 8 }, (_, index) => Number.parseInt(padded.slice(index * 8, index * 8 + 8), 2)).flatMap(value =>
    value === 0xff ? [0xff, 0] : [value],
  );
  return Uint8Array.from([
    255,
    0xd8,
    ...jpegSegment(0xdb, [0, ...Array.from({ length: 64 }, () => 1)]),
    ...jpegSegment(0xc4, [0, 1, ...Array.from({ length: 15 }, () => 0), 0]),
    ...jpegSegment(0xc4, [0x10, 0, 2, ...Array.from({ length: 14 }, () => 0), 1, finalSymbol]),
    ...jpegSegment(0xc0, [8, 0, 8, 0, 8, 1, 1, 0x11, 0]),
    ...jpegSegment(0xda, [1, 1, 0, 0, 63, 0]),
    ...entropy,
    255,
    0xd9,
  ]);
};

describe('jpeg decoding against ImageMagick libjpeg', () => {
  it('accepts a final ZRL that ends at coefficient 64 and matches djpeg', async () => {
    const jpeg = zrlJpeg();
    expect(maximumDifference(decoded(jpeg), await djpeg(jpeg))).toBeLessThanOrEqual(1);
  });

  it('accepts a final nonzero AC coefficient at position 63 and matches djpeg', async () => {
    // 47 coefficients, then a run of 15 zeros puts the last coefficient at position 63, the last one a block has.
    const jpeg = zrlJpeg(47, 0xf1);
    expect(maximumDifference(decoded(jpeg), await djpeg(jpeg))).toBeLessThanOrEqual(1);
  });

  it('rejects a nonzero AC coefficient beyond position 63', () => {
    expect(() => decoded(zrlJpeg(48, 0xf1))).toThrow(ParseError);
  });

  it('crops partial 2 × 2 MCUs at the right and bottom edges as libjpeg does', async () => {
    const jpeg = await magick(['-size', '33x17', '-depth', '8', 'rgb:-', '-sampling-factor', '2x2,1x1,1x1', '-quality', '90', 'jpeg:-'], rgb(33, 17));
    const reference = await magick(['-define', 'jpeg:fancy-upsampling=off', 'jpeg:-', '-depth', '8', 'rgb:-'], jpeg);
    const actual = decoded(jpeg);
    expect(actual).toHaveLength(33 * 17 * 3);
    expect(reference).toHaveLength(33 * 17 * 3);
    expect(maximumDifference(actual, reference)).toBeLessThanOrEqual(2);
  });

  it.each(['1x1,1x1,1x1', '2x1,1x1,1x1', '2x2,1x1,1x1'])('decodes generated RGB JPEG with sampling %s', async sampling => {
    const jpeg = await magick(['-size', '32x32', '-depth', '8', 'rgb:-', '-sampling-factor', sampling, '-quality', '90', 'jpeg:-'], rgb());
    const reference = await magick(['-define', 'jpeg:fancy-upsampling=off', 'jpeg:-', '-depth', '8', 'rgb:-'], jpeg);
    const actual = decoded(jpeg);
    expect(actual).toHaveLength(reference.length);
    expect(maximumDifference(actual, reference)).toBeLessThanOrEqual(2);
  });

  it('decodes generated grayscale and 8-bit SOF1 images', async () => {
    const monochrome = await magick(['-size', '32x32', '-depth', '8', 'gray:-', '-quality', '90', 'jpeg:-'], gray());
    const grayReference = await magick(['jpeg:-', '-depth', '8', 'gray:-'], monochrome);
    expect(maximumDifference(decoded(monochrome), grayReference)).toBeLessThanOrEqual(1);
    const jpeg = await magick(['-size', '32x32', '-depth', '8', 'rgb:-', '-sampling-factor', '1x1,1x1,1x1', '-quality', '90', 'jpeg:-'], rgb());
    const extended = Uint8Array.from(jpeg);
    extended[markerOffset(extended, 0xc0) + 1] = 0xc1;
    expect(decoded(extended)).toStrictEqual(decoded(jpeg));
  });

  it('decodes restart intervals and reads Adobe APP14 colour transform', async () => {
    const jpeg = await magick(
      ['-size', '32x32', '-depth', '8', 'rgb:-', '-sampling-factor', '1x1,1x1,1x1', '-define', 'jpeg:restart-interval=4', '-quality', '90', 'jpeg:-'],
      rgb(),
    );
    expect(markerOffset(jpeg, 0xdd)).toBeGreaterThan(0);
    const reference = await magick(['-define', 'jpeg:fancy-upsampling=off', 'jpeg:-', '-depth', '8', 'rgb:-'], jpeg);
    expect(maximumDifference(decoded(jpeg), reference)).toBeLessThanOrEqual(2);
    const adobe = withAdobe(jpeg, 1);
    expect(decodeJpeg(adobe).adobeColorTransform).toBe(1);
    expect(decoded(adobe)).toStrictEqual(decoded(jpeg));
  });

  it('uses PDF ColorTransform only when APP14 is absent', async () => {
    const jpeg = await magick(['-size', '32x32', '-depth', '8', 'rgb:-', '-quality', '90', 'jpeg:-'], rgb());
    // With colorTransform 0 the samples stay YCbCr, and converting them reproduces the default output.
    expect(maximumDifference(ycbcrToRgb(rowsWith(jpeg, 0)), decoded(jpeg))).toBeLessThanOrEqual(1);
    expect(maximumDifference(rowsWith(jpeg, 0), decoded(jpeg))).toBeGreaterThan(2);
    expect(rowsWith(withAdobe(jpeg, 1), 0)).toStrictEqual(decoded(jpeg));
    const vivid = await magick(['-size', '32x32', '-depth', '8', 'rgb:-', '-quality', '90', 'jpeg:-'], saturated());
    expect(maximumDifference(ycbcrToRgb(rowsWith(vivid, 0)), decoded(vivid))).toBeLessThanOrEqual(1);
  });

  it('refuses an Adobe YCCK marker on three components with a typed reason', async () => {
    const jpeg = await magick(['-size', '32x32', '-depth', '8', 'rgb:-', '-quality', '90', 'jpeg:-'], rgb());
    expect(unsupportedReason(() => decodeJpeg(withAdobe(jpeg, 2)))).toBe('jpeg-color-transform');
  });

  it('reports every truncation of a generated JPEG as truncated and invalid marker lengths by reason', async () => {
    const jpeg = await magick(['-size', '32x32', '-depth', '8', 'rgb:-', '-quality', '90', 'jpeg:-'], rgb());
    for (let length = 0; length < jpeg.length; length++) {
      expect(
        parseReason(() => {
          fullyDecode(jpeg.subarray(0, length));
        }),
      ).toBe('image-truncated');
    }
    const quantization = markerOffset(jpeg, 0xdb);
    for (const [length, reason] of [
      [0, 'image-invalid'],
      [1, 'image-invalid'],
      [65_535, 'image-truncated'],
    ] as const) {
      const malformed = Uint8Array.from(jpeg);
      malformed[quantization + 2] = Math.floor(length / 256);
      malformed[quantization + 3] = length % 256;
      expect(
        parseReason(() => {
          fullyDecode(malformed);
        }),
      ).toBe(reason);
    }
  });

  it('returns the ICC profile ImageMagick embeds and decodes its progressive output as its sequential transcode', async () => {
    const profilePath = path.resolve(import.meta.dirname, '../../../../tests/fixtures/icc/sRGB-v4.icc');
    const jpeg = await magick(['-size', '32x32', '-depth', '8', 'rgb:-', '-profile', profilePath, '-quality', '90', 'jpeg:-'], rgb());
    expect(decodeJpeg(jpeg).iccProfile).toStrictEqual(new Uint8Array(await readFile(profilePath)));
    const progressive = await magick(['-size', '32x32', '-depth', '8', 'rgb:-', '-interlace', 'JPEG', '-quality', '90', 'jpeg:-'], rgb());
    const sequential = await jpegtran([], progressive);
    expect(frameMarker(progressive)).toBe(0xc2);
    expect([0xc0, 0xc1]).toContain(frameMarker(sequential));
    expect([decodeJpeg(progressive).progressive, decodeJpeg(sequential).progressive]).toStrictEqual([true, false]);
    const actual = decoded(progressive);
    expect(actual).toStrictEqual(decoded(sequential));
    expect(maximumDifference(actual, (await djpegRaster(progressive)).samples)).toBeLessThanOrEqual(2);
  });
});

// jpegtran rewrites a baseline file with the scans a script lists; a script of whole components with no spectral selection keeps the frame sequential. It drops the input's restart markers unless `options` asks for them again.
const rescanned = async (jpeg: Uint8Array, script: string, options: ReadonlyArray<string> = []): Promise<Uint8Array> => {
  await using directory = await mkdtempDisposable(path.join(tmpdir(), 'pdfwright-jpeg-scans-'));
  const scripts = path.join(directory.path, 'scans.txt');
  await writeFile(scripts, script);
  const { stdout, stderr } = await runChecked('jpegtran', [...options, '-scans', scripts], jpeg);
  expect(stderr).toBe('');
  return stdout;
};

// The marker codes of a file's SOF, DHT and SOS segments and RSTm markers in order.
const structure = (jpeg: Uint8Array): Array<number> =>
  [...jpeg.entries()].flatMap(([index, value]) =>
    jpeg[index - 1] === 0xff && (value === 0xc0 || value === 0xc4 || value === 0xda || (value >= 0xd0 && value <= 0xd7)) ? [value] : [],
  );

describe('jpeg sequential frames in several scans against libjpeg-turbo', () => {
  it.each([
    {
      name: 'Y, then Cb and Cr interleaved, of a 4:2:0 RGB image',
      sample: ['-sample', '2x2,1x1,1x1'],
      options: [],
      script: '0;\n1 2;\n',
      scans: 2,
      restarts: 0,
    },
    // Y codes 5 × 3 blocks and Cb and Cr 3 × 3 each, so a restart after every block gives 14 + 8 + 8 markers.
    {
      name: 'each component of a 4:2:2 RGB image with a restart after every block',
      sample: ['-sample', '2x1,1x1,1x1'],
      options: ['-restart', '1B'],
      script: '2;\n0;\n1;\n',
      scans: 3,
      restarts: 30,
    },
  ])('decodes $name as djpeg does and as the same blocks in one scan', async ({ sample, options, script, scans, restarts }) => {
    const single = await cjpeg(sample, netpbm(37, 21, rgb(37, 21)));
    const jpeg = await rescanned(single, script, options);
    expect(structure(jpeg).filter(marker => marker >= 0xd0 && marker <= 0xd7)).toHaveLength(restarts);
    // jpegtran writes each scan's Huffman tables before its SOS marker, so the scans also use tables defined between them.
    expect(structure(jpeg).filter(marker => marker === 0xda)).toHaveLength(scans);
    expect(structure(jpeg).slice(0, 2)).toStrictEqual([0xc0, 0xc4]);
    const image = decodeJpeg(jpeg);
    expect({ scans: image.scans, streamed: image.coefficientBytes === 0 }).toStrictEqual({ scans, streamed: false });
    const actual = decoded(jpeg);
    expect(actual).toStrictEqual(decoded(single));
    const reference = await djpegRaster(jpeg);
    expect(maximumDifference(actual, reference.samples)).toBeLessThanOrEqual(2);
  });

  it('decodes an Adobe YCCK image coded one component per scan to the samples of the same blocks in one scan', async () => {
    const single = await cmykJpeg('2x2,1x1,1x1,2x2');
    const jpeg = await rescanned(single, '3;\n0;\n1 2;\n');
    expect(decodeJpeg(jpeg).scans).toBe(3);
    expect(decoded(jpeg)).toStrictEqual(decoded(single));
    expect(maximumDifference(decoded(jpeg), await magickStoredCmyk(jpeg))).toBeLessThanOrEqual(2);
  });
});

describe('jpeg sampling factors and four components against libjpeg-turbo', () => {
  // libjpeg-turbo refuses a component whose factor does not divide the largest one ("Fractional sampling not implemented yet"), so every case here is an integral ratio.
  it.each(['4x1,1x1,1x1', '1x4,1x1,1x1', '3x1,1x1,1x1', '3x2,1x1,1x1', '4x2,1x1,1x1', '1x1,2x2,1x1', '2x2,1x1,2x1'])(
    'decodes a 37 × 21 RGB JPEG that cjpeg samples %s as djpeg does',
    async sampling => {
      const jpeg = await cjpeg(['-sample', sampling], netpbm(37, 21, rgb(37, 21)));
      expect(samplingFactors(jpeg).join(',')).toBe(sampling);
      const reference = await djpegRaster(jpeg);
      expect({ width: reference.width, height: reference.height, channels: reference.channels }).toStrictEqual({ width: 37, height: 21, channels: 3 });
      const actual = decoded(jpeg);
      expect(actual).toHaveLength(reference.samples.length);
      expect(maximumDifference(actual, reference.samples)).toBeLessThanOrEqual(2);
    },
  );

  it.each(['2x2', '3x3', '1x4'])('decodes a 37 × 21 grey JPEG that cjpeg samples %s as djpeg does', async sampling => {
    const jpeg = await cjpeg(['-grayscale', '-sample', sampling], netpbm(37, 21, rgb(37, 21)));
    expect(samplingFactors(jpeg)).toStrictEqual([sampling]);
    const reference = await djpegRaster(jpeg);
    expect(reference.channels).toBe(1);
    const actual = decoded(jpeg);
    expect(actual).toHaveLength(37 * 21);
    expect(maximumDifference(actual, reference.samples)).toBeLessThanOrEqual(1);
  });

  it.each(['1x1,1x1,1x1,1x1', '2x2,1x1,1x1,2x2', '4x1,1x1,1x1,4x1', '1x4,1x1,1x1,1x4'])(
    'decodes an Adobe YCCK JPEG that ImageMagick samples %s to the CMYK samples libjpeg stores',
    async sampling => {
      const jpeg = await cmykJpeg(sampling);
      expect(samplingFactors(jpeg).join(',')).toBe(sampling);
      const image = decodeJpeg(jpeg);
      expect({
        components: image.components,
        colorSpace: image.colorSpace,
        adobeColorTransform: image.adobeColorTransform,
        invertedCmyk: image.invertedCmyk,
      }).toStrictEqual({
        components: 4,
        colorSpace: 'cmyk',
        adobeColorTransform: 2,
        invertedCmyk: true,
      });
      const actual = decoded(jpeg);
      const stored = await magickStoredCmyk(jpeg);
      expect(actual).toHaveLength(37 * 21 * 4);
      expect(stored).toHaveLength(37 * 21 * 4);
      expect(maximumDifference(actual, stored)).toBeLessThanOrEqual(2);
      // djpeg's RGB is C × K / 255 of the stored samples; the same samples inverted give a different image.
      const reference = await djpegRaster(jpeg);
      expect(maximumDifference(djpegRgbFromStored(actual), reference.samples)).toBeLessThanOrEqual(3);
      expect(maximumDifference(djpegRgbFromStored(actual.map(value => 255 - value)), reference.samples)).toBeGreaterThan(100);
    },
  );

  it('decodes four components without a colour transform under an Adobe transform of 0 and without an Adobe marker', async () => {
    const ycck = await cmykJpeg('2x2,1x1,1x1,2x2');
    const cmyk = withTransform(ycck, 0);
    const actual = decoded(cmyk);
    expect(maximumDifference(actual, await magickStoredCmyk(cmyk))).toBeLessThanOrEqual(2);
    expect(maximumDifference(djpegRgbFromStored(actual), (await djpegRaster(cmyk)).samples)).toBeLessThanOrEqual(3);
    expect(decodeJpeg(cmyk).invertedCmyk).toBe(true);
    // libjpeg reads a four-component frame without APP14 as CMYK; PDF's ColorTransform default for four components is 0 as well.
    const bare = withoutAdobe(ycck);
    expect({ adobeColorTransform: decodeJpeg(bare).adobeColorTransform, invertedCmyk: decodeJpeg(bare).invertedCmyk }).toStrictEqual({
      adobeColorTransform: undefined,
      invertedCmyk: false,
    });
    expect(decoded(bare)).toStrictEqual(actual);
    expect(maximumDifference(decoded(bare), await magickStoredCmyk(bare))).toBeLessThanOrEqual(2);
    expect(rowsWith(bare, 1)).toStrictEqual(decoded(ycck));
  });
});

const picture = netpbm(37, 21, rgb(37, 21));
const SUBSAMPLED = ['-sample', '2x2,1x1,1x1'];

// ITU-T T.81 (1992), G.1.1.1.1: each component's first DC scan precedes its AC scans, and each AC scan codes one band of one component.
const SPECTRAL_SELECTION = `0 1 2: 0-0, 0, 0;
0: 6-63, 0, 0;
0: 1-5, 0, 0;
2: 33-63, 0, 0;
2: 1-32, 0, 0;
1: 1-63, 0, 0;
`;

// Al falls from 3 to 0 for the DC of all three components in an interleaved scan and for the AC of each component, whose first scans split the band of component 0.
const SUCCESSIVE_APPROXIMATION = `0 1 2: 0-0, 0, 3;
0: 1-5, 0, 3;
2: 1-63, 0, 3;
1: 1-63, 0, 3;
0: 6-63, 0, 3;
0 1 2: 0-0, 3, 2;
0: 1-63, 3, 2;
1: 1-63, 3, 2;
2: 1-63, 3, 2;
0 1 2: 0-0, 2, 1;
0: 1-63, 2, 1;
1: 1-63, 2, 1;
2: 1-63, 2, 1;
0 1 2: 0-0, 1, 0;
0: 1-63, 1, 0;
1: 1-63, 1, 0;
2: 1-63, 1, 0;
`;

// Each component's DC first scan codes its own blocks, and the refinements then interleave the three components, whose MCUs cover more blocks than the single-component scans.
const SINGLE_DC_THEN_INTERLEAVED_REFINEMENTS = `0: 0-0, 0, 2;
1: 0-0, 0, 2;
2: 0-0, 0, 2;
0 1 2: 0-0, 2, 1;
0 1 2: 0-0, 1, 0;
0: 1-63, 0, 0;
1: 1-63, 0, 0;
2: 1-63, 0, 0;
`;

const GRAY_SUCCESSIVE_APPROXIMATION = `0: 0-0, 0, 1;
0: 1-9, 0, 2;
0: 10-63, 0, 2;
0: 1-63, 2, 1;
0: 0-0, 1, 0;
0: 1-63, 1, 0;
`;

describe('jpeg progressive frames against libjpeg-turbo', () => {
  it.each([
    { name: 'a grey file cjpeg writes progressive', channels: 1, restarts: false, make: async () => cjpeg(['-grayscale', '-progressive'], picture) },
    { name: 'a 4:2:0 RGB file cjpeg writes progressive', channels: 3, restarts: false, make: async () => cjpeg(['-progressive', ...SUBSAMPLED], picture) },
    { name: 'a 4:4:4 RGB file cjpeg writes progressive', channels: 3, restarts: false, make: async () => cjpeg(['-progressive', '-sample', '1x1'], picture) },
    {
      name: 'a 4:2:0 RGB file jpegtran makes progressive',
      channels: 3,
      restarts: false,
      make: async () => jpegtran(['-progressive'], await cjpeg(SUBSAMPLED, picture)),
    },
    {
      name: 'a 4:2:0 RGB file jpegtran makes progressive with a restart after every MCU',
      channels: 3,
      restarts: true,
      make: async () => jpegtran(['-progressive', '-restart', '1B'], await cjpeg(SUBSAMPLED, picture)),
    },
    {
      name: 'a 4:2:2 RGB file jpegtran makes progressive with a restart after every MCU row',
      channels: 3,
      restarts: true,
      make: async () => jpegtran(['-progressive', '-restart', '1'], await cjpeg(['-sample', '2x1,1x1,1x1'], picture)),
    },
    {
      name: 'a grey file jpegtran makes progressive with a restart every two MCU rows',
      channels: 1,
      restarts: true,
      make: async () => jpegtran(['-progressive', '-restart', '2'], await cjpeg(['-grayscale'], picture)),
    },
    {
      name: 'a 4:2:0 RGB file in spectral selection scans only, in bands out of zigzag order',
      channels: 3,
      restarts: false,
      scans: 6,
      make: async () => rescanned(await cjpeg(SUBSAMPLED, picture), SPECTRAL_SELECTION),
    },
    {
      name: 'a 4:2:2 RGB file refined from Al 3 down to 0',
      channels: 3,
      restarts: false,
      scans: 17,
      make: async () => rescanned(await cjpeg(['-sample', '2x1,1x1,1x1'], picture), SUCCESSIVE_APPROXIMATION),
    },
    {
      name: 'a 4:2:0 RGB file with one DC scan per component and interleaved DC refinements',
      channels: 3,
      restarts: false,
      scans: 8,
      make: async () => rescanned(await cjpeg(SUBSAMPLED, picture), SINGLE_DC_THEN_INTERLEAVED_REFINEMENTS),
    },
    {
      name: 'a 4:2:0 RGB file with one DC scan per component and interleaved DC refinements and a restart after every MCU',
      channels: 3,
      restarts: true,
      scans: 8,
      make: async () => rescanned(await cjpeg(SUBSAMPLED, picture), SINGLE_DC_THEN_INTERLEAVED_REFINEMENTS, ['-restart', '1B']),
    },
    {
      name: 'a grey file refined from Al 2 down to 0 over split bands',
      channels: 1,
      restarts: false,
      scans: 6,
      make: async () => rescanned(await cjpeg(['-grayscale'], picture), GRAY_SUCCESSIVE_APPROXIMATION),
    },
  ])('decodes $name as djpeg and the same coefficients in a sequential file do', async ({ channels, restarts, scans, make }) => {
    const jpeg = await make();
    expect(frameMarker(jpeg)).toBe(0xc2);
    const headers = scanHeaders(jpeg);
    expect(headers.length).toBeGreaterThan(1);
    expect(headers).toHaveLength(scans ?? headers.length);
    // The progression is complete: every coefficient of every component ends at Al 0.
    expect(headers.at(-1)?.low).toBe(0);
    expect(structure(jpeg).some(marker => marker >= 0xd0 && marker <= 0xd7)).toBe(restarts);
    expect(segments(jpeg).some(({ marker }) => marker === 0xdd)).toBe(restarts);
    const image = decodeJpeg(jpeg);
    expect({ progressive: image.progressive, scans: image.scans, components: image.components }).toStrictEqual({
      progressive: true,
      scans: headers.length,
      components: channels,
    });
    const sequential = await jpegtran([], jpeg);
    expect([0xc0, 0xc1]).toContain(frameMarker(sequential));
    expect(decodeJpeg(sequential).progressive).toBe(false);
    const actual = decoded(jpeg);
    expect(actual).toHaveLength(37 * 21 * channels);
    expect(actual).toStrictEqual(decoded(sequential));
    const reference = await djpegRaster(jpeg);
    expect({ width: reference.width, height: reference.height, channels: reference.channels }).toStrictEqual({ width: 37, height: 21, channels });
    expect(maximumDifference(actual, reference.samples)).toBeLessThanOrEqual(channels === 1 ? 1 : 2);
  });

  it.each([
    { name: 'an Adobe YCCK', transform: 2, make: async () => cmykJpeg('2x2,1x1,1x1,2x2') },
    { name: 'an Adobe CMYK', transform: 0, make: async () => withTransform(await cmykJpeg('2x2,1x1,1x1,2x2'), 0) },
  ])('decodes $name file jpegtran makes progressive as its sequential transcode and as libjpeg does', async ({ transform, make }) => {
    const jpeg = await jpegtran(['-progressive'], await make());
    expect(frameMarker(jpeg)).toBe(0xc2);
    const image = decodeJpeg(jpeg);
    expect({
      progressive: image.progressive,
      components: image.components,
      colorSpace: image.colorSpace,
      adobeColorTransform: image.adobeColorTransform,
      invertedCmyk: image.invertedCmyk,
    }).toStrictEqual({ progressive: true, components: 4, colorSpace: 'cmyk', adobeColorTransform: transform, invertedCmyk: true });
    // ITU-T T.81 (1992), G.1.1.1.1: a DC refinement may interleave up to four components.
    expect(scanHeaders(jpeg).some(({ components, start, end, high }) => components === 4 && start === 0 && end === 0 && high > 0)).toBe(true);
    const sequential = await jpegtran([], jpeg);
    expect([0xc0, 0xc1]).toContain(frameMarker(sequential));
    const actual = decoded(jpeg);
    expect(actual).toHaveLength(37 * 21 * 4);
    expect(actual).toStrictEqual(decoded(sequential));
    const stored = await magickStoredCmyk(jpeg);
    expect(stored).toHaveLength(37 * 21 * 4);
    expect(maximumDifference(actual, stored)).toBeLessThanOrEqual(2);
    expect(maximumDifference(djpegRgbFromStored(actual), (await djpegRaster(jpeg)).samples)).toBeLessThanOrEqual(3);
  });
});

const eighthScaleSamples = async (args: ReadonlyArray<string>, channels: 1 | 3) => {
  const width = 17;
  const height = 33;
  // Alternating adjacent grey levels make the mean of each complete 8 × 8 block a half-integer.
  const grey = Uint8Array.from({ length: width * height }, (_, index) => {
    const x = index % width;
    const y = Math.floor(index / width);
    return 30 + 18 * Math.floor(x / 8) + 12 * Math.floor(y / 8) + ((x + y) % 2);
  });
  const jpeg = await cjpeg(args, netpbm(width, height, channels === 1 ? grey : rgb(width, height)));
  const { stdout, stderr } = await runChecked('djpeg', ['-scale', '1/8', '-nosmooth', '-pnm'], jpeg);
  expect(stderr).toBe('');
  const reference = pnm(stdout);
  expect({ width: reference.width, height: reference.height, channels: reference.channels }).toStrictEqual({ width: 3, height: 5, channels });
  const image = decodeJpeg(jpeg, { scale: 'eighth' });
  const actual = Uint8Array.from([...image.rows()].flatMap(row => [...row]));
  expect({ width: image.width, height: image.height, channels: image.components }).toStrictEqual({ width: 3, height: 5, channels });
  return { actual, reference: reference.samples };
};

describe('jpeg eighth-scale decoding against libjpeg-turbo', () => {
  it.each([
    { name: 'baseline grey', args: [], channels: 1 },
    { name: 'progressive grey with restarts', args: ['-progressive', '-restart', '1B'], channels: 1 },
    { name: 'baseline 4:4:4', args: ['-sample', '1x1'], channels: 3 },
    { name: 'progressive 4:4:4 with restarts', args: ['-sample', '1x1', '-progressive', '-restart', '1B'], channels: 3 },
    { name: '2x1 sampling', args: ['-sample', '2x1'], channels: 3 },
    { name: '1x2 sampling', args: ['-sample', '1x2'], channels: 3 },
  ] as const)('compares the eighth-scale samples of $name', async ({ args, channels }) => {
    const { actual, reference } = await eighthScaleSamples(args, channels);
    expect(actual).toStrictEqual(reference);
  });

  // At 2x2 and 4x2 sampling the reference uses a 2 × 2 inverse transform for chroma that includes AC terms.
  it.each([
    { sampling: '2x2', tolerance: 23 },
    { sampling: '4x2', tolerance: 24 },
  ])('compares the eighth-scale samples of $sampling sampling', async ({ sampling, tolerance }) => {
    const { actual, reference } = await eighthScaleSamples(['-sample', sampling], 3);
    expect(actual).toHaveLength(reference.length);
    expect(maximumDifference(actual, reference)).toBeLessThanOrEqual(tolerance);
  });
});

const execFileAsync = promisify(execFile);

// djpeg's exit status for `jpeg` with `options`, read from a file so that a refusal is a status and not a failed run.
const djpegStatus = async (jpeg: Uint8Array, options: ReadonlyArray<string>): Promise<number> => {
  await using directory = await mkdtempDisposable(path.join(tmpdir(), 'pdfwright-jpeg-status-'));
  const file = path.join(directory.path, 'input.jpg');
  await writeFile(file, jpeg);
  try {
    await execFileAsync('djpeg', [...options, '-pnm', file], { encoding: 'buffer' });
  } catch (error: unknown) {
    if (typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'number') {
      return error.code;
    }
    throw error;
  }
  return 0;
};

// A grey 8 × 8 progression of one DC scan and then, for each AC position in turn, a first scan at Al 7 and its seven refinements: 505 scans, of which the first `count` are written. Every coefficient is 0, the DC table's only code 0 is category 0 and the AC table's only code 0 is EOB0 (symbol 0x00), so that the single byte 0x7f holds each scan's one coded bit.
const longProgression = (count: number): Uint8Array => {
  const scan = (start: number, end: number, high: number, low: number): Array<number> => [...jpegSegment(0xda, [1, 1, 0, start, end, high * 16 + low]), 0x7f];
  const scans = [
    scan(0, 0, 0, 0),
    ...Array.from({ length: 63 }, (_, index) => Array.from({ length: 8 }, (_, step) => scan(index + 1, index + 1, step === 0 ? 0 : 8 - step, 7 - step))).flat(),
  ];
  return Uint8Array.from([
    255,
    0xd8,
    ...jpegSegment(0xdb, [0, ...Array.from({ length: 64 }, () => 8)]),
    ...jpegSegment(0xc4, [0x00, 1, ...Array.from({ length: 15 }, () => 0), 0x00]),
    ...jpegSegment(0xc4, [0x10, 1, ...Array.from({ length: 15 }, () => 0), 0x00]),
    ...jpegSegment(0xc2, [8, 0, 8, 0, 8, 1, 1, 0x11, 0]),
    ...scans.slice(0, count).flat(),
    255,
    0xd9,
  ]);
};

describe('jpeg progressive scan limit against libjpeg-turbo', () => {
  it('accepts 500 scans as djpeg -maxscans 500 does', async () => {
    const jpeg = longProgression(500);
    expect(scanHeaders(jpeg)).toHaveLength(500);
    expect(decodeJpeg(jpeg).scans).toBe(500);
    expect(decoded(jpeg)).toStrictEqual(new Uint8Array(64).fill(128));
    expect(await djpegStatus(jpeg, ['-strict', '-maxscans', '500'])).toBe(0);
  });

  it('refuses 501 scans as djpeg -maxscans 500 does', async () => {
    const jpeg = longProgression(501);
    expect(scanHeaders(jpeg)).toHaveLength(501);
    expect(() => decodeJpeg(jpeg)).toThrow(expect.objectContaining({ constructor: ResourceLimitError, reason: 'max-scans' }));
    expect(await djpegStatus(jpeg, ['-strict', '-maxscans', '500'])).toBe(1);
    // Without the limit djpeg reads the same file, so the refusal is the limit and not a malformed file.
    expect(await djpegStatus(jpeg, ['-strict', '-maxscans', '501'])).toBe(0);
  });
});
