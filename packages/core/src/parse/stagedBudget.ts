import type { ResourceLimitError } from '../error/resourceLimitError.ts';

import { WorkBudget } from '../error/workBudget.ts';

/**
 * A budget that holds what one attempt at a parse charges until the attempt is kept, so that an attempt the end of its segment cut short is not charged, and charges `outer` once its charges pass what `outer` has left, so that `outer` throws its own error then.
 */
export class StagedBudget extends WorkBudget {
  private readonly outer: WorkBudget;
  private charged = 0;

  constructor(outer: WorkBudget) {
    super(outer.remaining, 'max-processed-bytes', 'a staged parse passed its budget');
    this.outer = outer;
  }

  override charge(steps: number): void {
    this.used += steps;
    if (this.used > this.limit) {
      this.commit();
    }
    this.pollWhenDue();
  }

  // The stop checks of `outer` run as its charges would reach each multiple with what the attempt holds, so that a long parse is asked as it goes, and not again when the attempt is charged.
  override pollWhenDue(pending = 0): void {
    this.outer.pollWhenDue(this.used - this.charged + pending);
  }

  override poll(): void {
    this.outer.poll();
  }

  override refuse(): never {
    this.commit();
    return this.outer.refuse();
  }

  override error(): ResourceLimitError {
    return this.outer.error();
  }

  /** Charges `outer` what the attempt has charged since the last commit. */
  commit(): void {
    const steps = this.used - this.charged;
    this.charged = this.used;
    if (steps > 0) {
      this.outer.charge(steps);
    }
  }
}
