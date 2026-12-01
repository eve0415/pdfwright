import type { TestObject } from '../testing/pdfBuilder.ts';
import type { LoadedDocument, LoadOptions } from './loadDocument.ts';

import { describe, expect, it, onTestFinished, vi } from 'vitest';

import { isUint8Array } from '../bytes/isUint8Array.ts';
import { GenerationMismatchError } from '../error/generationMismatchError.ts';
import { ParseError } from '../error/parseError.ts';
import { ValidationError } from '../error/validationError.ts';
import { mm } from '../length/length.ts';
import { pdfInteger, pdfName } from '../object/pdfObject.ts';
import { buildPdf, streamBody } from '../testing/pdfBuilder.ts';

import { objectText } from './inspectSaved.ts';
import { loadDocument } from './loadDocument.ts';
import { ObjectStore } from './objectStore.ts';
import { rect } from './rect.ts';

// A one-page document whose page dictionary holds `extra`, with further objects from 9 on.
const load = (extra: string, objects: ReadonlyArray<TestObject> = []): LoadedDocument =>
  loadDocument(
    buildPdf([
      {
        xref: 'classic',
        objects: [
          { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
          { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
          { number: 3, body: `<</Type/Page/Parent 2 0 R/Resources<<>>${extra}>>` },
          ...objects,
        ],
        trailer: '/Root 1 0 R',
      },
    ]).bytes,
  );

describe('page rectangles', () => {
  it('returns independent box objects, rectangles and ancestor references', () => {
    const names = ['MediaBox', 'CropBox', 'BleedBox', 'TrimBox', 'ArtBox'] as const;
    for (const own of [false, true]) {
      for (const crop of ['', '/CropBox[2 3 80 90]']) {
        const boxes = `/MediaBox[1 2 100 120]${crop}/Rotate 90${own && crop !== '' ? '/BleedBox[3 4 70 80]/TrimBox[4 5 60 70]/ArtBox[5 6 50 60]' : ''}`;
        const document = loadDocument(
          buildPdf([
            {
              xref: 'classic',
              objects: [
                { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
                { number: 2, body: `<</Type/Pages/Kids[3 0 R 4 0 R]/Count 2${own ? '' : boxes}>>` },
                ...[3, 4].map(number => ({ number, body: `<</Type/Page/Parent 2 0 R${own ? boxes : ''}/UserUnit 2>>` })),
              ],
              trailer: '/Root 1 0 R',
            },
          ]).bytes,
        );
        const page = document.page(0);
        const sibling = document.page(1);
        const expected = structuredClone(page.boxes());
        const result = page.boxes();
        for (const name of names) {
          const box = result[name];
          for (let index = 0; index < 4; index++) {
            Reflect.set(box.rect, index, -100 - index);
          }
          for (const other of names.filter(candidate => candidate !== name)) {
            expect(result[other]).toStrictEqual(expected[other]);
          }
          if (box.inheritedFrom !== undefined) {
            Object.assign(box.inheritedFrom, { kind: 'null', objectNumber: 999, generation: 7 });
          }
          Object.assign(box, { rect: [9, 8, 7, 6], explicit: false, inheritedFrom: undefined });
          expect(page.boxes()).toStrictEqual(expected);
          expect(sibling.boxes()).toStrictEqual(expected);
          Reflect.set(result, name, expected[name]);
          const single = page.box(name);
          for (let index = 0; index < 4; index++) {
            Reflect.set(single.rect, index, -200 - index);
          }
          if (single.inheritedFrom !== undefined) {
            Object.assign(single.inheritedFrom, { kind: 'null', objectNumber: 998, generation: 8 });
          }
          Object.assign(single, { rect: [6, 7, 8, 9], explicit: false, inheritedFrom: undefined });
          expect(page.box(name)).toStrictEqual(expected[name]);
          expect(sibling.boxes()).toStrictEqual(expected);
        }
        Object.assign(result, { rotate: 180, userUnit: 10, MediaBox: undefined });
        expect(page.boxes()).toStrictEqual(expected);
        expect(sibling.boxes()).toStrictEqual(expected);
      }
    }
  });

  // ISO 32000-1:2008, 7.9.5: a rectangle is an array of four numbers.
  it.each([
    ['three numbers', '/MediaBox[0 0 10]'],
    ['five numbers', '/MediaBox[0 0 10 10 10]'],
    ['a dictionary', '/MediaBox<</A 1>>'],
  ])('refuses a MediaBox of %s', (_, box) => {
    const page = load(box).page(0);
    expect(() => page.boxes()).toThrow(ParseError);
    expect(() => page.boxes()).toThrow(/the MediaBox of page 3 0 R/u);
  });

  // ISO 32000-1:2008, 7.9.5, NOTE: readers normalise a rectangle given by its other pair of corners.
  it('normalises corners and follows references to its numbers', () => {
    const swapped = load('/MediaBox[100 100 0 0]').page(0).boxes().MediaBox.rect;
    const referenced = load('/MediaBox[0 0 9 0 R 100]', [{ number: 9, body: '50' }])
      .page(0)
      .boxes().MediaBox.rect;
    expect([swapped, referenced]).toStrictEqual([
      [0, 0, 100, 100],
      [0, 0, 50, 100],
    ]);
  });

  it('reads a box set as an exact length at the default 5 fraction digits', () => {
    const page = load('/MediaBox[0 0 100 100]').page(0);
    page.setBox('TrimBox', rect(mm(10), mm(10), mm(20), mm(20)));
    expect(page.boxes().TrimBox.rect).toStrictEqual([28.34646, 28.34646, 56.69291, 56.69291]);
  });

  // ISO 32000-1:2008, 7.7.3.3, Table 30: MediaBox is required and inheritable. 7.3.7: a dictionary entry whose value is null is treated as absent, and 7.3.10 reads a reference to a missing object as null, so neither on the ancestor supplies anything.
  it.each([
    ['[0 0 50 50]', [0, 0, 50, 50], [0, 0, 50, 50]],
    ['null', 'ValidationError', [0, 0, 10, 10]],
    ['9 0 R', [0, 0, 40, 40], [0, 0, 40, 40]],
    ['99 0 R', 'ValidationError', [0, 0, 10, 10]],
    ['8 0 R', 'ValidationError', [0, 0, 10, 10]],
  ])('removes the page MediaBox under an ancestor MediaBox of %s only when the ancestor supplies one', (ancestor, outcome, after) => {
    const page = loadDocument(
      buildPdf([
        {
          xref: 'classic',
          objects: [
            { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
            { number: 2, body: `<</Type/Pages/Kids[3 0 R]/Count 1/MediaBox ${ancestor}>>` },
            { number: 3, body: '<</Type/Page/Parent 2 0 R/Resources<<>>/MediaBox[0 0 10 10]>>' },
            { number: 8, body: 'null' },
            { number: 9, body: '[0 0 40 40]' },
          ],
          trailer: '/Root 1 0 R',
        },
      ]).bytes,
    ).page(0);
    const removed = (): 'ValidationError' | ReadonlyArray<number> => {
      try {
        page.setBox('MediaBox', undefined);
      } catch (error: unknown) {
        if (error instanceof ValidationError) {
          return 'ValidationError';
        }
        throw error;
      }
      return page.boxes().MediaBox.rect;
    };
    expect([removed(), page.boxes().MediaBox.rect]).toStrictEqual([outcome, after]);
  });

  it('refuses a Rotate that is not a number, naming the page', () => {
    const page = load('/MediaBox[0 0 10 10]/Rotate/Ninety').page(0);
    expect(() => page.boxes()).toThrow(ParseError);
    expect(() => page.boxes()).toThrow(/the Rotate of page 3 0 R/u);
  });
});

const withResources = (parent: string, page: string, objects: ReadonlyArray<TestObject>, options: LoadOptions = {}): LoadedDocument =>
  loadDocument(
    buildPdf([
      {
        xref: 'classic',
        objects: [
          { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
          { number: 2, body: `<</Type/Pages/Kids[3 0 R]/Count 1${parent}>>` },
          { number: 3, body: `<</Type/Page/Parent 2 0 R/MediaBox[0 0 10 10]${page}>>` },
          ...objects,
        ],
        trailer: '/Root 1 0 R',
      },
    ]).bytes,
    options,
  );

// Pages 10 onwards; the first `split` name object 8 as their Resources and the rest object 9, both of which do not parse.
const sharing = (pages: number, split: number): Uint8Array =>
  buildPdf([
    {
      xref: 'classic',
      objects: [
        { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
        {
          number: 2,
          body: `<</Type/Pages/Kids[${Array.from({ length: pages }, (_, index) => `${String(10 + index)} 0 R`).join(' ')}]/Count ${String(pages)}>>`,
        },
        { number: 8, body: '<</A [ 1 2' },
        { number: 9, body: '<</B [ 3 4' },
        ...Array.from({ length: pages }, (_, index) => ({
          number: 10 + index,
          body: `<</Type/Page/Parent 2 0 R/MediaBox[0 0 10 10]/Resources ${index < split ? '8' : '9'} 0 R>>`,
        })),
      ],
      trailer: '/Root 1 0 R',
    },
  ]).bytes;

// Pages 10 onwards under the intermediate node 3, which inherits from the root 2 a Resources, object 9, that does not parse.
const inheriting = (pages: number): Uint8Array =>
  buildPdf([
    {
      xref: 'classic',
      objects: [
        { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
        { number: 2, body: `<</Type/Pages/Kids[3 0 R]/Count ${String(pages)}/Resources 9 0 R>>` },
        {
          number: 3,
          body: `<</Type/Pages/Parent 2 0 R/Kids[${Array.from({ length: pages }, (_, index) => `${String(10 + index)} 0 R`).join(' ')}]/Count ${String(pages)}>>`,
        },
        { number: 9, body: '<</A [ 1 2' },
        ...Array.from({ length: pages }, (_, index) => ({ number: 10 + index, body: '<</Type/Page/Parent 3 0 R/MediaBox[0 0 10 10]>>' })),
      ],
      trailer: '/Root 1 0 R',
    },
  ]).bytes;

// A page whose ArtBox and BleedBox are malformed, so reading them as well would throw.
const boxedPage = (extra: string) => load(`/MediaBox[0 0 100 70]/ArtBox[0 0 x]/BleedBox 5${extra}`).page(0);

describe('one page box', () => {
  it.each([
    { case: 'a TrimBox of its own', extra: '/CropBox[1 1 99 69]/TrimBox[3 3 97 67]', name: 'TrimBox', rect: [3, 3, 97, 67], explicit: true },
    { case: 'no TrimBox, from the CropBox', extra: '/CropBox[1 1 99 69]', name: 'TrimBox', rect: [1, 1, 99, 69], explicit: false },
    { case: 'no TrimBox and no CropBox, from the MediaBox', extra: '', name: 'TrimBox', rect: [0, 0, 100, 70], explicit: false },
    { case: 'no CropBox, from the MediaBox', extra: '', name: 'CropBox', rect: [0, 0, 100, 70], explicit: false },
    { case: 'the MediaBox', extra: '/CropBox[1 1 99 69]', name: 'MediaBox', rect: [0, 0, 100, 70], explicit: true },
  ] as const)('reads $case without reading the boxes it does not need', ({ extra, name, rect: expected, explicit }) => {
    expect(boxedPage(extra).box(name)).toStrictEqual({ rect: expected, explicit });
    expect(() => boxedPage(extra).boxes()).toThrow(ParseError);
  });

  it('reads a TrimBox of its own without reading a malformed CropBox', () => {
    expect(load('/MediaBox[0 0 100 70]/CropBox[0 0 x]/TrimBox[3 3 97 67]').page(0).box('TrimBox')).toStrictEqual({ rect: [3, 3, 97, 67], explicit: true });
  });

  it('reads a MediaBox from an ancestor', () => {
    const inherited = loadDocument(
      buildPdf([
        {
          xref: 'classic',
          objects: [
            { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
            { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1/MediaBox[0 0 40 30]>>' },
            { number: 3, body: '<</Type/Page/Parent 2 0 R/Resources<<>>/ArtBox[0 0 x]>>' },
          ],
          trailer: '/Root 1 0 R',
        },
      ]).bytes,
    ).page(0);
    expect(inherited.box('TrimBox')).toStrictEqual({ rect: [0, 0, 40, 30], explicit: false });
  });

  it.each([
    { case: 'none', extra: '', unit: 1 },
    { case: 'a UserUnit of 2.5', extra: '/UserUnit 2.5', unit: 2.5 },
  ])('reads the UserUnit when the page has $case', ({ extra, unit }) => {
    expect(boxedPage(extra).userUnit()).toBe(unit);
  });

  it('refuses a UserUnit that is no number', () => {
    expect(() => boxedPage('/UserUnit(x)').userUnit()).toThrow(ParseError);
  });
});

describe('page resources', () => {
  // ISO 32000-1:2008, 7.7.3.3, Table 30: Resources is a dictionary. A page whose Resources is damaged loads, and reading its resources throws.
  it.each([
    ['an integer', '', '/Resources 5', []],
    ['a reference to a string', '', '/Resources 9 0 R', [{ number: 9, body: '(text)' }]],
    ['a reference to an object that does not parse', '', '/Resources 9 0 R', [{ number: 9, body: '<</A [ 1 2' }]],
    ['inherited and does not parse', '/Resources 9 0 R', '', [{ number: 9, body: '<</A [ 1 2' }]],
  ])('loads a page whose Resources is %s, with no load warning, and refuses to read its resources', (_, parent, page, objects) => {
    const document = withResources(parent, page, objects);
    expect([document.pageCount, document.warnings.map(warning => warning.code)]).toStrictEqual([1, []]);
    expect(() => document.page(0).resources()).toThrow(ParseError);
  });

  // A generation mismatch is not damage: it throws at load unless generationMismatch is 'null'.
  it('refuses at load a page whose Resources refers to another generation, and reads it as absent with generationMismatch null', () => {
    const objects = [{ number: 9, body: '<<>>' }];
    expect(() => withResources('', '/Resources 9 1 R', objects)).toThrow(GenerationMismatchError);
    expect(withResources('', '/Resources 9 1 R', objects, { generationMismatch: 'null' }).warnings.map(warning => warning.code)).toStrictEqual([
      'generation-mismatch',
      'resources-missing',
    ]);
  });

  it('reads the own Resources of a page whose ancestor holds a Resources that does not parse', () => {
    const document = withResources('/Resources 9 0 R', '/Resources<</Font<<>>>>', [{ number: 9, body: '<</A [ 1 2' }]);
    expect([
      document.warnings.map(warning => warning.code),
      [...document.page(0).resources().entries()].map(([key]) => new TextDecoder().decode(key)),
    ]).toStrictEqual([[], ['Font']]);
  });

  it('still warns about a page whose Resources refers to a missing object', () => {
    const document = withResources('', '/Resources 9 0 R', []);
    expect(document.warnings.map(warning => warning.code)).toStrictEqual(['dangling-reference', 'resources-missing']);
  });

  it.each([
    [40, 0, [0, 1]],
    [40, 20, [1, 1]],
    [41, 20, [1, 1]],
  ])('parses each damaged Resources object once at load, for %i pages', (pages, split, parses) => {
    const bytes = sharing(pages, split);
    const parse = vi.spyOn(ObjectStore.prototype, 'parse');
    onTestFinished(() => {
      parse.mockRestore();
    });
    const document = loadDocument(bytes);
    expect([document.pageCount, [8, 9].map(number => parse.mock.calls.filter(([objectNumber]) => objectNumber === number).length)]).toStrictEqual([
      pages,
      parses,
    ]);
  });

  // The page tree nodes do not fit the parsed-object cache, so each read of one parses it again.
  it.each([40, 41])('reads each page tree node a fixed number of times at load when %i pages inherit a Resources that does not parse', pages => {
    const bytes = inheriting(pages);
    const parse = vi.spyOn(ObjectStore.prototype, 'parse');
    onTestFinished(() => {
      parse.mockRestore();
    });
    const document = loadDocument(bytes, { parsedObjectCacheBytes: 4096 });
    expect([document.pageCount, [2, 3, 9].map(number => parse.mock.calls.filter(([objectNumber]) => objectNumber === number).length)]).toStrictEqual([
      pages,
      [2, 2, 1],
    ]);
  });
});

describe('copies of page entries', () => {
  it('keeps the page tree reference independent of a returned reference', () => {
    const document = load('/MediaBox[1 2 10 20]', [{ number: 9, body: '<</Type/Page/MediaBox[3 4 30 40]>>' }]);
    const page = document.page(0);
    page.reference.objectNumber = 9;
    expect(page.boxes()).toStrictEqual({
      MediaBox: { rect: [1, 2, 10, 20], explicit: true },
      CropBox: { rect: [1, 2, 10, 20], explicit: false },
      BleedBox: { rect: [1, 2, 10, 20], explicit: false },
      TrimBox: { rect: [1, 2, 10, 20], explicit: false },
      ArtBox: { rect: [1, 2, 10, 20], explicit: false },
      rotate: 0,
      userUnit: 1,
    });
    expect(document.page(0).reference).toStrictEqual({ kind: 'reference', objectNumber: 3, generation: 0 });
  });

  it('returns a fresh copy of the LastModified date and the PieceInfo on every call', () => {
    const page = load('/MediaBox[0 0 10 10]/LastModified(D:20260101000000Z)/PieceInfo<</Example<</Private 1>>>>').page(0);
    const date = page.lastModified();
    const piece = page.pieceInfo();
    if (date?.kind === 'string') {
      date.bytes.fill(0x58);
    }
    if (piece?.kind === 'dictionary') {
      piece.entries.set(pdfName('Example').bytes, pdfInteger(1));
    }
    expect([page.lastModified(), page.pieceInfo()].map(value => objectText(value ?? { kind: 'null' }))).toStrictEqual([
      '(D:20260101000000Z)',
      '<</Example<</Private 1>>>>',
    ]);
  });

  it.each([
    ['LastModified', 'lastModified', 'date'],
    ['PieceInfo', 'pieceInfo', 'piece'],
  ] as const)('copies the bytes when %s refers to a stream', (key, accessor, data) => {
    const page = load(`/MediaBox[0 0 10 10]/${key} 9 0 R`, [{ number: 9, body: streamBody('/Name/Example', data) }]).page(0);
    const stream = page[accessor]();
    if (stream?.kind !== 'stream' || !isUint8Array(stream.data)) {
      throw new Error('expected a contiguous stream');
    }
    stream.data.fill(0x58);
    stream.dictionary.delete(pdfName('Name').bytes);
    const reread = page[accessor]();
    if (reread?.kind !== 'stream') {
      throw new Error('expected a stream');
    }
    expect([objectText(reread), reread.data]).toStrictEqual([`<</Name/Example/Length ${String(data.length)}>>`, new TextEncoder().encode(data)]);
  });
});
