import type { CidMappings, UnicodeMappings, UnicodeText } from './codeMappings.ts';
import type { CMapCode } from './mappingTable.ts';
import type { CidSystemInfo, ParsedCMap } from './parseCMap.ts';

import { ResourceLimitError } from '../../error/resourceLimitError.ts';
import { currentMeter } from '../../operation/operation.ts';

import { MAX_CMAP_ENTRIES } from './parseCMap.ts';

// One operation can show many strings, and one code can be compared with every codespace range, so neither the operation limit nor the glyph limit bounds this work.
const MAX_CODESPACE_CHECKS = 10_000_000;

// The processed bytes a lookup charges for each CMap of the usecmap chain it searches past the one asked: a chain built from cached CMaps can be as long as the 65,536 entries it may define, past the document's maxNesting, and a code no CMap maps searches all of it.
const ANCESTOR_SEARCH_BYTES = 16;

// The processed bytes a CMap built over a usecmap chain charges for each key of the chain's codespace ranges it copies into its own set of keys.
const KEY_COPY_BYTES = 16;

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

// The keys of every codespace range a usecmap chain kept, in sets each more than twice the size of the next, so that the 65,536 ranges a chain may define are in at most 15 sets (J. L. Bentley and J. B. Saxe, "Decomposable searching problems I: Static-to-dynamic transformation", 1980).
type RangeKeys = ReadonlyArray<ReadonlySet<string>>;

interface CodespaceLink {
  readonly groups: ReadonlyArray<CodespaceGroup>;
  readonly parent: CodespaceLink | undefined;
  readonly shortest: number;
  readonly keys: RangeKeys;
}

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
// The keys of the ranges added form a new set, into which the inherited sets no more than twice its size are copied, each key copied charged; the chain's sets are shared, never changed, so a CMap and every CMap that uses it hold the keys they copied and their own.
const appendCodespaces = ({ records }: ParsedCMap['codespaces'], parent: CodespaceLink | undefined): CodespaceLink | undefined => {
  const inherited = parent?.keys ?? [];
  const added = new Set<string>();
  const kept: Array<Array<number>> = [[], [], [], []];
  for (let at = 0; at < records.length;) {
    const length = records[at] ?? 1;
    const end = at + 1 + 2 * length;
    const key = rangeKey(records, at + 1, length);
    if (!added.has(key) && !inherited.some(keys => keys.has(key))) {
      added.add(key);
      kept[length - 1]?.push(...records.subarray(at + 1, end));
    }
    at = end;
  }
  if (added.size === 0) {
    return parent;
  }
  const keys = [...inherited];
  for (let last = keys.at(-1); last !== undefined && last.size <= 2 * added.size; last = keys.at(-1)) {
    currentMeter().charge(KEY_COPY_BYTES * last.size);
    for (const key of last) {
      added.add(key);
    }
    keys.pop();
  }
  keys.push(added);
  const shortest = kept.findIndex(bounds => bounds.length !== 0) + 1;
  const groups = kept.map(bounds => (bounds.length === 0 ? NO_RANGES : Uint8Array.from(bounds)));
  return { groups, parent, shortest: Math.min(shortest, parent?.shortest ?? 4), keys };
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
  /** The lengths of the codes that match the codespace ranges of this CMap and of its usecmap chain (ISO 32000-1:2008, 9.7.6.2), and of the codes their bfchar and bfrange entries map, each with bit n − 1 set for codes of n bytes. */
  readonly codeLengths: number;
  readonly unicodeLengths: number;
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
    this.codeLengths =
      (this.codespaces?.groups ?? []).reduce((lengths, group, index) => (group.length === 0 ? lengths : lengths | (1 << index)), 0) |
      (parent?.codeLengths ?? 0);
    this.unicodeLengths = parsed.unicode.codeLengths | (parent?.unicodeLengths ?? 0);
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
