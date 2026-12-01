import type { ResourceLimitReason } from './resourceLimitError.ts';

import { ResourceLimitError } from './resourceLimitError.ts';

/** The budget a decoder checks before writing output and charges for the bytes it produces. */
export type WorkMeter = Pick<WorkBudget, 'remaining' | 'charge' | 'refuse'>;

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

  /** Steps that can still be charged without exceeding the limit. */
  get remaining(): number {
    return Math.max(0, this.limit - this.used);
  }

  charge(steps: number): void {
    this.used += steps;
    if (this.used > this.limit) {
      throw new ResourceLimitError(this.reason, this.message);
    }
  }

  /** Throws the budget's error for work that needs more than the remaining steps, charging one step past the limit. */
  refuse(): never {
    this.used = Math.max(this.used, this.limit) + 1;
    throw new ResourceLimitError(this.reason, this.message);
  }
}

/** A budget of the bytes one operation processes: stream bytes read and produced by decoders, and file syntax parsed. */
export const processedBytesBudget = (limit: number): WorkBudget =>
  new WorkBudget(limit, 'max-processed-bytes', `the operation processes more than maxProcessedBytes (${String(limit)} bytes)`);

/** A budget of the decoded image bytes that colour conversion reads in one operation. */
export const imageBytesBudget = (limit: number): WorkBudget =>
  new WorkBudget(limit, 'max-image-bytes', `the operation converts images of more than maxImageBytes (${String(limit)} bytes) decoded`);

/** Whether an error is one of an operation's budgets running out, which every tolerant reader must let through. */
export const isExhausted = (error: unknown): error is ResourceLimitError =>
  error instanceof ResourceLimitError && (error.reason === 'max-processed-bytes' || error.reason === 'max-image-bytes');
