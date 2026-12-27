import type { LoadedDocument, LoadOptions } from '../document/loadDocument.ts';
import type { TestObject } from '../testing/pdfBuilder.ts';
import type { ValueSummary } from './pdfDifference.ts';

import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { internalsOf } from '../document/documentInternals.ts';
import { loadDocument } from '../document/loadDocument.ts';
import { ResourceLimitError } from '../error/resourceLimitError.ts';
import { PdfDictionaryEntries, pdfInteger, pdfName, pdfReference } from '../object/pdfObject.ts';
import { MAX_CONTENT_OPERANDS } from '../parse/contentOperations.ts';
import { inOperation } from '../testing/inOperation.ts';
import { buildPdf, latin1Bytes, latin1Text, streamBody } from '../testing/pdfBuilder.ts';

import { compareDocuments } from './compareDocuments.ts';
import { graphContext, sameValues } from './valueGraph.ts';

const catalog = (extra: string): TestObject => ({ number: 1, body: `<</Type/Catalog/Pages 2 0 R${extra}>>` });

const pdf = (objects: ReadonlyArray<TestObject>): Uint8Array => buildPdf([{ xref: 'classic', objects, trailer: '/Root 1 0 R' }]).bytes;

const outline = (items: number, titleOf: (index: number) => string): Uint8Array => {
  const objects: Array<TestObject> = [
    catalog('/Outlines 4 0 R'),
    { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1/MediaBox[0 0 10 10]/Resources<<>>>>' },
    { number: 3, body: '<</Type/Page/Parent 2 0 R>>' },
    { number: 4, body: `<</Type/Outlines/First 10 0 R/Last ${String(9 + items)} 0 R/Count ${String(items)}>>` },
  ];
  for (let index = 0; index < items; index++) {
    const links = [index > 0 ? `/Prev ${String(9 + index)} 0 R` : '', index < items - 1 ? `/Next ${String(11 + index)} 0 R` : ''].join('');
    objects.push({ number: 10 + index, body: `<</Title(${titleOf(index)})/Parent 4 0 R/Dest[3 0 R/Fit]${links}>>` });
  }
  return pdf(objects);
};

// 10,000 outline items, the last with the given title.
const outlineEnding = (last: string): LoadedDocument => loadDocument(outline(10_000, index => (index === 9999 ? last : `item ${String(index)}`)));

// Three outline items, whose titles start with the given text.
const outlineOf = (prefix: string): LoadedDocument => loadDocument(outline(3, index => `${prefix}${String(index)}`));

const sharedResources = (font: string): Uint8Array =>
  pdf([
    catalog(''),
    { number: 2, body: '<</Type/Pages/Kids[3 0 R 4 0 R]/Count 2/MediaBox[0 0 10 10]/Resources 7 0 R>>' },
    { number: 3, body: '<</Type/Page/Parent 2 0 R>>' },
    { number: 4, body: '<</Type/Page/Parent 2 0 R>>' },
    { number: 7, body: '<</Font<</F1 8 0 R>>>>' },
    { number: 8, body: font },
  ]);

const withPage = (entries: string, objects: ReadonlyArray<TestObject> = [], options: LoadOptions = {}): LoadedDocument =>
  loadDocument(
    pdf([
      catalog(''),
      { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1/MediaBox[0 0 10 10]/Resources<<>>>>' },
      { number: 3, body: `<</Type/Page/Parent 2 0 R${entries}>>` },
      ...objects,
    ]),
    options,
  );

// A page entry of 200,000 numbers, the first and the last as given.
const wideArray = (first: number, last: number): LoadedDocument =>
  withPage(`/Foo[${String(first)}${' 1'.repeat(199_998)} ${String(last)}]`, [], { maxObjectValues: 400_000 });

const chained = (target: string): Uint8Array =>
  pdf([
    catalog(''),
    { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1/MediaBox[0 0 10 10]>>' },
    { number: 3, body: '<</Type/Page/Parent 2 0 R/Tabs 5 0 R>>' },
    { number: 5, body: '6 0 R' },
    { number: 6, body: target },
  ]);

// A page whose Foo entry is object 20, with the given body.
const withObject = (body: string): LoadedDocument => withPage('/Foo 20 0 R', [{ number: 20, body }]);

const cycle = (value: string): LoadedDocument =>
  loadDocument(
    pdf([
      catalog(''),
      { number: 2, body: '<</Type/Pages/Kids[3 0 R 4 0 R]/Count 2/MediaBox[0 0 10 10]>>' },
      { number: 3, body: '<</Type/Page/Parent 2 0 R/Foo 20 0 R>>' },
      { number: 4, body: '<</Type/Page/Parent 2 0 R/Foo 21 0 R>>' },
      { number: 20, body: '[21 0 R 22 0 R]' },
      { number: 21, body: '[20 0 R]' },
      { number: 22, body: `(${value})` },
    ]),
  );

const xObject = (subtype: string, data: string): LoadedDocument =>
  withPage('/Resources<</XObject<</X1 10 0 R>>>>', [{ number: 10, body: streamBody(`/Subtype/${subtype}/BBox[0 0 1 1]/Width 1/Height 1`, data) }]);

// A page whose resources, as given, lead to a stream with the given data, object 10.
const sharedStream = (data: string, resources: string): LoadedDocument => withPage(`/Resources<<${resources}>>`, [{ number: 10, body: streamBody('', data) }]);

// A colour space of two components, whose tint transform is object 9.
const SPACE_OF_TWO = '[/DeviceN[/A/B]/DeviceGray 9 0 R]';

interface PagesOptions {
  readonly own?: string;
  readonly entries?: ReadonlyArray<string>;
  readonly objects?: ReadonlyArray<TestObject>;
  readonly content?: string;
  readonly options?: LoadOptions;
}

// Pages with the Resources given, and `entries` besides, which lead to form 10, with `own` in its dictionary, or to it as the glyph procedure of CharProcs 11. Unless `content` is given, it draws one pixel of `data` in the space /Z right before EI.
const pagesWith = (
  resources: ReadonlyArray<string>,
  data: string,
  { own = '', entries = [], objects = [], content = `BI /W 1 /H 1 /BPC 8 /CS /Z ID ${data}EI`, options = {} }: PagesOptions = {},
): LoadedDocument =>
  loadDocument(
    pdf([
      catalog(''),
      {
        number: 2,
        body: `<</Type/Pages/Kids[${resources.map((_, index) => `${String(100 + index)} 0 R`).join(' ')}]/Count ${String(resources.length)}/MediaBox[0 0 10 10]>>`,
      },
      ...resources.map((each, index) => ({ number: 100 + index, body: `<</Type/Page/Parent 2 0 R/Resources<<${each}>>${entries[index] ?? ''}>>` })),
      { number: 9, body: streamBody('/FunctionType 4/Domain[0 1 0 1]/Range[0 1]', '{add}') },
      { number: 10, body: streamBody(`/Subtype/Form/BBox[0 0 1 1]${own}`, content) },
      { number: 11, body: '<</a 10 0 R>>' },
      ...objects,
    ]),
    options,
  );

const type3Font = (resources = ''): string => `<</Subtype/Type3/CharProcs 11 0 R${resources}>>`;

const inSpace = (space: string): string => `/ColorSpace<</Z ${space}>>`;

// The page and path of each difference between the documents `build` makes of the data of two pixels, which by default differ in a white-space byte right before EI.
const placesDiffering = (build: (data: string) => LoadedDocument, first = '\u00FD@\n', second = '\u00FD@\r'): Array<string> =>
  compareDocuments(build(first), build(second)).differences.map(each =>
    'page' in each && 'path' in each ? `${String(each.page)} ${each.path.join('/')}` : each.kind,
  );

// The summary of the first document's side of a page attribute whose serialized text has the given length.
const summary = (length: number): ValueSummary | undefined => {
  const [difference] = compareDocuments(withPage(`/Foo(${'a'.repeat(length - 2)})`), withPage('/Foo 1')).differences;
  return difference?.kind === 'page-attribute' ? difference.a : undefined;
};

const image = (): LoadedDocument =>
  withPage('/Resources<</XObject<</I1 10 0 R>>>>', [{ number: 10, body: streamBody('/Subtype/Image/Width 1/Height 1', 'abc') }]);

// The image replaced by a stream that the document produces on save, as image colour conversion replaces one.
const produced = (data: string): LoadedDocument => {
  const document = image();
  const dictionary = new PdfDictionaryEntries([
    [pdfName('Subtype').bytes, pdfName('Image')],
    [pdfName('Width').bytes, pdfInteger(1)],
    [pdfName('Height').bytes, pdfInteger(1)],
  ]);
  internalsOf(document)?.objects.setProduced(pdfReference(10, 0), dictionary, function* produce() {
    yield latin1Bytes(data);
  });
  return document;
};

// A document whose pages have the given entries, each page with its own.
const withPages = (entries: ReadonlyArray<string>, objects: ReadonlyArray<TestObject>, options: LoadOptions = {}): LoadedDocument =>
  loadDocument(
    pdf([
      catalog(''),
      {
        number: 2,
        body: `<</Type/Pages/Kids[${entries.map((_, page) => `${String(100 + page)} 0 R`).join(' ')}]/Count ${String(entries.length)}/MediaBox[0 0 10 10]/Resources<</XObject<</I1 10 0 R>>>>>>`,
      },
      ...entries.map((entry, page) => ({ number: 100 + page, body: `<</Type/Page/Parent 2 0 R${entry}>>` })),
      ...objects,
    ]),
    options,
  );

// Three pages, each with one widget of the same field, whose values are given.
const fieldOfThree = (values: ReadonlyArray<string>): LoadedDocument =>
  withPages(
    values.map((_, page) => `/Annots[${String(20 + page)} 0 R]`),
    [
      { number: 10, body: streamBody('/Subtype/Image/Width 1/Height 1', 'abc') },
      { number: 19, body: '<</T(field)/Kids[20 0 R 21 0 R 22 0 R]>>' },
      ...values.map((value, page) => ({ number: 20 + page, body: `<</Subtype/Widget/Rect[0 0 1 1]/Parent 19 0 R/V(${value})>>` })),
    ],
  );

// Five pages that inherit an image of 30,000 hexadecimal digits, the last two as given.
const sharedImage = (last: string): LoadedDocument =>
  withPages(['', '', '', '', ''], [{ number: 10, body: streamBody('/Subtype/Image/Filter/ASCIIHexDecode', `${'00'.repeat(14_999)}${last}`) }], {
    maxProcessedBytes: 200_000,
  });

// A chain of 40 objects that each lead twice to the next, the last holding a value. The levels at which the chain crosses to the next object are not those of `crossedLater`.
const crossedEarly = (value: string): LoadedDocument =>
  withPage('/Foo 20 0 R', [
    ...Array.from({ length: 40 }, (_, index) => ({ number: 20 + index, body: `[[${String(21 + index)} 0 R ${String(21 + index)} 0 R]]` })),
    { number: 60, body: `[${value}]` },
  ]);

const crossedLater = (value: string): LoadedDocument =>
  withPage('/Foo[20 0 R]', [
    ...Array.from({ length: 39 }, (_, index) => ({ number: 20 + index, body: `[[${String(21 + index)} 0 R][${String(21 + index)} 0 R]]` })),
    { number: 59, body: `[[${value}][${value}]]` },
  ]);

// A page entry of 400 references to 20 objects with the given body, which `at` picks for each place, under a limit of processed bytes.
const manyReferences = (body: string, at: (place: number) => number, maxProcessedBytes: number): LoadedDocument =>
  loadDocument(
    pdf([
      catalog(''),
      { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1/MediaBox[0 0 10 10]>>' },
      { number: 3, body: `<</Type/Page/Parent 2 0 R/Foo[${Array.from({ length: 400 }, (_, place) => `${String(20 + at(place))} 0 R`).join(' ')}]>>` },
      ...Array.from({ length: 20 }, (_, index) => ({ number: 20 + index, body })),
    ]),
    { maxProcessedBytes, parsedObjectCacheBytes: 100_000_000 },
  );

// A page entry of 60,000 items, each with the given text, within the given number of nested dictionaries whose keys are 60,000 bytes long together, under a limit of processed bytes. Object 20 is an empty array.
const itemsBelowLongKeys = (depth: number, item: string): LoadedDocument => {
  const key = 'K'.repeat(60_000 / depth);
  const items = Array.from({ length: 60_000 }, () => item).join(' ');
  return loadDocument(
    pdf([
      catalog(''),
      { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1/MediaBox[0 0 10 10]>>' },
      { number: 3, body: `<</Type/Page/Parent 2 0 R/Foo${`<</${key}`.repeat(depth)}[${items}]${'>>'.repeat(depth)}>>` },
      { number: 20, body: '[]' },
    ]),
    { maxProcessedBytes: 30_000_000 },
  );
};

// Forty pages under a node whose Resources repeats 200 keys, under a limit of processed bytes.
const repeatedKeys = (maxProcessedBytes: number): LoadedDocument => {
  const kids = Array.from({ length: 40 }, (_, page) => 10 + page);
  const keys = Array.from({ length: 200 }, (_, index) => `/K${String(index)} 1/K${String(index)} 2`);
  return loadDocument(
    pdf([
      catalog(''),
      {
        number: 2,
        body: `<</Type/Pages/Kids[${kids.map(kid => `${String(kid)} 0 R`).join(' ')}]/Count 40/MediaBox[0 0 10 10]/Resources<</Properties<<${keys.join('')}>>>>>>`,
      },
      ...kids.map(number => ({ number, body: '<</Type/Page/Parent 2 0 R>>' })),
    ]),
    { maxProcessedBytes },
  );
};

type GraphItem = { readonly kind: 'object' | 'wrapped'; readonly to: number } | { readonly kind: 'value'; readonly changed: boolean };
type ObjectGraph = ReadonlyArray<ReadonlyArray<GraphItem>>;

const objectGraphs: fc.Arbitrary<ObjectGraph> = fc
  .integer({ min: 1, max: 7 })
  .chain(size =>
    fc.array(
      fc.array(
        fc.oneof(
          fc.record({ kind: fc.constantFrom('object' as const, 'wrapped' as const), to: fc.nat(size - 1) }),
          fc.record({ kind: fc.constant('value' as const), changed: fc.boolean() }),
        ),
        { minLength: 1, maxLength: 4 },
      ),
      { minLength: size, maxLength: size },
    ),
  );

const graphValue = (object: number, item: number): string => String(object * 10 + item);

// The graph's objects, with a page for each object in `starts`. The second document numbers them in reverse and adds 1000 to each changed value. A wrapped item is an array that one document writes in place and the other holds in an object of its own, the first document at even positions and the second at odd ones.
const graphDocument = (graph: ObjectGraph, starts: ReadonlyArray<number>, second: boolean, options: LoadOptions = {}): LoadedDocument => {
  const numberOf = (object: number): number => 20 + (second ? graph.length - 1 - object : object);
  const wrappers: Array<TestObject> = [];
  const objects = graph.map((items, object) => {
    const texts = items.map((item, index) => {
      if (item.kind === 'value') {
        return String(Number(graphValue(object, index)) + (second && item.changed ? 1000 : 0));
      }
      const reference = `${String(numberOf(item.to))} 0 R`;
      if (item.kind === 'object') {
        return reference;
      }
      if (second === (index % 2 === 1)) {
        return `[${reference}]`;
      }
      wrappers.push({ number: 30 + wrappers.length, body: `[${reference}]` });
      return `${String(29 + wrappers.length)} 0 R`;
    });
    return { number: numberOf(object), body: `[${texts.join(' ')}]` };
  });
  return withPages(
    starts.map(object => `/Foo ${String(numberOf(object))} 0 R`),
    [{ number: 10, body: streamBody('/Subtype/Image/Width 1/Height 1', 'abc') }, ...objects, ...wrappers],
    options,
  );
};

// Whether two documents whose catalogs lead to object 20, with the given bodies from object 20 on, compare equal when reads of objects during the comparison edit object 5 of the other document, which nothing leads to: the second document's first read of object 4 alone, or every read of either, with no parsed object kept.
const equalWhileEdited = (a: ReadonlyArray<string>, b: ReadonlyArray<string>, everyRead: boolean): { readonly equal: boolean; readonly edited: boolean } => {
  let armed = false;
  let edits = 0;
  const load = (bodies: ReadonlyArray<string>, second: boolean): LoadedDocument =>
    loadDocument(
      pdf([
        catalog('/Data 20 0 R'),
        { number: 2, body: '<</Type/Pages/Kids[]/Count 0>>' },
        { number: 4, body: '[]' },
        { number: 5, body: '0' },
        ...bodies.map((body, index) => ({ number: 20 + index, body })),
      ]),
      {
        maxProcessedBytes: 1_000_000,
        ...(everyRead ? { parsedObjectCacheBytes: 0 } : null),
        beforeRead: ({ kind, objectNumber }) => {
          if (armed && kind === 'object' && (everyRead || (second && objectNumber === 4))) {
            armed = everyRead;
            edits++;
            (second ? first : other).set(pdfReference(5, 0), pdfInteger(edits));
          }
        },
      },
    );
  const [first, other] = [load(a, false), load(b, true)];
  armed = true;
  const { equal } = compareDocuments(first, other, { include: ['documentAttributes'] });
  return { equal, edited: edits > 0 };
};

// The text of the value that a path leads to in the graph's first document from an object, or undefined when it leads to none.
const valueAt = (graph: ObjectGraph, start: number, path: ReadonlyArray<string | number>): string | undefined => {
  let object = start;
  for (let at = 0; at < path.length; at++) {
    const index = Number(path[at]);
    const item = graph[object]?.[index];
    if (item === undefined || item.kind === 'value') {
      return item !== undefined && at === path.length - 1 ? graphValue(object, index) : undefined;
    }
    at += item.kind === 'wrapped' ? 1 : 0;
    object = item.to;
  }
  return undefined;
};

// The documents whose form cannot be read, when the pages of two documents draw forms with the given contents.
const unreadableForms = (a: string, b: string): ReadonlyArray<string> =>
  compareDocuments(xObject('Form', a), xObject('Form', b)).differences.map(each => (each.kind === 'undecodable' ? each.document : each.kind));

describe('value graph comparison', () => {
  it('follows reference chains far deeper than a call stack allows', () => {
    const [one, two] = [outlineEnding('last'), outlineEnding('changed')];
    const { differences } = compareDocuments(one, two, { include: ['documentAttributes'] });
    expect(differences).toMatchObject([{ kind: 'document-attribute', a: { text: '(last)' }, b: { text: '(changed)' } }]);
    expect(differences[0]).toHaveProperty('path.length', 10_003);
  });

  // n differences along one chain have paths of n²/2 keys together, so a difference spells its path only when it is read.
  it('spells the path of a difference far along a chain at each read', () => {
    const { differences } = compareDocuments(outlineOf('a'), outlineOf('b'), { include: ['documentAttributes'] });
    const paths = differences.map(difference => (difference.kind === 'document-attribute' ? [difference.path, difference.path] : []));
    const items = ['Root', 'Outlines', 'First'];
    expect(paths).toStrictEqual(
      [
        [...items, 'Title'],
        [...items, 'Next', 'Title'],
        [...items, 'Next', 'Next', 'Title'],
      ].map(path => [path, path]),
    );
    expect(paths.map(([first, second]) => first === second)).toStrictEqual([false, false, false]);
  });

  it('reports a change to a shared object on every page that reaches it', () => {
    const one = loadDocument(sharedResources('<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>'));
    const two = loadDocument(sharedResources('<</Type/Font/Subtype/Type1/BaseFont/Courier>>'));
    const { differences } = compareDocuments(one, two, { include: ['resources'] });
    expect(differences).toMatchObject([
      { kind: 'page-resources', page: 0, path: ['Resources', 'Font', 'F1', 'BaseFont'] },
      { kind: 'page-resources', page: 1, path: ['Resources', 'Font', 'F1', 'BaseFont'] },
    ]);
  });

  it('reports an object that cannot be parsed as undecodable', () => {
    const bytes = sharedResources('<</Type/Font/Subtype [1 2>>');
    const { differences } = compareDocuments(loadDocument(bytes), loadDocument(Uint8Array.from(bytes)), { include: ['resources'] });
    expect(differences).toMatchObject([
      { kind: 'undecodable', where: ['page', 0, 'Resources', 'Font', 'F1'], document: 'a' },
      { kind: 'undecodable', where: ['page', 0, 'Resources', 'Font', 'F1'], document: 'b' },
      { kind: 'undecodable', where: ['page', 1, 'Resources', 'Font', 'F1'], document: 'a' },
      { kind: 'undecodable', where: ['page', 1, 'Resources', 'Font', 'F1'], document: 'b' },
    ]);
  });

  it('follows an object whose value is a reference to what that names', () => {
    const { differences } = compareDocuments(loadDocument(chained('/R')), loadDocument(chained('/S')), { include: ['pageAttributes'] });
    expect(differences).toMatchObject([{ kind: 'page-attribute', path: ['Tabs'], a: { text: '/R' }, b: { text: '/S' } }]);
  });

  it('reports arrays of different lengths once, without comparing their items', () => {
    expect(compareDocuments(withPage('/Foo[9 2]'), withPage('/Foo[1 2 3]')).differences).toStrictEqual([
      { kind: 'page-attribute', page: 0, path: ['Foo'], a: { kind: 'array', text: '2 items' }, b: { kind: 'array', text: '3 items' } },
    ]);
  });

  // More items than a call takes arguments on Node.
  it('compares the items of an array of 200,000 in order', () => {
    expect(compareDocuments(wideArray(1, 1), wideArray(2, 3)).differences.map(each => (each.kind === 'page-attribute' ? each.path : each.kind))).toStrictEqual([
      ['Foo', 0],
      ['Foo', 199_999],
    ]);
  });

  it('compares objects in a reference cycle and ends the cycle', () => {
    expect([
      compareDocuments(withObject('[20 0 R]'), withObject('[20 0 R]')).differences,
      compareDocuments(withObject('[20 0 R 1]'), withObject('[20 0 R 2]')).differences,
    ]).toStrictEqual([[], [{ kind: 'page-attribute', page: 0, path: ['Foo', 1], a: { kind: 'integer', text: '1' }, b: { kind: 'integer', text: '2' } }]]);
  });

  it('does not settle a pair that was compared while a pair it leads back to was still open', () => {
    const change = { a: { kind: 'string', text: '(v1)' }, b: { kind: 'string', text: '(v2)' } };
    expect(compareDocuments(cycle('v1'), cycle('v2'), { include: ['pageAttributes'] }).differences).toStrictEqual([
      { kind: 'page-attribute', page: 0, path: ['Foo', 1], ...change },
      { kind: 'page-attribute', page: 1, path: ['Foo', 0, 1], ...change },
    ]);
  });

  // Every pair the two walks reach has a reference on one side and an array written in place on the other.
  it.each([4_194_304, 0])('ends a cycle whose references are at other levels in the other document, with a parsed object cache of %i bytes', cacheBytes => {
    const at = (entry: string, body: string) =>
      loadDocument(
        pdf([
          catalog(''),
          { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1/MediaBox[0 0 10 10]>>' },
          { number: 3, body: `<</Type/Page/Parent 2 0 R${entry}>>` },
          { number: 20, body },
        ]),
        {
          parsedObjectCacheBytes: cacheBytes,
          maxProcessedBytes: 1_000_000,
        },
      );
    expect([
      compareDocuments(at('/Foo 20 0 R', '[[20 0 R]]'), at('/Foo[20 0 R]', '[[20 0 R]]')).differences,
      compareDocuments(at('/Foo 20 0 R', '[[20 0 R 1] 1]'), at('/Foo[20 0 R 1]', '[[20 0 R 1] 2]')).differences,
    ]).toStrictEqual([[], [{ kind: 'page-attribute', page: 0, path: ['Foo', 0, 1], a: { kind: 'integer', text: '1' }, b: { kind: 'integer', text: '2' } }]]);
  });

  // The chain has 2 to the 40th ways to its end.
  it('compares a value once however many ways lead to it at levels that hold a reference in only one document', () => {
    const change = { a: { kind: 'integer', text: '1' }, b: { kind: 'integer', text: '2' } };
    const { differences } = compareDocuments(crossedEarly('1'), crossedLater('2'));
    expect([compareDocuments(crossedEarly('1'), crossedLater('1')).differences, differences.length, differences[0]]).toStrictEqual([
      [],
      2,
      { kind: 'page-attribute', page: 0, path: ['Foo', ...Array.from({ length: 81 }, () => 0)], ...change },
    ]);
  });

  // Each pair the walk opens after the edit has a value written in place on one side.
  it.each<{ readonly name: string; readonly a: ReadonlyArray<string>; readonly b: ReadonlyArray<string>; readonly everyRead: boolean }>([
    {
      name: 'ends a cycle after an edit',
      a: ['<</E 4 0 R/F 21 0 R>>', '<</K<</K 21 0 R>>>>'],
      b: ['<</E 4 0 R/F<</K 21 0 R>>>>', '<</K<</K 21 0 R>>>>'],
      everyRead: false,
    },
    {
      name: 'compares a value once after an edit however many ways lead to it',
      a: ['<</E 4 0 R/F 21 0 R>>', ...Array.from({ length: 40 }, (_, index) => `<</K[${String(22 + index)} 0 R ${String(22 + index)} 0 R]>>`), '<</K 1>>'],
      b: [
        '<</E 4 0 R/F<</K 21 0 R>>>>',
        ...Array.from({ length: 40 }, (_, index) => `[<</K ${String(22 + index)} 0 R>><</K ${String(22 + index)} 0 R>>]`),
        '1',
      ],
      everyRead: false,
    },
    {
      name: 'ends cycles while every read is followed by an edit',
      a: ['[[[[20 0 R 21 0 R][20 0 R]][[20 0 R 21 0 R]]][[[20 0 R 21 0 R][20 0 R]]]]', '[[[20 0 R 21 0 R][[20 0 R 21 0 R]]]]'],
      b: ['[[[[20 0 R 21 0 R]21 0 R][[20 0 R 21 0 R]]][20 0 R]]', '[20 0 R]'],
      everyRead: true,
    },
  ])('$name', ({ a, b, everyRead }) => {
    expect(equalWhileEdited(a, b, everyRead)).toStrictEqual({ equal: true, edited: true });
  });

  // The paths of the items are 3.6 billion characters long together.
  it.each([1, 240])('compares items that are references in one document only below keys of 60,000 bytes in %i dictionaries', depth => {
    const compare = (a: string, b: string) =>
      compareDocuments(itemsBelowLongKeys(depth, a), itemsBelowLongKeys(depth, b), { include: ['pageAttributes'] }).differences;
    expect([compare('20 0 R', '[]'), compare('[]', '20 0 R')]).toStrictEqual([[], []]);
  });

  it('decodes a stream that differs once, and reports it on every page that shares it', () => {
    const text = '15000 decoded bytes';
    expect(compareDocuments(sharedImage('00'), sharedImage('01'), { include: ['resources'] }).differences).toStrictEqual(
      [0, 1, 2, 3, 4].map(page => ({
        kind: 'page-resources',
        page,
        path: ['Resources', 'XObject', 'I1'],
        a: { kind: 'stream', text },
        b: { kind: 'stream', text },
      })),
    );
  });

  it('reports a change within a reference cycle on every page, by a way from that page', () => {
    const [before, after] = [fieldOfThree(['a', 'b', 'c']), fieldOfThree(['x', 'b', 'z'])];
    const differences = compareDocuments(before, after, { include: ['pageAttributes'] }).differences.map(difference =>
      difference.kind === 'page-attribute' ? [difference.page, difference.path.join('/'), difference.a.text, difference.b.text] : [],
    );
    expect(differences).toStrictEqual([
      [0, 'Annots/0/Parent/Kids/2/V', '(c)', '(z)'],
      [0, 'Annots/0/V', '(a)', '(x)'],
      [1, 'Annots/0/Parent/Kids/2/V', '(c)', '(z)'],
      [1, 'Annots/0/Parent/Kids/0/V', '(a)', '(x)'],
      [2, 'Annots/0/V', '(c)', '(z)'],
      [2, 'Annots/0/Parent/Kids/0/V', '(a)', '(x)'],
    ]);
  });

  // A reference chain that leads back to itself names no object, so it reads as absent.
  it('reads a reference chain that returns to itself as absent', () => {
    const looped = withPage('/Tabs 5 0 R', [{ number: 5, body: '5 0 R' }]);
    expect([compareDocuments(looped, withPage('')).differences, compareDocuments(looped, withPage('/Tabs/R')).differences]).toStrictEqual([
      [],
      [{ kind: 'page-attribute', page: 0, path: ['Tabs'], a: { kind: 'absent', text: '' }, b: { kind: 'name', text: '/R' } }],
    ]);
  });

  // ISO 32000-1:2008, 7.3.10: a reference to an undefined object is a reference to the null object.
  it.each([
    { name: 'a missing object', objects: [] },
    { name: 'a null object', objects: [{ number: 9, body: 'null' }] },
  ])('compares a direct null in an array with a reference to $name, whichever side holds it', ({ objects }) => {
    const [direct, referenced] = [withPage('/Foo[null]'), withPage('/Foo[9 0 R]', objects)];
    expect([compareDocuments(direct, referenced).differences, compareDocuments(referenced, direct).differences]).toStrictEqual([[], []]);
  });

  it('still reports a direct null in an array against a referenced value or a shorter array', () => {
    expect([
      compareDocuments(withPage('/Foo[null]'), withPage('/Foo[9 0 R]', [{ number: 9, body: '5' }])).differences,
      compareDocuments(withPage('/Foo[null]'), withPage('/Foo[]')).differences,
    ]).toStrictEqual([
      [{ kind: 'page-attribute', page: 0, path: ['Foo', 0], a: { kind: 'null', text: 'null' }, b: { kind: 'integer', text: '5' } }],
      [{ kind: 'page-attribute', page: 0, path: ['Foo'], a: { kind: 'array', text: '1 items' }, b: { kind: 'array', text: '0 items' } }],
    ]);
  });

  // ISO 32000-1:2008, 8.10.1, 8.7.3.1 and 9.6.5: the data of a form, of a tiling pattern and of a Type 3 glyph procedure is a content stream.
  it.each([
    { name: 'a form whose Subtype is an indirect object', resources: '/XObject<</X 10 0 R>>', dictionary: '/Subtype 11 0 R', path: ['XObject', 'X'] },
    { name: 'a tiling pattern', resources: '/Pattern<</P 10 0 R>>', dictionary: '/PatternType 1', path: ['Pattern', 'P'] },
    {
      name: 'a glyph procedure of a Type 3 font',
      resources: '/Font<</F<</Subtype/Type3/CharProcs 12 0 R>>>>',
      dictionary: '',
      path: ['Font', 'F', 'CharProcs', 'a'],
    },
  ])('compares the data of $name by operations', ({ resources, dictionary, path }) => {
    const holding = (data: string) =>
      withPage(`/Resources<<${resources}>>`, [
        { number: 10, body: streamBody(dictionary, data) },
        { number: 11, body: '/Form' },
        { number: 12, body: '<</a 10 0 R>>' },
      ]);
    expect([
      compareDocuments(holding('0 0 m S'), holding('0  0 m\nS')).differences,
      compareDocuments(holding('0 0 m S'), holding('0 1 m S')).differences,
    ]).toStrictEqual([
      [],
      [
        {
          kind: 'page-resources',
          page: 0,
          path: ['Resources', ...path],
          a: { kind: 'stream', text: '7 decoded bytes' },
          b: { kind: 'stream', text: '7 decoded bytes' },
        },
      ],
    ]);
  });

  // ISO 32000-1:2008, 7.8.3, 8.9.7 and 9.6.5, Table 112: an inline image names its space in the resources of its content, those of the form or the font, or without either those of the page. The third byte after ID is a sample where the space has three components, and separates the data from EI where it has two.
  describe('with inline images in spaces the resources name', () => {
    const [two, three] = [SPACE_OF_TWO, '/DeviceRGB'];
    const form = '/XObject<</X 10 0 R>>';

    it.each<[string, (space: string) => readonly [resources: string, ownResources: string], string]>([
      ['a form with Resources', space => [form, `/Resources<<${inSpace(space)}>>`], 'XObject/X'],
      ['a form without Resources', space => [`${form}${inSpace(space)}`, ''], 'XObject/X'],
      ['a glyph procedure of a font with Resources', space => [`/Font<</F ${type3Font(`/Resources<<${inSpace(space)}>>`)}>>`, ''], 'Font/F/CharProcs/a'],
      ['a glyph procedure of a font without Resources', space => [`/Font<</F ${type3Font()}>>${inSpace(space)}`, ''], 'Font/F/CharProcs/a'],
    ])('tells samples from white space in %s', (_, resourcesOf, path) => {
      const [ofTwo, ofThree] = [two, three].map(space => (data: string) => {
        const [resources, own] = resourcesOf(space);
        return pagesWith([resources], data, { own });
      });
      if (ofTwo === undefined || ofThree === undefined) {
        throw new Error('a space is missing');
      }
      // One white-space character after the samples or none is the same image.
      expect([placesDiffering(ofTwo), placesDiffering(ofThree), placesDiffering(ofThree, '\u00FD@\n', '\u00FD@\n ')]).toStrictEqual([
        [],
        [`0 Resources/${path}`],
        [],
      ]);
    });

    it('compares a form without Resources for each page that gives the space another size, whichever comes first', () => {
      const pages = [
        [two, three, two, three],
        [three, two],
      ].map(spaces => spaces.map(space => `/XObject 12 0 R${inSpace(space)}`));
      // Form Y leads to the same form, whose difference each page reports once.
      const objects = [
        { number: 12, body: '<</X 10 0 R/Y 13 0 R>>' },
        { number: 13, body: streamBody(`/Subtype/Form/Resources<<${form}>>`, '/X Do') },
      ];
      expect(pages.map(resources => placesDiffering(data => pagesWith(resources, data, { objects })))).toStrictEqual([
        ['1 Resources/XObject/X', '3 Resources/XObject/X'],
        ['0 Resources/XObject/X'],
      ]);
    });

    // Glyph procedure 12 names another space than form 10, which it leads to and the page paints as well.
    it('reports a form once on each page where content met after it names another space', () => {
      const resources = `${form}/Font<</F ${type3Font('').replace('11 0 R', '13 0 R')}>>/ColorSpace<</Y ${three}/Z ${three}>>`;
      const objectsWith = (data: string): Array<TestObject> => [
        { number: 12, body: streamBody(`/Resources<<${form}>>`, `BI /W 1 /H 1 /BPC 8 /CS /Y ID ${data}EI`) },
        { number: 13, body: '<</a 12 0 R>>' },
      ];
      expect(placesDiffering(data => pagesWith([resources, resources], data, { objects: objectsWith(data) }))).toStrictEqual([
        '0 Resources/XObject/X',
        '0 Resources/Font/F/CharProcs/a',
        '1 Resources/XObject/X',
        '1 Resources/Font/F/CharProcs/a',
      ]);
    });

    // Of one component, the data ends before a hexadecimal string that cannot be read. A page can name a form it does not paint.
    it('leaves a form that a page names and cannot read to the pages that can, and reports one that none can', () => {
      const [one, other] = ['/DeviceGray', three].map(space => `${form}${inSpace(space)}`);
      const content = 'BI /W 4 /H 1 /BPC 8 /CS /Z ID abcd EI<ggg>\nEI';
      const differing = (pages: ReadonlyArray<string | undefined>, second: string): Array<string> =>
        placesDiffering(data => pagesWith(pages.map(String), '', { content: data }), `q ${content}`, second);
      expect([differing([one, other], `q\n${content}`), differing([one, other], `Q ${content}`), differing([one, one], `q\n${content}`)]).toStrictEqual([
        [],
        ['1 Resources/XObject/X'],
        ['undecodable', 'undecodable', 'undecodable', 'undecodable'],
      ]);
    });

    // The first page reads the form, and an edit made as the second is read, which cannot read it, changes what it draws.
    it('reports a form that a page cannot read where only a page compared before an edit did', () => {
      const resources = [three, '/DeviceGray'].map(space => `${form}${inSpace(space)}`);
      const document = (first: string, options: LoadOptions = {}): LoadedDocument =>
        pagesWith(resources, '', { content: `${first}BI /W 4 /H 1 /BPC 8 /CS /Z ID abcd EI<ggg>\nEI`, options });
      const changed = document('Q ').get(pdfReference(10, 0));
      const differing = (edited: boolean): Array<string> => {
        const second = document('q\n');
        let armed = false;
        const first = document('q ', {
          parsedObjectCacheBytes: 0,
          beforeRead: ({ kind, objectNumber }) => {
            if (armed && kind === 'object' && objectNumber === 101) {
              armed = false;
              second.set(pdfReference(10, 0), changed);
            }
          },
        });
        armed = edited;
        const { differences } = compareDocuments(first, second);
        return armed ? ['no edit'] : differences.map(({ kind }) => kind);
      };
      expect([false, true].map(edited => differing(edited))).toStrictEqual([[], ['undecodable', 'undecodable']]);
    });

    // The second page gives the space three components and does not name the form, so no page tells what differs in it.
    it.each([
      ['draws the form', form, 'XObject/X'],
      ['draws it through a form whose own Resources name the space', '/XObject<</Y 12 0 R>>', 'XObject/Y/Resources/XObject/X'],
    ])('reports a form that no page that reaches it can measure, where the page %s', (_, resources, path) => {
      const objects = [{ number: 12, body: streamBody(`/Subtype/Form/BBox[0 0 1 1]/Resources<<${form}${inSpace(three)}>>`, '/X Do') }];
      const document = (data: string): LoadedDocument => pagesWith([resources, inSpace(three)], data, { objects });
      const painting = (paint: string): LoadedDocument =>
        pagesWith([resources, inSpace(three)], '', { objects, content: `BI /W 4 /H 1 /BPC 8 /CS /Z ID abcd EI<ggg>\nEI ${paint} rg 0 0 1 1 re f` });
      expect([placesDiffering(document), placesDiffering(painting, '1 0 0', '0 1 0')]).toStrictEqual([[`0 Resources/${path}`], ['undecodable', 'undecodable']]);
    });

    it('counts what a page cannot read toward maxDifferences only until another page reads it', () => {
      const [a, b] = (['\n', '\r'] as const).map(space =>
        pagesWith([form, `${form}${inSpace(three)}`], '', {
          content: `BI /W 4 /H 1 /BPC 8 /CS /Z ID abcd EI<ggg>${space}EI`,
          entries: ['', space === '\n' ? '/Foo 1' : '/Foo 2'],
        }),
      );
      if (a === undefined || b === undefined) {
        throw new Error('a document is missing');
      }
      const compare = (maxDifferences: number) => compareDocuments(a, b, { maxDifferences }).differences.length;
      expect(compare(2)).toBe(1);
      expect(() => compare(1)).toThrow(expect.objectContaining({ name: 'ResourceLimitError', reason: 'max-differences' }));
    });

    it('compares a glyph procedure that fonts share with the Resources of each', () => {
      const pages = [
        [two, three],
        [three, two],
      ].map(spaces => {
        const [first, second] = spaces.map(space => type3Font(`/Resources<<${inSpace(space)}>>`));
        return `/Font<</F ${String(first)}/G ${String(second)}>>`;
      });
      expect(pages.map(resources => placesDiffering(data => pagesWith([resources], data)))).toStrictEqual([
        ['0 Resources/Font/G/CharProcs/a'],
        ['0 Resources/Font/F/CharProcs/a'],
      ]);
    });

    it('compares an appearance without Resources with those of the page whose annotation has it, not of a page that leads to it through the field', () => {
      const field = {
        entries: ['/Annots[20 0 R]', '/Annots[21 0 R]'],
        objects: [
          { number: 19, body: '<</FT/Btn/Kids[20 0 R 21 0 R]>>' },
          { number: 20, body: '<</Subtype/Widget/Parent 19 0 R>>' },
          { number: 21, body: '<</Subtype/Widget/Parent 19 0 R/AP<</N 10 0 R>>>>' },
        ],
      };
      expect(placesDiffering(data => pagesWith([inSpace(two), inSpace(three)], data, field))).toStrictEqual(['1 Annots/0/AP/N']);
    });
  });

  it('compares a stream by operations as a glyph procedure and by decoded bytes elsewhere, whichever comes first', () => {
    const [font, other] = ['/Font<</F<</Subtype/Type3/CharProcs<</a 10 0 R>>>>>>', '/Properties<</CharProcs<</a 10 0 R>>>>'];
    const paths = [`${font}${other}`, `${other}${font}`].map(resources =>
      compareDocuments(sharedStream('0 0 m S', resources), sharedStream('0  0 m S', resources)).differences.map(each =>
        each.kind === 'page-resources' ? each.path : [],
      ),
    );
    const path = ['Resources', 'Properties', 'CharProcs', 'a'];
    expect(paths).toStrictEqual([[path], [path]]);
  });

  it('compares the data of a form by operations and of other streams by decoded bytes', () => {
    expect([
      compareDocuments(xObject('Form', '0 0 m'), xObject('Form', '0  0 m')).differences,
      compareDocuments(xObject('Image', '0 0 m'), xObject('Image', '0  0 m')).differences,
    ]).toStrictEqual([
      [],
      [
        {
          kind: 'page-resources',
          page: 0,
          path: ['Resources', 'XObject', 'X1'],
          a: { kind: 'stream', text: '5 decoded bytes' },
          b: { kind: 'stream', text: '6 decoded bytes' },
        },
      ],
    ]);
  });

  it('tells an operand of a form without an operator from an operator spelled like its text, whichever comes first', () => {
    const last = xObject('Form', `5 ${'+'.repeat(71)}`);
    const painted = xObject('Form', '5 ?#71');
    const place = { kind: 'page-resources', page: 0, path: ['Resources', 'XObject', 'X1'] };
    const [longer, shorter] = [73, 6].map(length => ({ kind: 'stream', text: `${String(length)} decoded bytes` }));
    expect([compareDocuments(last, painted).differences, compareDocuments(painted, last).differences]).toStrictEqual([
      [{ ...place, a: longer, b: shorter }],
      [{ ...place, a: shorter, b: longer }],
    ]);
  });

  // Each content starts with an operation that differs from the other's.
  it('reports the content of a form it cannot read in each document, also past an operation that differs', () => {
    expect([unreadableForms('1 g q (open', '2 g Q Q'), unreadableForms('1 g q', '2 g Q Q (open'), unreadableForms('1 g (open', '2 g Q (open')]).toStrictEqual([
      ['a'],
      ['b'],
      ['a', 'b'],
    ]);
  });

  it.each([
    { name: 'operands before one operator', content: (count: number) => `${'1 '.repeat(count)}g`, most: MAX_CONTENT_OPERANDS, reason: 'content-operands' },
    // The array itself is a value too.
    { name: 'values in one operand', content: (count: number) => `[${'1 '.repeat(count)}] g`, most: MAX_CONTENT_OPERANDS - 1, reason: 'object-values' },
  ])('reads as many $name in a form as in page content', ({ content, most, reason }) => {
    const compare = (count: number) => compareDocuments(xObject('Form', content(count)), xObject('Form', '2 g')).differences.map(each => each.kind);
    expect(compare(most)).toStrictEqual(['page-resources']);
    expect(() => compare(most + 1)).toThrow(ResourceLimitError);
    expect(() => compare(most + 1)).toThrow(expect.objectContaining({ reason }));
  });

  // ISO 32000-1:2008, 7.3.4 and 7.3.5: a literal and a hexadecimal string with the same bytes are the same string, and a name is not a string.
  it.each([
    { a: '/Foo(abc)', b: '/Foo<616263>', differences: [] },
    {
      a: '/Foo(abc)',
      b: '/Foo/abc',
      differences: [{ kind: 'page-attribute', page: 0, path: ['Foo'], a: { kind: 'string', text: '(abc)' }, b: { kind: 'name', text: '/abc' } }],
    },
  ])('compares $a with $b', ({ a, b, differences }) => {
    expect(compareDocuments(withPage(a), withPage(b)).differences).toStrictEqual(differences);
  });

  it('summarizes a value of 120 characters whole and a longer one cut to 117 characters', () => {
    expect([summary(120), summary(121)]).toStrictEqual([
      { kind: 'string', text: `(${'a'.repeat(118)})` },
      { kind: 'string', text: `(${'a'.repeat(116)}...` },
    ]);
  });

  // The text of each value is as the serializer writes it whole.
  it.each([
    { kind: 'array', whole: `[${'12 '.repeat(39)}1]`, longer: `[${'12 '.repeat(39)}12]` },
    { kind: 'array', whole: `[${'['.repeat(59)}${']'.repeat(59)}]`, longer: `[${'['.repeat(60)}${']'.repeat(60)}]` },
    { kind: 'dictionary', whole: `<</A(${'a'.repeat(92)})/B[1 2 3]/C<</D/EE>>>>`, longer: `<</A(${'a'.repeat(92)})/B[1 2 3]/C<</D/EEE>>>>` },
    { kind: 'string', whole: `<${'AB'.repeat(59)}>`, longer: `<${'AB'.repeat(60)}>` },
  ])('summarizes $kind $whole whole and a longer one by the start of its text', ({ kind, whole, longer }) => {
    expect([whole.length, longer.length > 120]).toStrictEqual([120, true]);
    expect(
      [whole, longer].flatMap(value =>
        compareDocuments(withPage(`/Foo${value}`), withPage('/Foo 1')).differences.map(each => (each.kind === 'page-attribute' ? each.a : undefined)),
      ),
    ).toStrictEqual([
      { kind, text: whole },
      { kind, text: `${longer.slice(0, 117)}...` },
    ]);
  });

  // Each document holds the 20 objects once, and the 400 places pair every one of them with every one of the other document's.
  it.each([
    { name: 'arrays of 1,000 items', body: `[${'1 '.repeat(1000)}]`, limit: 10_000_000 },
    { name: 'strings of 50,000 bytes', body: `(${'a'.repeat(50_000)})`, limit: 5_000_000 },
    { name: 'streams of 50,000 bytes', body: streamBody('', 'a'.repeat(50_000)), limit: 5_000_000 },
    { name: 'dictionaries with a key of 50,000 bytes', body: `<</${'a'.repeat(50_000)} 1>>`, limit: 5_000_000 },
  ])('charges comparing $name again with others, and not comparing each once', ({ body, limit }) => {
    const compare = (at: (place: number) => number) =>
      compareDocuments(
        manyReferences(body, place => place % 20, limit),
        manyReferences(body, at, limit),
      ).differences;
    expect(compare(place => place % 20)).toStrictEqual([]);
    expect(() => compare(place => Math.floor(place / 20))).toThrow(expect.objectContaining({ reason: 'max-processed-bytes' }));
  });

  // The value of K is written twice, so both of its values have the same place.
  it('reports each key repeated at a place in one document only, the first document before the second', () => {
    const { differences } = compareDocuments(
      withObject('<</K<</A 1/A 1>>/K<</B 1/B 1/L[0<</C 1/C 1/D 1/D 1>>]>>/M<</E 1/E 1>>>>'),
      withObject('<</K<</B 1/B 1/L[0<</C 1/C 1/D 1>>]>>/M<</E 1/F 1/F 1>>/G 1/G 1>>'),
      { include: ['pageAttributes'] },
    );
    const repeated = differences.map(each =>
      each.kind === 'ambiguous-duplicate-key' ? [each.document, ...each.where.slice(2), latin1Text(each.key)].join('/') : each.kind,
    );
    expect(repeated.slice(0, 7)).toStrictEqual(['a/Foo/K', 'a/Foo/M/E', 'a/Foo/K/A', 'a/Foo/K/L/1/D', 'b/Foo/G', 'b/Foo/M/F', 'page-attribute']);
  });

  // The paths of the repeated keys are 1.4 billion characters long together in each document.
  it('compares many repeated keys below keys of 60,000 bytes', () => {
    const key = 'K'.repeat(250);
    const repeated = Array.from({ length: 24_000 }, (_, index) => `/A${String(index)} 1/A${String(index)} 1`).join('');
    const nested = (last: string) => withPage('/Foo 20 0 R', [{ number: 20, body: `${`<</${key}`.repeat(240)}<<${repeated}${last}>>${'>>'.repeat(240)}` }]);
    const { differences } = compareDocuments(nested(''), nested('/B 1/B 1'), { include: ['pageAttributes'] });
    expect(differences).toMatchObject([
      { kind: 'ambiguous-duplicate-key', key: latin1Bytes('B'), document: 'b' },
      { kind: 'page-attribute', a: { kind: 'absent' }, b: { kind: 'integer' } },
    ]);
    expect(differences[0]).toHaveProperty('where.length', 243);
  });

  it('reads the keys that an ancestor repeats once for the pages under it', () => {
    expect(compareDocuments(repeatedKeys(3_000_000), repeatedKeys(3_000_000)).differences).toStrictEqual([]);
  });

  it('summarizes a name that cannot be written back by its kind', () => {
    expect(compareDocuments(withPage('/Foo/a#00b'), withPage('/Foo/a#00c')).differences).toStrictEqual([
      { kind: 'page-attribute', page: 0, path: ['Foo'], a: { kind: 'name', text: 'name' }, b: { kind: 'name', text: 'name' } },
    ]);
  });

  it('compares a stream a document produces on save by the bytes it produces', () => {
    expect([
      compareDocuments(image(), produced('abc'), { include: ['resources'] }).differences,
      compareDocuments(image(), produced('abcd'), { include: ['resources'] }).differences,
    ]).toStrictEqual([
      [],
      [
        {
          kind: 'page-resources',
          page: 0,
          path: ['Resources', 'XObject', 'I1'],
          a: { kind: 'stream', text: '3 stored bytes' },
          b: { kind: 'stream', text: '4 stored bytes' },
        },
      ],
    ]);
  });
});

describe('properties', () => {
  // A one-page document is walked with nothing compared before, so it tells what each page must report when the pages share their objects.
  it('reports on each page of a shared object graph what a document of that page alone reports, by paths that lead there', async () => {
    await fc.assert(
      fc.property(objectGraphs, graph => {
        const starts = [...graph.keys()];
        const include = ['pageAttributes'] as const;
        const { differences } = compareDocuments(graphDocument(graph, starts, false), graphDocument(graph, starts, true), { include });
        const reported = starts.map(page => differences.filter(difference => difference.kind === 'page-attribute' && difference.page === page));
        const texts = (found: typeof differences): Array<ReadonlyArray<string>> =>
          found
            .map(difference => (difference.kind === 'page-attribute' ? [difference.a.text, difference.b.text] : []))
            .toSorted((left, right) => Number(left[0]) - Number(right[0]));
        expect(reported.map(texts)).toStrictEqual(
          starts.map(start => texts(compareDocuments(graphDocument(graph, [start], false), graphDocument(graph, [start], true), { include }).differences)),
        );
        expect(
          reported.map((found, start) =>
            found.map(difference => (difference.kind === 'page-attribute' ? valueAt(graph, start, difference.path.slice(1)) : undefined)),
          ),
        ).toStrictEqual(reported.map(found => found.map(difference => (difference.kind === 'page-attribute' ? difference.a.text : ''))));
      }),
    );
  });

  // One document's first read of an object edits the other document, where an object of the graph then leads to others than before.
  // Two pages start at each object, so every object is read, and the edit made, before the second page of any.
  it('reports on a page after an edit what a comparison of documents edited before it reports there', async () => {
    const editedGraphs = objectGraphs.chain(graph => {
      const object = fc.nat(graph.length - 1);
      return fc.record({ graph: fc.constant(graph), second: fc.boolean(), read: object, changed: object, by: object });
    });
    await fc.assert(
      fc.property(editedGraphs, ({ graph, second, read, changed, by }) => {
        const starts = [...graph.keys(), ...graph.keys()];
        const leadingElsewhere = graph.map((items, object) =>
          object === changed ? items.map(item => (item.kind === 'value' ? item : { ...item, to: (item.to + by) % graph.length })) : items,
        );
        const reference = pdfReference(20 + (second ? graph.length - 1 - changed : changed), 0);
        const value = graphDocument(leadingElsewhere, starts, second).get(reference);
        const reported = (during: boolean): ReadonlyArray<string> => {
          let armed = false;
          const edit = (): void => {
            armed = false;
            (second ? b : a).set(reference, value);
          };
          const load = (side: boolean): LoadedDocument =>
            graphDocument(graph, starts, side, {
              maxProcessedBytes: 5_000_000,
              beforeRead: ({ kind, objectNumber }) => {
                if (armed && side !== second && kind === 'object' && objectNumber === 20 + read) {
                  edit();
                }
              },
            });
          const [a, b] = [load(false), load(true)];
          armed = true;
          if (!during) {
            edit();
          }
          const { differences } = compareDocuments(a, b, { include: ['pageAttributes'] });
          expect(armed).toBe(false);
          return differences
            .flatMap(each => (each.kind === 'page-attribute' && each.page >= graph.length ? [`${String(each.page)} ${each.a.text} ${each.b.text}`] : []))
            .toSorted();
        };
        expect(reported(true)).toStrictEqual(reported(false));
      }),
      { numRuns: 200 },
    );
  });
});

type Item = number | { readonly to: number };

type Body = { readonly kind: 'array' | 'dictionary'; readonly items: ReadonlyArray<Item> } | { readonly kind: 'reference'; readonly to: number };

// Objects that are arrays, dictionaries or a bare reference, whose references may lead anywhere among them, so that cycles of any length arise.
const anyBodies = fc.integer({ min: 1, max: 4 }).chain(count => {
  const to = fc.integer({ min: 0, max: count - 1 });
  const item = fc.oneof(
    fc.integer({ min: 0, max: 2 }),
    to.map((index): Item => ({ to: index })),
  );
  return fc.array(
    fc.oneof(
      fc.record({ kind: fc.constantFrom('array' as const, 'dictionary' as const), items: fc.array(item, { maxLength: 3 }) }),
      to.map((index): Body => ({ kind: 'reference', to: index })),
    ),
    { minLength: count, maxLength: count },
  );
});

const FIRST = 20;

const referenceTo = (index: number): string => `${String(FIRST + index)} 0 R`;

const written = (body: Body): string => {
  if (body.kind === 'reference') {
    return referenceTo(body.to);
  }
  const items = body.items.map(item => (typeof item === 'number' ? String(item) : referenceTo(item.to)));
  return body.kind === 'array' ? `[${items.join(' ')}]` : `<<${items.map((value, position) => `/K${String(position)} ${value}`).join('')}>>`;
};

// The value an object unfolds to, cut off at `depth` arrays and dictionaries; a chain of bare references that comes back to where it started is a loop, and a dictionary entry whose value is null is left out.
const unfolded = (bodies: ReadonlyArray<Body>, index: number, depth: number): string => {
  const passed = new Set<number>();
  let body = bodies[index];
  for (let at = index; body?.kind === 'reference'; body = bodies[at]) {
    if (passed.has(at)) {
      return 'loop';
    }
    passed.add(at);
    at = body.to;
  }
  if (body === undefined || depth === 0) {
    return '*';
  }
  const items = body.items.map(item => (typeof item === 'number' ? String(item) : unfolded(bodies, item.to, depth - 1)));
  return body.kind === 'array' ? `[${items.join(' ')}]` : `<<${items.map((value, position) => `K${String(position)} ${value}`).join(' ')}>>`;
};

// A document that holds the given bodies as the objects from FIRST.
const holdingObjects = (bodies: ReadonlyArray<string>) => {
  const internals = internalsOf(
    loadDocument(
      pdf([catalog(''), { number: 2, body: '<</Type/Pages/Kids[]/Count 0>>' }, ...bodies.map((body, index): TestObject => ({ number: FIRST + index, body }))]),
    ),
  );
  if (internals === undefined) {
    throw new Error('the document has no internals');
  }
  return internals;
};

// Whether object FIRST of one document and object FIRST of the other are the same in every value they lead to.
const sameFirst = (a: ReadonlyArray<string>, b: ReadonlyArray<string>): boolean => {
  const context = graphContext(holdingObjects(a), holdingObjects(b));
  return inOperation(() => sameValues(context, [[pdfReference(FIRST, 0), pdfReference(FIRST, 0)]]));
};

// Objects that each name the next, the last holding the given body, one thousand references from the first.
const chain = (last: string): Array<string> => [...Array.from({ length: 1000 }, (_, index) => `[${referenceTo(index + 1)}]`), last];

// Whether the pages of two one-page documents are the same in every value they lead to, each with the given entries.
const samePages = (a: string, b: string): boolean => {
  const [left, right] = [internalsOf(withPage(a)), internalsOf(withPage(b))];
  if (left === undefined || right === undefined) {
    throw new Error('a document has no internals');
  }
  return inOperation(() => sameValues(graphContext(left, right), [[pdfReference(3, 0), pdfReference(3, 0)]]));
};

describe('values that must be the same in all they lead to', () => {
  it.each([
    { name: 'dictionaries in another order, with a null entry', a: ['<</A 1/B 2.0>>'], b: ['<</B 2/A 1/C null>>'], same: true },
    { name: 'a null entry and an entry that names no object', a: ['<<>>'], b: ['<</A 9 0 R>>'], same: true },
    { name: 'a chain of references that returns to itself and null', a: ['[21 0 R]', '21 0 R'], b: ['[null]'], same: false },
    { name: 'two such chains', a: ['[21 0 R]', '21 0 R'], b: ['[22 0 R]', 'null', '22 0 R'], same: true },
    { name: 'cycles that unfold alike', a: ['[20 0 R 1]'], b: ['[21 0 R 1]', '[20 0 R 1]'], same: true },
    { name: 'cycles that differ in one value', a: ['[20 0 R 1]'], b: ['[21 0 R 1]', '[20 0 R 2]'], same: false },
    { name: 'streams stored alike', a: [streamBody('/K 1', 'data')], b: [streamBody('/K 1', 'data')], same: true },
    { name: 'streams with other data', a: [streamBody('', 'data')], b: [streamBody('', 'date')], same: false },
    { name: 'streams with another filter', a: [streamBody('/Filter/ASCIIHexDecode', '41>')], b: [streamBody('', '41>')], same: false },
    { name: 'a stream and its dictionary', a: [streamBody('', '')], b: ['<</Length 0>>'], same: false },
    { name: 'a value that cannot be read and itself', a: ['[21 0 R]', '<</A [ 1 2'], b: ['[21 0 R]', '<</A [ 1 2'], same: false },
  ])('takes $name as the same: $same', ({ a, b, same }) => {
    expect([sameFirst(a, b), sameFirst(b, a)]).toStrictEqual([same, same]);
  });

  it('compares a page as any other value, not by its position', () => {
    expect([samePages('/X 1', '/X 1'), samePages('/X 1', '/X 2')]).toStrictEqual([true, false]);
  });

  it('follows a chain of references to its end however long it is', () => {
    expect([sameFirst(chain('1'), chain('1')), sameFirst(chain('1'), chain('2'))]).toStrictEqual([true, false]);
  });

  describe('properties', () => {
    // Values in a graph of n objects that differ, differ within n arrays and dictionaries of their start, so unfolding one more than that tells them apart. Every pair is asked of one context, so each answer may rest on what the earlier ones found.
    it('takes two objects as the same exactly when they unfold to the same value, in any order and whether asked for directly or by reference', async () => {
      const graphs = anyBodies.chain(bodies => {
        const pairs = bodies.flatMap((_, left) => bodies.map((__, right) => [left, right] as const));
        return fc.record({
          bodies: fc.constant(bodies),
          order: fc.shuffledSubarray(pairs, { minLength: pairs.length, maxLength: pairs.length }),
          direct: fc.array(fc.boolean(), { minLength: bodies.length, maxLength: bodies.length }),
        });
      });
      await fc.assert(
        fc.property(graphs, ({ bodies, order, direct }) => {
          const internals = holdingObjects(bodies.map(written));
          const context = graphContext(internals, internals);
          const asked = (index: number) =>
            direct[index] === true ? inOperation(() => internals.objects.deref(pdfReference(FIRST + index, 0))) : pdfReference(FIRST + index, 0);
          const found = inOperation(() => order.map(([left, right]) => sameValues(context, [[asked(left), asked(right)]])));
          expect(found).toStrictEqual(order.map(([left, right]) => unfolded(bodies, left, bodies.length + 1) === unfolded(bodies, right, bodies.length + 1)));
        }),
      );
    });
  });
});
