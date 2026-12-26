import type { ParseReason } from '../../error/parseError.ts';
import type { SyntheticCffOptions } from '../../testing/syntheticCff.ts';
import type { SyntheticFontOptions } from '../../testing/syntheticTrueType.ts';
import type { OpenTypeVerticalMetrics } from './fontMetrics.ts';
import type { OpenTypeFont } from './parseOpenTypeFont.ts';

import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { InvalidArgumentError } from '../../error/invalidArgumentError.ts';
import { ParseError } from '../../error/parseError.ts';
import { UnsupportedFeatureError } from '../../error/unsupportedFeatureError.ts';
import { charstringAt, charstringPowerOfTwo, dictNumber, syntheticCff, syntheticCffTable } from '../../testing/syntheticCff.ts';
import { syntheticCollection } from '../../testing/syntheticCollection.ts';
import { i16, syntheticFontTables, syntheticSfnt, syntheticTrueType } from '../../testing/syntheticTrueType.ts';
import { woffFile } from '../testing/woffFile.ts';
import { findTable } from '../trueType/sfnt.ts';

import { parseOpenTypeFont } from './parseOpenTypeFont.ts';

// Glyph advances that differ from glyph to glyph, so that a lookup off by one glyph or a sum that drops one gives another width.
const OPTIONS: SyntheticFontOptions = {
  name: 'PdfwrightTest-Bold',
  familyName: 'Pdfwright Test',
  unitsPerEm: 2048,
  glyphs: [
    { advance: 1000, box: [100, 0, 900, 1400] },
    { advance: 1200, box: [0, -400, 1200, 1600] },
    { advance: 900, box: [50, 0, 850, 1300] },
    { advance: 500 },
    { advance: 1700, box: [-30, -10, 1650, 1500] },
    { advance: 1300, box: [0, 0, 1300, 1300] },
  ],
  characters: [
    [0x41, 1],
    [0x42, 2],
    [0x20, 3],
    [0x6f_22, 4],
    [0x2_0b_9f, 5],
    [0x1_f6_00, 5],
  ],
  variations: [{ selector: 0xfe_00, defaults: [0x42], glyphs: [[0x41, 4]] }],
  ascender: 1800,
  descender: -500,
  lineGap: 90,
  os2: {
    typoAscender: 1600,
    typoDescender: -450,
    typoLineGap: 200,
    winAscent: 1900,
    winDescent: 600,
    weightClass: 700,
    xHeight: 1050,
    capHeight: 1450,
    fsType: 0x08,
  },
  post: { italicAngle: -12.5, fixedPitch: false },
};

const FONT = syntheticTrueType(OPTIONS);

const read16 = (data: Uint8Array, offset: number): number => (data[offset] ?? 0) * 256 + (data[offset + 1] ?? 0);
const read32 = (data: Uint8Array, offset: number): number => read16(data, offset) * 65_536 + read16(data, offset + 2);
const u16 = (value: number): Array<number> => [Math.floor(value / 256) % 256, value % 256];
const u32 = (value: number): Array<number> => [...u16(Math.floor(value / 65_536)), ...u16(value % 65_536)];
const words = (...values: ReadonlyArray<number>): Array<number> => values.flatMap(value => u16(value));

// The font with a big-endian field of one table replaced, found through the table directory.
const withField = (font: Uint8Array, tag: string, offset: number, value: number, width: 1 | 2 | 4 = 2): Uint8Array => {
  const copy = font.slice();
  for (let index = 0; index < read16(font, 4); index++) {
    const record = 12 + 16 * index;
    if (String.fromCodePoint(...font.subarray(record, record + 4)) === tag) {
      const at = read32(font, record + 8) + offset;
      for (let byte = 0; byte < width; byte++) {
        copy[at + byte] = Math.floor((value < 0 ? value + 256 ** width : value) / 256 ** (width - 1 - byte)) % 256;
      }
      return copy;
    }
  }
  throw new Error(`the font has no ${tag} table`);
};

// The font with one table's length in the directory replaced.
const withLength = (font: Uint8Array, tag: string, length: number): Uint8Array => {
  const copy = font.slice();
  for (let index = 0; index < read16(font, 4); index++) {
    const record = 12 + 16 * index;
    if (String.fromCodePoint(...font.subarray(record, record + 4)) === tag) {
      copy.set(u32(length), record + 12);
      return copy;
    }
  }
  throw new Error(`the font has no ${tag} table`);
};

// The font with one table's bytes replaced, rebuilt with its tables in directory order and checksums of 0.
const withTable = (font: Uint8Array, tag: string, data: ReadonlyArray<number>): Uint8Array => {
  const count = read16(font, 4);
  const tables = Array.from({ length: count }, (_, index) => {
    const record = 12 + 16 * index;
    const name = String.fromCodePoint(...font.subarray(record, record + 4));
    return [
      name,
      name === tag ? Uint8Array.from(data) : font.subarray(read32(font, record + 8), read32(font, record + 8) + read32(font, record + 12)),
    ] as const;
  });
  const bytes: Array<number> = [...font.subarray(0, 12)];
  let offset = 12 + 16 * count;
  for (const [name, table] of tables) {
    bytes.push(...Array.from(name, character => character.codePointAt(0) ?? 0), ...u32(0), ...u32(offset), ...u32(table.length));
    offset += table.length + ((4 - (table.length % 4)) % 4);
  }
  for (const [, table] of tables) {
    bytes.push(...table, ...Array.from({ length: (4 - (table.length % 4)) % 4 }, () => 0));
  }
  return Uint8Array.from(bytes);
};

// A name table of format 0 holding these records: platform, encoding, language, name ID and the string's bytes.
const nameTable = (records: ReadonlyArray<readonly [number, number, number, number, ReadonlyArray<number>]>): Array<number> => {
  const strings: Array<number> = [];
  const directory = records.flatMap(([platform, encoding, language, id, bytes]) => {
    const fields = [...u16(platform), ...u16(encoding), ...u16(language), ...u16(id), ...u16(bytes.length), ...u16(strings.length)];
    strings.push(...bytes);
    return fields;
  });
  return [...u16(0), ...u16(records.length), ...u16(6 + 12 * records.length), ...directory, ...strings];
};

// The font-wide values of OPTIONS with these OS/2 fields changed.
const os2Fields = (os2: SyntheticFontOptions['os2']) => {
  const font = parseOpenTypeFont(syntheticTrueType({ ...OPTIONS, os2: { ...OPTIONS.os2, ...os2 } }));
  return [font.lineMetrics.typo, font.lineMetrics.win, font.xHeight, font.capHeight, font.weightClass];
};

const embeddingOf = (fsType: number, version = 4) => parseOpenTypeFont(syntheticTrueType({ ...OPTIONS, os2: { ...OPTIONS.os2, fsType, version } })).embedding;

const unitsPerEmOf = (value: number): number => parseOpenTypeFont(withField(FONT, 'head', 18, value)).unitsPerEm;

// Bytes whose slice returns a view of the same memory, as a Node.js Buffer's does.
class AliasingBytes extends Uint8Array {
  override slice(start?: number, end?: number): Uint8Array<ArrayBuffer> {
    return this.subarray(start, end);
  }
}

const utf16 = (text: string): Array<number> =>
  Array.from(text, character => [Math.floor((character.codePointAt(0) ?? 0) / 256), (character.codePointAt(0) ?? 0) % 256]).flat();
const ascii = (text: string): Array<number> => Array.from(text, character => character.codePointAt(0) ?? 0);

// The reason and offset of the ParseError a run throws; any other outcome fails the test.
const parseFailure = (run: () => void): readonly [ParseReason | undefined, number] => {
  try {
    run();
  } catch (error) {
    if (error instanceof ParseError) {
      return [error.reason, error.offset];
    }
    throw error;
  }
  throw new Error('the run did not throw');
};

// Reads of the input's bytes, counted through a Proxy that allows only indexed reads, length and subarray, which return counted views too.
const countReads = (input: Uint8Array) => {
  let reads = 0;
  const counted = (data: Uint8Array): Uint8Array =>
    new Proxy(data, {
      get(target, property): number | Uint8Array['subarray'] | undefined {
        if (property === 'subarray') {
          return (start?: number, end?: number): Uint8Array => counted(target.subarray(start, end));
        }
        if (property === 'length') {
          return target.length;
        }
        if (typeof property === 'string' && /^\d+$/u.test(property)) {
          reads++;
          return target[Number(property)];
        }
        throw new Error(`unexpected font byte access: ${String(property)}`);
      },
    });
  return { data: counted(input), reads: () => reads };
};

describe('TrueType font handles', () => {
  it('reports the font-wide values of each table', () => {
    const font = parseOpenTypeFont(FONT);
    expect({
      format: font.format,
      unitsPerEm: font.unitsPerEm,
      glyphCount: font.glyphCount,
      ascent: font.ascent,
      descent: font.descent,
      lineGap: font.lineGap,
      lineMetrics: font.lineMetrics,
      bbox: font.bbox,
      italicAngle: font.italicAngle,
      isFixedPitch: font.isFixedPitch,
      weightClass: font.weightClass,
      xHeight: font.xHeight,
      capHeight: font.capHeight,
      postScriptName: font.postScriptName,
      familyName: font.familyName,
      embedding: font.embedding,
      tableTags: font.tableTags,
    }).toStrictEqual({
      format: 'sfnt',
      unitsPerEm: 2048,
      glyphCount: 6,
      ascent: 1800,
      descent: -500,
      lineGap: 90,
      lineMetrics: {
        source: 'hhea',
        hhea: { ascender: 1800, descender: -500, lineGap: 90 },
        typo: { ascender: 1600, descender: -450, lineGap: 200 },
        win: { ascent: 1900, descent: 600 },
        useTypoMetrics: false,
      },
      bbox: [-30, -400, 1650, 1600],
      italicAngle: -12.5,
      isFixedPitch: false,
      weightClass: 700,
      xHeight: 1050,
      capHeight: 1450,
      postScriptName: 'PdfwrightTest-Bold',
      familyName: 'Pdfwright Test',
      embedding: { fsType: 8, permission: 'editable', noSubsetting: false, bitmapOnly: false },
      tableTags: ['OS/2', 'cmap', 'glyf', 'head', 'hhea', 'hmtx', 'loca', 'maxp', 'name', 'post', 'vhea', 'vmtx'],
    });
    expect([Object.isFrozen(font), Object.isFrozen(font.lineMetrics), Object.isFrozen(font.bbox), Object.isFrozen(font.tableTags)]).toStrictEqual([
      true,
      true,
      true,
      true,
    ]);
  });

  it('maps code points through the Unicode cmap, astral ones included', () => {
    const font = parseOpenTypeFont(FONT);
    const codePoints = [0x41, 0x42, 0x20, 0x6f_22, 0x2_0b_9f, 0x43, 0xb_0b_9f, 0x1_f6_00, -1, 0.5, 0x11_00_00];
    expect(codePoints.map(codePoint => [font.glyphId(codePoint), font.hasGlyph(codePoint)])).toStrictEqual([
      [1, true],
      [2, true],
      [3, true],
      [4, true],
      [5, true],
      [0, false],
      [0, false],
      [5, true],
      [0, false],
      [0, false],
      [0, false],
    ]);
  });

  it('maps a code point the cmap sends past numGlyphs to glyph 0', () => {
    // maxp lowered to 5 glyphs leaves glyph 5, which two characters map to, outside the font.
    const font = parseOpenTypeFont(
      withField(
        syntheticTrueType({
          ...OPTIONS,
          longMetrics: 5,
          glyphs: OPTIONS.glyphs.map((glyph, index) => (index === 5 ? { ...glyph, advance: 1700 } : glyph)),
          omit: ['vhea', 'vmtx'],
        }),
        'maxp',
        4,
        5,
      ),
    );
    expect([font.glyphCount, font.glyphId(0x2_0b_9f), font.glyphId(0x6f_22)]).toStrictEqual([5, 0, 4]);
  });

  it('gives each glyph its advance, and glyphs past numberOfHMetrics the last one listed', () => {
    const glyphs = [{ advance: 700 }, { advance: 300 }, { advance: 900 }, { advance: 900 }, { advance: 900 }];
    const font = parseOpenTypeFont(syntheticTrueType({ name: 'Metrics', glyphs, characters: [[0x41, 1]], longMetrics: 3 }));
    expect([0, 1, 2, 3, 4].map(glyph => font.advanceWidth(glyph))).toStrictEqual([700, 300, 900, 900, 900]);
    expect(Array.from({ length: 6 }, (_, glyph) => parseOpenTypeFont(FONT).advanceWidth(glyph))).toStrictEqual([1000, 1200, 900, 500, 1700, 1300]);
    for (const glyph of [-1, 5, 1.5, Number.NaN]) {
      expect(() => font.advanceWidth(glyph)).toThrow(InvalidArgumentError);
      expect(() => font.advanceWidth(glyph)).toThrow(expect.objectContaining({ reason: 'glyph-id' }));
    }
  });

  it('measures a string by code point at a font size', () => {
    const font = parseOpenTypeFont(FONT);
    // U+20B9F is two UTF-16 code units and one glyph of advance 1300; U+0043 is unmapped and takes .notdef's 1000.
    expect(font.textWidth('A\u{20B9F}C 漢', 2048)).toBe(1200 + 1300 + 1000 + 500 + 1700);
    expect(font.textWidth('A\u{20B9F}', 10)).toBe(((1200 + 1300) / 2048) * 10);
    // The units are scaled to the em before the size, so a width that fits a double is finite.
    expect(font.textWidth('A', 1e308)).toBe((1200 / 2048) * 1e308);
    expect([font.textWidth('', 12), font.textWidth('AB', 0)]).toStrictEqual([0, 0]);
    // An unpaired surrogate is one unmapped code point.
    expect(font.textWidth('\uD842A', 2048)).toBe(1000 + 1200);
    for (const size of [-1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => font.textWidth('A', size)).toThrow(InvalidArgumentError);
    }
  });

  it('gives an unmapped default-ignorable character no advance, with or without marks in the text', () => {
    // U+2060 is mapped here to glyph 3 (500) and keeps its advance; U+0043 is unmapped but not default-ignorable and takes .notdef's 1000.
    const font = parseOpenTypeFont(syntheticTrueType({ ...OPTIONS, characters: [...OPTIONS.characters, [0x20_60, 3]] }));
    expect(['​', '‍', '﻿', '­', '\u{E0001}'].map(ignorable => font.textWidth(`A${ignorable}B`, 2048))).toStrictEqual([2100, 2100, 2100, 2100, 2100]);
    expect([font.textWidth('A⁠B', 2048), font.textWidth('A​C‍B', 2048)]).toStrictEqual([2600, 3100]);
    // U+0301 is an unmapped attached mark, measured as .notdef with marks: 'leave'; the ignorable inside its cluster and the one in a cluster of its own add nothing.
    expect([font.textWidth('A‍́B', 2048, { marks: 'leave' }), font.textWidth('Á​B', 2048, { marks: 'leave' })]).toStrictEqual([3100, 3100]);
    expect(font.textWidth('A‍́B', 2048)).toBe(2100);
  });

  it('measures an unpaired surrogate using glyph zero even when the font maps it', () => {
    const font = parseOpenTypeFont(
      syntheticTrueType({
        name: 'Surrogate-Width',
        glyphs: [{ advance: 500 }, { advance: 700 }, { advance: 900 }],
        characters: [[0xd8_00, 1]],
        variations: [{ selector: 0xfe_0f, defaults: [], glyphs: [[0xd8_00, 2]] }],
      }),
    );
    expect(font.glyphId(0xd8_00)).toBe(1);
    expect([font.textWidth('\uD800', 1000), font.textWidth('\uD800\uFE0F', 1000)]).toStrictEqual([500, 500]);
  });

  it('measures a variation sequence by the glyph format 14 gives it', () => {
    const font = parseOpenTypeFont(FONT);
    // A + VS1 is listed with glyph 4 (1700); B + VS1 is a default sequence and keeps glyph 2 (900); a selector the font does not list, or one with no base, adds nothing.
    expect([
      font.textWidth('A︀', 2048),
      font.textWidth('B︀', 2048),
      font.textWidth('A︁', 2048),
      font.textWidth('︀A', 2048),
      font.textWidth('A︀︀', 2048),
    ]).toStrictEqual([1700, 900, 1200, 1200, 1700]);
    expect(font.textWidth('A\u{E0100}', 2048)).toBe(1200);
  });

  it('treats the Mongolian free variation selectors as variation selectors', () => {
    // U+1820 is glyph 2 (900); with FVS1 it is glyph 1 (1200). FVS1 itself maps to glyph 3 (500) and still adds nothing.
    const font = parseOpenTypeFont(
      syntheticTrueType({
        ...OPTIONS,
        characters: [...OPTIONS.characters, [0x18_20, 2], [0x18_0b, 3]],
        variations: [{ selector: 0x18_0b, defaults: [], glyphs: [[0x18_20, 1]] }],
      }),
    );
    expect([
      font.textWidth('\u1820', 2048),
      font.textWidth('\u1820\u180B', 2048),
      font.textWidth('\u1820\u180C', 2048),
      font.textWidth('\u1820\u180F', 2048),
    ]).toStrictEqual([900, 1200, 900, 900]);
  });

  it('chooses the line metrics the OS/2 table selects', () => {
    const metrics = (options: Partial<SyntheticFontOptions>): readonly [number, number, number, string] => {
      const font = parseOpenTypeFont(syntheticTrueType({ ...OPTIONS, ...options }));
      return [font.ascent, font.descent, font.lineGap, font.lineMetrics.source];
    };
    const os2 = OPTIONS.os2 ?? {};
    expect([
      metrics({ os2: { ...os2, version: 4, fsSelection: 0x40 } }),
      metrics({ os2: { ...os2, version: 4, fsSelection: 0xc0 } }),
      metrics({ os2: { ...os2, version: 5, fsSelection: 0xc0 } }),
      // fsSelection bit 7 is reserved before version 4, and its readers ignore it.
      metrics({ os2: { ...os2, version: 3, fsSelection: 0xc0 } }),
      metrics({ os2: { ...os2, version: 4, fsSelection: 0xc0, typoAscender: 0, typoDescender: 0 } }),
      metrics({ ascender: 0, descender: 0 }),
      metrics({ ascender: 0, descender: -1 }),
      metrics({ ascender: 0, descender: 0, os2: { ...os2, typoAscender: 0, typoDescender: 0 } }),
      metrics({ omit: ['OS/2'] }),
      metrics({ ascender: 0, descender: 0, omit: ['OS/2'] }),
    ]).toStrictEqual([
      [1800, -500, 90, 'hhea'],
      [1600, -450, 200, 'typo'],
      [1600, -450, 200, 'typo'],
      [1800, -500, 90, 'hhea'],
      [0, 0, 200, 'typo'],
      [1600, -450, 200, 'typo'],
      [0, -1, 90, 'hhea'],
      [1900, -600, 0, 'win'],
      [1800, -500, 90, 'hhea'],
      [0, 0, 90, 'hhea'],
    ]);
  });

  it('reads the OS/2 fields each table version and length holds', () => {
    const typo = { ascender: 1600, descender: -450, lineGap: 200 };
    const win = { ascent: 1900, descent: 600 };
    // A legacy version 0 table may stop at usLastCharIndex (68 bytes); every other version holds all its fields: 86 bytes for version 1, 96 for 2 to 4 and 100 for 5.
    expect([
      os2Fields({ version: 0, length: 68 }),
      os2Fields({ version: 0, length: 77 }),
      os2Fields({ version: 0 }),
      os2Fields({ version: 1 }),
      os2Fields({ version: 2 }),
      os2Fields({ version: 4 }),
      os2Fields({ version: 5 }),
    ]).toStrictEqual([
      [undefined, undefined, undefined, undefined, 700],
      [undefined, undefined, undefined, undefined, 700],
      [typo, win, undefined, undefined, 700],
      [typo, win, undefined, undefined, 700],
      [typo, win, 1050, 1450, 700],
      [typo, win, 1050, 1450, 700],
      [typo, win, 1050, 1450, 700],
    ]);
    expect([
      parseFailure(() => os2Fields({ version: 0, length: 67 })),
      parseFailure(() => os2Fields({ version: 1, length: 85 })),
      parseFailure(() => os2Fields({ version: 2, length: 95 })),
      parseFailure(() => os2Fields({ version: 4, length: 68 })),
      parseFailure(() => os2Fields({ version: 5, length: 99 })),
    ]).toStrictEqual([
      ['font-truncated', 67],
      ['font-truncated', 85],
      ['font-truncated', 95],
      ['font-truncated', 68],
      ['font-truncated', 99],
    ]);
  });

  it('reads xHeight and capHeight only from a version 2 or later OS/2 table', () => {
    // A version 2 table relabelled version 1 still holds the fields, which version 1 does not define.
    const font = parseOpenTypeFont(withField(syntheticTrueType({ ...OPTIONS, os2: { ...OPTIONS.os2, version: 2 } }), 'OS/2', 0, 1));
    expect([font.xHeight, font.capHeight, font.weightClass]).toStrictEqual([undefined, undefined, 700]);
  });

  it('prefers the Windows English name record, then any UTF-16 Windows record, then Unicode, then ASCII Macintosh Roman', () => {
    const names = (records: Parameters<typeof nameTable>[0]) => {
      const font = parseOpenTypeFont(withTable(FONT, 'name', nameTable(records)));
      return [font.familyName, font.postScriptName];
    };
    const mac = [1, 0, 0, 1, ascii('Mac Family')] as const;
    const unicode = [0, 3, 0, 1, utf16('Unicode Family')] as const;
    const japanese = [3, 1, 0x4_11, 1, utf16('日本語ファミリー')] as const;
    const english = [3, 1, 0x4_09, 1, utf16('English Family')] as const;
    const postScript = [3, 1, 0x4_11, 6, utf16('Pdfwright-Regular')] as const;
    expect([
      names([mac, unicode, japanese, english, postScript]),
      names([english, japanese, unicode, mac]),
      names([mac, unicode, japanese]),
      names([mac, unicode]),
      names([mac]),
      names([[1, 0, 0, 1, [0x4d, 0x8a]]]),
      names([[3, 1, 0x4_09, 1, [0, 0x41, 0]], mac]),
      names([[1, 1, 0, 1, ascii('Japanese Mac')]]),
      // The name chapter stores Windows encodings 3, 4 and 5 in code pages 936, 950 and 949, and every other Windows encoding in UTF-16BE.
      names([[3, 2, 0x4_11, 1, utf16('Shift JIS Family')], mac]),
      names([[3, 6, 0x4_12, 1, utf16('Johab Family')], mac]),
      names([[3, 3, 0x8_04, 1, [0xc4, 0xe3]], mac]),
      names([[3, 4, 0x4_04, 1, [0xa4, 0xa4]], mac]),
      names([[3, 5, 0x4_12, 1, [0xb0, 0xa1]], mac]),
      names([]),
    ]).toStrictEqual([
      ['English Family', 'Pdfwright-Regular'],
      ['English Family', undefined],
      ['日本語ファミリー', undefined],
      ['Unicode Family', undefined],
      ['Mac Family', undefined],
      [undefined, undefined],
      ['Mac Family', undefined],
      [undefined, undefined],
      ['Shift JIS Family', undefined],
      ['Johab Family', undefined],
      ['Mac Family', undefined],
      ['Mac Family', undefined],
      ['Mac Family', undefined],
      [undefined, undefined],
    ]);
    const cut = nameTable([[3, 1, 0x4_09, 1, utf16('Cut')]]).slice(0, -1);
    expect(parseFailure(() => parseOpenTypeFont(withTable(FONT, 'name', cut)))).toStrictEqual(['font-truncated', 16]);
    expect(parseFailure(() => parseOpenTypeFont(withTable(FONT, 'name', nameTable([english]).slice(0, 17))))).toStrictEqual(['font-truncated', 17]);
  });

  it('decodes at most one name record of each preference, so repeated unreadable records cost no more than the table', () => {
    // 1000 Macintosh family records share one 1000-byte string whose last byte is not ASCII.
    const string = [...Array.from({ length: 999 }, () => 0x41), 0x80];
    const records = Array.from({ length: 1000 }, () => words(1, 0, 0, 1, string.length, 0)).flat();
    const font = withTable(FONT, 'name', [...words(0, 1000, 6 + 12 * 1000), ...records, ...string]);
    const counted = countReads(font);
    const handle = parseOpenTypeFont(counted.data, { copyInput: false });
    expect(handle.familyName).toBeUndefined();
    expect(counted.reads()).toBeLessThanOrEqual(2 * font.length);
  });

  it('reports the embedding permission of fsType without enforcing it', () => {
    expect([
      embeddingOf(0),
      embeddingOf(0x2),
      embeddingOf(0x4),
      embeddingOf(0x8),
      embeddingOf(0xc),
      embeddingOf(0x6),
      embeddingOf(0x3_04),
      embeddingOf(0x3_04, 1),
      embeddingOf(0x3_04, 2),
    ]).toStrictEqual([
      { fsType: 0, permission: 'installable', noSubsetting: false, bitmapOnly: false },
      { fsType: 2, permission: 'restricted', noSubsetting: false, bitmapOnly: false },
      { fsType: 4, permission: 'preview-and-print', noSubsetting: false, bitmapOnly: false },
      { fsType: 8, permission: 'editable', noSubsetting: false, bitmapOnly: false },
      { fsType: 12, permission: 'editable', noSubsetting: false, bitmapOnly: false },
      { fsType: 6, permission: 'preview-and-print', noSubsetting: false, bitmapOnly: false },
      { fsType: 0x3_04, permission: 'preview-and-print', noSubsetting: true, bitmapOnly: true },
      { fsType: 0x3_04, permission: 'preview-and-print', noSubsetting: false, bitmapOnly: false },
      { fsType: 0x3_04, permission: 'preview-and-print', noSubsetting: true, bitmapOnly: true },
    ]);
  });

  it('leaves the values of an absent optional table undefined', () => {
    const font = parseOpenTypeFont(syntheticTrueType({ ...OPTIONS, omit: ['OS/2', 'post', 'name'] }));
    expect([
      font.embedding,
      font.weightClass,
      font.xHeight,
      font.lineMetrics.typo,
      font.italicAngle,
      font.isFixedPitch,
      font.postScriptName,
      font.familyName,
      font.tableTags,
    ]).toStrictEqual([
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      ['cmap', 'glyf', 'head', 'hhea', 'hmtx', 'loca', 'maxp', 'vhea', 'vmtx'],
    ]);
    expect(parseOpenTypeFont(syntheticTrueType({ ...OPTIONS, post: { fixedPitch: true } })).isFixedPitch).toBe(true);
  });

  it('names each required table a font lacks', () => {
    for (const tag of ['cmap', 'glyf', 'head', 'hhea', 'hmtx', 'loca', 'maxp'] as const) {
      expect(parseFailure(() => parseOpenTypeFont(syntheticTrueType({ ...OPTIONS, omit: [tag] })))[0]).toBe(`font-missing-${tag}`);
    }
  });

  it('refuses damaged head, maxp and hhea values at their limits', () => {
    expect([unitsPerEmOf(16), unitsPerEmOf(16_384)]).toStrictEqual([16, 16_384]);
    expect(parseFailure(() => unitsPerEmOf(15))).toStrictEqual(['font-invalid', 18]);
    expect(parseFailure(() => unitsPerEmOf(16_385))).toStrictEqual(['font-invalid', 18]);
    expect(parseFailure(() => parseOpenTypeFont(withField(FONT, 'head', 12, 0x5f_0f_3c_f4, 4)))).toStrictEqual(['font-invalid', 12]);
    expect(parseFailure(() => parseOpenTypeFont(withField(FONT, 'head', 50, 2)))).toStrictEqual(['font-invalid', 50]);
    expect(parseFailure(() => parseOpenTypeFont(withLength(FONT, 'head', 53)))).toStrictEqual(['font-truncated', 53]);
    expect(parseFailure(() => parseOpenTypeFont(withField(FONT, 'maxp', 4, 0)))).toStrictEqual(['font-invalid', 4]);
    expect(parseFailure(() => parseOpenTypeFont(withField(FONT, 'hhea', 34, 0)))).toStrictEqual(['font-invalid', 34]);
    expect(parseFailure(() => parseOpenTypeFont(withField(FONT, 'hhea', 34, 7)))).toStrictEqual(['font-invalid', 34]);
    expect(parseFailure(() => parseOpenTypeFont(withLength(FONT, 'hhea', 35)))).toStrictEqual(['font-truncated', 35]);
    // A TrueType font has a version 1.0 maxp of 32 bytes; version 0.5, six bytes long, belongs to CFF fonts.
    expect(parseFailure(() => parseOpenTypeFont(withLength(FONT, 'maxp', 31)))).toStrictEqual(['font-truncated', 31]);
    expect(parseFailure(() => parseOpenTypeFont(withLength(withField(FONT, 'maxp', 0, 0x50_00, 4), 'maxp', 6)))).toStrictEqual(['font-invalid', 0]);
    // Every version of the post header is 32 bytes.
    expect(parseFailure(() => parseOpenTypeFont(withLength(FONT, 'post', 31)))).toStrictEqual(['font-truncated', 31]);
  });

  it('requires hmtx to hold every metric and loca to fit glyf', () => {
    const short = syntheticTrueType({
      ...OPTIONS,
      longMetrics: 5,
      glyphs: OPTIONS.glyphs.map((glyph, index) => (index === 5 ? { ...glyph, advance: 1700 } : glyph)),
    });
    // Five longHorMetric records and one leftSideBearing: 22 bytes.
    expect(parseOpenTypeFont(withLength(short, 'hmtx', 22)).advanceWidth(5)).toBe(1700);
    expect(parseFailure(() => parseOpenTypeFont(withLength(short, 'hmtx', 21)))).toStrictEqual(['font-truncated', 21]);
    // loca holds 7 long offsets; its last one is the glyf length.
    const glyf = (findTable(FONT, 'glyf') ?? new Uint8Array()).length;
    expect(parseFailure(() => parseOpenTypeFont(withLength(FONT, 'loca', 27)))).toStrictEqual(['font-truncated', 27]);
    expect(parseFailure(() => parseOpenTypeFont(withLength(FONT, 'glyf', glyf - 1)))).toStrictEqual(['font-invalid', 24]);
    expect(parseFailure(() => parseOpenTypeFont(withField(FONT, 'loca', 8, 1000, 4)))).toStrictEqual(['font-invalid', 12]);
  });

  it('reads short loca offsets as half the byte offset', () => {
    const long = findTable(FONT, 'loca') ?? new Uint8Array();
    const offsets = Array.from({ length: 7 }, (_, index) => read32(long, 4 * index));
    const shortFont = (last: number): Uint8Array =>
      withTable(withField(FONT, 'head', 50, 0), 'loca', words(...offsets.slice(0, -1).map(offset => offset / 2), last / 2));
    const glyf = offsets.at(-1) ?? 0;
    expect(parseOpenTypeFont(shortFont(glyf)).glyphCount).toBe(6);
    // Two bytes past the glyf table is one short offset unit too far.
    expect(parseFailure(() => parseOpenTypeFont(shortFont(glyf + 2)))).toStrictEqual(['font-invalid', 12]);
  });

  it('refuses a cmap with no Unicode subtable and a damaged one', () => {
    // A font of BMP characters has one cmap subtable, Windows Unicode BMP (3, 1); relabelled Windows Symbol (3, 0), it leaves no Unicode subtable.
    const bmp = syntheticTrueType({ name: 'Bmp', glyphs: OPTIONS.glyphs, characters: [[0x41, 1]] });
    expect(parseOpenTypeFont(bmp).glyphId(0x41)).toBe(1);
    expect(() => parseOpenTypeFont(withField(bmp, 'cmap', 6, 0))).toThrow(expect.objectContaining({ name: 'UnsupportedFeatureError', reason: 'font-cmap' }));
    expect(parseFailure(() => parseOpenTypeFont(withField(bmp, 'cmap', 8, 0xff_ff, 4)))[0]).toBe('font-invalid');
  });

  it('returns a copy of each table and keeps a copy of the input', () => {
    const input = FONT.slice();
    const font = parseOpenTypeFont(input);
    const head = font.table('head');
    head?.fill(0);
    input.fill(0);
    expect([font.table('head'), font.table('glyf'), font.table('CFF ')]).toStrictEqual([findTable(FONT, 'head'), findTable(FONT, 'glyf'), undefined]);
  });

  it('keeps its own copy when the slice of its input returns a view', () => {
    const input = new AliasingBytes(FONT);
    const font = parseOpenTypeFont(input);
    font.table('head')?.fill(0);
    input.fill(0);
    expect([font.table('head'), font.glyphId(0x41), font.unitsPerEm]).toStrictEqual([findTable(FONT, 'head'), 1, 2048]);
    const woff = new AliasingBytes(woffFile(FONT, { compress: [] }));
    const wrapped = parseOpenTypeFont(woff);
    woff.fill(0);
    expect([wrapped.table('head'), wrapped.glyphId(0x41)]).toStrictEqual([findTable(FONT, 'head'), 1]);
    // Without a copy of the input, the handle reads the caller's bytes, but a table it returns is still a copy.
    const shared = parseOpenTypeFont(new AliasingBytes(FONT), { copyInput: false });
    shared.table('head')?.fill(0);
    expect(shared.table('head')).toStrictEqual(findTable(FONT, 'head'));
  });

  it('reads the face of a collection that face selects by index or PostScript name', () => {
    const alternate = syntheticTrueType({
      ...OPTIONS,
      name: 'PdfwrightTest-Alternate',
      familyName: 'Pdfwright Alternate',
      characters: [
        [0x41, 2],
        [0x42, 1],
      ],
    });
    const collection = syntheticCollection([FONT, alternate]);
    const faces = [parseOpenTypeFont(collection, { face: 0 }), parseOpenTypeFont(collection, { face: 'PdfwrightTest-Alternate' })];
    expect(faces.map(font => [font.format, font.postScriptName, font.familyName, font.glyphId(0x41), font.textWidth('A', 2048)])).toStrictEqual([
      ['collection', 'PdfwrightTest-Bold', 'Pdfwright Test', 1, 1200],
      ['collection', 'PdfwrightTest-Alternate', 'Pdfwright Alternate', 2, 900],
    ]);
    expect(() => parseOpenTypeFont(collection)).toThrow(expect.objectContaining({ name: 'InvalidArgumentError', reason: 'font-face-required' }));
    expect(() => parseOpenTypeFont(collection, { face: 2 })).toThrow(expect.objectContaining({ name: 'InvalidArgumentError', reason: 'font-face' }));
    expect(() => parseOpenTypeFont(collection, { face: 1, maxFontFaces: 1 })).toThrow(
      expect.objectContaining({ name: 'ResourceLimitError', reason: 'max-font-faces' }),
    );
    expect(parseOpenTypeFont(FONT, { face: 'PdfwrightTest-Bold' }).format).toBe('sfnt');
  });

  it('refuses limits that are not positive integers', () => {
    for (const options of [
      { maxFontBytes: 0 },
      { maxFontBytes: 1.5 },
      { maxFontTables: 0 },
      { maxFontTables: Number.NaN },
      { maxFontFaces: 0 },
      { maxFontFaces: 2.5 },
      { maxFontNameRecords: 0 },
    ]) {
      expect(() => parseOpenTypeFont(FONT, options)).toThrow(InvalidArgumentError);
    }
  });

  it('decodes the tables once at load, so lookups do not read the font again', () => {
    const counted = countReads(FONT);
    const font = parseOpenTypeFont(counted.data, { copyInput: false });
    const loaded = counted.reads();
    expect(loaded).toBeLessThanOrEqual(2 * FONT.length);
    for (let index = 0; index < 1000; index++) {
      font.textWidth('AB 漢\u{20B9F}A︀', 12);
      font.advanceWidth(index % 6);
      font.glyphId(0x41 + (index % 8));
    }
    expect(counted.reads()).toBe(loaded);
  });

  it('reads two bytes of glyphIdArray per lookup in a format 4 segment that uses it, and nothing else', () => {
    // One (3, 1) subtable: U+0041 to U+0043 through glyphIdArray [1, 2, 4], and the terminal 0xFFFF segment.
    const format4 = [...words(4, 38, 0, 4, 4, 1, 0), ...words(0x43, 0xff_ff, 0), ...words(0x41, 0xff_ff), ...words(0, 1), ...words(4, 0), ...words(1, 2, 4)];
    const font = withTable(FONT, 'cmap', [...words(0, 1, 3, 1), ...u32(12), ...format4]);
    const counted = countReads(font);
    const handle = parseOpenTypeFont(counted.data, { copyInput: false });
    expect([0x41, 0x42, 0x43, 0x44].map(codePoint => handle.glyphId(codePoint))).toStrictEqual([1, 2, 4, 0]);
    const loaded = counted.reads();
    for (let index = 0; index < 1000; index++) {
      handle.glyphId(0x41 + (index % 3));
    }
    expect(counted.reads() - loaded).toBe(2 * 1000);
  });
});

// A FontMatrix's operands as a CFF DICT writes them, followed by the operator 12 7.
const matrixBytes = (matrix: ReadonlyArray<number>): Array<number> => [...matrix.flatMap(dictNumber), 12, 7];

const allVerticalMetrics = (bytes: Uint8Array, face?: number): ReadonlyArray<OpenTypeVerticalMetrics | undefined> => {
  const font = parseOpenTypeFont(bytes, face === undefined ? {} : { face });
  return Array.from({ length: font.glyphCount }, (_, glyph) => font.verticalMetrics(glyph));
};

describe('vertical glyph metrics', () => {
  const options = {
    name: 'VerticalMetrics',
    characters: [[0x41, 1]],
    ascender: 920,
    os2: { typoAscender: 790 },
    glyphs: [
      { advance: 350, vertical: { advance: 40_000, topSideBearing: 21 } },
      { advance: 500, box: [5, -90, 400, 560], vertical: { advance: 1100, topSideBearing: -30 } },
      { advance: 600, box: [0, -500, 480, -30], vertical: { advance: 1100, topSideBearing: 46 } },
      { advance: 750, box: [15, 20, 500, 410], vertical: { advance: 1450, topSideBearing: -12 } },
    ],
  } as const satisfies SyntheticFontOptions;
  const trueType = syntheticTrueType(options);
  const cff = syntheticCff({
    ...options,
    vertical: {
      defaultOriginY: 880,
      origins: [
        [1, -85],
        [3, 0],
      ],
    },
  });

  it('uses a TrueType glyph’s yMax and signed top side bearing for its origin', () => {
    const expected = [
      { advanceHeight: 40_000, topSideBearing: 21, originY: 21 },
      { advanceHeight: 1100, topSideBearing: -30, originY: 530 },
      { advanceHeight: 1100, topSideBearing: 46, originY: 16 },
      { advanceHeight: 1450, topSideBearing: -12, originY: 398 },
    ];
    expect(allVerticalMetrics(trueType)).toStrictEqual(expected);
    const shortLoca = syntheticTrueType({ ...options, shortLoca: true });
    expect(allVerticalMetrics(woffFile(withField(shortLoca, 'vhea', 0, 0x00_01_00_00, 4), { compress: ['vhea', 'vmtx'] }))).toStrictEqual(expected);
  });

  it('returns frozen vertical metrics', () => {
    const metrics = parseOpenTypeFont(trueType).verticalMetrics(1);
    expect(metrics).toStrictEqual({ advanceHeight: 1100, topSideBearing: -30, originY: 530 });
    expect(Object.isFrozen(metrics)).toBe(true);
  });

  it.each([
    [1, [40_000, 40_000, 40_000, 40_000], [...words(40_000, 21), ...i16(-30, 46, -12)]],
    [2, [40_000, 1100, 1100, 1100], [...words(40_000, 21, 1100), ...i16(-30, 46, -12)]],
  ] as const)('reuses the last advance height after %i long metrics', (count, heights, entries) => {
    const bytes = withTable(withField(trueType, 'vhea', 34, count), 'vmtx', entries);
    expect(allVerticalMetrics(bytes)).toStrictEqual([
      { advanceHeight: heights[0], topSideBearing: 21, originY: 21 },
      { advanceHeight: heights[1], topSideBearing: -30, originY: 530 },
      { advanceHeight: heights[2], topSideBearing: 46, originY: 16 },
      { advanceHeight: heights[3], topSideBearing: -12, originY: 398 },
    ]);
  });

  it('reads the vertical tables of each selected collection face', () => {
    const collection = syntheticCollection([trueType, cff], { alignment: 'odd' });
    expect(allVerticalMetrics(collection, 0)).toStrictEqual(allVerticalMetrics(trueType));
    expect(allVerticalMetrics(collection, 1)).toStrictEqual([
      { advanceHeight: 40_000, topSideBearing: 21, originY: 880 },
      { advanceHeight: 1100, topSideBearing: -30, originY: -85 },
      { advanceHeight: 1100, topSideBearing: 46, originY: 880 },
      { advanceHeight: 1450, topSideBearing: -12, originY: 0 },
    ]);
  });

  it('reads VORG 1.1 with the same fields as 1.0', () => {
    expect(allVerticalMetrics(withField(cff, 'VORG', 2, 1))).toStrictEqual(allVerticalMetrics(cff));
  });

  it('accepts VORG records from zero overrides up to one per glyph', () => {
    const defaults = syntheticCff({ ...options, vertical: { defaultOriginY: -42 } });
    expect(allVerticalMetrics(defaults)).toStrictEqual([
      { advanceHeight: 40_000, topSideBearing: 21, originY: -42 },
      { advanceHeight: 1100, topSideBearing: -30, originY: -42 },
      { advanceHeight: 1100, topSideBearing: 46, originY: -42 },
      { advanceHeight: 1450, topSideBearing: -12, originY: -42 },
    ]);
    const overrides = syntheticCff({
      ...options,
      vertical: {
        defaultOriginY: 880,
        origins: [
          [0, 12],
          [1, 34],
          [2, 56],
          [3, 78],
        ],
      },
    });
    expect(allVerticalMetrics(overrides)).toStrictEqual([
      { advanceHeight: 40_000, topSideBearing: 21, originY: 12 },
      { advanceHeight: 1100, topSideBearing: -30, originY: 34 },
      { advanceHeight: 1100, topSideBearing: 46, originY: 56 },
      { advanceHeight: 1450, topSideBearing: -12, originY: 78 },
    ]);
  });

  it('ignores VORG in a font with TrueType outlines', () => {
    const bytes = syntheticTrueType({ ...options, extraTables: [['VORG', [0]]] });
    expect(allVerticalMetrics(bytes)).toStrictEqual(allVerticalMetrics(trueType));
  });

  it('requires a complete 10-byte TrueType glyph header to read its origin', () => {
    const glyph = { advance: 350, vertical: { advance: 1200, topSideBearing: 40 } };
    const header = words(0, 0, 0, 0, 600);
    const read = (data: ReadonlyArray<number>): OpenTypeVerticalMetrics | undefined =>
      parseOpenTypeFont(syntheticTrueType({ ...options, glyphs: [{ ...glyph, data }, ...options.glyphs.slice(1)] })).verticalMetrics(0);
    expect(() => read(header.slice(0, 9))).toThrow(ParseError);
    expect(() => read(header.slice(0, 9))).toThrow(expect.objectContaining({ reason: 'font-truncated', offset: 9 }));
    expect(read(header)).toStrictEqual({ advanceHeight: 1200, topSideBearing: 40, originY: 640 });
  });

  it('uses the CFF bounds plus the bearing without VORG and falls back to the typographic or hhea ascender when a walk is refused', () => {
    const glyphs = [...options.glyphs.slice(0, 3), { ...options.glyphs[3], data: [0] }];
    const expected = [
      { advanceHeight: 40_000, topSideBearing: 21, originY: 21 },
      { advanceHeight: 1100, topSideBearing: -30, originY: 530 },
      { advanceHeight: 1100, topSideBearing: 46, originY: 16 },
      { advanceHeight: 1450, topSideBearing: -12, originY: 790 },
    ];
    expect(allVerticalMetrics(syntheticCff({ ...options, glyphs, vertical: true }))).toStrictEqual(expected);
    expect(allVerticalMetrics(syntheticCff({ ...options, glyphs, vertical: true, omit: ['OS/2'] }))).toStrictEqual([
      ...expected.slice(0, 3),
      { advanceHeight: 1450, topSideBearing: -12, originY: 920 },
    ]);
  });

  it.each([1000, 2048])('uses CFF boxes up to 16 ems with %i head units per em and falls back for larger boxes', unitsPerEm => {
    const vertical = { advance: 1000, topSideBearing: 100 };
    const glyphs = [
      { advance: 500, vertical },
      { advance: 500, box: [0, 0, 100, 16_000], vertical },
      { advance: 500, box: [0, 0, 100, 17_000], vertical },
      { advance: 500, box: [0, 0, 16_000, 100], vertical },
      { advance: 500, box: [0, 0, 17_000, 100], vertical },
    ] as const;
    expect(allVerticalMetrics(syntheticCff({ ...options, unitsPerEm, topFontMatrix: false, glyphs, vertical: true }))).toStrictEqual([
      { advanceHeight: 1000, topSideBearing: 100, originY: 100 },
      { advanceHeight: 1000, topSideBearing: 100, originY: 16 * unitsPerEm + 100 },
      { advanceHeight: 1000, topSideBearing: 100, originY: 790 },
      { advanceHeight: 1000, topSideBearing: 100, originY: unitsPerEm / 10 + 100 },
      { advanceHeight: 1000, topSideBearing: 100, originY: 790 },
    ]);
  });

  it('converts the CFF yMax to head units before adding the top side bearing', () => {
    const glyphs = [{ advance: 500 }, { advance: 600, box: [0, 0, 500, 1000], vertical: { advance: 2048, topSideBearing: 100 } }] as const;
    const font = parseOpenTypeFont(syntheticCff({ ...options, unitsPerEm: 2048, topFontMatrix: false, glyphs, vertical: true }));
    expect(font.verticalMetrics(1)).toStrictEqual({ advanceHeight: 2048, topSideBearing: 100, originY: 2148 });
  });

  it('combines the CFF Top DICT and selected Font DICT scales and falls back for a sheared box', () => {
    const vertical = { advance: 2048, topSideBearing: 100 };
    const glyphs = [
      { advance: 500, vertical },
      { advance: 600, box: [0, 0, 500, 1000], vertical, fd: 1 },
      { advance: 600, box: [0, 0, 500, 1000], vertical, fd: 0 },
    ] as const;
    const bytes = syntheticCff({
      ...options,
      unitsPerEm: 2048,
      keying: { kind: 'cid', fontDicts: [{ fontMatrix: [1, 1, 0, 1, 0, 0] }, { fontMatrix: [1, 0, 0, 2, 0, 0] }] },
      glyphs,
      vertical: true,
    });
    expect(allVerticalMetrics(bytes)).toStrictEqual([
      { advanceHeight: 2048, topSideBearing: 100, originY: 100 },
      { advanceHeight: 2048, topSideBearing: 100, originY: 2100 },
      { advanceHeight: 2048, topSideBearing: 100, originY: 790 },
    ]);
  });

  it.each([1000, 2048])('uses a CFF top up to 16 ems above or below the baseline with %i head units per em and falls back past it', unitsPerEm => {
    const vertical = { advance: 1000, topSideBearing: 100 };
    const glyphs = [
      { advance: 500, vertical },
      { advance: 500, box: [0, 15_900, 100, 16_000], vertical },
      { advance: 500, box: [0, 15_901, 100, 16_001], vertical },
      { advance: 500, box: [0, -16_100, 100, -16_000], vertical },
      { advance: 500, box: [0, -16_101, 100, -16_001], vertical },
    ] as const;
    expect(allVerticalMetrics(syntheticCff({ ...options, unitsPerEm, topFontMatrix: false, glyphs, vertical: true }))).toStrictEqual([
      { advanceHeight: 1000, topSideBearing: 100, originY: 100 },
      { advanceHeight: 1000, topSideBearing: 100, originY: 16 * unitsPerEm + 100 },
      { advanceHeight: 1000, topSideBearing: 100, originY: 790 },
      { advanceHeight: 1000, topSideBearing: 100, originY: -16 * unitsPerEm + 100 },
      { advanceHeight: 1000, topSideBearing: 100, originY: 790 },
    ]);
  });

  it('falls back for a CFF box placed far from the baseline by mul and for a top that overflows once scaled to 1,000 units to the em', () => {
    const vertical = { advance: 1000, topSideBearing: 100 };
    const glyphs = [
      { advance: 500, vertical },
      { advance: 500, data: charstringAt([], [30_000, 30_000]), vertical },
      { advance: 500, data: charstringAt([], [30_000, 30_000, 30_000]), vertical },
      {
        advance: 500,
        data: charstringAt(
          [],
          Array.from({ length: 62 }, () => 30_000),
        ),
        vertical,
      },
    ] as const;
    expect(allVerticalMetrics(syntheticCff({ ...options, glyphs, vertical: true }))).toStrictEqual([
      { advanceHeight: 1000, topSideBearing: 100, originY: 100 },
      { advanceHeight: 1000, topSideBearing: 100, originY: 790 },
      { advanceHeight: 1000, topSideBearing: 100, originY: 790 },
      { advanceHeight: 1000, topSideBearing: 100, originY: 790 },
    ]);
    // At 500 units to the em the top, about 1.1 × 10^308, is finite in font units and infinite at 1,000 units to the em.
    const overflowing = [glyphs[0], { advance: 500, data: charstringAt([], [...Array.from({ length: 68 }, () => 30_000), 3956]), vertical }];
    expect(allVerticalMetrics(syntheticCff({ ...options, unitsPerEm: 500, glyphs: overflowing, vertical: true }))).toStrictEqual([
      { advanceHeight: 1000, topSideBearing: 100, originY: 100 },
      { advanceHeight: 1000, topSideBearing: 100, originY: 790 },
    ]);
  });

  it('falls back for a CFF glyph whose Top DICT or Font DICT FontMatrix translates it', () => {
    const vertical = { advance: 1000, topSideBearing: 100 };
    const glyphs = [
      { advance: 500, vertical },
      { advance: 500, box: [0, 0, 500, 700], vertical },
    ] as const;
    const top = syntheticCff({ ...options, glyphs, vertical: true, extraDict: { top: matrixBytes([0.001, 0, 0, 0.001, 5, 0]) } });
    const font = syntheticCff({ ...options, glyphs, vertical: true, keying: { kind: 'cid', fontDicts: [{ fontMatrix: [0.001, 0, 0, 0.001, 0, 5] }] } });
    const expected = [
      { advanceHeight: 1000, topSideBearing: 100, originY: 100 },
      { advanceHeight: 1000, topSideBearing: 100, originY: 790 },
    ];
    expect(allVerticalMetrics(top)).toStrictEqual(expected);
    expect(allVerticalMetrics(font)).toStrictEqual(expected);
  });

  it('checks the width of a CFF box against the x scale and its height against the y scale', () => {
    const vertical = { advance: 1000, topSideBearing: 100 };
    // Font DICT 0 scales x by 2 / 1,000 and y by 1 / 1,000, and Font DICT 1 the reverse: each box is 16 ems on one axis or one unit past, and 1 em on the other.
    const glyphs = [
      { advance: 500, vertical },
      { advance: 500, box: [0, 0, 8000, 1000], vertical, fd: 0 },
      { advance: 500, box: [0, 0, 8001, 1000], vertical, fd: 0 },
      { advance: 500, box: [0, -7500, 1000, 500], vertical, fd: 1 },
      { advance: 500, box: [0, -7501, 1000, 500], vertical, fd: 1 },
    ] as const;
    const fontDicts = [{ fontMatrix: [0.002, 0, 0, 0.001, 0, 0] }, { fontMatrix: [0.001, 0, 0, 0.002, 0, 0] }] as const;
    expect(allVerticalMetrics(syntheticCff({ ...options, glyphs, vertical: true, keying: { kind: 'cid', fontDicts } }))).toStrictEqual([
      { advanceHeight: 1000, topSideBearing: 100, originY: 100 },
      { advanceHeight: 1000, topSideBearing: 100, originY: 1100 },
      { advanceHeight: 1000, topSideBearing: 100, originY: 790 },
      { advanceHeight: 1000, topSideBearing: 100, originY: 1100 },
      { advanceHeight: 1000, topSideBearing: 100, originY: 790 },
    ]);
  });

  it('uses a CFF box under a FontMatrix that shears within a thousandth of 1 / unitsPerEm, moving its top by the shear, and falls back past it', () => {
    const vertical = { advance: 1000, topSideBearing: 100 };
    const glyph = { advance: 500, box: [0, 0, 500, 700], vertical } as const;
    // The tolerance at 1,000 units to the em is 10^−6. Font DICT 0 shears x by y within it, which moves no y, and Font DICT 1 past it; Font DICT 2 shears y by x by exactly 10^−6, which moves the top by 10^−6 × 500 font units, and Font DICT 3 by the next double past it.
    const thousand = syntheticCff({
      ...options,
      glyphs: [
        { advance: 500, vertical },
        { ...glyph, fd: 0 },
        { ...glyph, fd: 1 },
        { ...glyph, fd: 2 },
        { ...glyph, fd: 3 },
      ],
      vertical: true,
      keying: {
        kind: 'cid',
        fontDicts: [
          { fontMatrix: [0.001, 0, 1e-9, 0.001, 0, 0] },
          { fontMatrix: [0.001, 0, 1.1e-6, 0.001, 0, 0] },
          { fontMatrix: [0.001, 1e-6, 0, 0.001, 0, 0] },
          { fontMatrix: [0.001, 1.0000000000000002e-6, 0, 0.001, 0, 0] },
        ],
      },
    });
    expect(allVerticalMetrics(thousand)).toStrictEqual([
      { advanceHeight: 1000, topSideBearing: 100, originY: 100 },
      { advanceHeight: 1000, topSideBearing: 100, originY: 800 },
      { advanceHeight: 1000, topSideBearing: 100, originY: 790 },
      { advanceHeight: 1000, topSideBearing: 100, originY: 800.5 },
      { advanceHeight: 1000, topSideBearing: 100, originY: 790 },
    ]);
    // At 1,024 units to the em the tolerance is about 9.77 × 10^−7: Font DICTs 0 and 1 shear y by x by 2^−20 up and down, which moves the top by the shear times the right or the left edge, and Font DICT 2 by 9.8 × 10^−7.
    const box = { advance: 500, box: [-512, 0, 1024, 512], vertical } as const;
    const scale = 2 ** -10;
    const sheared = syntheticCff({
      ...options,
      unitsPerEm: 1024,
      topFontMatrix: false,
      glyphs: [
        { advance: 500, vertical },
        { ...box, fd: 0 },
        { ...box, fd: 1 },
        { ...box, fd: 2 },
      ],
      vertical: true,
      keying: {
        kind: 'cid',
        fontDicts: [
          { fontMatrix: [scale, 2 ** -20, 0, scale, 0, 0] },
          { fontMatrix: [scale, -(2 ** -20), 0, scale, 0, 0] },
          { fontMatrix: [scale, 9.8e-7, 0, scale, 0, 0] },
        ],
      },
    });
    expect(allVerticalMetrics(sheared)).toStrictEqual([
      { advanceHeight: 1000, topSideBearing: 100, originY: 100 },
      { advanceHeight: 1000, topSideBearing: 100, originY: 613 },
      { advanceHeight: 1000, topSideBearing: 100, originY: 612.5 },
      { advanceHeight: 1000, topSideBearing: 100, originY: 790 },
    ]);
  });

  it('applies a CID-keyed font’s Font DICT FontMatrix before its Top DICT FontMatrix', () => {
    const vertical = { advance: 1000, topSideBearing: 100 };
    // In that order the product is [0.001 0 10^−9 0.001], within the shear tolerance; in the other it is [0.001 0 0.001 0.001].
    const bytes = syntheticCff({
      ...options,
      glyphs: [
        { advance: 500, vertical },
        { advance: 500, box: [0, 0, 500, 700], vertical },
      ],
      vertical: true,
      keying: { kind: 'cid', fontDicts: [{ fontMatrix: [1e6, 0, 0, 1, 0, 0] }] },
      extraDict: { top: matrixBytes([1e-9, 0, 1e-9, 0.001, 0, 0]) },
    });
    expect(allVerticalMetrics(bytes)).toStrictEqual([
      { advanceHeight: 1000, topSideBearing: 100, originY: 100 },
      { advanceHeight: 1000, topSideBearing: 100, originY: 800 },
    ]);
  });

  it('reads a CFF charstring on the first origin lookup and reuses the bounds for the next lookup', () => {
    const counted = countReads(syntheticCff({ ...options, vertical: true }));
    const font = parseOpenTypeFont(counted.data, { copyInput: false });
    const loaded = counted.reads();
    expect(font.verticalMetrics(1)?.originY).toBe(530);
    const afterFirst = counted.reads();
    expect(afterFirst - loaded).toBeGreaterThan(4);
    expect(font.verticalMetrics(1)?.originY).toBe(530);
    expect(counted.reads() - afterFirst).toBe(4);
  });

  it.each([
    ['TrueType', syntheticTrueType({ ...options, omit: ['vhea', 'vmtx'] })],
    ['CFF', syntheticCff(options)],
  ] as const)('reports absent vertical metrics for %s', (_outlines, bytes) => {
    expect(allVerticalMetrics(bytes)).toStrictEqual([undefined, undefined, undefined, undefined]);
  });

  it.each([-1, 0.5, 4, Number.NaN])('refuses glyph ID %s', glyph => {
    const font = parseOpenTypeFont(trueType);
    const read = (): OpenTypeVerticalMetrics | undefined => font.verticalMetrics(glyph);
    expect(read).toThrow(InvalidArgumentError);
    expect(read).toThrow(expect.objectContaining({ reason: 'glyph-id' }));
  });

  it.each([
    ['missing vhea', syntheticTrueType({ ...options, omit: ['vhea'] }), 'font-invalid', 0],
    ['missing vmtx', syntheticTrueType({ ...options, omit: ['vmtx'] }), 'font-invalid', 0],
    ['short vhea', withLength(trueType, 'vhea', 35), 'font-truncated', 35],
    ['unknown vhea version', withField(trueType, 'vhea', 0, 0x00_01_00_01, 4), 'font-invalid', 0],
    ['zero long metrics', withField(trueType, 'vhea', 34, 0), 'font-invalid', 34],
    ['more long metrics than glyphs', withField(trueType, 'vhea', 34, 5), 'font-invalid', 34],
    ['short vmtx long metric', withLength(trueType, 'vmtx', 15), 'font-truncated', 15],
    ['short vmtx bearing array', withLength(withField(trueType, 'vhea', 34, 2), 'vmtx', 11), 'font-truncated', 11],
    ['short VORG header', withLength(cff, 'VORG', 7), 'font-truncated', 7],
    ['short VORG record', withLength(cff, 'VORG', 15), 'font-truncated', 15],
    ['VORG 2.0', withField(cff, 'VORG', 0, 2), 'font-invalid', 0],
    ['descending VORG glyph IDs', withField(cff, 'VORG', 12, 0), 'font-invalid', 12],
    ['duplicate VORG glyph IDs', withField(cff, 'VORG', 12, 1), 'font-invalid', 12],
    ['VORG glyph ID equal to glyph count', withField(cff, 'VORG', 12, 4), 'font-invalid', 12],
    ['more VORG records than glyphs', withField(cff, 'VORG', 6, 5), 'font-invalid', 6],
  ] as const)('refuses %s', (_shape, bytes, reason, offset) => {
    const parse = (): OpenTypeFont => parseOpenTypeFont(bytes);
    expect(parse).toThrow(ParseError);
    expect(parse).toThrow(expect.objectContaining({ reason, offset }));
  });
});

describe('CFF font handles', () => {
  // The glyphs, characters and metrics of OPTIONS that a CFF font carries, as a name-keyed font and as a CID-keyed font of two Font DICTs with CIDs other than the glyph indexes.
  const SHARED = {
    name: OPTIONS.name,
    unitsPerEm: 2048,
    glyphs: OPTIONS.glyphs,
    characters: OPTIONS.characters,
    ascender: 1800,
    descender: -500,
  } as const satisfies SyntheticFontOptions;
  const NAME_KEYED = syntheticCff(SHARED);
  const CID_KEYED = syntheticCff({
    ...SHARED,
    glyphs: SHARED.glyphs.map((glyph, index) => (index === 0 ? glyph : { ...glyph, cid: 100 + index, fd: index % 2 })),
    keying: { kind: 'cid', fontDicts: [{}, { defaultWidthX: 1200 }] },
    subroutineDepth: 2,
  });

  // Everything a handle reports apart from its container, outline format and tables.
  const surface = (font: OpenTypeFont) => ({
    values: [font.unitsPerEm, font.glyphCount, font.ascent, font.descent, font.lineGap, font.lineMetrics, font.bbox, font.italicAngle, font.isFixedPitch],
    os2: [font.weightClass, font.xHeight, font.capHeight, font.embedding],
    names: [font.postScriptName, font.familyName],
    glyphs: [0x41, 0x42, 0x20, 0x6f_22, 0x2_0b_9f, 0x1_f6_00, 0x43].map(codePoint => [font.glyphId(codePoint), font.hasGlyph(codePoint)]),
    advances: SHARED.glyphs.map((_, glyph) => font.advanceWidth(glyph)),
    width: font.textWidth('AB \u{20B9F}C', 2048),
  });

  it('reports what a TrueType font with the same tables reports, with CFF outlines', () => {
    const trueType = surface(parseOpenTypeFont(syntheticTrueType(SHARED)));
    expect(trueType.advances).toStrictEqual([1000, 1200, 900, 500, 1700, 1300]);
    for (const bytes of [NAME_KEYED, CID_KEYED]) {
      const font = parseOpenTypeFont(bytes);
      expect([font.format, font.outlines, font.tableTags, surface(font)]).toStrictEqual([
        'sfnt',
        'cff',
        ['CFF ', 'OS/2', 'cmap', 'head', 'hhea', 'hmtx', 'maxp', 'name', 'post'],
        trueType,
      ]);
      expect([font.table('CFF '), font.table('glyf')]).toStrictEqual([findTable(bytes, 'CFF '), undefined]);
    }
    expect(parseOpenTypeFont(FONT).outlines).toBe('truetype');
  });

  it('reads a CFF font from a WOFF 1.0 file and from a collection by index and by PostScript name', () => {
    const named = syntheticCff({ ...SHARED, name: 'PdfwrightCff', keying: { kind: 'cid', fontDicts: [{}] } });
    const alone = surface(parseOpenTypeFont(named));
    const collection = syntheticCollection([FONT, named]);
    const fonts = [parseOpenTypeFont(woffFile(named)), parseOpenTypeFont(collection, { face: 1 }), parseOpenTypeFont(collection, { face: 'PdfwrightCff' })];
    expect(fonts.map(font => [font.format, font.outlines, surface(font)])).toStrictEqual([
      ['woff', 'cff', alone],
      ['collection', 'cff', alone],
      ['collection', 'cff', alone],
    ]);
    expect(alone.names).toStrictEqual(['PdfwrightCff', 'PdfwrightCff']);
  });

  it('requires a CFF table and a maxp table of version 0.5', () => {
    const tables = syntheticFontTables(SHARED, 'cff', false);
    const withoutCff = syntheticSfnt([...tables, ['maxp', [0, 0, 0x50, 0, 0, SHARED.glyphs.length]]], 'cff');
    expect(parseFailure(() => parseOpenTypeFont(withoutCff))).toStrictEqual(['font-missing-cff', 0]);
    expect(parseFailure(() => parseOpenTypeFont(withField(NAME_KEYED, 'maxp', 0, 0x00_01_00_00, 4)))).toStrictEqual(['font-invalid', 0]);
    expect(parseFailure(() => parseOpenTypeFont(withLength(NAME_KEYED, 'maxp', 5)))).toStrictEqual(['font-truncated', 5]);
  });

  it('checks the CFF table and refuses CFF2 data by kind', () => {
    const { glyphs, characters } = SHARED;
    const damaged = { ...SHARED, malformed: 'index-offsize-zero' } as const;
    // The offset is the CharStrings INDEX's offSize field, in the CFF table.
    expect(parseFailure(() => parseOpenTypeFont(syntheticCff(damaged)))).toStrictEqual(['font-invalid', syntheticCffTable(damaged).layout.charStrings + 2]);
    const cff2Header = withField(NAME_KEYED, 'CFF ', 0, 2, 1);
    const cff2Table = syntheticSfnt([...syntheticFontTables({ name: 'Cff2', glyphs, characters }, 'cff', false), ['CFF2', [2, 0, 5, 0, 0]]], 'cff');
    for (const bytes of [cff2Header, cff2Table]) {
      expect(() => parseOpenTypeFont(bytes)).toThrow(UnsupportedFeatureError);
      expect(() => parseOpenTypeFont(bytes)).toThrow(expect.objectContaining({ reason: 'font-cff2' }));
    }
  });
});

// Type 2 integer operands (Adobe Technical Note #5177, 3.2): one byte to 107, two bytes to 1131, and the 16-bit form past that.
const operand = (value: number): Array<number> => {
  if (Math.abs(value) <= 107) {
    return [value + 139];
  }
  if (Math.abs(value) <= 1131) {
    const magnitude = Math.abs(value) - 108;
    return [(value < 0 ? 251 : 247) + (magnitude >> 8), magnitude & 255];
  }
  return [28, ...i16(value)];
};
const operands = (...values: ReadonlyArray<number>): Array<number> => values.flatMap(operand);
// A glyf header with one contour and no further data: numberOfContours, xMin, yMin, xMax and yMax.
const glyfHeader = (...box: readonly [number, number, number, number]): Array<number> => i16(1, ...box);
const trueTypeOf = (glyphs: SyntheticFontOptions['glyphs']): OpenTypeFont =>
  parseOpenTypeFont(syntheticTrueType({ name: 'Boxes', unitsPerEm: 1000, glyphs, characters: [[0x41, 1]] }));
const cffOf = (glyphs: ReadonlyArray<ReadonlyArray<number>>, options: Partial<SyntheticCffOptions> = {}): OpenTypeFont =>
  parseOpenTypeFont(
    syntheticCff({ name: 'Boxes', unitsPerEm: 1000, glyphs: glyphs.map(data => ({ advance: 500, data })), characters: [[0x41, 1]], ...options }),
  );
// The class name and reason of the error a glyphBounds call throws; any other outcome fails the test.
const refusal = (font: OpenTypeFont, glyph: number): readonly [string, unknown] => {
  try {
    font.glyphBounds(glyph);
  } catch (error) {
    if (error instanceof Error && 'reason' in error) {
      return [error.name, error.reason];
    }
    throw error;
  }
  throw new Error('the call did not throw');
};

describe('glyph ink boxes', () => {
  // A moveto to the origin.
  const MOVE = [139, 139, 21];
  const SQUARE = [...operands(100, 0), 5, ...operands(0, 100), 5, 14];

  it('returns the glyf header box as stored, composite glyphs included, and undefined for a glyph with no outline', () => {
    const font = trueTypeOf([
      { advance: 500, box: [10, 0, 490, 700] },
      { advance: 600, box: [100, -50, 600, 720] },
      // The components' union is [300, -20, 800, 750]; the header states another box.
      { advance: 700, components: [{ glyph: 1, offset: [200, 30] }], box: [-40, -300, 1100, 900] },
      // Every component is empty, and the header still states a box.
      { advance: 700, components: [{ glyph: 4 }], box: [5, 6, 70, 80] },
      { advance: 300 },
      { advance: 300, contours: [] },
      { advance: 300, contours: [], box: [10, 20, 30, 40] },
      // The off-curve point lies outside the curve, whose top is at 200.
      {
        advance: 300,
        contours: [
          [
            [0, 0, true],
            [50, 400, false],
            [100, 0, true],
          ],
        ],
        box: [0, 0, 100, 400],
      },
      // Wider and taller than 16 ems.
      { advance: 300, box: [-10_000, -9000, 10_000, 9000] },
    ]);
    expect(Array.from({ length: font.glyphCount }, (_, glyph) => font.glyphBounds(glyph))).toStrictEqual([
      [10, 0, 490, 700],
      [100, -50, 600, 720],
      [-40, -300, 1100, 900],
      [5, 6, 70, 80],
      undefined,
      undefined,
      undefined,
      [0, 0, 100, 400],
      [-10_000, -9000, 10_000, 9000],
    ]);
    expect(Object.isFrozen(font.glyphBounds(1))).toBe(true);
  });

  it('accepts a minimum equal to its maximum and refuses a header with contours reversed on either axis or shorter than 10 bytes', () => {
    const font = trueTypeOf([
      { advance: 500, data: glyfHeader(50, 60, 50, 60) },
      { advance: 500, data: glyfHeader(100, 0, 50, 10) },
      { advance: 500, data: glyfHeader(0, 100, 10, 50) },
      // Nine bytes, with a glyph after them, so that a read past the entry finds bytes rather than the end of glyf.
      { advance: 500, data: glyfHeader(0, 0, 10, 10).slice(0, 9) },
      { advance: 500, data: glyfHeader(0, 0, 10, 10) },
      // No contours, with the box a bounding-box computation over no points leaves, and an instructionLength of 0.
      { advance: 500, data: [...i16(0, 32_767, 32_767, -32_768, -32_768), 0, 0] },
    ]);
    expect(font.glyphBounds(0)).toStrictEqual([50, 60, 50, 60]);
    expect(font.glyphBounds(5)).toBeUndefined();
    // The offset is the header's xMin in glyf, after one and two entries of 10 bytes.
    for (const [glyph, offset] of [
      [1, 12],
      [2, 22],
    ] as const) {
      expect(() => font.glyphBounds(glyph)).toThrow(ParseError);
      expect(() => font.glyphBounds(glyph)).toThrow(expect.objectContaining({ reason: 'font-invalid', offset }));
    }
    expect(() => font.glyphBounds(3)).toThrow(ParseError);
    // The offset is the entry's end in glyf, after three entries of 10 bytes.
    expect(() => font.glyphBounds(3)).toThrow(expect.objectContaining({ reason: 'font-truncated', offset: 39 }));
  });

  it('accepts glyph IDs from 0 to glyphCount − 1 only', () => {
    for (const font of [
      trueTypeOf([
        { advance: 500, box: [0, 0, 10, 10] },
        { advance: 500, box: [0, 0, 20, 20] },
      ]),
      cffOf([
        [...MOVE, ...SQUARE],
        [...MOVE, ...SQUARE],
      ]),
    ]) {
      expect(font.glyphBounds(1)).toStrictEqual([0, 0, 100, 100].map(edge => (font.outlines === 'cff' ? edge : edge / 5)));
      for (const glyph of [2, -1, 0.5, Number.NaN]) {
        expect(() => font.glyphBounds(glyph)).toThrow(InvalidArgumentError);
        expect(() => font.glyphBounds(glyph)).toThrow(expect.objectContaining({ reason: 'glyph-id' }));
      }
    }
  });

  it("returns a CFF glyph's box from its lines and its curves' extrema, beyond 16 ems too, and undefined for a charstring that draws nothing", () => {
    // From the origin through control points (0, 120) and (100, 60) to (100, 0): the curve's top is 40√3 at t = 1 − 1/√3, below the control points and away from t = 0.5.
    const curve = [...MOVE, ...operands(0, 120, 100, -60, 0, -60), 8, 14];
    const wide = [...operands(-9000, -100), 21, ...operands(18_500, 300), 5, 14];
    const font = cffOf([[...MOVE, ...SQUARE], curve, wide, [14]]);
    expect([1, 2, 3].map(glyph => font.glyphBounds(glyph))).toStrictEqual([
      [0, 0, 100, expect.closeTo(40 * Math.sqrt(3), 9)],
      [-9000, -100, 9500, 200],
      undefined,
    ]);
  });

  it('refuses a CFF glyph whose walk the library refuses or that uses random', () => {
    const seac = [...MOVE, ...SQUARE.slice(0, -1), 139, 139, 204, 247, 86, 14];
    const glyphs = [
      [...MOVE, ...SQUARE],
      [...MOVE, 2, ...SQUARE],
      seac,
      // Six bytes, so 4,480 steps, calling a global subroutine of 1,500 lines of three steps each.
      [...MOVE, 32, 29, 14],
      [12, 23, 139, 21, ...SQUARE],
    ];
    const globalSubrs = [[...Array.from({ length: 1500 }, () => [140, 140, 5]).flat(), 11]];
    const nameKeyed = cffOf(glyphs, { globalSubrs });
    const cidKeyed = cffOf(glyphs, { globalSubrs, keying: { kind: 'cid', fontDicts: [{}] } });
    expect([1, 2, 3, 4].map(glyph => refusal(nameKeyed, glyph))).toStrictEqual([
      ['ParseError', 'font-invalid'],
      ['UnsupportedFeatureError', 'font-cff-seac'],
      ['ResourceLimitError', 'font-charstring-steps'],
      ['UnsupportedFeatureError', 'font-glyph-bounds'],
    ]);
    expect([1, 2, 3, 4].map(glyph => refusal(cidKeyed, glyph))).toStrictEqual([
      ['ParseError', 'font-invalid'],
      ['ParseError', 'font-invalid'],
      ['ResourceLimitError', 'font-charstring-steps'],
      ['UnsupportedFeatureError', 'font-glyph-bounds'],
    ]);
    expect([nameKeyed.glyphBounds(0), cidKeyed.glyphBounds(0)]).toStrictEqual([
      [0, 0, 100, 100],
      [0, 0, 100, 100],
    ]);
  });

  it('gives a CFF glyph drawn to the largest double its exact box and outline, and refuses one drawn a double past it in glyphBounds, glyphOutline and inkBounds', () => {
    // A line of 2^1023 to the right and a second of 2^1023 − 2^(low + 1) or 2^1023 − 2^low, each computed with sub, which ends at the largest double for low 971 and at infinity for low 970, and a line up.
    const half = charstringPowerOfTwo(1023);
    const lines = (low: number) => [...MOVE, ...half, 139, 5, ...half, ...charstringPowerOfTwo(low), 12, 11, 139, 5, ...operands(0, 100), 5, 14];
    const fits = cffOf([[...MOVE, ...SQUARE], lines(971)]);
    expect(fits.glyphBounds(1)).toStrictEqual([0, 0, Number.MAX_VALUE, 100]);
    expect(fits.glyphOutline(1)).toStrictEqual({ segments: 'mlllh', points: [0, 0, 2 ** 1023, 0, Number.MAX_VALUE, 0, Number.MAX_VALUE, 100] });
    const past = cffOf([[...MOVE, ...SQUARE], lines(970)]);
    for (const call of [() => past.glyphBounds(1), () => past.glyphOutline(1), () => past.inkBounds('A', 12)]) {
      expect(call).toThrow(ParseError);
      expect(call).toThrow(expect.objectContaining({ reason: 'font-invalid' }));
    }
  });

  it.each([
    // A curve from 2^1024 − 2^972 whose control points are each a double and whose turning point evaluates to infinity.
    [
      'whose turning point evaluates past the largest double',
      [],
      [
        ...charstringPowerOfTwo(1023),
        ...charstringPowerOfTwo(972),
        12,
        11,
        22,
        ...charstringPowerOfTwo(1023),
        22,
        ...charstringPowerOfTwo(971),
        139,
        ...charstringPowerOfTwo(973),
        12,
        14,
        139,
        ...charstringPowerOfTwo(971),
        ...operands(9),
        12,
        24,
        12,
        14,
        139,
        8,
        14,
      ],
    ],
    // A line of 2^1023 − 2^970 called from −5·2^969, after which a summary keeps it as 2^1023 − 2^971, and called again from 2^1023, where the line ends at infinity.
    [
      'that calls a subroutine again from where its line ends past the largest double',
      [[...charstringPowerOfTwo(1023), ...charstringPowerOfTwo(970), 12, 11, 139, 5, 11]],
      [...charstringPowerOfTwo(969), ...operands(5), 12, 24, 12, 14, 139, 21, 32, 29, ...charstringPowerOfTwo(972), 139, 21, 32, 29, 14],
    ],
    // The same subroutine called again from the origin, after which a line of 2^1023 ends at the largest double from the point the summary gives and at infinity from where the line ends.
    [
      'that draws past the largest double after calling a subroutine again',
      [[...charstringPowerOfTwo(1023), ...charstringPowerOfTwo(970), 12, 11, 139, 5, 11]],
      [
        ...charstringPowerOfTwo(969),
        ...operands(5),
        12,
        24,
        12,
        14,
        139,
        21,
        32,
        29,
        ...charstringPowerOfTwo(1023),
        ...charstringPowerOfTwo(972),
        12,
        11,
        12,
        14,
        139,
        21,
        32,
        29,
        ...charstringPowerOfTwo(1023),
        139,
        5,
        14,
      ],
    ],
  ])('refuses a CFF glyph %s in glyphBounds, glyphOutline and inkBounds alike', (_, globalSubrs, glyph) => {
    const font = cffOf([[...MOVE, ...SQUARE], glyph], { globalSubrs });
    for (const call of [() => font.glyphBounds(1), () => font.glyphOutline(1), () => font.inkBounds('A', 12)]) {
      expect(call).toThrow(ParseError);
      expect(call).toThrow(expect.objectContaining({ reason: 'font-invalid' }));
    }
  });

  it('refuses a CFF font whose FontMatrix does not scale by unitsPerEm, which it still parses', () => {
    const font = cffOf(
      [
        [...MOVE, ...SQUARE],
        [...MOVE, ...SQUARE],
      ],
      { extraDict: { top: [...[1 / 2000, 0, 0, 1 / 2000, 0, 0].flatMap(dictNumber), 12, 7] } },
    );
    expect(font.textWidth('A', 1000)).toBe(500);
    expect(() => font.glyphBounds(1)).toThrow(UnsupportedFeatureError);
    expect(() => font.glyphBounds(1)).toThrow(expect.objectContaining({ reason: 'font-cff-font-matrix' }));
  });
});

describe('properties', () => {
  const glyph = fc.record({ advance: fc.integer({ min: 0, max: 4000 }), box: fc.constant([0, 0, 10, 10] as const) });
  const font = fc
    .record({
      glyphs: fc.array(glyph, { minLength: 2, maxLength: 12 }),
      characters: fc.uniqueArray(fc.oneof(fc.integer({ min: 0x20, max: 0xd7_ff }), fc.integer({ min: 0x1_00_00, max: 0x10_ff_ff })), {
        minLength: 1,
        maxLength: 12,
      }),
      shared: fc.integer({ min: 0, max: 4 }),
      // vhea holds half of unitsPerEm, so the generator writes only even sizes.
      unitsPerEm: fc.integer({ min: 8, max: 8192 }).map(half => 2 * half),
      ascender: fc.integer({ min: 0, max: 3000 }),
      descender: fc.integer({ min: -3000, max: 0 }),
      fsSelection: fc.constantFrom(0x40, 0xc0),
      compress: fc.subarray(['OS/2', 'cmap', 'glyf', 'head', 'hhea', 'hmtx', 'loca', 'maxp', 'name', 'post', 'vhea', 'vmtx']),
    })
    .map(({ glyphs, characters, shared, unitsPerEm, ascender, descender, fsSelection, compress }) => {
      // The last `shared` glyphs share the last long metric's advance, so numberOfHMetrics varies too.
      const longMetrics = Math.max(1, glyphs.length - shared);
      const last = glyphs[longMetrics - 1]?.advance ?? 0;
      const options: SyntheticFontOptions = {
        name: 'Generated',
        glyphs: glyphs.map((item, index) => (index >= longMetrics ? { ...item, advance: last } : item)),
        characters: characters.map((codePoint, index) => [codePoint, index % glyphs.length] as const),
        unitsPerEm,
        ascender,
        descender,
        longMetrics,
        os2: { fsSelection, typoAscender: ascender + 1, typoDescender: descender - 1 },
      };
      return { options, characters, compress };
    });

  it('reads the same font from its WOFF wrapping as from its sfnt', async () => {
    await fc.assert(
      fc.property(font, ({ options, characters, compress }) => {
        const sfnt = syntheticTrueType(options);
        const raw = parseOpenTypeFont(sfnt);
        const wrapped = parseOpenTypeFont(woffFile(sfnt, { compress }));
        const summary = (handle: typeof raw) => [
          handle.unitsPerEm,
          handle.glyphCount,
          handle.ascent,
          handle.descent,
          handle.lineGap,
          handle.lineMetrics,
          handle.bbox,
          handle.tableTags.map(tag => [tag, handle.table(tag)]),
          characters.map(codePoint => handle.glyphId(codePoint)),
          Array.from({ length: handle.glyphCount }, (_, index) => handle.advanceWidth(index)),
        ];
        expect([wrapped.format, summary(wrapped)]).toStrictEqual(['woff', summary(raw)]);
      }),
    );
  });

  it('measures unmarked text as the sum of its code point advances', async () => {
    await fc.assert(
      fc.property(
        font,
        // Default-ignorable characters, which the generated fonts rarely map, are drawn often enough to reach the rule for unmapped ones.
        fc.array(fc.oneof(fc.integer({ min: 0, max: 0x10_ff_ff }), fc.constantFrom(0x20_0b, 0x20_0d, 0x20_60, 0xfe_ff, 0xad, 0xe_00_01)), { maxLength: 30 }),
        ({ options, characters }, extra) => {
          const handle = parseOpenTypeFont(syntheticTrueType(options));
          const codePoints = [...characters, ...extra].filter(
            codePoint => (codePoint < 0xd8_00 || codePoint > 0xdf_ff) && !/\p{M}/u.test(String.fromCodePoint(codePoint)),
          );
          // An unmapped default-ignorable character adds nothing.
          const sum = codePoints.reduce(
            (total, codePoint) =>
              handle.glyphId(codePoint) === 0 && /\p{Default_Ignorable_Code_Point}/u.test(String.fromCodePoint(codePoint))
                ? total
                : total + handle.advanceWidth(handle.glyphId(codePoint)),
            0,
          );
          // The sum is divided by unitsPerEm before it is multiplied by the size, as textWidth documents, which need not give the sum back exactly.
          expect(handle.textWidth(String.fromCodePoint(...codePoints), handle.unitsPerEm)).toBe((sum / handle.unitsPerEm) * handle.unitsPerEm);
        },
      ),
    );
  });
});
