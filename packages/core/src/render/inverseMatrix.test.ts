import { describe, expect, it } from 'vitest';

import { singular } from './inverseMatrix.ts';

describe('singular', () => {
  it('counts a matrix as singular when its 2 × 2 part divided by its largest entry has a determinant of 0, an all-zero part included', () => {
    // An all-zero part has no largest entry to divide by, and 1 0 2 0 sends the unit square onto a line, its determinant 1 × 0 − 0 × 2 = 0.
    // Divided by 10, the entry 5 × 10^-324 of 5e-324 0 0 10 becomes 5 × 10^-325, which rounds to 0, being below 2.47 × 10^-324, half the smallest positive double, 4.94 × 10^-324, so the determinant is 0 × 1 − 0 × 0 = 0. Divided by 1, that entry stays 4.94 × 10^-324 in 5e-324 0 0 1, and the determinant is that number, not 0.
    // An entry that is not finite counts as singular; the identity and a matrix whose determinant underflows to 0 unless divided, 1e-200 0 0 1e-200, whose part divided by 10^-200 is the identity, do not.
    const matrices = [
      { name: 'all zeros', matrix: [0, 0, 0, 0, 1, 1] as const },
      { name: '1 0 2 0', matrix: [1, 0, 2, 0, 0, 0] as const },
      { name: '5e-324 0 0 10', matrix: [5e-324, 0, 0, 10, 0, 0] as const },
      { name: '5e-324 0 0 1', matrix: [5e-324, 0, 0, 1, 0, 0] as const },
      { name: 'an infinite entry', matrix: [Number.POSITIVE_INFINITY, 0, 0, 1, 0, 0] as const },
      { name: 'the identity', matrix: [1, 0, 0, 1, 0, 0] as const },
      { name: '1e-200 0 0 1e-200', matrix: [1e-200, 0, 0, 1e-200, 0, 0] as const },
    ];
    expect(matrices.map(({ name, matrix }) => ({ name, singular: singular(matrix) }))).toStrictEqual([
      { name: 'all zeros', singular: true },
      { name: '1 0 2 0', singular: true },
      { name: '5e-324 0 0 10', singular: true },
      { name: '5e-324 0 0 1', singular: false },
      { name: 'an infinite entry', singular: true },
      { name: 'the identity', singular: false },
      { name: '1e-200 0 0 1e-200', singular: false },
    ]);
  });
});
