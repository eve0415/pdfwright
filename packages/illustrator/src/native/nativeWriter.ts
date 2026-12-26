import type { DeflateOptions, FlateRun, FlateRunEncoder } from '@pdfwright/core/codec';

import { InvalidArgumentError } from '@pdfwright/core';
import { createFlateRunEncoder, createMd5, allocateBytes, isUint8Array } from '@pdfwright/core/codec';

import { escapeNativeString } from '../syntax/nativeString.ts';

export type NativeToken = string | { readonly utf8: string };

/** A raster plane as the native copy stores it, made in pieces or as a compressed run only when it is asked for. */
export interface NativePlane {
  readonly byteLength: number;
  /** The MD5 digest the plane's identifier is made from: of the samples the raster gives, which differ from the plane's bytes when they are stored inverted, or, for a plane made without a digest, of its Adler-32 checksum and byte length. */
  readonly identity: Uint8Array;
  /** The plane's bytes in order, `byteLength` of them, each piece made as it is read. */
  readonly pieces: () => Iterable<Uint8Array>;
  readonly run: () => FlateRun;
}

type NativeChunk = Uint8Array | NativePlane;

export interface NativeWriter {
  readonly offset: number;
  line: (...tokens: ReadonlyArray<NativeToken>) => void;
  raw: (bytes: Uint8Array) => void;
  /** Writes a raster plane, which `digest` counts as its identity. */
  plane: (plane: NativePlane) => void;
  /** Writes what another writer has written so far, sharing its planes. `digest` counts it as `knownDigest`, its digest, where that is given, rather than reading it again. */
  append: (writer: NativeWriter, knownDigest?: Uint8Array) => void;
  readonly chunks: ReadonlyArray<NativeChunk>;
  finish: () => Uint8Array;
  /** The first `length` bytes, which may end anywhere in the text before the first plane; reaching a plane before `length` throws. */
  prefix: (length: number) => Uint8Array;
  /** The MD5 digest of everything written so far, with each plane counted as its identity rather than its bytes, and appended data as its known digest. */
  digest: () => Uint8Array<ArrayBuffer>;
  /** Everything written so far as compressed runs in order, one for each plane and one for each stretch of text between planes, the text compressed at the level the options give, 6 by default. */
  runs: (options?: DeflateOptions) => Array<FlateRun>;
}

// Text is collected into batches of this many bytes, so that a line costs no array of its own.
const BATCH_BYTES = 65_536;

const encoder = new TextEncoder();

export const createNativeWriter = (): NativeWriter => {
  const chunks: Array<NativeChunk> = [];
  let offset = 0;
  let batch = new Uint8Array(BATCH_BYTES);
  let used = 0;
  // The chunks a known digest stands for, by the index of the first: the index after the last, and the digest.
  const digested = new Map<number, { readonly end: number; readonly digest: Uint8Array }>();
  // A full batch is pushed and replaced, and a partial one is pushed as a copy, so a chunk once pushed is never written again, even after another writer has appended it.
  const flush = (): void => {
    if (used === BATCH_BYTES) {
      chunks.push(batch);
      batch = new Uint8Array(BATCH_BYTES);
    } else if (used > 0) {
      chunks.push(batch.slice(0, used));
    }
    used = 0;
  };
  // A store past the end of a typed array does nothing (ECMA-262 16th edition (ES2025), TypedArraySetElement), so a full batch is flushed before the next byte is stored.
  const byte = (value: number): void => {
    if (used === BATCH_BYTES) {
      flush();
    }
    batch[used] = value;
    used += 1;
    offset += 1;
  };
  const copy = (bytes: Uint8Array): void => {
    let from = 0;
    while (from < bytes.length) {
      if (used === BATCH_BYTES) {
        flush();
      }
      const take = Math.min(bytes.length - from, BATCH_BYTES - used);
      batch.set(bytes.subarray(from, from + take), used);
      used += take;
      from += take;
    }
    offset += bytes.length;
  };
  // `encodeInto` never splits a scalar value and stops where the next one does not fit (WHATWG Encoding Standard, TextEncoder encodeInto), so the rest of the string goes on in the next batch.
  const text = (value: string): void => {
    let rest = value;
    for (;;) {
      if (used === BATCH_BYTES) {
        flush();
      }
      const { read, written } = encoder.encodeInto(rest, batch.subarray(used));
      used += written;
      offset += written;
      if (read === rest.length) {
        return;
      }
      flush();
      rest = rest.slice(read);
    }
  };
  const raw = (bytes: Uint8Array): void => {
    if (bytes.length < BATCH_BYTES) {
      copy(bytes);
      return;
    }
    flush();
    chunks.push(bytes);
    offset += bytes.length;
  };
  const plane = (value: NativePlane): void => {
    flush();
    chunks.push(value);
    offset += value.byteLength;
  };
  const append = (writer: NativeWriter, knownDigest?: Uint8Array): void => {
    flush();
    if (knownDigest !== undefined && writer.chunks.length > 0) {
      digested.set(chunks.length, { end: chunks.length + writer.chunks.length, digest: knownDigest });
    }
    for (const chunk of writer.chunks) {
      chunks.push(chunk);
    }
    offset += writer.offset;
  };
  const line = (...tokens: ReadonlyArray<NativeToken>): void => {
    const [only] = tokens;
    // Most lines are one string, encoded with its CR in one call.
    if (tokens.length === 1 && typeof only === 'string') {
      text(`${only}\r`);
      return;
    }
    for (const [index, token] of tokens.entries()) {
      if (index > 0) {
        byte(32);
      }
      if (typeof token === 'string') {
        text(token);
      } else {
        copy(escapeNativeString(token.utf8));
      }
    }
    byte(13);
  };
  const finish = (): Uint8Array => {
    flush();
    const output = allocateBytes(offset, 'the native data');
    let position = 0;
    for (const chunk of chunks) {
      for (const piece of isUint8Array(chunk) ? [chunk] : chunk.pieces()) {
        output.set(piece, position);
        position += piece.length;
      }
    }
    return output;
  };
  const prefix = (length: number): Uint8Array => {
    flush();
    const output = allocateBytes(length, 'the native metadata');
    let position = 0;
    for (const chunk of chunks) {
      if (position === length) {
        break;
      }
      if (!isUint8Array(chunk)) {
        throw new InvalidArgumentError('the native prefix must end before any plane');
      }
      const take = Math.min(chunk.length, length - position);
      output.set(chunk.subarray(0, take), position);
      position += take;
    }
    return output;
  };
  const digest = (): Uint8Array<ArrayBuffer> => {
    flush();
    const hash = createMd5();
    let read = 0;
    for (const [index, chunk] of chunks.entries()) {
      const known = digested.get(index);
      if (known !== undefined) {
        hash.update(known.digest);
        read = known.end;
      } else if (index >= read) {
        hash.update(isUint8Array(chunk) ? chunk : chunk.identity);
      }
    }
    return hash.digest();
  };
  const runs = (options?: DeflateOptions): Array<FlateRun> => {
    flush();
    const output: Array<FlateRun> = [];
    let run: FlateRunEncoder | undefined;
    for (const chunk of chunks) {
      if (isUint8Array(chunk)) {
        // Nothing reads the digest of a run of text: `digest` counts the text itself.
        run ??= createFlateRunEncoder({ ...options, md5: false });
        run.push(chunk);
      } else {
        if (run !== undefined) {
          output.push(run.finish());
          run = undefined;
        }
        output.push(chunk.run());
      }
    }
    if (run !== undefined) {
      output.push(run.finish());
    }
    return output;
  };
  return {
    get offset() {
      return offset;
    },
    get chunks() {
      flush();
      return chunks;
    },
    line,
    raw,
    plane,
    append,
    finish,
    prefix,
    digest,
    runs,
  };
};
