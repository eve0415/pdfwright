import type { Length } from '../length/length.ts';
import type { PdfDictionaryEntries } from './pdfDictionaryEntries.ts';
import type { PdfDirectObject, PdfObject, PdfReference } from './pdfObject.ts';

import { allocateBytes } from '../error/allocation.ts';

import { nameIs } from './nameBytes.ts';

export type PdfStream = Extract<PdfObject, { kind: 'stream' }>;

/** What reads an object through the reference to it. */
export interface Dereferencer {
  readonly objects: { deref: (value: PdfDirectObject | undefined) => PdfObject | undefined };
}

const LATIN1_CHUNK = 4096;
// The longest text built a character at a time, which most names are no longer than: V8 copies concatenations up to this length, so the text is flat, in a fraction of the time the chunks take.
const LATIN1_SHORT = 12;

/** The bytes as text of one character each, byte n as U+00nn, so that different bytes always give different text. A TextDecoder labeled `latin1` or `ascii` does not: the WHATWG Encoding Standard makes both labels windows-1252, which reads 0x80 to 0x9F as other characters. */
export const latin1 = (bytes: Uint8Array): string => {
  if (bytes.length <= LATIN1_SHORT) {
    let text = '';
    for (const byte of bytes) {
      text += String.fromCharCode(byte);
    }
    return text;
  }
  // Longer text is joined from chunks rather than built a character at a time, so that the text is one flat string rather than a chain of one-character concatenations, which a runtime can keep at several times the text's size.
  const chunks: Array<string> = [];
  for (let start = 0; start < bytes.length; start += LATIN1_CHUNK) {
    chunks.push(String.fromCharCode(...bytes.subarray(start, start + LATIN1_CHUNK)));
  }
  return chunks.join('');
};

/** The bytes of a text of characters up to U+00FF, one each, such as a name `latin1` read: the inverse of `latin1`. */
export const latin1Bytes = (text: string): Uint8Array<ArrayBuffer> => {
  const bytes = allocateBytes(text.length, 'the bytes of a text');
  for (let index = 0; index < bytes.length; index++) {
    bytes[index] = text.charCodeAt(index);
  }
  return bytes;
};

/** The entries of a dictionary or of a stream's dictionary. */
export const dictionaryOf = (value: PdfObject | undefined): PdfDictionaryEntries | undefined => {
  if (value?.kind === 'dictionary') {
    return value.entries;
  }
  return value?.kind === 'stream' ? value.dictionary : undefined;
};

/** A dereferenced value, or undefined when it is null: ISO 32000-1:2008, 7.3.9 makes an entry whose value is null equivalent to an absent one, and 7.3.10 makes a reference to an undefined object a reference to null. */
export const presentValue = (value: PdfObject | undefined): Exclude<PdfObject, { readonly kind: 'null' }> | undefined =>
  value?.kind === 'null' ? undefined : value;

/** The text of a name, by `latin1`. */
export const nameOf = (value: PdfObject | undefined): string | undefined => (value?.kind === 'name' ? latin1(value.bytes) : undefined);

/** Whether a value is the name `text`, a name of ASCII characters. Unlike comparing `nameOf`, it builds no text from a name of any length. */
export const nameEquals = (value: PdfObject | undefined, text: string): boolean => value?.kind === 'name' && nameIs(value.bytes, text);

/** `12.0`, how font cache keys, the owners of direct fonts and the labels of content streams name an indirect object. */
export const dottedReferenceKey = ({ objectNumber, generation }: PdfReference): string => `${String(objectNumber)}.${String(generation)}`;

/** The key of an indirect object in a Map or Set, its object number and generation as `12 0`. */
export const referenceKey = ({ objectNumber, generation }: PdfReference): string => `${String(objectNumber)} ${String(generation)}`;

/** The reference a value is, or undefined for a value written directly or absent. */
export const referenceOf = (value: PdfObject | undefined): PdfReference | undefined => (value?.kind === 'reference' ? value : undefined);

/** `12 0 R`, as messages name an indirect object and as the subject of a warning about one. */
export const referenceLabel = (reference: PdfReference): string => `${referenceKey(reference)} R`;

/** The number a real holds: itself, or an exact length divided out to the nearest double, which is the value a parsed real holds. */
export const realNumber = (value: number | Length): number => (typeof value === 'number' ? value : Number(value.numerator) / Number(value.denominator));

/** An integer or real value as a number, a real by `realNumber`. */
export const numberOf = (value: PdfObject | undefined): number | undefined => {
  if (value?.kind === 'integer') {
    return value.value;
  }
  return value?.kind === 'real' ? realNumber(value.value) : undefined;
};

/** The numbers of an array, resolving references to its items, or undefined when it is not an array of numbers. Given `length`, the count the format fixes, an array of any other length gives undefined without any of its items being read. */
export const numbersOf = (source: Dereferencer, value: PdfDirectObject | undefined, length?: number): Array<number> | undefined => {
  const array = source.objects.deref(value);
  if (array?.kind !== 'array' || (length !== undefined && array.items.length !== length)) {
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
