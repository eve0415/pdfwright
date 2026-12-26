import type { LoadedDocument, LoadOptions } from '../../document/loadDocument.ts';
import type { PdfReference } from '../../object/pdfObject.ts';
import type { FilteredContent, FormScope, FormVariant } from '../layerPlan.ts';
import type { LayerResources } from '../layerResources.ts';

import { OptionalContent } from '../../content/optionalContent.ts';
import { internalsOf } from '../../document/documentInternals.ts';
import { loadDocument } from '../../document/loadDocument.ts';
import { PdfDictionaryEntries } from '../../object/pdfDictionaryEntries.ts';
import { renderPage } from '../../render/renderPage.ts';
import { inOperation } from '../../testing/inOperation.ts';
import { latin1Bytes, latin1Text, streamBody } from '../../testing/pdfBuilder.ts';
import { syntheticTrueType } from '../../testing/syntheticTrueType.ts';
import { textPdfBytes } from '../../testing/textPdf.ts';
import { filterLayers } from '../filterLayers.ts';
import { LayerPlan, layerFilterBudget } from '../layerPlan.ts';
import { layerResources } from '../layerResources.ts';

interface FixtureObject {
  readonly number: number;
  readonly body: string;
}

/** A document of one page: the entries of its catalog, the page's resources, the objects they name and the side of its square MediaBox. */
export interface Fixture {
  readonly catalog: string;
  readonly resources: string;
  readonly objects: ReadonlyArray<FixtureObject>;
  readonly size: number;
}

export const IMAGE: FixtureObject = {
  number: 20,
  body: streamBody('/Type/XObject/Subtype/Image/Width 2/Height 1/ColorSpace/DeviceRGB/BitsPerComponent 8/Filter/ASCIIHexDecode', 'ff000000ff00>'),
};
export const FORM: FixtureObject = { number: 21, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 64 64]', '0 0 1 rg 0 0 4 4 re f') };
export const SHADING: FixtureObject = {
  number: 22,
  body: '<</ShadingType 2/ColorSpace/DeviceRGB/Coords[0 0 64 0]/Function<</FunctionType 2/Domain[0 1]/C0[1 0 0]/C1[0 0 1]/N 1>>/Extend[true true]>>',
};
export const FONT: FixtureObject = { number: 23, body: '<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>' };
/** An embedded TrueType font whose A is a 500 by 700 box, and a Type 3 font whose A procedure fills a 600 by 800 box in the fill colour, so that text in either is drawn. */
export const TRUE_TYPE: ReadonlyArray<FixtureObject> = [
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
export const TYPE3: ReadonlyArray<FixtureObject> = [
  {
    number: 27,
    body: '<</Type/Font/Subtype/Type3/FontBBox[0 0 1000 1000]/FontMatrix[0.001 0 0 0.001 0 0]/CharProcs<</A 28 0 R>>/Encoding<</Type/Encoding/Differences[65/A]>>/FirstChar 65/LastChar 65/Widths[1000]/Resources<<>>>>',
  },
  { number: 28, body: streamBody('', '1000 0 d0 0 0 600 800 re f') },
];
// A form that shows text in the TrueType font, in the render mode it inherits.
const TEXT_FORM = { number: 29, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 64 64]/Resources<</Font<</TT 24 0 R>>>>', '/TT 8 Tf (AAA) Tj') };

/** A is off and B on in the default configuration, so the kept layer is the second one listed. U is a group OCProperties does not list, C a membership dictionary whose visibility expression hides its content while renderers that ignore VE draw it, Gone names an object that does not exist, and Bad one that cannot be parsed. */
export const LAYERS: Fixture = {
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

/** A form XObject with BBox [0 0 64 64] and `entries` besides. */
export const form = (number: number, entries: string, content: string): FixtureObject => ({
  number,
  body: streamBody(`/Type/XObject/Subtype/Form/BBox[0 0 64 64]${entries}`, content),
});

// Forms and images for the form rules, with the groups of LAYERS, A off and B on. FmH shows hidden text before it sets the render mode, and FmS after; FmF sets mode 5 and shows hidden text in the font it inherits; Wrap draws FmH; FmD paints outside any optional content and in B; FmE paints only in A. The forms named for a P policy or a visibility expression each fill their own square under an OC entry naming a membership dictionary of A and B; ImOff and ImOn are images under an OC entry naming A and B.
const OWN = '/Resources<</Properties<</A 10 0 R/B 11 0 R>>/Font<</TT 24 0 R>>>>';
export const square = (index: number): string => `0 ${String(0.1 * index)} 1 rg ${String(8 * index)} 0 6 6 re f`;
export const MEMBERSHIPS: ReadonlyArray<readonly [string, string]> = [
  ['FmOff', '10 0 R'],
  ['FmOn', '11 0 R'],
  ['FmAllOn', '<</Type/OCMD/OCGs[10 0 R 11 0 R]/P/AllOn>>'],
  ['FmAnyOn', '<</Type/OCMD/OCGs[10 0 R 11 0 R]/P/AnyOn>>'],
  ['FmAnyOff', '<</Type/OCMD/OCGs[10 0 R 11 0 R]/P/AnyOff>>'],
  ['FmAllOff', '<</Type/OCMD/OCGs[10 0 R 11 0 R]/P/AllOff>>'],
  ['FmVE', '<</Type/OCMD/OCGs[10 0 R 11 0 R]/VE[/And 11 0 R [/Not 10 0 R]]>>'],
  ['FmVEOff', '<</Type/OCMD/OCGs[11 0 R]/VE[/Not 11 0 R]>>'],
];
export const FORMS: Fixture = {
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

export const documentWith = (content: string, fixture: Fixture): LoadedDocument =>
  loadDocument(
    textPdfBytes({
      pages: [{ content, resources: fixture.resources, mediaBox: `0 0 ${String(fixture.size)} ${String(fixture.size)}` }],
      objects: fixture.objects,
      catalog: fixture.catalog,
    }),
  );

export type Limits = Parameters<typeof layerFilterBudget>[1];

export const render = (content: string, optionalContent: 'default' | 'ignore', fixture: Fixture = LAYERS): Uint8ClampedArray =>
  renderPage(documentWith(content, fixture), 0, { optionalContent, size: { kind: 'fit', width: fixture.size, height: fixture.size } }).rgba;

/** A page filtered with the document it was read from, the resources it read, the plan its forms and images were recorded in and the resource dictionaries pruned to what it keeps. */
export interface FilteredPage {
  readonly document: LoadedDocument;
  readonly resources: PdfDictionaryEntries;
  readonly content: FilteredContent;
  readonly plan: LayerPlan;
  readonly pruned: LayerResources;
}

/** Filters the page of a document made from `content` and `fixture`, loaded with `options`, inside the operation `within` opens. */
export const filterPage = (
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

/** Each variant as its form's object number, scope, inherited render mode and Type 3-ness, and content, in the order the plan made them. */
export const variantsOf = ({ plan }: FilteredPage): Array<[number, FormScope, number | undefined, boolean | undefined, string | undefined]> =>
  plan.variants.map(variant => [
    variant.form.objectNumber,
    variant.scope,
    variant.renderMode,
    variant.type3,
    variant.content === undefined ? undefined : latin1Text(variant.content.bytes),
  ]);

const XOBJECT = latin1Bytes('XObject');
const DROPPED = new Set(['OC', 'Filter', 'DecodeParms', 'Length']);

/** Writes the filtered page into its document as placement draws it: the page's content the filtered bytes, each variant that draws a form XObject copied from its source without its OC entry, each resource dictionary the pruned copy of it, and each name the filtered streams add an entry of the XObject resources they read, the page's for a form without Resources. */
export const applyPlan = ({ document, resources: pageResources, content, plan, pruned }: FilteredPage): LoadedDocument => {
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
      const reference = 'image' in variant ? variant.image : references.get(variant);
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

/** Renders with optional content ignored the page as placement writes it. */
export const renderPlaced = (filtered: FilteredPage, size: number = LAYERS.size): Uint8ClampedArray =>
  renderPage(applyPlan(filtered), 0, { optionalContent: 'ignore', size: { kind: 'fit', width: size, height: size } }).rgba;
