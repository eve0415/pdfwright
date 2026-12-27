import type { DocumentInternals } from '../../document/documentInternals.ts';
import type { Clip } from '../clip.ts';
import type { RenderColours } from '../colour/renderColour.ts';
import type { KnockoutPart } from '../composite.ts';
import type { ImageReads } from '../image/imageReads.ts';
import type { Bounds, DevicePath, FlatPath, GeometryWork, HeldRecords } from '../path.ts';
import type { RenderMemory } from '../renderMemory.ts';
import type { CoverageMode, ScanCharges } from '../scan.ts';
import type { PaintColours } from './paintColour.ts';
import type { RenderCharges } from './renderCharges.ts';
import type { RenderWarningKind, RenderWarningReason } from './renderWarnings.ts';

import { allocateBytes } from '../../error/allocation.ts';
import { isPaintRefusal } from '../../error/heldCount.ts';
import { isExhausted } from '../../error/workBudget.ts';
import { currentMeter } from '../../operation/operation.ts';
import { clipCoverage, stretchPageEdge } from '../clip.ts';
import { compositeBand, compositeColours, compositeKnockout } from '../composite.ts';
import { coverageModeOf } from '../coverageMode.ts';
import { flattenPath } from '../flatten.ts';
import { clipToBox, guardBandPath } from '../guardBand.ts';
import { HeldTally, bandPixels, geometryWork, intersectBounds, pathBounds, pixelBounds, subpathBytes } from '../path.ts';
import { scanCoverage, scanZeroedCoverage, thinRowMidpoint } from '../scan.ts';

import { chargeModeSteps, EDGE_STEP_BYTES } from './renderCharges.ts';

/** Where paints are composited: a straight-alpha RGBA buffer in the coordinates of a page of `width` by `height` pixels, holding the pixels of `box`, that takes a band of coverage at a time. */
export interface CompositeTarget {
  readonly width: number;
  readonly height: number;
  /** The pixels a paint can change: nothing outside it is written, so a band need not reach past it. */
  readonly box: Bounds;
  /** The page box while a soft mask's group is drawn into the target, whose right and bottom sides can lie inside the last column and row: a paint's coverage of such a pixel is then taken as its share of the part on the page; undefined otherwise. Every clip's rectangle lies within the page box. */
  readonly partialPage: Bounds | undefined;
  /** Composites `colour`, sRGB bytes and an alpha from 0 to 255, through `coverage`, one byte per pixel of `band`, which lies inside the target, rows top to bottom. */
  composite(band: Bounds, coverage: Uint8Array, colour: readonly [red: number, green: number, blue: number, alpha: number]): void;
  /** Composites the fill and the stroke of one painting operator as one object, a knockout of the two over the backdrop (compositeKnockout), each band lying inside the target. */
  knockout(fill: KnockoutPart, stroke: KnockoutPart): void;
  /** Composites per-pixel colours, four bytes a pixel of `band` (sRGB and the pixel's own alpha), through `coverage` at the paint's `alpha` from 0 to 255 (compositeColours), the band lying inside the target. */
  compositeColours(band: Bounds, coverage: Uint8Array, colours: Uint8Array, alpha: number): void;
}

/** The page's RGBA buffer as a compositing target, Normal source-over (ISO 32000-1:2008, 11.3.6) row by row, and a fill and stroke as one knockout object (11.7.4.4). */
export const pageTarget = (rgba: Uint8ClampedArray, width: number, height: number): CompositeTarget => ({
  width,
  height,
  box: { left: 0, top: 0, right: width, bottom: height },
  partialPage: undefined,
  composite: (band, coverage, colour) => {
    compositeBand(rgba, width, band, coverage, colour);
  },
  knockout: (fill, stroke) => {
    compositeKnockout(rgba, width, fill, stroke);
  },
  compositeColours: (band, coverage, colours, alpha) => {
    compositeColours(rgba, width, band, coverage, colours, alpha);
  },
});

/**
 * The state of one renderPage call that drawing an object needs: where paints are composited, the clip of the paint being drawn, the call's colour resolver and render memory, the document, the running operation's charge, a warning sink that keeps one warning per kind and subject, and the charges a fill pays.
 */
export interface PageRender {
  readonly target: CompositeTarget;
  /** The target a paint is composited through without the soft mask of the graphics state, as an image with its own SMask is (ISO 32000-1:2008, Table 89). */
  readonly unmasked: CompositeTarget;
  readonly clip: Clip;
  readonly colours: RenderColours;
  readonly memory: RenderMemory;
  readonly document: DocumentInternals;
  readonly charge: (bytes: number) => void;
  readonly warn: (kind: RenderWarningKind, subject: string, detail: string, reason?: RenderWarningReason) => void;
  /** The call's paint colours, which resolve a paint's colour spaces with their warnings named and forwarded. */
  readonly paints: PaintColours;
  /** The call's drawing charges, at the rates the fills pay. */
  readonly charges: RenderCharges;
  /** The most bytes the coefficients of one JPEG may hold while it is decoded: the `maxCoefficientBytes` option. */
  readonly maxCoefficientBytes: number;
  /** Which predictor rows an image's data is decoded with: the `predictorRows` option. */
  readonly predictorRows: 'within-image-row' | 'any';
  /** The call's image dictionaries read, kept by reference. */
  readonly images: ImageReads;
}

/** Carries a RangeError a render geometry module threw for one object's arguments, so that the object can be skipped while a RangeError from anywhere else still ends the call. */
export class GeometryError extends Error {
  constructor(error: RangeError) {
    super(error.message, { cause: error });
    this.name = 'GeometryError';
  }
}

/**
 * The messages of the RangeErrors the render geometry modules throw for one object's arguments: a device coordinate, a stroke segment's length or a stroke matrix or its scale that is not finite, a dash pattern whose lengths or period are not finite or not positive, and a device line width or miter limit out of range.
 * A RangeError the modules throw for their own state, such as a band outside the buffer, a coverage buffer that does not match its band or a release of more render bytes than are reserved, and one from anywhere else, such as a call stack that overflows, is not one of them.
 */
const ARGUMENT_ERRORS: ReadonlySet<string> = new Set([
  'Device coordinates must be finite.',
  'Dash lengths must be finite and nonnegative.',
  'A dash pattern needs a finite positive period and a finite phase.',
  'The stroke segment length must be finite.',
  'Invalid stroke width or miter limit.',
  'The stroke matrix must be finite.',
  'The stroke matrix must have a finite scale.',
]);

/** Runs a call into the render geometry modules, turning the RangeError it throws for one object's arguments (ARGUMENT_ERRORS), such as a coordinate that is not finite, into a GeometryError; every other error passes unchanged. */
export const geometry = <T>(run: () => T): T => {
  try {
    return run();
  } catch (error: unknown) {
    if (error instanceof RangeError && ARGUMENT_ERRORS.has(error.message)) {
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

/**
 * Runs `run` with a fresh count of geometry work, whose records are taken through `held` when given, and charges what it counted when `run` returns or throws, so that work a limit ends is paid for as work that completes is.
 * When a budget of the operation stopped `run`, as a round arc's dropped points can, that budget's error is the one thrown, even if charging the counted work then passes another budget's limit; a refusal of one paint's drawing buffers by `maxHeldBytes` is not such a budget, so that it is charged as `max-render-bytes` is.
 */
export const withWork = <T>(charges: RenderCharges, run: (work: GeometryWork) => T, held?: HeldRecords): T => {
  const work = geometryWork(held);
  let result: T;
  try {
    result = run(work);
  } catch (error: unknown) {
    if (!isExhausted(error) || isPaintRefusal(error)) {
      charges.work(work);
      throw error;
    }
    try {
      charges.work(work);
    } catch {
      // The budget that stopped the work is the limit the call reports.
    }
    throw error;
  }
  charges.work(work);
  return result;
};

/** Flattens a device path at a tenth of a pixel, charging each segment it emitted, a throw included, and taking HELD_SEGMENT_BYTES for each through `held` before keeping it. */
export const chargedFlatten = (charges: RenderCharges, path: DevicePath, held?: HeldRecords): FlatPath =>
  withWork(charges, work => flattenPath(path, {}, work), held);

// 64 sub-scanline samples a row, at the midpoints, as the overlapping scan takes them.
const SUBROWS = 64;

/** The overlapping scan's subrow midpoints along the path's nonhorizontal edges within the band. A path clipped to a thin last page row can have one visit at `thinSample` in that row, where no regular midpoint reaches it. */
export const sampleVisits = (path: FlatPath, band: Bounds, thinSample?: number): number => {
  let visits = 0;
  const bandTop = band.top;
  const bandBottom = band.bottom;
  const { subpaths } = path;
  for (let s = 0; s < subpaths.length; s++) {
    const subpath = subpaths[s];
    if (subpath === undefined) {
      continue;
    }
    const { start, points } = subpath;
    let from = start.y;
    for (let i = 0; i < points.length; i++) {
      const y = points[i]?.y ?? from;
      const low = from <= y ? from : y;
      const high = from <= y ? y : from;
      const top = low > bandTop ? low : bandTop;
      const bottom = high < bandBottom ? high : bandBottom;
      if (top < bottom) {
        visits += Math.ceil(bottom * SUBROWS - 0.5) - Math.ceil(top * SUBROWS - 0.5);
        if (thinSample !== undefined && top <= thinSample && thinSample < bottom) {
          visits++;
        }
      }
      from = y;
    }
    const sy = start.y;
    const low = from <= sy ? from : sy;
    const high = from <= sy ? sy : from;
    const top = low > bandTop ? low : bandTop;
    const bottom = high < bandBottom ? high : bandBottom;
    if (top < bottom) {
      visits += Math.ceil(bottom * SUBROWS - 0.5) - Math.ceil(top * SUBROWS - 0.5);
      if (thinSample !== undefined && top <= thinSample && thinSample < bottom) {
        visits++;
      }
    }
  }
  return visits;
};

/**
 * The processed bytes the overlapping scan mode is charged before it sorts the `crossings` active on one sample in full, once insertion has used its four moves per crossing: crossings × (8 + ⌊log₂ crossings⌋), which covers the eight passes of the radix sort it runs on 512 crossings or more and the comparison sort it runs on fewer.
 * The logarithm is taken with integer operations, so that every runtime charges the same.
 */
const sortBytes = (crossings: number): number => crossings * (8 + 31 - Math.clz32(crossings));

// What a scan charges the running operation besides its band's cells and, in overlapping mode, its sample-edge visits.
const SCAN_CHARGES: ScanCharges = {
  sort: crossings => {
    currentMeter().charge(sortBytes(crossings));
  },
  edges: steps => {
    currentMeter().charge(steps * EDGE_STEP_BYTES);
  },
};

/**
 * Scans `path` into `coverage` over `band` in `mode`, charging first the band's cells and, in overlapping mode, the sample-edge visits within it, then, in overlapping mode, sortBytes before each full sort of a sample's crossings, and in accumulate mode EDGE_STEP_BYTES for each piece it cuts the path's edges into, a rectangle filled without its edges having none.
 * scanCoverage reserves its own scratch, released when it returns: in accumulate mode eight bytes per cell of the band, or, for more than 16,384 cells scanned one row at a time, eight bytes per column and 128 bytes for each edge that reaches its rows; in overlapping mode eight bytes per column, 1,036 bytes and 128 bytes for each edge that reaches its rows.
 */
export const chargedScan = (surface: FillSurface, path: FlatPath, band: Bounds, coverage: Uint8Array, mode: CoverageMode, thinSample?: number): void => {
  if (mode === 'overlapping') {
    surface.charges.visits(sampleVisits(path, band, thinSample));
  }
  surface.charges.cells(bandPixels(band));
  scanCoverage(path, band, coverage, surface.memory, mode, SCAN_CHARGES, thinSample);
};

/** As chargedScan when `bounds` (`pathBounds(path)`) is already computed and `coverage` is already zero-filled. */
export const chargedZeroedScan = (
  surface: FillSurface,
  path: FlatPath,
  bounds: Bounds,
  band: Bounds,
  coverage: Uint8Array,
  mode: CoverageMode,
  thinSample?: number,
): void => {
  if (mode === 'overlapping') {
    surface.charges.visits(sampleVisits(path, band, thinSample));
  }
  surface.charges.cells(bandPixels(band));
  scanZeroedCoverage(path, bounds, band, coverage, surface.memory, mode, SCAN_CHARGES, thinSample);
};

/** The coverage of one part of a paint: one byte per pixel of `band`, which lies inside the target, rows top to bottom. */
export interface PartCoverage {
  readonly band: Bounds;
  readonly coverage: Uint8Array;
}

/** A path flattened through the guard band, ready to be clipped and scanned, and the coverage mode it is scanned in. */
export interface FlatPart {
  readonly flat: FlatPath;
  readonly mode: CoverageMode;
}

/** Builds the flat path of one part of a paint, taking the records it makes through `held` before it makes them, or returns undefined when the part draws nothing. */
export type FlatSource = (held: HeldTally) => FlatPart | undefined;

/**
 * The flat part of a device-space path: the coverage mode is `mode` when given, else decided from the path's winding before the guard band (coverageModeOf), and the path is projected onto the guard box and flattened at a tenth of a pixel.
 * It charges the coverage mode test's steps and 16 bytes per segment flattening emits, a throw of a flattening limit included, and takes the guard band's copy and the flattened path through `held` as guardBandPath and flattenPath make them, giving the copy back once the path is flattened.
 */
export const flatDevicePart = (surface: FillSurface, path: DevicePath, mode: CoverageMode | undefined, held: HeldTally): FlatPart => {
  const chosen = mode ?? coverageModeOf(path.subpaths, chargeModeSteps);
  // The guard band copies are unreachable once the path is flattened, so they are given back then.
  const copies = new HeldTally(held);
  const flat = chargedFlatten(surface.charges, guardBandPath(path, surface.guard, copies), held);
  copies.releaseAll();
  return { flat, mode: chosen };
};

// Scans what `source` builds into a coverage buffer it reserves, and gives back what `source` and clipping took once the coverage is scanned, so that only the buffer outlives the call; undefined when the part draws nothing or covers no pixel.
const scanPart = (surface: FillSurface, clip: Clip, source: FlatSource): PartCoverage | undefined => {
  const held = new HeldTally(surface.memory);
  try {
    const part = source(held);
    if (part === undefined) {
      return undefined;
    }
    const clipped = withWork(surface.charges, work => clipToBox(part.flat, clip.rect, work), held);
    const flat = clipped ?? part.flat;
    const { target } = surface;
    const flatBounds = pathBounds(flat);
    let band = intersectBounds(pixelBounds(flatBounds), pixelBounds(clip.rect));
    if (clip.mask !== undefined) {
      band = intersectBounds(band, clip.mask.bounds);
    }
    band = intersectBounds(band, target.box);
    const pixels = bandPixels(band);
    if (pixels === 0) {
      return undefined;
    }
    surface.charges.cells(pixels);
    surface.memory.reserve(pixels);
    try {
      const coverage = allocateBytes(pixels, "a path's coverage");
      const page = target.partialPage;
      // While a soft mask's group is drawn, a clipped path's coverage of the page's partial last column and row is stretched to the part on the page, both scanned with the same sample of a thin last row.
      const stretched = clipped === undefined ? undefined : page;
      const thinSample = stretched !== undefined && part.mode === 'overlapping' ? thinRowMidpoint(stretched.bottom) : undefined;
      chargedZeroedScan(surface, flat, flatBounds, band, coverage, part.mode, thinSample);
      clipCoverage(clip, band, coverage, clipped === undefined ? 'unclipped' : 'clipped', page);
      if (stretched !== undefined) {
        stretchPageEdge(band, coverage, stretched, part.mode, thinSample);
      }
      return { band, coverage };
    } catch (error: unknown) {
      surface.memory.release(pixels);
      throw error;
    }
  } finally {
    held.releaseAll();
  }
};

/**
 * Computes the coverage of the part `source` builds under `clip`, by its fill rule (ISO 32000-1:2008, 8.5.3.3), and calls `use` with it while its buffer is held, or with undefined when the part draws nothing or covers no pixel of the clip and the buffer.
 * The flat path is clipped geometrically to the clip's rectangle (clipToBox), whose segments are charged at 16 bytes each when clipping changes the path or gives up past 65,536 of them, and scanned over its pixel box within the clip's mask and the target's box; only the mask is then multiplied in, unless clipping would pass 65,536 segments, when the path is scanned unclipped and the rectangle's area in each pixel is multiplied in too. While a soft mask's group is drawn, the coverage of the page's partial last column and row is taken as a share of the part on the page (CompositeTarget.partialPage): a clipped path's, once the mask is multiplied in, by stretchPageEdge in the mode it was scanned in, an unclipped one's by the rectangle's area as a share of the page box's.
 * It charges what `source` charges, then the clipping, then before scanning the band's cells, the overlapping mode's sample-edge visits and the pixels composited, and while scanning sortBytes before each full sort of a sample's crossings or the accumulate mode's EDGE_STEP_BYTES for each piece of an edge.
 * What `source` and clipping make is taken from the memory through one tally as they make it and given back once the coverage is scanned, before `use` is called, a throw included, so that a part whose paths pass the memory's limit is refused with `max-render-bytes` before more of them is made.
 * The coverage buffer, one byte per band pixel, is reserved with the memory before it is allocated and released when `use` returns, a throw included; the scan's own scratch is reserved on top of it and released before `use` is called.
 */
export const withPartCoverage = <T>(surface: FillSurface, clip: Clip, source: FlatSource | undefined, use: (part: PartCoverage | undefined) => T): T => {
  const part = source === undefined ? undefined : scanPart(surface, clip, source);
  if (part === undefined) {
    return use(undefined);
  }
  try {
    return use(part);
  } finally {
    surface.memory.release(part.coverage.length);
  }
};

/**
 * Computes the coverage of a device-space path under `clip` as withPartCoverage computes the part flatDevicePart makes of it, the path itself taken at subpathBytes while its coverage is scanned.
 */
export const withCoverage = <T>(
  surface: FillSurface,
  path: DevicePath,
  mode: CoverageMode | undefined,
  clip: Clip,
  use: (part: PartCoverage | undefined) => T,
): T =>
  withPartCoverage(
    surface,
    clip,
    held => {
      held.reserve(subpathBytes(path.subpaths));
      return flatDevicePart(surface, path, mode, held);
    },
    use,
  );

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
