import type { DocumentInternals } from '../document/documentInternals.ts';
import type { PdfDirectObject } from '../object/pdfObject.ts';

import { numbersOf } from '../object/objectValues.ts';

/** The integer that `value` is or refers to (ISO 32000-1:2008, 7.3.10: any object may be an indirect one), or undefined for anything else. */
export const integerIn = (internals: DocumentInternals, value: PdfDirectObject | undefined): number | undefined => {
  const found = internals.objects.deref(value);
  return found?.kind === 'integer' && Number.isSafeInteger(found.value) ? found.value : undefined;
};

/** The numbers of the array that `value` is or refers to, whose items may be references too, when it holds `count` items and each is a number, or undefined; an array of another length is not read. */
export const numbersIn = (internals: DocumentInternals, value: PdfDirectObject | undefined, count: number): Array<number> | undefined => {
  const array = internals.objects.deref(value);
  return array?.kind === 'array' && array.items.length === count ? numbersOf(internals, array) : undefined;
};

/** The functions of the Function entry `value` of a shading when it is an array or refers to one (ISO 32000-1:2008, 8.7.4.5.2, Table 79), or undefined for a single function. */
export const functionItems = (internals: DocumentInternals, value: PdfDirectObject): ReadonlyArray<PdfDirectObject> | undefined => {
  const found = internals.objects.deref(value);
  return found?.kind === 'array' ? found.items : undefined;
};
