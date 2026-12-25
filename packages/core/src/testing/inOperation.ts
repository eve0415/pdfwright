import { withOperation } from '../operation/operation.ts';

/** Runs `run` inside an operation whose processed-bytes budget no test reaches, for a test that calls an internal function a public entry point would call inside its own operation. */
export const inOperation = <T>(run: () => T): T =>
  withOperation([], { maxProcessedBytes: Number.MAX_SAFE_INTEGER, maxImageBytes: Number.MAX_SAFE_INTEGER }, run);

/** `fn` with every call made inside an operation, so the test can call an internal function as it would be called from a public entry point. */
export const inOperationOf =
  <Args extends ReadonlyArray<unknown>, Result>(fn: (...args: Args) => Result): ((...args: Args) => Result) =>
  (...args: Args): Result =>
    inOperation(() => fn(...args));
