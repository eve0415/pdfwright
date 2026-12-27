import type { PdfDirectObject, ReadonlyPdfDictionary, ReadonlyPdfDirectObject } from './pdfObject.ts';

import { InvalidArgumentError } from '../error/invalidArgumentError.ts';
import { ResourceLimitError } from '../error/resourceLimitError.ts';

import { nullEntriesOf } from './pdfDictionaryEntries.ts';

type Container = Extract<ReadonlyPdfDirectObject, { kind: 'array' | 'dictionary' }>;

/** When a walk of one value starts checking identities, and how far it may repeat itself. */
export interface WalkLimits {
  /** Containers deeper than this are walked on a stack of the walk's own rather than the call stack, with identities checked from there on. */
  readonly recursionDepth: number;
  /** Identities are checked once the walk has met more values than this. */
  readonly trackAfterValues: number;
  /** Most values met again, through arrays and dictionaries that occur more than once, once identities are checked. */
  readonly maxRepeatedValues: number;
}

/**
 * House limits, not PDF rules. A parsed object nests at most maxNesting levels, 256 by default, so recursion to 256 levels serves every such object at the call stack's speed.
 * Checking identities costs a map entry per container, so it starts only past 4,194,304 values; a parsed object holds at most maxObjectValues, 100,000 by default, and a caller's value passes 4 million only by an extraordinary size or by expanding shared containers.
 * From there, 16,777,216 values met again, about a second or two of writing, stop an expansion such as a few dozen arrays that each hold the next one twice, while sharing at any realistic scale, such as 100,000 names that reuse one destination array, never reaches the check.
 */
export const DEFAULT_WALK_LIMITS: WalkLimits = { recursionDepth: 256, trackAfterValues: 4_194_304, maxRepeatedValues: 16_777_216 };

/**
 * House limits for copies, which keep every value they make until the copy ends or is refused, about 60 bytes a value where a write keeps a few bytes of output.
 * Identities are checked past 1,000,000 values and 65,536 values met again are refused, so an expansion is stopped within about 64 MB of copies; a value of up to a million items and keys, such as 100,000 names that reuse one destination array at about 400,000, copies without the check at the speed of a plain recursive copy.
 */
export const DEFAULT_COPY_LIMITS: WalkLimits = { recursionDepth: 256, trackAfterValues: 1_000_000, maxRepeatedValues: 65_536 };

const heldBy = (container: Container): ReadonlyArray<ReadonlyPdfDirectObject | undefined> | ReadonlyPdfDictionary =>
  container.kind === 'array' ? container.items : container.entries;

/**
 * The bookkeeping of one walk over a value being copied or written: a container met again while the walk is inside it is a cycle, and values met again through shared containers are counted so that a few of them cannot expand into unbounded work.
 * Walkers add each container's item or key count to `values` and call `enter` and `leave` only once `tracking` is true, so a walk that never reaches the threshold pays for one addition per container.
 * Identities are keyed by a container's items or entries, which two wrappers can share.
 */
export class ValueWalk {
  readonly limits: WalkLimits;
  /** Items and keys of the containers met so far. */
  values: number;
  /** Whether identities are checked: once `values` passes `limits.trackAfterValues`, or once the walk leaves the call stack. */
  tracking: boolean;
  /** Called by a copy with each container before its items or entries are read, for a copy that charges for them. */
  readonly beforeReading: ((container: Container) => void) | undefined;
  private readonly subject: string;
  private repeated: number;
  // True while the walk is inside the container; created when the first container is entered.
  private seen: Map<ReadonlyArray<ReadonlyPdfDirectObject | undefined> | ReadonlyPdfDictionary, boolean> | undefined;

  // Fields are assigned here rather than by initializers, which run as a separate function on every construction.
  constructor(subject: string, limits: WalkLimits, beforeReading?: (container: Container) => void) {
    this.limits = limits;
    this.values = 0;
    this.tracking = false;
    this.beforeReading = beforeReading;
    this.subject = subject;
    this.repeated = 0;
    this.seen = undefined;
  }

  /** Adds a container's size to `values` and reports whether the walk checks identities from this container on. */
  count(size: number): boolean {
    this.values += size;
    return this.tracking || this.values > this.limits.trackAfterValues;
  }

  /** Starts checking identities now, for a walk that has left the call stack. */
  track(): void {
    this.tracking = true;
  }

  /** Checks a container's identity; `size` is the number of items or pairs the walk meets in it, which for a dictionary the library did not build is the count its `entries()` yields, since its own `size` need not match. */
  enter(container: Container, size: number = container.kind === 'array' ? container.items.length : container.entries.size): void {
    const held = heldBy(container);
    this.seen ??= new Map();
    const inside = this.seen.get(held);
    if (inside === true) {
      throw new InvalidArgumentError(`${this.subject} has an ${container.kind === 'array' ? 'array' : 'dictionary'} that contains itself`, 'cyclic-object');
    }
    if (inside === false) {
      // A dictionary's null entries are walked past without being written or copied, which is work all the same.
      this.repeated += container.kind === 'array' ? size : size + nullEntriesOf(container.entries);
      if (this.repeated > this.limits.maxRepeatedValues) {
        throw new ResourceLimitError(
          'repeated-values',
          `${this.subject} repeats more than ${String(this.limits.maxRepeatedValues)} values of the arrays and dictionaries it shares`,
        );
      }
    }
    this.seen.set(held, true);
  }

  leave(container: Container): void {
    this.seen?.set(heldBy(container), false);
  }

  /** Refuses an array item that is not a value, a hole in a sparse array or an explicit undefined; ISO 32000-1:2008, 7.3.6 makes an array a sequence of objects. */
  sparse(index: number): never {
    throw new InvalidArgumentError(`${this.subject} has an array with no object at index ${String(index)}`, 'sparse-array');
  }
}

/** Finds the end and length of a run of one-item arrays, using Brent's cycle check on their storage. */
export const singleItemArrayRun = (root: Extract<PdfDirectObject, { kind: 'array' }>, cycleMessage: string): readonly [PdfDirectObject, number] => {
  let value: PdfDirectObject = root;
  let mark = root.items;
  let count = 0;
  let nextMark = 1;
  while (value.kind === 'array' && value.items.length === 1) {
    const child: PdfDirectObject | undefined = value.items[0];
    if (child === undefined) {
      break;
    }
    if (count > 0 && value.items === mark) {
      throw new InvalidArgumentError(cycleMessage, 'cyclic-object');
    }
    if (count === nextMark) {
      mark = value.items;
      nextMark *= 2;
    }
    value = child;
    count++;
  }
  return [value, count];
};
