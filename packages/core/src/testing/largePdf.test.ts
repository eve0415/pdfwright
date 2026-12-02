import { describe, expect, it } from 'vitest';

import { loadDocument } from '../document/loadDocument.ts';

import { largeFile } from './largePdf.ts';
import { latin1Bytes, latin1Text } from './pdfBuilder.ts';

describe('large print-like files', () => {
  // ISO 32000-1:2008, 7.5.4 and 7.7.3.3: each page names its own content and image objects, and the table indexes every object at its byte offset.
  it('writes both pages and their streams with exact offsets and no bytes after the footer', () => {
    const expected = [
      '%PDF-1.7',
      '1 0 obj',
      '<</Type/Catalog/Pages 2 0 R>>',
      'endobj',
      '2 0 obj',
      '<</Type/Pages/Kids[3 0 R 6 0 R]/Count 2/MediaBox[0 0 612 792]>>',
      'endobj',
      '3 0 obj',
      '<</Type/Page/Parent 2 0 R/Contents 4 0 R/Resources<</XObject<</Im1 5 0 R>>>>>>',
      'endobj',
      '4 0 obj',
      '<</Length 30>>',
      'stream',
      'q 612 0 0 792 0 0 cm /Im1 Do Q',
      'endstream',
      'endobj',
      '5 0 obj',
      '<</Type/XObject/Subtype/Image/Width 3/Height 1/ColorSpace/DeviceGray/BitsPerComponent 8/Length 3>>',
      'stream',
      '\u0080\u0080\u0080',
      'endstream',
      'endobj',
      '6 0 obj',
      '<</Type/Page/Parent 2 0 R/Contents 7 0 R/Resources<</XObject<</Im1 8 0 R>>>>>>',
      'endobj',
      '7 0 obj',
      '<</Length 30>>',
      'stream',
      'q 612 0 0 792 0 0 cm /Im1 Do Q',
      'endstream',
      'endobj',
      '8 0 obj',
      '<</Type/XObject/Subtype/Image/Width 3/Height 1/ColorSpace/DeviceGray/BitsPerComponent 8/Length 3>>',
      'stream',
      '\u0080\u0080\u0080',
      'endstream',
      'endobj',
      'xref',
      '0 9',
      '0000000000 65535 f ',
      '0000000009 00000 n ',
      '0000000054 00000 n ',
      '0000000133 00000 n ',
      '0000000227 00000 n ',
      '0000000305 00000 n ',
      '0000000440 00000 n ',
      '0000000534 00000 n ',
      '0000000612 00000 n ',
      'trailer',
      '<</Size 9/Root 1 0 R>>',
      'startxref',
      '747',
      '%%EOF',
      '',
    ].join('\n');
    expect(largeFile(2, 3)).toStrictEqual(latin1Bytes(expected));
  });

  it('writes one page per requested page, each placing an image of the requested size, and loads intact', () => {
    const bytes = largeFile(3, 1000);
    const document = loadDocument(bytes);
    expect([document.structure.status, document.warnings, document.pageCount]).toStrictEqual(['intact', [], 3]);
    const text = latin1Text(bytes);
    expect(
      [...text.matchAll(/\/Width 1000\/Height 1\/ColorSpace\/DeviceGray\/BitsPerComponent 8\/Length 1000>>\nstream\n(\u0080+)\nendstream/gu)].map(
        match => match[1]?.length,
      ),
    ).toStrictEqual([1000, 1000, 1000]);
  });
});
