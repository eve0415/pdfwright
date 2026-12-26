import type { ParseReason } from '../../error/parseError.ts';
import type { SyntheticCffOptions } from '../../testing/syntheticCff.ts';
import type { CffCharset, CffPredefinedExpert } from './cffCharset.ts';
import type { CffLayout } from './cffTable.ts';

import { describe, expect, it, vi } from 'vitest';

import { ParseError } from '../../error/parseError.ts';
import { syntheticCffTable } from '../../testing/syntheticCff.ts';

import { readCffCharset, readCffEncoding } from './cffCharset.ts';
import { checkCffTable, objectAt } from './cffTable.ts';

// A name-keyed font whose glyphs 1 to 7 have the SIDs 36, 37, 38, 34, 1, 391 and 392: C, D and E in a run, A and space, and the two strings of the String INDEX, glyph6 and glyph7. The SIDs are not in glyph order, and 391 and 392 follow each other.
const NAME: SyntheticCffOptions = {
  name: 'CharsetTest',
  glyphs: [
    { advance: 500 },
    { advance: 500, sid: 36 },
    { advance: 500, sid: 37 },
    { advance: 500, sid: 38 },
    { advance: 500, sid: 34 },
    { advance: 500, sid: 1 },
    { advance: 500 },
    { advance: 500 },
  ],
  characters: [],
};

// A CID-keyed font whose glyphs 1 to 3 have the CIDs 2, 3 and 1, a cycle, and glyphs 4 and 5 the CIDs 34 and 35, which are the SIDs of A and B in a name-keyed font.
const CID: SyntheticCffOptions = {
  name: 'CharsetTest',
  glyphs: [
    { advance: 500 },
    { advance: 500, cid: 2 },
    { advance: 500, cid: 3 },
    { advance: 500, cid: 1 },
    { advance: 500, cid: 34 },
    { advance: 500, cid: 35 },
  ],
  characters: [],
  keying: { kind: 'cid', fontDicts: [{}] },
};

interface Font {
  readonly table: Uint8Array;
  readonly layout: CffLayout;
  /** The offset of the charset in the table. */
  readonly charset: number;
}

const fontOf = (options: SyntheticCffOptions): Font => {
  const { bytes, layout } = syntheticCffTable(options);
  return { table: bytes, layout: checkCffTable(bytes, undefined), charset: layout.charset };
};

const patched = (table: Uint8Array, at: number, values: ReadonlyArray<number>): Uint8Array => {
  const copy = table.slice();
  copy.set(values, at);
  return copy;
};

const charsetIn = (table: Uint8Array, layout: CffLayout): CffCharset => {
  const read = readCffCharset(table, layout);
  if (read.kind !== 'charset') {
    throw new Error(`expected a charset, got ${read.kind}`);
  }
  return read;
};

const predefinedIn = (table: Uint8Array, layout: CffLayout): CffPredefinedExpert => {
  const read = readCffCharset(table, layout);
  if (read.kind !== 'predefined-expert') {
    throw new Error(`expected a predefined charset, got ${read.kind}`);
  }
  return read;
};

interface Failure {
  readonly reason: ParseReason | undefined;
  readonly offset: number;
}

const parseFailure = (read: () => void): Failure => {
  try {
    read();
  } catch (error) {
    if (error instanceof ParseError) {
      return { reason: error.reason, offset: error.offset };
    }
    throw error;
  }
  throw new Error('the table was read');
};

const range = (count: number): Array<number> => Array.from({ length: count }, (_, index) => index);

// Format 0 lists the SID of glyph g at the 2 bytes from charset + 1 + 2 (g − 1).
const sidAt = (font: Font, glyph: number): number => font.charset + 1 + 2 * (glyph - 1);

// The table cut to `length` bytes after the charset offset.
const cut = (font: Font, length: number): Uint8Array => font.table.subarray(0, font.charset + length);

describe('readCffCharset', () => {
  describe('the predefined charsets', () => {
    it('reads offset 0 as ISOAdobe, whose glyph i has SID i, and names glyphs by the standard strings', () => {
      const { table, layout } = fontOf({ ...NAME, predefinedCharset: 0, glyphs: range(100).map(() => ({ advance: 500 })) });
      const charset = charsetIn(table, layout);
      expect(charset.glyphCount).toBe(100);
      expect(range(101).map(glyph => charset.identifier(glyph))).toStrictEqual([...range(100), undefined]);
      expect(range(101).map(sid => charset.glyphOf(sid))).toStrictEqual([...range(100), undefined]);
      // SIDs 1, 8, 34, 99 and 100 are space, quoteright, A, fraction and yen, and the font has no glyph 100.
      expect(['.notdef', 'space', 'quoteright', 'A', 'fraction', 'yen', 'glyph1'].map(name => charset.glyphNamed(name))).toStrictEqual([
        0,
        1,
        8,
        34,
        99,
        undefined,
        undefined,
      ]);
    });

    it('reads a font with no charset operator as ISOAdobe', () => {
      const { table, layout } = fontOf({ ...NAME, omitOperators: [15], glyphs: range(40).map(() => ({ advance: 500 })) });
      const charset = charsetIn(table, layout);
      expect([charset.identifier(39), charset.glyphOf(39), charset.glyphNamed('B')]).toStrictEqual([39, 39, 35]);
    });

    it.each([
      [1, 'Expert', false],
      [2, 'ExpertSubset', true],
    ] as const)('reads offset %i, the predefined %s charset, as one that is not read', (offset, name, subset) => {
      const { table, layout } = fontOf({ ...NAME, predefinedCharset: offset });
      const read = predefinedIn(table, layout);
      expect(read.detail).toContain(name);
      expect(read.detail.includes('Subset')).toBe(subset);
    });
  });

  describe.each([0, 1, 2] as const)('a charset of format %i', format => {
    it('gives the SID of each glyph and the first glyph of each SID, which differ', () => {
      const { table, layout } = fontOf({ ...NAME, charsetFormat: format });
      const charset = charsetIn(table, layout);
      expect(charset.glyphCount).toBe(8);
      expect(range(8).map(glyph => charset.identifier(glyph))).toStrictEqual([0, 36, 37, 38, 34, 1, 391, 392]);
      expect([36, 37, 38, 34, 1, 391, 392, 0].map(sid => charset.glyphOf(sid))).toStrictEqual([1, 2, 3, 4, 5, 6, 7, 0]);
      expect([2, 35, 39, 390, 393, 65_535].map(sid => charset.glyphOf(sid))).toStrictEqual([undefined, undefined, undefined, undefined, undefined, undefined]);
    });

    it('gives no SID for a glyph that is not one of the font', () => {
      const { table, layout } = fontOf({ ...NAME, charsetFormat: format });
      const charset = charsetIn(table, layout);
      expect([-1, 8, 100, 1.5, Number.NaN, Number.POSITIVE_INFINITY].map(glyph => charset.identifier(glyph))).toStrictEqual([
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
      ]);
    });

    it('names glyphs by a standard string for a SID below 391 and by a String INDEX object from 391', () => {
      const { table, layout } = fontOf({ ...NAME, charsetFormat: format });
      const charset = charsetIn(table, layout);
      expect(['.notdef', 'C', 'D', 'E', 'A', 'space', 'glyph6', 'glyph7'].map(name => charset.glyphNamed(name))).toStrictEqual([0, 1, 2, 3, 4, 5, 6, 7]);
      expect(['B', 'F', 'glyph1', 'glyph8', ''].map(name => charset.glyphNamed(name))).toStrictEqual([undefined, undefined, undefined, undefined, undefined]);
    });

    it('leaves a glyph whose SID is past the last string without a name, and names the others', () => {
      const font = fontOf(NAME);
      const charset = charsetIn(patched(font.table, sidAt(font, 1), [0xff, 0xff]), font.layout);
      expect([charset.identifier(1), charset.glyphOf(65_535), ...['C', 'D', 'A', 'glyph6', 'glyph7'].map(name => charset.glyphNamed(name))]).toStrictEqual([
        65_535,
        1,
        undefined,
        2,
        4,
        6,
        7,
      ]);
    });

    it('gives the CID of each glyph and the first glyph of each CID of a CID-keyed font, and names no glyph', () => {
      const { table, layout } = fontOf({ ...CID, charsetFormat: format });
      const charset = charsetIn(table, layout);
      expect(range(6).map(glyph => charset.identifier(glyph))).toStrictEqual([0, 2, 3, 1, 34, 35]);
      expect([1, 2, 3, 34, 35, 0].map(cid => charset.glyphOf(cid))).toStrictEqual([3, 1, 2, 4, 5, 0]);
      expect(charset.glyphOf(4)).toBeUndefined();
      expect(['A', 'B', 'space', '.notdef', 'glyph1'].map(name => charset.glyphNamed(name))).toStrictEqual([
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
      ]);
    });

    it('reads a font of one glyph, which has no identifier to read', () => {
      const { table, layout } = fontOf({ ...NAME, charsetFormat: format, glyphs: [{ advance: 500 }] });
      const charset = charsetIn(table, layout);
      expect([charset.glyphCount, charset.identifier(0), charset.identifier(1), charset.glyphOf(0), charset.glyphNamed('.notdef')]).toStrictEqual([
        1,
        0,
        undefined,
        0,
        0,
      ]);
    });
  });

  describe('a SID that two glyphs have', () => {
    it('selects the first glyph by SID and by name', () => {
      const font = fontOf(NAME);
      // Glyph 6 takes the SID 36 of glyph 1, and nothing is left with SID 391.
      const table = patched(font.table, sidAt(font, 6), [0, 36]);
      const charset = charsetIn(table, font.layout);
      expect(charset.identifier(6)).toBe(36);
      expect([charset.glyphOf(36), charset.glyphNamed('C'), charset.glyphNamed('glyph6'), charset.glyphOf(391)]).toStrictEqual([1, 1, undefined, undefined]);
    });

    it('selects the first glyph, not the lowest SID, of two with one name in the String INDEX', () => {
      const font = fontOf(NAME);
      const [, end] = objectAt(font.table, font.layout.strings, 1);
      // The strings of SIDs 391 and 392 both read glyph6, and glyph 6 now has SID 392 and glyph 7 SID 391.
      const table = patched(patched(patched(font.table, end - 1, [0x36]), sidAt(font, 6), [1, 0x88]), sidAt(font, 7), [1, 0x87]);
      const charset = charsetIn(table, font.layout);
      expect([charset.identifier(6), charset.identifier(7)]).toStrictEqual([392, 391]);
      expect([charset.glyphNamed('glyph6'), charset.glyphNamed('glyph7')]).toStrictEqual([6, undefined]);
      expect([charset.glyphOf(391), charset.glyphOf(392)]).toStrictEqual([7, 6]);
    });

    it('selects the first glyph of one that a standard string and a String INDEX object both name', () => {
      const font = fontOf(NAME);
      const [start, end] = objectAt(font.table, font.layout.strings, 0);
      // The string of SID 391 reads dagger, the standard string of SID 112; glyph 5 has SID 391 and glyph 6 SID 112.
      const dagger = Array.from('dagger', character => character.codePointAt(0) ?? 0);
      expect(end - start).toBe(dagger.length);
      const table = patched(patched(patched(font.table, start, dagger), sidAt(font, 5), [1, 0x87]), sidAt(font, 6), [0, 112]);
      const charset = charsetIn(table, font.layout);
      expect([charset.glyphNamed('dagger'), charset.glyphOf(112), charset.glyphOf(391)]).toStrictEqual([5, 6, 5]);
    });

    it('has its string read once, however many glyphs have it', () => {
      const font = fontOf({ ...NAME, glyphs: range(100).map(() => ({ advance: 500 })) });
      // Glyphs 1 to 98 have SID 391, whose string reads glyph1, and glyph 99 keeps SID 489, whose string reads glyph99.
      const table = patched(
        font.table,
        sidAt(font, 1),
        range(98).flatMap(() => [1, 0x87]),
      );
      const charset = charsetIn(table, font.layout);
      const reads = vi.spyOn(Uint8Array.prototype, 'subarray');
      try {
        expect([charset.glyphNamed('glyph1'), charset.glyphNamed('glyph2'), charset.glyphNamed('glyph99')]).toStrictEqual([1, undefined, 99]);
        const strings = reads.mock.calls.filter((_, call) => reads.mock.contexts[call] === table);
        expect(strings).toStrictEqual([objectAt(table, font.layout.strings, 0), objectAt(table, font.layout.strings, 98)]);
      } finally {
        reads.mockRestore();
      }
    });
  });

  describe('the SIDs at the end of the strings', () => {
    it('names the last standard string at 390 and the last String INDEX object at 391 plus its count less one, and no glyph by the SID after it', () => {
      const font = fontOf(NAME);
      const at = font.charset + 1 + 2 * 6;
      expect([font.table[at], font.table[at + 1]]).toStrictEqual([1, 0x88]);
      expect(font.layout.strings.count).toBe(2);
      const last = charsetIn(patched(font.table, at, [1, 0x88]), font.layout);
      expect(last.glyphNamed('glyph7')).toBe(7);
      const standard = charsetIn(patched(font.table, at, [1, 0x86]), font.layout);
      expect([standard.glyphNamed('Semibold'), standard.glyphNamed('glyph7')]).toStrictEqual([7, undefined]);
      const table = patched(font.table, at, [1, 0x89]);
      const past = charsetIn(table, font.layout);
      expect([past.identifier(7), past.glyphOf(393), past.glyphNamed('glyph7')]).toStrictEqual([393, 7, undefined]);
      // The bytes that an object past the last one of the String INDEX would span name no glyph either.
      const beyond = objectAt(table, { ...font.layout.strings, count: font.layout.strings.count + 1 }, font.layout.strings.count);
      expect(past.glyphNamed(String.fromCodePoint(...table.subarray(...beyond)))).toBeUndefined();
    });
  });

  describe('ranges', () => {
    // Format 1 holds the ranges (36, 2), (34, 0), (1, 0) and (391, 1), 3 bytes each after the format byte; format 2 holds them in 4 bytes each.
    it.each([
      ['format 1', 1, 2],
      ['format 2', 2, 3],
    ] as const)('cuts the last range of %s that runs past the last glyph at the last glyph', (_, format, leftAt) => {
      const font = fontOf({ ...NAME, charsetFormat: format });
      // The first range starts at SID 36; its count is the byte at leftAt, and 255 reaches past the 7 glyphs.
      const charset = charsetIn(patched(font.table, font.charset + 1 + leftAt, [255]), font.layout);
      expect(range(8).map(glyph => charset.identifier(glyph))).toStrictEqual([0, 36, 37, 38, 39, 40, 41, 42]);
      expect([charset.glyphOf(42), charset.glyphOf(43), charset.glyphNamed('I'), charset.glyphNamed('J')]).toStrictEqual([7, undefined, 7, undefined]);
    });

    it.each([
      ['format 1', 1],
      ['format 2', 2],
    ] as const)('reads a %s range up to identifier 65535 and refuses one whose identifiers a glyph takes past it', (_, format) => {
      const font = fontOf({ ...NAME, charsetFormat: format });
      // The first range has 3 identifiers, and its left count is its last byte.
      const withFirst = (first: number): Uint8Array => patched(font.table, font.charset + 1, [first >> 8, first & 0xff]);
      const charset = charsetIn(withFirst(65_533), font.layout);
      expect(range(4).map(glyph => charset.identifier(glyph))).toStrictEqual([0, 65_533, 65_534, 65_535]);
      expect(parseFailure(() => readCffCharset(withFirst(65_534), font.layout))).toStrictEqual({ reason: 'font-invalid', offset: font.charset + 1 });
    });

    it('reads a format 2 range whose count is 16 bits, up to 65535 and no further', () => {
      const font = fontOf({ ...NAME, charsetFormat: 2 });
      const withRange = (first: number, left: number): Uint8Array => patched(font.table, font.charset + 1, [first >> 8, first & 0xff, left >> 8, left & 0xff]);
      expect(range(8).map(glyph => charsetIn(withRange(1, 300), font.layout).identifier(glyph))).toStrictEqual([0, 1, 2, 3, 4, 5, 6, 7]);
      expect(parseFailure(() => readCffCharset(withRange(65_535, 1), font.layout))).toStrictEqual({ reason: 'font-invalid', offset: font.charset + 1 });
    });

    it('reads a last range whose unused identifiers run past 65535, as checkCffTable accepts it', () => {
      // The one range of 8 glyphs from 1 has a count to 65535, of which 7 identifiers belong to a glyph.
      const font = fontOf({ ...NAME, charsetFormat: 2 });
      const table = patched(font.table, font.charset + 1, [0, 1, 0xff, 0xff]);
      expect(() => checkCffTable(table, undefined)).not.toThrow();
      expect(range(8).map(glyph => charsetIn(table, font.layout).identifier(glyph))).toStrictEqual([0, 1, 2, 3, 4, 5, 6, 7]);
    });
  });

  describe('a damaged charset', () => {
    it('refuses a charset format other than 0, 1 and 2, at the format byte', () => {
      const font = fontOf(NAME);
      for (const format of [3, 4, 0x80, 0xff]) {
        expect(parseFailure(() => readCffCharset(patched(font.table, font.charset, [format]), font.layout))).toStrictEqual({
          reason: 'font-invalid',
          offset: font.charset,
        });
      }
    });

    it('refuses a charset offset at the end of the table', () => {
      const font = fontOf(NAME);
      expect(parseFailure(() => readCffCharset(cut(font, 0), font.layout))).toStrictEqual({ reason: 'font-truncated', offset: font.charset });
    });

    it('reads format 0 identifiers that end with the table and refuses a table a byte short, at the charset', () => {
      const font = fontOf(NAME);
      // 7 glyphs after .notdef take 14 bytes after the format byte.
      expect(charsetIn(cut(font, 15), font.layout).identifier(7)).toBe(392);
      expect(parseFailure(() => readCffCharset(cut(font, 14), font.layout))).toStrictEqual({ reason: 'font-truncated', offset: font.charset });
      expect(parseFailure(() => readCffCharset(cut(font, 1), font.layout))).toStrictEqual({ reason: 'font-truncated', offset: font.charset });
    });

    it.each([
      // The fourth range starts at 1 + 3 × 3 after a format 1 charset, or 1 + 3 × 4 after a format 2 one, and ends 3 or 4 bytes on.
      ['format 1', 1, 13, 10],
      ['format 2', 2, 17, 13],
    ] as const)('reads %s ranges that end with the table and refuses a table a byte short, at the range that is cut', (_, format, size, fourth) => {
      const font = fontOf({ ...NAME, charsetFormat: format });
      expect(charsetIn(cut(font, size), font.layout).identifier(7)).toBe(392);
      expect(parseFailure(() => readCffCharset(cut(font, size - 1), font.layout))).toStrictEqual({ reason: 'font-truncated', offset: font.charset + fourth });
    });

    it('does not read the ranges after the last glyph is covered', () => {
      // One range from SID 1 covers the 7 glyphs, so the table may end after it.
      const font = fontOf({ ...NAME, charsetFormat: 1 });
      const table = patched(font.table, font.charset + 1, [0, 1, 6]);
      expect(charsetIn(table.subarray(0, font.charset + 4), font.layout).identifier(7)).toBe(7);
      expect(parseFailure(() => readCffCharset(table.subarray(0, font.charset + 3), font.layout))).toStrictEqual({
        reason: 'font-truncated',
        offset: font.charset + 1,
      });
    });
  });
});

// The Encoding of a name-keyed font: its glyphs 1 to 6 have the SIDs 34, 1, 8, 391, 36 and 66, which are A, space, quoteright, the string glyph4, C and a.
const ENCODED: SyntheticCffOptions = {
  ...NAME,
  glyphs: [
    { advance: 500 },
    { advance: 500, sid: 34 },
    { advance: 500, sid: 1 },
    { advance: 500, sid: 8 },
    { advance: 500 },
    { advance: 500, sid: 36 },
    { advance: 500, sid: 66 },
  ],
};

interface EncodedFont {
  readonly table: Uint8Array;
  readonly layout: CffLayout;
}

// A font of two glyphs after .notdef, whose Encoding the bytes given replace: they are appended to the table, and the Top DICT's Encoding offset points at them.
const encodedBy = (bytes: ReadonlyArray<number>, glyphs = 3): EncodedFont => {
  const base = syntheticCffTable({
    ...NAME,
    glyphs: [{ advance: 500 }, { advance: 500, sid: 34 }, { advance: 500, sid: 1 }, ...range(glyphs - 3).map(() => ({ advance: 500 }))],
  });
  const field = base.layout.topOffsets.get(16);
  if (field === undefined) {
    throw new Error('the Top DICT has no Encoding offset');
  }
  const table = new Uint8Array(base.bytes.length + bytes.length);
  table.set(base.bytes);
  table.set(bytes, base.bytes.length);
  table.set([base.bytes.length >>> 24, (base.bytes.length >>> 16) & 0xff, (base.bytes.length >>> 8) & 0xff, base.bytes.length & 0xff], field);
  return { table, layout: checkCffTable(table, undefined) };
};

const encodingOf = ({ table, layout }: EncodedFont): Array<number> => {
  const read = readCffEncoding(table, layout, charsetIn(table, layout));
  if (read.kind !== 'encoding') {
    throw new Error(`expected an encoding, got ${read.kind}`);
  }
  return Array.from(read.glyphs);
};

// The 256 glyphs of an Encoding that gives these codes these glyphs and the others glyph 0.
const glyphsAt = (pairs: ReadonlyArray<readonly [number, number]>): Array<number> => {
  const glyphs = new Map(pairs);
  return Array.from({ length: 256 }, (_, code) => glyphs.get(code) ?? 0);
};

const failureOf = (bytes: ReadonlyArray<number>): Failure => {
  const { table, layout } = encodedBy(bytes);
  return parseFailure(() => readCffEncoding(table, layout, charsetIn(table, layout)));
};
const offsetOf = (): number => encodedBy([0, 0]).table.length - 2;

describe('readCffEncoding', () => {
  describe('the predefined encodings', () => {
    it('reads offset 0 as StandardEncoding, whose code names the standard string of a glyph the charset has', () => {
      const { bytes } = syntheticCffTable({ ...ENCODED, keying: { kind: 'name', encoding: 'standard' } });
      const layout = checkCffTable(bytes, undefined);
      // A is code 65, space 32, quoteright 39, C 67 and a 97; B, quoteleft (code 96) and the others are not in the font.
      expect(encodingOf({ table: bytes, layout })).toStrictEqual(
        glyphsAt([
          [65, 1],
          [32, 2],
          [39, 3],
          [67, 5],
          [97, 6],
        ]),
      );
    });

    it('reads the Encoding of a font with no Encoding operator as StandardEncoding', () => {
      const { bytes } = syntheticCffTable({ ...ENCODED, omitOperators: [16] });
      expect(encodingOf({ table: bytes, layout: checkCffTable(bytes, undefined) })[65]).toBe(1);
    });

    it('reads StandardEncoding over ISOAdobe, where codes 32 to 126 have the SIDs 1 to 95 and codes 161 to 164 the SIDs 96 to 99', () => {
      const { bytes } = syntheticCffTable({
        ...NAME,
        glyphs: range(100).map(() => ({ advance: 500 })),
        predefinedCharset: 0,
        keying: { kind: 'name', encoding: 'standard' },
      });
      const layout = checkCffTable(bytes, undefined);
      expect(encodingOf({ table: bytes, layout })).toStrictEqual(
        range(256).map(code => (code >= 32 && code <= 126 ? code - 31 : code >= 161 && code <= 164 ? code - 65 : 0)),
      );
    });

    it('reads offset 1 as the predefined Expert encoding, which is not read', () => {
      const { bytes } = syntheticCffTable({ ...ENCODED, keying: { kind: 'name', encoding: 'expert' } });
      const layout = checkCffTable(bytes, undefined);
      const read = readCffEncoding(bytes, layout, charsetIn(bytes, layout));
      expect(read.kind).toBe('predefined-expert');
      expect(read.kind === 'predefined-expert' ? read.detail : '').toContain('Expert');
    });
  });

  describe('a written Encoding', () => {
    it('gives the codes of format 0 to the glyphs from glyph 1, in any order', () => {
      const { bytes } = syntheticCffTable({ ...ENCODED, keying: { kind: 'name', encoding: [0x61, 0x41, 0x30, 0xe9, 0x01] } });
      expect(encodingOf({ table: bytes, layout: checkCffTable(bytes, undefined) })).toStrictEqual(
        glyphsAt([
          [0x61, 1],
          [0x41, 2],
          [0x30, 3],
          [0xe9, 4],
          [0x01, 5],
        ]),
      );
    });

    it('gives the codes of format 1 ranges to the glyphs from glyph 1 on, range by range', () => {
      const { bytes } = syntheticCffTable({ ...ENCODED, keying: { kind: 'name', encoding: [10, 11, 12, 200, 201, 50], encodingFormat: 1 } });
      expect(encodingOf({ table: bytes, layout: checkCffTable(bytes, undefined) })).toStrictEqual(
        glyphsAt([
          [10, 1],
          [11, 2],
          [12, 3],
          [200, 4],
          [201, 5],
          [50, 6],
        ]),
      );
    });

    it.each([0, 1] as const)(
      'gives a supplement of format %i its code for the glyph of its SID, whether a standard string or a String INDEX object names it, and none for a SID no glyph has',
      format => {
        // Codes 0x61, 0x41, 0x30, 0xe9 and 0x01 for glyphs 1 to 5 in format 0, or 10, 11, 12 and 200 for glyphs 1 to 4 in format 1; and the supplements below.
        const encoding = format === 0 ? [0x61, 0x41, 0x30, 0xe9, 0x01] : [10, 11, 12, 200];
        const supplements = [
          [0xe0, 34],
          [0xe1, 391],
          [0x20, 36],
          [0x70, 34],
          [0x99, 500],
        ] as const;
        const { bytes, layout } = syntheticCffTable({ ...ENCODED, keying: { kind: 'name', encoding, encodingFormat: format, supplements } });
        const start = layout.auxiliary;
        expect(bytes[start]).toBe(format === 0 ? 0x80 : 0x81);
        const own =
          format === 0
            ? ([
                [0x61, 1],
                [0x41, 2],
                [0x30, 3],
                [0xe9, 4],
                [0x01, 5],
              ] as const)
            : ([
                [10, 1],
                [11, 2],
                [12, 3],
                [200, 4],
              ] as const);
        expect(encodingOf({ table: bytes, layout: checkCffTable(bytes, undefined) })).toStrictEqual(
          glyphsAt([...own, [0xe0, 1], [0xe1, 4], [0x20, 5], [0x70, 1]]),
        );
      },
    );

    it('gives the glyphs of the codes it names and no more than the font has: format 0 codes past the last glyph are left out', () => {
      // Four codes after the format byte and count, for 2 glyphs after .notdef.
      const { table, layout } = encodedBy([0, 4, 10, 20, 30, 40]);
      expect(encodingOf({ table, layout })).toStrictEqual(
        glyphsAt([
          [10, 1],
          [20, 2],
        ]),
      );
    });

    it('leaves out the codes of format 1 ranges past the last glyph, and ranges that follow them', () => {
      // A range of 256 codes from 10 and a second range from 50.
      const { table, layout } = encodedBy([1, 2, 10, 255, 50, 0]);
      expect(encodingOf({ table, layout })).toStrictEqual(
        glyphsAt([
          [10, 1],
          [11, 2],
        ]),
      );
    });

    it('stops a format 1 range at code 255 without giving the glyphs it would give the codes after it to the next range', () => {
      // Codes 250 to 255 take glyphs 1 to 6, the range goes on to count 10 and is cut, and the next range's first code takes glyph 7.
      const { table, layout } = encodedBy([1, 2, 250, 10, 20, 0], 13);
      expect(encodingOf({ table, layout })).toStrictEqual(
        glyphsAt([
          [250, 1],
          [251, 2],
          [252, 3],
          [253, 4],
          [254, 5],
          [255, 6],
          [20, 7],
        ]),
      );
    });

    it('reads an Encoding with no codes', () => {
      expect(encodingOf(encodedBy([0, 0]))).toStrictEqual(glyphsAt([]));
    });
  });

  describe('a damaged Encoding', () => {
    it('refuses an Encoding of fewer than two bytes, at its offset', () => {
      expect(failureOf([0])).toStrictEqual({ reason: 'font-truncated', offset: offsetOf() });
    });

    it.each([
      ['format 2', [2, 0]],
      ['format 3', [3, 0]],
      ['format 2 with supplements', [0x82, 0, 0]],
      ['format 127', [0x7f, 0]],
    ] as const)('refuses %s at its offset', (_, bytes) => {
      expect(failureOf(bytes)).toStrictEqual({ reason: 'font-invalid', offset: offsetOf() });
    });

    it('reads format 0 codes that end with the table and refuses a table a byte short, at the offset', () => {
      expect(encodingOf(encodedBy([0, 3, 10, 20, 30]))).toStrictEqual(
        glyphsAt([
          [10, 1],
          [20, 2],
        ]),
      );
      expect(failureOf([0, 3, 10, 20])).toStrictEqual({ reason: 'font-truncated', offset: offsetOf() });
    });

    it('reads format 1 ranges that end with the table and refuses a table a byte short, at the offset', () => {
      expect(encodingOf(encodedBy([1, 2, 10, 0, 20, 0]))).toStrictEqual(
        glyphsAt([
          [10, 1],
          [20, 2],
        ]),
      );
      expect(failureOf([1, 2, 10, 0, 20])).toStrictEqual({ reason: 'font-truncated', offset: offsetOf() });
    });

    it('reads supplements that end with the table and refuses a table a byte short, at the supplement count', () => {
      // After the 3 bytes of format 0 and one code: 0x80, 1, 10, then a count of 2 and 6 bytes.
      const head = [0x80, 1, 10];
      expect(encodingOf(encodedBy([...head, 2, 0x41, 0, 34, 0x42, 0, 1]))).toStrictEqual(
        glyphsAt([
          [10, 1],
          [0x41, 1],
          [0x42, 2],
        ]),
      );
      expect(failureOf([...head, 2, 0x41, 0, 34, 0x42, 0])).toStrictEqual({ reason: 'font-truncated', offset: offsetOf() + 3 });
    });

    it('refuses supplements with no count byte, at where it should be', () => {
      expect(failureOf([0x80, 0])).toStrictEqual({ reason: 'font-truncated', offset: offsetOf() + 2 });
      expect(failureOf([0x81, 0])).toStrictEqual({ reason: 'font-truncated', offset: offsetOf() + 2 });
    });
  });
});
