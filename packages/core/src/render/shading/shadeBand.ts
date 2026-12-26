import type { Matrix } from '../../content/matrix.ts';
import type { Bounds } from '../path.ts';

import { inverse } from '../../content/inverseMatrix.ts';
import { multiply } from '../../content/matrix.ts';

import { rasteriseMesh } from './meshTriangles.ts';

/** The samples a shading of type 2 or 3, or a mesh shading with a Function, takes of its Function across its parametric range, its two ends and 255 points evenly spaced between them, so that the middle one is the middle of the range. */
export const LINE_SAMPLES = 257;

/** The samples a shading of type 1 takes of its Function along each side of its Domain, its two ends and 31 points evenly spaced between them: 1,089 samples in a grid of 32 by 32 cells. */
export const GRID_SAMPLES = 33;

/** A rectangle in a shading's own space as left, bottom, right and top. */
export type ShadingBox = readonly [left: number, bottom: number, right: number, top: number];

/** The processed bytes each pixel a shading of type 1 to 3 computes the colour of is charged, beside what compositing it charges. */
export const SHADED_PIXEL_BYTES = 1;

/** An sRGB colour as three bytes. */
export type ShadingSrgb = readonly [red: number, green: number, blue: number];

/** A function-based shading (ISO 32000-1:2008, 8.7.4.5.2): its Domain as x0, x1, y0 and y1, the Matrix that maps it to shading space, and the sRGB bytes of its Function at GRID_SAMPLES × GRID_SAMPLES points of the Domain, rows of increasing y, each of increasing x. */
export interface FunctionPlan {
  readonly kind: 'function';
  readonly domain: readonly [number, number, number, number];
  readonly matrix: Matrix;
  readonly grid: Uint8Array;
}

/** An axial or radial shading (ISO 32000-1:2008, 8.7.4.5.3 and 8.7.4.5.4): its Coords, its Extend, and the sRGB bytes of its Function at LINE_SAMPLES values of t from t0 to t1. */
export interface AxialPlan {
  readonly kind: 'axial' | 'radial';
  readonly coords: ReadonlyArray<number>;
  readonly extend: readonly [boolean, boolean];
  readonly line: Uint8Array;
}

/** What drawing a mesh over the pixels of `box` would charge beyond the bytes drawing it over a band charged, tallied as the band is drawn: `cells`, the pixels of `box` its triangles would test, and `bytes`, for the patches that miss the band and not `box`. */
export interface WholeMesh {
  readonly box: Bounds;
  cells: number;
  bytes: number;
}

/** What one paint of a mesh shading charges and holds while its mesh is read and drawn. */
export interface MeshWork {
  /** Charges `bytes` processed bytes. */
  charge(bytes: number): void;
  /** Charges `count` pixels tested, as cells. */
  cells(count: number): void;
  /** Reserves `bytes` of render memory while `use` runs. */
  withBytes<T>(bytes: number, use: () => T): T;
}

/**
 * A free-form, lattice-form, Coons patch or tensor-product patch mesh shading (ISO 32000-1:2008, 8.7.4.5.5 to 8.7.4.5.8), as its stream dictionary gives it: the decoded data, read when the mesh is drawn, its bit widths, its Decode array, and the values each vertex carries, one parametric value t with a Function and one for each colour component without.
 * With a Function, `line` holds the sRGB bytes of the Function at LINE_SAMPLES values of t across the Decode range of t; without one, `convert` gives the sRGB bytes of a vertex's colour components.
 */
export interface MeshPlan {
  readonly kind: 'mesh';
  /** What the mesh and its colours are known by for the call: two plans of one identity draw the same colours under the same matrix. */
  readonly identity: string;
  readonly type: 4 | 5 | 6 | 7;
  readonly data: () => Uint8Array;
  readonly coordinateBits: number;
  readonly componentBits: number;
  readonly flagBits: number;
  readonly verticesPerRow: number;
  readonly decode: ReadonlyArray<number>;
  readonly values: number;
  readonly line: Uint8Array | undefined;
  readonly convert: (values: ReadonlyArray<number>) => ShadingSrgb;
}

/** What a shading draws, as one paint draws it. */
export type ShadingPlan = FunctionPlan | AxialPlan | MeshPlan;

/** Where a paint of a shading draws besides its geometry: the Background of a shading pattern, drawn where the shading itself paints nothing, and a BBox that clips the shading, its Background included. */
export interface ShadeOptions {
  readonly background: ShadingSrgb | undefined;
  readonly box: ShadingBox | undefined;
}

// Writes an opaque sRGB colour at a pixel.
const put = (colours: Uint8Array, at: number, red: number, green: number, blue: number): void => {
  colours[at] = red;
  colours[at + 1] = green;
  colours[at + 2] = blue;
  colours[at + 3] = 255;
};

// The sample of a line of LINE_SAMPLES colours nearest to `s`, from 0 to 1, written at a pixel.
const putLine = (colours: Uint8Array, at: number, line: Uint8Array, s: number): void => {
  const index = Math.floor(s * (LINE_SAMPLES - 1) + 0.5) * 3;
  put(colours, at, line[index] ?? 0, line[index + 1] ?? 0, line[index + 2] ?? 0);
};

// ISO 32000-1:2008, 8.7.4.5.3: the axial parameter s of a point, 0 at (x0, y0) and 1 at (x1, y1), from x′ = ((x1 − x0)(x − x0) + (y1 − y0)(y − y0)) / ((x1 − x0)² + (y1 − y0)²), or undefined where Extend leaves the point unpainted; an axis of no length paints nothing.
const axialParameter = (
  [x0 = 0, y0 = 0, x1 = 0, y1 = 0]: ReadonlyArray<number>,
  [extend0, extend1]: readonly [boolean, boolean],
): ((x: number, y: number) => number | undefined) => {
  const dx = x1 - x0;
  const dy = y1 - y0;
  const length = dx * dx + dy * dy;
  if (!(length > 0) || !Number.isFinite(length)) {
    return () => undefined;
  }
  return (x, y) => {
    const s = (dx * (x - x0) + dy * (y - y0)) / length;
    if (s < 0) {
      return extend0 ? 0 : undefined;
    }
    if (s > 1) {
      return extend1 ? 1 : undefined;
    }
    return Number.isNaN(s) ? undefined : s;
  };
};

// A parameter s clamped to 0 to 1.
const clamped = (s: number): number => Math.min(1, Math.max(0, s));

// The factor of the sizes a radial shading's `a` is computed from below which it is the rounding of those sizes: four units of 2^-52, for the rounding of the Coords as written, of their differences, of the squares and of their sum.
const TANGENT_ROUNDING = 4 * Number.EPSILON;

// The same for a point measured against circles that touch internally, wider for the matrices that map a pixel's centre to the point, whose products and inverse round too.
const POINT_ROUNDING = 64 * Number.EPSILON;

// ISO 32000-1:2008, 8.7.4.5.4: a point lies on the circle of centre (x0, y0) + s((x1, y1) − (x0, y0)) and radius r0 + s(r1 − r0) for the roots s of a quadratic; the point takes the largest root whose circle is drawn, its radius not negative and s from 0 to 1 or beyond an end that Extend extends, "the larger value of s" where two circles pass through it, clamped to 0 to 1, or is unpainted where none is drawn.
// Circles that touch internally, their centres as far apart as their radii differ, leave the quadratic no term in s², and one root: `a` is then 0, or only the rounding of Coords that are not exact binary fractions, and is taken as 0 while it is within that rounding.
// `b` is then 0 on the line they all touch, which none of them reaches but where they touch it, and is taken as 0 within its own rounding: dividing by that would give a circle too large for the numbers it is computed from to tell from the line. All of them pass through the point where they touch, so it takes the largest s, that of the end circle; circles that are all one paint nothing.
// `toDevice` maps shading space to the pixels, and the point is given beside the pixel position it was mapped from, whose size bounds its rounding.
const radialParameter = (
  [x0 = 0, y0 = 0, r0 = 0, x1 = 0, y1 = 0, r1 = 0]: ReadonlyArray<number>,
  [extend0, extend1]: readonly [boolean, boolean],
  toDevice: Matrix,
  fromDevice: Matrix,
): ((x: number, y: number, column: number, row: number) => number | undefined) => {
  const cx = x1 - x0;
  const cy = y1 - y0;
  const dr = r1 - r0;
  // |p − s c|² = (r0 + s dr)², that is a s² − 2 b s + c = 0.
  const a = cx * cx + cy * cy - dr * dr;
  const sizeX = Math.abs(x0) + Math.abs(x1);
  const sizeY = Math.abs(y0) + Math.abs(y1);
  const sizeR = Math.abs(r0) + Math.abs(r1);
  const rounding = TANGENT_ROUNDING * (Math.abs(cx) * sizeX + Math.abs(cy) * sizeY + Math.abs(dr) * sizeR);
  const tangent = Number.isFinite(a) && Math.abs(a) <= rounding;
  const drawn = (s: number): boolean => Number.isFinite(s) && r0 + s * dr >= 0 && (s < 0 ? extend0 : s > 1 ? extend1 : true);
  const originX = Math.abs(toDevice[4]);
  const originY = Math.abs(toDevice[5]);
  const [ia, ib, ic, id] = [Math.abs(fromDevice[0]), Math.abs(fromDevice[1]), Math.abs(fromDevice[2]), Math.abs(fromDevice[3])];
  return (x, y, column, row) => {
    const px = x - x0;
    const py = y - y0;
    const b = px * cx + py * cy + r0 * dr;
    const c = px * px + py * py - r0 * r0;
    if (tangent) {
      // The sizes px and py are the differences of.
      const reachX = ia * (Math.abs(column) + originX) + ic * (Math.abs(row) + originY) + Math.abs(x0);
      const reachY = ib * (Math.abs(column) + originX) + id * (Math.abs(row) + originY) + Math.abs(y0);
      const sizeB = Math.abs(cx) * reachX + Math.abs(px) * sizeX + Math.abs(cy) * reachY + Math.abs(py) * sizeY + Math.abs(r0) * sizeR;
      if (Math.abs(b) <= POINT_ROUNDING * sizeB) {
        return Math.abs(c) <= POINT_ROUNDING * (Math.abs(px) * reachX + Math.abs(py) * reachY + r0 * r0) && dr !== 0 && drawn(1) ? 1 : undefined;
      }
      const root = c / (2 * b);
      return drawn(root) ? clamped(root) : undefined;
    }
    const discriminant = b * b - a * c;
    if (!(discriminant >= 0)) {
      return undefined;
    }
    // The root whose numerator adds two values of one sign, and the other from the product c / a of the two, since b − √ of nearly equal values keeps only their rounding.
    const sum = b < 0 ? b - Math.sqrt(discriminant) : b + Math.sqrt(discriminant);
    const first = sum / a;
    const second = sum === 0 ? first : c / sum;
    const larger = Math.max(first, second);
    if (drawn(larger)) {
      return clamped(larger);
    }
    const smaller = Math.min(first, second);
    return drawn(smaller) ? clamped(smaller) : undefined;
  };
};

// The sRGB colour of a function-based shading at a point of its Domain, interpolated bilinearly between the four samples around it, or false outside the Domain.
const putGrid = ({ domain: [x0, x1, y0, y1], grid }: FunctionPlan, colours: Uint8Array, at: number, x: number, y: number): boolean => {
  const u = ((x - x0) / (x1 - x0)) * (GRID_SAMPLES - 1);
  const v = ((y - y0) / (y1 - y0)) * (GRID_SAMPLES - 1);
  // ISO 32000-1:2008, 8.7.4.5.2: the shading is defined only inside its Domain.
  if (!(u >= 0 && u <= GRID_SAMPLES - 1 && v >= 0 && v <= GRID_SAMPLES - 1)) {
    return false;
  }
  const column = Math.min(GRID_SAMPLES - 2, Math.floor(u));
  const row = Math.min(GRID_SAMPLES - 2, Math.floor(v));
  const fu = u - column;
  const fv = v - row;
  const corner = (row * GRID_SAMPLES + column) * 3;
  const above = corner + GRID_SAMPLES * 3;
  for (let channel = 0; channel < 3; channel++) {
    const bottom = (grid[corner + channel] ?? 0) * (1 - fu) + (grid[corner + 3 + channel] ?? 0) * fu;
    const top = (grid[above + channel] ?? 0) * (1 - fu) + (grid[above + 3 + channel] ?? 0) * fu;
    colours[at + channel] = Math.floor(bottom * (1 - fv) + top * fv + 0.5);
  }
  colours[at + 3] = 255;
  return true;
};

// Whether a point of shading space lies inside a BBox.
const inBox = (box: ShadingBox | undefined, x: number, y: number): boolean => box === undefined || (x >= box[0] && x <= box[2] && y >= box[1] && y <= box[3]);

/**
 * Writes the colours a shading paints over `band`, four bytes for each pixel, its sRGB and its own alpha, rows top to bottom, with `toDevice` mapping the shading's space to the band's pixels: each pixel is taken at its centre, mapped back to shading space, and is opaque where the shading paints it and transparent elsewhere.
 * Outside a BBox nothing is painted; where the shading itself paints nothing inside it, the Background is painted when there is one (ISO 32000-1:2008, 8.7.4.5.1, Table 78). A matrix that is singular, or whose inverse is not finite, paints nothing.
 * Types 1 to 3 charge SHADED_PIXEL_BYTES for each pixel of the band through `work`; a mesh charges a cell for each pixel of the band and what rasteriseMesh charges, which tallies in `whole` what drawing it over a larger box would.
 */
export const shadeBand = (
  plan: ShadingPlan,
  toDevice: Matrix,
  band: Bounds,
  colours: Uint8Array,
  options: ShadeOptions,
  work: MeshWork,
  whole?: WholeMesh,
): void => {
  colours.fill(0);
  const fromDevice = inverse(toDevice);
  if (fromDevice === undefined) {
    return;
  }
  const { background, box } = options;
  const width = band.right - band.left;
  if (plan.kind === 'mesh') {
    work.cells(width * (band.bottom - band.top));
    if (background !== undefined) {
      fillBackground(colours, band, fromDevice, background, box);
    }
    rasteriseMesh(plan, toDevice, band, colours, work, box === undefined ? undefined : { fromDevice, box }, whole);
    return;
  }
  work.charge(SHADED_PIXEL_BYTES * width * (band.bottom - band.top));
  // A function-based shading's Domain is mapped to shading space by its Matrix, so a pixel is mapped back to the Domain through both.
  const toDomain = plan.kind === 'function' ? inverse(multiply(plan.matrix, toDevice)) : undefined;
  if (plan.kind === 'function' && toDomain === undefined) {
    return;
  }
  const [a, b, c, d, e, f] = fromDevice;
  const [ma, mb, mc, md, me, mf] = toDomain ?? fromDevice;
  const parameter =
    plan.kind === 'axial'
      ? axialParameter(plan.coords, plan.extend)
      : plan.kind === 'radial'
        ? radialParameter(plan.coords, plan.extend, toDevice, fromDevice)
        : undefined;
  for (let y = band.top; y < band.bottom; y++) {
    const cy = y + 0.5;
    for (let x = band.left; x < band.right; x++) {
      const cx = x + 0.5;
      const sx = a * cx + c * cy + e;
      const sy = b * cx + d * cy + f;
      if (!inBox(box, sx, sy)) {
        continue;
      }
      const at = ((y - band.top) * width + x - band.left) * 4;
      let painted: boolean;
      if (parameter === undefined || plan.kind === 'function') {
        painted = plan.kind === 'function' && putGrid(plan, colours, at, ma * cx + mc * cy + me, mb * cx + md * cy + mf);
      } else {
        const s = parameter(sx, sy, cx, cy);
        painted = s !== undefined;
        if (s !== undefined) {
          putLine(colours, at, plan.line, s);
        }
      }
      if (!painted && background !== undefined) {
        put(colours, at, background[0], background[1], background[2]);
      }
    }
  }
};

// Paints the Background at every pixel of the band whose centre lies inside the BBox, before a mesh is drawn over it.
const fillBackground = (colours: Uint8Array, band: Bounds, [a, b, c, d, e, f]: Matrix, [red, green, blue]: ShadingSrgb, box: ShadingBox | undefined): void => {
  const width = band.right - band.left;
  for (let y = band.top; y < band.bottom; y++) {
    for (let x = band.left; x < band.right; x++) {
      const cx = x + 0.5;
      const cy = y + 0.5;
      if (inBox(box, a * cx + c * cy + e, b * cx + d * cy + f)) {
        put(colours, ((y - band.top) * width + x - band.left) * 4, red, green, blue);
      }
    }
  }
};
