import type { WorkMeter } from '../error/workBudget.ts';

import { isUint8Array } from '../bytes/isUint8Array.ts';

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
