type Srgb = readonly [red: number, green: number, blue: number, alpha: number];

const BYTE = 255;
const ALPHA_SCALE = BYTE * BYTE;
const roundByte = (value: number): number => Math.floor(value + 0.5);

/** Composites a solid byte-valued sRGB colour into straight-alpha RGBA8 with round-half-up quantization and no scratch buffer. */
export const compositeSpan = (rgba: Uint8ClampedArray, startPixel: number, coverage: Uint8Array, [red, green, blue, alpha]: Srgb): void => {
  if (!Number.isSafeInteger(startPixel) || startPixel < 0 || (startPixel + coverage.length) * 4 > rgba.length) {
    throw new RangeError('The coverage span exceeds the RGBA buffer.');
  }
  let offset = startPixel * 4;
  for (const value of coverage) {
    // ISO 32000-1:2008, 11.3.6, Normal source-over.
    const source = alpha * value;
    if (source !== 0) {
      const sourceWeight = source * BYTE;
      const backdropWeight = (rgba[offset + 3] ?? 0) * (ALPHA_SCALE - source);
      const weight = sourceWeight + backdropWeight;
      const resultAlpha = roundByte(weight / ALPHA_SCALE);
      rgba[offset] = resultAlpha === 0 ? 0 : roundByte((red * sourceWeight + (rgba[offset] ?? 0) * backdropWeight) / weight);
      rgba[offset + 1] = resultAlpha === 0 ? 0 : roundByte((green * sourceWeight + (rgba[offset + 1] ?? 0) * backdropWeight) / weight);
      rgba[offset + 2] = resultAlpha === 0 ? 0 : roundByte((blue * sourceWeight + (rgba[offset + 2] ?? 0) * backdropWeight) / weight);
      rgba[offset + 3] = resultAlpha;
    }
    offset += 4;
  }
};
