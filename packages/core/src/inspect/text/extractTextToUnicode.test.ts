import type { Budget } from '../../document/budget.ts';

import { describe, expect, it } from 'vitest';

import { createBudget } from '../../document/budget.ts';
import { loadDocument } from '../../document/loadDocument.ts';
import { renderPage } from '../../render/renderPage.ts';
import { streamBody } from '../../testing/pdfBuilder.ts';
import { textPdfBytes } from '../../testing/textPdf.ts';
import { walkPaints } from '../paints/walkPaints.ts';

import { extractText } from './extractText.ts';

// Distinct code units U+4E00 onwards, so that a text cut one unit early or late differs.
const ideographs = (count: number): Array<number> => Array.from({ length: count }, (_, index) => 0x4e_00 + index);

const unitsHex = (units: ReadonlyArray<number>): string => units.map(unit => unit.toString(16).padStart(4, '0')).join('');

// A page showing `codes`, as hexadecimal, in a Type 0 font, object 100, with Identity-H encoding, no program and a ToUnicode CMap whose mappings `mappings` gives, followed by `padding` spaces.
const pageOf = (mappings: string, codes: string, padding = 0): ReturnType<typeof loadDocument> =>
  loadDocument(
    textPdfBytes({
      pages: [{ content: `BT /F 12 Tf 10 10 Td <${codes}> Tj ET`, resources: '/Font<</F 100 0 R>>' }],
      objects: [
        { number: 100, body: '<</Type/Font/Subtype/Type0/BaseFont/Test/Encoding/Identity-H/DescendantFonts[101 0 R]/ToUnicode 102 0 R>>' },
        { number: 101, body: '<</Type/Font/Subtype/CIDFontType2/BaseFont/Test/CIDSystemInfo<</Registry(Adobe)/Ordering(Identity)/Supplement 0>>/DW 500>>' },
        { number: 102, body: streamBody('', `1 begincodespacerange <0000> <ffff> endcodespacerange ${mappings}${' '.repeat(padding)}`) },
      ],
    }),
  );

// The processed bytes `run` charges to a fresh budget on `document`.
const spent = (document: ReturnType<typeof loadDocument>, run: (budget: Budget) => void): number => {
  const budget = createBudget([document]);
  run(budget);
  return budget.processedBytes.spent;
};

describe('ToUnicode text', () => {
  it('gives a glyph that selects the notdef glyph the text its ToUnicode CMap maps its code to', () => {
    const page = extractText(pageOf('2 beginbfchar <0000> <0041> <0005> <0042> endbfchar', '00000005'), 0);
    expect(page.glyphs.map(glyph => [glyph.cid, glyph.text, glyph.reason, glyph.toUnicode])).toStrictEqual([
      [0, 'A', 'notdef', 'A'],
      [5, 'B', undefined, 'B'],
    ]);
  });

  it('gives the text of a destination past 512 code units cut to its first 512, with one warning naming the font', () => {
    const page = extractText(pageOf(`1 beginbfchar <0001> <${unitsHex(ideographs(600))}> endbfchar`, '00010001'), 0);
    expect([page.glyphs.map(glyph => [glyph.text, glyph.toUnicode]), page.warnings.filter(warning => warning.code === 'to-unicode-unreadable')]).toStrictEqual([
      [
        [String.fromCharCode(...ideographs(512)), String.fromCharCode(...ideographs(512))],
        [String.fromCharCode(...ideographs(512)), String.fromCharCode(...ideographs(512))],
      ],
      [{ code: 'to-unicode-unreadable', detail: 'font 100.0: 1 destination is longer than 512 code units and cut to its first 512' }],
    ]);
  });

  it('charges text extraction 2 bytes more for each code unit of each distinct code it reads, and drawing and walking the page nothing for it', () => {
    // Three distinct codes, the first shown twice, through destinations of 400 code units and of 1, the second padded so that both streams have one length.
    const codes = '0000000100020000';
    const long = `1 beginbfrange <0000> <ffff> <${unitsHex(ideographs(400))}> endbfrange`;
    const short = '1 beginbfrange <0000> <ffff> <4e00> endbfrange';
    const pages = [pageOf(long, codes), pageOf(short, codes, long.length - short.length)];
    const charges = pages.map(document => [
      spent(document, budget => {
        budget.run(() => renderPage(document, 0, { size: { kind: 'fit', width: 16, height: 16 } }));
      }),
      spent(document, budget => {
        budget.run(() => walkPaints(document, 0, () => undefined));
      }),
      spent(document, budget => {
        budget.run(() => extractText(document, 0));
      }),
    ]);
    const [longCharges, shortCharges] = charges;
    // Each range passes byte 255, a problem whose detail spells the destination in hexadecimal, which walking and extraction read and charge: 4 digits more for each of the 399 further code units.
    const longerProblem = 4 * 399;
    expect([longCharges?.[0], longCharges?.[1], longCharges?.[2]]).toStrictEqual([
      shortCharges?.[0],
      (shortCharges?.[1] ?? 0) + longerProblem,
      (shortCharges?.[2] ?? 0) + longerProblem + 3 * 2 * 399,
    ]);
  });
});

// A page that selects font A, whose ToUnicode CMap maps A to "fi", then six fonts of 90,000 values in a saved graphics state, which drop A from the font cache, and then shows `count` As in A, the font the restored state holds, or in A selected again.
const droppedTextPage = (count: number, selectAgain: boolean): ReturnType<typeof loadDocument> => {
  const pads = [11, 12, 13, 14, 15, 16];
  return loadDocument(
    textPdfBytes({
      pages: [
        {
          content: `BT /A 10 Tf ET q BT ${pads.map(number => `/P${String(number)} 10 Tf`).join(' ')} ET Q BT ${selectAgain ? '/A 10 Tf ' : ''}10 10 Td (${'A'.repeat(count)}) Tj ET`,
          resources: `/Font<</A 10 0 R${pads.map(number => `/P${String(number)} ${String(number)} 0 R`).join('')}>>`,
        },
      ],
      objects: [
        { number: 10, body: '<</Type/Font/Subtype/Type1/BaseFont/Helvetica/ToUnicode 20 0 R>>' },
        { number: 20, body: streamBody('', '1 begincodespacerange <00> <ff> endcodespacerange 1 beginbfchar <41> <00660069> endbfchar') },
        ...pads.map(number => ({ number, body: `<</Type/Font/Subtype/Type1/BaseFont/Helvetica/Pad[${'0 '.repeat(90_000)}]>>` })),
      ],
    }),
  );
};

// The processed bytes extractText charges for 100 As on that page beyond what it charges for none.
const droppedTextCharge = (selectAgain: boolean): number =>
  [100, 0]
    .map(count => {
      const document = droppedTextPage(count, selectAgain);
      return spent(document, budget => budget.run(() => extractText(document, 0)));
    })
    .reduce((more, fewer) => more - fewer);

describe('ToUnicode text of a font the font cache dropped', () => {
  it("builds and charges the text of each glyph once, where a font selected again builds each code's text once", () => {
    // "fi" is 2 code units: 2 × 2 + 96 bytes a text, for each of the 100 glyphs against once.
    expect(droppedTextCharge(false) - droppedTextCharge(true)).toBe(99 * 100);
  });
});
