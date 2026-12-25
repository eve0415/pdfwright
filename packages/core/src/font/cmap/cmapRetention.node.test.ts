import { describe, expect, it, vi } from 'vitest';

import { pdfReference } from '../../object/pdfObject.ts';
import { currentMeter } from '../../operation/operation.ts';
import { inOperation } from '../../testing/inOperation.ts';
import { latin1Bytes, streamBody } from '../../testing/pdfBuilder.ts';
import { FontCache } from '../fontCache.ts';
import { fontDocument } from '../testing/fontDocument.ts';

import { CMap } from './cmap.ts';
import { CMapResolver } from './cmapResolver.ts';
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

// heldBytes after collections that each run in a later task, so that what the work just released is not counted.
const settledBytes = async (): Promise<number> => {
  for (let pass = 0; pass < 5; pass += 1) {
    await new Promise(resolve => {
      setTimeout(resolve, 0);
    });
  }
  return heldBytes();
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

const isSet = (value: unknown): value is ReadonlySet<unknown> => typeof value === 'object' && value !== null && Object.getPrototypeOf(value) === Set.prototype;
const isMap = (value: unknown): value is ReadonlyMap<unknown, unknown> =>
  typeof value === 'object' && value !== null && Object.getPrototypeOf(value) === Map.prototype;

// Walk own data properties and the members of each Set and Map, and count each backing buffer once, including any bytes beyond a retained view, each array element and Set or Map member as a slot, and the characters of each string reached.
const retainedStorage = (roots: ReadonlyArray<object>) => {
  const seen = new Set<object>();
  const buffers = new Set<ArrayBufferLike>();
  const pending = [...roots];
  let slots = 0;
  let characters = 0;
  const reach = (child: unknown): void => {
    if (typeof child === 'string') {
      characters += child.length;
    } else if (typeof child === 'object' && child !== null) {
      pending.push(child);
    }
  };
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
    if (isSet(value)) {
      slots += value.size;
      for (const member of value) {
        reach(member);
      }
    }
    if (isMap(value)) {
      slots += value.size;
      for (const [key, member] of value) {
        reach(key);
        reach(member);
      }
    }
    for (const descriptor of Object.values(Object.getOwnPropertyDescriptors(value))) {
      reach(descriptor.value);
    }
  }
  return { bytes: Array.from(buffers).reduce((total, buffer) => total + buffer.byteLength, 0), objects: seen.size, slots, characters };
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
    { label: 'malformed cidchar entries', text: blocks(MANY, 'cidchar', index => `<${hex(index, 2)}>/a`), limit: 5 * MANY },
    { label: 'destinations with an unpaired surrogate', text: blocks(MANY, 'bfchar', index => `<${hex(index, 2)}><d800>`), limit: 17 * MANY },
    { label: 'cut destinations', text: '1 beginbfchar <01> <d800'.concat('0041'.repeat(600), '> endbfchar'), limit: 2064 },
    { label: 'usecmap operators without a name', text: 'usecmap\n'.repeat(200_000), limit: 200_000 },
  ])('keeps $label in bounded backing storage without an array slot or object per entry', ({ text, limit }) => {
    const { bytes, objects, slots, characters } = retainedStorage(parsedAndReady(text));
    expect(bytes).toBeLessThanOrEqual(limit);
    expect(objects).toBeLessThan(60);
    expect(slots).toBeLessThan(32);
    expect(characters).toBeLessThan(32);
  });

  it("keeps 3-byte codespace ranges in bounded backing storage beside one key of each range's length and bounds, by which identical ranges are indexed once", () => {
    const { bytes, objects, slots, characters } = retainedStorage(
      parsedAndReady(blocks(MANY, 'codespacerange', index => `<${hex(index, 3)}><${hex(index, 3)}>`)),
    );
    // A Set holds one key of 1 + 2 × 3 characters for each range, which held about 3.1 MB for these 65,000 ranges beside their 390,000 bytes of bounds.
    expect(bytes).toBeLessThanOrEqual(6 * MANY);
    expect(objects).toBeLessThan(60);
    expect(slots).toBeLessThanOrEqual(MANY + 32);
    expect(characters).toBeLessThanOrEqual(7 * MANY);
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
    const child = inOperation(() => new CMap(parsed, parent));
    const parentStorage = retainedStorage([parent]);
    const childStorage = retainedStorage([child]);
    expect([childStorage.bytes - parentStorage.bytes, childStorage.objects - parentStorage.objects, childStorage.slots - parentStorage.slots]).toStrictEqual([
      0, 1, 0,
    ]);
  });

  it('keeps one group of bounds per code length for each CMap in a chain, and the keys of the chain in sets that halve in size', () => {
    const count = 128;
    let cmap: CMap | undefined;
    for (let index = 0; index < count; index++) {
      const code = hex(index, 2);
      const parsed = parseCMap(latin1Bytes(`1 begincodespacerange <${code}> <${code}> endcodespacerange`), 2);
      const parent = cmap;
      cmap = inOperation(() => new CMap(parsed, parent));
    }
    if (cmap === undefined) {
      throw new Error('the chain has no CMap');
    }
    const baseline = retainedStorage(parsedAndReady(''));
    const storage = retainedStorage([cmap]);
    // Each CMap adds one key of 5 characters: the chain held 609 set members, reaching 3,045 characters, and 358 slots of lists of sets. A set of every inherited key for each CMap held 8,256 members and reached 41,280 characters, and a list of each CMap's own set held 8,256 slots of lists.
    expect(storage.bytes - baseline.bytes).toBe(4 * count);
    expect(storage.slots - baseline.slots).toBeLessThanOrEqual(4 * count + 8 * count);
    expect(storage.objects - baseline.objects).toBeLessThanOrEqual(16 * count);
    expect(storage.characters - baseline.characters).toBeLessThanOrEqual(5 * 8 * count);
  });

  it('keeps one key for each codespace range a child adds over a one-range parent, without an object for each range', () => {
    const [parent] = parsedAndReady('1 begincodespacerange <0000> <0000> endcodespacerange');
    const parsed = parseCMap(latin1Bytes(blocks(MANY, 'codespacerange', index => `<${hex(index + 1, 2)}><${hex(index + 1, 2)}>`)), 2);
    const child = inOperation(() => new CMap(parsed, parent));
    const parentStorage = retainedStorage([parent]);
    const storage = retainedStorage([child]);
    // A binary radix tree of the keys held an object for each key, about 70 bytes a key.
    expect(storage.objects - parentStorage.objects).toBeLessThan(60);
    expect(storage.slots - parentStorage.slots).toBeLessThanOrEqual(MANY + 32);
    expect(storage.characters - parentStorage.characters).toBeLessThanOrEqual(5 * (MANY + 1));
  });

  it('holds about what it is charged for children of 65,000 codespace ranges each over one cached one-range parent', async () => {
    const children = 4;
    const ranges = blocks(MANY, 'codespacerange', index => `<${hex(index + 1, 2)}><${hex(index + 1, 2)}>`);
    const document = fontDocument([
      { number: 10, body: streamBody('/Type/CMap', '1 begincodespacerange <0000> <0000> endcodespacerange') },
      ...Array.from({ length: children }, (_, index) => ({ number: 20 + index, body: streamBody('/Type/CMap/UseCMap 10 0 R', ranges) })),
    ]);
    const resolver = new CMapResolver(document, undefined);
    inOperation(() => resolver.stream(pdfReference(10, 0)));
    const before = await settledBytes();
    const charged = inOperation(() => {
      const meter = currentMeter();
      const start = meter.used;
      for (let index = 0; index < children; index++) {
        resolver.stream(pdfReference(20 + index, 0));
      }
      return meter.used - start;
    });
    const held = (await settledBytes()) - before;
    expect(inOperation(() => resolver.stream(pdfReference(20, 0))).kind).toBe('cmap');
    // A binary radix tree of the keys held 6.0 to 6.2 bytes for each byte charged, and a child Set of the keys it adds about 2.3 to 2.6.
    expect(held / charged).toBeLessThan(4);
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
      expect(inOperation(() => [models[0]?.warnings.length, models.at(-1)?.warnings.length])).toStrictEqual([100_000, 100_000]);
      return held;
    };
    fonts(1);
    // A copy of each problem for each font would hold about 4.7 MiB more for each font.
    expect((fonts(21) - fonts(1)) / 20).toBeLessThan(100_000);
  });
});
