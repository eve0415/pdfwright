import { ParseError } from '../error/parseError.ts';
import { ResourceLimitError } from '../error/resourceLimitError.ts';

export class ChunkedInflateOutput {
  private readonly window = new Uint8Array(32_768);
  private chunk = new Uint8Array(65_536);
  private used = 0;
  private total = 0;
  private readonly ready: Array<Uint8Array<ArrayBuffer>> = [];
  private readonly limit: number;

  constructor(limit: number) {
    this.limit = limit;
  }

  push(byte: number): void {
    if (this.total >= this.limit) {
      throw new ResourceLimitError('max-output-bytes', `inflated data exceeds maxOutputBytes (${String(this.limit)} bytes)`);
    }
    this.window[this.total & 32_767] = byte;
    this.total++;
    this.chunk[this.used++] = byte;
    if (this.used === this.chunk.length) {
      this.ready.push(this.chunk);
      this.chunk = new Uint8Array(65_536);
      this.used = 0;
    }
  }

  append(data: Uint8Array): void {
    let offset = 0;
    while (offset < data.length) {
      if (this.total >= this.limit) {
        throw new ResourceLimitError('max-output-bytes', `inflated data exceeds maxOutputBytes (${String(this.limit)} bytes)`);
      }
      const windowOffset = this.total & 32_767;
      const length = Math.min(data.length - offset, this.chunk.length - this.used, this.window.length - windowOffset, this.limit - this.total);
      const part = data.subarray(offset, offset + length);
      this.chunk.set(part, this.used);
      this.window.set(part, windowOffset);
      this.used += length;
      this.total += length;
      offset += length;
      if (this.used === this.chunk.length) {
        this.ready.push(this.chunk);
        this.chunk = new Uint8Array(65_536);
        this.used = 0;
      }
    }
  }

  copy(distance: number, length: number, offset: number): void {
    if (distance < 1 || distance > this.total || distance > 32_768) {
      throw new ParseError('invalid backward distance', offset, 'stream-data');
    }
    for (let index = 0; index < length; index++) {
      this.push(this.window[(this.total - distance) & 32_767] ?? 0);
    }
  }

  take(): Uint8Array<ArrayBuffer> | undefined {
    return this.ready.shift();
  }

  finish(): Uint8Array<ArrayBuffer> {
    return this.chunk.slice(0, this.used);
  }
}
