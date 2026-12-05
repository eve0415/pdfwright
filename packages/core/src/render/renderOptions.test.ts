import { describe, expect, it } from 'vitest';

import { loadDocument } from '../document/loadDocument.ts';
import { InvalidArgumentError } from '../error/invalidArgumentError.ts';
import { textPdfBytes } from '../testing/textPdf.ts';

import { renderPage } from './renderPage.ts';

const document = loadDocument(textPdfBytes({ pages: [{ content: '1 0 0 rg 0 0 2 2 re f', entries: '/CropBox[0 0 4 3]' }] }));
const PPI_72 = { kind: 'resolution', pixelsPerInch: 72 } as const;

describe('renderPage options', () => {
  it.each([
    { name: 'null', value: null },
    { name: 'a function', value: () => undefined },
    { name: 'an object without cmap', value: {} },
    { name: 'an object whose cmap is not a function', value: { cmap: 'Adobe-Japan1' } },
  ])('refuses a cmapProvider that is $name, naming it', ({ value }) => {
    // @ts-expect-error -- a caller without type checking can pass any value.
    const render = (): unknown => renderPage(document, 0, { size: PPI_72, cmapProvider: value });
    expect(render).toThrow(InvalidArgumentError);
    expect(render).toThrow(/cmapProvider/u);
  });

  it('accepts a cmapProvider with a cmap function', () => {
    const page = renderPage(document, 0, { size: PPI_72, cmapProvider: { cmap: () => undefined } });
    expect([page.width, page.height, page.warnings]).toStrictEqual([4, 3, []]);
  });
});
