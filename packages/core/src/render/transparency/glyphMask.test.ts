import type { TestObject } from '../../testing/pdfBuilder.ts';
import type { RenderMemory } from '../renderMemory.ts';
import type { RenderedPage } from '../renderPage.ts';

import { describe, expect, it } from 'vitest';

import { loadDocument } from '../../document/loadDocument.ts';
import { ResourceLimitError } from '../../error/resourceLimitError.ts';
import { streamBody } from '../../testing/pdfBuilder.ts';
import { textPdfBytes } from '../../testing/textPdf.ts';
import { GLYPH_UNION_DETAIL } from '../page/glyphUnion.ts';
import { renderPage, renderPageObserved } from '../renderPage.ts';

type Pixel = ReadonlyArray<number>;

interface Outcome {
  readonly reason: string | undefined;
  readonly held: number;
}

const PPI_72 = { kind: 'resolution', pixelsPerInch: 72 } as const;

// Every pixel is drawn in the fill colour 0.2 0.6 0.4, the bytes (51, 153, 102), through the luminosity mask 153 everywhere or at the alpha 0.6, also 153, onto the page group, which starts transparent and is composited onto white paper at the end (ISO 32000-1:2008, 11.4.7).
// ISO 32000-1:2008, 11.3.7.2 and 11.6.4: a coverage c under the mask m composites at s = ⌊(c × m + 127) / 255⌋, and 11.3.6 source-over of the one colour C at s, then at s', leaves C at the alpha a = round(s + s' − s × s' / 255); the paper then gives round((C × a + 255 × (255 − a)) / 255) in each channel.
// Unmasked at alpha a, the same coverage composites at a × c / 255 rather than at s, which is how the letters of `ALPHA_PIXELS` differ from the masked ones.
const PIXELS = new Map<string, Pixel>([
  ['.', [255, 255, 255, 255]],
  ['B', [0, 0, 255, 255]],
  // Coverage 255 masked once: s = 153, so (51 × 153 + 255 × 102) / 255 = 132.6, 193.8 and 163.2.
  ['F', [133, 194, 163, 255]],
  // Coverage 255 masked twice: a = round(153 + 153 − 91.8) = 214, so (51 × 214 + 255 × 41) / 255 = 83.8, 169.4 and 126.6.
  ['T', [84, 169, 127, 255]],
  // Coverage 128, a half pixel, masked once: s = ⌊(19,584 + 127) / 255⌋ = 77, giving 193.4, 224.2 and 208.8.
  ['h', [193, 224, 209, 255]],
  // Coverage 191, three quarters of a pixel, masked once: s = ⌊(29,223 + 127) / 255⌋ = 115, giving 163, 209 and 186 exactly.
  ['q', [163, 209, 186, 255]],
  // Coverage Union(128, 191) = 128 + ⌊(191 × 127 + 127) / 255⌋ = 223 (11.3.7.3), masked once: s = ⌊(34,119 + 127) / 255⌋ = 134, giving 147.8, 201.4 and 174.6.
  ['u', [148, 201, 175, 255]],
  // u, then coverage 255 of a second object masked again: a = round(134 + 153 − 80.4) = 207, giving 89.4, 172.2 and 130.8.
  ['v', [89, 172, 131, 255]],
  // q, then coverage 255 of a second object: a = round(115 + 153 − 69) = 199, giving 95.8, 175.4 and 135.6.
  ['w', [96, 175, 136, 255]],
  // h, then coverage 255 of a second object: a = round(77 + 153 − 46.2) = 184, giving 107.8, 181.4 and 144.6.
  ['x', [108, 181, 145, 255]],
  // Coverage 64, a quarter pixel, masked once: s = ⌊(9,792 + 127) / 255⌋ = 38, giving 224.6, 239.8 and 232.2.
  ['c', [225, 240, 232, 255]],
  // Coverage Union(128, 64) = 128 + ⌊(64 × 127 + 127) / 255⌋ = 160, masked once: s = ⌊(24,480 + 127) / 255⌋ = 96, giving 178.2, 216.6 and 197.4.
  ['r', [178, 217, 197, 255]],
]);

// Unmasked at alpha 153, with no union: coverage 255 is F and twice T, as masked; coverage 191 composites at 153 × 191 = 29,223 of 65,025, not at 115 × 255 = 29,325, and 128 at 19,584, not at 19,635.
const ALPHA_PIXELS = new Map<string, Pixel>([
  ...PIXELS,
  // F, then coverage 191: a = round(153 + 114.6 − 68.8) = 199, giving 95.8, 175.4 and 135.6.
  ['y', [96, 175, 136, 255]],
  // Coverage 128 alone: a = round(76.8) = 77, giving 193.4, 224.2 and 208.8.
  ['z', [193, 224, 209, 255]],
  // Coverage 128, then 191: a = 157, giving 129.4, 192.2 and 160.8.
  ['Z', [129, 192, 161, 255]],
]);

// The isolated group at alpha 153: its pixel holds the fill colour at the alpha s of one masked paint, and composites onto the page group at 153 × s of 65,025, leaving the alpha round(153 × s / 255) for the paper (11.4.5, 11.6.6).
const GROUP_PIXELS = new Map<string, Pixel>([
  ['.', [255, 255, 255, 255]],
  // s = 153: the alpha round(91.8) = 92 gives (51 × 92 + 255 × 163) / 255 = 181.4, 218.2 and 199.8.
  ['G', [181, 218, 200, 255]],
  // s = 134 from u: the alpha 80 gives 191, 223 and 207 exactly.
  ['g', [191, 223, 207, 255]],
  // s = 115 from q: the alpha 69 gives 199.8, 227.4 and 213.6.
  ['j', [200, 227, 214, 255]],
  // s = 77 from h: the alpha 46 gives 218.2, 236.6 and 227.4.
  ['k', [218, 237, 227, 255]],
]);

// The page's pixels, one letter for each, rows top to bottom.
const grid = (pixels: ReadonlyMap<string, Pixel>, ...rows: ReadonlyArray<string>): Array<Pixel> =>
  rows.flatMap(row =>
    Array.from(row, letter => {
      const pixel = pixels.get(letter);
      if (pixel === undefined) {
        throw new RangeError(`no pixel for ${letter}`);
      }
      return pixel;
    }),
  );

const pixelsOf = (page: RenderedPage): Array<Pixel> =>
  Array.from({ length: page.width * page.height }, (_, index) => Array.from(page.rgba.subarray(index * 4, index * 4 + 4)));

// A Type 3 font, object 110, with FontMatrix 0.001, so that at 10 points a glyph unit u is u / 100 points: `sq` (code A) fills the rectangles 0 0 550 300 and 300 125 600 275, which shown from (1, 0) cover x 1 to 6.5, y 0 to 3 and x 4 to 10, y 1.25 to 4; `one` (code B) fills the first alone; `ln` (code C) fills the first and strokes the line x 300 from y 0 to 400, 100 units wide, which covers x 3.5 to 4.5, y 0 to 4.
// `kb` (code D) fills the first and then fills and strokes, with B, the rectangle 300 100 200 200 at a width of 100 units, whose fill covers x 4 to 6, y 1 to 3 and whose stroke x 3.5 to 6.5, y 0.5 to 3.5 but its inner square; `nest` (code E) fills the first and shows code A of the d1 font 130, whose `in` fills 0 0 400 400, at 1,000 units from 50 0 in its own glyph space, which covers x 1.5 to 5.5, y 0 to 4; `halves` (code F) fills 0 0 50 400 and 50 0 50 400, which cover the left and the right half of column 1; `far` (code G) fills 0 0 200 200, 59700 300 100 100 and 100 100 200 200, which cover x 1 to 3, y 0 to 2, x 598 to 599, y 3 to 4 and x 2 to 4, y 1 to 3, so that the second widens the union of the first's 4 pixels to the 598 by 4 pixels around both, 2,392, and the third overlaps the first in one pixel.
// Each procedure begins with d1, so it determines only the glyph's shape and the text's colour paints it (ISO 32000-1:2008, 9.6.5, Table 113).
const FONT: ReadonlyArray<TestObject> = [
  {
    number: 110,
    body: '<</Type/Font/Subtype/Type3/FontBBox[0 0 1000 1000]/FontMatrix[0.001 0 0 0.001 0 0]/CharProcs<</sq 111 0 R/one 112 0 R/ln 113 0 R/kb 114 0 R/nest 115 0 R/halves 116 0 R/far 117 0 R>>/Encoding<</Type/Encoding/Differences[65/sq/one/ln/kb/nest/halves/far]>>/FirstChar 65/LastChar 71/Widths[1000 1000 1000 1000 1000 1000 1000]/Resources<</Font<</G 130 0 R>>>>>>',
  },
  { number: 111, body: streamBody('', '1000 0 0 0 1000 1000 d1 0 0 550 300 re f 300 125 600 275 re f') },
  { number: 112, body: streamBody('', '1000 0 0 0 1000 1000 d1 0 0 550 300 re f') },
  { number: 113, body: streamBody('', '1000 0 0 0 1000 1000 d1 0 0 550 300 re f 100 w 300 0 m 300 400 l S') },
  { number: 114, body: streamBody('', '1000 0 0 0 1000 1000 d1 0 0 550 300 re f 100 w 300 100 200 200 re B') },
  { number: 115, body: streamBody('', '1000 0 0 0 1000 1000 d1 0 0 550 300 re f BT /G 1000 Tf 50 0 Td (A) Tj ET') },
  { number: 116, body: streamBody('', '1000 0 0 0 1000 1000 d1 0 0 50 400 re f 50 0 50 400 re f') },
  { number: 117, body: streamBody('', '1000 0 0 0 1000 1000 d1 0 0 200 200 re f 59700 300 100 100 re f 100 100 200 200 re f') },
  {
    number: 130,
    body: '<</Type/Font/Subtype/Type3/FontBBox[0 0 1000 1000]/FontMatrix[0.001 0 0 0.001 0 0]/CharProcs<</in 131 0 R>>/Encoding<</Type/Encoding/Differences[65/in]>>/FirstChar 65/LastChar 65/Widths[1000]/Resources<<>>>>',
  },
  { number: 131, body: streamBody('', '1000 0 0 0 1000 1000 d1 0 0 400 400 re f') },
];

// The luminosity mask's group, object 100, fills grey 0.6 over the whole page: the mask is 153 everywhere (11.5.3: the luminosity of grey g is g).
const MASK_GROUP: TestObject = {
  number: 100,
  body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 16 4]/Group<</S/Transparency/CS/DeviceGray>>', '0.6 g 0 0 16 4 re f'),
};

// The alpha mask's group, object 102, paints nothing inside a BBox of one pixel, so its mask is its transfer function's constant 0.6 everywhere, 153 (11.6.5.2), held in one byte.
const EMPTY_GROUP: TestObject = {
  number: 102,
  body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 1 1]/Group<</S/Transparency>>', ''),
};

// The white mask's group, object 101, fills white over the whole page: the mask is 255 everywhere, so a paint's alpha is its coverage.
const WHITE_GROUP: TestObject = {
  number: 101,
  body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 16 4]/Group<</S/Transparency/CS/DeviceGray>>', '1 g 0 0 16 4 re f'),
};

// M sets the luminosity mask of 153, C the alpha mask of 153, W the white mask, Bad a mask whose S is neither Alpha nor Luminosity, which fails (ISO 32000-1:2008, Table 144), and H the fill alpha 0.6.
const STATES =
  '/ExtGState<</M<</SMask<</S/Luminosity/G 100 0 R>>>>/C<</SMask<</S/Alpha/G 102 0 R/TR<</FunctionType 2/Domain[0 1]/C0[0.6]/C1[0.6]/N 1>>>>>>/W<</SMask<</S/Luminosity/G 101 0 R>>>>/Bad<</SMask<</S/Bogus/G 100 0 R>>>>/H<</ca 0.6>>>>';
const RESOURCES = `/Font<</F 110 0 R>>${STATES}`;
const FILL = '0.2 0.6 0.4 rg';

const pageBytes = (content: string, width = 12, objects: ReadonlyArray<TestObject> = [], height = 4): Uint8Array =>
  textPdfBytes({
    pages: [{ content, resources: `${RESOURCES}/XObject<</G 120 0 R>>`, entries: `/CropBox[0 0 ${String(width)} ${String(height)}]` }],
    objects: [MASK_GROUP, EMPTY_GROUP, WHITE_GROUP, ...FONT, ...objects],
  });

const render = (content: string, width?: number, objects?: ReadonlyArray<TestObject>): RenderedPage =>
  renderPage(loadDocument(pageBytes(content, width, objects)), 0, { size: PPI_72 });

// Shows `text` in the fill colour from (1, 0) at 10 points.
const shown = (text: string, spacing = ''): string => `${FILL} BT /F 10 Tf ${spacing}1 0 Td (${text}) Tj ET`;

describe('a d1 glyph under a soft mask', () => {
  // ISO 32000-1:2008, 11.3.7.2: text is one elementary object, whose shape the d1 procedure determines (Table 113), so the mask multiplies the union of the procedure's paints once, the union being 11.3.7.3's Union(b, s) = b + s − b × s on coverage bytes.
  // Row 1 (y 2 to 3) has both rectangles over columns 4 and 5 and the half-covered column 6 of the first inside the second, row 2 (y 1 to 2) the three-quarter-covered row of the second over those columns, and column 6 of row 2 a half and a three-quarter pixel united to 223.
  // After Q drops the mask, the blue fill over column 11 is drawn unmasked.
  it("masks the union of one glyph's paints once, its overlaps and fractional edges included", () => {
    const page = render(`q /M gs ${shown('A')} Q 0 0 1 rg 11 0 1 4 re f`);
    expect({ pixels: pixelsOf(page), warnings: page.warnings }).toStrictEqual({
      pixels: grid(PIXELS, '....FFFFFF.B', '.FFFFFFFFF.B', '.FFFFFuqqq.B', '.FFFFFh....B'),
      warnings: [],
    });
  });

  // With −5 of character spacing the second showing starts 10 − 5 = 5 points after the first (9.3.2), covering x 6 to 11.5, y 0 to 3 and x 9 to 15, y 1.25 to 4: each showing's own overlap, columns 4 and 5 of the first and 9 of the second in rows 1 and 2, is masked once, and where the showings overlap, columns 6 to 9 of rows 1 to 3 and column 9 of row 0, the second composites over the first.
  it('masks two showings of a glyph as two objects, each once', () => {
    const page = render(`/M gs ${shown('AA', '-5 Tc ')}`, 16);
    expect({ pixels: pixelsOf(page), warnings: page.warnings }).toStrictEqual({
      pixels: grid(PIXELS, '....FFFFFTFFFFF.', '.FFFFFTTTTFFFFF.', '.FFFFFvwwwFuqqq.', '.FFFFFxFFFFh....'),
      warnings: [],
    });
  });

  // ISO 32000-1:2008, 11.3.6: unmasked, each paint is composited on its own at the fill alpha, so the second rectangle at 0.6 darkens the first where they overlap.
  it("composites each of a glyph's paints on its own at alpha 0.6 with no mask", () => {
    const page = render(`/H gs ${shown('A')}`);
    expect({ pixels: pixelsOf(page), warnings: page.warnings }).toStrictEqual({
      pixels: grid(ALPHA_PIXELS, '....FFFFFF..', '.FFFTTxFFF..', '.FFFyyZqqq..', '.FFFFFz.....'),
      warnings: [],
    });
  });

  // ISO 32000-1:2008, 11.6.6: the group's content begins with ca 1 and no mask, sets the mask itself and shows the glyph into the group, and the group is composited onto the page at the page's ca 0.6.
  it('composites the union into the transparency group the glyph is shown in, before the group ends', () => {
    const group: TestObject = {
      number: 120,
      body: streamBody(`/Type/XObject/Subtype/Form/BBox[0 0 12 4]/Group<</S/Transparency/I true>>/Resources<<${RESOURCES}>>`, `/M gs ${shown('A')}`),
    };
    const page = render('/H gs /G Do', 12, [group]);
    expect({ pixels: pixelsOf(page), warnings: page.warnings }).toStrictEqual({
      pixels: grid(GROUP_PIXELS, '....GGGGGG..', '.GGGGGGGGG..', '.GGGGGgjjj..', '.GGGGGk.....'),
      warnings: [],
    });
  });

  // Nothing follows the glyph: the mask is dropped at the end of the page's content, where the glyph is composited.
  it('draws a glyph that is the last paint of the page under the mask', () => {
    const page = render(`/M gs ${shown('B')}`);
    expect({ pixels: pixelsOf(page), warnings: page.warnings }).toStrictEqual({
      pixels: grid(PIXELS, '............', '.FFFFFh.....', '.FFFFFh.....', '.FFFFFh.....'),
      warnings: [],
    });
  });

  // The line, half of columns 3 and 4 in every row, lies inside the rectangle in rows 1 to 3, where the union is 255 and masked once; in row 0 it covers 128 alone. The stroke takes the text's fill colour, not the red stroke colour.
  it("unites a glyph's stroke with its fill, in the fill colour", () => {
    const page = render(`1 0 0 RG /M gs ${shown('C')}`);
    expect({ pixels: pixelsOf(page), warnings: page.warnings }).toStrictEqual({
      pixels: grid(PIXELS, '...hh.......', '.FFFFFh.....', '.FFFFFh.....', '.FFFFFh.....'),
      warnings: [],
    });
  });

  // ISO 32000-1:2008, 11.7.4.4: B fills and strokes one object, whose two parts here take the fill colour and join the union with the rectangle before them, so the three are masked once. Row 0 holds the stroke's top, a quarter of columns 3 and 6 (c) and half of 4 and 5 (h); in rows 1 and 2 the first rectangle's half of column 6 unites with the stroke's, Union(128, 128) = 192, masked to s = ⌊(29,376 + 127) / 255⌋ = 115 (q); in row 3 it unites with the stroke's quarter, 160 (r).
  it('unites both parts of a path filled and stroked in a glyph with the paths before it', () => {
    const page = render(`/M gs ${shown('D')}`);
    expect({ pixels: pixelsOf(page), warnings: page.warnings }).toStrictEqual({
      pixels: grid(PIXELS, '...chhc.....', '.FFFFFq.....', '.FFFFFq.....', '.FFFFFr.....'),
      warnings: [],
    });
  });

  // The glyph that `nest` shows is a paint of the same showing of `nest`, the outermost d1 glyph, so its square, x 1.5 to 5.5, unites with the first rectangle and the mask applies once where they overlap; masked twice, columns 2 to 4 of rows 1 to 3 would be T.
  it('unites what a d1 glyph shown inside a d1 glyph paints with the outer glyph', () => {
    const page = render(`/M gs ${shown('E')}`);
    expect({ pixels: pixelsOf(page), warnings: page.warnings }).toStrictEqual({
      pixels: grid(PIXELS, '.hFFFh......', '.FFFFFh.....', '.FFFFFh.....', '.FFFFFh.....'),
      warnings: [],
    });
  });

  // ISO 32000-1:2008, 11.3.7.3: the halves of column 1 cover 128 each, and Union(128, 128) = 128 + 128 − 128 × 128 / 255 = 191.75, rounded half up to 192; under the white mask the black fill composites at s = 192 over white, 255 − 192 = 63, where rounding down would give 191 and 64.
  it('rounds the union of two coverages half up', () => {
    const page = render('/W gs 0 g BT /F 10 Tf 1 0 Td (F) Tj ET');
    const pixels = new Map<string, Pixel>([
      ['.', [255, 255, 255, 255]],
      ['m', [63, 63, 63, 255]],
    ]);
    expect({ pixels: pixelsOf(page), warnings: page.warnings }).toStrictEqual({
      pixels: grid(pixels, '.m..........', '.m..........', '.m..........', '.m..........'),
      warnings: [],
    });
  });

  // ISO 32000-1:2008, Table 144: S /Bogus is neither Alpha nor Luminosity, so the mask fails and the glyph's paints are drawn unmasked, each on its own at the fill alpha 0.6 as with no mask set, with one warning naming the failure.
  it("draws a glyph's paints each on its own under a soft mask that fails", () => {
    const page = render(`/H gs /Bad gs ${shown('A')}`);
    expect({ pixels: pixelsOf(page), warnings: page.warnings.map(({ kind, reason }) => ({ kind, reason })) }).toStrictEqual({
      pixels: grid(ALPHA_PIXELS, '....FFFFFF..', '.FFFTTxFFF..', '.FFFyyZqqq..', '.FFFFFz.....'),
      warnings: [{ kind: 'transparency-approximated', reason: 'soft-mask-subtype' }],
    });
  });
});

// Renders `bytes` with at most `limit` content operations, the glyph's procedure and the mask's group counted, and reads what stays reserved after the call.
const outcome = (bytes: Uint8Array, limit: number): Outcome => {
  const memories: Array<RenderMemory> = [];
  const held = (): number => memories.reduce((sum, memory) => sum + memory.usedBytes, 0);
  try {
    renderPageObserved(loadDocument(bytes), 0, { size: PPI_72, maxOperations: limit }, memory => {
      memories.push(memory);
    });
    return { reason: undefined, held: held() };
  } catch (error: unknown) {
    if (!(error instanceof ResourceLimitError)) {
      throw error;
    }
    return { reason: error.reason, held: held() };
  }
};

// The rows of the 600-point page that shows `far`, top to bottom: the second rectangle in column 598 of row 0, the third in columns 2 and 3 of rows 1 and 2, and the first in columns 1 and 2 of rows 2 and 3, `overlap` being column 2 of row 2, where the first and the third meet, and `third` whether the third is drawn.
const farRows = (overlap: string, third: boolean): Array<string> => [
  `${'.'.repeat(598)}F.`,
  third ? `..FF${'.'.repeat(596)}` : '.'.repeat(600),
  third ? `.F${overlap}F${'.'.repeat(596)}` : `.FF${'.'.repeat(597)}`,
  `.FF${'.'.repeat(597)}`,
];

describe('the render memory of a d1 glyph under a soft mask', () => {
  // When the second rectangle is drawn the memory holds the alpha mask kept, 1 byte and its record of 1,024, the union of the first, 4 bytes, and the second's coverage, 1 byte, so widening the union to 2,392 bytes needs 3,422 (rendering.md, Limits). At 3,421 the union so far is composited and starts again at the second, which the third then joins, so the first and the third are two objects and their overlap is masked twice (T), which the page is warned of. At 3,422 the union widens, and the third, whose records reserve 1,288 bytes beside the 2,392 the union holds, is skipped until 4,705, as the guide says a path of such a glyph can be.
  it('starts the union again at a path it cannot be widened to, and widens it at one byte more', () => {
    const bytes = pageBytes(`/C gs ${shown('G')}`, 600);
    const drawn = (maxRenderBytes: number) => {
      const page = renderPage(loadDocument(bytes), 0, { size: PPI_72, maxRenderBytes });
      return { pixels: pixelsOf(page), warnings: page.warnings.map(({ kind, reason }) => ({ kind, reason })) };
    };
    expect([drawn(3421), drawn(3422), drawn(4704), drawn(4705)]).toStrictEqual([
      { pixels: grid(PIXELS, ...farRows('T', true)), warnings: [{ kind: 'transparency-approximated', reason: 'max-render-bytes' }] },
      { pixels: grid(PIXELS, ...farRows('F', false)), warnings: [{ kind: 'paint-not-drawn', reason: 'max-render-bytes' }] },
      { pixels: grid(PIXELS, ...farRows('F', false)), warnings: [{ kind: 'paint-not-drawn', reason: 'max-render-bytes' }] },
      { pixels: grid(PIXELS, ...farRows('F', true)), warnings: [] },
    ]);
  });

  // maxHeldBytes counts the page buffer and the rest of what the call holds beside the render memory, 30,693 bytes more here, so the union is refused at 34,114 and widened at 34,115 as at 3,421 and 3,422 above; its refusal is one paint's own, which unites in parts rather than skipping the path.
  it('starts the union again where maxHeldBytes refuses to widen it, as maxRenderBytes does, and widens it at one byte more', () => {
    const bytes = pageBytes(`/C gs ${shown('G')}`, 600);
    const drawn = (maxHeldBytes: number) => {
      const page = renderPage(loadDocument(bytes), 0, { size: PPI_72, maxHeldBytes });
      return { pixels: pixelsOf(page), warnings: page.warnings.map(({ kind, detail, reason }) => ({ kind, union: detail === GLYPH_UNION_DETAIL, reason })) };
    };
    expect([drawn(34_114), drawn(34_115)]).toStrictEqual([
      { pixels: grid(PIXELS, ...farRows('T', true)), warnings: [{ kind: 'transparency-approximated', union: true, reason: 'max-held-bytes' }] },
      { pixels: grid(PIXELS, ...farRows('F', false)), warnings: [{ kind: 'paint-not-drawn', union: false, reason: 'max-held-bytes' }] },
    ]);
  });

  // Two showings of `far`, the second 4 points above the first on a page 8 points high, each find the memory as the one showing above does, so at 3,421 each composites its union in parts and masks its overlap twice (T), and the page is warned once; at 3,422 neither union is refused, and each showing's third rectangle is skipped instead.
  it('warns once for a page whose d1 glyphs are united in parts, at the most maxRenderBytes that refuses a union and not one byte above it', () => {
    const bytes = pageBytes(`/C gs ${FILL} BT /F 10 Tf 1 0 Td (G) Tj 0 4 Td (G) Tj ET`, 600, [], 8);
    const drawn = (maxRenderBytes: number) => renderPage(loadDocument(bytes), 0, { size: PPI_72, maxRenderBytes });
    const parts = drawn(3421);
    expect({ pixels: pixelsOf(parts), warnings: parts.warnings }).toStrictEqual({
      pixels: grid(PIXELS, ...farRows('T', true), ...farRows('T', true)),
      warnings: [{ kind: 'transparency-approximated', detail: GLYPH_UNION_DETAIL, reason: 'max-render-bytes' }],
    });
    const whole = drawn(3422);
    expect({ pixels: pixelsOf(whole), warnings: whole.warnings.map(({ kind, reason }) => ({ kind, reason })) }).toStrictEqual({
      pixels: grid(PIXELS, ...farRows('F', false), ...farRows('F', false)),
      warnings: [
        { kind: 'paint-not-drawn', reason: 'max-render-bytes' },
        { kind: 'paint-not-drawn', reason: 'max-render-bytes' },
      ],
    });
  });

  // The page of the first glyph test runs 20 operations: 12 in its content, 5 in the glyph's procedure and 3 in the mask's group. Every limit below 20 ends the call at the operation past it, one of them at the procedure's second re, between the glyph's first and second paint, and none leaves bytes reserved.
  it('gives back every byte after a call that completes and after each call that maxOperations ends', () => {
    const bytes = pageBytes(`q /M gs ${shown('A')} Q 0 0 1 rg 11 0 1 4 re f`);
    expect(Array.from({ length: 20 }, (_, index) => outcome(bytes, index + 1))).toStrictEqual([
      ...Array.from({ length: 19 }, () => ({ reason: 'max-operations', held: 0 })),
      { reason: undefined, held: 0 },
    ]);
  });
});
