import type { Md5 } from '../hash/md5.ts';
import type { StreamBytes } from '../object/streamBytes.ts';

import { ByteWriter } from '../bytes/byteWriter.ts';
import { checkByteLength } from '../bytes/fixedBytes.ts';
import { isUint8Array } from '../bytes/isUint8Array.ts';
import { streamSpans } from '../object/streamBytes.ts';

export type EmittedPart = Uint8Array | { readonly length: number; readonly produce: () => Generator<Uint8Array> };

export const emittedChunks = function* (parts: ReadonlyArray<EmittedPart>): Generator<Uint8Array> {
  for (const part of parts) {
    if (isUint8Array(part)) {
      yield part;
    } else {
      yield* part.produce();
    }
  }
};

// Stream data at least this long is emitted as a view of its own; shorter data costs less to copy than a chunk of its own.
const MIN_VIEW_BYTES = 16_384;

/** Collects output as chunks: views of existing bytes, and new bytes written into a buffer; `offset` is the position of the next byte. */
export class PdfEmitter {
  private readonly chunks: Array<EmittedPart> = [];
  private flushed = 0;
  private hashing: { readonly hash: Md5; readonly start: number } | undefined;
  writer: ByteWriter = new ByteWriter();

  get offset(): number {
    return this.flushed + this.writer.length;
  }

  /** Feeds `hash` every byte emitted from the current offset on, as it is emitted, so that a produced stream is generated once for both its length and the hash. */
  hashFrom(hash: Md5): void {
    this.hashing = { hash, start: this.offset };
  }

  /** Finishes the current chunk, stops hashing and returns the hash given to `hashFrom`, which has then been fed every byte emitted since. */
  hashed(): Md5 | undefined {
    this.flush();
    const hash = this.hashing?.hash;
    this.hashing = undefined;
    return hash;
  }

  // Feeds the part of `bytes`, emitted at offset `at`, that lies at or after the start of the hash.
  private feed(bytes: Uint8Array, at: number): void {
    if (this.hashing === undefined) {
      return;
    }
    const skip = this.hashing.start - at;
    if (skip < bytes.length) {
      this.hashing.hash.update(skip > 0 ? bytes.subarray(skip) : bytes);
    }
  }

  /** Ends the current chunk, so that the next byte starts a new one; `writer` is then a new buffer. */
  flush(): void {
    if (this.writer.length === 0) {
      return;
    }
    const bytes = this.writer.toUint8Array();
    this.feed(bytes, this.flushed);
    this.chunks.push(bytes);
    this.flushed += bytes.length;
    this.writer = new ByteWriter();
  }

  /** Emits existing bytes as their own chunk, without copying them. */
  view(bytes: Uint8Array): void {
    checkByteLength(bytes);
    if (bytes.length === 0) {
      return;
    }
    this.flush();
    this.feed(bytes, this.flushed);
    this.chunks.push(bytes);
    this.flushed += bytes.length;
  }

  /** Emits each span directly, or copies a contiguous array shorter than 16,384 bytes into the syntax buffer. */
  data(bytes: StreamBytes): void {
    if (!isUint8Array(bytes)) {
      for (const span of streamSpans(bytes)) {
        this.view(span);
      }
    } else if (checkByteLength(bytes).length >= MIN_VIEW_BYTES) {
      this.view(bytes);
    } else {
      this.writer.writeBytes(bytes);
    }
  }

  /** Reserves the space of a repeatable stream without retaining its bytes, and returns its length. The stream is generated once to measure it and feed any hash, unless `measured` gives its length and no hash is being fed. */
  produced(produce: () => Generator<Uint8Array>, measured?: number): number {
    this.flush();
    let length = 0;
    if (measured !== undefined && this.hashing === undefined) {
      length = measured;
    } else {
      for (const chunk of produce()) {
        this.feed(chunk, this.flushed + length);
        length += chunk.length;
      }
    }
    this.chunks.push({ length, produce });
    this.flushed += length;
    return length;
  }

  finishParts(): ReadonlyArray<EmittedPart> {
    this.flush();
    return this.chunks;
  }

  /** The chunks emitted so far, finishing the current buffer. */
  finish(): Array<Uint8Array> {
    this.flush();
    const bytes = this.chunks.filter(part => isUint8Array(part));
    if (bytes.length !== this.chunks.length) {
      throw new Error('produced output requires a streamed save');
    }
    return bytes;
  }
}
