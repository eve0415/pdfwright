import { describe, expect, it } from 'vitest';

import { loadDocument } from '../document/loadDocument.ts';
import { textPdfBytes } from '../testing/textPdf.ts';

import { renderPage } from './renderPage.ts';

// A page `width` by `height` points whose whole box is filled red.
const redPage = (width: number, height: number) =>
  loadDocument(
    textPdfBytes({ pages: [{ content: `1 0 0 rg 0 0 ${String(width)} ${String(height)} re f`, entries: `/CropBox[0 0 ${String(width)} ${String(height)}]` }] }),
  );

describe('the default size of a rendered page', () => {
  it.each([
    // The page is taller than wide, so the scale is 1,024 / 800 = 1.28 and the width 50 × 1.28 = 64.
    { name: 'tall', width: 50, height: 800, pixels: [64, 1024] },
    // A page as wide as the generated pages' media box, 600 points, is wider than tall: the scale is 1,024 / 600 and the height 75 × 1,024 / 600 = 128.
    { name: 'wide', width: 600, height: 75, pixels: [1024, 128] },
  ])('fits a $name page of $width by $height points to 1,024 by 1,024 pixels when no size is given', ({ width, height, pixels }) => {
    const page = renderPage(redPage(width, height), 0);
    const [wide, high] = pixels;
    expect([page.width, page.height, page.rgba.length, page.warnings]).toStrictEqual([wide, high, 4 * (wide ?? 0) * (high ?? 0), []]);
    expect(page.rgba.every((value, index) => value === [255, 0, 0, 255][index % 4])).toBe(true);
  });
});
