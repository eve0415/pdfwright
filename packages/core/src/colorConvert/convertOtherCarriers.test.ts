import type { LoadedDocument, LoadOptions } from '../document/loadDocument.ts';
import type { PdfObject } from '../object/pdfObject.ts';
import type { TestObject } from '../testing/pdfBuilder.ts';

import { describe, expect, it, vi } from 'vitest';

import fograBytes from '../../../../tests/fixtures/icc/fogra28l.icc?icc-bytes';
import srgbBytes from '../../../../tests/fixtures/icc/sRGB.icm?icc-bytes';
import { internalsOf } from '../document/documentInternals.ts';
import { loadDocument } from '../document/loadDocument.ts';
import { UnsupportedFeatureError } from '../error/unsupportedFeatureError.ts';
import { ValidationError } from '../error/validationError.ts';
import { decodedData as decodedDataRaw } from '../filter/readStream.ts';
import { parseIccProfile } from '../icc/iccProfile.ts';
import { PdfDictionaryEntries } from '../object/pdfDictionaryEntries.ts';
import { pdfName, pdfReference } from '../object/pdfObject.ts';
import { inOperation, inOperationOf } from '../testing/inOperation.ts';
import { buildPdf, latin1Text, streamBody } from '../testing/pdfBuilder.ts';

import { convertOtherCarriers as convertOtherCarriersRaw } from './convertOtherCarriers.ts';
import { convertToCmyk } from './convertToCmyk.ts';

const decodedData = inOperationOf(decodedDataRaw);

const convertOtherCarriers = inOperationOf(convertOtherCarriersRaw);

const OPTIONS = { sourceRgbProfile: parseIccProfile(srgbBytes), outputProfile: parseIccProfile(fograBytes) } as const;

const FORM = '/Type/XObject/Subtype/Form/BBox[0 0 10 10]';
const TYPE3 =
  '/Type/Font/FontBBox[0 0 1000 1000]/FontMatrix[0.001 0 0 0.001 0 0]/Encoding<</Type/Encoding/Differences[65/A]>>/FirstChar 65/LastChar 65/Widths[1000]';

/** A Type 3 font whose only glyph is object `charProc`, with `rest` appended to its dictionary. */
const type3 = (charProc: number, rest: string, subtype = '/Subtype/Type3'): string => `<<${TYPE3}${subtype}/CharProcs<</A ${String(charProc)} 0 R>>${rest}>>`;

const carrierPdf = (page: string, objects: ReadonlyArray<TestObject>, content = '0 0 1 1 re f', options: LoadOptions = {}): LoadedDocument =>
  loadDocument(
    buildPdf([
      {
        xref: 'classic',
        objects: [
          { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
          { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
          { number: 3, body: `<</Type/Page/Parent 2 0 R/MediaBox[0 0 100 100]/Contents 4 0 R${page}>>` },
          { number: 4, body: streamBody('', content) },
          ...objects,
        ],
        trailer: '/Root 1 0 R',
      },
    ]).bytes,
    options,
  );

const streamText = (document: LoadedDocument, number: number): string => {
  const internals = internalsOf(document);
  const stream = document.get(pdfReference(number, 0));
  if (internals === undefined || stream.kind !== 'stream') {
    throw new Error('stream is missing');
  }
  const data = decodedData(internals, stream);
  if (typeof data === 'string') {
    throw new TypeError(data);
  }
  return latin1Text(data);
};

/** How a resource dictionary selects Type 3 font 5: from its Font category, or only through a graphics state's Font entry (ISO 32000-1:2008, Table 58). */
const routes = [
  { route: 'its Font resources', select: '/Font<</F 5 0 R>>', show: 'BT /F 12 Tf (A) Tj ET', objects: [] },
  {
    route: 'a graphics state',
    select: '/ExtGState<</GS1 8 0 R>>',
    show: '/GS1 gs BT (A) Tj ET',
    objects: [{ number: 8, body: '<</Type/ExtGState/Font[5 0 R 12]>>' }],
  },
] as const;

const RED_GLYPH = { number: 6, body: streamBody('', '1000 0 d0 1 0 0 rg 0 0 5 5 re f') };

/** The glyph content the pass writes for font 5 with `subtype`, which the page selects through `select`. */
const convertedGlyph = (select: string, objects: ReadonlyArray<TestObject>, subtype: string) => {
  const document = carrierPdf(`/Resources<<${select}>>`, [
    ...objects,
    RED_GLYPH,
    { number: 5, body: type3(6, '/Resources<<>>', subtype) },
    { number: 13, body: '/Type3' },
  ]);
  const { glyphs } = convertOtherCarriers(document, OPTIONS);
  return { glyphs, content: streamText(document, 6) };
};

describe('appearances without Resources whose conversion adds overprint states', () => {
  it.each([
    [
      'this pass alone',
      (document: LoadedDocument): void => {
        convertOtherCarriers(document, OPTIONS);
      },
    ],
    [
      'the whole conversion',
      (document: LoadedDocument): void => {
        convertToCmyk(document, { sourceRgbProfile: srgbBytes, outputProfile: fograBytes, outputIntent: { outputConditionIdentifier: 'FOGRA28' } });
      },
    ],
  ])('take one Resources object when one page paints them, in %s', (_, convert) => {
    const content = '/GS gs 1 0 0 rg 0 0 5 5 re f';
    const document = carrierPdf('/Resources<</ExtGState<</GS<</op true/OPM 1>>>>>>/Annots[5 0 R 6 0 R]', [
      { number: 5, body: '<</Type/Annot/Subtype/Stamp/Rect[0 0 10 10]/AP<</N 7 0 R>>>>' },
      { number: 6, body: '<</Type/Annot/Subtype/Stamp/Rect[0 0 10 10]/AP<</N 8 0 R>>>>' },
      { number: 7, body: streamBody(FORM, content) },
      { number: 8, body: streamBody(FORM, `q ${content} Q`) },
    ]);
    convert(document);
    const [first, second] = [7, 8].map(number => {
      const stream = document.get(pdfReference(number, 0));
      return stream.kind === 'stream' ? stream.dictionary.get(pdfName('Resources').bytes) : undefined;
    });
    expect(first?.kind).toBe('reference');
    expect(second).toStrictEqual(first);
    const resources = first?.kind === 'reference' ? document.get(first) : undefined;
    const states = resources?.kind === 'dictionary' ? resources.entries.get(pdfName('ExtGState').bytes) : undefined;
    const category = states?.kind === 'reference' ? document.get(states) : undefined;
    const names = category?.kind === 'dictionary' ? [...category.entries.entries()].map(([name]) => latin1Text(name)) : [];
    expect(names).toStrictEqual(['GS', 'PWOPM0', 'PWOPM1']);
    expect(streamText(document, 7)).toMatch(/^\/GS gs (?:[\d.]+ ){4}k \/PWOPM0 gs\n0 0 5 5 re f\n\/PWOPM1 gs$/u);
  });
});

describe('Type 3 fonts whose Subtype is an indirect name', () => {
  it.each(routes)('converts the glyph colours of a font reached through $route', ({ select, objects }) => {
    const direct = convertedGlyph(select, objects, '/Subtype/Type3');
    expect(direct.content).not.toBe('1000 0 d0 1 0 0 rg 0 0 5 5 re f');
    expect(convertedGlyph(select, objects, '/Subtype 13 0 R')).toStrictEqual({ glyphs: 1, content: direct.content });
  });
});

const CAL_RGB = '[/CalRGB<</WhitePoint[0.9505 1 1.089]/Gamma[1.8 1.8 1.8]/Matrix[0.4497 0.2446 0.0252 0.3163 0.672 0.1412 0.1845 0.0833 0.9227]>>]';
const NAMED_GLYPH = { number: 6, body: streamBody('', '1000 0 d0 /CS1 cs 1 0 0 sc 0 0 5 5 re f') };
const SHOW_F = 'BT /F 12 Tf (A) Tj ET';

/** The glyph content the pass writes for font 5 when the font's own Resources defines CS1 as `space`. */
const ownSpaceGlyph = (space: string): string => {
  const document = carrierPdf('/Resources<</Font<</F 5 0 R>>>>', [NAMED_GLYPH, { number: 5, body: type3(6, `/Resources<</ColorSpace<</CS1 ${space}>>>>`) }]);
  convertOtherCarriers(document, OPTIONS);
  return streamText(document, 6);
};

describe('Type 3 fonts without Resources that a form selects', () => {
  // ISO 32000-1:2008, Table 112: when a Type 3 font has no Resources, its glyph descriptions look names up in the resource dictionary of the page on which the font is used.
  it.each(routes)(
    'converts a glyph with the colour space the page names when the form shows the font it selects through $route',
    ({ select, show, objects }) => {
      const document = carrierPdf(
        '/Resources<</ColorSpace<</CS1/DeviceRGB>>/XObject<</Fm 9 0 R>>>>',
        [
          ...objects,
          NAMED_GLYPH,
          { number: 5, body: type3(6, '') },
          { number: 9, body: streamBody(`${FORM}/Resources<</ColorSpace<</CS1 ${CAL_RGB}>>${select}>>`, show) },
        ],
        '/Fm Do',
      );
      convertOtherCarriers(document, OPTIONS);
      expect(ownSpaceGlyph('/DeviceRGB')).not.toBe(ownSpaceGlyph(CAL_RGB));
      expect(streamText(document, 6)).toBe(ownSpaceGlyph('/DeviceRGB'));
    },
  );
});

describe('Type 3 fonts without Resources that nothing shows', () => {
  // A glyph that nothing shows paints nothing, so it keeps the conversion it had before shown glyphs were followed: with the resource dictionary that names its font.
  it.each(routes)('converts a glyph with the colour space of the form that selects the font through $route', ({ select, objects }) => {
    const document = carrierPdf(
      '/Resources<</ColorSpace<</CS1/DeviceRGB>>/XObject<</Fm 9 0 R>>>>',
      [
        ...objects,
        NAMED_GLYPH,
        { number: 5, body: type3(6, '') },
        { number: 9, body: streamBody(`${FORM}/Resources<</ColorSpace<</CS1 ${CAL_RGB}>>${select}>>`, '') },
      ],
      '/Fm Do',
    );
    convertOtherCarriers(document, OPTIONS);
    expect(streamText(document, 6)).toBe(ownSpaceGlyph(CAL_RGB));
  });
});

/** How the page selects Type 3 fonts 5 and 7, which share glyph 6, and shows the glyph with each: from its Font category, or only through graphics states. */
const sharingRoutes = [
  { route: 'its Font resources', select: '/Font<</F 5 0 R/G 7 0 R>>', show: 'BT /F 12 Tf (A) Tj /G 12 Tf (A) Tj ET', objects: [] },
  {
    route: 'graphics states',
    select: '/ExtGState<</GA 8 0 R/GB 9 0 R>>',
    show: '/GA gs BT (A) Tj ET /GB gs BT (A) Tj ET',
    objects: [
      { number: 8, body: '<</Type/ExtGState/Font[5 0 R 12]>>' },
      { number: 9, body: '<</Type/ExtGState/Font[7 0 R 12]>>' },
    ],
  },
] as const;

/** A page selecting fonts 5 and 7, whose own Resources define the CS1 that their shared glyph 6 names as `first` and `second`, and showing the glyph with `show`. */
const sharedGlyphPdf = (route: (typeof sharingRoutes)[number], first: string, second: string): LoadedDocument =>
  carrierPdf(
    `/Resources<<${route.select}>>`,
    [
      ...route.objects,
      NAMED_GLYPH,
      { number: 5, body: type3(6, `/Resources<</ColorSpace<</CS1 ${first}>>>>`) },
      { number: 7, body: type3(6, `/Resources<</ColorSpace<</CS1 ${second}>>>>`) },
    ],
    route.show,
  );

describe('a Type 3 glyph that two fonts share', () => {
  it.each(sharingRoutes)('refuses, before writing the glyph, fonts selected through $route whose resources convert the glyph differently', route => {
    const document = sharedGlyphPdf(route, '/DeviceRGB', CAL_RGB);
    expect(() => convertOtherCarriers(document, OPTIONS)).toThrow(expect.objectContaining({ constructor: UnsupportedFeatureError, reason: 'shared-carrier' }));
    expect(streamText(document, 6)).toBe('1000 0 d0 /CS1 cs 1 0 0 sc 0 0 5 5 re f');
  });

  it.each(sharingRoutes)('converts the glyph once for fonts selected through $route whose resources define its names alike', route => {
    const document = sharedGlyphPdf(route, '/DeviceRGB', '/DeviceRGB');
    expect(convertOtherCarriers(document, OPTIONS).glyphs).toBe(1);
    expect(streamText(document, 6)).toBe(ownSpaceGlyph('/DeviceRGB'));
  });
});

// 64 by 64 RGB samples convert to 16,384 CMYK bytes, more than an image the pass keeps inline.
const LARGE_INLINE_IMAGE = `BI /W 64 /H 64 /CS /RGB /BPC 8 ID\n${'A'.repeat(64 * 64 * 3)}\nEI`;

/** Glyph contents whose conversion needs a resource the converter generates, with the reason it is refused, and the same content without that need. */
const generatedResources = [
  {
    needs: 'overprint states',
    glyph: '1000 0 d0 /OP gs 1 0 0 rg 0 0 5 5 re f',
    plain: '1000 0 d0 1 0 0 rg 0 0 5 5 re f',
    reason: 'overprint-mode-change',
  },
  {
    needs: 'an image XObject',
    glyph: `1000 0 d0 ${LARGE_INLINE_IMAGE}`,
    plain: '1000 0 d0 BI /W 1 /H 1 /CS /RGB /BPC 8 ID\nAAA\nEI',
    reason: 'color-operator',
  },
] as const;

const generatedPdf = (select: string, objects: ReadonlyArray<TestObject>, glyph: string, show?: string): LoadedDocument =>
  carrierPdf(
    `/Resources<<${select}>>`,
    [...objects, { number: 5, body: type3(6, '/Resources<</ExtGState<</OP<</OP true/op true/OPM 1>>>>>>') }, { number: 6, body: streamBody('', glyph) }],
    show,
  );

describe('Type 3 glyphs whose conversion needs a generated resource', () => {
  // ISO 32000-1:2008, Table 112: glyph descriptions look names up in the font's Resources, or the page's when it has none, so a resource the converter adds to the glyph stream itself names nothing.
  it.each(routes.flatMap(route => generatedResources.map(item => ({ ...route, ...item }))))(
    'refuses a glyph that needs $needs, shown through $route, before writing it',
    ({ select, objects, glyph, reason, show }) => {
      const document = generatedPdf(select, objects, glyph, show);
      expect(() => convertOtherCarriers(document, OPTIONS)).toThrow(expect.objectContaining({ constructor: ValidationError, reason }));
      expect(streamText(document, 6)).toBe(glyph);
    },
  );

  it.each(routes.flatMap(route => generatedResources.map(item => ({ ...route, ...item }))))(
    'converts the same glyph without $needs, selected through $route',
    ({ select, objects, plain }) => {
      const document = generatedPdf(select, objects, plain);
      expect(convertOtherCarriers(document, OPTIONS).glyphs).toBe(1);
      expect(streamText(document, 6)).not.toBe(plain);
    },
  );
});

/** A document with one page per entry, each with the entry appended to its dictionary and content `content`; page `index` is object 100 + 2 × index and its content object 101 + 2 × index. */
const pagesPdf = (pages: ReadonlyArray<string>, objects: ReadonlyArray<TestObject>, content = '0 0 1 1 re f'): LoadedDocument =>
  loadDocument(
    buildPdf([
      {
        xref: 'classic',
        objects: [
          { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
          { number: 2, body: `<</Type/Pages/Kids[${pages.map((_, index) => `${String(100 + 2 * index)} 0 R`).join(' ')}]/Count ${String(pages.length)}>>` },
          ...pages.flatMap((page, index) => [
            { number: 100 + 2 * index, body: `<</Type/Page/Parent 2 0 R/MediaBox[0 0 100 100]/Contents ${String(101 + 2 * index)} 0 R${page}>>` },
            { number: 101 + 2 * index, body: streamBody('', content) },
          ]),
          ...objects,
        ],
        trailer: '/Root 1 0 R',
      },
    ]).bytes,
  );

/** Pages whose resources define the CS1 that glyph 6 names alike, as colour space object 20, without sharing one dictionary that holds it; page `index` has `page(index)` appended. */
const alikePages = [
  {
    shape: 'every page names one Resources holding a direct font with direct Resources',
    page: () => '/Resources 7 0 R',
    objects: [{ number: 7, body: `<</Font<</F ${type3(6, '/Resources<</ColorSpace<</CS1 20 0 R>>>>')}>>>>` }],
  },
  {
    shape: 'every page has direct Resources and the font has none',
    page: () => '/Resources<</ColorSpace<</CS1 20 0 R>>/Font<</F 5 0 R>>>>',
    objects: [{ number: 5, body: type3(6, '') }],
  },
  {
    shape: 'every page holds its own direct copy of a font with direct Resources',
    page: () => `/Resources<</Font<</F ${type3(6, '/Resources<</ColorSpace<</CS1 20 0 R>>>>')}>>>>`,
    objects: [],
  },
  {
    shape: 'every page has direct Resources with a graphics state of its own and the font has none',
    page: (index: number) => `/Resources<</ColorSpace<</CS1 20 0 R>>/ExtGState<</GS${String(index)}<</LW 1>>>>/Font<</F 5 0 R>>>>`,
    objects: [{ number: 5, body: type3(6, '') }],
  },
  {
    shape: 'every page has direct Resources with a colour space of its own and the font has none',
    page: (index: number) => `/Resources<</ColorSpace<</CS1 20 0 R/CS${String(index + 2)}/DeviceGray>>/Font<</F 5 0 R>>>>`,
    objects: [{ number: 5, body: type3(6, '') }],
  },
] as const;

/** Direct page Resources for font 5, which has none, whose CS1 holds object 30 in an entry colour conversion ignores, beside a colour space of the page's own. */
const unrelatedEntryPage = (index: number): string =>
  `/Resources<</ColorSpace<</CS1[/CalRGB<</WhitePoint[0.9505 1 1.089]/Extra 30 0 R>>]/CS${String(index + 2)}/DeviceGray>>/Font<</F 5 0 R>>>>`;

/** How often converting `count` pages of `unrelatedEntryPage` reads object 30. */
const unrelatedEntryReads = (count: number): number => {
  const document = pagesPdf(
    Array.from({ length: count }, (_, index) => unrelatedEntryPage(index)),
    [NAMED_GLYPH, { number: 5, body: type3(6, '') }, { number: 30, body: '<</Unrelated 2 0 R>>' }],
  );
  const internals = internalsOf(document);
  if (internals === undefined) {
    throw new Error('document internals are missing');
  }
  const resolve = vi.spyOn(internals.objects, 'resolve');
  expect(convertOtherCarriers(document, OPTIONS).glyphs).toBe(1);
  return resolve.mock.calls.filter(([number]) => number === 30).length;
};

describe('a Type 3 glyph that pages define alike', () => {
  it.each(alikePages)('reads its colour space as often for 6 pages as for 3 when $shape', ({ page, objects }) => {
    const colourSpaceReads = (count: number): number => {
      const document = pagesPdf(
        Array.from({ length: count }, (_, index) => page(index)),
        [...objects, NAMED_GLYPH, { number: 20, body: CAL_RGB }],
      );
      const internals = internalsOf(document);
      if (internals === undefined) {
        throw new Error('document internals are missing');
      }
      const resolve = vi.spyOn(internals.objects, 'resolve');
      expect(convertOtherCarriers(document, OPTIONS).glyphs).toBe(1);
      expect(streamText(document, 6)).toBe(ownSpaceGlyph(CAL_RGB));
      return resolve.mock.calls.filter(([number]) => number === 20).length;
    };
    expect(colourSpaceReads(6)).toBe(colourSpaceReads(3));
  });

  it('reads an object that only an entry of its colour space that conversion ignores holds as often for two pages as for one', () => {
    expect(unrelatedEntryReads(2)).toBe(unrelatedEntryReads(1));
  });
});

/** How many resource dictionary lookups converting `count` pages takes, where page `index` names CS1 as object 1000 in a ColorSpace category of its own beside a colour space CS2 of its own. */
const pageSpaceLookups = (count: number): number => {
  const document = pagesPdf(
    Array.from({ length: count }, (_, index) => `/Resources<</ColorSpace<</CS1 1000 0 R/CS2 ${String(2000 + index)} 0 R>>/Font<</F 5 0 R>>>>`),
    [NAMED_GLYPH, { number: 5, body: type3(6, '') }, { number: 1000, body: CAL_RGB }],
  );
  const lookups = vi.spyOn(PdfDictionaryEntries.prototype, 'get');
  try {
    expect(convertOtherCarriers(document, OPTIONS).glyphs).toBe(1);
    return lookups.mock.calls.length;
  } finally {
    lookups.mockRestore();
  }
};

describe('a Type 3 glyph whose pages name its colour space in categories of their own', () => {
  it('takes at most twice the lookups for twice the pages', () => {
    expect(pageSpaceLookups(120)).toBeLessThanOrEqual(2 * pageSpaceLookups(60));
  });

  // The pages' colour spaces are compared by the values they resolve to, so equal colour spaces held by different objects convert the glyph alike.
  it('converts the glyph once for pages that show it and name equal colour spaces through different objects', () => {
    const document = pagesPdf(
      [1000, 1001].map(number => `/Resources<</ColorSpace<</CS1 ${String(number)} 0 R>>/Font<</F 5 0 R>>>>`),
      [NAMED_GLYPH, { number: 5, body: type3(6, '') }, { number: 1000, body: CAL_RGB }, { number: 1001, body: CAL_RGB }],
      SHOW_F,
    );
    expect(convertOtherCarriers(document, OPTIONS).glyphs).toBe(1);
    expect(streamText(document, 6)).toBe(ownSpaceGlyph(CAL_RGB));
  });
});

/** A glyph that names CS1 and graphics state GS1 and paints DeviceRGB, which ISO 32000-1:2008, 8.6.5.6 has DefaultRGB remap. */
const RESOURCE_GLYPH = { number: 6, body: streamBody('', '1000 0 d0 /GS1 gs /CS1 cs 1 0 0 sc 0 0 5 5 re f 0 0 1 rg 5 5 5 5 re f') };

/** Direct page Resources for font 5, which has none, whose ColorSpace category holds `colorSpaces` and whose GS1 selects `intent`. */
const pageResources = (colorSpaces: string, intent = '/Perceptual'): string =>
  `/Resources<</Font<</F 5 0 R>>/ExtGState<</GS1<</RI${intent}>>>>/ColorSpace<<${colorSpaces}>>>>`;

/** Pairs of pages whose Resources convert glyph 6 differently, each differing in one entry the glyph's conversion reads; object 21 is the name Cal. */
const differingPages = [
  { differs: 'the CS1 it names', first: pageResources('/CS1/DeviceRGB'), second: pageResources(`/CS1 ${CAL_RGB}`) },
  { differs: 'a DefaultRGB beside an alike CS1', first: pageResources('/CS1/DeviceRGB'), second: pageResources(`/CS1/DeviceRGB/DefaultRGB ${CAL_RGB}`) },
  { differs: 'the intent of the GS1 it names', first: pageResources('/CS1/DeviceRGB'), second: pageResources('/CS1/DeviceRGB', '/AbsoluteColorimetric') },
  {
    differs: 'the colour space named by the object that CS1 names',
    first: pageResources('/CS1 21 0 R/Cal/DeviceRGB'),
    second: pageResources(`/CS1 21 0 R/Cal ${CAL_RGB}`),
  },
] as const;

const DIFFERING_OBJECTS = [RESOURCE_GLYPH, { number: 5, body: type3(6, '') }, { number: 21, body: '/Cal' }] as const;

/** The glyph content the pass writes for a one-page document whose page has `page` appended and shows the glyph. */
const singlePageGlyph = (page: string): string => {
  const document = pagesPdf([page], DIFFERING_OBJECTS, SHOW_F);
  convertOtherCarriers(document, OPTIONS);
  return streamText(document, 6);
};

describe('a Type 3 glyph without font Resources that pages define differently', () => {
  it.each(differingPages)('refuses pages that show the glyph and differ in $differs before writing it', ({ first, second }) => {
    expect(singlePageGlyph(first)).not.toBe(singlePageGlyph(second));
    const document = pagesPdf([first, second], DIFFERING_OBJECTS, SHOW_F);
    expect(() => convertOtherCarriers(document, OPTIONS)).toThrow(expect.objectContaining({ constructor: UnsupportedFeatureError, reason: 'shared-carrier' }));
    expect(streamText(document, 6)).toBe('1000 0 d0 /GS1 gs /CS1 cs 1 0 0 sc 0 0 5 5 re f 0 0 1 rg 5 5 5 5 re f');
  });

  // The base of an Indexed space, the alternate of a Separation space and the underlying space of a Pattern space are colour spaces that may be resource names, and the glyph shown on a page without that name cannot be converted there.
  it.each(['[/Indexed/Base 0 <ff0000>]', '[/Separation/Spot/Base<</FunctionType 2/Domain[0 1]/C0[1 1 1]/C1[1 0 0]/N 1>>]', '[/Pattern/Base]'])(
    'refuses a second page without the Base that CS1 %s names',
    space => {
      const first = pageResources(`/CS1 ${space}/Base/DeviceRGB`);
      expect(() => singlePageGlyph(first)).not.toThrow();
      const document = pagesPdf([first, pageResources(`/CS1 ${space}`)], DIFFERING_OBJECTS, SHOW_F);
      expect(() => convertOtherCarriers(document, OPTIONS)).toThrow(expect.objectContaining({ constructor: ValidationError, reason: 'color-space' }));
      expect(streamText(document, 6)).toBe('1000 0 d0 /GS1 gs /CS1 cs 1 0 0 sc 0 0 5 5 re f 0 0 1 rg 5 5 5 5 re f');
    },
  );

  it('converts the glyph for pages whose Resources differ only in entries it does not name', () => {
    const second = '/Resources<</Font<</F 5 0 R>>/ExtGState<</GS1<</RI/Perceptual>>/GS2<</RI/Saturation>>>>/ColorSpace<</CS1/DeviceRGB/CS2/DeviceGray>>>>';
    const document = pagesPdf([pageResources('/CS1/DeviceRGB'), second], DIFFERING_OBJECTS, SHOW_F);
    expect(convertOtherCarriers(document, OPTIONS).glyphs).toBe(1);
    expect(streamText(document, 6)).toBe(singlePageGlyph(pageResources('/CS1/DeviceRGB')));
  });
});

const SPACE_OBJECTS = [50, 51, 52].map(number => ({ number, body: CAL_RGB }));

/** A page showing glyph 6 with Type 3 fonts 5, 7 and 8, which share it and whose own Resources name CS1 as colour space objects `spaces`, each holding the same CalRGB space. */
const threeFontsPdf = (spaces: readonly [number, number, number]): LoadedDocument =>
  carrierPdf(
    '/Resources<</Font<</F 5 0 R/G 7 0 R/H 8 0 R>>>>',
    [
      NAMED_GLYPH,
      ...SPACE_OBJECTS,
      ...([5, 7, 8] as const).map((number, index) => ({ number, body: type3(6, `/Resources<</ColorSpace<</CS1 ${String(spaces[index])} 0 R>>>>`) })),
    ],
    'BT /F 12 Tf (A) Tj /G 12 Tf (A) Tj /H 12 Tf (A) Tj ET',
  );

describe('a Type 3 glyph that three fonts share', () => {
  // Fonts are compared by the values their resources resolve to for the glyph's names, so equal colour spaces held by different objects convert the glyph alike.
  it('converts the glyph once when the fonts name equal colour spaces for it through different objects', () => {
    const document = threeFontsPdf([50, 51, 52]);
    expect(convertOtherCarriers(document, OPTIONS).glyphs).toBe(1);
    expect(streamText(document, 6)).toBe(ownSpaceGlyph(CAL_RGB));
  });

  it('converts the glyph once when the fonts name one colour space object', () => {
    const document = threeFontsPdf([50, 50, 50]);
    expect(convertOtherCarriers(document, OPTIONS).glyphs).toBe(1);
    expect(streamText(document, 6)).toBe(ownSpaceGlyph(CAL_RGB));
  });
});

const STATE_SPACE_TEXT = '1000 0 d0 /G gs /CS1 cs 0 0 0 1 sc 0 0 5 5 re f';

/** `count` Type 3 fonts that share glyph 6, which selects graphics state G and colour space CS1, and whose Resources share ColorSpace category 20, where CS1 is object 21, but each hold a G of their own with a different line width; CS1 names DeviceCMYK, so converting the glyph changes nothing and writes nothing. */
const stateFontsPdf = (count: number): LoadedDocument => {
  const fonts = Array.from({ length: count }, (_, index) => ({
    number: 100 + index,
    body: type3(6, `/Resources<</ColorSpace 20 0 R/ExtGState<</G<</LW ${String(index)}>>>>>>`),
  }));
  return carrierPdf(
    `/Resources<</Font<<${fonts.map(({ number }) => `/F${String(number)} ${String(number)} 0 R`).join('')}>>>>`,
    [{ number: 6, body: streamBody('', STATE_SPACE_TEXT) }, { number: 20, body: '<</CS1 21 0 R>>' }, { number: 21, body: '/DeviceCMYK' }, ...fonts],
    `BT ${fonts.map(({ number }) => `/F${String(number)} 12 Tf (A) Tj`).join(' ')} ET`,
  );
};

/** `stateFontsPdf(count)`, with how often the work on it so far has read colour space object 21. */
const watchedStateFonts = (count: number) => {
  const document = stateFontsPdf(count);
  const internals = internalsOf(document);
  if (internals === undefined) {
    throw new Error('document internals are missing');
  }
  const resolve = vi.spyOn(internals.objects, 'resolve');
  return { document, spaceReads: () => resolve.mock.calls.filter(([number]) => number === 21).length };
};

describe('a Type 3 glyph that fonts with graphics states of their own share', () => {
  // Conversion reads a graphics state's intent, overprint entries and font, so states that differ only in line width convert the glyph alike, and its colour space is resolved once for the scan.
  it('is converted for two fonts whose states differ only in line width, reading its colour space as often as for one font', () => {
    const one = watchedStateFonts(1);
    expect(convertOtherCarriers(one.document, OPTIONS).glyphs).toBe(0);
    const two = watchedStateFonts(2);
    expect(convertOtherCarriers(two.document, OPTIONS).glyphs).toBe(0);
    expect(two.spaceReads()).toBe(one.spaceReads());
    expect(streamText(two.document, 6)).toBe(STATE_SPACE_TEXT);
  });
});

const STATE_GLYPH = { number: 6, body: streamBody('', '1000 0 d0 /GS1 gs 1 0 0 rg 0 0 5 5 re f') };

/** Ways for fonts to share the dictionary that a ColorSpace category holds under GS1, a name glyph 6 uses only for a graphics state, with the path to that dictionary from object 50. */
const sharedValues = [
  { shape: 'name one indirect ColorSpace category', resources: '/Resources<</ColorSpace 50 0 R>>', holder: '<</GS1<</A 1/B 2/C 3>>>>', path: ['GS1'] },
  {
    shape: 'name one indirect Resources dictionary with a direct ColorSpace category',
    resources: '/Resources 50 0 R',
    holder: '<</ColorSpace<</GS1<</A 1/B 2/C 3>>>>>>',
    path: ['ColorSpace', 'GS1'],
  },
] as const;

/** How often converting `count` Type 3 fonts that share glyph 6 and whose Resources share a dictionary as `fixture` describes reads the entries of that dictionary. */
const sharedValueReads = (fixture: (typeof sharedValues)[number], count: number): number => {
  const fonts = Array.from({ length: count }, (_, index) => ({ number: 100 + index, body: type3(6, fixture.resources) }));
  const document = carrierPdf(`/Resources<</Font<<${fonts.map(({ number }) => `/F${String(number)} ${String(number)} 0 R`).join('')}>>>>`, [
    STATE_GLYPH,
    { number: 50, body: fixture.holder },
    ...fonts,
  ]);
  const value = fixture.path.reduce<PdfObject | undefined>(
    (object, key) =>
      object?.kind === 'dictionary' ? inOperation(() => internalsOf(document)?.objects.deref(object.entries.get(pdfName(key).bytes))) : undefined,
    inOperation(() => internalsOf(document)?.objects.deref(pdfReference(50, 0))),
  );
  if (value?.kind !== 'dictionary') {
    throw new Error('the GS1 dictionary is missing');
  }
  const reads = vi.spyOn(PdfDictionaryEntries.prototype, 'entries');
  try {
    expect(convertOtherCarriers(document, OPTIONS).glyphs).toBe(1);
    return reads.mock.contexts.filter(context => context === value.entries).length;
  } finally {
    reads.mockRestore();
  }
};

describe('a value that the resources of fonts sharing a Type 3 glyph hold', () => {
  // Comparing the fonts' resources reads each value once, so a large value that many fonts share costs its size once rather than once for each font.
  it.each(sharedValues)('is read as often for four fonts as for two when the fonts $shape', fixture => {
    expect(sharedValueReads(fixture, 4)).toBe(sharedValueReads(fixture, 2));
  });
});

/** Resources dictionaries 60 that fonts sharing glyph 6 all name, whose ColorSpace category is object 50, beside an ExtGState category stored in one of two ways; checking the document reads Resources 60 once however many fonts name it. */
const sharedCategories = [
  { states: 'no ExtGState category', resources: '<</ColorSpace 50 0 R>>' },
  { states: 'a direct ExtGState category', resources: '<</ColorSpace 50 0 R/ExtGState<</GS9<</LW 1>>>>>>' },
] as const;

/** How often converting `count` Type 3 fonts that share glyph 6 and Resources 60 as `fixture` gives it reads ColorSpace category 50. */
const sharedCategoryReads = (fixture: (typeof sharedCategories)[number], count: number): number => {
  const fonts = Array.from({ length: count }, (_, index) => ({ number: 100 + index, body: type3(6, '/Resources 60 0 R') }));
  const document = carrierPdf(`/Resources<</Font<<${fonts.map(({ number }) => `/F${String(number)} ${String(number)} 0 R`).join('')}>>>>`, [
    NAMED_GLYPH,
    { number: 50, body: '<</CS1/DeviceRGB>>' },
    { number: 60, body: fixture.resources },
    ...fonts,
  ]);
  const internals = internalsOf(document);
  if (internals === undefined) {
    throw new Error('document internals are missing');
  }
  const resolve = vi.spyOn(internals.objects, 'resolve');
  expect(convertOtherCarriers(document, OPTIONS).glyphs).toBe(1);
  expect(streamText(document, 6)).toBe(ownSpaceGlyph('/DeviceRGB'));
  return resolve.mock.calls.filter(([number]) => number === 50).length;
};

describe('an indirect category that the resources of fonts sharing a Type 3 glyph name', () => {
  // An object reads alike wherever it is named, so comparing the fonts' resources reads it once for each glyph, which keeps a category too large for the parsed object cache from being parsed again for each font.
  it.each(sharedCategories)('is read as often for four fonts as for two beside $states', fixture => {
    expect(sharedCategoryReads(fixture, 4)).toBe(sharedCategoryReads(fixture, 2));
  });
});

/** How often converting `count` Type 3 fonts, which share glyph 6, ExtGState category 70 and colour space object 200 for CS1, asks category 70 whether a name the converter gives overprint states is taken; category 70 already holds the first two. */
const overprintNameChecks = (count: number): number => {
  const fonts = Array.from({ length: count }, (_, index) => ({
    number: 100 + index,
    body: type3(6, '/Resources<</ExtGState 70 0 R/ColorSpace<</CS1 200 0 R>>>>'),
  }));
  const document = carrierPdf(`/Resources<</Font<<${fonts.map(({ number }) => `/F${String(number)} ${String(number)} 0 R`).join('')}>>>>`, [
    NAMED_GLYPH,
    { number: 70, body: '<</PWOPM0<</OPM 0>>/PWOPM1<</OPM 1>>>>' },
    ...fonts,
    { number: 200, body: CAL_RGB },
  ]);
  const category = inOperation(() => internalsOf(document)?.objects.deref(pdfReference(70, 0)));
  if (category?.kind !== 'dictionary') {
    throw new Error('the ExtGState category is missing');
  }
  const checks = vi.spyOn(PdfDictionaryEntries.prototype, 'has');
  try {
    expect(convertOtherCarriers(document, OPTIONS).glyphs).toBe(1);
    return checks.mock.calls.filter(([key], index) => checks.mock.contexts[index] === category.entries && latin1Text(key).startsWith('PWOPM')).length;
  } finally {
    checks.mockRestore();
  }
};

describe('the overprint state names of a Type 3 glyph that many fonts share', () => {
  // A converted glyph that needs overprint states is refused, so its conversion does not look for names that new states could take.
  it('are not looked for in the ExtGState category of its fonts', () => {
    expect(overprintNameChecks(3)).toBe(0);
  });
});

const squareAnnotation = (entries: string): string => `<</Type/Annot/Subtype/Square/Rect[0 0 10 10]${entries}>>`;

/** The Annots of each page of a document whose pages hold `annots`, with the annotations that are objects in place of the references to them, after conversion, and how many it counted. */
const convertedAnnots = (annots: ReadonlyArray<string>, objects: ReadonlyArray<TestObject> = []) => {
  const document = loadDocument(
    buildPdf([
      {
        xref: 'classic',
        objects: [
          { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
          { number: 2, body: `<</Type/Pages/Kids[${annots.map((_, index) => `${String(20 + index)} 0 R`).join(' ')}]/Count ${String(annots.length)}>>` },
          ...annots.map((value, index) => ({ number: 20 + index, body: `<</Type/Page/Parent 2 0 R/MediaBox[0 0 100 100]/Annots ${value}>>` })),
          ...objects,
        ],
        trailer: '/Root 1 0 R',
      },
    ]).bytes,
  );
  const { annotations } = convertOtherCarriers(document, OPTIONS);
  const pages = annots.map((_, index) => {
    const page = document.get(pdfReference(20 + index, 0));
    const value = page.kind === 'dictionary' ? page.entries.get(pdfName('Annots').bytes) : undefined;
    const array = value?.kind === 'reference' ? document.get(value) : value;
    return array?.kind === 'array' ? array.items.map(item => (item.kind === 'reference' ? document.get(item) : item)) : undefined;
  });
  return { annotations, pages };
};

// ISO 32000-1:2008, 7.3.10 and Table 30: an annotation can be a direct item of an Annots array, which can be an object itself.
describe('annotations held directly in an Annots array', () => {
  const COLORS = '/C[0 0 1]/IC[1 0 0]/MK<</BG[0 1 0]/R 90>>';
  const GRAY = squareAnnotation('/C[0.5]');

  const indirect = convertedAnnots(
    ['[5 0 R 6 0 R]'],
    [
      { number: 5, body: squareAnnotation(COLORS) },
      { number: 6, body: GRAY },
    ],
  );

  it.each([
    { held: 'a page', annots: `[${squareAnnotation(COLORS)}${GRAY}]`, objects: [] },
    { held: 'an array of its own', annots: '7 0 R', objects: [{ number: 7, body: `[${squareAnnotation(COLORS)}${GRAY}]` }] },
    { held: 'a page beside one that is an object', annots: `[${squareAnnotation(COLORS)} 6 0 R]`, objects: [{ number: 6, body: GRAY }] },
  ])('are converted in $held as those that are objects are', ({ annots, objects }) => {
    expect(convertedAnnots([annots], objects)).toStrictEqual(indirect);
    expect(convertedAnnots([`[${GRAY}]`]).annotations).toBe(0);
  });

  it('are converted once in an array that two pages share', () => {
    const [page] = indirect.pages;
    expect(convertedAnnots(['7 0 R', '7 0 R'], [{ number: 7, body: `[${squareAnnotation(COLORS)}${GRAY}]` }])).toStrictEqual({
      annotations: 1,
      pages: [page, page],
    });
  });
});
