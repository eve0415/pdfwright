import type { ByteView } from './spanView.ts';

import { streamSpans } from '../object/streamBytes.ts';

import { byteRange } from './spanView.ts';

export class ByteWriter {
  private buffer = new Uint8Array(256);
  private used = 0;

  get length(): number {
    return this.used;
  }

  /** The last byte written, or undefined before the first. */
  get last(): number | undefined {
    return this.used === 0 ? undefined : this.buffer[this.used - 1];
  }

  private reserve(additional: number): void {
    const needed = this.used + additional;
    if (needed <= this.buffer.length) {
      return;
    }
    let capacity = this.buffer.length;
    while (capacity < needed) {
      capacity *= 2;
    }
    const grown = new Uint8Array(capacity);
    grown.set(this.buffer);
    this.buffer = grown;
  }

  writeByte(byte: number): void {
    this.reserve(1);
    this.buffer[this.used++] = byte;
  }

  writeBytes(bytes: Uint8Array): void {
    this.reserve(bytes.length);
    this.buffer.set(bytes, this.used);
    this.used += bytes.length;
  }

  /** Appends a bounded range from one or several spans. */
  writeRange(bytes: ByteView, start: number, end: number): void {
    for (const span of streamSpans(byteRange(bytes, start, end))) {
      this.writeBytes(span);
    }
  }

  writeRepeated(byte: number, count: number): void {
    this.reserve(count);
    this.buffer.fill(byte, this.used, this.used + count);
    this.used += count;
  }

  writeAscii(text: string): void {
    this.reserve(text.length);
    for (let index = 0; index < text.length; index++) {
      this.buffer[this.used++] = text.codePointAt(index) ?? 0;
    }
  }

  // Appends length bytes that start distance bytes before the end; when distance < length the source overlaps the bytes being written, as in an LZ77 back-reference.
  copyBack(distance: number, length: number): void {
    this.reserve(length);
    const source = this.used - distance;
    if (distance >= length) {
      this.buffer.copyWithin(this.used, source, source + length);
    } else {
      for (let index = 0; index < length; index++) {
        this.buffer[this.used + index] = this.buffer[source + index] ?? 0;
      }
    }
    this.used += length;
  }

  toUint8Array(): Uint8Array {
    return this.buffer.slice(0, this.used);
  }

  drain(): Uint8Array {
    const result = this.toUint8Array();
    this.buffer = new Uint8Array(256);
    this.used = 0;
    return result;
  }
}
