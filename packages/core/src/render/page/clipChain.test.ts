import type { DrawClip } from '../../content/graphicsState.ts';
import type { RawPath } from '../../content/rawPath.ts';
import type { LoadedDocument } from '../../document/loadDocument.ts';
import type { RenderedPage } from '../renderPage.ts';

import { describe, expect, it } from 'vitest';

import { PATH_CLOSE, PATH_LINE, PATH_MOVE } from '../../content/rawPath.ts';
import { createBudget } from '../../document/budget.ts';
import { internalsOf } from '../../document/documentInternals.ts';
import { loadDocument } from '../../document/loadDocument.ts';
import { ResourceLimitError } from '../../error/resourceLimitError.ts';
import { withOperation } from '../../operation/operation.ts';
import { pageTarget } from '../../testing/pageTarget.ts';
import { latin1Text, streamBody } from '../../testing/pdfBuilder.ts';
import { syntheticTrueType } from '../../testing/syntheticTrueType.ts';
import { textPdfBytes } from '../../testing/textPdf.ts';
import { GeometryError } from '../path.ts';
import { RenderCharges } from '../renderCharges.ts';
import { RenderMemory } from '../renderMemory.ts';
import { renderPage } from '../renderPage.ts';

import { ClipChain } from './clipChain.ts';
import { TextDrawer } from './drawText.ts';

const PPI_72 = { kind: 'resolution', pixelsPerInch: 72 } as const;

// An 8 by 6 page at one pixel a point; the page's device matrix is [1 0 0 -1 0 6], so after the prefix `1 0 0 -1 0 6 cm` user space is device space, x right and y down from the top left corner.
const render = (content: string): RenderedPage =>
  renderPage(loadDocument(textPdfBytes({ pages: [{ content: `1 0 0 -1 0 6 cm ${content}`, entries: '/CropBox[0 0 8 6]' }] })), 0, { size: PPI_72 });

type Rgba = readonly [red: number, green: number, blue: number, alpha: number];

// Red at coverage c of 255 over paper composites to (255, 255 − c, 255 − c): compositeBand's weights are 255c × 255 for the ink and 255 × (65,025 − 255c) for the paper.
const red = (coverage: number): Rgba => [255, 255 - coverage, 255 - coverage, 255];

const LEGEND: ReadonlyMap<string, Rgba> = new Map<string, Rgba>([
  ['.', [255, 255, 255, 255]],
  ['R', red(255)],
  // Half a pixel: floor(255 × 0.5 + 0.5) = 128.
  ['p', red(128)],
  // A quarter: floor(255 × 0.25 + 0.5) = 64.
  ['q', red(64)],
  ['B', [0, 0, 255, 255]],
  // A glyph box's grey.
  ['G', [204, 204, 204, 255]],
  // Three quarters: floor(255 × 0.75 + 0.5) = 191.
  ['t', red(191)],
  // Three eighths: floor(255 × 0.375 + 0.5) = 96.
  ['e', red(96)],
  // 0.45 of a pixel: floor(255 × 0.45 + 0.5) = 115.
  ['f', red(115)],
  // 0.35 of a pixel: floor(255 × 0.35 + 0.5) = 89.
  ['g', red(89)],
  // 0.6 of a pixel times half of it: floor(153 × 0.5 + 0.5) = 77.
  ['h', red(77)],
  // 0.4375 of a pixel: floor(255 × 0.4375 + 0.5) = 112.
  ['r', red(112)],
]);

// The whole page as rows of symbols, each pixel written as the symbol of its colour or as its four bytes.
const rowsOf = (page: RenderedPage): Array<string> => {
  const rows: Array<string> = [];
  for (let y = 0; y < page.height; y++) {
    let row = '';
    for (let x = 0; x < page.width; x++) {
      const at = (y * page.width + x) * 4;
      const pixel = [...page.rgba.subarray(at, at + 4)];
      const symbol = [...LEGEND].find(([, colour]) => colour.every((value, index) => value === pixel[index]))?.[0];
      row += symbol ?? `[${pixel.join(',')}]`;
    }
    rows.push(row);
  }
  return rows;
};

// What a page drew, its warnings and rows, to compare with `clean`.
const drawn = (page: RenderedPage) => ({ warnings: page.warnings, rows: rowsOf(page) });

const clean = (rows: ReadonlyArray<string>) => ({ warnings: [], rows });

// The warning of a paint a limit skipped: its kind and the limit that is its reason, and its detail, which names the paint by the sequence of its draw event.
const notDrawn = (paint: number) => {
  const detail: unknown = expect.stringMatching(new RegExp(`^paint ${String(paint)} is not drawn`));
  return { kind: 'paint-not-drawn', detail, reason: 'max-render-bytes' };
};

const FILL_PAGE = '1 0 0 rg 0 0 8 6 re f';
// A diamond of radius 3 about (4, 3), whose edges run along the pixels' diagonals.
const DIAMOND = '4 0 m 7 3 l 4 6 l 1 3 l h';

describe('rectangle clips', () => {
  // ISO 32000-1:2008, 8.5.4: W n intersects the clip with the path's inside, so a fill of the whole page draws only inside the rectangle x 2 to 6, y 1 to 4.
  it('clips to a rectangle on whole pixels', () => {
    const expected = ['........', '..RRRR..', '..RRRR..', '..RRRR..', '........', '........'];
    expect(drawn(render(`2 1 4 3 re W n ${FILL_PAGE}`))).toStrictEqual(clean(expected));
  });

  // The rectangle x 1.5 to 5.5, y 1 to 4.5 covers half of each pixel along its left, right and bottom edges and a quarter of the two bottom corners.
  it('clips to a rectangle on half pixels', () => {
    const expected = ['........', '.pRRRp..', '.pRRRp..', '.pRRRp..', '.qpppq..', '........'];
    expect(drawn(render(`1.5 1 4 3.5 re W n ${FILL_PAGE}`))).toStrictEqual(clean(expected));
  });

  // x 1 to 7, y 1 to 5 intersected with x 3 to 7, y 0 to 6 is x 3 to 7, y 1 to 5.
  it('intersects a nested rectangle clip with its parent', () => {
    const expected = ['........', '...RRRR.', '...RRRR.', '...RRRR.', '...RRRR.', '........'];
    expect(drawn(render(`1 1 6 4 re W n 3 0 4 6 re W n ${FILL_PAGE}`))).toStrictEqual(clean(expected));
  });

  // ISO 32000-1:2008, 8.5.4: a rectangle off the page leaves a clip of no pixel, so the fill draws nothing, and so does a fill under a path clip inside it. The rectangle lies 1e15 or 1e16 points to the right of the page; past 2^53 its pixel box is not a safe integer.
  it.each([
    ['1e15 points to the right', '1000000000000000. 1 4 3 re W n'],
    ['1e16 points to the right', '10000000000000000. 1 4 3 re W n'],
    ['1e16 points to the right, with a path clip inside it', `10000000000000000. 1 4 3 re W n ${DIAMOND} W n`],
  ])('clips a fill to nothing under a rectangle %s', (_name, clip) => {
    expect(drawn(render(`${clip} ${FILL_PAGE}`))).toStrictEqual(clean(['........', '........', '........', '........', '........', '........']));
  });

  // ISO 32000-1:2008, 8.5.4: Q restores the clip q saved, so the blue fill after it draws below the rectangle.
  it('restores the clip at Q', () => {
    const expected = ['........', '..RRRR..', '..RRRR..', '..RRRR..', '........', 'BBBBBBBB'];
    expect(drawn(render(`q 2 1 4 3 re W n ${FILL_PAGE} Q 0 0 1 rg 0 5 8 1 re f`))).toStrictEqual(clean(expected));
  });
});

describe('path clips', () => {
  // The pixels the diamond's edges cross are cut in half along their diagonals.
  it('clips to a diamond', () => {
    const expected = ['...pp...', '..pRRp..', '.pRRRRp.', '.pRRRRp.', '..pRRp..', '...pp...'];
    expect(drawn(render(`${DIAMOND} W n ${FILL_PAGE}`))).toStrictEqual(clean(expected));
  });

  // Two rectangles traced the same way, x 1 to 7 and x 2 to 6, y 1 to 5: W clips to the outer one, whose inner part winds twice, and W* to the ring between them (ISO 32000-1:2008, 8.5.4 and 8.5.3.3).
  it('clips by the nonzero rule with W', () => {
    const expected = ['.RRRRRR.', '.RRRRRR.', '.RRRRRR.', '.RRRRRR.', '.RRRRRR.', '.RRRRRR.'];
    expect(drawn(render(`1 0 6 6 re 2 1 4 4 re W n ${FILL_PAGE}`))).toStrictEqual(clean(expected));
  });

  it('clips by the even-odd rule with W*', () => {
    const expected = ['.RRRRRR.', '.R....R.', '.R....R.', '.R....R.', '.R....R.', '.RRRRRR.'];
    expect(drawn(render(`1 0 6 6 re 2 1 4 4 re W* n ${FILL_PAGE}`))).toStrictEqual(clean(expected));
  });

  // The diamond's mask multiplied by itself: each pixel its edges cut in half keeps 128 × 128 / 255 = 64.25, a quarter.
  it('multiplies the mask of a path clip by the mask of the path clip around it', () => {
    const expected = ['...qq...', '..qRRq..', '.qRRRRq.', '.qRRRRq.', '..qRRq..', '...qq...'];
    expect(drawn(render(`${DIAMOND} W n ${DIAMOND} W n ${FILL_PAGE}`))).toStrictEqual(clean(expected));
  });

  // The rectangle x 0 to 4 keeps the diamond's left half.
  it('intersects a path clip with the rectangle clip around it', () => {
    const expected = ['...p....', '..pR....', '.pRR....', '.pRR....', '..pR....', '...p....'];
    expect(drawn(render(`0 0 4 6 re W n ${DIAMOND} W n ${FILL_PAGE}`))).toStrictEqual(clean(expected));
  });
});

// Helvetica with Widths and a descriptor but no program draws each glyph, whose name says nothing of its shape, as a grey box from the descent to the ascent and as wide as its width: at 5 points with 1 of character spacing from (1, 2), A spans x 1 to 4 and B x 5 to 7, y 1 to 6.
// Without the device prefix y' = 7 − y, so both boxes cover rows 1 to 5.
const text = (content: string): RenderedPage =>
  renderPage(
    loadDocument(
      textPdfBytes({
        pages: [{ content, resources: '/Font<</F1 100 0 R>>', entries: '/CropBox[0 0 8 7]' }],
        objects: [
          {
            number: 100,
            body: '<</Type/Font/Subtype/Type1/BaseFont/Helvetica/Encoding<</Differences[65/box1/box2]>>/FirstChar 65/LastChar 66/Widths[600 400]/FontDescriptor 101 0 R>>',
          },
          {
            number: 101,
            body: '<</Type/FontDescriptor/FontName/Helvetica/Flags 32/FontBBox[0 -200 1000 800]/ItalicAngle 0/Ascent 800/Descent -200/StemV 80>>',
          },
        ],
      }),
    ),
    0,
    { size: PPI_72 },
  );

// A page of `content` with `cropBox`, drawn at `pixelsPerInch`.
const page = (content: string, cropBox: string, pixelsPerInch: number): RenderedPage =>
  renderPage(loadDocument(textPdfBytes({ pages: [{ content, entries: `/CropBox[${cropBox}]` }] })), 0, { size: { kind: 'resolution', pixelsPerInch } });

// The 4 by 3 point page of `content` at 90 pixels per inch.
const quarter = (content: string): RenderedPage => page(content, '0 0 4 3', 90);

// `count` copies of the triangle (0.5, 0), (3, 0.5), (0.5, 1) filled under the clip x 0 to 1.5 on a 2 by 1 page.
const triangles = (count: number): RenderedPage =>
  page(`0 0 1.5 1 re W n 1 0 0 rg ${Array.from({ length: count }, () => '0.5 0 m 3 0.5 l 0.5 1 l h').join(' ')} f`, '0 0 2 1', 72);

// The processed bytes renderPage charges for `triangles(count)`.
const trianglesCharge = (count: number): number => {
  const document = loadDocument(
    textPdfBytes({
      pages: [
        { content: `0 0 1.5 1 re W n 1 0 0 rg ${Array.from({ length: count }, () => '0.5 0 m 3 0.5 l 0.5 1 l h').join(' ')} f`, entries: '/CropBox[0 0 2 1]' },
      ],
    }),
  );
  const budget = createBudget([document]);
  budget.run(() => renderPage(document, 0, { size: PPI_72 }));
  return budget.processedBytes.spent;
};

describe('fractional rectangle clip edges', () => {
  // At 90 pixels per inch the 4 by 3 point page is 5 by 3.75 pixels, so its last row lies three quarters on the page: a fill of the whole page covers it by three quarters, as the page's own clip does, and not by three quarters of three quarters, whether the fill is scanned in accumulate mode or, traced twice, in overlapping mode. A stroke 1.5 wide along y = 1 covers device rows 1.5625 to 3.4375, 0.4375 of the last row, which lies within the page and is not multiplied by it.
  it('covers a pixel on a fractional side of the page by the area of the paint on the page', () => {
    expect([
      drawn(quarter('1 0 0 rg 0 0 4 3 re f')),
      drawn(quarter('1 0 0 rg 0 0 4 3 re 0 0 4 3 re f')),
      drawn(quarter('1 0 0 RG 1.5 w 0 1 m 4 1 l S')),
    ]).toStrictEqual([clean(['RRRRR', 'RRRRR', 'RRRRR', 'ttttt']), clean(['RRRRR', 'RRRRR', 'RRRRR', 'ttttt']), clean(['.....', 'rrrrr', 'RRRRR', 'rrrrr'])]);
  });

  // The clip keeps the left half of the one pixel and the fill covers the right half: they share no area, so nothing is drawn.
  it('draws nothing for a fill beside a clip that shares its pixel', () => {
    expect(drawn(page('0 0 0.5 1 re W n 1 0 0 rg 0.5 0 0.5 1 re f', '0 0 1 1', 72))).toStrictEqual(clean(['.']));
  });

  // The triangle (0.5, 0), (3, 0.5), (0.5, 1), 3 flattened segments, clipped to x 0 to 1.5 holds 5: (1.5, 0.2), (1.5, 0.5), (1.5, 0.8), (0.5, 1) and the closing line. It covers 0.45 of pixel 0 and 0.35 of pixel 1 left of 1.5; 13,107 copies clip to 65,535 segments and are drawn exactly, while 13,108 would clip to 65,540, past the 65,536 a path holds, and are scanned unclipped, pixel 1's 0.6 then multiplied by the clip's half of it.
  it('clips a fill of up to 65,536 clipped segments to the rectangle and multiplies a larger one by its area', () => {
    expect([drawn(triangles(13_107)), drawn(triangles(13_108))]).toStrictEqual([clean(['fg']), clean(['fh'])]);
  });

  // Each copy adds the same reading, flattening and scanning work, and the 5 segments clipping emits for it at 16 bytes each, 80; when clipping gives up at the 13,108th copy, the 65,540 segments it emitted are charged as the 65,535 of 13,107 copies were, plus that copy's 5, so the step past the limit costs what a step below it does, and the next copy, which clipping never reaches, costs 80 less.
  it('charges the segments clipping to the rectangle emitted when it gives up past 65,536 of them', () => {
    const [below, at, past, beyond] = [13_106, 13_107, 13_108, 13_109].map(count => trianglesCharge(count));
    const step = (at ?? 0) - (below ?? 0);
    expect([(past ?? 0) - (at ?? 0), (beyond ?? 0) - (past ?? 0)]).toStrictEqual([step, step - 80]);
  });

  // The triangle (1, 0), (2, 1), (1, 1), whose slanted side is a curve with its control points on the chord, lies half in pixel 1; the clip to x 0 to 1.5 keeps the part of it left of 1.5, 0.5 − 0.125 = 0.375 of the pixel.
  it('covers a pixel where a curved fill crosses a fractional clip side by the area they share', () => {
    expect(drawn(page('1 0 0 -1 0 1 cm 0 0 1.5 1 re W n 1 0 0 rg 1 0 m 1.25 0.25 1.75 0.75 2 1 c 1 1 l f', '0 0 3 1', 72))).toStrictEqual(clean(['.e.']));
  });
});

describe('text clips', () => {
  const detail: unknown = expect.stringContaining('Helvetica');
  const FONT_WARNING = [{ kind: 'font-not-drawn', detail }];

  // ISO 32000-1:2008, 9.3.6, Table 106: render mode 7 adds the glyphs to the clip at ET and paints nothing, so the fill after ET draws only inside the boxes.
  it('clips a fill after ET to the glyph boxes in render mode 7', () => {
    const page = text('BT /F1 5 Tf 1 Tc 7 Tr 1 2 Td (AB) Tj ET 1 0 0 rg 0 0 8 7 re f');
    expect(page.warnings).toStrictEqual(FONT_WARNING);
    expect(rowsOf(page)).toStrictEqual(['........', '.RRR.RR.', '.RRR.RR.', '.RRR.RR.', '.RRR.RR.', '.RRR.RR.', '........']);
  });

  // Render mode 4 also fills the glyphs, so the boxes are grey outside the red band y 3 to 5, rows 2 and 3.
  it('fills the glyph boxes and clips to them in render mode 4', () => {
    const page = text('BT /F1 5 Tf 1 Tc 4 Tr 1 2 Td (AB) Tj ET 1 0 0 rg 0 3 8 2 re f');
    expect(page.warnings).toStrictEqual(FONT_WARNING);
    expect(rowsOf(page)).toStrictEqual(['........', '.GGG.GG.', '.RRR.RR.', '.RRR.RR.', '.GGG.GG.', '.GGG.GG.', '........']);
  });

  // ISO 32000-1:2008, 9.3.6: the clip is the glyph outlines, and none of these reaches the page, so the fill after ET draws nothing. The boxes lie 1e15 or 1e16 points off the page, on either side, or under a CTM that scales them by about 1e17; their pixel box beyond 2^53 is not a safe integer.
  it.each([
    ['1e15 points to the right', '', '1000000000000000. 0 Td'],
    ['1e16 points to the right', '', '10000000000000000. 0 Td'],
    ['1e16 points to the left', '', '-10000000000000000. 0 Td'],
    ['under a CTM that scales them by about 1e17', '2147483648.5 100000000000000000. 100000000000000000. 2147483648.5 0 0 cm', '1 9 Td'],
  ])('clips a fill after ET to nothing when the glyph boxes lie %s', (_name, cm, position) => {
    const page = text(`q ${cm} BT /F1 5 Tf 7 Tr ${position} (AB) Tj ET 1 0 0 rg 0 0 8 7 re f Q`);
    expect(page.warnings).toStrictEqual(FONT_WARNING);
    expect(rowsOf(page)).toStrictEqual(['........', '........', '........', '........', '........', '........', '........']);
  });
});

// An embedded TrueType program whose space is a glyph with no outline and 200 units wide, whose A is a box 300 by 200 units, and whose B is one contour of three points on a line, an outline that encloses no area.
const OUTLINES = syntheticTrueType({
  name: 'Outlines',
  unitsPerEm: 1000,
  glyphs: [
    { advance: 500 },
    { advance: 200 },
    { advance: 300, box: [0, 0, 300, 200] },
    {
      advance: 300,
      box: [0, 100, 300, 100],
      contours: [
        [
          [0, 100, true],
          [300, 100, true],
          [150, 100, true],
        ],
      ],
    },
  ],
  characters: [
    [0x20, 1],
    [0x41, 2],
    [0x42, 3],
  ],
});
const hexOf = (bytes: Uint8Array): string => `${[...bytes].map(byte => byte.toString(16).padStart(2, '0')).join('')}>`;

// `content` on an 8 by 6 page at one pixel a point, y up, with that program as F1: at 10 points from (0, 1) a space advances 2, so an A after it covers x 2 to 5, y 1 to 3, which are columns 2 to 4 and rows 3 and 4.
const embeddedDocument = (content: string): LoadedDocument =>
  loadDocument(
    textPdfBytes({
      pages: [{ content, resources: '/Font<</F1 100 0 R>>', entries: '/CropBox[0 0 8 6]' }],
      objects: [
        {
          number: 100,
          body: `<</Type/Font/Subtype/TrueType/BaseFont/Outlines/Encoding/WinAnsiEncoding/FirstChar 32/LastChar 66/Widths[200 ${'0 '.repeat(32)}300 300]/FontDescriptor 101 0 R>>`,
        },
        { number: 101, body: '<</Type/FontDescriptor/FontName/Outlines/Flags 32/Ascent 800/Descent -200/FontFile2 102 0 R>>' },
        { number: 102, body: streamBody('/Filter/ASCIIHexDecode', hexOf(OUTLINES)) },
      ],
    }),
  );

const embedded = (content: string): RenderedPage => renderPage(embeddedDocument(content), 0, { size: PPI_72 });

const BLUE_PAGE = '0 0 1 rg 0 0 8 6 re f';

describe('text clips of glyphs without outlines', () => {
  // ISO 32000-1:2008, 9.3.6: "If no glyphs are shown or if the only glyphs shown have no outlines (for example, if they are ASCII SPACE characters (20h)), no clipping shall occur."
  it.each([
    ['one space in render mode 7', 'BT /F1 10 Tf 7 Tr 0 1 Td ( ) Tj ET'],
    ['three spaces in render mode 4', 'BT /F1 10 Tf 4 Tr 0 1 Td (   ) Tj ET'],
  ])('leaves the clip as it was after a text object that shows %s', (_, clip) => {
    expect(drawn(embedded(`${clip} ${BLUE_PAGE}`))).toStrictEqual(clean(['BBBBBBBB', 'BBBBBBBB', 'BBBBBBBB', 'BBBBBBBB', 'BBBBBBBB', 'BBBBBBBB']));
  });

  // A glyph with an outline clips, even to nothing: a contour that encloses no area leaves no pixel, and beside it a space adds nothing to the A.
  // The contour of no area leaving no pixel is a known difference from ISO 32000-1:2008, 10.6.4, whose scan conversion rule would keep the pixels its outline passes through.
  it.each([
    ['an outline of no area', 'BT /F1 10 Tf 7 Tr 0 1 Td ( B) Tj ET', ['........', '........', '........', '........', '........', '........']],
    ['a space and a box', 'BT /F1 10 Tf 7 Tr 0 1 Td ( A) Tj ET', ['........', '........', '........', '..BBB...', '..BBB...', '........']],
  ])('clips to the glyphs that have outlines after a text object that shows %s', (_, clip, rows) => {
    expect(drawn(embedded(`${clip} ${BLUE_PAGE}`))).toStrictEqual(clean(rows));
  });
});

// Each pixel as `r g b` when it is opaque, or as its four bytes when it is not.
const pixelRows = (page: RenderedPage): Array<Array<string>> =>
  Array.from({ length: page.height }, (_, y) =>
    Array.from({ length: page.width }, (_, x) => {
      const at = (y * page.width + x) * 4;
      const [r, g, b, a] = page.rgba.subarray(at, at + 4);
      return a === 255 ? `${String(r)} ${String(g)} ${String(b)}` : `[${String([r, g, b, a])}]`;
    }),
  );

// Black at coverage c of 255 over paper, and blue at coverage c, as `red` composites red.
const grey = (coverage: number): string => `${String(255 - coverage)} ${String(255 - coverage)} ${String(255 - coverage)}`;
const blue = (coverage: number): string => `${String(255 - coverage)} ${String(255 - coverage)} 255`;
const PAPER = grey(0);

// Helvetica with no program, as in `text`, on a 10 by 6 page at one pixel a point, y up: A is a grey box 400 thousandths wide and B one 350 wide unless `widths` gives others, each from the descent −200 to the ascent 800, so at 10 points from a baseline at y 1 both cover every row of the page.
const boxes = (content: string, widths = '400 350'): RenderedPage =>
  renderPage(
    loadDocument(
      textPdfBytes({
        pages: [{ content, resources: '/Font<</F1 100 0 R>>', entries: '/CropBox[0 0 10 6]' }],
        objects: [
          {
            number: 100,
            body: `<</Type/Font/Subtype/Type1/BaseFont/Helvetica/Encoding<</Differences[65/box1/box2]>>/FirstChar 65/LastChar 66/Widths[${widths}]/FontDescriptor 101 0 R>>`,
          },
          {
            number: 101,
            body: '<</Type/FontDescriptor/FontName/Helvetica/Flags 32/FontBBox[0 -200 1000 800]/ItalicAngle 0/Ascent 800/Descent -200/StemV 80>>',
          },
        ],
      }),
    ),
    0,
    { size: PPI_72 },
  );

// A TrueType program whose A is the box 0 0 300 200 traced clockwise, as glyf contours run, and whose B is the same box traced counterclockwise.
const OPPOSITE = syntheticTrueType({
  name: 'Opposite',
  unitsPerEm: 1000,
  glyphs: [
    { advance: 500 },
    { advance: 300, box: [0, 0, 300, 200] },
    {
      advance: 300,
      box: [0, 0, 300, 200],
      contours: [
        [
          [0, 0, true],
          [300, 0, true],
          [300, 200, true],
          [0, 200, true],
        ],
      ],
    },
  ],
  characters: [
    [0x41, 1],
    [0x42, 2],
  ],
});

// `content` on an 8 by 6 page at one pixel a point, y up, with OPPOSITE as F1.
const opposite = (content: string): RenderedPage =>
  renderPage(
    loadDocument(
      textPdfBytes({
        pages: [{ content, resources: '/Font<</F1 100 0 R>>', entries: '/CropBox[0 0 8 6]' }],
        objects: [
          {
            number: 100,
            body: '<</Type/Font/Subtype/TrueType/BaseFont/Opposite/Encoding/WinAnsiEncoding/FirstChar 65/LastChar 66/Widths[300 300]/FontDescriptor 101 0 R>>',
          },
          { number: 101, body: '<</Type/FontDescriptor/FontName/Opposite/Flags 32/Ascent 800/Descent -200/FontFile2 102 0 R>>' },
          { number: 102, body: streamBody('/Filter/ASCIIHexDecode', hexOf(OPPOSITE)) },
        ],
      }),
    ),
    0,
    { size: PPI_72 },
  );

// `content` on a 10 by 6 page at one pixel a point, y up, with the Helvetica of `boxes`, whose A is a grey box 4 wide over every row, as F1 and OPPOSITE as F2.
const boxAndOutline = (content: string): RenderedPage =>
  renderPage(
    loadDocument(
      textPdfBytes({
        pages: [{ content, resources: '/Font<</F1 100 0 R/F2 102 0 R>>', entries: '/CropBox[0 0 10 6]' }],
        objects: [
          {
            number: 100,
            body: '<</Type/Font/Subtype/Type1/BaseFont/Helvetica/Encoding<</Differences[65/box1/box2]>>/FirstChar 65/LastChar 66/Widths[400 350]/FontDescriptor 101 0 R>>',
          },
          {
            number: 101,
            body: '<</Type/FontDescriptor/FontName/Helvetica/Flags 32/FontBBox[0 -200 1000 800]/ItalicAngle 0/Ascent 800/Descent -200/StemV 80>>',
          },
          {
            number: 102,
            body: '<</Type/Font/Subtype/TrueType/BaseFont/Opposite/Encoding/WinAnsiEncoding/FirstChar 65/LastChar 66/Widths[300 300]/FontDescriptor 103 0 R>>',
          },
          { number: 103, body: '<</Type/FontDescriptor/FontName/Opposite/Flags 32/Ascent 800/Descent -200/FontFile2 104 0 R>>' },
          { number: 104, body: streamBody('/Filter/ASCIIHexDecode', hexOf(OPPOSITE)) },
        ],
      }),
    ),
    0,
    { size: PPI_72 },
  );

// `b` copies of B and then `a` copies of A of OUTLINES clipped to in render mode 7 at (2, 1), where −3 of character spacing keeps them all, and the blue page filled under the clip.
const stacked = (b: number, a: number): RenderedPage => embedded(`BT /F1 10 Tf -3 Tc 7 Tr 2 1 Td (${'B'.repeat(b)}${'A'.repeat(a)}) Tj ET ${BLUE_PAGE}`);

describe('text clips as one path', () => {
  // ISO 32000-1:2008, 9.3.6: the glyph outlines of a text object in a clipping mode are combined into one path and clipped to by the nonzero rule.
  // With −0.25 of character spacing the boxes span x 0.75 to 4.75 and 4.5 to 8.5, so pixel 4 is three quarters inside the first and half inside the second, and wholly inside the path; a union of each glyph's coverage would give it 191 + 128 − 96 = 223 of 255. Pixel 0 is a quarter inside, 64, and pixel 8 half, 128.
  it('covers a pixel that two overlapping glyphs share by the area of their union', () => {
    const row = [grey(64), grey(255), grey(255), grey(255), grey(255), grey(255), grey(255), grey(255), grey(128), PAPER];
    expect(pixelRows(boxes('BT /F1 10 Tf -0.25 Tc 7 Tr 0.75 1 Td (AA) Tj ET 0 g 0 0 10 6 re f'))).toStrictEqual(Array.from({ length: 6 }, () => row));
  });

  // The boxes span x 0.75 to 4.25 and 4.25 to 7.75 and meet inside pixel 4, which a quarter of one and three quarters of the other cover: the path covers it whole, where a union of each glyph's coverage would leave 255 − 207 = 48 of paper showing through.
  it('leaves no seam where two glyphs meet inside a pixel', () => {
    const row = [grey(64), grey(255), grey(255), grey(255), grey(255), grey(255), grey(255), grey(191), PAPER, PAPER];
    expect(pixelRows(boxes('BT /F1 10 Tf 7 Tr 0.75 1 Td (BB) Tj ET 0 g 0 0 10 6 re f'))).toStrictEqual(Array.from({ length: 6 }, () => row));
  });

  // A spans x 0.5 to 3.5 and B, at 1.5 back, x 2 to 5, both y 1 to 3, rows 3 and 4: where they overlap their windings +1 and −1 sum to 0, outside the path, so pixel 2 is empty and pixel 3 is covered only by its right half, which B alone covers.
  it('cancels two glyphs of opposite winding where they overlap', () => {
    const empty = Array.from({ length: 8 }, () => PAPER);
    const row = [blue(128), blue(255), PAPER, blue(128), blue(255), PAPER, PAPER, PAPER];
    expect(pixelRows(opposite(`BT /F1 10 Tf -1.5 Tc 7 Tr 0.5 1 Td (AB) Tj ET ${BLUE_PAGE}`))).toStrictEqual([empty, empty, empty, row, row, empty]);
  });

  // A at 10 points from (0.5, 1.5) spans x 0.5 to 3.5 and y 1.5 to 3.5, rows 2.5 to 4.5, so its edges cut pixels in half and its corners in quarters; drawn twice at that place, with −3 of character spacing, it winds twice inside and covers each pixel as once, where a union of the two coverages would cover a half pixel 128 + 128 − 64 = 192.
  it('clips to a glyph drawn twice at one place as to the glyph drawn once', () => {
    const empty = Array.from({ length: 8 }, () => PAPER);
    const edge = [blue(64), blue(128), blue(128), blue(64), PAPER, PAPER, PAPER, PAPER];
    const inside = [blue(128), blue(255), blue(255), blue(128), PAPER, PAPER, PAPER, PAPER];
    const expected = [empty, empty, edge, inside, edge, empty];
    expect([
      pixelRows(embedded(`BT /F1 10 Tf 7 Tr 0.5 1.5 Td (A) Tj ET ${BLUE_PAGE}`)),
      pixelRows(embedded(`BT /F1 10 Tf -3 Tc 7 Tr 0.5 1.5 Td (AA) Tj ET ${BLUE_PAGE}`)),
    ]).toStrictEqual([expected, expected]);
  });

  // Widths[−300 400]: A's box reaches from its origin at x 5 back to x 2 and its advance takes B back to x 2, so B's box spans x 2 to 6 over A's; traced as its corners fall, A's box would wind clockwise and cancel B's from x 2 to 5.
  it('winds a box of negative width as one of positive width', () => {
    const row = [PAPER, PAPER, grey(255), grey(255), grey(255), grey(255), PAPER, PAPER, PAPER, PAPER];
    expect(pixelRows(boxes('BT /F1 10 Tf 7 Tr 5 1 Td (AB) Tj ET 0 g 0 0 10 6 re f', '-300 400'))).toStrictEqual(Array.from({ length: 6 }, () => row));
  });

  // A glyph drawn as a box is wound counterclockwise in glyph space, as a CFF glyph's outer contour is: the box spans x 1 to 5 over every row, and OPPOSITE's glyph at x 3 to 6, y 1 to 3, rows 3 and 4, cancels it from x 3 to 5 when traced clockwise (A) and adds to it when traced counterclockwise (B).
  it.each([
    ['cancels a box where a clockwise outline overlaps it', 'A', [PAPER, grey(255), grey(255), PAPER, PAPER, grey(255), PAPER, PAPER, PAPER, PAPER]],
    [
      'keeps a box where a counterclockwise outline overlaps it',
      'B',
      [PAPER, grey(255), grey(255), grey(255), grey(255), grey(255), PAPER, PAPER, PAPER, PAPER],
    ],
  ])('%s', (_, code, overlapped) => {
    const box = [PAPER, grey(255), grey(255), grey(255), grey(255), PAPER, PAPER, PAPER, PAPER, PAPER];
    expect(pixelRows(boxAndOutline(`BT 7 Tr /F1 10 Tf 1 1 Td (A) Tj /F2 10 Tf 2 0 Td (${code}) Tj ET 0 g 0 0 10 6 re f`))).toStrictEqual([
      box,
      box,
      box,
      overlapped,
      overlapped,
      box,
    ]);
  });

  // A flattens to 4 segments, its 3 lines and its closing line, and B to 3: 4 B and 16,381 A make 65,536, the most one scan takes, and 3 B and 16,382 A make 65,537, so the clip is built glyph by glyph, each glyph united into the mask, which the stacked glyphs on whole pixels fill as one path does.
  it('builds a text clip whose flattened glyph outlines pass 65,536 segments glyph by glyph', () => {
    const empty = '........';
    const rows = [empty, empty, empty, '..BBB...', '..BBB...', empty];
    expect([drawn(stacked(4, 16_381)), drawn(stacked(3, 16_382))]).toStrictEqual([
      clean(rows),
      { warnings: [expect.objectContaining({ kind: 'clip-approximated', reason: 'render-path-segments' })], rows },
    ]);
  });
});

describe('text clips as one path, past their limits', () => {
  // 16,385 more As at (−9,999.5, −9,998.5), far beyond the page's corner, record 4 segments each and so more than 65,536 in all, but each collapses onto the corner of the guard band to one closing line: the path is drawn, and decided overlapping without the coverage mode test, so the A drawn twice clips exactly as once.
  it('scans a text clip of more recorded segments than the coverage mode test takes in the overlapping mode', () => {
    const empty = Array.from({ length: 8 }, () => PAPER);
    const edge = [blue(64), blue(128), blue(128), blue(64), PAPER, PAPER, PAPER, PAPER];
    const inside = [blue(128), blue(255), blue(255), blue(128), PAPER, PAPER, PAPER, PAPER];
    const page = embedded(`BT /F1 10 Tf -3 Tc 7 Tr 0.5 1.5 Td (AA) Tj -10000 -10000 Td (${'A'.repeat(16_385)}) Tj ET ${BLUE_PAGE}`);
    expect({ warnings: page.warnings, rows: pixelRows(page) }).toStrictEqual({ warnings: [], rows: [empty, empty, edge, inside, edge, empty] });
  });
});

// OUTLINES padded with a table no reader looks at, so that it counts more than OUTLINES as a font program.
const PADDED = syntheticTrueType({
  name: 'Padded',
  unitsPerEm: 1000,
  glyphs: [{ advance: 500 }, { advance: 300, box: [0, 0, 300, 200] }],
  characters: [[0x41, 1]],
  extraTables: [['zzzz', Array.from({ length: 4000 }, () => 0)]],
});

// `content` on a 10 by 6 page at one pixel a point, y up, under `maxFontBytes`: F1 embeds OUTLINES, and F2 embeds no program, so that fontProvider gives PADDED for it. Widths gives each A 600, so that a glyph drawn as a box, x 0 to 6 and y −2 to 8 at 10 points, stands apart from its outline, x 0 to 3 and y 0 to 2.
const providedBeside = (content: string, maxFontBytes: number): RenderedPage =>
  renderPage(
    loadDocument(
      textPdfBytes({
        pages: [{ content, resources: '/Font<</F1 100 0 R/F2 103 0 R>>', entries: '/CropBox[0 0 10 6]' }],
        objects: [
          {
            number: 100,
            body: '<</Type/Font/Subtype/TrueType/BaseFont/Outlines/Encoding/WinAnsiEncoding/FirstChar 65/LastChar 65/Widths[600]/FontDescriptor 101 0 R>>',
          },
          { number: 101, body: '<</Type/FontDescriptor/FontName/Outlines/Flags 32/Ascent 800/Descent -200/FontFile2 102 0 R>>' },
          { number: 102, body: streamBody('/Filter/ASCIIHexDecode', hexOf(OUTLINES)) },
          {
            number: 103,
            body: '<</Type/Font/Subtype/TrueType/BaseFont/Missing/Encoding/WinAnsiEncoding/FirstChar 65/LastChar 65/Widths[600]/FontDescriptor 104 0 R>>',
          },
          { number: 104, body: '<</Type/FontDescriptor/FontName/Missing/Flags 32/Ascent 800/Descent -200>>' },
        ],
      }),
    ),
    0,
    { size: PPI_72, maxFontBytes, fontProvider: () => PADDED },
  );

describe('text clips over font programs that do not fit together', () => {
  // A program is counted at 1,024 bytes and its length, beside the parts read from it, which these programs keep under 1,024 bytes. Under the tight bound PADDED fits, but OUTLINES does not beside it: looking up F2's A pins PADDED and drops OUTLINES, and a second lookup of F1's A would draw it as a box.
  // F1's A covers x 1 to 4 and F2's, 6 further on, x 7 to 10, both y 1 to 3, rows 3 and 4; F1's box would cover x 1 to 7.
  it('scans each glyph as the shape its mask was measured from, after a later glyph drops the program of an earlier one', () => {
    const clip = `BT 7 Tr /F1 10 Tf 1 1 Td (A) Tj /F2 10 Tf (A) Tj ET 0 0 1 rg 0 0 10 6 re f`;
    const ample = 2 * (1024 + PADDED.length + 1024 + OUTLINES.length);
    const tight = 1024 + PADDED.length + 1024;
    const empty = Array.from({ length: 10 }, () => PAPER);
    const row = [PAPER, blue(255), blue(255), blue(255), PAPER, PAPER, PAPER, blue(255), blue(255), blue(255)];
    const expected = { warnings: [], rows: [empty, empty, empty, row, row, empty] };
    expect([ample, tight].map(bound => providedBeside(clip, bound)).map(page => ({ warnings: page.warnings, rows: pixelRows(page) }))).toStrictEqual([
      expected,
      expected,
    ]);
  });
});

// A TrueType program named One whose A is a box 500 units wide and `top` units high, its bottom edge running through 240 points, so that the outline cache counts it at more than 4,096 bytes.
const boxProgram = (top: number): string => {
  const bottom = Array.from({ length: 240 }, (_, index) => [Math.round((500 * index) / 240), 0, true] as const);
  const contours = [[...bottom, [500, 0, true], [500, top, true], [0, top, true]] as const];
  return latin1Text(syntheticTrueType({ name: 'One', glyphs: [{ advance: 500 }, { advance: 500, box: [0, 0, 500, top], contours }], characters: [[0x41, 1]] }));
};

// A 3 by 1 point page at 720 pixels an inch under `keptStateScaleBytes`, holding one text clip at 1 point: F1's A, embedded through descriptor 11 as a box 700 units high, F2's A, whose font has no program, so that fontProvider is asked for one and sets descriptor 11 to descriptor 15, whose program draws A 200 units high, and F1's A again 1.5 points further on; then a red fill of the page.
const editedMidClip = (keptStateScaleBytes: number): RenderedPage => {
  const document = loadDocument(
    textPdfBytes({
      pages: [
        {
          content: 'BT 7 Tr /F1 1 Tf (A) Tj /F2 1 Tf (A) Tj /F1 1 Tf 1.5 0 Td (A) Tj ET 1 0 0 rg 0 0 3 1 re f',
          resources: '/Font<</F1 10 0 R/F2 20 0 R>>',
          entries: '/CropBox[0 0 3 1]',
        },
      ],
      objects: [
        {
          number: 10,
          body: '<</Type/Font/Subtype/TrueType/BaseFont/One/Encoding/WinAnsiEncoding/FirstChar 65/LastChar 65/Widths[500]/FontDescriptor 11 0 R>>',
        },
        { number: 11, body: '<</Type/FontDescriptor/FontName/One/Flags 32/Ascent 800/Descent -200/FontFile2 12 0 R>>' },
        { number: 12, body: streamBody('', boxProgram(700)) },
        { number: 15, body: '<</Type/FontDescriptor/FontName/One/Flags 32/Ascent 800/Descent -200/FontFile2 16 0 R>>' },
        { number: 16, body: streamBody('', boxProgram(200)) },
        { number: 20, body: '<</Type/Font/Subtype/TrueType/BaseFont/Missing/Encoding<</Differences[65/box1]>>/FirstChar 65/LastChar 65/Widths[500]>>' },
      ],
    }),
  );
  return renderPage(document, 0, {
    size: { kind: 'resolution', pixelsPerInch: 720 },
    keptStateScaleBytes,
    fontProvider: () => {
      document.set({ kind: 'reference', objectNumber: 11, generation: 0 }, document.get({ kind: 'reference', objectNumber: 15, generation: 0 }));
      return undefined;
    },
  });
};

describe('text clips over a font program an edit replaces while the clip is built', () => {
  // Ten pixels a point: F1's first A covers columns 0 to 4 and rows 3 to 9, and F2's glyph, whose name says nothing of its shape and which is drawn as a box up to its ascent of 800, columns 5 to 9 and rows 2 to 9. The third A, columns 15 to 19, is the 700-unit box while the outline cache still holds the A read before the edit, as at the default keptStateScaleBytes, and the 200-unit box, rows 8 and 9, at keptStateScaleBytes 32,768, whose cache of 4,096 bytes cannot keep it, so that it is read again from program 16. At 32,768 the clip's glyphs and fonts count 4,396 bytes against a bound of 4,608: three glyphs, F1 at 1,950 and F2 at 1,954.
  const first = 'RRRRRRRRRR';
  const warnings = [{ kind: 'font-not-drawn', detail: 'Missing: not-embedded: the font embeds no program; fontProvider gave no program' }];
  const top = ['..............................', '..............................', '.....RRRRR....................'];
  const before = { warnings, rows: [...top, ...Array.from({ length: 7 }, () => `${first}.....RRRRR..........`)] };
  const after = {
    warnings,
    rows: [...top, ...Array.from({ length: 5 }, () => `${first}....................`), ...Array.from({ length: 2 }, () => `${first}.....RRRRR..........`)],
  };

  it("clips a glyph read again from the program put in place with that program's outline, and one the outline cache still holds with the outline read before", () => {
    expect([drawn(editedMidClip(33_554_432)), drawn(editedMidClip(32_768))]).toStrictEqual([before, after]);
  });

  it('clips with the outline read before the edit while the outline cache holds it with its font, and with the one read again in a cache a byte smaller', () => {
    // The cache holds keptStateScaleBytes / 8 bytes: F1's A counts 96, 2 for each of the 3 characters of its key, 0#1, and 4,644 for its outline, 512, a byte for each of its 244 verbs and 16 for each of its 243 points, and the font 128 and 2 for each of the 4 characters of its key, 10.0, 4,882 in all at keptStateScaleBytes 39,056 and one byte past the 4,881 of 39,048. F2's A, which cannot be drawn, is not kept.
    expect([drawn(editedMidClip(39_056)), drawn(editedMidClip(39_048))]).toStrictEqual([before, after]);
  });
});

describe('the rectangle reading of a path clip', () => {
  // A path whose top side is a curve bulging to y 7.5 is not the rectangle its end points outline, x 0 to 10 and y 0 to 3: the clip reaches the top row, user y 5 to 6, at x 5.
  it('clips to a path with a curved side by its curve', () => {
    const page = renderPage(
      loadDocument(textPdfBytes({ pages: [{ content: '0 0 m 10 0 l 10 3 l 8 9 2 9 0 3 c h W n 0 g 0 0 10 6 re f', entries: '/CropBox[0 0 10 6]' }] })),
      0,
      { size: PPI_72 },
    );
    const rows = pixelRows(page);
    expect([rows[0]?.[5], rows[5]?.[5]]).toStrictEqual([grey(255), grey(255)]);
  });
});

describe('clips that leave nothing', () => {
  // A clip of no area leaving nothing is a known difference from ISO 32000-1:2008, 10.6.4, whose scan conversion rule would keep the pixels the rectangle's boundary passes through.
  it.each([
    { name: 'two disjoint rectangles', clip: '0 0 2 2 re W n 4 4 2 2 re W n' },
    { name: 'a rectangle of no area, a known difference from ISO 32000-1:2008, 10.6.4', clip: '2 2 0 0 re W n' },
    { name: 'a diamond and a rectangle outside it', clip: `${DIAMOND} W n 0 0 1 1 re W n` },
  ])('draws nothing under a clip of $name', ({ clip }) => {
    const expected = ['........', '........', '........', '........', '........', '........'];
    expect(drawn(render(`${clip} ${FILL_PAGE}`))).toStrictEqual(clean(expected));
  });

  it('draws nothing for a fill outside the clip', () => {
    const expected = ['........', '........', '........', '........', '........', '........'];
    expect(drawn(render('0 0 3 6 re W n 1 0 0 rg 5 0 3 6 re f'))).toStrictEqual(clean(expected));
  });
});

// A chain on an 8 by 6 page whose device matrix is the identity, with the root clip it falls back to.
const chainOf = (memory = new RenderMemory()) => {
  const document = internalsOf(loadDocument(textPdfBytes({ pages: [{ content: '' }] })));
  if (document === undefined) {
    throw new Error('the document has no internals');
  }
  const surface = {
    target: pageTarget(new Uint8ClampedArray(8 * 6 * 4), 8, 6),
    memory,
    charges: new RenderCharges(),
    guard: { left: -1, top: -1, right: 9, bottom: 7 },
  };
  const root = { rect: { left: 0, top: 0, right: 8, bottom: 6 } };
  return { chain: new ClipChain(surface, root, [1, 0, 0, 1, 0, 0], new TextDrawer(document, undefined, () => undefined), () => undefined), root };
};

describe('failed clip nodes', () => {
  // A triangle whose points 1e300 map, under a matrix scaling by 1e300, to coordinates that are not finite, so that building its node throws before it charges anything.
  const unbuildable: RawPath = {
    matrix: [1e300, 0, 0, 1e300, 0, 0],
    verbs: Uint8Array.of(PATH_MOVE, PATH_LINE, PATH_LINE, PATH_CLOSE),
    points: Float64Array.of(0, 0, 1e300, 0, 0, 1e300),
  };
  const square: RawPath = {
    matrix: [1, 0, 0, 1, 0, 0],
    verbs: Uint8Array.of(PATH_MOVE, PATH_LINE, PATH_LINE, PATH_LINE, PATH_CLOSE),
    points: Float64Array.of(1, 1, 3, 1, 3, 3, 1, 3),
  };

  // Each paint under a failed node adds one more node below the last, as `re W n` repeated without Q does: each walk reads the parent of the new node only, where walking up to the failed node would read 1 + 2 + … + 100 = 5,050 parents.
  it('walks each node under a failed node once', () => {
    const { chain, root } = chainOf();
    const failed: DrawClip = { kind: 'path', path: unbuildable, rule: 'nonzero', origin: 'content', parent: undefined };
    expect(() => chain.clipFor(failed)).toThrow(GeometryError);
    let reads = 0;
    let parent = failed;
    const results: Array<unknown> = [];
    for (let index = 0; index < 100; index++) {
      const above = parent;
      const node: DrawClip = {
        kind: 'path',
        path: square,
        rule: 'nonzero',
        origin: 'content',
        get parent() {
          reads++;
          return above;
        },
      };
      results.push(chain.clipFor(node));
      parent = node;
    }
    expect({ reads, results }).toStrictEqual({ reads: 100, results: Array.from({ length: 100 }, () => 'failed') });
    expect(chain.clipFor(undefined)).toBe(root);
  });

  it('keeps the reason of the failure for the failed node and each node found under it, and none for an error that carries none', () => {
    // The diamond is not a rectangle, so its node holds a mask of 8 × 6 = 48 bytes, past the 47 the memory allows.
    const diamond: RawPath = { matrix: [1, 0, 0, 1, 0, 0], verbs: square.verbs, points: Float64Array.of(4, 0, 7, 3, 4, 6, 1, 3) };
    const refused = chainOf(new RenderMemory({ maxRenderBytes: 47 })).chain;
    const failed: DrawClip = { kind: 'path', path: diamond, rule: 'nonzero', origin: 'content', parent: undefined };
    const under: DrawClip = { kind: 'path', path: square, rule: 'nonzero', origin: 'content', parent: failed };
    const below: DrawClip = { kind: 'path', path: square, rule: 'nonzero', origin: 'content', parent: under };
    // A node beside the failed one, never built, has not failed.
    const beside: DrawClip = { kind: 'path', path: square, rule: 'nonzero', origin: 'content', parent: undefined };
    const thrown = withOperation([], { maxProcessedBytes: Number.MAX_SAFE_INTEGER, maxImageBytes: Number.MAX_SAFE_INTEGER }, () => {
      let caught: unknown;
      try {
        refused.clipFor(failed);
      } catch (error: unknown) {
        caught = error;
      }
      expect([refused.clipFor(under), refused.clipFor(below)]).toStrictEqual(['failed', 'failed']);
      return caught;
    });
    expect(thrown).toBeInstanceOf(ResourceLimitError);
    expect(thrown).toStrictEqual(expect.objectContaining({ reason: 'max-render-bytes' }));
    expect([failed, under, below, beside].map(node => refused.failureOf(node))).toStrictEqual([
      'max-render-bytes',
      'max-render-bytes',
      'max-render-bytes',
      undefined,
    ]);
    const { chain } = chainOf();
    const geometry: DrawClip = { kind: 'path', path: unbuildable, rule: 'nonzero', origin: 'content', parent: undefined };
    const inside: DrawClip = { kind: 'path', path: square, rule: 'nonzero', origin: 'content', parent: geometry };
    expect(() => chain.clipFor(geometry)).toThrow(GeometryError);
    expect(chain.clipFor(inside)).toBe('failed');
    expect([chain.failureOf(geometry), chain.failureOf(inside)]).toStrictEqual([undefined, undefined]);
  });

  // On a 20 by 12 page a rectangle clip holds no mask, and a circle clip under it, whose mask passes the 2,312 bytes maxRenderBytes allows, the 1,024 the soft mask set after Q is kept in beside the 1,288 the blue fill needs, fails at the green fill under it. The soft mask set after Q has an empty BBox and BC 1, so it is 255 everywhere and masks nothing; looking up its group's clip, which has no parent, retires the rectangle's node, so the blue fill after it builds that node again, beside the failed circle, and is drawn.
  it('draws a paint under the built parent of a failed node after another chain has retired that parent', () => {
    const circle = '10 6 m 10 9.3 7.3 12 4 12 c 0.7 12 -2 9.3 -2 6 c -2 2.7 0.7 0 4 0 c 7.3 0 10 2.7 10 6 c h W n';
    const document = loadDocument(
      textPdfBytes({
        pages: [
          {
            content: `1 1 18 10 re W n q ${circle} 0 1 0 rg 0 0 5 5 re f Q /M gs 0 0 1 rg 2 2 3 3 re f`,
            resources: '/ExtGState<</M<</SMask<</S/Luminosity/G 101 0 R/BC[1]>>>>>>',
            entries: '/CropBox[0 0 20 12]',
          },
        ],
        objects: [{ number: 101, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 0 0]/Group<</S/Transparency/CS/DeviceGray>>', '0 g 0 0 20 12 re f') }],
      }),
    );
    const page = renderPage(document, 0, { size: PPI_72, maxRenderBytes: 2312 });
    expect(drawn(page)).toStrictEqual({
      warnings: [notDrawn(2)],
      rows: Array.from({ length: 12 }, (_, row) => (row >= 7 && row <= 9 ? '..BBB...............' : '....................')),
    });
    // One byte under, the blue fill, paint 7, is refused as well and nothing is drawn.
    const under = renderPage(document, 0, { size: PPI_72, maxRenderBytes: 2311 });
    expect(drawn(under)).toStrictEqual({
      warnings: [notDrawn(2), notDrawn(7)],
      rows: Array.from({ length: 12 }, () => '....................'),
    });
  });

  // The square's node is built under the root clip after a sibling chain failed, so a failure marks only its own chain.
  it('builds a chain beside a failed node', () => {
    const { chain } = chainOf();
    expect(() => chain.clipFor({ kind: 'path', path: unbuildable, rule: 'nonzero', origin: 'content', parent: undefined })).toThrow(GeometryError);
    expect(chain.clipFor({ kind: 'path', path: square, rule: 'nonzero', origin: 'content', parent: undefined })).toStrictEqual({
      rect: { left: 1, top: 1, right: 3, bottom: 3 },
    });
  });
});
