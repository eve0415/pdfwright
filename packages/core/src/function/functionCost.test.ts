import type { PdfDirectObject } from '../object/pdfObject.ts';

import { describe, expect, it, vi } from 'vitest';

import { PdfDictionaryEntries, pdfArray, pdfDictionary, pdfInteger, pdfLiteralString } from '../object/pdfObject.ts';
import { withOperation } from '../operation/operation.ts';

import { countedObject, EVALUATION_BYTES, functionEvaluationCost } from './functionCost.ts';

const key = (name: string): Uint8Array<ArrayBuffer> => new TextEncoder().encode(name);

// /Longer (abc) /B [1 2], counted as 352 bytes for the dictionary, 64 + 6 + 256 + 3 for the first entry and 64 + 1 + 3 × 160 for the second, which differs from /A 1 in the number of entries, the length of a name and the kind of a value.
const yielded = (): Array<[Uint8Array<ArrayBuffer>, PdfDirectObject]> => [
  [key('Longer'), pdfLiteralString('abc')],
  [key('B'), pdfArray([pdfInteger(1), pdfInteger(2)])],
];

// Stores /A 1 but yields other entries.
class YieldsOthers extends PdfDictionaryEntries {
  override *entries(): IterableIterator<[Uint8Array<ArrayBuffer>, PdfDirectObject]> {
    yield* yielded();
  }
}

// Yields each entry it stores twice, read from the instance it is called on.
class YieldsTwice extends PdfDictionaryEntries {
  override *entries(): IterableIterator<[Uint8Array<ArrayBuffer>, PdfDirectObject]> {
    for (const entry of super.entries()) {
      yield entry;
      yield entry;
    }
  }
}

describe('countedObject', () => {
  it('counts the entries a subclass yields from the instance it is called on', () => {
    expect(countedObject(pdfDictionary(new YieldsTwice().set(key('A'), pdfInteger(1)).set(key('Longer'), pdfLiteralString('abc'))))).toStrictEqual({
      bytes: 1460,
      values: 5,
    });
  });

  it('counts the entries through entries when the entries of the class is replaced after it is loaded', () => {
    using entries = vi.spyOn(PdfDictionaryEntries.prototype, 'entries');
    expect([countedObject(pdfDictionary(new PdfDictionaryEntries().set(key('A'), pdfInteger(1)))), entries.mock.calls.length]).toStrictEqual([
      { bytes: 577, values: 2 },
      1,
    ]);
  });

  it('counts the entries a subclass yields from entries, not those it stores', () => {
    const entries = new YieldsOthers().set(key('A'), pdfInteger(1));
    expect([countedObject(pdfDictionary(entries)), countedObject({ kind: 'stream', dictionary: entries, data: new Uint8Array() })]).toStrictEqual([
      { bytes: 1226, values: 5 },
      { bytes: 1226, values: 5 },
    ]);
  });

  it('reads entries once for each dictionary it counts, from an accessor an instance defines', () => {
    const entries = new PdfDictionaryEntries().set(key('A'), pdfInteger(1));
    let reads = 0;
    Object.defineProperty(entries, 'entries', {
      get: () => {
        reads++;
        return yielded;
      },
    });
    expect([countedObject(pdfArray([pdfDictionary(entries), pdfDictionary(entries)])), reads]).toStrictEqual([{ bytes: 2612, values: 11 }, 2]);
  });

  it('counts the entries an object of entries yields from entries, from a caller without type checking', () => {
    const entries = { entries: yielded };
    // @ts-expect-error -- a caller without type checking can pass any object with an entries method as the entries.
    expect(countedObject(pdfDictionary(entries))).toStrictEqual({ bytes: 1226, values: 5 });
  });
});

const integers = (values: ReadonlyArray<number>): PdfDirectObject => pdfArray(values.map(value => pdfInteger(value)));

describe('functionEvaluationCost', () => {
  // ISO 32000-1:2008, 7.10.2: an input weighs 2 samples, or 4 where Order is 3 and its axis has at least 4.
  it.each([
    ['linear', 1, [5, 3], 2 * 2],
    ['cubic on the axis of 4 samples and linear on the one of 3', 3, [4, 3], 4 * 2],
    ['cubic on both axes', 3, [5, 4], 4 * 4],
  ])('charges a sampled function for every sample its inputs can weigh where interpolation is %s', (_, order, sizes, samples) => {
    const dictionary = new PdfDictionaryEntries()
      .set(key('FunctionType'), pdfInteger(0))
      .set(key('Domain'), integers([0, 1, 0, 1]))
      .set(key('Range'), integers([0, 1, 0, 1, 0, 1]))
      .set(key('Size'), integers(sizes))
      .set(key('BitsPerSample'), pdfInteger(8))
      .set(key('Order'), pdfInteger(order));
    const cost = withOperation([], { maxProcessedBytes: 1_000_000, maxImageBytes: 0 }, () =>
      functionEvaluationCost({ kind: 'stream', dictionary, data: new Uint8Array(60) }, value => value, new WeakMap(), { bytes: 0 }),
    );
    // For each of the 3 outputs, 64 bytes and 3 for each of the 8 bits and 2 inputs of each sample.
    expect(cost).toBe(EVALUATION_BYTES + 3 * (64 + 3 * samples * (8 + 2)));
  });
});
