import { describe, expect, it } from 'vitest';

import { ResourceLimitError } from '../error/resourceLimitError.ts';
import { inOperationOf } from '../testing/inOperation.ts';
import { streamBody } from '../testing/pdfBuilder.ts';
import { textPdf } from '../testing/textPdf.ts';

import { interpretPage as interpretPageRaw } from './interpreter.ts';

const interpretPage = inOperationOf(interpretPageRaw);

const isCollector = (value: unknown): value is () => void => typeof value === 'function';

// Node's process.memoryUsage takes no arguments and returns an object.
const isMemoryUsage = (value: unknown): value is () => object => typeof value === 'function';

// The bytes the heap and ArrayBuffers hold after two collections; the node project starts its workers with --expose-gc.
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

const MEBIBYTE = 1024 * 1024;
const LENGTH = 600_000;

// The page shows a in Type 3 font 100, whose procedure shows a string of 600,000 codes in Type 3 font 110: code 97 first, whose procedure fills a square, then code 98, which font 110 has no procedure for.
const document = textPdf({
  pages: [{ content: 'BT /T0 1 Tf (a) Tj ET', resources: '/Font<</T0 100 0 R>>' }],
  objects: [
    {
      number: 100,
      body: '<</Type/Font/Subtype/Type3/FontBBox[0 0 1 1]/FontMatrix[0.001 0 0 0.001 0 0]/CharProcs<</a 101 0 R>>/Encoding<</Differences[97/a]>>/FirstChar 97/LastChar 97/Widths[0]/Resources<</Font<</T1 110 0 R>>>>>>',
    },
    { number: 101, body: streamBody('', `0 0 d0 BT /T1 1 Tf (a${'b'.repeat(LENGTH - 1)}) Tj ET`) },
    {
      number: 110,
      body: '<</Type/Font/Subtype/Type3/FontBBox[0 0 1 1]/FontMatrix[0.001 0 0 0.001 0 0]/CharProcs<</a 111 0 R>>/Encoding<</Differences[97/a]>>/FirstChar 97/LastChar 97/Widths[0]>>',
    },
    { number: 111, body: streamBody('', '0 0 d0 0 0 1 1 re f') },
  ],
});

describe('the memory a string shown in a Type 3 glyph procedure takes', () => {
  it('ends the page with ResourceLimitError max-glyphs before it holds the glyphs of a string past maxGlyphs', () => {
    // The bytes held past what the call starts with at each of the first three paints: the glyph the page shows, then, once the long string is split, its first glyph and the square that glyph's procedure fills.
    const held: Array<number> = [];
    const run = (): void => {
      held.length = 0;
      const before = heldBytes();
      interpretPage(document, 0, {
        maxGlyphs: 1000,
        paint: () => {
          if (held.length < 3) {
            held.push(heldBytes() - before);
          }
        },
      });
    };
    expect(run).toThrow(ResourceLimitError);
    expect(run).toThrow(expect.objectContaining({ reason: 'max-glyphs' }));
    // The string is refused before any of its glyphs is painted, so only the page's glyph is; a paint after the 600,000 glyphs were split would find them held, at tens of mebibytes.
    expect(held).toHaveLength(1);
    expect(held.every(bytes => bytes < 4 * MEBIBYTE)).toBe(true);
  });
});
