import type { StreamBytes } from '../object/streamBytes.ts';

import { isUint8Array } from '../bytes/isUint8Array.ts';

import { createMd5, md5 } from './md5.ts';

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
