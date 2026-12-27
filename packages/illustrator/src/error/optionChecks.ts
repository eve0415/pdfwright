import type { AffineMatrix } from '../geometry/transform.ts';
import type { LoadedDocument } from '@pdfwright/core';

import { InvalidArgumentError, createBudget } from '@pdfwright/core';

/** Throws the InvalidArgumentError with which `caller` refuses `argument`. */
export const refuseIn = (caller: string, argument: string, message: string): never => {
  throw new InvalidArgumentError(`${caller}: ${argument} ${message}`, undefined, argument);
};

/** A value as a refusal shows it, as the refusals of @pdfwright/core do: a string quoted, a number or boolean as it is written, and anything else but null by its type. */
export const shown = (value: unknown): string =>
  typeof value === 'string'
    ? JSON.stringify(value)
    : typeof value === 'number' || typeof value === 'boolean'
      ? String(value)
      : value === null
        ? 'null'
        : typeof value;

/** Refuses a value `caller` was given as its document that loadDocument did not return with InvalidArgumentError reason `document-handle`, as every function of @pdfwright/core that takes a loaded document does. */
export const requireLoaded = (document: LoadedDocument, caller: string): void => {
  try {
    createBudget([document]);
  } catch (error: unknown) {
    if (error instanceof InvalidArgumentError && error.reason === 'document-handle') {
      throw new InvalidArgumentError(`${caller}: document is not a document loadDocument returned`, 'document-handle', 'document');
    }
    throw error;
  }
};

/** Refuses a page index that is not one of the document's pages with InvalidArgumentError reason `page-index`, naming `caller`. */
export const requirePageIndex = (document: LoadedDocument, pageIndex: unknown, caller: string): void => {
  if (typeof pageIndex !== 'number' || !Number.isSafeInteger(pageIndex) || pageIndex < 0 || pageIndex >= document.pageCount) {
    throw new InvalidArgumentError(
      `${caller}: page index ${shown(pageIndex)} is not a page of the document, which has ${String(document.pageCount)}`,
      'page-index',
      'pageIndex',
    );
  }
};

/** A limit given, or undefined; anything but a safe integer of `least` or more, null included, is refused with InvalidArgumentError reason `invalid-limit`, naming `caller` and `options.<name>`, as the functions of @pdfwright/core refuse theirs. */
export const limit = (value: unknown, name: string, caller: string, least: 0 | 1): number | undefined => {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < least) {
    throw new InvalidArgumentError(
      `${caller}: ${name} ${shown(value)} is not a ${least === 0 ? 'non-negative' : 'positive'} safe integer`,
      'invalid-limit',
      `options.${name}`,
    );
  }
  return value;
};

/** A matrix copied, with six finite entries and a finite determinant other than 0, so that one whose determinant overflows is refused as well; otherwise InvalidArgumentError naming `caller` and `argument`. */
export const matrixOf = (value: unknown, argument: string, caller: string): AffineMatrix => {
  if (!Array.isArray(value) || value.length !== 6) {
    return refuseIn(caller, argument, 'must be an array of six numbers');
  }
  const entries: ReadonlyArray<unknown> = value;
  const [a, b, c, d, e, f] = entries.map(entry => (typeof entry === 'number' && Number.isFinite(entry) ? entry : Number.NaN));
  if (
    a === undefined ||
    b === undefined ||
    c === undefined ||
    d === undefined ||
    e === undefined ||
    f === undefined ||
    ![a, b, c, d, e, f].every(entry => Number.isFinite(entry))
  ) {
    return refuseIn(caller, argument, 'must be six finite numbers');
  }
  const determinant = a * d - b * c;
  if (!Number.isFinite(determinant) || determinant === 0) {
    return refuseIn(caller, argument, 'must have a finite determinant other than 0');
  }
  return [a, b, c, d, e, f];
};
