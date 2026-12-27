import type { PdfDirectObject } from '../object/pdfObject.ts';

import { ByteWriter } from '../bytes/byteWriter.ts';
import { latin1 } from '../object/objectValues.ts';
import { DEFAULT_WALK_LIMITS, ValueWalk } from '../object/valueWalk.ts';
import { currentMeter } from '../operation/operation.ts';
import { writeDirectWith } from '../serialize/serializeObject.ts';

/** The text of `value` as it is written in a file, with each number and name as it was read. */
export const asReadText = (value: PdfDirectObject): string => {
  const writer = new ByteWriter();
  writeDirectWith(writer, value, { kind: 'as-read', options: { fractionDigits: undefined } }, new ValueWalk('the value', DEFAULT_WALK_LIMITS));
  return latin1(writer.toUint8Array());
};

/**
 * The text of the value that gives a colour space or a shading its function, as it is written in a file: a reference, or the function's own dictionary or array.
 * While nothing is written, two values with one text are one function, so a pass can keep what it makes of a function by this text. The identity of a parsed dictionary does not serve for that: the document gives the Resources that several pages share as a new copy for each, and the passes before can have written each page its own.
 * Each byte of the text is charged, as a value is written out again for every page and name that reaches it (CWE-770).
 */
export const functionText = (value: PdfDirectObject): string => {
  const text = asReadText(value);
  currentMeter().charge(text.length);
  return text;
};
