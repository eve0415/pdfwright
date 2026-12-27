import type { ColorTransform } from '../color/createColorTransform.ts';
import type { MeshSubdivisionOptions, SubdividedMesh } from './meshSubdivision.ts';

import { describe, expect, it, vi } from 'vitest';

import fograBytes from '../../../../tests/fixtures/icc/fogra28l.icc?icc-bytes';
import srgbBytes from '../../../../tests/fixtures/icc/sRGB.icm?icc-bytes';
import { createColorTransform } from '../color/createColorTransform.ts';
import { deltaE2000 } from '../color/deltaE2000.ts';
import { labEvaluator } from '../color/profilePipeline.ts';
import { iccProfile, lut8 } from '../color/testing/iccProfiles.ts';
import { VALUE_WEIGHT } from '../error/workBudget.ts';
import { parseIccProfile } from '../icc/iccProfile.ts';
import { currentMeter } from '../operation/operation.ts';
import { inOperation } from '../testing/inOperation.ts';

import { MeshBitReader } from './meshBits.ts';
import { MeshBitWriter } from './meshBitWriter.ts';
import { subdivideMesh } from './meshSubdivision.ts';

const destination = parseIccProfile(fograBytes);
const transform = createColorTransform({ kind: 'icc', profile: parseIccProfile(srgbBytes) }, destination, {
  intent: 'relativeColorimetric',
  blackPointCompensation: true,
});

/** A Type 6 patch (ISO 32000-1:2008, 8.7.4.5.7) over a square whose first side bulges by `bulge`, with 8-bit fields: a flag, twelve points from the lower left corner on, and four colours. */
const patch = (bulge: number, colors: ReadonlyArray<number>): Uint8Array =>
  Uint8Array.from(
    [
      [0],
      [100, 100, 100 - bulge, 133, 100 - bulge, 166, 100, 199],
      [133, 199, 166, 199, 199, 199],
      [199, 166, 199, 133, 199, 100],
      [166, 100, 133, 100],
      colors,
    ].flat(),
  );

/** `data`, one Type 6 patch with 8-bit fields, with x and y in each other's place. */
const transposed = (data: Uint8Array): Uint8Array =>
  Uint8Array.from(data, (value, index) => (index >= 1 && index <= 24 ? (data[index % 2 === 1 ? index + 1 : index - 1] ?? 0) : value));

const WHITE = Array.from({ length: 12 }, () => 255);
const CORNERS = [255, 0, 0, 0, 255, 0, 0, 0, 255, 255, 255, 255];

const refine = (data: Uint8Array): { readonly triangles: number; readonly charged: number; readonly conversions: number } => {
  const convert = vi.spyOn(transform, 'convert');
  try {
    return inOperation(() => {
      const { triangles } = subdivideMesh(data, {
        type: 6,
        coordinateBits: 8,
        componentBits: 8,
        flagBits: 8,
        decode: [0, 255, 0, 255, 0, 1, 0, 1, 0, 1],
        transform,
        destination,
        lut8LabEncoding: undefined,
        maxBytes: 4 * 1024 * 1024,
      });
      return { triangles, charged: currentMeter().used, conversions: convert.mock.calls.length };
    });
  } finally {
    convert.mockRestore();
  }
};

describe('the work of refining a mesh', () => {
  // A quad of a patch in one colour is split only while its shape is off, and each of its two triangles converts its three edge midpoints and its centroid once.
  it('is one value for each quad of a patch it looks at and one for each colour it converts', () => {
    const flat = refine(patch(0, WHITE));
    expect(flat).toStrictEqual({ triangles: 2, conversions: 4 + 2 * 4, charged: (1 + 4 + 2 * 4) * VALUE_WEIGHT });
    const bulged = refine(patch(60, WHITE));
    const quads = bulged.triangles / 2;
    expect(quads).toBeGreaterThan(4);
    // Each split adds three leaves to the quads it looks at.
    const looked = quads + (quads - 1) / 3;
    expect(bulged).toStrictEqual({ triangles: quads * 2, conversions: quads * 12, charged: (looked + quads * 12) * VALUE_WEIGHT });
  });

  it('grows with the colours that differ', () => {
    const { triangles, charged, conversions } = refine(patch(0, CORNERS));
    expect(triangles).toBeGreaterThan(100);
    expect([conversions > triangles * 4, charged]).toStrictEqual([true, (1 + conversions) * VALUE_WEIGHT]);
  });
});

// A CMYK destination whose A2B table is a lut8 with a and b varying with cyan alone, and whose B2A table inks cyan against lightness.
const lut8Destination = iccProfile({
  header: { profileClass: 'output', colorSpace: 'CMYK', pcs: 'Lab' },
  deviceToPcs: { 1: lut8(4, 3, ([cyan = 0]) => [200, 128 + 11 * cyan, 128 - 11 * cyan]) },
  pcsToDevice: { 1: lut8(3, 4, ([lightness = 0]) => [255 - 255 * lightness, 0, 0, 0]) },
});

// A free-form triangle mesh of one triangle (ISO 32000-1:2008, 8.7.4.5.5): each vertex a flag, two coordinates and three equal components, all of 8 bits and padded to a byte.
const grayTriangle = (): Uint8Array => {
  const writer = new MeshBitWriter();
  for (const [x, y, gray] of [
    [0, 0, 89],
    [255, 0, 255],
    [0, 255, 255],
  ] as const) {
    writer.write(8, 0);
    writer.write(8, x);
    writer.write(8, y);
    writer.write(8, gray);
    writer.write(8, gray);
    writer.write(8, gray);
  }
  return writer.finish();
};

describe('mesh subdivision', () => {
  // The `adobe` encoding reads a and b in steps of 256 to the unit where ICC.1:2022, 6.3.4.2, Table 13 gives 255, which brings this triangle's interpolation error within 0.5.
  it.each([
    { lut8LabEncoding: 'icc', triangles: 4 },
    { lut8LabEncoding: 'adobe', triangles: 1 },
  ] as const)('measures the interpolation error with the $lut8LabEncoding encoding of a lut8 destination', ({ lut8LabEncoding, triangles }) => {
    const toDestination = createColorTransform({ kind: 'icc', profile: iccProfile() }, lut8Destination, {
      intent: 'relativeColorimetric',
      blackPointCompensation: false,
    });
    const refined = inOperation(() =>
      subdivideMesh(grayTriangle(), {
        type: 4,
        coordinateBits: 8,
        componentBits: 8,
        flagBits: 8,
        decode: [0, 255, 0, 255, 0, 1, 0, 1, 0, 1],
        transform: toDestination,
        destination: lut8Destination,
        lut8LabEncoding,
        maxBytes: 4096,
      }),
    );
    expect(refined.triangles).toBe(triangles);
  });
});

/** Gives the components of an RGB colour as cyan, magenta and yellow, which interpolate as it does, so that no triangle is split for its colour. */
const COMPONENTS: Pick<ColorTransform, 'convert'> = {
  convert: (input, output) => {
    output.set([input[0] ?? 0, input[1] ?? 0, input[2] ?? 0, 0]);
  },
};

const subdivided = (data: Uint8Array, options: Partial<MeshSubdivisionOptions> & Pick<MeshSubdivisionOptions, 'type'>): SubdividedMesh =>
  inOperation(() =>
    subdivideMesh(data, {
      coordinateBits: 8,
      componentBits: 8,
      flagBits: 8,
      decode: [0, 255, 0, 255, 0, 1, 0, 1, 0, 1],
      transform: COMPONENTS,
      destination,
      lut8LabEncoding: undefined,
      maxBytes: 4 * 1024 * 1024,
      ...options,
    }),
  );

interface WrittenVertex {
  readonly x: number;
  readonly y: number;
  readonly color: ReadonlyArray<number>;
}

/** The triangles of a refined mesh, whose vertices each hold a flag of 8 bits, two coordinates of 16 and four components of 8, with the components as they were read from 8 bits. */
const triangles = ({ data }: SubdividedMesh): ReadonlyArray<ReadonlyArray<WrittenVertex>> => {
  const reader = new MeshBitReader(data);
  const vertices: Array<WrittenVertex> = [];
  while (reader.remainingBits > 0) {
    reader.read(8);
    vertices.push({ x: reader.read(16), y: reader.read(16), color: [reader.read(8), reader.read(8), reader.read(8), reader.read(8)] });
  }
  return Array.from({ length: vertices.length / 3 }, (_, index) => vertices.slice(index * 3, index * 3 + 3));
};

const meshVertex = (x: number, y: number, color: ReadonlyArray<number>): ReadonlyArray<number> => [0, x, y, ...color];
const flatTriangle = (color: ReadonlyArray<number>): ReadonlyArray<number> =>
  [[0, 0] as const, [200, 0] as const, [0, 200] as const].flatMap(([x, y]) => meshVertex(x, y, color));

// ISO 32000-1:2008, 8.7.4.5.5 to 8.7.4.5.8: the triangles and patches of a mesh are painted in the order of its data, the later over the earlier.
describe('the order of the triangles of a refined mesh', () => {
  it('is that of the triangles they come from', () => {
    const split = [...meshVertex(0, 0, [255, 0, 0]), ...meshVertex(200, 0, [0, 255, 0]), ...meshVertex(0, 200, [0, 0, 255])];
    const colors = [
      [255, 0, 0],
      [0, 255, 0],
    ] as const;
    const mesh = triangles(subdivided(Uint8Array.from([...flatTriangle(colors[0]), ...split, ...flatTriangle(colors[1])]), { type: 4, transform }));
    const written = colors.map(color => triangles(subdivided(Uint8Array.from(flatTriangle(color)), { type: 4, transform }))[0]);
    expect(mesh.length).toBeGreaterThan(3);
    expect([mesh[0], mesh.at(-1)]).toStrictEqual(written);
    expect(mesh.slice(1, -1)).not.toContainEqual(written[0]);
  });

  it('paints the part of a folded patch with the larger v, and then the larger u, last', () => {
    // 8.7.4.5.7: of the points of a patch that share a place, the one with the largest v is painted, and of those the one with the largest u. The sides along which v grows go out to x = 200 and come back.
    const points = [0, 0, 200, 40, 200, 80, 0, 120, 20, 150, 20, 180, 0, 255, 200, 220, 200, 200, 0, 160, 10, 60, 10, 30];
    // Red is v and green is u: the four corners are those at (u, v) = (0, 0), (0, 1), (1, 1) and (1, 0).
    const colors = [0, 0, 0, 255, 0, 0, 255, 255, 0, 0, 255, 0];
    const quads = triangles(subdivided(Uint8Array.from([0, ...points, ...colors]), { type: 6 })).flatMap((triangle, index) =>
      index % 2 === 0 ? [triangle[0]?.color.slice(0, 2) ?? []] : [],
    );
    expect(quads.length).toBeGreaterThan(16);
    expect(quads).toStrictEqual(quads.toSorted(([v = 0, u = 0], [otherV = 0, otherU = 0]) => v - otherV || u - otherU));
  });
});

// ISO 32000-1:2008, 8.7.4.5.7: the sides of a patch are Bézier curves in the shading's own coordinates, which cm or a pattern's Matrix can scale to any size.
describe('the shape of a curved patch', () => {
  const curved = (size: number): SubdividedMesh => subdivided(patch(90, WHITE), { type: 6, decode: [0, size, 0, size, 0, 1, 0, 1, 0, 1] });
  // Two sides that each reach across the patch and back.
  const pinched = Uint8Array.from(
    [[0], [0, 0, 255, 85, 255, 170, 0, 255], [85, 255, 170, 255, 255, 255], [0, 170, 0, 85, 255, 0], [170, 0, 85, 0], WHITE].flat(),
  );
  const pinchedAt = (size: number): SubdividedMesh => subdivided(pinched, { type: 6, decode: [0, size, 0, size, 0, 1, 0, 1, 0, 1] });

  // Powers of two, by which scaling rounds nothing.
  it.each([
    [1, 64],
    [16_384, 131_072],
  ])('is followed as closely in coordinates up to %d as up to %d', (small, large) => {
    const mesh = curved(small);
    expect(mesh.triangles).toBeGreaterThan(32);
    expect(mesh).toStrictEqual(curved(large));
  });

  // The first side is 100 - 270t(1 - t) along the axis it bulges in and about 100 + 99t along the other.
  it.each([
    { axis: 'x', data: patch(90, WHITE), decode: [0, 0.25, 0, 64], at: (across: number, along: number) => ({ x: across, y: along }) },
    { axis: 'y', data: transposed(patch(90, WHITE)), decode: [0, 64, 0, 0.25], at: (across: number, along: number) => ({ x: along, y: across }) },
  ])('is followed where its coordinates are far smaller along $axis, in which it curves', ({ data, decode, at }) => {
    const mesh = subdivided(data, { type: 6, decode: [...decode, 0, 1, 0, 1, 0, 1] });
    const painted = [0.2, 0.5, 0.8].map(t =>
      [1, -1].map(inwards =>
        colorAt(mesh, at(100 - 270 * t * (1 - t) + inwards, 100 * (1 - t) ** 3 + 399 * t * (1 - t) ** 2 + 498 * t * t * (1 - t) + 199 * t ** 3)),
      ),
    );
    expect(painted.map(sides => sides.map(color => color !== undefined))).toStrictEqual([
      [true, false],
      [true, false],
      [true, false],
    ]);
    expect(mesh.cappedTriangles).toBe(0);
  });

  it('is followed as the larger side of the mesh allows, and counted as still off, where following it in a narrow one would pass the most bytes', () => {
    const narrow = { type: 6, decode: [0, 4, 0, 64, 0, 1, 0, 1, 0, 1] } as const;
    const full = subdivided(patch(90, WHITE), narrow);
    // A triangle is three vertices of a flag byte, two coordinates of 16 bits and four components of 8.
    const bytes = full.triangles * 3 * 9;
    expect(subdivided(patch(90, WHITE), { ...narrow, maxBytes: bytes })).toStrictEqual(full);
    const coarse = subdivided(patch(90, WHITE), { ...narrow, maxBytes: bytes - 1 });
    expect([coarse.triangles > 2, coarse.triangles < full.triangles, coarse.cappedTriangles > 0]).toStrictEqual([true, true, true]);
    expect(full.cappedTriangles).toBe(0);
  });

  // The points of each side from the lower left corner on, of which the first of a side is the last of the one before.
  const sides = [
    { name: 'sides that are an S', points: [26, 77, 52, 111, 0, 145, 26, 179, 94, 255, 162, 103, 230, 179, 210, 145, 250, 111, 230, 77, 162, 1, 94, 153] },
    {
      name: 'straight sides that run past both corners',
      points: [50, 50, 50, 10, 50, 250, 50, 210, 10, 210, 250, 210, 210, 210, 210, 250, 210, 10, 210, 50, 250, 50, 10, 50],
    },
  ];

  it.each(sides)('is followed along $name, whose middles are those of straight lines between the corners', ({ points }) => {
    const mesh = subdivided(Uint8Array.from([0, ...points, ...WHITE]), { type: 6 });
    const written = triangles(mesh).flat();
    // The curves of the sides at a quarter and at three quarters, in the 16-bit fields that hold 257 times an 8-bit one.
    const places = [0, 6, 12, 18].flatMap(first =>
      [0.25, 0.75].map(t => {
        const at = (axis: number): number => {
          const [p0 = 0, p1 = 0, p2 = 0, p3 = 0] = [0, 2, 4, 6].map(index => points[(first + index + axis) % 24] ?? 0);
          return Math.round(257 * ((1 - t) ** 3 * p0 + 3 * t * (1 - t) ** 2 * p1 + 3 * t * t * (1 - t) * p2 + t ** 3 * p3));
        };
        return { x: at(0), y: at(1) };
      }),
    );
    expect(places.filter(place => !written.some(({ x, y }) => x === place.x && y === place.y))).toStrictEqual([]);
    expect(mesh.cappedTriangles).toBe(0);
  });

  // 8.7.4.5.8: a tensor-product patch gives its four inner control points, which can pull it over a straight side while its middle stays.
  it('is followed where the inside of a patch reaches over its straight sides', () => {
    const square = [50, 50, 50, 100, 50, 150, 50, 200, 100, 200, 150, 200, 200, 200, 200, 150, 200, 100, 200, 50, 150, 50, 100, 50];
    const reach = (inner: ReadonlyArray<number>): ReadonlyArray<number> => {
      const places = triangles(subdivided(Uint8Array.from([0, ...square, ...inner, ...WHITE]), { type: 7 })).flatMap(triangle => triangle.map(({ x }) => x));
      return [Math.min(...places) / 257, Math.max(...places) / 257];
    };
    expect(reach([100, 100, 100, 150, 150, 150, 150, 100])).toStrictEqual([50, 200]);
    const [left, right] = reach([0, 100, 0, 150, 250, 150, 250, 100]);
    // At v = 1/2, x is 50 + 150u - 225u(1 - u)² + 225u²(1 - u), which is least, 48.13, near u = 0.08.
    expect([left, right]).toStrictEqual([expect.closeTo(48.13, 0), expect.closeTo(201.87, 0)]);
  });

  // The two triangles between the corners of a quadrilateral whose last corner points inwards cover the notch there.
  it('is followed into the notch of a patch with straight sides and an inward corner', () => {
    // The corners are (0, 0), (0, 240), (78, 72) and (240, 0).
    const notched = [0, 0, 0, 80, 0, 160, 0, 240, 26, 184, 52, 128, 78, 72, 132, 48, 186, 24, 240, 0, 160, 0, 80, 0];
    const mesh = subdivided(Uint8Array.from([0, ...notched, ...WHITE]), { type: 6 });
    const covers = (at: number): boolean =>
      triangles(mesh).some(([a, b, c]) => {
        if (a === undefined || b === undefined || c === undefined) {
          return false;
        }
        const place = { x: 257 * at, y: 257 * at };
        const side = (p: WrittenVertex, q: WrittenVertex): number => Math.sign((q.x - p.x) * (place.y - p.y) - (q.y - p.y) * (place.x - p.x));
        return Math.abs(side(a, b) + side(b, c) + side(c, a)) === 3;
      });
    // Where u is v, x is 240u - 162u² and y is 240u - 168u², so the surface folds at about (87, 86), past its last corner.
    expect([10.1, 70.1, 84.1, 90.1, 110.1].map(at => covers(at))).toStrictEqual([true, true, true, false, false]);
    expect(mesh.cappedTriangles).toBe(0);
  });

  it('is two triangles where control points off the thirds of straight sides stay between the corners', () => {
    const square = [0, 0, 0, 0, 0, 255, 0, 255, 0, 255, 255, 255, 255, 255, 255, 255, 255, 0, 255, 0, 255, 0, 0, 0];
    expect(subdivided(Uint8Array.from([0, ...square, ...WHITE]), { type: 6 })).toMatchObject({ triangles: 2, cappedTriangles: 0 });
  });

  it('counts the triangles that are still off it at the deepest split as capped', () => {
    const [near, far] = [pinchedAt(100), pinchedAt(10_000)];
    expect(near.cappedTriangles).toBe(0);
    expect(far.cappedTriangles).toBeGreaterThan(0);
    expect(far.cappedTriangles).toBeLessThan(far.triangles);
  });
});

/** The colour that the last triangle over `place` paints there, from 0 to 1. */
const colorAt = (mesh: SubdividedMesh, place: { readonly x: number; readonly y: number }): ReadonlyArray<number> | undefined => {
  let color: ReadonlyArray<number> | undefined;
  for (const [a, b, c] of triangles(mesh)) {
    if (a === undefined || b === undefined || c === undefined) {
      continue;
    }
    const cross = (p: { x: number; y: number }, q: { x: number; y: number }): number =>
      (p.x - 257 * place.x) * (q.y - 257 * place.y) - (p.y - 257 * place.y) * (q.x - 257 * place.x);
    const weights = [cross(b, c), cross(c, a), cross(a, b)];
    const area = weights.reduce((sum, weight) => sum + weight, 0);
    if (area !== 0 && weights.every(weight => weight / area >= 0)) {
      color = a.color.map((_, index) => [a, b, c].reduce((sum, vertex, corner) => sum + ((vertex.color[index] ?? 0) * (weights[corner] ?? 0)) / area / 255, 0));
    }
  }
  return color;
};

/** Coordinates up to 240 slanted into a strip 240 wide across a run of 61,200, which a cm with a slant takes back. */
const slanted = ({ x, y }: { readonly x: number; readonly y: number }) => ({ x: x + 255 * y, y: 255 * y });

// ISO 32000-1:2008, 8.7.4.5.7: the colour of a patch is bilinear in its parameters u and v, and its place is linear in them, as that of a triangle is, only between parallel sides whose control points are at their thirds.
describe('the colours of a patch with straight sides', () => {
  // The corners (0, 0), (0, 240), (36, 240) and (240, 0), each side's control points at its thirds.
  const POINTS = [0, 0, 0, 80, 0, 160, 0, 240, 12, 240, 24, 240, 36, 240, 104, 160, 172, 80, 240, 0, 160, 0, 80, 0];
  const LEFT = [255, 255, 96];
  const RIGHT = [255, 255, 192];
  const trapezoid = (colors: ReadonlyArray<number>, maxBytes = 4 * 1024 * 1024): SubdividedMesh =>
    subdivided(Uint8Array.from([0, ...POINTS, ...colors]), { type: 6, transform, maxBytes });
  const COLORS = [...LEFT, ...LEFT, ...RIGHT, ...RIGHT];
  // How far, in ΔE2000, the colours that `mesh` paints are from those that a patch with COLORS has at the places that `placeOf` gives for u and v.
  const errorsOf = (mesh: SubdividedMesh, placeOf: (u: number, v: number) => { readonly x: number; readonly y: number }): ReadonlyArray<number> => {
    const lab = labEvaluator(destination, 'relativeColorimetric', 'icc');
    return [0.13, 0.25, 0.37, 0.57, 0.83].flatMap(u =>
      [0.11, 0.43, 0.71, 0.9].map(v => {
        const color = new Float64Array(4);
        transform.convert(
          Float64Array.from(LEFT, (value, channel) => (value + u * ((RIGHT[channel] ?? 0) - value)) / 255),
          color,
        );
        const found = colorAt(mesh, placeOf(u, v));
        return found === undefined ? Number.POSITIVE_INFINITY : deltaE2000(lab([...color]), lab(found));
      }),
    );
  };

  it('are those of the patch at each place between sides that are not parallel', () => {
    const mesh = trapezoid(COLORS);
    expect(errorsOf(mesh, (u, v) => ({ x: u * (240 - 204 * v), y: 240 * v })).filter(error => error > 0.5)).toStrictEqual([]);
    expect(mesh.cappedTriangles).toBe(0);
  });

  // 8.7.4.5.1: cm or the Matrix of a pattern can stretch the coordinates of a mesh along one axis, so what is a hair's breadth in them can be painted as wide as a page.
  it.each([
    { axis: 'x', data: Uint8Array.from([0, ...POINTS, ...COLORS]), decode: [0, 0.25, 0, 256] },
    { axis: 'y', data: transposed(Uint8Array.from([0, ...POINTS, ...COLORS])), decode: [0, 256, 0, 0.25] },
  ])('are as near to them in coordinates that are far smaller along $axis alone', ({ data, decode }) => {
    const at = (box: ReadonlyArray<number>): SubdividedMesh => subdivided(data, { type: 6, transform, decode: [...box, 0, 1, 0, 1, 0, 1] });
    expect(at([0, 256, 0, 256]).triangles).toBeGreaterThan(8);
    expect(at(decode)).toStrictEqual(at([0, 256, 0, 256]));
  });

  it('are those of the patch at each place where it is slanted into a narrow strip', () => {
    const points = Array.from({ length: 12 }, (_, index) => slanted({ x: POINTS[2 * index] ?? 0, y: POINTS[2 * index + 1] ?? 0 }));
    const mesh = subdivided(Uint8Array.from([0, ...points.flatMap(({ x, y }) => [x >> 8, x & 255, y >> 8, y & 255]), ...COLORS]), {
      type: 6,
      transform,
      coordinateBits: 16,
      decode: [0, 65_535, 0, 65_535, 0, 1, 0, 1, 0, 1],
    });
    const errors = errorsOf(mesh, (u, v) => {
      const { x, y } = slanted({ x: u * (240 - 204 * v), y: 240 * v });
      return { x: x / 257, y: y / 257 };
    });
    expect(errors.filter(error => error > 0.5)).toStrictEqual([]);
    expect(mesh.cappedTriangles).toBe(0);
  });

  // Along the lower and the upper side x is 255(3u² - 2u³), which is 255u at the ends and in the middle alone.
  it('are those of the patch at each place where the control points of a side are not at its thirds', () => {
    const mesh = subdivided(Uint8Array.from([0, 0, 0, 0, 85, 0, 170, 0, 255, 0, 255, 255, 255, 255, 255, 255, 170, 255, 85, 255, 0, 255, 0, 0, 0, ...COLORS]), {
      type: 6,
      transform,
    });
    expect(errorsOf(mesh, (u, v) => ({ x: 255 * (3 * u * u - 2 * u ** 3), y: 255 * v })).filter(error => error > 0.5)).toStrictEqual([]);
    expect(mesh.cappedTriangles).toBe(0);
  });

  it('take no more triangles than two where they are one', () => {
    expect(trapezoid([...LEFT, ...LEFT, ...LEFT, ...LEFT])).toMatchObject({ triangles: 2, cappedTriangles: 0 });
  });

  it('are counted as still off, not refused, where the triangles that they take would pass the most bytes', () => {
    // A triangle is three vertices of a flag byte, two coordinates of 16 bits and four components of 8.
    const { triangles: needed } = trapezoid(COLORS);
    const bytes = needed * 3 * 9;
    expect(trapezoid(COLORS, bytes)).toStrictEqual(trapezoid(COLORS));
    expect(trapezoid(COLORS, bytes - 1)).toMatchObject({ triangles: 2, cappedTriangles: 2 });
  });
});
