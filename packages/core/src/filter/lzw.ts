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

/**
 * ISO 32000-1:2008, 7.4.4.2: codes of 9 to 12 bits, 256 clears the table and 257 marks EOD.
 * With EarlyChange 1 (the default, Table 8) the code length grows one code early.
 */
export const decodeLzwWithEnd = (data: StreamBytes, options: { readonly earlyChange: number; readonly output: BoundedOutput }): DecodedLzw => {
  const { output } = options;
  const early = options.earlyChange === 0 ? 0 : 1;
  const table: Array<Uint8Array> = [];
  for (let byte = 0; byte < 256; byte++) {
    table.push(Uint8Array.of(byte));
  }
  table.push(new Uint8Array(), new Uint8Array());
  let width = 9;
  let buffer = 0;
  let bits = 0;
  let previous: Uint8Array | undefined;
  let base = 0;
  for (const span of eachStreamSpan(data)) {
    for (let offset = 0; offset < span.length; offset++) {
      const byte = span[offset] ?? 0;
      buffer = buffer * 256 + byte;
      bits += 8;
      while (bits >= width) {
        const divisor = 2 ** (bits - width);
        const code = Math.floor(buffer / divisor);
        buffer %= divisor;
        bits -= width;
        if (code === EOD) {
          return { data: output.toUint8Array(), end: base + offset + 1 };
        }
        if (code === CLEAR) {
          table.length = 258;
          width = 9;
          previous = undefined;
          continue;
        }
        let entry = table[code];
        if (entry === undefined) {
          // The code being defined by this step: the previous sequence followed by its own first byte.
          if (code !== table.length || previous === undefined) {
            throw new ParseError('LZWDecode data holds a code that is not in the table', base + offset, 'stream-data');
          }
          entry = Uint8Array.of(...previous, previous[0] ?? 0);
        }
        output.pushBytes(entry);
        if (previous !== undefined && table.length < 4096) {
          table.push(Uint8Array.of(...previous, entry[0] ?? 0));
        }
        previous = entry;
        if (table.length + early >= 2 ** width && width < 12) {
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
