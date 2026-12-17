import { describe, expect, expectTypeOf, it } from 'vitest';

import { AllocationLengthError, allocate, allocateBytes, copiedBytes } from './allocation.ts';
import { ResourceLimitError } from './resourceLimitError.ts';

describe('allocate', () => {
  it('returns a new array of the length asked for, zero included', () => {
    const words = allocate(Uint16Array, 3, 'the words');
    const block = allocate(ArrayBuffer, 5, 'the block');
    expectTypeOf(words).toEqualTypeOf<Uint16Array<ArrayBuffer>>();
    expectTypeOf(allocate(Float64Array, 1, 'the samples')).toEqualTypeOf<Float64Array<ArrayBuffer>>();
    expectTypeOf(block).toEqualTypeOf<ArrayBuffer>();
    expect([words, block.byteLength, allocate(Uint8Array, 0, 'nothing')]).toStrictEqual([new Uint16Array(3), 5, new Uint8Array(0)]);
  });

  // 2^53 bytes, past V8's largest typed array and refused by JavaScriptCore as out of memory, so every runtime refuses it whatever memory it can map.
  it('throws ResourceLimitError allocation-failed with the bytes asked for and the engine refusal as cause', () => {
    let refusal: unknown;
    try {
      allocate(Float64Array, 2 ** 50, 'the samples');
    } catch (error: unknown) {
      refusal = error;
    }
    expect(refusal).toBeInstanceOf(ResourceLimitError);
    expect(refusal).toMatchObject({ reason: 'allocation-failed', length: 2 ** 53 });
    expect(refusal).not.toHaveProperty('offset');
    expect(refusal instanceof ResourceLimitError ? refusal.cause : undefined).toBeInstanceOf(RangeError);
  });

  it.each([
    ['a typed array', () => allocate(Uint8Array, Number.MAX_SAFE_INTEGER, 'the bytes')],
    ['an ArrayBuffer', () => allocate(ArrayBuffer, Number.MAX_SAFE_INTEGER, 'the block')],
  ])('refuses %s at the largest safe length, counting one byte for each element', (_, largest) => {
    expect(largest).toThrow(ResourceLimitError);
    expect(largest).toThrow(expect.objectContaining({ reason: 'allocation-failed', length: Number.MAX_SAFE_INTEGER }));
  });

  it.each([-1, 0.5, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 53])('throws AllocationLengthError, not ResourceLimitError, for the length %d', length => {
    const ask = () => allocate(Uint8Array, length, 'the bytes');
    expect(ask).toThrow(AllocationLengthError);
    expect(ask).toThrow(expect.objectContaining({ length }));
    expect(ask).not.toThrow(ResourceLimitError);
  });

  it('passes through an error other than a RangeError from the constructor', () => {
    class Refusing extends Uint8Array<ArrayBuffer> {
      constructor(length: number) {
        super(new ArrayBuffer(0));
        throw new TypeError(`refused ${String(length)}`);
      }
    }
    expect(() => allocate(Refusing, 4, 'the bytes')).toThrow(TypeError);
  });
});

describe('allocateBytes', () => {
  it('returns a new Uint8Array of the length asked for, zero included', () => {
    const bytes = allocateBytes(3, 'the bytes');
    expectTypeOf(bytes).toEqualTypeOf<Uint8Array<ArrayBuffer>>();
    expect([bytes, allocateBytes(0, 'nothing')]).toStrictEqual([new Uint8Array(3), new Uint8Array(0)]);
  });

  // 2^50 bytes, past the memory any engine maps for one array, as randomAccessSource.test.ts relies on in every runtime.
  it('throws ResourceLimitError allocation-failed with the bytes asked for and the engine refusal as cause', () => {
    let refusal: unknown;
    try {
      allocateBytes(2 ** 50, 'the bytes');
    } catch (error: unknown) {
      refusal = error;
    }
    expect(refusal).toBeInstanceOf(ResourceLimitError);
    expect(refusal).toMatchObject({ reason: 'allocation-failed', length: 2 ** 50 });
    expect(refusal instanceof ResourceLimitError ? refusal.cause : undefined).toBeInstanceOf(RangeError);
  });

  it.each([-1, 1.5, Number.NaN, 2 ** 53])('throws AllocationLengthError, not ResourceLimitError, for the length %d', length => {
    const ask = () => allocateBytes(length, 'the bytes');
    expect(ask).toThrow(AllocationLengthError);
    expect(ask).toThrow(expect.objectContaining({ length }));
  });
});

describe('copiedBytes', () => {
  it('copies only the bytes of a view into an array of its own', () => {
    const buffer = Uint8Array.of(1, 2, 3, 4, 5);
    const copy = copiedBytes(buffer.subarray(1, 4), 'the bytes');
    buffer.fill(0);
    expectTypeOf(copy).toEqualTypeOf<Uint8Array<ArrayBuffer>>();
    expect([copy, copy.buffer.byteLength, copiedBytes(new Uint8Array(0), 'nothing')]).toStrictEqual([Uint8Array.of(2, 3, 4), 3, new Uint8Array(0)]);
  });

  it('throws ResourceLimitError allocation-failed with the bytes asked for when the bytes report more than can be allocated', () => {
    // Only the length is read before the copy is allocated.
    const reported = new Proxy(Uint8Array.of(1), { get: (_target, key) => (key === 'length' ? Number.MAX_SAFE_INTEGER : undefined) });
    const copy = () => copiedBytes(reported, 'the bytes');
    expect(copy).toThrow(ResourceLimitError);
    expect(copy).toThrow(expect.objectContaining({ reason: 'allocation-failed', length: Number.MAX_SAFE_INTEGER }));
  });
});
