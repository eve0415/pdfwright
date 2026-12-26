import type { PdfDictionaryEntries } from '../object/pdfObject.ts';
import type { DocumentInternals } from './documentInternals.ts';

import { unreadable } from '../error/unreadable.ts';
import { latin1 } from '../object/objectValues.ts';
import { pdfName } from '../object/pdfObject.ts';
import { PDF_X4_VERSION, versionNumber } from '../xref/pdfVersion.ts';

const ROOT = pdfName('Root').bytes;
const VERSION = pdfName('Version').bytes;

// What `read` returns, or undefined when what it reads cannot be read.
const readable = <T>(read: () => T): T | undefined => {
  try {
    return read();
  } catch (error: unknown) {
    if (unreadable(error)) {
      return undefined;
    }
    throw error;
  }
};

/** `documentVersion` for a caller that holds the document's catalog entries already, or undefined for a catalog that is absent: it reads no object but an indirect Version. */
export const versionWithCatalog = (internals: DocumentInternals, catalog: PdfDictionaryEntries | undefined): number => {
  const [lowering] = internals.pdfX4VersionState();
  const stored = versionNumber(internals.structure.headerVersion);
  const header = lowering ? Math.min(stored, PDF_X4_VERSION) : stored;
  const version = readable(() => internals.objects.deref(catalog?.get(VERSION)));
  return version?.kind === 'name' ? Math.max(header, versionNumber(latin1(version.bytes))) : header;
};

/**
 * The PDF version a document conforms to, as `versionNumber` writes it: the later of the header version and the catalog Version, which may be an indirect object (ISO 32000-1:2008, 7.5.2, and Table 28, which gives the catalog Version as the version "if later than the version specified" in the header).
 * A catalog or Version that cannot be read counts as absent, and a header that PDF/X version lowering will write as 1.6 at the next save counts as 1.6 already.
 */
export const documentVersion = (internals: DocumentInternals): number => {
  const { objects, structure } = internals;
  const catalog = readable(() => objects.deref(objects.trailer(structure.trailer).get(ROOT)));
  return versionWithCatalog(internals, catalog?.kind === 'dictionary' ? catalog.entries : undefined);
};
