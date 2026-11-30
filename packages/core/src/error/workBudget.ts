import type { ResourceLimitReason } from './resourceLimitError.ts';

import { ResourceLimitError } from './resourceLimitError.ts';

/** Counts work in steps and throws when charges exceed its limit. */
export class WorkBudget {
  readonly limit: number;
  used: number;

  private readonly reason: ResourceLimitReason;
  private readonly message: string;

  constructor(limit: number, reason: ResourceLimitReason, message: string) {
    this.limit = limit;
    this.used = 0;
    this.reason = reason;
    this.message = message;
  }

  charge(steps: number): void {
    this.used += steps;
    if (this.used > this.limit) {
      throw new ResourceLimitError(this.reason, this.message);
    }
  }
}
