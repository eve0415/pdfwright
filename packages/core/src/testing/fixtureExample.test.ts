import { describe, expect, it } from 'vitest';

import { loadIntactAndDamaged } from './fixtureExample.ts';

describe('readme fixture example', () => {
  it('loads the built file intact and rebuilds the cross-reference data of the damaged copy', () => {
    expect(loadIntactAndDamaged()).toStrictEqual(['intact', 'reconstructed']);
  });
});
