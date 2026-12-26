import { latin1Text, streamBody } from '../../testing/pdfBuilder.ts';
import { syntheticTrueType } from '../../testing/syntheticTrueType.ts';
import { textPdfBytes } from '../../testing/textPdf.ts';

// Glyph 1, a rectangle, is the glyph of the (3, 1) subtable's Q, and glyph 2, a clockwise contour with an off-curve point, is named Q_alt by the post table alone.
const program = (): Uint8Array =>
  syntheticTrueType({
    name: 'Alternates',
    glyphs: [
      { advance: 500 },
      { advance: 500, box: [40, 0, 460, 700] },
      {
        advance: 600,
        box: [0, 0, 600, 700],
        contours: [
          [
            [0, 0, true],
            [300, 700, false],
            [600, 0, true],
          ],
        ],
      },
    ],
    characters: [[0x51, 1]],
    post: { names: [0, 'Q', 'Q_alt'] },
  });

/** A page of 40 by 30 points that shows Q and then Q_alt of a nonsymbolic TrueType font, whose Encoding gives code 65 the name Q and code 66 the name Q_alt. */
export const postNamedGlyphPage = (): Uint8Array<ArrayBuffer> =>
  Uint8Array.from(
    textPdfBytes({
      pages: [{ content: '0 0 1 rg BT /F1 20 Tf 4 6 Td (AB) Tj ET', mediaBox: '0 0 40 30', resources: '/Font<</F1 10 0 R>>' }],
      objects: [
        {
          number: 10,
          body: '<</Type/Font/Subtype/TrueType/BaseFont/Alternates/Encoding<</Differences[65/Q/Q_alt]>>/FirstChar 65/LastChar 66/Widths[500 600]/FontDescriptor 11 0 R>>',
        },
        { number: 11, body: '<</Type/FontDescriptor/FontName/Alternates/Flags 32/Ascent 800/Descent -200/FontFile2 12 0 R>>' },
        { number: 12, body: streamBody('', latin1Text(program())) },
      ],
    }),
  );
