import type { ColorTransform } from '../color/createColorTransform.ts';
import type { Lut8LabEncoding } from '../color/pcs.ts';
import type { IccProfile } from '../icc/iccProfile.ts';

import { deltaE2000 } from '../color/deltaE2000.ts';
import { labEvaluator } from '../color/profilePipeline.ts';
import { ParseError } from '../error/parseError.ts';
import { ResourceLimitError } from '../error/resourceLimitError.ts';
import { vectorLength } from '../number/vectorLength.ts';
import { chargeItems } from '../operation/itemWork.ts';

import { MeshBitReader } from './meshBits.ts';
import { MeshBitWriter, meshCeilingExceeded } from './meshBitWriter.ts';

const MAX_MESH_SUBDIVISION_DEPTH = 6;

interface Vertex {
  readonly x: number;
  readonly y: number;
  readonly rgb: ReadonlyArray<number>;
  readonly cmyk: ReadonlyArray<number>;
  readonly parameter?: { readonly u: number; readonly v: number; readonly surface: (u: number, v: number) => Vertex };
}

interface Point {
  readonly x: number;
  readonly y: number;
}

interface Patch {
  readonly points: ReadonlyArray<Point>;
  readonly colors: ReadonlyArray<ReadonlyArray<number>>;
}

/** The part of a patch between two values of each of its parameters. */
interface Quad {
  readonly u0: number;
  readonly v0: number;
  readonly u1: number;
  readonly v1: number;
}

interface VertexRecord {
  readonly vertex: Vertex;
  readonly flag: number;
}

type Triangle = readonly [Vertex, Vertex, Vertex];

/** The most bytes a refined mesh is written in, and the triangles that fit in them. */
interface Ceiling {
  readonly bytes: number;
  readonly triangles: number;
}

/** The control points of a cubic Bézier curve. */
type Curve = readonly [Point, Point, Point, Point];

/** The control points of a tensor-product patch or of a part of one: a curve along v for each of four control points along u. */
type Surface = readonly [Curve, Curve, Curve, Curve];

/** A triangle to refine, and whether the part of a patch it stands for could not be split until its shape is right. */
interface SourceTriangle {
  readonly triangle: Triangle;
  readonly misshapen: boolean;
}

export interface MeshSubdivisionOptions {
  readonly type: 4 | 5 | 6 | 7;
  readonly coordinateBits: number;
  readonly componentBits: number;
  readonly flagBits: number;
  readonly decode: ReadonlyArray<number>;
  readonly verticesPerRow?: number | undefined;
  readonly transform: Pick<ColorTransform, 'convert'>;
  readonly destination: IccProfile;
  /** How a lut8 tag of `destination` is read when interpolation errors are measured: the choice in the conversion's options, where undefined means `icc`. Required, so that no caller leaves the choice out. */
  readonly lut8LabEncoding: Lut8LabEncoding | undefined;
  readonly maxBytes: number;
}

export interface SubdividedMesh {
  readonly data: Uint8Array;
  readonly coordinateBits: number;
  readonly componentBits: number;
  readonly triangles: number;
  /** The triangles whose colour or shape is still off at the deepest split. */
  readonly cappedTriangles: number;
}

const component = (raw: number, bits: number, range: { low: number; high: number }): number => range.low + (raw / (2 ** bits - 1)) * (range.high - range.low);

// CWE-770: a mesh of a few bytes is refined into up to 4 MiB of triangles, each of which converts and compares colours, so each colour converted is charged as one value.
const converted = (transform: Pick<ColorTransform, 'convert'>, rgb: ReadonlyArray<number>): ReadonlyArray<number> => {
  chargeItems(1);
  const output = new Float64Array(4);
  transform.convert(Float64Array.from(rgb), output);
  return [...output];
};

const readVertex = (reader: MeshBitReader, options: MeshSubdivisionOptions): VertexRecord => {
  const flag = options.type === 4 ? reader.read(options.flagBits) % 4 : 0;
  const x = component(reader.read(options.coordinateBits), options.coordinateBits, { low: options.decode[0] ?? 0, high: options.decode[1] ?? 1 });
  const y = component(reader.read(options.coordinateBits), options.coordinateBits, { low: options.decode[2] ?? 0, high: options.decode[3] ?? 1 });
  const rgb = Array.from({ length: 3 }, (_, channel) =>
    component(reader.read(options.componentBits), options.componentBits, {
      low: options.decode[4 + channel * 2] ?? 0,
      high: options.decode[5 + channel * 2] ?? 1,
    }),
  );
  reader.alignByte();
  return { vertex: { x, y, rgb, cmyk: converted(options.transform, rgb) }, flag };
};

const pushTriangle = (triangles: Array<Triangle>, triangle: Triangle, ceiling: Ceiling): void => {
  if (triangles.length >= ceiling.triangles) {
    throw meshCeilingExceeded(ceiling.bytes);
  }
  triangles.push(triangle);
};

const latticeTriangles = (reader: MeshBitReader, options: MeshSubdivisionOptions, ceiling: Ceiling): ReadonlyArray<Triangle> => {
  const triangles: Array<Triangle> = [];
  const perRow = options.verticesPerRow;
  if (perRow === undefined || perRow < 2) {
    throw new ParseError('mesh VerticesPerRow is invalid', 0);
  }
  const vertices: Array<Vertex> = [];
  while (reader.remainingBits > 0) {
    vertices.push(readVertex(reader, options).vertex);
    if (vertices.length > ceiling.triangles + 2) {
      throw meshCeilingExceeded(ceiling.bytes);
    }
  }
  if (vertices.length < perRow * 2 || vertices.length % perRow !== 0) {
    throw new ParseError('lattice mesh rows are incomplete', 0);
  }
  const rows = vertices.length / perRow;
  for (let row = 0; row < rows - 1; row++) {
    for (let column = 0; column < perRow - 1; column++) {
      const a = vertices[row * perRow + column];
      const b = vertices[row * perRow + column + 1];
      const c = vertices[(row + 1) * perRow + column];
      const d = vertices[(row + 1) * perRow + column + 1];
      if (a === undefined || b === undefined || c === undefined || d === undefined) {
        throw new ParseError('lattice mesh vertex is missing', 0);
      }
      // ISO 32000-1:2008, 8.7.4.5.6: each lattice cell uses these two vertex triplets.
      pushTriangle(triangles, [a, b, c], ceiling);
      pushTriangle(triangles, [b, c, d], ceiling);
    }
  }
  return triangles;
};

const freeTriangles = (reader: MeshBitReader, options: MeshSubdivisionOptions, ceiling: Ceiling): ReadonlyArray<Triangle> => {
  const triangles: Array<Triangle> = [];
  let pending: Array<Vertex> = [];
  let previous: Triangle | undefined;
  while (reader.remainingBits > 0) {
    const { vertex, flag } = readVertex(reader, options);
    if (flag > 2) {
      throw new ParseError('Type 4 mesh edge flag is invalid', 0);
    }
    if (pending.length > 0 || previous === undefined || flag === 0) {
      pending.push(vertex);
      if (pending.length === 3) {
        previous = [pending[0] ?? vertex, pending[1] ?? vertex, pending[2] ?? vertex];
        pushTriangle(triangles, previous, ceiling);
        pending = [];
      }
      continue;
    }
    previous = flag === 1 ? [previous[1], previous[2], vertex] : [previous[0], previous[2], vertex];
    pushTriangle(triangles, previous, ceiling);
  }
  if (pending.length > 0 || triangles.length === 0) {
    throw new ParseError('free-form mesh has incomplete triangles', 0);
  }
  return triangles;
};

const point = (reader: MeshBitReader, options: MeshSubdivisionOptions): Point => ({
  x: component(reader.read(options.coordinateBits), options.coordinateBits, { low: options.decode[0] ?? 0, high: options.decode[1] ?? 1 }),
  y: component(reader.read(options.coordinateBits), options.coordinateBits, { low: options.decode[2] ?? 0, high: options.decode[3] ?? 1 }),
});

const patchColor = (reader: MeshBitReader, options: MeshSubdivisionOptions): ReadonlyArray<number> =>
  Array.from({ length: 3 }, (_, channel) =>
    component(reader.read(options.componentBits), options.componentBits, {
      low: options.decode[4 + channel * 2] ?? 0,
      high: options.decode[5 + channel * 2] ?? 1,
    }),
  );

const sharedEdge = (patch: Patch, flag: number): ReadonlyArray<Point> => {
  const start = flag * 3;
  return Array.from({ length: 4 }, (_, index) => patch.points[(start + index) % 12] ?? { x: 0, y: 0 });
};

const sharedColors = (patch: Patch, flag: number): ReadonlyArray<ReadonlyArray<number>> => {
  const first = flag;
  return [patch.colors[first] ?? [], patch.colors[(first + 1) % 4] ?? []];
};

const interior = (points: ReadonlyArray<Point>, index: number): Point => {
  const at = (entry: number): Point => points[entry] ?? { x: 0, y: 0 };
  const allTerms = [
    [
      [-4, 0],
      [6, 1],
      [6, 11],
      [-2, 3],
      [-2, 9],
      [3, 8],
      [3, 4],
      [-1, 6],
    ],
    [
      [-4, 3],
      [6, 2],
      [6, 4],
      [-2, 0],
      [-2, 6],
      [3, 7],
      [3, 11],
      [-1, 9],
    ],
    [
      [-4, 9],
      [6, 8],
      [6, 10],
      [-2, 6],
      [-2, 0],
      [3, 1],
      [3, 5],
      [-1, 3],
    ],
    [
      [-4, 6],
      [6, 7],
      [6, 5],
      [-2, 9],
      [-2, 3],
      [3, 2],
      [3, 10],
      [-1, 0],
    ],
  ];
  const terms = allTerms[index] ?? [];
  return {
    x: terms.reduce((sum, [weight, entry]) => sum + (weight ?? 0) * at(entry ?? 0).x, 0) / 9,
    y: terms.reduce((sum, [weight, entry]) => sum + (weight ?? 0) * at(entry ?? 0).y, 0) / 9,
  };
};

const tensorSurface = (patch: Patch, type: 6 | 7): Surface => {
  const { points } = patch;
  const at = (index: number): Point => points[index] ?? { x: 0, y: 0 };
  // ISO 32000-1:2008, 8.7.4.5.8: Type 6 interior points are fixed by its twelve boundary points.
  return [
    [at(0), at(1), at(2), at(3)],
    [at(11), type === 6 ? interior(points, 0) : at(12), type === 6 ? interior(points, 1) : at(13), at(4)],
    [at(10), type === 6 ? interior(points, 2) : at(15), type === 6 ? interior(points, 3) : at(14), at(5)],
    [at(9), at(8), at(7), at(6)],
  ];
};

const bernstein = (value: number): ReadonlyArray<number> => {
  const rest = 1 - value;
  return [rest * rest * rest, 3 * value * (rest * rest), 3 * value * value * rest, value * value * value];
};

const distance = (actual: Point, x: number, y: number): number => vectorLength(actual.x - x, actual.y - y);

const between = (a: Point, b: Point): Point => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });

/** The two halves of a curve, by de Casteljau's construction. */
const curveHalves = ([a, b, c, d]: Curve): readonly [Curve, Curve] => {
  const [ab, bc, cd] = [between(a, b), between(b, c), between(c, d)];
  const [abc, bcd] = [between(ab, bc), between(bc, cd)];
  const middle = between(abc, bcd);
  return [
    [a, ab, abc, middle],
    [middle, bcd, cd, d],
  ];
};

const transposed = ([a, b, c, d]: Surface): Surface => [
  [a[0], b[0], c[0], d[0]],
  [a[1], b[1], c[1], d[1]],
  [a[2], b[2], c[2], d[2]],
  [a[3], b[3], c[3], d[3]],
];

const halvesAlongV = ([a, b, c, d]: Surface): readonly [Surface, Surface] => {
  const [[a0, a1], [b0, b1], [c0, c1], [d0, d1]] = [curveHalves(a), curveHalves(b), curveHalves(c), curveHalves(d)];
  return [
    [a0, b0, c0, d0],
    [a1, b1, c1, d1],
  ];
};

/** The four parts of a surface halved along both parameters: those of the lower and of the higher half of u, each by increasing v. */
const surfaceQuarters = (surface: Surface): readonly [Surface, Surface, Surface, Surface] => {
  const [low, high] = halvesAlongV(transposed(surface));
  return [...halvesAlongV(transposed(low)), ...halvesAlongV(transposed(high))];
};

const segmentDistance = (place: Point, start: Point, end: Point): number => {
  const x = end.x - start.x;
  const y = end.y - start.y;
  const squared = x * x + y * y;
  const along = squared === 0 ? 0 : Math.min(1, Math.max(0, ((place.x - start.x) * x + (place.y - start.y) * y) / squared));
  return distance(place, start.x + along * x, start.y + along * y);
};

/** How far `place` is outside a triangle. */
const triangleDistance = (place: Point, [a, b, c]: readonly [Point, Point, Point]): number => {
  const sides = [
    [a, b],
    [b, c],
    [c, a],
  ] as const;
  const turns = sides.map(([start, end]) => (end.x - start.x) * (place.y - start.y) - (end.y - start.y) * (place.x - start.x));
  if (turns.every(turn => turn > 0) || turns.every(turn => turn < 0)) {
    return 0;
  }
  return Math.min(...sides.map(([start, end]) => segmentDistance(place, start, end)));
};

/** How far the surface of straight lines between the corners at the lowest and the highest u and v of a part of a patch is from the triangles `a`, `b`, `c` and `b`, `c`, `d`. */
const concaveError = (a: Point, b: Point, c: Point, d: Point): number => {
  const cross = (p: Point, q: Point, r: Point): number => (q.x - p.x) * (r.y - q.y) - (q.y - p.y) * (r.x - q.x);
  const turns = [cross(a, b, d), cross(b, d, c), cross(d, c, a), cross(c, a, b)];
  // What rounding makes of corners in a straight line is no turn.
  const diagonal = Math.max(distance(a, d.x, d.y), distance(b, c.x, c.y));
  const straight = 1e-9 * diagonal * diagonal;
  // The triangles fill a convex quadrilateral as the surface does. In another one they cover a corner that the surface leaves out, or leave out the fold beside it, by no more than the way from the middle of the surface to that of their common side.
  return turns.some(turn => turn > straight) && turns.some(turn => turn < -straight)
    ? distance(between(b, c), (a.x + b.x + c.x + d.x) / 4, (a.y + b.y + c.y + d.y) / 4)
    : 0;
};

/** How far the part of a patch in `surface`, whose `quarters` are given, can be from the two triangles between its corners. */
const shapeError = (surface: Surface, [lowest, , , highest]: readonly [Surface, Surface, Surface, Surface]): number => {
  const across = transposed(surface);
  const [[a, , , c], , , [b, , , d]] = surface;
  // The middles of the part and of its sides, whose colours are those of the middles of the straight ones.
  const middles = Math.max(
    distance(lowest[3][3], (a.x + b.x + c.x + d.x) / 4, (a.y + b.y + c.y + d.y) / 4),
    distance(lowest[3][0], (a.x + b.x) / 2, (a.y + b.y) / 2),
    distance(highest[0][3], (c.x + d.x) / 2, (c.y + d.y) / 2),
    distance(lowest[0][3], (a.x + c.x) / 2, (a.y + c.y) / 2),
    distance(highest[3][0], (b.x + d.x) / 2, (b.y + d.y) / 2),
  );
  // The middle of a side that is an S is on its straight line, so the control points bound how far the rest is: a point of the surface is their weighted mean, in which the two between the ends of a side weigh 3/4 at most, and the four inside 9/16 at most, beside which those of the sides weigh 3/8 at most.
  const sides = Math.max(
    ...[surface[0], surface[3], across[0], across[3]].flatMap(([start, p, q, end]) => [segmentDistance(p, start, end), segmentDistance(q, start, end)]),
  );
  const inside = Math.max(
    ...[surface[1][1], surface[1][2], surface[2][1], surface[2][2]].map(place =>
      Math.min(triangleDistance(place, [a, b, c]), triangleDistance(place, [b, c, d])),
    ),
  );
  return Math.max(middles, 0.75 * sides, 0.5625 * inside + 0.375 * sides) + concaveError(a, b, c, d);
};

/**
 * How far the triangles of the patches of a mesh can be from their shape: 0.1 units, a tenth of a point where the mesh is painted as large as it is given.
 * Because cm or the Matrix of a pattern can paint a mesh at any scale (ISO 32000-1:2008, 8.7.4.5.1), it is no more than a thousandth and no less than a ten-thousandth of the larger side of the box of the control points.
 */
const shapeTolerance = (meshPatches: ReadonlyArray<Patch>): number => {
  let [left, bottom, right, top] = [Infinity, Infinity, -Infinity, -Infinity];
  for (const { points } of meshPatches) {
    for (const { x, y } of points) {
      left = Math.min(left, x);
      right = Math.max(right, x);
      bottom = Math.min(bottom, y);
      top = Math.max(top, y);
    }
  }
  const extent = Math.max(right - left, top - bottom);
  // What rounding makes of the shape of a patch in one point is no error.
  return extent === 0 ? Infinity : Math.max(Math.min(0.1, extent / 1000), extent / 10_000);
};

/** Takes points to coordinates in which those it is made from spread by one in every direction, so that distances there do not depend on how cm or the Matrix of a pattern stretches or slants the coordinates it takes them from (ISO 32000-1:2008, 8.7.4.5.1). */
type Evening = (place: Point) => Point;

/** The most, in such coordinates, that two places may be apart to count as one: about a thousandth of the extent of the points in the direction from one to the other. */
const EVENED_TOLERANCE = 1 / 250;

interface Spread {
  readonly mean: Point;
  /** The variances of x and y and their covariance. */
  readonly xx: number;
  readonly xy: number;
  readonly yy: number;
}

const spreadOf = (points: ReadonlyArray<Point>): Spread => {
  const average = (value: (place: Point) => number): number => points.reduce((sum, place) => sum + value(place), 0) / points.length;
  const mean = { x: average(({ x }) => x), y: average(({ y }) => y) };
  return {
    mean,
    xx: average(({ x }) => (x - mean.x) * (x - mean.x)),
    xy: average(({ x, y }) => (x - mean.x) * (y - mean.y)),
    yy: average(({ y }) => (y - mean.y) * (y - mean.y)),
  };
};

/** The evening of points with the spread `spread`, or undefined for points in a line, which take no area at any scale. */
const evening = ({ mean, xx, xy, yy }: Spread): Evening | undefined => {
  const slant = xx === 0 ? 0 : xy / xx;
  const rest = yy - slant * xy;
  // What rounding leaves of points in a line is no spread.
  if (xx === 0 || rest <= 1e-12 * yy) {
    return undefined;
  }
  const [across, along] = [Math.sqrt(xx), Math.sqrt(rest)];
  return ({ x, y }) => ({ x: (x - mean.x) / across, y: (y - mean.y - slant * (x - mean.x)) / along });
};

const evenedSurface = ([a, b, c, d]: Surface, evened: Evening): Surface => {
  const curve = ([p, q, r, s]: Curve): Curve => [evened(p), evened(q), evened(r), evened(s)];
  return [curve(a), curve(b), curve(c), curve(d)];
};

/** How the shapes of the patches of a mesh are measured. */
interface ShapeMeasure {
  readonly tolerance: number;
  /** For a mesh so narrow in some direction that `tolerance` is much of its extent there, the coordinates in which its patches are measured too. */
  readonly evened: Evening | undefined;
}

const shapeMeasure = (meshPatches: ReadonlyArray<Patch>): ShapeMeasure => {
  const tolerance = shapeTolerance(meshPatches);
  const spread = spreadOf(meshPatches.flatMap(({ points }) => points));
  // The variance in the direction in which it is least.
  const least = (spread.xx + spread.yy) / 2 - vectorLength((spread.xx - spread.yy) / 2, spread.xy);
  return { tolerance, evened: Math.sqrt(Math.max(0, least)) * EVENED_TOLERANCE < tolerance ? evening(spread) : undefined };
};

type LabOf = (cmyk: ReadonlyArray<number>) => ReadonlyArray<number>;

interface PatchOptions {
  readonly lab: LabOf;
  readonly shape: ShapeMeasure;
  /** Whether a part of a patch is split until its colours lie in place and its shape is right in every direction, or only until its shape is within `tolerance`, and then counted as still off. */
  readonly splitsFully: boolean;
}

type Colored = Pick<Vertex, 'x' | 'y' | 'cmyk'>;

/** The components at `place` of the plane that the colours of a triangle at its corners lie in, or undefined for a triangle without an area. */
const planeColor = ([a, b, c]: readonly [Colored, Colored, Colored], place: Point): ReadonlyArray<number> | undefined => {
  const [abX, abY, acX, acY] = [b.x - a.x, b.y - a.y, c.x - a.x, c.y - a.y];
  const area = abX * acY - abY * acX;
  // What rounding makes of three points in a line is no area.
  if (Math.abs(area) <= 1e-9 * (abX * abX + abY * abY + acX * acX + acY * acY)) {
    return undefined;
  }
  const [x, y] = [place.x - a.x, place.y - a.y];
  const alongB = (x * acY - y * acX) / area;
  const alongC = (abX * y - abY * x) / area;
  return a.cmyk.map((value, index) => value + alongB * ((b.cmyk[index] ?? 0) - value) + alongC * ((c.cmyk[index] ?? 0) - value));
};

/** The most, in ΔE2000, that the colours of the two triangles of a part of a patch may be off for where they lie, half of what the colours of a triangle may be off in all. */
const PLACE_TOLERANCE = 0.25;

/** Where the colours of a triangle are compared with those of the patch, as parts of the way from its first corner to its second and to its third: at the middle of the side that it shares, where bilinear places part most from linear ones, and at the quarters, which control points unevenly spaced along a side move while they leave its middle. */
const COMPARED = [
  [0.5, 0.5],
  [0.25, 0.25],
  [0.25, 0.75],
  [0.75, 0.25],
] as const;

/**
 * Whether the colours of the triangles `a`, `b`, `c` and `d`, `c`, `b` lie too far from where the patch has them, which `place` gives for parts of the way from `a` to `b` and to `c`, in coordinates in which the patch spreads evenly.
 * ISO 32000-1:2008, 8.7.4.5.7: the colour of a patch is bilinear in its parameters, while its place is linear in them, as that of a triangle is, only between parallel sides whose control points are at their thirds.
 */
const isMisplaced = ([a, b, c, d]: readonly [Colored, Colored, Colored, Colored], place: (u: number, v: number) => Point, lab: LabOf): boolean =>
  // One colour is in place everywhere.
  [b, c, d].some(({ cmyk }) => cmyk.some((value, index) => value !== a.cmyk[index])) &&
  COMPARED.some(([u, v]) => {
    const linear = (from: number, to: number, other: number): number => from + u * (to - from) + v * (other - from);
    return [
      { triangle: [a, b, c] as const, found: place(u, v) },
      { triangle: [d, c, b] as const, found: place(1 - u, 1 - v) },
    ].some(({ triangle, found }) => {
      const [origin, second, third] = triangle;
      // Beside a fold of the patch its parts have hardly an area, so their colours stay out of place for their size however small that is.
      if (distance(found, linear(origin.x, second.x, third.x), linear(origin.y, second.y, third.y)) <= EVENED_TOLERANCE) {
        return false;
      }
      const expected = origin.cmyk.map((value, index) => linear(value, second.cmyk[index] ?? 0, third.cmyk[index] ?? 0));
      const painted = planeColor(triangle, found);
      return painted !== undefined && deltaE2000(lab(expected), lab(painted)) > PLACE_TOLERANCE;
    });
  });

const patchTriangles = (
  patch: Patch,
  { type, transform }: Pick<MeshSubdivisionOptions, 'type' | 'transform'>,
  { shape, lab, splitsFully }: PatchOptions,
): ReadonlyArray<SourceTriangle> => {
  const whole = tensorSurface(patch, type === 6 ? 6 : 7);
  const position = (u: number, v: number): Point => {
    const bu = bernstein(u);
    const bv = bernstein(v);
    let x = 0;
    let y = 0;
    for (const [i, curve] of whole.entries()) {
      for (const [j, controlPoint] of curve.entries()) {
        const weight = (bu[i] ?? 0) * (bv[j] ?? 0);
        x += weight * controlPoint.x;
        y += weight * controlPoint.y;
      }
    }
    return { x, y };
  };
  const sample = (u: number, v: number): Vertex => {
    const c00 = patch.colors[0] ?? [];
    const c03 = patch.colors[1] ?? [];
    const c33 = patch.colors[2] ?? [];
    const c30 = patch.colors[3] ?? [];
    const rgb = Array.from(
      { length: 3 },
      (_, channel) =>
        (1 - u) * (1 - v) * (c00[channel] ?? 0) + (1 - u) * v * (c03[channel] ?? 0) + u * v * (c33[channel] ?? 0) + u * (1 - v) * (c30[channel] ?? 0),
    );
    return { ...position(u, v), rgb, cmyk: converted(transform, rgb), parameter: { u, v, surface: sample } };
  };
  const quads: Array<Quad & { readonly corners: readonly [Vertex, Vertex, Vertex, Vertex]; readonly misshapen: boolean }> = [];
  const evened = evening(spreadOf(patch.points));
  const isMisplacedIn = ({ u0, v0, u1, v1 }: Quad, corners: readonly [Vertex, Vertex, Vertex, Vertex]): boolean => {
    if (evened === undefined) {
      return false;
    }
    const at = (vertex: Vertex): Colored => ({ ...evened(vertex), cmyk: vertex.cmyk });
    const [a, b, c, d] = corners;
    return isMisplaced([at(a), at(b), at(c), at(d)], (u, v) => evened(position(u0 + u * (u1 - u0), v0 + v * (v1 - v0))), lab);
  };
  const isNarrowlyCurved = (surface: Surface): boolean => {
    const measured = shape.evened === undefined ? undefined : evenedSurface(surface, shape.evened);
    return measured !== undefined && shapeError(measured, surfaceQuarters(measured)) > EVENED_TOLERANCE;
  };
  const refine = (quad: Quad, surface: Surface, depth: number): void => {
    const { u0, v0, u1, v1 } = quad;
    // Halving a quad and measuring its shape take about as long as converting a colour.
    chargeItems(1);
    const quarters = surfaceQuarters(surface);
    const coarse = shapeError(surface, quarters) > shape.tolerance;
    const curved = coarse || isNarrowlyCurved(surface);
    const splits = depth < MAX_MESH_SUBDIVISION_DEPTH;
    const corners = splits && (splitsFully ? curved : coarse) ? undefined : ([sample(u0, v0), sample(u1, v0), sample(u0, v1), sample(u1, v1)] as const);
    const misplaced = corners !== undefined && isMisplacedIn(quad, corners);
    if (corners === undefined || (misplaced && splits && splitsFully)) {
      const um = (u0 + u1) / 2;
      const vm = (v0 + v1) / 2;
      const [lowLow, lowHigh, highLow, highHigh] = quarters;
      refine({ u0, v0, u1: um, v1: vm }, lowLow, depth + 1);
      refine({ u0: um, v0, u1, v1: vm }, highLow, depth + 1);
      refine({ u0, v0: vm, u1: um, v1 }, lowHigh, depth + 1);
      refine({ u0: um, v0: vm, u1, v1 }, highHigh, depth + 1);
      return;
    }
    quads.push({ ...quad, corners, misshapen: curved || misplaced });
  };
  refine({ u0: 0, v0: 0, u1: 1, v1: 1 }, whole, 0);
  // ISO 32000-1:2008, 8.7.4.5.7: of the points of a folded patch that share a place, the one with the largest v is painted, and of those with that v the one with the largest u.
  return quads
    .toSorted((left, right) => left.v0 - right.v0 || left.u0 - right.u0)
    .flatMap(({ corners: [a, b, c, d], misshapen }): ReadonlyArray<SourceTriangle> => [
      { triangle: [a, b, c], misshapen },
      { triangle: [b, c, d], misshapen },
    ]);
};

const readPatches = (reader: MeshBitReader, options: MeshSubdivisionOptions, ceiling: Ceiling): ReadonlyArray<Patch> => {
  const read: Array<Patch> = [];
  let previous: Patch | undefined;
  while (reader.remainingBits > 0) {
    const flag = reader.read(options.flagBits) % 4;
    if (previous === undefined && flag !== 0) {
      throw new ParseError('the first mesh patch must start a new patch', 0);
    }
    const points: Array<Point> = previous === undefined || flag === 0 ? [] : [...sharedEdge(previous, flag)];
    const count = options.type === 6 ? 12 : 16;
    while (points.length < count) {
      points.push(point(reader, options));
    }
    const colors: Array<ReadonlyArray<number>> = previous === undefined || flag === 0 ? [] : [...sharedColors(previous, flag)];
    while (colors.length < 4) {
      colors.push(patchColor(reader, options));
    }
    reader.alignByte();
    previous = { points, colors };
    // Each patch becomes two triangles or more.
    if ((read.length + 1) * 2 > ceiling.triangles) {
      throw meshCeilingExceeded(ceiling.bytes);
    }
    read.push(previous);
  }
  if (previous === undefined) {
    throw new ParseError('patch mesh is empty', 0);
  }
  return read;
};

const trianglesOf = (
  data: Uint8Array,
  options: MeshSubdivisionOptions,
  { ceiling, ...splitting }: { readonly ceiling: Ceiling } & Omit<PatchOptions, 'shape'>,
): ReadonlyArray<SourceTriangle> => {
  const reader = new MeshBitReader(data);
  if (options.type === 4 || options.type === 5) {
    const read = options.type === 4 ? freeTriangles : latticeTriangles;
    return read(reader, options, ceiling).map(triangle => ({ triangle, misshapen: false }));
  }
  const patches = readPatches(reader, options, ceiling);
  const shape = shapeMeasure(patches);
  const triangles: Array<SourceTriangle> = [];
  for (const patch of patches) {
    const refined = patchTriangles(patch, options, { shape, ...splitting });
    if (triangles.length + refined.length > ceiling.triangles) {
      throw meshCeilingExceeded(ceiling.bytes);
    }
    triangles.push(...refined);
  }
  return triangles;
};

const midpoint = (a: Vertex, b: Vertex, transform: Pick<ColorTransform, 'convert'>): Vertex => {
  const pa = a.parameter;
  const pb = b.parameter;
  if (pa !== undefined && pb !== undefined && pa.surface === pb.surface) {
    return pa.surface((pa.u + pb.u) / 2, (pa.v + pb.v) / 2);
  }
  const rgb = a.rgb.map((value, index) => (value + (b.rgb[index] ?? 0)) / 2);
  return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2, rgb, cmyk: converted(transform, rgb) };
};

const centroid = (triangle: Triangle, transform: Pick<ColorTransform, 'convert'>): Vertex => {
  const [a, b, c] = triangle;
  const pa = a.parameter;
  const pb = b.parameter;
  const pc = c.parameter;
  if (pa !== undefined && pb !== undefined && pc !== undefined && pa.surface === pb.surface && pa.surface === pc.surface) {
    return pa.surface((pa.u + pb.u + pc.u) / 3, (pa.v + pb.v + pc.v) / 3);
  }
  const rgb = a.rgb.map((value, index) => (value + (b.rgb[index] ?? 0) + (c.rgb[index] ?? 0)) / 3);
  return { x: (a.x + b.x + c.x) / 3, y: (a.y + b.y + c.y) / 3, rgb, cmyk: converted(transform, rgb) };
};

const edgeError = (a: Vertex, b: Vertex, config: { exact: Vertex; lab: LabOf }): number => {
  const interpolated = a.cmyk.map((value, index) => (value + (b.cmyk[index] ?? 0)) / 2);
  return deltaE2000(config.lab(config.exact.cmyk), config.lab(interpolated));
};

const encodeCoordinate = (value: number, bits: number, range: { low: number; high: number }): number => {
  if (range.high === range.low) {
    return 0;
  }
  const fraction = (value - range.low) / (range.high - range.low);
  return Math.round(Math.min(1, Math.max(0, fraction)) * (2 ** bits - 1));
};

const refinedMesh = (data: Uint8Array, options: MeshSubdivisionOptions, splitsFully: boolean): SubdividedMesh => {
  const coordinateBits = Math.max(options.coordinateBits, 16);
  const componentBits = Math.max(options.componentBits, 8);
  const writer = new MeshBitWriter(options.maxBytes);
  const lab = labEvaluator(options.destination, 'relativeColorimetric', options.lut8LabEncoding ?? 'icc');
  const recordBytes = Math.ceil((8 + 2 * coordinateBits + 4 * componentBits) / 8);
  const ceiling: Ceiling = { triangles: Math.floor(options.maxBytes / (recordBytes * 3)), bytes: options.maxBytes };
  let outputBytes = 0;
  let triangleCount = 0;
  let cappedTriangles = 0;
  const emit = (triangle: Triangle): void => {
    outputBytes += recordBytes * 3;
    if (outputBytes > options.maxBytes) {
      throw meshCeilingExceeded(options.maxBytes);
    }
    for (const vertex of triangle) {
      writer.write(8, 0);
      writer.write(coordinateBits, encodeCoordinate(vertex.x, coordinateBits, { low: options.decode[0] ?? 0, high: options.decode[1] ?? 1 }));
      writer.write(coordinateBits, encodeCoordinate(vertex.y, coordinateBits, { low: options.decode[2] ?? 0, high: options.decode[3] ?? 1 }));
      for (const value of vertex.cmyk) {
        const clipped = Math.min(1, Math.max(0, value));
        writer.write(componentBits, Math.round(clipped * (2 ** componentBits - 1)));
      }
      writer.alignByte();
    }
    triangleCount++;
  };
  // ISO 32000-1:2008, 8.7.4.5.5: a later triangle is painted over an earlier one, so the next one to write is kept last.
  const pending = trianglesOf(data, options, { ceiling, lab, splitsFully })
    .map(source => ({ ...source, depth: 0 }))
    .toReversed();
  for (let current = pending.pop(); current !== undefined; current = pending.pop()) {
    const { triangle, misshapen, depth } = current;
    const [a, b, c] = triangle;
    const ab = midpoint(a, b, options.transform);
    const bc = midpoint(b, c, options.transform);
    const ca = midpoint(c, a, options.transform);
    const exactCentroid = centroid(triangle, options.transform);
    const interpolatedCentroid = a.cmyk.map((value, index) => (value + (b.cmyk[index] ?? 0) + (c.cmyk[index] ?? 0)) / 3);
    const error = Math.max(
      edgeError(a, b, { exact: ab, lab }),
      edgeError(b, c, { exact: bc, lab }),
      edgeError(c, a, { exact: ca, lab }),
      deltaE2000(lab(exactCentroid.cmyk), lab(interpolatedCentroid)),
    );
    if (error > 0.5 && depth < MAX_MESH_SUBDIVISION_DEPTH) {
      if ((pending.length + 4 + triangleCount) * recordBytes * 3 > options.maxBytes) {
        throw meshCeilingExceeded(options.maxBytes);
      }
      pending.push(
        { triangle: [ca, bc, c], misshapen, depth: depth + 1 },
        { triangle: [ab, bc, ca], misshapen, depth: depth + 1 },
        { triangle: [ab, b, bc], misshapen, depth: depth + 1 },
        { triangle: [a, ab, ca], misshapen, depth: depth + 1 },
      );
    } else {
      if (error > 0.5 || misshapen) {
        cappedTriangles++;
      }
      emit(triangle);
    }
  }
  return { data: writer.finish(), coordinateBits, componentBits, triangles: triangleCount, cappedTriangles };
};

/**
 * Refines each source triangle, in the order they are painted in, until converting its RGB edge midpoints agrees with interpolation of the CMYK vertices.
 * The patches of a mesh are split until their colours lie in place and their shape is right in a direction in which the mesh is narrow too, unless that takes more than `maxBytes`, where the triangles still off for either are counted among those capped.
 */
export const subdivideMesh = (data: Uint8Array, options: MeshSubdivisionOptions): SubdividedMesh => {
  try {
    return refinedMesh(data, options, true);
  } catch (error: unknown) {
    if (!(error instanceof ResourceLimitError) || error.reason !== 'mesh-working-bytes' || options.type < 6) {
      throw error;
    }
    return refinedMesh(data, options, false);
  }
};
