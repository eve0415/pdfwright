// Hand-built deflate blocks with chosen Huffman code lengths, shared by the inflate and encoded image tests.

import { adler32 } from '../adler32.ts';
import { BitWriter } from '../bitWriter.ts';
import { canonicalCodes } from '../huffmanEncoder.ts';

import { concat } from './testData.ts';

const CODE_LENGTH_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

// The default code-length code: symbols 0-12 take four bits and 13-18 five, which fills the code space exactly.
const CODE_LENGTH_LENGTHS: ReadonlyArray<number> = Array.from({ length: 19 }, (_, symbol) => (symbol <= 12 ? 4 : 5));

// RFC 1951, 3.2.7: repeat code 16 takes 2 extra bits, 17 takes 3 and 18 takes 7.
const REPEAT_BITS = new Map([
  [16, 2],
  [17, 3],
  [18, 7],
]);

/** `count` code lengths, those of the symbols `used` names and 0 elsewhere. */
export const lengths = (count: number, used: Record<number, number>): Array<number> => Array.from({ length: count }, (_, symbol) => used[symbol] ?? 0);

/** A code-length symbol and the value of its extra bits. */
export type Run = readonly [symbol: number, extra: number];

/** A length symbol from 257 to 264, which take no extra bits, and the distance symbol that follows it. */
export type Match = readonly [lengthSymbol: number, distanceSymbol: number];

export interface DynamicExtras {
  /** The code lengths of the code-length code, indexed by symbol; by default every symbol has one and the code is complete. */
  readonly codeLengthLengths?: ReadonlyArray<number>;
  /** The code-length symbols with their extra values, in place of one symbol per code length. */
  readonly runs?: ReadonlyArray<Run>;
  /** Bits written after the symbols, as [value, count]. */
  readonly tail?: readonly [number, number];
}

/**
 * One final dynamic block (RFC 1951, 3.2.7) with the given literal/length and distance code lengths, followed by the given literal/length symbols and matches.
 * The builder takes its codes from the library's canonicalCodes, so a bit-order defect shared by it and the decoder would pass here; the round trips through pako and fflate catch that class instead.
 */
export const dynamicBlock = (
  literal: ReadonlyArray<number>,
  distance: ReadonlyArray<number>,
  symbols: ReadonlyArray<number | Match>,
  extras: DynamicExtras = {},
): Uint8Array => {
  const codeLengthLengths = extras.codeLengthLengths ?? CODE_LENGTH_LENGTHS;
  const writer = new BitWriter();
  writer.writeBits(0b101, 3);
  writer.writeBits(literal.length - 257, 5);
  writer.writeBits(distance.length - 1, 5);
  writer.writeBits(19 - 4, 4);
  for (const symbol of CODE_LENGTH_ORDER) {
    writer.writeBits(codeLengthLengths[symbol] ?? 0, 3);
  }
  const codeCodes = canonicalCodes(codeLengthLengths);
  const runs = extras.runs ?? [...literal, ...distance].map((length): Run => [length, 0]);
  for (const [symbol, extra] of runs) {
    writer.writeBits(codeCodes[symbol] ?? 0, codeLengthLengths[symbol] ?? 0);
    writer.writeBits(extra, REPEAT_BITS.get(symbol) ?? 0);
  }
  const literalCodes = canonicalCodes(literal);
  const distanceCodes = canonicalCodes(distance);
  for (const item of symbols) {
    const [symbol, distanceSymbol] = typeof item === 'number' ? [item, undefined] : item;
    writer.writeBits(literalCodes[symbol] ?? 0, literal[symbol] ?? 0);
    if (distanceSymbol !== undefined) {
      writer.writeBits(distanceCodes[distanceSymbol] ?? 0, distance[distanceSymbol] ?? 0);
    }
  }
  if (extras.tail !== undefined) {
    writer.writeBits(...extras.tail);
  }
  return writer.finish();
};

/** RFC 1950, 2.2: a zlib stream is CMF 78, an FLG that makes the header a multiple of 31, the raw deflate data and the Adler-32 of the decoded data, most-significant byte first. */
export const zlib = (raw: Uint8Array, decoded: Uint8Array = new Uint8Array()): Uint8Array => {
  const checksum = adler32(decoded);
  return concat([Uint8Array.of(0x78, 0x01), raw, Uint8Array.of(checksum >>> 24, (checksum >>> 16) & 255, (checksum >>> 8) & 255, checksum & 255)]);
};
