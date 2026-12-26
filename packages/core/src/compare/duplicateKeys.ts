import type { DocumentInternals } from '../document/documentInternals.ts';
import type { PdfDirectObject } from '../object/pdfObject.ts';
import type { SourceNode } from '../parse/parseObject.ts';
import type { Differences } from './differenceList.ts';
import type { ValuePath } from './pdfDifference.ts';
import type { Place } from './valuePlace.ts';

import { isUnreadableObject } from '../document/unreadableObject.ts';
import { latin1 } from '../object/objectValues.ts';
import { chargeItems, operationMemo } from '../operation/itemWork.ts';
import { annotateOriginal, originalValue } from '../save/originalValue.ts';

import { linkPlace, pathOf, placeWithin, rootPlace, withWhere } from './valuePlace.ts';

/** A key that a dictionary holds more than once, and where that dictionary is within its object. */
export interface DuplicateKey {
  readonly where: ValuePath;
  readonly key: Uint8Array;
}

// The duplicate keys of every dictionary within a parsed value, by place relative to it.
const duplicatesIn = (root: SourceNode): Map<string, DuplicateKey> => {
  const found = new Map<string, DuplicateKey>();
  const pending: Array<{ readonly node: SourceNode; readonly place: Place }> = [{ node: root, place: rootPlace([]) }];
  for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
    const { node, place } = next;
    const seen = new Set<string>();
    for (const entry of node.entries ?? []) {
      const name = latin1(entry.key);
      if (seen.has(name)) {
        const where = pathOf(place);
        found.set(JSON.stringify([where, name]), { where, key: entry.key });
      }
      seen.add(name);
      pending.push({ node: entry.node, place: linkPlace(place, name) });
    }
    for (const [index, item] of (node.items ?? []).entries()) {
      pending.push({ node: item, place: linkPlace(place, index) });
    }
  }
  return found;
};

/** What an object without duplicate keys has. */
export const NO_DUPLICATES: ReadonlyMap<string, DuplicateKey> = new Map<string, DuplicateKey>();

// What a duplicate counts beside its key and its place.
const DUPLICATE_BYTES = 256;

const kept = operationMemo<ReadonlyMap<string, DuplicateKey>>(found => {
  let bytes = 0;
  for (const [place, { key }] of found) {
    bytes += DUPLICATE_BYTES + 2 * place.length + key.length;
  }
  return bytes;
});

/**
 * The keys that dictionaries anywhere in a source object hold more than once, by place; none for an object that was changed, as a changed object holds each key once, nor for one that cannot be parsed, which is reported where its value is compared.
 * ISO 32000-1:2008, 7.3.7: "Multiple entries in the same dictionary shall not have the same key."
 */
export const duplicateKeys = (document: DocumentInternals, objectNumber: number): ReadonlyMap<string, DuplicateKey> => {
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
      return original === undefined ? NO_DUPLICATES : duplicatesIn(original.node);
    });
  } catch (error: unknown) {
    if (isUnreadableObject(error)) {
      return NO_DUPLICATES;
    }
    throw error;
  }
};

/** The keys that the newest trailer, or the dictionary of the newest cross-reference stream, holds more than once. */
export const trailerDuplicateKeys = (document: DocumentInternals): ReadonlyMap<string, DuplicateKey> => {
  const { base } = document;
  if (base === undefined) {
    return NO_DUPLICATES;
  }
  const { store } = document.objects;
  const bytes = store.source.slice(base.trailerStart, base.trailerEnd);
  return duplicatesIn(annotateOriginal(bytes, store.parseLimits).node);
};

/** The duplicate keys of a place's dictionary that lie within one of its entries, or are that entry's key. */
export const withinEntry = (duplicates: ReadonlyMap<string, DuplicateKey>, key: string): ReadonlyMap<string, DuplicateKey> => {
  if (duplicates.size === 0) {
    return NO_DUPLICATES;
  }
  chargeItems(duplicates.size);
  const found = new Map<string, DuplicateKey>();
  for (const [place, duplicate] of duplicates) {
    if (duplicate.where[0] === key || (duplicate.where.length === 0 && latin1(duplicate.key) === key)) {
      found.set(place, duplicate);
    }
  }
  return found;
};

/** The duplicate keys of the object a value refers to; none for a direct value, whose container's own check covers it. */
export const duplicatesOf = (document: DocumentInternals, value: PdfDirectObject | undefined): ReadonlyMap<string, DuplicateKey> =>
  value?.kind === 'reference' ? duplicateKeys(document, value.objectNumber) : NO_DUPLICATES;

/** Reports each duplicate key that one document holds at a place and the other does not, under `where`. */
export const reportDuplicates = (
  where: Place,
  [left, right]: readonly [ReadonlyMap<string, DuplicateKey>, ReadonlyMap<string, DuplicateKey>],
  differences: Differences,
): void => {
  chargeItems(left.size + right.size);
  for (const [place, duplicate] of left) {
    if (!right.has(place)) {
      differences.push(withWhere({ kind: 'ambiguous-duplicate-key', key: duplicate.key, document: 'a' }, placeWithin(where, duplicate.where)));
    }
  }
  for (const [place, duplicate] of right) {
    if (!left.has(place)) {
      differences.push(withWhere({ kind: 'ambiguous-duplicate-key', key: duplicate.key, document: 'b' }, placeWithin(where, duplicate.where)));
    }
  }
};
