import type { LoadedDocument } from '../document/loadDocument.ts';
import type { PdfDocument } from '../document/pdfDocument.ts';
import type { PdfDirectObject } from '../object/pdfObject.ts';
import type { TestObject } from '../testing/pdfBuilder.ts';
import type { CopiedPage } from './copyPage.ts';
import type { CopiedObject } from './placementHost.ts';

import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import fograBytes from '../../../../tests/fixtures/icc/fogra28l.icc?icc-bytes';
import srgbBytes from '../../../../tests/fixtures/icc/sRGB.icm?icc-bytes';
import { convertToCmyk } from '../colorConvert/convertToCmyk.ts';
import { pdfDate } from '../date/pdfDate.ts';
import { internalsOf } from '../document/documentInternals.ts';
import { fontHostOf } from '../document/fontRecord.ts';
import { loadDocument } from '../document/loadDocument.ts';
import { createDocument } from '../document/pdfDocument.ts';
import { rect } from '../document/rect.ts';
import { InvalidArgumentError } from '../error/invalidArgumentError.ts';
import { ParseError } from '../error/parseError.ts';
import { ResourceLimitError } from '../error/resourceLimitError.ts';
import { UnsupportedFeatureError } from '../error/unsupportedFeatureError.ts';
import { VALUE_WEIGHT } from '../error/workBudget.ts';
import { deflateZlib } from '../flate/deflate.ts';
import { embedFont } from '../font/embed/embedFont.ts';
import { nextTag } from '../font/embed/fontNames.ts';
import { parseOpenTypeFont } from '../font/fontFile/parseOpenTypeFont.ts';
import { listFonts } from '../inspect/fonts/listFonts.ts';
import { pt } from '../length/length.ts';
import { setMetadata } from '../metadata/setMetadata.ts';
import { PdfDictionaryEntries, pdfName, pdfReference } from '../object/pdfObject.ts';
import { streamSpans } from '../object/streamBytes.ts';
import { currentMeter, withOperation } from '../operation/operation.ts';
import { serializeObject } from '../serialize/serializeObject.ts';
import { inOperation } from '../testing/inOperation.ts';
import { buildPdf, latin1Text, streamBody } from '../testing/pdfBuilder.ts';
import { syntheticTrueType } from '../testing/syntheticTrueType.ts';

import { copyPage } from './copyPage.ts';
import { placementHostOf } from './placementHost.ts';

const sourceOf = (
  structure: { readonly catalog: string; readonly pages: string; readonly mediaBox: string; readonly trailer: string },
  page: string,
  objects: ReadonlyArray<TestObject>,
): Uint8Array =>
  buildPdf([
    {
      xref: 'classic',
      objects: [
        { number: 1, body: `<</Type/Catalog/Pages 2 0 R${structure.catalog}>>` },
        { number: 2, body: `<</Type/Pages/Kids[3 0 R]/Count 1${structure.pages}>>` },
        { number: 3, body: `<</Type/Page/Parent 2 0 R${structure.mediaBox}${page}>>` },
        ...objects,
      ],
      trailer: `/Root 1 0 R${structure.trailer}`,
    },
  ]).bytes;

// A one-page source whose page dictionary adds `page` to its Parent and, unless `mediaBox` replaces it, a MediaBox of its own; `trailer` adds trailer entries after Root.
const load = (
  page: string,
  objects: ReadonlyArray<TestObject>,
  structure: { catalog?: string; pages?: string; mediaBox?: string; trailer?: string } = {},
): LoadedDocument =>
  loadDocument(
    sourceOf(
      {
        catalog: structure.catalog ?? '',
        pages: structure.pages ?? '',
        mediaBox: structure.mediaBox ?? '/MediaBox[0 0 100 100]',
        trailer: structure.trailer ?? '',
      },
      page,
      objects,
    ),
  );

const editedOf = (document: LoadedDocument): NonNullable<ReturnType<typeof internalsOf>>['objects'] => {
  const internals = internalsOf(document);
  if (internals === undefined) {
    throw new Error('the document has no internals');
  }
  return internals.objects;
};

const joined = (chunks: ReadonlyArray<Uint8Array>): Uint8Array => {
  const bytes = new Uint8Array(chunks.reduce((length, chunk) => length + chunk.length, 0));
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  return bytes;
};

const syntax = (value: PdfDirectObject): string => latin1Text(serializeObject(value, { fractionDigits: 5 }));

// A copy as PDF syntax: a value as written, a stream as its dictionary, the word stream and its data.
const text = (copy: CopiedObject): string =>
  copy.kind === 'value'
    ? syntax(copy.value)
    : `${syntax({ kind: 'dictionary', entries: copy.dictionary })} stream ${latin1Text(joined(streamSpans(copy.data)))}`;

const copiesOf = (target: PdfDocument | LoadedDocument): ReadonlyArray<string> => (placementHostOf(target)?.copies ?? []).map(copy => text(copy));

// The source object numbers copied into the target, ascending.
const copiedNumbers = (target: PdfDocument | LoadedDocument, source: LoadedDocument): ReadonlyArray<number> =>
  [...(placementHostOf(target)?.sources.get(editedOf(source))?.keys() ?? [])].map(key => Number(key.split(' ')[0])).toSorted((left, right) => left - right);

// What a copy takes beyond its syntax for each dictionary, array and typed array it holds.
const DICTIONARY = 224;
const ARRAY = 32;
const TYPED = 256;

// The heap estimate of an object read from the file: 40 bytes per byte of its syntax, a stream's dictionary only, and 128, and 256 for each name, string, invalid token and dictionary key the copy holds in a typed array of its own.
const heap = (body: string, typedArrays: number): number =>
  40 * (body.includes('\nstream\n') ? body.slice(0, body.indexOf('\nstream\n')) : body).length + 128 + TYPED * typedArrays;

const FONT = '<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>';
const CONTENT = streamBody('', 'BT /F1 9 Tf ET');

// What the font, the content stream, whose fourteen bytes of data are joined into an array of the copy's own since a view would take more, and a resources object naming one font take.
const FONT_BYTES = heap(FONT, 6) + DICTIONARY;
const CONTENT_BYTES = heap(CONTENT, 0) + DICTIONARY + 'BT /F1 9 Tf ET'.length + TYPED;
const RESOURCES_BYTES = heap('<</Font<</F1 5 0 R>>>>', 2) + 2 * DICTIONARY;

// A Type 0 font, its CIDFont and their descriptor, all named with `tag`.
const type0 = (tag: string, first: number): ReadonlyArray<TestObject> => [
  { number: first, body: `<</Type/Font/Subtype/Type0/BaseFont/${tag}+Sans/Encoding/Identity-H/DescendantFonts[${String(first + 1)} 0 R]>>` },
  { number: first + 1, body: `<</Type/Font/Subtype/CIDFontType2/BaseFont/${tag}+Sans/FontDescriptor ${String(first + 2)} 0 R>>` },
  { number: first + 2, body: `<</Type/FontDescriptor/FontName/${tag}+Sans/Flags 4>>` },
];

// A TrueType font and its descriptor: the font without Type, the descriptor without Type, or the font's BaseFont in an object of its own.
const font = (spelling: 'font' | 'descriptor' | 'name'): ReadonlyArray<TestObject> => [
  {
    number: 10,
    body: `<<${spelling === 'font' ? '' : '/Type/Font'}/Subtype/TrueType/BaseFont ${spelling === 'name' ? '12 0 R' : '/CCCCCC+Sans'}/FontDescriptor 11 0 R>>`,
  },
  { number: 11, body: `<<${spelling === 'descriptor' ? '' : '/Type/FontDescriptor'}/FontName/CCCCCC+Sans/Flags 4>>` },
  ...(spelling === 'name' ? [{ number: 12, body: '/CCCCCC+Sans' }] : []),
];

// The tag of index `index` in base-26 order from AAAAAA, for indexes below 676.
const tagAt = (index: number): string => `AAAA${String.fromCodePoint(0x41 + Math.floor(index / 26), 0x41 + (index % 26))}`;

// A font descriptor tagged ABCDEF, and what copying a page with it into a loaded target that holds that tag gives: the page's Resources and the copies.
const DESCRIPTOR = '<</Type/FontDescriptor/FontName/ABCDEF+Sans/Flags 4>>';
const copiedWithHeldTag = (page: string, objects: ReadonlyArray<TestObject>): ReadonlyArray<string> => {
  const target = load('/Resources<</Font<</F0 5 0 R>>>>', [{ number: 5, body: '<</Type/Font/Subtype/TrueType/BaseFont/ABCDEF+Held>>' }]);
  const { resources } = copyPage(target, load(page, objects), 0);
  return [resources === undefined ? '' : syntax(resources), ...copiesOf(target)];
};

// `count` fonts, each with a BaseFont name object of its own, all sharing descriptor 6, so that one group holds every name.
const chargedForSharedGroup = (count: number): number => {
  const source = load('/Resources 5 0 R', [
    { number: 5, body: `<</Font<<${Array.from({ length: count }, (_, index) => `/F${String(index)} ${String(10 + 2 * index)} 0 R`).join('')}>>>>` },
    { number: 6, body: '<</Type/FontDescriptor/FontName/ABCDEF+D/Flags 4>>' },
    ...Array.from({ length: count }, (_, index) => [
      { number: 10 + 2 * index, body: `<</Type/Font/Subtype/Type1/BaseFont ${String(11 + 2 * index)} 0 R/FontDescriptor 6 0 R>>` },
      { number: 11 + 2 * index, body: '/ABCDEF+F' },
    ]).flat(),
  ]);
  // A first copy parses the source, so that the copy measured charges reading and grouping alone.
  return withOperation([source], { maxProcessedBytes: Number.MAX_SAFE_INTEGER, maxImageBytes: Number.MAX_SAFE_INTEGER }, () => {
    copyPage(createDocument(), source, 0);
    const before = currentMeter().used;
    copyPage(createDocument(), source, 0);
    return currentMeter().used - before;
  });
};

// A stream of `length` bytes whose data the source holds in two segments, copied with views.
const copiedInTwoSegments = (length: number): readonly [number, boolean, number] => {
  const data = 'x'.repeat(length);
  const pdf = buildPdf([
    {
      xref: 'classic',
      objects: [
        { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
        { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
        { number: 3, body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 1 1]/Contents 4 0 R>>' },
        { number: 4, body: streamBody('', data) },
      ],
      trailer: '/Root 1 0 R',
    },
  ]);
  const start = pdf.text.indexOf(data);
  const target = createDocument();
  const { copied } = copyPage(target, loadDocument([pdf.bytes.slice(0, start + 100), pdf.bytes.slice(start + 100)]), 0);
  const [copy] = placementHostOf(target)?.copies ?? [];
  return copy?.kind === 'stream' ? [streamSpans(copy.data).length, copy.views, copied.bytes - heap(`<</Length ${String(length)}>>`, 0)] : [0, false, 0];
};

// A stream of `length` bytes, whose Length is written with seven digits so that both files parse alike, copied into an array of the copy's own.
const chargedForCopiedData = (length: number): number => {
  const data = 'x'.repeat(length);
  const source = load('/Contents 4 0 R', [{ number: 4, body: `<</Length ${String(length).padStart(7, '0')}>>\nstream\n${data}\nendstream` }]);
  return withOperation([source], { maxProcessedBytes: Number.MAX_SAFE_INTEGER, maxImageBytes: Number.MAX_SAFE_INTEGER }, () => {
    copyPage(createDocument(), source, 0, { streamData: 'copy' });
    return currentMeter().used;
  });
};

// The tagged font names the copies hold, as BaseFont or FontName values or as name objects, in copy order.
const tagsOf = (target: PdfDocument | LoadedDocument): ReadonlyArray<string> =>
  copiesOf(target).flatMap(copy => [...(/\/([A-Z]{6}\+\w+)/u.exec(copy) ?? [])].slice(1));

const FONT_FILE = parseOpenTypeFont(
  syntheticTrueType({ name: 'Copied-Regular', glyphs: [{ advance: 500 }, { advance: 600, box: [0, 0, 500, 700] }], characters: [[0x41, 1]] }),
);

// The data chunks of a target's first copy, a stream.
const chunksOf = (target: PdfDocument): ReadonlyArray<Uint8Array> => {
  const copy = placementHostOf(target)?.copies[0];
  return copy?.kind === 'stream' ? streamSpans(copy.data) : [];
};

// The subset tag a created document's embedded font gets when the document shows a character with it and is saved.
const saved = (document: PdfDocument): string => {
  const handle = embedFont(document, FONT_FILE);
  document.addPage({ mediaBox: rect(pt(0), pt(0), pt(100), pt(100)) }).draw(content => {
    content.text(writer => {
      writer.font(handle, 9);
      writer.show('A');
    });
  });
  const [font] = listFonts(loadDocument(document.save().toBytes()), { shownOn: false }).fonts;
  return font?.subset.state === 'subset' ? font.subset.tag : '';
};

describe('the objects a page reaches', () => {
  it('copies an object two resources name once, and maps every reference to its copy id', () => {
    const source = load('/Resources<</Font<</F1 5 0 R/F2 5 0 R>>>>/Contents 4 0 R', [
      { number: 4, body: CONTENT },
      { number: 5, body: FONT },
      { number: 6, body: '<</Type/Font/Subtype/Type1/BaseFont/Courier>>' },
    ]);
    const target = createDocument();
    const page = copyPage(target, source, 0);
    // The direct Resources is copied on every call: what it takes is what it takes on a page that reaches no object.
    const resources = copyPage(createDocument(), load('/Resources<</Font<</F1 5 0 R/F2 5 0 R>>>>', []), 0).copied.bytes;
    expect([copiesOf(target), page.resources === undefined ? '' : syntax(page.resources), page.contents, page.copied, page.leftBehind]).toStrictEqual([
      [FONT, '<<>> stream BT /F1 9 Tf ET'],
      '<</Font<</F1 0 0 R/F2 0 0 R>>>>',
      [1],
      { objects: 2, bytes: FONT_BYTES + CONTENT_BYTES + resources, reused: 0 },
      { severedReferences: 0, droppedEntries: 0, resourceless: 0 },
    ]);
  });

  it('adds nothing when the same page is copied again, reusing every copy', () => {
    const source = load('/Resources 7 0 R/Contents[4 0 R 8 0 R]', [
      { number: 4, body: CONTENT },
      { number: 5, body: FONT },
      { number: 7, body: '<</Font<</F1 5 0 R>>>>' },
      { number: 8, body: streamBody('', 'q Q') },
    ]);
    const target = createDocument();
    const first = copyPage(target, source, 0);
    const copies = copiesOf(target);
    const second = copyPage(target, source, 0);
    expect([first.copied.objects, second.copied, copiesOf(target), second.resources, second.contents]).toStrictEqual([
      4,
      { objects: 0, bytes: 0, reused: 4 },
      copies,
      first.resources,
      first.contents,
    ]);
  });
});

describe('reusing copies across calls', () => {
  // Resources 8 names form 6, which names font 5 in its own resources, and font 7.
  const FORM = streamBody('/Type/XObject/Subtype/Form/BBox[0 0 1 1]/Resources<</Font<</F 5 0 R>>>>', '');
  const objects = [
    { number: 4, body: CONTENT },
    { number: 5, body: FONT },
    { number: 6, body: FORM },
    { number: 7, body: '<</Type/Font/Subtype/Type1/BaseFont/Courier>>' },
    { number: 8, body: '<</XObject<</X 6 0 R>>/Font<</F1 7 0 R>>>>' },
  ];

  it('copies an edited object anew, with every object that reaches it, and reuses the rest', () => {
    const source = load('/Resources 8 0 R/Contents 4 0 R', objects);
    const target = createDocument();
    copyPage(target, source, 0);
    const before = copiesOf(target);
    source.set(pdfReference(5, 0), { kind: 'dictionary', entries: new PdfDictionaryEntries([[pdfName('BaseFont').bytes, pdfName('Times-Roman')]]) });
    const second = copyPage(target, source, 0);
    // The first call copied 8, 7, 6, 5 and 4 as copies 0 to 4.
    expect([before, copiesOf(target).slice(5), second.copied.objects, second.copied.reused, second.resources]).toStrictEqual([
      [
        '<</XObject<</X 2 0 R>>/Font<</F1 1 0 R>>>>',
        '<</Type/Font/Subtype/Type1/BaseFont/Courier>>',
        '<</Type/XObject/Subtype/Form/BBox[0 0 1 1]/Resources<</Font<</F 3 0 R>>>>>> stream ',
        FONT,
        '<<>> stream BT /F1 9 Tf ET',
      ],
      [
        '<</XObject<</X 6 0 R>>/Font<</F1 1 0 R>>>>',
        '<</Type/XObject/Subtype/Form/BBox[0 0 1 1]/Resources<</Font<</F 7 0 R>>>>>> stream ',
        '<</BaseFont/Times-Roman>>',
      ],
      3,
      2,
      { kind: 'reference', objectNumber: 5, generation: 0 },
    ]);
  });

  it('keeps reusing copies after edits that keep each change, such as setting metadata and appending content to another page', () => {
    const source = loadDocument(
      buildPdf([
        {
          xref: 'classic',
          objects: [
            { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
            { number: 2, body: '<</Type/Pages/Kids[3 0 R 9 0 R]/Count 2/MediaBox[0 0 100 100]>>' },
            { number: 3, body: '<</Type/Page/Parent 2 0 R/Resources 8 0 R/Contents 4 0 R>>' },
            { number: 9, body: '<</Type/Page/Parent 2 0 R/Resources<<>>/Contents 10 0 R>>' },
            { number: 10, body: streamBody('', 'q Q') },
            ...objects,
          ],
          trailer: '/Root 1 0 R/ID[<0102030405060708090A0B0C0D0E0F10><0102030405060708090A0B0C0D0E0F10>]',
        },
      ]).bytes,
    );
    source.set(pdfReference(7, 0), { kind: 'dictionary', entries: new PdfDictionaryEntries([[pdfName('BaseFont').bytes, pdfName('Times-Roman')]]) });
    const target = createDocument();
    const first = copyPage(target, source, 0);
    setMetadata(source, { title: 'Proof', modificationDate: pdfDate({ year: 2024, month: 3, day: 1, hour: 12, minute: 0, second: 0, offset: 'Z' }) });
    source.page(1).appendContent(Uint8Array.from([0x71, 0x20, 0x51]));
    expect([first.copied.objects, copyPage(target, source, 0).copied]).toStrictEqual([5, { objects: 0, bytes: 0, reused: 5 }]);
  });

  it('copies anew an object whose earlier copy names a copy another page has since replaced', () => {
    // Pages 3 and 9 both reach font 5: page 3 through resources object 8, page 9 directly.
    const source = loadDocument(
      buildPdf([
        {
          xref: 'classic',
          objects: [
            { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
            { number: 2, body: '<</Type/Pages/Kids[3 0 R 9 0 R]/Count 2/MediaBox[0 0 100 100]>>' },
            { number: 3, body: '<</Type/Page/Parent 2 0 R/Resources 8 0 R>>' },
            { number: 5, body: FONT },
            { number: 8, body: '<</Font<</F1 5 0 R>>>>' },
            { number: 9, body: '<</Type/Page/Parent 2 0 R/Resources<</Font<</F1 5 0 R>>>>>>' },
          ],
          trailer: '/Root 1 0 R',
        },
      ]).bytes,
    );
    const target = createDocument();
    copyPage(target, source, 0);
    source.set(pdfReference(5, 0), { kind: 'dictionary', entries: new PdfDictionaryEntries([[pdfName('BaseFont').bytes, pdfName('Times-Roman')]]) });
    const other = copyPage(target, source, 1);
    const again = copyPage(target, source, 0);
    expect([other.copied.objects, again.copied, copiesOf(target).slice(2), again.resources]).toStrictEqual([
      1,
      { objects: 1, bytes: RESOURCES_BYTES, reused: 1 },
      ['<</BaseFont/Times-Roman>>', '<</Font<</F1 2 0 R>>>>'],
      { kind: 'reference', objectNumber: 3, generation: 0 },
    ]);
  });

  it('copies anew an object whose earlier copy names an object that now reads as null', () => {
    const source = load('/Resources 8 0 R', [
      { number: 5, body: FONT },
      { number: 8, body: '<</Font<</F1 5 0 R>>>>' },
    ]);
    const target = createDocument();
    copyPage(target, source, 0);
    source.delete(pdfReference(5, 0));
    const again = copyPage(target, source, 0);
    expect([again.copied.objects, again.copied.reused, copiesOf(target).slice(2)]).toStrictEqual([1, 0, ['<</Font<<>>>>']]);
  });
});

describe('what a copy leaves behind', () => {
  it('copies references to document structure as null, counting each, and copies nothing outside the page', () => {
    // Form 6 names itself and every kind of document structure; only it and the content stream are the page's own.
    const form = streamBody(
      '/Type/XObject/Subtype/Form/BBox[0 0 1 1]/Self 6 0 R/Page 3 0 R/Tree 2 0 R/Catalog 1 0 R/Annotation 10 0 R/Element 11 0 R/Item 13 0 R/Root 15 0 R/Outline 14 0 R/Typed 16 0 R/TypedElement 17 0 R/Orphan 18 0 R/Destination[3 0 R/Fit]/Again[3 0 R]',
      '',
    );
    const source = load(
      '/Resources<</XObject<</X 6 0 R>>>>/Contents 4 0 R',
      [
        { number: 4, body: CONTENT },
        { number: 6, body: form },
        // An annotation without Type, a structure element and an outline item, each told by its entries.
        { number: 10, body: '<</Subtype/Link/Rect[0 0 1 1]/P 3 0 R>>' },
        { number: 11, body: '<</S/P/P 12 0 R/K 0>>' },
        { number: 12, body: '<</S/Document/P 15 0 R>>' },
        { number: 13, body: '<</Title(One)/Parent 14 0 R>>' },
        // The outline dictionary without its optional Type, known only as the one the catalog names.
        { number: 14, body: '<</First 13 0 R/Last 13 0 R/Count 1>>' },
        { number: 15, body: '<</Type/StructTreeRoot/K 12 0 R>>' },
        // Known by Type alone: an annotation without Rect, a structure element without S and P, and a page outside the page tree.
        { number: 16, body: '<</Type/Annot/Subtype/Text>>' },
        { number: 17, body: '<</Type/StructElem/K 0>>' },
        { number: 18, body: '<</Type/Page/MediaBox[0 0 1 1]>>' },
      ],
      { catalog: '/StructTreeRoot 15 0 R/Outlines 14 0 R' },
    );
    const target = createDocument();
    const page = copyPage(target, source, 0);
    expect([copiedNumbers(target, source), copiesOf(target), page.leftBehind.severedReferences]).toStrictEqual([
      [4, 6],
      ['<</Type/XObject/Subtype/Form/BBox[0 0 1 1]/Self 0 0 R/Destination[null /Fit]/Again[null]>> stream ', '<<>> stream BT /F1 9 Tf ET'],
      13,
    ]);
  });

  it('tells document structure by indirect names, by what its Parent or P names, and by the entries every outline item and annotation has', () => {
    const source = load('/Resources<</Properties<</A 20 0 R/B 30 0 R/C 40 0 R/D 50 0 R/E 60 0 R/F 70 0 R/G 80 0 R/H 90 0 R>>>>', [
      // An annotation without Type whose Subtype is indirect.
      { number: 20, body: '<</Subtype 21 0 R/Rect[0 0 1 1]/Contents(note)>>' },
      { number: 21, body: '/Link' },
      // A structure element without Type whose S is indirect.
      { number: 30, body: '<</S 31 0 R/P 32 0 R/K 0>>' },
      { number: 31, body: '/P' },
      { number: 32, body: '<</K[30 0 R]>>' },
      // A page outside the page tree, without Type, whose Parent is a page tree node.
      { number: 40, body: '<</Parent 2 0 R/MediaBox[0 0 9 9]/Contents 41 0 R>>' },
      { number: 41, body: streamBody('', 'other page') },
      // An outline item without Parent.
      { number: 50, body: '<</Title(Chapter 1)/Next 51 0 R>>' },
      { number: 51, body: '<</Title(Chapter 2)/Prev 50 0 R>>' },
      // An annotation of a subtype no table lists.
      { number: 60, body: '<</Subtype/VendorThing/Rect[0 0 1 1]/T(author)>>' },
      // A structure element whose Type is indirect.
      { number: 70, body: '<</Type 71 0 R/K 0>>' },
      { number: 71, body: '/StructElem' },
      // A dictionary whose P names the page.
      { number: 80, body: '<</P 3 0 R/Note(x)>>' },
      { number: 90, body: '<</Own true>>' },
    ]);
    const target = createDocument();
    const page = copyPage(target, source, 0);
    expect([copiedNumbers(target, source), page.leftBehind.severedReferences]).toStrictEqual([[90], 7]);
  });

  it('copies actions, form fields and document structure held as direct values as null, and keeps dictionaries that only look like them', () => {
    const source = load('/Resources<</Properties<</A 5 0 R/B 6 0 R/C 7 0 R>>>>', [
      { number: 5, body: '<</S/JavaScript/JS(script)>>' },
      {
        number: 6,
        body: '<</Act<</S/URI/URI(https://example.com)>>/Group<</S/Transparency>>/Field<</T(name)/Kids[]>>/Title<</T(x)>>/Note<</Type/Annot/Subtype/Text/Rect[0 0 1 1]/Contents(payload)>>/Keep 1>>',
      },
      { number: 7, body: '<</FT/Tx/V(value)>>' },
    ]);
    const target = createDocument();
    const page = copyPage(target, source, 0);
    expect([copiedNumbers(target, source), copiesOf(target), page.leftBehind.severedReferences]).toStrictEqual([
      [6],
      ['<</Group<</S/Transparency>>/Title<</T(x)>>/Keep 1>>'],
      5,
    ]);
  });

  it('copies as null references to the objects the catalog and the trailer name', () => {
    const source = load(
      '/Resources<</Properties<</A 6 0 R/B 9 0 R/C 12 0 R/D 14 0 R/E 15 0 R/F 16 0 R/G 17 0 R>>>>',
      [
        { number: 6, body: '<</Dests 7 0 R>>' },
        { number: 7, body: '<</Names[(one)[3 0 R/Fit]]>>' },
        { number: 9, body: '<</Fields[10 0 R]>>' },
        { number: 10, body: '<</FT/Tx/T(name)/V(value)>>' },
        { number: 12, body: '<</S/GTS_PDFX/OutputConditionIdentifier(FOGRA39)>>' },
        { number: 14, body: streamBody('/Subtype/XML', 'packet') },
        { number: 15, body: '<</Producer(writer)>>' },
        { number: 16, body: '<</Own true>>' },
        { number: 17, body: '<</Labels true>>' },
      ],
      { catalog: '/Names 6 0 R/AcroForm 9 0 R/OutputIntents[12 0 R]/Metadata 14 0 R/PageLabels 17 0 R', trailer: '/Info 15 0 R' },
    );
    const target = createDocument();
    const page = copyPage(target, source, 0);
    expect([copiedNumbers(target, source), page.leftBehind.severedReferences]).toStrictEqual([[16], 6]);
  });

  it('follows no page entry other than Resources, Group and Contents', () => {
    const source = load(
      '/Resources<<>>/Contents 4 0 R/Annots[10 0 R]/Metadata 11 0 R/PieceInfo 12 0 R/Thumb 13 0 R/B[14 0 R]/AA 15 0 R/StructParents 0/Trans 16 0 R',
      [
        { number: 4, body: CONTENT },
        { number: 10, body: '<</Subtype/Text/Contents(note)>>' },
        { number: 11, body: streamBody('/Type/Metadata/Subtype/XML', 'packet') },
        { number: 12, body: '<</Piece<</Private 17 0 R>>>>' },
        { number: 13, body: streamBody('/Width 1/Height 1/ColorSpace/DeviceGray/BitsPerComponent 8', 'x') },
        { number: 14, body: '<</T 18 0 R>>' },
        { number: 15, body: '<</O<</S/JavaScript/JS(x)>>>>' },
        { number: 16, body: '<</S/Dissolve>>' },
        { number: 17, body: '(private)' },
        { number: 18, body: '<</Type/Thread>>' },
      ],
    );
    const target = createDocument();
    copyPage(target, source, 0);
    expect(copiedNumbers(target, source)).toStrictEqual([4]);
  });

  it('leaves the entries that tie them to the source out of form and image XObjects only', () => {
    const tied = '/Metadata 20 0 R/PieceInfo 21 0 R/LastModified(D:2024)/StructParent 1/StructParents 2/OPI 22 0 R/Ref 23 0 R/AF[24 0 R]';
    const source = load('/Resources<</XObject<</X 6 0 R/I 7 0 R>>/ColorSpace<</CS[/ICCBased 8 0 R]>>/Font<</F 9 0 R>>>>', [
      { number: 6, body: streamBody(`/Subtype/Form/BBox[0 0 1 1]${tied}`, '') },
      { number: 7, body: streamBody(`/Subtype/Image/Width 1/Height 1/ColorSpace/DeviceGray/BitsPerComponent 8${tied}`, 'x') },
      { number: 8, body: streamBody('/N 1/Metadata 25 0 R', 'icc') },
      { number: 9, body: '<</Type/Font/Subtype/TrueType/BaseFont/Sans/FontDescriptor 10 0 R>>' },
      { number: 10, body: '<</Type/FontDescriptor/FontName/Sans/Metadata 26 0 R/StructParent 3>>' },
      { number: 20, body: streamBody('/Type/Metadata/Subtype/XML', 'form packet') },
      { number: 21, body: '<<>>' },
      { number: 22, body: '<<>>' },
      { number: 23, body: '<<>>' },
      { number: 24, body: '<<>>' },
      { number: 25, body: streamBody('/Type/Metadata/Subtype/XML', 'profile packet') },
      { number: 26, body: streamBody('/Type/Metadata/Subtype/XML', 'descriptor packet') },
    ]);
    const target = createDocument();
    const page = copyPage(target, source, 0);
    expect([copiedNumbers(target, source), copiesOf(target), page.leftBehind.droppedEntries]).toStrictEqual([
      [6, 7, 8, 9, 10, 25, 26],
      [
        '<</Type/Font/Subtype/TrueType/BaseFont/Sans/FontDescriptor 1 0 R>>',
        '<</Type/FontDescriptor/FontName/Sans/Metadata 2 0 R/StructParent 3>>',
        '<</Type/Metadata/Subtype/XML>> stream descriptor packet',
        '<</N 1/Metadata 4 0 R>> stream icc',
        '<</Type/Metadata/Subtype/XML>> stream profile packet',
        '<</Subtype/Image/Width 1/Height 1/ColorSpace/DeviceGray/BitsPerComponent 8>> stream x',
        '<</Subtype/Form/BBox[0 0 1 1]>> stream ',
      ],
      16,
    ]);
  });

  it('reads a Subtype held in an object of its own as a direct one when it drops entries and counts objects without Resources', () => {
    const source = load('/Resources<</XObject<</X 6 0 R>>/Font<</T 7 0 R>>>>', [
      { number: 6, body: streamBody('/Subtype 21 0 R/BBox[0 0 1 1]/Metadata 30 0 R/PieceInfo 31 0 R/OPI 32 0 R/Ref 33 0 R', '') },
      {
        number: 7,
        body: '<</Type/Font/Subtype 22 0 R/FontBBox[0 0 1 1]/FontMatrix[1 0 0 1 0 0]/CharProcs<<>>/Encoding<<>>/FirstChar 0/LastChar 0/Widths[0]>>',
      },
      { number: 21, body: '/Form' },
      { number: 22, body: '/Type3' },
      { number: 30, body: streamBody('/Type/Metadata/Subtype/XML', 'packet') },
      { number: 31, body: '<<>>' },
      { number: 32, body: '<<>>' },
      { number: 33, body: '<<>>' },
    ]);
    const target = createDocument();
    const page = copyPage(target, source, 0);
    expect([copiedNumbers(target, source), page.leftBehind]).toStrictEqual([[6, 7, 21, 22], { severedReferences: 0, droppedEntries: 4, resourceless: 2 }]);
  });

  it('counts forms, tiling patterns and Type 3 fonts without Resources of their own', () => {
    const source = load('/Resources<</XObject<</A 5 0 R/B 6 0 R>>/Pattern<</P 7 0 R/Q 8 0 R/S 11 0 R>>/Font<</T 9 0 R/U 10 0 R>>>>', [
      { number: 5, body: streamBody('/Subtype/Form/BBox[0 0 1 1]', '') },
      { number: 6, body: streamBody('/Subtype/Form/BBox[0 0 1 1]/Resources<<>>', '') },
      { number: 7, body: streamBody('/PatternType 1/PaintType 1/TilingType 1/BBox[0 0 1 1]/XStep 1/YStep 1', '') },
      { number: 8, body: streamBody('/PatternType 1/PaintType 1/TilingType 1/BBox[0 0 1 1]/XStep 1/YStep 1/Resources<<>>', '') },
      { number: 9, body: '<</Type/Font/Subtype/Type3/FontBBox[0 0 1 1]/FontMatrix[1 0 0 1 0 0]/CharProcs<<>>/Encoding<<>>/FirstChar 0/LastChar 0/Widths[0]>>' },
      {
        number: 10,
        body: '<</Type/Font/Subtype/Type3/FontBBox[0 0 1 1]/FontMatrix[1 0 0 1 0 0]/CharProcs<<>>/Encoding<<>>/FirstChar 0/LastChar 0/Widths[0]/Resources<<>>>>',
      },
      // A shading pattern has no content of its own.
      { number: 11, body: '<</PatternType 2/Shading<<>>>>' },
    ]);
    const target = createDocument();
    expect(copyPage(target, source, 0).leftBehind).toStrictEqual({ severedReferences: 0, droppedEntries: 0, resourceless: 3 });
  });

  it('counts a Type 3 font without Resources of its own that is written directly', () => {
    const font = '/Type/Font/Subtype/Type3/FontBBox[0 0 1 1]/FontMatrix[1 0 0 1 0 0]/CharProcs<<>>/Encoding<<>>/FirstChar 0/LastChar 0/Widths[0]';
    const source = load(`/Resources<</Font<</T<<${font}>>/U<<${font}/Resources<<>>>>/V<<${font}>>>>>>`, []);
    expect(copyPage(createDocument(), source, 0).leftBehind).toStrictEqual({ severedReferences: 0, droppedEntries: 0, resourceless: 2 });
  });

  it.each(['Btn', 'Tx', 'Ch', 'Sig'])('leaves a dictionary with field type %s behind', type => {
    const source = load('/Resources<</Properties<</Field 6 0 R/Keep 7 0 R>>>>', [
      { number: 6, body: `<</FT/${type}/T(field)/V(secret)>>` },
      { number: 7, body: '<</Private 42>>' },
    ]);
    const target = createDocument();
    const { resources, leftBehind } = copyPage(target, source, 0);
    expect([resources === undefined ? undefined : syntax(resources), copiesOf(target), leftBehind.severedReferences]).toStrictEqual([
      '<</Properties<</Keep 0 0 R>>>>',
      ['<</Private 42>>'],
      1,
    ]);
  });

  it('leaves a root field without FT and a named child with Parent behind', () => {
    const source = load(
      '/Resources<</Properties<</Root 6 0 R/Terminal 7 0 R/Indirect 8 0 R/WrongName 9 0 R/WrongType 10 0 R/StringType 11 0 R>>>>',
      [
        { number: 6, body: '<</T(root)/Kids[7 0 R]/DA(secret)>>' },
        { number: 7, body: '<</T(terminal)/Parent 6 0 R/V(secret)>>' },
        { number: 8, body: '<</FT 12 0 R/T(indirect)/V(secret)>>' },
        { number: 9, body: '<</T/ResourceName/Kids[]>>' },
        { number: 10, body: '<</FT/Other/T(property)/Kids[]>>' },
        { number: 11, body: '<</FT(Tx)/T(property)/Kids[]>>' },
        { number: 12, body: '/Tx' },
      ],
      { catalog: '/AcroForm<</Fields[6 0 R 8 0 R]>>' },
    );
    const target = createDocument();
    const { resources, leftBehind } = copyPage(target, source, 0);
    expect([resources === undefined ? undefined : syntax(resources), copiesOf(target), leftBehind.severedReferences]).toStrictEqual([
      '<</Properties<</WrongName 2 0 R/WrongType 1 0 R/StringType 0 0 R>>>>',
      ['<</FT(Tx)/T(property)/Kids[]>>', '<</FT/Other/T(property)/Kids[]>>', '<</T/ResourceName/Kids[]>>'],
      3,
    ]);
  });

  it('treats an FT reference to a free, missing, wrong-generation or null object as absent', () => {
    const source = load('/Resources<</Properties<</Free 6 0 R/Missing 7 0 R/OtherGeneration 8 0 R/Null 9 0 R/Present 10 0 R>>>>', [
      { number: 6, body: '<</FT 19 0 R/T(free)/Kids[]>>' },
      { number: 7, body: '<</FT 99 0 R/T(missing)/Kids[]>>' },
      { number: 8, body: '<</FT 20 0 R/T(wrong generation)/Kids[]>>' },
      { number: 9, body: '<</FT 21 0 R/T(null)/Kids[]>>' },
      { number: 10, body: '<</FT 22 0 R/T(property)/Kids[]>>' },
      { number: 20, generation: 1, body: '/Other' },
      { number: 21, body: 'null' },
      { number: 22, body: '/Other' },
    ]);
    const target = createDocument();
    const { resources, leftBehind } = copyPage(target, source, 0);
    expect([resources === undefined ? undefined : syntax(resources), copiesOf(target), leftBehind.severedReferences]).toStrictEqual([
      '<</Properties<</Present 0 0 R>>>>',
      ['<</FT 1 0 R/T(property)/Kids[]>>', '/Other'],
      4,
    ]);
  });

  it.each([
    { category: 'ExtGState', resource: '<</Type/ExtGState/CA 0.5>>' },
    { category: 'ColorSpace', resource: '/DeviceGray' },
    { category: 'Pattern', resource: '<</PatternType 2/Shading<</ShadingType 2/ColorSpace/DeviceGray>>>>' },
    { category: 'Shading', resource: '<</ShadingType 2/ColorSpace/DeviceGray/Coords[0 0 1 0]>>' },
    { category: 'XObject', resource: streamBody('/Subtype/Form/BBox[0 0 1 1]/Resources<<>>', '1 g') },
    { category: 'Font', resource: FONT },
    { category: 'Properties', resource: '<</Private 42>>' },
  ])('keeps the names Title and Next in the $category resource map', ({ category, resource }) => {
    const source = load(`/Resources<</${category} 5 0 R>>`, [
      { number: 5, body: '<</Title 6 0 R/Next 6 0 R>>' },
      { number: 6, body: resource },
    ]);
    const target = createDocument();
    const { resources, leftBehind } = copyPage(target, source, 0);
    expect([resources === undefined ? undefined : syntax(resources), copiesOf(target), leftBehind.severedReferences]).toStrictEqual([
      `<</${category} 0 0 R>>`,
      ['<</Title 1 0 R/Next 1 0 R>>', category === 'XObject' ? '<</Subtype/Form/BBox[0 0 1 1]/Resources<<>>>> stream 1 g' : resource],
      0,
    ]);
  });

  it.each([
    { names: 'S and P', input: '/S/DeviceGray/P 6 0 R', output: '/S/DeviceGray/P 0 0 R' },
    { names: 'Rect and Subtype', input: '/Rect 6 0 R/Subtype/DeviceGray', output: '/Rect 0 0 R/Subtype/DeviceGray' },
  ])('keeps the names $names in a direct ColorSpace resource map', ({ input, output }) => {
    const source = load(`/Resources<</ColorSpace<<${input}>>>>`, [{ number: 6, body: '/DeviceRGB' }]);
    const target = createDocument();
    const { resources, leftBehind } = copyPage(target, source, 0);
    expect([resources === undefined ? undefined : syntax(resources), copiesOf(target), leftBehind.severedReferences]).toStrictEqual([
      `<</ColorSpace<<${output}>>>>`,
      ['/DeviceRGB'],
      0,
    ]);
  });

  it('keeps the names in an inherited resource map', () => {
    const source = load('', [{ number: 6, body: FONT }], { pages: '/Resources<</Font<</Title 6 0 R/Prev 6 0 R>>>>' });
    const target = createDocument();
    const { resources, leftBehind } = copyPage(target, source, 0);
    expect([resources === undefined ? undefined : syntax(resources), copiesOf(target), leftBehind.severedReferences]).toStrictEqual([
      '<</Font<</Title 0 0 R/Prev 0 0 R>>>>',
      [FONT],
      0,
    ]);
  });

  it.each([
    { category: 'XObject', entry: '/Subtype/Form/BBox[0 0 1 1]', stream: true },
    { category: 'Pattern', entry: '/PatternType 1/PaintType 1/TilingType 1/BBox[0 0 1 1]/XStep 1/YStep 1', stream: true },
    {
      category: 'Font',
      entry: '/Type/Font/Subtype/Type3/FontBBox[0 0 1 1]/FontMatrix[1 0 0 1 0 0]/CharProcs<<>>/Encoding<<>>/FirstChar 0/LastChar 0/Widths[0]',
      stream: false,
    },
  ])('keeps the names in the resource map of a nested $category', ({ category, entry, stream }) => {
    const source = load(`/Resources<</${category}<</R 5 0 R>>>>`, [
      { number: 5, body: stream ? streamBody(`${entry}/Resources 6 0 R`, '') : `<<${entry}/Resources 6 0 R>>` },
      { number: 6, body: '<</Font<</Title 7 0 R/Last 7 0 R>>>>' },
      { number: 7, body: FONT },
    ]);
    const target = createDocument();
    const { resources, leftBehind } = copyPage(target, source, 0);
    expect([resources === undefined ? undefined : syntax(resources), copiesOf(target), leftBehind.severedReferences]).toStrictEqual([
      `<</${category}<</R 0 0 R>>>>`,
      [`<<${entry}/Resources 1 0 R>>${stream ? ' stream ' : ''}`, '<</Font<</Title 2 0 R/Last 2 0 R>>>>', FONT],
      0,
    ]);
  });

  it('keeps the resource map of a tiling pattern with an indirect PatternType', () => {
    const dictionary = '/PaintType 1/TilingType 1/BBox[0 0 1 1]/XStep 1/YStep 1/Resources<</Font<</Title 6 0 R/First 6 0 R>>>>';
    const source = load('/Resources<</Pattern<</R 5 0 R>>>>', [
      { number: 5, body: streamBody(`/PatternType 7 0 R${dictionary}`, '') },
      { number: 6, body: FONT },
      { number: 7, body: '1' },
    ]);
    const target = createDocument();
    const { resources, leftBehind } = copyPage(target, source, 0);
    expect([resources === undefined ? undefined : syntax(resources), copiesOf(target), leftBehind.severedReferences]).toStrictEqual([
      '<</Pattern<</R 0 0 R>>>>',
      [`<</PatternType 2 0 R${dictionary.replaceAll('6 0 R', '1 0 R')}>> stream `, FONT, '1'],
      0,
    ]);
  });

  it.each(['/Properties<</Alias 5 0 R>>/Font 5 0 R', '/Font 5 0 R/Properties<</Alias 5 0 R>>'])(
    'keeps a resource map even when another reference to it is severed',
    entries => {
      const source = load(`/Resources<<${entries}>>`, [
        { number: 5, body: '<</Title 6 0 R/Parent 6 0 R>>' },
        { number: 6, body: FONT },
      ]);
      const target = createDocument();
      const { resources, leftBehind } = copyPage(target, source, 0);
      const expected = entries.replace('/Alias 5 0 R', '').replace('/Font 5 0 R', '/Font 0 0 R');
      expect([resources === undefined ? undefined : syntax(resources), copiesOf(target), leftBehind.severedReferences]).toStrictEqual([
        `<<${expected}>>`,
        ['<</Title 1 0 R/Parent 1 0 R>>', FONT],
        1,
      ]);
    },
  );

  it('keeps a direct category map and its artwork when the resources also appear as a property value', () => {
    const source = load('/Resources<</XObject<</Fm 5 0 R>>/Properties<</Alias 6 0 R>>>>', [
      { number: 5, body: streamBody('/Subtype/Form/BBox[0 0 10 10]/Resources 6 0 R', '/Next Do') },
      { number: 6, body: '<</XObject<</Title 7 0 R/Next 7 0 R>>>>' },
      { number: 7, body: streamBody('/Subtype/Form/BBox[0 0 10 10]/Resources<<>>', '0 0 10 10 re f') },
    ]);
    const target = createDocument();
    const { resources, leftBehind } = copyPage(target, source, 0);
    expect([resources === undefined ? undefined : syntax(resources), copiesOf(target), leftBehind.severedReferences]).toStrictEqual([
      '<</XObject<</Fm 1 0 R>>/Properties<</Alias 0 0 R>>>>',
      [
        '<<>>',
        '<</Subtype/Form/BBox[0 0 10 10]/Resources 2 0 R>> stream /Next Do',
        '<</XObject<</Title 3 0 R/Next 3 0 R>>>>',
        '<</Subtype/Form/BBox[0 0 10 10]/Resources<<>>>> stream 0 0 10 10 re f',
      ],
      1,
    ]);
  });

  it.each([
    { entry: 'AcroForm', page: '', catalog: '/AcroForm<</Fields[6 0 R]>>', objects: [{ number: 6, body: '<</T(unreadable' }] },
    {
      entry: 'Annots',
      page: '/Annots[6 0 R]',
      catalog: '',
      objects: [
        { number: 6, body: '<</Subtype/Widget/Rect[0 0 1 1]/Parent 7 0 R>>' },
        { number: 7, body: '<</T(unreadable' },
      ],
    },
  ])('copies the artwork when $entry points to an unreadable field', ({ page, catalog, objects }) => {
    const source = load(`/Contents 4 0 R/Resources<</Font<</F1 5 0 R>>>>${page}`, [{ number: 4, body: CONTENT }, { number: 5, body: FONT }, ...objects], {
      catalog,
    });
    const target = createDocument();
    const { resources, contents, leftBehind } = copyPage(target, source, 0);
    expect([resources === undefined ? undefined : syntax(resources), contents, copiesOf(target), leftBehind]).toStrictEqual([
      '<</Font<</F1 0 0 R>>>>',
      [1],
      [FONT, '<<>> stream BT /F1 9 Tf ET'],
      { severedReferences: 0, droppedEntries: 0, resourceless: 0 },
    ]);
  });
});

describe('reading the source', () => {
  it('leaves an indirect Length out and copies an indirect Filter and DecodeParms', () => {
    const data = latin1Text(deflateZlib(Uint8Array.from([0x71, 0x20, 0x51])));
    const source = load('/Contents 4 0 R', [
      { number: 4, body: `<</Length 5 0 R/Filter 6 0 R/DecodeParms 7 0 R>>\nstream\n${data}\nendstream` },
      { number: 5, body: String(data.length) },
      { number: 6, body: '[/FlateDecode]' },
      { number: 7, body: '[null]' },
    ]);
    const target = createDocument();
    copyPage(target, source, 0);
    expect([copiedNumbers(target, source), copiesOf(target)]).toStrictEqual([
      [4, 6, 7],
      [`<</Filter 2 0 R/DecodeParms 1 0 R>> stream ${data}`, '[null]', '[/FlateDecode]'],
    ]);
  });

  it('reads the members of an indirect Contents array, skipping those that name no copied stream, and refuses Contents of another kind', () => {
    const source = load('/Contents 8 0 R', [
      { number: 4, body: CONTENT },
      { number: 5, body: streamBody('', 'q Q') },
      { number: 6, body: FONT },
      { number: 7, body: streamBody('', 'deleted') },
      // A null, a dictionary, a deleted stream, the page itself and a missing object between the two content streams.
      { number: 8, body: '[4 0 R null 6 0 R 7 0 R 3 0 R 9 0 R 5 0 R]' },
    ]);
    source.delete(pdfReference(7, 0));
    const target = createDocument();
    const page = copyPage(target, source, 0);
    expect([page.contents, copiedNumbers(target, source), page.leftBehind.severedReferences]).toStrictEqual([[0, 2], [4, 5, 6], 1]);
    expect(() => copyPage(createDocument(), load('/Contents 5', []), 0)).toThrow(ParseError);
  });

  it('copies objects that live in object streams', () => {
    const source = loadDocument(
      buildPdf([
        {
          xref: 'stream',
          objects: [
            { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
            { number: 3, body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 100 100]/Resources 5 0 R/Contents 4 0 R>>' },
            { number: 4, body: CONTENT },
          ],
          objectStreams: [
            {
              number: 8,
              members: [
                { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
                { number: 5, body: '<</Font<</F1 6 0 R>>>>' },
                { number: 6, body: FONT },
              ],
            },
          ],
          trailer: '/Root 1 0 R',
        },
      ]).bytes,
    );
    const target = createDocument();
    const page = copyPage(target, source, 0);
    expect([copiesOf(target), page.copied]).toStrictEqual([
      ['<</Font<</F1 1 0 R>>>>', FONT, '<<>> stream BT /F1 9 Tf ET'],
      { objects: 3, bytes: RESOURCES_BYTES + FONT_BYTES + CONTENT_BYTES, reused: 0 },
    ]);
  });

  it('copies the Resources a page inherits, its Group with an ICC profile, and returns its inherited boxes and rotation', () => {
    const source = load(
      '/Contents 4 0 R/Group<</S/Transparency/CS[/ICCBased 5 0 R]>>/TrimBox[10 10 90 90]/UserUnit 2',
      [
        { number: 4, body: CONTENT },
        { number: 5, body: streamBody('/N 3', 'profile') },
        { number: 6, body: '<</Font<</F1 7 0 R>>>>' },
        { number: 7, body: FONT },
      ],
      { pages: '/Resources 6 0 R/MediaBox[0 0 200 300]/CropBox[0 0 150 250]/Rotate 90', mediaBox: '' },
    );
    const target = createDocument();
    const page = copyPage(target, source, 0);
    expect([copiesOf(target), page.resources, page.group === undefined ? '' : syntax(page.group), page.contents, page.boxes]).toStrictEqual([
      ['<</Font<</F1 1 0 R>>>>', FONT, '<</N 3>> stream profile', '<<>> stream BT /F1 9 Tf ET'],
      { kind: 'reference', objectNumber: 0, generation: 0 },
      '<</S/Transparency/CS[/ICCBased 2 0 R]>>',
      [3],
      {
        MediaBox: { rect: [0, 0, 200, 300], explicit: true, inheritedFrom: pdfReference(2, 0) },
        CropBox: { rect: [0, 0, 150, 250], explicit: true, inheritedFrom: pdfReference(2, 0) },
        BleedBox: { rect: [0, 0, 150, 250], explicit: false },
        TrimBox: { rect: [10, 10, 90, 90], explicit: true },
        ArtBox: { rect: [0, 0, 150, 250], explicit: false },
        rotate: 90,
        userUnit: 2,
      },
    ]);
  });

  it('returns boxes that share nothing with the source or with each other', () => {
    const source = load('/Resources<<>>', [], { pages: '/MediaBox[0 0 200 300]', mediaBox: '' });
    const { boxes } = copyPage(createDocument(), source, 0);
    const node = internalsOf(source)?.pages[0]?.parent?.reference;
    const rects = [boxes.MediaBox.rect, boxes.CropBox.rect, boxes.BleedBox.rect, boxes.TrimBox.rect, boxes.ArtBox.rect];
    expect([boxes.MediaBox.inheritedFrom, boxes.MediaBox.inheritedFrom === node, new Set(rects).size]).toStrictEqual([pdfReference(2, 0), false, 5]);
  });

  it('copies a page of the target itself, reading its edits before it is saved', () => {
    const document = load('/Resources<</Font<</F1 5 0 R>>>>/Contents 4 0 R', [
      { number: 4, body: CONTENT },
      { number: 5, body: FONT },
    ]);
    document.set(pdfReference(5, 0), {
      kind: 'dictionary',
      entries: new PdfDictionaryEntries([[pdfName('Added').bytes, document.object({ kind: 'integer', value: 7 })]]),
    });
    const page = copyPage(document, document, 0);
    expect([copiesOf(document), page.copied.objects, document.get(pdfReference(5, 0)).kind]).toStrictEqual([
      ['<</Added 1 0 R>>', '7', '<<>> stream BT /F1 9 Tf ET'],
      3,
      'dictionary',
    ]);
  });

  it('copies a reference to a free object or to another generation as null, without counting it as severed', () => {
    const source = load('/Resources<</Properties<</List[5 1 R 6 0 R 9 0 R 7 0 R]>>>>', [
      { number: 5, body: FONT },
      { number: 6, body: FONT },
      { number: 7, body: '<</Next 8 0 R>>' },
      { number: 8, body: FONT },
    ]);
    source.delete(pdfReference(6, 0));
    const target = createDocument();
    const page = copyPage(target, source, 0);
    expect([copiesOf(target), page.resources === undefined ? '' : syntax(page.resources), page.leftBehind.severedReferences]).toStrictEqual([
      ['<</Next 1 0 R>>', FONT],
      '<</Properties<</List[null null null 0 0 R]>>>>',
      0,
    ]);
  });

  it('refuses a stream generated on save and a stream whose data is in an external file, and lets a parse error through', () => {
    const rgb = deflateZlib(new Uint8Array(4 * 4 * 3).fill(0x80));
    const converted = load('/Resources<</XObject<</Im 5 0 R>>>>/Contents 4 0 R', [
      { number: 4, body: streamBody('', '/Im Do') },
      {
        number: 5,
        body: streamBody('/Type/XObject/Subtype/Image/Width 4/Height 4/BitsPerComponent 8/ColorSpace/DeviceRGB/Filter/FlateDecode', latin1Text(rgb)),
      },
    ]);
    convertToCmyk(converted, { sourceRgbProfile: srgbBytes, outputProfile: fograBytes, outputIntent: { outputConditionIdentifier: 'FOGRA28' } });
    const external = load('/Contents 4 0 R', [{ number: 4, body: streamBody('/F(data.bin)', '') }]);
    const unparsable = load('/Resources<</Font<</F1 5 0 R>>>>', [{ number: 5, body: '<</A [1 2>>' }]);
    expect(
      [() => copyPage(createDocument(), converted, 0), () => copyPage(createDocument(), external, 0), () => copyPage(createDocument(), unparsable, 0)].map(
        run => {
          try {
            run();
            return 'copied';
          } catch (error: unknown) {
            return error instanceof UnsupportedFeatureError
              ? `${error.name} ${String(error.reason)}`
              : error instanceof ParseError
                ? error.name
                : String(error);
          }
        },
      ),
    ).toStrictEqual(['UnsupportedFeatureError produced-stream', 'UnsupportedFeatureError external-stream', 'ParseError']);
  });
});

// The length of the data the store holds for a stream: 0 unless something read the stream with its data, which load caches.
const dataRead = (source: LoadedDocument, objectNumber: number): number | undefined => {
  const stored = inOperation(() => editedOf(source).store.loadWithoutData(objectNumber));
  return stored?.value.kind === 'stream' ? stored.value.data.byteLength : undefined;
};

describe('stream data', () => {
  it('reads the content streams of a page and every stream it reaches without their data, so that no data is copied before it is viewed', () => {
    const direct = load('/Contents 4 0 R/Resources<</XObject<</X 5 0 R>>>>', [
      { number: 4, body: CONTENT },
      { number: 5, body: streamBody('/Subtype/Form/BBox[0 0 1 1]', 'q Q') },
    ]);
    const indirect = load('/Contents 6 0 R', [
      { number: 4, body: CONTENT },
      { number: 6, body: '[4 0 R]' },
    ]);
    copyPage(createDocument(), direct, 0);
    copyPage(createDocument(), indirect, 0);
    expect([dataRead(direct, 4), dataRead(direct, 5), dataRead(indirect, 4)]).toStrictEqual([0, 0, 0]);
  });

  it('keeps unchanged stream data as views of the source segments, a stream split across them included, or copies it into one array', () => {
    // Long enough that two views take less than the data.
    const data = 'q 1 0 0 1 0 0 cm Q\n'.repeat(40);
    const pdf = buildPdf([
      {
        xref: 'classic',
        objects: [
          { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
          { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
          { number: 3, body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 100 100]/Contents 4 0 R>>' },
          { number: 4, body: streamBody('', data) },
        ],
        trailer: '/Root 1 0 R',
      },
    ]);
    const start = pdf.text.indexOf(data);
    // The data's first five bytes end one segment and the rest begins the next.
    const segments = [pdf.bytes.slice(0, start + 5), pdf.bytes.slice(start + 5)];
    const source = loadDocument(segments);
    const viewed = createDocument();
    copyPage(viewed, source, 0);
    const copied = createDocument();
    copyPage(copied, source, 0, { streamData: 'copy' });
    const views = chunksOf(viewed);
    const [single] = chunksOf(copied);
    expect([
      views.map(chunk => latin1Text(chunk)),
      views.map((chunk, index) => chunk.buffer === segments[index]?.buffer),
      chunksOf(copied).map(chunk => latin1Text(chunk)),
      segments.some(segment => segment.buffer === single?.buffer),
    ]).toStrictEqual([[data.slice(0, 5), data.slice(5)], [true, true], [data], false]);
  });

  it('copies stream data anew for a call that copies it, rather than reusing a copy that views the source, and reuses that copy afterwards', () => {
    // Long enough that a view takes less than the data.
    const source = load('/Contents 4 0 R', [{ number: 4, body: streamBody('', 'q Q\n'.repeat(100)) }]);
    const target = createDocument();
    const counts = (['view', 'copy', 'copy', 'view'] as const).map(streamData => {
      const { copied } = copyPage(target, source, 0, { streamData });
      return [copied.objects, copied.reused];
    });
    const chunks = placementHostOf(target)?.copies.map(copy =>
      copy.kind === 'stream' ? streamSpans(copy.data).map(chunk => internalsOf(source)?.objects.store.source.holds(chunk)) : [],
    );
    expect([counts, chunks]).toStrictEqual([
      [
        [1, 0],
        [1, 0],
        [0, 1],
        [0, 1],
      ],
      [[true], [false]],
    ]);
  });

  it('copies the data of an edited stream anew for a call that copies it, rather than reusing a copy that views the edit', () => {
    const source = load('/Contents 4 0 R', [{ number: 4, body: CONTENT }]);
    const data = Uint8Array.from([0x71, 0x20, 0x51]);
    source.set(pdfReference(4, 0), { kind: 'stream', dictionary: new PdfDictionaryEntries(), data });
    const edit = editedOf(source).changes.get(4);
    const editData = edit !== undefined && 'value' in edit && edit.value.kind === 'stream' ? edit.value.data : undefined;
    const target = createDocument();
    const counts = (['view', 'copy'] as const).map(streamData => {
      const { copied } = copyPage(target, source, 0, { streamData });
      return [copied.objects, copied.reused];
    });
    const chunks = placementHostOf(target)?.copies.map(copy =>
      copy.kind === 'stream' ? streamSpans(copy.data).map(chunk => chunk === editData || chunk === data) : [],
    );
    expect([counts, chunks]).toStrictEqual([
      [
        [1, 0],
        [1, 0],
      ],
      [[true], [false]],
    ]);
  });

  it('keeps the views of stream data while they take no more than the data, and joins them otherwise', () => {
    // Two views take 512 bytes: as much as 512 bytes of data, and more than 511, which are joined into one array of the copy's own.
    expect([copiedInTwoSegments(512), copiedInTwoSegments(511)]).toStrictEqual([
      [2, true, 224 + 2 * 256],
      [1, false, 224 + 511 + 256],
    ]);
  });

  it('copies an edited stream with its own data', () => {
    const source = load('/Contents 4 0 R', [{ number: 4, body: CONTENT }]);
    const replaced = Uint8Array.from([0x71, 0x20, 0x51]);
    source.set(pdfReference(4, 0), {
      kind: 'stream',
      dictionary: new PdfDictionaryEntries([[pdfName('Length').bytes, { kind: 'integer', value: 3 }]]),
      data: replaced,
    });
    const target = createDocument();
    const page = copyPage(target, source, 0, { streamData: 'copy' });
    // An edit's data copied into an array of the copy's own takes its length and the array.
    expect([copiesOf(target), page.copied.bytes]).toStrictEqual([['<<>> stream q Q'], 40 * '<</Length 3>>'.length + 128 + DICTIONARY + 3 + TYPED]);
  });
});

// The class and reason of the ResourceLimitError a copy throws, or what else it did.
const limitOf = (run: () => CopiedPage): string => {
  try {
    run();
    return 'copied';
  } catch (error: unknown) {
    return error instanceof ResourceLimitError ? `ResourceLimitError ${error.reason}` : String(error);
  }
};

// What a copy that stops at the limit charges, for a chain of `length` objects; a walk that went on before throwing would charge more for the longer chain.
const chargedAtTenObjects = (length: number): number => {
  const chain = Array.from({ length }, (_, index) => ({ number: 5 + index, body: `<</Next ${String(6 + index)} 0 R>>` }));
  const source = load('/Resources<</Properties<</P 5 0 R>>>>', chain);
  return withOperation([source], { maxProcessedBytes: Number.MAX_SAFE_INTEGER, maxImageBytes: Number.MAX_SAFE_INTEGER }, () => {
    expect(limitOf(() => copyPage(createDocument(), source, 0, { maxCopiedObjects: 10 }))).toBe('ResourceLimitError max-copied-objects');
    return currentMeter().used;
  });
};

describe('the limits of one copy', () => {
  const objects = [
    { number: 4, body: CONTENT },
    { number: 5, body: FONT },
    { number: 6, body: '<</Font<</F1 5 0 R>>>>' },
  ];

  // After the first copy, font 5 is edited; resources 6, which reaches it, is copied anew with it, which only the walk's end can tell.
  const recopy = (options: { maxCopiedObjects?: number; maxCopiedBytes?: number }): string => {
    const source = load('/Resources 6 0 R/Contents 4 0 R', objects);
    const target = createDocument();
    copyPage(target, source, 0);
    source.set(pdfReference(5, 0), { kind: 'dictionary', entries: new PdfDictionaryEntries([[pdfName('BaseFont').bytes, pdfName('Courier')]]) });
    try {
      const { copied } = copyPage(target, source, 0, options);
      return `${String(copied.objects)} ${String(copied.bytes)}`;
    } catch (error: unknown) {
      return error instanceof ResourceLimitError ? error.reason : String(error);
    }
  };

  it('copies exactly maxCopiedObjects objects and refuses one more, leaving the host as it was', () => {
    const source = load('/Resources 6 0 R/Contents 4 0 R', objects);
    const target = createDocument();
    copyPage(target, source, 0, { maxCopiedObjects: 3 });
    // A reused object costs nothing: the same page again copies nothing under the smallest limit.
    copyPage(target, source, 0, { maxCopiedObjects: 1 });
    source.set(pdfReference(5, 0), { kind: 'dictionary', entries: new PdfDictionaryEntries([[pdfName('BaseFont').bytes, pdfName('Courier')]]) });
    const copies = copiesOf(target);
    const fontHost = placementHostOf(target);
    const copied = [...(fontHost?.sources.get(editedOf(source))?.entries() ?? [])];
    expect(limitOf(() => copyPage(target, source, 0, { maxCopiedObjects: 1 }))).toBe('ResourceLimitError max-copied-objects');
    expect([copiesOf(target), [...(fontHost?.sources.get(editedOf(source))?.entries() ?? [])]]).toStrictEqual([copies, copied]);
    expect(copyPage(target, source, 0, { maxCopiedObjects: 2 }).copied.objects).toBe(2);
  });

  it('counts a typed array for each name, string, invalid token and dictionary key an object copied anew holds, edited or read from the file', () => {
    const named = '<</Key/value/Text(x)>>';
    const listed = '[/a (b) 1.2.3 4]';
    const marked = streamBody('/Kind/Mark', 'x');
    const source = load('/Resources 4 0 R', [
      { number: 4, body: '<</Properties<</A 5 0 R/B 6 0 R/C 7 0 R/D 8 0 R/E 9 0 R>>>>' },
      { number: 5, body: named },
      { number: 6, body: listed },
      { number: 7, body: '0' },
      { number: 8, body: '(alone)' },
      { number: 9, body: marked },
    ]);
    source.set(pdfReference(7, 0), {
      kind: 'array',
      items: [pdfName('n'), { kind: 'dictionary', entries: new PdfDictionaryEntries([[pdfName('K').bytes, { kind: 'integer', value: 1 }]]) }],
    });
    // The edited object's syntax, as the estimate counts it: two for the array's brackets and one separator, two and the name, four for the dictionary's brackets, and two and the key, and the integer.
    const edited = 40 * (3 + 2 + 4 + 3 + 1) + 128 + 256 * 2 + ARRAY + DICTIONARY;
    expect(copyPage(createDocument(), source, 0).copied.bytes).toBe(
      heap('<</Properties<</A 5 0 R/B 6 0 R/C 7 0 R/D 8 0 R/E 9 0 R>>>>', 6) +
        2 * DICTIONARY +
        heap(named, 4) +
        DICTIONARY +
        heap(listed, 3) +
        ARRAY +
        edited +
        heap('(alone)', 1) +
        // The one byte of data is joined into an array of the copy's own, since a view would take more.
        heap(marked, 2) +
        DICTIONARY +
        1 +
        TYPED,
    );
  });

  it('counts each dictionary and array a copy holds', () => {
    const nested = '[<<>> [] <</A[]>>]';
    const source = load('/Resources 4 0 R', [
      { number: 4, body: '<</Properties<</P 5 0 R>>>>' },
      { number: 5, body: nested },
    ]);
    // Dictionaries take 224 bytes each and arrays 32 beyond their syntax.
    expect(copyPage(createDocument(), source, 0).copied.bytes).toBe(heap('<</Properties<</P 5 0 R>>>>', 2) + 2 * 224 + heap(nested, 1) + 2 * 224 + 3 * 32);
  });

  it('copies objects of exactly maxCopiedBytes and refuses one byte less', () => {
    const { bytes } = copyPage(createDocument(), load('/Resources 6 0 R/Contents 4 0 R', objects), 0).copied;
    const at = (maxCopiedBytes: number): string => {
      try {
        return String(copyPage(createDocument(), load('/Resources 6 0 R/Contents 4 0 R', objects), 0, { maxCopiedBytes }).copied.bytes);
      } catch (error: unknown) {
        return error instanceof ResourceLimitError ? error.reason : String(error);
      }
    };
    expect([bytes, at(bytes), at(bytes - 1)]).toStrictEqual([CONTENT_BYTES + FONT_BYTES + RESOURCES_BYTES, String(bytes), 'max-copied-bytes']);
  });

  it('counts the direct Resources and Group of a page against maxCopiedBytes', () => {
    const page = `/Resources<</ProcSet[/PDF]/Note(${'x'.repeat(1000)})>>/Group<</S/Transparency/CS/DeviceCMYK>>`;
    const at = (maxCopiedBytes: number): string => {
      try {
        const { copied } = copyPage(createDocument(), load(page, []), 0, { maxCopiedBytes });
        return `${String(copied.objects)} ${String(copied.bytes)}`;
      } catch (error: unknown) {
        return error instanceof ResourceLimitError ? error.reason : String(error);
      }
    };
    const { bytes } = copyPage(createDocument(), load(page, []), 0).copied;
    expect([bytes > 40_000, at(bytes), at(bytes - 1)]).toStrictEqual([true, `0 ${String(bytes)}`, 'max-copied-bytes']);
  });

  it('counts against the limits the objects copied anew only because they reach an edited one', () => {
    const resources = RESOURCES_BYTES;
    const [, bytes = 0] = recopy({}).split(' ').map(Number);
    expect([
      recopy({ maxCopiedObjects: 2 }),
      recopy({ maxCopiedObjects: 1 }),
      recopy({ maxCopiedBytes: bytes }),
      recopy({ maxCopiedBytes: bytes - resources }),
    ]).toStrictEqual([`2 ${String(bytes)}`, 'max-copied-objects', `2 ${String(bytes)}`, 'max-copied-bytes']);
  });

  it('stops walking a long chain at the first object past the limit', () => {
    expect(chargedAtTenObjects(1000)).toBe(chargedAtTenObjects(11));
  });

  it('refuses a foreign document, a page index out of range and invalid options', () => {
    const source = load('/Contents 4 0 R', [{ number: 4, body: CONTENT }]);
    const target = createDocument();
    const calls: ReadonlyArray<() => CopiedPage> = [
      // @ts-expect-error -- a created document has no source to copy from
      () => copyPage(target, createDocument(), 0),
      // @ts-expect-error -- a plain object is no document
      () => copyPage({}, source, 0),
      () => copyPage(target, source, 1),
      () => copyPage(target, source, -1),
      () => copyPage(target, source, 0.5),
      // @ts-expect-error -- a caller without type checking can pass an object with no prototype, which cannot index the pages.
      () => copyPage(target, source, { __proto__: null }),
      // @ts-expect-error -- a caller without type checking can pass any value
      () => copyPage(target, source, 0, { streamData: 'move' }),
      () => copyPage(target, source, 0, { maxCopiedObjects: 0 }),
      () => copyPage(target, source, 0, { maxCopiedObjects: 1.5 }),
      () => copyPage(target, source, 0, { maxCopiedBytes: 0 }),
      () => copyPage(target, source, 0, { maxCopiedBytes: Number.POSITIVE_INFINITY }),
      // @ts-expect-error -- a caller without type checking can pass an object with no prototype, which String cannot convert.
      () => copyPage(target, source, 0, { maxCopiedObjects: { __proto__: null } }),
    ];
    expect(
      calls.map(call => {
        try {
          call();
          return 'copied';
        } catch (error: unknown) {
          return error instanceof InvalidArgumentError ? error.name : String(error);
        }
      }),
    ).toStrictEqual(Array.from({ length: calls.length }, () => 'InvalidArgumentError'));
    expect(copyPage(target, source, 0, { maxCopiedObjects: 1, maxCopiedBytes: CONTENT_BYTES }).contents).toStrictEqual([0]);
  });
});

describe('subset tags', () => {
  it('moves a tag a font of a loaded target holds, consistently across a Type 0 font, and keeps a tag nobody holds', () => {
    const target = load('/Resources<</Font<</F1 5 0 R>>>>', [{ number: 5, body: '<</Type/Font/Subtype/TrueType/BaseFont/ABCDEF+Held>>' }]);
    // The walk reaches the Type 0 font first, so a tag moved for it must step over the tag font 9 keeps.
    const source = load('/Resources<</Font<</F1 9 0 R/F2 10 0 R/F3 6 0 R>>>>', [
      ...type0('ABCDEF', 6),
      { number: 9, body: '<</Type/Font/Subtype/TrueType/BaseFont/ABCDEG+Kept>>' },
      { number: 10, body: '<</Type/Font/Subtype/TrueType/BaseFont/QWERTY+Mono/FontDescriptor 11 0 R>>' },
      { number: 11, body: '<</Type/FontDescriptor/FontName/QWERTY+Mono/Flags 4>>' },
    ]);
    copyPage(target, source, 0);
    expect([tagsOf(target), [...(fontHostOf(target)?.existingTags ?? [])].toSorted(), placementHostOf(target)?.fontsListed]).toStrictEqual([
      ['ABCDEH+Sans', 'ABCDEH+Sans', 'ABCDEH+Sans', 'QWERTY+Mono', 'QWERTY+Mono', 'ABCDEG+Kept'],
      ['ABCDEF', 'ABCDEG', 'ABCDEH', 'QWERTY'],
      true,
    ]);
  });

  it('gives a re-copied font the tag its reused descendants carry', () => {
    const target = load('/Resources<</Font<</F1 5 0 R>>>>', [{ number: 5, body: '<</Type/Font/Subtype/TrueType/BaseFont/ABCDEF+Held>>' }]);
    const source = load('/Resources<</Font<</F1 6 0 R>>>>', type0('ABCDEF', 6));
    copyPage(target, source, 0);
    source.set(pdfReference(6, 0), {
      kind: 'dictionary',
      entries: new PdfDictionaryEntries([
        [pdfName('Type').bytes, pdfName('Font')],
        [pdfName('BaseFont').bytes, pdfName('ABCDEF+Sans')],
        [pdfName('DescendantFonts').bytes, { kind: 'array', items: [pdfReference(7, 0)] }],
      ]),
    });
    const again = copyPage(target, source, 0);
    expect([again.copied.objects, tagsOf(target)]).toStrictEqual([1, ['ABCDEG+Sans', 'ABCDEG+Sans', 'ABCDEG+Sans', 'ABCDEG+Sans']]);
  });

  it('moves the tags of fonts and descriptors without Type and of a BaseFont held in a name object', () => {
    const copied = (['font', 'descriptor', 'name'] as const).map(spelling => {
      const target = load('/Resources<</Font<</F0 5 0 R>>>>', [{ number: 5, body: '<</Type/Font/Subtype/TrueType/BaseFont/CCCCCC+Held>>' }]);
      copyPage(target, load('/Resources<</Font<</F1 10 0 R>>>>', font(spelling)), 0);
      return tagsOf(target);
    });
    expect(copied).toStrictEqual([
      ['CCCCCD+Sans', 'CCCCCD+Sans'],
      ['CCCCCD+Sans', 'CCCCCD+Sans'],
      ['CCCCCD+Sans', 'CCCCCD+Sans'],
    ]);
  });

  it('moves the tag of a font and its descriptor together whether each is an object of its own or a direct value', () => {
    expect([
      // A direct font with a descriptor of its own.
      copiedWithHeldTag('/Resources<</Font<</F1<</Type/Font/Subtype/TrueType/BaseFont/ABCDEF+Sans/FontDescriptor 6 0 R>>>>>>', [
        { number: 6, body: DESCRIPTOR },
      ]),
      // A font of its own with a direct descriptor.
      copiedWithHeldTag('/Resources<</Font<</F1 4 0 R>>>>', [
        { number: 4, body: `<</Type/Font/Subtype/TrueType/BaseFont/ABCDEF+Sans/FontDescriptor${DESCRIPTOR}>>` },
      ]),
      // A Type 0 font with a direct CIDFont whose descriptor is an object of its own.
      copiedWithHeldTag('/Resources<</Font<</F1 4 0 R>>>>', [
        {
          number: 4,
          body: '<</Type/Font/Subtype/Type0/BaseFont/ABCDEF+Sans/Encoding/Identity-H/DescendantFonts[<</Type/Font/Subtype/CIDFontType2/BaseFont/ABCDEF+Sans/FontDescriptor 6 0 R>>]>>',
        },
        { number: 6, body: DESCRIPTOR },
      ]),
    ]).toStrictEqual([
      ['<</Font<</F1<</Type/Font/Subtype/TrueType/BaseFont/ABCDEG+Sans/FontDescriptor 0 0 R>>>>>>', '<</Type/FontDescriptor/FontName/ABCDEG+Sans/Flags 4>>'],
      ['<</Font<</F1 0 0 R>>>>', '<</Type/Font/Subtype/TrueType/BaseFont/ABCDEG+Sans/FontDescriptor<</Type/FontDescriptor/FontName/ABCDEG+Sans/Flags 4>>>>'],
      [
        '<</Font<</F1 0 0 R>>>>',
        '<</Type/Font/Subtype/Type0/BaseFont/ABCDEG+Sans/Encoding/Identity-H/DescendantFonts[<</Type/Font/Subtype/CIDFontType2/BaseFont/ABCDEG+Sans/FontDescriptor 1 0 R>>]>>',
        '<</Type/FontDescriptor/FontName/ABCDEG+Sans/Flags 4>>',
      ],
    ]);
  });

  it('gives a direct font and descriptor one subset tag across both copies of the resources', () => {
    const fontMap = `<</Font<</F1<</Type/Font/Subtype/TrueType/BaseFont/ABCDEF+Sans/FontDescriptor${DESCRIPTOR}>>>>>>`;
    const retaggedMap = fontMap.replaceAll('ABCDEF+', 'ABCDEG+');
    expect(copiedWithHeldTag('/Resources 5 0 R/Group<</S/Transparency/CS 5 0 R>>', [{ number: 5, body: fontMap }])).toStrictEqual([
      '0 0 R',
      retaggedMap,
      retaggedMap,
    ]);
  });

  it('gives a re-copied font the tag of its own reused descriptor, not that of another font with the same tag', () => {
    const source = loadDocument(
      buildPdf([
        {
          xref: 'classic',
          objects: [
            { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
            { number: 2, body: '<</Type/Pages/Kids[3 0 R 4 0 R 5 0 R]/Count 3/MediaBox[0 0 1 1]>>' },
            { number: 3, body: '<</Type/Page/Parent 2 0 R/Resources<</Font<</F 10 0 R>>>>>>' },
            { number: 4, body: '<</Type/Page/Parent 2 0 R/Resources<</Font<</F 20 0 R>>>>>>' },
            { number: 5, body: '<</Type/Page/Parent 2 0 R/Resources<</Font<</F1 20 0 R/F2 10 0 R>>>>>>' },
            { number: 10, body: '<</Type/Font/Subtype/TrueType/BaseFont/XXXXXX+One/FontDescriptor 11 0 R>>' },
            { number: 11, body: '<</Type/FontDescriptor/FontName/XXXXXX+One/Flags 4>>' },
            { number: 20, body: '<</Type/Font/Subtype/TrueType/BaseFont/XXXXXX+Two/FontDescriptor 21 0 R>>' },
            { number: 21, body: '<</Type/FontDescriptor/FontName/XXXXXX+Two/Flags 4>>' },
          ],
          trailer: '/Root 1 0 R',
        },
      ]).bytes,
    );
    const target = createDocument();
    copyPage(target, source, 0);
    copyPage(target, source, 1);
    // Font 20 is copied anew beside its reused descriptor 21 and font 10 with its descriptor 11, all reused.
    source.set(pdfReference(20, 0), source.get(pdfReference(20, 0)));
    copyPage(target, source, 2);
    expect(tagsOf(target)).toStrictEqual(['XXXXXX+One', 'XXXXXX+One', 'XXXXXY+Two', 'XXXXXY+Two', 'XXXXXY+Two']);
  });

  it('moves tags in steps linear in the tags taken and moved', () => {
    const count = 30;
    // Thirty fonts tagged AAAAAA, AAAAAB and on, under resources object 5.
    const fonts = (): LoadedDocument =>
      load('/Resources 5 0 R', [
        { number: 5, body: `<</Font<<${Array.from({ length: count }, (_, index) => `/F${String(index)} ${String(10 + index)} 0 R`).join('')}>>>>` },
        ...Array.from({ length: count }, (_, index) => ({ number: 10 + index, body: `<</Type/Font/Subtype/Type1/BaseFont/${tagAt(index)}+F>>` })),
      ]);
    const target = createDocument();
    copyPage(target, fonts(), 0);
    const source = fonts();
    // A first copy into another target parses the source, so that the copy measured charges the walk and the tag steps alone.
    const charged = withOperation([source], { maxProcessedBytes: Number.MAX_SAFE_INTEGER, maxImageBytes: Number.MAX_SAFE_INTEGER }, () => {
      copyPage(createDocument(), source, 0);
      const before = currentMeter().used;
      copyPage(target, source, 0);
      return currentMeter().used - before;
    });
    // The call reads the trailer's Root and Size; the walk visits the reference to 5, its Font dictionary, thirty references and three values in each font, and reaches 31 objects; the first moved tag steps over the thirty taken tags, and each later one over the tag moved before it; grouping charges each font once.
    const walk = 2 + 1 + 1 + count + 3 * count + (count + 1) + count;
    expect([charged, tagsOf(target).slice(count).toSorted()]).toStrictEqual([
      (walk + count + (count - 1)) * VALUE_WEIGHT,
      Array.from({ length: count }, (_, index) => `${tagAt(count + index)}+F`),
    ]);
  });

  it('charges grouping each font once, however many fonts share one group', () => {
    // Each further font costs its reference, its object, its four values, its name object and grouping it.
    expect([chargedForSharedGroup(40) - chargedForSharedGroup(20), chargedForSharedGroup(60) - chargedForSharedGroup(40)]).toStrictEqual([
      20 * 8 * VALUE_WEIGHT,
      20 * 8 * VALUE_WEIGHT,
    ]);
  });

  it('moves a tag a font the loaded target built holds', () => {
    const target = load('/Resources<<>>/Contents 4 0 R', [{ number: 4, body: CONTENT }]);
    copyPage(target, load('/Resources<</Font<</F1 5 0 R>>>>', [{ number: 5, body: '<</Type/Font/Subtype/TrueType/BaseFont/QWERTY+Mono>>' }]), 0);
    const handle = embedFont(target, FONT_FILE);
    target.page(0).appendContent(content => {
      content.text(writer => {
        writer.font(handle, 9);
        writer.show('A');
      });
    });
    const built = listFonts(target, { shownOn: false }).fonts.flatMap(font => (font.subset.state === 'subset' ? [font.subset.tag] : []));
    const [tag = ''] = built;
    const fresh = createDocument();
    copyPage(fresh, load('/Resources<</Font<</F1 5 0 R>>>>', [{ number: 5, body: `<</Type/Font/Subtype/TrueType/BaseFont/${tag}+Mono>>` }]), 0);
    copyPage(target, load('/Resources<</Font<</F1 5 0 R>>>>', [{ number: 5, body: `<</Type/Font/Subtype/TrueType/BaseFont/${tag}+Mono>>` }]), 0);
    expect([built.length, tagsOf(fresh), tagsOf(target).slice(1)]).toStrictEqual([1, [`${tag}+Mono`], [`${nextTag(tag)}+Mono`]]);
  });

  it('keeps the fonts a created document embeds later off the tags copied into it', () => {
    const natural = saved(createDocument());
    const target = createDocument();
    copyPage(target, load('/Resources<</Font<</F1 5 0 R>>>>', [{ number: 5, body: `<</Type/Font/Subtype/TrueType/BaseFont/${natural}+Mono>>` }]), 0);
    expect([natural.length, saved(target)]).toStrictEqual([6, nextTag(natural)]);
  });
});

// A document of `count` pages under one page tree node, each with only a MediaBox.
const pagesDocument = (count: number): LoadedDocument =>
  loadDocument(
    buildPdf([
      {
        xref: 'classic',
        objects: [
          { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
          {
            number: 2,
            body: `<</Type/Pages/Kids[${Array.from({ length: count }, (_, index) => `${String(10 + index)} 0 R`).join(' ')}]/Count ${String(count)}>>`,
          },
          ...Array.from({ length: count }, (_, index) => ({ number: 10 + index, body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 1 1]>>' })),
        ],
        trailer: '/Root 1 0 R',
      },
    ]).bytes,
  );

// What copying each of `indexes` in turn charges, each call in an operation of its own.
const chargesOf = (source: LoadedDocument, indexes: ReadonlyArray<number>): ReadonlyArray<number> => {
  const target = createDocument();
  return indexes.map(index =>
    withOperation([source], { maxProcessedBytes: Number.MAX_SAFE_INTEGER, maxImageBytes: Number.MAX_SAFE_INTEGER }, () => {
      copyPage(target, source, index);
      return currentMeter().used;
    }),
  );
};

// What copying every page of a `count`-page document in turn charges, in all.
const totalOfEveryPage = (count: number): number =>
  chargesOf(
    pagesDocument(count),
    Array.from({ length: count }, (_, index) => index),
  ).reduce((sum, charge) => sum + charge, 0);

describe('the work of a copy', () => {
  it('charges reading the page tree once per source, so that copying every page is linear in the pages', () => {
    // Each page costs the same, and the catalog and page tree overhead is counted once.
    expect(totalOfEveryPage(80)).toBe(2 * totalOfEveryPage(40) - 3 * VALUE_WEIGHT);
  });

  it('charges VALUE_WEIGHT for each page and page tree node on the first copy from a source only', () => {
    const [first = 0, second = 0] = chargesOf(pagesDocument(40), [0, 0]);
    expect(first - second).toBe((40 + 1 + 2) * VALUE_WEIGHT);
  });

  it('charges the stream data a copy copies', () => {
    expect(chargedForCopiedData(4 * 1024 * 1024 + 32) - chargedForCopiedData(32)).toBe(4 * 1024 * 1024);
  });

  it('charges VALUE_WEIGHT for each value the walk visits and each object it reaches', () => {
    // No Contents: a stream is read without its data and not cached, so a content stream is parsed again on every call.
    const source = load('/Resources<</Font<</F1 5 0 R>>>>', [{ number: 5, body: FONT }]);
    const target = createDocument();
    // The second call parses nothing, so what it charges is reading the trailer's Root and Size and the walk: the Resources dictionary, its Font dictionary, the reference to 5, the font's three values, and object 5, and grouping the font.
    const charged = withOperation([source], { maxProcessedBytes: Number.MAX_SAFE_INTEGER, maxImageBytes: Number.MAX_SAFE_INTEGER }, () => {
      copyPage(target, source, 0);
      const before = currentMeter().used;
      copyPage(target, source, 0);
      return currentMeter().used - before;
    });
    expect(charged).toBe((2 + 7 + 1) * VALUE_WEIGHT);
  });

  it('walks an edited value nested 100,000 arrays deep and an array of 200,000 references without exhausting the stack', () => {
    const source = load('/Resources<</Properties<</Deep 5 0 R/Wide 6 0 R>>>>', [
      { number: 5, body: 'null' },
      { number: 6, body: 'null' },
      { number: 7, body: FONT },
    ]);
    // Set through the edits map, since set copies its value recursively; the copier's own walk is what this checks.
    let deep: PdfDirectObject = { kind: 'integer', value: 1 };
    for (let level = 0; level < 100_000; level++) {
      deep = { kind: 'array', items: [deep] };
    }
    const edited = editedOf(source);
    edited.changes.set(5, { generation: 0, value: deep });
    edited.changes.set(6, { generation: 0, value: { kind: 'array', items: Array.from({ length: 200_000 }, () => pdfReference(7, 0)) } });
    const target = createDocument();
    // A first copy into another target parses what the walk reads, so that the copy measured charges the walk alone.
    const charged = withOperation([source], { maxProcessedBytes: Number.MAX_SAFE_INTEGER, maxImageBytes: Number.MAX_SAFE_INTEGER }, () => {
      copyPage(createDocument(), source, 0);
      const before = currentMeter().used;
      copyPage(target, source, 0);
      return currentMeter().used - before;
    });
    const copies = placementHostOf(target)?.copies ?? [];
    let depth = 0;
    const [, , first] = copies;
    for (let value = first?.kind === 'value' ? first.value : undefined; value?.kind === 'array'; value = value.items[0]) {
      depth++;
    }
    const [wide] = copies;
    const items = wide?.kind === 'value' && wide.value.kind === 'array' ? wide.value.items : [];
    // The call reads the trailer's Root and Size. The walk reaches 6, then 7 through it, then 5. Values visited: the Resources and Properties dictionaries, the references to 5 and 6, the 100,000 values nested in 5, the 200,000 references in 6 and the font's three values; objects reached: 5, 6 and 7, each with its own value; grouping font 7.
    expect([copies.length, depth, items.length, items.every(item => item.kind === 'reference' && item.objectNumber === 1), charged]).toStrictEqual([
      3,
      100_000,
      200_000,
      true,
      (2 + 2 + 2 + 100_000 + 200_000 + 3 + 3 + 1) * VALUE_WEIGHT,
    ]);
  });
});

describe('properties', () => {
  const FIRST = 5;

  interface Graph {
    readonly roots: ReadonlyArray<number>;
    readonly objects: ReadonlyArray<{
      // What the object is: a dictionary, a form XObject, whose Metadata is left out, or an annotation, which is document structure.
      readonly kind: 'dictionary' | 'form' | 'annotation';
      readonly links: ReadonlyArray<number>;
      readonly metadata: number | undefined;
    }>;
  }

  interface Reach {
    readonly numbers: ReadonlyArray<number>;
    readonly severed: number;
  }

  const graphs = fc.integer({ min: 1, max: 10 }).chain(count =>
    fc.record({
      roots: fc.array(fc.integer({ min: 0, max: count - 1 }), { minLength: 1, maxLength: 4 }),
      objects: fc.array(
        fc.record({
          kind: fc.constantFrom('dictionary', 'form', 'annotation'),
          links: fc.array(fc.integer({ min: 0, max: count - 1 }), { maxLength: 4 }),
          metadata: fc.option(fc.integer({ min: 0, max: count - 1 }), { nil: undefined }),
        }),
        { minLength: count, maxLength: count },
      ),
    }),
  );

  const body = (object: Graph['objects'][number]): string => {
    const entries = `${object.links.map((target, index) => `/L${String(index)} ${String(FIRST + target)} 0 R`).join('')}${object.metadata === undefined ? '' : `/Metadata ${String(FIRST + object.metadata)} 0 R`}`;
    if (object.kind === 'form') {
      return streamBody(`/Subtype/Form/BBox[0 0 1 1]${entries}`, '');
    }
    return object.kind === 'annotation' ? `<</Type/Annot${entries}>>` : `<<${entries}>>`;
  };

  // Breadth-first over the generated graph: annotations are not entered, a form's Metadata is not followed, and every reference to an annotation from a reached object is severed.
  const reachable = (graph: Graph): Reach => {
    const reached = new Set<number>();
    let severed = 0;
    const queue: Array<number> = [];
    const visit = (target: number): void => {
      if (graph.objects[target]?.kind === 'annotation') {
        severed++;
      } else if (!reached.has(target)) {
        reached.add(target);
        queue.push(target);
      }
    };
    for (const root of graph.roots) {
      visit(root);
    }
    for (let index = 0; index < queue.length; index++) {
      const object = graph.objects[queue[index] ?? 0];
      for (const target of [...(object?.links ?? []), ...(object?.kind !== 'form' && object?.metadata !== undefined ? [object.metadata] : [])]) {
        visit(target);
      }
    }
    return { numbers: [...reached].map(index => FIRST + index).toSorted((left, right) => left - right), severed };
  };

  it('copies exactly what an independent search reaches, and nothing more when copied again', async () => {
    await fc.assert(
      fc.property(graphs, graph => {
        const page = `/Resources<</Properties<<${graph.roots.map((root, index) => `/R${String(index)} ${String(FIRST + root)} 0 R`).join('')}>>>>`;
        const source = load(
          page,
          graph.objects.map((object, index) => ({ number: FIRST + index, body: body(object) })),
        );
        const target = createDocument();
        const first = copyPage(target, source, 0);
        const again = copyPage(target, source, 0);
        const { numbers, severed } = reachable(graph);
        // The direct Resources is all a second call copies.
        const resources = copyPage(createDocument(), load(page, []), 0).copied.bytes;
        expect([copiedNumbers(target, source), first.copied.objects, first.leftBehind.severedReferences, again.copied]).toStrictEqual([
          numbers,
          numbers.length,
          severed,
          { objects: 0, bytes: resources, reused: numbers.length },
        ]);
      }),
    );
  });
});
