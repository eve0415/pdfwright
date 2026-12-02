import type { SegmentedStreamBytes } from '../object/streamBytes.ts';

/** A forward cursor over nonempty spans, with offsets relative to the whole stream. */
export class SpanCursor {
  private readonly spans: ReadonlyArray<Uint8Array>;
  private readonly length: number;
  private index = 0;
  private offset = 0;
  private consumed = 0;
  private span: Uint8Array | undefined;

  constructor(data: SegmentedStreamBytes) {
    this.spans = data.spans;
    this.length = data.byteLength;
    this.span = this.spans[0];
  }

  get position(): number {
    return this.consumed;
  }

  get remaining(): number {
    return this.length - this.consumed;
  }

  /** Looks ahead a small number of bytes without consuming them. */
  peek(ahead: number): number | undefined {
    let index = this.index;
    let offset = this.offset + ahead;
    let span = this.span;
    while (span !== undefined && offset >= span.length) {
      offset -= span.length;
      span = this.spans[++index];
    }
    return span?.[offset];
  }

  private advance(count: number, spanLength: number): void {
    this.consumed += count;
    this.offset += count;
    if (this.offset === spanLength) {
      this.span = this.spans[++this.index];
      this.offset = 0;
    }
  }

  read(): number | undefined {
    const span = this.span;
    if (span === undefined) {
      return undefined;
    }
    const byte = span[this.offset];
    this.advance(1, span.length);
    return byte;
  }

  /** Skips a range within the remaining bytes. */
  skip(count: number): void {
    while (count > 0 && this.span !== undefined) {
      const length = Math.min(count, this.span.length - this.offset);
      this.advance(length, this.span.length);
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
    const length = Math.min(count, span.length - start);
    this.advance(length, span.length);
    return span.subarray(start, start + length);
  }

  /** Copies a range within the remaining bytes directly into an existing array. */
  copyInto(target: Uint8Array, offset: number, count: number): void {
    const end = offset + count;
    while (offset < end && this.span !== undefined) {
      const span = this.take(end - offset);
      target.set(span, offset);
      offset += span.length;
    }
  }
}

/** Iterates bytes with their offsets in the whole stream. */
export const spanEntries = function* (data: SegmentedStreamBytes): Generator<[number, number]> {
  let offset = 0;
  for (const span of data.spans) {
    for (const byte of span) {
      yield [offset++, byte];
    }
  }
};
