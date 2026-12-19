import type { FlateRun, FlateRunEncoder } from '@pdfwright/core';

import { InvalidArgumentError, createFlateRunEncoder, md5 } from '@pdfwright/core';

import { allocateBytes } from '../allocateBytes.ts';
import { isUint8Array } from '../isUint8Array.ts';

import { escapeNativeString } from './nativeString.ts';

export type NativeToken = string | { readonly utf8: string };

/** A raster plane as the native copy stores it, made in an array or as a compressed run only when it is asked for. */
export interface NativePlane {
  readonly byteLength: number;
  /** The MD5 digest of the samples the plane holds, which differ from its bytes when they are stored inverted. */
  readonly identity: Uint8Array;
  readonly bytes: () => Uint8Array;
  readonly run: () => FlateRun;
}

type NativeChunk = Uint8Array | NativePlane;

export interface NativeWriter {
  readonly offset: number;
  line: (...tokens: ReadonlyArray<NativeToken>) => void;
  raw: (bytes: Uint8Array) => void;
  /** Writes a raster plane, which `digest` counts as its identity. */
  plane: (plane: NativePlane) => void;
  /** Writes what another writer has written so far, sharing its planes. */
  append: (writer: NativeWriter) => void;
  readonly chunks: ReadonlyArray<NativeChunk>;
  finish: () => Uint8Array;
  /** The first `length` bytes, which must end before any plane. */
  prefix: (length: number) => Uint8Array;
  /** The MD5 digest of everything written so far, with each plane counted as its identity rather than its bytes. */
  digest: () => Uint8Array;
  /** Everything written so far as compressed runs in order, one for each plane and one for each stretch of text between planes. */
  runs: () => Array<FlateRun>;
}

const encoder = new TextEncoder();

const tokenBytes = (token: NativeToken): Uint8Array => {
  if (typeof token === 'string') {
    return encoder.encode(token);
  }
  return escapeNativeString(token.utf8);
};

export const createNativeWriter = (): NativeWriter => {
  const chunks: Array<NativeChunk> = [];
  let offset = 0;
  const raw = (bytes: Uint8Array): void => {
    chunks.push(bytes);
    offset += bytes.length;
  };
  const plane = (value: NativePlane): void => {
    chunks.push(value);
    offset += value.byteLength;
  };
  const append = (writer: NativeWriter): void => {
    for (const chunk of writer.chunks) {
      chunks.push(chunk);
    }
    offset += writer.offset;
  };
  const line = (...tokens: ReadonlyArray<NativeToken>): void => {
    for (const [index, token] of tokens.entries()) {
      if (index > 0) {
        raw(new Uint8Array([32]));
      }
      raw(tokenBytes(token));
    }
    raw(new Uint8Array([13]));
  };
  const finish = (): Uint8Array => {
    const output = allocateBytes(offset, 'the native data');
    let position = 0;
    for (const chunk of chunks) {
      output.set(isUint8Array(chunk) ? chunk : chunk.bytes(), position);
      position += chunk.byteLength;
    }
    return output;
  };
  const prefix = (length: number): Uint8Array => {
    const output = allocateBytes(length, 'the native metadata');
    let position = 0;
    for (const chunk of chunks) {
      if (position === length) {
        break;
      }
      if (!isUint8Array(chunk) || position + chunk.length > length) {
        throw new InvalidArgumentError('the native prefix must end between two pieces of text');
      }
      output.set(chunk, position);
      position += chunk.length;
    }
    return output;
  };
  const digest = (): Uint8Array => {
    const parts = chunks.map(chunk => (isUint8Array(chunk) ? chunk : chunk.identity));
    const input = allocateBytes(
      parts.reduce((total, part) => total + part.length, 0),
      'the native text',
    );
    let position = 0;
    for (const part of parts) {
      input.set(part, position);
      position += part.length;
    }
    return md5(input);
  };
  const runs = (): Array<FlateRun> => {
    const output: Array<FlateRun> = [];
    let text: FlateRunEncoder | undefined;
    for (const chunk of chunks) {
      if (isUint8Array(chunk)) {
        text ??= createFlateRunEncoder();
        text.push(chunk);
      } else {
        if (text !== undefined) {
          output.push(text.finish());
          text = undefined;
        }
        output.push(chunk.run());
      }
    }
    if (text !== undefined) {
      output.push(text.finish());
    }
    return output;
  };
  return {
    get offset() {
      return offset;
    },
    chunks,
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
