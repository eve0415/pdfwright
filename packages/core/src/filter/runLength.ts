import type { SegmentedStreamBytes, StreamBytes } from '../object/streamBytes.ts';
import type { BoundedOutput } from './boundedOutput.ts';

import { isUint8Array } from '../bytes/isUint8Array.ts';
import { SpanCursor } from '../bytes/spanCursor.ts';
import { ParseError } from '../error/parseError.ts';

/** Where RunLengthDecode data ends: the offset after its EOD byte 128, found by stepping over the runs, or undefined where none comes (ISO 32000-1:2008, 7.4.5). */
export const runLengthEnd = (data: StreamBytes): number | undefined => {
  if (!isUint8Array(data)) {
    return readRunLengthSpans(data);
  }
  let position = 0;
  while (position < data.length) {
    const length = data[position] ?? 128;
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
export const decodeRunLength = (data: StreamBytes, output: BoundedOutput): Uint8Array => {
  if (isUint8Array(data)) {
    return decodeRunLengthArray(data, output);
  }
  readRunLengthSpans(data, output);
  return output.toUint8Array();
};

const decodeRunLengthArray = (data: Uint8Array, output: BoundedOutput): Uint8Array => {
  let position = 0;
  while (position < data.length) {
    const length = data[position] ?? 128;
    if (length === 128) {
      break;
    }
    if (length < 128) {
      if (position + 1 + length + 1 > data.length) {
        throw new ParseError('RunLengthDecode data ends inside a literal run', position);
      }
      output.pushBytes(data.subarray(position + 1, position + 2 + length));
      position += length + 2;
    } else {
      if (position + 1 >= data.length) {
        throw new ParseError('RunLengthDecode data ends inside a repeated run', position);
      }
      const byte = data[position + 1] ?? 0;
      for (let count = 0; count < 257 - length; count++) {
        output.push(byte);
      }
      position += 2;
    }
  }
  return output.toUint8Array();
};

// ISO 32000-1:2008, 7.4.5: a literal run is complete only when all of its data bytes are present.
const readRunLengthSpans = (data: SegmentedStreamBytes, output?: BoundedOutput): number | undefined => {
  const cursor = new SpanCursor(data);
  while (cursor.remaining > 0) {
    const start = cursor.position;
    const header = cursor.read() ?? 128;
    if (header === 128) {
      return cursor.position;
    }
    const length = header < 128 ? header + 1 : 1;
    if (cursor.remaining < length) {
      if (output === undefined) {
        return undefined;
      }
      const run = header < 128 ? 'literal' : 'repeated';
      throw new ParseError(`RunLengthDecode data ends inside a ${run} run`, start);
    }
    if (output === undefined) {
      cursor.skip(length);
    } else if (header < 128) {
      output.pushSpans(cursor, length);
    } else {
      const byte = cursor.read() ?? 0;
      for (let count = 0; count < 257 - header; count++) {
        output.push(byte);
      }
    }
  }
  return undefined;
};
