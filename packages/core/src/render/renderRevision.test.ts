import type { TestObject } from '@pdfwright/core/testing';

import { loadDocument } from '@pdfwright/core';
import { RENDER_REVISION, encodePng, renderPage } from '@pdfwright/core/render';
import { buildPdf, latin1Text, streamBody } from '@pdfwright/core/testing';
import { assert, expect, it } from 'vitest';

import { syntheticCffTable } from '../testing/syntheticCff.ts';
import { syntheticTrueType } from '../testing/syntheticTrueType.ts';

import expected from './renderRevisionHashes.json';

const revisionMessage = 'Raise RENDER_REVISION and record the new hashes when a change to rendered pixels or PNG bytes is intended.';
const expectedInputs = {
  fillRules: '8487a68e566ed519535437b9ad17f98ec448b0e3926ccf53459546de62dd1b81',
  strokes: 'c4b1cf936a592ba48d92e5bce96eaa8fa839d4eb3d65e58310c3e20696d765a9',
  clips: '8f77221744a48409aa659451091671efac6a9dceb13be05daa9b1c5115d3382a',
  trueTypeText: 'c1022f88cefc348dad4d3956acaf27c8a70c389eb24fba0b326ece7610150a7b',
  cffText: '635351b58ac581e77e56febdb793106e8fbeb99bb43419d2ad67cd00f5789300',
  type3Text: 'b276a52b1574ffc0835d755b5dd03e4a8e2891fc50d54bccfa6d5e3a2636c9a8',
  colourSpaces: 'cd71ca689e59cd801005a8aa175c68a71f36f20831885f47a29cdaa7add2379c',
  constantAlpha: '9221b1ddb9439fb261d0dd34545b873ab2555144717e14539f865416dbda5b88',
  rotatedPage: '3a3301511e40dae27883f92571c6c4aa404406aca72be5dc52d58502f1f6144e',
};

// Drawn at 144 pixels per inch, each point is two pixels; curves, slanted edges and coordinates off the half point fall inside pixels and are anti-aliased.
const PPI_144 = { kind: 'resolution', pixelsPerInch: 144 } as const;

// A one-page PDF: catalog 1, page tree 2, page 3 with content stream 4 and the further page entries `entries`, then `objects`.
const pagePdf = (entries: string, resources: string, content: string, objects: ReadonlyArray<TestObject> = []): Uint8Array<ArrayBuffer> =>
  buildPdf([
    {
      xref: 'classic',
      trailer: '/Root 1 0 R',
      objects: [
        { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
        { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
        { number: 3, body: `<</Type/Page/Parent 2 0 R${entries}/Resources<<${resources}>>/Contents 4 0 R>>` },
        { number: 4, body: streamBody('', content) },
        ...objects,
      ],
    },
  ]).bytes;

// A five-pointed star traced in one subpath, whose centre has winding number 2, and two squares wound the same way, one inside the other, also winding 2 inside the inner one.
const STAR = '10 2 m 15.9 19.1 l 1 8.6 l 19 8.6 l 4.1 19.1 l h';
const NESTED = '23 3 14 14 re 26 6 8 8 re';

// The star and squares filled under the nonzero rule above, which fills both centres, and under the even-odd rule below, which leaves them as holes (ISO 32000-1:2008, 8.5.3.3).
const fillRules = (): Uint8Array<ArrayBuffer> =>
  pagePdf('/MediaBox[0 0 40 44]', '', `q 1 0 0 1 0 22 cm 0.1 0.3 0.8 rg ${STAR} f ${NESTED} f Q 0.8 0.2 0.1 rg ${STAR} f* ${NESTED} f*`);

// Open polylines 3 points wide with a sharp corner, one for each cap style and join style, then a dashed curve and a rectangle stroked and filled.
const strokes = (): Uint8Array<ArrayBuffer> =>
  pagePdf(
    '/MediaBox[0 0 60 50]',
    '',
    [
      '3 w 0.1 0.2 0.7 RG 10 M',
      ...[0, 1, 2].map(
        style => `${String(style)} J ${String(style)} j ${String(4 + style * 19)} 6 m ${String(10 + style * 19)} 20 l ${String(16 + style * 19)} 8 l S`,
      ),
      '1.5 w 1 J 0 j [4 2 1 2] 1.5 d 0.7 0.1 0.3 RG 4 28 m 20 46 36 22 56 40 c S',
      '[] 0 d 0 j 2 w 0.9 0.8 0.1 rg 0.2 0.5 0.2 RG 40 26 14 9 re B',
    ].join(' '),
  );

// A TrueType font, object 10, whose descriptor 11 embeds a program as FontFile2 in object 12; Flags 32 makes it nonsymbolic, so codes select glyphs by name through the (3, 1) cmap subtable.
// Glyph A is a rectangle, B a clockwise contour with an off-curve point, and C a composite of A and B that overlap, where the winding number reaches 2.
const trueTypeFontObjects = (): ReadonlyArray<TestObject> => {
  const program = syntheticTrueType({
    name: 'Shapes',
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
      {
        advance: 900,
        box: [0, 0, 900, 700],
        components: [
          { glyph: 1, offset: [0, 0] },
          { glyph: 2, offset: [300, 0] },
        ],
      },
    ],
    characters: [
      [0x41, 1],
      [0x42, 2],
      [0x43, 3],
    ],
  });
  return [
    {
      number: 10,
      body: '<</Type/Font/Subtype/TrueType/BaseFont/Shapes/Encoding/WinAnsiEncoding/FirstChar 65/LastChar 67/Widths[500 600 900]/FontDescriptor 11 0 R>>',
    },
    { number: 11, body: '<</Type/FontDescriptor/FontName/Shapes/Flags 32/Ascent 800/Descent -200/FontFile2 12 0 R>>' },
    { number: 12, body: streamBody('', latin1Text(program)) },
  ];
};

// Inside a rectangular clip, a stripe of fills; inside a curved clip, a second stripe; and inside the clip of two TrueType glyphs in render mode 7, a third.
const clips = (): Uint8Array<ArrayBuffer> =>
  pagePdf(
    '/MediaBox[0 0 60 24]',
    '/Font<</F1 10 0 R>>',
    [
      'q 2.5 3 15 17.5 re W n 0.1 0.3 0.8 rg 0 0 60 24 re f 0.9 0.6 0.1 rg 0 0 60 10 re f Q',
      'q 30 3 m 37 3 39 8 39 12 c 39 18 34 21 30 21 c 24 21 21 17 21 12 c 21 6 25 3 30 3 c h W n 0.2 0.6 0.3 rg 0 0 60 24 re f 0.6 0.1 0.4 rg 0 12 60 12 re f Q',
      'q BT /F1 16 Tf 7 Tr 42 5 Td (AB) Tj ET 0.8 0.1 0.1 rg 0 0 60 24 re f 0.1 0.1 0.6 rg 0 0 52 12 re f Q',
    ].join(' '),
    trueTypeFontObjects(),
  );

// The TrueType glyphs filled on the upper line, and stroked and both filled and stroked on the lower, under a text matrix that skews them.
const trueTypeText = (): Uint8Array<ArrayBuffer> =>
  pagePdf(
    '/MediaBox[0 0 64 24]',
    '/Font<</F1 10 0 R>>',
    'BT 0.1 0.2 0.7 rg 0.7 0.1 0.2 RG 0.6 w /F1 14 Tf 1 0 0.3 1 3 13 Tm (ABC) Tj 1 Tr 0 -11 Td (A) Tj 2 Tr (B) Tj ET',
    trueTypeFontObjects(),
  );

// A CFF font whose glyphs A (SID 34) and B (SID 35) are rectangles, embedded as FontFile3 with Subtype Type1C, shown with horizontal scaling and character spacing.
const cffText = (): Uint8Array<ArrayBuffer> => {
  const program = syntheticCffTable({
    name: 'CffShapes',
    characters: [],
    glyphs: [{ advance: 0 }, { advance: 600, box: [50, 0, 550, 700], sid: 34 }, { advance: 500, box: [0, 100, 450, 600], sid: 35 }],
  }).bytes;
  return pagePdf('/MediaBox[0 0 50 20]', '/Font<</F1 10 0 R>>', 'BT 0.2 0.5 0.1 rg /F1 13 Tf 80 Tz 1.5 Tc 2.5 4.5 Td (ABBA) Tj ET', [
    {
      number: 10,
      body: '<</Type/Font/Subtype/Type1/BaseFont/CffShapes/Encoding/WinAnsiEncoding/FirstChar 65/LastChar 66/Widths[600 500]/FontDescriptor 11 0 R>>',
    },
    { number: 11, body: '<</Type/FontDescriptor/FontName/CffShapes/Flags 32/Ascent 800/Descent -200/FontFile3 12 0 R>>' },
    { number: 12, body: streamBody('/Subtype/Type1C', latin1Text(program)) },
  ]);
};

// A Type 3 font whose glyph a is set with d0 and paints in its own colour, and whose glyph b is set with d1 and paints in the text's fill colour (ISO 32000-1:2008, 9.6.5).
const type3Text = (): Uint8Array<ArrayBuffer> =>
  pagePdf('/MediaBox[0 0 44 20]', '/Font<</T3 10 0 R>>', 'BT 0.1 0.3 0.8 rg /T3 11 Tf 3 4 Td (abba) Tj ET', [
    {
      number: 10,
      body: '<</Type/Font/Subtype/Type3/FontBBox[0 0 1000 1000]/FontMatrix[0.001 0 0 0.001 0 0]/CharProcs<</a 11 0 R/b 12 0 R>>/Encoding<</Differences[97/a/b]>>/FirstChar 97/LastChar 98/Widths[900 800]/Resources<<>>>>',
    },
    { number: 11, body: streamBody('', '900 0 d0 0.8 0.4 0.1 rg 100 0 m 800 0 l 450 900 l h f') },
    { number: 12, body: streamBody('', '800 0 50 0 750 700 d1 50 0 700 700 re 200 150 400 400 re f*') },
  ]);

// Fills in DeviceCMYK, in an Indexed space over DeviceRGB, in a Separation space whose tint transform is a Type 2 function into DeviceCMYK, and in DeviceGray and DeviceRGB.
const colourSpaces = (): Uint8Array<ArrayBuffer> =>
  pagePdf(
    '/MediaBox[0 0 50 20]',
    '/ColorSpace<</IX[/Indexed/DeviceRGB 2<FF00001A80CC336619>]/Gold[/Separation/Gold/DeviceCMYK<</FunctionType 2/Domain[0 1]/C0[0 0 0 0]/C1[0 0.2 0.8 0.1]/N 1>>]>>',
    [
      '0.7 0.1 0.3 0.05 k 2 2 8 16 re f',
      '/IX cs 1 sc 11 2 8 7 re f 2 sc 11 11 8 7 re f',
      '/Gold cs 0.3 scn 20 2 8 7 re f 0.9 scn 20 11 8 7 re f',
      '0.35 g 30 2 8 16 re f 0.2 0.7 0.4 rg 40 2 8 16 re f',
    ].join(' '),
  );

// Constant alpha 0.3 for a fill over two opaque stripes and for a stroke across them (ISO 32000-1:2008, 11.6.4.4).
const constantAlpha = (): Uint8Array<ArrayBuffer> =>
  pagePdf(
    '/MediaBox[0 0 40 24]',
    '/ExtGState<</A<</ca 0.3/CA 0.3>>>>',
    '0.9 0.1 0.1 rg 0 4 40 6 re f 0.1 0.1 0.9 rg 0 14 40 6 re f /A gs 0.1 0.7 0.2 rg 6 2 18 20 re f 4 w 0.8 0.6 0 RG 2 22 m 38 2 l S',
  );

// A page rotated 90 degrees clockwise whose CropBox lies inside its MediaBox and whose UserUnit is 2, so each unit is two points (ISO 32000-1:2008, 7.7.3.3, Table 30, and 14.11.2).
// The marks sit in different corners, so a page turned the wrong way, or cropped to the wrong box, draws differently.
const rotatedPage = (): Uint8Array<ArrayBuffer> =>
  pagePdf(
    '/MediaBox[0 0 40 30]/CropBox[4 3 34 25]/Rotate 90/UserUnit 2',
    '',
    '0.9 0.9 0.8 rg 0 0 40 30 re f 0.8 0.1 0.1 rg 4 3 8 5 re f 0.1 0.2 0.8 rg 26 18 8 7 re f 0.1 0.6 0.2 rg 6 22 m 14 22 l 6 14 l h f',
  );

const sha256 = async (bytes: Uint8Array<ArrayBuffer> | Uint8ClampedArray<ArrayBuffer>): Promise<string> =>
  new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)).toHex();

it('pins the render revision and the pixels and PNG bytes of fixed pages', async () => {
  expect(RENDER_REVISION, 'Set expected.revision to RENDER_REVISION and record the hashes for it.').toBe(expected.revision);
  const inputs = {
    fillRules: fillRules(),
    strokes: strokes(),
    clips: clips(),
    trueTypeText: trueTypeText(),
    cffText: cffText(),
    type3Text: type3Text(),
    colourSpaces: colourSpaces(),
    constantAlpha: constantAlpha(),
    rotatedPage: rotatedPage(),
  };
  const inputHashes = Object.fromEntries(await Promise.all(Object.entries(inputs).map(async ([name, bytes]) => [name, await sha256(bytes)] as const)));
  assert.deepEqual(inputHashes, expectedInputs, 'An input fixture changed. Record its new hash and the resulting hashes at the same RENDER_REVISION.');
  const outputs = Object.fromEntries(
    await Promise.all(
      Object.entries(inputs).map(async ([name, bytes]) => {
        const page = renderPage(loadDocument(bytes), 0, { size: PPI_144 });
        // Each page is one that is drawn without approximation, so every pinned pixel is one the renderer claims to draw correctly.
        expect({ name, warnings: page.warnings }).toStrictEqual({ name, warnings: [] });
        return [name, { rgba: await sha256(page.rgba), png: await sha256(encodePng(page)) }] as const;
      }),
    ),
  );
  assert.deepEqual(outputs, expected.hashes, revisionMessage);
});
