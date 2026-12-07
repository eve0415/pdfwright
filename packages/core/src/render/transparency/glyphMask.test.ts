import type { TestObject } from '../../testing/pdfBuilder.ts';
import type { RenderMemory } from '../renderMemory.ts';
import type { RenderedPage } from '../renderPage.ts';

import { describe, expect, it } from 'vitest';

import { loadDocument } from '../../document/loadDocument.ts';
import { ResourceLimitError } from '../../error/resourceLimitError.ts';
import { streamBody } from '../../testing/pdfBuilder.ts';
import { textPdfBytes } from '../../testing/textPdf.ts';
import { renderPage, renderPageObserved } from '../renderPage.ts';

type Pixel = ReadonlyArray<number>;

interface Outcome {
  readonly reason: string | undefined;
  readonly held: number;
}

const PPI_72 = { kind: 'resolution', pixelsPerInch: 72 } as const;

// Every pixel is drawn in the fill colour 0.2 0.6 0.4, the bytes (51, 153, 102), over white paper, through the luminosity mask 153 everywhere or at the alpha 0.6, also 153.
// ISO 32000-1:2008, 11.3.7.2 and 11.6.4: a coverage c under the mask m composites at s = ⌊(c × m + 127) / 255⌋, and 11.3.6 source-over of colour C at s over an opaque backdrop B gives round((C × s + B × (255 − s)) / 255) in each channel.
// Unmasked at alpha a, the same coverage composites at a × c / 255 rather than at s, which is how the letters of `ALPHA_PIXELS` differ from the masked ones.
const PIXELS = new Map<string, Pixel>([
  ['.', [255, 255, 255, 255]],
  ['B', [0, 0, 255, 255]],
  // Coverage 255 masked once: s = 153, so (51 × 153 + 255 × 102) / 255 = 132.6, 193.8 and 163.2.
  ['F', [133, 194, 163, 255]],
  // Coverage 255 masked twice, F under a second s = 153: (51 × 153 + 133 × 102) / 255 = 83.8, 169.4 and 126.4.
  ['T', [84, 169, 126, 255]],
  // Coverage 128, a half pixel, masked once: s = ⌊(19,584 + 127) / 255⌋ = 77, giving 193.4, 224.2 and 208.8.
  ['h', [193, 224, 209, 255]],
  // Coverage 191, three quarters of a pixel, masked once: s = ⌊(29,223 + 127) / 255⌋ = 115, giving 163, 209 and 186 exactly.
  ['q', [163, 209, 186, 255]],
  // Coverage Union(128, 191) = 128 + ⌊(191 × 127 + 127) / 255⌋ = 223 (11.3.7.3), masked once: s = ⌊(34,119 + 127) / 255⌋ = 134, giving 147.8, 201.4 and 174.6.
  ['u', [148, 201, 175, 255]],
  // u, then coverage 255 of a second object masked again: (51 × 153 + 148 × 102) / 255 = 89.8, 171.6 and 130.8.
  ['v', [90, 172, 131, 255]],
  // q, then coverage 255 of a second object: 96.2, 175.4 and 135.6.
  ['w', [96, 175, 136, 255]],
  // h, then coverage 255 of a second object: 107.8, 181.4 and 144.8.
  ['x', [108, 181, 145, 255]],
]);

// Unmasked at alpha 153, with no union: coverage 255 is F and twice T, as masked; coverage 191 composites at 153 × 191 = 29,223 of 65,025, not at 115 × 255 = 29,325, and 128 at 19,584, not at 19,635.
const ALPHA_PIXELS = new Map<string, Pixel>([
  ...PIXELS,
  // F, then coverage 191: (51 × 29,223 + 133 × 35,802) / 65,025 = 96.1, 176.0 and 135.5.
  ['y', [96, 176, 136, 255]],
  // Coverage 128 alone: 193.6, 224.3 and 209.0.
  ['z', [194, 224, 209, 255]],
  // Coverage 128, then 191: z under 29,223 of 65,025 gives 129.6, 192.4 and 161.4.
  ['Z', [130, 192, 161, 255]],
]);

// The isolated group at alpha 153 over white: its pixel holds the fill colour at the alpha s of one masked paint, and composites at 153 × s of 65,025 (11.4.8 and 11.6.6).
const GROUP_PIXELS = new Map<string, Pixel>([
  ['.', [255, 255, 255, 255]],
  // s = 153: 153 × 153 = 23,409, so (51 × 23,409 + 255 × 41,616) / 65,025 = 181.6, 218.3 and 200.0.
  ['G', [182, 218, 200, 255]],
  // s = 134 from u: 191.0, 222.9 and 206.6.
  ['g', [191, 223, 207, 255]],
  // s = 115 from q: 199.7, 227.4 and 213.7.
  ['j', [200, 227, 214, 255]],
  // s = 77 from h: 218.4, 236.6 and 227.4.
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
// Each procedure begins with d1, so it determines only the glyph's shape and the text's colour paints it (ISO 32000-1:2008, 9.6.5, Table 113).
const FONT: ReadonlyArray<TestObject> = [
  {
    number: 110,
    body: '<</Type/Font/Subtype/Type3/FontBBox[0 0 1000 1000]/FontMatrix[0.001 0 0 0.001 0 0]/CharProcs<</sq 111 0 R/one 112 0 R/ln 113 0 R>>/Encoding<</Type/Encoding/Differences[65/sq/one/ln]>>/FirstChar 65/LastChar 67/Widths[1000 1000 1000]/Resources<<>>>>',
  },
  { number: 111, body: streamBody('', '1000 0 0 0 1000 1000 d1 0 0 550 300 re f 300 125 600 275 re f') },
  { number: 112, body: streamBody('', '1000 0 0 0 1000 1000 d1 0 0 550 300 re f') },
  { number: 113, body: streamBody('', '1000 0 0 0 1000 1000 d1 0 0 550 300 re f 100 w 300 0 m 300 400 l S') },
];

// The luminosity mask's group, object 100, fills grey 0.6 over the whole page: the mask is 153 everywhere (11.5.3: the luminosity of grey g is g).
const MASK_GROUP: TestObject = {
  number: 100,
  body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 16 4]/Group<</S/Transparency/CS/DeviceGray>>', '0.6 g 0 0 16 4 re f'),
};

const STATES = '/ExtGState<</M<</SMask<</S/Luminosity/G 100 0 R>>>>/H<</ca 0.6>>>>';
const RESOURCES = `/Font<</F 110 0 R>>${STATES}`;
const FILL = '0.2 0.6 0.4 rg';

const pageBytes = (content: string, width = 12, objects: ReadonlyArray<TestObject> = []): Uint8Array =>
  textPdfBytes({
    pages: [{ content, resources: `${RESOURCES}/XObject<</G 120 0 R>>`, entries: `/CropBox[0 0 ${String(width)} 4]` }],
    objects: [MASK_GROUP, ...FONT, ...objects],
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

describe('the render memory of a d1 glyph under a soft mask', () => {
  // The page of the first glyph test runs 20 operations: 12 in its content, 5 in the glyph's procedure and 3 in the mask's group. Every limit below 20 ends the call at the operation past it, one of them at the procedure's second re, between the glyph's first and second paint, and none leaves bytes reserved.
  it('gives back every byte after a call that completes and after each call that maxOperations ends', () => {
    const bytes = pageBytes(`q /M gs ${shown('A')} Q 0 0 1 rg 11 0 1 4 re f`);
    expect(Array.from({ length: 20 }, (_, index) => outcome(bytes, index + 1))).toStrictEqual([
      ...Array.from({ length: 19 }, () => ({ reason: 'max-operations', held: 0 })),
      { reason: undefined, held: 0 },
    ]);
  });
});
