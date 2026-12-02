import type { WorkBudget } from '../error/workBudget.ts';

import { imageBytesBudget, isExhausted, processedBytesBudget } from '../error/workBudget.ts';

/** Library code read the operation's meter outside any operation: an entry point is missing its scope. Internal; never a result of input. */
export class OperationScopeError extends Error {
  constructor() {
    super('document work ran outside an operation scope');
    this.name = 'OperationScopeError';
  }
}

/** Whether an error must pass through every tolerant reader: an operation's budget running out, or work running outside an operation. */
export const mustPropagate = (error: unknown): boolean => error instanceof OperationScopeError || isExhausted(error);

/** The limits of one operation: bytes processed, and decoded image bytes that colour conversion reads. */
export interface OperationLimits {
  readonly maxProcessedBytes: number;
  readonly maxImageBytes: number;
}

/** The budgets one operation, or one read of a streamed save, spends. */
export interface OperationBudgets {
  readonly meter: WorkBudget;
  readonly images: WorkBudget;
  // The images whose conversion has been charged in this operation.
  readonly charged: WeakSet<WeakKey>;
}

// The operation running now: the documents it works on and its budgets.
interface Operation {
  readonly owners: ReadonlyArray<object>;
  readonly budgets: OperationBudgets;
}

// The library is synchronous, so one slot holds the operation running now.
let active: Operation | undefined;

const GIBIBYTE = 1024 * 1024 * 1024;

/** The default processed-bytes budget of one operation on a source of `sourceLength` bytes: 1 GiB or 64 times the source, whichever is larger. */
export const defaultMaxProcessedBytes = (sourceLength: number): number => Math.max(GIBIBYTE, 64 * sourceLength);

/** The default image-bytes budget of one operation on a source of `sourceLength` bytes: 4 GiB or 64 times the source, whichever is larger. */
export const defaultMaxImageBytes = (sourceLength: number): number => Math.max(4 * GIBIBYTE, 64 * sourceLength);

/** Fresh budgets for one operation or one read of a streamed save. */
export const operationBudgets = (limits: OperationLimits): OperationBudgets => ({
  meter: processedBytesBudget(limits.maxProcessedBytes),
  images: imageBytesBudget(limits.maxImageBytes),
  charged: new WeakSet(),
});

const running = (): Operation => {
  if (active === undefined) {
    throw new OperationScopeError();
  }
  return active;
};

/** The meter of the running operation; throws OperationScopeError outside one, so a path without a scope fails rather than going uncharged. */
export const currentMeter = (): WorkBudget => running().budgets.meter;

/** The running operation's meter, when a helper can also be called independently of a document. */
export const optionalCurrentMeter = (): WorkBudget | undefined => active?.budgets.meter;

/**
 * Charges `bytes`, the decoded size an image's dictionary declares, to the running operation's image budget the first time the conversion of `image` reads it in this operation.
 * Every later reading of the same conversion in the operation is free, since a conversion reads an image's rows a fixed number of times.
 */
export const chargeImage = (image: WeakKey, bytes: number): void => {
  const { budgets } = running();
  if (budgets.charged.has(image)) {
    return;
  }
  budgets.charged.add(image);
  budgets.images.charge(bytes);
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
 * Runs one public operation on the documents `owners` names under fresh budgets.
 * Called from a running operation on the same documents, it shares that operation's budgets; called from one on other documents, such as a callback of another document's call, it runs under its own budgets and the outer ones resume after it.
 */
export const withOperation = <T>(owners: ReadonlyArray<object>, limits: OperationLimits, run: () => T): T => {
  const outer = active;
  if (outer !== undefined && owners.every(owner => outer.owners.includes(owner))) {
    return run();
  }
  return installed({ owners, budgets: operationBudgets(limits) }, run);
};

/** Runs one step of deferred work under `budgets`, which the caller keeps across the steps of one read. */
export const withBudgets = <T>(budgets: OperationBudgets, run: () => T): T => installed({ owners: [], budgets }, run);
