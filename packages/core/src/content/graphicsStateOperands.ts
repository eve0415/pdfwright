import { ResourceLimitError } from '../error/resourceLimitError.ts';

const MAX_STATE_OPERANDS = 65_536;

// Arrays of at most this many values are neither registered nor counted, so device colours and short dashes cost no map work. The states that can hold them bound them instead: 65 streams (the page and 64 nested ones), each with its current state and 64 saved ones holding a dash, a fill and a stroke array, and 2 ignored colour selections, hold at most 65 × (65 × 3 + 2) × 4 = 51,220 such values.
const UNCOUNTED_LENGTH = 4;

/** Counts the values in distinct component and dash arrays of more than 4 values that content created and the interpreter holds. */
export class GraphicsStateOperands {
  private readonly references = new WeakMap<ReadonlyArray<number>, number>();
  private values = 0;

  /** Adds a reference when a graphics state is saved or inherited. */
  retain(array: ReadonlyArray<number>): void {
    if (array.length <= UNCOUNTED_LENGTH) {
      return;
    }
    const count = this.references.get(array);
    if (count !== undefined) {
      this.references.set(array, count + 1);
    }
  }

  /** Drops a reference, making room for other values when it was the last one. */
  release(array: ReadonlyArray<number> | undefined): void {
    if (array === undefined || array.length <= UNCOUNTED_LENGTH) {
      return;
    }
    const count = this.references.get(array);
    if (count === 1) {
      this.references.delete(array);
      this.values -= array.length;
    } else if (count !== undefined) {
      this.references.set(array, count - 1);
    }
  }

  /** Checks the count after replacing one reference, before allocating the new array. */
  replace(previous: ReadonlyArray<number> | undefined, length: number, create: () => ReadonlyArray<number>): ReadonlyArray<number> {
    if (length > UNCOUNTED_LENGTH) {
      const replaced = previous !== undefined && previous.length > UNCOUNTED_LENGTH && this.references.get(previous) === 1 ? previous.length : 0;
      if (this.values - replaced + length > MAX_STATE_OPERANDS) {
        throw new ResourceLimitError(
          'graphics-state-operands',
          `graphics states hold more than ${String(MAX_STATE_OPERANDS)} values in dash and colour arrays of more than 4 values`,
        );
      }
    }
    const array = create();
    this.release(previous);
    if (array.length > UNCOUNTED_LENGTH) {
      this.references.set(array, 1);
      this.values += array.length;
    }
    return array;
  }
}
