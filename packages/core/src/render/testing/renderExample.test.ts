import { describe, expect, it } from 'vitest';

import { decodePng, pngToRgba8 } from '../../png/decodePng.ts';
import { textPdfBytes } from '../../testing/textPdf.ts';

import { previewPage } from './renderExample.ts';

const PAPER = [255, 255, 255, 255];
const BLUE = [0, 51, 255, 255];

describe('readme render example', () => {
  it('renders a 2 by 2 point page at 144 pixels per inch and encodes every pixel', () => {
    // DeviceRGB 0 0.2 1 fills the lower right square point, which is the lower right 2 by 2 pixels of a 4 by 4 image, rows top to bottom.
    const input = textPdfBytes({ pages: [{ entries: '/CropBox[0 0 2 2]', content: '0 0.2 1 rg 1 0 1 1 re f' }] });
    const { png, warnings } = previewPage(input, 0);
    const decoded = decodePng(png);
    expect([decoded.width, decoded.height, decoded.colorType]).toStrictEqual([4, 4, 'rgb']);
    const paperRow = [PAPER, PAPER, PAPER, PAPER].flat();
    const inkedRow = [PAPER, PAPER, BLUE, BLUE].flat();
    expect([...pngToRgba8(decoded)]).toStrictEqual([...paperRow, ...paperRow, ...inkedRow, ...inkedRow]);
    expect(warnings).toStrictEqual([]);
  });

  it('returns the warnings of a page whose font has no program', () => {
    const input = textPdfBytes({
      pages: [{ entries: '/CropBox[0 0 2 2]', resources: '/Font<</F 100 0 R>>', content: 'BT /F 1 Tf 0 0 Td (A) Tj ET' }],
      objects: [{ number: 100, body: '<</Type/Font/Subtype/Type1/BaseFont/NotEmbedded>>' }],
    });
    const { warnings } = previewPage(input, 0);
    expect(warnings.map(({ kind, detail, reason }) => [kind, detail.startsWith('NotEmbedded: not-embedded:'), reason])).toStrictEqual([
      ['font-not-drawn', true, undefined],
    ]);
  });
});
