import { expect, it } from 'vitest';

import { COMPRESSED, FREE, ObjectIndex, XrefEntries } from './objectIndex.ts';

const isCollector = (value: unknown): value is () => void => typeof value === 'function';

// Node's process.memoryUsage takes no arguments and returns an object.
const isMemoryUsage = (value: unknown): value is () => object => typeof value === 'function';

// The heap and ArrayBuffer bytes still held after two collections; the node project starts its workers with --expose-gc.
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

const ENTRIES = 500_000;

// A bounded load reserves 17 bytes for each entry a section's columns have room for and 16 for each slot of the index (document/loadHeld.ts, XREF_ENTRY_BYTES), so third fields of 2^32, a free generation and an object-stream index alike, must be held within those columns.
it('holds entries with third fields of 2^32 within the 17 bytes an entry and 16 bytes a slot a bounded load reserves', () => {
  const before = heldBytes();
  const table = new XrefEntries(ENTRIES);
  for (let objectNumber = 0; objectNumber < ENTRIES; objectNumber++) {
    table.add(objectNumber, objectNumber % 2 === 0 ? FREE : COMPRESSED, 7, 4_294_967_296);
  }
  const index = ObjectIndex.fromTables([table]);
  const held = heldBytes() - before;
  expect([table.count, index.size, index.get(ENTRIES - 1)]).toStrictEqual([ENTRIES, ENTRIES, { type: COMPRESSED, location: 7, generation: 4_294_967_295 }]);
  // 64 KiB covers the two objects and their headers.
  expect(held).toBeLessThanOrEqual((17 + 16) * ENTRIES + 65_536);
});
