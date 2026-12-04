import { InvalidArgumentError } from '../../error/invalidArgumentError.ts';
import { ParseError } from '../../error/parseError.ts';
import { ResourceLimitError } from '../../error/resourceLimitError.ts';

// The vertical alternates of a font: the single substitutions of the GSUB `vert` feature, read on first use and nothing else of GSUB.
// Citations are to OpenType 1.9.1: "Common" is the OpenType Layout Common Table Formats chapter and "GSUB" the GSUB chapter.

/** The script and language system whose `vert` feature `verticalAlternate` applies, as OpenType tags of one to four printable ASCII characters; a shorter tag is padded with spaces. */
export interface VerticalAlternateOptions {
  /** The script tag of the text, such as `kana` for kana, `hani` for kanji or `latn` for Latin; `DFLT` by default. A font that has no Script table for it is read through its `DFLT` Script table, a font with neither through its `latn` one, and a font with none of the three through its first `vert` feature. */
  readonly script?: string;
  /** The language system tag, such as `JAN` for Japanese or `ZHS` for Simplified Chinese; the script's default language system by default and when the script lists no such tag. */
  readonly language?: string;
}

/** The limits the vertical alternates are read under. */
export interface VerticalLayoutLimits {
  readonly maxVerticalLookups: number;
  readonly maxCoverageRecords: number;
  readonly maxVerticalSubstitutions: number;
}

/** The options that set `VerticalLayoutLimits`, each a positive integer when present. */
export interface VerticalLayoutLimitOptions {
  readonly maxVerticalLookups?: number | undefined;
  readonly maxCoverageRecords?: number | undefined;
  readonly maxVerticalSubstitutions?: number | undefined;
}

const DEFAULT_MAX_VERTICAL_LOOKUPS = 256;
const DEFAULT_MAX_COVERAGE_RECORDS = 16_384;
const DEFAULT_MAX_VERTICAL_SUBSTITUTIONS = 131_072;

const positiveInteger = (value: number, name: string): number => {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new InvalidArgumentError(`${name} must be a positive integer`);
  }
  return value;
};

/** The limits the options set, with the defaults for those they leave out; a limit that is not a positive integer throws InvalidArgumentError. */
export const verticalLayoutLimits = (options: VerticalLayoutLimitOptions): VerticalLayoutLimits => ({
  maxVerticalLookups: positiveInteger(options.maxVerticalLookups ?? DEFAULT_MAX_VERTICAL_LOOKUPS, 'maxVerticalLookups'),
  maxCoverageRecords: positiveInteger(options.maxCoverageRecords ?? DEFAULT_MAX_COVERAGE_RECORDS, 'maxCoverageRecords'),
  maxVerticalSubstitutions: positiveInteger(options.maxVerticalSubstitutions ?? DEFAULT_MAX_VERTICAL_SUBSTITUTIONS, 'maxVerticalSubstitutions'),
});

// Tags are compared as the four bytes the table stores, packed into one number.
// Only `vert` is read. The feature registry describes `vrt2` as a superset of `vert` that also substitutes rotated forms of proportional glyphs, but fonts such as Noto CJK give `vrt2` fewer vertical forms than `vert`, and a text engine that sets upright glyphs top to bottom applies `vert`.
const VERT = 0x76_65_72_74;
const DFLT = 0x44_46_4c_54;
const LATN = 0x6c_61_74_6e;
// Common, LangSys table: requiredFeatureIndex 0xFFFF means the language system has no required feature.
const NO_REQUIRED_FEATURE = 0xff_ff;
// A language system is named by the offset of its LangSys table in GSUB, and offset 0, which no LangSys table can have, names the empty language system: no LangSys table, or a NULL LangSys offset, which is read as a language system that names no feature, as HarfBuzz reads it.
const EMPTY_LANG_SYS = 0;
// The lookups of a Feature table whose offset is NULL.
const NO_LOOKUPS: ReadonlyArray<number> = [];

/** An OpenType tag option as a number, a shorter tag padded with spaces; throws InvalidArgumentError reason `layout-tag` for anything but a tag of one to four printable ASCII characters. */
export const tagOption = (value: unknown, name: string): number | undefined => {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== 'string' || value.length < 1 || value.length > 4 || !/^[ -~]+$/u.test(value)) {
    throw new InvalidArgumentError(`${name} must be an OpenType tag of one to four printable ASCII characters`, 'layout-tag');
  }
  // The OpenType font file chapter, Data Types: a tag shorter than four letters is padded with trailing spaces.
  const padded = value.padEnd(4, ' ');
  return padded.charCodeAt(0) * 16_777_216 + padded.charCodeAt(1) * 65_536 + padded.charCodeAt(2) * 256 + padded.charCodeAt(3);
};

class GsubReader {
  readonly table: Uint8Array;
  // The bytes of the lists, Feature, Lookup, Script and LangSys tables read so far, each table at one offset counted once.
  private structureBytes = 0;

  constructor(table: Uint8Array) {
    this.table = table;
  }

  // Checks a list or table of `length` bytes at `offset` like `need`, and counts it. Tables that do not overlap take at most the table's bytes in all, so a count past them means tables overlap without coinciding, which would make the reads grow faster than the table. A table that would take the count past them is refused and not counted, so it leaves room for the tables counted after it.
  structure(offset: number, length: number, what: string, at: number): void {
    this.need(offset, length, what, at);
    if (this.structureBytes + length > this.table.length) {
      throw invalid(`the GSUB ${what} at byte ${String(offset)} overlaps another table, so the tables read take more bytes than GSUB holds`, offset);
    }
    this.structureBytes += length;
  }

  // Throws font-truncated unless `length` bytes from `offset` lie inside the table; `at` is the field that gave the offset.
  need(offset: number, length: number, what: string, at: number): void {
    if (offset + length > this.table.length) {
      throw new ParseError(`the GSUB ${what} at byte ${String(offset)} runs past the end of the table`, at, 'font-truncated');
    }
  }

  u16(offset: number): number {
    return (this.table[offset] ?? 0) * 256 + (this.table[offset + 1] ?? 0);
  }

  u32(offset: number): number {
    return this.u16(offset) * 65_536 + this.u16(offset + 2);
  }
}

const invalid = (message: string, offset: number): ParseError => new ParseError(message, offset, 'font-invalid');

/** The substitutions of one lookup: a covered glyph to its substitute, the first subtable that covers the glyph deciding. */
type LookupMap = ReadonlyMap<number, number>;

// Common, ScriptList table: ScriptRecords of scriptTag and an offset from the ScriptList, the first record of a tag taken; a Script table holds defaultLangSysOffset (NULL for none) and LangSysRecords of langSysTag and an offset from the Script table, the first record of a tag taken.
interface ScriptTable {
  readonly defaultLangSys: number;
  readonly languages: ReadonlyMap<number, number>;
}

// A NULL Script offset is read as a Script table with no language systems, as HarfBuzz reads it.
const EMPTY_SCRIPT: ScriptTable = { defaultLangSys: EMPTY_LANG_SYS, languages: new Map() };

/** Each Script table by tag, or the error that refuses it, and the error that refuses each LangSys table that does not read, by offset. */
interface ScriptLayout {
  readonly scripts: ReadonlyMap<number, ScriptTable | ParseError>;
  readonly refusedLangSys: ReadonlyMap<number, ParseError>;
}

/** The structure of the font's `GSUB` table, read once: its scripts, the lookups of every `vert` feature by feature index, each such feature's distinct lookup indices in increasing order, the index of the first `vert` feature, and the substitutions of each lookup. */
interface VerticalLayout extends ScriptLayout {
  readonly lookupsOf: ReadonlyMap<number, ReadonlyArray<number>>;
  readonly firstVert: number | undefined;
  readonly lookups: ReadonlyMap<number, LookupMap>;
}

// Common, Coverage table: format 1 lists glyph IDs in increasing order, format 2 lists ranges of startGlyphID, endGlyphID and startCoverageIndex in increasing, non-overlapping order; the coverage index of a glyph is its position in the list or in the ranges taken in order.
const readCoverage = (
  read: GsubReader,
  offset: number,
  at: number,
  glyphCount: number,
  limits: VerticalLayoutLimits,
  budget: { read: number },
): Array<number> => {
  read.need(offset, 4, 'Coverage table', at);
  const format = read.u16(offset);
  const count = read.u16(offset + 2);
  if (format !== 1 && format !== 2) {
    throw invalid(`the Coverage table format ${String(format)} is neither 1 nor 2`, offset);
  }
  if (count > limits.maxCoverageRecords) {
    throw new ResourceLimitError(
      'max-coverage-records',
      `a Coverage table lists ${String(count)} records, more than maxCoverageRecords (${String(limits.maxCoverageRecords)})`,
      offset + 2,
    );
  }
  const covered: Array<number> = [];
  const charge = (glyphs: number, field: number): void => {
    budget.read += glyphs;
    if (budget.read > limits.maxVerticalSubstitutions) {
      throw new ResourceLimitError(
        'max-vertical-substitutions',
        `the vertical lookups cover more than maxVerticalSubstitutions (${String(limits.maxVerticalSubstitutions)}) glyphs`,
        field,
      );
    }
  };
  if (format === 1) {
    read.need(offset + 4, 2 * count, 'Coverage glyph array', offset + 2);
    charge(count, offset + 2);
    let previous = -1;
    for (let index = 0; index < count; index++) {
      const field = offset + 4 + 2 * index;
      const glyph = read.u16(field);
      if (glyph <= previous || glyph >= glyphCount) {
        throw invalid('a Coverage glyph ID is out of order or past the last glyph', field);
      }
      covered.push(glyph);
      previous = glyph;
    }
    return covered;
  }
  read.need(offset + 4, 6 * count, 'Coverage range records', offset + 2);
  let previous = -1;
  for (let index = 0; index < count; index++) {
    const field = offset + 4 + 6 * index;
    const start = read.u16(field);
    const end = read.u16(field + 2);
    if (start <= previous || end < start || end >= glyphCount) {
      throw invalid('a Coverage range is out of order, reversed or past the last glyph', field);
    }
    // The coverage indices of the ranges run on without a gap, so each range starts at the number of glyphs the ranges before it cover.
    if (read.u16(field + 4) !== covered.length) {
      throw invalid('a Coverage range startCoverageIndex is not the number of glyphs the ranges before it cover', field + 4);
    }
    charge(end - start + 1, field);
    for (let glyph = start; glyph <= end; glyph++) {
      covered.push(glyph);
    }
    previous = end;
  }
  return covered;
};

// GSUB, Lookup type 1: format 1 adds deltaGlyphID to the glyph ID modulo 65536; format 2 takes the substitute at the glyph's coverage index.
// A NULL Coverage offset names no Coverage table (the OpenType font file chapter, Data Types: a NULL offset is never read as the offset of data), so the subtable covers no glyph; a format 2 subtable's substitute array is still checked against the table, and one that runs past its end refuses the table, as any structure past the end does, where HarfBuzz drops that subtable alone.
const readSingleSubstitution = (
  read: GsubReader,
  offset: number,
  at: number,
  glyphCount: number,
  limits: VerticalLayoutLimits,
  budget: { read: number },
  into: Map<number, number>,
): void => {
  read.need(offset, 6, 'single substitution subtable', at);
  const format = read.u16(offset);
  if (format !== 1 && format !== 2) {
    throw invalid(`the single substitution format ${String(format)} is neither 1 nor 2`, offset);
  }
  const coverage = read.u16(offset + 2);
  if (coverage === 0) {
    if (format === 2) {
      read.need(offset + 6, 2 * read.u16(offset + 4), 'substitute glyph array', offset + 4);
    }
    return;
  }
  const covered = readCoverage(read, offset + coverage, offset + 2, glyphCount, limits, budget);
  if (format === 1) {
    const delta = read.u16(offset + 4);
    for (const glyph of covered) {
      const substitute = (glyph + delta) % 65_536;
      if (substitute >= glyphCount) {
        throw invalid(`deltaGlyphID takes glyph ${String(glyph)} past the last glyph`, offset + 4);
      }
      if (!into.has(glyph)) {
        into.set(glyph, substitute);
      }
    }
    return;
  }
  const count = read.u16(offset + 4);
  if (count !== covered.length) {
    throw invalid(`the single substitution lists ${String(count)} substitutes for ${String(covered.length)} covered glyphs`, offset + 4);
  }
  read.need(offset + 6, 2 * count, 'substitute glyph array', offset + 4);
  for (const [index, glyph] of covered.entries()) {
    const field = offset + 6 + 2 * index;
    const substitute = read.u16(field);
    if (substitute >= glyphCount) {
      throw invalid('a substitute glyph ID is past the last glyph', field);
    }
    if (!into.has(glyph)) {
      into.set(glyph, substitute);
    }
  }
};

// Common, Lookup table: lookupType, lookupFlag, subTableCount and the subtable offsets from the Lookup table, then markFilteringSet when the flag's USE_MARK_FILTERING_SET bit (0x0010) is set.
// GSUB, Lookup type 7: an extension subtable of format 1 names extensionLookupType, which is not 7 and the same in every subtable of the lookup, and an Offset32 from the extension subtable to the subtable it wraps.
// Only single substitutions are read: a lookup of any other type, or an extension lookup wrapping one, maps nothing, and its subtables are not read.
// A NULL subtable offset in a single substitution lookup names no subtable, and the lookup's other subtables apply, as HarfBuzz reads it.
// In an extension lookup, a NULL subtable offset or a NULL extensionOffset is read as HarfBuzz reads it where HarfBuzz keeps the table, and refused where it discards it: HarfBuzz reads either as an extension that wraps nothing when the lookup has no other subtable that wraps one, drops the lookup when a NULL subtable offset sits beside such a subtable, and discards the whole GSUB table when a NULL extensionOffset does. An extension subtable whose extensionOffset is NULL still names its extensionLookupType, which is checked like any other.
// The lookup flags select which glyphs a lookup sees through GDEF glyph classes, which this reader does not read, so a lookup applies to every glyph its Coverage tables list.
const readLookup = (read: GsubReader, offset: number, at: number, glyphCount: number, limits: VerticalLayoutLimits, budget: { read: number }): LookupMap => {
  read.need(offset, 6, 'Lookup table', at);
  const type = read.u16(offset);
  const flag = read.u16(offset + 2);
  const count = read.u16(offset + 4);
  read.structure(offset, 6 + 2 * count + ((flag & 0x10) === 0 ? 0 : 2), 'Lookup table', offset + 4);
  const map = new Map<number, number>();
  if (type !== 1 && type !== 7) {
    return map;
  }
  const subtables: Array<readonly [number, number]> = [];
  let wrapped: number | undefined;
  let nullSubtable = false;
  let nullExtension: number | undefined;
  for (let index = 0; index < count; index++) {
    const field = offset + 6 + 2 * index;
    const subtableOffset = read.u16(field);
    if (subtableOffset === 0) {
      nullSubtable = true;
      continue;
    }
    const subtable = offset + subtableOffset;
    if (type === 1) {
      subtables.push([subtable, field]);
      continue;
    }
    read.need(subtable, 8, 'extension subtable', field);
    if (read.u16(subtable) !== 1) {
      throw invalid('an extension subtable format is not 1', subtable);
    }
    const extensionType = read.u16(subtable + 2);
    if (extensionType === 7) {
      throw invalid('an extension subtable wraps another extension', subtable + 2);
    }
    if (wrapped !== undefined && extensionType !== wrapped) {
      throw invalid('the extension subtables of one lookup wrap different lookup types', subtable + 2);
    }
    wrapped = extensionType;
    const extensionOffset = read.u32(subtable + 4);
    if (extensionOffset === 0) {
      nullExtension ??= subtable + 4;
    } else {
      subtables.push([subtable + extensionOffset, subtable + 4]);
    }
  }
  if (type === 7 && subtables.length > 0) {
    if (nullExtension !== undefined) {
      throw invalid('an extension subtable whose extensionOffset is NULL sits beside one that wraps a subtable', nullExtension);
    }
    if (nullSubtable) {
      return map;
    }
  }
  if (type === 7 && wrapped !== 1) {
    return map;
  }
  // A subtable listed twice in one lookup adds nothing the first listing did not, so it is read once.
  const seen = new Set<number>();
  for (const [subtable, field] of subtables) {
    if (!seen.has(subtable)) {
      seen.add(subtable);
      readSingleSubstitution(read, subtable, field, glyphCount, limits, budget, map);
    }
  }
  return map;
};

// Common, LangSys table: lookupOrderOffset, requiredFeatureIndex, featureIndexCount and featureIndices.
// Each Script and LangSys table is checked and counted once, and a table that fails is refused by the calls that select it and by no other, so that a call is never refused over a table it does not read.
// On the first call, whatever it selects, the distinct Script tables are counted in increasing offset order and then the distinct LangSys tables they name, in increasing offset order. A table that would take the sum past the length of GSUB is refused and not counted, so the table refused is the first in that order that the tables counted before it leave too few bytes for, whether or not it overlaps another itself, and which tables are refused does not depend on the order of the records or of the calls.

// The table a reader returns, or the ParseError that refuses it.
const verdict = <T>(reader: () => T): T | ParseError => {
  try {
    return reader();
  } catch (error) {
    if (error instanceof ParseError) {
      return error;
    }
    throw error;
  }
};

// Records the field that names the table at `offset`, keeping the lowest field of a table that several fields name, so that an error about such a table gives the lowest field whatever the order of the records. A table that one field names gives that field, which moves with its record.
const nameTable = (named: Map<number, number>, offset: number, field: number): void => {
  const known = named.get(offset);
  if (known === undefined || field < known) {
    named.set(offset, field);
  }
};

// The offsets and naming fields of a map from offset to field, in increasing offset order.
const inOffsetOrder = (named: ReadonlyMap<number, number>): Array<readonly [number, number]> => [...named].toSorted(([left], [right]) => left - right);

// A NULL LangSys offset, in a LangSysRecord or as defaultLangSysOffset, is read as the empty language system, as HarfBuzz reads it, so a NULL record selects it rather than the default one.
const readScript = (read: GsubReader, scriptTable: number, at: number, langSysNamed: Map<number, number>): ScriptTable => {
  read.need(scriptTable, 4, 'Script table', at);
  const count = read.u16(scriptTable + 2);
  read.structure(scriptTable, 4 + 6 * count, 'Script table', scriptTable + 2);
  const defaultOffset = read.u16(scriptTable);
  const defaultLangSys = defaultOffset === 0 ? EMPTY_LANG_SYS : scriptTable + defaultOffset;
  if (defaultLangSys !== EMPTY_LANG_SYS) {
    nameTable(langSysNamed, defaultLangSys, scriptTable);
  }
  const languages = new Map<number, number>();
  for (let index = 0; index < count; index++) {
    const record = scriptTable + 4 + 6 * index;
    const tag = read.u32(record);
    const offset = read.u16(record + 4);
    if (!languages.has(tag)) {
      const langSys = offset === 0 ? EMPTY_LANG_SYS : scriptTable + offset;
      if (langSys !== EMPTY_LANG_SYS) {
        nameTable(langSysNamed, langSys, record + 4);
      }
      languages.set(tag, langSys);
    }
  }
  return { defaultLangSys, languages };
};

// A NULL Script offset is read as an empty Script table, as HarfBuzz reads it, so a call that selects its tag does not fall back to another script.
const readScripts = (read: GsubReader, scriptList: number): ScriptLayout => {
  const scripts = new Map<number, ScriptTable | ParseError>();
  const refusedLangSys = new Map<number, ParseError>();
  if (scriptList === 0) {
    return { scripts, refusedLangSys };
  }
  const count = read.u16(scriptList);
  read.structure(scriptList, 2 + 6 * count, 'ScriptList', scriptList);
  const scriptOf = new Map<number, number>();
  const scriptNamed = new Map<number, number>();
  for (let index = 0; index < count; index++) {
    const record = scriptList + 2 + 6 * index;
    const tag = read.u32(record);
    const offset = read.u16(record + 4);
    if (!scriptOf.has(tag)) {
      scriptOf.set(tag, offset === 0 ? 0 : scriptList + offset);
      if (offset !== 0) {
        nameTable(scriptNamed, scriptList + offset, record + 4);
      }
    }
  }
  const tables = new Map<number, ScriptTable | ParseError>([[0, EMPTY_SCRIPT]]);
  const langSysNamed = new Map<number, number>();
  for (const [table, at] of inOffsetOrder(scriptNamed)) {
    tables.set(
      table,
      verdict(() => readScript(read, table, at, langSysNamed)),
    );
  }
  for (const [langSys, at] of inOffsetOrder(langSysNamed)) {
    const refusal = verdict(() => {
      read.need(langSys, 6, 'LangSys table', at);
      read.structure(langSys, 6 + 2 * read.u16(langSys + 4), 'LangSys table', langSys + 4);
    });
    if (refusal instanceof ParseError) {
      refusedLangSys.set(langSys, refusal);
    }
  }
  for (const [tag, offset] of scriptOf) {
    scripts.set(tag, tables.get(offset) ?? EMPTY_SCRIPT);
  }
  return { scripts, refusedLangSys };
};

// GSUB, GSUB Header: majorVersion 1 with minorVersion 0 is 10 bytes of version and the ScriptList, FeatureList and LookupList offsets; minorVersion 1 adds an Offset32 to a FeatureVariations table, which this reader checks lies inside the table and does not read, so the default feature tables apply.
// The OpenType font file chapter, Table Version Numbers, makes a later minor version a compatible extension, so it is read as version 1.1.
const readLayout = (read: GsubReader, glyphCount: number, limits: VerticalLayoutLimits): VerticalLayout => {
  read.need(0, 10, 'header', 0);
  if (read.u16(0) !== 1) {
    throw invalid(`the GSUB majorVersion ${String(read.u16(0))} is not 1`, 0);
  }
  if (read.u16(2) >= 1) {
    read.need(0, 14, 'header', 2);
    const variations = read.u32(10);
    if (variations !== 0) {
      read.need(variations, 0, 'FeatureVariations table', 10);
    }
  }
  const scriptList = read.u16(4);
  const featureList = read.u16(6);
  const lookupList = read.u16(8);
  // A NULL list offset is read as an empty list.
  read.need(scriptList, 2, 'ScriptList', 4);
  read.need(featureList, 2, 'FeatureList', 6);
  read.need(lookupList, 2, 'LookupList', 8);
  const featureCount = featureList === 0 ? 0 : read.u16(featureList);
  const lookupCount = lookupList === 0 ? 0 : read.u16(lookupList);
  read.structure(featureList, 2 + 6 * featureCount, 'FeatureList', featureList);
  read.structure(lookupList, 2 + 2 * lookupCount, 'LookupList', lookupList);
  // Common, FeatureList table: FeatureRecords of featureTag and an offset from the FeatureList to a Feature table of featureParamsOffset, lookupIndexCount and lookupListIndices.
  // Feature tables that several records name are read once, and every table read is counted against the table's length, so the work is linear in the table.
  // A NULL Feature offset names a Feature table with no lookups, which is still a vert feature the language system lists, and can be the first one, as HarfBuzz reads it.
  const features = new Map<number, ReadonlyArray<number>>();
  const lookupsOf = new Map<number, ReadonlyArray<number>>();
  const wanted = new Set<number>();
  let firstVert: number | undefined;
  for (let index = 0; index < featureCount; index++) {
    const record = featureList + 2 + 6 * index;
    if (read.u32(record) !== VERT) {
      continue;
    }
    firstVert ??= index;
    const featureOffset = read.u16(record + 4);
    const feature = featureOffset === 0 ? 0 : featureList + featureOffset;
    let lookups = feature === 0 ? NO_LOOKUPS : features.get(feature);
    if (lookups === undefined) {
      read.need(feature, 4, 'Feature table', record + 4);
      const count = read.u16(feature + 2);
      read.structure(feature, 4 + 2 * count, 'Feature table', feature + 2);
      const distinct = new Set<number>();
      for (let position = 0; position < count; position++) {
        const field = feature + 4 + 2 * position;
        const lookup = read.u16(field);
        if (lookup >= lookupCount) {
          throw invalid(`a feature names lookup ${String(lookup)} of ${String(lookupCount)}`, field);
        }
        if (!wanted.has(lookup) && wanted.size >= limits.maxVerticalLookups) {
          throw new ResourceLimitError(
            'max-vertical-lookups',
            `the vert features name more than maxVerticalLookups (${String(limits.maxVerticalLookups)}) lookups`,
            field,
          );
        }
        wanted.add(lookup);
        distinct.add(lookup);
      }
      lookups = [...distinct].toSorted((left, right) => left - right);
      features.set(feature, lookups);
    }
    lookupsOf.set(index, lookups);
  }
  // Common, LookupList table: offsets from the LookupList to each Lookup table; lookups that share a table are read once, and a NULL offset names a lookup that substitutes nothing, as HarfBuzz reads it.
  const budget = { read: 0 };
  const byOffset = new Map<number, LookupMap>();
  const lookups = new Map<number, LookupMap>();
  for (const lookup of [...wanted].toSorted((left, right) => left - right)) {
    const field = lookupList + 2 + 2 * lookup;
    const lookupOffset = read.u16(field);
    const offset = lookupOffset === 0 ? 0 : lookupList + lookupOffset;
    let map = byOffset.get(offset);
    if (map === undefined) {
      map = offset === 0 ? new Map() : readLookup(read, offset, field, glyphCount, limits, budget);
      byOffset.set(offset, map);
    }
    lookups.set(lookup, map);
  }
  return { ...readScripts(read, scriptList), lookupsOf, firstVert, lookups };
};

// GSUB, Lookup table: lookups are applied in LookupList order, each once.
// The LangSys table was checked and counted when the layout was read, so its lookups are resolved without a check.
// A feature index past the FeatureList, required or listed, names no feature and adds no lookups, as HarfBuzz reads it: GNU Unifont's DFLT and thai language systems require feature 0 of an empty FeatureList.
// A language system whose listed features include no vert feature also takes the first vert feature of the FeatureList, as HarfBuzz searches for vert globally (hb-ot-shape.cc, harfbuzz/harfbuzz issue 63); a required vert feature does not count, and is applied as well.
const langSysLookups = (read: GsubReader, layout: VerticalLayout, langSys: number): ReadonlyArray<LookupMap> => {
  const required = langSys === EMPTY_LANG_SYS ? NO_REQUIRED_FEATURE : read.u16(langSys + 2);
  const count = langSys === EMPTY_LANG_SYS ? 0 : read.u16(langSys + 4);
  const listed = Array.from({ length: count }, (_, position) => read.u16(langSys + 6 + 2 * position));
  const indices = required === NO_REQUIRED_FEATURE ? [...listed] : [required, ...listed];
  if (layout.firstVert !== undefined && !listed.some(index => layout.lookupsOf.has(index))) {
    indices.push(layout.firstVert);
  }
  const wanted = new Set<number>();
  // Records that name one Feature table share its lookups array, so a table that several listed features name adds its lookups once, and the work is linear in the LangSys and Feature tables.
  const seen = new Set<ReadonlyArray<number>>();
  for (const index of indices) {
    const lookups = layout.lookupsOf.get(index);
    if (lookups !== undefined && !seen.has(lookups)) {
      seen.add(lookups);
      for (const lookup of lookups) {
        wanted.add(lookup);
      }
    }
  }
  return [...wanted]
    .toSorted((left, right) => left - right)
    .flatMap(lookup => {
      const map = layout.lookups.get(lookup);
      return map === undefined ? [] : [map];
    });
};

/** The vertical alternates of a font's glyph IDs from 0 to glyphCount − 1, read from its `GSUB` table on the first call of either function. */
export interface VerticalAlternates {
  /** The vertical alternate of a glyph under the script and language system that `options` selects. */
  readonly alternate: (glyph: number, options?: VerticalAlternateOptions) => number;
  /** Selects the lookups of one script and language system once, as `alternate` selects them: how many there are, and the vertical alternate of a glyph under them, which reads one map per lookup. */
  readonly selection: (options: VerticalAlternateOptions) => VerticalSelection;
}

/** The `vert` lookups one script and language system select: their number, 0 for a font without `GSUB` or without a `vert` feature, and the vertical alternate of a glyph under them. */
export interface VerticalSelection {
  readonly lookups: number;
  readonly alternate: (glyph: number) => number;
}

/** The vertical alternates of a font, which read its `GSUB` table on the first call. */
export const verticalAlternateReader = (table: Uint8Array | undefined, glyphCount: number, limits: VerticalLayoutLimits): VerticalAlternates => {
  const read = table === undefined ? undefined : new GsubReader(table);
  let layout: VerticalLayout | Error | undefined;
  // Each language system's lookups by offset, read on the first call that selects it.
  const resolved = new Map<number, ReadonlyArray<LookupMap>>();
  // The DFLT Script table is used when the font has no Script table for the requested script, and the latn one when it has no DFLT one either, as HarfBuzz falls back for fonts that put their features under latn alone; within the Script table, the default language system when it lists no requested one.
  // With none of the three Script tables, the call reads the empty language system, which takes the first vert feature.
  const select = (current: VerticalLayout, reader: GsubReader, script: number, language: number | undefined): ReadonlyArray<LookupMap> => {
    const parsed = current.scripts.get(script) ?? current.scripts.get(DFLT) ?? current.scripts.get(LATN) ?? EMPTY_SCRIPT;
    if (parsed instanceof ParseError) {
      throw parsed;
    }
    const langSys = (language === undefined ? undefined : parsed.languages.get(language)) ?? parsed.defaultLangSys;
    const refusal = current.refusedLangSys.get(langSys);
    if (refusal !== undefined) {
      throw refusal;
    }
    let lookups = resolved.get(langSys);
    if (lookups === undefined) {
      lookups = langSysLookups(reader, current, langSys);
      resolved.set(langSys, lookups);
    }
    return lookups;
  };
  // The lookups that the options select, in the order they apply, or none for a font without GSUB.
  const lookupsFor = (options: VerticalAlternateOptions | undefined): ReadonlyArray<LookupMap> => {
    const script = tagOption(options?.script, 'script') ?? DFLT;
    const language = tagOption(options?.language, 'language');
    if (read === undefined) {
      return [];
    }
    if (layout === undefined) {
      try {
        layout = readLayout(read, glyphCount, limits);
      } catch (error) {
        // A table that failed to read fails the same way on every later call, without being read again.
        if (error instanceof Error) {
          layout = error;
        }
        throw error;
      }
    }
    if (layout instanceof Error) {
      throw layout;
    }
    return select(layout, read, script, language);
  };
  const apply = (lookups: ReadonlyArray<LookupMap>, glyph: number): number => {
    let result = glyph;
    for (const map of lookups) {
      result = map.get(result) ?? result;
    }
    return result;
  };
  return {
    alternate: (glyph, options) => apply(lookupsFor(options), glyph),
    selection: options => {
      const lookups = lookupsFor(options);
      return { lookups: lookups.length, alternate: glyph => apply(lookups, glyph) };
    },
  };
};
