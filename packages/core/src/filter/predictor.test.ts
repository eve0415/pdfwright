import type { PredictorParameters } from './predictor.ts';

import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { ParseError } from '../error/parseError.ts';
import { ResourceLimitError } from '../error/resourceLimitError.ts';
import { UnsupportedFeatureError } from '../error/unsupportedFeatureError.ts';
import { processedBytesBudget } from '../error/workBudget.ts';
import { HeldBytes } from '../operation/heldBytes.ts';

import { undoPngBytes, undoPredictor as undoPredictorMetered } from './predictor.ts';

const undoPredictor = (data: Uint8Array, parameters: PredictorParameters): Uint8Array => undoPredictorMetered(data, parameters, undefined);

const paeth = (left: number, above: number, upperLeft: number): number => {
  const estimate = left + above - upperLeft;
  const distances = [Math.abs(estimate - left), Math.abs(estimate - above), Math.abs(estimate - upperLeft)];
  const smallest = Math.min(...distances);
  if (distances[0] === smallest) {
    return left;
  }
  return distances[1] === smallest ? above : upperLeft;
};

const predict = (tag: number, [left, above, upperLeft]: readonly [number, number, number]): number => {
  if (tag === 1) {
    return left;
  }
  if (tag === 2) {
    return above;
  }
  if (tag === 3) {
    return Math.floor((left + above) / 2);
  }
  if (tag === 4) {
    return paeth(left, above, upperLeft);
  }
  return 0;
};

// Encodes rows with the PNG filter named by each row's tag (RFC 2083, 6).
const pngEncode = (rows: ReadonlyArray<ReadonlyArray<number>>, tags: ReadonlyArray<number>, bytesPerPixel: number): Uint8Array => {
  const output: Array<number> = [];
  let previous: ReadonlyArray<number> = [];
  for (const [rowIndex, row] of rows.entries()) {
    const tag = tags[rowIndex] ?? 0;
    output.push(tag);
    for (const [index, byte] of row.entries()) {
      const left = row[index - bytesPerPixel] ?? 0;
      const upperLeft = previous[index - bytesPerPixel] ?? 0;
      output.push((byte - predict(tag, [left, previous[index] ?? 0, upperLeft]) + 256) % 256);
    }
    previous = row;
  }
  return Uint8Array.from(output);
};

// Replaces each component of each row with its difference from the component one sample to the left, modulo 2^bits, leaving the padding bits after the last sample as they are (TIFF 6.0, Section 14).
const tiffEncode = (rows: ReadonlyArray<ReadonlyArray<number>>, colors: number, bits: number, columns: number): Uint8Array => {
  const output: Array<number> = [];
  for (const row of rows) {
    const text = row.map(byte => byte.toString(2).padStart(8, '0')).join('');
    const components = Array.from({ length: colors * columns }, (_, index) => Number.parseInt(text.slice(index * bits, (index + 1) * bits), 2));
    const differences = components.map((value, index) => (index < colors ? value : (value - (components[index - colors] ?? 0) + 2 ** bits) % 2 ** bits));
    const encoded = differences.map(value => value.toString(2).padStart(bits, '0')).join('') + text.slice(colors * columns * bits);
    for (let offset = 0; offset < encoded.length; offset += 8) {
      output.push(Number.parseInt(encoded.slice(offset, offset + 8), 2));
    }
  }
  return Uint8Array.from(output);
};

// Undoes one filtered row a byte at a time, from the bytes to its left in the row and those of the row above, all 0 outside the image (ISO 32000-1:2008, 7.4.4.4).
const undoRowByByte = (tag: number, filtered: ReadonlyArray<number>, above: ReadonlyArray<number> | undefined, bytesPerPixel: number): Array<number> => {
  const row: Array<number> = [];
  for (const [index, byte] of filtered.entries()) {
    const left = index >= bytesPerPixel ? (row[index - bytesPerPixel] ?? 0) : 0;
    const upperLeft = index >= bytesPerPixel ? (above?.[index - bytesPerPixel] ?? 0) : 0;
    row.push((byte + predict(tag, [left, above?.[index] ?? 0, upperLeft])) % 256);
  }
  return row;
};

// Where undoPngBytes finds its rows: the filtered row undone in place, or copied from its own buffer to another, with the row above in its own buffer or, as decodeStream's predictor keeps it, earlier in the target.
type Layout = 'in place' | 'separate' | 'above in target';

interface Pieces {
  readonly tag: number;
  readonly filtered: ReadonlyArray<number>;
  readonly above: ReadonlyArray<number> | undefined;
  readonly bytesPerPixel: number;
  readonly cuts: ReadonlyArray<number>;
  readonly layout: Layout;
}

// Bytes around each row that are neither 0 nor the same as each other, so that reading or writing one in place of a row byte changes the result.
const padding = (length: number, seed: number): Array<number> => Array.from({ length }, (_, index) => 1 + ((index * 37 + seed * 101) % 255));

// Undoes `filtered` with undoPngBytes in the pieces between `cuts`, in order, and returns the target buffer with what it should hold: the padding as it was and the row as undoRowByByte undoes it.
const undoInPieces = ({ tag, filtered, above, bytesPerPixel, cuts, layout }: Pieces) => {
  const length = filtered.length;
  const aboveBytes = above === undefined ? undefined : Uint8Array.from([...padding(3, 1), ...above, ...padding(2, 2)]);
  const source = Uint8Array.from([...padding(2, 3), ...filtered, ...padding(2, 4)]);
  const aboveInTarget = layout === 'above in target' && aboveBytes !== undefined;
  const lead = aboveInTarget ? [...aboveBytes, ...padding(1, 5)] : padding(1, 5);
  const target = layout === 'in place' ? source : Uint8Array.from([...lead, ...padding(length, 6), ...padding(3, 7)]);
  const targetStart = layout === 'in place' ? 2 : lead.length;
  const expected = Uint8Array.from(target);
  expected.set(undoRowByByte(tag, filtered, above, bytesPerPixel), targetStart);
  const bounds = [0, ...cuts.toSorted((a, b) => a - b), length];
  for (let piece = 1; piece < bounds.length; piece++) {
    // The row above starts after the three bytes of padding before it, whether in its own buffer or at the start of the target.
    undoPngBytes(tag, source, 2, target, targetStart, aboveInTarget ? target : aboveBytes, 3, bounds[piece - 1] ?? 0, bounds[piece] ?? 0, bytesPerPixel);
  }
  return { actual: target, expected };
};

const rows = [
  [10, 200, 30, 40, 250, 60],
  [11, 190, 35, 45, 255, 1],
  [0, 255, 128, 127, 3, 250],
  [99, 98, 97, 96, 95, 94],
  [1, 2, 3, 4, 5, 6],
  // RFC 2083, 6.6 breaks Paeth ties in the order left, above, upper left. Below this row, byte 3 sees left 0, above 3 and upper left 2, a tie between left and upper left, and byte 4 sees left 3, above 0 and upper left 2, a tie between above and upper left.
  [2, 2, 9, 3, 0, 7],
  [0, 3, 5, 6, 7, 8],
];

describe('predictors', () => {
  it('passes data through for predictor 1', () => {
    const data = Uint8Array.of(1, 2, 3);
    expect(undoPredictor(data, { predictor: 1, colors: 1, bitsPerComponent: 8, columns: 1 })).toStrictEqual(data);
  });

  it('counts the output of TIFF Predictor 2 at the length of its data, a partial last row included', () => {
    const held = new HeldBytes();
    const output = undoPredictorMetered(
      Uint8Array.of(1, 2, 3, 4, 5, 6, 7),
      { predictor: 2, colors: 1, bitsPerComponent: 8, columns: 3 },
      undefined,
      held.account('The predictor output'),
    );
    expect([output, held.usedBytes]).toStrictEqual([Uint8Array.of(1, 3, 6, 4, 9, 15, 7), 7]);
  });

  it('undoes every PNG row tag, including different tags per row', () => {
    const expected = Uint8Array.from(rows.flat());
    for (const tags of [
      [0, 0, 0, 0, 0, 0, 0],
      [1, 1, 1, 1, 1, 1, 1],
      [2, 2, 2, 2, 2, 2, 2],
      [3, 3, 3, 3, 3, 3, 3],
      [4, 4, 4, 4, 4, 4, 4],
      [0, 1, 2, 3, 4, 0, 4],
    ]) {
      const encoded = pngEncode(rows, tags, 3);
      expect(undoPredictor(encoded, { predictor: 15, colors: 3, bitsPerComponent: 8, columns: 2 })).toStrictEqual(expected);
    }
  });

  // ISO 32000-1:2008, 7.4.4.4: the PNG predictors work on bytes, and each byte is predicted from the corresponding byte of the sample to its left, which is max(1, ceil(Colors * BitsPerComponent / 8)) bytes back.
  it.each([
    ['two bytes per sample for one 16-bit component', 1, 16, 3, 2],
    ['six bytes per sample for three 16-bit components', 3, 16, 2, 6],
    ['one byte for two 4-bit samples packed in it', 1, 4, 4, 1],
    ['one byte for eight 1-bit samples packed in it', 1, 1, 16, 1],
  ])('predicts PNG rows from %s', (_, colors, bitsPerComponent, columns, bytesPerPixel) => {
    const rowBytes = Math.ceil((colors * bitsPerComponent * columns) / 8);
    const decoded = [0, 1, 2].map(row => Array.from({ length: rowBytes }, (__, index) => (row * 89 + index * 53 + 17) & 255));
    for (const tags of [
      [1, 1, 1],
      [3, 3, 3],
      [4, 4, 4],
    ]) {
      expect(undoPredictor(pngEncode(decoded, tags, bytesPerPixel), { predictor: 12, colors, bitsPerComponent, columns })).toStrictEqual(
        Uint8Array.from(decoded.flat()),
      );
    }
  });

  it('undoes a final PNG row that holds fewer bytes than Columns asks for', () => {
    expect(undoPredictor(Uint8Array.of(2, 1, 2, 3, 4, 1, 5), { predictor: 12, colors: 1, bitsPerComponent: 8, columns: 4 })).toStrictEqual(
      Uint8Array.of(1, 2, 3, 4, 5),
    );
  });

  it('rejects unknown PNG tags and parameters outside Table 8', () => {
    expect(() => undoPredictor(Uint8Array.of(5, 0), { predictor: 12, colors: 1, bitsPerComponent: 8, columns: 1 })).toThrow(ParseError);
    expect(() => undoPredictor(Uint8Array.of(0), { predictor: 3, colors: 1, bitsPerComponent: 8, columns: 1 })).toThrow(UnsupportedFeatureError);
    expect(undoPredictor(Uint8Array.of(1, 5, 5), { predictor: 16, colors: 1, bitsPerComponent: 8, columns: 2 })).toStrictEqual(Uint8Array.of(5, 10));
    expect(() => undoPredictor(Uint8Array.of(0), { predictor: 12, colors: 0, bitsPerComponent: 8, columns: 1 })).toThrow(ParseError);
    expect(() => undoPredictor(Uint8Array.of(0), { predictor: 12, colors: 1, bitsPerComponent: 3, columns: 1 })).toThrow(ParseError);
  });

  // ISO 32000-1:2008, 7.4.4.4, Table 10: 1 is no prediction, 2 is TIFF Predictor 2 and 10 to 15 are the PNG predictors; "a Predictor value greater than or equal to 10 shall indicate that a PNG predictor is in use".
  it.each([0, -1, 9])('refuses predictor %i, which Table 10 does not define', predictor => {
    expect(() => undoPredictor(Uint8Array.of(1, 5, 5), { predictor, colors: 1, bitsPerComponent: 8, columns: 2 })).toThrow(UnsupportedFeatureError);
  });

  it('undoes PNG prediction for predictor 10, the lowest PNG value', () => {
    expect(undoPredictor(Uint8Array.of(1, 5, 5), { predictor: 10, colors: 1, bitsPerComponent: 8, columns: 2 })).toStrictEqual(Uint8Array.of(5, 10));
  });

  it.each([
    ['Columns 0', { colors: 1, columns: 0 }],
    ['fractional Columns', { colors: 1, columns: 1.5 }],
    ['fractional Colors', { colors: 1.5, columns: 1 }],
  ])('refuses %s', (_, { colors, columns }) => {
    // Every byte is a valid PNG tag, so the refusal can only come from the parameters.
    expect(() => undoPredictor(Uint8Array.of(1, 1, 1, 1), { predictor: 12, colors, bitsPerComponent: 8, columns })).toThrow(ParseError);
  });

  it('undoes TIFF predictor 2 for 8- and 16-bit components', () => {
    const eight = Uint8Array.of(10, 20, 5, 5, 250, 10, 1, 1, 1, 1, 1, 1);
    expect(undoPredictor(eight, { predictor: 2, colors: 2, bitsPerComponent: 8, columns: 3 })).toStrictEqual(
      Uint8Array.of(10, 20, 15, 25, 9, 35, 1, 1, 2, 2, 3, 3),
    );
    const sixteen = Uint8Array.of(0x01, 0x00, 0xff, 0x01, 0x00, 0x02);
    expect(undoPredictor(sixteen, { predictor: 2, colors: 1, bitsPerComponent: 16, columns: 3 })).toStrictEqual(
      Uint8Array.of(0x01, 0x00, 0x00, 0x01, 0x00, 0x03),
    );
  });

  it('undoes TIFF predictor 2 for components packed below 8 bits', () => {
    // Four 4-bit samples stored as the differences 1, 1, 1, 13 from their left neighbours.
    expect(undoPredictor(Uint8Array.of(0x11, 0x1d), { predictor: 2, colors: 1, bitsPerComponent: 4, columns: 4 })).toStrictEqual(Uint8Array.of(0x12, 0x30));
    expect(undoPredictor(Uint8Array.of(0b1100_0000), { predictor: 2, colors: 1, bitsPerComponent: 1, columns: 3 })).toStrictEqual(Uint8Array.of(0b1000_0000));
  });

  it('restarts TIFF prediction on each row, keeps the padding bits and undoes a partial last row as far as its whole components go', () => {
    // Three 4-bit samples per row fill a byte and a half, so the low nibble of every second byte is padding. Row 1 holds 3, 5, 9, row 2 holds 1, 15, 0, and the partial row 3 holds 7, 7 + 7 = 14, as MuPDF decodes it.
    const encoded = Uint8Array.of(0x32, 0x4f, 0x1e, 0x1a, 0x77);
    expect(undoPredictor(encoded, { predictor: 2, colors: 1, bitsPerComponent: 4, columns: 3 })).toStrictEqual(Uint8Array.of(0x35, 0x9f, 0x1f, 0x0a, 0x7e));
  });

  it('undoes the whole 16-bit components of a partial last TIFF row and leaves the byte after them alone', () => {
    // Rows of three 16-bit samples: row 1 holds 1, 2, 3, and the partial row 2 holds 5, 5 + 7 = 12 and the first byte of a third sample.
    const encoded = Uint8Array.of(0x00, 0x01, 0x00, 0x01, 0x00, 0x01, 0x00, 0x05, 0x00, 0x07, 0x01);
    expect(undoPredictor(encoded, { predictor: 2, colors: 1, bitsPerComponent: 16, columns: 3 })).toStrictEqual(
      Uint8Array.of(0x00, 0x01, 0x00, 0x02, 0x00, 0x03, 0x00, 0x05, 0x00, 0x0c, 0x01),
    );
  });

  it('undoes TIFF predictor 2 for two 2-bit components per sample', () => {
    // The samples (1, 2), (3, 3) and (0, 1), stored as (1, 2), (2, 1) and (1, 2), with four padding bits.
    expect(undoPredictor(Uint8Array.of(0b0110_1001, 0b0110_0000), { predictor: 2, colors: 2, bitsPerComponent: 2, columns: 3 })).toStrictEqual(
      Uint8Array.of(0b0110_1111, 0b0001_0000),
    );
  });
});

// Bytes from the MINSTD generator, reduced to `range` values; a range of 4 makes ties between the Paeth distances common.
const bytesOf = (length: number, seed: number, range: number): Array<number> => {
  let state = seed;
  return Array.from({ length }, () => {
    state = (state * 48_271) % 2_147_483_647;
    return Math.floor(state / 65_536) % range;
  });
};

describe('the stop checks of the meter', () => {
  // 150,000 bytes of rows: the charge of the whole output runs the checks once, and the output passes a multiple of 65,536 bytes twice while its rows are undone.
  it.each([
    ['one PNG row', 15, 8, 150_000],
    ['PNG rows of 3 bytes', 15, 8, 3],
    ['one TIFF row of 8-bit components', 2, 8, 150_000],
    ['TIFF rows of 3 bytes', 2, 8, 3],
    ['one TIFF row of 16-bit components', 2, 16, 75_000],
    ['one TIFF row of 4-bit components', 2, 4, 300_000],
  ])('run for every 65,536 bytes undone of %s', (_, predictor, bitsPerComponent, columns) => {
    const rowBytes = (columns * bitsPerComponent) / 8;
    const bytes = bytesOf(150_000, 7, 256);
    const rows = Array.from({ length: bytes.length / rowBytes }, (_row, index) => bytes.slice(index * rowBytes, (index + 1) * rowBytes));
    const encoded =
      predictor === 2
        ? tiffEncode(rows, 1, bitsPerComponent, columns)
        : pngEncode(
            rows,
            rows.map((_row, index) => index % 5),
            1,
          );
    let checks = 0;
    const meter = processedBytesBudget(150_000, [], 'maxProcessedBytes', [
      () => {
        checks++;
      },
    ]);
    const undone = undoPredictorMetered(encoded, { predictor, colors: 1, bitsPerComponent, columns }, meter);
    expect(undone).toStrictEqual(Uint8Array.from(bytes));
    expect([checks, meter.used]).toStrictEqual([3, 150_000]);
  });

  it('can stop a predictor before it has undone every row', () => {
    // The unknown tag of the last row is never reached.
    const encoded = new Uint8Array(200_000);
    encoded[199_998] = 9;
    let checks = 0;
    const meter = processedBytesBudget(200_000, [], 'maxProcessedBytes', [
      () => {
        checks++;
        if (checks === 2) {
          throw new ResourceLimitError('stopped', 'stopped');
        }
      },
    ]);
    const undo = () => undoPredictorMetered(encoded, { predictor: 10, colors: 1, bitsPerComponent: 8, columns: 1 }, meter);
    expect(undo).toThrow(expect.objectContaining({ reason: 'stopped' }));
  });
});

describe('undoPngBytes', () => {
  const LAYOUTS: ReadonlyArray<Layout> = ['in place', 'separate', 'above in target'];

  it('undoes each filter type in two calls split at every byte as one call and the byte-at-a-time reference do, for rows shorter than, as long as and longer than a pixel', () => {
    const failures: Array<string> = [];
    for (const tag of [0, 1, 2, 3, 4]) {
      for (const bytesPerPixel of [1, 2, 3, 4, 6, 8]) {
        for (const length of new Set([0, 1, bytesPerPixel - 1, bytesPerPixel, bytesPerPixel + 1, 2 * bytesPerPixel + 3])) {
          for (const range of [4, 256]) {
            const filtered = bytesOf(length, 7 + tag * 31 + bytesPerPixel * 7 + length, range);
            for (const above of [undefined, bytesOf(length + 2, 11 + tag + length, range)]) {
              for (const layout of LAYOUTS) {
                for (let split = 0; split <= length; split++) {
                  const { actual, expected } = undoInPieces({ tag, filtered, above, bytesPerPixel, cuts: [split], layout });
                  if (actual.join() !== expected.join()) {
                    failures.push(
                      `tag ${String(tag)}, ${String(bytesPerPixel)} bytes per pixel, length ${String(length)}, range ${String(range)}, above ${String(above !== undefined)}, ${layout}, split ${String(split)}`,
                    );
                  }
                }
              }
            }
          }
        }
      }
    }
    expect(failures).toStrictEqual([]);
  });
});

describe('properties', () => {
  const image = fc
    .record({
      colors: fc.integer({ min: 1, max: 4 }),
      bitsPerComponent: fc.constantFrom(1, 2, 4, 8, 16),
      columns: fc.integer({ min: 1, max: 8 }),
    })
    .chain(parameters => {
      const rowBytes = Math.ceil((parameters.colors * parameters.bitsPerComponent * parameters.columns) / 8);
      return fc.record({
        parameters: fc.constant(parameters),
        rows: fc.array(fc.array(fc.nat({ max: 255 }), { minLength: rowBytes, maxLength: rowBytes }), { maxLength: 5, size: 'max' }),
        tags: fc.array(fc.integer({ min: 0, max: 4 }), { minLength: 5, maxLength: 5, size: 'max' }),
      });
    });

  it('undoes what a PNG encoder predicted, with any tag on each row', async () => {
    await fc.assert(
      fc.property(image, fc.integer({ min: 10, max: 15 }), ({ parameters, rows: decoded, tags }, predictor) => {
        const bytesPerPixel = Math.max(1, Math.ceil((parameters.colors * parameters.bitsPerComponent) / 8));
        expect(undoPredictor(pngEncode(decoded, tags, bytesPerPixel), { predictor, ...parameters })).toStrictEqual(Uint8Array.from(decoded.flat()));
      }),
    );
  });

  it('undoes a PNG row in any pieces as the byte-at-a-time reference does, in every layout', async () => {
    const pieces = fc
      .record({
        tag: fc.integer({ min: 0, max: 4 }),
        bytesPerPixel: fc.integer({ min: 1, max: 8 }),
        range: fc.constantFrom(4, 256),
        length: fc.integer({ min: 0, max: 40 }),
        hasAbove: fc.boolean(),
        layout: fc.constantFrom<Layout>('in place', 'separate', 'above in target'),
      })
      .chain(({ range, length, hasAbove, ...rest }) =>
        fc.record({
          rest: fc.constant(rest),
          filtered: fc.array(fc.nat({ max: range - 1 }), { minLength: length, maxLength: length }),
          above: hasAbove ? fc.array(fc.nat({ max: range - 1 }), { minLength: length, maxLength: length + 4 }) : fc.constant(undefined),
          // Repeated cuts make empty pieces.
          cuts: fc.array(fc.nat({ max: length }), { maxLength: 6 }),
        }),
      );
    await fc.assert(
      fc.property(pieces, ({ rest, filtered, above, cuts }) => {
        const { actual, expected } = undoInPieces({ ...rest, filtered, above, cuts });
        expect(actual).toStrictEqual(expected);
      }),
    );
  });

  it('undoes what a TIFF Predictor 2 encoder predicted', async () => {
    await fc.assert(
      fc.property(image, ({ parameters, rows: decoded }) => {
        const { colors, bitsPerComponent, columns } = parameters;
        expect(undoPredictor(tiffEncode(decoded, colors, bitsPerComponent, columns), { predictor: 2, ...parameters })).toStrictEqual(
          Uint8Array.from(decoded.flat()),
        );
      }),
    );
  });
});
