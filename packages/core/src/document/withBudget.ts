import type { LoadedDocument } from './loadDocument.ts';

import { InvalidArgumentError } from '../error/invalidArgumentError.ts';

import { internalsOf } from './documentInternals.ts';
import { withScope } from './operation.ts';

/** The limits of a budget scope. Each defaults to, and is capped at, the smallest of the scope's documents' own limit of that name. */
export interface BudgetOptions {
  /** Most bytes every call inside the scope may process in total, counted as `LoadOptions.maxProcessedBytes` counts them for one call. Past it, ResourceLimitError with reason `max-processed-bytes`. */
  readonly maxProcessedBytes?: number;
  /** Most decoded image bytes colour conversion may read in total across the calls inside the scope, counted as `LoadOptions.maxImageBytes` counts them for one call. Past it, ResourceLimitError with reason `max-image-bytes`. */
  readonly maxImageBytes?: number;
}

const limit = (value: unknown, name: string): number => {
  if (value === undefined) {
    return Number.POSITIVE_INFINITY;
  }
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new InvalidArgumentError(`withBudget: ${name} must be a non-negative integer`, 'budget-options');
  }
  return value;
};

const thenable = (value: unknown): value is PromiseLike<unknown> =>
  ((typeof value === 'object' && value !== null) || typeof value === 'function') && 'then' in value && typeof value.then === 'function';

/**
 * Runs `run` with every call on `documents` made while it runs charged to one set of budgets, so that a job of several calls cannot process more than `options` allows in total.
 * Each call is charged as it would be on its own: `LoadedDocument` and `LoadedPage` methods, `save`, the functions that take a document, such as `walkPaints`, `extractText` or `placePage`, and synchronous reads of a streamed save of one of the documents, including such a call made from a callback of a call on another document. Each call still returns its own warnings, and exhaustion throws ResourceLimitError from the call that ran the budget out.
 * Work is counted, not calls: a read served from a document's caches costs nothing. A call on a document not listed runs under its own budgets, and a placement into a created document charges only its source side. A `toStream` stream of a streamed save, and any read of one after `run` returns, has budgets of its own.
 * A scope opened inside a running call or scope on any of its documents lies inside it: every charge also counts against the outer one, so the scope never spends more than the outer has left.
 * `run` must be synchronous. A result with a `then` method throws InvalidArgumentError with reason `budget-callback` once `run` returns, since calls after its first `await` would run outside the scope.
 * Throws InvalidArgumentError with reason `budget-documents` for an empty list or a value `loadDocument` did not return, and `budget-options` for options that are not an object or a limit that is not a non-negative safe integer.
 */
export const withBudget = <T>(documents: ReadonlyArray<LoadedDocument>, options: BudgetOptions, run: () => T extends PromiseLike<unknown> ? never : T): T => {
  const list: unknown = documents;
  if (!Array.isArray(list) || list.length === 0) {
    throw new InvalidArgumentError('withBudget: documents must list at least one loaded document', 'budget-documents');
  }
  const settings: unknown = options;
  if (typeof settings !== 'object' || settings === null) {
    throw new InvalidArgumentError('withBudget: options must be an object', 'budget-options');
  }
  let maxProcessedBytes = limit(options.maxProcessedBytes, 'maxProcessedBytes');
  let maxImageBytes = limit(options.maxImageBytes, 'maxImageBytes');
  for (const document of documents) {
    const parts = internalsOf(document);
    if (parts === undefined) {
      throw new InvalidArgumentError('withBudget: every document must be one loadDocument returned', 'budget-documents');
    }
    maxProcessedBytes = Math.min(maxProcessedBytes, parts.maxProcessedBytes);
    maxImageBytes = Math.min(maxImageBytes, parts.maxImageBytes);
  }
  const result = withScope(documents, { maxProcessedBytes, maxImageBytes }, run);
  if (thenable(result)) {
    // The dropped promise may still reject; handling that here keeps it from surfacing as an unhandled rejection.
    void Promise.resolve(result).catch(() => undefined);
    throw new InvalidArgumentError('withBudget: run returned a promise, and calls after its first await would run outside the scope', 'budget-callback');
  }
  return result;
};
