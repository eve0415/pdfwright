import type { WorkMeter } from '../error/workBudget.ts';
import type { DecodeContext, StreamFilter } from '../filter/decodeStream.ts';
import type { PdfDictionaryEntries } from '../object/pdfDictionaryEntries.ts';
import type { PdfObject, PdfReference } from '../object/pdfObject.ts';
import type { StreamBytes } from '../object/streamBytes.ts';
import type { LoadWarning } from '../parse/loadWarning.ts';
import type { EditedObjects } from './editedObjects.ts';

import { InvalidArgumentError } from '../error/invalidArgumentError.ts';
import { ResourceLimitError } from '../error/resourceLimitError.ts';
import { UnsupportedFeatureError } from '../error/unsupportedFeatureError.ts';
import { decodeOwnedStream, readStreamFilters } from '../filter/decodeStream.ts';
import { cloneDictionary } from '../object/cloneObject.ts';
import { pdfName } from '../object/pdfObject.ts';
import { streamSpans } from '../object/streamBytes.ts';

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
  readonly data: StreamBytes;
  /** The full filter names in decoding order, paired with copies of their decode parameter dictionaries. */
  readonly filters: ReadonlyArray<StreamFilter>;
}

type PdfStream = Extract<PdfObject, { kind: 'stream' }>;

// Charges output to the stream and the operation, keeping the operation's error when its remaining budget is smaller or equal.
class FilterOutputMeter implements WorkMeter {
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

  private exceeded(): never {
    throw new ResourceLimitError('max-filter-output-bytes', `stream filters produce more than maxFilterOutputBytes (${String(this.limit)} bytes)`);
  }
}

const EXTERNAL_FILE = pdfName('F').bytes;

const resolveStream = (objects: EditedObjects, reference: PdfReference): PdfStream => {
  const value = objects.resolve(reference.objectNumber, reference.generation);
  if (value.kind !== 'stream') {
    throw new InvalidArgumentError('the reference must name a stream', 'not-a-stream');
  }
  // ISO 32000-1:2008, 7.3.8.2, Table 5: F names an external file and the bytes between stream and endstream are ignored.
  // ISO 32000-1:2008, 7.3.9 and 7.3.10: null is equivalent to an omitted entry, including through an indirect reference.
  const file = objects.deref(value.dictionary.get(EXTERNAL_FILE));
  if (file !== undefined && file.kind !== 'null') {
    throw new UnsupportedFeatureError('reading an external-file stream is not supported', 'external-stream');
  }
  return value;
};

export const readEncodedStream = (objects: EditedObjects, reference: PdfReference): EncodedStream => {
  const stream = objects.materializeStream(reference.objectNumber, resolveStream(objects, reference));
  const filters = readStreamFilters(stream, value => objects.deref(value));
  streamSpans(stream.data);
  return { dictionary: cloneDictionary(stream.dictionary), data: stream.data, filters };
};

export const readDecodedStream = (objects: EditedObjects, reference: PdfReference, defaultLimit: number, options: unknown = {}): DecodedStream => {
  if (options === null || typeof options !== 'object') {
    throw new InvalidArgumentError('stream decode options must be an object', 'stream-options');
  }
  const byteLimit = 'maxDecodedBytes' in options ? options.maxDecodedBytes : undefined;
  const filterLimit = 'maxFilterOutputBytes' in options ? options.maxFilterOutputBytes : undefined;
  const imagePolicy = 'imageFilters' in options ? options.imageFilters : undefined;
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

  const stream = resolveStream(objects, reference);
  const generated = objects.generateStream(reference.objectNumber);
  const warnings: Array<LoadWarning> = [];
  const meter = currentMeter();
  const outputMeter = new FilterOutputMeter(filterLimit ?? Number.POSITIVE_INFINITY, meter);
  const context: DecodeContext = {
    maxDecodedBytes,
    meter,
    outputMeter,
    deref: value => objects.deref(value),
    warn: warning => {
      warnings.push(warning);
    },
  };
  const { data, remainingFilters } = decodeOwnedStream(stream, context, imageFilters === 'stop', generated);
  return { data, filterOutputBytes: outputMeter.used, remainingFilters, warnings };
};
