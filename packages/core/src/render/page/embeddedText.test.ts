import type { SyntheticGlyph } from '../../testing/syntheticTrueType.ts';
import type { RenderedPage } from '../renderPage.ts';

import { describe, expect, it } from 'vitest';

import { loadDocument } from '../../document/loadDocument.ts';
import { createDocument } from '../../document/pdfDocument.ts';
import { rect } from '../../document/rect.ts';
import { embedFont } from '../../font/embed/embedFont.ts';
import { parseOpenTypeFont } from '../../font/fontFile/parseOpenTypeFont.ts';
import { pt } from '../../length/length.ts';
import { syntheticCff } from '../../testing/syntheticCff.ts';
import { syntheticTrueType } from '../../testing/syntheticTrueType.ts';
import { renderPage } from '../renderPage.ts';

// A 12 by 8 point page showing "A" at 10 points from (2, 1) in a font this library embeds from `program`, drawn at one pixel a point.
const shown = (program: Uint8Array): RenderedPage => {
  const document = createDocument();
  const font = embedFont(document, parseOpenTypeFont(program));
  document.addPage({ mediaBox: rect(pt(0), pt(0), pt(12), pt(8)) }).draw(content => {
    content.text(text => {
      text.font(font, 10);
      text.matrix(1, 0, 0, 1, 2, 1);
      text.show('A');
    });
  });
  return renderPage(loadDocument(document.save().toBytes()), 0, { size: { kind: 'resolution', pixelsPerInch: 72 } });
};

// The page's rows as `#` for an opaque black pixel and `.` for paper; any other pixel fails the test.
const rows = (page: RenderedPage): Array<string> =>
  Array.from({ length: page.height }, (_, row) =>
    Array.from({ length: page.width }, (_, column) => {
      const at = (row * page.width + column) * 4;
      const pixel = [...page.rgba.subarray(at, at + 4)].join(' ');
      if (pixel === '0 0 0 255') {
        return '#';
      }
      if (pixel === '255 255 255 255') {
        return '.';
      }
      throw new RangeError(`pixel ${String(column)}, ${String(row)} is ${pixel}`);
    }).join(''),
  );

const glyphs = (box: readonly [number, number, number, number]): ReadonlyArray<SyntheticGlyph> => [{ advance: 500 }, { advance: 1200, box }];

describe('text in fonts the writers embed', () => {
  it('draws a TrueType glyph at its device box', () => {
    // At 2,000 units to the em the box 200 0 1000 800 is 0.1 to 0.5 by 0 to 0.4 text space units (ISO 32000-1:2008, 9.4.4), so at 10 points from (2, 1) it covers x 3 to 7 and y 1 to 5, which on a page 8 high are columns 3 to 6 and rows 3 to 6.
    const page = shown(syntheticTrueType({ name: 'Embedded-TrueType', unitsPerEm: 2000, glyphs: glyphs([200, 0, 1000, 800]), characters: [[0x41, 1]] }));
    expect(page.warnings).toStrictEqual([]);
    expect(rows(page)).toStrictEqual([
      '............',
      '............',
      '............',
      '...####.....',
      '...####.....',
      '...####.....',
      '...####.....',
      '............',
    ]);
  });

  it('draws a CFF glyph at its device box', () => {
    // At 1,000 units to the em the box 200 100 600 300 is 0.2 to 0.6 by 0.1 to 0.3 text space units, so at 10 points from (2, 1) it covers x 4 to 8 and y 2 to 4: columns 4 to 7 and rows 4 and 5.
    const page = shown(syntheticCff({ name: 'Embedded-Cff', unitsPerEm: 1000, glyphs: glyphs([200, 100, 600, 300]), characters: [[0x41, 1]] }));
    expect(page.warnings).toStrictEqual([]);
    expect(rows(page)).toStrictEqual([
      '............',
      '............',
      '............',
      '............',
      '....####....',
      '....####....',
      '............',
      '............',
    ]);
  });
});
