import type { LocatedSpan, SpanLayout } from './spanView.ts';

interface KeptSpan {
  readonly index: number;
  readonly span: LocatedSpan;
}

/**
 * A SpanLayout over spans read when a reader reaches them: `indexAt` gives the index of the span that holds a position, and `readSpan` reads one.
 * It keeps the two spans read last, so that a reader moving between neighbouring spans, as one reading a marker split across them does, reads neither again; a span it has dropped is read again when a reader comes back to it.
 */
export const twoSpanLayout = (byteLength: number, indexAt: (position: number) => number, readSpan: (index: number) => LocatedSpan): SpanLayout => {
  let last: KeptSpan | undefined;
  let before: KeptSpan | undefined;
  return {
    byteLength,
    locateSpan: position => {
      const index = indexAt(position);
      if (last?.index !== index) {
        [last, before] = [before?.index === index ? before : { index, span: readSpan(index) }, last];
      }
      return last.span;
    },
  };
};
