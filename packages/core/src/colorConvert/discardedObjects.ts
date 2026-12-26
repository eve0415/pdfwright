import type { DocumentInternals } from '../document/documentInternals.ts';
import type { LoadedDocument } from '../document/loadDocument.ts';
import type { PdfDirectObject, PdfReference } from '../object/pdfObject.ts';

import { pdfFunctionReferences } from '../function/pdfFunction.ts';
import { referenceKey } from '../object/objectValues.ts';
import { reachableObjects } from '../resourceGraph/reachableObjects.ts';

/** The indirect objects of a function graph that conversion replaces, including the children of an indirect Functions array; deleteDiscarded keeps any still in use. */
export const discardedFunctionObjects = (internals: DocumentInternals, functionValue: PdfDirectObject): Array<PdfReference> =>
  pdfFunctionReferences(functionValue, value => internals.objects.deref(value) ?? { kind: 'null' });

/** The objects that the passes of each conversion in progress replaced, by `referenceKey`. */
const deferred = new WeakMap<DocumentInternals, Map<string, PdfReference>>();

const deleteUnreachable = (document: LoadedDocument, internals: DocumentInternals, discarded: Iterable<PdfReference>): void => {
  const remaining = reachableObjects(internals).objects;
  const seen = new Set<number>();
  for (const reference of discarded) {
    const number = reference.objectNumber;
    if (seen.has(number) || remaining.has(number)) {
      continue;
    }
    seen.add(number);
    if (internals.objects.generationOf(number) === reference.generation) {
      document.delete(reference);
    }
  }
};

/** Deletes replaced objects only after all new references are installed, keeping those still in use; inside `withDeferredDeletes`, once its passes have run. */
export const deleteDiscarded = (document: LoadedDocument, internals: DocumentInternals, discarded: ReadonlyArray<PdfReference>): void => {
  const waiting = deferred.get(internals);
  if (waiting === undefined) {
    if (discarded.length > 0) {
      deleteUnreachable(document, internals, discarded);
    }
    return;
  }
  for (const reference of discarded) {
    waiting.set(referenceKey(reference), reference);
  }
};

/** Runs the passes of one conversion, and then deletes what they replaced together, because telling which objects are still in use walks the whole document. */
export const withDeferredDeletes = <Result>(document: LoadedDocument, internals: DocumentInternals, run: () => Result): Result => {
  const waiting = new Map<string, PdfReference>();
  deferred.set(internals, waiting);
  let result: Result;
  try {
    result = run();
  } finally {
    deferred.delete(internals);
  }
  deleteDiscarded(document, internals, [...waiting.values()]);
  return result;
};
