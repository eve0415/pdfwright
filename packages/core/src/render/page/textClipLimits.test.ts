import type { RenderedPage } from '../renderPage.ts';

import { describe, expect, it } from 'vitest';

import { createBudget } from '../../document/budget.ts';
import { loadDocument } from '../../document/loadDocument.ts';
import { latin1Text, streamBody } from '../../testing/pdfBuilder.ts';
import { syntheticTrueType } from '../../testing/syntheticTrueType.ts';
import { textPdfBytes } from '../../testing/textPdf.ts';
import { renderPage } from '../renderPage.ts';

// Helvetica with widths and a descriptor but no program draws each glyph, whose name says nothing of its shape, as a box from the descent −200 to the ascent 800 thousandths, 400 wide, so a glyph at 10 points is a box of 4 by 10 points.
// The page is 40 by 40 points at one pixel a point, y up, so a box with its corner at integer points covers whole pixels.
const document = (content: string) =>
  loadDocument(
    textPdfBytes({
      pages: [{ content, resources: '/Font<</F1 100 0 R>>', entries: '/CropBox[0 0 40 40]' }],
      objects: [
        {
          number: 100,
          body: '<</Type/Font/Subtype/Type1/BaseFont/Helvetica/Encoding<</Differences[65/box1/box2]>>/FirstChar 65/LastChar 66/Widths[400 400]/FontDescriptor 101 0 R>>',
        },
        { number: 101, body: '<</Type/FontDescriptor/FontName/Helvetica/Flags 32/FontBBox[0 -200 1000 800]/ItalicAngle 0/Ascent 800/Descent -200/StemV 80>>' },
      ],
    }),
  );

interface Call {
  readonly page: RenderedPage;
  readonly spent: number;
}

// One call under `maxRenderBytes`, with the processed bytes it was charged.
const call = (content: string, maxRenderBytes: number, loaded = document(content)): Call => {
  const budget = createBudget([loaded]);
  let page: RenderedPage | undefined;
  budget.run(() => {
    page = renderPage(loaded, 0, { size: { kind: 'resolution', pixelsPerInch: 72 }, maxRenderBytes });
  });
  if (page === undefined) {
    throw new Error('the page was not rendered');
  }
  return { page, spent: budget.processedBytes.spent };
};

// The device pixels (column, row) of the page that are not opaque white, in reading order, as `column,row` and the colour.
const ink = ({ page }: Call): Array<string> => {
  const found: Array<string> = [];
  for (let index = 0; index < page.width * page.height; index++) {
    const colour = [...page.rgba.subarray(index * 4, index * 4 + 4)];
    if (colour.join() !== '255,255,255,255') {
      found.push(`${String(index % page.width)},${String(Math.floor(index / page.width))}:${colour.join()}`);
    }
  }
  return found;
};

const BLUE = '0,0,255,255';

// The pixels of the page rows `top` to `bottom` and columns `left` to `right` in blue, in reading order.
const blueBox = (left: number, top: number, right: number, bottom: number): Array<string> =>
  Array.from({ length: bottom - top }, (_, row) =>
    Array.from({ length: right - left }, (_, column) => `${String(left + column)},${String(top + row)}:${BLUE}`),
  ).flat();

// What a call warns of: the font drawn as boxes, and each skipped paint under its draw event, the clip being event 0.
const warned = ({ page }: Call): Array<{ readonly kind: string; readonly reason: string | undefined }> =>
  page.warnings.map(({ kind, reason }) => ({ kind, reason }));

const FONT = { kind: 'font-not-drawn', reason: undefined } as const;
const SKIPPED = { kind: 'paint-not-drawn', reason: 'max-render-bytes' } as const;

// The text clip of one A at 20 points from (1, 4): the box x 1 to 9 and y 0 to 20, 8 by 20 = 160 pixels, rows 20 to 40 of the device.
const CLIP_A = 'BT /F1 20 Tf 7 Tr 1 4 Td (A) Tj ET';

// The records of a glyph box: its device path, 80 bytes for each of its 4 points and 72 for each of its subpath and 3 lines, 608, and its flattened subpath, 320 bytes and 96 for each of its 3 points, 608.
const GLYPH_PATH = 608;
const GLYPH_FLAT = 608;

// A unit square filled under the clip holds, while it is flattened, its mapped subpath, 680 bytes, and its flattened subpath, 608, beside the mask.
const FILL_FLATTENING = 680 + 608;

// The text clip of A and B with 1 point of character spacing: boxes x 1 to 5 and x 6 to 10 that do not touch, and a mask over their union, x 1 to 10 and y 0 to 10, 9 by 10 = 90 pixels.
const CLIP_AB = 'BT /F1 10 Tf 1 Tc 7 Tr 1 2 Td (AB) Tj ET';

describe('the bytes a text clip holds', () => {
  // The mask of 160 pixels is reserved, the glyph's path is made and flattened, 160 + 608 + 608 = 1,376 bytes, and its flat path is scanned in the accumulate mode, 8 bytes a cell of the 160: 160 + 608 + 1,280 = 2,048 bytes at once.
  // The fill of one pixel then holds the mask and 1,288 bytes while it is flattened, 1,448.
  it('draws a paint under the clip at the bytes the clip holds while its mask is built, and skips it one byte under', () => {
    const fill = `${CLIP_A} 0 0 1 rg 1 5 1 1 re f`;
    expect(160 + FILL_FLATTENING).toBeLessThan(160 + GLYPH_FLAT + 1280);
    const whole = call(fill, 160 + GLYPH_FLAT + 1280);
    expect([ink(whole), warned(whole)]).toStrictEqual([[`1,34:${BLUE}`], [FONT]]);
    const under = call(fill, 160 + GLYPH_FLAT + 1280 - 1);
    expect([ink(under), warned(under)]).toStrictEqual([[], [FONT, SKIPPED]]);
  });

  // A fill of the whole box holds the mask while it is drawn: 160 for the mask, 608 for its flat path, 160 for its coverage and 1,280 for its scan, 2,208 bytes, more than the 2,048 of the mask's build.
  it('holds the mask while a paint under it is drawn, so that a paint that covers the mask needs the mask and its own buffers', () => {
    const fill = `${CLIP_A} 0 0 1 rg 1 0 8 20 re f`;
    const whole = call(fill, 160 + 608 + 160 + 1280);
    expect([ink(whole), warned(whole)]).toStrictEqual([blueBox(1, 20, 9, 40), [FONT]]);
    const under = call(fill, 160 + 608 + 160 + 1280 - 1);
    expect([ink(under), warned(under)]).toStrictEqual([[], [FONT, SKIPPED]]);
  });

  // Two glyphs are scanned as one path over one mask of their union, 90 pixels: the mask, the flat paths of both glyphs and one scan, 90 + 2 × 608 + 720 = 2,026 bytes, whatever the number of glyphs; while the second glyph is flattened, the mask, the first glyph's flat path and the second's path and flat path, 90 + 3 × 608 = 1,914.
  it('holds one mask of the union of the glyphs and one scan of the whole path, however many glyphs the clip has', () => {
    const fill = `${CLIP_AB} 0 0 1 rg 1 5 1 1 re f`;
    expect(90 + 2 * GLYPH_FLAT + GLYPH_PATH).toBeLessThan(90 + 2 * GLYPH_FLAT + 720);
    const whole = call(fill, 90 + 2 * GLYPH_FLAT + 720);
    expect([ink(whole), warned(whole)]).toStrictEqual([[`1,34:${BLUE}`], [FONT]]);
    const under = call(fill, 90 + 2 * GLYPH_FLAT + 720 - 1);
    expect([ink(under), warned(under)]).toStrictEqual([[], [FONT, SKIPPED]]);
  });
});

describe('the bytes a glyph drawn as a box holds', () => {
  // An A at 10 points from (1, 2), filled, is the box x 1 to 5 and y 0 to 10: its device path, 608 bytes, is held while its flat path, 608, its 40-byte coverage buffer and the accumulate scan's 8 bytes a cell, 320, are made, 1,576 bytes.
  it('draws the box at the bytes its path, flat path and buffers hold, and skips it one byte under', () => {
    const fill = 'BT /F1 10 Tf 1 2 Td (A) Tj ET';
    const whole = call(fill, GLYPH_PATH + GLYPH_FLAT + 40 + 320);
    // A glyph drawn as a box is filled in the grey 204 204 204, whatever the fill colour.
    expect([ink(whole), warned(whole)]).toStrictEqual([blueBox(1, 30, 5, 40).map(pixel => pixel.replace(BLUE, '204,204,204,255')), [FONT]]);
    const under = call(fill, GLYPH_PATH + GLYPH_FLAT + 40 + 320 - 1);
    expect([ink(under), warned(under)]).toStrictEqual([[], [FONT, SKIPPED]]);
  });
});

describe('the guard band copies of a text clip', () => {
  // Two As at 40 points from (1, −31) are the boxes x 1 to 17 and x 17 to 33, y −39 to 1, reaching past the guard box below the page, so the mask covers x 1 to 33 of the bottom row, 32 pixels.
  // Each glyph's path, 608 bytes, and its guard band copy, 152 for the subpath and for each of its 4 lines, 760, are given back once the glyph is flattened, 320 + 4 points × 96 = 704; while the second is flattened the clip holds 32 + 704 + 608 + 760 + 704 = 2,808 bytes.
  // The boxes meet at x 17, so the path is scanned in the overlapping mode: 8 bytes for each of 32 columns, 1,036 to order crossings and 128 for each of 4 edges, 1,804, beside the mask and both flat paths, 32 + 2 × 704 + 1,804 = 3,244 bytes.
  it("gives back each glyph's guard band copy once the glyph is flattened", () => {
    const fill = 'BT /F1 40 Tf 7 Tr 1 -31 Td (AA) Tj ET 0 0 1 rg 1 0 1 1 re f';
    const whole = call(fill, 32 + 2 * 704 + 1804);
    expect([ink(whole), warned(whole)]).toStrictEqual([[`1,39:${BLUE}`], [FONT]]);
    const under = call(fill, 32 + 2 * 704 + 1804 - 1);
    expect([ink(under), warned(under)]).toStrictEqual([[], [FONT, SKIPPED]]);
  });
});

// The bytes a text clip holds for each glyph's shape, from its lookup as the union of the glyphs' boxes is measured until its glyph's path is made again to be flattened.
const KEPT_SHAPE = 136;

// One A at 40 points from (1, 8) at a horizontal scaling of `scaling` percent, clipped to and then filled with one pixel, by default under the 136 + 608 = 744 bytes its glyph's shape and path hold while the union of the glyphs' boxes is measured.
const refused = (scaling: string, maxRenderBytes = KEPT_SHAPE + GLYPH_PATH): Call =>
  call(`BT /F1 40 Tf ${scaling} Tz 7 Tr 1 8 Td (A) Tj ET 0 0 1 rg 1 5 1 1 re f`, maxRenderBytes);

describe('the charge of a text clip whose mask does not fit', () => {
  // A mask of 16 by 40 pixels at a scaling of 100 and of 24 by 40 at 150 from the same corner is refused under 744 bytes; the cells of the mask are charged at 4 to the byte before it is reserved, so the second page is charged (960 − 640) / 4 = 80 bytes more.
  // The paints, the text and the number of characters read are the same, so every other charge of the two pages is the same.
  it('charges the cells of the mask before the reservation that fails, a quarter byte each', () => {
    const small = refused('100');
    const large = refused('150');
    expect([ink(small), warned(small), ink(large), warned(large)]).toStrictEqual([[], [FONT, SKIPPED], [], [FONT, SKIPPED]]);
    expect(large.spent - small.spent).toBe(80);
  });

  // One byte under the glyph's shape and path, the clip is refused as the union of the glyphs' boxes is measured, before the mask's cells are charged, so the two pages are charged the same.
  it("refuses the clip before its mask's cells are charged one byte under its glyph's shape and path", () => {
    const small = refused('100', KEPT_SHAPE + GLYPH_PATH - 1);
    const large = refused('150', KEPT_SHAPE + GLYPH_PATH - 1);
    expect([warned(small), warned(large), large.spent - small.spent]).toStrictEqual([[FONT, SKIPPED], [FONT, SKIPPED], 0]);
  });
});

// An embedded TrueType program whose A is one contour of a box 300 by 200 units, kept as an outline of 5 verbs, a move, three lines and a close, one byte each, and 4 points, 16 bytes each: 69 bytes.
const BOX_OUTLINE = syntheticTrueType({
  name: 'Box',
  unitsPerEm: 1000,
  glyphs: [{ advance: 500 }, { advance: 300, box: [0, 0, 300, 200] }],
  characters: [[0x41, 1]],
});

// The page of `document` with that program as F1 in place of Helvetica.
const outlineDocument = (content: string) =>
  loadDocument(
    textPdfBytes({
      pages: [{ content, resources: '/Font<</F1 100 0 R>>', entries: '/CropBox[0 0 40 40]' }],
      objects: [
        {
          number: 100,
          body: '<</Type/Font/Subtype/TrueType/BaseFont/Box/Encoding/WinAnsiEncoding/FirstChar 65/LastChar 65/Widths[300]/FontDescriptor 101 0 R>>',
        },
        { number: 101, body: '<</Type/FontDescriptor/FontName/Box/Flags 32/Ascent 800/Descent -200/FontFile2 102 0 R>>' },
        { number: 102, body: streamBody('', latin1Text(BOX_OUTLINE)) },
      ],
    }),
  );

// The bytes a text clip holds for an outline it keeps beyond its arrays, and the arrays of the A, 69 bytes.
const KEPT_OUTLINE = 512 + 69;

// One A at 100 points from (1, 1) at a horizontal scaling of `scaling` percent, clipped to and then filled with one pixel.
const outlineClip = (scaling: string, maxRenderBytes: number): Call => {
  const content = `BT /F1 100 Tf ${scaling} Tz 7 Tr 1 1 Td (A) Tj ET 0 0 1 rg 1 1 1 1 re f`;
  return call(content, maxRenderBytes, outlineDocument(content));
};

// Two As at 100 points from (0, 1), at one place with −30 of character spacing, at a horizontal scaling of `scaling` percent, clipped to and then filled with one pixel.
const twice = (scaling: string, maxRenderBytes: number): Call => {
  const content = `BT /F1 100 Tf ${scaling} Tz 7 Tr 0 1 Td -30 Tc (AA) Tj ET 0 0 1 rg 1 1 1 1 re f`;
  return call(content, maxRenderBytes, outlineDocument(content));
};

// An A in F1 at 100 points from (0, 1) and an A in F2 at the same place, with −30 of character spacing, at a horizontal scaling of `scaling` percent, clipped to and then filled with one pixel; F2, font 103, is F1, font 100, under another object, with the same BaseFont and program.
const twoFonts = (scaling: string, maxRenderBytes: number): Call => {
  const content = `BT /F1 100 Tf ${scaling} Tz 7 Tr 0 1 Td -30 Tc (A) Tj /F2 100 Tf (A) Tj ET 0 0 1 rg 1 1 1 1 re f`;
  const loaded = loadDocument(
    textPdfBytes({
      pages: [{ content, resources: '/Font<</F1 100 0 R/F2 103 0 R>>', entries: '/CropBox[0 0 40 40]' }],
      objects: [
        {
          number: 100,
          body: '<</Type/Font/Subtype/TrueType/BaseFont/Box/Encoding/WinAnsiEncoding/FirstChar 65/LastChar 65/Widths[300]/FontDescriptor 101 0 R>>',
        },
        { number: 101, body: '<</Type/FontDescriptor/FontName/Box/Flags 32/Ascent 800/Descent -200/FontFile2 102 0 R>>' },
        { number: 102, body: streamBody('', latin1Text(BOX_OUTLINE)) },
        {
          number: 103,
          body: '<</Type/Font/Subtype/TrueType/BaseFont/Box/Encoding/WinAnsiEncoding/FirstChar 65/LastChar 65/Widths[300]/FontDescriptor 101 0 R>>',
        },
      ],
    }),
  );
  return call(content, maxRenderBytes, loaded);
};

describe('the bytes a text clip holds for the outlines it keeps', () => {
  // While the union of the glyphs' boxes is measured the clip holds the A's shape, its outline and its device path, 136 + 581 + 608 = 1,325 bytes.
  // A mask of 36 by 20 pixels at a scaling of 120 and of 39 by 20 at 130 does not fit beside the shape and the outline, so at 1,325 bytes the cells of each mask are charged before its reservation fails, and the second page is charged (780 − 720) / 4 = 15 bytes more; one byte under, the clip is refused as it is measured, and the two pages are charged the same.
  it('holds the outline of a glyph while its mask is built, beside its shape and its device path', () => {
    const measured = KEPT_SHAPE + KEPT_OUTLINE + GLYPH_PATH;
    const pages = [measured, measured - 1].flatMap(bound => [outlineClip('120', bound), outlineClip('130', bound)]);
    expect(pages.map(warned)).toStrictEqual([[SKIPPED], [SKIPPED], [SKIPPED], [SKIPPED]]);
    const [narrowAt, wideAt, narrowUnder, wideUnder] = pages.map(({ spent }) => spent);
    expect([(wideAt ?? 0) - (narrowAt ?? 0), (wideUnder ?? 0) - (narrowUnder ?? 0)]).toStrictEqual([15, 0]);
  });

  // Two As at one place, with −30 of character spacing, keep one outline: while the second is measured the clip holds both shapes, the outline once and both device paths, 2 × 136 + 581 + 2 × 608 = 2,069 bytes, where an outline counted for each glyph would make it 2,650.
  // A mask of 39 by 20 pixels at a scaling of 130 and of 40 by 20 at 133 from x 0 fits after the measure, but neither page fits the next glyph path beside it, so at 2,069 bytes the second page is charged (800 − 780) / 4 = 5 bytes more for the cells; one byte under, the clip is refused as it is measured.
  it('holds an outline that several glyphs share once', () => {
    const measured = 2 * KEPT_SHAPE + KEPT_OUTLINE + 2 * GLYPH_PATH;
    const pages = [measured, measured - 1].flatMap(bound => [twice('130', bound), twice('133', bound)]);
    expect(pages.map(warned)).toStrictEqual([[SKIPPED], [SKIPPED], [SKIPPED], [SKIPPED]]);
    const [narrowAt, wideAt, narrowUnder, wideUnder] = pages.map(({ spent }) => spent);
    expect([(wideAt ?? 0) - (narrowAt ?? 0), (wideUnder ?? 0) - (narrowUnder ?? 0)]).toStrictEqual([5, 0]);
  });

  // An A in F1 and an A in F2, two fonts of one BaseFont reading one program, at one place keep an outline each, since the outline cache keeps each font's outline apart: while the second is measured the clip holds both shapes, both outlines and both device paths, 2 × 136 + 2 × 581 + 2 × 608 = 2,650 bytes, where one outline shared by both would make it 2,069.
  // As above, both pages fit the mask after the measure but not the next glyph path beside it, so at 2,650 bytes the second page is charged 5 bytes more for the cells; one byte under, the clip is refused as it is measured.
  it('holds an outline for each font of glyphs read from one program', () => {
    const measured = 2 * KEPT_SHAPE + 2 * KEPT_OUTLINE + 2 * GLYPH_PATH;
    const pages = [measured, measured - 1].flatMap(bound => [twoFonts('130', bound), twoFonts('133', bound)]);
    expect(pages.map(warned)).toStrictEqual([[SKIPPED], [SKIPPED], [SKIPPED], [SKIPPED]]);
    const [narrowAt, wideAt, narrowUnder, wideUnder] = pages.map(({ spent }) => spent);
    expect([(wideAt ?? 0) - (narrowAt ?? 0), (wideUnder ?? 0) - (narrowUnder ?? 0)]).toStrictEqual([5, 0]);
  });
});
