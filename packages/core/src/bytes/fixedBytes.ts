import type { WorkMeter } from '../error/workBudget.ts';

import { InvalidArgumentError } from '../error/invalidArgumentError.ts';

const prototype = Reflect.getPrototypeOf(Uint8Array.prototype);
const bufferOf = prototype && Reflect.getOwnPropertyDescriptor(prototype, 'buffer')?.get;
const offsetOf = prototype && Reflect.getOwnPropertyDescriptor(prototype, 'byteOffset')?.get;
const lengthOf = prototype && Reflect.getOwnPropertyDescriptor(prototype, 'byteLength')?.get;
const lengths = new WeakMap<Uint8Array, number>();

const detachedInput = (): InvalidArgumentError =>
  new InvalidArgumentError('an input buffer was detached or resized below the retained byte range', 'detached-input');

const isBuffer = (value: unknown): value is ArrayBufferLike => {
  const tag = Object.prototype.toString.call(value);
  return tag === '[object ArrayBuffer]' || tag === '[object SharedArrayBuffer]';
};

/** Makes a plain, fixed-length view of input bytes without consulting properties of the supplied view. */
export const borrowBytes = (bytes: Uint8Array): Uint8Array => {
  const buffer: unknown = bufferOf?.call(bytes);
  const offset: unknown = offsetOf?.call(bytes);
  const length: unknown = lengthOf?.call(bytes);
  if (!isBuffer(buffer) || typeof offset !== 'number' || typeof length !== 'number') {
    throw new InvalidArgumentError('input must be a Uint8Array', 'invalid-stream-data');
  }
  const expected = lengths.get(bytes);
  if (expected !== undefined && expected !== length) {
    throw detachedInput();
  }
  let view: Uint8Array;
  try {
    view = new Uint8Array(buffer, offset, length);
  } catch (error: unknown) {
    if (error instanceof TypeError) {
      throw detachedInput();
    }
    throw error;
  }
  lengths.set(view, length);
  return view;
};

/** Records a range borrowed from a plain view. */
export const borrowRange = (bytes: Uint8Array, start: number, end: number): Uint8Array => {
  const range = bytes.subarray(start, end);
  if (lengths.has(bytes)) {
    lengths.set(range, range.length);
  }
  return range;
};

/** Checks a retained view before reading it, including views whose length became zero after ingress. */
export const checkByteLength = (bytes: Uint8Array, length: number | undefined = lengths.get(bytes)): Uint8Array => {
  if (length !== undefined && (bytes.length !== length || (length === 0 && 'detached' in bytes.buffer && bytes.buffer.detached))) {
    throw detachedInput();
  }
  return bytes;
};

/** Keeps a plain contiguous input in fixed-length memory, or snapshots its view or bytes when necessary. */
export const fixedBytes = (bytes: Uint8Array, meter?: Pick<WorkMeter, 'charge'>): Uint8Array => {
  const view = borrowBytes(bytes);
  const { buffer } = view;
  if (Object.prototype.toString.call(buffer) === '[object ArrayBuffer]' && !('resizable' in buffer && buffer.resizable)) {
    if (Reflect.getPrototypeOf(bytes) === Uint8Array.prototype) {
      lengths.set(bytes, view.length);
      return bytes;
    }
    return view;
  }
  meter?.charge(view.length);
  return new Uint8Array(view);
};
