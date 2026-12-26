import type { WorkMeter } from '../error/workBudget.ts';

import { allocateBytes } from '../error/allocation.ts';
import { InvalidArgumentError } from '../error/invalidArgumentError.ts';

import { isUint8Array, isUint8ClampedArray } from './isUint8Array.ts';

const prototype = Reflect.getPrototypeOf(Uint8Array.prototype);
// ECMA-262, 23.2.3.2: the typed array's buffer getter returns its backing buffer from an internal slot.
const bufferOf: ((this: Uint8Array | Uint8ClampedArray) => ArrayBufferLike) | null | undefined =
  prototype && Reflect.getOwnPropertyDescriptor(prototype, 'buffer')?.get;
const offsetOf = prototype && Reflect.getOwnPropertyDescriptor(prototype, 'byteOffset')?.get;
const lengthOf = prototype && Reflect.getOwnPropertyDescriptor(prototype, 'byteLength')?.get;
const resizableOf = Reflect.getOwnPropertyDescriptor(ArrayBuffer.prototype, 'resizable')?.get;
const bufferLengthOf = Reflect.getOwnPropertyDescriptor(ArrayBuffer.prototype, 'byteLength')?.get;

const detachedInput = (): InvalidArgumentError =>
  new InvalidArgumentError('an input buffer was detached or resized below the retained byte range', 'detached-input');

const isFixedArrayBuffer = (buffer: ArrayBufferLike): boolean => {
  // ECMA-262, 25.1.6.1 and 25.1.6.5: both getters reject shared buffers, and resizable reports whether the buffer can resize.
  try {
    return resizableOf === undefined ? typeof bufferLengthOf?.call(buffer) === 'number' : !resizableOf.call(buffer);
  } catch (error: unknown) {
    if (error instanceof TypeError) {
      return false;
    }
    throw error;
  }
};

const checkEmptyView = (bytes: Uint8Array | Uint8ClampedArray): void => {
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

const unsupportedInput = (): InvalidArgumentError => new InvalidArgumentError('input must be a Uint8Array or Uint8ClampedArray', 'invalid-stream-data');

/** Makes a plain, fixed-length view of input bytes without consulting properties of the supplied view. A value of any other type, another typed array included, throws InvalidArgumentError with reason `invalid-stream-data`. */
export const borrowBytes = (bytes: Uint8Array | Uint8ClampedArray): Uint8Array => {
  if (!isUint8Array(bytes) && !isUint8ClampedArray(bytes)) {
    throw unsupportedInput();
  }
  const buffer = bufferOf?.call(bytes);
  const offset: unknown = offsetOf?.call(bytes);
  const length: unknown = lengthOf?.call(bytes);
  if (buffer === undefined || typeof offset !== 'number' || typeof length !== 'number') {
    throw unsupportedInput();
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
  if (isFixedArrayBuffer(view.buffer)) {
    if (Reflect.getPrototypeOf(bytes) === Uint8Array.prototype) {
      return bytes;
    }
    return view;
  }
  meter?.charge(view.length);
  const copy = allocateBytes(view.length, 'the copy of the input bytes');
  copy.set(view);
  return copy;
};
