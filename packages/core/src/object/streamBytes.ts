import type { WorkMeter } from '../error/workBudget.ts';
import type { SourceReader } from '../parse/sourcePages.ts';
import type { StreamBytes as MemoryStreamBytes } from './publicObject.ts';
import type { SpanLayout } from './spanView.ts';

import { borrowBytes, checkByteLength, fixedBytes } from '../bytes/fixedBytes.ts';
import { isUint8Array } from '../bytes/isUint8Array.ts';
import { allocateBytes } from '../error/allocation.ts';
import { InvalidArgumentError } from '../error/invalidArgumentError.ts';

import { twoSpanLayout } from './twoSpanLayout.ts';

export type { MemoryStreamBytes };

/** The bytes of one stream, in order, held by two or more nonempty spans. */
export interface SegmentedStreamBytes<Backing extends ArrayBufferLike = ArrayBufferLike> {
  /** The sum of the spans' byte lengths. */
  readonly byteLength: number;
  /** The spans in stream order. The same backing buffer may occur more than once. */
  readonly spans: ReadonlyArray<Uint8Array<Backing>>;
}

/** What a SourceStreamBytes reads its bytes through: a source read in pages of `pageBytes`. */
export interface RangeReader {
  readonly pageBytes: number;
  /** The source's reads past its page cache, which hold neither the cache nor the document. */
  readonly pastCache: SourceReader;
  /** A new array holding the bytes from `start` to `end`, read past the source's page cache; `held` marks one that stands for a view of the source, which the source counts as its own memory. */
  readRange(start: number, end: number, held: boolean): Uint8Array<ArrayBuffer>;
}

/** Where data still in a source read in pages lies: the source's reads past its page cache, and the bytes from `start` to `end`. */
export interface SourceRange {
  readonly reader: SourceReader;
  readonly start: number;
  readonly end: number;
}

// Every SourceStreamBytes made, so that one is told from other stream data without instanceof.
const sources = new WeakSet<object>();

/** Whether stream data is still in a source read in pages. */
export const isSourceStreamBytes = (value: StreamBytes): value is SourceStreamBytes => sources.has(value);

// Whether a value a caller passed is stream data still in a source read in pages, which only the library makes.
const isHeldSource = (value: unknown): value is SourceStreamBytes => typeof value === 'object' && value !== null && sources.has(value);

/**
 * Stream data still in a source read in pages: the bytes from `start` to `end`, read only when a reader asks for them.
 * It stands for what the same file given as an array of page-sized segments holds: one array within a page, else one span per page it touches. The public StreamBytes never holds one.
 */
export class SourceStreamBytes {
  readonly byteLength: number;
  /** The spans the data has as views of page-sized segments. */
  readonly spanCount: number;
  private readonly reader: RangeReader;
  private readonly start: number;
  private readonly end: number;

  constructor(reader: RangeReader, start: number, end: number) {
    this.reader = reader;
    this.start = start;
    this.end = end;
    this.byteLength = end - start;
    this.spanCount = Math.floor((end - 1) / reader.pageBytes) - Math.floor(start / reader.pageBytes) + 1;
    sources.add(this);
  }

  /** A new array holding the span `index` the data has as views of page-sized segments, for readers that go through it a span at a time. */
  span(index: number): Uint8Array<ArrayBuffer> {
    const { pageBytes } = this.reader;
    const page = Math.floor(this.start / pageBytes) + index;
    return this.reader.readRange(Math.max(this.start, page * pageBytes), Math.min(this.end, (page + 1) * pageBytes), this.spanCount === 1);
  }

  /**
   * A layout of the data for a SpanView that reads each span the data has as views of page-sized segments when a reader reaches it, as `span` reads it, outside the source's page cache.
   * It keeps the two spans read last, so that a reader moving between neighbouring spans, as one reading a marker split across them does, reads neither again; a span it has dropped is read again when a reader comes back to it.
   */
  pagedLayout(): SpanLayout {
    const { pageBytes } = this.reader;
    const first = Math.floor(this.start / pageBytes);
    return twoSpanLayout(
      this.byteLength,
      position => Math.floor((this.start + position) / pageBytes) - first,
      index => ({ bytes: this.span(index), start: Math.max(this.start, (first + index) * pageBytes) - this.start }),
    );
  }

  /** A new array holding all of the data; within one page it stands for the view a segment would give. */
  bytes(): Uint8Array<ArrayBuffer> {
    return this.reader.readRange(this.start, this.end, this.spanCount === 1);
  }

  /** A new array holding all of the data that no source counts as its own. */
  owned(): Uint8Array<ArrayBuffer> {
    return this.reader.readRange(this.start, this.end, false);
  }

  /** Where the data lies, as the source's reads past its page cache and the bytes from `start` to `end`, holding neither the cache nor the document. */
  range(): SourceRange {
    return { reader: this.reader.pastCache, start: this.start, end: this.end };
  }

  /** The same data read through the source's reads past its page cache alone, holding neither the cache nor the document, for a holder that can outlive the source's document, such as a target holding the data copied by view; a range it reads is never one the source counts as its own. */
  pastCacheOnly(): SourceStreamBytes {
    const { pageBytes, pastCache } = this.reader;
    return new SourceStreamBytes({ pageBytes, pastCache, readRange: (start, end) => pastCache.read(start, end - start) }, this.start, this.end);
  }

  /** The same data, with `around` run before and after each read of the source. */
  readAround(around: () => void): SourceStreamBytes {
    const { reader } = this;
    return new SourceStreamBytes(
      {
        pageBytes: reader.pageBytes,
        pastCache: reader.pastCache,
        readRange: (start, end, held) => {
          around();
          const bytes = reader.readRange(start, end, held);
          around();
          return bytes;
        },
      },
      this.start,
      this.end,
    );
  }
}

/** The bytes of one stream, in a single array or in ordered spans, or, inside the library, still in a source read in pages. */
export type StreamBytes<Backing extends ArrayBufferLike = ArrayBufferLike> = Uint8Array<Backing> | SegmentedStreamBytes<Backing> | SourceStreamBytes;

// One new array per page that data in a paged source touches, in stream order.
const pageArrays = (bytes: SourceStreamBytes): Array<Uint8Array<ArrayBuffer>> => Array.from({ length: bytes.spanCount }, (_, index) => bytes.span(index));

/** Stream data in memory: data in a paged source read into one array within a page, else into one array per page, as a segment array of pages would hold it. */
export const memoryStreamBytes = (bytes: StreamBytes): MemoryStreamBytes => {
  if (!isSourceStreamBytes(bytes)) {
    return bytes;
  }
  if (bytes.spanCount === 1) {
    return bytes.bytes();
  }
  return streamBytesFromSpans(pageArrays(bytes), bytes.byteLength);
};

/** Charges the meter the copy `memoryStreamBytes` makes of data in a paged source across pages, before any of it is read; data within one page stands for the view a segment gives and is free, as in `heldContiguousBytes`. */
export const chargeSourceCopy = (bytes: StreamBytes, meter: CopyMeter): void => {
  if (isSourceStreamBytes(bytes) && bytes.spanCount > 1) {
    meter.charge(bytes.byteLength);
  }
};

type ContiguousBytes<Data extends MemoryStreamBytes> = Data extends Uint8Array<infer Backing> ? Uint8Array<Backing> : ReturnType<typeof joinStreamSpans>;

/** Returns the original array for contiguous data, or copies the spans in order into one new array. */
export function contiguousStreamBytes(bytes: SegmentedStreamBytes): Uint8Array<ArrayBuffer>;
export function contiguousStreamBytes<Backing extends ArrayBufferLike>(bytes: Uint8Array<Backing> | SegmentedStreamBytes<Backing>): Uint8Array<Backing>;
export function contiguousStreamBytes(bytes: Uint8Array | SegmentedStreamBytes): Uint8Array {
  return heldContiguousBytes(bytes);
}

/** As `contiguousStreamBytes`, charging the copy of data in spans to `meter`. */
export function chargedContiguousBytes<Data extends MemoryStreamBytes>(bytes: Data, meter: CopyMeter): ContiguousBytes<Data>;
export function chargedContiguousBytes(bytes: MemoryStreamBytes, meter: CopyMeter): Uint8Array {
  return heldContiguousBytes(bytes, meter);
}

/** As `contiguousStreamBytes`, also for data in a paged source, which is read into a new array: free within one page, as the view a segment gives, and charged as a join across pages. */
export const heldContiguousBytes = (bytes: StreamBytes, meter?: CopyMeter): Uint8Array => {
  if (isUint8Array(bytes)) {
    return checkByteLength(bytes);
  }
  if (isSourceStreamBytes(bytes)) {
    if (bytes.spanCount > 1) {
      meter?.charge(bytes.byteLength);
    }
    return bytes.bytes();
  }
  return joinStreamSpans(bytes, meter) satisfies ReturnType<typeof joinStreamSpans>;
};

const joinStreamSpans = (bytes: SegmentedStreamBytes, meter?: CopyMeter): Uint8Array<ArrayBuffer> => {
  const input = retainStreamBytes(bytes);
  meter?.charge(input.byteLength);
  const joined = allocateBytes(input.byteLength, 'the joined stream data');
  let offset = 0;
  for (const span of streamSpans(input)) {
    joined.set(span, offset);
    offset += span.byteLength;
  }
  return joined;
};

type CopyMeter = Pick<WorkMeter, 'charge'>;

// A new array holding the bytes of `bytes`.
const copyArray = (bytes: Uint8Array): Uint8Array<ArrayBuffer> => {
  const copy = allocateBytes(bytes.length, 'the copy of the stream data');
  copy.set(bytes);
  return copy;
};

/** A new array holding all of the data in a paged source, which no source counts as its own, charged its length before any of it is read, as a copy of data held in memory is; data across pages is read a span at a time, as `span` reads it, so that no read asks the source for more than a page. */
export const copySourceSpans = (bytes: SourceStreamBytes, meter: CopyMeter): Uint8Array<ArrayBuffer> => {
  meter.charge(bytes.byteLength);
  if (bytes.spanCount === 1) {
    return bytes.owned();
  }
  const copy = allocateBytes(bytes.byteLength, 'the copy of the stream data');
  let offset = 0;
  for (let index = 0; index < bytes.spanCount; index++) {
    const span = bytes.span(index);
    copy.set(span, offset);
    offset += span.byteLength;
  }
  return copy;
};

/** Copies a contiguous array or joins the spans into one new array, charged its length. Data in a paged source is read in one read, which the source's `maxReadBytes` can refuse, where `copySourceSpans` reads it a page at a time. */
export const copyContiguousStreamBytes = (bytes: StreamBytes, meter: CopyMeter): Uint8Array<ArrayBuffer> => {
  meter.charge(bytes.byteLength);
  return isUint8Array(bytes) ? copyArray(bytes) : isSourceStreamBytes(bytes) ? bytes.owned() : joinStreamSpans(bytes);
};

/** The estimated space of a segmented value's wrapper and views. */
export const streamDescriptorBytes = (count: number): number => (count > 1 ? 128 + 256 * count : 0);

/** The arrays holding the encoded bytes, in stream order; data in a paged source is read into one new array per page it touches. */
export const streamSpans = (bytes: StreamBytes): ReadonlyArray<Uint8Array> => {
  if (isUint8Array(bytes)) {
    return [checkByteLength(bytes)];
  }
  if (isSourceStreamBytes(bytes)) {
    return pageArrays(bytes);
  }
  for (const span of bytes.spans) {
    checkByteLength(span);
  }
  return bytes.spans;
};

const retained = new WeakSet<SegmentedStreamBytes>();

/** The arrays holding the encoded bytes in stream order, as `streamSpans` gives them, but with data in a paged source read a page at a time as the iteration reaches it, so that a reader that drops each array after it holds one page of it. */
export const eachStreamSpan = function* (bytes: StreamBytes): Generator<Uint8Array, undefined, undefined> {
  if (!isSourceStreamBytes(bytes)) {
    yield* streamSpans(bytes);
    return undefined;
  }
  for (let index = 0; index < bytes.spanCount; index++) {
    yield bytes.span(index);
  }
  return undefined;
};

/** Stream data for a decoder that reads it in order: data in a paged source within one page read into one array, as `memoryStreamBytes` reads it, and data across pages left in the source, for the decoder to read a page at a time. */
export const decoderStreamBytes = (bytes: StreamBytes): StreamBytes => (isSourceStreamBytes(bytes) && bytes.spanCount === 1 ? bytes.bytes() : bytes);

/** Uses an internal span descriptor or snapshots a descriptor supplied by the caller. */
export const readStreamBytes = (bytes: StreamBytes): StreamBytes =>
  isUint8Array(bytes) ? checkByteLength(bytes) : isSourceStreamBytes(bytes) || retained.has(bytes) ? bytes : retainStreamBytes(bytes);

/** Builds stream data from owned descriptors of nonempty spans, preserving the contiguous representation whenever possible. */
export const streamBytesFromSpans = <Backing extends ArrayBufferLike>(
  spans: ReadonlyArray<Uint8Array<Backing>>,
  byteLength: number,
): MemoryStreamBytes<Backing | ArrayBuffer> => {
  const [first] = spans;
  if (spans.length < 2) {
    return first ?? new Uint8Array();
  }
  const bytes = Object.freeze({ byteLength, spans: Object.freeze(spans) });
  retained.add(bytes);
  return bytes;
};

const invalidStreamData = (): InvalidArgumentError =>
  new InvalidArgumentError('stream data must contain two or more nonempty Uint8Array spans whose lengths sum to byteLength', 'invalid-stream-data');

/** Snapshots segmented descriptors and their views, borrowing each span at its current length. */
export const retainStreamBytes = (bytes: unknown, meter?: CopyMeter): StreamBytes => {
  if (isUint8Array(bytes)) {
    return fixedBytes(bytes, meter);
  }
  if (isHeldSource(bytes)) {
    return bytes;
  }
  if (typeof bytes !== 'object' || bytes === null || !('spans' in bytes)) {
    throw new InvalidArgumentError('stream data must be a Uint8Array or segmented stream bytes', 'invalid-stream-data');
  }
  if (!('byteLength' in bytes)) {
    throw invalidStreamData();
  }
  const { spans: suppliedSpans, byteLength } = bytes;
  if (!Array.isArray(suppliedSpans) || suppliedSpans.length < 2 || !Number.isSafeInteger(byteLength)) {
    throw invalidStreamData();
  }
  const candidates: ReadonlyArray<unknown> = suppliedSpans;
  const count = candidates.length;
  meter?.charge(streamDescriptorBytes(count));
  let length = 0;
  const spans: Array<Uint8Array> = [];
  for (let index = 0; index < count; index++) {
    const span = candidates[index];
    if (!isUint8Array(span)) {
      throw invalidStreamData();
    }
    const view = borrowBytes(span);
    if (view.length === 0) {
      throw invalidStreamData();
    }
    length += view.length;
    spans.push(view);
  }
  if (length !== byteLength) {
    throw invalidStreamData();
  }
  return streamBytesFromSpans(spans, length);
};

/** Makes one owned copy of each array, keeping the span boundaries. */
export const copyStreamBytes = (bytes: StreamBytes, meter: CopyMeter): MemoryStreamBytes<ArrayBuffer> => {
  meter.charge(bytes.byteLength);
  if (isUint8Array(bytes)) {
    return copyArray(checkByteLength(bytes));
  }
  if (isSourceStreamBytes(bytes)) {
    if (bytes.spanCount === 1) {
      return bytes.owned();
    }
    meter.charge(streamDescriptorBytes(bytes.spanCount));
    return streamBytesFromSpans(pageArrays(bytes), bytes.byteLength);
  }
  meter.charge(streamDescriptorBytes(bytes.spans.length));
  return streamBytesFromSpans(
    streamSpans(bytes).map(span => copyArray(span)),
    bytes.byteLength,
  );
};

/** Compares encoded byte sequences without copying, even when their span boundaries differ; data in a paged source is read only when the lengths agree, a page at a time, up to the first difference. */
export const sameStreamBytes = (left: StreamBytes, right: StreamBytes): boolean => {
  if (left === right) {
    streamSpans(left);
    return true;
  }
  for (const bytes of [left, right]) {
    if (!isSourceStreamBytes(bytes)) {
      streamSpans(bytes);
    }
  }
  if (left.byteLength !== right.byteLength) {
    return false;
  }
  if (isUint8Array(left) && isUint8Array(right)) {
    return (left.buffer === right.buffer && left.byteOffset === right.byteOffset) || left.every((byte, index) => byte === right[index]);
  }
  const rightSpans = eachStreamSpan(right);
  let other: Uint8Array = new Uint8Array();
  let offset = 0;
  for (const span of eachStreamSpan(left)) {
    let start = 0;
    while (start < span.byteLength) {
      if (offset === other.byteLength) {
        const next = rightSpans.next();
        if (next.done === true) {
          return false;
        }
        other = next.value;
        offset = 0;
        continue;
      }
      const length = Math.min(span.byteLength - start, other.byteLength - offset);
      for (let byte = 0; byte < length; byte++) {
        if (span[start + byte] !== other[offset + byte]) {
          return false;
        }
      }
      start += length;
      offset += length;
    }
  }
  return true;
};
