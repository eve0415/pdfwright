import { InvalidArgumentError } from '@pdfwright/core';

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
    throw new InvalidArgumentError('invalid FSE table log or symbol count', 'fse-distribution');
  }
  const size = 2 ** accuracy;
  let total = 0;
  let present = 0;
  for (const probability of distribution) {
    if (!Number.isInteger(probability) || probability < -1 || probability > size) {
      throw new InvalidArgumentError('invalid normalized FSE count', 'fse-distribution');
    }
    total += Math.abs(probability);
    if (probability !== 0) {
      present++;
    }
  }
  if (total !== size || present < 2) {
    throw new InvalidArgumentError('invalid normalized FSE distribution', 'fse-distribution');
  }
  const symbols = new Int16Array(size).fill(-1);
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
  if (position !== 0) {
    throw new InvalidArgumentError('invalid predefined FSE distribution');
  }
  const cells: Array<FseCell> = [];
  for (const symbol of symbols) {
    if (symbol < 0) {
      throw new InvalidArgumentError('incomplete predefined FSE table');
    }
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
