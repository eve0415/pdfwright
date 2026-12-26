import type { PlacePageOptions } from '@pdfwright/core';
import type { BuildPdfOptions, TestObject } from '@pdfwright/core/testing';

import {
  OUTPUT_REVISION,
  PdfDictionaryEntries,
  cmyk,
  createDocument,
  createImagePlaneEncoder,
  embedFont,
  gray,
  loadDocument,
  parseOpenTypeFont,
  pdfDate,
  pdfInteger,
  pdfReference,
  placePage,
  prepareFlateImage,
  prepareImage,
  prepareImagePlanes,
  prepareJpegImage,
  pt,
  rect,
  rgb,
  setMetadata,
  srgbProfileBytes,
} from '@pdfwright/core';
import { convertToCmyk, preparePdfX4Pages } from '@pdfwright/core/print';
import { buildPdf, latin1Bytes, latin1Text, streamBody } from '@pdfwright/core/testing';
import { assert, expect, it } from 'vitest';

import { internalsOf } from './document/documentInternals.ts';
import { imageJpeg } from './document/testing/encodedImageFixture.ts';
import { verticalFontOptions } from './font/testing/verticalFontFixture.ts';
import expected from './outputRevisionHashes.json';
import { iccProfileBytes, parametricCurveTag, rgbProfileWithCurve, withMalformedCopyright } from './testing/iccProfileBytes.ts';
import { sharedConversionPage } from './testing/sharedConversionPage.ts';
import { charstringPowerOfTwo, dictNumber, syntheticCff } from './testing/syntheticCff.ts';
import { syntheticGsub } from './testing/syntheticGsub.ts';
import { syntheticTrueType } from './testing/syntheticTrueType.ts';

const revisionMessage = 'Raise OUTPUT_REVISION and record the new hashes when a change to written bytes is intended.';
const expectedInputs = {
  fontProgram: 'bea310daa4da1fefb50d95291fd61fd2be3132d38e86f8ca437acc4bfdf2a9bc',
  rgbJpeg: '4c060bc2a78897bd1f68a98ee5bbd683c73df80e34ec4453a8e3124bbdf763f1',
  cmykJpeg: 'db5864c65ed574ecbdef3ce6160e908ed0fc6207ed498c0c5b985ac4f90ed124',
  sourceRgbProfile: '384b832de3412066743b52a75ee906b6fb9fb8d9e09e936fc2c43223815c6e0a',
  outputProfile: '1db7efd75e78a909fa8db44b5d61787c6d29ea75b9790e8bc9b555b99e563c11',
  placedSource: '692fe6f6df793b3b8759139143ad8e9273b71046d38e2360440aceac4d758ecd',
  sharedResourcesSource: '41f45682b3cdcab030d8fcbddafa63f61a2c5d45c67c10f36b30d11e8a858ba1',
  sharedCategoriesSource: '1d33421a9ce9c420d912d7c0e60db208cd5e022db53434aa16adcbb59974d0de',
  classicSource: 'c668789e7622339851a58bad15d1e0ea6575182ce2e4a7118247c330a35be488',
  streamSource: 'ffcc3876ab8f62210c92463f852e3f7a04ead66c35f79932d33f0689bcbbb4b6',
  progressiveJpeg: 'e806106aafd5b4ec9ae4d83fb6b56b09184f6461c67115701a95c02d439708a0',
  progressiveJpegSource: 'c572ed969c98d830584e60158e61fb8be7e4b740a640274c6e40d48c3a7f23e0',
  damagedStreamsSource: 'ad9bb0c3f37d1ea0cb4f7d76be5cd81ff6632b3cd130993fa959c6c4283db2e0',
  unbalancedSource: '7cf9d93f03b818828da8796659281ea16a4c9d23242785d21d63409a8842bf65',
  repeatedStateSource: 'cf5dced20c2b72f319e869c27ab82874844801c932783dc165d877cfefd006cb',
  cmykPdfXSource: '2d486095e3b423b952b3dbecdbf6266a6323a9ab7c83b3278f19c4f7eb49b420',
  cmykMeshSource: 'ad22e0a4e22f36a8534ceb903447bca2ae33ed66f91732206746bf357c09200b',
  cmykMeshToleranceSource: '8f6dc3e5a2520b0cf57538b71ba22ad5f3080c274a1716209ac003843a85156a',
  cmykProfilesSource: '408854ba9a0cdea2b15bc112ed2ad9e3d27647b8f667861097d1517e1f3f3be7',
  cmykSharedSource: 'ea81450f3f7f1c1620d5474d9e33f1d13ebf2639a049336d1a5cca0ec4253538',
  cffFontProgram: '2dd94ad1c40fbfaaf815e02dfb9a4e6ea810896dd3f850a90d25c567af15af3e',
  verticalFontProgram: 'e485d04371c1b8c632477cec4147da1e1f8f22848f66a558a130887f734f1d81',
  cffVerticalFontProgram: '97c0c2e25fe8eb0fbcf12aad7d3f8bd9ee51f1f7ed223d9d9deda3f0530764ec',
  refusedCffProgram: '716cd7b069eba2535fe1c5c48e4680de257517b4ae87a8c04b1679a33f7b3057',
};
const mediaBox = rect(pt(0), pt(0), pt(100), pt(80));
const date = pdfDate({ year: 2026, month: 3, day: 2, hour: 1, minute: 4, second: 5, offset: 'Z' });

const fileId = '/ID[<000102030405060708090A0B0C0D0E0F><101112131415161718191A1B1C1D1E1F>]';

const sourcePage = (
  resources: string,
  content: string,
  objects: ReadonlyArray<TestObject> = [],
  options: { readonly catalog?: string; readonly trailer?: string; readonly header?: BuildPdfOptions['header']; readonly xref?: 'classic' | 'stream' } = {},
) => {
  const page = { number: 3, body: `<</Type/Page/Parent 2 0 R/MediaBox[0 0 100 80]/Resources<<${resources}>>/Contents 4 0 R>>` };
  return buildPdf(
    [
      {
        xref: options.xref ?? 'classic',
        trailer: `/Root 1 0 R${options.trailer ?? ''}`,
        objects: [
          { number: 1, body: `<</Type/Catalog/Pages 2 0 R${options.catalog ?? ''}>>` },
          { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
          ...(options.xref === 'stream' ? [] : [page]),
          { number: 4, body: streamBody('', content) },
          ...objects,
        ],
        objectStreams: options.xref === 'stream' ? [{ number: 6, members: [page] }] : [],
      },
    ],
    options.header === undefined ? {} : { header: options.header },
  ).bytes;
};

const fontProgram = () =>
  syntheticTrueType({
    name: 'Positioned-Regular',
    unitsPerEm: 1000,
    glyphs: [
      { advance: 500 },
      { advance: 480, box: [0, 0, 400, 700] },
      { advance: 260, box: [0, 0, 180, 500] },
      { advance: 650, box: [0, 0, 600, 700] },
      { advance: 700, box: [0, 0, 650, 700] },
      { advance: 680, box: [0, 0, 600, 650] },
    ],
    characters: [
      [0x66, 1],
      [0x69, 2],
      [0x41, 4],
      [0x56, 5],
      [0xfb_01, 3],
    ],
  });

const positioned = (glyphId: number, xAdvance: number) => ({ glyphId, xAdvance, yAdvance: 0, xOffset: 0, yOffset: 0 });
const ligaturePair = [
  { text: 'fi', glyphs: [positioned(3, 650)] },
  { text: 'A', glyphs: [positioned(4, 610)] },
  { text: 'V', glyphs: [positioned(5, 680)] },
];

const combiningMarks = (): Uint8Array<ArrayBuffer> => {
  const document = createDocument();
  const face = parseOpenTypeFont(
    syntheticTrueType({
      name: 'Combining-Regular',
      unitsPerEm: 2048,
      glyphs: [
        { advance: 1000 },
        { advance: 1440, box: [200, -200, 1160, 1240] },
        { advance: 683, box: [220, 800, 620, 1000] },
        { advance: 1100, box: [200, 1200, 600, 1400] },
        { advance: 0, box: [-560, 160, -320, 400] },
        { advance: 600 },
        { advance: 1440, box: [850, 1250, 1050, 1450] },
      ],
      characters: [
        [0x51, 1],
        [0x3_01, 2],
        [0x3_08, 3],
        [0x1_d1_27, 4],
        [0x61, 1],
        [0x20, 5],
        [0x30_a2, 1],
        [0x30_99, 6],
      ],
    }),
  );
  const font = embedFont(document, face);
  document.addPage({ mediaBox }).draw(content => {
    content.text(text => {
      text.font(font, 20);
      text.matrix(1, 0, 0, 1, 12, 30);
      text.characterSpacing(1.5);
      text.show('Q\u{1D127}\u0301\u0308a \u0301\u{1D127}ア\u3099');
    });
  });
  return document.save().toBytes();
};

// The glyphs of combiningMarks as a CID-keyed CFF font, whose charstrings draw their boxes, with a dot below in place of the musical symbol, shown with marks placed from the ink the charstrings draw.
const cffCombiningMarks = (): Uint8Array<ArrayBuffer> => {
  const document = createDocument();
  const face = parseOpenTypeFont(
    syntheticCff({
      name: 'Cff-Combining-Regular',
      unitsPerEm: 2048,
      glyphs: [
        { advance: 1000 },
        { advance: 1440, box: [200, -200, 1160, 1240] },
        { advance: 683, box: [220, 800, 620, 1000] },
        { advance: 1100, box: [200, 1200, 600, 1400] },
        { advance: 0, box: [-560, -400, -320, -160] },
        { advance: 600 },
        { advance: 1440, box: [850, 1250, 1050, 1450] },
      ],
      characters: [
        [0x51, 1],
        [0x3_01, 2],
        [0x3_08, 3],
        [0x3_23, 4],
        [0x61, 1],
        [0x20, 5],
        [0x30_a2, 1],
        [0x30_99, 6],
      ],
      keying: { kind: 'cid', fontDicts: [{}] },
    }),
  );
  const font = embedFont(document, face);
  document.addPage({ mediaBox }).draw(content => {
    content.text(text => {
      text.font(font, 20);
      text.matrix(1, 0, 0, 1, 12, 30);
      text.characterSpacing(1.5);
      text.show('Q\u0323\u0301\u0308a \u0301\u0323\u30A2\u3099');
    });
  });
  return document.save().toBytes();
};

// A CID-keyed CFF font of 2,048 units to the em with CIDs apart from glyph indexes, two Font DICTs, one with an identity FontMatrix applied after the Top DICT's, and global and local subroutines. Global 0 calls local 0 of the glyph's Font DICT, from glyphs of both, so both local Subr INDEXes are kept whole; the space calls global 2 and nothing calls global 1, which the program leaves out, renumbering the space's call.
const cffFontProgram = () =>
  syntheticCff({
    name: 'Cff-Regular',
    unitsPerEm: 2048,
    glyphs: [
      { advance: 1024, box: [100, 0, 900, 1400] },
      { advance: 1229, box: [20, 0, 1200, 1434], cid: 40, fd: 1 },
      { advance: 1024, box: [100, 0, 950, 1434], cid: 41 },
      { advance: 512, cid: 3, data: [248, 148, 139, 139, 21, 34, 29, 14] },
      { advance: 2048, box: [50, -200, 2000, 1800], cid: 9000, fd: 1 },
    ],
    characters: [
      [0x41, 1],
      [0x42, 2],
      [0x20, 3],
      [0x84_5b, 4],
    ],
    subroutineDepth: 2,
    globalSubrs: [
      [32, 10, 11],
      [144, 6, 11],
      [145, 6, 11],
    ],
    keying: {
      kind: 'cid',
      fontDicts: [
        { defaultWidthX: 1024 },
        {
          fontMatrix: [1, 0, 0, 1, 0, 0],
          localSubrs: [
            [139, 139, 5, 11],
            [140, 139, 5, 11],
          ],
        },
      ],
    },
    extraDict: { private: [227, 11] },
  });

// Text shown with the CFF font, and the same glyphs drawn again under other texts, so that a glyph is copied for each.
const cffFont = (program: Uint8Array): Uint8Array<ArrayBuffer> => {
  const document = createDocument();
  const font = embedFont(document, parseOpenTypeFont(program));
  document.addPage({ mediaBox }).draw(content => {
    content.text(text => {
      text.font(font, 12);
      text.matrix(1, 0, 0, 1, 10, 40);
      text.show('AB \u{845B}A');
      text.drawGlyphs(
        font,
        [
          { text: 'X', glyphs: [positioned(1, 1229)] },
          { text: 'Y', glyphs: [positioned(4, 2000)] },
        ],
        { size: 12, matrix: [1, 0, 0, 1, 10, 20] },
      );
    });
  });
  return document.save().toBytes();
};

// Type 2 charstring integers (Adobe Technical Note #5177, 3.2).
const charstringNumbers = (...values: ReadonlyArray<number>): Array<number> => values.flatMap(dictNumber);

// A CID-keyed CFF font whose glyph A calls global subroutine 0 and then draws two lines of 2^1023, which end past the largest double, so that its walk is refused and the program keeps its global subroutines whole, global 1, which nothing calls, included; B is a square.
const refusedCffProgram = () => {
  const half = charstringPowerOfTwo(1023);
  return syntheticCff({
    name: 'Refused-Regular',
    unitsPerEm: 1000,
    glyphs: [
      { advance: 500 },
      {
        advance: 500,
        cid: 1,
        data: [
          ...charstringNumbers(-107),
          29,
          ...charstringNumbers(0, 0),
          21,
          ...half,
          ...charstringNumbers(0),
          5,
          ...half,
          ...charstringNumbers(0),
          5,
          ...charstringNumbers(0, 100),
          5,
          14,
        ],
      },
      { advance: 500, cid: 2, box: [0, 0, 500, 700] },
    ],
    characters: [
      [0x41, 1],
      [0x42, 2],
    ],
    globalSubrs: [[11], [...charstringNumbers(5), 6, 11]],
    keying: { kind: 'cid', fontDicts: [{}] },
  });
};

// Text shown with the font of refusedCffProgram.
const refusedCffFont = (program: Uint8Array): Uint8Array<ArrayBuffer> => {
  const document = createDocument();
  const font = embedFont(document, parseOpenTypeFont(program));
  document.addPage({ mediaBox }).draw(content => {
    content.text(text => {
      text.font(font, 12);
      text.matrix(1, 0, 0, 1, 10, 40);
      text.show('AB');
    });
  });
  return document.save().toBytes();
};

// A CFF font of 2048 units to the em with VORG, so that vertical metrics are fractions in glyph space.
const cffVerticalFontProgram = () =>
  syntheticCff({
    name: 'CffVertical-Regular',
    unitsPerEm: 2048,
    glyphs: [
      { advance: 2048, box: [100, -200, 1900, 1800] },
      { advance: 2048, box: [100, -200, 1900, 1800], vertical: { advance: 2048, topSideBearing: 0 } },
      { advance: 1229, box: [20, 0, 1200, 1434], vertical: { advance: 2500, topSideBearing: 300 } },
      { advance: 2048, box: [200, -200, 600, 200], vertical: { advance: 2048, topSideBearing: 1600 } },
      { advance: 2048, box: [1400, 1300, 1800, 1700], vertical: { advance: 2048, topSideBearing: 100 } },
    ],
    characters: [
      [0x41, 2],
      [0x30_01, 3],
      [0x6f_22, 1],
    ],
    gsub: syntheticGsub({
      scripts: [{ tag: 'DFLT', defaultLangSys: { features: [0] } }],
      features: [{ tag: 'vert', lookups: [0] }],
      lookups: [{ subtables: [{ format: 1, coverage: { format: 1, glyphs: [3] }, delta: 1 }] }],
    }),
    vertical: { defaultOriginY: 1802, origins: [[2, 1500]] },
  });

// Text shown with both handles of a TrueType font, and vertical text shown and drawn with a CFF font.
const verticalText = (trueType: Uint8Array, cff: Uint8Array): Uint8Array<ArrayBuffer> => {
  const document = createDocument();
  const face = parseOpenTypeFont(trueType);
  const horizontal = embedFont(document, face);
  const vertical = embedFont(document, face, { writingMode: 'vertical' });
  const cffVertical = embedFont(document, parseOpenTypeFont(cff), { writingMode: 'vertical' });
  document.addPage({ mediaBox }).draw(content => {
    content.text(text => {
      text.font(horizontal, 10);
      text.matrix(1, 0, 0, 1, 10, 70);
      text.show('漢ー');
      text.font(vertical, 10);
      text.matrix(1, 0, 0, 1, 80, 70);
      text.show('漢ー、かーA1');
      text.font(cffVertical, 9);
      text.matrix(1, 0, 0, 1, 60, 70);
      text.show('漢、A');
      text.drawGlyphs(
        cffVertical,
        [
          { text: '漢', glyphs: [{ glyphId: 1, xAdvance: 0, yAdvance: -2048, xOffset: 0, yOffset: 0 }] },
          { text: 'A', glyphs: [{ glyphId: 2, xAdvance: 0, yAdvance: -2500, xOffset: 0, yOffset: 0 }] },
        ],
        { size: 9, matrix: [1, 0, 0, 1, 40, 70] },
      );
    });
  });
  return document.save().toBytes();
};

const createdDocument = (inputs: { readonly fontProgram: Uint8Array; readonly rgbJpeg: Uint8Array; readonly cmykJpeg: Uint8Array }) => {
  const document = createDocument({ info: { title: 'Café', modificationDate: date } });
  const fonts = [embedFont(document, parseOpenTypeFont(inputs.fontProgram)), embedFont(document, parseOpenTypeFont(inputs.fontProgram))];
  document.pieceInfo({ data: { Proof: { private: pdfInteger(42) } } });
  const spot = document.separation({ name: 'Varnish #1', alternate: cmyk(0.12, 0.37, 0.08, 0) });
  const rgbSpot = document.separation({ name: 'Gold', alternate: rgb(0.8, 0.5, 0.1) });
  const graySpot = document.separation({ name: 'Pewter', alternate: gray(0.37) });
  const softMask = { width: 2, height: 1, samples: Uint8Array.of(87, 255) };
  const rgbImage = document.image({
    width: 2,
    height: 1,
    colorSpace: 'DeviceRGB',
    bitsPerComponent: 8,
    samples: Uint8Array.of(20, 40, 70, 120, 90, 9),
    softMask,
  });
  const cmykImage = document.image({
    source: prepareImage({ width: 2, height: 1, components: 4, bitsPerComponent: 8, samples: Uint8Array.of(40, 100, 5, 190, 70, 30, 90, 50), softMask }),
    colorSpace: 'DeviceCMYK',
  });
  const tint = document.image({ width: 2, height: 1, colorSpace: spot, bitsPerComponent: 8, samples: Uint8Array.of(60, 200) });
  const mask = document.image({ width: 2, height: 1, colorSpace: 'ImageMask', bitsPerComponent: 1, samples: Uint8Array.of(0x80) });
  const flate = document.image({
    source: prepareFlateImage({
      width: 2,
      height: 1,
      components: 1,
      bitsPerComponent: 8,
      // PNG Sub stores a filter byte followed by differences from the samples to the left (ISO 32000-1:2008, 7.4.4.4).
      data: Uint8Array.fromHex('789c6394580e0000dd00c1'),
      decodeParms: { predictor: 15, columns: 2, colors: 1, bitsPerComponent: 8 },
    }),
    colorSpace: 'DeviceGray',
  });
  const jpeg = document.image({
    source: prepareJpegImage({ width: 8, height: 8, components: 3, bitsPerComponent: 8, data: inputs.rgbJpeg }),
    colorSpace: 'DeviceRGB',
  });
  const invertedJpeg = document.image({
    source: prepareJpegImage({ width: 8, height: 8, components: 4, bitsPerComponent: 8, data: inputs.cmykJpeg }),
    colorSpace: 'DeviceCMYK',
  });
  const group = document.group({ bbox: mediaBox }, content => {
    content.fillColor(graySpot, 0.56);
    content.path(path => path.rect(3, 24, 13, 8));
    content.fill('nonzero');
  });
  group.pieceInfo({ lastModified: date, data: { Proof: { private: pdfInteger(7) } } });
  const page = document.addPage({ mediaBox });
  page.draw(content => {
    for (const [index, font] of fonts.entries()) {
      const x = 8 + index * 40;
      content.text(text => {
        text.font(font, 11);
        text.matrix(1, 0, 0, 1, x, 61);
        text.show('VA');
        text.drawGlyphs(font, ligaturePair, { size: 9, matrix: [1, 0, 0, 1, x, 44] });
        text.drawGlyphs(font, [{ text: 'fi', glyphs: [positioned(2, 270), positioned(1, 460)] }], { size: 9, matrix: [1, 0, 0, 1, x, 30] });
      });
    }
    content.fillColor(spot, 0.37);
    content.path(path => path.rect(5.25, 8, 70, 10));
    content.fill('nonzero');
    [rgbImage, cmykImage, tint, mask, flate, jpeg, invertedJpeg].forEach((image, index) => {
      content.image(image, [8, 0, 0, 5, 6 + 11 * index, 10]);
    });
  });
  page.draw(content => {
    content.path(path => path.rect(2, 20, 97, 55));
    content.clip('nonzero');
    content.lineJoin('round');
    content.lineCap('square');
    content.miterLimit(3.5);
    content.dash([2, 3], 1);
    content.path(path => path.rect(3, 25, 93, 47));
    content.stroke();
    content.fillColor(rgbSpot, 0.42);
    content.path(path => path.rect(81, 48, 10, 14));
    content.fillAndStroke('nonzero');
    content.group(group, [1, 0, 0, 1, 0, 0]);
  });
  return document;
};

const placedSource = () => {
  const deepState = `${'['.repeat(256)}97 0 R${']'.repeat(256)}`;
  return sourcePage(
    '/ExtGState<</T 5 0 R>>/ColorSpace<</FT[/Separation/Spot/DeviceCMYK 6 0 R]>>/Properties<</A 7 0 R/B 8 0 R>>',
    '/T gs /FT cs 0.37 scn /OC /A BDC 3 4 16 9 re f EMC /OC /B BDC 4 5 12 8 re f EMC',
    [
      { number: 5, body: `<</Type/ExtGState/ca 0.65/DeepState${deepState}/Note(a\\(b\\)\\\\c\\r\\351)/X<</FT/Zz>>>>` },
      { number: 6, body: '<</FunctionType 2/Domain[0 1]/C0[0 0 0 0]/C1[0 1 0 0]/N 1>>' },
      { number: 7, body: '<</Type/OCG/Name(A)/Usage<</Print<</PrintState/ON>>/View<</ViewState/ON>>>>>>' },
      { number: 8, body: '<</Type/OCG/Name(B)/Usage<</Print<</PrintState/OFF>>/View<</ViewState/ON>>>>>>' },
      { number: 97, body: '37' },
    ],
    {
      catalog:
        '/OCProperties<</OCGs[7 0 R 8 0 R]/D<</AS[<</Event/Print/Category[/Print/View]/OCGs[7 0 R]>><</Event/Print/Category[/View/Print]/OCGs[8 0 R]>>]>>>>',
      trailer: fileId,
    },
  );
};

// A page drawing two forms without Resources, which read the page's, and an image whose alternate names a group.
const sharedResourcesSource = () => {
  const image = '/Type/XObject/Subtype/Image/Width 1/Height 1/ColorSpace/DeviceGray/BitsPerComponent 8';
  return sourcePage(
    '/XObject<</F 5 0 R/G 6 0 R/I 7 0 R>>',
    '/F Do /G Do q 9 0 0 8 30 31 cm /I Do Q',
    [
      { number: 5, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 9 9]', '0.2 g 0 0 5 7 re f') },
      { number: 6, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 29 29]', '0.4 g 11 12 5 7 re f') },
      { number: 7, body: streamBody(`${image}/Alternates[<</Image 8 0 R/DefaultForPrinting true/OC 9 0 R>>]`, 'A') },
      { number: 8, body: streamBody(image, 'B') },
      { number: 9, body: '<</Type/OCG/Name(A)>>' },
    ],
    { catalog: '/OCProperties<</OCGs[9 0 R]/D<<>>>>', trailer: fileId },
  );
};

// A Type 3 font written directly whose A is the procedure `glyph` and whose Resources hold a property list the procedure does not use.
const glyphFont = (glyph: number, resources: string) =>
  `<</Type/Font/Subtype/Type3/FontBBox[0 0 1000 1000]/FontMatrix[.001 0 0 .001 0 0]/Encoding<</Differences[65/A]>>/FirstChar 65/LastChar 65/Widths[1000]/CharProcs<</A ${String(glyph)} 0 R>>/Resources<<${resources}/Properties<</X<<>>>>>>>>`;

// A page painting two tiling patterns, each showing text in one of the two Type 3 fonts of the Font dictionary both name, the first of which shows the second through it, and drawing two forms that draw a form each through one XObject dictionary and name a graphics state they lack.
const sharedCategoriesSource = () => {
  const tiling = '/PatternType 1/PaintType 1/TilingType 1/BBox[0 0 20 20]/XStep 20/YStep 20/Resources<</Font 7 0 R>>';
  const form = '/Type/XObject/Subtype/Form/BBox[0 0 99 99]';
  return sourcePage(
    '/Pattern<</P 5 0 R/Q 6 0 R>>/XObject<</F 10 0 R/G 11 0 R>>',
    '/Pattern cs /P scn 0 0 40 30 re f /Q scn 50 0 30 40 re f /F Do /G Do',
    [
      { number: 5, body: streamBody(tiling, 'BT /K 18 Tf 1 1 Td (A) Tj ET') },
      { number: 6, body: streamBody(tiling, 'BT /L 12 Tf 1 1 Td (A) Tj ET') },
      { number: 7, body: `<</K${glyphFont(8, '/Font 7 0 R')}/L${glyphFont(9, '')}>>` },
      { number: 8, body: streamBody('', '1000 0 d0 0 0 900 200 re f BT /L 600 Tf 0 300 Td (A) Tj ET') },
      { number: 9, body: streamBody('', '1000 0 d0 0 0 m 900 0 l 500 800 l f') },
      { number: 10, body: streamBody(`${form}/Resources<</XObject 12 0 R>>`, '/Missing gs 0.2 g /D Do') },
      { number: 11, body: streamBody(`${form}/Resources<</XObject 12 0 R>>`, '/Missing gs 0.4 g /E Do') },
      { number: 12, body: '<</D 13 0 R/E 14 0 R>>' },
      { number: 13, body: streamBody(`${form}/Resources<<>>`, '0 50 20 30 re f') },
      { number: 14, body: streamBody(`${form}/Resources<<>>`, '50 60 30 20 re f') },
    ],
    { trailer: fileId },
  );
};

const placedPage = (bytes: Uint8Array, options: PlacePageOptions = {}) => {
  const source = loadDocument(bytes, { maxNesting: 257 });
  const target = createDocument();
  const form = placePage(target, source, 0, options);
  target.addPage({ mediaBox }).draw(content => {
    content.form(form, [0.75, 0, 0, 0.75, 7, 12]);
  });
  return target.save().toBytes();
};

const editedSource = (xref: 'classic' | 'stream') =>
  sourcePage('', '0 g 0 0 5 7 re f', [{ number: 5, generation: 2, body: '37' }], {
    xref,
    header: xref === 'classic' ? '%PDF-1.4' : '%PDF-1.7',
    trailer: fileId,
  });

const editedDocument = (source: Uint8Array, revisions: 'remove' | 'keep') => {
  const document = loadDocument(source);
  setMetadata(document, { title: 'Proof (révisé)', modificationDate: date }, { documentId: { value: 'uuid:00000000-0000-0000-0000-000000000001' }, revisions });
  document.replaceStreamData(pdfReference(4, 0), new TextEncoder().encode('0.3 g 2 4 5 7 re f'), { filter: 'FlateDecode' });
  document.page(0).appendContent(content => {
    content.fillColor(cmyk(0.3, 0, 0.5, 0.2));
    content.path(path => path.rect(10, 12, 15, 17));
    content.fill('evenodd');
  });
  return document;
};

const progressiveJpegEdit = (source: Uint8Array, data: Uint8Array): Uint8Array<ArrayBuffer> => {
  const document = loadDocument(source);
  const image = document.image({ source: prepareJpegImage({ width: 8, height: 8, components: 1, bitsPerComponent: 8, data }), colorSpace: 'DeviceGray' });
  document.page(0).appendContent(content => {
    content.image(image, [8, 0, 0, 8, 0, 0]);
  });
  return document.save({ mode: 'incremental' }).toBytes();
};

const formBody = (content: string): string => streamBody('/Type/XObject/Subtype/Form/BBox[0 0 100 80]', content);

// A page that draws four forms: form 10 is followed by the keyword endxxx in place of endobj, the endobj of form 11 runs into the header of form 12, and form 13 has 2,000 spaces between the keyword stream and its end-of-line marker.
const damagedStreamsSource = (): Uint8Array<ArrayBuffer> => {
  const file = sourcePage('/XObject<</A 10 0 R/B 11 0 R/C 12 0 R/D 13 0 R>>', '/A Do /B Do /C Do /D Do', [
    { number: 10, body: `${formBody('1 0 0 rg 0 0 10 10 re f')}\nendxxx` },
    { number: 11, body: formBody('0 1 0 rg 10 0 10 10 re f') },
    { number: 12, body: formBody('0 0 1 rg 20 0 10 10 re f') },
    { number: 13, body: formBody('0 g 30 0 10 10 re f').replace('stream\n', `stream${' '.repeat(2000)}\n`) },
  ]);
  return latin1Bytes(latin1Text(file).replace('endobj\n12 0 obj', 'endobj12 0 obj\n'));
};

const repeatedAppend = (source: Uint8Array): Uint8Array<ArrayBuffer> => {
  const document = loadDocument(source);
  const page = document.page(0);
  page.appendContent(content => {
    content.path(path => path.rect(10, 12, 15, 17));
    content.fill('nonzero');
  });
  page.appendContent(new TextEncoder().encode('0.5 g 3 4 5 6 re f'));
  page.appendContent(content => {
    content.path(path => path.rect(30, 12, 15, 17));
    content.stroke();
  });
  return document.save({ mode: 'incremental' }).toBytes();
};

const repeatedState = (source: Uint8Array): Uint8Array<ArrayBuffer> => {
  const document = loadDocument(source);
  for (const x of [3, 21]) {
    document.page(0).appendContent(content => {
      content.graphicsState({ fillAlpha: 0.35 });
      content.path(path => path.rect(x, 12, 15, 17));
      content.fill('nonzero');
    });
  }
  document.replaceStreamData(pdfReference(5, 0), new TextEncoder().encode('replaced'), { filter: 'FlateDecode' });
  return document.save({ mode: 'incremental' }).toBytes();
};

// A page that sets a TrimBox and an ArtBox, prepared for PDF/X-4.
const preparedBoxes = (): Uint8Array<ArrayBuffer> => {
  const source = createDocument();
  source.addPage({ mediaBox, trimBox: rect(pt(5), pt(5), pt(95), pt(75)), artBox: rect(pt(10), pt(10), pt(60), pt(50)) }).draw(content => {
    content.fillColor(cmyk(0, 0.5, 0, 0.25));
    content.path(path => path.rect(10, 10, 50, 40));
    content.fill('nonzero');
  });
  const document = loadDocument(source.save().toBytes());
  preparePdfX4Pages(document);
  return document.save({ mode: 'full' }).toBytes();
};

const undrawnGradient = (source: Uint8Array, profile: Uint8Array): Uint8Array<ArrayBuffer> => {
  const document = loadDocument(source);
  const space = document.iccBased({ profile });
  document.shading({
    kind: 'axial',
    start: [10, 0],
    end: [30, 5],
    stops: [
      { offset: 0, color: space.color(1, 0.5, 0) },
      { offset: 0.25, color: space.color(0, 0.25, 1) },
    ],
  });
  return document.save({ mode: 'incremental' }).toBytes();
};

const incrementalXrefStream = (source: Uint8Array) => {
  const document = editedDocument(source, 'keep');
  document.delete(pdfReference(5, 2));
  const internals = internalsOf(document);
  assert.isDefined(internals);
  // A produced stream can be written with an indirect Length (ISO 32000-1:2008, 7.3.10).
  internals.objects.setProduced(pdfReference(4, 0), new PdfDictionaryEntries(), function* () {
    yield new TextEncoder().encode('0.3 g ');
    yield new TextEncoder().encode('2 4 5 7 re f');
  });
  return document.save({ mode: 'incremental' });
};

const streamBytes = async (stream: ReadableStream<Uint8Array>): Promise<Uint8Array<ArrayBuffer>> => new Uint8Array(await new Response(stream).arrayBuffer());

// ICC.1:2022, 10.10: a lut16Type with two-point identity tables and two grid points per input channel.
const lut16 = (inputs: number, outputs: number, corners: ReadonlyArray<number>) => {
  const ramp = [0, 65_535];
  const inputTables = Array.from({ length: inputs }, () => ramp).flat();
  const outputTables = Array.from({ length: outputs }, () => ramp).flat();
  const samples = [...inputTables, ...corners, ...outputTables];
  const lut = new Uint8Array(52 + samples.length * 2);
  const view = new DataView(lut.buffer);
  lut.set(new TextEncoder().encode('mft2'));
  lut.set([inputs, outputs, 2], 8);
  for (const offset of [12, 28, 44]) {
    view.setInt32(offset, 65_536);
  }
  view.setUint16(48, 2);
  view.setUint16(50, 2);
  for (const [index, sample] of samples.entries()) {
    view.setUint16(52 + 2 * index, sample);
  }
  return lut;
};

const outputProfile = () => {
  const toCmyk = Array.from({ length: 8 }, (_, index) => [
    (index & 2) === 0 ? 2000 : 45_000,
    (index & 1) === 0 ? 5000 : 38_000,
    (index & 1) === 0 ? 43_000 : 8000,
    (index & 4) === 0 ? 50_000 : 3000,
  ]).flat();
  const toLab = Array.from({ length: 16 }, (_, index) => [
    (index & 1) === 0 ? 61_000 : 8000,
    (index & 4) === 0 ? 28_000 : 47_000,
    (index & 2) === 0 ? 26_000 : 42_000,
  ]).flat();
  const aToB = lut16(4, 3, toLab);
  const bToA = lut16(3, 4, toCmyk);
  return iccProfileBytes({
    profileClass: 'prtr',
    colorSpace: 'CMYK',
    pcs: 'Lab ',
    tags: [
      ['A2B0', aToB],
      ['A2B1', aToB],
      ['B2A0', bToA],
      ['B2A1', bToA],
    ],
  });
};

const conversionOptions = (profiles: { readonly sourceRgbProfile: Uint8Array; readonly outputProfile: Uint8Array }) => ({
  sourceRgbProfile: profiles.sourceRgbProfile,
  outputProfile: profiles.outputProfile,
  outputIntent: { outputConditionIdentifier: 'Proof press', info: 'Synthetic CMYK' },
});

const cmykPdfXSource = () => {
  const resources =
    '/ColorSpace<</SP[/Separation/Gold/DeviceRGB<</FunctionType 2/Domain[0 1]/C0[1 1 1]/C1[0.8 0.6 0.1]/N 1>>]/IX[/Indexed/DeviceRGB 1<FF50301080CC>]>>/XObject<</Im 5 0 R/Fm 7 0 R>>/Shading<</Sh 6 0 R>>/ExtGState<</GS<</SMask<</S/Luminosity/G 8 0 R>>>>>>';
  const content =
    '0.2 0.5 0.8 rg 0 0 20 10 re f /SP cs 0.4 scn 10 10 20 20 re f /IX cs 1 sc 30 30 10 10 re f q 10 0 0 10 50 50 cm /Im Do Q /Sh sh q /GS gs /Fm Do Q';
  return sourcePage(resources, content, [
    {
      number: 5,
      body: streamBody(
        '/Type/XObject/Subtype/Image/Width 2/Height 1/ColorSpace/DeviceRGB/BitsPerComponent 8',
        latin1Text(Uint8Array.of(12, 83, 200, 90, 153, 66)),
      ),
    },
    {
      number: 6,
      body: '<</ShadingType 2/ColorSpace/DeviceRGB/Coords[0 0 43 19]/Function<</FunctionType 2/Domain[0 1]/C0[0.1 0.8 0.3]/C1[0.9 0.4 0.2]/N 2>>>>',
    },
    {
      number: 7,
      body: streamBody(
        '/Type/XObject/Subtype/Form/BBox[0 0 10 10]/Group<</S/Transparency/CS/DeviceRGB/I true>>/Resources<<>>',
        '0.7 0.1 0.3 rg 0 0 10 10 re f BI /W 1 /H 1 /BPC 8 /CS /RGB /F /AHx ID 4DC325> EI',
      ),
    },
    {
      number: 8,
      body: streamBody(
        '/Type/XObject/Subtype/Form/BBox[0 0 10 10]/Group<</S/Transparency/CS/DeviceRGB/I true>>/Resources<<>>',
        '0.8 0.4 0.2 rg 0 0 10 10 re f',
      ),
    },
  ]);
};

// The CalRGB space's (1, 1, 1) is a mid grey, the curves of the ICCBased space give 0.0625, 0.25 and 0 (ICC.1:2022, 10.18, Table 68), and tint 0 gives red 0.25 where the logarithm of 0.01 truncates to -2 and 0.5 where it truncates to -1.
const cmykProfilesSource = () =>
  sourcePage(
    '/ColorSpace<</CR[/CalRGB<</WhitePoint[0.9642 1 0.8249]/Matrix[0.2 0.1 0.05 0.15 0.3 0.05 0.05 0.05 0.3]>>]/NB[/ICCBased 5 0 R]/SP[/Separation/Gold/DeviceRGB 6 0 R]>>',
    '/CR cs 1 1 1 sc 0 0 20 10 re f /NB cs 0.5 0.75 0.1875 sc 20 0 20 10 re f /SP cs 0 scn 40 0 20 10 re f',
    [
      { number: 5, body: streamBody('/N 3', latin1Text(withMalformedCopyright(rgbProfileWithCurve(parametricCurveTag(3, [2, 1, -0.25, 0.5, 0.125]))))) },
      { number: 6, body: streamBody('/FunctionType 4/Domain[0 1]/Range[0 1 0 1 0 1]', '{ 0.99 mul 0.01 add log truncate 3 add 4 div 0.5 0.25 }') },
    ],
  );

const cmykMeshSource = () => {
  // ISO 32000-1:2008, 8.7.4.5.7: flag 0, twelve boundary points and four corner colours.
  const patch = Uint8Array.of(
    0,
    20,
    20,
    40,
    75,
    65,
    90,
    95,
    60,
    110,
    55,
    117,
    36,
    125,
    15,
    96,
    0,
    65,
    5,
    40,
    10,
    30,
    13,
    25,
    16,
    200,
    60,
    70,
    50,
    170,
    100,
    60,
    85,
    190,
    160,
    150,
    40,
  );
  const entries = '/ShadingType 6/ColorSpace/DeviceRGB/BitsPerCoordinate 8/BitsPerComponent 8/BitsPerFlag 8/Decode[0 8 0 8 0 1 0 1 0 1]';
  return sourcePage('/Shading<</Mesh 5 0 R>>', '/Mesh sh', [{ number: 5, body: streamBody(entries, latin1Text(patch)) }]);
};

const cmykMeshToleranceSource = () => {
  // ISO 32000-1:2008, 8.7.4.5.7: flag 0, twelve boundary points and four equal corner colours. Only the side from the first point to the fourth is curved, and its middle lies (33, 56) × 3/8, a length of 65 × 3/8, from that of its chord, a thousandth of the 24375 between the corners, all in steps of 1/1024 unit.
  const end = 24_375;
  const points = [0, 0, 16, 8028, 17, 16_403, 0, end, 0, end, end, end, end, end, end, end, end, 0, end, 0, end, 0, 0, 0];
  const patch = Uint8Array.of(0, ...points.flatMap(value => [value >> 8, value & 255]), ...[1, 2, 3, 4].flatMap(() => [200, 60, 70]));
  const entries =
    '/ShadingType 6/ColorSpace/DeviceRGB/BitsPerCoordinate 16/BitsPerComponent 8/BitsPerFlag 8/Decode[0 63.9990234375 0 63.9990234375 0 1 0 1 0 1]';
  return sourcePage('/Shading<</Mesh 5 0 R>>', '3 0 0 3 0 0 cm /Mesh sh', [{ number: 5, body: streamBody(entries, latin1Text(patch)) }]);
};

const optionalContent = (): Uint8Array<ArrayBuffer> => {
  const document = createDocument();
  const artwork = document.optionalContentGroup('Café');
  const white = document.optionalContentGroup('白ベタ');
  const form = document.group({ bbox: mediaBox }, content => {
    content.optionalContent(white, drawing => {
      drawing.fillColor(cmyk(0, 0, 0, 0.68));
      drawing.path(path => path.rect(30, 40, 10, 20));
      drawing.fill('nonzero');
    });
  });
  document.addPage({ mediaBox }).draw(content => {
    content.optionalContent(artwork, drawing => {
      drawing.path(path => path.rect(0, 0, 10, 20));
      drawing.stroke();
    });
    content.group(form, [1, 0, 0, 1, 0, 0]);
  });
  return document.save().toBytes();
};

const optionalContentStates = (): Uint8Array<ArrayBuffer> => {
  const document = createDocument();
  const artwork = document.optionalContentGroup('Café');
  const white = document.optionalContentGroup('白ベタ', { visible: false });
  const cut = document.optionalContentGroup('Cut', { locked: true });
  document.optionalContentGroup('Notes', { visible: false, locked: true });
  document.addPage({ mediaBox }).draw(content => {
    content.optionalContent(white, drawing => {
      drawing.fillColor(cmyk(0, 0, 0, 0.68));
      drawing.path(path => path.rect(30, 40, 10, 20));
      drawing.fill('nonzero');
    });
    content.optionalContent(artwork, drawing => {
      drawing.path(path => path.rect(0, 0, 10, 20));
      drawing.stroke();
    });
    content.optionalContent(cut, drawing => {
      drawing.path(path => path.rect(2, 2, 6, 6));
      drawing.stroke();
    });
  });
  return document.save().toBytes();
};

const optionalContentOrder = (): Uint8Array<ArrayBuffer> => {
  const document = createDocument();
  const artwork = document.optionalContentGroup('Café');
  const white = document.optionalContentGroup('白ベタ');
  const cut = document.optionalContentGroup('Cut');
  const varnish = document.optionalContentGroup('Varnish');
  document.optionalContentGroup('Notes');
  document.optionalContentOrder([
    cut,
    {
      label: '版 Plates',
      children: [
        { group: white, children: [artwork] },
        { group: varnish, children: [] },
      ],
    },
  ]);
  document.addPage({ mediaBox }).draw(content => {
    content.optionalContent(white, drawing => {
      drawing.fillColor(cmyk(0, 0, 0, 0.68));
      drawing.path(path => path.rect(30, 40, 10, 20));
      drawing.fill('nonzero');
    });
    content.optionalContent(artwork, drawing => {
      drawing.path(path => path.rect(0, 0, 10, 20));
      drawing.stroke();
    });
  });
  return document.save().toBytes();
};

const imagePlanes = (level?: 1): Uint8Array<ArrayBuffer> => {
  // Wide enough that the colour plane fills more than one block of a flate run.
  const width = 300;
  const height = 240;
  const options = level === undefined ? {} : { level };
  const color = createImagePlaneEncoder({ width, height, components: 4 }, options);
  const softMask = createImagePlaneEncoder({ width, height, components: 1 }, options);
  const colorRow = new Uint8Array(width * 4);
  const maskRow = new Uint8Array(width);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      colorRow.set([x & 255, (x * y) & 255, y, (x ^ y) & 31], x * 4);
      maskRow[x] = x < y ? 255 : (x - y) & 255;
    }
    color.push(colorRow);
    softMask.push(maskRow);
  }
  const document = createDocument();
  const image = document.image({ source: prepareImagePlanes({ color: color.finish(), softMask: softMask.finish() }), colorSpace: 'DeviceCMYK' });
  document.addPage({ mediaBox }).draw(content => {
    content.image(image, [100, 0, 0, 80, 0, 0]);
  });
  return document.save().toBytes();
};

const sha256 = async (bytes: Uint8Array<ArrayBuffer>): Promise<string> => new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)).toHex();
const hashBytes = async (entries: Readonly<Record<string, Uint8Array<ArrayBuffer>>>) =>
  Object.fromEntries(await Promise.all(Object.entries(entries).map(async ([name, bytes]) => [name, await sha256(bytes)] as const)));

it('pins the core output revision and written PDF bytes', async () => {
  expect(OUTPUT_REVISION, 'Set expected.revision to OUTPUT_REVISION and record the hashes for it.').toBe(expected.revision);
  const inputs = {
    fontProgram: Uint8Array.from(fontProgram()),
    rgbJpeg: Uint8Array.from(imageJpeg(3)),
    cmykJpeg: Uint8Array.from(imageJpeg(4)),
    sourceRgbProfile: Uint8Array.from(srgbProfileBytes()),
    outputProfile: Uint8Array.from(outputProfile()),
    placedSource: placedSource(),
    sharedResourcesSource: sharedResourcesSource(),
    sharedCategoriesSource: sharedCategoriesSource(),
    classicSource: editedSource('classic'),
    streamSource: editedSource('stream'),
    progressiveJpeg: Uint8Array.from(imageJpeg(1, true)),
    progressiveJpegSource: sourcePage('', '', [], { header: '%PDF-1.2', trailer: fileId }),
    damagedStreamsSource: damagedStreamsSource(),
    unbalancedSource: sourcePage('', 'Q 0 g q /A BMC BT 0.5 0 0 0.5 0 0 Tm 0 0 5 7 re', [], { trailer: fileId }),
    repeatedStateSource: sourcePage(
      '',
      '',
      [
        { number: 5, body: streamBody('/DL 3', 'abc') },
        { number: 9, body: '/1.7' },
      ],
      { header: '%PDF-1.3', catalog: '/Version 9 0 R', trailer: fileId },
    ),
    cmykPdfXSource: cmykPdfXSource(),
    cmykMeshSource: cmykMeshSource(),
    cmykMeshToleranceSource: cmykMeshToleranceSource(),
    cmykProfilesSource: cmykProfilesSource(),
    cmykSharedSource: sharedConversionPage(fileId),
    cffFontProgram: Uint8Array.from(cffFontProgram()),
    verticalFontProgram: Uint8Array.from(syntheticTrueType(verticalFontOptions)),
    cffVerticalFontProgram: Uint8Array.from(cffVerticalFontProgram()),
    refusedCffProgram: Uint8Array.from(refusedCffProgram()),
  };
  assert.deepEqual(
    await hashBytes(inputs),
    expectedInputs,
    'An input fixture changed. Record its new hash and any resulting PDF hashes at the same OUTPUT_REVISION.',
  );
  const document = createdDocument(inputs);
  const edited = editedDocument(inputs.classicSource, 'remove');
  const pdfx = loadDocument(inputs.cmykPdfXSource);
  convertToCmyk(pdfx, {
    ...conversionOptions(inputs),
    pdfx: { metadataDate: date, trapped: 'False', documentId: 'uuid:00000000-0000-0000-0000-000000000002' },
  });
  const mesh = loadDocument(inputs.cmykMeshSource);
  convertToCmyk(mesh, conversionOptions(inputs));
  const meshTolerance = loadDocument(inputs.cmykMeshToleranceSource);
  convertToCmyk(meshTolerance, conversionOptions(inputs));
  const profiles = loadDocument(inputs.cmykProfilesSource);
  convertToCmyk(profiles, conversionOptions(inputs));
  const shared = loadDocument(inputs.cmykSharedSource);
  convertToCmyk(shared, conversionOptions(inputs));
  const outputs = {
    classic: document.save({ objectStreams: 'preserve' }).toBytes(),
    packed: document.save({ objectStreams: 'generate' }).toBytes(),
    combiningMarks: combiningMarks(),
    cffCombiningMarks: cffCombiningMarks(),
    placed: placedPage(inputs.placedSource),
    placedSelection: placedPage(inputs.placedSource, { optionalContent: { on: [pdfReference(8, 0)] } }),
    placedSharedResources: placedPage(inputs.sharedResourcesSource, { optionalContent: { on: [] } }),
    placedSharedCategories: placedPage(inputs.sharedCategoriesSource, { optionalContent: { on: [] } }),
    edited: edited.save({ mode: 'full' }).toBytes(),
    editedPacked: edited.save({ mode: 'full', objectStreams: 'generate' }).toBytes(),
    preservedObjectStreams: loadDocument(inputs.streamSource).save({ mode: 'full', objectStreams: 'preserve' }).toBytes(),
    incrementalClassic: await streamBytes(editedDocument(inputs.classicSource, 'keep').save({ mode: 'incremental' }).toStream()),
    incrementalXrefStream: await streamBytes(incrementalXrefStream(inputs.streamSource).toStream()),
    progressiveJpegEdit: progressiveJpegEdit(inputs.progressiveJpegSource, inputs.progressiveJpeg),
    undrawnGradient: undrawnGradient(inputs.progressiveJpegSource, inputs.sourceRgbProfile),
    damagedStreams: loadDocument(inputs.damagedStreamsSource).save({ mode: 'full' }).toBytes(),
    repeatedAppend: repeatedAppend(inputs.unbalancedSource),
    repeatedState: repeatedState(inputs.repeatedStateSource),
    cmykPdfX: await streamBytes(pdfx.save({ mode: 'full' }).toStream()),
    preparedBoxes: preparedBoxes(),
    cmykMesh: mesh.save({ mode: 'full' }).toBytes(),
    cmykMeshTolerance: meshTolerance.save({ mode: 'full' }).toBytes(),
    cmykProfiles: profiles.save({ mode: 'full' }).toBytes(),
    cmykShared: shared.save({ mode: 'full' }).toBytes(),
    cffFont: cffFont(inputs.cffFontProgram),
    refusedCffFont: refusedCffFont(inputs.refusedCffProgram),
    verticalText: verticalText(inputs.verticalFontProgram, inputs.cffVerticalFontProgram),
    optionalContent: optionalContent(),
    optionalContentStates: optionalContentStates(),
    optionalContentOrder: optionalContentOrder(),
    imagePlanes: imagePlanes(),
    fastImagePlanes: imagePlanes(1),
  };
  assert.deepEqual(await hashBytes(outputs), expected.hashes, revisionMessage);
});
