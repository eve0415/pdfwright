import type { CodeRange } from './parseCMap.ts';

/** A character code: its bytes read as a big-endian number, and how many bytes it has (1 to 4). */
export interface CMapCode {
  readonly value: number;
  readonly length: number;
}

// Codes of different lengths are different codes (9.7.6.2: "looked up in the character code mappings for codes of that length"), so the key carries the length above the 32-bit value.
const keyOf = (length: number, value: number): number => length * 0x1_00_00_00_00 + value;

/**
 * Mappings of one kind, looked up by code: single-code mappings by key, the rest by a tree over ranges sorted by their low bound.
 * A single-code mapping wins over a range. Of overlapping ranges, the one with the highest low bound that contains the code wins. Ties go to the last definition.
 */
export class MappingTable<T extends CodeRange> {
  private readonly singles = new Map<number, T>();
  private readonly ranges: Array<T>;
  private readonly starts: Float64Array;
  private readonly ends: Float64Array;
  private readonly leaves: number;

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
    this.starts = Float64Array.from(ranges, range => keyOf(range.length, range.low));
    this.leaves = 2 ** Math.ceil(Math.log2(Math.max(1, ranges.length)));
    this.ends = new Float64Array(this.leaves * 2);
    for (const [index, range] of ranges.entries()) {
      this.ends[this.leaves + index] = keyOf(range.length, range.high);
    }
    for (let node = this.leaves - 1; node > 0; node--) {
      this.ends[node] = Math.max(this.ends[node * 2] ?? 0, this.ends[node * 2 + 1] ?? 0);
    }
  }

  /** If supplied, work counts each range or subtree checked by the lookup. */
  find(code: CMapCode, work?: { steps: number }): T | undefined {
    const key = keyOf(code.length, code.value);
    return this.singles.get(key) ?? this.findRange(key, 1, 0, this.leaves, work);
  }

  private findRange(key: number, node: number, start: number, end: number, work: { steps: number } | undefined): T | undefined {
    if (work !== undefined) {
      work.steps++;
    }
    // Skip a subtree if all its ranges start too late or end too early.
    if (key < (this.starts[start] ?? Infinity) || key > (this.ends[node] ?? 0)) {
      return undefined;
    }
    if (end - start === 1) {
      return this.ranges[start];
    }
    // Search higher lower bounds first. Only a subtree straddling the key's starting-bound cutoff can pass both checks and still contain no match.
    const middle = (start + end) / 2;
    return this.findRange(key, node * 2 + 1, middle, end, work) ?? this.findRange(key, node * 2, start, middle, work);
  }
}
