import type { StopCheck } from '../error/workBudget.ts';
import type { EditedObjects } from './editedObjects.ts';
import type { LoadedDocument } from './loadDocument.ts';
import type { PageEntry } from './pageTree.ts';
import type { DocumentStructure, SaveBase } from './readStructure.ts';
import type { ResourceSharing } from './resourceSharing.ts';

import { InvalidArgumentError } from '../error/invalidArgumentError.ts';
import { isList, optionReader, readLimit } from '../error/optionReader.ts';
import { shownValue } from '../error/shownValue.ts';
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

/**
 * The internals of the document the public function `call` is given as its parameter `argument`; a value loadDocument did not return throws InvalidArgumentError `document-handle`.
 * The passes of `convertToCmyk`, the only code that leaves `call` out, read the internals again from the document it has checked.
 */
export const requireInternals = (document: LoadedDocument, call = 'convertToCmyk', argument = 'document'): DocumentInternals => {
  const parts = internals.get(document);
  if (parts === undefined) {
    throw new InvalidArgumentError(`${call}: ${argument} is not a document loadDocument returned`, 'document-handle', argument);
  }
  return parts;
};

/** The page `index` of `pages` that the public function `call` is given as its parameter or option `argument`; an index that is not a page's throws InvalidArgumentError `page-index`. */
export const requirePage = (pages: ReadonlyArray<PageEntry>, call: string, index: unknown, argument = 'pageIndex'): readonly [number, PageEntry] => {
  // A value that is not an integer is checked before it indexes the pages, which would convert it to a key.
  const entry = typeof index === 'number' && Number.isSafeInteger(index) ? pages[index] : undefined;
  if (typeof index !== 'number' || entry === undefined) {
    throw new InvalidArgumentError(
      `${call}: page index ${shownValue(index)} is not a page of the document, which has ${String(pages.length)}`,
      'page-index',
      argument,
    );
  }
  return [index, entry];
};

/** The page indexes the `pages` option of the inspection function `call` lists, in its order, or every page when it is absent; a value outside the type, as a caller without type checking can pass, is refused rather than iterated. */
export const pageIndexes = (pages: ReadonlyArray<PageEntry>, call: string, value: unknown): Array<number> => {
  if (value === undefined) {
    return [...pages.keys()];
  }
  if (!isList(value)) {
    throw optionReader(call, 'inspect-options').refused('pages', value, 'an array of page indexes');
  }
  return Array.from(value, index => requirePage(pages, call, index, 'options.pages')[0]);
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
 * The cap an inspection call's `maxProcessedBytes` option sets on the bytes the call processes, or undefined when the option is absent.
 * It is read before the call starts, since the cap bounds the whole call, so it is also what refuses options that are not an object.
 */
export const processedBytesCap = (call: string, options: { readonly maxProcessedBytes?: number }): number | undefined => {
  optionReader(call, 'inspect-options').object(options);
  return readLimit(call, 'maxProcessedBytes', options.maxProcessedBytes);
};

/** The bound a call's `maxHeldBytes` option sets on what the call holds at once: the smaller of the option and the document's own cap, `LoadOptions.maxHeldBytes`, or undefined when both are unbounded (CWE-770). */
export const heldBytesCap = (
  call: string,
  options: { readonly maxHeldBytes?: number | undefined },
  parts: Pick<DocumentInternals, 'maxHeldBytes'>,
): number | undefined => {
  const bound = Math.min(readLimit(call, 'maxHeldBytes', options.maxHeldBytes) ?? Number.POSITIVE_INFINITY, parts.maxHeldBytes);
  return bound === Number.POSITIVE_INFINITY ? undefined : bound;
};
