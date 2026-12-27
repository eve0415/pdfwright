import type { TestObject } from '../testing/pdfBuilder.ts';

import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { ResourceLimitError } from '../error/resourceLimitError.ts';
import { pdfName, pdfReference } from '../object/pdfObject.ts';
import { operationBudgets, withBudgets } from '../operation/operation.ts';
import { inOperation, inOperationOf } from '../testing/inOperation.ts';

import { cidMetrics, cidVertical as readVertical, cidWidths as readWidths } from './compositeFont.ts';
import { fontDocument, objectIn } from './testing/fontDocument.ts';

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

describe('CIDs past 65,535', () => {
  it('looks up adjacent large CIDs independently in W and W2 ranges', () => {
    const cid = 9_007_190_664_806_400;
    const next = String(cid + 1);
    const font = cidFont(`<</DW 1000/W[${next} ${next} 700]/DW2[880 -1000]/W2[${next} ${next} -600 300 700]>>`);
    const widths = cidWidths(...font);
    const vertical = cidVertical(...font);
    expect([cid, cid + 1, cid + 2].map(code => [widths(code), vertical(code, widths(code))])).toStrictEqual([
      [1000, { w1: -1000, vx: 500, vy: 880 }],
      [700, { w1: -600, vx: 300, vy: 700 }],
      [1000, { w1: -1000, vx: 500, vy: 880 }],
    ]);
  });

  it('builds a c [ … ] group up to CID 65,535 and none from past it, and reads on with the next group', () => {
    // ISO 32000-1:2008, Annex C, Table C.1: 65,535 is the "Maximum value of a CID".
    const widths = cidWidths(...cidFont('<</W[65534[2 3 4] 65536[7] 10[8]]/DW 1>>'));
    expect([65_534, 65_535, 65_536, 65_537, 10].map(cid => widths(cid))).toStrictEqual([2, 3, 1, 1, 8]);
  });

  it('keeps a range that reaches past 65,535, and the rules that end the reading at a range', () => {
    const reaching = cidWidths(...cidFont('<</W[65530 70000 5]/DW 1>>'));
    // A range beats no single, and a range whose clast is below its cfirst ends the reading, however far past 65,535 its CIDs lie.
    const overridden = cidWidths(...cidFont('<</W[65535[2] 65535 70000 1]/DW 9>>'));
    const ended = cidWidths(...cidFont('<</W[70000 60000 5 0[500]]/DW 9>>'));
    expect([reaching(65_535), reaching(65_536), reaching(70_001), overridden(65_535), overridden(65_536), ended(0)]).toStrictEqual([5, 5, 1, 2, 1, 9]);
  });

  it('builds a W2 c [ … ] group up to CID 65,535 and keeps a W2 range past it', () => {
    const vertical = cidVertical(...cidFont('<</W2[65535[-900 1 2 -800 3 4] 65536[-700 5 6] 10[-600 7 8] 65530 70000 -500 9 10]/DW2[880 -1000]>>'));
    expect([10, 65_535, 65_536, 70_000].map(cid => vertical(cid, 600))).toStrictEqual([
      { w1: -600, vx: 7, vy: 8 },
      { w1: -900, vx: 1, vy: 2 },
      { w1: -500, vx: 9, vy: 10 },
      { w1: -500, vx: 9, vy: 10 },
    ]);
  });
});

const MAX = Number.MAX_SAFE_INTEGER;
const ARRAY_OF_1000 = `[${Array.from({ length: 1000 }, (_, index) => String(100 + index)).join(' ')}]`;
const OTHER_ARRAY_OF_1000 = `[${Array.from({ length: 1000 }, (_, index) => String(5000 + index)).join(' ')}]`;

// A CIDFont dictionary written as object 10, with `parsed` beside it, parsed with it before it is read, and `unparsed`.
const parsedFont = (body: string, parsed: ReadonlyArray<TestObject>, unparsed: ReadonlyArray<TestObject> = []): Parameters<typeof readWidths> => {
  const document = fontDocument([{ number: 10, body }, ...parsed, ...unparsed], { maxObjectValues: 1_000_000 });
  const font = inOperation(() => {
    for (const { number } of parsed) {
      document.objects.deref(pdfReference(number, 0));
    }
    return document.objects.deref(pdfReference(10, 0));
  });
  if (font?.kind !== 'dictionary') {
    throw new Error('object 10 is not a dictionary');
  }
  return [document, font.entries];
};

// The processed bytes reading the font's W and W2 charges, and the width and vertical metrics it reads for `cid`.
const read = ([document, font]: Parameters<typeof readWidths>, cid: number, maxProcessedBytes = MAX): [number, number, unknown] => {
  const budgets = operationBudgets({ maxProcessedBytes, maxImageBytes: MAX });
  const [width, vertical] = withBudgets(budgets, () => [readWidths(document, font)(cid), readVertical(document, font)(cid, 1000)]);
  return [budgets.meter.used, width, vertical];
};

describe('charges', () => {
  it('charges 144 bytes for each W entry built, duplicates included, before it is built, and keeps the last definition of a CID', () => {
    // 299 groups name array 11 and the last names array 12, all from CID 0: 300,000 entries, of which those of array 12 are read.
    const groups = `${'0 11 0 R '.repeat(299)}0 12 0 R`;
    const objects = [
      { number: 11, body: ARRAY_OF_1000 },
      { number: 12, body: OTHER_ARRAY_OF_1000 },
    ];
    const withW = parsedFont(`<</W[${groups}]/DW 1>>`, objects);
    const [bare] = read(parsedFont('<</DW 1>>', objects), 0);
    const charge = bare + 300_000 * 144;
    expect([read(withW, 999), read(withW, 999, charge)]).toStrictEqual([
      [charge, 5999, { w1: -1000, vx: 500, vy: 880 }],
      [charge, 5999, { w1: -1000, vx: 500, vy: 880 }],
    ]);
    expect(() => read(withW, 999, charge - 1)).toThrow(ResourceLimitError);
    expect(() => read(withW, 999, charge - 1)).toThrow(expect.objectContaining({ reason: 'max-processed-bytes' }));
  });

  it('charges 144 bytes for each W range and 192 for each W2 entry', () => {
    const font = parsedFont('<</W[1 9 500 5 20 600 7[700 800]]/W2[1[-900 1 2 -800 3 4] 2 30 -700 5 6]/DW 1>>', []);
    const [bare] = read(parsedFont('<</DW 1>>', []), 0);
    const charge = bare + 4 * 144 + 3 * 192;
    expect([read(font, 7), read(font, 6), read(font, 2)]).toStrictEqual([
      [charge, 700, { w1: -700, vx: 5, vy: 6 }],
      [charge, 600, { w1: -700, vx: 5, vy: 6 }],
      [charge, 500, { w1: -800, vx: 3, vy: 4 }],
    ]);
  });

  it('reads no item of a c [ … ] array past the first that is not a number', () => {
    // Array 11 starts with a name and goes on with references to objects 100 to 199, which reading them would parse and charge.
    const references = Array.from({ length: 100 }, (_, index) => `${String(100 + index)} 0 R`).join(' ');
    const numbers = Array.from({ length: 100 }, (_, index) => ({ number: 100 + index, body: String(index) }));
    const array = { number: 11, body: `[/x ${references}]` };
    const [bare] = read(parsedFont('<</DW 1>>', [array], numbers), 0);
    // Each of the 2,000 groups gives no entry and is charged as one.
    expect(read(parsedFont(`<</W[${'0 11 0 R '.repeat(2000)}]/DW 1>>`, [array], numbers), 0)).toStrictEqual([
      bare + 2000 * 144,
      1,
      { w1: -1000, vx: 500, vy: 880 },
    ]);
  });

  it('reads no item of W past the one that ends its reading', () => {
    // The name ends the reading at a starting CID, a last CID below the first ends it at a range, and references to objects 100 to 199, which reading them would parse and charge, follow each.
    const references = Array.from({ length: 100 }, (_, index) => `${String(100 + index)} 0 R`).join(' ');
    const numbers = Array.from({ length: 100 }, (_, index) => ({ number: 100 + index, body: String(index) }));
    const [bare] = read(parsedFont('<</DW 1>>', [], numbers), 0);
    expect(
      [`[0[7]/x ${references}]`, `[0[7]5 4 ${references}]`].map(array => read(parsedFont(`<</W 11 0 R/DW 1>>`, [{ number: 11, body: array }], numbers), 0)),
    ).toStrictEqual([
      [bare + 144, 7, { w1: -1000, vx: 500, vy: 880 }],
      [bare + 144, 7, { w1: -1000, vx: 500, vy: 880 }],
    ]);
  });

  it('reads no item of a DW2 that does not hold two numbers', () => {
    const references = Array.from({ length: 100 }, (_, index) => `${String(100 + index)} 0 R`).join(' ');
    const numbers = Array.from({ length: 100 }, (_, index) => ({ number: 100 + index, body: String(index) }));
    const [bare] = read(parsedFont('<</DW 1>>', [], numbers), 0);
    expect(read(parsedFont(`<</DW2[${references}]/DW 1>>`, [], numbers), 0)).toStrictEqual([bare, 1, { w1: -1000, vx: 500, vy: 880 }]);
  });

  it('reads no item of a c [ … ] array past the one that gives CID 65,535', () => {
    // The group's array gives CID 65,535 the width 7 and goes on with references to objects 100 to 199, which reading them would parse and charge.
    const references = Array.from({ length: 100 }, (_, index) => `${String(100 + index)} 0 R`).join(' ');
    const numbers = Array.from({ length: 100 }, (_, index) => ({ number: 100 + index, body: String(index) }));
    const [bare] = read(parsedFont('<</DW 1>>', [], numbers), 0);
    expect(read(parsedFont(`<</W[65535[7 ${references}]]/DW 1>>`, [], numbers), 65_535)).toStrictEqual([bare + 144, 7, { w1: -1000, vx: 500, vy: 880 }]);
  });

  it('charges a group before it builds any of its entries', () => {
    // Two groups: three entries from CID 0, then one from CID 10.
    const [document, font] = parsedFont('<</W[0[500 600 700] 10[800]]>>', []);
    const built = (maxProcessedBytes: number): [number, unknown] => {
      let made = 0;
      const budgets = operationBudgets({ maxProcessedBytes, maxImageBytes: MAX });
      const format = {
        size: 1,
        make: ([width = 0]: ReadonlyArray<number>) => {
          made += 1;
          return width;
        },
        entryBytes: 144,
      };
      try {
        withBudgets(budgets, () => cidMetrics(document, font.get(pdfName('W').bytes), format));
        return [made, undefined];
      } catch (error) {
        // A ResourceLimitError gives its reason; anything else is returned as it is, which the assertion below rejects.
        return [made, error instanceof ResourceLimitError ? error.reason : error];
      }
    };
    // One byte short of the first group's charge builds nothing; exactly its charge builds its three entries and none of the second group's.
    expect([built(3 * 144 - 1), built(3 * 144), built(4 * 144)]).toStrictEqual([
      [0, 'max-processed-bytes'],
      [3, 'max-processed-bytes'],
      [4, undefined],
    ]);
  });
});

// Groups that may overlap and repeat CIDs, near CID 0 and near 65,535, each of `size` numbers a metric.
const overlapping = (size: number) =>
  fc.array(
    fc.record({
      start: fc.oneof(fc.integer({ min: 0, max: 40 }), fc.integer({ min: 65_495, max: 65_535 })),
      metrics: fc.array(fc.array(fc.integer({ min: -2000, max: 2000 }), { minLength: size, maxLength: size }), { minLength: 1, maxLength: 5 }),
      span: fc.integer({ min: 0, max: 12 }),
      range: fc.boolean(),
    }),
    { maxLength: 25 },
  );

// An independent reading of valid groups: of the singles for one CID the last wins, a range of one CID being a single; a single beats any range; of the ranges that contain a CID, the one with the highest first CID wins, ties to the last.
const reference = (groups: ReadonlyArray<{ start: number; metrics: ReadonlyArray<ReadonlyArray<number>>; span: number; range: boolean }>) => {
  const singles = new Map<number, ReadonlyArray<number>>();
  const ranges: Array<{ first: number; last: number; metric: ReadonlyArray<number> }> = [];
  const written: Array<string> = [];
  for (const { start, metrics, span, range } of groups) {
    const [metric = []] = metrics;
    const last = Math.min(start + span, 65_535);
    if (range) {
      written.push(`${String(start)} ${String(last)} ${metric.join(' ')}`);
      if (last === start) {
        singles.set(start, metric);
      } else {
        ranges.push({ first: start, last, metric });
      }
    } else {
      const kept = metrics.slice(0, 65_536 - start);
      written.push(`${String(start)}[${kept.flat().join(' ')}]`);
      for (const [index, value] of kept.entries()) {
        singles.set(start + index, value);
      }
    }
  }
  const find = (cid: number): ReadonlyArray<number> | undefined => {
    const single = singles.get(cid);
    if (single !== undefined) {
      return single;
    }
    let found: { first: number; metric: ReadonlyArray<number> } | undefined;
    for (const { first, last, metric } of ranges) {
      if (first <= cid && cid <= last && (found === undefined || first >= found.first)) {
        found = { first, metric };
      }
    }
    return found?.metric;
  };
  return { written: written.join(' '), find };
};

describe('properties', () => {
  // Disjoint groups of consecutive CIDs, each written in the `c [w1 … wn]` form or the `cfirst clast w` form.
  const group = fc.record({
    gap: fc.integer({ min: 0, max: 5 }),
    widths: fc.array(fc.integer({ min: 0, max: 2000 }), { minLength: 1, maxLength: 6 }),
    range: fc.boolean(),
  });

  it('gives each CID the width its W group gives, and DW to the others', async () => {
    await fc.assert(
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

  const CIDS = [...Array.from({ length: 60 }, (_, cid) => cid), ...Array.from({ length: 50 }, (_, index) => 65_486 + index)];

  it('reads the W of valid overlapping and repeated groups as the reference reading does', async () => {
    await fc.assert(
      fc.property(overlapping(1), groups => {
        const { written, find } = reference(groups);
        const read = cidWidths(...cidFont(`<</W[${written}]/DW 3333>>`));
        expect(CIDS.map(cid => read(cid))).toStrictEqual(CIDS.map(cid => find(cid)?.[0] ?? 3333));
      }),
    );
  });

  it('reads the W2 of valid overlapping and repeated groups as the reference reading does', async () => {
    await fc.assert(
      fc.property(overlapping(3), groups => {
        const { written, find } = reference(groups);
        const read = cidVertical(...cidFont(`<</W2[${written}]/DW2[880 -1000]>>`));
        expect(CIDS.map(cid => read(cid, 600))).toStrictEqual(
          CIDS.map(cid => {
            const [w1 = -1000, vx = 300, vy = 880] = find(cid) ?? [];
            return { w1, vx, vy };
          }),
        );
      }),
    );
  });
});
