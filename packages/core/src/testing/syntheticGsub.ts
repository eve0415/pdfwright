// Writes GSUB tables from a description of their scripts, features and lookups, so that tests can give synthetic fonts vertical alternates, including malformed ones. Nothing is checked against the font: a description of damage is written as given.

import { i16, tag, u16, u32 } from './syntheticTrueType.ts';

/** A Coverage table: glyph IDs in the order given, or ranges of first glyph, last glyph and startCoverageIndex, which by default is the number of glyphs the ranges before it cover. */
export type SyntheticCoverage =
  | { readonly format: 1; readonly glyphs: ReadonlyArray<number> }
  | { readonly format: 2; readonly ranges: ReadonlyArray<readonly [number, number] | readonly [number, number, number]> };

/** A single substitution subtable, or other bytes written as a subtable; `'NULL'` writes a NULL offset in the Lookup table and no subtable. */
export type SyntheticSubtable =
  | 'NULL'
  | { readonly format: 1; readonly coverage: SyntheticCoverage; readonly delta: number }
  /** `count` replaces glyphCount, which is otherwise the number of substitutes. */
  | { readonly format: 2; readonly coverage: SyntheticCoverage; readonly substitutes: ReadonlyArray<number>; readonly count?: number }
  | { readonly raw: ReadonlyArray<number> };

/** A Lookup table; with `extension`, each subtable is wrapped in an extension subtable (lookup type 7) naming `extensionType`, by default `type`. */
export interface SyntheticLookup {
  /** 1 by default. */
  readonly type?: number;
  readonly flag?: number;
  /** Written after the subtable offsets when `flag` has USE_MARK_FILTERING_SET. */
  readonly markFilteringSet?: number;
  readonly subtables: ReadonlyArray<SyntheticSubtable>;
  /** Each subtable but a `'NULL'` one is wrapped. */
  readonly extension?: boolean;
  /** The extensionLookupType of each wrapped subtable in turn; the last one repeats. */
  readonly extensionTypes?: ReadonlyArray<number>;
  /** Subtable indices written as offsets, in this order, in place of one offset per subtable, so that a lookup can list a subtable twice. */
  readonly subtableOrder?: ReadonlyArray<number>;
}

/** A LangSys table: the required feature index, 0xFFFF (none) by default, and the feature indices in the order given. */
export interface SyntheticLangSys {
  readonly required?: number;
  readonly features: ReadonlyArray<number>;
}

/** A Script table; `'NULL'` writes a NULL offset in the record and no table. */
export interface SyntheticScript {
  readonly tag: string;
  readonly table?: 'NULL';
  readonly defaultLangSys?: SyntheticLangSys;
  readonly languages?: ReadonlyArray<readonly [string, SyntheticLangSys | 'NULL']>;
}

/** A GSUB table. Features and lookups are listed by index, scripts in the order given. */
export interface SyntheticGsub {
  /** 1.0 by default. */
  readonly version?: readonly [number, number];
  /** The FeatureVariations offset of a version 1.1 header, 0 by default. */
  readonly featureVariations?: number;
  readonly scripts: ReadonlyArray<SyntheticScript>;
  /** With `shares`, the record names the Feature table of that earlier feature, and with `table: 'NULL'` it holds a NULL offset; either way its own `lookups` are not written. */
  readonly features: ReadonlyArray<{ readonly tag: string; readonly lookups: ReadonlyArray<number>; readonly shares?: number; readonly table?: 'NULL' }>;
  /** `'NULL'` writes a NULL offset in the LookupList and no Lookup table. */
  readonly lookups: ReadonlyArray<SyntheticLookup | 'NULL'>;
}

// Each table is written at the end of the bytes so far; an offset is the distance from the start of the table that names it.
const coverageBytes = (coverage: SyntheticCoverage): Array<number> => {
  if (coverage.format === 1) {
    return [...u16(1, coverage.glyphs.length), ...u16(...coverage.glyphs)];
  }
  let covered = 0;
  const records = coverage.ranges.flatMap(([start, end, index]) => {
    const record = u16(start, end, index ?? covered);
    covered += end - start + 1;
    return record;
  });
  return [...u16(2, coverage.ranges.length), ...records];
};

// GSUB, Lookup type 1: format 1 is format, coverage offset and deltaGlyphID; format 2 is format, coverage offset, glyphCount and the substitutes, with the Coverage table after them.
const subtableBytes = (subtable: Exclude<SyntheticSubtable, 'NULL'>): Array<number> => {
  if ('raw' in subtable) {
    return [...subtable.raw];
  }
  if (subtable.format === 1) {
    return [...u16(1, 6), ...i16(subtable.delta), ...coverageBytes(subtable.coverage)];
  }
  const { substitutes } = subtable;
  return [...u16(2, 6 + 2 * substitutes.length, subtable.count ?? substitutes.length, ...substitutes), ...coverageBytes(subtable.coverage)];
};

const lookupBytes = (lookup: SyntheticLookup): Array<number> => {
  const type = lookup.type ?? 1;
  const flag = lookup.flag ?? 0;
  const order = lookup.subtableOrder ?? lookup.subtables.map((_, index) => index);
  const filtering = (flag & 0x10) === 0 ? [] : u16(lookup.markFilteringSet ?? 0);
  const header = 6 + 2 * order.length + filtering.length;
  const bodies: Array<number> = [];
  const offsets = lookup.subtables.map((subtable, index) => {
    if (subtable === 'NULL') {
      return 0;
    }
    const offset = header + bodies.length;
    const inner = subtableBytes(subtable);
    if (lookup.extension === true) {
      // GSUB, Lookup type 7: format 1, extensionLookupType, then an Offset32 from this subtable to the one it wraps, written right after it.
      const types = lookup.extensionTypes ?? [type];
      bodies.push(...u16(1, types[Math.min(index, types.length - 1)] ?? type), ...u32(8), ...inner);
    } else {
      bodies.push(...inner);
    }
    return offset;
  });
  return [...u16(lookup.extension === true ? 7 : type, flag, order.length), ...u16(...order.map(index => offsets[index] ?? 0)), ...filtering, ...bodies];
};

// Common, LangSys table: lookupOrderOffset (0), requiredFeatureIndex, featureIndexCount and featureIndices.
const langSysBytes = (langSys: SyntheticLangSys): Array<number> => [
  ...u16(0, langSys.required ?? 0xff_ff, langSys.features.length),
  ...u16(...langSys.features),
];

// Common, Script table: defaultLangSysOffset (0 for none), langSysCount and LangSysRecords, then the LangSys tables.
const scriptBytes = (script: SyntheticScript): Array<number> => {
  const languages = script.languages ?? [];
  const bodies: Array<number> = [];
  const header = 4 + 6 * languages.length;
  let defaultOffset = 0;
  if (script.defaultLangSys !== undefined) {
    defaultOffset = header;
    bodies.push(...langSysBytes(script.defaultLangSys));
  }
  const records = languages.flatMap(([name, langSys]) => {
    if (langSys === 'NULL') {
      return [...tag(name.padEnd(4, ' ')), ...u16(0)];
    }
    const record = [...tag(name.padEnd(4, ' ')), ...u16(header + bodies.length)];
    bodies.push(...langSysBytes(langSys));
    return record;
  });
  return [...u16(defaultOffset, languages.length), ...records, ...bodies];
};

// A list table of a count and records of a tag and an Offset16, followed by the tables the records name; `tags` is undefined for the LookupList, whose records are offsets alone, a table given as a number is the earlier table of that index, named again, and `'NULL'` is a NULL offset.
const listBytes = (tags: ReadonlyArray<string> | undefined, tables: ReadonlyArray<ReadonlyArray<number> | number | 'NULL'>): Array<number> => {
  const width = tags === undefined ? 2 : 6;
  const header = 2 + width * tables.length;
  const records: Array<number> = [];
  const bodies: Array<number> = [];
  const offsets: Array<number> = [];
  for (const [index, table] of tables.entries()) {
    const name = tags?.[index];
    const offset = table === 'NULL' ? 0 : typeof table === 'number' ? (offsets[table] ?? 0) : header + bodies.length;
    offsets.push(offset);
    records.push(...(name === undefined ? [] : tag(name)), ...u16(offset));
    if (typeof table === 'object') {
      bodies.push(...table);
    }
  }
  return [...u16(tables.length), ...records, ...bodies];
};

/** The bytes of a GSUB table: the header, then the ScriptList, FeatureList and LookupList in that order. */
export const syntheticGsub = (gsub: SyntheticGsub): Array<number> => {
  const [major, minor] = gsub.version ?? [1, 0];
  const header = minor >= 1 ? 14 : 10;
  const scriptList = listBytes(
    gsub.scripts.map(script => script.tag),
    gsub.scripts.map(script => script.table ?? scriptBytes(script)),
  );
  const featureList = listBytes(
    gsub.features.map(feature => feature.tag),
    gsub.features.map(feature => feature.table ?? feature.shares ?? [...u16(0, feature.lookups.length), ...u16(...feature.lookups)]),
  );
  const lookupList = listBytes(
    undefined,
    gsub.lookups.map(lookup => (lookup === 'NULL' ? lookup : lookupBytes(lookup))),
  );
  return [
    ...u16(major, minor, header, header + scriptList.length, header + scriptList.length + featureList.length),
    ...(minor >= 1 ? u32(gsub.featureVariations ?? 0) : []),
    ...scriptList,
    ...featureList,
    ...lookupList,
  ];
};
