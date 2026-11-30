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

// The operation running now: the documents it works on and its meter.
interface Operation {
  readonly owners: ReadonlyArray<object>;
  readonly meter: WorkBudget;
}

// The library is synchronous, so one slot holds the operation running now.
let active: Operation | undefined;

const GIBIBYTE = 1024 * 1024 * 1024;

/** The default processed-bytes budget of one operation on a source of `sourceLength` bytes: 1 GiB or 64 times the source, whichever is larger. */
export const defaultMaxProcessedBytes = (sourceLength: number): number => Math.max(GIBIBYTE, 64 * sourceLength);

/** The meter of the running operation; throws OperationScopeError outside one, so a path without a scope fails rather than going uncharged. */
export const currentMeter = (): WorkBudget => {
  if (active === undefined) {
    throw new OperationScopeError();
  }
  return active.meter;
};

// Runs `run` with `operation` as the running one, and puts back whatever ran before.
const installed = <T>(operation: Operation, run: () => T): T => {
  const outer = active;
  active = operation;
  try {
    return run();
  } finally {
    active = outer;
  }
};

/**
 * Runs one public operation on the documents `owners` names under a fresh budget of `limit` bytes.
 * Called from a running operation on the same documents, it shares that operation's budget; called from one on other documents, such as a callback of another document's call, it runs under its own budget and the outer one resumes after it.
 */
export const withOperation = <T>(owners: ReadonlyArray<object>, limit: number, run: () => T): T => {
  const running = active;
  if (running !== undefined && owners.every(owner => running.owners.includes(owner))) {
    return run();
  }
  return installed({ owners, meter: processedBytesBudget(limit) }, run);
};

/** Runs one step of deferred work under `meter`, which the caller keeps across the steps of one read. */
export const withMeter = <T>(meter: WorkBudget, run: () => T): T => installed({ owners: [], meter }, run);
