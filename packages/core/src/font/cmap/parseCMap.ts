import type { ContentOperand } from '../../content/contentOperations.ts';
import type { PdfDirectObject } from '../../object/pdfObject.ts';

import { readContentByteSpans } from '../../content/contentOperations.ts';
import { ParseError } from '../../error/parseError.ts';
import { ResourceLimitError } from '../../error/resourceLimitError.ts';
import { pdfName } from '../../object/pdfObject.ts';

/** The most codespace ranges, character mappings and notdef mappings one CMap may define; more throws ResourceLimitError. */
export const MAX_CMAP_ENTRIES = 65_536;

/**
 * The most UTF-16 code units of a bfchar or bfrange destination a CMap keeps; a longer destination is cut to its first 512, or 511 where a surrogate pair straddles the cut, and counted in `truncated`.
 * ISO 32000-1:2008, 9.10.3 bounds a destination at 512 bytes, 256 code units, so the cap is twice what the clause allows.
 */
export const MAX_TO_UNICODE_UNITS = 512;

/** A codespace range: codes of the bounds' length whose every byte lies between the corresponding bytes of the bounds (ISO 32000-1:2008, 9.7.6.2). */
export interface CodespaceRange {
  readonly low: Uint8Array;
  readonly high: Uint8Array;
}

/** Consecutive codes of one length, as big-endian numbers from `low` to `high`; a single-code mapping has `low` equal to `high`. */
export interface CodeRange {
  readonly length: number;
  readonly low: number;
  readonly high: number;
}

/** A cidchar, cidrange, notdefchar or notdefrange mapping: in a cidrange, code `low + i` selects CID `cid + i`. */
export interface CidMapping extends CodeRange {
  readonly cid: number;
}

/**
 * A bfchar or bfrange mapping to text (ISO 32000-1:2008, 9.10.3).
 * `units` is the UTF-16 destination of a bfchar or of a bfrange with a string destination, whose last code unit is incremented for each code after `low` unless the destination was `truncated` to MAX_TO_UNICODE_UNITS, when every code maps to the units kept; `strings` is the decoded array destination of a bfrange.
 */
export type UnicodeMapping =
  | (CodeRange & { readonly units: ReadonlyArray<number>; readonly truncated: boolean })
  | (CodeRange & { readonly strings: ReadonlyArray<string | undefined> });

export interface CidSystemInfo {
  readonly registry: Uint8Array | undefined;
  readonly ordering: Uint8Array | undefined;
  readonly supplement: number | undefined;
}

/** Damage a CMap parse found: `damaged` for an entry or token it skipped, `range-overflow` for a bfrange string destination past the bound of 9.10.3. */
export interface CMapProblem {
  readonly kind: 'damaged' | 'range-overflow';
  readonly detail: string;
}

/** A CMap file's definitions, in the order read, before any usecmap is resolved. */
export interface ParsedCMap {
  readonly name: string | undefined;
  readonly writingMode: 0 | 1 | undefined;
  readonly cidSystemInfo: CidSystemInfo | undefined;
  /** The name a usecmap operator gives. */
  readonly useCMap: string | undefined;
  readonly codespaces: ReadonlyArray<CodespaceRange>;
  readonly cids: ReadonlyArray<CidMapping>;
  readonly notdefs: ReadonlyArray<CidMapping>;
  readonly unicode: ReadonlyArray<UnicodeMapping>;
  readonly problems: ReadonlyArray<CMapProblem>;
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

const hexOf = (bytes: Uint8Array): string => `<${[...bytes].map(byte => byte.toString(16).padStart(2, '0')).join('')}>`;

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

// The bytes that hold the first `units` code units.
const unitBytes = (bytes: Uint8Array, units: number): Uint8Array => bytes.subarray(0, Math.min(bytes.length, units * 2 - (bytes.length % 2)));

const isHigh = (unit: number | undefined): boolean => unit !== undefined && unit >= 0xd8_00 && unit <= 0xdb_ff;
const isLow = (unit: number | undefined): boolean => unit !== undefined && unit >= 0xdc_00 && unit <= 0xdf_ff;

/** Text decoded from UTF-16, and whether a lone surrogate in it became U+FFFD. */
export interface Utf16Text {
  readonly text: string;
  readonly unpaired: boolean;
}

// One call per chunk keeps each argument list well under every engine's limit.
const CHUNK_UNITS = 4096;

/**
 * Text of UTF-16 code units from `start` to `end` with surrogate pairs joined, each lone surrogate and each unit past U+FFFF read as U+FFFD.
 * Each unit gives one code unit of the text, so the text is built from them directly, flat for up to CHUNK_UNITS units, rather than one code point at a time.
 */
export const utf16Slice = (units: ReadonlyArray<number>, start: number, end: number): Utf16Text => {
  const codes: Array<number> = [];
  let unpaired = false;
  for (let index = start; index < end; index++) {
    const unit = units[index] ?? 0;
    if (isHigh(unit) && isLow(units[index + 1]) && index + 1 < end) {
      codes.push(unit, units[index + 1] ?? 0);
      index++;
    } else if (isHigh(unit) || isLow(unit)) {
      codes.push(0xff_fd);
      unpaired = true;
    } else {
      codes.push(unit > 0xff_ff ? 0xff_fd : unit);
    }
  }
  let text = '';
  for (let offset = 0; offset < codes.length; offset += CHUNK_UNITS) {
    text += String.fromCharCode(...codes.slice(offset, offset + CHUNK_UNITS));
  }
  return { text, unpaired };
};

export const utf16Text = (units: ReadonlyArray<number>): Utf16Text => utf16Slice(units, 0, units.length);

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

// A destination in a problem's detail: its bytes in hexadecimal, or for one past MAX_TO_UNICODE_UNITS those of its first 512 code units and its length.
const destinationHex = (bytes: Uint8Array): string => {
  const count = unitCount(bytes);
  return count <= MAX_TO_UNICODE_UNITS
    ? hexOf(bytes)
    : `${hexOf(unitBytes(bytes, MAX_TO_UNICODE_UNITS))} (the first ${String(MAX_TO_UNICODE_UNITS)} of ${String(count)} code units)`;
};

// The code units a destination keeps, and whether it was cut to keep them.
interface Destination {
  readonly units: ReadonlyArray<number>;
  readonly truncated: boolean;
}

class CMapReader {
  name: string | undefined = undefined;
  writingMode: 0 | 1 | undefined = undefined;
  useCMap: string | undefined = undefined;
  registry: Uint8Array | undefined = undefined;
  ordering: Uint8Array | undefined = undefined;
  supplement: number | undefined = undefined;
  hasSystemInfo = false;
  readonly codespaces: Array<CodespaceRange> = [];
  readonly cids: Array<CidMapping> = [];
  readonly notdefs: Array<CidMapping> = [];
  readonly unicode: Array<UnicodeMapping> = [];
  readonly problems: Array<CMapProblem> = [];
  truncated = 0;
  private entries = 0;

  private count(): void {
    this.entries++;
    if (this.entries > MAX_CMAP_ENTRIES) {
      throw new ResourceLimitError('cmap-entries', `a CMap defines more than ${String(MAX_CMAP_ENTRIES)} entries`);
    }
  }

  damaged(detail: string): void {
    this.problems.push({ kind: 'damaged', detail });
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
        this.damaged('a codespace range is not two codes of one length');
      } else {
        this.codespaces.push({ low, high });
      }
    }
    if (operands.length % 2 !== 0) {
      this.damaged('a codespace range has no upper bound');
    }
  }

  // cidchar and notdefchar entries are `code CID`; cidrange and notdefrange entries are `low high CID` (9.7.5.4, EXAMPLE).
  cidMappings(operands: ReadonlyArray<ContentOperand>, range: boolean, target: Array<CidMapping>): void {
    const size = range ? 3 : 2;
    for (let index = 0; index + size - 1 < operands.length; index += size) {
      const low = codeBytes(operands[index]);
      const high = range ? codeBytes(operands[index + 1]) : low;
      const cid = integerOf(operands[index + size - 1]);
      this.count();
      if (low === undefined || high === undefined || cid === undefined || low.length !== high.length || codeValue(low) > codeValue(high)) {
        this.damaged(`a CID mapping at ${hexOf(low ?? new Uint8Array())} is malformed`);
      } else {
        target.push({ length: low.length, low: codeValue(low), high: codeValue(high), cid });
      }
    }
    if (operands.length % size !== 0) {
      this.damaged('a CID mapping is incomplete');
    }
  }

  // The code units of a destination, at most MAX_TO_UNICODE_UNITS of them, cut one short where the unit after the cut is the low half of a pair, so that no pair is split; the checks read the whole destination.
  private destination(bytes: Uint8Array): Destination {
    if (hasUnpaired(bytes)) {
      this.damaged(`the destination ${destinationHex(bytes)} has an unpaired surrogate`);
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
        this.damaged('a bfchar entry is not a code and a string');
      } else {
        const value = codeValue(source);
        this.unicode.push({ length: source.length, low: value, high: value, ...this.destination(target.bytes) });
      }
    }
    if (operands.length % 2 !== 0) {
      this.damaged('a bfchar entry is incomplete');
    }
  }

  // ISO 32000-1:2008, 9.10.3: "the value of the last byte in the string shall be less than or equal to 255 − (srcCode2 − srcCode1)"; "otherwise, the result of mapping is undefined."
  private stringRange(range: CodeRange, bytes: Uint8Array): void {
    const destination = this.destination(bytes);
    const last = bytes.at(-1) ?? 0;
    const span = range.high - range.low;
    if (last + span > 255) {
      this.problems.push({ kind: 'range-overflow', detail: `the bfrange ${destinationHex(bytes)} passes byte 255 over ${String(span + 1)} codes` });
    }
    this.unicode.push({ ...range, ...destination });
  }

  // "Consecutive codes starting with srcCode1 and ending with srcCode2 shall be mapped to the destination strings in the array starting with dstString1 and ending with dstStringm."
  private arrayRange(range: CodeRange, items: ReadonlyArray<PdfDirectObject>): void {
    const count = range.high - range.low + 1;
    this.entries += items.length;
    if (this.entries > MAX_CMAP_ENTRIES) {
      throw new ResourceLimitError('cmap-entries', `a CMap defines more than ${String(MAX_CMAP_ENTRIES)} entries`);
    }
    const strings: Array<string | undefined> = [];
    for (let index = 0; index < Math.min(items.length, count); index++) {
      const item = items[index];
      strings.push(item?.kind === 'string' ? utf16Text(this.destination(item.bytes).units).text : undefined);
    }
    if (strings.includes(undefined)) {
      this.damaged('a bfrange array holds a value that is not a string');
    }
    if (items.length < count) {
      this.damaged(`a bfrange array has ${String(items.length)} strings for ${String(count)} codes`);
    }
    this.unicode.push({ ...range, strings });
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
        this.damaged('a bfrange has malformed bounds');
      } else if (target?.kind === 'string') {
        this.stringRange(range, target.bytes);
      } else if (target?.kind === 'array') {
        this.arrayRange(range, target.items);
      } else {
        this.damaged('a bfrange destination is not a string or an array');
      }
    }
    if (operands.length % 3 !== 0) {
      this.damaged('a bfrange entry is incomplete');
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
          this.damaged('usecmap is not preceded by a name');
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

  result(): ParsedCMap {
    return {
      name: this.name,
      writingMode: this.writingMode,
      cidSystemInfo: this.hasSystemInfo ? { registry: this.registry, ordering: this.ordering, supplement: this.supplement } : undefined,
      useCMap: this.useCMap,
      codespaces: this.codespaces,
      cids: this.cids,
      notdefs: this.notdefs,
      unicode: this.unicode,
      problems: this.problems,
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
    reader.damaged(`the CMap cannot be read past byte ${String(error.offset)}: ${error.message}`);
  }
  return reader.result();
};
