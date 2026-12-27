const isCollector = (value: unknown): value is () => void => typeof value === 'function';

// Node's process.memoryUsage takes no arguments and returns an object.
const isMemoryUsage = (value: unknown): value is () => object => typeof value === 'function';

const usageOf = (figure: 'heapUsed' | 'arrayBuffers'): number => {
  // Node defines globalThis.process with a getter.
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'process');
  const node: unknown = descriptor?.get === undefined ? descriptor?.value : descriptor.get.call(globalThis);
  if (typeof node !== 'object' || node === null || !('memoryUsage' in node) || !isMemoryUsage(node.memoryUsage)) {
    throw new Error('the node project must have process.memoryUsage');
  }
  const bytes: unknown = Object.getOwnPropertyDescriptor(node.memoryUsage(), figure)?.value;
  if (typeof bytes !== 'number') {
    throw new Error(`process.memoryUsage gives no ${figure}`);
  }
  return bytes;
};

/** The engine's garbage collection, for a test of the node project, which starts its workers with --expose-gc. */
export const collector = (): (() => void) => {
  const gc: unknown = Object.getOwnPropertyDescriptor(globalThis, 'gc')?.value;
  if (!isCollector(gc)) {
    throw new Error('the node project must expose gc');
  }
  return gc;
};

/** Collects garbage several times, each in a later task: a WeakRef keeps its target until the job that made or read it has ended. */
export const collect = async (): Promise<void> => {
  const gc = collector();
  for (let pass = 0; pass < 5; pass += 1) {
    await new Promise(resolve => {
      setTimeout(resolve, 0);
    });
    gc();
  }
};

/** The bytes ArrayBuffers hold now, whether or not they are still reachable. */
export const arrayBufferBytes = (): number => usageOf('arrayBuffers');

const collectTwice = (): void => {
  const gc = collector();
  gc();
  gc();
};

/** The heap bytes still held after two collections. */
export const heldHeap = (): number => {
  collectTwice();
  return usageOf('heapUsed');
};

/** The bytes of ArrayBuffers still held after two collections. */
export const heldArrayBuffers = (): number => {
  collectTwice();
  return usageOf('arrayBuffers');
};

/** The heap and ArrayBuffer bytes still held after two collections; V8 keeps the bytes of a small typed array on the heap rather than in an ArrayBuffer. */
export const heldBytes = (): number => {
  collectTwice();
  return usageOf('heapUsed') + usageOf('arrayBuffers');
};
