import type { LoadedDocument } from '../document/loadDocument.ts';
import type { TextString } from './documentInfo.ts';

import { isUint8Array } from '../bytes/isUint8Array.ts';
import { internalsOf, withDocumentOperation } from '../document/documentInternals.ts';
import { documentVersion } from '../document/documentVersion.ts';
import { InvalidArgumentError } from '../error/invalidArgumentError.ts';

import { decodeTextString, utf8Marked } from './documentInfo.ts';

// Any version before 2.0 reads a string that is not marked as UTF-8 as every version does.
const PDF_1_7 = 17;

/**
 * Decodes the bytes of a text string as `document` holds it, giving the `TextString` the library reports for the same bytes elsewhere, such as in `readMetadata` and `extractText`: UTF-16BE after the bytes `FE FF`, UTF-8 after `EF BB BF` in a PDF 2.0 file, and PDFDocEncoding otherwise, with language escapes removed into `languages`.
 * ISO 32000-1:2008, 7.9.2.2 has text strings "encoded in either PDFDocEncoding or the UTF-16BE Unicode character encoding scheme", and ISO 32000-2:2020, 7.9.2.2 adds UTF-8, so before PDF 2.0 a string that starts with `EF BB BF` is PDFDocEncoding text that starts with `ï»¿`.
 * The version is the later of the header version and the catalog Version (ISO 32000-1:2008, 7.5.2 and Table 28), and 1.6 for a header that PDF/X version lowering will write as 1.6 at the next save. It is looked up only for a string that starts with `EF BB BF`, the only strings it changes, in one operation on the document: a catalog or Version that cannot be read counts as absent, and a limit that refuses the read throws its `ResourceLimitError`. Any other string charges nothing.
 * Bytes that are not a `Uint8Array`, or a document `loadDocument` did not return, throw `InvalidArgumentError`.
 */
export const readTextString = (document: LoadedDocument, bytes: Uint8Array): TextString => {
  if (!isUint8Array(bytes)) {
    throw new InvalidArgumentError('readTextString needs the bytes of a string as a Uint8Array', 'invalid-stream-data', 'bytes');
  }
  const internals = internalsOf(document);
  if (internals === undefined) {
    throw new InvalidArgumentError('readTextString needs a document from loadDocument', undefined, 'document');
  }
  if (!utf8Marked(bytes)) {
    return decodeTextString(bytes, PDF_1_7);
  }
  return withDocumentOperation(document, () => decodeTextString(bytes, documentVersion(internals)));
};
