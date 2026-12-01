import type { WorkMeter } from '../error/workBudget.ts';

import { isUint8Array } from '../bytes/isUint8Array.ts';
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

/** The arrays holding the encoded bytes, in stream order. */
export const streamSpans = (bytes: StreamBytes): ReadonlyArray<Uint8Array> => (isUint8Array(bytes) ? [bytes] : bytes.spans);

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
