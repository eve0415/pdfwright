import { InvalidArgumentError } from '@pdfwright/core';
import { allocateBytes } from '@pdfwright/core/codec';

import { MAX_BLOCK_SIZE } from './frameLayout.ts';

export interface MatchSequence {
  readonly literalLength: number;
  readonly matchLength: number;
  readonly offset: number;
}

export interface MatchParse {
  /** The literals of every sequence in order, then those that follow the last match. */
  readonly literals: Uint8Array;
  readonly sequences: ReadonlyArray<MatchSequence>;
}

export interface MatchFinder {
  /** Parses blocks in input order, carrying hash-chain history across calls. */
  parseBlock: (start: number, end: number) => MatchParse;
}

const WINDOW = 2_097_151;
// A search follows a link only from a position at most WINDOW back, and inserts happen after the search, so a ring of WINDOW + 1 links is never overwritten before it is read.
const RING_MASK = WINDOW;
const MAX_CHAIN = 16;
const MIN_MATCH = 4;
const MAX_MATCH = 131_074;

const join = (parts: ReadonlyArray<Uint8Array>): Uint8Array => {
  const output = allocateBytes(
    parts.reduce((sum, part) => sum + part.length, 0),
    'the literals of a Zstandard block',
  );
  let offset = 0;
  for (const part of parts) {
    output.set(part, offset);
    offset += part.length;
  }
  return output;
};

/** Greedily finds LZ matches with a 2 MiB window and a fixed 16-entry hash-chain search. */
export const createMatchFinder = (input: Uint8Array): MatchFinder => {
  const head = new Int32Array(65_536).fill(-1);
  const previous = new Int32Array(Math.min(input.length, RING_MASK + 1)).fill(-1);
  let nextStart = 0;
  const hashAt = (position: number): number => {
    const word = ((input[position] ?? 0) << 24) | ((input[position + 1] ?? 0) << 16) | ((input[position + 2] ?? 0) << 8) | (input[position + 3] ?? 0);
    return (Math.imul(word, 0x9e_37_79_b1) >>> 16) & 0xff_ff;
  };
  const insert = (position: number): void => {
    if (position + MIN_MATCH > input.length) {
      return;
    }
    const hash = hashAt(position);
    previous[position & RING_MASK] = head[hash] ?? -1;
    head[hash] = position;
  };
  const bestMatch = (position: number, end: number) => {
    let candidate = head[hashAt(position)] ?? -1;
    let bestLength = 0;
    let bestOffset = 0;
    let steps = 0;
    const limit = Math.min(end - position, MAX_MATCH);
    while (candidate >= 0 && position - candidate <= WINDOW && steps < MAX_CHAIN) {
      // A candidate longer than the best so far agrees with it at index bestLength; a tie keeps the earlier candidate.
      if (input[candidate + bestLength] === input[position + bestLength]) {
        let length = 0;
        while (length < limit && input[candidate + length] === input[position + length]) {
          length++;
        }
        if (length > bestLength) {
          bestLength = length;
          bestOffset = position - candidate;
          if (length === limit) {
            break;
          }
        }
      }
      candidate = previous[candidate & RING_MASK] ?? -1;
      steps++;
    }
    return { length: bestLength, offset: bestOffset };
  };
  return {
    parseBlock: (start, end) => {
      if (start !== nextStart || end < start || end > input.length || end - start > MAX_BLOCK_SIZE) {
        throw new InvalidArgumentError('match blocks must be sequential and at most 128 KiB');
      }
      const parts: Array<Uint8Array> = [];
      const sequences: Array<MatchSequence> = [];
      let position = start;
      let literalStart = start;
      while (position + MIN_MATCH <= end) {
        const match = bestMatch(position, end);
        if (match.length >= MIN_MATCH) {
          parts.push(input.subarray(literalStart, position));
          sequences.push({ literalLength: position - literalStart, matchLength: match.length, offset: match.offset });
          const matchEnd = position + match.length;
          while (position < matchEnd) {
            insert(position++);
          }
          literalStart = position;
        } else {
          insert(position++);
        }
      }
      while (position < end) {
        insert(position++);
      }
      parts.push(input.subarray(literalStart, end));
      nextStart = end;
      return { literals: join(parts), sequences };
    },
  };
};
