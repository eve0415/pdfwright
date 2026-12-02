import type { Quad } from '../../content/clip.ts';
import type { Matrix } from '../../content/matrix.ts';

import { expect, it } from 'vitest';

import { interpretPage } from '../../content/interpreter.ts';
import { IDENTITY } from '../../content/matrix.ts';
import { inOperationOf } from '../../testing/inOperation.ts';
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
