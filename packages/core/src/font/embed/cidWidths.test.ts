import type { PdfDirectObject } from '../../object/pdfObject.ts';

import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { pdfArray, pdfInteger, pdfReal } from '../../object/pdfObject.ts';
import { serializeObject } from '../../serialize/serializeObject.ts';

import { cidVerticalMetrics, cidWidths } from './cidWidths.ts';

const written = (items: ReadonlyArray<PdfDirectObject>, fractionDigits = 5): string =>
  new TextDecoder().decode(serializeObject(pdfArray([...items]), { fractionDigits }));
const one = (value: PdfDirectObject, fractionDigits = 5): string => new TextDecoder().decode(serializeObject(value, { fractionDigits }));

// The widths a W array gives, by CID (ISO 32000-1:2008, 9.7.4.3): `c [w1 w2 …]` gives consecutive CIDs from c, and `cfirst clast w` one width to a range.
const decode = (items: ReadonlyArray<PdfDirectObject>): Map<number, number> => {
  const widths = new Map<number, number>();
  for (let index = 0; index < items.length;) {
    const first = items[index];
    const next = items[index + 1];
    if (first?.kind !== 'integer' || next === undefined) {
      throw new Error('a W entry does not start with a CID');
    }
    if (next.kind === 'array') {
      for (const [offset, width] of next.items.entries()) {
        widths.set(first.value + offset, width.kind === 'real' || width.kind === 'integer' ? Number(width.value) : Number.NaN);
      }
      index += 2;
    } else {
      const width = items[index + 2];
      if (next.kind !== 'integer' || width === undefined || (width.kind !== 'real' && width.kind !== 'integer')) {
        throw new Error('a W range is not cfirst clast w');
      }
      for (let cid = first.value; cid <= next.value; cid++) {
        widths.set(cid, Number(width.value));
      }
      index += 3;
    }
  }
  return widths;
};

// Every way to cut consecutive CIDs into `c [w…]` pieces and `cfirst clast w` pieces of equal widths.
const allSegmentations = (first: number, widths: ReadonlyArray<number>): Array<Array<PdfDirectObject>> => {
  if (widths.length === 0) {
    return [[]];
  }
  const results: Array<Array<PdfDirectObject>> = [];
  for (let length = 1; length <= widths.length; length++) {
    const piece = widths.slice(0, length);
    const rest = allSegmentations(first + length, widths.slice(length));
    const options: Array<Array<PdfDirectObject>> = [[pdfInteger(first), pdfArray(piece.map(width => pdfReal(width)))]];
    if (piece.every(width => width === piece[0])) {
      options.push([pdfInteger(first), pdfInteger(first + length - 1), pdfReal(piece[0] ?? 0)]);
    }
    for (const option of options) {
      for (const tail of rest) {
        results.push([...option, ...tail]);
      }
    }
  }
  return results;
};

describe('cidWidths', () => {
  it('takes the most frequent width, rounded, as DW and lists every CID whose exact width differs from it', () => {
    // 488.28125 is 1000/2048 of 1000 units: three CIDs share it, so DW is 488 and they are listed too, since none is exactly 488.
    const share = (1000 * 1000) / 2048;
    const result = cidWidths([share, 500, share, share, 1000], 5);
    expect(result.defaultWidth).toBe(488);
    // The range of two equal widths writes shorter than repeating 488.28125 in one array.
    expect(written(result.widths)).toBe('[1 [488.28125 500] 3 4 488.28125 5 [1000]]');
  });

  it('leaves out CIDs at DW and starts a new entry after each gap', () => {
    const result = cidWidths([500, 600, 500, 500, 700, 700, 700, 500], 5);
    expect(result.defaultWidth).toBe(500);
    expect(written(result.widths)).toBe('[2 [600] 5 7 700]');
    expect([...decode(result.widths)]).toStrictEqual([
      [2, 600],
      [5, 700],
      [6, 700],
      [7, 700],
    ]);
  });

  it('breaks a tie between equally frequent widths toward the smaller', () => {
    expect(cidWidths([600, 400, 600, 400], 5).defaultWidth).toBe(400);
    expect(cidWidths([400, 600, 400, 600], 5).defaultWidth).toBe(400);
  });

  it('writes DW 1000 and an empty W for no CIDs', () => {
    expect(cidWidths([], 5)).toStrictEqual({ defaultWidth: 1000, widths: [] });
  });

  it('compares widths for a range as they are written at the fraction digits', () => {
    // At two digits, 333.333 and 333.334 are both written 333.33, so one range holds them.
    expect(written(cidWidths([500, 333.333, 333.334, 333.333, 500, 500], 2).widths)).toBe('[2 4 333.333]');
  });

  describe('properties', () => {
    it('writes the shortest W array that gives every CID its width, as an exhaustive search over up to 8 CIDs finds', async () => {
      await fc.assert(
        fc.property(
          fc.array(fc.constantFrom(250, 500, 1000, 333.5, 1024), { minLength: 1, maxLength: 8 }),
          fc.constantFrom(0, 3, 6, 95, 9993),
          (pattern, padding) => {
            // CIDs of width 1 before the pattern move it to CIDs of one to five digits.
            const widths = [...Array.from({ length: padding }, () => 1), ...pattern];
            const result = cidWidths(widths, 5);
            const decoded = decode(result.widths);
            const expected = new Map(widths.flatMap((width, index) => (width === result.defaultWidth ? [] : [[index + 1, width] as const])));
            expect(decoded).toStrictEqual(expected);
            // The runs of listed CIDs are independent, so each one is compared with its own exhaustive search.
            const runs: Array<{ first: number; widths: Array<number> }> = [];
            for (const [cid, width] of expected) {
              const last = runs.at(-1);
              if (last !== undefined && last.first + last.widths.length === cid) {
                last.widths.push(width);
              } else {
                runs.push({ first: cid, widths: [width] });
              }
            }
            const shortest = runs.reduce(
              (total, run) => total + Math.min(...allSegmentations(run.first, run.widths).map(items => written(items).length - 2)),
              0,
            );
            expect(written(result.widths).length).toBe(runs.length === 0 ? 2 : shortest + 2 + runs.length - 1);
          },
        ),
      );
    });
  });

  // Glyph-space metrics: the default (vy 880, advance height 1000), an origin from a VORG record (875), a non-default advance height (2000), and IPAGothic's origin of 1802 of 2048 units.
  const DEFAULT = { w1: -1000, vy: 880 };
  const VORG = { w1: -1000, vy: 875 };
  const TALL = { w1: -2000, vy: 880 };
  const IPA = { w1: -1000, vy: (1802 * 1000) / 2048 };

  describe('cidVerticalMetrics', () => {
    it('takes the most frequent written vy and w1y as DW2 and lists every other CID with vx at half its written width', () => {
      // CID 2 is 608 wide, so a W2 entry that left vx to a 1000-unit default or wrote w0/2 of DW would give 500 instead of 304.
      const result = cidVerticalMetrics([DEFAULT, VORG, DEFAULT, TALL, DEFAULT], [1000, 608, 1000, 500, 1000], 5);
      expect(one(result.defaultVertical)).toBe('[880 -1000]');
      expect(written(result.verticals)).toBe('[2 [-1000 304 875] 4 [-2000 250 880]]');
    });

    it('takes a DW2 other than the table default when most CIDs share another pair', () => {
      // Three CIDs at 875: a DW2 fixed at [880 −1000] would list them and leave the one at 880 out.
      const result = cidVerticalMetrics([VORG, VORG, DEFAULT, VORG], [1000, 1000, 1000, 1000], 5);
      expect(one(result.defaultVertical)).toBe('[875 -1000]');
      expect(written(result.verticals)).toBe('[3 [-1000 500 880]]');
    });

    it('breaks a tie toward the pair of the lowest CID', () => {
      expect(one(cidVerticalMetrics([TALL, DEFAULT, DEFAULT, TALL], [1000, 1000, 1000, 1000], 5).defaultVertical)).toBe('[880 -2000]');
      expect(one(cidVerticalMetrics([DEFAULT, TALL, TALL, DEFAULT], [1000, 1000, 1000, 1000], 5).defaultVertical)).toBe('[880 -1000]');
    });

    it('writes a run of equal triples as a range', () => {
      const result = cidVerticalMetrics([DEFAULT, DEFAULT, TALL, TALL, TALL, DEFAULT, DEFAULT], [1000, 1000, 1000, 1000, 1000, 1000, 1000], 5);
      expect(written(result.verticals)).toBe('[3 5 -2000 500 880]');
    });

    it('writes the table default [880 −1000] and no W2 for no CIDs', () => {
      const result = cidVerticalMetrics([], [], 5);
      expect(one(result.defaultVertical)).toBe('[880 -1000]');
      expect(result.verticals).toStrictEqual([]);
    });

    it('writes w1y and vy at the fraction digits whatever precision the array is serialized at, and vx at one digit more', () => {
      // 879.8828125 at three digits is 879.883; half of 600.001 is 300.0005, which three digits would round.
      const result = cidVerticalMetrics([DEFAULT, IPA, DEFAULT], [1000, 600.001, 1000], 3);
      expect(written(result.verticals, 1)).toBe('[2 [-1000 300.0005 879.883]]');
      expect(written(result.verticals, 6)).toBe('[2 [-1000 300.0005 879.883]]');
      expect(one(cidVerticalMetrics([IPA, IPA, DEFAULT], [1000, 1000, 1000], 3).defaultVertical, 6)).toBe('[879.883 -1000]');
    });

    it('lists a CID whose written vy differs from DW2 even when the two round alike at a lower precision', () => {
      // 880.004 and 880 differ at three digits, so the second CID is listed; at two digits they are written alike.
      const near = { w1: -1000, vy: 880.004 };
      expect(written(cidVerticalMetrics([DEFAULT, near, DEFAULT], [1000, 1000, 1000], 3).verticals)).toBe('[2 [-1000 500 880.004]]');
      expect(cidVerticalMetrics([DEFAULT, near, DEFAULT], [1000, 1000, 1000], 2).verticals).toStrictEqual([]);
    });
  });
});
