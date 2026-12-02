import type { SegmentedStreamBytes, StreamBytes } from '../object/streamBytes.ts';

import { streamBytesFromSpans } from '../object/streamBytes.ts';

import { isUint8Array } from './isUint8Array.ts';

/** Indexed access to one stream, caching the last span for sequential reads. */
export class SpanView {
  readonly length: number;
  private readonly spans: ReadonlyArray<Uint8Array>;
  private readonly starts: ReadonlyArray<number>;
  private index = 0;
  private start = 0;
  private end = 0;
  private span: Uint8Array = new Uint8Array();

  constructor(data: SegmentedStreamBytes) {
    this.length = data.byteLength;
    this.spans = data.spans;
    let offset = 0;
    this.starts = data.spans.map(span => {
      const start = offset;
      offset += span.length;
      return start;
    });
  }

  private locate(position: number): void {
    let index = this.index + 1;
    if (position < this.end || position >= (this.starts[index + 1] ?? this.length) || this.end === 0) {
      let low = 0;
      let high = this.starts.length;
      while (low + 1 < high) {
        const middle = low + Math.floor((high - low) / 2);
        if ((this.starts[middle] ?? this.length) > position) {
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
    this.span = span;
    this.start = this.starts[index] ?? 0;
    this.end = this.start + span.length;
  }

  at(position: number): number | undefined {
    if (position < this.start || position >= this.end) {
      if (position < 0 || position >= this.length) {
        return undefined;
      }
      this.locate(position);
    }
    return this.span[position - this.start];
  }

  /** The span containing an in-bounds position and its byte offset in the stream. */
  containing(position: number): { readonly bytes: Uint8Array; readonly start: number } {
    if (position < this.start || position >= this.end) {
      this.locate(position);
    }
    return { bytes: this.span, start: this.start };
  }

  indexOf(byte: number, start: number, end: number): number {
    for (let position = start; position < end;) {
      const { bytes, start: base } = this.containing(position);
      const stop = Math.min(end - base, bytes.length);
      const found = bytes.subarray(0, stop).indexOf(byte, position - base);
      if (found >= 0) {
        return base + found;
      }
      position = base + stop;
    }
    return -1;
  }

  /** Borrows the bytes in a bounded range, preserving its span boundaries. */
  range(start: number, end: number): StreamBytes {
    if (end <= start) {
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
    const copy = new Uint8Array(end - start);
    this.copyTo(copy, 0, start, end);
    return copy;
  }

  /** Copies a bounded range into an existing result. */
  copyTo(target: Uint8Array, offset: number, start: number, end: number): void {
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

export const byteView = (data: StreamBytes): ByteView => (isUint8Array(data) ? data : new SpanView(data));

export const byteAt = (data: ByteView, position: number): number | undefined => (data instanceof SpanView ? data.at(position) : data[position]);
