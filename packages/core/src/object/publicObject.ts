import type { PdfDictionaryEntries } from './pdfDictionaryEntries.ts';
import type { PdfObject as HeldPdfObject, PdfDirectObject, ReadonlyPdfDictionary, ReadonlyPdfDirectObject } from './pdfObject.ts';
import type { SegmentedStreamBytes } from './streamBytes.ts';

import { cloneObject } from './cloneObject.ts';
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

/**
 * A copy of a direct PDF value, such as an entry of a borrowed dictionary or an item of a borrowed array, that the caller owns and can change, typed as a `PdfDirectObject`, which a dictionary entry or an array item takes (ISO 32000-1:2008, 7.3.8.1).
 * The direct type applies where `ownedCopy` is called on the value: a function passed by name, as in `items.map(ownedCopy)`, takes the general signature, so `items.map(item => ownedCopy(item))` is the form that keeps `PdfDirectObject`.
 * It reads no document and charges no budget, so it works inside and outside an operation.
 * An array or dictionary that contains itself throws InvalidArgumentError `cyclic-object`, an array with a hole or an undefined item InvalidArgumentError `sparse-array`, and shared containers that expand past the copy limits ResourceLimitError `repeated-values`. A dictionary that is not a `PdfDictionaryEntries` has its names checked as `PdfDictionaryEntries.set` checks them, so a name that `entries()` of a dictionary read from a file yielded is kept as read and any other over 127 bytes or holding a zero byte throws InvalidArgumentError (ISO 32000-1:2008, 7.3.5 and Annex C, Table C.1). A copy of a name or string that the engine refuses to allocate throws ResourceLimitError `allocation-failed`.
 */
export function ownedCopy(value: ReadonlyPdfDirectObject): PdfDirectObject;
/**
 * A copy of a PDF object that the caller owns and can change, such as a value borrowed from `LoadedDocument.read`, to place in a dictionary or array of its own. Arrays, dictionaries, names and strings are copied. A stream's dictionary is copied and its data is shared, so leave the data's bytes unchanged and its buffers attached.
 * It reads no document and charges no budget, so it works inside and outside an operation.
 * An array or dictionary that contains itself throws InvalidArgumentError `cyclic-object`, an array with a hole or an undefined item InvalidArgumentError `sparse-array`, and shared containers that expand past the copy limits ResourceLimitError `repeated-values`. A dictionary that is not a `PdfDictionaryEntries` has its names checked as `PdfDictionaryEntries.set` checks them, so a name that `entries()` of a dictionary read from a file yielded is kept as read and any other over 127 bytes or holding a zero byte throws InvalidArgumentError (ISO 32000-1:2008, 7.3.5 and Annex C, Table C.1). A copy of a name or string that the engine refuses to allocate throws ResourceLimitError `allocation-failed`.
 */
export function ownedCopy(value: ReadonlyPdfObject): PdfObject;
export function ownedCopy(value: ReadonlyPdfObject): PdfObject {
  return cloneObject(value);
}
