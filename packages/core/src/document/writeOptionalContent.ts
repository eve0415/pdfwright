import type { PdfDirectObject, PdfReference } from '../object/pdfObject.ts';

import { ValidationError } from '../error/validationError.ts';
import { pdfTextString } from '../metadata/documentInfo.ts';
import { PdfDictionaryEntries } from '../object/pdfDictionaryEntries.ts';
import { pdfArray, pdfDictionary, pdfName } from '../object/pdfObject.ts';

/** A document-owned optional content group, drawn with `ContentBuilder.optionalContent`. */
export interface PdfOptionalContentGroup {
  readonly kind: 'PdfOptionalContentGroup';
}

export const optionalContentGroupObject = (name: string): PdfDirectObject => {
  if (typeof name !== 'string' || name.length === 0 || !name.isWellFormed() || name.includes('\u001B')) {
    throw new ValidationError('an optional content group name must be nonempty text with no unpaired surrogates or U+001B', 'optional-content-name');
  }
  // ISO 32000-1:2008, 8.11.2.1, Table 98 requires an indirect dictionary with a text-string Name.
  return pdfDictionary(
    new PdfDictionaryEntries([
      [pdfName('Type').bytes, pdfName('OCG')],
      [pdfName('Name').bytes, pdfTextString(name, 'pdfdoc')],
    ]),
  );
};

export const optionalContentProperties = (groups: ReadonlyArray<PdfReference>): PdfDirectObject => {
  // ISO 32000-1:2008, 8.11.4.2–8.11.4.3, Tables 100 and 101.
  const references = pdfArray([...groups]);
  const defaults = new PdfDictionaryEntries([
    [pdfName('ON').bytes, references],
    [pdfName('Order').bytes, references],
    [pdfName('RBGroups').bytes, pdfArray([])],
  ]);
  return pdfDictionary(
    new PdfDictionaryEntries([
      [pdfName('OCGs').bytes, references],
      [pdfName('D').bytes, pdfDictionary(defaults)],
    ]),
  );
};
