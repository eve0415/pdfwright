import type { LoadOptions } from '../../document/loadDocument.ts';
import type { TestObject } from '../../testing/pdfBuilder.ts';
import type { OptionalContentGroupEntry, OptionalContentOrderNode } from './listOptionalContent.ts';

import { assert, describe, expect, it } from 'vitest';

import { createBudget } from '../../document/budget.ts';
import { loadDocument } from '../../document/loadDocument.ts';
import { createDocument } from '../../document/pdfDocument.ts';
import { InvalidArgumentError } from '../../error/invalidArgumentError.ts';
import { ResourceLimitError } from '../../error/resourceLimitError.ts';
import { readTextString } from '../../metadata/readTextString.ts';
import { pdfReference } from '../../object/pdfObject.ts';
import { buildPdf, streamBody } from '../../testing/pdfBuilder.ts';
import { walkPaints } from '../paints/walkPaints.ts';

import { listOptionalContent } from './listOptionalContent.ts';

// A one-page file whose catalog holds `catalog`, with `objects` beside the catalog, page tree and page.
const file = (catalog: string, objects: ReadonlyArray<TestObject> = [], options: LoadOptions = {}, header = '%PDF-1.7') =>
  loadDocument(
    buildPdf(
      [
        {
          xref: 'classic',
          objects: [
            { number: 1, body: `<</Type/Catalog/Pages 2 0 R${catalog}>>` },
            { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
            { number: 3, body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 100 100]/Resources<<>>>>' },
            ...objects,
          ],
          trailer: '/Root 1 0 R',
        },
      ],
      { header },
    ).bytes,
    options,
  );

// Groups 10, 11 and 12, named A, B and C, behind OCProperties written from `ocgs` and `defaults`.
const groupObjects = (extra: ReadonlyArray<TestObject> = []): ReadonlyArray<TestObject> => [
  { number: 10, body: '<</Type/OCG/Name(A)>>' },
  { number: 11, body: '<</Type/OCG/Name(B)>>' },
  { number: 12, body: '<</Type/OCG/Name(C)>>' },
  ...extra,
];

const properties = (ocgs: string, defaults: string): string => `/OCProperties<</OCGs[${ocgs}]/D<<${defaults}>>>>`;

const pdfDoc = (text: string) => ({ text, encoding: 'pdfdoc', languages: [], replaced: 0 }) as const;

// A group as the inventory gives it, named by one ASCII letter, with the defaults of a group Table 98 and Table 101 say nothing else about.
const entry = (number: number, letter: string | undefined, fields: Partial<OptionalContentGroupEntry> = {}): OptionalContentGroupEntry => ({
  reference: pdfReference(number, 0),
  name: letter === undefined ? undefined : pdfDoc(letter),
  nameBytes: letter === undefined ? undefined : new TextEncoder().encode(letter),
  defaultState: 'on',
  locked: false,
  intents: ['View'],
  effective: true,
  printState: undefined,
  viewState: undefined,
  namedOn: [],
  paintedOn: [],
  ...fields,
});

const group = (number: number, children: ReadonlyArray<OptionalContentOrderNode> = []): OptionalContentOrderNode => ({
  kind: 'group',
  reference: pdfReference(number, 0),
  children,
});

const collection = (label: string | undefined, children: ReadonlyArray<OptionalContentOrderNode>): OptionalContentOrderNode => ({
  kind: 'collection',
  label: label === undefined ? undefined : pdfDoc(label),
  children,
});

describe('listOptionalContent groups', () => {
  // ISO 32000-1:2008, Table 100: OCGs lists the groups; its order, not the object numbers, is the inventory's.
  it('lists the groups in the order OCGs lists them', () => {
    const document = file(properties('12 0 R 10 0 R 11 0 R', ''), groupObjects());
    expect(listOptionalContent(document)).toStrictEqual({
      groups: [entry(12, 'C'), entry(10, 'A'), entry(11, 'B')],
      order: undefined,
      unlayeredPaintOn: [],
      complete: true,
      warnings: [],
    });
  });

  // 7.9.2.2: UTF-16BE after FE FF, PDFDocEncoding otherwise, where 0x80 is U+2022 and not the C1 control Latin-1 gives.
  it('decodes UTF-16BE and PDFDocEncoding names and gives no name for a missing one', () => {
    const document = file(properties('10 0 R 11 0 R 12 0 R', ''), [
      { number: 10, body: '<</Type/OCG/Name<FEFF0041D83DDE00>>>' },
      { number: 11, body: '<</Type/OCG/Name<8041>>>' },
      { number: 12, body: '<</Type/OCG>>' },
    ]);
    const { groups } = listOptionalContent(document);
    expect(groups).toStrictEqual([
      entry(10, undefined, {
        name: { text: 'A\u{1F600}', encoding: 'utf-16be', languages: [], replaced: 0 },
        nameBytes: Uint8Array.of(0xfe, 0xff, 0x00, 0x41, 0xd8, 0x3d, 0xde, 0x00),
      }),
      entry(11, undefined, { name: pdfDoc('•A'), nameBytes: Uint8Array.of(0x80, 0x41) }),
      entry(12, undefined),
    ]);
    expect(groups.map(({ nameBytes }) => (nameBytes === undefined ? undefined : readTextString(document, nameBytes)))).toStrictEqual(
      groups.map(({ name }) => name),
    );
  });

  // ISO 32000-2:2020, 7.9.2.2 adds UTF-8 after EF BB BF; the version is the later of the header and the catalog Version (ISO 32000-1:2008, 7.5.2, Table 28).
  it.each([
    ['a PDF 1.7 file', '', pdfDoc('ï»¿A')],
    ['a file whose catalog Version is 2.0', '/Version/2.0', { text: 'A', encoding: 'utf8', languages: [], replaced: 0 }],
  ])('decodes a name marked as UTF-8 at the version of %s', (_name, version, name) => {
    const document = file(`${version}${properties('10 0 R', '')}`, [{ number: 10, body: '<</Type/OCG/Name<EFBBBF41>>>' }]);
    const [only] = listOptionalContent(document).groups;
    expect(only?.name).toStrictEqual(name);
    expect(only?.nameBytes === undefined ? undefined : readTextString(document, only.nameBytes)).toStrictEqual(name);
  });

  it('gives a copy of the name bytes that the caller may change', () => {
    const document = file(properties('10 0 R', ''), groupObjects());
    const [first] = listOptionalContent(document).groups;
    first?.nameBytes?.fill(0x5a);
    expect(listOptionalContent(document).groups[0]?.nameBytes).toStrictEqual(Uint8Array.of(0x41));
  });

  // 8.11.4.5: BaseState applies to every group, then ON, then OFF, so a group both list is off; Table 101 allows only ON for BaseState in D, which renderers apply with a warning.
  it.each([
    ['OFF', '/OFF[11 0 R]', ['on', 'off', 'on'], []],
    [
      'BaseState OFF with ON',
      '/BaseState/OFF/ON[10 0 R]',
      ['on', 'off', 'off'],
      [{ code: 'optional-content', detail: 'the default configuration sets BaseState OFF, which is applied' }],
    ],
    ['a group in both ON and OFF', '/ON[10 0 R 11 0 R]/OFF[11 0 R]', ['on', 'off', 'on'], []],
  ] as const)('reads the default state under %s', (_name, defaults, states, warnings) => {
    const inventory = listOptionalContent(file(properties('10 0 R 11 0 R 12 0 R', defaults), groupObjects()));
    expect(inventory).toStrictEqual({
      groups: [entry(10, 'A', { defaultState: states[0] }), entry(11, 'B', { defaultState: states[1] }), entry(12, 'C', { defaultState: states[2] })],
      order: undefined,
      unlayeredPaintOn: [],
      complete: true,
      warnings,
    });
  });

  // Table 101: Locked lists the groups a viewer does not let the user change.
  it('reads which groups Locked lists', () => {
    const inventory = listOptionalContent(file(properties('10 0 R 11 0 R 12 0 R', '/Locked[12 0 R 10 0 R 99 0 R]'), groupObjects()));
    expect(inventory.groups.map(({ locked }) => locked)).toStrictEqual([true, false, true]);
  });

  // Table 98: Intent is a name or an array of names and defaults to View; 8.11.2.3: a group none of whose intents the configuration uses has no effect.
  it('reads the intents of each group and whether the configuration uses one of them', () => {
    const document = file(properties('10 0 R 11 0 R 12 0 R 13 0 R', ''), [
      { number: 10, body: '<</Type/OCG/Name(A)/Intent/Design>>' },
      { number: 11, body: '<</Type/OCG/Name(B)/Intent[/Design/View]>>' },
      { number: 12, body: '<</Type/OCG/Name(C)>>' },
      { number: 13, body: '<</Type/OCG/Name(D)/Intent[/Design]>>' },
    ]);
    expect(listOptionalContent(document).groups).toStrictEqual([
      entry(10, 'A', { intents: ['Design'], effective: false }),
      entry(11, 'B', { intents: ['Design', 'View'] }),
      entry(12, 'C'),
      entry(13, 'D', { intents: ['Design'], effective: false }),
    ]);
  });

  it('reads every group as effective under a configuration Intent of All', () => {
    const document = file(properties('10 0 R', '/Intent/All'), [{ number: 10, body: '<</Type/OCG/Name(A)/Intent/Design>>' }]);
    expect(listOptionalContent(document).groups).toStrictEqual([entry(10, 'A', { intents: ['Design'] })]);
  });

  // Table 102: PrintState and ViewState under the Usage Print and View entries.
  it('reads PrintState and ViewState where present', () => {
    const document = file(properties('10 0 R 11 0 R 12 0 R', ''), [
      { number: 10, body: '<</Type/OCG/Name(A)/Usage<</Print<</PrintState/OFF>>/View<</ViewState/ON>>>>>>' },
      { number: 11, body: '<</Type/OCG/Name(B)/Usage<</Print<</Subtype/Trapping>>/View<</ViewState/OFF>>>>>>' },
      { number: 12, body: '<</Type/OCG/Name(C)/Usage<</Print<</PrintState/ON>>>>>>' },
    ]);
    expect(listOptionalContent(document).groups).toStrictEqual([
      entry(10, 'A', { printState: 'off', viewState: 'on' }),
      entry(11, 'B', { viewState: 'off' }),
      entry(12, 'C', { printState: 'on' }),
    ]);
  });

  it('lists a group OCGs lists twice once and leaves out a free reference', () => {
    const document = loadDocument(
      buildPdf([
        {
          xref: 'classic',
          objects: [
            { number: 1, body: `<</Type/Catalog/Pages 2 0 R${properties('11 0 R 10 0 R 11 0 R 20 0 R', '')}>>` },
            { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
            { number: 3, body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 100 100]/Resources<<>>>>' },
            ...groupObjects(),
          ],
          free: [{ number: 20, generation: 1 }],
          trailer: '/Root 1 0 R',
        },
      ]).bytes,
    );
    expect(listOptionalContent(document)).toStrictEqual({
      groups: [entry(11, 'B'), entry(10, 'A')],
      order: undefined,
      unlayeredPaintOn: [],
      complete: true,
      warnings: [],
    });
  });

  it('leaves out an OCGs entry that is not a group with a warning', () => {
    const document = file(properties('10 0 R 5 20 0 R 21 0 R', '/Order[20 0 R[10 0 R]]'), [
      ...groupObjects(),
      { number: 20, body: '<</Type/OCMD/OCGs[10 0 R]>>' },
      { number: 21, body: '[10 0 R]' },
    ]);
    expect(listOptionalContent(document)).toStrictEqual({
      groups: [entry(10, 'A')],
      order: [collection(undefined, [group(10)])],
      unlayeredPaintOn: [],
      complete: true,
      warnings: [{ code: 'optional-content', detail: 'OCProperties OCGs lists 3 entries that are not an optional content group, which it leaves out' }],
    });
  });

  it('leaves out a group that cannot be read, warns and reports the inventory incomplete', () => {
    const inventory = listOptionalContent(file(properties('10 0 R 13 0 R', ''), [...groupObjects(), { number: 13, body: '<</Type/OCG/Name(D' }]));
    expect(inventory.groups).toStrictEqual([entry(10, 'A')]);
    expect(inventory.complete).toBe(false);
    expect(inventory.warnings.map(({ code }) => code)).toStrictEqual(['content-unreadable']);
  });

  // ISO 32000-1:2008, 8.11.4.2: without OCProperties a document has no optional content.
  it('gives no groups, no order and a complete inventory without OCProperties', () => {
    expect(listOptionalContent(file(''))).toStrictEqual({ groups: [], order: undefined, unlayeredPaintOn: [], complete: true, warnings: [] });
  });

  it('warns when OCProperties is not a dictionary', () => {
    expect(listOptionalContent(file('/OCProperties[10 0 R]', groupObjects()))).toStrictEqual({
      groups: [],
      order: undefined,
      unlayeredPaintOn: [],
      complete: false,
      warnings: [{ code: 'optional-content', detail: 'OCProperties is not a dictionary, so no group state is known and optional content is drawn' }],
    });
  });

  it('reads back the groups a created document writes, in creation order', () => {
    const created = createDocument();
    created.optionalContentGroup('Zinc');
    created.optionalContentGroup('Alpha');
    created.optionalContentGroup('Mid');
    const inventory = listOptionalContent(loadDocument(created.save().toBytes()));
    expect(inventory.groups.map(({ name }) => name?.text)).toStrictEqual(['Zinc', 'Alpha', 'Mid']);
    expect(inventory.order?.map(node => (node.kind === 'group' ? node.reference : undefined))).toStrictEqual(
      inventory.groups.map(({ reference }) => reference),
    );
    expect(inventory.groups.map(({ defaultState, locked }) => [defaultState, locked])).toStrictEqual([
      ['on', false],
      ['on', false],
      ['on', false],
    ]);
  });
});

// Group 10 inside `depth` arrays, the outermost written by the caller.
const nested = (depth: number): string => `${'['.repeat(depth - 1)}10 0 R${']'.repeat(depth - 1)}`;
const nestedTree = (depth: number): ReadonlyArray<OptionalContentOrderNode> => (depth === 1 ? [group(10)] : [collection(undefined, nestedTree(depth - 1))]);

// Arrays 50 onward, each holding the next twice, the last holding groups 10 and 11 and then `last`.
const doubling = (levels: number, last = ''): ReadonlyArray<TestObject> =>
  Array.from({ length: levels }, (_, index) => ({
    number: 50 + index,
    body: index === levels - 1 ? `[10 0 R 11 0 R${last}]` : `[${String(51 + index)} 0 R ${String(51 + index)} 0 R]`,
  }));

// The node lists of `order`, an Order holding one collection whose arrays each hold the next twice, as pairs of the first and second child's lists at each level, and the list at the bottom.
const doubledLists = (order: ReadonlyArray<OptionalContentOrderNode> | undefined, levels: number) => {
  const [top] = order ?? [];
  assert(order?.length === 1 && top?.kind === 'collection');
  const lists = new Set([order]);
  const pairs: Array<readonly [ReadonlyArray<OptionalContentOrderNode>, ReadonlyArray<OptionalContentOrderNode>]> = [];
  let level = top.children;
  lists.add(level);
  for (let index = 0; index < levels - 1; index++) {
    const [first, second] = level;
    assert(level.length === 2 && first?.kind === 'collection' && second?.kind === 'collection');
    pairs.push([first.children, second.children]);
    level = first.children;
    lists.add(level);
  }
  return { lists, pairs, bottom: level };
};

describe('listOptionalContent order', () => {
  // ISO 32000-1:2008, Table 101: an array after a group is its children; a first text-string element labels an array, which then does not nest under a group.
  it('reads labels, children after a group, unlabelled collections, unlisted groups and cycles', () => {
    const document = file(properties('10 0 R 11 0 R 12 0 R', '/Order[10 0 R[11 0 R]20 0 R[12 0 R]13 0 R[10 0 R]11 0 R[(Sub)12 0 R]21 0 R]'), [
      ...groupObjects(),
      { number: 13, body: '<</Type/OCG/Name(Unlisted)>>' },
      { number: 20, body: '[(Inks)11 0 R 12 0 R]' },
      { number: 21, body: '[12 0 R 21 0 R]' },
    ]);
    expect(listOptionalContent(document)).toStrictEqual({
      groups: [entry(10, 'A'), entry(11, 'B'), entry(12, 'C')],
      order: [
        group(10, [group(11)]),
        collection('Inks', [group(11), group(12)]),
        collection(undefined, [group(12)]),
        collection(undefined, [group(10)]),
        group(11),
        collection('Sub', [group(12)]),
        collection(undefined, [group(12)]),
      ],
      unlayeredPaintOn: [],
      complete: true,
      warnings: [{ code: 'optional-content', detail: "the default configuration's Order reaches 1 array again while reading it, which it leaves out" }],
    });
  });

  it('gives undefined for an absent Order and an empty list for an empty one', () => {
    expect(listOptionalContent(file(properties('10 0 R', ''), groupObjects())).order).toBeUndefined();
    expect(listOptionalContent(file(properties('10 0 R', '/Order[]'), groupObjects())).order).toStrictEqual([]);
  });

  it('reads an Order that is not an array as absent, with a warning', () => {
    expect(listOptionalContent(file(properties('10 0 R', '/Order 10 0 R'), groupObjects()))).toStrictEqual({
      groups: [entry(10, 'A')],
      order: undefined,
      unlayeredPaintOn: [],
      complete: true,
      warnings: [{ code: 'optional-content', detail: "the default configuration's Order is not an array, so it is read as absent" }],
    });
  });

  // CWE-674 and CWE-400: the Order array counts 1, and 32 nested arrays are read.
  it('reads an Order of 32 nested arrays and refuses one of 33', () => {
    expect(listOptionalContent(file(properties('10 0 R', `/Order[${nested(32)}]`), groupObjects())).order).toStrictEqual(nestedTree(32));
    const deeper = file(properties('10 0 R', `/Order[${nested(33)}]`), groupObjects());
    expect(() => listOptionalContent(deeper)).toThrow(ResourceLimitError);
    expect(() => listOptionalContent(deeper)).toThrow(expect.objectContaining({ reason: 'optional-content-order-depth' }));
  });

  it('refuses a shared array that nests past the limit only where it is reached again deeper', () => {
    // Object 30 nests 30 arrays: reached at depth 3 it reaches depth 32, and reached at depth 4 depth 33.
    const shared = { number: 30, body: `[${nested(30)}]` };
    const shallow = file(properties('10 0 R', '/Order[30 0 R[30 0 R]]'), [...groupObjects(), shared]);
    expect(() => listOptionalContent(shallow)).not.toThrow();
    const deep = file(properties('10 0 R', '/Order[30 0 R[[30 0 R]]]'), [...groupObjects(), shared]);
    expect(() => listOptionalContent(deep)).toThrow(ResourceLimitError);
    expect(() => listOptionalContent(deep)).toThrow(expect.objectContaining({ reason: 'optional-content-order-depth' }));
  });

  it('shares the node list of an array reached from several places, so that a file of a few kilobytes gives a tree linear in it', () => {
    const { order } = listOptionalContent(file(properties('10 0 R 11 0 R', '/Order[50 0 R]'), [...groupObjects(), ...doubling(18)]));
    const { lists, pairs, bottom } = doubledLists(order, 18);
    for (const [first, second] of pairs) {
      expect(first).toBe(second);
    }
    expect(bottom).toStrictEqual([group(10), group(11)]);
    expect(lists.size).toBe(19);
  });

  it('shares the node lists of arrays that lead back to an array being read, leaving that array out once', () => {
    const inventory = listOptionalContent(file(properties('10 0 R 11 0 R', '/Order[50 0 R]'), [...groupObjects(), ...doubling(18, ' 50 0 R')]));
    const { lists, pairs, bottom } = doubledLists(inventory.order, 18);
    for (const [first, second] of pairs) {
      expect(first).toBe(second);
    }
    expect(bottom).toStrictEqual([group(10), group(11)]);
    expect(lists.size).toBe(19);
    expect(inventory.warnings).toStrictEqual([
      { code: 'optional-content', detail: "the default configuration's Order reaches 1 array again while reading it, which it leaves out" },
    ]);
  });

  it('keeps the cut of a list that leads back to an array being read wherever else the file reaches it', () => {
    // Object 21 is first read inside object 20, where its reference back to 20 is left out; the Order reaching 21 again gets that same list.
    const inventory = listOptionalContent(
      file(properties('10 0 R', '/Order[20 0 R 21 0 R]'), [
        ...groupObjects(),
        { number: 20, body: '[(LA) 21 0 R]' },
        { number: 21, body: '[(LB) 20 0 R 10 0 R]' },
      ]),
    );
    expect(inventory.order).toStrictEqual([collection('LA', [collection('LB', [group(10)])]), collection('LB', [group(10)])]);
    const [outer, second] = inventory.order ?? [];
    const [inner] = outer?.children ?? [];
    expect(second?.children).toBe(inner?.children);
    expect(inventory.warnings).toStrictEqual([
      { code: 'optional-content', detail: "the default configuration's Order reaches 1 array again while reading it, which it leaves out" },
    ]);
  });

  it('charges the entries of a shared array once', () => {
    // 20 levels charge 2 entries for each array, once, where reading each array again at each reach would charge more than the 1,000,000 entries allowed.
    expect(listOptionalContent(file(properties('10 0 R 11 0 R', '/Order[50 0 R]'), [...groupObjects(), ...doubling(20)])).complete).toBe(true);
  });
});

const orderFile = () =>
  file(properties('10 0 R 11 0 R 12 0 R', '/Order[10 0 R 20 0 R]/Locked[11 0 R]'), [...groupObjects(), { number: 20, body: '[(Inks)11 0 R 12 0 R]' }]);

describe('listOptionalContent limits', () => {
  it('passes at a maxProcessedBytes equal to the charge of the catalog read and refuses one byte less', () => {
    const document = orderFile();
    const budget = createBudget([document]);
    budget.run(() => listOptionalContent(document, { pages: [] }));
    expect(budget.processedBytes.spent).toBe(2590);
    expect(() => listOptionalContent(orderFile(), { pages: [], maxProcessedBytes: 2590 })).not.toThrow();
    expect(() => listOptionalContent(orderFile(), { pages: [], maxProcessedBytes: 2589 })).toThrow(ResourceLimitError);
    expect(() => listOptionalContent(orderFile(), { pages: [], maxProcessedBytes: 2589 })).toThrow(expect.objectContaining({ reason: 'max-processed-bytes' }));
  });

  // What the reader keeps counts 192 bytes for each group OCGs lists, the state the configuration keeps and the group the inventory has met.
  it('passes at a maxHeldBytes equal to what the catalog read holds and refuses one byte less', () => {
    expect(listOptionalContent(orderFile(), { pages: [], maxHeldBytes: 1008 })).toStrictEqual(listOptionalContent(orderFile(), { pages: [] }));
    expect(() => listOptionalContent(orderFile(), { pages: [], maxHeldBytes: 1007 })).toThrow(ResourceLimitError);
    expect(() => listOptionalContent(orderFile(), { pages: [], maxHeldBytes: 1007 })).toThrow(expect.objectContaining({ reason: 'max-held-bytes' }));
  });

  it.each([
    ['maxProcessedBytes', -1],
    ['maxProcessedBytes', 1.5],
    ['maxProcessedBytes', '1'],
    ['maxHeldBytes', -1],
    ['maxHeldBytes', Number.MAX_SAFE_INTEGER + 1],
  ])('refuses %s %s', (option, value) => {
    expect(() => listOptionalContent(orderFile(), { [option]: value })).toThrow(InvalidArgumentError);
  });

  it('refuses a copy of a loaded document, which loadDocument did not return', () => {
    expect(() => listOptionalContent({ ...orderFile() })).toThrow(InvalidArgumentError);
    expect(() => listOptionalContent({ ...orderFile() })).toThrow(expect.objectContaining({ argument: 'document' }));
  });
});

const LABEL = 'L'.repeat(100);

// Groups 10 and 11 both named by string 30, of 10 bytes, and an Order of two direct arrays both labelled by string 31, of 100 bytes.
const sharedStringsFile = (options: LoadOptions = {}) =>
  file(
    properties('10 0 R 11 0 R', '/Order[[31 0 R 10 0 R][31 0 R 11 0 R]]'),
    [
      { number: 10, body: '<</Type/OCG/Name 30 0 R>>' },
      { number: 11, body: '<</Type/OCG/Name 30 0 R>>' },
      { number: 30, body: '(Separation)' },
      { number: 31, body: `(${LABEL})` },
    ],
    options,
  );

describe('listOptionalContent shared strings', () => {
  it.each([
    ['the default cache', {}],
    ['no parsed-object cache', { parsedObjectCacheBytes: 0 }],
  ])('gives one name and one label for a string several groups and arrays share, under %s', (_name, options) => {
    const inventory = listOptionalContent(sharedStringsFile(options), { pages: [] });
    expect(inventory).toStrictEqual({
      groups: [
        entry(10, undefined, { name: pdfDoc('Separation'), nameBytes: new TextEncoder().encode('Separation') }),
        entry(11, undefined, { name: pdfDoc('Separation'), nameBytes: new TextEncoder().encode('Separation') }),
      ],
      order: [collection(LABEL, [group(10)]), collection(LABEL, [group(11)])],
      unlayeredPaintOn: [],
      complete: true,
      warnings: [],
    });
    const [first, second] = inventory.groups;
    const [left, right] = inventory.order ?? [];
    expect(first?.name).toBe(second?.name);
    expect(left?.kind === 'collection' ? left.label : undefined).toBe(right?.kind === 'collection' ? right.label : undefined);
    expect(first?.nameBytes).not.toBe(second?.nameBytes);
  });

  // The language escape is removed into `languages` (ISO 32000-1:2008, 7.9.2.2).
  it('freezes a shared name and its languages, so that one group cannot change another group’s name', () => {
    const document = file(properties('10 0 R 11 0 R', ''), [
      { number: 10, body: '<</Type/OCG/Name 30 0 R>>' },
      { number: 11, body: '<</Type/OCG/Name 30 0 R>>' },
      { number: 30, body: '<FEFF001B656E001B0041>' },
    ]);
    const [first, second] = listOptionalContent(document, { pages: [] }).groups;
    assert(first?.name !== undefined);
    expect([Reflect.set(first.name, 'text', 'B'), Reflect.set(first.name.languages, 0, 'fr')]).toStrictEqual([false, false]);
    expect(second?.name).toStrictEqual({ text: 'A', encoding: 'utf-16be', languages: ['en'], replaced: 0 });
  });

  // Each read of a label or a name counts its bytes, a name twice for its copy and its decoding, so that a string shared K times counts K times (CWE-400).
  it.each([
    ['the default cache', {}, 2004],
    ['no parsed-object cache', { parsedObjectCacheBytes: 0 }, 4973],
  ])('charges each read of a shared label and name under %s', (_name, options, expected) => {
    const document = sharedStringsFile(options);
    const budget = createBudget([document]);
    budget.run(() => listOptionalContent(document, { pages: [] }));
    expect(budget.processedBytes.spent).toBe(expected);
    expect(() => listOptionalContent(sharedStringsFile(options), { pages: [], maxProcessedBytes: expected })).not.toThrow();
    expect(() => listOptionalContent(sharedStringsFile(options), { pages: [], maxProcessedBytes: expected - 1 })).toThrow(ResourceLimitError);
    expect(() => listOptionalContent(sharedStringsFile(options), { pages: [], maxProcessedBytes: expected - 1 })).toThrow(
      expect.objectContaining({ reason: 'max-processed-bytes' }),
    );
  });
});

const FILL = '0 0 10 10 re f';
const HELVETICA = '<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>';
// A Type 3 font whose glyph a fills a square in the colour of the text (Table 113, d1).
const TYPE3 =
  '<</Type/Font/Subtype/Type3/FontBBox[0 0 1000 1000]/FontMatrix[0.001 0 0 0.001 0 0]/CharProcs<</a 90 0 R>>/Encoding<</Differences[97/a]>>/FirstChar 97/LastChar 97/Widths[1000]/Resources<<>>>>';
const GLYPH: TestObject = { number: 90, body: streamBody('', `1000 0 0 0 1000 1000 d1 0 0 1000 1000 re f`) };
// Groups 10 to 12 as /A to /C, group 13, which OCGs does not list, as /U, and the membership dictionary 20 as /M.
const NAMES = '/Properties<</A 10 0 R/B 11 0 R/C 12 0 R/U 13 0 R/M 20 0 R>>';

interface PageSpec {
  readonly content: string;
  readonly resources?: string;
  readonly entries?: string;
}

// A file whose OCProperties lists groups 10 A, 11 B and 12 C, with one page for each spec, page i at object 100 + 2i and its content at 101 + 2i, each page's resources holding NAMES besides its own, and `objects` beside.
const pagesFile = (
  pages: ReadonlyArray<PageSpec>,
  { objects = [], defaults = '', ocgs = '10 0 R 11 0 R 12 0 R' }: { objects?: ReadonlyArray<TestObject>; defaults?: string; ocgs?: string } = {},
) =>
  loadDocument(
    buildPdf([
      {
        xref: 'classic',
        objects: [
          { number: 1, body: `<</Type/Catalog/Pages 2 0 R${properties(ocgs, defaults)}>>` },
          { number: 2, body: `<</Type/Pages/Kids[${pages.map((_, index) => `${String(100 + 2 * index)} 0 R`).join(' ')}]/Count ${String(pages.length)}>>` },
          ...pages.flatMap(({ content, resources = '', entries = '' }, index) => [
            {
              number: 100 + 2 * index,
              body: `<</Type/Page/Parent 2 0 R/MediaBox[0 0 100 100]/Resources<<${NAMES}${resources}>>/Contents ${String(101 + 2 * index)} 0 R${entries}>>`,
            },
            { number: 101 + 2 * index, body: streamBody('', content) },
          ]),
          ...groupObjects([{ number: 13, body: '<</Type/OCG/Name(U)>>' }]),
          ...objects,
        ],
        trailer: '/Root 1 0 R',
      },
    ]).bytes,
  );

// Each group's name with the pages that name it and those on which it paints, and the pages with paint outside any group.
const pageFields = (inventory: ReturnType<typeof listOptionalContent>) => ({
  groups: inventory.groups.map(({ name, namedOn, paintedOn }) => [name?.text, namedOn, paintedOn]),
  unlayered: inventory.unlayeredPaintOn,
});

// Shows `glyph`, a by default, in `font` and render mode `mode` inside a sequence that optional content group `group` marks.
const show = (group: string, font: string, mode: number, glyph = 'a') => `/OC /${group} BDC BT /${font} 12 Tf ${String(mode)} Tr (${glyph}) Tj ET EMC`;

// The page fields of the annotation file, with groups B and C named and painted on the pages given.
const used = (b: ReadonlyArray<number>, c: ReadonlyArray<number>) => ({
  groups: [
    ['A', [], []],
    ['B', b, b],
    ['C', c, c],
  ],
  unlayered: [],
});

// A coloured tiling pattern whose cell's content is `content`.
const tilingCell = (number: number, content: string): TestObject => ({
  number,
  body: streamBody('/PatternType 1/PaintType 1/TilingType 1/BBox[0 0 5 5]/XStep 5/YStep 5/Resources<<>>', content),
});

// The warning codes of a file whose OCGs lists one entry that is not a group and whose page draws `missing` XObjects that are not defined, each at an offset of its own.
const warningCodes = (missing: number) =>
  listOptionalContent(pagesFile([{ content: '/X Do '.repeat(missing) }], { ocgs: '10 0 R 0' })).warnings.map(({ code }) => code);

// A file of `groups` groups, from object 1000, that OCProperties OCGs lists and membership dictionary 20 lists, and `pages` pages whose content fills three times inside a sequence under the dictionary.
const sharedListPages = (groups: number, pages: number) => {
  const references = Array.from({ length: groups }, (_, index) => `${String(1000 + index)} 0 R`).join(' ');
  return loadDocument(
    buildPdf([
      {
        xref: 'classic',
        objects: [
          { number: 1, body: `<</Type/Catalog/Pages 2 0 R${properties(references, '')}>>` },
          {
            number: 2,
            body: `<</Type/Pages/Kids[${Array.from({ length: pages }, (_, index) => `${String(100 + 2 * index)} 0 R`).join(' ')}]/Count ${String(pages)}>>`,
          },
          ...Array.from({ length: pages }, (_, index) => [
            {
              number: 100 + 2 * index,
              body: `<</Type/Page/Parent 2 0 R/MediaBox[0 0 100 100]/Resources<</Properties<</M 20 0 R>>>>/Contents ${String(101 + 2 * index)} 0 R>>`,
            },
            { number: 101 + 2 * index, body: streamBody('', `/OC /M BDC ${FILL} EMC `.repeat(3)) },
          ]).flat(),
          { number: 20, body: `<</Type/OCMD/OCGs[${references}]>>` },
          ...Array.from({ length: groups }, (_, index) => ({ number: 1000 + index, body: '<</Type/OCG/Name(G)>>' })),
        ],
        trailer: '/Root 1 0 R',
      },
    ]).bytes,
  );
};

// The indexes from 0 to `length` - 1.
const range = (length: number) => Array.from({ length }, (_, index) => index);

// Two pages, each filling under one group.
const twoGroupPages = () => pagesFile([{ content: `/OC /A BDC ${FILL} EMC` }, { content: `/OC /C BDC ${FILL} EMC` }]);

describe('listOptionalContent pages', () => {
  it('reports each group on the pages that name and paint it, in catalog order, and the pages with paint outside any group', () => {
    const document = pagesFile([{ content: `/OC /B BDC ${FILL} EMC /OC /A BDC ${FILL} EMC` }, { content: FILL }, { content: `/OC /B BDC ${FILL} EMC` }]);
    const inventory = listOptionalContent(document);
    expect(pageFields(inventory)).toStrictEqual({
      groups: [
        ['A', [0], [0]],
        ['B', [0, 2], [0, 2]],
        ['C', [], []],
      ],
      unlayered: [1],
    });
    expect(inventory.complete).toBe(true);
    expect(inventory.groups.filter(({ namedOn }) => namedOn.includes(0)).map(({ name }) => name?.text)).toStrictEqual(['A', 'B']);
    expect(pageFields(listOptionalContent(document, { pages: [2, 1, 2] }))).toStrictEqual({
      groups: [
        ['A', [], []],
        ['B', [2], [2]],
        ['C', [], []],
      ],
      unlayered: [1],
    });
    // A selection out of order and with a repeat still gives each list ascending and distinct.
    expect(pageFields(listOptionalContent(document, { pages: [2, 0, 1, 1] }))).toStrictEqual({
      groups: [
        ['A', [0], [0]],
        ['B', [0, 2], [0, 2]],
        ['C', [], []],
      ],
      unlayered: [1],
    });
  });

  // ISO 32000-1:2008, 8.11.3.3: a form's or image's OC entry applies to what it draws.
  it('reports groups that a form and an image OC entry name', () => {
    const objects: ReadonlyArray<TestObject> = [
      { number: 30, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 100 100]/OC 11 0 R/Resources<<>>', FILL) },
      { number: 31, body: streamBody('/Type/XObject/Subtype/Image/Width 1/Height 1/ColorSpace/DeviceGray/BitsPerComponent 8/OC 12 0 R', '\u0000') },
    ];
    expect(pageFields(listOptionalContent(pagesFile([{ content: '/F Do /Im Do', resources: '/XObject<</F 30 0 R/Im 31 0 R>>' }], { objects })))).toStrictEqual({
      groups: [
        ['A', [], []],
        ['B', [0], [0]],
        ['C', [0], [0]],
      ],
      unlayered: [],
    });
  });

  // Table 99: a membership dictionary's visibility is a function of every group OCGs lists, whatever the policy, so each group takes part in its content's visibility, also where the content shows only when the group is off.
  it.each(['AllOn', 'AnyOn', 'AnyOff', 'AllOff'])('reports every group a membership dictionary with policy %s lists', policy => {
    const objects = [{ number: 20, body: `<</Type/OCMD/OCGs[10 0 R 12 0 R]/P/${policy}>>` }];
    expect(pageFields(listOptionalContent(pagesFile([{ content: `/OC /M BDC ${FILL} EMC` }], { objects })))).toStrictEqual({
      groups: [
        ['A', [0], [0]],
        ['B', [], []],
        ['C', [0], [0]],
      ],
      unlayered: [],
    });
  });

  // Table 99, NOTE 2: a valid VE is used in preference to OCGs; under AllOff and Not the content shows only when the groups are off, which the default configuration does not do here.
  it.each([
    [
      'an AllOff policy',
      '<</Type/OCMD/OCGs[10 0 R]/P/AllOff>>',
      [
        ['A', [0], [0]],
        ['B', [], []],
        ['C', [], []],
      ],
    ],
    [
      'a visibility expression with Not, whose OCGs it ignores',
      '<</Type/OCMD/OCGs[12 0 R]/VE[/Not 10 0 R]>>',
      [
        ['A', [0], [0]],
        ['B', [], []],
        ['C', [], []],
      ],
    ],
  ])('reports a group as painted under %s, where the content it paints is hidden while the group is on', (_name, membership, groups) => {
    const document = pagesFile([{ content: `/OC /M BDC ${FILL} EMC` }], { objects: [{ number: 20, body: membership }] });
    expect(pageFields(listOptionalContent(document))).toStrictEqual({ groups, unlayered: [] });
    const hidden: Array<boolean> = [];
    walkPaints(document, 0, paint => {
      hidden.push(paint.hidden);
      return undefined;
    });
    expect(hidden).toStrictEqual([true]);
  });

  // 9.3.6, Table 106: modes 3 and 7 paint no glyph, except that only mode 3 affects text in a Type 3 font.
  it('reads text in mode 3 and other text in mode 7 as unpainted, and text in mode 0 and Type 3 text in mode 7 as painted', () => {
    const resources = `/Font<</H ${HELVETICA}/T 91 0 R>>`;
    const objects = [GLYPH, { number: 91, body: TYPE3 }];
    expect(
      pageFields(listOptionalContent(pagesFile([{ content: `${show('A', 'H', 3)} ${show('B', 'H', 0)} ${show('C', 'H', 7)}`, resources }], { objects }))),
    ).toStrictEqual({
      groups: [
        ['A', [0], []],
        ['B', [0], [0]],
        ['C', [0], []],
      ],
      unlayered: [],
    });
    expect(pageFields(listOptionalContent(pagesFile([{ content: `${show('A', 'T', 7)} ${show('B', 'T', 3)}`, resources }], { objects })))).toStrictEqual({
      groups: [
        ['A', [0], [0]],
        ['B', [0], []],
        ['C', [], []],
      ],
      unlayered: [],
    });
  });

  // 9.6.5, Table 113: a Type 3 glyph is painted by its procedure, and 8.5.4: a path that only clips paints nothing; a glyph without a procedure, and a paint in a procedure that begins with neither d0 nor d1, are reported as walkPaints reports them, paints whose colour is not known.
  it('reads Type 3 text by what its glyph procedure paints, and a glyph without a procedure as painted', () => {
    const font =
      '<</Type/Font/Subtype/Type3/FontBBox[0 0 1000 1000]/FontMatrix[0.001 0 0 0.001 0 0]/CharProcs<</a 90 0 R/b 93 0 R/d 94 0 R/e 95 0 R>>/Encoding<</Differences[97/a/b/c/d/e]>>/FirstChar 97/LastChar 101/Widths[1000 1000 1000 1000 1000]/Resources<<>>>>';
    const objects = [
      GLYPH,
      { number: 92, body: font },
      { number: 93, body: streamBody('', '1000 0 0 0 1000 1000 d1') },
      { number: 94, body: streamBody('', '1000 0 0 0 1000 1000 d1 0 0 1000 1000 re W n') },
      { number: 95, body: streamBody('', '0 0 1000 1000 re f') },
    ];
    const read = (content: string) => pageFields(listOptionalContent(pagesFile([{ content, resources: '/Font<</E 92 0 R>>' }], { objects })));
    expect(read(`${show('A', 'E', 0, 'b')} ${show('B', 'E', 0, 'c')} ${show('C', 'E', 0)}`)).toStrictEqual({
      groups: [
        ['A', [0], []],
        ['B', [0], [0]],
        ['C', [0], [0]],
      ],
      unlayered: [],
    });
    expect(read(`${show('A', 'E', 0, 'd')} ${show('B', 'E', 0, 'e')}`)).toStrictEqual({
      groups: [
        ['A', [0], []],
        ['B', [0], [0]],
        ['C', [], []],
      ],
      unlayered: [],
    });
  });

  // 11.3.3: at source alpha 0 the result is the backdrop, whatever paints the glyph; the font has no procedure for its glyph.
  it('reads Type 3 text without a glyph procedure at alpha 0 as unpainted and at alpha 0.001 as painted', () => {
    const resources = `/Font<</E 92 0 R>>/ExtGState<</Z<</ca 0/CA 0>>/S<</ca 0.001/CA 0.001>>>>`;
    const content = `q /Z gs ${show('A', 'E', 0)} Q q /S gs ${show('B', 'E', 0)} Q`;
    const objects = [{ number: 92, body: TYPE3.replace('/a 90 0 R', '') }];
    expect(pageFields(listOptionalContent(pagesFile([{ content, resources }], { objects })))).toStrictEqual({
      groups: [
        ['A', [0], []],
        ['B', [0], [0]],
        ['C', [], []],
      ],
      unlayered: [],
    });
  });

  // 9.6.5, Table 113: a d1 glyph's shape is painted in the colour of the text, its fill colour, whichever operator paints it in the procedure.
  it('judges the stroke of a d1 glyph by the fill colour of its text', () => {
    const objects = [
      { number: 90, body: streamBody('', '1000 0 0 0 1000 1000 d1 100 w 100 100 500 500 re S') },
      { number: 91, body: TYPE3 },
    ];
    const content = `q /Pattern cs ${show('A', 'T', 0)} Q q /Pattern CS ${show('B', 'T', 0)} Q`;
    expect(pageFields(listOptionalContent(pagesFile([{ content, resources: '/Font<</T 91 0 R>>' }], { objects })))).toStrictEqual({
      groups: [
        ['A', [0], []],
        ['B', [0], [0]],
        ['C', [], []],
      ],
      unlayered: [],
    });
  });

  // 8.5.3, Table 59: n ends a path without filling or stroking it, also after W.
  it('reads a group around a path that only clips, or around nothing, as named but unpainted', () => {
    expect(pageFields(listOptionalContent(pagesFile([{ content: `/OC /A BDC 0 0 10 10 re W n EMC /OC /B BDC EMC /OC /C BDC ${FILL} EMC` }])))).toStrictEqual({
      groups: [
        ['A', [0], []],
        ['B', [0], []],
        ['C', [0], [0]],
      ],
      unlayered: [],
    });
  });

  // ISO 32000-1:2008, 8.11.3.2 and 8.11.3.3: each sequence and each form OC entry naming membership dictionary 20 names and paints under its groups A and B, however many name it on a page.
  it('reports the groups of a list that several sequences and a form name on a page once for each page', () => {
    const objects: ReadonlyArray<TestObject> = [
      { number: 20, body: '<</Type/OCMD/OCGs[10 0 R 11 0 R]>>' },
      { number: 30, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 100 100]/OC 20 0 R/Resources<<>>', FILL) },
    ];
    const form = '/XObject<</F 30 0 R>>';
    const document = pagesFile(
      [
        { content: `/OC /M BDC ${FILL} EMC /OC /M BDC ${FILL} EMC /OC /M BDC EMC ${FILL}` },
        // The form's paint is under no sequence, and its list was merged for the sequence before it, so only the list's groups keep it layered.
        { content: `/OC /M BDC ${FILL} EMC /F Do`, resources: form },
        { content: '/OC /C BDC EMC /OC /M BDC EMC /OC /M BDC EMC' },
        { content: `/OC /B BDC /OC /M BDC ${FILL} EMC ${FILL} EMC` },
        { content: '/F Do /F Do', resources: form },
      ],
      { objects },
    );
    expect(pageFields(listOptionalContent(document))).toStrictEqual({
      groups: [
        ['A', [0, 1, 2, 3, 4], [0, 1, 3, 4]],
        ['B', [0, 1, 2, 3, 4], [0, 1, 3, 4]],
        ['C', [2], []],
      ],
      unlayered: [0],
    });
  });

  // 8.6.8, Table 74: a Pattern space's initial colour paints nothing; 8.7.3.1: a tiling pattern paints its cell.
  it('reads a fill with no pattern chosen as unpainted and a tiling pattern fill by what its cell paints', () => {
    const resources = '/Pattern<</P 50 0 R/E 51 0 R>>';
    const content = `/OC /A BDC /Pattern cs ${FILL} EMC /OC /B BDC /Pattern cs /P scn ${FILL} EMC /OC /C BDC /Pattern cs /E scn ${FILL} EMC`;
    expect(
      pageFields(listOptionalContent(pagesFile([{ content, resources }], { objects: [tilingCell(50, `1 0 0 rg ${FILL}`), tilingCell(51, '0 0 5 5 re n')] }))),
    ).toStrictEqual({
      groups: [
        ['A', [0], []],
        ['B', [0], [0]],
        ['C', [0], []],
      ],
      unlayered: [],
    });
  });

  // 8.5.3, Table 60: B fills and then strokes, so the stroke marks the page where the fill, with no pattern chosen, does not.
  it('reads a fill and stroke by either of its colours', () => {
    const content = '/Pattern cs /OC /A BDC 0 0 10 10 re B EMC /Pattern CS /OC /B BDC 0 0 10 10 re B EMC';
    expect(pageFields(listOptionalContent(pagesFile([{ content }])))).toStrictEqual({
      groups: [
        ['A', [0], [0]],
        ['B', [0], []],
        ['C', [], []],
      ],
      unlayered: [],
    });
  });

  // 11.3.3: at source alpha 0 the result is the backdrop.
  it('reads a fill at alpha 0 as unpainted and one at alpha 0.001 as painted', () => {
    const resources = '/ExtGState<</Z<</ca 0>>/S<</ca 0.001>>>>';
    expect(
      pageFields(listOptionalContent(pagesFile([{ content: `q /OC /A BDC /Z gs ${FILL} EMC Q q /OC /B BDC /S gs ${FILL} EMC Q`, resources }]))),
    ).toStrictEqual({
      groups: [
        ['A', [0], []],
        ['B', [0], [0]],
        ['C', [], []],
      ],
      unlayered: [],
    });
  });

  it('reads an image at alpha 0 as painted and one in a transparency group drawn at alpha 0 as unpainted', () => {
    const objects: ReadonlyArray<TestObject> = [
      { number: 30, body: streamBody('/Type/XObject/Subtype/Image/Width 1/Height 1/ColorSpace/DeviceGray/BitsPerComponent 8', '\u0000') },
      { number: 31, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 100 100]/Group<</S/Transparency>>/Resources<</XObject<</Im 30 0 R>>>>', '/Im Do') },
    ];
    const resources = '/ExtGState<</Z<</ca 0>>>>/XObject<</Im 30 0 R/G 31 0 R>>';
    expect(
      pageFields(listOptionalContent(pagesFile([{ content: 'q /Z gs /OC /A BDC /Im Do EMC /OC /B BDC /G Do EMC Q', resources }], { objects }))),
    ).toStrictEqual({
      groups: [
        ['A', [0], [0]],
        ['B', [0], []],
        ['C', [], []],
      ],
      unlayered: [],
    });
  });

  it('reads a group that the default configuration turns off as painted', () => {
    const document = pagesFile([{ content: `/OC /A BDC ${FILL} EMC` }], { defaults: '/OFF[10 0 R]' });
    const inventory = listOptionalContent(document);
    expect(inventory.groups[0]?.defaultState).toBe('off');
    expect(pageFields(inventory).groups[0]).toStrictEqual(['A', [0], [0]]);
  });

  // 8.11.3.2 makes optional content only of a named Properties resource; 8.11.2.3 and Table 100 give a group of an unused intent, and one OCGs does not list, no effect.
  it('reads paint under a group OCGs does not list, an inline property list and a group of an unused intent as unlayered', () => {
    const document = pagesFile(
      [
        { content: `/OC /U BDC ${FILL} EMC` },
        { content: `/OC <</Type/OCG/Name(I)>> BDC ${FILL} EMC` },
        { content: `/OC /D BDC ${FILL} EMC`, resources: '/Properties<</D 14 0 R>>' },
        { content: `/OC /A BDC ${FILL} EMC /OC /D BDC EMC`, resources: '/Properties<</A 10 0 R/D 14 0 R>>' },
      ],
      { ocgs: '10 0 R 14 0 R', objects: [{ number: 14, body: '<</Type/OCG/Name(D)/Intent/Design>>' }] },
    );
    expect(pageFields(listOptionalContent(document))).toStrictEqual({
      groups: [
        ['A', [3], [3]],
        ['D', [], []],
      ],
      unlayered: [0, 1, 2],
    });
  });

  // 12.5.3, Table 165: flag 4 prints the annotation; 8.11.3.3: its OC entry applies to its appearance.
  it('reports a group a printable annotation names by default, every annotation with all and none with none', () => {
    const objects: ReadonlyArray<TestObject> = [
      { number: 40, body: '<</Type/Annot/Subtype/Square/Rect[0 0 10 10]/F 4/OC 11 0 R/AP<</N 42 0 R>>>>' },
      { number: 41, body: '<</Type/Annot/Subtype/Square/Rect[0 0 10 10]/F 0/OC 12 0 R/AP<</N 42 0 R>>>>' },
      { number: 42, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 10 10]/Resources<<>>', FILL) },
    ];
    const document = pagesFile([{ content: '', entries: '/Annots[40 0 R 41 0 R]' }], { objects });
    const annotated = (annotations?: 'printable' | 'none' | 'all') =>
      pageFields(listOptionalContent(document, annotations === undefined ? {} : { annotations }));
    expect(annotated()).toStrictEqual(used([0], []));
    expect(annotated('printable')).toStrictEqual(used([0], []));
    expect(annotated('all')).toStrictEqual(used([0], [0]));
    expect(annotated('none')).toStrictEqual(used([], []));
  });

  it('counts every draw of a form against maxOperations', () => {
    const objects = [{ number: 30, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 100 100]/Resources<<>>', FILL) }];
    // BDC, three Do operations and EMC, and the re and f of each of the three draws.
    const document = pagesFile([{ content: '/OC /A BDC /F Do /F Do /F Do EMC', resources: '/XObject<</F 30 0 R>>' }], { objects });
    expect(pageFields(listOptionalContent(document, { maxOperations: 11 })).groups[0]).toStrictEqual(['A', [0], [0]]);
    expect(() => listOptionalContent(document, { maxOperations: 10 })).toThrow(ResourceLimitError);
    expect(() => listOptionalContent(document, { maxOperations: 10 })).toThrow(expect.objectContaining({ reason: 'max-operations' }));
  });

  it('reads no page content with an empty pages', () => {
    const document = loadDocument(
      buildPdf([
        {
          xref: 'classic',
          objects: [
            { number: 1, body: `<</Type/Catalog/Pages 2 0 R${properties('10 0 R', '')}>>` },
            { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
            { number: 3, body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 100 100]/Resources<<>>/Contents 4 0 R>>' },
            { number: 4, body: '<</Length 5' },
            ...groupObjects(),
          ],
          trailer: '/Root 1 0 R',
        },
      ]).bytes,
    );
    expect(listOptionalContent(document, { pages: [] })).toStrictEqual({
      groups: [entry(10, 'A')],
      order: undefined,
      unlayeredPaintOn: [],
      complete: true,
      warnings: [],
    });
    const walked = listOptionalContent(document);
    expect(walked.complete).toBe(false);
    expect(walked.warnings.map(({ code, detail }) => [code, detail.startsWith('page 0: ')])).toStrictEqual([['content-unreadable', true]]);
  });

  it('passes at a maxProcessedBytes equal to the charge of the catalog read and every page walk and refuses one byte less', () => {
    const objects = [{ number: 20, body: '<</Type/OCMD/OCGs[10 0 R 11 0 R]>>' }];
    const make = () => pagesFile([{ content: `/OC /M BDC ${FILL} EMC` }, { content: `/OC /C BDC ${FILL} EMC` }], { objects });
    const document = make();
    const budget = createBudget([document]);
    budget.run(() => listOptionalContent(document));
    expect(budget.processedBytes.spent).toBe(3885);
    expect(() => listOptionalContent(make(), { maxProcessedBytes: 3885 })).not.toThrow();
    expect(() => listOptionalContent(make(), { maxProcessedBytes: 3884 })).toThrow(ResourceLimitError);
    expect(() => listOptionalContent(make(), { maxProcessedBytes: 3884 })).toThrow(expect.objectContaining({ reason: 'max-processed-bytes' }));
    // The catalog read alone fits.
    expect(() => listOptionalContent(make(), { pages: [], maxProcessedBytes: 3884 })).not.toThrow();
  });

  // The walk reads OCProperties OCGs and the membership dictionary's OCGs, 2 x 5,000 entries, and merges the dictionary's 5,000 groups into the groups each page names and into those it paints once, 2 x 5,000 entries for each of 99 pages, however many sequences on the page open it: 1,000,000 entries.
  it('counts the groups merged for each page against the 1,000,000 entries of optional-content-entries, once for each list on a page', () => {
    const pages = range(99);
    const inventory = listOptionalContent(sharedListPages(5000, 100), { pages });
    expect(inventory.groups.map(({ namedOn, paintedOn }) => [namedOn, paintedOn])).toStrictEqual(range(5000).map(() => [pages, pages]));
    expect(inventory.unlayeredPaintOn).toStrictEqual([]);
    expect(() => listOptionalContent(sharedListPages(5000, 100))).toThrow(ResourceLimitError);
    expect(() => listOptionalContent(sharedListPages(5000, 100))).toThrow(expect.objectContaining({ reason: 'optional-content-entries' }));
    expect(() => listOptionalContent(sharedListPages(5001, 99))).toThrow(ResourceLimitError);
    expect(() => listOptionalContent(sharedListPages(5001, 99))).toThrow(expect.objectContaining({ reason: 'optional-content-entries' }));
  });

  it('passes at a maxHeldBytes equal to what the catalog read and the page walks hold and refuses one byte less', () => {
    expect(listOptionalContent(twoGroupPages(), { maxHeldBytes: 3467 })).toStrictEqual(listOptionalContent(twoGroupPages()));
    expect(() => listOptionalContent(twoGroupPages(), { maxHeldBytes: 3466 })).toThrow(ResourceLimitError);
    expect(() => listOptionalContent(twoGroupPages(), { maxHeldBytes: 3466 })).toThrow(expect.objectContaining({ reason: 'max-held-bytes' }));
    // The catalog read alone fits.
    expect(() => listOptionalContent(twoGroupPages(), { pages: [], maxHeldBytes: 3466 })).not.toThrow();
  });

  it.each([
    [
      "a form's OC entry",
      { content: '/F Do', resources: '/XObject<</F 30 0 R>>' },
      [
        { number: 30, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 100 100]/OC 20 0 R/Resources<<>>', FILL) },
        { number: 20, body: '<</Type/OCMD/OCGs[10 0 R' },
      ],
    ],
    [
      "a form's OC entry written in place",
      { content: '/F Do', resources: '/XObject<</F 30 0 R>>' },
      [
        { number: 30, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 100 100]/OC <</Type/OCMD/OCGs 20 0 R>>/Resources<<>>', FILL) },
        { number: 20, body: '[10 0 R' },
      ],
    ],
    [
      "a membership dictionary's visibility expression",
      { content: `/OC /M BDC ${FILL} EMC` },
      [
        { number: 20, body: '<</Type/OCMD/VE[/And 10 0 R 21 0 R]>>' },
        { number: 21, body: '[/Or 11 0 R' },
      ],
    ],
  ])('reports each page incomplete where %s reads an object that cannot be read', (_name, page, objects) => {
    const inventory = listOptionalContent(pagesFile([page, page], { objects }));
    expect(pageFields(inventory)).toStrictEqual({
      groups: [
        ['A', [], []],
        ['B', [], []],
        ['C', [], []],
      ],
      unlayered: [0, 1],
    });
    expect(inventory.complete).toBe(false);
    expect(inventory.warnings.map(({ code, detail }) => [code, detail.slice(0, detail.indexOf(':'))])).toStrictEqual([
      ['content-unreadable', 'page 0'],
      ['content-unreadable', 'page 1'],
    ]);
  });

  // ISO 32000-1:2008, 8.11.2.3: a group's Intent decides whether it has an effect, so a page whose form names group 14 may miss it when its Intent cannot be read; the reading falls back to View (Table 98). Usage decides no group's effect (8.11.4.4), so only the catalog read reports it.
  it.each([
    ['Intent', '/Intent 40 0 R', ['the optional content groups read 1 object that cannot be read, the first', 'page 0', 'page 1']],
    ['Usage', '/Usage 40 0 R', ['the optional content groups read 1 object that cannot be read, the first']],
  ])("reports where a listed group's %s cannot be read", (_entry, entries, places) => {
    const form = { content: '/F Do', resources: '/XObject<</F 30 0 R>>' };
    const objects = [
      { number: 30, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 100 100]/OC 14 0 R/Resources<<>>', FILL) },
      { number: 14, body: `<</Type/OCG/Name(D)${entries}>>` },
      { number: 40, body: '<</Print<</PrintState/OFF' },
    ];
    const inventory = listOptionalContent(pagesFile([form, form], { objects, ocgs: '10 0 R 11 0 R 12 0 R 14 0 R' }));
    expect(pageFields(inventory)).toStrictEqual({
      groups: [
        ['A', [], []],
        ['B', [], []],
        ['C', [], []],
        ['D', [0, 1], [0, 1]],
      ],
      unlayered: [],
    });
    expect(inventory.complete).toBe(false);
    expect(inventory.warnings.map(({ code, detail }) => [code, detail.slice(0, detail.indexOf(':'))])).toStrictEqual(
      places.map(place => ['content-unreadable', place]),
    );
  });

  // The catalog read's warning takes one of the 1,024 places, so the page walks keep 1,023 and end with a warnings-truncated entry past them.
  it('shares the 1,024 warning places between the catalog read and the page walks', () => {
    const missingResources = Array.from({ length: 1023 }, () => 'resource-missing');
    expect(warningCodes(1023)).toStrictEqual(['optional-content', ...missingResources]);
    expect(warningCodes(1024)).toStrictEqual(['optional-content', ...missingResources, 'warnings-truncated']);
  });

  it.each([
    ['pages', 0],
    ['pages', [1]],
    ['pages', [0.5]],
    ['annotations', 'printed'],
  ])('refuses %s %s, naming the option', (option, value) => {
    expect(() => listOptionalContent(pagesFile([{ content: FILL }]), { [option]: value })).toThrow(InvalidArgumentError);
    expect(() => listOptionalContent(pagesFile([{ content: FILL }]), { [option]: value })).toThrow(expect.objectContaining({ argument: `options.${option}` }));
  });

  // No page is walked, so only the call's own check can refuse the value.
  it('refuses an annotations outside its type with an empty pages', () => {
    const option: string = 'annotations';
    expect(() => listOptionalContent(pagesFile([{ content: FILL }]), { pages: [], [option]: 'printed' })).toThrow(
      expect.objectContaining({ argument: 'options.annotations' }),
    );
  });

  it.each([
    ['maxOperations', -1],
    ['maxContentBytes', 1.5],
  ])('refuses %s %s', (option, value) => {
    expect(() => listOptionalContent(pagesFile([{ content: FILL }]), { [option]: value })).toThrow(InvalidArgumentError);
  });
});
