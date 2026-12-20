import type { SyntheticFontOptions } from './syntheticTrueType.ts';

import { bytesOf, i16, syntheticFontBox, syntheticFontTables, syntheticSfnt, tag, u16, u32 } from './syntheticTrueType.ts';

/** A glyph's advance, optional rectangle in font units, and CFF identifiers. */
export interface SyntheticCffGlyph {
  readonly advance: number;
  readonly box?: readonly [number, number, number, number];
  readonly vertical?: { readonly advance: number; readonly topSideBearing: number };
  /** The charset's CID, by default the glyph index. */
  readonly cid?: number;
  /** The FDSelect index, by default 0. */
  readonly fd?: number;
  /** A standard string ID for a name-keyed glyph, which otherwise gets a generated name. */
  readonly sid?: number;
  /** A custom string for a name-keyed glyph without `sid`, in place of the generated name. */
  readonly name?: string;
  /** A complete Type 2 program in place of the generated charstring, with the advance and box still used for the OpenType metrics. */
  readonly data?: ReadonlyArray<number>;
}

/** CFF Private DICT width values, both 0 by default. */
interface SyntheticCffWidths {
  readonly defaultWidthX?: number;
  readonly nominalWidthX?: number;
}

/** One FDArray entry with its own Private DICT and optional FontMatrix. */
interface SyntheticCffFontDict extends SyntheticCffWidths {
  readonly fontMatrix?: readonly [number, number, number, number, number, number];
  /** DICT bytes appended to this Private DICT after any `extraDict.private` bytes, before its Subrs operator. */
  readonly privateBytes?: ReadonlyArray<number>;
  /** The local subroutines of this Private DICT in place of the generated ones: an INDEX of these, which may be empty, or `none` for no Subrs operator. */
  readonly localSubrs?: ReadonlyArray<ReadonlyArray<number>> | 'none';
}

type SyntheticCffKeying =
  | (SyntheticCffWidths & {
      readonly kind: 'name';
      /** The Encoding codes for glyphs 1 onward, empty by default, or the predefined Standard (offset 0) or Expert (offset 1) encoding. */
      readonly encoding?: ReadonlyArray<number> | 'standard' | 'expert';
      /** The format of a custom Encoding, 0 by default: format 1 writes the codes as ranges of consecutive codes. */
      readonly encodingFormat?: 0 | 1;
      /** Supplements of a custom Encoding: a code and the SID of the glyph it also selects. */
      readonly supplements?: ReadonlyArray<readonly [number, number]>;
    })
  | {
      readonly kind: 'cid';
      /** Registry, ordering and supplement, defaulting to Adobe-Identity-0. */
      readonly ros?: readonly [string, string, number];
      readonly fontDicts: ReadonlyArray<SyntheticCffFontDict>;
      /** Format 3 by default. */
      readonly fdSelect?: 0 | 3;
    };

type SyntheticCffDamage =
  | 'decreasing-index-offsets'
  | 'index-offsize-zero'
  | 'index-offsize-five'
  | 'dict-operand-underflow'
  | 'missing-fd'
  | 'unterminated-charstring'
  | 'two-names'
  | 'two-top-dicts';

/** DICT bytes appended to the Top DICT, to each Font DICT, and to each Private DICT before its Subrs operator. */
interface SyntheticCffDictBytes {
  readonly top?: ReadonlyArray<number>;
  readonly font?: ReadonlyArray<number>;
  readonly private?: ReadonlyArray<number>;
}

/** The OpenType metrics and CFF structures of a synthetic font. */
export interface SyntheticCffOptions extends Pick<
  SyntheticFontOptions,
  'name' | 'characters' | 'unitsPerEm' | 'ascender' | 'descender' | 'os2' | 'post' | 'gsub' | 'omit'
> {
  /** Glyphs in index order, starting with .notdef. */
  readonly glyphs: ReadonlyArray<SyntheticCffGlyph>;
  /** Name-keyed by default. */
  readonly keying?: SyntheticCffKeying;
  /** Charset format, 0 by default. */
  readonly charsetFormat?: 0 | 1 | 2;
  /** A predefined charset named by its offset in place of the written one: 0 ISOAdobe, 1 Expert, 2 ExpertSubset. */
  readonly predefinedCharset?: 0 | 1 | 2;
  /** Subroutine calls nested beneath a generated outline, 0 by default (Type 2 permits at most 10), with a local subroutine at the end of chains of at least two calls. */
  readonly subroutineDepth?: number;
  /** The global subroutines in place of the generated ones: an INDEX of these, which may be empty. */
  readonly globalSubrs?: ReadonlyArray<ReadonlyArray<number>>;
  /** One malformed structure, affecting the last glyph for the FDSelect and charstring variants. */
  readonly malformed?: SyntheticCffDamage;
  /** hdrSize, 4 by default; a larger header is padded with zero bytes. */
  readonly headerSize?: number;
  /** The smallest OffSize of every INDEX that holds objects, 1 by default, so that offsets can be wider than the data needs. */
  readonly offSize?: 1 | 2 | 3 | 4;
  /** Whether a unitsPerEm other than 1,000 is written as a Top DICT FontMatrix; true by default. */
  readonly topFontMatrix?: boolean;
  /** Operators left out of the Top DICT and the Font DICTs, by key: the operator byte, or 1200 plus the second byte of an escaped operator. */
  readonly omitOperators?: ReadonlyArray<number>;
  readonly extraDict?: SyntheticCffDictBytes;
  /** Includes vhea and vmtx, and adds VORG when a default origin is supplied. */
  readonly vertical?:
    | true
    | {
        readonly defaultOriginY: number;
        readonly origins?: ReadonlyArray<readonly [number, number]>;
      };
}

const card8 = (value: number): number => {
  if (!Number.isInteger(value) || value < 0 || value > 255) {
    throw new RangeError(`Invalid CFF Card8 ${String(value)}`);
  }
  return value;
};

const card16 = (value: number): Array<number> => {
  if (value < 0) {
    throw new RangeError(`Invalid CFF Card16 ${String(value)}`);
  }
  return u16(value);
};

// Adobe Technical Note #5176, §5: an INDEX with no objects is just a zero count, otherwise it has one-based offsets and an end offset.
const index = (objects: ReadonlyArray<ReadonlyArray<number>>, minimum = 1): Array<number> => {
  if (objects.length === 0) {
    return [0, 0];
  }
  const offsets = [1];
  let end = 1;
  for (const object of objects) {
    end += object.length;
    offsets.push(end);
  }
  const offSize = Math.max(minimum, end <= 0xff ? 1 : end <= 0xff_ff ? 2 : end <= 0xff_ff_ff ? 3 : 4);
  return [...u16(objects.length), offSize, ...offsets.flatMap(offset => bytesOf(offset, offSize)), ...objects.flat()];
};

// The bytes before the data of a non-empty INDEX: count, offSize and the offset array.
const indexHeader = (count: number, offSize: number): number => 3 + (count + 1) * offSize;

// Adobe Technical Note #5177, §3: Type 2 integer operands, including the shortint form shared with CFF DICTs.
const type2Integer = (value: number): Array<number> => {
  if (!Number.isInteger(value)) {
    throw new RangeError(`Invalid Type 2 integer ${String(value)}`);
  }
  if (value >= -107 && value <= 107) {
    return [value + 139];
  }
  if (Math.abs(value) <= 1131) {
    const magnitude = Math.abs(value) - 108;
    return [(value < 0 ? 251 : 247) + (magnitude >> 8), magnitude & 255];
  }
  return [28, ...i16(value)];
};

// Adobe Technical Note #5177, 4.1 and 4.5: the operand of a moveto pushed as a product of Type 2 integers, combined with mul (12 24).
const product = (factors: ReadonlyArray<number>): Array<number> =>
  factors.length === 0 ? type2Integer(0) : factors.flatMap((factor, index) => [...type2Integer(factor), ...(index === 0 ? [] : [12, 24])]);

/** Type 2 charstring bytes that push 2 to the power `exponent`, an integer from 0 to 1,023, as a product of integers combined with mul (Adobe Technical Note #5177, 4.5), so that a charstring can hold numbers near the largest double. */
export const charstringPowerOfTwo = (exponent: number): Array<number> =>
  product([...Array.from({ length: Math.floor(exponent / 14) }, () => 16_384), 2 ** (exponent % 14)]);

/** A Type 2 charstring that moves to (the product of `x`, the product of `y`), each an empty list for 0, and draws a line 100 units up and one 100 units right from there. */
export const charstringAt = (x: ReadonlyArray<number>, y: ReadonlyArray<number>): Array<number> => [
  ...product(x),
  ...product(y),
  21,
  ...type2Integer(0),
  ...type2Integer(100),
  5,
  ...type2Integer(100),
  ...type2Integer(0),
  5,
  14,
];

// Adobe Technical Note #5176, §4: DICT integers can also use a signed 32-bit operand, and real numbers use nibbles.
const dictLong = (value: number): Array<number> => {
  if (value > 0x7f_ff_ff_ff) {
    throw new RangeError(`Invalid CFF DICT integer ${String(value)}`);
  }
  return [29, ...u32(value)];
};

/** A CFF DICT operand: the shortest integer form, a 32-bit integer, or a real number in nibbles (Adobe Technical Note #5176, §4). */
export const dictNumber = (value: number): Array<number> => {
  if (Number.isInteger(value) && value >= -0x80_00_00_00 && value <= 0x7f_ff_ff_ff) {
    return value >= -32_768 && value <= 32_767 ? type2Integer(value) : dictLong(value);
  }
  if (!Number.isFinite(value)) {
    throw new RangeError(`Invalid CFF real number ${String(value)}`);
  }
  const digits = String(value).replace('e-', 'C').replace(/e\+?/u, 'B').replace('.', 'A').replace('-', 'E') + 'F';
  const padded = digits.length % 2 === 0 ? digits : digits + 'F';
  return [30, ...(padded.match(/../gu) ?? []).map(pair => Number.parseInt(pair, 16))];
};

const fontMatrix = (matrix: NonNullable<SyntheticCffFontDict['fontMatrix']>): Array<number> => [...matrix.flatMap(dictNumber), 12, 7];

// Adobe Technical Note #5176, §13: format 0 lists identifiers, while formats 1 and 2 encode runs of identifiers with byte or word nLeft.
const charset = (ids: ReadonlyArray<number>, format: 0 | 1 | 2): Array<number> => {
  if (format === 0) {
    return [format, ...ids.flatMap(card16)];
  }
  const bytes: Array<number> = [format];
  let first = ids[0];
  let nLeft = 0;
  for (const id of ids.slice(1)) {
    if (first !== undefined && id === first + nLeft + 1 && (format === 2 || nLeft < 255)) {
      nLeft++;
    } else {
      if (first !== undefined) {
        bytes.push(...card16(first), ...bytesOf(nLeft, format));
      }
      first = id;
      nLeft = 0;
    }
  }
  if (first !== undefined) {
    bytes.push(...card16(first), ...bytesOf(nLeft, format));
  }
  return bytes;
};

// Adobe Technical Note #5176, §12: Encoding format 1, a count of ranges, each a first code and the count of consecutive codes after it.
const encodingRanges = (codes: ReadonlyArray<number>): Array<number> => {
  const ranges: Array<[number, number]> = [];
  for (const code of codes) {
    const last = ranges.at(-1);
    if (last !== undefined && code === last[0] + last[1] + 1 && last[1] < 255) {
      last[1]++;
    } else {
      ranges.push([code, 0]);
    }
  }
  return [card8(ranges.length), ...ranges.flatMap(([first, left]) => [card8(first), card8(left)])];
};

// Adobe Technical Note #5176, §19: format 0 lists one FD per glyph, while format 3 uses GID ranges and a sentinel.
const select = (fds: ReadonlyArray<number>, format: 0 | 3): Array<number> => {
  if (format === 0) {
    return [format, ...fds.map(card8)];
  }
  const ranges = fds.flatMap((fd, gid) => (fd === fds[gid - 1] ? [] : [...u16(gid), card8(fd)]));
  return [format, ...u16(ranges.length / 3), ...ranges, ...u16(fds.length)];
};

// Adobe Technical Note #5176, §16 and Adobe Technical Note #5177, §2.3 and §4.7: operands for callsubr and callgsubr are relative to the INDEX bias.
const subrBias = (count: number): number => (count < 1240 ? 107 : count < 33_900 ? 1131 : 32_768);

const globalSubrs = (count: number, hasLocals: boolean, minimum: number): Array<number> =>
  index(
    Array.from({ length: count }, (_, i) => {
      if (i + 1 < count) {
        return [...type2Integer(i + 1 - subrBias(count)), 29, 11];
      }
      return hasLocals ? [...type2Integer(-subrBias(1)), 10, 11] : [5, 11];
    }),
    minimum,
  );

// Adobe Technical Note #5177, §4.1 and §4.2: a width different from defaultWidthX is written as a delta from nominalWidthX before rmoveto or endchar.
const charstring = (glyph: SyntheticCffGlyph, widths: SyntheticCffWidths, globals: number, unterminated: boolean): Array<number> => {
  if (glyph.data !== undefined) {
    return glyph.data.map(card8).slice(0, unterminated && glyph.data.at(-1) === 14 ? -1 : undefined);
  }
  const width = glyph.advance === (widths.defaultWidthX ?? 0) ? [] : type2Integer(glyph.advance - (widths.nominalWidthX ?? 0));
  const bytes = [...width];
  if (glyph.box !== undefined) {
    const [xMin, yMin, xMax, yMax] = glyph.box;
    const dx = xMax - xMin;
    const dy = yMax - yMin;
    bytes.push(
      ...[xMin, yMin].flatMap(type2Integer),
      21,
      ...[dx, 0, 0, dy, -dx, 0, 0, -dy].flatMap(type2Integer),
      ...(globals === 0 ? [5] : [...type2Integer(-subrBias(globals)), 29]),
    );
  }
  if (!unterminated) {
    bytes.push(14);
  }
  return bytes;
};

const glyphIdentifiers = (glyphs: ReadonlyArray<SyntheticCffGlyph>, cid: boolean, names: Array<Array<number>>): Array<number> => {
  const ids = new Set<number>();
  return glyphs.slice(1).map((glyph, i) => {
    let id = cid ? (glyph.cid ?? i + 1) : glyph.sid;
    if (id === undefined) {
      // Adobe Technical Note #5176, §10 and Appendix A: custom strings start at SID 391.
      id = 391 + names.length;
      names.push(tag(glyph.name ?? `glyph${String(i + 1)}`));
    }
    if (!Number.isInteger(id) || id < 1 || id > (cid ? 65_535 : 64_999) || ids.has(id) || (!cid && glyph.sid !== undefined && id >= 391)) {
      throw new RangeError(`Invalid CFF charset identifier ${String(id)}`);
    }
    ids.add(id);
    return id;
  });
};

/** Where the structures of a synthetic CFF table start, as offsets in the table. */
export interface SyntheticCffLayout {
  /** The Top DICT's data, from its first byte to the byte after its last. */
  readonly topDict: readonly [number, number];
  readonly charset: number;
  readonly charStrings: number;
  /** The Encoding of a name-keyed font or the FDSelect of a CID-keyed one. */
  readonly auxiliary: number;
  /** The FDArray INDEX of a CID-keyed font, or undefined. */
  readonly fdArray: number | undefined;
  /** Each Font DICT's data, from its first byte to the byte after its last; empty for a name-keyed font. */
  readonly fontDicts: ReadonlyArray<readonly [number, number]>;
  /** Each Private DICT's data, from its first byte to the byte after its last, in FDArray order. */
  readonly privateDicts: ReadonlyArray<readonly [number, number]>;
  /** The first byte of the local Subr INDEX of each Private DICT that has one. */
  readonly localSubrs: ReadonlyArray<number>;
  /** The four value bytes of each Top DICT offset written as a 32-bit integer: charset (15), CharStrings (17), Encoding (16), the Private offset (18), FDArray (1236) and FDSelect (1237). */
  readonly topOffsets: ReadonlyMap<number, number>;
  /** The four value bytes of the Private offset in each Font DICT, and of the Subrs offset in each Private DICT that has local subroutines. */
  readonly fontPrivateOffsets: ReadonlyArray<number>;
  readonly subrsOffsets: ReadonlyArray<number>;
}

/** A synthetic CFF table and its layout. */
export interface SyntheticCffTable {
  readonly bytes: Uint8Array;
  readonly layout: SyntheticCffLayout;
}

const escape = (operator: number): number => 1200 + operator;

/** An operator of a DICT under construction: its key, as `omit` names it, its operand and operator bytes, and where in them the value of an offset written as a 32-bit integer starts. */
interface DictPart {
  readonly key: number;
  readonly bytes: ReadonlyArray<number>;
  readonly long?: number;
}

const part = (key: number, operands: ReadonlyArray<number>, operator: ReadonlyArray<number>): DictPart => ({ key, bytes: [...operands, ...operator] });

// An operator whose last operand is an offset, written at a fixed width.
const offsetPart = (key: number, operands: ReadonlyArray<number>, offset: number, operator: ReadonlyArray<number>): DictPart => ({
  key,
  bytes: [...operands, ...dictLong(offset), ...operator],
  long: operands.length + 1,
});

interface FdArrayBytes {
  readonly bytes: Array<number>;
  readonly dicts: ReadonlyArray<DictBytes>;
}

interface DictBytes {
  readonly bytes: Array<number>;
  /** The offset in the DICT of each 32-bit offset value, by operator key. */
  readonly longs: ReadonlyMap<number, number>;
}

const dictOf = (parts: ReadonlyArray<DictPart>, omit: ReadonlySet<number>, extra: ReadonlyArray<number>): DictBytes => {
  const bytes: Array<number> = [];
  const longs = new Map<number, number>();
  for (const { key, bytes: partBytes, long } of parts) {
    if (omit.has(key)) {
      continue;
    }
    if (long !== undefined) {
      longs.set(key, bytes.length + long);
    }
    bytes.push(...partBytes);
  }
  bytes.push(...extra);
  return { bytes, longs };
};

// Adobe Technical Note #5176, §2, §6–§10 and §14: the CFF header and four initial INDEXes precede the data addressed by the Top DICT.
export const syntheticCffTable = (options: SyntheticCffOptions): SyntheticCffTable => {
  const {
    glyphs,
    keying = { kind: 'name' },
    malformed,
    subroutineDepth = 0,
    unitsPerEm = 1000,
    headerSize = 4,
    offSize: minimum = 1,
    extraDict = {},
  } = options;
  // Only the global INDEX grows with depth, and its count is a Card16.
  if (!Number.isInteger(subroutineDepth) || subroutineDepth < 0 || subroutineDepth > 65_536) {
    throw new RangeError('Invalid CFF subroutine depth');
  }
  if (!Number.isInteger(headerSize) || headerSize < 4 || headerSize > 255) {
    throw new RangeError('Invalid CFF hdrSize');
  }
  const omit = new Set(options.omitOperators);
  const cid = keying.kind === 'cid';
  const fontDicts = cid ? keying.fontDicts : [keying];
  // The FDArray is an INDEX, whose count is a Card16; FDSelect can only name the first 256.
  if (fontDicts.length === 0 || fontDicts.length > 65_535 || (malformed === 'missing-fd' && !cid)) {
    throw new RangeError('Invalid CFF font dictionary count');
  }
  const fds = glyphs.map(glyph => (cid ? (glyph.fd ?? 0) : 0));
  const hasLocals = subroutineDepth > 1;
  const globals = subroutineDepth - Number(hasLocals);
  const charstrings = index(
    glyphs.map((glyph, gid) => {
      const fd = fontDicts[fds[gid] ?? 0];
      if (fd === undefined) {
        throw new RangeError(`Missing CFF font dictionary for glyph ${String(gid)}`);
      }
      return charstring(glyph, fd, globals, malformed === 'unterminated-charstring' && gid === glyphs.length - 1);
    }),
    minimum,
  );
  // Keep the offset array the same size so that only the intended INDEX field is malformed.
  if (malformed === 'decreasing-index-offsets') {
    const offSize = charstrings[2] ?? 1;
    charstrings.fill(0, 3 + offSize, 3 + offSize * 2);
  } else if (malformed === 'index-offsize-zero' || malformed === 'index-offsize-five') {
    charstrings[2] = malformed === 'index-offsize-zero' ? 0 : 5;
  }
  const strings: Array<Array<number>> = [];
  const [registry, ordering, supplement] = cid ? (keying.ros ?? ['Adobe', 'Identity', 0]) : ['', '', 0];
  if (cid) {
    strings.push(tag(registry), tag(ordering));
  }
  const ids = glyphIdentifiers(glyphs, cid, strings);
  const charsetBytes = charset(ids, options.charsetFormat ?? 0);
  const names = index(malformed === 'two-names' ? [tag(options.name), tag(options.name)] : [tag(options.name)], minimum);
  const stringIndex = index(strings, minimum);
  const globalIndex = options.globalSubrs === undefined ? globalSubrs(globals, hasLocals, minimum) : index(options.globalSubrs, minimum);
  const values = (widths: SyntheticCffWidths & { readonly privateBytes?: ReadonlyArray<number> }): Array<number> => [
    ...dictNumber(widths.defaultWidthX ?? 0),
    20,
    ...dictNumber(widths.nominalWidthX ?? 0),
    21,
    ...(extraDict.private ?? []),
    ...(widths.privateBytes ?? []),
  ];
  // Adobe Technical Note #5176, §15 and §16: Subrs is relative to the start of the Private DICT and points just past its last byte.
  const locals = fontDicts.map(fd => {
    const custom = 'localSubrs' in fd ? fd.localSubrs : undefined;
    if (custom === undefined) {
      return hasLocals ? index([[5, 11]], minimum) : undefined;
    }
    return custom === 'none' ? undefined : index(custom, minimum);
  });
  const privates = fontDicts.map((fd, at) => {
    const head = values(fd);
    return locals[at] === undefined ? head : [...head, ...dictLong(head.length + 6), 19];
  });
  const privateData = privates.flatMap((bytes, at) => [...bytes, ...(locals[at] ?? [])]);
  let auxiliary: Array<number>;
  if (cid) {
    if (malformed === 'missing-fd') {
      fds[glyphs.length - 1] = fontDicts.length;
    }
    auxiliary = select(fds, keying.fdSelect ?? 3);
  } else {
    // Adobe Technical Note #5176, §12: format 0 assigns each code to the next glyph after .notdef, format 1 does so with ranges of consecutive codes, and supplements follow when the format byte's high bit is set.
    const codes = typeof keying.encoding === 'string' ? [] : (keying.encoding ?? []);
    if (codes.length >= glyphs.length || new Set(codes).size !== codes.length) {
      throw new RangeError('Invalid CFF Encoding codes');
    }
    const supplements = keying.supplements ?? [];
    const high = supplements.length === 0 ? 0 : 0x80;
    const body = keying.encodingFormat === 1 ? [card8(1 | high), ...encodingRanges(codes)] : [card8(high), card8(codes.length), ...codes.map(card8)];
    auxiliary = [...body, ...(high === 0 ? [] : [card8(supplements.length), ...supplements.flatMap(([code, sid]) => [card8(code), ...card16(sid)])])];
  }
  // Adobe Technical Note #5176, §9 and §18: CID-keyed fonts start with ROS and reference FDArray and FDSelect in place of Encoding and Private.
  // Keep DICT offsets at a fixed width so calculating their values cannot change the size of either INDEX.
  const topDict = (charsetAt: number, charstringsAt: number, auxiliaryAt: number): DictBytes =>
    dictOf(
      [
        ...(cid ? [part(escape(30), [...dictNumber(391), ...dictNumber(392), ...dictNumber(supplement)], [12, 30])] : []),
        part(escape(6), [141], [12, 6]),
        ...(unitsPerEm === 1000 || options.topFontMatrix === false ? [] : [part(escape(7), fontMatrix([1 / unitsPerEm, 0, 0, 1 / unitsPerEm, 0, 0]), [])]),
        part(5, malformed === 'dict-operand-underflow' ? [] : syntheticFontBox(glyphs).flatMap(dictNumber), [5]),
        options.predefinedCharset === undefined ? offsetPart(15, [], charsetAt, [15]) : part(15, dictNumber(options.predefinedCharset), [15]),
        offsetPart(17, [], charstringsAt, [17]),
        ...(cid
          ? [
              part(escape(34), dictNumber(Math.max(0, ...ids) + 1), [12, 34]),
              offsetPart(escape(36), [], auxiliaryAt + auxiliary.length, [12, 36]),
              offsetPart(escape(37), [], auxiliaryAt, [12, 37]),
            ]
          : [
              keying.encoding === 'standard' || keying.encoding === 'expert'
                ? part(16, dictNumber(keying.encoding === 'standard' ? 0 : 1), [16])
                : offsetPart(16, [], auxiliaryAt, [16]),
              offsetPart(18, dictNumber(privates[0]?.length ?? 0), auxiliaryAt + auxiliary.length, [18]),
            ]),
      ],
      omit,
      extraDict.top ?? [],
    );
  const fdArray = (start: number): FdArrayBytes => {
    let at = start;
    const dicts = privates.map((bytes, fd) => {
      const matrix = cid ? keying.fontDicts[fd]?.fontMatrix : undefined;
      const dict = dictOf(
        [...(matrix === undefined ? [] : [part(escape(7), fontMatrix(matrix), [])]), offsetPart(18, dictNumber(bytes.length), at, [18])],
        omit,
        extraDict.font ?? [],
      );
      at += bytes.length + (locals[fd]?.length ?? 0);
      return dict;
    });
    return {
      bytes: index(
        dicts.map(dict => dict.bytes),
        minimum,
      ),
      dicts,
    };
  };
  const topCount = malformed === 'two-top-dicts' ? 2 : 1;
  const tops = (dict: ReadonlyArray<number>): Array<Array<number>> => Array.from({ length: topCount }, () => [...dict]);

  const header = [1, 0, headerSize, 4, ...Array.from({ length: headerSize - 4 }, () => 0)];
  const charsetAt = header.length + names.length + index(tops(topDict(0, 0, 0).bytes), minimum).length + stringIndex.length + globalIndex.length;
  const charstringsAt = charsetAt + charsetBytes.length;
  const auxiliaryAt = charstringsAt + charstrings.length;
  const finalTop = topDict(charsetAt, charstringsAt, auxiliaryAt);
  const top = index(tops(finalTop.bytes), minimum);
  const fdArrayAt = auxiliaryAt + auxiliary.length;
  const fonts = cid ? fdArray(fdArrayAt + fdArray(0).bytes.length) : undefined;
  const fontBytes = fonts?.bytes ?? [];
  const privateAt = fdArrayAt + fontBytes.length;
  const topStart = header.length + names.length + indexHeader(topCount, top[2] ?? 1);
  const fontStarts: Array<readonly [number, number]> = [];
  if (fonts !== undefined) {
    let at = fdArrayAt + indexHeader(fonts.dicts.length, fontBytes[2] ?? 1);
    for (const dict of fonts.dicts) {
      fontStarts.push([at, at + dict.bytes.length]);
      at += dict.bytes.length;
    }
  }
  let privateStart = privateAt;
  const privateStarts = privates.map((bytes, at) => {
    const range = [privateStart, privateStart + bytes.length] as const;
    privateStart += bytes.length + (locals[at]?.length ?? 0);
    return range;
  });
  const bytes = [...header, ...names, ...top, ...stringIndex, ...globalIndex, ...charsetBytes, ...charstrings, ...auxiliary, ...fontBytes, ...privateData];
  return {
    bytes: new Uint8Array(bytes),
    layout: {
      topDict: [topStart, topStart + finalTop.bytes.length],
      charset: charsetAt,
      charStrings: charstringsAt,
      auxiliary: auxiliaryAt,
      fdArray: cid ? fdArrayAt : undefined,
      fontDicts: fontStarts,
      privateDicts: privateStarts,
      localSubrs: privateStarts.flatMap(([, end], at) => (locals[at] === undefined ? [] : [end])),
      topOffsets: new Map([...finalTop.longs].map(([key, at]) => [key, topStart + at] as const)),
      fontPrivateOffsets:
        fonts === undefined
          ? []
          : fonts.dicts.flatMap((dict, fd) => {
              const at = dict.longs.get(18);
              const start = fontStarts[fd]?.[0];
              return at === undefined || start === undefined ? [] : [start + at];
            }),
      subrsOffsets: privateStarts.flatMap(([, end], at) => (locals[at] === undefined ? [] : [end - 5])),
    },
  };
};

// OpenType VORG, Table format: version 1.0 and a default origin, with per-glyph overrides in glyph index order.
const vorg = (glyphs: number, defaultOriginY: number, origins: ReadonlyArray<readonly [number, number]>): Array<number> => {
  const records = origins.toSorted(([left], [right]) => left - right);
  const bytes = [...u16(1, 0), ...i16(defaultOriginY), ...u16(records.length)];
  let previous = -1;
  for (const [glyph, origin] of records) {
    if (glyph <= previous || glyph >= glyphs) {
      throw new RangeError(`Invalid VORG glyph index ${String(glyph)}`);
    }
    bytes.push(...card16(glyph), ...i16(origin));
    previous = glyph;
  }
  return bytes;
};

/** Writes one synthetic CFF 1 font in an OpenType sfnt. */
export const syntheticCff = (options: SyntheticCffOptions): Uint8Array => {
  const { glyphs, vertical } = options;
  const common = syntheticFontTables(options, 'cff', vertical !== undefined).filter(([name]) => options.omit?.includes(name) !== true);
  return syntheticSfnt(
    [
      ...common,
      ['CFF ', [...syntheticCffTable(options).bytes]],
      // OpenType maxp, version 0.5: only numGlyphs follows the version.
      ['maxp', [...u32(0x00_00_50_00), ...u16(glyphs.length)]],
      ...(typeof vertical === 'object' ? [['VORG', vorg(glyphs.length, vertical.defaultOriginY, vertical.origins ?? [])] as const] : []),
    ],
    'cff',
  );
};
