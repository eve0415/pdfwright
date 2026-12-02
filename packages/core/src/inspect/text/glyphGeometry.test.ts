import type { Quad } from '../../content/clip.ts';
import type { Matrix } from '../../content/matrix.ts';

import { expect, it } from 'vitest';

import { interpretPage } from '../../content/interpreter.ts';
import { IDENTITY } from '../../content/matrix.ts';
import { inOperationOf } from '../../testing/inOperation.ts';
import { streamBody } from '../../testing/pdfBuilder.ts';
import { textPdf } from '../../testing/textPdf.ts';

import { glyphGeometry } from './glyphGeometry.ts';

const verticalGlyph = textPdf({
  pages: [{ content: 'BT /V 1 Tf <002a> Tj ET', resources: '/Font<</V 101 0 R>>' }],
  objects: [
    { number: 101, body: '<</Type/Font/Subtype/Type0/BaseFont/Test/Encoding/Identity-V/DescendantFonts[102 0 R]>>' },
    {
      number: 102,
      body: '<</Type/Font/Subtype/CIDFontType2/BaseFont/Test/CIDSystemInfo<</Registry(Adobe)/Ordering(Identity)/Supplement 0>>/DW 870/W2[42[-1130 270 915]]>>',
    },
  ],
});

it.each<{ name: string; textMatrix: Matrix; expected: Quad }>([
  { name: 'identity', textMatrix: IDENTITY, expected: [-0.27, -1.13, 0.6, -1.13, 0.6, 0, -0.27, 0] },
  { name: 'scale', textMatrix: [2, 0, 0, 3, 0, 0], expected: [-0.54, -3.3899999999999997, 1.2, -3.3899999999999997, 1.2, 0, -0.54, 0] },
  { name: 'rotation', textMatrix: [0, 1, -1, 0, 0, 0], expected: [1.13, -0.27, 1.13, 0.6, 0, 0.6, 0, -0.27] },
  {
    name: 'skew',
    textMatrix: [0.69, -0.79, -10, 0.001, 139.56, 170.53],
    expected: [150.6737, 170.74217, 151.274, 170.05487, 139.974, 170.056, 139.3737, 170.7433],
  },
  {
    name: 'non-finite offset',
    textMatrix: [1, 0, 0, 1, 0, Infinity],
    expected: [Number.NaN, Infinity, Number.NaN, Infinity, Number.NaN, Infinity, Number.NaN, Infinity],
  },
])('maps all four advance-box corners ($name)', ({ textMatrix, expected }) => {
  const quads: Array<Quad> = [];
  inOperationOf(interpretPage)(verticalGlyph, 0, {
    text: ({ font, state, glyphs }) => {
      for (const { glyph } of glyphs) {
        quads.push(glyphGeometry(font, glyph, { state, textMatrix }).quad);
      }
    },
  });
  expect(quads.map(quad => quad.map((coordinate, index) => Object.is(coordinate, expected[index])))).toStrictEqual([expected.map(() => true)]);
});

it('marks an em thinner than half a unit as degenerate', () => {
  const thin = [0.5, 0.499];
  const seen: Array<boolean> = [];
  inOperationOf(interpretPage)(verticalGlyph, 0, {
    text: ({ font, state, glyphs }) => {
      for (const { glyph } of glyphs) {
        for (const width of thin) {
          seen.push(glyphGeometry(font, glyph, { state, textMatrix: [width, 0, 0, 1, 0, 0] }).degenerate);
        }
      }
    },
  });
  expect(seen).toStrictEqual([false, true]);
});

it('uses a Type 3 ink box up to 16 em tall and falls back for oversized or zero-area boxes', () => {
  // ISO 32000-1:2008, Table 113: d1 provides glyph-space bounds, which the font matrix maps to text space.
  const document = textPdf({
    pages: [{ content: 'BT /T 1 Tf (abc) Tj ET', resources: '/Font<</T 100 0 R>>' }],
    objects: [
      {
        number: 100,
        body: '<</Type/Font/Subtype/Type3/FontBBox[0 -250 1000 16001]/FontMatrix[.001 0 0 .001 0 0]/CharProcs<</a 101 0 R/b 102 0 R/c 103 0 R>>/Encoding<</Differences[97/a/b/c]>>/FirstChar 97/LastChar 99/Widths[1000 1000 1000]>>',
      },
      { number: 101, body: streamBody('', '1000 0 0 0 500 16000 d1 0 0 500 16000 re f') },
      { number: 102, body: streamBody('', '1000 0 0 0 500 16001 d1 0 0 500 16001 re f') },
      { number: 103, body: streamBody('', '1000 0 500 200 500 600 d1 0 w 500 200 m 500 600 l S') },
    ],
  });
  const cores: Array<Quad> = [];
  inOperationOf(interpretPage)(document, 0, {
    text: ({ font, state, glyphs }) => {
      for (const { glyph, textMatrix } of glyphs) {
        cores.push(glyphGeometry(font, glyph, { state, textMatrix }).core);
      }
    },
  });
  expect(cores).toStrictEqual([
    [0, 0, 0.5, 0, 0.5, 16, 0, 16],
    [1, 0, 2, 0, 2, 0.88, 1, 0.88],
    [2, -0.12, 3, -0.12, 3, 0.88, 2, 0.88],
  ]);
});
