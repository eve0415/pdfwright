import type { DocumentInternals } from '../document/documentInternals.ts';
import type { PdfDictionaryEntries } from '../object/pdfDictionaryEntries.ts';
import type { PdfDirectObject, PdfObject, PdfReference } from '../object/pdfObject.ts';
import type { Scope } from './paintGraph.ts';

import { latin1, referenceKey } from '../object/objectValues.ts';

export const integerIs = (value: PdfObject | undefined, expected: number): boolean => value?.kind === 'integer' && value.value === expected;

/** The objects a scan looks up, each once, the small integers its keys contain in place of texts, and the scopes of the resource dictionaries that names resolve in. */
export class ScanScopes {
  private readonly internals: DocumentInternals;
  private readonly objects = new Map<string, PdfObject | undefined>();
  /** The small integer of each text that keys contain, so that a key holds an integer in place of a resolved value, a colour space or an identity however long their text is. */
  private readonly ids = new Map<string, number>();

  constructor(internals: DocumentInternals) {
    this.internals = internals;
  }

  intern(text: string): number {
    let id = this.ids.get(text);
    if (id === undefined) {
      id = this.ids.size;
      this.ids.set(text, id);
    }
    return id;
  }

  /** The scope of resources `entries` with identity `id`, which the page or carrier `holder` holds, in the dictionary that `dictionary` identifies. */
  scope(entries: PdfDictionaryEntries, place: { id: string; dictionary: string; holder: string; useScope: string; page: boolean }): Scope {
    const { id, dictionary, holder, useScope, page } = place;
    return { entries, id, uid: this.intern(`scope ${id}`), dictionary: this.intern(`dictionary ${dictionary}`), holder, useScope, page };
  }

  /** The scope of resources that `key`, a carrier key, holds, which `value` names when it refers to them. */
  ownScope(entries: PdfDictionaryEntries, key: string, value?: PdfDirectObject): Scope {
    return this.scope(entries, {
      id: key,
      dictionary: value?.kind === 'reference' ? `ref ${referenceKey(value)}` : key,
      holder: key,
      useScope: key,
      page: false,
    });
  }

  /** The scope of the Resources entry `value` of the carrier with key `key`, or undefined when it names no dictionary. */
  resourcesScope(value: PdfDirectObject | undefined, key: string): Scope | undefined {
    const entries = this.dictionary(value);
    return entries === undefined ? undefined : this.ownScope(entries, key, value);
  }

  /** `value`, or the object it refers to, looked up once for the scan, because the parsed object cache parses an object too large for it again on each lookup. */
  lookUp(value: PdfDirectObject | undefined): PdfObject | undefined {
    if (value?.kind !== 'reference') {
      return value;
    }
    const key = referenceKey(value);
    if (this.objects.has(key)) {
      return this.objects.get(key);
    }
    const object = this.internals.objects.deref(value);
    this.objects.set(key, object);
    return object;
  }

  dictionary(value: PdfDirectObject | undefined): PdfDictionaryEntries | undefined {
    const found = this.lookUp(value);
    return found?.kind === 'dictionary' ? found.entries : undefined;
  }

  /** The text of a category of `scope` that identifies it wherever it is named. */
  categoryId(scope: Scope, key: Uint8Array): string {
    const value = scope.entries.get(key);
    return value?.kind === 'reference' ? `ref ${referenceKey(value)}` : `${String(scope.dictionary)} ${latin1(key)}`;
  }

  /** Lets go of the object `value` refers to, which `lookUp` then looks up again. */
  forget(value: PdfReference): void {
    this.objects.delete(referenceKey(value));
  }
}
