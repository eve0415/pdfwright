import { vi } from 'vitest';

/** What `run` returns, with the length of each Uint8Array it constructs from a length, in order, so that a test can see which arrays a read allocates. */
export const allocatedLengths = <T>(run: () => T): { result: T; lengths: Array<number> } => {
  const lengths: Array<number> = [];
  const NativeUint8Array = Uint8Array;
  vi.stubGlobal(
    'Uint8Array',
    new Proxy(NativeUint8Array, {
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
