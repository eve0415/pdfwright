import type { BitWriter } from './bitWriter.ts';
import type { TokenList } from './lz77.ts';

import { buildCodeLengths, canonicalCodes } from './huffmanEncoder.ts';
import { CODE_LENGTH_ORDER, DISTANCE_EXTRA, FIXED_DISTANCE_LENGTHS, FIXED_LITERAL_LENGTHS, LENGTH_EXTRA } from './tables.ts';

interface Codebook {
  lengths: ReadonlyArray<number>;
  codes: ReadonlyArray<number>;
}

interface CodedValue {
  symbol: number;
  extra: number;
  extraBits: number;
}

const makeCodebook = (lengths: ReadonlyArray<number>): Codebook => ({ lengths, codes: canonicalCodes(lengths) });

let fixed: [Codebook, Codebook] | undefined;

const fixedCodebooks = (): [Codebook, Codebook] => (fixed ??= [makeCodebook(FIXED_LITERAL_LENGTHS), makeCodebook(FIXED_DISTANCE_LENGTHS)]);

const runLengthCodes = (lengths: ReadonlyArray<number>): Array<CodedValue> => {
  // RFC 1951, 3.2.7 defines repeat codes 16, 17 and 18 for code-length sequences.
  const runs: Array<CodedValue> = [];
  let position = 0;
  while (position < lengths.length) {
    const value = lengths[position] ?? 0;
    let remaining = 1;
    while (position + remaining < lengths.length && lengths[position + remaining] === value) {
      remaining++;
    }
    position += remaining;
    if (value === 0) {
      while (remaining >= 11) {
        const count = Math.min(remaining, 138);
        runs.push({ symbol: 18, extra: count - 11, extraBits: 7 });
        remaining -= count;
      }
      while (remaining >= 3) {
        const count = Math.min(remaining, 10);
        runs.push({ symbol: 17, extra: count - 3, extraBits: 3 });
        remaining -= count;
      }
      while (remaining > 0) {
        runs.push({ symbol: 0, extra: 0, extraBits: 0 });
        remaining--;
      }
    } else {
      runs.push({ symbol: value, extra: 0, extraBits: 0 });
      remaining--;
      while (remaining >= 3) {
        const count = Math.min(remaining, 6);
        runs.push({ symbol: 16, extra: count - 3, extraBits: 2 });
        remaining -= count;
      }
      while (remaining > 0) {
        runs.push({ symbol: value, extra: 0, extraBits: 0 });
        remaining--;
      }
    }
  }
  return runs;
};

// Token layout: see matchToken in lz77.ts.
const frequencies = (tokens: TokenList): [Array<number>, Array<number>] => {
  const literal = Array<number>(286).fill(0);
  const distance = Array<number>(30).fill(0);
  literal[256] = 1;
  for (let index = 0; index < tokens.count; index++) {
    const token = tokens.words[index] ?? 0;
    const symbol = token & 511;
    literal[symbol] = (literal[symbol] ?? 0) + 1;
    if (symbol > 256) {
      const distanceSymbol = (token >>> 9) & 31;
      distance[distanceSymbol] = (distance[distanceSymbol] ?? 0) + 1;
    }
  }
  return [literal, distance];
};

// The end marker is already in the counts. The length and distance extras cost the same with either tree (RFC 1951, 3.2.5).
const bitSavings = (counts: ReadonlyArray<number>, fixed: ReadonlyArray<number>, dynamic: ReadonlyArray<number>): number => {
  let saved = 0;
  for (let symbol = 0; symbol < counts.length; symbol++) {
    saved += (counts[symbol] ?? 0) * ((fixed[symbol] ?? 0) - (dynamic[symbol] ?? 0));
  }
  return saved;
};

const writeSymbol = (writer: BitWriter, codes: Codebook, symbol: number): void => {
  writer.writeBits(codes.codes[symbol] ?? 0, codes.lengths[symbol] ?? 0);
};

// A code and its extra bits fit in one write with up to seven pending bits, except for distance codes longer than 12 bits.
const writeTokens = (writer: BitWriter, tokens: TokenList, books: readonly [Codebook, Codebook]): void => {
  const literal = books[0];
  const distance = books[1];
  for (let index = 0; index < tokens.count; index++) {
    const token = tokens.words[index] ?? 0;
    const symbol = token & 511;
    const code = literal.codes[symbol] ?? 0;
    const bits = literal.lengths[symbol] ?? 0;
    if (symbol < 256) {
      writer.writeBits(code, bits);
      continue;
    }
    writer.writeBits(code | (((token >>> 14) & 31) << bits), bits + (LENGTH_EXTRA[symbol - 257] ?? 0));
    const distanceSymbol = (token >>> 9) & 31;
    const distanceCode = distance.codes[distanceSymbol] ?? 0;
    const distanceBits = distance.lengths[distanceSymbol] ?? 0;
    const extra = DISTANCE_EXTRA[distanceSymbol] ?? 0;
    if (distanceBits + extra <= 25) {
      writer.writeBits(distanceCode | ((token >>> 19) << distanceBits), distanceBits + extra);
    } else {
      writer.writeBits(distanceCode, distanceBits);
      writer.writeBits(token >>> 19, extra);
    }
  }
  writeSymbol(writer, literal, 256);
};

// Write the dynamic header only when its codes save more bits than the header costs.
const dynamicCodebooks = (writer: BitWriter, tokens: TokenList, final: boolean): [Codebook, Codebook] | undefined => {
  const counts = frequencies(tokens);
  const literalLengths = buildCodeLengths(counts[0], 15);
  // Give a literal-only block a single one-bit distance code for its header, with no occurrences in the cost calculation.
  const distanceLengths = counts[1].some(count => count > 0) ? buildCodeLengths(counts[1], 15) : [1];
  let literalCount = literalLengths.length;
  while (literalCount > 257 && literalLengths[literalCount - 1] === 0) {
    literalCount--;
  }
  let distanceCount = distanceLengths.length;
  while (distanceCount > 1 && distanceLengths[distanceCount - 1] === 0) {
    distanceCount--;
  }
  const saved = bitSavings(counts[0], FIXED_LITERAL_LENGTHS, literalLengths) + bitSavings(counts[1], FIXED_DISTANCE_LENGTHS, distanceLengths);
  // Even before run codes, the dynamic header needs 14 bits and at least four three-bit code lengths (RFC 1951, 3.2.7).
  if (saved <= 14 + 4 * 3) {
    return undefined;
  }
  const runs = runLengthCodes([...literalLengths.slice(0, literalCount), ...distanceLengths.slice(0, distanceCount)]);
  const codeFrequencies = Array.from({ length: 19 }, () => 0);
  for (const run of runs) {
    codeFrequencies[run.symbol] = (codeFrequencies[run.symbol] ?? 0) + 1;
  }
  const codeLengths = buildCodeLengths(codeFrequencies, 7);
  let codeCount = CODE_LENGTH_ORDER.length;
  while (codeCount > 4 && codeLengths[CODE_LENGTH_ORDER[codeCount - 1] ?? 0] === 0) {
    codeCount--;
  }
  let headerBits = 14 + codeCount * 3;
  for (const run of runs) {
    headerBits += (codeLengths[run.symbol] ?? 0) + run.extraBits;
  }
  if (saved <= headerBits) {
    return undefined;
  }
  const codeBook = makeCodebook(codeLengths);
  writer.writeBits((final ? 1 : 0) | 4, 3);
  writer.writeBits(literalCount - 257, 5);
  writer.writeBits(distanceCount - 1, 5);
  writer.writeBits(codeCount - 4, 4);
  for (let index = 0; index < codeCount; index++) {
    writer.writeBits(codeLengths[CODE_LENGTH_ORDER[index] ?? 0] ?? 0, 3);
  }
  for (const run of runs) {
    writeSymbol(writer, codeBook, run.symbol);
    writer.writeBits(run.extra, run.extraBits);
  }
  return [makeCodebook(literalLengths), makeCodebook(distanceLengths)];
};

export const writeCompressedBlock = (writer: BitWriter, tokens: TokenList, final: boolean): void => {
  const books = dynamicCodebooks(writer, tokens, final);
  if (books === undefined) {
    writer.writeBits((final ? 1 : 0) | 2, 3);
  }
  writeTokens(writer, tokens, books ?? fixedCodebooks());
};
