import type { DocumentInternals } from './documentInternals.ts';

import { unreadable } from '../content/unreadable.ts';
import { pdfName } from '../object/pdfObject.ts';

import { versionNumber } from './readStructure.ts';

const ROOT = pdfName('Root').bytes;
const VERSION = pdfName('Version').bytes;
// The version PDF/X version lowering writes into the header at a save.
const PDF_X4_VERSION = 16;

/**
 * The PDF version a document conforms to, as `versionNumber` writes it: the later of the header version and the catalog Version, which may be an indirect object (ISO 32000-1:2008, 7.5.2, and Table 28, which gives the catalog Version as the version "if later than the version specified" in the header).
 * A catalog or Version that cannot be read counts as absent, and a header that PDF/X version lowering will write as 1.6 at the next save counts as 1.6 already.
 */
export const documentVersion = (internals: DocumentInternals): number => {
  const [lowering] = internals.pdfX4VersionState();
  const stored = versionNumber(internals.structure.headerVersion);
  const header = lowering ? Math.min(stored, PDF_X4_VERSION) : stored;
  const { objects } = internals;
  try {
    const catalog = objects.deref(objects.trailer(internals.structure.trailer).get(ROOT));
    const version = catalog?.kind === 'dictionary' ? objects.deref(catalog.entries.get(VERSION)) : undefined;
    return version?.kind === 'name' ? Math.max(header, versionNumber(new TextDecoder('latin1').decode(version.bytes))) : header;
  } catch (error: unknown) {
    if (unreadable(error)) {
      return header;
    }
    throw error;
  }
};
