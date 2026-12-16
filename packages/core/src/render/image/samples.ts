import type { Span } from '../../resample/boxReducer.ts';

import { sampleAt } from '../../resample/samples.ts';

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
