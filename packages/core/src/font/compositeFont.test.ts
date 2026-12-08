import fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { inOperationOf } from '../testing/inOperation.ts';

import { cidVertical as readVertical, cidWidths as readWidths } from './compositeFont.ts';
import { objectIn } from './testing/fontDocument.ts';

// The readers, each call made inside an operation, as loading a font makes it.
const cidWidths = inOperationOf(readWidths);
const cidVertical = inOperationOf(readVertical);

// A CIDFont dictionary written as object 10, with its document.
const cidFont = (body: string): Parameters<typeof readWidths> => {
  const { document, object } = objectIn(body);
  if (object.kind !== 'dictionary') {
    throw new Error('object 10 is not a dictionary');
  }
  return [document, object.entries];
};

describe('CIDFont metrics', () => {
  it('reads both W forms, a range of one CID and DW', () => {
    // ISO 32000-1:2008, 9.7.4.3: "c [ w1 w2 … wn ]" and "cfirst clast w"; DW applies to the CIDs W does not list.
    const widths = cidWidths(...cidFont('<</W[120[400 325 500] 7080 8032 1000 9000 9000 900]/DW 600>>'));
    expect([119, 120, 121, 122, 123, 7079, 7080, 8032, 8033, 9000, 9001].map(cid => widths(cid))).toStrictEqual([
      600, 400, 325, 500, 600, 600, 1000, 1000, 600, 900, 600,
    ]);
  });

  it('reads both W2 forms, each metric as w1, then the position vector', () => {
    // 9.7.4.3: W2 gives "the vertical component of the vertical displacement vector w1 … followed by the horizontal and vertical components for the position vector v".
    const vertical = cidVertical(...cidFont('<</W2[1[-1000 250 772 -900 300 800] 10 20 -950 500 880]>>'));
    expect([vertical(1, 600), vertical(2, 600), vertical(3, 600), vertical(15, 600)]).toStrictEqual([
      { w1: -1000, vx: 250, vy: 772 },
      { w1: -900, vx: 300, vy: 800 },
      { w1: -1000, vx: 300, vy: 880 },
      { w1: -950, vx: 500, vy: 880 },
    ]);
  });

  it('drops the rest of a c [ … ] array at a value that is not a number and reads on, but ends the reading at a malformed range', () => {
    // 9.7.4.3 gives the two group forms and says nothing of malformed ones: 600 is dropped rather than given to CID 2 or 3, 700 is read, and nothing after the range 20 21 /y is.
    const widths = cidWidths(...cidFont('<</W[1[500 /x 600] 10[700] 20 21 /y 30[800]]/DW 1>>'));
    expect([1, 2, 3, 10, 20, 30].map(cid => widths(cid))).toStrictEqual([500, 1, 1, 700, 1, 1]);
  });

  it('reads a starting CID given as a real with an integer value, and ends the reading of W at one whose value is negative or fractional', () => {
    // 9.7.4.3: "c shall be an integer"; 7.3.3 makes 2.0 a real object, which is read here by its value.
    const starts = ['2.0', '-1', '2.5'].map(start => cidWidths(...cidFont(`<</W[1[500] ${start}[600] 10[700]]/DW 1>>`)));
    expect(starts.map(widths => [1, 2, 10].map(cid => widths(cid)))).toStrictEqual([
      [500, 600, 700],
      [500, 1, 1],
      [500, 1, 1],
    ]);
  });

  it('reads a range whose ends are reals with integer values, and ends the reading of W at a range whose last CID is fractional or below its first', () => {
    const ranges = ['10.0 12.0', '10 12.5', '12 10'].map(range => cidWidths(...cidFont(`<</W[1[500] ${range} 700 20[800]]/DW 1>>`)));
    expect(ranges.map(widths => [1, 10, 12, 20].map(cid => widths(cid)))).toStrictEqual([
      [500, 700, 700, 800],
      [500, 1, 1, 1],
      [500, 1, 1, 1],
    ]);
  });

  it('drops an incomplete last W2 metric and the rest of an array at a value that is not a number, and reads on', () => {
    const vertical = cidVertical(...cidFont('<</W2[1[-1000 250 772 -900 300] 5[-800 /x 2 -700 3 4] 8[-600 5 6]]>>'));
    expect([1, 2, 5, 6, 8].map(cid => vertical(cid, 600))).toStrictEqual([
      { w1: -1000, vx: 250, vy: 772 },
      { w1: -1000, vx: 300, vy: 880 },
      { w1: -1000, vx: 300, vy: 880 },
      { w1: -1000, vx: 300, vy: 880 },
      { w1: -600, vx: 5, vy: 6 },
    ]);
  });

  it('keeps the W2 groups before a cfirst clast range that ends with fewer than three numbers, and gives that range DW2', () => {
    const vertical = cidVertical(...cidFont('<</W2[1 2 -800 3 4 5 6 -700 7]/DW2[900 -1100]>>'));
    expect([1, 2, 5, 6].map(cid => vertical(cid, 600))).toStrictEqual([
      { w1: -800, vx: 3, vy: 4 },
      { w1: -800, vx: 3, vy: 4 },
      { w1: -1100, vx: 300, vy: 900 },
      { w1: -1100, vx: 300, vy: 900 },
    ]);
  });
});

describe('properties', () => {
  // Disjoint groups of consecutive CIDs, each written in the `c [w1 … wn]` form or the `cfirst clast w` form.
  const group = fc.record({
    gap: fc.integer({ min: 0, max: 5 }),
    widths: fc.array(fc.integer({ min: 0, max: 2000 }), { minLength: 1, maxLength: 6 }),
    range: fc.boolean(),
  });

  it('gives each CID the width its W group gives, and DW to the others', () => {
    fc.assert(
      fc.property(fc.array(group, { maxLength: 30 }), fc.integer({ min: 0, max: 2000 }), (groups, dw) => {
        // 9.7.4.3: "c [ w1 w2 … wn ]" gives CIDs c to c + n − 1 their widths; "cfirst clast w" gives every CID from cfirst to clast the width w.
        const expected = new Map<number, number>();
        const written: Array<string> = [];
        let next = 0;
        for (const { gap, widths, range } of groups) {
          const first = next + gap;
          const [width = 0] = widths;
          const spread = range ? widths.map(() => width) : widths;
          for (const [index, value] of spread.entries()) {
            expected.set(first + index, value);
          }
          written.push(range ? `${String(first)} ${String(first + widths.length - 1)} ${String(width)}` : `${String(first)}[${widths.join(' ')}]`);
          next = first + widths.length;
        }
        const read = cidWidths(...cidFont(`<</W[${written.join(' ')}]/DW ${String(dw)}>>`));
        const cids = Array.from({ length: next + 2 }, (_, cid) => cid);
        expect(cids.map(cid => read(cid))).toStrictEqual(cids.map(cid => expected.get(cid) ?? dw));
      }),
    );
  });
});
