import type { PdfDictionaryEntries } from '../object/pdfDictionaryEntries.ts';
import type { PdfDirectObject } from '../object/pdfObject.ts';
import type { DescendantFont, FontModel } from './fontModel.ts';
import type { LoadContext } from './loadContext.ts';

import { sameBytes } from '../bytes/compareBytes.ts';
import { forEachEntry, nullEntriesOf, parsedDictionaryEntries } from '../object/pdfDictionaryEntries.ts';
import { pdfName } from '../object/pdfObject.ts';
import { chargeItems, operationMemo } from '../operation/itemWork.ts';
import { currentMeter } from '../operation/operation.ts';

import { keepWrittenForm } from './fontValueComparison.ts';
import { BYTES_OBJECT_BYTES, CONTAINER_BYTES, ENTRY_BYTES, VALUE_BYTES } from './modelBytes.ts';

const WIDTH_ARRAY = pdfName('W').bytes;
const VERTICAL_ARRAY = pdfName('W2').bytes;
const DESCENDANT_FONTS = pdfName('DescendantFonts').bytes;

// What the direct values under one dictionary count: their bytes, the name and key arrays counted as shared only because an edit holds them, one for each place, and the dictionaries among them, the root included.
interface DirectCount {
  readonly bytes: number;
  readonly sharedByEdits: ReadonlyArray<Uint8Array>;
  readonly dictionaries: ReadonlySet<PdfDictionaryEntries>;
}

// The entries and items a load walks for nothing of a dictionary other than its own, about as much work as the rest of the load: past them, each is charged as chargeItems charges it.
const FREE_ITEMS = 256;

// Counts the direct values under `root`, no reference followed, leaving out the entries of `skipped` with the given keys, and charges each entry and item it walks past the first `free`, before it walks the dictionary or array that holds it.
// A name value counts as a value alone and a key as an entry and its length when the document holds its byte array in its name table or edited objects.
// Every other name or key counts BYTES_OBJECT_BYTES and its length more. A null entry is stored and counted.
const countDirect = (
  context: LoadContext,
  root: PdfDictionaryEntries,
  skipped: { readonly entries: PdfDictionaryEntries | undefined; readonly keys: ReadonlyArray<Uint8Array> },
  free: number,
): DirectCount => {
  const dictionaries = new Set<PdfDictionaryEntries>();
  const sharedByEdits: Array<Uint8Array> = [];
  const pending: Array<PdfDirectObject> = [];
  let bytes = 0;
  let walked = 0;
  const walk = (count: number): void => {
    chargeItems(Math.max(0, walked + count - Math.max(walked, free)));
    walked += count;
  };
  const shared = (name: Uint8Array): boolean => {
    if (context.source.objects.store.sharesName(name)) {
      return true;
    }
    const held = context.sharesName(name);
    if (held) {
      sharedByEdits.push(name);
    }
    return held;
  };
  const enter = (entries: PdfDictionaryEntries): void => {
    if (dictionaries.has(entries)) {
      return;
    }
    dictionaries.add(entries);
    walk(entries.size + nullEntriesOf(entries));
    bytes += CONTAINER_BYTES + nullEntriesOf(entries) * (ENTRY_BYTES + VALUE_BYTES);
    // The stored keys, not copies, so that a key the document shares is seen to be shared.
    forEachEntry(entries, (key, value) => {
      if (entries !== skipped.entries || !skipped.keys.some(name => sameBytes(name, key))) {
        bytes += ENTRY_BYTES + key.length + (shared(key) ? 0 : BYTES_OBJECT_BYTES + key.length);
        pending.push(value);
      }
    });
  };
  enter(root);
  for (let value = pending.pop(); value !== undefined; value = pending.pop()) {
    bytes += VALUE_BYTES;
    if (value.kind === 'string' || value.kind === 'invalid' || (value.kind === 'name' && !shared(value.bytes))) {
      bytes += BYTES_OBJECT_BYTES + value.bytes.length;
    } else if (value.kind === 'array') {
      bytes += CONTAINER_BYTES;
      walk(value.items.length);
      for (const item of value.items) {
        pending.push(item);
      }
    } else if (value.kind === 'dictionary') {
      enter(value.entries);
    }
  }
  return { bytes, sharedByEdits, dictionaries };
};

// What a DirectCount kept for an operation holds: a slot of its set for each dictionary, and one of its array for each name.
const directCountBytes = ({ sharedByEdits, dictionaries }: DirectCount): number => 32 * dictionaries.size + 8 * sharedByEdits.length;

// The counts of the descendants, whose W and W2 are left out, and of the other dictionaries fonts name, each walked once for the operation however many fonts name it.
const descendantCounts = operationMemo(directCountBytes);
const namedCounts = operationMemo(directCountBytes);

/**
 * The bytes the direct values of a model's dictionaries count: its font dictionary, its descendant's without the W and W2 arrays, which are left out as the lookups built from them are (`withoutMetricArrays`), and those of `named`, a dictionary that lies in one before it counted with that one alone.
 * The font dictionary is walked for each load, its size being that of what the load reads; any number of fonts can name the others.
 */
export const directBytes = (
  context: LoadContext,
  dictionary: PdfDictionaryEntries,
  descendant: PdfDictionaryEntries | undefined,
  named: ReadonlyArray<PdfDictionaryEntries | undefined>,
): number => {
  const skipped = { entries: descendant, keys: [WIDTH_ARRAY, VERTICAL_ARRAY] };
  const { objects } = context.source;
  const own = countDirect(context, dictionary, skipped, Number.POSITIVE_INFINITY);
  const counts = [own];
  const add = (entries: PdfDictionaryEntries | undefined, count: (entries: PdfDictionaryEntries) => DirectCount): void => {
    if (entries !== undefined && !counts.some(({ dictionaries }) => dictionaries.has(entries))) {
      counts.push(count(entries));
    }
  };
  add(descendant, entries => descendantCounts(entries, objects, () => countDirect(context, entries, skipped, FREE_ITEMS)));
  for (const root of named) {
    add(root, entries => namedCounts(entries, objects, () => countDirect(context, entries, { entries: undefined, keys: [] }, FREE_ITEMS)));
  }
  let bytes = 0;
  for (const count of counts) {
    bytes += count.bytes;
    // Each load keeps its own list of these arrays. Those of a dictionary other fonts can name are charged a processed byte each past the first FREE_ITEMS, as a revision of the counts charges asking about each.
    currentMeter().charge(count === own ? 0 : Math.max(0, count.sharedByEdits.length - FREE_ITEMS));
    for (const name of count.sharedByEdits) {
      context.sharedByEdits.push(name);
    }
  }
  return bytes;
};

// The copies `withoutDirect` makes for the descendants, each made once for the operation however many fonts name its descendant.
const descendantCopies = operationMemo((entries: PdfDictionaryEntries) => (entries.size + nullEntriesOf(entries)) * ENTRY_BYTES);

// A shallow copy of `entries` without the entries under `keys`, sharing its stored keys and its values, or undefined when no such entry holds a direct value. Null entries are left out, since no read sees them.
const withoutDirect = (context: LoadContext, entries: PdfDictionaryEntries, keys: ReadonlyArray<Uint8Array>): PdfDictionaryEntries | undefined => {
  if (keys.every(name => (entries.get(name)?.kind ?? 'reference') === 'reference')) {
    return undefined;
  }
  return descendantCopies(entries, context.source.objects, () => {
    chargeItems(Math.max(0, entries.size + nullEntriesOf(entries) - FREE_ITEMS));
    const kept: Array<readonly [Uint8Array, PdfDirectObject]> = [];
    forEachEntry(entries, (name, value) => {
      if (!keys.some(skipped => sameBytes(skipped, name))) {
        kept.push([name, value]);
      }
    });
    return parsedDictionaryEntries(kept);
  });
};

// The font dictionary and descendant a model keeps: when the descendant holds a direct W or W2 array, which no read uses once its lookups are built (`metricsOf`), a copy of it without them, and, when the font dictionary's DescendantFonts is a direct array whose first item is that descendant written directly, a copy of the font dictionary whose DescendantFonts holds the copy there. The model's count is taken from the dictionaries as written, where W and W2 are left out too. A model so keeps no W or W2 array, and the arrays are held only by what holds the objects they are written in: the document's cache of parsed objects, its edited objects or a content stream's resources.
interface KeptDictionaries {
  readonly dictionary: PdfDictionaryEntries;
  readonly descendant: DescendantFont | undefined;
}

export const withoutMetricArrays = (
  context: LoadContext,
  { dictionary, descendant, direct }: { readonly dictionary: PdfDictionaryEntries; readonly descendant: DescendantFont | undefined; readonly direct: boolean },
): KeptDictionaries & Pick<FontModel, 'written'> => {
  const copy = descendant === undefined ? undefined : withoutDirect(context, descendant.dictionary, [WIDTH_ARRAY, VERTICAL_ARRAY]);
  if (descendant === undefined || copy === undefined) {
    return { dictionary, descendant, written: dictionary };
  }
  const array = dictionary.get(DESCENDANT_FONTS);
  const [first, ...rest] = array?.kind === 'array' ? array.items : [];
  if (first?.kind !== 'dictionary' || first.entries !== descendant.dictionary) {
    return { dictionary, descendant: { ...descendant, dictionary: copy }, written: dictionary };
  }
  const entries: Array<readonly [Uint8Array, PdfDirectObject]> = [];
  forEachEntry(dictionary, (name, value) => {
    entries.push([name, sameBytes(name, DESCENDANT_FONTS) ? { kind: 'array', items: [{ kind: 'dictionary', entries: copy }, ...rest] } : value]);
  });
  const fontCopy = parsedDictionaryEntries(entries);
  // Only a least-recently-used cache compares a font with the value it was read from; the form is counted with the model that holds it, and the steps past MAX_COMPARED_FONT_STEPS of the walk that writes it are charged, the walk stopping past the operation's room.
  if (direct && context.compares) {
    const form = keepWrittenForm(fontCopy, dictionary);
    context.held(form.bytes?.length ?? 0);
  }
  let written = context.origins.get(dictionary);
  if (written === undefined) {
    written = {};
    context.origins.set(dictionary, written);
  }
  return { dictionary: fontCopy, descendant: { ...descendant, dictionary: copy }, written };
};
