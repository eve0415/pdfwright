import { ResourceLimitError } from '@pdfwright/core';

/** Package code asked for an array whose length is not a non-negative safe integer: a defect in the caller, never a result of input, and never a ResourceLimitError. Internal. */
export class AllocationLengthError extends Error {
  readonly length: number;

  constructor(length: number, what: string) {
    super(`the length ${String(length)} asked for ${what} is not a non-negative safe integer`);
    this.name = 'AllocationLengthError';
    this.length = length;
  }
}

/**
 * A new Uint8Array of `length` bytes, `what` naming it in the error, as core's `allocateBytes` makes one.
 * A length that is not a non-negative safe integer, the lengths ECMA-262 16th edition (ES2025), 7.1.22 (ToIndex) accepts without truncating a fraction, throws AllocationLengthError. With the length checked, the RangeError ECMA-262 6.2.9.1 and 25.1.3.1 leave is CreateByteDataBlock's when the engine cannot create the block, which throws ResourceLimitError reason `allocation-failed` with the engine's error as `cause` and `length` in bytes, so that a refusal of an input-sized array is reported as a resource limit (CWE-770, CWE-755).
 */
export const allocateBytes = (length: number, what: string): Uint8Array<ArrayBuffer> => {
  if (!Number.isSafeInteger(length) || length < 0) {
    throw new AllocationLengthError(length, what);
  }
  try {
    return new Uint8Array(length);
  } catch (error: unknown) {
    if (error instanceof RangeError) {
      throw new ResourceLimitError('allocation-failed', `${what} of ${String(length)} bytes could not be allocated`, undefined, { cause: error, length });
    }
    throw error;
  }
};
