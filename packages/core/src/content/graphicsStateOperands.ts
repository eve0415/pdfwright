import { ResourceLimitError } from '../error/resourceLimitError.ts';

const MAX_STATE_OPERANDS = 65_536;

/** Counts distinct component and dash arrays created by content while the interpreter holds them. */
export class GraphicsStateOperands {
  private readonly references = new WeakMap<ReadonlyArray<number>, number>();
  private values = 0;

  /** Adds a reference when a graphics state is saved or inherited. */
  retain(array: ReadonlyArray<number>): void {
    const count = this.references.get(array);
    if (count !== undefined) {
      this.references.set(array, count + 1);
    }
  }

  /** Drops a reference, making room for other values when it was the last one. */
  release(array: ReadonlyArray<number> | undefined): void {
    if (array === undefined) {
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
    const replaced = previous !== undefined && this.references.get(previous) === 1 ? previous.length : 0;
    if (this.values - replaced + length > MAX_STATE_OPERANDS) {
      throw new ResourceLimitError('graphics-state-operands', `graphics states hold more than ${String(MAX_STATE_OPERANDS)} dash and colour values`);
    }
    const array = create();
    this.release(previous);
    if (length > 0) {
      this.references.set(array, 1);
      this.values += length;
    }
    return array;
  }
}
