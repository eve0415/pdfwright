import type { LoadedDocument, LoadOptions } from '../document/loadDocument.ts';
import type { PdfFunction } from '../function/pdfFunction.ts';
import type { PdfDirectObject, PdfObject } from '../object/pdfObject.ts';
import type { TestObject } from '../testing/pdfBuilder.ts';
import type { ShadingConversionReport } from './convertShadings.ts';
import type { CarrierSeen, ResourceCarrier } from './resourceCarriers.ts';

import { describe, expect, it, vi } from 'vitest';

import fograBytes from '../../../../tests/fixtures/icc/fogra28l.icc?icc-bytes';
import srgbBytes from '../../../../tests/fixtures/icc/sRGB.icm?icc-bytes';
import { createColorTransform } from '../color/createColorTransform.ts';
import { internalsOf } from '../document/documentInternals.ts';
import { loadDocument } from '../document/loadDocument.ts';
import { ResourceLimitError } from '../error/resourceLimitError.ts';
import { ValidationError } from '../error/validationError.ts';
import { decodedData as decodedDataRaw } from '../font/fontValues.ts';
import { createPdfFunction } from '../function/pdfFunction.ts';
import { parseIccProfile } from '../icc/iccProfile.ts';
import { PdfDictionaryEntries } from '../object/pdfDictionaryEntries.ts';
import { pdfName, pdfReference } from '../object/pdfObject.ts';
import { contiguousStreamBytes } from '../object/streamBytes.ts';
import { inOperation, inOperationOf } from '../testing/inOperation.ts';
import { buildPdf, latin1Text, streamBody } from '../testing/pdfBuilder.ts';

import { convertIndexedSpaces as convertIndexedSpacesRaw } from './convertIndexed.ts';
import { convertShadings as convertShadingsRaw } from './convertShadings.ts';
import { convertSpotSpaces as convertSpotSpacesRaw } from './convertSpots.ts';
import { convertToCmyk } from './convertToCmyk.ts';
import { carrierSeen, resourceCarriers as resourceCarriersRaw } from './resourceCarriers.ts';

const convertShadings = inOperationOf(convertShadingsRaw);
const convertIndexedSpaces = inOperationOf(convertIndexedSpacesRaw);
const convertSpotSpaces = inOperationOf(convertSpotSpacesRaw);
const resourceCarriers = inOperationOf(resourceCarriersRaw);
const decodedData = inOperationOf(decodedDataRaw);

const source = parseIccProfile(srgbBytes);
const destination = parseIccProfile(fograBytes);
const rgbTransform = createColorTransform({ kind: 'icc', profile: source }, destination, { intent: 'relativeColorimetric', blackPointCompensation: true });

const PATTERN = '/Type/Pattern/PatternType 1/PaintType 1/TilingType 1/BBox[0 0 10 10]/XStep 10/YStep 10';
const TYPE3 =
  '/Type/Font/Subtype/Type3/FontBBox[0 0 1000 1000]/FontMatrix[0.001 0 0 0.001 0 0]/CharProcs<</A 6 0 R>>/Encoding<</Type/Encoding/Differences[65/A]>>/FirstChar 65/LastChar 65/Widths[1000]';
const OWN_INDEXED = '/Resources<</ColorSpace<</CS1[/Indexed/DeviceRGB 0 <ff8040>]>>>>';
const OWN_SPOT = '/Resources<</ColorSpace<</CS1[/Separation/Spot/DeviceRGB<</FunctionType 2/Domain[0 1]/C0[1 1 1]/C1[1 0 0]/N 1>>]>>>>';
const OWN_SHADING =
  '/Resources<</Shading<</Sh1<</ShadingType 2/ColorSpace/DeviceRGB/Coords[0 0 10 0]/Function<</FunctionType 2/Domain[0 1]/C0[1 0 0]/C1[0 0 1]/N 1>>>>>>>>';
const FULL_OPTIONS = { sourceRgbProfile: srgbBytes, outputProfile: fograBytes, outputIntent: { outputConditionIdentifier: 'FOGRA28' } } as const;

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

const cmykOf = (...rgb: ReadonlyArray<number>): Float64Array => {
  const output = new Float64Array(4);
  rgbTransform.convert(Float64Array.from(rgb), output);
  return output;
};

const close = (actual: ReadonlyArray<number>, expected: Float64Array): boolean =>
  actual.length === expected.length && actual.every((value, index) => Math.abs(value - (expected[index] ?? Number.NaN)) <= 0.005);

// ISO 32000-1:2008, 8.6.6.3: one lookup entry per index, each holding one colour in the base space.
const lookupOf = (rgb: ReadonlyArray<number>): Uint8Array => {
  const output = new Uint8Array((rgb.length / 3) * 4);
  rgbTransform.convertRow8(Uint8Array.from(rgb), output, rgb.length / 3);
  return output;
};

const decodedObject = (document: LoadedDocument, object: PdfObject): PdfObject => {
  const internals = internalsOf(document);
  if (internals === undefined) {
    throw new Error('document internals are missing');
  }
  if (object.kind !== 'stream') {
    return object;
  }
  const data = decodedData(internals, object);
  if (typeof data === 'string') {
    throw new TypeError(data);
  }
  return { kind: 'stream', dictionary: object.dictionary, data };
};

const functionOf = (document: LoadedDocument, value: PdfDirectObject | undefined): PdfFunction => {
  if (value === undefined) {
    throw new Error('function is missing');
  }
  const resolve = (item: PdfDirectObject): PdfObject => decodedObject(document, item.kind === 'reference' ? document.get(item) : item);
  return createPdfFunction(resolve(value), resolve);
};

const deref = (document: LoadedDocument, value: PdfDirectObject | undefined): PdfObject | undefined =>
  inOperation(() => internalsOf(document)?.objects.deref(value));

const entriesOf = (value: PdfObject | undefined): PdfDictionaryEntries | undefined => {
  if (value?.kind === 'dictionary') {
    return value.entries;
  }
  return value?.kind === 'stream' ? value.dictionary : undefined;
};

const ownResource = (document: LoadedDocument, owner: number, category: string, name: string): PdfObject | undefined => {
  const resources = entriesOf(deref(document, entriesOf(document.get(pdfReference(owner, 0)))?.get(pdfName('Resources').bytes)));
  return deref(document, entriesOf(deref(document, resources?.get(pdfName(category).bytes)))?.get(pdfName(name).bytes));
};

const indexedLookup = (space: PdfObject | undefined) => {
  const [, base, , lookup] = space?.kind === 'array' ? space.items : [];
  if (base?.kind !== 'name' || lookup?.kind !== 'string') {
    throw new Error('Indexed space is missing');
  }
  return { base: new TextDecoder('latin1').decode(base.bytes), lookup: lookup.bytes };
};

const expectIndexed = (space: PdfObject | undefined): void => {
  expect(indexedLookup(space)).toStrictEqual({ base: 'DeviceCMYK', lookup: lookupOf([255, 128, 64]) });
};

const expectSpot = (document: LoadedDocument, space: PdfObject | undefined): void => {
  const items = space?.kind === 'array' ? space.items : [];
  const tint = functionOf(document, items.at(3));
  expect(items.at(2)).toStrictEqual(pdfName('DeviceCMYK'));
  expect([close(tint([0]), cmykOf(1, 1, 1)), close(tint([1]), cmykOf(1, 0, 0))]).toStrictEqual([true, true]);
};

const expectShading = (document: LoadedDocument, shading: PdfObject | undefined): void => {
  if (shading?.kind !== 'dictionary') {
    throw new Error('carrier shading is missing');
  }
  const evaluate = functionOf(document, shading.entries.get(pdfName('Function').bytes));
  expect(shading.entries.get(pdfName('ColorSpace').bytes)).toStrictEqual(pdfName('DeviceCMYK'));
  expect([close(evaluate([0]), cmykOf(1, 0, 0)), close(evaluate([1]), cmykOf(0, 0, 1))]).toStrictEqual([true, true]);
};

const streamText = (document: LoadedDocument, number: number): string => {
  const stream = decodedObject(document, document.get(pdfReference(number, 0)));
  if (stream.kind !== 'stream') {
    throw new Error('stream is missing');
  }
  return latin1Text(contiguousStreamBytes(stream.data));
};

/** The carriers each pass reaches; `own` is the resource dictionary text the carrier holds and `paint` the operators that use it. */
const carriers = (own: string, paint: string) => [
  {
    carrier: 'a tiling pattern',
    page: '/Resources<</Pattern<</P 5 0 R>>>>',
    objects: [{ number: 5, body: streamBody(`${PATTERN}${own}`, paint) }],
    owner: 5,
  },
  {
    carrier: 'a Type 3 font',
    page: '/Resources<</Font<</F 5 0 R>>>>',
    objects: [
      { number: 5, body: `<<${TYPE3}${own}>>` },
      { number: 6, body: streamBody('', `1000 0 d0 ${paint} 0 0 500 500 re f`) },
    ],
    owner: 5,
  },
  {
    carrier: 'an appearance stream',
    page: '/Resources<<>>/Annots[5 0 R]',
    objects: [
      { number: 5, body: '<</Type/Annot/Subtype/Square/Rect[0 0 10 10]/AP<</N 6 0 R>>>>' },
      { number: 6, body: streamBody(`/Type/XObject/Subtype/Form/BBox[0 0 10 10]${own}`, paint) },
    ],
    owner: 6,
  },
  {
    carrier: 'an appearance subdictionary state',
    page: '/Resources<<>>/Annots[5 0 R]',
    objects: [
      { number: 5, body: '<</Type/Annot/Subtype/Widget/Rect[0 0 10 10]/AS/On/AP<</D<</On 6 0 R>>>>>>' },
      { number: 6, body: streamBody(`/Type/XObject/Subtype/Form/BBox[0 0 10 10]${own}`, paint) },
    ],
    owner: 6,
  },
  {
    carrier: 'a form that only a tiling pattern uses',
    page: '/Resources<</Pattern<</P 5 0 R>>>>',
    objects: [
      { number: 5, body: streamBody(`${PATTERN}/Resources<</XObject<</Fm 6 0 R>>>>`, '/Fm Do') },
      { number: 6, body: streamBody(`/Type/XObject/Subtype/Form/BBox[0 0 10 10]${own}`, paint) },
    ],
    owner: 6,
  },
  {
    carrier: 'a form that only a Type 3 glyph uses',
    page: '/Resources<</Font<</F 5 0 R>>>>',
    objects: [
      { number: 5, body: `<<${TYPE3}/Resources<</XObject<</Fm 7 0 R>>>>>>` },
      { number: 6, body: streamBody('', '1000 0 d0 /Fm Do') },
      { number: 7, body: streamBody(`/Type/XObject/Subtype/Form/BBox[0 0 10 10]${own}`, paint) },
    ],
    owner: 7,
  },
  {
    carrier: 'a form that only an appearance uses',
    page: '/Resources<<>>/Annots[5 0 R]',
    objects: [
      { number: 5, body: '<</Type/Annot/Subtype/Square/Rect[0 0 10 10]/AP<</N 6 0 R>>>>' },
      { number: 6, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 10 10]/Resources<</XObject<</Fm 7 0 R>>>>', '/Fm Do') },
      { number: 7, body: streamBody(`/Type/XObject/Subtype/Form/BBox[0 0 10 10]${own}`, paint) },
    ],
    owner: 7,
  },
];

// ISO 32000-1:2008, 7.8.3: a pattern, a Type 3 font, an appearance stream and a form each name resources in their own resource dictionary.
describe('Indexed spaces in resource carriers', () => {
  it.each(carriers(OWN_INDEXED, '/CS1 cs 0 sc'))('converts a lookup in the own Resources of $carrier', ({ page, objects, owner }) => {
    const document = carrierPdf(page, objects);
    expect(convertIndexedSpaces(document, { sourceRgbProfile: source, outputProfile: destination }).indexed).toBe(1);
    expectIndexed(ownResource(document, owner, 'ColorSpace', 'CS1'));
  });

  it('converts a tiling pattern reached from the page and from a form once, and stops at a pattern that names itself', () => {
    const document = carrierPdf('/Resources<</Pattern<</P 5 0 R>>/XObject<</Fm 6 0 R>>>>', [
      { number: 5, body: streamBody(`${PATTERN}/Resources<</Pattern<</Self 5 0 R>>/ColorSpace<</CS1[/Indexed/DeviceRGB 0 <ff8040>]>>>>`, '/CS1 cs 0 sc') },
      { number: 6, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 10 10]/Resources<</Pattern<</P 5 0 R>>>>', '/Pattern cs /P scn 0 0 10 10 re f') },
    ]);
    expect(convertIndexedSpaces(document, { sourceRgbProfile: source, outputProfile: destination }).indexed).toBe(1);
    expectIndexed(ownResource(document, 5, 'ColorSpace', 'CS1'));
  });

  it('converts a tiling pattern lookup without changing its painted index when the whole document is converted', () => {
    const document = carrierPdf(
      '/Resources<</Pattern<</P 5 0 R>>>>',
      [{ number: 5, body: streamBody(`${PATTERN}${OWN_INDEXED}`, '/CS1 cs 0 sc 0 0 10 10 re f') }],
      '/Pattern cs /P scn 0 0 100 100 re f',
    );
    expect(convertToCmyk(document, FULL_OPTIONS).indexed.indexed).toBe(1);
    expectIndexed(ownResource(document, 5, 'ColorSpace', 'CS1'));
    expect(streamText(document, 5)).toBe('/CS1 cs 0 sc 0 0 10 10 re f');
  });

  it('converts an appearance stream lookup when the whole document is converted and saved', () => {
    const document = carrierPdf('/Resources<<>>/Annots[5 0 R]', [
      { number: 5, body: '<</Type/Annot/Subtype/Square/Rect[0 0 10 10]/F 4/AP<</N 6 0 R>>>>' },
      { number: 6, body: streamBody(`/Type/XObject/Subtype/Form/BBox[0 0 10 10]${OWN_INDEXED}`, '/CS1 cs 0 sc 0 0 10 10 re f 0 1 0 rg 0 0 5 5 re f') },
    ]);
    const report = convertToCmyk(document, FULL_OPTIONS);
    const reloaded = loadDocument(document.save().toBytes());
    expect(report.indexed.indexed).toBe(1);
    expectIndexed(ownResource(reloaded, 6, 'ColorSpace', 'CS1'));
  });
});

describe('spot spaces in resource carriers', () => {
  it.each(carriers(OWN_SPOT, '/CS1 cs 1 scn'))('converts a Separation alternate in the own Resources of $carrier', ({ page, objects, owner }) => {
    const document = carrierPdf(page, objects);
    expect(convertSpotSpaces(document, { sourceRgbProfile: source, outputProfile: destination }).separations).toBe(1);
    expectSpot(document, ownResource(document, owner, 'ColorSpace', 'CS1'));
  });

  it('converts a tiling pattern Separation alternate when the whole document is converted', () => {
    const document = carrierPdf(
      '/Resources<</Pattern<</P 5 0 R>>>>',
      [{ number: 5, body: streamBody(`${PATTERN}${OWN_SPOT}`, '/CS1 cs 1 scn 0 0 10 10 re f') }],
      '/Pattern cs /P scn 0 0 100 100 re f',
    );
    expect(convertToCmyk(document, FULL_OPTIONS).spots.separations).toBe(1);
    expectSpot(document, ownResource(document, 5, 'ColorSpace', 'CS1'));
  });

  it('converts a Type 3 font Separation alternate when the whole document is converted and saved', () => {
    const document = carrierPdf(
      '/Resources<</Font<</F 5 0 R>>>>',
      [
        { number: 5, body: `<<${TYPE3}${OWN_SPOT}>>` },
        { number: 6, body: streamBody('', '1000 0 d0 /CS1 cs 1 scn 0 0 500 500 re f') },
      ],
      'BT /F 12 Tf 10 10 Td (A) Tj ET',
    );
    const report = convertToCmyk(document, FULL_OPTIONS);
    const reloaded = loadDocument(document.save().toBytes());
    expect(report.spots.separations).toBe(1);
    expectSpot(reloaded, ownResource(reloaded, 5, 'ColorSpace', 'CS1'));
  });
});

describe('direct shadings in resource carriers', () => {
  it.each(carriers(OWN_SHADING, '/Sh1 sh'))('converts a direct shading in the own Resources of $carrier', ({ page, objects, owner }) => {
    const document = carrierPdf(page, objects);
    expect(convertShadings(document, { sourceRgbProfile: source, outputProfile: destination }).shadings).toBe(1);
    expectShading(document, ownResource(document, owner, 'Shading', 'Sh1'));
  });

  it('converts a direct shading in a tiling pattern when the whole document is converted', () => {
    const document = carrierPdf(
      '/Resources<</Pattern<</P 5 0 R>>>>',
      [{ number: 5, body: streamBody(`${PATTERN}${OWN_SHADING}`, '/Sh1 sh') }],
      '/Pattern cs /P scn 0 0 100 100 re f',
    );
    expect(convertToCmyk(document, FULL_OPTIONS).shadings.shadings).toBe(1);
    expectShading(document, ownResource(document, 5, 'Shading', 'Sh1'));
  });
});

const INDEXED = '[/Indexed/DeviceRGB 0 <ff8040>]';
const SPOT = '[/Separation/Spot/DeviceRGB<</FunctionType 2/Domain[0 1]/C0[1 1 1]/C1[1 0 0]/N 1>>]';
const SHADING = '<</ShadingType 2/ColorSpace/DeviceRGB/Coords[0 0 10 0]/Function<</FunctionType 2/Domain[0 1]/C0[1 0 0]/C1[0 0 1]/N 1>>>>';
const GLYPH = { number: 6, body: streamBody('', '1000 0 d0 0 0 500 500 re f') };

/** Follows dictionary keys from an indirect object, dereferencing each step. */
const at = (document: LoadedDocument, owner: number, keys: ReadonlyArray<string>): PdfObject | undefined =>
  keys.reduce<PdfObject | undefined>((value, key) => deref(document, entriesOf(value)?.get(pdfName(key).bytes)), document.get(pdfReference(owner, 0)));

const passes = [
  {
    pass: 'Indexed',
    category: 'ColorSpace',
    value: INDEXED,
    convert: (document: LoadedDocument) => convertIndexedSpaces(document, { sourceRgbProfile: source, outputProfile: destination }).indexed,
    check: (_document: LoadedDocument, value: PdfObject | undefined) => {
      expectIndexed(value);
    },
  },
  {
    pass: 'spot',
    category: 'ColorSpace',
    value: SPOT,
    convert: (document: LoadedDocument) => convertSpotSpaces(document, { sourceRgbProfile: source, outputProfile: destination }).separations,
    check: expectSpot,
  },
  {
    pass: 'shading',
    category: 'Shading',
    value: SHADING,
    convert: (document: LoadedDocument) => convertShadings(document, { sourceRgbProfile: source, outputProfile: destination }).shadings,
    check: expectShading,
  },
];

const directFont = (category: string, value: string, extra = ''): string => `<<${TYPE3}/Resources<</${category}<</X1 ${value}>>${extra}>>>>`;

/** Holders of a direct Type 3 font that each also hold an entry X0 of their own, so a replacement that drops either one shows. */
const fontHolders = (category: string, value: string) =>
  [
    {
      holder: 'a page',
      page: `/Resources<</${category}<</X0 ${value}>>/Font<</F ${directFont(category, value)}>>>>`,
      objects: [GLYPH],
      paths: [
        [3, ['Resources', category, 'X0']],
        [3, ['Resources', 'Font', 'F', 'Resources', category, 'X1']],
      ],
    },
    {
      holder: 'a form',
      page: '/Resources<</XObject<</Fm 5 0 R>>>>',
      objects: [
        GLYPH,
        {
          number: 5,
          body: streamBody(
            `/Type/XObject/Subtype/Form/BBox[0 0 10 10]/Resources<</${category}<</X0 ${value}>>/Font<</F ${directFont(category, value)}>>>>`,
            '',
          ),
        },
      ],
      paths: [
        [5, ['Resources', category, 'X0']],
        [5, ['Resources', 'Font', 'F', 'Resources', category, 'X1']],
      ],
    },
    {
      holder: 'an indirect Font category',
      page: `/Resources<</${category}<</X0 ${value}>>/Font 5 0 R>>`,
      objects: [GLYPH, { number: 5, body: `<</F ${directFont(category, value)}>>` }],
      paths: [
        [3, ['Resources', category, 'X0']],
        [3, ['Resources', 'Font', 'F', 'Resources', category, 'X1']],
      ],
    },
    {
      holder: 'another direct Type 3 font',
      page: `/Resources<</Font<</F <<${TYPE3}/Resources<</${category}<</X0 ${value}>>/Font<</G ${directFont(category, value)}>>>>>>>>>>`,
      objects: [GLYPH],
      paths: [
        [3, ['Resources', 'Font', 'F', 'Resources', category, 'X0']],
        [3, ['Resources', 'Font', 'F', 'Resources', 'Font', 'G', 'Resources', category, 'X1']],
      ],
    },
  ] as const;

describe('direct Type 3 fonts', () => {
  it.each(passes.flatMap(pass => fontHolders(pass.category, pass.value).map(holder => ({ ...pass, ...holder }))))(
    'converts the $pass entry of a direct Type 3 font in $holder and keeps the holder entry converted',
    ({ convert, check, page, objects, paths }) => {
      // ISO 32000-1:2008, Table 112: a Type 3 font dictionary holds the Resources its glyph descriptions name, wherever the font dictionary itself is stored.
      const document = carrierPdf(page, objects);
      expect(convert(document)).toBe(2);
      for (const [owner, keys] of paths) {
        check(document, at(document, owner, keys));
      }
    },
  );

  it('converts the resources and glyph colours of a direct Type 3 font when the whole document is converted and saved', () => {
    const document = carrierPdf(
      `/Resources<</ColorSpace<</X0 ${INDEXED}>>/Font<</F <<${TYPE3}/Resources<</ColorSpace<</CS1 ${INDEXED}/Sp ${SPOT}>>/Shading<</Sh1 ${SHADING}>>>>>>>>>>`,
      [{ number: 6, body: streamBody('', '1000 0 d0 /CS1 cs 0 sc 0 0 500 500 re f /Sp cs 1 scn 0 0 5 5 re f /Sh1 sh 0 1 0 rg 0 0 5 5 re f') }],
      '/X0 cs 0 sc 0 0 10 10 re f BT /F 12 Tf 10 10 Td (A) Tj ET',
    );
    const report = convertToCmyk(document, FULL_OPTIONS);
    const reloaded = loadDocument(document.save().toBytes());
    const font = ['Resources', 'Font', 'F', 'Resources'];
    expect([report.indexed.indexed, report.spots.separations, report.shadings.shadings, report.otherCarriers.glyphs]).toStrictEqual([2, 1, 1, 1]);
    expectIndexed(at(reloaded, 3, ['Resources', 'ColorSpace', 'X0']));
    expectIndexed(at(reloaded, 3, [...font, 'ColorSpace', 'CS1']));
    expectSpot(reloaded, at(reloaded, 3, [...font, 'ColorSpace', 'Sp']));
    expectShading(reloaded, at(reloaded, 3, [...font, 'Shading', 'Sh1']));
    const glyph = /^1000 0 d0 \/CS1 cs 0 sc 0 0 500 500 re f \/Sp cs 1 scn 0 0 5 5 re f \/Sh1 sh (\S+) (\S+) (\S+) (\S+) k 0 0 5 5 re f$/u.exec(
      streamText(reloaded, 6),
    );
    expect(close((glyph?.slice(1) ?? []).map(Number), cmykOf(0, 1, 0))).toBe(true);
  });
});

describe('Type 3 fonts that a graphics state selects', () => {
  // ISO 32000-1:2008, Table 58: a graphics state parameter dictionary's Font entry is an array whose first element is an indirect reference to a font dictionary.
  const page = '/Resources<</ExtGState<</GS1 7 0 R>>>>';
  const state = { number: 7, body: '<</Type/ExtGState/Font[5 0 R 12]>>' };

  it.each(passes)('converts the $pass entry of a Type 3 font reached only through a graphics state', ({ category, value, convert, check }) => {
    const document = carrierPdf(page, [state, GLYPH, { number: 5, body: directFont(category, value) }], '/GS1 gs BT (A) Tj ET');
    expect(convert(document)).toBe(1);
    check(document, ownResource(document, 5, category, 'X1'));
  });

  it('converts the resources and glyph colours of a Type 3 font reached only through a graphics state when the whole document is converted', () => {
    const document = carrierPdf(
      page,
      [
        state,
        { number: 5, body: directFont('ColorSpace', INDEXED) },
        { number: 6, body: streamBody('', '1000 0 d0 /X1 cs 0 sc 0 0 500 500 re f 0 1 0 rg 0 0 5 5 re f') },
      ],
      '/GS1 gs BT (A) Tj ET',
    );
    const report = convertToCmyk(document, FULL_OPTIONS);
    expect([report.indexed.indexed, report.otherCarriers.glyphs]).toStrictEqual([1, 1]);
    expectIndexed(ownResource(document, 5, 'ColorSpace', 'X1'));
    const glyph = /^1000 0 d0 \/X1 cs 0 sc 0 0 500 500 re f (\S+) (\S+) (\S+) (\S+) k 0 0 5 5 re f$/u.exec(streamText(document, 6));
    expect(close((glyph?.slice(1) ?? []).map(Number), cmykOf(0, 1, 0))).toBe(true);
  });
});

const sampled = (document: LoadedDocument, owner: number, keys: ReadonlyArray<string>): ReadonlyArray<number> => {
  const shading = at(document, owner, keys);
  return functionOf(document, shading?.kind === 'dictionary' ? shading.entries.get(pdfName('Function').bytes) : undefined)([0.5]);
};

describe('rendering intents of direct shadings in resource carriers', () => {
  const directCarrier = {
    carrier: 'a direct Type 3 font',
    page: `/Resources<</Font<</F <<${TYPE3}${OWN_SHADING}>>>>>>`,
    objects: [{ number: 6, body: streamBody('', '1000 0 d0 /Perceptual ri /Sh1 sh') }],
    owner: 3,
    keys: ['Resources', 'Font', 'F', 'Resources', 'Shading', 'Sh1'],
  };
  const cases = [...carriers(OWN_SHADING, '/Perceptual ri /Sh1 sh').map(item => ({ ...item, keys: ['Resources', 'Shading', 'Sh1'] })), directCarrier];

  it.each(cases)('samples a shading in $carrier with the intent its content selects', ({ page, objects, owner, keys }) => {
    // ISO 32000-1:2008, 8.6.5.8: the ri operator sets the rendering intent that colour conversion of later painting uses.
    const converted = (intent: 'document' | 'perceptual' | 'relativeColorimetric'): ReadonlyArray<number> => {
      const document = carrierPdf(page, objects);
      convertShadings(document, { sourceRgbProfile: source, outputProfile: destination, intent });
      return sampled(document, owner, keys);
    };
    expect(converted('perceptual')).not.toStrictEqual(converted('relativeColorimetric'));
    expect(converted('document')).toStrictEqual(converted('perceptual'));
  });
});

const glyphFont = (charProcs: number, rest: string): string =>
  `<<${TYPE3.replace('/CharProcs<</A 6 0 R>>', `/CharProcs<</A ${String(charProcs)} 0 R>>`)}${rest}>>`;

/** Direct Type 3 fonts whose resources are reached again through an indirect object, so a walk that expands each path separately never ends or repeats work. */
const sharedFonts = (category: string, value: string) => {
  const depth = 25;
  const fanOut = Array.from({ length: depth }, (_, index) => {
    const next = index === depth - 1 ? '' : `/Font<</F <<${TYPE3}/Resources ${String(8 + index)} 0 R>>/G <<${TYPE3}/Resources ${String(8 + index)} 0 R>>>>`;
    return { number: 7 + index, body: `<</${category}<</X1 ${value}>>${next}>>` };
  });
  return [
    {
      shape: 'names its own Resources',
      page: '/Resources 7 0 R',
      objects: [GLYPH, { number: 7, body: `<</${category}<</X1 ${value}>>/Font<</F <<${TYPE3}/Resources 7 0 R>>>>>>` }],
      count: 2,
      paths: [
        [3, ['Resources', category, 'X1']],
        [3, ['Resources', 'Font', 'F', 'Resources', category, 'X1']],
        [3, ['Resources', 'Font', 'F', 'Resources', 'Font', 'F', 'Resources', category, 'X1']],
      ],
    },
    {
      shape: `shares Resources over ${String(depth)} levels`,
      page: '/Resources 7 0 R',
      objects: [GLYPH, ...fanOut],
      count: depth,
      // Each level is reached from the page through F at every level above it and through G at its own.
      paths: fanOut.map(
        (_, level) =>
          [
            3,
            [
              'Resources',
              ...Array.from({ length: Math.max(0, level - 1) }, () => ['Font', 'F', 'Resources']).flat(),
              ...(level === 0 ? [] : ['Font', 'G', 'Resources']),
              category,
              'X1',
            ],
          ] as const,
      ),
    },
  ] as const;
};

/** Holders that share the dictionary a direct Type 3 font lives in or names, where converting only the first holder leaves the others unconverted. */
const sharingHolders = (category: string, value: string) =>
  [
    {
      holder: 'two fonts share Resources',
      page: `/Resources<</Font<</F <<${TYPE3}/Resources 7 0 R>>/G <<${TYPE3}/Resources 7 0 R>>>>>>`,
      objects: [GLYPH, { number: 7, body: `<</${category}<</X1 ${value}>>>>` }],
      paths: [
        [3, ['Resources', 'Font', 'F', 'Resources', category, 'X1']],
        [3, ['Resources', 'Font', 'G', 'Resources', category, 'X1']],
      ],
    },
    {
      holder: 'fonts nest through Resources',
      page: `/Resources<</Font<</F <<${TYPE3}/Resources 7 0 R>>>>>>`,
      objects: [GLYPH, { number: 7, body: `<</Font<</G <<${TYPE3}/Resources 8 0 R>>>>>>` }, { number: 8, body: `<</${category}<</X1 ${value}>>>>` }],
      paths: [[3, ['Resources', 'Font', 'F', 'Resources', 'Font', 'G', 'Resources', category, 'X1']]],
    },
    {
      holder: 'a page and form share a Font category',
      page: '/Resources<</Font 7 0 R/XObject<</Fm 8 0 R>>>>',
      objects: [
        GLYPH,
        { number: 7, body: `<</F ${directFont(category, value)}>>` },
        { number: 8, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 10 10]/Resources<</Font 7 0 R>>', '') },
      ],
      paths: [
        [3, ['Resources', 'Font', 'F', 'Resources', category, 'X1']],
        [8, ['Resources', 'Font', 'F', 'Resources', category, 'X1']],
      ],
    },
  ] as const;

type Intent = 'document' | 'perceptual' | 'relativeColorimetric';

/** Converts the shading of two direct Type 3 fonts that share one indirect Resources, where only the second font's glyph paints it. */
const sharedShadingSample = (intent: Intent): ReadonlyArray<number> => {
  const document = carrierPdf(`/Resources<</Font<</F ${glyphFont(6, '/Resources 7 0 R')}/G ${glyphFont(8, '/Resources 7 0 R')}>>>>`, [
    GLYPH,
    { number: 7, body: `<</Shading<</Sh1 ${SHADING}>>>>` },
    { number: 8, body: streamBody('', '1000 0 d0 /Perceptual ri /Sh1 sh') },
  ]);
  convertShadings(document, { sourceRgbProfile: source, outputProfile: destination, intent });
  return sampled(document, 3, ['Resources', 'Font', 'G', 'Resources', 'Shading', 'Sh1']);
};

describe('direct Type 3 fonts reached again through an indirect object', () => {
  it.each(passes.flatMap(pass => sharedFonts(pass.category, pass.value).map(shape => ({ ...pass, ...shape }))))(
    'converts the $pass entries of a direct Type 3 font that $shape once each',
    ({ convert, check, page, objects, count, paths }) => {
      const document = carrierPdf(page, objects);
      expect(convert(document)).toBe(count);
      for (const [owner, keys] of paths) {
        check(document, at(document, owner, keys));
      }
    },
  );

  it.each(sharedFonts('ColorSpace', INDEXED))(
    'converts and saves a whole document with a direct Type 3 font that $shape',
    ({ page, objects, count, paths }) => {
      const document = carrierPdf(page, objects, 'BT /F 12 Tf 10 10 Td (A) Tj ET');
      expect(convertToCmyk(document, FULL_OPTIONS).indexed.indexed).toBe(count);
      const reloaded = loadDocument(document.save().toBytes());
      for (const [owner, keys] of paths) {
        expectIndexed(at(reloaded, owner, keys));
      }
    },
  );

  it.each(passes.flatMap(pass => sharingHolders(pass.category, pass.value).map(holder => ({ ...pass, ...holder }))))(
    'converts the shared $pass entry once for every holder when $holder',
    ({ convert, check, page, objects, paths }) => {
      const document = carrierPdf(page, objects);
      expect(convert(document)).toBe(1);
      for (const [owner, keys] of paths) {
        check(document, at(document, owner, keys));
      }
    },
  );

  it('lists a direct Type 3 font once when it sits in the indirect Font category its own Resources names', () => {
    const document = carrierPdf(`/Resources<</Font 7 0 R>>`, [
      GLYPH,
      { number: 7, body: `<</F <<${TYPE3}/Resources<</ColorSpace<</X1 ${INDEXED}>>/Font 7 0 R>>>>>>` },
    ]);
    const internals = internalsOf(document);
    if (internals === undefined) {
      throw new Error('document internals are missing');
    }
    const listed = resourceCarriers(internals, { index: 0, reference: pdfReference(3, 0), resources: document.page(0).resources() }, carrierSeen());
    expect(listed.map(carrier => carrier.owner)).toStrictEqual([{ kind: 'category', reference: pdfReference(7, 0), name: pdfName('F').bytes }]);
  });

  it('converts the shading of a direct Type 3 font whose indirect Resources a luminosity soft-mask group also names', () => {
    const document = carrierPdf(
      `/Resources<</ExtGState<</GS1 9 0 R>>/Font<</F <<${TYPE3}/Resources 7 0 R>>>>>>`,
      [
        GLYPH,
        { number: 7, body: `<</Shading<</Sh1 ${SHADING}>>>>` },
        { number: 8, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 10 10]/Group<</S/Transparency/CS/DeviceRGB>>/Resources 7 0 R', '/Sh1 sh') },
        { number: 9, body: '<</Type/ExtGState/SMask<</S/Luminosity/G 8 0 R>>>>' },
      ],
      '/GS1 gs 0 0 10 10 re f BT /F 12 Tf 10 10 Td (A) Tj ET',
    );
    expect(convertToCmyk(document, FULL_OPTIONS).groups.groups).toBe(1);
    expectShading(document, at(document, 3, ['Resources', 'Font', 'F', 'Resources', 'Shading', 'Sh1']));
  });

  it('samples a shared direct shading with the intent a glyph of the second font selects', () => {
    expect(sharedShadingSample('perceptual')).not.toStrictEqual(sharedShadingSample('relativeColorimetric'));
    expect(sharedShadingSample('document')).toStrictEqual(sharedShadingSample('perceptual'));
  });
});

/** A page that paints indirect shading 7 after selecting Perceptual and then shows a Type 3 glyph whose content follows d0 and whose font names the same shading and a form Fm that paints it. */
const glyphShadingPdf = (glyph: string): LoadedDocument =>
  carrierPdf(
    '/Resources<</Shading<</Sh 7 0 R>>/Font<</F 5 0 R>>>>',
    [
      { number: 5, body: `<<${TYPE3}/Resources<</Shading<</Sh 7 0 R>>/XObject<</Fm 8 0 R>>>>>>` },
      { number: 6, body: streamBody('', `1000 0 d0 ${glyph}`) },
      { number: 7, body: SHADING },
      { number: 8, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 10 10]', '/Sh sh') },
    ],
    '/Perceptual ri /Sh sh BT /F 12 Tf 10 10 Td (A) Tj ET',
  );

const glyphShadingSample = (glyph: string, intent: Intent): ReadonlyArray<number> => {
  const document = glyphShadingPdf(glyph);
  expect(convertShadings(document, { sourceRgbProfile: source, outputProfile: destination, intent }).shadings).toBe(1);
  return sampled(document, 7, []);
};

const refusedGlyphIntent = (glyph: string): ShadingConversionReport =>
  convertShadings(glyphShadingPdf(glyph), { sourceRgbProfile: source, outputProfile: destination, intent: 'document' });

describe('rendering intents of shadings that Type 3 glyphs paint', () => {
  // A glyph description runs in the graphics state of the text-showing operator that shows it, so a glyph that selects no intent paints with that operator's intent.
  it.each(['/Sh sh', 'q /Saturation ri Q /Sh sh', '/Fm Do', 'q /Saturation ri Q /Fm Do'])(
    'samples a shading that the page and a glyph showing %s share with the page intent',
    glyph => {
      expect(glyphShadingSample(glyph, 'perceptual')).not.toStrictEqual(glyphShadingSample(glyph, 'relativeColorimetric'));
      expect(glyphShadingSample(glyph, 'document')).toStrictEqual(glyphShadingSample(glyph, 'perceptual'));
    },
  );

  it.each(['/Saturation ri /Sh sh', '/Saturation ri /Fm Do'])(
    'refuses a shading that a glyph showing %s paints with an intent of its own and the page with another',
    glyph => {
      expect(() => refusedGlyphIntent(glyph)).toThrow(expect.objectContaining({ constructor: ValidationError, reason: 'color-space' }));
      expect(() => refusedGlyphIntent(glyph)).toThrow(/different rendering intents/u);
    },
  );
});

/** A document with one page per entry; page `index` is object 20 + 2 × index and its content object 21 + 2 × index. */
const pagesPdf = (pages: ReadonlyArray<{ page: string; content: string }>, objects: ReadonlyArray<TestObject>, options: LoadOptions = {}): LoadedDocument =>
  loadDocument(
    buildPdf([
      {
        xref: 'classic',
        objects: [
          { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
          { number: 2, body: `<</Type/Pages/Kids[${pages.map((_, index) => `${String(20 + 2 * index)} 0 R`).join(' ')}]/Count ${String(pages.length)}>>` },
          ...pages.flatMap(({ page, content }, index) => [
            { number: 20 + 2 * index, body: `<</Type/Page/Parent 2 0 R/MediaBox[0 0 100 100]/Contents ${String(21 + 2 * index)} 0 R${page}>>` },
            { number: 21 + 2 * index, body: streamBody('', content) },
          ]),
          ...objects,
        ],
        trailer: '/Root 1 0 R',
      },
    ]).bytes,
    options,
  );

const FORM = '/Type/XObject/Subtype/Form/BBox[0 0 10 10]';

/** Form 7 holds a direct shading that the first page names; the second page's appearance paints form 7 after selecting Perceptual. */
const laterAppearancePdf = (firstContent: string): LoadedDocument =>
  pagesPdf(
    [
      { page: '/Resources<</XObject<</F 7 0 R>>>>', content: firstContent },
      { page: '/Resources<<>>/Annots[10 0 R]', content: '0 0 1 1 re f' },
    ],
    [
      { number: 7, body: streamBody(`${FORM}${OWN_SHADING}`, '/Sh1 sh') },
      { number: 10, body: '<</Type/Annot/Subtype/Square/Rect[0 0 10 10]/AP<</N 11 0 R>>>>' },
      { number: 11, body: streamBody(`${FORM}/Resources<</XObject<</F 7 0 R>>>>`, '/Perceptual ri /F Do') },
    ],
  );

const laterAppearanceSample = (intent: Intent): ReadonlyArray<number> => {
  const document = laterAppearancePdf('0 0 1 1 re f');
  convertShadings(document, { sourceRgbProfile: source, outputProfile: destination, intent });
  return sampled(document, 7, ['Resources', 'Shading', 'Sh1']);
};

const refusedLaterAppearance = (): ShadingConversionReport =>
  convertShadings(laterAppearancePdf('/F Do'), { sourceRgbProfile: source, outputProfile: destination, intent: 'document' });

describe('rendering intents of direct shadings in carriers that an earlier page listed', () => {
  it('samples the shading with the intent a later page selects before painting the carrier', () => {
    expect(laterAppearanceSample('perceptual')).not.toStrictEqual(laterAppearanceSample('relativeColorimetric'));
    expect(laterAppearanceSample('document')).toStrictEqual(laterAppearanceSample('perceptual'));
  });

  it('refuses the shading when the first page paints the carrier with another intent', () => {
    expect(refusedLaterAppearance).toThrow(expect.objectContaining({ constructor: ValidationError, reason: 'color-space' }));
    expect(refusedLaterAppearance).toThrow(/different rendering intents/u);
  });
});

/** Form 7 holds a direct shading and selects Perceptual before painting it; it is named as a page form and is also annotation 10's appearance. */
const formAppearances = [
  {
    shape: 'on one page',
    pages: [{ page: '/Resources<</XObject<</F 7 0 R>>>>/Annots[10 0 R]', content: '0 0 1 1 re f' }],
  },
  {
    shape: 'on a later page',
    pages: [
      { page: '/Resources<</XObject<</F 7 0 R>>>>', content: '0 0 1 1 re f' },
      { page: '/Resources<<>>/Annots[10 0 R]', content: '0 0 1 1 re f' },
    ],
  },
];

describe('rendering intents of direct shadings in a form that is also an appearance', () => {
  it.each(formAppearances)('samples the shading with the intent the appearance content selects when the appearance is $shape', ({ pages }) => {
    const sample = (intent: Intent): ReadonlyArray<number> => {
      const document = pagesPdf(pages, [
        { number: 7, body: streamBody(`${FORM}${OWN_SHADING}`, '/Perceptual ri /Sh1 sh') },
        { number: 10, body: '<</Type/Annot/Subtype/Square/Rect[0 0 10 10]/AP<</N 7 0 R>>>>' },
      ]);
      convertShadings(document, { sourceRgbProfile: source, outputProfile: destination, intent });
      return sampled(document, 7, ['Resources', 'Shading', 'Sh1']);
    };
    expect(sample('perceptual')).not.toStrictEqual(sample('relativeColorimetric'));
    expect(sample('document')).toStrictEqual(sample('perceptual'));
  });
});

/** Lists the carriers that page `index` of `document` reaches, with the pass state `seen`. */
const walkPage = (document: LoadedDocument, index: number, seen: CarrierSeen): ReadonlyArray<ResourceCarrier> => {
  const internals = internalsOf(document);
  const entry = internals?.pages[index];
  if (internals === undefined || entry === undefined) {
    throw new Error('document internals are missing');
  }
  return resourceCarriers(internals, { index, reference: entry.reference, resources: document.page(index).resources() }, seen);
};

const PATTERNS = '/Resources<</Pattern<</P1 5 0 R/P2 6 0 R/P3 7 0 R>>>>';
const EMPTY_PATTERNS = [5, 6, 7].map(number => ({ number, body: streamBody(`${PATTERN}/Resources<<>>`, '') }));

const walkPastLimit = (): ReadonlyArray<ResourceCarrier> => walkPage(carrierPdf(PATTERNS, EMPTY_PATTERNS), 0, carrierSeen(2));

describe('the step limit of the carrier walk', () => {
  // A page naming three tiling patterns, each with an empty Resources of its own, takes one step per pattern.
  it('lists every carrier when the walk takes as many steps as the limit', () => {
    expect(walkPage(carrierPdf(PATTERNS, EMPTY_PATTERNS), 0, carrierSeen(3)).map(carrier => carrier.key)).toStrictEqual(['5 0 R', '6 0 R', '7 0 R']);
  });

  it('refuses a walk that takes one step more than the limit', () => {
    expect(walkPastLimit).toThrow(ResourceLimitError);
    expect(walkPastLimit).toThrow(expect.objectContaining({ reason: 'carrier-walk-steps' }));
  });

  it('counts the steps of every page walk that shares the pass state', () => {
    const document = pagesPdf(
      [
        { page: PATTERNS, content: '' },
        { page: PATTERNS, content: '' },
      ],
      EMPTY_PATTERNS,
    );
    const seen = carrierSeen(5);
    expect(walkPage(document, 0, seen)).toHaveLength(3);
    const walkSecond = (): ReadonlyArray<ResourceCarrier> => walkPage(document, 1, seen);
    expect(walkSecond).toThrow(ResourceLimitError);
    expect(walkSecond).toThrow(expect.objectContaining({ reason: 'carrier-walk-steps' }));
  });
});

describe('shading pattern graphics states in the carrier walk', () => {
  it('lists the font once through aliases of two patterns sharing a state, at the step limit', () => {
    const names = Array.from({ length: 32 }, (_, index) => `/P${String(index)} ${index % 2 === 0 ? '5' : '6'} 0 R`).join('');
    const pattern =
      '<</PatternType 2/Shading<</ShadingType 2/ColorSpace/DeviceGray/Coords[0 0 1 0]/Function<</FunctionType 2/Domain[0 1]/N 1>>>>/ExtGState 7 0 R>>';
    const document = carrierPdf(`/Resources<</Pattern<<${names}>>>>`, [
      { number: 5, body: pattern },
      { number: 6, body: pattern },
      { number: 7, body: '<</Font[8 0 R 12]>>' },
      { number: 8, body: `<<${TYPE3}/Resources<<>>>>` },
    ]);
    const walk = (limit: number) => walkPage(document, 0, carrierSeen(limit)).map(carrier => carrier.key);
    expect(walk(33)).toStrictEqual(['8 0 R']);
    const pastLimit = () => walk(32);
    expect(pastLimit).toThrow(ResourceLimitError);
    expect(pastLimit).toThrow(expect.objectContaining({ reason: 'carrier-walk-steps' }));
    expect(pastLimit).toThrow(expect.objectContaining({ code: 'resource-limit' }));
  });
});

const SHARERS = 100;
const sharerForms = Array.from({ length: SHARERS }, (_, index) => `/F${String(index)} ${String(5 + index)} 0 R`).join('');

/** Forms that each name every form through one shared indirect dictionary, so a walk that expands it once per form takes steps quadratic in the form count. */
const sharedDictionaries = [
  {
    shared: 'Resources',
    page: '/Resources 200 0 R',
    form: '/Resources 200 0 R',
    dictionary: `<</XObject<<${sharerForms}>>>>`,
  },
  {
    shared: 'XObject category',
    page: '/Resources<</XObject 200 0 R>>',
    form: '/Resources<</XObject 200 0 R>>',
    dictionary: `<<${sharerForms}>>`,
  },
];

describe('carriers that share an indirect resource dictionary', () => {
  it.each(sharedDictionaries)('lists $shared sharers once each in steps linear in their count', ({ page, form, dictionary }) => {
    const document = carrierPdf(page, [
      ...Array.from({ length: SHARERS }, (_, index) => ({ number: 5 + index, body: streamBody(`${FORM}${form}`, '') })),
      { number: 200, body: dictionary },
    ]);
    const listed = walkPage(document, 0, carrierSeen(3 * SHARERS));
    expect(listed.map(carrier => carrier.key)).toStrictEqual(Array.from({ length: SHARERS }, (_, index) => `${String(5 + index)} 0 R`));
  });
});

/** Direct Type 3 fonts on a cycle back to a dictionary the walk has already reached, with the steps the walk takes and the carriers it lists. */
const fontCycles = [
  {
    shape: 'names the indirect Resources that holds it',
    page: '/Resources 7 0 R',
    dictionary: `<</ColorSpace<</X1 ${INDEXED}>>/Font<</F <<${TYPE3}/Resources 7 0 R>>>>>>`,
    // The font from the page, then the same font from its own Resources, which only records a second place.
    steps: 2,
    owners: [{ kind: 'resources', reference: pdfReference(7, 0) }],
  },
  {
    shape: 'sits in the indirect Font category its own Resources names',
    page: '/Resources<</Font 7 0 R>>',
    dictionary: `<</F <<${TYPE3}/Resources<</ColorSpace<</X1 ${INDEXED}>>/Font 7 0 R>>>>>>`,
    // The font from the page; its own Resources only records a second holder of the category.
    steps: 1,
    owners: [{ kind: 'category', reference: pdfReference(7, 0), name: pdfName('F').bytes }],
  },
];

describe('cycles through direct Type 3 fonts', () => {
  it.each(fontCycles)('lists a direct Type 3 font that $shape once, in a counted number of steps', ({ page, dictionary, steps, owners }) => {
    const seen = carrierSeen(steps);
    const listed = walkPage(carrierPdf(page, [GLYPH, { number: 7, body: dictionary }]), 0, seen);
    expect(listed.map(carrier => carrier.owner)).toStrictEqual(owners);
    expect(seen.steps).toBe(steps);
  });
});

/** A page reaching `depth` tiling patterns, each naming the next, where the innermost holds an Indexed space. */
const nestedPatterns = (depth: number, options: LoadOptions): LoadedDocument =>
  carrierPdf(
    '/Resources<</Pattern<</P 5 0 R>>>>',
    Array.from({ length: depth }, (_, index) => ({
      number: 5 + index,
      body: streamBody(`${PATTERN}${index === depth - 1 ? OWN_INDEXED : `/Resources<</Pattern<</P ${String(6 + index)} 0 R>>>>`}`, '/CS1 cs 0 sc'),
    })),
    '0 0 1 1 re f',
    options,
  );

const convertNested = (depth: number): number =>
  convertIndexedSpaces(nestedPatterns(depth, { maxNesting: 8 }), { sourceRgbProfile: source, outputProfile: destination }).indexed;

describe('the nesting limit of the carrier walk', () => {
  it('converts a lookup in carriers nested as deep as maxNesting', () => {
    expect(convertNested(8)).toBe(1);
  });

  it('refuses carriers nested one level deeper than maxNesting', () => {
    expect(() => convertNested(9)).toThrow(ResourceLimitError);
    expect(() => convertNested(9)).toThrow(expect.objectContaining({ reason: 'max-nesting' }));
  });

  it('converts a lookup in the innermost of 5,000 nested tiling patterns when maxNesting allows it', () => {
    const document = nestedPatterns(5000, { maxNesting: 5000 });
    expect(convertIndexedSpaces(document, { sourceRgbProfile: source, outputProfile: destination }).indexed).toBe(1);
    expectIndexed(ownResource(document, 5004, 'ColorSpace', 'CS1'));
  });

  it('counts the shortest nesting it knows of for forms whose own Resources each name every form', () => {
    const count = 12;
    const all = Array.from({ length: count }, (_, index) => `/F${String(index)} ${String(5 + index)} 0 R`).join('');
    const document = carrierPdf(
      `/Resources<</XObject<<${all}>>>>`,
      Array.from({ length: count }, (_, index) => ({ number: 5 + index, body: streamBody(`${FORM}/Resources<</XObject<<${all}>>>>`, '') })),
      '0 0 1 1 re f',
      { maxNesting: 8 },
    );
    expect(walkPage(document, 0, carrierSeen())).toHaveLength(count);
  });
});

/** One indirect dictionary 200 that a holder reads in two ways, where only the second way reaches a carrier with an Indexed space. */
const doublyRead = [
  {
    reading: 'as an XObject category and as an ExtGState category',
    page: '/Resources<</XObject 200 0 R/ExtGState 200 0 R>>',
    objects: [
      { number: 200, body: '<</GS1 7 0 R>>' },
      { number: 7, body: '<</Type/ExtGState/Font[5 0 R 12]>>' },
      GLYPH,
      { number: 5, body: directFont('ColorSpace', INDEXED) },
    ],
    owner: 5,
  },
  {
    reading: 'as an XObject category and as the Resources of a form in it',
    page: '/Resources<</XObject 200 0 R>>',
    objects: [
      { number: 200, body: '<</Fm 8 0 R/Pattern<</P 9 0 R>>>>' },
      { number: 8, body: streamBody(`${FORM}/Resources 200 0 R`, '') },
      { number: 9, body: streamBody(`${PATTERN}/Resources<</ColorSpace<</X1 ${INDEXED}>>>>`, '') },
    ],
    owner: 9,
  },
];

describe('an indirect dictionary read in two ways', () => {
  it.each(doublyRead)('converts the carrier reached when the dictionary is read $reading', ({ page, objects, owner }) => {
    const document = carrierPdf(page, objects);
    expect(convertIndexedSpaces(document, { sourceRgbProfile: source, outputProfile: destination }).indexed).toBe(1);
    expectIndexed(ownResource(document, owner, 'ColorSpace', 'X1'));
  });
});

/** A page whose Type 3 font 5 holds a direct shading that its glyph paints after selecting Perceptual, and whose annotation names font 5 as an appearance state. */
const fontAppearanceSample = (intent: Intent): ReadonlyArray<number> => {
  const document = carrierPdf('/Resources<</Font<</F 5 0 R>>>>/Annots[10 0 R]', [
    { number: 5, body: `<<${TYPE3}${OWN_SHADING}>>` },
    { number: 6, body: streamBody('', '1000 0 d0 /Perceptual ri /Sh1 sh') },
    { number: 10, body: '<</Type/Annot/Subtype/Widget/Rect[0 0 10 10]/AS/On/AP<</N<</On 5 0 R>>>>>>' },
  ]);
  convertShadings(document, { sourceRgbProfile: source, outputProfile: destination, intent });
  return sampled(document, 5, ['Resources', 'Shading', 'Sh1']);
};

describe('rendering intents of direct shadings in a Type 3 font that an appearance entry names', () => {
  it('samples the shading with the intent the glyph selects', () => {
    expect(fontAppearanceSample('perceptual')).not.toStrictEqual(fontAppearanceSample('relativeColorimetric'));
    expect(fontAppearanceSample('document')).toStrictEqual(fontAppearanceSample('perceptual'));
  });
});

/** Two pages that share indirect Resources 200, which holds a direct Pattern category of three tiling patterns, named by each page or inherited from their page tree node. */
const sharedPageResources = [
  {
    shape: 'each page names it',
    document: () =>
      pagesPdf(
        [
          { page: '/Resources 200 0 R', content: '' },
          { page: '/Resources 200 0 R', content: '' },
        ],
        [...EMPTY_PATTERNS, { number: 200, body: '<</Pattern<</P1 5 0 R/P2 6 0 R/P3 7 0 R>>>>' }],
      ),
  },
  {
    shape: 'the pages inherit it from their page tree node',
    // ISO 32000-1:2008, 7.7.3.4: a page without Resources inherits the value of an ancestor node in the page tree.
    document: () =>
      loadDocument(
        buildPdf([
          {
            xref: 'classic',
            objects: [
              { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
              { number: 2, body: '<</Type/Pages/Kids[20 0 R 22 0 R]/Count 2/Resources 200 0 R>>' },
              { number: 20, body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 100 100]/Contents 21 0 R>>' },
              { number: 21, body: streamBody('', '') },
              { number: 22, body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 100 100]/Contents 23 0 R>>' },
              { number: 23, body: streamBody('', '') },
              ...EMPTY_PATTERNS,
              { number: 200, body: '<</Pattern<</P1 5 0 R/P2 6 0 R/P3 7 0 R>>>>' },
            ],
            trailer: '/Root 1 0 R',
          },
        ]).bytes,
      ),
  },
];

/** How often walking the first `pages` of LARGE_FONT_PAGES pages, each with a resource dictionary of its own that names Font category 200, which holds more fonts than the parsed object cache keeps, reads that category. */
const LARGE_FONT_PAGES = 4;
const largeCategoryReads = (pages: number): number => {
  const document = pagesPdf(
    Array.from({ length: LARGE_FONT_PAGES }, (_, index) => ({
      page: `/Resources<</Font 200 0 R/Properties<</X${String(index)} 1>>>>`,
      content: '0 0 1 1 re f',
    })),
    [
      { number: 200, body: `<<${Array.from({ length: 2000 }, (_, index) => `/F${String(index)} 300 0 R`).join('')}>>` },
      { number: 300, body: '<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>' },
    ],
    { parsedObjectCacheBytes: 1024 },
  );
  const internals = internalsOf(document);
  if (internals === undefined) {
    throw new Error('document internals are missing');
  }
  const seen = carrierSeen();
  const resolve = vi.spyOn(internals.objects, 'resolve');
  for (let index = 0; index < pages; index++) {
    walkPage(document, index, seen);
  }
  return resolve.mock.calls.filter(([number]) => number === 200).length;
};

describe('pages that share an indirect Font category', () => {
  it('reads a Font category too large for the parsed object cache as often for four pages as for one', () => {
    expect(largeCategoryReads(LARGE_FONT_PAGES)).toBe(largeCategoryReads(1));
  });
});

describe('pages that share an indirect Resources dictionary', () => {
  it.each(sharedPageResources)('takes no steps for the entries a later page shares with an earlier one when $shape', ({ document }) => {
    const shared = document();
    const seen = carrierSeen(3);
    expect([walkPage(shared, 0, seen), walkPage(shared, 1, seen)].map(listed => listed.length)).toStrictEqual([3, 0]);
    expect(seen.steps).toBe(3);
  });

  it.each(sharedPageResources)('refuses the walks one step past the limit when $shape', ({ document }) => {
    const shared = document();
    const walkBoth = (): ReadonlyArray<ResourceCarrier> => {
      const seen = carrierSeen(2);
      return [...walkPage(shared, 0, seen), ...walkPage(shared, 1, seen)];
    };
    expect(walkBoth).toThrow(ResourceLimitError);
    expect(walkBoth).toThrow(expect.objectContaining({ reason: 'carrier-walk-steps' }));
  });
});

const fontNames = (count: number): ReadonlyArray<string> => Array.from({ length: count }, (_, index) => `T${String(index)}`);

/** One Font category of `count` direct Type 3 fonts, held in each way a holder can hold it, with the path from page 3 to each font's Indexed space and the lookups the pass converts. */
const manyFonts = [
  {
    holder: 'a page',
    page: (count: number) =>
      `/Resources<</Font<<${fontNames(count)
        .map(name => `/${name} ${directFont('ColorSpace', INDEXED)}`)
        .join('')}>>>>`,
    objects: () => [],
    path: (name: string) => ['Resources', 'Font', name, 'Resources', 'ColorSpace', 'X1'],
    indexed: (count: number) => count,
  },
  {
    holder: 'an indirect Font category',
    page: () => '/Resources<</Font 200 0 R>>',
    objects: (count: number) => [
      {
        number: 200,
        body: `<<${fontNames(count)
          .map(name => `/${name} ${directFont('ColorSpace', INDEXED)}`)
          .join('')}>>`,
      },
    ],
    path: (name: string) => ['Resources', 'Font', name, 'Resources', 'ColorSpace', 'X1'],
    indexed: (count: number) => count,
  },
  {
    holder: 'a page, where every font names one indirect Resources',
    page: (count: number) =>
      `/Resources<</Font<<${fontNames(count)
        .map(name => `/${name} <<${TYPE3}/Resources 200 0 R>>`)
        .join('')}>>>>`,
    objects: () => [{ number: 200, body: `<</ColorSpace<</X1 ${INDEXED}>>>>` }],
    path: (name: string) => ['Resources', 'Font', name, 'Resources', 'ColorSpace', 'X1'],
    indexed: () => 1,
  },
  {
    holder: 'another direct Type 3 font',
    page: (count: number) =>
      `/Resources<</Font<</F <<${TYPE3}/Resources<</Font<<${fontNames(count)
        .map(name => `/${name} ${directFont('ColorSpace', INDEXED)}`)
        .join('')}>>>>>>>>>>`,
    objects: () => [],
    path: (name: string) => ['Resources', 'Font', 'F', 'Resources', 'Font', name, 'Resources', 'ColorSpace', 'X1'],
    indexed: (count: number) => count,
  },
];

describe('many direct Type 3 fonts in one Font category', () => {
  it.each(manyFonts)('writes each object once and copies entries linearly in the fonts when they sit in $holder', ({ page, objects, path, indexed }) => {
    const convert = (count: number) => {
      const document = carrierPdf(page(count), [GLYPH, ...objects(count)]);
      const set = vi.spyOn(document, 'set');
      const object = vi.spyOn(document, 'object');
      const copies = vi.spyOn(PdfDictionaryEntries.prototype, 'set');
      expect(convertIndexedSpaces(document, { sourceRgbProfile: source, outputProfile: destination }).indexed).toBe(indexed(count));
      const counts = { writes: set.mock.calls.length + object.mock.calls.length, copies: copies.mock.calls.length };
      copies.mockRestore();
      for (const name of fontNames(count)) {
        expectIndexed(at(document, 3, path(name)));
      }
      return counts;
    };
    const [one, two, three] = [4, 8, 12].map(convert);
    expect([two?.writes, three?.writes]).toStrictEqual([one?.writes, one?.writes]);
    expect((three?.copies ?? 0) - (two?.copies ?? 0)).toBe((two?.copies ?? 0) - (one?.copies ?? 0));
  });
});

const FONT_SHARERS = 50;

/** Forms that all name one indirect Resources 200, which names every form and holds a direct Font category of one indirect font under many names, with or without one direct Type 3 font beside them, and the steps the walk takes. */
const sharedFontCategories = [
  { fonts: 'only indirect fonts', direct: '', steps: 2 * FONT_SHARERS + 1, carriers: FONT_SHARERS },
  {
    fonts: 'indirect fonts and one direct Type 3 font',
    direct: `/D ${directFont('ColorSpace', INDEXED)}`,
    steps: 3 * FONT_SHARERS + 1,
    carriers: 2 * FONT_SHARERS,
  },
];

describe('a direct Font category in an indirect Resources that many carriers share', () => {
  it.each(sharedFontCategories)('examines a category of $fonts once and counts a step for every entry it queues', ({ direct, steps, carriers }) => {
    const forms = Array.from({ length: FONT_SHARERS }, (_, index) => `/F${String(index)} ${String(5 + index)} 0 R`).join('');
    const names = Array.from({ length: FONT_SHARERS }, (_, index) => `/T${String(index)} 300 0 R`).join('');
    const document = carrierPdf('/Resources<</XObject<</F0 5 0 R>>>>', [
      GLYPH,
      ...Array.from({ length: FONT_SHARERS }, (_, index) => ({ number: 5 + index, body: streamBody(`${FORM}/Resources 200 0 R`, '') })),
      { number: 200, body: `<</XObject<<${forms}>>/Font<<${names}${direct}>>>>` },
      { number: 300, body: '<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>' },
    ]);
    const category = deref(document, entriesOf(deref(document, pdfReference(200, 0)))?.get(pdfName('Font').bytes));
    const examined = vi.spyOn(PdfDictionaryEntries.prototype, 'entries');
    const seen = carrierSeen();
    expect(walkPage(document, 0, seen)).toHaveLength(carriers);
    expect(examined.mock.contexts.filter(context => category?.kind === 'dictionary' && context === category.entries)).toHaveLength(1);
    expect(seen.steps).toBe(steps);
  });
});

const ANNOTATION_NUMBERS = [101, 102, 103];
const annotationObjects = ANNOTATION_NUMBERS.map(number => ({ number, body: '<</Type/Annot/Subtype/Square/Rect[0 0 1 1]>>' }));
const annotationList = `[${ANNOTATION_NUMBERS.map(number => `${String(number)} 0 R`).join(' ')}]`;

/** Two pages that list three annotations without appearances, through one shared indirect Annots array or through an array of their own, with the steps the walks take. */
const annotationLists = [
  { lists: 'one indirect Annots array', page: '/Annots 100 0 R', objects: [{ number: 100, body: annotationList }, ...annotationObjects], steps: 3 },
  { lists: 'an Annots array of their own', page: `/Annots${annotationList}`, objects: annotationObjects, steps: 6 },
];

describe('the annotations of the carrier walk', () => {
  it.each(annotationLists)('counts a step for every annotation that two pages list through $lists', ({ page, objects, steps }) => {
    const document = pagesPdf(
      [
        { page, content: '' },
        { page, content: '' },
      ],
      objects,
    );
    const seen = carrierSeen();
    expect([walkPage(document, 0, seen), walkPage(document, 1, seen)].map(listed => listed.length)).toStrictEqual([0, 0]);
    expect(seen.steps).toBe(steps);
  });

  it.each(annotationLists)('refuses annotations that two pages list through $lists one step past the limit', ({ page, objects, steps }) => {
    const document = pagesPdf(
      [
        { page, content: '' },
        { page, content: '' },
      ],
      objects,
    );
    const atLimit = carrierSeen(steps);
    expect([walkPage(document, 0, atLimit), walkPage(document, 1, atLimit)].map(listed => listed.length)).toStrictEqual([0, 0]);
    const walkBoth = (): ReadonlyArray<ResourceCarrier> => {
      const pastLimit = carrierSeen(steps - 1);
      return [...walkPage(document, 0, pastLimit), ...walkPage(document, 1, pastLimit)];
    };
    expect(walkBoth).toThrow(ResourceLimitError);
    expect(walkBoth).toThrow(expect.objectContaining({ reason: 'carrier-walk-steps' }));
  });
});

/** Form 9 paints its direct shading `/Font#2046#20Sh1`, whose name decodes to "Font 46 Sh1", after selecting Perceptual, and the glyph of its direct Type 3 font F paints the font's own direct shading Sh1 after selecting RelativeColorimetric. */
const escapedNamePdf = (): LoadedDocument =>
  carrierPdf(
    '/Resources<</XObject<</Fm 9 0 R>>>>',
    [
      {
        number: 9,
        body: streamBody(
          `${FORM}/Resources<</Shading<</Font#2046#20Sh1 ${SHADING}>>/Font<</F <<${TYPE3}${OWN_SHADING}>>>>>>`,
          '/Perceptual ri /Font#2046#20Sh1 sh',
        ),
      },
      { number: 6, body: streamBody('', '1000 0 d0 /RelativeColorimetric ri /Sh1 sh') },
    ],
    '/Fm Do',
  );

const escapedNameSamples = (intent: Intent): ReadonlyArray<ReadonlyArray<number>> => {
  const document = escapedNamePdf();
  convertShadings(document, { sourceRgbProfile: source, outputProfile: destination, intent });
  // The name's escaped spaces make it unrepresentable as a pdfName, so its decoded bytes are looked up directly.
  const formShading = deref(document, entriesOf(at(document, 9, ['Resources', 'Shading']))?.get(new TextEncoder().encode('Font 46 Sh1')));
  const formSample = functionOf(document, formShading?.kind === 'dictionary' ? formShading.entries.get(pdfName('Function').bytes) : undefined)([0.5]);
  return [formSample, sampled(document, 9, ['Resources', 'Font', 'F', 'Resources', 'Shading', 'Sh1'])];
};

describe('rendering intents of direct shadings whose names contain spaces', () => {
  it('samples a form shading and a shading of the form’s direct Type 3 font with the intents their own content selects', () => {
    const [perceptual] = escapedNameSamples('perceptual');
    const [, relative] = escapedNameSamples('relativeColorimetric');
    expect(perceptual).not.toStrictEqual(escapedNameSamples('relativeColorimetric')[0]);
    expect(escapedNameSamples('document')).toStrictEqual([perceptual, relative]);
  });
});

// More carriers than V8 accepts as the arguments of one call.
const BROAD_CARRIERS = 150_000;

describe('a page that reaches more carriers than a call takes arguments', () => {
  it('converts the shading of a page whose Font category holds that many direct Type 3 fonts', { timeout: 120_000 }, () => {
    const fonts = Array.from({ length: BROAD_CARRIERS }, (_, index) => `/T${String(index)}<</Subtype/Type3/Resources<<>>>>`).join('');
    // Each font contributes its dictionary and five values or keys in the page's resource dictionary.
    const document = carrierPdf(`/Resources<</Shading<</Sh1 ${SHADING}>>/Font<<${fonts}>>>>`, [], '/Sh1 sh', {
      maxObjectValues: 6 * BROAD_CARRIERS + 100,
    });
    expect(convertShadings(document, { sourceRgbProfile: source, outputProfile: destination }).shadings).toBe(1);
    expectShading(document, at(document, 3, ['Resources', 'Shading', 'Sh1']));
  });
});

const STATE_COUNT = 50;
const STATE_NUMBERS = Array.from({ length: STATE_COUNT }, (_, index) => 100 + index);

/** A page whose ExtGState category names 50 indirect graphics states that select no font, with the number of those states the walk resolves under a step limit, and the error it throws. */
interface StateWalk {
  readonly resolved: number;
  readonly error?: unknown;
}

const walkStates = (maxSteps: number): StateWalk => {
  const document = carrierPdf(
    `/Resources<</ExtGState<<${STATE_NUMBERS.map(number => `/GS${String(number)} ${String(number)} 0 R`).join('')}>>>>`,
    STATE_NUMBERS.map(number => ({ number, body: '<</Type/ExtGState/LW 1>>' })),
  );
  const internals = internalsOf(document);
  if (internals === undefined) {
    throw new Error('document internals are missing');
  }
  const resolve = vi.spyOn(internals.objects, 'resolve');
  const count = (): number => resolve.mock.calls.filter(([number]) => STATE_NUMBERS.includes(number)).length;
  try {
    walkPage(document, 0, carrierSeen(maxSteps));
    return { resolved: count() };
  } catch (error) {
    return { resolved: count(), error };
  }
};

describe('the step limit of the carrier walk over the entries of one category', () => {
  it('resolves every graphics state of a category when the walk takes as many steps as the limit', () => {
    expect(walkStates(STATE_COUNT)).toStrictEqual({ resolved: STATE_COUNT });
  });

  it.each([1, STATE_COUNT - 1])('stops resolving graphics states once the walk takes one step more than a limit of %i', limit => {
    const { resolved, error } = walkStates(limit);
    expect(error).toBeInstanceOf(ResourceLimitError);
    expect(error).toMatchObject({ reason: 'carrier-walk-steps' });
    expect(resolved).toBe(limit);
  });
});

const STALE = { generationMismatch: 'null' } as const;

/** Dictionary 200, reached first through a reference to generation 1, which reads as null, and then through a valid reference to generation 0, with the path to the Indexed space only the valid reference reaches. */
const staleThenValid = [
  {
    reached: 'as a Font category',
    page: '/Resources<</Font 200 1 R/XObject<</Fm 9 0 R>>>>',
    objects: [
      GLYPH,
      { number: 9, body: streamBody(`${FORM}/Resources<</Font 200 0 R>>`, '') },
      { number: 200, body: `<</F ${directFont('ColorSpace', INDEXED)}>>` },
    ],
    owner: 9,
    keys: ['Resources', 'Font', 'F', 'Resources', 'ColorSpace', 'X1'],
  },
  {
    reached: 'as an XObject category',
    page: '/Resources<</XObject 200 1 R/Pattern<</P 9 0 R>>>>',
    objects: [
      { number: 9, body: streamBody(`${PATTERN}/Resources<</XObject 200 0 R>>`, '') },
      { number: 10, body: streamBody(`${FORM}/Resources<</ColorSpace<</X1 ${INDEXED}>>>>`, '') },
      { number: 200, body: '<</Fm 10 0 R>>' },
    ],
    owner: 10,
    keys: ['Resources', 'ColorSpace', 'X1'],
  },
  {
    reached: 'as an ExtGState category',
    page: '/Resources<</ExtGState 200 1 R/XObject<</Fm 9 0 R>>>>',
    objects: [
      GLYPH,
      { number: 5, body: directFont('ColorSpace', INDEXED) },
      { number: 7, body: '<</Type/ExtGState/Font[5 0 R 12]>>' },
      { number: 9, body: streamBody(`${FORM}/Resources<</ExtGState 200 0 R>>`, '') },
      { number: 200, body: '<</GS1 7 0 R>>' },
    ],
    owner: 5,
    keys: ['Resources', 'ColorSpace', 'X1'],
  },
  {
    reached: 'as the Resources of a direct Type 3 font',
    page: `/Resources<</Font<</F <<${TYPE3}/Resources 200 1 R>>/G <<${TYPE3}/Resources 200 0 R>>>>>>`,
    objects: [GLYPH, { number: 200, body: `<</ColorSpace<</X1 ${INDEXED}>>>>` }],
    owner: 3,
    keys: ['Resources', 'Font', 'G', 'Resources', 'ColorSpace', 'X1'],
  },
];

/** Form 200 holds a direct shading that it paints, and the page paints it after selecting Perceptual; an annotation names generation 1 of it as its appearance, which reads as null. */
const staleAppearanceSample = (intent: Intent): ReadonlyArray<number> => {
  const document = carrierPdf(
    '/Resources<</XObject<</Fm 200 0 R>>>>/Annots[10 0 R]',
    [
      { number: 10, body: '<</Type/Annot/Subtype/Square/Rect[0 0 10 10]/AP<</N 200 1 R>>>>' },
      { number: 200, body: streamBody(`${FORM}${OWN_SHADING}`, '/Sh1 sh') },
    ],
    '/Perceptual ri /Fm Do',
    STALE,
  );
  convertShadings(document, { sourceRgbProfile: source, outputProfile: destination, intent });
  return sampled(document, 200, ['Resources', 'Shading', 'Sh1']);
};

describe('references to another generation that read as null', () => {
  // ISO 32000-1:2008, 7.3.10: a reference to an object that does not exist is a reference to the null object.
  it.each(staleThenValid)(
    'converts the carrier that a valid reference reaches after a stale one to dictionary 200 $reached',
    ({ page, objects, owner, keys }) => {
      const document = carrierPdf(page, objects, '0 0 1 1 re f', STALE);
      expect(convertIndexedSpaces(document, { sourceRgbProfile: source, outputProfile: destination }).indexed).toBe(1);
      expectIndexed(at(document, owner, keys));
    },
  );

  it('samples a form shading with the intent of the page that paints it when a stale appearance reference names the form', () => {
    expect(staleAppearanceSample('perceptual')).not.toStrictEqual(staleAppearanceSample('relativeColorimetric'));
    expect(staleAppearanceSample('document')).toStrictEqual(staleAppearanceSample('perceptual'));
  });
});

/** Forms 10 to 9 + `depth`, each painting the next one twice, so the innermost form, which holds a direct shading, sits on 2^depth paths; the page paints the outermost form, or names only a coloured tiling pattern that paints it. */
const doublingChains = [
  { painter: 'the page', page: '/Resources<</XObject<</N 10 0 R>>>>', content: '/N Do', objects: [] },
  {
    painter: 'a tiling pattern the page names but never paints',
    page: '/Resources<</Pattern<</P 9 0 R>>>>',
    content: '0 0 1 1 re f',
    objects: [{ number: 9, body: streamBody(`${PATTERN}/Resources<</XObject<</N 10 0 R>>>>`, '/N Do') }],
  },
];

// Form 9 has no Resources, so its Sh1 is the page's shading 7 whether the page paints it directly or through form 10, whose own Sh1 is shading 8 (ISO 32000-1:2008, 7.8.3).
const secondFormSamples = (intent: Intent): ReadonlyArray<ReadonlyArray<number>> => {
  const document = carrierPdf(
    '/Resources<</Shading<</Sh1 7 0 R>>/XObject<</B 9 0 R/C 10 0 R>>>>',
    [
      { number: 7, body: SHADING },
      { number: 8, body: SHADING },
      { number: 9, body: streamBody(FORM, '/Sh1 sh') },
      { number: 10, body: streamBody(`${FORM}/Resources<</Shading<</Sh1 8 0 R>>/XObject<</B 9 0 R>>>>`, '/B Do') },
    ],
    '/Perceptual ri /B Do /C Do',
  );
  expect(convertShadings(document, { sourceRgbProfile: source, outputProfile: destination, intent }).shadings).toBe(2);
  return [sampled(document, 7, []), sampled(document, 8, [])];
};

/** Converts, with the document intent, a page that paints shading 7 after selecting Perceptual and lists Type 3 font 5, whose glyph shows `glyph` after d0 and whose Fm paints the same shading through the font's Resources. */
const glyphFormReport = (glyph: string): ShadingConversionReport =>
  convertShadings(
    carrierPdf(
      '/Resources<</Font<</F 5 0 R>>/Shading<</S 7 0 R>>>>',
      [
        { number: 5, body: `<<${TYPE3}/Resources<</Shading<</Sh1 7 0 R>>/XObject<</Fm 9 0 R>>>>>>` },
        { number: 6, body: streamBody('', `1000 0 d0 ${glyph}`) },
        { number: 7, body: SHADING },
        { number: 9, body: streamBody(FORM, '/Sh1 sh') },
      ],
      '/Perceptual ri /S sh',
    ),
    { sourceRgbProfile: source, outputProfile: destination, intent: 'document' },
  );

describe('forms that a scan reaches on many paths', () => {
  it.each(doublingChains)('reads the innermost form as often at depth 6 as at depth 3 when the chain starts at $painter', ({ page, content, objects }) => {
    const innermostReads = (depth: number): number => {
      const document = carrierPdf(
        page,
        [
          ...objects,
          ...Array.from({ length: depth }, (_, index) => ({
            number: 10 + index,
            body: streamBody(`${FORM}/Resources<</XObject<</N ${String(11 + index)} 0 R>>>>`, '/N Do /N Do'),
          })),
          { number: 10 + depth, body: streamBody(`${FORM}${OWN_SHADING}`, '/Sh1 sh') },
        ],
        content,
      );
      const internals = internalsOf(document);
      if (internals === undefined) {
        throw new Error('document internals are missing');
      }
      const resolve = vi.spyOn(internals.objects, 'resolve');
      expect(convertShadings(document, { sourceRgbProfile: source, outputProfile: destination }).shadings).toBe(1);
      return resolve.mock.calls.filter(([number]) => number === 10 + depth).length;
    };
    expect(innermostReads(6)).toBe(innermostReads(3));
  });

  it('samples the page shading that a form without Resources names when a second form with Resources paints it, and leaves the second form’s shading of that name to the default intent', () => {
    const [perceptual] = secondFormSamples('perceptual');
    const [, relative] = secondFormSamples('relativeColorimetric');
    expect(perceptual).not.toStrictEqual(secondFormSamples('relativeColorimetric')[0]);
    expect(secondFormSamples('document')).toStrictEqual([perceptual, relative]);
  });

  it('refuses a shading that a glyph paints through one form with the intent it inherits and then with an intent it selects', () => {
    expect(glyphFormReport('/Fm Do').shadings).toBe(1);
    expect(() => glyphFormReport('/Fm Do /RelativeColorimetric ri /Fm Do')).toThrow(
      expect.objectContaining({ constructor: ValidationError, reason: 'color-space' }),
    );
    expect(() => glyphFormReport('/Fm Do /RelativeColorimetric ri /Fm Do')).toThrow(/different rendering intents/u);
  });
});

const shadingSample = (
  fixture: { page: string; objects: ReadonlyArray<TestObject>; content: string; owner: number; keys: ReadonlyArray<string> },
  intent: Intent,
) => {
  const document = carrierPdf(fixture.page, fixture.objects, fixture.content);
  expect(convertShadings(document, { sourceRgbProfile: source, outputProfile: destination, intent }).shadings).toBe(1);
  return sampled(document, fixture.owner, fixture.keys);
};

const refusedShading = (fixture: { page: string; objects: ReadonlyArray<TestObject>; content: string }): ShadingConversionReport =>
  convertShadings(carrierPdf(fixture.page, fixture.objects, fixture.content), { sourceRgbProfile: source, outputProfile: destination, intent: 'document' });

const SHADING_GLYPH = { number: 6, body: streamBody('', '1000 0 d0 /Sh1 sh') };
const FONT_SHADING = ['Resources', 'Shading', 'Sh1'];

/** Text shown with Type 3 font 5 after Perceptual is selected, where glyph 6 paints Sh1 without selecting an intent of its own. */
const shownGlyphs = [
  {
    font: 'a font with its own Resources',
    page: '/Resources<</Font<</F 5 0 R>>>>',
    objects: [SHADING_GLYPH, { number: 5, body: `<<${TYPE3}${OWN_SHADING}>>` }],
    content: '/Perceptual ri BT /F 12 Tf 10 10 Td (A) Tj ET',
    owner: 5,
    keys: FONT_SHADING,
  },
  {
    font: 'a font without Resources, whose glyph names the page’s shading',
    page: `/Resources<</Font<</F 5 0 R>>/Shading<</Sh1 ${SHADING}>>>>`,
    objects: [SHADING_GLYPH, { number: 5, body: `<<${TYPE3}>>` }],
    content: '/Perceptual ri BT /F 12 Tf 10 10 Td (A) Tj ET',
    owner: 3,
    keys: FONT_SHADING,
  },
  {
    font: 'a font that a graphics state selects',
    page: '/Resources<</ExtGState<</GS1 8 0 R>>>>',
    objects: [SHADING_GLYPH, { number: 5, body: `<<${TYPE3}${OWN_SHADING}>>` }, { number: 8, body: '<</Type/ExtGState/Font[5 0 R 12]>>' }],
    content: '/Perceptual ri BT /GS1 gs 10 10 Td (A) Tj ET',
    owner: 5,
    keys: FONT_SHADING,
  },
  {
    font: 'a font that the page selects and a form with Resources of its own shows',
    page: '/Resources<</Font<</F 5 0 R>>/XObject<</Fm 9 0 R>>>>',
    objects: [
      SHADING_GLYPH,
      { number: 5, body: `<<${TYPE3}${OWN_SHADING}>>` },
      { number: 9, body: streamBody(`${FORM}/Resources<<>>`, 'BT 10 10 Td (A) Tj ET') },
    ],
    content: 'BT /F 12 Tf ET /Perceptual ri /Fm Do',
    owner: 5,
    keys: FONT_SHADING,
  },
];

describe('rendering intents of shadings that a shown Type 3 glyph paints with the intent it inherits', () => {
  // A glyph description runs in the graphics state of the text-showing operator that shows it, so a glyph that selects no intent paints with that operator's intent.
  it.each(shownGlyphs)('samples the shading with the intent of the text that shows $font', fixture => {
    expect(shadingSample(fixture, 'perceptual')).not.toStrictEqual(shadingSample(fixture, 'relativeColorimetric'));
    expect(shadingSample(fixture, 'document')).toStrictEqual(shadingSample(fixture, 'perceptual'));
  });

  it.each(shownGlyphs)('refuses the shading when text shows $font with two intents', fixture => {
    const twice = { ...fixture, content: `${fixture.content.replace('/Perceptual ri', '/Saturation ri')} ${fixture.content}` };
    expect(() => refusedShading(twice)).toThrow(expect.objectContaining({ constructor: ValidationError, reason: 'color-space' }));
    expect(() => refusedShading(twice)).toThrow(/different rendering intents/u);
  });
});

/** Type 3 font 5 has glyph A, object 6, which paints Sh1, and glyph B, object 7, which paints none; the page shows B with one intent and A with Perceptual. */
const twoGlyphFixture = (shownFirst: string) => ({
  page: '/Resources<</Font<</F 5 0 R>>>>',
  objects: [
    SHADING_GLYPH,
    { number: 7, body: streamBody('', '1000 0 d0 0 0 500 500 re f') },
    {
      number: 5,
      body: `<</Type/Font/Subtype/Type3/FontBBox[0 0 1000 1000]/FontMatrix[0.001 0 0 0.001 0 0]/CharProcs<</A 6 0 R/B 7 0 R>>/Encoding<</Type/Encoding/Differences[65/A/B]>>/FirstChar 65/LastChar 66/Widths[1000 1000]${OWN_SHADING}>>`,
    },
  ],
  content: `/Saturation ri BT /F 12 Tf 10 10 Td (${shownFirst}) Tj ET /Perceptual ri BT /F 12 Tf 10 10 Td (A) Tj ET`,
  owner: 5,
  keys: FONT_SHADING,
});

describe('rendering intents of shadings in one glyph of a Type 3 font that text shows', () => {
  // ISO 32000-1:2008, 9.6.6.3: a Type 3 font's Encoding maps each character code to the name of the glyph procedure in CharProcs that draws it.
  it('samples the shading with the intent of the text that shows the glyph painting it, not of text showing another glyph', () => {
    const fixture = twoGlyphFixture('B');
    expect(shadingSample(fixture, 'perceptual')).not.toStrictEqual(shadingSample(fixture, 'relativeColorimetric'));
    expect(shadingSample(fixture, 'document')).toStrictEqual(shadingSample(fixture, 'perceptual'));
  });

  it('refuses the shading when text shows the glyph painting it with two intents', () => {
    const fixture = twoGlyphFixture('BA');
    expect(() => refusedShading(fixture)).toThrow(expect.objectContaining({ constructor: ValidationError, reason: 'color-space' }));
    expect(() => refusedShading(fixture)).toThrow(/different rendering intents/u);
  });
});

/** Coloured tiling pattern 10 paints Sh1 without selecting an intent of its own; `expected` is the intent its parent content stream starts with. */
const paintedPatterns = [
  {
    painter: 'a form that the page paints after Perceptual',
    page: '/Resources<</XObject<</Fm 9 0 R>>>>',
    objects: [{ number: 9, body: streamBody(`${FORM}/Resources<</Pattern<</P 10 0 R>>>>`, '/Pattern cs /P scn 0 0 5 5 re f') }],
    content: '/Perceptual ri /Fm Do',
    expected: 'perceptual',
  },
  {
    painter: 'a Type 3 glyph that text shows after Perceptual',
    page: '/Resources<</Font<</F 5 0 R>>>>',
    objects: [
      { number: 5, body: `<<${TYPE3}/Resources<</Pattern<</P 10 0 R>>>>>>` },
      { number: 6, body: streamBody('', '1000 0 d0 /Pattern cs /P scn 0 0 5 5 re f') },
    ],
    content: '/Perceptual ri BT /F 12 Tf 10 10 Td (A) Tj ET',
    expected: 'perceptual',
  },
  {
    painter: 'the page after it selects Perceptual',
    page: '/Resources<</Pattern<</P 10 0 R>>>>',
    objects: [],
    content: '/Perceptual ri /Pattern cs /P scn 0 0 5 5 re f',
    expected: 'relativeColorimetric',
  },
] as const;

const patternFixture = ({ page, objects, content }: (typeof paintedPatterns)[number]) => ({
  page,
  objects: [...objects, { number: 10, body: streamBody(`${PATTERN}${OWN_SHADING}`, '/Sh1 sh') }],
  content,
  owner: 10,
  keys: FONT_SHADING,
});

describe('rendering intents of shadings that a tiling pattern paints with the intent it inherits', () => {
  // A tiling pattern's content starts in the graphics state that its parent content stream, which paints with the pattern, started in.
  it.each(paintedPatterns)('samples the shading with the intent that $painter starts with', item => {
    const fixture = patternFixture(item);
    expect(shadingSample(fixture, 'perceptual')).not.toStrictEqual(shadingSample(fixture, 'relativeColorimetric'));
    expect(shadingSample(fixture, 'document')).toStrictEqual(shadingSample(fixture, item.expected));
  });

  it('refuses the shading when the page paints the form that uses the pattern with two intents', () => {
    const fixture = { ...patternFixture(paintedPatterns[0]), content: '/Perceptual ri /Fm Do /Saturation ri /Fm Do' };
    expect(() => refusedShading(fixture)).toThrow(expect.objectContaining({ constructor: ValidationError, reason: 'color-space' }));
    expect(() => refusedShading(fixture)).toThrow(/different rendering intents/u);
  });
});

const PAGE_SHADING = `/Shading<</Sh1 ${SHADING}>>`;
const RESOURCELESS_FONT = { number: 5, body: `<<${TYPE3}>>` };
const SHOWN_TEXT = '/Perceptual ri BT /F 12 Tf 10 10 Td (A) Tj ET';

/** Pages whose content, annotations or both reach form 12, which has Resources of its own and shows text in Type 3 font 5; font 5 has no Resources, so its glyph 6 names the resources of the page on which it is used. */
const pageNamingPdf = (pages: ReadonlyArray<{ page: string; content: string }>, glyph: string): LoadedDocument =>
  pagesPdf(pages, [
    RESOURCELESS_FONT,
    { number: 6, body: streamBody('', glyph) },
    { number: 10, body: '<</Type/Annot/Subtype/Square/Rect[0 0 10 10]/AP<</N 12 0 R>>>>' },
    { number: 11, body: '<</Type/Annot/Subtype/Square/Rect[0 0 10 10]/AP<</N 12 0 R>>>>' },
    { number: 12, body: streamBody(`${FORM}/Resources<</Font<</F 5 0 R>>>>`, SHOWN_TEXT) },
  ]);

const FORM_PAGE = { page: `/Resources<<${PAGE_SHADING}/XObject<</Ap 12 0 R>>>>`, content: '/Ap Do' };

const pageNamingShapes = [
  { shape: 'an annotation appearance', pages: [{ page: `/Resources<<${PAGE_SHADING}>>/Annots[10 0 R]`, content: '0 0 1 1 re f' }] },
  { shape: 'a form that the page paints', pages: [FORM_PAGE] },
  {
    shape: 'an appearance that annotations on two pages name',
    pages: [
      { page: `/Resources<<${PAGE_SHADING}>>/Annots[10 0 R]`, content: '0 0 1 1 re f' },
      { page: `/Resources<<${PAGE_SHADING}>>/Annots[11 0 R]`, content: '0 0 1 1 re f' },
    ],
  },
  {
    shape: 'a form that two pages paint',
    pages: [FORM_PAGE, FORM_PAGE],
  },
  {
    shape: 'a form that two pages paint in one state after the first shows the glyph itself',
    pages: [
      { page: `/Resources<<${PAGE_SHADING}/Font<</F 5 0 R>>/XObject<</Ap 12 0 R>>>>`, content: `${SHOWN_TEXT} /Ap Do` },
      { page: `/Resources<<${PAGE_SHADING}/Font<</F 5 0 R>>/XObject<</Ap 12 0 R>>>>`, content: '/Perceptual ri BT /F 12 Tf ET /Ap Do' },
    ],
  },
  {
    shape: 'an appearance that annotations on two pages name after the first page shows the glyph itself',
    pages: [
      { page: `/Resources<<${PAGE_SHADING}/Font<</F 5 0 R>>>>/Annots[10 0 R]`, content: SHOWN_TEXT },
      { page: `/Resources<<${PAGE_SHADING}>>/Annots[11 0 R]`, content: '0 0 1 1 re f' },
    ],
  },
];

const convertPageNaming = (pages: ReadonlyArray<{ page: string; content: string }>, glyph: string): ShadingConversionReport =>
  convertShadings(pageNamingPdf(pages, glyph), { sourceRgbProfile: source, outputProfile: destination, intent: 'document' });

/** The Sh1 of each page, sampled after converting `pages` with `intent`, when glyph 6 paints Sh1. */
const pageNamingSamples = (pages: ReadonlyArray<{ page: string; content: string }>, intent: Intent): ReadonlyArray<ReadonlyArray<number>> => {
  const document = pageNamingPdf(pages, '1000 0 d0 /Sh1 sh');
  convertShadings(document, { sourceRgbProfile: source, outputProfile: destination, intent });
  return pages.map((_, index) => sampled(document, 20 + 2 * index, ['Resources', 'Shading', 'Sh1']));
};

/** Two pages, each with a direct Sh1 of its own, paint form 14, which has no Resources and shows text in Type 3 font 5, whose glyph 6 paints Sh1. */
const resourcelessFormSamples = (intent: Intent): ReadonlyArray<ReadonlyArray<number>> => {
  const page = { page: `/Resources<<${PAGE_SHADING}/Font<</F 5 0 R>>/XObject<</Ap 14 0 R>>>>`, content: '/Ap Do' };
  const document = pagesPdf([page, page], [RESOURCELESS_FONT, SHADING_GLYPH, { number: 14, body: streamBody(FORM, SHOWN_TEXT) }]);
  expect(convertShadings(document, { sourceRgbProfile: source, outputProfile: destination, intent }).shadings).toBe(2);
  return [sampled(document, 20, FONT_SHADING), sampled(document, 22, FONT_SHADING)];
};

describe('Type 3 glyphs that name the resources of the page on which they are used', () => {
  // ISO 32000-1:2008, Table 112: a Type 3 font without Resources takes its glyphs' names from the resources of the page on which the font is used.
  // Content is scanned for each page whose resources the glyph names, so each page's shading takes the intent of the text that shows the glyph there.
  it.each(pageNamingShapes)('samples each page’s shading with the intent of the text when $shape shows a glyph that paints it', ({ pages }) => {
    const perceptual = pageNamingSamples(pages, 'perceptual');
    expect(perceptual).not.toStrictEqual(pageNamingSamples(pages, 'relativeColorimetric'));
    expect(pageNamingSamples(pages, 'document')).toStrictEqual(perceptual);
  });

  it.each(pageNamingShapes)('converts the page shading when $shape shows a glyph that paints only a path', ({ pages }) => {
    const painted = pages.map(({ page, content }) => ({ page, content: `/Sh1 sh ${content}` }));
    expect(convertPageNaming(painted, '1000 0 d0 1 0 0 rg 0 0 500 500 re f').shadings).toBe(pages.length);
  });

  it('samples each page’s shading with the intent of the text when a form without Resources that two pages paint shows the glyph', () => {
    const perceptual = resourcelessFormSamples('perceptual');
    expect(perceptual).not.toStrictEqual(resourcelessFormSamples('relativeColorimetric'));
    expect(resourcelessFormSamples('document')).toStrictEqual(perceptual);
  });

  it('converts the whole document when a form that the page paints shows the glyph', () => {
    const document = pageNamingPdf([FORM_PAGE], '1000 0 d0 /Sh1 sh');
    expect(convertToCmyk(document, FULL_OPTIONS).shadings.shadings).toBe(1);
  });
});

const SCAN_FONTS = '/Font<</A 5 0 R/B 5 0 R/C 7 0 R/D 8 0 R>>';

/** Form 9 selects graphics state GS1, which its own Resources hold directly, so each scan of the form looks GS1 up once in that ExtGState category; fonts 5 and 7 are Type 3 fonts, and font 8 is not. */
const scanCountObjects = [
  { number: 5, body: `<<${TYPE3}${OWN_SHADING}>>` },
  GLYPH,
  { number: 7, body: `<<${TYPE3}${OWN_SHADING}>>` },
  { number: 8, body: '<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>' },
  { number: 9, body: streamBody(`${FORM}/Resources<</ExtGState<</GS1<</LW 1>>>>>>`, '/GS1 gs 0 0 1 1 re f') },
];

const GS1 = pdfName('GS1').bytes;

/** The times converting `document` with the document intent scans form 9, counted by its lookups of GS1. */
const formScans = (document: LoadedDocument): number => {
  // The scan reads the form's dictionary as the document holds it, which `document.get` would copy.
  const resources = entriesOf(deref(document, entriesOf(deref(document, pdfReference(9, 0)))?.get(pdfName('Resources').bytes)));
  const states = entriesOf(deref(document, resources?.get(pdfName('ExtGState').bytes)));
  if (states === undefined) {
    throw new Error('the ExtGState category of form 9 is missing');
  }
  const lookups = vi.spyOn(PdfDictionaryEntries.prototype, 'get');
  try {
    convertShadings(document, { sourceRgbProfile: source, outputProfile: destination, intent: 'document' });
    return lookups.mock.calls.filter(
      ([key], index) => lookups.mock.contexts[index] === states && key.length === GS1.length && key.every((byte, position) => byte === GS1[position]),
    ).length;
  } finally {
    lookups.mockRestore();
  }
};

const scanPage = (content: string) => ({ page: `/Resources<<${PAGE_SHADING}${SCAN_FONTS}/XObject<</Fm 9 0 R>>>>`, content });

/** Content that paints form 9 in ways that differ only in fonts content names and in the pages that paint it, with the scans of form 9 that the fonts' glyphs need beyond the first. */
const scanVariations = [
  {
    variation: 'eight names that select no font',
    pages: [scanPage(Array.from({ length: 8 }, (_, index) => `/X${String(index)} 1 Tf /Fm Do`).join(' '))],
    extra: 0,
  },
  { variation: 'two names that select one Type 3 font', pages: [scanPage('/A 1 Tf /Fm Do /B 1 Tf /Fm Do')], extra: 0 },
  { variation: 'no font and then a font that is not a Type 3 font', pages: [scanPage('/Fm Do /D 1 Tf /Fm Do')], extra: 0 },
  { variation: 'eight pages', pages: Array.from({ length: 8 }, () => scanPage('/Fm Do')), extra: 0 },
  { variation: 'two Type 3 fonts', pages: [scanPage('/A 1 Tf /Fm Do /C 1 Tf /Fm Do')], extra: 0 },
  { variation: 'two intents', pages: [scanPage('/Fm Do /Perceptual ri /Fm Do')], extra: 1 },
];

describe('scans of a form that content paints in many states', () => {
  // A form inherits the graphics state at Do, so it is scanned again only for a state whose rendering intent can change what it paints; a font matters only to a form that shows text, which form 9 does not.
  it.each(scanVariations)('scans the form $extra more times when content paints it with $variation', ({ pages, extra }) => {
    const once = formScans(pagesPdf([scanPage('/Fm Do')], scanCountObjects));
    expect(formScans(pagesPdf(pages, scanCountObjects)) - once).toBe(extra);
  });
});

// A comment pads content to a known length without painting anything.
const padded = (content: string, length: number): string => `${content}\n%${'x'.repeat(length - content.length - 2)}`;

const READ_LENGTH = 200;
const paddedForm = (resources: string): TestObject => ({ number: 9, body: streamBody(`${FORM}${resources}`, padded('0 0 1 1 re f', READ_LENGTH)) });
const CMYK_SHADING =
  '/Shading<</Sh1<</ShadingType 2/ColorSpace/DeviceCMYK/Coords[0 0 10 0]/Function<</FunctionType 2/Domain[0 1]/C0[0 0 0 0]/C1[1 0 0 0]/N 1>>>>>>';

/** Converts, with the document intent and `steps` as `maxCarrierScanSteps`, pages that each paint form 9, whose content is READ_LENGTH bytes long and whose own resources are `resources`, with `content`. */
const convertRereads = (pages: number, content: string, steps: number, resources = '/Resources<<>>'): ShadingConversionReport =>
  convertShadings(
    loadDocument(
      buildPdf([
        {
          xref: 'classic',
          objects: [
            { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
            {
              number: 2,
              body: `<</Type/Pages/Kids[${Array.from({ length: pages }, (_, index) => `${String(20 + 2 * index)} 0 R`).join(' ')}]/Count ${String(pages)}>>`,
            },
            ...Array.from({ length: pages }, (_, index) => [
              {
                number: 20 + 2 * index,
                body: `<</Type/Page/Parent 2 0 R/MediaBox[0 0 100 100]/Contents ${String(21 + 2 * index)} 0 R/Resources<</XObject<</Fm 9 0 R>>>>>>`,
              },
              { number: 21 + 2 * index, body: streamBody('', content) },
            ]).flat(),
            paddedForm(resources),
          ],
          trailer: '/Root 1 0 R',
        },
      ]).bytes,
      { maxCarrierScanSteps: steps },
    ),
    { sourceRgbProfile: source, outputProfile: destination, intent: 'document' },
  );

const THREE_INTENTS = '/Fm Do /Perceptual ri /Fm Do /Saturation ri /Fm Do';

/** Type 3 fonts 5, 7 and 8 hold a CMYK shading each and share glyph procedure 6, which starts with d0 and is READ_LENGTH bytes long, so each font's glyphs are scanned with its own Resources. */
const sharedGlyphRereads = (steps: number): ShadingConversionReport =>
  convertShadings(
    carrierPdf(
      '/Resources<</Font<</F 5 0 R/G 7 0 R/H 8 0 R>>>>',
      [
        { number: 5, body: `<<${TYPE3}/Resources<<${CMYK_SHADING}>>>>` },
        { number: 6, body: streamBody('', padded('1000 0 d0 0 0 500 500 re f', READ_LENGTH)) },
        { number: 7, body: `<<${TYPE3}/Resources<<${CMYK_SHADING}>>>>` },
        { number: 8, body: `<<${TYPE3}/Resources<<${CMYK_SHADING}>>>>` },
      ],
      'BT /F 1 Tf (A) Tj ET /Perceptual ri BT /G 1 Tf (A) Tj ET /Saturation ri BT /H 1 Tf (A) Tj ET',
      { maxCarrierScanSteps: steps },
    ),
    { sourceRgbProfile: source, outputProfile: destination, intent: 'document' },
  );

const SHARED_GLYPHS = 40;
const SHARED_GLYPH_NAMES = Array.from({ length: SHARED_GLYPHS }, (_, index) => `g${String(index)}`);

/** A Type 3 font that holds a CMYK shading and shows CharProcs dictionary 8, whose 40 glyph procedures start with d1 and so are read once. */
const sharedCharProcsFont = `<</Type/Font/Subtype/Type3/FontBBox[0 0 1000 1000]/FontMatrix[0.001 0 0 0.001 0 0]/CharProcs 8 0 R/Encoding<</Type/Encoding/Differences[0 ${SHARED_GLYPH_NAMES.map(name => `/${name}`).join('')}]>>/FirstChar 0/LastChar ${String(SHARED_GLYPHS - 1)}/Widths[${SHARED_GLYPH_NAMES.map(() => '1000').join(' ')}]/Resources<<${CMYK_SHADING}>>>>`;

const SHADED_FORM = `/Resources<<${CMYK_SHADING}>>`;
const SITES_PAGES = 40;
const SITES = 25;

/** Converts, with the document intent and `steps` as `maxCarrierScanSteps`, SITES_PAGES pages that each name a shading and paint form 9, which has no Resources and paints the page's shading SITES times. */
const formSitesRereads = (steps: number): ShadingConversionReport =>
  convertShadings(
    pagesPdf(
      Array.from({ length: SITES_PAGES }, () => ({ page: `/Resources<<${CMYK_SHADING}/XObject<</Fm 9 0 R>>>>`, content: '/Fm Do' })),
      [{ number: 9, body: streamBody(FORM, '/Sh1 sh '.repeat(SITES)) }],
      { maxCarrierScanSteps: steps },
    ),
    { sourceRgbProfile: source, outputProfile: destination, intent: 'document' },
  );

/** Glyph 6 is d1 and listed in CharProcs dictionary 8, which `fonts` fonts share; returns how often converting the page looks glyph 100 up. */
const sharedCharProcsLookups = (fonts: number): number => {
  const document = carrierPdf(
    `/Resources<</Font<<${['F', 'G']
      .slice(0, fonts)
      .map(name => `/${name} 5 0 R`)
      .join('')}>>>>`,
    [
      { number: 5, body: sharedCharProcsFont },
      { number: 8, body: `<<${SHARED_GLYPH_NAMES.map((name, index) => `/${name} ${String(100 + index)} 0 R`).join('')}>>` },
      ...SHARED_GLYPH_NAMES.map((_, index) => ({ number: 100 + index, body: streamBody('', '1000 0 0 0 500 500 d1') })),
    ],
    `BT ${['F', 'G']
      .slice(0, fonts)
      .map(name => `/${name} 1 Tf <00> Tj`)
      .join(' ')} ET`,
  );
  const internals = internalsOf(document);
  if (internals === undefined) {
    throw new Error('document internals are missing');
  }
  const resolve = vi.spyOn(internals.objects, 'resolve');
  convertShadings(document, { sourceRgbProfile: source, outputProfile: destination, intent: 'document' });
  return resolve.mock.calls.filter(([number]) => number === 100).length;
};

// Each reach of the form after the first costs one step, as it reads nothing, and each of the two further intents reads it again, which costs its encoded and decoded length.
const THREE_INTENT_REREADS = 2 * (1 + 2 * READ_LENGTH);

describe('the limit on reading content again for shading scans', () => {
  // A stream read again for another start state costs its encoded and decoded length, reaching a stream again costs one step and one for each name it reads, and content visited again for another scope costs its sites.
  it('converts a form that one page paints with three intents when reading it again twice takes as many steps as maxCarrierScanSteps', () => {
    expect(convertRereads(1, THREE_INTENTS, THREE_INTENT_REREADS, SHADED_FORM).shadings).toBe(0);
  });

  it('refuses a form that one page paints with three intents when reading it again takes one step more than maxCarrierScanSteps', () => {
    const limit = THREE_INTENT_REREADS - 1;
    const convert = (): ShadingConversionReport => convertRereads(1, THREE_INTENTS, limit, SHADED_FORM);
    expect(convert).toThrow(ResourceLimitError);
    expect(convert).toThrow(expect.objectContaining({ reason: 'max-carrier-scan-steps' }));
  });

  it('converts a form that eight pages paint with one intent when maxCarrierScanSteps is the form’s length', () => {
    expect(convertRereads(8, '/Fm Do', READ_LENGTH, SHADED_FORM).shadings).toBe(0);
  });

  // A form without Resources names the resources of the page that paints it, so each page after the first reaches it again and visits its sites again.
  it('converts and refuses a form without Resources that many pages paint at the limit and one step past it', () => {
    // Each sh site costs a step and the three bytes of the name Sh1.
    const limit = (SITES_PAGES - 1) * (1 + SITES * (1 + 3));
    expect(formSitesRereads(limit).shadings).toBe(0);
    expect(() => formSitesRereads(limit - 1)).toThrow(ResourceLimitError);
    expect(() => formSitesRereads(limit - 1)).toThrow(expect.objectContaining({ reason: 'max-carrier-scan-steps' }));
  });

  it('converts and refuses a glyph that three fonts with Resources of their own show under three intents at the limit and one step past it', () => {
    expect(sharedGlyphRereads(THREE_INTENT_REREADS).shadings).toBe(0);
    expect(() => sharedGlyphRereads(THREE_INTENT_REREADS - 1)).toThrow(ResourceLimitError);
    expect(() => sharedGlyphRereads(THREE_INTENT_REREADS - 1)).toThrow(expect.objectContaining({ reason: 'max-carrier-scan-steps' }));
  });

  it('looks a d1 glyph procedure of a CharProcs dictionary that two fonts show up as often as one font does', () => {
    expect(sharedCharProcsLookups(2)).toBe(sharedCharProcsLookups(1));
  });
});

const FOUR_INTENTS = ['Perceptual', 'Saturation', 'AbsoluteColorimetric', 'RelativeColorimetric']
  .map(intent => `/${intent} ri BT /F 1 Tf (A) Tj ET`)
  .join('\n');

/** The steps of reading glyph 6 again, which `pages` pages show with four intents: it is read once for each intent, whatever the pages, and each read after the first costs its encoded and decoded length; each reach after the first costs one step, as it reads nothing. */
const glyphRereads = (pages: number): number => 3 * 2 * READ_LENGTH + 4 * pages - 1;

/** Converts, with the document intent and `steps` as `maxCarrierScanSteps`, pages that each name a shading and colour space CS1, object 300, and show glyph 6 of Type 3 font 5, which has no Resources, with four intents; glyph 6 is READ_LENGTH bytes long and selects CS1 twice. Returns the report and how often the conversion read object 300. */
const glyphSpaceScan = (pages: number, steps: number) => {
  const document = pagesPdf(
    Array.from({ length: pages }, () => ({ page: `/Resources<<${CMYK_SHADING}/ColorSpace<</CS1 300 0 R>>/Font<</F 5 0 R>>>>`, content: FOUR_INTENTS })),
    [
      RESOURCELESS_FONT,
      { number: 6, body: streamBody('', padded('1000 0 d0 /CS1 cs 1 0 0 sc /CS1 cs 0 1 0 sc', READ_LENGTH)) },
      { number: 300, body: '[/CalRGB<</WhitePoint[0.9505 1 1.089]>>]' },
    ],
    { maxCarrierScanSteps: steps },
  );
  const internals = internalsOf(document);
  if (internals === undefined) {
    throw new Error('document internals are missing');
  }
  const resolve = vi.spyOn(internals.objects, 'resolve');
  const report = convertShadings(document, { sourceRgbProfile: source, outputProfile: destination, intent: 'document' });
  return { report, reads: resolve.mock.calls.filter(([number]) => number === 300).length };
};

describe('colour spaces that a shown Type 3 glyph selects in shading scans', () => {
  // A scan records where content paints, so it does not resolve the colour spaces content selects, and pages that show the glyph in one state read it once.
  it('reads the colour space as often for four pages as for two, each at the limit on reading the glyph again', () => {
    const two = glyphSpaceScan(2, glyphRereads(2));
    const four = glyphSpaceScan(4, glyphRereads(4));
    expect(four.report.shadings).toBe(0);
    expect(four.reads).toBe(two.reads);
  });

  it('refuses the four pages one step past that limit', () => {
    const limit = glyphRereads(4) - 1;
    expect(() => glyphSpaceScan(4, limit)).toThrow(ResourceLimitError);
    expect(() => glyphSpaceScan(4, limit)).toThrow(expect.objectContaining({ reason: 'max-carrier-scan-steps' }));
  });
});

const SHOWN_AB = ['Perceptual', 'Saturation', 'AbsoluteColorimetric', 'RelativeColorimetric'].map(intent => `/${intent} ri BT /F 1 Tf (AB) Tj ET`);

/** Pages that share Resources 9, which holds Shading category 12, XObject category 10 and Type 3 font 5 without Resources, and that each show codes A and B, glyphs 6 and 7, which start with d0, with `intents` intents; glyph 6, whose DecodeParms is object 13, paints form 11, whose Filter is object 14. */
const rescannedPdf = (pages: number, intents: number): LoadedDocument =>
  pagesPdf(
    Array.from({ length: pages }, () => ({ page: '/Resources 9 0 R', content: SHOWN_AB.slice(0, intents).join('\n') })),
    [
      {
        number: 5,
        body: '<</Type/Font/Subtype/Type3/FontBBox[0 0 1000 1000]/FontMatrix[0.001 0 0 0.001 0 0]/CharProcs<</A 6 0 R/B 7 0 R>>/Encoding<</Differences[65/A/B]>>/FirstChar 65/LastChar 66/Widths[1000 1000]>>',
      },
      { number: 6, body: streamBody('/DecodeParms 13 0 R', '0 0 d0 /Fm Do') },
      { number: 7, body: streamBody('', '0 0 d0') },
      { number: 9, body: '<</Shading 12 0 R/XObject 10 0 R/Font<</F 5 0 R>>>>' },
      { number: 10, body: '<</Fm 11 0 R>>' },
      { number: 11, body: streamBody(`${FORM}/Filter 14 0 R/Resources<<>>`, '0 0 1 1 re f') },
      { number: 12, body: CMYK_SHADING.slice('/Shading'.length) },
      { number: 13, body: 'null' },
      { number: 14, body: '[]' },
    ],
  );

/** How often converting `document` with the document intent looks object `number` up, each lookup parsing it again when it is too large for the parsed object cache. */
const lookups = (document: LoadedDocument, number: number): number => {
  const internals = internalsOf(document);
  if (internals === undefined) {
    throw new Error('document internals are missing');
  }
  const resolve = vi.spyOn(internals.objects, 'resolve');
  expect(convertShadings(document, { sourceRgbProfile: source, outputProfile: destination, intent: 'document' }).shadings).toBe(0);
  return resolve.mock.calls.filter(([resolved]) => resolved === number).length;
};

describe('objects that shading scans of a shown Type 3 glyph read', () => {
  // A glyph of a font without Resources names the resources of each page that shows it, so it is scanned for each page and intent, and an object too large for the parsed object cache would otherwise be parsed again for each scan.
  it.each([6, 7])('looks glyph procedure %i up as often for four pages as for two', number => {
    expect(lookups(rescannedPdf(4, 4), number)).toBe(lookups(rescannedPdf(2, 4), number));
  });

  it.each([
    { object: 'XObject category', number: 10 },
    { object: 'form', number: 11 },
    { object: 'Shading category', number: 12 },
    { object: 'DecodeParms of the glyph', number: 13 },
    { object: 'Filter of the form', number: 14 },
  ])('looks the $object up as often when the pages show the glyphs with four intents as with one', ({ number }) => {
    expect(lookups(rescannedPdf(2, 4), number)).toBe(lookups(rescannedPdf(2, 1), number));
  });
});

const DIFFERENCES_ITEMS = 100;
const DIFFERENCES_NAMES = ['A', ...Array.from({ length: DIFFERENCES_ITEMS - 2 }, (_, index) => `n${String(index)}`)];
/** A Differences array of DIFFERENCES_ITEMS items that names glyph A for code 65. */
const DIFFERENCES = `[65${DIFFERENCES_NAMES.map(name => `/${name}`).join('')}]`;
/** The steps of walking DIFFERENCES again: one for each item and one for each byte of the names it holds. */
const DIFFERENCES_STEPS = DIFFERENCES_ITEMS + DIFFERENCES_NAMES.reduce((bytes, name) => bytes + name.length, 0);
const SHAPE_GLYPH = { number: 6, body: streamBody('', '1000 0 0 0 500 500 d1') };

/** A Type 3 font without Resources whose code 65 shows glyph 6 through `encoding`. */
const encodedFont = (encoding: string): string =>
  `<</Type/Font/Subtype/Type3/FontBBox[0 0 1000 1000]/FontMatrix[0.001 0 0 0.001 0 0]/CharProcs<</A 6 0 R>>/Encoding ${encoding}/FirstChar 65/LastChar 65/Widths[1000]>>`;

const THREE_FONTS = `/Font<</T0 20 0 R/T1 21 0 R/T2 22 0 R>>`;
const THREE_SHOWN = 'BT /T0 1 Tf (A) Tj /T1 1 Tf (A) Tj /T2 1 Tf (A) Tj ET';
const threeFonts = (encoding: string): ReadonlyArray<TestObject> => [20, 21, 22].map(number => ({ number, body: encodedFont(encoding) }));

/** Shapes in which text shows Type 3 fonts that share one Differences array, with the steps that walking it again takes; glyph 6 starts with d1, so it is read once, and nothing else is read twice. */
const sharedDifferences = [
  {
    shape: 'three fonts share one indirect Encoding',
    page: `/Resources<<${CMYK_SHADING}${THREE_FONTS}>>`,
    content: THREE_SHOWN,
    objects: [SHAPE_GLYPH, { number: 7, body: `<</Type/Encoding/Differences${DIFFERENCES}>>` }, ...threeFonts('7 0 R')],
    steps: 2 * DIFFERENCES_STEPS,
  },
  {
    shape: 'three fonts with direct Encodings share one indirect Differences array',
    page: `/Resources<<${CMYK_SHADING}${THREE_FONTS}>>`,
    content: THREE_SHOWN,
    objects: [SHAPE_GLYPH, { number: 8, body: DIFFERENCES }, ...threeFonts('<</Type/Encoding/Differences 8 0 R>>')],
    steps: 2 * DIFFERENCES_STEPS,
  },
  {
    // A font stored directly in a direct Font category is known by the holder whose resources hold it, so the second holder walks the same array again.
    shape: 'two forms sharing one Resources dictionary each show the direct font its direct Font category holds',
    page: `/Resources<<${CMYK_SHADING}/XObject<</A 9 0 R/B 10 0 R>>>>`,
    content: '/A Do /B Do',
    objects: [
      SHAPE_GLYPH,
      { number: 7, body: `<</Font<</F ${encodedFont(`<</Type/Encoding/Differences${DIFFERENCES}>>`)}>>>>` },
      { number: 9, body: streamBody(`${FORM}/Resources 7 0 R`, 'BT /F 1 Tf (A) Tj ET') },
      { number: 10, body: streamBody(`${FORM}/Resources 7 0 R`, 'BT /F 1 Tf (A) Tj ET') },
    ],
    steps: DIFFERENCES_STEPS,
  },
] as const;

const convertDifferences = (fixture: (typeof sharedDifferences)[number], steps: number): ShadingConversionReport =>
  convertShadings(carrierPdf(fixture.page, fixture.objects, fixture.content, { maxCarrierScanSteps: steps }), {
    sourceRgbProfile: source,
    outputProfile: destination,
    intent: 'document',
  });

describe('the limit on walking the Encoding of a shown Type 3 font again for shading scans', () => {
  // ISO 32000-1:2008, 9.6.6.1: the Differences array of an encoding dictionary names the glyph of each code it lists.
  it.each(sharedDifferences)('converts at the limit and refuses one step past it when $shape', fixture => {
    expect(convertDifferences(fixture, fixture.steps).shadings).toBe(0);
    expect(() => convertDifferences(fixture, fixture.steps - 1)).toThrow(ResourceLimitError);
    expect(() => convertDifferences(fixture, fixture.steps - 1)).toThrow(expect.objectContaining({ reason: 'max-carrier-scan-steps' }));
  });
});

/** A Type 3 font without Resources whose code 65 shows glyph 6, with `rest` appended to its dictionary. */
const lookupFont = (rest: string): string =>
  `<</Type/Font/Subtype/Type3/FontBBox[0 0 1000 1000]/FontMatrix[0.001 0 0 0.001 0 0]/Encoding<</Differences[65/A]>>/FirstChar 65/LastChar 65/Widths[1000]${rest}>>`;
const DIRECT_CHAR_PROCS = '/CharProcs<</A 6 0 R>>';

/** Pages that `uses` times show text with a Type 3 font, show text with one of `uses` such fonts, or paint with a coloured tiling pattern, where each use looks object 9 up; glyph 6 starts with d1, so it is read once. */
const lookupShapes = [
  {
    looks: 'an indirect Font category up for each text use',
    page: () => `/Resources<<${CMYK_SHADING}/Font 9 0 R>>`,
    content: (uses: number) => 'BT /T0 1 Tf (A) Tj ET\n'.repeat(uses),
    objects: () => [
      { number: 9, body: '<</T0 20 0 R>>' },
      { number: 20, body: lookupFont(DIRECT_CHAR_PROCS) },
    ],
  },
  {
    looks: 'a font dictionary up for each text use',
    page: () => `/Resources<<${CMYK_SHADING}/Font<</T0 9 0 R>>>>`,
    content: (uses: number) => 'BT /T0 1 Tf (A) Tj ET\n'.repeat(uses),
    objects: () => [{ number: 9, body: lookupFont(DIRECT_CHAR_PROCS) }],
  },
  {
    looks: 'an indirect CharProcs dictionary up for each text use',
    page: () => `/Resources<<${CMYK_SHADING}/Font<</T0 20 0 R>>>>`,
    content: (uses: number) => 'BT /T0 1 Tf (A) Tj ET\n'.repeat(uses),
    objects: () => [
      { number: 9, body: '<</A 6 0 R>>' },
      { number: 20, body: lookupFont('/CharProcs 9 0 R') },
    ],
  },
  {
    looks: 'a font’s indirect Resources up for each text use',
    page: () => `/Resources<<${CMYK_SHADING}/Font<</T0 20 0 R>>>>`,
    content: (uses: number) => 'BT /T0 1 Tf (A) Tj ET\n'.repeat(uses),
    objects: () => [
      { number: 9, body: '<<>>' },
      { number: 20, body: lookupFont(`${DIRECT_CHAR_PROCS}/Resources 9 0 R`) },
    ],
  },
  {
    looks: 'a FontDescriptor that the fonts share up for each font',
    page: (uses: number) =>
      `/Resources<<${CMYK_SHADING}/Font<<${Array.from({ length: uses }, (_, index) => `/T${String(index)} ${String(20 + index)} 0 R`).join('')}>>>>`,
    content: (uses: number) => Array.from({ length: uses }, (_, index) => `BT /T${String(index)} 1 Tf (A) Tj ET`).join('\n'),
    objects: (uses: number) => [
      { number: 9, body: '<</Type/FontDescriptor/Flags 32>>' },
      ...Array.from({ length: uses }, (_, index) => ({ number: 20 + index, body: lookupFont(`${DIRECT_CHAR_PROCS}/FontDescriptor 9 0 R`) })),
    ],
  },
  {
    looks: 'an Encoding that the fonts share up for each font',
    page: (uses: number) =>
      `/Resources<<${CMYK_SHADING}/Font<<${Array.from({ length: uses }, (_, index) => `/T${String(index)} ${String(20 + index)} 0 R`).join('')}>>>>`,
    content: (uses: number) => Array.from({ length: uses }, (_, index) => `BT /T${String(index)} 1 Tf (A) Tj ET`).join('\n'),
    objects: (uses: number) => [
      { number: 9, body: '<</Differences[65/A]>>' },
      ...Array.from({ length: uses }, (_, index) => ({
        number: 20 + index,
        body: lookupFont(DIRECT_CHAR_PROCS).replace('/Encoding<</Differences[65/A]>>', '/Encoding 9 0 R'),
      })),
    ],
  },
  {
    looks: 'the name that an item of the fonts’ Differences arrays refers to up for each font',
    page: (uses: number) =>
      `/Resources<<${CMYK_SHADING}/Font<<${Array.from({ length: uses }, (_, index) => `/T${String(index)} ${String(20 + index)} 0 R`).join('')}>>>>`,
    content: (uses: number) => Array.from({ length: uses }, (_, index) => `BT /T${String(index)} 1 Tf (A) Tj ET`).join('\n'),
    objects: (uses: number) => [
      { number: 9, body: '/A' },
      ...Array.from({ length: uses }, (_, index) => ({ number: 20 + index, body: lookupFont(DIRECT_CHAR_PROCS).replace('[65/A]', '[65 9 0 R]') })),
    ],
  },
  {
    looks: 'a coloured tiling pattern up for each use',
    page: () => `/Resources<<${CMYK_SHADING}/Pattern<</P1 9 0 R>>>>`,
    content: (uses: number) => '/Pattern cs /P1 scn 0 0 1 1 re f\n'.repeat(uses),
    objects: () => [{ number: 9, body: streamBody(`${PATTERN}/Resources<<>>`, '') }],
  },
  {
    looks: 'a tiling pattern’s indirect Resources up for each use',
    page: () => `/Resources<<${CMYK_SHADING}/Pattern<</P1 10 0 R>>>>`,
    content: (uses: number) => '/Pattern cs /P1 scn 0 0 1 1 re f\n'.repeat(uses),
    objects: () => [
      { number: 9, body: '<<>>' },
      { number: 10, body: streamBody(`${PATTERN}/Resources 9 0 R`, '') },
    ],
  },
] as const;

/** How often a shading scan of `fixture` with `uses` uses reads object 9. */
const lookupReads = (fixture: (typeof lookupShapes)[number], uses: number): number => {
  const document = carrierPdf(fixture.page(uses), [SHAPE_GLYPH, ...fixture.objects(uses)], fixture.content(uses));
  const internals = internalsOf(document);
  if (internals === undefined) {
    throw new Error('document internals are missing');
  }
  const resolve = vi.spyOn(internals.objects, 'resolve');
  expect(convertShadings(document, { sourceRgbProfile: source, outputProfile: destination, intent: 'document' }).shadings).toBe(0);
  return resolve.mock.calls.filter(([number]) => number === 9).length;
};

describe('objects that a shading scan looks up for text and pattern uses', () => {
  // An object can be too large for the parsed object cache, which then parses it again for each lookup, so each is looked up once for each conversion rather than once for each use.
  it.each(lookupShapes)('reads an object as often for four uses as for two when a scan looks $looks', fixture => {
    expect(lookupReads(fixture, 4)).toBe(lookupReads(fixture, 2));
  });
});

/** Form 9 has no Resources and paints Sh1, a direct shading of the page that paints the form after selecting Perceptual. */
const pageFormShading = {
  page: `/Resources<<${PAGE_SHADING}/XObject<</Fm 9 0 R>>>>`,
  objects: [{ number: 9, body: streamBody(FORM, '/Sh1 sh') }],
  content: '/Perceptual ri /Fm Do',
  owner: 3,
  keys: FONT_SHADING,
};

describe('rendering intents of direct shadings that a form without Resources paints', () => {
  // ISO 32000-1:2008, 7.8.3: a form without Resources takes its names from the resource dictionary of the page on which it is used.
  it('samples a direct shading of the page with the intent the page selects before painting the form', () => {
    expect(shadingSample(pageFormShading, 'perceptual')).not.toStrictEqual(shadingSample(pageFormShading, 'relativeColorimetric'));
    expect(shadingSample(pageFormShading, 'document')).toStrictEqual(shadingSample(pageFormShading, 'perceptual'));
  });
});

/** Forms 10 and 9 share Resources 7, whose direct Font category holds direct Type 3 font F with a direct shading; form 10 selects F and paints form 9 after selecting Perceptual, and form 9 shows text with F, so the glyph paints the shading of form 10's F, while form 9's F is never selected. */
const sharedHolderSamples = (intent: Intent, shown = 'BT 10 10 Td (A) Tj ET'): ReadonlyArray<ReadonlyArray<number>> => {
  const document = carrierPdf(
    '/Resources<</XObject<</A 10 0 R>>>>',
    [
      SHADING_GLYPH,
      { number: 7, body: `<</Font<</F <<${TYPE3}${OWN_SHADING}>>>>/XObject<</Fm 9 0 R>>>>` },
      { number: 9, body: streamBody(`${FORM}/Resources 7 0 R`, shown) },
      { number: 10, body: streamBody(`${FORM}/Resources 7 0 R`, 'BT /F 12 Tf ET /Perceptual ri /Fm Do') },
    ],
    '/A Do',
  );
  expect(convertShadings(document, { sourceRgbProfile: source, outputProfile: destination, intent }).shadings).toBe(2);
  const keys = ['Resources', 'Font', 'F', 'Resources', 'Shading', 'Sh1'];
  return [sampled(document, 10, keys), sampled(document, 9, keys)];
};

describe('rendering intents of a direct Type 3 font that holders sharing one Resources dictionary each hold', () => {
  it('samples the shading of the font one form selects with the intent of the other form that shows it', () => {
    const [perceptual] = sharedHolderSamples('perceptual');
    const [, relative] = sharedHolderSamples('relativeColorimetric');
    expect(perceptual).not.toStrictEqual(relative);
    expect(sharedHolderSamples('document')).toStrictEqual([perceptual, relative]);
  });

  it('samples the shading of both forms’ fonts with the inherited intent when the second form also selects its own', () => {
    const shown = 'BT 10 10 Td (A) Tj /F 12 Tf (A) Tj ET';
    const [perceptual, ownPerceptual] = sharedHolderSamples('perceptual', shown);
    expect(perceptual).not.toStrictEqual(sharedHolderSamples('relativeColorimetric', shown)[0]);
    expect(sharedHolderSamples('document', shown)).toStrictEqual([perceptual, ownPerceptual]);
  });
});
