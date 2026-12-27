import type { ParseReason } from '../../error/parseError.ts';

import { describe, expect, it } from 'vitest';

import { ParseError } from '../../error/parseError.ts';

import { readPostNames } from './postNames.ts';

const u16 = (...values: ReadonlyArray<number>): Array<number> => values.flatMap(value => [(value >> 8) & 0xff, value & 0xff]);

const u32 = (value: number): Array<number> => [...u16(Math.floor(value / 65_536)), ...u16(value % 65_536)];

// OpenType post: the 32-byte header of a version, with the 28 bytes after it zero, and then the body.
const post = (version: number, body: ReadonlyArray<number>): Uint8Array => Uint8Array.from([...u32(version), ...Array.from({ length: 28 }, () => 0), ...body]);

const VERSION_1 = 0x00_01_00_00;
const VERSION_2 = 0x00_02_00_00;
const VERSION_2_5 = 0x00_02_50_00;
const VERSION_3 = 0x00_03_00_00;

// A Pascal string: its length, then its characters.
const pascal = (text: string): Array<number> => [text.length, ...Array.from(text, character => character.codePointAt(0) ?? 0)];

// A version 2.0 body: numGlyphs, a name index for each glyph, then the strings.
const named = (indexes: ReadonlyArray<number>, strings: ReadonlyArray<string> = []): Array<number> => [
  ...u16(indexes.length, ...indexes),
  ...strings.flatMap(pascal),
];

// A version 2.5 body: numGlyphs, then a signed byte offset for each glyph.
const offsets = (values: ReadonlyArray<number>): Array<number> => [...u16(values.length), ...values.map(value => (value < 0 ? value + 256 : value))];

interface Failure {
  readonly reason: ParseReason | undefined;
  readonly offset: number;
}

const failure = (table: Uint8Array, glyphCount: number): Failure => {
  try {
    readPostNames(table, glyphCount);
  } catch (error) {
    if (error instanceof ParseError) {
      return { reason: error.reason, offset: error.offset };
    }
    throw error;
  }
  throw new Error('the table was accepted');
};

describe('readPostNames', () => {
  describe('version 1.0', () => {
    it('names glyphs 0 to 257 in the Macintosh standard order', () => {
      const names = readPostNames(post(VERSION_1, []), 258);
      expect(names.size).toBe(258);
      expect([
        names.get('.notdef'),
        names.get('.null'),
        names.get('nonmarkingreturn'),
        names.get('space'),
        names.get('A'),
        names.get('a'),
        names.get('zero'),
        names.get('Adieresis'),
        names.get('Ccedilla'),
        names.get('dcroat'),
        names.get('ccaron'),
      ]).toStrictEqual([0, 1, 2, 3, 36, 68, 19, 98, 100, 257, 256]);
    });

    it('names no glyph past its glyph count, and none past 257', () => {
      const few = readPostNames(post(VERSION_1, []), 5);
      expect([...few]).toStrictEqual([
        ['.notdef', 0],
        ['.null', 1],
        ['nonmarkingreturn', 2],
        ['space', 3],
        ['exclam', 4],
      ]);
      expect(readPostNames(post(VERSION_1, []), 257).has('dcroat')).toBe(false);
      expect(readPostNames(post(VERSION_1, []), 258).get('dcroat')).toBe(257);
      expect(readPostNames(post(VERSION_1, []), 400).size).toBe(258);
      expect(readPostNames(post(VERSION_1, []), 0).size).toBe(0);
    });
  });

  describe('version 2.0', () => {
    // Glyph 0 .notdef, 1 A, 2 foo, 3 space, 4 bar, 5 A again, 6 foo again, 7 dcroat, 8 a string "space" of its own.
    const MIXED = post(VERSION_2, named([0, 36, 258, 3, 259, 36, 260, 257, 261], ['foo', 'bar', 'foo', 'space']));

    it('names a glyph by a Macintosh standard index or by a Pascal string of its own, the first glyph winning a duplicate name', () => {
      expect([...readPostNames(MIXED, 9)]).toStrictEqual([
        ['.notdef', 0],
        ['A', 1],
        ['foo', 2],
        ['space', 3],
        ['bar', 4],
        ['dcroat', 7],
      ]);
    });

    it('names only the first glyphs of a font that has fewer glyphs than the table declares, and only the declared glyphs of one that has more', () => {
      expect([...readPostNames(MIXED, 3)]).toStrictEqual([
        ['.notdef', 0],
        ['A', 1],
        ['foo', 2],
      ]);
      expect(readPostNames(MIXED, 100)).toStrictEqual(readPostNames(MIXED, 9));
    });

    it('reads the first string at index 258 and the last at 258 plus the string count less one', () => {
      expect([...readPostNames(post(VERSION_2, named([258, 259, 260], ['x', 'yy', 'zzz'])), 3)]).toStrictEqual([
        ['x', 0],
        ['yy', 1],
        ['zzz', 2],
      ]);
    });

    it('reads a string name byte by byte as a character', () => {
      expect([...readPostNames(post(VERSION_2, [...u16(1, 258), 3, 0x61, 0xe9, 0x7a]), 1)]).toStrictEqual([['aéz', 0]]);
    });

    it('leaves a glyph whose index names no string without a name, and names the others', () => {
      // Three strings follow, so 261 names none and 260 the last.
      expect([...readPostNames(post(VERSION_2, named([0, 261, 36, 65_535, 260], ['a', 'b', 'c'])), 5)]).toStrictEqual([
        ['.notdef', 0],
        ['A', 2],
        ['c', 4],
      ]);
    });

    it('reads the strings no further than the last one a glyph names, and each once however many glyphs name it', () => {
      // Of the strings foo, bar, baz and many empty ones, the 60 glyphs name bar alone.
      const strings = 34 + 2 * 60;
      const table = post(VERSION_2, [
        ...named(
          Array.from({ length: 60 }, () => 259),
          ['foo', 'bar', 'baz'],
        ),
        ...Array.from({ length: 5000 }, () => 0),
      ]);
      const read: Array<number | readonly [number, number]> = [];
      const counted = new Proxy(table, {
        get(target, property): number | ((start: number, end: number) => Uint8Array) | undefined {
          if (property === 'subarray') {
            return (start: number, end: number): Uint8Array => {
              read.push([start, end]);
              return target.subarray(start, end);
            };
          }
          if (property === 'length') {
            return target.length;
          }
          const offset = Number(property);
          if (offset >= strings) {
            read.push(offset);
          }
          return target[offset];
        },
      });
      expect([...readPostNames(counted, 60)]).toStrictEqual([['bar', 0]]);
      // The lengths of foo and bar, then bar with its length again.
      expect(read).toStrictEqual([strings, strings + 4, strings + 4, [strings + 5, strings + 8]]);
    });

    it('accepts indexes that fit the table exactly and refuses ones that do not', () => {
      expect(readPostNames(post(VERSION_2, named([0, 3])), 2).size).toBe(2);
      // numGlyphs of 3 needs 6 bytes of indexes: 4 or 5 are too few and 6 fit.
      expect(failure(post(VERSION_2, [...u16(3, 0, 3)]), 3)).toStrictEqual({ reason: 'font-truncated', offset: 34 });
      expect(failure(post(VERSION_2, [...u16(3, 0, 3), 0]), 3)).toStrictEqual({ reason: 'font-truncated', offset: 34 });
      expect(readPostNames(post(VERSION_2, [...u16(3, 0, 3, 36)]), 3).size).toBe(3);
    });

    it('names a glyph by a string that ends at the end of the table, and by none that ends a byte later', () => {
      const indexes = named([258, 259]).slice(0, 6);
      expect([...readPostNames(post(VERSION_2, [...indexes, ...pascal('ab'), 3, 0x63, 0x64, 0x65]), 2)]).toStrictEqual([
        ['ab', 0],
        ['cde', 1],
      ]);
      expect([...readPostNames(post(VERSION_2, [...indexes, ...pascal('ab'), 3, 0x63, 0x64]), 2)]).toStrictEqual([['ab', 0]]);
    });

    it('keeps the names read before a stray byte at the end of the table', () => {
      expect([...readPostNames(post(VERSION_2, [...named([0, 258, 259], ['foo', 'bar']), 9]), 3)]).toStrictEqual([
        ['.notdef', 0],
        ['foo', 1],
        ['bar', 2],
      ]);
    });

    it('refuses a table cut off inside its header or its count', () => {
      expect(() => readPostNames(post(VERSION_2, []), 1)).toThrow(ParseError);
      expect(() => readPostNames(post(VERSION_2, []), 1)).toThrow(expect.objectContaining({ offset: 32 }));
      expect(() => readPostNames(post(VERSION_2, [0]), 1)).toThrow(expect.objectContaining({ offset: 33 }));
      expect(() => readPostNames(Uint8Array.from([0, 2, 0]), 1)).toThrow(expect.objectContaining({ offset: 3 }));
    });
  });

  describe('version 2.5', () => {
    it('names each glyph by its index plus a signed byte offset, the first glyph winning a duplicate name', () => {
      // Glyph 0 → 0, 1 → 3, 2 → 1, 3 → 36, 4 → 3 again; 255 as a signed byte is −1.
      expect([...readPostNames(post(VERSION_2_5, offsets([0, 2, -1, 33, -1])), 5)]).toStrictEqual([
        ['.notdef', 0],
        ['space', 1],
        ['.null', 2],
        ['A', 3],
      ]);
    });

    it('reads the byte 0x80 as −128 and the byte 0x7f as 127', () => {
      // Glyph i → i + 100 for the glyphs 0 to 149, so that no two glyphs share a name; glyph 130 → 257 and glyph 150 → 22.
      const values = Array.from({ length: 151 }, () => 100);
      values[130] = 127;
      values[150] = -128;
      const table = post(VERSION_2_5, offsets(values));
      expect(table.at(-1)).toBe(0x80);
      expect(table.at(-21)).toBe(0x7f);
      const names = readPostNames(table, 151);
      expect(names.size).toBe(151);
      expect([names.get('Ccedilla'), names.get('three'), names.get('dcroat')]).toStrictEqual([0, 150, 130]);
    });

    it('names no glyph past the glyph count or past the declared count', () => {
      expect(readPostNames(post(VERSION_2_5, offsets([0, 0, 0, 0])), 2).size).toBe(2);
      expect(readPostNames(post(VERSION_2_5, offsets([0, 0])), 4).size).toBe(2);
    });

    it('names a glyph by the index 257 and by neither 258 nor −1, and names the others', () => {
      expect(readPostNames(post(VERSION_2_5, offsets(Array.from({ length: 258 }, () => 0))), 258).get('dcroat')).toBe(257);
      expect(readPostNames(post(VERSION_2_5, offsets(Array.from({ length: 259 }, () => 0))), 259).size).toBe(258);
      expect([...readPostNames(post(VERSION_2_5, offsets([-1, 2, -3])), 3)]).toStrictEqual([['space', 1]]);
      expect([...readPostNames(post(VERSION_2_5, offsets([1, -1])), 2)]).toStrictEqual([
        ['.null', 0],
        ['.notdef', 1],
      ]);
    });

    it('refuses an offset past the end of the table', () => {
      expect(() => readPostNames(post(VERSION_2_5, [...u16(4), 0, 0, 0]), 4)).toThrow(ParseError);
      expect(() => readPostNames(post(VERSION_2_5, [...u16(4), 0, 0, 0]), 4)).toThrow(expect.objectContaining({ offset: 37 }));
      expect(readPostNames(post(VERSION_2_5, [...u16(4), 0, 0, 0]), 3).size).toBe(3);
    });
  });

  describe('other versions', () => {
    it.each([
      ['3.0', VERSION_3],
      ['4.0', 0x00_04_00_00],
    ])('names no glyph in version %s, whatever follows the header', (_, version) => {
      expect(readPostNames(post(version, named([0, 36])), 2).size).toBe(0);
      expect(readPostNames(post(version, []), 2).size).toBe(0);
    });

    it('refuses a table without a version', () => {
      expect(() => readPostNames(new Uint8Array(0), 1)).toThrow(ParseError);
      expect(() => readPostNames(new Uint8Array(0), 1)).toThrow(expect.objectContaining({ offset: 0 }));
    });
  });
});
