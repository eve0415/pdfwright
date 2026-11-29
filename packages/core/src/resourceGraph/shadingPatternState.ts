import type { PdfDirectObject, PdfObject } from '../object/pdfObject.ts';

import { pdfName } from '../object/pdfObject.ts';

const PATTERN_TYPE = pdfName('PatternType').bytes;
const EXT_G_STATE = pdfName('ExtGState').bytes;

/** ISO 32000-1:2008, 8.7.4.1, Table 76: a Type 2 pattern dictionary may hold its own ExtGState. */
export const shadingPatternState = (
  pattern: PdfObject | undefined,
  read: (value: PdfDirectObject | undefined) => PdfObject | undefined,
): PdfDirectObject | undefined => {
  if (pattern?.kind !== 'dictionary') {
    return undefined;
  }
  const state = pattern.entries.get(EXT_G_STATE);
  if (state === undefined) {
    return undefined;
  }
  const type = read(pattern.entries.get(PATTERN_TYPE));
  return type?.kind === 'integer' && type.value === 2 ? state : undefined;
};
