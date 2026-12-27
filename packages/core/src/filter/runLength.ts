import type { CountedDataEnd } from '../flate/deflateEnd.ts';
import type { ByteView } from '../object/spanView.ts';
import type { StreamBytes } from '../object/streamBytes.ts';
import type { BoundedOutput, FilterOutput } from './boundedOutput.ts';

import { truncatedInputError } from '../error/truncatedInput.ts';
import { SpanCursor } from '../object/spanCursor.ts';
import { byteAt } from '../object/spanView.ts';

/**
 * Decodes RunLengthDecode data into `output`, which refuses output past its limit; ParseError for a run the data ends inside. `end` is the offset after the EOD byte 128.
 * ISO 32000-1:2008, 7.4.5: a length byte of 0 to 127 copies the next length + 1 bytes, 129 to 255 repeats the next byte 257 - length times, and 128 marks EOD.
 */
export const decodeRunLength = (data: StreamBytes, output: BoundedOutput): FilterOutput => {
  const cursor = new SpanCursor(data);
  while (cursor.remaining > 0) {
    const base = cursor.position;
    const span = cursor.take(cursor.remaining);
    let position = 0;
    while (position < span.length) {
      const header = span[position++] ?? 128;
      if (header === 128) {
        return { data: output.toUint8Array(), end: base + position };
      }
      if (header < 128) {
        // ISO 32000-1:2008, 7.4.5: a literal run is complete only when all of its data bytes are present.
        const length = header + 1;
        const end = position + length;
        if (end <= span.length) {
          output.pushBytes(span.subarray(position, end));
        } else {
          if (end - span.length > cursor.remaining) {
            throw truncatedInputError('RunLengthDecode data ends inside a literal run', base + position - 1);
          }
          output.pushSpans(span.subarray(position), cursor, length);
        }
        position = end;
      } else {
        const byte = position === span.length ? cursor.read() : span[position];
        if (byte === undefined) {
          throw truncatedInputError('RunLengthDecode data ends inside a repeated run', base + position - 1);
        }
        output.pushRepeated(byte, 257 - header);
        position++;
      }
    }
  }
  return { data: output.toUint8Array(), end: undefined };
};

/** Where RunLengthDecode data that starts at `start` ends (ISO 32000-1:2008, 7.4.5): after the first length byte of 128, each run before it skipped whole. */
export const runLengthDataEnd = (bytes: ByteView, start: number): CountedDataEnd => {
  let decoded = 0;
  let position = start;
  while (position < bytes.length) {
    const header = byteAt(bytes, position) ?? 0;
    if (header === 128) {
      return { end: position + 1, reached: position + 1, decoded };
    }
    decoded += header < 128 ? header + 1 : 257 - header;
    position += header < 128 ? header + 2 : 2;
  }
  return { end: undefined, reached: bytes.length, decoded };
};
