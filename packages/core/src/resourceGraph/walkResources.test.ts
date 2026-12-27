import type { DocumentInternals } from '../document/documentInternals.ts';
import type { PageEntry } from '../document/pageTree.ts';
import type { PdfDirectObject } from '../object/pdfObject.ts';
import type { TestObject } from '../testing/pdfBuilder.ts';
import type { ResourceOrigin, ResourceVisit, UnreadableObject } from './walkResources.ts';

import * as fc from 'fast-check';
import { describe, expect, it, vi } from 'vitest';

import { interpretPage as interpretPageRaw } from '../content/interpreter.ts';
import { internalsOf } from '../document/documentInternals.ts';
import { loadDocument } from '../document/loadDocument.ts';
import { inherited } from '../document/loadedPage.ts';
import { ParseError } from '../error/parseError.ts';
import { ResourceLimitError } from '../error/resourceLimitError.ts';
import { fontKey, pageResourcesOwner } from '../font/loadFont.ts';
import { PdfDictionaryEntries, pdfDictionary, pdfName, pdfReference } from '../object/pdfObject.ts';
import { currentMeter } from '../operation/operation.ts';
import { inOperation, inOperationOf } from '../testing/inOperation.ts';
import { buildPdf, latin1Text, streamBody } from '../testing/pdfBuilder.ts';
import { streamResolutionChain } from '../testing/streamResolutionChain.ts';

import { resourceWalk, walkAcroFormResources as walkAcroFormResourcesRaw, walkResources as walkResourcesRaw } from './walkResources.ts';

const interpretPage = inOperationOf(interpretPageRaw);

const walkAcroFormResources = inOperationOf(walkAcroFormResourcesRaw);
const walkResources = inOperationOf(walkResourcesRaw);

const internals = (page: string, objects: ReadonlyArray<TestObject>, tree = '', catalog = ''): DocumentInternals => {
  const document = loadDocument(
    buildPdf([
      {
        xref: 'classic',
        objects: [
          { number: 1, body: `<</Type/Catalog/Pages 2 0 R${catalog}>>` },
          { number: 2, body: `<</Type/Pages/Kids[3 0 R]/Count 1/MediaBox[0 0 100 100]${tree}>>` },
          { number: 3, body: `<</Type/Page/Parent 2 0 R${page}>>` },
          ...objects,
        ],
        trailer: '/Root 1 0 R',
      },
    ]).bytes,
  );
  const parts = internalsOf(document);
  if (parts === undefined) {
    throw new Error('the document has no internals');
  }
  return parts;
};

interface Walked {
  readonly visits: ReadonlyArray<ResourceVisit>;
  readonly fonts: ReadonlyArray<PdfDirectObject>;
  /** The key the content interpreter gives each font, from the name and owner the walk reports. */
  readonly keys: ReadonlyArray<string>;
  readonly unreadable: ReadonlyArray<UnreadableObject>;
}

const walk = (document: DocumentInternals): Walked => {
  const [page] = document.pages;
  if (page === undefined) {
    throw new Error('the document has no page');
  }
  const visits: Array<ResourceVisit> = [];
  const fonts: Array<PdfDirectObject> = [];
  const keys: Array<string> = [];
  const found = inherited(document.objects, page, { key: pdfName('Resources').bytes });
  const unreadable = walkResources(document, page, {
    resources: found?.value,
    owner: pageResourcesOwner(found, page),
    visit: visit => {
      visits.push(visit);
    },
    font: ({ value, owner, name }) => {
      fonts.push(value);
      keys.push(fontKey(value, owner, name));
    },
  });
  return { visits, fonts, keys, unreadable };
};

// The origins of the visit whose dictionary is the given indirect object, or of the page's direct dictionary.
const originsOf = (walked: Walked, objectNumber?: number): ReadonlyArray<ResourceOrigin> | undefined =>
  walked.visits.find(visit => visit.reference?.objectNumber === objectNumber)?.origins;

const reference = (objectNumber: number): PdfDirectObject => ({ kind: 'reference', objectNumber, generation: 0 });

const annotation = (number: number, flags: string): TestObject => ({
  number,
  body: `<</Type/Annot/Subtype/Square/Rect[0 0 1 1]${flags}/AP<</N 10 0 R/D 12 0 R>>>>`,
});

describe('a walk over several pages', () => {
  it('visits each dictionary and font once, for the first page that reaches it, and reports each unreadable object once', () => {
    // Every page reaches form 10 through the XObject category 7, and font 8 and the broken font 9 through the Font category 6; the third page has a dictionary of its own.
    const document = internals('/Resources<</XObject 7 0 R/Font 6 0 R>>', [
      { number: 6, body: '<</F 8 0 R/Broken 9 0 R>>' },
      { number: 7, body: '<</Fm 10 0 R>>' },
      { number: 8, body: '<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>' },
      { number: 9, body: '<</Broken (unterminated' },
      { number: 10, body: streamBody('/Subtype/Form/BBox[0 0 1 1]/Resources 11 0 R', '') },
      { number: 11, body: '<</Font 6 0 R>>' },
      { number: 12, body: streamBody('/Subtype/Form/BBox[0 0 1 1]/Resources<</Mark 12>>', '') },
    ]);
    const [page] = document.pages;
    if (page === undefined) {
      throw new Error('the document has no page');
    }
    const shared = inherited(document.objects, page, { key: pdfName('Resources').bytes })?.value;
    const own: PdfDirectObject = {
      kind: 'dictionary',
      entries: new PdfDictionaryEntries([
        [pdfName('XObject').bytes, pdfDictionary(new PdfDictionaryEntries([[pdfName('Own').bytes, pdfReference(12, 0)]]))],
        [pdfName('Font').bytes, pdfReference(6, 0)],
      ]),
    };
    const visits: Array<ReadonlyArray<ResourceOrigin>> = [];
    const fonts: Array<PdfDirectObject> = [];
    const next = resourceWalk(document, {
      visit: ({ origins }) => {
        visits.push(origins);
      },
      font: ({ value }) => {
        fonts.push(value);
      },
    });
    const visited = (resources: PdfDirectObject | undefined, key: string) => {
      visits.length = 0;
      fonts.length = 0;
      const { length } = inOperation(() => next(page, { resources, key }));
      return { origins: visits.flat().map(origin => origin.kind), fonts: [...fonts], unreadable: length };
    };
    expect([visited(shared, 'shared'), visited(shared, 'shared'), visited(own, 'own')]).toStrictEqual([
      { origins: ['page', 'form'], fonts: [reference(8)], unreadable: 1 },
      { origins: [], fonts: [], unreadable: 0 },
      { origins: ['page', 'form'], fonts: [], unreadable: 0 },
    ]);
  });
});

// A key that does not depend on the order an object's properties were written in, so that unordered lists can be compared item by item.
const canonical = (value: unknown): string =>
  typeof value === 'object' && value !== null
    ? `{${Object.entries(value)
        .toSorted(([left], [right]) => left.localeCompare(right))
        .map(([name, item]) => `${name}:${canonical(item)}`)
        .join(',')}}`
    : String(value);

// The walk documents no order for origins, fonts or unreadable objects, so they are compared as multisets.
const unordered = <T>(items: ReadonlyArray<T> | undefined): ReadonlyArray<T> | undefined =>
  items?.toSorted((left, right) => canonical(left).localeCompare(canonical(right)));

const describeOrigin = (origin: ResourceOrigin): string =>
  origin.kind === 'annotation' ? `${String(origin.index)}${origin.state}:${String(origin.printable)}` : origin.kind;

const reads = (calls: ReadonlyArray<readonly [PdfDirectObject | undefined]>, objectNumber: number): number =>
  calls.filter(([value]) => value?.kind === 'reference' && value.objectNumber === objectNumber).length;

const TYPE3 = '/Type/Font/Subtype/Type3/FontBBox[0 0 1 1]/FontMatrix[1 0 0 1 0 0]/CharProcs<<>>/Encoding<</Differences[]>>/FirstChar 0/LastChar 0/Widths[0]';
const HELVETICA = '<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>';

const firstPage = (document: DocumentInternals): PageEntry => {
  const [page] = document.pages;
  if (page === undefined) {
    throw new Error('the document has no page');
  }
  return page;
};

const form = (number: number, resources: string): TestObject => ({
  number,
  body: streamBody(`/Type/XObject/Subtype/Form/BBox[0 0 1 1]/Resources ${resources}`, ''),
});

const shading = (type = '2') =>
  `/PatternType ${type}/Shading<</ShadingType 2/ColorSpace/DeviceGray/Coords[0 0 1 0]/Function<</FunctionType 2/Domain[0 1]/N 1>>>>`;

it('reports an over-deep resource as unreadable only when the walk opts in', () => {
  const resourceObject = { number: 9, body: '<</XObject<</Form 10 0 R>>>>' };
  const read = (depth: number, tolerateStreamResolutionDepth: boolean) => {
    const document = internals('/Resources 9 0 R', [resourceObject, ...streamResolutionChain(10, depth, '/Type/XObject/Subtype/Form/Resources<<>>')]);
    return walkResources(document, firstPage(document), { resources: pdfReference(9, 0), tolerateStreamResolutionDepth });
  };
  expect([read(32, false), read(32, true)]).toStrictEqual([[], []]);
  const reason: unknown = expect.stringContaining('nests more than 32 object parses and object-stream decodes');
  expect(read(33, true)).toStrictEqual([{ from: 'Resources', reason }]);
  expect(() => read(33, false)).toThrow(ResourceLimitError);
  expect(() => read(33, false)).toThrow(expect.objectContaining({ reason: 'stream-resolution-depth' }));
});

describe('shading pattern resources', () => {
  it.each([
    ['direct', '2'],
    ['indirect', '2'],
    ['indirect with an indirect PatternType', '13 0 R'],
  ])('walks the font and soft-mask group of a shading pattern stored %s', (storage, type) => {
    // ISO 32000-1:2008, 7.3.10 allows PatternType to be an indirect reference.
    const pattern = `<<${shading(type)}/ExtGState 11 0 R>>`;
    const document = internals(`/Resources<</Pattern<</P ${storage === 'direct' ? pattern : '10 0 R'}>>>>`, [
      { number: 10, body: pattern },
      { number: 11, body: '<</Font[14 0 R 12]/SMask<</S/Luminosity/G 12 0 R>>>>' },
      form(12, '21 0 R'),
      { number: 13, body: '2' },
      { number: 14, body: HELVETICA },
      { number: 21, body: '<<>>' },
    ]);
    const result = walk(document);
    expect(result.fonts).toStrictEqual([reference(14)]);
    expect(originsOf(result, 21)).toStrictEqual([{ kind: 'soft-mask', group: reference(12) }]);
    expect(result.unreadable).toStrictEqual([]);
  });

  it('resolves each indirect object once when several aliases and a soft-mask group lead back to the pattern', () => {
    const aliases = Array.from({ length: 32 }, (_, index) => `/P${String(index)} 10 0 R`).join('');
    const document = internals(`/Resources<</Pattern<<${aliases}>>>>`, [
      { number: 10, body: `<<${shading()}/ExtGState<</SMask<</S/Luminosity/G 12 0 R>>>>>>` },
      form(12, '21 0 R'),
      { number: 21, body: '<</Pattern<</Back 10 0 R>>>>' },
    ]);
    const deref = vi.spyOn(document.objects, 'deref');
    const result = walk(document);
    expect(originsOf(result, 21)).toStrictEqual([{ kind: 'soft-mask', group: reference(12) }]);
    expect([10, 12, 21].map(number => reads(deref.mock.calls, number))).toStrictEqual([1, 1, 1]);
  });

  it('walks one indirect graphics state shared by two shading patterns once', () => {
    const document = internals('/Resources<</Pattern<</P1 10 0 R/P2 11 0 R>>>>', [
      { number: 10, body: `<<${shading()}/ExtGState 12 0 R>>` },
      { number: 11, body: `<<${shading()}/ExtGState 12 0 R>>` },
      { number: 12, body: `<</Font[${HELVETICA} 12]/SMask<</S/Luminosity/G 13 0 R>>>>` },
      form(13, '21 0 R'),
      { number: 21, body: '<<>>' },
    ]);
    const result = walk(document);
    expect([result.keys, originsOf(result, 21), result.unreadable]).toStrictEqual([
      ['direct:12.0:ExtGState:'],
      [{ kind: 'soft-mask', group: reference(13) }],
      [],
    ]);
  });

  it('does not treat a tiling pattern entry as its graphics state', () => {
    const document = internals('/Resources<</Pattern<</P 10 0 R>>>>', [
      { number: 10, body: streamBody('/PatternType 1/ExtGState<</Font[14 0 R 12]>>', '') },
      { number: 14, body: HELVETICA },
    ]);
    expect(walk(document).fonts).toStrictEqual([]);
  });
});

interface AcroFormWalk {
  readonly visits: ReadonlyArray<readonly [number | undefined, ReadonlyArray<ResourceOrigin>]>;
  readonly fonts: ReadonlyArray<{ readonly name: string; readonly owner: string }>;
  readonly from: ReadonlyArray<string>;
}

const walkForm = (catalog: string, objects: ReadonlyArray<TestObject>): AcroFormWalk => {
  const document = internals('', objects, '', catalog);
  const visits: Array<readonly [number | undefined, ReadonlyArray<ResourceOrigin>]> = [];
  const fonts: Array<{ readonly name: string; readonly owner: string }> = [];
  const unreadable = walkAcroFormResources(document, {
    resources: undefined,
    visit: ({ reference: own, origins }) => {
      visits.push([own?.objectNumber, origins]);
    },
    font: ({ owner, name }) => {
      fonts.push({ name: latin1Text(name), owner });
    },
  });
  return { visits, fonts, from: unreadable.map(({ from }) => from) };
};

// What a second walk of the page charges once the first has parsed every object it reads.
const chargedAgain = (document: DocumentInternals): number =>
  inOperation(() => {
    const page = firstPage(document);
    const resources = inherited(document.objects, page, { key: pdfName('Resources').bytes })?.value;
    walkResourcesRaw(document, page, { resources });
    const before = currentMeter().used;
    walkResourcesRaw(document, page, { resources });
    return currentMeter().used - before;
  });

// `count` forms, numbered from 100, each with a Resources dictionary of its own that names the indirect categories 7, 8 and 9.
const sharingForms = (count: number): ReadonlyArray<TestObject> =>
  Array.from({ length: count }, (_, index) => form(100 + index, '<</XObject 9 0 R/ExtGState 8 0 R/Font 7 0 R>>'));

describe('resource walks', () => {
  it('walks the categories that several resource dictionaries share once, reporting every dictionary with its origin and each direct font once', () => {
    const forms = sharingForms(4);
    const document = internals('/Resources<</XObject 9 0 R/Font 7 0 R>>', [
      ...forms,
      { number: 7, body: `<</F ${HELVETICA}>>` },
      { number: 8, body: `<</G<</Font[${HELVETICA} 1]/SMask<</S/Luminosity/G 20 0 R>>>>>>` },
      { number: 9, body: `<<${forms.map(({ number }) => `/X${String(number)} ${String(number)} 0 R`).join('')}>>` },
      form(20, '21 0 R'),
      { number: 21, body: '<<>>' },
    ]);
    const walked = walk(document);
    expect([unordered(walked.visits.flatMap(({ origins }) => origins)), walked.keys.toSorted(), walked.unreadable]).toStrictEqual([
      unordered([
        { kind: 'page' },
        ...forms.map(({ number }) => ({ kind: 'form', reference: reference(number) })),
        { kind: 'soft-mask', group: reference(20) },
      ]),
      ['direct:7.0:46', 'direct:8.0:ExtGState:47'],
      [],
    ]);
    // 4 forms, a font and a graphics state, at 128 each, however many dictionaries name their categories.
    expect(chargedAgain(document)).toBe((4 + 1 + 1) * 128);
  });

  it('charges each annotation and each appearance state it names, those in a dictionary annotations share for each of them', () => {
    const document = internals('/Annots[11 0 R 12 0 R 13 0 R]', [
      ...[11, 12, 13].map(number => ({ number, body: '<</Type/Annot/Subtype/Widget/Rect[0 0 1 1]/F 4/AS/On/AP<</N 14 0 R>>>>' })),
      { number: 14, body: '<</On 10 0 R/Off 10 0 R>>' },
      form(10, '20 0 R'),
      { number: 20, body: '<<>>' },
    ]);
    expect(unordered(originsOf(walk(document), 20))).toStrictEqual(
      unordered([0, 1, 2].flatMap(index => [true, false].map(printable => ({ kind: 'annotation', index, state: 'N', printable })))),
    );
    expect(chargedAgain(document)).toBe((3 + 3 * 2) * 128);
  });

  it('reports a form reached from page content and from an annotation once, with both origins', () => {
    const document = internals('/Resources<</XObject<</X1 10 0 R>>>>/Annots[11 0 R]', [
      form(10, '20 0 R'),
      { number: 11, body: '<</Type/Annot/Subtype/Square/Rect[0 0 1 1]/F 4/AP<</N 10 0 R>>>>' },
      { number: 20, body: '<<>>' },
    ]);
    expect(unordered(originsOf(walk(document), 20))).toStrictEqual(
      unordered([
        { kind: 'annotation', index: 0, state: 'N', printable: true },
        { kind: 'form', reference: reference(10) },
      ]),
    );
  });

  it('reads each object once however many origins reach it', () => {
    const document = internals('/Resources<</XObject<</X1 10 0 R/X2 12 0 R>>>>/Annots[11 0 R]', [
      form(10, '20 0 R'),
      form(12, '<</XObject<</X1 10 0 R>>>>'),
      { number: 11, body: '<</Type/Annot/Subtype/Square/Rect[0 0 1 1]/AP<</N 10 0 R/R 10 0 R/D 10 0 R>>>>' },
      { number: 20, body: '<<>>' },
    ]);
    const deref = vi.spyOn(document.objects, 'deref');
    const walked = walk(document);
    expect([reads(deref.mock.calls, 10), reads(deref.mock.calls, 20), originsOf(walked, 20)?.length]).toStrictEqual([1, 1, 4]);
  });

  it.each([
    ['the page, after a form that names the dictionary as its resources', '/Resources<</Font<</F 20 0 R>>/XObject<</X 10 0 R>>>>', []],
    [
      'an annotation, before the page is read',
      '/Resources<</XObject<</X 10 0 R>>>>/Annots[11 0 R]',
      [{ number: 11, body: '<</Type/Annot/Subtype/Square/Rect[0 0 1 1]/AP<</N 12 0 R>>>>' }, form(12, '<</Font<</F 20 0 R>>>>')],
    ],
  ])('reports a dictionary named both as a font and as resources in both roles, with the font named by %s', (_, page, objects) => {
    const document = internals(page, [
      form(10, '20 0 R'),
      ...objects,
      { number: 20, body: '<</Type/Font/Subtype/Type1/BaseFont/Helvetica/XObject<</X 13 0 R>>>>' },
      form(13, '21 0 R'),
      { number: 21, body: '<<>>' },
    ]);
    const walked = walk(document);
    expect([walked.fonts, originsOf(walked, 20), originsOf(walked, 21), walked.unreadable]).toStrictEqual([
      [reference(20)],
      [{ kind: 'form', reference: reference(10) }],
      [{ kind: 'form', reference: reference(13) }],
      [],
    ]);
  });

  it('reports every form that shares one resource dictionary', () => {
    const document = internals('/Resources<</XObject<</X1 10 0 R/X2 12 0 R>>>>', [form(10, '20 0 R'), form(12, '20 0 R'), { number: 20, body: '<<>>' }]);
    const walked = walk(document);
    expect([walked.visits.length, unordered(originsOf(walked, 20))]).toStrictEqual([
      2,
      unordered([
        { kind: 'form', reference: reference(10) },
        { kind: 'form', reference: reference(12) },
      ]),
    ]);
  });

  it('marks only the normal appearance of an annotation that prints and is not hidden as printable', () => {
    const document = internals('/Annots[21 0 R 22 0 R 23 0 R]', [
      form(10, '<<>>'),
      form(12, '<<>>'),
      annotation(21, '/F 4'),
      annotation(22, '/F 6'),
      annotation(23, ''),
    ]);
    const walked = walk(document);
    expect(
      walked.visits
        .flatMap(visit => visit.origins)
        .map(origin => describeOrigin(origin))
        .toSorted(),
    ).toStrictEqual(['0D:false', '0N:true', '1D:false', '1N:false', '2D:false', '2N:false']);
  });

  it('prints the state of a normal appearance subdictionary that AS selects, and no state without AS', () => {
    const states = '/AP<</N<</On 10 0 R/Off 12 0 R>>>>';
    const document = internals('/Annots[21 0 R 22 0 R]', [
      form(10, '30 0 R'),
      form(12, '31 0 R'),
      { number: 21, body: `<</Type/Annot/Subtype/Widget/Rect[0 0 1 1]/F 4/AS/On${states}>>` },
      { number: 22, body: `<</Type/Annot/Subtype/Widget/Rect[0 0 1 1]/F 4${states}>>` },
      { number: 30, body: '<<>>' },
      { number: 31, body: '<<>>' },
    ]);
    const walked = walk(document);
    expect([unordered(originsOf(walked, 30)), unordered(originsOf(walked, 31))]).toStrictEqual([
      unordered([
        { kind: 'annotation', index: 0, state: 'N', printable: true },
        { kind: 'annotation', index: 1, state: 'N', printable: false },
      ]),
      unordered([
        { kind: 'annotation', index: 0, state: 'N', printable: false },
        { kind: 'annotation', index: 1, state: 'N', printable: false },
      ]),
    ]);
  });

  it('reports a font named twice once and gives only the Type 3 font an inherited resource origin', () => {
    const document = internals('/Resources 20 0 R', [
      { number: 20, body: '<</Font<</Roman 10 0 R/Alias 10 0 R/Glyphs 12 0 R>>>>' },
      { number: 10, body: HELVETICA },
      { number: 12, body: `<<${TYPE3}>>` },
    ]);
    const result = walk(document);
    expect([result.keys.toSorted(), unordered(originsOf(result, 20)), result.unreadable]).toStrictEqual([
      ['10.0', '12.0'],
      unordered([{ kind: 'page' }, { kind: 'type3', font: reference(12), inheritsPageResources: true }]),
      [],
    ]);
  });

  it('adds a Type 3 font without Resources, or whose Resources is a missing object, as an origin of the page resources', () => {
    const type3 =
      '/Type/Font/Subtype/Type3/FontBBox[0 0 1 1]/FontMatrix[1 0 0 1 0 0]/CharProcs<<>>/Encoding<</Differences[]>>/FirstChar 0/LastChar 0/Widths[0]';
    const document = internals('/Resources 20 0 R', [
      { number: 20, body: '<</Font<</T1 10 0 R/T2 12 0 R/T3 13 0 R>>>>' },
      { number: 10, body: `<<${type3}>>` },
      { number: 13, body: `<<${type3}/Resources 99 0 R>>` },
      { number: 12, body: `<<${type3}/Resources 21 0 R>>` },
      { number: 21, body: '<<>>' },
    ]);
    const walked = walk(document);
    expect([unordered(originsOf(walked, 20)), originsOf(walked, 21), unordered(walked.fonts)]).toStrictEqual([
      unordered([
        { kind: 'page' },
        { kind: 'type3', font: reference(10), inheritsPageResources: true },
        { kind: 'type3', font: reference(13), inheritsPageResources: true },
      ]),
      [{ kind: 'type3', font: reference(12), inheritsPageResources: false }],
      unordered([reference(10), reference(12), reference(13)]),
    ]);
  });

  it('reports tiling patterns and soft-mask groups as origins', () => {
    const document = internals('/Resources<</Pattern<</P1 10 0 R>>/ExtGState<</G1<</SMask<</S/Luminosity/G 12 0 R>>>>>>>>', [
      { number: 10, body: streamBody('/PatternType 1/PaintType 1/TilingType 1/BBox[0 0 1 1]/XStep 1/YStep 1/Resources 20 0 R', '') },
      form(12, '21 0 R'),
      { number: 20, body: '<<>>' },
      { number: 21, body: '<<>>' },
    ]);
    const walked = walk(document);
    expect([originsOf(walked, 20), originsOf(walked, 21), originsOf(walked)]).toStrictEqual([
      [{ kind: 'tiling-pattern', reference: reference(10) }],
      [{ kind: 'soft-mask', group: reference(12) }],
      [{ kind: 'page' }],
    ]);
  });

  it('names each font with the key content interpretation selects it by: by reference, or by resource name and the owner of its resource dictionary', () => {
    // The graphics state and the font resource share the name F1, so the two direct fonts have distinct keys only while the graphics state key names its category.
    const helvetica = '<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>';
    const type3 = `/Type/Font/Subtype/Type3/FontBBox[0 0 1 1]/FontMatrix[1 0 0 1 0 0]/CharProcs<</g 32 0 R>>/Encoding<</Differences[0/g]>>/FirstChar 0/LastChar 0/Widths[0]`;
    const document = internals(
      `/Contents 40 0 R/Resources<</Font<</F1 ${helvetica}/F2 30 0 R/T3 31 0 R>>/ExtGState<</F1<</Font[${helvetica} 12]>>>>/XObject<</X1 10 0 R/X2 12 0 R>>>>`,
      [
        { number: 10, body: streamBody(`/Type/XObject/Subtype/Form/BBox[0 0 1 1]/Resources<</Font<</F3 ${helvetica}>>>>`, 'BT /F3 1 Tf ET') },
        { number: 12, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 1 1]/Resources 20 0 R', 'BT /F4 1 Tf ET') },
        { number: 20, body: `<</Font<</F4 ${helvetica}>>>>` },
        { number: 30, body: helvetica },
        { number: 31, body: `<<${type3}/Resources<</Font<</F5 ${helvetica}>>>>>>` },
        { number: 32, body: streamBody('', '0 0 d0 /F5 1 Tf') },
        { number: 40, body: streamBody('', String.raw`/F1 gs BT /F1 1 Tf /F2 1 Tf /T3 1 Tf (\0) Tj ET /X1 Do /X2 Do`) },
      ],
    );
    const selected = new Set<string>();
    const { complete } = interpretPage(document, 0, {
      fontKey: key => {
        selected.add(key);
      },
    });
    expect([complete, selected.size, walk(document).keys.toSorted()]).toStrictEqual([true, 7, [...selected].toSorted()]);
  });

  it('names a direct font in inherited direct resources by the page tree node holding them', () => {
    const document = internals('', [], '/Resources<</Font<</F1<</Type/Font/Subtype/Type1/BaseFont/Courier>>>>>>');
    expect(walk(document).keys).toStrictEqual(['direct:2.0:4631']);
  });

  it('returns objects it cannot parse with the page entry they were reached from', () => {
    const document = internals('/Resources<</XObject<</X1 10 0 R>>>>/Annots[11 0 R]', [
      { number: 10, body: '<</Type/XObject/Subtype/Form (unterminated' },
      { number: 11, body: '<</Type/Annot/AP<</N [1 2>>>>' },
    ]);
    expect(
      walk(document)
        .unreadable.map(({ from }) => from)
        .toSorted(),
    ).toStrictEqual(['Annots', 'Resources']);
  });
  it('ends a cycle through a form that draws itself, with the form as the one origin of its resources', () => {
    const document = internals('/Resources 20 0 R', [{ number: 20, body: '<</XObject<</X1 10 0 R>>>>' }, form(10, '<</XObject<</X 10 0 R>>>>')]);
    const walked = walk(document);
    expect([walked.visits.length, originsOf(walked, 20), originsOf(walked)]).toStrictEqual([
      2,
      [{ kind: 'page' }],
      [{ kind: 'form', reference: reference(10) }],
    ]);
  });

  it('adds a Type 3 font that an appearance reaches before the page resources are read as an origin of the page resources', () => {
    // The annotation's appearance is walked first, so the font names the page resources before the walk has read them.
    const document = internals('/Resources 20 0 R/Annots[11 0 R]', [
      { number: 20, body: '<<>>' },
      { number: 11, body: '<</Type/Annot/Subtype/Square/Rect[0 0 1 1]/F 4/AP<</N 10 0 R>>>>' },
      form(10, '<</Font<</T1 12 0 R>>>>'),
      { number: 12, body: `<<${TYPE3}>>` },
    ]);
    expect(unordered(originsOf(walk(document), 20))).toStrictEqual(
      unordered([{ kind: 'page' }, { kind: 'type3', font: reference(12), inheritsPageResources: true }]),
    );
  });

  it('names a font in an indirect graphics state parameter dictionary by that dictionary alone, with an empty name', () => {
    const document = internals('/Resources<</ExtGState<</GS1 40 0 R>>>>', [{ number: 40, body: `<</Font[${HELVETICA} 12]>>` }]);
    const fonts: Array<{ readonly name: string; readonly owner: string }> = [];
    walkResources(document, firstPage(document), {
      resources: inherited(document.objects, firstPage(document), { key: pdfName('Resources').bytes })?.value,
      font: ({ name, owner }) => {
        fonts.push({ name: latin1Text(name), owner });
      },
    });
    expect(fonts).toStrictEqual([{ name: '', owner: '40.0:ExtGState' }]);
  });

  it('reads the resource dictionaries in the order it reports them', () => {
    const document = internals('/Resources 20 0 R', [
      { number: 20, body: '<</XObject<</X1 10 0 R/X2 12 0 R>>>>' },
      form(10, '21 0 R'),
      form(12, '22 0 R'),
      { number: 21, body: '<<>>' },
      { number: 22, body: '<<>>' },
    ]);
    const page = firstPage(document);
    const resources = inherited(document.objects, page, { key: pdfName('Resources').bytes })?.value;
    const deref = vi.spyOn(document.objects, 'deref');
    const visited: Array<number | undefined> = [];
    walkResources(document, page, {
      resources,
      visit: ({ reference: own }) => {
        visited.push(own?.objectNumber);
      },
    });
    // The reads of the dictionaries it reported, whatever their numbers, in the order the walk made them.
    const reported = new Set(visited);
    const read = deref.mock.calls.flatMap(([value]) => (value?.kind === 'reference' && reported.has(value.objectNumber) ? [value.objectNumber] : []));
    expect([new Set(visited), visited]).toStrictEqual([new Set([20, 21, 22]), read]);
  });

  describe('a font handler', () => {
    const document = internals('/Resources<</Font<</F1 30 0 R/F2 31 0 R>>>>', [
      { number: 30, body: HELVETICA },
      { number: 31, body: HELVETICA },
    ]);
    const resources = inherited(document.objects, firstPage(document), { key: pdfName('Resources').bytes })?.value;

    it('that throws ParseError reports the font as unreadable and the walk goes on to the other fonts', () => {
      // Every font fails, so whichever the walk reaches first, the other is reached only if the walk goes on.
      const fonts: Array<PdfDirectObject> = [];
      const unreadable = walkResources(document, firstPage(document), {
        resources,
        font: ({ value }) => {
          fonts.push(value);
          throw new ParseError(`font ${value.kind === 'reference' ? String(value.objectNumber) : 'direct'} is broken`, 0);
        },
      });
      expect([unordered(unreadable), unordered(fonts)]).toStrictEqual([
        unordered([
          { from: 'Resources', reason: 'font 30 is broken' },
          { from: 'Resources', reason: 'font 31 is broken' },
        ]),
        unordered([reference(30), reference(31)]),
      ]);
    });

    it('that throws any other error stops the walk with that error', () => {
      expect(() =>
        walkResources(document, firstPage(document), {
          resources,
          font: () => {
            throw new TypeError('not a parse failure');
          },
        }),
      ).toThrow(TypeError);
    });
  });

  describe('AcroForm default resources', () => {
    // ISO 32000-1:2008, 12.7.2, Table 218: DR is the AcroForm's default resource dictionary.
    it.each([
      {
        name: 'a direct DR, whose direct fonts it names after AcroForm/DR',
        catalog: `/AcroForm<</Fields[]/DR<</Font<</F1 ${HELVETICA}>>>>>>`,
        objects: [],
        expected: { visits: [[undefined, [{ kind: 'acroform' }]]], fonts: [{ name: 'F1', owner: 'AcroForm/DR' }], from: [] },
      },
      {
        name: 'an indirect DR, whose direct fonts it names after the dictionary',
        catalog: '/AcroForm 15 0 R',
        objects: [
          { number: 15, body: '<</Fields[]/DR 20 0 R>>' },
          { number: 20, body: `<</Font<</F1 ${HELVETICA}>>>>` },
        ],
        expected: { visits: [[20, [{ kind: 'acroform' }]]], fonts: [{ name: 'F1', owner: '20.0' }], from: [] },
      },
      {
        name: 'a DR it cannot parse',
        catalog: '/AcroForm<</Fields[]/DR 20 0 R>>',
        objects: [{ number: 20, body: '<</Font (unterminated' }],
        expected: { visits: [], fonts: [], from: ['AcroForm'] },
      },
      {
        name: 'an AcroForm it cannot parse',
        catalog: '/AcroForm 15 0 R',
        objects: [{ number: 15, body: '<</Fields (unterminated' }],
        expected: { visits: [], fonts: [], from: ['AcroForm'] },
      },
    ])('walks $name', ({ catalog, objects, expected }) => {
      expect(walkForm(catalog, objects)).toStrictEqual(expected);
    });
  });
});

describe('properties', () => {
  interface Owner {
    readonly kind: 'form' | 'tiling-pattern';
    /** The index of the resource dictionary it names, if any. */
    readonly resources: number | undefined;
  }

  interface Graph {
    readonly owners: ReadonlyArray<Owner>;
    /** The owners each resource dictionary names, by index; dictionary 0 is the page's. */
    readonly dictionaries: ReadonlyArray<ReadonlyArray<number>>;
  }

  const OWNER = 10;
  const DICTIONARY = 30;

  // Forms and tiling patterns that share resource dictionaries, with cycles wherever a dictionary names an owner that leads back to it.
  const graphs = fc.integer({ min: 1, max: 6 }).chain(ownerCount =>
    fc.integer({ min: 1, max: 4 }).chain(dictionaryCount =>
      fc.record({
        owners: fc.array(
          fc.record({
            kind: fc.constantFrom('form', 'tiling-pattern'),
            resources: fc.option(fc.integer({ min: 0, max: dictionaryCount - 1 }), { nil: undefined }),
          }),
          { minLength: ownerCount, maxLength: ownerCount },
        ),
        dictionaries: fc.array(fc.uniqueArray(fc.integer({ min: 0, max: ownerCount - 1 })), { minLength: dictionaryCount, maxLength: dictionaryCount }),
      }),
    ),
  );

  const objectsOf = (graph: Graph): ReadonlyArray<TestObject> => [
    ...graph.owners.map(({ kind, resources }, index) => {
      const named = resources === undefined ? '' : `/Resources ${String(DICTIONARY + resources)} 0 R`;
      const dictionary = kind === 'form' ? '/Type/XObject/Subtype/Form/BBox[0 0 1 1]' : '/PatternType 1/PaintType 1/TilingType 1/BBox[0 0 1 1]/XStep 1/YStep 1';
      return { number: OWNER + index, body: streamBody(`${dictionary}${named}`, '') };
    }),
    ...graph.dictionaries.map((named, index) => {
      const entries = (kind: Owner['kind']): string =>
        named
          .filter(owner => graph.owners[owner]?.kind === kind)
          .map(owner => `/O${String(owner)} ${String(OWNER + owner)} 0 R`)
          .join('');
      return { number: DICTIONARY + index, body: `<</XObject<<${entries('form')}>>/Pattern<<${entries('tiling-pattern')}>>>>` };
    }),
  ];

  interface Expected {
    readonly visits: ReadonlyArray<{ readonly number: number; readonly origins: ReadonlyArray<ResourceOrigin> | undefined }>;
    readonly reads: ReadonlyArray<number>;
  }

  // An independent reachability model: the page's dictionary is reached from the page, and each owner a reached dictionary names is reached once and reaches the dictionary it names.
  const model = (graph: Graph): Expected => {
    const origins = new Map<number, Array<ResourceOrigin>>([[0, [{ kind: 'page' }]]]);
    const reached = new Set<number>();
    const work = [0];
    for (let dictionary = work.pop(); dictionary !== undefined; dictionary = work.pop()) {
      for (const index of graph.dictionaries[dictionary] ?? []) {
        const owner = graph.owners[index];
        if (owner === undefined || reached.has(index)) {
          continue;
        }
        reached.add(index);
        if (owner.resources === undefined) {
          continue;
        }
        const origin: ResourceOrigin = { kind: owner.kind, reference: pdfReference(OWNER + index, 0) };
        const known = origins.get(owner.resources);
        if (known === undefined) {
          origins.set(owner.resources, [origin]);
          work.push(owner.resources);
        } else {
          known.push(origin);
        }
      }
    }
    return {
      visits: [...origins].map(([index, list]) => ({ number: DICTIONARY + index, origins: unordered(list) })),
      reads: [...[...reached].map(index => OWNER + index), ...[...origins.keys()].map(index => DICTIONARY + index)].toSorted((left, right) => left - right),
    };
  };

  it('reports every reachable resource dictionary once, with one origin per owner that names it, and reads each object once', async () => {
    await fc.assert(
      fc.property(graphs, graph => {
        const document = internals(`/Resources ${String(DICTIONARY)} 0 R`, objectsOf(graph));
        const page = firstPage(document);
        const resources = inherited(document.objects, page, { key: pdfName('Resources').bytes })?.value;
        const deref = vi.spyOn(document.objects, 'deref');
        const visits: Array<ResourceVisit> = [];
        walkResources(document, page, {
          resources,
          visit: visit => {
            visits.push(visit);
          },
        });
        const reads = deref.mock.calls
          .flatMap(([value]) => (value?.kind === 'reference' && value.objectNumber >= OWNER ? [value.objectNumber] : []))
          .toSorted((left, right) => left - right);
        const expected = model(graph);
        expect({
          visits: unordered(visits.map(visit => ({ number: visit.reference?.objectNumber, origins: unordered(visit.origins) }))),
          reads,
        }).toStrictEqual({ visits: unordered(expected.visits), reads: expected.reads });
      }),
    );
  });
});
