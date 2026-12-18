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
import { buildPdf } from '../../testing/pdfBuilder.ts';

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
    expect(listOptionalContent(document)).toStrictEqual({ groups: [entry(11, 'B'), entry(10, 'A')], order: undefined, complete: true, warnings: [] });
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
    expect(listOptionalContent(file(''))).toStrictEqual({ groups: [], order: undefined, complete: true, warnings: [] });
  });

  it('warns when OCProperties is not a dictionary', () => {
    expect(listOptionalContent(file('/OCProperties[10 0 R]', groupObjects()))).toStrictEqual({
      groups: [],
      order: undefined,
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
  it('passes at a maxProcessedBytes equal to its charge and refuses one byte less', () => {
    const document = orderFile();
    const budget = createBudget([document]);
    budget.run(() => listOptionalContent(document));
    expect(budget.processedBytes.spent).toBe(2580);
    expect(() => listOptionalContent(orderFile(), { maxProcessedBytes: 2580 })).not.toThrow();
    expect(() => listOptionalContent(orderFile(), { maxProcessedBytes: 2579 })).toThrow(ResourceLimitError);
    expect(() => listOptionalContent(orderFile(), { maxProcessedBytes: 2579 })).toThrow(expect.objectContaining({ reason: 'max-processed-bytes' }));
  });

  // What the reader keeps counts 192 bytes for each group OCGs lists, the state the configuration keeps and the group the inventory has met.
  it('passes at a maxHeldBytes equal to what it holds and refuses one byte less', () => {
    expect(listOptionalContent(orderFile(), { maxHeldBytes: 1008 })).toStrictEqual(listOptionalContent(orderFile()));
    expect(() => listOptionalContent(orderFile(), { maxHeldBytes: 1007 })).toThrow(ResourceLimitError);
    expect(() => listOptionalContent(orderFile(), { maxHeldBytes: 1007 })).toThrow(expect.objectContaining({ reason: 'max-held-bytes' }));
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
