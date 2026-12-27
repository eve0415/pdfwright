import { vi } from 'vitest';

/** What `run` returns while an array of type `name` and `length` elements cannot be constructed, the engine refusing it with the RangeError of ECMA-262 16th edition (ES2025), 6.2.9.1. */
export const refusingArray = <T>(run: () => T, name: 'Uint8Array' | 'Uint16Array' | 'Uint32Array', length: number): T => {
  vi.stubGlobal(
    name,
    new Proxy(globalThis[name], {
      construct(target, args: ReadonlyArray<unknown>, newTarget) {
        if (args[0] === length) {
          throw new RangeError('Array buffer allocation failed');
        }
        const result: unknown = Reflect.construct(target, args, newTarget);
        if (typeof result !== 'object' || result === null) {
          throw new TypeError('expected a typed array');
        }
        return result;
      },
    }),
  );
  try {
    return run();
  } finally {
    vi.unstubAllGlobals();
  }
};

/** What `run` returns, with the length of each array of type `name` it constructs from a length, in order, so that a test can see which arrays a read allocates. */
export const allocatedLengths = <T>(run: () => T, name: 'Uint8Array' | 'Uint16Array' | 'Uint32Array' = 'Uint8Array'): { result: T; lengths: Array<number> } => {
  const lengths: Array<number> = [];
  vi.stubGlobal(
    name,
    new Proxy(globalThis[name], {
      construct(target, args: ReadonlyArray<unknown>, newTarget) {
        const [length] = args;
        if (typeof length === 'number') {
          lengths.push(length);
        }
        const result: unknown = Reflect.construct(target, args, newTarget);
        if (typeof result !== 'object' || result === null) {
          throw new TypeError('expected a typed array');
        }
        return result;
      },
    }),
  );
  try {
    return { result: run(), lengths };
  } finally {
    vi.unstubAllGlobals();
  }
};
