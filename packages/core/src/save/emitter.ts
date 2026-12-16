import type { Md5 } from '../hash/md5.ts';
import type { SourceRange, StreamBytes } from '../object/streamBytes.ts';
import type { SourceReader } from '../parse/sourcePages.ts';

import { ByteWriter } from '../bytes/byteWriter.ts';
import { checkByteLength } from '../bytes/fixedBytes.ts';
import { isUint8Array } from '../bytes/isUint8Array.ts';
import { pollStop } from '../document/operation.ts';
import { isSourceStreamBytes, streamSpans } from '../object/streamBytes.ts';

/** A repeatable stream of `length` bytes, generated again on every read. */
export interface ProducedPart {
  readonly length: number;
  readonly produce: () => Generator<Uint8Array>;
}

/** `length` bytes of a source read on demand from `start`, read again on every read through the source's reads past its page cache, one new array per page they touch. */
export interface SourcePart {
  readonly length: number;
  readonly reader: SourceReader;
  readonly start: number;
}

export type EmittedPart = Uint8Array | ProducedPart | SourcePart;

export const emittedChunks = function* (parts: ReadonlyArray<EmittedPart>): Generator<Uint8Array> {
  for (const part of parts) {
    if (isUint8Array(part)) {
      yield part;
    } else if ('produce' in part) {
      yield* part.produce();
    } else {
      // A source read charges only the source-read budget, which asks no stop check, so each page asks it here before the next is read.
      for (const piece of part.reader.pieces(part.start, part.start + part.length)) {
        pollStop();
        yield piece;
      }
    }
  }
};

/** What an emitter does with stream data still in a source read in pages: reads it into arrays as it is emitted, or leaves it in the source as a part read with each read of the output. */
export type SourceData = 'read' | 'part';

// Stream data at least this long is emitted as a view of its own; shorter data costs less to copy than a chunk of its own.
const MIN_VIEW_BYTES = 16_384;

/** Collects output as chunks: views of existing bytes, and new bytes written into a buffer; `offset` is the position of the next byte. */
export class PdfEmitter {
  private readonly sourceData: SourceData;
  private readonly chunks: Array<EmittedPart> = [];
  private flushed = 0;
  private hashing: { readonly hash: Md5; readonly start: number } | undefined;
  writer: ByteWriter = new ByteWriter();

  constructor(sourceData: SourceData = 'read') {
    this.sourceData = sourceData;
  }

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

  /** Emits data still in a source read in pages as a part when the emitter leaves such data in the source, else each span directly, or copies a contiguous array shorter than 16,384 bytes into the syntax buffer. */
  data(bytes: StreamBytes): void {
    if (this.sourceData === 'part' && isSourceStreamBytes(bytes)) {
      this.source(bytes.range());
    } else if (!isUint8Array(bytes)) {
      for (const span of streamSpans(bytes)) {
        this.view(span);
      }
    } else if (checkByteLength(bytes).length >= MIN_VIEW_BYTES) {
      this.view(bytes);
    } else {
      this.writer.writeBytes(bytes);
    }
  }

  /** Reserves the space of a range of a source read in pages without reading it, unless a hash is being fed, which reads the range once now. */
  source({ reader, start, end }: SourceRange): void {
    this.flush();
    if (this.hashing !== undefined) {
      let at = this.flushed;
      for (const piece of reader.pieces(start, end)) {
        this.feed(piece, at);
        at += piece.length;
      }
    }
    this.chunks.push({ length: end - start, reader, start });
    this.flushed += end - start;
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
