import type { EditedObjects, ObjectChange } from '../document/editedObjects.ts';
import type { LoadedDocument } from '../document/loadDocument.ts';
import type { PdfDocument } from '../document/pdfDocument.ts';
import type { PdfOptionalContentGroup } from '../document/writeOptionalContent.ts';
import type { PdfDictionaryEntries } from '../object/pdfDictionaryEntries.ts';
import type { PdfDirectObject } from '../object/pdfObject.ts';
import type { StreamBytes } from '../object/streamBytes.ts';

/**
 * An object copied from a source document into a target, kept apart from the target's own objects.
 * Its references name other copies by copy id: `{ kind: 'reference', objectNumber: <copy id>, generation: 0 }`, where the copy id is the copy's index in `PlacementHost.copies`. A stream's dictionary holds no Length. When `views` is true, its data is a view of the source's bytes or of an edit's data. Otherwise it holds its own array.
 */
export type CopiedObject =
  | { readonly kind: 'value'; readonly value: PdfDirectObject }
  | { readonly kind: 'stream'; readonly dictionary: PdfDictionaryEntries; readonly data: StreamBytes; readonly views: boolean };

/** The copy of one source object. */
export interface SourceCopy {
  readonly id: number;
  /** The source's change of the object when it was copied, by identity; undefined for an object read unchanged from the file. */
  readonly change: ObjectChange | undefined;
  /** The copy id each reference in the object was copied as, in the order the copier walks them, with -1 for a reference copied as null. */
  readonly targets: ReadonlyArray<number>;
}

/** The objects copied into one target document, from every source, and what the target's own subset tags were found to be. */
export interface PlacementHost {
  /** Every object copied into the target, by copy id. */
  readonly copies: Array<CopiedObject>;
  /** For each source, keyed by its edited objects, the copy of each source object by object number, generation and its role in the copy. */
  readonly sources: WeakMap<EditedObjects, Map<string, SourceCopy>>;
  /** The handle of each group copy a prepared placement registers on draw, and of each group of the target a placement of the target itself reaches, by copy id. */
  readonly optionalGroups: Map<number, PdfOptionalContentGroup>;
  /** Whether a loaded target's own fonts were listed, so that their subset tags are in the target's FontHost. */
  fontsListed: boolean;
}

// Keyed by the document objects createDocument and loadDocument return, as fontRecord.ts keys FontHost.
const hosts = new WeakMap<PdfDocument | LoadedDocument, PlacementHost>();

/** The objects copied into `target` so far, or undefined when nothing has been copied into it. */
export const placementHostOf = (target: PdfDocument | LoadedDocument): PlacementHost | undefined => hosts.get(target);

/** The placement host of `target`, registered empty on first use. */
export const placementHostFor = (target: PdfDocument | LoadedDocument): PlacementHost => {
  const known = hosts.get(target);
  if (known !== undefined) {
    return known;
  }
  const host: PlacementHost = { copies: [], sources: new WeakMap(), optionalGroups: new Map(), fontsListed: false };
  hosts.set(target, host);
  return host;
};

/** Looks up prepared copies without retaining the source objects used to make them. */
export const copyLookup =
  (previous: ReadonlyArray<CopiedObject> | undefined, copied: ReadonlyArray<CopiedObject>, base: number): ((id: number) => CopiedObject | undefined) =>
  id =>
    id >= base ? copied[id - base] : previous?.[id];

/** The value of a copied dictionary or array, a reference followed to the copy `at` gives for its copy id; undefined for a copy that is a stream or that `at` does not give. */
export const copiedValue = (at: (id: number) => CopiedObject | undefined, value: PdfDirectObject | undefined): PdfDirectObject | undefined => {
  if (value?.kind !== 'reference') {
    return value;
  }
  const copy = at(value.objectNumber);
  return copy?.kind === 'value' ? copy.value : undefined;
};
