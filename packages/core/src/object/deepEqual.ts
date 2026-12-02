import type { WorkBudget } from '../error/workBudget.ts';
import type { Length } from '../length/length.ts';
import type { PdfDictionaryEntries } from './pdfDictionaryEntries.ts';
import type { PdfDirectObject, PdfObject } from './pdfObject.ts';
import type { StreamBytes } from './streamBytes.ts';

import { InvalidArgumentError } from '../error/invalidArgumentError.ts';

import { nullEntriesOf } from './pdfDictionaryEntries.ts';
import { sameStreamBytes } from './streamBytes.ts';
import { DEFAULT_WALK_LIMITS } from './valueWalk.ts';

/**
 * `strict`: kinds must match (integer 1 differs from real 1) and strings must share their literal or hexadecimal form.
 * `lenient`: numbers compare by value, as ISO 32000-1:2008, 7.3.3, NOTE 2 allows ("Wherever a real number is expected, an integer may be used instead"), and strings by bytes alone.
 */
export type EqualityMode = 'strict' | 'lenient';

const sameBytes = (left: Uint8Array, right: Uint8Array): boolean => left.length === right.length && left.every((byte, index) => byte === right[index]);

// An exact length is compared through the double nearest to it, which is the value a parsed real holds.
const numeric = (value: number | Length): number => (typeof value === 'number' ? value : Number(value.numerator) / Number(value.denominator));

const numberOf = (value: PdfObject): number | undefined => {
  if (value.kind === 'integer') {
    return value.value;
  }
  return value.kind === 'real' ? numeric(value.value) : undefined;
};

type PdfString = Extract<PdfObject, { kind: 'string' }>;
type PdfReference = Extract<PdfObject, { kind: 'reference' }>;

const sameString = (left: PdfString, right: PdfString, mode: EqualityMode): boolean =>
  sameBytes(left.bytes, right.bytes) && (mode === 'lenient' || left.encoding === right.encoding);

const sameReference = (left: PdfReference, right: PdfReference): boolean => left.objectNumber === right.objectNumber && left.generation === right.generation;

const scalarEqual = (left: PdfObject, right: PdfObject, mode: EqualityMode): boolean => {
  if (left.kind === 'string') {
    return right.kind === 'string' && sameString(left, right, mode);
  }
  if (left.kind === 'reference') {
    return right.kind === 'reference' && sameReference(left, right);
  }
  if (left.kind === 'name' || left.kind === 'invalid') {
    return (right.kind === 'name' || right.kind === 'invalid') && right.kind === left.kind && sameBytes(left.bytes, right.bytes);
  }
  if (left.kind === 'real') {
    return right.kind === 'real' && numeric(left.value) === numeric(right.value);
  }
  if (left.kind === 'boolean') {
    return right.kind === 'boolean' && left.value === right.value;
  }
  if (left.kind === 'integer') {
    return right.kind === 'integer' && left.value === right.value;
  }
  return left.kind === 'null' && right.kind === 'null';
};

// The bytes a value holds for comparison: a string's, a name's, an invalid token's or a stream's data.
const heldBytes = (value: PdfObject): StreamBytes | undefined => {
  if (value.kind === 'string' || value.kind === 'name' || value.kind === 'invalid') {
    return value.bytes;
  }
  return value.kind === 'stream' ? value.data : undefined;
};

// The bytes comparing two values walks: those of the left value when both hold bytes of the same length.
const walkedBytes = (left: PdfObject, right: PdfObject): number => {
  const bytes = heldBytes(left);
  return bytes !== undefined && bytes.byteLength === heldBytes(right)?.byteLength ? bytes.byteLength : 0;
};

type ArrayItems = Extract<PdfObject, { kind: 'array' }>['items'];
type ContainerStorage = ArrayItems | PdfDictionaryEntries;

type ComparisonFrame =
  | { kind: 'array'; left: ArrayItems; right: ArrayItems; children: ReturnType<ArrayItems['entries']> }
  | { kind: 'dictionary'; left: PdfDictionaryEntries; right: PdfDictionaryEntries; children: ReturnType<PdfDictionaryEntries['entries']> };

const isArrayStorage = (storage: ContainerStorage): storage is ArrayItems => Array.isArray(storage);

class Equality {
  private readonly mode: EqualityMode;
  private readonly meter: WorkBudget | undefined;

  constructor(mode: EqualityMode, meter: WorkBudget | undefined) {
    this.mode = mode;
    this.meter = meter;
  }

  equal(left: PdfObject, right: PdfObject, depth = 0): boolean {
    this.meter?.charge(1 + walkedBytes(left, right));
    if (this.mode === 'lenient' && numberOf(left) !== undefined) {
      return numberOf(left) === numberOf(right);
    }
    if (left.kind === 'array') {
      return (
        right.kind === 'array' &&
        left.items.length === right.items.length &&
        (depth >= DEFAULT_WALK_LIMITS.recursionDepth
          ? this.deep(left.items, right.items)
          : left.items.every((item, index) => this.equal(item, right.items[index] ?? { kind: 'null' }, depth + 1)))
      );
    }
    if (left.kind === 'dictionary') {
      return right.kind === 'dictionary' && this.entries(left.entries, right.entries, depth);
    }
    if (left.kind === 'stream') {
      return right.kind === 'stream' && this.entries(left.dictionary, right.dictionary, depth) && sameStreamBytes(left.data, right.data);
    }
    return scalarEqual(left, right, this.mode);
  }

  private entries(left: PdfDictionaryEntries, right: PdfDictionaryEntries, depth: number): boolean {
    if (left.size !== right.size) {
      return false;
    }
    if (depth >= DEFAULT_WALK_LIMITS.recursionDepth) {
      return this.deep(left, right);
    }
    // The walk below passes the left side's null entries without comparing them; it is charged for them up front.
    this.meter?.charge(nullEntriesOf(left));
    for (const [key, value] of left.entries()) {
      this.meter?.charge(key.length);
      const other = right.get(key);
      if (other === undefined || !this.equal(value, other, depth + 1)) {
        return false;
      }
    }
    return true;
  }

  private deep(left: ContainerStorage, right: ContainerStorage): boolean {
    const frames: Array<ComparisonFrame> = [];
    // A repeat on only one side can still reach a difference on the other.
    const active = new Map<ContainerStorage, ContainerStorage>();
    let otherPartners: Map<ContainerStorage, Set<ContainerStorage>> | undefined;
    const leave = (frame: ComparisonFrame): void => {
      const others = otherPartners?.get(frame.left);
      if (others === undefined) {
        active.delete(frame.left);
      } else {
        // Later partners finish before the first partner does.
        others.delete(frame.right);
        if (others.size === 0) {
          otherPartners?.delete(frame.left);
        }
      }
      frames.pop();
    };
    let entering = true;
    while (entering || frames.length > 0) {
      if (entering) {
        if (this.meter === undefined && isArrayStorage(left) && isArrayStorage(right) && left.length === 1 && right.length === 1) {
          // Brent's cycle check holds one checkpoint per run of single-item arrays.
          // Metered walks check every pair so they refuse a cycle at the same charge.
          let leftMark = left;
          let rightMark = right;
          let distance = 0;
          let span = 1;
          for (;;) {
            const first: PdfDirectObject | undefined = left[0];
            const second: PdfDirectObject | undefined = right[0];
            if (first?.kind !== 'array' || second?.kind !== 'array' || first.items.length !== 1 || second.items.length !== 1) {
              break;
            }
            left = first.items;
            right = second.items;
            distance++;
            if (left === leftMark && right === rightMark) {
              throw new InvalidArgumentError('the compared values contain themselves', 'cyclic-object');
            }
            if (distance === span) {
              leftMark = left;
              rightMark = right;
              span *= 2;
              distance = 0;
            }
          }
        }
        const partner = active.get(left);
        if (partner === undefined) {
          active.set(left, right);
        } else {
          const others = otherPartners?.get(left);
          if (partner === right || others?.has(right) === true) {
            throw new InvalidArgumentError('the compared values contain themselves', 'cyclic-object');
          }
          if (others === undefined) {
            otherPartners ??= new Map();
            otherPartners.set(left, new Set([right]));
          } else {
            others.add(right);
          }
        }
        if (isArrayStorage(left) && isArrayStorage(right)) {
          frames.push({ kind: 'array', left, right, children: left.entries() });
        } else if (!isArrayStorage(left) && !isArrayStorage(right)) {
          this.meter?.charge(nullEntriesOf(left));
          frames.push({ kind: 'dictionary', left, right, children: left.entries() });
        } else {
          return false;
        }
        entering = false;
      }
      const frame = frames.at(-1);
      if (frame === undefined) {
        break;
      }
      let first: PdfObject;
      let second: PdfObject | undefined;
      if (frame.kind === 'array') {
        const next = frame.children.next();
        if (next.done) {
          leave(frame);
          continue;
        }
        const [index, item] = next.value;
        if (!(index in frame.left)) {
          continue;
        }
        first = item;
        second = frame.right[index] ?? { kind: 'null' };
      } else {
        const next = frame.children.next();
        if (next.done) {
          leave(frame);
          continue;
        }
        const [key, item] = next.value;
        this.meter?.charge(key.length);
        first = item;
        second = frame.right.get(key);
      }
      if (second === undefined) {
        return false;
      }
      if (first.kind === 'array' || first.kind === 'dictionary') {
        this.meter?.charge(1);
        if (first.kind === 'array' && second.kind === 'array' && first.items.length === second.items.length) {
          left = first.items;
          right = second.items;
        } else if (first.kind === 'dictionary' && second.kind === 'dictionary' && first.entries.size === second.entries.size) {
          left = first.entries;
          right = second.entries;
        } else {
          return false;
        }
        entering = true;
      } else if (!this.equal(first, second)) {
        return false;
      }
    }
    return true;
  }
}

/**
 * Structural equality of two values without following references; dictionaries compare as key sets, treating null values as absent (7.3.7).
 * Throws InvalidArgumentError with reason cyclic-object if a repeated pair prevents the comparison from reaching a difference.
 * A `meter` is charged as the comparison goes, 1 per value visited, 1 per null dictionary entry walked past, and the bytes of each dictionary key looked up and each string, name or stream data compared, so that it stops at the budget.
 */
export const deepEqual = (left: PdfObject, right: PdfObject, mode: EqualityMode, meter?: WorkBudget): boolean => new Equality(mode, meter).equal(left, right);
