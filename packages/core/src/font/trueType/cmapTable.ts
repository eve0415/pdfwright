import { ParseError } from '../../error/parseError.ts';
import { ResourceLimitError } from '../../error/resourceLimitError.ts';

import { findTable, sfntReader } from './sfnt.ts';

/**
 * The Unicode `cmap` subtable of an embedded TrueType or OpenType program, and its format 14 variation sequences.
 * Only the table directory and the `cmap` table are read; every offset and count is checked against the bytes present, so a damaged program gives a reason instead of an exception.
 * The table formats follow the OpenType specification's `cmap` chapter (formats 4, 12 and 14).
 */
export interface TrueTypeCmap {
  /** The platform and encoding identifiers and the format of the subtable read. */
  readonly platform: number;
  readonly encoding: number;
  readonly format: 4 | 12;
  /** The glyph index the subtable maps a Unicode code point to, or undefined when it maps it to nothing or to glyph 0. */
  readonly glyph: (codePoint: number) => number | undefined;
  /** Whether the subtable maps some code point to a glyph index, false for glyph 0. The first call builds the set of the glyph indexes mapped, 8,192 bytes, which the cmap keeps. */
  readonly mapsGlyph: (glyphIndex: number) => boolean;
  /** For a variation sequence of format 14: `default` when the base character's own glyph is used, the glyph index of a non-default variant, or undefined when the sequence is not listed. */
  readonly variant: (codePoint: number, selector: number) => number | 'default' | undefined;
}

export type CmapReading =
  | { readonly kind: 'cmap'; readonly cmap: TrueTypeCmap }
  | { readonly kind: 'absent' }
  | { readonly kind: 'unreadable'; readonly reason: string };

interface Segment {
  readonly start: number;
  readonly end: number;
  readonly delta: number;
  /** The byte offset in the subtable of the glyph for `start`, or 0 when the delta applies to the code point itself. */
  readonly glyphs: number;
}

const bySearch = <T extends { readonly start: number; readonly end: number }>(items: ReadonlyArray<T>, key: number): T | undefined => {
  let first = 0;
  let last = items.length - 1;
  while (first <= last) {
    const middle = Math.floor((first + last) / 2);
    const item = items[middle];
    if (item === undefined) {
      return undefined;
    }
    if (key < item.start) {
      last = middle - 1;
    } else if (key > item.end) {
      first = middle + 1;
    } else {
      return item;
    }
  }
  return undefined;
};

// Ranges for a binary search, in increasing order and disjoint. The specification requires both of a subtable's ranges, but fonts break it, such as with segments that share a code or a closing segment written twice, and FreeType reads them.
// Such ranges are sorted by their starts, those that start together in the order listed, and each is cut to the codes past the ones before it, so that a code takes the first range that holds it and no code is lost; `cut` gives a range from a later start.
const disjoint = <T extends { readonly start: number; readonly end: number }>(ranges: Array<T>, cut: (range: T, start: number) => T): ReadonlyArray<T> => {
  let covered = -1;
  if (
    ranges.every(({ start, end }) => {
      const follows = start > covered;
      covered = end;
      return follows;
    })
  ) {
    return ranges;
  }
  covered = -1;
  const kept: Array<T> = [];
  for (const range of ranges.sort((left, right) => left.start - right.start)) {
    if (range.end > covered) {
      kept.push(range.start > covered ? range : cut(range, covered + 1));
      covered = range.end;
    }
  }
  return kept;
};

// The last glyph index a PDF font can draw: a CID, and the entries of a CIDToGIDMap, have two bytes (ISO 32000-1:2008, 9.7.4.2 and Annex C, Table C.1).
const LAST_GLYPH = 0xff_ff;

/** Consecutive glyph indexes, both ends included. */
type GlyphRun = readonly [first: number, last: number];

// Sets the bits `first` to `last`, whole bytes at a time, so that a run of any length costs at most the bytes it covers.
const setBits = (bits: Uint8Array, first: number, last: number): void => {
  let index = first;
  while (index <= last) {
    const bytes = index % 8 === 0 ? Math.floor((last + 1 - index) / 8) : 0;
    if (bytes > 0) {
      bits.fill(0xff, index / 8, index / 8 + bytes);
      index += 8 * bytes;
    } else {
      const at = Math.floor(index / 8);
      bits[at] = (bits[at] ?? 0) | (1 << (index % 8));
      index++;
    }
  }
};

// A bit for each glyph index, of fixed size whatever the ranges span, since a format 12 group of 12 bytes can span every code point (CWE-770).
const glyphSet = (runs: () => Iterable<GlyphRun>): TrueTypeCmap['mapsGlyph'] => {
  let mapped: Uint8Array | undefined;
  return glyphIndex => {
    if (glyphIndex < 1 || glyphIndex > LAST_GLYPH) {
      return false;
    }
    if (mapped === undefined) {
      mapped = new Uint8Array((LAST_GLYPH + 1) / 8);
      for (const [first, last] of runs()) {
        setBits(mapped, Math.max(first, 1), Math.min(last, LAST_GLYPH));
      }
    }
    return ((mapped[Math.floor(glyphIndex / 8)] ?? 0) & (1 << (glyphIndex % 8))) !== 0;
  };
};

// OpenType 1.9.1, cmap, Format 4: Segment mapping to delta values. A segment that starts after its end maps nothing.
export const format4 = (table: Uint8Array): Pick<TrueTypeCmap, 'glyph' | 'mapsGlyph'> => {
  const read = sfntReader(table);
  const length = Math.min(read.u16(2), table.length);
  const count = read.u16(6) / 2;
  if (!Number.isInteger(count) || 16 + 8 * count > length) {
    throw new ParseError('the format 4 segment count does not fit the subtable', 0, 'font-invalid');
  }
  const listed: Array<Segment> = [];
  for (let index = 0; index < count; index++) {
    const rangeOffset = read.u16(16 + 6 * count + 2 * index);
    const end = read.u16(14 + 2 * index);
    const start = read.u16(16 + 2 * count + 2 * index);
    if (start <= end) {
      listed.push({
        end,
        start,
        delta: read.u16(16 + 4 * count + 2 * index),
        glyphs: rangeOffset === 0 ? 0 : 16 + 6 * count + 2 * index + rangeOffset,
      });
    }
  }
  const segments = disjoint(listed, ({ end, start, delta, glyphs }, from) => ({
    end,
    start: from,
    delta,
    glyphs: glyphs === 0 ? 0 : glyphs + 2 * (from - start),
  }));
  const view = sfntReader(table.subarray(0, length));
  const glyph = (segment: Segment, codePoint: number): number | undefined => {
    // A segment whose idRangeOffset is not 0 reads the glyph from glyphIdArray, and a glyph found there that is not 0 takes idDelta too; idDelta arithmetic is modulo 65536.
    let base = codePoint;
    if (segment.glyphs !== 0) {
      const at = segment.glyphs + 2 * (codePoint - segment.start);
      base = at + 1 < length ? view.u16(at) : 0;
      if (base === 0) {
        return undefined;
      }
    }
    const mapped = (base + segment.delta) % 65_536;
    return mapped === 0 ? undefined : mapped;
  };
  return {
    glyph: (codePoint: number): number | undefined => {
      if (codePoint > 0xff_ff) {
        return undefined;
      }
      const segment = bySearch(segments, codePoint);
      return segment === undefined ? undefined : glyph(segment, codePoint);
    },
    mapsGlyph: glyphSet(function* () {
      for (const segment of segments) {
        const { start, end, delta, glyphs } = segment;
        if (glyphs === 0) {
          // The glyphs of a segment that takes delta alone are consecutive modulo 65536.
          yield [start + delta, end + delta];
          yield [start + delta - 65_536, end + delta - 65_536];
          continue;
        }
        for (let codePoint = start; codePoint <= end; codePoint++) {
          const mapped = glyph(segment, codePoint);
          if (mapped !== undefined) {
            yield [mapped, mapped];
          }
        }
      }
    }),
  };
};

interface Group {
  readonly start: number;
  readonly end: number;
  readonly glyph: number;
}

// OpenType 1.9.1, cmap, Format 12: Segmented coverage. A group that starts after its end maps nothing.
export const format12 = (table: Uint8Array): Pick<TrueTypeCmap, 'glyph' | 'mapsGlyph'> => {
  const read = sfntReader(table);
  const count = read.u32(12);
  if (16 + 12 * count > Math.min(read.u32(4), table.length)) {
    throw new ParseError('the format 12 group count does not fit the subtable', 0, 'font-invalid');
  }
  const listed: Array<Group> = [];
  for (let index = 0; index < count; index++) {
    const at = 16 + 12 * index;
    const start = read.u32(at);
    const end = read.u32(at + 4);
    if (end > 0x10_ff_ff) {
      throw new ParseError('a format 12 group ends past U+10FFFF', 0, 'font-invalid');
    }
    if (start <= end) {
      listed.push({ start, end, glyph: read.u32(at + 8) });
    }
  }
  const groups = disjoint(listed, ({ start, end, glyph }, from) => ({ start: from, end, glyph: glyph + (from - start) }));
  const glyph = (group: Group, codePoint: number): number | undefined => {
    const mapped = group.glyph + (codePoint - group.start);
    return mapped === 0 ? undefined : mapped;
  };
  return {
    glyph: (codePoint: number): number | undefined => {
      const group = bySearch(groups, codePoint);
      return group === undefined ? undefined : glyph(group, codePoint);
    },
    mapsGlyph: glyphSet(function* () {
      for (const group of groups) {
        yield [group.glyph, group.glyph + (group.end - group.start)];
      }
    }),
  };
};

// Default UVS ranges sorted by start, with overlapping or touching ranges joined, so that a binary search finds every code point some range covers.
const disjointRanges = (ranges: ReadonlyArray<{ readonly start: number; readonly end: number }>): Array<{ start: number; end: number }> => {
  const joined: Array<{ start: number; end: number }> = [];
  for (const range of ranges.toSorted((left, right) => left.start - right.start)) {
    const last = joined.at(-1);
    if (last !== undefined && range.start <= last.end + 1) {
      last.end = Math.max(last.end, range.end);
    } else {
      joined.push({ start: range.start, end: range.end });
    }
  }
  return joined;
};

interface Selector {
  /** The default UVS ranges, disjoint and in increasing order, for a binary search. */
  readonly defaults: ReadonlyArray<{ readonly start: number; readonly end: number }>;
  readonly mappings: ReadonlyMap<number, number>;
}

// Decoded format 14 records and mappings allocate objects and Map entries in addition to the font bytes.
const MAX_VARIATION_ENTRIES = 16_384;

// Format 14: numVarSelectorRecords at 6, then 11-byte records of varSelector (24-bit), defaultUVSOffset and nonDefaultUVSOffset, each offset from the subtable's start.
const format14 = (table: Uint8Array): ReadonlyMap<number, Selector> => {
  const read = sfntReader(table);
  const count = read.u32(6);
  if (10 + 11 * count > Math.min(read.u32(2), table.length)) {
    throw new ParseError('the format 14 record count does not fit the subtable', 0, 'font-invalid');
  }
  if (count > MAX_VARIATION_ENTRIES) {
    throw new ResourceLimitError('cmap-variation-entries', `the format 14 cmap exceeds ${String(MAX_VARIATION_ENTRIES)} variation entries`);
  }
  const selectors = new Map<number, Selector>();
  let entries = count;
  for (let index = 0; index < count; index++) {
    const at = 10 + 11 * index;
    const defaultOffset = read.u32(at + 3);
    const mappingOffset = read.u32(at + 7);
    const defaults: Array<{ start: number; end: number }> = [];
    const mappings = new Map<number, number>();
    const ranges = defaultOffset === 0 ? 0 : read.u32(defaultOffset);
    if (defaultOffset !== 0 && defaultOffset + 4 + 4 * ranges > table.length) {
      throw new ParseError('a default UVS table does not fit the subtable', 0, 'font-invalid');
    }
    entries += ranges;
    if (entries > MAX_VARIATION_ENTRIES) {
      throw new ResourceLimitError('cmap-variation-entries', `the format 14 cmap exceeds ${String(MAX_VARIATION_ENTRIES)} variation entries`);
    }
    for (let range = 0; range < ranges; range++) {
      const start = read.u24(defaultOffset + 4 + 4 * range);
      defaults.push({ start, end: start + read.u8(defaultOffset + 7 + 4 * range) });
    }
    const pairs = mappingOffset === 0 ? 0 : read.u32(mappingOffset);
    if (mappingOffset !== 0 && mappingOffset + 4 + 5 * pairs > table.length) {
      throw new ParseError('a non-default UVS table does not fit the subtable', 0, 'font-invalid');
    }
    entries += pairs;
    if (entries > MAX_VARIATION_ENTRIES) {
      throw new ResourceLimitError('cmap-variation-entries', `the format 14 cmap exceeds ${String(MAX_VARIATION_ENTRIES)} variation entries`);
    }
    for (let pair = 0; pair < pairs; pair++) {
      mappings.set(read.u24(mappingOffset + 4 + 5 * pair), read.u16(mappingOffset + 7 + 5 * pair));
    }
    const selector = read.u24(at);
    // A selector listed twice keeps its first record.
    if (!selectors.has(selector)) {
      selectors.set(selector, { defaults: disjointRanges(defaults), mappings });
    }
  }
  return selectors;
};

// The selectors `read` gives, none when the format 14 subtable is damaged or holds more than MAX_VARIATION_ENTRIES.
const orNoSelectors = (read: () => ReadonlyMap<number, Selector>): ReadonlyMap<number, Selector> => {
  try {
    return read();
  } catch (error) {
    if (error instanceof ParseError || (error instanceof ResourceLimitError && error.reason === 'cmap-variation-entries')) {
      return new Map();
    }
    throw error;
  }
};

interface Subtable {
  readonly platform: number;
  readonly encoding: number;
  readonly offset: number;
  readonly format: number;
}

// Unicode subtables in order of preference: full-repertoire format 12 before BMP format 4, Windows before Unicode platform.
const RANK: ReadonlyArray<readonly [number, number, number]> = [
  [3, 10, 12],
  [0, 6, 12],
  [0, 4, 12],
  [3, 1, 4],
  [0, 3, 4],
  [0, 2, 4],
  [0, 1, 4],
  [0, 0, 4],
];

const rank = (subtable: Subtable): number =>
  RANK.findIndex(([platform, encoding, format]) => platform === subtable.platform && encoding === subtable.encoding && format === subtable.format);

/**
 * Reads the Unicode subtable of a `cmap` table given as its own bytes: `absent` when it has no format 4 or 12 Unicode subtable.
 * Damaged bytes throw ParseError, whose offset is relative to the table: reason `font-truncated` for a read past the table's end, and `font-invalid` for a count that does not fit its subtable or a group past U+10FFFF. Ranges out of order or overlapping are read (`disjoint`).
 * In a font file the caller opens to set text in (`font-file`), damage in any subtable record or in the format 14 subtable throws too, and more than MAX_VARIATION_ENTRIES variation entries throw ResourceLimitError with reason `cmap-variation-entries`, since text set without the variants would show other glyphs.
 * In a program a document embeds (`embedded`), whose variation sequences only confirm what the document shows, a format 14 subtable that is damaged or larger lists no sequence, and a record whose offset lies past the table is left out, its error thrown only when no Unicode subtable is left.
 */
export const readCmapTable = (table: Uint8Array, use: 'font-file' | 'embedded'): Extract<CmapReading, { kind: 'cmap' | 'absent' }> => {
  const read = sfntReader(table);
  const count = read.u16(2);
  const subtables: Array<Subtable> = [];
  let leftOut: number | undefined;
  for (let index = 0; index < count; index++) {
    const record = 4 + 8 * index;
    const offset = read.u32(record + 4);
    if (use === 'embedded' && offset + 2 > table.length) {
      leftOut ??= offset;
    } else {
      subtables.push({ platform: read.u16(record), encoding: read.u16(record + 2), offset, format: read.u16(offset) });
    }
  }
  const unicode = subtables.filter(subtable => rank(subtable) >= 0).toSorted((left, right) => rank(left) - rank(right));
  const [chosen] = unicode;
  if (chosen === undefined) {
    if (leftOut !== undefined) {
      throw new ParseError('a cmap subtable offset lies past the end of the table', leftOut, 'font-truncated');
    }
    return { kind: 'absent' };
  }
  const body = table.subarray(chosen.offset);
  const { glyph, mapsGlyph } = chosen.format === 12 ? format12(body) : format4(body);
  const variations = subtables.find(subtable => subtable.platform === 0 && subtable.encoding === 5 && subtable.format === 14);
  const readSelectors = (): ReadonlyMap<number, Selector> => (variations === undefined ? new Map() : format14(table.subarray(variations.offset)));
  const selectors = use === 'font-file' ? readSelectors() : orNoSelectors(readSelectors);
  return {
    kind: 'cmap',
    cmap: {
      platform: chosen.platform,
      encoding: chosen.encoding,
      format: chosen.format === 12 ? 12 : 4,
      glyph,
      mapsGlyph,
      variant: (codePoint: number, selector: number): number | 'default' | undefined => {
        const record = selectors.get(selector);
        if (record === undefined) {
          return undefined;
        }
        if (bySearch(record.defaults, codePoint) !== undefined) {
          return 'default';
        }
        return record.mappings.get(codePoint);
      },
    },
  };
};

/** Reads the Unicode `cmap` subtable of a TrueType or OpenType program a document embeds (readCmapTable): `absent` when the program has no `cmap` table or no format 4 or 12 Unicode subtable, `unreadable` with a reason when the bytes are damaged. */
export const readTrueTypeCmap = (program: Uint8Array): CmapReading => {
  try {
    const table = findTable(program, 'cmap');
    return table === undefined ? { kind: 'absent' } : readCmapTable(table, 'embedded');
  } catch (error) {
    if (error instanceof ParseError) {
      return { kind: 'unreadable', reason: error.message };
    }
    throw error;
  }
};
