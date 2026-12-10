import { describe, expect, it } from 'vitest';

import { createBudget } from '../../document/budget.ts';
import { loadDocument } from '../../document/loadDocument.ts';
import { deflateZlib } from '../../flate/deflate.ts';
import { MAX_FONT_CACHE_BYTES } from '../../font/boundedFonts.ts';
import { latin1Text, streamBody } from '../../testing/pdfBuilder.ts';
import { syntheticTrueType } from '../../testing/syntheticTrueType.ts';
import { textPdfBytes } from '../../testing/textPdf.ts';

import { extractText } from './extractText.ts';

// A TrueType program of `length` bytes whose glyph 1 is a rectangle, padded with a table of zeros no reader looks at.
const programOf = (length: number): Uint8Array => {
  const unpadded = syntheticTrueType({ name: 'Boxes', glyphs: [{ advance: 500 }, { advance: 500, box: [40, 0, 460, 700] }], characters: [[0x41, 1]] });
  // A table adds its data, padded to four bytes, and a 16-byte directory entry.
  const padding = length - unpadded.length - 16;
  return syntheticTrueType({
    name: 'Boxes',
    glyphs: [{ advance: 500 }, { advance: 500, box: [40, 0, 460, 700] }],
    characters: [[0x41, 1]],
    extraTables: [['zzzz', Array.from({ length: padding }, () => 0)]],
  });
};

// A page that shows CID 1 in three CIDFontType2 fonts in turn, ten times, each font embedding its own program, compressed with FlateDecode, the three programs `lengths` bytes long.
const alternatingPrograms = (lengths: readonly [number, number, number]): Uint8Array => {
  const objects = lengths.flatMap((length, index) => {
    const font = 10 + 10 * index;
    return [
      { number: font, body: `<</Type/Font/Subtype/Type0/BaseFont/Boxes/Encoding/Identity-H/DescendantFonts[${String(font + 1)} 0 R]>>` },
      {
        number: font + 1,
        body: `<</Type/Font/Subtype/CIDFontType2/BaseFont/Boxes/CIDSystemInfo<</Registry(Adobe)/Ordering(Identity)/Supplement 0>>/DW 500/FontDescriptor ${String(font + 2)} 0 R>>`,
      },
      { number: font + 2, body: `<</Type/FontDescriptor/FontName/Boxes/Flags 4/Ascent 800/Descent -200/FontFile2 ${String(font + 3)} 0 R>>` },
      { number: font + 3, body: streamBody('/Filter/FlateDecode', latin1Text(deflateZlib(programOf(length)))) },
    ];
  });
  const run = '/F1 10 Tf <0001> Tj /F2 10 Tf <0001> Tj /F3 10 Tf <0001> Tj '.repeat(10);
  return textPdfBytes({ pages: [{ resources: '/Font<</F1 10 0 R/F2 20 0 R/F3 30 0 R>>', content: `BT 10 10 Td ${run}ET` }], objects });
};

// The processed bytes extractText charges for the page, and its glyphs.
const extracted = (lengths: readonly [number, number, number]): [number, ReturnType<typeof extractText>['glyphs']] => {
  const document = loadDocument(alternatingPrograms(lengths));
  const budget = createBudget([document]);
  const page = budget.run(() => extractText(document, 0));
  return [budget.processedBytes.spent, page.glyphs];
};

describe('embedded TrueType programs', () => {
  it('decodes each font program once for the call, whatever the programs together take', () => {
    const third = Math.floor(MAX_FONT_CACHE_BYTES / 3);
    const [under, underGlyphs] = extracted([third, third, third]);
    const [over, overGlyphs] = extracted([third, third, MAX_FONT_CACHE_BYTES - 2 * third + 1]);
    expect([under, over, underGlyphs.length, overGlyphs]).toStrictEqual([16_816_410, 16_816_409, 30, underGlyphs]);
  });
});
