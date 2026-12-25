import type { DocumentInternals } from '../document/documentInternals.ts';
import type { EditedObjects } from '../document/editedObjects.ts';

/** What font reading needs of a document's objects: the reads of objects, the store they are parsed from and the object revision. */
export type FontObjects = Pick<EditedObjects, 'deref' | 'store' | 'objectRevision'>;

/** What font reading needs from a document: its objects and its limits. */
export type FontSource = Pick<DocumentInternals, 'maxDecodedBytes' | 'maxNesting'> & { readonly objects: FontObjects };

// ISO 32000-1:2008, 9.6.4: the name of a font subset "shall begin with a tag followed by a plus sign (+). The tag shall consist of exactly six uppercase letters".
export const withoutSubsetTag = (name: string): string => (/^[A-Z]{6}\+/u.test(name) ? name.slice(7) : name);
