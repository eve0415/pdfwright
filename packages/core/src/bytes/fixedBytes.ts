import type { WorkMeter } from '../error/workBudget.ts';

import { InvalidArgumentError } from '../error/invalidArgumentError.ts';

const prototype = Reflect.getPrototypeOf(Uint8Array.prototype);
const bufferOf = prototype && Reflect.getOwnPropertyDescriptor(prototype, 'buffer')?.get;
const offsetOf = prototype && Reflect.getOwnPropertyDescriptor(prototype, 'byteOffset')?.get;
const lengthOf = prototype && Reflect.getOwnPropertyDescriptor(prototype, 'byteLength')?.get;

const detachedInput = (): InvalidArgumentError =>
  new InvalidArgumentError('an input buffer was detached or resized below the retained byte range', 'detached-input');

const isBuffer = (value: unknown): value is ArrayBufferLike => {
  const tag = Object.prototype.toString.call(value);
  return tag === '[object ArrayBuffer]' || tag === '[object SharedArrayBuffer]';
};

const checkEmptyView = (bytes: Uint8Array): void => {
  // ECMA-262, 23.2.3.1: at validates the receiver before checking the index, distinguishing an empty array from a detached or out-of-bounds view.
  try {
    Uint8Array.prototype.at.call(bytes, 0);
  } catch (error: unknown) {
    if (error instanceof TypeError) {
      throw detachedInput();
    }
    throw error;
  }
};

/** Makes a plain, fixed-length view of input bytes without consulting properties of the supplied view. */
export const borrowBytes = (bytes: Uint8Array): Uint8Array => {
  const buffer: unknown = bufferOf?.call(bytes);
  const offset: unknown = offsetOf?.call(bytes);
  const length: unknown = lengthOf?.call(bytes);
  if (!isBuffer(buffer) || typeof offset !== 'number' || typeof length !== 'number') {
    throw new InvalidArgumentError('input must be a Uint8Array', 'invalid-stream-data');
  }
  if (length === 0) {
    checkEmptyView(bytes);
  }
  return new Uint8Array(buffer, offset, length);
};

/** Checks a retained view before reading it. A fixed-length view that falls out of bounds reports length zero. */
export const checkByteLength = <Backing extends ArrayBufferLike>(bytes: Uint8Array<Backing>, length?: number): Uint8Array<Backing> => {
  const actual = bytes.length;
  if (length !== undefined && actual !== length) {
    throw detachedInput();
  }
  if (actual === 0) {
    checkEmptyView(bytes);
  }
  return bytes;
};

/** Keeps a plain contiguous input in fixed-length memory, or snapshots its view or bytes when necessary. */
export const fixedBytes = (bytes: Uint8Array, meter?: Pick<WorkMeter, 'charge'>): Uint8Array => {
  const view = borrowBytes(bytes);
  const { buffer } = view;
  if (Object.prototype.toString.call(buffer) === '[object ArrayBuffer]' && !('resizable' in buffer && buffer.resizable)) {
    if (Reflect.getPrototypeOf(bytes) === Uint8Array.prototype) {
      return bytes;
    }
    return view;
  }
  meter?.charge(view.length);
  return new Uint8Array(view);
};
