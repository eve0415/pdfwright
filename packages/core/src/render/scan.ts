import type { Bounds, FlatPath, Point } from './path.ts';
import type { RenderMemory } from './renderMemory.ts';

import { allocate } from '../error/allocation.ts';

import { bandPixels, intersectBounds, pathBounds, pixelBounds, rectangle } from './path.ts';

// A signed integer per cell keeps addition exact for the path's segment limit, regardless of edge order.
const AREA_UNIT = 4_294_967_296;
const FULL_OVERLAP_AREA = AREA_UNIT * 64;
// At 64 midpoint samples each horizontal boundary contributes up to two levels of vertical quantization error to its pixel row.
const SUBROWS = 64;
// Accumulate mode scans a box of more cells one row at a time, reserving a row of cells and its edge records, where they take no more than the box's cells would.
const ROW_SCAN_CELLS = 16_384;
// The bytes the row scan holds for each edge that reaches the box's rows: its coordinates and sign, and its slots in the edge order, the active list and the sort's keys and scratch.
const ROW_EDGE_BYTES = 128;

// The blocks of columns a row of cells is marked in. The marks of one row take no more than the bytes that ROW_EDGE_BYTES and CROSSING_BYTES leave unused for the two edges any closed path has in a row it reaches.
const MAX_BLOCKS = 64;
const BLOCK_COLUMNS = 32;

const EDGES = 'the edges of a scanned path';

const LITTLE_ENDIAN = new Uint8Array(Uint16Array.of(1).buffer, 0, 1)[0] === 1;
const LOW_WORD = LITTLE_ENDIAN ? 0 : 1;
const HIGH_WORD = 1 - LOW_WORD;

export type CoverageMode = 'accumulate' | 'overlapping';

const round = (value: number): number => Math.floor(value + 0.5);
const height = (a: number, b: number): number => Math.abs(round(b * AREA_UNIT) - round(a * AREA_UNIT));

// The cells of one row of a box, marked in blocks of columns, so that a row with few edges is written without reading every cell.
class RowCells {
  readonly cells: Float64Array;
  /** The index in `cells` of the row's first cell. */
  row = 0;
  // The first and last cell added to: every cell added to lies between them.
  private first: number;
  private last = -1;
  private readonly width: number;
  private readonly marks = new Uint8Array(MAX_BLOCKS);
  private readonly blockColumns: number;
  // A power of two, so a column times it is exact.
  private readonly blocksPerColumn: number;

  constructor(cells: Float64Array, width: number) {
    this.cells = cells;
    this.width = width;
    this.first = width;
    let blockColumns = BLOCK_COLUMNS;
    while (blockColumns * MAX_BLOCKS < width) {
      blockColumns *= 2;
    }
    this.blockColumns = blockColumns;
    this.blocksPerColumn = 1 / blockColumns;
  }

  touch(first: number, last: number): void {
    this.first = Math.min(this.first, first);
    this.last = Math.max(this.last, last);
  }

  addFirst(delta: number): void {
    this.cells[this.row] = (this.cells[this.row] ?? 0) + delta;
    this.marks[0] = 1;
  }

  // An edge piece adds a trapezoid to its own cell and its full signed height to every cell to the right.
  add(column: number, area: number, cover: number): void {
    const { cells, marks, blocksPerColumn } = this;
    const at = this.row + column;
    cells[at] = (cells[at] ?? 0) + area;
    marks[Math.trunc(column * blocksPerColumn)] = 1;
    const next = column + 1;
    if (next < this.width) {
      cells[at + 1] = (cells[at + 1] ?? 0) + (cover - area);
      marks[Math.trunc(next * blocksPerColumn)] = 1;
    }
  }

  // Writes the coverage of the touched cells of a scan's only row, whose first cell is at `offset` of a zero-filled `coverage`, and clears them for the next row.
  write(coverage: Uint8Array, offset: number, mode: CoverageMode, evenOdd: boolean): void {
    const { cells, marks, blockColumns, blocksPerColumn, first, last } = this;
    if (first > last) {
      return;
    }
    const lastBlock = Math.trunc(last * blocksPerColumn);
    let sum = 0;
    let byte = 0;
    let block = Math.trunc(first * blocksPerColumn);
    while (block <= lastBlock) {
      const from = Math.max(first, block * blockColumns);
      if (marks[block] === 0) {
        do {
          block++;
        } while (block <= lastBlock && marks[block] === 0);
        if (byte !== 0) {
          coverage.fill(byte, offset + from, offset + Math.min(last + 1, block * blockColumns));
        }
        continue;
      }
      marks[block++] = 0;
      const end = Math.min(last + 1, block * blockColumns);
      for (let column = from; column < end; column++) {
        const delta = cells[column] ?? 0;
        if (delta !== 0) {
          cells[column] = 0;
          sum += delta;
          byte = mode === 'overlapping' ? round((255 * sum) / FULL_OVERLAP_AREA) : accumulatedByte(sum, evenOdd);
        }
        if (byte !== 0) {
          coverage[offset + column] = byte;
        }
      }
    }
    this.first = this.width;
    this.last = -1;
  }
}

const addRow = (cells: RowCells, box: Bounds, leftX: number, leftY: number, rightX: number, rightY: number, sign: number): void => {
  const { left, right } = box;
  if (leftX >= right) {
    return;
  }
  if (rightX <= left) {
    cells.addFirst(sign * height(leftY, rightY));
    return;
  }
  if (leftX === rightX) {
    const x = Math.floor(leftX);
    const cover = height(leftY, rightY);
    const area = sign * round(cover * (x + 1 - leftX));
    cells.add(x - left, area, sign * cover);
    return;
  }
  const dx = rightX - leftX;
  const dy = rightY - leftY;
  const yAt = (x: number): number => leftY + dy * ((x - leftX) / dx);
  let x = Math.max(left, leftX);
  let y = leftX < left ? yAt(left) : leftY;
  if (leftX < left) {
    cells.addFirst(sign * height(leftY, y));
  }

  const endColumn = Math.min(right, Math.ceil(rightX));
  for (let column = Math.floor(x); column < endColumn; column++) {
    const endX = Math.min(column + 1, rightX);
    const endY = endX === rightX ? rightY : yAt(endX);
    const cover = height(y, endY);
    const area = round(cover * ((column + 1 - x + (column + 1 - endX)) / 2));
    cells.add(column - left, sign * area, sign * cover);
    x = endX;
    y = endY;
  }
};

const xAt = (topX: number, topY: number, bottomX: number, bottomY: number, y: number): number => {
  const t = (y - topY) / (bottomY - topY);
  return topX * (1 - t) + bottomX * t;
};

// Adds the piece of the edge from `(topX, topY)` to `(bottomX, bottomY)` that lies in pixel row `y` to the row of cells.
const addEdgeRow = (cells: RowCells, box: Bounds, y: number, topX: number, topY: number, bottomX: number, bottomY: number, sign: number): void => {
  const y0 = Math.max(y, topY);
  const y1 = Math.min(y + 1, bottomY);
  const x0 = y0 === topY ? topX : xAt(topX, topY, bottomX, bottomY, y0);
  const x1 = y1 === bottomY ? bottomX : xAt(topX, topY, bottomX, bottomY, y1);
  if (x0 <= x1) {
    addRow(cells, box, x0, y0 - y, x1, y1 - y, sign);
  } else {
    addRow(cells, box, x1, y1 - y, x0, y0 - y, sign);
  }
  // addRow adds from the column of the piece's left end, or the first column when that lies left of the box, to the column after that of its right end, within the box.
  const lastColumn = box.right - box.left - 1;
  cells.touch(Math.max(0, Math.floor(Math.min(x0, x1)) - box.left), Math.min(lastColumn, Math.max(0, Math.floor(Math.max(x0, x1)) - box.left + 1)));
};

type VisitEdge = (top: Point, bottom: Point, sign: number) => void;

const visitEdges = (path: FlatPath, visit: VisitEdge): void => {
  for (const { start, points } of path.subpaths) {
    let from = start;
    for (let i = 0; i < points.length; i++) {
      const to = points[i];
      if (to === undefined) {
        continue;
      }
      if (from.y < to.y) {
        visit(from, to, 1);
      } else if (from.y > to.y) {
        visit(to, from, -1);
      }
      from = to;
    }
    // ISO 32000-1:2008, 8.5.3.3.1.
    if (from.y < start.y) {
      visit(from, start, 1);
    } else if (from.y > start.y) {
      visit(start, from, -1);
    }
  }
};

const RADIX = 256;
const RADIX_BYTES = (RADIX + 1) * Uint32Array.BYTES_PER_ELEMENT + Float64Array.BYTES_PER_ELEMENT;

/** The midpoint of the visible part of a page's last row when that part is too short to reach the first regular subrow midpoint. */
export const thinRowMidpoint = (bottom: number): number | undefined => {
  const row = Math.floor(bottom);
  return row < bottom && bottom <= row + 0.5 / SUBROWS ? row + (bottom - row) / 2 : undefined;
};

/**
 * The coverage scanCoverage gives pixel (x, y) of a fill of the rectangle from the origin to (`right`, `bottom`) in `mode`, for a pixel the rectangle reaches. Accumulate mode takes the rectangle's height in row y in units of 1 / AREA_UNIT, less the part of that height right of the rectangle's right side where the side lies inside column x, rounded as an edge piece's area is; overlapping mode takes the span of column x inside the rectangle, rounded as a filled span's end is, once for each of the row's 64 sample midpoints above the rectangle's bottom.
 * When `thinSample` is the midpoint of the visible strip in row y, it replaces the regular midpoints for that row.
 */
export const rectangleCoverage = (right: number, bottom: number, x: number, y: number, mode: CoverageMode, thinSample?: number): number => {
  if (mode === 'overlapping') {
    let samples = 0;
    if (thinSample !== undefined && Math.floor(thinSample) === y) {
      samples = 1;
    } else {
      for (let sample = 0; sample < SUBROWS; sample++) {
        if (y + (sample + 0.5) / SUBROWS < bottom) {
          samples++;
        }
      }
    }
    const span = Math.floor(right) === x ? AREA_UNIT - round(AREA_UNIT * (x + 1 - right)) : AREA_UNIT;
    return round((255 * (samples * span)) / FULL_OVERLAP_AREA);
  }
  const cover = height(0, Math.min(y + 1, bottom) - y);
  const outside = Math.floor(right) === x ? round(cover * (x + 1 - right)) : 0;
  return round(255 * Math.min((cover - outside) / AREA_UNIT, 1));
};

/** The bytes the overlapping scan holds for each nonhorizontal edge that reaches the rows it scans: its coordinates and sign as the path has them and in order, and its slots in the edge order, which becomes the active list, and in the sort's keys and scratch. */
export const CROSSING_BYTES = 128;

// The nonhorizontal edges the overlapping scan keeps a crossing for: those that reach the rows of the box.
const crossingCount = (path: FlatPath, box: Bounds): number => {
  let count = 0;
  visitEdges(path, (top, bottom) => {
    if (top.y < box.bottom && bottom.y > box.top) {
      count++;
    }
  });
  return count;
};

// Stably sorts `indices[0..count)` by `keys[index]`: bottom-up merge sort below 512 entries, and an 8-pass LSD radix sort over IEEE 754 encodings from 512 on.
class IndexOrder {
  private starts = new Uint32Array(0);
  private encLow = new Uint32Array(0);
  private encHigh = new Uint32Array(0);

  sort(indices: Int32Array, count: number, keys: Float64Array, scratch: Int32Array): void {
    if (count <= 1) {
      return;
    }
    if (count < 512) {
      let src = indices;
      let dst = scratch;
      for (let width = 1; width < count; width *= 2) {
        for (let start = 0; start < count; start += width * 2) {
          const mid = Math.min(start + width, count);
          const end = Math.min(start + width * 2, count);
          let l = start;
          let r = mid;
          let out = start;
          while (l < mid && r < end) {
            const li = src[l] ?? 0;
            const ri = src[r] ?? 0;
            if ((keys[li] ?? 0) <= (keys[ri] ?? 0)) {
              dst[out++] = li;
              l++;
            } else {
              dst[out++] = ri;
              r++;
            }
          }
          while (l < mid) {
            dst[out++] = src[l++] ?? 0;
          }
          while (r < end) {
            dst[out++] = src[r++] ?? 0;
          }
        }
        const next = src;
        src = dst;
        dst = next;
      }
      if (src !== indices) {
        indices.set(src.subarray(0, count), 0);
      }
      return;
    }

    if (this.encLow.length < keys.length) {
      this.starts = new Uint32Array(RADIX + 1);
      this.encLow = allocate(Uint32Array, keys.length, 'the sort keys of the edges');
      this.encHigh = allocate(Uint32Array, keys.length, 'the sort keys of the edges');
    }
    const keyWords = new Uint32Array(keys.buffer, keys.byteOffset, keys.length * 2);
    const { encLow, encHigh, starts } = this;
    for (let i = 0; i < count; i++) {
      const idx = indices[i] ?? 0;
      const high = keyWords[idx * 2 + HIGH_WORD] ?? 0;
      const low = keyWords[idx * 2 + LOW_WORD] ?? 0;
      // Reverse negative encodings and place them before the nonnegative encodings.
      encHigh[idx] = high >= 0x80_00_00_00 ? ~high : high ^ 0x80_00_00_00;
      encLow[idx] = high >= 0x80_00_00_00 ? ~low : low;
    }
    let ordered = indices;
    let sorted = scratch;
    const wordsPair = [encLow, encHigh] as const;
    for (let w = 0; w < 2; w++) {
      const words = wordsPair[w];
      if (words === undefined) {
        continue;
      }
      for (let shift = 0; shift < 32; shift += 8) {
        starts.fill(0);
        for (let i = 0; i < count; i++) {
          const next = (((words[ordered[i] ?? 0] ?? 0) >>> shift) & 255) + 1;
          starts[next] = (starts[next] ?? 0) + 1;
        }
        const firstBucket = ((words[ordered[0] ?? 0] ?? 0) >>> shift) & 255;
        if (starts[firstBucket + 1] === count) {
          continue;
        }
        for (let bucket = 0; bucket < RADIX; bucket++) {
          starts[bucket + 1] = (starts[bucket + 1] ?? 0) + (starts[bucket] ?? 0);
        }
        for (let i = 0; i < count; i++) {
          const idx = ordered[i] ?? 0;
          const bucket = ((words[idx] ?? 0) >>> shift) & 255;
          const pos = starts[bucket] ?? 0;
          sorted[pos] = idx;
          starts[bucket] = pos + 1;
        }
        const next = ordered;
        ordered = sorted;
        sorted = next;
      }
    }
    if (ordered !== indices) {
      indices.set(ordered.subarray(0, count), 0);
    }
  }
}

/** What a scan calls before work that its band's cells do not measure, so that the work can be charged before it runs. */
export interface ScanCharges {
  /** Called with the number of active crossings before the overlapping scan sorts them in full. */
  readonly sort: (crossings: number) => void;
  /** Called with the steps the accumulate scan takes along the path's edges (edgeSteps) before it takes them. */
  readonly edges: (steps: number) => void;
}

// The pieces accumulate mode cuts the path's nonhorizontal edges into within the box, one for each pixel row an edge reaches and one more for each further column it crosses there, taken from the whole edge, so that an edge that leaves the box's rows can count columns it crosses outside them.
const edgeSteps = (path: FlatPath, box: Bounds): number => {
  let steps = 0;
  visitEdges(path, (top, bottom) => {
    const rows = Math.min(box.bottom, Math.ceil(bottom.y)) - Math.max(box.top, Math.floor(top.y));
    if (rows > 0) {
      const columns = Math.min(box.right, Math.ceil(Math.max(top.x, bottom.x))) - Math.max(box.left, Math.floor(Math.min(top.x, bottom.x)));
      steps += rows + Math.max(0, columns - 1);
    }
  });
  return steps;
};

// Crossings usually stay in order between neighbouring samples, so insertion takes up to four moves per crossing before a full sort.
const orderActive = (
  active: Int32Array,
  activeX: Float64Array,
  activeSign: Int8Array,
  activeLen: number,
  curX: Float64Array,
  signs: Int8Array,
  scratch: Int32Array,
  order: IndexOrder,
  charges: ScanCharges | undefined,
): void => {
  if (activeLen <= 1) {
    return;
  }
  let moves = 4 * activeLen;
  for (let i = 1; i < activeLen; i++) {
    const cx = activeX[i] ?? 0;
    if ((activeX[i - 1] ?? 0) <= cx) {
      continue;
    }
    const crossing = active[i] ?? 0;
    const cs = activeSign[i] ?? 0;
    let j = i;
    while (moves > 0 && j > 0 && (activeX[j - 1] ?? 0) > cx) {
      activeX[j] = activeX[j - 1] ?? 0;
      active[j] = active[j - 1] ?? 0;
      activeSign[j] = activeSign[j - 1] ?? 0;
      moves--;
      j--;
    }
    activeX[j] = cx;
    active[j] = crossing;
    activeSign[j] = cs;
    if (moves === 0) {
      charges?.sort(activeLen);
      for (let k = 0; k < activeLen; k++) {
        curX[active[k] ?? 0] = activeX[k] ?? 0;
      }
      order.sort(active, activeLen, curX, scratch);
      for (let k = 0; k < activeLen; k++) {
        const e = active[k] ?? 0;
        activeX[k] = curX[e] ?? 0;
        activeSign[k] = signs[e] ?? 0;
      }
      return;
    }
  }
};

const addWeightedSpan = (cells: RowCells, box: Bounds, from: number, to: number, weight: number): void => {
  const left = Math.max(box.left, from);
  const right = Math.min(box.right, to);
  if (left >= right) {
    return;
  }
  const first = Math.floor(left);
  const last = Math.floor(right);
  cells.add(first - box.left, weight * round(AREA_UNIT * (first + 1 - left)), weight * AREA_UNIT);
  if (last < box.right) {
    cells.add(last - box.left, -weight * round(AREA_UNIT * (last + 1 - right)), -weight * AREA_UNIT);
  }
  cells.touch(first - box.left, Math.min(last + 1, box.right - 1) - box.left);
};

interface ReachingEdges {
  readonly topX: Float64Array;
  readonly topY: Float64Array;
  readonly bottomX: Float64Array;
  readonly bottomY: Float64Array;
  readonly signs: Int8Array;
  /** The edges' indices, ordered by the top of the edge and then as the path has them. */
  readonly order: Int32Array;
}

// The `count` nonhorizontal edges of the path that reach the rows of the box.
const reachingEdges = (path: FlatPath, box: Bounds, count: number, sorter: IndexOrder, scratch: Int32Array): ReachingEdges => {
  const topX = allocate(Float64Array, count, EDGES);
  const topY = allocate(Float64Array, count, EDGES);
  const bottomX = allocate(Float64Array, count, EDGES);
  const bottomY = allocate(Float64Array, count, EDGES);
  const signs = allocate(Int8Array, count, EDGES);
  const order = allocate(Int32Array, count, EDGES);
  let index = 0;
  visitEdges(path, (top, bottom, sign) => {
    if (top.y < box.bottom && bottom.y > box.top) {
      topX[index] = top.x;
      topY[index] = top.y;
      bottomX[index] = bottom.x;
      bottomY[index] = bottom.y;
      signs[index] = sign;
      order[index] = index;
      index++;
    }
  });
  sorter.sort(order, count, topY, scratch);
  return { topX, topY, bottomX, bottomY, signs, order };
};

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

const scanOverlaps = (
  path: FlatPath,
  box: Bounds,
  band: Bounds,
  coverage: Uint8Array,
  edgeCount: number,
  charges: ScanCharges | undefined,
  thinSample: number | undefined,
): void => {
  if (edgeCount === 0) {
    return;
  }
  const scratch = allocate(Int32Array, edgeCount, EDGES);
  const order = new IndexOrder();
  const edges = reachingEdges(path, box, edgeCount, order, scratch);
  const topX = allocate(Float64Array, edgeCount, EDGES);
  const topY = allocate(Float64Array, edgeCount, EDGES);
  const botX = allocate(Float64Array, edgeCount, EDGES);
  const botY = allocate(Float64Array, edgeCount, EDGES);
  const signs = allocate(Int8Array, edgeCount, EDGES);
  const isVert = allocate(Uint8Array, edgeCount, EDGES);
  for (let i = 0; i < edgeCount; i++) {
    const from = edges.order[i] ?? 0;
    const tx = edges.topX[from] ?? 0;
    const bx = edges.bottomX[from] ?? 0;
    topX[i] = tx;
    topY[i] = edges.topY[from] ?? 0;
    botX[i] = bx;
    botY[i] = edges.bottomY[from] ?? 0;
    signs[i] = edges.signs[from] ?? 0;
    isVert[i] = tx === bx ? 1 : 0;
  }

  // The arrays the edges were read into are not read again, so the active list uses them.
  const active = edges.order;
  const activeX = edges.topX;
  const activeSign = edges.signs;
  let activeLen = 0;
  const curX = edges.bottomX;
  const cells = new RowCells(allocate(Float64Array, box.right - box.left, 'the cells of a scanned row'), box.right - box.left);
  const stride = band.right - band.left;
  const evenOdd = path.fillRule === 'even-odd';
  const thinRow = thinSample === undefined ? undefined : Math.floor(thinSample);
  let next = 0;
  // The least bottom among the active crossings: no crossing leaves the active list on a sample above it.
  let minBottom = Infinity;
  let nonVertical = 0;

  for (let row = box.top; row < box.bottom; row++) {
    if (activeLen === 0) {
      // Rows that no edge reaches keep the zeros the coverage was filled with, so their samples, charged by no visit, are not taken.
      if (next >= edgeCount) {
        return;
      }
      const waitingTop = topY[next] ?? 0;
      if (waitingTop >= row + 1) {
        row = Math.floor(waitingTop) - 1;
        continue;
      }
    }
    const visibleMidpoint = row === thinRow ? thinSample : undefined;
    const yLast = row + (SUBROWS - 0.5) / SUBROWS;

    // Fast path when a full 64-sample row has a fixed active list (no edge enters or leaves across all 64 midpoints).
    if (visibleMidpoint === undefined && activeLen > 0 && minBottom > yLast && (next >= edgeCount || (topY[next] ?? 0) > yLast)) {
      if (nonVertical === 0) {
        for (let i = 0; i < activeLen; i++) {
          activeX[i] = topX[active[i] ?? 0] ?? 0;
        }
        orderActive(active, activeX, activeSign, activeLen, curX, signs, scratch, order, charges);
        let winding = 0;
        let inside = false;
        let from = 0;
        for (let i = 0; i < activeLen; i++) {
          const x = activeX[i] ?? 0;
          winding += activeSign[i] ?? 0;
          const filled = evenOdd ? (winding & 1) !== 0 : winding !== 0;
          if (inside && !filled) {
            addWeightedSpan(cells, box, from, x, SUBROWS);
          } else if (!inside && filled) {
            from = x;
          }
          inside = filled;
        }
      } else if (activeLen === 2) {
        const e0 = active[0] ?? 0;
        const e1 = active[1] ?? 0;
        const tx0 = topX[e0] ?? 0;
        const ty0 = topY[e0] ?? 0;
        const bx0 = botX[e0] ?? 0;
        const dy0 = (botY[e0] ?? 0) - ty0;
        const v0 = (isVert[e0] ?? 0) !== 0;
        const s0 = activeSign[0] ?? 0;
        const tx1 = topX[e1] ?? 0;
        const ty1 = topY[e1] ?? 0;
        const bx1 = botX[e1] ?? 0;
        const dy1 = (botY[e1] ?? 0) - ty1;
        const v1 = (isVert[e1] ?? 0) !== 0;
        const s1 = activeSign[1] ?? 0;
        const closes = s0 !== s1 || evenOdd;
        // As insertion leaves them: crossings that meet keep the order they had.
        let swapped = false;
        for (let sample = 0; sample < SUBROWS; sample++) {
          const y = row + (sample + 0.5) / SUBROWS;
          const t0 = v0 ? 0 : (y - ty0) / dy0;
          const x0 = v0 ? tx0 : tx0 * (1 - t0) + bx0 * t0;
          const t1 = v1 ? 0 : (y - ty1) / dy1;
          const x1 = v1 ? tx1 : tx1 * (1 - t1) + bx1 * t1;
          if (swapped ? x1 > x0 : x0 > x1) {
            swapped = !swapped;
          }
          if (closes) {
            if (x0 <= x1) {
              addWeightedSpan(cells, box, x0, x1, 1);
            } else {
              addWeightedSpan(cells, box, x1, x0, 1);
            }
          }
        }
        if (swapped) {
          active[0] = e1;
          active[1] = e0;
          activeSign[0] = s1;
          activeSign[1] = s0;
        }
      } else {
        for (let sample = 0; sample < SUBROWS; sample++) {
          const y = row + (sample + 0.5) / SUBROWS;
          for (let i = 0; i < activeLen; i++) {
            const e = active[i] ?? 0;
            activeX[i] = (isVert[e] ?? 0) !== 0 ? (topX[e] ?? 0) : xAt(topX[e] ?? 0, topY[e] ?? 0, botX[e] ?? 0, botY[e] ?? 0, y);
          }
          orderActive(active, activeX, activeSign, activeLen, curX, signs, scratch, order, charges);
          let winding = 0;
          let inside = false;
          let from = 0;
          for (let i = 0; i < activeLen; i++) {
            const x = activeX[i] ?? 0;
            winding += activeSign[i] ?? 0;
            const filled = evenOdd ? (winding & 1) !== 0 : winding !== 0;
            if (inside && !filled) {
              addWeightedSpan(cells, box, from, x, 1);
            } else if (!inside && filled) {
              from = x;
            }
            inside = filled;
          }
        }
      }
    } else {
      const samples = visibleMidpoint === undefined ? SUBROWS : 1;
      for (let sample = 0; sample < samples; sample++) {
        if (activeLen === 0 && visibleMidpoint === undefined) {
          if (next >= edgeCount) {
            break;
          }
          const waitingTop = topY[next] ?? 0;
          if (waitingTop > yLast) {
            break;
          }
          while (sample < SUBROWS && row + (sample + 0.5) / SUBROWS < waitingTop) {
            sample++;
          }
          if (sample >= SUBROWS) {
            break;
          }
        }
        const y = visibleMidpoint ?? row + (sample + 0.5) / SUBROWS;
        if (y >= minBottom) {
          let count = 0;
          minBottom = Infinity;
          nonVertical = 0;
          for (let i = 0; i < activeLen; i++) {
            const e = active[i] ?? 0;
            const by = botY[e] ?? 0;
            if (y < by) {
              active[count] = e;
              activeSign[count] = activeSign[i] ?? 0;
              count++;
              if (by < minBottom) {
                minBottom = by;
              }
              if ((isVert[e] ?? 0) === 0) {
                nonVertical++;
              }
            }
          }
          activeLen = count;
        }
        while (next < edgeCount && (topY[next] ?? 0) <= y) {
          const by = botY[next] ?? 0;
          if (y < by) {
            active[activeLen] = next;
            activeSign[activeLen] = signs[next] ?? 0;
            activeLen++;
            if (by < minBottom) {
              minBottom = by;
            }
            if ((isVert[next] ?? 0) === 0) {
              nonVertical++;
            }
          }
          next++;
        }
        if (activeLen === 0) {
          continue;
        }
        for (let i = 0; i < activeLen; i++) {
          const e = active[i] ?? 0;
          // Interpolation can round a vertical edge's x by one unit in the last place, which would reorder coincident vertical edges, such as those the guard band projects onto one side, on every sample.
          activeX[i] = (isVert[e] ?? 0) !== 0 ? (topX[e] ?? 0) : xAt(topX[e] ?? 0, topY[e] ?? 0, botX[e] ?? 0, botY[e] ?? 0, y);
        }
        orderActive(active, activeX, activeSign, activeLen, curX, signs, scratch, order, charges);
        let winding = 0;
        let inside = false;
        let from = 0;
        for (let i = 0; i < activeLen; i++) {
          const x = activeX[i] ?? 0;
          winding += activeSign[i] ?? 0;
          // ISO 32000-1:2008, 8.5.3.3.2 and 8.5.3.3.3.
          const filled = evenOdd ? (winding & 1) !== 0 : winding !== 0;
          if (inside && !filled) {
            addWeightedSpan(cells, box, from, x, 1);
          } else if (!inside && filled) {
            from = x;
          }
          inside = filled;
        }
      }
    }

    cells.write(coverage, (row - band.top) * stride + box.left - band.left, 'overlapping', evenOdd);
  }
};

// The coverage byte of a cell whose running sum of signed area is `sum`, by the fill rule, per ISO 32000-1:2008, 8.5.3.3.2 and 8.5.3.3.3.
const accumulatedByte = (sum: number, evenOdd: boolean): number => {
  const abs = sum < 0 ? -sum : sum;
  if (!evenOdd) {
    if (abs >= AREA_UNIT) {
      return 255;
    }
    return abs === 0 ? 0 : round(255 * (abs / AREA_UNIT));
  }
  if (abs === 0) {
    return 0;
  }
  const area = abs / AREA_UNIT;
  const parity = area - 2 * Math.floor(area / 2);
  return round(255 * (parity <= 2 - parity ? parity : 2 - parity));
};

// The scratch the row scan of `box` holds, a row of cells and ROW_EDGE_BYTES for each edge reaching the box's rows, when accumulate mode scans it one row at a time: a box of more than ROW_SCAN_CELLS cells whose row scratch is no more than the eight bytes per cell of the whole box.
const rowScanPlan = (path: FlatPath, box: Bounds, width: number, height: number): { readonly bytes: number; readonly edges: number } | undefined => {
  if (width * height <= ROW_SCAN_CELLS) {
    return undefined;
  }
  const count = crossingCount(path, box);
  const bytes = width * Float64Array.BYTES_PER_ELEMENT + count * ROW_EDGE_BYTES;
  return bytes <= width * height * Float64Array.BYTES_PER_ELEMENT ? { bytes, edges: count } : undefined;
};

// Accumulate mode one row at a time: each edge adds to a row the piece the scan of the whole box adds to that row of its cells, and the cells hold integers, whose sums are exact in any order, so each row sums to what the box's cells give it.
// Each subpath is closed, so a row's pieces sum to 0 unless one reaches the last column, where addRow drops the rest of its cover; the cells outside the touched range therefore keep the coverage 0 already written, and only the cells within it are summed and cleared for the next row.
const scanRows = (path: FlatPath, box: Bounds, band: Bounds, coverage: Uint8Array, edgeCount: number): void => {
  if (edgeCount === 0) {
    return;
  }
  // The sort's scratch holds the active edges once the sort is done.
  const active = allocate(Int32Array, edgeCount, EDGES);
  const { topX, topY, bottomX, bottomY, signs, order } = reachingEdges(path, box, edgeCount, new IndexOrder(), active);
  const width = box.right - box.left;
  const cells = new RowCells(allocate(Float64Array, width, 'the cells of a scanned row'), width);
  const stride = band.right - band.left;
  const evenOdd = path.fillRule === 'even-odd';
  let activeLen = 0;
  let next = 0;
  for (let y = box.top; y < box.bottom; y++) {
    let count = 0;
    for (let i = 0; i < activeLen; i++) {
      const e = active[i] ?? 0;
      if ((bottomY[e] ?? 0) > y) {
        active[count++] = e;
      }
    }
    activeLen = count;
    while (next < edgeCount && (topY[order[next] ?? 0] ?? 0) < y + 1) {
      active[activeLen++] = order[next++] ?? 0;
    }
    if (activeLen === 0) {
      // Rows that no edge reaches keep the zeros the coverage was filled with.
      if (next >= edgeCount) {
        return;
      }
      y = Math.floor(topY[order[next] ?? 0] ?? 0) - 1;
      continue;
    }
    for (let i = 0; i < activeLen; i++) {
      const e = active[i] ?? 0;
      addEdgeRow(cells, box, y, topX[e] ?? 0, topY[e] ?? 0, bottomX[e] ?? 0, bottomY[e] ?? 0, signs[e] ?? 0);
    }
    cells.write(coverage, (y - band.top) * stride + box.left - band.left, 'accumulate', evenOdd);
  }
};

// Interpolating a vertical edge at a row boundary can round its x, which moves the area right of a fractional side by one unit and so can move a byte. At a whole x below 2^20 the rounding is at most half a unit, which the area rounds away, and a side a column outside the box adds no part of a cell.
const isExactSide = (x: number, box: Bounds): boolean => x <= box.left - 1 || x >= box.right + 1 || (Number.isInteger(x) && Math.abs(x) < 1_048_576);

/** Whether scanRectangle gives a rectangle the bytes the scan of its edges gives it. */
const isDirectRectangle = (rect: Bounds, box: Bounds, mode: CoverageMode): boolean =>
  mode === 'overlapping' || (isExactSide(rect.left, box) && isExactSide(rect.right, box));

// Fills an axis-aligned rectangle's coverage directly without scanning edges, as the scan of its edges gives it when isDirectRectangle allows it.
const scanRectangle = (rect: Bounds, box: Bounds, band: Bounds, coverage: Uint8Array, overlapping: boolean, thinSample: number | undefined): void => {
  const { left: rx0, top: ry0, right: rx1, bottom: ry1 } = rect;
  const { left: boxLeft, top: boxTop, right: boxRight, bottom: boxBottom } = box;
  if (rx0 >= rx1 || ry0 >= ry1) {
    return;
  }
  const stride = band.right - band.left;
  const colOffset = boxLeft - band.left;

  const left = Math.max(boxLeft, rx0);
  const right = Math.min(boxRight, rx1);
  if (left >= right) {
    return;
  }

  if (!overlapping) {
    for (let y = boxTop; y < boxBottom; y++) {
      const byte = accumulatedByte(height(Math.max(y, ry0) - y, Math.min(y + 1, ry1) - y), false);
      const offset = (y - band.top) * stride + colOffset;
      coverage.fill(byte, offset + (left - boxLeft), offset + (right - boxLeft));
    }
    return;
  }

  const first = Math.floor(left);
  const last = Math.floor(right);
  const a0 = round(AREA_UNIT * (first + 1 - left));
  const a1 = last < boxRight ? round(AREA_UNIT * (last + 1 - right)) : 0;
  const thinRow = thinSample === undefined ? undefined : Math.floor(thinSample);

  const writeOverlappingRow = (rowOffset: number, samplesOn: number): void => {
    if (samplesOn === 0) {
      return;
    }
    if (first === last) {
      const byte = round((255 * (samplesOn * (a0 - a1))) / FULL_OVERLAP_AREA);
      if (byte !== 0) {
        coverage[rowOffset + (first - boxLeft)] = byte;
      }
      return;
    }
    const leftByte = round((255 * (samplesOn * a0)) / FULL_OVERLAP_AREA);
    if (leftByte !== 0) {
      coverage[rowOffset + (first - boxLeft)] = leftByte;
    }
    const midStart = first + 1;
    const midEnd = Math.min(boxRight, last);
    if (midStart < midEnd) {
      const midByte = samplesOn === SUBROWS ? 255 : round((255 * (samplesOn * AREA_UNIT)) / FULL_OVERLAP_AREA);
      if (midByte !== 0) {
        coverage.fill(midByte, rowOffset + (midStart - boxLeft), rowOffset + (midEnd - boxLeft));
      }
    }
    if (last < boxRight && AREA_UNIT > a1) {
      const rightByte = round((255 * (samplesOn * (AREA_UNIT - a1))) / FULL_OVERLAP_AREA);
      if (rightByte !== 0) {
        coverage[rowOffset + (last - boxLeft)] = rightByte;
      }
    }
  };

  for (let y = boxTop; y < boxBottom; y++) {
    let samplesOn = 0;
    if (y === thinRow && thinSample !== undefined) {
      samplesOn = ry0 <= thinSample && thinSample < ry1 ? 1 : 0;
    } else if (y >= ry0 && y + (SUBROWS - 0.5) / SUBROWS < ry1) {
      samplesOn = SUBROWS;
    } else {
      for (let sample = 0; sample < SUBROWS; sample++) {
        const sy = y + (sample + 0.5) / SUBROWS;
        if (ry0 <= sy && sy < ry1) {
          samplesOn++;
        }
      }
    }
    writeOverlappingRow((y - band.top) * stride + colOffset, samplesOn);
  }
};

/** Internal scan entry when the caller has already computed `bounds` (`pathBounds(path)`) and `coverage` is already zero-filled. */
export const scanZeroedCoverage = (
  path: FlatPath,
  bounds: Bounds,
  band: Bounds,
  coverage: Uint8Array,
  memory: RenderMemory,
  mode: CoverageMode,
  charges?: ScanCharges,
  thinSample?: number,
): void => {
  scanCoverageWith(path, bounds, band, coverage, memory, mode, true, charges, thinSample);
};

const scanCoverageWith = (
  path: FlatPath,
  bounds: Bounds,
  band: Bounds,
  coverage: Uint8Array,
  memory: RenderMemory,
  mode: CoverageMode,
  zeroed: boolean,
  charges: ScanCharges | undefined,
  thinSample: number | undefined,
): void => {
  const pixels = bandPixels(band);
  memory.checkPixels(pixels);
  if (coverage.length !== pixels) {
    throw new RangeError('The coverage buffer must match the band.');
  }
  const box = intersectBounds(band, pixelBounds(bounds));
  const width = box.right - box.left;
  const height = box.bottom - box.top;
  if (width === 0 || height === 0) {
    if (!zeroed) {
      coverage.fill(0);
    }
    return;
  }
  const overlapping = mode === 'overlapping';
  const overlapEdges = overlapping ? crossingCount(path, box) : 0;
  const rowPlan = overlapping ? undefined : rowScanPlan(path, box, width, height);
  const scratch = overlapping
    ? width * Float64Array.BYTES_PER_ELEMENT + RADIX_BYTES + overlapEdges * CROSSING_BYTES
    : (rowPlan?.bytes ?? width * height * Float64Array.BYTES_PER_ELEMENT);
  memory.withBytes(scratch, () => {
    if (!zeroed) {
      coverage.fill(0);
    }
    const rect = rectangle(path);
    if (rect !== undefined && isDirectRectangle(rect, box, mode)) {
      scanRectangle(rect, box, band, coverage, overlapping, thinSample);
      return;
    }
    if (overlapping) {
      scanOverlaps(path, box, band, coverage, overlapEdges, charges, thinSample);
      return;
    }
    charges?.edges(edgeSteps(path, box));
    if (rowPlan !== undefined) {
      scanRows(path, box, band, coverage, rowPlan.edges);
      return;
    }
    const values = allocate(Float64Array, width * height, "the cells of a path's box");
    const cells = new RowCells(values, width);
    visitEdges(path, (top, bottom, sign) => {
      const end = Math.min(box.bottom, Math.ceil(bottom.y));
      for (let y = Math.max(box.top, Math.floor(top.y)); y < end; y++) {
        cells.row = (y - box.top) * width;
        addEdgeRow(cells, box, y, top.x, top.y, bottom.x, bottom.y, sign);
      }
    });
    const stride = band.right - band.left;
    const evenOdd = path.fillRule === 'even-odd';
    for (let row = 0; row < height; row++) {
      let sum = 0;
      let byte = 0;
      const offset = (row + box.top - band.top) * stride + box.left - band.left;
      for (let x = 0; x < width; x++) {
        const delta = values[row * width + x] ?? 0;
        if (delta !== 0) {
          sum += delta;
          byte = accumulatedByte(sum, evenOdd);
        }
        coverage[offset + x] = byte;
      }
    }
  });
};

/**
 * Writes one byte of coverage per pixel in the band, including zeros outside the path.
 * Use accumulate for contours whose windings differ by at most one inside each pixel.
 * It integrates area before applying the fill rule and can give incorrect coverage where the windings differ by two or more.
 * Use overlapping for contours that can cross, overlap or meet with opposite winding.
 * It applies the rule on 64 sub-scanline midpoints per row and integrates each filled span analytically in x.
 * When `thinSample` is given, the scan takes just that midpoint in the page's thin last row, with the same weight as one regular midpoint.
 * Each horizontal boundary in a pixel row adds up to two levels of error and the errors of several boundaries add, so its error bound grows with the number of horizontal boundaries in the row.
 * Accumulate mode integrates the band and path intersection at once with eight bytes of scratch per pixel of it, or, for an intersection of more than 16,384 pixels where that is no more, one row at a time with eight bytes per column and ROW_EDGE_BYTES for each nonhorizontal edge that reaches its rows.
 * Overlapping mode uses eight bytes per column, 1,036 bytes for ordering crossings, and CROSSING_BYTES for the record and array slots it keeps for each nonhorizontal edge that reaches the band's rows.
 * The scratch is reserved with `memory` before any of it is made and released when the scan returns.
 * Overlapping mode keeps the crossings of each sample in order by insertion, up to four moves per active crossing; past that it sorts them in full, calling `charges.sort` with their number before each such sort. Accumulate mode calls `charges.edges` with the pieces it cuts the path's edges into, before it cuts any; a rectangle filled without its edges calls neither.
 */
export const scanCoverage = (
  path: FlatPath,
  band: Bounds,
  coverage: Uint8Array,
  memory: RenderMemory,
  mode: CoverageMode,
  charges?: ScanCharges,
  thinSample?: number,
): void => {
  const pixels = bandPixels(band);
  memory.checkPixels(pixels);
  if (coverage.length !== pixels) {
    throw new RangeError('The coverage buffer must match the band.');
  }
  scanCoverageWith(path, pathBounds(path), band, coverage, memory, mode, false, charges, thinSample);
};
