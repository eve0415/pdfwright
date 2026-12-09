// Past this many numbers a set is kept in an Int32Array, below it in an array, whichever holds less.
const SMALL_SET_NUMBERS = 16;
const SMALL_SET_BYTES = 104;
const SMALL_NUMBER_BYTES = 8;
const LARGE_SET_BYTES = 320;
const LARGE_NUMBER_BYTES = 4;

/**
 * What a font model counts for a ReadSet of `size` numbers: nothing up to 16 numbers, whose bytes the fixed amount every model counts covers (see `FontCache`), and `readSetBytes` past them.
 * Measured on Node 26 with the document's cache of parsed objects off, a simple font with Type, Subtype and BaseFont, whose set holds its own number, held about 210 bytes more with the set and what records into it, about 4 percent of the 4,891 bytes it counts.
 */
export const modelReadSetBytes = (size: number): number => (size <= SMALL_SET_NUMBERS ? 0 : readSetBytes(size));

/** The bytes a ReadSet of `size` numbers holds, as counted (see `ReadSet`). */
export const readSetBytes = (size: number): number =>
  size <= SMALL_SET_NUMBERS ? SMALL_SET_BYTES + SMALL_NUMBER_BYTES * size : LARGE_SET_BYTES + LARGE_NUMBER_BYTES * size;

/**
 * The numbers of the indirect objects whose reads decided a font, each from 0 to 2,147,483,647 (MAX_OBJECT_NUMBER), sorted and each once: in an array up to 16 numbers and in an Int32Array past them.
 * It counts 104 bytes and 8 a number up to 16 numbers, and 320 bytes and 4 a number past them (`readSetBytes`). Measured on Node 26, a set of 1, 3, 8 and 16 numbers held 108, 122, 162 and 223 bytes, and one of 17, 64, 1,000 and 40,003 numbers 316, 508, 4,245 and 160,601 bytes: at most 0.98 bytes held for each byte counted, and 1.002 for the largest.
 */
export class ReadSet {
  private numbers: ReadonlyArray<number> | Int32Array = [];

  get size(): number {
    return this.numbers.length;
  }

  get bytes(): number {
    return readSetBytes(this.numbers.length);
  }

  /** What a font model counts for the set (`modelReadSetBytes`). */
  get modelBytes(): number {
    return modelReadSetBytes(this.numbers.length);
  }

  /** Whether the set holds `number`, found by bisection. */
  has(number: number): boolean {
    const { numbers } = this;
    let low = 0;
    let high = numbers.length;
    while (low < high) {
      const middle = Math.floor((low + high) / 2);
      const found = numbers[middle] ?? 0;
      if (found === number) {
        return true;
      }
      if (found < number) {
        low = middle + 1;
      } else {
        high = middle;
      }
    }
    return false;
  }

  /** Adds the numbers the set does not hold yet, in any order. */
  addAll(added: Iterable<number>): void {
    const fresh = [...added].filter(number => !this.has(number));
    if (fresh.length === 0) {
      return;
    }
    const merged = Int32Array.from([...this.numbers, ...fresh]).sort();
    let length = 0;
    for (const number of merged) {
      if (length === 0 || merged[length - 1] !== number) {
        merged[length] = number;
        length++;
      }
    }
    const numbers = merged.subarray(0, length);
    this.numbers = length > SMALL_SET_NUMBERS ? numbers.slice() : [...numbers];
  }
}
