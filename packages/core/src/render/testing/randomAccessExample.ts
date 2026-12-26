import type { RandomAccessSource } from '@pdfwright/core';
import type { RenderedPage } from '@pdfwright/core/render';

import { loadDocument } from '@pdfwright/core';
import { renderPage } from '@pdfwright/core/render';

// A positional read that fills `target` from `offset` and returns the number of bytes it read, such as `(target, offset) => readSync(descriptor, target, 0, target.length, offset)` on Node.
export type ReadAt = (target: Uint8Array, offset: number) => number;

export const renderFromFile = (byteLength: number, readAt: ReadAt, pageIndex: number): RenderedPage => {
  const source: RandomAccessSource = { byteLength, read: (offset, target) => readAt(target, offset) };
  const document = loadDocument(source, { sourceCacheBytes: 8_388_608 });
  return renderPage(document, pageIndex, { size: { kind: 'resolution', pixelsPerInch: 72 } });
};
