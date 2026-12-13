import type { StreamBytes } from '../object/streamBytes.ts';

import { checkByteLength } from '../bytes/fixedBytes.ts';
import { isUint8Array } from '../bytes/isUint8Array.ts';
import { eachStreamSpan, readStreamBytes } from '../object/streamBytes.ts';

import { createMd5, md5 } from './md5.ts';

/** Hashes the encoded bytes in stream order without joining the spans, reading data in a paged source a page at a time. */
export const streamMd5 = (data: StreamBytes): Uint8Array => {
  if (isUint8Array(data)) {
    return md5(checkByteLength(data));
  }
  const hash = createMd5();
  for (const span of eachStreamSpan(readStreamBytes(data))) {
    hash.update(span);
  }
  return hash.digest();
};
