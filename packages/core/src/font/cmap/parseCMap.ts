import type { ContentOperand } from '../../content/contentOperations.ts';
import type { PdfDirectObject } from '../../object/pdfObject.ts';
import type { CMapProblems } from './cmapProblems.ts';

import { readContentByteSpans } from '../../content/contentOperations.ts';
import { ParseError } from '../../error/parseError.ts';
import { ResourceLimitError } from '../../error/resourceLimitError.ts';
import { pdfName } from '../../object/pdfObject.ts';

import { ProblemLog } from './cmapProblems.ts';
import { ByteList, CidMappings, UnicodeColumns, UnicodeMappings } from './codeMappings.ts';

/** The most entries one CMap may define, counting each codespace range, character mapping and notdef mapping, and each item of a bfrange array besides its range; more throws ResourceLimitError. */
export const MAX_CMAP_ENTRIES = 65_536;

/**
 * The most UTF-16 code units of a bfchar or bfrange destination a CMap keeps; a longer destination is cut to its first 512, or 511 where a surrogate pair straddles the cut, and counted in `truncated`.
 * ISO 32000-1:2008, 9.10.3 bounds a destination at 512 bytes, 256 code units, so the cap is twice what the clause allows.
 */
export const MAX_TO_UNICODE_UNITS = 512;

/** The codespace ranges of a CMap file in the order read (ISO 32000-1:2008, 9.7.6.2), as records of a code length followed by the lower and the upper bound, each of that many bytes. */
export interface CodespaceRanges {
  readonly length: number;
  readonly records: Uint8Array;
}

export interface CidSystemInfo {
  readonly registry: Uint8Array | undefined;
  readonly ordering: Uint8Array | undefined;
  readonly supplement: number | undefined;
}

/** A CMap file's definitions, in the order read, before any usecmap is resolved. */
export interface ParsedCMap {
  readonly name: string | undefined;
  readonly writingMode: 0 | 1 | undefined;
  readonly cidSystemInfo: CidSystemInfo | undefined;
  /** The name a usecmap operator gives. */
  readonly useCMap: string | undefined;
  readonly codespaces: CodespaceRanges;
  readonly cids: CidMappings;
  readonly notdefs: CidMappings;
  readonly unicode: UnicodeMappings;
  readonly problems: CMapProblems;
  /** How many bfchar and bfrange destinations were longer than MAX_TO_UNICODE_UNITS and were cut. */
  readonly truncated: number;
}

const REGISTRY = pdfName('Registry').bytes;
const ORDERING = pdfName('Ordering').bytes;
const SUPPLEMENT = pdfName('Supplement').bytes;

const latin1 = (bytes: Uint8Array): string => {
  let text = '';
  for (const byte of bytes) {
    text += String.fromCodePoint(byte);
  }
  return text;
};

const codeValue = (bytes: Uint8Array): number => {
  let value = 0;
  for (const byte of bytes) {
    value = value * 256 + byte;
  }
  return value;
};

// ISO 32000-1:2008, 9.7.6.2: "The code length shall not be greater than 4."
const codeBytes = (operand: ContentOperand | undefined): Uint8Array | undefined =>
  operand?.kind === 'string' && operand.bytes.length > 0 && operand.bytes.length <= 4 ? operand.bytes : undefined;

const integerOf = (operand: ContentOperand | undefined): number | undefined => (operand?.kind === 'integer' && operand.value >= 0 ? operand.value : undefined);

// A big-endian byte string read as UTF-16 code units: an odd leading byte is read as a unit of its own, as a 1-byte destination such as `<41>` means U+0041.
const unitCount = (bytes: Uint8Array): number => Math.ceil(bytes.length / 2);

const unitAt = (bytes: Uint8Array, index: number): number => {
  const start = bytes.length % 2;
  if (start === 1 && index === 0) {
    return bytes[0] ?? 0;
  }
  const offset = start + (index - start) * 2;
  return (bytes[offset] ?? 0) * 256 + (bytes[offset + 1] ?? 0);
};

// The bytes of a destination a problem's detail shows: all of them, or for one past MAX_TO_UNICODE_UNITS those of its first 512 code units.
const shownBytes = (bytes: Uint8Array): Uint8Array =>
  unitCount(bytes) <= MAX_TO_UNICODE_UNITS ? bytes : bytes.subarray(0, MAX_TO_UNICODE_UNITS * 2 - (bytes.length % 2));

const isHigh = (unit: number | undefined): boolean => unit !== undefined && unit >= 0xd8_00 && unit <= 0xdb_ff;
const isLow = (unit: number | undefined): boolean => unit !== undefined && unit >= 0xdc_00 && unit <= 0xdf_ff;

// Whether the code units of a big-endian byte string hold a lone surrogate, read without building them.
const hasUnpaired = (bytes: Uint8Array): boolean => {
  const count = unitCount(bytes);
  for (let index = 0; index < count; index++) {
    const unit = unitAt(bytes, index);
    if (isHigh(unit) && index + 1 < count && isLow(unitAt(bytes, index + 1))) {
      index++;
    } else if (isHigh(unit) || isLow(unit)) {
      return true;
    }
  }
  return false;
};

// Consecutive codes of one length, as big-endian numbers from `low` to `high`.
interface CodeRange {
  readonly length: number;
  readonly low: number;
  readonly high: number;
}

// The code units a destination keeps, and whether it was cut to keep them.
interface Destination {
  readonly units: ReadonlyArray<number>;
  readonly truncated: boolean;
}

// The cidchar and cidrange, or notdefchar and notdefrange, mappings read so far, as columns.
interface CidColumns {
  readonly lengths: Array<number>;
  readonly lows: Array<number>;
  readonly highs: Array<number>;
  readonly cids: Array<number>;
}

const cidColumns = (): CidColumns => ({ lengths: [], lows: [], highs: [], cids: [] });

class CMapReader {
  name: string | undefined = undefined;
  writingMode: 0 | 1 | undefined = undefined;
  useCMap: string | undefined = undefined;
  registry: Uint8Array | undefined = undefined;
  ordering: Uint8Array | undefined = undefined;
  supplement: number | undefined = undefined;
  hasSystemInfo = false;
  private readonly codespaces = new ByteList();
  private codespaceCount = 0;
  private readonly cids = cidColumns();
  private readonly notdefs = cidColumns();
  private readonly unicode = new UnicodeColumns();
  readonly problems = new ProblemLog();
  truncated = 0;
  private entries = 0;

  private count(): void {
    this.entries++;
    if (this.entries > MAX_CMAP_ENTRIES) {
      throw new ResourceLimitError('cmap-entries', `a CMap defines more than ${String(MAX_CMAP_ENTRIES)} entries`);
    }
  }

  private systemInfo(entries: Extract<PdfDirectObject, { kind: 'dictionary' }>['entries']): void {
    const registry = entries.get(REGISTRY);
    const ordering = entries.get(ORDERING);
    const supplement = entries.get(SUPPLEMENT);
    this.hasSystemInfo = true;
    if (registry?.kind === 'string') {
      this.registry = registry.bytes;
    }
    if (ordering?.kind === 'string') {
      this.ordering = ordering.bytes;
    }
    if (supplement?.kind === 'integer') {
      this.supplement = supplement.value;
    }
  }

  // `/Key value def`, at the top level or inside the `3 dict dup begin … end def` form that Adobe's CMap files use for CIDSystemInfo (9.7.5.4, EXAMPLE).
  define(operands: ReadonlyArray<ContentOperand>): void {
    const key = operands.at(-2);
    const value = operands.at(-1);
    if (key?.kind !== 'name' || value === undefined) {
      return;
    }
    const name = latin1(key.bytes);
    if (name === 'CMapName' && value.kind === 'name') {
      this.name = latin1(value.bytes);
    } else if (name === 'WMode' && value.kind === 'integer' && (value.value === 0 || value.value === 1)) {
      this.writingMode = value.value;
    } else if (name === 'CIDSystemInfo' && value.kind === 'dictionary') {
      this.systemInfo(value.entries);
    } else if (name === 'Registry' && value.kind === 'string') {
      this.hasSystemInfo = true;
      this.registry = value.bytes;
    } else if (name === 'Ordering' && value.kind === 'string') {
      this.hasSystemInfo = true;
      this.ordering = value.bytes;
    } else if (name === 'Supplement' && value.kind === 'integer') {
      this.hasSystemInfo = true;
      this.supplement = value.value;
    }
  }

  codespaceRanges(operands: ReadonlyArray<ContentOperand>): void {
    for (let index = 0; index + 1 < operands.length; index += 2) {
      const low = codeBytes(operands[index]);
      const high = codeBytes(operands[index + 1]);
      this.count();
      if (low === undefined || high === undefined || low.length !== high.length) {
        this.problems.fixed('a codespace range is not two codes of one length');
      } else {
        this.codespaces.push([low.length, ...low, ...high]);
        this.codespaceCount++;
      }
    }
    if (operands.length % 2 !== 0) {
      this.problems.fixed('a codespace range has no upper bound');
    }
  }

  // cidchar and notdefchar entries are `code CID`; cidrange and notdefrange entries are `low high CID` (9.7.5.4, EXAMPLE).
  cidMappings(operands: ReadonlyArray<ContentOperand>, range: boolean, target: CidColumns): void {
    const size = range ? 3 : 2;
    for (let index = 0; index + size - 1 < operands.length; index += size) {
      const low = codeBytes(operands[index]);
      const high = range ? codeBytes(operands[index + 1]) : low;
      const cid = integerOf(operands[index + size - 1]);
      this.count();
      if (low === undefined || high === undefined || cid === undefined || low.length !== high.length || codeValue(low) > codeValue(high)) {
        this.problems.malformedCid(low?.length ?? 0, low === undefined ? 0 : codeValue(low));
      } else {
        target.lengths.push(low.length);
        target.lows.push(codeValue(low));
        target.highs.push(codeValue(high));
        target.cids.push(cid);
      }
    }
    if (operands.length % size !== 0) {
      this.problems.fixed('a CID mapping is incomplete');
    }
  }

  // The code units of a destination, at most MAX_TO_UNICODE_UNITS of them, cut one short where the unit after the cut is the low half of a pair, so that no pair is split; the checks read the whole destination.
  private destination(bytes: Uint8Array): Destination {
    if (hasUnpaired(bytes)) {
      this.problems.unpaired(shownBytes(bytes), unitCount(bytes));
    }
    const count = unitCount(bytes);
    let kept = Math.min(count, MAX_TO_UNICODE_UNITS);
    const truncated = kept < count;
    if (truncated) {
      this.truncated++;
      if (isHigh(unitAt(bytes, kept - 1)) && isLow(unitAt(bytes, kept))) {
        kept--;
      }
    }
    return { units: Array.from({ length: kept }, (_, index) => unitAt(bytes, index)), truncated };
  }

  bfChars(operands: ReadonlyArray<ContentOperand>): void {
    for (let index = 0; index + 1 < operands.length; index += 2) {
      const source = codeBytes(operands[index]);
      const target = operands[index + 1];
      this.count();
      if (source === undefined || target?.kind !== 'string') {
        this.problems.fixed('a bfchar entry is not a code and a string');
      } else {
        const value = codeValue(source);
        this.unicode.push({ length: source.length, low: value, high: value }, { kind: 'string', ...this.destination(target.bytes) });
      }
    }
    if (operands.length % 2 !== 0) {
      this.problems.fixed('a bfchar entry is incomplete');
    }
  }

  // ISO 32000-1:2008, 9.10.3: "the value of the last byte in the string shall be less than or equal to 255 − (srcCode2 − srcCode1)"; "otherwise, the result of mapping is undefined."
  private stringRange(range: CodeRange, bytes: Uint8Array): void {
    const destination = this.destination(bytes);
    const last = bytes.at(-1) ?? 0;
    const span = range.high - range.low;
    if (last + span > 255) {
      this.problems.overflow(shownBytes(bytes), unitCount(bytes), span);
    }
    this.unicode.push(range, { kind: 'string', ...destination });
  }

  // "Consecutive codes starting with srcCode1 and ending with srcCode2 shall be mapped to the destination strings in the array starting with dstString1 and ending with dstStringm."
  private arrayRange(range: CodeRange, items: ReadonlyArray<PdfDirectObject>): void {
    const span = range.high - range.low;
    this.entries += items.length;
    if (this.entries > MAX_CMAP_ENTRIES) {
      throw new ResourceLimitError('cmap-entries', `a CMap defines more than ${String(MAX_CMAP_ENTRIES)} entries`);
    }
    const strings: Array<ReadonlyArray<number> | undefined> = [];
    for (let index = 0; index < Math.min(items.length, span + 1); index++) {
      const item = items[index];
      strings.push(item?.kind === 'string' ? this.destination(item.bytes).units : undefined);
    }
    if (strings.includes(undefined)) {
      this.problems.fixed('a bfrange array holds a value that is not a string');
    }
    if (items.length < span + 1) {
      this.problems.shortArray(items.length, span);
    }
    this.unicode.push(range, { kind: 'array', strings });
  }

  bfRanges(operands: ReadonlyArray<ContentOperand>): void {
    for (let index = 0; index + 2 < operands.length; index += 3) {
      const low = codeBytes(operands[index]);
      const high = codeBytes(operands[index + 1]);
      const target = operands[index + 2];
      this.count();
      const range =
        low === undefined || high === undefined || low.length !== high.length ? undefined : { length: low.length, low: codeValue(low), high: codeValue(high) };
      if (range === undefined || range.low > range.high) {
        this.problems.fixed('a bfrange has malformed bounds');
      } else if (target?.kind === 'string') {
        this.stringRange(range, target.bytes);
      } else if (target?.kind === 'array') {
        this.arrayRange(range, target.items);
      } else {
        this.problems.fixed('a bfrange destination is not a string or an array');
      }
    }
    if (operands.length % 3 !== 0) {
      this.problems.fixed('a bfrange entry is incomplete');
    }
  }

  operation(operator: string, operands: ReadonlyArray<ContentOperand>): void {
    switch (operator) {
      case 'def': {
        this.define(operands);
        break;
      }
      case 'usecmap': {
        const name = operands.at(-1);
        if (name?.kind === 'name') {
          this.useCMap = latin1(name.bytes);
        } else {
          this.problems.fixed('usecmap is not preceded by a name');
        }
        break;
      }
      case 'endcodespacerange': {
        this.codespaceRanges(operands);
        break;
      }
      case 'endcidchar': {
        this.cidMappings(operands, false, this.cids);
        break;
      }
      case 'endcidrange': {
        this.cidMappings(operands, true, this.cids);
        break;
      }
      case 'endnotdefchar': {
        this.cidMappings(operands, false, this.notdefs);
        break;
      }
      case 'endnotdefrange': {
        this.cidMappings(operands, true, this.notdefs);
        break;
      }
      case 'endbfchar': {
        this.bfChars(operands);
        break;
      }
      case 'endbfrange': {
        this.bfRanges(operands);
        break;
      }
      default: {
        // The PostScript around the mappings (findresource, begincmap, defineresource and the like) defines nothing a PDF reader uses.
        break;
      }
    }
  }

  // Bytes of the file that a name or a string read from it may share are copied, so that the CMap keeps none of the file.
  result(): ParsedCMap {
    return {
      name: this.name,
      writingMode: this.writingMode,
      cidSystemInfo: this.hasSystemInfo ? { registry: this.registry?.slice(), ordering: this.ordering?.slice(), supplement: this.supplement } : undefined,
      useCMap: this.useCMap,
      codespaces: { length: this.codespaceCount, records: this.codespaces.bytes() },
      cids: CidMappings.build(this.cids),
      notdefs: CidMappings.build(this.notdefs),
      unicode: UnicodeMappings.build(this.unicode),
      problems: this.problems.result(),
      truncated: this.truncated,
    };
  }
}

/**
 * Parses a CMap file: an embedded CMap (ISO 32000-1:2008, 9.7.5.3), a ToUnicode CMap, which "shall follow the syntax for CMaps introduced in 9.7.5" (9.10.3), or a predefined CMap a provider supplies.
 * The file is read as PDF tokens, operands before the operator that uses them; the PostScript procedures around the mappings are skipped.
 * Damage never throws: a token that cannot be lexed ends the parse and entries that are malformed are skipped, each recorded in `problems`.
 * More than MAX_CMAP_ENTRIES entries, or operands nested deeper than `maxNesting`, throw ResourceLimitError.
 */
export const parseCMap = (bytes: Uint8Array, maxNesting: number): ParsedCMap => {
  const reader = new CMapReader();
  try {
    // The reader keeps no name array, comparing names by their bytes, so the names a CMap shares arrays for are bounded.
    for (const { operator, operands } of readContentByteSpans(bytes, maxNesting, 'bounded')) {
      reader.operation(operator, operands);
    }
  } catch (error) {
    if (!(error instanceof ParseError)) {
      throw error;
    }
    reader.problems.end(`the CMap cannot be read past byte ${String(error.offset)}: ${error.message}`);
  }
  return reader.result();
};
