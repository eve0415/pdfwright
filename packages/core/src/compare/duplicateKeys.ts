import type { DocumentInternals } from '../document/documentInternals.ts';
import type { PdfDirectObject } from '../object/pdfObject.ts';
import type { SourceNode } from '../parse/parseObject.ts';
import type { PdfDifference, ValuePath } from './pdfDifference.ts';

import { isUnreadableObject } from '../document/unreadableObject.ts';
import { LongNameKeys } from '../object/longNameKeys.ts';
import { annotateOriginal, originalValue } from '../save/originalValue.ts';

/** A key that a dictionary holds more than once, and where that dictionary is within its object. */
export interface DuplicateKey {
  readonly where: ValuePath;
  readonly key: Uint8Array;
}

const latin1 = (bytes: Uint8Array): string => {
  let text = '';
  for (const byte of bytes) {
    text += String.fromCodePoint(byte);
  }
  return text;
};

// What tells a duplicate key from the others of one object: its place, and the key itself.
const placeOf = ({ where, key }: DuplicateKey): string => JSON.stringify([where, latin1(key)]);

// The duplicate keys of every dictionary within a parsed value, each once, with places relative to it.
const duplicatesIn = (root: SourceNode): ReadonlyArray<DuplicateKey> => {
  const found = new Map<string, DuplicateKey>();
  const places = new LongNameKeys();
  const pending: Array<{ readonly node: SourceNode; readonly where: ValuePath }> = [{ node: root, where: [] }];
  for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
    const { node, where } = next;
    const seen = new Set<string>();
    const longNames = new LongNameKeys();
    for (const entry of node.entries ?? []) {
      const name = latin1(entry.key);
      const seenKey = longNames.keyOf(name);
      if (seen.has(seenKey)) {
        const duplicate = { where, key: entry.key };
        found.set(places.keyOf(placeOf(duplicate)), duplicate);
      }
      seen.add(seenKey);
      pending.push({ node: entry.node, where: [...where, name] });
    }
    for (const [index, item] of (node.items ?? []).entries()) {
      pending.push({ node: item, where: [...where, index] });
    }
  }
  return [...found.values()];
};

// Whether the object, parsed now if necessary, holds a key more than once; an object that cannot be parsed is reported where its value is compared.
const parsedWithDuplicates = (document: DocumentInternals, objectNumber: number): boolean => {
  try {
    document.objects.store.load(objectNumber);
  } catch (error: unknown) {
    if (isUnreadableObject(error)) {
      return false;
    }
    throw error;
  }
  return document.objects.store.hasDuplicateKeys(objectNumber);
};

/**
 * The keys that dictionaries anywhere in a source object hold more than once; none for an object that was changed, as a changed object holds each key once.
 * ISO 32000-1:2008, 7.3.7: "Multiple entries in the same dictionary shall not have the same key."
 */
export const duplicateKeys = (document: DocumentInternals, objectNumber: number): ReadonlyArray<DuplicateKey> => {
  const { store } = document.objects;
  if (document.objects.changes.has(objectNumber) || !parsedWithDuplicates(document, objectNumber)) {
    return [];
  }
  const original = originalValue(store, objectNumber);
  return original === undefined ? [] : duplicatesIn(original.node);
};

/** The keys that the newest trailer, or the dictionary of the newest cross-reference stream, holds more than once. */
export const trailerDuplicateKeys = (document: DocumentInternals): ReadonlyArray<DuplicateKey> => {
  const { base } = document;
  if (base === undefined) {
    return [];
  }
  const { store } = document.objects;
  const bytes = store.source.slice(base.trailerStart, base.trailerEnd);
  return duplicatesIn(annotateOriginal(bytes, store.parseLimits).node);
};

/** The duplicate keys of a place's dictionary that lie within one of its entries, or are that entry's key. */
export const withinEntry = (duplicates: ReadonlyArray<DuplicateKey>, key: string): ReadonlyArray<DuplicateKey> =>
  duplicates.filter(duplicate => duplicate.where[0] === key || (duplicate.where.length === 0 && latin1(duplicate.key) === key));

/** The duplicate keys of the object a value refers to; none for a direct value, whose container's own check covers it. */
export const duplicatesOf = (document: DocumentInternals, value: PdfDirectObject | undefined): ReadonlyArray<DuplicateKey> =>
  value?.kind === 'reference' ? duplicateKeys(document, value.objectNumber) : [];

/** The duplicate keys of either document's object that the other's does not hold at the same place, those of `a` first. */
export const unmatchedDuplicates = (
  a: ReadonlyArray<DuplicateKey>,
  b: ReadonlyArray<DuplicateKey>,
): ReadonlyArray<DuplicateKey & { readonly side: 'a' | 'b' }> => {
  if (a.length === 0 && b.length === 0) {
    return [];
  }
  const places = new LongNameKeys();
  const byPlace = (duplicates: ReadonlyArray<DuplicateKey>): ReadonlyMap<string, DuplicateKey> =>
    new Map(duplicates.map(duplicate => [places.keyOf(placeOf(duplicate)), duplicate]));
  const [inA, inB] = [byPlace(a), byPlace(b)];
  const missing = (side: 'a' | 'b', held: ReadonlyMap<string, DuplicateKey>, other: ReadonlyMap<string, DuplicateKey>) =>
    [...held].flatMap(([place, duplicate]) => (other.has(place) ? [] : [{ ...duplicate, side }]));
  return [...missing('a', inA, inB), ...missing('b', inB, inA)];
};

/** Reports each duplicate key that one document holds at a place and the other does not, under `where`. */
export const reportDuplicates = (
  where: ValuePath,
  [left, right]: readonly [ReadonlyArray<DuplicateKey>, ReadonlyArray<DuplicateKey>],
  differences: Array<PdfDifference>,
): void => {
  for (const { where: place, key, side } of unmatchedDuplicates(left, right)) {
    differences.push({ kind: 'ambiguous-duplicate-key', where: [...where, ...place], key, document: side });
  }
};
