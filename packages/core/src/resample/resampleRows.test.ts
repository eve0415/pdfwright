import type { ResampleRowsOptions } from './resampleRows.ts';

import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { loadDocument } from '../document/loadDocument.ts';
import { InvalidArgumentError } from '../error/invalidArgumentError.ts';
import { ParseError } from '../error/parseError.ts';
import { ResourceLimitError } from '../error/resourceLimitError.ts';
import { deflateZlib } from '../flate/deflate.ts';
import { pdfReference } from '../object/pdfObject.ts';
import { buildPdf, latin1Text, streamBody } from '../testing/pdfBuilder.ts';

import { resampleRows } from './resampleRows.ts';

// The rows a call yields, each as plain numbers.
const resample = (rows: ReadonlyArray<ReadonlyArray<number>>, options: ResampleRowsOptions): Array<Array<number>> =>
  Array.from(
    resampleRows(
      rows.map(row => Uint8Array.from(row)),
      options,
    ),
    row => [...row],
  );

// Gray 8-bit rows of the given size onto the given target.
const gray = (width: number, height: number, targetWidth: number, targetHeight: number): ResampleRowsOptions => ({
  width,
  height,
  components: 1,
  bitsPerComponent: 8,
  targetWidth,
  targetHeight,
});

// A source that records each row it gives, its end and its closing in `events`, giving `rows` and then, if `failure` is given, throwing it.
const recorded = (rows: ReadonlyArray<ReadonlyArray<number>>, events: Array<string>, failure?: Error): Iterable<Uint8Array> => ({
  *[Symbol.iterator]() {
    let ended = false;
    try {
      for (const [index, row] of rows.entries()) {
        events.push(`pull ${String(index)}`);
        yield Uint8Array.from(row);
      }
      if (failure !== undefined) {
        events.push('fail');
        throw failure;
      }
      ended = true;
    } finally {
      events.push(ended ? 'end' : 'closed');
    }
  },
});

// The values of the 70 by 30 source, and of the 6 by 4 image, each away from a plane so that a mean differs from a value interpolated at the centre.
const blockValue = (x: number, y: number, component: number): number => (x * x * 7 + y * y * 13 + x * y * 3 + component * 89) % 256;
const imageValue = (x: number, y: number, component: number): number => (x * x * 37 + y * y * 101 + x * y * 13 + component * 71 + x * 5) % 256;

// Sample (x, y), component c, of the sources of the recorded codes, and an alpha with zeros for `alpha: 'last'`.
const sourceValue = (x: number, y: number, component: number): number => (x * x * 7 + y * y * 13 + x * y * 3 + component * 89 + x * 5) % 256;
const sourceAlpha = (x: number, y: number): number => [255, 0, 128, 0, 255, 64, 255][(x * 3 + y) % 7] ?? 0;

// The codes of the next row a generator yields, or none once it is done.
const nextCodes = (rows: Generator<Uint8Array>): Array<number> => {
  const step = rows.next();
  return step.done === true ? [] : [...step.value];
};

// A caller without type checking can pass any value, so the tests do.
const attempt = (rows: unknown, options: unknown): Generator<Uint8Array<ArrayBuffer>> => {
  // @ts-expect-error -- a caller without type checking can pass any value.
  return resampleRows(rows, options);
};

// A source whose rows are never asked for: any pull fails the test.
const untouched = (pulls: Array<number>): Iterable<Uint8Array> => ({
  [Symbol.iterator]() {
    pulls.push(1);
    return [][Symbol.iterator]();
  },
});

describe('resampleRows', () => {
  it('averages three samples onto two by the area each shares with each target sample, which nearest-sample and bilinear filters do not give', () => {
    // The first target sample covers all of sample 0 and half of sample 1: (0 + 50) / 1.5 is 33.3; the second, (50 + 200) / 1.5 is 166.7.
    expect(resample([[0, 100, 200]], gray(3, 1, 2, 1))).toStrictEqual([[33, 167]]);
  });

  it('reduces 70 by 30 samples of three components onto 7 by 5 to the mean of each block of 10 by 6', () => {
    const rows = Array.from({ length: 30 }, (_, y) => Array.from({ length: 70 * 3 }, (_, at) => blockValue(Math.floor(at / 3), y, at % 3)));
    // An independent box mean: the 60 samples of each block summed and rounded half up, floor((2 × sum + 60) / 120).
    const expected = Array.from({ length: 5 }, (_, row) =>
      Array.from({ length: 7 * 3 }, (_, at) => {
        let sum = 0;
        for (let y = row * 6; y < row * 6 + 6; y++) {
          for (let x = Math.floor(at / 3) * 10; x < Math.floor(at / 3) * 10 + 10; x++) {
            sum += blockValue(x, y, at % 3);
          }
        }
        return Math.floor((2 * sum + 60) / 120);
      }),
    );
    expect(resample(rows, { width: 70, height: 30, components: 3, bitsPerComponent: 8, targetWidth: 7, targetHeight: 5 })).toStrictEqual(expected);
  });

  it('rounds a mean of exactly half up, where rounding half to even gives 0', () => {
    expect(resample([[0, 1]], gray(2, 1, 1, 1))).toStrictEqual([[1]]);
  });

  it('weights colour by alpha, so a transparent sample adds no colour, and averages alpha by area', () => {
    const rgba = { width: 2, height: 1, components: 3, bitsPerComponent: 8, alpha: 'last', targetWidth: 1, targetHeight: 1 } as const;
    expect(resample([[255, 0, 0, 0, 0, 0, 255, 255]], rgba)).toStrictEqual([[0, 0, 255, 128]]);
  });

  it('gives a target sample whose every source sample is transparent codes 0 and alpha 0', () => {
    // The second target sample: colour (10 × 255 + 200 × 51) / 306 is 41.7, and alpha (255 + 51) / 2.
    const grayAlpha = { width: 4, height: 1, components: 1, bitsPerComponent: 8, alpha: 'last', targetWidth: 2, targetHeight: 1 } as const;
    expect(resample([[90, 0, 70, 0, 10, 255, 200, 51]], grayAlpha)).toStrictEqual([[0, 0, 42, 153]]);
  });

  it('reads the gray-and-alpha values of 1-bit samples as codes 0 and 255', () => {
    // Bits 10 11 00 01: (1, alpha 0), (1, 1), (0, 0), (0, 1).
    const grayAlpha = { width: 4, height: 1, components: 1, bitsPerComponent: 1, alpha: 'last', targetWidth: 2, targetHeight: 1 } as const;
    expect(resample([[0b1011_0001]], grayAlpha)).toStrictEqual([[255, 128, 0, 128]]);
  });

  it.each([
    ['1-bit', 1, 8, [0b1011_0001], 4, [128, 255, 0, 128]],
    ['2-bit', 2, 4, [0b0001_1011], 4, [0, 85, 170, 255]],
    ['2-bit', 2, 4, [0b0001_1011], 2, [43, 213]],
    ['4-bit', 4, 4, [0x1f, 0x69], 2, [136, 128]],
    // 0x1234 is 4660, code 18; 0xff00 is 65280, code 254. Read low byte first they would be codes 52 and 1.
    ['16-bit', 16, 2, [0x12, 0x34, 0xff, 0x00], 2, [18, 254]],
    ['16-bit', 16, 2, [0x12, 0x34, 0xff, 0x00], 1, [136]],
  ])('takes %s samples to their nearest codes before averaging (case %#)', (_, bits, width, row, targetWidth, codes) => {
    expect(resample([row], { width, height: 1, components: 1, bitsPerComponent: bits, targetWidth, targetHeight: 1 })).toStrictEqual([codes]);
  });

  it.each([
    ['one byte short', 8, [0x00, 0x00]],
    ['one byte long', 8, [0x00, 0x00, 0x00, 0x00]],
    ['empty, where 3 samples of 1 bit round up to one byte', 1, []],
    ['one byte long, where 3 samples of 1 bit round up to one byte', 1, [0x00, 0x00]],
  ])('refuses a row %s', (_, bits, row) => {
    const events: Array<string> = [];
    const rows = resampleRows(recorded([row], events), { width: 3, height: 1, components: 1, bitsPerComponent: bits, targetWidth: 1, targetHeight: 1 });
    expect(() => rows.next()).toThrow(InvalidArgumentError);
    const again = resampleRows(recorded([row], events), { width: 3, height: 1, components: 1, bitsPerComponent: bits, targetWidth: 1, targetHeight: 1 });
    expect(() => again.next()).toThrow(expect.objectContaining({ reason: 'resample-rows', argument: 'rows' }));
    expect(events).toStrictEqual(['pull 0', 'closed', 'pull 0', 'closed']);
  });

  it('refuses a row that is not a Uint8Array', () => {
    const rows = attempt([Uint8ClampedArray.of(1, 2, 3)], gray(3, 1, 1, 1));
    expect(() => rows.next()).toThrow(InvalidArgumentError);
    const again = attempt([Uint8ClampedArray.of(1, 2, 3)], gray(3, 1, 1, 1));
    expect(() => again.next()).toThrow(expect.objectContaining({ reason: 'resample-rows', argument: 'rows' }));
  });

  it('keeps a target at the source size, sample for sample', () => {
    expect(
      resample(
        [
          [1, 2, 3],
          [4, 5, 6],
        ],
        gray(3, 2, 3, 2),
      ),
    ).toStrictEqual([
      [1, 2, 3],
      [4, 5, 6],
    ]);
  });

  it.each([
    ['targetWidth', gray(3, 2, 4, 2)],
    ['targetHeight', gray(3, 2, 3, 3)],
  ])('refuses a %s one past the source before asking for a row', (name, options) => {
    const pulls: Array<number> = [];
    expect(() => resampleRows(untouched(pulls), options)).toThrow(InvalidArgumentError);
    expect(() => resampleRows(untouched(pulls), options)).toThrow(expect.objectContaining({ reason: 'resample-options', argument: `options.${name}` }));
    expect(pulls).toStrictEqual([]);
  });

  it.each([
    ['options', 'options', null],
    ['options', 'options', []],
    ['width', 'options.width', { ...gray(3, 1, 1, 1), width: 1.5 }],
    ['height', 'options.height', { ...gray(3, 1, 1, 1), height: 0 }],
    ['components', 'options.components', { ...gray(3, 1, 1, 1), components: 0 }],
    ['bitsPerComponent', 'options.bitsPerComponent', { ...gray(3, 1, 1, 1), bitsPerComponent: 3 }],
    ['alpha', 'options.alpha', { ...gray(3, 1, 1, 1), alpha: 'first' }],
    ['targetWidth', 'options.targetWidth', { ...gray(3, 1, 1, 1), targetWidth: 0 }],
    // 562,949,953,421,312 components of 16 bits make a row of 2^53 bits.
    [
      'components one past a safe integer of bits in a row',
      'options.components',
      { ...gray(1, 1, 1, 1), bitsPerComponent: 16, components: 562_949_953_421_312 },
    ],
  ])('refuses %s outside its domain before asking for a row', (_, argument, options) => {
    const pulls: Array<number> = [];
    expect(() => attempt(untouched(pulls), options)).toThrow(InvalidArgumentError);
    expect(() => attempt(untouched(pulls), options)).toThrow(expect.objectContaining({ reason: 'resample-options', argument }));
    expect(pulls).toStrictEqual([]);
  });

  it('accepts components at a safe integer of bits in a row without asking for a row', () => {
    // floor((2^53 − 1) / 16) components of 16 bits; its working sums cannot be allocated, so no row is asked for.
    const pulls: Array<number> = [];
    expect(() => resampleRows(untouched(pulls), { ...gray(1, 1, 1, 1), bitsPerComponent: 16, components: 562_949_953_421_311 })).not.toThrow();
    expect(pulls).toStrictEqual([]);
  });

  it('throws ResourceLimitError allocation-failed for working sums the engine cannot allocate, before asking for a row', () => {
    // 2^45 components of 8 bits pass every check, and their sums take 2^48 bytes.
    const pulls: Array<number> = [];
    const options = { ...gray(1, 1, 1, 1), components: 2 ** 45 };
    expect(() => resampleRows(untouched(pulls), options).next()).toThrow(ResourceLimitError);
    expect(() => resampleRows(untouched(pulls), options).next()).toThrow(expect.objectContaining({ reason: 'allocation-failed' }));
    expect(pulls).toStrictEqual([]);
  });

  it('refuses rows that are not iterable', () => {
    expect(() => attempt({}, gray(1, 1, 1, 1))).toThrow(InvalidArgumentError);
    expect(() => attempt({}, gray(1, 1, 1, 1))).toThrow(expect.objectContaining({ reason: 'resample-rows', argument: 'rows' }));
  });

  it('ignores the layout fields of an image row read that are not options', () => {
    const layout = { width: 2, height: 1, components: 1, bitsPerComponent: 8, rowBytes: 2, colorSpaceFamily: 'DeviceGray' };
    expect(resample([[10, 30]], { ...layout, targetWidth: 1, targetHeight: 1 })).toStrictEqual([[20]]);
  });

  describe('exactness', () => {
    // floor((2^53 − 1) / 65,025): the most samples whose sums of 255 × 255 for each unit of area stay exact.
    const SAMPLES = 138_519_019_680;
    const sentinel = new Error('the source stops here');

    it('accepts width × height × 65,025 at 2^53 − 1 and asks for the first row', () => {
      const events: Array<string> = [];
      const rows = resampleRows(recorded([[0]], events, sentinel), gray(1, SAMPLES, 1, 1));
      expect(() => rows.next()).toThrow(sentinel);
      expect(events).toStrictEqual(['pull 0', 'fail', 'closed']);
    });

    it('refuses one sample more before asking for a row', () => {
      const pulls: Array<number> = [];
      expect(() => resampleRows(untouched(pulls), gray(1, SAMPLES + 1, 1, 1))).toThrow(ResourceLimitError);
      expect(() => resampleRows(untouched(pulls), gray(1, SAMPLES + 1, 1, 1))).toThrow(expect.objectContaining({ reason: 'resample-weights' }));
      expect(pulls).toStrictEqual([]);
    });

    // floor(sqrt(2^53 − 1)): the largest source and target count along one axis whose product is a safe integer.
    const SIDE = 94_906_265;

    it('accepts height × targetHeight at the limit and asks for the first row', () => {
      const events: Array<string> = [];
      const rows = resampleRows(recorded([[7]], events, sentinel), gray(1, SIDE, 1, SIDE));
      expect(nextCodes(rows)).toStrictEqual([7]);
      expect(() => rows.next()).toThrow(sentinel);
      expect(events).toStrictEqual(['pull 0', 'fail', 'closed']);
    });

    it.each([
      ['height × targetHeight', gray(1, SIDE + 1, 1, SIDE + 1)],
      ['width × targetWidth', gray(SIDE + 1, 1, SIDE + 1, 1)],
    ])('refuses %s one past the limit before asking for a row', (_, options) => {
      const pulls: Array<number> = [];
      expect(() => resampleRows(untouched(pulls), options)).toThrow(ResourceLimitError);
      expect(() => resampleRows(untouched(pulls), options)).toThrow(expect.objectContaining({ reason: 'resample-weights' }));
      expect(pulls).toStrictEqual([]);
    });

    it('blames a width whose weights pass 2^53 − 1 on the weights rather than on components, though its rows of 16-bit samples pass 2^53 bits', () => {
      const pulls: Array<number> = [];
      const options = { ...gray(2 ** 50, 1, 1, 1), bitsPerComponent: 16 };
      expect(() => resampleRows(untouched(pulls), options)).toThrow(ResourceLimitError);
      expect(() => resampleRows(untouched(pulls), options)).toThrow(expect.objectContaining({ reason: 'resample-weights' }));
      expect(pulls).toStrictEqual([]);
    });

    it('accepts width × targetWidth at the limit', () => {
      // Its working sums would take gigabytes, so no row is asked for.
      const pulls: Array<number> = [];
      expect(() => resampleRows(untouched(pulls), gray(SIDE, 1, SIDE, 1))).not.toThrow();
      expect(pulls).toStrictEqual([]);
    });
  });

  describe('the source', () => {
    it('is asked for exactly height rows and closed before the last target row is yielded', () => {
      const events: Array<string> = [];
      const source = recorded([[10], [20], [30], [40], [50], [60]], events);
      for (const row of resampleRows(source, gray(1, 4, 1, 2))) {
        events.push(`row ${String([...row])}`);
      }
      expect(events).toStrictEqual(['pull 0', 'pull 1', 'row 15', 'pull 2', 'pull 3', 'closed', 'row 35']);
    });

    it('is closed when the caller stops early', () => {
      const events: Array<string> = [];
      const rows = resampleRows(recorded([[10], [20], [30], [40]], events), gray(1, 4, 1, 2));
      expect(nextCodes(rows)).toStrictEqual([15]);
      rows.return(undefined);
      expect(events).toStrictEqual(['pull 0', 'pull 1', 'closed']);
    });

    it('that ends early gives the target rows already complete and then throws image-truncated', () => {
      const events: Array<string> = [];
      const rows = resampleRows(recorded([[10], [20], [30]], events), gray(1, 4, 1, 2));
      expect(nextCodes(rows)).toStrictEqual([15]);
      expect(() => rows.next()).toThrow(ParseError);
      expect(events).toStrictEqual(['pull 0', 'pull 1', 'pull 2', 'end']);
      const again = resampleRows(recorded([[10], [20], [30]], []), gray(1, 4, 1, 2));
      again.next();
      // Three rows of one byte were received.
      expect(() => again.next()).toThrow(expect.objectContaining({ reason: 'image-truncated', offset: 3 }));
    });

    it('that throws propagates its error unchanged after the target rows complete before it', () => {
      const failure = new ParseError('damaged', 7, 'stream-data');
      const events: Array<string> = [];
      const rows = resampleRows(recorded([[10], [20], [30]], events, failure), gray(1, 4, 1, 2));
      expect(nextCodes(rows)).toStrictEqual([15]);
      expect(() => rows.next()).toThrow(failure);
      expect(events).toStrictEqual(['pull 0', 'pull 1', 'pull 2', 'fail', 'closed']);
    });
  });

  it('reduces the rows of an image row read, its layout fields copied into the options, PNG-predicted Flate RGB of 6 by 4 samples, onto 4 by 3', () => {
    const rows = Array.from({ length: 4 }, (_, y) => Array.from({ length: 18 }, (_, at) => imageValue(Math.floor(at / 3), y, at % 3)));
    // PNG Up (ISO 32000-1:2008, 7.4.4.4): each row a tag 2 and each byte's difference from the byte above it, modulo 256.
    const predicted = rows.flatMap((row, y) => [2, ...row.map((byte, at) => (byte - (rows[y - 1]?.[at] ?? 0) + 256) % 256)]);
    const data = latin1Text(deflateZlib(Uint8Array.from(predicted)));
    const bytes = buildPdf([
      {
        xref: 'classic',
        trailer: '/Root 1 0 R',
        objects: [
          { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
          { number: 2, body: '<</Type/Pages/Kids[]/Count 0>>' },
          {
            number: 3,
            body: streamBody(
              '/Type/XObject/Subtype/Image/Width 6/Height 4/ColorSpace/DeviceRGB/BitsPerComponent 8/Filter/FlateDecode/DecodeParms<</Predictor 12/Colors 3/Columns 6>>',
              data,
            ),
          },
        ],
      },
    ]).bytes;
    const image = loadDocument(bytes).imageRows(pdfReference(3, 0));
    const { width, height, components, bitsPerComponent } = image;
    // Area-weighted means of the samples, rounded half up, computed apart from the library; bilinear filtering gives 28, 99, 159, … instead.
    expect(Array.from(resampleRows(image, { width, height, components, bitsPerComponent, targetWidth: 4, targetHeight: 3 }), row => [...row])).toStrictEqual([
      [40, 111, 161, 107, 178, 100, 131, 138, 209, 152, 202, 145],
      [145, 173, 116, 106, 134, 162, 156, 99, 170, 157, 100, 171],
      [169, 154, 55, 151, 137, 80, 101, 172, 179, 80, 109, 116],
    ]);
  });

  describe('codes', () => {
    // The codes were recorded from the reducer that looked up each sample's target samples by division, so that its horizontal pass can change without the comparison becoming one with itself.
    it.each([
      [
        '8 by 4 RGB onto 2 by 2, a whole ratio',
        8,
        4,
        3,
        false,
        2,
        2,
        [
          [41, 130, 155, 135, 160, 121],
          [128, 153, 114, 118, 111, 136],
        ],
      ],
      [
        '13 by 7 gray with alpha, some 0, onto 5 by 3',
        13,
        7,
        1,
        true,
        5,
        3,
        [
          [29, 145, 123, 140, 102, 123, 96, 153, 168, 109],
          [163, 132, 147, 127, 155, 143, 97, 133, 117, 131],
          [184, 133, 153, 144, 171, 144, 99, 123, 115, 170],
        ],
      ],
      [
        '11 by 3 gray onto 10 by 2',
        11,
        3,
        1,
        false,
        10,
        2,
        [
          [6, 22, 56, 105, 172, 115, 98, 152, 122, 162],
          [41, 62, 99, 153, 147, 94, 159, 93, 161, 81],
        ],
      ],
      ['7 by 2 samples of 5 components onto 3 by 1', 7, 2, 5, false, 3, 1, [[18, 107, 196, 29, 118, 93, 182, 88, 104, 156, 130, 109, 162, 141, 102]]],
      ['6 by 5 RGB with alpha, some 0, onto 1 by 1', 6, 5, 3, true, 1, 1, [[121, 136, 138, 132]]],
    ])('reduces %s', (_, width, height, components, alpha, targetWidth, targetHeight, codes) => {
      const channels = components + (alpha ? 1 : 0);
      const rows = Array.from({ length: height }, (_, y) =>
        Array.from({ length: width * channels }, (_, at) =>
          alpha && at % channels === components ? sourceAlpha(Math.floor(at / channels), y) : sourceValue(Math.floor(at / channels), y, at % channels),
        ),
      );
      expect(resample(rows, { width, height, components, bitsPerComponent: 8, alpha: alpha ? 'last' : 'none', targetWidth, targetHeight })).toStrictEqual(
        codes,
      );
    });
  });

  describe('properties', () => {
    it('gives back an image whose every sample was repeated k by k when reduced by k', async () => {
      await fc.assert(
        fc.property(
          fc.record({
            width: fc.integer({ min: 1, max: 5 }),
            height: fc.integer({ min: 1, max: 5 }),
            components: fc.integer({ min: 1, max: 4 }),
            alpha: fc.boolean(),
            k: fc.integer({ min: 1, max: 4 }),
            seed: fc.array(fc.integer({ min: 0, max: 255 }), { minLength: 1, maxLength: 125 }),
          }),
          ({ width, height, components, alpha, k, seed }) => {
            const channels = components + (alpha ? 1 : 0);
            const image = Array.from({ length: height }, (_, y) =>
              Array.from({ length: width * channels }, (_, at) => seed[(y * width * channels + at) % seed.length] ?? 0),
            );
            // Each sample repeated k times across, and each row k times down.
            const wide = (row: ReadonlyArray<number>): Array<number> =>
              Array.from({ length: width * k }, (_, x) => row.slice(Math.floor(x / k) * channels, (Math.floor(x / k) + 1) * channels)).flat();
            const repeated = image.flatMap(row => Array.from({ length: k }, () => wide(row)));
            // A sample of alpha 0 adds no colour, so its codes come back as 0.
            const expected = image.map(row =>
              row.map((code, at) => (alpha && at % channels < components && row[at - (at % channels) + components] === 0 ? 0 : code)),
            );
            const options = {
              width: width * k,
              height: height * k,
              components,
              bitsPerComponent: 8,
              alpha: alpha ? 'last' : 'none',
              targetWidth: width,
              targetHeight: height,
            } as const;
            expect(resample(repeated, options)).toStrictEqual(expected);
          },
        ),
      );
    });
  });
});
