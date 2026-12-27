import type { DocumentInternals } from '../document/documentInternals.ts';
import type { LoadedDocument } from '../document/loadDocument.ts';
import type { IccProfile } from '../icc/iccProfile.ts';
import type { PdfDirectObject, PdfReference } from '../object/pdfObject.ts';

import { hexText } from '../bytes/hexText.ts';
import { PdfDictionaryEntries } from '../object/pdfDictionaryEntries.ts';
import { pdfArray, pdfInteger, pdfName } from '../object/pdfObject.ts';

const COMPONENTS = pdfName('N').bytes;

interface ProfileObject {
  readonly reference: PdfReference;
  readonly data: Uint8Array;
}

/** The profile streams that conversion wrote in each document, by the identity of the profile. */
const written = new WeakMap<DocumentInternals, Map<string, ProfileObject>>();

/** The ICCBased space of the RGB profile `profile` (ISO 32000-1:2008, 8.6.5.5), whose stream is one object for all the images of a document that conversion tags with it. */
export const iccBasedRgb = (document: LoadedDocument, internals: DocumentInternals, profile: IccProfile): PdfDirectObject => {
  const objects = written.get(internals) ?? new Map<string, ProfileObject>();
  written.set(internals, objects);
  const key = hexText(profile.identity);
  let known = objects.get(key);
  // A conversion that failed, or an edit since, can have taken the object away.
  const current = known === undefined ? undefined : internals.objects.deref(known.reference);
  if (known === undefined || current?.kind !== 'stream' || current.data !== known.data) {
    const dictionary = new PdfDictionaryEntries([[COMPONENTS, pdfInteger(3)]]);
    known = { reference: document.object({ kind: 'stream', dictionary, data: profile.bytes }), data: profile.bytes };
    objects.set(key, known);
  }
  return pdfArray([pdfName('ICCBased'), known.reference]);
};
