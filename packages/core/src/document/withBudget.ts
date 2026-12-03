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

// An ordinary object, made by a literal or with a null prototype, rather than an array, a date, a map or a class instance, whose properties would not be the options.
const plain = (value: unknown): boolean => {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
};

// A value whose work runs when it is consumed rather than when `run` returns: a promise or other thenable, an iterator such as a generator, or an async iterable such as an async generator or a stream.
const deferred = (value: unknown): 'thenable' | 'iterator' | undefined => {
  if ((typeof value !== 'object' || value === null) && typeof value !== 'function') {
    return undefined;
  }
  if ('then' in value && typeof value.then === 'function') {
    return 'thenable';
  }
  return ('next' in value && typeof value.next === 'function') || Symbol.asyncIterator in value ? 'iterator' : undefined;
};

/** A result `withBudget` accepts from its callback: anything but a value whose work runs when it is consumed, which would run outside the scope. */
export type BudgetResult<T = unknown> = T extends PromiseLike<unknown> | Iterator<unknown> | AsyncIterator<unknown> | AsyncIterable<unknown> ? never : T;

/**
 * Runs `run` with every call on `documents` made while it runs charged to one set of budgets, so that a job of several calls cannot process more than `options` allows in total.
 * Each call is charged as it would be on its own: `LoadedDocument` and `LoadedPage` methods, `save`, the functions that take a document, such as `walkPaints`, `extractText` or `placePage`, and synchronous reads of a streamed save of one of the documents, including such a call made from a callback of a call on another document. Each call still returns its own warnings, and exhaustion throws ResourceLimitError from the call that ran the budget out.
 * The list is read once, when the call starts: changing the array inside `run` changes nothing.
 * Work is counted, not calls: a read served from a document's caches costs nothing. Work that a function taking no document does inside `run` and charges to the running operation, such as `createPdfFunction` joining segmented sample data, also counts against the scope. A call on a document not listed runs under its own budgets, as does `loadDocument` and anything that loads a document internally. A `toStream` stream of a streamed save, and any read of one after `run` returns, has budgets of its own.
 * A scope opened inside a running call or scope on any of its documents lies inside it: every charge also counts against the outer one, so the scope never spends more than the outer has left.
 * `run` must do its work before it returns. A result whose work runs when it is consumed, a promise or other thenable, an iterator such as a generator, or an async iterable such as an async generator or a stream, throws InvalidArgumentError with reason `budget-callback` once `run` returns. Work that any other returned value does after `run` returns, such as a returned function called later, is outside the scope.
 * Throws InvalidArgumentError with reason `budget-documents` for an empty list or a value `loadDocument` did not return, `budget-options` for options that are not a plain object or a limit that is not a non-negative safe integer, and `budget-callback` for a `run` that is not a function.
 */
export const withBudget = <T>(documents: ReadonlyArray<LoadedDocument>, options: BudgetOptions, run: () => BudgetResult<T>): T => {
  const given: unknown = documents;
  if (!Array.isArray(given) || given.length === 0) {
    throw new InvalidArgumentError('withBudget: documents must list at least one loaded document', 'budget-documents');
  }
  // A copy, so that a change to the caller's array cannot add or remove a document while the scope runs.
  const listed = [...documents];
  const settings: unknown = options;
  if (!plain(settings)) {
    throw new InvalidArgumentError('withBudget: options must be a plain object', 'budget-options');
  }
  const callback: unknown = run;
  if (typeof callback !== 'function') {
    throw new InvalidArgumentError('withBudget: run must be a function', 'budget-callback');
  }
  let maxProcessedBytes = limit(options.maxProcessedBytes, 'maxProcessedBytes');
  let maxImageBytes = limit(options.maxImageBytes, 'maxImageBytes');
  for (const document of listed) {
    const parts = internalsOf(document);
    if (parts === undefined) {
      throw new InvalidArgumentError('withBudget: every document must be one loadDocument returned', 'budget-documents');
    }
    maxProcessedBytes = Math.min(maxProcessedBytes, parts.maxProcessedBytes);
    maxImageBytes = Math.min(maxImageBytes, parts.maxImageBytes);
  }
  const result = withScope(listed, { maxProcessedBytes, maxImageBytes }, run);
  const kind = deferred(result);
  if (kind === 'thenable') {
    // A dropped native promise may still reject; handling that here keeps it from surfacing as an unhandled rejection. Any other thenable rejects only once its own then is called, which would run caller code after the scope, so it is left alone.
    const value: unknown = result;
    if (typeof value === 'object' && value !== null && Object.getPrototypeOf(value) === Promise.prototype) {
      try {
        void Promise.prototype.then.call(value, undefined, () => undefined);
      } catch {
        // A value that only claims the prototype, such as Object.create(Promise.prototype) or a proxy, is no promise and has no rejection to absorb.
      }
    }
    throw new InvalidArgumentError('withBudget: run returned a promise, and calls after its first await would run outside the scope', 'budget-callback');
  }
  if (kind === 'iterator') {
    throw new InvalidArgumentError('withBudget: run returned an iterator, whose work would run outside the scope as it is consumed', 'budget-callback');
  }
  return result;
};
