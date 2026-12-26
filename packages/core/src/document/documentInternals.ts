import type { StopCheck } from '../error/workBudget.ts';
import type { EditedObjects } from './editedObjects.ts';
import type { LoadedDocument } from './loadDocument.ts';
import type { PageEntry } from './pageTree.ts';
import type { DocumentStructure, SaveBase } from './readStructure.ts';
import type { ResourceSharing } from './resourceSharing.ts';

import { InvalidArgumentError } from '../error/invalidArgumentError.ts';
import { shownValue } from '../error/shownValue.ts';
import { ValidationError } from '../error/validationError.ts';
import { withCap, withOperation } from '../operation/operation.ts';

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
  /** The decoded image bytes colour conversion and `renderPage` may read in one operation on the document. */
  readonly maxImageBytes: number;
  /** The bytes one operation on the document may ask a RandomAccessSource's read for. */
  readonly maxSourceReadBytes: number;
  /** The most bytes every call on the document that takes a `maxHeldBytes` option may hold at once, `LoadOptions.maxHeldBytes`; `Infinity` when unbounded. */
  readonly maxHeldBytes: number;
  /** The check of the document's `shouldStop`, which every operation on the document runs; none without one. */
  readonly stops?: ReadonlyArray<StopCheck> | undefined;
  readonly maxNesting: number;
  /** Which resource objects several pages of the document reach. */
  readonly sharing: ResourceSharing;
  /** The warnings the document kept when loading returned, which later operations add to. */
  readonly loadWarnings: number;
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

/** The internals of the document an inspection call is given; a value loadDocument did not return throws InvalidArgumentError, whose argument is `document`. */
export const inspectedInternals = (document: LoadedDocument): DocumentInternals => {
  const parts = internals.get(document);
  if (parts === undefined) {
    throw new InvalidArgumentError('the document was not loaded by loadDocument', undefined, 'document');
  }
  return parts;
};

/** The internals of a document this library loaded, for a call that takes no other document; any other value throws ValidationError. */
export const requireInternals = (document: LoadedDocument): DocumentInternals => {
  const parts = internals.get(document);
  if (parts === undefined) {
    throw new ValidationError('document internals are unavailable');
  }
  return parts;
};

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

/**
 * The cap an inspection call's `maxProcessedBytes` option sets on the bytes the call processes, or undefined when the option is absent or `null`.
 * A value that is not a non-negative safe integer throws InvalidArgumentError naming `caller`, as `interpreterLimits` does for the content limits; it is read before the call starts, since the cap bounds the whole call.
 */
export const processedBytesCap = (caller: string, options: { readonly maxProcessedBytes?: number }): number | undefined => {
  // A caller without type checking can pass anything: options that are neither an object nor a function, whose properties the call reads as it reads an object's, are left to the checks the call makes once it starts, and null reads as absent, as it does for the content limits.
  const given: unknown = options;
  if ((typeof given !== 'object' && typeof given !== 'function') || given === null || !('maxProcessedBytes' in given)) {
    return undefined;
  }
  const { maxProcessedBytes } = given;
  if (maxProcessedBytes === undefined || maxProcessedBytes === null) {
    return undefined;
  }
  if (typeof maxProcessedBytes !== 'number' || !Number.isSafeInteger(maxProcessedBytes) || maxProcessedBytes < 0) {
    throw new InvalidArgumentError(`${caller}: maxProcessedBytes ${shownValue(maxProcessedBytes)} is not a non-negative safe integer`);
  }
  return maxProcessedBytes;
};

/**
 * The bound a call's `maxHeldBytes` option sets on what the call holds at once: the smaller of the option and the document's own cap, `LoadOptions.maxHeldBytes`, or undefined when both are unbounded, the option absent or `null` (CWE-770).
 * A value that is not a non-negative safe integer throws InvalidArgumentError naming `caller`, as processedBytesCap does; a call that refuses a `null` limit checks the option itself first.
 */
export const heldBytesCap = (caller: string, options: { readonly maxHeldBytes?: number }, parts: DocumentInternals): number | undefined => {
  // As processedBytesCap reads them, options that are neither an object nor a function are left to the call's own checks, and null reads as absent.
  const given: unknown = options;
  const own = (typeof given === 'object' || typeof given === 'function') && given !== null && 'maxHeldBytes' in given ? given.maxHeldBytes : undefined;
  if (own !== undefined && own !== null && (typeof own !== 'number' || !Number.isSafeInteger(own) || own < 0)) {
    throw new InvalidArgumentError(`${caller}: maxHeldBytes ${shownValue(own)} is not a non-negative safe integer`);
  }
  const bound = Math.min(typeof own === 'number' ? own : Number.POSITIVE_INFINITY, parts.maxHeldBytes);
  return bound === Number.POSITIVE_INFINITY ? undefined : bound;
};
