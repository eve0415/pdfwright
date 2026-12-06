import type { Span } from './boxReducer.ts';

/** The bytes one row of `width` samples of `channels` components of `bits` bits holds: rows start on a byte (ISO 32000-1:2008, 8.9.3). */
export const rowBytes = (width: number, channels: number, bits: number): number => Math.ceil((width * channels * bits) / 8);

// The n-bit sample at `index`, counting samples, of a row whose samples are packed from the most significant bit (ISO 32000-1:2008, 8.9.3).
const sampleAt = (row: Uint8Array, index: number, bits: number): number => {
  if (bits === 8) {
    return row[index] ?? 0;
  }
  if (bits === 16) {
    return (row[index * 2] ?? 0) * 256 + (row[index * 2 + 1] ?? 0);
  }
  const bit = index * bits;
  return ((row[bit >> 3] ?? 0) >> (8 - bits - (bit & 7))) & ((1 << bits) - 1);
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

/**
 * Marks with alpha 0 each sample of `columns` whose every component lies within its colour key range, a minimum and maximum raw sample for each component, compared before any Decode (ISO 32000-1:2008, 8.9.6.4), and with 255 each other sample.
 */
export const colourKeyRow = (row: Uint8Array, columns: Span, channels: number, bits: number, ranges: ReadonlyArray<number>, alpha: Uint8Array): void => {
  for (let sample = columns.start; sample < columns.end; sample++) {
    let masked = true;
    for (let channel = 0; channel < channels && masked; channel++) {
      const value = sampleAt(row, sample * channels + channel, bits);
      masked = value >= (ranges[channel * 2] ?? 0) && value <= (ranges[channel * 2 + 1] ?? 0);
    }
    alpha[sample - columns.start] = masked ? 0 : 255;
  }
};

/**
 * The alpha bytes of a row of a soft mask, or of a stencil used as a mask, over `columns`: each sample s of n bits decoded through `decode` as Dmin + s × (Dmax − Dmin) / (2^n − 1) (8.9.5.2), clamped to 0 to 1, and scaled to the nearest byte.
 * A stencil (ISO 32000-1:2008, 8.9.6.2 and 8.9.6.3) paints where its decoded sample is 0, so its alpha is 255 there and 0 where it is 1: `stencil` inverts the decoded value.
 */
export const alphaRow = (row: Uint8Array, columns: Span, bits: number, decode: readonly [number, number], stencil: boolean, alpha: Uint8Array): void => {
  const maximum = bits === 16 ? 65_535 : (1 << bits) - 1;
  const [low, high] = decode;
  for (let sample = columns.start; sample < columns.end; sample++) {
    const decoded = low + (sampleAt(row, sample, bits) * (high - low)) / maximum;
    const value = stencil ? 1 - decoded : decoded;
    alpha[sample - columns.start] = Math.floor((value > 0 ? (value < 1 ? value : 1) : 0) * 255 + 0.5);
  }
};

/**
 * Removes the Matte a soft-masked image's samples were blended with (ISO 32000-1:2008, 11.6.5.3): a stored component c′ is m + α × (c − m), so c = m + (c′ − m) / α, computed on the 8-bit codes, which the image's linear Decode maps onto components, with `matte` already in codes, and clamped to the codes 0 to 255; a sample of alpha 0 keeps its codes, since it adds nothing to what is drawn.
 */
export const unblendRow = (codes: Uint8Array, alpha: Uint8Array, channels: number, matte: ReadonlyArray<number>): void => {
  for (let sample = 0; sample < alpha.length; sample++) {
    const opacity = alpha[sample] ?? 0;
    if (opacity === 0 || opacity === 255) {
      continue;
    }
    for (let channel = 0; channel < channels; channel++) {
      const at = sample * channels + channel;
      const background = matte[channel] ?? 0;
      const value = background + (((codes[at] ?? 0) - background) * 255) / opacity;
      codes[at] = Math.floor((value > 0 ? (value < 255 ? value : 255) : 0) + 0.5);
    }
  }
};
