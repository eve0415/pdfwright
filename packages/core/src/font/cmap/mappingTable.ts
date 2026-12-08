import type { CodeRange } from './parseCMap.ts';

/** A character code: its bytes read as a big-endian number, and how many bytes it has (1 to 4). */
export interface CMapCode {
  readonly value: number;
  readonly length: number;
}

// Codes of different lengths are different codes (9.7.6.2: "looked up in the character code mappings for codes of that length"), so the key carries the length above the 32-bit value.
const keyOf = (length: number, value: number): number => length * 0x1_00_00_00_00 + value;

interface RangeTree {
  readonly starts: Float64Array;
  readonly ends: Float64Array;
  readonly leaves: number;
}

const hasOverlap = (ranges: ReadonlyArray<CodeRange>): boolean => {
  let previousEnd = -Infinity;
  for (const range of ranges) {
    if (keyOf(range.length, range.low) <= previousEnd) {
      return true;
    }
    previousEnd = keyOf(range.length, range.high);
  }
  return false;
};

const buildTree = (ranges: ReadonlyArray<CodeRange>): RangeTree => {
  const starts = Float64Array.from(ranges, range => keyOf(range.length, range.low));
  const leaves = 2 ** Math.ceil(Math.log2(ranges.length));
  const ends = new Float64Array(leaves * 2);
  for (const [index, range] of ranges.entries()) {
    ends[leaves + index] = keyOf(range.length, range.high);
  }
  for (let node = leaves - 1; node > 0; node--) {
    ends[node] = Math.max(ends[node * 2] ?? 0, ends[node * 2 + 1] ?? 0);
  }
  return { starts, ends, leaves };
};

/**
 * Mappings of one kind, looked up by code: single-code mappings by key, disjoint ranges by binary search, and overlapping ranges by a tree.
 * A single-code mapping wins over a range. Of overlapping ranges, the one with the highest low bound that contains the code wins. Ties go to the last definition.
 */
export class MappingTable<T extends CodeRange> {
  private readonly singles = new Map<number, T>();
  private readonly ranges: Array<T>;
  private readonly tree: RangeTree | undefined;

  constructor(mappings: ReadonlyArray<T>) {
    const ranges: Array<T> = [];
    for (const mapping of mappings) {
      if (mapping.low === mapping.high) {
        this.singles.set(keyOf(mapping.length, mapping.low), mapping);
      } else {
        ranges.push(mapping);
      }
    }
    ranges.sort((left, right) => keyOf(left.length, left.low) - keyOf(right.length, right.low));
    this.ranges = ranges;
    this.tree = hasOverlap(ranges) ? buildTree(ranges) : undefined;
  }

  /** The number of mappings the table keeps. */
  get size(): number {
    return this.singles.size + this.ranges.length;
  }

  /** If supplied, work counts each range or subtree checked by the lookup. */
  find(code: CMapCode, work?: { steps: number }): T | undefined {
    const key = keyOf(code.length, code.value);
    const single = this.singles.get(key);
    if (single !== undefined) {
      return single;
    }
    const tree = this.tree;
    return tree === undefined ? this.findDisjoint(key, work) : this.findRange(tree, key, 1, 0, tree.leaves, work);
  }

  private findDisjoint(key: number, work: { steps: number } | undefined): T | undefined {
    let low = 0;
    let high = this.ranges.length;
    while (low < high) {
      const middle = Math.floor((low + high) / 2);
      const range = this.ranges[middle];
      if (range === undefined) {
        return undefined;
      }
      if (work !== undefined) {
        work.steps++;
      }
      if (key < keyOf(range.length, range.low)) {
        high = middle;
      } else if (key > keyOf(range.length, range.high)) {
        low = middle + 1;
      } else {
        return range;
      }
    }
    return undefined;
  }

  private findRange(tree: RangeTree, key: number, node: number, start: number, end: number, work: { steps: number } | undefined): T | undefined {
    if (work !== undefined) {
      work.steps++;
    }
    // Skip a subtree if all its ranges start too late or end too early.
    if (key < (tree.starts[start] ?? Infinity) || key > (tree.ends[node] ?? 0)) {
      return undefined;
    }
    if (end - start === 1) {
      return this.ranges[start];
    }
    // Search higher lower bounds first. Only a subtree straddling the key's starting-bound cutoff can pass both checks and still contain no match.
    const middle = (start + end) / 2;
    return this.findRange(tree, key, node * 2 + 1, middle, end, work) ?? this.findRange(tree, key, node * 2, start, middle, work);
  }
}
