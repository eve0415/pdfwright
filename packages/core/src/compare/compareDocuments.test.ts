import type { LoadedDocument } from '../document/loadDocument.ts';
import type { TestObject } from '../testing/pdfBuilder.ts';
import type { DifferenceArea, PdfDifference } from './pdfDifference.ts';

import * as fc from 'fast-check';
import { describe, expect, it, onTestFinished, vi } from 'vitest';

import fograBytes from '../../../../tests/fixtures/icc/fogra28l.icc?icc-bytes';
import srgbBytes from '../../../../tests/fixtures/icc/sRGB.icm?icc-bytes';
import { convertToCmyk } from '../colorConvert/convertToCmyk.ts';
import { cmyk } from '../document/color.ts';
import { loadDocument } from '../document/loadDocument.ts';
import { ObjectStore } from '../document/objectStore.ts';
import { rect } from '../document/rect.ts';
import { InvalidArgumentError } from '../error/invalidArgumentError.ts';
import { pt } from '../length/length.ts';
import { pdfReference } from '../object/pdfObject.ts';
import { buildPdf, latin1Bytes, streamBody } from '../testing/pdfBuilder.ts';
import { streamResolutionChain } from '../testing/streamResolutionChain.ts';
import { textPdfBytes } from '../testing/textPdf.ts';

import { compareDocuments } from './compareDocuments.ts';

const catalog = { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' };

const pdf = (objects: ReadonlyArray<TestObject>): Uint8Array => buildPdf([{ xref: 'classic', objects: [catalog, ...objects], trailer: '/Root 1 0 R' }]).bytes;

const twoPages = pdf([
  { number: 2, body: '<</Type/Pages/Kids[3 0 R 4 0 R]/Count 2/MediaBox[0 0 600 800]/Resources<<>>>>' },
  { number: 3, body: '<</Type/Page/Parent 2 0 R>>' },
  { number: 4, body: '<</Type/Page/Parent 2 0 R/Rotate 90>>' },
]);

describe('document comparison: pages and boxes', () => {
  it('finds no difference between a document and its saves', () => {
    const source = loadDocument(twoPages);
    const incremental = loadDocument(twoPages);
    incremental.page(0).setBox('MediaBox', rect(pt(0), pt(0), pt(600), pt(800)));
    const saved = loadDocument(incremental.save({ mode: 'incremental' }).chunks);
    const full = loadDocument(loadDocument(twoPages).save({ mode: 'full' }).chunks);
    expect([compareDocuments(source, saved), compareDocuments(source, full)]).toStrictEqual([
      { equal: true, differences: [] },
      { equal: true, differences: [] },
    ]);
  });

  it('reports a changed box, Rotate and page count', () => {
    const edited = loadDocument(twoPages);
    edited.page(1).setBox('TrimBox', rect(pt(10), pt(10), pt(500), pt(700)));
    const onePage = loadDocument(
      pdf([
        { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1/MediaBox[0 0 600 800]/Resources<<>>>>' },
        { number: 3, body: '<</Type/Page/Parent 2 0 R/Rotate 180>>' },
      ]),
    );
    expect(compareDocuments(loadDocument(twoPages), edited).differences).toStrictEqual([
      { kind: 'page-box', page: 1, box: 'TrimBox', a: { value: [0, 0, 600, 800], explicit: false }, b: { value: [10, 10, 500, 700], explicit: true } },
    ]);
    expect(compareDocuments(loadDocument(twoPages), onePage, { include: ['pages', 'boxes'] }).differences).toStrictEqual([
      { kind: 'page-count', a: 2, b: 1 },
      { kind: 'page-setting', page: 0, entry: 'Rotate', a: 0, b: 180 },
    ]);
  });

  // Comparing a converted image reads it again, which charges the 192 bytes of samples its dictionary declares to the image budget, once for each document.
  it.each(['a', 'b'] as const)('reads the images of both documents within the smaller maxImageBytes of the two, set on %s', side => {
    const samples = streamBody('/Subtype/Image/Width 8/Height 8/BitsPerComponent 8/ColorSpace/DeviceRGB', 'x'.repeat(192));
    const bytes = pdf([
      { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1/MediaBox[0 0 10 10]>>' },
      { number: 3, body: '<</Type/Page/Parent 2 0 R/Resources<</XObject<</I1 4 0 R>>>>>>' },
      { number: 4, body: samples },
    ]);
    const converted = (maxImageBytes: number): LoadedDocument => {
      const document = loadDocument(bytes, { maxImageBytes });
      convertToCmyk(document, { sourceRgbProfile: srgbBytes, outputProfile: fograBytes, outputIntent: { outputConditionIdentifier: 'FOGRA28' } });
      return document;
    };
    const compare = (limit: number): boolean => {
      const [ample, limited] = [converted(1000), converted(limit)];
      return side === 'a' ? compareDocuments(limited, ample).equal : compareDocuments(ample, limited).equal;
    };
    expect(compare(384)).toBe(true);
    expect(() => compare(383)).toThrow(expect.objectContaining({ reason: 'max-image-bytes' }));
  });

  it('refuses values that are not loaded documents', () => {
    const source = loadDocument(twoPages);
    expect(() => compareDocuments(source, { ...source })).toThrow(InvalidArgumentError);
  });
});

const unreadable = (entry: string): Uint8Array =>
  pdf([
    { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1/MediaBox[0 0 100 100]>>' },
    { number: 3, body: `<</Type/Page/Parent 2 0 R${entry}>>` },
    { number: 8, body: '<</Type/Font/Subtype [1 2>>' },
  ]);

// The resource differences of two documents, with the place and document of each undecodable one.
const resourceDifferences = (a: LoadedDocument, b: LoadedDocument): Array<unknown> =>
  compareDocuments(a, b, { include: ['resources'] }).differences.map(difference =>
    difference.kind === 'undecodable' ? [difference.kind, difference.where, difference.document] : [difference.kind],
  );

const comparisonPage = (entry: string, objects: ReadonlyArray<TestObject>): LoadedDocument =>
  loadDocument(
    pdf([
      { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1/MediaBox[0 0 100 100]>>' },
      { number: 3, body: `<</Type/Page/Parent 2 0 R${entry}>>` },
      ...objects,
    ]),
    { parsedObjectCacheBytes: 0 },
  );

describe('document comparison: objects that cannot be parsed', () => {
  it('reports matching page contents with over-deep DecodeParms as undecodable on both sides', () => {
    const content = { number: 8, body: streamBody('/DecodeParms 10 0 R', '0 0 1 rg') };
    const page = (depth: number) => comparisonPage('/Contents 8 0 R', [content, ...streamResolutionChain(10, depth)]);
    expect(compareDocuments(page(32), page(32))).toStrictEqual({ equal: true, differences: [] });
    const reason: unknown = expect.stringContaining('nests more than 32 object parses and object-stream decodes');
    expect(compareDocuments(page(33), page(33))).toStrictEqual({
      equal: false,
      differences: [
        { kind: 'undecodable', where: ['page', 0, 'Contents'], document: 'a', reason },
        { kind: 'undecodable', where: ['page', 0, 'Contents'], document: 'b', reason },
      ],
    });
  });

  it.each([
    ['/PieceInfo 10 0 R', [['page', 0, 'PieceInfo']]],
    ['/Contents[10 0 R]', [['page', 0, 'Contents']]],
    ['/MediaBox 10 0 R', [['page', 0]]],
    [
      '/Annots[10 0 R]',
      [
        ['page', 0, 'Annots', 0],
        ['page', 0, 'Annots'],
      ],
    ],
    [
      '/Resources<</XObject<</X1 10 0 R>>>>',
      [
        ['page', 0, 'Resources', 'XObject', 'X1'],
        ['page', 0, 'Resources'],
        ['page', 0, 'Resources', 'XObject', 'X1'],
      ],
    ],
  ] as const)('reports a stream beyond the resolution limit in %s', (entry, places) => {
    const compare = (left: ReadonlyArray<TestObject>, right: ReadonlyArray<TestObject>) =>
      compareDocuments(comparisonPage(entry, left), comparisonPage(entry, right));
    // With a MediaBox the stream must also be a readable array, so compare its result with that of a shallow stream.
    const shallow = [{ number: 10, body: streamBody('', '') }];
    const at = streamResolutionChain(10, 32);
    expect(compare(at, at)).toStrictEqual(compare(shallow, shallow));
    const reason: unknown = expect.stringContaining('nests more than 32 object parses and object-stream decodes');
    const wrongBox: unknown = expect.stringContaining('is not an array');
    expect(compare(streamResolutionChain(10, 33), shallow)).toStrictEqual({
      equal: false,
      differences: places.flatMap(where => [
        { kind: 'undecodable', where, document: 'a', reason },
        ...(entry === '/MediaBox 10 0 R' ? [{ kind: 'undecodable', where, document: 'b', reason: wrongBox }] : []),
      ]),
    });
  });

  it.each([
    ['/PieceInfo 8 0 R', [['page', 0, 'PieceInfo']]],
    ['/Contents[8 0 R]', [['page', 0, 'Contents']]],
    ['/MediaBox 8 0 R', [['page', 0]]],
    ['/Resources 8 0 R', [['page', 0, 'Resources']]],
    [
      '/Annots[8 0 R]',
      [
        ['page', 0, 'Annots', 0],
        ['page', 0, 'Annots'],
      ],
    ],
    [
      '/Resources<</XObject<</X1 8 0 R>>>>',
      [
        ['page', 0, 'Resources', 'XObject', 'X1'],
        ['page', 0, 'Resources'],
        ['page', 0, 'Resources', 'XObject', 'X1'],
      ],
    ],
  ])('reports %s in each document instead of throwing', (entry, places) => {
    const bytes = unreadable(entry);
    const { differences } = compareDocuments(loadDocument(bytes), loadDocument(Uint8Array.from(bytes)));
    const expected = places.flatMap(where => [
      { kind: 'undecodable', where, document: 'a' },
      { kind: 'undecodable', where, document: 'b' },
    ]);
    expect(differences).toMatchObject(expected);
  });

  // The page resources are read only for the areas that use them: resources, the fonts they reach, and the forms whose PieceInfo and LastModified are compared.
  it.each([
    ['pages', false],
    ['boxes', false],
    ['content', false],
    ['pageAttributes', false],
    ['documentAttributes', false],
    ['resources', true],
    ['fonts', true],
    ['pieceInfo', true],
    ['lastModified', true],
  ] as const)('reads page Resources that cannot be parsed when comparing %s only if that area uses them', (area, reads) => {
    const bytes = unreadable('/Resources 8 0 R');
    const { differences } = compareDocuments(loadDocument(bytes), loadDocument(Uint8Array.from(bytes)), { include: [area] });
    expect(differences.map(difference => (difference.kind === 'undecodable' ? [difference.where, difference.document] : difference.kind))).toStrictEqual(
      reads
        ? [
            [['page', 0, 'Resources'], 'a'],
            [['page', 0, 'Resources'], 'b'],
          ]
        : [],
    );
  });

  // Alternate pages name object 150 and object 151 as their own Resources, neither of which can be parsed.
  it.each([
    [4, undefined, 4],
    [6, undefined, 6],
    [4, ['pageAttributes'], 0],
    [6, ['pageAttributes'], 0],
  ] as const)('parses each Resources that cannot be parsed once per document when %i pages name it, including %o', (pages, include, reported) => {
    const bytes = textPdfBytes({
      pages: Array.from({ length: pages }, (_, index) => ({ entries: `/Resources ${index % 2 === 0 ? '150' : '151'} 0 R` })),
      objects: [
        { number: 150, body: '<</A [ 1 2' },
        { number: 151, body: '<</B [ 3 4' },
      ],
    });
    const [a, b] = [loadDocument(bytes), loadDocument(Uint8Array.from(bytes))];
    const parse = vi.spyOn(ObjectStore.prototype, 'parse');
    onTestFinished(() => {
      parse.mockRestore();
    });
    const { differences } = compareDocuments(a, b, include === undefined ? {} : { include });
    const resourcesUndecodable = (side: 'a' | 'b'): number =>
      differences.filter(difference => difference.kind === 'undecodable' && difference.document === side && difference.where.at(-1) === 'Resources').length;
    // One parse of each object in each document, made by the store that document holds.
    const parses = [150, 151].map(number => parse.mock.calls.flatMap(([objectNumber], call) => (objectNumber === number ? [parse.mock.contexts[call]] : [])));
    expect([resourcesUndecodable('a'), resourcesUndecodable('b'), parses.map(stores => [stores.length, new Set(stores).size])]).toStrictEqual([
      reported,
      reported,
      [
        [2, 2],
        [2, 2],
      ],
    ]);
  });

  // A page without Resources differs from one with them, but Resources that cannot be parsed say nothing about what they hold.
  it('compares no resources with page Resources that only one document cannot parse, unlike with a page that has none', () => {
    const damaged = loadDocument(unreadable('/Resources 8 0 R'));
    const missing = loadDocument(unreadable(''));
    const present = loadDocument(unreadable('/Resources<</ProcSet[/PDF]>>'));
    expect([resourceDifferences(damaged, present), resourceDifferences(present, damaged), resourceDifferences(missing, present)]).toStrictEqual([
      [['undecodable', ['page', 0, 'Resources'], 'a']],
      [['undecodable', ['page', 0, 'Resources'], 'b']],
      [['page-resources']],
    ]);
  });
});

const duplicated = (resources: string): Uint8Array =>
  pdf([
    { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1/MediaBox[0 0 100 100]>>' },
    { number: 3, body: `<</Type/Page/Parent 2 0 R/Resources${resources}>>` },
    { number: 7, body: '<</CS0/DeviceRGB/CS0/DeviceCMYK>>' },
  ]);

const emptyPages = { number: 2, body: '<</Type/Pages/Kids[]/Count 0>>' };

// A document with no pages, whose header and catalog entry write its version.
const versioned = (header: string, entry: string) =>
  loadDocument(
    buildPdf([{ xref: 'classic', objects: [{ ...catalog, body: `<</Type/Catalog/Pages 2 0 R${entry}>>` }, emptyPages], trailer: '/Root 1 0 R' }], {
      header,
    }).bytes,
  );

const holding = (pages: string, page: string, objects: ReadonlyArray<TestObject>): Uint8Array =>
  pdf([
    { number: 2, body: `<</Type/Pages/Kids[3 0 R]/Count 1/MediaBox[0 0 100 100]${pages}>>` },
    { number: 3, body: `<</Type/Page/Parent 2 0 R${page}>>` },
    { number: 6, body: '<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>' },
    ...objects,
  ]);

const tree = (rotate: string): Uint8Array =>
  pdf([
    { number: 2, body: `<</Type/Pages/Kids[3 0 R 4 0 R]/Count 2/MediaBox[0 0 100 100]${rotate}>>` },
    { number: 3, body: '<</Type/Page/Parent 2 0 R>>' },
    { number: 4, body: '<</Type/Page/Parent 2 0 R>>' },
  ]);

const streamed = (trailer: string): Uint8Array => buildPdf([{ xref: 'stream', objects: [catalog, emptyPages], trailer }]).bytes;

describe('document comparison: duplicate keys', () => {
  it.each(['<</ColorSpace<</CS0/DeviceRGB/CS0/DeviceCMYK>>>>', '<</ColorSpace 7 0 R>>'])('reports a duplicate key that an edit settled in %s', resources => {
    const bytes = duplicated(resources);
    const edited = loadDocument(bytes);
    const spot = edited.separation({ name: 'Spot', alternate: cmyk(0, 0, 0, 1) });
    edited.page(0).appendContent(builder => {
      builder.fillColor(spot, 1);
    });
    const saved = loadDocument(edited.save().chunks);
    const { differences } = compareDocuments(loadDocument(bytes), saved, { include: ['resources', 'pageAttributes'] });
    expect(differences).toContainEqual({
      kind: 'ambiguous-duplicate-key',
      where: ['page', 0, 'Resources', 'ColorSpace'],
      key: Uint8Array.of(0x43, 0x53, 0x30),
      document: 'a',
    });
  });

  it.each([
    {
      name: 'an inherited resource dictionary',
      a: holding('/Resources<</Font<</F1 6 0 R/F1 6 0 R>>>>', '', []),
      b: holding('/Resources<</Font<</F1 6 0 R>>>>', '', []),
      where: ['page', 0, 'Resources', 'Font'],
    },
    {
      name: 'a content stream dictionary',
      a: holding('', '/Contents 5 0 R', [{ number: 5, body: '<</Length 0/Length 0>>stream\n\nendstream' }]),
      b: holding('', '/Contents 5 0 R', [{ number: 5, body: '<</Length 0>>stream\n\nendstream' }]),
      where: ['page', 0, 'Contents', 0],
    },
    {
      name: 'an indirect PieceInfo',
      a: holding('', '/PieceInfo 7 0 R', [{ number: 7, body: '<</App<</Private 1/Private 1>>>>' }]),
      b: holding('', '/PieceInfo 7 0 R', [{ number: 7, body: '<</App<</Private 1>>>>' }]),
      where: ['page', 0, 'PieceInfo', 'App'],
    },
    {
      name: 'the trailer',
      a: buildPdf([{ xref: 'classic', objects: [catalog, emptyPages], trailer: '/Root 1 0 R/Root 1 0 R' }]).bytes,
      b: buildPdf([{ xref: 'classic', objects: [catalog, emptyPages], trailer: '/Root 1 0 R' }]).bytes,
      where: ['trailer'],
    },
  ])('reports a duplicate key in $name, naming the document that holds it', ({ a, b, where }) => {
    expect([compareDocuments(loadDocument(a), loadDocument(b)).differences, compareDocuments(loadDocument(b), loadDocument(a)).differences]).toMatchObject([
      [{ kind: 'ambiguous-duplicate-key', where, document: 'a' }],
      [{ kind: 'ambiguous-duplicate-key', where, document: 'b' }],
    ]);
  });

  it('reports nothing for a duplicate key both documents hold at the same place', () => {
    const both = holding('/Resources<</Font<</F1 6 0 R/F1 6 0 R>>>>', '', []);
    expect(compareDocuments(loadDocument(both), loadDocument(Uint8Array.from(both)))).toStrictEqual({ equal: true, differences: [] });
  });

  // ISO 32000-1:2008, 7.7.3.4: an inherited attribute is read from the ancestor that holds it, so that ancestor's duplicate key counts for every page under it.
  it('reports a duplicate key in an inheritable entry of an ancestor on each page that inherits it', () => {
    const rotate = latin1Bytes('Rotate');
    expect(compareDocuments(loadDocument(holding('/Rotate 90/Rotate 0', '', [])), loadDocument(holding('/Rotate 0', '', []))).differences).toStrictEqual([
      { kind: 'ambiguous-duplicate-key', where: ['page', 0], key: rotate, document: 'a' },
    ]);
    expect(compareDocuments(loadDocument(tree('/Rotate 90/Rotate 0')), loadDocument(tree('/Rotate 0'))).differences).toStrictEqual([
      { kind: 'ambiguous-duplicate-key', where: ['page', 0], key: rotate, document: 'a' },
      { kind: 'ambiguous-duplicate-key', where: ['page', 1], key: rotate, document: 'a' },
    ]);
  });

  it('reports a duplicate key in the dictionary of a cross-reference stream', () => {
    expect(compareDocuments(loadDocument(streamed('/Root 1 0 R/Root 1 0 R')), loadDocument(streamed('/Root 1 0 R'))).differences).toStrictEqual([
      { kind: 'ambiguous-duplicate-key', where: ['trailer'], key: latin1Bytes('Root'), document: 'a' },
    ]);
  });
});

const onePage = (page: string, pages = ''): Uint8Array =>
  pdf([
    { number: 2, body: `<</Type/Pages/Kids[3 0 R]/Count 1/MediaBox[0 0 600 800]/Resources<<>>${pages}>>` },
    { number: 3, body: `<</Type/Page/Parent 2 0 R${page}>>` },
    { number: 4, body: streamBody('', '0 0 m S') },
    { number: 5, body: streamBody('', '1 1 m S') },
  ]);

const userUnit = (a: number, b: number): PdfDifference => ({ kind: 'page-setting', page: 0, entry: 'UserUnit', a, b });

const font = (body: string): Uint8Array =>
  pdf([
    { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1/MediaBox[0 0 100 100]>>' },
    { number: 3, body: '<</Type/Page/Parent 2 0 R/Resources<</Font<</F1 8 0 R>>>>>>' },
    { number: 8, body },
  ]);

// A document whose one font has an encoding dictionary that leads to the objects numbered from 20.
const withEncoding = (objects: ReadonlyArray<string>): ReturnType<typeof loadDocument> =>
  loadDocument(
    pdf([
      { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1/MediaBox[0 0 100 100]>>' },
      { number: 3, body: '<</Type/Page/Parent 2 0 R/Resources<</Font<</F1 8 0 R>>>>>>' },
      { number: 8, body: '<</Type/Font/Subtype/Type1/BaseFont/Helvetica/Encoding<</Type/Encoding/X 20 0 R>>>>' },
      ...objects.map((body, index): TestObject => ({ number: 20 + index, body })),
    ]),
  );

describe('document comparison: results and areas', () => {
  it('is unequal when it reports a difference', () => {
    expect(compareDocuments(loadDocument(twoPages), loadDocument(onePage('')))).toStrictEqual({
      equal: false,
      differences: [{ kind: 'page-count', a: 2, b: 1 }],
    });
  });

  // ISO 32000-1:2008, 7.7.3.3, Table 30: CropBox defaults to the MediaBox, so a CropBox equal to it differs only in being explicit.
  it('reports a box that differs only in being explicit, whichever side sets it', () => {
    const [explicit, inherited] = [loadDocument(onePage('/CropBox[0 0 600 800]')), loadDocument(onePage(''))];
    expect([compareDocuments(explicit, inherited).differences, compareDocuments(inherited, explicit).differences]).toStrictEqual([
      [{ kind: 'page-box', page: 0, box: 'CropBox', a: { value: [0, 0, 600, 800], explicit: true }, b: { value: [0, 0, 600, 800], explicit: false } }],
      [{ kind: 'page-box', page: 0, box: 'CropBox', a: { value: [0, 0, 600, 800], explicit: false }, b: { value: [0, 0, 600, 800], explicit: true } }],
    ]);
  });

  // ISO 32000-1:2008, 7.7.3.3, Table 30: UserUnit defaults to 1.0 and, unlike Rotate, is not inheritable.
  it('compares UserUnit on the page itself and ignores one on an ancestor', () => {
    const onAncestor = loadDocument(onePage('', '/UserUnit 2'));
    expect([
      compareDocuments(loadDocument(onePage('/UserUnit 2')), loadDocument(onePage(''))).differences,
      compareDocuments(onAncestor, loadDocument(onePage(''))).differences,
      compareDocuments(onAncestor, loadDocument(onePage('/UserUnit 2'))).differences,
    ]).toStrictEqual([[userUnit(2, 1)], [], [userUnit(1, 2)]]);
  });

  it('compares only the areas it is asked to', () => {
    const [first, second] = [loadDocument(onePage('/Contents 4 0 R')), loadDocument(onePage('/Contents 5 0 R'))];
    expect([
      compareDocuments(first, second).differences,
      compareDocuments(first, second, { include: ['boxes'] }),
      compareDocuments(loadDocument(twoPages), second, { include: [] }),
    ]).toStrictEqual([
      [{ kind: 'page-content', page: 0, operationsA: 2, operationsB: 2, commonPrefix: 0, commonSuffix: 1 }],
      { equal: true, differences: [] },
      { equal: true, differences: [] },
    ]);
  });

  it('collects as many differences as maxDifferences allows and refuses one more', () => {
    const changed = loadDocument(onePage('/A 1/B 2/C 3'));
    const compare = (maxDifferences: number) => compareDocuments(loadDocument(onePage('')), changed, { maxDifferences }).differences.length;
    expect(compare(3)).toBe(3);
    expect(() => compare(2)).toThrow(expect.objectContaining({ reason: 'max-differences' }));
  });

  // Each of 256 pages leads to one array of 256 numbers, which all differ.
  it('collects 65,536 differences by default and refuses one more', () => {
    const pages = Array.from({ length: 256 }, (_, page) => 10 + page);
    const holding = (first: number, info: string) =>
      loadDocument(
        buildPdf([
          {
            xref: 'classic',
            objects: [
              catalog,
              { number: 2, body: `<</Type/Pages/Kids[${pages.map(page => `${String(page)} 0 R`).join(' ')}]/Count 256/MediaBox[0 0 100 100]>>` },
              { number: 3, body: `[${Array.from({ length: 256 }, (_, index) => String(first + index)).join(' ')}]` },
              { number: 4, body: `<</Title(${info})>>` },
              ...pages.map(number => ({ number, body: '<</Type/Page/Parent 2 0 R/Foo 3 0 R>>' })),
            ],
            trailer: '/Root 1 0 R/Info 4 0 R',
          },
        ]).bytes,
      );
    expect(compareDocuments(holding(0, 'a'), holding(1000, 'a')).differences).toHaveLength(65_536);
    expect(() => compareDocuments(holding(0, 'a'), holding(1000, 'b'))).toThrow(expect.objectContaining({ reason: 'max-differences' }));
  });

  it.each([0, 1.5, Number.NaN])('refuses a maxDifferences of %s', maxDifferences => {
    const source = loadDocument(twoPages);
    expect(() => compareDocuments(source, source, { maxDifferences })).toThrow(
      expect.objectContaining({ name: 'InvalidArgumentError', reason: 'compare-options', argument: 'options.maxDifferences' }),
    );
  });

  it.each([
    { include: 'boxes', argument: 'options.include' },
    { include: null, argument: 'options.include' },
    { include: ['boxes', 'box'], argument: 'options.include[1]' },
    { include: [undefined], argument: 'options.include[0]' },
  ])('refuses to include $include', ({ include, argument }) => {
    const source = loadDocument(twoPages);
    // @ts-expect-error -- A caller without type checking can pass any value.
    const compare = () => compareDocuments(source, source, { include });
    expect(compare).toThrow(expect.objectContaining({ name: 'InvalidArgumentError', reason: 'compare-options', argument }));
  });

  // ISO 32000-1:2008, 7.5.2 and Table 28: the catalog's Version counts when it is later than the header's.
  it('compares the version each document conforms to, wherever it is written, and the catalog entry as it is', () => {
    const compare = (b: LoadedDocument) => compareDocuments(versioned('%PDF-1.3', ''), b).differences;
    const [absent, name] = [
      { kind: 'absent', text: '' },
      { kind: 'name', text: '/1.7' },
    ];
    const raised = { kind: 'document-attribute', path: ['Version'], a: { kind: 'version', text: '1.3' }, b: { kind: 'version', text: '1.7' } };
    const entry = { kind: 'document-attribute', path: ['Root', 'Version'], a: absent, b: name };
    expect([
      compare(versioned('%PDF-1.3', '')),
      compare(versioned('%PDF-1.7', '')),
      compare(versioned('%PDF-1.3', '/Version/1.7')),
      compareDocuments(versioned('%PDF-1.7', ''), versioned('%PDF-1.3', '/Version/1.7')).differences,
    ]).toStrictEqual([[], [raised], [raised, entry], [entry]]);
  });

  it('compares no page beyond the shorter page count', () => {
    const extra = pdf([
      { number: 2, body: '<</Type/Pages/Kids[3 0 R 4 0 R]/Count 2/MediaBox[0 0 600 800]/Resources<<>>>>' },
      { number: 3, body: '<</Type/Page/Parent 2 0 R>>' },
      { number: 4, body: '<</Type/Page/Parent 2 0 R/TrimBox[0 0 10 10]/Rotate 90>>' },
    ]);
    expect(compareDocuments(loadDocument(onePage('')), loadDocument(extra), { include: ['pages', 'boxes'] }).differences).toStrictEqual([
      { kind: 'page-count', a: 1, b: 2 },
    ]);
  });

  it('reports an object that only one document cannot parse in that document only', () => {
    const helvetica = { subtype: 'Type1', baseFont: 'Helvetica', encoding: '', program: '' };
    expect(
      compareDocuments(loadDocument(font('<</Type/Font/Subtype [1 2>>')), loadDocument(font('<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>'))).differences,
    ).toMatchObject([
      { kind: 'undecodable', where: ['page', 0, 'Resources', 'Font', 'F1'], document: 'a' },
      { kind: 'undecodable', where: ['page', 0, 'Resources'], document: 'a' },
      { kind: 'font-set', page: 0, added: [helvetica], removed: [] },
      { kind: 'font-set', page: 'document', added: [helvetica], removed: [] },
    ]);
  });

  it('charges the fonts of each page, also when pages share them', () => {
    const fonts = Array.from({ length: 100 }, (_, index) => 10 + index);
    // Pages that inherit 100 fonts.
    const holding = (count: number) => {
      const pages = Array.from({ length: count }, (_, page) => 200 + page);
      return loadDocument(
        pdf([
          {
            number: 2,
            body: `<</Type/Pages/Kids[${pages.map(page => `${String(page)} 0 R`).join(' ')}]/Count ${String(count)}/MediaBox[0 0 9 9]/Resources<</Font<<${fonts.map(number => `/F${String(number)} ${String(number)} 0 R`).join('')}>>>>>>`,
          },
          ...fonts.map(number => ({ number, body: `<</Type/Font/Subtype/Type1/BaseFont/Font${String(number)}>>` })),
          ...pages.map(number => ({ number, body: '<</Type/Page/Parent 2 0 R>>' })),
        ]),
        { maxProcessedBytes: 2_000_000 },
      );
    };
    const compare = (count: number) => compareDocuments(holding(count), holding(count), { include: ['fonts'] }).differences;
    expect(compare(10)).toStrictEqual([]);
    expect(() => compare(100)).toThrow(expect.objectContaining({ reason: 'max-processed-bytes' }));
  });

  // An encoding dictionary selects glyphs by its BaseEncoding and Differences (ISO 32000-1:2008, 9.6.6.1, Table 114), so another entry tells no fonts apart, while the resources that hold it still differ.
  it('compares another entry of an encoding dictionary as a resource, by what it unfolds to, and not as part of the font', () => {
    const shared = withEncoding(['[21 0 R 21 0 R]', '<</Y 20 0 R>>']);
    expect([
      compareDocuments(shared, withEncoding(['[<</Y 20 0 R>> <</Y 20 0 R>>]'])).differences,
      compareDocuments(shared, withEncoding(['[21 0 R 22 0 R]', '<</Y 20 0 R>>', '<</Y 20 0 R>>'])).differences,
      compareDocuments(shared, withEncoding(['[21 0 R 21 0 R]', '<</Y 21 0 R>>'])).differences.map(difference => difference.kind),
    ]).toStrictEqual([[], [], ['page-resources']]);
  });
});

interface PageSpec {
  readonly rotate: number;
  readonly trim: number | null;
  /** Whether the page sets a CropBox equal to the MediaBox it would inherit anyway. */
  readonly crop: boolean;
  readonly operations: ReadonlyArray<string>;
  readonly fonts: ReadonlyArray<number>;
}

interface DocumentSpec {
  readonly pages: ReadonlyArray<PageSpec>;
  /** The page an outline item points at, if the document has an outline. */
  readonly outline: number | null;
  readonly title: string | null;
}

const FONTS = ['Helvetica', 'Courier', 'Times-Roman'];

const pageSpec: fc.Arbitrary<PageSpec> = fc.record({
  rotate: fc.constantFrom(0, 90, 180, 270),
  trim: fc.option(fc.integer({ min: 10, max: 100 })),
  crop: fc.boolean(),
  operations: fc.array(fc.constantFrom('0 0 m', '10 10 l', 'S', 'q', 'Q', '1 g', '0.5 G'), { maxLength: 4 }),
  fonts: fc.subarray([0, 1, 2]),
});

const documentSpec: fc.Arbitrary<DocumentSpec> = fc.array(pageSpec, { minLength: 1, maxLength: 3 }).chain(pages =>
  fc.record({
    pages: fc.constant(pages),
    outline: fc.option(fc.integer({ min: 0, max: pages.length - 1 })),
    title: fc.option(fc.constantFrom('Plate', 'Proof')),
  }),
);

// The object numbers a document of this shape uses: catalog, page tree, fonts, Info, outline, a page and its content for each page, and the fonts' encodings.
const objectNumbers = (spec: DocumentSpec): Array<number> => [
  1,
  2,
  3,
  4,
  5,
  6,
  7,
  8,
  ...spec.pages.flatMap((_, index) => [10 + 2 * index, 11 + 2 * index]),
  30,
  31,
  32,
];

// Writes the document with each object number n written as number(n), so that one shape can be numbered in different ways, and with each page's fonts listed in reverse when `reversed` is set.
// The fonts' encodings form one reference cycle, which each font enters at a different object.
const writeSpec = (spec: DocumentSpec, number: (logical: number) => number = logical => logical, reversed = false): Uint8Array => {
  const ref = (logical: number): string => `${String(number(logical))} 0 R`;
  const fontEntries = (fonts: ReadonlyArray<number>): string =>
    (reversed ? fonts.toReversed() : fonts).map(font => `/F${String(font)} ${ref(3 + font)}`).join('');
  const objects: Array<TestObject> = [
    { number: number(1), body: `<</Type/Catalog/Pages ${ref(2)}${spec.outline === null ? '' : `/Outlines ${ref(7)}`}>>` },
    {
      number: number(2),
      body: `<</Type/Pages/Kids[${spec.pages.map((_, index) => ref(10 + 2 * index)).join(' ')}]/Count ${String(spec.pages.length)}/MediaBox[0 0 200 300]>>`,
    },
    ...FONTS.map((font, index): TestObject => ({
      number: number(3 + index),
      body: `<</Type/Font/Subtype/Type1/BaseFont/${font}/Encoding ${ref(30 + index)}>>`,
    })),
    ...FONTS.map((_, index): TestObject => ({
      number: number(30 + index),
      body: `<</Type/Encoding/Differences[32/g${String(index)}]/Next ${ref(30 + ((index + 1) % FONTS.length))}>>`,
    })),
    { number: number(6), body: `<</Title(${spec.title ?? ''})>>` },
    { number: number(7), body: `<</Count 1/First ${ref(8)}/Last ${ref(8)}>>` },
    { number: number(8), body: `<</Title(Item)/Parent ${ref(7)}/Dest[${ref(10 + 2 * (spec.outline ?? 0))}/Fit]>>` },
    ...spec.pages.flatMap((page, index): Array<TestObject> => [
      {
        number: number(10 + 2 * index),
        body: `<</Type/Page/Parent ${ref(2)}/Contents ${ref(11 + 2 * index)}/Rotate ${String(page.rotate)}${page.crop ? '/CropBox[0 0 200 300]' : ''}${page.trim === null ? '' : `/TrimBox[0 0 ${String(page.trim)} ${String(page.trim)}]`}/Resources<</Font<<${fontEntries(page.fonts)}>>>>>>`,
      },
      { number: number(11 + 2 * index), body: streamBody('', page.operations.join(' ')) },
    ]),
  ];
  return buildPdf([{ xref: 'classic', objects, trailer: `/Root ${ref(1)}${spec.title === null ? '' : `/Info ${ref(6)}`}` }]).bytes;
};

// The same difference as compareDocuments(b, a) would report it.
const swapped = (difference: PdfDifference): PdfDifference => {
  switch (difference.kind) {
    case 'page-count': {
      return { ...difference, a: difference.b, b: difference.a };
    }
    case 'page-box': {
      return { ...difference, a: difference.b, b: difference.a };
    }
    case 'page-setting': {
      return { ...difference, a: difference.b, b: difference.a };
    }
    case 'page-resources': {
      return { ...difference, a: difference.b, b: difference.a };
    }
    case 'piece-info': {
      return { ...difference, a: difference.b, b: difference.a };
    }
    case 'last-modified': {
      return { ...difference, a: difference.b, b: difference.a };
    }
    case 'page-attribute': {
      return { ...difference, a: difference.b, b: difference.a };
    }
    case 'document-attribute': {
      return { ...difference, a: difference.b, b: difference.a };
    }
    case 'page-content': {
      return { ...difference, operationsA: difference.operationsB, operationsB: difference.operationsA };
    }
    case 'font-set': {
      return { ...difference, added: difference.removed, removed: difference.added };
    }
    default: {
      return { ...difference, document: difference.document === 'a' ? 'b' : 'a' };
    }
  }
};

const sortedByText = (differences: ReadonlyArray<PdfDifference>): Array<PdfDifference> =>
  differences.toSorted((left, right) => JSON.stringify(left).localeCompare(JSON.stringify(right)));

describe('properties', () => {
  it('finds no difference between a document and its full and incremental saves', async () => {
    await fc.assert(
      fc.property(documentSpec, spec => {
        const document = loadDocument(writeSpec(spec));
        const saves = (['full', 'incremental'] as const).map(mode => compareDocuments(document, loadDocument(document.save({ mode }).chunks)));
        expect(saves).toStrictEqual([
          { equal: true, differences: [] },
          { equal: true, differences: [] },
        ]);
      }),
    );
  });

  it('finds no difference between documents that number the same objects differently and list fonts in another order', async () => {
    const renumbered = documentSpec.chain(spec => {
      const numbers = objectNumbers(spec);
      return fc.record({ spec: fc.constant(spec), order: fc.shuffledSubarray(numbers, { minLength: numbers.length, maxLength: numbers.length }) });
    });
    await fc.assert(
      fc.property(renumbered, ({ spec, order }) => {
        const numbers = objectNumbers(spec);
        const mapping = new Map(numbers.map((logical, index) => [logical, order[index] ?? logical]));
        const comparison = compareDocuments(loadDocument(writeSpec(spec)), loadDocument(writeSpec(spec, logical => mapping.get(logical) ?? logical, true)));
        expect(comparison).toStrictEqual({ equal: true, differences: [] });
      }),
    );
  });

  it('reports the same differences with the sides swapped when the documents are swapped', async () => {
    await fc.assert(
      fc.property(documentSpec, documentSpec, (specA, specB) => {
        const [a, b] = [loadDocument(writeSpec(specA)), loadDocument(writeSpec(specB))];
        const forward = compareDocuments(a, b);
        const backward = compareDocuments(b, a);
        expect([backward.equal, sortedByText(backward.differences)]).toStrictEqual([
          forward.equal,
          sortedByText(forward.differences.map(difference => swapped(difference))),
        ]);
      }),
    );
  });
});

// Two pages that share content 5, Resources 10 and what object 2 holds for both. Form 13 leads back to the Resources that name it.
const shared: ReadonlyMap<number, string> = new Map([
  [2, '<</Type/Pages/Kids[3 0 R 4 0 R]/Count 2/MediaBox[0 0 10 10]/CropBox[0 0 9 9]>>'],
  [3, '<</Type/Page/Parent 2 0 R/Contents 5 0 R/Resources 10 0 R>>'],
  [4, '<</Type/Page/Parent 2 0 R/Contents 5 0 R/Resources 10 0 R>>'],
  [5, streamBody('', '0 0 5 5 re f')],
  [10, '<</Font<</F 11 0 R>>/XObject<</X 13 0 R/Y 14 0 R>>>>'],
  [11, '<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>'],
  [13, streamBody('/Subtype/Form/BBox[0 0 1 1]/PieceInfo 15 0 R/Resources 10 0 R', '')],
  [14, streamBody('/Subtype/Form/BBox[0 0 2 2]', '')],
  [15, '<</App 16 0 R>>'],
  [16, '<</LastModified(D:20260101)/Private 1>>'],
]);

const sharedWith = (changed: number, body: string | undefined): Uint8Array =>
  pdf(Array.from(shared, ([number, unchanged]) => ({ number, body: number === changed ? (body ?? unchanged) : unchanged })));

// The page a difference is on, from the kinds the areas below report.
const pageOf = (difference: PdfDifference): string | number | undefined => {
  if ('page' in difference) {
    return difference.page;
  }
  if ('owner' in difference) {
    return 'page' in difference.owner ? difference.owner.page : undefined;
  }
  return 'where' in difference ? difference.where[1] : undefined;
};

// Two pages that share Resources 10 and font 11, which is read between the Resources and the graphics state that they hold directly or refer to.
const withState = (opacity: string, referred: boolean, font = 'Helvetica'): Uint8Array =>
  pdf([
    { number: 2, body: '<</Type/Pages/Kids[3 0 R 4 0 R]/Count 2/MediaBox[0 0 10 10]>>' },
    { number: 3, body: '<</Type/Page/Parent 2 0 R/Resources 10 0 R>>' },
    { number: 4, body: '<</Type/Page/Parent 2 0 R/Resources 10 0 R>>' },
    { number: 10, body: `<</Font<</F 11 0 R>>/ExtGState${referred ? ' 12 0 R' : `<</G<</CA ${opacity}>>>>`}>>` },
    { number: 11, body: `<</Type/Font/Subtype/Type1/BaseFont/${font}>>` },
    { number: 12, body: `<</G<</CA ${opacity}>>>>` },
  ]);

describe('edits made during a comparison', () => {
  // `trigger` is read again for the second page, or while the first page's graph of values is walked, after the object that changes.
  it.each<{
    readonly name: string;
    readonly area: DifferenceArea;
    readonly trigger: number;
    readonly changed: number;
    readonly from?: string;
    readonly to: string;
  }>([
    { name: 'a shared value', area: 'resources', trigger: 4, changed: 11, to: '<</Type/Font/Subtype/Type1/BaseFont/Courier>>' },
    { name: 'a value within one still being compared', area: 'resources', trigger: 14, changed: 11, to: '<</Type/Font/Subtype/Type1/BaseFont/Courier>>' },
    { name: 'a shared font', area: 'fonts', trigger: 4, changed: 11, to: '<</Type/Font/Subtype/Type1/BaseFont/Courier>>' },
    { name: 'the data of a shared form', area: 'pieceInfo', trigger: 4, changed: 16, to: '<</LastModified(D:20260101)/Private 2>>' },
    { name: 'the data of a form read before another', area: 'pieceInfo', trigger: 14, changed: 16, to: '<</LastModified(D:20260101)/Private 2>>' },
    { name: 'a date in the data of a shared form', area: 'lastModified', trigger: 4, changed: 16, to: '<</LastModified(D:20260102)/Private 1>>' },
    { name: 'an inherited box', area: 'boxes', trigger: 4, changed: 2, to: '<</Type/Pages/Kids[3 0 R 4 0 R]/Count 2/MediaBox[0 0 10 10]/CropBox[0 0 8 8]>>' },
    {
      name: 'an inherited entry with a repeated key',
      area: 'pageAttributes',
      trigger: 4,
      changed: 2,
      from: '<</Type/Pages/Kids[3 0 R 4 0 R]/Count 2/MediaBox[0 0 10 10]/CropBox[0 0 9 9]/CropBox[0 0 9 9]>>',
      to: '<</Type/Pages/Kids[3 0 R 4 0 R]/Count 2/MediaBox[0 0 10 10]/CropBox[0 0 9 9]>>',
    },
    { name: 'a shared content stream', area: 'content', trigger: 4, changed: 5, to: streamBody('', '0 0 6 5 re f') },
  ])('compares $name again for the second page', ({ area, trigger, changed, from, to }) => {
    const [unedited, edited] = [sharedWith(changed, from), sharedWith(changed, to)];
    const second = loadDocument(unedited);
    const value = loadDocument(edited).get(pdfReference(changed, 0));
    let armed = false;
    // The first document keeps no parsed object, so that it reads `trigger` again in the comparison, and the second is edited then.
    const first = loadDocument(unedited, {
      parsedObjectCacheBytes: 0,
      beforeRead: ({ kind, objectNumber }) => {
        if (armed && kind === 'object' && objectNumber === trigger) {
          armed = false;
          second.set(pdfReference(changed, 0), value);
        }
      },
    });
    armed = true;
    const { differences } = compareDocuments(first, second, { include: [area] });
    const fresh = compareDocuments(loadDocument(unedited), loadDocument(edited), { include: [area] }).differences;
    const onSecond = fresh.filter(difference => pageOf(difference) === 1);
    expect([armed, onSecond.length > 0]).toStrictEqual([false, true]);
    // The first page was compared before the edit; a document's font set covers both pages.
    expect(differences.filter(difference => pageOf(difference) !== 'document')).toStrictEqual(onSecond);
  });

  // `reads` is the document whose read of the font edits object `changed` of document `edits`.
  it.each<{
    readonly name: string;
    readonly area: DifferenceArea;
    readonly sources: readonly [Uint8Array, Uint8Array];
    readonly reads: 'a' | 'b';
    readonly edits: 'a' | 'b';
    readonly changed: number;
    readonly to: Uint8Array;
  }>([
    {
      name: 'a value that the first document writes within an object read before',
      area: 'resources',
      sources: [withState('1', false), withState('1', true)],
      reads: 'b',
      edits: 'a',
      changed: 10,
      to: withState('0.5', false),
    },
    {
      name: 'a value that the second document writes within an object read before',
      area: 'resources',
      sources: [withState('1', true), withState('1', false)],
      reads: 'a',
      edits: 'b',
      changed: 10,
      to: withState('0.5', false),
    },
    {
      name: 'the font being read',
      area: 'fonts',
      sources: [withState('1', true), withState('1', true)],
      reads: 'a',
      edits: 'a',
      changed: 11,
      to: withState('1', true, 'Courier'),
    },
  ])('compares $name again for the second page', ({ area, sources, reads, edits, changed, to }) => {
    const value = loadDocument(to).get(pdfReference(changed, 0));
    let armed = false;
    const load = (side: 'a' | 'b', bytes: Uint8Array): LoadedDocument =>
      loadDocument(bytes, {
        beforeRead: ({ kind, objectNumber }) => {
          if (armed && side === reads && kind === 'object' && objectNumber === 11) {
            armed = false;
            documents[edits].set(pdfReference(changed, 0), value);
          }
        },
      });
    const documents = { a: load('a', sources[0]), b: load('b', sources[1]) };
    armed = true;
    const { differences } = compareDocuments(documents.a, documents.b, { include: [area] });
    const fresh = compareDocuments(loadDocument(edits === 'a' ? to : sources[0]), loadDocument(edits === 'b' ? to : sources[1]), {
      include: [area],
    }).differences;
    const onSecond = fresh.filter(difference => pageOf(difference) === 1);
    expect([armed, onSecond.length > 0]).toStrictEqual([false, true]);
    expect(differences.filter(difference => pageOf(difference) !== 'document')).toStrictEqual(onSecond);
  });
});
