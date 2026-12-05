import type { RenderedPage, RenderPageOptions } from './renderPage.ts';

import { describe, expect, it } from 'vitest';

import { loadDocument } from '../document/loadDocument.ts';
import { InvalidArgumentError } from '../error/invalidArgumentError.ts';
import { latin1Text, streamBody } from '../testing/pdfBuilder.ts';
import { syntheticTrueType } from '../testing/syntheticTrueType.ts';
import { textPdfBytes } from '../testing/textPdf.ts';

import { renderPage } from './renderPage.ts';

// A TrueType program whose glyph for A is a box of 500 by 700 units.
const program = syntheticTrueType({
  name: 'Bound',
  glyphs: [{ advance: 500 }, { advance: 500, box: [0, 0, 500, 700] }],
  characters: [[0x41, 1]],
});

// What the program counts when its glyph for A is drawn: 1,024 bytes beside its data, and 72 bytes for each of the 2 segments of its (3, 1) cmap subtable.
const COUNTED = 1024 + program.length + 2 * 72;

// A page showing A in the embedded font at 40 points; Widths gives A 600, so a box is wider than the outline's 500.
const bytes = textPdfBytes({
  pages: [{ content: 'BT /F1 40 Tf 2 2 Td (A) Tj ET', resources: '/Font<</F1 10 0 R>>', entries: '/CropBox[0 0 40 40]' }],
  objects: [
    { number: 10, body: '<</Type/Font/Subtype/TrueType/BaseFont/Bound/Encoding/WinAnsiEncoding/FirstChar 65/LastChar 65/Widths[600]/FontDescriptor 11 0 R>>' },
    { number: 11, body: '<</Type/FontDescriptor/FontName/Bound/Flags 32/Ascent 800/Descent -200/FontFile2 12 0 R>>' },
    { number: 12, body: streamBody('', latin1Text(program)) },
  ],
});

const PPI_72 = { kind: 'resolution', pixelsPerInch: 72 } as const;

const rendered = (options: RenderPageOptions): RenderedPage => renderPage(loadDocument(bytes), 0, { size: PPI_72, ...options });

// The reason and argument of the InvalidArgumentError a render with maxFontBytes at `value` throws, or `drawn` when it returns.
const refused = (value: unknown): readonly [string | undefined, string | undefined] | 'drawn' => {
  try {
    // @ts-expect-error -- a caller without type checking can pass any value.
    rendered({ maxFontBytes: value });
    return 'drawn';
  } catch (error: unknown) {
    if (error instanceof InvalidArgumentError) {
      return [error.reason, error.argument];
    }
    throw error;
  }
};

describe('maxFontBytes', () => {
  it('draws the outline of a font whose program counts maxFontBytes, and boxes with font-not-drawn one byte under it', () => {
    const drawn = rendered({ maxFontBytes: COUNTED });
    expect(drawn.warnings).toStrictEqual([]);
    const boxed = rendered({ maxFontBytes: COUNTED - 1 });
    expect(boxed.warnings.map(({ kind, detail }) => [kind, detail.startsWith('Bound: ')])).toStrictEqual([['font-not-drawn', true]]);
    expect(boxed.rgba).not.toStrictEqual(drawn.rgba);
    expect(rendered({}).rgba).toStrictEqual(drawn.rgba);
  });

  it('draws boxes for every embedded program at 0, and outlines at the largest safe integer', () => {
    expect(rendered({ maxFontBytes: 0 }).rgba).toStrictEqual(rendered({ maxFontBytes: COUNTED - 1 }).rgba);
    expect(rendered({ maxFontBytes: Number.MAX_SAFE_INTEGER })).toStrictEqual(rendered({ maxFontBytes: COUNTED }));
  });

  it('refuses a value that is not a non-negative safe integer, null among them, naming it', () => {
    const values = [
      -1,
      -Number.MAX_SAFE_INTEGER,
      0.5,
      1.5,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      2 ** 53,
      Number.MAX_VALUE,
      '10',
      [10],
      true,
      null,
    ];
    expect(values.map(value => refused(value))).toStrictEqual(values.map(() => ['render-options', 'options.maxFontBytes']));
  });
});
