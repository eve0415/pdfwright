import type { StreamBytes } from '../object/streamBytes.ts';

import { createMd5, md5 } from './md5.ts';

/** Hashes the encoded bytes in stream order without joining the spans. */
export const streamMd5 = (data: StreamBytes): Uint8Array => {
  if (!('spans' in data)) {
    return md5(data);
  }
  const hash = createMd5();
  for (const span of data.spans) {
    hash.update(span);
  }
  return hash.digest();
};
