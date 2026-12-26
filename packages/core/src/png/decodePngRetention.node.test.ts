import { expect, it } from 'vitest';

import { decodePng } from './decodePng.ts';
import { encodeTestPng, pngChunk } from './pngTestEncoder.ts';

const isCollector = (value: unknown): value is () => void => typeof value === 'function';
// Node's process.memoryUsage takes no arguments and returns an object.
const isMemoryUsage = (value: unknown): value is () => object => typeof value === 'function';

// The heap bytes held after a collection; the node project starts its workers with --expose-gc.
const heldHeap = (): number => {
  const gc: unknown = Object.getOwnPropertyDescriptor(globalThis, 'gc')?.value;
  // Node defines globalThis.process with a getter.
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'process');
  const node: unknown = descriptor?.get === undefined ? descriptor?.value : descriptor.get.call(globalThis);
  if (!isCollector(gc) || typeof node !== 'object' || node === null || !('memoryUsage' in node) || !isMemoryUsage(node.memoryUsage)) {
    throw new Error('the node project must expose gc and process.memoryUsage');
  }
  gc();
  const usage = node.memoryUsage();
  if (!('heapUsed' in usage) || typeof usage.heapUsed !== 'number') {
    throw new Error('process.memoryUsage gives no heapUsed');
  }
  return usage.heapUsed;
};

const COUNT = 100_000;

it('holds nothing for each IDAT chunk it has read', () => {
  // A grey pixel whose zlib datastream is split over two IDAT chunks, with 100,000 empty ones between them (PNG Third Edition, 11.2.3), 12 bytes each.
  const empty = pngChunk('IDAT');
  const split = encodeTestPng({ width: 1, height: 1, colorType: 0, bitDepth: 8, samples: [200], idatChunks: 2 });
  // The second IDAT chunk begins after the signature, IHDR and the first one, whose length is at offset 33.
  const second = 33 + 12 + new DataView(split.buffer).getUint32(33);
  const png = new Uint8Array(split.length + COUNT * empty.length);
  png.set(split.subarray(0, second));
  for (let index = 0; index < COUNT; index++) {
    png.set(empty, second + index * empty.length);
  }
  png.set(split.subarray(second), second + COUNT * empty.length);

  // The decoder takes views of the file as it reads each chunk, so the heap is measured when it takes the first view of the last chunk, IEND.
  const before = heldHeap();
  let held: number | undefined;
  Object.defineProperty(png, 'subarray', {
    value: (begin: number, end?: number): Uint8Array => {
      if (begin >= png.length - 12) {
        held ??= heldHeap() - before;
      }
      return Uint8Array.prototype.subarray.call(png, begin, end);
    },
  });
  expect([...decodePng(png).samples]).toStrictEqual([200]);
  expect(held).toBeTypeOf('number');
  // A view of each chunk takes 100 bytes or more.
  expect(held).toBeLessThan(COUNT * 10);
});
