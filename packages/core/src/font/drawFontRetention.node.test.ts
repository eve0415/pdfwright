import type { DrawFont } from './drawFont.ts';
import type { FontModel } from './fontModel.ts';

import { describe, expect, it } from 'vitest';

import { pdfReference } from '../object/pdfObject.ts';
import { inOperation } from '../testing/inOperation.ts';

import { drawFont } from './drawFont.ts';
import { FontCache } from './fontCache.ts';
import { fontDocument } from './testing/fontDocument.ts';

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

const FONTS = 1000;

// A name or string of `length` bytes that differs for each font, so that no two fonts share its bytes.
const long = (font: number, length: number): string => `${String(font).padStart(6, '0')}${'L'.repeat(length - 6)}`;

// The rest of a simple font with no program.
const WIDTHS = '/FirstChar 65/LastChar 65/Widths[667]';
const DESCRIPTOR = '/FontDescriptor<</Type/FontDescriptor/FontName/X/Flags 32/MissingWidth 5/FontFile 9 0 R/FontFile2 9 0 R/FontFile3 9 0 R>>';

// Font dictionaries each keeping something different in its DrawFont, by the font's index.
const SHAPES: ReadonlyArray<readonly [string, (font: number) => string]> = [
  ['a BaseFont of 127 bytes', font => `<</Type/Font/Subtype/Type1/BaseFont/${long(font, 127)}${WIDTHS}>>`],
  [
    'a Differences array of 512 references, each to an object no other item names',
    font =>
      `<</Type/Font/Subtype/Type1/BaseFont/F${String(font)}/Encoding<</Differences[${Array.from({ length: 512 }, (_, item) => `${String(100_000 + font * 512 + item)} 0 R`).join(' ')}]>>${WIDTHS}>>`,
  ],
  [
    'a Differences array naming codes 0 to 255 each after an integer of its own',
    font =>
      `<</Type/Font/Subtype/Type1/BaseFont/F${String(font)}/Encoding<</Differences[${Array.from({ length: 256 }, (_, item) => `${String(((item * 2) % 256) + (item >= 128 ? 1 : 0))} /a`).join(' ')}]>>${WIDTHS}>>`,
  ],
  [
    'a BaseEncoding name of 2,000 bytes',
    font => `<</Type/Font/Subtype/Type1/BaseFont/F${String(font)}/Encoding<</BaseEncoding/${long(font, 2000)}>>${WIDTHS}>>`,
  ],
  ['an Encoding name of 2,000 bytes', font => `<</Type/Font/Subtype/Type1/BaseFont/F${String(font)}/Encoding/${long(font, 2000)}${WIDTHS}>>`],
  ['a Subtype name of 2,000 bytes', font => `<</Type/Font/Subtype/${long(font, 2000)}/BaseFont/F${String(font)}${WIDTHS}>>`],
  [
    'a string Flags of 2,000 bytes in a direct descriptor',
    font => `<</Type/Font/Subtype/Type1/BaseFont/F${String(font)}/FontDescriptor<</Type/FontDescriptor/FontName/X/Flags(${long(font, 2000)})>>${WIDTHS}>>`,
  ],
  [
    'a direct CIDSystemInfo whose Ordering has 2,000 bytes',
    font =>
      `<</Type/Font/Subtype/Type0/BaseFont/F${String(font)}/Encoding/Identity-H/DescendantFonts[<</Type/Font/Subtype/CIDFontType0/BaseFont/F${String(font)}/CIDSystemInfo<</Registry(Adobe)/Ordering(${long(font, 2000)})/Supplement 0>>/DW 1000>>]>>`,
  ],
  [
    'every direct dictionary a DrawFont keeps, each with every entry it keeps',
    font =>
      `<</Type/Font/Subtype/Type0/BaseFont/F${String(font)}/Encoding<</BaseEncoding/WinAnsiEncoding/Differences[]>>/DescendantFonts[<</Type/Font/Subtype/CIDFontType0/BaseFont/F${String(font)}/CIDSystemInfo<</Registry(Adobe)/Ordering(I)/Supplement 0>>${DESCRIPTOR}/DW 1000>>]>>`,
  ],
];

// The DrawFonts of FONTS fonts, each read from a font dictionary `body` gives for its index, under a key of `keyLength` characters, through a font cache and a document that are both dropped on return.
const drawFonts = (body: (font: number) => string, keyLength: number): Array<DrawFont> => {
  const objects = Array.from({ length: FONTS }, (_, font) => ({ number: 100 + font, body: body(font) }));
  const document = fontDocument(objects, { maxObjectValues: 1_000_000 });
  const cache = new FontCache(document, undefined, 'whole-call');
  const models: ReadonlyArray<FontModel> = inOperation(() =>
    objects.map(({ number }) => cache.font(pdfReference(number, 0), `${String(number)}.0`.padEnd(keyLength, 'k'))),
  );
  return models.map(model => drawFont(model));
};

interface Kept {
  fonts: ReadonlyArray<DrawFont>;
}

interface HeldAndCounted {
  readonly held: number;
  readonly counted: number;
}

// Ends the current job, so that the collector can free what only that job's frames still reach.
const nextTask = (): Promise<void> =>
  new Promise(resolve => {
    setTimeout(resolve, 0);
  });

// The bytes the DrawFonts of drawFonts hold once their models and document are collected, and the bytes they count.
const heldAndCounted = async (body: (font: number) => string, keyLength = 0): Promise<HeldAndCounted> => {
  const kept: Kept = { fonts: drawFonts(body, keyLength) };
  const counted = kept.fonts.reduce((sum, font) => sum + font.counted, 0);
  await nextTask();
  const before = heldBytes();
  kept.fonts = [];
  await nextTask();
  return { held: before - heldBytes(), counted };
};

describe('what the DrawFonts of a text clip hold against what they count', () => {
  it.each(SHAPES)('counts at least the bytes held by DrawFonts of fonts with %s', async (_, body) => {
    const { held, counted } = await heldAndCounted(body);
    expect(held).toBeLessThan(counted);
  });

  it('counts at least the bytes held by DrawFonts of fonts under keys of 20,000 characters', async () => {
    const { held, counted } = await heldAndCounted(font => `<</Type/Font/Subtype/Type1/BaseFont/F${String(font)}${WIDTHS}>>`, 20_000);
    expect(held).toBeLessThan(counted);
  });
});
