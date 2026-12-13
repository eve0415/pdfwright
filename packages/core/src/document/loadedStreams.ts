import type { WorkMeter } from '../error/workBudget.ts';
import type { DecodeContext, StreamFilter } from '../filter/decodeStream.ts';
import type { PdfDictionaryEntries } from '../object/pdfDictionaryEntries.ts';
import type { PdfDirectObject, PdfObject, PdfReference } from '../object/pdfObject.ts';
import type { ReadonlyPdfObject } from '../object/publicObject.ts';
import type { MemoryStreamBytes } from '../object/streamBytes.ts';
import type { LoadWarning } from '../parse/loadWarning.ts';
import type { CallbackResult } from './deferredResult.ts';
import type { EditedObjects } from './editedObjects.ts';

import { InvalidArgumentError } from '../error/invalidArgumentError.ts';
import { ResourceLimitError } from '../error/resourceLimitError.ts';
import { UnsupportedFeatureError } from '../error/unsupportedFeatureError.ts';
import { decodeOwnedStream, readStreamFilters } from '../filter/decodeStream.ts';
import { cloneDictionary } from '../object/cloneObject.ts';
import { pdfName } from '../object/pdfObject.ts';
import { inMemory } from '../object/publicObject.ts';
import { chargeSourceCopy, memoryStreamBytes, streamSpans } from '../object/streamBytes.ts';

import { absorbRejection, deferred } from './deferredResult.ts';
import { currentMeter } from './operation.ts';

/** Options for a decoded stream read. An invalid value throws InvalidArgumentError with reason `stream-options`. */
export interface DecodeStreamOptions {
  /**
   * Largest output of any filter and of the result, in bytes. Defaults to the document's maxDecodedBytes. Past it, the read throws ResourceLimitError with reason `max-decoded-bytes`.
   * For PNG predictors, the limit counts samples after removing row tags. The intermediate Flate or LZW output is capped separately at the sample limit plus the possible row tags, and both stages count against maxProcessedBytes.
   * The operation's maxProcessedBytes budget still applies. The read can allocate buffers up to the requested limit, plus space for row tags and decoder work.
   */
  readonly maxDecodedBytes?: number;
  /** Largest sum of bytes produced by the filters and predictors that run, without a separate allowance for row tags. Defaults to no additional limit. Past it, the read throws ResourceLimitError with reason `max-filter-output-bytes`. The operation's maxProcessedBytes still applies and takes precedence when the remaining budgets are equal. */
  readonly maxFilterOutputBytes?: number;
  /**
   * 'refuse', the default, throws on an image filter. 'stop' returns the bytes before the first image filter and lists that filter and the rest of the chain with copies of their decode parameters.
   * Before applying a filter, 'stop' checks the whole chain using the same checks on both sides of the image filter.
   * Malformed filter entries, malformed byte-decoder parameters and Crypt outside the first position throw ParseError with reason `stream-filter`.
   * Unknown filters and unsupported predictors throw UnsupportedFeatureError with reason `stream-filter`. A first-position Crypt that needs decryption throws UnsupportedFeatureError with reason `crypt-filter`.
   */
  readonly imageFilters?: 'refuse' | 'stop';
  /**
   * Called before the read follows each indirect reference after the stream itself, cache hits included: F, then Filter and its items, then DecodeParms and its items, then the decoder values of the filters the read reaches, which are Predictor, Colors, BitsPerComponent, Columns and EarlyChange (ISO 32000-1:2008, 7.4.4.3, Table 8) and the Crypt filter's Name (7.4.10, Table 14).
   * 'refuse' reads decoder values up to the first filter it refuses, and 'stop' also reads those of the byte filters after the first image filter. A reference that appears several times is reported each time it is followed.
   * `reference` is a fresh copy, and `read` returns the object the decode resolves, resolving it at most once: a later call returns the same object or throws the same error. When the callback throws or returns a deferred result before calling `read`, `read` resolves nothing and throws the error the decode throws. The object is borrowed from the document: leave it, its contents and its byte arrays unchanged, since a change can reach this decode and later reads of the document. An edit of the document from the callback is not refused, and one made while the decode runs can leave it inconsistent. From a RandomAccessSource, the data `read` gives of a stream across pages is read into new arrays without charging that copy, unlike `read` of the document, so that a callback that calls `read` charges the decode as one that does not; a first call after the decode returns reads it in an operation of its own, as `read` of the document does.
   * Not reported: an indirect Length, which is read with the stream, and the objects that the generated data of an image `convertToCmyk` converted is produced from. Neither followed nor reported: an image filter's own parameters, JBIG2Decode's JBIG2Globals among them, and any key the read does not use. The parameter dictionaries in `remainingFilters` keep their references unresolved, those whose decoder values 'stop' followed included.
   * A throw refuses the read before any filter runs and propagates unchanged. The callback is synchronous: a result whose work runs when it is consumed, such as the promise of an async callback, a thenable, an iterator or an async iterable, throws InvalidArgumentError with reason `read-observer-callback`.
   */
  readonly onIndirectRead?: (reference: Readonly<PdfReference>, read: () => ReadonlyPdfObject) => void;
}

/** A stream's data after decoding, the bytes produced by its filters, the filters still to apply, and any warnings from the decoders. */
export interface DecodedStream {
  /** The caller's own array, which can be changed without affecting the document or another read. */
  readonly data: Uint8Array<ArrayBuffer>;
  /** The total bytes produced by the filters and predictors that ran, including predictor input and row tags. Raw input and bytes passed through unchanged by Identity Crypt are excluded. */
  readonly filterOutputBytes: number;
  /** Empty unless the read stopped at an image filter. The decode parameters are copies. */
  readonly remainingFilters: ReadonlyArray<StreamFilter>;
  /** Damage the decoders repaired, such as a Flate checksum mismatch. These warnings are local to the read. */
  readonly warnings: ReadonlyArray<LoadWarning>;
}

/** A copy of a stream's dictionary, the encoded bytes it holds and copies of its filters' decode parameters. */
export interface EncodedStream {
  /** A copy of the stream dictionary as written, including any edits. Its Length entry can differ from data.byteLength. */
  readonly dictionary: PdfDictionaryEntries;
  /**
   * The encoded bytes, as one array or as ordered views of the input segments. Edited data may share its arrays with the document. Generated streams return fresh bytes.
   * An appended prepared image shares its arrays with later saves and every document that attaches the same source.
   * Do not change the arrays or transfer their buffers. A later save that reaches a detached span throws InvalidArgumentError with reason `detached-input`.
   */
  readonly data: MemoryStreamBytes;
  /** The full filter names in decoding order, paired with copies of their decode parameter dictionaries. */
  readonly filters: ReadonlyArray<StreamFilter>;
}

type PdfStream = Extract<PdfObject, { kind: 'stream' }>;

// Charges output to the stream and the operation, keeping the operation's error when its remaining budget is smaller or equal.
export class FilterOutputMeter implements WorkMeter {
  used = 0;
  private readonly limit: number;
  private readonly operation: WorkMeter;

  constructor(limit: number, operation: WorkMeter) {
    this.limit = limit;
    this.operation = operation;
  }

  get remaining(): number {
    return Math.min(this.limit - this.used, this.operation.remaining);
  }

  charge(bytes: number): void {
    const remaining = this.limit - this.used;
    if (bytes > remaining && remaining < this.operation.remaining) {
      this.exceeded();
    }
    this.operation.charge(bytes);
    this.used += bytes;
  }

  refuse(): never {
    if (this.limit - this.used < this.operation.remaining) {
      this.exceeded();
    }
    return this.operation.refuse();
  }

  poll(): void {
    this.operation.poll();
  }

  pollWhenDue(pending?: number): void {
    this.operation.pollWhenDue(pending);
  }

  private exceeded(): never {
    throw new ResourceLimitError('max-filter-output-bytes', `stream filters produce more than maxFilterOutputBytes (${String(this.limit)} bytes)`);
  }
}

const EXTERNAL_FILE = pdfName('F').bytes;

export type Follow = (value: PdfDirectObject | undefined) => PdfObject | undefined;

type IndirectReadObserver = (reference: Readonly<PdfReference>, read: () => ReadonlyPdfObject) => CallbackResult;

/** Whether `value` can be an `onIndirectRead` callback. The callback is declared to return nothing, which an async function satisfies, so the read checks whatever it returns. */
export const isIndirectReadObserver = (value: unknown): value is IndirectReadObserver => typeof value === 'function';

type ReadOutcome = { readonly ok: true; readonly object: PdfObject } | { readonly ok: false; readonly error: unknown };

/** Gives a resolved object as a callback reads it, with its data in memory; the document's copy enters an operation on the document, so that a `read` kept past the call still reads a paged source. */
export type ShowObject = (object: PdfObject) => ReadonlyPdfObject;

/** Follows a reference one step through `resolve`, after telling `observe` about it with a `read` that resolves it at most once, keeping a thrown error as well as an object, and gives the object through `show`. */
export const observedFollow =
  (resolve: (reference: PdfReference) => PdfObject, observe: IndirectReadObserver, show: ShowObject): Follow =>
  value => {
    if (value?.kind !== 'reference') {
      return value;
    }
    const { objectNumber, generation } = value;
    let outcome: ReadOutcome | undefined;
    const read = (): PdfObject => {
      if (outcome === undefined) {
        try {
          outcome = { ok: true, object: resolve(value) };
        } catch (error: unknown) {
          outcome = { ok: false, error };
        }
      }
      if (!outcome.ok) {
        throw outcome.error;
      }
      return outcome.object;
    };
    // A follow that ends without `read` having run settles it with the error the follow ends with, so a kept `read` never resolves outside the decode.
    const end = (error: unknown): never => {
      outcome ??= { ok: false, error };
      throw error;
    };
    // The callback is given the object with its data in memory, read once, as `read` of the document gives it; the decode follows the object itself.
    let shown: ReadonlyPdfObject | undefined;
    const readShown = (): ReadonlyPdfObject => (shown ??= show(read()));
    let later: 'thenable' | 'iterator' | undefined;
    try {
      const result = observe({ kind: 'reference', objectNumber, generation }, readShown);
      later = deferred(result);
      absorbRejection(result);
    } catch (error: unknown) {
      return end(error);
    }
    if (later !== undefined) {
      return end(
        new InvalidArgumentError(
          `onIndirectRead returned ${later === 'thenable' ? 'a promise or other thenable' : 'an iterator'}, whose work runs after the read it was asked about; the callback must refuse a read by throwing before it returns`,
          'read-observer-callback',
        ),
      );
    }
    return read();
  };

/** The stream a reference names, refused with InvalidArgumentError `not-a-stream` when it names another kind of object and with UnsupportedFeatureError `external-stream` when its data is in an external file. */
export const resolveStream = (objects: EditedObjects, reference: PdfReference, follow: Follow = value => objects.deref(value)): PdfStream => {
  const value = objects.resolve(reference.objectNumber, reference.generation);
  if (value.kind !== 'stream') {
    throw new InvalidArgumentError('the reference must name a stream', 'not-a-stream');
  }
  // ISO 32000-1:2008, 7.3.8.2, Table 5: F names an external file and the bytes between stream and endstream are ignored.
  // ISO 32000-1:2008, 7.3.9 and 7.3.10: null is equivalent to an omitted entry, including through an indirect reference.
  const file = follow(value.dictionary.get(EXTERNAL_FILE));
  if (file !== undefined && file.kind !== 'null') {
    throw new UnsupportedFeatureError('reading an external-file stream is not supported', 'external-stream');
  }
  return value;
};

export const readEncodedStream = (objects: EditedObjects, reference: PdfReference): EncodedStream => {
  const stream = objects.materializeStream(reference.objectNumber, resolveStream(objects, reference));
  const filters = readStreamFilters(stream, value => objects.deref(value));
  // CWE-770: the copy of data across a paged source's pages is charged before it is allocated.
  chargeSourceCopy(stream.data, currentMeter());
  const data = memoryStreamBytes(stream.data);
  streamSpans(data);
  return { dictionary: cloneDictionary(stream.dictionary), data, filters };
};

export const readDecodedStream = (
  objects: EditedObjects,
  reference: PdfReference,
  defaultLimit: number,
  options: unknown = {},
  show: ShowObject = inMemory,
): DecodedStream => {
  if (options === null || typeof options !== 'object') {
    throw new InvalidArgumentError('stream decode options must be an object', 'stream-options');
  }
  const byteLimit = 'maxDecodedBytes' in options ? options.maxDecodedBytes : undefined;
  const filterLimit = 'maxFilterOutputBytes' in options ? options.maxFilterOutputBytes : undefined;
  const imagePolicy = 'imageFilters' in options ? options.imageFilters : undefined;
  const observer = 'onIndirectRead' in options ? options.onIndirectRead : undefined;
  const maxDecodedBytes = byteLimit === undefined ? defaultLimit : byteLimit;
  const imageFilters = imagePolicy === undefined ? 'refuse' : imagePolicy;
  if (typeof maxDecodedBytes !== 'number' || !Number.isSafeInteger(maxDecodedBytes) || maxDecodedBytes < 0) {
    throw new InvalidArgumentError('maxDecodedBytes must be a non-negative integer', 'stream-options');
  }
  if (filterLimit !== undefined && (typeof filterLimit !== 'number' || !Number.isSafeInteger(filterLimit) || filterLimit < 0)) {
    throw new InvalidArgumentError('maxFilterOutputBytes must be a non-negative safe integer', 'stream-options');
  }
  if (imageFilters !== 'refuse' && imageFilters !== 'stop') {
    throw new InvalidArgumentError("imageFilters must be 'refuse' or 'stop'", 'stream-options');
  }
  if (observer !== undefined && !isIndirectReadObserver(observer)) {
    throw new InvalidArgumentError('onIndirectRead must be a function', 'stream-options');
  }
  const follow: Follow =
    observer === undefined
      ? value => objects.deref(value)
      : observedFollow(followed => objects.resolve(followed.objectNumber, followed.generation), observer, show);

  const stream = resolveStream(objects, reference, follow);
  const generated = objects.generateStream(reference.objectNumber);
  const warnings: Array<LoadWarning> = [];
  const meter = currentMeter();
  const outputMeter = new FilterOutputMeter(filterLimit ?? Number.POSITIVE_INFINITY, meter);
  const context: DecodeContext = {
    maxDecodedBytes,
    meter,
    outputMeter,
    deref: follow,
    warn: warning => {
      warnings.push(warning);
    },
  };
  const { data, remainingFilters } = decodeOwnedStream(stream, context, imageFilters === 'stop', generated);
  return { data, filterOutputBytes: outputMeter.used, remainingFilters, warnings };
};
