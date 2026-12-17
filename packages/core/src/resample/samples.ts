import type { Span } from './boxReducer.ts';

/** The bytes one row of `width` samples of `channels` components of `bits` bits holds: rows start on a byte (ISO 32000-1:2008, 8.9.3). */
export const rowBytes = (width: number, channels: number, bits: number): number => Math.ceil((width * channels * bits) / 8);

/** The n-bit sample at `index`, counting samples, of a row whose samples are packed from the most significant bit (ISO 32000-1:2008, 8.9.3). */
export const sampleAt = (row: Uint8Array, index: number, bits: number): number => {
  if (bits === 8) {
    return row[index] ?? 0;
  }
  if (bits === 16) {
    return (row[index * 2] ?? 0) * 256 + (row[index * 2 + 1] ?? 0);
  }
  const bit = index * bits;
  // Math.floor rather than `bit >> 3`, which wraps past 2^31 bits; `bit & 7` keeps the low bits of any safe integer.
  return ((row[Math.floor(bit / 8)] ?? 0) >> (8 - bits - (bit & 7))) & ((1 << bits) - 1);
};

/**
 * The nearest 8-bit code to an n-bit sample c: floor((255 × c + h) / (2^n − 1)) with h = floor((2^n − 1) / 2).
 * For 1, 2, 4 and 8 bits, whose maximum divides 255, this is exact: the code maps onto the same value of the Decode range as the sample (8.9.5.2). For 16 bits it is within half a level of 8 bits of the sample's place in the range.
 */
export const codeOf = (sample: number, bits: number): number => {
  const maximum = bits === 16 ? 65_535 : (1 << bits) - 1;
  return Math.floor((255 * sample + Math.floor(maximum / 2)) / maximum);
};

/**
 * Unpacks the samples of `columns` from a row of `bits`-bit samples of `channels` components into one byte a component in `out`: as 8-bit codes (codeOf) for `codes`, or as the raw samples, at most 8 bits, for `indices`, since an index into a lookup cannot be rescaled.
 */
export const unpackRow = (row: Uint8Array, columns: Span, channels: number, bits: number, mode: 'codes' | 'indices', out: Uint8Array): void => {
  let at = 0;
  const first = columns.start * channels;
  const last = columns.end * channels;
  if (bits === 8) {
    for (let index = first; index < last; index++) {
      out[at++] = row[index] ?? 0;
    }
    return;
  }
  for (let index = first; index < last; index++) {
    const sample = sampleAt(row, index, bits);
    out[at++] = mode === 'indices' ? sample : codeOf(sample, bits);
  }
};
