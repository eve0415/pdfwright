import type { TestObject } from '../testing/pdfBuilder.ts';
import type { LoadedDocument, LoadOptions } from './loadDocument.ts';

import { describe, expect, it, onTestFinished, vi } from 'vitest';

import { GenerationMismatchError } from '../error/generationMismatchError.ts';
import { ParseError } from '../error/parseError.ts';
import { ValidationError } from '../error/validationError.ts';
import { mm } from '../length/length.ts';
import { pdfInteger, pdfName } from '../object/pdfObject.ts';
import { buildPdf } from '../testing/pdfBuilder.ts';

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

  // The structure stays intact, so a default save after an edit appends an update rather than rewriting the object stream that holds the damaged object.
  it('loads with no warning a page whose Resources in an object stream warns and then does not parse, and saves an edit to it', () => {
    const document = loadDocument(
      buildPdf([
        {
          xref: 'stream',
          objects: [
            { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
            { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
          ],
          objectStreams: [
            {
              number: 5,
              members: [
                { number: 3, body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 10 10]/Resources 9 0 R>>' },
                { number: 9, body: '<</A 1/A 2/B [ 1 2' },
              ],
            },
          ],
          trailer: '/Root 1 0 R',
        },
      ]).bytes,
    );
    expect([document.structure.status, document.warnings.map(warning => warning.code)]).toStrictEqual(['intact', []]);
    document.page(0).setBox('TrimBox', rect(mm(1), mm(1), mm(2), mm(2)));
    const saved = loadDocument(document.save().toBytes());
    expect(saved.page(0).boxes().TrimBox.rect).toStrictEqual(document.page(0).boxes().TrimBox.rect);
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
});
