import type { ReadonlyPdfDictionary, ReadonlyPdfDirectObject } from './pdfObject.ts';

import { describe, expect, it } from 'vitest';

import { InvalidArgumentError } from '../error/invalidArgumentError.ts';

import { PdfDictionaryEntries, pdfArray, pdfDictionary, pdfInteger, pdfLiteralString, pdfName } from './pdfObject.ts';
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

const entriesOf = (value: ReturnType<typeof ownedCopy>): Array<readonly [Uint8Array, ReadonlyPdfDirectObject]> => {
  if (value.kind !== 'dictionary') {
    throw new Error('expected a dictionary');
  }
  return [...value.entries.entries()];
};

describe('ownedCopy', () => {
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
});
