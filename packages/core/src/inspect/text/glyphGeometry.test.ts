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
    text: ({ font, state, shown }) => {
      for (const glyph of shown.glyphs) {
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
    text: ({ font, state, shown }) => {
      for (const glyph of shown.glyphs) {
        for (const width of thin) {
          seen.push(glyphGeometry(font, glyph, { state, textMatrix: [width, 0, 0, 1, 0, 0] }).degenerate);
        }
      }
    },
  });
  expect(seen).toStrictEqual([false, true]);
});

it('measures the font size by a square root, which every runtime rounds alike', () => {
  // The vertical axis maps to (0.1, 0.4), whose length Math.hypot gives as 0.41231056256176607 on V8 and the correctly rounded square root as 0.4123105625617661.
  const sizes: Array<number> = [];
  inOperationOf(interpretPage)(verticalGlyph, 0, {
    text: ({ font, state, shown }) => {
      sizes.push(glyphGeometry(font, shown.glyphs[0], { state, textMatrix: [1, 0, 0.1, 0.4, 0, 0] }).fontSize);
    },
  });
  expect(sizes).toStrictEqual([0.4123105625617661]);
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
    text: ({ font, state, shown }) => {
      for (const [index, glyph] of shown.glyphs.entries()) {
        cores.push(glyphGeometry(font, glyph, { state, textMatrix: shown.textMatrices, at: 6 * index }).core);
      }
    },
  });
  expect(cores).toStrictEqual([
    [0, 0, 0.5, 0, 0.5, 16, 0, 16],
    [1, 0, 2, 0, 2, 0.88, 1, 0.88],
    [2, -0.12, 3, -0.12, 3, 0.88, 2, 0.88],
  ]);
});

it('maps the advance box between the glyph-space extent’s lowest and highest corners through a skewed font matrix', () => {
  // ISO 32000-1:2008, 9.6.5: a Type 3 glyph's d1 box, or the FontBBox where the d1 box has no area or the glyph uses d0, is mapped to text space by the FontMatrix, whose b and f entries move each corner's y differently, so that with b positive the lowest corner is the left bottom and the highest the right top, and with b negative the right bottom and the left top. A simple font maps its descent and ascent by the fixed thousandth matrix.
  const document = textPdf({
    pages: [{ content: 'BT /T 1 Tf (abc) Tj /U 1 Tf (a) Tj /S 1 Tf (A) Tj ET', resources: '/Font<</T 100 0 R/U 106 0 R/S 104 0 R>>' }],
    objects: [
      {
        number: 100,
        body: '<</Type/Font/Subtype/Type3/FontBBox[-100 -250 900 800]/FontMatrix[.001 .0003 -.0002 .0009 .01 .02]/CharProcs<</a 101 0 R/b 102 0 R/c 103 0 R>>/Encoding<</Differences[97/a/b/c]>>/FirstChar 97/LastChar 99/Widths[700 600 500]>>',
      },
      { number: 101, body: streamBody('', '700 0 -40 -60 650 710 d1 -40 -60 690 770 re f') },
      { number: 102, body: streamBody('', '600 0 0 0 600 0 d1') },
      { number: 103, body: streamBody('', '500 0 d0') },
      { number: 104, body: '<</Type/Font/Subtype/TrueType/BaseFont/Test/FirstChar 65/LastChar 65/Widths[600]/FontDescriptor 105 0 R>>' },
      {
        number: 105,
        body: '<</Type/FontDescriptor/FontName/Test/Flags 32/FontBBox[0 -213 1000 719]/ItalicAngle 0/Ascent 719/Descent -213/CapHeight 700/StemV 80>>',
      },
      {
        number: 106,
        body: '<</Type/Font/Subtype/Type3/FontBBox[-100 -250 900 800]/FontMatrix[.001 -.0003 .0002 .0009 0 -.02]/CharProcs<</a 101 0 R>>/Encoding<</Differences[97/a]>>/FirstChar 97/LastChar 97/Widths[700]>>',
      },
    ],
  });
  const quads: Array<Quad> = [];
  inOperationOf(interpretPage)(document, 0, {
    text: ({ font, state, shown }) => {
      for (const [index, glyph] of shown.glyphs.entries()) {
        quads.push(glyphGeometry(font, glyph, { state, textMatrix: shown.textMatrices, at: 6 * index }).quad);
      }
    },
  });
  expect(quads).toStrictEqual([
    [0, -0.046, 0.7000000000000001, -0.046, 0.7000000000000001, 0.854, 0, 0.854],
    [0.7000000000000001, -0.23500000000000001, 1.3, -0.23500000000000001, 1.3, 1.01, 0.7000000000000001, 1.01],
    [1.3, -0.23500000000000001, 1.8, -0.23500000000000001, 1.8, 1.01, 1.3, 1.01],
    [1.8, -0.26899999999999996, 2.5, -0.26899999999999996, 2.5, 0.631, 1.8, 0.631],
    [2.5, -0.213, 3.1, -0.213, 3.1, 0.719, 2.5, 0.719],
  ]);
});
