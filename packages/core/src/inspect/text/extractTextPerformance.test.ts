import { describe, expect, it } from 'vitest';

import { loadDocument } from '../../document/loadDocument.ts';
import { textPdfBytes } from '../../testing/textPdf.ts';

import { extractText } from './extractText.ts';

// A longer timeout than the default, for 40,000 glyphs in every runtime; the work is bounded by the cover index's own count of comparisons, past which it throws.
const TIMEOUT_MS = 30_000;

// An Identity-H font whose every glyph is 1000 thousandths wide, with descent −120 and ascent 880.
const OBJECTS = [
  { number: 105, body: '<</Type/Font/Subtype/Type0/BaseFont/Test/Encoding/Identity-H/DescendantFonts[106 0 R]>>' },
  {
    number: 106,
    body: '<</Type/Font/Subtype/CIDFontType2/BaseFont/Test/CIDSystemInfo<</Registry(Adobe)/Ordering(Identity)/Supplement 0>>/DW 1000/FontDescriptor 111 0 R>>',
  },
  {
    number: 111,
    body: '<</Type/FontDescriptor/FontName/Test/Flags 4/FontBBox[0 -120 1000 880]/ItalicAngle 0/Ascent 880/Descent -120/CapHeight 700/StemV 80>>',
  },
];

// Shows `count` one-point glyphs in a line from (10, 700), then paints `after`.
const extractLine = (count: number, after: string): ReadonlyArray<boolean> => {
  const content = [`BT /T 1 Tf 10 700 Td <${'0001'.repeat(count)}> Tj ET`, after];
  const bytes = textPdfBytes({ pages: [{ content, resources: '/Font<</T 105 0 R>>' }], objects: OBJECTS });
  return extractText(loadDocument(bytes), 0).glyphs.map(glyph => glyph.covered);
};

describe('text extraction cost', () => {
  it(
    'tests 40,000 glyphs against 40,000 later rectangles within the limit of cover comparisons',
    () => {
      const count = 40_000;
      const unfilled = Array.from({ length: count }, (_, index) => `${String(10 + index)} 699 1 2 re n`).join('\n');
      const filled = Array.from({ length: count }, (_, index) => `${String(10 + index)} 699 1 2 re f`).join('\n');
      const apart = '500 10 1 1 re f\n'.repeat(count);
      const results = [unfilled, `1 g ${filled}`, `1 g ${apart}`].map(after => extractLine(count, after));
      expect(results.map(covered => [covered.length, covered.filter(Boolean).length])).toStrictEqual([
        [count, 0],
        [count, count],
        [count, 0],
      ]);
    },
    TIMEOUT_MS,
  );
});
