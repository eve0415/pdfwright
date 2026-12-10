import type { CidMappings, UnicodeMappings, UnicodeText } from './codeMappings.ts';
import type { CMapCode } from './mappingTable.ts';
import type { CidSystemInfo, ParsedCMap } from './parseCMap.ts';

import { currentMeter } from '../../document/operation.ts';
import { ResourceLimitError } from '../../error/resourceLimitError.ts';

import { MAX_CMAP_ENTRIES } from './parseCMap.ts';

// One operation can show many strings, and one code can be compared with every codespace range, so neither the operation limit nor the glyph limit bounds this work.
const MAX_CODESPACE_CHECKS = 10_000_000;

// The processed bytes a lookup charges for each CMap of the usecmap chain it searches past the one asked: the chain can be as deep as the document's maxNesting, and a code no CMap maps searches all of it.
const ANCESTOR_SEARCH_BYTES = 16;

/** The count of codespace checks spent splitting the strings one page shows, whichever fonts and CMaps split them: splitting fails once the count passes 10,000,000. */
export interface CodespaceBudget {
  checks: number;
}

/** The code a CMap reads at a position, and whether it matched a codespace range (ISO 32000-1:2008, 9.7.6.2) or was consumed by the partial-match rules for invalid codes (9.7.6.3). */
export interface CodeRead {
  readonly code: CMapCode;
  readonly valid: boolean;
}

// The codespace ranges of one length a CMap defines, in the order read: range i has its lower bound at bytes 2 × length × i onwards and its upper bound right after it.
type CodespaceGroup = Uint8Array;

const NO_RANGES: CodespaceGroup = new Uint8Array();

interface CodespaceLink {
  readonly groups: ReadonlyArray<CodespaceGroup>;
  readonly parent: CodespaceLink | undefined;
  readonly shortest: number;
  readonly baseKeys: ReadonlySet<string> | undefined;
  readonly extraKeys: RangeKeys | undefined;
}

// The first file's set is shared unchanged. Later keys form a binary radix tree that copies only the path to an insertion, so siblings can share inherited keys without seeing each other's additions.
type RangeKeys = string | { readonly bit: number; readonly zero: RangeKeys; readonly one: RangeKeys };

const keyBit = (key: string, bit: number): number => key.charCodeAt(bit >>> 3) & (0x80 >>> (bit & 7));

const insertKey = (tree: RangeKeys, key: string, bit: number): RangeKeys => {
  if (typeof tree === 'string' || bit < tree.bit) {
    return keyBit(key, bit) === 0 ? { bit, zero: key, one: tree } : { bit, zero: tree, one: key };
  }
  return keyBit(key, tree.bit) === 0 ? { ...tree, zero: insertKey(tree.zero, key, bit) } : { ...tree, one: insertKey(tree.one, key, bit) };
};

// Branches skip bits common to all their keys, so lookup and insertion each take at most 72 bit tests for a key of at most nine bytes.
const addKey = (tree: RangeKeys | undefined, key: string): RangeKeys => {
  if (tree === undefined) {
    return key;
  }
  let found = tree;
  while (typeof found !== 'string') {
    found = keyBit(key, found.bit) === 0 ? found.zero : found.one;
  }
  if (found === key) {
    return tree;
  }
  let byte = 0;
  while (key.charCodeAt(byte) === found.charCodeAt(byte)) {
    byte++;
  }
  const bit = 8 * byte + Math.clz32(key.charCodeAt(byte) ^ found.charCodeAt(byte)) - 24;
  return insertKey(tree, key, bit);
};

// How many leading bytes of the code at `offset` lie within the range starting at byte `at` of `group`, whose codes have `length` bytes.
const matchesPrefix = (group: CodespaceGroup, at: number, length: number, bytes: Uint8Array, offset: number): number => {
  let matched = 0;
  while (matched < length && offset + matched < bytes.length) {
    const byte = bytes[offset + matched] ?? 0;
    if (byte < (group[at + matched] ?? 0) || byte > (group[at + length + matched] ?? 0)) {
      break;
    }
    matched++;
  }
  return matched;
};

// A key for a range's length and bounds that tells two ranges apart exactly.
const rangeKey = (group: CodespaceGroup, at: number, length: number): string => String.fromCharCode(length, ...group.subarray(at, at + 2 * length));

const readValue = (bytes: Uint8Array, offset: number, length: number): number => {
  let value = 0;
  for (let index = offset; index < offset + length; index++) {
    value = value * 256 + (bytes[index] ?? 0);
  }
  return value;
};

// Add only ranges that neither an earlier range of the file nor a CMap of the usecmap chain defines, keeping this CMap's groups before the inherited groups.
const appendCodespaces = ({ records, length: count }: ParsedCMap['codespaces'], parent: CodespaceLink | undefined): CodespaceLink | undefined => {
  if (records.length === 0) {
    return parent;
  }
  const base = parent === undefined && count > 1 ? new Set<string>() : undefined;
  const baseKeys = base ?? parent?.baseKeys;
  let extraKeys = parent?.extraKeys;
  const kept: Array<Array<number>> = [[], [], [], []];
  for (let at = 0; at < records.length;) {
    const length = records[at] ?? 1;
    const end = at + 1 + 2 * length;
    const key = rangeKey(records, at + 1, length);
    const added = baseKeys?.has(key) ? extraKeys : addKey(extraKeys, key);
    if (added !== extraKeys) {
      if (base === undefined) {
        extraKeys = added;
      } else {
        base.add(key);
      }
      kept[length - 1]?.push(...records.subarray(at + 1, end));
    }
    at = end;
  }
  const shortest = kept.findIndex(bounds => bounds.length !== 0) + 1;
  if (shortest === 0) {
    return parent;
  }
  const groups = kept.map(bounds => (bounds.length === 0 ? NO_RANGES : Uint8Array.from(bounds)));
  return { groups, parent, shortest: Math.min(shortest, parent?.shortest ?? 4), baseKeys, extraKeys };
};

/**
 * A CMap ready for lookups: code splitting by codespace ranges, character codes to CIDs and to Unicode text, with the CMap a usecmap names as `parent`.
 * ISO 32000-1:2008, Table 120, UseCMap: "the referencing CMap shall specify only the character mappings that differ from the referenced CMap", so the writing mode comes from the parent unless this CMap defines its own, a code is split by the codespace ranges of this CMap and of every CMap of its usecmap chain together, and a code this CMap does not map is looked up in the parent.
 * Its mappings use compact columns for codes, bounds and CIDs, and store Unicode destinations as 2-byte code units.
 */
export class CMap {
  readonly name: string | undefined;
  readonly writingMode: 0 | 1;
  readonly cidSystemInfo: CidSystemInfo | undefined;
  private readonly codespaces: CodespaceLink | undefined;
  private readonly entryCount: number;
  /** The name a usecmap gave for a CMap that could not be had; codes this CMap does not map are then of unknown meaning. */
  readonly unavailableParent: string | undefined;
  private readonly parent: CMap | undefined;
  private readonly cids: CidMappings;
  private readonly notdefs: CidMappings;
  private readonly unicodes: UnicodeMappings;
  /** How many destinations this CMap and the CMaps its usecmap chain names cut to MAX_TO_UNICODE_UNITS. */
  readonly truncated: number;

  constructor(parsed: ParsedCMap, parent?: CMap, unavailable?: string) {
    this.name = parsed.name;
    this.writingMode = parsed.writingMode ?? parent?.writingMode ?? 0;
    this.cidSystemInfo = parsed.cidSystemInfo ?? parent?.cidSystemInfo;
    this.entryCount = parsed.codespaces.length + parsed.cids.length + parsed.notdefs.length + parsed.unicode.count + (parent?.entryCount ?? 0);
    if (this.entryCount > MAX_CMAP_ENTRIES) {
      throw new ResourceLimitError('cmap-chain-entries', `a usecmap chain defines more than ${String(MAX_CMAP_ENTRIES)} entries`);
    }
    this.codespaces = appendCodespaces(parsed.codespaces, parent?.codespaces);
    this.unavailableParent = unavailable ?? parent?.unavailableParent;
    this.parent = parent;
    this.cids = parsed.cids;
    this.notdefs = parsed.notdefs;
    this.unicodes = parsed.unicode;
    this.truncated = parsed.truncated + (parent?.truncated ?? 0);
  }

  private match(group: CodespaceGroup, at: number, length: number, bytes: Uint8Array, offset: number, budget: CodespaceBudget): number {
    if (++budget.checks > MAX_CODESPACE_CHECKS) {
      throw new ResourceLimitError('codespace-checks', `the page's shown strings take more than ${String(MAX_CODESPACE_CHECKS)} codespace checks to split`);
    }
    return matchesPrefix(group, at, length, bytes, offset);
  }

  // 9.7.6.3: "a) If the first byte extracted from the string to be shown does not match the first byte of any codespace range, the range having the shortest codes shall be chosen."
  // "b) Otherwise …, for each additional byte extracted, the code accumulated so far shall be matched against the beginnings of all longer codespace ranges until the longest such partial match has been found. If multiple codespace ranges have partial matches of the same length, the one having the shortest codes shall be chosen."
  private invalidLength(bytes: Uint8Array, offset: number, budget: CodespaceBudget): number {
    let best = 0;
    let length = this.codespaces?.shortest ?? 1;
    for (let link = this.codespaces; link !== undefined; link = link.parent) {
      for (const [index, group] of link.groups.entries()) {
        const rangeLength = index + 1;
        for (let at = 0; at < group.length; at += 2 * rangeLength) {
          const matched = this.match(group, at, rangeLength, bytes, offset, budget);
          if (matched > best || (matched === best && matched > 0 && rangeLength < length)) {
            best = matched;
            length = rangeLength;
          }
        }
      }
    }
    return length;
  }

  /**
   * Reads the code at `offset`. ISO 32000-1:2008, 9.7.6.2: "the first byte shall be matched against 1-byte codespace ranges; if no match is found, a second byte shall be extracted, and the 2-byte code shall be matched against 2-byte codespace ranges", up to 4 bytes.
   * A code that matches no range is consumed by the rules of 9.7.6.3 and is `valid: false`; a code cut short by the end of the string is shorter than its range.
   * Each codespace range the read compares the code with is counted in `budget`, the count of the page being shown.
   */
  read(bytes: Uint8Array, offset: number, budget: CodespaceBudget): CodeRead {
    const remaining = bytes.length - offset;
    for (let length = 1; length <= 4 && length <= remaining; length++) {
      for (let link = this.codespaces; link !== undefined; link = link.parent) {
        const group = link.groups[length - 1] ?? NO_RANGES;
        for (let at = 0; at < group.length; at += 2 * length) {
          if (this.match(group, at, length, bytes, offset, budget) === length) {
            return { code: { value: readValue(bytes, offset, length), length }, valid: true };
          }
        }
      }
    }
    const length = Math.max(1, Math.min(this.invalidLength(bytes, offset, budget), remaining));
    return { code: { value: readValue(bytes, offset, length), length }, valid: false };
  }

  /** The CID a character mapping gives the code, here or in the CMap usecmap names, or undefined when none does; each CMap of the chain searched past this one is charged 16 processed bytes, as it is by `notdef` and `unicodeText`. */
  mapped(code: CMapCode): number | undefined {
    let cid = this.cids.find(code, true);
    for (let cmap = this.parent; cid === undefined && cmap !== undefined; cmap = cmap.parent) {
      currentMeter().charge(ANCESTOR_SEARCH_BYTES);
      cid = cmap.cids.find(code, true);
    }
    return cid;
  }

  /**
   * The CID a notdef mapping gives the code, here or in the CMap usecmap names, or undefined when none does.
   * A notdef range maps every code in it to its one CID, a substitute glyph (9.7.6.3): the 9.7.5.4 EXAMPLE maps codes <00> to <1F> to CID 231, the CID its cidrange gives the space code <20>.
   */
  notdef(code: CMapCode): number | undefined {
    let cid = this.notdefs.find(code, false);
    for (let cmap = this.parent; cid === undefined && cmap !== undefined; cmap = cmap.parent) {
      currentMeter().charge(ANCESTOR_SEARCH_BYTES);
      cid = cmap.notdefs.find(code, false);
    }
    return cid;
  }

  /** The text a ToUnicode CMap maps the code to (ISO 32000-1:2008, 9.10.3), with its length, here or in the CMap usecmap names; undefined when neither maps it, or when the mapping that holds it is an array with no string for it (see UnicodeMappings). */
  unicodeText(code: CMapCode): UnicodeText | undefined {
    let found = this.unicodes.text(code);
    for (let cmap = this.parent; found === undefined && cmap !== undefined; cmap = cmap.parent) {
      currentMeter().charge(ANCESTOR_SEARCH_BYTES);
      found = cmap.unicodes.text(code);
    }
    return found ?? undefined;
  }

  /** The text a ToUnicode CMap maps the code to, as `unicodeText` gives it, or undefined when it has no mapping for it. */
  unicode(code: CMapCode): string | undefined {
    return this.unicodeText(code)?.text();
  }
}
