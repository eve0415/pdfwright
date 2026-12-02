import type { SegmentedStreamBytes } from '../object/streamBytes.ts';

import { checkByteLength } from './fixedBytes.ts';

/** A forward cursor over spans, with offsets relative to the whole stream. */
export class SpanCursor {
  private readonly spans: ReadonlyArray<Uint8Array>;
  private readonly length: number;
  private index = -1;
  private offset = 0;
  private consumed = 0;
  private span: Uint8Array | undefined;
  private spanLength = 0;

  constructor(data: SegmentedStreamBytes) {
    this.spans = data.spans;
    this.length = data.byteLength;
    this.nextSpan();
  }

  get position(): number {
    return this.consumed;
  }

  get remaining(): number {
    return this.length - this.consumed;
  }

  /** Checks the cached span after the caller has had control. */
  checkCurrentSpan(): void {
    if (this.span !== undefined) {
      checkByteLength(this.span, this.spanLength);
    }
  }

  /** Looks ahead a small number of bytes without consuming them. */
  peek(ahead: number): number | undefined {
    let index = this.index;
    let offset = this.offset + ahead;
    let span = this.span;
    while (span !== undefined && offset >= span.length) {
      offset -= span.length;
      span = this.spanAt(++index);
    }
    return span?.[offset];
  }

  private advance(count: number): void {
    this.consumed += count;
    this.offset += count;
    if (this.offset === this.spanLength) {
      this.nextSpan();
    }
  }

  private spanAt(index: number): Uint8Array | undefined {
    const span = this.spans[index];
    return span === undefined ? undefined : checkByteLength(span);
  }

  private nextSpan(): void {
    do {
      this.span = this.spanAt(++this.index);
    } while (this.span?.length === 0);
    this.offset = 0;
    this.spanLength = this.span?.length ?? 0;
  }

  read(): number | undefined {
    const span = this.span;
    if (span === undefined) {
      return undefined;
    }
    const byte = span[this.offset];
    this.advance(1);
    return byte;
  }

  /** Skips a range within the remaining bytes. */
  skip(count: number): void {
    while (count > 0 && this.span !== undefined) {
      const length = Math.min(count, this.spanLength - this.offset);
      this.advance(length);
      count -= length;
    }
  }

  /** Borrows up to count bytes from the current span, advancing by their length. */
  take(count: number): Uint8Array {
    const span = this.span;
    if (span === undefined) {
      return new Uint8Array();
    }
    const start = this.offset;
    const length = Math.min(count, this.spanLength - start);
    this.advance(length);
    return span.subarray(start, start + length);
  }
}
