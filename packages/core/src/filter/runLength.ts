import type { ByteView } from '../bytes/spanView.ts';
import type { SegmentedStreamBytes, SourceStreamBytes, StreamBytes } from '../object/streamBytes.ts';
import type { BoundedOutput } from './boundedOutput.ts';

import { isUint8Array } from '../bytes/isUint8Array.ts';
import { SpanCursor } from '../bytes/spanCursor.ts';
import { byteAt } from '../bytes/spanView.ts';
import { ParseError } from '../error/parseError.ts';

/** Where RunLengthDecode data ends: the offset after its EOD byte 128, found by stepping over the runs, or undefined where none comes (ISO 32000-1:2008, 7.4.5). */
export const runLengthEnd = (data: ByteView): number | undefined => {
  let position = 0;
  while (position < data.length) {
    const length = byteAt(data, position) ?? 128;
    if (length === 128) {
      return position + 1;
    }
    position += length < 128 ? length + 2 : 2;
  }
  return undefined;
};

/**
 * Decodes RunLengthDecode data into `output`, which refuses output past its limit; ParseError for a run the data ends inside.
 * ISO 32000-1:2008, 7.4.5: a length byte of 0 to 127 copies the next length + 1 bytes, 129 to 255 repeats the next byte 257 - length times, and 128 marks EOD.
 */
export const decodeRunLength = (data: StreamBytes, output: BoundedOutput): Uint8Array<ArrayBuffer> => {
  if (isUint8Array(data)) {
    return decodeRunLengthArray(data, output);
  }
  readRunLengthSpans(data, output);
  return output.toUint8Array();
};

const decodeRunLengthArray = (data: Uint8Array, output: BoundedOutput): Uint8Array<ArrayBuffer> => {
  let position = 0;
  while (position < data.length) {
    const length = data[position] ?? 128;
    if (length === 128) {
      break;
    }
    if (length < 128) {
      if (position + 1 + length + 1 > data.length) {
        throw new ParseError('RunLengthDecode data ends inside a literal run', position, 'stream-data');
      }
      output.pushBytes(data.subarray(position + 1, position + 2 + length));
      position += length + 2;
    } else {
      if (position + 1 >= data.length) {
        throw new ParseError('RunLengthDecode data ends inside a repeated run', position, 'stream-data');
      }
      const byte = data[position + 1] ?? 0;
      output.pushRepeated(byte, 257 - length);
      position += 2;
    }
  }
  return output.toUint8Array();
};

// ISO 32000-1:2008, 7.4.5: a literal run is complete only when all of its data bytes are present.
const readRunLengthSpans = (data: SegmentedStreamBytes | SourceStreamBytes, output: BoundedOutput): void => {
  const cursor = new SpanCursor(data);
  while (cursor.remaining > 0) {
    const base = cursor.position;
    const span = cursor.take(cursor.remaining);
    let position = 0;
    while (position < span.length) {
      const header = span[position++] ?? 128;
      if (header === 128) {
        return;
      }
      if (header < 128) {
        const length = header + 1;
        const end = position + length;
        if (end <= span.length) {
          output.pushBytes(span.subarray(position, end));
        } else {
          if (end - span.length > cursor.remaining) {
            throw new ParseError('RunLengthDecode data ends inside a literal run', base + position - 1, 'stream-data');
          }
          output.pushSpans(span.subarray(position), cursor, length);
        }
        position = end;
      } else {
        const byte = position === span.length ? cursor.read() : span[position];
        if (byte === undefined) {
          throw new ParseError('RunLengthDecode data ends inside a repeated run', base + position - 1, 'stream-data');
        }
        output.pushRepeated(byte, 257 - header);
        position++;
      }
    }
  }
};
