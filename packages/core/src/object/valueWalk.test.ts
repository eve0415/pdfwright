import type { PdfDirectObject } from './pdfObject.ts';

import { describe, expect, it } from 'vitest';

import { InvalidArgumentError } from '../error/invalidArgumentError.ts';
import { ResourceLimitError } from '../error/resourceLimitError.ts';

import { PdfDictionaryEntries, pdfArray, pdfDictionary, pdfInteger, pdfName } from './pdfObject.ts';
import { DEFAULT_COPY_LIMITS, DEFAULT_WALK_LIMITS, ValueWalk } from './valueWalk.ts';

// An array of the given length that holds no items, since the walk reads only the length of a container it enters.
const sized = (length: number): Extract<PdfDirectObject, { kind: 'array' }> => {
  const items: Array<PdfDirectObject> = [];
  items.length = length;
  return pdfArray(items);
};

const small = { recursionDepth: 3, trackAfterValues: 10, maxRepeatedValues: 6 } as const;

const missingAtThree = (): never => new ValueWalk('the value', small).sparse(3);

describe('value walks', () => {
  it('checks identities from the container that takes the values past 4,194,304 by default', () => {
    const walk = new ValueWalk('the value', DEFAULT_WALK_LIMITS);
    expect([walk.count(4_194_303), walk.count(1), walk.count(1)]).toStrictEqual([false, false, true]);
  });

  it('allows 16,777,216 repeated values by default and refuses one more', () => {
    const walk = new ValueWalk('the value', DEFAULT_WALK_LIMITS);
    walk.track();
    const large = sized(16_777_216);
    const one = pdfArray([pdfInteger(7)]);
    for (const container of [large, large, one]) {
      walk.enter(container);
      walk.leave(container);
    }
    const over = () => {
      walk.enter(one);
    };
    expect(over).toThrow(ResourceLimitError);
    expect(over).toThrow(expect.objectContaining({ reason: 'repeated-values' }));
  });

  it('checks identities in a copy from the container that takes the values past 1,000,000', () => {
    const walk = new ValueWalk('the value', DEFAULT_COPY_LIMITS);
    expect([walk.count(999_999), walk.count(1), walk.count(1)]).toStrictEqual([false, false, true]);
  });

  it('allows a copy 65,536 repeated values and refuses one more', () => {
    const walk = new ValueWalk('the value', DEFAULT_COPY_LIMITS);
    walk.track();
    const large = sized(65_536);
    const one = pdfArray([pdfInteger(7)]);
    for (const container of [large, large, one]) {
      walk.enter(container);
      walk.leave(container);
    }
    const over = () => {
      walk.enter(one);
    };
    expect(over).toThrow(ResourceLimitError);
    expect(over).toThrow(expect.objectContaining({ reason: 'repeated-values' }));
  });

  it('counts a repeated dictionary by its keys, null entries included', () => {
    const entries = new PdfDictionaryEntries([
      [pdfName('K').bytes, pdfInteger(7)],
      [pdfName('Absent').bytes, { kind: 'null' }],
    ]);
    const walk = new ValueWalk('the value', small);
    walk.track();
    const dictionary = pdfDictionary(entries);
    for (let visit = 0; visit < 4; visit++) {
      walk.enter(dictionary);
      walk.leave(dictionary);
    }
    // Three repeats of two keys each reach the limit of 6, and a fourth passes it.
    const over = () => {
      walk.enter(dictionary);
    };
    expect(over).toThrow(expect.objectContaining({ reason: 'repeated-values' }));
  });

  it('refuses a container entered again before it is left, and counts one entered again after it is left', () => {
    const walk = new ValueWalk('object 4 0', small);
    walk.track();
    const items: Array<PdfDirectObject> = [pdfInteger(7)];
    walk.enter(pdfArray(items));
    walk.leave(pdfArray(items));
    walk.enter(pdfArray(items));
    // Another wrapper of the same items is the same container.
    const run = () => {
      walk.enter(pdfArray(items));
    };
    expect(run).toThrow(InvalidArgumentError);
    expect(run).toThrow(expect.objectContaining({ reason: 'cyclic-object' }));
    expect(run).toThrow(/object 4 0/u);
  });

  it('refuses a missing array item by its index', () => {
    expect(missingAtThree).toThrow(InvalidArgumentError);
    expect(missingAtThree).toThrow(expect.objectContaining({ reason: 'sparse-array' }));
    expect(missingAtThree).toThrow(/index 3/u);
  });
});
