import type { Matrix } from '../../content/matrix.ts';
import type { Bounds } from '../path.ts';
import type { MeshPlan, MeshWork, ShadingBox, WholeMesh } from './shadeBand.ts';

import { MeshBitReader, validateMeshBits } from '../../colorConvert/meshBits.ts';
import { allocate } from '../../error/allocation.ts';
import { ParseError } from '../../error/parseError.ts';

/** The processed bytes each point a mesh reads is charged: its two coordinates, as a path point is. */
export const MESH_POINT_BYTES = 16;

/** The processed bytes each colour or parametric value a mesh vertex or patch corner reads is charged, as an image's converted colour is. */
export const MESH_COLOUR_BYTES = 32;

/** The processed bytes each triangle a mesh draws is charged beside the pixels of its box it tests, and each point of a patch's grid evaluated. */
export const MESH_TRIANGLE_BYTES = 16;

/** The most cells a patch is divided into along u and along v, a power of two. */
export const MAX_PATCH_STEPS = 32;

/** The device pixels a patch cell spans at most along the larger side of its control points' box, below MAX_PATCH_STEPS cells a side. */
export const PATCH_STEP_PIXELS = 4;

// The cells a patch, or one of its edges, is divided into: the least power of two that leaves each at most PATCH_STEP_PIXELS across the larger side of the box of `points`, x and y at 2 i and 2 i + 1, and at most MAX_PATCH_STEPS. A power of two lets a patch divided finely meet one divided coarsely along the edge they share.
const stepsOver = (points: ArrayLike<number>): number => {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  for (let index = 0; index + 1 < points.length; index += 2) {
    const x = points[index] ?? 0;
    const y = points[index + 1] ?? 0;
    minX = Math.min(minX, x);
    maxX = Math.max(maxX, x);
    minY = Math.min(minY, y);
    maxY = Math.max(maxY, y);
  }
  const needed = Math.ceil(Math.max(maxX - minX, maxY - minY) / PATCH_STEP_PIXELS);
  let steps = 1;
  while (steps < needed && steps * 2 <= MAX_PATCH_STEPS) {
    steps *= 2;
  }
  return steps;
};

// A vertex held while a mesh is read: its device x and y, and three values, a parametric value t normalised to 0 to 1 in its first with a Function, and sRGB from 0 to 255 without.
const VERTEX = 5;

// The render memory one held vertex is counted as taking.
const VERTEX_BYTES = VERTEX * 8;

// Where a vertex starts in a buffer of vertices.
const slot = (index: number): number => index * VERTEX;

// The part of a band a BBox leaves, tested at each pixel's centre mapped back to shading space.
interface BoxTest {
  readonly fromDevice: Matrix;
  readonly box: ShadingBox;
}

// The pixels of `box` among the columns from `firstColumn` up to, not including, `endColumn` of the rows from `firstRow` up to `endRow`.
const cellsWithin = (box: Bounds, firstColumn: number, endColumn: number, firstRow: number, endRow: number): number =>
  Math.max(0, Math.min(box.right, endColumn) - Math.max(box.left, firstColumn)) * Math.max(0, Math.min(box.bottom, endRow) - Math.max(box.top, firstRow));

// The largest value of `bits` bits, 2^bits − 1, by doubling, which is exact for the 1 to 32 bits a mesh field may take.
const largest = (bits: number): number => {
  let value = 1;
  for (let bit = 0; bit < bits; bit++) {
    value *= 2;
  }
  return value - 1;
};

// Reads an edge flag of `bits` bits, of which only the least significant two are used (ISO 32000-1:2008, 8.7.4.5.5, Table 82, and 8.7.4.5.7, Table 84).
const edgeFlag = (reader: MeshBitReader, bits: number): number => reader.read(bits) % 4;

// Reads one value of `bits` bits, the largest of which is `most`, and maps it into the Decode range [low, high] (ISO 32000-1:2008, 8.7.4.5.5, Table 82: Decode maps 0 to Dmin and 2^bits − 1 to Dmax).
const decoded = (reader: MeshBitReader, bits: number, most: number, low: number, high: number): number => low + (reader.read(bits) * (high - low)) / most;

/**
 * Reads meshes and draws their triangles into a band's colours, each opaque where a triangle covers a pixel's centre, a later triangle over an earlier one (ISO 32000-1:2008, 8.7.4.5.5), without anti-aliasing so that triangles sharing an edge show no seam between them.
 * A vertex's values are interpolated linearly across its triangle (Gouraud shading): with a Function its parametric value t, looked up in the line of sampled colours; without one its colour, converted to sRGB at the vertex, so that a mesh in a space other than sRGB is interpolated in sRGB rather than in its own space.
 */
class MeshDrawer {
  private readonly plan: MeshPlan;
  private readonly toDevice: Matrix;
  private readonly band: Bounds;
  private readonly colours: Uint8Array;
  private readonly work: MeshWork;
  private readonly boxTest: BoxTest | undefined;
  private readonly whole: WholeMesh | undefined;
  private readonly reader: MeshBitReader;
  // The largest value a coordinate takes, and a component.
  private readonly mostCoordinate: number;
  private readonly mostComponent: number;

  constructor(
    plan: MeshPlan,
    data: Uint8Array,
    toDevice: Matrix,
    band: Bounds,
    colours: Uint8Array,
    work: MeshWork,
    boxTest: BoxTest | undefined,
    whole: WholeMesh | undefined,
  ) {
    this.plan = plan;
    this.toDevice = toDevice;
    this.band = band;
    this.colours = colours;
    this.work = work;
    this.boxTest = boxTest;
    this.whole = whole;
    this.reader = new MeshBitReader(data);
    validateMeshBits(plan.coordinateBits);
    validateMeshBits(plan.componentBits);
    if (plan.type === 4 || plan.type >= 6) {
      validateMeshBits(plan.flagBits);
    }
    this.mostCoordinate = largest(plan.coordinateBits);
    this.mostComponent = largest(plan.componentBits);
    // Table 82: Decode holds a range for x, for y and for each value a vertex carries.
    if (plan.decode.length < 4 + 2 * plan.values) {
      throw new ParseError('the mesh shading has too few Decode values', 0);
    }
  }

  // The bits a vertex of a free-form or lattice-form mesh takes, padded to whole bytes.
  private get vertexBits(): number {
    const { plan } = this;
    return Math.ceil(((plan.type === 4 ? plan.flagBits : 0) + 2 * plan.coordinateBits + plan.values * plan.componentBits) / 8) * 8;
  }

  // Reads a point and maps it to device space into `out` at `at`.
  private point(out: Float64Array, at: number): void {
    const { reader, mostCoordinate } = this;
    const { decode, coordinateBits } = this.plan;
    const x = decoded(reader, coordinateBits, mostCoordinate, decode[0] ?? 0, decode[1] ?? 1);
    const y = decoded(reader, coordinateBits, mostCoordinate, decode[2] ?? 0, decode[3] ?? 1);
    const [a, b, c, d, e, f] = this.toDevice;
    out[at] = a * x + c * y + e;
    out[at + 1] = b * x + d * y + f;
    this.work.charge(MESH_POINT_BYTES);
  }

  // Reads the values of a vertex or a patch corner into `out` at `at`: with a Function its t, normalised to 0 to 1 over its Decode range, and without one its colour, converted to sRGB.
  private values(out: Float64Array, at: number): void {
    const { plan, reader } = this;
    const { decode, componentBits, line } = plan;
    const read: Array<number> = [];
    for (let index = 0; index < plan.values; index++) {
      read.push(decoded(reader, componentBits, this.mostComponent, decode[4 + index * 2] ?? 0, decode[5 + index * 2] ?? 1));
    }
    this.work.charge(MESH_COLOUR_BYTES);
    if (line !== undefined) {
      // 8.7.4.5.5: with a Function, the single value t of each vertex is the Function's input, taken across the Decode range of t.
      const low = decode[4] ?? 0;
      const high = decode[5] ?? 1;
      const t = high === low ? 0 : ((read[0] ?? 0) - low) / (high - low);
      out[at + 2] = Math.min(1, Math.max(0, t));
      out[at + 3] = 0;
      out[at + 4] = 0;
      return;
    }
    const [red, green, blue] = plan.convert(read);
    out[at + 2] = red;
    out[at + 3] = green;
    out[at + 4] = blue;
  }

  // Writes the colour of interpolated values at a pixel.
  private put(at: number, v0: number, v1: number, v2: number): void {
    const { colours, plan } = this;
    const { line } = plan;
    if (line === undefined) {
      colours[at] = Math.floor(v0 + 0.5);
      colours[at + 1] = Math.floor(v1 + 0.5);
      colours[at + 2] = Math.floor(v2 + 0.5);
    } else {
      const index = Math.floor(Math.min(1, Math.max(0, v0)) * (line.length / 3 - 1) + 0.5) * 3;
      colours[at] = line[index] ?? 0;
      colours[at + 1] = line[index + 1] ?? 0;
      colours[at + 2] = line[index + 2] ?? 0;
    }
    colours[at + 3] = 255;
  }

  /** Draws the triangle of the vertices at `p`, `q` and `r` of `vertices`, charging MESH_TRIANGLE_BYTES and a cell for each pixel of its box inside the band; a triangle with no area or a coordinate that is not finite draws nothing. */
  triangle(vertices: Float64Array, p: number, q: number, r: number): void {
    this.work.charge(MESH_TRIANGLE_BYTES);
    const ax = vertices[p] ?? 0;
    const ay = vertices[p + 1] ?? 0;
    const bx = vertices[q] ?? 0;
    const by = vertices[q + 1] ?? 0;
    const cx = vertices[r] ?? 0;
    const cy = vertices[r + 1] ?? 0;
    const area = (bx - ax) * (cy - ay) - (by - ay) * (cx - ax);
    if (area === 0 || !Number.isFinite(area)) {
      return;
    }
    // The pixels whose centres the triangle's box holds, cut to the band.
    const firstColumn = Math.ceil(Math.min(ax, bx, cx) - 0.5);
    const endColumn = Math.floor(Math.max(ax, bx, cx) - 0.5) + 1;
    const firstRow = Math.ceil(Math.min(ay, by, cy) - 0.5);
    const endRow = Math.floor(Math.max(ay, by, cy) - 0.5) + 1;
    const { band, whole } = this;
    if (whole !== undefined) {
      whole.cells += cellsWithin(whole.box, firstColumn, endColumn, firstRow, endRow);
    }
    const left = Math.max(band.left, firstColumn);
    const right = Math.min(band.right, endColumn);
    const top = Math.max(band.top, firstRow);
    const bottom = Math.min(band.bottom, endRow);
    if (left >= right || top >= bottom) {
      return;
    }
    this.work.cells((right - left) * (bottom - top));
    const width = band.right - band.left;
    const { boxTest } = this;
    for (let y = top; y < bottom; y++) {
      const py = y + 0.5;
      for (let x = left; x < right; x++) {
        const px = x + 0.5;
        // Barycentric weights from the signed areas of the triangles the pixel's centre makes with each edge; a centre on an edge belongs to the triangle, so that triangles sharing an edge leave no pixel between them.
        const wa = ((bx - px) * (cy - py) - (by - py) * (cx - px)) / area;
        const wb = ((cx - px) * (ay - py) - (cy - py) * (ax - px)) / area;
        const wc = 1 - wa - wb;
        if (wa < -1e-9 || wb < -1e-9 || wc < -1e-9) {
          continue;
        }
        if (boxTest !== undefined) {
          const [ma, mb, mc, md, me, mf] = boxTest.fromDevice;
          const sx = ma * px + mc * py + me;
          const sy = mb * px + md * py + mf;
          const [boxLeft, boxBottom, boxRight, boxTop] = boxTest.box;
          if (!(sx >= boxLeft && sx <= boxRight && sy >= boxBottom && sy <= boxTop)) {
            continue;
          }
        }
        this.put(
          ((y - band.top) * width + x - band.left) * 4,
          wa * (vertices[p + 2] ?? 0) + wb * (vertices[q + 2] ?? 0) + wc * (vertices[r + 2] ?? 0),
          wa * (vertices[p + 3] ?? 0) + wb * (vertices[q + 3] ?? 0) + wc * (vertices[r + 3] ?? 0),
          wa * (vertices[p + 4] ?? 0) + wb * (vertices[q + 4] ?? 0) + wc * (vertices[r + 4] ?? 0),
        );
      }
    }
  }

  // ISO 32000-1:2008, 8.7.4.5.5: each vertex begins at a byte boundary, and a vertex's flag, its least significant two bits, says whether it starts a triangle (0), or forms one with the last two vertices of the previous triangle (1, vb vc vd) or with its first and last (2, va vc vd). A flag of 1 or 2 with no previous triangle starts one, and data too short for a vertex ends the mesh.
  freeForm(): void {
    const { reader, plan } = this;
    // Three vertices of the triangle being read or drawn last.
    const held = new Float64Array(slot(4));
    let count = 0;
    while (reader.remainingBits >= this.vertexBits) {
      const flag = edgeFlag(reader, plan.flagBits);
      if (count === 3 && flag !== 0) {
        if (flag !== 1 && flag !== 2) {
          throw new ParseError(`a free-form mesh vertex has the edge flag ${String(flag)}`, 0);
        }
        // Flag 1 keeps vb and vc, flag 2 keeps va and vc, as the new triangle's first two vertices.
        if (flag === 1) {
          held.copyWithin(slot(0), slot(1), slot(2));
        }
        held.copyWithin(slot(1), slot(2), slot(3));
        count = 2;
      } else if (count === 3) {
        count = 0;
      }
      this.point(held, slot(count));
      this.values(held, slot(count));
      reader.alignByte();
      count++;
      if (count === 3) {
        this.triangle(held, slot(0), slot(1), slot(2));
      }
    }
  }

  // ISO 32000-1:2008, 8.7.4.5.6: the vertices form rows of VerticesPerRow, each cell of two rows drawn as the triangles (Vi,j, Vi,j+1, Vi+1,j) and (Vi,j+1, Vi+1,j, Vi+1,j+1); a row left incomplete at the end of the data is not drawn. Two rows are held at once, counted against the render memory.
  lattice(): void {
    const { reader, plan } = this;
    const perRow = plan.verticesPerRow;
    if (!Number.isSafeInteger(perRow) || perRow < 2) {
      throw new ParseError('a lattice-form mesh needs a VerticesPerRow of at least 2', 0);
    }
    const bits = this.vertexBits;
    // A row longer than the data cannot be completed, so only the rows the data can hold are made.
    if (reader.remainingBits < bits * perRow * 2) {
      return;
    }
    this.work.withBytes(VERTEX_BYTES * perRow * 2, () => {
      let previous = allocate(Float64Array, slot(perRow), "a row of a lattice's vertices");
      let current = allocate(Float64Array, slot(perRow), "a row of a lattice's vertices");
      let rows = 0;
      while (reader.remainingBits >= bits * perRow) {
        for (let column = 0; column < perRow; column++) {
          this.point(current, slot(column));
          this.values(current, slot(column));
          reader.alignByte();
        }
        if (rows > 0) {
          for (let column = 0; column + 1 < perRow; column++) {
            this.triangle2(previous, current, column);
          }
        }
        [previous, current] = [current, previous];
        rows++;
      }
    });
  }

  // The two triangles of a lattice cell whose upper-left vertex is at `column` of the row above.
  private triangle2(above: Float64Array, below: Float64Array, column: number): void {
    const cell = new Float64Array(slot(4));
    cell.set(above.subarray(slot(column), slot(column + 2)), 0);
    cell.set(below.subarray(slot(column), slot(column + 2)), slot(2));
    this.triangle(cell, slot(0), slot(1), slot(2));
    this.triangle(cell, slot(1), slot(2), slot(3));
  }

  // ISO 32000-1:2008, 8.7.4.5.7 and 8.7.4.5.8: each patch begins at a byte boundary with its flag, of which the least significant two bits are used; a flag of 0 reads 12 boundary points (16 points for type 7) and 4 corner colours, and a flag of 1, 2 or 3 takes the previous patch's edge D2, C2 or D1, its 4 points and 2 colours, as its first, and reads the rest. A flag of 1 to 3 with no previous patch starts one, its patch read whole as after a flag of 0, and data too short for a patch ends the mesh.
  patches(): void {
    const { reader, plan } = this;
    const count = plan.type === 6 ? 12 : 16;
    // The points of the patch in stream order, and its 4 corner values, held for the next patch.
    const points = new Float64Array(slot(count));
    const corners = new Float64Array(slot(4));
    let started = false;
    const colourBits = plan.values * plan.componentBits;
    while (reader.remainingBits >= plan.flagBits) {
      const before = reader.remainingBits;
      const flag = edgeFlag(reader, plan.flagBits);
      const shared = started && flag !== 0;
      const readPoints = shared ? count - 4 : count;
      const readColours = shared ? 2 : 4;
      if (before - plan.flagBits < readPoints * 2 * plan.coordinateBits + readColours * colourBits) {
        return;
      }
      if (shared) {
        // Table 85: flag 1 continues from the edge p03 p13 p23 p33 (points 3 to 6) and colours c2 c3, flag 2 from p33 p32 p31 p30 (6 to 9) and c3 c4, and flag 3 from p30 p20 p10 p00 (9 to 11, then 0) and c4 c1.
        const edge = new Float64Array(slot(4));
        for (let index = 0; index < 4; index++) {
          edge.set(points.subarray(slot((flag * 3 + index) % 12), slot((flag * 3 + index) % 12) + VERTEX), slot(index));
        }
        points.set(edge, 0);
        const first = corners.slice(slot(flag), slot(flag + 1));
        const second = corners.slice(slot((flag + 1) % 4), slot((flag + 1) % 4) + VERTEX);
        corners.set(first, slot(0));
        corners.set(second, slot(1));
      }
      for (let index = shared ? 4 : 0; index < count; index++) {
        this.point(points, slot(index));
      }
      for (let index = shared ? 2 : 0; index < 4; index++) {
        this.values(corners, slot(index));
      }
      reader.alignByte();
      started = true;
      this.patch(points, corners);
    }
  }

  // The 16 control points of a patch as a 4 by 4 grid, index i along u and j along v at 4 i + j, from its points in stream order: a tensor-product patch's own, and a Coons patch's 12 with the 4 inside computed from them (ISO 32000-1:2008, 8.7.4.5.8).
  private grid(points: Float64Array): Float64Array {
    const at = (index: number, axis: number): number => points[slot(index) + axis] ?? 0;
    // Stream order: p00 p01 p02 p03 p13 p23 p33 p32 p31 p30 p20 p10, then p11 p12 p22 p21 for a tensor-product patch.
    const boundary = [0, 1, 2, 3, 11, -1, -1, 4, 10, -1, -1, 5, 9, 8, 7, 6];
    const inside = this.plan.type === 7 ? [12, 13, 15, 14] : undefined;
    const grid = new Float64Array(32);
    for (let axis = 0; axis < 2; axis++) {
      const p = (i: number, j: number): number => at(boundary[i * 4 + j] ?? 0, axis);
      for (const [cell, from] of boundary.entries()) {
        grid[cell * 2 + axis] = from < 0 ? 0 : at(from, axis);
      }
      // 8.7.4.5.8: the interior points of a Coons patch, p11 = (−4 p00 + 6 (p01 + p10) − 2 (p03 + p30) + 3 (p31 + p13) − p33) / 9 and the three like it.
      const interior = [
        (-4 * p(0, 0) + 6 * (p(0, 1) + p(1, 0)) - 2 * (p(0, 3) + p(3, 0)) + 3 * (p(3, 1) + p(1, 3)) - p(3, 3)) / 9,
        (-4 * p(0, 3) + 6 * (p(0, 2) + p(1, 3)) - 2 * (p(0, 0) + p(3, 3)) + 3 * (p(3, 2) + p(1, 0)) - p(3, 0)) / 9,
        (-4 * p(3, 0) + 6 * (p(3, 1) + p(2, 0)) - 2 * (p(3, 3) + p(0, 0)) + 3 * (p(2, 3) + p(0, 1)) - p(0, 3)) / 9,
        (-4 * p(3, 3) + 6 * (p(3, 2) + p(2, 3)) - 2 * (p(3, 0) + p(0, 3)) + 3 * (p(2, 0) + p(0, 2)) - p(0, 0)) / 9,
      ];
      // p11, p12, p21 and p22.
      for (const [index, cell] of [5, 6, 9, 10].entries()) {
        grid[cell * 2 + axis] = inside === undefined ? (interior[index] ?? 0) : at(inside[index] ?? 0, axis);
      }
    }
    return grid;
  }

  // Draws a patch as a grid of cells, each two triangles, its points the surface S(u, v) = Σ pij Bi(u) Bj(v) and its values the bilinear interpolation of its corner values, c1 at (0, 0), c2 at (0, 1), c3 at (1, 1) and c4 at (1, 0) (ISO 32000-1:2008, 8.7.4.5.7 and 8.7.4.5.8). The grid is finer for a patch larger on the page (stepsOver), and its rows are drawn in order of increasing v, each in order of increasing u, so that where a patch folds over itself the larger v, and then the larger u, is drawn over the smaller. A patch whose control points' box misses the band draws nothing.
  // Each side of the grid follows the polyline of its own edge, the edge's curve at as many even steps as the edge's four control points call for (stepsOver), the grid's points between them on the polyline's segments, so that two patches sharing an edge meet along the same polyline and leave no pixel between them, however differently they are divided inside.
  private patch(points: Float64Array, corners: Float64Array): void {
    const grid = this.grid(points);
    const { band, whole } = this;
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (let index = 0; index < 16; index++) {
      const x = grid[index * 2] ?? 0;
      const y = grid[index * 2 + 1] ?? 0;
      minX = Math.min(minX, x);
      maxX = Math.max(maxX, x);
      minY = Math.min(minY, y);
      maxY = Math.max(maxY, y);
    }
    if (!(maxX - minX < Infinity && maxY - minY < Infinity)) {
      return;
    }
    if (maxX < band.left || minX > band.right || maxY < band.top || minY > band.bottom) {
      const cells = whole === undefined ? 0 : cellsWithin(whole.box, Math.floor(minX), Math.ceil(maxX), Math.floor(minY), Math.ceil(maxY));
      if (whole !== undefined && cells > 0) {
        // The boxes of the two triangles of each cell of its grid test the pixels of the patch about twice.
        const missed = stepsOver(grid);
        whole.cells += 2 * cells;
        whole.bytes += MESH_TRIANGLE_BYTES * ((missed + 1) * (missed + 1) + 2 * missed * missed);
      }
      return;
    }
    const steps = stepsOver(grid);
    // The control points of the edges v = 0, v = 1, u = 0 and u = 1, x and y of each.
    const edge = (at: (index: number) => number): Array<number> => [0, 1, 2, 3].flatMap(index => [grid[at(index) * 2] ?? 0, grid[at(index) * 2 + 1] ?? 0]);
    const edges = [edge(i => i * 4), edge(i => i * 4 + 3), edge(j => j), edge(j => 12 + j)];
    const edgeSteps = edges.map(stepsOver);
    const row = slot(steps + 1);
    // Two rows of the grid's points, the row below at 0 and the row being made after it.
    const rows = new Float64Array(row * 2);
    const corner = (index: number, value: number): number => corners[slot(index) + 2 + value] ?? 0;
    const bu = new Float64Array(4);
    const bv = new Float64Array(4);
    for (let j = 0; j <= steps; j++) {
      bernstein(j / steps, bv);
      const v = j / steps;
      const at = j === 0 ? 0 : row;
      for (let i = 0; i <= steps; i++) {
        const u = i / steps;
        const point = at + slot(i);
        // The side the point lies on, if any, and its place along that side.
        const side = j === 0 ? 0 : j === steps ? 1 : i === 0 ? 2 : i === steps ? 3 : -1;
        const sideEdge = edges[side];
        if (sideEdge === undefined) {
          bernstein(u, bu);
          let x = 0;
          let y = 0;
          for (let k = 0; k < 4; k++) {
            for (let l = 0; l < 4; l++) {
              const weight = (bu[k] ?? 0) * (bv[l] ?? 0);
              x += weight * (grid[(k * 4 + l) * 2] ?? 0);
              y += weight * (grid[(k * 4 + l) * 2 + 1] ?? 0);
            }
          }
          rows[point] = x;
          rows[point + 1] = y;
        } else {
          onEdge(sideEdge, edgeSteps[side] ?? 1, steps, side < 2 ? i : j, rows, point);
        }
        for (let value = 0; value < 3; value++) {
          rows[point + 2 + value] =
            (1 - u) * (1 - v) * corner(0, value) + (1 - u) * v * corner(1, value) + u * v * corner(2, value) + u * (1 - v) * corner(3, value);
        }
      }
      this.work.charge(MESH_TRIANGLE_BYTES * (steps + 1));
      if (j > 0) {
        for (let i = 0; i < steps; i++) {
          // The cell from (u_i, v_j−1) to (u_i+1, v_j): its lower row at 0, its upper at `row`.
          this.triangle(rows, slot(i), slot(i + 1), row + slot(i));
          this.triangle(rows, slot(i + 1), row + slot(i + 1), row + slot(i));
        }
        rows.copyWithin(0, row, row * 2);
      }
    }
  }
}

// The point of a cubic curve, of control points x and y at 2 m and 2 m + 1 of `controls`, at `t`.
const curvePoint = (controls: ReadonlyArray<number>, t: number): readonly [number, number] => {
  const weights = new Float64Array(4);
  bernstein(t, weights);
  let x = 0;
  let y = 0;
  for (let m = 0; m < 4; m++) {
    x += (weights[m] ?? 0) * (controls[m * 2] ?? 0);
    y += (weights[m] ?? 0) * (controls[m * 2 + 1] ?? 0);
  }
  return [x, y];
};

// Writes into `out` at `at` the point `index` of `steps` along the polyline of an edge's curve at `edgeSteps` even steps, `steps` a multiple of `edgeSteps`: a point of the curve where `index` falls on one of its steps, and else the point between the two around it.
const onEdge = (controls: ReadonlyArray<number>, edgeSteps: number, steps: number, index: number, out: Float64Array, at: number): void => {
  const ratio = steps / edgeSteps;
  const step = Math.floor(index / ratio);
  const [x0, y0] = curvePoint(controls, step / edgeSteps);
  const within = index - step * ratio;
  if (within === 0) {
    out[at] = x0;
    out[at + 1] = y0;
    return;
  }
  const [x1, y1] = curvePoint(controls, (step + 1) / edgeSteps);
  const f = within / ratio;
  out[at] = x0 + (x1 - x0) * f;
  out[at + 1] = y0 + (y1 - y0) * f;
};

// The cubic Bernstein polynomials at `t`, (1 − t)³, 3 t (1 − t)², 3 t² (1 − t) and t³, written into `out`.
const bernstein = (t: number, out: Float64Array): void => {
  const s = 1 - t;
  out[0] = s * s * s;
  out[1] = 3 * t * s * s;
  out[2] = 3 * t * t * s;
  out[3] = t * t * t;
};

/**
 * Reads the mesh `plan` gives and draws its triangles, or its patches as triangles, into `colours`, four bytes for each pixel of `band`, with `toDevice` mapping shading space to the band's pixels; where `boxTest` is given, only pixels whose centres lie inside its BBox are drawn.
 * It charges through `work` MESH_POINT_BYTES for each point read, MESH_COLOUR_BYTES for each vertex's or corner's values, MESH_TRIANGLE_BYTES for each triangle drawn and each point of a patch's grid, and a cell for each pixel of a triangle's box inside the band; the mesh's data is held against the render memory while it is read, and a lattice's two rows of vertices beside it.
 * Where `whole` is given, it tallies there what drawing the mesh over its box would charge beside that, nearly for the patches that miss the band.
 * A ParseError is thrown for a bit width other than 1 to 32, a Decode array too short for the values a vertex carries, an edge flag whose least significant two bits are 3 in a free-form mesh, and a lattice whose VerticesPerRow is below 2.
 */
export const rasteriseMesh = (
  plan: MeshPlan,
  toDevice: Matrix,
  band: Bounds,
  colours: Uint8Array,
  work: MeshWork,
  boxTest: BoxTest | undefined,
  whole?: WholeMesh,
): void => {
  const data = plan.data();
  work.withBytes(data.byteLength, () => {
    const drawer = new MeshDrawer(plan, data, toDevice, band, colours, work, boxTest, whole);
    if (plan.type === 4) {
      drawer.freeForm();
    } else if (plan.type === 5) {
      drawer.lattice();
    } else {
      drawer.patches();
    }
  });
};
