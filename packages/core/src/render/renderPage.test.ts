import { describe, expect, it } from 'vitest';

import { loadDocument } from '../document/loadDocument.ts';
import { textPdfBytes } from '../testing/textPdf.ts';

import { renderPage } from './renderPage.ts';

const W = [255, 255, 255, 255];
const R = [255, 0, 0, 255];

describe('renderPage', () => {
  it('fills a rectangle on paper, rows top to bottom', () => {
    const document = loadDocument(textPdfBytes({ pages: [{ content: '1 0 0 rg 1 1 2 1 re f', entries: '/CropBox[0 0 4 3]' }] }));
    const page = renderPage(document, 0, { size: { kind: 'resolution', pixelsPerInch: 72 } });
    expect([page.width, page.height, page.warnings]).toStrictEqual([4, 3, []]);
    expect([...page.rgba]).toStrictEqual([...W, ...W, ...W, ...W, ...W, ...R, ...R, ...W, ...W, ...W, ...W, ...W]);
  });
});
