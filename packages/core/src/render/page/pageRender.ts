import type { DocumentInternals } from '../../document/documentInternals.ts';
import type { Clip } from '../clip.ts';
import type { RenderColours } from '../colour/renderColour.ts';
import type { KnockoutPart } from '../composite.ts';
import type { Bounds, DevicePath, FlatPath, GeometryWork } from '../path.ts';
import type { RenderMemory } from '../renderMemory.ts';
import type { CoverageMode } from '../scan.ts';
import type { RenderCharges } from './renderCharges.ts';
import type { RenderWarningKind } from './renderWarnings.ts';

import { currentMeter } from '../../document/operation.ts';
import { clipCoverage } from '../clip.ts';
import { compositeKnockout, compositeSpan } from '../composite.ts';
import { coverageModeOf } from '../coverageMode.ts';
import { flattenPath } from '../flatten.ts';
import { clipToBox, guardBandPath } from '../guardBand.ts';
import { bandPixels, geometryWork, intersectBounds, pathBounds, pixelBounds } from '../path.ts';
import { scanCoverage } from '../scan.ts';

import { chargeModeSteps } from './renderCharges.ts';

/** Where paints are composited: a straight-alpha RGBA buffer of `width` by `height` pixels that takes a band of coverage at a time. */
export interface CompositeTarget {
  readonly width: number;
  readonly height: number;
  /** Composites `colour`, sRGB bytes and an alpha from 0 to 255, through `coverage`, one byte per pixel of `band`, which lies inside the target, rows top to bottom. */
  composite(band: Bounds, coverage: Uint8Array, colour: readonly [red: number, green: number, blue: number, alpha: number]): void;
  /** Composites the fill and the stroke of one painting operator as one object, a knockout of the two over the backdrop (compositeKnockout), each band lying inside the target. */
  knockout(fill: KnockoutPart, stroke: KnockoutPart): void;
}

/** The page's RGBA buffer as a compositing target, Normal source-over (ISO 32000-1:2008, 11.3.6) row by row, and a fill and stroke as one knockout object (11.7.4.4). */
export const pageTarget = (rgba: Uint8ClampedArray, width: number, height: number): CompositeTarget => ({
  width,
  height,
  composite: (band, coverage, colour) => {
    const stride = band.right - band.left;
    for (let y = band.top; y < band.bottom; y++) {
      const row = (y - band.top) * stride;
      compositeSpan(rgba, y * width + band.left, coverage.subarray(row, row + stride), colour);
    }
  },
  knockout: (fill, stroke) => {
    compositeKnockout(rgba, width, fill, stroke);
  },
});

/**
 * The state of one renderPage call that drawing an object needs: where paints are composited, the clip of the paint being drawn, the call's colour resolver and render memory, the document, the running operation's charge, a warning sink that keeps one warning per kind and subject, a fill of a device-space path at an sRGB colour and an alpha from 0 to 255 through the guard band, the coverage mode the path's winding allows, the clip and the charges a fill pays, and the paint's draw event sequence.
 */
export interface PageRender {
  readonly target: CompositeTarget;
  readonly clip: Clip;
  readonly colours: RenderColours;
  readonly memory: RenderMemory;
  readonly document: DocumentInternals;
  readonly charge: (bytes: number) => void;
  readonly warn: (kind: RenderWarningKind, subject: string, detail: string, reason?: string) => void;
  readonly fillPath: (path: DevicePath, colour: readonly [red: number, green: number, blue: number], alpha: number) => void;
  /** The sequence of the draw event of the paint being drawn, which tells apart paints that carry no identity of their own, such as inline images. */
  readonly sequence: number;
}

/** Carries a RangeError a render geometry module threw for one object's arguments, so that the object can be skipped while a RangeError from anywhere else still ends the call. */
export class GeometryError extends Error {
  constructor(error: RangeError) {
    super(error.message, { cause: error });
    this.name = 'GeometryError';
  }
}

/** Runs a call into the render geometry modules, turning the RangeError it throws for one object's arguments, such as a coordinate that is not finite, into a GeometryError. */
export const geometry = <T>(run: () => T): T => {
  try {
    return run();
  } catch (error: unknown) {
    if (error instanceof RangeError) {
      throw new GeometryError(error);
    }
    throw error;
  }
};

/** What filling a path draws into and pays with. */
export interface FillSurface {
  readonly target: CompositeTarget;
  readonly memory: RenderMemory;
  readonly charges: RenderCharges;
  /** The buffer's pixel box widened by one pixel on every side: paths are projected onto it before flattening. */
  readonly guard: Bounds;
}

/** Runs `run` with a fresh count of geometry work and charges what it counted when `run` returns or throws, so that work a limit ends is paid for as work that completes is. */
export const withWork = <T>(charges: RenderCharges, run: (work: GeometryWork) => T): T => {
  const work = geometryWork();
  try {
    return run(work);
  } finally {
    charges.work(work);
  }
};

/** Flattens a device path at a tenth of a pixel, charging each segment it emitted, a throw included. */
export const chargedFlatten = (charges: RenderCharges, path: DevicePath): FlatPath => withWork(charges, work => flattenPath(path, {}, work));

// 64 sub-scanline samples a row, at the midpoints, as the overlapping scan takes them.
const SUBROWS = 64;

/** The sub-scanline samples the overlapping scan mode takes along the path's nonhorizontal edges within the band's rows: for an edge from y0 to y1, the samples (i + 0.5) / 64 with y0 ≤ y < y1 inside the band. */
export const sampleVisits = (path: FlatPath, band: Bounds): number => {
  let visits = 0;
  const visit = (from: number, to: number): void => {
    const top = Math.max(Math.min(from, to), band.top);
    const bottom = Math.min(Math.max(from, to), band.bottom);
    if (top < bottom) {
      visits += Math.ceil(bottom * SUBROWS - 0.5) - Math.ceil(top * SUBROWS - 0.5);
    }
  };
  for (const { start, points } of path.subpaths) {
    let from = start.y;
    for (const { y } of points) {
      visit(from, y);
      from = y;
    }
    visit(from, start.y);
  }
  return visits;
};

/**
 * The processed bytes the overlapping scan mode is charged before it sorts the `crossings` active on one sample in full, once insertion has used its four moves per crossing: crossings × (8 + ⌊log₂ crossings⌋), which covers the eight passes of the radix sort it runs on 512 crossings or more and the comparison sort it runs on fewer.
 * The logarithm is taken with integer operations, so that every runtime charges the same.
 */
const sortBytes = (crossings: number): number => crossings * (8 + 31 - Math.clz32(crossings));

const chargeSort = (crossings: number): void => {
  currentMeter().charge(sortBytes(crossings));
};

/**
 * Scans `path` into `coverage` over `band` in `mode`, charging first the band's cells and, in overlapping mode, the sample-edge visits within it, then, in overlapping mode, sortBytes before each full sort of a sample's crossings.
 * scanCoverage reserves its own scratch: eight bytes per cell of the band in accumulate mode, eight bytes per column and 1,036 bytes in overlapping mode, released when it returns.
 */
export const chargedScan = (surface: FillSurface, path: FlatPath, band: Bounds, coverage: Uint8Array, mode: CoverageMode): void => {
  if (mode === 'overlapping') {
    surface.charges.visits(sampleVisits(path, band));
  }
  surface.charges.cells(bandPixels(band));
  scanCoverage(path, band, coverage, surface.memory, mode, chargeSort);
};

/** The coverage of one part of a paint: one byte per pixel of `band`, which lies inside the target, rows top to bottom. */
export interface PartCoverage {
  readonly band: Bounds;
  readonly coverage: Uint8Array;
}

/**
 * Computes the coverage of a device-space path under `clip`, by the path's fill rule (ISO 32000-1:2008, 8.5.3.3), and calls `use` with it while its buffer is held, or with undefined when the path covers no pixel of the clip and the buffer.
 * The coverage mode is `mode` when given, else decided from the path's winding before the guard band (coverageModeOf); the path is projected onto the guard box, flattened at a tenth of a pixel, clipped geometrically to the clip's rectangle (clipToBox), whose segments are charged at 16 bytes each when clipping changes the path or gives up past 65,536 of them, and scanned over its pixel box within the clip's mask and the buffer; only the mask is then multiplied in, unless clipping would pass 65,536 segments, when the path is scanned unclipped and the rectangle's area in each pixel is multiplied in too.
 * It charges the coverage mode test's steps, 16 bytes per segment flattening emits, a throw of a flattening limit included, then before scanning the band's cells, the overlapping mode's sample-edge visits and the pixels composited, and while scanning sortBytes before each full sort of a sample's crossings.
 * The coverage buffer, one byte per band pixel, is reserved with the memory before it is allocated and released when `use` returns, a throw included; the scan's own scratch is reserved on top of it and released before `use` is called.
 */
export const withCoverage = <T>(
  surface: FillSurface,
  path: DevicePath,
  mode: CoverageMode | undefined,
  clip: Clip,
  use: (part: PartCoverage | undefined) => T,
): T => {
  const chosen = mode ?? coverageModeOf(path.subpaths, chargeModeSteps);
  const flattened = chargedFlatten(surface.charges, guardBandPath(path, surface.guard));
  const clipped = withWork(surface.charges, work => clipToBox(flattened, clip.rect, work));
  const flat = clipped ?? flattened;
  const { target } = surface;
  let band = intersectBounds(pixelBounds(pathBounds(flat)), pixelBounds(clip.rect));
  if (clip.mask !== undefined) {
    band = intersectBounds(band, clip.mask.bounds);
  }
  band = intersectBounds(band, { left: 0, top: 0, right: target.width, bottom: target.height });
  const pixels = bandPixels(band);
  if (pixels === 0) {
    return use(undefined);
  }
  surface.charges.cells(pixels);
  return surface.memory.withBytes(pixels, () => {
    const coverage = new Uint8Array(pixels);
    chargedScan(surface, flat, band, coverage, chosen);
    clipCoverage(clip, band, coverage, clipped === undefined ? 'unclipped' : 'clipped');
    return use({ band, coverage });
  });
};

/**
 * Fills a device-space path at an sRGB colour and an alpha from 0 to 255 under `clip`, by the path's fill rule (ISO 32000-1:2008, 8.5.3.3): its coverage as withCoverage computes and charges it, composited Normal source-over.
 * An alpha of 0 draws and charges nothing. A RangeError from the geometry modules, for a coordinate that is not finite, becomes a GeometryError.
 */
export const fillDevicePath = (
  surface: FillSurface,
  path: DevicePath,
  mode: CoverageMode | undefined,
  clip: Clip,
  colour: readonly [red: number, green: number, blue: number],
  alpha: number,
): void => {
  if (alpha === 0) {
    return;
  }
  geometry(() => {
    withCoverage(surface, path, mode, clip, part => {
      if (part !== undefined) {
        surface.target.composite(part.band, part.coverage, [colour[0], colour[1], colour[2], alpha]);
      }
    });
  });
};
