import { describe, expect, it, vi } from 'vitest';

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

// Walk own data properties and count each backing buffer once, including any bytes beyond a retained view.
const retainedStorage = (roots: ReadonlyArray<object>) => {
  const seen = new Set<object>();
  const buffers = new Set<ArrayBufferLike>();
  const pending = [...roots];
  let slots = 0;
  for (let value = pending.pop(); value !== undefined; value = pending.pop()) {
    if (seen.has(value)) {
      continue;
    }
    seen.add(value);
    if (ArrayBuffer.isView(value)) {
      buffers.add(value.buffer);
      continue;
    }
    if (Array.isArray(value)) {
      slots += value.length;
    }
    for (const descriptor of Object.values(Object.getOwnPropertyDescriptors(value))) {
      const child: unknown = descriptor.value;
      if (typeof child === 'object' && child !== null) {
        pending.push(child);
      }
    }
  }
  return { bytes: Array.from(buffers).reduce((total, buffer) => total + buffer.byteLength, 0), objects: seen.size, slots };
};

const parsedAndReady = (text: string): readonly [CMap, ReturnType<typeof parseCMap>['problems']] => {
  const parsed = parseCMap(latin1Bytes(text), 32);
  return [new CMap(parsed), parsed.problems];
};

const MANY = 65_000;
const ARRAYS = 13_000;
const TREE_BYTES = 32_768;

describe('what a parsed CMap holds', () => {
  it.each([
    { label: 'cidchar entries', text: blocks(MANY, 'cidchar', index => `<${hex(index, 2)}>0`), limit: 4 * MANY },
    { label: 'largest one-byte key', text: '1 begincidchar <ff> 0 endcidchar', limit: 3 },
    { label: 'largest two-byte key and CID', text: '1 begincidchar <ffff> 65535 endcidchar', limit: 4 },
    { label: 'largest four-byte key and CID', text: '1 begincidchar <ffffffff> 4294967295 endcidchar', limit: 8 },
    { label: 'eight full blocks of overlapping ranges', text: blocks(64, 'cidrange', index => `<${hex(index, 1)}><${hex(index + 2, 1)}>0`), limit: 272 },
    {
      label: 'overlapping cidrange entries',
      text: blocks(MANY, 'cidrange', index => `<${hex(index, 2)}><${hex(index + 300, 2)}>0`),
      limit: 6 * MANY + TREE_BYTES,
    },
    { label: 'bfchar entries', text: blocks(MANY, 'bfchar', index => `<${hex(index, 2)}><41>`), limit: 10 * MANY },
    {
      label: 'overlapping bfrange entries',
      text: blocks(MANY, 'bfrange', index => `<${hex(index, 2)}><${hex(index + 100, 2)}><41>`),
      limit: 12 * MANY + TREE_BYTES,
    },
    {
      label: 'bfrange arrays whose first item is not a string',
      text: blocks(ARRAYS, 'bfrange', index => `<${hex(index * 4, 2)}><${hex(index * 4 + 3, 2)}>[/x<42><43><44>]`),
      limit: 41 * ARRAYS,
    },
    {
      label: 'bfrange array destinations',
      text: blocks(ARRAYS, 'bfrange', index => `<${hex(index * 4, 2)}><${hex(index * 4 + 3, 2)}>[<41><42><43><44>]`),
      limit: 42 * ARRAYS,
    },
    { label: '3-byte codespace ranges', text: blocks(MANY, 'codespacerange', index => `<${hex(index, 3)}><${hex(index, 3)}>`), limit: 6 * MANY },
    { label: 'malformed cidchar entries', text: blocks(MANY, 'cidchar', index => `<${hex(index, 2)}>/a`), limit: 5 * MANY },
    { label: 'destinations with an unpaired surrogate', text: blocks(MANY, 'bfchar', index => `<${hex(index, 2)}><d800>`), limit: 17 * MANY },
    { label: 'cut destinations', text: '1 beginbfchar <01> <d800'.concat('0041'.repeat(600), '> endbfchar'), limit: 2064 },
    { label: 'usecmap operators without a name', text: 'usecmap\n'.repeat(200_000), limit: 200_000 },
  ])('keeps $label in bounded backing storage without an array slot or object per entry', ({ text, limit }) => {
    const { bytes, objects, slots } = retainedStorage(parsedAndReady(text));
    expect(bytes).toBeLessThanOrEqual(limit);
    expect(objects).toBeLessThan(60);
    expect(slots).toBeLessThan(32);
  });

  it.each([
    { label: '/CMapName def', text: (name: string) => `/CMapName /${name} def`, kept: (parsed: ReturnType<typeof parseCMap>) => parsed.name },
    { label: 'usecmap', text: (name: string) => `/${name} usecmap`, kept: (parsed: ReturnType<typeof parseCMap>) => parsed.useCMap },
  ])('holds a name of 65,000 bytes given by $label as a flat string of one byte a character', ({ text, kept }) => {
    // Bytes 80 to 9F decode differently as windows-1252, which the WHATWG label latin1 names.
    const name = `#80#9f#ff${'A'.repeat(MANY - 3)}`;
    const bytes = latin1Bytes(text(name));
    const before = heldBytes();
    const parsed = parseCMap(bytes, 32);
    const held = heldBytes() - before;
    // Comparing the name's contents can flatten it, so it is read only after the heap is measured.
    expect(kept(parsed)?.length).toBe(MANY);
    expect(held).toBeLessThan(2 * MANY);
    expect(kept(parsed)).toBe(`\u0080\u009fÿ${'A'.repeat(MANY - 3)}`);
  });

  it('shares empty mapping and problem storage across CMaps', () => {
    const text = '1 begincidchar <01> 1 endcidchar';
    const first = parsedAndReady(text);
    const one = retainedStorage(first);
    const pair = retainedStorage([...first, ...parsedAndReady(text)]);
    expect({ objects: pair.objects - one.objects, slots: pair.slots - one.slots, bytes: pair.bytes - one.bytes }).toStrictEqual({
      objects: 7,
      slots: 4,
      bytes: 3,
    });
  });

  it.each(['', '1 begincodespacerange <0000> <ffff> endcodespacerange'])('shares the inherited codespace groups when a child adds no ranges (%s)', ranges => {
    const [parent] = parsedAndReady('1 begincodespacerange <0000> <ffff> endcodespacerange');
    const parsed = parseCMap(latin1Bytes(`/Parent usecmap /WMode 1 def ${ranges}`), 2);
    const child = new CMap(parsed, parent);
    const parentStorage = retainedStorage([parent]);
    const childStorage = retainedStorage([child]);
    expect([childStorage.bytes - parentStorage.bytes, childStorage.objects - parentStorage.objects, childStorage.slots - parentStorage.slots]).toStrictEqual([
      0, 1, 0,
    ]);
  });

  it('keeps one group of bounds per code length for each CMap in a chain', () => {
    const count = 128;
    let cmap: CMap | undefined;
    for (let index = 0; index < count; index++) {
      const code = hex(index, 2);
      const parsed = parseCMap(latin1Bytes(`1 begincodespacerange <${code}> <${code}> endcodespacerange`), 2);
      cmap = new CMap(parsed, cmap);
    }
    if (cmap === undefined) {
      throw new Error('the chain has no CMap');
    }
    const baseline = retainedStorage(parsedAndReady(''));
    const storage = retainedStorage([cmap]);
    expect([storage.bytes - baseline.bytes, storage.slots - baseline.slots]).toStrictEqual([4 * count, 4 * count]);
  });

  it('decodes a truncated range destination only once across different codes', () => {
    const [cmap] = parsedAndReady(`1 beginbfrange <01> <03> <${'0041'.repeat(513)}> endbfrange`);
    using fromCharCode = vi.spyOn(String, 'fromCharCode');
    expect([1, 2, 3, 1].map(value => cmap.unicode({ length: 1, value }))).toStrictEqual(Array.from({ length: 4 }, () => 'A'.repeat(512)));
    expect(fromCharCode.mock.calls.filter(call => call.length === 512)).toHaveLength(1);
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
