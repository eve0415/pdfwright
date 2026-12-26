import type { TestObject } from '../testing/pdfBuilder.ts';
import type { LoadedDocument } from './loadDocument.ts';
import type { BoxName, LoadedPage } from './loadedPage.ts';

import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { ParseError } from '../error/parseError.ts';
import { ValidationError } from '../error/validationError.ts';
import { formatLength, pt } from '../length/length.ts';
import { pdfArray, pdfDictionary, pdfInteger, pdfName, pdfReal, pdfReference } from '../object/pdfObject.ts';
import { buildPdf, latin1Text } from '../testing/pdfBuilder.ts';

import { loadDocument } from './loadDocument.ts';
import { rect } from './rect.ts';

const loadPage = (media: 'own' | 'inherited' | 'indirect' = 'own', boxes = '') => {
  const objects: Array<TestObject> = [
    { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
    { number: 2, body: `<</Type/Pages/Kids[3 0 R]/Count 1${media === 'inherited' ? '/MediaBox[0 0 100.6 100.6]' : ''}>>` },
    {
      number: 3,
      body: `<</Type/Page/Parent 2 0 R/Resources<<>>${media === 'own' ? '/MediaBox[0 0 100.6 100.6]' : ''}${media === 'indirect' ? '/MediaBox 4 0 R' : ''}${boxes}>>`,
    },
  ];
  if (media === 'indirect') {
    objects.push({ number: 4, body: '[0 0 5 0 R 5 0 R]' }, { number: 5, body: '100.6' });
  }
  return loadDocument(buildPdf([{ xref: 'classic', objects, trailer: '/Root 1 0 R' }]).bytes);
};

// The page of `loadPage` with an indirect MediaBox, saved and loaded again under `generationMismatch`, given a BleedBox that names generation 1 of a set object of generation 0: object 4, the MediaBox array, as the box itself, or object 5, one of its coordinates, as the last coordinate.
const bleedBoxNamingAnotherGeneration = (generationMismatch: 'error' | 'null', named: 'box' | 'coordinate') => {
  const document = loadDocument(loadPage('indirect').save({ mode: 'full' }).chunks, { generationMismatch });
  const number = named === 'box' ? 4 : 5;
  document.set(pdfReference(number, 0), named === 'box' ? pdfArray([pdfInteger(0), pdfInteger(0), pdfInteger(50), pdfInteger(50)]) : pdfInteger(50));
  const mismatched = pdfReference(number, 1);
  const page = document.get(document.page(0).reference);
  if (page.kind !== 'dictionary') {
    throw new TypeError('expected a page dictionary');
  }
  page.entries.set(pdfName('BleedBox').bytes, named === 'box' ? mismatched : pdfArray([pdfInteger(0), pdfInteger(0), pdfInteger(50), mismatched]));
  document.set(document.page(0).reference, page);
  const location = document.objectLocation(pdfReference(number, 0));
  return { document, number, offset: location.kind === 'file' ? location.offset : undefined };
};

const boxNames: ReadonlyArray<BoxName> = ['MediaBox', 'CropBox', 'BleedBox', 'TrimBox', 'ArtBox'];

// Pages 3, 4 and 5 under page tree node 2, which holds `node`, or, when `nested`, under node 7, which sits under node 2; each page holds `page`, page 4 `second` too, and object 6, when given, holds `six`. The document keeps no parsed object, so a save parses again every object it reads and reports it to `reads`.
const threePages = ({
  node = '',
  page = '/MediaBox[0 0 100 100]',
  second = '',
  six,
  nested = false,
}: {
  node?: string;
  page?: string;
  second?: string;
  six?: string;
  nested?: boolean;
}) => {
  const parent = nested ? 7 : 2;
  const objects: Array<TestObject> = [
    { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
    { number: 2, body: `<</Type/Pages/Kids[${nested ? '7 0 R' : '3 0 R 4 0 R 5 0 R'}]/Count 3${node}>>` },
    ...[3, 4, 5].map(number => ({ number, body: `<</Type/Page/Parent ${String(parent)} 0 R/Resources<<>>${page}${number === 4 ? second : ''}>>` })),
  ];
  if (nested) {
    objects.push({ number: 7, body: '<</Type/Pages/Parent 2 0 R/Kids[3 0 R 4 0 R 5 0 R]/Count 3>>' });
  }
  if (six !== undefined) {
    objects.push({ number: 6, body: six });
  }
  const reads: Array<number> = [];
  const document = loadDocument(buildPdf([{ xref: 'classic', objects, trailer: '/Root 1 0 R' }]).bytes, {
    parsedObjectCacheBytes: 0,
    beforeRead: read => {
      reads.push(read.objectNumber);
    },
  });
  return { document, reads };
};

const corners = (values: ReadonlyArray<number>) => pdfArray(values.map(value => pdfInteger(value)));

// The code and object of the warning a save gives for a page.
const outside = (page: number): readonly [string, number] => ['page-box-outside-media-box', page];

const setNodeBox = (document: LoadedDocument, name: BoxName, values: ReadonlyArray<number>) => {
  const node = document.get(pdfReference(2, 0));
  if (node.kind !== 'dictionary') {
    throw new Error('expected the page tree node to be a dictionary');
  }
  node.entries.set(pdfName(name).bytes, corners(values));
  document.set(pdfReference(2, 0), pdfDictionary(node.entries));
};

// Page 4 names its box through object 6, which the edit changes: a MediaBox loses its area, and any other box grows past the MediaBox of 100 by 100.
const indirectBoxReach = (name: BoxName) =>
  name === 'MediaBox'
    ? {
        reach: 'an indirect MediaBox array',
        pages: { node: '/MediaBox[0 0 100 100]', page: '', second: '/MediaBox 6 0 R', six: '[0 0 100 100]' },
        edit: (document: LoadedDocument) => {
          document.set(pdfReference(6, 0), corners([0, 0, 0, 100]));
        },
        message: /MediaBox has zero area/u,
      }
    : {
        reach: `an indirect ${name} array`,
        pages: { second: `/${name} 6 0 R`, six: '[0 0 50 50]' },
        edit: (document: LoadedDocument) => {
          document.set(pdfReference(6, 0), corners([0, 0, 150, 150]));
        },
        message: new RegExp(`${name} extends beyond the MediaBox`, 'u'),
      };

describe.each(['incremental', 'full'] as const)('%s page box saves', mode => {
  it.each(['own', 'inherited', 'indirect'] as const)('checks a rounded TrimBox against the preserved %s MediaBox', media => {
    const document = loadPage(media);
    document.page(0).setBox('TrimBox', rect(pt(0.2), pt(0.2), pt(100.6), pt(100.6)));
    expect(() => document.save({ mode, fractionDigits: 0 })).toThrow(ValidationError);
    expect(() => document.save({ mode, fractionDigits: 0 })).toThrow(/extends beyond the MediaBox/u);
    const saved = document.save({ mode, fractionDigits: 1 });
    const reloaded = loadDocument(saved.chunks);
    expect(reloaded.page(0).boxes()).toMatchObject({
      MediaBox: { rect: [0, 0, 100.6, 100.6] },
      TrimBox: { rect: [0.2, 0.2, 100.6, 100.6] },
    });
  });

  // A low-level delete is not validated: ISO 32000-1:2008, 7.3.10 reads a reference to an undefined object as null, so the page keeps a MediaBox entry that reads as no box.
  it('saves a page whose indirect MediaBox object was deleted, leaving the reference to read as null', () => {
    const document = loadPage('indirect');
    document.delete(pdfReference(4, 0));
    const reloaded = loadDocument(document.save({ mode }).chunks);
    const page = reloaded.get(reloaded.page(0).reference);
    expect([page.kind === 'dictionary' ? page.entries.get(pdfName('MediaBox').bytes) : page, reloaded.get(pdfReference(4, 0))]).toStrictEqual([
      pdfReference(4, 0),
      { kind: 'null' },
    ]);
    expect(() => reloaded.page(0).boxes()).toThrow(ParseError);
  });

  it('applies the generation policy to a box that names another generation of a set object', () => {
    const strict = bleedBoxNamingAnotherGeneration('error', 'box');
    expect(() => strict.document.save({ mode })).toThrow(expect.objectContaining({ name: 'ParseError', reason: 'generation-mismatch', offset: strict.offset }));
    const tolerant = bleedBoxNamingAnotherGeneration('null', 'box');
    tolerant.document.save({ mode });
    expect(tolerant.document.warnings.map(warning => [warning.code, warning.objectNumber])).toStrictEqual([['generation-mismatch', tolerant.number]]);
  });

  // A box the source page does not have is read only as the save writes it, so its coordinates are read through the written objects.
  it('applies the generation policy to a new box coordinate that names another generation of a set object', () => {
    const strict = bleedBoxNamingAnotherGeneration('error', 'coordinate');
    expect(() => strict.document.save({ mode })).toThrow(expect.objectContaining({ name: 'ParseError', reason: 'generation-mismatch', offset: strict.offset }));
    const tolerant = bleedBoxNamingAnotherGeneration('null', 'coordinate');
    expect(() => tolerant.document.save({ mode })).toThrow(ParseError);
    expect(tolerant.document.warnings.map(warning => [warning.code, warning.objectNumber])).toStrictEqual([['generation-mismatch', tolerant.number]]);
  });

  // ISO 32000-1:2008, 7.3.10: the BleedBox names an object the file does not hold and reads as null; an object added afterwards takes its number at generation 0, so the reference still names no object.
  it('saves a page whose BleedBox names another generation of an object added after loading, and keeps its boxes', () => {
    const pdf = buildPdf([
      {
        xref: 'classic',
        objects: [
          { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
          { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
          { number: 3, body: '<</Type/Page/Parent 2 0 R/Resources<<>>/MediaBox[0 0 100 100]/BleedBox 10 1 R>>' },
          { number: 9, body: '(nine)' },
        ],
        trailer: '/Root 1 0 R',
      },
    ]);
    const document = loadDocument(pdf.bytes);
    const before = document.page(0).boxes();
    const box = pdfArray([pdfInteger(0), pdfInteger(0), pdfInteger(5), pdfInteger(5)]);
    const added = document.object(box);
    const saved = loadDocument(document.save({ mode }).toBytes());
    expect([added.objectNumber, document.page(0).boxes(), saved.get(added)]).toStrictEqual([10, before, box]);
  });

  // The edit reaches the box of page 4 through an object other than the page and its page tree node, or through the node; page 4 itself is not edited.
  it.each([
    ...boxNames.map(name => indirectBoxReach(name)),
    {
      reach: 'an indirect box coordinate',
      pages: { second: '/TrimBox[0 0 6 0 R 50]', six: '50' },
      edit: (document: LoadedDocument) => {
        document.set(pdfReference(6, 0), pdfInteger(150));
      },
      message: /TrimBox extends beyond the MediaBox/u,
    },
    {
      reach: 'an added object under the number a box names',
      pages: { second: '/TrimBox 6 0 R' },
      edit: (document: LoadedDocument) => {
        expect(document.object(corners([0, 0, 150, 150]))).toStrictEqual(pdfReference(6, 0));
      },
      message: /TrimBox extends beyond the MediaBox/u,
    },
    {
      reach: 'an indirect MediaBox the page tree node holds',
      pages: { node: '/MediaBox 6 0 R', page: '', six: '[0 0 100 100]' },
      edit: (document: LoadedDocument) => {
        document.set(pdfReference(6, 0), corners([0, 0, 0, 100]));
      },
      message: /MediaBox has zero area/u,
    },
    // Node 7 and the pages hold no box, so only the flag accumulated from node 2 down marks the pages as reached through an indirect box.
    {
      reach: 'an indirect MediaBox held two page tree levels up',
      pages: { nested: true, node: '/MediaBox 6 0 R', page: '', six: '[0 0 100 100]' },
      edit: (document: LoadedDocument) => {
        document.set(pdfReference(6, 0), corners([0, 0, 0, 100]));
      },
      message: /MediaBox has zero area/u,
    },
    {
      reach: 'an edited page tree node',
      pages: { node: '/MediaBox[0 0 100 100]', page: '' },
      edit: (document: LoadedDocument) => {
        setNodeBox(document, 'MediaBox', [0, 0, 0, 100]);
      },
      message: /MediaBox has zero area/u,
    },
    // Page 3, checked first, takes the edited CropBox inside its MediaBox; page 4, under the same node 7, takes it past its own smaller MediaBox.
    {
      reach: 'an edited page tree node two levels up',
      pages: { nested: true, node: '/MediaBox[0 0 100 100]/CropBox[0 0 80 80]', page: '', second: '/MediaBox[0 0 50 50]' },
      edit: (document: LoadedDocument) => {
        setNodeBox(document, 'CropBox', [0, 0, 90, 90]);
      },
      message: /CropBox extends beyond the MediaBox/u,
    },
  ])('checks a box that $reach changes on a page the edit does not name', ({ pages, edit, message }) => {
    const { document } = threePages(pages);
    edit(document);
    expect(() => document.save({ mode })).toThrow(ValidationError);
    expect(() => document.save({ mode })).toThrow(message);
  });

  it.each(boxNames)('rejects a %s that loses its area at the save precision', name => {
    const document = loadPage();
    document.page(0).setBox(name, rect(pt(0.2), pt(0.2), pt(0.4), pt(0.4)));
    expect(() => document.save({ mode, fractionDigits: 0 })).toThrow(ValidationError);
    expect(() => document.save({ mode, fractionDigits: 0 })).toThrow(/zero area/u);
  });

  // ISO 32000-1:2008, 7.7.3.4: a page without a CropBox of its own has that of the nearest ancestor that gives one.
  it.each([
    { own: '[0 0 70 70]', trim: '', removed: true, boxes: 'the CropBox it now inherits' },
    { own: '[0 0 70 70]', trim: '/TrimBox[0 0 85 85]', removed: true, boxes: 'its unchanged TrimBox and the CropBox it now inherits' },
    { own: '[0 0 90 90]', trim: '', removed: true, boxes: 'its unchanged CropBox' },
    { own: undefined, trim: '', removed: false, boxes: 'its unchanged CropBox' },
  ])('says whether the CropBox left outside is the one the page had, for an own $own', ({ own, trim, removed, boxes }) => {
    const document = loadDocument(
      buildPdf([
        {
          xref: 'classic',
          objects: [
            { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
            { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1/CropBox[0 0 90 90]>>' },
            { number: 3, body: `<</Type/Page/Parent 2 0 R/MediaBox[0 0 100 100]${own === undefined ? '' : `/CropBox${own}`}${trim}>>` },
          ],
          trailer: '/Root 1 0 R',
        },
      ]).bytes,
    );
    if (removed) {
      const page = document.get(pdfReference(3, 0));
      if (page.kind !== 'dictionary') {
        throw new Error('the page is a dictionary');
      }
      page.entries.delete(pdfName('CropBox').bytes);
      document.set(pdfReference(3, 0), page);
    }
    document.page(0).setBox('MediaBox', rect(pt(0), pt(0), pt(80), pt(80)));
    const saved = document.save({ mode });
    expect([saved.warnings.map(({ detail }) => detail), loadDocument(saved.chunks).page(0).boxes().CropBox.rect]).toStrictEqual([
      [`the changed MediaBox of page 3 leaves ${boxes} extending beyond it`],
      [0, 0, 90, 90],
    ]);
  });

  it('preserves a TrimBox when the changed MediaBox shrinks after rounding', () => {
    const document = loadPage('own', '/TrimBox[0.2 0.2 100.2 100.2]');
    document.page(0).setBox('MediaBox', rect(pt(0), pt(0), pt(100.4), pt(100.4)));
    const saved = document.save({ mode, fractionDigits: 0 });
    const reloaded = loadDocument(saved.chunks);
    expect(reloaded.page(0).boxes().MediaBox.rect).toStrictEqual([0, 0, 100, 100]);
    expect(reloaded.page(0).boxes().TrimBox.rect).toStrictEqual([0.2, 0.2, 100.2, 100.2]);
    expect(saved.warnings.map(({ code, objectNumber }) => [code, objectNumber])).toStrictEqual([['page-box-outside-media-box', 3]]);
  });

  // The source's MediaBox is [0 0 100.6 100.6]; each other box ends at another edge, so that each side and the source's own box decide.
  it.each([
    { name: 'its right side', media: [0, 0, 80, 100.6], boxes: 'TrimBox' },
    { name: 'its top', media: [0, 0, 100.6, 70], boxes: 'BleedBox, TrimBox' },
    { name: 'its left side', media: [10, 0, 100.6, 100.6], boxes: 'CropBox, TrimBox' },
    { name: 'its bottom', media: [0, 10, 100.6, 100.6], boxes: 'CropBox, BleedBox' },
    { name: 'no side', media: [5, 5, 90, 85], boxes: undefined },
  ])('warns of the unchanged boxes a MediaBox moved past $name leaves outside, and not of one that lay outside already', ({ media, boxes }) => {
    const document = loadPage('own', '/CropBox[5 5 50 50]/BleedBox[20 5 60 80]/TrimBox[5 20 90 85]/ArtBox[20 20 110 60]');
    const [left = 0, bottom = 0, right = 0, top = 0] = media;
    document.page(0).setBox('MediaBox', rect(pt(left), pt(bottom), pt(right), pt(top)));
    const { warnings } = document.save({ mode });
    expect(warnings).toStrictEqual(
      boxes === undefined
        ? []
        : [
            {
              code: 'page-box-outside-media-box',
              detail: `the changed MediaBox of page 3 leaves its unchanged ${boxes} extending beyond it`,
              objectNumber: 3,
            },
          ],
    );
  });

  it('warns of a box outside the MediaBox a page comes to inherit, by removing its own or by an edit of its node, and of no malformed box', () => {
    const removed = threePages({ node: '/MediaBox[0 0 50 50]', page: '/MediaBox[0 0 100 100]/TrimBox[0 0 60 60]/ArtBox[0 0 60]' }).document;
    removed.page(1).setBox('MediaBox', undefined);
    const inherited = threePages({ node: '/MediaBox[0 0 100 100]', page: '/TrimBox[0 0 60 60]', second: '/MediaBox[0 0 90 90]' }).document;
    setNodeBox(inherited, 'MediaBox', [0, 0, 50, 50]);
    const pages = [removed, inherited].map(document => document.save({ mode }).warnings.map(({ code, objectNumber }) => [code, objectNumber]));
    expect(pages).toStrictEqual([[outside(4)], [outside(3), outside(5)]]);
  });

  it.each([
    {
      edit: 'none',
      apply: (page: LoadedPage) => {
        page.boxes();
      },
    },
    {
      edit: 'content',
      apply: (page: LoadedPage) => {
        page.appendContent(new TextEncoder().encode('q Q'));
      },
    },
    {
      edit: 'box',
      apply: (page: LoadedPage) => {
        page.setBox('BleedBox', rect(pt(1), pt(1), pt(99), pt(99)));
      },
    },
  ])('preserves an original TrimBox outside MediaBox ($edit)', ({ apply }) => {
    const document = loadPage('own', '/TrimBox[0.2 0.2 101.2 101.2]');
    apply(document.page(0));
    for (const fractionDigits of [0, 5, 10]) {
      const saved = document.save({ mode, fractionDigits });
      const reloaded = loadDocument(saved.chunks);
      expect(reloaded.page(0).boxes()).toMatchObject({
        MediaBox: { rect: [0, 0, 100.6, 100.6] },
        TrimBox: { rect: [0.2, 0.2, 101.2, 101.2] },
      });
    }
  });

  it('preserves an unchanged malformed TrimBox while adding content', () => {
    const document = loadPage('own', '/TrimBox[0 0 50]');
    document.page(0).appendContent(new TextEncoder().encode('q Q'));
    expect(latin1Text(document.save({ mode }).toBytes())).toContain('/TrimBox[0 0 50]');
  });

  it('accepts boxes when their written coordinates have area and fit together', () => {
    const document = loadPage();
    const page = document.page(0);
    page.setBox('MediaBox', rect(pt(0), pt(0), pt(100.7), pt(100.7)));
    page.setBox('TrimBox', rect(pt(0.2), pt(0.2), pt(100.6), pt(100.6)));
    page.setBox('BleedBox', rect(pt(0.2), pt(0.2), pt(1.2), pt(1.2)));
    const saved = document.save({ mode, fractionDigits: 0 });
    const reloaded = loadDocument(saved.chunks);
    expect(reloaded.page(0).boxes()).toMatchObject({
      MediaBox: { rect: [0, 0, 101, 101] },
      TrimBox: { rect: [0, 0, 101, 101] },
      BleedBox: { rect: [0, 0, 1, 1] },
    });
  });

  it('checks finer save precision without rounding the stored lengths first', () => {
    const document = loadPage('own', '/TrimBox[0 0 100.6 100.6]');
    document.page(0).setBox('TrimBox', rect(pt(0), pt(0), pt(100.600004), pt(100.600004)));
    expect(() => document.save({ mode, fractionDigits: 10 })).toThrow(ValidationError);
    const saved = document.save({ mode });
    const reloaded = loadDocument(saved.chunks);
    expect(reloaded.page(0).boxes().TrimBox.rect).toStrictEqual([0, 0, 100.6, 100.6]);
  });

  it('accepts a box whose area requires finer precision than the default', () => {
    const document = loadPage();
    document.page(0).setBox('BleedBox', rect(pt(0.000001), pt(0.000001), pt(0.000002), pt(0.000002)));
    expect(() => document.save({ mode })).toThrow(ValidationError);
    const saved = document.save({ mode, fractionDigits: 10 });
    expect(loadDocument(saved.chunks).page(0).boxes().BleedBox.rect).toStrictEqual([0.000001, 0.000001, 0.000002, 0.000002]);
  });

  it('accepts a box that fits MediaBox after rounding at the save precision', () => {
    const document = loadPage();
    document.page(0).setBox('TrimBox', rect(pt(0), pt(0), pt(100.64), pt(100.64)));
    const saved = document.save({ mode, fractionDigits: 1 });
    expect(loadDocument(saved.chunks).page(0).boxes().TrimBox.rect).toStrictEqual([0, 0, 100.6, 100.6]);
    expect(() => document.save({ mode })).toThrow(ValidationError);
  });

  it('retains source precision for an unchanged box set to the same value', () => {
    const document = loadPage('own', '/TrimBox[0.2 0.2 100.4 100.4]');
    document.page(0).setBox('TrimBox', rect(pt(0.2), pt(0.2), pt(100.4), pt(100.4)));
    const saved = document.save({ mode, fractionDigits: 0 });
    const reloaded = loadDocument(saved.chunks);
    expect(reloaded.page(0).boxes().TrimBox.rect).toStrictEqual([0.2, 0.2, 100.4, 100.4]);
  });

  it('checks changes to an indirect MediaBox coordinate', () => {
    const document = loadPage('indirect');
    document.set(pdfReference(5, 0), pdfReal(0.4));
    expect(() => document.save({ mode, fractionDigits: 0 })).toThrow(ValidationError);
    expect(
      loadDocument(document.save({ mode, fractionDigits: 1 }).chunks)
        .page(0)
        .boxes().MediaBox.rect,
    ).toStrictEqual([0, 0, 0.4, 0.4]);
  });

  it('validates a changed BleedBox even when rounding reproduces its original zero area', () => {
    const document = loadPage('own', '/BleedBox[0 0 0 0]');
    document.page(0).setBox('BleedBox', rect(pt(0.2), pt(0.2), pt(0.4), pt(0.4)));
    expect(() => document.save({ mode, fractionDigits: 0 })).toThrow(ValidationError);
  });

  it.each([
    { edge: 'left', box: rect(pt(-1), pt(20), pt(50), pt(50)) },
    { edge: 'bottom', box: rect(pt(20), pt(-1), pt(50), pt(50)) },
  ])('rejects a TrimBox that extends past the MediaBox on the $edge only', ({ box }) => {
    const document = loadPage();
    document.page(0).setBox('TrimBox', box);
    expect(() => document.save({ mode })).toThrow(ValidationError);
    expect(() => document.save({ mode })).toThrow(/extends beyond the MediaBox/u);
  });

  it('checks a changed box against the MediaBox an edited ancestor will have', () => {
    const document = loadPage('inherited');
    const node = document.get(pdfReference(2, 0));
    if (node.kind !== 'dictionary') {
      throw new Error('expected the page tree node to be a dictionary');
    }
    node.entries.set(pdfName('MediaBox').bytes, pdfArray([0, 0, 50, 50].map(value => pdfInteger(value))));
    document.set(pdfReference(2, 0), pdfDictionary(node.entries));
    document.page(0).setBox('TrimBox', rect(pt(0), pt(0), pt(80), pt(80)));
    expect(() => document.save({ mode })).toThrow(ValidationError);
    document.page(0).setBox('TrimBox', rect(pt(0), pt(0), pt(40), pt(40)));
    expect(loadDocument(document.save({ mode }).chunks).page(0).boxes()).toMatchObject({
      MediaBox: { rect: [0, 0, 50, 50] },
      TrimBox: { rect: [0, 0, 40, 40] },
    });
  });
});

// The boxes of every page and of its page tree node are direct and the save changes none of those dictionaries, so it reads none of them.
it('reads no page whose boxes were loaded direct when an incremental save adds an object', () => {
  const { document, reads } = threePages({ second: '/TrimBox[0 0 50 50]/CropBox[0 0 90 90]' });
  document.object(pdfInteger(1));
  reads.length = 0;
  document.save({ mode: 'incremental' });
  expect(reads).toStrictEqual([]);
});

it('reads only the edited page and its page tree node when an incremental save changes one page', () => {
  const { document, reads } = threePages({ node: '/CropBox[0 0 80 80]' });
  document.page(1).setBox('TrimBox', rect(pt(0), pt(0), pt(50), pt(50)));
  reads.length = 0;
  document.save({ mode: 'incremental' });
  // With no parsed-object cache, the save holds only the object read last, so it reads the page again after its node.
  expect(reads).toStrictEqual([4, 2, 4]);
});

// Corners anywhere around the MediaBox, and corners within a point of its edges, where rounding decides the outcome.
const corner = fc
  .oneof(fc.integer({ min: -500, max: 11_000 }), fc.integer({ min: -100, max: 100 }), fc.integer({ min: 9960, max: 10_160 }))
  .map(value => value / 100);

const rounded = (values: ReadonlyArray<number>, fractionDigits: number): Array<number> =>
  values.map(value => Number(formatLength(pt(value), fractionDigits))).toSorted((left, right) => left - right);

// The reloaded corners of a saved box, or 'refused' when the save throws ValidationError.
const savedCorners = (save: () => Uint8Array | ReadonlyArray<Uint8Array>, name: BoxName): ReadonlyArray<number> | 'refused' => {
  try {
    return loadDocument(save()).page(0).boxes()[name].rect;
  } catch (error: unknown) {
    if (error instanceof ValidationError) {
      return 'refused';
    }
    throw error;
  }
};

describe('properties', () => {
  it('saves a changed box exactly when its rounded corners have area inside the written MediaBox, and reloads the rounded corners', async () => {
    await fc.assert(
      fc.property(
        fc.constantFrom<BoxName>('CropBox', 'BleedBox', 'TrimBox', 'ArtBox'),
        fc.tuple(corner, corner, corner, corner),
        fc.integer({ min: 0, max: 4 }),
        fc.constantFrom('incremental', 'full'),
        (name, [x1, y1, x2, y2], fractionDigits, mode) => {
          const document = loadPage();
          document.page(0).setBox(name, rect(pt(x1), pt(y1), pt(x2), pt(y2)));
          const [left = 0, right = 0] = rounded([x1, x2], fractionDigits);
          const [bottom = 0, top = 0] = rounded([y1, y2], fractionDigits);
          // ISO 32000-1:2008, 7.7.3.3, Table 30 defines the boxes; the writer requires non-zero area within the MediaBox as written, [0 0 100.6 100.6].
          const fits = left < right && bottom < top && left >= 0 && bottom >= 0 && right <= 100.6 && top <= 100.6;
          expect(savedCorners(() => document.save({ mode, fractionDigits }).chunks, name)).toStrictEqual(fits ? [left, bottom, right, top] : 'refused');
        },
      ),
    );
  });
});

describe('a box the source gives no reader can read', () => {
  // Object 6 is the source's MediaBox of every page or of page 4, or its TrimBox; a full rewrite reads every object, so only an update leaves it as it is.
  it.each([
    { damage: 'does not parse', six: '[0 0 ) 5' },
    { damage: 'is named with another generation', six: '[0 0 100 100]', generation: 1 },
    { damage: 'nests deeper than maxNesting', six: `${'['.repeat(300)}${']'.repeat(300)}` },
  ])('saves without a warning a page whose box, own or inherited, is replaced where the object of the source $damage', ({ six, generation = 0 }) => {
    const named = `6 ${String(generation)} R`;
    const small = rect(pt(0), pt(0), pt(40), pt(30));
    const inherited = threePages({ node: `/MediaBox ${named}`, page: '/TrimBox[0 0 60 60]', six }).document;
    for (const index of [0, 1, 2]) {
      inherited.page(index).setBox('MediaBox', small);
    }
    const own = threePages({ second: `/TrimBox[0 0 60 60]/MediaBox ${named}`, page: '', node: '/MediaBox[0 0 50 50]', six }).document;
    own.page(1).setBox('MediaBox', small);
    const removed = threePages({ second: `/TrimBox[0 0 60 60]/MediaBox ${named}`, page: '', node: '/MediaBox[0 0 50 50]', six }).document;
    removed.page(1).setBox('MediaBox', undefined);
    const trim = threePages({ second: `/TrimBox ${named}`, six }).document;
    trim.page(1).setBox('TrimBox', small);
    const saves = [inherited, own, removed, trim].map(document => {
      const saved = document.save({ mode: 'incremental' });
      const page = loadDocument(saved.toBytes()).page(1);
      return [saved.warnings, page.box('MediaBox').rect, page.box('TrimBox').rect];
    });
    expect(saves).toStrictEqual([
      [[], [0, 0, 40, 30], [0, 0, 60, 60]],
      [[], [0, 0, 40, 30], [0, 0, 60, 60]],
      [[], [0, 0, 50, 50], [0, 0, 60, 60]],
      [[], [0, 0, 100, 100], [0, 0, 40, 30]],
    ]);
  });

  it('refuses a page whose MediaBox an edit has name an object that does not parse', () => {
    const { document } = threePages({ second: '/TrimBox[0 0 60 60]', six: '[0 0 ) 5' });
    const page = document.get(pdfReference(4, 0));
    if (page.kind !== 'dictionary') {
      throw new TypeError('expected a page dictionary');
    }
    page.entries.set(pdfName('MediaBox').bytes, pdfReference(6, 0));
    document.set(pdfReference(4, 0), page);
    expect(() => document.save({ mode: 'incremental' })).toThrow(ParseError);
  });
});
