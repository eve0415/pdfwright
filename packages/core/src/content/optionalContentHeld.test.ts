import type { PdfDirectObject } from '../object/pdfObject.ts';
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

// The configuration of CATALOG: 192, the View intent it uses by default, 96 and 2 bytes a code unit, and 96 for each of the three groups it lists.
const CONFIGURATION = 584;

// The bytes one reader holds after reading the membership of each object number in turn, by reference or, with `direct`, as the dictionary the object holds, and after it gives them back.
const heldAfter = (
  objects: ReadonlyArray<TestObject>,
  numbers: ReadonlyArray<number>,
  catalog = CATALOG,
  direct = false,
  read: 'membership' | 'groups' = 'membership',
): ReadonlyArray<number> => {
  let current = 0;
  const parts = textPdf({ pages: [{}], objects: [...GROUPS, ...objects], catalog });
  const content = new OptionalContent(parts, 'default', {
    reserve: bytes => {
      current += bytes;
    },
    release: bytes => {
      current -= bytes;
    },
  });
  const valueOf = (number: number): PdfDirectObject => {
    if (!direct) {
      return pdfReference(number, 0);
    }
    const object = inOperation(() => parts.objects.resolve(number, 0));
    if (object.kind !== 'dictionary') {
      throw new Error(`object ${String(number)} is not a dictionary`);
    }
    return object;
  };
  for (const number of numbers) {
    inOperation(() => (read === 'membership' ? content.membership(valueOf(number)) : content.groupsOf(valueOf(number))));
  }
  const held = current;
  content.releaseHeld();
  return [held, current];
};

// Membership dictionaries 20 and 21, each naming group U, which the configuration does not list, so that each keeps a warning of its own.
const UNLISTED: ReadonlyArray<TestObject> = [20, 21].map(number => ({ number, body: '<</Type/OCMD/OCGs[13 0 R]>>' }));

// A catalog whose default configuration's AS holds one usage application dictionary with Event Print naming `groups`.
const asEntries = (groups: string): string => `/OCProperties<</OCGs[10 0 R 11 0 R 12 0 R]/D<</AS[<</Event/Print/Category[/Print]/OCGs[${groups}]>>]>>>>`;

// A catalog whose default configuration has the Intent entry `intent`.
const intents = (intent: string): string => `/OCProperties<</OCGs[10 0 R 11 0 R 12 0 R]/D<</Intent${intent}>>>>`;

describe('what an optional content reader holds', () => {
  it('counts the configuration, each group and membership read once, and the visibility shared by memberships that raise no warning', () => {
    // Reading A: 96 for the group, 192 for the shared visible membership and 96 for A's entry by reference; B adds its group and its entry and shares the membership; reading A again adds nothing.
    expect([heldAfter([], [10]), heldAfter([], [10, 11, 10])]).toStrictEqual([
      [CONFIGURATION + 96 + 192 + 96, 0],
      [CONFIGURATION + 2 * (96 + 96) + 192, 0],
    ]);
  });

  it('counts a membership read from a dictionary written in place once for each dictionary', () => {
    // 20 and 21 are separate dictionaries naming A, each counted at its entry, 96, and sharing the visible membership.
    const direct = [20, 21].map(number => ({ number, body: '<</Type/OCMD/OCGs[10 0 R]>>' }));
    expect([heldAfter(direct, [20], CATALOG, true), heldAfter(direct, [20, 21, 20], CATALOG, true)]).toStrictEqual([
      [CONFIGURATION + 96 + 192 + 96, 0],
      [CONFIGURATION + 96 + 192 + 2 * 96, 0],
    ]);
  });

  it('counts each membership that keeps a warning of its own with its warning, and the group it names once', () => {
    // U's group is read once, 96; each dictionary adds its entry, 96, and a membership, 192, with its warning, 96 and two bytes for each of the 122 code units of its detail.
    const own = 96 + 192 + 96 + 2 * 122;
    expect([heldAfter(UNLISTED, [20]), heldAfter(UNLISTED, [20, 21, 20])]).toStrictEqual([
      [CONFIGURATION + 96 + own, 0],
      [CONFIGURATION + 96 + 2 * own, 0],
    ]);
  });

  it('counts a slot for each warning of the configuration that a membership with warnings of its own copies', () => {
    // BaseState OFF gives the configuration a warning of 62 code units; each membership copies it, 16, beside its own warning.
    const catalog = '/OCProperties<</OCGs[10 0 R 11 0 R 12 0 R]/D<</BaseState/OFF>>>>';
    const configuration = CONFIGURATION + 96 + 2 * 62;
    const own = 96 + 192 + 16 + 96 + 2 * 122;
    expect([heldAfter(UNLISTED, [20], catalog), heldAfter(UNLISTED, [20, 21], catalog)]).toStrictEqual([
      [configuration + 96 + own, 0],
      [configuration + 96 + 2 * own, 0],
    ]);
  });

  it('counts each intent the configuration uses', () => {
    // Design alone, 96 and 12, gives a warning of 85 code units, under which A has no effect; Design and View, 96 and 12 and 96 and 8, give one of 91, under which A is visible. Either way reading A counts its group, a shared membership and its entry.
    const configuration = 192 + 3 * 96;
    expect([heldAfter([], [10], intents('/Design')), heldAfter([], [10], intents('[/Design/View]'))]).toStrictEqual([
      [configuration + 108 + 96 + 2 * 85 + 96 + 192 + 96, 0],
      [configuration + 108 + 104 + 96 + 2 * 91 + 96 + 192 + 96, 0],
    ]);
  });

  it('counts the print categories of each listed group a usage application dictionary with Event Print names', () => {
    // The configuration's AS names A, then A and B: one entry for each group named, 96 each. Reading C counts as reading A does without them.
    expect([heldAfter([], [12], asEntries('10 0 R')), heldAfter([], [12], asEntries('10 0 R 11 0 R 10 0 R'))]).toStrictEqual([
      [CONFIGURATION + 96 + 192 + 96 + 96, 0],
      [CONFIGURATION + 96 + 192 + 96 + 2 * 96, 0],
    ]);
  });

  it('counts each visibility expression read through a reference once, however many memberships name it', () => {
    // Membership dictionaries 20 and 21 name expression 30, And of A and B, and 22 names expression 31, Or of A and B; each is visible, and a VE makes the shared membership a contested one.
    const objects = [
      { number: 20, body: '<</Type/OCMD/VE 30 0 R>>' },
      { number: 21, body: '<</Type/OCMD/VE 30 0 R>>' },
      { number: 22, body: '<</Type/OCMD/VE 31 0 R>>' },
      { number: 30, body: '[/And 10 0 R 11 0 R]' },
      { number: 31, body: '[/Or 10 0 R 11 0 R]' },
    ];
    // A's and B's groups, 96 each, and the shared membership, 192; each expression read adds its entry, 96, and each membership dictionary its own, 96.
    expect([heldAfter(objects, [20]), heldAfter(objects, [20, 21, 22])]).toStrictEqual([
      [CONFIGURATION + 2 * 96 + 192 + 96 + 96, 0],
      [CONFIGURATION + 2 * 96 + 192 + 2 * 96 + 3 * 96, 0],
    ]);
  });

  it('counts each value groupsOf reads with the groups it names, once however often it is read, and each expression it collects through a reference once', () => {
    // 20 names A and B in OCGs, read by reference and as the dictionary it holds, 21 names them through expression 30, and 22 names the unlisted group U.
    const objects = [
      { number: 20, body: '<</Type/OCMD/OCGs[10 0 R 11 0 R]>>' },
      { number: 21, body: '<</Type/OCMD/VE 30 0 R>>' },
      { number: 22, body: '<</Type/OCMD/OCGs[13 0 R]>>' },
      { number: 30, body: '[/And 10 0 R 11 0 R]' },
    ];
    // A's and B's groups, 96 each; a list of two groups kept, 96 for its entry, 32 for the list and 48 for each group.
    const groups = 2 * 96;
    const list = 96 + 32 + 2 * 48;
    expect([
      heldAfter(objects, [20], CATALOG, false, 'groups'),
      heldAfter(objects, [20, 20], CATALOG, false, 'groups'),
      heldAfter(objects, [20], CATALOG, true, 'groups'),
      // The expression read, 96, and its list, beside the list of 21.
      heldAfter(objects, [21, 21], CATALOG, false, 'groups'),
      // U's group, 96, and an empty list, 96 for its entry alone.
      heldAfter(objects, [22], CATALOG, false, 'groups'),
    ]).toStrictEqual([
      [CONFIGURATION + groups + list, 0],
      [CONFIGURATION + groups + list, 0],
      [CONFIGURATION + groups + list, 0],
      [CONFIGURATION + groups + 96 + 2 * list, 0],
      [CONFIGURATION + 96 + 96, 0],
    ]);
  });

  it('takes the configuration again at the next membership when its take is refused', () => {
    // The configuration's own take is 192, 104 for the View intent and nothing for warnings; its three group states, 96 each, are taken before it, and again when it is read again.
    const own = 192 + 104;
    const taken: Array<number> = [];
    let refused = false;
    const content = new OptionalContent(textPdf({ pages: [{}], objects: GROUPS, catalog: CATALOG }), 'default', {
      reserve: bytes => {
        if (bytes === own && !refused) {
          refused = true;
          throw new RangeError('refused');
        }
        taken.push(bytes);
      },
      release: () => undefined,
    });
    expect(() => inOperation(() => content.membership(pdfReference(10, 0)))).toThrow(RangeError);
    inOperation(() => content.membership(pdfReference(10, 0)));
    // A's group, the shared membership and A's entry follow the configuration taken again.
    expect(taken).toStrictEqual([96, 96, 96, 96, 96, 96, own, 96, 192, 96]);
  });

  it('counts an object it cannot read with its failure’s message, once however often it is named', () => {
    // 20 names object 14, which does not parse, and so keeps a warning of 86 code units for it; 21 names it beside A and reads the failure kept.
    const objects = [
      { number: 14, body: '<</Type/OCG' },
      { number: 20, body: '<</Type/OCMD/OCGs[14 0 R]>>' },
      { number: 21, body: '<</Type/OCMD/OCGs[14 0 R 10 0 R]>>' },
    ];
    // The failure, 96, 64 and two bytes for each of the 31 code units of its message; 20's entry and membership with its warning. 21 adds A's group, its entry and a membership with its warning, and nothing for the failure.
    const failure = 96 + 64 + 2 * 31;
    const unreadable = 96 + 2 * 86;
    expect([heldAfter(objects, [20]), heldAfter(objects, [20, 21, 20])]).toStrictEqual([
      [CONFIGURATION + failure + 96 + 192 + unreadable, 0],
      [CONFIGURATION + failure + 96 + 192 + unreadable + 96 + 96 + 192 + unreadable, 0],
    ]);
  });
});
