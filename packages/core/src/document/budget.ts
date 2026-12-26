import type { WorkBudget } from '../error/workBudget.ts';
import type { LoadedDocument } from './loadDocument.ts';

import { InvalidArgumentError } from '../error/invalidArgumentError.ts';
import { absorbRejection, deferred } from '../operation/deferredResult.ts';
import { isStopCallback, operationBudgets, stopCheck, withScope } from '../operation/operation.ts';

import { internalsOf } from './documentInternals.ts';

/** The limits of a budget. Each defaults to, and is capped at, the smallest of the budget's documents' own limit of that name. */
export interface BudgetOptions {
  /** Most bytes every call inside the budget's entries may process in total, counted as `LoadOptions.maxProcessedBytes` counts them for one call. Past it, ResourceLimitError with reason `max-processed-bytes`. */
  readonly maxProcessedBytes?: number;
  /** Most decoded image bytes colour conversion and `renderPage` may read in total across the calls inside the budget's entries, counted as `LoadOptions.maxImageBytes` counts them for one call. Past it, ResourceLimitError with reason `max-image-bytes`. */
  readonly maxImageBytes?: number;
  /** Most bytes the calls inside the budget's entries may ask the RandomAccessSource's `read` of their documents for in total, counted as `LoadOptions.maxSourceReadBytes` counts them for one call. `Infinity`, which `LoadedDocument.limits` reports for an unbounded allowance, is accepted and caps nothing. Past it, ResourceLimitError with reason `max-source-read-bytes`. */
  readonly maxSourceReadBytes?: number;
  /**
   * Asked whether to stop the work under way inside the budget's entries, as `LoadOptions.shouldStop` is asked inside one call: when an entry, and each call inside it, starts, and as the work goes on. The `shouldStop` of each of the budget's documents is asked too.
   * Returning true stops the entry with ResourceLimitError reason `stopped`, and false lets it go on; any other result stops it as true does, and a throw stops it with the thrown value as the error's `cause`. A call the callback makes itself is not stopped by it, and a read of a document's objects from inside it is refused as for `LoadOptions.shouldStop`. A value that is not a function throws InvalidArgumentError with reason `budget-options`.
   */
  readonly shouldStop?: () => boolean;
}

/**
 * How much of one limit a budget has used, read when it is asked for.
 * Read from `Budget.processedBytes`, `spent > limit` means this budget's processed bytes have run out, so its next entry is refused before `run` starts, and `remaining === 0` means every further charge of a byte or more is refused; at `spent === limit` an entry that charges nothing still runs.
 * Both readings are of this budget alone, and exact for processed bytes only. A call's own `maxProcessedBytes`, an enclosing budget, or the limits of a document the budget does not list (as in `compareDocuments` with only one of its documents listed) can refuse a call while this budget still reads `spent <= limit`, and an enclosing budget or capped call that has run out can refuse an entry the same way. A refused charge still counts here in full, so it can take this budget past its limit too, while the error names only the limit with the least room: after a refusal inside an entry, read this budget to learn whether it has run out as well.
 * An image or source-read refusal refuses only that charge and leaves later entries running, so `spent > limit` read from `imageBytes` or `sourceReadBytes` does not mean an entry will be refused.
 */
export interface BudgetUse {
  /** The limit in force: the option, capped at the smallest own limit of the budget's documents. */
  readonly limit: number;
  /** Everything charged so far, across every entry. After a ResourceLimitError thrown inside an entry, by this budget or by a budget or capped call inside it, an upper bound on the work done rather than a measure of it. */
  readonly spent: number;
  /** `max(0, limit - spent)`: the budget's own room, not counting any budget or call an entry runs inside. */
  readonly remaining: number;
}

/** A result `Budget.run` accepts from its callback: anything but a value whose work runs when it is consumed, which would run outside the entry. */
export type BudgetResult<T = unknown> = T extends PromiseLike<unknown> | Iterator<unknown> | AsyncIterator<unknown> | AsyncIterable<unknown> ? never : T;

/**
 * One allowance of work on a fixed list of loaded documents, which `run` enters synchronously any number of times, so that a job split across `await`s cannot process more than its options allow in total.
 * The readings are taken when they are read, between entries as well as inside one.
 */
export interface Budget {
  /** The processed bytes the entries have charged, against `BudgetOptions.maxProcessedBytes`. */
  readonly processedBytes: BudgetUse;
  /** The decoded image bytes the entries have charged, against `BudgetOptions.maxImageBytes`. */
  readonly imageBytes: BudgetUse;
  /** The bytes the entries have asked the documents' RandomAccessSource reads for, against `BudgetOptions.maxSourceReadBytes`. */
  readonly sourceReadBytes: BudgetUse;
  /**
   * Runs `run` with every call on the budget's documents made while it runs charged to the budget, and returns what `run` returns.
   * Once the budget's processed bytes have run out, every later entry throws ResourceLimitError with reason `max-processed-bytes` before `run` starts. An image or source-read refusal leaves later entries running, and refuses only their image work or their reads of the source.
   * `run` must do its work before it returns. A result whose work runs when it is consumed, a promise or other thenable, an iterator such as a generator, or an async iterable such as an async generator or a stream, throws InvalidArgumentError with reason `budget-callback` once `run` returns, as does a `run` that is not a function.
   */
  run<T>(run: () => BudgetResult<T>): T;
}

const limit = (value: unknown, name: string): number => {
  if (value === undefined) {
    return Number.POSITIVE_INFINITY;
  }
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new InvalidArgumentError(`createBudget: ${name} must be a non-negative integer`, 'budget-options');
  }
  return value;
};

// An ordinary object, made by a literal or with a null prototype, rather than an array, a date, a map or a class instance, whose properties would not be the options.
const plain = (value: unknown): boolean => {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
};

// Throws for a result of `run` whose work would run after the entry.
const refuseDeferred = (result: unknown): void => {
  const kind = deferred(result);
  if (kind === 'thenable') {
    absorbRejection(result);
    throw new InvalidArgumentError('budget.run: run returned a promise, and calls after its first await would run outside the entry', 'budget-callback');
  }
  if (kind === 'iterator') {
    throw new InvalidArgumentError('budget.run: run returned an iterator, whose work would run outside the entry as it is consumed', 'budget-callback');
  }
};

const use = (budget: WorkBudget): BudgetUse => ({ limit: budget.limit, spent: budget.used, remaining: budget.remaining });

/**
 * Makes a budget of `options` over `documents`, whose `run` charges every call on them to one set of budgets, so that a job of several calls cannot process more than `options` allows in total, even when it runs in several entries separated by `await`s.
 * Each call inside an entry is charged as it would be on its own: `LoadedDocument` and `LoadedPage` methods, `save`, the functions that take a document, such as `walkPaints`, `extractText` or `placePage`, synchronous reads of a streamed save of one of the documents and the rows an `imageRows` generator on one of them reads, including such a call made from a callback of a call on another document. Each call still returns its own warnings, and exhaustion throws ResourceLimitError from the call that ran the budget out.
 * The list is read once, here: changing the array afterwards changes nothing.
 * Work is counted, not calls: a read served from a document's caches costs nothing. Work that a function taking no document does inside an entry and charges to the running operation, such as `createPdfFunction` joining segmented sample data, also counts against the budget. A call on a document not listed runs under its own budgets, as does `loadDocument` and anything that loads a document internally. A `toStream` stream of a streamed save, and any read of one outside an entry, has budgets of its own.
 * An entry made inside a running call or entry on any of its documents, of this budget or another, lies inside the nearest such call or entry on each of them: every charge counts against the budget and the outer one at once, so the entry never spends more than the outer has left, and an entry of this budget inside another entry of it charges the budget once.
 * Two promise chains that enter one budget share its allowance: whichever entry runs it out throws, and every later entry of either chain is refused.
 * Throws InvalidArgumentError with reason `budget-documents` for an empty list or a value `loadDocument` did not return, and `budget-options` for options that are not a plain object or a limit that is not a non-negative safe integer, `Infinity` aside for `maxSourceReadBytes`.
 */
export const createBudget = (documents: ReadonlyArray<LoadedDocument>, options: BudgetOptions = {}): Budget => {
  const given: unknown = documents;
  if (!Array.isArray(given) || given.length === 0) {
    throw new InvalidArgumentError('createBudget: documents must list at least one loaded document', 'budget-documents');
  }
  // A copy, so that a change to the caller's array cannot add or remove a document afterwards.
  const listed = [...documents];
  const settings: unknown = options;
  if (!plain(settings)) {
    throw new InvalidArgumentError('createBudget: options must be a plain object', 'budget-options');
  }
  let maxProcessedBytes = limit(options.maxProcessedBytes, 'maxProcessedBytes');
  let maxImageBytes = limit(options.maxImageBytes, 'maxImageBytes');
  let maxSourceReadBytes =
    options.maxSourceReadBytes === Number.POSITIVE_INFINITY ? Number.POSITIVE_INFINITY : limit(options.maxSourceReadBytes, 'maxSourceReadBytes');
  for (const document of listed) {
    const parts = internalsOf(document);
    if (parts === undefined) {
      throw new InvalidArgumentError('createBudget: every document must be one loadDocument returned', 'budget-documents');
    }
    maxProcessedBytes = Math.min(maxProcessedBytes, parts.maxProcessedBytes);
    maxImageBytes = Math.min(maxImageBytes, parts.maxImageBytes);
    maxSourceReadBytes = Math.min(maxSourceReadBytes, parts.maxSourceReadBytes);
  }
  const shouldStop: unknown = options.shouldStop;
  if (shouldStop !== undefined && !isStopCallback(shouldStop)) {
    throw new InvalidArgumentError('createBudget: shouldStop must be a function', 'budget-options');
  }
  // A document listed twice is asked once.
  const stops = [...new Set([...(shouldStop === undefined ? [] : [stopCheck(shouldStop)]), ...listed.flatMap(document => internalsOf(document)?.stops ?? [])])];
  const held = operationBudgets({ maxProcessedBytes, maxImageBytes, maxSourceReadBytes, stops });
  return {
    get processedBytes(): BudgetUse {
      return use(held.meter);
    },
    get imageBytes(): BudgetUse {
      return use(held.images);
    },
    get sourceReadBytes(): BudgetUse {
      return use(held.sourceReads);
    },
    run: <T>(run: () => BudgetResult<T>): T => {
      const callback: unknown = run;
      if (typeof callback !== 'function') {
        throw new InvalidArgumentError('budget.run: run must be a function', 'budget-callback');
      }
      // The result is checked inside the entry, so that work a getter on it does is charged like the rest.
      return withScope(listed, held, () => {
        const result = run();
        refuseDeferred(result);
        return result;
      });
    },
  };
};
