import type { DocumentInternals } from '../document/documentInternals.ts';
import type { PdfObject } from '../object/pdfObject.ts';

import { ValidationError } from '../error/validationError.ts';
import { decodedData } from '../filter/readStream.ts';

/** The function object `value` names, a stream given with its data decoded, for the function reader of a conversion; `noun` names the function in the error for a stream that cannot be decoded. A reference to a missing object is the null object (ISO 32000-1:2008, 7.3.10). */
export const decodedFunctionObject = (internals: DocumentInternals | undefined, value: PdfObject, noun: string): PdfObject => {
  if (internals === undefined) {
    throw new ValidationError('document internals are unavailable', 'color-space');
  }
  const object = value.kind === 'stream' ? value : (internals.objects.deref(value) ?? { kind: 'null' });
  if (object.kind !== 'stream') {
    return object;
  }
  const data = decodedData(internals, object);
  if (typeof data === 'string') {
    throw new ValidationError(`${noun} cannot be decoded: ${data}`, 'color-space');
  }
  return { kind: 'stream', dictionary: object.dictionary, data };
};
