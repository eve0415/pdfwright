import { allocate } from '../error/allocation.ts';

import { DISTANCE_BASE, DISTANCE_CODE, fillCodeTables, LENGTH_BASE, LENGTH_CODE } from './tables.ts';

interface LevelLimits {
  chain: number;
  lazy: number;
}

const DEFAULT_LIMITS: LevelLimits = { chain: 128, lazy: 2 };

// Chain limits and lazy-match thresholds for levels 1-9; both bounds increase with compression effort.
const LEVEL_LIMITS: ReadonlyArray<LevelLimits> = [
  { chain: 0, lazy: 0 },
  { chain: 4, lazy: 0 },
  { chain: 8, lazy: 0 },
  { chain: 16, lazy: 1 },
  { chain: 32, lazy: 1 },
  { chain: 64, lazy: 1 },
  DEFAULT_LIMITS,
  { chain: 256, lazy: 2 },
  { chain: 512, lazy: 2 },
  { chain: 1024, lazy: 2 },
];

const hashAt = (data: Uint8Array, position: number): number =>
  ((data[position] ?? 0) * 251 + (data[position + 1] ?? 0) * 31 + (data[position + 2] ?? 0)) & 65_535;

// Indexed loops over words, because iterating a typed array with for...of allocates an iterator result per element in unoptimized code.
export interface TokenList {
  readonly words: Uint32Array;
  readonly count: number;
}

const INITIAL_TOKENS = 8192;

// A block can contain one literal per byte or just one match per 258 bytes. Keep the words for the next block, starting with at most 32 KiB and growing only as the block produces more tokens.
export class TokenBuffer implements TokenList {
  words: Uint32Array = new Uint32Array(0);
  count: number = 0;
  private limit = 0;

  reset(limit: number): void {
    this.count = 0;
    this.limit = limit;
  }

  private grow(): void {
    const capacity = Math.min(this.limit, Math.max(INITIAL_TOKENS, 4 * this.words.length));
    const grown = allocate(Uint32Array, capacity, 'the tokens of a flate run block');
    grown.set(this.words);
    this.words = grown;
  }

  push(word: number): void {
    if (this.count === this.words.length) {
      this.grow();
    }
    this.words[this.count++] = word;
  }
}

// A token is one 32-bit word: bits 0-8 hold the literal/length symbol (a literal byte is below 256), and for a match bits 9-13 hold the distance symbol, bits 14-18 the length extra value and bits 19-31 the distance extra value (RFC 1951, 3.2.5).
export const matchToken = (length: number, distance: number): number => {
  fillCodeTables();
  const lengthCode = LENGTH_CODE[length - 3] ?? 0;
  const distanceCode = DISTANCE_CODE[distance <= 256 ? distance - 1 : 256 + ((distance - 1) >>> 7)] ?? 0;
  return (257 + lengthCode) | (distanceCode << 9) | ((length - (LENGTH_BASE[lengthCode] ?? 0)) << 14) | ((distance - (DISTANCE_BASE[distanceCode] ?? 0)) << 19);
};

// RFC 1951, 3.2: chains only need the last 32 KiB. Links are overwritten before use, and clearing the heads makes each block independent.
// Tokenization is synchronous and makes no callbacks, so successive blocks can share these arrays.
const WINDOW = 32_768;
let heads: Int32Array | undefined;
let previous: Int32Array | undefined;

// Compare four bytes at once. In big-endian order the leading equal bits give the number of whole bytes before the first difference.
const matchLength = (view: DataView, position: number, candidate: number, limit: number): number => {
  let length = 0;
  while (length + 4 <= limit) {
    const difference = view.getUint32(position + length) ^ view.getUint32(candidate + length);
    if (difference !== 0) {
      return length + (Math.clz32(difference) >>> 3);
    }
    length += 4;
  }
  while (length < limit && view.getUint8(position + length) === view.getUint8(candidate + length)) {
    length++;
  }
  return length;
};

// The best match longer than the threshold, packed as distance and a nine-bit length, or zero.
const findMatch = (view: DataView, links: Int32Array, position: number, head: number, chain: number, threshold: number): number => {
  const limit = Math.min(258, view.byteLength - position);
  const oldest = Math.max(0, position - WINDOW);
  let best = threshold;
  let tail = view.getUint16(position + best - 1);
  let match = 0;
  let candidate = head;
  for (let left = chain; candidate >= oldest && left > 0; left--) {
    // A longer match must agree on the two bytes ending at offset best. Rejections still count against the chain limit.
    if (view.getUint16(candidate + best - 1) === tail) {
      const length = matchLength(view, position, candidate, limit);
      if (length > best) {
        match = ((position - candidate) << 9) | length;
        if (length === limit) {
          break;
        }
        best = length;
        tail = view.getUint16(position + best - 1);
      }
    }
    candidate = links[candidate & (WINDOW - 1)] ?? -1;
  }
  return match;
};

// For large token lists level one probes only the most recent occurrence of a four-byte key. After a string of misses, probe at increasing intervals, still emitting every intervening byte as a literal.
const fastTokens = (view: DataView, table: Int32Array, tokens: TokenBuffer, start: number): void => {
  const end = view.byteLength;
  let position = start;
  let misses = 0;
  while (position + 4 <= end) {
    const word = view.getUint32(position);
    const hash = Math.imul(word, 0x9e_37_79_b1) >>> 16;
    const candidate = table[hash] ?? -1;
    table[hash] = position;
    const distance = position - candidate;
    if (candidate >= 0 && distance <= WINDOW && view.getUint32(candidate) === word) {
      const length = 4 + matchLength(view, position + 4, candidate + 4, Math.min(254, end - position - 4));
      tokens.push(matchToken(length, distance));
      position += length;
      misses = 0;
      // Index one word at the end of the match so short runs can continue at the same distance.
      if (position + 3 <= end) {
        const at = position - Math.min(distance, 4);
        table[Math.imul(view.getUint32(at), 0x9e_37_79_b1) >>> 16] = at;
      }
    } else {
      const stop = Math.min(end, position + 1 + (misses >>> 5));
      misses++;
      do {
        tokens.push(view.getUint8(position++));
      } while (position < stop);
    }
  }
  while (position < end) {
    tokens.push(view.getUint8(position++));
  }
};

export const tokenize = (data: Uint8Array, level: number, tokens: TokenBuffer): void => {
  const end = data.length;
  tokens.reset(end);
  const view = new DataView(data.buffer, data.byteOffset, end);
  const { chain, lazy } = LEVEL_LIMITS[level] ?? DEFAULT_LIMITS;
  const table = (heads ??= new Int32Array(65_536));
  table.fill(-1);
  const links = (previous ??= new Int32Array(WINDOW));
  let position = 0;
  let ahead = 0;
  // Keep short token lists on the normal chains. Once the tokens alone span a 32 KiB window, cap the cost of level one at one probe per search.
  const fastAt = level === 1 ? INITIAL_TOKENS : Number.POSITIVE_INFINITY;
  while (position + 2 < end) {
    if (tokens.count === fastAt) {
      table.fill(-1);
      fastTokens(view, table, tokens, position);
      return;
    }
    const hash = hashAt(data, position);
    const head = table[hash] ?? -1;
    const match = ahead || findMatch(view, links, position, head, chain, 2);
    ahead = 0;
    links[position & (WINDOW - 1)] = head;
    table[hash] = position;
    if (match === 0) {
      tokens.push(data[position++] ?? 0);
      continue;
    }
    const length = match & 511;
    // RFC 1951, 4: a lazy match wins only if it beats the current length by more than lazy. Skip the search if even the longest possible match cannot win.
    const threshold = length + lazy;
    if (lazy > 0 && threshold < 258 && position + 1 + threshold < end) {
      ahead = findMatch(view, links, position + 1, table[hashAt(data, position + 1)] ?? -1, chain, threshold);
      if (ahead !== 0) {
        tokens.push(data[position++] ?? 0);
        continue;
      }
    }
    const distance = match >>> 9;
    tokens.push(matchToken(length, distance));
    const stop = Math.min(position + length, end - 2);
    // In an overlapping match every three-byte key repeats at the match distance up to the last two bytes.
    // Any key with a full chain of newer occurrences in that run is already unreachable by the next search.
    const first = Math.max(position + 1, position + length - 2 - distance * chain);
    for (let at = first; at < stop; at++) {
      const key = hashAt(data, at);
      links[at & (WINDOW - 1)] = table[key] ?? -1;
      table[key] = at;
    }
    position += length;
  }
  while (position < end) {
    tokens.push(data[position++] ?? 0);
  }
};
