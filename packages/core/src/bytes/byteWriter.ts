// Copies up to this long are written byte by byte, which costs less than a copyWithin call for the short matches of deflate data.
const SHORT_COPY = 32;

export class ByteWriter {
  private buffer = new Uint8Array(256);
  private used = 0;
  private readonly most: number;

  /** `most` is the most bytes the caller expects to write, which the buffer does not grow past by doubling; a write past it still grows the buffer to fit. */
  constructor(most: number = Number.POSITIVE_INFINITY) {
    this.most = most;
  }

  get length(): number {
    return this.used;
  }

  /** The bytes the buffer holds room for. */
  get capacity(): number {
    return this.buffer.length;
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
    capacity = Math.max(needed, Math.min(capacity, this.most));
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

  // Appends length bytes that start distance bytes before the end; when distance < length the source overlaps the bytes being written, as in an LZ77 back-reference, and repeats the last distance bytes (RFC 1951, 3.2.3).
  copyBack(distance: number, length: number): void {
    this.reserve(length);
    const buffer = this.buffer;
    const target = this.used;
    const source = target - distance;
    if (length <= SHORT_COPY) {
      for (let index = 0; index < length; index++) {
        buffer[target + index] = buffer[source + index] ?? 0;
      }
    } else if (distance >= length) {
      buffer.copyWithin(target, source, source + length);
    } else if (distance === 1) {
      buffer.fill(buffer[source] ?? 0, target, target + length);
    } else {
      // Each step copies the run already written, which repeats with period distance, doubling it.
      for (let copied = 0; copied < length;) {
        const step = Math.min(distance + copied, length - copied);
        buffer.copyWithin(target + copied, source, source + step);
        copied += step;
      }
    }
    this.used += length;
  }

  toUint8Array(): Uint8Array<ArrayBuffer> {
    return this.buffer.slice(0, this.used);
  }

  drain(): Uint8Array<ArrayBuffer> {
    const result = this.toUint8Array();
    this.buffer = new Uint8Array(256);
    this.used = 0;
    return result;
  }
}
