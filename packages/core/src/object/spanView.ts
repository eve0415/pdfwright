import type { ByteWriter } from '../bytes/byteWriter.ts';
import type { MemoryStreamBytes, SegmentedStreamBytes, StreamBytes } from './streamBytes.ts';

import { checkByteLength } from '../bytes/fixedBytes.ts';
import { isUint8Array } from '../bytes/isUint8Array.ts';
import { allocateBytes } from '../error/allocation.ts';

import { isSourceStreamBytes, memoryStreamBytes, streamBytesFromSpans, streamSpans } from './streamBytes.ts';

export interface LocatedSpan {
  readonly bytes: Uint8Array;
  readonly start: number;
}

/** A stream's length, and the span that holds each position of it, for data whose spans are read as they are reached. */
export interface SpanLayout {
  readonly byteLength: number;
  readonly locateSpan: (position: number) => LocatedSpan;
}

/**
 * Indexed access to one stream, caching the last span for sequential reads.
 * Offsets are absolute. Ranges are half-open and must use integer offsets in [0, length] with start at or before end.
 * Invalid ranges, invalid positions passed to containing, and copies that do not fit their destination throw RangeError.
 */
export class SpanView {
  readonly length: number;
  private readonly spans: ReadonlyArray<Uint8Array>;
  readonly #starts: ReadonlyArray<number>;
  private readonly layout: SpanLayout | undefined;
  private index = 0;
  private start = 0;
  private end = 0;
  private span: Uint8Array = new Uint8Array();

  /** Whether this byte view was constructed over stream spans. */
  static is(view: ByteView): view is SpanView {
    return #starts in view;
  }

  constructor(data: SegmentedStreamBytes | SpanLayout) {
    this.length = data.byteLength;
    if ('locateSpan' in data) {
      this.layout = data;
      this.spans = [];
      this.#starts = [];
      return;
    }
    this.spans = data.spans;
    let offset = 0;
    this.#starts = data.spans.map(span => {
      const start = offset;
      offset += checkByteLength(span).length;
      return start;
    });
  }

  private locate(position: number): void {
    if (this.layout !== undefined) {
      const span = this.layout.locateSpan(position);
      this.span = checkByteLength(span.bytes);
      this.start = span.start;
      this.end = span.start + span.bytes.length;
      return;
    }
    const backward = position < this.start;
    let index = this.index + (backward ? -1 : 1);
    const near = backward ? position >= (this.#starts[index] ?? this.length) : position < (this.#starts[index + 1] ?? this.length);
    if (!near || this.end === 0) {
      let low = 0;
      let high = this.#starts.length;
      while (low + 1 < high) {
        const middle = low + Math.floor((high - low) / 2);
        if ((this.#starts[middle] ?? this.length) > position) {
          high = middle;
        } else {
          low = middle;
        }
      }
      index = low;
    }
    const span = this.spans[index];
    if (span === undefined) {
      return;
    }
    this.index = index;
    this.start = this.#starts[index] ?? 0;
    this.end = this.#starts[index + 1] ?? this.length;
    this.span = checkByteLength(span, this.end - this.start);
  }

  /** Checks every span before a new pass over the stream. */
  checkSpans(): void {
    for (const span of this.spans) {
      checkByteLength(span);
    }
  }

  /** Rechecks the span cached across a yield to the caller. */
  checkCurrentSpan(): void {
    checkByteLength(this.span, this.end - this.start);
  }

  private checkRange(start: number, end: number): void {
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < 0 || end < start || end > this.length) {
      throw new RangeError('range is outside the stream');
    }
  }

  /** Returns the byte at an absolute position, or undefined when there is no byte there. */
  at(position: number): number | undefined {
    if (position < this.start || position >= this.end) {
      if (position < 0 || position >= this.length || !Number.isInteger(position)) {
        return undefined;
      }
      this.locate(position);
    }
    return this.span[position - this.start];
  }

  /** The span containing an in-bounds position and its byte offset in the stream. */
  containing(position: number): LocatedSpan {
    if (!Number.isInteger(position) || position < 0 || position >= this.length) {
      throw new RangeError('position is outside the stream');
    }
    if (position < this.start || position >= this.end) {
      this.locate(position);
    }
    return { bytes: this.span, start: this.start };
  }

  indexOf(byte: number, start: number, end: number): number {
    this.checkRange(start, end);
    for (let position = start; position < end;) {
      if (position < this.start || position >= this.end) {
        this.locate(position);
      }
      const offset = position - this.start;
      if (this.end <= end) {
        const found = this.span.indexOf(byte, offset);
        if (found >= 0) {
          return this.start + found;
        }
      } else {
        // A search may have a work limit inside this span.
        for (let index = offset; index < end - this.start; index++) {
          if (this.span[index] === byte) {
            return this.start + index;
          }
        }
      }
      position = this.end;
    }
    return -1;
  }

  /** Borrows the bytes in a bounded range, preserving its span boundaries. */
  range(start: number, end: number): MemoryStreamBytes {
    this.checkRange(start, end);
    if (start === end) {
      return new Uint8Array();
    }
    const { bytes, start: base } = this.containing(start);
    const first = bytes.subarray(start - base, end - base);
    if (first.length === end - start) {
      return first;
    }
    const spans = [first];
    for (let position = start + first.length; position < end;) {
      const piece = this.containing(position).bytes;
      const span = position + piece.length <= end ? piece : piece.subarray(0, end - position);
      spans.push(span);
      position += span.length;
    }
    return streamBytesFromSpans(spans, end - start);
  }

  /** Copies a bounded range to an owned array. */
  slice(start: number, end: number): Uint8Array {
    this.checkRange(start, end);
    const copy = allocateBytes(end - start, 'the copy of a range of bytes');
    this.copy(copy, 0, start, end);
    return copy;
  }

  /** Copies a bounded range into an existing result. */
  copyTo(target: Uint8Array, offset: number, start: number, end: number): void {
    this.checkRange(start, end);
    if (!Number.isInteger(offset) || offset < 0 || offset > target.length - (end - start)) {
      throw new RangeError('range is outside the destination');
    }
    this.copy(target, offset, start, end);
  }

  private copy(target: Uint8Array, offset: number, start: number, end: number): void {
    for (let position = start; position < end;) {
      const { bytes, start: base } = this.containing(position);
      const piece = bytes.subarray(position - base, end - base);
      target.set(piece, offset);
      offset += piece.length;
      position += piece.length;
    }
  }
}

export type ByteView = Uint8Array | SpanView;

/** A view of stream data; data still in a source read in pages across pages is read a page at a time as a reader reaches it, keeping the two pages read last, so that a reader that stops early reads no page after the one it stops in. */
export const byteView = (data: StreamBytes): ByteView => {
  if (isSourceStreamBytes(data) && data.spanCount > 1) {
    return new SpanView(data.pagedLayout());
  }
  const held = memoryStreamBytes(data);
  return isUint8Array(held) ? checkByteLength(held) : new SpanView(held);
};

/** Rechecks a byte reader after control has returned from its caller. */
export const checkCurrentBytes = (data: ByteView): void => {
  if (SpanView.is(data)) {
    data.checkCurrentSpan();
  } else {
    checkByteLength(data);
  }
};

export const byteAt = (data: ByteView, position: number): number | undefined => (SpanView.is(data) ? data.at(position) : data[position]);

/** Borrows one range of a byte view. */
export const byteRange = (data: ByteView, start: number, end: number): MemoryStreamBytes =>
  SpanView.is(data) ? data.range(start, end) : data.subarray(start, end);

/** Appends a bounded range from one or several spans. */
export const writeByteRange = (writer: ByteWriter, bytes: ByteView, start: number, end: number): void => {
  for (const span of streamSpans(byteRange(bytes, start, end))) {
    writer.writeBytes(span);
  }
};
