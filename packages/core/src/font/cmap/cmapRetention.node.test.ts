import { describe, expect, it } from 'vitest';

import { pdfReference } from '../../object/pdfObject.ts';
import { inOperation } from '../../testing/inOperation.ts';
import { latin1Bytes, streamBody } from '../../testing/pdfBuilder.ts';
import { FontCache } from '../loadFont.ts';
import { fontDocument } from '../testing/fontDocument.ts';

import { CMap } from './cmap.ts';
import { parseCMap } from './parseCMap.ts';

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

const hex = (value: number, bytes: number): string => value.toString(16).padStart(bytes * 2, '0');

// Entries written as briefly as the syntax allows, `count` of them in blocks of 100 under `operator`.
const blocks = (count: number, operator: string, entry: (index: number) => string): string => {
  let text = '';
  for (let start = 0; start < count; start += 100) {
    const size = Math.min(100, count - start);
    text += `${String(size)} begin${operator}\n${Array.from({ length: size }, (_, index) => entry(start + index)).join('')}\nend${operator}\n`;
  }
  return text;
};

const COPIES = 4;

// The bytes held for each of COPIES CMaps parsed from `text`, with their problems, for each byte of the file.
const heldPerByte = (text: string): number => {
  const bytes = latin1Bytes(text);
  // A first parse compiles code that later parses find, so it is left out of the count.
  parseCMap(bytes, 32);
  const before = heldBytes();
  const kept = Array.from({ length: COPIES }, () => {
    const parsed = parseCMap(bytes.slice(), 32);
    return [new CMap(parsed), parsed.problems] as const;
  });
  const held = heldBytes() - before;
  expect(kept).toHaveLength(COPIES);
  return held / COPIES / bytes.length;
};

describe('what a parsed CMap holds', () => {
  it.each([
    { label: 'cidchar entries', text: blocks(65_000, 'cidchar', index => `<${hex(index, 2)}>0`) },
    { label: 'overlapping cidrange entries', text: blocks(65_000, 'cidrange', index => `<${hex(index, 2)}><${hex(index + 300, 2)}>0`) },
    { label: 'bfchar entries', text: blocks(65_000, 'bfchar', index => `<${hex(index, 2)}><41>`) },
    { label: 'overlapping bfrange entries', text: blocks(65_000, 'bfrange', index => `<${hex(index, 2)}><${hex(index + 300, 2)}><41>`) },
    {
      label: 'bfrange arrays whose first item is not a string',
      text: blocks(13_000, 'bfrange', index => `<${hex(index * 4, 2)}><${hex(index * 4 + 3, 2)}>[/x<42><43><44>]`),
    },
    { label: 'bfrange array destinations', text: blocks(13_000, 'bfrange', index => `<${hex(index * 4, 2)}><${hex(index * 4 + 3, 2)}>[<41><42><43><44>]`) },
    { label: '3-byte codespace ranges', text: blocks(65_000, 'codespacerange', index => `<${hex(index, 3)}><${hex(index, 3)}>`) },
    { label: 'malformed cidchar entries', text: blocks(65_000, 'cidchar', index => `<${hex(index, 2)}>/a`) },
    { label: 'destinations with an unpaired surrogate', text: blocks(65_000, 'bfchar', index => `<${hex(index, 2)}><d800>`) },
    { label: 'usecmap operators without a name', text: 'usecmap\n'.repeat(200_000) },
  ])('holds less than four times the bytes of a file of $label written as briefly as the syntax allows', ({ text }) => {
    // Measured on Node 26: 0.3 to 1.7 bytes held for each byte of these files, where objects for each entry held 6.5 to 33; the bound leaves room for a loaded machine.
    expect(heldPerByte(text)).toBeLessThan(4);
  });

  it('holds the problems of a damaged ToUnicode CMap once, however many fonts use it', () => {
    const data = `1 begincodespacerange <0000> <ffff> endcodespacerange ${'usecmap\n'.repeat(100_000)}`;
    // Fonts read from one cache share the CMap that cache's resolver parsed, and each font reports its 100,000 problems.
    const fonts = (count: number): number => {
      const objects = [
        { number: 5, body: streamBody('', data) },
        ...Array.from({ length: count }, (_, index) => ({ number: 10 + index, body: '<</Type/Font/Subtype/Type1/BaseFont/Helvetica/ToUnicode 5 0 R>>' })),
      ];
      const document = fontDocument(objects);
      const before = heldBytes();
      const cache = new FontCache(document, undefined, 'least-recently-used');
      const models = inOperation(() => Array.from({ length: count }, (_, index) => cache.font(pdfReference(10 + index, 0), `${String(10 + index)}.0`)));
      const held = heldBytes() - before;
      expect([models[0]?.warnings.length, models.at(-1)?.warnings.length]).toStrictEqual([100_000, 100_000]);
      return held;
    };
    fonts(1);
    // A copy of each problem for each font would hold about 4.7 MiB more for each font.
    expect((fonts(21) - fonts(1)) / 20).toBeLessThan(100_000);
  });
});
