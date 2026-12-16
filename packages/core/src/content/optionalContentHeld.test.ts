import type { TestObject } from '../testing/pdfBuilder.ts';

import { describe, expect, it } from 'vitest';

import { pdfReference } from '../object/pdfObject.ts';
import { inOperation } from '../testing/inOperation.ts';
import { textPdf } from '../testing/textPdf.ts';

import { OptionalContent } from './optionalContent.ts';

// Groups A, B and C as objects 10, 11 and 12, which OCProperties lists, and group U, object 13, which it does not.
const GROUPS: ReadonlyArray<TestObject> = [
  { number: 10, body: '<</Type/OCG/Name(A)>>' },
  { number: 11, body: '<</Type/OCG/Name(B)>>' },
  { number: 12, body: '<</Type/OCG/Name(C)>>' },
  { number: 13, body: '<</Type/OCG/Name(U)>>' },
];
const CATALOG = '/OCProperties<</OCGs[10 0 R 11 0 R 12 0 R]/D<<>>>>';

// The bytes one reader holds after reading the membership of each object number in turn, and after it gives them back.
const heldAfter = (objects: ReadonlyArray<TestObject>, numbers: ReadonlyArray<number>, catalog = CATALOG): ReadonlyArray<number> => {
  let current = 0;
  const content = new OptionalContent(textPdf({ pages: [{}], objects: [...GROUPS, ...objects], catalog }), 'default', {
    reserve: bytes => {
      current += bytes;
    },
    release: bytes => {
      current -= bytes;
    },
  });
  for (const number of numbers) {
    inOperation(() => content.membership(pdfReference(number, 0)));
  }
  const held = current;
  content.releaseHeld();
  return [held, current];
};

// The detail of the warning a membership dictionary written as object `number` gets for naming group U.
const unlisted = (number: number): string =>
  `the membership dictionary ${String(number)} 0 R reads an optional content group that OCProperties OCGs does not list, which has no effect`;

// A catalog whose default configuration's AS holds one usage application dictionary with Event Print naming `groups`.
const asEntries = (groups: string): string => `/OCProperties<</OCGs[10 0 R 11 0 R 12 0 R]/D<</AS[<</Event/Print/Category[/Print]/OCGs[${groups}]>>]>>>>`;

// The bytes a membership dictionary written as object `number` counts for the warning it keeps for reading an object that cannot be read.
const unreadableWarning = (number: number): number =>
  96 + 2 * `the membership dictionary ${String(number)} 0 R reads an object that cannot be read, which is ignored`.length;

describe('what an optional content reader holds', () => {
  it('counts the configuration, each group and membership read once, and the visibility shared by memberships that raise no warning', () => {
    // The configuration: 192, and 96 for each of the three groups it lists. Reading A: 96 for the group, 192 for the shared visible membership and 96 for A's entry by reference; B adds its group and its entry and shares the membership; reading A again adds nothing.
    expect([heldAfter([], [10]), heldAfter([], [10, 11, 10])]).toStrictEqual([
      [864, 0],
      [1056, 0],
    ]);
  });

  it('counts each membership that keeps a warning of its own with its warning, and the group it names once', () => {
    // Each of 20 and 21 names U, which the configuration does not list: U's group read once, 96, and each dictionary's entry, 96, and membership, 192, with its warning, 96 and two bytes for each code unit of its detail.
    const dictionaries = [20, 21].map(number => ({ number, body: '<</Type/OCMD/OCGs[13 0 R]>>' }));
    const own = (number: number): number => 96 + 192 + 96 + 2 * unlisted(number).length;
    expect([unlisted(20).length, heldAfter(dictionaries, [20]), heldAfter(dictionaries, [20, 21, 20])]).toStrictEqual([
      122,
      [480 + 96 + own(20), 0],
      [480 + 96 + own(20) + own(21), 0],
    ]);
  });

  it('counts the print categories of each listed group a usage application dictionary with Event Print names', () => {
    // The configuration's AS names A, then A and B: one entry for each group named, 96 each.
    expect([heldAfter([], [12], asEntries('10 0 R')), heldAfter([], [12], asEntries('10 0 R 11 0 R 10 0 R'))]).toStrictEqual([
      [864 + 96, 0],
      [864 + 2 * 96, 0],
    ]);
  });

  it('counts an object it cannot read with its failure’s message, once however often it is named', () => {
    // 20 names object 14, which does not parse, and so keeps the warning of an object that cannot be read; 21 names it beside A and reads the failure kept.
    const objects = [
      { number: 14, body: '<</Type/OCG' },
      { number: 20, body: '<</Type/OCMD/OCGs[14 0 R]>>' },
      { number: 21, body: '<</Type/OCMD/OCGs[14 0 R 10 0 R]>>' },
    ];
    const parts = textPdf({ pages: [{}], objects: [...GROUPS, ...objects], catalog: CATALOG });
    const message = ((): string => {
      try {
        inOperation(() => parts.objects.resolve(14, 0));
      } catch (error: unknown) {
        return error instanceof Error ? error.message : '';
      }
      return '';
    })();
    // The configuration, 480; the failure, 96, 64 and its message; and 20's entry and membership with its warning. 21 adds A's group, its entry and a membership with its warning, and nothing for the failure.
    const once = 480 + 96 + 64 + 2 * message.length + 96 + 192 + unreadableWarning(20);
    expect([message.length > 0, heldAfter(objects, [20]), heldAfter(objects, [20, 21, 20])]).toStrictEqual([
      true,
      [once, 0],
      [once + 96 + 96 + 192 + unreadableWarning(21), 0],
    ]);
  });
});
