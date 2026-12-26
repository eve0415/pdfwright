import type { SourceStreamBytes, StreamBytes } from './streamBytes.ts';

import { checkByteLength } from '../bytes/fixedBytes.ts';
import { isUint8Array } from '../bytes/isUint8Array.ts';

import { isSourceStreamBytes } from './streamBytes.ts';

/** A forward cursor over the spans of stream data, or over one array, with offsets relative to the whole stream; data still in a source read in pages is read a page at a time as the cursor reaches it, holding at most the span it reads and the one after it. */
export class SpanCursor {
  private readonly spans: ReadonlyArray<Uint8Array>;
  private readonly source: SourceStreamBytes | undefined;
  // The span of `source` read last, which a look ahead and the move to it share.
  private fetched: { readonly index: number; readonly span: Uint8Array } | undefined;
  private readonly length: number;
  private index = -1;
  private offset = 0;
  private consumed = 0;
  private span: Uint8Array | undefined;
  private spanLength = 0;

  constructor(data: StreamBytes) {
    this.spans = isUint8Array(data) ? [data] : isSourceStreamBytes(data) ? [] : data.spans;
    this.source = isSourceStreamBytes(data) ? data : undefined;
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
    const { source } = this;
    if (source !== undefined) {
      if (index < 0 || index >= source.spanCount) {
        return undefined;
      }
      if (this.fetched?.index !== index) {
        this.fetched = { index, span: source.span(index) };
      }
      return this.fetched.span;
    }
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
