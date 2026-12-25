import type { ResourceLimitReason } from '../error/resourceLimitError.ts';
import type { PdfDirectObject } from '../object/pdfObject.ts';
import type { TestObject } from '../testing/pdfBuilder.ts';
import type { InspectWarning } from './inspectWarning.ts';
import type { Membership, OptionalContentReading } from './optionalContent.ts';

import { describe, expect, it } from 'vitest';

import { internalsOf } from '../document/documentInternals.ts';
import { ResourceLimitError } from '../error/resourceLimitError.ts';
import { parsedDictionaryEntries } from '../object/pdfDictionaryEntries.ts';
import { pdfArray, pdfDictionary, pdfName, pdfReference } from '../object/pdfObject.ts';
import { operationBudgets, withBudgets, withOperation } from '../operation/operation.ts';
import { inOperation } from '../testing/inOperation.ts';
import { textPdf } from '../testing/textPdf.ts';
import { loadMisplaced, unreadableContentInternals } from '../testing/unreadableContent.ts';

import { OptionalContent as OptionalContentOutsideOperation } from './optionalContent.ts';

// Reads memberships inside an operation, as the interpreter does.
class OptionalContent extends OptionalContentOutsideOperation {
  override membership(value: PdfDirectObject | undefined): Membership {
    return inOperation(() => super.membership(value));
  }

  override groupsOf(value: PdfDirectObject | undefined, unreadable?: (label: string) => void): ReadonlyArray<string> {
    return inOperation(() => super.groupsOf(value, unreadable));
  }
}

// Groups A, B and C as objects 10, 11 and 12; the catalog entries decide their states.
const GROUPS: ReadonlyArray<TestObject> = [
  { number: 10, body: '<</Type/OCG/Name(A)>>' },
  { number: 11, body: '<</Type/OCG/Name(B)>>' },
  { number: 12, body: '<</Type/OCG/Name(C)>>' },
];

const A = '10 0 R';
const B = '11 0 R';
const C = '12 0 R';

const properties = (configuration: string, groups = `${A} ${B} ${C}`): string => `/OCProperties<</OCGs[${groups}]/D<<${configuration}>>>>`;

// A reader over a one-page document with the catalog entries and objects given.
const reader = (catalog: string, objects: ReadonlyArray<TestObject> = [], mode: OptionalContentReading = 'default'): OptionalContent =>
  new OptionalContent(textPdf({ pages: [{}], objects: [...GROUPS, ...objects], catalog }), mode);

const summary = ({ visibility, warnings, complete }: Membership): string =>
  [visibility, ...warnings.map(warning => warning.code), ...(complete ? [] : ['incomplete'])].join(' ');

// The membership of each object number, read in order by one reader.
const memberships = (
  catalog: string,
  objects: ReadonlyArray<TestObject>,
  numbers: ReadonlyArray<number>,
  mode: OptionalContentReading = 'default',
): Array<string> => {
  const content = reader(catalog, objects, mode);
  return numbers.map(number => summary(content.membership(pdfReference(number, 0))));
};

// The memberships of each object number under the default mode, then under the print mode.
const both = (catalog: string, objects: ReadonlyArray<TestObject>, numbers: ReadonlyArray<number>): Array<Array<string>> => [
  memberships(catalog, objects, numbers),
  memberships(catalog, objects, numbers, 'print'),
];

// Membership dictionaries numbered from 20, one per body.
const numbered = (bodies: ReadonlyArray<string>): Array<TestObject> => bodies.map((body, index) => ({ number: 20 + index, body }));

const each = (objects: ReadonlyArray<TestObject>): Array<number> => objects.map(object => object.number);

// A visibility expression whose given levels of arrays wrap the expression written as `inner`.
const nestedExpression = (levels: number, inner: string): string => '[/And '.repeat(levels) + inner + ']'.repeat(levels);

// The text given the number of times, separated by spaces.
const repeat = (text: string, count: number): string => Array.from({ length: count }, () => text).join(' ');

const expectLimit = (read: () => void, reason: ResourceLimitReason): void => {
  let refusal: unknown;
  try {
    read();
  } catch (error: unknown) {
    refusal = error;
  }
  expect(refusal).toBeInstanceOf(ResourceLimitError);
  expect(refusal).toMatchObject({ reason });
};

describe('optional content configuration', () => {
  it('gives no optional content any effect without OCProperties', () => {
    // 8.11.4.2: without OCProperties a reader "shall ignore any optional content structures", so an AllOff membership is not hidden, as it would be with every group on.
    const objects = numbered([`<</Type/OCMD/OCGs[${A}]/P/AllOff>>`]);
    expect(memberships('', objects, [10, 20])).toStrictEqual(['none', 'none']);
    expect(memberships('/OCProperties 90 0 R', [...objects, { number: 91, body: '0' }], [10, 20])).toStrictEqual(['none', 'none']);
    expect(memberships(properties(''), objects, [10, 20])).toStrictEqual(['visible', 'hidden']);
  });

  it('applies BaseState, then ON, then OFF', () => {
    expect([
      memberships(properties(`/OFF[${B}]`), [], [10, 11, 12]),
      memberships(properties(`/ON[${A}]/OFF[${A} ${B}]`), [], [10, 11, 12]),
      memberships(properties(`/BaseState/ON/OFF[${C}]`), [], [10, 11, 12]),
    ]).toStrictEqual([
      ['visible', 'hidden', 'visible'],
      ['hidden', 'hidden', 'visible'],
      ['visible', 'visible', 'hidden'],
    ]);
  });

  it('applies a BaseState of OFF and reads Unchanged and other values as ON, with a warning', () => {
    // Table 101 requires ON in the default configuration; the 8.11.4.4 EXAMPLE sets OFF, and renderers apply it. A group both arrays list stays off, OFF being applied last.
    expect([
      memberships(properties(`/BaseState/OFF/ON[${A} ${C}]/OFF[${C}]`), [], [10, 11, 12]),
      memberships(properties(`/BaseState/Unchanged/OFF[${B}]`), [], [10, 11]),
      memberships(properties('/BaseState/Sideways'), [], [10]),
    ]).toStrictEqual([
      ['visible optional-content', 'hidden optional-content', 'hidden optional-content'],
      ['visible optional-content', 'hidden optional-content'],
      ['visible optional-content'],
    ]);
  });

  it('gives a group OCProperties OCGs does not list no effect, with a warning', () => {
    expect(memberships(properties(`/OFF[${B}]`, A), [], [10, 11])).toStrictEqual(['visible', 'none optional-content']);
  });

  it.each([
    ['has no default configuration', `/OCProperties<</OCGs[${A}]>>`],
    ['has a default configuration that is not a dictionary', `/OCProperties<</OCGs[${A}]/D 5>>`],
    ['is not a dictionary', '/OCProperties 42'],
    ['lists OCGs that are not an array', `/OCProperties<</OCGs ${A}/D<<>>>>`],
    ['has an OFF that is not an array', `/OCProperties<</OCGs[${A}]/D<</OFF/Bad>>>>`],
    ['has an ON that is not an array', `/OCProperties<</OCGs[${A}]/D<</ON 5>>>>`],
    ['has an AS that is not an array', `/OCProperties<</OCGs[${A}]/D<</AS<<>>>>>>`],
  ])('warns and marks a membership incomplete when OCProperties %s', (_name, catalog) => {
    // Table 100 requires OCProperties to be a dictionary with a default configuration D; without one, which groups are off is not known.
    const result = memberships(catalog, numbered([`<</Type/OCMD/OCGs[${A}]/P/AllOff>>`]), [10, 20]);
    expect(result.map(summary => [summary.split(' ').includes('optional-content'), summary.endsWith(' incomplete')])).toStrictEqual([
      [true, true],
      [true, true],
    ]);
  });

  it.each([
    ['the default View', '', ['visible', 'none']],
    ['Design', '/Intent/Design', ['none optional-content', 'visible optional-content']],
    ['All', '/Intent/All', ['visible optional-content', 'visible optional-content']],
    ['an empty array', '/Intent[]', ['none optional-content', 'none optional-content']],
    ['View and Design', '/Intent[/View/Design]', ['visible optional-content', 'visible optional-content']],
  ])('uses the groups whose intents the configuration Intent of %s names', (_name, intent, expected) => {
    // 8.11.2.3: a group whose intents the configuration does not contain "shall have no effect on visibility"; Table 101 requires View in the default configuration, so another value is read as given with a warning.
    const objects = [{ number: 13, body: '<</Type/OCG/Name(D)/Intent[/Design]>>' }];
    expect(memberships(properties(intent, `${A} 13 0 R`), objects, [10, 13])).toStrictEqual(expected);
  });

  it.each([
    ['Print with a View category and a ViewState that differs', `/Event/Print/Category[/View]`, '/View<</ViewState/OFF>>', 'visible optional-content'],
    ['Print with a PrintState that differs', `/Event/Print/Category[/Print]`, '/Print<</PrintState/OFF>>', 'visible optional-content'],
    ['Print with a Zoom category', `/Event/Print/Category[/Zoom]`, '/Zoom<</min 2>>', 'visible optional-content'],
    ['View with a ViewState that differs', `/Event/View/Category[/View]`, '/View<</ViewState/OFF>>', 'visible'],
    ['Print with a PrintState equal to the default', `/Event/Print/Category[/Print]`, '/Print<</PrintState/ON>>', 'visible'],
    ['Print with a category the usage dictionary lacks', `/Event/Print/Category[/Print]`, '/View<</ViewState/OFF>>', 'visible'],
    ['Print with a Language category the usage dictionary lacks', `/Event/Print/Category[/Language]`, '/View<</ViewState/ON>>', 'visible optional-content'],
    ['Print with a User category the usage dictionary lacks', `/Event/Print/Category[/User]`, '/View<</ViewState/ON>>', 'visible optional-content'],
    ['Print with a category Table 102 does not name, spelled with an escape', '/Event/Print/Category[/Bad#20Name]', '/View<</ViewState/OFF>>', 'visible'],
  ])('warns of a usage application dictionary with Event %s only when printing could change a state', (_name, application, usage, expected) => {
    // Table 103: each category of a usage application dictionary for Print yields a recommended state; a printing application uses the default configuration (8.11.4.5), so the state stays as D gives it.
    const objects = [{ number: 13, body: `<</Type/OCG/Name(D)/Usage<<${usage}>>>>` }];
    expect(memberships(properties(`/AS[<<${application}/OCGs[13 0 R]>>]`, `${A} 13 0 R`), objects, [13, 10])).toStrictEqual([expected, 'visible']);
  });

  it('reads the usage dictionary of a group that printing names only when the group is read', () => {
    // Group 13's Usage cannot be read; a membership of group A, which the same dictionary names, needs nothing of it.
    const objects = [
      { number: 13, body: '<</Type/OCG/Usage 30 0 R>>' },
      { number: 30, body: '<</Damaged' },
    ];
    const catalog = properties(`/AS[<</Event/Print/Category[/Print]/OCGs[${A} 13 0 R]>>]`, `${A} 13 0 R`);
    expect(memberships(catalog, objects, [10, 13])).toStrictEqual(['visible', 'visible content-unreadable incomplete']);
  });

  it.each([
    ['View, then Export', '/View/Export', 400, 40, 53_896],
    ['Export, then View', '/Export/View', 40, 400, 53_898],
  ])('charges indirect print categories in the order the usage application names them: %s', (_order, categories, viewValues, exportValues, spent) => {
    // Either usage dictionary alone passes the limit, so the bytes spent show which was read first: the one the application names first, whichever Table 102 lists first.
    const document = textPdf({
      pages: [{}],
      catalog: properties(`/AS[<</Event/Print/Category[${categories}]/OCGs[${A}]>>]`, A),
      objects: [
        { number: 10, body: '<</Type/OCG/Usage<</View 30 0 R/Export 31 0 R>>>>' },
        { number: 30, body: `<</ViewState/ON/Data[${repeat('0', viewValues)}]>>` },
        { number: 31, body: `<</ExportState/ON/Data[${repeat('0', exportValues)}]>>` },
      ],
    });
    const content = new OptionalContentOutsideOperation(document);
    const budgets = operationBudgets({ maxProcessedBytes: 4000, maxImageBytes: 0 });
    expectLimit(() => withBudgets(budgets, () => content.membership(pdfReference(10, 0))), 'max-processed-bytes');
    expect(budgets.meter.used).toBe(spent);
  });

  it('marks a membership naming an object that does not exist as incomplete', () => {
    // 7.3.10 reads such a reference as null, which has no effect, but the file has lost the group or membership dictionary it named.
    const content = reader(properties(''), [{ number: 91, body: '0' }]);
    expect([summary(content.membership(pdfReference(90, 0))), summary(content.membership(pdfReference(10, 1)))]).toStrictEqual([
      'none optional-content incomplete',
      'none optional-content incomplete',
    ]);
  });

  it('warns of printing that a usage application and the own PrintState of a group decide apart', () => {
    // The off group's View usage, which the Print application names, would turn it on; its PrintState alone would keep it off.
    const objects = [{ number: 13, body: '<</Type/OCG/Usage<</Print<</PrintState/OFF>>/View<</ViewState/ON>>>>>>' }];
    expect(memberships(properties(`/OFF[13 0 R]/AS[<</Event/Print/Category[/View]/OCGs[13 0 R]>>]`, '13 0 R'), objects, [13])).toStrictEqual([
      'hidden optional-content',
    ]);
  });

  it('warns of a group whose own PrintState differs from its state, though no usage application names it', () => {
    // 8.11.4.5 applies usage only through AS, but some renderers apply a group's PrintState whenever they print.
    const objects = [
      { number: 13, body: '<</Type/OCG/Usage<</Print<</PrintState/OFF>>>>>>' },
      { number: 14, body: '<</Type/OCG/Usage<</Print<</PrintState/ON>>>>>>' },
    ];
    expect(memberships(properties('', `${A} 13 0 R 14 0 R`), objects, [13, 14, 10])).toStrictEqual(['visible optional-content', 'visible', 'visible']);
  });

  it('does not warn of printing that can only give a group the state it has', () => {
    // Table 103: a group is ON only when every category recommends ON, so a PrintState of OFF decides an off group's printed state whatever Zoom gives.
    const objects = [{ number: 13, body: '<</Type/OCG/Usage<</Zoom<</min 2>>/Print<</PrintState/OFF>>>>>>' }];
    expect(memberships(properties(`/OFF[13 0 R]/AS[<</Event/Print/Category[/Zoom/Print]/OCGs[13 0 R]>>]`, '13 0 R'), objects, [13])).toStrictEqual(['hidden']);
  });

  it('reads a free or stale Intent as absent', () => {
    expect(memberships(properties('/Intent 10 1 R'), [], [10])).toStrictEqual(['visible']);
  });

  it('reports the configuration objects that cannot be read in one warning however many there are', () => {
    const intent = Array.from({ length: 5 }, (_, index) => `${String(30 + index)} 0 R`).join(' ');
    const damaged = Array.from({ length: 5 }, (_, index) => ({ number: 30 + index, body: '<</Damaged' }));
    expect(memberships(properties(`/Intent[/View ${intent}]`), damaged, [10, 11])).toStrictEqual([
      'visible content-unreadable incomplete',
      'visible content-unreadable incomplete',
    ]);
  });

  it('gives a value that is not a group or membership dictionary no effect', () => {
    const objects = [
      { number: 20, body: '<</Name(A)>>' },
      { number: 21, body: '<</Type/OCProperties>>' },
      { number: 22, body: '/OCG' },
    ];
    expect(memberships(properties(`/OFF[${A}]`), objects, [20, 21, 22])).toStrictEqual(['none', 'none', 'none']);
  });
});

describe('optional content in print mode', () => {
  it('hides a group the default configuration turns on whose PrintState is OFF, and shows one it turns off whose PrintState is ON', () => {
    // ISO 32000-1:2008, Table 102: PrintState is the state the group is set to when printed. Group A has no usage and keeps its state in both modes.
    const objects = [
      { number: 13, body: '<</Type/OCG/Usage<</Print<</PrintState/OFF>>>>>>' },
      { number: 14, body: '<</Type/OCG/Usage<</Print<</PrintState/ON>>>>>>' },
    ];
    // Print mode notes group 14, which renderers that apply only a PrintState of OFF leave off.
    expect(both(properties('/OFF[14 0 R]', `${A} 13 0 R 14 0 R`), objects, [13, 14, 10])).toStrictEqual([
      ['visible optional-content', 'hidden optional-content', 'visible'],
      ['hidden', 'visible optional-content', 'visible'],
    ]);
  });

  it('marks as contested what a membership dictionary hides through a group whose PrintState ON overrides an OFF of the default configuration', () => {
    // Ghostscript 10.05.1 with -dPrinted and pdf.js leave group 14 off, so they draw what AllOff hides through it; group 15 is on in both readings, and 13 off in every reading that applies PrintState.
    const objects = [
      { number: 13, body: '<</Type/OCG/Usage<</Print<</PrintState/OFF>>>>>>' },
      { number: 14, body: '<</Type/OCG/Usage<</Print<</PrintState/ON>>>>>>' },
      { number: 15, body: '<</Type/OCG/Usage<</Print<</PrintState/ON>>>>>>' },
      ...numbered(['<</Type/OCMD/OCGs[14 0 R]/P/AllOff>>', '<</Type/OCMD/OCGs[15 0 R]/P/AllOff>>', '<</Type/OCMD/OCGs[13 0 R]>>']),
    ];
    const content = reader(properties('/OFF[14 0 R]', '13 0 R 14 0 R 15 0 R'), objects, 'print');
    expect(
      [20, 21, 22, 14].map(number => content.membership(pdfReference(number, 0))).map(({ visibility, contested }) => [visibility, contested]),
    ).toStrictEqual([
      ['hidden', true],
      ['hidden', false],
      ['hidden', false],
      ['visible', true],
    ]);
  });

  it('keeps the default state of groups without usage', () => {
    expect(both(properties(`/OFF[${B}]`), [], [10, 11, 12])).toStrictEqual([
      ['visible', 'hidden', 'visible'],
      ['visible', 'hidden', 'visible'],
    ]);
  });

  it('keeps the default state of a group whose Print usage has no PrintState', () => {
    // Table 103: "If PrintState is not present, the state of the optional content group shall be left unchanged".
    const objects = [
      { number: 13, body: '<</Type/OCG/Usage<</Print<</Subtype/Watermark>>/View<</ViewState/OFF>>>>>>' },
      { number: 14, body: '<</Type/OCG/Usage<</Print<</Subtype/Watermark>>/View<</ViewState/ON>>>>>>' },
    ];
    expect(both(properties('/OFF[14 0 R]', '13 0 R 14 0 R'), objects, [13, 14])).toStrictEqual([
      ['visible', 'hidden'],
      ['visible', 'hidden'],
    ]);
  });

  it('hides a listed group that neither ON nor OFF names whose PrintState is OFF', () => {
    // Table 101: BaseState ON turns on a group neither array names.
    const objects = [{ number: 13, body: '<</Type/OCG/Usage<</Print<</PrintState/OFF>>>>>>' }];
    expect(both(properties(`/ON[${A}]/OFF[${B}]`, `${A} ${B} 13 0 R`), objects, [13, 10, 11])).toStrictEqual([
      ['visible optional-content', 'visible', 'hidden'],
      ['hidden', 'visible', 'hidden'],
    ]);
  });

  it('gives a group OCProperties OCGs does not list no effect, whatever its PrintState', () => {
    // Table 100: every group shall be listed in OCGs, so one that is not has no effect in either mode.
    const objects = [{ number: 13, body: '<</Type/OCG/Usage<</Print<</PrintState/OFF>>>>>>' }];
    expect(both(properties('', A), objects, [13, 10])).toStrictEqual([
      ['none optional-content', 'visible'],
      ['none optional-content', 'visible'],
    ]);
  });

  it('gives a group whose intents the configuration does not use no effect, whatever its PrintState', () => {
    // 8.11.2.3: such a group "shall have no effect on visibility", so its PrintState is not applied.
    const objects = [{ number: 13, body: '<</Type/OCG/Intent/Design/Usage<</Print<</PrintState/OFF>>>>>>' }];
    expect(both(properties('', `${A} 13 0 R`), objects, [13, 10])).toStrictEqual([
      ['none', 'visible'],
      ['none', 'visible'],
    ]);
  });

  it('applies the own PrintState and not the categories a usage application with Event Print names', () => {
    // The off group's View usage, which the Print application names, would turn it on under 8.11.4.5; its own PrintState of OFF decides. Both groups are noted, since such an application would give each the other state.
    const objects = [
      { number: 13, body: '<</Type/OCG/Usage<</Print<</PrintState/OFF>>/View<</ViewState/ON>>>>>>' },
      { number: 14, body: '<</Type/OCG/Usage<</View<</ViewState/OFF>>>>>>' },
    ];
    const catalog = properties(`/OFF[13 0 R]/AS[<</Event/Print/Category[/View]/OCGs[13 0 R 14 0 R]>>]`, '13 0 R 14 0 R');
    expect(both(catalog, objects, [13, 14])).toStrictEqual([
      ['hidden optional-content', 'visible optional-content'],
      ['hidden optional-content', 'visible optional-content'],
    ]);
  });

  it('composes the print states of groups through membership dictionaries', () => {
    // Group 13 is on by D and off by its PrintState, group A is on, group B is off; 8.11.2.2, Table 99 combines their states.
    const objects = [
      { number: 13, body: '<</Type/OCG/Usage<</Print<</PrintState/OFF>>>>>>' },
      ...numbered([`<</Type/OCMD/OCGs[${A} 13 0 R]/P/AllOn>>`, '<</Type/OCMD/VE[/Not 13 0 R]>>', `<</Type/OCMD/VE[/Or ${B} 13 0 R]>>`]),
    ];
    expect(both(properties(`/OFF[${B}]`, `${A} ${B} 13 0 R`), objects, [20, 21, 22])).toStrictEqual([
      ['visible optional-content', 'hidden optional-content', 'visible optional-content'],
      ['hidden', 'visible', 'hidden'],
    ]);
  });
});

// A selection of the groups with the given object numbers and generation 0, as selectedGroups copies it.
const selecting = (...keys: ReadonlyArray<string>): OptionalContentReading => ({ kind: 'selection', on: new Set(keys) });

// Whether the membership of group A is contested under a selection of A and under the default mode.
const contested = (catalog: string): ReadonlyArray<boolean> =>
  [selecting('10 0'), 'default' as const].map(mode => reader(catalog, [], mode).membership(pdfReference(10, 0)).contested);

describe('optional content under a selection', () => {
  it('turns on exactly the listed groups the selection holds, whatever the default configuration says', () => {
    // ISO 32000-1:2008, 8.11.4.3: B is off in D and selected, A and C are on in D and only C is selected.
    expect(memberships(properties(`/OFF[${B}]`), [], [10, 11, 12], selecting('11 0', '12 0'))).toStrictEqual(['hidden', 'visible', 'visible']);
  });

  it('matches a selected group by object number and generation', () => {
    const objects = [{ number: 13, body: '<</Type/OCG/Name(D)>>' }];
    expect(memberships(properties('', `${A} 13 0 R`), objects, [10, 13], selecting('10 1', '13 0'))).toStrictEqual(['hidden', 'visible']);
  });

  it('applies every visibility policy and expression of a membership dictionary to the selected states', () => {
    const objects = numbered([
      `<</Type/OCMD/OCGs[${A} ${B}]/P/AllOn>>`,
      `<</Type/OCMD/OCGs[${A} ${B}]/P/AnyOn>>`,
      `<</Type/OCMD/OCGs[${A} ${B}]/P/AnyOff>>`,
      `<</Type/OCMD/OCGs[${A} ${B}]/P/AllOff>>`,
      `<</Type/OCMD/VE[/Not ${A}]>>`,
    ]);
    expect(memberships(properties(`/OFF[${A}]`), objects, each(objects), selecting('10 0'))).toStrictEqual([
      'hidden',
      'visible',
      'visible',
      'hidden',
      'hidden',
    ]);
  });

  it('gives a selected group that OCProperties OCGs does not list no effect', () => {
    // Group 13 is not listed; turning it on would hide what the AllOff dictionary shows while A is off.
    const objects = [{ number: 13, body: '<</Type/OCG/Name(D)>>' }, ...numbered([`<</Type/OCMD/OCGs[${A} 13 0 R]/P/AllOff>>`])];
    expect(memberships(properties('', A), objects, [20, 13], selecting('13 0'))).toStrictEqual(['visible optional-content', 'none optional-content']);
  });

  it('gives a group whose intents the configuration does not use no effect, selected or not', () => {
    // 8.11.2.3: "the group shall have no effect on visibility".
    const objects = [{ number: 13, body: '<</Type/OCG/Name(D)/Intent/Design>>' }];
    const catalog = properties('', `${A} 13 0 R`);
    expect([memberships(catalog, objects, [13, 10], selecting('10 0')), memberships(catalog, objects, [13], selecting('13 0'))]).toStrictEqual([
      ['none', 'visible'],
      ['none'],
    ]);
  });

  it('reads no usage dictionary of a group and raises no printing note', () => {
    // 8.11.4.5 applies usage only through AS; group 13's PrintState and the Print application would change its printed state, and group 14's Usage cannot be read.
    const objects = [
      { number: 13, body: '<</Type/OCG/Usage<</Print<</PrintState/OFF>>>>>>' },
      { number: 14, body: '<</Type/OCG/Usage 30 0 R>>' },
      { number: 30, body: '<</Damaged' },
    ];
    const catalog = properties(`/AS[<</Event/Print/Category[/Print]/OCGs[13 0 R]>>]`, '13 0 R 14 0 R');
    expect([memberships(catalog, objects, [13, 14]), memberships(catalog, objects, [13, 14], selecting('13 0', '14 0'))]).toStrictEqual([
      ['visible optional-content', 'visible content-unreadable incomplete'],
      ['visible', 'visible'],
    ]);
  });

  it.each([
    ['sets BaseState OFF', properties(`/BaseState/OFF`)],
    ['has a BaseState other than ON or OFF', properties(`/BaseState/Sideways`)],
    ['has no default configuration', `/OCProperties<</OCGs[${A} ${B} ${C}]>>`],
    ['has an ON that is not an array', properties(`/ON 5`)],
    ['has an OFF that is not an array', properties(`/OFF/Bad`)],
    ['has an AS that is not an array', properties(`/AS<<>>`)],
    ['has an OFF that cannot be read', properties(`/OFF 30 0 R`)],
  ])('reads a selection completely and without a warning when the configuration %s', (_name, catalog) => {
    const objects = [{ number: 30, body: '<</Damaged' }];
    expect([memberships(catalog, objects, [10, 11]).every(summary => summary.endsWith(' incomplete') || summary.includes('optional-content'))]).toStrictEqual([
      true,
    ]);
    expect(memberships(catalog, objects, [10, 11], selecting('11 0'))).toStrictEqual(['hidden', 'visible']);
  });

  it('warns and marks a selection incomplete when OCProperties OCGs is not an array', () => {
    // The configuration's warning, then the group's own: no group is listed.
    expect(memberships(`/OCProperties<</OCGs ${A}/D<<>>>>`, [], [10], selecting('10 0'))).toStrictEqual(['none optional-content optional-content incomplete']);
  });

  it('marks memberships contested under a selection when OCProperties or D repeats the Intent, and not when D repeats OFF, even beside an Intent', () => {
    expect([
      contested(`/OCProperties<</OCGs[${A}]/D<<>>/D<</OFF[${A}]>>>>`),
      contested(`/OCProperties<</OCGs[${A}]/D<</OFF[]/OFF[${A}]>>>>`),
      contested(`/OCProperties<</OCGs[${A}]/D<</Intent/View/Intent/View>>>>`),
      contested(`/OCProperties<</OCGs[${A}]/D<</Intent/View/OFF[]/OFF[${A}]>>>>`),
      contested(`/OCProperties<</OCGs[${A}]/D<</OFF[${A}]>>>>`),
    ]).toStrictEqual([
      [true, true],
      [false, true],
      [true, true],
      [false, true],
      [false, false],
    ]);
  });
});

describe('optional content membership dictionaries', () => {
  // Groups A on, B and C off.
  const CATALOG = properties(`/OFF[${B} ${C}]`);

  it.each([
    ['[On Off]', `${A} ${B}`, ['hidden', 'visible', 'visible', 'hidden', 'visible']],
    ['[On On]', `${A} ${A}`, ['visible', 'visible', 'hidden', 'hidden', 'visible']],
    ['[Off Off]', `${B} ${C}`, ['hidden', 'hidden', 'visible', 'visible', 'hidden']],
  ])('applies each policy P to OCGs %s, AnyOn by default', (_name, groups, expected) => {
    const objects = numbered([
      ...['AllOn', 'AnyOn', 'AnyOff', 'AllOff'].map(policy => `<</Type/OCMD/OCGs[${groups}]/P/${policy}>>`),
      `<</Type/OCMD/OCGs[${groups}]>>`,
    ]);
    expect(memberships(CATALOG, objects, each(objects))).toStrictEqual(expected);
  });

  it('marks a membership dictionary contested where renderers read it otherwise, and only there', () => {
    // Ghostscript 10.05.1 and MuPDF 1.25.1 ignore VE; MuPDF reads AllOn, a single group and null entries otherwise; Poppler 25.03 an unknown policy.
    const objects = numbered([
      `<</Type/OCMD/OCGs[${A} ${B}]>>`,
      `<</Type/OCMD/OCGs[${A} ${B}]/P/AnyOff>>`,
      `<</Type/OCMD/OCGs[${A} ${B}]/P/AllOff>>`,
      `<</Type/OCMD/OCGs[${A} ${B}]/P/AllOn>>`,
      `<</Type/OCMD/OCGs[${A} ${B}]/P/Most>>`,
      `<</Type/OCMD/OCGs ${B}>>`,
      `<</Type/OCMD/OCGs[null ${B}]>>`,
      `<</Type/OCMD/VE[/Not ${A}]>>`,
    ]);
    const content = reader(CATALOG, objects);
    expect(each(objects).map(number => content.membership(pdfReference(number, 0)).contested)).toStrictEqual([
      false,
      false,
      false,
      true,
      true,
      true,
      true,
      true,
    ]);
    expect(content.membership(pdfReference(11, 0)).contested).toBe(false);
  });

  it('reads a single group as OCGs, and an unknown policy as AnyOn with a warning', () => {
    const objects = numbered([`<</Type/OCMD/OCGs ${B}/P/AllOff>>`, `<</Type/OCMD/OCGs[${A} ${B}]/P/Most>>`, `<</Type/OCMD/OCGs[${B} ${C}]/P/Most>>`]);
    expect(memberships(CATALOG, objects, each(objects))).toStrictEqual(['visible', 'visible optional-content', 'hidden optional-content']);
  });

  it('ignores null and free entries in OCGs, and gives a dictionary with none left no effect', () => {
    // Table 99: "Null values or references to deleted objects shall be ignored", and OCGs with references "only to null or deleted objects" has no effect. Object 91 makes 90 a free entry of the table, 900 is past it, and 10 1 R names a generation object 10 does not have, which the default load options would refuse to resolve.
    const objects = numbered([
      `<</Type/OCMD/OCGs[${A} null 90 0 R 900 0 R 10 1 R]/P/AllOn>>`,
      '<</Type/OCMD/OCGs[null 90 0 R 900 0 R 10 1 R]/P/AllOff>>',
      '<</Type/OCMD/OCGs[]/P/AllOff>>',
      '<</Type/OCMD/P/AllOff>>',
    ]);
    expect(memberships(CATALOG, [...objects, { number: 91, body: '0' }], each(objects))).toStrictEqual(['visible', 'none', 'none', 'none']);
  });

  it('ignores an OCGs entry that is not a group, with a warning', () => {
    const objects = numbered([`<</Type/OCMD/OCGs[${A} 30 0 R]/P/AllOn>>`, `<</Type/OCMD/OCGs[${A} 31 0 R]/P/AllOn>>`]);
    const extra = [
      { number: 30, body: '<</Type/OCMD/OCGs[11 0 R]>>' },
      { number: 31, body: '(B)' },
    ];
    expect(memberships(CATALOG, [...objects, ...extra], each(objects))).toStrictEqual(['visible optional-content', 'visible optional-content']);
  });

  it('ignores an entry that cannot be read and marks the membership incomplete', () => {
    const objects = numbered([`<</Type/OCMD/OCGs[${A} 30 0 R]/P/AllOn>>`]);
    expect(memberships(CATALOG, [...objects, { number: 30, body: '<</Type/OCG/Name(Damaged)' }], [20])).toStrictEqual([
      'visible content-unreadable incomplete',
    ]);
  });

  it('uses a valid visibility expression in preference to OCGs and P', () => {
    // Table 99, NOTE 2. OCGs and P alone would give the opposite of each expression.
    const objects = numbered([
      `<</Type/OCMD/VE[/Not ${A}]/OCGs[${A}]/P/AnyOn>>`,
      `<</Type/OCMD/VE[/And ${A} ${B}]/OCGs[${A} ${B}]/P/AnyOn>>`,
      `<</Type/OCMD/VE[/Or ${B} ${A}]/OCGs[${B} ${A}]/P/AllOn>>`,
      // 8.11.2.2, EXAMPLE 3: A or (not B) or (A and C).
      `<</Type/OCMD/VE[/Or ${C} [/Not ${A}] [/And ${A} ${C}]]/OCGs[${A}]>>`,
      `<</Type/OCMD/VE[/Or ${C} [/Not ${B}] [/And ${A} ${C}]]/OCGs[${B}]>>`,
    ]);
    expect(memberships(CATALOG, objects, each(objects))).toStrictEqual(['hidden', 'hidden', 'visible', 'hidden', 'visible']);
  });

  it.each([
    ['Not with two operands', `[/Not ${A} ${B}]`],
    ['And with no operands', '[/And]'],
    ['an unknown operator', `[/Xor ${A}]`],
    ['an operand that is not a group', `[/And ${A} 5]`],
    ['an operand that is a membership dictionary', `[/And ${A} 30 0 R]`],
    ['a value that is not an array', '/And'],
    ['a nested malformed expression', `[/Or ${B} [/Not]]`],
    // The list after Table 99 says operands "shall be either optional content groups or other visibility expressions"; its rule ignoring null and deleted objects is for OCGs only.
    ['an operand that is null', `[/And ${B} null]`],
    ['an operand that is a free reference', `[/And ${B} 90 0 R]`],
  ])('reads OCGs and P instead of a visibility expression with %s, with a warning', (_name, expression) => {
    // A or B under AnyOn is visible; each malformed expression read as if valid would hide it, from Not A, from B alone or from an empty And.
    const objects = numbered([`<</Type/OCMD/VE${expression}/OCGs[${A} ${B}]>>`, `<</Type/OCMD/VE${expression}>>`]);
    expect(memberships(CATALOG, [...objects, { number: 30, body: `<</Type/OCMD/OCGs[${A}]>>` }, { number: 91, body: '0' }], each(objects))).toStrictEqual([
      'visible optional-content',
      'none optional-content',
    ]);
  });

  it('leaves groups with no effect out of an expression', () => {
    // 8.11.2.3 gives a group of an unused intent no effect, and so does this reader a group OCProperties does not list; an expression left with no operand has none either. OCGs and P would give the opposite of each.
    const objects = numbered([
      `<</Type/OCMD/VE[/And ${A} 13 0 R]/OCGs[${B}]>>`,
      `<</Type/OCMD/VE[/Not 13 0 R]/OCGs[${B}]>>`,
      `<</Type/OCMD/VE[/Or ${B} [/Not 14 0 R]]/OCGs[${A}]>>`,
    ]);
    const groups = [
      { number: 13, body: '<</Type/OCG/Intent/Design>>' },
      { number: 14, body: '<</Type/OCG>>' },
    ];
    expect(memberships(properties(`/OFF[${B} ${C}]`, `${A} ${B} ${C} 13 0 R`), [...objects, ...groups], each(objects))).toStrictEqual([
      'visible',
      'none',
      'hidden optional-content',
    ]);
  });

  it('reads a free or stale visibility expression as absent', () => {
    const objects = numbered([`<</Type/OCMD/VE 10 1 R/OCGs[${A}]>>`, `<</Type/OCMD/VE 90 0 R/OCGs[${B}]>>`]);
    expect(memberships(CATALOG, [...objects, { number: 91, body: '0' }], each(objects))).toStrictEqual(['visible', 'hidden']);
  });

  it('reports a group entry whose Type cannot be read as unreadable', () => {
    const objects = numbered([`<</Type/OCMD/OCGs[${A} 30 0 R]/P/AllOn>>`]);
    const damaged = [
      { number: 30, body: '<</Type 31 0 R>>' },
      { number: 31, body: '<</Damaged' },
    ];
    expect(memberships(CATALOG, [...objects, ...damaged], [20])).toStrictEqual(['visible optional-content content-unreadable incomplete']);
  });

  it('reads OCGs and P instead of an expression that contains itself', () => {
    const objects = numbered([`<</Type/OCMD/VE 30 0 R/OCGs[${A}]>>`, `<</Type/OCMD/VE[/Or ${B} 31 0 R]/OCGs[${A}]>>`]);
    const cycles = [
      { number: 30, body: `[/And ${A} 30 0 R]` },
      { number: 31, body: `[/Or ${C} [/Not 32 0 R]]` },
      { number: 32, body: `[/And ${A} 31 0 R]` },
    ];
    expect(memberships(CATALOG, [...objects, ...cycles], each(objects))).toStrictEqual(['visible optional-content', 'visible optional-content']);
  });

  it('reads each membership dictionary, expression and group once however often it is met', () => {
    // Each object read once stays far under the limit of 1,000,000 entries; read at each reference, each would pass it.
    const objects = [
      { number: 13, body: `<</Type/OCG/Intent[${repeat('/View', 1000)}]>>` },
      { number: 20, body: `<</Type/OCMD/OCGs[${repeat(A, 99_000)}]>>` },
      { number: 21, body: `<</Type/OCMD/VE[/And ${repeat('30 0 R', 20)}]>>` },
      { number: 22, body: `<</Type/OCMD/OCGs[${repeat('13 0 R', 2000)}]>>` },
      { number: 30, body: `[/And ${repeat(A, 99_000)}]` },
    ];
    const catalog = properties('', `${A} 13 0 R`);
    const byReference = reader(catalog, objects);
    expect([
      [...new Set(Array.from({ length: 20 }, () => summary(byReference.membership(pdfReference(20, 0)))))],
      memberships(catalog, objects, [21, 22]),
    ]).toStrictEqual([['visible'], ['visible', 'visible']]);
  });

  it('reads a membership written in place once however often it is met', () => {
    // 200 entries read 10,000 times would pass the limit of 1,000,000 entries; one reading does not.
    const groups = Array.from({ length: 200 }, () => A).join(' ');
    const document = textPdf({ pages: [{}], objects: [...GROUPS, { number: 20, body: `<</MC0<</Type/OCMD/OCGs[${groups}]/P/AllOn>>>>` }], catalog: CATALOG });
    const holder = inOperation(() => document.objects.resolve(20, 0));
    const value = holder.kind === 'dictionary' ? holder.entries.get(pdfName('MC0').bytes) : undefined;
    const content = new OptionalContent(document);
    const results = new Set(Array.from({ length: 10_000 }, () => summary(content.membership(value))));
    expect([...results]).toStrictEqual(['visible']);
  });
});

describe('optional content limits', () => {
  const ref = pdfReference(10, 0);

  // A membership dictionary written in place whose OCGs lists group A the given number of times.
  const repeated = (count: number): PdfDirectObject =>
    pdfDictionary(
      parsedDictionaryEntries([
        [pdfName('Type').bytes, pdfName('OCMD')],
        [pdfName('OCGs').bytes, pdfArray(Array.from({ length: count }, () => ref))],
      ]),
    );

  it('reads 1,000,000 array entries in one inspection and refuses one more', () => {
    // The configuration's OCGs is the first entry read.
    const catalog = properties('', A);
    expect(summary(reader(catalog).membership(repeated(999_999)))).toBe('visible');
    expectLimit(() => reader(catalog).membership(repeated(1_000_000)), 'optional-content-entries');
  });

  it('counts the entries of every kind of array toward the limit', () => {
    // The configuration reads 6 entries: OCGs, Intent, AS, its Category and OCGs, and its one category again for group A. A single group as OCGs counts 1, and the expression all of its elements.
    const catalog = properties(`/Intent[/View]/AS[<</Event/Print/Category[/Print]/OCGs[${A}]>>]`, A);
    const single = pdfDictionary(
      parsedDictionaryEntries([
        [pdfName('Type').bytes, pdfName('OCMD')],
        [pdfName('OCGs').bytes, ref],
      ]),
    );
    const expression = (count: number): PdfDirectObject =>
      pdfDictionary(
        parsedDictionaryEntries([
          [pdfName('Type').bytes, pdfName('OCMD')],
          [pdfName('VE').bytes, pdfArray([pdfName('And'), ...Array.from({ length: count - 1 }, () => ref)])],
        ]),
      );
    const read = (count: number): Array<string> => {
      const content = reader(catalog);
      return [summary(content.membership(single)), summary(content.membership(expression(count)))];
    };
    expect(read(999_993)).toStrictEqual(['visible', 'visible']);
    expectLimit(() => read(999_994), 'optional-content-entries');
  });

  it('counts the entries of every membership dictionary read toward one budget', () => {
    const content = reader(properties('', A));
    expect(summary(content.membership(repeated(500_000)))).toBe('visible');
    expectLimit(() => content.membership(repeated(500_000)), 'optional-content-entries');
  });

  it('reads a visibility expression of 32 nested arrays and refuses 33', () => {
    const objects = numbered([`<</Type/OCMD/VE${nestedExpression(32, A)}>>`, `<</Type/OCMD/VE${nestedExpression(33, A)}>>`]);
    const content = reader(properties(''), objects);
    expect(summary(content.membership(pdfReference(20, 0)))).toBe('visible');
    expectLimit(() => content.membership(pdfReference(21, 0)), 'visibility-expression-depth');
  });

  it('holds the depth limit for an expression read before at a shallower depth', () => {
    // Object 30 is three arrays deep: met at depth 2 it reaches depth 4, at depth 30 depth 32, and at depth 31 depth 33.
    const objects = [
      { number: 30, body: nestedExpression(3, A) },
      { number: 20, body: '<</Type/OCMD/VE[/And 30 0 R]>>' },
      { number: 21, body: `<</Type/OCMD/VE${nestedExpression(29, '30 0 R')}>>` },
      { number: 22, body: `<</Type/OCMD/VE${nestedExpression(30, '30 0 R')}>>` },
    ];
    const content = reader(properties(''), objects);
    expect([summary(content.membership(pdfReference(20, 0))), summary(content.membership(pdfReference(21, 0)))]).toStrictEqual(['visible', 'visible']);
    expectLimit(() => content.membership(pdfReference(22, 0)), 'visibility-expression-depth');
    expectLimit(() => reader(properties(''), objects).membership(pdfReference(22, 0)), 'visibility-expression-depth');
    // A reader that refused an expression while reading it refuses it again rather than reading it as one that contains itself.
    const deep = reader(properties(''), [
      { number: 40, body: nestedExpression(33, A) },
      { number: 23, body: '<</Type/OCMD/VE 40 0 R>>' },
      { number: 24, body: `<</Type/OCMD/VE 40 0 R/OCGs[${A}]>>` },
    ]);
    expectLimit(() => deep.membership(pdfReference(23, 0)), 'visibility-expression-depth');
    expectLimit(() => deep.membership(pdfReference(24, 0)), 'visibility-expression-depth');
  });

  it('holds the depth limit through expressions that lead back to each other, in either order', () => {
    // Object 30 leads to 31 and holds 31 arrays; 31 leads back to 30. Entered at 31, 30 is at depth 2 and its arrays reach depth 33; entered at 30 first, nothing passes 32.
    const objects = [
      { number: 30, body: `[/Or 31 0 R ${nestedExpression(31, A)}]` },
      { number: 31, body: '[/Or 30 0 R]' },
      { number: 20, body: '<</Type/OCMD/VE 30 0 R>>' },
      { number: 21, body: '<</Type/OCMD/VE 31 0 R>>' },
    ];
    const first = reader(properties(''), objects);
    expect(summary(first.membership(pdfReference(20, 0)))).toBe('none optional-content');
    expectLimit(() => first.membership(pdfReference(21, 0)), 'visibility-expression-depth');
    expectLimit(() => reader(properties(''), objects).membership(pdfReference(21, 0)), 'visibility-expression-depth');
  });
});

// A full summary: visibility, warnings, completeness and whether renderers differ.
const whole = ({ visibility, warnings, complete, contested }: Membership): ReadonlyArray<unknown> => [visibility, warnings, complete, contested];

const dictionary = (number: number): string => `the membership dictionary ${String(number)} 0 R`;

const printedWarnings = (label: string): ReadonlyArray<InspectWarning> => [
  {
    code: 'optional-content',
    detail: `${label} reads an optional content group whose state printing could change, through its own PrintState or a usage application dictionary with Event Print; the default configuration's state is used`,
  },
  { code: 'content-unreadable', detail: `${label} reads an object that cannot be read, which is ignored` },
];

const unlistedWarning = (label: string): InspectWarning => ({
  code: 'optional-content',
  detail: `${label} reads an optional content group that OCProperties OCGs does not list, which has no effect`,
});

const malformedWarning = (label: string): InspectWarning => ({
  code: 'optional-content',
  detail: `${label} has a malformed visibility expression VE, so OCGs and P are used`,
});

describe('what a reader keeps of each reading', () => {
  it('gives every membership that reads a group read before the notes and state that group raised', () => {
    // Group 13 repeats a key, names an Intent that cannot be read and prints otherwise; group 14 is unlisted and repeats a key; group 15 is off.
    const objects = [
      { number: 13, body: '<</Type/OCG/Intent 90 0 R/Usage<</Print<</PrintState/OFF>>>>/Type/OCG>>' },
      { number: 14, body: '<</Type/OCG/Type/OCG>>' },
      { number: 15, body: '<</Type/OCG>>' },
      { number: 90, body: '<</Damaged' },
      ...numbered([
        '<</Type/OCMD/OCGs 13 0 R>>',
        '<</Type/OCMD/OCGs[13 0 R]>>',
        '<</Type/OCMD/OCGs 14 0 R/P/AllOff>>',
        '<</Type/OCMD/OCGs[14 0 R]/P/AllOff>>',
        '<</Type/OCMD/OCGs[15 0 R]/P/AllOn>>',
        '<</Type/OCMD/OCGs[15 0 R]/P/AnyOff>>',
      ]),
    ];
    const content = reader(properties('/OFF[15 0 R]', `${A} 13 0 R 15 0 R`), objects);
    // The second pass returns the memberships the reader kept from the first.
    const read = (): ReadonlyArray<ReadonlyArray<unknown>> =>
      [20, 21, 22, 23, 24, 25, 13, 14, 15].map(number => whole(content.membership(pdfReference(number, 0))));
    const expected = [
      ['visible', printedWarnings(dictionary(20)), false, true],
      ['visible', printedWarnings(dictionary(21)), false, true],
      ['none', [unlistedWarning(dictionary(22))], true, true],
      ['none', [unlistedWarning(dictionary(23))], true, true],
      ['hidden', [], true, true],
      ['visible', [], true, false],
      ['visible', printedWarnings('the optional content group 13 0 R'), false, true],
      ['none', [unlistedWarning('the optional content group 14 0 R')], true, true],
      ['hidden', [], true, false],
    ];
    expect([read(), read()]).toStrictEqual([expected, expected]);
  });

  it('gives every membership that reads an expression read before the value, notes and height it had', () => {
    // Expression 30 reads unlisted group 14 beside off group 15, 31 is malformed and 32 reads only the unlisted group; 33 holds 32 arrays, the most a membership can enter.
    const objects = [
      { number: 14, body: '<</Type/OCG>>' },
      { number: 15, body: '<</Type/OCG>>' },
      { number: 30, body: '[/And 15 0 R 14 0 R]' },
      { number: 31, body: '[/Not 15 0 R 15 0 R]' },
      { number: 32, body: '[/And 14 0 R]' },
      { number: 33, body: nestedExpression(32, '15 0 R') },
      ...numbered([
        '<</Type/OCMD/VE 30 0 R>>',
        '<</Type/OCMD/VE[/And 30 0 R]>>',
        `<</Type/OCMD/VE 31 0 R/OCGs[${A}]>>`,
        `<</Type/OCMD/VE[/Or 31 0 R]/OCGs[${A}]>>`,
      ]),
      { number: 24, body: '<</Type/OCMD/VE 32 0 R>>' },
      { number: 25, body: '<</Type/OCMD/VE[/Or 32 0 R]>>' },
      { number: 26, body: '<</Type/OCMD/VE 33 0 R>>' },
      { number: 27, body: '<</Type/OCMD/VE 33 0 R/OCGs[15 0 R]>>' },
      { number: 28, body: '<</Type/OCMD/VE[/Not 33 0 R]>>' },
    ];
    const content = reader(properties('/OFF[15 0 R]', `${A} 15 0 R`), objects);
    expect([20, 21, 22, 23, 24, 25, 26, 27].map(number => whole(content.membership(pdfReference(number, 0))))).toStrictEqual([
      ['hidden', [unlistedWarning(dictionary(20))], true, true],
      ['hidden', [unlistedWarning(dictionary(21))], true, true],
      ['visible', [malformedWarning(dictionary(22))], true, true],
      ['visible', [malformedWarning(dictionary(23))], true, true],
      ['none', [unlistedWarning(dictionary(24))], true, true],
      ['none', [unlistedWarning(dictionary(25))], true, true],
      ['hidden', [], true, true],
      ['hidden', [], true, true],
    ]);
    // Read again one array deeper, expression 33 would reach depth 33.
    expectLimit(() => content.membership(pdfReference(28, 0)), 'visibility-expression-depth');
  });

  it('gives memberships without warnings of their own the configuration warnings, completeness and their own visibility and contest', () => {
    // An ON that is not an array makes the configuration warn and incomplete; group B is off.
    const catalog = `/OCProperties<</OCGs[${A} ${B}]/D<</OFF[${B}]/ON 5>>>>`;
    const objects = numbered([
      `<</Type/OCMD/OCGs[${A}]>>`,
      `<</Type/OCMD/VE[/And ${A}]>>`,
      `<</Type/OCMD/OCGs[${B}]>>`,
      `<</Type/OCMD/VE[/And ${B}]>>`,
      '<</Type/OCMD>>',
      '<</Type/OCMD/OCGs[]/P/AllOn>>',
    ]);
    const content = reader(catalog, objects);
    const configuration: InspectWarning = {
      code: 'optional-content',
      detail: 'the optional content configuration has an OCGs, ON, OFF or AS entry that is not an array, so which groups are off is not known',
    };
    const read = (): ReadonlyArray<ReadonlyArray<unknown>> =>
      [20, 21, 22, 23, 24, 25, 20, 23].map(number => whole(content.membership(pdfReference(number, 0))));
    const expected = [
      ['visible', [configuration], false, false],
      ['visible', [configuration], false, true],
      ['hidden', [configuration], false, false],
      ['hidden', [configuration], false, true],
      ['none', [configuration], false, false],
      ['none', [configuration], false, true],
      ['visible', [configuration], false, false],
      ['hidden', [configuration], false, true],
    ];
    expect([read(), read()]).toStrictEqual([expected, expected]);
  });

  it('reads the print categories of every usage application that names a group, in any order, past the categories Table 102 does not define', () => {
    // Each group prints on unless Language, which none of the usage dictionaries holds, is among its categories.
    const usage = '/Usage<</Print<</PrintState/ON>>/View<</ViewState/ON>>/Export<</ExportState/ON>>>>';
    const objects = [13, 14, 15, 16].map(number => ({ number, body: `<</Type/OCG${usage}>>` }));
    const applications = [
      '<</Event/Print/Category[/Foo/Print/View/Export/Zoom]/OCGs[13 0 R 14 0 R 15 0 R 16 0 R]>>',
      '<</Event/Print/Category[/Bar/Language]/OCGs[14 0 R]>>',
      '<</Event/Print/Category[/Zoom/Export/View/Print/Baz/Language]/OCGs[15 0 R]>>',
      '<</Event/View/Category[/Language]/OCGs[16 0 R]>>',
    ];
    const catalog = properties(`/AS[${applications.join('')}]`, '13 0 R 14 0 R 15 0 R 16 0 R');
    expect(memberships(catalog, objects, [13, 14, 15, 16])).toStrictEqual(['visible', 'visible optional-content', 'visible optional-content', 'visible']);
  });

  it('reads once an expression that reads an expression read before', () => {
    // Expression 41 lists 99,000 entries: read once for the twelve membership dictionaries it is under, it stays under the limit of 1,000,000 entries; read again for each, it would pass it.
    const objects = [
      { number: 40, body: `[/Not ${B}]` },
      { number: 41, body: `[/And 40 0 R ${repeat(A, 98_998)}]` },
      ...numbered(['<</Type/OCMD/VE 40 0 R>>', ...Array.from({ length: 12 }, (_, index) => `<</Type/OCMD/VE 41 0 R/Name(${String(index)})>>`)]),
    ];
    const numbers = Array.from({ length: 13 }, (_, index) => 20 + index);
    expect(memberships(properties(`/OFF[${B}]`), objects, numbers)).toStrictEqual(numbers.map(() => 'visible'));
  });

  it('keeps what the operands of a malformed expression raised', () => {
    const objects = [{ number: 14, body: '<</Type/OCG>>' }, ...numbered([`<</Type/OCMD/VE[/Foo 14 0 R]/OCGs[${A}]>>`])];
    expect(whole(reader(properties(''), objects).membership(pdfReference(20, 0)))).toStrictEqual([
      'visible',
      [unlistedWarning(dictionary(20)), malformedWarning(dictionary(20))],
      true,
      true,
    ]);
  });

  it('marks every membership contested when the default configuration repeats a key, those without a warning of their own among them', () => {
    const content = reader(`/OCProperties<</OCGs[${A} ${B}]/D<<>>/D<</OFF[${B}]>>>>`, numbered([`<</Type/OCMD/OCGs[${A}]>>`]));
    expect([10, 11, 20].map(number => whole(content.membership(pdfReference(number, 0))))).toStrictEqual([
      ['visible', [], true, true],
      ['hidden', [], true, true],
      ['visible', [], true, true],
    ]);
  });

  it('reports the message of the first configuration object that cannot be read', () => {
    // BaseState is read before Intent, so object 31 fails first.
    const objects = [
      { number: 30, body: '<</Damaged' },
      { number: 31, body: '<</Other 1 2>>>>' },
    ];
    const document = textPdf({ pages: [{}], objects: [...GROUPS, ...objects], catalog: properties('/Intent[/View 30 0 R]/BaseState 31 0 R') });
    const messageOf = (number: number): string => {
      try {
        inOperation(() => document.objects.resolve(number, 0));
      } catch (error: unknown) {
        return error instanceof Error ? error.message : '';
      }
      return '';
    };
    const [first, second] = [messageOf(31), messageOf(30)];
    expect([first === second, first === '']).toStrictEqual([false, false]);
    expect(new OptionalContent(document).membership(pdfReference(10, 0)).warnings.map(warning => warning.detail)).toStrictEqual([
      `the optional content configuration reads 2 objects that cannot be read, the first: ${first}`,
    ]);
  });

  it('keeps the categories of a group that many usage applications name, each once, apart from those that look alike in fewer bits', () => {
    // Group 13 is named by 12 applications that all give Print; group 14 is off, and Language with an entry and an off View keep it off; group 15 prints off through View, which only the first of two applications names.
    const objects = [
      { number: 13, body: '<</Type/OCG/Usage<</Print<</PrintState/ON>>/Export<</ExportState/OFF>>>>>>' },
      { number: 14, body: '<</Type/OCG/Usage<</Language<</Lang(en)>>/View<</ViewState/OFF>>>>>>' },
      { number: 15, body: '<</Type/OCG/Usage<</View<</ViewState/OFF>>>>>>' },
    ];
    const applications = [
      ...Array.from({ length: 12 }, () => '<</Event/Print/Category[/Print]/OCGs[13 0 R]>>'),
      '<</Event/Print/Category[/Language/View]/OCGs[14 0 R]>>',
      '<</Event/Print/Category[/View]/OCGs[15 0 R]>>',
      '<</Event/Print/Category[/Print]/OCGs[15 0 R]>>',
    ];
    const catalog = properties(`/OFF[14 0 R]/AS[${applications.join('')}]`, '13 0 R 14 0 R 15 0 R');
    expect(memberships(catalog, objects, [13, 14, 15])).toStrictEqual(['visible', 'hidden', 'visible optional-content']);
  });

  it('reports the message of a configuration object that cannot be read when a reader reads the configuration again after a limit ended its first reading', () => {
    // OCGs, object 30, fails first; D, object 31, is too large for the first operation's 100,000 processed bytes, so that reading throws and the next reads the configuration again, meeting object 30 first once more.
    const objects = [
      { number: 30, body: '<</Damaged' },
      { number: 31, body: `<</ON[${repeat(A, 5000)}]>>` },
    ];
    const document = textPdf({ pages: [{}], objects: [...GROUPS, ...objects], catalog: '/OCProperties<</OCGs 30 0 R/D 31 0 R>>' });
    let message = '';
    try {
      inOperation(() => document.objects.resolve(30, 0));
    } catch (error: unknown) {
      message = error instanceof Error ? error.message : '';
    }
    const content = new OptionalContentOutsideOperation(document);
    expectLimit(
      () => withOperation([], { maxProcessedBytes: 100_000, maxImageBytes: 0 }, () => content.membership(pdfReference(10, 0))),
      'max-processed-bytes',
    );
    expect([message === '', inOperation(() => content.membership(pdfReference(10, 0))).warnings]).toStrictEqual([
      false,
      [
        { code: 'content-unreadable', detail: `the optional content configuration reads 1 objects that cannot be read, the first: ${message}` },
        unlistedWarning('the optional content group 10 0 R'),
      ],
    ]);
  });
});

describe('reasons of warnings', () => {
  it('gives the warning for configuration objects that cannot be read the reason of the first', () => {
    // The OCProperties of the document is an object whose cross-reference entry is misplaced.
    expect(new OptionalContent(unreadableContentInternals()).membership(pdfReference(13, 0)).warnings).toStrictEqual([
      {
        code: 'content-unreadable',
        detail: 'the optional content configuration reads 1 objects that cannot be read, the first: object 12 is not at its cross-reference offset',
        reason: 'xref-entry-offset',
      },
    ]);
  });

  it('gives the warning the reason of the first configuration object that cannot be read, which has none, and not that of a later one', () => {
    // BaseState is read before Intent, so object 30, which does not parse, fails before object 31, whose cross-reference entry is misplaced.
    const document = loadMisplaced(
      [
        {
          xref: 'classic',
          objects: [
            { number: 1, body: '<</Type/Catalog/Pages 2 0 R/OCProperties<</OCGs[10 0 R]/D<</BaseState 30 0 R/Intent[/View 31 0 R]>>>>>>' },
            { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
            { number: 3, body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 10 10]/Resources<<>>>>' },
            { number: 10, body: '<</Type/OCG/Name(A)>>' },
            { number: 30, body: '<</A [ 1 2' },
            { number: 31, body: '/View' },
          ],
          trailer: '/Root 1 0 R',
        },
      ],
      [31],
    );
    const parts = internalsOf(document);
    expect(parts === undefined ? undefined : new OptionalContent(parts).membership(pdfReference(10, 0)).warnings).toStrictEqual([
      { code: 'content-unreadable', detail: 'the optional content configuration reads 2 objects that cannot be read, the first: unexpected keyword endobj' },
    ]);
  });
});

describe('the groups a value names', () => {
  // Groups A on, B and C off, D listed with the intent Design only, U unlisted.
  const D = '13 0 R';
  const U = '14 0 R';
  const CATALOG = properties(`/OFF[${B} ${C}]`, `${A} ${B} ${C} ${D}`);
  const OTHERS: ReadonlyArray<TestObject> = [
    { number: 13, body: '<</Type/OCG/Name(D)/Intent/Design>>' },
    { number: 14, body: '<</Type/OCG/Name(U)>>' },
  ];

  // The groups each object number names, read in order by one reader.
  const groupsOf = (objects: ReadonlyArray<TestObject>, numbers: ReadonlyArray<number>, catalog = CATALOG): Array<ReadonlyArray<string>> => {
    const content = reader(catalog, [...OTHERS, ...objects]);
    return numbers.map(number => content.groupsOf(pdfReference(number, 0)));
  };

  it.each([
    ['a listed group', [], 10, ['10 0']],
    ['a group OCProperties does not list', [], 14, []],
    ['a group of an intent the configuration does not use', [], 13, []],
    ['a reference to a free object', [], 90, []],
    ['a dictionary that is neither a group nor a membership dictionary', [`<</Type/Other/OCGs[${A}]>>`], 20, []],
    // Table 99: P applies to the OCGs entries that have an effect.
    ['a membership dictionary whose OCGs lists an unlisted group beside a listed one', [`<</Type/OCMD/OCGs[${U} ${B} ${D}]>>`], 20, ['11 0']],
    ['a membership dictionary whose OCGs is a single group', [`<</Type/OCMD/OCGs ${C}>>`], 20, ['12 0']],
    // Whether a group's state shows or hides the content does not matter.
    ['a membership dictionary under AllOff', [`<</Type/OCMD/OCGs[${A} ${B}]/P/AllOff>>`], 20, ['10 0', '11 0']],
    ['a membership dictionary with Not', [`<</Type/OCMD/VE[/Not ${B}]>>`], 20, ['11 0']],
    // Table 99, NOTE 2: a valid VE is used in preference to OCGs and P, so A, which only OCGs names, takes no part.
    ['a membership dictionary with OCGs and a valid VE naming other groups', [`<</Type/OCMD/OCGs[${A}]/VE[/Or ${B} ${C}]>>`], 20, ['11 0', '12 0']],
    // A Not with two operands is malformed, so OCGs is used.
    ['a membership dictionary with OCGs and a malformed VE', [`<</Type/OCMD/OCGs[${A}]/VE[/Not ${B} ${C}]>>`], 20, ['10 0']],
    // A VE whose groups all have no effect is valid and gives the dictionary no effect, so OCGs is not used.
    ['a membership dictionary with OCGs and a VE of groups without effect', [`<</Type/OCMD/OCGs[${A}]/VE[/And ${U} ${D}]>>`], 20, []],
  ])('names for %s the listed groups with an effect', (_name, bodies, number, expected) => {
    expect(groupsOf(numbered(bodies), [number])).toStrictEqual([expected]);
  });

  it('names the groups of an expression at every depth, through references, in the order first named', () => {
    // Expression 30 is Not C; 31 names B and leads to 30 again, which adds nothing new.
    const objects = [
      { number: 30, body: `[/Not ${C}]` },
      { number: 31, body: `[/Or ${B} 30 0 R]` },
      ...numbered([`<</Type/OCMD/VE[/And 30 0 R [/Or 31 0 R ${A}] ${U}]>>`]),
    ];
    expect(groupsOf(objects, [20, 20])).toStrictEqual([
      ['12 0', '11 0', '10 0'],
      ['12 0', '11 0', '10 0'],
    ]);
  });

  it('names the groups of an expression that names another many times, collecting each once', () => {
    // Each of objects 30 to 59 names the next twice, so a reading that collected each reference wherever it is named would visit 2^30 expressions.
    const objects = [
      ...Array.from({ length: 30 }, (_, index) => ({ number: 30 + index, body: `[/And ${String(31 + index)} 0 R ${String(31 + index)} 0 R]` })),
      { number: 60, body: `[/Or ${A} ${C}]` },
      ...numbered(['<</Type/OCMD/VE 30 0 R>>']),
    ];
    expect(groupsOf(objects, [20])).toStrictEqual([['10 0', '12 0']]);
  });

  it('reads a visibility expression of 32 nested arrays and refuses 33, as membership does', () => {
    const objects = numbered([`<</Type/OCMD/VE${nestedExpression(32, B)}>>`, `<</Type/OCMD/VE${nestedExpression(33, B)}>>`]);
    const content = reader(CATALOG, [...OTHERS, ...objects]);
    expect(content.groupsOf(pdfReference(20, 0))).toStrictEqual(['11 0']);
    expectLimit(() => content.groupsOf(pdfReference(21, 0)), 'visibility-expression-depth');
  });

  it('reports each value whose reading meets an object that cannot be read each time it is given, with the groups it could read', () => {
    const objects = [
      { number: 20, body: `<</Type/OCMD/OCGs[${A}` },
      // Object 30 cannot be read, so the expression is malformed and OCGs, absent, is used.
      { number: 21, body: `<</Type/OCMD/VE[/And ${A} 30 0 R]>>` },
      { number: 30, body: `[/Or ${B}` },
      { number: 22, body: `<</Type/OCMD/OCGs[${A} 31 0 R]>>` },
      { number: 31, body: '<</Type/OCG' },
      { number: 23, body: `<</Type/OCMD/OCGs[${A} ${B}]>>` },
    ];
    const content = reader(CATALOG, [...OTHERS, ...objects]);
    const labels: Array<string> = [];
    const named = [20, 21, 22, 23, 20].map(number =>
      content.groupsOf(pdfReference(number, 0), label => {
        labels.push(label);
      }),
    );
    expect(named).toStrictEqual([[], [], ['10 0'], ['10 0', '11 0'], []]);
    expect(labels).toStrictEqual([
      'the optional content value 20 0 R',
      'the optional content value 21 0 R',
      'the optional content value 22 0 R',
      'the optional content value 20 0 R',
    ]);
  });

  it('reports a value written in place whose reading meets an object that cannot be read each time it is given', () => {
    const content = reader(CATALOG, [...OTHERS, { number: 30, body: `[${A}` }]);
    const value = pdfDictionary(
      parsedDictionaryEntries([
        [pdfName('Type').bytes, pdfName('OCMD')],
        [pdfName('OCGs').bytes, pdfReference(30, 0)],
      ]),
    );
    const labels: Array<string> = [];
    const named = [value, value].map(given =>
      content.groupsOf(given, label => {
        labels.push(label);
      }),
    );
    expect(named).toStrictEqual([[], []]);
    expect(labels).toStrictEqual(['an optional content value written in place', 'an optional content value written in place']);
  });

  it('names no group where no configuration is read', () => {
    expect([groupsOf([], [10], ''), groupsOf([], [10], '/OCProperties 5')]).toStrictEqual([[[]], [[]]]);
  });

  it('charges the arrays it reads to the entries membership charges', () => {
    // The configuration reads OCGs, 2 entries; membership then reads the dictionary's OCGs once and groupsOf once more.
    const catalog = properties('', `${A} ${B}`);
    const read = (count: number): ReadonlyArray<string> => {
      const content = reader(catalog);
      const value = pdfDictionary(
        parsedDictionaryEntries([
          [pdfName('Type').bytes, pdfName('OCMD')],
          [pdfName('OCGs').bytes, pdfArray(Array.from({ length: count }, () => pdfReference(10, 0)))],
        ]),
      );
      content.membership(value);
      return content.groupsOf(value);
    };
    expect(read(499_999)).toStrictEqual(['10 0']);
    expectLimit(() => read(500_000), 'optional-content-entries');
  });

  it('charges a single group as OCGs as one entry', () => {
    // The configuration reads OCGs, 2 entries, and membership the filler's OCGs, `count`; groupsOf then charges 1 for the single group.
    const catalog = properties('', `${A} ${B}`);
    const single = pdfDictionary(
      parsedDictionaryEntries([
        [pdfName('Type').bytes, pdfName('OCMD')],
        [pdfName('OCGs').bytes, pdfReference(11, 0)],
      ]),
    );
    const filled = (count: number): OptionalContent => {
      const content = reader(catalog);
      content.membership(
        pdfDictionary(
          parsedDictionaryEntries([
            [pdfName('Type').bytes, pdfName('OCMD')],
            [pdfName('OCGs').bytes, pdfArray(Array.from({ length: count }, () => pdfReference(10, 0)))],
          ]),
        ),
      );
      return content;
    };
    expect(filled(999_997).groupsOf(single)).toStrictEqual(['11 0']);
    const full = filled(999_998);
    expectLimit(() => full.groupsOf(single), 'optional-content-entries');
  });

  it('charges each visibility expression array it reads to the entries membership charges', () => {
    // A direct VE of `count` items is charged three times: membership evaluates it, groupsOf evaluates it again to check that it is valid, since only an expression reached through a reference is memoised, and then collects its groups. With the configuration's OCGs, 2 entries, that is 2 + 3 × count.
    const catalog = properties('', `${A} ${B}`);
    const read = (count: number): ReadonlyArray<string> => {
      const content = reader(catalog);
      const value = pdfDictionary(
        parsedDictionaryEntries([
          [pdfName('Type').bytes, pdfName('OCMD')],
          [pdfName('VE').bytes, pdfArray([pdfName('Or'), ...Array.from({ length: count - 1 }, () => pdfReference(10, 0))])],
        ]),
      );
      content.membership(value);
      return content.groupsOf(value);
    };
    expect(read(333_332)).toStrictEqual(['10 0']);
    expectLimit(() => read(333_333), 'optional-content-entries');
  });

  it('charges the groups each nested expression adds to the entries membership charges', () => {
    // A direct VE naming expression 30, of 3 items, `count` times is charged count + 1 by each of its three reads; expression 30 is charged 3 when membership evaluates it and 3 when groupsOf collects it once, and each of the `count` operands adds its 2 groups. With the configuration's OCGs, 2 entries, that is 5 × count + 11.
    const catalog = properties('', `${A} ${B}`);
    const read = (count: number): ReadonlyArray<string> => {
      const content = reader(catalog, [{ number: 30, body: `[/Or ${A} ${B}]` }]);
      const value = pdfDictionary(
        parsedDictionaryEntries([
          [pdfName('Type').bytes, pdfName('OCMD')],
          [pdfName('VE').bytes, pdfArray([pdfName('Or'), ...Array.from({ length: count }, () => pdfReference(30, 0))])],
        ]),
      );
      content.membership(value);
      return content.groupsOf(value);
    };
    expect(read(199_997)).toStrictEqual(['10 0', '11 0']);
    expectLimit(() => read(199_998), 'optional-content-entries');
  });
});
