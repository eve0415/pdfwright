import type { PdfDirectObject, PdfObject } from '../object/pdfObject.ts';

import { latin1, referenceKey } from '../object/objectValues.ts';
import { currentMeter } from '../operation/operation.ts';

/** What `read` makes of the object a value resolves to through `deref`, read once for each object however many references name it, so that its result is held once too. A direct value is read each time it is given. */
export const oncePerObject = <Result>(
  deref: (value: PdfDirectObject | undefined) => PdfObject | undefined,
  read: (object: PdfObject | undefined) => Result,
): ((value: PdfDirectObject | undefined) => Result) => {
  const results = new Map<string, { readonly result: Result }>();
  return value => {
    if (value?.kind !== 'reference') {
      return read(value);
    }
    const key = referenceKey(value);
    let known = results.get(key);
    if (known === undefined) {
      known = { result: read(deref(value)) };
      results.set(key, known);
    }
    return known.result;
  };
};

/** The text of a name, its bytes charged, or undefined for any other object. */
export const chargedNameText = (object: PdfObject | undefined): string | undefined => {
  if (object?.kind !== 'name') {
    return undefined;
  }
  currentMeter().charge(object.bytes.length);
  return latin1(object.bytes);
};
