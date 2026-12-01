import type { BoundedOutput } from './boundedOutput.ts';

import { ParseError } from '../error/parseError.ts';

/** Where RunLengthDecode data ends: the offset after its EOD byte 128, found by stepping over the runs, or undefined where none comes (ISO 32000-1:2008, 7.4.5). */
export const runLengthEnd = (data: Uint8Array): number | undefined => {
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
export const decodeRunLength = (data: Uint8Array, output: BoundedOutput): Uint8Array => {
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
