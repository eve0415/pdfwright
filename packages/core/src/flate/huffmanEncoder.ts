import { reverseBits } from './tables.ts';

// RFC 1951, 3.2.7: at most 286 symbols, and one fewer merged node. A build finishes before the next starts.
// Leaves and merged nodes occupy consecutive ranges in these arrays, each sorted by weight then minimum symbol.
const WEIGHT = new Float64Array(2 * 286);
const MINIMUM = new Uint16Array(2 * 286);
const PARENT = new Uint16Array(2 * 286);

const before = (a: number, b: number): boolean => {
  const left = WEIGHT[a] ?? 0;
  const right = WEIGHT[b] ?? 0;
  return left < right || (left === right && (MINIMUM[a] ?? 0) < (MINIMUM[b] ?? 0));
};

// Merge the two lightest nodes at each step, breaking ties by the smallest symbol in the subtree.
// Parents arrive in order: the weights taken never decrease, and equal sums of successive pairs require all four weights to be equal, so their minimum symbols are also in order.
const lengthCounts = (frequencies: ReadonlyArray<number>, leaves: ReadonlyArray<number>, maxBits: number): Array<number> => {
  const n = leaves.length;
  for (let index = 0; index < n; index++) {
    const symbol = leaves[index] ?? 0;
    WEIGHT[index] = frequencies[symbol] ?? 0;
    MINIMUM[index] = symbol;
  }
  let leaf = 0;
  let merged = n;
  const root = 2 * n - 2;
  for (let parent = n; parent <= root; parent++) {
    const left = leaf < n && (merged === parent || before(leaf, merged)) ? leaf++ : merged++;
    const right = leaf < n && (merged === parent || before(leaf, merged)) ? leaf++ : merged++;
    PARENT[left] = parent;
    PARENT[right] = parent;
    WEIGHT[parent] = (WEIGHT[left] ?? 0) + (WEIGHT[right] ?? 0);
    MINIMUM[parent] = Math.min(MINIMUM[left] ?? 0, MINIMUM[right] ?? 0);
  }
  // Walk back from the root. Each parent now holds its depth, so a child no longer needs its link after reading it.
  const counts = Array<number>(maxBits + 1).fill(0);
  PARENT[root] = 0;
  for (let index = root - 1; index >= 0; index--) {
    const depth = 1 + (PARENT[PARENT[index] ?? 0] ?? 0);
    PARENT[index] = depth;
    if (index < n) {
      const length = Math.min(depth, maxBits);
      counts[length] = (counts[length] ?? 0) + 1;
    }
  }
  return counts;
};

export const buildCodeLengths = (frequencies: ReadonlyArray<number>, maxBits: number): Array<number> => {
  const lengths = Array<number>(frequencies.length).fill(0);
  const leaves: Array<number> = [];
  for (let symbol = 0; symbol < frequencies.length; symbol++) {
    if ((frequencies[symbol] ?? 0) > 0) {
      leaves.push(symbol);
    }
  }
  if (leaves.length <= 1) {
    const only = leaves[0];
    if (only !== undefined) {
      lengths[only] = 1;
    }
    return lengths;
  }
  leaves.sort((a, b) => (frequencies[a] ?? 0) - (frequencies[b] ?? 0) || a - b);
  const counts = lengthCounts(frequencies, leaves, maxBits);
  // Split shorter codes until the clipped tree satisfies the Kraft equality at the bit limit.
  let usedSlots = counts.reduce((sum, count, bits) => sum + (bits === 0 ? 0 : count * (1 << (maxBits - bits))), 0);
  while (usedSlots > 1 << maxBits) {
    let bits = maxBits - 1;
    while (bits > 0 && counts[bits] === 0) {
      bits--;
    }
    counts[bits] = (counts[bits] ?? 0) - 1;
    counts[bits + 1] = (counts[bits + 1] ?? 0) + 2;
    counts[maxBits] = (counts[maxBits] ?? 0) - 1;
    usedSlots--;
  }
  let index = 0;
  for (let bits = maxBits; bits > 0; bits--) {
    for (let count = counts[bits] ?? 0; count > 0; count--) {
      lengths[leaves[index++] ?? 0] = bits;
    }
  }
  return lengths;
};

export const canonicalCodes = (lengths: ReadonlyArray<number>): Array<number> => {
  const maximum = Math.max(0, ...lengths);
  const counts = Array<number>(maximum + 1).fill(0);
  for (const length of lengths) {
    if (length > 0) {
      counts[length] = (counts[length] ?? 0) + 1;
    }
  }
  const next = Array<number>(maximum + 1).fill(0);
  let code = 0;
  for (let bits = 1; bits <= maximum; bits++) {
    code = (code + (counts[bits - 1] ?? 0)) << 1;
    next[bits] = code;
  }
  return lengths.map(length => {
    if (length === 0) {
      return 0;
    }
    const current = next[length] ?? 0;
    next[length] = current + 1;
    return reverseBits(current, length);
  });
};
