import type { PdfDirectObject } from '../object/pdfObject.ts';
import type { TestObject } from '../testing/pdfBuilder.ts';
import type { Membership } from './optionalContent.ts';

import { describe, expect, it } from 'vitest';

import { ResourceLimitError } from '../error/resourceLimitError.ts';
import { parsedDictionaryEntries } from '../object/pdfDictionaryEntries.ts';
import { pdfArray, pdfDictionary, pdfName, pdfReference } from '../object/pdfObject.ts';
import { textPdf } from '../testing/textPdf.ts';

import { OptionalContent } from './optionalContent.ts';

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
const reader = (catalog: string, objects: ReadonlyArray<TestObject> = []): OptionalContent =>
  new OptionalContent(textPdf({ pages: [{}], objects: [...GROUPS, ...objects], catalog }));

const summary = ({ visibility, warnings, complete }: Membership): string =>
  [visibility, ...warnings.map(warning => warning.code), ...(complete ? [] : ['incomplete'])].join(' ');

// The membership of each object number, read in order by one reader.
const memberships = (catalog: string, objects: ReadonlyArray<TestObject>, numbers: ReadonlyArray<number>): Array<string> => {
  const content = reader(catalog, objects);
  return numbers.map(number => summary(content.membership(pdfReference(number, 0))));
};

// Membership dictionaries numbered from 20, one per body.
const numbered = (bodies: ReadonlyArray<string>): Array<TestObject> => bodies.map((body, index) => ({ number: 20 + index, body }));

const each = (objects: ReadonlyArray<TestObject>): Array<number> => objects.map(object => object.number);

// A visibility expression whose given levels of arrays wrap the expression written as `inner`.
const nestedExpression = (levels: number, inner: string): string => '[/And '.repeat(levels) + inner + ']'.repeat(levels);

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

  it('warns when OCProperties has no default configuration and reads every listed group as on', () => {
    expect(memberships(`/OCProperties<</OCGs[${A}]>>`, [], [10])).toStrictEqual(['visible optional-content']);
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
  ])('warns of a usage application dictionary with Event %s only when printing could change a state', (_name, application, usage, expected) => {
    // Table 103: each category of a usage application dictionary for Print yields a recommended state; a printing application uses the default configuration (8.11.4.5), so the state stays as D gives it.
    const objects = [{ number: 13, body: `<</Type/OCG/Name(D)/Usage<<${usage}>>>>` }];
    expect(memberships(properties(`/AS[<<${application}/OCGs[13 0 R]>>]`, `${A} 13 0 R`), objects, [13, 10])).toStrictEqual([expected, 'visible']);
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
  ])('reads OCGs and P instead of a visibility expression with %s, with a warning', (_name, expression) => {
    // A or B under AnyOn is visible; each malformed expression read as if valid would hide it, from Not A, from B alone or from an empty And.
    const objects = numbered([`<</Type/OCMD/VE${expression}/OCGs[${A} ${B}]>>`, `<</Type/OCMD/VE${expression}>>`]);
    expect(memberships(CATALOG, [...objects, { number: 30, body: `<</Type/OCMD/OCGs[${A}]>>` }], each(objects))).toStrictEqual([
      'visible optional-content',
      'none optional-content',
    ]);
  });

  it('leaves operands with no effect out of an expression', () => {
    // 8.11.2.3 gives an unused group no effect, as Table 99 does a null entry; an expression left with no operand has none either.
    const objects = numbered([
      `<</Type/OCMD/VE[/And ${A} null 90 0 R]/OCGs[${B}]>>`,
      `<</Type/OCMD/VE[/Not null]/OCGs[${B}]>>`,
      `<</Type/OCMD/VE[/Or ${B} [/Not 13 0 R]]/OCGs[${A}]>>`,
    ]);
    expect(
      memberships(properties(`/OFF[${B} ${C}]`, `${A} ${B} ${C} 13 0 R`), [...objects, { number: 13, body: '<</Type/OCG/Intent/Design>>' }], each(objects)),
    ).toStrictEqual(['visible', 'none', 'hidden']);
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

  it('reads a membership written in place once however often it is met', () => {
    // 200 entries read 10,000 times would pass the limit of 1,000,000 entries; one reading does not.
    const groups = Array.from({ length: 200 }, () => A).join(' ');
    const document = textPdf({ pages: [{}], objects: [...GROUPS, { number: 20, body: `<</MC0<</Type/OCMD/OCGs[${groups}]/P/AllOn>>>>` }], catalog: CATALOG });
    const holder = document.objects.resolve(20, 0);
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
    expect(() => reader(catalog).membership(repeated(1_000_000))).toThrow(expect.objectContaining({ reason: 'optional-content-entries' }));
    expect(() => reader(catalog).membership(repeated(1_000_000))).toThrow(ResourceLimitError);
  });

  it('counts the entries of every membership dictionary read toward one budget', () => {
    const content = reader(properties('', A));
    expect(summary(content.membership(repeated(500_000)))).toBe('visible');
    expect(() => content.membership(repeated(500_000))).toThrow(expect.objectContaining({ reason: 'optional-content-entries' }));
  });

  it('reads a visibility expression of 32 nested arrays and refuses 33', () => {
    const objects = numbered([`<</Type/OCMD/VE${nestedExpression(32, A)}>>`, `<</Type/OCMD/VE${nestedExpression(33, A)}>>`]);
    const content = reader(properties(''), objects);
    expect(summary(content.membership(pdfReference(20, 0)))).toBe('visible');
    expect(() => content.membership(pdfReference(21, 0))).toThrow(expect.objectContaining({ reason: 'visibility-expression-depth' }));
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
    expect(() => content.membership(pdfReference(22, 0))).toThrow(expect.objectContaining({ reason: 'visibility-expression-depth' }));
    expect(() => reader(properties(''), objects).membership(pdfReference(22, 0))).toThrow(expect.objectContaining({ reason: 'visibility-expression-depth' }));
  });
});
