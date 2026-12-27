import type { LoadedDocument, LoadOptions } from '../document/loadDocument.ts';
import type { PdfDirectObject } from '../object/pdfObject.ts';
import type { TestObject } from '../testing/pdfBuilder.ts';

import * as fc from 'fast-check';
import { describe, expect, it, vi } from 'vitest';

import { internalsOf } from '../document/documentInternals.ts';
import { loadDocument } from '../document/loadDocument.ts';
import { GenerationMismatchError } from '../error/generationMismatchError.ts';
import { InvalidArgumentError } from '../error/invalidArgumentError.ts';
import { ResourceLimitError } from '../error/resourceLimitError.ts';
import { ValidationError } from '../error/validationError.ts';
import { pt } from '../length/length.ts';
import { PdfDictionaryEntries, pdfDictionary, pdfName, pdfReal, pdfReference } from '../object/pdfObject.ts';
import { buildPdf, streamBody } from '../testing/pdfBuilder.ts';

import { checkPdfX4 } from './checkPdfX4.ts';
import { preparePdfX4Pages } from './preparePages.ts';
import { pageDictionary } from './testing/pdfxDocument.ts';

const source = () =>
  buildPdf([
    {
      xref: 'classic',
      objects: [
        { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
        { number: 2, body: '<</Type/Pages/Kids[3 0 R 4 0 R]/Count 2>>' },
        { number: 3, body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 100 100]/Resources<<>>/Contents 5 0 R>>' },
        {
          number: 4,
          body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 200 100]/Resources<</ExtGState<</GS1 7 0 R>>>>/Contents 6 0 R>>',
        },
        { number: 5, body: streamBody('', '0 0 0 1 k') },
        { number: 6, body: streamBody('', '/GS1 gs 0 0 10 10 re f') },
        { number: 7, body: '<</Type/ExtGState/ca 0.5>>' },
      ],
      trailer: '/Root 1 0 R',
    },
  ]);

const boxed = (...pages: ReadonlyArray<string>) =>
  loadDocument(
    buildPdf([
      {
        xref: 'classic',
        objects: [
          { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
          { number: 2, body: `<</Type/Pages/Kids[${pages.map((_, index) => `${String(index + 3)} 0 R`).join(' ')}]/Count ${String(pages.length)}>>` },
          ...pages.map((boxes, index) => ({ number: index + 3, body: `<</Type/Page/Parent 2 0 R/MediaBox[0 0 100 100]${boxes}/Resources<<>>>>` })),
        ],
        trailer: '/Root 1 0 R',
      },
    ]).bytes,
  );

/** One page with an explicit TrimBox, the given resources and content stream 4, and further objects numbered from 5. */
const single = (resources: string, content: string, extra: ReadonlyArray<TestObject> = [], page = '', options: LoadOptions = {}) =>
  loadDocument(
    buildPdf([
      {
        xref: 'classic',
        objects: [
          { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
          { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
          { number: 3, body: `<</Type/Page/Parent 2 0 R/MediaBox[0 0 100 100]/TrimBox[0 0 100 100]/Resources${resources}/Contents 4 0 R${page}>>` },
          { number: 4, body: content },
          ...extra,
        ],
        trailer: '/Root 1 0 R',
      },
    ]).bytes,
    options,
  );

const boxFinding = (document: LoadedDocument) => checkPdfX4(document).findings.find(finding => finding.rule === 'X4-BOXES')?.status;
const reloaded = (document: LoadedDocument) => loadDocument(document.save().toBytes());

const entriesObject = (entries: PdfDictionaryEntries) =>
  Object.fromEntries([...entries.entries()].map(([key, value]) => [new TextDecoder('latin1').decode(key), value]));

const pageGroup = (document: LoadedDocument, index: number) => {
  const group = pageDictionary(document, index).get(pdfName('Group').bytes);
  if (group?.kind !== 'dictionary') {
    throw new Error('group is not a dictionary');
  }
  return entriesObject(group.entries);
};

const hasGroup = (document: LoadedDocument, index: number): boolean => pageDictionary(document, index).has(pdfName('Group').bytes);

const addedGroups = (document: LoadedDocument) => preparePdfX4Pages(document).addedPageGroups;

/** A Type 3 font whose glyph a, object 6, names GS for the given graphics state. */
const type3 = (state: string) =>
  `<</Type/Font/Subtype/Type3/FontBBox[0 0 1 1]/FontMatrix[1 0 0 1 0 0]/CharProcs<</a 6 0 R>>/Encoding<</Differences[97/a]>>/FirstChar 97/LastChar 97/Widths[1]/Resources<</ExtGState<</GS ${state}>>>>>>`;

/** A Type 3 font whose glyph a, object 6, runs with the given ExtGState entries. */
const type3States = (states: string) =>
  `<</Type/Font/Subtype/Type3/FontBBox[0 0 1 1]/FontMatrix[1 0 0 1 0 0]/CharProcs<</a 6 0 R>>/Encoding<</Differences[97/a]>>/FirstChar 97/LastChar 97/Widths[1]/Resources<</ExtGState<<${states}>>>>>>`;

/** A Type 3 font with the given CharProcs and Resources. */
const type3Font = (charProcs: string, resources: string) =>
  `<</Type/Font/Subtype/Type3/FontBBox[0 0 1 1]/FontMatrix[1 0 0 1 0 0]/CharProcs ${charProcs}/Encoding<</Differences[97/a 98/b]>>/FirstChar 97/LastChar 98/Widths[1 1]/Resources${resources}>>`;

/** A Type 3 font without Resources whose CharProcs entry is the given value. */
const shownType3 = (procedures: string) =>
  `<</Type/Font/Subtype/Type3/FontBBox[0 0 1 1]/FontMatrix[1 0 0 1 0 0]/CharProcs ${procedures}/Encoding<</Differences[97/a]>>/FirstChar 97/LastChar 97/Widths[1]>>`;

type Nesting = 'form' | 'pattern' | 'Type 3 font';

/** A page whose content reaches the given number of nested forms, tiling patterns or Type 3 glyph procedures, numbered from 10, the deepest of which applies the transparent state in object 5. */
const nested = (kind: Nesting, levels: number, options: LoadOptions = {}) => {
  const objects: Array<TestObject> = [{ number: 5, body: '<</ca 0.5>>' }];
  const pattern = '/Type/Pattern/PatternType 1/PaintType 1/TilingType 1/BBox[0 0 1 1]/XStep 1/YStep 1';
  const font = '/Type/Font/Subtype/Type3/FontBBox[0 0 1 1]/FontMatrix[1 0 0 1 0 0]/Encoding<</Differences[97/a]>>/FirstChar 97/LastChar 97/Widths[1]';
  const select = {
    form: { category: 'XObject', operators: (name: string) => `/${name} Do` },
    pattern: { category: 'Pattern', operators: (name: string) => `/Pattern cs /${name} scn 0 0 1 1 re f` },
    'Type 3 font': { category: 'Font', operators: (name: string) => `BT /${name} 12 Tf (a) Tj ET` },
  } as const;
  const uses = (level: number) => {
    const name = `N${String(level)}`;
    const { category, operators } = select[kind];
    return { resources: `/${category}<</${name} ${String(10 + 2 * (level - 1))} 0 R>>`, operators: operators(name) };
  };
  for (let level = 1; level <= levels; level++) {
    const number = 10 + 2 * (level - 1);
    const deepest = level === levels;
    const next = uses(level + 1);
    const resources = deepest ? '/ExtGState<</GS 5 0 R>>' : next.resources;
    const operators = deepest ? '/GS gs 0 0 1 1 re f' : next.operators;
    if (kind === 'form') {
      objects.push({ number, body: streamBody(`/Type/XObject/Subtype/Form/BBox[0 0 1 1]/Resources<<${resources}>>`, operators) });
    } else if (kind === 'pattern') {
      objects.push({ number, body: streamBody(`${pattern}/Resources<<${resources}>>`, operators) });
    } else {
      objects.push(
        { number, body: `<<${font}/CharProcs<</a ${String(number + 1)} 0 R>>/Resources<<${resources}>>>>` },
        { number: number + 1, body: streamBody('', `0 0 d0 ${operators}`) },
      );
    }
  }
  const page = uses(1);
  return single(`<<${page.resources}>>`, streamBody('', page.operators), objects, '', options);
};

/** A page with an annotation whose N appearance leads through the given number of indirect subdictionaries, numbered from 10, to a transparency group form. */
const chained = (levels: number, options: LoadOptions = {}) =>
  single(
    '<<>>',
    streamBody('', ''),
    [
      ...Array.from({ length: levels }, (_, index) => ({ number: 10 + index, body: `<</On ${String(11 + index)} 0 R>>` })),
      { number: 10 + levels, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 1 1]/Group<</S/Transparency>>', '') },
    ],
    '/Annots[<</Type/Annot/Subtype/Stamp/Rect[0 0 1 1]/AP<</N 10 0 R>>>>]',
    options,
  );

/** A form, numbered from 10, that paints opaquely unless it is the transparency group drawn last. */
const siblingForm = (index: number, count: number): TestObject => ({
  number: 10 + index,
  body: streamBody(`/Type/XObject/Subtype/Form/BBox[0 0 1 1]${index === count - 1 ? '/Group<</S/Transparency>>' : ''}`, '0 0 1 1 re f'),
});

/**
 * `fonts` Type 3 fonts, objects 10 on, share `glyphs` glyph procedures, objects 100 on, the last of which applies `names` graphics states; each font names its states opaque, except that the last font names state `transparent`, by default the last, transparent.
 * With `shared` CharProcs the fonts list the glyphs in CharProcs object 5, and with `own` each font lists them in its own CharProcs object, 50 on.
 * The scan takes one step for each entry of a CharProcs dictionary each time it walks it, which for `shared` is only the first time, one for each later font that reads the walked `shared` dictionary with other Resources, and one for each name a later font looks up again.
 * So for `shared` it finds the transparent state at step glyphs + (fonts - 1) * (1 + names), and for `own` with one glyph at the same step, since each later font walks its own one-entry dictionary. A font that finds the transparent state looks no further name up.
 */
const sharedGlyphs = (
  fonts: number,
  glyphs: number,
  names: number,
  maxDecodedBytes: number,
  charProcs: 'shared' | 'own' = 'shared',
  transparent = names - 1,
) => {
  const states = Array.from({ length: names }, (_, index) => `/G${String(index)}`);
  const fontObjects = Array.from({ length: fonts }, (_, font) => {
    const ext = states.map((name, index) => `${name} ${font === fonts - 1 && index === transparent ? '7' : '9'} 0 R`).join('');
    return {
      number: 10 + font,
      body: `<</Type/Font/Subtype/Type3/FontBBox[0 0 1 1]/FontMatrix[1 0 0 1 0 0]/CharProcs ${charProcs === 'shared' ? '5' : String(50 + font)} 0 R/Encoding<</Differences[97/a]>>/FirstChar 97/LastChar 97/Widths[1]/Resources<</ExtGState<<${ext}/X${String(font)} 9 0 R>>>>>>`,
    };
  });
  const glyphObjects = Array.from({ length: glyphs }, (_, glyph) => ({
    number: 100 + glyph,
    body: streamBody('', `0 0 d0 ${glyph === glyphs - 1 ? states.map(name => `${name} gs `).join('') : ''}0 0 1 1 re f`),
  }));
  const listed = `<<${glyphObjects.map((_, glyph) => `/g${String(glyph)} ${String(100 + glyph)} 0 R`).join('')}>>`;
  return single(
    `<</Font<<${fontObjects.map((_, font) => `/F${String(font)} ${String(10 + font)} 0 R`).join('')}>>>>`,
    streamBody('', `BT ${fontObjects.map((_, font) => `/F${String(font)} 1 Tf`).join(' ')} ET`),
    [
      ...(charProcs === 'shared' ? [5] : fontObjects.map((_, font) => 50 + font)).map(number => ({ number, body: listed })),
      ...fontObjects,
      ...glyphObjects,
      { number: 7, body: '<</ca 0.5>>' },
      { number: 9, body: '<</ca 1>>' },
    ],
    '',
    { maxDecodedBytes },
  );
};

/** Font 10 and `fonts` Type 3 fonts after it share CharProcs object 5; font 10 reads it first and finds nothing, and each later font reads it with its own Resources, whose N selects the next font, and the last names GS for a transparent state. */
const fontChain = (fonts: number) =>
  single('<</Font<</F0 10 0 R/F1 11 0 R>>>>', streamBody('', 'BT /F0 1 Tf /F1 1 Tf ET'), [
    { number: 5, body: '<</a 6 0 R>>' },
    { number: 6, body: streamBody('', '0 0 d0 /GS gs BT /N 1 Tf ET') },
    { number: 7, body: '<</ca 0.5>>' },
    { number: 10, body: type3Font('5 0 R', '<<>>') },
    ...Array.from({ length: fonts }, (_, index) => ({
      number: 11 + index,
      body: type3Font('5 0 R', index === fonts - 1 ? '<</ExtGState<</GS 7 0 R>>>>' : `<</Font<</N ${String(12 + index)} 0 R>>>>`),
    })),
  ]);

/** A page with the given content whose Font resource dictionary reference, 8 1 R, names another generation, and whose GS is transparent. */
const otherGenerationFonts = (content: string) =>
  single('<</Font 8 1 R/ExtGState<</GS 7 0 R>>>>', streamBody('', content), [
    { number: 7, body: '<</ca 0.5>>' },
    { number: 8, body: '<</T 5 0 R>>' },
  ]);

/** One page for each graphics state GS given, all naming one Annots array of `count` references to annotation 6, whose appearance dictionary is object 7, whose 200 states name the form in object 8, which selects GS. */
const sharing = (states: ReadonlyArray<string>, count: number, form: string, options: LoadOptions = {}) =>
  loadDocument(
    buildPdf([
      {
        xref: 'classic',
        objects: [
          { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
          { number: 2, body: `<</Type/Pages/Kids[${states.map((_, index) => `${String(10 + index)} 0 R`).join(' ')}]/Count ${String(states.length)}>>` },
          { number: 5, body: `[${Array.from({ length: count }, () => '6 0 R').join(' ')}]` },
          { number: 6, body: '<</Type/Annot/Subtype/Stamp/Rect[0 0 10 10]/AP 7 0 R>>' },
          { number: 7, body: `<</N<<${Array.from({ length: 200 }, (_, index) => `/S${String(index)} 8 0 R`).join('')}>>>>` },
          { number: 8, body: streamBody(`/Subtype/Form/BBox[0 0 10 10]${form}`, '/GS gs 0 0 10 10 re f') },
          ...states.map((state, index) => ({
            number: 10 + index,
            body: `<</Type/Page/Parent 2 0 R/MediaBox[0 0 100 100]/TrimBox[0 0 100 100]/Resources<</ExtGState<</GS<<${state}>>>>>>/Annots 5 0 R>>`,
          })),
        ],
        trailer: '/Root 1 0 R',
      },
    ]).bytes,
    options,
  );

const grow = ([left, bottom, right, top]: readonly [number, number, number, number], [dl, db, dr, dt]: readonly [number, number, number, number]) =>
  [left - dl, bottom - db, right + dr, top + dt] as const;

describe('pdfx page preparation', () => {
  it('distinguishes direct font Resources whose real alpha values differ', () => {
    // ISO 32000-1:2008, 9.6.5: the shared glyph uses each font's Resources, so only the second selection uses the transparent graphics state.
    const document = single(`<</Font<</A ${type3('<</ca 1.0>>')}/B ${type3('<</ca 0.25>>')}>>>>`, streamBody('', 'BT /A 12 Tf (a) Tj /B 12 Tf (a) Tj ET'), [
      { number: 6, body: streamBody('', '0 0 d0 /GS gs 0 0 1 1 re f') },
    ]);
    expect([preparePdfX4Pages(document), pageGroup(document, 0)]).toStrictEqual([
      { addedTrimBoxes: [], removedArtBoxes: [], addedPageGroups: [0] },
      { S: pdfName('Transparency'), CS: pdfName('DeviceCMYK'), I: { kind: 'boolean', value: true } },
    ]);
  });

  it('adds MediaBox-sized TrimBoxes and an isolated CMYK group only to the transparent page', () => {
    const document = loadDocument(source().bytes);
    const result = preparePdfX4Pages(document);
    expect(result.addedTrimBoxes).toStrictEqual([0, 1]);
    expect(result.addedPageGroups).toStrictEqual([1]);
    expect(document.page(0).boxes().TrimBox.rect).toStrictEqual([0, 0, 100, 100]);
    expect(document.page(1).boxes().TrimBox.rect).toStrictEqual([0, 0, 200, 100]);
    expect([document.page(0).boxes().TrimBox.explicit]).toStrictEqual([true]);
  });

  it('writes the group dictionary and leaves a second preparation unchanged', () => {
    // ISO 32000-1:2008, 11.6.6, Table 147: a transparency group has S /Transparency, and CS and I set its blending space and isolation.
    const document = loadDocument(source().bytes);
    preparePdfX4Pages(document);
    expect([hasGroup(document, 0)]).toStrictEqual([false]);
    expect(pageGroup(document, 1)).toStrictEqual({ S: pdfName('Transparency'), CS: pdfName('DeviceCMYK'), I: { kind: 'boolean', value: true } });
    expect(preparePdfX4Pages(document)).toStrictEqual({ addedTrimBoxes: [], removedArtBoxes: [], addedPageGroups: [] });
  });

  it.each<[string, string, 'incremental' | 'full']>([
    ['nothing to add', '<</ca 1>>', 'incremental'],
    ['a page group to add', '<</ca 0.5>>', 'full'],
  ])('saves a document with %s as %s', (_, state, mode) => {
    const document = single('<</ExtGState<</GS1 5 0 R>>>>', streamBody('', '/GS1 gs'), [{ number: 5, body: state }]);
    preparePdfX4Pages(document);
    expect(document.save().mode).toBe(mode);
  });

  it.each([
    ['an added TrimBox', ''],
    ['a removed ArtBox', '/TrimBox[10 10 90 90]/ArtBox[20 20 80 80]'],
  ])('refuses an incremental save of %s as PDF/X preparation', (_, boxes) => {
    const document = boxed(boxes);
    preparePdfX4Pages(document);
    const save = () => document.save({ mode: 'incremental' });
    expect(save).toThrow(InvalidArgumentError);
    expect(save).toThrow(expect.objectContaining({ reason: 'pdfx-preparation' }));
  });

  it('defaults the TrimBox to the CropBox, reduced to the MediaBox and to an explicit BleedBox', () => {
    const document = boxed('/CropBox[10 10 90 90]', '/BleedBox[5 5 95 95]', '/CropBox[10 10 90 90]/BleedBox[20 0 100 80]', '/CropBox[-10 20 110 120]');
    expect(preparePdfX4Pages(document).addedTrimBoxes).toStrictEqual([0, 1, 2, 3]);
    expect([0, 1, 2, 3].map(index => document.page(index).boxes().TrimBox.rect)).toStrictEqual([
      [10, 10, 90, 90],
      [5, 5, 95, 95],
      [20, 10, 90, 80],
      [0, 20, 100, 100],
    ]);
    expect(boxFinding(document)).toBe('passed');
    expect(boxFinding(reloaded(document))).toBe('passed');
  });

  it('rounds a derived TrimBox inward so that it stays inside a CropBox written with more digits', () => {
    const document = boxed('/CropBox[8.503932 8.503938 91.574803 91.574807]');
    preparePdfX4Pages(document);
    expect(document.page(0).boxes().TrimBox.rect).toStrictEqual([8.50394, 8.50394, 91.5748, 91.5748]);
    expect(boxFinding(document)).toBe('passed');
    expect(boxFinding(reloaded(document))).toBe('passed');
  });

  it('derives a TrimBox from boxes that overlap by one unit of the last written digit', () => {
    const document = boxed('/CropBox[0 0 50.00001 50]/BleedBox[50 0 100 100]');
    preparePdfX4Pages(document);
    expect(document.page(0).boxes().TrimBox.rect).toStrictEqual([50, 0, 50.00001, 50]);
  });

  it.each<[string, string]>([
    ['do not overlap', '/CropBox[0 0 40 40]/BleedBox[50 50 100 100]'],
    ['share only an edge', '/CropBox[0 0 50 50]/BleedBox[50 0 100 100]'],
  ])('refuses a page whose CropBox and BleedBox %s before changing any page', (_, boxes) => {
    const document = boxed('', boxes);
    expect(() => preparePdfX4Pages(document)).toThrow(ValidationError);
    expect([document.page(0).boxes().TrimBox.explicit, document.page(1).boxes().TrimBox.explicit]).toStrictEqual([false, false]);
  });

  it('offers a refusal policy for pages without either print-area box', () => {
    const document = loadDocument(
      buildPdf([
        {
          xref: 'classic',
          objects: [
            { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
            { number: 2, body: '<</Type/Pages/Kids[3 0 R 4 0 R]/Count 2>>' },
            { number: 3, body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 100 100]/TrimBox[0 0 100 100]/Resources<</ExtGState<</GS1 6 0 R>>>>/Contents 5 0 R>>' },
            { number: 4, body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 100 100]/Resources<<>>>>' },
            { number: 5, body: streamBody('', '/GS1 gs') },
            { number: 6, body: '<</ca 0.5>>' },
          ],
          trailer: '/Root 1 0 R',
        },
      ]).bytes,
    );
    expect(() => preparePdfX4Pages(document, { pageBoxes: 'refuse' })).toThrow(ValidationError);
    expect([hasGroup(document, 0), document.page(1).boxes().TrimBox.explicit]).toStrictEqual([false, false]);
  });

  it('preserves an ArtBox without adding a competing TrimBox', () => {
    const document = loadDocument(source().bytes);
    document.page(0).setBox('ArtBox', [pt(0), pt(0), pt(90), pt(90)]);
    expect(preparePdfX4Pages(document).addedTrimBoxes).toStrictEqual([1]);
    expect([document.page(0).boxes().TrimBox.explicit]).toStrictEqual([false]);
  });

  // CGATS Application Notes (2006), 2.10: a page has a TrimBox or an ArtBox, not both.
  it.each([undefined, 'trim-from-crop', 'refuse'] as const)('removes the ArtBox of a page that also has a TrimBox, with pageBoxes %s', pageBoxes => {
    const document = boxed('/TrimBox[10 10 90 90]', '/TrimBox[10 10 90 90]/ArtBox[20 20 80 80]', '/ArtBox[20 20 80 80]');
    expect(preparePdfX4Pages(document, pageBoxes === undefined ? {} : { pageBoxes })).toStrictEqual({
      addedTrimBoxes: [],
      removedArtBoxes: [1],
      addedPageGroups: [],
    });
    const saved = reloaded(document);
    expect(
      [0, 1, 2].map(index => {
        const { TrimBox, ArtBox } = saved.page(index).boxes();
        return [TrimBox.explicit ? TrimBox.rect : undefined, ArtBox.explicit ? ArtBox.rect : undefined];
      }),
    ).toStrictEqual([
      [[10, 10, 90, 90], undefined],
      [[10, 10, 90, 90], undefined],
      [undefined, [20, 20, 80, 80]],
    ]);
    expect(boxFinding(saved)).toBe('passed');
    expect(document.save().mode).toBe('full');
  });

  it.each<[string, Array<number>]>([
    ['/ca 1', []],
    ['/CA 1', []],
    ['/BM/Normal', []],
    ['/BM/Compatible', []],
    ['/BM[/Normal]', []],
    ['/SMask/None', []],
    ['/ca 0.99999', [0]],
    ['/CA 0.5', [0]],
    ['/BM/Multiply', [0]],
    ['/BM[/Multiply/Normal]', [0]],
    ['/SMask<</S/Luminosity/G 6 0 R>>', [0]],
  ])('reads an ExtGState with %s as transparent only when it is', (state, groups) => {
    // ISO 32000-1:2008, 11.6.4 and Table 58: constant alpha below 1, a blend mode other than Normal or Compatible, or a soft mask other than None makes content transparent.
    const document = single('<</ExtGState<</GS1 5 0 R>>>>', streamBody('', '/GS1 gs 0 0 10 10 re f'), [
      { number: 5, body: `<<${state}>>` },
      { number: 6, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 1 1]/Group<</S/Transparency/CS/DeviceGray>>', '') },
    ]);
    expect(addedGroups(document)).toStrictEqual(groups);
  });

  it.each<[string, 'ca' | 'CA', PdfDirectObject, Array<number>]>([
    ['one half', 'ca', pdfReal(pt(0.5)), [0]],
    ['one half', 'CA', pdfReal(pt(0.5)), [0]],
    ['one', 'ca', pdfReal(pt(1)), []],
  ])('reads an alpha that an edit gives as the exact length %s in %s', (_, name, alpha, groups) => {
    const document = single('<</ExtGState<</GS1 5 0 R>>>>', streamBody('', '/GS1 gs 0 0 10 10 re f'), [{ number: 5, body: '<<>>' }]);
    document.set(pdfReference(5, 0), pdfDictionary(new PdfDictionaryEntries([[pdfName(name).bytes, alpha]])));
    const saved = reloaded(document);
    expect([addedGroups(document), addedGroups(saved)]).toStrictEqual([groups, groups]);
  });

  it.each<[string, string, Array<number>]>([
    ['a plain image', '', []],
    ['an image with SMask', '/SMask 6 0 R', [0]],
    ['a JPEG 2000 image whose data holds opacity', '/Filter/JPXDecode/SMaskInData 1', [0]],
    ['a JPEG 2000 image whose opacity is ignored', '/Filter/JPXDecode/SMaskInData 0', []],
    ['an image with Mask', '/Mask[0 0]', [0]],
  ])('reads %s', (_, mask, groups) => {
    // ISO 32000-1:2008, 11.6.5.3 and Table 89: an SMask entry, or an SMaskInData of 1 or 2, gives an image a soft mask; preparePdfX4Pages also counts a Mask entry (8.9.6) as needing a page group.
    const document = single('<</XObject<</Im1 5 0 R>>>>', streamBody('', '/Im1 Do'), [
      { number: 5, body: streamBody(`/Type/XObject/Subtype/Image/Width 1/Height 1/ColorSpace/DeviceGray/BitsPerComponent 8${mask}`, 'x') },
      { number: 6, body: streamBody('/Type/XObject/Subtype/Image/Width 1/Height 1/ColorSpace/DeviceGray/BitsPerComponent 8', 'x') },
    ]);
    expect(addedGroups(document)).toStrictEqual(groups);
  });

  it.each<[string, string, string, Array<number>]>([
    ['an opaque form', '', '0 0 1 1 re f', []],
    ['a form with a non-transparency group', '/Group<</S/Other>>', '0 0 1 1 re f', []],
    ['a form with a transparency group', '/Group<</S/Transparency>>', '0 0 1 1 re f', [0]],
    ['a form whose own resources set ca 0.5', '/Resources<</ExtGState<</GS2 7 0 R>>>>', '/GS2 gs', [0]],
    ['a form without resources that uses the page ExtGState', '', '/GS1 gs', [0]],
  ])('reads %s drawn by the page', (_, dictionary, content, groups) => {
    // ISO 32000-1:2008, 7.8.3: a form without Resources uses the resources of the page on which it is used.
    const document = single('<</XObject<</X1 5 0 R>>/ExtGState<</GS1 6 0 R>>>>', streamBody('', '/X1 Do'), [
      { number: 5, body: streamBody(`/Type/XObject/Subtype/Form/BBox[0 0 1 1]${dictionary}`, content) },
      { number: 6, body: '<</ca 0.5>>' },
      { number: 7, body: '<</ca 0.5>>' },
    ]);
    expect(addedGroups(document)).toStrictEqual(groups);
  });

  it.each<[string, 'form' | 'pattern', string, number, number, Array<number>]>([
    ['a form that a glyph draws before the page does', 'form', 'BT /F 1 Tf ET DRAW', 7, 9, [0]],
    ['a form that the page draws before a glyph does', 'form', 'DRAW BT /F 1 Tf ET', 7, 9, [0]],
    ['a form that only a glyph draws', 'form', 'BT /F 1 Tf ET', 9, 7, []],
    ['a form that only another form draws, under a transparent page GS', 'form', '/Y Do', 7, 9, [0]],
    ['a form that only another form draws, under an opaque page GS', 'form', '/Y Do', 9, 7, []],
    ['a tiling pattern that a glyph paints before the page does', 'pattern', 'BT /F 1 Tf ET DRAW', 7, 9, [0]],
    ['a tiling pattern that only a glyph paints', 'pattern', 'BT /F 1 Tf ET', 9, 7, []],
    ['a tiling pattern that only a form paints', 'pattern', '/Y Do', 9, 7, []],
  ])('reads a stream without Resources of its own with the page resources: %s', (_, kind, content, pageState, drawerState, groups) => {
    // Object 20 has no Resources and applies GS. The page names GS for object pageState; Type 3 font 10, whose glyph draws 20, and form 21 name it for drawerState. Object 7 is transparent and 9 opaque.
    const category = kind === 'form' ? 'XObject' : 'Pattern';
    const draw = kind === 'form' ? '/X Do' : '/Pattern cs /X scn 0 0 1 1 re f';
    const dictionary =
      kind === 'form' ? '/Type/XObject/Subtype/Form/BBox[0 0 1 1]' : '/Type/Pattern/PatternType 1/PaintType 1/TilingType 1/BBox[0 0 1 1]/XStep 1/YStep 1';
    const drawer = `<</${category}<</X 20 0 R>>/ExtGState<</GS ${String(drawerState)} 0 R>>>>`;
    const pageObjects = kind === 'form' ? '/XObject<</X 20 0 R/Y 21 0 R>>' : '/Pattern<</X 20 0 R>>/XObject<</Y 21 0 R>>';
    const document = single(`<<${pageObjects}/Font<</F 10 0 R>>/ExtGState<</GS ${String(pageState)} 0 R>>>>`, streamBody('', content.replace('DRAW', draw)), [
      { number: 6, body: streamBody('', `0 0 d0 ${draw}`) },
      { number: 7, body: '<</ca 0.5>>' },
      { number: 9, body: '<</ca 1>>' },
      { number: 10, body: type3Font('<</a 6 0 R>>', drawer) },
      { number: 20, body: streamBody(dictionary, '/GS gs 0 0 1 1 re f') },
      { number: 21, body: streamBody(`/Type/XObject/Subtype/Form/BBox[0 0 1 1]/Resources${drawer}`, draw) },
    ]);
    expect(addedGroups(document)).toStrictEqual(groups);
  });

  it('stops at a form that draws itself', () => {
    const document = single('<</XObject<</X1 5 0 R>>>>', streamBody('', '/X1 Do'), [
      { number: 5, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 1 1]/Resources<</XObject<</X1 5 0 R>>>>', '/X1 Do') },
    ]);
    expect(addedGroups(document)).toStrictEqual([]);
  });

  it.each<Nesting>(['form', 'pattern', 'Type 3 font'])('reads content nested through %s streams as deep as maxNesting and refuses one more', kind => {
    expect(addedGroups(nested(kind, 256))).toStrictEqual([0]);
    const prepare = () => preparePdfX4Pages(nested(kind, 257));
    expect(prepare).toThrow(ResourceLimitError);
    expect(prepare).toThrow(expect.objectContaining({ reason: 'max-nesting' }));
  });

  it('leaves a page that already has a Group as it is', () => {
    const document = single(
      '<</ExtGState<</GS1 5 0 R>>>>',
      streamBody('', '/GS1 gs'),
      [{ number: 5, body: '<</ca 0.5>>' }],
      '/Group<</S/Transparency/CS/DeviceRGB>>',
    );
    expect(addedGroups(document)).toStrictEqual([]);
    expect(pageGroup(document, 0)).toStrictEqual({ S: pdfName('Transparency'), CS: pdfName('DeviceRGB') });
  });

  it.each<[string, string, ReadonlyArray<TestObject>]>([
    ['page content', streamBody('/Filter/FlateDecode', 'garbage'), []],
    ['a form XObject', streamBody('', '/X1 Do'), [{ number: 5, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 1 1]/Filter/FlateDecode', 'garbage') }]],
  ])('refuses %s that does not decode', (_, content, extra) => {
    const document = single('<</XObject<</X1 5 0 R>>>>', content, extra);
    expect(() => preparePdfX4Pages(document)).toThrow(ValidationError);
    expect(() => preparePdfX4Pages(document)).toThrow(expect.objectContaining({ reason: 'unreadable-resource' }));
  });

  it('adds a page group for transparency inside a selected tiling pattern', () => {
    const document = loadDocument(
      buildPdf([
        {
          xref: 'classic',
          objects: [
            { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
            { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
            { number: 3, body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 100 100]/Resources<</Pattern<</P 5 0 R>>>>/Contents 4 0 R>>' },
            { number: 4, body: streamBody('', '/Pattern cs /P scn 0 0 10 10 re f') },
            {
              number: 5,
              body: streamBody(
                '/Type/Pattern/PatternType 1/PaintType 1/TilingType 1/BBox[0 0 10 10]/XStep 10/YStep 10/Resources<</ExtGState<</GS 6 0 R>>>>',
                '/GS gs 0 0 10 10 re f',
              ),
            },
            { number: 6, body: '<</Type/ExtGState/ca 0.5>>' },
          ],
          trailer: '/Root 1 0 R',
        },
      ]).bytes,
    );
    expect(preparePdfX4Pages(document).addedPageGroups).toStrictEqual([0]);
  });

  it('adds a page group for a shading pattern ExtGState', () => {
    const document = loadDocument(
      buildPdf([
        {
          xref: 'classic',
          objects: [
            { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
            { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
            { number: 3, body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 100 100]/Resources<</Pattern<</P 5 0 R>>>>/Contents 4 0 R>>' },
            { number: 4, body: streamBody('', '/Pattern cs /P scn 0 0 10 10 re f') },
            { number: 5, body: '<</Type/Pattern/PatternType 2/Shading 7 0 R/ExtGState 6 0 R>>' },
            { number: 6, body: '<</Type/ExtGState/ca 0.5>>' },
            {
              number: 7,
              body: '<</ShadingType 2/ColorSpace/DeviceCMYK/Coords[0 0 10 10]/Function<</FunctionType 2/Domain[0 1]/C0[0 0 0 0]/C1[1 1 1 1]/N 1>>>>',
            },
          ],
          trailer: '/Root 1 0 R',
        },
      ]).bytes,
    );
    expect(preparePdfX4Pages(document).addedPageGroups).toStrictEqual([0]);
  });

  it('counts only the forms and appearance subdictionaries still open, for 257 drawn one after another', () => {
    const count = 257;
    const forms = Array.from({ length: count }, (_, index) => siblingForm(index, count));
    const drawn = single(
      `<</XObject<<${forms.map(form => `/X${String(form.number)} ${String(form.number)} 0 R`).join('')}>>>>`,
      streamBody('', forms.map(form => `/X${String(form.number)} Do`).join(' ')),
      forms,
    );
    expect(addedGroups(drawn)).toStrictEqual([0]);
    const annotated = single(
      '<<>>',
      streamBody('', ''),
      forms,
      `/Annots[${forms.map(form => `<</Type/Annot/Subtype/Stamp/Rect[0 0 1 1]/AP<</N<</On ${String(form.number)} 0 R>>>>>>`).join('')}]`,
    );
    expect(addedGroups(annotated)).toStrictEqual([0]);
  });

  it.each<[string, string, string, ReadonlyArray<TestObject>, string]>([
    [
      'a tiling pattern that paints with itself',
      '<</Pattern<</P 5 0 R>>>>',
      '/Pattern cs /P scn 0 0 1 1 re f',
      [
        {
          number: 5,
          body: streamBody(
            '/Type/Pattern/PatternType 1/PaintType 1/TilingType 1/BBox[0 0 1 1]/XStep 1/YStep 1/Resources<</Pattern<</P 5 0 R>>>>',
            '/Pattern cs /P scn 0 0 1 1 re f',
          ),
        },
      ],
      '',
    ],
    [
      'an appearance subdictionary that contains itself',
      '<<>>',
      '',
      [{ number: 5, body: '<</On 5 0 R>>' }],
      '/Annots[<</Type/Annot/Subtype/Stamp/Rect[0 0 1 1]/AP<</N 5 0 R>>>>]',
    ],
  ])('stops at %s', (_, resources, content, extra, page) => {
    expect(addedGroups(single(resources, streamBody('', content), extra, page))).toStrictEqual([]);
  });

  it.each<Nesting | 'annotation appearance'>(['form', 'pattern', 'Type 3 font', 'annotation appearance'])(
    'reads %s levels as deep as a raised maxNesting of 4000 and refuses one more, whatever the size of the call stack',
    kind => {
      const options = { maxNesting: 4000 };
      const document = (levels: number) => (kind === 'annotation appearance' ? chained(levels, options) : nested(kind, levels, options));
      expect(addedGroups(document(4000))).toStrictEqual([0]);
      const prepare = () => preparePdfX4Pages(document(4001));
      expect(prepare).toThrow(ResourceLimitError);
      expect(prepare).toThrow(expect.objectContaining({ reason: 'max-nesting' }));
    },
  );

  it('reads annotation appearance subdictionaries as deep as maxNesting and refuses one more', () => {
    expect(addedGroups(chained(256))).toStrictEqual([0]);
    const prepare = () => preparePdfX4Pages(chained(257));
    expect(prepare).toThrow(ResourceLimitError);
    expect(prepare).toThrow(expect.objectContaining({ reason: 'max-nesting' }));
  });

  it('adds a page group for transparency in an annotation appearance', () => {
    const document = loadDocument(
      buildPdf([
        {
          xref: 'classic',
          objects: [
            { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
            { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
            { number: 3, body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 100 100]/Resources<<>>/Annots[5 0 R]>>' },
            { number: 5, body: '<</Type/Annot/Subtype/Stamp/Rect[0 0 10 10]/AP<</N 6 0 R>>>>' },
            { number: 6, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 10 10]/Resources<</ExtGState<</GS 7 0 R>>>>', '/GS gs 0 0 10 10 re f') },
            { number: 7, body: '<</Type/ExtGState/ca 0.5>>' },
          ],
          trailer: '/Root 1 0 R',
        },
      ]).bytes,
    );
    expect(preparePdfX4Pages(document).addedPageGroups).toStrictEqual([0]);
  });

  it.each<[string, string, string, string, Array<number>]>([
    ['a glyph that sets a transparent ExtGState', '<</Font<</T3 5 0 R>>>>', 'BT /T3 12 Tf (a) Tj ET', '/GS gs 0 0 1 1 re f', [0]],
    ['an opaque glyph', '<</Font<</T3 5 0 R>>>>', 'BT /T3 12 Tf (a) Tj ET', '0 0 1 1 re f', []],
    ['a transparent glyph of a font that no Tf selects', '<</Font<</T3 5 0 R>>>>', 'BT ET', '/GS gs 0 0 1 1 re f', []],
  ])('reads Type 3 glyph procedures for %s', (_, resources, content, glyph, groups) => {
    // ISO 32000-1:2008, 9.6.5: the glyph procedures in CharProcs are content streams, run with the font's Resources.
    const document = single(resources, streamBody('', content), [
      {
        number: 5,
        body: '<</Type/Font/Subtype/Type3/FontBBox[0 0 1 1]/FontMatrix[1 0 0 1 0 0]/CharProcs<</a 6 0 R>>/Encoding<</Differences[97/a]>>/FirstChar 97/LastChar 97/Widths[1]/Resources<</ExtGState<</GS 7 0 R>>>>>>',
      },
      { number: 6, body: streamBody('', `0 0 d0 ${glyph}`) },
      { number: 7, body: '<</ca 0.5>>' },
    ]);
    expect(addedGroups(document)).toStrictEqual(groups);
  });

  it.each<[string, string, string, Array<number>]>([
    ['a Type 3 font with a transparent glyph', '/Subtype/Type3', '/F gs BT (a) Tj ET', [0]],
    ['a Type 1 font', '/Subtype/Type1/BaseFont/Helvetica', '/F gs BT (a) Tj ET', []],
    ['a Type 3 font with a transparent glyph, in a state that no gs applies', '/Subtype/Type3', 'BT (a) Tj ET', []],
  ])('reads the font that a graphics state Font entry selects, for %s', (_, subtype, content, groups) => {
    // ISO 32000-1:2008, 8.4.5, Table 58: Font in a graphics state parameter dictionary is an array of a font and a size, which gs selects as Tf does.
    const document = single('<</ExtGState<</F 8 0 R>>>>', streamBody('', content), [
      {
        number: 5,
        body: `<</Type/Font${subtype}/FontBBox[0 0 1 1]/FontMatrix[1 0 0 1 0 0]/CharProcs<</a 6 0 R>>/Encoding<</Differences[97/a]>>/FirstChar 97/LastChar 97/Widths[1]/Resources<</ExtGState<</GS 7 0 R>>>>>>`,
      },
      { number: 6, body: streamBody('', '0 0 d0 /GS gs 0 0 1 1 re f') },
      { number: 7, body: '<</ca 0.5>>' },
      { number: 8, body: '<</Font[5 0 R 12]>>' },
    ]);
    expect(addedGroups(document)).toStrictEqual(groups);
  });

  it.each<[string, string, Array<number>]>([
    ['the second names a transparent state', '7 0 R', [0]],
    ['both name an opaque state', '9 0 R', []],
  ])('reads a glyph procedure that two Type 3 fonts share with the Resources of each, where %s', (_, second, groups) => {
    // ISO 32000-1:2008, 9.6.5 and Table 112: a glyph procedure runs with the Resources of the font that shows it.
    const document = single('<</Font<</T1 5 0 R/T2 8 0 R>>>>', streamBody('', 'BT /T1 12 Tf (a) Tj /T2 12 Tf (a) Tj ET'), [
      { number: 5, body: type3('9 0 R') },
      { number: 6, body: streamBody('', '0 0 d0 /GS gs 0 0 1 1 re f') },
      { number: 7, body: '<</ca 0.5>>' },
      { number: 8, body: type3(second) },
      { number: 9, body: '<</ca 1>>' },
    ]);
    expect(addedGroups(document)).toStrictEqual(groups);
  });

  const fontPair = `<</A ${type3('9 0 R')}/B ${type3('7 0 R')}>>`;
  it.each<[string, string, string, ReadonlyArray<TestObject>, LoadOptions]>(
    (
      [
        ['in the page resources', `<</Font${fontPair}>>`, [], {}],
        ['in an indirect Font dictionary', '<</Font 8 0 R>>', [{ number: 8, body: fontPair }], {}],
        ['in an indirect Font dictionary that the object cache drops', '<</Font 8 0 R>>', [{ number: 8, body: fontPair }], { parsedObjectCacheBytes: 1 }],
      ] as const
    ).flatMap(([where, resources, extra, options]) =>
      (['A', 'B'] as const).map(first => [where, first === 'A' ? 'A, then B' : 'B, then A', resources, extra, options] as const),
    ),
  )(
    'reads a glyph procedure that two direct Type 3 fonts with direct Resources share with the Resources of each, %s, selecting %s',
    (_, order, resources, extra, options) => {
      // ISO 32000-1:2008, 9.6.5 and Table 112: a glyph procedure runs with the Resources of the font that shows it; B names a transparent GS and A an opaque one.
      const content = order === 'A, then B' ? 'BT /A 12 Tf (a) Tj /B 12 Tf (a) Tj ET' : 'BT /B 12 Tf (a) Tj /A 12 Tf (a) Tj ET';
      const objects = [
        ...extra,
        { number: 6, body: streamBody('', '0 0 d0 /GS gs 0 0 1 1 re f') },
        { number: 7, body: '<</ca 0.5>>' },
        { number: 9, body: '<</ca 1>>' },
      ];
      expect(addedGroups(single(resources, streamBody('', content), objects, '', options))).toStrictEqual([0]);
    },
  );

  it('reads a shared glyph procedure with each of two direct Resources whose entries differ only in where one value ends and the next key begins', () => {
    // A names no GS, while B names GS for a transparent state; each Resources dictionary would spell the same text if its numbers and key lengths ran together.
    const document = single(
      `<</Font<</A ${type3States('/A 5/GSR7#2001:xn5: true/q false')}/B ${type3States('/A 51/GS 7 0 R/x/t1:qf')}>>>>`,
      streamBody('', 'BT /A 12 Tf (a) Tj /B 12 Tf (a) Tj ET'),
      [
        { number: 6, body: streamBody('', '0 0 d0 /GS gs 0 0 1 1 re f') },
        { number: 7, body: '<</ca 0.5>>' },
      ],
    );
    expect(addedGroups(document)).toStrictEqual([0]);
  });

  it('decodes a glyph procedure that fonts with different Resources share once per page', () => {
    const fonts = [9, 7, 9, 9].map((state, index) => ({ number: 10 + index, body: type3(`${String(state)} 0 R/X${String(index)} 9 0 R`) }));
    const document = single(
      `<</Font<<${fonts.map((_, index) => `/F${String(index)} ${String(10 + index)} 0 R`).join('')}>>>>`,
      streamBody('', `BT ${fonts.map((_, index) => `/F${String(index)} 12 Tf (a) Tj`).join(' ')} ET`),
      [...fonts, { number: 6, body: streamBody('', '0 0 d0 /GS gs 0 0 1 1 re f') }, { number: 7, body: '<</ca 1>>' }, { number: 9, body: '<</ca 1>>' }],
    );
    const parts = internalsOf(document);
    if (parts === undefined) {
      throw new Error('document internals are unavailable');
    }
    const resolve = vi.spyOn(parts.objects, 'resolve');
    expect(addedGroups(document)).toStrictEqual([]);
    expect(resolve.mock.calls.filter(([objectNumber]) => objectNumber === 6)).toHaveLength(1);
    // Each font's state is still looked up: object 7, which one font names GS, is read too.
    expect(resolve.mock.calls.filter(([objectNumber]) => objectNumber === 7)).toHaveLength(1);
  });

  it.each<[string, number, number, number, number, 'shared' | 'own']>([
    ['names looked up again', 10, 1, 30, 280, 'shared'],
    ['CharProcs entries once', 4, 60, 1, 66, 'shared'],
    ['names looked up again for a glyph that each font lists in its own CharProcs', 10, 1, 30, 280, 'own'],
  ])(
    'reads glyph procedures that fonts with different Resources share for as many steps as maxDecodedBytes and refuses one more, counting %s',
    (_, fonts, glyphs, names, steps, charProcs) => {
      expect(addedGroups(sharedGlyphs(fonts, glyphs, names, steps, charProcs))).toStrictEqual([0]);
      const prepare = () => preparePdfX4Pages(sharedGlyphs(fonts, glyphs, names, steps - 1, charProcs));
      expect(prepare).toThrow(ResourceLimitError);
      expect(prepare).toThrow(expect.objectContaining({ reason: 'type3-glyph-read-steps' }));
    },
  );

  it.each<[string, number, 'shared' | 'own', number]>([
    // A CharProcs walk takes one step per glyph, and the second font one more, then one per name until the transparent one. The glyph counts keep each step count above the 249 bytes of the glyph that applies the states, so that a limit one step lower still decodes it.
    ['a CharProcs dictionary that another font walked', 248, 'shared', 250],
    ['a glyph procedure that another font read', 125, 'own', 251],
  ])(
    'counts only the names that a font looks up again until it finds a transparent one, reading %s, for as many steps as maxDecodedBytes and refuses one more',
    (_, glyphs, charProcs, steps) => {
      // The second of two fonts names the first of 30 states transparent, so it looks one name up again.
      expect(addedGroups(sharedGlyphs(2, glyphs, 30, steps, charProcs, 0))).toStrictEqual([0]);
      const prepare = () => preparePdfX4Pages(sharedGlyphs(2, glyphs, 30, steps - 1, charProcs, 0));
      expect(prepare).toThrow(ResourceLimitError);
      expect(prepare).toThrow(expect.objectContaining({ reason: 'type3-glyph-read-steps' }));
    },
  );

  // ISO 32000-1:2008, 8.9.7: the size of the space the Resources name decides where an inline image's data ends. Of one component a sample, this one ends at the first EI, and a string holds the gs after it; of three, the string is data.
  it.each<[string, string, string, Array<number>]>([
    ['one CharProcs dictionary', '5 0 R', '/DeviceRGB', [0]],
    ['two CharProcs dictionaries', '<</a 6 0 R>>', '/DeviceRGB', [0]],
    ['one CharProcs dictionary', '5 0 R', '/CalGray', []],
  ])('reads a glyph procedure again for a font that shares it through %s (%s) and gives the space of its inline image as %s', (_, charProcs, space, groups) => {
    const image = 'BI /W 4 /H 1 /BPC 8 /CS /Z ID abcd EI(xxxx\nEI';
    const [gray, other] = ['/DeviceGray', space].map(each => type3Font(charProcs, `<</ExtGState<</GS 7 0 R>>/ColorSpace<</Z ${each}>>>>`));
    const shown = ['/A 12 Tf (a) Tj /B 12 Tf (a) Tj', '/B 12 Tf (a) Tj /A 12 Tf (a) Tj'].map(text =>
      single(`<</Font<</A ${String(gray)}/B ${String(other)}>>>>`, streamBody('', `BT ${text} ET`), [
        { number: 5, body: '<</a 6 0 R>>' },
        { number: 6, body: streamBody('', `0 0 d0 ${image} /GS gs 0 0 1 1 re f %)`) },
        { number: 7, body: '<</ca 0.5>>' },
      ]),
    );
    expect(shown.map(document => addedGroups(document))).toStrictEqual([groups, groups]);
  });

  it.each<[string, string]>([
    ['A, then B', 'BT /A 12 Tf (a) Tj /B 12 Tf (b) Tj ET'],
    ['B, then A', 'BT /B 12 Tf (b) Tj /A 12 Tf (a) Tj ET'],
  ])('reads a glyph procedure that two different CharProcs dictionaries share with the Resources of each font, selecting %s', (_, content) => {
    // B names a transparent GS and A an opaque one; B's CharProcs also holds glyph b, object 8.
    const document = single(
      `<</Font<</A ${type3Font('<</a 6 0 R>>', '<</ExtGState<</GS 9 0 R>>>>')}/B ${type3Font('<</a 6 0 R/b 8 0 R>>', '<</ExtGState<</GS 7 0 R>>>>')}>>>>`,
      streamBody('', content),
      [
        { number: 6, body: streamBody('', '0 0 d0 /GS gs 0 0 1 1 re f') },
        { number: 7, body: '<</ca 0.5>>' },
        { number: 8, body: streamBody('', '0 0 d0 0 0 1 1 re f') },
        { number: 9, body: '<</ca 1>>' },
      ],
    );
    const parts = internalsOf(document);
    if (parts === undefined) {
      throw new Error('document internals are unavailable');
    }
    const resolve = vi.spyOn(parts.objects, 'resolve');
    expect(addedGroups(document)).toStrictEqual([0]);
    expect(resolve.mock.calls.filter(([objectNumber]) => objectNumber === 6)).toHaveLength(1);
  });

  it('reads a CharProcs dictionary again for a font that a glyph selects after another font whose walk of it ended early', () => {
    // The glyph selects N, font 11, and then M, font 12, from the Resources of font 10; only font 12 names GS for a transparent state.
    const document = single('<</Font<</F 10 0 R>>>>', streamBody('', 'BT /F 1 Tf ET'), [
      { number: 5, body: '<</a 6 0 R>>' },
      { number: 6, body: streamBody('', '0 0 d0 /GS gs BT /N 1 Tf /M 1 Tf ET') },
      { number: 7, body: '<</ca 0.5>>' },
      { number: 9, body: '<</ca 1>>' },
      { number: 10, body: type3Font('5 0 R', '<</ExtGState<</GS 9 0 R>>/Font<</N 11 0 R/M 12 0 R>>>>') },
      { number: 11, body: type3Font('5 0 R', '<</ExtGState<</GS 9 0 R>>>>') },
      { number: 12, body: type3Font('5 0 R', '<</ExtGState<</GS 7 0 R>>>>') },
    ]);
    expect(addedGroups(document)).toStrictEqual([0]);
  });

  it('reads a shared glyph procedure again, for as many steps as maxDecodedBytes, in each font that it selects before its first read ends', () => {
    // Font 10 + i names GS opaque, except the last, and names N font 11 + i; the glyph selects N, so each read of it opens the next font before it ends.
    const glyph = '0 0 d0 /GS gs BT /N 1 Tf ET';
    const fonts = 5;
    const chain = (maxDecodedBytes: number) =>
      single(
        '<</Font<</F 10 0 R>>>>',
        streamBody('', 'BT /F 1 Tf ET'),
        [
          ...Array.from({ length: fonts }, (_, font) => ({
            number: 10 + font,
            body: `<</Type/Font/Subtype/Type3/FontBBox[0 0 1 1]/FontMatrix[1 0 0 1 0 0]/CharProcs<</a 6 0 R>>/Encoding<</Differences[97/a]>>/FirstChar 97/LastChar 97/Widths[1]/Resources<</ExtGState<</GS ${font === fonts - 1 ? '7' : '9'} 0 R>>/Font<</N ${String(11 + font)} 0 R>>>>>>`,
          })),
          { number: 6, body: streamBody('', glyph) },
          { number: 7, body: '<</ca 0.5>>' },
          { number: 9, body: '<</ca 1>>' },
        ],
        '',
        { maxDecodedBytes },
      );
    // One step for the CharProcs entry of each font, and one for each byte of each read after the first.
    const steps = fonts + (fonts - 1) * glyph.length;
    expect(addedGroups(chain(steps))).toStrictEqual([0]);
    const prepare = () => preparePdfX4Pages(chain(steps - 1));
    expect(prepare).toThrow(ResourceLimitError);
    expect(prepare).toThrow(expect.objectContaining({ reason: 'type3-glyph-read-steps' }));
  });

  it.each<[string, string, ReadonlyArray<TestObject>, LoadOptions]>([
    ['an indirect font', '<</Font<</T3 5 0 R>>>>', [{ number: 5, body: '<<FONT>>' }], {}],
    ['a direct font', '<</Font<</T3 <<FONT>>>>>>', [], {}],
    // Each glyph procedure reads the Font dictionary again, and with no room in the object cache that gives a new font dictionary every time.
    [
      'a direct font in an indirect Font dictionary that the object cache drops',
      '<</Font 8 0 R>>',
      [{ number: 8, body: '<</T3 <<FONT>>>>' }],
      { parsedObjectCacheBytes: 1 },
    ],
  ])('ends the scan of a glyph that selects its own font, %s', (_, resources, extra, options) => {
    const font =
      '/Type/Font/Subtype/Type3/FontBBox[0 0 1 1]/FontMatrix[1 0 0 1 0 0]/CharProcs<</a 6 0 R>>/Encoding<</Differences[97/a]>>/FirstChar 97/LastChar 97/Widths[1]';
    const document = single(
      resources.replace('FONT', font),
      streamBody('', 'BT /T3 12 Tf (a) Tj ET'),
      [
        ...extra.map(object => ({ ...object, body: object.body.replace('FONT', font) })),
        { number: 6, body: streamBody('', '0 0 d0 BT /T3 12 Tf (a) Tj ET 0 0 1 1 re f') },
      ],
      '',
      options,
    );
    expect(addedGroups(document)).toStrictEqual([]);
  });

  it.each<[string, string, Array<number>]>([
    ['the same font each time', '', []],
    ['another direct font after it whose glyph is transparent', '/B 12 Tf (a) Tj', [0]],
  ])('reads a direct Type 3 font once however often Tf selects it, then %s', (_, last, groups) => {
    const document = single(
      `<</Font<</A ${shownType3('7 0 R')}/B ${shownType3('<</a 8 0 R>>')}>>/ExtGState<</GS 9 0 R>>>>`,
      streamBody('', `BT /A 12 Tf (a) Tj /A 12 Tf (a) Tj /A 12 Tf (a) Tj ${last} ET`),
      [
        { number: 6, body: streamBody('', '0 0 d0 0 0 1 1 re f') },
        { number: 7, body: '<</a 6 0 R>>' },
        { number: 8, body: streamBody('', '0 0 d0 /GS gs 0 0 1 1 re f') },
        { number: 9, body: '<</ca 0.5>>' },
      ],
    );
    const parts = internalsOf(document);
    if (parts === undefined) {
      throw new Error('document internals are unavailable');
    }
    const resolve = vi.spyOn(parts.objects, 'resolve');
    expect(addedGroups(document)).toStrictEqual(groups);
    expect(resolve.mock.calls.filter(([objectNumber]) => objectNumber === 7)).toHaveLength(1);
  });

  it('reads an indirect Type 3 font once however often Tf selects it while the object cache drops it', () => {
    const document = single(
      '<</Font<</A 5 0 R>>/ExtGState<</GS 7 0 R>>>>',
      streamBody('', 'BT /A 12 Tf (a) Tj /A 12 Tf (a) Tj /A 12 Tf (a) Tj ET'),
      [
        { number: 5, body: shownType3('<</a 6 0 R>>') },
        { number: 6, body: streamBody('', '0 0 d0 /GS gs 0 0 1 1 re f') },
        { number: 7, body: '<</ca 1>>' },
      ],
      '',
      { parsedObjectCacheBytes: 1 },
    );
    const parts = internalsOf(document);
    if (parts === undefined) {
      throw new Error('document internals are unavailable');
    }
    const resolve = vi.spyOn(parts.objects, 'resolve');
    expect(addedGroups(document)).toStrictEqual([]);
    expect(resolve.mock.calls.filter(([objectNumber]) => objectNumber === 5)).toHaveLength(1);
  });

  it('reads a Type 3 font that Tf selects after a reference to another generation of it', () => {
    const document = single(
      '<</Font<</A 5 1 R/B 5 0 R>>/ExtGState<</GS 7 0 R>>>>',
      streamBody('', 'BT /A 12 Tf (a) Tj /B 12 Tf (a) Tj ET'),
      [
        { number: 5, body: shownType3('<</a 6 0 R>>') },
        { number: 6, body: streamBody('', '0 0 d0 /GS gs 0 0 1 1 re f') },
        { number: 7, body: '<</ca 0.5>>' },
      ],
      '',
      { generationMismatch: 'null' },
    );
    expect(addedGroups(document)).toStrictEqual([0]);
  });

  it.each<[string, string]>([
    ['A, then B', 'BT /A 1 Tf /B 1 Tf ET'],
    ['B, then A', 'BT /B 1 Tf /A 1 Tf ET'],
  ])('reads a glyph procedure reference to another generation as the loader does after reading the glyph, selecting %s', (_, content) => {
    // A lists glyph 6 0 R under an opaque GS, and B lists 6 1 R under a transparent one.
    const glyphs = (options: LoadOptions) =>
      single(
        `<</Font<</A ${type3Font('<</a 6 0 R>>', '<</ExtGState<</GS 9 0 R>>>>')}/B ${type3Font('<</a 6 1 R>>', '<</ExtGState<</GS 7 0 R>>>>')}>>>>`,
        streamBody('', content),
        [
          { number: 6, body: streamBody('', '0 0 d0 /GS gs 0 0 1 1 re f') },
          { number: 7, body: '<</ca 0.5>>' },
          { number: 9, body: '<</ca 1>>' },
        ],
        '',
        options,
      );
    const prepare = () => preparePdfX4Pages(glyphs({}));
    expect(prepare).toThrow(GenerationMismatchError);
    expect(prepare).toThrow(/reference 6 1 R/u);
    expect(addedGroups(glyphs({ generationMismatch: 'null' }))).toStrictEqual([]);
  });

  it.each<[string, string]>([
    ['A, then B', 'BT /A 1 Tf /B 1 Tf ET'],
    ['B, then A', 'BT /B 1 Tf /A 1 Tf ET'],
  ])('refuses a font reference to another generation after reading the font, selecting %s', (_, content) => {
    const prepare = () =>
      preparePdfX4Pages(
        single('<</Font<</A 5 0 R/B 5 1 R>>/ExtGState<</GS 9 0 R>>>>', streamBody('', content), [
          { number: 5, body: shownType3('<</a 6 0 R>>') },
          { number: 6, body: streamBody('', '0 0 d0 /GS gs 0 0 1 1 re f') },
          { number: 9, body: '<</ca 1>>' },
        ]),
      );
    expect(prepare).toThrow(GenerationMismatchError);
    expect(prepare).toThrow(/reference 5 1 R/u);
  });

  it('reads a glyph procedure once for two direct Type 3 fonts whose direct CharProcs and Resources have the same entries', () => {
    const font = type3Font('<</a 6 0 R>>', '<</ExtGState<</GS 9 0 R>>>>');
    const document = single(`<</Font<</A ${font}/B ${font}>>>>`, streamBody('', 'BT /A 12 Tf (a) Tj /B 12 Tf (a) Tj ET'), [
      { number: 6, body: streamBody('', '0 0 d0 /GS gs 0 0 1 1 re f') },
      { number: 9, body: '<</ca 1>>' },
    ]);
    const parts = internalsOf(document);
    if (parts === undefined) {
      throw new Error('document internals are unavailable');
    }
    const resolve = vi.spyOn(parts.objects, 'resolve');
    expect(addedGroups(document)).toStrictEqual([]);
    expect(resolve.mock.calls.filter(([objectNumber]) => objectNumber === 9)).toHaveLength(1);
  });

  it('reads the names of a glyph procedure again through fonts that select one another as deep as maxNesting and refuses one more', () => {
    expect(addedGroups(fontChain(256))).toStrictEqual([0]);
    const prepare = () => preparePdfX4Pages(fontChain(257));
    expect(prepare).toThrow(ResourceLimitError);
    expect(prepare).toThrow(expect.objectContaining({ reason: 'max-nesting' }));
  });

  it.each<[string, string, string, ReadonlyArray<TestObject>, string]>([
    ['a form that Do draws after Tf names it', '<</Font<</F 5 0 R>>/XObject<</X 5 0 R>>>>', 'BT /F 12 Tf ET /X Do', [], ''],
    [
      'a form that Do draws after a graphics state Font entry names it',
      '<</ExtGState<</G 6 0 R>>/XObject<</X 5 0 R>>>>',
      '/G gs /X Do',
      [{ number: 6, body: '<</Font[5 0 R 12]>>' }],
      '',
    ],
    [
      'a shading pattern that scn paints after Tf names it',
      '<</Font<</F 5 0 R>>/Pattern<</P 5 0 R>>>>',
      'BT /F 12 Tf ET /Pattern cs /P scn 0 0 1 1 re f',
      [
        {
          number: 5,
          body: '<</Type/Pattern/PatternType 2/ExtGState<</ca 0.5>>/Shading<</ShadingType 2/ColorSpace/DeviceCMYK/Coords[0 0 1 1]/Function<</FunctionType 2/Domain[0 1]/C0[0 0 0 0]/C1[1 1 1 1]/N 1>>>>>>',
        },
      ],
      '',
    ],
    [
      'an annotation appearance after Tf names it',
      '<</Font<</F 5 0 R>>>>',
      'BT /F 12 Tf ET',
      [],
      '/Annots[<</Type/Annot/Subtype/Stamp/Rect[0 0 1 1]/AP<</N 5 0 R>>>>]',
    ],
  ])('reads the transparency of %s', (_, resources, content, extra, page) => {
    const form = { number: 5, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 1 1]/Group<</S/Transparency>>', '0 0 1 1 re f') };
    const objects = extra.some(object => object.number === 5) ? extra : [form, ...extra];
    expect(addedGroups(single(resources, streamBody('', content), objects, page))).toStrictEqual([0]);
  });

  it.each<[string, string, string, ReadonlyArray<TestObject>, string]>([
    ['a font that Tf selects', '<</Font<</T 5 1 R>>>>', 'BT /T 12 Tf ET', [{ number: 5, body: '<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>' }], '5 1 R'],
    [
      'a font that a graphics state Font entry selects',
      '<</ExtGState<</G 7 0 R>>>>',
      '/G gs',
      [
        { number: 5, body: '<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>' },
        { number: 7, body: '<</Font[5 1 R 12]>>' },
      ],
      '5 1 R',
    ],
    [
      'the CharProcs of a selected Type 3 font',
      '<</Font<</T 5 0 R>>>>',
      'BT /T 12 Tf ET',
      [
        { number: 5, body: shownType3('8 1 R') },
        { number: 8, body: '<</a 6 0 R>>' },
      ],
      '8 1 R',
    ],
    ['a glyph procedure of a selected Type 3 font', '<</Font<</T 5 0 R>>>>', 'BT /T 12 Tf ET', [{ number: 5, body: shownType3('<</a 6 1 R>>') }], '6 1 R'],
    [
      'the Resources of a selected Type 3 font',
      '<</Font<</T 5 0 R>>>>',
      'BT /T 12 Tf ET',
      [
        { number: 5, body: type3Font('<</a 6 0 R>>', ' 8 1 R') },
        { number: 8, body: '<<>>' },
      ],
      '8 1 R',
    ],
  ])('refuses a reference to another generation of %s unless the document reads such references as null', (_, resources, content, extra, reference) => {
    const objects = [...extra, { number: 6, body: streamBody('', '0 0 d0 0 0 1 1 re f') }];
    const prepare = () => preparePdfX4Pages(single(resources, streamBody('', content), objects));
    expect(prepare).toThrow(GenerationMismatchError);
    expect(prepare).toThrow(new RegExp(`reference ${reference}`, 'u'));
    expect(addedGroups(single(resources, streamBody('', content), objects, '', { generationMismatch: 'null' }))).toStrictEqual([]);
  });

  it('reads a Font resource dictionary that names another generation only when Tf selects a font from it', () => {
    expect(addedGroups(otherGenerationFonts('/GS gs 0 0 1 1 re f'))).toStrictEqual([0]);
    const prepare = () => preparePdfX4Pages(otherGenerationFonts('BT /T 12 Tf ET /GS gs 0 0 1 1 re f'));
    expect(prepare).toThrow(GenerationMismatchError);
    expect(prepare).toThrow(/reference 8 1 R/u);
  });

  it('reads a shared glyph procedure with the Resources of a font after another font whose Resources reference names another generation of them', () => {
    // A's Resources reference names no object, so A's glyph uses the page's opaque GS; B's Resources, object 8, name GS for a transparent state.
    const document = single(
      '<</Font<</A 10 0 R/B 11 0 R>>/ExtGState<</GS 9 0 R>>>>',
      streamBody('', 'BT /A 12 Tf (a) Tj /B 12 Tf (a) Tj ET'),
      [
        { number: 5, body: '<</a 6 0 R>>' },
        { number: 6, body: streamBody('', '0 0 d0 /GS gs 0 0 1 1 re f') },
        { number: 7, body: '<</ca 0.5>>' },
        { number: 8, body: '<</ExtGState<</GS 7 0 R>>>>' },
        { number: 9, body: '<</ca 1>>' },
        { number: 10, body: type3Font('5 0 R', ' 8 1 R') },
        { number: 11, body: type3Font('5 0 R', ' 8 0 R') },
      ],
      '',
      { generationMismatch: 'null' },
    );
    expect(addedGroups(document)).toStrictEqual([0]);
  });

  it('refuses a selected Type 3 font whose glyph procedure cannot be decoded', () => {
    const document = single('<</Font<</T3 5 0 R>>>>', streamBody('', 'BT /T3 12 Tf (a) Tj ET'), [
      {
        number: 5,
        body: '<</Type/Font/Subtype/Type3/FontBBox[0 0 1 1]/FontMatrix[1 0 0 1 0 0]/CharProcs<</a 6 0 R>>/Encoding<</Differences[97/a]>>/FirstChar 97/LastChar 97/Widths[1]>>',
      },
      { number: 6, body: streamBody('/Filter/FlateDecode', 'garbage') },
    ]);
    const prepare = () => preparePdfX4Pages(document);
    expect(prepare).toThrow(ValidationError);
    expect(prepare).toThrow(expect.objectContaining({ reason: 'unreadable-resource' }));
  });

  it.each<[string, string, string, ReadonlyArray<TestObject>, Array<number>]>([
    ['shown in the page content', '<</Font<</T3 5 0 R>>/ExtGState<</GS 7 0 R>>>>', 'BT /T3 12 Tf (a) Tj ET', [], [0]],
    [
      'shown in a form whose resources name GS for a transparent state, on a page whose GS is opaque',
      '<</XObject<</F 8 0 R>>/ExtGState<</GS 9 0 R>>>>',
      '/F Do',
      [
        {
          number: 8,
          body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 10 10]/Resources<</Font<</T3 5 0 R>>/ExtGState<</GS 7 0 R>>>>', 'BT /T3 12 Tf (a) Tj ET'),
        },
        { number: 9, body: '<</ca 1>>' },
      ],
      [],
    ],
  ])('looks up the names of a Type 3 glyph without font Resources in the page resources, %s', (_, resources, content, extra, groups) => {
    // ISO 32000-1:2008, Table 112, Resources: "If any glyph descriptions refer to named resources but this dictionary is absent, the names shall be looked up in the resource dictionary of the page on which the font is used."
    const document = single(resources, streamBody('', content), [
      {
        number: 5,
        body: '<</Type/Font/Subtype/Type3/FontBBox[0 0 1 1]/FontMatrix[1 0 0 1 0 0]/CharProcs<</a 6 0 R>>/Encoding<</Differences[97/a]>>/FirstChar 97/LastChar 97/Widths[1]>>',
      },
      { number: 6, body: streamBody('', '0 0 d0 /GS gs 0 0 1 1 re f') },
      { number: 7, body: '<</ca 0.5>>' },
      ...extra,
    ]);
    expect(addedGroups(document)).toStrictEqual(groups);
  });

  it.each<[string, string, Array<number>]>([
    ['a normal appearance state', '/AS/On/AP<</N<</On 6 0 R/Off 7 0 R>>>>', [0]],
    ['only the rollover appearance', '/AP<</N 7 0 R/R 6 0 R>>', []],
    ['only the down appearance', '/AP<</N 7 0 R/D 6 0 R>>', []],
  ])('reads transparency in %s of an annotation', (_, appearance, groups) => {
    // ISO 32000-1:2008, 12.5.5, Table 168: printing uses the normal appearance; R and D apply only to interactive use.
    const document = single(
      '<<>>',
      streamBody('', ''),
      [
        { number: 5, body: `<</Type/Annot/Subtype/Widget/Rect[0 0 10 10]${appearance}>>` },
        { number: 6, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 10 10]/Resources<</ExtGState<</GS 8 0 R>>>>', '/GS gs 0 0 10 10 re f') },
        { number: 7, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 10 10]', '0 0 10 10 re f') },
        { number: 8, body: '<</ca 0.5>>' },
      ],
      '/Annots[5 0 R]',
    );
    expect(addedGroups(document)).toStrictEqual(groups);
  });

  it.each<[string, string, string, string, string, Array<number>]>([
    [
      'an appearance stream without Subtype that sets a transparent ExtGState',
      '<<>>',
      '',
      '/N 6 0 R',
      '/BBox[0 0 10 10]/Resources<</ExtGState<</GS 8 0 R>>>>',
      [0],
    ],
    ['an opaque appearance stream without Subtype', '<<>>', '', '/N 6 0 R', '/BBox[0 0 10 10]', []],
    ['an appearance stream with another Subtype', '<<>>', '', '/N 6 0 R', '/Subtype/Other/BBox[0 0 10 10]/Resources<</ExtGState<</GS 8 0 R>>>>', [0]],
    ['an appearance state without Subtype', '<<>>', '', '/N<</On 6 0 R>>', '/BBox[0 0 10 10]/Resources<</ExtGState<</GS 8 0 R>>>>', [0]],
    ['an appearance stream without Subtype that is a transparency group', '<<>>', '', '/N 6 0 R', '/BBox[0 0 10 10]/Group<</S/Transparency>>', [0]],
    [
      'an image appearance stream with a soft mask',
      '<<>>',
      '',
      '/N 6 0 R',
      '/Subtype/Image/Width 1/Height 1/ColorSpace/DeviceGray/BitsPerComponent 8/SMask 9 0 R',
      [0],
    ],
    [
      'an appearance stream without Subtype that the page also draws',
      '<</XObject<</X 6 0 R>>>>',
      '/X Do',
      '/N 6 0 R',
      '/BBox[0 0 10 10]/Resources<</ExtGState<</GS 8 0 R>>>>',
      [0],
    ],
    [
      'a stream without Subtype that only the page draws',
      '<</XObject<</X 6 0 R>>>>',
      '/X Do',
      '/N 7 0 R',
      '/BBox[0 0 10 10]/Resources<</ExtGState<</GS 8 0 R>>>>',
      [],
    ],
  ])('reads transparency in %s', (_, resources, content, appearance, dictionary, groups) => {
    // ISO 32000-1:2008, 12.5.5: "Each appearance stream is a form XObject", so an appearance is read as one whatever its own Subtype says; "The effect of Do depends on the value of the XObject's Subtype entry" (8.8.1, Table 87).
    const document = single(
      resources,
      streamBody('', content),
      [
        { number: 5, body: `<</Type/Annot/Subtype/Stamp/Rect[0 0 10 10]/AP<<${appearance}>>>>` },
        { number: 6, body: streamBody(dictionary, '/GS gs 0 0 10 10 re f') },
        { number: 7, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 10 10]', '0 0 10 10 re f') },
        { number: 8, body: '<</ca 0.5>>' },
        { number: 9, body: streamBody('/Type/XObject/Subtype/Image/Width 1/Height 1/ColorSpace/DeviceGray/BitsPerComponent 8', 'x') },
      ],
      '/Annots[5 0 R]',
    );
    expect(addedGroups(document)).toStrictEqual(groups);
  });

  describe('annotations that pages share', () => {
    const opaque = Array.from({ length: 20 }, () => '/ca 1');
    const ownResources = '/Resources<</ExtGState<</GS<</ca 1>>>>>>';

    it('are read for the first page only when their appearances take no resources from it', () => {
      // 500 annotations on each of 20 pages, or 200 appearance states for each of 500 annotations, would be charged more than the budget.
      const document = sharing(opaque, 500, ownResources, { maxProcessedBytes: 500_000 });
      const parts = internalsOf(document);
      if (parts === undefined) {
        throw new Error('document internals are unavailable');
      }
      const resolve = vi.spyOn(parts.objects, 'resolve');
      expect(addedGroups(document)).toStrictEqual([]);
      expect(resolve.mock.calls.filter(([objectNumber]) => objectNumber === 6)).toHaveLength(500);
    });

    it('are read for each page, and charged, when an appearance without Resources takes the resources of the page', () => {
      // ISO 32000-1:2008, 7.8.3: a form without Resources uses "the resource dictionary of the page on which they are used".
      expect(addedGroups(sharing(['/ca 1', '/ca 0.5', '/ca 1'], 2, ''))).toStrictEqual([1]);
      const document = sharing(opaque, 500, '', { maxProcessedBytes: 500_000 });
      const prepare = () => preparePdfX4Pages(document);
      expect(prepare).toThrow(ResourceLimitError);
      expect(prepare).toThrow(expect.objectContaining({ reason: 'max-processed-bytes' }));
    });
  });

  it('charges the names of a blend mode array each time content selects its state', () => {
    // 1,000 names at 128 bytes for each of 10 selections.
    const document = single(
      '<</ExtGState<</GS 5 0 R>>>>',
      streamBody('', '/GS gs '.repeat(10)),
      [{ number: 5, body: `<</BM[${'/Normal'.repeat(1000)}]>>` }],
      '',
      { maxProcessedBytes: 1_000_000 },
    );
    const prepare = () => preparePdfX4Pages(document);
    expect(prepare).toThrow(ResourceLimitError);
    expect(prepare).toThrow(expect.objectContaining({ reason: 'max-processed-bytes' }));
  });

  it('refuses an appearance stream without Subtype whose content cannot be decoded', () => {
    const document = single(
      '<<>>',
      streamBody('', ''),
      [
        { number: 5, body: '<</Type/Annot/Subtype/Stamp/Rect[0 0 10 10]/AP<</N 6 0 R>>>>' },
        { number: 6, body: streamBody('/BBox[0 0 10 10]/Filter/FlateDecode', 'garbage') },
      ],
      '/Annots[5 0 R]',
    );
    const prepare = () => preparePdfX4Pages(document);
    expect(prepare).toThrow(ValidationError);
    expect(prepare).toThrow(expect.objectContaining({ reason: 'unreadable-resource' }));
  });

  it.each<[string, string, number, string, Array<number>, number]>([
    ['without Subtype, drawn twice', '', 2, '/N 7 0 R', [], 1],
    ['without Subtype, drawn twenty times', '', 20, '/N 7 0 R', [], 1],
    ['with another Subtype, drawn twenty times', '/Subtype/Other', 20, '/N 7 0 R', [], 1],
    // Do reads the stream once, and the appearance twice more: once to find that it is a stream and once to read it.
    ['without Subtype, drawn twenty times and named as an appearance', '', 20, '/N 6 0 R', [0], 3],
  ])('reads a stream %s, once for Do while the object cache drops it', (_, subtype, draws, appearance, groups, reads) => {
    const document = single(
      '<</XObject<</X 6 0 R>>>>',
      streamBody('', Array.from({ length: draws }, () => '/X Do').join(' ')),
      [
        { number: 5, body: `<</Type/Annot/Subtype/Stamp/Rect[0 0 10 10]/AP<<${appearance}>>>>` },
        { number: 6, body: streamBody(`${subtype}/BBox[0 0 10 10]/Resources<</ExtGState<</GS 8 0 R>>>>`, '/GS gs 0 0 10 10 re f') },
        { number: 7, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 10 10]', '0 0 10 10 re f') },
        { number: 8, body: '<</ca 0.5>>' },
      ],
      '/Annots[5 0 R]',
      { parsedObjectCacheBytes: 1 },
    );
    const parts = internalsOf(document);
    if (parts === undefined) {
      throw new Error('document internals are unavailable');
    }
    const resolve = vi.spyOn(parts.objects, 'resolve');
    expect(addedGroups(document)).toStrictEqual(groups);
    expect(resolve.mock.calls.filter(([objectNumber]) => objectNumber === 6)).toHaveLength(reads);
  });

  it.each<[string, number, Array<number>]>([
    ['transparent', 8, [0]],
    ['opaque', 9, []],
  ])('reads a %s appearance after another appearance draws a reference to another generation of it', (_, state, groups) => {
    // Annotation 5's appearance, object 6, draws 7 1 R, which the document reads as null; annotation 10 names object 7 itself as its appearance.
    const document = single(
      '<<>>',
      streamBody('', ''),
      [
        { number: 5, body: '<</Type/Annot/Subtype/Stamp/Rect[0 0 10 10]/AP<</N 6 0 R>>>>' },
        { number: 6, body: streamBody('/BBox[0 0 10 10]/Resources<</XObject<</X 7 1 R>>>>', '/X Do') },
        {
          number: 7,
          body: streamBody(`/Type/XObject/Subtype/Form/BBox[0 0 10 10]/Resources<</ExtGState<</GS ${String(state)} 0 R>>>>`, '/GS gs 0 0 10 10 re f'),
        },
        { number: 8, body: '<</ca 0.5>>' },
        { number: 9, body: '<</ca 1>>' },
        { number: 10, body: '<</Type/Annot/Subtype/Stamp/Rect[0 0 10 10]/AP<</N 7 0 R>>>>' },
      ],
      '/Annots[5 0 R 10 0 R]',
      { generationMismatch: 'null' },
    );
    expect(addedGroups(document)).toStrictEqual(groups);
  });

  it.each<[string, number, Array<number>]>([
    ['transparent', 8, [0]],
    ['opaque', 9, []],
  ])('reads a %s tiling pattern that an appearance paints after another appearance draws it with Do', (_, state, groups) => {
    // Annotation 5's appearance, object 6, names tiling pattern 7 as an XObject, which Do does not draw; annotation 10's appearance, object 11, paints 7 as a pattern.
    const document = single(
      '<<>>',
      streamBody('', ''),
      [
        { number: 5, body: '<</Type/Annot/Subtype/Stamp/Rect[0 0 10 10]/AP<</N 6 0 R>>>>' },
        { number: 6, body: streamBody('/BBox[0 0 10 10]/Resources<</XObject<</P 7 0 R>>>>', '/P Do') },
        {
          number: 7,
          body: streamBody(
            `/Type/Pattern/PatternType 1/PaintType 1/TilingType 1/BBox[0 0 1 1]/XStep 1/YStep 1/Resources<</ExtGState<</GS ${String(state)} 0 R>>>>`,
            '/GS gs 0 0 1 1 re f',
          ),
        },
        { number: 8, body: '<</ca 0.5>>' },
        { number: 9, body: '<</ca 1>>' },
        { number: 10, body: '<</Type/Annot/Subtype/Stamp/Rect[0 0 10 10]/AP<</N 11 0 R>>>>' },
        { number: 11, body: streamBody('/Subtype/Form/BBox[0 0 10 10]/Resources<</Pattern<</P 7 0 R>>>>', '/Pattern cs /P scn 0 0 10 10 re f') },
      ],
      '/Annots[5 0 R 10 0 R]',
    );
    expect(addedGroups(document)).toStrictEqual(groups);
  });

  describe('properties', () => {
    // Coordinates are integers in units of 1e-8 pt, so the exact intersection and its inward rounding to 5 decimals can be computed without floating point.
    const UNIT = 100_000_000;
    const decimal = (value: number): string => `${String(Math.trunc(value / UNIT))}.${String(value % UNIT).padStart(8, '0')}`;
    const rectangle = (box: readonly [number, number, number, number]) => `[${box.map(decimal).join(' ')}]`;
    const outset = fc.tuple(fc.nat(2 * UNIT), fc.nat(2 * UNIT), fc.nat(2 * UNIT), fc.nat(2 * UNIT));
    const boxes = fc.record({
      core: fc.tuple(
        fc.integer({ min: 5 * UNIT, max: 50 * UNIT }),
        fc.integer({ min: 5 * UNIT, max: 50 * UNIT }),
        fc.integer({ min: UNIT / 1000, max: 40 * UNIT }),
        fc.integer({ min: UNIT / 1000, max: 40 * UNIT }),
      ),
      media: outset,
      crop: fc.option(outset, { nil: undefined }),
      bleed: fc.option(outset, { nil: undefined }),
    });

    it('derives the inward-rounded intersection of the media, crop and bleed boxes, which the checker passes before and after a reload', async () => {
      await fc.assert(
        fc.property(boxes, ({ core: [x, y, width, height], media, crop, bleed }) => {
          const shared = [x, y, x + width, y + height] as const;
          const limits = [grow(shared, media), ...(crop === undefined ? [] : [grow(shared, crop)]), ...(bleed === undefined ? [] : [grow(shared, bleed)])];
          const mediaBox = grow(shared, media);
          const written = `/MediaBox${rectangle(mediaBox)}${crop === undefined ? '' : `/CropBox${rectangle(grow(shared, crop))}`}${bleed === undefined ? '' : `/BleedBox${rectangle(grow(shared, bleed))}`}`;
          const document = loadDocument(
            buildPdf([
              {
                xref: 'classic',
                objects: [
                  { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
                  { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
                  { number: 3, body: `<</Type/Page/Parent 2 0 R${written}/Resources<<>>>>` },
                ],
                trailer: '/Root 1 0 R',
              },
            ]).bytes,
          );
          const step = UNIT / 100_000;
          const expected = [
            Math.ceil(Math.max(...limits.map(box => box[0])) / step) / 100_000,
            Math.ceil(Math.max(...limits.map(box => box[1])) / step) / 100_000,
            Math.floor(Math.min(...limits.map(box => box[2])) / step) / 100_000,
            Math.floor(Math.min(...limits.map(box => box[3])) / step) / 100_000,
          ];
          expect(preparePdfX4Pages(document)).toStrictEqual({ addedTrimBoxes: [0], removedArtBoxes: [], addedPageGroups: [] });
          expect(document.page(0).boxes().TrimBox.rect).toStrictEqual(expected);
          expect([boxFinding(document), boxFinding(reloaded(document))]).toStrictEqual(['passed', 'passed']);
          expect(preparePdfX4Pages(document)).toStrictEqual({ addedTrimBoxes: [], removedArtBoxes: [], addedPageGroups: [] });
        }),
      );
    });
  });
});

describe('processed bytes', () => {
  // Two pages without a TrimBox whose dictionaries each hold a 64 KiB comment, so that every parse of a page is expensive and, with the cache off, every read of a page parses it again.
  const padding = `%${'x'.repeat(64 * 1024)}\n`;
  const pages = buildPdf([
    {
      xref: 'classic',
      objects: [
        { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
        { number: 2, body: '<</Type/Pages/Kids[3 0 R 4 0 R]/Count 2>>' },
        { number: 3, body: `<</Type/Page/Parent 2 0 R${padding}/MediaBox[0 0 612 792]/Resources<<>>>>` },
        { number: 4, body: `<</Type/Page/Parent 2 0 R${padding}/MediaBox[0 0 612 792]/Resources<<>>>>` },
      ],
      trailer: '/Root 1 0 R',
    },
  ]).bytes;

  // What one budget gives: loading refused, the pages prepared, or the call refused with the edits that remain afterwards, read where a save would take them from.
  const attempt = (budget: number): string => {
    let document: LoadedDocument;
    try {
      document = loadDocument(pages, { maxProcessedBytes: budget, parsedObjectCacheBytes: 0 });
    } catch (error: unknown) {
      return `load refused: ${error instanceof ResourceLimitError ? error.reason : String(error)}`;
    }
    try {
      preparePdfX4Pages(document);
      return 'prepared';
    } catch (error: unknown) {
      const objects = internalsOf(document)?.objects;
      return `refused: ${error instanceof ResourceLimitError ? error.reason : String(error)}, ${String(objects?.changes.size)} edits, ${String(objects?.fullRewriteReason)}`;
    }
  };

  it('leaves the document unchanged when the budget runs out part way through the pages it edits', () => {
    // Budgets from less than loading needs to well past what the call needs, in steps of a quarter of a page parse, so that some run out after the first page's TrimBox was set.
    const budgets = Array.from({ length: 237 }, (_, step) => (64 + 16 * step) * 1024);
    expect(new Set(budgets.map(budget => attempt(budget)))).toStrictEqual(
      new Set(['load refused: max-processed-bytes', 'refused: max-processed-bytes, 0 edits, undefined', 'prepared']),
    );
  });
});
