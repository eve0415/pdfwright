/** A character code: its bytes read as a big-endian number, and how many bytes it has (1 to 4). */
export interface CMapCode {
  readonly value: number;
  readonly length: number;
}

/** Mappings of one kind in the order read, as columns: entry `i` covers the codes of `lengths[i]` bytes from `lows[i]` to `highs[i]`, a single-code mapping having equal bounds. */
export interface CodeColumns {
  readonly lengths: ArrayLike<number>;
  readonly lows: ArrayLike<number>;
  readonly highs: ArrayLike<number>;
}

// Codes of one length, each stored in as few bytes as the largest of them needs: 1, 2 or 4, or 8 for a value past 32 bits, which only a CIDFont's W and W2 ranges can give.
type Keys = Uint8Array | Uint16Array | Uint32Array | Float64Array;

// Tables share one empty array rather than each holding its own.
const NO_KEYS = new Uint8Array();

const keysOf = (values: ReadonlyArray<number>): Keys => {
  const highest = values.reduce((max, value) => Math.max(max, value), 0);
  if (values.length === 0) {
    return NO_KEYS;
  }
  if (highest <= 0xff) {
    return Uint8Array.from(values);
  }
  if (highest <= 0xff_ff) {
    return Uint16Array.from(values);
  }
  return highest <= 0xff_ff_ff_ff ? Uint32Array.from(values) : Float64Array.from(values);
};

// The ranges of a block share one entry in the tree that finds overlapping ranges, which a lookup then scans one by one.
const BLOCK = 8;

// The mappings of one code length, at positions `base` onwards: the single-code mappings first, then the ranges.
interface LengthTable {
  readonly base: number;
  // Sorted, each code once.
  readonly singles: Keys;
  // Sorted by low bound, ranges with equal low bounds in the order read.
  readonly lows: Keys;
  readonly highs: Keys;
  // When ranges overlap, the highest upper bound of each block of BLOCK ranges, as a binary tree with `leaves` leaves whose node n has children 2n and 2n + 1.
  readonly tree: Keys | undefined;
  readonly leaves: number;
}

const byLow =
  (columns: CodeColumns) =>
  (left: number, right: number): number =>
    (columns.lows[left] ?? 0) - (columns.lows[right] ?? 0) || left - right;

const lengthTable = (columns: CodeColumns, entries: ReadonlyArray<number>, order: Array<number>): LengthTable => {
  const base = order.length;
  const singles: Array<number> = [];
  const ranges: Array<number> = [];
  for (const entry of entries) {
    (columns.lows[entry] === columns.highs[entry] ? singles : ranges).push(entry);
  }
  // A later single-code mapping of a code replaces an earlier one.
  const keptSingles = singles.toSorted(byLow(columns)).filter((entry, index, sorted) => columns.lows[sorted[index + 1] ?? -1] !== columns.lows[entry]);
  // A later range with the same bounds as an earlier one wins every code the earlier one holds, so the earlier one is never found.
  const seen = new Set<string>();
  const distinct = ranges.toReversed().filter(entry => {
    const bounds = `${String(columns.lows[entry])}:${String(columns.highs[entry])}`;
    const repeated = seen.has(bounds);
    seen.add(bounds);
    return !repeated;
  });
  const keptRanges = distinct.toSorted(byLow(columns));
  for (const entry of keptSingles) {
    order.push(entry);
  }
  for (const entry of keptRanges) {
    order.push(entry);
  }
  const lows = keysOf(keptRanges.map(entry => columns.lows[entry] ?? 0));
  const highs = keysOf(keptRanges.map(entry => columns.highs[entry] ?? 0));
  const overlapping = lows.some((low, index) => index > 0 && low <= (highs[index - 1] ?? 0));
  if (!overlapping) {
    return { base, singles: keysOf(keptSingles.map(entry => columns.lows[entry] ?? 0)), lows, highs, tree: undefined, leaves: 0 };
  }
  const blocks = Math.ceil(lows.length / BLOCK);
  let leaves = 1;
  while (leaves < blocks) {
    leaves *= 2;
  }
  const maxima = Array.from({ length: leaves * 2 }, () => 0);
  for (let index = 0; index < highs.length; index++) {
    const leaf = leaves + Math.floor(index / BLOCK);
    maxima[leaf] = Math.max(maxima[leaf] ?? 0, highs[index] ?? 0);
  }
  for (let node = leaves - 1; node > 0; node--) {
    maxima[node] = Math.max(maxima[node * 2] ?? 0, maxima[node * 2 + 1] ?? 0);
  }
  return { base, singles: keysOf(keptSingles.map(entry => columns.lows[entry] ?? 0)), lows, highs, tree: keysOf(maxima), leaves };
};

// The index of `key` in sorted `keys`, or -1.
const indexOf = (keys: Keys, key: number, work: { steps: number } | undefined): number => {
  let low = 0;
  let high = keys.length;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (work !== undefined) {
      work.steps++;
    }
    const found = keys[middle] ?? 0;
    if (found === key) {
      return middle;
    }
    if (found < key) {
      low = middle + 1;
    } else {
      high = middle;
    }
  }
  return -1;
};

/** A MappingTable and, for each of its positions, the entry of the columns it was built from that is stored there. */
export interface BuiltMappingTable {
  readonly table: MappingTable;
  readonly order: Uint32Array;
}

/**
 * Mappings of one kind, looked up by code: single-code mappings by binary search over the codes, disjoint ranges by binary search, and overlapping ranges by a tree over blocks of ranges.
 * A single-code mapping wins over a range. Of overlapping ranges, the one with the highest low bound that contains the code wins. Ties go to the last definition.
 * The table keeps each code in as few bytes as it needs and no mapping that can never be found: a single-code mapping a later one of the same code replaces, and a range a later one with the same bounds hides. A lookup gives the position of the mapping it finds; the caller keeps what each mapping maps to by position, in the order `build` gives.
 */
export class MappingTable {
  // A table of no mappings, which every CMap file without mappings of a kind shares.
  private static readonly empty: BuiltMappingTable = { table: new MappingTable([], 0), order: new Uint32Array() };
  private readonly tables: ReadonlyArray<LengthTable | undefined>;
  /** The number of positions. */
  readonly size: number;

  private constructor(tables: ReadonlyArray<LengthTable | undefined>, size: number) {
    this.tables = tables;
    this.size = size;
  }

  /** The table of the mappings `columns` holds, and the entry stored at each of its positions. */
  static build(columns: CodeColumns): BuiltMappingTable {
    if (columns.lengths.length === 0) {
      return MappingTable.empty;
    }
    const byLength: Array<Array<number>> = [[], [], [], []];
    for (let entry = 0; entry < columns.lengths.length; entry++) {
      byLength[(columns.lengths[entry] ?? 1) - 1]?.push(entry);
    }
    const order: Array<number> = [];
    const tables = byLength.map(entries => (entries.length === 0 ? undefined : lengthTable(columns, entries, order)));
    return { table: new MappingTable(tables, order.length), order: Uint32Array.from(order) };
  }

  /** The low bound of the mapping at `position`. */
  low(position: number): number {
    for (let length = this.tables.length - 1; length >= 0; length--) {
      const table = this.tables[length];
      if (table !== undefined && position >= table.base) {
        const index = position - table.base;
        return index < table.singles.length ? (table.singles[index] ?? 0) : (table.lows[index - table.singles.length] ?? 0);
      }
    }
    return 0;
  }

  /** The position of the mapping that holds `code`, or -1. If supplied, work counts each single-code mapping, range or subtree checked by the lookup. */
  find(code: CMapCode, work?: { steps: number }): number {
    const table = this.tables[code.length - 1];
    if (table === undefined) {
      return -1;
    }
    const single = indexOf(table.singles, code.value, work);
    if (single >= 0) {
      return table.base + single;
    }
    const range = table.tree === undefined ? this.findDisjoint(table, code.value, work) : this.findOverlapping(table, table.tree, code.value, work);
    return range < 0 ? -1 : table.base + table.singles.length + range;
  }

  private findDisjoint(table: LengthTable, key: number, work: { steps: number } | undefined): number {
    let low = 0;
    let high = table.lows.length;
    while (low < high) {
      const middle = Math.floor((low + high) / 2);
      if (work !== undefined) {
        work.steps++;
      }
      if (key < (table.lows[middle] ?? 0)) {
        high = middle;
      } else if (key > (table.highs[middle] ?? 0)) {
        low = middle + 1;
      } else {
        return middle;
      }
    }
    return -1;
  }

  // Every range up to the last whose low bound is at most the key starts at or before it, so the one found is the last of those that ends at or after it.
  private findOverlapping(table: LengthTable, tree: Keys, key: number, work: { steps: number } | undefined): number {
    let low = 0;
    let high = table.lows.length;
    while (low < high) {
      const middle = Math.floor((low + high) / 2);
      if (work !== undefined) {
        work.steps++;
      }
      if (key < (table.lows[middle] ?? 0)) {
        high = middle;
      } else {
        low = middle + 1;
      }
    }
    const last = low - 1;
    if (last < 0) {
      return -1;
    }
    const block = Math.floor(last / BLOCK);
    const inBlock = this.scan(table, block * BLOCK, last, key, work);
    if (inBlock >= 0) {
      return inBlock;
    }
    const earlier = this.lastBlock(tree, table.leaves, block, key, work);
    return earlier < 0 ? -1 : this.scan(table, earlier * BLOCK, earlier * BLOCK + BLOCK - 1, key, work);
  }

  // The last index from `last` down to `first` whose range ends at or after the key, or -1.
  private scan(table: LengthTable, first: number, last: number, key: number, work: { steps: number } | undefined): number {
    for (let index = last; index >= first; index--) {
      if (work !== undefined) {
        work.steps++;
      }
      if ((table.highs[index] ?? 0) >= key) {
        return index;
      }
    }
    return -1;
  }

  // The left siblings on the way from `limit` to the root cover all earlier blocks, nearest first.
  private lastBlock(tree: Keys, leaves: number, limit: number, key: number, work: { steps: number } | undefined): number {
    for (let node = leaves + limit; node > 1; node = Math.floor(node / 2)) {
      if (node % 2 === 0) {
        continue;
      }
      if (work !== undefined) {
        work.steps++;
      }
      if ((tree[node - 1] ?? 0) >= key) {
        // This subtree holds a match, so the left child holds one whenever the right child does not.
        let match = node - 1;
        while (match < leaves) {
          const right = match * 2 + 1;
          if (work !== undefined) {
            work.steps++;
          }
          match = (tree[right] ?? 0) >= key ? right : right - 1;
        }
        return match - leaves;
      }
    }
    return -1;
  }
}
