import type { CMapCode } from './mappingTable.ts';
import type { CidMapping, CidSystemInfo, CodespaceRange, ParsedCMap, UnicodeMapping } from './parseCMap.ts';

import { ResourceLimitError } from '../../error/resourceLimitError.ts';

import { MappingTable } from './mappingTable.ts';
import { MAX_CMAP_ENTRIES, utf16Slice } from './parseCMap.ts';

// One operation can show many strings, and one code can be compared with every codespace range, so neither the operation limit nor the glyph limit bounds this work.
const MAX_CODESPACE_CHECKS = 10_000_000;

/** The count of codespace checks spent splitting the strings one page shows, whichever fonts and CMaps split them: splitting fails once the count passes 10,000,000. */
export interface CodespaceBudget {
  checks: number;
}

/** The code a CMap reads at a position, and whether it matched a codespace range (ISO 32000-1:2008, 9.7.6.2) or was consumed by the partial-match rules for invalid codes (9.7.6.3). */
export interface CodeRead {
  readonly code: CMapCode;
  readonly valid: boolean;
}

const matchesPrefix = (range: CodespaceRange, bytes: Uint8Array, offset: number): number => {
  let matched = 0;
  while (matched < range.low.length && offset + matched < bytes.length) {
    const byte = bytes[offset + matched] ?? 0;
    if (byte < (range.low[matched] ?? 0) || byte > (range.high[matched] ?? 0)) {
      break;
    }
    matched++;
  }
  return matched;
};

const rangeKey = ({ low, high }: CodespaceRange): string => `${[...low].join(',')}/${[...high].join(',')}`;

const readValue = (bytes: Uint8Array, offset: number, length: number): number => {
  let value = 0;
  for (let index = offset; index < offset + length; index++) {
    value = value * 256 + (bytes[index] ?? 0);
  }
  return value;
};

const isHighSurrogate = (unit: number | undefined): boolean => unit !== undefined && unit >= 0xd8_00 && unit <= 0xdb_ff;

// The units of a destination that every code of its bfrange shares: all of a truncated destination's, else all but the last, or all but the last two when the second-to-last is a high surrogate, whose pairing depends on the incremented last unit.
const sharedUnits = (mapping: Extract<UnicodeMapping, { units: unknown }>): number => {
  const { units, truncated } = mapping;
  if (truncated) {
    return units.length;
  }
  return Math.max(0, units.length - (isHighSurrogate(units.at(-2)) ? 2 : 1));
};

/** A code's text, built only when it is read, and its length in UTF-16 code units, known before it is built. */
export interface UnicodeText {
  readonly units: number;
  readonly text: () => string;
}
/**
 * A CMap ready for lookups: code splitting by codespace ranges, character codes to CIDs and to Unicode text, with the CMap a usecmap names as `parent`.
 * ISO 32000-1:2008, Table 120, UseCMap: "the referencing CMap shall specify only the character mappings that differ from the referenced CMap", so codespace ranges and the writing mode come from the parent unless this CMap defines its own, and a code this CMap does not map is looked up in the parent.
 */
export class CMap {
  readonly name: string | undefined;
  readonly writingMode: 0 | 1;
  readonly cidSystemInfo: CidSystemInfo | undefined;
  private readonly codespaceChain: ReadonlyArray<ReadonlyArray<CodespaceRange>>;
  // The chain with each CMap's ranges grouped by code length, 1 to 4 bytes, so a child shares its parent's groups.
  private readonly codespaceChainByLength: ReadonlyArray<ReadonlyArray<ReadonlyArray<CodespaceRange>>>;
  private readonly codespaceKeys: ReadonlySet<string>;
  private readonly codespaceCount: number;
  private readonly entryCount: number;
  /** The name a usecmap gave for a CMap that could not be had; codes this CMap does not map are then of unknown meaning. */
  readonly unavailableParent: string | undefined;
  private readonly parent: CMap | undefined;
  private readonly cids: MappingTable<CidMapping>;
  private readonly notdefs: MappingTable<CidMapping>;
  private readonly unicodes: MappingTable<UnicodeMapping>;
  private readonly shortest: number;
  // The decoded shared units of each string destination read, so that the codes of a bfrange share one string of them.
  private readonly prefixes = new Map<UnicodeMapping, string>();
  /** How many destinations this CMap and the CMaps its usecmap chain names cut to MAX_TO_UNICODE_UNITS. */
  readonly truncated: number;

  constructor(parsed: ParsedCMap, parent?: CMap, unavailable?: string) {
    this.name = parsed.name;
    this.writingMode = parsed.writingMode ?? parent?.writingMode ?? 0;
    this.cidSystemInfo = parsed.cidSystemInfo ?? parent?.cidSystemInfo;
    const keys = new Set(parent?.codespaceKeys);
    const local = parsed.codespaces.filter(range => {
      const key = rangeKey(range);
      if (keys.has(key)) {
        return false;
      }
      keys.add(key);
      return true;
    });
    this.codespaceKeys = keys;
    this.codespaceChain = [local, ...(parent?.codespaceChain ?? [])];
    const inherited = parent?.codespaceChainByLength ?? [];
    this.codespaceChainByLength =
      local.length === 0 ? inherited : [[1, 2, 3, 4].map(length => local.filter(range => range.low.length === length)), ...inherited];
    this.codespaceCount = local.length + (parent?.codespaceCount ?? 0);
    this.entryCount =
      parsed.codespaces.length +
      parsed.cids.length +
      parsed.notdefs.length +
      parsed.unicode.reduce((count, mapping) => count + ('strings' in mapping ? mapping.strings.length : 1), 0) +
      (parent?.entryCount ?? 0);
    if (this.entryCount > MAX_CMAP_ENTRIES) {
      throw new ResourceLimitError('cmap-chain-entries', `a usecmap chain defines more than ${String(MAX_CMAP_ENTRIES)} entries`);
    }
    this.unavailableParent = unavailable ?? parent?.unavailableParent;
    this.parent = parent;
    this.truncated = parsed.truncated + (parent?.truncated ?? 0);
    this.cids = new MappingTable(parsed.cids);
    this.notdefs = new MappingTable(parsed.notdefs);
    this.unicodes = new MappingTable(parsed.unicode);
    this.shortest = local.reduce((shortest, range) => Math.min(shortest, range.low.length), parent?.shortest ?? 4);
  }

  private match(range: CodespaceRange, bytes: Uint8Array, offset: number, budget: CodespaceBudget): number {
    if (++budget.checks > MAX_CODESPACE_CHECKS) {
      throw new ResourceLimitError('codespace-checks', `the page's shown strings take more than ${String(MAX_CODESPACE_CHECKS)} codespace checks to split`);
    }
    return matchesPrefix(range, bytes, offset);
  }

  // 9.7.6.3: "a) If the first byte extracted from the string to be shown does not match the first byte of any codespace range, the range having the shortest codes shall be chosen."
  // "b) Otherwise …, for each additional byte extracted, the code accumulated so far shall be matched against the beginnings of all longer codespace ranges until the longest such partial match has been found. If multiple codespace ranges have partial matches of the same length, the one having the shortest codes shall be chosen."
  private invalidLength(bytes: Uint8Array, offset: number, budget: CodespaceBudget): number {
    let best = 0;
    let length = this.codespaceCount === 0 ? 1 : this.shortest;
    for (const ranges of this.codespaceChain) {
      for (const range of ranges) {
        const matched = this.match(range, bytes, offset, budget);
        const { length: rangeLength } = range.low;
        if (matched > best || (matched === best && matched > 0 && rangeLength < length)) {
          best = matched;
          length = rangeLength;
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
      for (const byLength of this.codespaceChainByLength) {
        for (const range of byLength[length - 1] ?? []) {
          if (this.match(range, bytes, offset, budget) === length) {
            return { code: { value: readValue(bytes, offset, length), length }, valid: true };
          }
        }
      }
    }
    const length = Math.max(1, Math.min(this.invalidLength(bytes, offset, budget), remaining));
    return { code: { value: readValue(bytes, offset, length), length }, valid: false };
  }

  /** The CID a character mapping gives the code, here or in the CMap usecmap names, or undefined when none does. */
  mapped(code: CMapCode): number | undefined {
    const mapping = this.cids.find(code);
    if (mapping !== undefined) {
      return mapping.cid + (code.value - mapping.low);
    }
    return this.parent?.mapped(code);
  }

  /**
   * The CID a notdef mapping gives the code, here or in the CMap usecmap names, or undefined when none does.
   * A notdef range maps every code in it to its one CID, a substitute glyph (9.7.6.3): the 9.7.5.4 EXAMPLE maps codes <00> to <1F> to CID 231, the CID its cidrange gives the space code <20>.
   */
  notdef(code: CMapCode): number | undefined {
    const mapping = this.notdefs.find(code);
    if (mapping !== undefined) {
      return mapping.cid;
    }
    return this.parent?.notdef(code);
  }

  /**
   * The CID a code selects: its character mapping, else its notdef mapping, else 0.
   * ISO 32000-1:2008, 9.7.6.3: "If the CMap does not contain either a character mapping or a notdef mapping for the code, descendant 0 shall be selected and the glyph for CID 0 shall be substituted".
   */
  cid(code: CMapCode): number {
    return this.mapped(code) ?? this.notdef(code) ?? 0;
  }

  private prefixOf(mapping: Extract<UnicodeMapping, { units: unknown }>): string {
    let prefix = this.prefixes.get(mapping);
    if (prefix === undefined) {
      prefix = utf16Slice(mapping.units, 0, sharedUnits(mapping)).text;
      this.prefixes.set(mapping, prefix);
    }
    return prefix;
  }

  /**
   * The text a ToUnicode CMap maps the code to (ISO 32000-1:2008, 9.10.3), with its length, here or in the CMap usecmap names; undefined when neither maps it.
   * ISO 32000-1:2008, 9.10.3: "the last byte of the string shall be incremented for each consecutive code in the source code range"; the last UTF-16 code unit is incremented as an integer, which gives the same result wherever the clause defines one, and a unit past U+FFFF reads as U+FFFD.
   * Each unit of a destination gives one code unit of the text, so the length is the destination's.
   */
  unicodeText(code: CMapCode): UnicodeText | undefined {
    const mapping = this.unicodes.find(code);
    if (mapping === undefined) {
      return this.parent?.unicodeText(code);
    }
    if ('strings' in mapping) {
      const text = mapping.strings[code.value - mapping.low];
      return text === undefined ? undefined : { units: text.length, text: () => text };
    }
    const { units } = mapping;
    return {
      units: units.length,
      text: () => {
        const shared = sharedUnits(mapping);
        if (shared === units.length) {
          return this.prefixOf(mapping);
        }
        const tail = units.slice(shared);
        tail[tail.length - 1] = (tail.at(-1) ?? 0) + (code.value - mapping.low);
        return this.prefixOf(mapping) + utf16Slice(tail, 0, tail.length).text;
      },
    };
  }

  /** The text a ToUnicode CMap maps the code to, as `unicodeText` gives it, or undefined when it has no mapping for it. */
  unicode(code: CMapCode): string | undefined {
    return this.unicodeText(code)?.text();
  }
}
