import type { PdfObject } from '../object/pdfObject.ts';

import { pdfName } from '../object/pdfObject.ts';

/** The keys of the appearances in an annotation's AP entry, normal, rollover and down (ISO 32000-1:2008, 12.5.5, Table 168). */
export const APPEARANCE_STATES: ReadonlyArray<Uint8Array> = ['N', 'R', 'D'].map(state => pdfName(state).bytes);

export interface AnnotationFlags {
  readonly hidden: boolean;
  readonly print: boolean;
  readonly noView: boolean;
  /** Whether the annotation prints: Print set and Hidden clear. */
  readonly printable: boolean;
}

/**
 * Reads an annotation's F entry; an absent or non-integer value reads as 0, all flags clear, and a negative integer as its 32-bit two's complement, which the bitwise operators take of any integer.
 * ISO 32000-1:2008, 12.5.3: "Bit positions within the flag word shall be numbered from low-order to high-order, with the lowest-order bit numbered 1."
 * Table 165: bit 2 Hidden, "If set, do not display or print the annotation", bit 3 Print, "If set, print the annotation when the page is printed. If clear, never print the annotation", and bit 6 NoView, "If set, do not display the annotation on the screen or allow it to interact with the user".
 */
export const annotationFlags = (value?: PdfObject): AnnotationFlags => {
  const flags = value?.kind === 'integer' ? value.value : 0;
  const hidden = (flags & 0b10) !== 0;
  const print = (flags & 0b100) !== 0;
  return { hidden, print, noView: (flags & 0b10_0000) !== 0, printable: print && !hidden };
};
