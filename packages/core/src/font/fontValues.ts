import type { DocumentInternals } from '../document/documentInternals.ts';
import type { EditedObjects } from '../document/editedObjects.ts';
import type { HeldCount } from '../error/heldCount.ts';
import type { WorkMeter } from '../error/workBudget.ts';
import type { DecodeContext } from '../filter/decodeStream.ts';
import type { PdfDictionaryEntries } from '../object/pdfDictionaryEntries.ts';
import type { PdfDirectObject, PdfObject } from '../object/pdfObject.ts';
import type { StreamBytes } from '../object/streamBytes.ts';

import { ParseError } from '../error/parseError.ts';
import { UnsupportedFeatureError } from '../error/unsupportedFeatureError.ts';
import { decodeStream, decodeStreamBytes } from '../filter/decodeStream.ts';
import { currentMeter } from '../operation/operation.ts';

export type PdfStream = Extract<PdfObject, { kind: 'stream' }>;

/** What font reading needs of a document's objects: the reads of objects, the store they are parsed from and the object revision. */
export type FontObjects = Pick<EditedObjects, 'deref' | 'store' | 'objectRevision'>;

/** What font reading needs from a document: its objects and its limits. */
export type FontSource = Pick<DocumentInternals, 'maxDecodedBytes' | 'maxNesting'> & { readonly objects: FontObjects };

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
export const numbersOf = (source: FontSource, value: PdfDirectObject | undefined): Array<number> | undefined => {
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

// ISO 32000-1:2008, 9.6.4: the name of a font subset "shall begin with a tag followed by a plus sign (+). The tag shall consist of exactly six uppercase letters".
export const withoutSubsetTag = (name: string): string => (/^[A-Z]{6}\+/u.test(name) ? name.slice(7) : name);

const decode = <Data extends StreamBytes>(
  source: FontSource,
  stream: PdfStream,
  decoder: (value: PdfStream, context: DecodeContext) => Data,
  meter: WorkMeter = currentMeter(),
  held?: HeldCount,
): Data | ParseError | UnsupportedFeatureError => {
  try {
    return decoder(stream, {
      maxDecodedBytes: source.maxDecodedBytes,
      joinIdentity: source.objects.store.joinStream,
      meter,
      warn: (): void => {
        // Flate trailer warnings leave the decoded data usable; the reader of the data reports what it lacks.
      },
      deref: value => source.objects.deref(value),
      held,
    });
  } catch (error) {
    if (error instanceof ParseError || error instanceof UnsupportedFeatureError) {
      return error;
    }
    throw error;
  }
};

const messageOf = <Data extends StreamBytes>(data: Data | ParseError | UnsupportedFeatureError): Data | string =>
  data instanceof ParseError || data instanceof UnsupportedFeatureError ? data.message : data;

/**
 * A stream's decoded data, or the reason it cannot be decoded; decoded data past `maxDecodedBytes` throws ResourceLimitError.
 * Given `held`, the decode takes through it what DecodeContext `held` takes, each buffer before it is allocated, and leaves the decoded data taken; what a decode that throws or cannot be read took stays taken too, for the caller to give back.
 */
export const decodedData = (source: FontSource, stream: PdfStream, held?: HeldCount): Uint8Array | string =>
  messageOf(decode(source, stream, decodeStream, undefined, held));

/** A stream's decoded data as decodedData decodes it, `held` included, or the error that stopped the decoding, for a reader that reports the error's reason; decoded data past `maxDecodedBytes` throws ResourceLimitError. */
export const decodedDataOrError = (source: FontSource, stream: PdfStream, held?: HeldCount): Uint8Array | ParseError | UnsupportedFeatureError =>
  decode(source, stream, decodeStream, undefined, held);

/** Decoded bytes for readers that can read an unfiltered stream directly from its spans; `meter`, the operation's by default, is charged the raw data and each filter's output, and the objects Filter and DecodeParms name are read under the operation's. */
export const decodedBytes = (source: FontSource, stream: PdfStream, meter?: WorkMeter): StreamBytes | string =>
  messageOf(decode(source, stream, decodeStreamBytes, meter));

/** Decoded bytes as decodedBytes reads them, or the error that stopped the decoding, for a reader that reports the error's reason. */
export const decodedBytesOrError = (source: FontSource, stream: PdfStream, meter?: WorkMeter): StreamBytes | ParseError | UnsupportedFeatureError =>
  decode(source, stream, decodeStreamBytes, meter);
