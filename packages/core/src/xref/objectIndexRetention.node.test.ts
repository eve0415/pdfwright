import { expect, it } from 'vitest';

import { heldBytes } from '../testing/heldHeap.ts';

import { COMPRESSED, FREE, ObjectIndex, XrefEntries } from './objectIndex.ts';

const ENTRIES = 500_000;

// A bounded load reserves 17 bytes for each entry a section's columns have room for and 16 for each slot of the index (ObjectIndex.heldBytes), so third fields of 2^32, a free generation and an object-stream index alike, must be held within those columns.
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
