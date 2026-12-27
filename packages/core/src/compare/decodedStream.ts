import type { DocumentInternals } from '../document/documentInternals.ts';
import type { DecodeContext, StreamFilter } from '../filter/decodeStream.ts';
import type { PdfStream } from '../object/objectValues.ts';
import type { PdfObject } from '../object/pdfObject.ts';
import type { StreamBytes } from '../object/streamBytes.ts';

import { isUnreadableObject } from '../document/unreadableObject.ts';
import { UnsupportedFeatureError } from '../error/unsupportedFeatureError.ts';
import { decodeStreamBytes, decodeToImageFilter } from '../filter/decodeStream.ts';
import { currentMeter } from '../operation/operation.ts';

const ignore = (): void => {
  // Decoding for comparison reports nothing; the documents' own warnings were given when they were loaded.
};

export type Decoded = { readonly ok: true; readonly bytes: StreamBytes } | { readonly ok: false; readonly reason: string };

const decodeContext = (document: DocumentInternals): DecodeContext => ({
  maxDecodedBytes: document.maxDecodedBytes,
  meter: currentMeter(),
  warn: ignore,
  deref: value => document.objects.deref(value),
});

// What `decode` gives, or why the data cannot be decoded; resource limits other than stream resolution depth propagate.
const decoded = <Result>(decode: () => Result): (Result & { readonly ok: true }) | Extract<Decoded, { ok: false }> => {
  try {
    return { ok: true, ...decode() };
  } catch (error: unknown) {
    if (isUnreadableObject(error) || error instanceof UnsupportedFeatureError) {
      return { ok: false, reason: error.message };
    }
    throw error;
  }
};

/** Decodes a stream for comparison; data that cannot be decoded is reported rather than skipped, and resource limits other than stream resolution depth propagate. */
export const decodeForComparison = (document: DocumentInternals, stream: PdfObject | undefined): Decoded =>
  stream?.kind === 'stream' ? decoded(() => ({ bytes: decodeStreamBytes(stream, decodeContext(document)) })) : { ok: false, reason: 'not a stream' };

/** Decodes a stream as `decodeForComparison`, up to its first image filter such as DCTDecode, which this library does not decode for comparison, with the filters from that one on. */
export const decodeToImageData = (
  document: DocumentInternals,
  stream: PdfStream,
): { readonly ok: true; readonly data: StreamBytes; readonly remainingFilters: ReadonlyArray<StreamFilter> } | Extract<Decoded, { ok: false }> =>
  decoded(() => decodeToImageFilter(stream, decodeContext(document)));
