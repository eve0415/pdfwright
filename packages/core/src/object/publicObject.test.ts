import type { PdfDirectObject, ReadonlyPdfDictionary, ReadonlyPdfDirectObject } from './pdfObject.ts';
import type { PdfObject, ReadonlyPdfObject } from './publicObject.ts';

import { describe, expect, expectTypeOf, it } from 'vitest';

import { InvalidArgumentError } from '../error/invalidArgumentError.ts';
import { ResourceLimitError } from '../error/resourceLimitError.ts';

import { PdfDictionaryEntries, pdfArray, pdfDictionary, pdfInteger, pdfLiteralString, pdfName, pdfReal, pdfReference, pdfString } from './pdfObject.ts';
import { ownedCopy } from './publicObject.ts';

// A dictionary a caller built for itself, which satisfies the read-only interface without being a PdfDictionaryEntries.
const plainEntries = (pairs: ReadonlyArray<readonly [Uint8Array, ReadonlyPdfDirectObject]>): ReadonlyPdfDictionary => ({
  get: name => pairs.find(([key]) => key.length === name.length && key.every((byte, index) => byte === name[index]))?.[1],
  has: name => pairs.some(([key]) => key.length === name.length && key.every((byte, index) => byte === name[index])),
  size: pairs.length,
  entries: () => pairs.values(),
});

const plainDictionary = (pairs: ReadonlyArray<readonly [Uint8Array, ReadonlyPdfDirectObject]>): ReadonlyPdfDirectObject => ({
  kind: 'dictionary',
  entries: plainEntries(pairs),
});

// A dictionary a caller built for itself, whose `size` is `size` whatever its `count` pairs, each named by its index and holding an integer.
const sizedDictionary = (count: number, size: number): ReadonlyPdfDirectObject => {
  const pairs = Array.from({ length: count }, (_, index) => [new TextEncoder().encode(`K${String(index)}`), pdfInteger(index)] as const);
  return { kind: 'dictionary', entries: { ...plainEntries(pairs), size } };
};

const entriesOf = (value: ReturnType<typeof ownedCopy>): Array<readonly [Uint8Array, ReadonlyPdfDirectObject]> => {
  if (value.kind !== 'dictionary') {
    throw new Error('expected a dictionary');
  }
  return [...value.entries.entries()];
};

// An array of `size` items held twice by an array nested past the depth the call stack serves.
const repeatedTwice = (size: number): ReadonlyPdfDirectObject => {
  const shared = pdfArray(Array.from({ length: size }, () => pdfInteger(1)));
  // Past that depth every container is tracked, so the second occurrence counts its items as repeated.
  let value: ReadonlyPdfDirectObject = pdfArray([shared, shared]);
  for (let level = 0; level < 300; level++) {
    value = { kind: 'array', items: [value] };
  }
  return value;
};

// A value held twice by an array nested past the depth the call stack serves.
const heldTwiceDeep = (shared: ReadonlyPdfDirectObject): ReadonlyPdfDirectObject => {
  let value: ReadonlyPdfDirectObject = { kind: 'array', items: [shared, shared] };
  for (let level = 0; level < 300; level++) {
    value = { kind: 'array', items: [value] };
  }
  return value;
};

// One borrowed value of each direct kind, each different from the others, built afresh on every call.
const directKinds = (): Array<ReadonlyPdfDirectObject> => [
  { kind: 'null' },
  { kind: 'boolean', value: true },
  pdfInteger(7),
  pdfReal({ numerator: 5n, denominator: 2n }),
  pdfName('Kind'),
  pdfString(Uint8Array.of(0xfe, 0xff), 'hex'),
  pdfArray([pdfInteger(1), pdfLiteralString('a')]),
  pdfDictionary(new PdfDictionaryEntries([[pdfName('A').bytes, pdfArray([pdfReal(0.5)])]])),
  pdfReference(4, 1),
  { kind: 'invalid', bytes: new TextEncoder().encode('1.2.3'), reason: 'malformed-number' },
];

describe('ownedCopy', () => {
  it('copies a value of each direct kind into an array item with no narrowing, equal to the value and not the same object', () => {
    const borrowed = directKinds();
    const copy = pdfArray(borrowed.map(value => ownedCopy(value)));
    expect(copy).toStrictEqual({ kind: 'array', items: directKinds() });
    expect(copy.items.filter((value, index) => value === borrowed[index])).toStrictEqual([]);
  });

  it('types the copy of a direct value as a direct value, and the copy of any other object as an object', () => {
    const direct: ReadonlyPdfDirectObject = pdfInteger(1);
    const data = Uint8Array.of(2);
    const object: ReadonlyPdfObject = { kind: 'stream', dictionary: new PdfDictionaryEntries(), data };
    expectTypeOf(ownedCopy(direct)).toEqualTypeOf<PdfDirectObject>();
    expectTypeOf(ownedCopy(pdfInteger(1))).toEqualTypeOf<PdfDirectObject>();
    expectTypeOf(ownedCopy(object)).toEqualTypeOf<PdfObject>();
    expect([ownedCopy(direct), ownedCopy(object)]).toStrictEqual([pdfInteger(1), { kind: 'stream', dictionary: new PdfDictionaryEntries(), data }]);
  });

  it('copies a stream dictionary into a PdfDictionaryEntries and shares the data', () => {
    const data = Uint8Array.of(1, 2, 3);
    const dictionary = new PdfDictionaryEntries([[pdfName('Length').bytes, pdfInteger(3)]]);
    const copy = ownedCopy({ kind: 'stream', dictionary, data });
    if (copy.kind !== 'stream') {
      throw new Error('expected a stream');
    }
    copy.dictionary.set(pdfName('Length').bytes, pdfInteger(4));
    expect([copy.data, dictionary.get(pdfName('Length').bytes)]).toStrictEqual([data, pdfInteger(3)]);
    expect(copy.data).toBe(data);
  });

  it("copies the names of a dictionary that is not a PdfDictionaryEntries, sharing none of the caller's arrays", () => {
    const key = pdfName('Key').bytes;
    const text = pdfLiteralString('text');
    const copy = ownedCopy(plainDictionary([[key, text]]));
    key.fill(0x58);
    text.bytes.fill(0x58);
    expect(entriesOf(copy)).toStrictEqual([[pdfName('Key').bytes, pdfLiteralString('text')]]);
  });

  it('checks the names of a dictionary that is not a PdfDictionaryEntries as set checks them', () => {
    const longest = new Uint8Array(127).fill(0x41);
    expect(entriesOf(ownedCopy(plainDictionary([[longest, pdfInteger(1)]])))).toStrictEqual([[new Uint8Array(127).fill(0x41), pdfInteger(1)]]);
    expect(() => ownedCopy(plainDictionary([[new Uint8Array(128).fill(0x41), pdfInteger(1)]]))).toThrow(InvalidArgumentError);
    expect(() => ownedCopy(plainDictionary([[Uint8Array.of(0x41, 0, 0x42), pdfInteger(1)]]))).toThrow(InvalidArgumentError);
  });

  it('copies a dictionary that is not a PdfDictionaryEntries when it occurs again below the depth the call stack serves', () => {
    const shared = plainEntries([[pdfName('A').bytes, pdfInteger(1)]]);
    let value: ReadonlyPdfDirectObject = {
      kind: 'array',
      items: [
        { kind: 'dictionary', entries: shared },
        { kind: 'dictionary', entries: shared },
      ],
    };
    for (let level = 0; level < 300; level++) {
      value = { kind: 'array', items: [value] };
    }
    let copy = ownedCopy(value);
    let levels = 0;
    while (copy.kind === 'array' && copy.items.length === 1 && copy.items[0] !== undefined) {
      copy = copy.items[0];
      levels++;
    }
    const inner = pdfDictionary(new PdfDictionaryEntries([[pdfName('A').bytes, pdfInteger(1)]]));
    expect([levels, copy]).toStrictEqual([300, pdfArray([inner, inner])]);
  });

  it('refuses an array repeated through sharing past 65,536 values of the copy limits, and copies one at that many', () => {
    let copy = ownedCopy(repeatedTwice(65_536));
    while (copy.kind === 'array' && copy.items.length === 1 && copy.items[0] !== undefined) {
      copy = copy.items[0];
    }
    expect(copy.kind === 'array' ? copy.items.map(item => (item.kind === 'array' ? item.items.length : -1)) : []).toStrictEqual([65_536, 65_536]);
    expect(() => ownedCopy(repeatedTwice(65_537))).toThrow(ResourceLimitError);
    expect(() => ownedCopy(repeatedTwice(65_537))).toThrow(expect.objectContaining({ reason: 'repeated-values' }));
  });

  it('counts the pairs a dictionary that is not a PdfDictionaryEntries yields, not its size, toward the repeated-values limit', () => {
    // 999,997 values and the root's three items reach 1,000,000, the copy limits' threshold for checking identities, so the shared dictionary's own pairs decide whether it is checked.
    const before = pdfArray(Array.from({ length: 999_997 }, () => pdfInteger(1)));
    const twice = (shared: ReadonlyPdfDirectObject): ReadonlyPdfDirectObject => ({ kind: 'array', items: [before, shared, shared] });
    for (const shape of [twice, heldTwiceDeep]) {
      expect(() => ownedCopy(shape(sizedDictionary(65_537, 0)))).toThrow(expect.objectContaining({ reason: 'repeated-values' }));
      expect(() => ownedCopy(shape(sizedDictionary(65_537, 0)))).toThrow(ResourceLimitError);
      let copy = ownedCopy(shape(sizedDictionary(65_536, 65_537)));
      while (copy.kind === 'array' && copy.items.length === 1 && copy.items[0] !== undefined) {
        copy = copy.items[0];
      }
      const shared = copy.kind === 'array' ? copy.items.slice(-2) : [];
      expect(shared.map(item => (item.kind === 'dictionary' ? item.entries.size : -1))).toStrictEqual([65_536, 65_536]);
    }
  });

  it('refuses an array that contains itself and an array with a hole', () => {
    const cyclic = pdfArray([pdfInteger(1)]);
    cyclic.items.push(cyclic);
    const sparse = pdfArray([pdfInteger(1)]);
    sparse.items[2] = pdfInteger(3);
    expect(() => ownedCopy(cyclic)).toThrow(InvalidArgumentError);
    expect(() => ownedCopy(cyclic)).toThrow(expect.objectContaining({ reason: 'cyclic-object' }));
    expect(() => ownedCopy(sparse)).toThrow(InvalidArgumentError);
    expect(() => ownedCopy(sparse)).toThrow(expect.objectContaining({ reason: 'sparse-array' }));
  });

  it.each([
    ['name', (bytes: Uint8Array): ReadonlyPdfDirectObject => ({ kind: 'name', bytes })],
    ['string', (bytes: Uint8Array): ReadonlyPdfDirectObject => ({ kind: 'string', bytes, encoding: 'literal' })],
  ])('throws ResourceLimitError allocation-failed with the bytes asked for when a %s reports more bytes than can be allocated', (_, value) => {
    // Only the length is read before the copy is allocated.
    const reported = new Proxy(Uint8Array.of(0x6e), { get: (_target, key) => (key === 'length' ? Number.MAX_SAFE_INTEGER : undefined) });
    const copy = () => ownedCopy(value(reported));
    expect(copy).toThrow(ResourceLimitError);
    expect(copy).toThrow(expect.objectContaining({ reason: 'allocation-failed', length: Number.MAX_SAFE_INTEGER }));
  });
});
