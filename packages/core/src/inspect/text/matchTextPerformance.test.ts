import type { PageText } from './extractText.ts';

import { describe, expect, it } from 'vitest';

import { loadDocument } from '../../document/loadDocument.ts';
import { streamBody } from '../../testing/pdfBuilder.ts';
import { textPdfBytes } from '../../testing/textPdf.ts';

import { extractText } from './extractText.ts';
import { matchText } from './matchText.ts';

// A longer timeout than the default, for 200,000 glyphs in every runtime.
const TIMEOUT_MS = 30_000;

// An Identity-H font whose code 1 is 山, every glyph 1000 thousandths wide.
const OBJECTS = [
  { number: 105, body: '<</Type/Font/Subtype/Type0/BaseFont/Test/Encoding/Identity-H/DescendantFonts[106 0 R]/ToUnicode 107 0 R>>' },
  {
    number: 106,
    body: '<</Type/Font/Subtype/CIDFontType2/BaseFont/Test/CIDSystemInfo<</Registry(Adobe)/Ordering(Identity)/Supplement 0>>/DW 1000/FontDescriptor 111 0 R>>',
  },
  { number: 107, body: streamBody('', 'begincmap 1 begincodespacerange <0000> <FFFF> endcodespacerange 1 beginbfchar <0001> <5C71> endbfchar endcmap') },
  {
    number: 111,
    body: '<</Type/FontDescriptor/FontName/Test/Flags 4/FontBBox[0 -120 1000 880]/ItalicAngle 0/Ascent 880/Descent -120/CapHeight 700/StemV 80>>',
  },
];

const pageOf = (content: string): PageText =>
  extractText(loadDocument(textPdfBytes({ pages: [{ content, resources: '/Font<</T 105 0 R>>' }], objects: OBJECTS })), 0);

// `page` with a count of the reads that grouping its glyphs by ActualText span takes: each element of its glyphs, of its spans and of their glyph lists, and each glyph's index and span.
const counted = (page: PageText): { readonly page: PageText; readonly reads: () => number } => {
  let reads = 0;
  const watch = <Value extends object>(value: Value, keys: Iterable<keyof Value>): Value => {
    for (const key of keys) {
      const held = value[key];
      Object.defineProperty(value, key, {
        get: (): Value[keyof Value] => {
          reads++;
          return held;
        },
      });
    }
    return value;
  };
  const list = <Item>(items: ReadonlyArray<Item>): ReadonlyArray<Item> => watch([...items], items.keys());
  return {
    page: {
      ...page,
      glyphs: list(page.glyphs.map(glyph => watch({ ...glyph }, ['index', 'actualText']))),
      actualText: list(page.actualText.map(span => ({ ...span, glyphs: list(span.glyphs) }))),
    },
    reads: () => reads,
  };
};

describe('text matching cost', () => {
  it.each([
    ['one ActualText span over every glyph', (count: number) => `/Span <</ActualText <FEFF0078>>> BDC <${'0001'.repeat(count)}> Tj EMC`],
    ['an ActualText span around each glyph', (count: number) => '/Span <</ActualText <FEFF5C71>>> BDC <0001> Tj EMC '.repeat(count)],
  ])('reads as much more of the page for each further thousand glyphs, with %s', (_, content) => {
    const readsOf = (count: number): number => {
      const { page, reads } = counted(pageOf(`BT /T 0.001 Tf 100 700 Td ${content(count)} ET`));
      // Collapsing duplicates tries every divisor of the glyph count, so it is left out.
      matchText(page, '山'.repeat(count), { select: () => true, duplicates: 'keep' });
      return reads();
    };
    const [one, two, three] = [readsOf(1000), readsOf(2000), readsOf(3000)];
    expect(three - two).toBe(two - one);
  });

  it(
    'compares 200,000 glyphs, alone and in one ActualText span',
    () => {
      const count = 200_000;
      const shown = `<${'0001'.repeat(count)}> Tj`;
      const plain = pageOf(`BT /T 0.001 Tf 100 700 Td ${shown} ET`);
      const spanned = pageOf(`BT /T 0.001 Tf 100 700 Td /Span <</ActualText <FEFF0078>>> BDC ${shown} EMC ET`);
      const intended = '山'.repeat(count);
      const results = [plain, spanned].map(page => matchText(page, intended, { select: () => true }).status);
      expect(results).toStrictEqual(['match', 'unverified']);
    },
    TIMEOUT_MS,
  );
});
