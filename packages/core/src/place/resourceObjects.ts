import type { DocumentInternals } from '../document/documentInternals.ts';
import type { ResourceCategory } from '../document/resourceSharing.ts';
import type { PdfDictionaryEntries } from '../object/pdfDictionaryEntries.ts';
import type { PdfDirectObject, PdfObject } from '../object/pdfObject.ts';
import type { ResourceNameKeys } from './resourceNames.ts';

import { unreadable } from '../error/unreadable.ts';
import { presentValue, referenceKey } from '../object/objectValues.ts';
import { entryNamed } from '../object/pdfDictionaryEntries.ts';

import { categoryKey } from './resourceNames.ts';

/** Reads the objects resource dictionaries lead to, each dictionary and array by reference as one instance, so that what is known of a value by its identity holds wherever it is read again; an object that cannot be read is undefined. */
export class ResourceObjects {
  private readonly document: Pick<DocumentInternals, 'objects'>;
  private readonly nameKeys: ResourceNameKeys;
  // The dictionaries and arrays read by reference, so that every read of one object gives one instance and the values written directly in it keep one identity, however often the source reads the object again.
  private readonly read = new Map<string, PdfObject>();

  constructor(document: Pick<DocumentInternals, 'objects'>, nameKeys: ResourceNameKeys) {
    this.document = document;
    this.nameKeys = nameKeys;
  }

  deref(value: PdfDirectObject | undefined): PdfObject | undefined {
    const known = value?.kind === 'reference' ? this.read.get(referenceKey(value)) : undefined;
    if (known !== undefined) {
      return known;
    }
    let object: PdfObject | undefined;
    try {
      object = this.document.objects.deref(value);
    } catch (error: unknown) {
      if (!unreadable(error)) {
        throw error;
      }
      return undefined;
    }
    if (value?.kind === 'reference' && (object?.kind === 'dictionary' || object?.kind === 'array')) {
      this.read.set(referenceKey(value), object);
    }
    return object;
  }

  dictionaryOf(value: PdfDirectObject | undefined): PdfDictionaryEntries | undefined {
    const object = this.deref(value);
    return object?.kind === 'dictionary' ? object.entries : undefined;
  }

  /** 7.8.3: the value a resource name, given by its key, stands for, as the filter's own lookup gives it. */
  lookup(resources: PdfDictionaryEntries, category: ResourceCategory, name: string): PdfDirectObject | undefined {
    const entries = this.dictionaryOf(resources.get(categoryKey(category)));
    const value = entries === undefined ? undefined : entryNamed(entries, this.nameKeys.textOf(name));
    return presentValue(this.deref(value)) === undefined ? undefined : value;
  }
}
