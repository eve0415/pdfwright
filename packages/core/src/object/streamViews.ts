import type { PdfObject } from './pdfObject.ts';

type Stream = Extract<PdfObject, { kind: 'stream' }>;

interface StreamViews {
  readonly chunks: ReadonlyArray<Uint8Array>;
  readonly length: number;
}

const segmented = new WeakMap<Stream, StreamViews>();

/** Builds a stream from encoded views, joining them only if a reader asks for contiguous bytes. */
export const streamFromViews = (dictionary: Stream['dictionary'], chunks: ReadonlyArray<Uint8Array>): Stream => {
  if (chunks.length <= 1) {
    return { kind: 'stream', dictionary, data: chunks[0] ?? new Uint8Array() };
  }
  const length = chunks.reduce((size, chunk) => size + chunk.length, 0);
  let joined: Uint8Array | undefined;
  const stream: Stream = {
    kind: 'stream',
    dictionary,
    get data(): Uint8Array {
      if (joined !== undefined) {
        return joined;
      }
      joined = new Uint8Array(length);
      let offset = 0;
      for (const chunk of chunks) {
        joined.set(chunk, offset);
        offset += chunk.length;
      }
      return joined;
    },
  };
  segmented.set(stream, { chunks, length });
  return stream;
};

/** Returns encoded views, when a stream holds more than one. */
export const streamViews = (stream: Stream): StreamViews | undefined => segmented.get(stream);
