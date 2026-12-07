import type { Bounds } from './path.ts';

type Srgb = readonly [red: number, green: number, blue: number, alpha: number];

const BYTE = 255;
const ALPHA_SCALE = BYTE * BYTE;
const roundByte = (value: number): number => Math.floor(value + 0.5);

// Composites the coverage bytes from `from` to `to` into the RGBA pixels from byte `offset` on, one pixel per byte.
const compositeRun = (rgba: Uint8ClampedArray, offset: number, coverage: Uint8Array, from: number, to: number, [red, green, blue, alpha]: Srgb): void => {
  let at = offset;
  for (let index = from; index < to; index++) {
    // ISO 32000-1:2008, 11.3.6, Normal source-over.
    const source = alpha * (coverage[index] ?? 0);
    if (source !== 0) {
      const sourceWeight = source * BYTE;
      const backdropWeight = (rgba[at + 3] ?? 0) * (ALPHA_SCALE - source);
      const weight = sourceWeight + backdropWeight;
      const resultAlpha = roundByte(weight / ALPHA_SCALE);
      rgba[at] = resultAlpha === 0 ? 0 : roundByte((red * sourceWeight + (rgba[at] ?? 0) * backdropWeight) / weight);
      rgba[at + 1] = resultAlpha === 0 ? 0 : roundByte((green * sourceWeight + (rgba[at + 1] ?? 0) * backdropWeight) / weight);
      rgba[at + 2] = resultAlpha === 0 ? 0 : roundByte((blue * sourceWeight + (rgba[at + 2] ?? 0) * backdropWeight) / weight);
      rgba[at + 3] = resultAlpha;
    }
    at += 4;
  }
};

/** Composites a solid byte-valued sRGB colour into straight-alpha RGBA8 with round-half-up quantization and no scratch buffer. */
export const compositeSpan = (rgba: Uint8ClampedArray, startPixel: number, coverage: Uint8Array, colour: Srgb): void => {
  if (!Number.isSafeInteger(startPixel) || startPixel < 0 || (startPixel + coverage.length) * 4 > rgba.length) {
    throw new RangeError('The coverage span exceeds the RGBA buffer.');
  }
  compositeRun(rgba, startPixel * 4, coverage, 0, coverage.length, colour);
};

/**
 * Composites a solid byte-valued sRGB colour through `coverage`, one byte per pixel of `band`, rows top to bottom, into a straight-alpha RGBA8 buffer `width` pixels wide, each row as compositeSpan composites it, with no view or scratch buffer made per row.
 * Throws RangeError for a band that does not lie inside the buffer or a coverage that does not match it.
 */
export const compositeBand = (rgba: Uint8ClampedArray, width: number, band: Bounds, coverage: Uint8Array, colour: Srgb): void => {
  const { left, top, right, bottom } = band;
  if (
    ![left, top, right, bottom].every(value => Number.isSafeInteger(value)) ||
    left < 0 ||
    top < 0 ||
    right < left ||
    bottom < top ||
    right > width ||
    bottom * width * 4 > rgba.length ||
    coverage.length !== (right - left) * (bottom - top)
  ) {
    throw new RangeError('The coverage band exceeds the RGBA buffer.');
  }
  const stride = right - left;
  for (let y = top; y < bottom; y++) {
    const row = (y - top) * stride;
    compositeRun(rgba, (y * width + left) * 4, coverage, row, row + stride, colour);
  }
};

/**
 * Composites per-pixel colours through `coverage`, one byte per pixel of `band`, rows top to bottom, into a straight-alpha RGBA8 buffer `width` pixels wide, Normal source-over (ISO 32000-1:2008, 11.3.6): `colours` holds four bytes for each pixel of the band, its sRGB red, green and blue and its own alpha, and `alpha`, from 0 to 255, is the paint's.
 * A pixel's source alpha is alpha × coverage × its own alpha / 255, so that a pixel whose own alpha is 255 composites byte for byte as compositeBand composites its colour at `alpha`, with the same round-half-up quantization.
 * Throws RangeError for a band that does not lie inside the buffer, or a coverage or colours that do not match it.
 */
export const compositeColours = (rgba: Uint8ClampedArray, width: number, band: Bounds, coverage: Uint8Array, colours: Uint8Array, alpha: number): void => {
  const { left, top, right, bottom } = band;
  const pixels = (right - left) * (bottom - top);
  if (
    ![left, top, right, bottom].every(value => Number.isSafeInteger(value)) ||
    left < 0 ||
    top < 0 ||
    right < left ||
    bottom < top ||
    right > width ||
    bottom * width * 4 > rgba.length ||
    coverage.length !== pixels ||
    colours.length !== pixels * 4
  ) {
    throw new RangeError('The colour band exceeds the RGBA buffer.');
  }
  const stride = right - left;
  for (let y = top; y < bottom; y++) {
    let at = (y * width + left) * 4;
    for (let index = (y - top) * stride, end = index + stride; index < end; index++) {
      // ISO 32000-1:2008, 11.3.6, Normal source-over, as compositeRun computes it.
      const source = (alpha * (coverage[index] ?? 0) * (colours[index * 4 + 3] ?? 0)) / BYTE;
      if (source !== 0) {
        const sourceWeight = source * BYTE;
        const backdropWeight = (rgba[at + 3] ?? 0) * (ALPHA_SCALE - source);
        const weight = sourceWeight + backdropWeight;
        const resultAlpha = roundByte(weight / ALPHA_SCALE);
        rgba[at] = resultAlpha === 0 ? 0 : roundByte(((colours[index * 4] ?? 0) * sourceWeight + (rgba[at] ?? 0) * backdropWeight) / weight);
        rgba[at + 1] = resultAlpha === 0 ? 0 : roundByte(((colours[index * 4 + 1] ?? 0) * sourceWeight + (rgba[at + 1] ?? 0) * backdropWeight) / weight);
        rgba[at + 2] = resultAlpha === 0 ? 0 : roundByte(((colours[index * 4 + 2] ?? 0) * sourceWeight + (rgba[at + 2] ?? 0) * backdropWeight) / weight);
        rgba[at + 3] = resultAlpha;
      }
      at += 4;
    }
  }
};

/** One part of a knockout: its coverage, one byte per pixel of `band`, rows top to bottom, and its byte-valued sRGB colour and alpha. */
export interface KnockoutPart {
  readonly band: { readonly left: number; readonly top: number; readonly right: number; readonly bottom: number };
  readonly coverage: Uint8Array;
  readonly colour: Srgb;
}

const coverageAt = ({ band, coverage }: KnockoutPart, x: number, y: number): number =>
  x < band.left || x >= band.right || y < band.top || y >= band.bottom ? 0 : (coverage[(y - band.top) * (band.right - band.left) + x - band.left] ?? 0);

/**
 * Composites a fill and a stroke of one painting operator as one object, a non-isolated knockout group of the two over the backdrop (ISO 32000-1:2008, 11.7.4.4 and 11.4.6), into a straight-alpha RGBA8 buffer `width` pixels wide, over the union of the two bands.
 * At each pixel, with stroke coverage fs, the result is (1 − fs) × (the fill composited over the backdrop) + fs × (the stroke composited over the backdrop at full shape), averaged on premultiplied colour and rounded once, half up: where the stroke covers the pixel it replaces the fill, and a partial stroke coverage weights the replacement.
 * Where the stroke coverage is 0 the pixel is the fill composited as compositeSpan composites it, and where the fill coverage is 0 the stroke composited as compositeSpan composites it, byte for byte, since the weights are the same integers scaled by 255.
 */
export const compositeKnockout = (rgba: Uint8ClampedArray, width: number, fill: KnockoutPart, stroke: KnockoutPart): void => {
  const left = Math.min(fill.band.left, stroke.band.left);
  const top = Math.min(fill.band.top, stroke.band.top);
  const right = Math.max(fill.band.right, stroke.band.right);
  const bottom = Math.max(fill.band.bottom, stroke.band.bottom);
  if (![left, top, right, bottom].every(value => Number.isSafeInteger(value)) || left < 0 || top < 0 || right > width || bottom * width * 4 > rgba.length) {
    throw new RangeError('The knockout bands exceed the RGBA buffer.');
  }
  const [fillRed, fillGreen, fillBlue, fillAlpha] = fill.colour;
  const [strokeRed, strokeGreen, strokeBlue, strokeAlpha] = stroke.colour;
  // The stroke over the backdrop at full shape keeps this much of the backdrop, out of 65,025.
  const strokeKeep = ALPHA_SCALE - strokeAlpha * BYTE;
  for (let y = top; y < bottom; y++) {
    for (let x = left; x < right; x++) {
      const fillSource = fillAlpha * coverageAt(fill, x, y);
      const strokeShape = coverageAt(stroke, x, y);
      if (fillSource === 0 && strokeAlpha * strokeShape === 0) {
        continue;
      }
      const offset = (y * width + x) * 4;
      const backdropAlpha = rgba[offset + 3] ?? 0;
      const fillShare = BYTE - strokeShape;
      // The weights of the fill colour, the stroke colour and the backdrop colour, out of 255² × 65,025: each part's alpha over the backdrop, out of 255 × 65,025, times 255 − fs for the fill and fs for the stroke.
      const fillWeight = fillShare * fillSource * BYTE;
      const strokeWeight = strokeShape * strokeAlpha * ALPHA_SCALE;
      const backdropWeight = backdropAlpha * (fillShare * (ALPHA_SCALE - fillSource) + strokeShape * strokeKeep);
      const weight = fillWeight + strokeWeight + backdropWeight;
      const resultAlpha = roundByte(weight / (BYTE * ALPHA_SCALE));
      const red = rgba[offset] ?? 0;
      const green = rgba[offset + 1] ?? 0;
      const blue = rgba[offset + 2] ?? 0;
      rgba[offset] = resultAlpha === 0 ? 0 : roundByte((fillRed * fillWeight + strokeRed * strokeWeight + red * backdropWeight) / weight);
      rgba[offset + 1] = resultAlpha === 0 ? 0 : roundByte((fillGreen * fillWeight + strokeGreen * strokeWeight + green * backdropWeight) / weight);
      rgba[offset + 2] = resultAlpha === 0 ? 0 : roundByte((fillBlue * fillWeight + strokeBlue * strokeWeight + blue * backdropWeight) / weight);
      rgba[offset + 3] = resultAlpha;
    }
  }
};
