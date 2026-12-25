import type { PdfDictionaryEntries } from './pdfDictionaryEntries.ts';
import type { PdfDirectObject, PdfObject } from './pdfObject.ts';

export type PdfStream = Extract<PdfObject, { kind: 'stream' }>;

/** What reads an object through the reference to it. */
export interface Dereferencer {
  readonly objects: { deref: (value: PdfDirectObject | undefined) => PdfObject | undefined };
}

const LATIN1_CHUNK = 4096;

export const latin1 = (bytes: Uint8Array): string => {
  // Built from chunks rather than a character at a time, so that a short text is one flat string rather than a chain of one-character concatenations, which a runtime can keep at several times the text's size.
  let text = '';
  for (let start = 0; start < bytes.length; start += LATIN1_CHUNK) {
    text += String.fromCharCode(...bytes.subarray(start, start + LATIN1_CHUNK));
  }
  return text;
};

export const dictionaryOf = (value: PdfObject | undefined): PdfDictionaryEntries | undefined => {
  if (value?.kind === 'dictionary') {
    return value.entries;
  }
  return value?.kind === 'stream' ? value.dictionary : undefined;
};

export const nameOf = (value: PdfObject | undefined): string | undefined => (value?.kind === 'name' ? latin1(value.bytes) : undefined);

/** An integer or real value as a number; a real a created document holds as an exact rational is divided out. */
export const numberOf = (value: PdfObject | undefined): number | undefined => {
  if (value?.kind === 'integer') {
    return value.value;
  }
  if (value?.kind !== 'real') {
    return undefined;
  }
  return typeof value.value === 'number' ? value.value : Number(value.value.numerator) / Number(value.value.denominator);
};

/** The numbers of an array, resolving references to its items, or undefined when it is not an array of numbers. */
export const numbersOf = (source: Dereferencer, value: PdfDirectObject | undefined): Array<number> | undefined => {
  const array = source.objects.deref(value);
  if (array?.kind !== 'array') {
    return undefined;
  }
  const numbers: Array<number> = [];
  for (const item of array.items) {
    const number = numberOf(source.objects.deref(item));
    if (number === undefined) {
      return undefined;
    }
    numbers.push(number);
  }
  return numbers;
};
