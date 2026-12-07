import type { RenderedPage } from '../renderPage.ts';

import { describe, expect, it } from 'vitest';

import { createBudget } from '../../document/budget.ts';
import { loadDocument } from '../../document/loadDocument.ts';
import { streamBody } from '../../testing/pdfBuilder.ts';
import { syntheticTrueType } from '../../testing/syntheticTrueType.ts';
import { textPdfBytes } from '../../testing/textPdf.ts';
import { renderPage } from '../renderPage.ts';

// The graphics states Z (no ink), F (fill only), S (stroke only) and O (both).
const ALPHAS = '/ExtGState<</Z<</ca 0/CA 0>>/F<</ca 1/CA 0>>/S<</ca 0/CA 1>>/O<</ca 1/CA 1>>>>';

const PPI_72 = { kind: 'resolution', pixelsPerInch: 72 } as const;

const render = (content: string, cropBox: string, maxRenderBytes?: number): RenderedPage =>
  renderPage(
    loadDocument(textPdfBytes({ pages: [{ content, resources: ALPHAS, entries: `/CropBox[${cropBox}]` }] })),
    0,
    maxRenderBytes === undefined ? { size: PPI_72 } : { size: PPI_72, maxRenderBytes },
  );

const pixelAt = (page: RenderedPage, column: number, row: number): Array<number> => [
  ...page.rgba.subarray((row * page.width + column) * 4, (row * page.width + column) * 4 + 4),
];

const paintNotDrawn = (sequence: number, reason: string) => {
  const detail: unknown = expect.stringMatching(new RegExp(`^paint ${String(sequence)} is not drawn: `));
  return { kind: 'paint-not-drawn', detail, reason };
};

describe('the bytes a fill and stroke under a clip hold', () => {
  // Two overlapping squares filled red and stroked blue, 4 wide, as one knockout on a 300 by 300 page, the knockout's own coverage of the union of the two parts held beside theirs while it is cut.
  // The device y of a user y is 300 minus it.
  const content = '1 0 0 rg 0 0 1 RG 4 w 10 10 200 200 re 20 20 200 200 re B';
  const PEAK = 135_692;

  it('draws the whole knockout at the peak of the bytes it holds, as it is drawn with no limit given', () => {
    const page = render(content, '0 0 300 300', PEAK);
    expect(page.warnings).toStrictEqual([]);
    // Inside both squares and clear of every stroke, on the stroke of the second square's left side over the first's fill, and outside both.
    expect([pixelAt(page, 100, 200), pixelAt(page, 20, 200), pixelAt(page, 10, 200), pixelAt(page, 5, 295)]).toStrictEqual([
      [255, 0, 0, 255],
      [0, 0, 255, 255],
      [0, 0, 255, 255],
      [255, 255, 255, 255],
    ]);
    expect(page.rgba).toStrictEqual(render(content, '0 0 300 300').rgba);
  });

  it('skips the whole paint one byte under that peak, leaving the paper and one warning', () => {
    const page = render(content, '0 0 300 300', PEAK - 1);
    expect(page.warnings).toStrictEqual([paintNotDrawn(0, 'max-render-bytes')]);
    expect(page.rgba.every(value => value === 255)).toBe(true);
  });
});

// An embedded TrueType program whose A is a box 300 by 200 units, as a glyph that draws.
const BOXES = syntheticTrueType({
  name: 'Boxes',
  unitsPerEm: 1000,
  glyphs: [{ advance: 500 }, { advance: 200 }, { advance: 300, box: [0, 0, 300, 200] }],
  characters: [
    [0x20, 1],
    [0x41, 2],
  ],
});

const hexOf = (bytes: Uint8Array): string => `${[...bytes].map(byte => byte.toString(16).padStart(2, '0')).join('')}>`;

// The processed bytes one renderPage call charges on a freshly loaded 8 by 6 page whose resources are those graphics states and the embedded font F1.
const charged = (content: string): number => {
  const document = loadDocument(
    textPdfBytes({
      pages: [{ content, resources: `/Font<</F1 100 0 R>>${ALPHAS}`, entries: '/CropBox[0 0 8 6]' }],
      objects: [
        {
          number: 100,
          body:
            '<</Type/Font/Subtype/TrueType/BaseFont/Boxes/Encoding/WinAnsiEncoding/FirstChar 32/LastChar 65/Widths[200 ' +
            '0 '.repeat(32) +
            '300]/FontDescriptor 101 0 R>>',
        },
        { number: 101, body: '<</Type/FontDescriptor/FontName/Boxes/Flags 32/Ascent 800/Descent -200/FontFile2 102 0 R>>' },
        { number: 102, body: streamBody('/Filter/ASCIIHexDecode', hexOf(BOXES)) },
      ],
    }),
  );
  const budget = createBudget([document]);
  budget.run(() => renderPage(document, 0, { size: PPI_72 }));
  return budget.processedBytes.spent;
};

// Showing A four times at 10 points in text render mode `mode`.
const text = (mode: number): string => `BT /F1 10 Tf ${String(mode)} Tr 0 1 Td (AAAA) Tj ET`;

describe('a paint with no alpha', () => {
  const RECTANGLE = '0 0 8 6 re';

  // The charge of a paint that draws nothing is the charge of the path read and not painted, which `n` is.
  it.each([
    { name: 'a fill', content: `/Z gs ${RECTANGLE} f`, other: `/Z gs ${RECTANGLE} n` },
    { name: 'a stroke', content: `/Z gs 2 w ${RECTANGLE} S`, other: `/Z gs 2 w ${RECTANGLE} n` },
    { name: 'a fill and stroke', content: `/Z gs 2 w ${RECTANGLE} B`, other: `/Z gs 2 w ${RECTANGLE} n` },
    // The fill of no alpha is left out and the stroke drawn alone, as `S` draws it.
    { name: 'the fill of a fill and stroke whose stroke has alpha', content: `/S gs 2 w ${RECTANGLE} B`, other: `/S gs 2 w ${RECTANGLE} S` },
  ])('charges $name as a paint that draws nothing of it', ({ content, other }) => {
    expect(charged(content)).toBe(charged(other));
  });

  // Glyphs are painted through the same fill and stroke parts as a path: render mode 1 strokes them and mode 0 fills them, and a glyph that draws nothing still has its outline read and charged.
  it.each([
    { name: 'stroked glyphs at stroke alpha 0', state: 'F', mode: 1 },
    { name: 'stroked glyphs at no alpha', state: 'Z', mode: 1 },
    { name: 'filled glyphs at fill alpha 0 beside a stroke that would draw', state: 'S', mode: 0 },
  ])('charges $name as filled glyphs at no alpha', ({ state, mode }) => {
    expect(charged(`/${state} gs ${text(mode)}`)).toBe(charged(`/Z gs ${text(0)}`));
  });

  // Showing A at 10 points four times: at alpha it paints each glyph, which adds 376 bytes of work to what reading the font and the glyph outlines charges at no alpha.
  it('charges the glyphs of text at alpha 0 only for reading them', () => {
    expect(charged(`/O gs ${text(0)}`) - charged(`/Z gs ${text(0)}`)).toBe(376);
  });
});

// A triangle of 2 sides and its closing line, whose side from (6, 1) to (6, 5) is then walked back and forth, each walk a segment: a path of `count` segments, count at least 2.
const segments = (count: number): string => `1 1 m 6 1 l 6 5 l ${'6 1 l 6 5 l '.repeat((count - 2) >> 1)}${count % 2 === 1 ? '6 1 l ' : ''}`;

const NOT_DRAWN = [paintNotDrawn(0, 'render-path-segments')];

// What the page shows at the pixel in column 5 and row 4, which the triangle (1, 1), (6, 1), (6, 5) covers whole, and its warnings.
const filledPixel = (count: number) => {
  const page = render(`/O gs 1 0 0 rg ${segments(count)} f`, '0 0 8 6');
  return { warnings: page.warnings, pixel: [...page.rgba.subarray((4 * 8 + 5) * 4, (4 * 8 + 5) * 4 + 4)] };
};

describe('a path of too many segments', () => {
  // A path of more than 65,536 segments is refused when it is painted.
  it.each([
    { name: 'filled', paint: 'f' },
    { name: 'stroked', paint: 'S' },
    { name: 'filled and stroked', paint: 'B' },
  ])('is skipped with a warning when $name at alpha', ({ paint }) => {
    const page = render(`/O gs 1 0 0 rg 0 0 1 RG ${segments(65_537)} ${paint}`, '0 0 8 6');
    expect(page.warnings).toStrictEqual(NOT_DRAWN);
  });

  it('is drawn at 65,536 segments, the limit, and not at one more', () => {
    expect([filledPixel(65_536), filledPixel(65_537)]).toStrictEqual([
      { warnings: [], pixel: [255, 0, 0, 255] },
      { warnings: NOT_DRAWN, pixel: [255, 255, 255, 255] },
    ]);
  });

  it.each([
    { name: 'a fill', content: `/Z gs ${segments(65_537)} f` },
    { name: 'a stroke', content: `/Z gs ${segments(65_537)} S` },
    { name: 'a fill and stroke', content: `/Z gs ${segments(65_537)} B` },
  ])('draws nothing and warns of nothing for $name of no alpha', ({ content }) => {
    const page = render(content, '0 0 8 6');
    expect({ warnings: page.warnings, paper: page.rgba.every(value => value === 255) }).toStrictEqual({ warnings: [], paper: true });
  });

  it.each([
    { name: 'its stroke when the fill has no alpha', state: 'S' },
    { name: 'its fill when the stroke has no alpha', state: 'F' },
  ])('is skipped with a warning for $name, since the other part draws', ({ state }) => {
    expect(render(`/${state} gs ${segments(65_537)} B`, '0 0 8 6').warnings).toStrictEqual(NOT_DRAWN);
  });
});

type Side = 'left' | 'right' | 'top' | 'bottom';

// The page is 8 by 6 pixels, so the guard box a stroke must reach is x from -1 to 9 and y from -1 to 7; after the prefix `1 0 0 -1 0 6 cm` user space is device space.
const FLIP = '1 0 0 -1 0 6 cm';

// A segment one pixel across in device space whose control box's nearer edge lies `beyond` pixels outside the guard box's `side`, written in user space under a uniform scale.
const segment = (side: Side, beyond: number, scale: number): string => {
  const [near, far] = [beyond, beyond + 1].map(distance => (side === 'left' || side === 'top' ? -1 - distance : (side === 'right' ? 9 : 7) + distance));
  const [from, to] = [(near ?? 0) / scale, (far ?? 0) / scale];
  return side === 'left' || side === 'right'
    ? `${String(from)} ${String(2 / scale)} m ${String(to)} ${String(4 / scale)} l`
    : `${String(2 / scale)} ${String(from)} m ${String(4 / scale)} ${String(to)} l`;
};

// A stroke is culled, and charges nothing beyond reading it, when its control box widened by its reach lies strictly beyond the guard box; one that only reaches the guard box is built.
const culled = (setup: string, side: Side, beyond: number, scale = 1): boolean => {
  const path = segment(side, beyond, scale);
  return charged(`${FLIP} ${setup} ${path} S`) === charged(`${FLIP} ${setup} ${path} n`);
};

describe('a stroke near the guard box', () => {
  const SIDES = ['left', 'right', 'top', 'bottom'] as const;

  // A pen thinner than a pixel reaches as a pen one pixel across does: 0.5 × 10 = 5 under the default miter join and limit 10, and 0.5 × √2 = 0.7071 under a round join or with projecting square caps and a bevel join.
  describe.each([
    { name: 'a hairline under the default miter limit', setup: '0 w', reach: 5 },
    { name: 'a line 0.001 wide under the default miter limit', setup: '0.001 w', reach: 5 },
    { name: 'a hairline with a round join', setup: '0 w 1 j', reach: 0.7 },
    { name: 'a line 0.001 wide with square caps and a bevel join', setup: '0.001 w 2 J 2 j', reach: 0.7 },
  ])('with $name', ({ setup, reach }) => {
    it.each(SIDES)('is built at the %s when it reaches the guard box, and culled when it falls a hundredth short', side => {
      expect([culled(setup, side, reach), culled(setup, side, reach + 0.01)]).toStrictEqual([false, true]);
    });
  });

  // The reach of a wide line is half its width in device pixels times the miter limit, or √2 when that is smaller, for a miter join, and times √2 for any other join.
  describe.each([
    // 10 wide: 5 × 1.4142 = 7.0711.
    { name: 'a miter join of limit 1', setup: '10 w 1 M', reach: 7.07, scale: 1 },
    { name: 'a miter join of limit 1.2', setup: '10 w 1.2 M', reach: 7.07, scale: 1 },
    { name: 'a round join under the default miter limit', setup: '10 w 1 j', reach: 7.07, scale: 1 },
    { name: 'a bevel join under the default miter limit', setup: '10 w 2 j', reach: 7.07, scale: 1 },
    // 2 wide with the limit 10 is a reach of 1 × 10.
    { name: 'a miter join of limit 10', setup: '2 w 10 M', reach: 10, scale: 1 },
    // 5 wide under a scale of 2 is 10 pixels wide again.
    { name: 'a miter join of limit 1 under a scale of 2', setup: '2 0 0 2 0 0 cm 5 w 1 M', reach: 7.07, scale: 2 },
  ])('with $name', ({ setup, reach, scale }) => {
    it.each(SIDES)('is built at the %s when it reaches the guard box and culled when it falls short', side => {
      expect([culled(setup, side, reach, scale), culled(setup, side, reach + 0.01, scale)]).toStrictEqual([false, true]);
    });
  });
});

// Width 10 and a miter limit of 1: the segment ends at x = -6.5, outside the guard box by 5.5, so the stroke is culled unless its reach is taken as 5 × √2 and not as 5 × the limit; its square cap then inks the first column at rows 1 and 2.
it('draws the pixels a stroke reaches by its widest join, not only by its miter limit', () => {
  const page = render(`${FLIP} 2 J 1 M 10 w 0 0 1 RG -30 -22 m -6.5 2 l S`, '0 0 8 6');
  expect({ warnings: page.warnings, rgba: [...page.rgba] }).toStrictEqual({
    warnings: [],
    rgba: Array.from({ length: 48 }, (_, index) => (index === 8 ? [223, 223, 255, 255] : index === 16 ? [204, 204, 255, 255] : [255, 255, 255, 255])).flat(),
  });
});
