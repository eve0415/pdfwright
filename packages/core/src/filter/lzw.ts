import type { StreamBytes } from '../object/streamBytes.ts';
import type { BoundedOutput, FilterOutput } from './boundedOutput.ts';

import { ParseError } from '../error/parseError.ts';
import { eachStreamSpan } from '../object/streamBytes.ts';

const CLEAR = 256;
/** The end-of-data code, which a decoder handles before it gives a code to the table. */
export const LZW_EOD = 257;

const CODES = 4096;

/**
 * The string table of LZWDecode (ISO 32000-1:2008, 7.4.4.2): 256 clears it, and with EarlyChange 1 (the default, Table 8) the code length grows one code early.
 * Each table entry is the entry before it and one byte, so the table holds a prefix code, the appended byte, the first byte and the length of each of its 4,096 entries, and each code's entry is spelt backwards from them into one scratch array.
 */
export class LzwTable {
  /** The bytes of the entry the last `read` spelt, from the start. */
  readonly entry: Uint8Array<ArrayBuffer> = new Uint8Array(CODES);
  /** The bits of the next code, 9 to 12. */
  width = 9;
  private readonly prefix = new Uint16Array(CODES);
  private readonly suffix = new Uint8Array(CODES);
  private readonly first = new Uint8Array(CODES);
  private readonly lengths = new Uint16Array(CODES);
  private readonly early: number;
  private size = 258;
  private previous = -1;

  constructor(earlyChange: number) {
    this.early = earlyChange === 0 ? 0 : 1;
    for (let code = 0; code < 256; code++) {
      this.suffix[code] = code;
      this.first[code] = code;
      this.lengths[code] = 1;
    }
  }

  /** Takes a code that is not LZW_EOD, adds the entry it defines and spells its own into `entry`, giving the number of bytes, 0 for the code that clears the table; ParseError at `offset` for a code the table does not hold. */
  read(code: number, offset: number): number {
    if (code === CLEAR) {
      this.size = 258;
      this.width = 9;
      this.previous = -1;
      return 0;
    }
    const { entry, first, lengths, prefix, previous, size, suffix } = this;
    // A code one past the table is the one this step defines: the previous entry followed by its own first byte.
    if (code > size || (code === size && previous < 0)) {
      throw new ParseError('LZWDecode data holds a code that is not in the table', offset, 'stream-data');
    }
    let next = size;
    if (previous >= 0 && size < CODES) {
      prefix[size] = previous;
      suffix[size] = first[code < size ? code : previous] ?? 0;
      first[size] = first[previous] ?? 0;
      lengths[size] = (lengths[previous] ?? 0) + 1;
      next = size + 1;
      this.size = next;
    }
    const length = lengths[code] ?? 0;
    let link = code;
    for (let at = length - 1; at >= 0; at--) {
      entry[at] = suffix[link] ?? 0;
      link = prefix[link] ?? 0;
    }
    this.previous = code;
    if (next + this.early >= 1 << this.width && this.width < 12) {
      this.width++;
    }
    return length;
  }
}

/**
 * Decodes LZWDecode data into `options.output`; `end` is the offset after the byte that holds the end of the EOD code.
 * ISO 32000-1:2008, 7.4.4.2: codes of 9 to 12 bits, most significant bit first, and 257 marks EOD.
 */
export const decodeLzw = (data: StreamBytes, options: { readonly earlyChange: number; readonly output: BoundedOutput }): FilterOutput => {
  const { output } = options;
  const table = new LzwTable(options.earlyChange);
  let buffer = 0;
  let bits = 0;
  let base = 0;
  for (const span of eachStreamSpan(data)) {
    for (let offset = 0; offset < span.length; offset++) {
      buffer = (buffer << 8) | (span[offset] ?? 0);
      bits += 8;
      // The buffer holds fewer than 12 + 8 bits, so integer shifts read it exactly.
      while (bits >= table.width) {
        bits -= table.width;
        const code = buffer >>> bits;
        buffer &= (1 << bits) - 1;
        if (code === LZW_EOD) {
          return { data: output.toUint8Array(), end: base + offset + 1 };
        }
        const length = table.read(code, base + offset);
        if (length > 0) {
          output.pushBytes(table.entry.subarray(0, length));
        }
      }
    }
    base += span.length;
  }
  return { data: output.toUint8Array(), end: undefined };
};
