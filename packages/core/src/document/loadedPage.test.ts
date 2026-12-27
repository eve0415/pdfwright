import type { PdfReference, ReadonlyPdfDictionary, ReadonlyPdfDirectObject } from '../object/pdfObject.ts';
import type { PdfObject, ReadonlyPdfObject } from '../object/publicObject.ts';
import type { TestObject } from '../testing/pdfBuilder.ts';
import type { LoadedDocument, LoadOptions } from './loadDocument.ts';
import type { ResourcesEntry } from './loadedPage.ts';

import { describe, expect, it, onTestFinished, vi } from 'vitest';

import { isUint8Array } from '../bytes/isUint8Array.ts';
import { GenerationMismatchError } from '../error/generationMismatchError.ts';
import { InvalidArgumentError } from '../error/invalidArgumentError.ts';
import { ParseError } from '../error/parseError.ts';
import { ValidationError } from '../error/validationError.ts';
import { mm } from '../length/length.ts';
import { pdfInteger, pdfName, pdfReference } from '../object/pdfObject.ts';
import { inOperation } from '../testing/inOperation.ts';
import { buildPdf, latin1Bytes, latin1Text, streamBody } from '../testing/pdfBuilder.ts';

import { internalsOf } from './documentInternals.ts';
import { loadDocument } from './loadDocument.ts';
import { numberValue, readPlacementBoxes } from './loadedPage.ts';
import { ObjectStore } from './objectStore.ts';
import { rect } from './rect.ts';
import { objectText, streamBytes } from './testing/inspectSaved.ts';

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
  // A TextDecoder labeled latin1 reads windows-1252, in which 82 is U+201A.
  it('quotes a token that is no number one character a byte', () => {
    const token = { kind: 'invalid', bytes: Uint8Array.of(0x31, 0x82), reason: 'malformed-number' } as const;
    expect(() => numberValue(token, 'MediaBox[0]')).toThrow(ParseError);
    expect(() => numberValue(token, 'MediaBox[0]')).toThrow('the token 1\u0082');
  });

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

  it('reads the boxes of a placement sharing nothing with the page tree or with each other', () => {
    const internals = internalsOf(inTree('', ''));
    const [entry] = internals?.pages ?? [];
    if (internals === undefined || entry === undefined) {
      throw new Error('the document has no page');
    }
    const { box, mediaBox } = inOperation(() => readPlacementBoxes('MediaBox')(internals.objects, entry));
    const expected = { rect: [0, 0, 140, 100], explicit: true, inheritedFrom: pdfReference(2, 0) };
    expect([box, mediaBox]).toStrictEqual([expected, expected]);
    const nodes = [box.inheritedFrom, mediaBox.inheritedFrom, entry.parent?.reference];
    expect([new Set(nodes).size, new Set([box.rect, mediaBox.rect]).size]).toStrictEqual([3, 2]);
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

// A one-page document whose page tree root holds `tree` beside a MediaBox of 0 0 140 100, and whose page holds `page`.
const inTree = (tree: string, page: string): LoadedDocument =>
  loadDocument(
    buildPdf([
      {
        xref: 'classic',
        objects: [
          { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
          { number: 2, body: `<</Type/Pages/Kids[3 0 R]/Count 1/MediaBox[0 0 140 100]${tree}>>` },
          { number: 3, body: `<</Type/Page/Parent 2 0 R/Resources<<>>${page}>>` },
        ],
        trailer: '/Root 1 0 R',
      },
    ]).bytes,
  );

// PDF numbers have no exponent (ISO 32000-1:2008, 7.3.3), so 1e300 is written as its 301 digits; UserUnit 1e8 then puts a right edge at 1.7e300 at 1.7e308 and one at 2e300 past the largest finite number.
const farPage = (right: string, rotate: number) =>
  inTree('', `/MediaBox[1${'0'.repeat(300)}.0 0 ${right}.0 1]/UserUnit 100000000/Rotate ${String(rotate)}`).page(0);

describe('page geometry', () => {
  // ISO 32000-1:2008, 14.11.2: the CropBox is clipped to the MediaBox; 7.7.3.4: Rotate is inherited from the page tree; Table 30: UserUnit scales the size.
  it('reads the CropBox clipped to the MediaBox, Rotate inherited from the page tree and the UserUnit, without reading a malformed ArtBox or TrimBox', () => {
    const page = inTree('/Rotate 90', '/CropBox[-5 9 100 88]/ArtBox[0 0 x]/TrimBox 5/UserUnit 2').page(0);
    const expected = { bbox: [0, 9, 100, 88], rotate: 90, userUnit: 2, width: 158, height: 200, matrix: [0, -2, 2, 0, -18, 200] };
    expect([page.geometry(), page.geometry('CropBox')]).toStrictEqual([expected, expected]);
    expect(() => page.boxes()).toThrow(ParseError);
  });

  it.each([
    ['MediaBox', { bbox: [0, 0, 140, 100], rotate: 0, userUnit: 1, width: 140, height: 100, matrix: [1, 0, 0, 1, 0, 0] }],
    ['TrimBox', { bbox: [3, 4, 97, 66], rotate: 0, userUnit: 1, width: 94, height: 62, matrix: [1, 0, 0, 1, -3, -4] }],
    ['BleedBox', { bbox: [1, 2, 99, 68], rotate: 0, userUnit: 1, width: 98, height: 66, matrix: [1, 0, 0, 1, -1, -2] }],
  ] as const)('reads the %s', (box, expected) => {
    expect(inTree('', '/CropBox[1 2 99 68]/TrimBox[3 4 97 66]/ArtBox[0 0 x]').page(0).geometry(box)).toStrictEqual(expected);
  });

  it.each([
    [-90, [270, 100, 140]],
    [450, [90, 100, 140]],
    [180, [180, 140, 100]],
  ])('normalises Rotate %i to a clockwise turn within one revolution', (rotate, expected) => {
    const geometry = inTree(`/Rotate ${String(rotate)}`, '')
      .page(0)
      .geometry();
    expect([geometry.rotate, geometry.width, geometry.height]).toStrictEqual(expected);
  });

  // ISO 32000-1:2008, Table 30: the CropBox [10 20 90 60] turned clockwise by Rotate, moved to the origin and scaled by UserUnit 2; under Rotate 90 its upper left corner (10, 60) lands on the upper right corner (80, 160).
  it.each([
    [0, [2, 0, 0, 2, -20, -40]],
    [90, [0, -2, 2, 0, -40, 180]],
    [180, [-2, 0, 0, -2, 180, 120]],
    [270, [0, 2, -2, 0, 120, -20]],
  ] as const)('returns the frozen matrix mapping the unrotated page to the box turned by Rotate %i', (rotate, matrix) => {
    const geometry = inTree(`/Rotate ${String(rotate)}`, '/CropBox[10 20 90 60]/UserUnit 2')
      .page(0)
      .geometry();
    expect(geometry.matrix).toStrictEqual(matrix);
    expect(Object.isFrozen(geometry.matrix)).toBe(true);
  });

  it.each([45, 91])('refuses Rotate %i, which is not a multiple of 90', rotate => {
    const page = inTree(`/Rotate ${String(rotate)}`, '').page(0);
    expect(() => page.geometry()).toThrow(ParseError);
    expect(() => page.geometry()).toThrow(expect.objectContaining({ reason: 'page-rotate' }));
  });

  // An unknown name would otherwise read whatever the page dictionary holds under that key, here a box of its own.
  it('refuses a box that is not one of the five page boundaries and reads the ArtBox', () => {
    const page = inTree('', '/CropBox[1 2 99 68]/ArtBox[2 3 98 67]/CroupBox[1 1 5 5]').page(0);
    const croup = () =>
      // @ts-expect-error -- a caller without type checking can pass any value.
      page.geometry('CroupBox');
    expect(croup).toThrow(InvalidArgumentError);
    expect(croup).toThrow(expect.objectContaining({ reason: 'page-box-name', argument: 'box' }));
    expect(page.geometry('ArtBox')).toStrictEqual({ bbox: [2, 3, 98, 67], rotate: 0, userUnit: 1, width: 96, height: 64, matrix: [1, 0, 0, 1, -2, -3] });
  });

  // The CropBox meets the MediaBox along its right side at x 140, so it has no area inside it; one point further in, it has.
  it('refuses a CropBox with no area inside the MediaBox and reads one a point wide', () => {
    const refused = inTree('', '/CropBox[140 0 200 50]').page(0);
    expect(() => refused.geometry()).toThrow(ValidationError);
    expect(() => refused.geometry()).toThrow(expect.objectContaining({ reason: 'page-box-empty' }));
    expect(inTree('', '/CropBox[139 0 200 50]').page(0).geometry()).toStrictEqual({
      bbox: [139, 0, 140, 50],
      rotate: 0,
      userUnit: 1,
      width: 1,
      height: 50,
      matrix: [1, 0, 0, 1, -139, 0],
    });
  });

  it('returns the matrix of a box whose right edge scaled by the UserUnit is just finite, and refuses one whose edge is not', () => {
    expect(farPage(`17${'0'.repeat(299)}`, 180).geometry()).toStrictEqual({
      bbox: [1e300, 0, 1.7e300, 1],
      rotate: 180,
      userUnit: 1e8,
      width: 7e307,
      height: 1e8,
      matrix: [-1e8, 0, 0, -1e8, 1.7000000000000001e308, 1e8],
    });
    expect(() => farPage(`2${'0'.repeat(300)}`, 180).geometry()).toThrow(ParseError);
  });

  // The box is 1e308 wide under every Rotate; only Rotate 90 and 180 translate by its right edge, which overflows.
  it.each([
    [0, [1e8, 0, 0, 1e8, -1e308, 0]],
    [270, [0, 1e8, -1e8, 0, 1e8, -1e308]],
  ] as const)('returns the finite matrix of a box 1e308 wide under Rotate %i', (rotate, matrix) => {
    expect(farPage(`2${'0'.repeat(300)}`, rotate).geometry().matrix).toStrictEqual(matrix);
  });

  it.each([90, 180])('refuses the same box under Rotate %i, whose matrix is not finite', rotate => {
    expect(() => farPage(`2${'0'.repeat(300)}`, rotate).geometry()).toThrow(ParseError);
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

  // Node 3 alone costs more than the parsed-object cache, so the load holds it and parses it once; node 2 fits, but the pages read after it push it out, so it is parsed again.
  it.each([40, 41])('reads each page tree node a fixed number of times at load when %i pages inherit a Resources that does not parse', pages => {
    const bytes = inheriting(pages);
    const parse = vi.spyOn(ObjectStore.prototype, 'parse');
    onTestFinished(() => {
      parse.mockRestore();
    });
    const document = loadDocument(bytes, { parsedObjectCacheBytes: 4096 });
    expect([document.pageCount, [2, 3, 9].map(number => parse.mock.calls.filter(([objectNumber]) => objectNumber === number).length)]).toStrictEqual([
      pages,
      [2, 1, 1],
    ]);
  });
});

// Objects 9 to 13 hold one value of each kind that addResource takes, and object 12's array refers to object 9.
const resourceValues: ReadonlyArray<TestObject> = [
  { number: 9, body: '0.25' },
  { number: 10, body: '(Spot)' },
  { number: 11, body: '<</A<</B[1 2]>>/C/D>>' },
  { number: 12, body: '[/Separation/Spot/DeviceCMYK 9 0 R]' },
  { number: 13, body: streamBody('/Subtype/Form', 'q Q') },
];

// The Properties resource a saved file names, followed through a reference, as text with any stream data after it.
const savedResource = (bytes: Uint8Array, name: Uint8Array): string => {
  const document = loadDocument(bytes);
  const category = document.page(0).resources().get(pdfName('Properties').bytes);
  const entry = category?.kind === 'dictionary' ? category.entries.get(name) : undefined;
  const value = entry?.kind === 'reference' ? document.get(entry) : entry;
  if (value === undefined) {
    throw new Error('the saved page names no such resource');
  }
  return value.kind === 'stream' ? `${objectText(value)} ${latin1Text(streamBytes(value))}` : objectText(value);
};

// A dictionary over a Map, implementing the public ReadonlyPdfDictionary (object/pdfObject.ts:61-66) so that it holds values from read without copying them.
class MapEntries implements ReadonlyPdfDictionary {
  readonly #map: ReadonlyMap<string, readonly [Uint8Array, ReadonlyPdfDirectObject]>;
  constructor(pairs: ReadonlyArray<readonly [string, ReadonlyPdfDirectObject]>) {
    this.#map = new Map(pairs.map(([key, value]) => [key, [latin1Bytes(key), value] as const]));
  }
  get(nameBytes: Uint8Array): ReadonlyPdfDirectObject | undefined {
    return this.#map.get(latin1Text(nameBytes))?.[1];
  }
  has(nameBytes: Uint8Array): boolean {
    return this.#map.has(latin1Text(nameBytes));
  }
  get size(): number {
    return this.#map.size;
  }
  entries(): IterableIterator<readonly [Uint8Array, ReadonlyPdfDirectObject]> {
    return this.#map.values();
  }
}

const directValue = (value: PdfObject | ReadonlyPdfObject): ReadonlyPdfDirectObject => {
  if (value.kind === 'stream') {
    throw new Error('the fixture holds a direct value');
  }
  return value;
};

type Take = (reference: PdfReference) => PdfObject | ReadonlyPdfObject;

describe('adding a resource', () => {
  it.each<readonly [string, (take: Take) => PdfObject | ReadonlyPdfObject, string]>([
    ['a real', take => take(pdfReference(9, 0)), '0.25'],
    ['a string', take => take(pdfReference(10, 0)), '(Spot)'],
    ['a nested dictionary', take => take(pdfReference(11, 0)), '<</A<</B[1 2]>>/C/D>>'],
    ['an array', take => take(pdfReference(12, 0)), '[/Separation /Spot /DeviceCMYK 9 0 R]'],
    ['a stream', take => take(pdfReference(13, 0)), '<</Subtype/Form/Length 3>> q Q'],
    [
      "a caller's ReadonlyPdfDictionary of values",
      take => ({
        kind: 'dictionary',
        entries: new MapEntries([
          ['S', directValue(take(pdfReference(12, 0)))],
          ['T', directValue(take(pdfReference(11, 0)))],
        ]),
      }),
      '<</S[/Separation /Spot /DeviceCMYK 9 0 R]/T<</A<</B[1 2]>>/C/D>>>>',
    ],
  ])('saves %s borrowed from read as it saves the same value from get', (_, value, saved) => {
    const borrowing = load('', resourceValues);
    const owning = load('', resourceValues);
    const borrowedName = borrowing.page(0).addResource(
      'Properties',
      value(reference => borrowing.read(reference)),
    );
    const ownedName = owning.page(0).addResource(
      'Properties',
      value(reference => owning.get(reference)),
    );
    const bytes = borrowing.save().toBytes();
    expect([latin1Text(borrowedName), savedResource(bytes, borrowedName), bytes]).toStrictEqual([latin1Text(ownedName), saved, owning.save().toBytes()]);
  });

  it('keeps the value it was given when the caller changes that value afterwards', () => {
    const changed = load('', resourceValues);
    const unchanged = load('', resourceValues);
    const value = changed.get(pdfReference(11, 0));
    changed.page(0).addResource('Properties', value);
    unchanged.page(0).addResource('Properties', unchanged.get(pdfReference(11, 0)));
    if (value.kind !== 'dictionary') {
      throw new Error('expected a dictionary');
    }
    value.entries.set(pdfName('C').bytes, pdfInteger(5));
    const inner = value.entries.get(pdfName('A').bytes);
    if (inner?.kind === 'dictionary') {
      inner.entries.delete(pdfName('B').bytes);
    }
    expect(changed.save().toBytes()).toStrictEqual(unchanged.save().toBytes());
  });
});

// A page 3 under the page tree node 4, under the root 2, which holds Resources 9 0 R; node 4 holds `middle` and the page `page`; objects 5 and 9 are resource dictionaries.
const twoLevels = (middle: string, page: string): LoadedDocument =>
  loadDocument(
    buildPdf([
      {
        xref: 'classic',
        objects: [
          { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
          { number: 2, body: '<</Type/Pages/Kids[4 0 R]/Count 1/MediaBox[0 0 10 10]/Resources 9 0 R>>' },
          { number: 4, body: `<</Type/Pages/Parent 2 0 R/Kids[3 0 R]/Count 1${middle}>>` },
          { number: 3, body: `<</Type/Page/Parent 4 0 R${page}>>` },
          { number: 5, body: '<</Font<<>>>>' },
          { number: 9, body: '<</XObject<<>>>>' },
        ],
        trailer: '/Root 1 0 R',
      },
    ]).bytes,
  );

const keysOf = (value: ReadonlyPdfDirectObject | undefined): ReadonlyArray<string> | undefined =>
  value?.kind === 'dictionary' ? [...value.entries.entries()].map(([key]) => new TextDecoder().decode(key)) : undefined;

// ISO 32000-1:2008, 7.7.3.4 and Table 30: Resources is inherited from the nearest page tree node that holds it.
describe('the Resources entry of a page', () => {
  it.each([
    ['the nearest page tree node', '/Resources 5 0 R', '', { value: pdfReference(5, 0), inheritedFrom: pdfReference(4, 0) }],
    ['the root, past a node without one', '', '', { value: pdfReference(9, 0), inheritedFrom: pdfReference(2, 0) }],
    [
      'the nearest node, past a page Resources that refers to a missing object',
      '/Resources 5 0 R',
      '/Resources 8 0 R',
      { value: pdfReference(5, 0), inheritedFrom: pdfReference(4, 0) },
    ],
    ['the page itself, as an indirect object', '/Resources 5 0 R', '/Resources 9 0 R', { value: pdfReference(9, 0) }],
    ['the page itself, as an integer the entry should not be', '/Resources 5 0 R', '/Resources 7', { value: pdfInteger(7) }],
  ])('reads the entry as written when it comes from %s', (_, middle, page, expected) => {
    expect(twoLevels(middle, page).page(0).resourcesEntry()).toStrictEqual(expected);
  });

  it('reads a direct Resources of the page itself as the dictionary written there', () => {
    const entry = twoLevels('/Resources 5 0 R', '/Resources<</ColorSpace<<>>>>').page(0).resourcesEntry();
    expect([Object.keys(entry), keysOf(entry.value)]).toStrictEqual([['value'], ['ColorSpace']]);
  });

  it('reads no value for a page with no Resources on itself or an ancestor', () => {
    expect(withResources('', '', []).page(0).resourcesEntry()).toStrictEqual({ value: undefined });
  });

  // ISO 32000-1:2008, 7.3.10: whether a reference names null decides whether the entry is present, so the object it names is parsed, and an object that does not parse is refused where it lies.
  it.each([
    ['its own', '', '/Resources 9 0 R'],
    ['an inherited', '/Resources 9 0 R', ''],
  ])('refuses %s Resources that refers to an object that does not parse, at that object', (_, parent, page) => {
    const pdf = buildPdf([
      {
        xref: 'classic',
        objects: [
          { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
          { number: 2, body: `<</Type/Pages/Kids[3 0 R]/Count 1${parent}>>` },
          { number: 3, body: `<</Type/Page/Parent 2 0 R/MediaBox[0 0 10 10]${page}>>` },
          { number: 9, body: '<</A [ 1 2' },
          { number: 10, body: 'null' },
        ],
        trailer: '/Root 1 0 R',
      },
    ]);
    const read = (): ResourcesEntry => loadDocument(pdf.bytes).page(0).resourcesEntry();
    expect(read).toThrow(ParseError);
    // The offset lies in object 9, from its first byte up to object 10.
    const offset = ((): number | undefined => {
      try {
        read();
      } catch (error: unknown) {
        return error instanceof ParseError ? error.offset : undefined;
      }
      return undefined;
    })();
    expect([offset !== undefined && offset >= (pdf.offsets.get(9) ?? 0), offset !== undefined && offset < (pdf.offsets.get(10) ?? 0)]).toStrictEqual([
      true,
      true,
    ]);
  });

  it('returns a fresh reference to the node it is inherited from', () => {
    const page = twoLevels('/Resources 5 0 R', '').page(0);
    const first = page.resourcesEntry().inheritedFrom;
    if (first !== undefined) {
      first.objectNumber = 9;
    }
    expect(page.resourcesEntry().inheritedFrom).toStrictEqual(pdfReference(4, 0));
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
