import type { LoadedDocument } from '../document/loadDocument.ts';

import { describe, expect, it } from 'vitest';

import fograBytes from '../../../../tests/fixtures/icc/fogra28l.icc?icc-bytes';
import srgbBytes from '../../../../tests/fixtures/icc/sRGB.icm?icc-bytes';
import { loadDocument } from '../document/loadDocument.ts';
import { currentMeter, withOperation } from '../document/operation.ts';
import { deflateZlib } from '../flate/deflate.ts';
import { buildPdf, latin1Text, streamBody } from '../testing/pdfBuilder.ts';

import { convertToCmyk } from './convertToCmyk.ts';

const WIDTH = 64;

// A page that draws one flat DeviceRGB image of WIDTH by `height` samples, Flate-encoded after the PNG Up predictor when `predicted`, whose dictionary declares `declared` rows, with the length of the image's encoded data.
interface ImageDocument {
  readonly bytes: Uint8Array;
  readonly encoded: number;
}

const imageDocument = (height: number, predicted: boolean, declared = height): ImageDocument => {
  const row = WIDTH * 3;
  const samples = predicted ? new Uint8Array((row + 1) * height).map((_, index) => (index % (row + 1) === 0 ? 2 : 0)) : new Uint8Array(row * height).fill(0x80);
  const data = deflateZlib(samples);
  const parameters = predicted ? `/DecodeParms<</Predictor 12/Colors 3/Columns ${String(WIDTH)}>>` : '';
  const bytes = buildPdf([
    {
      xref: 'classic',
      objects: [
        { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
        { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
        { number: 3, body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 100 100]/Resources<</XObject<</Im 5 0 R>>>>/Contents 4 0 R>>' },
        { number: 4, body: streamBody('', '/Im Do') },
        {
          number: 5,
          body: streamBody(
            `/Type/XObject/Subtype/Image/Width ${String(WIDTH)}/Height ${String(declared)}/BitsPerComponent 8/ColorSpace/DeviceRGB/Filter/FlateDecode${parameters}`,
            latin1Text(data),
          ),
        },
      ],
      trailer: '/Root 1 0 R',
    },
  ]).bytes;
  return { bytes, encoded: data.length };
};

// The bytes one call on `document` charges, read from inside an operation on the same document, which the call joins.
const charged = (document: LoadedDocument, call: () => void): number =>
  withOperation([document], Number.MAX_SAFE_INTEGER, () => {
    call();
    return currentMeter().used;
  });

// What converting and then saving a document charges.
const conversionCharges = (bytes: Uint8Array): readonly [number, number] => {
  const document = loadDocument(bytes);
  const conversion = charged(document, () =>
    convertToCmyk(document, { sourceRgbProfile: srgbBytes, outputProfile: fograBytes, outputIntent: { outputConditionIdentifier: 'FOGRA28' } }),
  );
  return [conversion, charged(document, () => document.save())];
};

describe('the processed bytes of image conversion', () => {
  // Two images that differ only in height, whose encoded data have lengths of the same number of digits, so that every other charge is equal and the difference is what the image rows charge.
  it.each([
    { kind: 'Flate', predicted: false },
    { kind: 'Flate with the PNG Up predictor', predicted: true },
  ])('charges the encoded data of a $kind image each time its rows are read, and none of the rows the conversion streams', ({ predicted }) => {
    const short = imageDocument(100, predicted);
    const tall = imageDocument(300, predicted);
    expect(String(short.encoded).length).toBe(String(tall.encoded).length);
    const [shortConversion, shortSave] = conversionCharges(short.bytes);
    const [tallConversion, tallSave] = conversionCharges(tall.bytes);
    const encoded = tall.encoded - short.encoded;
    // Conversion reads the rows once, to check them, and so does the save, to measure the converted stream.
    expect([tallConversion - shortConversion, tallSave - shortSave]).toStrictEqual([encoded, encoded]);
  });

  it('reads no more of an image than its dimensions call for, refusing data that inflates past them', () => {
    const document = loadDocument(imageDocument(300, false, 100).bytes);
    expect(() =>
      convertToCmyk(document, { sourceRgbProfile: srgbBytes, outputProfile: fograBytes, outputIntent: { outputConditionIdentifier: 'FOGRA28' } }),
    ).toThrow(expect.objectContaining({ name: 'ValidationError', reason: 'color-space' }));
  });
});
