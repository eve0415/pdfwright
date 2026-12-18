import { ResourceLimitError } from '@pdfwright/core';
import { describe, expect, expectTypeOf, it } from 'vitest';

import { AllocationLengthError, allocateBytes } from './allocateBytes.ts';

// 2^53 − 1 bytes is past V8's largest typed array and refused by JavaScriptCore as out of memory, so every runtime refuses it whatever memory it can map.
const largest = () => allocateBytes(Number.MAX_SAFE_INTEGER, 'the bytes');

describe('allocateBytes', () => {
  it('returns a new zeroed Uint8Array of the length asked for, zero included', () => {
    const bytes = allocateBytes(3, 'the bytes');
    expectTypeOf(bytes).toEqualTypeOf<Uint8Array<ArrayBuffer>>();
    expect([bytes, allocateBytes(0, 'nothing')]).toStrictEqual([new Uint8Array(3), new Uint8Array(0)]);
  });

  it('throws ResourceLimitError allocation-failed at the largest safe length, with the bytes asked for and the engine refusal as cause', () => {
    expect(largest).toThrow(ResourceLimitError);
    expect(largest).toThrow(expect.objectContaining({ reason: 'allocation-failed', length: 2 ** 53 - 1 }));
    let refusal: unknown;
    try {
      largest();
    } catch (error: unknown) {
      refusal = error;
    }
    expect(refusal instanceof ResourceLimitError ? refusal.cause : undefined).toBeInstanceOf(RangeError);
  });

  it.each([-1, 0.5, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 53])('throws AllocationLengthError, not ResourceLimitError, for the length %d', length => {
    const ask = () => allocateBytes(length, 'the bytes');
    expect(ask).toThrow(AllocationLengthError);
    expect(ask).toThrow(expect.objectContaining({ length }));
    expect(ask).not.toThrow(ResourceLimitError);
  });
});
