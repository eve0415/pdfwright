import { describe, expect, it } from 'vitest';

import { loadDocument } from '../document/loadDocument.ts';
import { renderPage } from '../render/renderPage.ts';
import { streamBody } from '../testing/pdfBuilder.ts';
import { textPdfBytes } from '../testing/textPdf.ts';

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

const SENTINEL = 9999;
const form = '/Type/XObject/Subtype/Form/BBox[0 0 1 1]';
const dash = `[${'2.5 '.repeat(16_383)}] 0 d `;

// The bytes held while renderPage draws image 9999 from an annotation appearance after the page content `content`, against the bytes held before the call.
const heldDuringAppearance = (content: string): number => {
  let sampled: number | undefined;
  const document = loadDocument(
    textPdfBytes({
      pages: [{ content, mediaBox: '0 0 1 1', entries: '/Annots[101 0 R]' }],
      objects: [
        { number: 100, body: streamBody(`${form}/Resources<</XObject<</S ${String(SENTINEL)} 0 R>>>>`, '/S Do') },
        { number: 101, body: '<</Type/Annot/Subtype/Square/F 4/Rect[0 0 1 1]/AP<</N 100 0 R>>>>' },
        { number: SENTINEL, body: streamBody('/Type/XObject/Subtype/Image/Width 1/Height 1/BitsPerComponent 8/ColorSpace/DeviceGray', '\u0080') },
      ],
    }),
    {
      beforeRead: read => {
        if (read.kind === 'object' && read.objectNumber === SENTINEL && sampled === undefined) {
          sampled = heldBytes();
        }
      },
    },
  );
  const before = heldBytes();
  renderPage(document, 0, { size: { kind: 'resolution', pixelsPerInch: 72 } });
  if (sampled === undefined) {
    throw new Error('the appearance did not draw its image');
  }
  return sampled - before;
};

// What the page `kept` holds beyond the page `replaced`, from five samples of each taken in turn after one call of each, which compiles code and fills caches that later calls find. The least sample of each is taken, since collection and compilation only ever add to what a sample reads.
const growthOver = (kept: string, replaced: string): number => {
  heldDuringAppearance(kept);
  heldDuringAppearance(replaced);
  const samples = Array.from({ length: 5 }, () => [heldDuringAppearance(kept), heldDuringAppearance(replaced)] as const);
  return Math.min(...samples.map(([held]) => held)) - Math.min(...samples.map(([, held]) => held));
};

const KIBIBYTE = 1024;

// Four dash arrays of 16,383 lengths kept in the current and saved states, or each replaced by a solid line before the next save.
const saves = (kept: boolean): string => (dash + (kept ? '' : '[] 0 d ') + 'q ').repeat(4);
// A dash, a fill and a stroke array of 16,383 values each in the current state, with nothing saved, or each replaced.
const values = '2.5 '.repeat(16_383);
const current = (kept: boolean): string => `${dash}${values}sc ${values}SC ${kept ? '' : '[] 0 d 0 g 0 G '}`;

describe('what rendering holds of a page graphics state while annotations draw', () => {
  it('holds none of the dash arrays the page content ended with', () => {
    // The four arrays hold 65,532 lengths of 8 bytes, about 512 KiB, so half of that separates holding them from not.
    const growth = growthOver(saves(true), saves(false));
    expect(growth < 256 * KIBIBYTE).toBe(true);
  });

  it('holds none of the arrays the page content left in its current state', () => {
    // The three arrays hold 49,149 values of 8 bytes, about 384 KiB.
    const growth = growthOver(current(true), current(false));
    expect(growth < 128 * KIBIBYTE).toBe(true);
  });
});
