// ECMA-262, 23.2.3.21: the length getter of %TypedArray%.prototype, which every Uint8Array inherits.
const typedArray = Reflect.getPrototypeOf(Uint8Array.prototype);
const lengthOf = typedArray === null ? undefined : Reflect.getOwnPropertyDescriptor(typedArray, 'length')?.get;

/** How many times `run` reads the length of a view of each segment's buffer, which a byte source does each time it looks at a segment: a count of the segments a read walks that does not depend on time. Each segment needs a buffer of its own. */
export const segmentReads = (segments: ReadonlyArray<Uint8Array>, run: () => void): Array<number> => {
  const reads = new Map(segments.map(segment => [segment.buffer, 0]));
  Object.defineProperty(Uint8Array.prototype, 'length', {
    configurable: true,
    get(this: Uint8Array): number {
      const count = reads.get(this.buffer);
      if (count !== undefined) {
        reads.set(this.buffer, count + 1);
      }
      const length: unknown = lengthOf?.call(this);
      return typeof length === 'number' ? length : 0;
    },
  });
  try {
    run();
  } finally {
    Reflect.deleteProperty(Uint8Array.prototype, 'length');
  }
  return segments.map(segment => reads.get(segment.buffer) ?? 0);
};
