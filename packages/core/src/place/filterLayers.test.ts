import type { LoadedDocument, LoadOptions } from '../document/loadDocument.ts';
import type { PdfDirectObject, PdfReference } from '../object/pdfObject.ts';
import type { StreamBytes } from '../object/streamBytes.ts';
import type { FilteredContent, FormVariant, LayerFilterBudget, LayerResources } from './filterLayers.ts';

import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { OptionalContent } from '../content/optionalContent.ts';
import { createBudget } from '../document/budget.ts';
import { internalsOf } from '../document/documentInternals.ts';
import { loadDocument } from '../document/loadDocument.ts';
import { createDocument } from '../document/pdfDocument.ts';
import { rect } from '../document/rect.ts';
import { InvalidArgumentError } from '../error/invalidArgumentError.ts';
import { ParseError } from '../error/parseError.ts';
import { ResourceLimitError } from '../error/resourceLimitError.ts';
import { UnsupportedFeatureError } from '../error/unsupportedFeatureError.ts';
import { extractText } from '../inspect/text/extractText.ts';
import { pt } from '../length/length.ts';
import { PdfDictionaryEntries } from '../object/pdfDictionaryEntries.ts';
import { streamBytesFromSpans } from '../object/streamBytes.ts';
import { stopCheck, withOperation } from '../operation/operation.ts';
import { renderPage } from '../render/renderPage.ts';
import { inOperation } from '../testing/inOperation.ts';
import { latin1Bytes, latin1Text, streamBody } from '../testing/pdfBuilder.ts';
import { syntheticTrueType } from '../testing/syntheticTrueType.ts';
import { textPdfBytes } from '../testing/textPdf.ts';

import { filterLayers, LayerPlan, layerFilterBudget, layerResources } from './filterLayers.ts';
import { placePage } from './placePage.ts';

interface Fixture {
  readonly catalog: string;
  readonly resources: string;
  readonly objects: ReadonlyArray<{ readonly number: number; readonly body: string }>;
  readonly size: number;
}

const IMAGE = {
  number: 20,
  body: streamBody('/Type/XObject/Subtype/Image/Width 2/Height 1/ColorSpace/DeviceRGB/BitsPerComponent 8/Filter/ASCIIHexDecode', 'ff000000ff00>'),
};
const FORM = { number: 21, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 64 64]', '0 0 1 rg 0 0 4 4 re f') };
const SHADING = {
  number: 22,
  body: '<</ShadingType 2/ColorSpace/DeviceRGB/Coords[0 0 64 0]/Function<</FunctionType 2/Domain[0 1]/C0[1 0 0]/C1[0 0 1]/N 1>>/Extend[true true]>>',
};
const FONT = { number: 23, body: '<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>' };
// An embedded TrueType font whose A is a 500 by 700 box, and a Type 3 font whose A procedure fills a 600 by 800 box in the fill colour, so that text in either is drawn.
const TRUE_TYPE = [
  { number: 24, body: '<</Type/Font/Subtype/TrueType/BaseFont/Mono/Encoding/WinAnsiEncoding/FirstChar 65/LastChar 65/Widths[500]/FontDescriptor 25 0 R>>' },
  { number: 25, body: '<</Type/FontDescriptor/FontName/Mono/Flags 32/Ascent 800/Descent -200/FontFile2 26 0 R>>' },
  {
    number: 26,
    body: streamBody(
      '',
      latin1Text(syntheticTrueType({ name: 'Mono', glyphs: [{ advance: 500 }, { advance: 500, box: [0, 0, 500, 700] }], characters: [[0x41, 1]] })),
    ),
  },
];
const TYPE3 = [
  {
    number: 27,
    body: '<</Type/Font/Subtype/Type3/FontBBox[0 0 1000 1000]/FontMatrix[0.001 0 0 0.001 0 0]/CharProcs<</A 28 0 R>>/Encoding<</Type/Encoding/Differences[65/A]>>/FirstChar 65/LastChar 65/Widths[1000]/Resources<<>>>>',
  },
  { number: 28, body: streamBody('', '1000 0 d0 0 0 600 800 re f') },
];
// A form that shows text in the TrueType font, in the render mode it inherits.
const TEXT_FORM = { number: 29, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 64 64]/Resources<</Font<</TT 24 0 R>>>>', '/TT 8 Tf (AAA) Tj') };

// A is off and B on in the default configuration, so the kept layer is the second one listed. U is a group OCProperties does not list, C a membership dictionary whose visibility expression hides its content while renderers that ignore VE draw it, Gone names an object that does not exist, and Bad one that cannot be parsed.
const LAYERS: Fixture = {
  catalog: '/OCProperties<</OCGs[10 0 R 11 0 R]/D<</OFF[10 0 R]>>>>',
  resources:
    '/Properties<</A 10 0 R/B 11 0 R/U 12 0 R/C 13 0 R/Gone 99 0 R/Bad 14 0 R>>/XObject<</Im 20 0 R/Fm 21 0 R/FmT 29 0 R/Bad 14 0 R>>/Shading<</Sh 22 0 R>>/Font<</F 23 0 R/TT 24 0 R/T3 27 0 R/Bad 14 0 R>>' +
    '/ExtGState<</S3<</Font[27 0 R 9]>>/STT<</Font[24 0 R 9]>>/Sized<</Font[27 0 R]>>>>',
  objects: [
    { number: 10, body: '<</Type/OCG/Name(A)>>' },
    { number: 11, body: '<</Type/OCG/Name(B)>>' },
    { number: 12, body: '<</Type/OCG/Name(U)>>' },
    { number: 13, body: '<</Type/OCMD/OCGs[11 0 R]/VE[/Not 11 0 R]>>' },
    { number: 14, body: '<</Type/OCG/Name(Bad' },
    IMAGE,
    FORM,
    SHADING,
    FONT,
    ...TRUE_TYPE,
    ...TYPE3,
    TEXT_FORM,
  ],
  size: 64,
};

// A form XObject with BBox [0 0 64 64] and `entries` besides.
const form = (number: number, entries: string, content: string) => ({
  number,
  body: streamBody(`/Type/XObject/Subtype/Form/BBox[0 0 64 64]${entries}`, content),
});

// Forms and images for the form rules, with the groups of LAYERS, A off and B on. FmH shows hidden text before it sets the render mode, and FmS after; FmF sets mode 5 and shows hidden text in the font it inherits; Wrap draws FmH; FmD paints outside any optional content and in B; FmE paints only in A. The forms named for a P policy or a visibility expression each fill their own square under an OC entry naming a membership dictionary of A and B; ImOff and ImOn are images under an OC entry naming A and B.
const OWN = '/Resources<</Properties<</A 10 0 R/B 11 0 R>>/Font<</TT 24 0 R>>>>';
const square = (index: number): string => `0 ${String(0.1 * index)} 1 rg ${String(8 * index)} 0 6 6 re f`;
const MEMBERSHIPS = [
  ['FmOff', '10 0 R'],
  ['FmOn', '11 0 R'],
  ['FmAllOn', '<</Type/OCMD/OCGs[10 0 R 11 0 R]/P/AllOn>>'],
  ['FmAnyOn', '<</Type/OCMD/OCGs[10 0 R 11 0 R]/P/AnyOn>>'],
  ['FmAnyOff', '<</Type/OCMD/OCGs[10 0 R 11 0 R]/P/AnyOff>>'],
  ['FmAllOff', '<</Type/OCMD/OCGs[10 0 R 11 0 R]/P/AllOff>>'],
  ['FmVE', '<</Type/OCMD/OCGs[10 0 R 11 0 R]/VE[/And 11 0 R [/Not 10 0 R]]>>'],
  ['FmVEOff', '<</Type/OCMD/OCGs[11 0 R]/VE[/Not 11 0 R]>>'],
] as const;
const FORMS: Fixture = {
  catalog: LAYERS.catalog,
  resources:
    '/Properties<</A 10 0 R/B 11 0 R>>/Font<</TT 24 0 R/T3 27 0 R>>/XObject<<' +
    '/FmH 40 0 R/FmS 41 0 R/FmF 42 0 R/Wrap 43 0 R/FmD 44 0 R/FmE 45 0 R/ImOff 46 0 R/ImOn 47 0 R/Im 20 0 R/Self 48 0 R/Ping 49 0 R/Broken 51 0 R/Fm 21 0 R' +
    MEMBERSHIPS.map(([name], index) => `/${name} ${String(60 + index)} 0 R`).join('') +
    '>>',
  objects: [
    { number: 10, body: '<</Type/OCG/Name(A)>>' },
    { number: 11, body: '<</Type/OCG/Name(B)>>' },
    IMAGE,
    FORM,
    ...TRUE_TYPE,
    ...TYPE3,
    form(40, OWN, 'BT /TT 8 Tf 2 40 Td /OC /A BDC (A) Tj EMC (A) Tj ET'),
    form(41, OWN, 'BT /TT 8 Tf 0 Tr 2 30 Td /OC /A BDC (A) Tj EMC (A) Tj ET'),
    form(42, OWN, 'BT 5 Tr 2 20 Td /OC /A BDC (A) Tj EMC ET 0 0 1 rg 0 0 64 64 re f'),
    form(43, '/Resources<</XObject<</FmH 40 0 R>>>>', '/FmH Do'),
    form(44, OWN, '0 0 1 rg 0 0 8 8 re f /OC /B BDC 1 0 0 rg 8 8 8 8 re f EMC'),
    form(45, OWN, '0.5 g /OC /A BDC 0 0 8 8 re f EMC'),
    {
      number: 46,
      body: streamBody('/Type/XObject/Subtype/Image/Width 1/Height 1/ColorSpace/DeviceGray/BitsPerComponent 8/OC 10 0 R/Filter/ASCIIHexDecode', '40>'),
    },
    {
      number: 47,
      body: streamBody('/Type/XObject/Subtype/Image/Width 1/Height 1/ColorSpace/DeviceGray/BitsPerComponent 8/OC 11 0 R/Filter/ASCIIHexDecode', '80>'),
    },
    form(48, '/Resources<</XObject<</Self 48 0 R>>>>', '0 g /Self Do'),
    form(49, '/Resources<</XObject<</Pong 50 0 R>>>>', '/Pong Do'),
    form(50, '/Resources<</XObject<</Ping 49 0 R>>>>', '/Ping Do'),
    form(51, '/Filter/FlateDecode', 'not deflate data'),
    ...MEMBERSHIPS.map(([, entry], index) => form(60 + index, `/OC ${entry}`, square(index))),
  ],
  size: 64,
};

// FORMS with `objects` besides and `xObjects` added to the page's XObject resources.
const withForms = (xObjects: string, objects: Fixture['objects']): Fixture => ({
  ...FORMS,
  resources: FORMS.resources.replace('/XObject<<', `/XObject<<${xObjects}`),
  objects: [...FORMS.objects, ...objects],
});
const LAYERED = '/Resources<</Properties<</A 10 0 R/B 11 0 R>>>>';

const documentWith = (content: string, fixture: Fixture) =>
  loadDocument(
    textPdfBytes({
      pages: [{ content, resources: fixture.resources, mediaBox: `0 0 ${String(fixture.size)} ${String(fixture.size)}` }],
      objects: fixture.objects,
      catalog: fixture.catalog,
    }),
  );

const references = (numbers: ReadonlyArray<number>): string => numbers.map(number => `${String(number)} 0 R`).join(' ');

type Limits = Parameters<typeof layerFilterBudget>[1];

// Filters content against the resources and optional content of a document made from `fixture`, read once for every call, counting against `budget`, inside the operation `within` opens.
const filterIn = (fixture: Fixture) => {
  const document = documentWith('', fixture);
  const internals = internalsOf(document);
  if (internals === undefined) {
    throw new Error('the document has no internals');
  }
  return (
    content: StreamBytes,
    unlayered: 'keep' | 'drop' = 'keep',
    budget: LayerFilterBudget = layerFilterBudget('filterLayers', {}),
    within: (run: () => Uint8Array<ArrayBuffer>) => Uint8Array<ArrayBuffer> = inOperation,
  ): string =>
    latin1Text(
      within(
        () =>
          filterLayers(content, document.page(0).resources(), {
            document: internals,
            optionalContent: new OptionalContent(internals, 'default'),
            unlayered,
            budget,
            plan: new LayerPlan(),
          }).bytes,
      ),
    );
};

const filter = (content: string, unlayered: 'keep' | 'drop' = 'keep', limits: Limits = {}, fixture: Fixture = LAYERS): string =>
  filterIn(fixture)(latin1Bytes(content), unlayered, layerFilterBudget('filterLayers', limits));

const render = (content: string, optionalContent: 'default' | 'ignore', fixture: Fixture = LAYERS) =>
  renderPage(documentWith(content, fixture), 0, { optionalContent, size: { kind: 'fit', width: fixture.size, height: fixture.size } }).rgba;

// A page filtered with the document it was read from, the resources it read, the plan its forms and images were recorded in and the resource dictionaries pruned to what it keeps.
interface FilteredPage {
  readonly document: LoadedDocument;
  readonly resources: PdfDictionaryEntries;
  readonly content: FilteredContent;
  readonly plan: LayerPlan;
  readonly pruned: LayerResources;
}

// Filters the page of a document made from `content` and `fixture`, loaded with `options`, inside the operation `within` opens.
const filterPage = (
  content: string,
  unlayered: 'keep' | 'drop' = 'keep',
  limits: Limits = {},
  fixture: Fixture = LAYERS,
  options: LoadOptions = {},
  within: <T>(run: () => T) => T = inOperation,
): FilteredPage => {
  const document = loadDocument(
    textPdfBytes({
      pages: [{ content, resources: fixture.resources, mediaBox: `0 0 ${String(fixture.size)} ${String(fixture.size)}` }],
      objects: fixture.objects,
      catalog: fixture.catalog,
    }),
    options,
  );
  const internals = internalsOf(document);
  if (internals === undefined) {
    throw new Error('the document has no internals');
  }
  const resources = document.page(0).resources();
  const plan = new LayerPlan();
  const layerFilter = {
    document: internals,
    optionalContent: new OptionalContent(internals, 'default'),
    unlayered,
    budget: layerFilterBudget('filterLayers', limits),
    plan,
  };
  const [filtered, pruned] = within(() => {
    const result = filterLayers(latin1Bytes(content), resources, layerFilter);
    return [result, layerResources(layerFilter, resources)] as const;
  });
  return { document, resources, content: filtered, plan, pruned };
};

// Each variant as its form's object number, scope, inherited render mode and Type 3-ness, and content, in the order the plan made them.
const variantsOf = ({ plan }: FilteredPage) =>
  plan.variants.map(variant => [
    variant.form.objectNumber,
    variant.scope,
    variant.renderMode,
    variant.type3,
    variant.content === undefined ? undefined : latin1Text(variant.content.bytes),
  ]);

const XOBJECT = latin1Bytes('XObject');
const DROPPED = new Set(['OC', 'Filter', 'DecodeParms', 'Length']);

// Writes the filtered page into its document as placement draws it: the page's content the filtered bytes, each variant that draws a form XObject copied from its source without its OC entry, each resource dictionary the pruned copy of it, and each name the filtered streams add an entry of the XObject resources they read, the page's for a form without Resources.
const applyPlan = ({ document, resources: pageResources, content, plan, pruned }: FilteredPage): LoadedDocument => {
  const references = new Map<FormVariant, PdfReference>();
  for (const variant of plan.variants) {
    if (variant.content !== undefined) {
      references.set(variant, document.object({ kind: 'null' }));
    }
  }
  const added = new Map<PdfDictionaryEntries | undefined, Array<readonly [string, PdfReference]>>();
  const record = (resources: PdfDictionaryEntries | undefined, filtered: FilteredContent): void => {
    const names = added.get(resources) ?? [];
    added.set(resources, names);
    for (const [name, variant] of filtered.names) {
      const reference = references.get(variant);
      if (reference === undefined) {
        throw new Error(`the name ${name} draws a variant that draws nothing`);
      }
      names.push([name, reference]);
    }
  };
  record(pageResources, content);
  for (const variant of plan.variants) {
    if (variant.content !== undefined) {
      record(variant.resources, variant.content);
    }
  }
  const extended = (resources: PdfDictionaryEntries | undefined): PdfDictionaryEntries => {
    const kept = resources === undefined ? undefined : pruned.dictionaries.get(resources);
    if (resources !== undefined && kept === undefined) {
      throw new Error('a resource dictionary a filtered stream reads has no pruned copy');
    }
    const copy = new PdfDictionaryEntries(kept?.entries() ?? []);
    const category = kept?.get(XOBJECT);
    const resolved = category?.kind === 'reference' ? document.get(category) : category;
    const xObjects = new PdfDictionaryEntries(resolved?.kind === 'dictionary' ? resolved.entries.entries() : []);
    for (const [name, reference] of added.get(resources) ?? []) {
      xObjects.set(latin1Bytes(name), reference);
    }
    copy.set(XOBJECT, { kind: 'dictionary', entries: xObjects });
    return copy;
  };
  for (const [variant, reference] of references) {
    const source = document.get(variant.form);
    if (source.kind !== 'stream' || variant.content === undefined) {
      throw new Error('a variant is not of a form');
    }
    const dictionary = new PdfDictionaryEntries([...source.dictionary.entries()].filter(([key]) => !DROPPED.has(latin1Text(key))));
    if (variant.resources !== pageResources) {
      dictionary.set(latin1Bytes('Resources'), { kind: 'dictionary', entries: extended(variant.resources) });
    }
    document.set(reference, { kind: 'stream', dictionary, data: variant.content.bytes });
  }
  for (const { reference, resources } of pruned.holders) {
    const holder = document.get(reference);
    const kept = pruned.dictionaries.get(resources);
    if (kept === undefined) {
      throw new Error('a holder has no pruned copy of its resources');
    }
    if (holder.kind === 'stream') {
      holder.dictionary.set(latin1Bytes('Resources'), { kind: 'dictionary', entries: kept });
    } else if (holder.kind === 'dictionary') {
      holder.entries.set(latin1Bytes('Resources'), { kind: 'dictionary', entries: kept });
    }
    document.set(reference, holder);
  }
  const page = document.get(document.page(0).reference);
  if (page.kind !== 'dictionary') {
    throw new Error('the page is not a dictionary');
  }
  page.entries.set(latin1Bytes('Contents'), document.object({ kind: 'stream', dictionary: new PdfDictionaryEntries(), data: content.bytes }));
  page.entries.set(latin1Bytes('Resources'), { kind: 'dictionary', entries: extended(pageResources) });
  document.set(document.page(0).reference, page);
  return document;
};

// Renders with optional content ignored the page as placement writes it.
const renderPlaced = (filtered: FilteredPage, size: number = LAYERS.size) =>
  renderPage(applyPlan(filtered), 0, { optionalContent: 'ignore', size: { kind: 'fit', width: size, height: size } }).rgba;

// A page that draws `count` forms, each drawing the next and the last filling a square, and, given `wrapped`, draws the first again through a form that draws it.
const chain = (count: number, wrapped = false): Fixture => ({
  catalog: '',
  resources: `/XObject<</Next 110 0 R/Wrap 109 0 R>>`,
  objects: [
    form(109, '/Resources<</XObject<</Next 110 0 R>>>>', '/Next Do'),
    ...Array.from({ length: count }, (_, index) =>
      form(110 + index, `/Resources<</XObject<</Next ${String(111 + index)} 0 R>>>>`, index === count - 1 ? '0 0 1 1 re f' : '/Next Do'),
    ),
  ],
  size: wrapped ? 2 : 1,
});
const nested = (count: number, maxNesting: number, wrapped = false): number =>
  filterPage(wrapped ? '/Next Do /Wrap Do' : '/Next Do', 'keep', {}, chain(count, wrapped), { maxNesting }).plan.variants.length;

// The number of variants made for a page that opens one marked-content sequence and draws F1, which opens 31 and draws F2, which opens `inner` and fills a square.
const nestedMarked = (inner: number): number =>
  filterPage(
    '/S BMC /F1 Do EMC',
    'keep',
    {},
    {
      ...FORMS,
      resources: '/XObject<</F1 73 0 R>>',
      objects: [
        form(73, '/Resources<</XObject<</F2 74 0 R>>>>', `${'/S BMC '.repeat(31)}/F2 Do${' EMC'.repeat(31)}`),
        form(74, '', `${'/S BMC '.repeat(inner)}0 0 1 1 re f${' EMC'.repeat(inner)}`),
      ],
    },
  ).plan.variants.length;

// The text and origin of each glyph extractText gives for a page with `content`, other than x and y.
const keptGlyphs = (content: string, optionalContent: 'default' | 'ignore') =>
  extractText(documentWith(content, { ...LAYERS, size: 200 }), 0, { optionalContent })
    .glyphs.filter(glyph => glyph.text !== 'x' && glyph.text !== 'y')
    .map(glyph => [glyph.text, ...glyph.origin]);

const PAGE = [
  // A hidden fill and a kept fill: the colour set in the hidden layer stays.
  '/OC /A BDC 1 0 0 rg 0 0 30 10 re f EMC',
  '/OC /B BDC 0 0 1 rg 0 40 10 20 re f EMC',
  // A hidden stroke and a kept stroke, the line width set in the hidden layer staying.
  '/OC /A BDC 3 w 5 5 m 20 30 l S EMC',
  '/OC /B BDC 0 g 40 5 m 60 25 l S EMC',
  // A clip opened in A, whose paint becomes n, used by a fill in B, with Q in B.
  '/OC /A BDC q 40 40 20 15 re W f EMC /OC /B BDC 1 1 0 rg 0 30 64 34 re f Q EMC',
  // A hidden inline image in its own group, and a hidden shading beside a kept triangle.
  '/OC /A BDC q 10 0 0 10 50 50 cm BI /W 1 /H 1 /CS /G /BPC 8 /F /AHx ID 80> EI Q EMC',
  'q /OC /A BDC /Sh sh EMC /OC /B BDC 0 0 m 5 0 l 0 5 l f EMC Q',
  // A dead group, a group holding an unbalanced Artifact sequence, and one holding BX and EX.
  'q /OC /A BDC 0.5 g 1 1 9 9 re f EMC Q',
  'q /Artifact BMC /OC /A BDC 2 2 7 7 re f EMC Q 0 0 0 1 k EMC',
  'q BX /OC /A BDC 3 3 3 3 re f EMC EX Q',
  // A membership dictionary written in place naming the hidden group is unlayered; a named group OCGs does not list has no effect.
  '/OC <</Type/OCMD/OCGs[10 0 R]>> BDC 0.25 g 20 20 4 4 re f EMC',
  '/OC /U BDC 0 0 1 rg 50 0 14 8 re f EMC',
  // Content outside any optional content.
  '0.75 g 30 50 6 6 re f',
  // Kept invisible text alone in its group.
  'q /OC /B BDC BT /F 8 Tf 3 Tr 2 2 Td (ocr) Tj ET EMC Q',
  // A hidden and a kept image XObject, each in its group.
  '/OC /A BDC q 8 0 0 8 0 50 cm /Im Do Q EMC',
  '/OC /B BDC q 8 0 0 4 54 56 cm /Im Do Q EMC',
].join('\n');

const KEPT_PAGE = [
  '1 0 0 rg 0 0 1 rg 0 40 10 20 re f 3 w 0 g 40 5 m 60 25 l S q 40 40 20 15 re W n 1 1 0 rg 0 30 64 34 re f Q q 0 0 m 5 0 l 0 5 l f Q',
  '/Artifact BMC 0 0 0 1 k EMC',
  'BX EX 0.25 g 20 20 4 4 re f 0 0 1 rg 50 0 14 8 re f 0.75 g 30 50 6 6 re f',
  'q BT /F 8 Tf 3 Tr 2 2 Td (ocr) Tj ET Q',
  'q 8 0 0 4 54 56 cm /Im Do Q ',
].join('\n');

// The groups of LAYERS, A off and B on, U a group OCProperties does not list, with the image, form, shading and font of LAYERS, a shading pattern, and `objects` besides.
const withResources = (resources: string, objects: Fixture['objects'] = []): Fixture => ({
  catalog: LAYERS.catalog,
  resources,
  objects: [
    { number: 10, body: '<</Type/OCG/Name(A)>>' },
    { number: 11, body: '<</Type/OCG/Name(B)>>' },
    { number: 12, body: '<</Type/OCG/Name(U)>>' },
    IMAGE,
    FORM,
    SHADING,
    FONT,
    { number: 300, body: '<</PatternType 2/Shading 22 0 R>>' },
    ...objects,
  ],
  size: 64,
});

// Each key of a dictionary with, for a dictionary value, its keys, and otherwise the kind of the value.
const shape = (entries: PdfDictionaryEntries | undefined) =>
  entries === undefined
    ? undefined
    : [...entries.entries()].map(([key, value]) => [
        latin1Text(key),
        value.kind === 'dictionary' ? [...value.entries.entries()].map(([name]) => latin1Text(name)) : value.kind,
      ]);

const prunedPage = ({ pruned, resources }: FilteredPage) => shape(pruned.dictionaries.get(resources));

// The source resources of the variant of the form numbered `number`.
const variantResources = ({ plan }: FilteredPage, number: number): PdfDictionaryEntries | undefined =>
  plan.variants.find(variant => variant.form.objectNumber === number)?.resources;

// The dictionary written at the end of `path` from the Resources of the page of `document`, every reference on the way read in it.
const writtenAt = (document: LoadedDocument, path: ReadonlyArray<string | number>): PdfDictionaryEntries | undefined => {
  const page = document.get(document.page(0).reference);
  let value = page.kind === 'dictionary' ? page.entries.get(latin1Bytes('Resources')) : undefined;
  for (const step of path) {
    const object = value?.kind === 'reference' ? document.get(value) : value;
    value =
      typeof step === 'number'
        ? object?.kind === 'array'
          ? object.items[step]
          : undefined
        : object?.kind === 'dictionary'
          ? object.entries.get(latin1Bytes(step))
          : undefined;
  }
  const object = value?.kind === 'reference' ? document.get(value) : value;
  return object?.kind === 'dictionary' ? object.entries : undefined;
};

// A Type 3 font written directly whose A procedure is the object numbered `procedure` and whose Resources entry is `resources`.
const type3Font = (procedure: number, resources: string): string =>
  `<</Type/Font/Subtype/Type3/FontBBox[0 0 1000 1000]/FontMatrix[0.001 0 0 0.001 0 0]/CharProcs<</A ${String(procedure)} 0 R>>/Encoding<</Type/Encoding/Differences[65/A]>>/FirstChar 65/LastChar 65/Widths[1000]/Resources ${resources}>>`;

// A page drawing form 345, which shows text in a Type 3 font written directly in its Resources, object 346, whose Resources are object 346 again, with `properties` besides.
const cyclicFont = (properties: string): Fixture =>
  withResources('/XObject<</F 345 0 R>>', [
    form(345, '/Resources 346 0 R', 'BT /T3 8 Tf 0 0 1 rg 10 10 Td (A) Tj ET'),
    { number: 346, body: `<</Font<</T3 ${type3Font(342, '346 0 R')}>>${properties}>>` },
    { number: 342, body: streamBody('', '1000 0 d0 0 0 600 800 re f') },
  ]);

// A page showing text in a Type 3 font written directly in Font category 360, whose procedure shows the font again and whose Resources name category 360, with `properties` besides.
const selfShowingFont = (properties: string): Fixture =>
  withResources('/Font 360 0 R', [
    { number: 360, body: `<</T3 ${type3Font(361, `<</Font 360 0 R${properties}>>`)}>>` },
    { number: 361, body: streamBody('', '1000 0 d0 BT /T3 1000 Tf (A) Tj ET') },
  ]);

// A page showing text in the first of `links` Type 3 fonts written directly, the Resources of each, object 1000 plus its index, holding the next in its Font category and a property list no procedure names, which the copy drops, and the one procedure, object 999, only selecting the next font; the last Resources hold an indexed colour space instead of a font, and with `pruned` 'deepest' only the last hold the property list, so that only their copy differs from them. `extra` adds fonts to the page's Font category, which `content` shows. Placed under a selection, that colour space array is the deepest value written, 4 + 3 * `links` levels from the root of the form.
const CHAIN_TEXT = 'BT /F0 8 Tf 0 0 1 rg 10 10 Td (A) Tj ET';
const chainFont = (index: number): string => type3Font(999, `${String(1000 + index)} 0 R`);
const fontChain = (links: number, extra = '', content = CHAIN_TEXT, pruned: 'every' | 'deepest' = 'every'): Uint8Array => {
  const fixture = withResources(`/Font<</F0 ${chainFont(0)}${extra}>>`, [
    { number: 999, body: streamBody('', '1000 0 d0 BT /F0 1 Tf ET') },
    ...Array.from({ length: links }, (_, index) => ({
      number: 1000 + index,
      body:
        index + 1 < links
          ? `<</Font<</F0 ${chainFont(index + 1)}>>${pruned === 'every' ? '/Properties<</X<<>>>>' : ''}>>`
          : '<</ColorSpace<</CS[/Indexed/DeviceRGB 0<000000>]>>/Properties<</X<<>>>>>>',
    })),
  ]);
  return textPdfBytes({
    pages: [{ content, resources: fixture.resources, mediaBox: '0 0 64 64' }],
    objects: fixture.objects,
    catalog: fixture.catalog,
  });
};

// The same page as `fontChain`, but the Resources of the last link hold the first font again, so the chain loops back to the page's font.
const loopChain = (links: number): Uint8Array => {
  const fixture = withResources(`/Font<</F0 ${chainFont(0)}>>`, [
    { number: 999, body: streamBody('', '1000 0 d0 BT /F0 1 Tf ET') },
    ...Array.from({ length: links }, (_, index) => ({
      number: 1000 + index,
      body: `<</Font<</F0 ${chainFont(index + 1 < links ? index + 1 : 0)}>>/Properties<</X<<>>>>>>`,
    })),
  ]);
  return textPdfBytes({
    pages: [{ content: CHAIN_TEXT, resources: fixture.resources, mediaBox: '0 0 64 64' }],
    objects: fixture.objects,
    catalog: fixture.catalog,
  });
};

// Places page 0 of `bytes`, loaded with `options`, in a new document under a selection that turns every group off.
const placeChain = (bytes: Uint8Array, options: LoadOptions = {}) => {
  const source = loadDocument(bytes, options);
  return () => placePage(createDocument(), source, 0, { optionalContent: { on: [] } });
};

// What placing page 0 of `fontChain(84, '', CHAIN_TEXT, 'deepest')`, the chain of 84 fonts of which only the deepest Resources are pruned, under a selection that turns every group off charges a budget on its source.
const FONT_CHAIN_CHARGE = 1_399_975;
// Places page 0 of that chain in a new document under a selection that turns every group off, under a budget of `maxProcessedBytes` on the source.
const placeDeepChain = (maxProcessedBytes: number): void => {
  const source = loadDocument(fontChain(84, '', CHAIN_TEXT, 'deepest'));
  createBudget([source], { maxProcessedBytes }).run(() => placePage(createDocument(), source, 0, { optionalContent: { on: [] } }));
};

// The keys of the Resources of the form that places page 0 of `bytes` under a selection that turns every group off, and of the Resources of each font written in them along the chain of entries that starts at `first` and goes on through F0 entries, read from the saved target under `maxNesting`.
const placedChain = (bytes: Uint8Array, maxNesting: number, first = 'F0'): Array<Array<string>> => {
  const target = createDocument();
  const form = placePage(target, loadDocument(bytes, { maxNesting }), 0, { optionalContent: { on: [] } });
  target.addPage({ mediaBox: rect(pt(0), pt(0), pt(64), pt(64)) }).draw(content => {
    content.form(form, [1, 0, 0, 1, 0, 0]);
  });
  const saved = loadDocument(target.save().chunks, { maxNesting });
  const get = (value: PdfDirectObject | undefined) => (value?.kind === 'reference' ? saved.get(value) : value);
  const entriesOf = (value: PdfDirectObject | undefined) => {
    const object = get(value);
    return object?.kind === 'dictionary' ? object.entries : object?.kind === 'stream' ? object.dictionary : undefined;
  };
  const [[, placed] = []] = entriesOf(saved.page(0).resources().get(latin1Bytes('XObject')))?.entries() ?? [];
  const chain: Array<Array<string>> = [];
  for (let resources = entriesOf(entriesOf(placed)?.get(latin1Bytes('Resources'))), name = first; resources !== undefined; name = 'F0') {
    chain.push([...resources.entries()].map(([key]) => latin1Text(key)));
    const font = entriesOf(entriesOf(resources.get(latin1Bytes('Font')))?.get(latin1Bytes(name)));
    resources = entriesOf(font?.get(latin1Bytes('Resources')));
  }
  return chain;
};

const softMask = (group: number): string => `<</SMask<</S/Luminosity/G ${String(group)} 0 R>>>>`;

// How many times a stop check that always stops is asked while the page's one operation and a soft-mask group's `count` are read, and what the pruned page is or what is thrown.
const stoppedUnfiltered = (count: number): { readonly asks: number; readonly result: unknown } => {
  const fixture = withResources(`/ExtGState<</SM${softMask(323)}>>`, [form(323, '/Resources<<>>', 'n '.repeat(count))]);
  let armed = false;
  let asks = 0;
  const shouldStop = (): boolean => {
    if (armed) {
      asks++;
    }
    return armed;
  };
  let result: unknown;
  try {
    result = prunedPage(
      filterPage('/SM gs', 'keep', {}, fixture, {}, run =>
        withOperation([], { maxProcessedBytes: Number.MAX_SAFE_INTEGER, maxImageBytes: Number.MAX_SAFE_INTEGER, stops: [stopCheck(shouldStop)] }, () => {
          // The ask an operation makes when it starts is not the filter's.
          armed = true;
          return run();
        }),
      ),
    );
  } catch (error: unknown) {
    result = error;
  }
  return { asks, result };
};

describe('filterLayers', () => {
  it('writes what a page mixing paths, a crossing clip, images, a shading, dead groups and invisible text draws in the kept layer, with unlayered content kept or dropped', () => {
    expect([filter(PAGE), filter(PAGE, 'drop')]).toStrictEqual([
      KEPT_PAGE,
      [
        '1 0 0 rg 0 0 1 rg 0 40 10 20 re f 3 w 0 g 40 5 m 60 25 l S q 40 40 20 15 re W n 1 1 0 rg 0 30 64 34 re f Q q 0 0 m 5 0 l 0 5 l f Q',
        '/Artifact BMC 0 0 0 1 k EMC',
        'BX EX 0.25 g 0 0 1 rg 0.75 g q BT /F 8 Tf 3 Tr 2 2 Td (ocr) Tj ET Q',
        'q 8 0 0 4 54 56 cm /Im Do Q ',
      ].join('\n'),
    ]);
  });

  it('draws with optional content ignored what the page draws under the selection', () => {
    expect(render(KEPT_PAGE, 'ignore')).toStrictEqual(render(PAGE, 'default'));
  });

  it('removes adjacent hidden path segments while preserving comments and other operators between them', () => {
    const content = '/OC /A BDC 0 0 m\r\n1 2 l\t3 4 l % keep this comment\n5 6 l 2 w 7 8 l S EMC 0 0 9 9 re f';
    expect(filter(content)).toBe('% keep this comment\n2 w 0 0 9 9 re f');
  });

  it('hides content of a membership dictionary whose reading renderers contest, as the renderer hides it', () => {
    const page = '/OC /C BDC 1 0 0 rg 0 0 30 10 re f EMC /OC /B BDC 0 0 1 rg 0 40 10 20 re f EMC';
    const filtered = filter(page);
    expect(filtered).toBe('1 0 0 rg 0 0 1 rg 0 40 10 20 re f ');
    expect(render(filtered, 'ignore')).toStrictEqual(render(page, 'default'));
  });

  it('reads a name the Properties resources do not resolve as unlayered, and removes its marking', () => {
    expect([filter('/OC /Gone BDC 0 0 5 5 re f EMC'), filter('/OC /Gone BDC 0 0 5 5 re f EMC', 'drop')]).toStrictEqual(['0 0 5 5 re f ', '']);
  });

  it('reads a property list or an XObject that cannot be parsed as none, as the interpreter reads it', () => {
    expect([filter('/OC /Bad BDC 0 0 5 5 re f EMC'), filter('/OC /Bad BDC 0 0 5 5 re f EMC', 'drop'), filter('/OC /A BDC /Bad Do EMC')]).toStrictEqual([
      '0 0 5 5 re f ',
      '',
      '',
    ]);
  });

  it('throws the ParseError of content that cannot be read', () => {
    const content = '/OC /A BDC 0 0 5 5 re f EMC (unterminated';
    expect(() => filter(content)).toThrow(ParseError);
    expect(() => filter(content)).toThrow(expect.objectContaining({ offset: 28 }));
  });

  it('writes the same bytes for content split into spans at any position as for the content in one array', () => {
    const content =
      '/OC /A BDC 0 0 m 10 10 l S EMC  q /OC /A BDC 0 0 5 5 re f EMC Q\n/OC /B BDC 1 1 m 5 5 l S EMC q BX /OC /A BDC 1 1 3 3 re W f EMC EX Q q /OC /A BDC 1 1 3 3 re W f EMC /OC /B BDC 0 0 9 9 re f EMC Q BT /T3 8 Tf 2.00 Tr /OC /A BDC (A) Tj EMC ET';
    const contiguous = filter(content);
    const run = filterIn(LAYERS);
    const bytes = latin1Bytes(content);
    const split = Array.from({ length: bytes.length - 1 }, (_, index) =>
      run(streamBytesFromSpans([bytes.subarray(0, index + 1), bytes.subarray(index + 1)], bytes.length)),
    );
    expect(contiguous).toBe('1 1 m 5 5 l S BX EX q 1 1 3 3 re W n 0 0 9 9 re f Q BT /T3 8 Tf 2.00 Tr 3 Tr (A) Tj 2.00 Tr ET');
    expect(split).toStrictEqual(split.map(() => contiguous));
  });

  it('hides what optional content nested in hidden optional content holds, and keeps what unlayered optional content nested in a visible layer holds', () => {
    expect([
      filter('/OC /A BDC /OC /B BDC 0 0 9 9 re f EMC EMC'),
      filter('/OC /B BDC /OC /A BDC 0 0 9 9 re f EMC EMC'),
      filter('/OC /B BDC /OC /U BDC 0 0 9 9 re f EMC EMC', 'drop'),
      filter('/OC /U BDC 0 0 9 9 re f EMC', 'drop'),
    ]).toStrictEqual(['', '', '0 0 9 9 re f ', '']);
  });

  it('gives marked content that is not optional content the visibility of the optional content around it', () => {
    expect([
      filter('/OC /A BDC /Span BMC 0 0 9 9 re f EMC EMC'),
      filter('/OC /B BDC /Span BMC 0 0 9 9 re f EMC EMC', 'drop'),
      filter('/Span BMC 0 0 9 9 re f EMC', 'drop'),
    ]).toStrictEqual(['/Span BMC EMC ', '/Span BMC 0 0 9 9 re f EMC ', '/Span BMC EMC']);
  });

  it('decides a path at its painting operator, keeping the operators malformed content puts inside the path object', () => {
    expect([
      filter('/OC /B BDC 0 0 m 10 10 l EMC /OC /A BDC S EMC'),
      filter('/OC /A BDC 0 0 m 10 10 l EMC /OC /B BDC S EMC'),
      filter('/OC /A BDC 0 0 m 1 0 0 1 5 5 cm 10 0 l /Span BMC 10 10 l EMC f EMC'),
    ]).toStrictEqual(['', '0 0 m 10 10 l S ', '1 0 0 1 5 5 cm /Span BMC EMC ']);
  });

  it('ends a hidden path that q or Q falls inside with n, and keeps the group it crosses', () => {
    expect([filter('/OC /A BDC 0 0 m q 5 5 l Q f EMC'), filter('/OC /A BDC q 0 0 m Q 5 5 l f EMC'), filter('/OC /A BDC 0 0 m q 5 5 l f Q EMC')]).toStrictEqual([
      '0 0 m q 5 5 l Q n ',
      'q 0 0 m Q 5 5 l n ',
      '0 0 m q 5 5 l n Q ',
    ]);
  });

  it('keeps a group that a pending clip crosses, since Q does not restore it, and draws with optional content ignored what the original draws', () => {
    const before = '0 0 1 rg W q /OC /A BDC 0 0 5 5 re f EMC Q 0 0 9 9 re f 0 1 0 rg 0 0 64 64 re f';
    const inside = '0 0 1 rg q W Q 0 0 9 9 re f 0 1 0 rg 0 0 64 64 re f';
    const filtered = [filter(before), filter(inside)];
    expect(filtered).toStrictEqual(['0 0 1 rg W q 0 0 5 5 re n Q 0 0 9 9 re f 0 1 0 rg 0 0 64 64 re f', inside]);
    expect(filtered.map(content => render(content, 'ignore'))).toStrictEqual([render(before, 'default'), render(inside, 'default')]);
  });

  it('removes a group whose only paint is a visible n, which paints nothing', () => {
    expect(filter('q 0 0 5 5 re W n Q')).toBe('');
  });

  it('keeps a group inside a text object or one a text object crosses, an unbalanced Q, and a group still open at the end', () => {
    expect([
      filter('BT q /OC /A BDC 0 0 5 5 re f EMC Q ET'),
      filter('q BT /OC /A BDC 0 0 5 5 re f EMC Q ET'),
      filter('BT q /OC /A BDC 0 0 5 5 re f EMC ET Q'),
      filter('Q /OC /A BDC 0 0 5 5 re f EMC'),
      filter('q /OC /A BDC 0 0 5 5 re f EMC'),
    ]).toStrictEqual(['BT q Q ET', 'q BT Q ET', 'BT q ET Q', 'Q ', 'q ']);
  });

  it('removes an EMC with no sequence open in the stream, and keeps balanced marked content that is not optional content', () => {
    expect([filter('EMC 0 0 5 5 re f EMC'), filter('/Span <</ActualText (x)>> BDC /OC /A BDC 0 0 5 5 re S EMC EMC')]).toStrictEqual([
      '0 0 5 5 re f ',
      '/Span <</ActualText (x)>> BDC EMC',
    ]);
  });

  it('removes a marked-content pair balanced inside a removed group, and keeps one whose partner is outside it', () => {
    expect([
      filter('q /Span BMC q /OC /A BDC 0 0 5 5 re f EMC EMC Q Q'),
      filter('/Span BMC q /OC /A BDC 0 0 5 5 re f EMC EMC Q'),
      filter('q q /Span BMC /OC /A BDC 0 0 5 5 re f EMC Q Q EMC'),
    ]).toStrictEqual(['', '/Span BMC EMC', '/Span BMC EMC']);
  });

  it('keeps every BX and EX of nested removed groups, however many there are', () => {
    const count = 2 ** 17 + 1;
    expect(filter(`q q ${'BX '.repeat(count)}Q Q`)).toBe(Array.from({ length: count }, () => 'BX').join(' '));
  });

  it('removes a hidden form, image or missing XObject with the group it leaves empty', () => {
    expect(filter('q /OC /A BDC /Fm Do EMC Q q /OC /A BDC /Im Do EMC Q q /OC /A BDC /Missing Do EMC Q q /OC /B BDC /Missing Do EMC Q')).toBe('q /Missing Do Q');
  });

  it('copies operators the interpreter ignores, such as BDC without its property list', () => {
    expect(filter('/OC BDC 0 0 5 5 re f EMC')).toBe('/OC BDC 0 0 5 5 re f ');
  });

  it('keeps apart two regular tokens that a removal or a render-mode wrapper brings together', () => {
    expect([
      filter('q BX/OC/A BDC 0 0 1 1 re f EMC EX Q'),
      filter('0 0 1 1 re W/OC/A BDC f EMC'),
      filter('BT/TT 8 Tf/OC/A BDC 0 0(A)"/OC/A BDC(A)Tj EMC EMC/OC/B BDC(A)Tj EMC ET'),
    ]).toStrictEqual(['BX EX', '0 0 1 1 re W n ', 'BT/TT 8 Tf 3 Tr 0 0(A)"(A)Tj 0 Tr (A)Tj ET']);
  });

  describe('hidden text', () => {
    // One text object in the embedded TrueType font mixing hidden and kept Tj, TJ, ' and " in modes 0, 2, 4 and 7, the kept layer second, with a fill after it that the text in modes 4 and 7 clips.
    const MIXED = [
      'q BT /TT 8 Tf 9 TL 2 50 Td',
      '/OC /A BDC (AA) Tj EMC /OC /B BDC (A) Tj EMC',
      '2 Tr /OC /A BDC [(A) -500 (A)] TJ EMC /OC /B BDC [(AAA)] TJ EMC',
      "4 Tr /OC /A BDC (AAAA) ' EMC /OC /B BDC (A) ' EMC",
      '7 Tr /OC /A BDC 2 1 (AA) " EMC /OC /B BDC 0 0 (AAA) " EMC',
      'ET 0 0 1 rg 0 0 64 64 re f Q',
    ].join('\n');

    it('writes hidden shows in a mode that paints nothing and keeps the clip of those in clipping modes, restoring the mode in force after them', () => {
      expect(filter(MIXED)).toBe(
        [
          'q BT /TT 8 Tf 9 TL 2 50 Td',
          '3 Tr (AA) Tj 0 Tr (A) Tj 2 Tr 3 Tr [(A) -500 (A)] TJ 2 Tr [(AAA)] TJ 4 Tr 7 Tr (AAAA) \' 4 Tr (A) \' 7 Tr 2 1 (AA) " 0 0 (AAA) " ET 0 0 1 rg 0 0 64 64 re f Q',
        ].join('\n'),
      );
    });

    it('draws with optional content ignored what text in each mode draws and clips under the selection', () => {
      expect(render(filter(MIXED), 'ignore')).toStrictEqual(render(MIXED, 'default'));
    });

    it('writes a hidden show of a Type 3 font in mode 3 in every mode, and draws what the original draws under the selection', () => {
      const content = 'q BT /T3 8 Tf 4 Tr 2 2 Td /OC /A BDC (A) Tj EMC /OC /B BDC (A) Tj EMC 7 Tr 20 20 Td /OC /A BDC (A) Tj EMC ET 1 0 0 rg 40 0 24 64 re f Q';
      const filtered = filter(content);
      expect(filtered).toBe('q BT /T3 8 Tf 4 Tr 2 2 Td 3 Tr (A) Tj 4 Tr (A) Tj 7 Tr 20 20 Td 3 Tr (A) Tj 7 Tr ET 1 0 0 rg 40 0 24 64 re f Q');
      expect(render(filtered, 'ignore')).toStrictEqual(render(content, 'default'));
    });

    it('wraps consecutive hidden shows in one wrapper, and those a kept show separates in one each', () => {
      expect([
        filter("BT /TT 8 Tf /OC /A BDC (A) Tj 0 -9 Td (AA) Tj EMC /OC /A BDC (A) ' EMC ET"),
        filter('BT /TT 8 Tf /OC /A BDC (A) Tj EMC /OC /B BDC (A) Tj EMC /OC /A BDC (AA) Tj EMC ET'),
      ]).toStrictEqual(["BT /TT 8 Tf 3 Tr (A) Tj 0 -9 Td (AA) Tj (A) ' 0 Tr ET", 'BT /TT 8 Tf 3 Tr (A) Tj 0 Tr (A) Tj 3 Tr (AA) Tj 0 Tr ET']);
    });

    it('ends a run of hidden shows at an operator that sets or saves the render mode or draws a form, and draws with optional content ignored what the original draws under the selection', () => {
      const cases = [
        // Tr inside the run.
        ['BT /TT 8 Tf 2 50 Td /OC /A BDC (A) Tj 2 Tr (A) Tj EMC ET', 'BT /TT 8 Tf 2 50 Td 3 Tr (A) Tj 0 Tr 2 Tr 3 Tr (A) Tj 2 Tr ET'],
        // q and Q between hidden shows, and a kept show after Q, which has mode 0 restored.
        ['BT /TT 8 Tf 2 50 Td q /OC /A BDC (A) Tj EMC Q /OC /A BDC (A) Tj EMC ET', 'BT /TT 8 Tf 2 50 Td q 3 Tr (A) Tj 0 Tr Q 3 Tr (A) Tj 0 Tr ET'],
        [
          'BT /TT 8 Tf 2 50 Td /OC /A BDC (A) Tj q (A) Tj Q EMC /OC /B BDC (A) Tj EMC ET',
          'BT /TT 8 Tf 2 50 Td 3 Tr (A) Tj 0 Tr q 3 Tr (A) Tj 0 Tr Q (A) Tj ET',
        ],
        // A form between hidden shows draws in the render mode in force.
        ['BT /TT 8 Tf 2 50 Td /OC /A BDC (A) Tj EMC /FmT Do /OC /A BDC (A) Tj EMC ET', 'BT /TT 8 Tf 2 50 Td 3 Tr (A) Tj 0 Tr /PWLAYER0 Do 3 Tr (A) Tj 0 Tr ET'],
      ] as const;
      expect(cases.map(([content]) => filter(content))).toStrictEqual(cases.map(([, filtered]) => filtered));
      expect(cases.map(([content]) => renderPlaced(filterPage(content)))).toStrictEqual(cases.map(([content]) => render(content, 'default')));
      expect(filter('BT /TT 8 Tf /OC /B BDC (A) Tj /Fm Do EMC /OC /A BDC (A) Tj EMC ET')).toBe('BT /TT 8 Tf (A) Tj /PWLAYER0 Do 3 Tr (A) Tj 0 Tr ET');
    });

    it('takes the render mode and font that Q restores, and draws with optional content ignored what the original draws under the selection', () => {
      const content = '/TT 8 Tf 4 Tr q /T3 8 Tf 0 Tr Q BT 2 50 Td /OC /A BDC (A) Tj EMC /OC /B BDC (A) Tj EMC ET 0 0 1 rg 0 0 64 64 re f';
      const filtered = filter(content);
      expect([
        filter('/TT 8 Tf 4 Tr q /T3 8 Tf 0 Tr Q BT /OC /A BDC (A) Tj EMC ET'),
        filter('q 7 Tr Q BT /TT 8 Tf /OC /A BDC (A) Tj EMC ET'),
        filtered,
      ]).toStrictEqual([
        '/TT 8 Tf 4 Tr BT 7 Tr (A) Tj 4 Tr ET',
        'BT /TT 8 Tf 3 Tr (A) Tj 0 Tr ET',
        '/TT 8 Tf 4 Tr BT 2 50 Td 7 Tr (A) Tj 4 Tr (A) Tj ET 0 0 1 rg 0 0 64 64 re f',
      ]);
      expect(render(filtered, 'ignore')).toStrictEqual(render(content, 'default'));
      const unclipped = 'q 7 Tr Q BT /TT 8 Tf 2 50 Td /OC /A BDC (A) Tj EMC ET';
      expect(render(filter(unclipped), 'ignore')).toStrictEqual(render(unclipped, 'default'));
    });

    it('keeps the render mode in force past a Tr outside Table 106, which it copies, and draws with optional content ignored what the original draws', () => {
      expect([
        filter('BT /TT 8 Tf 8 Tr /OC /A BDC (A) Tj EMC ET'),
        filter('BT /TT 8 Tf 5 Tr -1 Tr /OC /A BDC (A) Tj EMC ET'),
        filter('BT /TT 8 Tf 3 Tr 2.5 Tr /OC /A BDC (A) Tj EMC ET'),
      ]).toStrictEqual(['BT /TT 8 Tf 8 Tr 3 Tr (A) Tj 0 Tr ET', 'BT /TT 8 Tf 5 Tr -1 Tr 7 Tr (A) Tj 5 Tr ET', 'BT /TT 8 Tf 3 Tr 2.5 Tr (A) Tj ET']);
      const content = 'q BT /TT 8 Tf 5 Tr 8 Tr 2 50 Td /OC /A BDC (AA) Tj EMC ET 0 0 1 rg 0 0 64 64 re f Q';
      expect(render(filter(content), 'ignore')).toStrictEqual(render(content, 'default'));
    });

    it('restores the render mode in force with its Tr operand as written', () => {
      expect(filter('BT /TT 8 Tf 2.0 Tr /OC /A BDC (A) Tj EMC ET')).toBe('BT /TT 8 Tf 2.0 Tr 3 Tr (A) Tj 2.0 Tr ET');
    });

    it('takes the font from a graphics state Font entry of the form [font size], and keeps the font in force for one of another form', () => {
      expect([
        filter('BT /TT 8 Tf 7 Tr /S3 gs /OC /A BDC (A) Tj EMC ET'),
        filter('BT /T3 8 Tf 7 Tr /STT gs /OC /A BDC (A) Tj EMC ET'),
        filter('BT /TT 8 Tf 7 Tr /Sized gs /OC /A BDC (A) Tj EMC ET'),
      ]).toStrictEqual(['BT /TT 8 Tf 7 Tr /S3 gs 3 Tr (A) Tj 7 Tr ET', 'BT /T3 8 Tf 7 Tr /STT gs (A) Tj ET', 'BT /TT 8 Tf 7 Tr /Sized gs (A) Tj ET']);
    });

    it('writes a hidden show in a font that cannot be resolved, or before any font is selected, in mode 3', () => {
      expect([
        filter('BT /Missing 8 Tf 7 Tr /OC /A BDC (A) Tj EMC ET'),
        filter('BT /Bad 8 Tf 7 Tr /OC /A BDC (A) Tj EMC ET'),
        filter('BT 5 Tr /OC /A BDC (A) Tj EMC ET'),
        filter('BT /TT 8 Tf 7 Tr /OC /A BDC (A) Tj EMC 3 Tr /OC /A BDC (A) Tj EMC ET'),
      ]).toStrictEqual([
        'BT /Missing 8 Tf 7 Tr 3 Tr (A) Tj 7 Tr ET',
        'BT /Bad 8 Tf 7 Tr 3 Tr (A) Tj 7 Tr ET',
        'BT 5 Tr 3 Tr (A) Tj 5 Tr ET',
        'BT /TT 8 Tf 7 Tr (A) Tj 3 Tr (A) Tj ET',
      ]);
    });

    it('keeps a hidden " so that the kept text after it is extracted where the original shows it', () => {
      const content = 'BT /F 10 Tf 14 TL 50 50 Td /OC /A BDC 3 1 (xy) " EMC /OC /B BDC (B C) Tj EMC ET';
      const filtered = filter(content);
      expect(filtered).toBe('BT /F 10 Tf 14 TL 50 50 Td 3 Tr 3 1 (xy) " 0 Tr (B C) Tj ET');
      expect(keptGlyphs(filtered, 'ignore')).toStrictEqual(keptGlyphs(content, 'default'));
      // After xy, each Helvetica glyph 5 wide plus 1 of character spacing, one line of 14 down; the space takes 3 of word spacing besides.
      expect(keptGlyphs(content, 'default')).toStrictEqual([
        ['B', 62, 36],
        [' ', 69.67, 36],
        ['C', 76.45, 36],
      ]);
    });

    it('removes a q…Q group outside a text object whose only shows are hidden, and keeps one inside a text object', () => {
      expect([
        filter('q BT /TT 8 Tf /OC /A BDC (A) Tj EMC ET Q'),
        filter('q BT /TT 8 Tf 7 Tr /OC /A BDC (A) Tj EMC ET Q'),
        filter('BT /TT 8 Tf q /OC /A BDC (A) Tj EMC Q ET'),
      ]).toStrictEqual(['', '', 'BT /TT 8 Tf q 3 Tr (A) Tj 0 Tr Q ET']);
    });

    it('keeps a q…Q group holding a hidden show outside a text object, whose advance Q does not undo, so that a later show is extracted where the original shows it', () => {
      const content = 'BT /F 10 Tf 50 50 Td ET q /OC /A BDC (xyxy) Tj EMC Q /OC /B BDC (B) Tj EMC';
      const filtered = filter(content);
      expect(filtered).toBe('BT /F 10 Tf 50 50 Td ET q 3 Tr (xyxy) Tj 0 Tr Q (B) Tj ');
      expect(keptGlyphs(filtered, 'ignore')).toStrictEqual(keptGlyphs(content, 'default'));
      // After xyxy, each Helvetica glyph 5 wide.
      expect(keptGlyphs(content, 'default')).toStrictEqual([['B', 70, 50]]);
    });
  });

  describe('forms and images', () => {
    it('filters a form once for each render mode it inherits and reads before setting its own, each variant restoring the mode its caller has', () => {
      const content =
        'q 1 Tr /FmH Do Q q 2 Tr 1 0 0 1 20 0 cm /FmH Do Q q 1 Tr 1 0 0 1 40 0 cm /FmH Do Q q 1 Tr 0 -20 Td /FmS Do Q q 2 Tr 1 0 0 1 20 -20 cm /FmS Do Q';
      const filtered = filterPage(content, 'keep', {}, FORMS);
      expect([latin1Text(filtered.content.bytes), variantsOf(filtered)]).toStrictEqual([
        'q 1 Tr /PWLAYER0 Do Q q 2 Tr 1 0 0 1 20 0 cm /PWLAYER1 Do Q q 1 Tr 1 0 0 1 40 0 cm /PWLAYER0 Do Q q 1 Tr 0 -20 Td /PWLAYER2 Do Q q 2 Tr 1 0 0 1 20 -20 cm /PWLAYER2 Do Q',
        [
          [40, 'unlayered', 1, undefined, 'BT /TT 8 Tf 2 40 Td 3 Tr (A) Tj 1 Tr (A) Tj ET'],
          [40, 'unlayered', 2, undefined, 'BT /TT 8 Tf 2 40 Td 3 Tr (A) Tj 2 Tr (A) Tj ET'],
          [41, 'unlayered', undefined, undefined, 'BT /TT 8 Tf 0 Tr 2 30 Td 3 Tr (A) Tj 0 Tr (A) Tj ET'],
        ],
      ]);
      expect(renderPlaced(filtered)).toStrictEqual(render(content, 'default', FORMS));
    });

    it('filters a form once for each Type 3-ness of the font it inherits where its render mode leaves the wrapper to the font', () => {
      const content = 'q /TT 8 Tf /FmF Do Q q /T3 8 Tf 1 0 0 1 20 0 cm /FmF Do Q q /Missing 8 Tf 1 0 0 1 40 0 cm /FmF Do Q';
      const filtered = filterPage(content, 'keep', {}, FORMS);
      expect([latin1Text(filtered.content.bytes), variantsOf(filtered)]).toStrictEqual([
        'q /TT 8 Tf /PWLAYER0 Do Q q /T3 8 Tf 1 0 0 1 20 0 cm /PWLAYER1 Do Q q /Missing 8 Tf 1 0 0 1 40 0 cm /PWLAYER1 Do Q',
        [
          [42, 'unlayered', undefined, false, 'BT 5 Tr 2 20 Td 7 Tr (A) Tj 5 Tr ET 0 0 1 rg 0 0 64 64 re f'],
          [42, 'unlayered', undefined, true, 'BT 5 Tr 2 20 Td 3 Tr (A) Tj 5 Tr ET 0 0 1 rg 0 0 64 64 re f'],
        ],
      ]);
      expect(renderPlaced(filtered)).toStrictEqual(render(content, 'default', FORMS));
    });

    it('filters a form that draws a form reading the inherited render mode once for each mode, and nesting adds no variants of its own', () => {
      const content = 'q 1 Tr /Wrap Do Q q 2 Tr 1 0 0 1 20 0 cm /Wrap Do Q q 1 Tr 1 0 0 1 40 0 cm /Wrap Do Q';
      const filtered = filterPage(content, 'keep', {}, FORMS);
      expect([latin1Text(filtered.content.bytes), variantsOf(filtered)]).toStrictEqual([
        'q 1 Tr /PWLAYER0 Do Q q 2 Tr 1 0 0 1 20 0 cm /PWLAYER1 Do Q q 1 Tr 1 0 0 1 40 0 cm /PWLAYER0 Do Q',
        [
          [40, 'unlayered', 1, undefined, 'BT /TT 8 Tf 2 40 Td 3 Tr (A) Tj 1 Tr (A) Tj ET'],
          [43, 'unlayered', 1, undefined, '/PWLAYER0 Do'],
          [40, 'unlayered', 2, undefined, 'BT /TT 8 Tf 2 40 Td 3 Tr (A) Tj 2 Tr (A) Tj ET'],
          [43, 'unlayered', 2, undefined, '/PWLAYER1 Do'],
        ],
      ]);
      expect(renderPlaced(filtered)).toStrictEqual(render(content, 'default', FORMS));
    });

    it('filters a form that draws a form reading the inherited font once for each Type 3-ness of that font', () => {
      // G sets mode 5 and shows hidden text in the font it inherits, then fills a square away from the glyph; WrapG only draws G.
      const fixture = withForms('/WrapG 81 0 R', [
        form(80, LAYERED, 'BT 5 Tr 2 20 Td /OC /A BDC (A) Tj EMC ET 0 0 1 rg 40 40 4 4 re f'),
        form(81, '/Resources<</XObject<</G 80 0 R>>>>', '/G Do'),
      ]);
      const content = 'q /TT 8 Tf /WrapG Do Q q /T3 8 Tf 1 0 0 1 20 0 cm /WrapG Do Q';
      const filtered = filterPage(content, 'keep', {}, fixture);
      expect([latin1Text(filtered.content.bytes), variantsOf(filtered)]).toStrictEqual([
        'q /TT 8 Tf /PWLAYER0 Do Q q /T3 8 Tf 1 0 0 1 20 0 cm /PWLAYER1 Do Q',
        [
          [80, 'unlayered', undefined, false, 'BT 5 Tr 2 20 Td 7 Tr (A) Tj 5 Tr ET 0 0 1 rg 40 40 4 4 re f'],
          [81, 'unlayered', undefined, false, '/PWLAYER0 Do'],
          [80, 'unlayered', undefined, true, 'BT 5 Tr 2 20 Td 3 Tr (A) Tj 5 Tr ET 0 0 1 rg 40 40 4 4 re f'],
          [81, 'unlayered', undefined, true, '/PWLAYER1 Do'],
        ],
      ]);
      expect(renderPlaced(filtered)).toStrictEqual(render(content, 'default', fixture));
    });

    it('records that a form reads the inherited font when it reads the inherited mode, so that a later draw in a mode that leaves the wrapper to the font reuses its variant', () => {
      // X shows hidden text in the mode and font it inherits, then fills the page.
      const fixture = withForms('/X 82 0 R', [form(82, LAYERED, 'BT 2 20 Td /OC /A BDC (A) Tj EMC ET 0 0 1 rg 0 0 64 64 re f')]);
      const content = 'q 0 Tr /TT 8 Tf /X Do Q q 5 Tr /TT 8 Tf /X Do Q q 5 Tr /TT 8 Tf /X Do Q';
      const filtered = filterPage(content, 'keep', {}, fixture);
      expect([latin1Text(filtered.content.bytes), variantsOf(filtered)]).toStrictEqual([
        'q 0 Tr /TT 8 Tf /PWLAYER0 Do Q q 5 Tr /TT 8 Tf /PWLAYER1 Do Q q 5 Tr /TT 8 Tf /PWLAYER1 Do Q',
        [
          [82, 'unlayered', 0, false, 'BT 2 20 Td 3 Tr (A) Tj 0 Tr ET 0 0 1 rg 0 0 64 64 re f'],
          [82, 'unlayered', 5, false, 'BT 2 20 Td 7 Tr (A) Tj 5 Tr ET 0 0 1 rg 0 0 64 64 re f'],
        ],
      ]);
      expect(renderPlaced(filtered)).toStrictEqual(render(content, 'default', fixture));
    });

    it('filters a form drawn after a Tr outside Table 106 as inheriting the render mode in force before it, which draws as that mode does', () => {
      // Y shows hidden text and then kept text in the mode and font it inherits.
      const fixture = withForms('/Y 83 0 R', [form(83, LAYERED, 'BT 2 20 Td /OC /A BDC (A) Tj EMC (A) Tj ET')]);
      const content = 'q 9 Tr /TT 8 Tf /Y Do Q q 1 Tr -1 Tr /T3 8 Tf 1 0 0 1 0 20 cm /Y Do Q q 1 Tr 2.5 Tr /T3 8 Tf 1 0 0 1 20 20 cm /Y Do Q';
      const filtered = filterPage(content, 'keep', {}, fixture);
      expect([latin1Text(filtered.content.bytes), variantsOf(filtered)]).toStrictEqual([
        'q 9 Tr /TT 8 Tf /PWLAYER0 Do Q q 1 Tr -1 Tr /T3 8 Tf 1 0 0 1 0 20 cm /PWLAYER1 Do Q q 1 Tr 2.5 Tr /T3 8 Tf 1 0 0 1 20 20 cm /PWLAYER1 Do Q',
        [
          [83, 'unlayered', 0, false, 'BT 2 20 Td 3 Tr (A) Tj 0 Tr (A) Tj ET'],
          [83, 'unlayered', 1, true, 'BT 2 20 Td 3 Tr (A) Tj 1 Tr (A) Tj ET'],
        ],
      ]);
      expect(renderPlaced(filtered)).toStrictEqual(render(content, 'default', fixture));
    });

    it("reads the page's resources in a form without Resources that a form with Resources draws", () => {
      // Inner fills a square in A, which only the page's Properties name, and one outside any optional content.
      const fixture = withForms('/Outer 85 0 R', [
        form(84, '', '/OC /A BDC 0 0 32 32 re f EMC 0 0 1 rg 32 32 8 8 re f'),
        form(85, '/Resources<</XObject<</Inner 84 0 R>>>>', '/Inner Do'),
      ]);
      const filtered = filterPage('/Outer Do', 'keep', {}, fixture);
      expect([latin1Text(filtered.content.bytes), variantsOf(filtered)]).toStrictEqual([
        '/PWLAYER0 Do',
        [
          [84, 'unlayered', undefined, undefined, '0 0 1 rg 32 32 8 8 re f'],
          [85, 'unlayered', undefined, undefined, '/PWLAYER0 Do'],
        ],
      ]);
      expect(renderPlaced(filtered)).toStrictEqual(render('/Outer Do', 'default', fixture));
    });

    it('removes the Do of a form that draws only an XObject that is neither a form nor an image', () => {
      const fixture = withForms('/FmM 86 0 R', [form(86, '/Resources<</XObject<</Missing 99 0 R>>>>', '/Missing Do')]);
      const filtered = filterPage('/FmM Do', 'keep', {}, fixture);
      expect([latin1Text(filtered.content.bytes), variantsOf(filtered)]).toStrictEqual(['', [[86, 'unlayered', undefined, undefined, undefined]]]);
    });

    it('reads no inherited font in a form whose graphics state Font entry selects one before its hidden text', () => {
      const fixture = withForms('/Gs 87 0 R', [
        form(
          87,
          '/Resources<</Properties<</A 10 0 R/B 11 0 R>>/ExtGState<</STT<</Font[24 0 R 8]>>>>>>',
          '/STT gs BT 4 Tr 2 20 Td /OC /A BDC (A) Tj EMC ET 0 0 1 rg 40 40 4 4 re f',
        ),
      ]);
      const content = 'q /TT 8 Tf /Gs Do Q q /T3 8 Tf 1 0 0 1 20 0 cm /Gs Do Q';
      const filtered = filterPage(content, 'keep', {}, fixture);
      expect([latin1Text(filtered.content.bytes), variantsOf(filtered)]).toStrictEqual([
        'q /TT 8 Tf /PWLAYER0 Do Q q /T3 8 Tf 1 0 0 1 20 0 cm /PWLAYER0 Do Q',
        [[87, 'unlayered', undefined, undefined, '/STT gs BT 4 Tr 2 20 Td 7 Tr (A) Tj 4 Tr ET 0 0 1 rg 40 40 4 4 re f']],
      ]);
      expect(renderPlaced(filtered)).toStrictEqual(render(content, 'default', fixture));
    });

    it("filters a form drawn in a kept layer and outside any optional content once for each scope under 'drop', and once under 'keep'", () => {
      const content = '/OC /B BDC /FmD Do EMC q 1 0 0 1 20 0 cm /FmD Do Q';
      const [kept, dropped] = [filterPage(content, 'keep', {}, FORMS), filterPage(content, 'drop', {}, FORMS)];
      expect([latin1Text(kept.content.bytes), variantsOf(kept), latin1Text(dropped.content.bytes), variantsOf(dropped)]).toStrictEqual([
        '/PWLAYER0 Do q 1 0 0 1 20 0 cm /PWLAYER0 Do Q',
        [[44, 'unlayered', undefined, undefined, '0 0 1 rg 0 0 8 8 re f 1 0 0 rg 8 8 8 8 re f ']],
        '/PWLAYER0 Do q 1 0 0 1 20 0 cm /PWLAYER1 Do Q',
        [
          [44, 'in-kept-layer', undefined, undefined, '0 0 1 rg 0 0 8 8 re f 1 0 0 rg 8 8 8 8 re f '],
          [44, 'unlayered', undefined, undefined, '0 0 1 rg 1 0 0 rg 8 8 8 8 re f '],
        ],
      ]);
      expect(renderPlaced(kept)).toStrictEqual(render(content, 'default', FORMS));
    });

    it('names a variant by a name the XObject resources it is added to do not use', () => {
      const taken: Fixture = { ...FORMS, resources: '/XObject<</Fm 21 0 R/PWLAYER0 20 0 R/PWLAYER2 20 0 R>>' };
      const content = 'q 8 0 0 8 30 30 cm /PWLAYER0 Do Q /Fm Do q 1 0 0 1 10 10 cm 1 Tr /Fm Do Q';
      const filtered = filterPage(content, 'keep', {}, taken);
      expect(latin1Text(filtered.content.bytes)).toBe('q 8 0 0 8 30 30 cm /PWLAYER0 Do Q /PWLAYER1 Do q 1 0 0 1 10 10 cm 1 Tr /PWLAYER1 Do Q');
      expect(renderPlaced(filtered)).toStrictEqual(render(content, 'default', taken));
    });

    it('gives the forms that two resource dictionaries draw through one XObject dictionary names of their own in it', () => {
      // S1 and S2 have Resources of their own sharing one XObject dictionary, and draw FmH under different render modes.
      const fixture = withForms('/S1 88 0 R/S2 89 0 R', [
        { number: 90, body: '<</FmH 40 0 R>>' },
        form(88, '/Resources<</XObject 90 0 R>>', '1 Tr /FmH Do'),
        form(89, '/Resources<</XObject 90 0 R>>', '1 0 0 1 20 0 cm 2 Tr /FmH Do'),
      ]);
      const content = '/S1 Do /S2 Do';
      const filtered = filterPage(content, 'keep', {}, fixture);
      expect([latin1Text(filtered.content.bytes), variantsOf(filtered)]).toStrictEqual([
        '/PWLAYER0 Do /PWLAYER1 Do',
        [
          [40, 'unlayered', 1, undefined, 'BT /TT 8 Tf 2 40 Td 3 Tr (A) Tj 1 Tr (A) Tj ET'],
          [88, 'unlayered', undefined, undefined, '1 Tr /PWLAYER0 Do'],
          [40, 'unlayered', 2, undefined, 'BT /TT 8 Tf 2 40 Td 3 Tr (A) Tj 2 Tr (A) Tj ET'],
          [89, 'unlayered', undefined, undefined, '1 0 0 1 20 0 cm 2 Tr /PWLAYER1 Do'],
        ],
      ]);
      expect(renderPlaced(filtered)).toStrictEqual(render(content, 'default', fixture));
    });

    it('removes the Do of a form whose variant keeps nothing, with the group it leaves empty, and of a form in hidden content', () => {
      const filtered = filterPage('q 1 0 0 1 5 5 cm /FmE Do Q /OC /A BDC /FmD Do EMC 0 0 1 1 re f', 'keep', {}, FORMS);
      expect([latin1Text(filtered.content.bytes), variantsOf(filtered)]).toStrictEqual(['0 0 1 1 re f', [[45, 'unlayered', undefined, undefined, undefined]]]);
    });

    it('removes a form whose own OC entry hides it under each P policy and a visibility expression, and keeps the others without it', () => {
      const content = MEMBERSHIPS.map(([name]) => `/${name} Do`).join(' ');
      const filtered = filterPage(content, 'keep', {}, FORMS);
      expect([latin1Text(filtered.content.bytes), variantsOf(filtered).map(([number]) => number)]).toStrictEqual([
        '/PWLAYER0 Do /PWLAYER1 Do /PWLAYER2 Do /PWLAYER3 Do ',
        [61, 63, 64, 66],
      ]);
      expect(renderPlaced(filtered)).toStrictEqual(render(content, 'default', FORMS));
    });

    it("filters a form whose own OC entry is visible as drawn in a kept layer under 'drop', even outside any optional content", () => {
      expect(variantsOf(filterPage('/FmOn Do /FmAnyOn Do', 'drop', {}, FORMS))).toStrictEqual([
        [61, 'in-kept-layer', undefined, undefined, square(1)],
        [63, 'in-kept-layer', undefined, undefined, square(3)],
      ]);
    });

    it('removes an image whose own OC entry hides it, keeps one it shows, and records it to be copied without the entry', () => {
      const content = 'q 8 0 0 8 0 0 cm /ImOff Do Q q 8 0 0 8 10 0 cm /ImOn Do Q q 8 0 0 4 20 0 cm /Im Do Q';
      const [kept, dropped] = [filterPage(content, 'keep', {}, FORMS), filterPage(content, 'drop', {}, FORMS)];
      expect([
        latin1Text(kept.content.bytes),
        [...kept.plan.images.values()],
        latin1Text(dropped.content.bytes),
        [...dropped.plan.images.values()],
      ]).toStrictEqual([
        'q 8 0 0 8 10 0 cm /ImOn Do Q q 8 0 0 4 20 0 cm /Im Do Q',
        [{ kind: 'reference', objectNumber: 47, generation: 0 }],
        'q 8 0 0 8 10 0 cm /ImOn Do Q ',
        [{ kind: 'reference', objectNumber: 47, generation: 0 }],
      ]);
      expect(renderPlaced(kept)).toStrictEqual(render(content, 'default', FORMS));
    });

    it('throws ParseError content-cycle for a form that draws itself, directly or through another form', () => {
      for (const content of ['/Self Do', '/Ping Do']) {
        expect(() => filterPage(content, 'keep', {}, FORMS)).toThrow(ParseError);
        expect(() => filterPage(content, 'keep', {}, FORMS)).toThrow(expect.objectContaining({ reason: 'content-cycle' }));
      }
    });

    it('throws the ParseError of a form whose data cannot be decoded', () => {
      expect(() => filterPage('/Broken Do', 'keep', {}, FORMS)).toThrow(ParseError);
      expect(() => filterPage('/Broken Do', 'keep', {}, FORMS)).toThrow(expect.objectContaining({ reason: 'stream-data' }));
    });

    it('counts the operations and content bytes of a form at every draw, a variant drawn again counting what its first pass counted', () => {
      const content = '/Fm Do '.repeat(3);
      // Three Do operations and three draws of the form's 3 operations; the page's 21 bytes, three draws of the form's 21 and three renamed Do operators of 12 bytes and a space each.
      const [operations, bytes] = [3 + 3 * 3, 21 + 3 * 21 + 3 * 13];
      const filtered = (limits: Limits): string => latin1Text(filterPage(content, 'keep', limits, FORMS).content.bytes);
      expect(filtered({ maxOperations: operations, maxContentBytes: bytes })).toBe('/PWLAYER0 Do /PWLAYER0 Do /PWLAYER0 Do ');
      expect(() => filtered({ maxOperations: operations - 1 })).toThrow(ResourceLimitError);
      expect(() => filtered({ maxOperations: operations - 1 })).toThrow(expect.objectContaining({ reason: 'max-operations' }));
      expect(() => filtered({ maxContentBytes: bytes - 1 })).toThrow(ResourceLimitError);
      expect(() => filtered({ maxContentBytes: bytes - 1 })).toThrow(expect.objectContaining({ reason: 'max-content-bytes' }));
    });

    it('filters forms nested as deep as maxNesting, and refuses one deeper as the interpreter does', () => {
      expect([nested(7, 7), nested(64, 200)]).toStrictEqual([7, 64]);
      expect(() => nested(8, 7)).toThrow(ResourceLimitError);
      expect(() => nested(8, 7)).toThrow(expect.objectContaining({ reason: 'max-nesting' }));
      expect(() => nested(65, 200)).toThrow(ResourceLimitError);
      expect(() => nested(65, 200)).toThrow(expect.objectContaining({ reason: 'content-stream-depth' }));
    });

    it('checks a variant drawn again deeper than its first draw against the nesting limit', () => {
      expect(nested(6, 7, true)).toBe(7);
      expect(() => nested(7, 7, true)).toThrow(ResourceLimitError);
      expect(() => nested(7, 7, true)).toThrow(expect.objectContaining({ reason: 'max-nesting' }));
    });

    it('counts the marked content a form opens with that open where it is drawn, its first draw and a later one alike', () => {
      const deep: Fixture = {
        ...FORMS,
        resources: '/XObject<</Fm 70 0 R>>',
        objects: [form(70, '', `${'/S BMC '.repeat(63)}0 0 1 1 re f${' EMC'.repeat(63)}`)],
      };
      const run = (content: string): number => filterPage(content, 'keep', {}, deep).plan.variants.length;
      expect(run('/S BMC /Fm Do EMC')).toBe(1);
      for (const content of ['/S BMC /S BMC /Fm Do EMC EMC', '/Fm Do /S BMC /S BMC /Fm Do EMC EMC']) {
        expect(() => run(content)).toThrow(ResourceLimitError);
        expect(() => run(content)).toThrow(expect.objectContaining({ reason: 'marked-content-depth' }));
      }
      // Fm60 opens no sequence of its own and draws a form that opens 60, so a later draw under 4 open sequences reaches 64 and one under 5 goes past it.
      const outer: Fixture = {
        ...FORMS,
        resources: '/XObject<</Fm60 72 0 R>>',
        objects: [form(71, '', `${'/S BMC '.repeat(60)}0 0 1 1 re f${' EMC'.repeat(60)}`), form(72, '/Resources<</XObject<</G 71 0 R>>>>', '/G Do')],
      };
      const redrawn = (open: number): number =>
        filterPage(`/Fm60 Do ${'/S BMC '.repeat(open)}/Fm60 Do${' EMC'.repeat(open)}`, 'keep', {}, outer).plan.variants.length;
      expect(redrawn(4)).toBe(2);
      expect(() => redrawn(5)).toThrow(ResourceLimitError);
      expect(() => redrawn(5)).toThrow(expect.objectContaining({ reason: 'marked-content-depth' }));
    });

    it('counts the marked content open in every form a form is drawn inside', () => {
      expect(nestedMarked(32)).toBe(2);
      expect(() => nestedMarked(33)).toThrow(ResourceLimitError);
      expect(() => nestedMarked(33)).toThrow(expect.objectContaining({ reason: 'marked-content-depth' }));
    });
  });

  describe('limits', () => {
    const content = 'q 0 0 5 5 re f Q';

    it('reads content of exactly maxOperations operations and maxContentBytes bytes, and refuses one past either', () => {
      expect(filter(content, 'keep', { maxOperations: 4, maxContentBytes: content.length })).toBe(content);
      expect(() => filter(content, 'keep', { maxOperations: 3 })).toThrow(ResourceLimitError);
      expect(() => filter(content, 'keep', { maxOperations: 3 })).toThrow(expect.objectContaining({ reason: 'max-operations' }));
      expect(() => filter(content, 'keep', { maxContentBytes: content.length - 1 })).toThrow(ResourceLimitError);
      expect(() => filter(content, 'keep', { maxContentBytes: content.length - 1 })).toThrow(expect.objectContaining({ reason: 'max-content-bytes' }));
    });

    it('counts the operations and bytes of every stream filtered against one budget', () => {
      // Filters the content twice against one budget with `limits`.
      const twice = (limits: Limits): ReadonlyArray<string> => {
        const run = filterIn(LAYERS);
        const budget = layerFilterBudget('filterLayers', limits);
        return [run(latin1Bytes(content), 'keep', budget), run(latin1Bytes(content), 'keep', budget)];
      };
      expect([twice({ maxOperations: 8 }), twice({ maxContentBytes: 2 * content.length })]).toStrictEqual([
        [content, content],
        [content, content],
      ]);
      expect(() => twice({ maxOperations: 7 })).toThrow(ResourceLimitError);
      expect(() => twice({ maxOperations: 7 })).toThrow(expect.objectContaining({ reason: 'max-operations' }));
      expect(() => twice({ maxContentBytes: 2 * content.length - 1 })).toThrow(ResourceLimitError);
      expect(() => twice({ maxContentBytes: 2 * content.length - 1 })).toThrow(expect.objectContaining({ reason: 'max-content-bytes' }));
    });

    it("asks the operation's stop check after 256 operations, and not after 255", () => {
      const run = filterIn(LAYERS);
      // How many times a stop check that always stops is asked while `count` operations are filtered, and what the filter returns or throws.
      const stopped = (count: number): { readonly asks: number; readonly result: unknown } => {
        let armed = false;
        let asks = 0;
        const shouldStop = (): boolean => {
          if (armed) {
            asks++;
          }
          return armed;
        };
        let result: unknown;
        try {
          result = run(latin1Bytes('n '.repeat(count)), 'keep', layerFilterBudget('filterLayers', {}), filtering =>
            withOperation([], { maxProcessedBytes: Number.MAX_SAFE_INTEGER, maxImageBytes: Number.MAX_SAFE_INTEGER, stops: [stopCheck(shouldStop)] }, () => {
              // The ask an operation makes when it starts is not the filter's.
              armed = true;
              return filtering();
            }),
          );
        } catch (error: unknown) {
          result = error;
        }
        return { asks, result };
      };
      const [under, at] = [stopped(255), stopped(256)];
      expect(under).toStrictEqual({ asks: 0, result: 'n '.repeat(255) });
      expect(at.asks).toBe(1);
      expect(at.result).toBeInstanceOf(ResourceLimitError);
      expect(at.result).toStrictEqual(expect.objectContaining({ reason: 'stopped' }));
    });

    it("asks the operation's stop check when a variant drawn again counts past a multiple of 256 operations", () => {
      // A form of 255 operations that draws nothing, drawn 1000 times: each Do and the 255 operations it counts again pass one multiple of 256, and every Do is removed.
      const run = filterIn({ ...FORMS, resources: '/XObject<</F 75 0 R>>', objects: [form(75, '', 'n '.repeat(255))] });
      let armed = false;
      let asks = 0;
      const shouldStop = (): boolean => {
        if (armed) {
          asks++;
        }
        return false;
      };
      const content = '/F Do '.repeat(1000);
      const result = run(latin1Bytes(content), 'keep', layerFilterBudget('filterLayers', {}), filtering =>
        withOperation([], { maxProcessedBytes: Number.MAX_SAFE_INTEGER, maxImageBytes: Number.MAX_SAFE_INTEGER, stops: [stopCheck(shouldStop)] }, () => {
          // The ask an operation makes when it starts is not the filter's.
          armed = true;
          return filtering();
        }),
      );
      expect([result, asks]).toStrictEqual(['', 1000]);
    });

    it('counts the bytes render-mode wrappers add against maxContentBytes, so that a long Tr operand cannot grow the output past it', () => {
      const spelling = `${'0'.repeat(1000)}2`;
      const hidden = `BT /F 8 Tf ${spelling} Tr /OC /A BDC (A) Tj EMC ET`;
      // 3 Tr and a space before the show, and the Tr operand as written with Tr after it, each with a space that may separate it from the byte before it.
      const needed = hidden.length + ' 3 Tr '.length + ' '.length + spelling.length + ' Tr'.length;
      expect(filter(hidden, 'keep', { maxContentBytes: needed })).toBe(`BT /F 8 Tf ${spelling} Tr 3 Tr (A) Tj ${spelling} Tr ET`);
      expect(() => filter(hidden, 'keep', { maxContentBytes: needed - 1 })).toThrow(ResourceLimitError);
      expect(() => filter(hidden, 'keep', { maxContentBytes: needed - 1 })).toThrow(expect.objectContaining({ reason: 'max-content-bytes' }));
    });

    it('refunds the bytes of wrappers inside a q…Q group it removes, which are never written', () => {
      const content = 'q BT /TT 8 Tf /OC /A BDC (A) Tj EMC ET Q';
      expect(filter(content, 'keep', { maxContentBytes: content.length })).toBe('');
      expect(() => filter(content, 'keep', { maxContentBytes: content.length - 1 })).toThrow(ResourceLimitError);
      expect(() => filter(content, 'keep', { maxContentBytes: content.length - 1 })).toThrow(expect.objectContaining({ reason: 'max-content-bytes' }));
    });

    it('counts the wrappers inside a q…Q group that stays once the group has decided to keep them', () => {
      const content = 'q BT /TT 8 Tf /OC /A BDC (A) Tj EMC ET 0 0 1 1 re f Q';
      // 3 Tr and 0 Tr, each with a space that may separate it from the byte before it, and the space after 3 Tr.
      const needed = content.length + ' 3 Tr '.length + ' 0 Tr'.length;
      expect(filter(content, 'keep', { maxContentBytes: needed })).toBe('q BT /TT 8 Tf 3 Tr (A) Tj 0 Tr ET 0 0 1 1 re f Q');
      expect(() => filter(content, 'keep', { maxContentBytes: needed - 1 })).toThrow(ResourceLimitError);
      expect(() => filter(content, 'keep', { maxContentBytes: needed - 1 })).toThrow(expect.objectContaining({ reason: 'max-content-bytes' }));
    });

    it('refuses a limit that is not a non-negative safe integer', () => {
      expect(() => layerFilterBudget('filterLayers', { maxOperations: -1 })).toThrow(InvalidArgumentError);
      expect(() => layerFilterBudget('filterLayers', { maxContentBytes: 0.5 })).toThrow(InvalidArgumentError);
    });

    it('reads graphics states and marked content nested 64 deep, and refuses 65', () => {
      expect(filter(`${'q '.repeat(64)}${'Q '.repeat(64)}`)).toBe('');
      expect(() => filter('q '.repeat(65))).toThrow(ResourceLimitError);
      expect(() => filter('q '.repeat(65))).toThrow(expect.objectContaining({ reason: 'graphics-state-depth' }));
      expect(filter(`${'/S BMC '.repeat(64)}${'EMC '.repeat(64)}`)).toBe(`${'/S BMC '.repeat(64)}${'EMC '.repeat(64)}`);
      expect(() => filter('/S BMC '.repeat(65))).toThrow(ResourceLimitError);
      expect(() => filter('/S BMC '.repeat(65))).toThrow(expect.objectContaining({ reason: 'marked-content-depth' }));
    });
  });

  describe('resources', () => {
    it('keeps of each category only the names the kept operations use, the default colour spaces, and every other key as it is', () => {
      const fixture = withResources(
        '/ProcSet[/PDF/ImageB]/Custom<</K 1>>/Properties<</A 10 0 R/B 11 0 R/U 12 0 R/Art<</MCID 0>>/Note<</MCID 1>>>>' +
          '/XObject<</Im 20 0 R/Spare 20 0 R/Fm 21 0 R>>/Font<</F 23 0 R/FH 23 0 R/FU 23 0 R>>/ExtGState<</GH<</CA 1>>/GR<</CA 1>>/GU<</CA 1>>>>' +
          '/ColorSpace<</CS0/DeviceGray/CS1/DeviceRGB/CSU/DeviceCMYK/DefaultGray[/CalGray<</WhitePoint[0.9505 1 1.089]>>]>>' +
          '/Pattern<</P0 300 0 R/PU 300 0 R>>/Shading<</Sh 22 0 R/ShH 22 0 R>>',
      );
      const content = [
        // A graphics state and a colour space set in hidden content stay; the hidden shading goes.
        '/OC /A BDC /GH gs /CS1 cs 0 0 5 5 re f /ShH sh EMC',
        // A dead group takes its graphics state and font with it.
        'q /OC /A BDC /GR gs /FH 8 Tf 1 1 3 3 re f EMC Q',
        // Pattern is a family, not a ColorSpace resource.
        '/OC /B BDC /F 8 Tf q 0 0 64 8 re W n /Sh sh Q /Pattern cs /P0 scn 0 10 4 4 re f EMC',
        // Marked content that is not optional content keeps its property lists; a hidden image and a renamed form keep no entry.
        '/Art /Art BDC q 8 0 0 8 20 20 cm /Im Do Q EMC /Tag /Note DP /OC /A BDC /Spare Do EMC /Fm Do',
      ].join('\n');
      const filtered = filterPage(content, 'keep', {}, fixture);
      expect([prunedPage(filtered), filtered.pruned.holders]).toStrictEqual([
        [
          ['ProcSet', 'array'],
          ['Custom', ['K']],
          ['Properties', ['Art', 'Note']],
          ['XObject', ['Im']],
          ['Font', ['F']],
          ['ExtGState', ['GH']],
          ['ColorSpace', ['CS1', 'DefaultGray']],
          ['Pattern', ['P0']],
          ['Shading', ['Sh']],
        ],
        [],
      ]);
      expect(renderPlaced(filtered)).toStrictEqual(render(content, 'default', fixture));
    });

    it("keeps the ColorSpace resource a visible inline image names under the last of its keys, in either spelling, and not a hidden one's or a family's", () => {
      const fixture = withResources('/Properties<</A 10 0 R>>/ColorSpace<</CS0/DeviceGray/CS2/DeviceGray/CSU/DeviceCMYK/G/DeviceCMYK>>');
      const content = [
        'q 4 0 0 4 40 40 cm BI /CS /CS0 /W 1 /H 1 /BPC 8 /F /AHx ID 80> EI Q',
        'q 4 0 0 4 50 40 cm BI /ColorSpace /CS2 /W 1 /H 1 /BPC 8 /F /AHx ID 40> EI Q',
        'q 4 0 0 4 30 40 cm BI /CS /G /W 1 /H 1 /BPC 8 /F /AHx ID c0> EI Q',
        'q 4 0 0 4 20 40 cm BI /ColorSpace /CSU /CS /CS0 /W 1 /H 1 /BPC 8 /F /AHx ID a0> EI Q',
        '/OC /A BDC q BI /CS /CSU /W 1 /H 1 /BPC 8 /F /AHx ID 00000000> EI Q EMC',
      ].join('\n');
      const filtered = filterPage(content, 'keep', {}, fixture);
      expect(prunedPage(filtered)).toStrictEqual([['ColorSpace', ['CS0', 'CS2']]]);
      expect(renderPlaced(filtered)).toStrictEqual(render(content, 'default', fixture));
    });

    // Twelve bytes of four RGB samples, which one component a sample ends at the first EI, leaving a hexadecimal string that cannot be read.
    it('reads inline images by the components of the space each stream’s resources name, filtered or copied unfiltered', () => {
      const image = 'q 8 0 0 8 4 4 cm BI /W 4 /H 1 /BPC 8 /CS /Z ID abcd EI<ggg>\nEI Q';
      const hidden = '/OC /A BDC 0 0 64 64 re f EMC';
      const own = '/Resources<</ColorSpace<</Z/DeviceRGB>>/Properties<</A 10 0 R>>>>';
      const fixture = withResources('/ColorSpace<</Z/DeviceRGB>>/Properties<</A 10 0 R>>/XObject<</Own 310 0 R/Page 311 0 R>>/Pattern<</P 312 0 R>>', [
        form(310, own, `${image} ${hidden}`),
        form(311, '', `1 0 0 1 16 0 cm ${image} ${hidden}`),
        {
          number: 312,
          body: streamBody(`/PatternType 1/PaintType 1/TilingType 1/BBox[0 0 16 16]/XStep 16/YStep 16/Resources<</ColorSpace<</Z/DeviceRGB>>>>`, image),
        },
      ]);
      const content = `/Own Do /Page Do ${hidden} /Pattern cs /P scn 32 32 32 32 re f 1 0 0 1 48 0 cm ${image}`;
      const filtered = filterPage(content, 'keep', {}, fixture);
      expect([latin1Text(filtered.content.bytes), variantsOf(filtered)]).toStrictEqual([
        content.replace(`${hidden} `, '').replace('/Own', '/PWLAYER0').replace('/Page', '/PWLAYER1'),
        [
          [310, 'unlayered', undefined, undefined, `${image} `],
          [311, 'unlayered', undefined, undefined, `1 0 0 1 16 0 cm ${image} `],
        ],
      ]);
      expect(renderPlaced(filtered)).toStrictEqual(render(content, 'default', fixture));
    });

    it("keeps in the page's resources the names a form without Resources uses", () => {
      const fixture = withResources(
        '/Properties<</A 10 0 R/B 11 0 R>>/XObject<</NoRes 301 0 R/Spare 20 0 R/Im 20 0 R>>/ExtGState<</GX<</CA 1>>/GP<</CA 1>>/GU<</CA 1>>>>',
        [form(301, '', '/GX gs /OC /B BDC 0 0 1 rg 0 0 8 8 re f EMC /OC /A BDC /Spare Do EMC q 8 0 0 8 10 10 cm /Im Do Q')],
      );
      const filtered = filterPage('/GP gs /NoRes Do', 'keep', {}, fixture);
      expect([prunedPage(filtered), variantResources(filtered, 301) === filtered.resources]).toStrictEqual([
        [
          ['XObject', ['Im']],
          ['ExtGState', ['GX', 'GP']],
        ],
        true,
      ]);
      expect(renderPlaced(filtered)).toStrictEqual(render('/GP gs /NoRes Do', 'default', fixture));
    });

    it("keeps no name in the page's resources for a form without Resources whose variant keeps nothing, since it is not drawn", () => {
      const fixture = withResources('/Properties<</A 10 0 R>>/XObject<</D 305 0 R>>/ExtGState<</GD<</CA 1>>>>', [
        form(305, '', '/GD gs /OC /A BDC 0 0 1 1 re f EMC'),
      ]);
      const filtered = filterPage('/D Do', 'keep', {}, fixture);
      expect([latin1Text(filtered.content.bytes), variantsOf(filtered), prunedPage(filtered)]).toStrictEqual([
        '',
        [[305, 'unlayered', undefined, undefined, undefined]],
        [],
      ]);
    });

    it('keeps whole every category of the Resources of a form whose kept operations name a resource absent from them, and prunes those of a form naming only families or hiding the absent name', () => {
      const fixture = withResources('/XObject<</Loose 302 0 R/Tight 303 0 R>>/ExtGState<</GU<</CA 1>>>>', [
        form(302, '/Resources<</ExtGState<</G1<</CA 1>>/G2<</CA 1>>>>>>', '/G1 gs /Missing gs 0 0 4 4 re f'),
        form(
          303,
          '/Resources<</ExtGState<</G1<</CA 1>>/G2<</CA 1>>>>/Properties<</A 10 0 R>>/XObject<</Im 20 0 R>>>>',
          '/G1 gs /Pattern cs /DeviceRGB CS q 4 0 0 4 0 0 cm BI /CS /G /W 1 /H 1 /BPC 8 /F /AHx ID 80> EI Q /OC /A BDC /Gone Do EMC 0 0 1 rg 8 8 4 4 re f',
        ),
      ]);
      // The page names a graphics state absent from its resources, which leaves them pruned.
      const content = '/Nope gs /Loose Do /Tight Do';
      const filtered = filterPage(content, 'keep', {}, fixture);
      const [loose, tight] = [variantResources(filtered, 302), variantResources(filtered, 303)];
      if (loose === undefined || tight === undefined) {
        throw new Error('a form has no variant');
      }
      expect([filtered.pruned.dictionaries.get(loose) === loose, shape(filtered.pruned.dictionaries.get(tight)), prunedPage(filtered)]).toStrictEqual([
        true,
        [['ExtGState', ['G1']]],
        [],
      ]);
      expect(renderPlaced(filtered)).toStrictEqual(render(content, 'default', fixture));
    });

    it('drops from the Resources of a form whose kept operations name a resource absent from them the property lists no kept operation names, and keeps every other category whole', () => {
      const fixture = withResources('/XObject<</Loose 304 0 R>>', [
        form(
          304,
          '/Resources<</Properties<</A 10 0 R/Tag<</MCID 1>>>>/ExtGState<</G1<</CA 1>>/G2<</CA 1>>>>>>',
          '/OC /A BDC 0 0 1 1 re f EMC /Span /Tag BDC /Missing gs 0 0 1 rg 0 0 4 4 re f EMC',
        ),
      ]);
      const content = '/Loose Do';
      const filtered = filterPage(content, 'keep', {}, fixture);
      const loose = variantResources(filtered, 304);
      expect([variantsOf(filtered), shape(loose === undefined ? undefined : filtered.pruned.dictionaries.get(loose))]).toStrictEqual([
        [[304, 'unlayered', undefined, undefined, '/Span /Tag BDC /Missing gs 0 0 1 rg 0 0 4 4 re f EMC']],
        [
          ['Properties', ['Tag']],
          ['ExtGState', ['G1', 'G2']],
        ],
      ]);
      expect(renderPlaced(filtered)).toStrictEqual(render(content, 'default', fixture));
    });

    describe('streams copied unfiltered', () => {
      const TYPE3_LAYERED =
        '<</Type/Font/Subtype/Type3/FontBBox[0 0 1000 1000]/FontMatrix[0.001 0 0 0.001 0 0]/CharProcs<</A 313 0 R>>/Encoding<</Type/Encoding/Differences[65/A]>>/FirstChar 65/LastChar 65/Widths[1000]/Resources<</Properties<</A 10 0 R>>>>>>';
      const LAYERED_MASK = form(310, '/Group<</S/Transparency/CS/DeviceGray>>/Resources<</Properties<</A 10 0 R>>>>', '/OC /A BDC 1 g 0 0 1 1 re f EMC');
      const USES: ReadonlyArray<readonly [string, string, string, Fixture['objects']]> = [
        ['a soft-mask group', `/ExtGState<</SM${softMask(310)}>>`, '/SM gs 0 0 1 1 re f', [LAYERED_MASK]],
        [
          'a tiling pattern',
          '/Pattern<</T 311 0 R>>',
          '/Pattern cs /T scn 0 0 8 8 re f',
          [
            {
              number: 311,
              body: streamBody(
                '/PatternType 1/PaintType 1/TilingType 1/BBox[0 0 4 4]/XStep 4/YStep 4/Resources<</Properties<</B 11 0 R>>>>',
                '/OC /B BDC 0 0 2 2 re f EMC',
              ),
            },
          ],
        ],
        [
          'a Type 3 glyph procedure of a font Tf selects',
          '/Font<</T3 312 0 R>>',
          'BT /T3 8 Tf (A) Tj ET',
          [
            { number: 312, body: TYPE3_LAYERED },
            { number: 313, body: streamBody('', '1000 0 d0 /OC /A BDC 0 0 600 800 re f EMC') },
          ],
        ],
        [
          "a Type 3 glyph procedure of a graphics state's font",
          '/ExtGState<</S3<</Font[312 0 R 8]>>>>',
          '/S3 gs BT (A) Tj ET',
          [
            { number: 312, body: TYPE3_LAYERED },
            { number: 313, body: streamBody('', '1000 0 d0 /OC /A BDC 0 0 600 800 re f EMC') },
          ],
        ],
        [
          'the soft mask of a shading pattern',
          `/Pattern<</SP<</PatternType 2/Shading 22 0 R/ExtGState${softMask(310)}>>>>`,
          '/Pattern cs /SP scn 0 0 4 4 re f',
          [LAYERED_MASK],
        ],
        [
          "a soft-mask group without Resources, naming the page's",
          `/Properties<</B 11 0 R>>/ExtGState<</SM${softMask(317)}>>`,
          '/SM gs 0 0 1 1 re f',
          [form(317, '', '/OC /B BDC 1 g 0 0 1 1 re f EMC')],
        ],
        [
          'a form a soft-mask group draws',
          `/ExtGState<</SM${softMask(318)}>>`,
          '/SM gs 0 0 1 1 re f',
          [form(318, '/Resources<</XObject<</Y 310 0 R>>>>', '/Y Do'), LAYERED_MASK],
        ],
      ];

      it.each(USES)('refuses %s that names an optional content property list in BDC', (_, resources, content, objects) => {
        const fixture = withResources(resources, objects);
        expect(() => filterPage(content, 'keep', {}, fixture)).toThrow(UnsupportedFeatureError);
        expect(() => filterPage(content, 'keep', {}, fixture)).toThrow(expect.objectContaining({ reason: 'optional-content' }));
      });

      it('refuses a soft-mask group that draws a form or an image with an OC entry, whatever its state', () => {
        for (const entry of ['10 0 R', '11 0 R']) {
          for (const drawn of [
            form(316, `/OC ${entry}`, '1 g 0 0 1 1 re f'),
            {
              number: 316,
              body: streamBody(
                `/Type/XObject/Subtype/Image/Width 1/Height 1/ColorSpace/DeviceGray/BitsPerComponent 8/OC ${entry}/Filter/ASCIIHexDecode`,
                'ff>',
              ),
            },
          ]) {
            const fixture = withResources(`/ExtGState<</SM${softMask(315)}>>`, [form(315, '/Resources<</XObject<</X 316 0 R>>>>', '/X Do'), drawn]);
            expect(() => filterPage('/SM gs 0 0 1 1 re f', 'keep', {}, fixture)).toThrow(UnsupportedFeatureError);
            expect(() => filterPage('/SM gs 0 0 1 1 re f', 'keep', {}, fixture)).toThrow(expect.objectContaining({ reason: 'optional-content' }));
          }
        }
      });

      it('accepts a soft-mask group that only removed content uses, or whose optional content marking is written in place', () => {
        const fixture = withResources(`/Properties<</A 10 0 R>>/ExtGState<</SM${softMask(310)}/SI${softMask(319)}>>`, [
          LAYERED_MASK,
          form(319, '/Resources<<>>', '/OC <</Type/OCMD/OCGs[10 0 R]>> BDC 1 g 0 0 64 64 re f EMC'),
        ]);
        const content = 'q /OC /A BDC /SM gs 0 0 1 1 re f EMC Q /SI gs 0 0 1 rg 0 0 8 8 re f';
        const filtered = filterPage(content, 'keep', {}, fixture);
        expect([prunedPage(filtered), filtered.pruned.holders]).toStrictEqual([[['ExtGState', ['SI']]], []]);
        expect(renderPlaced(filtered)).toStrictEqual(render(content, 'default', fixture));
      });

      it('drops from the Resources of a soft-mask group the property lists its content does not name, and keeps every other entry', () => {
        const fixture = withResources(`/ExtGState<</SM${softMask(320)}>>`, [
          form(
            320,
            '/Group<</S/Transparency/CS/DeviceGray>>/Resources<</Properties<</A 10 0 R/Tag<</MCID 1>>>>/ExtGState<</Unused<</CA 1>>>>>>',
            '/Span /Tag BDC 1 g 0 0 32 64 re f EMC',
          ),
        ]);
        const content = '/SM gs 0 0 1 rg 0 0 64 64 re f';
        const filtered = filterPage(content, 'keep', {}, fixture);
        const [holder] = filtered.pruned.holders;
        expect([
          filtered.pruned.holders.map(({ reference }) => reference),
          shape(holder === undefined ? undefined : filtered.pruned.dictionaries.get(holder.resources)),
        ]).toStrictEqual([
          [{ kind: 'reference', objectNumber: 320, generation: 0 }],
          [
            ['Properties', ['Tag']],
            ['ExtGState', ['Unused']],
          ],
        ]);
        expect(renderPlaced(filtered)).toStrictEqual(render(content, 'default', fixture));
      });

      it("keeps in the page's resources the names a soft-mask group without Resources uses, and reads one that draws itself once", () => {
        const fixture = withResources(`/XObject<</Loop 321 0 R/Spare 20 0 R>>/ExtGState<</SM${softMask(321)}/GZ<</CA 1>>/GU<</CA 1>>>>`, [
          form(321, '/Group<</S/Transparency/CS/DeviceGray>>', '/GZ gs 1 g 0 0 32 64 re f /Loop Do'),
        ]);
        const content = '/SM gs 0 0 1 rg 0 0 64 64 re f';
        const filtered = filterPage(content, 'keep', {}, fixture);
        expect([prunedPage(filtered), filtered.pruned.holders]).toStrictEqual([
          [
            ['XObject', ['Loop']],
            ['ExtGState', ['SM', 'GZ']],
          ],
          [],
        ]);
        expect(renderPlaced(filtered)).toStrictEqual(render(content, 'default', fixture));
      });

      it('keeps whole every category but Properties of Resources a soft-mask group shares with a filtered form, and the property lists either names, however often the source reads them', () => {
        const fixture = withResources(`/XObject<</F 330 0 R>>/ExtGState<</SM${softMask(331)}>>`, [
          form(330, '/Resources 332 0 R', '/OC /A BDC 0 0 4 4 re f EMC /Span /Tag BDC 0 0 1 rg 8 8 4 4 re f EMC'),
          form(331, '/Group<</S/Transparency/CS/DeviceGray>>/Resources 332 0 R', '/Span /Note BDC 1 g 0 0 64 64 re f EMC'),
          { number: 332, body: '<</Properties<</A 10 0 R/Tag<</MCID 1>>/Note<</MCID 2>>>>/ExtGState<</Unused<</CA 1>>>>>>' },
        ]);
        const content = '/SM gs /F Do';
        for (const parsedObjectCacheBytes of [0, 8 * 1024 * 1024]) {
          const filtered = filterPage(content, 'keep', {}, fixture, { parsedObjectCacheBytes });
          const shared = variantResources(filtered, 330);
          expect([
            shape(shared === undefined ? undefined : filtered.pruned.dictionaries.get(shared)),
            filtered.pruned.holders.map(({ reference, resources }) => [reference.objectNumber, resources === shared]),
          ]).toStrictEqual([
            [
              ['Properties', ['Tag', 'Note']],
              ['ExtGState', ['Unused']],
            ],
            [[331, true]],
          ]);
          expect(renderPlaced(filtered)).toStrictEqual(render(content, 'default', fixture));
        }
      });

      it('drops the property lists no stream names from the Resources two soft-mask groups share when either names a resource absent from them, and keeps every other category whole, whichever is read first', () => {
        const fixture = withResources(`/ExtGState<</S1${softMask(333)}/S2${softMask(334)}>>`, [
          form(333, '/Group<</S/Transparency/CS/DeviceGray>>/Resources 335 0 R', '/Missing gs 1 g 0 0 64 64 re f'),
          form(334, '/Group<</S/Transparency/CS/DeviceGray>>/Resources 335 0 R', '/Span /Tag BDC 1 g 0 0 32 64 re f EMC'),
          { number: 335, body: '<</Properties<</A 10 0 R/Tag<</MCID 1>>>>/ExtGState<</Unused<</CA 1>>>>>>' },
        ]);
        for (const content of ['/S1 gs /S2 gs 0 0 1 rg 0 0 8 8 re f', '/S2 gs /S1 gs 0 0 1 rg 0 0 8 8 re f']) {
          const filtered = filterPage(content, 'keep', {}, fixture);
          const kept = [...filtered.pruned.dictionaries].filter(([resources]) => resources !== filtered.resources);
          expect([
            kept.map(([resources, copy]) => [shape(resources), shape(copy)]),
            filtered.pruned.holders
              .toSorted((left, right) => left.reference.objectNumber - right.reference.objectNumber)
              .map(({ reference, resources }) => [reference.objectNumber, resources === kept[0]?.[0]]),
          ]).toStrictEqual([
            [
              [
                [
                  ['Properties', ['A', 'Tag']],
                  ['ExtGState', ['Unused']],
                ],
                [
                  ['Properties', ['Tag']],
                  ['ExtGState', ['Unused']],
                ],
              ],
            ],
            [
              [333, true],
              [334, true],
            ],
          ]);
          expect(renderPlaced(filtered)).toStrictEqual(render(content, 'default', fixture));
        }
      });

      it("asks the operation's stop check after 256 operations, the page's and those of a stream copied unfiltered together, and not after 255", () => {
        const [under, at] = [stoppedUnfiltered(254), stoppedUnfiltered(255)];
        expect(under).toStrictEqual({ asks: 0, result: [['ExtGState', ['SM']]] });
        expect(at.asks).toBe(1);
        expect(at.result).toBeInstanceOf(ResourceLimitError);
        expect(at.result).toStrictEqual(expect.objectContaining({ reason: 'stopped' }));
      });

      const DIRECT = type3Font(342, '<</Properties<</A 10 0 R/Tag<</MCID 1>>>>/ExtGState<</Unused<</CA 1>>>>>>');
      const TAGGED_GLYPH = { number: 342, body: streamBody('', '1000 0 d0 /Span /Tag BDC 0 0 600 800 re f EMC') };
      const DIRECT_USES: ReadonlyArray<readonly [string, string, string, Fixture['objects'], ReadonlyArray<string | number>]> = [
        ['a direct Font category, selected by Tf', `/Font<</T3 ${DIRECT}>>`, 'BT /T3 8 Tf 0 0 1 rg 10 10 Td (A) Tj ET', [], ['Font', 'T3']],
        [
          'a Font category of its own, selected by Tf',
          '/Font 343 0 R',
          'BT /T3 8 Tf 0 0 1 rg 10 10 Td (A) Tj ET',
          [{ number: 343, body: `<</T3 ${DIRECT}>>` }],
          ['Font', 'T3'],
        ],
        [
          "a direct graphics state's Font array",
          `/ExtGState<</S3<</Font[${DIRECT} 8]>>>>`,
          '/S3 gs BT 0 0 1 rg 10 10 Td (A) Tj ET',
          [],
          ['ExtGState', 'S3', 'Font', 0],
        ],
        [
          'the Font array of a graphics state of its own',
          '/ExtGState<</S3 344 0 R>>',
          '/S3 gs BT 0 0 1 rg 10 10 Td (A) Tj ET',
          [{ number: 344, body: `<</Font[${DIRECT} 8]>>` }],
          ['ExtGState', 'S3', 'Font', 0],
        ],
        [
          "a shading pattern's graphics state",
          `/Pattern<</SP<</PatternType 2/Shading 22 0 R/ExtGState<</Font[${DIRECT} 8]>>>>>>`,
          '/Pattern cs /SP scn 0 0 4 4 re f',
          [],
          ['Pattern', 'SP', 'ExtGState', 'Font', 0],
        ],
      ];

      it.each(DIRECT_USES)(
        'writes a Type 3 font written directly in %s with its Resources dropping the property lists its procedures do not name',
        (_, resources, content, objects, path) => {
          const fixture = withResources(resources, [TAGGED_GLYPH, ...objects]);
          const filtered = filterPage(content, 'keep', {}, fixture);
          const applied = applyPlan(filtered);
          expect([shape(writtenAt(applied, [...path, 'Resources'])), filtered.pruned.holders]).toStrictEqual([
            [
              ['Properties', ['Tag']],
              ['ExtGState', ['Unused']],
            ],
            [],
          ]);
          expect(renderPage(applied, 0, { optionalContent: 'ignore', size: { kind: 'fit', width: 64, height: 64 } }).rgba).toStrictEqual(
            render(content, 'default', fixture),
          );
        },
      );

      it('writes a Type 3 font written directly in the Resources of one written directly with the Resources of both copied', () => {
        const outer = type3Font(350, `<</Font<</Inner ${DIRECT}>>>>`);
        const fixture = withResources(`/Font<</Outer ${outer}>>`, [
          TAGGED_GLYPH,
          { number: 350, body: streamBody('', '1000 0 d0 BT /Inner 1000 Tf (A) Tj ET') },
        ]);
        const content = 'BT /Outer 8 Tf 0 0 1 rg 10 10 Td (A) Tj ET';
        const filtered = filterPage(content, 'keep', {}, fixture);
        const applied = applyPlan(filtered);
        expect([shape(writtenAt(applied, ['Font', 'Outer', 'Resources', 'Font', 'Inner', 'Resources'])), filtered.pruned.holders]).toStrictEqual([
          [
            ['Properties', ['Tag']],
            ['ExtGState', ['Unused']],
          ],
          [],
        ]);
        expect(renderPage(applied, 0, { optionalContent: 'ignore', size: { kind: 'fit', width: 64, height: 64 } }).rgba).toStrictEqual(
          render(content, 'default', fixture),
        );
      });

      it('places a chain of Type 3 fonts written directly whose copy nests exactly maxNesting deep, and its output loads under that maxNesting', () => {
        expect(placedChain(fontChain(9), 31)).toStrictEqual([...Array.from({ length: 9 }, () => ['Font']), ['ColorSpace']]);
      });

      it('throws ResourceLimitError max-nesting for a chain of Type 3 fonts written directly whose copy would nest one level past maxNesting', () => {
        expect(placeChain(fontChain(9), { maxNesting: 30 })).toThrow(ResourceLimitError);
        expect(placeChain(fontChain(9), { maxNesting: 30 })).toThrow(expect.objectContaining({ reason: 'max-nesting' }));
      });

      // S holds the Resources of the last link at the page, where their copy is written 5 levels deep and its colour space array 7; the chain writes them again 29 deep, and the array 31.
      it.each(['BT /S 8 Tf (A) Tj /F0 8 Tf (A) Tj ET', 'BT /F0 8 Tf (A) Tj /S 8 Tf (A) Tj ET'])(
        'checks the copy of Resources reached again deeper than where it was first copied, showing %s',
        content => {
          const bytes = fontChain(9, `/S ${type3Font(999, '1008 0 R')}`, content);
          expect(placedChain(bytes, 31)).toStrictEqual([...Array.from({ length: 9 }, () => ['Font']), ['ColorSpace']]);
          expect(placeChain(bytes, { maxNesting: 30 })).toThrow(ResourceLimitError);
          expect(placeChain(bytes, { maxNesting: 30 })).toThrow(expect.objectContaining({ reason: 'max-nesting' }));
        },
      );

      // The copy reaches maxNesting before it reaches the loop, which would refuse with optional-content.
      it('throws ResourceLimitError max-nesting before copying further a chain of Type 3 fonts written directly that loops back past maxNesting', () => {
        expect(placeChain(loopChain(9), { maxNesting: 30 })).toThrow(ResourceLimitError);
        expect(placeChain(loopChain(9), { maxNesting: 30 })).toThrow(expect.objectContaining({ reason: 'max-nesting' }));
      });

      // Discovered from the page down, the chain lists its outermost holder first, so the copy of each holder is known to differ only once the one below it is.
      it('writes the pruned Resources into every font of a chain of Type 3 fonts written directly of which only the deepest Resources are pruned', () => {
        expect(placedChain(fontChain(6, '', CHAIN_TEXT, 'deepest'), 100)).toStrictEqual([...Array.from({ length: 6 }, () => ['Font']), ['ColorSpace']]);
      });

      // The page holds F0, which leads down the chain to the pruned Resources, and S, whose Resources are those pruned Resources.
      it.each(['BT /S 8 Tf (A) Tj /F0 8 Tf (A) Tj ET', 'BT /F0 8 Tf (A) Tj /S 8 Tf (A) Tj ET'])(
        'writes the pruned Resources into a holder reached through two fonts written directly in it, showing %s',
        content => {
          const bytes = fontChain(6, `/S ${type3Font(999, '1005 0 R')}`, content, 'deepest');
          expect([placedChain(bytes, 100), placedChain(bytes, 100, 'S')]).toStrictEqual([
            [...Array.from({ length: 6 }, () => ['Font']), ['ColorSpace']],
            [['Font'], ['ColorSpace']],
          ]);
        },
      );

      // The pattern, drawn first, holds T, whose Resources are the pruned ones, as does object 1000 through F0; object 1000 differs only because it holds them, so a map keeping one holder for them would leave its copy unpruned.
      it('writes the pruned Resources into each holder of them when one holder is a font Resources and another a pattern Resources', () => {
        const fixture = withResources(`/Font<</F0 ${chainFont(0)}>>/Pattern<</P 2020 0 R>>`, [
          { number: 999, body: streamBody('', '1000 0 d0 BT /F0 1 Tf ET') },
          { number: 1000, body: `<</Font<</F0 ${chainFont(5)}>>>>` },
          { number: 1005, body: '<</ColorSpace<</CS[/Indexed/DeviceRGB 0<000000>]>>/Properties<</X<<>>>>>>' },
          {
            number: 2020,
            body: streamBody(
              `/PatternType 1/PaintType 1/TilingType 1/BBox[0 0 4 4]/XStep 4/YStep 4/Resources<</Font<</T ${chainFont(5)}>>>>`,
              'BT /T 1 Tf (A) Tj ET',
            ),
          },
        ]);
        const bytes = textPdfBytes({
          pages: [{ content: `/Pattern cs /P scn 0 0 8 8 re f ${CHAIN_TEXT}`, resources: fixture.resources, mediaBox: '0 0 64 64' }],
          objects: fixture.objects,
          catalog: fixture.catalog,
        });
        expect(placedChain(bytes, 100)).toStrictEqual([['Font', 'Pattern'], ['Font'], ['ColorSpace']]);
      });

      // A walk that read every font written directly again until nothing more changed would read the 84 entries of the chain once for each of its 84 links.
      it('charges each font written directly once and each holder once while it finds the copies that differ, under a budget of exactly the placement', () => {
        expect(() => {
          placeDeepChain(FONT_CHAIN_CHARGE);
        }).not.toThrow();
        expect(() => {
          placeDeepChain(FONT_CHAIN_CHARGE - 1);
        }).toThrow(ResourceLimitError);
        expect(() => {
          placeDeepChain(FONT_CHAIN_CHARGE - 1);
        }).toThrow(expect.objectContaining({ reason: 'max-processed-bytes' }));
      });

      it('throws ResourceLimitError max-nesting, not RangeError, for a chain of 10,000 Type 3 fonts written directly at default options', () => {
        const place = placeChain(fontChain(10_000));
        expect(place).toThrow(ResourceLimitError);
        expect(place).toThrow(expect.objectContaining({ reason: 'max-nesting' }));
      });

      it('refuses a glyph procedure that names an optional content property list of one of two fonts sharing it, whichever font is read first', () => {
        const fixture = withResources('/Font<</Plain 347 0 R/Layered 348 0 R>>', [
          { number: 347, body: type3Font(349, '<<>>') },
          { number: 348, body: type3Font(349, '<</Properties<</A 10 0 R>>>>') },
          { number: 349, body: streamBody('', '1000 0 d0 /OC /A BDC 0 0 600 800 re f EMC') },
        ]);
        for (const content of ['BT /Plain 8 Tf (A) Tj /Layered 8 Tf (A) Tj ET', 'BT /Layered 8 Tf (A) Tj /Plain 8 Tf (A) Tj ET']) {
          expect(() => filterPage(content, 'keep', {}, fixture)).toThrow(UnsupportedFeatureError);
          expect(() => filterPage(content, 'keep', {}, fixture)).toThrow(expect.objectContaining({ reason: 'optional-content' }));
        }
      });

      it('writes the pruned Resources into each of two fonts held by reference that share a glyph procedure and their Resources, whichever font is read first', () => {
        const fixture = withResources('/Font<</P1 347 0 R/P2 348 0 R>>', [
          { number: 347, body: type3Font(349, '362 0 R') },
          { number: 348, body: type3Font(349, '362 0 R') },
          { number: 362, body: '<</Properties<</A 10 0 R/Tag<</MCID 1>>>>>>' },
          { number: 349, body: streamBody('', '1000 0 d0 /Span /Tag BDC 0 0 600 800 re f EMC') },
        ]);
        for (const content of ['BT /P1 8 Tf 0 0 1 rg 10 10 Td (A) Tj /P2 8 Tf (A) Tj ET', 'BT /P2 8 Tf 0 0 1 rg 10 10 Td (A) Tj /P1 8 Tf (A) Tj ET']) {
          const filtered = filterPage(content, 'keep', {}, fixture);
          const applied = applyPlan(filtered);
          expect([
            filtered.pruned.holders.map(({ reference }) => reference.objectNumber).toSorted((left, right) => left - right),
            shape(writtenAt(applied, ['Font', 'P1', 'Resources'])),
            shape(writtenAt(applied, ['Font', 'P2', 'Resources'])),
          ]).toStrictEqual([[347, 348], [['Properties', ['Tag']]], [['Properties', ['Tag']]]]);
          expect(renderPage(applied, 0, { optionalContent: 'ignore', size: { kind: 'fit', width: 64, height: 64 } }).rgba).toStrictEqual(
            render(content, 'default', fixture),
          );
        }
      });

      it('reads a glyph procedure of a font written directly in a Font category of its own that its Resources name once, however often the source reads the category, and refuses the font when its Resources change', () => {
        const content = 'BT /T3 8 Tf 0 0 1 rg 10 10 Td (A) Tj ET';
        // The page's 7 operations and the procedure's 6, read once.
        for (const parsedObjectCacheBytes of [0, 8 * 1024 * 1024]) {
          const filtered = filterPage(content, 'keep', { maxOperations: 7 + 6 }, selfShowingFont(''), { parsedObjectCacheBytes });
          expect([prunedPage(filtered), filtered.pruned.holders]).toStrictEqual([[['Font', 'reference']], []]);
          const changed = (): FilteredPage =>
            filterPage(content, 'keep', { maxOperations: 7 + 6 }, selfShowingFont('/Properties<</A 10 0 R>>'), { parsedObjectCacheBytes });
          expect(changed).toThrow(UnsupportedFeatureError);
          expect(changed).toThrow(expect.objectContaining({ reason: 'optional-content' }));
        }
      });

      it('refuses a Type 3 font written directly whose Resources are the dictionary it is written in when they change, and accepts it when they do not', () => {
        expect(() => filterPage('/F Do', 'keep', {}, cyclicFont('/Properties<</A 10 0 R>>'))).toThrow(UnsupportedFeatureError);
        expect(() => filterPage('/F Do', 'keep', {}, cyclicFont('/Properties<</A 10 0 R>>'))).toThrow(expect.objectContaining({ reason: 'optional-content' }));
        const filtered = filterPage('/F Do', 'keep', {}, cyclicFont(''));
        const own = variantResources(filtered, 345);
        expect([own === undefined ? undefined : filtered.pruned.dictionaries.get(own) === own, filtered.pruned.holders]).toStrictEqual([true, []]);
        expect(renderPlaced(filtered)).toStrictEqual(render('/F Do', 'default', cyclicFont('')));
      });

      it('counts the operations and content bytes of a stream copied unfiltered against the budget', () => {
        const fixture = withResources(`/ExtGState<</SM${softMask(322)}>>`, [form(322, '/Resources<<>>', '0 0 1 1 re f')]);
        // The page's 3 operations and 19 bytes, and the group's 2 and 12.
        const [operations, bytes] = [3 + 2, 19 + 12];
        const pruned = (limits: Limits) => prunedPage(filterPage('/SM gs 0 0 1 1 re f', 'keep', limits, fixture));
        expect(pruned({ maxOperations: operations, maxContentBytes: bytes })).toStrictEqual([['ExtGState', ['SM']]]);
        expect(() => pruned({ maxOperations: operations - 1 })).toThrow(ResourceLimitError);
        expect(() => pruned({ maxOperations: operations - 1 })).toThrow(expect.objectContaining({ reason: 'max-operations' }));
        expect(() => pruned({ maxContentBytes: bytes - 1 })).toThrow(ResourceLimitError);
        expect(() => pruned({ maxContentBytes: bytes - 1 })).toThrow(expect.objectContaining({ reason: 'max-content-bytes' }));
      });
    });
  });

  describe('properties', () => {
    // Up to four groups, G0 to G3, with Z, an off group the reference for 'drop' puts unlayered paints in.
    const GROUPS = [30, 31, 32, 33];
    const Z = 34;
    const SIZE = 32;
    // Colours of generated paints; the forced hidden paint is magenta and the forced kept paint cyan, which no other paint uses.
    const COLOURS = ['1 0 0', '0 0 1', '1 1 0', '0.2 0.4 0.6', '0 0.5 0', '0.9 0.6 0.3'];
    const PAINTS = ['f', 'f*', 'F', 'S', 's', 'B', 'B*', 'b', 'b*'];
    const SEPARATORS = [' ', '\n', '\r\n', ' % note\n'];

    type Scope = number | 'none';
    type Rect = readonly [number, number, number, number];

    // A run of content in one scope; a paint is an operator whose visibility counts, which the 'drop' reference hides when its scope is unlayered.
    interface Piece {
      readonly scope: Scope;
      readonly parts: ReadonlyArray<string | { readonly paint: string }>;
    }

    interface Case {
      readonly states: ReadonlyArray<boolean>;
      readonly pieces: ReadonlyArray<Piece>;
      // The content of the form the page draws in the kept group, in the off group and outside any optional content.
      readonly form: ReadonlyArray<Piece>;
      readonly separator: string;
      readonly glued: boolean;
    }

    const rect: fc.Arbitrary<Rect> = fc.tuple(
      fc.integer({ min: 0, max: 28 }),
      fc.integer({ min: 0, max: 28 }),
      fc.integer({ min: 1, max: 18 }),
      fc.integer({ min: 1, max: 18 }),
    );
    const colour = fc.constantFrom(...COLOURS);

    const fill = (scopes: fc.Arbitrary<Scope>): fc.Arbitrary<ReadonlyArray<Piece>> =>
      fc
        .record({
          scope: scopes,
          paintScope: fc.option(scopes, { nil: undefined }),
          shape: rect,
          rgb: colour,
          paint: fc.constantFrom(...PAINTS),
          inside: fc.constantFrom('none', 'cm', 'span'),
          wrapped: fc.boolean(),
        })
        .map(({ scope, paintScope, shape: [x, y, w, h], rgb, paint, inside, wrapped }) => {
          // An asymmetric triangle, with cm or a marked-content sequence inside the path object in some runs.
          const between = inside === 'cm' ? ['1 0 0 1 1 0 cm'] : inside === 'span' ? ['/Span BMC'] : [];
          const close = inside === 'span' ? ['EMC'] : [];
          const construction = [
            `${rgb} rg ${rgb} RG`,
            `${String(x)} ${String(y)} m`,
            ...between,
            `${String(x + w)} ${String(y)} l`,
            `${String(x)} ${String(y + h)} l`,
            'h',
            ...close,
          ];
          const pieces: ReadonlyArray<Piece> =
            paintScope === undefined
              ? [{ scope, parts: [...construction, { paint }] }]
              : [
                  { scope, parts: construction },
                  { scope: paintScope, parts: [{ paint }] },
                ];
          return wrapped ? [{ scope: 'none', parts: ['q'] }, ...pieces, { scope: 'none', parts: ['Q'] }] : pieces;
        });

    // q and a clip opened in one scope, a fill in another, and Q in a third: graphics state is not layered.
    const clipPieces = (
      scopes: { readonly clip: Scope; readonly fill: Scope; readonly close: Scope },
      clipRect: Rect,
      clipPaint: string,
      fillRect: Rect,
      rgb: string,
    ): ReadonlyArray<Piece> => [
      { scope: scopes.clip, parts: ['q', `${clipRect.join(' ')} re`, 'W', clipPaint === 'n' ? 'n' : { paint: clipPaint }] },
      { scope: scopes.fill, parts: [`${rgb} rg`, `${fillRect.join(' ')} re`, { paint: 'f' }] },
      { scope: scopes.close, parts: ['Q'] },
    ];

    const clip = (scopes: fc.Arbitrary<Scope>): fc.Arbitrary<ReadonlyArray<Piece>> =>
      fc
        .record({
          clipScope: scopes,
          clipRect: rect,
          clipPaint: fc.constantFrom('n', ...PAINTS),
          fillScope: scopes,
          fillRect: rect,
          rgb: colour,
          closeScope: scopes,
        })
        .map(({ clipScope, clipRect, clipPaint, fillScope, fillRect, rgb, closeScope }) =>
          clipPieces({ clip: clipScope, fill: fillScope, close: closeScope }, clipRect, clipPaint, fillRect, rgb),
        );

    const image = (scopes: fc.Arbitrary<Scope>): fc.Arbitrary<ReadonlyArray<Piece>> =>
      fc.record({ scope: scopes, shape: rect, inline: fc.boolean() }).map(({ scope, shape: [x, y, w, h], inline }) => [
        {
          scope,
          parts: [
            'q',
            `${String(w)} 0 0 ${String(h)} ${String(x)} ${String(y)} cm`,
            { paint: inline ? 'BI /W 2 /H 1 /CS /RGB /BPC 8 /F /AHx ID 00ff00ff00ff> EI' : '/Im Do' },
            'Q',
          ],
        },
      ]);

    // A text-showing operator of each kind, whose strings show the drawn glyph A.
    const SHOWS = ['(AA) Tj', '[(A) -400 (A)] TJ', "(A) '", '1 0.5 (A) "'];

    interface Show {
      readonly scope: Scope;
      readonly show: string;
      // A render mode set, outside any optional content, before the show.
      readonly mode?: number | undefined;
    }

    // A text object in the TrueType or the Type 3 font in one render mode, its shows each in its own scope, some after a change of render mode, and after it, in the same group, a fill that text in a clipping mode clips.
    const textPieces = (font: 'TT' | 'T3', mode: number, origin: readonly [number, number], shows: ReadonlyArray<Show>, rgb: string): ReadonlyArray<Piece> => [
      { scope: 'none', parts: ['q', 'BT', `/${font} 6 Tf`, `${String(mode)} Tr`, '5 TL', `${String(origin[0])} ${String(origin[1])} Td`] },
      ...shows.flatMap(({ scope, show, mode: before }): ReadonlyArray<Piece> => [
        ...(before === undefined ? [] : [{ scope: 'none' as const, parts: [`${String(before)} Tr`] }]),
        { scope, parts: [{ paint: show }] },
      ]),
      { scope: 'none', parts: ['ET', `${rgb} rg`, `${String(origin[0])} ${String(origin[1] - 16)} 16 24 re`, { paint: 'f' }, 'Q'] },
    ];

    const font = fc.constantFrom<'TT' | 'T3'>('TT', 'T3');
    // Every mode of Table 106 and one past either end.
    const mode = fc.integer({ min: -1, max: 8 });

    const text = (scopes: fc.Arbitrary<Scope>): fc.Arbitrary<ReadonlyArray<Piece>> =>
      fc
        .record({
          font,
          mode,
          origin: fc.tuple(fc.integer({ min: 0, max: 24 }), fc.integer({ min: 4, max: 26 })),
          shows: fc.array(fc.record({ scope: scopes, show: fc.constantFrom(...SHOWS), mode: fc.option(mode, { nil: undefined }) }), {
            minLength: 1,
            maxLength: 4,
          }),
          rgb: colour,
        })
        .map(({ font: name, mode: value, origin, shows, rgb }) => textPieces(name, value, origin, shows, rgb));

    const shading = (scopes: fc.Arbitrary<Scope>): fc.Arbitrary<ReadonlyArray<Piece>> =>
      fc.record({ scope: scopes, shape: rect }).map(({ scope, shape }) => [
        { scope: 'none', parts: ['q', `${shape.join(' ')} re`, 'W', 'n'] },
        { scope, parts: [{ paint: '/Sh sh' }] },
        { scope: 'none', parts: ['Q'] },
      ]);

    const layered: fc.Arbitrary<Case> = fc.integer({ min: 2, max: 4 }).chain(count =>
      fc
        .record({
          states: fc.array(fc.boolean(), { minLength: count, maxLength: count }),
          off: fc.integer({ min: 0, max: count - 1 }),
          on: fc.integer({ min: 0, max: count - 2 }),
          separator: fc.constantFrom(...SEPARATORS),
          glued: fc.boolean(),
        })
        .chain(({ states, off, on, separator, glued }) => {
          // At least one group off and another on.
          const kept = on >= off ? on + 1 : on;
          const forced = states.map((state, index) => (index === off ? false : index === kept ? true : state));
          const scopes: fc.Arbitrary<Scope> = fc.oneof(fc.integer({ min: 0, max: count - 1 }), fc.constant<Scope>('none'));
          const items = fc.array(fc.oneof(fill(scopes), clip(scopes), image(scopes), shading(scopes), text(scopes)), { maxLength: 8 });
          const shownText = fc.record({ font, mode, hidden: fc.constantFrom(...SHOWS), kept: fc.constantFrom(...SHOWS), rgb: colour });
          // A show before the form sets a render mode or a font, so that it reads those it inherits, with a fill after it that text in a clipping mode clips.
          const inheritedText = fc
            .record({
              scope: scopes,
              show: fc.constantFrom(...SHOWS),
              origin: fc.tuple(fc.integer({ min: 0, max: 24 }), fc.integer({ min: 4, max: 26 })),
              rgb: colour,
            })
            .map(({ scope, show, origin: [x, y], rgb }): ReadonlyArray<Piece> => [
              { scope: 'none', parts: ['q', 'BT', '5 TL', `${String(x)} ${String(y)} Td`] },
              { scope, parts: [{ paint: show }] },
              { scope: 'none', parts: ['ET', `${rgb} rg`, `${String(x)} ${String(y - 16)} 16 24 re`, { paint: 'f' }, 'Q'] },
            ]);
          const formContent = fc.tuple(items, inheritedText, rect, rect, rect).map(([generated, inherited, hidden, shown, unlayered]): ReadonlyArray<Piece> => [
            ...inherited,
            { scope: 'none', parts: ['q'] },
            ...generated.flat(),
            { scope: 'none', parts: ['Q'] },
            // A paint in the off group, one in the kept group and one outside any optional content, so that each scope draws the form apart.
            { scope: off, parts: ['0.6 0 0.6 rg', `${hidden.join(' ')} re`, { paint: 'f' }] },
            { scope: kept, parts: ['0 0.6 0.6 rg', `${shown.join(' ')} re`, { paint: 'f' }] },
            { scope: 'none', parts: ['0.6 0.6 0 rg', `${unlayered.join(' ')} re`, { paint: 'f' }] },
          ]);
          // A draw of the form at half size in each scope, each in its own render mode and font, which the form inherits.
          const draw = fc.record({ mode, font, x: fc.integer({ min: 0, max: 16 }), y: fc.integer({ min: 0, max: 16 }) });
          const drawn: ReadonlyArray<Piece> = [
            { scope: kept, parts: ['/FmK Do'] },
            { scope: off, parts: ['/FmK Do'] },
            { scope: 'none', parts: ['/FmU Do'] },
          ];
          const draws = fc
            .tuple(draw, draw, draw)
            .map((placed): ReadonlyArray<Piece> =>
              placed.flatMap(({ mode: value, font: name, x, y }, index): ReadonlyArray<Piece> => [
                { scope: 'none', parts: ['q', `${String(value)} Tr`, `/${name} 6 Tf`, `0.5 0 0 0.5 ${String(x)} ${String(y)} cm`] },
                drawn[index] ?? { scope: 'none', parts: [] },
                { scope: 'none', parts: ['Q'] },
              ]),
            );
          return fc
            .tuple(items, rect, rect, fc.constantFrom(...PAINTS), shownText, formContent, draws)
            .map(([generated, unlayered, clipShape, clipPaint, shown, formPieces, formDraws]): Case => {
              const pieces: ReadonlyArray<ReadonlyArray<Piece>> = [
                // A clip opened in the off group and used in the kept one.
                clipPieces({ clip: off, fill: kept, close: kept }, clipShape, clipPaint, [0, 0, SIZE, SIZE], '0.5 0.5 0.5'),
                // The generated items inside one group, so that a cm they leave in force cannot move the probes below.
                [{ scope: 'none', parts: ['q'] }],
                ...generated,
                [{ scope: 'none', parts: ['Q'] }],
                formDraws,
                // A hidden show and a kept one after it in one text object, away from the probes below.
                textPieces(
                  shown.font,
                  shown.mode,
                  [8, 14],
                  [
                    { scope: off, show: shown.hidden },
                    { scope: kept, show: shown.kept },
                  ],
                  shown.rgb,
                ),
                // An unlayered paint, which 'drop' removes.
                [{ scope: 'none', parts: ['0.3 g', `${unlayered.join(' ')} re`, { paint: 'f' }] }],
                // The hidden paint and, last, the kept paint, each where nothing is painted over it.
                [{ scope: off, parts: ['1 0 1 rg', '0 0 6 6 re', { paint: 'f' }] }],
                [{ scope: kept, parts: ['0 1 1 rg', '26 26 6 6 re', { paint: 'f' }] }],
              ];
              return { states: forced, pieces: pieces.flat(), form: formPieces, separator, glued };
            });
        }),
    );

    // The content, and for 'drop' with each unlayered paint inside the off group Z, so that the renderer, which reads no 'drop', hides it.
    const contentOf = ({ separator, glued }: Case, pieces: ReadonlyArray<Piece>, hideUnlayered: boolean): string =>
      pieces
        .map(({ scope, parts }) => {
          const body = parts
            .map(part => {
              if (typeof part === 'string') {
                return part;
              }
              return hideUnlayered && scope === 'none' ? `/OC /Z BDC${separator}${part.paint}${separator}EMC` : part.paint;
            })
            .join(separator);
          return scope === 'none' ? body : `/OC${glued ? '' : ' '}/G${String(scope)} BDC${separator}${body}${separator}EMC`;
        })
        .join(separator);

    // The fixture of a case, whose form, which reads the page's resources, the page draws as FmK in the kept and the off group and as FmU outside any optional content; for 'drop', FmU is a copy with each unlayered paint inside Z, since the form's own unlayered content is hidden only where it is drawn outside any optional content.
    const fixtureOf = (generated: Case, hideUnlayered: boolean): Fixture => {
      const used = GROUPS.slice(0, generated.states.length);
      const off = used.filter((_, index) => generated.states[index] === false);
      return {
        catalog: `/OCProperties<</OCGs[${references([...used, Z])}]/D<</OFF[${references([...off, Z])}]>>>>`,
        resources: `/Properties<<${used.map((number, index) => `/G${String(index)} ${String(number)} 0 R`).join('')}/Z ${String(Z)} 0 R>>/XObject<</Im 20 0 R/FmK 40 0 R/FmU ${hideUnlayered ? '41' : '40'} 0 R>>/Shading<</Sh 22 0 R>>/Font<</TT 24 0 R/T3 27 0 R>>`,
        objects: [
          ...[...used, Z].map(number => ({ number, body: `<</Type/OCG/Name(${String(number)})>>` })),
          IMAGE,
          SHADING,
          ...TRUE_TYPE,
          ...TYPE3,
          { number: 40, body: streamBody(`/Type/XObject/Subtype/Form/BBox[0 0 ${String(SIZE)} ${String(SIZE)}]`, contentOf(generated, generated.form, false)) },
          { number: 41, body: streamBody(`/Type/XObject/Subtype/Form/BBox[0 0 ${String(SIZE)} ${String(SIZE)}]`, contentOf(generated, generated.form, true)) },
        ],
        size: SIZE,
      };
    };

    // The colour of a device pixel, whose rows run down from the top of the page.
    const pixel = (rgba: Uint8Array | Uint8ClampedArray, x: number, y: number): ReadonlyArray<number> => [
      ...rgba.subarray((y * SIZE + x) * 4, (y * SIZE + x) * 4 + 3),
    ];

    it('draws with optional content ignored what the original draws under the selection, pixel for pixel, a form drawn in a kept group, in an off group and outside any optional content included', async () => {
      await fc.assert(
        fc.property(layered, fc.constantFrom<'keep' | 'drop'>('keep', 'drop'), (generated, unlayered) => {
          const hide = unlayered === 'drop';
          const reference = render(contentOf(generated, generated.pieces, hide), 'default', fixtureOf(generated, hide));
          const result = renderPlaced(filterPage(contentOf(generated, generated.pieces, false), unlayered, {}, fixtureOf(generated, false)), SIZE);
          // The selection hides the magenta paint at the bottom left, and the cyan paint at the top right survives filtering.
          expect(pixel(reference, 2, 29)).not.toStrictEqual([255, 0, 255]);
          expect(pixel(result, 29, 2)).toStrictEqual([0, 255, 255]);
          expect(result).toStrictEqual(reference);
        }),
      );
    });
  });
});
