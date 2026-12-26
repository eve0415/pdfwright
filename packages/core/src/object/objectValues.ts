import type { PdfDictionaryEntries } from './pdfDictionaryEntries.ts';
import type { PdfDirectObject, PdfObject, PdfReference } from './pdfObject.ts';

import { nameIs } from './nameBytes.ts';

export type PdfStream = Extract<PdfObject, { kind: 'stream' }>;

/** What reads an object through the reference to it. */
export interface Dereferencer {
  readonly objects: { deref: (value: PdfDirectObject | undefined) => PdfObject | undefined };
}

const LATIN1_CHUNK = 4096;

/** The bytes as text of one character each, byte n as U+00nn, so that different bytes always give different text. A TextDecoder labeled `latin1` or `ascii` does not: the WHATWG Encoding Standard makes both labels windows-1252, which reads 0x80 to 0x9F as other characters. */
export const latin1 = (bytes: Uint8Array): string => {
  // Joined from chunks rather than built a character at a time, so that the text is one flat string rather than a chain of one-character concatenations, which a runtime can keep at several times the text's size.
  const chunks: Array<string> = [];
  for (let start = 0; start < bytes.length; start += LATIN1_CHUNK) {
    chunks.push(String.fromCharCode(...bytes.subarray(start, start + LATIN1_CHUNK)));
  }
  return chunks.join('');
};

/** The entries of a dictionary or of a stream's dictionary. */
export const dictionaryOf = (value: PdfObject | undefined): PdfDictionaryEntries | undefined => {
  if (value?.kind === 'dictionary') {
    return value.entries;
  }
  return value?.kind === 'stream' ? value.dictionary : undefined;
};

/** The text of a name, by `latin1`. */
export const nameOf = (value: PdfObject | undefined): string | undefined => (value?.kind === 'name' ? latin1(value.bytes) : undefined);

/** Whether a value is the name `text`, a name of ASCII characters. Unlike comparing `nameOf`, it builds no text from a name of any length. */
export const nameEquals = (value: PdfObject | undefined, text: string): boolean => value?.kind === 'name' && nameIs(value.bytes, text);

/** The key of an indirect object in a Map or Set, its object number and generation as `12 0`. */
export const referenceKey = ({ objectNumber, generation }: PdfReference): string => `${String(objectNumber)} ${String(generation)}`;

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

/** The first `count` items of the array `value`, or all of a shorter one, each a finite number, or undefined for a value that is not an array or where one of them is not; the items after them are not read, so that a longer array costs no more. */
export const leadingNumbersOf = (source: Dereferencer, value: PdfDirectObject | undefined, count: number): Array<number> | undefined => {
  const array = source.objects.deref(value);
  if (array?.kind !== 'array') {
    return undefined;
  }
  const numbers: Array<number> = [];
  for (const item of array.items.slice(0, count)) {
    const number = numberOf(source.objects.deref(item));
    if (number === undefined || !Number.isFinite(number)) {
      return undefined;
    }
    numbers.push(number);
  }
  return numbers;
};

/** An array of exactly `count` finite numbers, or undefined for any other value; one of another length is not read. */
export const finiteNumbersOf = (source: Dereferencer, value: PdfDirectObject | undefined, count: number): Array<number> | undefined => {
  const array = source.objects.deref(value);
  return array?.kind === 'array' && array.items.length === count ? leadingNumbersOf(source, array, count) : undefined;
};
