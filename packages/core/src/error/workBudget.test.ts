import { describe, expect, it } from 'vitest';

import { ResourceLimitError } from './resourceLimitError.ts';
import { WorkBudget } from './workBudget.ts';

const atLimit = (): WorkBudget => {
  const budget = new WorkBudget(5, 'max-operations', 'operation budget exhausted');
  budget.charge(2);
  budget.charge(3);
  return budget;
};

describe('WorkBudget', () => {
  it('allows charges through the limit and throws with the supplied reason one step past it', () => {
    expect(atLimit().used).toBe(5);
    const pastLimit = (): void => {
      atLimit().charge(1);
    };
    expect(pastLimit).toThrow(ResourceLimitError);
    expect(pastLimit).toThrow(expect.objectContaining({ reason: 'max-operations' }));
  });
});
