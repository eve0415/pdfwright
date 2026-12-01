import type { PdfDirectObject } from '../../object/pdfObject.ts';

import fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { pdfArray, pdfInteger, pdfReal } from '../../object/pdfObject.ts';
import { serializeObject } from '../../serialize/serializeObject.ts';

import { cidWidths } from './cidWidths.ts';

const written = (items: ReadonlyArray<PdfDirectObject>): string => new TextDecoder().decode(serializeObject(pdfArray([...items]), { fractionDigits: 5 }));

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
    it('writes the shortest W array that gives every CID its width, as an exhaustive search over up to 8 CIDs finds', () => {
      fc.assert(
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
});
