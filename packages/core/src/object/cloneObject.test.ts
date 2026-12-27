import type { PdfDirectObject, PdfObject } from './pdfObject.ts';
import type { WalkLimits } from './valueWalk.ts';

import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { InvalidArgumentError } from '../error/invalidArgumentError.ts';
import { ResourceLimitError } from '../error/resourceLimitError.ts';
import { processedBytesBudget } from '../error/workBudget.ts';

import { cloneDictionaryCharged, cloneDirect, cloneObject, copyDirectWith, copyObject } from './cloneObject.ts';
import { deepEqual } from './deepEqual.ts';
import { PdfDictionaryEntries, pdfArray, pdfDictionary, pdfInteger, pdfName, pdfReal, pdfReference, pdfString } from './pdfObject.ts';
import { ValueWalk } from './valueWalk.ts';

// Every array, byte array and entry collection reachable from a value; a stream's data is left out, because cloneObject shares it by design.
const containers = (value: PdfObject): Array<object> => {
  if (value.kind === 'array') {
    return [value.items, ...value.items.flatMap(item => containers(item))];
  }
  if (value.kind === 'dictionary' || value.kind === 'stream') {
    const entries = value.kind === 'dictionary' ? value.entries : value.dictionary;
    return [entries, ...[...entries.entries()].flatMap(([, item]) => containers(item))];
  }
  if (value.kind === 'name' || value.kind === 'string' || value.kind === 'invalid') {
    return [value.bytes];
  }
  return [];
};

const shared = (left: PdfObject, right: PdfObject): Array<object> => {
  const seen = new Set(containers(left));
  return containers(right).filter(container => seen.has(container));
};

const nested = (): PdfDirectObject =>
  pdfArray([
    pdfName('N'),
    pdfString(Uint8Array.of(0x73)),
    pdfDictionary(
      new PdfDictionaryEntries([
        [pdfName('K').bytes, pdfArray([pdfInteger(1), { kind: 'invalid', bytes: Uint8Array.of(0x2d), reason: 'malformed-number' }])],
        [pdfName('L').bytes, pdfString(Uint8Array.of(0x0a), 'hex')],
      ]),
    ),
    pdfReference(1, 0),
  ]);

const streamOf = (data: Uint8Array): PdfObject => ({
  kind: 'stream',
  dictionary: new PdfDictionaryEntries([[pdfName('F').bytes, pdfArray([pdfInteger(1)])]]),
  data,
});

// Changes every array, byte array and entry collection in a value, so that a shared one shows up in the original.
const scribble = (value: PdfObject): void => {
  if (value.kind === 'array') {
    for (const item of value.items) {
      scribble(item);
    }
    value.items.push({ kind: 'null' });
  } else if (value.kind === 'dictionary' || value.kind === 'stream') {
    const entries = value.kind === 'dictionary' ? value.entries : value.dictionary;
    for (const [, item] of entries.entries()) {
      scribble(item);
    }
    entries.set(pdfName('Added').bytes, pdfInteger(9));
  } else if (value.kind === 'name' || value.kind === 'string' || value.kind === 'invalid') {
    value.bytes.fill(0x5a);
  }
};

const wrapped = (value: PdfDirectObject, depth: number): PdfDirectObject => {
  let result = value;
  for (let level = 0; level < depth; level++) {
    result = pdfArray([result]);
  }
  return result;
};

const sparseArrays = [
  [
    'a hole',
    (): Array<PdfDirectObject> => {
      const items = [pdfInteger(1)];
      items[2] = pdfInteger(3);
      return items;
    },
  ],
  [
    'an undefined item',
    (): Array<PdfDirectObject> => {
      const items = [pdfInteger(1), pdfInteger(2), pdfInteger(3)];
      Reflect.set(items, 1, undefined);
      return items;
    },
  ],
] as const;

const copyWith = (value: PdfDirectObject, limits: WalkLimits): PdfDirectObject => copyDirectWith(value, new ValueWalk('the value', limits));

const copyWithOffset = (value: PdfDirectObject): PdfDirectObject =>
  copyDirectWith(value, new ValueWalk('the value', { recursionDepth: 3, trackAfterValues: 0, maxRepeatedValues: 6 }), leaf =>
    leaf.kind === 'integer' ? pdfInteger(leaf.value + 10) : leaf,
  );

// A scalar whose value getter starts a copy of its own, as a caller's value may; the copy it starts either completes or throws inside the getter.
const startsCopy = (inner: PdfDirectObject): PdfDirectObject => ({
  kind: 'integer',
  get value() {
    try {
      copyWith(inner, { recursionDepth: 3, trackAfterValues: 0, maxRepeatedValues: 1000 });
    } catch {
      // The outer copy goes on whatever the inner one did.
    }
    return 9;
  },
});
const cyclic = (): PdfDirectObject => {
  const value = pdfArray([pdfInteger(7)]);
  value.items.push(pdfArray([value]));
  return value;
};

describe('object copies', () => {
  it('starts repeated-value accounting at the copy depth boundary', () => {
    const shared = pdfArray([pdfInteger(17), pdfInteger(29)]);
    const value = pdfArray([shared, shared]);
    const limits = { recursionDepth: 1, trackAfterValues: 1000, maxRepeatedValues: 2 };
    expect(copyWith(value, limits)).toStrictEqual(value);
    const copy = () => copyWith(value, { ...limits, maxRepeatedValues: 1 });
    expect(copy).toThrow(ResourceLimitError);
    expect(copy).toThrow(expect.objectContaining({ reason: 'repeated-values' }));
  });

  it.each(['array', 'dictionary'] as const)('copies %s nesting deeper than a call stack holds, sharing nothing', kind => {
    const depth = 100_000;
    const key = pdfName('K').bytes;
    let value: PdfDirectObject = pdfInteger(7);
    for (let level = 0; level < depth; level++) {
      value = kind === 'array' ? pdfArray([value, pdfInteger(level % 10)]) : pdfDictionary(new PdfDictionaryEntries([[key, value]]));
    }
    const copy = cloneDirect(value);
    // Walked level by level, since a recursive comparison would itself run out of stack.
    let left: PdfDirectObject | undefined = value;
    let right: PdfDirectObject | undefined = copy;
    let levels = 0;
    let differing = 0;
    while (left?.kind === 'array' && right?.kind === 'array') {
      differing +=
        right.items === left.items || right.items.length !== 2 || !deepEqual(right.items[1] ?? pdfInteger(0), left.items[1] ?? pdfInteger(0), 'strict') ? 1 : 0;
      [left, right] = [left.items[0], right.items[0]];
      levels++;
    }
    while (left?.kind === 'dictionary' && right?.kind === 'dictionary') {
      differing += right.entries === left.entries || right.entries.size !== 1 ? 1 : 0;
      [left, right] = [left.entries.get(key), right.entries.get(key)];
      levels++;
    }
    expect([levels, differing, right]).toStrictEqual([depth, 0, pdfInteger(7)]);
  });

  it('copies an array or dictionary each time it occurs, sharing nothing, when it does not contain itself', () => {
    const pair = pdfArray([pdfInteger(7), pdfInteger(11)]);
    const entries = new PdfDictionaryEntries([[pdfName('P').bytes, pair]]);
    const value = pdfArray([pair, pdfArray([pair, pdfDictionary(entries)]), pdfDictionary(entries)]);
    const copy = cloneDirect(value);
    expect(copy).toStrictEqual(value);
    expect(shared(value, copy)).toStrictEqual([]);
  });

  it.each([
    [
      'an array',
      () => {
        const value = pdfArray([pdfInteger(7)]);
        value.items.push(pdfArray([pdfInteger(11), value]));
        return value;
      },
    ],
    [
      'a dictionary',
      () => {
        const value = pdfDictionary();
        value.entries.set(pdfName('Kids').bytes, pdfArray([value]));
        return value;
      },
    ],
    [
      'a dictionary through another wrapper of its entries',
      () => {
        const entries = new PdfDictionaryEntries();
        entries.set(pdfName('Self').bytes, pdfDictionary(entries));
        return pdfDictionary(entries);
      },
    ],
  ] as const)('refuses to copy %s that contains itself', (_, build) => {
    const run = () => cloneDirect(build());
    expect(run).toThrow(InvalidArgumentError);
    expect(run).toThrow(expect.objectContaining({ reason: 'cyclic-object' }));
  });

  it('copies a name tree leaf of 100,000 names that reuse one destination array', () => {
    const destination = pdfArray([pdfReference(3, 0), pdfName('Fit')]);
    const names = Array.from({ length: 100_000 }, (_, index) => [pdfString(new TextEncoder().encode(String(index))), destination]).flat();
    const value = pdfDictionary(new PdfDictionaryEntries([[pdfName('Names').bytes, pdfArray(names)]]));
    const copy = cloneDirect(value);
    expect(copy).toStrictEqual(value);
    expect(shared(value, copy)).toStrictEqual([]);
  });

  it.each(sparseArrays)('refuses to copy an array with %s, at the top, nested, and past the call-stack depth', (_, items) => {
    for (const depth of [0, 1, 300]) {
      const run = () => cloneDirect(wrapped(pdfArray(items()), depth));
      expect(run).toThrow(InvalidArgumentError);
      expect(run).toThrow(expect.objectContaining({ reason: 'sparse-array' }));
    }
  });

  describe('nested copies', () => {
    describe.each([
      ['ordinary', cloneDirect, copyWithOffset, 0, 10],
      ['custom', copyWithOffset, cloneDirect, 10, 0],
    ] as const)('%s outer copy', (_, outer, inner, outerOffset, innerOffset) => {
      const copyCycle = () => inner(cyclic());
      const copyAround = (inside: () => void): void => {
        const trigger: PdfDirectObject = {
          kind: 'integer',
          get value() {
            inside();
            return 9;
          },
        };
        const copied = outer(pdfArray([pdfInteger(2), trigger, pdfArray([pdfInteger(17)])]));
        expect(copied).toStrictEqual(pdfArray([pdfInteger(2 + outerOffset), pdfInteger(9 + outerOffset), pdfArray([pdfInteger(17 + outerOffset)])]));
      };

      it('keeps its leaf copier when an inner copy completes', () => {
        copyAround(() => {
          expect(inner(pdfArray([pdfInteger(5)]))).toStrictEqual(pdfArray([pdfInteger(5 + innerOffset)]));
        });
      });

      it('keeps its leaf copier when an inner copy throws', () => {
        copyAround(() => {
          expect(copyCycle).toThrow(InvalidArgumentError);
          expect(copyCycle).toThrow(expect.objectContaining({ reason: 'cyclic-object' }));
        });
      });
    });
  });

  describe('under small walk limits', () => {
    const one = pdfArray([pdfInteger(7)]);
    const ints = pdfArray(Array.from({ length: 20 }, () => pdfInteger(5)));

    it('allows as many repeated values as the limit and refuses one more', () => {
      const limits = { recursionDepth: 3, trackAfterValues: 0, maxRepeatedValues: 6 };
      expect(copyWith(pdfArray(Array.from({ length: 7 }, () => one)), limits)).toStrictEqual(
        pdfArray(Array.from({ length: 7 }, () => pdfArray([pdfInteger(7)]))),
      );
      const over = () => copyWith(pdfArray(Array.from({ length: 8 }, () => one)), limits);
      expect(over).toThrow(ResourceLimitError);
      expect(over).toThrow(expect.objectContaining({ reason: 'repeated-values' }));
    });

    it('counts only the repeats met once more values than the threshold have been met', () => {
      const limits = { recursionDepth: 3, trackAfterValues: 20, maxRepeatedValues: 6 };
      const ones = Array.from({ length: 8 }, () => one);
      const before = pdfArray([...ones, ints]);
      expect(copyWith(before, limits)).toStrictEqual(before);
      const over = () => copyWith(pdfArray([ints, ...ones]), limits);
      expect(over).toThrow(expect.objectContaining({ reason: 'repeated-values' }));
    });

    it('copies the same value on both sides of the recursion depth', () => {
      for (const depth of [1, 2, 3, 4, 5]) {
        const value = wrapped(pdfArray([pdfInteger(1), pdfDictionary(new PdfDictionaryEntries([[pdfName('K').bytes, one]]))]), depth);
        const copy = copyWith(value, { recursionDepth: 3, trackAfterValues: 1_000_000, maxRepeatedValues: 6 });
        expect([copy, shared(value, copy)]).toStrictEqual([value, []]);
      }
    });

    it('refuses a cycle whether identities are first checked on the call stack or on its own stack', () => {
      const cycle = pdfArray([pdfInteger(7)]);
      cycle.items.push(pdfArray([cycle]));
      for (const limits of [
        { recursionDepth: 1000, trackAfterValues: 0, maxRepeatedValues: 6 },
        { recursionDepth: 3, trackAfterValues: 1_000_000, maxRepeatedValues: 6 },
      ]) {
        const run = () => copyWith(cycle, limits);
        expect(run).toThrow(InvalidArgumentError);
        expect(run).toThrow(expect.objectContaining({ reason: 'cyclic-object' }));
      }
    });

    it.each([
      ['completes', () => pdfArray([one, one, one])],
      ['throws', cyclic],
    ] as const)('keeps its own limits around a copy started inside it that %s', (_, inner) => {
      const limits = { recursionDepth: 3, trackAfterValues: 0, maxRepeatedValues: 6 };
      expect(copyWith(pdfArray([startsCopy(inner()), ...Array.from({ length: 7 }, () => one)]), limits)).toStrictEqual(
        pdfArray([pdfInteger(9), ...Array.from({ length: 7 }, () => pdfArray([pdfInteger(7)]))]),
      );
      const over = () => copyWith(pdfArray([startsCopy(inner()), ...Array.from({ length: 8 }, () => one)]), limits);
      expect(over).toThrow(ResourceLimitError);
      expect(over).toThrow(expect.objectContaining({ reason: 'repeated-values' }));
    });

    it('refuses to copy 18 levels of shared arrays that would expand to 2^18 values', () => {
      let value: PdfDirectObject = pdfInteger(7);
      for (let level = 0; level < 18; level++) {
        value = pdfArray([value, value]);
      }
      const run = () => copyWith(value, { recursionDepth: 256, trackAfterValues: 1000, maxRepeatedValues: 1000 });
      expect(run).toThrow(expect.objectContaining({ reason: 'repeated-values' }));
    });
  });

  it('charges a copy for the values and names of a container before reading them, and for bytes before copying them', () => {
    let read = 0;
    const item: PdfDirectObject = {
      kind: 'integer',
      get value() {
        read++;
        return 7;
      },
    };
    const entries = new PdfDictionaryEntries([
      [pdfName('Text').bytes, pdfString(new Uint8Array(1000).fill(0x41))],
      [pdfName('Empty').bytes, { kind: 'null' }],
      [pdfName('List').bytes, pdfArray(Array.from({ length: 512 }, () => item))],
    ]);
    // Three entries, of which entries() yields two names of four bytes; then the string; then the items of the array.
    const steps = [3 * 128, 8, 1000, 512 * 128];
    const charged = (limit: number): readonly [charged: number, read: number, outcome: unknown] => {
      read = 0;
      const meter = processedBytesBudget(limit);
      let result: unknown;
      try {
        const copy = cloneDictionaryCharged(entries, 'the dictionary', meter);
        result = deepEqual(pdfDictionary(copy), pdfDictionary(entries), 'strict');
      } catch (error) {
        result = error instanceof ResourceLimitError ? error.reason : error;
      }
      return [meter.used, read, result];
    };
    const totals = steps.map((_, index) => steps.slice(0, index + 1).reduce((sum, step) => sum + step, 0));
    expect(totals.map(total => charged(total - 1))).toStrictEqual(totals.map(total => [total, 0, 'max-processed-bytes']));
    expect(charged(totals.at(-1) ?? 0)[2]).toBe(true);
  });

  it('charges a copy of arrays that nest past the call-stack depth as it charges the others', () => {
    const used = [200, 300].map(depth => {
      const meter = processedBytesBudget(Number.MAX_SAFE_INTEGER);
      cloneDictionaryCharged(new PdfDictionaryEntries([[pdfName('K').bytes, wrapped(pdfName('Fit'), depth)]]), 'the dictionary', meter);
      return meter.used;
    });
    expect(used).toStrictEqual([200, 300].map(depth => 128 + 1 + depth * 128 + 3));
  });

  it('copies the rational length of an exact real', () => {
    const original = pdfReal({ numerator: 127n, denominator: 360n });
    const copy = cloneDirect(original);
    if (copy.kind !== 'real' || typeof copy.value === 'number') {
      throw new Error('expected an exact real');
    }
    Object.assign(copy.value, { numerator: 7n, denominator: 2n });
    expect(original).toStrictEqual(pdfReal({ numerator: 127n, denominator: 360n }));
  });

  it('copies exact reals whose lengths use getters', () => {
    class RationalLength {
      get numerator(): bigint {
        return 127n;
      }

      get denominator(): bigint {
        return 360n;
      }
    }
    expect(cloneDirect(pdfReal(new RationalLength()))).toStrictEqual(pdfReal({ numerator: 127n, denominator: 360n }));
  });

  it('clones a direct value equal to it and sharing nothing with it', () => {
    const original = nested();
    const clone = cloneDirect(original);
    expect([deepEqual(clone, original, 'strict'), shared(original, clone)]).toStrictEqual([true, []]);
    scribble(clone);
    expect(deepEqual(original, nested(), 'strict')).toBe(true);
  });

  it('shares stream data in cloneObject and copies it in copyObject', () => {
    const data = Uint8Array.of(1, 2, 3);
    const original = streamOf(data);
    const clone = cloneObject(original);
    const copy = copyObject(original, processedBytesBudget(Number.MAX_SAFE_INTEGER));
    expect([deepEqual(clone, original, 'strict'), deepEqual(copy, original, 'strict'), shared(original, clone), shared(original, copy)]).toStrictEqual([
      true,
      true,
      [],
      [],
    ]);
    expect([clone.kind === 'stream' && clone.data === data, copy.kind === 'stream' && copy.data !== data]).toStrictEqual([true, true]);
    scribble(clone);
    expect(deepEqual(original, streamOf(Uint8Array.of(1, 2, 3)), 'strict')).toBe(true);
  });

  it('copies a value that is not a stream as cloneObject does', () => {
    const original = nested();
    const copy = copyObject(original, processedBytesBudget(Number.MAX_SAFE_INTEGER));
    expect([copy, shared(original, copy)]).toStrictEqual([cloneObject(original), []]);
  });
});

describe('properties', () => {
  // ISO 32000-1:2008, 7.3.5: a name holds any bytes but null.
  const name = fc.uint8Array({ min: 1, minLength: 1, maxLength: 4 }).map(bytes => ({ kind: 'name', bytes }) as const);
  const { value } = fc.letrec<{ value: PdfDirectObject }>(tie => ({
    value: fc.oneof(
      { depthSize: 'small' },
      fc.constantFrom<PdfDirectObject>({ kind: 'null' }, { kind: 'boolean', value: true }, pdfReference(3, 1)),
      fc.integer({ min: -2_147_483_647, max: 2_147_483_647 }).map(number => pdfInteger(number)),
      fc.double({ noNaN: true, noDefaultInfinity: true }).map(number => ({ kind: 'real', value: number }) as const),
      name,
      fc.tuple(fc.uint8Array({ maxLength: 4 }), fc.constantFrom('literal' as const, 'hex' as const)).map(([bytes, encoding]) => pdfString(bytes, encoding)),
      fc.constant({ kind: 'invalid', bytes: Uint8Array.of(0x2d, 0x2d), reason: 'malformed-number' } as const),
      fc.array(tie('value'), { maxLength: 3 }).map(items => pdfArray(items)),
      fc
        .array(fc.tuple(name, tie('value')), { maxLength: 3 })
        .map(entries => pdfDictionary(new PdfDictionaryEntries(entries.map(([key, item]) => [key.bytes, item])))),
    ),
  }));
  const object = fc.oneof(
    value,
    fc
      .tuple(value, fc.uint8Array({ maxLength: 4 }))
      .map(([item, data]): PdfObject => ({ kind: 'stream', dictionary: new PdfDictionaryEntries([[pdfName('K').bytes, item]]), data })),
  );

  it('clones a value strictly equal to it that shares no array with it', async () => {
    await fc.assert(
      fc.property(object, original => {
        const clone = cloneObject(original);
        expect([deepEqual(clone, original, 'strict'), shared(original, clone)]).toStrictEqual([true, []]);
      }),
    );
  });
});
