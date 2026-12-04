import type { StreamBytes } from '../object/streamBytes.ts';
import type { DecodeJpegOptions } from './decodeJpeg.ts';

import fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { InvalidArgumentError } from '../error/invalidArgumentError.ts';
import { ParseError } from '../error/parseError.ts';
import { PdfwrightError } from '../error/pdfwrightError.ts';
import { ResourceLimitError } from '../error/resourceLimitError.ts';
import { UnsupportedFeatureError } from '../error/unsupportedFeatureError.ts';
import { md5 } from '../hash/md5.ts';
import { hostileSpan, spanCuts, spanKinds } from '../testing/hostileSpans.ts';
import { atCuts, atEveryCut, cutPositions, outcome as jpegOutcome } from '../testing/streamCuts.ts';

import { createInverseDctScratch, decodeJpeg, inverseDct, inverseDctInto } from './decodeJpeg.ts';

const frame = (marker: number, precision = 8, components = 3): Uint8Array => {
  const entries = Array.from({ length: components }, (_, index) => [index + 1, 0x11, 0]);
  return Uint8Array.from([0xff, 0xd8, 0xff, marker, 0, 8 + components * 3, precision, 0, 8, 0, 8, components, ...entries.flat(), 0xff, 0xd9]);
};

const unsupportedReason = (bytes: Uint8Array): string | undefined => {
  try {
    decodeJpeg(bytes);
  } catch (error: unknown) {
    if (error instanceof UnsupportedFeatureError) {
      return error.reason;
    }
    throw error;
  }
  throw new Error('JPEG was accepted');
};

interface Failure {
  readonly type: 'parse' | 'unsupported';
  readonly reason: string | undefined;
}

// Names the error class and reason a call throws, and rethrows any other error so that a TypeError or RangeError fails the test.
const failure = (run: () => void): Failure => {
  try {
    run();
  } catch (error: unknown) {
    if (error instanceof ParseError) {
      return { type: 'parse', reason: error.reason };
    }
    if (error instanceof UnsupportedFeatureError) {
      return { type: 'unsupported', reason: error.reason };
    }
    throw error;
  }
  throw new Error('JPEG was accepted');
};

const coefficients = (): Int32Array => Int32Array.from(Array.from({ length: 64 }, (_, index) => (index === 0 ? 128 : ((index * 37) % 23) - 11)));

const ones = (count: number): Array<number> => Array.from({ length: count }, () => 1);

// ITU-T T.81 (1992), B.1.1.4: a marker, then a two-byte length that counts itself, then the parameters.
const segment = (marker: number, payload: ReadonlyArray<number>): Array<number> => [
  0xff,
  marker,
  Math.floor((payload.length + 2) / 256),
  (payload.length + 2) % 256,
  ...payload,
];

// ITU-T T.81 (1992), B.2.4.1: Pq and Tq in one byte, then 64 elements.
const dqt = (selector: number, values: ReadonlyArray<number>): Array<number> => segment(0xdb, [selector, ...values]);

// ITU-T T.81 (1992), B.2.4.2: Tc and Th in one byte, 16 code-length counts, then the values.
const dht = (selector: number, counts: ReadonlyArray<number>, symbols: ReadonlyArray<number>): Array<number> =>
  segment(0xc4, [selector, ...counts, ...Array.from({ length: 16 - counts.length }, () => 0), ...symbols]);

// ITU-T T.81 (1992), B.2.2: P, Y, X, Nf, then Ci, Hi and Vi, Tqi for each component.
const sof = (input: {
  readonly height: number;
  readonly width: number;
  readonly components: ReadonlyArray<ReadonlyArray<number>>;
  readonly marker?: number;
}): Array<number> =>
  segment(input.marker ?? 0xc0, [
    8,
    Math.floor(input.height / 256),
    input.height % 256,
    Math.floor(input.width / 256),
    input.width % 256,
    input.components.length,
    ...input.components.flat(),
  ]);

// ITU-T T.81 (1992), B.2.3: Ns, then Csj and Tdj, Taj for each component, then Ss, Se and Ah, Al.
const sos = (components: ReadonlyArray<ReadonlyArray<number>>, spectral: ReadonlyArray<number> = [0, 63, 0]): Array<number> =>
  segment(0xda, [components.length, ...components.flat(), ...spectral]);

// ITU-T T.81 (1992), B.2.4.4: the restart interval in MCUs.
const dri = (interval: number): Array<number> => segment(0xdd, [Math.floor(interval / 256), interval % 256]);

const jpeg = (headers: ReadonlyArray<ReadonlyArray<number>>, entropy: ReadonlyArray<number>): Uint8Array =>
  Uint8Array.from([0xff, 0xd8, ...headers.flat(), ...entropy, 0xff, 0xd9]);

const Q_ONE = dqt(0, ones(64));
const Q_EIGHT = dqt(0, [8, ...ones(63)]);
// One one-bit code, 0, for DC category 0 or 1, and one, 0, for the AC end-of-block symbol.
const DC_ZERO = dht(0x00, [1], [0]);
const DC_ONE = dht(0x00, [1], [1]);
const AC_EOB = dht(0x10, [1], [0]);
// DC categories 0 to 11 as the four-bit codes 0000 to 1011 (ITU-T T.81 (1992), Table F.1 and Annex C).
const DC_CATEGORIES = dht(
  0x00,
  [0, 0, 0, 12],
  Array.from({ length: 12 }, (_, index) => index),
);
const GRAY_FRAME = sof({ height: 8, width: 8, components: [[1, 0x11, 0]] });
const GRAY_SCAN = sos([[1, 0x00]]);

const grayJpeg = (entropy: ReadonlyArray<number>): Uint8Array => jpeg([Q_ONE, DC_ZERO, AC_EOB, GRAY_FRAME, GRAY_SCAN], entropy);

// ITU-T T.81 (1992), F.1.2.1.1: a DC difference is its category's code followed by the category's count of magnitude bits, negative values in ones' complement.
const dcBits = (difference: number): string => {
  const magnitude = Math.abs(difference);
  const category = magnitude === 0 ? 0 : magnitude.toString(2).length;
  const value = difference >= 0 ? difference : difference + 2 ** category - 1;
  return category.toString(2).padStart(4, '0') + (category === 0 ? '' : value.toString(2).padStart(category, '0'));
};

// ITU-T T.81 (1992), B.1.1.5 and F.1.2.3: the bits are padded with ones to a byte boundary, and a 0xFF byte is followed by a stuffed 0x00.
const entropyBytes = (bits: string): Array<number> => {
  const padded = bits.padEnd(Math.ceil(bits.length / 8) * 8, '1');
  return Array.from({ length: padded.length / 8 }, (_, index) => Number.parseInt(padded.slice(index * 8, index * 8 + 8), 2)).flatMap(value =>
    value === 0xff ? [0xff, 0] : [value],
  );
};

interface DcImage {
  readonly width: number;
  readonly height: number;
  /** The sampling factor byte of each component, whose identifiers run from 1; one grey component by default. */
  readonly sampling?: ReadonlyArray<number>;
  /** One DC difference per data unit in decoding order; every data unit then ends its AC coefficients at once. */
  readonly differences: ReadonlyArray<number>;
  readonly interval?: number;
  readonly dnl?: { readonly frameHeight: number; readonly lines: number };
  readonly before?: ReadonlyArray<ReadonlyArray<number>>;
}

interface Layout {
  /** Each component's horizontal and vertical data units per MCU. */
  readonly factors: ReadonlyArray<{ readonly horizontal: number; readonly vertical: number }>;
  readonly maxHorizontal: number;
  readonly maxVertical: number;
  readonly mcuColumns: number;
  readonly mcuRows: number;
  readonly unitsPerMcu: number;
}

// ITU-T T.81 (1992), A.2.2 and A.2.3: a scan of one component is non-interleaved, one data unit per MCU in raster order over the component, while an interleaved scan's MCU holds Hi × Vi data units of each component.
const layout = (image: { readonly width: number; readonly height: number; readonly sampling?: ReadonlyArray<number> }): Layout => {
  const sampling = image.sampling ?? [0x11];
  const factors = sampling.map(value =>
    sampling.length === 1 ? { horizontal: 1, vertical: 1 } : { horizontal: Math.floor(value / 16), vertical: value % 16 },
  );
  const maxHorizontal = Math.max(...factors.map(factor => factor.horizontal));
  const maxVertical = Math.max(...factors.map(factor => factor.vertical));
  return {
    factors,
    maxHorizontal,
    maxVertical,
    mcuColumns: Math.ceil(image.width / (8 * maxHorizontal)),
    mcuRows: Math.ceil(image.height / (8 * maxVertical)),
    unitsPerMcu: factors.reduce((sum, factor) => sum + factor.horizontal * factor.vertical, 0),
  };
};

const unitCount = (image: { readonly width: number; readonly height: number; readonly sampling?: ReadonlyArray<number> }): number => {
  const { mcuColumns, mcuRows, unitsPerMcu } = layout(image);
  return mcuColumns * mcuRows * unitsPerMcu;
};

// A baseline JPEG whose data units hold only a DC coefficient, quantised by 8, so that each data unit is the uniform value 128 plus its predicted DC.
const dcJpeg = (image: DcImage): Uint8Array => {
  const sampling = image.sampling ?? [0x11];
  const { unitsPerMcu, mcuColumns, mcuRows } = layout(image);
  const mcus = mcuColumns * mcuRows;
  if (image.differences.length !== mcus * unitsPerMcu) {
    throw new Error(`a ${String(image.width)} × ${String(image.height)} image needs ${String(mcus * unitsPerMcu)} DC differences`);
  }
  const interval = image.interval ?? 0;
  const entropy: Array<number> = [];
  let bits = '';
  let restarts = 0;
  for (let mcu = 0; mcu < mcus; mcu++) {
    // ITU-T T.81 (1992), B.2.1 and E.1.4: RSTm follows every interval of MCUs, numbered modulo 8.
    if (interval > 0 && mcu > 0 && mcu % interval === 0) {
      entropy.push(...entropyBytes(bits), 0xff, 0xd0 + (restarts % 8));
      restarts++;
      bits = '';
    }
    for (let unit = 0; unit < unitsPerMcu; unit++) {
      bits += `${dcBits(image.differences[mcu * unitsPerMcu + unit] ?? 0)}0`;
    }
  }
  entropy.push(...entropyBytes(bits));
  if (image.dnl !== undefined) {
    entropy.push(...segment(0xdc, [image.dnl.lines >> 8, image.dnl.lines & 255]));
  }
  const components = sampling.map((factors, index) => [index + 1, factors, 0]);
  return jpeg(
    [
      ...(image.before ?? []),
      Q_EIGHT,
      DC_CATEGORIES,
      AC_EOB,
      ...(interval > 0 ? [dri(interval)] : []),
      sof({ height: image.dnl?.frameHeight ?? image.height, width: image.width, components }),
      sos(components.map(([id = 0]) => [id, 0x00])),
    ],
    entropy,
  );
};

const decodedRows = (bytes: Uint8Array, options?: DecodeJpegOptions): Array<Uint8Array> => [...decodeJpeg(bytes, options).rows()];

// The rows of a one-component DC-only image: each sample is 128 plus the DC of its data unit, predicted from the previous unit and reset at each restart.
const grayDcRows = (image: DcImage): Array<Uint8Array> => {
  const columns = Math.ceil(image.width / 8);
  const interval = image.interval ?? 0;
  const dc: Array<number> = [];
  for (const [unit, difference] of image.differences.entries()) {
    const previous = unit === 0 || (interval > 0 && unit % interval === 0) ? 0 : (dc[unit - 1] ?? 0);
    dc.push(previous + difference);
  }
  return Array.from({ length: image.height }, (_, y) =>
    Uint8Array.from({ length: image.width }, (_, x) => Math.max(0, Math.min(255, 128 + (dc[Math.floor(y / 8) * columns + Math.floor(x / 8)] ?? 0)))),
  );
};

const filled = (width: number, height: number, value: number): Array<Uint8Array> => Array.from({ length: height }, () => new Uint8Array(width).fill(value));

// Rows whose columns take `values` eight at a time, one value per data unit.
const banded = (height: number, values: ReadonlyArray<number>): Array<Uint8Array> =>
  Array.from({ length: height }, () => Uint8Array.from(values.flatMap(value => Array.from({ length: 8 }, () => value))));

// The interleaved stored samples of a DC-only image of any sampling: each data unit is 128 plus its component's predicted DC, and output pixel (x, y) reads component sample (⌊x × Hi / Hmax⌋, ⌊y × Vi / Vmax⌋), so that a component is replicated up to the frame's largest factors.
const dcSamples = (image: DcImage): Array<Uint8Array> => {
  const { factors, maxHorizontal, maxVertical, mcuColumns, mcuRows } = layout(image);
  const interval = image.interval ?? 0;
  const units = factors.map(factor => ({
    ...factor,
    columns: mcuColumns * factor.horizontal,
    dc: Array.from({ length: mcuColumns * factor.horizontal * mcuRows * factor.vertical }, () => 0),
  }));
  const predictors = factors.map(() => 0);
  let next = 0;
  for (let mcu = 0; mcu < mcuColumns * mcuRows; mcu++) {
    if (interval > 0 && mcu > 0 && mcu % interval === 0) {
      predictors.fill(0);
    }
    const mcuX = mcu % mcuColumns;
    const mcuY = Math.floor(mcu / mcuColumns);
    for (const [component, unit] of units.entries()) {
      for (let vertical = 0; vertical < unit.vertical; vertical++) {
        for (let horizontal = 0; horizontal < unit.horizontal; horizontal++) {
          const predicted = (predictors[component] ?? 0) + (image.differences[next] ?? 0);
          next++;
          predictors[component] = predicted;
          unit.dc[(mcuY * unit.vertical + vertical) * unit.columns + mcuX * unit.horizontal + horizontal] = predicted;
        }
      }
    }
  }
  return Array.from({ length: image.height }, (_, y) =>
    Uint8Array.from({ length: image.width * units.length }, (_, index) => {
      const x = Math.floor(index / units.length);
      const unit = units[index % units.length];
      if (unit === undefined) {
        return 0;
      }
      const row = Math.floor(Math.floor((y * unit.vertical) / maxVertical) / 8);
      const column = Math.floor(Math.floor((x * unit.horizontal) / maxHorizontal) / 8);
      return Math.max(0, Math.min(255, 128 + (unit.dc[row * unit.columns + column] ?? Number.NaN)));
    }),
  );
};

const parseOffset = (run: () => void): number => {
  try {
    run();
  } catch (error: unknown) {
    if (error instanceof ParseError) {
      return error.offset;
    }
    throw error;
  }
  throw new Error('JPEG was accepted');
};

// Adobe Technical Note #5116, "Supporting the DCT Filters in PostScript Level 2", the APP14 marker: "Adobe", a version, two flag words, then the transform byte.
const adobe = (transform: number, identifier = 'Adobe'): Array<number> =>
  segment(0xee, [...Array.from(identifier, character => character.codePointAt(0) ?? 0), 0, 100, 0, 0, 0, 0, transform]);

// JFIF 1.02: APP0 "JFIF\0", major and minor version, density units, X and Y density, thumbnail width and height: 14 bytes.
const app0 = (identifier: string, major: number, length = 14): Array<number> =>
  segment(0xe0, [...Array.from(identifier, character => character.codePointAt(0) ?? 0), major, 2, 0, 0, 1, 0, 1, 0, 0].slice(0, length));

// A three-component 8 × 8 image whose Y, Cb and Cr data units are 129, 144 and 112, so that converting YCbCr to RGB changes every sample.
const COLOUR: DcImage = { width: 8, height: 8, sampling: [0x11, 0x11, 0x11], differences: [1, 16, -16] };

const samplingJpeg = (components: ReadonlyArray<ReadonlyArray<number>>): Uint8Array =>
  jpeg([Q_ONE, DC_ZERO, AC_EOB, sof({ height: 8, width: 8, components }), sos(components.map(([id = 0]) => [id, 0x00]))], [0x3f]);

// Three components in two scans, with `before` ahead of the tables and `between` after the first scan.
const jfifJpeg = (before: ReadonlyArray<ReadonlyArray<number>>, between: ReadonlyArray<ReadonlyArray<number>>): Uint8Array =>
  jpeg(
    [
      ...before,
      Q_ONE,
      DC_ZERO,
      AC_EOB,
      sof({ height: 8, width: 8, components: [1, 2, 3].map(id => [id, 0x11, 0]) }),
      sos([[1, 0x00]]),
      entropyBytes('00'),
      ...between,
      sos([
        [2, 0x00],
        [3, 0x00],
      ]),
      entropyBytes('0000'),
    ],
    [],
  );

const ROBUSTNESS_BASE: DcImage = { width: 32, height: 16, sampling: [0x22, 0x11, 0x11], differences: [3, -2, 5, 1, 7, -9, -4, 2, 0, 6, -1, 3], interval: 1 };

// Decodes every row, and names a refusal by the library's own errors; any other error is rethrown and fails the test.
const outcome = (bytes: Uint8Array): 'decoded' | 'refused' => {
  try {
    decodedRows(bytes);
    return 'decoded';
  } catch (error: unknown) {
    if (error instanceof PdfwrightError) {
      return 'refused';
    }
    throw error;
  }
};

describe('jpeg input validation', () => {
  it('reports an invalid caller colorTransform as an argument error', () => {
    const options: DecodeJpegOptions = {};
    Object.defineProperty(options, 'colorTransform', { value: 2 });
    expect(() => decodeJpeg(grayJpeg([0x3f]), options)).toThrow(InvalidArgumentError);
  });

  it('rejects data and restart markers after the final MCU', () => {
    expect([...decodeJpeg(grayJpeg([0x3f])).rows()]).toHaveLength(8);
    for (const entropy of [[0x3f, 1, 2, 3], [0x3f, 255, 0xd0], [0x3e]]) {
      expect(() => [...decodeJpeg(grayJpeg(entropy)).rows()]).toThrow(ParseError);
    }
  });

  it('pins the inverse DCT output across runtimes', () => {
    const digest = [...md5(inverseDct(coefficients()))].map(value => value.toString(16).padStart(2, '0')).join('');
    expect(digest).toBe('114740e0166b329fff476c007e2d1a59');
  });

  it.each([
    { marker: 0xc2, precision: 12, components: 3, reason: 'jpeg-12-bit' },
    { marker: 0xc9, precision: 8, components: 3, reason: 'jpeg-arithmetic' },
    { marker: 0xc3, precision: 8, components: 3, reason: 'jpeg-lossless' },
    { marker: 0xc1, precision: 12, components: 3, reason: 'jpeg-12-bit' },
  ])('rejects $reason with a typed reason', ({ marker, precision, components, reason }) => {
    expect(() => decodeJpeg(frame(marker, precision, components))).toThrow(UnsupportedFeatureError);
    expect(unsupportedReason(frame(marker, precision, components))).toBe(reason);
  });

  it('reports every truncation of a valid JPEG as truncated', () => {
    const bytes = grayJpeg([0x3f]);
    expect(decodedRows(bytes)).toStrictEqual(filled(8, 8, 128));
    for (let length = 0; length < bytes.length; length++) {
      expect(failure(() => decodedRows(bytes.subarray(0, length)))).toStrictEqual({ type: 'parse', reason: 'image-truncated' });
    }
  });

  it('decodes or refuses with a library error after any one byte of a valid JPEG changes', () => {
    const base = dcJpeg(ROBUSTNESS_BASE);
    expect(outcome(base)).toBe('decoded');
    for (let offset = 0; offset < base.length; offset++) {
      const original = base[offset] ?? 0;
      for (const value of [0, 0xff, (original + 1) % 256, (original + 128) % 256]) {
        const bytes = Uint8Array.from(base);
        bytes[offset] = value;
        expect(['decoded', 'refused']).toContain(outcome(bytes));
      }
    }
  });
});

describe('jpeg frame markers and sampling', () => {
  // ITU-T T.81 (1992), Table B.1: SOF5 to SOF7 are differential Huffman processes of hierarchical mode, SOF9 to SOF15 and DAC are arithmetic, and JPG and JPG7 are reserved or extensions.
  it.each([
    { marker: 0xc5, reason: 'jpeg-process' },
    { marker: 0xc8, reason: 'jpeg-process' },
    { marker: 0xf7, reason: 'jpeg-process' },
    { marker: 0xc6, reason: 'jpeg-process' },
    { marker: 0xc7, reason: 'jpeg-lossless' },
    { marker: 0xca, reason: 'jpeg-arithmetic' },
    { marker: 0xcb, reason: 'jpeg-arithmetic' },
    { marker: 0xcc, reason: 'jpeg-arithmetic' },
    { marker: 0xcd, reason: 'jpeg-arithmetic' },
    { marker: 0xce, reason: 'jpeg-arithmetic' },
    { marker: 0xcf, reason: 'jpeg-arithmetic' },
  ])('refuses frame marker $marker as $reason', ({ marker, reason }) => {
    expect(failure(() => decodeJpeg(frame(marker)))).toStrictEqual({ type: 'unsupported', reason });
  });

  // ITU-T T.81 (1992), B.2.2 allows any Nf from 1 to 255 in a sequential frame; only grey, three-component and four-component frames are decoded.
  it.each([
    ['two components', [0x11, 0x11]],
    ['five components', [0x11, 0x11, 0x11, 0x11, 0x11]],
  ])('refuses a frame of %s as jpeg-components', (_, sampling) => {
    expect(failure(() => decodeJpeg(samplingJpeg(sampling.map((factors, index) => [index + 1, factors, 0]))))).toStrictEqual({
      type: 'unsupported',
      reason: 'jpeg-components',
    });
  });

  it('decodes a component that selects quantization table 3', () => {
    const headers = [dqt(3, ones(64)), DC_ZERO, AC_EOB, sof({ height: 8, width: 8, components: [[1, 0x11, 3]] }), GRAY_SCAN];
    expect(decodedRows(jpeg(headers, [0x3f]))).toStrictEqual(filled(8, 8, 128));
  });
});

// DC differences that differ from unit to unit and from component to component, so that a data unit read from the wrong place changes the output.
const varied = (image: { readonly width: number; readonly height: number; readonly sampling?: ReadonlyArray<number> }): Array<number> =>
  Array.from({ length: unitCount(image) }, (_, index) => ((index * 37) % 29) - 14);

const sampled = (width: number, height: number, sampling: ReadonlyArray<number>, interval = 0): DcImage => ({
  width,
  height,
  sampling,
  interval,
  differences: varied({ width, height, sampling }),
});

describe('jpeg sampling factors', () => {
  it('maps a component sampled 2 under a largest factor of 3 to sample ⌊x × 2 / 3⌋', () => {
    // Y, Cb and Cr data units of 129, 131, 134; 138, 118; and 123. Cb sample ⌊x × 2 / 3⌋ is in its first data unit for x below 12.
    const image: DcImage = { width: 24, height: 8, sampling: [0x31, 0x21, 0x11], differences: [1, 2, 3, 10, -20, -5] };
    const row = Uint8Array.from(Array.from({ length: 24 }, (_, x) => [[129, 131, 134][Math.floor(x / 8)] ?? 0, x < 12 ? 138 : 118, 123]).flat());
    expect(decodedRows(dcJpeg(image), { colorTransform: 0 })).toStrictEqual(Array.from({ length: 8 }, () => row));
  });

  it('maps fractional ratios to samples inside a data unit that varies across its columns', () => {
    // One 7 × 5 MCU of Y sampled 3 × 1, Cb 2 × 1 and Cr 1 × 1. Each first data unit has a DC and the lowest horizontal AC coefficient (zigzag position 1), coded with category 6, so its columns differ.
    const sampling = [0x31, 0x21, 0x11];
    const units = [
      { dc: 5, ac: 60 },
      { dc: 0, ac: 0 },
      { dc: 0, ac: 0 },
      { dc: -7, ac: 63 },
      { dc: 0, ac: 0 },
      { dc: 9, ac: 41 },
    ];
    const bits = units.map(unit => `${dcBits(unit.dc)}${unit.ac === 0 ? '' : `01${unit.ac.toString(2).padStart(6, '0')}`}00`).join('');
    const acTable = dht(0x10, [0, 2], [0x00, 0x06]);
    const components = sampling.map((factors, index) => [index + 1, factors, 0]);
    const bytes = jpeg(
      [Q_EIGHT, DC_CATEGORIES, acTable, sof({ height: 5, width: 7, components }), sos(components.map(([id = 0]) => [id, 0x00]))],
      entropyBytes(bits),
    );
    // The first data unit of each component, from its DC quantised by 8 and its AC coefficient quantised by 1.
    const blocks = [units[0], units[3], units[5]].map(unit => {
      const coefficients = new Int32Array(64);
      coefficients[0] = (unit?.dc ?? 0) * 8;
      coefficients[1] = unit?.ac ?? 0;
      return inverseDct(coefficients);
    });
    const expected = (column: (x: number, horizontal: number) => number): Array<Uint8Array> =>
      Array.from({ length: 5 }, (_, y) =>
        Uint8Array.from(
          Array.from({ length: 7 }, (_, x) =>
            [3, 2, 1].map((horizontal, component) => blocks[component]?.[y * 8 + column(x, horizontal)] ?? Number.NaN),
          ).flat(),
        ),
      );
    const rule = expected((x, horizontal) => Math.floor((x * horizontal) / 3));
    // Reading one sample to the left wherever x × Hi / Hmax is not whole gives different samples, so the fixture tells the two apart.
    expect(rule).not.toStrictEqual(expected((x, horizontal) => Math.max(0, Math.floor((x * horizontal) / 3) - ((x * horizontal) % 3 === 0 ? 0 : 1))));
    expect(decodedRows(bytes, { colorTransform: 0 })).toStrictEqual(rule);
  });

  it('decodes a subsampled grey frame as one data unit per MCU in raster order', () => {
    // ITU-T T.81 (1992), A.2.2: a one-component scan is non-interleaved whatever its factors, so the six data units run 3 across and 2 down rather than as 2 × 2 MCUs.
    const rows = decodedRows(dcJpeg({ width: 24, height: 9, sampling: [0x22], differences: [1, 2, 3, 4, 5, 6] }));
    expect(rows).toStrictEqual([...banded(8, [129, 131, 134]), ...banded(1, [138, 143, 149])]);
  });

  it.each([
    ['luma sampled 3 × 1', sampled(29, 11, [0x31, 0x11, 0x11])],
    ['luma sampled 3 × 3 as a grey frame', sampled(29, 11, [0x33])],
    ['luma sampled 4 × 1', sampled(37, 5, [0x41, 0x11, 0x11])],
    ['luma sampled 1 × 4', sampled(13, 27, [0x14, 0x11, 0x11])],
    ['luma sampled 4 × 2', sampled(35, 18, [0x42, 0x11, 0x11], 1)],
    ['luma sampled below its chroma', sampled(21, 19, [0x11, 0x22, 0x11])],
    ['chroma components sampled differently', sampled(21, 19, [0x22, 0x11, 0x21])],
    ['a component sampled 2 under a largest vertical factor of 3', sampled(29, 30, [0x23, 0x12, 0x11], 2)],
  ])('decodes %s by replicating each component to the largest factors', (_, image) => {
    expect(decodedRows(dcJpeg(image), { colorTransform: 0 })).toStrictEqual(dcSamples(image));
  });

  it('decodes four components with different factors in an MCU of exactly 10 data units', () => {
    const image = sampled(21, 19, [0x22, 0x11, 0x11, 0x22]);
    const decoded = decodeJpeg(dcJpeg(image));
    expect([...decoded.rows()]).toStrictEqual(dcSamples(image));
    expect({ components: decoded.components, colorSpace: decoded.colorSpace, invertedCmyk: decoded.invertedCmyk }).toStrictEqual({
      components: 4,
      colorSpace: 'cmyk',
      invertedCmyk: false,
    });
  });

  // ITU-T T.81 (1992), B.2.3: the data units of all components in an interleaved MCU number at most 10.
  it.each([
    ['3 × 3 luma and two chroma components', [0x33, 0x11, 0x11]],
    ['four components of 4, 2, 1 and 4 data units', [0x22, 0x21, 0x11, 0x22]],
  ])('refuses an interleaved MCU of 11 data units from %s as invalid', (_, sampling) => {
    expect(failure(() => decodeJpeg(samplingJpeg(sampling.map((factors, index) => [index + 1, factors, 0]))))).toStrictEqual({
      type: 'parse',
      reason: 'image-invalid',
    });
  });
});

// A four-component 8 × 8 image whose data units are 129, 144, 112 and 168.
const FOUR: DcImage = { width: 8, height: 8, sampling: [0x11, 0x11, 0x11, 0x11], differences: [1, 16, -16, 40] };
const AS_STORED = Array.from({ length: 8 }, () => Uint8Array.from(Array.from({ length: 8 }, () => [129, 144, 112, 168]).flat()));
// YCbCr 129, 144, 112 converts to RGB 107, 135, 157 (ITU-T T.871 (2011), 7), whose complements are 148, 120 and 98; K stays 168.
const FROM_YCCK = Array.from({ length: 8 }, () => Uint8Array.from(Array.from({ length: 8 }, () => [148, 120, 98, 168]).flat()));

interface FourComponentCase {
  readonly name: string;
  readonly before: ReadonlyArray<ReadonlyArray<number>>;
  readonly options: DecodeJpegOptions;
  readonly rows: ReadonlyArray<Uint8Array>;
  readonly adobeColorTransform: number | undefined;
  readonly invertedCmyk: boolean;
}

describe('jpeg four components', () => {
  it.each<FourComponentCase>([
    { name: 'an Adobe transform of 0 as stored CMYK', before: [adobe(0)], options: {}, rows: AS_STORED, adobeColorTransform: 0, invertedCmyk: true },
    {
      name: 'an Adobe transform of 0 over colorTransform 1',
      before: [adobe(0)],
      options: { colorTransform: 1 },
      rows: AS_STORED,
      adobeColorTransform: 0,
      invertedCmyk: true,
    },
    { name: 'an Adobe transform of 2 as YCCK', before: [adobe(2)], options: {}, rows: FROM_YCCK, adobeColorTransform: 2, invertedCmyk: true },
    {
      name: 'an Adobe transform of 2 over colorTransform 0',
      before: [adobe(2)],
      options: { colorTransform: 0 },
      rows: FROM_YCCK,
      adobeColorTransform: 2,
      invertedCmyk: true,
    },
    { name: 'an Adobe transform of 1 as YCCK', before: [adobe(1)], options: {}, rows: FROM_YCCK, adobeColorTransform: 1, invertedCmyk: true },
    { name: 'no Adobe marker as stored CMYK by default', before: [], options: {}, rows: AS_STORED, adobeColorTransform: undefined, invertedCmyk: false },
    {
      name: 'no Adobe marker and colorTransform 0 as stored CMYK',
      before: [],
      options: { colorTransform: 0 },
      rows: AS_STORED,
      adobeColorTransform: undefined,
      invertedCmyk: false,
    },
    {
      name: 'no Adobe marker and colorTransform 1 as YCCK',
      before: [],
      options: { colorTransform: 1 },
      rows: FROM_YCCK,
      adobeColorTransform: undefined,
      invertedCmyk: false,
    },
  ])('decodes $name', ({ before, options, rows, adobeColorTransform, invertedCmyk }) => {
    const decoded = decodeJpeg(dcJpeg({ ...FOUR, before }), options);
    expect([...decoded.rows()]).toStrictEqual(rows);
    expect({
      components: decoded.components,
      colorSpace: decoded.colorSpace,
      adobeColorTransform: decoded.adobeColorTransform,
      invertedCmyk: decoded.invertedCmyk,
    }).toStrictEqual({ components: 4, colorSpace: 'cmyk', adobeColorTransform, invertedCmyk });
  });

  it('reports no inverted CMYK for grey and three-component images, with or without an Adobe marker', () => {
    for (const image of [{ width: 8, height: 8, differences: [0] }, COLOUR]) {
      for (const before of [[], [adobe(0)], [adobe(1)]]) {
        expect(decodeJpeg(dcJpeg({ ...image, before })).invertedCmyk).toBe(false);
      }
    }
  });

  // Adobe Technical Note #5116: the transform flag is 0 (none), 1 (YCbCr) or 2 (YCCK, which needs a fourth component).
  it.each([
    ['2 on a three-component image', { ...COLOUR, before: [adobe(2)] }],
    ['3 on a four-component image', { ...FOUR, before: [adobe(3)] }],
    ['255 on a four-component image', { ...FOUR, before: [adobe(255)] }],
    ['3 on a three-component image before an APP14 segment with transform 0', { ...COLOUR, before: [adobe(3), adobe(0)] }],
    ['3 on a four-component image before an APP14 segment with transform 2', { ...FOUR, before: [adobe(3), adobe(2)] }],
  ])('refuses an Adobe transform of %s as jpeg-color-transform', (_, image) => {
    expect(failure(() => decodeJpeg(dcJpeg(image)))).toStrictEqual({ type: 'unsupported', reason: 'jpeg-color-transform' });
  });

  it('takes the transform of the last of several APP14 segments', () => {
    const decoded = decodeJpeg(dcJpeg({ ...FOUR, before: [adobe(0), adobe(2)] }));
    expect(decoded.adobeColorTransform).toBe(2);
    expect([...decoded.rows()]).toStrictEqual(FROM_YCCK);
  });
});

// ITU-T T.81 (1992), B.2.4.2 and Table B.5: each value is one byte. A JPEG with a Huffman table at AC destination 1, which its scan does not select, of 255 nine-bit codes and count − 255 ten-bit codes; these leave most of the code space free, so only the value count separates 256 from 257.
const unusedAcTable = (count: number): Uint8Array =>
  jpeg(
    [
      Q_ONE,
      DC_ZERO,
      AC_EOB,
      dht(
        0x11,
        [0, 0, 0, 0, 0, 0, 0, 0, 255, count - 255],
        Array.from({ length: count }, (_, index) => index % 256),
      ),
      GRAY_FRAME,
      GRAY_SCAN,
    ],
    [0x3f],
  );

describe('jpeg header segments', () => {
  it.each([
    // ITU-T T.81 (1992), B.2.4.1: Pq is 0 or 1, Tq is 0 to 3, and quantization values are nonzero.
    ['a zero quantization value', [dqt(0, [1, 1, 0, ...ones(61)]), DC_ZERO, AC_EOB, GRAY_FRAME, GRAY_SCAN]],
    // The 130 bytes after the selector also read as two 8-bit tables, so a parser that took precision 2 for 1 without advancing would accept the segment.
    ['a quantization precision of 2', [dqt(0x20, ones(130)), DC_ZERO, AC_EOB, GRAY_FRAME, GRAY_SCAN]],
    ['a quantization destination of 4', [Q_ONE, dqt(0x04, ones(64)), DC_ZERO, AC_EOB, GRAY_FRAME, GRAY_SCAN]],
    // The APP1 segment after the short table holds no zero byte, so a parser that read past the table's end would take a valid table from it.
    ['a quantization table of 10 values', [dqt(0, ones(10)), segment(0xe1, ones(255)), DC_ZERO, AC_EOB, GRAY_FRAME, GRAY_SCAN]],
    // ITU-T T.81 (1992), B.2.4.2 and C.2: Tc is 0 or 1, Th is 0 to 3, the counts must fit a binary code tree, and the values must be present.
    ['Huffman code lengths that oversubscribe the tree', [Q_ONE, dht(0x00, [3], [0, 1, 2]), AC_EOB, GRAY_FRAME, GRAY_SCAN]],
    // ITU-T T.81 (1992), C.2: the code of all 1 bits of any length is reserved, so codes 0 and 1, or 0, 10 and 11, fill the tree without oversubscribing it.
    ['a one-bit Huffman code of all 1 bits', [Q_ONE, dht(0x00, [2], [0, 1]), AC_EOB, GRAY_FRAME, GRAY_SCAN]],
    ['a two-bit Huffman code of all 1 bits', [Q_ONE, dht(0x00, [1, 2], [0, 1, 2]), AC_EOB, GRAY_FRAME, GRAY_SCAN]],
    ['a Huffman table with no codes', [Q_ONE, DC_ZERO, dht(0x01, [], []), AC_EOB, GRAY_FRAME, GRAY_SCAN]],
    ['a Huffman table class of 2', [Q_ONE, DC_ZERO, AC_EOB, dht(0x20, [1], [0]), GRAY_FRAME, GRAY_SCAN]],
    ['a Huffman table destination of 4', [Q_ONE, DC_ZERO, AC_EOB, dht(0x04, [1], [0]), GRAY_FRAME, GRAY_SCAN]],
    ['Huffman counts that declare more values than the segment holds', [Q_ONE, dht(0x00, [2], [0]), AC_EOB, GRAY_FRAME, GRAY_SCAN]],
    // ITU-T T.81 (1992), B.2.2: X is at least 1, the segment holds exactly Nf component entries, and component identifiers are distinct.
    ['a frame header of 5 bytes', [Q_ONE, DC_ZERO, AC_EOB, segment(0xc0, [8, 0, 8, 0, 8]), GRAY_SCAN]],
    ['a frame of width 0', [Q_ONE, DC_ZERO, AC_EOB, sof({ height: 8, width: 0, components: [[1, 0x11, 0]] }), GRAY_SCAN]],
    // Y = 0 is valid, so a frame that is also malformed is refused as malformed.
    ['a frame of height 0 and width 0', [Q_ONE, DC_ZERO, AC_EOB, sof({ height: 0, width: 0, components: [[1, 0x11, 0]] }), GRAY_SCAN]],
    ['a frame of height 0 with a vertical sampling factor of 0', [Q_ONE, DC_ZERO, AC_EOB, sof({ height: 0, width: 8, components: [[1, 0x10, 0]] }), GRAY_SCAN]],
    ['a frame component list one byte long', [Q_ONE, DC_ZERO, AC_EOB, segment(0xc0, [8, 0, 8, 0, 8, 1, 1, 0x11, 0, 0]), GRAY_SCAN]],
    // ITU-T T.81 (1992), B.2.2: Nf is at least 1, and Hi and Vi are 1 to 4.
    ['a frame with no components', [Q_ONE, DC_ZERO, AC_EOB, sof({ height: 8, width: 8, components: [] }), GRAY_SCAN]],
    ['a horizontal sampling factor of 0', [Q_ONE, DC_ZERO, AC_EOB, sof({ height: 8, width: 8, components: [[1, 0x01, 0]] }), GRAY_SCAN]],
    ['a vertical sampling factor of 0', [Q_ONE, DC_ZERO, AC_EOB, sof({ height: 8, width: 8, components: [[1, 0x10, 0]] }), GRAY_SCAN]],
    ['a horizontal sampling factor of 5', [Q_ONE, DC_ZERO, AC_EOB, sof({ height: 8, width: 8, components: [[1, 0x51, 0]] }), GRAY_SCAN]],
    ['a vertical sampling factor of 5', [Q_ONE, DC_ZERO, AC_EOB, sof({ height: 8, width: 8, components: [[1, 0x15, 0]] }), GRAY_SCAN]],
    ['two frames', [Q_ONE, DC_ZERO, AC_EOB, GRAY_FRAME, GRAY_FRAME, GRAY_SCAN]],
    // ITU-T T.81 (1992), B.2.3: a scan follows its frame, names frame components once each, selects tables that exist, and has length 6 + 2 × Ns.
    ['a scan before any frame', [Q_ONE, DC_ZERO, AC_EOB, GRAY_SCAN, GRAY_FRAME]],
    ['a scan component absent from the frame', [Q_ONE, DC_ZERO, AC_EOB, GRAY_FRAME, sos([[2, 0x00]])]],
    ['a scan whose DC table is missing', [Q_ONE, DC_ZERO, AC_EOB, GRAY_FRAME, sos([[1, 0x10]])]],
    ['a scan header one byte long', [Q_ONE, DC_ZERO, AC_EOB, GRAY_FRAME, segment(0xda, [1, 1, 0, 0, 63, 0, 0])]],
    // ITU-T T.81 (1992), B.2.4.4: the DRI segment holds one two-byte interval.
    ['a restart interval segment of 3 bytes', [Q_ONE, DC_ZERO, AC_EOB, segment(0xdd, [0, 1, 0]), GRAY_FRAME, GRAY_SCAN]],
    // ITU-T T.81 (1992), Table B.1: JPG0 is reserved for JPEG extensions.
    ['a JPG0 segment', [Q_ONE, DC_ZERO, AC_EOB, segment(0xf0, [0]), GRAY_FRAME, GRAY_SCAN]],
    // ITU-T T.81 (1992), B.2.1: a DNL segment immediately follows the first scan and nowhere else.
    ['a DNL segment before the frame', [Q_ONE, DC_ZERO, AC_EOB, segment(0xdc, [0, 8]), GRAY_FRAME, GRAY_SCAN]],
    ['a DNL segment between the frame and the scan', [Q_ONE, DC_ZERO, AC_EOB, GRAY_FRAME, segment(0xdc, [0, 8]), GRAY_SCAN]],
  ])('refuses %s as invalid', (_, headers) => {
    expect(failure(() => decodeJpeg(jpeg(headers, [0x3f])))).toStrictEqual({ type: 'parse', reason: 'image-invalid' });
  });

  it('accepts Huffman codes that leave only the code of all 1 bits unused, and a table that assigns it which no scan selects', () => {
    // Codes 0 and 10 leave 11 free; DC category 0 is coded as 0, then the end of block, then pad bits.
    expect(decodedRows(jpeg([Q_ONE, dht(0x00, [1, 1], [0, 1]), AC_EOB, GRAY_FRAME, GRAY_SCAN], [0x3f]))).toStrictEqual(filled(8, 8, 128));
    // The scan selects DC table 0, so the table at destination 1 is never used.
    expect(decodedRows(jpeg([Q_ONE, DC_ZERO, dht(0x01, [2], [0, 1]), AC_EOB, GRAY_FRAME, GRAY_SCAN], [0x3f]))).toStrictEqual(filled(8, 8, 128));
  });

  it('decodes past Huffman code lengths that oversubscribe the tree in a table no scan selects, and refuses them where a scan selects the table', () => {
    // Three one-bit codes, at DC destination 1, which the scan does not select, and at destination 0, which it does.
    expect(decodedRows(jpeg([Q_ONE, DC_ZERO, dht(0x01, [3], [0, 1, 2]), AC_EOB, GRAY_FRAME, GRAY_SCAN], [0x3f]))).toStrictEqual(filled(8, 8, 128));
    expect(failure(() => decodeJpeg(jpeg([Q_ONE, DC_ZERO, dht(0x00, [3], [0, 1, 2]), AC_EOB, GRAY_FRAME, GRAY_SCAN], [0x3f])))).toStrictEqual({
      type: 'parse',
      reason: 'image-invalid',
    });
  });

  it('checks the code lengths of the Huffman table a destination holds when a scan selects it, not of one defined there before', () => {
    // ITU-T T.81 (1992), B.2.4.2: a DHT segment replaces the table at its destination, and the scan uses the table in place at its SOS marker.
    expect(decodedRows(jpeg([Q_ONE, dht(0x00, [3], [0, 1, 2]), DC_ZERO, AC_EOB, GRAY_FRAME, GRAY_SCAN], [0x3f]))).toStrictEqual(filled(8, 8, 128));
    expect(failure(() => decodeJpeg(jpeg([Q_ONE, DC_ZERO, dht(0x00, [3], [0, 1, 2]), AC_EOB, GRAY_FRAME, GRAY_SCAN], [0x3f])))).toStrictEqual({
      type: 'parse',
      reason: 'image-invalid',
    });
  });

  // ITU-T T.81 (1992), G.1.1.1.1 and G.2: a DC first scan decodes with its DC table, a DC refinement scan with neither table, and an AC scan with its AC table, so a progressive scan uses only one of the two destinations its selector names, or none.
  it.each([
    [
      'a DC first scan names as its AC table',
      [
        [0x01, [0, 0, 0]],
        [0x00, [1, 63, 0]],
      ],
    ],
    [
      'an AC scan names as its DC table',
      [
        [0x00, [0, 0, 0]],
        [0x10, [1, 63, 0]],
      ],
    ],
    [
      'a DC refinement scan names as its DC table',
      [
        [0x00, [0, 0, 1]],
        [0x10, [0, 0, 0x10]],
        [0x00, [1, 63, 0]],
      ],
    ],
    [
      'an AC refinement scan names as its DC table',
      [
        [0x00, [0, 0, 0]],
        [0x00, [1, 63, 1]],
        [0x10, [1, 63, 0x10]],
      ],
    ],
  ] as const)('decodes a progressive JPEG whose oversubscribed Huffman table only %s', (_, scans) => {
    // One grey block whose scans select tables by the Td × 16 + Ta selector given, with a DC and an AC table at destination 1 that are three one-bit codes or one valid code.
    const selecting = (oversubscribed: boolean): Uint8Array =>
      jpeg(
        [
          Q_ONE,
          DC_ZERO,
          AC_EOB,
          dht(0x01, oversubscribed ? [3] : [1], oversubscribed ? [0, 1, 2] : [0]),
          dht(0x11, oversubscribed ? [3] : [1], oversubscribed ? [0, 1, 2] : [0]),
          sof({ height: 8, width: 8, components: [[1, 0x11, 0]], marker: 0xc2 }),
          ...scans.flatMap(([selector, spectral], index) => (index === 0 ? [sos([[1, selector]], spectral)] : [[0x7f], sos([[1, selector]], spectral)])),
        ],
        [0x7f],
      );
    expect(decodedRows(selecting(true))).toStrictEqual(decodedRows(selecting(false)));
  });

  it('refuses an oversubscribed Huffman table that a progressive DC first scan uses', () => {
    const bytes = jpeg(
      [
        Q_ONE,
        AC_EOB,
        dht(0x01, [3], [0, 1, 2]),
        sof({ height: 8, width: 8, components: [[1, 0x11, 0]], marker: 0xc2 }),
        sos([[1, 0x10]], [0, 0, 0]),
        [0x7f],
        sos([[1, 0x00]], [1, 63, 0]),
      ],
      [0x7f],
    );
    expect(failure(() => decodeJpeg(bytes))).toStrictEqual({ type: 'parse', reason: 'image-invalid' });
  });

  it('refuses a Huffman table of 257 values that no scan selects, and decodes past one of 256', () => {
    expect(decodedRows(unusedAcTable(256))).toStrictEqual(filled(8, 8, 128));
    expect(failure(() => decodeJpeg(unusedAcTable(257)))).toStrictEqual({ type: 'parse', reason: 'image-invalid' });
  });

  it('refuses a selected DC table that lists a category above 11 even when the scan never codes it', () => {
    // ITU-T T.81 (1992), F.1.2.1.1 and Table F.1: 8-bit samples code DC differences in categories 0 to 11. Codes 0 and 10 hold category 0 and the listed category, and the scan codes only category 0.
    const listing = (category: number): Uint8Array => jpeg([Q_ONE, dht(0x00, [1, 1], [0, category]), AC_EOB, GRAY_FRAME, GRAY_SCAN], [0x3f]);
    expect(decodedRows(listing(11))).toStrictEqual(filled(8, 8, 128));
    expect(failure(() => decodeJpeg(listing(12)))).toStrictEqual({ type: 'parse', reason: 'image-invalid' });
    // The scan selects DC table 0, so the table at destination 1 is never used.
    expect(decodedRows(jpeg([Q_ONE, DC_ZERO, dht(0x01, [1, 1], [0, 12]), AC_EOB, GRAY_FRAME, GRAY_SCAN], [0x3f]))).toStrictEqual(filled(8, 8, 128));
  });

  it('refuses a repeated scan component of a three-component frame', () => {
    const components = [
      [1, 0x11, 0],
      [2, 0x11, 0],
      [3, 0x11, 0],
    ];
    const repeated = jpeg(
      [
        Q_ONE,
        DC_ZERO,
        AC_EOB,
        sof({ height: 8, width: 8, components }),
        sos([
          [1, 0],
          [1, 0],
          [2, 0],
        ]),
      ],
      [0x03],
    );
    expect(failure(() => decodeJpeg(repeated))).toStrictEqual({ type: 'parse', reason: 'image-invalid' });
  });

  it('refuses duplicate frame component identifiers', () => {
    // With no scan after the frame, a parser that accepted the frame would report a missing scan instead.
    const duplicate = Uint8Array.from([
      0xff,
      0xd8,
      ...sof({
        height: 8,
        width: 8,
        components: [
          [1, 0x11, 0],
          [1, 0x11, 0],
          [2, 0x11, 0],
        ],
      }),
    ]);
    expect(failure(() => decodeJpeg(duplicate))).toStrictEqual({ type: 'parse', reason: 'image-invalid' });
  });

  it('refuses scan components in another order than the frame’s', () => {
    // ITU-T T.81 (1992), B.2.3: the components of a scan follow the order of the frame header.
    const four = [
      [1, 0x11, 0],
      [2, 0x11, 0],
      [3, 0x11, 0],
      [4, 0x11, 0],
    ];
    const ordered = jpeg([Q_ONE, DC_ZERO, AC_EOB, sof({ height: 8, width: 8, components: four }), sos(four.map(([id = 0]) => [id, 0x00]))], [0x00]);
    expect(decodedRows(ordered)).toStrictEqual(filled(32, 8, 128));
    const swapped = jpeg(
      [
        Q_ONE,
        DC_ZERO,
        AC_EOB,
        sof({ height: 8, width: 8, components: four }),
        sos([
          [1, 0x00],
          [3, 0x00],
          [2, 0x00],
          [4, 0x00],
        ]),
      ],
      [0x00],
    );
    expect(failure(() => decodeJpeg(swapped))).toStrictEqual({ type: 'parse', reason: 'image-invalid' });
  });

  it('refuses a frame component that selects quantization table 4', () => {
    // ITU-T T.81 (1992), B.2.2: Tqi is 0 to 3. There is no scan after the frame, because a scan would refuse the absent table 4 with the same reason; a parser that accepted the frame reports a missing scan instead.
    const selector = Uint8Array.from([0xff, 0xd8, ...sof({ height: 8, width: 8, components: [[1, 0x11, 4]] })]);
    expect(failure(() => decodeJpeg(selector))).toStrictEqual({ type: 'parse', reason: 'image-invalid' });
  });

  it('reads 16-bit and 8-bit quantization tables and a segment holding two tables', () => {
    // A DC difference of +1 quantised by q is a DC coefficient of q, which the inverse DCT turns into 128 + q / 8: 0x0108 gives 161 and 8 gives 129.
    const sixteenBit = dqt(0x10, [0x01, 0x08, ...Array.from({ length: 63 }, () => [0, 1]).flat()]);
    expect(decodedRows(jpeg([sixteenBit, DC_ONE, AC_EOB, GRAY_FRAME, GRAY_SCAN], [0x5f]))).toStrictEqual(filled(8, 8, 161));
    expect(decodedRows(jpeg([Q_EIGHT, DC_ONE, AC_EOB, GRAY_FRAME, GRAY_SCAN], [0x5f]))).toStrictEqual(filled(8, 8, 129));
    const twoTables = segment(0xdb, [0x00, ...ones(64), 0x01, 8, ...ones(63)]);
    const usesTableOne = sof({ height: 8, width: 8, components: [[1, 0x11, 1]] });
    expect(decodedRows(jpeg([twoTables, DC_ONE, AC_EOB, usesTableOne, GRAY_SCAN], [0x5f]))).toStrictEqual(filled(8, 8, 129));
  });

  it('skips fill bytes before a marker and skips COM and APP15 segments', () => {
    const uniform = filled(8, 8, 128);
    expect(decodedRows(jpeg([[0xff, 0xff], Q_ONE, DC_ZERO, AC_EOB, GRAY_FRAME, GRAY_SCAN], [0x3f]))).toStrictEqual(uniform);
    expect(decodedRows(jpeg([segment(0xfe, [1, 2]), segment(0xef, [3]), Q_ONE, DC_ZERO, AC_EOB, GRAY_FRAME, GRAY_SCAN], [0x3f]))).toStrictEqual(uniform);
  });

  it('refuses a stuffed byte and a restart marker among the headers at the marker', () => {
    // ITU-T T.81 (1992), B.1.1.2 and B.1.1.5: X'FF00' and RSTm occur only inside entropy-coded data.
    const stuffed = Uint8Array.from([0xff, 0xd8, ...Q_ONE, 0xff, 0x00, ...DC_ZERO]);
    expect(failure(() => decodeJpeg(stuffed))).toStrictEqual({ type: 'parse', reason: 'image-invalid' });
    expect(parseOffset(() => decodeJpeg(stuffed))).toBe(2 + Q_ONE.length + 1);
    const restart = Uint8Array.from([0xff, 0xd8, ...Q_ONE, 0xff, 0xd0, ...DC_ZERO]);
    expect(failure(() => decodeJpeg(restart))).toStrictEqual({ type: 'parse', reason: 'image-invalid' });
    expect(parseOffset(() => decodeJpeg(restart))).toBe(2 + Q_ONE.length + 2);
  });

  it.each([
    ['a baseline frame header', 0xc0],
    ['a progressive frame header', 0xc2],
    ['an arithmetic frame header', 0xc9],
    ['a JPG marker', 0xc8],
    ['a DAC segment', 0xcc],
  ])('refuses %s after the entropy data as invalid', (_, marker) => {
    // ITU-T T.81 (1992), B.2.1: after a scan come table and miscellaneous segments, another scan or EOI; the marker is refused before its length is read.
    expect(
      failure(() => decodeJpeg(Uint8Array.from([0xff, 0xd8, ...Q_ONE, ...DC_ZERO, ...AC_EOB, ...GRAY_FRAME, ...GRAY_SCAN, 0x3f, 0xff, marker]))),
    ).toStrictEqual({
      type: 'parse',
      reason: 'image-invalid',
    });
  });

  it('refuses a second scan of the grey component and a table after the last scan', () => {
    // ITU-T T.81 (1992), 3.1.116: a sequential frame codes each component in a single scan, and B.2.4: table segments precede a scan.
    expect(failure(() => decodeJpeg(grayJpeg([0x3f, ...GRAY_SCAN, 0x3f])))).toStrictEqual({ type: 'parse', reason: 'image-invalid' });
    expect(failure(() => decodeJpeg(grayJpeg([0x3f, ...Q_ONE])))).toStrictEqual({ type: 'parse', reason: 'image-invalid' });
    expect(decodedRows(grayJpeg([0x3f]))).toStrictEqual(filled(8, 8, 128));
  });

  // ITU-T T.81 (1992), B.2.2 and B.2.5: Y = 0 leaves the number of lines to a DNL segment at the end of the first scan, which may also redefine a nonzero Y.
  it('decodes a frame of height 0 followed by a DNL segment', () => {
    const zeroHeight = sof({ height: 0, width: 8, components: [[1, 0x11, 0]] });
    expect(decodedRows(jpeg([Q_ONE, DC_ZERO, AC_EOB, zeroHeight, GRAY_SCAN], [0x3f, ...segment(0xdc, [0, 8])]))).toStrictEqual(filled(8, 8, 128));
  });

  // ITU-T T.81 (1992), B.2.5: the DNL segment is mandatory when Y = 0.
  it('refuses a frame of height 0 without a DNL segment as malformed', () => {
    const zeroHeight = sof({ height: 0, width: 8, components: [[1, 0x11, 0]] });
    expect(failure(() => decodeJpeg(jpeg([Q_ONE, DC_ZERO, AC_EOB, zeroHeight, GRAY_SCAN], [0x3f])))).toStrictEqual({ type: 'parse', reason: 'image-invalid' });
    expect(failure(() => decodeJpeg(jpeg([Q_ONE, DC_ZERO, AC_EOB, zeroHeight, GRAY_SCAN], [0x3f, ...GRAY_SCAN, 0x3f])))).toStrictEqual({
      type: 'parse',
      reason: 'image-invalid',
    });
    expect(failure(() => decodeJpeg(Uint8Array.from([0xff, 0xd8, Q_ONE, DC_ZERO, AC_EOB, zeroHeight, GRAY_SCAN, [0x3f, 0xff, 0xda]].flat())))).toStrictEqual({
      type: 'parse',
      reason: 'image-invalid',
    });
    expect(failure(() => decodeJpeg(Uint8Array.from([0xff, 0xd8, Q_ONE, DC_ZERO, AC_EOB, zeroHeight, GRAY_SCAN, [0x3f]].flat())))).toStrictEqual({
      type: 'parse',
      reason: 'image-truncated',
    });
    expect(failure(() => decodeJpeg(Uint8Array.from([0xff, 0xd8, ...zeroHeight])))).toStrictEqual({ type: 'parse', reason: 'image-truncated' });
  });

  it('decodes a DNL segment that confirms or redefines a nonzero frame height', () => {
    expect(decodedRows(grayJpeg([0x3f, ...segment(0xdc, [0, 8])]))).toStrictEqual(filled(8, 8, 128));
    expect(decodedRows(grayJpeg([0x3f, ...segment(0xdc, [0, 1])]))).toStrictEqual(filled(8, 1, 128));
  });

  // ITU-T T.81 (1992), B.2.5 and Table B.10: Ld is 4 and NL is 1 to 65535.
  it.each([
    ['a DNL segment of 0 lines', grayJpeg([0x3f, ...segment(0xdc, [0, 0])]), 'image-invalid'],
    ['a DNL segment of 3 bytes', grayJpeg([0x3f, ...segment(0xdc, [0])]), 'image-invalid'],
    ['a DNL segment of 5 bytes', grayJpeg([0x3f, ...segment(0xdc, [0, 8, 0])]), 'image-invalid'],
    [
      'a DNL marker at the end of the file',
      Uint8Array.from([0xff, 0xd8, Q_ONE, DC_ZERO, AC_EOB, GRAY_FRAME, GRAY_SCAN, [0x3f, 0xff, 0xdc]].flat()),
      'image-truncated',
    ],
    [
      'a DNL segment cut short by the end of the file',
      Uint8Array.from([0xff, 0xd8, Q_ONE, DC_ZERO, AC_EOB, GRAY_FRAME, GRAY_SCAN, [0x3f, 0xff, 0xdc, 0, 4, 0]].flat()),
      'image-truncated',
    ],
  ])('refuses %s after the entropy data as malformed', (_, bytes, reason) => {
    expect(failure(() => decodeJpeg(bytes))).toStrictEqual({ type: 'parse', reason });
  });

  it('decodes a frame of height 1', () => {
    expect(decodedRows(jpeg([Q_ONE, DC_ZERO, AC_EOB, sof({ height: 1, width: 8, components: [[1, 0x11, 0]] }), GRAY_SCAN], [0x3f]))).toStrictEqual(
      filled(8, 1, 128),
    );
  });
});

describe('jpeg entropy-coded data', () => {
  it.each([
    // Seventeen 1 bits follow the DC code, and the AC table's only code is the single bit 0.
    ['an undefined Huffman code', [Q_ONE, DC_ZERO, AC_EOB], [0x7f, 0xff, 0x00, 0xff, 0x00]],
    // ITU-T T.81 (1992), F.1.2.2.1: a zero size with a run other than 15 is end-of-block only for run 0.
    ['an AC run of 1 with size 0', [Q_ONE, DC_ZERO, dht(0x10, [1], [0x10])], [0x3f]],
  ])('refuses %s while iterating rows', (_, tables, entropy) => {
    const image = decodeJpeg(jpeg([...tables, GRAY_FRAME, GRAY_SCAN], entropy));
    expect(failure(() => [...image.rows()])).toStrictEqual({ type: 'parse', reason: 'image-invalid' });
  });

  it('reports entropy data that ends before the last MCU as truncated', () => {
    const image = decodeJpeg(jpeg([Q_ONE, DC_ZERO, AC_EOB, sof({ height: 8, width: 16, components: [[1, 0x11, 0]] }), GRAY_SCAN], [0x3f]));
    expect(failure(() => [...image.rows()])).toStrictEqual({ type: 'parse', reason: 'image-truncated' });
  });

  it('refuses a restart marker inside the entropy data of a file without restart intervals at that marker', () => {
    const bytes = jpeg([Q_ONE, DC_ZERO, AC_EOB, sof({ height: 8, width: 16, components: [[1, 0x11, 0]] }), GRAY_SCAN], [0x3f, 0xff, 0xd0, 0x3f]);
    const image = decodeJpeg(bytes);
    expect(failure(() => [...image.rows()])).toStrictEqual({ type: 'parse', reason: 'image-invalid' });
    expect(parseOffset(() => [...image.rows()])).toBe(bytes.length - 5);
  });

  it('predicts each DC from the previous data unit and resets the prediction at each restart', () => {
    expect(decodedRows(dcJpeg({ width: 16, height: 8, differences: [1, 1] }))).toStrictEqual(banded(8, [129, 130]));
    expect(decodedRows(dcJpeg({ width: 16, height: 8, differences: [1, 1], interval: 1 }))).toStrictEqual(banded(8, [129, 129]));
  });

  it('decodes restart markers numbered modulo 8', () => {
    const differences = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
    const bytes = dcJpeg({ width: 80, height: 8, differences, interval: 1 });
    // Nine restart markers separate ten MCUs: RST0 to RST7, then RST0 again.
    expect(bytes.filter((value, index) => bytes[index - 1] === 0xff && value >= 0xd0 && value <= 0xd7)).toStrictEqual(
      Uint8Array.of(0xd0, 0xd1, 0xd2, 0xd3, 0xd4, 0xd5, 0xd6, 0xd7, 0xd0),
    );
    expect(decodedRows(bytes)).toStrictEqual(
      banded(
        8,
        differences.map(difference => 128 + difference),
      ),
    );
  });

  it('refuses a pad bit of 0 before a restart marker', () => {
    // ITU-T T.81 (1992), F.1.2.3: the entropy-coded segment before a marker is padded to a byte with 1 bits. The first interval holds the six bits 000110, padded to 00011011.
    const bytes = dcJpeg({ width: 16, height: 8, differences: [1, 1], interval: 1 });
    const restart = bytes.findIndex((value, index) => value === 0xff && bytes[index + 1] === 0xd0);
    expect(bytes[restart - 1]).toBe(0b0001_1011);
    expect(decodedRows(bytes)).toStrictEqual(banded(8, [129, 129]));
    const zeroPad = Uint8Array.from(bytes);
    zeroPad[restart - 1] = 0b0001_1010;
    expect(failure(() => decodedRows(zeroPad))).toStrictEqual({ type: 'parse', reason: 'image-invalid' });
  });

  it('decodes an explicit restart interval of 0 as no restart intervals', () => {
    const plain = dcJpeg({ width: 16, height: 8, differences: [1, 1] });
    const disabled = dcJpeg({ width: 16, height: 8, differences: [1, 1], before: [dri(0)] });
    expect(decodedRows(disabled)).toStrictEqual(decodedRows(plain));
  });

  it.each([
    ['a restart marker out of sequence', [0x3f, 0xff, 0xd1, 0x3f]],
    ['a restart marker code without its 0xFF prefix', [0x3f, 0xd0, 0x3f]],
  ])('refuses %s', (_, entropy) => {
    const image = decodeJpeg(jpeg([Q_ONE, DC_ZERO, AC_EOB, dri(1), sof({ height: 8, width: 16, components: [[1, 0x11, 0]] }), GRAY_SCAN], entropy));
    expect(failure(() => [...image.rows()])).toStrictEqual({ type: 'parse', reason: 'image-invalid' });
  });

  it('crops the data units of a partial MCU to the frame', () => {
    const rows = decodedRows(dcJpeg({ width: 9, height: 9, differences: [1, 1, 1, 1] }));
    expect(rows).toStrictEqual([
      ...Array.from({ length: 8 }, () => Uint8Array.of(129, 129, 129, 129, 129, 129, 129, 129, 130)),
      Uint8Array.of(131, 131, 131, 131, 131, 131, 131, 131, 132),
    ]);
  });
});

describe('jpeg colour transform', () => {
  it('lets an Adobe transform of 0 override the three-component default', () => {
    const plain = dcJpeg(COLOUR);
    const marked = dcJpeg({ ...COLOUR, before: [adobe(0)] });
    expect(decodeJpeg(marked).adobeColorTransform).toBe(0);
    expect(decodedRows(marked)).toStrictEqual(decodedRows(plain, { colorTransform: 0 }));
    expect(decodedRows(marked)).not.toStrictEqual(decodedRows(plain));
    const untransformed = Array.from({ length: 8 }, () => Uint8Array.from(Array.from({ length: 8 }, () => [129, 144, 112]).flat()));
    expect(decodedRows(plain, { colorTransform: 0 })).toStrictEqual(untransformed);
  });

  it.each([
    ['shorter than 12 bytes', segment(0xee, [...Array.from('Adobe', character => character.codePointAt(0) ?? 0), 0, 100, 0, 0, 0, 0])],
    ['with another identifier', adobe(0, 'Adobf')],
  ])('ignores an APP14 segment %s', (_, marker) => {
    const plain = dcJpeg(COLOUR);
    const marked = dcJpeg({ ...COLOUR, before: [marker] });
    expect(decodeJpeg(marked).adobeColorTransform).toBeUndefined();
    expect(decodedRows(marked)).toStrictEqual(decodedRows(plain));
  });

  it('refuses an Adobe transform of 2 on a grey image', () => {
    expect(failure(() => decodeJpeg(dcJpeg({ width: 8, height: 8, differences: [0], before: [adobe(2)] })))).toStrictEqual({
      type: 'unsupported',
      reason: 'jpeg-color-transform',
    });
  });

  it('ignores colorTransform 1 on a grey image', () => {
    const bytes = dcJpeg({ width: 16, height: 8, differences: [1, 1] });
    expect(decodedRows(bytes, { colorTransform: 1 })).toStrictEqual(banded(8, [129, 130]));
  });
});

describe('jpeg limits', () => {
  it('counts every component against maxDecodedBytes', () => {
    // 8 × 8 samples of three components are 192 bytes.
    expect(() => decodeJpeg(dcJpeg(COLOUR), { maxDecodedBytes: 191 })).toThrow(ResourceLimitError);
    expect(() => decodeJpeg(dcJpeg(COLOUR), { maxDecodedBytes: 191 })).toThrow(expect.objectContaining({ reason: 'max-decoded-bytes' }));
    expect(decodeJpeg(dcJpeg(COLOUR), { maxDecodedBytes: 192 }).components).toBe(3);
  });

  it('counts every sampled data unit against maxRowBytes', () => {
    // One 2 × 2 MCU holds six data units of 64 bytes, and the 16-pixel row holds 48 interleaved samples: 432 bytes.
    const subsampled = dcJpeg({ width: 16, height: 16, sampling: [0x22, 0x11, 0x11], differences: [0, 0, 0, 0, 0, 0] });
    expect(() => decodeJpeg(subsampled, { maxRowBytes: 431 })).toThrow(ResourceLimitError);
    expect(() => decodeJpeg(subsampled, { maxRowBytes: 431 })).toThrow(expect.objectContaining({ reason: 'max-row-bytes' }));
    expect(decodedRows(subsampled, { maxRowBytes: 432 })).toHaveLength(16);
  });

  it('counts all four components against maxDecodedBytes', () => {
    // 8 × 8 samples of four components are 256 bytes.
    expect(() => decodeJpeg(dcJpeg(FOUR), { maxDecodedBytes: 255 })).toThrow(ResourceLimitError);
    expect(() => decodeJpeg(dcJpeg(FOUR), { maxDecodedBytes: 255 })).toThrow(expect.objectContaining({ reason: 'max-decoded-bytes' }));
    expect(decodedRows(dcJpeg(FOUR), { maxDecodedBytes: 256 })).toStrictEqual(AS_STORED);
  });

  it('counts the data units of four differently sampled components against maxRowBytes', () => {
    // Two 2 × 2 MCUs across hold 2 × 10 data units of 64 bytes, and the 17-pixel row holds 68 interleaved samples: 1348 bytes.
    const image = sampled(17, 16, [0x22, 0x11, 0x11, 0x22]);
    expect(() => decodeJpeg(dcJpeg(image), { maxRowBytes: 1347 })).toThrow(ResourceLimitError);
    expect(() => decodeJpeg(dcJpeg(image), { maxRowBytes: 1347 })).toThrow(expect.objectContaining({ reason: 'max-row-bytes' }));
    expect(decodedRows(dcJpeg(image), { maxRowBytes: 1348 })).toStrictEqual(dcSamples(image));
  });

  it('counts one data unit per MCU of a subsampled grey frame against maxRowBytes', () => {
    // A one-component scan is non-interleaved, so the 24-pixel row holds three data units of 64 bytes and 24 samples: 216 bytes.
    const image = sampled(24, 9, [0x22]);
    expect(() => decodeJpeg(dcJpeg(image), { maxRowBytes: 215 })).toThrow(ResourceLimitError);
    expect(() => decodeJpeg(dcJpeg(image), { maxRowBytes: 215 })).toThrow(expect.objectContaining({ reason: 'max-row-bytes' }));
    expect(decodedRows(dcJpeg(image), { maxRowBytes: 216 })).toStrictEqual(dcSamples(image));
  });

  it('checks both limits from the headers before reading the entropy-coded data', () => {
    // A 4096 × 4096 four-component frame is 64 MiB of samples, and the scan's data ends without an EOI marker, which reading it first would report as truncated.
    const components = [0x41, 0x11, 0x11, 0x41].map((factors, index) => [index + 1, factors, 0]);
    const header = [Q_ONE, DC_ZERO, AC_EOB, sof({ height: 4096, width: 4096, components }), sos(components.map(([id = 0]) => [id, 0x00]))];
    const unterminated = Uint8Array.from([0xff, 0xd8, ...header.flat(), ...new Uint8Array(4096)]);
    expect(failure(() => decodeJpeg(unterminated, { maxDecodedBytes: 2 ** 30 }))).toStrictEqual({ type: 'parse', reason: 'image-truncated' });
    expect(() => decodeJpeg(unterminated)).toThrow(ResourceLimitError);
    expect(() => decodeJpeg(unterminated)).toThrow(expect.objectContaining({ reason: 'max-decoded-bytes' }));
    expect(() => decodeJpeg(unterminated, { maxDecodedBytes: 2 ** 30, maxRowBytes: 1024 })).toThrow(expect.objectContaining({ reason: 'max-row-bytes' }));
  });

  it('refuses an infinite limit', () => {
    expect(() => decodeJpeg(grayJpeg([0x3f]), { maxDecodedBytes: Number.POSITIVE_INFINITY })).toThrow(InvalidArgumentError);
    expect(() => decodeJpeg(grayJpeg([0x3f]), { maxRowBytes: Number.POSITIVE_INFINITY })).toThrow(InvalidArgumentError);
  });
});

interface Block {
  /** The quantized DC coefficient itself, not its difference from the previous block. */
  readonly dc: number;
  /** Quantized AC coefficients in zigzag order; index 0 is not used. */
  readonly zigzag: ReadonlyArray<number>;
}

interface ScanPlan {
  /** Frame component indices, in frame order. */
  readonly group: ReadonlyArray<number>;
  readonly interval?: number;
  /** Segments written before this scan's DRI and SOS segments. */
  readonly before?: ReadonlyArray<ReadonlyArray<number>>;
  /** The Huffman table selector byte of every component of the scan, Td × 16 + Ta. */
  readonly selector?: number;
  /** Ss, Se and Ah/Al for a progressive scan. */
  readonly spectral?: readonly [number, number, number];
}

interface MultiScanImage {
  readonly width: number;
  readonly height: number;
  readonly sampling: ReadonlyArray<number>;
  /** Each component's blocks over its grid padded to whole MCUs, in raster order. */
  readonly blocks: ReadonlyArray<ReadonlyArray<Block>>;
}

const paddedColumns = (image: { readonly width: number; readonly height: number; readonly sampling: ReadonlyArray<number> }, component: number): number => {
  const { factors, mcuColumns } = layout(image);
  return mcuColumns * (factors[component]?.horizontal ?? Number.NaN);
};

// ITU-T T.81 (1992), A.1.1, A.2.2 and A.2.4: a non-interleaved scan codes ⌈xi / 8⌉ × ⌈yi / 8⌉ blocks, xi = ⌈X × Hi / Hmax⌉ and yi = ⌈Y × Vi / Vmax⌉.
const ownGrid = (image: { readonly width: number; readonly height: number; readonly sampling: ReadonlyArray<number> }, component: number) => {
  const { factors, maxHorizontal, maxVertical } = layout(image);
  const factor = factors[component] ?? { horizontal: Number.NaN, vertical: Number.NaN };
  return {
    columns: Math.ceil(Math.ceil((image.width * factor.horizontal) / maxHorizontal) / 8),
    rows: Math.ceil(Math.ceil((image.height * factor.vertical) / maxVertical) / 8),
  };
};

// The entropy-coded data of a scan: MCUs over the frame's MCU grid when it interleaves (A.2.3), single blocks over the component's own grid when it does not (A.2.2), each DC coded as its difference from the previous block of its component, reset at every restart.
const scanData = (image: MultiScanImage, plan: ScanPlan): Array<number> => {
  const { factors, mcuColumns, mcuRows } = layout(image);
  const interleaved = plan.group.length > 1;
  const grid = interleaved ? { columns: mcuColumns, rows: mcuRows } : ownGrid(image, plan.group[0] ?? Number.NaN);
  const interval = plan.interval ?? 0;
  const [start, , approximation] = plan.spectral ?? [0, 63, 0];
  const low = approximation & 15;
  const entropy: Array<number> = [];
  const predictors = plan.group.map(() => 0);
  let bits = '';
  let restarts = 0;
  for (let mcu = 0; mcu < grid.columns * grid.rows; mcu++) {
    if (interval > 0 && mcu > 0 && mcu % interval === 0) {
      entropy.push(...entropyBytes(bits), 0xff, 0xd0 + (restarts % 8));
      restarts++;
      bits = '';
      predictors.fill(0);
    }
    const column = mcu % grid.columns;
    const row = Math.floor(mcu / grid.columns);
    for (const [position, component] of plan.group.entries()) {
      const across = interleaved ? (factors[component]?.horizontal ?? Number.NaN) : 1;
      const down = interleaved ? (factors[component]?.vertical ?? Number.NaN) : 1;
      for (let vertical = 0; vertical < down; vertical++) {
        for (let horizontal = 0; horizontal < across; horizontal++) {
          const block = image.blocks[component]?.[(row * down + vertical) * paddedColumns(image, component) + column * across + horizontal];
          if (block === undefined) {
            throw new Error('the image has no block there');
          }
          if (start > 0) {
            bits += acUnitBits(block.zigzag);
          } else if (approximation >= 16) {
            bits += String((block.dc >> low) & 1);
          } else {
            const dc = block.dc >> low;
            bits += dcBits(dc - (predictors[position] ?? 0));
            predictors[position] = dc;
            if (plan.spectral === undefined) {
              bits += acUnitBits(block.zigzag);
            }
          }
        }
      }
    }
  }
  return [...entropy, ...entropyBytes(bits)];
};

// A JPEG of `image` coded in the scans `plans`, with quantization table 0 for components 1 and 4 and table 1 for components 2 and 3 unless `quantization` gives the tables.
const multiScanJpeg = (
  image: MultiScanImage,
  plans: ReadonlyArray<ScanPlan>,
  options: { readonly quantization?: ReadonlyArray<ReadonlyArray<number>>; readonly tables?: ReadonlyArray<ReadonlyArray<number>> } = {},
): Uint8Array => {
  const components = image.sampling.map((factors, index) => [index + 1, factors, index === 0 || index === 3 ? 0 : 1]);
  const quantization = options.quantization ?? [
    dqt(
      0,
      Array.from({ length: 64 }, (_, index) => 1 + ((index * 7) % 13)),
    ),
    dqt(
      1,
      Array.from({ length: 64 }, (_, index) => 2 + ((index * 5) % 17)),
    ),
  ];
  return jpeg(
    [
      ...quantization,
      ...(options.tables ?? [DC_CATEGORIES, AC_FULL]),
      sof({ height: image.height, width: image.width, components, marker: plans.some(plan => plan.spectral !== undefined) ? 0xc2 : 0xc0 }),
      ...plans.flatMap(plan => [
        ...(plan.before ?? []),
        dri(plan.interval ?? 0),
        sos(
          plan.group.map(component => [component + 1, plan.selector ?? 0]),
          plan.spectral,
        ),
        scanData(image, plan),
      ]),
    ],
    [],
  );
};

// Blocks holding only a DC coefficient, distinct from block to block and from component to component.
const dcOnly = (image: { readonly width: number; readonly height: number; readonly sampling: ReadonlyArray<number> }): Array<Array<Block>> => {
  const { factors, mcuColumns, mcuRows } = layout(image);
  return factors.map((factor, component) =>
    Array.from({ length: mcuColumns * factor.horizontal * mcuRows * factor.vertical }, (_, index) => ({
      dc: ((index * 7 + component * 19) % 41) - 20,
      zigzag: [],
    })),
  );
};

// The rows of DC-only blocks under a quantization value of 8 for every DC: each block is the uniform sample 128 + DC, and output pixel (x, y) reads component sample (⌊x × Hi / Hmax⌋, ⌊y × Vi / Vmax⌋).
const dcOnlyRows = (image: MultiScanImage): Array<Uint8Array> => {
  const { factors, maxHorizontal, maxVertical } = layout(image);
  return Array.from({ length: image.height }, (_, y) =>
    Uint8Array.from({ length: image.width * factors.length }, (_, index) => {
      const component = index % factors.length;
      const factor = factors[component] ?? { horizontal: Number.NaN, vertical: Number.NaN };
      const x = Math.floor(index / factors.length);
      const row = Math.floor(Math.floor((y * factor.vertical) / maxVertical) / 8);
      const column = Math.floor(Math.floor((x * factor.horizontal) / maxHorizontal) / 8);
      return 128 + (image.blocks[component]?.[row * paddedColumns(image, component) + column]?.dc ?? Number.NaN);
    }),
  );
};

const Q1_EIGHT = dqt(1, [8, ...ones(63)]);

const dcImage = (width: number, height: number, sampling: ReadonlyArray<number>): MultiScanImage => ({
  width,
  height,
  sampling,
  blocks: dcOnly({ width, height, sampling }),
});

const separately = (count: number): Array<ScanPlan> => Array.from({ length: count }, (_, component) => ({ group: [component] }));

// Decodes without converting colour, so that each component's samples can be read directly.
const storedRows = (bytes: Uint8Array, options: DecodeJpegOptions = {}): Array<Uint8Array> => decodedRows(bytes, { ...options, colorTransform: 0 });

// The code of a DC difference under DC_CATEGORIES, its category as four bits and then its magnitude bits, followed by EOB as 0.
const code = (difference: number): string => {
  const category = difference === 0 ? 0 : Math.abs(difference).toString(2).length;
  return `${category.toString(2).padStart(4, '0')}${category === 0 ? '' : magnitudeBits(difference, category)}0`;
};
// The Y samples of every pixel, decoded without colour conversion.
const luma = (bytes: Uint8Array): Array<number> => storedRows(bytes).flatMap(row => [...row].filter((_, index) => index % 3 === 0));

describe('jpeg frames coded in several scans', () => {
  it.each([
    // Y codes 3 × 2 blocks of its 4 × 2 padded grid, and the interleaved scan of Cb and Cr walks the frame's 2 × 1 MCUs of Cb 2 × 1 and Cr 1 × 1, not MCUs of the scan's own largest factors.
    ['17 × 9 sampled 2 × 2, 2 × 1, 1 × 1 as Y, then Cb and Cr interleaved', dcImage(17, 9, [0x22, 0x21, 0x11]), [{ group: [0] }, { group: [1, 2] }]],
    ['17 × 9 sampled 2 × 2, 1 × 1, 1 × 1 one component per scan', dcImage(17, 9, [0x22, 0x11, 0x11]), separately(3)],
    ['25 × 17 sampled 3 × 2, 2 × 1, 1 × 1 one component per scan', dcImage(25, 17, [0x32, 0x21, 0x11]), separately(3)],
    ['1 × 25 sampled 1 × 4, 1 × 3, 1 × 1 one component per scan', dcImage(1, 25, [0x14, 0x13, 0x11]), separately(3)],
    ['33 × 1 sampled 4 × 1, 3 × 1, 1 × 1 one component per scan', dcImage(33, 1, [0x41, 0x31, 0x11]), separately(3)],
    ['four components, Cr scanned before Y', dcImage(19, 11, [0x22, 0x11, 0x11, 0x22]), [{ group: [2] }, { group: [0, 1] }, { group: [3] }]],
  ] as const)('decodes %s', (_, image, plans) => {
    const decoded = decodeJpeg(multiScanJpeg(image, plans, { quantization: [Q_EIGHT, Q1_EIGHT] }), { colorTransform: 0 });
    expect({ scans: decoded.scans, rows: [...decoded.rows()] }).toStrictEqual({ scans: plans.length, rows: dcOnlyRows(image) });
  });

  it('decodes a frame of 11 data units per MCU whose components are each coded in a scan of their own', () => {
    // ITU-T T.81 (1992), B.2.3 bounds the data units of an interleaved scan's MCU, summed over that scan's components.
    const image = dcImage(19, 21, [0x33, 0x11, 0x11]);
    expect(storedRows(multiScanJpeg(image, [{ group: [0] }, { group: [1, 2] }], { quantization: [Q_EIGHT, Q1_EIGHT] }))).toStrictEqual(dcOnlyRows(image));
    const crowded = dcImage(19, 21, [0x33, 0x22, 0x11]);
    // Y and Cb interleaved are 9 + 4 = 13 data units; Cb and Cr are 5.
    expect(storedRows(multiScanJpeg(crowded, [{ group: [0] }, { group: [1, 2] }], { quantization: [Q_EIGHT, Q1_EIGHT] }))).toStrictEqual(dcOnlyRows(crowded));
    expect(failure(() => decodeJpeg(multiScanJpeg(crowded, [{ group: [0, 1] }, { group: [2] }], { quantization: [Q_EIGHT, Q1_EIGHT] })))).toStrictEqual({
      type: 'parse',
      reason: 'image-invalid',
    });
  });

  it('decodes each scan with the restart interval in effect at its SOS marker', () => {
    const image = dcImage(40, 24, [0x22, 0x11, 0x11]);
    const plans = [
      { group: [0], interval: 1 },
      { group: [1], interval: 0 },
      { group: [2], interval: 2 },
    ];
    const bytes = multiScanJpeg(image, plans, { quantization: [Q_EIGHT, Q1_EIGHT] });
    expect(storedRows(bytes)).toStrictEqual(dcOnlyRows(image));
    // Y's 15 blocks have 14 restart markers and Cr's 6 have 2, RST0 to RST7 then RST0 again within Y.
    expect(bytes.filter((value, index) => bytes[index - 1] === 0xff && value >= 0xd0 && value <= 0xd7)).toHaveLength(16);
  });

  it('decodes each scan with the Huffman tables installed when its SOS marker is read', () => {
    // Code 0 is DC category 1 for the first scan and category 2 for the second, the table libjpeg-turbo latches the same way.
    const first = dht(0x00, [1], [1]);
    const second = dht(0x00, [1], [2]);
    const bytes = jpeg(
      [
        Q_EIGHT,
        first,
        AC_EOB,
        sof({ height: 8, width: 8, components: [1, 2, 3].map(id => [id, 0x11, 0]) }),
        sos([[1, 0x00]]),
        // DC +1, then EOB.
        entropyBytes('010'),
        second,
        sos([
          [2, 0x00],
          [3, 0x00],
        ]),
        // DC +3 for Cb and for Cr, each followed by EOB.
        entropyBytes('0110' + '0110'),
      ],
      [],
    );
    expect(storedRows(bytes)).toStrictEqual(Array.from({ length: 8 }, () => Uint8Array.from(Array.from({ length: 8 }, () => [129, 131, 131]).flat())));
  });

  describe('JFIF major version', () => {
    it('reports the first major version other than 1, whichever segments follow it', () => {
      const bytes = jfifJpeg([app0('JFIF\0', 1), app0('JFIF\0', 3, 13), app0('JFIFX', 4), app0('JFIF\0', 0)], [app0('JFIF\0', 7)]);
      expect(decodeJpeg(bytes).unexpectedJfifMajorVersion).toBe(0);
      expect(decodeJpeg(jfifJpeg([app0('JFIF\0', 2), app0('JFIF\0', 0)], [])).unexpectedJfifMajorVersion).toBe(2);
    });

    it('reports a major version other than 1 in a segment between scans', () => {
      const bytes = jfifJpeg([app0('JFIF\0', 1), app0('JFIF\0', 1)], [app0('JFIF\0', 7), app0('JFIF\0', 9)]);
      expect(decodeJpeg(bytes).unexpectedJfifMajorVersion).toBe(7);
    });

    it('keeps the first major version other than 1 when a segment of version 1 follows it, before the frame and between scans', () => {
      expect(decodeJpeg(jfifJpeg([app0('JFIF\0', 2), app0('JFIF\0', 1)], [])).unexpectedJfifMajorVersion).toBe(2);
      expect(decodeJpeg(jfifJpeg([app0('JFIF\0', 2)], [app0('JFIF\0', 1)])).unexpectedJfifMajorVersion).toBe(2);
      expect(decodeJpeg(jfifJpeg([app0('JFIF\0', 1)], [app0('JFIF\0', 7), app0('JFIF\0', 1)])).unexpectedJfifMajorVersion).toBe(7);
    });

    it('reports undefined when every segment with its fixed fields has major version 1 or none is a JFIF segment', () => {
      const unrelated = [app0('JFIF\0', 3, 13), app0('JFIFX', 4), app0('JFXX\0', 5)];
      expect(decodeJpeg(jfifJpeg([app0('JFIF\0', 1), ...unrelated, app0('JFIF\0', 1)], [app0('JFIF\0', 1)])).unexpectedJfifMajorVersion).toBeUndefined();
      expect(decodeJpeg(jfifJpeg(unrelated, [])).unexpectedJfifMajorVersion).toBeUndefined();
      expect(decodeJpeg(dcJpeg(COLOUR)).unexpectedJfifMajorVersion).toBeUndefined();
    });
  });

  it('dequantizes each component with the table installed when its scan starts', () => {
    // ITU-T T.81 (1992), B.2.2: table 0 is 8 for Y's scan and 16 for the scan of Cb and Cr, as libjpeg-turbo latches it; a DC of 1 gives 128 + q / 8.
    const bytes = jpeg(
      [
        Q_EIGHT,
        DC_CATEGORIES,
        AC_EOB,
        sof({ height: 8, width: 8, components: [1, 2, 3].map(id => [id, 0x11, 0]) }),
        sos([[1, 0x00]]),
        entropyBytes(`${dcBits(8)}0`),
        dqt(0, [16, ...ones(63)]),
        sos([
          [2, 0x00],
          [3, 0x00],
        ]),
        entropyBytes(`${dcBits(8)}0${dcBits(8)}0`),
      ],
      [],
    );
    expect(storedRows(bytes)).toStrictEqual(Array.from({ length: 8 }, () => Uint8Array.from(Array.from({ length: 8 }, () => [136, 144, 144]).flat())));
  });

  it('reads the colour transform, ICC profile and orientation only from the segments before the first scan', () => {
    const image = dcImage(8, 8, [0x11, 0x11, 0x11]);
    // ICC.1:2022, Annex B.4: one ICC_PROFILE chunk of four bytes; TIFF 6.0 and Exif: a little-endian IFD0 whose one entry is Orientation (0x0112), SHORT, 6.
    const icc = segment(0xe2, [...Array.from('ICC_PROFILE', character => character.codePointAt(0) ?? 0), 0, 1, 1, 1, 2, 3, 4]);
    const exif = segment(0xe1, [
      ...Array.from('Exif', character => character.codePointAt(0) ?? 0),
      0,
      0,
      0x49,
      0x49,
      42,
      0,
      8,
      0,
      0,
      0,
      1,
      0,
      0x12,
      0x01,
      3,
      0,
      1,
      0,
      0,
      0,
      6,
      0,
      0,
      0,
      0,
      0,
      0,
      0,
    ]);
    const plain = multiScanJpeg(image, separately(3), { quantization: [Q_EIGHT, Q1_EIGHT] });
    // The same segments before the frame header are read, so the fixture is one the decoder reads.
    const leading = decodeJpeg(multiScanJpeg(image, separately(3), { quantization: [adobe(0), icc, exif, Q_EIGHT, Q1_EIGHT] }));
    expect({ transform: leading.adobeColorTransform, icc: leading.iccProfile, orientation: leading.orientation }).toStrictEqual({
      transform: 0,
      icc: Uint8Array.of(1, 2, 3, 4),
      orientation: 6,
    });
    const marked = decodeJpeg(
      multiScanJpeg(image, [{ group: [0] }, { group: [1], before: [adobe(0), icc, exif] }, { group: [2] }], { quantization: [Q_EIGHT, Q1_EIGHT] }),
    );
    expect({ transform: marked.adobeColorTransform, icc: marked.iccProfile, orientation: marked.orientation }).toStrictEqual({
      transform: undefined,
      icc: undefined,
      orientation: undefined,
    });
    expect([...marked.rows()]).toStrictEqual(decodedRows(plain));
    expect(decodedRows(plain)).not.toStrictEqual(storedRows(plain));
  });

  it('reports the scans and the coefficient bytes of a frame in one scan and in several', () => {
    const image = dcImage(17, 9, [0x22, 0x11, 0x11]);
    const one = decodeJpeg(multiScanJpeg(image, [{ group: [0, 1, 2] }], { quantization: [Q_EIGHT, Q1_EIGHT] }));
    const three = decodeJpeg(multiScanJpeg(image, separately(3), { quantization: [Q_EIGHT, Q1_EIGHT] }));
    // 4 × 2 Y blocks and 2 × 1 blocks each of Cb and Cr, 128 bytes each.
    expect([
      { scans: one.scans, coefficientBytes: one.coefficientBytes },
      { scans: three.scans, coefficientBytes: three.coefficientBytes },
    ]).toStrictEqual([
      { scans: 1, coefficientBytes: 0 },
      { scans: 3, coefficientBytes: 12 * 128 },
    ]);
    expect([...three.rows()]).toStrictEqual([...one.rows()]);
  });

  it.each([
    ['a component coded in no scan', separately(2), []],
    ['a component coded in two scans', [...separately(3), { group: [1] }], []],
    ['a component coded twice in one scan', [{ group: [0] }, { group: [1, 1] }, { group: [2] }], []],
    ['a quantization table after the last scan', separately(3), [Q_EIGHT]],
    ['a comment after the last scan', separately(3), [segment(0xfe, [1])]],
    [
      'a frame header after the first scan',
      [{ group: [0], before: [] }, { group: [1], before: [sof({ height: 8, width: 8, components: [[1, 0x11, 0]] })] }, { group: [2] }],
      [],
    ],
  ] as const)('refuses %s as invalid', (_, plans, trailing) => {
    const image = dcImage(8, 8, [0x11, 0x11, 0x11]);
    const bytes = multiScanJpeg(image, plans, { quantization: [Q_EIGHT, Q1_EIGHT] });
    const ended = Uint8Array.from([...bytes.subarray(0, -2), ...trailing.flat(), 0xff, 0xd9]);
    expect(failure(() => decodeJpeg(ended))).toStrictEqual({ type: 'parse', reason: 'image-invalid' });
  });

  it('refuses a sequential scan whose spectral selection or successive approximation is not 0, 63, 0 as invalid', () => {
    // ITU-T T.81 (1992), B.2.3 and Table B.3: a sequential scan has Ss 0, Se 63, Ah 0 and Al 0.
    for (const spectral of [
      [1, 63, 0],
      [0, 62, 0],
      [0, 63, 0x10],
      [0, 63, 0x01],
    ]) {
      expect(failure(() => decodeJpeg(jpeg([Q_ONE, DC_ZERO, AC_EOB, GRAY_FRAME, sos([[1, 0x00]], spectral)], [0x3f])))).toStrictEqual({
        type: 'parse',
        reason: 'image-invalid',
      });
    }
  });

  it('refuses a DC coefficient outside the 16-bit range of the coefficient buffer', () => {
    // Each block's DC adds its difference to the previous block's, and an 8-bit frame's largest difference is 2,047 (ITU-T T.81 (1992), Table F.1), so 16 such steps and one more reach each end of the range.
    const tables = [Q_ONE, DC_CATEGORIES, AC_EOB];
    const lumaBlocks = (differences: ReadonlyArray<number>): Uint8Array =>
      jpeg(
        [
          ...tables,
          sof({ height: 8, width: 8 * differences.length, components: [1, 2, 3].map(id => [id, 0x11, 0]) }),
          sos([[1, 0x00]]),
          entropyBytes(differences.map(difference => code(difference)).join('')),
          sos([[2, 0x00]]),
          entropyBytes(code(0).repeat(differences.length)),
          sos([[3, 0x00]]),
          entropyBytes(code(0).repeat(differences.length)),
        ],
        [],
      );
    const up = [...Array.from({ length: 16 }, () => 2047), 15];
    const down = [...Array.from({ length: 16 }, () => -2047), -16];
    // 32,767 and −32,768 are stored; 128 + DC / 8 saturates to 255 and 0 in every block, whose DCs are all at least 2,047 from 0.
    expect(luma(lumaBlocks(up))).toStrictEqual(Array.from({ length: 8 * 8 * 17 }, () => 255));
    expect(luma(lumaBlocks(down))).toStrictEqual(Array.from({ length: 8 * 8 * 17 }, () => 0));
    for (const differences of [
      [...up, 1],
      [...down, -1],
    ]) {
      const image = decodeJpeg(lumaBlocks(differences));
      expect(failure(() => [...image.rows()])).toStrictEqual({ type: 'parse', reason: 'image-invalid' });
    }
  });

  it('reports a file cut between scans as truncated', () => {
    const bytes = multiScanJpeg(dcImage(17, 9, [0x22, 0x11, 0x11]), [
      { group: [0], before: [segment(0xfe, [1])] },
      { group: [1, 2], interval: 1 },
    ]);
    expect(outcome(bytes)).toBe('decoded');
    for (let length = 0; length < bytes.length; length++) {
      expect(failure(() => decodedRows(bytes.subarray(0, length)))).toStrictEqual({ type: 'parse', reason: 'image-truncated' });
    }
  });
});

// The steps reading the headers takes: one per marker segment, 64 per quantization table, 16 plus the value count per Huffman table, and every entropy-coded byte.
const headerSteps = (input: {
  readonly segments: number;
  readonly quantizationTables: number;
  readonly huffmanValues: ReadonlyArray<number>;
  readonly entropy: number;
}): number => input.segments + 64 * input.quantizationTables + input.huffmanValues.reduce((sum, count) => sum + 16 + count, 0) + input.entropy;

// The entropy-coded bytes of each scan: from the end of its SOS segment to the next marker other than a stuffed byte or RSTm.
const scanDataLengths = (bytes: Uint8Array): Array<number> =>
  [...bytes.entries()].flatMap(([index, value]) => {
    if (value !== 0xda || bytes[index - 1] !== 0xff) {
      return [];
    }
    const start = index + 1 + (bytes[index + 1] ?? 0) * 256 + (bytes[index + 2] ?? 0);
    let end = start;
    while (!(bytes[end] === 0xff && bytes[end + 1] !== 0 && !((bytes[end + 1] ?? 0) >= 0xd0 && (bytes[end + 1] ?? 0) <= 0xd7))) {
      end++;
    }
    return [end - start];
  });

const EIGHTH = { scale: 'eighth' } as const;
const DC_QUANTIZATION = [17, 11, 11, 17] as const;
const SCALED_QUANTIZATION = [
  dqt(0, [DC_QUANTIZATION[0], ...Array.from({ length: 63 }, () => 13)]),
  dqt(1, [DC_QUANTIZATION[1], ...Array.from({ length: 63 }, () => 9)]),
];

const detailedImage = (width: number, height: number, sampling: ReadonlyArray<number>): MultiScanImage => ({
  width,
  height,
  sampling,
  blocks: dcOnly({ width, height, sampling }).map((blocks, component) =>
    blocks.map((_, index) => ({ dc: ((index * 31 + component * 47 + 13) % 201) - 100, zigzag: [0, 231, -179] })),
  ),
});

const scaledFixture = (image: MultiScanImage, mode: 'baseline' | 'sequential scans' | 'progressive', interval: number, transform?: number): Uint8Array => {
  const group = image.sampling.map((_, index) => index);
  const before = transform === undefined ? [] : [adobe(transform)];
  const plans: ReadonlyArray<ScanPlan> =
    mode === 'baseline'
      ? [{ group, interval, before }]
      : mode === 'sequential scans'
        ? group.map(index => ({ group: [index], interval, before: index === 0 ? before : [] }))
        : [
            { group, interval, before, spectral: [0, 0, 1] },
            ...group.map(index => ({ group: [index], interval, spectral: [1, 63, 0] as const })),
            { group, interval, spectral: [0, 0, 0x10] },
          ];
  return multiScanJpeg(image, plans, { quantization: SCALED_QUANTIZATION });
};

// First principles from the fixture's quantized DC values: the zero-frequency term has weight 1/8 (ITU-T T.81, A.3.3), then the sample is level-shifted and clamped before colour conversion.
const eighthRows = (image: MultiScanImage, transform?: number): Array<Uint8Array> => {
  const { factors, maxHorizontal, maxVertical } = layout(image);
  const count = factors.length;
  return Array.from({ length: Math.ceil(image.height / 8) }, (_, y) =>
    Uint8Array.from(
      Array.from({ length: Math.ceil(image.width / 8) }, (_, x) => {
        const stored = factors.map(({ horizontal, vertical }, component) => {
          const row = Math.floor((y * vertical) / maxVertical);
          const column = Math.floor((x * horizontal) / maxHorizontal);
          const dc = image.blocks[component]?.[row * paddedColumns(image, component) + column]?.dc ?? Number.NaN;
          return clamped(128 + (dc * (DC_QUANTIZATION[component] ?? Number.NaN)) / 8);
        });
        if ((transform ?? (count === 3 ? 1 : 0)) === 0 || count === 1) {
          return stored;
        }
        const rgb = ycbcrToRgb(Uint8Array.from(stored.slice(0, 3)));
        return count === 3 ? [...rgb] : [...rgb.map(value => 255 - value), stored[3] ?? Number.NaN];
      }).flat(),
    ),
  );
};

const grayProgressiveWithAc = (
  ac: ReadonlyArray<number>,
  options: { readonly dc?: ReadonlyArray<number>; readonly restart?: boolean; readonly table?: ReadonlyArray<number> } = {},
): Uint8Array =>
  jpeg(
    [
      Q_ONE,
      DC_ZERO,
      options.table ?? AC_EOB,
      ...(options.restart ? [dri(1)] : []),
      sof({ width: options.restart ? 16 : 8, height: 8, components: [[1, 0x11, 0]], marker: 0xc2 }),
      sos([[1, 0]], [0, 0, 0]),
      options.dc ?? (options.restart ? [0x7f, 0xff, 0xd0, 0x7f] : [0x7f]),
      sos([[1, 0]], [1, 63, 0]),
    ],
    ac,
  );

describe('jpeg eighth-scale decoding', () => {
  describe.each(['baseline', 'progressive'] as const)('%s frames', mode => {
    it.each([
      { name: '1 × 1 grey', image: detailedImage(1, 1, [0x11]), interval: 0 },
      { name: '7 × 5 grey', image: detailedImage(7, 5, [0x11]), interval: 0 },
      { name: '17 × 33 grey with restarts', image: detailedImage(17, 33, [0x11]), interval: 1 },
      { name: '17 × 33 4:4:4', image: detailedImage(17, 33, [0x11, 0x11, 0x11]), interval: 0 },
      { name: '17 × 33 4:2:0 with restarts', image: detailedImage(17, 33, [0x22, 0x11, 0x11]), interval: 1 },
      { name: '17 × 33 4:2:2 with restarts', image: detailedImage(17, 33, [0x21, 0x11, 0x11]), interval: 2 },
      { name: '17 × 33 Adobe CMYK', image: detailedImage(17, 33, [0x11, 0x11, 0x11, 0x11]), interval: 0, transform: 0 },
      { name: '17 × 33 Adobe YCCK with restarts', image: detailedImage(17, 33, [0x22, 0x11, 0x11, 0x22]), interval: 1, transform: 2 },
    ])('returns the DC samples of $name', ({ image, interval, transform }) => {
      const bytes = scaledFixture(image, mode, interval, transform);
      const decoded = decodeJpeg(bytes, EIGHTH);
      const count = image.sampling.length;
      const progressive = mode === 'progressive';
      expect({
        width: decoded.width,
        height: decoded.height,
        frameWidth: decoded.frameWidth,
        frameHeight: decoded.frameHeight,
        scale: decoded.scale,
        progressive: decoded.progressive,
        scans: decoded.scans,
        colorSpace: decoded.colorSpace,
        components: decoded.components,
        adobeColorTransform: decoded.adobeColorTransform,
        invertedCmyk: decoded.invertedCmyk,
        coefficientBytes: decoded.coefficientBytes,
      }).toStrictEqual({
        width: Math.ceil(image.width / 8),
        height: Math.ceil(image.height / 8),
        frameWidth: image.width,
        frameHeight: image.height,
        scale: 'eighth',
        progressive,
        scans: progressive ? count + 2 : 1,
        colorSpace: count === 1 ? 'gray' : count === 3 ? 'rgb' : 'cmyk',
        components: count,
        adobeColorTransform: transform,
        invertedCmyk: count === 4,
        coefficientBytes: progressive ? unitCount(image) * 2 : 0,
      });
      expect([...decoded.rows()]).toStrictEqual(eighthRows(image, transform));
    });
  });

  it('returns the same DC samples when sequential components are coded in separate scans', () => {
    const image = detailedImage(17, 33, [0x22, 0x11, 0x11]);
    const decoded = decodeJpeg(scaledFixture(image, 'sequential scans', 1), EIGHTH);
    expect(decoded.coefficientBytes).toBe(72);
    const first = decoded.rows();
    const second = decoded.rows();
    const expected = eighthRows(image);
    expect(first.next().value).toStrictEqual(expected[0]);
    expect([...second]).toStrictEqual(expected);
    expect([...first]).toStrictEqual(expected.slice(1));
  });

  it('preserves full samples by default and when full scale is explicit', () => {
    const bytes = scaledFixture(detailedImage(17, 33, [0x22, 0x11, 0x11]), 'progressive', 1);
    const implicit = decodeJpeg(bytes);
    const explicit = decodeJpeg(bytes, { scale: 'full' });
    for (const decoded of [implicit, explicit]) {
      expect({
        width: decoded.width,
        height: decoded.height,
        frameWidth: decoded.frameWidth,
        frameHeight: decoded.frameHeight,
        scale: decoded.scale,
      }).toStrictEqual({
        width: 17,
        height: 33,
        frameWidth: 17,
        frameHeight: 33,
        scale: 'full',
      });
    }
    expect([...explicit.rows()]).toStrictEqual([...implicit.rows()]);
  });

  it('refuses an unrecognized scale', () => {
    const options: DecodeJpegOptions = {};
    Reflect.set(options, 'scale', 'half');
    expect(() => decodeJpeg(grayJpeg([0x3f]), options)).toThrow(InvalidArgumentError);
  });

  const image = detailedImage(17, 33, [0x22, 0x11, 0x11]);

  it.each([
    {
      name: 'non-interleaved DC scans',
      scans: [
        { group: [0], interval: 2, spectral: [0, 0, 0] },
        { group: [1], spectral: [0, 0, 0] },
        { group: [2], spectral: [0, 0, 0] },
      ],
    },
    {
      name: 'two DC refinements',
      scans: [
        { group: [0, 1, 2], spectral: [0, 0, 2] },
        { group: [0, 1, 2], spectral: [0, 0, 0x21] },
        { group: [0, 1, 2], spectral: [0, 0, 0x10] },
      ],
    },
    {
      name: 'a DC scan after another component’s AC scan',
      scans: [
        { group: [0, 1], spectral: [0, 0, 0] },
        { group: [0], spectral: [1, 63, 0] },
        { group: [2], spectral: [0, 0, 0] },
      ],
    },
  ] as const)('returns every DC sample with $name', ({ scans }) => {
    const bytes = multiScanJpeg(image, scans, { quantization: SCALED_QUANTIZATION });
    expect(storedRows(bytes, EIGHTH)).toStrictEqual(eighthRows(image, 0));
  });

  it.each([
    ['maxDecodedBytes', 45, 'max-decoded-bytes'],
    ['maxRowBytes', 21, 'max-row-bytes'],
    ['maxCoefficientBytes', 72, 'max-coefficient-bytes'],
    ['maxScans', 5, 'max-scans'],
  ] as const)('checks %s at the limit and one past', (option, limit, reason) => {
    const bytes = scaledFixture(image, 'progressive', 0);
    expect(decodedRows(bytes, { ...EIGHTH, [option]: limit })).toStrictEqual(eighthRows(image));
    const past = () => decodedRows(bytes, { ...EIGHTH, [option]: limit - 1 });
    expect(past).toThrow(ResourceLimitError);
    expect(past).toThrow(expect.objectContaining({ reason }));
  });

  it('still counts the full ICC profile against maxDecodedBytes', () => {
    const icc = segment(0xe2, [...new TextEncoder().encode('ICC_PROFILE\0'), 1, 1, 1, 2, 3, 4]);
    const bytes = dcJpeg({ width: 8, height: 8, differences: [7], before: [icc] });
    const at = decodeJpeg(bytes, { ...EIGHTH, maxDecodedBytes: 4 });
    expect(at.iccProfile).toStrictEqual(Uint8Array.of(1, 2, 3, 4));
    expect([...at.rows()]).toStrictEqual([Uint8Array.of(135)]);
    const past = () => decodeJpeg(bytes, { ...EIGHTH, maxDecodedBytes: 3 });
    expect(past).toThrow(ResourceLimitError);
    expect(past).toThrow(expect.objectContaining({ reason: 'max-decoded-bytes' }));
  });

  it('charges both passes for all scans at the work limit and one past', () => {
    const bytes = scaledFixture(image, 'progressive', 0);
    const entropy = scanDataLengths(bytes).reduce((sum, length) => sum + length, 0);
    // Two tables of each kind, one SOF and a DRI and SOS for each of the five scans.
    const header = headerSteps({ segments: 15, quantizationTables: 2, huffmanValues: [12, AC_SYMBOLS.length], entropy });
    expect(decodeJpeg(bytes, { ...EIGHTH, maxDecodeSteps: header }).scale).toBe('eighth');
    const pastHeader = () => decodeJpeg(bytes, { ...EIGHTH, maxDecodeSteps: header - 1 });
    expect(pastHeader).toThrow(ResourceLimitError);
    expect(pastHeader).toThrow(expect.objectContaining({ reason: 'max-decode-steps' }));
    // Two DC scans of 36 blocks, AC scans of 15, 6 and 6 blocks, and 36 padded blocks for dequantization.
    const rows = 36 * 2 + (15 + 6 + 6) * 63 + 36 * 64 + entropy;
    expect(decodedRows(bytes, { ...EIGHTH, maxDecodeSteps: rows })).toStrictEqual(eighthRows(image));
    const pastRows = () => decodedRows(bytes, { ...EIGHTH, maxDecodeSteps: rows - 1 });
    expect(pastRows).toThrow(ResourceLimitError);
    expect(pastRows).toThrow(expect.objectContaining({ reason: 'max-decode-steps' }));
  });

  it('validates the discarded AC symbols in a sequential scan and the DC entropy in a progressive scan', () => {
    const invalidAc = jpeg([Q_ONE, DC_ZERO, dht(0x10, [1], [0x10]), GRAY_FRAME, GRAY_SCAN], [0x3f]);
    const invalidDc = grayProgressiveWithAc([0x7f], { dc: [] });
    expect(failure(() => decodedRows(invalidAc, EIGHTH))).toStrictEqual({ type: 'parse', reason: 'image-invalid' });
    expect(failure(() => decodedRows(invalidDc, EIGHTH))).toStrictEqual({ type: 'parse', reason: 'image-truncated' });
    expect(decodedRows(grayProgressiveWithAc([0x7f]), EIGHTH)).toStrictEqual([Uint8Array.of(128)]);
  });

  it.each([
    { name: 'truncated AC code', entropy: [], reason: 'image-truncated' },
    { name: 'trailing AC data', entropy: [0x7f, 0], reason: 'image-invalid' },
    { name: 'invalid AC pad bits', entropy: [0x00], reason: 'image-invalid' },
  ])('skips $name after reading the scan header', ({ entropy, reason }) => {
    const bytes = grayProgressiveWithAc(entropy);
    expect(failure(() => decodedRows(bytes))).toStrictEqual({ type: 'parse', reason });
    expect(decodedRows(bytes, EIGHTH)).toStrictEqual([Uint8Array.of(128)]);
  });

  it('validates the selected AC table even when it skips the symbols', () => {
    const malformed = grayProgressiveWithAc([0x7f], { table: [] });
    expect(failure(() => decodedRows(malformed, EIGHTH))).toStrictEqual({ type: 'parse', reason: 'image-invalid' });
    expect(decodedRows(grayProgressiveWithAc([0x7f]), EIGHTH)).toStrictEqual([Uint8Array.of(128)]);
  });

  it('validates byte stuffing and present restart markers in skipped AC scans', () => {
    for (const entropy of [
      [0x7f, 0xff, 0xd1, 0x7f],
      [0xff, 0xff, 0],
      [0x7f, 0xff, 0xd0, 0x7f, 0xff, 0xd1],
    ]) {
      const malformed = grayProgressiveWithAc(entropy, { restart: true });
      expect(failure(() => decodedRows(malformed))).toStrictEqual({ type: 'parse', reason: 'image-invalid' });
      expect(failure(() => decodedRows(malformed, EIGHTH))).toStrictEqual({ type: 'parse', reason: 'image-invalid' });
    }
    expect(decodedRows(grayProgressiveWithAc([0x7f, 0xff, 0xd0, 0x7f], { restart: true }), EIGHTH)).toStrictEqual([Uint8Array.of(128, 128)]);
  });
});

const stepsFailure = (run: () => void): string | undefined => {
  try {
    run();
  } catch (error: unknown) {
    if (error instanceof ResourceLimitError) {
      return error.reason;
    }
    throw error;
  }
  return undefined;
};

// A grey 8 × 8 DC-only file with `comments` empty COM segments before its tables and frame header.
const commented = (comments: number): Uint8Array =>
  dcJpeg({ width: 8, height: 8, differences: [0], before: Array.from({ length: comments }, () => segment(0xfe, [])) });

// A grey 8 × 8 file whose one entropy-coded byte is followed by `fill` fill bytes before EOI.
const filledEnd = (fill: number): Uint8Array => grayJpeg([0x3f, ...Array.from({ length: fill }, () => 0xff)]);

// A grey 8 × 8 file whose scan is `length` zero bytes with no marker after them.
const unterminated = (length: number): Uint8Array =>
  Uint8Array.from([0xff, 0xd8, ...Q_ONE, ...DC_ZERO, ...AC_EOB, ...GRAY_FRAME, ...GRAY_SCAN, ...Array.from({ length }, () => 0)]);

describe('jpeg multi-scan limits', () => {
  // An 8 × 8 three-component frame, one component per scan: 3 blocks.
  const IMAGE = dcImage(8, 8, [0x11, 0x11, 0x11]);
  const BYTES = multiScanJpeg(IMAGE, separately(3), { quantization: [Q_EIGHT, Q1_EIGHT] });

  it('refuses the scan after maxScans while reading the headers', () => {
    expect(decodeJpeg(BYTES, { maxScans: 3 }).scans).toBe(3);
    expect(() => decodeJpeg(BYTES, { maxScans: 2 })).toThrow(ResourceLimitError);
    expect(stepsFailure(() => decodeJpeg(BYTES, { maxScans: 2 }))).toBe('max-scans');
  });

  it('checks coefficients only when rows allocate their buffer', () => {
    const header = decodeJpeg(BYTES, { maxCoefficientBytes: 383 });
    expect(header.coefficientBytes).toBe(384);
    const read = () => [...header.rows()];
    expect(read).toThrow(ResourceLimitError);
    expect(read).toThrow(expect.objectContaining({ reason: 'max-coefficient-bytes' }));
    expect(decodedRows(BYTES, { maxCoefficientBytes: 384 })).toStrictEqual(decodedRows(BYTES));
    const single = multiScanJpeg(IMAGE, [{ group: [0, 1, 2] }], { quantization: [Q_EIGHT, Q1_EIGHT] });
    expect(decodedRows(single, { maxCoefficientBytes: 1 })).toStrictEqual(decodedRows(BYTES));
    const unterminated = BYTES.subarray(0, BYTES.findIndex((value, index) => value === 0xda && BYTES[index - 1] === 0xff) + 12);
    const truncated = () => decodeJpeg(unterminated, { maxCoefficientBytes: 383 });
    expect(truncated).toThrow(ParseError);
    expect(truncated).toThrow(expect.objectContaining({ reason: 'image-truncated' }));
  });

  it('counts segments, table definitions and entropy-coded bytes while reading the headers, and blocks, bytes and restart markers in rows', () => {
    const bytes = multiScanJpeg(dcImage(16, 8, [0x11, 0x11, 0x11]), [{ group: [0], interval: 1 }, { group: [1, 2] }], { quantization: [Q_EIGHT, Q1_EIGHT] });
    const [firstData = Number.NaN, secondData = Number.NaN] = scanDataLengths(bytes);
    // DQT, DQT, DHT, DHT, SOF, DRI, SOS, DRI, SOS.
    const header = headerSteps({ segments: 9, quantizationTables: 2, huffmanValues: [12, AC_SYMBOLS.length], entropy: firstData + secondData });
    // Y codes 2 blocks with one restart marker; Cb and Cr interleaved code 2 MCUs of one block each; then the 6 blocks of the padded grids are dequantized.
    const decode = 2 * 64 + firstData + 1 + 4 * 64 + secondData + 6 * 64;
    expect(header).toBeLessThan(decode);
    expect(stepsFailure(() => decodeJpeg(bytes, { maxDecodeSteps: header - 1 }))).toBe('max-decode-steps');
    const image = decodeJpeg(bytes, { maxDecodeSteps: decode - 1 });
    expect(stepsFailure(() => [...image.rows()])).toBe('max-decode-steps');
    expect([...decodeJpeg(bytes, { maxDecodeSteps: decode }).rows()]).toHaveLength(8);
    expect(stepsFailure(() => decodeJpeg(bytes, { maxDecodeSteps: header }))).toBeUndefined();
  });

  it('counts the dequantization of every padded block of a frame in several scans before allocating its coefficients', () => {
    // Each 4 × 4-sampled component of a 1 × 1 frame codes one block in its own scan but pads to 16 blocks.
    const bytes = multiScanJpeg(dcImage(1, 1, [0x44, 0x44, 0x44]), separately(3), { quantization: [Q_EIGHT, Q1_EIGHT] });
    const decode = scanDataLengths(bytes).reduce((sum, length) => sum + 64 + length, 0) + 3 * 16 * 64;
    const image = decodeJpeg(bytes, { maxDecodeSteps: decode - 1 });
    expect(stepsFailure(() => [...image.rows()])).toBe('max-decode-steps');
    expect(decodedRows(bytes, { maxDecodeSteps: decode })).toHaveLength(1);
  });

  it('counts fill bytes before a marker and refuses them past the limit while reading the headers', () => {
    // SOI is free; DQT, two DHTs, SOF, SOS and one entropy-coded byte take 104 steps, then each fill byte before EOI one.
    const before = headerSteps({ segments: 5, quantizationTables: 1, huffmanValues: [1, 1], entropy: 1 });
    expect(decodedRows(filledEnd(1000), { maxDecodeSteps: before + 1000 })).toStrictEqual(filled(8, 8, 128));
    expect(stepsFailure(() => decodeJpeg(filledEnd(1000), { maxDecodeSteps: before + 999 }))).toBe('max-decode-steps');
    expect(stepsFailure(() => decodeJpeg(filledEnd(1_000_000), { maxDecodeSteps: 128 }))).toBe('max-decode-steps');
  });

  it('refuses entropy-coded data past the limit as work, and reports data within it that has no end as truncated', () => {
    const before = headerSteps({ segments: 5, quantizationTables: 1, huffmanValues: [1, 1], entropy: 0 });
    expect(failure(() => decodeJpeg(unterminated(1000), { maxDecodeSteps: before + 1000 }))).toStrictEqual({ type: 'parse', reason: 'image-truncated' });
    expect(stepsFailure(() => decodeJpeg(unterminated(1000), { maxDecodeSteps: before + 999 }))).toBe('max-decode-steps');
    expect(stepsFailure(() => decodeJpeg(unterminated(1_000_000), { maxDecodeSteps: 128 }))).toBe('max-decode-steps');
  });

  it('counts the blocks, bytes and restart markers of a frame in one scan in rows', () => {
    const bytes = dcJpeg({ width: 24, height: 8, differences: [1, 2, 3], interval: 1 });
    const [entropy = Number.NaN] = scanDataLengths(bytes);
    const decode = 3 * 64 + entropy + 2;
    const image = decodeJpeg(bytes, { maxDecodeSteps: decode - 1 });
    expect(stepsFailure(() => [...image.rows()])).toBe('max-decode-steps');
    // Each restart resets the prediction, so the differences are the DCs.
    expect(decodedRows(bytes, { maxDecodeSteps: decode })).toStrictEqual(banded(8, [129, 130, 131]));
  });

  it('refuses segments between scans past the default limit of 16 steps per coefficient plus 65,536', () => {
    // 3 blocks of 64 coefficients give 3,072 + 65,536 steps. Before the spam: DQT, DQT, DHT, DHT, SOF, then DRI, SOS and one entropy-coded byte for the first scan.
    const limit = 16 * 64 * 3 + 65_536;
    const [first = Number.NaN, second = Number.NaN, third = Number.NaN] = scanDataLengths(BYTES);
    const before = headerSteps({ segments: 7, quantizationTables: 2, huffmanValues: [12, AC_SYMBOLS.length], entropy: first });
    // Each comment segment is one step, and the second and third scans' DRI and SOS segments are one step each, with their entropy-coded bytes.
    const spammed = (comments: number): Uint8Array =>
      multiScanJpeg(IMAGE, [{ group: [0] }, { group: [1], before: Array.from({ length: comments }, () => segment(0xfe, [])) }, { group: [2] }], {
        quantization: [Q_EIGHT, Q1_EIGHT],
      });
    const fits = limit - before - (2 + second) - (2 + third);
    expect(storedRows(spammed(fits))).toStrictEqual(dcOnlyRows(IMAGE));
    expect(stepsFailure(() => decodeJpeg(spammed(fits + 1)))).toBe('max-decode-steps');
    expect(stepsFailure(() => decodeJpeg(spammed(1_000_000)))).toBe('max-decode-steps');
  });

  it('refuses segments before the frame header past 65,536 steps under the default limit', () => {
    // Each comment segment is one step; before them, only SOI. The DQT, DHT and SOF segments after them take 1 + 64, 1 + 16 + 12, 1 + 16 + 1 and 1 steps, so 65,536 − 113 comments reach the limit exactly when the SOF segment is read.
    const fits = 65_536 - (1 + 64) - (1 + 16 + 12) - (1 + 16 + 1) - 1;
    expect(decodedRows(commented(fits))).toStrictEqual(filled(8, 8, 128));
    expect(stepsFailure(() => decodeJpeg(commented(fits + 1)))).toBe('max-decode-steps');
  });

  // As LoadOptions and the other decoding limits read them, null takes the default.
  it('reads a maxDecodeSteps of null as the default limit', () => {
    const fits = 65_536 - (1 + 64) - (1 + 16 + 12) - (1 + 16 + 1) - 1;
    const options: DecodeJpegOptions = {};
    Object.assign(options, { maxDecodeSteps: null });
    expect(decodedRows(commented(fits), options)).toStrictEqual(filled(8, 8, 128));
    expect(stepsFailure(() => decodeJpeg(commented(fits + 1), options))).toBe('max-decode-steps');
  });

  it.each(['maxCoefficientBytes', 'maxScans', 'maxDecodeSteps'] as const)('refuses a %s that is not a positive integer', name => {
    for (const value of [0, 1.5, Number.POSITIVE_INFINITY]) {
      expect(() => decodeJpeg(BYTES, { [name]: value })).toThrow(InvalidArgumentError);
    }
  });
});

const grayImages = fc
  .record({ width: fc.integer({ min: 1, max: 24 }), height: fc.integer({ min: 1, max: 24 }), interval: fc.integer({ min: 0, max: 3 }) })
  .chain(({ width, height, interval }) => {
    const units = Math.ceil(width / 8) * Math.ceil(height / 8);
    return fc
      .array(fc.integer({ min: -60, max: 60 }), { minLength: units, maxLength: units })
      .map((differences): DcImage => ({ width, height, interval, differences }));
  });

// Factors of 1 to 4 for each component, reduced in order so that an interleaved MCU keeps at least one data unit for each later component and holds at most 10 (ITU-T T.81 (1992), B.2.3).
const samplingOf = (factors: ReadonlyArray<readonly [number, number]>): Array<number> => {
  let budget = 10;
  return factors.map(([wanted, tall], index) => {
    const available = factors.length === 1 ? 16 : budget - (factors.length - index - 1);
    const horizontal = Math.min(wanted, available);
    const vertical = Math.min(tall, Math.floor(available / horizontal));
    budget -= horizontal * vertical;
    return horizontal * 16 + vertical;
  });
};

const sampledImages = (count: 1 | 3 | 4): fc.Arbitrary<DcImage> =>
  fc
    .record({
      width: fc.integer({ min: 1, max: 40 }),
      height: fc.integer({ min: 1, max: 40 }),
      interval: fc.integer({ min: 0, max: 2 }),
      factors: fc.array(fc.tuple(fc.integer({ min: 1, max: 4 }), fc.integer({ min: 1, max: 4 })), { minLength: count, maxLength: count }),
    })
    .chain(({ width, height, interval, factors }) => {
      const sampling = samplingOf(factors);
      const units = unitCount({ width, height, sampling });
      return fc
        .array(fc.integer({ min: -60, max: 60 }), { minLength: units, maxLength: units })
        .map((differences): DcImage => ({ width, height, sampling, interval, differences }));
    });

const colourImages = sampledImages(3);

const clamped = (value: number): number => Math.max(0, Math.min(255, Math.round(value)));

// ITU-T T.871 (2011), 7: R = Y + 1.402 (Cr − 128), G = Y − 0.344136 (Cb − 128) − 0.714136 (Cr − 128), B = Y + 1.772 (Cb − 128).
const ycbcrToRgb = (row: Uint8Array): Uint8Array =>
  Uint8Array.from({ length: row.length }, (_, index) => {
    const pixel = index - (index % 3);
    const [y = 0, cb = 128, cr = 128] = row.subarray(pixel, pixel + 3);
    return clamped([y + 1.402 * (cr - 128), y - 0.344136 * (cb - 128) - 0.714136 * (cr - 128), y + 1.772 * (cb - 128)][index % 3] ?? 0);
  });

const maximumDifference = (actual: ReadonlyArray<Uint8Array>, expected: ReadonlyArray<Uint8Array>): number =>
  Math.max(0, ...actual.flatMap((row, y) => [...row].map((value, x) => Math.abs(value - (expected[y]?.[x] ?? Number.NaN)))));

// ITU-T T.81 (1992), Figure A.6: the zigzag order of the 64 coefficients of a data unit, as the natural index of each position in the scan.
const ZIGZAG_ORDER = [
  0, 1, 8, 16, 9, 2, 3, 10, 17, 24, 32, 25, 18, 11, 4, 5, 12, 19, 26, 33, 40, 48, 41, 34, 27, 20, 13, 6, 7, 14, 21, 28, 35, 42, 49, 56, 57, 50, 43, 36, 29, 22,
  15, 23, 30, 37, 44, 51, 58, 59, 52, 45, 38, 31, 39, 46, 53, 60, 61, 54, 47, 55, 62, 63,
];

// mulberry32: a seeded generator whose sequence is the same in every runtime, so that a generated image is the same file everywhere.
const seeded = (seed: number): (() => number) => {
  let state = seed;
  return () => {
    state = (state + 0x6d_2b_79_f5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 2 ** 32;
  };
};

// ITU-T T.81 (1992), Table K.5 lists run/size symbols for the AC table: EOB, ZRL, and every run of 0 to 15 with a size of 1 to 10. Each gets the eight-bit code equal to its position in the list.
const AC_SYMBOLS = [0x00, 0xf0, ...Array.from({ length: 16 }, (_, run) => Array.from({ length: 10 }, (_, size) => run * 16 + size + 1)).flat()];
const AC_FULL = dht(0x10, [0, 0, 0, 0, 0, 0, 0, AC_SYMBOLS.length], AC_SYMBOLS);

// ITU-T T.81 (1992), F.1.2.1.1: a coefficient is its size's count of magnitude bits, negative values in ones' complement.
const magnitudeBits = (value: number, size: number): string => (value >= 0 ? value : value + 2 ** size - 1).toString(2).padStart(size, '0');

const acBits = (symbol: number): string => AC_SYMBOLS.indexOf(symbol).toString(2).padStart(8, '0');

// The Huffman code of one data unit's 63 AC coefficients in zigzag order (ITU-T T.81 (1992), F.1.2.2): a run of zeros and a nonzero value as one symbol, ZRL for sixteen zeros, EOB when only zeros remain.
const acUnitBits = (zigzag: ReadonlyArray<number>): string => {
  let bits = '';
  let run = 0;
  for (let index = 1; index < 64; index++) {
    const value = zigzag[index] ?? 0;
    if (value === 0) {
      run++;
      continue;
    }
    for (; run > 15; run -= 16) {
      bits += acBits(0xf0);
    }
    const size = Math.abs(value).toString(2).length;
    bits += acBits(run * 16 + size) + magnitudeBits(value, size);
    run = 0;
  }
  return run > 0 ? bits + acBits(0x00) : bits;
};

interface CodedUnit {
  readonly difference: number;
  /** Quantised coefficients in zigzag order; index 0 is not used. */
  readonly zigzag: ReadonlyArray<number>;
}

// Eight shapes of data unit, so that a generated image exercises a block with a DC coefficient alone, one whose energy is confined to the first row or the first column of the natural order, one with a coefficient at the last position, and saturating values.
const codedUnit = (next: () => number): CodedUnit => {
  const signed = (limit: number): number => Math.floor(next() * (2 * limit + 1)) - limit;
  const nonzero = (limit: number): number => {
    const value = signed(limit);
    return value === 0 ? 1 : value;
  };
  const kind = Math.floor(next() * 8);
  const difference = kind === 7 ? signed(900) : signed(60);
  const zigzag = Array.from({ length: 64 }, (_, index) => {
    const natural = ZIGZAG_ORDER[index] ?? 0;
    if (index === 0 || kind === 0) {
      return 0;
    }
    if (kind === 1) {
      return index < 12 && next() < 0.3 ? nonzero(7) : 0;
    }
    if (kind === 2) {
      return next() < 0.8 ? nonzero(Math.max(1, 40 - index)) : 0;
    }
    if (kind === 3) {
      return natural < 8 && next() < 0.6 ? nonzero(20) : 0;
    }
    if (kind === 4) {
      return natural % 8 === 0 && next() < 0.6 ? nonzero(20) : 0;
    }
    if (kind === 5) {
      return index === 63 || next() < 0.05 ? nonzero(5) : 0;
    }
    if (kind === 6) {
      return next() < 0.03 ? nonzero(3) : 0;
    }
    return next() < 0.15 ? nonzero(1000) : 0;
  });
  return { difference, zigzag };
};

interface CodedImage {
  readonly width: number;
  readonly height: number;
  readonly sampling: ReadonlyArray<number>;
  readonly seed: number;
  readonly interval?: number;
  readonly adobeTransform?: number;
}

// A baseline JPEG of seeded data units with AC coefficients, dequantised by tables that differ per position, so that the output depends on every coefficient and on where it sits.
const codedJpeg = (image: CodedImage): Uint8Array => {
  const { factors, mcuColumns, mcuRows } = layout(image);
  const next = seeded(image.seed);
  const interval = image.interval ?? 0;
  const entropy: Array<number> = [];
  let bits = '';
  let restarts = 0;
  for (let mcu = 0; mcu < mcuColumns * mcuRows; mcu++) {
    if (interval > 0 && mcu > 0 && mcu % interval === 0) {
      entropy.push(...entropyBytes(bits), 0xff, 0xd0 + (restarts % 8));
      restarts++;
      bits = '';
    }
    for (const factor of factors) {
      for (let unit = 0; unit < factor.horizontal * factor.vertical; unit++) {
        const coded = codedUnit(next);
        bits += dcBits(coded.difference) + acUnitBits(coded.zigzag);
      }
    }
  }
  entropy.push(...entropyBytes(bits));
  const components = image.sampling.map((factor, index) => [index + 1, factor, index === 0 || index === 3 ? 0 : 1]);
  return jpeg(
    [
      ...(image.adobeTransform === undefined ? [] : [adobe(image.adobeTransform)]),
      dqt(
        0,
        Array.from({ length: 64 }, (_, index) => 1 + ((index * 7) % 13)),
      ),
      dqt(
        1,
        Array.from({ length: 64 }, (_, index) => 2 + ((index * 5) % 17)),
      ),
      DC_CATEGORIES,
      AC_FULL,
      ...(interval > 0 ? [dri(interval)] : []),
      sof({ height: image.height, width: image.width, components }),
      sos(components.map(([id = 0]) => [id, 0x00])),
    ],
    entropy,
  );
};

const hex = (bytes: Uint8Array): string => [...bytes].map(value => value.toString(16).padStart(2, '0')).join('');

const decodedDigest = (bytes: Uint8Array, options?: DecodeJpegOptions): string =>
  hex(md5(Uint8Array.from(decodedRows(bytes, options).flatMap(row => [...row]))));

interface CorpusEntry {
  readonly name: string;
  readonly image: CodedImage;
  /** The MD5 of the generated file, which separates a change of the generator from a change of the decoder. */
  readonly input: string;
  /** The MD5 of every decoded row in order, recorded from the decoder before its blocks were decoded into reused buffers. */
  readonly output: string;
}

const CORPUS: ReadonlyArray<CorpusEntry> = [
  {
    name: 'grey of odd size',
    image: { width: 37, height: 29, sampling: [0x11], seed: 1 },
    input: 'd1c43a4cd743cc3258aa19a7700dcd29',
    output: '1116f83e426a2a0000d9ff8136167b65',
  },
  {
    name: 'grey, 8 × 8',
    image: { width: 8, height: 8, sampling: [0x11], seed: 2 },
    input: '92c6f1ee0b086c885822e03bbeace578',
    output: 'b5e26543bc5deaa9bd66b711dd8034a6',
  },
  {
    name: '4:4:4',
    image: { width: 33, height: 17, sampling: [0x11, 0x11, 0x11], seed: 3 },
    input: '85e37b9aa696f4d72156453889366aa3',
    output: 'e7554bd2b9d2c2d19642a2d9a35e506f',
  },
  {
    name: '4:2:2',
    image: { width: 41, height: 23, sampling: [0x21, 0x11, 0x11], seed: 4 },
    input: '5b31723b6a999c0dce2cc94d86421e49',
    output: '643091483aac224aefebc1833d04854f',
  },
  {
    name: '4:4:0',
    image: { width: 25, height: 41, sampling: [0x12, 0x11, 0x11], seed: 5 },
    input: '534b74eabbadda3a2cb76211d69b15fb',
    output: '052f7bb8165849b2fe652b946d38091e',
  },
  {
    name: '4:2:0',
    image: { width: 50, height: 35, sampling: [0x22, 0x11, 0x11], seed: 6 },
    input: '814d476c156dfb54a6b48c8ebcd98ee3',
    output: 'd50882b76c5f961eb3b9485dadfe52fa',
  },
  {
    name: 'factor 3',
    image: { width: 52, height: 19, sampling: [0x31, 0x11, 0x11], seed: 7 },
    input: '7700f664fd7de6d83823fa4ad18ed6e6',
    output: '28b643e16cd9384a2533df77783e185c',
  },
  {
    name: 'factors 3 and 2 with a fractional ratio',
    image: { width: 49, height: 27, sampling: [0x32, 0x21, 0x11], seed: 8 },
    input: 'e091110812d57ce3900bb94b521be384',
    output: 'c2ef908de51b3a3fb15299ca8d1bd2b2',
  },
  {
    name: 'factor 4',
    image: { width: 70, height: 21, sampling: [0x41, 0x11, 0x11], seed: 9 },
    input: 'ce70dad650ff75c6c3aca1a28a156348',
    output: '97d988d755edafa3c5eb6c56d350c81d',
  },
  {
    name: 'factor 4 with two rows',
    image: { width: 66, height: 18, sampling: [0x42, 0x11, 0x11], seed: 10 },
    input: '5d30fce735d9ca3885a96f8d25d7c06d',
    output: '7ad027fcc4b6d55fce688421fe9711df',
  },
  {
    name: 'CMYK',
    image: { width: 35, height: 31, sampling: [0x11, 0x11, 0x11, 0x11], seed: 11 },
    input: 'f560d8a68460cdb62ec1759d799f59db',
    output: '5e8e5722175cfc3b2f4d2657f909cdca',
  },
  {
    name: 'CMYK as stored under an Adobe transform of 0',
    image: { width: 45, height: 26, sampling: [0x22, 0x11, 0x11, 0x22], seed: 12, adobeTransform: 0 },
    input: '11c90cf7421e9eaf5578cc315b548a2a',
    output: 'eb216217e88eb48ce0552164341162e2',
  },
  {
    name: 'YCCK',
    image: { width: 45, height: 26, sampling: [0x22, 0x11, 0x11, 0x22], seed: 13, adobeTransform: 2 },
    input: '9108bf4bbf0181651d7828ec1db2a7d7',
    output: 'c8281ea7baa4bbe89e865fb0aa30b3df',
  },
  {
    name: 'YCbCr under an Adobe transform of 1',
    image: { width: 29, height: 21, sampling: [0x21, 0x11, 0x11], seed: 14, adobeTransform: 1 },
    input: '848116ba215cd93c2b1eeaf01f4543de',
    output: 'd2153fb6465b6b51fe72a1ab479440f7',
  },
  {
    name: 'restart interval of 1, past eight restarts',
    image: { width: 72, height: 24, sampling: [0x22, 0x11, 0x11], seed: 15, interval: 1 },
    input: 'af0d051ea853e626f08dd12c40d86881',
    output: 'd7fbce6bb9f627ac2d5ba8fde73302ac',
  },
  {
    name: 'restart interval of 3 on grey',
    image: { width: 61, height: 43, sampling: [0x11], seed: 16, interval: 3 },
    input: '21eefa4055a1b47f8146da03ad1d400e',
    output: 'd71fdc8013d87adb16d3af68f89b5536',
  },
];

describe('jpeg decoded samples of generated images', () => {
  it.each(CORPUS)('decodes $name to the recorded samples', ({ image, input, output }) => {
    const bytes = codedJpeg(image);
    expect({ input: hex(md5(bytes)), output: decodedDigest(bytes) }).toStrictEqual({ input, output });
  });

  it('decodes generators advanced in turn independently, on one image and on different images', () => {
    const subsampled = decodeJpeg(codedJpeg({ width: 50, height: 35, sampling: [0x22, 0x11, 0x11], seed: 21, interval: 2 }));
    const cmyk = decodeJpeg(codedJpeg({ width: 45, height: 26, sampling: [0x22, 0x11, 0x11, 0x22], seed: 22, adobeTransform: 2 }));
    const expected = { subsampled: [...subsampled.rows()], cmyk: [...cmyk.rows()] };
    // Each generator takes a different number of rows per turn, so that those of one image sit in different MCU rows.
    const generators = [
      { name: 'subsampled', turn: 1, rows: subsampled.rows(), seen: Array<Uint8Array>() },
      { name: 'cmyk', turn: 2, rows: cmyk.rows(), seen: Array<Uint8Array>() },
      { name: 'subsampled', turn: 5, rows: subsampled.rows(), seen: Array<Uint8Array>() },
      { name: 'cmyk', turn: 3, rows: cmyk.rows(), seen: Array<Uint8Array>() },
    ] as const;
    while (generators.some(generator => generator.seen.length < expected[generator.name].length)) {
      for (const generator of generators) {
        for (let taken = 0; taken < generator.turn; taken++) {
          const step = generator.rows.next();
          if (step.done !== true) {
            generator.seen.push(step.value);
          }
        }
      }
    }
    expect(generators.map(generator => generator.seen)).toStrictEqual(generators.map(generator => expected[generator.name]));
  });
});

// cos((2x + 1) × u × π / 16) for x of 0 to 3, written as the decoder fixes them so that its rounding repeats across runtimes; the other four positions mirror these.
const REFERENCE_COSINES = [
  [1, 0.98078528040323043, 0.92387953251128674, 0.83146961230254524, Math.SQRT1_2, 0.55557023301960229, 0.38268343236508984, 0.19509032201612833],
  [1, 0.83146961230254524, 0.38268343236508984, -0.19509032201612819, -Math.SQRT1_2, -0.98078528040323043, -0.92387953251128685, -0.55557023301960218],
  [1, 0.55557023301960229, -0.38268343236508973, -0.98078528040323043, -Math.SQRT1_2, 0.1950903220161283, 0.92387953251128652, 0.83146961230254546],
  [1, 0.19509032201612833, -0.92387953251128674, -0.55557023301960218, Math.SQRT1_2, 0.83146961230254546, -0.38268343236508989, -0.98078528040323065],
];

const referenceBasis = (position: number, frequency: number): number => {
  const value = REFERENCE_COSINES[position < 4 ? position : 7 - position]?.[frequency] ?? Number.NaN;
  return position < 4 || frequency % 2 === 0 ? value : -value;
};

// ITU-T T.81 (1992), A.3.3: the direct sum over the 64 coefficients, with the sums taken in order of increasing frequency.
const referenceInverseDct = (block: Int32Array): Uint8Array => {
  const intermediate = new Float64Array(64);
  const output = new Uint8Array(64);
  for (let row = 0; row < 8; row++) {
    for (let x = 0; x < 8; x++) {
      let sum = 0;
      for (let frequency = 0; frequency < 8; frequency++) {
        sum += (frequency === 0 ? Math.SQRT1_2 : 1) * (block[row * 8 + frequency] ?? 0) * referenceBasis(x, frequency);
      }
      intermediate[row * 8 + x] = sum;
    }
  }
  for (let y = 0; y < 8; y++) {
    for (let x = 0; x < 8; x++) {
      let sum = 0;
      for (let frequency = 0; frequency < 8; frequency++) {
        sum += (frequency === 0 ? Math.SQRT1_2 : 1) * (intermediate[frequency * 8 + x] ?? 0) * referenceBasis(y, frequency);
      }
      output[y * 8 + x] = clamped(128 + sum / 4);
    }
  }
  return output;
};

describe('properties', () => {
  it.each(['full', 'eighth'] as const)('reports the SOF Y bytes at %s scale', scale => {
    fc.assert(
      fc.property(fc.integer({ min: 0, max: 65_535 }), fc.integer({ min: 1, max: 32 }), (declaredHeight, height) => {
        const picture = sampled(9, height, [0x11]);
        const bytes = dcJpeg({ ...picture, dnl: { frameHeight: declaredHeight, lines: height } });
        // SOI and the tables precede SOF, and Y follows the marker, length and precision byte (ITU-T T.81 (1992), B.2.2).
        const y = 2 + Q_EIGHT.length + DC_CATEGORIES.length + AC_EOB.length + 5;
        expect(decodeJpeg(bytes, { scale }).sofHeight).toBe(new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint16(y));
      }),
    );
  });

  it('decodes a DC-only grey image to 128 plus each data unit’s predicted DC, on every iteration of rows', () => {
    fc.assert(
      fc.property(grayImages, image => {
        const decoded = decodeJpeg(dcJpeg(image));
        expect([...decoded.rows()]).toStrictEqual(grayDcRows(image));
        expect([...decoded.rows()]).toStrictEqual(grayDcRows(image));
      }),
    );
  });

  it('reports every prefix of a valid JPEG as truncated', () => {
    fc.assert(
      fc.property(grayImages, image => {
        const bytes = dcJpeg(image);
        for (let length = 0; length < bytes.length; length++) {
          expect(failure(() => decodedRows(bytes.subarray(0, length)))).toStrictEqual({ type: 'parse', reason: 'image-truncated' });
        }
      }),
    );
  });

  it('decodes or refuses with a library error after any one byte changes', () => {
    const base = dcJpeg(ROBUSTNESS_BASE);
    fc.assert(
      // Every offset takes its own generated value, so each run changes the scan header's table selectors as well as every other byte, one at a time.
      fc.property(fc.uint8Array({ minLength: base.length, maxLength: base.length }), values => {
        for (const [offset, value] of values.entries()) {
          const bytes = Uint8Array.from(base);
          bytes[offset] = value;
          expect(['decoded', 'refused']).toContain(outcome(bytes));
        }
      }),
    );
  });

  it('writes the samples of the direct inverse DCT, into any place of a destination and with a scratch reused across blocks', () => {
    // Mostly zeros, as dequantized blocks are, with magnitudes from a single step up to the whole Int32 range, which saturates the samples.
    const coefficient = fc.oneof(
      { weight: 6, arbitrary: fc.constant(0) },
      { weight: 3, arbitrary: fc.integer({ min: -300, max: 300 }) },
      { weight: 1, arbitrary: fc.integer({ min: -(2 ** 31), max: 2 ** 31 - 1 }) },
    );
    const block = fc.array(coefficient, { minLength: 64, maxLength: 64 }).map(values => Int32Array.from(values));
    fc.assert(
      fc.property(block, block, fc.integer({ min: 0, max: 8 }), fc.integer({ min: 0, max: 8 }), (first, second, column, row) => {
        const scratch = createInverseDctScratch();
        const stride = 24;
        const destination = new Uint8Array(stride * 24).fill(7);
        const expected = new Uint8Array(stride * 24).fill(7);
        inverseDctInto(first, scratch, destination, row * stride + column, stride);
        inverseDctInto(second, scratch, destination, row * stride + column + 8 * stride + 8, stride);
        for (const [offset, source] of [
          [row * stride + column, first],
          [row * stride + column + 8 * stride + 8, second],
        ] as const) {
          const samples = referenceInverseDct(source);
          for (let y = 0; y < 8; y++) {
            expected.set(samples.subarray(y * 8, y * 8 + 8), offset + y * stride);
          }
        }
        expect(destination).toStrictEqual(expected);
        expect(inverseDct(first)).toStrictEqual(referenceInverseDct(first));
      }),
    );
  });

  it('turns a DC-only block into the uniform sample 128 + DC / 8', () => {
    // ITU-T T.81 (1992), A.3.3: with only S00 nonzero, every sample is S00 × (1/√2)² / 4 plus the level shift of 128. Exact halves are left out, because T.81 does not fix how the IDCT rounds them.
    fc.assert(
      fc.property(fc.integer({ min: -256, max: 255 }), fc.integer({ min: -3, max: 3 }), (eighth, remainder) => {
        const block = new Int32Array(64);
        block[0] = eighth * 8 + remainder;
        expect(inverseDct(block)).toStrictEqual(new Uint8Array(64).fill(clamped(128 + (eighth * 8 + remainder) / 8)));
      }),
    );
  });

  it('agrees within 1 with the T.871 YCbCr to RGB conversion of the untransformed samples', () => {
    fc.assert(
      fc.property(colourImages, image => {
        const bytes = dcJpeg(image);
        expect(
          maximumDifference(
            decodedRows(bytes),
            decodedRows(bytes, { colorTransform: 0 }).map(row => ycbcrToRgb(row)),
          ),
        ).toBeLessThanOrEqual(1);
      }),
    );
  });

  it.each([1, 3, 4] as const)(
    'decodes a DC-only image of %i components and any sampling factors to each component replicated to the largest factors',
    count => {
      fc.assert(
        fc.property(sampledImages(count), image => {
          expect(decodedRows(dcJpeg(image), { colorTransform: 0 })).toStrictEqual(dcSamples(image));
        }),
      );
    },
  );

  it('decodes a frame split into scans in any order, each with its own restart interval, to the rows of the same blocks in one interleaved scan', () => {
    const splits = fc.record({
      width: fc.integer({ min: 1, max: 40 }),
      height: fc.integer({ min: 1, max: 40 }),
      count: fc.constantFrom(3, 4),
      factors: fc.array(fc.tuple(fc.integer({ min: 1, max: 4 }), fc.integer({ min: 1, max: 4 })), { minLength: 4, maxLength: 4 }),
      // The scan each component goes into; scans are written in label order, so a later component can come first.
      labels: fc.array(fc.integer({ min: 0, max: 3 }), { minLength: 4, maxLength: 4 }),
      intervals: fc.array(fc.integer({ min: 0, max: 3 }), { minLength: 5, maxLength: 5 }),
      seed: fc.integer(),
    });
    fc.assert(
      fc.property(splits, ({ width, height, count, factors, labels, intervals, seed }) => {
        const sampling = samplingOf(factors.slice(0, count));
        const next = seeded(seed);
        const { mcuColumns, mcuRows, factors: units } = layout({ width, height, sampling });
        // Absolute DCs within ±900, so that differences stay within DC category 11.
        const blocks = units.map(unit =>
          Array.from({ length: mcuColumns * unit.horizontal * mcuRows * unit.vertical }, () => {
            const { difference, zigzag } = codedUnit(next);
            return { dc: Math.max(-900, Math.min(900, difference)), zigzag };
          }),
        );
        const image = { width, height, sampling, blocks };
        const components = Array.from({ length: count }, (_, component) => component);
        const groups = [0, 1, 2, 3].flatMap(label => {
          const group = components.filter(component => labels[component] === label);
          return group.length > 0 ? [group] : [];
        });
        const plans = groups.map((group, index) => ({ group, interval: intervals[index] ?? 0 }));
        const whole = decodedRows(multiScanJpeg(image, [{ group: components, interval: intervals[4] ?? 0 }]));
        expect(decodedRows(multiScanJpeg(image, plans))).toStrictEqual(whole);
      }),
    );
  });

  it('converts YCCK to the complement of the T.871 YCbCr to RGB conversion and keeps K as stored', () => {
    fc.assert(
      fc.property(sampledImages(4), image => {
        const bytes = dcJpeg(image);
        const stored = decodedRows(bytes, { colorTransform: 0 });
        const expected = stored.map(row =>
          Uint8Array.from(row, (value, index) => {
            const pixel = index - (index % 4);
            const rgb = ycbcrToRgb(row.subarray(pixel, pixel + 3));
            return index % 4 === 3 ? value : 255 - (rgb[index % 4] ?? Number.NaN);
          }),
        );
        expect(decodedRows(bytes, { colorTransform: 1 })).toStrictEqual(expected);
      }),
    );
  });
});

const jpegResult = (data: StreamBytes, options?: DecodeJpegOptions) =>
  jpegOutcome(() => {
    const { rows, ...headers } = decodeJpeg(data, options);
    return { headers, rows: [...rows()] };
  });

// ITU-T T.81 (1992), B.1.1.2: any marker may be preceded by fill bytes; `fills[index]` 0xFF bytes go before the index-th RSTm or EOI marker.
const withFillBytes = (data: Uint8Array, fills: ReadonlyArray<number>): Uint8Array => {
  const filled: Array<number> = [];
  let marker = 0;
  for (const [index, value] of data.entries()) {
    const code = data[index + 1] ?? 0;
    if (value === 0xff && ((code >= 0xd0 && code <= 0xd7) || code === 0xd9)) {
      filled.push(...Array.from({ length: fills[marker++] ?? 0 }, () => 0xff));
    }
    filled.push(value);
  }
  return Uint8Array.from(filled);
};

describe('JPEG stream spans', () => {
  it('preserves eighth-scale progressive samples across every cut with a restart after each MCU', () => {
    const image = detailedImage(17, 33, [0x22, 0x11, 0x11]);
    const data = scaledFixture(image, 'progressive', 1);
    const expected = eighthRows(image);
    for (const split of atEveryCut(data)) {
      expect([...decodeJpeg(split, EIGHTH).rows()]).toStrictEqual(expected);
    }
  });

  it.each([1, 2])('skips runs of fill bytes before restart markers and EOI across every cut with a restart interval of %i', interval => {
    const image: DcImage = { width: 48, height: 8, differences: [5, -3, 9, 2, -7, 4], interval };
    const data = withFillBytes(dcJpeg(image), [3, 1, 4, 0, 5, 2]);
    expect(data.length).toBeGreaterThan(dcJpeg(image).length + 5);
    const expected = grayDcRows(image);
    expect(decodedRows(data)).toStrictEqual(expected);
    const singles = { byteLength: data.length, spans: Array.from(data, (_, index) => data.subarray(index, index + 1)) };
    const eighth = jpegResult(data, EIGHTH);
    expect(eighth).toHaveProperty('value');
    for (const split of [...atEveryCut(data), singles]) {
      expect([...decodeJpeg(split).rows()]).toStrictEqual(expected);
      expect(jpegResult(split, EIGHTH)).toStrictEqual(eighth);
    }
  });

  const rgb = dcJpeg({ ...ROBUSTNESS_BASE, before: [[0xff], adobe(0), segment(0xfe, [0xff, 0xd9])] });
  const extended = rgb.map((byte, index) => (byte === 0xc0 && rgb[index - 1] === 0xff ? 0xc1 : byte));
  const gray = dcJpeg({ width: 9, height: 8, differences: [1, -2] });
  const cmyk = dcJpeg({ width: 9, height: 8, sampling: [0x11, 0x11, 0x11, 0x11], differences: [1, -2, 3, -4, 5, -6, 7, -8], before: [adobe(2)] });
  const progressive = jpeg(
    [
      Q_ONE,
      DC_ZERO,
      dht(0x10, [1], [0]),
      sof({ height: 8, width: 8, components: [[1, 0x11, 0]], marker: 0xc2 }),
      sos([[1, 0]], [0, 0, 0]),
      [0x7f],
      sos([[1, 0]], [1, 63, 0]),
    ],
    [0x7f],
  );
  const stuffed = dcJpeg({ width: 16, height: 8, differences: [64, 1023] });
  const restartScan = [0x7f, 0xff, 0xff, 0xd0, 0x7f];
  const restartedProgressive = jpeg(
    [
      Q_ONE,
      DC_ZERO,
      dht(0x10, [1], [0]),
      dri(1),
      sof({ height: 8, width: 16, components: [[1, 0x11, 0]], marker: 0xc2 }),
      sos([[1, 0]], [0, 0, 0]),
      restartScan,
      segment(0xfe, [1, 5]),
      sos([[1, 0]], [1, 63, 0]),
    ],
    restartScan,
  );
  const icc = (sequence: number, count: number, samples: ReadonlyArray<number>) =>
    segment(0xe2, [0x49, 0x43, 0x43, 0x5f, 0x50, 0x52, 0x4f, 0x46, 0x49, 0x4c, 0x45, 0, sequence, count, ...samples]);
  const exif = segment(0xe1, [0x45, 0x78, 0x69, 0x66, 0, 0, 0x49, 0x49, 42, 0, 8, 0, 0, 0, 1, 0, 0x12, 1, 3, 0, 1, 0, 0, 0, 6, 0, 0, 0]);
  const metadata = dcJpeg({ width: 8, height: 8, differences: [1], before: [icc(2, 2, [3, 5]), exif, icc(1, 2, [7, 11])] });
  const singleIcc = dcJpeg({ width: 8, height: 8, differences: [1], before: [icc(1, 1, [7, 11, 3, 5])] });
  const invalidStuffed = grayJpeg([0x7f, 0xff, 0x00, 0xff, 0x00]);
  const cases = [
    ['gray', gray],
    ['baseline with restarts and fill', rgb],
    ['extended', extended],
    ['CMYK', cmyk],
    ['progressive', progressive],
    ['progressive with fill and restarts in each scan', restartedProgressive],
    ['a valid stuffed byte in DC magnitude bits', stuffed],
    ['metadata', metadata],
    ['one ICC chunk', singleIcc],
    ['truncated', rgb.subarray(0, -1)],
    ['corrupt stuffed entropy', invalidStuffed],
  ] as const;

  it.each(cases)('preserves %s decoding at every byte boundary at both scales', (_, data) => {
    const singles = { byteLength: data.length, spans: Array.from(data, (_, index) => data.subarray(index, index + 1)) };
    for (const scale of ['full', 'eighth'] as const) {
      const expected = jpegResult(data, { scale });
      for (const split of [...atEveryCut(data), singles]) {
        expect(jpegResult(split, { scale })).toStrictEqual(expected);
      }
    }
  });

  it('reads the DNL marker code at the last step a scan may take after fill bytes, at every cut', () => {
    // ITU-T T.81 (1992), B.1.1.2 and B.2.5: three fill bytes before the DNL segment of a frame of height 0, restarted after every MCU. At 119 steps the scan's search stops on the DNL marker code, which is read as a marker rather than as data, and the file needs one step more than that.
    const image: DcImage = { width: 8, height: 8, differences: [5], interval: 1, dnl: { frameHeight: 0, lines: 8 } };
    const plain = dcJpeg(image);
    const at = plain.findLastIndex((value, index) => value === 0xff && plain[index + 1] === 0xdc);
    const data = Uint8Array.from([...plain.subarray(0, at), 0xff, 0xff, 0xff, ...plain.subarray(at)]);
    const singles = { byteLength: data.length, spans: Array.from(data, (_, index) => data.subarray(index, index + 1)) };
    const expected = grayDcRows(image);
    for (const split of [data, ...atEveryCut(data), singles]) {
      expect([...decodeJpeg(split, { maxDecodeSteps: 120 }).rows()]).toStrictEqual(expected);
      expect(jpegResult(split, { maxDecodeSteps: 119 })).toStrictEqual({ type: ResourceLimitError, reason: 'max-decode-steps' });
    }
  });

  it('matches the contiguous step budget at every cut, including the last byte a search may read', () => {
    for (const data of [grayJpeg([0x3f]), dcJpeg({ width: 8, height: 8, differences: [1] })]) {
      const cuts = [...atEveryCut(data)];
      for (let maxDecodeSteps = 1; maxDecodeSteps <= data.length + 8; maxDecodeSteps++) {
        const options = { maxDecodeSteps };
        const expected = jpegResult(data, options);
        for (const split of cuts) {
          expect(jpegResult(split, options)).toStrictEqual(expected);
        }
      }
    }
  });

  const limits = [
    ['maxDecodedBytes', gray, 72, 71],
    ['maxRowBytes', gray, 137, 136],
    ['maxScans', progressive, 2, 1],
    ['maxCoefficientBytes', progressive, 128, 127],
    ['maxDecodedBytes', metadata, 4, 3],
    ['maxDecodeSteps', gray, 130, 129],
  ] as const;

  it.each(limits)('keeps the %s limit and refusal identical with one-byte spans', (name, data, atLimit, pastLimit) => {
    const split = { byteLength: data.length, spans: Array.from(data, (_, index) => data.subarray(index, index + 1)) };
    const scale = data === metadata ? 'eighth' : 'full';
    const allowed = { scale, [name]: atLimit } as const;
    const refused = { scale, [name]: pastLimit } as const;
    const expected = jpegResult(data, allowed);
    expect(expected).toHaveProperty('value');
    expect(jpegResult(split, allowed)).toStrictEqual(expected);
    const reason = {
      maxDecodedBytes: 'max-decoded-bytes',
      maxRowBytes: 'max-row-bytes',
      maxScans: 'max-scans',
      maxCoefficientBytes: 'max-coefficient-bytes',
      maxDecodeSteps: 'max-decode-steps',
    }[name];
    expect(jpegResult(split, refused)).toStrictEqual({ type: ResourceLimitError, reason });
  });

  describe('properties', () => {
    it('decodes sampled JPEGs with the same result across arbitrary cuts', () => {
      const factors = fc.tuple(fc.integer({ min: 1, max: 4 }), fc.integer({ min: 1, max: 4 }));
      const sampling = fc
        .array(factors, { minLength: 3, maxLength: 4 })
        .filter(items => items.reduce((sum, [horizontal, vertical]) => sum + horizontal * vertical, 0) <= 10)
        .map(items => items.map(([horizontal, vertical]) => horizontal * 16 + vertical));
      fc.assert(
        fc.property(fc.integer({ min: 9, max: 37 }), fc.integer({ min: 9, max: 43 }), sampling, cutPositions, (width, height, sampling, cuts) => {
          const data = dcJpeg(sampled(width, height, sampling));
          const one = jpegResult(data);
          expect(one).toHaveProperty('value');
          expect(jpegResult(atCuts(data, cuts))).toStrictEqual(one);
        }),
      );
    });
  });
});

it('decodes a Uint8Array subclass with a containing getter', () => {
  class Jpeg extends Uint8Array {
    get containing(): string {
      return 'metadata';
    }
  }
  expect(decodedRows(new Jpeg(grayJpeg([0x3f])))).toStrictEqual(Array.from({ length: 8 }, () => new Uint8Array(8).fill(128)));
});

it.each([
  ['null', null],
  ['a number array', [...grayJpeg([0x3f])]],
  ['a Uint8ClampedArray', new Uint8ClampedArray(grayJpeg([0x3f]))],
])('refuses %s as JPEG input', (_, input) => {
  const args: [StreamBytes] = [new Uint8Array()];
  Reflect.set(args, 0, input);
  const read = () => decodeJpeg(...args);
  const message: unknown = expect.stringMatching(/Uint8Array or segmented stream bytes/u);
  expect(read).toThrow(InvalidArgumentError);
  expect(read).toThrow(expect.objectContaining({ reason: 'invalid-stream-data', message }));
});

it.each(['one array', 'spans'] as const)('walks a restart-dense scan in %s without making views of its entropy data', layout => {
  const image = { width: 128, height: 8, differences: Array.from({ length: 16 }, () => 1), interval: 1 };
  const bytes = dcJpeg(image);
  const entropy = bytes.indexOf(0xda) + GRAY_SCAN.length - 1;
  let views = 0;
  class CountedBytes extends Uint8Array {
    override subarray(begin?: number, end?: number): Uint8Array<ArrayBuffer> {
      views++;
      return super.subarray(begin, end);
    }
  }
  const counted = new CountedBytes(bytes.subarray(entropy));
  const input = layout === 'one array' ? new CountedBytes(bytes) : { byteLength: bytes.length, spans: [bytes.subarray(0, entropy), counted] };
  const jpeg = decodeJpeg(input);
  expect(views).toBe(0);
  expect([...jpeg.rows()]).toStrictEqual(grayDcRows(image));
});

it('decodes a progressive scan ending in a stuffed FF before EOI', () => {
  const bytes = jpeg(
    [Q_EIGHT, DC_CATEGORIES, sof({ height: 8, width: 8, components: [[1, 0x11, 0]], marker: 0xc2 }), sos([[1, 0]], [0, 0, 0])],
    entropyBytes(dcBits(17)),
  );
  expect(bytes.subarray(-4)).toStrictEqual(Uint8Array.of(0xff, 0, 0xff, 0xd9));
  const rows = Array.from({ length: 8 }, () => new Uint8Array(8).fill(145));
  for (const input of [bytes, ...atEveryCut(bytes)]) {
    expect([...decodeJpeg(input).rows()]).toStrictEqual(rows);
  }
});

it('refuses a stray marker inside an entropy code even when its prefix and code are split', () => {
  const base = dcJpeg({ width: 16, height: 8, differences: [1, 1] });
  const bytes = Uint8Array.of(...base.subarray(0, -4), 0xff, 0xd0, 0xff, 0xd9);
  for (const input of [bytes, ...atEveryCut(bytes)]) {
    expect(jpegResult(input)).toStrictEqual({ type: ParseError, reason: 'image-invalid', offset: 149 });
  }
});

it('refuses an entropy span detached between MCU rows', () => {
  const bytes = dcJpeg({ width: 8, height: 24, differences: [1, 2, -4] });
  const detachAfterFirstRow = () => {
    const entropySpan = bytes.slice(32);
    const spans = [bytes.subarray(0, 32), entropySpan];
    const rows = decodeJpeg({ byteLength: bytes.length, spans }, { scale: 'eighth' }).rows();
    expect(rows.next()).toStrictEqual({ value: Uint8Array.of(129), done: false });
    entropySpan.buffer.transfer();
    return rows;
  };
  expect(() => detachAfterFirstRow().next()).toThrow(InvalidArgumentError);
  expect(() => detachAfterFirstRow().next()).toThrow(expect.objectContaining({ reason: 'detached-input' }));
});

describe('properties', () => {
  const data = dcJpeg({ width: 9, height: 8, differences: [1, -2] });

  it.each(spanKinds)('reads a %s span at every position in a JPEG', { timeout: 3000 }, kind => {
    const expected = jpegResult(data);
    fc.assert(
      fc.property(spanCuts, cuts => {
        const layout = atCuts(data, cuts);
        if (!('spans' in layout)) {
          throw new Error('expected several spans');
        }
        for (const [position, bytes] of layout.spans.entries()) {
          const span = hostileSpan(bytes, kind);
          const split = { byteLength: data.length, spans: layout.spans.map((piece, index) => (index === position ? span : piece)) };
          expect(jpegResult(split)).toStrictEqual(expected);
        }
      }),
    );
  });

  it('refuses a detached span at every position in a JPEG', { timeout: 3000 }, () => {
    fc.assert(
      fc.property(spanCuts, cuts => {
        const layout = atCuts(data, cuts);
        if (!('spans' in layout)) {
          throw new Error('expected several spans');
        }
        for (const [position, bytes] of layout.spans.entries()) {
          const span = hostileSpan(bytes, 'detached');
          const split = { byteLength: data.length, spans: layout.spans.map((piece, index) => (index === position ? span : piece)) };
          const image = decodeJpeg(split);
          span.buffer.transfer();
          for (const read of [() => decodeJpeg(split), () => image.rows().next()]) {
            expect(read).toThrow(InvalidArgumentError);
            expect(read).toThrow(expect.objectContaining({ reason: 'detached-input' }));
          }
        }
      }),
    );
  });
});

describe('jpeg frame components', () => {
  it.each([
    {
      name: 'YCbCr',
      entries: [
        [1, 0x22, 2],
        [2, 0x11, 0],
        [3, 0x12, 1],
      ],
    },
    {
      name: 'RGB labels',
      entries: [
        [82, 0x21, 3],
        [71, 0x11, 1],
        [66, 0x12, 2],
      ],
    },
    {
      name: 'CMYK labels',
      entries: [
        [67, 0x11, 1],
        [77, 0x21, 2],
        [89, 0x12, 3],
        [75, 0x11, 0],
      ],
    },
    { name: 'grey with non-unit sampling', entries: [[0, 0x34, 3]] },
  ])('reports the original SOF descriptors in frame order for $name', ({ entries }) => {
    const bytes = jpeg(
      [
        ...[0, 1, 2, 3].map(table => dqt(table, ones(64))),
        DC_ZERO,
        AC_EOB,
        sof({ height: 8, width: 8, components: entries }),
        sos(entries.map(([id = 0]) => [id, 0])),
      ],
      entropyBytes('00'.repeat(entries.length === 1 ? 1 : entries.reduce((sum, [, factors = 0]) => sum + (factors >> 4) * (factors & 15), 0))),
    );
    const expected = entries.map(([id = 0, factors = 0, quantizationTable = 0]) => ({
      id,
      horizontal: factors >> 4,
      vertical: factors & 15,
      quantizationTable,
    }));
    for (const scale of ['full', 'eighth'] as const) {
      expect(decodeJpeg(bytes, { scale })).toHaveProperty('frameComponents', expected);
    }
  });
});

describe('jpeg DNL', () => {
  describe.each(['full', 'eighth'] as const)('at %s scale', scale => {
    it.each([
      { name: 'DNL defines the height', declaredHeight: 0, hasDnl: true },
      { name: 'DNL confirms the height', declaredHeight: 17, hasDnl: true },
      { name: 'DNL redefines the height', declaredHeight: 33, hasDnl: true },
      { name: 'DNL is absent', declaredHeight: 17, hasDnl: false },
    ])('reports the frame heights when $name', ({ declaredHeight, hasDnl }) => {
      const picture = sampled(9, 17, [0x11, 0x11, 0x11]);
      const plain = dcJpeg(picture);
      const bytes = hasDnl ? dcJpeg({ ...picture, dnl: { frameHeight: declaredHeight, lines: picture.height } }) : plain;
      const decoded = decodeJpeg(bytes, { scale });
      expect([...decoded.rows()]).toStrictEqual(decodedRows(plain, { scale }));
      expect([decoded.sofHeight, decoded.frameHeight, decoded.hasDnl]).toStrictEqual([declaredHeight, picture.height, hasDnl]);
    });
  });

  it.each([0, 2])('decodes subsampled frames at both scales with restart interval %i', interval => {
    for (const sampling of [[0x11], [0x22, 0x11, 0x11], [0x22, 0x11, 0x11, 0x22]]) {
      const picture = sampled(19, 17, sampling, interval);
      const bytes = dcJpeg({ ...picture, dnl: { frameHeight: 0, lines: picture.height } });
      for (const scale of ['full', 'eighth'] as const) {
        const options = { scale, colorTransform: 0 } as const;
        const expected = decodeJpeg(dcJpeg(picture), options);
        const actual = decodeJpeg(bytes, options);
        expect([actual.hasDnl, expected.hasDnl, actual.byteLength]).toStrictEqual([true, false, bytes.length]);
        expect(decodeJpeg(Uint8Array.from([...bytes, 7, 9]), options).byteLength).toBe(bytes.length);
        expect([actual.width, actual.height, actual.frameWidth, actual.frameHeight, actual.coefficientBytes]).toStrictEqual([
          expected.width,
          expected.height,
          19,
          17,
          0,
        ]);
        expect([...actual.rows()]).toStrictEqual([...expected.rows()]);
      }
    }
  });

  it('reads DNL markers and parameters across span boundaries', () => {
    const picture = sampled(9, 17, [0x11]);
    const bytes = dcJpeg({ ...picture, dnl: { frameHeight: 0, lines: picture.height } });
    const expected = dcSamples(picture);
    for (let cut = 1; cut < bytes.length; cut++) {
      expect([...decodeJpeg({ byteLength: bytes.length, spans: [bytes.subarray(0, cut), bytes.subarray(cut)] }).rows()]).toStrictEqual(expected);
    }
  });

  it('checks decoded and row bytes when DNL resolves the height', () => {
    const picture = sampled(9, 17, [0x11]);
    const bytes = dcJpeg({ ...picture, dnl: { frameHeight: 0, lines: picture.height } });
    for (const scale of ['full', 'eighth'] as const) {
      const eighth = scale === 'eighth';
      const maxDecodedBytes = eighth ? 6 : 153;
      const maxRowBytes = eighth ? 4 : 137;
      const options = { scale, maxDecodedBytes, maxRowBytes };
      expect(decodedRows(bytes, options)).toStrictEqual(decodedRows(dcJpeg(picture), { scale }));
      for (const [key, reason] of [
        ['maxDecodedBytes', 'max-decoded-bytes'],
        ['maxRowBytes', 'max-row-bytes'],
      ] as const) {
        const read = () => decodeJpeg(bytes, { ...options, [key]: options[key] - 1 });
        expect(read).toThrow(ResourceLimitError);
        expect(read).toThrow(expect.objectContaining({ reason }));
      }
    }
  });

  it('counts DNL as one header step and keeps the entropy work already charged', () => {
    const bytes = jpeg([Q_ONE, DC_ZERO, AC_EOB, sof({ height: 0, width: 8, components: [[1, 0x11, 0]] }), GRAY_SCAN], [0x3f, ...segment(0xdc, [0, 8])]);
    // Six segments, 64 quantization entries, two Huffman tables of 17 steps, and one entropy byte.
    expect(decodedRows(bytes, { maxDecodeSteps: 105 })).toStrictEqual(filled(8, 8, 128));
    const read = () => decodeJpeg(bytes, { maxDecodeSteps: 104 });
    expect(read).toThrow(ResourceLimitError);
    expect(read).toThrow(expect.objectContaining({ reason: 'max-decode-steps' }));
  });

  it('uses a bounded provisional budget for a first scan longer than 65536 bytes', () => {
    const picture = sampled(1024, 1280, [0x11], 1);
    const bytes = dcJpeg({ ...picture, dnl: { frameHeight: 0, lines: picture.height } });
    expect(bytes.length).toBeGreaterThan(65_536);
    expect(decodedRows(bytes, { scale: 'eighth' })).toStrictEqual(decodedRows(dcJpeg(picture), { scale: 'eighth' }));
  });

  it.each([8, 25])('rejects DNL height %i when it disagrees with the coded MCU rows', lines => {
    const picture = sampled(9, 17, [0x11]);
    const read = () => decodedRows(dcJpeg({ ...picture, dnl: { frameHeight: 0, lines } }));
    expect(read).toThrow(ParseError);
    expect(read).toThrow(expect.objectContaining({ reason: lines === 8 ? 'image-invalid' : 'image-truncated' }));
    expect(decodedRows(dcJpeg({ ...picture, dnl: { frameHeight: 0, lines: 17 } }))).toStrictEqual(dcSamples(picture));
  });

  it('rejects a DNL separated from the first scan by a segment', () => {
    const dnl = segment(0xdc, [0, 8]);
    const read = () => decodeJpeg(grayJpeg([0x3f, ...segment(0xfe, []), ...dnl]));
    expect(read).toThrow(ParseError);
    expect(read).toThrow(expect.objectContaining({ reason: 'image-invalid' }));
    expect(decodedRows(grayJpeg([0x3f, ...dnl]))).toStrictEqual(filled(8, 8, 128));
  });
});

describe('jpeg DNL bounds', () => {
  it.each([1, 65_535])('decodes %i lines at eighth scale', height => {
    const picture = sampled(8, height, [0x11]);
    const image = decodeJpeg(dcJpeg({ ...picture, dnl: { frameHeight: 0, lines: height } }), { scale: 'eighth' });
    expect(image.frameHeight).toBe(height);
    expect([...image.rows()]).toStrictEqual(decodedRows(dcJpeg(picture), { scale: 'eighth' }));
  });

  it('rechecks the actual default work limit after resolving DNL', () => {
    const headers = [Q_ONE, DC_ZERO, AC_EOB, sof({ height: 0, width: 8, components: [[1, 0x11, 0]] }), GRAY_SCAN];
    // An 8 by 8 frame allows 65536 + 16 * 64 steps, of which the headers and DNL use 104.
    const make = (count: number): Uint8Array => jpeg(headers, [...new Uint8Array(count), ...segment(0xdc, [0, 8])]);
    const image = decodeJpeg(make(66_456));
    expect(image.frameHeight).toBe(8);
    // The byte walk accepts the budget boundary, but iteration still rejects the excess entropy.
    expect(() => [...image.rows()]).toThrow(ParseError);
    expect(() => [...image.rows()]).toThrow(expect.objectContaining({ reason: 'image-invalid' }));
    const read = () => decodeJpeg(make(66_457));
    expect(read).toThrow(ResourceLimitError);
    expect(read).toThrow(expect.objectContaining({ reason: 'max-decode-steps' }));
  });
});
