import type { BlendMode } from './blend.ts';
import type { Bounds } from './path.ts';

import { blendColour } from './blend.ts';
import { bandPixels, intersectBounds } from './path.ts';

type Srgb = readonly [red: number, green: number, blue: number, alpha: number];

const BYTE = 255;
const ALPHA_SCALE = BYTE * BYTE;
const roundByte = (value: number): number => Math.floor(value + 0.5);

// ISO 32000-1:2008, 11.3.6, Normal source-over of a byte-valued colour whose alpha is `source` out of 65,025 into the pixel from byte `at` on, rounded half up to straight RGBA bytes.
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

// Composites the coverage bytes from `from` to `to` into the RGBA pixels from byte `offset` on, one pixel per byte.
const compositeRun = (rgba: Uint8ClampedArray, offset: number, coverage: Uint8Array, from: number, to: number, [red, green, blue, alpha]: Srgb): void => {
  let at = offset;
  for (let index = from; index < to; index++) {
    const source = alpha * (coverage[index] ?? 0);
    if (source !== 0) {
      sourceOver(rgba, at, source, red, green, blue);
    }
    at += 4;
  }
};

// Composites the per-pixel colours from pixel `from` to `to` of a band, each through its coverage byte and its own alpha, into the RGBA pixels from byte `offset` on.
const compositeColourRun = (
  rgba: Uint8ClampedArray,
  offset: number,
  coverage: Uint8Array,
  colours: Uint8Array,
  from: number,
  to: number,
  alpha: number,
): void => {
  let at = offset;
  for (let index = from; index < to; index++) {
    const source = (alpha * (coverage[index] ?? 0) * (colours[index * 4 + 3] ?? 0)) / BYTE;
    if (source !== 0) {
      sourceOver(rgba, at, source, colours[index * 4] ?? 0, colours[index * 4 + 1] ?? 0, colours[index * 4 + 2] ?? 0);
    }
    at += 4;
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

/**
 * How a paint is composited when it is not plain Normal source-over: its blend mode, and the group alpha αg of the buffer it is composited into, one number from 0 to 1 for each pixel of the buffer's box, rows top to bottom, for the buffer of a non-isolated group that holds the group's backdrop (ISO 32000-1:2008, 11.4.8), or undefined for a buffer whose own alpha is its group alpha.
 */
export interface Blending {
  readonly mode: BlendMode;
  readonly groupAlpha: Float32Array | undefined;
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

const checkGroupAlpha = (target: Raster, groupAlpha: Float32Array | undefined): void => {
  if (groupAlpha !== undefined && groupAlpha.length !== bandPixels(target.box)) {
    throw new RangeError('The group alpha does not match its box.');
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

const maskAt = ({ bytes, box, outside }: CoverageMask, x: number, y: number): number =>
  x < box.left || x >= box.right || y < box.top || y >= box.bottom ? outside : (bytes[(y - box.top) * (box.right - box.left) + x - box.left] ?? 0);

// ISO 32000-1:2008, 11.3.7.2 and 11.6.4: an elementary object's shape multiplied by the soft mask's value, rounded half up to a byte, so that a mask value of 255 leaves the coverage as it is.
const maskCoverage = (coverage: number, mask: number): number => Math.floor((coverage * mask + 127) / BYTE);

/**
 * The pixels a paint over `band` can change in a buffer over `box`: the band cut to the box, and also to the mask's box when the mask's outside value is 0.
 * When nothing is left the bounds are empty, still ordered, with `right` at `left` or `bottom` at `top`.
 */
export const compositeArea = (box: Bounds, band: Bounds, mask: CoverageMask | undefined): Bounds => {
  const area = intersectBounds(box, band);
  return mask === undefined || mask.outside !== 0 ? area : intersectBounds(area, mask.box);
};

const BLENDED = new Float64Array(3);

// ISO 32000-1:2008, 11.3.6: the channel (1 − αb) Cs + αb B(Cb, Cs) composited in place of a source channel under a blend mode, `blended` being B(Cb, Cs) from 0 to 1 and `backdropAlpha` αb as a byte.
const mixed = (channel: number, blended: number, backdropAlpha: number): number => ((BYTE - backdropAlpha) * channel + backdropAlpha * BYTE * blended) / BYTE;

// ISO 32000-1:2008, 11.3.7.3 and 11.4.8: unites an alpha from 0 to 1 into the group alpha at `pixel`, where the buffer keeps one.
const uniteGroupAlpha = (groupAlpha: Float32Array | undefined, pixel: number, added: number): void => {
  if (groupAlpha !== undefined) {
    const before = groupAlpha[pixel] ?? 0;
    groupAlpha[pixel] = before + added - before * added;
  }
};

// ISO 32000-1:2008, 11.3.6: Cr = (1 − αs/αr) Cb + (αs/αr) [(1 − αb) Cs + αb B(Cb, Cs)], the source alpha `source` out of 65,025, composited with sourceOver's weights and rounding, which it gives byte for byte under Normal, where (1 − αb) Cs + αb B(Cb, Cs) is Cs, as it is over a transparent backdrop; the source alpha is united into the buffer's group alpha at `pixel`.
const blendOver = (rgba: Uint8ClampedArray, pixel: number, source: number, red: number, green: number, blue: number, { mode, groupAlpha }: Blending): void => {
  const at = pixel * 4;
  const backdropAlpha = rgba[at + 3] ?? 0;
  if (mode === 'Normal' || backdropAlpha === 0) {
    sourceOver(rgba, at, source, red, green, blue);
  } else {
    blendColour(mode, (rgba[at] ?? 0) / BYTE, (rgba[at + 1] ?? 0) / BYTE, (rgba[at + 2] ?? 0) / BYTE, red / BYTE, green / BYTE, blue / BYTE, BLENDED);
    sourceOver(
      rgba,
      at,
      source,
      mixed(red, BLENDED[0] ?? 0, backdropAlpha),
      mixed(green, BLENDED[1] ?? 0, backdropAlpha),
      mixed(blue, BLENDED[2] ?? 0, backdropAlpha),
    );
  }
  uniteGroupAlpha(groupAlpha, pixel, source / ALPHA_SCALE);
};

/**
 * Composites a solid byte-valued sRGB colour through `coverage`, one byte per pixel of `band`, rows top to bottom, into `target`, Normal source-over (ISO 32000-1:2008, 11.3.6) with round-half-up quantization, over the part of the band compositeArea gives and nowhere else, with no view or scratch buffer made per row.
 * With a mask, each coverage byte c is first multiplied by the mask's value m at its pixel, ⌊(c × m + 127) / 255⌋, the outside value beyond the mask's box; a mask value of 255 composites as no mask does.
 * With `blending`, the colour is blended with the backdrop under its mode (11.3.5, 11.3.6) and the source alpha united into the target's group alpha where it keeps one; under Normal into a buffer with no group alpha the bytes are those without it.
 * Throws RangeError for a band or box that is not ordered integer bounds, a buffer, coverage, mask or group alpha whose length does not match its bounds, or a mask outside value that is not a byte.
 */
export const compositeBand = (target: Raster, band: Bounds, coverage: Uint8Array, colour: Srgb, mask?: CoverageMask, blending?: Blending): void => {
  checkRaster(target);
  checkCoverage(band, coverage);
  checkMask(mask);
  checkGroupAlpha(target, blending?.groupAlpha);
  const [red, green, blue, alpha] = colour;
  const { rgba, box } = target;
  const area = compositeArea(box, band, mask);
  const stride = band.right - band.left;
  const boxWidth = box.right - box.left;
  const plain = mask === undefined && blending === undefined;
  for (let y = area.top; y < area.bottom; y++) {
    let pixel = (y - box.top) * boxWidth + area.left - box.left;
    let index = (y - band.top) * stride + area.left - band.left;
    if (plain) {
      compositeRun(rgba, pixel * 4, coverage, index, index + area.right - area.left, colour);
      continue;
    }
    for (let x = area.left; x < area.right; x++) {
      const shape = coverage[index] ?? 0;
      const source = alpha * (mask === undefined ? shape : maskCoverage(shape, maskAt(mask, x, y)));
      if (source !== 0) {
        if (blending === undefined) {
          sourceOver(rgba, pixel * 4, source, red, green, blue);
        } else {
          blendOver(rgba, pixel, source, red, green, blue, blending);
        }
      }
      pixel++;
      index++;
    }
  }
};

/**
 * Composites per-pixel colours through `coverage` into `target` as compositeBand composites one colour, over the same pixels, through the same mask and under the same blending: `colours` holds four bytes for each pixel of the band, its sRGB red, green and blue and its own alpha, and `alpha`, from 0 to 255, is the paint's.
 * A pixel's source alpha is alpha × coverage × its own alpha / 255, so that a pixel whose own alpha is 255 composites byte for byte as compositeBand composites its colour at `alpha`.
 * Throws RangeError as compositeBand does, and for colours whose length is not four bytes for each pixel of the band.
 */
export const compositeColours = (
  target: Raster,
  band: Bounds,
  coverage: Uint8Array,
  colours: Uint8Array,
  alpha: number,
  mask?: CoverageMask,
  blending?: Blending,
): void => {
  checkRaster(target);
  checkCoverage(band, coverage);
  checkMask(mask);
  checkGroupAlpha(target, blending?.groupAlpha);
  if (colours.length !== coverage.length * 4) {
    throw new RangeError('The colours do not match their band.');
  }
  const { rgba, box } = target;
  const area = compositeArea(box, band, mask);
  const stride = band.right - band.left;
  const boxWidth = box.right - box.left;
  const plain = mask === undefined && blending === undefined;
  for (let y = area.top; y < area.bottom; y++) {
    let pixel = (y - box.top) * boxWidth + area.left - box.left;
    let index = (y - band.top) * stride + area.left - band.left;
    if (plain) {
      compositeColourRun(rgba, pixel * 4, coverage, colours, index, index + area.right - area.left, alpha);
      continue;
    }
    for (let x = area.left; x < area.right; x++) {
      const shape = coverage[index] ?? 0;
      const source = (alpha * (mask === undefined ? shape : maskCoverage(shape, maskAt(mask, x, y))) * (colours[index * 4 + 3] ?? 0)) / BYTE;
      if (source !== 0) {
        const red = colours[index * 4] ?? 0;
        const green = colours[index * 4 + 1] ?? 0;
        const blue = colours[index * 4 + 2] ?? 0;
        if (blending === undefined) {
          sourceOver(rgba, pixel * 4, source, red, green, blue);
        } else {
          blendOver(rgba, pixel, source, red, green, blue, blending);
        }
      }
      pixel++;
      index++;
    }
  }
};

/**
 * Composites a fill and a stroke of one painting operator as one object, a non-isolated knockout group of the two over the backdrop (ISO 32000-1:2008, 11.7.4.4 and 11.4.6), into `target` over the union of the two bands cut as compositeArea cuts a band, and through a soft mask as one object (11.6.4).
 * At each pixel, with stroke coverage fs, the object has alpha αO = (1 − fs) αF + fs αS and premultiplied colour (1 − fs) αF F + fs αS S, and under a mask value μ = m / 255, 1 with no mask, the result is μ O + (1 − μ αO) B over the backdrop B, never the two parts' coverages each multiplied by the mask, averaged on premultiplied colour and rounded once, half up: where the stroke covers the pixel it replaces the fill, and a partial stroke coverage weights the replacement.
 * Where the stroke coverage is 0 and there is no mask the pixel is the fill composited as compositeBand composites it, and where the fill coverage is 0 the stroke composited as compositeBand composites it, byte for byte, since the weights are the same integers scaled; a pixel whose mask value is 0 is left as it is.
 * With `blending`, each part is blended with the backdrop under its mode (11.3.5): the two parts are the elements of a knockout group, each composited against the backdrop under the blend mode, so each part's colour is replaced by its blend with the backdrop, (1 − αb) C + αb B(Cb, C), in the same weights, which are linear in the part colours, and the object's alpha is united into the target's group alpha where it keeps one.
 * Throws RangeError as compositeBand does, for either part.
 */
export const compositeKnockout = (target: Raster, fill: KnockoutPart, stroke: KnockoutPart, mask?: CoverageMask, blending?: Blending): void => {
  checkRaster(target);
  checkCoverage(fill.band, fill.coverage);
  checkCoverage(stroke.band, stroke.coverage);
  checkMask(mask);
  checkGroupAlpha(target, blending?.groupAlpha);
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
  const mode = blending?.mode ?? 'Normal';
  const groupAlpha = blending?.groupAlpha;
  // The weights are out of 255² × 65,025, the scale at which a mask value of 255 leaves the object's alpha whole.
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
      // The parts' colours at the pixel, their own but where a mode blends them with the backdrop there.
      let fillR: number = fillRed;
      let fillG: number = fillGreen;
      let fillB: number = fillBlue;
      let strokeR: number = strokeRed;
      let strokeG: number = strokeGreen;
      let strokeB: number = strokeBlue;
      const backdropAlpha = rgba[at + 3] ?? 0;
      if (mode !== 'Normal' && backdropAlpha !== 0) {
        const red = (rgba[at] ?? 0) / BYTE;
        const green = (rgba[at + 1] ?? 0) / BYTE;
        const blue = (rgba[at + 2] ?? 0) / BYTE;
        blendColour(mode, red, green, blue, fillRed / BYTE, fillGreen / BYTE, fillBlue / BYTE, BLENDED);
        fillR = mixed(fillRed, BLENDED[0] ?? 0, backdropAlpha);
        fillG = mixed(fillGreen, BLENDED[1] ?? 0, backdropAlpha);
        fillB = mixed(fillBlue, BLENDED[2] ?? 0, backdropAlpha);
        blendColour(mode, red, green, blue, strokeRed / BYTE, strokeGreen / BYTE, strokeBlue / BYTE, BLENDED);
        strokeR = mixed(strokeRed, BLENDED[0] ?? 0, backdropAlpha);
        strokeG = mixed(strokeGreen, BLENDED[1] ?? 0, backdropAlpha);
        strokeB = mixed(strokeBlue, BLENDED[2] ?? 0, backdropAlpha);
      }
      // The fill's and the stroke's shares of the object's alpha, out of 255 × 65,025.
      const fillPart = (BYTE - strokeShape) * fillSource;
      const strokePart = strokeShape * strokeAlpha * BYTE;
      const fillWeight = BYTE * masked * fillPart;
      const strokeWeight = BYTE * masked * strokePart;
      const backdropWeight = backdropAlpha * (scale - masked * (fillPart + strokePart));
      const weight = fillWeight + strokeWeight + backdropWeight;
      const resultAlpha = roundByte(weight / scale);
      const red = rgba[at] ?? 0;
      const green = rgba[at + 1] ?? 0;
      const blue = rgba[at + 2] ?? 0;
      rgba[at] = resultAlpha === 0 ? 0 : roundByte((fillR * fillWeight + strokeR * strokeWeight + red * backdropWeight) / weight);
      rgba[at + 1] = resultAlpha === 0 ? 0 : roundByte((fillG * fillWeight + strokeG * strokeWeight + green * backdropWeight) / weight);
      rgba[at + 2] = resultAlpha === 0 ? 0 : roundByte((fillB * fillWeight + strokeB * strokeWeight + blue * backdropWeight) / weight);
      rgba[at + 3] = resultAlpha;
      if (groupAlpha !== undefined) {
        uniteGroupAlpha(groupAlpha, pixel, (masked * (fillPart + strokePart)) / scale);
      }
    }
  }
};

/** The luminosity of a byte-valued RGB colour as a byte, 0.30 R + 0.59 G + 0.11 B rounded half up (ISO 32000-1:2008, 11.5.3, NOTE 3), in the integer multiply and shift that equals ⌊(30 R + 59 G + 11 B + 50) / 100⌋ for every byte-valued channel. */
export const luminosityByte = (red: number, green: number, blue: number): number => ((30 * red + 59 * green + 11 * blue + 50) * 5243) >> 19;

/**
 * Composites the pixels of `source` inside `area` onto `target` as compositeColours composites per-pixel colours, the source pixels being the colours and the coverage 255 everywhere: a pixel whose own alpha is a composites at a source alpha of `alpha` × m × a / 255, m the mask's value at the pixel and 255 with no mask, and `alpha` from 0 to 255, blended under `blending` as compositeBand blends a colour.
 * Throws RangeError for an area that is not ordered integer bounds inside both boxes, and as compositeBand does.
 */
export const compositeLayer = (target: Raster, source: Raster, area: Bounds, alpha: number, mask?: CoverageMask, blending?: Blending): void => {
  checkRaster(target);
  checkRaster(source);
  checkMask(mask);
  checkGroupAlpha(target, blending?.groupAlpha);
  checkLayerArea(area, [target.box, source.box]);
  const targetWidth = target.box.right - target.box.left;
  const sourceWidth = source.box.right - source.box.left;
  for (let y = area.top; y < area.bottom; y++) {
    let pixel = (y - target.box.top) * targetWidth + area.left - target.box.left;
    let from = ((y - source.box.top) * sourceWidth + area.left - source.box.left) * 4;
    for (let x = area.left; x < area.right; x++) {
      const weight = (alpha * (mask === undefined ? BYTE : maskAt(mask, x, y)) * (source.rgba[from + 3] ?? 0)) / BYTE;
      if (weight !== 0) {
        const red = source.rgba[from] ?? 0;
        const green = source.rgba[from + 1] ?? 0;
        const blue = source.rgba[from + 2] ?? 0;
        if (blending === undefined) {
          sourceOver(target.rgba, pixel * 4, weight, red, green, blue);
        } else {
          blendOver(target.rgba, pixel, weight, red, green, blue, blending);
        }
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
  checkGroupAlpha(group, groupAlpha);
  checkLayerArea(group.box, [backdrop.box]);
  const { box } = group;
  const backdropWidth = backdrop.box.right - backdrop.box.left;
  const { rgba } = group;
  const below = backdrop.rgba;
  let pixel = 0;
  for (let y = box.top; y < box.bottom; y++) {
    let from = ((y - backdrop.box.top) * backdropWidth + box.left - backdrop.box.left) * 4;
    for (let x = box.left; x < box.right; x++) {
      const at = pixel * 4;
      const alpha = rgba[at + 3] ?? 0;
      groupAlpha[pixel] = alpha / BYTE;
      if (alpha !== BYTE) {
        const red = rgba[at] ?? 0;
        const green = rgba[at + 1] ?? 0;
        const blue = rgba[at + 2] ?? 0;
        rgba[at] = below[from] ?? 0;
        rgba[at + 1] = below[from + 1] ?? 0;
        rgba[at + 2] = below[from + 2] ?? 0;
        rgba[at + 3] = below[from + 3] ?? 0;
        if (alpha !== 0) {
          sourceOver(rgba, at, alpha * BYTE, red, green, blue);
        }
      }
      pixel++;
      from += 4;
    }
  }
};

/**
 * Composites the buffer of a non-isolated, non-knockout group that holds its backdrop (underlayBackdrop) back onto that backdrop, `target`, over `area`, at `alpha` from 0 to 255 through the mask, under `blending`'s mode, with the group alpha `groupAlpha` the group's buffer keeps, one number a pixel of its box (ISO 32000-1:2008, 11.4.8): with q the alpha times the mask's value, both from 0 to 1, α0 and C0 the backdrop's alpha and colour, and αn and Cn the group buffer's,
 * - under Normal the result is q × (αn, αn Cn) + (1 − q) × (α0, α0 C0) on premultiplied colour, the group's result composited at q onto its backdrop, which needs no division by the group alpha αgn;
 * - under any other mode the group's colour with its backdrop removed, C = Cn + (Cn − C0)(α0 / αgn − α0), clamped to 0 to 255, is blended onto the backdrop at a source alpha of q × αgn as compositeBand blends a colour.
 * A pixel whose group alpha or q is 0 is left as it is, and the target's group alpha, where it keeps one, is united with q × αgn.
 * Throws RangeError as compositeLayer does, and for a group alpha that is not one number for each pixel of the group's box.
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
  checkGroupAlpha(target, blending.groupAlpha);
  checkGroupAlpha(group, groupAlpha);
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
        uniteGroupAlpha(blending.groupAlpha, pixel, opacity * groupShare);
        continue;
      }
      const removed = backdropAlpha / groupShare - backdropAlpha;
      const colour = (channel: number): number => {
        const value = group.rgba[from + channel] ?? 0;
        return Math.min(BYTE, Math.max(0, value + (value - (rgba[at + channel] ?? 0)) * removed));
      };
      blendOver(rgba, pixel, opacity * groupShare * ALPHA_SCALE, colour(0), colour(1), colour(2), blending);
    }
  }
};

/** Composites a straight-alpha RGBA8 buffer, the page group's, Normal source-over onto opaque white paper in place (ISO 32000-1:2008, 11.3.6, 11.4.7): a pixel of colour C and alpha a becomes (C × a + 255 × (255 − a)) / 255, rounded half up, at alpha 255, as compositeBand composites it onto white at full coverage. */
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
