import { InvalidArgumentError } from '@pdfwright/core';

type FseDistributionReason = 'table-shape' | 'normalized-count' | 'distribution';

export class InvalidFseDistributionError extends Error {
  readonly reason: FseDistributionReason;

  constructor(message: string, reason: FseDistributionReason) {
    super(message);
    this.name = 'InvalidFseDistributionError';
    this.reason = reason;
  }
}

export interface FseCell {
  readonly symbol: number;
  readonly bits: number;
  readonly base: number;
}

export interface FseTable {
  readonly accuracy: number;
  readonly cells: ReadonlyArray<FseCell>;
  initialState: (symbol: number) => number;
  invert: (symbol: number, nextState: number) => { readonly state: number; readonly bits: number; readonly value: number };
}

/** Builds the RFC 8878, 4.1.1 decoding table and inverts its transitions for encoding. */
export const buildFseTable = (distribution: ReadonlyArray<number>, accuracy: number): FseTable => {
  // RFC 8878, 4.1.1: Accuracy_Log is a four-bit value plus 5; at most 256 symbols, at least two nonzero counts, and -1 contributes one cell to the exact total.
  if (!Number.isInteger(accuracy) || accuracy < 5 || accuracy > 20 || distribution.length > 256) {
    throw new InvalidFseDistributionError('invalid FSE table log or symbol count', 'table-shape');
  }
  const size = 2 ** accuracy;
  let total = 0;
  let present = 0;
  for (const probability of distribution) {
    if (!Number.isInteger(probability) || probability < -1 || probability > size) {
      throw new InvalidFseDistributionError('invalid normalized FSE count', 'normalized-count');
    }
    total += Math.abs(probability);
    if (probability !== 0) {
      present++;
    }
  }
  if (total !== size || present < 2) {
    throw new InvalidFseDistributionError('invalid normalized FSE distribution', 'distribution');
  }
  const symbols = new Int16Array(size);
  const next = new Uint32Array(distribution.length);
  let high = size - 1;
  for (const [symbol, probability] of distribution.entries()) {
    if (probability === -1) {
      symbols[high--] = symbol;
      next[symbol] = 1;
    } else {
      next[symbol] = probability;
    }
  }
  // An odd step visits every position of this power-of-two table once per cycle.
  // Positive counts fill exactly the positions outside the tail reserved for -1.
  const step = (size >> 1) + (size >> 3) + 3;
  let position = 0;
  for (const [symbol, probability] of distribution.entries()) {
    for (let count = 0; count < probability; count++) {
      symbols[position] = symbol;
      position = (position + step) & (size - 1);
      while (position > high) {
        position = (position + step) & (size - 1);
      }
    }
  }
  const cells: Array<FseCell> = [];
  for (const symbol of symbols) {
    const nextNumber = next[symbol] ?? 0;
    next[symbol] = nextNumber + 1;
    const bits = accuracy - Math.floor(Math.log2(nextNumber));
    cells.push({ symbol, bits, base: nextNumber * 2 ** bits - size });
  }
  return {
    accuracy,
    cells,
    initialState: symbol => {
      const state = cells.findIndex(cell => cell.symbol === symbol);
      if (state === -1) {
        throw new InvalidArgumentError('symbol absent from predefined FSE table');
      }
      return state;
    },
    invert: (symbol, nextState) => {
      const state = cells.findIndex(cell => cell.symbol === symbol && nextState >= cell.base && nextState < cell.base + 2 ** cell.bits);
      if (state === -1) {
        throw new InvalidArgumentError('FSE state transition is unavailable');
      }
      const cell = cells[state];
      if (cell === undefined) {
        throw new InvalidArgumentError('FSE cell is missing');
      }
      return { state, bits: cell.bits, value: nextState - cell.base };
    },
  };
};
