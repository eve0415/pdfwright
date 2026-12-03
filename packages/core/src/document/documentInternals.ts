import type { EditedObjects } from './editedObjects.ts';
import type { LoadedDocument } from './loadDocument.ts';
import type { PageEntry } from './pageTree.ts';
import type { DocumentStructure, SaveBase } from './readStructure.ts';

import { withOperation, withScope } from './operation.ts';

/** What other parts of the library read from a loaded document; the public interface does not expose it. */
export interface DocumentInternals {
  readonly objects: EditedObjects;
  readonly pages: ReadonlyArray<PageEntry>;
  readonly structure: DocumentStructure;
  /** Where the newest trailer is in the source, when the cross-reference data was read rather than reconstructed. */
  readonly base: SaveBase | undefined;
  readonly maxDecodedBytes: number;
  /** The bytes one operation on the document may process: stream bytes decoded and file syntax parsed. */
  readonly maxProcessedBytes: number;
  /** The decoded image bytes colour conversion may read in one operation on the document. */
  readonly maxImageBytes: number;
  readonly maxNesting: number;
  /** The most steps of repeated work one colour conversion may spend on content that carriers paint. */
  readonly maxCarrierScanSteps: number;
  /** Selects a PDF 1.6 header for a full rewrite when the source declares a later version. */
  readonly lowerPdfX4Version: (catalogLowered: boolean) => void;
  readonly pdfX4VersionState: () => readonly [boolean, boolean];
  readonly restorePdfX4VersionState: (state: readonly [boolean, boolean]) => void;
  /** Builds the objects of the embedded fonts whose units changed since appended content last showed them; every operation that may read the document calls it first. */
  readonly materializeFonts: () => void;
  /** The subset tags of the embedded fonts whose objects have been built, which other fonts placed in the document must not take (ISO 32000-1:2008, 9.6.4). */
  readonly builtFontTags: () => ReadonlyArray<string>;
}

const internals = new WeakMap<LoadedDocument, DocumentInternals>();

export const registerInternals = (document: LoadedDocument, parts: DocumentInternals): void => {
  internals.set(document, parts);
};

/** The internals of a document this library loaded, or undefined for any other value. */
export const internalsOf = (document: LoadedDocument): DocumentInternals | undefined => internals.get(document);

/** Runs a public operation on `document` under the document's processed-bytes budget; a value this library did not load has no source to process. */
export const withDocumentOperation = <T>(document: LoadedDocument, run: () => T): T => withCappedDocumentOperation(document, undefined, run);

/**
 * Runs a public operation on `document` as `withDocumentOperation` does, or, with `maxProcessedBytes`, as a budget scope on the document capped at the smaller of it and the document's own limit.
 * The capped scope lies inside any running call or scope on the document, so it never spends more than they have left and every byte it spends counts against them as well. Building the pending fonts, and every call on the document made while it runs, such as from a callback, are inside the cap.
 */
export const withCappedDocumentOperation = <T>(document: LoadedDocument, maxProcessedBytes: number | undefined, run: () => T): T => {
  const parts = internals.get(document);
  if (parts === undefined) {
    return run();
  }
  const work = (): T => {
    parts.materializeFonts();
    return run();
  };
  return maxProcessedBytes === undefined
    ? withOperation([document], parts, work)
    : withScope([document], { maxProcessedBytes: Math.min(maxProcessedBytes, parts.maxProcessedBytes), maxImageBytes: parts.maxImageBytes }, work);
};
