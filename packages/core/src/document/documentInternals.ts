import type { EditedObjects } from './editedObjects.ts';
import type { LoadedDocument } from './loadDocument.ts';
import type { PageEntry } from './pageTree.ts';
import type { DocumentStructure, SaveBase } from './readStructure.ts';

import { withCap, withOperation } from './operation.ts';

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
 * Runs a public operation on `document` as `withDocumentOperation` does, with, given `maxProcessedBytes`, a cap of the smaller of it and the document's own limit on the bytes it processes.
 * The cap counts every byte the operation charges and every byte charged by an operation on the document started while it runs, such as from a callback, including building the pending fonts; the operation's budgets are otherwise those it has without the cap.
 */
export const withCappedDocumentOperation = <T>(document: LoadedDocument, maxProcessedBytes: number | undefined, run: () => T): T => {
  const parts = internals.get(document);
  if (parts === undefined) {
    return run();
  }
  const operation = (): T =>
    withOperation([document], parts, () => {
      parts.materializeFonts();
      return run();
    });
  return maxProcessedBytes === undefined ? operation() : withCap([document], Math.min(maxProcessedBytes, parts.maxProcessedBytes), operation);
};
