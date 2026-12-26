import type { ColorTransform } from '../color/createColorTransform.ts';
import type { IccProfile } from '../icc/iccProfile.ts';

import { deltaE2000 } from '../color/deltaE2000.ts';
import { xyzToLab } from '../color/pcs.ts';
import { sourceEvaluator } from '../color/profilePipeline.ts';
import { ParseError } from '../error/parseError.ts';
import { ResourceLimitError } from '../error/resourceLimitError.ts';
import { vectorLength } from '../number/vectorLength.ts';
import { chargeItems } from '../operation/itemWork.ts';

import { MeshBitReader } from './meshBits.ts';
import { MeshBitWriter } from './meshBitWriter.ts';

export const MAX_MESH_SUBDIVISION_DEPTH = 6;
export const MAX_MESH_OUTPUT_BYTES: number = 4 * 1024 * 1024;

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

const pushTriangle = (triangles: Array<Triangle>, triangle: Triangle, maxTriangles: number): void => {
  if (triangles.length >= maxTriangles) {
    throw new ResourceLimitError('mesh-working-bytes', 'mesh subdivision exceeds maxMeshOutputBytes');
  }
  triangles.push(triangle);
};

const latticeTriangles = (reader: MeshBitReader, options: MeshSubdivisionOptions, maxTriangles: number): ReadonlyArray<Triangle> => {
  const triangles: Array<Triangle> = [];
  const perRow = options.verticesPerRow;
  if (perRow === undefined || perRow < 2) {
    throw new ParseError('mesh VerticesPerRow is invalid', 0);
  }
  const vertices: Array<Vertex> = [];
  while (reader.remainingBits > 0) {
    vertices.push(readVertex(reader, options).vertex);
    if (vertices.length > maxTriangles + 2) {
      throw new ResourceLimitError('mesh-working-bytes', 'mesh subdivision exceeds maxMeshOutputBytes');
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
      pushTriangle(triangles, [a, b, c], maxTriangles);
      pushTriangle(triangles, [b, c, d], maxTriangles);
    }
  }
  return triangles;
};

const freeTriangles = (reader: MeshBitReader, options: MeshSubdivisionOptions, maxTriangles: number): ReadonlyArray<Triangle> => {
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
        pushTriangle(triangles, previous, maxTriangles);
        pending = [];
      }
      continue;
    }
    previous = flag === 1 ? [previous[1], previous[2], vertex] : [previous[0], previous[2], vertex];
    pushTriangle(triangles, previous, maxTriangles);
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

const tensorPoints = (patch: Patch, type: 6 | 7): ReadonlyArray<Point> => {
  const { points } = patch;
  const at = (index: number): Point => points[index] ?? { x: 0, y: 0 };
  // ISO 32000-1:2008, 8.7.4.5.8: Type 6 interior points are fixed by its twelve boundary points.
  return [
    at(0),
    at(1),
    at(2),
    at(3),
    at(11),
    type === 6 ? interior(points, 0) : at(12),
    type === 6 ? interior(points, 1) : at(13),
    at(4),
    at(10),
    type === 6 ? interior(points, 2) : at(15),
    type === 6 ? interior(points, 3) : at(14),
    at(5),
    at(9),
    at(8),
    at(7),
    at(6),
  ];
};

const bernstein = (value: number): ReadonlyArray<number> => {
  const rest = 1 - value;
  return [rest * rest * rest, 3 * value * rest * rest, 3 * value * value * rest, value * value * value];
};

const distance = (actual: Point, x: number, y: number): number => vectorLength(actual.x - x, actual.y - y);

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

const patchTriangles = (
  patch: Patch,
  { type, transform }: Pick<MeshSubdivisionOptions, 'type' | 'transform'>,
  tolerance: number,
): ReadonlyArray<SourceTriangle> => {
  const control = tensorPoints(patch, type === 6 ? 6 : 7);
  const position = (u: number, v: number): Point => {
    const bu = bernstein(u);
    const bv = bernstein(v);
    let x = 0;
    let y = 0;
    for (let i = 0; i < 4; i++) {
      for (let j = 0; j < 4; j++) {
        const weight = (bu[i] ?? 0) * (bv[j] ?? 0);
        const controlPoint = control[i * 4 + j];
        x += weight * (controlPoint?.x ?? 0);
        y += weight * (controlPoint?.y ?? 0);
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
  const quads: Array<Quad & { readonly misshapen: boolean }> = [];
  const refine = (quad: Quad, depth: number): void => {
    const { u0, v0, u1, v1 } = quad;
    // The nine positions of a quad take about as long as converting a colour.
    chargeItems(1);
    const a = position(u0, v0);
    const b = position(u1, v0);
    const c = position(u0, v1);
    const d = position(u1, v1);
    const um = (u0 + u1) / 2;
    const vm = (v0 + v1) / 2;
    const center = position(um, vm);
    const geometryError = Math.max(
      distance(center, (a.x + b.x + c.x + d.x) / 4, (a.y + b.y + c.y + d.y) / 4),
      distance(position(um, v0), (a.x + b.x) / 2, (a.y + b.y) / 2),
      distance(position(um, v1), (c.x + d.x) / 2, (c.y + d.y) / 2),
      distance(position(u0, vm), (a.x + c.x) / 2, (a.y + c.y) / 2),
      distance(position(u1, vm), (b.x + d.x) / 2, (b.y + d.y) / 2),
    );
    const misshapen = geometryError > tolerance;
    if (misshapen && depth < MAX_MESH_SUBDIVISION_DEPTH) {
      refine({ u0, v0, u1: um, v1: vm }, depth + 1);
      refine({ u0: um, v0, u1, v1: vm }, depth + 1);
      refine({ u0, v0: vm, u1: um, v1 }, depth + 1);
      refine({ u0: um, v0: vm, u1, v1 }, depth + 1);
      return;
    }
    quads.push({ ...quad, misshapen });
  };
  refine({ u0: 0, v0: 0, u1: 1, v1: 1 }, 0);
  // ISO 32000-1:2008, 8.7.4.5.7: of the points of a folded patch that share a place, the one with the largest v is painted, and of those with that v the one with the largest u.
  return quads
    .toSorted((left, right) => left.v0 - right.v0 || left.u0 - right.u0)
    .flatMap(({ u0, v0, u1, v1, misshapen }): ReadonlyArray<SourceTriangle> => {
      const corners = [sample(u1, v0), sample(u0, v1)] as const;
      return [
        { triangle: [sample(u0, v0), ...corners], misshapen },
        { triangle: [...corners, sample(u1, v1)], misshapen },
      ];
    });
};

const readPatches = (reader: MeshBitReader, options: MeshSubdivisionOptions, maxTriangles: number): ReadonlyArray<Patch> => {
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
    if ((read.length + 1) * 2 > maxTriangles) {
      throw new ResourceLimitError('mesh-working-bytes', 'mesh subdivision exceeds maxMeshOutputBytes');
    }
    read.push(previous);
  }
  if (previous === undefined) {
    throw new ParseError('patch mesh is empty', 0);
  }
  return read;
};

const trianglesOf = (data: Uint8Array, options: MeshSubdivisionOptions, maxTriangles: number): ReadonlyArray<SourceTriangle> => {
  const reader = new MeshBitReader(data);
  if (options.type === 4 || options.type === 5) {
    const read = options.type === 4 ? freeTriangles : latticeTriangles;
    return read(reader, options, maxTriangles).map(triangle => ({ triangle, misshapen: false }));
  }
  const patches = readPatches(reader, options, maxTriangles);
  const tolerance = shapeTolerance(patches);
  const triangles: Array<SourceTriangle> = [];
  for (const patch of patches) {
    const refined = patchTriangles(patch, options, tolerance);
    if (triangles.length + refined.length > maxTriangles) {
      throw new ResourceLimitError('mesh-working-bytes', 'mesh subdivision exceeds maxMeshOutputBytes');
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

const edgeError = (a: Vertex, b: Vertex, config: { exact: Vertex; lab: (cmyk: ReadonlyArray<number>) => ReadonlyArray<number> }): number => {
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

/** Refines each source triangle, in the order they are painted in, until converting its RGB edge midpoints agrees with interpolation of the CMYK vertices. */
export const subdivideMesh = (data: Uint8Array, options: MeshSubdivisionOptions): SubdividedMesh => {
  const coordinateBits = Math.max(options.coordinateBits, 16);
  const componentBits = Math.max(options.componentBits, 8);
  const writer = new MeshBitWriter();
  const toPcs = sourceEvaluator(options.destination, 'relativeColorimetric', 'icc');
  const lab = (cmyk: ReadonlyArray<number>): ReadonlyArray<number> => {
    const pcs = toPcs(cmyk);
    return pcs.space === 'Lab' ? pcs.values : xyzToLab(pcs.values);
  };
  const recordBytes = Math.ceil((8 + 2 * coordinateBits + 4 * componentBits) / 8);
  const maxTriangles = Math.floor(options.maxBytes / (recordBytes * 3));
  let outputBytes = 0;
  let triangleCount = 0;
  let cappedTriangles = 0;
  const emit = (triangle: Triangle): void => {
    outputBytes += recordBytes * 3;
    if (outputBytes > options.maxBytes) {
      throw new ResourceLimitError('mesh-working-bytes', 'mesh subdivision exceeds maxMeshOutputBytes');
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
  const pending = trianglesOf(data, options, maxTriangles)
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
        throw new ResourceLimitError('mesh-working-bytes', 'mesh subdivision exceeds maxMeshOutputBytes');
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
  return { data: writer.finish(options.maxBytes), coordinateBits, componentBits, triangles: triangleCount, cappedTriangles };
};
