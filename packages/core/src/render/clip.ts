import type { Bounds, FlatPath, Point } from './path.ts';
import type { RenderMemory } from './renderMemory.ts';
import type { CoverageMode } from './scan.ts';

import { bandPixels, intersectBounds, pathBounds, pixelBounds, samePoint } from './path.ts';
import { scanCoverage } from './scan.ts';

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

const axis = (a: Point, b: Point): 'x' | 'y' | undefined => {
  if (a.x === b.x && a.y !== b.y) {
    return 'y';
  }
  return a.y === b.y && a.x !== b.x ? 'x' : undefined;
};

/** The axis-aligned rectangle a flat path of one subpath with four corners traces, or undefined for any other path. */
export const rectangle = (path: FlatPath): Bounds | undefined => {
  const [subpath] = path.subpaths;
  if (path.subpaths.length !== 1 || subpath === undefined) {
    return undefined;
  }
  const { start: a, points } = subpath;
  const [b, c, d, end] = points;
  if (b === undefined || c === undefined || d === undefined || points.length > 4 || (end !== undefined && !samePoint(a, end))) {
    return undefined;
  }
  const first = axis(a, b);
  const second = axis(b, c);
  if (first === undefined || second === undefined || first === second || first !== axis(c, d) || second !== axis(d, a)) {
    return undefined;
  }
  return { left: Math.min(a.x, c.x), top: Math.min(a.y, c.y), right: Math.max(a.x, c.x), bottom: Math.max(a.y, c.y) };
};

const multiply = (a: number, b: number): number => Math.floor((a * b) / 255 + 0.5);

/** Multiplies each byte of the child mask by the parent's byte at the same pixel, the child's bounds lying within the parent's. */
export const intersectMask = (child: Mask, parent: Mask): void => {
  const { left, top, right, bottom } = child.bounds;
  const parentStride = parent.bounds.right - parent.bounds.left;
  let index = 0;
  for (let y = top; y < bottom; y++) {
    let source = (y - parent.bounds.top) * parentStride + left - parent.bounds.left;
    for (let x = left; x < right; x++) {
      child.coverage[index] = multiply(child.coverage[index] ?? 0, parent.coverage[source] ?? 0);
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
  const box = intersectBounds(band, pixelBounds(intersectBounds(parent.rect, pathBounds(path))));
  const bounds = parent.mask === undefined ? box : intersectBounds(box, parent.mask.bounds);
  const pixels = bandPixels(bounds);
  memory.checkPixels(pixels);
  if (pixels === 0) {
    return use(rectangleClip(bounds));
  }
  return memory.withBytes(pixels, () => {
    const coverage = new Uint8Array(pixels);
    scanCoverage(path, bounds, coverage, memory, mode);
    const mask = { bounds, coverage };
    if (parent.mask !== undefined) {
      intersectMask(mask, parent.mask);
    }
    return use({ rect: parent.rect, mask });
  });
};

const overlap = (from: number, to: number, pixel: number): number => Math.min(to, pixel + 1) - Math.max(from, pixel);

/** Applies a clip to a tightly packed band in place. Integer rectangle interiors need no per-pixel masking. */
export const clipCoverage = (clip: Clip, band: Bounds, coverage: Uint8Array): void => {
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
  const maskStride = mask === undefined ? 0 : mask.bounds.right - mask.bounds.left;
  coverage.fill(0, 0, (box.top - band.top) * stride);
  for (let y = box.top; y < box.bottom; y++) {
    const row = (y - band.top) * stride;
    const start = row + box.left - band.left;
    const end = row + box.right - band.left;
    coverage.fill(0, row, start);
    coverage.fill(0, end, row + stride);

    const dy = overlap(rect.top, rect.bottom, y);
    if (mask === undefined && dy === 1) {
      coverage[start] = Math.floor((coverage[start] ?? 0) * overlap(rect.left, rect.right, box.left) + 0.5);
      if (end > start + 1) {
        coverage[end - 1] = Math.floor((coverage[end - 1] ?? 0) * overlap(rect.left, rect.right, box.right - 1) + 0.5);
      }
      continue;
    }
    for (let x = box.left; x < box.right; x++) {
      const index = row + x - band.left;
      const maskValue = mask === undefined ? 255 : (mask.coverage[(y - mask.bounds.top) * maskStride + x - mask.bounds.left] ?? 0);
      const clipped = multiply(coverage[index] ?? 0, maskValue);
      coverage[index] = Math.floor(clipped * (dy * overlap(rect.left, rect.right, x)) + 0.5);
    }
  }
  coverage.fill(0, (box.bottom - band.top) * stride);
};
