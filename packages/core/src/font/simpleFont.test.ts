import type { LoadOptions } from '../document/loadDocument.ts';
import type { FontSubtype } from './fontModel.ts';
import type { SimpleFontInput, SimpleWidths } from './simpleFont.ts';

import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { ResourceLimitError } from '../error/resourceLimitError.ts';
import { pdfReference } from '../object/pdfObject.ts';
import { operationBudgets, withBudgets } from '../operation/operation.ts';
import { inOperation } from '../testing/inOperation.ts';

import { readDescriptor } from './fontDescriptor.ts';
import { simpleGlyphNames, simpleWidths } from './simpleFont.ts';
import { fontDocument, objectIn } from './testing/fontDocument.ts';

// The widths of a simple font dictionary written as object 10.
const widthsOf = (body: string, subtype: FontSubtype): SimpleWidths => {
  const { document, object } = objectIn(body);
  if (object.kind !== 'dictionary') {
    throw new Error('object 10 is not a dictionary');
  }
  return inOperation(() => simpleWidths({ source: document, font: object.entries, subtype, descriptor: readDescriptor(document, object.entries) }));
};

// The widths of codes 64 to 69 and the problems of a font of `entries`, whose descriptor gives MissingWidth 7.
const readWith = (entries: string, subtype: FontSubtype = 'Type1') => {
  const read = widthsOf(`<<${entries}/FontDescriptor<</MissingWidth 7>>>>`, subtype);
  return read === undefined ? undefined : { widths: [64, 65, 66, 67, 68, 69].map(code => read.width(code)), problems: read.problems };
};

describe('Widths', () => {
  const widths300 = Array.from({ length: 300 }, (_, index) => String(1000 + index));

  it('takes the width of code 255 from a Widths array longer than the codes it can reach', () => {
    // Table 111, Widths: "The first element in the array shall be the width of the glyph for the character code that equals FirstChar".
    const read = widthsOf(`<</FirstChar 0/LastChar 299/Widths[${widths300.join(' ')}]/FontDescriptor<</MissingWidth 7>>>>`, 'TrueType');
    expect([[0, 1, 254, 255].map(code => read?.width(code)), read?.entries]).toStrictEqual([[1000, 1001, 1254, 1255], 256]);
  });

  it('takes codes 0 to 255 from the entries after those of codes below 0', () => {
    const read = widthsOf(`<</FirstChar -3/Widths[${widths300.join(' ')}]/FontDescriptor<</MissingWidth 7>>>>`, 'Type1');
    expect([[0, 1, 255].map(code => read?.width(code)), read?.entries]).toStrictEqual([[1003, 1004, 1258], 256]);
  });

  it('gives every code MissingWidth when FirstChar is not an integer', () => {
    // Table 111, Widths: the first element is "the width of the glyph for the character code that equals FirstChar", which no code equals.
    const reads = ['-0.5', '0.5'].map(first => widthsOf(`<</FirstChar ${first}/Widths[${widths300.join(' ')}]/FontDescriptor<</MissingWidth 7>>>>`, 'Type1'));
    expect(reads.map(read => [...[0, 1, 255].map(code => read?.width(code)), read?.entries])).toStrictEqual([
      [7, 7, 7, 0],
      [7, 7, 7, 0],
    ]);
  });

  it('gives the codes of the items of Widths that are not numbers MissingWidth, or 0 in a Type 3 font, and the others theirs, counting the damage', () => {
    // Object 99 does not exist, so a reference to it is null (ISO 32000-1:2008, 7.3.10).
    const entries = '/FirstChar 65/Widths[600 null 99 0 R/x 500]';
    const problems = [expect.stringMatching(/\b3 items\b/u)];
    expect(readWith(entries)).toStrictEqual({ widths: [7, 600, 7, 7, 7, 500], problems });
    expect(readWith(entries, 'Type3')).toStrictEqual({ widths: [0, 600, 0, 0, 0, 500], problems });
  });

  it('does not count an item that is not a number for a code past LastChar or past 255', () => {
    expect(readWith('/FirstChar 65/LastChar 66/Widths[600 610/x]')).toStrictEqual({ widths: [7, 600, 610, 7, 7, 7], problems: [] });
    expect(widthsOf(`<</FirstChar 0/Widths[${widths300.slice(0, 256).join(' ')}/x]>>`, 'Type1')?.problems).toStrictEqual([]);
    expect(widthsOf(`<</FirstChar 0/Widths[${widths300.slice(0, 255).join(' ')}/x]>>`, 'Type1')?.problems).toHaveLength(1);
  });

  it.each(['', '/FirstChar/x'])('takes a FirstChar that is absent or not a number as 0, with a problem, given "%s"', firstChar => {
    const read = widthsOf(`<<${firstChar}/Widths[${widths300.join(' ')}]>>`, 'Type1');
    expect([[0, 65, 255].map(code => read?.width(code)), read?.problems]).toStrictEqual([[1000, 1065, 1255], [expect.stringContaining('FirstChar')]]);
  });

  it('gives no widths when no code has a width that is a number', () => {
    expect(readWith('/FirstChar 65/Widths[null/x]')).toBeUndefined();
  });

  it('reads no item of Widths past those the codes can use', () => {
    // Item 256 names object 11, whose read would charge its parse.
    const document = fontDocument([
      { number: 10, body: `<</FirstChar 0/Widths[${'5 '.repeat(256)}11 0 R]>>` },
      { number: 11, body: '6' },
    ]);
    const font = inOperation(() => document.objects.deref(pdfReference(10, 0)));
    if (font?.kind !== 'dictionary') {
      throw new Error('object 10 is not a dictionary');
    }
    const budgets = operationBudgets({ maxProcessedBytes: Number.MAX_SAFE_INTEGER, maxImageBytes: 0 });
    withBudgets(budgets, () => simpleWidths({ source: document, font: font.entries, subtype: 'Type1', descriptor: readDescriptor(document, font.entries) }));
    expect(budgets.meter.used).toBe(0);
  });
});

describe('properties', () => {
  const layout = fc.record({
    first: fc.integer({ min: 0, max: 255 }),
    widths: fc.array(fc.integer({ min: 0, max: 2000 }), { minLength: 1, maxLength: 40 }),
    lastChar: fc.boolean(),
    subtype: fc.constantFrom<FontSubtype>('Type1', 'TrueType', 'Type3'),
  });

  it('takes each code from FirstChar to LastChar from Widths, and the rest from MissingWidth, or 0 in a Type 3 font', async () => {
    await fc.assert(
      fc.property(layout, ({ first, widths, lastChar, subtype }) => {
        // Table 111, Widths: "The first element in the array shall be the width of the glyph for the character code that equals FirstChar"; outside FirstChar to LastChar, MissingWidth; Table 112 gives a Type 3 font 0 there.
        const last = first + widths.length - 1;
        const entries = `/FirstChar ${String(first)}${lastChar ? `/LastChar ${String(last)}` : ''}/Widths[${widths.join(' ')}]/FontDescriptor<</MissingWidth 250>>`;
        const read = widthsOf(`<<${entries}>>`, subtype);
        const outside = subtype === 'Type3' ? 0 : 250;
        const codes = Array.from({ length: 256 }, (_, code) => code);
        expect(codes.map(code => read?.width(code))).toStrictEqual(codes.map(code => (code >= first && code <= last ? widths[code - first] : outside)));
      }),
    );
  });
});

// A symbolic Type 1 font that is not a standard 14 font, so that its glyph names come from its Encoding alone, read in an operation of its own, with the Differences array as object 11.
const symbolicFont = (differences: string, options: LoadOptions = {}): SimpleFontInput => {
  const document = fontDocument(
    [
      { number: 10, body: '<</Type/Font/Subtype/Type1/BaseFont/Test/Encoding<</Differences 11 0 R>>/FontDescriptor<</Flags 4>>>>' },
      { number: 11, body: differences },
    ],
    options,
  );
  const font = inOperation(() => {
    const object = document.objects.deref(pdfReference(10, 0));
    document.objects.deref(pdfReference(11, 0));
    return object;
  });
  if (font?.kind !== 'dictionary') {
    throw new Error('object 10 is not a dictionary');
  }
  return { source: document, font: font.entries, subtype: 'Type1', descriptor: readDescriptor(document, font.entries) };
};

const namesAt = (named: Readonly<Record<number, string>>): Array<string | undefined> => Array.from({ length: 256 }, (_, code) => named[code]);

const MAX = Number.MAX_SAFE_INTEGER;

describe('Differences', () => {
  it('names the codes 0 to 255 from a Differences run, dropping the names before 0 and past 255 without wrapping, and counts every name', () => {
    // ISO 32000-1:2008, 9.6.6.1: "Subsequent names replace consecutive code indices until the next code appears in the array or the array ends."
    const read = inOperation(() => simpleGlyphNames(symbolicFont('[-2/m/n/o 253/x/y/z/w/v 2/q]')));
    expect([read.names, read.differences, read.problems]).toStrictEqual([namesAt({ 0: 'o', 2: 'q', 253: 'x', 254: 'y', 255: 'z' }), 9, []]);
  });

  it('reports the names it keeps for codes 0 to 255 and their characters, a name a later one replaces left out', () => {
    const read = inOperation(() => simpleGlyphNames(symbolicFont('[65/Bee/C 65/Dd 300/Ignored]')));
    expect([read.names, read.kept]).toStrictEqual([namesAt({ 65: 'Dd', 66: 'C' }), { names: 2, characters: 3 }]);
  });

  it('reads a Differences array of 500,000 entries into one problem and the names of codes 0 to 255', () => {
    const malformed = '/a'.repeat(250_000);
    const pastLast = '/c'.repeat(249_997);
    const input = symbolicFont(`[${malformed} 254/b/a${pastLast}]`, { maxObjectValues: 1_000_000 });
    const read = inOperation(() => simpleGlyphNames(input));
    expect([read.names, read.differences, read.problems]).toStrictEqual([namesAt({ 254: 'b', 255: 'a' }), 249_999, [expect.stringMatching(/\b250000\b/u)]]);
  });

  it('charges the operation 1 for each Differences entry and 1 for each byte of its names, and stops at the limit', () => {
    // 5 entries and the names B, C and .notdef: 5 + 1 + 1 + 7.
    const input = symbolicFont('[65/B/C 67/.notdef]');
    const charged = (maxProcessedBytes: number): number => {
      const budgets = operationBudgets({ maxProcessedBytes, maxImageBytes: MAX });
      withBudgets(budgets, () => simpleGlyphNames(input));
      return budgets.meter.used;
    };
    expect(charged(14)).toBe(14);
    expect(() => charged(13)).toThrow(ResourceLimitError);
    expect(() => charged(13)).toThrow(expect.objectContaining({ reason: 'max-processed-bytes' }));
  });
});
