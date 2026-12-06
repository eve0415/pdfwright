import type { RenderedPage, RenderPageOptions } from './renderPage.ts';

import { describe, expect, it } from 'vitest';

import { loadDocument } from '../document/loadDocument.ts';
import { ResourceLimitError } from '../error/resourceLimitError.ts';
import { streamBody } from '../testing/pdfBuilder.ts';
import { textPdfBytes } from '../testing/textPdf.ts';

import { renderPage } from './renderPage.ts';

// A form whose content is `content`, drawn twice by the page after the page's own `before`, so that what the form counts is counted at each draw; the page box is 4 by 3 points.
const drawnTwice = (before: string, content: string): Uint8Array =>
  textPdfBytes({
    pages: [{ content: `${before}/G Do /G Do`, resources: '/XObject<</G 100 0 R>>/Font<</F1 101 0 R>>', entries: '/CropBox[0 0 4 3]' }],
    objects: [
      { number: 100, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 4 3]/Resources<</Font<</F1 101 0 R>>>>', content) },
      { number: 101, body: '<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>' },
    ],
  });

const rendered = (bytes: Uint8Array, options: RenderPageOptions): RenderedPage =>
  renderPage(loadDocument(bytes), 0, { size: { kind: 'resolution', pixelsPerInch: 72 }, ...options });

// The red pixels of a render, row by row from the top, as `R` and `.`.
const red = ({ width, rgba }: RenderedPage): Array<string> => {
  const rows: Array<string> = [];
  for (let start = 0; start < rgba.length; start += width * 4) {
    let row = '';
    for (let index = start; index < start + width * 4; index += 4) {
      row += rgba[index] === 255 && rgba[index + 1] === 0 && rgba[index + 2] === 0 ? 'R' : '.';
    }
    rows.push(row);
  }
  return rows;
};

// What a render ends with: its red pixels, or the reason of the ResourceLimitError it throws.
const outcome = (bytes: Uint8Array, options: RenderPageOptions): Array<string> | string => {
  try {
    return red(rendered(bytes, options));
  } catch (error: unknown) {
    if (error instanceof ResourceLimitError) {
      return error.reason;
    }
    throw error;
  }
};

// The bottom left 2 by 2 points filled red.
const SQUARE = ['....', 'RR..', 'RR..'];

describe('the content limits a render takes', () => {
  // The page executes `1 0 0 rg` and two `Do`, and the form its `re` and `f` at each draw: 7 operations. The page's content is 20 bytes and the form's 12, lexed at each draw: 44 bytes.
  const square = drawnTwice('1 0 0 rg ', '0 0 2 2 re f');

  it('draws a page of 7 operations at maxOperations 7, counting the form at each draw, and ends it at 6 with ResourceLimitError max-operations', () => {
    expect([outcome(square, { maxOperations: 7 }), outcome(square, { maxOperations: 6 })]).toStrictEqual([SQUARE, 'max-operations']);
  });

  it('draws a page of 44 content bytes at maxContentBytes 44, counting the form at each draw, and ends it at 43 with ResourceLimitError max-content-bytes', () => {
    expect([outcome(square, { maxContentBytes: 44 }), outcome(square, { maxContentBytes: 43 })]).toStrictEqual([SQUARE, 'max-content-bytes']);
  });

  // The form shows three glyphs at each draw: 6 glyphs; the text is drawn off the page box, so only the square shows.
  const glyphs = drawnTwice('1 0 0 rg 0 0 2 2 re f ', 'BT /F1 10 Tf 10 10 Td (ABC) Tj ET');

  it('draws a page of 6 glyphs at maxGlyphs 6, counting the form at each draw, and ends it at 5 with ResourceLimitError max-glyphs', () => {
    expect([outcome(glyphs, { maxGlyphs: 6 }), outcome(glyphs, { maxGlyphs: 5 })]).toStrictEqual([SQUARE, 'max-glyphs']);
  });

  it.each(['maxOperations', 'maxContentBytes', 'maxGlyphs'])('reads a %s of null as absent, as the inspection entries do', name => {
    expect(outcome(glyphs, { [name]: null })).toStrictEqual(SQUARE);
  });
});
