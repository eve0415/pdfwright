import { latin1Text } from '@pdfwright/core/testing';

import { artboardEntry, withArtboards } from './nativeBuilder.ts';

export const encoder: TextEncoder = new TextEncoder();

const matchesAt = (bytes: Uint8Array, pattern: Uint8Array, start: number): boolean => pattern.every((byte, index) => bytes[start + index] === byte);

// The byte offset of the first occurrence of `needle`, searched in bytes because the raster planes are not UTF-8.
export const offsetOf = (bytes: Uint8Array, needle: string): number => {
  const pattern = encoder.encode(needle);
  for (let start = 0; start + pattern.length <= bytes.length; start++) {
    if (matchesAt(bytes, pattern, start)) {
      return start;
    }
  }
  return -1;
};

// Replaces the first occurrence of a needle, failing when it is absent so that a fixture cannot silently stay valid.
export const edited = (bytes: Uint8Array, needle: string, replacement: string | Uint8Array): Uint8Array => {
  const index = offsetOf(bytes, needle);
  if (index === -1) {
    throw new Error(`fixture bytes are missing ${JSON.stringify(needle)}`);
  }
  const inserted = typeof replacement === 'string' ? encoder.encode(replacement) : replacement;
  const output = new Uint8Array(bytes.length - encoder.encode(needle).length + inserted.length);
  output.set(bytes.subarray(0, index));
  output.set(inserted, index);
  output.set(bytes.subarray(index + encoder.encode(needle).length), index + inserted.length);
  return output;
};

// Moves the one artboard of native data this package wrote to the given edges, left, bottom, right and top, in its artboard array and its cropmarks alike.
export const moved = (bytes: Uint8Array, edges: readonly [number, number, number, number]): Uint8Array => {
  const [left, bottom, right, top] = edges;
  return withArtboards(bytes, [artboardEntry({ left, bottom, right, top })], edges);
};

export const thrown = (action: () => void): Error | undefined => {
  try {
    action();
  } catch (error: unknown) {
    if (error instanceof Error) {
      return error;
    }
    throw error;
  }
  return undefined;
};

// The offset of the line that follows `before`, a needle that ends with a CR.
export const offsetAfter = (bytes: Uint8Array, before: string): number => offsetOf(bytes, before) + encoder.encode(before).length;
export const atOffset = (offset: number): RegExp => new RegExp(String.raw`native byte ${String(offset)}\b`, 'u');
// The offset of the line that holds `needle`.
export const lineStart = (bytes: Uint8Array, needle: string): number => bytes.lastIndexOf(13, offsetOf(bytes, needle)) + 1;

// The offset of the whole line or lines `start`, so that 6 10 m is not found inside 26 10 m.
export const startOf = (bytes: Uint8Array, start: string): number => offsetOf(bytes, `\r${start}\r`) + 1;

export const lastLine = (bytes: Uint8Array, needle: string): number => latin1Text(bytes).lastIndexOf(needle);
