import type { WorkMeter } from '../error/workBudget.ts';
import type { PdfDictionaryEntries } from './pdfDictionaryEntries.ts';
import type { PdfDirectObject, PdfObject } from './pdfObject.ts';
import type { PdfObject as PublicPdfObject } from './publicObject.ts';

import { parsedDictionaryEntries } from './pdfDictionaryEntries.ts';
import { copyStreamBytes } from './streamBytes.ts';
import { DEFAULT_COPY_LIMITS, ValueWalk } from './valueWalk.ts';

type PdfArray = Extract<PdfDirectObject, { kind: 'array' }>;
type PdfDictionary = Extract<PdfDirectObject, { kind: 'dictionary' }>;
type Leaf = Exclude<PdfDirectObject, PdfArray | PdfDictionary>;
type CopyLeaf = (value: Leaf) => PdfDirectObject;

type Open =
  | { readonly source: PdfArray; readonly items: Array<PdfDirectObject>; index: number }
  | {
      readonly source: PdfDictionary;
      readonly entries: Iterator<[Uint8Array, PdfDirectObject]>;
      readonly copied: Array<readonly [Uint8Array, PdfDirectObject]>;
      key: Uint8Array;
    };

const copyScalar = (value: Leaf): PdfDirectObject => {
  if (value.kind === 'name' || value.kind === 'string' || value.kind === 'invalid') {
    return { ...value, bytes: Uint8Array.from(value.bytes) };
  }
  if (value.kind === 'real' && typeof value.value !== 'number') {
    const { numerator, denominator } = value.value;
    return { kind: 'real', value: { numerator, denominator } };
  }
  return { ...value };
};

const firstMissing = (items: ReadonlyArray<PdfDirectObject | undefined>): number => {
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

const copyEntry = ([key, item]: readonly [Uint8Array, PdfDirectObject]): readonly [Uint8Array, PdfDirectObject] => [key, copyValue(item)];

// Shaped as the plain recursive copy it replaces, passed straight to map with no closure, so a value that never reaches the walk's thresholds costs no more than that copy did.
const copyValue = (value: PdfDirectObject): PdfDirectObject => {
  if (value.kind !== 'array' && value.kind !== 'dictionary') {
    return copyLeaf(value);
  }
  if (depth >= deepest) {
    return copyDeep(value, walk);
  }
  walk.values += value.kind === 'array' ? value.items.length : value.entries.size;
  const tracked = walk.tracking || walk.values > quiet;
  if (tracked) {
    walk.enter(value);
  }
  depth++;
  let copy: PdfArray | PdfDictionary;
  if (value.kind === 'array') {
    const source: ReadonlyArray<PdfDirectObject | undefined> = value.items;
    // Array.prototype.includes reads a hole as undefined, where map would pass over it.
    if (source.includes(undefined)) {
      walk.sparse(firstMissing(source));
    }
    copy = { kind: 'array', items: value.items.map(copyValue) };
  } else {
    copy = { kind: 'dictionary', entries: parsedDictionaryEntries([...value.entries.entries()].map(copyEntry)) };
  }
  depth--;
  if (tracked) {
    walk.leave(value);
  }
  return copy;
};

const copyDeep = (value: PdfArray | PdfDictionary, deepWalk: ValueWalk): PdfArray | PdfDictionary => {
  deepWalk.track();
  const open: Array<Open> = [];
  const enter = (container: PdfArray | PdfDictionary): void => {
    deepWalk.count(container.kind === 'array' ? container.items.length : container.entries.size);
    deepWalk.enter(container);
    open.push(
      container.kind === 'array'
        ? { source: container, items: [], index: 0 }
        : { source: container, entries: container.entries.entries(), copied: [], key: new Uint8Array() },
    );
  };
  // Stores a finished copy in the container that holds it.
  const place = (holder: Open, copy: PdfDirectObject): void => {
    if ('index' in holder) {
      holder.items.push(copy);
    } else {
      holder.copied.push([holder.key, copy]);
    }
  };
  enter(value);
  for (let top = open.at(-1); top !== undefined; top = open.at(-1)) {
    let child: PdfDirectObject | undefined;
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
      open.pop();
      deepWalk.leave(top.source);
      const copy: PdfArray | PdfDictionary =
        'index' in top ? { kind: 'array', items: top.items } : { kind: 'dictionary', entries: parsedDictionaryEntries(top.copied) };
      const holder = open.at(-1);
      if (holder === undefined) {
        return copy;
      }
      place(holder, copy);
    } else if (child?.kind === 'array' || child?.kind === 'dictionary') {
      enter(child);
    } else if (child !== undefined) {
      place(top, copyLeaf(child));
    }
  }
  return value;
};

/** Like copyDirectWith, starting at a dictionary's entries. */
export const copyDictionaryWith = (entries: PdfDictionaryEntries, own: ValueWalk, leaf?: CopyLeaf): PdfDictionaryEntries => {
  const copy = copyDirectWith({ kind: 'dictionary', entries }, own, leaf);
  return copy.kind === 'dictionary' ? copy.entries : entries;
};

/** Copies a dictionary and all of its direct values, refused as cloneDirect refuses. */
export const cloneDictionary = (entries: PdfDictionaryEntries): PdfDictionaryEntries =>
  copyDictionaryWith(entries, new ValueWalk('the dictionary', DEFAULT_COPY_LIMITS));

/** A copy of a direct object that shares nothing with it. An array or dictionary that contains itself throws InvalidArgumentError `cyclic-object`, an array with a hole or an undefined item InvalidArgumentError `sparse-array`, and shared containers that expand past the README's limits ResourceLimitError `repeated-values`. */
export const cloneDirect = (value: PdfDirectObject): PdfDirectObject => copyDirectWith(value, new ValueWalk('the value', DEFAULT_COPY_LIMITS));

/** Like cloneDirect, under the given walk and its limits, with an optional replacement for how leaves are copied. */
export const copyDirectWith = (value: PdfDirectObject, own: ValueWalk, leaf: CopyLeaf = copyScalar): PdfDirectObject => {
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

/** Like cloneDirect; a stream's dictionary is copied and its data, often a view of the input file, is shared. */
export const cloneObject = (value: PdfObject): PdfObject => {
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
