import type { TestObject } from '../../testing/pdfBuilder.ts';

import { describe, expect, it } from 'vitest';

import { loadDocument } from '../../document/loadDocument.ts';
import { ResourceLimitError } from '../../error/resourceLimitError.ts';
import { buildPdf, streamBody } from '../../testing/pdfBuilder.ts';

import { listSubsetTags } from './listSubsetTags.ts';

const TREE: ReadonlyArray<TestObject> = [
  { number: 1, body: '<</Type/Catalog/Pages 2 0 R/AcroForm<</DR<</Font<</D 19 0 R>>>>>>>>' },
  { number: 2, body: '<</Type/Pages/Kids[3 0 R 4 0 R]/Count 2/Resources<</Font<</I 10 0 R>>>>>>' },
  { number: 3, body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 100 100]/Annots[<</Type/Annot/Subtype/Stamp/Rect[0 0 9 9]/AP<</N 6 0 R>>>>]>>' },
  { number: 4, body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 100 100]/Resources 5 0 R>>' },
];

const pdf = (fonts: string, objects: ReadonlyArray<TestObject> = []): Uint8Array<ArrayBuffer> =>
  buildPdf([
    {
      xref: 'classic',
      objects: [...TREE, { number: 5, body: `<</Font<<${fonts}>>>>` }, { number: 6, body: APPEARANCE }, ...FONTS, ...objects],
      trailer: '/Root 1 0 R',
    },
  ]).bytes;

const APPEARANCE = streamBody('/Type/XObject/Subtype/Form/BBox[0 0 9 9]/Resources<</Font<</A 18 0 R>>>>', '');
const FONTS: ReadonlyArray<TestObject> = [
  { number: 10, body: '<</Type/Font/Subtype/Type1/BaseFont/IIIIII+Inherited>>' },
  { number: 18, body: '<</Type/Font/Subtype/Type1/BaseFont/APAPAP+Appearance>>' },
  { number: 19, body: '<</Type/Font/Subtype/Type1/BaseFont/DRDRDR+Form>>' },
];

describe('listSubsetTags', () => {
  it('gives the tag of each font the pages, their annotations and the AcroForm reach', () => {
    const document = loadDocument(
      pdf('/F 11 0 R/G<</Type/Font/Subtype/Type1/BaseFont 12 0 R>>/H 13 0 R', [
        { number: 11, body: '<</Type/Font/Subtype/TrueType/BaseFont/FFFFFF+Shared>>' },
        { number: 12, body: '/GGGGGG+NameObject' },
        { number: 13, body: '<</Type/Font/Subtype/TrueType/BaseFont/FFFFFF+Other>>' },
      ]),
    );
    expect([...listSubsetTags(document)].toSorted()).toStrictEqual(['APAPAP', 'DRDRDR', 'FFFFFF', 'GGGGGG', 'IIIIII']);
  });

  it.each([
    ['a name without a tag', '<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>', []],
    ['a tag with a lowercase letter', '<</Type/Font/Subtype/Type1/BaseFont/ABCDEf+Test>>', []],
    ['a tag of seven letters', '<</Type/Font/Subtype/Type1/BaseFont/ABCDEFG+Test>>', []],
    [
      'the FontName of a Type 3 font, before its BaseFont',
      '<</Type/Font/Subtype/Type3/BaseFont/BBBBBB+Test/FontDescriptor<</FontName/NNNNNN+Test>>>>',
      ['NNNNNN'],
    ],
    ['the BaseFont of a Type 3 font without a descriptor', '<</Type/Font/Subtype/Type3/BaseFont/BBBBBB+Test>>', ['BBBBBB']],
    [
      'the BaseFont of another font, whatever its FontName',
      '<</Type/Font/Subtype/Type1/BaseFont/BBBBBB+Test/FontDescriptor<</FontName/NNNNNN+Test>>>>',
      ['BBBBBB'],
    ],
    ['a font that is not a dictionary', '[1 2]', []],
    ['a font whose BaseFont cannot be read', '<</Type/Font/Subtype/Type1/BaseFont 17 0 R>>', []],
  ])('reads %s', (_, font, tags) => {
    const document = loadDocument(
      pdf('/F 11 0 R', [
        { number: 11, body: font },
        { number: 17, body: '<</Broken' },
      ]),
    );
    expect([...listSubsetTags(document)].toSorted()).toStrictEqual(['APAPAP', 'DRDRDR', 'IIIIII', ...tags].toSorted());
  });

  it('ends with the refusal of the document limit it reaches', () => {
    const fonts = Array.from({ length: 200 }, (_, at) => ({
      number: 100 + at,
      body: `<</Type/Font/Subtype/Type1/BaseFont/ABCDEF+Test/Pad(${'x'.repeat(1000)})>>`,
    }));
    const document = loadDocument(pdf(fonts.map(({ number }) => `/F${String(number)} ${String(number)} 0 R`).join(''), fonts), {
      maxProcessedBytes: 100_000,
    });
    expect(() => listSubsetTags(document)).toThrow(ResourceLimitError);
    expect(() => listSubsetTags(document)).toThrow(expect.objectContaining({ reason: 'max-processed-bytes' }));
  });
});
