import type { StreamBytes } from '../object/streamBytes.ts';

import { streamBytesFromSpans, streamSpans } from '../object/streamBytes.ts';

const LINE_FEED = Uint8Array.of(0x0a);

/** Keeps lexical tokens separate where a page's Contents array splits an operation. */
export const combineContentStreams = (streams: ReadonlyArray<StreamBytes>): StreamBytes => {
  const spans: Array<Uint8Array> = [];
  let length = 0;
  for (const [index, stream] of streams.entries()) {
    if (index > 0) {
      spans.push(LINE_FEED);
      length++;
    }
    for (const span of streamSpans(stream)) {
      if (span.length > 0) {
        spans.push(span);
        length += span.length;
      }
    }
  }
  return streamBytesFromSpans(spans, length);
};
