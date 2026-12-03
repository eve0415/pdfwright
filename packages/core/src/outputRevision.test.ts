import type { BuildPdfOptions, TestObject } from '@pdfwright/core/testing';

import {
  OUTPUT_REVISION,
  PdfDictionaryEntries,
  cmyk,
  convertToCmyk,
  createDocument,
  deflateZlib,
  embedFont,
  gray,
  loadDocument,
  parseTrueTypeFont,
  pdfDate,
  pdfInteger,
  pdfReference,
  placePage,
  prepareFlateImage,
  prepareImage,
  prepareJpegImage,
  pt,
  rect,
  rgb,
  setMetadata,
  srgbProfileBytes,
} from '@pdfwright/core';
import { buildPdf, latin1Text, streamBody } from '@pdfwright/core/testing';
import { assert, expect, it } from 'vitest';

import { internalsOf } from './document/documentInternals.ts';
import { imageJpeg } from './document/encodedImageFixture.ts';
import { ligaturePair, positioned } from './document/glyphRunFixture.ts';
import { iccProfileBytes } from './testing/iccProfileBytes.ts';
import { syntheticTrueType } from './testing/syntheticTrueType.ts';

const expected = {
  revision: 1,
  hashes: {
    classic: 'b7a482bc6ac6fddbffcc353ae531fe3857f38d4750ae32781419716bbbcb10eb',
    packed: '0a326d70a7c38c3367725e045bf65a9c81c3c7860f7ce3a2e429ab7f388e67e4',
    placed: '577c26cec64c3ef9b45018f07e9b5d2b8ac316159ad5e12ad38d3507100339ff',
    edited: '0b9c12d2290b8f78b70544def93611c3167676637263cb54dc4557d16a747830',
    editedPacked: 'bddef7e843316bb5c0053bae8e95155c8d47576b420667392f680c85c47d01fb',
    preservedObjectStreams: '4b966cf0379b775035abe8800c901b59303086e05c72848ed24f0c0401d3e039',
    incrementalClassic: '1fce277af190765cef19c5b2fe3addd78733023f216164304e6b436be1b69de7',
    incrementalXrefStream: '5ad842e78a3e6b82f8e980c2437da76afba2e3e291fb9bd6ba5c3d6dc0a9b7c5',
    cmykPdfX: '70ac83c750b70e2c6e8da660d8c917db6869059bc92ec46bbe9f32fb91fb4515',
    cmykMesh: '254903e7c733fc9bc960625bafff70b68ca2825833c2a1d89775f85bce4faeb4',
  },
};

const revisionMessage = 'Raise OUTPUT_REVISION and record the new hashes when a change to written bytes is intended.';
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

const createdDocument = () => {
  const document = createDocument({ info: { title: 'Café', modificationDate: date } });
  const program = fontProgram();
  const fonts = [embedFont(document, parseTrueTypeFont(program)), embedFont(document, parseTrueTypeFont(program))];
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
      data: deflateZlib(Uint8Array.of(1, 24, 167)),
      decodeParms: { predictor: 15, columns: 2, colors: 1, bitsPerComponent: 8 },
    }),
    colorSpace: 'DeviceGray',
  });
  const jpeg = document.image({
    source: prepareJpegImage({ width: 8, height: 8, components: 3, bitsPerComponent: 8, data: imageJpeg(3) }),
    colorSpace: 'DeviceRGB',
  });
  const invertedJpeg = document.image({
    source: prepareJpegImage({ width: 8, height: 8, components: 4, bitsPerComponent: 8, data: imageJpeg(4) }),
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

const placedPage = () => {
  const deepState = `${'['.repeat(256)}97 0 R${']'.repeat(256)}`;
  const source = loadDocument(
    sourcePage(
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
      },
    ),
    { maxNesting: 257 },
  );
  const target = createDocument();
  const form = placePage(target, source, 0);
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

const incrementalXrefStream = (source: Uint8Array) => {
  const document = editedDocument(source, 'keep');
  document.delete(pdfReference(5, 2));
  const internals = internalsOf(document);
  assert.isDefined(internals);
  // ISO 32000-1:2008, 7.3.10: a produced stream can be written with an indirect Length.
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

const conversionOptions = () => ({
  sourceRgbProfile: srgbProfileBytes(),
  outputProfile: outputProfile(),
  outputIntent: { outputConditionIdentifier: 'Proof press', info: 'Synthetic CMYK' },
});

const convertedPdfX = () => {
  const resources =
    '/ColorSpace<</SP[/Separation/Gold/DeviceRGB<</FunctionType 2/Domain[0 1]/C0[1 1 1]/C1[0.8 0.6 0.1]/N 1>>]/IX[/Indexed/DeviceRGB 1<FF50301080CC>]>>/XObject<</Im 5 0 R/Fm 7 0 R>>/Shading<</Sh 6 0 R>>/ExtGState<</GS<</SMask<</S/Luminosity/G 8 0 R>>>>>>';
  const content =
    '0.2 0.5 0.8 rg 0 0 20 10 re f /SP cs 0.4 scn 10 10 20 20 re f /IX cs 1 sc 30 30 10 10 re f q 10 0 0 10 50 50 cm /Im Do Q /Sh sh q /GS gs /Fm Do Q';
  const document = loadDocument(
    sourcePage(resources, content, [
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
    ]),
  );
  convertToCmyk(document, {
    ...conversionOptions(),
    pdfx: { metadataDate: date, trapped: 'False', documentId: 'uuid:00000000-0000-0000-0000-000000000002' },
  });
  return document.save({ mode: 'full' });
};

const convertedMesh = () => {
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
  const document = loadDocument(sourcePage('/Shading<</Mesh 5 0 R>>', '/Mesh sh', [{ number: 5, body: streamBody(entries, latin1Text(patch)) }]));
  convertToCmyk(document, conversionOptions());
  return document.save({ mode: 'full' }).toBytes();
};

const sha256 = async (bytes: Uint8Array<ArrayBuffer>): Promise<string> => new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)).toHex();

it('pins the core output revision and written PDF bytes', async () => {
  expect(OUTPUT_REVISION).toBe(expected.revision);
  const document = createdDocument();
  const classicSource = editedSource('classic');
  const streamSource = editedSource('stream');
  const edited = editedDocument(classicSource, 'remove');
  assert.deepEqual(
    {
      classic: await sha256(document.save({ objectStreams: 'preserve' }).toBytes()),
      packed: await sha256(document.save({ objectStreams: 'generate' }).toBytes()),
      placed: await sha256(placedPage()),
      edited: await sha256(edited.save({ mode: 'full' }).toBytes()),
      editedPacked: await sha256(edited.save({ mode: 'full', objectStreams: 'generate' }).toBytes()),
      preservedObjectStreams: await sha256(loadDocument(streamSource).save({ mode: 'full', objectStreams: 'preserve' }).toBytes()),
      incrementalClassic: await sha256(await streamBytes(editedDocument(classicSource, 'keep').save({ mode: 'incremental' }).toStream())),
      incrementalXrefStream: await sha256(await streamBytes(incrementalXrefStream(streamSource).toStream())),
      cmykPdfX: await sha256(await streamBytes(convertedPdfX().toStream())),
      cmykMesh: await sha256(convertedMesh()),
    },
    expected.hashes,
    revisionMessage,
  );
});
