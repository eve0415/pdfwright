import { ResourceLimitError } from './resourceLimitError.ts';

/** Library code asked for an array whose length is not a non-negative safe integer: a defect in the caller, never a result of input, and never a ResourceLimitError. Internal. */
export class AllocationLengthError extends Error {
  readonly length: number;

  constructor(length: number, what: string) {
    super(`the length ${String(length)} asked for ${what} is not a non-negative safe integer`);
    this.name = 'AllocationLengthError';
    this.length = length;
  }
}

/** Throws AllocationLengthError unless `length` is a non-negative safe integer, the lengths ECMA-262 16th edition (ES2025), 7.1.22 (ToIndex) accepts, without the truncation it applies to a fraction. */
export const checkAllocationLength = (length: number, what: string): void => {
  if (!Number.isSafeInteger(length) || length < 0) {
    throw new AllocationLengthError(length, what);
  }
};

/**
 * A new typed array or ArrayBuffer of `length` elements, `what` naming it in the error.
 * A length that is not a non-negative safe integer throws AllocationLengthError. A RangeError from the constructor then throws ResourceLimitError reason `allocation-failed`, with the engine's error as `cause` and `length` in bytes.
 * Strings, plain arrays and Maps are not allocated through this, since they have no block to fail on.
 */
export const allocate = <T extends ArrayBuffer | ArrayBufferView<ArrayBuffer>>(
  Type: { new (length: number): T; readonly BYTES_PER_ELEMENT?: number },
  length: number,
  what: string,
): T => {
  checkAllocationLength(length, what);
  try {
    return new Type(length);
  } catch (error: unknown) {
    // ECMA-262 16th edition (ES2025), 6.2.9.1 and 25.1.3.1: with the length checked above, the RangeError the specification leaves is CreateByteDataBlock's when the block cannot be created, past the engine's largest length or the memory it can map. An engine can also throw a RangeError for a call stack exhausted at this call, as `LoadOptions.maxNesting` documents for deep values, and that is reported the same way.
    if (error instanceof RangeError) {
      const bytes = length * (Type.BYTES_PER_ELEMENT ?? 1);
      throw new ResourceLimitError('allocation-failed', `${what} of ${String(bytes)} bytes could not be allocated`, undefined, { cause: error, length: bytes });
    }
    throw error;
  }
};
