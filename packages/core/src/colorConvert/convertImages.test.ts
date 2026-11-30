import { describe, expect, it } from 'vitest';

import fograBytes from '../../../../tests/fixtures/icc/fogra28l.icc?icc-bytes';
import srgbBytes from '../../../../tests/fixtures/icc/sRGB.icm?icc-bytes';
import { loadDocument } from '../document/loadDocument.ts';
import { deflateZlib } from '../flate/deflate.ts';
import { buildPdf, latin1Text, streamBody } from '../testing/pdfBuilder.ts';

import { convertToCmyk } from './convertToCmyk.ts';

const MEBIBYTE = 1024 * 1024;
const WIDTH = 512;
const HEIGHT = 683;

describe('the processed-bytes budget of image conversion', () => {
  // The samples inflate to just over a mebibyte, which the chunked inflater reads twice, once to check their length and once to convert them; the passes before the image pass cost under two mebibytes.
  it('refuses a Flate image whose inflation exhausts the budget with the budget’s own reason', () => {
    const document = loadDocument(
      buildPdf([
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
                `/Type/XObject/Subtype/Image/Width ${String(WIDTH)}/Height ${String(HEIGHT)}/BitsPerComponent 8/ColorSpace/DeviceRGB/Filter/FlateDecode`,
                latin1Text(deflateZlib(new Uint8Array(WIDTH * HEIGHT * 3))),
              ),
            },
          ],
          trailer: '/Root 1 0 R',
        },
      ]).bytes,
      { maxProcessedBytes: 2.75 * MEBIBYTE },
    );
    expect(() =>
      convertToCmyk(document, { sourceRgbProfile: srgbBytes, outputProfile: fograBytes, outputIntent: { outputConditionIdentifier: 'FOGRA28' } }),
    ).toThrow(expect.objectContaining({ name: 'ResourceLimitError', reason: 'max-processed-bytes' }));
  });
});
