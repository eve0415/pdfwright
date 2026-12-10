import type { CMapCode } from './mappingTable.ts';

import { MappingTable } from './mappingTable.ts';

/** Text decoded from UTF-16, and whether a lone surrogate in it became U+FFFD. */
export interface Utf16Text {
  readonly text: string;
  readonly unpaired: boolean;
}

const isHigh = (unit: number | undefined): boolean => unit !== undefined && unit >= 0xd8_00 && unit <= 0xdb_ff;
const isLow = (unit: number | undefined): boolean => unit !== undefined && unit >= 0xdc_00 && unit <= 0xdf_ff;

/**
 * Text of UTF-16 code units with surrogate pairs joined, each lone surrogate and each unit past U+FFFF read as U+FFFD.
 * Each unit gives one code unit of the text, so the text is built from them in one call rather than one code point at a time; every destination a CMap keeps has at most 512 units, well under every engine's argument limit.
 */
export const utf16Text = (units: ArrayLike<number>): Utf16Text => {
  const codes: Array<number> = [];
  let unpaired = false;
  for (let index = 0; index < units.length; index++) {
    const unit = units[index] ?? 0;
    const next = units[index + 1];
    if (isHigh(unit) && isLow(next)) {
      codes.push(unit, next ?? 0);
      index++;
    } else if (isHigh(unit) || isLow(unit)) {
      codes.push(0xff_fd);
      unpaired = true;
    } else {
      codes.push(unit > 0xff_ff ? 0xff_fd : unit);
    }
  }
  return { text: String.fromCharCode(...codes), unpaired };
};

/** A code's text, built when it is read from a string destination and decoded with the CMap from an array destination, and its length in UTF-16 code units, known before it is read. */
export interface UnicodeText {
  readonly units: number;
  readonly text: () => string;
}

/** A typed array that grows by doubling, for what a CMap file defines while it is read. */
export class GrowingArray<T extends Uint8Array | Uint16Array> {
  private readonly allocate: (length: number) => T;
  private data: T;
  length: number = 0;

  constructor(allocate: (length: number) => T, capacity: number) {
    this.allocate = allocate;
    this.data = allocate(capacity);
  }

  push(values: ArrayLike<number>): void {
    let capacity = this.data.length;
    while (this.length + values.length > capacity) {
      capacity *= 2;
    }
    if (capacity > this.data.length) {
      const grown = this.allocate(capacity);
      grown.set(this.data);
      this.data = grown;
    }
    this.data.set(values, this.length);
    this.length += values.length;
  }

  at(index: number): number {
    return this.data[index] ?? 0;
  }

  /** The values pushed, in an array of their length. */
  values(): T {
    const values = this.allocate(this.length);
    values.set(this.data.subarray(0, this.length));
    return values;
  }
}

const cidStore = (values: ReadonlyArray<number>): Uint16Array | Uint32Array | Float64Array => {
  const highest = values.reduce((max, value) => Math.max(max, value), 0);
  if (highest <= 0xff_ff) {
    return Uint16Array.from(values);
  }
  return highest <= 0xff_ff_ff_ff ? Uint32Array.from(values) : Float64Array.from(values);
};

/** The cidchar and cidrange, or notdefchar and notdefrange, mappings of a CMap file, kept by MappingTable with each CID in 2, 4 or 8 bytes as the largest needs. */
export class CidMappings {
  // The mappings of a CMap file that has none of this kind, which all such files share.
  private static readonly empty: CidMappings = new CidMappings(0, MappingTable.build({ lengths: [], lows: [], highs: [] }).table, new Uint16Array());
  /** The mappings read, those a later one replaces or hides included. */
  readonly length: number;
  private readonly table: MappingTable;
  private readonly cids: Uint16Array | Uint32Array | Float64Array;

  private constructor(length: number, table: MappingTable, cids: Uint16Array | Uint32Array | Float64Array) {
    this.length = length;
    this.table = table;
    this.cids = cids;
  }

  /** Mappings in the order read: in a range, code `lows[i] + k` selects CID `cids[i] + k`. */
  static build(columns: {
    readonly lengths: ReadonlyArray<number>;
    readonly lows: ReadonlyArray<number>;
    readonly highs: ReadonlyArray<number>;
    readonly cids: ReadonlyArray<number>;
  }): CidMappings {
    if (columns.lengths.length === 0) {
      return CidMappings.empty;
    }
    const { table, order } = MappingTable.build(columns);
    return new CidMappings(columns.lengths.length, table, cidStore(Array.from(order, entry => columns.cids[entry] ?? 0)));
  }

  /** The CID the mapping holding the code gives: its first CID plus the code's offset in it for a character mapping (`offset`), its one CID for a notdef mapping; undefined when no mapping holds it. */
  find(code: CMapCode, offset: boolean): number | undefined {
    const position = this.table.find(code);
    if (position < 0) {
      return undefined;
    }
    const cid = this.cids[position] ?? 0;
    return offset ? cid + (code.value - this.table.low(position)) : cid;
  }
}

// In `starts`, an array destination's entry is the index of its strings in `strings`, and a string destination's entry is the offset of its units in `units`, flagged when the destination was cut to the units kept; `counts` holds a string destination's unit count.
const ARRAY_DESTINATION = 0x80_00_00_00;
const TRUNCATED = 0x40_00_00_00;
const OFFSET = 0x3f_ff_ff_ff;
// In `strings`, an array destination's strings are its string count followed by the offset in `units` where each string starts and the offset where the last ends, each start flagged when the array item was not a string.
const MISSING = 0x80_00_00_00;

/** A bfchar or bfrange destination being read: the code units of a string, or the strings of an array, each its code units or undefined for an item that is not a string. */
export type DestinationUnits =
  | { readonly kind: 'string'; readonly units: ReadonlyArray<number>; readonly truncated: boolean }
  | { readonly kind: 'array'; readonly strings: ReadonlyArray<ReadonlyArray<number> | undefined> };

/** Collects the bfchar and bfrange mappings of a CMap file in the order read, for UnicodeMappings. */
export class UnicodeColumns {
  readonly lengths: Array<number> = [];
  readonly lows: Array<number> = [];
  readonly highs: Array<number> = [];
  // For each mapping, the offset of its units in `units`, or of its strings in `strings`, flagged as `starts` in UnicodeMappings is; and its unit count, or its string count.
  readonly starts: Array<number> = [];
  readonly counts: Array<number> = [];
  readonly strings: Array<number> = [];
  readonly units: GrowingArray<Uint16Array> = new GrowingArray(length => new Uint16Array(length), 64);
  // Each array destination's strings, each other mapping one: the entries a usecmap chain counts.
  count: number = 0;

  push(code: { readonly length: number; readonly low: number; readonly high: number }, destination: DestinationUnits): void {
    this.lengths.push(code.length);
    this.lows.push(code.low);
    this.highs.push(code.high);
    if (destination.kind === 'string') {
      this.starts.push(this.units.length | (destination.truncated ? TRUNCATED : 0));
      this.counts.push(destination.units.length);
      this.units.push(destination.units);
      this.count++;
      return;
    }
    this.starts.push(this.strings.length | ARRAY_DESTINATION);
    this.counts.push(destination.strings.length);
    for (const units of destination.strings) {
      this.strings.push(this.units.length | (units === undefined ? MISSING : 0));
      this.units.push(units ?? []);
    }
    this.strings.push(this.units.length);
    this.count += destination.strings.length;
  }
}

/**
 * The bfchar and bfrange mappings of a ToUnicode CMap (ISO 32000-1:2008, 9.10.3), kept by MappingTable, with every destination's code units in one array of 2 bytes a unit, laid out by position.
 * The text of a code is decoded from those units when it is read.
 */
export class UnicodeMappings {
  /** The bfchar and bfrange entries read, those a later one replaces or hides included. */
  readonly length: number;
  /** The entries a usecmap chain counts: each array destination's strings, and each other mapping one. */
  readonly count: number;
  private readonly table: MappingTable;
  private readonly starts: Uint32Array;
  private readonly counts: Uint16Array;
  private readonly strings: Uint32Array;
  private readonly units: Uint16Array;
  // The mappings of a CMap file that has none, which all such files share.
  private static readonly empty: UnicodeMappings = new UnicodeMappings(
    new UnicodeColumns(),
    MappingTable.build({ lengths: [], lows: [], highs: [] }).table,
    new Uint32Array(),
  );
  // The text of each destination read that was truncated, which every code of the mapping maps to, so that they share one string; made when the first is read.
  private truncatedTexts: Map<number, string> | undefined;

  private constructor(columns: UnicodeColumns, table: MappingTable, order: Uint32Array) {
    this.length = columns.lengths.length;
    this.count = columns.count;
    this.table = table;
    const unitsOf = (entry: number): number => {
      const start = columns.starts[entry] ?? 0;
      const count = columns.counts[entry] ?? 0;
      if ((start & ARRAY_DESTINATION) === 0) {
        return count;
      }
      const first = start & OFFSET;
      return ((columns.strings[first + count] ?? 0) & OFFSET) - ((columns.strings[first] ?? 0) & OFFSET);
    };
    let unitTotal = 0;
    let stringTotal = 0;
    for (const entry of order) {
      unitTotal += unitsOf(entry);
      if (((columns.starts[entry] ?? 0) & ARRAY_DESTINATION) !== 0) {
        stringTotal += (columns.counts[entry] ?? 0) + 2;
      }
    }
    this.starts = new Uint32Array(order.length);
    this.counts = new Uint16Array(order.length);
    this.strings = new Uint32Array(stringTotal);
    this.units = new Uint16Array(unitTotal);
    let unitAt = 0;
    let stringAt = 0;
    const copy = (from: number, to: number): void => {
      for (let index = from; index < to; index++) {
        this.units[unitAt] = columns.units.at(index);
        unitAt++;
      }
    };
    for (const [position, entry] of order.entries()) {
      const start = columns.starts[entry] ?? 0;
      const count = columns.counts[entry] ?? 0;
      if ((start & ARRAY_DESTINATION) === 0) {
        this.starts[position] = unitAt | (start & TRUNCATED);
        this.counts[position] = count;
        copy(start & OFFSET, (start & OFFSET) + count);
        continue;
      }
      this.starts[position] = stringAt | ARRAY_DESTINATION;
      this.strings[stringAt] = count;
      stringAt++;
      const first = start & OFFSET;
      for (let index = first; index <= first + count; index++) {
        const boundary = columns.strings[index] ?? 0;
        this.strings[stringAt] = unitAt | (boundary & MISSING);
        stringAt++;
        if (index < first + count) {
          copy(boundary & OFFSET, (columns.strings[index + 1] ?? 0) & OFFSET);
        }
      }
    }
  }

  static build(columns: UnicodeColumns): UnicodeMappings {
    if (columns.lengths.length === 0) {
      return UnicodeMappings.empty;
    }
    const { table, order } = MappingTable.build(columns);
    return new UnicodeMappings(columns, table, order);
  }

  /**
   * The text the mapping holding the code maps it to, with its length; null when that mapping is an array with no string for the code, and undefined when no mapping holds it.
   * ISO 32000-1:2008, 9.10.3: "the last byte of the string shall be incremented for each consecutive code in the source code range"; the last UTF-16 code unit is incremented as an integer, which gives the same result wherever the clause defines one, and a unit past U+FFFF reads as U+FFFD.
   * Each unit of a destination gives one code unit of the text, so the length is the destination's.
   */
  text(code: CMapCode): UnicodeText | null | undefined {
    const position = this.table.find(code);
    if (position < 0) {
      return undefined;
    }
    const start = this.starts[position] ?? 0;
    const offset = code.value - this.table.low(position);
    if ((start & ARRAY_DESTINATION) !== 0) {
      const first = start & OFFSET;
      const index = first + 1 + offset;
      if (offset >= (this.strings[first] ?? 0) || ((this.strings[index] ?? 0) & MISSING) !== 0) {
        return null;
      }
      const from = (this.strings[index] ?? 0) & OFFSET;
      const to = (this.strings[index + 1] ?? 0) & OFFSET;
      return { units: to - from, text: () => utf16Text(this.units.subarray(from, to)).text };
    }
    const from = start & OFFSET;
    const units = this.units.subarray(from, from + (this.counts[position] ?? 0));
    return {
      units: units.length,
      // Each code's text is decoded flat in one pass rather than from a prefix the codes share, which a flattened text would copy, so that it holds no more than its own code units.
      text: () => {
        if ((start & TRUNCATED) !== 0) {
          this.truncatedTexts ??= new Map();
          let text = this.truncatedTexts.get(position);
          if (text === undefined) {
            text = utf16Text(units).text;
            this.truncatedTexts.set(position, text);
          }
          return text;
        }
        if (offset === 0) {
          return utf16Text(units).text;
        }
        const incremented = [...units];
        incremented[incremented.length - 1] = (incremented.at(-1) ?? 0) + offset;
        return utf16Text(incremented).text;
      },
    };
  }
}
