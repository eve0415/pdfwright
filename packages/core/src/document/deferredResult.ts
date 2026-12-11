/** Any value a caller's callback can return, which the library checks rather than trusts its declared type: a callback declared to return nothing can be an async function. */
export type CallbackResult = object | string | number | bigint | boolean | symbol | null | undefined;

/** Whether a callback's result is a value whose work runs when it is consumed rather than when the callback returns: a promise or other thenable, an iterator such as a generator, or an async iterable such as an async generator or a stream. */
export const deferred = (value: unknown): 'thenable' | 'iterator' | undefined => {
  if ((typeof value !== 'object' || value === null) && typeof value !== 'function') {
    return undefined;
  }
  if ('then' in value && typeof value.then === 'function') {
    return 'thenable';
  }
  return ('next' in value && typeof value.next === 'function') || (Symbol.asyncIterator in value && typeof value[Symbol.asyncIterator] === 'function')
    ? 'iterator'
    : undefined;
};

/** Handles the rejection of a native promise a caller's callback returned and the library drops, so that it does not surface as an unhandled rejection. Any other thenable rejects only once its own then is called, which would run caller code, so it is left alone. It never throws, so that the refusal of the result is what its caller throws. */
export const absorbRejection = (value: unknown): void => {
  try {
    if (typeof value === 'object' && value !== null && Object.getPrototypeOf(value) === Promise.prototype) {
      void Promise.prototype.then.call(value, undefined, () => undefined);
    }
  } catch {
    // A value that only claims the prototype, such as Object.create(Promise.prototype), or a proxy that is revoked or whose getPrototypeOf throws, is no promise and has no rejection to absorb.
  }
};
