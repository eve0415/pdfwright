import type { StreamBytes } from '../object/streamBytes.ts';
import type { BoundedOutput } from './boundedOutput.ts';

import { ParseError } from '../error/parseError.ts';
import { eachStreamSpan } from '../object/streamBytes.ts';

const CLEAR = 256;
const EOD = 257;

/** LZWDecode output, and the offset after the byte that holds the end of the EOD code, or undefined where the data has none. */
export interface DecodedLzw {
  readonly data: Uint8Array<ArrayBuffer>;
  readonly end: number | undefined;
}

const CODES = 4096;

/**
 * ISO 32000-1:2008, 7.4.4.2: codes of 9 to 12 bits, most significant bit first, 256 clears the table and 257 marks EOD.
 * With EarlyChange 1 (the default, Table 8) the code length grows one code early.
 * Each table entry is the entry before it and one byte, so the table holds a prefix code, the appended byte, the first byte and the length of each of its 4,096 entries, and each code's entry is spelt backwards from them into one scratch array.
 */
export const decodeLzwWithEnd = (data: StreamBytes, options: { readonly earlyChange: number; readonly output: BoundedOutput }): DecodedLzw => {
  const { output } = options;
  const early = options.earlyChange === 0 ? 0 : 1;
  const prefix = new Uint16Array(CODES);
  const suffix = new Uint8Array(CODES);
  const first = new Uint8Array(CODES);
  const lengths = new Uint16Array(CODES);
  for (let code = 0; code < 256; code++) {
    suffix[code] = code;
    first[code] = code;
    lengths[code] = 1;
  }
  const entry = new Uint8Array(CODES);
  let size = 258;
  let width = 9;
  let buffer = 0;
  let bits = 0;
  let previous = -1;
  let base = 0;
  for (const span of eachStreamSpan(data)) {
    for (let offset = 0; offset < span.length; offset++) {
      buffer = (buffer << 8) | (span[offset] ?? 0);
      bits += 8;
      // The buffer holds fewer than 12 + 8 bits, so integer shifts read it exactly.
      while (bits >= width) {
        bits -= width;
        const code = buffer >>> bits;
        buffer &= (1 << bits) - 1;
        if (code === EOD) {
          return { data: output.toUint8Array(), end: base + offset + 1 };
        }
        if (code === CLEAR) {
          size = 258;
          width = 9;
          previous = -1;
          continue;
        }
        // A code one past the table is the one this step defines: the previous entry followed by its own first byte.
        if (code > size || (code === size && previous < 0)) {
          throw new ParseError('LZWDecode data holds a code that is not in the table', base + offset, 'stream-data');
        }
        if (previous >= 0 && size < CODES) {
          prefix[size] = previous;
          suffix[size] = first[code < size ? code : previous] ?? 0;
          first[size] = first[previous] ?? 0;
          lengths[size] = (lengths[previous] ?? 0) + 1;
          size++;
        }
        const length = lengths[code] ?? 0;
        let link = code;
        for (let at = length - 1; at >= 0; at--) {
          entry[at] = suffix[link] ?? 0;
          link = prefix[link] ?? 0;
        }
        output.pushBytes(entry.subarray(0, length));
        previous = code;
        if (size + early >= 1 << width && width < 12) {
          width++;
        }
      }
    }
    base += span.length;
  }
  return { data: output.toUint8Array(), end: undefined };
};

/** Decodes LZWDecode data into `options.output` (`decodeLzwWithEnd`). */
export const decodeLzw = (data: StreamBytes, options: { readonly earlyChange: number; readonly output: BoundedOutput }): Uint8Array<ArrayBuffer> =>
  decodeLzwWithEnd(data, options).data;
