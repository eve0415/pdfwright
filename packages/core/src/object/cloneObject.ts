import type { WorkMeter } from '../error/workBudget.ts';
import type { PdfDictionaryEntries } from './pdfDictionaryEntries.ts';
import type { PdfDirectObject, PdfObject, ReadonlyPdfDictionary, ReadonlyPdfDirectObject } from './pdfObject.ts';
import type { PdfObject as PublicPdfObject } from './publicObject.ts';
import type { StreamBytes } from './streamBytes.ts';

import { copiedBytes } from '../error/allocation.ts';
import { VALUE_WEIGHT } from '../error/workBudget.ts';

import { copiedDictionaryEntries, nameBytesOf, nullEntriesOf } from './pdfDictionaryEntries.ts';
import { copyStreamBytes } from './streamBytes.ts';
import { DEFAULT_COPY_LIMITS, ValueWalk } from './valueWalk.ts';

type PdfArray = Extract<PdfDirectObject, { kind: 'array' }>;
type PdfDictionary = Extract<PdfDirectObject, { kind: 'dictionary' }>;
// What a copy reads: a value it is given, mutable or borrowed, which it only reads. The copy it makes is mutable.
type SourceArray = Extract<ReadonlyPdfDirectObject, { kind: 'array' }>;
type SourceDictionary = Extract<ReadonlyPdfDirectObject, { kind: 'dictionary' }>;
type Leaf = Exclude<ReadonlyPdfDirectObject, SourceArray | SourceDictionary>;
type CopyLeaf = (value: Leaf) => PdfDirectObject;

type Open =
  | { readonly source: SourceArray; readonly items: Array<PdfDirectObject>; index: number }
  | {
      readonly source: SourceDictionary;
      readonly entries: Iterator<readonly [Uint8Array, ReadonlyPdfDirectObject]>;
      readonly copied: Array<readonly [Uint8Array, PdfDirectObject]>;
      key: Uint8Array;
    };

const copyScalar = (value: Leaf): PdfDirectObject => {
  if (value.kind === 'name' || value.kind === 'string' || value.kind === 'invalid') {
    return { ...value, bytes: copiedBytes(value.bytes, 'the bytes of a copied value') };
  }
  if (value.kind === 'real' && typeof value.value !== 'number') {
    const { numerator, denominator } = value.value;
    return { kind: 'real', value: { numerator, denominator } };
  }
  return { ...value };
};

const firstMissing = (items: ReadonlyArray<ReadonlyPdfDirectObject | undefined>): number => {
  let index = 0;
  while (index < items.length && items[index] !== undefined) {
    index++;
  }
  return index;
};

// The state of the copy in progress. A copy runs to its end without yielding, and `copyDirectWith` saves and restores its state so a copy started inside another keeps its own.
let walk = new ValueWalk('the value', DEFAULT_COPY_LIMITS);
let depth = 0;
let copyLeaf: CopyLeaf = copyScalar;
// Copies of the walk's limits, read for every container.
let deepest = DEFAULT_COPY_LIMITS.recursionDepth;
let quiet = DEFAULT_COPY_LIMITS.trackAfterValues;

const NO_PAIRS: ReadonlyArray<readonly [Uint8Array, ReadonlyPdfDirectObject]> = [];

const copyEntry = ([key, item]: readonly [Uint8Array, ReadonlyPdfDirectObject]): readonly [Uint8Array, PdfDirectObject] => [key, copyValue(item)];

// Shaped as the plain recursive copy it replaces, passed straight to map with no closure, so a value that never reaches the walk's thresholds costs no more than that copy did.
const copyValue = (value: ReadonlyPdfDirectObject): PdfDirectObject => {
  if (value.kind !== 'array' && value.kind !== 'dictionary') {
    return copyLeaf(value);
  }
  if (depth >= deepest) {
    return copyDeep(value, walk);
  }
  walk.beforeReading?.(value);
  // A dictionary is counted by the pairs its entries() yields, which for one the library did not build need not match its size.
  let pairs: ReadonlyArray<readonly [Uint8Array, ReadonlyPdfDirectObject]> = NO_PAIRS;
  let size: number;
  if (value.kind === 'array') {
    size = value.items.length;
  } else {
    pairs = [...value.entries.entries()];
    size = pairs.length;
  }
  walk.values += size;
  const tracked = walk.tracking || walk.values > quiet;
  if (tracked) {
    walk.enter(value, size);
  }
  depth++;
  let copy: PdfArray | PdfDictionary;
  if (value.kind === 'array') {
    const source: ReadonlyArray<ReadonlyPdfDirectObject | undefined> = value.items;
    // Array.prototype.includes reads a hole as undefined, where map would pass over it.
    if (source.includes(undefined)) {
      walk.sparse(firstMissing(source));
    }
    copy = { kind: 'array', items: value.items.map(copyValue) };
  } else {
    copy = { kind: 'dictionary', entries: copiedDictionaryEntries(value.entries, pairs.map(copyEntry)) };
  }
  depth--;
  if (tracked) {
    walk.leave(value);
  }
  return copy;
};

const copyDeep = (value: SourceArray | SourceDictionary, deepWalk: ValueWalk): PdfArray | PdfDictionary => {
  deepWalk.track();
  // The containers that hold the one being copied, outermost first.
  const holders: Array<Open> = [];
  const enter = (container: SourceArray | SourceDictionary): Open => {
    deepWalk.beforeReading?.(container);
    if (container.kind === 'array') {
      deepWalk.count(container.items.length);
      deepWalk.enter(container);
      return { source: container, items: [], index: 0 };
    }
    // Counted by the pairs its entries() yields, as copyValue counts them.
    const pairs = [...container.entries.entries()];
    deepWalk.count(pairs.length);
    deepWalk.enter(container, pairs.length);
    return { source: container, entries: pairs.values(), copied: [], key: new Uint8Array() };
  };
  // Stores a finished copy in the container that holds it.
  const place = (holder: Open, copy: PdfDirectObject): void => {
    if ('index' in holder) {
      holder.items.push(copy);
    } else {
      holder.copied.push([holder.key, copy]);
    }
  };
  let top = enter(value);
  // Each pass copies one value of `top`, or finishes `top`; finishing the outermost container returns its copy.
  for (;;) {
    let child: ReadonlyPdfDirectObject | undefined;
    let finished = false;
    if ('index' in top) {
      if (top.index < top.source.items.length) {
        child = top.source.items[top.index] ?? deepWalk.sparse(top.index);
        top.index++;
      } else {
        finished = true;
      }
    } else {
      const entry = top.entries.next();
      if (entry.done === true) {
        finished = true;
      } else {
        [top.key, child] = entry.value;
      }
    }
    if (finished) {
      deepWalk.leave(top.source);
      const copy: PdfArray | PdfDictionary =
        'index' in top ? { kind: 'array', items: top.items } : { kind: 'dictionary', entries: copiedDictionaryEntries(top.source.entries, top.copied) };
      const holder = holders.pop();
      if (holder === undefined) {
        return copy;
      }
      place(holder, copy);
      top = holder;
    } else if (child?.kind === 'array' || child?.kind === 'dictionary') {
      holders.push(top);
      top = enter(child);
    } else if (child !== undefined) {
      place(top, copyLeaf(child));
    }
  }
};

/** Like copyDirectWith, starting at a dictionary's entries. */
export const copyDictionaryWith = (entries: ReadonlyPdfDictionary, own: ValueWalk, leaf?: CopyLeaf): PdfDictionaryEntries => {
  const copy = copyDirectWith({ kind: 'dictionary', entries }, own, leaf);
  if (copy.kind !== 'dictionary') {
    // copyDirectWith copies a dictionary into a dictionary, so this is never reached.
    throw new TypeError('a dictionary was copied into another kind of value');
  }
  return copy.entries;
};

/** Copies a dictionary and all of its direct values, refused as cloneDirect refuses. */
export const cloneDictionary = (entries: ReadonlyPdfDictionary): PdfDictionaryEntries =>
  copyDictionaryWith(entries, new ValueWalk('the dictionary', DEFAULT_COPY_LIMITS));

/**
 * Like cloneDictionary, for a dictionary that any number of others can name, so that parsing it once does not pay for its copies (CWE-770).
 * `meter` is charged VALUE_WEIGHT for each item and entry, null entries included, and the bytes of each name of a dictionary before the array or dictionary holding them is read, and the bytes of each name, string and invalid token before they are copied.
 */
export const cloneDictionaryCharged = (entries: ReadonlyPdfDictionary, subject: string, meter: Pick<WorkMeter, 'charge'>): PdfDictionaryEntries => {
  const own = new ValueWalk(subject, DEFAULT_COPY_LIMITS, container => {
    if (container.kind === 'array') {
      meter.charge(container.items.length * VALUE_WEIGHT);
      return;
    }
    meter.charge((container.entries.size + nullEntriesOf(container.entries)) * VALUE_WEIGHT);
    meter.charge(nameBytesOf(container.entries));
  });
  return copyDictionaryWith(entries, own, leaf => {
    if ('bytes' in leaf) {
      meter.charge(leaf.bytes.length);
    }
    return copyScalar(leaf);
  });
};

/** A copy of a direct object that shares nothing with it. An array or dictionary that contains itself throws InvalidArgumentError `cyclic-object`, an array with a hole or an undefined item InvalidArgumentError `sparse-array`, and shared containers that expand past the README's limits ResourceLimitError `repeated-values`. */
export const cloneDirect = (value: ReadonlyPdfDirectObject): PdfDirectObject => copyDirectWith(value, new ValueWalk('the value', DEFAULT_COPY_LIMITS));

/** Like cloneDirect, under the given walk and its limits, with an optional replacement for how leaves are copied. */
export const copyDirectWith = (value: ReadonlyPdfDirectObject, own: ValueWalk, leaf: CopyLeaf = copyScalar): PdfDirectObject => {
  if (value.kind !== 'array' && value.kind !== 'dictionary') {
    return leaf(value);
  }
  const outer = { walk, depth, copyLeaf, deepest, quiet };
  walk = own;
  copyLeaf = leaf;
  depth = 0;
  deepest = own.limits.recursionDepth;
  quiet = own.limits.trackAfterValues;
  try {
    return copyValue(value);
  } finally {
    // Restores the walk of any copy this one started inside, whether it ends or throws.
    ({ walk, depth, copyLeaf, deepest, quiet } = outer);
  }
};

/** Like cloneDirect; a stream's dictionary is copied and its data, often a view of the input file, is shared, keeping the type of the data it is given. */
export const cloneObject = <Data extends StreamBytes>(
  value: ReadonlyPdfDirectObject | { readonly kind: 'stream'; readonly dictionary: ReadonlyPdfDictionary; readonly data: Data },
): PdfDirectObject | { kind: 'stream'; dictionary: PdfDictionaryEntries; data: Data } => {
  if (value.kind !== 'stream') {
    return cloneDirect(value);
  }
  return {
    kind: 'stream',
    dictionary: cloneDictionary(value.dictionary),
    data: value.data,
  };
};

/** Like cloneObject, with a stream's data copied as well, for handing a value to a caller who may change it. */
export const copyObject = (value: PdfObject, meter: Pick<WorkMeter, 'charge'>): PublicPdfObject => {
  const copy = cloneObject(value);
  return copy.kind === 'stream' ? { ...copy, data: copyStreamBytes(copy.data, meter) } : copy;
};
