import { describe, expect, it } from 'vitest';

import { ResourceLimitError } from './resourceLimitError.ts';
import { WorkBudget, isExhausted } from './workBudget.ts';

const atLimit = (): WorkBudget => {
  const budget = new WorkBudget(5, 'max-operations', 'operation budget exhausted');
  budget.charge(2);
  budget.charge(3);
  return budget;
};

describe('WorkBudget', () => {
  it('recognizes only processed-byte and image-byte exhaustion', () => {
    expect(
      [
        new ResourceLimitError('max-processed-bytes', 'bytes'),
        new ResourceLimitError('max-image-bytes', 'images'),
        new ResourceLimitError('max-operations', 'operations'),
        new Error('bytes'),
        { reason: 'max-processed-bytes' },
        null,
      ].map(isExhausted),
    ).toStrictEqual([true, true, false, false, false, false]);
  });

  it('keeps remaining work at zero after charges exceed the limit', () => {
    const budget = new WorkBudget(5, 'max-operations', 'operation budget exhausted');
    budget.charge(2);
    expect([budget.used, budget.remaining]).toStrictEqual([2, 3]);
    budget.charge(3);
    expect([budget.used, budget.remaining]).toStrictEqual([5, 0]);
    const charge = () => {
      budget.charge(1);
    };
    expect(charge).toThrow(ResourceLimitError);
    expect([budget.used, budget.remaining]).toStrictEqual([6, 0]);
    expect(charge).toThrow(expect.objectContaining({ reason: 'max-operations' }));
    expect([budget.used, budget.remaining]).toStrictEqual([7, 0]);
  });

  it('charges each refusal beyond both the limit and earlier refusals', () => {
    const budget = new WorkBudget(5, 'max-operations', 'operation budget exhausted');
    budget.charge(2);
    const refuse = () => budget.refuse();
    expect(refuse).toThrow(ResourceLimitError);
    expect([budget.used, budget.remaining]).toStrictEqual([6, 0]);
    expect(refuse).toThrow(expect.objectContaining({ reason: 'max-operations' }));
    expect([budget.used, budget.remaining]).toStrictEqual([7, 0]);
  });

  it('allows charges through the limit and throws with the supplied reason one step past it', () => {
    expect(atLimit().used).toBe(5);
    const pastLimit = (): void => {
      atLimit().charge(1);
    };
    expect(pastLimit).toThrow(ResourceLimitError);
    expect(pastLimit).toThrow(expect.objectContaining({ reason: 'max-operations' }));
  });
});
