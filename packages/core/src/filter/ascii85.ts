import type { DataEnd } from '../flate/deflateEnd.ts';
import type { ByteView } from '../object/spanView.ts';
import type { StreamBytes } from '../object/streamBytes.ts';
import type { BoundedOutput, FilterOutput } from './boundedOutput.ts';

import { ParseError } from '../error/parseError.ts';
import { truncatedInputError } from '../error/truncatedInput.ts';
import { byteAt, byteView } from '../object/spanView.ts';
import { eachStreamSpan, isSourceStreamBytes } from '../object/streamBytes.ts';
import { isWhitespace } from '../parse/characterClass.ts';

/** Writes the first `count` of the four bytes of a group's value, at most 2^32 - 1, most significant first (ISO 32000-1:2008, 7.4.3). */
export const writeAscii85Group = (output: Pick<BoundedOutput, 'push'>, value: number, count: number): void => {
  for (let index = 0; index < count; index++) {
    output.push((value >>> (24 - 8 * index)) & 0xff);
  }
};

/**
 * The value of a final group of `digits` characters, 1 to 4, whose digits make `value`, padded to the value whose first `digits - 1` bytes it stands for (ISO 32000-1:2008, 7.4.3); `closed` says whether `~` ended it, and `offset` is where its error is reported.
 * A final group with no ~ after it is a group the data ends inside; one that ~ closes is the encoder's.
 */
export const finalAscii85Group = (value: number, digits: number, closed: boolean, offset: number): number => {
  const groupError = (message: string): ParseError => (closed ? new ParseError(message, offset, 'stream-data') : truncatedInputError(message, offset));
  if (!closed) {
    // An open group above 2^32 - 1 even when completed with !, the lowest digit, is corrupt whatever follows it.
    let lowest = value;
    for (let index = digits; index < 5; index++) {
      lowest *= 85;
    }
    if (lowest > 0xff_ff_ff_ff) {
      throw new ParseError('the final ASCII85Decode group exceeds 2^32 - 1', offset, 'stream-data');
    }
  }
  if (digits === 1) {
    throw groupError('the final ASCII85Decode group holds only one character');
  }
  // A final group of n + 1 characters stands for n bytes; the encoder padded it with zero bytes, so the decoder pads with u, the highest digit.
  let padded = value;
  for (let index = digits; index < 5; index++) {
    padded = padded * 85 + 84;
  }
  // The padded group is a group of 5 characters too, so its value cannot exceed 2^32 - 1 either.
  if (padded > 0xff_ff_ff_ff) {
    throw groupError('the final ASCII85Decode group exceeds 2^32 - 1');
  }
  return padded;
};

// The byte that follows the one at `offset` of `span`, which starts at byte `base` of `data`. Data still in a source read in pages is not read past the span, since a decode reads no page past where it stops.
const following = (data: StreamBytes, span: Uint8Array, base: number, offset: number): number | undefined => {
  if (offset + 1 < span.length) {
    return span[offset + 1];
  }
  return isSourceStreamBytes(data) ? undefined : byteAt(byteView(data), base + offset + 1);
};

/**
 * Decodes ASCII85Decode data into `output`, which refuses output past its limit; ParseError for a character outside the encoding or a group above 2^32 - 1.
 * `end` is the offset after the EOD marker `~>`, undefined where no `~` comes or the first is not followed by `>`, or, in data still in a source read in pages, where the `~` is the last byte of its page.
 * ISO 32000-1:2008, 7.4.3: characters ! through u carry base-85 digits, z stands for four zero bytes, ~> ends the data and white space is ignored.
 */
export const decodeAscii85 = (data: StreamBytes, output: BoundedOutput): FilterOutput => {
  let value = 0;
  let digits = 0;
  let base = 0;
  let closed = false;
  let end: number | undefined;
  spans: for (const span of eachStreamSpan(data)) {
    for (let offset = 0; offset < span.length; offset++) {
      const byte = span[offset] ?? 0;
      if (byte === 0x7e) {
        closed = true;
        end = following(data, span, base, offset) === 0x3e ? base + offset + 2 : undefined;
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
        writeAscii85Group(output, 0, 4);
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
        writeAscii85Group(output, value, 4);
        value = 0;
        digits = 0;
      }
    }
    base += span.length;
  }
  if (digits > 0) {
    writeAscii85Group(output, finalAscii85Group(value, digits, closed, data.byteLength), digits - 1);
  }
  return { data: output.toUint8Array(), end };
};

/** Where ASCII85Decode data that starts at `start` ends (ISO 32000-1:2008, 7.4.3): after its EOD marker `~>`, whose two characters white space may separate, or nowhere where a character outside the encoding comes first. */
export const ascii85DataEnd = (bytes: ByteView, start: number): DataEnd => {
  let position = start;
  for (; position < bytes.length; position++) {
    const byte = byteAt(bytes, position) ?? 0;
    if (byte === 0x7e) {
      break;
    }
    if (!isWhitespace(byte) && byte !== 0x7a && (byte < 0x21 || byte > 0x75)) {
      return { end: undefined, reached: position };
    }
  }
  do {
    position++;
  } while (position < bytes.length && isWhitespace(byteAt(bytes, position) ?? 0));
  return byteAt(bytes, position) === 0x3e ? { end: position + 1, reached: position + 1 } : { end: undefined, reached: Math.min(position, bytes.length) };
};
