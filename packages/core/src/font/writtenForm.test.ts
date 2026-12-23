import type { PdfDirectObject, PdfObject } from '../object/pdfObject.ts';

import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { sameBytes } from '../bytes/compareBytes.ts';
import { parsedDictionaryEntries } from '../object/pdfDictionaryEntries.ts';
import { PdfDictionaryEntries, pdfArray, pdfDictionary, pdfInteger, pdfName, pdfReal, pdfReference, pdfString } from '../object/pdfObject.ts';
import { latin1Bytes } from '../testing/pdfBuilder.ts';

import { compareFontValues, compareWithForm, MAX_COMPARED_FONT_STEPS } from './fontValueComparison.ts';
import { writtenForm } from './writtenForm.ts';

// The eight bytes of a double, most significant first.
const ZERO = [0, 0, 0, 0, 0, 0, 0, 0];
const ONE = [0x3f, 0xf0, 0, 0, 0, 0, 0, 0];
const ONE_AND_A_HALF = [0x3f, 0xf8, 0, 0, 0, 0, 0, 0];
// 2^52 and -2^52 as doubles: exponent 1023 + 52 = 0x433, a zero fraction.
const TWO_TO_THE_52 = [0x43, 0x30, 0, 0, 0, 0, 0, 0];
const MINUS_TWO_TO_THE_52 = [0xc3, 0x30, 0, 0, 0, 0, 0, 0];

const dictionary = (entries: ReadonlyArray<readonly [string, PdfDirectObject]>): PdfDirectObject =>
  pdfDictionary(new PdfDictionaryEntries(entries.map(([key, value]) => [latin1Bytes(key), value])));

// An integer beyond the 32-bit range `pdfInteger` accepts, which a value built by hand can hold.
const wideInteger = (value: number): PdfDirectObject => ({ kind: 'integer', value });

const invalid = (text: string, reason: 'malformed-number' | 'unknown-keyword'): PdfDirectObject => ({ kind: 'invalid', bytes: latin1Bytes(text), reason });

// The form of `value` within a limit no value here reaches, as bytes, steps on the left and steps on the right.
const formOf = (value: PdfObject, limit = 1_000_000): [Array<number> | undefined, number, number] => {
  const { bytes, left, right } = writtenForm(value, limit);
  return [bytes === undefined ? undefined : [...bytes], left, right];
};

// `leaf` inside `depth` arrays of one item each.
const nestedArrays = (leaf: PdfDirectObject, depth: number): PdfDirectObject => {
  let value = leaf;
  for (let level = 0; level < depth; level++) {
    value = pdfArray([value]);
  }
  return value;
};

// `leaf` inside `depth` dictionaries, each holding the next as A.
const nestedDictionaries = (leaf: PdfDirectObject, depth: number): PdfDirectObject => {
  let value = leaf;
  for (let level = 0; level < depth; level++) {
    value = dictionary([['A', value]]);
  }
  return value;
};

// An array of `count` integers 0, which takes 1 step and 1 more for each item.
const zeros = (count: number): PdfDirectObject => pdfArray(Array.from({ length: count }, () => pdfInteger(0)));

describe('the canonical form of a value', () => {
  it('writes each scalar kind under its own tag, a real as a double and an integer as its zigzag value', () => {
    expect([
      formOf({ kind: 'null' }),
      formOf({ kind: 'boolean', value: false }),
      formOf({ kind: 'boolean', value: true }),
      formOf(pdfInteger(1)),
      formOf(pdfReal(1)),
      formOf(pdfReal(1.5)),
    ]).toStrictEqual([
      [[0], 1, 1],
      [[1], 1, 1],
      [[2], 1, 1],
      [[3, 2], 1, 1],
      [[4, ...ONE], 1, 1],
      [[4, ...ONE_AND_A_HALF], 1, 1],
    ]);
  });

  it('writes an integer and a real of the same value apart, and a real given as an exact length as the double nearest to it', () => {
    const exact = writtenForm(pdfReal({ numerator: 3n, denominator: 2n }), MAX_COMPARED_FONT_STEPS).bytes;
    const double = writtenForm(pdfReal(1.5), MAX_COMPARED_FONT_STEPS).bytes;
    const integer = writtenForm(pdfInteger(1), MAX_COMPARED_FONT_STEPS).bytes;
    const real = writtenForm(pdfReal(1), MAX_COMPARED_FONT_STEPS).bytes;
    expect([exact === undefined ? undefined : [...exact], exact !== undefined && double !== undefined && sameBytes(exact, double)]).toStrictEqual([
      [4, ...ONE_AND_A_HALF],
      true,
    ]);
    expect(integer !== undefined && real !== undefined && sameBytes(integer, real)).toBe(false);
  });

  it('writes an integer as its zigzag value, 2v for 0 or more and -2v - 1 below, seven bits a byte with the low bits first', () => {
    expect([
      formOf(pdfInteger(-1)),
      formOf(pdfInteger(-2)),
      formOf(pdfInteger(63)),
      formOf(pdfInteger(-64)),
      formOf(pdfInteger(64)),
      formOf(pdfInteger(-65)),
    ]).toStrictEqual([
      [[3, 1], 1, 1],
      [[3, 3], 1, 1],
      [[3, 126], 1, 1],
      [[3, 127], 1, 1],
      [[3, 0x80, 0x01], 1, 1],
      [[3, 0x81, 0x01], 1, 1],
    ]);
  });

  it('writes an integer and its negation apart', () => {
    const forms = [1, -1, 2, -2].map(value => writtenForm(pdfInteger(value), MAX_COMPARED_FONT_STEPS).bytes);
    expect(forms.map(bytes => forms.filter(other => bytes !== undefined && other !== undefined && sameBytes(bytes, other)).length)).toStrictEqual([1, 1, 1, 1]);
  });

  it('writes an integer of magnitude 2^52 - 1 as a varint and one of magnitude 2^52 as a double under a tag of its own', () => {
    // 2 * (2^52 - 1) = 2^53 - 2 is 52 one bits above a zero bit, and -2 * -(2^52 - 1) - 1 = 2^53 - 3 is 51 one bits above 01: eight bytes of seven bits each.
    expect([
      formOf(wideInteger(4_503_599_627_370_495)),
      formOf(wideInteger(-4_503_599_627_370_495)),
      formOf(wideInteger(4_503_599_627_370_496)),
      formOf(wideInteger(-4_503_599_627_370_496)),
    ]).toStrictEqual([
      [[3, 0xfe, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x0f], 1, 1],
      [[3, 0xfd, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x0f], 1, 1],
      [[13, ...TWO_TO_THE_52], 1, 1],
      [[13, ...MINUS_TWO_TO_THE_52], 1, 1],
    ]);
  });

  it('writes an integer of 2^52 apart from the real of that value', () => {
    const integer = writtenForm(wideInteger(4_503_599_627_370_496), MAX_COMPARED_FONT_STEPS).bytes;
    const real = writtenForm(pdfReal(4_503_599_627_370_496), MAX_COMPARED_FONT_STEPS).bytes;
    expect([formOf(pdfReal(4_503_599_627_370_496)), integer !== undefined && real !== undefined && sameBytes(integer, real)]).toStrictEqual([
      [[4, ...TWO_TO_THE_52], 1, 1],
      false,
    ]);
  });

  it('writes -0 as 0, as an integer and as a real', () => {
    expect([formOf(pdfInteger(-0)), formOf(pdfInteger(0)), formOf(pdfReal(-0)), formOf(pdfReal({ numerator: 0n, denominator: 5n }))]).toStrictEqual([
      [[3, 0], 1, 1],
      [[3, 0], 1, 1],
      [[4, ...ZERO], 1, 1],
      [[4, ...ZERO], 1, 1],
    ]);
  });

  it('gives no bytes for a NaN integer or real, alone or inside a container, having counted the steps of the whole value', () => {
    expect([
      formOf({ kind: 'integer', value: Number.NaN }),
      formOf({ kind: 'real', value: Number.NaN }),
      formOf({ kind: 'real', value: { numerator: 0n, denominator: 0n } }),
      formOf(pdfArray([pdfInteger(1), { kind: 'integer', value: Number.NaN }, pdfInteger(2)])),
    ]).toStrictEqual([
      [undefined, 1, 1],
      [undefined, 1, 1],
      [undefined, 1, 1],
      [undefined, 4, 4],
    ]);
  });

  it('counts the steps of a whole dictionary holding a NaN, whichever key the NaN is under', () => {
    // The dictionary, three keys of 1 byte and three values take 7 steps.
    const nanFirst = dictionary([
      ['A', { kind: 'real', value: Number.NaN }],
      ['B', pdfInteger(0)],
      ['C', pdfInteger(0)],
    ]);
    const nanLast = dictionary([
      ['A', pdfInteger(0)],
      ['B', pdfInteger(0)],
      ['C', { kind: 'real', value: Number.NaN }],
    ]);
    expect([formOf(nanFirst), formOf(nanLast)]).toStrictEqual([
      [undefined, 7, 7],
      [undefined, 7, 7],
    ]);
  });

  it('writes a literal and a hexadecimal string apart, and a name apart from an invalid token of the same bytes, each byte a step', () => {
    expect([
      formOf(pdfString(latin1Bytes('AB'))),
      formOf(pdfString(latin1Bytes('AB'), 'hex')),
      formOf(pdfName('AB')),
      formOf(invalid('AB', 'malformed-number')),
      formOf(pdfString(new Uint8Array())),
    ]).toStrictEqual([
      [[7, 2, 0x41, 0x42], 3, 3],
      [[8, 2, 0x41, 0x42], 3, 3],
      [[5, 2, 0x41, 0x42], 3, 3],
      [[6, 2, 0x41, 0x42], 3, 3],
      [[7, 0], 1, 1],
    ]);
  });

  it('writes two invalid tokens that differ only in their reason alike', () => {
    expect(formOf(invalid('1.2.3', 'malformed-number'))).toStrictEqual(formOf(invalid('1.2.3', 'unknown-keyword')));
  });

  it('writes a reference as its object number and generation, without following it', () => {
    expect([formOf(pdfReference(5, 0)), formOf(pdfReference(5, 1)), formOf(pdfReference(6, 0)), formOf(pdfReference(300, 2))]).toStrictEqual([
      [[9, 5, 0], 1, 1],
      [[9, 5, 1], 1, 1],
      [[9, 6, 0], 1, 1],
      [[9, 0xac, 0x02, 2], 1, 1],
    ]);
  });

  it('writes an array as its length and its items in order', () => {
    expect([formOf(pdfArray([pdfInteger(1), pdfInteger(2)])), formOf(pdfArray([pdfInteger(2), pdfInteger(1)])), formOf(pdfArray([]))]).toStrictEqual([
      [[10, 2, 3, 2, 3, 4], 3, 3],
      [[10, 2, 3, 4, 3, 2], 3, 3],
      [[10, 0], 1, 1],
    ]);
  });

  it("writes a dictionary's entries in the order of their keys' bytes, whatever order they were inserted in, each key byte a step", () => {
    const sorted = dictionary([
      ['A', pdfInteger(1)],
      ['AB', pdfInteger(2)],
      ['B', pdfInteger(1)],
    ]);
    const shuffled = dictionary([
      ['B', pdfInteger(1)],
      ['AB', pdfInteger(2)],
      ['A', pdfInteger(1)],
    ]);
    expect([formOf(sorted), formOf(shuffled)]).toStrictEqual([
      [[11, 3, 1, 0x41, 3, 2, 2, 0x41, 0x42, 3, 4, 1, 0x42, 3, 2], 8, 8],
      [[11, 3, 1, 0x41, 3, 2, 2, 0x41, 0x42, 3, 4, 1, 0x42, 3, 2], 8, 8],
    ]);
  });

  it('leaves a null dictionary entry out of the bytes and counts it as a step with the value on the left only', () => {
    const withNull = dictionary([
      ['A', { kind: 'null' }],
      ['B', pdfInteger(1)],
    ]);
    const withoutNull = dictionary([['B', pdfInteger(1)]]);
    expect([formOf(withNull), formOf(withoutNull), formOf(pdfArray([{ kind: 'null' }]))]).toStrictEqual([
      [[11, 1, 1, 0x42, 3, 2], 4, 3],
      [[11, 1, 1, 0x42, 3, 2], 3, 3],
      [[10, 1, 0], 2, 2],
    ]);
  });

  it('writes the length of a key or a name of more than 127 bytes in two bytes', () => {
    const long = 'k'.repeat(130);
    const name = { kind: 'name', bytes: latin1Bytes(long) } as const;
    const keyed = pdfDictionary(parsedDictionaryEntries([[latin1Bytes(long), pdfInteger(1)]]));
    const bytesOfLong = Array.from({ length: 130 }, () => 0x6b);
    expect([formOf(name), formOf(keyed)]).toStrictEqual([
      [[5, 0x82, 0x01, ...bytesOfLong], 131, 131],
      [[11, 1, 0x82, 0x01, ...bytesOfLong, 3, 2], 132, 132],
    ]);
  });

  it('gives no bytes for a stream', () => {
    const stream: PdfObject = { kind: 'stream', dictionary: new PdfDictionaryEntries(), data: new Uint8Array() };
    expect(formOf(stream)).toStrictEqual([undefined, 1, 1]);
  });

  it('writes a value whose steps on the right reach the limit, and gives no bytes for one a step past it', () => {
    // 3 zeros take 4 steps.
    expect([formOf(zeros(3), 4), formOf(zeros(3), 3)]).toStrictEqual([
      [[10, 3, 3, 0, 3, 0, 3, 0], 4, 4],
      [undefined, 4, 3],
    ]);
  });

  it('bounds the steps on the right only, so that null entries take the steps on the left past the limit', () => {
    // The dictionary, its key B and the integer take 3 steps on the right, and its null entry 1 more on the left.
    const withNull = dictionary([
      ['A', { kind: 'null' }],
      ['B', pdfInteger(1)],
    ]);
    expect([formOf(withNull, 3), formOf(withNull, 2)]).toStrictEqual([
      [[11, 1, 1, 0x42, 3, 2], 4, 3],
      [undefined, 3, 2],
    ]);
  });

  it('reads no more items of an array than the steps left can reach', () => {
    let reads = 0;
    // 10,000 zeros, each read through a getter that counts the read.
    const items: Array<PdfDirectObject> = [];
    for (let index = 0; index < 10_000; index++) {
      Object.defineProperty(items, index, {
        get: () => {
          reads++;
          return pdfInteger(0);
        },
        enumerable: true,
      });
    }
    // The outer array and /ABCDE take 7 of the 4,096 steps and the counted array 1 more, so 4,088 are left and its first 4,089 items reach one step past them.
    expect([formOf(pdfArray([pdfName('ABCDE'), pdfArray(items)]), MAX_COMPARED_FONT_STEPS), reads]).toStrictEqual([[undefined, 4097, 4096], 4089]);
  });

  it('gives the limit for an array holding a NaN and longer than the steps left', () => {
    const nanFirst = pdfArray([{ kind: 'integer', value: Number.NaN }, ...Array.from({ length: 5 }, () => pdfInteger(0))]);
    expect(formOf(nanFirst, 3)).toStrictEqual([undefined, 4, 3]);
  });

  it('reads the entries of a dictionary whose entries other than null number the steps left, and none of one with one more entry or more', () => {
    // Entries /K0 0, /K1 0 and so on, counting each entry read.
    class CountedEntries extends PdfDictionaryEntries {
      reads = 0;
      override *entries(): IterableIterator<[Uint8Array<ArrayBuffer>, PdfDirectObject]> {
        for (const entry of super.entries()) {
          this.reads++;
          yield entry;
        }
      }
    }
    const counted = (count: number): CountedEntries =>
      new CountedEntries(Array.from({ length: count }, (_, index) => [latin1Bytes(`K${String(index)}`), pdfInteger(0)]));
    const atSteps = counted(4088).set(latin1Bytes('N'), { kind: 'null' });
    const pastSteps = counted(4089);
    const farPastSteps = counted(5000);
    // The outer array and /ABCDE take 7 of the 4,096 steps and the dictionary 1 more, so 4,088 are left.
    const forms = [atSteps, pastSteps, farPastSteps].map(entries => [
      formOf(pdfArray([pdfName('ABCDE'), pdfDictionary(entries)]), MAX_COMPARED_FONT_STEPS),
      entries.reads,
    ]);
    expect(forms).toStrictEqual([
      [[undefined, 4097, 4096], 4088],
      [[undefined, 4097, 4096], 0],
      [[undefined, 4097, 4096], 0],
    ]);
  });

  it('writes a dictionary whose entries number the steps left, counting only those that are not null, and gives no bytes for one with more', () => {
    // An empty key takes no step, so the entry takes 1 step and the dictionary 2 on the right, and its two null entries 2 more on the left.
    const oneEntry = pdfDictionary(
      new PdfDictionaryEntries([
        [latin1Bytes('A'), { kind: 'null' }],
        [latin1Bytes('B'), { kind: 'null' }],
        [new Uint8Array(), pdfInteger(0)],
      ]),
    );
    expect([formOf(oneEntry, 2), formOf(oneEntry, 1)]).toStrictEqual([
      [[11, 1, 0, 3, 0], 4, 2],
      [undefined, 2, 1],
    ]);
  });

  it('gives the limit for a dictionary holding a NaN and with more entries than steps left', () => {
    // The dictionary takes 1 of 3 steps, and its 3 entries take at least 3 more.
    const nanFirst = dictionary([
      ['A', { kind: 'real', value: Number.NaN }],
      ['B', pdfInteger(0)],
      ['C', pdfInteger(0)],
    ]);
    expect(formOf(nanFirst, 3)).toStrictEqual([undefined, 4, 3]);
  });

  it('writes values nested deeper than 256 levels', () => {
    const arrays = formOf(nestedArrays(pdfInteger(1), 300));
    const dictionaries = formOf(nestedDictionaries(pdfInteger(1), 300));
    expect([arrays, dictionaries]).toStrictEqual([
      [[...Array.from({ length: 300 }, () => [10, 1]).flat(), 3, 2], 301, 301],
      [[...Array.from({ length: 300 }, () => [11, 1, 1, 0x41]).flat(), 3, 2], 601, 601],
    ]);
  });
});

// A dictionary whose null entry and Pad of `items` zeros take 6 + `items` steps on the left and 5 + `items` on the right.
const paddedWithNull = (items: number): PdfDirectObject =>
  dictionary([
    ['N', { kind: 'null' }],
    ['Pad', zeros(items)],
  ]);

// `item` built again: each dictionary with its entries in another order, and with null entries left out or added, as `choices` says, one choice for each dictionary.
const rebuilt = (item: PdfDirectObject, choices: ReadonlyArray<number>): PdfDirectObject => {
  let next = 0;
  const visit = (child: PdfDirectObject): PdfDirectObject => {
    if (child.kind === 'array') {
      return pdfArray(child.items.map(visit));
    }
    if (child.kind !== 'dictionary') {
      return child;
    }
    const choice = choices[next++ % Math.max(choices.length, 1)] ?? 0;
    const entries = [...child.entries.entries()].map(([key, entry]): readonly [Uint8Array, PdfDirectObject] => [key, visit(entry)]);
    const ordered = choice % 2 === 0 ? entries : entries.toReversed();
    // 2 adds a null entry first and 3 two null entries last; a null entry stored in the original reads as absent and is left out either way.
    const withNulls: Array<readonly [Uint8Array, PdfDirectObject]> =
      choice === 2
        ? [[latin1Bytes('Z'), { kind: 'null' }], ...ordered]
        : choice === 3
          ? [...ordered, [latin1Bytes('Y'), { kind: 'null' }], [latin1Bytes('Z'), { kind: 'null' }]]
          : ordered;
    return pdfDictionary(new PdfDictionaryEntries(withNulls));
  };
  return visit(item);
};

describe('comparing a value through its canonical form', () => {
  it('finds a value equal to the one the form stands for at the bound on the left, and unequal one step past it without a step', () => {
    const atBound = paddedWithNull(4090);
    const pastBound = paddedWithNull(4091);
    expect([
      writtenForm(atBound, MAX_COMPARED_FONT_STEPS).left,
      compareWithForm(writtenForm(atBound, MAX_COMPARED_FONT_STEPS), paddedWithNull(4090)),
      compareFontValues(atBound, paddedWithNull(4090)),
      compareWithForm(writtenForm(pastBound, MAX_COMPARED_FONT_STEPS), paddedWithNull(4091)),
      compareFontValues(pastBound, paddedWithNull(4091)),
    ]).toStrictEqual([4096, { equal: true, steps: 4096 }, { equal: true, steps: 4096 }, { equal: false, steps: 0 }, { equal: false, steps: 4096 }]);
  });

  it('omits right-side null entries from the comparison steps at the bound', () => {
    const left = dictionary([['Pad', zeros(4091)]]);
    const withNull = paddedWithNull(4091);
    const pastBound = paddedWithNull(4092);
    const form = writtenForm(left, MAX_COMPARED_FONT_STEPS);
    expect([compareWithForm(form, withNull), compareWithForm(form, pastBound)]).toStrictEqual([
      { equal: true, steps: MAX_COMPARED_FONT_STEPS },
      { equal: false, steps: MAX_COMPARED_FONT_STEPS },
    ]);
  });

  it('charges an unequal value the steps of its own form, the bound when it passes it', () => {
    expect([
      compareWithForm(writtenForm(zeros(3), MAX_COMPARED_FONT_STEPS), zeros(2)),
      compareWithForm(writtenForm(zeros(3), MAX_COMPARED_FONT_STEPS), zeros(4100)),
    ]).toStrictEqual([
      { equal: false, steps: 3 },
      { equal: false, steps: MAX_COMPARED_FONT_STEPS },
    ]);
  });

  it('agrees with compareFontValues on values nested deeper than 256 levels', () => {
    const deep = nestedDictionaries(nestedArrays(pdfName('A'), 300), 300);
    const other = nestedDictionaries(nestedArrays(pdfName('B'), 300), 300);
    expect([
      compareWithForm(writtenForm(deep, MAX_COMPARED_FONT_STEPS), nestedDictionaries(nestedArrays(pdfName('A'), 300), 300)),
      compareFontValues(deep, nestedDictionaries(nestedArrays(pdfName('A'), 300), 300)),
      compareWithForm(writtenForm(deep, MAX_COMPARED_FONT_STEPS), other).equal,
      compareFontValues(deep, other).equal,
    ]).toStrictEqual([{ equal: true, steps: 902 }, { equal: true, steps: 902 }, false, false]);
  });
});

describe('properties', () => {
  const KEYS = ['A', 'AB', 'B', 'W'] as const;
  // Scalars drawn from few choices per kind, with the near misses strict comparison tells apart: an integer and a real of one value, -0 and 0, an exact length and the double it stands for, a literal and a hexadecimal string, a name and an invalid token, two generations of one object, and NaN.
  const scalar = fc.constantFrom<PdfDirectObject>(
    { kind: 'null' },
    { kind: 'boolean', value: false },
    { kind: 'boolean', value: true },
    pdfInteger(0),
    pdfInteger(-0),
    pdfInteger(1),
    pdfInteger(-1),
    wideInteger(4_503_599_627_370_495),
    wideInteger(4_503_599_627_370_496),
    pdfReal(4_503_599_627_370_496),
    pdfReal(0),
    pdfReal(-0),
    pdfReal(1),
    pdfReal(1.5),
    pdfReal({ numerator: 3n, denominator: 2n }),
    { kind: 'real', value: Number.NaN },
    pdfName('A'),
    pdfName('AB'),
    invalid('A', 'malformed-number'),
    invalid('A', 'unknown-keyword'),
    pdfString(latin1Bytes('A')),
    pdfString(latin1Bytes('A'), 'hex'),
    pdfReference(1, 0),
    pdfReference(1, 1),
    pdfReference(2, 0),
  );
  const { value } = fc.letrec<{ value: PdfDirectObject; array: PdfDirectObject; entries: PdfDirectObject }>(tie => ({
    value: fc.oneof({ depthSize: 'small' }, scalar, tie('array'), tie('entries')),
    array: fc.array(tie('value'), { maxLength: 3 }).map(items => pdfArray(items)),
    entries: fc.array(fc.tuple(fc.constantFrom(...KEYS), tie('value')), { maxLength: 4 }).map(entries => dictionary(entries)),
  }));
  // A dictionary that holds `item` beside a Pad of `items` zeros, so that comparing it with an equal value takes about `items` steps, near MAX_COMPARED_FONT_STEPS.
  const nearBound = fc.tuple(value, fc.integer({ min: 4070, max: 4100 })).map(([item, items]) =>
    dictionary([
      ['Pad', zeros(items)],
      ['V', item],
    ]),
  );
  const compared = fc.oneof(value, nearBound);

  // Pairs that are often equal: a value against itself built again either way round, and two values drawn apart.
  const pair = fc.oneof(
    fc.tuple(compared, compared),
    fc
      .tuple(compared, fc.array(fc.integer({ min: 0, max: 3 }), { minLength: 1, maxLength: 8 }))
      .map(([item, choices]) => [item, rebuilt(item, choices)] as const),
    fc
      .tuple(compared, fc.array(fc.integer({ min: 0, max: 3 }), { minLength: 1, maxLength: 8 }))
      .map(([item, choices]) => [rebuilt(item, choices), item] as const),
  );

  it('compares two values through the form of the left one as compareFontValues compares them, in the same steps when they are equal', async () => {
    await fc.assert(
      fc.property(pair, ([left, right]) => {
        const expected = compareFontValues(left, right);
        const actual = compareWithForm(writtenForm(left, MAX_COMPARED_FONT_STEPS), right);
        expect([actual.equal, actual.equal ? actual.steps : undefined]).toStrictEqual([expected.equal, expected.equal ? expected.steps : undefined]);
      }),
    );
  });

  // Scalars of one value that differ only in kind or in string form, which a comparison by value or by bytes alone finds equal.
  const nearMiss = fc.constantFrom<readonly [PdfDirectObject, PdfDirectObject]>(
    [pdfInteger(1), pdfReal(1)],
    [pdfReal(1), pdfInteger(1)],
    [pdfInteger(0), pdfReal(-0)],
    [wideInteger(4_503_599_627_370_496), pdfReal(4_503_599_627_370_496)],
    [pdfString(latin1Bytes('A')), pdfString(latin1Bytes('A'), 'hex')],
    [pdfString(latin1Bytes('A'), 'hex'), pdfString(latin1Bytes('A'))],
  );

  it('finds two values unequal, through the form and as compareFontValues compares them, when they differ only by a near miss beside an equal value', async () => {
    await fc.assert(
      fc.property(compared, fc.array(fc.integer({ min: 0, max: 3 }), { minLength: 1, maxLength: 8 }), nearMiss, (item, choices, [nearLeft, nearRight]) => {
        const left = dictionary([
          ['N', nearLeft],
          ['V', item],
        ]);
        const right = dictionary([
          ['N', nearRight],
          ['V', rebuilt(item, choices)],
        ]);
        expect([compareWithForm(writtenForm(left, MAX_COMPARED_FONT_STEPS), right).equal, compareFontValues(left, right).equal]).toStrictEqual([false, false]);
      }),
    );
  });
});
