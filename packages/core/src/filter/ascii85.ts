import type { ByteView } from '../object/spanView.ts';
import type { StreamBytes } from '../object/streamBytes.ts';
import type { BoundedOutput } from './boundedOutput.ts';

import { ParseError } from '../error/parseError.ts';
import { truncatedInputError } from '../error/truncatedInput.ts';
import { byteAt, SpanView } from '../object/spanView.ts';
import { eachStreamSpan } from '../object/streamBytes.ts';
import { isWhitespace } from '../parse/characterClass.ts';

const writeGroup = (output: BoundedOutput, value: number, count: number): void => {
  const bytes = [Math.floor(value / 16_777_216) % 256, Math.floor(value / 65_536) % 256, Math.floor(value / 256) % 256, value % 256];
  for (let index = 0; index < count; index++) {
    output.push(bytes[index] ?? 0);
  }
};

/** Where ASCII85Decode data ends: the offset after its EOD marker `~>`, or undefined where no `~` comes or the first is not followed by `>` (ISO 32000-1:2008, 7.4.3). */
export const ascii85End = (data: ByteView): number | undefined => {
  const tilde = SpanView.is(data) ? data.indexOf(0x7e, 0, data.length) : data.indexOf(0x7e);
  return tilde >= 0 && byteAt(data, tilde + 1) === 0x3e ? tilde + 2 : undefined;
};

/**
 * Decodes ASCII85Decode data into `output`, which refuses output past its limit; ParseError for a character outside the encoding or a group above 2^32 - 1.
 * ISO 32000-1:2008, 7.4.3: characters ! through u carry base-85 digits, z stands for four zero bytes, ~> ends the data and white space is ignored.
 */
export const decodeAscii85 = (data: StreamBytes, output: BoundedOutput): Uint8Array<ArrayBuffer> => {
  let value = 0;
  let digits = 0;
  let base = 0;
  let closed = false;
  spans: for (const span of eachStreamSpan(data)) {
    for (let offset = 0; offset < span.length; offset++) {
      const byte = span[offset] ?? 0;
      if (byte === 0x7e) {
        closed = true;
        break spans;
      }
      if (isWhitespace(byte)) {
        continue;
      }
      if (byte === 0x7a) {
        // "A z character occurs in the middle of a group" shall never occur.
        if (digits !== 0) {
          throw new ParseError('ASCII85Decode data holds z inside a group', base + offset, 'stream-data');
        }
        writeGroup(output, 0, 4);
        continue;
      }
      if (byte < 0x21 || byte > 0x75) {
        throw new ParseError('ASCII85Decode data holds a character outside ! to u', base + offset, 'stream-data');
      }
      value = value * 85 + (byte - 0x21);
      digits++;
      if (digits === 5) {
        // "The value represented by a group of 5 characters is greater than 2^32 - 1" shall never occur.
        if (value > 0xff_ff_ff_ff) {
          throw new ParseError('an ASCII85Decode group exceeds 2^32 - 1', base + offset, 'stream-data');
        }
        writeGroup(output, value, 4);
        value = 0;
        digits = 0;
      }
    }
    base += span.length;
  }
  // A final group with no ~ after it is a group the data ends inside; one that ~ closes is the encoder's.
  const groupError = (message: string): ParseError =>
    closed ? new ParseError(message, data.byteLength, 'stream-data') : truncatedInputError(message, data.byteLength);
  if (!closed && digits > 0) {
    // An open group above 2^32 - 1 even when completed with !, the lowest digit, is corrupt whatever follows it.
    let lowest = value;
    for (let index = digits; index < 5; index++) {
      lowest *= 85;
    }
    if (lowest > 0xff_ff_ff_ff) {
      throw new ParseError('the final ASCII85Decode group exceeds 2^32 - 1', data.byteLength, 'stream-data');
    }
  }
  if (digits === 1) {
    throw groupError('the final ASCII85Decode group holds only one character');
  }
  if (digits > 1) {
    // A final group of n + 1 characters stands for n bytes; the encoder padded it with zero bytes, so the decoder pads with u, the highest digit.
    for (let index = digits; index < 5; index++) {
      value = value * 85 + 84;
    }
    // The padded group is a group of 5 characters too, so its value cannot exceed 2^32 - 1 either.
    if (value > 0xff_ff_ff_ff) {
      throw groupError('the final ASCII85Decode group exceeds 2^32 - 1');
    }
    writeGroup(output, value, digits - 1);
  }
  return output.toUint8Array();
};
