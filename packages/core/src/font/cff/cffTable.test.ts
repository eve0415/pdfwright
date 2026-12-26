import type { ParseReason } from '../../error/parseError.ts';
import type { UnsupportedFeatureReason } from '../../error/unsupportedFeatureError.ts';
import type { SyntheticCffOptions, SyntheticCffTable } from '../../testing/syntheticCff.ts';
import type { CffLayout, CffOperator } from './cffTable.ts';

import { describe, expect, it } from 'vitest';

import { ParseError } from '../../error/parseError.ts';
import { UnsupportedFeatureError } from '../../error/unsupportedFeatureError.ts';
import { syntheticCffTable } from '../../testing/syntheticCff.ts';

import { readCffCharset } from './cffCharset.ts';
import { checkCffTable, fdIndexOf, objectAt } from './cffTable.ts';

// A name-keyed font whose glyphs after .notdef are named by three strings of the String INDEX, with local subroutines.
const NAME: SyntheticCffOptions = {
  name: 'CffTest',
  glyphs: [{ advance: 500 }, { advance: 600, box: [0, 0, 500, 700] }, { advance: 700 }, { advance: 800 }],
  characters: [[0x41, 1]],
  subroutineDepth: 2,
};

// A CID-keyed font of three Font DICTs whose Private DICTs differ in length, with CIDs past the SIDs the String INDEX could name, so a check of CIDs as SIDs refuses it.
const CID: SyntheticCffOptions = {
  ...NAME,
  glyphs: [{ advance: 500 }, { advance: 600, box: [0, 0, 500, 700], cid: 1000, fd: 1 }, { advance: 700, cid: 1001, fd: 1 }, { advance: 800, cid: 7, fd: 2 }],
  keying: { kind: 'cid', fontDicts: [{ defaultWidthX: 500 }, { defaultWidthX: 600, nominalWidthX: 1500 }, {}] },
  charsetFormat: 2,
};

// The CID-keyed font with two Font DICTs whose Private DICTs have the same length.
const TWIN: SyntheticCffOptions = {
  ...CID,
  keying: { kind: 'cid', fontDicts: [{}, {}] },
  glyphs: CID.glyphs.map(glyph => ({ ...glyph, fd: Math.min(glyph.fd ?? 0, 1) })),
};

const GLYPHS = NAME.glyphs.length;

const tableOf = (options: SyntheticCffOptions): SyntheticCffTable => syntheticCffTable(options);

const patched = (table: Uint8Array, at: number, values: ReadonlyArray<number>): Uint8Array => {
  const copy = table.slice();
  copy.set(values, at);
  return copy;
};

const int32 = (value: number): Array<number> => [value >>> 24, (value >>> 16) & 0xff, (value >>> 8) & 0xff, value & 0xff];

const int32At = (table: Uint8Array, at: number): number => new DataView(table.buffer, table.byteOffset, table.byteLength).getInt32(at);

const need = (value: number | undefined): number => {
  if (value === undefined) {
    throw new Error('the layout has no such offset');
  }
  return value;
};

// The table with bytes appended, and the 32-bit offset value at `field` pointing at them.
const relocated = (table: Uint8Array, field: number, appended: ReadonlyArray<number>): Uint8Array => {
  const copy = new Uint8Array(table.length + appended.length);
  copy.set(table);
  copy.set(appended, table.length);
  copy.set(int32(table.length), field);
  return copy;
};

// The bytes checkCffTable reads, counted through a Proxy that allows only indexed reads and length.
const readsOf = (table: Uint8Array): number => {
  let reads = 0;
  const counted = new Proxy(table, {
    get(target, property): number | undefined {
      if (property === 'length') {
        return target.length;
      }
      if (typeof property === 'string' && /^\d+$/u.test(property)) {
        reads++;
        return target[Number(property)];
      }
      throw new Error(`unexpected table access: ${String(property)}`);
    },
  });
  checkCffTable(counted, GLYPHS);
  return reads;
};

// The bytes a DICT's operators cover, from the first operand of the first to the end of the last.
const extentOf = (operators: ReadonlyMap<number, CffOperator>): [number, number] => [
  Math.min(...[...operators.values()].map(operator => operator.start)),
  Math.max(...[...operators.values()].map(operator => operator.end)),
];

const failure = (table: Uint8Array, glyphCount = GLYPHS): readonly [ParseReason | undefined, number] => {
  try {
    checkCffTable(table, glyphCount);
  } catch (error) {
    if (error instanceof ParseError) {
      return [error.reason, error.offset];
    }
    throw error;
  }
  throw new Error('the table was accepted');
};

const unsupported = (table: Uint8Array): UnsupportedFeatureReason | undefined => {
  try {
    checkCffTable(table, GLYPHS);
  } catch (error) {
    if (error instanceof UnsupportedFeatureError) {
      return error.reason;
    }
    throw error;
  }
  throw new Error('the table was accepted');
};

const topEnd = (options: SyntheticCffOptions): number => tableOf(options).layout.topDict[1];

const withTop = (top: ReadonlyArray<number>): SyntheticCffOptions => ({ ...NAME, extraDict: { top } });

// A name-keyed font of `count` glyphs whose Top DICT names its charset with these bytes, or names none.
const named = (count: number, charset: ReadonlyArray<number>): SyntheticCffOptions => ({
  ...NAME,
  glyphs: Array.from({ length: count }, () => ({ advance: 0 })),
  characters: [],
  omitOperators: [15],
  extraDict: { top: charset },
});

describe('checkCffTable', () => {
  it.each([
    ['a name-keyed font', NAME],
    ['a CID-keyed font with FDSelect format 3', CID],
    ['a CID-keyed font with FDSelect format 0', { ...CID, keying: { kind: 'cid', fontDicts: [{}, {}, {}], fdSelect: 0 } }],
    ['charset format 0', { ...CID, charsetFormat: 0 }],
    ['charset format 1', { ...CID, charsetFormat: 1 }],
    ['charset format 2 of a name-keyed font', { ...NAME, charsetFormat: 2 }],
    ['an ROS other than Adobe-Identity-0', { ...CID, keying: { kind: 'cid', ros: ['Adobe', 'Japan1', 7], fontDicts: [{}, {}, {}] } }],
    ['no subroutines', { ...NAME, subroutineDepth: 0 }],
    ['a hdrSize of 5', { ...NAME, headerSize: 5 }],
    ['an OffSize of 4 in every INDEX', { ...CID, offSize: 4 }],
    ['no CharstringType, which defaults to 2', { ...NAME, omitOperators: [1206] }],
    [
      '48 operands, and each integer and real operand form',
      { ...NAME, extraDict: { top: [...Array.from({ length: 44 }, () => 139), 28, 0x80, 0, 29, 0xff, 0xff, 0xff, 0xfe, 251, 0, 30, 0x1a, 0x5f, 14] } },
    ],
    ['FontBBox with four operands', { ...NAME, extraDict: { top: [139, 139, 139, 139, 5] } }],
    ['a real number of exponent 308', { ...NAME, extraDict: { top: [30, 0x1b, 0x30, 0x8f, 12, 2] } }],
    ['a Font DICT with its own FontMatrix', { ...CID, keying: { kind: 'cid', fontDicts: [{ fontMatrix: [0.015625, 0, 0, 0.015625, 0, 0] }, {}, {}] } }],
  ] as const)('accepts %s', (_, options) => {
    expect(() => {
      checkCffTable(tableOf(options).bytes, GLYPHS);
    }).not.toThrow();
  });

  describe('header', () => {
    const { bytes } = tableOf(NAME);

    it('refuses CFF2 data by kind', () => {
      expect(unsupported(patched(bytes, 0, [2]))).toBe('font-cff2');
    });

    it.each([
      ['major version 0', 0, 0],
      ['major version 3', 0, 3],
      ['hdrSize 3', 2, 3],
      ['header offSize 0', 3, 0],
      ['header offSize 5', 3, 5],
    ] as const)('refuses %s', (_, at, value) => {
      expect(failure(patched(bytes, at, [value]))).toStrictEqual(['font-invalid', at]);
    });

    it('accepts header offSizes 1 and 4 and refuses a table shorter than the header', () => {
      expect(() => {
        checkCffTable(patched(bytes, 3, [1]), GLYPHS);
      }).not.toThrow();
      expect(failure(bytes.subarray(0, 3))).toStrictEqual(['font-truncated', 3]);
    });

    it('refuses a hdrSize past the end of the table', () => {
      expect(failure(patched(bytes, 2, [bytes.length + 1]))).toStrictEqual(['font-truncated', bytes.length]);
    });
  });

  describe('INDEX', () => {
    const { bytes, layout } = tableOf(NAME);
    const { charStrings } = layout;
    const [subrs = 0] = layout.localSubrs;

    it.each([
      ['an offSize of 0', { ...NAME, malformed: 'index-offsize-zero' }, charStrings + 2],
      ['an offSize of 5', { ...NAME, malformed: 'index-offsize-five' }, charStrings + 2],
      ['an offset below the one before it', { ...NAME, malformed: 'decreasing-index-offsets' }, charStrings + 4],
    ] as const)('refuses %s', (_, options, offset) => {
      expect(failure(tableOf(options).bytes)).toStrictEqual(['font-invalid', offset]);
    });

    it('refuses a first offset other than 1', () => {
      expect(failure(patched(bytes, charStrings + 3, [2]))).toStrictEqual(['font-invalid', charStrings + 3]);
    });

    it('refuses a Name INDEX and a Top DICT INDEX of two entries', () => {
      expect(failure(tableOf({ ...NAME, malformed: 'two-names' }).bytes)).toStrictEqual(['font-invalid', 4]);
      const twoTops = tableOf({ ...NAME, malformed: 'two-top-dicts' });
      // The Top DICT INDEX holds two entries and an offSize of 1, so its count is three offsets and three bytes before the first DICT.
      expect(failure(twoTops.bytes)).toStrictEqual(['font-invalid', twoTops.layout.topDict[0] - 6]);
    });

    // The local Subr INDEX ends the table: a count of 1, an offSize of 1, the offsets 1 and 3, and two bytes of data.
    it.each([
      ['its last byte of data', subrs + 6, subrs + 4],
      ['its offset array', subrs + 4, subrs + 3],
      ['its offSize', subrs + 2, subrs],
      ['its count', subrs + 1, subrs],
    ] as const)('refuses an INDEX cut inside %s', (_, length, offset) => {
      expect(bytes.length).toBe(subrs + 7);
      expect(failure(bytes.subarray(0, length))).toStrictEqual(['font-truncated', offset]);
    });
  });

  describe('DICT', () => {
    it.each([
      ['49 operands', [...Array.from({ length: 49 }, () => 139), 14], 2],
      ['a real number that does not end', [30, 0x1a], 2],
      ['a real number with the reserved nibble d', [30, 0x1d, 0xff, 12, 8], 4],
      ['a real number that spells no number', [30, 0xee, 0x1f, 12, 8], 5],
      ['an escape byte that ends it', [139, 12], 1],
      ['the reserved byte 22', [22], 1],
      ['the reserved byte 27', [27], 1],
      ['an empty real number', [30, 0xff, 14], 3],
      ['a real number past the largest double', [30, 0x1b, 0x30, 0x9f, 12, 2], 6],
      ['a real number of exponent 999', [30, 0x1b, 0x99, 0x9f, 12, 2], 6],
      ['the reserved byte 31', [31], 1],
      ['the reserved byte 255', [255], 1],
      ['a shortint that does not end', [28, 1], 2],
      ['a longint that does not end', [29, 0, 0, 0], 4],
      ['a two-byte integer that does not end', [247], 1],
      ['an operand with no operator', [139], 0],
      ['FontBBox with three operands', [139, 139, 139, 5], 1],
      ['FontBBox with five operands', [139, 139, 139, 139, 139, 5], 1],
    ] as const)('refuses %s', (_, top, back) => {
      const options = withTop(top);
      expect(failure(tableOf(options).bytes)).toStrictEqual(['font-invalid', topEnd(options) - back]);
    });

    it('refuses FontBBox with no operands, at its operator', () => {
      const { bytes, layout } = tableOf({ ...NAME, malformed: 'dict-operand-underflow' });
      // CharstringType 2 takes the first three bytes of the Top DICT.
      expect(failure(bytes)).toStrictEqual(['font-invalid', layout.topDict[0] + 3]);
    });

    it('checks the operand counts of Private DICTs and Font DICTs', () => {
      const privateDict = tableOf({ ...NAME, extraDict: { private: [139, 139, 10] } });
      const [, privateEnd = 0] = privateDict.layout.privateDicts[0] ?? [];
      // The Subrs operator takes the last six bytes of the Private DICT.
      expect(failure(privateDict.bytes)).toStrictEqual(['font-invalid', privateEnd - 7]);
      const fontDict = tableOf({ ...CID, extraDict: { font: [139, 139, 12, 7] } });
      const [, fontEnd = 0] = fontDict.layout.fontDicts[0] ?? [];
      expect(failure(fontDict.bytes)).toStrictEqual(['font-invalid', fontEnd - 2]);
    });
  });

  describe('Top DICT', () => {
    it('refuses a synthetic font by kind', () => {
      expect(unsupported(tableOf({ ...NAME, extraDict: { top: [139, 12, 20] } }).bytes)).toBe('font-cff-synthetic');
    });

    it('accepts CharstringType 2 and refuses CharstringType 1', () => {
      expect(() => {
        checkCffTable(tableOf({ ...NAME, omitOperators: [1206], extraDict: { top: [141, 12, 6] } }).bytes, GLYPHS);
      }).not.toThrow();
      const typeOne = tableOf({ ...NAME, omitOperators: [1206], extraDict: { top: [140, 12, 6] } });
      expect(failure(typeOne.bytes)).toStrictEqual(['font-invalid', typeOne.layout.topDict[1] - 2]);
    });

    it.each([
      ['CharStrings', NAME, 17],
      ['Private', NAME, 18],
      ['FDArray', CID, 1236],
      ['FDSelect', CID, 1237],
    ] as const)('refuses a font without %s', (_, options, key) => {
      const { bytes, layout } = tableOf({ ...options, omitOperators: [key] });
      expect(failure(bytes)).toStrictEqual(['font-invalid', layout.topDict[0]]);
    });

    it('requires one charstring per glyph', () => {
      const { bytes, layout } = tableOf(NAME);
      expect(failure(bytes, GLYPHS + 1)).toStrictEqual(['font-invalid', layout.charStrings]);
      expect(failure(bytes, GLYPHS - 1)).toStrictEqual(['font-invalid', layout.charStrings]);
    });

    it('requires an offset to be an integer inside the table', () => {
      const { bytes, layout } = tableOf(NAME);
      const field = need(layout.topOffsets.get(17));
      expect(failure(patched(bytes, field, int32(bytes.length)))).toStrictEqual(['font-invalid', field + 4]);
      expect(failure(patched(bytes, field, int32(bytes.length - 1)))).toStrictEqual(['font-truncated', bytes.length - 1]);
      const real = tableOf({ ...NAME, omitOperators: [17], extraDict: { top: [30, 0x1a, 0x5f, 17] } });
      expect(failure(real.bytes)).toStrictEqual(['font-invalid', real.layout.topDict[1] - 1]);
      const encoding = need(layout.topOffsets.get(16));
      expect(failure(patched(bytes, encoding, int32(bytes.length)))).toStrictEqual(['font-invalid', encoding + 4]);
      const negative = tableOf({ ...NAME, omitOperators: [15], extraDict: { top: [138, 15] } });
      expect(failure(negative.bytes)).toStrictEqual(['font-invalid', negative.layout.topDict[1] - 1]);
    });
  });

  describe('charset', () => {
    it.each([
      ['ISOAdobe', [], 229],
      ['Expert', [140, 15], 166],
      ['ExpertSubset', [141, 15], 87],
    ] as const)('accepts the predefined %s charset for as many glyphs as it names, and refuses one more', (_, charset, count) => {
      expect(() => {
        checkCffTable(tableOf(named(count, charset)).bytes, count);
      }).not.toThrow();
      const { bytes, layout } = tableOf(named(count + 1, charset));
      expect(failure(bytes, count + 1)).toStrictEqual(['font-invalid', charset.length === 0 ? layout.topDict[0] : layout.topDict[1] - 1]);
    });

    it('refuses a predefined charset in a CID-keyed font', () => {
      const absent = tableOf({ ...CID, omitOperators: [15] });
      expect(failure(absent.bytes)).toStrictEqual(['font-invalid', absent.layout.topDict[0]]);
      const expert = tableOf({ ...CID, omitOperators: [15], extraDict: { top: [140, 15] } });
      expect(failure(expert.bytes)).toStrictEqual(['font-invalid', expert.layout.topDict[1] - 1]);
    });

    it('refuses charset format 3', () => {
      const { bytes, layout } = tableOf(NAME);
      expect(failure(patched(bytes, layout.charset, [3]))).toStrictEqual(['font-invalid', layout.charset]);
    });

    it('accepts the last SID of the String INDEX and refuses the one after it', () => {
      // Format 0 lists SIDs 391 to 393 for the three named glyphs.
      const { bytes, layout } = tableOf(NAME);
      const last = layout.charset + 5;
      expect([bytes[last], bytes[last + 1]]).toStrictEqual([1, 137]);
      expect(failure(patched(bytes, last, [1, 138]))).toStrictEqual(['font-invalid', last]);
      // Format 2 holds one range from SID 391 with two more.
      const ranges = tableOf({ ...NAME, charsetFormat: 2 });
      expect(failure(patched(ranges.bytes, ranges.layout.charset + 1, [1, 136]))).toStrictEqual(['font-invalid', ranges.layout.charset + 1]);
    });

    it('reads ranges until every glyph is covered, and refuses a used identifier past 65535', () => {
      // The one range of SIDs 391 to 393 may run on past the last glyph, to SIDs the String INDEX does not hold, and so may the CID font's second range.
      const name = tableOf({ ...NAME, charsetFormat: 2 });
      expect(() => {
        checkCffTable(patched(name.bytes, name.layout.charset + 3, [0, 200]), GLYPHS);
      }).not.toThrow();
      // The first range holds two CIDs, so starting it at 65534 ends it at 65535, and starting it at 65535 runs past.
      const cid = tableOf(CID);
      expect(() => {
        checkCffTable(patched(cid.bytes, cid.layout.charset + 5, [0xff, 0xff, 0xff, 0xff]), GLYPHS);
      }).not.toThrow();
      expect(failure(patched(cid.bytes, cid.layout.charset + 1, [0xff, 0xff]))).toStrictEqual(['font-invalid', cid.layout.charset + 1]);
      expect(() => {
        checkCffTable(patched(cid.bytes, cid.layout.charset + 1, [0xff, 0xfe]), GLYPHS);
      }).not.toThrow();
    });

    it.each([
      ['format 0', [0, 1, 0x87, 1, 0x88, 1], 0],
      ['format 1', [1, 1, 0x87, 1, 1, 0x89], 4],
      ['format 2', [2, 1, 0x87, 0], 1],
    ] as const)('refuses a %s charset cut short', (_, charset, offset) => {
      const { bytes, layout } = tableOf(NAME);
      expect(failure(relocated(bytes, need(layout.topOffsets.get(15)), charset))).toStrictEqual(['font-truncated', bytes.length + offset]);
    });
  });

  describe('Private DICT and local subroutines', () => {
    it('refuses a Private DICT past the end of the table or with a real size', () => {
      const { bytes, layout } = tableOf(NAME);
      const [start = 0, end = 0] = layout.privateDicts[0] ?? [];
      const field = need(layout.topOffsets.get(18));
      expect(failure(patched(bytes, field, int32(bytes.length - (end - start) + 1)))).toStrictEqual(['font-truncated', field + 4]);
      const real = tableOf({ ...NAME, omitOperators: [18], extraDict: { top: [30, 0x1a, 0x5f, 139, 18] } });
      expect(failure(real.bytes)).toStrictEqual(['font-invalid', real.layout.topDict[1] - 1]);
    });

    it.each([
      ['a shortint', [28, 0xff, 0xff]],
      ['a longint', [29, 0xff, 0xff, 0xff, 0xff]],
      ['a two-byte negative integer', [251, 0]],
    ] as const)('reads %s as negative, refusing it as a Private size where read unsigned it would run past the table', (_, size) => {
      // The Top DICT's own Private operator is replaced by one with this size, whose offset is then set to the Private DICT's.
      const { bytes, layout } = tableOf({ ...NAME, omitOperators: [18], extraDict: { top: [...size, 29, 0, 0, 0, 0, 18] } });
      const end = layout.topDict[1];
      const table = patched(bytes, end - 5, int32(layout.privateDicts[0]?.[0] ?? 0));
      expect(failure(table)).toStrictEqual(['font-invalid', end - 1]);
    });

    it('refuses a Private offset past the end of the table and a Subrs offset that is not an integer', () => {
      const { bytes, layout } = tableOf(NAME);
      const field = need(layout.topOffsets.get(18));
      expect(failure(patched(bytes, field, int32(bytes.length + 1)))).toStrictEqual(['font-invalid', field + 4]);
      const real = tableOf({ ...NAME, subroutineDepth: 0, extraDict: { private: [30, 0x1a, 0x5f, 19] } });
      expect(failure(real.bytes)).toStrictEqual(['font-invalid', (real.layout.privateDicts[0]?.[1] ?? 0) - 1]);
    });

    it('refuses a Font DICT without a Private DICT', () => {
      const { bytes, layout } = tableOf({ ...CID, omitOperators: [18] });
      expect(failure(bytes)).toStrictEqual(['font-invalid', layout.fontDicts[0]?.[0]]);
    });

    it('counts Subrs from the start of the Private DICT and refuses one outside the table', () => {
      const { bytes, layout } = tableOf(NAME);
      const [start = 0] = layout.privateDicts[0] ?? [];
      const [field = 0] = layout.subrsOffsets;
      expect(int32At(bytes, field)).toBe((layout.localSubrs[0] ?? 0) - start);
      expect(failure(patched(bytes, field, int32(bytes.length - start)))).toStrictEqual(['font-invalid', field + 4]);
      expect(failure(patched(bytes, (layout.localSubrs[0] ?? 0) + 2, [0]))).toStrictEqual(['font-invalid', (layout.localSubrs[0] ?? 0) + 2]);
    });

    it('reads a Private DICT that two Font DICTs name once and refuses two that overlap', () => {
      const { bytes, layout } = tableOf(TWIN);
      const [first = 0, end = 0] = layout.privateDicts[0] ?? [];
      const [, second = 0] = layout.fontPrivateOffsets;
      expect(() => {
        checkCffTable(patched(bytes, second, int32(first)), GLYPHS);
      }).not.toThrow();
      expect(failure(patched(bytes, second, int32(first + 1)))).toStrictEqual(['font-invalid', second + 4]);
      // The second Private DICT then shares only the first one's last byte.
      expect(failure(patched(bytes, second, int32(end - 1)))).toStrictEqual(['font-invalid', second + 4]);
    });

    it('reads a local Subr INDEX that two Private DICTs name once and refuses two that overlap', () => {
      const { bytes, layout } = tableOf(TWIN);
      const [start = 0] = layout.privateDicts[0] ?? [];
      const [field = 0] = layout.subrsOffsets;
      const second = layout.localSubrs[1] ?? 0;
      expect(() => {
        checkCffTable(patched(bytes, field, int32(second - start)), GLYPHS);
      }).not.toThrow();
      expect(failure(patched(bytes, field, int32(second + 1 - start)))).toStrictEqual(['font-invalid', field + 4]);
      // The second INDEX holds one subroutine with an offSize of 1, so its offset array runs from its fourth byte to its fifth; one starting at the fifth overlaps that array and not the count.
      expect(bytes[second + 2]).toBe(1);
      expect(failure(patched(bytes, field, int32(second + 4 - start)))).toStrictEqual(['font-invalid', field + 4]);
    });

    it('refuses a local Subr INDEX whose data the data of another overlaps, by one byte, and accepts one right after it', () => {
      const { bytes, layout } = tableOf(TWIN);
      const [firstField = 0, secondField = 0] = layout.subrsOffsets;
      const [firstStart = 0] = layout.privateDicts[0] ?? [];
      const [secondStart = 0] = layout.privateDicts[1] ?? [];
      // At the end of the table: an INDEX of one one-byte subroutine, 0, from `end` to `end + 6`, then two zero bytes, so that a count-0 INDEX starts at `end + 5`, on that subroutine, and at `end + 6`, after it. Their offset arrays never overlap.
      const end = bytes.length;
      const outer = relocated(bytes, firstField, [0, 1, 1, 1, 2, 0, 0, 0]);
      const pointed = (table: Uint8Array): Uint8Array => patched(table, firstField, int32(end - firstStart));
      const inner = (at: number): Uint8Array => patched(pointed(outer), secondField, int32(at - secondStart));
      expect(failure(inner(end + 5))).toStrictEqual(['font-invalid', secondField + 4]);
      const layoutAfter = checkCffTable(inner(end + 6), GLYPHS);
      expect(layoutAfter.fontDicts.map(dict => [dict.privateDict.subrs?.start, dict.privateDict.subrs?.end])).toStrictEqual([
        [end, end + 6],
        [end + 6, end + 8],
      ]);
    });
  });

  it('reads a Private DICT that every Font DICT names once', () => {
    // 256 Font DICTs whose Private DICTs each hold 40 StemSnapH operators, and no subroutines.
    const { bytes, layout } = tableOf({
      ...CID,
      subroutineDepth: 0,
      keying: { kind: 'cid', fontDicts: Array.from({ length: 256 }, () => ({})) },
      extraDict: { private: Array.from({ length: 40 }, () => [139, 139, 12, 12]).flat() },
    });
    const [first = 0, end = 0] = layout.privateDicts[0] ?? [];
    let shared = bytes;
    for (const field of layout.fontPrivateOffsets) {
      shared = patched(shared, field, int32(first));
    }
    expect([readsOf(bytes) - readsOf(shared), end - first]).toStrictEqual([255 * (end - first), 164]);
  });

  describe('FDArray and FDSelect', () => {
    const fonts = (count: number): SyntheticCffOptions => ({ ...CID, keying: { kind: 'cid', fontDicts: Array.from({ length: count }, () => ({})) } });

    it('accepts 256 Font DICTs and refuses 257 or none', () => {
      expect(() => {
        checkCffTable(tableOf(fonts(256)).bytes, GLYPHS);
      }).not.toThrow();
      const over = tableOf(fonts(257));
      expect(failure(over.bytes)).toStrictEqual(['font-invalid', over.layout.fdArray]);
      const { bytes, layout } = tableOf(CID);
      const fdArray = layout.fdArray ?? 0;
      expect(failure(patched(bytes, fdArray, [0, 0]))).toStrictEqual(['font-invalid', fdArray]);
    });

    it.each([
      // Glyph 3 names FD 3 of three, in the fourth byte after the format, or in the third range after the format and range count.
      ['format 0', 0, 4],
      ['format 3', 3, 11],
    ] as const)('refuses an FD index past the FDArray in %s', (_, fdSelect, offset) => {
      const { bytes, layout } = tableOf({ ...CID, keying: { kind: 'cid', fontDicts: [{}, {}, {}], fdSelect }, malformed: 'missing-fd' });
      expect(failure(bytes)).toStrictEqual(['font-invalid', layout.auxiliary + offset]);
    });

    // Format 3 of the CID font: three ranges from glyphs 0, 1 and 3, then the sentinel 4.
    const { bytes, layout } = tableOf(CID);
    const select = layout.auxiliary;

    it.each([
      ['a format other than 0 and 3', 0, [4], 0],
      ['no ranges', 1, [0, 0], 1],
      ['a first range that does not start at glyph 0', 3, [0, 1], 3],
      ['a range that does not start after the one before it', 6, [0, 0], 6],
      ['a sentinel other than the glyph count', 12, [0, 5], 12],
      ['a sentinel below the glyph count', 12, [0, 3], 12],
      ['a last range that starts at the sentinel', 9, [0, 4], 9],
    ] as const)('refuses %s', (_, at, values, offset) => {
      expect([...bytes.subarray(select, select + 14)]).toStrictEqual([3, 0, 3, 0, 0, 0, 0, 1, 1, 0, 3, 2, 0, 4]);
      expect(failure(patched(bytes, select + at, values))).toStrictEqual(['font-invalid', select + offset]);
    });

    it.each([
      ['format 0', [0, 0, 1, 1]],
      ['format 3', [3, 0, 1, 0, 0, 0, 0]],
    ] as const)('refuses an FDSelect in %s cut short', (_, appended) => {
      expect(failure(relocated(bytes, need(layout.topOffsets.get(1237)), appended))).toStrictEqual(['font-truncated', bytes.length]);
    });
  });

  describe('layout', () => {
    // FD 1 has a FontMatrix and two local subroutines, FD 2 none, so a mix-up of Font DICTs or Private DICTs shows.
    const MIXED: SyntheticCffOptions = {
      ...CID,
      keying: {
        kind: 'cid',
        fontDicts: [
          { defaultWidthX: 500 },
          {
            nominalWidthX: 1500,
            fontMatrix: [0.5, 0, 0, 0.5, 0, 0],
            localSubrs: [
              [139, 11],
              [140, 141, 11],
            ],
          },
          { localSubrs: 'none' },
        ],
      },
    };

    it('returns where each structure of a CID-keyed font is, its Private DICTs and local Subr INDEXes by Font DICT', () => {
      const { bytes, layout } = tableOf(MIXED);
      const found = checkCffTable(bytes, GLYPHS);
      expect(found.keying).toBe('cid');
      expect(found.fdSelect).toBe(layout.auxiliary);
      expect([found.charStrings.start, found.charStrings.offsets, found.charStrings.count]).toStrictEqual([layout.charStrings, layout.charStrings + 3, GLYPHS]);
      expect(found.fontDicts.map(dict => extentOf(dict.operators))).toStrictEqual(layout.fontDicts);
      expect(found.fontDicts.map(dict => extentOf(dict.privateDict.operators))).toStrictEqual(layout.privateDicts);
      const subroutines = found.fontDicts.map(dict => {
        const subrs = dict.privateDict.subrs;
        return subrs === undefined ? undefined : Array.from({ length: subrs.count }, (_, index) => [...bytes.subarray(...objectAt(bytes, subrs, index))]);
      });
      expect(subroutines).toStrictEqual([
        [[5, 11]],
        [
          [139, 11],
          [140, 141, 11],
        ],
        undefined,
      ]);
      // Each operator's bytes run from its first operand to the end of the operator: FD 1's FontMatrix of six reals, and its Private offset as a 32-bit integer.
      const fontMatrix = found.fontDicts[1]?.operators.get(1207);
      const privateOffset = need(layout.fontPrivateOffsets[1]);
      expect(fontMatrix === undefined ? undefined : [...bytes.subarray(fontMatrix.start, fontMatrix.end)].slice(-2)).toStrictEqual([12, 7]);
      expect(fontMatrix?.operands).toStrictEqual([0.5, 0, 0, 0.5, 0, 0]);
      expect(fontMatrix?.end).toBe(found.fontDicts[1]?.operators.get(18)?.start);
      expect(found.fontDicts[1]?.operators.get(18)?.end).toBe(privateOffset + 5);
    });

    it('keeps the later of two equal operators, with its own bytes', () => {
      // FD 2's Private DICT, which has no Subrs: defaultWidthX 0 from the generator, then 600 appended at its end.
      const { bytes, layout } = tableOf({ ...MIXED, extraDict: { private: [248, 236, 20] } });
      const operator = checkCffTable(bytes, GLYPHS).fontDicts[2]?.privateDict.operators.get(20);
      const [, end = 0] = layout.privateDicts[2] ?? [];
      expect([operator?.operands, operator?.start, operator?.end]).toStrictEqual([[600], end - 3, end]);
    });

    it('gives Font DICTs that name one Private DICT the same one', () => {
      const { bytes, layout } = tableOf(TWIN);
      const [first = 0] = layout.privateDicts[0] ?? [];
      const found = checkCffTable(patched(bytes, need(layout.fontPrivateOffsets[1]), int32(first)), GLYPHS);
      expect(found.fontDicts[1]?.privateDict).toBe(found.fontDicts[0]?.privateDict);
    });

    it("returns a name-keyed font's Top DICT as its one Font DICT, which every glyph selects", () => {
      const { bytes, layout } = tableOf(NAME);
      const found = checkCffTable(bytes, GLYPHS);
      expect([found.keying, found.fdSelect, found.fontDicts.map(dict => [...extentOf(dict.operators), ...extentOf(dict.privateDict.operators)])]).toStrictEqual(
        ['name', undefined, [[...layout.topDict, ...(layout.privateDicts[0] ?? [])]]],
      );
      expect(found.topDict).toBe(found.fontDicts[0]?.operators);
      expect([0, 1, 2, 3].map(glyph => fdIndexOf(bytes, found, glyph))).toStrictEqual([0, 0, 0, 0]);
    });

    it.each([0, 3] as const)('gives each glyph the Font DICT FDSelect format %i names', format => {
      // FDs 2, 0, 0, 1: glyph 0 is not in FD 0, and the ranges of format 3 start at 0, 1 and 3.
      const glyphs = MIXED.glyphs.map((glyph, index) => ({ ...glyph, fd: [2, 0, 0, 1][index] ?? 0 }));
      const { bytes } = tableOf({ ...MIXED, glyphs, keying: { kind: 'cid', fontDicts: [{}, {}, {}], fdSelect: format } });
      const found = checkCffTable(bytes, GLYPHS);
      expect([0, 1, 2, 3].map(glyph => fdIndexOf(bytes, found, glyph))).toStrictEqual([2, 0, 0, 1]);
    });
  });
});

// What checkCffTable throws for a table of a bare program, whose glyph count is left to the CharStrings INDEX.
const bareFailure = (table: Uint8Array): readonly [ParseReason | undefined, number] => {
  try {
    checkCffTable(table, undefined);
  } catch (error) {
    if (error instanceof ParseError) {
      return [error.reason, error.offset];
    }
    throw error;
  }
  throw new Error('the table was accepted');
};

const lenient = (table: Uint8Array): CffLayout => checkCffTable(table, GLYPHS, 'lenient');

describe('checkCffTable in its lenient mode', () => {
  // The font's table with one fault, and where the strict mode refuses it.
  const sidAt = tableOf(NAME).layout.charset + 5;
  it.each([
    ['header offSize 0', NAME, (bytes: Uint8Array) => patched(bytes, 3, [0]), 3],
    ['a SID past the last string', NAME, (bytes: Uint8Array) => patched(bytes, sidAt, [1, 138]), sidAt],
  ] as const)('reads %s as the table without it', (_, options, damage, at) => {
    const { bytes } = tableOf(options);
    expect(failure(damage(bytes))).toStrictEqual(['font-invalid', at]);
    expect(lenient(damage(bytes))).toStrictEqual(checkCffTable(bytes, GLYPHS));
  });

  it.each([
    ['a wrong operand count of an operator that is not read', [139, 139, 12, 5], [[1205, [0, 0], [139, 139, 12, 5]]]],
    ['a wrong operand count of ROS', [139, 139, 12, 30], [[1230, [0, 0], [139, 139, 12, 30]]]],
    ['reserved bytes, with the operands before them', [140, 22, 141, 27, 142, 31, 143, 255, 144, 13], [[13, [5], [144, 13]]]],
    ['operands with no operator after them', [140, 13, 141], [[13, [1], [140, 13]]]],
  ] as const)('passes over %s in a DICT', (_, added, operators) => {
    const options = { ...CID, extraDict: { font: added } };
    const { bytes } = tableOf(options);
    expect(failure(bytes)[0]).toBe('font-invalid');
    // The Private operator comes before the added bytes.
    const [, ...rest] = lenient(bytes).fontDicts[0]?.operators ?? [];
    expect(rest.map(([key, { operands, start, end }]) => [key, operands, [...bytes.subarray(start, end)]])).toStrictEqual(operators);
  });

  it.each([
    ['FontMatrix', [139, 139, 12, 7]],
    ['defaultWidthX', [139, 139, 20]],
    ['CharstringType', [141, 141, 12, 6]],
  ] as const)('refuses a wrong operand count of %s, whose operands are read, as the strict mode does', (_, added) => {
    const { bytes } = tableOf(withTop(added));
    expect(() => lenient(bytes)).toThrow(ParseError);
    expect(() => lenient(bytes)).toThrow(expect.objectContaining({ reason: 'font-invalid', offset: failure(bytes)[1] }));
  });

  it.each([
    ['no charset', { ...CID, omitOperators: [15] }],
    ['ISOAdobe', { ...CID, predefinedCharset: 0 }],
    ['Expert', { ...CID, predefinedCharset: 1 }],
    ['ExpertSubset', { ...CID, predefinedCharset: 2 }],
  ] as const)('reads a CID-keyed font with %s, whose charset gives each glyph its index as its CID', (_, options) => {
    const { bytes } = tableOf(options);
    expect(failure(bytes)[0]).toBe('font-invalid');
    const charset = readCffCharset(bytes, lenient(bytes));
    expect(charset.kind === 'charset' ? [0, 1, 2, 3, 4].map(cid => charset.glyphOf(cid)) : charset.kind).toStrictEqual([0, 1, 2, 3, undefined]);
  });

  it('refuses a name-keyed font of more glyphs than its predefined charset names, and a charset or DICT cut short', () => {
    const { bytes } = tableOf(named(230, []));
    expect(() => checkCffTable(bytes, 230, 'lenient')).toThrow(expect.objectContaining({ reason: 'font-invalid' }));
    const name = tableOf(NAME);
    expect(() => lenient(relocated(name.bytes, need(name.layout.topOffsets.get(15)), [0, 1, 0x87, 1, 0x88, 1]))).toThrow(
      expect.objectContaining({ reason: 'font-truncated' }),
    );
    expect(() => lenient(tableOf(withTop([28, 1])).bytes)).toThrow(expect.objectContaining({ reason: 'font-invalid' }));
  });
});

describe('checkCffTable of a bare program', () => {
  const OTHER_COUNT: SyntheticCffOptions = { ...NAME, glyphs: Array.from({ length: 7 }, () => ({ advance: 500 })), characters: [] };

  it.each([
    ['a name-keyed font', NAME, GLYPHS],
    ['a name-keyed font of another glyph count', OTHER_COUNT, 7],
    ['a name-keyed font with the predefined ISOAdobe charset', { ...NAME, predefinedCharset: 0 }, GLYPHS],
    ['a CID-keyed font with FDSelect format 3', CID, GLYPHS],
    ['a CID-keyed font with FDSelect format 0', { ...CID, keying: { kind: 'cid', fontDicts: [{}, {}, {}], fdSelect: 0 } }, GLYPHS],
    ['a font of one glyph, .notdef', { ...NAME, glyphs: [{ advance: 500 }], characters: [] }, 1],
  ] as const)('takes the glyph count of %s from its CharStrings INDEX and reads what it reads with the same count from maxp', (_, options, count) => {
    const { bytes } = tableOf(options);
    const found = checkCffTable(bytes, undefined);
    expect(found.charStrings.count).toBe(count);
    expect(found).toStrictEqual(checkCffTable(bytes, count));
  });

  it.each([
    ['the charset cut short', (): Uint8Array => relocated(tableOf(NAME).bytes, need(tableOf(NAME).layout.topOffsets.get(15)), [0, 1, 0x87, 1, 0x88, 1])],
    ['an FDSelect with a sentinel past the CharStrings count', (): Uint8Array => patched(tableOf(CID).bytes, tableOf(CID).layout.auxiliary + 12, [0, 5])],
    ['an FDSelect with a sentinel below it', (): Uint8Array => patched(tableOf(CID).bytes, tableOf(CID).layout.auxiliary + 12, [0, 3])],
    [
      'an FD index past the FDArray',
      (): Uint8Array => tableOf({ ...CID, keying: { kind: 'cid', fontDicts: [{}, {}, {}], fdSelect: 0 }, malformed: 'missing-fd' }).bytes,
    ],
  ] as const)('refuses %s as it does with a maxp count equal to the CharStrings count', (_, build) => {
    const bytes = build();
    expect(bareFailure(bytes)).toStrictEqual(failure(bytes));
  });

  it('accepts an FDSelect whose sentinel is the CharStrings count', () => {
    const { bytes, layout } = tableOf(CID);
    expect([...bytes.subarray(layout.auxiliary + 12, layout.auxiliary + 14)]).toStrictEqual([0, GLYPHS]);
    expect(checkCffTable(bytes, undefined).charStrings.count).toBe(GLYPHS);
  });

  it('refuses a bare program with no charstrings at the CharStrings INDEX, in either keying', () => {
    const cid = tableOf({ ...CID, glyphs: [], keying: { kind: 'cid', fontDicts: [{}] } });
    expect(bareFailure(cid.bytes)).toStrictEqual(['font-invalid', cid.layout.charStrings]);
    const name = tableOf({ ...NAME, glyphs: [{ advance: 500 }] });
    expect(bareFailure(patched(name.bytes, name.layout.charStrings, [0, 0]))).toStrictEqual(['font-invalid', name.layout.charStrings]);
  });

  it('keeps checking an OpenType table against maxp: a count that differs is refused at the CharStrings INDEX, and a count of 0 matches an empty INDEX', () => {
    const { bytes, layout } = tableOf(NAME);
    expect(failure(bytes, GLYPHS - 1)).toStrictEqual(['font-invalid', layout.charStrings]);
    expect(failure(bytes, GLYPHS + 1)).toStrictEqual(['font-invalid', layout.charStrings]);
    const empty = patched(bytes, layout.charStrings, [0, 0]);
    expect(checkCffTable(empty, 0).charStrings.count).toBe(0);
    expect(failure(empty, 1)).toStrictEqual(['font-invalid', layout.charStrings]);
  });

  it('exposes the String INDEX, whose objects are the strings after the 391 standard ones', () => {
    const { bytes } = tableOf(NAME);
    const { strings } = checkCffTable(bytes, undefined);
    expect(Array.from({ length: strings.count }, (_, index) => String.fromCodePoint(...bytes.subarray(...objectAt(bytes, strings, index))))).toStrictEqual([
      'glyph1',
      'glyph2',
      'glyph3',
    ]);
  });
});
