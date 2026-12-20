import { describe, expect, it } from 'vitest';

import { createNativeWriter } from './nativeWriter.ts';

const isCollector = (value: unknown): value is () => void => typeof value === 'function';

// Node's process.memoryUsage takes no arguments and returns an object.
const isMemoryUsage = (value: unknown): value is () => object => typeof value === 'function';

// The heap and ArrayBuffer bytes still held after two collections; the node project starts its workers with --expose-gc, and a typed array of a few bytes lives on the heap rather than in an ArrayBuffer of its own.
const heldBytes = (): number => {
  const gc: unknown = Object.getOwnPropertyDescriptor(globalThis, 'gc')?.value;
  // Node defines globalThis.process with a getter.
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'process');
  const node: unknown = descriptor?.get === undefined ? descriptor?.value : descriptor.get.call(globalThis);
  if (!isCollector(gc) || typeof node !== 'object' || node === null || !('memoryUsage' in node) || !isMemoryUsage(node.memoryUsage)) {
    throw new Error('the node project must expose gc and process.memoryUsage');
  }
  gc();
  gc();
  const usage = node.memoryUsage();
  if (!('heapUsed' in usage) || !('arrayBuffers' in usage)) {
    throw new Error('process.memoryUsage gives no heapUsed or arrayBuffers');
  }
  const { heapUsed, arrayBuffers } = usage;
  if (typeof heapUsed !== 'number' || typeof arrayBuffers !== 'number') {
    throw new Error('process.memoryUsage gives no heapUsed or arrayBuffers');
  }
  return heapUsed + arrayBuffers;
};

const LINES = 216_000;

// A coordinate with ten fractional digits, as the native path lines write them.
const coordinate = (index: number, scale: number): string => (index * scale).toFixed(10);

describe('native writer memory', () => {
  it('holds at most four times the text of 216,000 path lines it has written', () => {
    const before = heldBytes();
    const writer = createNativeWriter();
    // Each line is built inside the loop, so no line outlives its call and only the writer holds the text.
    for (let index = 0; index < LINES; index++) {
      writer.line(`${coordinate(index, 0.0123456789)} ${coordinate(index, 0.987654321)} ${index % 2 === 0 ? 'L' : 'l'}`);
      if (index % 1000 === 0) {
        writer.line(coordinate(index, 0.0001), '0.25', '0.5', '0.75', 'k');
      }
    }
    const held = heldBytes() - before;
    const text = writer.offset;
    expect(text).toBeGreaterThan(7_000_000);
    expect(held).toBeLessThanOrEqual(4 * text);
  });
});
