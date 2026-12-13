import type { PdfDictionaryEntries } from './pdfDictionaryEntries.ts';
import type { PdfObject as HeldPdfObject, PdfDirectObject, ReadonlyPdfDictionary, ReadonlyPdfDirectObject } from './pdfObject.ts';
import type { SegmentedStreamBytes } from './streamBytes.ts';

import { isSourceStreamBytes, memoryStreamBytes } from './streamBytes.ts';

// The types the public interface hands out and takes, whose stream data is always in memory; the library's own types of the same names can also hold data still in a source read in pages.

/** The bytes of one stream, in a single array or in ordered spans. */
export type StreamBytes<Backing extends ArrayBufferLike = ArrayBufferLike> = Uint8Array<Backing> | SegmentedStreamBytes<Backing>;

/** A direct PDF value or an indirect stream with its dictionary and encoded bytes, as described in ISO 32000-1:2008, 7.3.8. */
export type PdfObject = PdfDirectObject | { kind: 'stream'; dictionary: PdfDictionaryEntries; data: StreamBytes };

/** A borrowed PDF object. Keep its values and byte arrays unchanged and their buffers attached. */
export type ReadonlyPdfObject = ReadonlyPdfDirectObject | { readonly kind: 'stream'; readonly dictionary: ReadonlyPdfDictionary; readonly data: StreamBytes };

/** A borrowed PDF object read without stream data: a stream gives its dictionary alone (ISO 32000-1:2008, 7.3.8.1). Keep its values and byte arrays unchanged and their buffers attached. */
export type ReadonlyPdfObjectWithoutData = ReadonlyPdfDirectObject | { readonly kind: 'stream'; readonly dictionary: ReadonlyPdfDictionary };

type HeldStream = Extract<HeldPdfObject, { kind: 'stream' }>;

const isInMemory = (value: HeldStream): value is Extract<PdfObject, { kind: 'stream' }> => !isSourceStreamBytes(value.data);

/** The object itself when its data is in memory, or else a stream holding its data read into memory, as a segment array of pages would hold it. */
export const inMemory = (value: HeldPdfObject): PdfObject => {
  if (value.kind !== 'stream' || isInMemory(value)) {
    return value;
  }
  return { ...value, data: memoryStreamBytes(value.data) };
};
