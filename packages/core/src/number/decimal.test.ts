import { describe, expect, it } from 'vitest';

import { InvalidArgumentError } from '../error/invalidArgumentError.ts';

import { formatRational } from './decimal.ts';

describe('rational formatting', () => {
  it.each([0n, -1n])('refuses denominator %s before dividing or rounding', denominator => {
    expect(formatRational({ numerator: 7n, denominator: 1n }, 5)).toBe('7');
    for (const numerator of [0n, 7n, -7n]) {
      const run = () => formatRational({ numerator, denominator }, 5);
      expect(run).toThrow(InvalidArgumentError);
      expect(run).toThrow(expect.objectContaining({ reason: 'invalid-rational' }));
    }
  });
});
