import { expect, it } from 'vitest';

import { loadDocument } from '../../document/loadDocument.ts';
import { textPdfBytes } from '../../testing/textPdf.ts';
import { renderPage } from '../renderPage.ts';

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

const PARENTS = 1100;
const SENTINEL = 9000;
const MEBIBYTE = 1024 * 1024;

// What is held, sampled as the last widget's Parent is read, after PARENTS NoView widgets without appearances, each under a parent field of its own whose FT is a name of `typeBytes` bytes, have been counted; the document keeps no parsed object, so that only what the renderer keeps holds the names.
const heldAfterParents = (typeBytes: number): number => {
  const type = 'T'.repeat(typeBytes);
  const parents = Array.from({ length: PARENTS }, (_, index) => ({ number: 1000 + index, body: `<</FT/${type}>>` }));
  // Widget 3000 + i under parent field 1000 + i, and the last under the sentinel.
  const widgets = [...parents.map(parent => parent.number), SENTINEL].map((parent, index) => ({
    number: 3000 + index,
    body: `<</Type/Annot/Subtype/Widget/F 36/Rect[0 0 10 10]/Parent ${String(parent)} 0 R>>`,
  }));
  let sampled: number | undefined;
  const document = loadDocument(
    textPdfBytes({
      pages: [{ content: '', entries: `/MediaBox[0 0 16 16]/Annots[${widgets.map(widget => `${String(widget.number)} 0 R`).join(' ')}]` }],
      objects: [...parents, ...widgets, { number: SENTINEL, body: '<</FT/Tx>>' }],
    }),
    {
      parsedObjectCacheBytes: 0,
      beforeRead: read => {
        if (read.kind === 'object' && read.objectNumber === SENTINEL && sampled === undefined) {
          sampled = heldBytes();
        }
      },
    },
  );
  const before = heldBytes();
  renderPage(document, 0, { annotations: 'printable', size: { kind: 'fit', width: 16, height: 16 } });
  if (sampled === undefined) {
    throw new Error('the page did not read the last parent field');
  }
  return sampled - before;
};

it('holds the field types of parent fields read for widgets at the same bytes however long their names are', () => {
  // Warm the renderer first.
  heldAfterParents(2);
  const short = heldAfterParents(2);
  const long = heldAfterParents(2000);
  expect(long - short).toBeLessThan(MEBIBYTE);
});
