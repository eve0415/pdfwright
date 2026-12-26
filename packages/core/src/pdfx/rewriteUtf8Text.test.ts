import type { LoadedDocument, LoadOptions } from '../document/loadDocument.ts';
import type { PdfDirectObject, PdfObject } from '../object/pdfObject.ts';

import { describe, expect, it } from 'vitest';

import profile from '../../../../tests/fixtures/icc/fogra28l.icc?icc-bytes';
import srgb from '../../../../tests/fixtures/icc/sRGB2014.icc?icc-bytes';
import { hexText } from '../bytes/hexText.ts';
import { convertToCmyk } from '../colorConvert/convertToCmyk.ts';
import { pdfDate } from '../date/pdfDate.ts';
import { loadDocument } from '../document/loadDocument.ts';
import { decodeTextString } from '../metadata/documentInfo.ts';
import { readMetadata } from '../metadata/readMetadata.ts';
import { pdfName, pdfReference } from '../object/pdfObject.ts';
import { buildPdf } from '../testing/pdfBuilder.ts';

import { writeGtsPdfxOutputIntent } from './writeOutputIntent.ts';

// あ as UTF-8 after its marker, which PDF 1.6 reads as ï»¿ and three characters more.
const UTF8 = '<EFBBBFE38182>';
const KEPT = 'efbbbfe38182';

const pdf20 = (info: string) =>
  buildPdf(
    [
      {
        xref: 'classic',
        objects: [
          {
            number: 1,
            body: `<</Type/Catalog/Pages 2 0 R/Outlines 5 0 R/Lang${UTF8}/OCProperties<</OCGs[7 0 R]/D<</Order[${UTF8}[7 0 R ${UTF8}]]>>>>/Names<</Dests<</Names[${UTF8} 3 0 R]>>>>>>`,
          },
          { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
          {
            number: 3,
            body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 100 100]/TrimBox[0 0 100 100]/Resources<</ColorSpace<</I[/Indexed/DeviceCMYK 0 9 0 R]>>>>/Annots[6 0 R]>>',
          },
          { number: 4, body: `<</Title${UTF8}/Custom 9 0 R/Trapped/False>>` },
          { number: 5, body: `<</First 8 0 R/Last 8 0 R/Count 1>>` },
          { number: 6, body: `<</Type/Annot/Subtype/Text/Rect[0 0 1 1]/Contents 9 0 R/DA${UTF8}>>` },
          { number: 7, body: `<</Type/OCG/Name${UTF8}>>` },
          { number: 8, body: `<</Title 9 0 R/Parent 5 0 R/Dest${UTF8}>>` },
          { number: 9, body: UTF8 },
        ],
        trailer: `/Root 1 0 R${info}/ID[<${'01'.repeat(16)}><${'02'.repeat(16)}>]`,
      },
    ],
    { header: '%PDF-2.0' },
  ).bytes;

const lowered = (info: string, options?: LoadOptions): LoadedDocument => {
  const document = loadDocument(pdf20(info), options);
  writeGtsPdfxOutputIntent(document, { outputProfile: profile, outputConditionIdentifier: 'FOGRA39' });
  return loadDocument(document.save().toBytes());
};

/** What a path of keys and indexes from an object leads to: the text of a string as PDF 1.6 reads it. */
const at = (document: LoadedDocument, objectNumber: number, ...path: ReadonlyArray<string | number>): string | undefined => {
  const deref = (value: PdfDirectObject | undefined): PdfObject | undefined => (value?.kind === 'reference' ? document.get(value) : value);
  let value: PdfObject | undefined = document.get(pdfReference(objectNumber, 0));
  for (const step of path) {
    if (typeof step === 'number') {
      value = value?.kind === 'array' ? deref(value.items[step]) : undefined;
    } else {
      value = value?.kind === 'dictionary' ? deref(value.entries.get(pdfName(step).bytes)) : undefined;
    }
  }
  return value?.kind === 'string' ? decodeTextString(value.bytes, 16).text : undefined;
};

const storedAt = (document: LoadedDocument, objectNumber: number, key: string): string | undefined => {
  const holder = document.get(pdfReference(objectNumber, 0));
  const value = holder.kind === 'dictionary' ? holder.entries.get(pdfName(key).bytes) : undefined;
  return value?.kind === 'string' ? hexText(value.bytes) : undefined;
};

const infoTexts = (document: LoadedDocument) =>
  ['Title', 'Custom'].map(key => {
    const value = readMetadata(document).info?.values.get(key);
    return value?.kind === 'text' ? value.text : undefined;
  });

describe('text strings that a PDF 2.0 file stores as UTF-8', () => {
  // ISO 32000-1:2008, 7.9.2.2 has text strings in PDFDocEncoding or UTF-16BE only.
  it.each<[string, LoadOptions]>([
    ['objects kept once parsed', {}],
    ['no parsed object kept', { parsedObjectCacheBytes: 0 }],
  ])('read the same once PDF/X lowers the file to 1.6, with %s', (_, options) => {
    const document = lowered('/Info 4 0 R', options);
    expect(infoTexts(document)).toStrictEqual(['あ', 'あ']);
    expect([
      at(document, 1, 'Lang'),
      at(document, 1, 'OCProperties', 'D', 'Order', 0),
      at(document, 1, 'OCProperties', 'D', 'Order', 1, 1),
      at(document, 6, 'Contents'),
      at(document, 7, 'Name'),
      at(document, 8, 'Title'),
    ]).toStrictEqual(['あ', 'あ', 'あ', 'あ', 'あ', 'あ']);
  });

  it('leaves strings that are bytes as they are, one that a text entry names too among them', () => {
    // ISO 32000-1:2008, 8.6.6.3: the lookup table of an Indexed space is a byte string; 7.9.6 and 12.3.2.3: so are a key of a name tree and the destination that names it.
    const document = lowered('/Info 4 0 R');
    const table = document.get(pdfReference(9, 0));
    const names = document.catalog().get(pdfName('Names').bytes);
    expect([table.kind === 'string' ? hexText(table.bytes) : undefined, storedAt(document, 8, 'Dest'), storedAt(document, 6, 'DA')]).toStrictEqual([
      KEPT,
      KEPT,
      KEPT,
    ]);
    expect(names).toStrictEqual(loadDocument(pdf20('')).catalog().get(pdfName('Names').bytes));
  });

  it('are rewritten in an Info dictionary written directly in the trailer', () => {
    expect(infoTexts(lowered(`/Info<</Title${UTF8}/Custom 9 0 R>>`))).toStrictEqual(['あ', 'あ']);
  });

  it('give Info and XMP the same title through convertToCmyk', () => {
    const document = loadDocument(pdf20('/Info 4 0 R'));
    convertToCmyk(document, {
      sourceRgbProfile: srgb,
      outputProfile: profile,
      outputIntent: { outputConditionIdentifier: 'FOGRA39' },
      pdfx: { metadataDate: pdfDate({ year: 2026, month: 1, day: 2, hour: 3, minute: 4, second: 5, offset: 'Z' }), trapped: 'False' },
    });
    const title = readMetadata(loadDocument(document.save().toBytes())).properties.find(row => row.key === 'Title');
    expect([title?.info, title?.xmp, title?.agreement]).toStrictEqual([
      'あ',
      { kind: 'array', type: 'Alt', items: [{ kind: 'text', text: 'あ', language: 'x-default' }] },
      'agree',
    ]);
  });
});
