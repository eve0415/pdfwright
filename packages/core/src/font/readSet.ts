// The most ranges a set keeps.
const MAX_RANGES = 16;

/**
 * The numbers of the indirect objects whose reads decided a font, kept as a superset: at most 16 ranges of object numbers, sorted, apart and not adjacent, each from 0 to Number.MAX_SAFE_INTEGER.
 * A number inside or next to a range extends it, and a number that would make a 17th range joins the two neighbouring ranges with the smallest gap between them, the lowest such pair first, so that the set may hold numbers no read named; a font that holds one is read again after an edit of it, which costs a load and never serves a stale font. `everything` makes the set hold every number. The bound is Number.MAX_SAFE_INTEGER, not MAX_OBJECT_NUMBER: the parser reads a reference's object number up to Number.MAX_SAFE_INTEGER, and `EditedObjects.add` numbers a new object from one above the highest number the cross-reference data lists, so the first object added to a file that lists MAX_OBJECT_NUMBER takes MAX_OBJECT_NUMBER + 1, a number a dangling reference read before the edit can name. A number past Number.MAX_SAFE_INTEGER, which no parsed reference names and which add would reach only after about 2^53 objects, and a number below 0, which names no object, are left out.
 * Measured on Node 26, a set held 64 bytes empty, 96 with one range or with every number, 144 with 4 ranges and 336 with 16, however many numbers it was given.
 */
export class ReadSet {
  // The low and high ends of each range, in order, in an array as long as they are, which a change of the number of ranges replaces.
  private bounds: ReadonlyArray<number> = [];

  /** The immutable low and high ends of the current ranges, in order. */
  get membership(): ReadonlyArray<number> {
    return this.bounds;
  }

  /** Whether the set holds `number`. */
  has(number: number): boolean {
    const { bounds } = this;
    for (let index = 0; index < bounds.length; index += 2) {
      if (number < (bounds[index] ?? 0)) {
        return false;
      }
      if (number <= (bounds[index + 1] ?? 0)) {
        return true;
      }
    }
    return false;
  }

  /** Adds `number`, extending a range it is inside or next to, else adding a range for it and joining the two closest ranges past 16. */
  add(number: number): void {
    if (number < 0 || number > Number.MAX_SAFE_INTEGER) {
      return;
    }
    const { bounds } = this;
    // The first range that ends at or after the number before `number`.
    let index = 0;
    while (index < bounds.length && (bounds[index + 1] ?? 0) < number - 1) {
      index += 2;
    }
    const low = bounds[index];
    if (low !== undefined && low <= number + 1) {
      if (number < low) {
        this.bounds = bounds.with(index, number);
      } else if (number > (bounds[index + 1] ?? 0)) {
        // A number that fills the gap of one between two ranges joins them.
        this.bounds = bounds[index + 2] === number + 1 ? bounds.toSpliced(index + 1, 2) : bounds.with(index + 1, number);
      }
      return;
    }
    const added = bounds.toSpliced(index, 0, number, number);
    if (added.length <= 2 * MAX_RANGES) {
      this.bounds = added;
      return;
    }
    let closest = 1;
    for (let end = 3; end < added.length - 1; end += 2) {
      if ((added[end + 1] ?? 0) - (added[end] ?? 0) < (added[closest + 1] ?? 0) - (added[closest] ?? 0)) {
        closest = end;
      }
    }
    this.bounds = added.toSpliced(closest, 2);
  }

  /** Makes the set hold every number from 0 to Number.MAX_SAFE_INTEGER. */
  everything(): void {
    this.bounds = [0, Number.MAX_SAFE_INTEGER];
  }
}
