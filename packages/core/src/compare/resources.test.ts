import type { LoadedDocument } from '../document/loadDocument.ts';
import type { TestObject } from '../testing/pdfBuilder.ts';
import type { PdfDifference } from './pdfDifference.ts';

import { describe, expect, it } from 'vitest';

import { cmyk } from '../document/color.ts';
import { loadDocument } from '../document/loadDocument.ts';
import { ResourceLimitError } from '../error/resourceLimitError.ts';
import { deflateZlib } from '../flate/deflate.ts';
import { PdfDictionaryEntries, pdfName } from '../object/pdfObject.ts';
import { buildPdf, latin1Bytes, latin1Text, streamBody } from '../testing/pdfBuilder.ts';

import { compareDocuments } from './compareDocuments.ts';

const pdfBytes = (resources: string, extra: ReadonlyArray<TestObject> = []): Uint8Array =>
  buildPdf([
    {
      xref: 'classic',
      objects: [
        { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
        { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1/MediaBox[0 0 100 100]>>' },
        { number: 3, body: `<</Type/Page/Parent 2 0 R/Resources ${resources}>>` },
        ...extra,
      ],
      trailer: '/Root 1 0 R',
    },
  ]).bytes;

const load = (resources: string, extra: ReadonlyArray<TestObject> = []): LoadedDocument => loadDocument(pdfBytes(resources, extra));

const kinds = (differences: ReadonlyArray<PdfDifference>): Array<string> => differences.map(difference => difference.kind);

const helvetica = { number: 8, body: '<</Type/Font/Subtype/Type1/BaseFont/Helvetica/Encoding/WinAnsiEncoding>>' };
const courier = { number: 9, body: '<</Type/Font/Subtype/Type1/BaseFont/Courier>>' };
const form = (data: string, filter = ''): TestObject => ({ number: 10, body: streamBody(`/Type/XObject/Subtype/Form/BBox[0 0 1 1]${filter}`, data) });

// A page with one form of the given content, in a document with the given maxNesting.
const nestedForm = (data: string, maxNesting: number): LoadedDocument => loadDocument(pdfBytes('<</XObject<</X1 10 0 R>>>>', [form(data)]), { maxNesting });

const flate = (data: string): string => latin1Text(deflateZlib(latin1Bytes(data)));

const image = (data: string, filter = '/DCTDecode'): ReturnType<typeof load> =>
  load('<</XObject<</I1 10 0 R>>>>', [{ number: 10, body: streamBody(`/Subtype/Image/Filter${filter}`, data) }]);

// JPEG image data in a document that decodes at most 3 bytes.
const jpegPastLimit = (data: string): LoadedDocument =>
  loadDocument(pdfBytes('<</XObject<</I1 10 0 R>>>>', [{ number: 10, body: streamBody('/Subtype/Image/Filter/DCTDecode', data) }]), { maxDecodedBytes: 3 });

// A JBIG2 image whose DecodeParms names a globals stream with the given data.
const withGlobals = (data: string): LoadedDocument =>
  load('<</XObject<</I1 10 0 R>>>>', [
    { number: 10, body: streamBody('/Subtype/Image/Filter/JBIG2Decode/DecodeParms<</JBIG2Globals 11 0 R>>', 'aa') },
    { number: 11, body: streamBody('', data) },
  ]);

const filtered = (filter: string): ReturnType<typeof load> =>
  load('<</XObject<</X1 10 0 R>>>>', [form('302030206D>', '/Filter 6 0 R'), { number: 6, body: filter }]);

const encoded = (encoding: string, extra: ReadonlyArray<TestObject> = []): ReturnType<typeof load> =>
  load('<</Font<</F1 8 0 R>>>>', [{ number: 8, body: `<</Type/Font/Subtype/Type1/BaseFont/Custom/Encoding${encoding}>>` }, ...extra]);

// A font-set difference on the page and in the document whose one added and one removed font differ only in the named part of their identity, which must be present on both sides.
const expectReplacedFont = (differences: ReadonlyArray<PdfDifference>, part: 'encoding' | 'program'): void => {
  const [first] = differences;
  const added = first?.kind === 'font-set' ? first.added[0] : undefined;
  const removed = first?.kind === 'font-set' ? first.removed[0] : undefined;
  expect(differences).toStrictEqual([
    { kind: 'font-set', page: 0, added: [added], removed: [removed] },
    { kind: 'font-set', page: 'document', added: [added], removed: [removed] },
  ]);
  expect([added?.[part] === removed?.[part], added?.[part] === '', removed?.[part] === '', { ...added, [part]: '' }]).toStrictEqual([
    false,
    false,
    false,
    { ...removed, [part]: '' },
  ]);
};

// A Type 1 font whose descriptor embeds the given program data under `key`.
const embedded = (data: string, filter = '', key = 'FontFile'): LoadedDocument =>
  load('<</Font<</F1 6 0 R>>>>', [
    { number: 6, body: '<</Type/Font/Subtype/Type1/BaseFont/Custom/FontDescriptor 7 0 R>>' },
    { number: 7, body: `<</Type/FontDescriptor/FontName/Custom/${key} 11 0 R>>` },
    { number: 11, body: streamBody(filter, data) },
  ]);

// A Type 0 font with an embedded CMap and one TrueType descendant that embeds the given program data.
const composite = (data: string, cmap = streamBody('/Type/CMap', 'cmapdata')): LoadedDocument =>
  load('<</Font<</F1 6 0 R>>>>', [
    { number: 6, body: '<</Type/Font/Subtype/Type0/BaseFont/Custom/Encoding 12 0 R/DescendantFonts[5 0 R]>>' },
    { number: 5, body: '<</Type/Font/Subtype/CIDFontType2/BaseFont/Custom/FontDescriptor 7 0 R>>' },
    { number: 7, body: '<</Type/FontDescriptor/FontName/Custom/FontFile2 11 0 R>>' },
    { number: 11, body: streamBody('', data) },
    { number: 12, body: cmap },
  ]);

// Two fonts whose encoding dictionaries refer to each other, listed on the page in the given order, the second encoding naming the given glyph.
const cyclicEncodings = (order: string, second = 'b'): LoadedDocument =>
  load(`<</Font<<${order}>>>>`, [
    { number: 6, body: '<</Type/Font/Subtype/Type1/BaseFont/A/Encoding 20 0 R>>' },
    { number: 7, body: '<</Type/Font/Subtype/Type1/BaseFont/B/Encoding 21 0 R>>' },
    { number: 20, body: '<</Type/Encoding/Differences[32/a]/X 21 0 R>>' },
    { number: 21, body: `<</Type/Encoding/Differences[32/${second}]/X 20 0 R>>` },
  ]);

// A Type 1 font whose encoding leads to object 10 through one reference, or with `chained` through a reference to a reference.
const encodedThrough = (encoding: string, end: string, chained: boolean): LoadedDocument =>
  encoded(
    encoding.replace('REF', '9 0 R'),
    chained
      ? [
          { number: 9, body: '10 0 R' },
          { number: 10, body: end },
        ]
      : [{ number: 9, body: end }],
  );

// A page of 40 fonts that share an encoding dictionary, whose 1,000 Differences items are charged 128,000 each time they are read, so that reading them for each font would pass the limit twice over.
const sharedEncoding = (): LoadedDocument => {
  const names = Array.from({ length: 40 }, (_, index) => `/F${String(index)} ${String(20 + index)} 0 R`);
  const fonts = names.map((_, index): TestObject => ({
    number: 20 + index,
    body: `<</Type/Font/Subtype/Type1/BaseFont/F${String(index)}/Encoding 9 0 R>>`,
  }));
  return loadDocument(pdfBytes(`<</Font<<${names.join('')}>>>>`, [{ number: 9, body: `<</Differences[0${'/a'.repeat(999)}]>>` }, ...fonts]), {
    maxProcessedBytes: 2_500_000,
  });
};

// A Type 1 font whose descriptor leads to its program through a reference to a reference.
const chainedProgram = (data: string): LoadedDocument =>
  load('<</Font<</F1 6 0 R>>>>', [
    { number: 6, body: '<</Type/Font/Subtype/Type1/BaseFont/Custom/FontDescriptor 7 0 R>>' },
    { number: 7, body: '<</Type/FontDescriptor/FontName/Custom/FontFile 11 0 R>>' },
    { number: 11, body: '12 0 R' },
    { number: 12, body: streamBody('', data) },
  ]);

describe('resource and font comparison', () => {
  it('compares resources as values, whether direct or indirect and however numbered', () => {
    const direct = load('<</Font<</F1 8 0 R>>/ExtGState<</GS1<</CA 1>>>>>>', [helvetica]);
    const indirect = load('7 0 R', [
      { number: 7, body: '<</ExtGState<</GS1<</CA 1.0>>>>/Font<</F1 11 0 R>>>>' },
      { ...helvetica, number: 11 },
    ]);
    expect(compareDocuments(direct, indirect).differences).toStrictEqual([]);
  });

  it('reports an added colour space with its path from the page', () => {
    const source = load('<<>>');
    const edited = load('<<>>');
    const spot = edited.separation({ name: 'Spot', alternate: cmyk(0, 0, 0, 1) });
    edited.page(0).appendContent(builder => {
      builder.fillColor(spot, 1);
    });
    const saved = loadDocument(edited.save().chunks);
    const differences = compareDocuments(source, saved).differences.filter(difference => difference.kind === 'page-resources');
    expect(differences).toMatchObject([
      { kind: 'page-resources', page: 0, path: ['Resources', 'ColorSpace'], a: { kind: 'absent' }, b: { kind: 'dictionary' } },
    ]);
  });

  it('descends into referenced objects whose own bytes a save left in place', () => {
    const objects = [{ number: 7, body: '<</ColorSpace 9 0 R/Font<</F1 8 0 R>>>>' }, { number: 9, body: '<<>>' }, helvetica];
    const bytes = pdfBytes('7 0 R', objects);
    const edited = loadDocument(bytes);
    const spot = edited.separation({ name: 'Spot', alternate: cmyk(0, 0, 0, 1) });
    edited.page(0).appendContent(builder => {
      builder.fillColor(spot, 1);
    });
    const saved = loadDocument(edited.save().chunks);
    const { differences } = compareDocuments(loadDocument(bytes), saved, { include: ['resources'] });
    expect(differences).toMatchObject([{ kind: 'page-resources', page: 0, path: ['Resources', 'ColorSpace', 'CS1'], a: { kind: 'absent' } }]);
  });

  it('reports a change to an object that an unchanged resource dictionary references', () => {
    const objects = [{ number: 7, body: '<</Font<</F1 8 0 R>>>>' }, helvetica];
    const bytes = pdfBytes('7 0 R', objects);
    const edited = loadDocument(bytes);
    const font = { kind: 'reference', objectNumber: 8, generation: 0 } as const;
    edited.set(font, { kind: 'dictionary', entries: new PdfDictionaryEntries([[pdfName('Subtype').bytes, pdfName('TrueType')]]) });
    const { differences } = compareDocuments(loadDocument(bytes), edited, { include: ['resources'] });
    expect(differences).toContainEqual(expect.objectContaining({ kind: 'page-resources', path: ['Resources', 'Font', 'F1', 'Subtype'] }));
  });

  it('compares the filters a form names indirectly by what they resolve to', () => {
    const [hex, plain] = [filtered('/ASCIIHexDecode'), filtered('null')];
    expect(kinds(compareDocuments(hex, plain).differences)).toStrictEqual(['page-resources']);
  });

  it('reports fonts added to a page and to the document', () => {
    const one = load('<</Font<</F1 8 0 R>>>>', [helvetica]);
    const two = load('<</Font<</F1 8 0 R/F2 9 0 R>>>>', [helvetica, courier]);
    const fonts = compareDocuments(one, two, { include: ['fonts'] }).differences;
    const added = { subtype: 'Type1', baseFont: 'Courier', encoding: '', program: '' };
    expect(fonts).toStrictEqual([
      { kind: 'font-set', page: 0, added: [added], removed: [] },
      { kind: 'font-set', page: 'document', added: [added], removed: [] },
    ]);
  });

  it('identifies a font encoding by value, however ordered or numbered', () => {
    const one = encoded('<</Type/Encoding/BaseEncoding/WinAnsiEncoding/Differences[32/space/a#00b]>>');
    const two = encoded('<</Differences 12 0 R/BaseEncoding/WinAnsiEncoding/Type/Encoding>>', [{ number: 12, body: '[32/space/a#00b]' }]);
    expect(compareDocuments(one, two, { include: ['fonts'] }).differences).toStrictEqual([]);
  });

  // ISO 32000-1:2008, 9.6.6.1, Table 114.
  it.each([
    { name: 'glyph name', other: '<</BaseEncoding/WinAnsiEncoding/Differences[32/space/b]>>' },
    { name: 'character code', other: '<</BaseEncoding/WinAnsiEncoding/Differences[33/space/a]>>' },
    { name: 'BaseEncoding', other: '<</BaseEncoding/MacRomanEncoding/Differences[32/space/a]>>' },
  ])('tells apart fonts whose encoding dictionaries differ in one $name', ({ other }) => {
    const one = encoded('<</BaseEncoding/WinAnsiEncoding/Differences[32/space/a]>>');
    expect(kinds(compareDocuments(encoded(other), one, { include: ['fonts'] }).differences)).toStrictEqual(['font-set', 'font-set']);
    expectReplacedFont(compareDocuments(one, encoded(other), { include: ['fonts'] }).differences, 'encoding');
  });

  it.each([
    { name: 'an encoding dictionary', encoding: ' REF', end: '<</Differences[32/a]>>', other: '<</Differences[32/b]>>' },
    { name: 'a predefined encoding', encoding: ' REF', end: '/WinAnsiEncoding', other: '/MacRomanEncoding' },
    { name: 'a BaseEncoding', encoding: '<</BaseEncoding REF>>', end: '/WinAnsiEncoding', other: '/MacRomanEncoding' },
    { name: 'a Differences array', encoding: '<</Differences REF>>', end: '[32/a]', other: '[32/b]' },
    { name: 'an item of Differences', encoding: '<</Differences[32 REF]>>', end: '/a', other: '/b' },
  ])('identifies a font by $name at the end of a chain of references', ({ encoding, end, other }) => {
    const [chained, direct, changed] = [encodedThrough(encoding, end, true), encodedThrough(encoding, end, false), encodedThrough(encoding, other, true)];
    expect(compareDocuments(chained, direct, { include: ['fonts'] }).differences).toStrictEqual([]);
    expectReplacedFont(compareDocuments(chained, changed, { include: ['fonts'] }).differences, 'encoding');
  });

  it('reads a chain of references that returns to itself in an encoding dictionary as null', () => {
    const looped = encodedThrough('<</Differences[32 REF/a]>>', '9 0 R', true);
    expect(compareDocuments(looped, encoded('<</Differences[32 null/a]>>'), { include: ['fonts'] }).differences).toStrictEqual([]);
  });

  it('reads an encoding dictionary once however many fonts share it', () => {
    expect(compareDocuments(sharedEncoding(), sharedEncoding(), { include: ['fonts'] }).differences).toStrictEqual([]);
  });

  // ISO 32000-1:2008, 7.3.7: the order of dictionary entries carries no meaning.
  it('identifies fonts whose encodings refer to each other the same, whichever font the page lists first', () => {
    const [forward, backward] = ['/F1 6 0 R/F2 7 0 R', '/F2 7 0 R/F1 6 0 R'];
    expect([
      compareDocuments(cyclicEncodings(forward), cyclicEncodings(backward), { include: ['fonts'] }).differences,
      compareDocuments(cyclicEncodings(backward), cyclicEncodings(forward), { include: ['fonts'] }).differences,
    ]).toStrictEqual([[], []]);
    expect(kinds(compareDocuments(cyclicEncodings(forward), cyclicEncodings(backward, 'c'), { include: ['fonts'] }).differences)).toStrictEqual([
      'font-set',
      'font-set',
    ]);
  });

  it('finds fonts through graphics states, soft masks and annotation appearances', () => {
    const appearance = { number: 13, body: streamBody('/Subtype/Form/BBox[0 0 1 1]/Resources<</Font<</F1 9 0 R>>>>', '') };
    const withFonts = [
      loadDocument(pdfBytes('<</ExtGState<</GS1<</Font[9 0 R 12]>>>>>>', [courier])),
      loadDocument(pdfBytes('<</ExtGState<</GS1<</SMask<</S/Luminosity/G 13 0 R>>>>>>>>', [courier, appearance])),
      loadDocument(pdfBytes('<<>>/Annots[<</Subtype/Square/Rect[0 0 1 1]/AP<</N<</On 13 0 R>>>>>>]', [courier, appearance])),
    ];
    const empty = load('<<>>');
    const fonts = withFonts.map(document => compareDocuments(empty, document, { include: ['fonts'] }).differences);
    const added = [{ subtype: 'Type1', baseFont: 'Courier', encoding: '', program: '' }];
    const found = [
      { kind: 'font-set', page: 0, added, removed: [] },
      { kind: 'font-set', page: 'document', added, removed: [] },
    ];
    expect(fonts).toStrictEqual([found, found, found]);
  });

  it('includes pages only one document has in the document font set', () => {
    const one = load('<<>>');
    const two = loadDocument(
      buildPdf([
        {
          xref: 'classic',
          objects: [
            { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
            { number: 2, body: '<</Type/Pages/Kids[3 0 R 4 0 R]/Count 2/MediaBox[0 0 100 100]>>' },
            { number: 3, body: '<</Type/Page/Parent 2 0 R/Resources<<>>>>' },
            { number: 4, body: '<</Type/Page/Parent 2 0 R/Resources<</Font<</F1 9 0 R>>>>>>' },
            courier,
          ],
          trailer: '/Root 1 0 R',
        },
      ]).bytes,
    );
    expect(compareDocuments(one, two, { include: ['fonts'] }).differences).toMatchObject([
      { kind: 'font-set', page: 'document', added: [{ baseFont: 'Courier' }] },
    ]);
  });

  it.each(['a', 'b'] as const)('reads the content of a form in each document within the maxNesting of that document, refused by %s', side => {
    const [deep, limited] = [nestedForm('[[[[[1]]]]] Tj', 8), nestedForm('[[[[[1]]]]] TJ', 4)];
    const compare = () => (side === 'a' ? compareDocuments(limited, deep) : compareDocuments(deep, limited));
    expect(compare).toThrow(ResourceLimitError);
    expect(compare).toThrow(expect.objectContaining({ reason: 'max-nesting' }));
  });

  it('treats a form recompressed or respaced as equal', () => {
    const plain = load('<</XObject<</X1 10 0 R>>>>', [form('0 0 m 1 1 l S')]);
    const deflated = latin1Text(deflateZlib(latin1Bytes('0  0 m\n1 1 l S')));
    const compressed = load('<</XObject<</X1 10 0 R>>>>', [form(deflated, '/Filter/FlateDecode')]);
    expect(compareDocuments(plain, compressed).differences).toStrictEqual([]);
  });

  // The library does not decode JPEG data for comparison, but data encoded the same way that differs is another image file.
  it('compares image data behind an image filter as encoded', () => {
    const [plain, chained] = ['/DCTDecode', '[/FlateDecode/DCTDecode]'];
    const [first, same, longer] = [image('aa'), image('aa'), image('abc')];
    const place = { kind: 'page-resources', page: 0, path: ['Resources', 'XObject', 'I1'] };
    expect([
      compareDocuments(first, same).differences,
      compareDocuments(first, longer).differences,
      compareDocuments(first, image(flate('aa'), chained)).differences,
      compareDocuments(image(flate('abc'), chained), image('aa', plain)).differences,
    ]).toStrictEqual([
      [],
      [{ ...place, a: { kind: 'stream', text: '2 encoded bytes' }, b: { kind: 'stream', text: '3 encoded bytes' } }],
      [],
      [{ ...place, a: { kind: 'stream', text: '3 encoded bytes' }, b: { kind: 'stream', text: '2 encoded bytes' } }],
    ]);
  });

  it('compares encoded image data longer than maxDecodedBytes', () => {
    expect(kinds(compareDocuments(jpegPastLimit('aaaa'), jpegPastLimit('aaab'), { include: ['resources'] }).differences)).toStrictEqual(['page-resources']);
  });

  // ISO 32000-1:2008, 7.4.7, Table 12: JBIG2Globals is a stream that the filter reads with the image data.
  it('compares a stream among the parameters of a filter by its stored data', () => {
    expect([
      compareDocuments(withGlobals('x'), withGlobals('x')).differences,
      kinds(compareDocuments(withGlobals('x'), withGlobals('y'), { include: ['resources'] }).differences),
    ]).toStrictEqual([[], ['undecodable', 'undecodable']]);
  });

  it.each([
    { name: 'another image filter', filter: '/JPXDecode', sides: ['a', 'b'] },
    { name: 'other parameters of the image filter', filter: '/DCTDecode/DecodeParms<</ColorTransform 0>>', sides: ['a', 'b'] },
    { name: 'no image filter', filter: '/ASCIIHexDecode', sides: ['a'] },
  ])('reports image data as undecodable against data behind $name', ({ filter, sides }) => {
    expect(
      compareDocuments(image('aa'), image('aa', filter)).differences.map(each =>
        each.kind === 'undecodable' ? [each.document, each.where.join('/')] : each.kind,
      ),
    ).toStrictEqual(sides.map(side => [side, 'page/0/Resources/XObject/I1']));
  });

  it('reports a filter that cannot be decoded and stands for no image as undecodable in both documents', () => {
    expect(kinds(compareDocuments(image('aa', '/Unknown'), image('ab', '/Unknown')).differences)).toStrictEqual(['undecodable', 'undecodable']);
  });

  it('reports fonts removed from a page and from the document', () => {
    const two = load('<</Font<</F1 8 0 R/F2 9 0 R>>>>', [helvetica, courier]);
    const one = load('<</Font<</F1 8 0 R>>>>', [helvetica]);
    const removed = [{ subtype: 'Type1', baseFont: 'Courier', encoding: '', program: '' }];
    expect(compareDocuments(two, one, { include: ['fonts'] }).differences).toStrictEqual([
      { kind: 'font-set', page: 0, added: [], removed },
      { kind: 'font-set', page: 'document', added: [], removed },
    ]);
  });

  it('reports the fonts of a page only the first document has as removed from the document only', () => {
    const twoPages = loadDocument(
      buildPdf([
        {
          xref: 'classic',
          objects: [
            { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
            { number: 2, body: '<</Type/Pages/Kids[3 0 R 4 0 R]/Count 2/MediaBox[0 0 100 100]>>' },
            { number: 3, body: '<</Type/Page/Parent 2 0 R/Resources<</Font<</F1 8 0 R>>>>>>' },
            { number: 4, body: '<</Type/Page/Parent 2 0 R/Resources<</Font<</F1 9 0 R>>>>>>' },
            helvetica,
            courier,
          ],
          trailer: '/Root 1 0 R',
        },
      ]).bytes,
    );
    expect(compareDocuments(twoPages, load('<</Font<</F1 8 0 R>>>>', [helvetica]), { include: ['fonts'] }).differences).toStrictEqual([
      { kind: 'font-set', page: 'document', added: [], removed: [{ subtype: 'Type1', baseFont: 'Courier', encoding: '', program: '' }] },
    ]);
  });

  // ISO 32000-1:2008, 9.9, Table 126: FontFile, FontFile2 and FontFile3 hold the embedded program, which compares by its decoded bytes.
  it.each(['FontFile', 'FontFile2', 'FontFile3'])('identifies a font by the program embedded as %s, however the program is compressed', key => {
    const deflated = latin1Text(deflateZlib(latin1Bytes('AAAA')));
    const plain = embedded('AAAA', '', key);
    expect(compareDocuments(plain, embedded(deflated, '/Filter/FlateDecode', key), { include: ['fonts'] }).differences).toStrictEqual([]);
    expectReplacedFont(compareDocuments(plain, embedded('BBBB', '', key), { include: ['fonts'] }).differences, 'program');
  });

  it('identifies a font whose embedded program cannot be decoded by its stored bytes', () => {
    const [first, same, other] = [embedded('AAAA', '/Filter/Unknown'), embedded('AAAA', '/Filter/Unknown'), embedded('BBBB', '/Filter/Unknown')];
    expect(compareDocuments(first, same, { include: ['fonts'] }).differences).toStrictEqual([]);
    expectReplacedFont(compareDocuments(first, other, { include: ['fonts'] }).differences, 'program');
  });

  it('identifies a font by an embedded program at the end of a chain of references', () => {
    expect(compareDocuments(chainedProgram('AAAA'), embedded('AAAA'), { include: ['fonts'] }).differences).toStrictEqual([]);
    expectReplacedFont(compareDocuments(chainedProgram('AAAA'), chainedProgram('BBBB'), { include: ['fonts'] }).differences, 'program');
  });

  // ISO 32000-1:2008, 9.7.5 and 9.9: an embedded CMap compares by its decoded bytes, and a Type 0 font's program is embedded through the font descriptor of its descendant font.
  it('identifies a Type 0 font by its descendant program and its embedded CMap', () => {
    const compressedCMap = streamBody('/Type/CMap/Filter/FlateDecode', latin1Text(deflateZlib(latin1Bytes('cmapdata'))));
    expect(compareDocuments(composite('AAAA'), composite('AAAA', compressedCMap), { include: ['fonts'] }).differences).toStrictEqual([]);
    expectReplacedFont(compareDocuments(composite('AAAA'), composite('BBBB'), { include: ['fonts'] }).differences, 'program');
    expectReplacedFont(
      compareDocuments(composite('AAAA'), composite('AAAA', streamBody('/Type/CMap', 'cmapdatX')), { include: ['fonts'] }).differences,
      'encoding',
    );
  });
});
