import type { StreamBytes } from '../object/streamBytes.ts';
import type { BoundedOutput } from './boundedOutput.ts';

import { isUint8Array } from '../bytes/isUint8Array.ts';
import { ParseError } from '../error/parseError.ts';
import { streamSpans } from '../object/streamBytes.ts';
import { isWhitespace } from '../parse/characterClass.ts';

const writeGroup = (output: BoundedOutput, value: number, count: number): void => {
  const bytes = [Math.floor(value / 16_777_216) % 256, Math.floor(value / 65_536) % 256, Math.floor(value / 256) % 256, value % 256];
  for (let index = 0; index < count; index++) {
    output.push(bytes[index] ?? 0);
  }
};

/** Where ASCII85Decode data ends: the offset after its EOD marker `~>`, or undefined where no `~` comes or the first is not followed by `>` (ISO 32000-1:2008, 7.4.3). */
export const ascii85End = (data: StreamBytes): number | undefined => {
  if (isUint8Array(data)) {
    const tilde = data.indexOf(0x7e);
    return tilde >= 0 && data[tilde + 1] === 0x3e ? tilde + 2 : undefined;
  }
  let offset = 0;
  for (const [index, span] of data.spans.entries()) {
    const tilde = span.indexOf(0x7e);
    if (tilde >= 0) {
      const next = span[tilde + 1] ?? data.spans[index + 1]?.[0];
      return next === 0x3e ? offset + tilde + 2 : undefined;
    }
    offset += span.length;
  }
  return undefined;
};

/**
 * Decodes ASCII85Decode data into `output`, which refuses output past its limit; ParseError for a character outside the encoding or a group above 2^32 - 1.
 * ISO 32000-1:2008, 7.4.3: characters ! through u carry base-85 digits, z stands for four zero bytes, ~> ends the data and white space is ignored.
 */
export const decodeAscii85 = (data: StreamBytes, output: BoundedOutput): Uint8Array => {
  let value = 0;
  let digits = 0;
  let base = 0;
  spans: for (const span of streamSpans(data)) {
    for (let offset = 0; offset < span.length; offset++) {
      const byte = span[offset] ?? 0;
      if (byte === 0x7e) {
        break spans;
      }
      if (isWhitespace(byte)) {
        continue;
      }
      if (byte === 0x7a) {
        // "A z character occurs in the middle of a group" shall never occur.
        if (digits !== 0) {
          throw new ParseError('ASCII85Decode data holds z inside a group', base + offset);
        }
        writeGroup(output, 0, 4);
        continue;
      }
      if (byte < 0x21 || byte > 0x75) {
        throw new ParseError('ASCII85Decode data holds a character outside ! to u', base + offset);
      }
      value = value * 85 + (byte - 0x21);
      digits++;
      if (digits === 5) {
        // "The value represented by a group of 5 characters is greater than 2^32 - 1" shall never occur.
        if (value > 0xff_ff_ff_ff) {
          throw new ParseError('an ASCII85Decode group exceeds 2^32 - 1', base + offset);
        }
        writeGroup(output, value, 4);
        value = 0;
        digits = 0;
      }
    }
    base += span.length;
  }
  if (digits === 1) {
    throw new ParseError('the final ASCII85Decode group holds only one character', data.byteLength);
  }
  if (digits > 1) {
    // A final group of n + 1 characters stands for n bytes; the encoder padded it with zero bytes, so the decoder pads with u, the highest digit.
    for (let index = digits; index < 5; index++) {
      value = value * 85 + 84;
    }
    // The padded group is a group of 5 characters too, so its value cannot exceed 2^32 - 1 either.
    if (value > 0xff_ff_ff_ff) {
      throw new ParseError('the final ASCII85Decode group exceeds 2^32 - 1', data.byteLength);
    }
    writeGroup(output, value, digits - 1);
  }
  return output.toUint8Array();
};
