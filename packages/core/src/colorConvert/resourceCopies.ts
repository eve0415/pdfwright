import type { DocumentInternals } from '../document/documentInternals.ts';
import type { LoadedDocument } from '../document/loadDocument.ts';
import type { PdfDirectObject, PdfReference } from '../object/pdfObject.ts';
import type { NamedInlineImage } from './inlineResources.ts';
import type { OverprintNames, RewriteColorOptions } from './rewriteContent.ts';

import { hexText } from '../bytes/hexText.ts';
import { dottedReferenceKey } from '../object/objectValues.ts';
import { PdfDictionaryEntries } from '../object/pdfDictionaryEntries.ts';
import { pdfDictionary, pdfName } from '../object/pdfObject.ts';
import { chargeItems } from '../operation/itemWork.ts';

import { addInlineXObjects } from './inlineResources.ts';
import { addOverprintStates } from './overprintResources.ts';

/** A resource dictionary that conversion gives a page, form, pattern or appearance: a copy of `resources` with what the conversion adds. */
export interface ResourceCopy {
  readonly resources: PdfDictionaryEntries;
  /** Text that names the dictionary `resources` was read from, for one that can be read into more than one object. */
  readonly identity: string | undefined;
  /** The XObject names that name another object, with that object. */
  readonly forms: ReadonlyArray<readonly [Uint8Array, PdfReference]>;
  /** The names of the overprint states to add, if any. */
  readonly overprint: OverprintNames | undefined;
  readonly images: ReadonlyArray<NamedInlineImage>;
}

const EXT_G_STATE = pdfName('ExtGState').bytes;
const XOBJECT = pdfName('XObject').bytes;

/**
 * Writes the resource dictionaries of one pass.
 * Copies that change one dictionary alike are one new object, whose changed categories are objects too, so that what the pass and the passes after it write grows with the dictionaries and not with the content that uses them.
 * A copy that adds image XObjects is its own, as each image is.
 */
export class ResourceCopies {
  private readonly document: LoadedDocument;
  private readonly internals: DocumentInternals;
  private readonly options: RewriteColorOptions;
  private readonly sources = { entries: new WeakMap<PdfDictionaryEntries, number>(), identities: new Map<string, number>() };
  private sourceCount = 0;
  /** How many of the planned copies are alike, and the object they share once one is written, by `keyOf`. */
  private readonly alike = new Map<string, { count: number; written: PdfReference | undefined }>();
  private readonly keys = new WeakMap<ResourceCopy, string>();

  constructor(document: LoadedDocument, internals: DocumentInternals, options: RewriteColorOptions) {
    this.document = document;
    this.internals = internals;
    this.options = options;
  }

  private sourceOf({ resources, identity }: ResourceCopy): number {
    const known = this.sources.entries.get(resources) ?? (identity === undefined ? undefined : this.sources.identities.get(identity));
    const source = known ?? this.sourceCount++;
    this.sources.entries.set(resources, source);
    if (identity !== undefined) {
      this.sources.identities.set(identity, source);
    }
    return source;
  }

  private keyOf(copy: ResourceCopy): string {
    const forms = copy.forms.map(([name, reference]) => `${hexText(name)}=${dottedReferenceKey(reference)}`).toSorted();
    return `${String(this.sourceOf(copy))}|${copy.overprint?.off ?? ''}|${forms.join(',')}`;
  }

  private categorySize(resources: PdfDictionaryEntries, name: Uint8Array): number {
    const category = this.internals.objects.deref(resources.get(name));
    return category?.kind === 'dictionary' ? category.entries.size : 0;
  }

  /** Counts `copy`, which `write` writes once every copy of the pass is planned, and charges the entries that writing it copies. */
  plan(copy: ResourceCopy): void {
    if (copy.images.length === 0) {
      const key = this.keyOf(copy);
      this.keys.set(copy, key);
      const alike = this.alike.get(key);
      if (alike !== undefined) {
        alike.count++;
        return;
      }
      this.alike.set(key, { count: 1, written: undefined });
    }
    const forms = copy.forms.length > 0 || copy.images.length > 0 ? this.categorySize(copy.resources, XOBJECT) : 0;
    const states = copy.overprint === undefined ? 0 : this.categorySize(copy.resources, EXT_G_STATE);
    chargeItems(copy.resources.size + forms + states);
  }

  private copied({ resources, forms, overprint, images }: ResourceCopy): PdfDictionaryEntries {
    const copy = new PdfDictionaryEntries(resources.entries());
    if (forms.length > 0) {
      const category = this.internals.objects.deref(resources.get(XOBJECT));
      const mapped = new PdfDictionaryEntries(category?.kind === 'dictionary' ? category.entries.entries() : []);
      for (const [name, reference] of forms) {
        mapped.set(name, reference);
      }
      copy.set(XOBJECT, pdfDictionary(mapped));
    }
    if (overprint !== undefined) {
      addOverprintStates(this.document, copy, overprint);
    }
    addInlineXObjects(this.document, copy, images, this.options);
    return copy;
  }

  /** The value of the Resources entry for a planned copy: its dictionary, or the object it shares with the copies like it. */
  write(copy: ResourceCopy): PdfDirectObject {
    const key = this.keys.get(copy);
    const alike = key === undefined ? undefined : this.alike.get(key);
    if (alike === undefined || alike.count === 1) {
      return pdfDictionary(this.copied(copy));
    }
    if (alike.written === undefined) {
      const entries = this.copied(copy);
      for (const [name, changed] of [
        [XOBJECT, copy.forms.length > 0],
        [EXT_G_STATE, copy.overprint !== undefined],
      ] as const) {
        const category = entries.get(name);
        if (changed && category?.kind === 'dictionary') {
          entries.set(name, this.document.object(category));
        }
      }
      alike.written = this.document.object(pdfDictionary(entries));
    }
    return alike.written;
  }
}
