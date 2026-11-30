import { describe, expect, it } from 'vitest';

import fograBytes from '../../../../tests/fixtures/icc/fogra28l.icc?icc-bytes';
import srgbBytes from '../../../../tests/fixtures/icc/sRGB.icm?icc-bytes';
import { loadDocument } from '../document/loadDocument.ts';
import { deflateZlib } from '../flate/deflate.ts';
import { buildPdf, latin1Bytes, latin1Text, streamBody } from '../testing/pdfBuilder.ts';

import { convertToCmyk } from './convertToCmyk.ts';

const PAGES = 300;

describe('the default processed-bytes budget of conversion', () => {
  // Content Flate-encoded twice, 14.4 MB of colour operators in a file of about 30 KB, which 300 pages share: converting decodes it once for each page that draws it, about 4.3 GB in all.
  it('refuses a small file whose pages share content that inflates a thousandfold', () => {
    const content = deflateZlib(deflateZlib(latin1Bytes('0 0 1 rg\n'.repeat(1_600_000))));
    const pageNumbers = Array.from({ length: PAGES }, (_, index) => index + 4);
    const bytes = buildPdf([
      {
        xref: 'classic',
        objects: [
          { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
          {
            number: 2,
            body: `<</Type/Pages/Kids[${pageNumbers.map(number => `${String(number)} 0 R`).join(' ')}]/Count ${String(PAGES)}/MediaBox[0 0 600 800]>>`,
          },
          { number: 3, body: streamBody('/Filter[/FlateDecode/FlateDecode]', latin1Text(content)) },
          ...pageNumbers.map(number => ({ number, body: '<</Type/Page/Parent 2 0 R/Contents 3 0 R/Resources<<>>>>' })),
        ],
        trailer: '/Root 1 0 R',
      },
    ]).bytes;
    expect(bytes.length).toBeLessThan(64 * 1024);
    expect(() =>
      convertToCmyk(loadDocument(bytes), { sourceRgbProfile: srgbBytes, outputProfile: fograBytes, outputIntent: { outputConditionIdentifier: 'FOGRA28' } }),
    ).toThrow(expect.objectContaining({ name: 'ResourceLimitError', reason: 'max-processed-bytes' }));
  }, 120_000);
});
