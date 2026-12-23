import { allocateBytes, copiedBytes } from '../error/allocation.ts';

const INITIAL_SIZE = 256;

// RFC 1951, 3.1.1: "Data elements are packed into bytes in order of increasing bit number within the byte, i.e., starting with the least-significant bit of the byte."
export class BitWriter {
  private buffer: Uint8Array<ArrayBuffer> = new Uint8Array(INITIAL_SIZE);
  private used = 0;
  private bits = 0;
  private bitCount = 0;

  private grow(needed: number): void {
    let capacity = this.buffer.length;
    while (capacity < needed) {
      capacity *= 2;
    }
    const next = allocateBytes(capacity, 'the written bytes');
    next.set(this.buffer);
    this.buffer = next;
  }

  // At most 25 bits plus seven pending bits, so each call writes at most four bytes.
  writeBits(value: number, count: number): void {
    let bits = this.bits | (value << this.bitCount);
    let length = this.bitCount + count;
    const end = this.used + (length >>> 3);
    if (end > this.buffer.length) {
      this.grow(end);
    }
    while (length >= 8) {
      this.buffer[this.used++] = bits;
      bits >>>= 8;
      length -= 8;
    }
    this.bits = bits;
    this.bitCount = length;
  }

  alignByte(): void {
    if (this.bitCount > 0) {
      this.writeByte(this.bits);
    }
    this.bits = 0;
    this.bitCount = 0;
  }

  writeByte(byte: number): void {
    if (this.used === this.buffer.length) {
      this.grow(this.used + 1);
    }
    this.buffer[this.used++] = byte;
  }

  writeBytes(data: Uint8Array): void {
    if (this.used + data.length > this.buffer.length) {
      this.grow(this.used + data.length);
    }
    this.buffer.set(data, this.used);
    this.used += data.length;
  }

  finish(): Uint8Array<ArrayBuffer> {
    this.alignByte();
    return copiedBytes(this.buffer.subarray(0, this.used), 'the written bytes');
  }

  drain(): Uint8Array<ArrayBuffer> {
    if (this.used === 0) {
      return new Uint8Array();
    }
    const result = copiedBytes(this.buffer.subarray(0, this.used), 'the written bytes');
    this.buffer = new Uint8Array(INITIAL_SIZE);
    this.used = 0;
    return result;
  }
}
