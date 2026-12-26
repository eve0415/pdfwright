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
import { buildPdf, streamBody } from '../testing/pdfBuilder.ts';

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

/** A PDF 2.0 file of one page whose object 4 is `body`, beside `others`, objects 5 and on. */
const holding = (body: string, others: ReadonlyArray<string> = [], trailer = '') =>
  buildPdf(
    [
      {
        xref: 'classic',
        objects: [
          { number: 1, body: '<</Type/Catalog/Pages 2 0 R/Held 4 0 R>>' },
          { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
          { number: 3, body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 100 100]/TrimBox[0 0 100 100]/Resources<<>>>>' },
          ...[body, ...others].map((object, index) => ({ number: 4 + index, body: object })),
        ],
        trailer: `/Root 1 0 R${trailer}`,
      },
    ],
    { header: '%PDF-2.0' },
  ).bytes;

const loweredFrom = (bytes: Uint8Array, options?: LoadOptions): LoadedDocument => {
  const document = loadDocument(bytes, options);
  writeGtsPdfxOutputIntent(document, { outputProfile: profile, outputConditionIdentifier: 'FOGRA39' });
  return loadDocument(document.save().toBytes());
};

const lowered = (info: string, options?: LoadOptions): LoadedDocument => loweredFrom(pdf20(info), options);

type Path = ReadonlyArray<string | number>;

/** The last value a path of keys and indexes from an object leads to, before its reference is followed. */
const valueAt = (document: LoadedDocument, objectNumber: number, path: Path): PdfDirectObject | undefined => {
  let value: PdfDirectObject | undefined = pdfReference(objectNumber, 0);
  for (const step of path) {
    const holder: PdfObject | undefined = value?.kind === 'reference' ? document.get(value) : value;
    if (typeof step === 'number') {
      value = holder?.kind === 'array' ? holder.items[step] : undefined;
    } else {
      value = holder?.kind === 'dictionary' ? holder.entries.get(pdfName(step).bytes) : undefined;
    }
  }
  return value;
};

const stringAt = (document: LoadedDocument, objectNumber: number, path: Path): Uint8Array | undefined => {
  const value = valueAt(document, objectNumber, path);
  const target = value?.kind === 'reference' ? document.get(value) : value;
  return target?.kind === 'string' ? target.bytes : undefined;
};

/** What a path of keys and indexes from an object leads to: the text of a string as PDF 1.6 reads it. */
const at = (document: LoadedDocument, objectNumber: number, ...path: Path): string | undefined => {
  const bytes = stringAt(document, objectNumber, path);
  return bytes === undefined ? undefined : decodeTextString(bytes, 16).text;
};

const hexAt = (document: LoadedDocument, objectNumber: number, ...path: Path): string | undefined => {
  const bytes = stringAt(document, objectNumber, path);
  return bytes === undefined ? undefined : hexText(bytes);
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

  it.each<[string, string, ReadonlyArray<string>, ReadonlyArray<Path>]>([
    // ISO 32000-1:2008, Table 101: Order is an array of groups and of arrays that a label may open.
    [
      'the order of a layer list',
      '<</Order 5 0 R>>',
      [`[${UTF8} 6 0 R[7 0 R]]`, `[${UTF8}]`, UTF8],
      [
        ['Order', 0],
        ['Order', 1, 0],
        ['Order', 2, 0],
      ],
    ],
    // Table 231: Opt is an array of text strings or of pairs of them.
    [
      'the options of a choice field',
      '<</FT/Ch/Opt 5 0 R>>',
      [`[[(a)${UTF8}]6 0 R]`, `[(b)${UTF8}]`],
      [
        ['Opt', 0, 1],
        ['Opt', 1, 1],
      ],
    ],
    ['the selected options of a choice field', '<</FT/Ch/V 5 0 R>>', [`[(a)${UTF8}]`], [['V', 1]]],
    [
      'arrays that hold each other',
      '<</Order 5 0 R>>',
      ['[6 0 R]', `[5 0 R ${UTF8}]`],
      [
        ['Order', 0, 1],
        ['Order', 0, 0, 0, 1],
      ],
    ],
  ])('read the same in an array that is an object of its own: %s', (_, body, others, paths) => {
    const document = loweredFrom(holding(body, others));
    expect(paths.map(path => at(document, 4, ...path))).toStrictEqual(paths.map(() => 'あ'));
  });

  it('read the same in an array that an Info entry names', () => {
    const document = loweredFrom(holding('<</Custom 5 0 R>>', [`[${UTF8}]`], '/Info 4 0 R'));
    expect(at(document, 4, 'Custom', 0)).toBe('あ');
  });

  it('read the same in an array that a name tree uses too, whose keys stay as they are there', () => {
    // ISO 32000-1:2008, 7.9.6: the keys of a name tree are byte strings.
    const document = loweredFrom(holding('<</Order 5 0 R/Names 5 0 R>>', [`[${UTF8} 3 0 R]`]));
    expect([at(document, 4, 'Order', 0), hexAt(document, 4, 'Names', 0)]).toStrictEqual(['あ', KEPT]);
  });

  it.each<[string, string, Path]>([
    // ISO 32000-1:2008, 12.7.3.4.
    ['the rich text of a field', `<</FT/Tx/RV${UTF8}>>`, ['RV']],
    ['the default style of a field', `<</FT/Tx/DS${UTF8}>>`, ['DS']],
    // 12.5.2, 12.5.6.4 and 12.6.4.4: an annotation's name, the state of a review and the annotation that a target names.
    ['the name of an annotation', `<</Subtype/Text/NM${UTF8}>>`, ['NM']],
    ['the state of a text annotation', `<</Subtype/Text/State${UTF8}>>`, ['State']],
    ['the annotation of a target', `<</R/C/P 0/A${UTF8}>>`, ['A']],
    // 12.9: a measure dictionary and its number formats.
    ['the scale ratio of a measure', `<</R${UTF8}/X[]>>`, ['R']],
    ['the unit of a number format', `<</X[<</U${UTF8}/C 1>>]>>`, ['X', 0, 'U']],
    ['the text before the unit of a number format', `<</X[<</C 1/PS${UTF8}>>]>>`, ['X', 0, 'PS']],
    // 12.4.2 and 12.3.5: page labels and the fields and items of a collection.
    ['the prefix of a page label', `<</S/D/P${UTF8}>>`, ['P']],
    ['the name of a collection field', `<</Subtype/S/N${UTF8}>>`, ['N']],
    ['an item of a collection', `<</CI<</Author${UTF8}>>>>`, ['CI', 'Author']],
    ['the parts of an item of a collection', `<</CI<</Size<</D${UTF8}/P(a)>>>>>>`, ['CI', 'Size', 'D']],
    // 14.7.5.4 and 14.7.2: user properties, and the namespace of ISO 32000-2:2020, 14.7.4.
    ['the name of a user property', `<</O/UserProperties/P[<</N${UTF8}/V 1>>]>>`, ['P', 0, 'N']],
    ['the formatted value of a user property', `<</O/UserProperties/P[<</N(a)/V 1/F${UTF8}>>]>>`, ['P', 0, 'F']],
    ['the name of a namespace', `<</Type/Namespace/NS${UTF8}>>`, ['NS']],
    // ISO 32000-2:2020, 14.12.4.
    ['the metadata of a document part', `<</DPM<</Job<</Names[${UTF8}]>>>>>>`, ['DPM', 'Job', 'Names', 0]],
  ])('read the same in %s', (_, body, path) => {
    expect(at(loweredFrom(holding(body)), 4, ...path)).toBe('あ');
  });

  it('read the same in the metadata of a document part held in dictionaries of their own', () => {
    const document = loweredFrom(holding('<</DPM 5 0 R>>', ['<</Job 6 0 R>>', `<</Name${UTF8}/Custom${UTF8}>>`]));
    expect([at(document, 4, 'DPM', 'Job', 'Name'), at(document, 4, 'DPM', 'Job', 'Custom')]).toStrictEqual(['あ', 'あ']);
  });

  it.each<[string, string, Path]>([
    // ISO 32000-1:2008, 12.6.4.4 and 12.6.4.5: a target names an embedded file and a destination, and Windows launch parameters are bytes.
    ['the embedded file of a target', `<</R/C/N${UTF8}>>`, ['N']],
    ['the destination of a target', `<</R/P/P${UTF8}/A 0>>`, ['P']],
    ['the parameters of a launched application', `<</F(a)/P${UTF8}>>`, ['P']],
    // 7.11.3, 12.5.5 and 12.7.3.3.
    ['the file of a file specification', `<</Type/Filespec/F${UTF8}/UF(a)>>`, ['F']],
    ['the destination of an action', `<</S/GoTo/D${UTF8}>>`, ['D']],
    ['the default appearance of a field', `<</FT/Tx/DA${UTF8}>>`, ['DA']],
  ])('stays as it is where the string is bytes: %s', (_, body, path) => {
    expect(hexAt(loweredFrom(holding(body)), 4, ...path)).toBe(KEPT);
  });

  it.each(['JS', 'RC', 'RV', 'V', 'DV', 'FlashVars'])('read the same in a text stream that %s names', key => {
    // ISO 32000-1:2008, 7.9.3: a text stream holds what a text string does.
    const bytes = holding(`<</${key} 5 0 R/Held 5 0 R>>`, [streamBody('/Filter/ASCIIHexDecode', 'EFBBBFE38182>')]);
    const document = loweredFrom(bytes);
    const texts = [key, 'Held'].map(name => {
      const value = valueAt(document, 4, [name]);
      return value?.kind === 'reference' ? decodeTextString(document.decodeStream(value).data, 16).text : undefined;
    });
    expect(texts).toStrictEqual(['あ', decodeTextString(Uint8Array.of(0xef, 0xbb, 0xbf, 0xe3, 0x81, 0x82), 16).text]);
  });

  it('stay in a text stream that cannot be decoded', () => {
    const document = loweredFrom(holding('<</V 5 0 R/T(a)>>', [streamBody('/Filter/Unknown', 'x')]));
    expect(valueAt(document, 4, ['V'])).toStrictEqual(pdfReference(5, 0));
  });

  it('are rewritten in the dictionary of an image whose converted samples are generated at the save', () => {
    const image = streamBody(`/Type/XObject/Subtype/Image/Width 1/Height 1/ColorSpace/DeviceRGB/BitsPerComponent 8/Desc${UTF8}`, '\u0000\u0000\u0000');
    const bytes = buildPdf(
      [
        {
          xref: 'classic',
          objects: [
            { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
            { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
            {
              number: 3,
              body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 100 100]/TrimBox[0 0 100 100]/Resources<</XObject<</Im 4 0 R>>>>/Contents 5 0 R>>',
            },
            { number: 4, body: image },
            { number: 5, body: streamBody('', '/Im Do') },
          ],
          trailer: '/Root 1 0 R',
        },
      ],
      { header: '%PDF-2.0' },
    ).bytes;
    const convertedWith = (lower: boolean) => {
      const document = loadDocument(bytes);
      convertToCmyk(document, { sourceRgbProfile: srgb, outputProfile: profile, outputIntent: { outputConditionIdentifier: 'FOGRA39' } });
      if (lower) {
        writeGtsPdfxOutputIntent(document, { outputProfile: profile, outputConditionIdentifier: 'FOGRA39' });
      }
      const saved = loadDocument(document.save().toBytes());
      const stream = saved.get(pdfReference(4, 0));
      const description = stream.kind === 'stream' ? stream.dictionary.get(pdfName('Desc').bytes) : undefined;
      return { data: saved.decodeStream(pdfReference(4, 0)).data, description: description?.kind === 'string' ? hexText(description.bytes) : undefined };
    };
    const plain = convertedWith(false);
    expect(plain.data).toHaveLength(4);
    expect(plain.description).toBe(KEPT);
    expect(convertedWith(true)).toStrictEqual({ data: plain.data, description: 'feff3042' });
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
