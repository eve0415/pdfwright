import type { LoadOptions, RandomAccessSource } from '@pdfwright/core';
import type { RenderedPage } from '@pdfwright/core/render';

import { loadDocument, ResourceLimitError } from '@pdfwright/core';
import { renderPage } from '@pdfwright/core/render';

// Fetches `length` bytes of the remote file from `offset`, such as with `fetch` and a `Range` header (RFC 9110, 14.2).
export type FetchRange = (offset: number, length: number) => Promise<Uint8Array>;

// What the source's read throws for the chunks of its range that have not been fetched.
export class MissingChunksError extends Error {
  readonly indexes: ReadonlyArray<number>;

  constructor(indexes: ReadonlyArray<number>) {
    super(`chunks ${indexes.join(', ')} have not been fetched`);
    this.indexes = indexes;
  }
}

// What a call that reads more chunks than the cache holds is refused with, since no chunk it has read is dropped before it returns.
export class CacheFullError extends Error {
  readonly cacheChunks: number;

  constructor(cacheChunks: number, cause: unknown) {
    super(`the call reads more than ${String(cacheChunks)} chunks`, { cause });
    this.cacheChunks = cacheChunks;
  }
}

export const renderRemotePage = async (
  byteLength: number,
  fetchRange: FetchRange,
  pageIndex: number,
  chunkBytes: number,
  cacheChunks: number,
): Promise<RenderedPage> => {
  const chunks = new Map<number, Uint8Array>();
  // The chunks the running call has read, which stay in the cache until it returns.
  const used = new Set<number>();
  const source: RandomAccessSource = {
    byteLength,
    read: (offset, target) => {
      const end = offset + target.length;
      const missing: Array<number> = [];
      for (let index = Math.floor(offset / chunkBytes); index * chunkBytes < end; index += 1) {
        used.add(index);
        const chunk = chunks.get(index);
        if (chunk === undefined) {
          missing.push(index);
          continue;
        }
        const base = index * chunkBytes;
        const start = Math.max(offset, base);
        target.set(chunk.subarray(start - base, Math.min(end, base + chunkBytes) - base), start - offset);
      }
      if (missing.length > 0) {
        throw new MissingChunksError(missing);
      }
      return target.length;
    },
  };
  // Makes the call again after each attempt refused for missing chunks, once they are fetched, dropping only chunks that the call has not read.
  const serve = async <T>(call: () => T): Promise<T> => {
    used.clear();
    for (;;) {
      try {
        return call();
      } catch (error: unknown) {
        if (!(error instanceof ResourceLimitError && error.reason === 'source-read-failed' && error.cause instanceof MissingChunksError)) {
          throw error;
        }
        for (const index of error.cause.indexes) {
          if (chunks.size >= cacheChunks) {
            const unused = [...chunks.keys()].find(kept => !used.has(kept));
            if (unused === undefined) {
              throw new CacheFullError(cacheChunks, error);
            }
            chunks.delete(unused);
          }
          const length = Math.min(chunkBytes, byteLength - index * chunkBytes);
          // A server that ignores `Range` answers with the whole file (RFC 9110, 14.2), which would fill the chunk with the wrong bytes.
          const chunk = await fetchRange(index * chunkBytes, length);
          if (chunk.length !== length) {
            throw new RangeError(`chunk ${String(index)} holds ${String(chunk.length)} bytes, not ${String(length)}`, { cause: error });
          }
          chunks.set(index, chunk);
        }
      }
    }
  };
  const options = { sourcePageBytes: chunkBytes, headerValidation: 'on-read' } as const satisfies LoadOptions;
  const document = await serve(() => loadDocument(source, options));
  return serve(() => renderPage(document, pageIndex, { size: { kind: 'resolution', pixelsPerInch: 72 } }));
};
