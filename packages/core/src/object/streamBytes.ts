import type { WorkMeter } from '../error/workBudget.ts';

import { borrowBytes, checkByteLength, fixedBytes } from '../bytes/fixedBytes.ts';
import { isUint8Array } from '../bytes/isUint8Array.ts';
import { InvalidArgumentError } from '../error/invalidArgumentError.ts';

/** The bytes of one stream, in order, held by two or more nonempty spans. */
export interface SegmentedStreamBytes {
  /** The sum of the spans' byte lengths. */
  readonly byteLength: number;
  /** The spans in stream order. The same backing buffer may occur more than once. */
  readonly spans: ReadonlyArray<Uint8Array>;
}

/** The bytes of one stream, in a single array or in ordered spans. */
export type StreamBytes = Uint8Array | SegmentedStreamBytes;

/** Returns the original array for contiguous data or copies the spans in order into one new array, charging the copy to the supplied meter when present. */
export const contiguousStreamBytes = (bytes: StreamBytes, meter?: Pick<WorkMeter, 'charge'>): Uint8Array => {
  if (isUint8Array(bytes)) {
    return checkByteLength(bytes);
  }
  const input = retainStreamBytes(bytes);
  meter?.charge(input.byteLength);
  const joined = new Uint8Array(input.byteLength);
  let offset = 0;
  for (const span of streamSpans(input)) {
    joined.set(span, offset);
    offset += span.byteLength;
  }
  return joined;
};

type CopyMeter = Pick<WorkMeter, 'charge'>;

/** The estimated space of a segmented value's wrapper and views. */
export const streamDescriptorBytes = (count: number): number => (count > 1 ? 128 + 256 * count : 0);

/** The arrays holding the encoded bytes, in stream order. */
export const streamSpans = (bytes: StreamBytes): ReadonlyArray<Uint8Array> => {
  if (isUint8Array(bytes)) {
    return [checkByteLength(bytes)];
  }
  for (const span of bytes.spans) {
    checkByteLength(span);
  }
  return bytes.spans;
};

const retained = new WeakSet<SegmentedStreamBytes>();

/** Uses an internal span descriptor or snapshots a descriptor supplied by the caller. */
export const readStreamBytes = (bytes: StreamBytes): StreamBytes =>
  isUint8Array(bytes) ? checkByteLength(bytes) : retained.has(bytes) ? bytes : retainStreamBytes(bytes);

/** Builds stream data from owned descriptors of nonempty spans, preserving the contiguous representation whenever possible. */
export const streamBytesFromSpans = (spans: ReadonlyArray<Uint8Array>, byteLength: number): StreamBytes => {
  const [first] = spans;
  if (spans.length < 2) {
    return first ?? new Uint8Array();
  }
  const bytes = Object.freeze({ byteLength, spans: Object.freeze(spans) });
  retained.add(bytes);
  return bytes;
};

const invalidStreamData = (): InvalidArgumentError =>
  new InvalidArgumentError('stream data must contain two or more nonempty Uint8Array spans whose lengths sum to byteLength', 'invalid-stream-data');

/** Snapshots segmented descriptors and their views, borrowing each span at its current length. */
export const retainStreamBytes = (bytes: unknown, meter?: CopyMeter): StreamBytes => {
  if (isUint8Array(bytes)) {
    return fixedBytes(bytes, meter);
  }
  if (typeof bytes !== 'object' || bytes === null || !('spans' in bytes)) {
    throw new InvalidArgumentError('stream data must be a Uint8Array or segmented stream bytes', 'invalid-stream-data');
  }
  if (!('byteLength' in bytes)) {
    throw invalidStreamData();
  }
  const { spans: suppliedSpans, byteLength } = bytes;
  if (!Array.isArray(suppliedSpans) || suppliedSpans.length < 2 || !Number.isSafeInteger(byteLength)) {
    throw invalidStreamData();
  }
  const candidates: ReadonlyArray<unknown> = suppliedSpans;
  const count = candidates.length;
  meter?.charge(streamDescriptorBytes(count));
  let length = 0;
  const spans: Array<Uint8Array> = [];
  for (let index = 0; index < count; index++) {
    const span = candidates[index];
    if (!isUint8Array(span)) {
      throw invalidStreamData();
    }
    const view = borrowBytes(span);
    if (view.length === 0) {
      throw invalidStreamData();
    }
    length += view.length;
    spans.push(view);
  }
  if (length !== byteLength) {
    throw invalidStreamData();
  }
  return streamBytesFromSpans(spans, length);
};

/** Makes one owned copy of each array, keeping the span boundaries. */
export const copyStreamBytes = (bytes: StreamBytes, meter: CopyMeter): StreamBytes => {
  meter.charge(bytes.byteLength);
  if (isUint8Array(bytes)) {
    return Uint8Array.from(checkByteLength(bytes));
  }
  meter.charge(streamDescriptorBytes(bytes.spans.length));
  return streamBytesFromSpans(
    streamSpans(bytes).map(span => Uint8Array.from(span)),
    bytes.byteLength,
  );
};

/** Compares encoded byte sequences without copying, even when their span boundaries differ. */
export const sameStreamBytes = (left: StreamBytes, right: StreamBytes): boolean => {
  if (left === right) {
    streamSpans(left);
    return true;
  }
  const leftSpans = streamSpans(left);
  const rightSpans = streamSpans(right);
  if (left.byteLength !== right.byteLength) {
    return false;
  }
  if (isUint8Array(left) && isUint8Array(right)) {
    return (left.buffer === right.buffer && left.byteOffset === right.byteOffset) || left.every((byte, index) => byte === right[index]);
  }
  let index = 0;
  let offset = 0;
  for (const span of leftSpans) {
    let start = 0;
    while (start < span.byteLength) {
      const other = rightSpans[index];
      if (other === undefined) {
        return false;
      }
      const length = Math.min(span.byteLength - start, other.byteLength - offset);
      for (let byte = 0; byte < length; byte++) {
        if (span[start + byte] !== other[offset + byte]) {
          return false;
        }
      }
      start += length;
      offset += length;
      if (offset === other.byteLength) {
        index++;
        offset = 0;
      }
    }
  }
  return true;
};
