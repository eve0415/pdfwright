import { md5 } from '@pdfwright/core';

import { allocateBytes } from '../allocateBytes.ts';

import { escapeNativeString } from './nativeString.ts';

export type NativeToken = string | { readonly utf8: string };

export interface NativeWriter {
  readonly offset: number;
  line: (...tokens: ReadonlyArray<NativeToken>) => void;
  raw: (bytes: Uint8Array) => void;
  /** Writes a raster plane's bytes, which `digest` counts as `identity`, the MD5 digest of the samples the plane holds. */
  plane: (bytes: Uint8Array, identity: Uint8Array) => void;
  finish: () => Uint8Array;
  /** The MD5 digest of everything written so far, with each plane counted as its identity rather than its bytes. */
  digest: () => Uint8Array;
}

const encoder = new TextEncoder();

const tokenBytes = (token: NativeToken): Uint8Array => {
  if (typeof token === 'string') {
    return encoder.encode(token);
  }
  return escapeNativeString(token.utf8);
};

const joined = (chunks: ReadonlyArray<Uint8Array>, length: number): Uint8Array => {
  const output = allocateBytes(length, 'the native data');
  let position = 0;
  for (const chunk of chunks) {
    output.set(chunk, position);
    position += chunk.length;
  }
  return output;
};

export const createNativeWriter = (): NativeWriter => {
  const chunks: Array<Uint8Array> = [];
  // What `digest` hashes: the chunks, with each plane replaced by its identity.
  const identities: Array<Uint8Array> = [];
  let offset = 0;
  const raw = (bytes: Uint8Array): void => {
    chunks.push(bytes);
    identities.push(bytes);
    offset += bytes.length;
  };
  const plane = (bytes: Uint8Array, identity: Uint8Array): void => {
    chunks.push(bytes);
    identities.push(identity);
    offset += bytes.length;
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
  const finish = (): Uint8Array => joined(chunks, offset);
  const digest = (): Uint8Array =>
    md5(
      joined(
        identities,
        identities.reduce((total, chunk) => total + chunk.length, 0),
      ),
    );
  return {
    get offset() {
      return offset;
    },
    line,
    raw,
    plane,
    finish,
    digest,
  };
};
