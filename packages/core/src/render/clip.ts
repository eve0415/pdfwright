import type { Bounds, FlatPath } from './path.ts';
import type { RenderMemory } from './renderMemory.ts';
import type { CoverageMode } from './scan.ts';

import { allocateBytes } from '../error/allocation.ts';

import { bandPixels, intersectBounds, pathBounds, pixelBounds, rectangle } from './path.ts';
import { rectangleCoverage, scanZeroedCoverage } from './scan.ts';

export { rectangle };

/** An 8-bit coverage mask over integer device bounds, one byte per pixel, rows top to bottom. */
export interface Mask {
  readonly bounds: Bounds;
  readonly coverage: Uint8Array;
}

/** A clip as a device rectangle, with fractional sides, and an optional mask inside it. */
export interface Clip {
  readonly rect: Bounds;
  readonly mask?: Mask;
}

export const rectangleClip = (rect: Bounds): Clip => ({ rect });

// Exact integer form of Math.floor((a * b) / 255 + 0.5) for all bytes a, b in [0, 255].
const multiply = (a: number, b: number): number => {
  const product = a * b + 128;
  return (product + (product >> 8)) >> 8;
};

/** Multiplies each byte of the child mask by the parent's byte at the same pixel, the child's bounds lying within the parent's. */
export const intersectMask = (child: Mask, parent: Mask): void => {
  const { left, top, right, bottom } = child.bounds;
  const childCoverage = child.coverage;
  const parentCoverage = parent.coverage;
  const parentStride = parent.bounds.right - parent.bounds.left;
  let index = 0;
  for (let y = top; y < bottom; y++) {
    let source = (y - parent.bounds.top) * parentStride + left - parent.bounds.left;
    for (let x = left; x < right; x++) {
      const m = parentCoverage[source] ?? 0;
      if (m === 0) {
        childCoverage[index] = 0;
      } else if (m !== 255) {
        const c = childCoverage[index] ?? 0;
        if (c !== 0) {
          childCoverage[index] = multiply(c, m);
        }
      }
      index++;
      source++;
    }
  }
};

/**
 * Intersects a clip for the duration of a band operation, per ISO 32000-1:2008, 8.5.4.
 * The coverage mode has the same winding requirements as scanCoverage.
 * Rectangles share the existing mask and intersect as bounds, while arbitrary paths retain one byte per pixel in their clipped band box.
 */
export const withClip = <T>(parent: Clip, path: FlatPath, band: Bounds, memory: RenderMemory, mode: CoverageMode, use: (clip: Clip) => T): T => {
  const rect = rectangle(path);
  if (rect !== undefined) {
    return use({ ...parent, rect: intersectBounds(parent.rect, rect) });
  }
  const flatBounds = pathBounds(path);
  const box = intersectBounds(band, pixelBounds(intersectBounds(parent.rect, flatBounds)));
  const bounds = parent.mask === undefined ? box : intersectBounds(box, parent.mask.bounds);
  const pixels = bandPixels(bounds);
  memory.checkPixels(pixels);
  if (pixels === 0) {
    return use(rectangleClip(bounds));
  }
  return memory.withBytes(pixels, () => {
    const coverage = allocateBytes(pixels, "a clip's mask");
    scanZeroedCoverage(path, flatBounds, bounds, coverage, memory, mode);
    const mask = { bounds, coverage };
    if (parent.mask !== undefined) {
      intersectMask(mask, parent.mask);
    }
    return use({ rect: parent.rect, mask });
  });
};

const pixelOverlap = (from: number, to: number, pixel: number): number => Math.min(to, pixel + 1) - Math.max(from, pixel);

// The overlap in a boundary pixel, normalized only where the page cuts the pixel.
const edgeShare = (from: number, to: number, pageFrom: number | undefined, pageTo: number | undefined, pixel: number): number => {
  if (from <= pixel && to >= pixel + 1) {
    return 1;
  }
  const overlap = pixelOverlap(from, to, pixel);
  return pageFrom !== undefined && pageTo !== undefined && (pageFrom > pixel || pageTo < pixel + 1) ? overlap / pixelOverlap(pageFrom, pageTo, pixel) : overlap;
};

/**
 * How a fill met the clip's rectangle before its coverage was scanned:
 * - `clipped`: the fill was clipped to the rectangle geometrically (clipToBox), so its coverage on the rectangle's fractional sides is already exact;
 * - `unclipped`: it was not, because clipping would have passed the segment limit, so each pixel is multiplied by the rectangle's area in it, an approximation where an edge of the fill and a fractional side share a pixel.
 */
export type RectangleCoverage = 'clipped' | 'unclipped';

const multiplyMaskSpan = (coverage: Uint8Array, maskCoverage: Uint8Array, startIndex: number, endIndex: number, startSource: number): void => {
  let source = startSource;
  for (let index = startIndex; index < endIndex; index++, source++) {
    const m = maskCoverage[source] ?? 0;
    if (m === 255) {
      continue;
    }
    if (m === 0) {
      coverage[index] = 0;
    } else {
      const c = coverage[index] ?? 0;
      if (c !== 0) {
        coverage[index] = multiply(c, m);
      }
    }
  }
};

/**
 * Applies a clip to a tightly packed band in place: clears every pixel outside the pixel box of the clip's rectangle and its mask, multiplies each pixel inside by the mask's byte there, and by the rectangle's area in it when `rectangle` is `unclipped`.
 * With `page`, the page box, which holds the clip's rectangle, the rectangle's area in a pixel is taken as a share of the page box's own area there, so that a rectangle whose side is the page's side multiplies the pixels that side crosses by 1 (CompositeTarget.partialPage).
 * A mask's coverage is always multiplied, an approximation where an edge of the fill and an edge of the mask cross one pixel.
 */
export const clipCoverage = (clip: Clip, band: Bounds, coverage: Uint8Array, rectangle: RectangleCoverage, page?: Bounds): void => {
  if (coverage.length !== bandPixels(band)) {
    throw new RangeError('The coverage buffer must match the band.');
  }
  const { rect, mask } = clip;
  let box = intersectBounds(band, pixelBounds(rect));
  if (mask !== undefined) {
    box = intersectBounds(box, mask.bounds);
  }
  if (box.left === box.right || box.top === box.bottom) {
    coverage.fill(0);
    return;
  }
  const stride = band.right - band.left;
  coverage.fill(0, 0, (box.top - band.top) * stride);
  coverage.fill(0, (box.bottom - band.top) * stride);
  const leftPad = box.left - band.left;
  const rightStart = box.right - band.left;
  const hasLeftPad = leftPad > 0;
  const hasRightPad = box.right < band.right;
  const sides = hasLeftPad || hasRightPad;
  const lastX = box.right - 1;
  const lastY = box.bottom - 1;
  const leftShare = rectangle === 'clipped' ? 1 : edgeShare(rect.left, rect.right, page?.left, page?.right, box.left);
  const rightShare = rectangle === 'clipped' || box.left === lastX ? 1 : edgeShare(rect.left, rect.right, page?.left, page?.right, lastX);
  const topShare = rectangle === 'clipped' ? 1 : edgeShare(rect.top, rect.bottom, page?.top, page?.bottom, box.top);
  const bottomShare = rectangle === 'clipped' || box.top === lastY ? 1 : edgeShare(rect.top, rect.bottom, page?.top, page?.bottom, lastY);
  const unscaled = leftShare === 1 && rightShare === 1 && topShare === 1 && bottomShare === 1;

  if (mask === undefined) {
    // Rows whose columns all lie inside the box are left as they are when nothing is multiplied in.
    if (!sides && unscaled) {
      return;
    }
    for (let y = box.top; y < box.bottom; y++) {
      const row = (y - band.top) * stride;
      if (hasLeftPad) {
        coverage.fill(0, row, row + leftPad);
      }
      if (hasRightPad) {
        coverage.fill(0, row + rightStart, row + stride);
      }
      const dy = y === box.top ? topShare : y === lastY ? bottomShare : 1;
      if (dy === 1) {
        if (leftShare !== 1) {
          const idx = row + leftPad;
          const c = coverage[idx] ?? 0;
          if (c !== 0) {
            coverage[idx] = Math.floor(c * leftShare + 0.5);
          }
        }
        if (rightShare !== 1) {
          const idx = row + lastX - band.left;
          const c = coverage[idx] ?? 0;
          if (c !== 0) {
            coverage[idx] = Math.floor(c * rightShare + 0.5);
          }
        }
      } else {
        for (let x = box.left; x < box.right; x++) {
          const index = row + x - band.left;
          const c = coverage[index] ?? 0;
          if (c !== 0) {
            const dx = x === box.left ? leftShare : x === lastX ? rightShare : 1;
            coverage[index] = Math.floor(c * (dy * dx) + 0.5);
          }
        }
      }
    }
    return;
  }

  const maskCoverage = mask.coverage;
  const maskStride = mask.bounds.right - mask.bounds.left;
  const maskTop = mask.bounds.top;
  const maskColOffset = box.left - mask.bounds.left;
  const unscaledSides = leftShare === 1 && rightShare === 1;

  for (let y = box.top; y < box.bottom; y++) {
    const row = (y - band.top) * stride;
    if (hasLeftPad) {
      coverage.fill(0, row, row + leftPad);
    }
    if (hasRightPad) {
      coverage.fill(0, row + rightStart, row + stride);
    }
    const dy = y === box.top ? topShare : y === lastY ? bottomShare : 1;
    const rowSource = (y - maskTop) * maskStride + maskColOffset;
    if (dy === 1 && unscaledSides) {
      multiplyMaskSpan(coverage, maskCoverage, row + leftPad, row + rightStart, rowSource);
    } else if (dy === 1) {
      const firstIndex = row + leftPad;
      const firstMasked = multiply(coverage[firstIndex] ?? 0, maskCoverage[rowSource] ?? 0);
      coverage[firstIndex] = leftShare === 1 ? firstMasked : Math.floor(firstMasked * leftShare + 0.5);
      if (box.left < lastX) {
        multiplyMaskSpan(coverage, maskCoverage, firstIndex + 1, row + rightStart - 1, rowSource + 1);
        const lastIndex = row + rightStart - 1;
        const lastMasked = multiply(coverage[lastIndex] ?? 0, maskCoverage[rowSource + lastX - box.left] ?? 0);
        coverage[lastIndex] = rightShare === 1 ? lastMasked : Math.floor(lastMasked * rightShare + 0.5);
      }
    } else {
      let source = rowSource;
      for (let x = box.left; x < box.right; x++, source++) {
        const index = row + x - band.left;
        const masked = multiply(coverage[index] ?? 0, maskCoverage[source] ?? 0);
        const dx = x === box.left ? leftShare : x === lastX ? rightShare : 1;
        coverage[index] = Math.floor(masked * (dy * dx) + 0.5);
      }
    }
  }
};

// ⌊(numerator + ⌊denominator / 2⌋) / denominator⌋, clamped to 255.
const shareByte = (numerator: number, denominator: number): number => Math.min(255, Math.floor((numerator + Math.floor(denominator / 2)) / denominator));

/**
 * Rescales in place the coverage, one byte a pixel of `band`, of a paint drawn into a soft mask's group and scanned in `mode` from a path clipped geometrically to a rectangle within the page box `page`, at each pixel of the page's last column or row that the page box covers in part, by c of 255 as a fill of the page box scanned in that mode covers it: to the share of that part the paint covers, ⌊(255 × coverage + ⌊c / 2⌋) / c⌋ clamped to 255, so that a paint covering the whole part gives 255. The paint's coverage there counts the part on the page only, and the mask built from the group holds at that pixel the mask over that part, which each paint the mask applies to then takes at its own coverage of the pixel (ISO 32000-1:2008, 11.6.4.3, 11.6.5.2): the page's partial coverage counts once, at that paint, and two paints of the group overlapping there composite as over a whole pixel. A pixel c is 0 at is left as it is.
 * `thinSample` is the midpoint the paint's scan sampled the page's last row at in overlapping mode (thinRowMidpoint), undefined where it sampled the row's regular midpoints, and the fill of the page box is taken as sampled there too.
 */
export const stretchPageEdge = (band: Bounds, coverage: Uint8Array, page: Bounds, mode: CoverageMode, thinSample: number | undefined): void => {
  const column = Math.floor(page.right);
  const row = Math.floor(page.bottom);
  const right = column < page.right && column >= band.left && column < band.right;
  const bottom = row < page.bottom && row >= band.top && row < band.bottom;
  const stride = band.right - band.left;
  const stretch = (index: number, share: number): void => {
    coverage[index] = shareByte(255 * (coverage[index] ?? 0), share);
  };

  // Every pixel of a straight edge within the band has the same reference coverage apart from the corner.
  const endY = Math.min(row, band.bottom);
  if (right && band.top < endY) {
    const share = rectangleCoverage(page.right, page.bottom, column, band.top, mode);
    if (share > 0 && share < 255) {
      for (let y = band.top; y < endY; y++) {
        stretch((y - band.top) * stride + column - band.left, share);
      }
    }
  }
  const endX = Math.min(column, band.right);
  if (bottom && band.left < endX) {
    const share = rectangleCoverage(page.right, page.bottom, band.left, row, mode, thinSample);
    if (share > 0 && share < 255) {
      const start = (row - band.top) * stride;
      for (let index = start; index < start + endX - band.left; index++) {
        stretch(index, share);
      }
    }
  }
  if (right && bottom) {
    const share = rectangleCoverage(page.right, page.bottom, column, row, mode, thinSample);
    if (share > 0 && share < 255) {
      stretch((row - band.top) * stride + column - band.left, share);
    }
  }
};
