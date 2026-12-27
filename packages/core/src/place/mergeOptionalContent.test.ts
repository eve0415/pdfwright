import type { ContentBuilder, LoadedDocument, PdfForm, PdfObject, PdfOptionalContentGroup, PlacePageOptions } from '../index.ts';
import type { TestObject } from '../testing/pdfBuilder.ts';

import { expect, it } from 'vitest';

import { withDocumentOperation } from '../document/documentInternals.ts';
import {
  PdfDictionaryEntries,
  ResourceLimitError,
  UnsupportedFeatureError,
  ValidationError,
  createDocument,
  loadDocument,
  pdfArray,
  pdfDictionary,
  pdfName,
  pdfReference,
  placePage,
  pt,
  rect,
} from '../index.ts';
import { extractText, listColorants, walkPaints } from '../inspect.ts';
import { dictionaryOf } from '../object/objectValues.ts';
import { currentMeter, defaultMaxImageBytes, defaultMaxProcessedBytes, withOperation } from '../operation/operation.ts';
import { buildPdf, latin1Text, streamBody } from '../testing/pdfBuilder.ts';

const key = (name: string): Uint8Array => pdfName(name).bytes;
const box = rect(pt(0), pt(0), pt(100), pt(100));
const matrix = [1, 0, 0, 1, 0, 0] as const;
const group = (number: number, name: string, other = ''): TestObject => ({ number, body: `<</Type/OCG/Name(${name})${other}>>` });
const font = '/Font<</F<</Type/Font/Subtype/Type1/BaseFont/Helvetica/Encoding/WinAnsiEncoding>>>>';
const props = '/Properties<</A 20 0 R/B 21 0 R>>';
const layers = [group(20, 'A'), group(21, 'B')];
const word = (label: string, x: number): string => `BT /F 10 Tf ${String(x)} 15 Td (${label}) Tj ET`;
const marked = (layer: string, content: string): string => `/OC /${layer} BDC ${content} EMC`;

interface Page {
  readonly content: string;
  readonly resources: string;
  readonly extra?: string;
}

const pdf = (pages: ReadonlyArray<Page>, objects: ReadonlyArray<TestObject>, catalog = ''): LoadedDocument =>
  loadDocument(
    buildPdf([
      {
        xref: 'classic',
        trailer: '/Root 1 0 R',
        objects: [
          { number: 1, body: `<</Type/Catalog/Pages 2 0 R${catalog}>>` },
          { number: 2, body: `<</Type/Pages/Count ${String(pages.length)}/Kids[${pages.map((_, index) => `${String(100 + 2 * index)} 0 R`).join(' ')}]>>` },
          ...pages.flatMap(({ content, resources, extra }, index) => [
            {
              number: 100 + 2 * index,
              body: `<</Type/Page/Parent 2 0 R/MediaBox[0 0 100 100]/Resources<<${resources}>>/Contents ${String(101 + 2 * index)} 0 R${extra ?? ''}>>`,
            },
            { number: 101 + 2 * index, body: streamBody('', content) },
          ]),
          ...objects,
        ],
      },
    ]).bytes,
  );

const config = (d: string, groups = '20 0 R 21 0 R', extra = ''): string => `/OCProperties<</OCGs[${groups}]/D<<${d}>>${extra}>>`;

const append = (document: LoadedDocument, form: PdfForm, index = 0): void => {
  document.page(index).appendContent(content => {
    content.form(form, [...matrix]);
  });
};

const placement = (source: LoadedDocument) => {
  const target = createDocument();
  const form = placePage(target, source, 0);
  target.addPage({ mediaBox: box }).draw(content => {
    content.form(form, [...matrix]);
  });
  return { document: loadDocument(target.save().chunks), form };
};

type Description = string | PdfObject | undefined | ReadonlyArray<Description> | { readonly [name: string]: Description };

type Label = (name: string, group: PdfDictionaryEntries) => string;

// Represent each group reference by its label while retaining the shape of every configuration array and dictionary.
const description = (document: LoadedDocument, value: PdfObject | undefined, label: Label = name => name): Description => {
  if (value?.kind === 'reference') {
    const object = document.get(value);
    const entries = dictionaryOf(object);
    const name = entries?.get(key('Name'));
    return name?.kind === 'string' && entries !== undefined ? label(latin1Text(name.bytes), entries) : description(document, object, label);
  }
  if (value?.kind === 'array') {
    return value.items.map(item => description(document, item, label));
  }
  if (value?.kind === 'dictionary') {
    return Object.fromEntries([...value.entries.entries()].map(([name, item]) => [latin1Text(name), description(document, item, label)]));
  }
  return value?.kind === 'name' || value?.kind === 'string' ? latin1Text(value.bytes) : value;
};

const properties = (document: LoadedDocument, label?: Label): Description => description(document, document.catalog().get(key('OCProperties')), label);
// Tells equal-named groups apart by whether the placement separated them with an indirect usage dictionary.
const separated: Label = (name, group) => (group.get(key('Usage'))?.kind === 'reference' ? `${name}+Usage` : name);
const visible = (document: LoadedDocument, page = 0): string =>
  extractText(document, page)
    .glyphs.filter(glyph => glyph.visible)
    .map(glyph => glyph.text)
    .join('');
const basicPage = { content: `${marked('A', word('A', 15))} ${marked('B', word('B', 40))}`, resources: font + props };
// The target handles' identity is checked by the tests of the handles.
const carried = (number: number, name: string, state: 'on' | 'off', added: boolean, generation = 0) => ({
  source: pdfReference(number, generation),
  name,
  state,
  added,
  target: { kind: 'PdfOptionalContentGroup' },
});

it('refuses an optional content usage application with an unknown event', () => {
  const source = pdf([basicPage], layers, config('/AS[<</Event/Unknown/Category[/Print]/OCGs[20 0 R]>>]'));
  const place = () => placePage(createDocument(), source, 0);
  expect(place).toThrow(UnsupportedFeatureError);
  expect(place).toThrow(expect.objectContaining({ reason: 'optional-content' }));
});

it('ignores an unreached null entry in the source group list', () => {
  const source = pdf([basicPage], [...layers, { number: 22, body: 'null' }], config('/OFF[21 0 R]', '20 0 R 21 0 R 22 0 R'));
  const { document } = placement(source);
  expect([visible(document), properties(document)]).toStrictEqual(['A', { OCGs: ['A', 'B'], D: { ON: ['A'], OFF: ['B'], Order: ['A', 'B'] } }]);
});

it.each([
  ['ON', '/OFF[21 0 R]', 'A', ['A'], ['B']],
  ['OFF', '/ON[21 0 R]', 'B', ['B'], ['A']],
  ['Unchanged', '/OFF[20 0 R]', 'B', ['B'], ['A']],
] as const)('preserves the source states set by BaseState %s', (base, overrides, shown, on, off) => {
  const source = pdf([basicPage], layers, config(`/BaseState/${base}${overrides}`));
  const { document, form } = placement(source);
  expect([visible(source), visible(document)]).toStrictEqual([shown, shown]);
  expect(properties(document)).toStrictEqual({ OCGs: ['A', 'B'], D: { ON: on, OFF: off, Order: ['A', 'B'] } });
  expect(form.placement).toMatchObject({
    optionalContent: {
      groups: [carried(20, 'A', on[0] === 'A' ? 'on' : 'off', true), carried(21, 'B', on[0] === 'B' ? 'on' : 'off', true)],
      alternateConfigurations: 0,
    },
  });
});

it.each([
  ['AllOn', '', '', '20 0 R 21 0 R'],
  ['AnyOn', '', 'M', '20 0 R 21 0 R'],
  ['AnyOff', '', 'M', '20 0 R 21 0 R'],
  ['AllOff', '', '', '20 0 R 21 0 R'],
  ['AnyOn', '/VE[/And 20 0 R[/Not 21 0 R]]', 'M', '20 0 R 21 0 R'],
  ['AnyOn', '/VE[/Or 21 0 R[/Not 20 0 R]]', '', '20 0 R 21 0 R'],
  ['AllOn', '', 'M', '20 0 R'],
  ['AllOff', '', 'M', '21 0 R'],
] as const)('retains membership %s %s inside a visible group', (policy, expression, shown, members) => {
  const source = pdf(
    [
      {
        content: `${marked('A', marked('M', word('M', 30)))} ${marked('B', marked('A', word('H', 65)))}`,
        resources: font + '/Properties<</A 20 0 R/B 21 0 R/M 22 0 R>>',
      },
    ],
    [...layers, { number: 22, body: `<</Type/OCMD/OCGs[${members}]/P/${policy}${expression}>>` }],
    config('/OFF[21 0 R]'),
  );
  const { document } = placement(source);
  expect([visible(source), visible(document)]).toStrictEqual([shown, shown]);
  expect(properties(document)).toStrictEqual({ OCGs: ['A', 'B'], D: { ON: ['A'], OFF: ['B'], Order: ['A', 'B'] } });
});

it('keeps view, print and export usage rules with their reached groups', () => {
  const source = pdf(
    [basicPage],
    [
      group(20, 'A', '/Usage<</Print<</PrintState/OFF>>/View<</ViewState/ON>>>>'),
      group(21, 'B', '/Usage<</Export<</ExportState/ON>>>>'),
      group(22, 'Unused'),
      { number: 24, body: '[]' },
    ],
    config(
      '/OFF[21 0 R]/AS 24 0 R/Locked[22 0 R 21 0 R]/RBGroups[[20 0 R 21 0 R 22 0 R]]/Order[20 0 R[21 0 R]]',
      '20 0 R 21 0 R 22 0 R',
      '/Configs[<</Name(Alternate)/BaseState/OFF>>]',
    ),
  );
  source.set(
    { kind: 'reference', objectNumber: 24, generation: 0 },
    {
      kind: 'array',
      items: ['Print', 'View', 'Export'].map((name, index) => ({
        kind: 'dictionary',
        entries: new PdfDictionaryEntries([
          [key('Event'), pdfName(name)],
          [key('Category'), { kind: 'array', items: [pdfName(name)] }],
          [
            key('OCGs'),
            {
              kind: 'array',
              items: [
                { kind: 'reference', objectNumber: index === 2 ? 21 : 20, generation: 0 },
                { kind: 'reference', objectNumber: 22, generation: 0 },
              ],
            },
          ],
        ]),
      })),
    },
  );
  const { document, form } = placement(source);
  expect([visible(source), visible(document)]).toStrictEqual(['A', 'A']);
  expect(properties(document)).toStrictEqual({
    OCGs: ['A', 'B'],
    D: {
      ON: ['A'],
      OFF: ['B'],
      Order: ['A', 'B'],
      Locked: ['B'],
      RBGroups: [['A', 'B']],
      AS: ['Print', 'View', 'Export'].map(Event => ({ Event, Category: [Event], OCGs: [Event === 'Export' ? 'B' : 'A'] })),
    },
  });
  expect(form.placement).toMatchObject({
    optionalContent: { groups: [carried(20, 'A', 'on', true), carried(21, 'B', 'off', true)], alternateConfigurations: 1 },
  });
});

const visibility = (input: LoadedDocument) => {
  const [colors] = listColorants(input);
  const paints: Array<readonly [string, boolean]> = [];
  walkPaints(input, 0, paint => {
    paints.push([paint.operation, paint.hidden]);
    return undefined;
  });
  return [visible(input), colors?.colorants.map(ink => [latin1Text(ink.name), ink.painted, ink.selected, ink.declared]), paints];
};

it('keeps nested form visibility in the text, colorant and paint readers', () => {
  const source = pdf(
    [{ content: '/Outer Do', resources: '/XObject<</Outer 24 0 R>>' }],
    [
      ...layers,
      { number: 24, body: streamBody('/Subtype/Form/BBox[0 0 100 100]/Resources<</XObject<</On 25 0 R/Off 26 0 R>>>>', '/On Do /Off Do') },
      ...[25, 26].map((number, index) => ({
        number,
        body: streamBody(
          `/Subtype/Form/BBox[0 0 100 100]/OC ${String(20 + index)} 0 R/Resources<<${font}/ColorSpace<</Ink[/Separation/${index === 0 ? 'Gold' : 'Silver'}/DeviceCMYK<</FunctionType 2/Domain[0 1]/C0[0 0 0 0]/C1[0 0 1 0]/N 1>>]>>>>`,
          `${word(index === 0 ? 'A' : 'B', 15 + 25 * index)} /Ink cs 1 scn ${String(15 + 25 * index)} 40 10 10 re f`,
        ),
      })),
    ],
    config('/OFF[21 0 R]'),
  );
  const { document } = placement(source);
  const expected = [
    'A',
    [
      ['Gold', ['fill'], [], []],
      ['Silver', [], [], ['resources', 'hidden-optional-content']],
    ],
    [
      ['text-fill', false],
      ['fill', false],
      ['text-fill', true],
      ['fill', true],
    ],
  ];
  expect([visibility(source), visibility(document)]).toStrictEqual([expected, expected]);
  expect(properties(document)).toStrictEqual({ OCGs: ['A', 'B'], D: { ON: ['A'], OFF: ['B'], Order: ['A', 'B'] } });
});

const glyphs = (input: LoadedDocument) => extractText(input, 0).glyphs.map(glyph => [glyph.text, glyph.visible, glyph.invisibleBecause]);

it.each(['pattern', 'glyph'])('registers a group reached only from a Type 3 %s', carrier => {
  const type3 =
    '/Type/Font/Subtype/Type3/FontBBox[0 0 1000 1000]/FontMatrix[0.001 0 0 0.001 0 0]/CharProcs<</a 26 0 R>>/Encoding<</Differences[97/a]>>/FirstChar 97/LastChar 97/Widths[1000]';
  const hiddenProperty = '/Properties<</B 21 0 R>>';
  const paint = marked('B', '0 0 1000 1000 re f');
  const source = pdf(
    [{ content: 'BT /F 10 Tf 10 15 Td (a) Tj ET', resources: '/Font<</F 25 0 R>>' }],
    [
      ...layers,
      { number: 25, body: `<<${type3}/Resources<<${carrier === 'pattern' ? '/Pattern<</P 27 0 R>>' : hiddenProperty}>>>>` },
      { number: 26, body: streamBody('', `1000 0 d0 ${carrier === 'pattern' ? '/Pattern cs /P scn 0 0 1000 1000 re f' : paint}`) },
      {
        number: 27,
        body: streamBody(`/PatternType 1/PaintType 1/TilingType 1/BBox[0 0 1000 1000]/XStep 1000/YStep 1000/Resources<<${hiddenProperty}>>`, paint),
      },
    ],
    config('/OFF[21 0 R]'),
  );
  const { document } = placement(source);
  expect([glyphs(source), glyphs(document)]).toStrictEqual([[['a', false, 'optional-content']], [['a', false, 'optional-content']]]);
  expect(properties(document)).toStrictEqual({ OCGs: ['B'], D: { OFF: ['B'], Order: ['B'] } });
});

it('leaves an annotation appearance and its layers with the annotation', () => {
  const source = pdf(
    [{ ...basicPage, extra: '/Annots[26 0 R]' }],
    [
      ...layers,
      group(22, 'Annotation'),
      { number: 26, body: '<</Type/Annot/Subtype/Stamp/Rect[0 0 100 100]/F 4/AP<</N 27 0 R>>>>' },
      {
        number: 27,
        body: streamBody('/Subtype/Form/BBox[0 0 100 100]/Resources<</Properties<</Annotation 22 0 R>>>>', marked('Annotation', '0 0 10 10 re f')),
      },
    ],
    config('/OFF[21 0 R 22 0 R]', '20 0 R 21 0 R 22 0 R'),
  );
  const { document, form } = placement(source);
  expect(form.placement.leftBehind.printableAnnotations).toBe(1);
  expect([visible(source), visible(document)]).toStrictEqual(['A', 'A']);
  expect(properties(document)).toStrictEqual({ OCGs: ['A', 'B'], D: { ON: ['A'], OFF: ['B'], Order: ['A', 'B'] } });
});

const usage = (ref: number): string => `/AS[<</Event/Print/Category[/Print]/OCGs[${String(ref)} 0 R]>>]`;

it('adds each referenced group once over several draws without resetting the target groups', () => {
  const source = pdf([basicPage, basicPage], layers, config(`/OFF[21 0 R]${usage(20)}`));
  const target = pdf(
    [{ content: marked('T', word('T', 65)), resources: font + '/Properties<</T 20 0 R>>' }],
    [group(20, 'Target')],
    config(`/BaseState/OFF/Order[20 0 R]${usage(20)}`, '20 0 R', '/Configs[<</Name(Presentation)/BaseState/Unchanged>>]'),
  );
  const first = placePage(target, source, 0);
  const second = placePage(target, source, 1);
  append(target, second);
  append(target, first);
  expect([visible(target), first.placement, second.placement]).toMatchObject([
    'AA',
    { optionalContent: { groups: [carried(20, 'A', 'on', true), carried(21, 'B', 'off', true)] } },
    { optionalContent: { groups: [carried(20, 'A', 'on', false), carried(21, 'B', 'off', false)] } },
  ]);
  const saved = loadDocument(target.save().chunks);
  expect(properties(saved)).toStrictEqual({
    OCGs: ['Target', 'A', 'B'],
    Configs: [{ Name: 'Presentation', BaseState: 'Unchanged', ON: ['A'], OFF: ['B'] }],
    D: { BaseState: 'OFF', ON: ['A'], OFF: ['B'], Order: ['Target', 'A', 'B'], AS: [{ Event: 'Print', Category: ['Print'], OCGs: ['Target', 'A'] }] },
  });
});

it('extends a radio group across pages that reach distinct members', () => {
  const source = pdf(
    [
      { content: marked('A', word('A', 15)), resources: font + '/Properties<</A 20 0 R>>' },
      { content: marked('B', word('B', 40)), resources: font + '/Properties<</B 21 0 R>>' },
    ],
    layers,
    config('/OFF[21 0 R]/RBGroups[[20 0 R 21 0 R]]'),
  );
  const target = pdf([{ content: '', resources: '' }], []);
  append(target, placePage(target, source, 1));
  append(target, placePage(target, source, 0));
  const created = createDocument();
  const second = placePage(created, source, 1);
  const first = placePage(created, source, 0);
  created.addPage({ mediaBox: box }).draw(content => {
    content.form(second, [...matrix]);
    content.form(first, [...matrix]);
  });
  const saved = loadDocument(created.save().chunks);
  const expected = { OCGs: ['B', 'A'], D: { ON: ['A'], OFF: ['B'], Order: ['B', 'A'], RBGroups: [['B', 'A']] } };
  expect([visible(target), properties(target), visible(saved), properties(saved)]).toStrictEqual(['A', expected, 'A', expected]);
});

const application = (event: string, groups: string): string => `<</Event/${event}/Category[/Print]/OCGs ${groups}>>`;

it('writes one radio group for arrays with equal members, and one usage application for those of one signature that name one array', () => {
  const source = pdf(
    [basicPage],
    [...layers, { number: 24, body: '[21 0 R 20 0 R]' }],
    config(
      `/RBGroups[24 0 R 24 0 R[21 0 R 20 0 R][20 0 R 21 0 R]]/AS[${application('Print', '24 0 R')}${application('Print', '24 0 R')}${application('Export', '24 0 R')}${application('Print', '[21 0 R]')}]`,
    ),
  );
  expect(properties(placement(source).document)).toStrictEqual({
    OCGs: ['A', 'B'],
    D: {
      ON: ['A', 'B'],
      Order: ['A', 'B'],
      RBGroups: [
        ['B', 'A'],
        ['A', 'B'],
      ],
      AS: [
        { Event: 'Print', Category: ['Print'], OCGs: ['B', 'A'] },
        { Event: 'Export', Category: ['Print'], OCGs: ['B', 'A'] },
      ],
    },
  });
});

// `count` usage applications of different signatures, each a set of categories, that name the array of groups in object 24.
const applicationsOf = (count: number): string =>
  Array.from({ length: count }, (_, index) => {
    const categories = ['View', 'Print', 'Zoom', 'User'].filter((_category, bit) => ((index + 1) & (1 << bit)) !== 0);
    return `<</Event/View/Category[${categories.map(name => `/${name}`).join('')}]/OCGs 24 0 R>>`;
  }).join('');

it.each([
  ['RBGroups', (times: number) => '24 0 R '.repeat(times)],
  ['AS', (times: number) => application('Print', '24 0 R').repeat(times)],
  ['AS, under different signatures,', applicationsOf],
])('charges each group of an array that %s names once however often it is named', (entry, items) => {
  const charged = (times: number, groups: number): number => {
    const array = { number: 24, body: `[${'20 0 R '.repeat(groups)}]` };
    const source = pdf([basicPage], [...layers, array], config(`/${entry.split(',', 1).join('')}[${items(times)}]`));
    return placePage(createDocument(), source, 0).placement.structureBytes;
  };
  expect(charged(9, 140) - charged(9, 40)).toBe(charged(1, 140) - charged(1, 40));
});

// `count` groups from object 30 on, the references to them, and the names a page gives them.
const manyLayers = (count: number) => {
  const numbers = Array.from({ length: count }, (_, index) => 30 + index);
  return {
    objects: numbers.map(number => group(number, String(number))),
    references: numbers.map(number => `${String(number)} 0 R `).join(''),
    names: numbers.map(number => `/L${String(number)} ${String(number)} 0 R`).join(''),
  };
};

const manyLayersCharge = (applied: number, reached: number): number => {
  const { objects, references, names } = manyLayers(reached);
  const source = pdf(
    [{ content: '', resources: `/Properties<<${names}>>` }],
    [...objects, { number: 24, body: `[${references}]` }],
    config(`/AS[${applicationsOf(applied)}]`, references),
  );
  return placePage(createDocument(), source, 0).placement.structureBytes;
};

it('charges each reached group for each usage application of a signature of its own that names it', () => {
  // The groups' own reading costs the same whatever applies to them.
  const [once, nine] = [1, 9].map(applied => manyLayersCharge(applied, 60) - manyLayersCharge(applied, 10));
  expect((nine ?? 0) - (once ?? 0)).toBe(8 * 50 * 128);
});

const targetArrayCharge = (applied: number, listed: number): number => {
  const source = pdf([basicPage], layers, config(''));
  const target = pdf(
    [{ content: '', resources: '' }],
    [group(20, 'Target'), { number: 24, body: `[${'20 0 R '.repeat(listed)}]` }],
    config(`/AS[${applicationsOf(applied)}]`, '20 0 R'),
  );
  return withOperation([source, target], { maxProcessedBytes: defaultMaxProcessedBytes(0), maxImageBytes: defaultMaxImageBytes(0) }, () => {
    placePage(target, source, 0);
    return currentMeter().used;
  });
};

it('charges each group of a target array for each usage application of a signature of its own that names it', () => {
  const [once, nine] = [1, 9].map(applied => targetArrayCharge(applied, 140) - targetArrayCharge(applied, 40));
  expect((nine ?? 0) - (once ?? 0)).toBe(8 * 100 * 128);
});

it('uses the original layers when a document places itself', () => {
  const document = pdf([basicPage, { content: '', resources: '' }], layers, config('/OFF[21 0 R]'));
  const original = document.catalog().get(key('OCProperties'));
  const form = placePage(document, document, 0);
  append(document, form, 1);
  expect([visible(document), visible(document, 1), document.catalog().get(key('OCProperties'))]).toStrictEqual(['A', 'A', original]);
  expect(form.placement.optionalContent).toStrictEqual({
    groups: [carried(20, 'A', 'on', false), carried(21, 'B', 'off', false)],
    hidden: 1,
    kept: [],
    alternateConfigurations: 0,
  });
});

it('leaves layers from an undrawn form outside the saved catalog', () => {
  const target = createDocument();
  const source = pdf([basicPage], layers, config('/OFF[21 0 R]'));
  expect(placePage(target, source, 0).placement).toMatchObject({ optionalContent: { groups: [carried(20, 'A', 'on', true), carried(21, 'B', 'off', true)] } });
  expect(properties(loadDocument(target.save().chunks))).toBeUndefined();
});

const mergingPolicies = ['merge', 'merge-all'] as const;

it.each(
  (
    [
      ['direct marking', '', '/A 20 0 R', 'A', config('', '21 0 R')],
      ['membership', '/OCGs[20 0 R]', '/M 22 0 R', 'M', config('', '21 0 R')],
      ['visibility expression', '/OCGs[21 0 R]/VE[/Not 20 0 R]', '/M 22 0 R', 'M', config('', '21 0 R')],
      ['group without a configuration', '', '/A 20 0 R', 'A', ''],
      ['membership without a configuration', '/OCGs[]', '/M 22 0 R', 'M', ''],
    ] as const
  ).flatMap(([label, ...row]) => mergingPolicies.map(optionalContent => [label, optionalContent, ...row] as const)),
)('refuses unregistered optional content through %s with %s', (_, optionalContent, members, resources, property, catalog) => {
  const source = pdf(
    [{ content: marked(property, '10 10 12 12 re f'), resources: `/Properties<<${resources}>>` }],
    [...layers, { number: 22, body: `<</Type/OCMD${members}>>` }],
    catalog,
  );
  const place = (): PdfForm => placePage(createDocument(), source, 0, { optionalContent });
  expect(place).toThrow(UnsupportedFeatureError);
  expect(place).toThrow(expect.objectContaining({ reason: 'optional-content-conflict' }));
});

it.each([
  ['/BaseState/Unknown', 'optional-content-conflict'],
  ['/Intent/Design', 'optional-content-conflict'],
] as const)('refuses a target configuration with %s when it cannot preserve the source layer state', (d, reason) => {
  const source = pdf([basicPage], layers, config('/OFF[21 0 R]'));
  const target = pdf([{ content: '', resources: '' }], [group(20, 'Target')], config(d, '20 0 R'));
  const place = (): PdfForm => placePage(target, source, 0);
  expect(place).toThrow(UnsupportedFeatureError);
  expect(place).toThrow(expect.objectContaining({ reason }));
  expect(properties(target)).toStrictEqual({ OCGs: ['Target'], D: d.includes('Intent') ? { Intent: 'Design' } : { BaseState: 'Unknown' } });
});

it('rechecks the target configuration when drawing and can retry after restoring it', () => {
  const source = pdf([basicPage], layers, config('/OFF[21 0 R]'));
  const target = pdf([{ content: '', resources: '' }], [{ number: 30, body: 'null' }], '/OCProperties 30 0 R');
  const ref = { kind: 'reference', objectNumber: 30, generation: 0 } as const;
  target.set(
    ref,
    pdfDictionary(
      new PdfDictionaryEntries([
        [key('OCGs'), pdfArray([])],
        [key('D'), pdfDictionary()],
      ]),
    ),
  );
  const form = placePage(target, source, 0);
  target.set(ref, pdfName('Broken'));
  const draw = (): void => {
    append(target, form);
  };
  expect(draw).toThrow(UnsupportedFeatureError);
  expect(draw).toThrow(expect.objectContaining({ reason: 'optional-content-conflict' }));
  target.set(
    ref,
    pdfDictionary(
      new PdfDictionaryEntries([
        [key('OCGs'), pdfArray([])],
        [key('D'), pdfDictionary()],
      ]),
    ),
  );
  draw();
  expect([visible(target), properties(target)]).toStrictEqual(['A', { OCGs: ['A', 'B'], D: { ON: ['A'], OFF: ['B'] } }]);
});

it('counts optional content against the copy object and byte limits', () => {
  const source = pdf([basicPage], layers, config('/OFF[21 0 R]'));
  const { copied } = placePage(createDocument(), source, 0).placement;
  expect(copied.objects).toBe(3);
  expect(placePage(createDocument(), source, 0, { maxCopiedObjects: 3, maxCopiedBytes: copied.bytes }).placement.copied).toStrictEqual(copied);
  for (const [options, reason] of [
    [{ maxCopiedObjects: 2 }, 'max-copied-objects'],
    [{ maxCopiedBytes: copied.bytes - 1 }, 'max-copied-bytes'],
  ] as const) {
    const place = (): PdfForm => placePage(createDocument(), source, 0, options);
    expect(place).toThrow(ResourceLimitError);
    expect(place).toThrow(expect.objectContaining({ reason }));
  }
});

it('raises the catalog version when an older target gains optional content', () => {
  const source = pdf([basicPage], layers, config('/OFF[21 0 R]/Locked[21 0 R]'));
  const blank = buildPdf([
    {
      xref: 'classic',
      trailer: '/Root 1 0 R',
      objects: [
        { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
        { number: 2, body: '<</Type/Pages/Count 1/Kids[3 0 R]>>' },
        { number: 3, body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 100 100]>>' },
      ],
    },
  ]).bytes;
  blank.set(new TextEncoder().encode('%PDF-1.4'));
  const target = loadDocument(blank);
  append(target, placePage(target, source, 0));
  const saved = target.save();
  const reread = loadDocument(saved.chunks);
  expect([saved.warnings.map(warning => warning.code), reread.catalog().get(key('Version')), visible(reread)]).toStrictEqual([
    ['version-raised'],
    pdfName('1.6'),
    'A',
  ]);
});

it('refuses to reset a previously registered copy after the source default changes', () => {
  const source = pdf([basicPage], [...layers, { number: 28, body: '<</OCGs[20 0 R 21 0 R]/D<</OFF[21 0 R]>>>>' }], '/OCProperties 28 0 R');
  const target = pdf([{ content: '', resources: '' }], []);
  append(target, placePage(target, source, 0));
  source.set(
    { kind: 'reference', objectNumber: 28, generation: 0 },
    pdfDictionary(
      new PdfDictionaryEntries([
        [key('OCGs'), pdfArray([20, 21].map(objectNumber => ({ kind: 'reference', objectNumber, generation: 0 })))],
        [key('D'), pdfDictionary(new PdfDictionaryEntries([[key('OFF'), pdfArray([{ kind: 'reference', objectNumber: 20, generation: 0 }])]]))],
      ]),
    ),
  );
  const second = placePage(target, source, 0);
  const draw = (): void => {
    append(target, second);
  };
  expect(draw).toThrow(UnsupportedFeatureError);
  expect(draw).toThrow(expect.objectContaining({ reason: 'optional-content-conflict' }));
  expect([visible(source), visible(target), properties(target)]).toStrictEqual([
    'B',
    'A',
    { OCGs: ['A', 'B'], D: { ON: ['A'], OFF: ['B'], Order: ['A', 'B'] } },
  ]);
});

it('registers a locked group that two placed pages share once', () => {
  const source = pdf([basicPage, basicPage], layers, config('/OFF[21 0 R]/Locked[21 0 R]'));
  const created = createDocument();
  const first = placePage(created, source, 0);
  const second = placePage(created, source, 1);
  created.addPage({ mediaBox: box }).draw(content => {
    content.form(first, [...matrix]);
    content.form(second, [...matrix]);
  });
  const loaded = pdf([{ content: '', resources: '' }], []);
  append(loaded, placePage(loaded, source, 0));
  append(loaded, placePage(loaded, source, 1));
  const expected = { OCGs: ['A', 'B'], D: { ON: ['A'], OFF: ['B'], Order: ['A', 'B'], Locked: ['B'] } };
  expect([properties(loadDocument(created.save().chunks)), properties(loadDocument(loaded.save().chunks))]).toStrictEqual([expected, expected]);
});

it('registers a group again after the draw that first added it is refused', () => {
  const onlyB = { content: marked('B', word('B', 40)), resources: font + '/Properties<</B 21 0 R>>' };
  // Eight graphics states are copied ahead of B's group, so the accepted draw gives no object the number the refused one gave that group.
  const numbers = [30, 31, 32, 33, 34, 35, 36, 37];
  const states = numbers.map(number => `/G${String(number)} ${String(number)} 0 R`).join('');
  const padded = { content: basicPage.content, resources: `/ExtGState<<${states}>>${basicPage.resources}` };
  // OCGs lists B first, so the refused draw reaches the new group B before the registered group A.
  const source = pdf(
    [reachedA, padded, onlyB],
    [...layers, { number: 28, body: '<</OCGs[21 0 R 20 0 R]/D<<>>>>' }, ...numbers.map(number => ({ number, body: '<<>>' }))],
    '/OCProperties 28 0 R',
  );
  const target = pdf([{ content: '', resources: '' }], []);
  append(target, placePage(target, source, 0));
  source.set(
    pdfReference(28, 0),
    pdfDictionary(
      new PdfDictionaryEntries([
        [key('OCGs'), pdfArray([pdfReference(21, 0), pdfReference(20, 0)])],
        [key('D'), pdfDictionary(new PdfDictionaryEntries([[key('OFF'), pdfArray([pdfReference(20, 0)])]]))],
      ]),
    ),
  );
  const conflicting = placePage(target, source, 1);
  const draw = (): void => {
    append(target, conflicting);
  };
  expect(draw).toThrow(expect.objectContaining({ reason: 'optional-content-conflict' }));
  append(target, placePage(target, source, 2));
  const saved = loadDocument(target.save().chunks);
  // An index that kept the refused group would take B for an equal dictionary and separate it with a Usage entry.
  expect([visible(saved), properties(saved, separated)]).toStrictEqual(['AB', { OCGs: ['A', 'B'], D: { ON: ['B', 'A'], Order: ['A', 'B'] } }]);
});

it('rechecks a radio array that an earlier draw added once it is edited', () => {
  const onlyB = { content: marked('B', word('B', 40)), resources: font + '/Properties<</B 21 0 R>>' };
  const source = pdf([reachedA, onlyB], layers, config('/RBGroups[[20 0 R 21 0 R]]'));
  const target = pdf([{ content: '', resources: '' }], []);
  append(target, placePage(target, source, 0));
  const defaults = dictionaryOf(dictionaryOf(target.catalog().get(key('OCProperties')))?.get(key('D')));
  const radios = defaults?.get(key('RBGroups'));
  const radio = radios?.kind === 'array' ? radios.items[0] : undefined;
  if (radio?.kind !== 'reference') {
    throw new Error('expected an indirect radio button group array');
  }
  const form = placePage(target, source, 1);
  // ISO 32000-1:2008, 7.3.10: a reference to an absent object reads as null, until an object takes its number.
  target.set(radio, pdfArray([pdfReference(999, 0)]));
  const draw = (): void => {
    append(target, form);
  };
  expect(draw).toThrow(UnsupportedFeatureError);
  expect(draw).toThrow(expect.objectContaining({ reason: 'optional-content-conflict' }));
});

it('refuses a draw that would give an object number the target layers name to a new object', () => {
  const source = pdf([basicPage], layers, config('/OFF[21 0 R]'));
  const target = pdf([{ content: '', resources: '' }], [{ number: 30, body: '<</OCGs[]/D<<>>>>' }], '/OCProperties 30 0 R');
  const form = placePage(target, source, 0);
  // The page is objects 100 and 101, so 102 is the first number the draw gives an object.
  target.set(
    pdfReference(30, 0),
    pdfDictionary(
      new PdfDictionaryEntries([
        [key('OCGs'), pdfArray([pdfReference(102, 0)])],
        [key('D'), pdfDictionary()],
      ]),
    ),
  );
  const draw = (): void => {
    append(target, form);
  };
  expect(draw).toThrow(UnsupportedFeatureError);
  expect(draw).toThrow(expect.objectContaining({ reason: 'optional-content-conflict' }));
});

const placePlain = (catalog: string, optionalContent: 'merge' | 'refuse'): Uint8Array => {
  const source = pdf([{ content: '8 8 12 12 re f 32 8 12 12 re f', resources: '' }], [group(20, 'Unused')], catalog);
  const target = createDocument();
  const form = placePage(target, source, 0, { optionalContent });
  target.addPage({ mediaBox: box }).draw(content => {
    content.form(form, [...matrix]);
  });
  return target.save().toBytes();
};

it('places a page with unused optional content and repeated catalog keys byte for byte', () => {
  const clean = placePlain('', 'refuse');
  const repeated = '/PageMode/UseNone/PageMode/UseOC' + config('', '20 0 R');
  expect([placePlain(repeated, 'refuse'), placePlain(repeated, 'merge')]).toStrictEqual([clean, clean]);
});

it('refuses a registered optional content group reached by marked content', () => {
  const source = pdf([basicPage], layers, config('/OFF[21 0 R]'));
  const place = (): PdfForm => placePage(createDocument(), source, 0, { optionalContent: 'refuse' });
  expect(place).toThrow(UnsupportedFeatureError);
  expect(place).toThrow(expect.objectContaining({ reason: 'optional-content' }));
});

it('refuses layers from a source whose catalog repeats a key', () => {
  const source = pdf([basicPage], layers, '/PageMode/UseNone/PageMode/UseOC' + config('/OFF[21 0 R]'));
  const place = (): PdfForm => placePage(createDocument(), source, 0);
  expect(place).toThrow(UnsupportedFeatureError);
  expect(place).toThrow(expect.objectContaining({ reason: 'optional-content' }));
});

it.each(['ON', 'OFF', 'Locked', 'RBGroups', 'Order', 'AS'])('checks the object numbers named by the target %s array', entry => {
  const source = pdf([basicPage], layers, config('/OFF[21 0 R]'));
  const target = (number: number): LoadedDocument => {
    const ref = `${String(number)} 0 R`;
    const item = entry === 'RBGroups' || entry === 'Order' ? `[${ref}]` : entry === 'AS' ? `<</Event/View/Category[/View]/OCGs[${ref}]>>` : ref;
    return pdf([{ content: '', resources: '' }], [group(102, 'Target')], config(`/${entry}[${item}]`, '102 0 R'));
  };
  const existing = target(102);
  append(existing, placePage(existing, source, 0));
  expect(visible(existing)).toBe('A');
  for (const number of [99, 103]) {
    const place = (): PdfForm => placePage(target(number), source, 0);
    expect(place).toThrow(UnsupportedFeatureError);
    expect(place).toThrow(expect.objectContaining({ reason: 'optional-content-conflict' }));
  }
});

const targetWithOptionalContent = (entry: string, extra: ReadonlyArray<TestObject> = []): LoadedDocument =>
  loadDocument(
    buildPdf([
      {
        xref: 'classic',
        trailer: '/Root 1 0 R',
        objects: [
          { number: 1, body: `<</Type/Catalog/Pages 2 0 R${entry}>>` },
          { number: 2, body: '<</Type/Pages/Count 1/Kids[3 0 R]>>' },
          { number: 3, body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 100 100]>>' },
          group(10, 'Target A'),
          group(11, 'Target B'),
          group(12, 'Target C'),
          ...extra,
        ],
      },
    ]).bytes,
  );

it.each([
  ['OCProperties', '/OCProperties 13 0 R'],
  ['OCGs array', '/OCProperties<</OCGs 13 0 R/D<<>>>>'],
  ['base state', config('/BaseState 13 0 R', '10 0 R')],
  ['group usage', config('', '10 0 R 11 0 R 12 0 R')],
] as const)('refuses a target whose %s names the first unassigned object', (entry, catalog) => {
  const target = targetWithOptionalContent(catalog);
  if (entry === 'group usage') {
    target.set(
      { kind: 'reference', objectNumber: 12, generation: 0 },
      pdfDictionary(
        new PdfDictionaryEntries([
          [key('Type'), pdfName('OCG')],
          [key('Usage'), { kind: 'reference', objectNumber: 13, generation: 0 }],
        ]),
      ),
    );
  }
  const source = pdf([basicPage], layers, config('/OFF[21 0 R]'));
  const place = (): PdfForm => placePage(target, source, 0);
  expect(place).toThrow(UnsupportedFeatureError);
  expect(place).toThrow(expect.objectContaining({ reason: 'optional-content-conflict' }));
});

it('refuses a dangling Configs reference and places again after saving a valid one', () => {
  const catalog = config('/OFF[11 0 R]', '10 0 R 11 0 R 12 0 R', '/Configs 13 0 R');
  const source = pdf([basicPage], layers, config('/OFF[21 0 R]'));
  const place = (): PdfForm => placePage(targetWithOptionalContent(catalog), source, 0);
  expect(place).toThrow(UnsupportedFeatureError);
  expect(place).toThrow(expect.objectContaining({ reason: 'optional-content-conflict' }));
  const target = targetWithOptionalContent(catalog, [
    { number: 13, body: '[14 0 R]' },
    { number: 14, body: '<</BaseState/OFF/ON[10 0 R]>>' },
  ]);
  append(target, placePage(target, source, 0));
  const reloaded = loadDocument(target.save({ mode: 'full' }).chunks);
  const second = pdf([basicPage], [group(20, 'C'), group(21, 'D')], config('/OFF[20 0 R]'));
  append(reloaded, placePage(reloaded, second, 0));
  const result = loadDocument(reloaded.save().chunks);
  expect([visible(result), properties(result)]).toStrictEqual([
    'AB',
    {
      OCGs: ['Target A', 'Target B', 'Target C', 'A', 'B', 'C', 'D'],
      D: { ON: ['D', 'A'], OFF: ['C', 'B', 'Target B'] },
      Configs: [{ BaseState: 'OFF', ON: ['D', 'A', 'Target A'], OFF: ['C', 'B'] }],
    },
  ]);
});

it.each([5, 13])('refuses an absent target layer at object number %i', number => {
  const target = targetWithOptionalContent(config('/OFF[11 0 R]', `10 0 R 11 0 R 12 0 R ${String(number)} 0 R`));
  const source = pdf([basicPage], layers, config('/OFF[21 0 R]'));
  const place = (): PdfForm => placePage(target, source, 0);
  expect(place).toThrow(UnsupportedFeatureError);
  expect(place).toThrow(expect.objectContaining({ reason: 'optional-content-conflict' }));
});

it('writes placed states before the target’s existing state entries', () => {
  const source = pdf([basicPage], layers, config('/OFF[21 0 R]'));
  const target = pdf([{ content: '', resources: '' }], [group(20, 'Target')], config('/ON[/Unknown 20 0 R]/OFF[/Unknown]', '20 0 R'));
  append(target, placePage(target, source, 0));
  expect(properties(target)).toStrictEqual({
    OCGs: ['Target', 'A', 'B'],
    D: { ON: ['A', 'Unknown', 'Target'], OFF: ['B', 'Unknown'] },
  });
});

it.each(['/Unknown', '21 1 R'].flatMap(unknown => mergingPolicies.map(optionalContent => [unknown, optionalContent] as const)))(
  'refuses source state entries with %s before a listed group with %s',
  (unknown, optionalContent) => {
    const source = pdf([basicPage], layers, config(`/OFF[${unknown} 20 0 R]`, '20 0 R 21 0 R 21 1 R'));
    const place = (): PdfForm => placePage(createDocument(), source, 0, { optionalContent });
    expect(place).toThrow(UnsupportedFeatureError);
    expect(place).toThrow(expect.objectContaining({ reason: 'optional-content-conflict' }));
  },
);

it.each(['loaded target', 'two sources'])('keeps equal groups distinct when placing into %s', scenario => {
  const first = pdf([basicPage], layers, config('/OFF[21 0 R]'));
  const second = pdf([basicPage], [{ number: 20, body: '<</Name<41>/Type/OCG>>' }, group(21, 'B')], config('/OFF[20 0 R]'));
  const target = scenario === 'loaded target' ? first : pdf([{ content: '', resources: '' }], []);
  if (scenario === 'two sources') {
    append(target, placePage(target, first, 0));
  }
  append(target, placePage(target, second, 0));
  const saved = loadDocument(target.save().chunks);
  const result = saved.catalog().get(key('OCProperties'));
  const refs = dictionaryOf(result)?.get(key('OCGs'));
  const groupEntries = refs?.kind === 'array' ? refs.items.map(ref => (ref.kind === 'reference' ? dictionaryOf(saved.get(ref)) : undefined)) : [];
  expect(visible(saved)).toBe('AB');
  expect(groupEntries.map(entries => [...(entries?.entries() ?? [])].map(([name]) => latin1Text(name)).sort())).toStrictEqual([
    ['Name', 'Type'],
    ['Name', 'Type'],
    ['Name', 'Type', 'Usage'],
    ['Name', 'Type', 'Usage'],
  ]);
});

it('keeps the print usage of a separated group in its new indirect dictionary', () => {
  const groups = [group(20, 'Ink', '/Usage<</Print<</PrintState/OFF>>>>')];
  const source = pdf([{ content: marked('A', word('A', 15)), resources: font + '/Properties<</A 20 0 R>>' }], groups, config(usage(20), '20 0 R'));
  const target = pdf([{ content: '', resources: '' }], groups, config(usage(20), '20 0 R'));
  append(target, placePage(target, source, 0));
  const saved = loadDocument(target.save().chunks);
  const refs = dictionaryOf(saved.catalog().get(key('OCProperties')))?.get(key('OCGs'));
  const usages = refs?.kind === 'array' ? refs.items.map(ref => (ref.kind === 'reference' ? dictionaryOf(saved.get(ref))?.get(key('Usage')) : undefined)) : [];
  expect(usages.map(value => value?.kind)).toStrictEqual(['dictionary', 'reference']);
  expect(usages.map(value => description(saved, value))).toStrictEqual([{ Print: { PrintState: 'OFF' } }, { Print: { PrintState: 'OFF' } }]);
});

it('sets placed states in every configuration and appends layers only to existing orders', () => {
  const source = pdf([basicPage], layers, config(`/OFF[21 0 R]/Locked[21 0 R]/RBGroups[[20 0 R 21 0 R]]${usage(20)}`));
  const target = pdf(
    [{ content: '', resources: '' }],
    [group(20, 'Target'), { number: 25, body: '[[(Target list) 20 0 R]]' }],
    config(
      '',
      '20 0 R',
      '/Configs[<</BaseState/OFF/ON[20 0 R]/Order 25 0 R/Locked[20 0 R]/RBGroups[[20 0 R]]/AS[<</Event/Print/Category[/Print]/OCGs[20 0 R]>>]>><</BaseState/ON/OFF[20 0 R]>>]',
    ),
  );
  append(target, placePage(target, source, 0));
  expect(properties(loadDocument(target.save().chunks))).toStrictEqual({
    OCGs: ['Target', 'A', 'B'],
    D: { ON: ['A'], OFF: ['B'], Locked: ['B'], RBGroups: [['A', 'B']], AS: [{ Event: 'Print', Category: ['Print'], OCGs: ['A'] }] },
    Configs: [
      {
        BaseState: 'OFF',
        ON: ['A', 'Target'],
        OFF: ['B'],
        Order: [['Target list', 'Target'], 'A', 'B'],
        Locked: ['Target'],
        RBGroups: [['Target']],
        AS: [{ Event: 'Print', Category: ['Print'], OCGs: ['Target'] }],
      },
      { BaseState: 'ON', ON: ['A'], OFF: ['B', 'Target'] },
    ],
  });
});

it.each([
  ['1.4', '', '1.5', ['version-raised']],
  ['1.5', '', undefined, []],
  ['1.4', '/Locked[21 0 R]', '1.6', ['version-raised']],
  ['1.7', '', undefined, []],
] as const)('selects the version a placement needs in a PDF %s target (%s)', (version, locked, expected, warnings) => {
  const source = pdf([basicPage], layers, config(`/OFF[21 0 R]${locked}`));
  const target = loadDocument(
    buildPdf(
      [
        {
          xref: 'classic',
          trailer: '/Root 1 0 R',
          objects: [
            { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
            { number: 2, body: '<</Type/Pages/Count 1/Kids[3 0 R]>>' },
            { number: 3, body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 100 100]>>' },
          ],
        },
      ],
      { header: `%PDF-${version}` },
    ).bytes,
  );
  append(target, placePage(target, source, 0));
  const saved = target.save();
  const reread = loadDocument(saved.chunks);
  expect([reread.structure.headerVersion, reread.catalog().get(key('Version')), saved.warnings.map(warning => warning.code), visible(reread)]).toStrictEqual([
    version,
    expected === undefined ? undefined : pdfName(expected),
    warnings,
    'A',
  ]);
});

it('sets both placed states in a target with BaseState Unchanged', () => {
  const source = pdf([basicPage], layers, config('/BaseState/OFF/ON[20 0 R]'));
  const target = pdf([{ content: '', resources: '' }], [group(20, 'Target')], config('/BaseState/Unchanged/OFF[20 0 R]', '20 0 R'));
  append(target, placePage(target, source, 0));
  expect([visible(target), properties(target)]).toStrictEqual([
    'A',
    { OCGs: ['Target', 'A', 'B'], D: { BaseState: 'Unchanged', ON: ['A'], OFF: ['B', 'Target'] } },
  ]);
});

it('reports every carried group in catalog order and marks the groups each placement first prepares', () => {
  // The copy of the first page reaches B before A, and the second page reaches only B.
  const reversed = { content: `${marked('B', word('B', 40))} ${marked('A', word('A', 15))}`, resources: font + props };
  const shared = { content: marked('B', word('B', 40)), resources: font + '/Properties<</B 21 0 R>>' };
  const source = pdf([reversed, shared], layers, config('/OFF[21 0 R]'));
  const target = createDocument();
  const first = placePage(target, source, 0);
  const second = placePage(target, source, 0);
  const third = placePage(target, source, 1);
  const own = placePage(source, source, 0);
  target.addPage({ mediaBox: box }).draw(content => {
    content.form(first, [...matrix]);
    content.form(second, [...matrix]);
    content.form(third, [...matrix]);
  });
  expect([first, second, third, own].map(form => form.placement.optionalContent)).toStrictEqual([
    { groups: [carried(20, 'A', 'on', true), carried(21, 'B', 'off', true)], hidden: 1, kept: [], alternateConfigurations: 0 },
    { groups: [carried(20, 'A', 'on', false), carried(21, 'B', 'off', false)], hidden: 1, kept: [], alternateConfigurations: 0 },
    { groups: [carried(21, 'B', 'off', false)], hidden: 1, kept: [], alternateConfigurations: 0 },
    { groups: [carried(20, 'A', 'on', false), carried(21, 'B', 'off', false)], hidden: 1, kept: [], alternateConfigurations: 0 },
  ]);
  const saved = loadDocument(target.save().chunks);
  expect([visible(saved), properties(saved, separated)]).toStrictEqual(['AA', { OCGs: ['A', 'B'], D: { ON: ['A'], OFF: ['B'], Order: ['A', 'B'] } }]);
});

it('reports equal-named groups by their source references', () => {
  const pages = [
    { content: marked('L', word('L', 15)), resources: font + '/Properties<</L 20 0 R>>' },
    { content: marked('L', word('M', 40)), resources: font + '/Properties<</L 21 1 R>>' },
  ];
  // The second group is written at generation 1, so a report keyed by name or by object number alone differs from the one by reference.
  const source = pdf(pages, [group(20, 'Layer'), { ...group(21, 'Layer'), generation: 1 }], config('/OFF[20 0 R]', '20 0 R 21 1 R'));
  const target = createDocument();
  const first = placePage(target, source, 0);
  const second = placePage(target, source, 1);
  target.addPage({ mediaBox: box }).draw(content => {
    content.form(first, [...matrix]);
    content.form(second, [...matrix]);
  });
  expect([first.placement.optionalContent.groups, second.placement.optionalContent.groups]).toStrictEqual([
    [carried(20, 'Layer', 'off', true)],
    [carried(21, 'Layer', 'on', true, 1)],
  ]);
  const saved = loadDocument(target.save().chunks);
  expect([visible(saved), properties(saved, separated)]).toStrictEqual([
    'M',
    { OCGs: ['Layer', 'Layer+Usage'], D: { ON: ['Layer+Usage'], OFF: ['Layer'], Order: ['Layer', 'Layer+Usage'] } },
  ]);
});

// ISO 32000-2:2020, 7.9.2.2: a text string marked as UTF-8 is UTF-8 only from PDF 2.0, which the catalog Version can declare.
it.each([
  ['/Version/2.0', 'null', 'A'],
  ['', 'null', '\u00ef\u00bb\u00bfA'],
  ['/Version 21 0 R', '/2.0', 'A'],
  ['/Version 21 0 R', '[0 ) 5', '\u00ef\u00bb\u00bfA'],
])('decodes a group name marked as UTF-8 under catalog Version %j, where object 21 is %s', (version, body, name) => {
  const page = { content: marked('L', word('L', 15)), resources: font + '/Properties<</L 20 0 R>>' };
  const source = pdf(
    [page],
    [
      { number: 20, body: '<</Type/OCG/Name<EFBBBF41>>>' },
      { number: 21, body },
    ],
    version + config('', '20 0 R'),
  );
  expect([placePage(createDocument(), source, 0), placePage(source, source, 0)].map(form => form.placement.optionalContent.groups)).toStrictEqual([
    [carried(20, name, 'on', true)],
    [carried(20, name, 'on', false)],
  ]);
});

const oneGroupSource = (): LoadedDocument =>
  pdf([{ content: marked('A', word('A', 15)), resources: font + '/Properties<</A 20 0 R>>' }], [group(20, 'A')], config('', '20 0 R'));

it('reuses target groups only within one loaded source document', () => {
  const target = createDocument();
  const first = placePage(target, oneGroupSource(), 0);
  const second = placePage(target, oneGroupSource(), 0);
  target.addPage({ mediaBox: box }).draw(content => {
    content.form(first, [...matrix]);
    content.form(second, [...matrix]);
  });
  expect([first.placement.optionalContent.groups, second.placement.optionalContent.groups]).toStrictEqual([
    [carried(20, 'A', 'on', true)],
    [carried(20, 'A', 'on', true)],
  ]);
  expect(properties(loadDocument(target.save().chunks), separated)).toStrictEqual({
    OCGs: ['A', 'A+Usage'],
    D: { ON: ['A', 'A+Usage'], Order: ['A', 'A+Usage'] },
  });
});

it.each([
  ['lock', '/Locked[21 0 R]'],
  ['usage', usage(20)],
] as const)('refuses a changed source %s for a copy already registered', (_, changed) => {
  const source = pdf([basicPage], [...layers, { number: 28, body: '<</OCGs[20 0 R 21 0 R]/D<</OFF[21 0 R]>>>>' }], '/OCProperties 28 0 R');
  const target = pdf([{ content: '', resources: '' }], []);
  append(target, placePage(target, source, 0));
  const replacement = pdf([basicPage], layers, config(`/OFF[21 0 R]${changed}`))
    .catalog()
    .get(key('OCProperties'));
  if (replacement === undefined) {
    throw new Error('expected a layer configuration');
  }
  source.set({ kind: 'reference', objectNumber: 28, generation: 0 }, replacement);
  const form = placePage(target, source, 0);
  const draw = (): void => {
    append(target, form);
  };
  expect(draw).toThrow(UnsupportedFeatureError);
  expect(draw).toThrow(expect.objectContaining({ reason: 'optional-content-conflict' }));
  expect([visible(target), properties(target)]).toStrictEqual(['A', { OCGs: ['A', 'B'], D: { ON: ['A'], OFF: ['B'], Order: ['A', 'B'] } }]);
});

it('refuses a source intent that changes group visibility in a new target', () => {
  const source = pdf([basicPage], [group(20, 'A', '/Intent/Design'), group(21, 'B')], config('/Intent/Design/OFF[20 0 R]'));
  const place = (): PdfForm => placePage(createDocument(), source, 0);
  expect(place).toThrow(UnsupportedFeatureError);
  expect(place).toThrow(expect.objectContaining({ reason: 'optional-content-conflict' }));
});

it('does not read a stale reference to an optional content lock array', () => {
  const source = pdf([basicPage], [...layers, { number: 24, generation: 1, body: '[21 0 R]' }], config('/OFF[21 0 R]/Locked 24 0 R'));
  const { document } = placement(source);
  expect(properties(document)).toStrictEqual({ OCGs: ['A', 'B'], D: { ON: ['A'], OFF: ['B'], Order: ['A', 'B'] } });
});

it('refuses an optional content usage application without categories', () => {
  const source = pdf([basicPage], layers, config('/AS[<</Event/View/Category[]/OCGs[20 0 R]>>]'));
  const place = (): PdfForm => placePage(createDocument(), source, 0);
  expect(place).toThrow(UnsupportedFeatureError);
  expect(place).toThrow(expect.objectContaining({ reason: 'optional-content' }));
});

const manyGroups = (size: number, pages: number): LoadedDocument => {
  const objects = Array.from({ length: size }, (_, index) => group(1000 + 2 * pages + index, `Layer ${String(index)}`));
  const refs = objects.map(({ number }) => `${String(number)} 0 R`);
  const artwork = Array.from({ length: pages }, (_, index) => ({
    resources: `/Properties<</L ${refs[index] ?? ''}>>`,
    content: marked('L', '10 10 12 12 re f'),
  }));
  return pdf(
    artwork,
    objects,
    config(`/OFF[${refs.filter((_, index) => index % 2 === 1).join(' ')}]/AS[<</Event/View/Category[/View]/OCGs[${refs.join(' ')}]>>]`, refs.join(' ')),
  );
};

const repeatWork = (size: number): number => {
  const source = manyGroups(size, 1);
  const target = createDocument();
  return withDocumentOperation(source, () => {
    placePage(target, source, 0);
    const first = currentMeter().used;
    for (let index = 1; index < 100; index++) {
      placePage(target, source, 0);
    }
    return currentMeter().used - first;
  });
};

it('reads a source configuration once across repeated placements', () => {
  const small = repeatWork(2000);
  const large = repeatWork(8000);
  expect(large).toBeLessThanOrEqual(small + 8192);
});

const each = (size: number): number => {
  const source = manyGroups(size, size);
  const target = createDocument();
  return withDocumentOperation(source, () => {
    for (let index = 0; index < size; index++) {
      placePage(target, source, index);
    }
    return currentMeter().used;
  });
};

it('charges linear work to place every page of a layered source', () => {
  expect(each(96)).toBeLessThanOrEqual(4.2 * each(24));
});

it('updates the target configuration index across draws without rereading its layers', () => {
  const source = manyGroups(20, 20);
  const additionalWork = (size: number): number => {
    const target = manyGroups(size, 1);
    return withDocumentOperation(target, () => {
      append(target, placePage(target, source, 0));
      const first = currentMeter().used;
      for (let index = 1; index < 20; index++) {
        append(target, placePage(target, source, index));
      }
      return currentMeter().used - first;
    });
  };
  expect(additionalWork(8000)).toBeLessThanOrEqual(additionalWork(2000) + 8192);
});

const interleavedWork = (size: number, marks: boolean): number => {
  const source = manyGroups(size, size);
  const target = pdf(
    Array.from({ length: size }, () => ({ content: '', resources: '' })),
    [],
  );
  const limits = { maxProcessedBytes: defaultMaxProcessedBytes(0), maxImageBytes: defaultMaxImageBytes(0) };
  return withOperation([source, target], limits, () => {
    for (let index = 0; index < size; index++) {
      append(target, placePage(target, source, index), index);
      if (marks) {
        target.page(index).appendContent(content => {
          content.path(path => path.rect(pt(1), pt(1), pt(10), pt(10)));
          content.fill('nonzero');
        });
      }
    }
    return currentMeter().used;
  });
};

it('charges linear work for layered draws interleaved with marks', () => {
  const small = interleavedWork(250, true);
  const medium = interleavedWork(500, true);
  const large = interleavedWork(1000, true);
  for (const [interleaved, uninterrupted] of [
    [small, interleavedWork(250, false)],
    [medium, interleavedWork(500, false)],
    [large, interleavedWork(1000, false)],
  ] as const) {
    expect(interleaved).toBeLessThanOrEqual(2 * uninterrupted);
  }
  expect(medium).toBeLessThanOrEqual(2.2 * small);
  expect(large).toBeLessThanOrEqual(2.2 * medium);
}, 20_000);

it.each([
  ['OCProperties', 28, '<</OCGs[20 0 R]/D<</Intent/Design>>>>'],
  ['configuration', 29, '<</Intent/Design>>'],
  ['group', 20, 'null'],
] as const)('rereads the target %s after it changes between draws', (_, number, replacement) => {
  const page = { content: marked('T', word('T', 65)), resources: font + '/Properties<</T 20 0 R>>' };
  const target = pdf([page], [group(20, 'Target'), { number: 28, body: '<</OCGs[20 0 R]/D 29 0 R>>' }, { number: 29, body: '<<>>' }], '/OCProperties 28 0 R');
  const source = pdf([basicPage], layers, config('/OFF[21 0 R]'));
  const form = placePage(target, source, 0);
  append(target, placePage(target, target, 0));
  const ref = { kind: 'reference', objectNumber: number, generation: 0 } as const;
  if (replacement === 'null') {
    target.delete(ref);
  } else {
    const edited = pdf([page], [{ number, body: replacement }]);
    target.set(ref, edited.get(ref));
  }
  const draw = (): void => {
    append(target, form);
  };
  expect(draw).toThrow(UnsupportedFeatureError);
  expect(draw).toThrow(expect.objectContaining({ reason: 'optional-content-conflict' }));
});

const printRepeatingGroup = (groups: number): string => `<</Event/Print/Category[/Print]/OCGs[${'20 0 R '.repeat(groups)}]>>`;

const targetAtEntryLimit = (on: string): LoadedDocument => {
  return pdf(
    [{ content: '', resources: '' }],
    [group(20, 'Target'), { number: 25, body: printRepeatingGroup(498) }, { number: 26, body: printRepeatingGroup(997) }],
    config(`/ON[${on}]/AS[${'25 0 R '.repeat(1000)}26 0 R]`, '20 0 R'),
  );
};

it('checks the merged optional content entry count at the limit and one past it', () => {
  const source = pdf([{ content: marked('A', word('A', 15)), resources: font + '/Properties<</A 20 0 R>>' }], [group(20, 'A')], config('', '20 0 R'));
  // The AS arrays account for 999,996 entries. The target group and its ON entry add two, and the placed group adds two more.
  const at = targetAtEntryLimit('20 0 R');
  append(at, placePage(at, source, 0));
  expect(visible(at)).toBe('A');
  const over = targetAtEntryLimit('20 0 R 20 0 R');
  const form = placePage(over, source, 0);
  const draw = (): void => {
    append(over, form);
  };
  expect(draw).toThrow(ResourceLimitError);
  expect(draw).toThrow(expect.objectContaining({ reason: 'optional-content-entries' }));
  expect(visible(over)).toBe('');
}, 20_000);

// ISO 32000-1:2008, 8.11.2.1 and Tables 100 and 101: a group is an indirect object, so equal dictionaries are distinct groups.
it('places equal source groups with opposite states as two groups', () => {
  const source = pdf([basicPage], [group(20, 'Layer'), group(21, 'Layer')], config('/OFF[20 0 R]'));
  const { document, form } = placement(source);
  expect([visible(source), visible(document), properties(document, separated)]).toStrictEqual([
    'B',
    'B',
    { OCGs: ['Layer', 'Layer+Usage'], D: { ON: ['Layer+Usage'], OFF: ['Layer'], Order: ['Layer', 'Layer+Usage'] } },
  ]);
  expect(form.placement.optionalContent).toStrictEqual({
    groups: [carried(20, 'Layer', 'off', true), carried(21, 'Layer', 'on', true)],
    hidden: 1,
    kept: [],
    alternateConfigurations: 0,
  });
});

it('places the one reached group of equal source groups with opposite states', () => {
  const page = { content: marked('B', word('B', 40)), resources: font + '/Properties<</B 21 0 R>>' };
  const source = pdf([page], [group(20, 'Layer'), group(21, 'Layer')], config('/OFF[20 0 R]'));
  const { document } = placement(source);
  expect([visible(document), properties(document, separated)]).toStrictEqual(['B', { OCGs: ['Layer'], D: { ON: ['Layer'], Order: ['Layer'] } }]);
});

it('places equal source groups that differ only in usage application membership as two groups', () => {
  const source = pdf([basicPage], [group(20, 'Layer'), group(21, 'Layer')], config(usage(21)));
  const { document } = placement(source);
  expect([visible(document), properties(document, separated)]).toStrictEqual([
    'AB',
    {
      OCGs: ['Layer', 'Layer+Usage'],
      D: { ON: ['Layer', 'Layer+Usage'], AS: [{ Event: 'Print', Category: ['Print'], OCGs: ['Layer+Usage'] }], Order: ['Layer', 'Layer+Usage'] },
    },
  ]);
});

it('places a page beside an unreadable listed group it does not reach', () => {
  const source = pdf([basicPage], [...layers, { number: 22, body: '<</Type/OCG' }], config('/OFF[21 0 R]', '20 0 R 21 0 R 22 0 R'));
  const { document } = placement(source);
  expect([visible(document), properties(document)]).toStrictEqual(['A', { OCGs: ['A', 'B'], D: { ON: ['A'], OFF: ['B'], Order: ['A', 'B'] } }]);
});

it('keeps the source order within reached usage and radio groups', () => {
  const source = pdf([basicPage], layers, config('/OFF[21 0 R]/AS[<</Event/Print/Category[/Print]/OCGs[21 0 R 20 0 R]>>]/RBGroups[[21 0 R 20 0 R]]'));
  const { document } = placement(source);
  expect([visible(document), properties(document)]).toStrictEqual([
    'A',
    {
      OCGs: ['A', 'B'],
      D: { ON: ['A'], OFF: ['B'], AS: [{ Event: 'Print', Category: ['Print'], OCGs: ['B', 'A'] }], RBGroups: [['B', 'A']], Order: ['A', 'B'] },
    },
  ]);
});

it('preserves every default and alternate layer state through a packed rewrite of a loaded target', () => {
  const source = pdf([basicPage], layers, config('/OFF[21 0 R]/Locked[21 0 R]'));
  const target = pdf(
    [{ content: marked('T', word('T', 65)), resources: font + '/Properties<</T 20 0 R>>' }],
    [group(20, 'Target')],
    config('/OFF[20 0 R]', '20 0 R', '/Configs[<</BaseState/OFF/ON[20 0 R]>>]'),
  );
  append(target, placePage(target, source, 0));
  const saved = target.save({ objectStreams: 'generate' });
  const packed = loadDocument(saved.chunks);
  expect([packed.structure.sections.map(section => section.kind), visible(packed), properties(packed)]).toStrictEqual([
    ['stream'],
    'A',
    {
      OCGs: ['Target', 'A', 'B'],
      D: { ON: ['A'], OFF: ['B', 'Target'], Locked: ['B'] },
      Configs: [{ BaseState: 'OFF', ON: ['A', 'Target'], OFF: ['B'] }],
    },
  ]);
});

const withConfigs = (count: number): LoadedDocument =>
  pdf(
    [basicPage],
    [...layers, { number: 30, body: `[${'<</Name(Alt)/OFF[20 0 R]>> '.repeat(count)}]` }],
    config('/OFF[21 0 R]', '20 0 R 21 0 R', '/Configs 30 0 R'),
  );

it('refuses an alternate configuration list far past the caps unless the report leaves it out', () => {
  const { copied } = placePage(createDocument(), withConfigs(1), 0).placement;
  const caps = { maxCopiedObjects: copied.objects, maxCopiedBytes: copied.bytes, maxStructureBytes: 64 * 1024 };
  const place = (count: number, options: PlacePageOptions): PdfForm['placement'] => placePage(createDocument(), withConfigs(count), 0, options).placement;
  expect([place(1, caps).optionalContent, placePage(createDocument(), withConfigs(10_000), 0).placement.optionalContent]).toStrictEqual([
    { groups: [carried(20, 'A', 'on', true), carried(21, 'B', 'off', true)], hidden: 1, kept: [], alternateConfigurations: 1 },
    { groups: [carried(20, 'A', 'on', true), carried(21, 'B', 'off', true)], hidden: 1, kept: [], alternateConfigurations: 10_000 },
  ]);
  const refuse = () => place(10_000, caps);
  expect(refuse).toThrow(ResourceLimitError);
  expect(refuse).toThrow(expect.objectContaining({ reason: 'max-structure-bytes' }));
  const skipped = { ...caps, report: { alternateConfigurations: false } };
  expect(place(10_000, skipped)).toStrictEqual(place(1, skipped));
  expect(place(1, skipped).optionalContent).toStrictEqual({ groups: [carried(20, 'A', 'on', true), carried(21, 'B', 'off', true)], hidden: 1, kept: [] });
});

const reachedA = { content: marked('A', word('A', 15)), resources: font + '/Properties<</A 20 0 R>>' };

const mergeAll = (target: Parameters<typeof placePage>[0], source: LoadedDocument, page = 0): PdfForm =>
  placePage(target, source, page, { optionalContent: 'merge-all' });

const placedAll = (source: LoadedDocument, page = 0) => {
  const target = createDocument();
  const form = mergeAll(target, source, page);
  target.addPage({ mediaBox: box }).draw(content => {
    content.form(form, [...matrix]);
  });
  return { document: loadDocument(target.save().chunks), form };
};

// ISO 32000-1:2008, Table 101: a labelled collection and the children array after a group, an item that is no group, an empty collection and a group the Order omits.
const treeGroups = [...layers, group(22, 'C'), group(23, 'D'), group(24, 'E'), { number: 26, body: 'null' }];
const treeOrder = '/Order[[(Template) 20 0 R[21 0 R[<FEFF0049006E> 22 0 R]]] 24 0 R/NotAGroup[(Nothing)/X]]';
const treeSource = (order = treeOrder): LoadedDocument =>
  pdf([basicPage], treeGroups, config(`/OFF[22 0 R]${order}`, '20 0 R 21 0 R 22 0 R 23 0 R 24 0 R 26 0 R'));
// The label of Inner is copied as its UTF-16BE bytes, not decoded.
const projectedTree = [['Template', 'A', ['B', ['\u00FE\u00FF\u0000I\u0000n', 'C']]], 'E'];

it('carries every listed group and the labelled, nested source order into a created target', () => {
  const { document, form } = placedAll(treeSource());
  expect([visible(document), properties(document), form.placement.optionalContent]).toStrictEqual([
    'AB',
    { OCGs: ['A', 'B', 'C', 'D', 'E'], D: { ON: ['A', 'B', 'D', 'E'], OFF: ['C'], Order: projectedTree } },
    {
      groups: [
        carried(20, 'A', 'on', true),
        carried(21, 'B', 'on', true),
        carried(22, 'C', 'off', true),
        carried(23, 'D', 'on', true),
        carried(24, 'E', 'on', true),
      ],
      hidden: 1,
      kept: [],
      alternateConfigurations: 0,
    },
  ]);
});

it('carries the source order after the groups of a loaded target that has an order', () => {
  const target = pdf(
    [{ content: '', resources: '' }],
    [group(20, 'Target')],
    config('/Order[20 0 R]', '20 0 R', '/Configs[<</Order[20 0 R]>><</Name(No order)>>]'),
  );
  append(target, mergeAll(target, treeSource()));
  expect(properties(loadDocument(target.save().chunks))).toStrictEqual({
    OCGs: ['Target', 'A', 'B', 'C', 'D', 'E'],
    D: { Order: ['Target', ...projectedTree], ON: ['A', 'B', 'D', 'E'], OFF: ['C'] },
    Configs: [
      { Order: ['Target', ...projectedTree], ON: ['A', 'B', 'D', 'E'], OFF: ['C'] },
      { Name: 'No order', ON: ['A', 'B', 'D', 'E'], OFF: ['C'] },
    ],
  });
});

it('writes the groups of a loaded target without an order flat before the source order', () => {
  const target = pdf([{ content: '', resources: '' }], [group(20, 'Target'), group(21, 'Other')], config('/OFF[21 0 R]', '20 0 R 21 0 R'));
  append(target, mergeAll(target, treeSource()));
  expect(properties(loadDocument(target.save().chunks))).toStrictEqual({
    OCGs: ['Target', 'Other', 'A', 'B', 'C', 'D', 'E'],
    D: { ON: ['A', 'B', 'D', 'E'], OFF: ['C', 'Other'], Order: ['Target', 'Other', ...projectedTree] },
  });
});

it('lists the carried groups flat when the source has no order', () => {
  const { document } = placedAll(treeSource(''));
  expect(properties(document)).toStrictEqual({
    OCGs: ['A', 'B', 'C', 'D', 'E'],
    D: { ON: ['A', 'B', 'D', 'E'], OFF: ['C'], Order: ['A', 'B', 'C', 'D', 'E'] },
  });
});

// ISO 32000-1:2008, Table 101: a group the Order omits is not presented, so an Order left with no carried group still hides every carried group.
it.each(['/Order[]', '/Order[(Nothing)]'])('writes an empty order into a created target from a source with %s', order => {
  const { document } = placedAll(treeSource(order));
  expect(properties(document)).toStrictEqual({ OCGs: ['A', 'B', 'C', 'D', 'E'], D: { ON: ['A', 'B', 'D', 'E'], OFF: ['C'], Order: [] } });
});

it('lists only its own groups in the order of a loaded target without one when the source order lists no carried group', () => {
  const target = pdf([{ content: '', resources: '' }], [group(20, 'Target')], config('', '20 0 R'));
  append(target, mergeAll(target, treeSource('/Order[(Nothing)]')));
  expect(properties(loadDocument(target.save().chunks))).toStrictEqual({
    OCGs: ['Target', 'A', 'B', 'C', 'D', 'E'],
    D: { ON: ['A', 'B', 'D', 'E'], OFF: ['C'], Order: ['Target'] },
  });
});

it("keeps a group the source order omits out of a loaded target's new order when 'merge' placed every group the order lists", () => {
  const source = pdf([reachedA], layers, config('/Order[20 0 R]'));
  const target = pdf([{ content: '', resources: '' }], [group(20, 'Target')], config('', '20 0 R'));
  append(target, placePage(target, source, 0));
  append(target, mergeAll(target, source));
  expect(properties(loadDocument(target.save().chunks))).toStrictEqual({
    OCGs: ['Target', 'A', 'B'],
    D: { ON: ['B', 'A'], Order: ['Target', 'A'] },
  });
});

// ISO 32000-1:2008, Table 101: a group the Order omits is not presented, so a carried Order that adds no group leaves the layer list as the other forms of the draw make it.
it.each([
  ["'merge' first", true, { OCGs: ['Target', 'A', 'B'], D: { ON: ['A', 'B'] } }],
  ["'merge-all' first", false, { OCGs: ['Target', 'A', 'B'], D: { ON: ['A', 'B'], Order: ['Target', 'A'] } }],
] as const)("writes the order a 'merge-all' form carries into a loaded target only when it adds a group, with %s in one draw", (_, mergeFirst, expected) => {
  const source = pdf([basicPage], layers, config('/Order[20 0 R]'));
  const target = pdf([{ content: '', resources: '' }], [group(20, 'Target')], config('', '20 0 R'));
  const merged = placePage(target, source, 0);
  const all = mergeAll(target, source);
  target.page(0).appendContent(content => {
    for (const form of mergeFirst ? [merged, all] : [all, merged]) {
      content.form(form, [...matrix]);
    }
  });
  expect(properties(loadDocument(target.save().chunks))).toStrictEqual(expected);
});

it('leaves out an order array reached again while it is read', () => {
  const source = pdf(
    [basicPage],
    [...layers, { number: 30, body: '[20 0 R 31 0 R]' }, { number: 31, body: '[(Loop) 21 0 R 30 0 R]' }],
    config('/OFF[21 0 R]/Order 30 0 R'),
  );
  expect(properties(placedAll(source).document)).toStrictEqual({ OCGs: ['A', 'B'], D: { ON: ['A'], OFF: ['B'], Order: ['A', ['Loop', 'B']] } });
});

// ISO 32000-1:2008, Table 101: an array written right after a group holds that group's children.
it('writes the groups of an unlabelled collection in its place rather than as the children of the group before it', () => {
  const source = pdf([basicPage], [...layers, group(22, 'C')], config('/Order[20 0 R/NotAGroup[21 0 R 22 0 R]]', '20 0 R 21 0 R 22 0 R'));
  expect(properties(placedAll(source).document)).toStrictEqual({ OCGs: ['A', 'B', 'C'], D: { ON: ['A', 'B', 'C'], Order: ['A', 'B', 'C'] } });
});

it('places each group once from an order that shares arrays, at the depth limit', () => {
  // Arrays 40 to 70 each list the next twice, so walking the tree as a tree would visit 2^30 arrays; 70 holds A, 32 arrays deep counting the Order.
  const chain = Array.from({ length: 30 }, (_, index) => ({
    number: 40 + index,
    body: `[(L${String(index)}) ${String(41 + index)} 0 R ${String(41 + index)} 0 R]`,
  }));
  const source = pdf(
    [basicPage],
    [...layers, { number: 30, body: '[(Shared) 21 0 R 20 0 R]' }, ...chain, { number: 70, body: '[(Bottom) 20 0 R]' }],
    config('/OFF[21 0 R]/Order[30 0 R 30 0 R 20 0 R 40 0 R]'),
  );
  // A is placed under Shared, so the chain is left with no group and dropped.
  const { document } = placedAll(source);
  expect(properties(document)).toStrictEqual({ OCGs: ['A', 'B'], D: { ON: ['A'], OFF: ['B'], Order: [['Shared', 'B', 'A']] } });
  const deep = pdf([basicPage], [...layers, ...chain, { number: 70, body: '[(Bottom) 20 0 R 21 0 R]' }], config('/OFF[21 0 R]/Order[40 0 R]'));
  const nested = Array.from({ length: 30 }, (_, index) => `L${String(29 - index)}`).reduce<Description>((inner, label) => [label, inner], ['Bottom', 'A', 'B']);
  expect(properties(placedAll(deep).document)).toStrictEqual({ OCGs: ['A', 'B'], D: { ON: ['A'], OFF: ['B'], Order: [nested] } });
}, 20_000);

it('checks the source order entries against the optional content entry limit at the limit and one past it', () => {
  const page = { content: marked('A', word('A', 15)), resources: font + '/Properties<</A 20 0 R>>' };
  // The AS arrays account for 999,996 entries, OCGs for one and ON for the rest; the Order and its one array add three.
  const source = (on: string): LoadedDocument =>
    pdf(
      [page],
      [group(20, 'A'), { number: 25, body: printRepeatingGroup(498) }, { number: 26, body: printRepeatingGroup(997) }],
      config(`/ON[${on}]/AS[${'25 0 R '.repeat(1000)}26 0 R]/Order[[(L) 20 0 R]]`, '20 0 R'),
    );
  const { document } = placedAll(source(''));
  expect(properties(document)).toMatchObject({ D: { Order: [['L', 'A']] } });
  const over = source('20 0 R');
  expect(placePage(createDocument(), over, 0).placement.optionalContent.groups).toStrictEqual([carried(20, 'A', 'on', true)]);
  const place = (): PdfForm => mergeAll(createDocument(), over);
  expect(place).toThrow(ResourceLimitError);
  expect(place).toThrow(expect.objectContaining({ reason: 'optional-content-entries' }));
}, 20_000);

it('changes nothing in a loaded target on a second merge-all placement from the same source', () => {
  const source = treeSource();
  const target = pdf([{ content: '', resources: '' }], [group(20, 'Target')], config('/Order[20 0 R]', '20 0 R'));
  append(target, mergeAll(target, source));
  const first = properties(loadDocument(target.save().chunks));
  const second = mergeAll(target, source);
  append(target, second);
  expect([properties(loadDocument(target.save().chunks)), second.placement.optionalContent.groups.map(entry => entry.added)]).toStrictEqual([
    first,
    [false, false, false, false, false],
  ]);
  expect(first).toMatchObject({ D: { Order: ['Target', ...projectedTree] } });
});

const templateSource = (): LoadedDocument =>
  pdf([reachedA], [...layers, group(22, 'C')], config('/Order[[(Template) 20 0 R[21 0 R]] 22 0 R]', '20 0 R 21 0 R 22 0 R'));

it("lists no group twice after 'merge' then 'merge-all' into a created target", () => {
  const source = templateSource();
  // Both forms register in the one merge the save makes.
  const target = createDocument();
  const merged = placePage(target, source, 0);
  const all = mergeAll(target, source);
  target.addPage({ mediaBox: box }).draw(content => {
    content.form(merged, [...matrix]);
    content.form(all, [...matrix]);
  });
  expect(properties(loadDocument(target.save().chunks))).toStrictEqual({
    OCGs: ['A', 'B', 'C'],
    D: { ON: ['A', 'B', 'C'], Order: ['A', ['Template', 'B'], 'C'] },
  });
});

it("lists no group twice after 'merge' then 'merge-all' into a loaded target", () => {
  const source = templateSource();
  const target = pdf([{ content: '', resources: '' }], [group(20, 'Target')], config('/Order[20 0 R]', '20 0 R'));
  append(target, placePage(target, source, 0));
  append(target, mergeAll(target, source));
  // A, listed flat by the first placement, leaves its place in the tree to its child B.
  expect(properties(loadDocument(target.save().chunks))).toStrictEqual({
    OCGs: ['Target', 'A', 'B', 'C'],
    D: { Order: ['Target', 'A', ['Template', 'B'], 'C'], ON: ['B', 'C', 'A'] },
  });
});

it.each(['merge', 'merge-all'] as const)('selects the version a page without layered content needs with %s in a PDF 1.4 target', optionalContent => {
  const source = pdf([{ content: word('X', 15), resources: font }], layers, config('/OFF[21 0 R]'));
  const target = loadDocument(
    buildPdf(
      [
        {
          xref: 'classic',
          trailer: '/Root 1 0 R',
          objects: [
            { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
            { number: 2, body: '<</Type/Pages/Count 1/Kids[3 0 R]>>' },
            { number: 3, body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 100 100]>>' },
          ],
        },
      ],
      { header: '%PDF-1.4' },
    ).bytes,
  );
  append(target, placePage(target, source, 0, { optionalContent }));
  const saved = target.save();
  const reread = loadDocument(saved.chunks);
  expect([reread.catalog().get(key('Version')), saved.warnings.map(warning => warning.code), properties(reread), visible(reread)]).toStrictEqual(
    optionalContent === 'merge'
      ? [undefined, [], undefined, 'X']
      : [pdfName('1.5'), ['version-raised'], { OCGs: ['A', 'B'], D: { ON: ['A'], OFF: ['B'], Order: ['A', 'B'] } }, 'X'],
  );
});

it("refuses an unreadable listed group under 'merge-all' that 'merge' leaves unread", () => {
  const source = pdf([basicPage], [...layers, { number: 22, body: '<</Type/OCG' }], config('/OFF[21 0 R]', '20 0 R 21 0 R 22 0 R'));
  expect(placePage(createDocument(), source, 0).placement.optionalContent.groups).toStrictEqual([carried(20, 'A', 'on', true), carried(21, 'B', 'off', true)]);
  const place = (): PdfForm => mergeAll(createDocument(), source);
  expect(place).toThrow(UnsupportedFeatureError);
  expect(place).toThrow(expect.objectContaining({ reason: 'optional-content' }));
});

it("leaves out a listed entry that is not a group under 'merge-all'", () => {
  const source = pdf([basicPage], [...layers, { number: 22, body: '<</Type/Foo>>' }], config('/OFF[21 0 R]', '20 0 R 21 0 R 22 0 R'));
  expect(mergeAll(createDocument(), source).placement.optionalContent.groups).toStrictEqual([carried(20, 'A', 'on', true), carried(21, 'B', 'off', true)]);
});

it("reports only the groups the page reaches and copies none when a document places itself under 'merge-all'", () => {
  const page = { content: marked('A', word('A', 15)), resources: font + '/Properties<</A 20 0 R>>' };
  const document = pdf([page, { content: '', resources: '' }], [...layers, group(22, 'C')], config('/OFF[22 0 R]', '20 0 R 21 0 R 22 0 R'));
  const original = document.catalog().get(key('OCProperties'));
  const form = mergeAll(document, document);
  append(document, form, 1);
  expect([form.placement.optionalContent, form.placement.copied.objects, document.catalog().get(key('OCProperties'))]).toStrictEqual([
    { groups: [carried(20, 'A', 'on', false)], hidden: 0, kept: [], alternateConfigurations: 0 },
    2,
    original,
  ]);
});

it("raises no version when a PDF 1.4 document places its own page without layered content under 'merge-all'", () => {
  const document = loadDocument(
    buildPdf(
      [
        {
          xref: 'classic',
          trailer: '/Root 1 0 R',
          objects: [
            { number: 1, body: '<</Type/Catalog/Pages 2 0 R/OCProperties<</OCGs[20 0 R]/D<<>>>>>>' },
            { number: 2, body: '<</Type/Pages/Count 2/Kids[3 0 R 4 0 R]>>' },
            { number: 3, body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 100 100]/Contents 5 0 R>>' },
            { number: 4, body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 100 100]>>' },
            { number: 5, body: streamBody('', '0 0 10 10 re f') },
            group(20, 'A'),
          ],
        },
      ],
      { header: '%PDF-1.4' },
    ).bytes,
  );
  append(document, mergeAll(document, document), 1);
  expect(document.save().warnings.map(warning => warning.code)).toStrictEqual([]);
});

// N collections of the source Order, each labelled by the one indirect string 50 of `length` bytes and holding a group of its own.
const sharedLabelSource = (collections: number, length: number): LoadedDocument => {
  const numbers = Array.from({ length: collections }, (_, index) => 20 + index);
  const order = numbers.map(number => `[50 0 R ${String(number)} 0 R]`).join('');
  return pdf(
    [{ content: word('X', 15), resources: font }],
    [...numbers.map(number => group(number, `G${String(number)}`)), { number: 50, body: `(${'L'.repeat(length)})` }],
    config(`/Order[${order}]`, numbers.map(number => `${String(number)} 0 R`).join(' ')),
  );
};

const sharedLabelStructureBytes = (collections: number, length: number): number =>
  mergeAll(createDocument(), sharedLabelSource(collections, length)).placement.structureBytes;

// The processed bytes of drawing the placement into a loaded target whose default configuration and one of its two alternates have an Order.
const sharedLabelDrawn = (collections: number, length: number): number => {
  const source = sharedLabelSource(collections, length);
  const target = pdf(
    [{ content: '', resources: '' }],
    [group(20, 'Target')],
    config('/Order[20 0 R]', '20 0 R', '/Configs[<</Order[20 0 R]>><</Name(No order)>>]'),
  );
  const form = mergeAll(target, source);
  return withDocumentOperation(target, () => {
    const first = currentMeter().used;
    append(target, form);
    return currentMeter().used - first;
  });
};

const labelGrowth = (measure: (collections: number, length: number) => number): Array<number> =>
  [1, 2, 3].map(collections => measure(collections, 1100) - measure(collections, 100));

it("charges a label shared by several collections once for each collection under 'merge-all'", () => {
  // Adding 1,000 bytes to the label adds them once for the parse of string 50 and once for each collection that reads it, then on the draw once for each collection written into the default configuration and into the alternate that has an Order.
  expect([labelGrowth(sharedLabelStructureBytes), labelGrowth(sharedLabelDrawn)]).toStrictEqual([
    [2000, 3000, 4000],
    [2000, 4000, 6000],
  ]);
});

const square = (content: ContentBuilder): void => {
  content.path(path => path.rect(1, 2, 3, 4));
  content.fill('nonzero');
};
const targets = (form: PdfForm): ReadonlyArray<PdfOptionalContentGroup> => form.placement.optionalContent.groups.map(entry => entry.target);
const hiddenPaints = (document: LoadedDocument, index: number): Array<boolean> => {
  const hidden: Array<boolean> = [];
  walkPaints(document, index, paint => {
    hidden.push(paint.hidden);
    return undefined;
  });
  return hidden;
};
// The object number each name of a page's Properties resources names.
const propertyNumbers = (document: LoadedDocument, index: number): Record<string, number | undefined> =>
  Object.fromEntries(
    [...(dictionaryOf(document.page(index).resources().get(key('Properties')))?.entries() ?? [])].map(([name, value]) => [
      latin1Text(name),
      value.kind === 'reference' ? value.objectNumber : undefined,
    ]),
  );
// The object numbers of the groups OCProperties lists, in its order.
const listedNumbers = (document: LoadedDocument): Array<number | undefined> => {
  const groups = dictionaryOf(document.catalog().get(key('OCProperties')))?.get(key('OCGs'));
  return groups?.kind === 'array' ? groups.items.map(item => (item.kind === 'reference' ? item.objectNumber : undefined)) : [];
};

it('gives one target handle to each target group, the same from every placement that carries it', () => {
  const shared = { content: marked('B', word('B', 40)), resources: font + '/Properties<</B 21 0 R>>' };
  const source = pdf([basicPage, shared], layers, config('/OFF[21 0 R]'));
  const target = createDocument();
  const [a, b] = targets(placePage(target, source, 0));
  const again = targets(placePage(target, source, 0));
  const [onlyB] = targets(placePage(target, source, 1));
  // Two loads of the same bytes save two target groups each, and another target has groups of its own.
  const reloaded = targets(placePage(target, pdf([basicPage, shared], layers, config('/OFF[21 0 R]')), 0));
  const elsewhere = targets(placePage(createDocument(), source, 0));
  const own = [targets(placePage(source, source, 0)), targets(placePage(source, source, 0))];
  expect([a, b]).toStrictEqual([{ kind: 'PdfOptionalContentGroup' }, { kind: 'PdfOptionalContentGroup' }]);
  expect([Object.isFrozen(a), Object.isFrozen(b)]).toStrictEqual([true, true]);
  expect([
    again[0] === a,
    again[1] === b,
    onlyB === b,
    a === b,
    reloaded[0] === a,
    reloaded[1] === b,
    elsewhere[0] === a,
    own[0]?.[0] === own[1]?.[0],
    own[0]?.[1] === own[1]?.[1],
    own[0]?.[0] === own[0]?.[1],
  ]).toStrictEqual([true, true, true, false, false, false, false, true, true, false]);
});

// What the two pages of a created target with groups A and B show: the objects their Properties resources name, those they should name, and which paints optional content hides.
const read = (document: LoadedDocument) => {
  const [groupA, groupB] = listedNumbers(document);
  return {
    configuration: properties(document),
    named: [propertyNumbers(document, 0), propertyNumbers(document, 1)],
    expected: [{ MC0: groupB, MC1: groupA }, { MC0: groupB }],
    hidden: [hiddenPaints(document, 0), hiddenPaints(document, 1)],
    groupA,
  };
};

// ISO 32000-1:2008, 8.11.3.2 and 14.6.2: a BDC with the OC tag names its group through the Properties resources.
it('marks content with a placed group in a created target, before and after its form is drawn, at the object each save writes the group as', () => {
  const source = pdf([basicPage], layers, config('/OFF[21 0 R]'));
  const target = createDocument();
  const form = placePage(target, source, 0);
  const [a, b] = targets(form);
  if (a === undefined || b === undefined) {
    throw new Error('the placement reports no target groups');
  }
  target.addPage({ mediaBox: box }).draw(content => {
    content.optionalContent(b, square);
    content.optionalContent(a, square);
  });
  target.addPage({ mediaBox: box }).draw(content => {
    content.form(form, [...matrix]);
    content.optionalContent(b, square);
  });
  const first = read(loadDocument(target.save().chunks));
  // An object added before the pages moves every page, content and form object, the groups included.
  target.object(pdfDictionary());
  const second = read(loadDocument(target.save().chunks));
  for (const saved of [first, second]) {
    expect(saved.named).toStrictEqual(saved.expected);
    expect([saved.configuration, saved.hidden]).toStrictEqual([
      { OCGs: ['A', 'B'], D: { ON: ['A'], OFF: ['B'], Order: ['A', 'B'] } },
      [
        [true, false],
        [false, true, true],
      ],
    ]);
  }
  expect(second.groupA).not.toBe(first.groupA);
});

// Draws content under the first group of the placement of page 0 of `source`, and not its form, into a new target of the kind given, saved and loaded again; a loaded target draws it twice, and the second draw registers the placement again.
const drawnWithoutForm = (kind: 'created' | 'loaded', source: LoadedDocument): LoadedDocument => {
  if (kind === 'created') {
    const target = createDocument();
    const [a] = targets(placePage(target, source, 0));
    target.addPage({ mediaBox: box }).draw(content => {
      if (a !== undefined) {
        content.optionalContent(a, square);
        content.optionalContent(a, square);
      }
    });
    return loadDocument(target.save().chunks);
  }
  const target = pdf([{ content: '', resources: '' }], [], '');
  const [a] = targets(placePage(target, source, 0));
  for (let draw = 0; draw < 2; draw++) {
    target.page(0).appendContent(content => {
      if (a !== undefined) {
        content.optionalContent(a, square);
      }
    });
  }
  return loadDocument(target.save().chunks);
};

// ISO 32000-1:2008, 8.11.4.3 and 8.11.4.4, Tables 101 and 103: a group drawn without its form keeps the radio button groups and usage applications that placement carries.
it.each(['created', 'loaded'] as const)(
  'registers every group, usage application and radio button group of the placement when its group is drawn in a %s target without the form',
  kind => {
    const source = pdf([basicPage], layers, config('/OFF[21 0 R]/RBGroups[[20 0 R 21 0 R]]/AS[<</Event/Print/Category[/Print]/OCGs[21 0 R]>>]'));
    const saved = drawnWithoutForm(kind, source);
    expect([properties(saved), hiddenPaints(saved, 0)]).toStrictEqual([
      {
        OCGs: ['A', 'B'],
        D: { ON: ['A'], OFF: ['B'], Order: ['A', 'B'], RBGroups: [['A', 'B']], AS: [{ Event: 'Print', Category: ['Print'], OCGs: ['B'] }] },
      },
      [false, false],
    ]);
  },
);

// A one-page loaded target with no optional content, in a file with the header version given.
const blankTarget = (version: string): LoadedDocument =>
  loadDocument(
    buildPdf(
      [
        {
          xref: 'classic',
          trailer: '/Root 1 0 R',
          objects: [
            { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
            { number: 2, body: '<</Type/Pages/Count 1/Kids[3 0 R]>>' },
            { number: 3, body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 100 100]>>' },
          ],
        },
      ],
      { header: `%PDF-${version}` },
    ).bytes,
  );

// ISO 32000-1:2008, Tables 98 and 101: optional content needs PDF 1.5, and a Locked array PDF 1.6, whether the form or only content under one of its groups is drawn.
it.each([
  ['', '1.5'],
  ['/Locked[21 0 R]', '1.6'],
] as const)('raises a PDF 1.4 loaded target to the version the placement needs when only content under its group is drawn (%s)', (locked, expected) => {
  const source = pdf([basicPage], layers, config(`/OFF[21 0 R]${locked}`));
  const target = blankTarget('1.4');
  const [a] = targets(placePage(target, source, 0));
  target.page(0).appendContent(content => {
    if (a !== undefined) {
      content.optionalContent(a, square);
    }
  });
  const saved = target.save();
  const reread = loadDocument(saved.chunks);
  expect([reread.catalog().get(key('Version')), saved.warnings.map(warning => warning.code), hiddenPaints(reread, 0)]).toStrictEqual([
    pdfName(expected),
    ['version-raised'],
    [false],
  ]);
});

it('marks content with its own group in a document placing itself', () => {
  const source = pdf([basicPage], layers, config('/OFF[21 0 R]'));
  const [, b] = targets(placePage(source, source, 0));
  source.page(0).appendContent(content => {
    if (b !== undefined) {
      content.optionalContent(b, square);
    }
  });
  const saved = loadDocument(source.save().chunks);
  expect([propertyNumbers(saved, 0), properties(saved), hiddenPaints(saved, 0)]).toStrictEqual([
    { A: 20, B: 21, MC0: 21 },
    { OCGs: ['A', 'B'], D: { OFF: ['B'] } },
    [false, true, true],
  ]);
});

it('marks content with a placed group in a loaded target, before and after its form is drawn, beside the property names the page has', () => {
  const source = pdf([basicPage], layers, config('/OFF[21 0 R]'));
  const target = pdf([{ content: marked('MC0', word('T', 60)), resources: font + '/Properties<</MC0 30 0 R>>' }], [group(30, 'T')], config('', '30 0 R'));
  const form = placePage(target, source, 0);
  const [a, b] = targets(form);
  if (a === undefined || b === undefined) {
    throw new Error('the placement reports no target groups');
  }
  target.page(0).appendContent(content => {
    content.optionalContent(b, square);
  });
  target.page(0).appendContent(content => {
    content.form(form, [...matrix]);
    content.optionalContent(a, square);
  });
  const saved = loadDocument(target.save().chunks);
  const [, groupA, groupB] = listedNumbers(saved);
  expect([propertyNumbers(saved, 0), properties(saved), hiddenPaints(saved, 0)]).toStrictEqual([
    { MC0: 30, MC1: groupB, MC2: groupA },
    { OCGs: ['T', 'A', 'B'], D: { ON: ['A'], OFF: ['B'] } },
    [false, true, false, true, false],
  ]);
});

it('refuses a placed group handle in a target other than the one it was placed into', () => {
  const source = pdf([basicPage], layers, config('/OFF[21 0 R]'));
  const [foreign] = targets(placePage(createDocument(), source, 0));
  const created = createDocument();
  const [own] = targets(placePage(created, source, 0));
  const loaded = pdf([{ content: '', resources: '' }], [], '');
  const [loadedOwn] = targets(placePage(loaded, source, 0));
  if (foreign === undefined || own === undefined || loadedOwn === undefined) {
    throw new Error('the placement reports no target groups');
  }
  const page = created.addPage({ mediaBox: box });
  page.draw(content => {
    content.optionalContent(own, square);
  });
  loaded.page(0).appendContent(content => {
    content.optionalContent(loadedOwn, square);
  });
  const draws = [
    () => {
      page.draw(content => {
        content.optionalContent(foreign, square);
      });
    },
    () => {
      loaded.page(0).appendContent(content => {
        content.optionalContent(foreign, square);
      });
    },
    () => {
      page.draw(content => {
        content.optionalContent(loadedOwn, square);
      });
    },
  ];
  for (const draw of draws) {
    expect(draw).toThrow(ValidationError);
    expect(draw).toThrow(expect.objectContaining({ reason: 'foreign-optional-content-group' }));
  }
});

// ISO 32000-1:2008, 8.11.4.3: the default configuration's ON and OFF arrays are the target's to change, so a later draw of the form or of content under one of its groups must not register the placement again over the change.
it.each(['form', 'handle'] as const)(
  'keeps the states a loaded target sets after the placement registers when the %s is drawn first and the other next',
  first => {
    const source = pdf([basicPage], layers, config('/OFF[21 0 R]'));
    const target = pdf([{ content: '', resources: '' }], [], '');
    const form = placePage(target, source, 0);
    const [, b] = targets(form);
    if (b === undefined) {
      throw new Error('the placement reports no target groups');
    }
    const draws = {
      form: (): void => {
        append(target, form);
      },
      handle: (): void => {
        target.page(0).appendContent(content => {
          content.optionalContent(b, square);
        });
      },
    };
    draws[first]();
    const groups = dictionaryOf(target.catalog().get(key('OCProperties')))?.get(key('OCGs'));
    if (groups?.kind !== 'array') {
      throw new Error('the first draw registers no groups');
    }
    const catalog = new PdfDictionaryEntries([...target.catalog().entries()]);
    catalog.set(
      key('OCProperties'),
      pdfDictionary(
        new PdfDictionaryEntries([
          [key('OCGs'), groups],
          [key('D'), pdfDictionary(new PdfDictionaryEntries([[key('ON'), groups]]))],
        ]),
      ),
    );
    target.set(pdfReference(1, 0), pdfDictionary(catalog));
    draws[first === 'form' ? 'handle' : 'form']();
    const saved = loadDocument(target.save().chunks);
    expect([properties(saved), hiddenPaints(saved, 0)]).toStrictEqual([{ OCGs: ['A', 'B'], D: { ON: ['A', 'B'] } }, [false, false, false]]);
  },
);

const squareUnder = (content: ContentBuilder, group: PdfOptionalContentGroup | undefined): void => {
  if (group === undefined) {
    throw new Error('the placement reports no target group');
  }
  content.optionalContent(group, square);
};

// ISO 32000-1:2008, 8.11.4.3 and 8.11.4.4, Tables 101 and 103: content under a group that a later placement also carries registers the placement that first prepared it, with the groups, radio button groups and usage applications only that one carries.
it.each(['created', 'loaded'] as const)(
  'registers the optional content of the placement that first prepared a group when content is drawn in a %s target under the handle a later placement reports',
  kind => {
    const onlyB = { content: marked('B', word('B', 40)), resources: font + '/Properties<</B 21 0 R>>' };
    const source = pdf([basicPage, onlyB], layers, config('/OFF[21 0 R]/RBGroups[[20 0 R 21 0 R]]/AS[<</Event/Print/Category[/Print]/OCGs[21 0 R]>>]'));
    let saved: LoadedDocument;
    if (kind === 'created') {
      const target = createDocument();
      placePage(target, source, 0);
      const [b] = targets(placePage(target, source, 1));
      target.addPage({ mediaBox: box }).draw(content => {
        squareUnder(content, b);
      });
      saved = loadDocument(target.save().chunks);
    } else {
      const target = pdf([{ content: '', resources: '' }], [], '');
      placePage(target, source, 0);
      const [b] = targets(placePage(target, source, 1));
      target.page(0).appendContent(content => {
        squareUnder(content, b);
      });
      saved = loadDocument(target.save().chunks);
    }
    expect([properties(saved), hiddenPaints(saved, 0)]).toStrictEqual([
      {
        OCGs: ['A', 'B'],
        D: { ON: ['A'], OFF: ['B'], Order: ['A', 'B'], RBGroups: [['A', 'B']], AS: [{ Event: 'Print', Category: ['Print'], OCGs: ['B'] }] },
      },
      [true],
    ]);
  },
);

// The target handle of the placed group of each name.
const handleNamed = (form: PdfForm, name: string): PdfOptionalContentGroup => {
  const entry = form.placement.optionalContent.groups.find(group => group.name === name);
  if (entry === undefined) {
    throw new Error(`the placement reports no group named ${name}`);
  }
  return entry.target;
};
const drawForm = (target: ReturnType<typeof createDocument>, form: PdfForm): void => {
  target.addPage({ mediaBox: box }).draw(content => {
    content.form(form, [...matrix]);
  });
};

// ISO 32000-1:2008, 8.11.4.3, Table 101: one Order tree lists created and placed groups, and the groups it does not name follow it, created before placed.
it('writes a layer order that names created and placed groups under a label, then the created and the placed groups it does not name', () => {
  const target = createDocument();
  const art = target.optionalContentGroup('Art');
  target.optionalContentGroup('Cut');
  const form = placePage(target, pdf([basicPage], layers, config('/OFF[21 0 R]')), 0);
  target.optionalContentOrder([{ label: 'Print', children: [handleNamed(form, 'B'), art] }]);
  drawForm(target, form);
  expect(properties(loadDocument(target.save().chunks))).toStrictEqual({
    OCGs: ['Art', 'Cut', 'A', 'B'],
    D: { Name: 'Default', ON: ['A', 'Art', 'Cut'], Order: [['Print', 'B', 'Art'], 'Cut', 'A'], RBGroups: [], OFF: ['B'] },
  });
});

it('puts the created groups the layer order does not name before the placed groups it does not name', () => {
  const target = createDocument();
  target.optionalContentGroup('Art');
  target.optionalContentGroup('Cut');
  const form = placePage(target, pdf([basicPage], layers, config('/OFF[21 0 R]')), 0);
  target.optionalContentOrder([handleNamed(form, 'B')]);
  drawForm(target, form);
  expect(properties(loadDocument(target.save().chunks))).toStrictEqual({
    OCGs: ['Art', 'Cut', 'A', 'B'],
    D: { Name: 'Default', ON: ['A', 'Art', 'Cut'], Order: ['B', 'Art', 'Cut', 'A'], RBGroups: [], OFF: ['B'] },
  });
});

it('writes a layer order naming placed groups in a created target whose only groups are placed', () => {
  const target = createDocument();
  const form = placePage(target, pdf([basicPage], layers, config('/OFF[21 0 R]')), 0);
  target.optionalContentOrder([{ label: 'Placed', children: [handleNamed(form, 'B')] }]);
  drawForm(target, form);
  expect(properties(loadDocument(target.save().chunks))).toStrictEqual({
    OCGs: ['A', 'B'],
    D: { ON: ['A'], OFF: ['B'], Order: [['Placed', 'B'], 'A'] },
  });
});

// ISO 32000-1:2008, Table 101: the merge's projection of a carried Order tree keeps its labels and nesting, a group appears once, a collection left with no group is dropped, and the children of a group left out take its place.
it.each([
  ['a group whose children take its place', 'A', ['A', 'Art', ['Template', 'B', ['\u00FE\u00FF\u0000I\u0000n', 'C']], 'E']],
  ['the only group of a collection, which is dropped', 'C', ['C', 'Art', ['Template', 'A', ['B']], 'E']],
  ['a group at the top level', 'E', ['E', 'Art', ['Template', 'A', ['B', ['\u00FE\u00FF\u0000I\u0000n', 'C']]]]],
] as const)('keeps the rest of a merge-all projected order verbatim when the layer order names %s', (_, named, order) => {
  const target = createDocument();
  target.optionalContentGroup('Art');
  const form = mergeAll(target, treeSource());
  target.optionalContentOrder([handleNamed(form, named)]);
  drawForm(target, form);
  expect(properties(loadDocument(target.save().chunks))).toStrictEqual({
    OCGs: ['Art', 'A', 'B', 'C', 'D', 'E'],
    D: { Name: 'Default', ON: ['A', 'B', 'D', 'E', 'Art'], Order: order, RBGroups: [], OFF: ['C'] },
  });
});

// A placed group is written only when its form or content under one of its placement's groups is drawn, so the layer order leaves out a group that is not, the children it names take its place, a group left with no children is written alone and a label is kept.
it('leaves a placed group whose placement is not drawn out of the layer order', () => {
  const target = createDocument();
  target.optionalContentGroup('Art');
  const cut = target.optionalContentGroup('Cut');
  const white = target.optionalContentGroup('White');
  const form = mergeAll(target, treeSource());
  target.optionalContentOrder([
    { group: handleNamed(form, 'B'), children: [cut] },
    { label: 'Proof', children: [handleNamed(form, 'A')] },
    { group: white, children: [handleNamed(form, 'C')] },
  ]);
  target.addPage({ mediaBox: box }).draw(square);
  expect(properties(loadDocument(target.save().chunks))).toStrictEqual({
    OCGs: ['Art', 'Cut', 'White'],
    D: { Name: 'Default', ON: ['Art', 'Cut', 'White'], Order: ['Cut', ['Proof'], 'White', 'Art'], RBGroups: [] },
  });
});

// One handle stands for a group in every placement that carries it, and resolves through the placement that first prepared the group, whichever placement the save registers.
it.each(['form', 'content'] as const)(
  'names a placed group first prepared by a placement that is not drawn, when the %s of a later placement is drawn',
  drawn => {
    const source = pdf([basicPage, reachedA], layers, config('/OFF[21 0 R]'));
    const target = createDocument();
    target.optionalContentGroup('Art');
    placePage(target, source, 1);
    const form = placePage(target, source, 0);
    target.optionalContentOrder([handleNamed(form, 'A')]);
    if (drawn === 'form') {
      drawForm(target, form);
    } else {
      target.addPage({ mediaBox: box }).draw(content => {
        content.optionalContent(handleNamed(form, 'B'), square);
      });
    }
    expect(properties(loadDocument(target.save().chunks))).toStrictEqual({
      OCGs: ['Art', 'A', 'B'],
      D: { Name: 'Default', ON: ['A', 'Art'], Order: ['A', 'Art', 'B'], RBGroups: [], OFF: ['B'] },
    });
  },
);

it.each([
  ['twice at one level', (a: PdfOptionalContentGroup) => [a, { label: 'L', children: [a] }], 'optional-content-order'],
  ['as a parent and as its own child', (a: PdfOptionalContentGroup) => [{ group: a, children: [a] }], 'optional-content-order'],
  ['from another target', (_: PdfOptionalContentGroup, other: PdfOptionalContentGroup) => [other], 'foreign-optional-content-group'],
] as const)('refuses a placed group named %s in the layer order and keeps the earlier order', (_, tree, reason) => {
  const source = pdf([basicPage], layers, config('/OFF[21 0 R]'));
  const target = createDocument();
  const form = placePage(target, source, 0);
  const other = handleNamed(placePage(createDocument(), source, 0), 'A');
  target.optionalContentOrder([handleNamed(form, 'B')]);
  const order = (): void => {
    target.optionalContentOrder(tree(handleNamed(form, 'A'), other));
  };
  expect(order).toThrow(ValidationError);
  expect(order).toThrow(expect.objectContaining({ reason }));
  drawForm(target, form);
  expect(properties(loadDocument(target.save().chunks))).toStrictEqual({ OCGs: ['A', 'B'], D: { ON: ['A'], OFF: ['B'], Order: ['B', 'A'] } });
});
