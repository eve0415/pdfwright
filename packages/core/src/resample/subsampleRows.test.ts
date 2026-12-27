import type { SubsampleRowsOptions } from './subsampleRows.ts';

import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { InvalidArgumentError } from '../error/invalidArgumentError.ts';
import { ParseError } from '../error/parseError.ts';
import { ResourceLimitError } from '../error/resourceLimitError.ts';

import { resampleRows } from './resampleRows.ts';
import { nearestIndex, subsampleRows } from './subsampleRows.ts';

// The rows a call yields, each as plain numbers.
const subsample = (rows: ReadonlyArray<ReadonlyArray<number>>, options: SubsampleRowsOptions): Array<Array<number>> =>
  Array.from(
    subsampleRows(
      rows.map(row => Uint8Array.from(row)),
      options,
    ),
    row => [...row],
  );

// Gray 8-bit rows of the given size onto the given target.
const gray = (width: number, height: number, targetWidth: number, targetHeight: number): SubsampleRowsOptions => ({
  width,
  height,
  channels: 1,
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

// The values of the next row a generator yields, or none once it is done.
const nextValues = (rows: Generator<Uint8Array>): Array<number> => {
  const step = rows.next();
  return step.done === true ? [] : [...step.value];
};

// A caller without type checking can pass any value, so the tests do.
const attempt = (rows: unknown, options: unknown): Generator<Uint8Array<ArrayBuffer>> => {
  // @ts-expect-error -- a caller without type checking can pass any value.
  return subsampleRows(rows, options);
};

// A source whose rows are never asked for: any pull fails the test.
const untouched = (pulls: Array<number>): Iterable<Uint8Array> => ({
  [Symbol.iterator]() {
    pulls.push(1);
    return [][Symbol.iterator]();
  },
});

// A source of `height` one-byte rows made on demand, each its index modulo 256, recording how many were asked for.
const lazyRows = (height: number, pulls: { count: number }): Iterable<Uint8Array> => ({
  *[Symbol.iterator]() {
    for (let index = 0; index < height; index++) {
      pulls.count++;
      yield Uint8Array.of(index % 256);
    }
  },
});

// floor((2i + 1) × source / (2 × target)) in BigInt.
const nearest = (index: number, source: number, target: number): number => Number(((2n * BigInt(index) + 1n) * BigInt(source)) / (2n * BigInt(target)));

// An independent reading of the formula: the bits of each row as a string of 0 and 1, the indices in BigInt, and the target rows packed from that string with zero pad bits.
const reference = (rows: ReadonlyArray<Uint8Array>, options: SubsampleRowsOptions): Array<Array<number>> => {
  const { width, height, channels, bitsPerComponent: bits, targetWidth, targetHeight } = options;
  const sampleBits = channels * bits;
  return Array.from({ length: targetHeight }, (_, j) => {
    const row = rows[nearest(j, height, targetHeight)] ?? new Uint8Array();
    const all = [...row].map(byte => byte.toString(2).padStart(8, '0')).join('');
    let picked = '';
    for (let i = 0; i < targetWidth; i++) {
      const x = nearest(i, width, targetWidth);
      picked += all.slice(x * sampleBits, (x + 1) * sampleBits);
    }
    picked = picked.padEnd(Math.ceil(picked.length / 8) * 8, '0');
    return Array.from({ length: picked.length / 8 }, (_, at) => Number.parseInt(picked.slice(at * 8, at * 8 + 8), 2));
  });
};

describe('subsampleRows', () => {
  it('takes the sample under the centre of each target sample on both axes, 7 onto 3 picking samples 1, 3 and 5 where the left edges are 0, 2 and 4', () => {
    // Sample (x, y) is 10x + y, so each value names its column and its row.
    const rows = Array.from({ length: 7 }, (_, y) => Array.from({ length: 7 }, (_, x) => x * 10 + y));
    expect(subsample(rows, gray(7, 7, 3, 3))).toStrictEqual([
      [11, 31, 51],
      [13, 33, 53],
      [15, 35, 55],
    ]);
  });

  it('keeps 4-bit indices as they are, an index 3 staying 3 where an 8-bit code would be 51, with a zero pad nibble after an odd count', () => {
    // Samples 5, 3, 12, 10, 1, 15 and 2, and a pad nibble of all ones.
    const row = [0x53, 0xca, 0x1f, 0x2f];
    expect(subsample([row], { width: 7, height: 1, channels: 1, bitsPerComponent: 4, targetWidth: 3, targetHeight: 1 })).toStrictEqual([[0x3a, 0xf0]]);
  });

  it('keeps 1-bit samples packed, 37 onto 10 giving 2 bytes whose 6 pad bits are zero though the source pads with ones', () => {
    // Samples 1, 5, 9, 12, 16, 20, 24, 27, 31 and 35 are 0, 0, 1, 1, 1, 0, 0, 1, 1 and 1; the left edges would give 0xc4 0x00.
    const row = [0b1011_0010, 0b0110_1100, 0b1110_0101, 0b0001_1011, 0b1011_1111];
    expect(subsample([row], { width: 37, height: 1, channels: 1, bitsPerComponent: 1, targetWidth: 10, targetHeight: 1 })).toStrictEqual([[0x39, 0xc0]]);
  });

  it('keeps a 16-bit value high byte first', () => {
    const row = [0xab, 0xcd, 0x12, 0x34, 0x56, 0x78];
    expect(subsample([row], { width: 3, height: 1, channels: 1, bitsPerComponent: 16, targetWidth: 1, targetHeight: 1 })).toStrictEqual([[0x12, 0x34]]);
  });

  it('keeps every value of a sample of several bytes together', () => {
    const row = Uint8Array.from({ length: 21 }, (_, index) => index);
    const result = Array.from(subsampleRows([row], { ...gray(7, 1, 3, 1), channels: 3 }));
    expect(result).toStrictEqual([Uint8Array.of(3, 4, 5, 9, 10, 11, 15, 16, 17)]);
  });

  it('copies an alpha as one more value, so a sample of alpha 0 keeps its colour', () => {
    const row = [10, 20, 30, 255, 200, 100, 50, 0, 40, 50, 60, 255];
    expect(subsample([row], { width: 3, height: 1, channels: 4, bitsPerComponent: 8, targetWidth: 1, targetHeight: 1 })).toStrictEqual([[200, 100, 50, 0]]);
  });

  it('gives back fresh copies of the rows when the target is the source size', () => {
    // 2-bit samples, five to a row, with zero pad bits.
    const rows = [Uint8Array.of(0b1101_1000, 0b1100_0000), Uint8Array.of(0b0010_0111, 0b0100_0000)];
    const result = Array.from(subsampleRows(rows, { width: 5, height: 2, channels: 1, bitsPerComponent: 2, targetWidth: 5, targetHeight: 2 }));
    expect(result).toStrictEqual(rows);
    expect(result[0]).not.toBe(rows[0]);
    expect(result[1]).not.toBe(rows[1]);
  });

  describe('refuses', () => {
    it.each([
      ['targetWidth', gray(3, 3, 4, 3)],
      ['targetHeight', gray(3, 3, 3, 4)],
    ])('a %s one past the source before asking for a row', (name, options) => {
      const pulls: Array<number> = [];
      expect(() => subsampleRows(untouched(pulls), options)).toThrow(InvalidArgumentError);
      expect(() => subsampleRows(untouched(pulls), options)).toThrow(expect.objectContaining({ reason: 'resample-options', argument: `options.${name}` }));
      expect(pulls).toStrictEqual([]);
    });

    it.each([
      ['options', null],
      ['options', [1, 1, 1, 8, 1, 1]],
      ['options.width', { ...gray(1, 1, 1, 1), width: 0 }],
      ['options.width', { ...gray(1, 1, 1, 1), width: 1.5 }],
      ['options.width', { ...gray(1, 1, 1, 1), width: 2 ** 53 }],
      ['options.height', { ...gray(1, 1, 1, 1), height: -1 }],
      ['options.height', { ...gray(1, 1, 1, 1), height: '1' }],
      ['options.channels', { ...gray(1, 1, 1, 1), channels: 0 }],
      ['options.channels', { ...gray(1, 1, 1, 1), channels: Number.NaN }],
      ['options.bitsPerComponent', { ...gray(1, 1, 1, 1), bitsPerComponent: 3 }],
      ['options.bitsPerComponent', { ...gray(1, 1, 1, 1), bitsPerComponent: 32 }],
      ['options.bitsPerComponent', { ...gray(1, 1, 1, 1), bitsPerComponent: '8' }],
      ['options.targetWidth', { ...gray(1, 1, 1, 1), targetWidth: 0 }],
      ['options.targetHeight', { ...gray(1, 1, 1, 1), targetHeight: undefined }],
    ])('%s outside its domain', (argument, options) => {
      const pulls: Array<number> = [];
      expect(() => attempt(untouched(pulls), options)).toThrow(InvalidArgumentError);
      expect(() => attempt(untouched(pulls), options)).toThrow(expect.objectContaining({ reason: 'resample-options', argument }));
      expect(pulls).toStrictEqual([]);
    });

    it('channels whose rows pass 2^53 bits', () => {
      // 2^40 samples of 2^9 values of 16 bits: 2^53 bits, with both axes well within their bound.
      const options = { width: 2 ** 40, height: 1, channels: 2 ** 9, bitsPerComponent: 16, targetWidth: 1, targetHeight: 1 };
      expect(() => subsampleRows([], options)).toThrow(InvalidArgumentError);
      expect(() => subsampleRows([], options)).toThrow(expect.objectContaining({ reason: 'resample-options', argument: 'options.channels' }));
      expect(() => subsampleRows([], { ...options, channels: 2 ** 9 - 1 })).not.toThrow();
      // 441,650,591 samples of 20,394,401 values of 1 bit: 2^53 − 1 bits.
      expect(() =>
        subsampleRows([], { width: 441_650_591, height: 1, channels: 20_394_401, bitsPerComponent: 1, targetWidth: 1, targetHeight: 1 }),
      ).not.toThrow();
    });

    it('rows that are not iterable', () => {
      expect(() => attempt(5, gray(1, 1, 1, 1))).toThrow(InvalidArgumentError);
      expect(() => attempt(5, gray(1, 1, 1, 1))).toThrow(expect.objectContaining({ reason: 'resample-rows', argument: 'rows' }));
    });

    it.each([
      ['one byte short', Uint8Array.of(1)],
      ['one byte long', Uint8Array.of(1, 2, 3)],
      ['not a Uint8Array', [1, 2]],
    ])('a row %s, though the target takes another row, and closes the source', (_, wrong) => {
      const events: Array<string> = [];
      const source: Iterable<unknown> = {
        *[Symbol.iterator]() {
          try {
            yield wrong;
            yield Uint8Array.of(1, 2);
          } finally {
            events.push('closed');
          }
        },
      };
      // 3 rows onto 1 take row 1 only.
      const rows = attempt(source, gray(2, 3, 2, 1));
      expect(() => rows.next()).toThrow(expect.objectContaining({ reason: 'resample-rows', argument: 'rows' }));
      expect(events).toStrictEqual(['closed']);
      // A generator throws only once, so a second call shows the class.
      expect(() => attempt([wrong], gray(2, 3, 2, 1)).next()).toThrow(InvalidArgumentError);
    });
  });

  describe('the bound along each axis', () => {
    // 6361 × 69431 × 20394401 is 2^53 − 1, so this height times this target is the largest safe integer.
    const HEIGHT = 441_650_591;
    const TARGET = 20_394_401;

    it('accepts height × targetHeight at 2^53 − 1 and gives the first row from a lazy source', () => {
      expect(BigInt(HEIGHT) * BigInt(TARGET)).toBe(2n ** 53n - 1n);
      const pulls = { count: 0 };
      const rows = subsampleRows(lazyRows(HEIGHT, pulls), gray(1, HEIGHT, 1, TARGET));
      // floor(HEIGHT / (2 × TARGET)) is row 10, so 11 rows are asked for.
      expect(nextValues(rows)).toStrictEqual([10]);
      expect(pulls.count).toBe(11);
      rows.return(undefined);
    });

    it.each([
      ['height × targetHeight', gray(1, 2 ** 27, 1, 2 ** 26)],
      ['width × targetWidth', gray(2 ** 27, 1, 2 ** 26, 1)],
    ])('refuses %s at 2^53 before asking for a row', (_, options) => {
      const pulls: Array<number> = [];
      expect(() => subsampleRows(untouched(pulls), options)).toThrow(ResourceLimitError);
      expect(() => subsampleRows(untouched(pulls), options)).toThrow(expect.objectContaining({ reason: 'resample-weights' }));
      expect(pulls).toStrictEqual([]);
    });

    it('accepts width × targetWidth at 2^53 − 1 before asking for a row', () => {
      const pulls: Array<number> = [];
      expect(() => subsampleRows(untouched(pulls), gray(HEIGHT, 1, TARGET, 1))).not.toThrow();
      expect(pulls).toStrictEqual([]);
    });

    it('accepts a size whose box-filter sums, width × height × 65,025, pass 2^53 − 1, and gives its first row, where resampleRows refuses it', () => {
      const side = 2 ** 19;
      expect(() => resampleRows([], { width: side, height: side, components: 1, bitsPerComponent: 8, targetWidth: 1, targetHeight: side })).toThrow(
        expect.objectContaining({ reason: 'resample-weights' }),
      );
      const row = new Uint8Array(side);
      row[side / 2] = 9;
      const rows = subsampleRows([row], gray(side, side, 1, side));
      expect(nextValues(rows)).toStrictEqual([9]);
    });
  });

  describe('the source', () => {
    it('is asked for exactly height rows and closed before the last target row is yielded', () => {
      const events: Array<string> = [];
      const source = recorded([[10], [20], [30], [40], [50], [60]], events);
      for (const row of subsampleRows(source, gray(1, 4, 1, 2))) {
        events.push(`row ${String([...row])}`);
      }
      expect(events).toStrictEqual(['pull 0', 'pull 1', 'row 20', 'pull 2', 'pull 3', 'closed', 'row 40']);
    });

    it('is asked for the rows after the last row it takes before the last target row is yielded', () => {
      const events: Array<string> = [];
      // 5 rows onto 2 take rows 1 and 3, and row 4 is still asked for.
      for (const row of subsampleRows(recorded([[10], [20], [30], [40], [50]], events), gray(1, 5, 1, 2))) {
        events.push(`row ${String([...row])}`);
      }
      expect(events).toStrictEqual(['pull 0', 'pull 1', 'row 20', 'pull 2', 'pull 3', 'pull 4', 'closed', 'row 40']);
    });

    it('is closed when the caller stops early', () => {
      const events: Array<string> = [];
      const rows = subsampleRows(recorded([[10], [20], [30], [40]], events), gray(1, 4, 1, 2));
      expect(nextValues(rows)).toStrictEqual([20]);
      rows.return(undefined);
      expect(events).toStrictEqual(['pull 0', 'pull 1', 'closed']);
    });

    it('that ends early gives the target rows already complete and then throws image-truncated', () => {
      const events: Array<string> = [];
      const rows = subsampleRows(recorded([[10], [20], [30]], events), gray(1, 4, 1, 2));
      expect(nextValues(rows)).toStrictEqual([20]);
      expect(() => rows.next()).toThrow(ParseError);
      expect(events).toStrictEqual(['pull 0', 'pull 1', 'pull 2', 'end']);
      const again = subsampleRows(
        recorded(
          [
            [10, 11],
            [20, 21],
            [30, 31],
          ],
          [],
        ),
        gray(2, 4, 1, 2),
      );
      again.next();
      // Three rows of two bytes were received.
      expect(() => again.next()).toThrow(expect.objectContaining({ reason: 'image-truncated', offset: 6 }));
    });

    it('that ends after the last row it takes gives that row and then throws image-truncated', () => {
      const rows = subsampleRows(recorded([[10], [20], [30], [40]], []), gray(1, 5, 1, 2));
      expect(nextValues(rows)).toStrictEqual([20]);
      expect(nextValues(rows)).toStrictEqual([40]);
      expect(() => rows.next()).toThrow(expect.objectContaining({ reason: 'image-truncated', offset: 4 }));
      const again = subsampleRows(recorded([[10], [20], [30], [40]], []), gray(1, 5, 1, 2));
      again.next();
      again.next();
      expect(() => again.next()).toThrow(ParseError);
    });

    it('that throws propagates its error unchanged after the target rows complete before it', () => {
      const failure = new ParseError('damaged', 7, 'stream-data');
      const events: Array<string> = [];
      const rows = subsampleRows(recorded([[10], [20], [30]], events, failure), gray(1, 4, 1, 2));
      expect(nextValues(rows)).toStrictEqual([20]);
      expect(() => rows.next()).toThrow(failure);
      expect(events).toStrictEqual(['pull 0', 'pull 1', 'pull 2', 'fail', 'closed']);
    });

    it('that throws after the last row it takes gives that row and then propagates its error unchanged', () => {
      const failure = new ParseError('damaged', 7, 'stream-data');
      const events: Array<string> = [];
      // 5 rows onto 2 take rows 1 and 3, and the source throws when row 4 is asked for.
      const rows = subsampleRows(recorded([[10], [20], [30], [40]], events, failure), gray(1, 5, 1, 2));
      expect(nextValues(rows)).toStrictEqual([20]);
      expect(nextValues(rows)).toStrictEqual([40]);
      expect(() => rows.next()).toThrow(failure);
      expect(events).toStrictEqual(['pull 0', 'pull 1', 'pull 2', 'pull 3', 'fail', 'closed']);
    });
    it('with a row refused after the last row it takes is closed, gives that row and then throws resample-rows', () => {
      const events: Array<string> = [];
      // 5 rows onto 2 take rows 1 and 3, and row 4 is one byte long.
      const rows = subsampleRows(recorded([[10], [20], [30], [40], [1, 2]], events), gray(1, 5, 1, 2));
      for (let taken = 0; taken < 2; taken++) {
        events.push(`row ${String(nextValues(rows))}`);
      }
      expect(() => rows.next()).toThrow(expect.objectContaining({ reason: 'resample-rows', argument: 'rows' }));
      expect(events).toStrictEqual(['pull 0', 'pull 1', 'row 20', 'pull 2', 'pull 3', 'pull 4', 'closed', 'row 40']);
      // A generator throws only once, so a second call shows the class.
      const again = subsampleRows(recorded([[10], [20], [30], [40], [1, 2]], []), gray(1, 5, 1, 2));
      again.next();
      again.next();
      expect(() => again.next()).toThrow(InvalidArgumentError);
    });
  });

  describe('nearestIndex', () => {
    // 6361 × 69431 × 20394401 is 2^53 − 1. The last pair's product is 2^53 − 11, and its last index rounds up to the next sample when the numerator keeps the half unit of an odd source.
    it.each([
      [6361 * 69_431, 20_394_401],
      [6361 * 20_394_401, 69_431],
      [69_431 * 20_394_401, 6361],
      [3_002_399_751_580_327, 3],
    ])('agrees with BigInt over the last indices of %i samples onto %i, whose product is at or just below 2^53 − 1', (source, target) => {
      const indices = Array.from({ length: Math.min(target, 4096) }, (_, back) => target - 1 - back);
      expect(indices.map(index => nearestIndex(index, source, target))).toStrictEqual(indices.map(index => nearest(index, source, target)));
    });
  });

  describe('properties', () => {
    const layout = fc
      .record({
        width: fc.integer({ min: 1, max: 40 }),
        height: fc.integer({ min: 1, max: 12 }),
        channels: fc.integer({ min: 1, max: 5 }),
        bitsPerComponent: fc.constantFrom(1, 2, 4, 8, 16),
      })
      .chain(({ width, height, channels, bitsPerComponent }) =>
        fc.record({
          options: fc.record({
            width: fc.constant(width),
            height: fc.constant(height),
            channels: fc.constant(channels),
            bitsPerComponent: fc.constant(bitsPerComponent),
            targetWidth: fc.integer({ min: 1, max: width }),
            targetHeight: fc.integer({ min: 1, max: height }),
          }),
          // Any bytes, pad bits included.
          rows: fc.array(
            fc.uint8Array({ minLength: Math.ceil((width * channels * bitsPerComponent) / 8), maxLength: Math.ceil((width * channels * bitsPerComponent) / 8) }),
            {
              minLength: height,
              maxLength: height,
            },
          ),
        }),
      );

    it('agrees with an independent BigInt reading of the index formula', async () => {
      await fc.assert(
        fc.property(layout, ({ options, rows }) => {
          expect(Array.from(subsampleRows(rows, options), row => [...row])).toStrictEqual(reference(rows, options));
        }),
      );
    });

    it('gives back an image whose every sample was repeated k by k when reduced by k', async () => {
      await fc.assert(
        fc.property(
          fc.record({
            width: fc.integer({ min: 1, max: 6 }),
            height: fc.integer({ min: 1, max: 5 }),
            channels: fc.integer({ min: 1, max: 4 }),
            bits: fc.constantFrom(1, 2, 4, 8, 16),
            k: fc.integer({ min: 1, max: 4 }),
            seed: fc.array(fc.integer({ min: 0, max: 65_535 }), { minLength: 1, maxLength: 120 }),
          }),
          ({ width, height, channels, bits, k, seed }) => {
            const values = (y: number): Array<number> =>
              Array.from({ length: width * channels }, (_, at) => (seed[(y * width * channels + at) % seed.length] ?? 0) % 2 ** bits);
            // Packs values from the most significant bit, each row starting on a byte, with zero pad bits.
            const pack = (row: ReadonlyArray<number>): Array<number> => {
              const text = row.map(value => value.toString(2).padStart(bits, '0')).join('');
              const padded = text.padEnd(Math.ceil(text.length / 8) * 8, '0');
              return Array.from({ length: padded.length / 8 }, (_, at) => Number.parseInt(padded.slice(at * 8, at * 8 + 8), 2));
            };
            const image = Array.from({ length: height }, (_, y) => values(y));
            const repeated = image.flatMap(row => {
              const wide = Array.from({ length: width * k }, (_, x) => row.slice(Math.floor(x / k) * channels, (Math.floor(x / k) + 1) * channels)).flat();
              return Array.from({ length: k }, () => pack(wide));
            });
            const options = { width: width * k, height: height * k, channels, bitsPerComponent: bits, targetWidth: width, targetHeight: height };
            expect(subsample(repeated, options)).toStrictEqual(image.map(pack));
          },
        ),
      );
    });
  });
});
