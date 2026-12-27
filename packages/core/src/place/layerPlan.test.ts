import { describe, expect, it } from 'vitest';

import { InvalidArgumentError } from '../error/invalidArgumentError.ts';

import { layerFilterBudget } from './layerPlan.ts';

describe('layerFilterBudget', () => {
  it('refuses a limit that is not a non-negative safe integer', () => {
    expect(() => layerFilterBudget('filterLayers', { maxOperations: -1 })).toThrow(InvalidArgumentError);
    expect(() => layerFilterBudget('filterLayers', { maxContentBytes: 0.5 })).toThrow(InvalidArgumentError);
  });
});
