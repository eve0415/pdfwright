import type { DocumentInternals } from '../document/documentInternals.ts';
import type { LoadedDocument } from '../document/loadDocument.ts';
import type { PdfObject, PdfDirectObject, PdfReference } from '../object/pdfObject.ts';

import { hexText } from '../bytes/hexText.ts';
import { dictionaryOf, referenceKey } from '../object/objectValues.ts';
import { PdfDictionaryEntries } from '../object/pdfDictionaryEntries.ts';
import { pdfDictionary } from '../object/pdfObject.ts';
import { inMemory } from '../object/publicObject.ts';

/** Where the document holds a dictionary: in an object of its own, or directly under `key` in the dictionary at `holder`. */
export type Place =
  | { readonly kind: 'object'; readonly reference: PdfReference }
  | { readonly kind: 'entry'; readonly holder: Place; readonly key: Uint8Array };

/** A resource dictionary, borrowed from the document, and where the document holds it. */
export interface PlacedResources {
  readonly entries: PdfDictionaryEntries;
  readonly place: Place;
}

/** Text that two places share exactly when they are one place. */
export const placeKey = (place: Place): string => (place.kind === 'object' ? referenceKey(place.reference) : `${placeKey(place.holder)}/${hexText(place.key)}`);

/** Where the document holds the dictionary that `value` is or refers to, the value of `key` in the dictionary at `holder`. */
export const placeOf = (holder: Place, key: Uint8Array, value: PdfDirectObject | undefined): Place =>
  value?.kind === 'reference' ? { kind: 'object', reference: value } : { kind: 'entry', holder, key };

/** The dictionary that the document holds at `place` now, borrowed, or undefined when it holds something else there. */
export const dictionaryAt = (internals: DocumentInternals, place: Place): PdfDictionaryEntries | undefined => {
  if (place.kind === 'object') {
    return dictionaryOf(internals.objects.deref(place.reference));
  }
  return dictionaryOf(internals.objects.deref(dictionaryAt(internals, place.holder)?.get(place.key)));
};

/** An object that edits changed a dictionary of, with a copy of its own entries, which hold the copies of the dictionaries below them that edits changed. */
interface EditedRoot {
  readonly reference: PdfReference;
  readonly object: PdfObject;
  readonly entries: PdfDictionaryEntries;
}

/** Edits of dictionaries where the document holds them, so that everything that names one reads it changed; each object that holds one is written once, by `write`. */
export class PlaceEdits {
  private readonly document: LoadedDocument;
  private readonly internals: DocumentInternals;
  private readonly roots = new Map<string, EditedRoot>();
  private readonly copies = new WeakSet<PdfDictionaryEntries>();

  constructor(document: LoadedDocument, internals: DocumentInternals) {
    this.document = document;
    this.internals = internals;
  }

  /** The dictionary at `place`, to be changed in the returned copy, or undefined when the document holds something else there. */
  edit(place: Place): PdfDictionaryEntries | undefined {
    if (place.kind === 'object') {
      return this.root(place.reference);
    }
    const holder = this.edit(place.holder);
    const value = holder?.get(place.key);
    if (value?.kind === 'reference') {
      return this.root(value);
    }
    if (holder === undefined || value?.kind !== 'dictionary') {
      return undefined;
    }
    if (this.copies.has(value.entries)) {
      return value.entries;
    }
    const copy = new PdfDictionaryEntries(value.entries.entries());
    this.copies.add(copy);
    holder.set(place.key, pdfDictionary(copy));
    return copy;
  }

  private root(reference: PdfReference): PdfDictionaryEntries | undefined {
    const key = referenceKey(reference);
    const known = this.roots.get(key);
    if (known !== undefined) {
      return known.entries;
    }
    const object = this.internals.objects.deref(reference);
    const entries = dictionaryOf(object);
    if (object === undefined || entries === undefined) {
      return undefined;
    }
    const copy = new PdfDictionaryEntries(entries.entries());
    this.roots.set(key, { reference, object, entries: copy });
    return copy;
  }

  /** Writes every object that holds an edited dictionary. */
  write(): void {
    for (const { reference, object, entries } of this.roots.values()) {
      this.document.set(reference, object.kind === 'stream' ? inMemory({ kind: 'stream', dictionary: entries, data: object.data }) : pdfDictionary(entries));
    }
    this.roots.clear();
  }
}
