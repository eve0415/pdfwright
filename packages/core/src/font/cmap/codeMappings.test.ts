import { describe, expect, it } from 'vitest';

import { ResourceLimitError } from '../../error/resourceLimitError.ts';

import { GrowingArray } from './codeMappings.ts';

// 2^49 two-byte units, a power of two the array doubles to from 64, 2^50 bytes, past the memory any engine maps for one array (ECMA-262 16th edition (ES2025), 6.2.9.1).
const growTooMuch = (): void => {
  new GrowingArray(Uint16Array, 64, 'the test units').push({ length: 2 ** 49 });
};

describe('growing CMap arrays', () => {
  it('throws ResourceLimitError allocation-failed with the bytes of the array it could not grow to', () => {
    expect(growTooMuch).toThrow(ResourceLimitError);
    expect(growTooMuch).toThrow(expect.objectContaining({ reason: 'allocation-failed', length: 2 ** 50 }));
  });
});
