import type { WorkMeter } from '../error/workBudget.ts';

import { fixedBytes } from '../bytes/fixedBytes.ts';
import { isUint8Array } from '../bytes/isUint8Array.ts';
import { InvalidArgumentError } from '../error/invalidArgumentError.ts';
import { createMd5, md5 } from '../hash/md5.ts';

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
    return bytes;
  }
  meter?.charge(bytes.byteLength);
  const joined = new Uint8Array(bytes.byteLength);
  let offset = 0;
  for (const span of bytes.spans) {
    joined.set(span, offset);
    offset += span.byteLength;
  }
  return joined;
};

type CopyMeter = Pick<WorkMeter, 'charge'>;

/** The estimated space of a segmented value's wrapper and views. */
export const streamDescriptorBytes = (count: number): number => (count > 1 ? 128 + 256 * count : 0);

/** The arrays holding the encoded bytes, in stream order. */
export const streamSpans = (bytes: StreamBytes): ReadonlyArray<Uint8Array> => (isUint8Array(bytes) ? [bytes] : bytes.spans);

/** Builds stream data from owned descriptors of nonempty spans, preserving the contiguous representation whenever possible. */
export const streamBytesFromSpans = (spans: ReadonlyArray<Uint8Array>, byteLength: number): StreamBytes => {
  const [first] = spans;
  return spans.length < 2 ? (first ?? new Uint8Array()) : Object.freeze({ byteLength, spans: Object.freeze(spans) });
};

const invalidStreamData = (): InvalidArgumentError =>
  new InvalidArgumentError('stream data must contain two or more nonempty Uint8Array spans whose lengths sum to byteLength', 'invalid-stream-data');

/** Checks the representation of a caller's encoded data before it is written. */
function validateStreamBytes(bytes: SegmentedStreamBytes): void;
function validateStreamBytes(bytes: unknown): void {
  if (typeof bytes !== 'object' || bytes === null || !('spans' in bytes) || !Array.isArray(bytes.spans) || bytes.spans.length < 2) {
    throw invalidStreamData();
  }
  let length = 0;
  for (const span of bytes.spans) {
    if (!isUint8Array(span) || span.byteLength === 0) {
      throw invalidStreamData();
    }
    length += span.byteLength;
  }
  if (!('byteLength' in bytes) || !Number.isSafeInteger(length) || bytes.byteLength !== length) {
    throw invalidStreamData();
  }
}

/** Keeps fixed-length spans, taking a snapshot of the descriptors and copying any span in shared or resizable memory. */
export const retainStreamBytes = (bytes: StreamBytes, meter?: CopyMeter): StreamBytes => {
  if (isUint8Array(bytes)) {
    return fixedBytes(bytes, meter);
  }
  validateStreamBytes(bytes);
  meter?.charge(streamDescriptorBytes(bytes.spans.length));
  let length = 0;
  const spans: Array<Uint8Array> = [];
  for (const span of bytes.spans) {
    const fixed = fixedBytes(span, meter);
    length += fixed.byteLength;
    spans.push(fixed);
  }
  // A shared buffer can grow while its view is being read.
  if (length !== bytes.byteLength) {
    throw invalidStreamData();
  }
  return streamBytesFromSpans(spans, length);
};

/** Makes one owned copy of each array, keeping the span boundaries. */
export const copyStreamBytes = (bytes: StreamBytes, meter: CopyMeter): StreamBytes => {
  meter.charge(bytes.byteLength);
  if (isUint8Array(bytes)) {
    return Uint8Array.from(bytes);
  }
  meter.charge(streamDescriptorBytes(bytes.spans.length));
  return streamBytesFromSpans(
    bytes.spans.map(span => Uint8Array.from(span)),
    bytes.byteLength,
  );
};

/** Compares encoded byte sequences without copying, even when their span boundaries differ. */
export const sameStreamBytes = (left: StreamBytes, right: StreamBytes): boolean => {
  if (left === right) {
    return true;
  }
  if (left.byteLength !== right.byteLength) {
    return false;
  }
  if (isUint8Array(left) && isUint8Array(right)) {
    return (left.buffer === right.buffer && left.byteOffset === right.byteOffset) || left.every((byte, index) => byte === right[index]);
  }
  const rightSpans = streamSpans(right);
  let index = 0;
  let offset = 0;
  for (const span of streamSpans(left)) {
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

/** Hashes the encoded bytes in stream order without joining the spans. */
export const streamMd5 = (data: StreamBytes): Uint8Array => {
  if (isUint8Array(data)) {
    return md5(data);
  }
  const hash = createMd5();
  for (const span of data.spans) {
    hash.update(span);
  }
  return hash.digest();
};
