import type { WorkBudget } from '../error/workBudget.ts';

import { isExhausted, processedBytesBudget } from '../error/workBudget.ts';

/** Library code read the operation's meter outside any operation: an entry point is missing its scope. Internal; never a result of input. */
export class OperationScopeError extends Error {
  constructor() {
    super('document work ran outside an operation scope');
    this.name = 'OperationScopeError';
  }
}

/** Whether an error must pass through every tolerant reader: the budget running out, or work running outside an operation. */
export const mustPropagate = (error: unknown): boolean => error instanceof OperationScopeError || isExhausted(error);

// The library is synchronous, so one slot holds the meter of the operation running now.
let active: WorkBudget | undefined;

const GIBIBYTE = 1024 * 1024 * 1024;

/** The default processed-bytes budget of one operation on a source of `sourceLength` bytes: 1 GiB or 64 times the source, whichever is larger. */
export const defaultMaxProcessedBytes = (sourceLength: number): number => Math.max(GIBIBYTE, 64 * sourceLength);

/** The meter of the running operation; throws OperationScopeError outside one, so a path without a scope fails rather than going uncharged. */
export const currentMeter = (): WorkBudget => {
  if (active === undefined) {
    throw new OperationScopeError();
  }
  return active;
};

/** Runs one public operation under a fresh budget of `limit` bytes, or inside the running operation's budget when called from one. */
export const withOperation = <T>(limit: number, run: () => T): T => {
  if (active !== undefined) {
    return run();
  }
  active = processedBytesBudget(limit);
  try {
    return run();
  } finally {
    active = undefined;
  }
};

/** Runs one step of deferred work under `meter`, which the caller keeps across the steps of one read. */
export const withMeter = <T>(meter: WorkBudget, run: () => T): T => {
  const outer = active;
  active = meter;
  try {
    return run();
  } finally {
    active = outer;
  }
};
