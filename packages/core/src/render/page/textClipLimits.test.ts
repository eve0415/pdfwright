import type { RenderedPage } from '../renderPage.ts';

import { describe, expect, it } from 'vitest';

import { createBudget } from '../../document/budget.ts';
import { loadDocument } from '../../document/loadDocument.ts';
import { textPdfBytes } from '../../testing/textPdf.ts';
import { renderPage } from '../renderPage.ts';

// Helvetica with widths and a descriptor but no program draws each glyph as a box from the descent −200 to the ascent 800 thousandths, 400 wide, so a glyph at 10 points is a box of 4 by 10 points.
// The page is 40 by 40 points at one pixel a point, y up, so a box with its corner at integer points covers whole pixels.
const document = (content: string) =>
  loadDocument(
    textPdfBytes({
      pages: [{ content, resources: '/Font<</F1 100 0 R>>', entries: '/CropBox[0 0 40 40]' }],
      objects: [
        { number: 100, body: '<</Type/Font/Subtype/Type1/BaseFont/Helvetica/FirstChar 65/LastChar 66/Widths[400 400]/FontDescriptor 101 0 R>>' },
        { number: 101, body: '<</Type/FontDescriptor/FontName/Helvetica/Flags 32/FontBBox[0 -200 1000 800]/ItalicAngle 0/Ascent 800/Descent -200/StemV 80>>' },
      ],
    }),
  );

interface Call {
  readonly page: RenderedPage;
  readonly spent: number;
}

// One call under `maxRenderBytes`, with the processed bytes it was charged.
const call = (content: string, maxRenderBytes: number): Call => {
  const loaded = document(content);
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

// The text clip of one A at 10 points from (1, 2): the box x 1 to 5 and y 0 to 10, 4 by 10 = 40 pixels, rows 30 to 40 of the device.
const CLIP_A = 'BT /F1 10 Tf 7 Tr 1 2 Td (A) Tj ET';

// The text clip of A and B with 1 point of character spacing: boxes x 1 to 5 and x 6 to 10 that do not touch, and a mask over their union, x 1 to 10 and y 0 to 10, 9 by 10 = 90 pixels.
const CLIP_AB = 'BT /F1 10 Tf 1 Tc 7 Tr 1 2 Td (AB) Tj ET';

describe('the bytes a text clip holds', () => {
  // The mask of 40 pixels is reserved and its glyph path is scanned in the accumulate mode, 8 bytes a cell of the 40: 40 + 320 = 360 bytes at once.
  // The fill of one pixel then holds the mask, its 1-byte coverage and 8 bytes of scan: 49.
  it('draws a paint under the clip at the bytes the clip holds while its mask is built, and skips it one byte under', () => {
    const fill = `${CLIP_A} 0 0 1 rg 1 5 1 1 re f`;
    const whole = call(fill, 360);
    expect([ink(whole), warned(whole)]).toStrictEqual([[`1,34:${BLUE}`], [FONT]]);
    const under = call(fill, 359);
    expect([ink(under), warned(under)]).toStrictEqual([[], [FONT, SKIPPED]]);
  });

  // A fill of the whole box holds the mask while it is drawn: 40 for the mask, 40 for its coverage and 320 for its scan, 400 bytes.
  it('holds the mask while a paint under it is drawn, so that a paint that covers the mask needs the mask and its own buffers', () => {
    const fill = `${CLIP_A} 0 0 1 rg 1 0 4 10 re f`;
    const whole = call(fill, 400);
    expect([ink(whole), warned(whole)]).toStrictEqual([blueBox(1, 30, 5, 40), [FONT]]);
    const under = call(fill, 399);
    expect([ink(under), warned(under)]).toStrictEqual([[], [FONT, SKIPPED]]);
  });

  // Two glyphs are scanned as one path over one mask of their union, 90 pixels: 90 + 720 = 810 bytes, whatever the number of glyphs.
  it('holds one mask of the union of the glyphs and one scan of the whole path, however many glyphs the clip has', () => {
    const fill = `${CLIP_AB} 0 0 1 rg 1 5 1 1 re f`;
    const whole = call(fill, 810);
    expect([ink(whole), warned(whole)]).toStrictEqual([[`1,34:${BLUE}`], [FONT]]);
    const under = call(fill, 809);
    expect([ink(under), warned(under)]).toStrictEqual([[], [FONT, SKIPPED]]);
  });
});

// One A at `size` points from (1, 4), clipped to and then filled with one pixel, under 10 bytes.
const refused = (size: string): Call => call(`BT /F1 ${size} Tf 7 Tr 1 4 Td (A) Tj ET 0 0 1 rg 1 5 1 1 re f`, 10);

describe('the charge of a text clip whose mask does not fit', () => {
  // A mask of 4 by 10 pixels at 10 points and of 8 by 20 at 20 points from the same corner is refused under 10 bytes; the cells of the mask are charged at 4 to the byte before it is reserved, so the second page is charged (160 − 40) / 4 = 30 bytes more.
  // The paints, the text and the number of characters read are the same, so every other charge of the two pages is the same.
  it('charges the cells of the mask before the reservation that fails, a quarter byte each', () => {
    const small = refused('10');
    const large = refused('20');
    expect([ink(small), warned(small), ink(large), warned(large)]).toStrictEqual([[], [FONT, SKIPPED], [], [FONT, SKIPPED]]);
    expect(large.spent - small.spent).toBe(30);
  });
});
