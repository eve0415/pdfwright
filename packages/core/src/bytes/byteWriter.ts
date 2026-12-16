import { allocateBytes } from '../error/allocation.ts';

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
    const grown = allocateBytes(capacity, 'the written bytes');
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

  toUint8Array(): Uint8Array<ArrayBuffer> {
    const bytes = allocateBytes(this.used, 'the written bytes');
    bytes.set(this.buffer.subarray(0, this.used));
    return bytes;
  }

  drain(): Uint8Array<ArrayBuffer> {
    const result = this.toUint8Array();
    this.buffer = new Uint8Array(256);
    this.used = 0;
    return result;
  }
}
