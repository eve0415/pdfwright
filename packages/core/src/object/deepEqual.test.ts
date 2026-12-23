import type { PdfDirectObject, PdfObject } from './pdfObject.ts';

import * as fc from 'fast-check';
import { describe, expect, it, vi } from 'vitest';

import { InvalidArgumentError } from '../error/invalidArgumentError.ts';
import { ResourceLimitError } from '../error/resourceLimitError.ts';
import { WorkBudget, processedBytesBudget } from '../error/workBudget.ts';
import { mm } from '../length/length.ts';

import { cloneObject } from './cloneObject.ts';
import { deepEqual } from './deepEqual.ts';
import { PdfDictionaryEntries, pdfArray, pdfDictionary, pdfInteger, pdfName, pdfReal, pdfReference, pdfString } from './pdfObject.ts';

const dictionary = (entries: Array<[string, PdfObject & { kind: Exclude<PdfObject['kind'], 'stream'> }]>): PdfObject =>
  pdfDictionary(new PdfDictionaryEntries(entries.map(([key, value]) => [pdfName(key).bytes, value])));

const invalid = (text: string): PdfObject => ({ kind: 'invalid', bytes: new TextEncoder().encode(text), reason: 'malformed-number' });

const both = (left: PdfObject, right: PdfObject): [boolean, boolean] => [deepEqual(left, right, 'strict'), deepEqual(left, right, 'lenient')];

const stream = (data: string, length: number): PdfObject => ({
  kind: 'stream',
  dictionary: new PdfDictionaryEntries([[pdfName('Length').bytes, pdfInteger(length)]]),
  data: new TextEncoder().encode(data),
});

const nest = (leaf: PdfDirectObject, depth = 257): PdfDirectObject => {
  let value = leaf;
  for (let level = 0; level < depth; level++) {
    value = pdfArray([value]);
  }
  return value;
};

describe('structural equality', () => {
  it.each([
    { kind: 'array', wrap: (value: PdfDirectObject) => pdfArray([value]), charge: 1 },
    { kind: 'dictionary', wrap: (value: PdfDirectObject) => pdfDictionary(new PdfDictionaryEntries([[pdfName('K').bytes, value]])), charge: 2 },
  ])('compares 100,000 nested $kind values', ({ wrap, charge }) => {
    const depth = 100_000;
    let first: PdfDirectObject = pdfInteger(7);
    let same: PdfDirectObject = pdfInteger(7);
    let different: PdfDirectObject = pdfInteger(19);
    for (let level = 0; level < depth; level++) {
      first = wrap(first);
      same = wrap(same);
      different = wrap(different);
    }
    const cost = depth * charge + 1;
    const equal = processedBytesBudget(cost);
    const unequal = processedBytesBudget(cost);
    expect([deepEqual(first, same, 'strict', equal), equal.used, deepEqual(first, different, 'strict', unequal), unequal.used]).toStrictEqual([
      true,
      cost,
      false,
      cost,
    ]);
    const exhausted = () => deepEqual(first, same, 'strict', processedBytesBudget(cost - 1));
    expect(exhausted).toThrow(ResourceLimitError);
    expect(exhausted).toThrow(expect.objectContaining({ reason: 'max-processed-bytes' }));
  });

  it.each(['array', 'dictionary'])('refuses a cyclic %s comparison that cannot reach a difference', kind => {
    const array = pdfArray([]);
    array.items.push(pdfArray(array.items));
    const dictionary = pdfDictionary();
    dictionary.entries.set(pdfName('K').bytes, pdfDictionary(dictionary.entries));
    const value = kind === 'array' ? array : dictionary;
    const compare = () => deepEqual(value, value, 'strict');
    expect(compare).toThrow(InvalidArgumentError);
    expect(compare).toThrow(expect.objectContaining({ reason: 'cyclic-object' }));
    expect(deepEqual(value, kind === 'array' ? pdfArray([pdfArray([])]) : pdfDictionary(), 'strict')).toBe(false);
  });

  it('checks array lengths and container kinds below the stack switch', () => {
    const one = nest(pdfArray([pdfInteger(7)]));
    const two = nest(pdfArray([pdfInteger(7), pdfInteger(19)]));
    const dict = nest(pdfDictionary(new PdfDictionaryEntries([[pdfName('K').bytes, pdfInteger(7)]])));
    expect([both(one, two), both(two, one), both(one, dict)]).toStrictEqual([
      [false, false],
      [false, false],
      [false, false],
    ]);
  });

  it('compares and charges deep dictionary entries in left-hand order, including null entries', () => {
    const left = nest(
      pdfDictionary(
        new PdfDictionaryEntries([
          [pdfName('Long').bytes, pdfName('AA')],
          [pdfName('Null').bytes, { kind: 'null' }],
          [pdfName('A').bytes, pdfInteger(19)],
        ]),
      ),
    );
    const right = (key: string, first: string): PdfDirectObject =>
      nest(
        pdfDictionary(
          new PdfDictionaryEntries([
            [pdfName('A').bytes, pdfInteger(19)],
            [pdfName(key).bytes, pdfName(first)],
          ]),
        ),
      );
    class RecordingBudget extends WorkBudget {
      readonly charges: Array<number> = [];

      override charge(steps: number): void {
        this.charges.push(steps);
        super.charge(steps);
      }
    }
    const prefix = Array.from({ length: 258 }, () => 1);
    const charge = (other: PdfDirectObject): [boolean, Array<number>] => {
      const meter = new RecordingBudget(268, 'max-processed-bytes', 'comparison budget exhausted');
      return [deepEqual(left, other, 'strict', meter), meter.charges];
    };
    expect([charge(right('Long', 'AA')), charge(right('Long', 'BB')), charge(right('Gone', 'AA'))]).toStrictEqual([
      [true, [...prefix, 1, 4, 3, 1, 1]],
      [false, [...prefix, 1, 4, 3]],
      [false, [...prefix, 1, 4]],
    ]);
    const short = () => deepEqual(left, right('Long', 'AA'), 'strict', processedBytesBudget(267));
    expect(short).toThrow(ResourceLimitError);
    expect(short).toThrow(expect.objectContaining({ reason: 'max-processed-bytes' }));
  });

  it('compares a shared container at both parents and refuses a loop between deep containers', () => {
    const parents = (first: PdfDirectObject, second: PdfDirectObject): PdfDirectObject => nest(pdfArray([pdfArray([first]), pdfArray([second])]));
    const shared = pdfArray([pdfInteger(7)]);
    expect([
      both(parents(shared, shared), parents(shared, shared)),
      both(parents(shared, shared), parents(pdfArray([pdfInteger(7)]), pdfArray([pdfInteger(19)]))),
    ]).toStrictEqual([
      [true, true],
      [false, false],
    ]);
    const loop = pdfArray([]);
    loop.items.push(pdfDictionary(new PdfDictionaryEntries([[pdfName('K').bytes, loop]])));
    const cyclic = nest(loop);
    const compare = () => deepEqual(cyclic, cyclic, 'strict', processedBytesBudget(261));
    expect(compare).toThrow(InvalidArgumentError);
    expect(compare).toThrow(expect.objectContaining({ reason: 'cyclic-object' }));
    const short = () => deepEqual(cyclic, cyclic, 'strict', processedBytesBudget(260));
    expect(short).toThrow(ResourceLimitError);
    expect(short).toThrow(expect.objectContaining({ reason: 'max-processed-bytes' }));
  });

  it('reaches a deep difference when only one side repeats its array', () => {
    const loop = pdfArray([]);
    loop.items.push(loop);
    const finite = nest(pdfInteger(7), 300);
    expect([both(loop, finite), both(finite, loop)]).toStrictEqual([
      [false, false],
      [false, false],
    ]);
    const meter = processedBytesBudget(301);
    expect([deepEqual(loop, finite, 'strict', meter), meter.used]).toStrictEqual([false, 301]);
  });

  it.each([
    { kind: 'stream', left: stream('aBCde', 5), right: stream('aBCdf', 5), steps: 13 },
    { kind: 'invalid token', left: invalid('--7'), right: invalid('--8'), steps: 4 },
  ])('charges all bytes when comparing $kind values', ({ left, right, steps }) => {
    const meter = processedBytesBudget(steps);
    // A stream also visits its Length entry: one value and six key bytes, besides the stream and its five data bytes.
    expect([deepEqual(left, right, 'strict', meter), meter.used, meter.remaining]).toStrictEqual([false, steps, 0]);
    const compare = () => deepEqual(left, right, 'strict', processedBytesBudget(steps - 1));
    expect(compare).toThrow(ResourceLimitError);
    expect(compare).toThrow(expect.objectContaining({ reason: 'max-processed-bytes' }));
  });

  it('compares integers and reals by kind in strict mode and by value in lenient mode', () => {
    expect(both(pdfInteger(1), pdfReal(1))).toStrictEqual([false, true]);
    expect(both(pdfReal(1), pdfInteger(1))).toStrictEqual([false, true]);
    expect(both(pdfReal(0.5), pdfReal(0.5))).toStrictEqual([true, true]);
    const inch = pdfReal(mm(25.4));
    const millimetre = pdfReal(mm(1));
    expect(both(inch, pdfReal(72))).toStrictEqual([true, true]);
    expect(both(millimetre, pdfReal(2.83465))).toStrictEqual([false, false]);
  });

  it('compares strings by bytes, and by encoding only in strict mode', () => {
    const bytes = new Uint8Array([1, 2]);
    const other = pdfString(new Uint8Array([1, 3]));
    expect(both(pdfString(bytes), pdfString(bytes, 'hex'))).toStrictEqual([false, true]);
    expect(both(pdfString(bytes), other)).toStrictEqual([false, false]);
  });

  it.each([
    ['equal names', pdfName('A'), pdfName('A'), [true, true]],
    ['different names', pdfName('A'), pdfName('B'), [false, false]],
    ['a name and a longer name it prefixes', pdfName('A'), pdfName('AB'), [false, false]],
    ['a name and a shorter name that prefixes it', pdfName('AB'), pdfName('A'), [false, false]],
    ['a name and an invalid token of the same bytes', pdfName('A'), invalid('A'), [false, false]],
    ['equal invalid tokens', invalid('--3'), invalid('--3'), [true, true]],
    ['different invalid tokens', invalid('--3'), invalid('-3'), [false, false]],
    ['equal references', pdfReference(1, 0), pdfReference(1, 0), [true, true]],
    ['references with different generations', pdfReference(1, 0), pdfReference(1, 1), [false, false]],
    ['references with different object numbers', pdfReference(1, 0), pdfReference(2, 0), [false, false]],
    ['booleans of different values', { kind: 'boolean', value: true }, { kind: 'boolean', value: false }, [false, false]],
    ['two nulls', { kind: 'null' }, { kind: 'null' }, [true, true]],
    ['null and false', { kind: 'null' }, { kind: 'boolean', value: false }, [false, false]],
  ] as const satisfies Array<[string, PdfObject, PdfObject, [boolean, boolean]]>)(
    'compares %s by their kind, bytes and numbers',
    (_, left, right, expected) => {
      expect(both(left, right)).toStrictEqual(expected);
    },
  );

  it('compares the whole stream across different span boundaries', () => {
    const contiguous = stream('aBCde', 5);
    const split = (spans: ReadonlyArray<Uint8Array>): PdfObject => {
      if (contiguous.kind !== 'stream') {
        throw new Error('missing stream');
      }
      return { ...contiguous, data: { byteLength: 5, spans } };
    };
    const left = split([Uint8Array.of(97, 66), Uint8Array.of(67, 100, 101)]);
    const same = split([Uint8Array.of(97), Uint8Array.of(66, 67, 100), Uint8Array.of(101)]);
    const other = split([Uint8Array.of(97), Uint8Array.of(66, 67, 100), Uint8Array.of(102)]);
    expect([both(left, contiguous), both(left, same), both(left, other)]).toStrictEqual([
      [true, true],
      [true, true],
      [false, false],
    ]);
  });

  it('compares dictionaries as key sets with null values absent, and arrays element by element', () => {
    const left = dictionary([
      ['A', pdfInteger(1)],
      ['B', pdfArray([pdfName('X')])],
      ['C', { kind: 'null' }],
    ]);
    const right = dictionary([
      ['B', pdfArray([pdfName('X')])],
      ['A', pdfInteger(1)],
    ]);
    expect(both(left, right)).toStrictEqual([true, true]);
    const smaller = dictionary([['A', pdfInteger(1)]]);
    const one = pdfArray([pdfInteger(1)]);
    const two = pdfArray([pdfInteger(1), pdfInteger(2)]);
    expect(both(left, smaller)).toStrictEqual([false, false]);
    expect(both(smaller, left)).toStrictEqual([false, false]);
    expect(both(one, two)).toStrictEqual([false, false]);
    expect(both(two, pdfArray([pdfInteger(1), pdfInteger(3)]))).toStrictEqual([false, false]);
  });

  it('compares numbers by value inside containers in lenient mode', () => {
    expect(both(pdfArray([pdfInteger(1)]), pdfArray([pdfReal(1)]))).toStrictEqual([false, true]);
    expect(both(dictionary([['A', pdfInteger(1)]]), dictionary([['A', pdfReal(1)]]))).toStrictEqual([false, true]);
  });

  it('charges a meter 1 per value visited and the bytes of each string, name or stream data compared, up to the first difference', () => {
    const value = pdfArray([pdfString(new TextEncoder().encode('ab')), pdfName('C'), pdfInteger(1)]);
    const chargedFor = (other: PdfObject): readonly [boolean, number] => {
      const meter = processedBytesBudget(Number.MAX_SAFE_INTEGER);
      return [deepEqual(value, other, 'strict', meter), meter.used];
    };
    // Equal: the array and its three items, plus 2 bytes of string and 1 of name. Different first item: the array and the string only.
    expect([
      chargedFor(pdfArray([pdfString(new TextEncoder().encode('ab')), pdfName('C'), pdfInteger(1)])),
      chargedFor(pdfArray([pdfString(new TextEncoder().encode('xy')), pdfName('C'), pdfInteger(1)])),
      chargedFor(stream('ab', 2)),
    ]).toStrictEqual([
      [true, 7],
      [false, 4],
      [false, 1],
    ]);
    // A dictionary entry also charges the bytes of the key it looks up: the dictionary, its value and the 3 bytes of /Key.
    const meter = processedBytesBudget(Number.MAX_SAFE_INTEGER);
    expect([deepEqual(dictionary([['Key', pdfInteger(1)]]), dictionary([['Key', pdfInteger(1)]]), 'strict', meter), meter.used]).toStrictEqual([true, 5]);
  });

  it('compares dictionary sizes without walking their entries', () => {
    const large = dictionary(Array.from({ length: 1000 }, (_, index) => [`K${String(index)}`, pdfInteger(index)]));
    const walks = vi.spyOn(Map.prototype, 'values');
    try {
      expect(deepEqual(large, dictionary([]), 'strict')).toBe(false);
      // The large dictionary keeps its entries in a Map of 1000 entries, which a walk would iterate.
      expect(walks.mock.contexts.filter(map => typeof map === 'object' && map !== null && 'size' in map && map.size === 1000)).toHaveLength(0);
    } finally {
      walks.mockRestore();
    }
  });

  it('charges a meter 1 for each null entry a dictionary comparison walks past', () => {
    const nulls = pdfDictionary(
      new PdfDictionaryEntries(Array.from({ length: 1000 }, (_, index) => [pdfName(`N${String(index)}`).bytes, { kind: 'null' }] as const)),
    );
    const meter = processedBytesBudget(Number.MAX_SAFE_INTEGER);
    // The dictionary itself and its 1000 null entries, which read as absent, so the two compare equal.
    expect([deepEqual(nulls, dictionary([]), 'strict', meter), meter.used]).toStrictEqual([true, 1001]);
  });

  it('compares streams by dictionary and data', () => {
    expect(both(stream('ab', 2), stream('ab', 2))).toStrictEqual([true, true]);
    expect(both(stream('ab', 2), stream('ac', 2))).toStrictEqual([false, false]);
    expect(both(stream('ab', 2), stream('ab', 3))).toStrictEqual([false, false]);
    expect(both(stream('ab', 2), pdfInteger(2))).toStrictEqual([false, false]);
    expect(both(stream('ab', 2), dictionary([['Length', pdfInteger(2)]]))).toStrictEqual([false, false]);
  });
});

// Removes the non-null entry at a drawn position, or adds one when the position is one past the last, so that the entries and the result differ in exactly one entry.
const oneEntryOff = (entries: PdfDictionaryEntries, at: number): PdfDictionaryEntries => {
  const kept = [...entries.entries()];
  const index = at % (kept.length + 1);
  return new PdfDictionaryEntries(index === kept.length ? [...kept, [pdfName('C').bytes, pdfInteger(1)]] : kept.toSpliced(index, 1));
};

// Applies oneEntryOff to a dictionary or a stream dictionary, and removes or appends an array element the same way.
const oneOff = (item: PdfObject, at: number): PdfObject => {
  if (item.kind === 'array') {
    const index = at % (item.items.length + 1);
    return pdfArray(index === item.items.length ? [...item.items, pdfInteger(1)] : item.items.toSpliced(index, 1));
  }
  if (item.kind === 'dictionary') {
    return pdfDictionary(oneEntryOff(item.entries, at));
  }
  return item.kind === 'stream' ? { ...item, dictionary: oneEntryOff(item.dictionary, at) } : item;
};

describe('properties', () => {
  // Values drawn from two choices per kind, so that two independent draws are often equal or differ in one place.
  const { value, array, dictionaryValue } = fc.letrec<{ value: PdfDirectObject; array: PdfDirectObject; dictionaryValue: PdfDirectObject }>(tie => ({
    value: fc.oneof(
      { depthSize: 'small' },
      fc.constantFrom<PdfDirectObject>(
        { kind: 'null' },
        { kind: 'boolean', value: false },
        pdfInteger(1),
        pdfInteger(2),
        pdfReal(1),
        pdfReal(0.5),
        pdfName('A'),
        pdfName('B'),
        pdfString(Uint8Array.of(1)),
        pdfString(Uint8Array.of(1), 'hex'),
        pdfReference(1, 0),
        pdfReference(2, 0),
        { kind: 'invalid', bytes: Uint8Array.of(0x2d), reason: 'malformed-number' },
      ),
      tie('array'),
      tie('dictionaryValue'),
    ),
    array: fc.array(tie('value'), { maxLength: 2 }).map(items => pdfArray(items)),
    dictionaryValue: fc
      .array(fc.tuple(fc.constantFrom('A', 'B'), tie('value')), { maxLength: 2 })
      .map(entries => pdfDictionary(new PdfDictionaryEntries(entries.map(([key, item]) => [pdfName(key).bytes, item])))),
  }));
  const streamObject = fc
    .tuple(value, fc.constantFrom(Uint8Array.of(), Uint8Array.of(1)))
    .map(([item, data]): PdfObject => ({ kind: 'stream', dictionary: new PdfDictionaryEntries([[pdfName('K').bytes, item]]), data }));
  const object = fc.oneof(value, streamObject);
  const container = fc.oneof(array, dictionaryValue, streamObject);
  const mode = fc.constantFrom('strict' as const, 'lenient' as const);

  // Writes every whole number in the other numeric kind, so that a pair differs in strict mode and agrees in lenient mode.
  const swapNumbers = (item: PdfDirectObject): PdfDirectObject => {
    if (item.kind === 'integer') {
      return pdfReal(item.value);
    }
    if (item.kind === 'real' && typeof item.value === 'number' && Number.isInteger(item.value)) {
      return pdfInteger(item.value);
    }
    if (item.kind === 'array') {
      return pdfArray(item.items.map(child => swapNumbers(child)));
    }
    if (item.kind === 'dictionary') {
      return pdfDictionary(new PdfDictionaryEntries([...item.entries.entries()].map(([key, child]) => [key, swapNumbers(child)])));
    }
    return item;
  };

  // Writes every string in the other encoding, so that a pair holding a string differs in strict mode and agrees in lenient mode.
  const reencodeDirect = (item: PdfDirectObject): PdfDirectObject => {
    if (item.kind === 'string') {
      return pdfString(item.bytes, item.encoding === 'literal' ? 'hex' : 'literal');
    }
    if (item.kind === 'array') {
      return pdfArray(item.items.map(child => reencodeDirect(child)));
    }
    if (item.kind === 'dictionary') {
      return pdfDictionary(reencodeEntries(item.entries));
    }
    return item;
  };
  const reencodeEntries = (entries: PdfDictionaryEntries): PdfDictionaryEntries =>
    new PdfDictionaryEntries([...entries.entries()].map(([key, child]) => [key, reencodeDirect(child)]));
  const reencode = (item: PdfObject): PdfObject => (item.kind === 'stream' ? { ...item, dictionary: reencodeEntries(item.dictionary) } : reencodeDirect(item));
  const holdsString = (item: PdfObject): boolean => {
    if (item.kind === 'string') {
      return true;
    }
    if (item.kind === 'array') {
      return item.items.some(child => holdsString(child));
    }
    const entries = item.kind === 'dictionary' ? item.entries : item.kind === 'stream' ? item.dictionary : undefined;
    return entries !== undefined && [...entries.entries()].some(([, child]) => holdsString(child));
  };

  // Independent draws are rarely equal or near misses, so a pair is also drawn as a value against its clone, its numbers swapped, its strings re-encoded, or one entry or element removed or added.
  const pair = fc.oneof(
    fc.tuple(object, object),
    object.map(left => [left, cloneObject(left)] as const),
    value.map(left => [left, swapNumbers(left)] as const),
    object.filter(holdsString).map(left => [left, reencode(left)] as const),
    fc.tuple(container, fc.nat()).map(([left, at]) => [left, oneOff(left, at)] as const),
  );

  it('is reflexive, also against a clone', async () => {
    await fc.assert(
      fc.property(object, mode, (left, chosen) => {
        expect([deepEqual(left, left, chosen), deepEqual(left, cloneObject(left), chosen)]).toStrictEqual([true, true]);
      }),
    );
  });

  it('is symmetric, and strict equality implies lenient equality', async () => {
    await fc.assert(
      fc.property(pair, ([left, right]) => {
        const strict = deepEqual(left, right, 'strict');
        const lenient = deepEqual(left, right, 'lenient');
        expect([deepEqual(right, left, 'strict'), deepEqual(right, left, 'lenient'), strict && !lenient]).toStrictEqual([strict, lenient, false]);
      }),
    );
  });
});
