import type { FontProvider, ResampleRowsOptions, SubsampleRowsOptions } from '@pdfwright/core/render';
import type { TestObject } from '@pdfwright/core/testing';

import { loadDocument } from '@pdfwright/core';
import { deflateZlib } from '@pdfwright/core/codec';
import { RENDER_REVISION, encodePng, renderPage, resampleRows, subsampleRows } from '@pdfwright/core/render';
import { buildPdf, latin1Bytes, latin1Text, streamBody } from '@pdfwright/core/testing';
import { assert, expect, it } from 'vitest';

import displayP3Bytes from '../../../../tests/fixtures/icc/DisplayP3-v4.icc?icc-bytes';
import { largeCidPage } from '../font/testing/largeCidPage.ts';
import { nonFiniteOutlinePage } from '../font/testing/nonFiniteOutlinePage.ts';
import { postNamedGlyphPage } from '../font/testing/postNamedGlyphPage.ts';
import { cmapTable, format4 } from '../font/trueType/cmapTableFixture.ts';
import { findTable } from '../font/trueType/sfnt.ts';
import { gammaCurveTag, iccProfileBytes, lut16Tag, parametricCurveTag, rgbProfileWithCurve, withMalformedCopyright } from '../testing/iccProfileBytes.ts';
import { AC_EOB, DC_CATEGORIES, dcBits, dcJpeg, entropyBytes, Q_EIGHT, segment, sof, sos } from '../testing/jpegFixture.ts';
import { syntheticCff, syntheticCffTable } from '../testing/syntheticCff.ts';
import { syntheticSfnt, syntheticTrueType } from '../testing/syntheticTrueType.ts';

import expected from './renderRevisionHashes.json';

const revisionMessage = 'Raise RENDER_REVISION and record the new hashes when a change to rendered pixels or PNG bytes is intended.';
const expectedInputs = {
  fillRules: '8487a68e566ed519535437b9ad17f98ec448b0e3926ccf53459546de62dd1b81',
  strokes: 'c4b1cf936a592ba48d92e5bce96eaa8fa839d4eb3d65e58310c3e20696d765a9',
  thinStrokes: '8d923ae6b2d482ca048f796262ff45db8cd0bd5375979fd3a63bfc3955dbf7a7',
  tightCurves: 'b874353f755cef672fd8408ffadf004b6907e2bf373105105b4725278146fb6e',
  clips: '8f77221744a48409aa659451091671efac6a9dceb13be05daa9b1c5115d3382a',
  trueTypeText: 'c1022f88cefc348dad4d3956acaf27c8a70c389eb24fba0b326ece7610150a7b',
  pastCidWidths: '235ec6942b6f3655d28c0bad62e4bdf7fd5caefb38b390ea6430970db35a09a5',
  largeCidWidths: '8b60daca41be0b15c385bec450dee388454954cd679a14734d6fa484593cb746',
  largeCidVerticalMetrics: '9a0413da156a29e3bf60f663a9ed7c00defd683c4fee4fdbf31567d4042ad564',
  cffText: '635351b58ac581e77e56febdb793106e8fbeb99bb43419d2ad67cd00f5789300',
  type3Text: 'b276a52b1574ffc0835d755b5dd03e4a8e2891fc50d54bccfa6d5e3a2636c9a8',
  colourSpaces: 'cd71ca689e59cd801005a8aa175c68a71f36f20831885f47a29cdaa7add2379c',
  constantAlpha: '9221b1ddb9439fb261d0dd34545b873ab2555144717e14539f865416dbda5b88',
  rotatedPage: '3a3301511e40dae27883f92571c6c4aa404406aca72be5dc52d58502f1f6144e',
  rgbSoftMask: '9763daf6e87a4436f73c311c9c5f3bcd564770e9fe1a07b806899a2664c596ac',
  cmykImage: '68e38e40c0ceea24523189e00a32932fa272858c67204ef50935a03836e72e0e',
  indexedImage: '813ee7842dccf6c64695b7650b1055933c825d76767290532441c4c22b28fd1b',
  spotSoftMask: 'c89155d322fdd68480b605df0b22e295a4619233a6f1bab332cccb913d53aa08',
  stencilMask: '07fd5948ab67bf84816b2966e5954a254f7c445950e6bb253000332b2a3acfad',
  sixteenBit: '91c40cd8aad269b6109aec2b7a7b1f87bedd0c3dc2ed21fff200fca3435ace55',
  jpegImage: 'af135fe0d54800421413319e2e897c57827260e933b4976bd8dcde77c61ecab8',
  unendedJpeg: 'fc27515a36131d7d67e1a10b2531fba70d7eaf48f74766707b963961dc86b169',
  groupAlpha: '2ecdc7cd23009cd320e5dfc2e885369413d509485751252b73dcbccaa58eaced',
  nestedGroups: '1cba8ff383d1e00fafb3b81a4f7a967db265251ae72800f21a3632d09df71159',
  luminosityMask: '21844219851e6dc8f79527d5edd699fe354aa9473bbd8252e28dc7ef70c4c29f',
  alphaMask: '9800823a2bcdd53e1befe7867fc5822a9d262f5a033b38d624aa39eaf2f5071b',
  maskedImages: '5931924cefe0ca29030465e15ec13879b979307b0a820d523cd95380d5dd3123',
  textClipOutlines: '8a46824c706962ced1091cbd2a8310e5dcc23831c3513c3fe0075f9ebf586c70',
  sharedProfile: '6a068fce562b0f1b823011b5750f3d8f5373132cd26566a69f5af4a987764516',
  defaultSpaceForms: 'f3fda43f94eaea21105d7b24c1f560572cda0d4a73bc18f724d107ecac1f6395',
  editedPlain: '9576131ef58ed2340277f10b17e9861b72638e30ef001cd1a2727de292aae725',
  editedPlainAgain: '08b3547b7e9b2738003666f9a841cc3b03309265873e87c4e914b63d52e03f69',
  editedSaved: 'ebd71e50ba026f88e4500a179755e2cc0c018fa5747304a46d9aa0ee731d7867',
  editedSavedAgain: '85fc32ad1b6977c63c944c3f226dfee3a1cf2af2c03126fc477717cdb2b78726',
  editedReleased: '2d2c0fea6796308227591612ad711b11d93ae3ca19e1e1050ff942e9a5aa57d2',
  editedProviderFlags: '23b9db146405e9b9524b52de238a10dfd01363abf624cad83635892551dffd16',
  editedProviderProgram: '5a6f03eabc1ba704b104a2faf423055523ed97bc6c8dea8534f61c221db6a1cc',
  editedProviderOrdering: 'e09a462d7cabf5084c9790134c81319918c1803cff47a53efc7df10b6f43a5cd',
  maskPageEdge: '1b0827cbfbf5c441c946da3c010c83b2bf4d74ad6fd23b80a6df7b93c2ac3f89',
  addedPastListed: '133e4606be9c339d766f1289e5811e26f354dd93316cf8d9393375d97ad9c61a',
  blendModes: 'ee9d7d83d0f8b4bbd80d100e882aa6557684ec64d2c1d38fecfb033451a2f5f9',
  nonIsolatedBlend: '22b69ea6cc562911b87940f92b28628092c5efe0256e8d8f96196b6ae5109ecc',
  ascii85PastLimit: 'd317eb499177712c8e17a732f2cd7c5fde1d8e3ab139c709ac58b192670ea815',
  shadings: 'd807cf0dd2ce0624bab02a58b5b91ed03014b1738b916c6127216cb2277900ab',
  meshShadings: '261f374c1e11f325e164d48cc34a3fc79c4d2676d1532d6eb01a18582c349ba8',
  shadingPatterns: '70c8a59e9e169877d88f59514a5ea54997486fca85b7dd41ae62a6e5daf56b45',
  tilingPatterns: 'dcb6d11c2b7a89a69e7f8c91bf70bebc00eab6dbce56e7a0cea887bd03b7811c',
  tintFunctions: '648c821e20b225d834b73a826697d77915352e7dc8f663fe7550c97856f04a70',
  inlineImageEnds: '4abebb1256d3234c01ffa1bfb944851bbbcf1e56d25301a227b72304a10b4293',
  indirectPatternFamily: '2ec970a482f45ed8bac8297f703979079ba8c147d78d0c9ef543951608a6fcaa',
  providedSymbol: '7715d9c177eeeb2f043469c13f937c76e2abb92e1d4f3a13d5b2a93d216d6683',
  profileCurves: '670c07f6eee8c95cc1a09647cadec2d06ed7a68b3d8cc44972a70fbd5560af59',
  nonFiniteOutlines: '8ec8b8a794fe055242189938f062795b921773db1b970293671144f14eed80c2',
  damagedStreams: '65a5d32fee1ec1667ec072c9c433fb02dac9e15951e3e83925af6bc5c6e102dd',
  irregularFonts: '4e546e427631b58c63b5640b3aa8e7a39d7a7f73ac338adf99fd0b66a0432df9',
  partlyReadFonts: '0bca2a73f501f9f9bbbb03c21166c16ba2736a9909d85c13b6bd8441a50554cb',
  postNamedGlyph: '5941f8237fc1494a2233deefd500fac5704a97abed7b5798919c8d2d0f87a679',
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

// Strokes thinner than a device pixel, each drawn one pixel across at least: a slanted line of 0.001 point, a rectangle of width 0, a dashed circle of 0.001 point with round caps, and under a matrix that scales x by 100 and y by 0.1 two lines of width 0.05, whose pen is 5 points across along x and 0.005 along y, so that it is widened along y only: the line running along x is one pixel thick and the line running along y 5 points thick.
const thinStrokes = (): Uint8Array<ArrayBuffer> =>
  pagePdf(
    '/MediaBox[0 0 60 44]',
    '',
    [
      '0.1 0.2 0.7 RG 0.001 w 4 4 m 56 8 l S',
      '0 w 0.7 0.1 0.3 RG 4 12 20 8 re S',
      '0.001 w 1 J [3 2] 0 d 0.1 0.5 0.2 RG 51 18 m 51 21.9 47.9 25 44 25 c 40.1 25 37 21.9 37 18 c 37 14.1 40.1 11 44 11 c 47.9 11 51 14.1 51 18 c S',
      'q 100 0 0 0.1 0 0 cm [] 0 d 0 J 0.05 w 0.9 0.5 0.1 RG 0.06 300 m 0.4 300 l S 0.5 320 m 0.5 400 l S Q',
    ].join(' '),
  );

// Mitered strokes 9 points wide of a curve that turns almost on the spot, open, closed and dashed with butt caps, and of a cusp at half scale, whose vertices inside each curve connect without a join (ISO 32000-1:2008, 8.4.3.4 and 8.5.3.2).
const tightCurves = (): Uint8Array<ArrayBuffer> =>
  pagePdf(
    '/MediaBox[0 0 150 65]',
    '',
    [
      '9 w 0 j 0.1 0.2 0.7 RG',
      'q 1 0 0 1 -60 -25 cm 80 80 m 70 30 80 30 70 60 c S Q',
      'q 1 0 0 1 -30 -25 cm 80 80 m 70 30 80 30 70 60 c h S Q',
      'q 1 0 0 1 0 -25 cm [30 4] 0 d 80 80 m 70 30 80 30 70 60 c S Q',
      'q 0.5 0 0 0.5 80 5 cm [] 0 d 30 20 m 130 110 30 110 130 20 c S Q',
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

// A Type 0 font whose embedded CMap selects CID 1, glyph 1, a rectangle, with <0002>, CID 65,535 with <0003> and CID 65,536 with <0001>; CIDToGIDMap Identity gives the last two glyph 0, which is empty.
// W lists CIDs 65,535 and 65,536 in one c [ … ] group, but 65,535 is the largest CID (ISO 32000-1:2008, Annex C, Table C.1), so CID 65,536 advances by DW, 500, rather than by 1800, and the third rectangle lands one em after the second.
const pastCidWidths = (): Uint8Array<ArrayBuffer> => {
  const program = syntheticTrueType({ name: 'PastCid', glyphs: [{ advance: 500 }, { advance: 500, box: [40, 0, 460, 700] }], characters: [[0x41, 1]] });
  return pagePdf('/MediaBox[0 0 64 16]', '/Font<</F1 10 0 R>>', 'BT 0.1 0.2 0.7 rg /F1 14 Tf 3 3 Td <00020003000200010002> Tj ET', [
    { number: 10, body: '<</Type/Font/Subtype/Type0/BaseFont/PastCid/Encoding 14 0 R/DescendantFonts[11 0 R]>>' },
    {
      number: 11,
      body: '<</Type/Font/Subtype/CIDFontType2/BaseFont/PastCid/CIDSystemInfo<</Registry(Adobe)/Ordering(Identity)/Supplement 0>>/FontDescriptor 12 0 R/DW 500/W[65535[700 1800]]/CIDToGIDMap/Identity>>',
    },
    { number: 12, body: '<</Type/FontDescriptor/FontName/PastCid/Flags 4/Ascent 800/Descent -200/FontFile2 13 0 R>>' },
    { number: 13, body: streamBody('', latin1Text(program)) },
    {
      number: 14,
      body: streamBody('/Type/CMap', '1 begincodespacerange <0000> <FFFF> endcodespacerange 3 begincidchar <0001> 65536 <0002> 1 <0003> 65535 endcidchar'),
    },
  ]);
};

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

// A CFF program fontProvider gives for Symbol, whose glyphs alpha, beta, gamma, delta and pi its own built-in encoding gives codes 0x70, 0x67, 0x64, 0x62 and 0x61, none the code the Symbol encoding gives it.
const PROVIDED_SYMBOL = syntheticCffTable({
  name: 'ProvidedSymbol',
  characters: [],
  glyphs: [
    { advance: 0 },
    { advance: 600, box: [50, 0, 550, 450], name: 'alpha' },
    { advance: 600, box: [100, -200, 450, 700], name: 'beta' },
    { advance: 400, box: [0, -200, 400, 450], name: 'gamma' },
    { advance: 500, box: [50, 0, 450, 700], name: 'delta' },
    { advance: 500, box: [0, 0, 500, 450], name: 'pi' },
  ],
  keying: { kind: 'name', encoding: [0x70, 0x67, 0x64, 0x62, 0x61] },
}).bytes;

// Symbol with no program and no Encoding, its glyphs drawn from PROVIDED_SYMBOL by the names the Symbol encoding gives the codes shown (ISO 32000-1:2008, 9.6.6.2 and Annex D.5).
const providedSymbol = (): Uint8Array<ArrayBuffer> =>
  pagePdf('/MediaBox[0 0 40 20]', '/Font<</F 10 0 R>>', 'BT 0.1 0.2 0.6 rg /F 12 Tf 2.5 5.5 Td (abgdp) Tj ET', [
    { number: 10, body: '<</Type/Font/Subtype/Type1/BaseFont/Symbol>>' },
  ]);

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

// An image XObject numbered `number` with `dictionary` beside Type and Subtype, holding `data` unfiltered.
const imageObject = (number: number, dictionary: string, data: ReadonlyArray<number> | Uint8Array): TestObject => ({
  number,
  body: streamBody(`/Type/XObject/Subtype/Image${dictionary}`, latin1Text(Uint8Array.from(data))),
});

// The same, its data compressed with FlateDecode.
const flateImage = (number: number, dictionary: string, data: ReadonlyArray<number>): TestObject => ({
  number,
  body: streamBody(`/Type/XObject/Subtype/Image${dictionary}/Filter/FlateDecode`, latin1Text(deflateZlib(Uint8Array.from(data)))),
});

// `count` samples that rise by `step` modulo 256 from `start`, so that no two neighbours, rows or halves are alike and none is symmetric about mid-grey.
const ramp = (count: number, step: number, start: number): Array<number> => Array.from({ length: count }, (_, index) => (index * step + start) % 256);

// A Flate DeviceRGB image of 6 by 4 samples with an SMask of its size (ISO 32000-1:2008, 11.6.5.3), drawn enlarged over a blue stripe that its alpha lets through.
const rgbSoftMask = (): Uint8Array<ArrayBuffer> =>
  pagePdf('/MediaBox[0 0 40 24]', '/XObject<</Im 10 0 R>>', '0.2 0.3 0.9 rg 0 0 40 12 re f q 32 0 0 18 4 3 cm /Im Do Q', [
    flateImage(10, '/Width 6/Height 4/ColorSpace/DeviceRGB/BitsPerComponent 8/SMask 11 0 R', ramp(72, 37, 11)),
    flateImage(11, '/Width 6/Height 4/ColorSpace/DeviceGray/BitsPerComponent 8', ramp(24, 71, 40)),
  ]);

// A Flate DeviceCMYK image of 5 by 3 samples, converted through the built-in default CMYK profile.
const cmykImage = (): Uint8Array<ArrayBuffer> =>
  pagePdf('/MediaBox[0 0 36 20]', '/XObject<</Im 10 0 R>>', 'q 30 0 0 14 3 3 cm /Im Do Q', [
    flateImage(10, '/Width 5/Height 3/ColorSpace/DeviceCMYK/BitsPerComponent 8', ramp(60, 53, 19)),
  ]);

// An image of 7 by 3 two-bit indices into an Indexed space of four DeviceRGB colours (8.6.6.3), each row packed into two bytes.
const indexedImage = (): Uint8Array<ArrayBuffer> => {
  const rows = [
    [0, 1, 2, 3, 3, 1, 0],
    [2, 2, 0, 1, 3, 0, 1],
    [3, 0, 1, 1, 2, 3, 2],
  ];
  const packed = rows.flatMap(row => {
    const bits = row
      .map(index => index.toString(2).padStart(2, '0'))
      .join('')
      .padEnd(16, '0');
    return [Number.parseInt(bits.slice(0, 8), 2), Number.parseInt(bits.slice(8), 2)];
  });
  return pagePdf('/MediaBox[0 0 36 20]', '/XObject<</Im 10 0 R>>', 'q 28 0 0 12 4 4 cm /Im Do Q', [
    imageObject(10, '/Width 7/Height 3/ColorSpace[/Indexed/DeviceRGB 3<E01A1A2AB04D1F3FA0F2D21C>]/BitsPerComponent 2', packed),
  ]);
};

// A Separation image of 5 by 4 samples whose tint transform is a Type 2 function into DeviceCMYK, with an SMask of 3 by 2 samples, another size, which is reduced onto a grid of its own, drawn over a green stripe.
const spotSoftMask = (): Uint8Array<ArrayBuffer> =>
  pagePdf('/MediaBox[0 0 36 22]', '/XObject<</Im 10 0 R>>', '0.1 0.6 0.2 rg 0 11 36 11 re f q 30 0 0 16 3 3 cm /Im Do Q', [
    flateImage(
      10,
      '/Width 5/Height 4/ColorSpace[/Separation/Gold/DeviceCMYK<</FunctionType 2/Domain[0 1]/C0[0 0 0 0]/C1[0 0.2 0.8 0.1]/N 1>>]/BitsPerComponent 8/SMask 11 0 R',
      ramp(20, 47, 30),
    ),
    flateImage(11, '/Width 3/Height 2/ColorSpace/DeviceGray/BitsPerComponent 8', [255, 160, 40, 90, 220, 10]),
  ]);

// A stencil mask of 9 by 5 one-bit samples, each row packed into two bytes, painting the fill colour where a sample is 0 (8.9.6.2): a frame open on its right whose rows all differ.
const stencilMask = (): Uint8Array<ArrayBuffer> => {
  const rows = ['000000000', '011111110', '011100000', '011111101', '000000011'];
  const packed = rows.flatMap(row => {
    const bits = row.padEnd(16, '1');
    return [Number.parseInt(bits.slice(0, 8), 2), Number.parseInt(bits.slice(8), 2)];
  });
  return pagePdf('/MediaBox[0 0 36 22]', '/XObject<</Im 10 0 R>>', '0.8 0.2 0.1 rg q 27 0 0 15 4 3 cm /Im Do Q', [
    imageObject(10, '/Width 9/Height 5/ImageMask true/BitsPerComponent 1', packed),
  ]);
};

// A Flate DeviceRGB image of 4 by 3 samples of 16 bits, each big-endian (8.9.5.2).
const sixteenBit = (): Uint8Array<ArrayBuffer> =>
  pagePdf('/MediaBox[0 0 40 24]', '/XObject<</Im 10 0 R>>', 'q 32 0 0 18 4 3 cm /Im Do Q', [
    flateImage(
      10,
      '/Width 4/Height 3/ColorSpace/DeviceRGB/BitsPerComponent 16',
      Array.from({ length: 36 }, (_, index) => (index * 7919 + 1234) % 65_536).flatMap(sample => [sample >> 8, sample & 255]),
    ),
  ]);

// A baseline grey JPEG of 24 by 16 samples in six data units whose DC differences make them 148, 113, 125 over 155, 105, 114 (ITU-T T.81 (1992), F.1.2.1).
const jpegImage = (): Uint8Array<ArrayBuffer> =>
  pagePdf('/MediaBox[0 0 40 28]', '/XObject<</Im 10 0 R>>', 'q 36 0 0 24 2 2 cm /Im Do Q', [
    imageObject(
      10,
      '/Width 24/Height 16/ColorSpace/DeviceGray/BitsPerComponent 8/Filter/DCTDecode',
      dcJpeg({ width: 24, height: 16, differences: [20, -35, 12, 30, -50, 9] }),
    ),
  ]);

// The data units of jpegImage as a progressive JPEG in a DC scan and an AC scan whose blocks each hold only an end of block, with a comment after the scans and no EOI marker (ITU-T T.81 (1992), B.2.1, G.1.2.1 and G.1.2.2).
const unendedJpeg = (): Uint8Array<ArrayBuffer> =>
  pagePdf('/MediaBox[0 0 40 28]', '/XObject<</Im 10 0 R>>', 'q 36 0 0 24 2 2 cm /Im Do Q', [
    imageObject(
      10,
      '/Width 24/Height 16/ColorSpace/DeviceGray/BitsPerComponent 8/Filter/DCTDecode',
      Uint8Array.of(
        0xff,
        0xd8,
        ...Q_EIGHT,
        ...DC_CATEGORIES,
        ...AC_EOB,
        ...sof({ height: 16, width: 24, components: [[1, 0x11, 0]], marker: 0xc2 }),
        ...sos([[1, 0x00]], [0, 0, 0]),
        ...entropyBytes([20, -35, 12, 30, -50, 9].map(dcBits).join('')),
        ...sos([[1, 0x00]], [1, 63, 0]),
        ...entropyBytes('000000'),
        ...segment(0xfe, [0]),
      ),
    ),
  ]);

// A DeviceGray image of one sample behind ASCIIHexDecode and ASCII85Decode, over a light fill: the hexadecimal text gives !!~>, a final ASCII85 group of one byte, 0, and its end, then 200 spaces and G, which is not a hexadecimal digit (ISO 32000-1:2008, 7.4.2 and 7.4.3). Drawn under a maxDecodedBytes of 100, which the ASCIIHexDecode output passes before its error.
const ascii85PastLimit = (): Uint8Array<ArrayBuffer> =>
  pagePdf('/MediaBox[0 0 12 12]', '/XObject<</Im 10 0 R>>', '0.8 g 0 0 12 12 re f q 8 0 0 8 2 2 cm /Im Do Q', [
    imageObject(
      10,
      '/Width 1/Height 1/ColorSpace/DeviceGray/BitsPerComponent 8/Filter[/ASCIIHexDecode/ASCII85Decode]',
      latin1Bytes(`${[...latin1Bytes(`!!~>${' '.repeat(200)}`)].map(byte => byte.toString(16)).join('')}G`),
    ),
  ]);

// A transparency group form numbered `number` over `box`, drawing `content`, with the further group entries `group` and form entries `entries`.
const groupForm = (number: number, box: string, content: string, group = '', entries = ''): TestObject => ({
  number,
  body: streamBody(`/Type/XObject/Subtype/Form/BBox[${box}]/Group<</S/Transparency${group}>>${entries}`, content),
});

// A red and a blue rectangle that overlap, inside a group drawn at ca 0.3 over a green stripe: the group is composited as a unit, so the blue hides the red where they overlap before the pair is made transparent (ISO 32000-1:2008, 11.4.8, 11.6.6).
const groupAlpha = (): Uint8Array<ArrayBuffer> =>
  pagePdf('/MediaBox[0 0 40 24]', '/ExtGState<</Third<</ca 0.3>>>>/XObject<</Fm 10 0 R>>', '0.1 0.7 0.2 rg 0 8 40 8 re f /Third gs /Fm Do', [
    groupForm(10, '0 0 40 24', '1 0 0 rg 4 4 18 14 re f 0 0 1 rg 14 7 20 13.5 re f 0.9 0.6 0 rg 30 2 m 38 2 l 34 9 l h f'),
  ]);

// A group at ca 0.6 holding a fill, a group at ca 0.5 whose two fills overlap, and a group at alpha 1, drawn directly, whose fill overlaps the others, over two opaque stripes (11.4.8).
const nestedGroups = (): Uint8Array<ArrayBuffer> =>
  pagePdf(
    '/MediaBox[0 0 40 28]',
    '/ExtGState<</Outer<</ca 0.6>>>>/XObject<</Fm 10 0 R>>',
    '0.9 0.8 0.2 rg 0 4 40 8 re f 0.2 0.3 0.8 rg 0 16 40 8 re f /Outer gs /Fm Do',
    [
      groupForm(
        10,
        '0 0 40 28',
        '0.8 0.1 0.1 rg 2 2 16 24 re f q /Half gs /Inner Do Q /Opaque Do',
        '',
        '/Resources<</ExtGState<</Half<</ca 0.5>>>>/XObject<</Inner 11 0 R/Opaque 12 0 R>>>>',
      ),
      groupForm(11, '10 6 36 24', '0.1 0.6 0.3 rg 10 6 16 12 re f 0.5 0.1 0.7 rg 18 12 18 12 re f'),
      groupForm(12, '0 0 40 28', '0 0 0 rg 24 1 m 39 1 l 31.5 15 l h f'),
    ],
  );

// A luminosity soft mask whose DeviceRGB group, over a BBox smaller than the page, fills greys and a curve over its backdrop BC, read through a Type 2 transfer function, masking a red fill and a blue stroke over a pale fill; outside the BBox the mask is the transfer function of BC's luminosity (11.6.5.2).
const luminosityMask = (): Uint8Array<ArrayBuffer> =>
  pagePdf(
    '/MediaBox[0 0 40 28]',
    '/ExtGState<</Lm<</SMask<</S/Luminosity/G 10 0 R/BC[0.2 0.3 0.1]/TR 11 0 R>>>>>>',
    '0.95 0.95 0.85 rg 0 0 40 28 re f /Lm gs 0.9 0.1 0.1 rg 2 2 36 24 re f 3 w 0.1 0.2 0.9 RG 1 14 m 39 14 l S',
    [
      groupForm(
        10,
        '6 4 34 24',
        '0.9 0.9 0.9 rg 8 6 10 16 re f 0.5 0.6 0.4 rg 20 6 12 8 re f 1 1 1 rg 26 23 m 33 23 33 15 26 15 c 19 15 19 23 26 23 c f',
        '/CS/DeviceRGB',
      ),
      { number: 11, body: '<</FunctionType 2/Domain[0 1]/C0[0.1]/C1[0.95]/N 1>>' },
    ],
  );

// An alpha soft mask whose group fills at three alphas and strokes a curve, masking a fill and a stroke over two opaque stripes (11.6.5.2).
const alphaMask = (): Uint8Array<ArrayBuffer> =>
  pagePdf(
    '/MediaBox[0 0 40 28]',
    '/ExtGState<</Am<</SMask<</S/Alpha/G 10 0 R>>>>>>',
    '0.2 0.6 0.3 rg 0 4 40 8 re f 0.8 0.8 0.2 rg 0 16 40 8 re f /Am gs 0.7 0.1 0.6 rg 2 2 36 24 re f 4 w 0.1 0.1 0.8 RG 2 26 m 38 2 l S',
    [
      groupForm(
        10,
        '0 0 40 28',
        '0 g 2 2 12 24 re f /Mid gs 14 2 12 24 re f /Low gs 26 2 12 24 re f 2 w 4 20 m 14 30 26 -4 36 20 c S',
        '',
        '/Resources<</ExtGState<</Mid<</ca 0.55>>/Low<</ca 0.2>>>>>>',
      ),
    ],
  );

// The layer pattern Illustrator writes: a non-isolated, non-knockout group at ca 0.6 under a luminosity mask whose DeviceGray group draws a DeviceGray image, holding a DeviceRGB image and a DeviceGray image that overlap, each with an SMask of its size, on a page whose group is DeviceRGB (11.6.5.2, 11.6.5.3).
const maskedImages = (): Uint8Array<ArrayBuffer> =>
  pagePdf(
    '/MediaBox[0 0 40 24]/Group<</S/Transparency/CS/DeviceRGB/I false/K false>>',
    '/ExtGState<</L<</ca 0.6/SMask<</S/Luminosity/G 10 0 R>>>>>>/XObject<</Layer 12 0 R>>',
    '0.3 0.5 0.8 rg 0 0 40 10 re f /L gs /Layer Do',
    [
      groupForm(10, '0 0 40 24', '36 0 0 20 2 2 cm /M Do', '/CS/DeviceGray', '/Resources<</XObject<</M 11 0 R>>>>'),
      flateImage(11, '/Width 6/Height 4/ColorSpace/DeviceGray/BitsPerComponent 8', ramp(24, 53, 30)),
      groupForm(12, '0 0 40 24', 'q 24 0 0 16 2 4 cm /R Do Q q 24 0 0 16 14 2 cm /G Do Q', '/I false/K false', '/Resources<</XObject<</R 13 0 R/G 15 0 R>>>>'),
      flateImage(13, '/Width 4/Height 3/ColorSpace/DeviceRGB/BitsPerComponent 8/SMask 14 0 R', ramp(36, 41, 17)),
      flateImage(14, '/Width 4/Height 3/ColorSpace/DeviceGray/BitsPerComponent 8', ramp(12, 67, 90)),
      flateImage(15, '/Width 5/Height 3/ColorSpace/DeviceGray/BitsPerComponent 8/SMask 16 0 R', ramp(15, 29, 200)),
      flateImage(16, '/Width 5/Height 3/ColorSpace/DeviceGray/BitsPerComponent 8', ramp(15, 83, 60)),
    ],
  );

const zeros = (count: number): string => Array.from({ length: count }, () => '0').join(' ');

// 8,000 triangle glyphs, each shown twice in one text object as a clip, inside six nested transparency groups at alpha 0.9 over the page, then a red fill: the 4 MiB outline cache drops the first glyphs' outlines before the second show reads them again, and the clip keeps and reserves each outline once, so that it is drawn within the default maxRenderBytes beside the groups' buffers.
const textClipOutlines = (): Uint8Array<ArrayBuffer> => {
  const triangles = 8000;
  const program = syntheticTrueType({
    name: 'Tri',
    glyphs: [
      { advance: 500 },
      ...Array.from({ length: triangles }, () => ({
        advance: 500,
        box: [0, 0, 500, 700] as const,
        contours: [
          [
            [0, 0, true],
            [500, 0, true],
            [250, 700, true],
          ] as const,
        ],
      })),
    ],
    characters: [[0x41, 1]],
  });
  const codes = `<${Array.from({ length: triangles }, (_, index) => (index + 1).toString(16).padStart(4, '0')).join('')}>`;
  const groups = 6;
  return pagePdf('/MediaBox[0 0 400 400]', '/ExtGState<</GS 14 0 R>>/XObject<</Fm0 100 0 R>>', '/GS gs /Fm0 Do', [
    { number: 10, body: '<</Type/Font/Subtype/Type0/BaseFont/Tri/Encoding/Identity-H/DescendantFonts[13 0 R]>>' },
    { number: 11, body: '<</Type/FontDescriptor/FontName/Tri/Flags 4/Ascent 800/Descent -200/FontFile2 12 0 R>>' },
    { number: 12, body: streamBody('', latin1Text(program)) },
    {
      number: 13,
      body: '<</Type/Font/Subtype/CIDFontType2/BaseFont/Tri/CIDSystemInfo<</Registry(Adobe)/Ordering(Identity)/Supplement 0>>/FontDescriptor 11 0 R/CIDToGIDMap/Identity/DW 500>>',
    },
    { number: 14, body: '<</ca 0.9/CA 0.9>>' },
    ...Array.from({ length: groups }, (_, group) => ({
      number: 100 + group,
      body: streamBody(
        `/Type/XObject/Subtype/Form/BBox[0 0 400 400]/Group<</S/Transparency>>/Resources<</Font<</F1 10 0 R>>/ExtGState<</GS 14 0 R>>/XObject<</Fm${String(group + 1)} ${String(101 + group)} 0 R>>>>`,
        group === groups - 1 ? `BT 7 Tr /F1 40 Tf ${codes} Tj 0 0 Td ${codes} Tj ET 1 0 0 rg 0 0 400 400 re f` : `/GS gs /Fm${String(group + 1)} Do`,
      ),
    })),
  ]);
};

const P3_PROFILE: TestObject = {
  number: 102,
  body: streamBody('/N 3/Filter/ASCIIHexDecode', `${Array.from(displayP3Bytes, byte => byte.toString(16).padStart(2, '0')).join('')}>`),
};

// A fill in an ICCBased space T over the Display P3 profile, then one in a Separation space S over the same profile, through an ICCBased array of its own holding 99,000 zeros, with a type 2 tint transform holding 5,806 zeros, so that S counts within 480 bytes of the colour resolver's 16 MiB: S is drawn as it is drawn alone, whether or not T's profile is kept.
const sharedProfile = (): Uint8Array<ArrayBuffer> =>
  pagePdf('/MediaBox[0 0 20 10]', '/ColorSpace<</S 5 0 R/T 7 0 R>>', '/T cs 0.2 0.4 0.6 sc 0 0 10 10 re f /S cs 1 sc 10 0 10 10 re f', [
    { number: 5, body: '[/Separation/Spot 8 0 R 6 0 R]' },
    { number: 6, body: `<</FunctionType 2/Domain[0 1]/C0[0 0 0]/C1[1 0.5 0]/N 1/Pad[${zeros(5806)}]>>` },
    { number: 7, body: '[/ICCBased 102 0 R]' },
    { number: 8, body: `[/ICCBased 102 0 R ${zeros(99_000)}]` },
    P3_PROFILE,
  ]);

// A fill through type 3 curves that give 0.0625, 0.25 and 0 (ICC.1:2022, 10.18, Table 68), one through a gray curve of exponent 1.5 beside RGB curves of exponent 3, one whose red is 0.25 where the logarithm of 0.01 truncates to -2 and 0.5 where it truncates to -1, and one of partial ink through a CMY profile whose full ink is about L* 31, which black-point compensation darkens.
const profileCurves = (): Uint8Array<ArrayBuffer> => {
  const gray = iccProfileBytes({
    profileClass: 'mntr',
    colorSpace: 'GRAY',
    pcs: 'XYZ ',
    tags: [['kTRC', gammaCurveTag(1.5)], ...['rTRC', 'gTRC', 'bTRC'].map((name): readonly [string, Uint8Array] => [name, gammaCurveTag(3)])],
  });
  const corners = Array.from({ length: 8 }, (_, bits) => [0xff_00 - 15_000 * ((bits & 1) + ((bits >> 1) & 1) + (bits >> 2)), 0x80_00, 0x80_00]).flat();
  const cmy = iccProfileBytes({ profileClass: 'prtr', colorSpace: 'CMY ', pcs: 'Lab ', tags: [['A2B0', lut16Tag(3, 3, corners)]] });
  return pagePdf(
    '/MediaBox[0 0 40 10]',
    '/ColorSpace<</N[/ICCBased 5 0 R]/G[/ICCBased 6 0 R]/S[/Separation/Gold/DeviceRGB 7 0 R]/C[/ICCBased 8 0 R]>>',
    '/N cs 0.5 0.75 0.1875 sc 0 0 10 10 re f /G cs 0.5 sc 10 0 10 10 re f /S cs 0.01 scn 20 0 10 10 re f /C cs 0.75 0.5 1 sc 30 0 10 10 re f',
    [
      { number: 5, body: streamBody('/N 3', latin1Text(withMalformedCopyright(rgbProfileWithCurve(parametricCurveTag(3, [2, 1, -0.25, 0.5, 0.125]))))) },
      { number: 6, body: streamBody('/N 1', latin1Text(gray)) },
      { number: 7, body: streamBody('/FunctionType 4/Domain[0 1]/Range[0 1 0 1 0 1]', '{ log truncate 3 add 4 div 0.5 0.25 }') },
      { number: 8, body: streamBody('/N 3', latin1Text(cmy)) },
    ],
  );
};

// A fill in an Indexed space over DeviceGray given through a reference, 5 0 R, at index 1, grey 0x80, then a fill at 0.5 in DeviceGray given by name, under a CalGray DefaultGray whose objects hold 104,846 zeros: read through the reference, the Default space counts the 170 bytes of the name object more and passes the colour resolver's 16 MiB, so the Indexed space's base falls back to DeviceGray with two warnings and the left half is grey 128, while the name draws through the Default space, as it does alone, and the right half is the lighter grey CalGray gives 0.5.
const defaultSpaceForms = (): Uint8Array<ArrayBuffer> =>
  pagePdf('/MediaBox[0 0 20 10]', '/ColorSpace<</DefaultGray 6 0 R/CS0[/Indexed 5 0 R 1<0080>]>>', '/CS0 cs 1 sc 0 0 10 10 re f 0.5 g 10 0 10 10 re f', [
    { number: 5, body: '/DeviceGray' },
    { number: 6, body: `[/CalGray 7 0 R ${zeros(20_000)}]` },
    { number: 7, body: `<</WhitePoint[0.9505 1 1.089]/Pad[${zeros(84_846)}]>>` },
  ]);

// A page 80.6 by 56.6 pixels at 144 ppi, so that its last column and row lie partly on it, with a green stripe and a red fill through a luminosity mask whose group's BBox is the page box and whose content fills the page box, grey on the left and white on the right: the page edge counts once, in the fill, where a white mask draws the edge as the fill unmasked does (ISO 32000-1:2008, 11.6.4.3).
const maskPageEdge = (): Uint8Array<ArrayBuffer> =>
  pagePdf(
    '/MediaBox[0 0 40.3 28.3]',
    '/ExtGState<</Pm<</SMask<</S/Luminosity/G 10 0 R>>>>>>',
    '0.2 0.6 0.3 rg 0 8 40.3 8 re f /Pm gs 0.8 0.1 0.1 rg -5 -5 50 40 re f',
    [groupForm(10, '0 0 40.3 28.3', '0.4 g 0 0 20 28.3 re f 1 g 20 0 20.3 28.3 re f', '/CS/DeviceGray')],
  );

// The warnings a pinned page raises: none but those of the two large CID pages, which draw boxes for a font with no program, of defaultSpaceForms, the fallback of the Default space it refuses for the Indexed space's base, and of shadingPatterns, the shading pattern it fills and strokes a path with as one object.
const largeCidWarnings = [{ kind: 'font-not-drawn', detail: 'X: not-embedded: the font embeds no program' }];
const EDITED_FONT_PAGES = new Set(['editedPlain', 'editedPlainAgain', 'editedSaved', 'editedSavedAgain', 'editedReleased']);
const EDITED_FONT_WARNINGS = [{ kind: 'font-not-drawn', detail: 'Helvetica: not-embedded: the font embeds no program; fontProvider gave no program' }];
const expectedWarnings = new Map([
  ['largeCidWidths', largeCidWarnings],
  ['largeCidVerticalMetrics', largeCidWarnings],
  ...[...EDITED_FONT_PAGES, 'addedPastListed'].map(name => [name, EDITED_FONT_WARNINGS] as const),
  [
    'defaultSpaceForms',
    [
      {
        kind: 'colour-space-unreadable',
        detail: 'colour space /DefaultGray (6 0 R): the colour space counts more than 16777216 bytes',
        reason: 'color-space-bytes',
      },
      { kind: 'default-space-unusable', detail: 'colour space /DefaultGray (6 0 R): the Default space for DeviceGray is not a colour space of 1 components' },
    ],
  ],
  [
    'nonFiniteOutlines',
    [
      { kind: 'font-not-drawn', detail: 'Overflow: damaged: a charstring moves its point past what a double holds' },
      { kind: 'font-not-drawn', detail: 'Overflow: damaged: glyph 1 has an outline point no double holds in glyph space' },
      { kind: 'font-not-drawn', detail: 'Overflow: damaged: glyph 1 has an outline point no double holds in glyph space' },
    ],
  ],
  [
    'partlyReadFonts',
    [
      {
        kind: 'font-not-drawn',
        detail: 'Test: damaged: the program gives a code no glyph, and its cmap table cannot be read: the format 4 segment count does not fit the subtable',
        reason: 'font-invalid',
      },
    ],
  ],
  [
    'shadingPatterns',
    [
      {
        kind: 'shading-approximated',
        detail: 'the shading pattern /Ax (11 0 R) is drawn in one flat colour where a path is filled and stroked with it as one object',
      },
    ],
  ],
]);
// A simple font of code A whose descriptor holds `program`.
const programFont = (subtype: string, encoding: string, program: string): string =>
  `<</Type/Font/Subtype/${subtype}/BaseFont/Test/Encoding${encoding}/FirstChar 65/LastChar 65/Widths[500]/FontDescriptor<</Flags 32/${program}>>>>`;

// A page that shows A in four fonts whose programs or entries have a fault their glyphs do not depend on. F1's CFF program has a header offSize of 0, a PaintType of two operands, and an A whose moveto has an argument to spare; F2's gives glyph 2 a SID past its last string and has a reserved byte in its Private DICT; F3 finds A by a post name, in a table that names no string for glyph 3; and F4's CIDToGIDMap refers to null (ISO 32000-1:2008, 7.3.9).
const irregularFonts = (): Uint8Array<ArrayBuffer> => {
  const boxes = [{ advance: 500 }, { advance: 500, sid: 34, box: [0, 0, 400, 700] }, { advance: 500, box: [0, 0, 100, 100] }] as const;
  // hstem (1), then a rmoveto (21) of three arguments, a rlineto (5) around a triangle and endchar (14).
  const triangle = [139, 149, 1, 139, 149, 139, 21, 247, 192, 139, 139, 247, 192, 5, 14];
  const first = syntheticCffTable({
    name: 'First',
    characters: [],
    glyphs: [boxes[0], { advance: 0, sid: 34, data: triangle }],
    extraDict: { top: [139, 139, 12, 5] },
  }).bytes;
  first[3] = 0;
  const second = syntheticCffTable({ name: 'Second', characters: [], glyphs: boxes, extraDict: { private: [22] } });
  second.bytes.set([0xff, 0xff], second.layout.charset + 3);
  const named = syntheticTrueType({ name: 'Third', glyphs: [boxes[0], ...boxes], characters: [], cmapSubtables: [], post: { names: [0, 0, 'foo', 60_000] } });
  const plain = syntheticTrueType({ name: 'Fourth', glyphs: [boxes[0], { advance: 500, box: [100, 200, 500, 500] }], characters: [] });
  return pagePdf(
    '/MediaBox[0 0 40 20]',
    '/Font<</F1 10 0 R/F2 11 0 R/F3 12 0 R/F4 13 0 R>>',
    '0.1 0.2 0.7 rg BT 4 5 Td /F1 12 Tf (A) Tj 8 0 Td /F2 12 Tf (A) Tj /F3 12 Tf (A) Tj /F4 12 Tf <0001> Tj ET',
    [
      { number: 10, body: programFont('Type1', '/WinAnsiEncoding', 'FontFile3 14 0 R') },
      { number: 11, body: programFont('Type1', '/WinAnsiEncoding', 'FontFile3 15 0 R') },
      { number: 12, body: programFont('TrueType', '<</Differences[65/foo]>>', 'FontFile2 16 0 R') },
      {
        number: 13,
        body: '<</Type/Font/Subtype/Type0/BaseFont/Test/Encoding/Identity-H/DescendantFonts[<</Type/Font/Subtype/CIDFontType2/BaseFont/Test/CIDSystemInfo<</Registry(Adobe)/Ordering(Identity)/Supplement 0>>/DW 500/CIDToGIDMap 18 0 R/FontDescriptor<</Flags 4/FontFile2 17 0 R>>>>]>>',
      },
      { number: 14, body: streamBody('/Subtype/Type1C', latin1Text(first)) },
      { number: 15, body: streamBody('/Subtype/Type1C', latin1Text(second.bytes)) },
      { number: 16, body: streamBody('', latin1Text(named)) },
      { number: 17, body: streamBody('', latin1Text(plain)) },
      { number: 18, body: 'null' },
    ],
  );
};

// The stream of a TrueType program whose glyph for A is a box `width` units wide, with `cmap` as its only cmap subtable, or a loca table without its last offset.
const partlyReadProgram = (
  width: number,
  options: { readonly cmap?: readonly [number, number, ReadonlyArray<number>]; readonly omitLast?: boolean },
): string => {
  const base = syntheticTrueType({
    name: 'Partly',
    glyphs: [{ advance: 500 }, { advance: 500, box: [0, 0, width, 700] }, { advance: 500, box: [0, 0, 200, 300] }],
    characters: [[0x41, 1]],
  });
  const tables = ['head', 'hhea', 'hmtx', 'maxp', 'loca', 'glyf', 'cmap'].map((tag): readonly [string, Array<number>] => {
    const data = [...(findTable(base, tag) ?? [])];
    if (tag === 'cmap' && options.cmap !== undefined) {
      return [tag, cmapTable([options.cmap])];
    }
    return [tag, tag === 'loca' && options.omitLast === true ? data.slice(0, -4) : data];
  });
  return streamBody('', latin1Text(syntheticSfnt(tables, 'truetype')));
};

// A page that shows A in seven simple fonts, drawn by what can be read of them. F1's program has a (0, 3) cmap subtable alone; F2's (3, 1) subtable has two segments that share B; F3's loca table lacks the last offset; F4's FontFile3 holds an OpenType font under Subtype Type1C and F5's bare CFF without a Subtype; F6's only subtable is damaged, so its A is drawn as a box; and F7 shows AAB with a Widths whose first item is null and a MissingWidth of 700.
const partlyReadFonts = (): Uint8Array<ArrayBuffer> => {
  const overlapping = format4([
    { start: 0x41, end: 0x42, delta: -0x40 },
    { start: 0x42, end: 0x43, delta: -0x41 },
  ]);
  const glyphs = [{ advance: 500 }, { advance: 500, sid: 34, box: [0, 0, 450, 500] }] as const;
  const keying = { kind: 'name', encoding: [0x41] } as const;
  return pagePdf(
    '/MediaBox[0 0 80 20]',
    `/Font<<${[1, 2, 3, 4, 5, 6, 7].map(index => `/F${String(index)} ${String(9 + index)} 0 R`).join('')}>>`,
    '0.1 0.2 0.7 rg BT 4 5 Td /F1 12 Tf (A) Tj 8 0 Td /F2 12 Tf (A) Tj 8 0 Td /F3 12 Tf (A) Tj 8 0 Td /F4 12 Tf (A) Tj 8 0 Td /F5 12 Tf (A) Tj 8 0 Td /F6 12 Tf (A) Tj 8 0 Td /F7 12 Tf (AAB) Tj ET',
    [
      { number: 10, body: programFont('TrueType', '/WinAnsiEncoding', 'FontFile2 20 0 R') },
      { number: 11, body: programFont('TrueType', '/WinAnsiEncoding', 'FontFile2 21 0 R') },
      { number: 12, body: programFont('TrueType', '/WinAnsiEncoding', 'FontFile2 22 0 R') },
      { number: 13, body: programFont('Type1', '/WinAnsiEncoding', 'FontFile3 23 0 R') },
      { number: 14, body: programFont('Type1', '/WinAnsiEncoding', 'FontFile3 24 0 R') },
      { number: 15, body: programFont('TrueType', '/WinAnsiEncoding', 'FontFile2 25 0 R') },
      {
        number: 16,
        body: '<</Type/Font/Subtype/TrueType/BaseFont/Test/Encoding/WinAnsiEncoding/FirstChar 65/LastChar 66/Widths[null 500]/FontDescriptor<</Flags 32/MissingWidth 700/FontFile2 21 0 R>>>>',
      },
      { number: 20, body: partlyReadProgram(100, { cmap: [0, 3, format4([{ start: 0x41, end: 0x41, delta: -0x40 }])] }) },
      { number: 21, body: partlyReadProgram(150, { cmap: [3, 1, overlapping] }) },
      { number: 22, body: partlyReadProgram(250, { omitLast: true }) },
      { number: 23, body: streamBody('/Subtype/Type1C', latin1Text(syntheticCff({ name: 'Fourth', characters: [], glyphs, keying }))) },
      { number: 24, body: streamBody('', latin1Text(syntheticCffTable({ name: 'Fifth', characters: [], glyphs, keying }).bytes)) },
      // An odd segCountX2, 6 bytes into the subtable, cannot be read.
      { number: 25, body: partlyReadProgram(350, { cmap: [3, 1, overlapping.with(7, 5)] }) },
    ],
  );
};

// A simple TrueType font whose descriptor embeds stream `stream` as FontFile2, whose glyph for A is a box 500 units wide and `height` tall.
const editedFontObjects = (number: number, stream: number, height: number): ReadonlyArray<TestObject> => [
  {
    number,
    body: `<</Type/Font/Subtype/TrueType/BaseFont/Boxes/Encoding/WinAnsiEncoding/FirstChar 65/LastChar 65/Widths[500]/FontDescriptor<</Flags 32/FontFile2 ${String(stream)} 0 R>>>>`,
  },
  {
    number: stream,
    body: streamBody(
      '',
      latin1Text(syntheticTrueType({ name: 'Boxes', glyphs: [{ advance: 500 }, { advance: 500, box: [0, 0, 500, height] }], characters: [[0x41, 1]] })),
    ),
  },
];

// A page that shows A in font 10, whose glyph is a box 700 units tall, then A in font 11, for which fontProvider is asked and sets font 10 to font 12, whose glyph is 300 units tall, selects three large fonts that drop font 10 from the content interpreter's font cache, and shows A in font 10 again, which is read again and drawn 300 units tall.
// In `plain` the model read before the edit is drawn once more after it through a selection of font 10, and in `saved` through the graphics state a Q restores, when `drawnAgain` is set.
const editedFont = (variant: 'plain' | 'saved', drawnAgain: boolean): Uint8Array<ArrayBuffer> => {
  const middle =
    variant === 'plain'
      ? ` /M 10 Tf 1 0 0 1 20 10 Tm (A) Tj ${drawnAgain ? '/A 10 Tf 1 0 0 1 30 10 Tm (A) Tj' : ''}`
      : ` ET q BT /M 10 Tf 1 0 0 1 20 10 Tm (A) Tj ET Q BT ${drawnAgain ? '1 0 0 1 30 10 Tm (A) Tj' : ''}`;
  return pagePdf(
    '/MediaBox[0 0 60 30]',
    '/Font<</A 10 0 R/M 11 0 R/P 20 0 R/U 21 0 R/V 22 0 R>>',
    `0.1 0.2 0.7 rg BT /A 10 Tf 1 0 0 1 10 10 Tm (A) Tj${middle} /P 10 Tf /U 10 Tf /V 10 Tf /A 10 Tf 1 0 0 1 40 10 Tm (A) Tj ET`,
    [
      ...editedFontObjects(10, 13, 700),
      { number: 11, body: '<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>' },
      ...editedFontObjects(12, 14, 300),
      ...[20, 21, 22].map(number => ({ number, body: `<</Type/Font/Subtype/Type1/BaseFont/Helvetica/Pad[${'0 '.repeat(90_000)}]>>` })),
    ],
  );
};

// A page that shows A in font 10, then in a saved state A in font 11, for which fontProvider is asked and sets font 10 to font 12, and selects three large fonts each in a saved state of its own, each counting 0.55 of what the content interpreter's font cache keeps, so that the cache drops font 10 and the 16 MiB of dropped fonts that states keep release it; the glyph shown after the last Q is font 10 read again as edited, 300 units tall.
const editedReleased = (): Uint8Array<ArrayBuffer> =>
  pagePdf(
    '/MediaBox[0 0 60 30]',
    '/Font<</A 10 0 R/M 11 0 R/P 20 0 R/U 21 0 R/V 22 0 R>>',
    '0.1 0.2 0.7 rg BT /A 10 Tf 1 0 0 1 10 10 Tm (A) Tj ET q BT /M 10 Tf 1 0 0 1 20 10 Tm (A) Tj /P 10 Tf ET q BT /U 10 Tf ET q BT /V 10 Tf ET Q Q Q BT 1 0 0 1 30 10 Tm (A) Tj ET',
    [
      ...editedFontObjects(10, 13, 700),
      { number: 11, body: '<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>' },
      ...editedFontObjects(12, 14, 300),
      ...[20, 21, 22].map(number => ({
        number,
        body: `<</Type/Font/Subtype/Type1/BaseFont/Helvetica/Pad[${'[]'.repeat(Math.ceil((0.55 * 16 * 1024 * 1024) / 296))}]>>`,
      })),
    ],
  );

// Two shows in one font selection, with the provider changing the descriptor's Flags after the first request.
const editedProviderFlags = (): Uint8Array<ArrayBuffer> =>
  pagePdf('/MediaBox[0 0 60 30]', '/Font<</F 10 0 R>>', '0 0 1 rg BT /F 10 Tf 1 0 0 1 10 11 Tm (A) Tj 1 0 0 1 50 11 Tm (A) Tj ET', [
    { number: 10, body: '<</Type/Font/Subtype/TrueType/BaseFont/Foo/Encoding/WinAnsiEncoding/FirstChar 65/LastChar 65/Widths[500]/FontDescriptor 11 0 R>>' },
    { number: 11, body: '<</Type/FontDescriptor/FontName/Foo/Flags 32/Ascent 800/Descent -200>>' },
    { number: 12, body: '<</Type/FontDescriptor/FontName/Foo/Flags 34/Ascent 800/Descent -200>>' },
  ]);

// A page that shows A in font 10, a TrueType font whose Widths names object 2,147,483,648, past every number the cross-reference stream lists, then A in font 11, for which fontProvider is asked and adds an array that gives A a width of 1000, and AA in font 10 again: the stream lists object 2,147,483,647, so the array takes 2,147,483,648, font 10 is read again, and the second A of AA is drawn 10 points after the first.
// The standard blend modes of ISO 32000-1:2008, 11.3.5, Tables 136 and 137, in table order.
const BLEND_MODES = [
  'Normal',
  'Multiply',
  'Screen',
  'Overlay',
  'Darken',
  'Lighten',
  'ColorDodge',
  'ColorBurn',
  'HardLight',
  'SoftLight',
  'Difference',
  'Exclusion',
  'Hue',
  'Saturation',
  'Color',
  'Luminosity',
] as const;

// A bar for each standard blend mode, off the pixel grid, across an orange and a blue stripe and the white page above them, alternately at ca 1 and ca 0.7, then a fill and stroke painted together under Hue (11.3.5, 11.3.6, 11.7.4.4).
const blendModes = (): Uint8Array<ArrayBuffer> =>
  pagePdf(
    '/MediaBox[0 0 42 24]',
    `/ExtGState<<${BLEND_MODES.map((mode, index) => `/B${String(index)}<</BM/${mode}/ca ${index % 2 === 0 ? '1' : '0.7'}>>`).join('')}>>`,
    [
      '0.8 0.4 0.2 rg 0 0 42 8 re f 0.1 0.6 0.9 rg 0 8 42 8 re f 0.4 0.2 0.6 rg',
      ...BLEND_MODES.map((_, index) => `/B${String(index)} gs ${(0.7 + index * 2.55).toFixed(2)} 1.3 1.9 20.4 re f`),
      '/B12 gs 0.9 0.8 0.1 rg 0.2 0.5 0.2 RG 1.5 w 6 5 30 12 re B',
    ].join(' '),
  );

// A non-isolated group at ca 0.6 holding a curve under Multiply and a non-isolated group drawn under Screen at ca 0.5 that holds a fill under Difference, and an isolated group under Multiply holding a fill under ColorBurn, over two stripes (11.4.5, 11.4.8).
const nonIsolatedBlend = (): Uint8Array<ArrayBuffer> =>
  pagePdf(
    '/MediaBox[0 0 40 24]',
    '/ExtGState<</Outer<</ca 0.6>>/Mul<</BM/Multiply>>>>/XObject<</Fm 10 0 R/Iso 12 0 R>>',
    '0.9 0.8 0.2 rg 0 4 40 8 re f 0.2 0.3 0.8 rg 0 14 40 8 re f q /Outer gs /Fm Do Q /Mul gs /Iso Do',
    [
      groupForm(
        10,
        '0 0 40 24',
        '/Mul gs 0.8 0.1 0.1 rg 2 2 m 30 2 l 18 22 l h f /Scr gs /Inner Do',
        '/I false',
        '/Resources<</ExtGState<</Mul<</BM/Multiply>>/Scr<</BM/Screen/ca 0.5>>>>/XObject<</Inner 11 0 R>>>>',
      ),
      groupForm(11, '10 6 36 24', '/Dif gs 0.1 0.6 0.3 rg 10.5 6.5 16 12 re f', '', '/Resources<</ExtGState<</Dif<</BM/Difference>>>>>>'),
      groupForm(12, '20 0 40 24', '/Burn gs 0.5 0.1 0.7 rg 22.3 1.6 15 20 re f', '/I true', '/Resources<</ExtGState<</Burn<</BM/ColorBurn>>>>>>'),
    ],
  );

// An axial shading extended at its start, a radial shading whose circles cross, so that points take the larger s, extended at both ends, and a function-based shading under a rotating Matrix, each painted with sh inside its own clip, and an axial shading under ca 0.6 over the radial one (8.7.4.5.2 to 8.7.4.5.4).
const shadings = (): Uint8Array<ArrayBuffer> =>
  pagePdf(
    '/MediaBox[0 0 40 30]',
    '/ExtGState<</A<</ca 0.6>>>>/Shading<</Ax 10 0 R/Ra 11 0 R/Fn 12 0 R>>',
    'q 0.5 0.5 19 14 re W n /Ax sh Q q 20.5 0.5 19 14 re W n /Ra sh Q q 0.5 15.5 39 14 re W n /Fn sh Q q 20 2 18 26 re W n /A gs 0 1 -1 0 40 0 cm /Ax sh Q',
    [
      {
        number: 10,
        body: '<</ShadingType 2/ColorSpace/DeviceRGB/Coords[4 2 16 10]/Extend[true false]/Function<</FunctionType 2/Domain[0 1]/C0[0.9 0.2 0.1]/C1[0.1 0.3 0.9]/N 1.6>>>>',
      },
      {
        number: 11,
        body: '<</ShadingType 3/ColorSpace/DeviceCMYK/Coords[26 6 5 34 8 1.5]/Extend[true true]/Function[<</FunctionType 2/Domain[0 1]/C0[0]/C1[0.8]/N 1>> <</FunctionType 2/Domain[0 1]/C0[0.7]/C1[0.1]/N 1>> <</FunctionType 2/Domain[0 1]/C0[0.1]/C1[0.5]/N 1>> <</FunctionType 2/Domain[0 1]/C0[0]/C1[0.2]/N 2>>]>>',
      },
      { number: 12, body: '<</ShadingType 1/ColorSpace/DeviceRGB/Domain[-1 1 -1 1]/Matrix[14 7 -3.5 7 20 22.5]/Function 13 0 R>>' },
      {
        number: 13,
        body: streamBody(
          '/FunctionType 4/Domain[-1 1 -1 1]/Range[0 1 0 1 0 1]',
          '{ 2 copy mul abs 3 1 roll dup mul exch dup mul add sqrt 1 exch sub dup 0 lt { pop 0 } if dup 0.5 mul }',
        ),
      },
    ],
  );

// A 8-bit field string of `bytes`.
const meshData = (bytes: ReadonlyArray<number>): string => bytes.map(byte => String.fromCodePoint(byte)).join('');

// A free-form mesh of three triangles, two formed by flags 1 and 2, a lattice of two rows of three vertices with a Function of t, a Coons patch with curved sides and a tensor-product patch whose interior points pull its surface, each painted with sh (8.7.4.5.5 to 8.7.4.5.8).
const meshShadings = (): Uint8Array<ArrayBuffer> =>
  pagePdf('/MediaBox[0 0 40 30]', '/Shading<</Free 10 0 R/Lat 11 0 R/Coons 12 0 R/Tensor 13 0 R>>', '/Free sh /Lat sh /Coons sh /Tensor sh', [
    {
      number: 10,
      body: streamBody(
        '/ShadingType 4/ColorSpace/DeviceRGB/BitsPerCoordinate 8/BitsPerComponent 8/BitsPerFlag 8/Decode[0 40 0 30 0 1 0 1 0 1]',
        meshData([0, 6, 3, 230, 40, 20, 0, 120, 10, 20, 200, 40, 0, 30, 110, 40, 60, 220, 1, 140, 100, 250, 240, 60, 2, 70, 125, 160, 30, 200]),
      ),
    },
    {
      number: 11,
      body: streamBody(
        '/ShadingType 5/ColorSpace/DeviceGray/BitsPerCoordinate 8/BitsPerComponent 8/VerticesPerRow 3/Decode[0 40 0 30 0 1]/Function<</FunctionType 2/Domain[0 1]/C0[0.95]/C1[0.15]/N 0.5>>',
        meshData([135, 10, 0, 185, 25, 128, 245, 5, 255, 150, 115, 200, 200, 120, 90, 250, 125, 30]),
      ),
    },
    {
      number: 12,
      body: streamBody(
        '/ShadingType 6/ColorSpace/DeviceRGB/BitsPerCoordinate 8/BitsPerComponent 8/BitsPerFlag 8/Decode[0 40 0 30 0 1 0 1 0 1]',
        meshData([
          0, 20, 150, 10, 190, 30, 220, 25, 250, 60, 255, 90, 230, 125, 245, 120, 210, 130, 180, 125, 150, 90, 160, 55, 140, 255, 40, 40, 255, 230, 40, 40, 80,
          255, 230, 230, 60,
        ]),
      ),
    },
    {
      number: 13,
      body: streamBody(
        '/ShadingType 7/ColorSpace/DeviceRGB/BitsPerCoordinate 8/BitsPerComponent 8/BitsPerFlag 8/Decode[0 40 0 30 0 1 0 1 0 1]',
        meshData(
          [
            [0, 150, 160, 150, 195, 150, 225, 150, 250, 185, 250, 215, 250, 250, 250, 250, 215, 250, 185, 250, 160, 215, 160, 185, 160],
            [220, 240, 175, 235, 170, 200, 230, 180],
            [30, 30, 120, 250, 250, 250, 240, 120, 30, 60, 200, 90],
          ].flat(),
        ),
      ),
    },
  ]);

// A rectangle filled through a radial shading pattern placed by its Matrix after a cm the pattern ignores, with a Background and a BBox, and a path filled and stroked with an axial shading pattern, which is drawn in its flat colour (8.7.2, 8.7.4.1, Table 78).
const shadingPatterns = (): Uint8Array<ArrayBuffer> =>
  pagePdf(
    '/MediaBox[0 0 40 30]',
    '/Pattern<</Ra 10 0 R/Ax 11 0 R>>',
    'q 0.8 0 0 0.8 3 2 cm /Pattern cs /Ra scn 1 1 30 20 re f Q /Pattern cs /Ax scn /Pattern CS /Ax SCN 2 w 26 4 11 10 re B',
    [
      {
        number: 10,
        body: '<</PatternType 2/Matrix[1.5 0.3 -0.2 1.2 4 1]/Shading<</ShadingType 3/ColorSpace/DeviceRGB/Coords[6 6 1 10 8 9]/Background[0.95 0.85 0.3]/BBox[0 0 18 15]/Function<</FunctionType 2/Domain[0 1]/C0[0.2 0.1 0.6]/C1[0.9 0.7 0.7]/N 1>>>>>>',
      },
      {
        number: 11,
        body: '<</PatternType 2/Shading<</ShadingType 2/ColorSpace/DeviceRGB/Coords[26 0 37 0]/Function<</FunctionType 2/Domain[0 1]/C0[0 0.5 0.2]/C1[0.6 0.1 0.9]/N 1>>>>>>',
      },
    ],
  );

// A path filled through a coloured tiling pattern under a rotating Matrix whose BBox is wider than its steps, after a cm the pattern ignores; a line stroked through an uncoloured one whose steps are not whole pixels; and a rectangle filled at ca 0.6 under Multiply through a coloured pattern whose cell fills with another (8.7.3.1, 8.7.3.3, 11.6.7).
const tilingPatterns = (): Uint8Array<ArrayBuffer> =>
  pagePdf(
    '/MediaBox[0 0 40 30]',
    '/Pattern<</C 10 0 R/T 11 0 R/N 12 0 R>>/ColorSpace<</U[/Pattern/DeviceRGB]>>/ExtGState<</A<</ca 0.6/BM/Multiply>>>>',
    'q 0.8 0 0 0.8 3 2 cm /Pattern cs /C scn 1 1 m 20 2 l 24 30 18 32 1 25 c h f Q /U CS 0.1 0.5 0.2 /T SCN 4 w 24 4 m 37 26 l S /A gs /Pattern cs /N scn 22 2 16 8 re f',
    [
      {
        number: 10,
        body: streamBody(
          '/PatternType 1/PaintType 1/TilingType 1/BBox[0 0 6 5]/XStep 5/YStep 4/Matrix[0.9 0.3 -0.3 0.9 2 1]/Resources<<>>',
          '0.9 0.2 0.1 rg 0 0 3 3 re f 0.1 0.3 0.8 rg 3 2 m 6 2 l 4.5 5 l f',
        ),
      },
      {
        number: 11,
        body: streamBody('/PatternType 1/PaintType 2/TilingType 1/BBox[0 0 3 3]/XStep 3.5/YStep 3.25/Resources<<>>', '1 0 0 rg 0 0 3 1 re f 1 0 1 3 re f'),
      },
      {
        number: 12,
        body: streamBody(
          '/PatternType 1/PaintType 1/TilingType 1/BBox[0 0 8 4]/XStep 8/YStep 4/Resources<</Pattern<</D 13 0 R>>>>',
          '0.2 0.8 0.9 rg 0 0 8 1 re f /Pattern cs /D scn 0 1 8 3 re f',
        ),
      },
      { number: 13, body: streamBody('/PatternType 1/PaintType 1/TilingType 1/BBox[0 0 2 2]/XStep 2/YStep 2/Resources<<>>', '1 0.8 0 rg 0 0 1 1 re f') },
    ],
  );

// Bars filled through tint transforms: a sampled function of nine inputs between the samples of two axes, one of Order 3 between two samples, a calculator function that leaves its input under its outputs, and an exponential function whose Range names an object the file does not hold.
const tintFunctions = (): Uint8Array<ArrayBuffer> =>
  pagePdf(
    '/MediaBox[0 0 40 30]',
    [
      '/ColorSpace<<',
      `/N[/DeviceN[${Array.from('ABCDEFGHI', name => `/${name}`).join('')}]/DeviceRGB 10 0 R]`,
      '/O[/Separation/O/DeviceGray 11 0 R]',
      '/C[/Separation/C/DeviceRGB 12 0 R]',
      '/M[/Separation/M/DeviceRGB<</FunctionType 2/Domain[0 1]/Range 77 0 R/C0[1 1 0]/C1[0.2 0 0.8]/N 1>>]',
      '>>',
    ].join(''),
    '/N cs 1 0.5 0 0 0.25 0 0 0 1 scn 0 0 9.5 30 re f /O cs 0.375 scn 10 0 9.5 30 re f /C cs 0.75 scn 20 0 9.5 30 re f /M cs 0.5 scn 30 0 9.5 30 re f',
    [
      {
        number: 10,
        body: streamBody(
          `/FunctionType 0/Domain[${'0 1 '.repeat(9)}]/Range[0 1 0 1 0 1]/Size[${'2 '.repeat(9)}]/BitsPerSample 8`,
          latin1Text(Uint8Array.from({ length: 3 * 512 }, (_, index) => (index * 37) % 256)),
        ),
      },
      {
        number: 11,
        body: streamBody('/FunctionType 0/Domain[0 1]/Range[0 1]/Size[5]/BitsPerSample 8/Order 3', latin1Text(Uint8Array.of(255, 40, 160, 20, 0))),
      },
      { number: 12, body: streamBody('/FunctionType 4/Domain[0 1]/Range[0 1 0 1 0 1]', '{ dup 0.2 exch 0.4 }') },
    ],
  );

// A bar of its own colour painted after each of five inline images, whose data holds an EI among its samples or ends at one that no white space precedes: gray samples, ASCII base-85 text, Indexed samples whose space is an array, samples in a space the resources name, and an image that writes its width twice.
const inlineImageEnds = (): Uint8Array<ArrayBuffer> =>
  pagePdf(
    '/MediaBox[0 0 40 30]',
    '/ColorSpace<</R/DeviceRGB>>',
    [
      'q 8 0 0 12 0 0 cm BI /W 3 /H 1 /BPC 8 /CS /G ID \u0040\u0080\u00C0EI Q 0.8 0.1 0.1 rg 0 15 7.5 15 re f',
      'q 8 0 0 12 8 0 cm BI /W 1 /H 1 /BPC 8 /CS /G /F /A85 ID 5l~>EI Q 0.1 0.6 0.1 rg 8 15 7.5 15 re f',
      'q 8 0 0 12 16 0 cm BI /W 6 /H 1 /BPC 8 /CS [/I /RGB 90 <' + '204080A0C0E0'.repeat(46) + '>] ID \u0001 EI \u0002\nEI Q 0.1 0.2 0.9 rg 16 15 7.5 15 re f',
      'q 8 0 0 12 24 0 cm BI /W 3 /H 1 /BPC 8 /CS /R ID A EI \u00F0\u0040\u0080\u00FF\nEI Q 0.9 0.6 0 rg 24 15 7.5 15 re f',
      'q 8 0 0 12 32 0 cm BI /W 1 /H 1 /BPC 8 /CS /G /Width 6 ID \u0010 EI \u00F0\nEI Q 0.5 0 0.5 rg 32 15 7.5 15 re f',
    ].join(' '),
  );

// The uncoloured tiling pattern of tilingPatterns filling a rectangle in a Pattern space whose family name is an indirect object (7.3.10).
const indirectPatternFamily = (): Uint8Array<ArrayBuffer> =>
  pagePdf('/MediaBox[0 0 20 15]', '/Pattern<</T 11 0 R>>/ColorSpace<</U[10 0 R/DeviceRGB]>>', '/U cs 0.1 0.5 0.2 /T scn 2 2 15 11 re f', [
    { number: 10, body: '/Pattern' },
    {
      number: 11,
      body: streamBody('/PatternType 1/PaintType 2/TilingType 1/BBox[0 0 3 3]/XStep 3.5/YStep 3.25/Resources<<>>', '1 0 0 rg 0 0 3 1 re f 1 0 1 3 re f'),
    },
  ]);

const addedPastListed = (): Uint8Array<ArrayBuffer> =>
  buildPdf([
    {
      xref: 'stream',
      xrefStreamNumber: 5,
      trailer: '/Root 1 0 R',
      objects: [
        { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
        { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
        { number: 3, body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 60 30]/Resources<</Font<</A 10 0 R/M 11 0 R>>>>/Contents 4 0 R>>' },
        { number: 4, body: streamBody('', '0.1 0.2 0.7 rg BT /A 10 Tf 1 0 0 1 4 10 Tm (A) Tj /M 10 Tf (A) Tj /A 10 Tf 1 0 0 1 20 10 Tm (AA) Tj ET') },
        {
          number: 10,
          body: '<</Type/Font/Subtype/TrueType/BaseFont/Boxes/Encoding/WinAnsiEncoding/FirstChar 65/LastChar 65/Widths 2147483648 0 R/FontDescriptor<</Flags 32/FontFile2 13 0 R>>>>',
        },
        {
          number: 13,
          body: streamBody(
            '',
            latin1Text(syntheticTrueType({ name: 'Boxes', glyphs: [{ advance: 500 }, { advance: 500, box: [0, 0, 500, 700] }], characters: [[0x41, 1]] })),
          ),
        },
        { number: 11, body: '<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>' },
        { number: 2_147_483_647, body: 'null' },
      ],
    },
  ]).bytes;

const providedBox = (height: number): Uint8Array =>
  syntheticTrueType({ name: 'Provided', glyphs: [{ advance: 500 }, { advance: 500, box: [0, 0, 500, height] }], characters: [[0x41, 1]] });

// The same shows, with the provider replacing the descriptor by one that embeds stream 13, a program whose glyph is 300 units tall, after the first request: both glyphs are drawn from the 700-unit program the provider gave for the selection.
const editedProviderProgram = (): Uint8Array<ArrayBuffer> =>
  pagePdf('/MediaBox[0 0 60 30]', '/Font<</F 10 0 R>>', '0 0 1 rg BT /F 10 Tf 1 0 0 1 10 11 Tm (A) Tj 1 0 0 1 50 11 Tm (A) Tj ET', [
    { number: 10, body: '<</Type/Font/Subtype/TrueType/BaseFont/Foo/Encoding/WinAnsiEncoding/FirstChar 65/LastChar 65/Widths[500]/FontDescriptor 11 0 R>>' },
    { number: 11, body: '<</Type/FontDescriptor/FontName/Foo/Flags 32/Ascent 800/Descent -200>>' },
    { number: 12, body: '<</Type/FontDescriptor/FontName/Foo/Flags 32/Ascent 800/Descent -200/FontFile2 13 0 R>>' },
    { number: 13, body: streamBody('', latin1Text(providedBox(300))) },
  ]);

// A predefined CMap, GB-EUC-H, that gives its own CIDSystemInfo, Adobe-GB1-0, and maps each two-byte code to the CID of its value.
const GB_EUC_H = new TextEncoder().encode(
  [
    '/CIDInit /ProcSet findresource begin 12 dict begin begincmap',
    '/CIDSystemInfo 3 dict dup begin /Registry (Adobe) def /Ordering (GB1) def /Supplement 0 def end def',
    '/CMapName /GB-EUC-H def /CMapType 1 def',
    '1 begincodespacerange <0000> <FFFF> endcodespacerange',
    '1 begincidrange <0000> <FFFF> 0 endcidrange',
    'endcmap CMapName currentdict /CMap defineresource pop end end',
  ].join('\n'),
);

// A CID-keyed CFF program whose CID 5 is a box 500 units wide and `height` units tall.
const providedCidBox = (height: number): Uint8Array =>
  syntheticCffTable({
    name: 'ProvidedCid',
    characters: [],
    glyphs: [{ advance: 0 }, { advance: 500, box: [0, 0, 500, height], cid: 5 }],
    keying: { kind: 'cid', fontDicts: [{}] },
  }).bytes;

// CID 5 shown from two selections of font 10, a Type 0 font with no program under GB-EUC-H whose descendant's CIDSystemInfo names its Ordering, (GB1), as object 30; the provider sets object 30 to object 31, (Korea1), at its first request and gives a 700-unit box for GB1 and a 300-unit box for any other Ordering, so that the second selection, asked again with Korea1, is drawn 300 units tall.
const editedProviderOrdering = (): Uint8Array<ArrayBuffer> =>
  pagePdf('/MediaBox[0 0 60 30]', '/Font<</F 10 0 R>>', '0 0 1 rg BT /F 10 Tf 1 0 0 1 10 11 Tm <0005> Tj /F 10 Tf 1 0 0 1 50 11 Tm <0005> Tj ET', [
    {
      number: 10,
      body: '<</Type/Font/Subtype/Type0/BaseFont/Bar/Encoding/GB-EUC-H/DescendantFonts[<</Type/Font/Subtype/CIDFontType0/BaseFont/Bar/CIDSystemInfo<</Registry(Adobe)/Ordering 30 0 R/Supplement 0>>/DW 500>>]>>',
    },
    { number: 30, body: '(GB1)' },
    { number: 31, body: '(Korea1)' },
  ]);

const formBody = (content: string): string => streamBody('/Type/XObject/Subtype/Form/BBox[0 0 40 20]', content);

// Three forms drawn side by side: form 10 is followed by the keyword endxxx in place of endobj, and the endobj of form 11 runs into the header of form 12.
const damagedStreams = (): Uint8Array<ArrayBuffer> => {
  const file = pagePdf('/MediaBox[0 0 40 20]', '/XObject<</A 10 0 R/B 11 0 R/C 12 0 R>>', '/A Do /B Do /C Do', [
    { number: 10, body: `${formBody('0.8 0.2 0.1 rg 2 2 10 14 re f')}\nendxxx` },
    { number: 11, body: formBody('0.1 0.6 0.3 rg 15 4 10 14 re f') },
    { number: 12, body: formBody('0.1 0.3 0.8 rg 28 2 10 10 re f') },
  ]);
  return latin1Bytes(latin1Text(file).replace('endobj\n12 0 obj', 'endobj12 0 obj\n'));
};

const sha256 = async (bytes: Uint8Array<ArrayBuffer> | Uint8ClampedArray<ArrayBuffer>): Promise<string> =>
  new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)).toHex();

it('pins the render revision and the pixels and PNG bytes of fixed pages', async () => {
  expect(RENDER_REVISION, 'Set expected.revision to RENDER_REVISION and record the hashes for it.').toBe(expected.revision);
  const inputs = {
    fillRules: fillRules(),
    strokes: strokes(),
    thinStrokes: thinStrokes(),
    tightCurves: tightCurves(),
    clips: clips(),
    trueTypeText: trueTypeText(),
    pastCidWidths: pastCidWidths(),
    largeCidWidths: largeCidPage(0),
    largeCidVerticalMetrics: largeCidPage(1),
    cffText: cffText(),
    type3Text: type3Text(),
    colourSpaces: colourSpaces(),
    constantAlpha: constantAlpha(),
    rotatedPage: rotatedPage(),
    rgbSoftMask: rgbSoftMask(),
    cmykImage: cmykImage(),
    indexedImage: indexedImage(),
    spotSoftMask: spotSoftMask(),
    stencilMask: stencilMask(),
    sixteenBit: sixteenBit(),
    jpegImage: jpegImage(),
    unendedJpeg: unendedJpeg(),
    groupAlpha: groupAlpha(),
    nestedGroups: nestedGroups(),
    luminosityMask: luminosityMask(),
    alphaMask: alphaMask(),
    maskedImages: maskedImages(),
    textClipOutlines: textClipOutlines(),
    sharedProfile: sharedProfile(),
    defaultSpaceForms: defaultSpaceForms(),
    editedPlain: editedFont('plain', false),
    editedPlainAgain: editedFont('plain', true),
    editedSaved: editedFont('saved', false),
    editedSavedAgain: editedFont('saved', true),
    editedReleased: editedReleased(),
    editedProviderFlags: editedProviderFlags(),
    editedProviderProgram: editedProviderProgram(),
    editedProviderOrdering: editedProviderOrdering(),
    maskPageEdge: maskPageEdge(),
    addedPastListed: addedPastListed(),
    blendModes: blendModes(),
    nonIsolatedBlend: nonIsolatedBlend(),
    ascii85PastLimit: ascii85PastLimit(),
    shadings: shadings(),
    meshShadings: meshShadings(),
    shadingPatterns: shadingPatterns(),
    tilingPatterns: tilingPatterns(),
    tintFunctions: tintFunctions(),
    inlineImageEnds: inlineImageEnds(),
    indirectPatternFamily: indirectPatternFamily(),
    providedSymbol: providedSymbol(),
    profileCurves: profileCurves(),
    nonFiniteOutlines: nonFiniteOutlinePage(),
    damagedStreams: damagedStreams(),
    irregularFonts: irregularFonts(),
    partlyReadFonts: partlyReadFonts(),
    postNamedGlyph: postNamedGlyphPage(),
  };
  const inputHashes = Object.fromEntries(await Promise.all(Object.entries(inputs).map(async ([name, bytes]) => [name, await sha256(bytes)] as const)));
  assert.deepEqual(inputHashes, expectedInputs, 'An input fixture changed. Record its new hash and the resulting hashes at the same RENDER_REVISION.');
  const outputs = Object.fromEntries(
    await Promise.all(
      Object.entries(inputs).map(async ([name, bytes]) => {
        const document = loadDocument(bytes, name === 'ascii85PastLimit' ? { maxDecodedBytes: 100 } : {});
        // On the edited font pages, fontProvider sets font 10 to font 12.
        const fontProvider = (): undefined => {
          document.set({ kind: 'reference', objectNumber: 10, generation: 0 }, document.get({ kind: 'reference', objectNumber: 12, generation: 0 }));
          return undefined;
        };
        const editDescriptor: FontProvider = ({ flags }) => {
          document.set({ kind: 'reference', objectNumber: 11, generation: 0 }, document.get({ kind: 'reference', objectNumber: 12, generation: 0 }));
          return providedBox(flags === 32 ? 700 : 300);
        };
        const editOrdering: FontProvider = ({ ordering }) => {
          document.set({ kind: 'reference', objectNumber: 30, generation: 0 }, document.get({ kind: 'reference', objectNumber: 31, generation: 0 }));
          return providedCidBox(ordering === 'GB1' ? 700 : 300);
        };
        // On addedPastListed, fontProvider adds the Widths array of font 10 at its first request.
        const added: Array<number> = [];
        const addWidths = (): undefined => {
          if (added.length === 0) {
            added.push(document.object({ kind: 'array', items: [{ kind: 'integer', value: 1000 }] }).objectNumber);
          }
          return undefined;
        };
        const provider =
          name === 'editedProviderFlags' || name === 'editedProviderProgram'
            ? editDescriptor
            : name === 'editedProviderOrdering'
              ? editOrdering
              : name === 'addedPastListed'
                ? addWidths
                : name === 'providedSymbol'
                  ? (): Uint8Array => PROVIDED_SYMBOL
                  : EDITED_FONT_PAGES.has(name)
                    ? fontProvider
                    : undefined;
        // Only editedProviderOrdering names GB-EUC-H.
        const cmapProvider = { cmap: (cmap: string): Uint8Array | undefined => (cmap === 'GB-EUC-H' ? GB_EUC_H : undefined) };
        const page = renderPage(document, 0, provider === undefined ? { size: PPI_144 } : { size: PPI_144, fontProvider: provider, cmapProvider });
        expect({ name, warnings: page.warnings, added }).toStrictEqual({
          name,
          warnings: expectedWarnings.get(name) ?? [],
          added: name === 'addedPastListed' ? [2_147_483_648] : [],
        });
        return [name, { rgba: await sha256(page.rgba), png: await sha256(encodePng(page)) }] as const;
      }),
    ),
  );
  assert.deepEqual(outputs, expected.hashes, revisionMessage);
});

// 256 by 192 opaque pixels computed in integers, detailed enough that one deflate block holds more than 8,192 tokens, past which level 1 searches for matches another way.
const detailedPage = (): Parameters<typeof encodePng>[0] => {
  const [width, height] = [256, 192];
  const rgba = Uint8ClampedArray.from({ length: width * height * 4 }, (_, at) => {
    const x = Math.floor(at / 4) % width;
    const y = Math.floor(at / 4 / width);
    return at % 4 === 3 ? 255 : (x * x * 31 + y * y * 17 + Math.floor((x * y) / 7) + (at % 4) * 61) % 256;
  });
  return { width, height, rgba };
};

it('pins the PNG bytes of a detailed page', async () => {
  expect(RENDER_REVISION, 'Set expected.revision to RENDER_REVISION and record the hashes for it.').toBe(expected.revision);
  assert.equal(await sha256(encodePng(detailedPage())), expected.detailedPng, revisionMessage);
});

// The source rows of the pinned resampling: 8-bit RGBA of 37 by 23 samples onto 10 by 7, 2-bit grey of 19 by 11 onto 6 by 5, and 16-bit RGB of 9 by 7 onto 4 by 3, each ratio off whole samples on both axes and each value computed in integers.
const resampleSources = (): Array<{ rows: Array<Uint8Array<ArrayBuffer>>; options: ResampleRowsOptions }> => {
  const rgba = Array.from({ length: 23 }, (_, y) =>
    Uint8Array.from({ length: 37 * 4 }, (_, at) => {
      const x = Math.floor(at / 4);
      return at % 4 === 3 ? (x * 13 + y * 29) % 256 : (x * x * 31 + y * y * 17 + x * y * 7 + (at % 4) * 61) % 256;
    }),
  );
  // 2-bit samples packed four to a byte from the most significant bit (ISO 32000-1:2008, 8.9.3).
  const twoBit = Array.from({ length: 11 }, (_, y) => {
    const row = new Uint8Array(5);
    for (let x = 0; x < 19; x++) {
      row[x >> 2] = (row[x >> 2] ?? 0) | (((x * x + y * 3) % 4) << (6 - (x & 3) * 2));
    }
    return row;
  });
  // 16-bit values written high byte first.
  const sixteenBit = Array.from({ length: 7 }, (_, y) =>
    Uint8Array.from({ length: 9 * 3 * 2 }, (_, at) => {
      const x = Math.floor(at / 6);
      const value = (x * x * 4099 + y * y * 257 + Math.floor((at % 6) / 2) * 12_345) % 65_536;
      return at % 2 === 0 ? value >> 8 : value & 0xff;
    }),
  );
  return [
    { rows: rgba, options: { width: 37, height: 23, components: 3, bitsPerComponent: 8, alpha: 'last', targetWidth: 10, targetHeight: 7 } },
    { rows: twoBit, options: { width: 19, height: 11, components: 1, bitsPerComponent: 2, targetWidth: 6, targetHeight: 5 } },
    { rows: sixteenBit, options: { width: 9, height: 7, components: 3, bitsPerComponent: 16, targetWidth: 4, targetHeight: 3 } },
  ];
};

const joined = (parts: ReadonlyArray<Uint8Array>): Uint8Array<ArrayBuffer> => {
  const bytes = new Uint8Array(parts.reduce((length, part) => length + part.length, 0));
  let at = 0;
  for (const part of parts) {
    bytes.set(part, at);
    at += part.length;
  }
  return bytes;
};

it('pins the codes resampleRows gives for fixed rows', async () => {
  expect(RENDER_REVISION, 'Set expected.revision to RENDER_REVISION and record the hashes for it.').toBe(expected.revision);
  const sources = resampleSources();
  assert.equal(
    await sha256(joined(sources.flatMap(({ rows }) => rows))),
    'febb1c6f93e1180e9103250962384579f77bed619d5ad45ec6c6a37e8e3d341e',
    'An input fixture changed. Record its new hash and the resulting hash at the same RENDER_REVISION.',
  );
  const codes = joined(sources.flatMap(({ rows, options }) => Array.from(resampleRows(rows, options))));
  assert.equal(await sha256(codes), expected.resampleRows, revisionMessage);
});

// The source rows of the pinned subsampling: 4-bit grey of 19 by 11 samples onto 6 by 5, whose rows end in a pad nibble of all ones, and the 8-bit RGBA rows of the pinned resampling onto 10 by 7.
const subsampleSources = (): Array<{ rows: Array<Uint8Array<ArrayBuffer>>; options: SubsampleRowsOptions }> => {
  // 4-bit samples packed two to a byte from the most significant bit (ISO 32000-1:2008, 8.9.3).
  const fourBit = Array.from({ length: 11 }, (_, y) => {
    const row = Uint8Array.of(0, 0, 0, 0, 0, 0, 0, 0, 0, 0x0f);
    for (let x = 0; x < 19; x++) {
      row[x >> 1] = (row[x >> 1] ?? 0) | (((x * x * 3 + y * 5 + x * y) % 16) << ((x & 1) === 0 ? 4 : 0));
    }
    return row;
  });
  const [rgba] = resampleSources();
  return [
    { rows: fourBit, options: { width: 19, height: 11, channels: 1, bitsPerComponent: 4, targetWidth: 6, targetHeight: 5 } },
    { rows: rgba?.rows ?? [], options: { width: 37, height: 23, channels: 4, bitsPerComponent: 8, targetWidth: 10, targetHeight: 7 } },
  ];
};

it('pins the rows subsampleRows gives for fixed rows', async () => {
  expect(RENDER_REVISION, 'Set expected.revision to RENDER_REVISION and record the hashes for it.').toBe(expected.revision);
  const sources = subsampleSources();
  assert.equal(
    await sha256(joined(sources.flatMap(({ rows }) => rows))),
    'f2abfc0afdb16e0c5e5e366ed64b22df38b8519235965f4349f7c9b5430c1196',
    'An input fixture changed. Record its new hash and the resulting hash at the same RENDER_REVISION.',
  );
  const picked = joined(sources.flatMap(({ rows, options }) => Array.from(subsampleRows(rows, options))));
  assert.equal(await sha256(picked), expected.subsampleRows, revisionMessage);
});
