import { describe, expect, it } from 'vitest';

import { loadDocument } from '../../document/loadDocument.ts';
import { buildPdf } from '../../testing/pdfBuilder.ts';

import { listOptionalContent } from './listOptionalContent.ts';

const isCollector = (value: unknown): value is () => void => typeof value === 'function';

// Node's process.memoryUsage takes no arguments and returns an object.
const isMemoryUsage = (value: unknown): value is () => object => typeof value === 'function';

// The bytes of the heap and of ArrayBuffers in use after two collections, which only the node project can count; the node project starts its workers with --expose-gc.
const heldBytes = (): number => {
  const gc: unknown = Object.getOwnPropertyDescriptor(globalThis, 'gc')?.value;
  if (!isCollector(gc)) {
    throw new Error('the node project must expose gc');
  }
  gc();
  gc();
  // Node defines globalThis.process with a getter.
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'process');
  const node: unknown = descriptor?.get === undefined ? descriptor?.value : descriptor.get.call(globalThis);
  if (typeof node !== 'object' || node === null || !('memoryUsage' in node) || !isMemoryUsage(node.memoryUsage)) {
    throw new Error('process.memoryUsage is not available');
  }
  const usage = node.memoryUsage();
  if (!('heapUsed' in usage) || typeof usage.heapUsed !== 'number' || !('arrayBuffers' in usage) || typeof usage.arrayBuffers !== 'number') {
    throw new Error('process.memoryUsage gives no heapUsed or arrayBuffers');
  }
  return usage.heapUsed + usage.arrayBuffers;
};

const STRING_BYTES = 100_000;
const READS = 100;
const STRING = `(${'L'.repeat(STRING_BYTES)})`;

// A file whose OCProperties lists `groups`, each a group whose Name is string 5, under a default configuration whose Order holds `order`, in a document that holds no parsed object, so that each read of string 5 parses it again into new bytes.
const sharedString = (groups: string, order: string) =>
  loadDocument(
    buildPdf([
      {
        xref: 'classic',
        objects: [
          { number: 1, body: `<</Type/Catalog/Pages 2 0 R/OCProperties<</OCGs[${groups}]/D<</Order[${order}]>>>>>>` },
          { number: 2, body: '<</Type/Pages/Kids[]/Count 0>>' },
          { number: 5, body: STRING },
          ...Array.from({ length: READS }, (_, index) => ({ number: 100 + index, body: '<</Type/OCG/Name 5 0 R>>' })),
        ],
        trailer: '/Root 1 0 R',
      },
    ]).bytes,
    { parsedObjectCacheBytes: 0 },
  );

const references = Array.from({ length: READS }, (_, index) => `${String(100 + index)} 0 R`).join(' ');

describe('what listOptionalContent keeps of a string read many times', () => {
  // About 10 MB of decoded labels if each of the 100 arrays kept its own, against 100 KB for one shared.
  it('keeps one label for an Order whose arrays are all labelled by one string', () => {
    const document = sharedString('', '[5 0 R]'.repeat(READS));
    const before = heldBytes();
    const { order } = listOptionalContent(document, { pages: [] });
    const held = heldBytes() - before;
    expect(order?.length).toBe(READS);
    expect(held).toBeLessThan((READS * STRING_BYTES) / 4);
  });

  // Each group keeps its own copy of the bytes, 10 MB in all, and about 10 MB more of decoded names if each group kept its own, against 100 KB for one shared.
  it('keeps one name for groups that are all named by one string', () => {
    const document = sharedString(references, '');
    const before = heldBytes();
    const { groups } = listOptionalContent(document, { pages: [] });
    const held = heldBytes() - before;
    expect(groups.length).toBe(READS);
    expect(held).toBeLessThan((READS * STRING_BYTES * 3) / 2);
  });
});
