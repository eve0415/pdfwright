import type { BlendMode } from './blend.ts';
import type { Bounds } from './path.ts';

import { blendColour } from './blend.ts';
import { bandPixels, intersectBounds } from './path.ts';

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

/** A straight-alpha RGBA8 buffer over `box`, in the page's pixel coordinates: four bytes for each pixel of the box, rows top to bottom. */
export interface Raster {
  readonly rgba: Uint8ClampedArray;
  readonly box: Bounds;
}

/** A soft mask's values, one byte for each pixel of `box`, rows top to bottom, and the value, from 0 to 255, it takes at every pixel outside `box`. */
export interface CoverageMask {
  readonly bytes: Uint8Array;
  readonly box: Bounds;
  readonly outside: number;
}

const checkRaster = ({ rgba, box }: Raster): void => {
  if (rgba.length !== bandPixels(box) * 4) {
    throw new RangeError('The RGBA buffer does not match its box.');
  }
};

const checkMask = (mask: CoverageMask | undefined): void => {
  if (mask !== undefined && (mask.bytes.length !== bandPixels(mask.box) || !Number.isInteger(mask.outside) || mask.outside < 0 || mask.outside > BYTE)) {
    throw new RangeError('The mask does not match its box.');
  }
};

const checkCoverage = (band: Bounds, coverage: Uint8Array): void => {
  if (coverage.length !== bandPixels(band)) {
    throw new RangeError('The coverage does not match its band.');
  }
};

const maskAt = ({ bytes, box, outside }: CoverageMask, x: number, y: number): number =>
  x < box.left || x >= box.right || y < box.top || y >= box.bottom ? outside : (bytes[(y - box.top) * (box.right - box.left) + x - box.left] ?? 0);

// ISO 32000-1:2008, 11.3.7.2 and 11.6.4: an elementary object's shape multiplied by the soft mask's value, rounded half up to a byte, so that a mask value of 255 leaves the coverage as it is.
const maskCoverage = (coverage: number, mask: number): number => Math.floor((coverage * mask + 127) / BYTE);

// ISO 32000-1:2008, 11.3.6, Normal source-over of a byte-valued colour whose alpha is `source` out of 65,025 into the pixel from byte `at` on, rounded half up as compositeRun rounds.
const sourceOver = (rgba: Uint8ClampedArray, at: number, source: number, red: number, green: number, blue: number): void => {
  const sourceWeight = source * BYTE;
  const backdropWeight = (rgba[at + 3] ?? 0) * (ALPHA_SCALE - source);
  const weight = sourceWeight + backdropWeight;
  const resultAlpha = roundByte(weight / ALPHA_SCALE);
  rgba[at] = resultAlpha === 0 ? 0 : roundByte((red * sourceWeight + (rgba[at] ?? 0) * backdropWeight) / weight);
  rgba[at + 1] = resultAlpha === 0 ? 0 : roundByte((green * sourceWeight + (rgba[at + 1] ?? 0) * backdropWeight) / weight);
  rgba[at + 2] = resultAlpha === 0 ? 0 : roundByte((blue * sourceWeight + (rgba[at + 2] ?? 0) * backdropWeight) / weight);
  rgba[at + 3] = resultAlpha;
};

/**
 * The pixels a paint over `band` can change in a buffer over `box`: the band cut to the box, and also to the mask's box when the mask's outside value is 0.
 * When nothing is left the bounds are empty, still ordered, with `right` at `left` or `bottom` at `top`.
 */
export const compositeArea = (box: Bounds, band: Bounds, mask: CoverageMask | undefined): Bounds => {
  const area = intersectBounds(box, band);
  return mask === undefined || mask.outside !== 0 ? area : intersectBounds(area, mask.box);
};

/**
 * Composites a solid byte-valued sRGB colour through `coverage`, one byte per pixel of `band`, rows top to bottom, into `target` as compositeBand composites it, over the part of the band compositeArea gives and nowhere else.
 * With a mask, each coverage byte c is first multiplied by the mask's value m at its pixel, ⌊(c × m + 127) / 255⌋, the outside value beyond the mask's box; a mask value of 255 composites as no mask does.
 * Throws RangeError for a band or box that is not ordered integer bounds, a buffer, coverage or mask whose length does not match its bounds, or a mask outside value that is not a byte.
 */
export const compositeBandIn = (target: Raster, band: Bounds, coverage: Uint8Array, colour: Srgb, mask: CoverageMask | undefined): void => {
  checkRaster(target);
  checkCoverage(band, coverage);
  checkMask(mask);
  const [red, green, blue, alpha] = colour;
  const { rgba, box } = target;
  const area = compositeArea(box, band, mask);
  const stride = band.right - band.left;
  const boxWidth = box.right - box.left;
  for (let y = area.top; y < area.bottom; y++) {
    let at = ((y - box.top) * boxWidth + area.left - box.left) * 4;
    let index = (y - band.top) * stride + area.left - band.left;
    for (let x = area.left; x < area.right; x++) {
      const shape = coverage[index] ?? 0;
      const source = alpha * (mask === undefined ? shape : maskCoverage(shape, maskAt(mask, x, y)));
      if (source !== 0) {
        sourceOver(rgba, at, source, red, green, blue);
      }
      at += 4;
      index++;
    }
  }
};

/**
 * Composites per-pixel colours through `coverage` into `target` as compositeColours composites them, over the part of the band compositeArea gives and nowhere else, with each coverage byte multiplied by the mask as compositeBandIn multiplies it: `colours` holds four bytes for each pixel of the band, and `alpha`, from 0 to 255, is the paint's.
 * Throws RangeError as compositeBandIn does, and for colours whose length is not four bytes for each pixel of the band.
 */
export const compositeColoursIn = (
  target: Raster,
  band: Bounds,
  coverage: Uint8Array,
  colours: Uint8Array,
  alpha: number,
  mask: CoverageMask | undefined,
): void => {
  checkRaster(target);
  checkCoverage(band, coverage);
  checkMask(mask);
  if (colours.length !== coverage.length * 4) {
    throw new RangeError('The colours do not match their band.');
  }
  const { rgba, box } = target;
  const area = compositeArea(box, band, mask);
  const stride = band.right - band.left;
  const boxWidth = box.right - box.left;
  for (let y = area.top; y < area.bottom; y++) {
    let at = ((y - box.top) * boxWidth + area.left - box.left) * 4;
    let index = (y - band.top) * stride + area.left - band.left;
    for (let x = area.left; x < area.right; x++) {
      const shape = coverage[index] ?? 0;
      const source = (alpha * (mask === undefined ? shape : maskCoverage(shape, maskAt(mask, x, y))) * (colours[index * 4 + 3] ?? 0)) / BYTE;
      if (source !== 0) {
        sourceOver(rgba, at, source, colours[index * 4] ?? 0, colours[index * 4 + 1] ?? 0, colours[index * 4 + 2] ?? 0);
      }
      at += 4;
      index++;
    }
  }
};

/**
 * Composites the pixels of `source` inside `area` onto `target`, Normal source-over (ISO 32000-1:2008, 11.3.6), as compositeColoursIn composites per-pixel colours, the source pixels being the colours and the coverage 255 everywhere: a pixel whose own alpha is a composites at a source alpha of `alpha` × m × a / 255, m the mask's value at the pixel and 255 with no mask, and `alpha` from 0 to 255.
 * Throws RangeError for an area that is not ordered integer bounds inside both boxes, a buffer or mask whose length does not match its box, or a mask outside value that is not a byte.
 */
export const compositeLayer = (target: Raster, source: Raster, area: Bounds, alpha: number, mask: CoverageMask | undefined): void => {
  checkRaster(target);
  checkRaster(source);
  checkMask(mask);
  bandPixels(area);
  for (const box of [target.box, source.box]) {
    if (
      area.right > area.left &&
      area.bottom > area.top &&
      (area.left < box.left || area.top < box.top || area.right > box.right || area.bottom > box.bottom)
    ) {
      throw new RangeError('The layer area exceeds a buffer.');
    }
  }
  const targetWidth = target.box.right - target.box.left;
  const sourceWidth = source.box.right - source.box.left;
  for (let y = area.top; y < area.bottom; y++) {
    let at = ((y - target.box.top) * targetWidth + area.left - target.box.left) * 4;
    let from = ((y - source.box.top) * sourceWidth + area.left - source.box.left) * 4;
    for (let x = area.left; x < area.right; x++) {
      const weight = (alpha * (mask === undefined ? BYTE : maskAt(mask, x, y)) * (source.rgba[from + 3] ?? 0)) / BYTE;
      if (weight !== 0) {
        sourceOver(target.rgba, at, weight, source.rgba[from] ?? 0, source.rgba[from + 1] ?? 0, source.rgba[from + 2] ?? 0);
      }
      at += 4;
      from += 4;
    }
  }
};

/**
 * Composites a fill and a stroke of one painting operator as one object, as compositeKnockout composites them, into `target` over the union of the two bands cut as compositeArea cuts a band, and through a soft mask as one object (ISO 32000-1:2008, 11.4.6, 11.6.4 and 11.7.4.4).
 * The object has alpha αO = (1 − fs) αF + fs αS and premultiplied colour (1 − fs) αF F + fs αS S, fs being the stroke coverage, and under a mask value μ = m / 255 the result is μ O + (1 − μ αO) B over the backdrop B, never the two parts' coverages each multiplied by the mask, rounded once, half up.
 * At m = 255 every weight is 255 times compositeKnockout's, so the bytes are compositeKnockout's; a pixel whose mask value is 0 is left as it is.
 * Throws RangeError as compositeBandIn does, for either part.
 */
export const compositeKnockoutIn = (target: Raster, fill: KnockoutPart, stroke: KnockoutPart, mask: CoverageMask | undefined): void => {
  checkRaster(target);
  checkCoverage(fill.band, fill.coverage);
  checkCoverage(stroke.band, stroke.coverage);
  checkMask(mask);
  const { rgba, box } = target;
  const band = {
    left: Math.min(fill.band.left, stroke.band.left),
    top: Math.min(fill.band.top, stroke.band.top),
    right: Math.max(fill.band.right, stroke.band.right),
    bottom: Math.max(fill.band.bottom, stroke.band.bottom),
  };
  const area = compositeArea(box, band, mask);
  const boxWidth = box.right - box.left;
  const [fillRed, fillGreen, fillBlue, fillAlpha] = fill.colour;
  const [strokeRed, strokeGreen, strokeBlue, strokeAlpha] = stroke.colour;
  // The weights are out of 255² × 65,025, the scale at which a mask value of 255 leaves the object's alpha whole.
  const scale = BYTE * BYTE * ALPHA_SCALE;
  for (let y = area.top; y < area.bottom; y++) {
    let at = ((y - box.top) * boxWidth + area.left - box.left) * 4;
    for (let x = area.left; x < area.right; x++, at += 4) {
      const masked = mask === undefined ? BYTE : maskAt(mask, x, y);
      const fillSource = fillAlpha * coverageAt(fill, x, y);
      const strokeShape = coverageAt(stroke, x, y);
      if (masked === 0 || (fillSource === 0 && strokeAlpha * strokeShape === 0)) {
        continue;
      }
      // The fill's and the stroke's shares of the object's alpha, out of 255 × 65,025.
      const fillPart = (BYTE - strokeShape) * fillSource;
      const strokePart = strokeShape * strokeAlpha * BYTE;
      const fillWeight = BYTE * masked * fillPart;
      const strokeWeight = BYTE * masked * strokePart;
      const backdropWeight = (rgba[at + 3] ?? 0) * (scale - masked * (fillPart + strokePart));
      const weight = fillWeight + strokeWeight + backdropWeight;
      const resultAlpha = roundByte(weight / scale);
      const red = rgba[at] ?? 0;
      const green = rgba[at + 1] ?? 0;
      const blue = rgba[at + 2] ?? 0;
      rgba[at] = resultAlpha === 0 ? 0 : roundByte((fillRed * fillWeight + strokeRed * strokeWeight + red * backdropWeight) / weight);
      rgba[at + 1] = resultAlpha === 0 ? 0 : roundByte((fillGreen * fillWeight + strokeGreen * strokeWeight + green * backdropWeight) / weight);
      rgba[at + 2] = resultAlpha === 0 ? 0 : roundByte((fillBlue * fillWeight + strokeBlue * strokeWeight + blue * backdropWeight) / weight);
      rgba[at + 3] = resultAlpha;
    }
  }
};

/** The luminosity of a byte-valued RGB colour as a byte, 0.30 R + 0.59 G + 0.11 B rounded half up (ISO 32000-1:2008, 11.5.3, NOTE 3). */
export const luminosityByte = (red: number, green: number, blue: number): number => Math.floor((30 * red + 59 * green + 11 * blue + 50) / 100);

/**
 * How a paint is composited when it is not plain Normal source-over: its blend mode, and the group alpha αg of the buffer it is composited into, one number from 0 to 1 for each pixel of the buffer's box, rows top to bottom, for the buffer of a non-isolated group that holds the group's backdrop (ISO 32000-1:2008, 11.4.8), or undefined for a buffer whose own alpha is its group alpha.
 */
export interface Blending {
  readonly mode: BlendMode;
  readonly groupAlpha: Float32Array | undefined;
}

const BLENDED = new Float64Array(3);

// ISO 32000-1:2008, 11.3.6: Cr = (1 − αs/αr) Cb + (αs/αr) [(1 − αb) Cs + αb B(Cb, Cs)], the source alpha `source` out of 65,025, composited with sourceOver's weights and rounding, which it gives byte for byte under Normal, where (1 − αb) Cs + αb B(Cb, Cs) is Cs; the buffer's group alpha at `pixel`, where it keeps one, is united with the source alpha (11.3.7.3, 11.4.8).
const blendOver = (rgba: Uint8ClampedArray, at: number, source: number, red: number, green: number, blue: number, blending: Blending, pixel: number): void => {
  const backdropAlpha = rgba[at + 3] ?? 0;
  let mixedRed = red;
  let mixedGreen = green;
  let mixedBlue = blue;
  if (blending.mode !== 'Normal' && backdropAlpha !== 0) {
    blendColour(blending.mode, (rgba[at] ?? 0) / BYTE, (rgba[at + 1] ?? 0) / BYTE, (rgba[at + 2] ?? 0) / BYTE, red / BYTE, green / BYTE, blue / BYTE, BLENDED);
    const keep = BYTE - backdropAlpha;
    mixedRed = (keep * red + backdropAlpha * BYTE * (BLENDED[0] ?? 0)) / BYTE;
    mixedGreen = (keep * green + backdropAlpha * BYTE * (BLENDED[1] ?? 0)) / BYTE;
    mixedBlue = (keep * blue + backdropAlpha * BYTE * (BLENDED[2] ?? 0)) / BYTE;
  }
  sourceOver(rgba, at, source, mixedRed, mixedGreen, mixedBlue);
  const { groupAlpha } = blending;
  if (groupAlpha !== undefined) {
    const before = groupAlpha[pixel] ?? 0;
    const added = source / ALPHA_SCALE;
    groupAlpha[pixel] = before + added - before * added;
  }
};

const checkGroupAlpha = (target: Raster, { groupAlpha }: Blending): void => {
  if (groupAlpha !== undefined && groupAlpha.length !== bandPixels(target.box)) {
    throw new RangeError('The group alpha does not match its box.');
  }
};

/**
 * Composites a solid byte-valued sRGB colour through `coverage` into `target` as compositeBandIn composites it, through the same mask and over the same pixels, blended with the backdrop under `blending`'s mode (ISO 32000-1:2008, 11.3.5, 11.3.6) and united into the target's group alpha where it keeps one; under Normal into a buffer with no group alpha the bytes are compositeBandIn's.
 * Throws RangeError as compositeBandIn does, and for a group alpha that is not one number for each pixel of the target's box.
 */
export const blendBandIn = (target: Raster, band: Bounds, coverage: Uint8Array, colour: Srgb, mask: CoverageMask | undefined, blending: Blending): void => {
  checkRaster(target);
  checkCoverage(band, coverage);
  checkMask(mask);
  checkGroupAlpha(target, blending);
  const [red, green, blue, alpha] = colour;
  const { rgba, box } = target;
  const area = compositeArea(box, band, mask);
  const stride = band.right - band.left;
  const boxWidth = box.right - box.left;
  for (let y = area.top; y < area.bottom; y++) {
    let pixel = (y - box.top) * boxWidth + area.left - box.left;
    let index = (y - band.top) * stride + area.left - band.left;
    for (let x = area.left; x < area.right; x++) {
      const shape = coverage[index] ?? 0;
      const source = alpha * (mask === undefined ? shape : maskCoverage(shape, maskAt(mask, x, y)));
      if (source !== 0) {
        blendOver(rgba, pixel * 4, source, red, green, blue, blending, pixel);
      }
      pixel++;
      index++;
    }
  }
};

/**
 * Composites per-pixel colours through `coverage` into `target` as compositeColoursIn composites them, blended under `blending` as blendBandIn blends a colour; under Normal into a buffer with no group alpha the bytes are compositeColoursIn's.
 * Throws RangeError as compositeColoursIn and blendBandIn do.
 */
export const blendColoursIn = (
  target: Raster,
  band: Bounds,
  coverage: Uint8Array,
  colours: Uint8Array,
  alpha: number,
  mask: CoverageMask | undefined,
  blending: Blending,
): void => {
  checkRaster(target);
  checkCoverage(band, coverage);
  checkMask(mask);
  checkGroupAlpha(target, blending);
  if (colours.length !== coverage.length * 4) {
    throw new RangeError('The colours do not match their band.');
  }
  const { rgba, box } = target;
  const area = compositeArea(box, band, mask);
  const stride = band.right - band.left;
  const boxWidth = box.right - box.left;
  for (let y = area.top; y < area.bottom; y++) {
    let pixel = (y - box.top) * boxWidth + area.left - box.left;
    let index = (y - band.top) * stride + area.left - band.left;
    for (let x = area.left; x < area.right; x++) {
      const shape = coverage[index] ?? 0;
      const source = (alpha * (mask === undefined ? shape : maskCoverage(shape, maskAt(mask, x, y))) * (colours[index * 4 + 3] ?? 0)) / BYTE;
      if (source !== 0) {
        blendOver(rgba, pixel * 4, source, colours[index * 4] ?? 0, colours[index * 4 + 1] ?? 0, colours[index * 4 + 2] ?? 0, blending, pixel);
      }
      pixel++;
      index++;
    }
  }
};

// The colour (1 − αb) Cs + αb B(Cb, Cs) that ISO 32000-1:2008, 11.3.6 composites in place of a source colour under a blend mode, written into `out` from byte `at` on, for a backdrop pixel of alpha `backdropAlpha` from byte `pixel` on.
const mixInto = (out: Float64Array, at: number, rgba: Uint8ClampedArray, pixel: number, mode: BlendMode, red: number, green: number, blue: number): void => {
  const backdropAlpha = rgba[pixel + 3] ?? 0;
  if (mode === 'Normal' || backdropAlpha === 0) {
    out[at] = red;
    out[at + 1] = green;
    out[at + 2] = blue;
    return;
  }
  blendColour(mode, (rgba[pixel] ?? 0) / BYTE, (rgba[pixel + 1] ?? 0) / BYTE, (rgba[pixel + 2] ?? 0) / BYTE, red / BYTE, green / BYTE, blue / BYTE, BLENDED);
  const keep = BYTE - backdropAlpha;
  out[at] = (keep * red + backdropAlpha * BYTE * (BLENDED[0] ?? 0)) / BYTE;
  out[at + 1] = (keep * green + backdropAlpha * BYTE * (BLENDED[1] ?? 0)) / BYTE;
  out[at + 2] = (keep * blue + backdropAlpha * BYTE * (BLENDED[2] ?? 0)) / BYTE;
};

const PARTS = new Float64Array(6);

/**
 * Composites a fill and a stroke of one painting operator as one object into `target`, as compositeKnockoutIn composites them, each part blended with the backdrop under `blending`'s mode (ISO 32000-1:2008, 11.3.5, 11.7.4.4): the two parts are the elements of a knockout group, each composited against the backdrop under the blend mode, so each part's colour is replaced by its blend with the backdrop, (1 − αb) C + αb B(Cb, C), in compositeKnockoutIn's weights, which are linear in the part colours. The object's alpha is united into the target's group alpha where it keeps one.
 * Under Normal into a buffer with no group alpha the bytes are compositeKnockoutIn's.
 * Throws RangeError as compositeKnockoutIn and blendBandIn do.
 */
export const blendKnockoutIn = (target: Raster, fill: KnockoutPart, stroke: KnockoutPart, mask: CoverageMask | undefined, blending: Blending): void => {
  checkRaster(target);
  checkCoverage(fill.band, fill.coverage);
  checkCoverage(stroke.band, stroke.coverage);
  checkMask(mask);
  checkGroupAlpha(target, blending);
  const { rgba, box } = target;
  const band = {
    left: Math.min(fill.band.left, stroke.band.left),
    top: Math.min(fill.band.top, stroke.band.top),
    right: Math.max(fill.band.right, stroke.band.right),
    bottom: Math.max(fill.band.bottom, stroke.band.bottom),
  };
  const area = compositeArea(box, band, mask);
  const boxWidth = box.right - box.left;
  const [fillRed, fillGreen, fillBlue, fillAlpha] = fill.colour;
  const [strokeRed, strokeGreen, strokeBlue, strokeAlpha] = stroke.colour;
  const { mode, groupAlpha } = blending;
  // The weights are out of 255² × 65,025, as compositeKnockoutIn takes them.
  const scale = BYTE * BYTE * ALPHA_SCALE;
  for (let y = area.top; y < area.bottom; y++) {
    let pixel = (y - box.top) * boxWidth + area.left - box.left;
    for (let x = area.left; x < area.right; x++, pixel++) {
      const masked = mask === undefined ? BYTE : maskAt(mask, x, y);
      const fillSource = fillAlpha * coverageAt(fill, x, y);
      const strokeShape = coverageAt(stroke, x, y);
      if (masked === 0 || (fillSource === 0 && strokeAlpha * strokeShape === 0)) {
        continue;
      }
      const at = pixel * 4;
      mixInto(PARTS, 0, rgba, at, mode, fillRed, fillGreen, fillBlue);
      mixInto(PARTS, 3, rgba, at, mode, strokeRed, strokeGreen, strokeBlue);
      const fillPart = (BYTE - strokeShape) * fillSource;
      const strokePart = strokeShape * strokeAlpha * BYTE;
      const fillWeight = BYTE * masked * fillPart;
      const strokeWeight = BYTE * masked * strokePart;
      const backdropWeight = (rgba[at + 3] ?? 0) * (scale - masked * (fillPart + strokePart));
      const weight = fillWeight + strokeWeight + backdropWeight;
      const resultAlpha = roundByte(weight / scale);
      for (let channel = 0; channel < 3; channel++) {
        rgba[at + channel] =
          resultAlpha === 0
            ? 0
            : roundByte(((PARTS[channel] ?? 0) * fillWeight + (PARTS[channel + 3] ?? 0) * strokeWeight + (rgba[at + channel] ?? 0) * backdropWeight) / weight);
      }
      rgba[at + 3] = resultAlpha;
      if (groupAlpha !== undefined) {
        const before = groupAlpha[pixel] ?? 0;
        const added = (masked * (fillPart + strokePart)) / scale;
        groupAlpha[pixel] = before + added - before * added;
      }
    }
  }
};

const checkLayerArea = (area: Bounds, boxes: ReadonlyArray<Bounds>): void => {
  bandPixels(area);
  for (const box of boxes) {
    if (
      area.right > area.left &&
      area.bottom > area.top &&
      (area.left < box.left || area.top < box.top || area.right > box.right || area.bottom > box.bottom)
    ) {
      throw new RangeError('The layer area exceeds a buffer.');
    }
  }
};

/**
 * Composites the pixels of `source` inside `area` onto `target` as compositeLayer composites them, at `alpha` from 0 to 255 through the mask, blended with the backdrop under `blending` as blendBandIn blends a colour; under Normal onto a buffer with no group alpha the bytes are compositeLayer's.
 * Throws RangeError as compositeLayer and blendBandIn do.
 */
export const blendLayer = (target: Raster, source: Raster, area: Bounds, alpha: number, mask: CoverageMask | undefined, blending: Blending): void => {
  checkRaster(target);
  checkRaster(source);
  checkMask(mask);
  checkGroupAlpha(target, blending);
  checkLayerArea(area, [target.box, source.box]);
  const targetWidth = target.box.right - target.box.left;
  const sourceWidth = source.box.right - source.box.left;
  for (let y = area.top; y < area.bottom; y++) {
    let pixel = (y - target.box.top) * targetWidth + area.left - target.box.left;
    let from = ((y - source.box.top) * sourceWidth + area.left - source.box.left) * 4;
    for (let x = area.left; x < area.right; x++) {
      const weight = (alpha * (mask === undefined ? BYTE : maskAt(mask, x, y)) * (source.rgba[from + 3] ?? 0)) / BYTE;
      if (weight !== 0) {
        blendOver(target.rgba, pixel * 4, weight, source.rgba[from] ?? 0, source.rgba[from + 1] ?? 0, source.rgba[from + 2] ?? 0, blending, pixel);
      }
      pixel++;
      from += 4;
    }
  }
};

/**
 * Makes the buffer of a non-isolated group hold its backdrop (ISO 32000-1:2008, 11.4.8), for a group whose paints so far were composited into a buffer that started transparent: each pixel of `group` becomes itself composited Normal source-over onto the pixel of `backdrop` below it, as compositeLayer composites a layer at alpha 255, and its group alpha αg, written into `groupAlpha`, one number a pixel of the group's box, becomes its alpha before, from 0 to 1.
 * Normal source-over being associative, the buffer then holds what drawing the group's paints so far onto its backdrop would hold.
 * Throws RangeError for a buffer that does not match its box, a group box that does not lie inside the backdrop's, or a group alpha that does not match the group's box.
 */
export const underlayBackdrop = (group: Raster, backdrop: Raster, groupAlpha: Float32Array): void => {
  checkRaster(group);
  checkRaster(backdrop);
  checkGroupAlpha(group, { mode: 'Normal', groupAlpha });
  checkLayerArea(group.box, [backdrop.box]);
  const { box } = group;
  const backdropWidth = backdrop.box.right - backdrop.box.left;
  const pixel = new Uint8ClampedArray(4);
  let at = 0;
  for (let y = box.top; y < box.bottom; y++) {
    let from = ((y - backdrop.box.top) * backdropWidth + box.left - backdrop.box.left) * 4;
    for (let x = box.left; x < box.right; x++) {
      const alpha = group.rgba[at + 3] ?? 0;
      groupAlpha[at / 4] = alpha / BYTE;
      if (alpha !== BYTE) {
        pixel.set(backdrop.rgba.subarray(from, from + 4));
        if (alpha !== 0) {
          sourceOver(pixel, 0, alpha * BYTE, group.rgba[at] ?? 0, group.rgba[at + 1] ?? 0, group.rgba[at + 2] ?? 0);
        }
        group.rgba.set(pixel, at);
      }
      at += 4;
      from += 4;
    }
  }
};

/**
 * Composites the buffer of a non-isolated, non-knockout group that holds its backdrop (underlayBackdrop) back onto that backdrop, `target`, over `area`, at `alpha` from 0 to 255 through the mask, under `blending`'s mode, with the group alpha `groupAlpha` the group's buffer keeps, one number a pixel of its box (ISO 32000-1:2008, 11.4.8): with q the alpha times the mask's value, both from 0 to 1, α0 and C0 the backdrop's alpha and colour, and αn and Cn the group buffer's,
 * - under Normal the result is q × (αn, αn Cn) + (1 − q) × (α0, α0 C0) on premultiplied colour, the group's result composited at q onto its backdrop, which needs no division by the group alpha αgn;
 * - under any other mode the group's colour with its backdrop removed, C = Cn + (Cn − C0)(α0 / αgn − α0), clamped to 0 to 255, is blended onto the backdrop at a source alpha of q × αgn as blendBandIn blends a colour.
 * A pixel whose group alpha or q is 0 is left as it is, and the target's group alpha, where it keeps one, is united with q × αgn.
 * Throws RangeError as compositeLayer and blendBandIn do, and for a group alpha that is not one number for each pixel of the group's box.
 */
export const compositeNonIsolated = (
  target: Raster,
  group: Raster,
  groupAlpha: Float32Array,
  area: Bounds,
  alpha: number,
  mask: CoverageMask | undefined,
  blending: Blending,
): void => {
  checkRaster(target);
  checkRaster(group);
  checkMask(mask);
  checkGroupAlpha(target, blending);
  checkGroupAlpha(group, { mode: 'Normal', groupAlpha });
  checkLayerArea(area, [target.box, group.box]);
  const targetWidth = target.box.right - target.box.left;
  const groupWidth = group.box.right - group.box.left;
  const { rgba } = target;
  for (let y = area.top; y < area.bottom; y++) {
    let pixel = (y - target.box.top) * targetWidth + area.left - target.box.left;
    let own = (y - group.box.top) * groupWidth + area.left - group.box.left;
    for (let x = area.left; x < area.right; x++, pixel++, own++) {
      const opacity = (alpha * (mask === undefined ? BYTE : maskAt(mask, x, y))) / ALPHA_SCALE;
      const groupShare = groupAlpha[own] ?? 0;
      if (opacity === 0 || groupShare === 0) {
        continue;
      }
      const at = pixel * 4;
      const from = own * 4;
      const backdropAlpha = (rgba[at + 3] ?? 0) / BYTE;
      if (blending.mode === 'Normal') {
        const keep = (1 - opacity) * backdropAlpha;
        const add = (opacity * (group.rgba[from + 3] ?? 0)) / BYTE;
        const resultAlpha = keep + add;
        for (let channel = 0; channel < 3; channel++) {
          rgba[at + channel] = resultAlpha === 0 ? 0 : roundByte((keep * (rgba[at + channel] ?? 0) + add * (group.rgba[from + channel] ?? 0)) / resultAlpha);
        }
        rgba[at + 3] = roundByte(resultAlpha * BYTE);
        const { groupAlpha: targetAlpha } = blending;
        if (targetAlpha !== undefined) {
          const before = targetAlpha[pixel] ?? 0;
          const added = opacity * groupShare;
          targetAlpha[pixel] = before + added - before * added;
        }
        continue;
      }
      const removed = backdropAlpha / groupShare - backdropAlpha;
      const colour = (channel: number): number => {
        const value = group.rgba[from + channel] ?? 0;
        return Math.min(BYTE, Math.max(0, value + (value - (rgba[at + channel] ?? 0)) * removed));
      };
      blendOver(rgba, at, opacity * groupShare * ALPHA_SCALE, colour(0), colour(1), colour(2), blending, pixel);
    }
  }
};

/** Composites a straight-alpha RGBA8 buffer, the page group's, Normal source-over onto opaque white paper in place (ISO 32000-1:2008, 11.3.6, 11.4.7): a pixel of colour C and alpha a becomes (C × a + 255 × (255 − a)) / 255, rounded half up, at alpha 255, as compositeSpan composites it onto white at full coverage. */
export const compositeOntoPaper = (rgba: Uint8ClampedArray): void => {
  for (let at = 0; at < rgba.length; at += 4) {
    const alpha = rgba[at + 3] ?? 0;
    if (alpha === BYTE) {
      continue;
    }
    const paper = BYTE * (BYTE - alpha);
    rgba[at] = roundByte(((rgba[at] ?? 0) * alpha + paper) / BYTE);
    rgba[at + 1] = roundByte(((rgba[at + 1] ?? 0) * alpha + paper) / BYTE);
    rgba[at + 2] = roundByte(((rgba[at + 2] ?? 0) * alpha + paper) / BYTE);
    rgba[at + 3] = BYTE;
  }
};
