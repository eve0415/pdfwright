import { describe, expect, it, vi } from 'vitest';

import { loadDocument } from '../document/loadDocument.ts';
import { CMap } from '../font/cmap/cmap.ts';
import { extractText } from '../inspect/text/extractText.ts';
import { streamBody } from '../testing/pdfBuilder.ts';
import { textPdfBytes } from '../testing/textPdf.ts';

import { renderPage } from './renderPage.ts';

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

// The bytes held while renderPage draws image 9999, after a Type 0 font with no program has shown `codes` distinct codes, invisibly, through a ToUnicode bfrange whose destination is `units` code units long, against the bytes held before the call.
const heldWhileDrawing = (units: number, codes: number): number => {
  const cmap = `1 begincodespacerange <0000> <ffff> endcodespacerange 1 beginbfrange <0000> <ffff> (${'A'.repeat(units * 2)}) endbfrange`;
  const shown = Array.from({ length: codes }, (_, code) => code.toString(16).padStart(4, '0')).join('');
  let sampled: number | undefined;
  const document = loadDocument(
    textPdfBytes({
      pages: [{ content: `BT /F 1 Tf 3 Tr <${shown}> Tj ET /S Do`, resources: `/Font<</F 100 0 R>>/XObject<</S ${String(SENTINEL)} 0 R>>` }],
      objects: [
        { number: 100, body: '<</Type/Font/Subtype/Type0/BaseFont/Test/Encoding/Identity-H/DescendantFonts[101 0 R]/ToUnicode 102 0 R>>' },
        { number: 101, body: '<</Type/Font/Subtype/CIDFontType2/BaseFont/Test/CIDSystemInfo<</Registry(Adobe)/Ordering(Identity)/Supplement 0>>/DW 0>>' },
        { number: 102, body: streamBody('', cmap) },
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
  renderPage(document, 0, { size: { kind: 'fit', width: 16, height: 16 } });
  if (sampled === undefined) {
    throw new Error('the page did not draw its image');
  }
  return sampled - before;
};

const MEBIBYTE = 1024 * 1024;

describe('what rendering holds of ToUnicode text', () => {
  it('holds no more for 16 distinct codes than for 4 when each code maps to 131,072 code units', () => {
    // A first call compiles code and fills caches that later calls find, so it is left out of the comparison.
    heldWhileDrawing(131_072, 4);
    // Each code's text would hold at least 256 KiB, so the 12 codes more would hold at least 3 MiB.
    const growth = heldWhileDrawing(131_072, 16) - heldWhileDrawing(131_072, 4);
    expect(growth).toBeLessThan(MEBIBYTE);
  });

  it('looks up no code in the ToUnicode CMap while rendering, where text extraction looks up each distinct code once', () => {
    // A two-unit destination is far under the 512-unit cut, so only building text when it is read keeps rendering from looking codes up.
    const shown = Array.from({ length: 16 }, (_, code) => code.toString(16).padStart(4, '0')).join('');
    const document = loadDocument(
      textPdfBytes({
        pages: [{ content: `BT /F 1 Tf 3 Tr <${shown}${shown}> Tj ET`, resources: '/Font<</F 100 0 R>>' }],
        objects: [
          { number: 100, body: '<</Type/Font/Subtype/Type0/BaseFont/Test/Encoding/Identity-H/DescendantFonts[101 0 R]/ToUnicode 102 0 R>>' },
          { number: 101, body: '<</Type/Font/Subtype/CIDFontType2/BaseFont/Test/CIDSystemInfo<</Registry(Adobe)/Ordering(Identity)/Supplement 0>>/DW 0>>' },
          { number: 102, body: streamBody('', '1 begincodespacerange <0000> <ffff> endcodespacerange 1 beginbfrange <0000> <ffff> <4e004e00> endbfrange') },
        ],
      }),
    );
    const lookups = vi.spyOn(CMap.prototype, 'unicodeText');
    renderPage(document, 0, { size: { kind: 'fit', width: 16, height: 16 } });
    const rendering = lookups.mock.calls.length;
    extractText(document, 0);
    expect([rendering, lookups.mock.calls.map(([code]) => code.value)]).toStrictEqual([0, Array.from({ length: 16 }, (_, code) => code)]);
  });
});
