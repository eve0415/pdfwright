import type { DocumentInternals } from '../document/documentInternals.ts';
import type { PdfDirectObject } from '../object/pdfObject.ts';
import type { SourceNode } from '../parse/parseObject.ts';
import type { Differences } from './differenceList.ts';
import type { Place } from './valuePlace.ts';

import { isUnreadableObject } from '../document/unreadableObject.ts';
import { LongNameKeys } from '../object/longNameKeys.ts';
import { latin1 } from '../object/objectValues.ts';
import { chargeItems, operationMemo } from '../operation/itemWork.ts';
import { annotateOriginal, originalValue } from '../save/originalValue.ts';

import { linkPlace, withWhere } from './valuePlace.ts';

/**
 * The keys that the dictionaries of a parsed value hold more than once, as a tree of the values that lead to them.
 * Every key on the way to a dictionary is held once, however many duplicates that dictionary has, where a path for each of them would grow with their number times its length (CWE-770).
 */
export interface DuplicateKeys {
  /** What the maps below hold names by, one for the whole tree. */
  readonly names: LongNameKeys;
  /** The key or index the value has in what holds it. */
  readonly at: string | number;
  /** The keys that the value itself, a dictionary, holds more than once. */
  readonly keys: ReadonlyMap<string, Uint8Array>;
  /** The entries or items of the value that have duplicate keys within them. */
  readonly within: ReadonlyMap<string | number, DuplicateKeys>;
  /** How many keys and values the tree has. */
  readonly size: number;
}

/** What an object without duplicate keys has. */
export const NO_DUPLICATES: DuplicateKeys = { names: new LongNameKeys(), at: '', keys: new Map(), within: new Map(), size: 0 };

interface MutableDuplicates extends DuplicateKeys {
  readonly keys: Map<string, Uint8Array>;
  readonly within: Map<string | number, MutableDuplicates>;
  size: number;
}

/** A part of a parsed value being looked through. */
interface Part {
  readonly node: SourceNode;
  readonly parent: Part | undefined;
  readonly key: string | number;
  /** Its tree, once a duplicate key was found within it. */
  found: MutableDuplicates | undefined;
}

// What a value or a duplicate key counts beside the text and the bytes of its key.
const DUPLICATE_BYTES = 256;

const countOf = (key: string | number): number => DUPLICATE_BYTES + (typeof key === 'string' ? key.length : 0);

interface Collected {
  readonly duplicates: DuplicateKeys;
  readonly bytes: number;
}

const duplicatesIn = (root: SourceNode): Collected => {
  let bytes = 0;
  const names = new LongNameKeys();
  const nameKey = (key: string | number): string | number => (typeof key === 'string' ? names.keyOf(key) : key);
  const whole: MutableDuplicates = { names, at: '', keys: new Map(), within: new Map(), size: 0 };
  // Each value of the tree but the whole, after the one that holds it.
  const made: Array<{ readonly found: MutableDuplicates; readonly holder: MutableDuplicates }> = [];
  const treeOf = (part: Part): MutableDuplicates => {
    const missing: Array<Part> = [];
    let at: Part | undefined = part;
    while (at !== undefined && at.found === undefined) {
      missing.push(at);
      at = at.parent;
    }
    let holder = at?.found ?? whole;
    for (const next of missing.toReversed()) {
      // Both values of a repeated key have the same place.
      const key = nameKey(next.key);
      let found = holder.within.get(key);
      if (found === undefined) {
        found = { names, at: next.key, keys: new Map(), within: new Map(), size: 0 };
        made.push({ found, holder });
        holder.within.set(key, found);
        bytes += countOf(next.key);
      }
      next.found = found;
      holder = found;
    }
    return holder;
  };
  const pending: Array<Part> = [{ node: root, parent: undefined, key: '', found: whole }];
  for (let part = pending.pop(); part !== undefined; part = pending.pop()) {
    const { node } = part;
    const seen = new Set<string>();
    const longNames = new LongNameKeys();
    for (const entry of node.entries ?? []) {
      const name = latin1(entry.key);
      const seenKey = longNames.keyOf(name);
      if (seen.has(seenKey)) {
        treeOf(part).keys.set(names.keyOf(name), entry.key);
        bytes += countOf(name) + entry.key.length;
      }
      seen.add(seenKey);
      pending.push({ node: entry.node, parent: part, key: name, found: undefined });
    }
    for (const [index, item] of (node.items ?? []).entries()) {
      pending.push({ node: item, parent: part, key: index, found: undefined });
    }
  }
  for (const { found, holder } of made.toReversed()) {
    found.size += found.keys.size;
    holder.size += 1 + found.size;
  }
  whole.size += whole.keys.size;
  return { duplicates: whole, bytes };
};

const NOTHING_COLLECTED: Collected = { duplicates: NO_DUPLICATES, bytes: 0 };

const kept = operationMemo<Collected>(({ bytes }) => bytes);

/**
 * The keys that dictionaries anywhere in a source object hold more than once; none for an object that was changed, as a changed object holds each key once, nor for one that cannot be parsed, which is reported where its value is compared.
 * ISO 32000-1:2008, 7.3.7: "Multiple entries in the same dictionary shall not have the same key."
 */
export const duplicateKeys = (document: DocumentInternals, objectNumber: number): DuplicateKeys => {
  const { store, changes } = document.objects;
  if (changes.has(objectNumber)) {
    return NO_DUPLICATES;
  }
  try {
    const parsed = store.load(objectNumber);
    if (parsed === undefined || !store.hasDuplicateKeys(objectNumber)) {
      return NO_DUPLICATES;
    }
    return kept(parsed, document.objects, () => {
      const original = originalValue(store, objectNumber);
      return original === undefined ? NOTHING_COLLECTED : duplicatesIn(original.node);
    }).duplicates;
  } catch (error: unknown) {
    if (isUnreadableObject(error)) {
      return NO_DUPLICATES;
    }
    throw error;
  }
};

/** The keys that the newest trailer, or the dictionary of the newest cross-reference stream, holds more than once. */
export const trailerDuplicateKeys = (document: DocumentInternals): DuplicateKeys => {
  const { base } = document;
  if (base === undefined) {
    return NO_DUPLICATES;
  }
  const { store } = document.objects;
  const bytes = store.source.slice(base.trailerStart, base.trailerEnd);
  return duplicatesIn(annotateOriginal(bytes, store.parseLimits).node).duplicates;
};

/** The duplicate keys of a dictionary that lie within one of its entries, or are that entry's key. */
export const withinEntry = ({ names, at, keys, within }: DuplicateKeys, key: string): DuplicateKeys => {
  const repeated = keys.get(key);
  const inside = within.get(key);
  if (repeated === undefined && inside === undefined) {
    return NO_DUPLICATES;
  }
  return {
    names,
    at,
    keys: new Map(repeated === undefined ? [] : [[key, repeated]]),
    within: new Map(inside === undefined ? [] : [[key, inside]]),
    size: (repeated === undefined ? 0 : 1) + (inside === undefined ? 0 : 1 + inside.size),
  };
};

/** The duplicate keys of the object a value refers to; none for a direct value, whose container's own check covers it. */
export const duplicatesOf = (document: DocumentInternals, value: PdfDirectObject | undefined): DuplicateKeys =>
  value?.kind === 'reference' ? duplicateKeys(document, value.objectNumber) : NO_DUPLICATES;

type Visit = (place: Place, key: Uint8Array, document: 'a' | 'b') => void;

// The two below find a name of another tree, which numbers its long names on its own.
const holds = ({ names, keys }: DuplicateKeys, key: Uint8Array): boolean => {
  const name = names.find(latin1(key));
  return name !== undefined && keys.has(name);
};

const partAt = ({ names, within }: DuplicateKeys, at: string | number): DuplicateKeys | undefined => {
  const key = typeof at === 'string' ? names.find(at) : at;
  return key === undefined ? undefined : within.get(key);
};

const visitMissing = (where: Place, [held, other]: readonly [DuplicateKeys, DuplicateKeys], visit: (place: Place, key: Uint8Array) => void): void => {
  const pending: Array<{ readonly place: Place; readonly held: DuplicateKeys; readonly other: DuplicateKeys | undefined }> = [{ place: where, held, other }];
  for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
    for (const key of next.held.keys.values()) {
      if (next.other === undefined || !holds(next.other, key)) {
        visit(next.place, key);
      }
    }
    for (const inside of [...next.held.within.values()].toReversed()) {
      pending.push({ place: linkPlace(next.place, inside.at), held: inside, other: next.other === undefined ? undefined : partAt(next.other, inside.at) });
    }
  }
};

/** Calls `visit` for each duplicate key that one document holds at a place and the other does not, the first document's before the second's, with its dictionary's place under `where`. */
export const visitUnsharedDuplicates = (where: Place, [left, right]: readonly [DuplicateKeys, DuplicateKeys], visit: Visit): void => {
  chargeItems(left.size + right.size);
  visitMissing(where, [left, right], (place, key) => {
    visit(place, key, 'a');
  });
  visitMissing(where, [right, left], (place, key) => {
    visit(place, key, 'b');
  });
};

/** Reports each duplicate key that one document holds at a place and the other does not, under `where`. */
export const reportDuplicates = (where: Place, duplicates: readonly [DuplicateKeys, DuplicateKeys], differences: Differences): void => {
  visitUnsharedDuplicates(where, duplicates, (place, key, document) => {
    differences.push(withWhere({ kind: 'ambiguous-duplicate-key', key, document }, place));
  });
};
