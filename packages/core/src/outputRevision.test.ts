import type { TestObject } from '@pdfwright/core/testing';

import {
  OUTPUT_REVISION,
  cmyk,
  convertToCmyk,
  createDocument,
  deflateZlib,
  embedFont,
  loadDocument,
  pdfDate,
  pdfReference,
  placePage,
  prepareFlateImage,
  prepareImage,
  prepareJpegImage,
  pt,
  rect,
  setMetadata,
  srgbProfileBytes,
} from '@pdfwright/core';
import { buildPdf, latin1Text, streamBody } from '@pdfwright/core/testing';
import { assert, expect, it } from 'vitest';

import { imageJpeg } from './document/encodedImageFixture.ts';
import { glyphFont, ligaturePair, positioned } from './document/glyphRunFixture.ts';
import { iccProfileBytes } from './testing/iccProfileBytes.ts';

const expected = {
  revision: 1,
  hashes: {
    classic: 'ebb834ba95d875b437107263687ad9e0293a83a0111915047f8e18774ed8d917',
    packed: 'a2b8c446cb7e05cfbbe26e728a5eaa4979109ede09383aa8e023a997476f123b',
    placed: '42d5fdc3e130b7b3cfa20e68f8d68c90d6eb1bdb45c01eaf62c63cd9d88a027f',
    edited: '77822cdf319eb696e26f70e4c7c4384248bd4d0737cdd61eaabbc32a20335ae1',
    incrementalStream: '7cc52a39c2805a733a8193ccad2651bc48c06a65320b9c3f695892af4a9602c3',
    cmykPdfX: 'ea062a14e5419b0ebaa69d03e5c7b0c30a603d65cfab1858cd0f7fb08416cb2b',
    cmykMesh: '254903e7c733fc9bc960625bafff70b68ca2825833c2a1d89775f85bce4faeb4',
  },
};

const revisionMessage = 'Raise OUTPUT_REVISION and record the new hashes when a change to written bytes is intended.';
const mediaBox = rect(pt(0), pt(0), pt(100), pt(80));
const date = pdfDate({ year: 2026, month: 3, day: 2, hour: 1, minute: 4, second: 5, offset: 'Z' });

const sourcePage = (resources: string, content: string, objects: ReadonlyArray<TestObject> = []) =>
  buildPdf([
    {
      xref: 'classic',
      trailer: '/Root 1 0 R',
      objects: [
        { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
        { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
        { number: 3, body: `<</Type/Page/Parent 2 0 R/MediaBox[0 0 100 80]/Resources<<${resources}>>/Contents 4 0 R>>` },
        { number: 4, body: streamBody('', content) },
        ...objects,
      ],
    },
  ]).bytes;

const createdDocument = () => {
  const document = createDocument({ info: { title: 'Café', modificationDate: date } });
  const font = embedFont(document, glyphFont);
  const spot = document.separation({ name: 'Varnish #1', alternate: cmyk(0.12, 0.37, 0.08, 0) });
  const rgb = document.image({
    width: 2,
    height: 1,
    colorSpace: 'DeviceRGB',
    bitsPerComponent: 8,
    samples: Uint8Array.of(20, 40, 70, 120, 90, 9),
    softMask: { width: 2, height: 1, samples: Uint8Array.of(87, 255) },
  });
  const cmykImage = document.image({
    source: prepareImage({ width: 1, height: 1, components: 4, bitsPerComponent: 8, samples: Uint8Array.of(40, 100, 5, 190) }),
    colorSpace: 'DeviceCMYK',
  });
  const tint = document.image({ width: 2, height: 1, colorSpace: spot, bitsPerComponent: 8, samples: Uint8Array.of(60, 200) });
  const mask = document.image({ width: 2, height: 1, colorSpace: 'ImageMask', bitsPerComponent: 1, samples: Uint8Array.of(0x80) });
  const flate = document.image({
    source: prepareFlateImage({ width: 2, height: 1, components: 1, bitsPerComponent: 8, data: deflateZlib(Uint8Array.of(24, 191)) }),
    colorSpace: 'DeviceGray',
  });
  const jpeg = document.image({
    source: prepareJpegImage({ width: 8, height: 8, components: 3, bitsPerComponent: 8, data: imageJpeg(3) }),
    colorSpace: 'DeviceRGB',
  });
  document.addPage({ mediaBox }).draw(content => {
    content.text(text => {
      text.font(font, 11);
      text.matrix(1, 0, 0, 1, 8, 61);
      text.show('VA');
      text.drawGlyphs(font, ligaturePair, { size: 9, matrix: [1, 0, 0, 1, 8, 44] });
      text.drawGlyphs(font, [{ text: 'fi', glyphs: [positioned(2, 270), positioned(1, 460)] }], { size: 9, matrix: [1, 0, 0, 1, 8, 30] });
    });
    content.fillColor(spot, 0.37);
    content.path(path => path.rect(5.25, 8, 70, 10));
    content.fill('nonzero');
    [rgb, cmykImage, tint, mask, flate, jpeg].forEach((image, index) => {
      content.image(image, [8, 0, 0, 5, 6 + 11 * index, 10]);
    });
  });
  return document;
};

const placedPage = () => {
  const deepState = `${'['.repeat(256)}97 0 R${']'.repeat(256)}`;
  const source = loadDocument(
    sourcePage('/ExtGState<</T 5 0 R>>/ColorSpace<</FT[/Separation/Spot/DeviceCMYK 6 0 R]>>', '/T gs /FT cs 0.37 scn 3 4 16 9 re f', [
      { number: 5, body: `<</Type/ExtGState/ca 0.65/DeepState${deepState}>>` },
      { number: 6, body: '<</FunctionType 2/Domain[0 1]/C0[0 0 0 0]/C1[0 1 0 0]/N 1>>' },
      { number: 97, body: '37' },
    ]),
    { maxNesting: 257 },
  );
  const target = createDocument();
  const form = placePage(target, source, 0);
  target.addPage({ mediaBox }).draw(content => {
    content.form(form, [0.75, 0, 0, 0.75, 7, 12]);
  });
  return target.save().toBytes();
};

const editedDocument = (revisions: 'remove' | 'keep') => {
  const document = loadDocument(sourcePage('', '0 g 0 0 5 7 re f'));
  setMetadata(document, { title: 'Proof (révisé)', modificationDate: date }, { documentId: { value: 'uuid:00000000-0000-0000-0000-000000000001' }, revisions });
  document.replaceStreamData(pdfReference(4, 0), new TextEncoder().encode('0.3 g 2 4 5 7 re f'), { filter: 'FlateDecode' });
  document.page(0).appendContent(content => {
    content.fillColor(cmyk(0.3, 0, 0.5, 0.2));
    content.path(path => path.rect(10, 12, 15, 17));
    content.fill('evenodd');
  });
  return document;
};

const streamedSave = async (): Promise<Uint8Array<ArrayBuffer>> => {
  const stream = editedDocument('keep').save({ mode: 'incremental' }).toStream();
  return new Uint8Array(await new Response(stream).arrayBuffer());
};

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
    '/ColorSpace<</SP[/Separation/Gold/DeviceRGB<</FunctionType 2/Domain[0 1]/C0[1 1 1]/C1[0.8 0.6 0.1]/N 1>>]/IX[/Indexed/DeviceRGB 1<FF50301080CC>]>>/XObject<</Im 5 0 R>>/Shading<</Sh 6 0 R>>';
  const content = '0.2 0.5 0.8 rg 0 0 20 10 re f /SP cs 0.4 scn 10 10 20 20 re f /IX cs 1 sc 30 30 10 10 re f q 10 0 0 10 50 50 cm /Im Do Q /Sh sh';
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
    ]),
  );
  convertToCmyk(document, {
    ...conversionOptions(),
    pdfx: { metadataDate: date, trapped: 'False', documentId: 'uuid:00000000-0000-0000-0000-000000000002' },
  });
  return document.save({ mode: 'full' }).toBytes();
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
  assert.deepEqual(
    {
      classic: await sha256(document.save({ objectStreams: 'preserve' }).toBytes()),
      packed: await sha256(document.save({ objectStreams: 'generate' }).toBytes()),
      placed: await sha256(placedPage()),
      edited: await sha256(editedDocument('remove').save({ mode: 'full' }).toBytes()),
      incrementalStream: await sha256(await streamedSave()),
      cmykPdfX: await sha256(convertedPdfX()),
      cmykMesh: await sha256(convertedMesh()),
    },
    expected.hashes,
    revisionMessage,
  );
});
