import type { Bounds, FlatPath, Point } from './path.ts';
import type { RenderMemory } from './renderMemory.ts';

import { allocate } from '../error/allocation.ts';

import { bandPixels, intersectBounds, pathBounds, pixelBounds } from './path.ts';

// A signed integer per cell keeps addition exact for the path's segment limit, regardless of edge order.
const AREA_UNIT = 4_294_967_296;
// At 64 midpoint samples each horizontal boundary contributes up to two levels of vertical quantization error to its pixel row.
const SUBROWS = 64;
// Accumulate mode scans a box of more cells one row at a time, reserving a row of cells and its edge records, where they take no more than the box's cells would.
const ROW_SCAN_CELLS = 16_384;
// The bytes the row scan holds for each edge that reaches the box's rows: its record and its slot in the edge list, about 74 bytes in V8, and its slots in the active list and the sort's scratch.
const ROW_EDGE_BYTES = 128;

export type CoverageMode = 'accumulate' | 'overlapping';

const round = (value: number): number => Math.floor(value + 0.5);
const height = (a: number, b: number): number => Math.abs(round(b * AREA_UNIT) - round(a * AREA_UNIT));
const add = (cells: Float64Array, index: number, delta: number): void => {
  cells[index] = (cells[index] ?? 0) + delta;
};

// An edge piece adds a trapezoid to its own cell and its full signed height to every cell to the right.
const addCell = (cells: Float64Array, row: number, column: number, width: number, area: number, cover: number): void => {
  add(cells, row + column, area);
  if (column + 1 < width) {
    add(cells, row + column + 1, cover - area);
  }
};

const addRow = (cells: Float64Array, row: number, box: Bounds, leftX: number, leftY: number, rightX: number, rightY: number, sign: number): void => {
  const { left, right } = box;
  if (leftX >= right) {
    return;
  }
  const width = right - left;
  if (rightX <= left) {
    add(cells, row, sign * height(leftY, rightY));
    return;
  }
  if (leftX === rightX) {
    const x = Math.floor(leftX);
    const cover = height(leftY, rightY);
    addCell(cells, row, x - left, width, sign * round(cover * (x + 1 - leftX)), sign * cover);
    return;
  }
  const dx = rightX - leftX;
  const yAt = (x: number): number => leftY + (rightY - leftY) * ((x - leftX) / dx);
  let x = Math.max(left, leftX);
  let y = leftX < left ? yAt(left) : leftY;
  if (leftX < left) {
    add(cells, row, sign * height(leftY, y));
  }

  for (let column = Math.floor(x); column < Math.min(right, Math.ceil(rightX)); column++) {
    const endX = Math.min(column + 1, rightX);
    const endY = endX === rightX ? rightY : yAt(endX);
    const cover = height(y, endY);
    const area = round(cover * ((column + 1 - x + (column + 1 - endX)) / 2));
    addCell(cells, row, column - left, width, sign * area, sign * cover);
    x = endX;
    y = endY;
  }
};

const xAt = (top: Point, bottom: Point, y: number): number => {
  const t = (y - top.y) / (bottom.y - top.y);
  return top.x * (1 - t) + bottom.x * t;
};

// The first and last cell of a row that its pieces may have added to: every cell they added to lies between them.
interface Touched {
  first: number;
  last: number;
}

// Adds the piece of the edge from `top` to `bottom` that lies in pixel row `y` to the row of cells starting at `row`, and widens `touched`, when given, to the cells it adds to.
const edgeRow = (cells: Float64Array, row: number, box: Bounds, y: number, top: Point, bottom: Point, sign: number, touched?: Touched): void => {
  const y0 = Math.max(y, top.y);
  const y1 = Math.min(y + 1, bottom.y);
  const x0 = y0 === top.y ? top.x : xAt(top, bottom, y0);
  const x1 = y1 === bottom.y ? bottom.x : xAt(top, bottom, y1);
  if (x0 <= x1) {
    addRow(cells, row, box, x0, y0 - y, x1, y1 - y, sign);
  } else {
    addRow(cells, row, box, x1, y1 - y, x0, y0 - y, sign);
  }
  if (touched !== undefined) {
    // addRow adds from the column of the piece's left end, or the first column when that lies left of the box, to the column after that of its right end, within the box.
    const lastColumn = box.right - box.left - 1;
    touched.first = Math.min(touched.first, Math.max(0, Math.floor(Math.min(x0, x1)) - box.left));
    touched.last = Math.max(touched.last, Math.min(lastColumn, Math.max(0, Math.floor(Math.max(x0, x1)) - box.left + 1)));
  }
};

const edge = (cells: Float64Array, box: Bounds, top: Point, bottom: Point, sign: number): void => {
  const first = Math.max(box.top, Math.floor(top.y));
  const end = Math.min(box.bottom, Math.ceil(bottom.y));
  const width = box.right - box.left;
  for (let y = first; y < end; y++) {
    edgeRow(cells, (y - box.top) * width, box, y, top, bottom, sign);
  }
};

type VisitEdge = (top: Point, bottom: Point, sign: number) => void;

const visitEdges = (path: FlatPath, visit: VisitEdge): void => {
  const addEdge = (a: Point, b: Point): void => {
    if (a.y < b.y) {
      visit(a, b, 1);
    } else if (a.y > b.y) {
      visit(b, a, -1);
    }
  };
  for (const { start, points } of path.subpaths) {
    let from = start;
    for (const to of points) {
      addEdge(from, to);
      from = to;
    }
    // ISO 32000-1:2008, 8.5.3.3.1.
    addEdge(from, start);
  }
};

interface Crossing {
  readonly top: Point;
  readonly bottom: Point;
  readonly sign: number;
  x: number;
  high: number;
  low: number;
}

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
    return round((255 * (samples * span)) / (AREA_UNIT * SUBROWS));
  }
  const cover = height(0, Math.min(y + 1, bottom) - y);
  const outside = Math.floor(right) === x ? round(cover * (x + 1 - right)) : 0;
  return round(255 * Math.min((cover - outside) / AREA_UNIT, 1));
};

/** The bytes the overlapping scan holds for each nonhorizontal edge that reaches the rows it scans: the edge's crossing record, about 88 bytes in V8, and its slots in the edge list, the active list and the sort's scratch. */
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

// Sort larger runs in eight linear passes over the bytes of an IEEE 754 key.
class CrossingOrder {
  private readonly starts = new Uint32Array(RADIX + 1);
  private readonly bits = new DataView(new ArrayBuffer(Float64Array.BYTES_PER_ELEMENT));
  private readonly scratch: Array<Crossing> = [];

  sort(crossings: Array<Crossing>, coordinate: (crossing: Crossing) => number): void {
    for (const crossing of crossings) {
      this.bits.setFloat64(0, coordinate(crossing));
      const high = this.bits.getUint32(0);
      const low = this.bits.getUint32(4);
      // Reverse negative encodings and place them before the nonnegative encodings.
      crossing.high = high >= 0x80_00_00_00 ? ~high : high ^ 0x80_00_00_00;
      crossing.low = high >= 0x80_00_00_00 ? ~low : low;
    }
    this.scratch.length = crossings.length;
    let ordered = crossings;
    let sorted = this.scratch;
    for (const word of ['low', 'high'] as const) {
      for (let shift = 0; shift < 32; shift += 8) {
        const starts = this.starts;
        starts.fill(0);
        for (const crossing of ordered) {
          const next = ((crossing[word] >>> shift) & 255) + 1;
          starts[next] = (starts[next] ?? 0) + 1;
        }
        for (let bucket = 0; bucket < RADIX; bucket++) {
          starts[bucket + 1] = (starts[bucket + 1] ?? 0) + (starts[bucket] ?? 0);
        }
        for (const crossing of ordered) {
          const bucket = (crossing[word] >>> shift) & 255;
          const index = starts[bucket] ?? 0;
          sorted[index] = crossing;
          starts[bucket] = index + 1;
        }
        [ordered, sorted] = [sorted, ordered];
      }
    }
  }
}

const sortCrossings = (crossings: Array<Crossing>, coordinate: (crossing: Crossing) => number, order: CrossingOrder): void => {
  // The native sort avoids fixed bucket work on small lists.
  if (crossings.length < 512) {
    crossings.sort((a, b) => coordinate(a) - coordinate(b));
  } else {
    order.sort(crossings, coordinate);
  }
};

const topOf = (crossing: Crossing): number => crossing.top.y;
const xOf = (crossing: Crossing): number => crossing.x;

/** Called with the number of active crossings before the overlapping scan sorts them in full, so that the work of the sort can be charged before it runs. */
export type ChargeSort = (crossings: number) => void;

// Crossings usually stay in order between neighbouring samples, so insertion takes up to four moves per crossing before a full sort.
const orderActive = (active: Array<Crossing>, order: CrossingOrder, chargeSort: ChargeSort | undefined): void => {
  let moves = 4 * active.length;
  for (let i = 1; i < active.length; i++) {
    const crossing = active[i];
    if (crossing === undefined) {
      continue;
    }
    let j = i;
    let before = active[j - 1];
    while (moves > 0 && before !== undefined && before.x > crossing.x) {
      active[j] = before;
      moves--;
      j--;
      before = active[j - 1];
    }
    active[j] = crossing;
    if (moves === 0) {
      chargeSort?.(active.length);
      sortCrossings(active, xOf, order);
      return;
    }
  }
};

const addSpan = (cells: Float64Array, box: Bounds, from: number, to: number): void => {
  const left = Math.max(box.left, from);
  const right = Math.min(box.right, to);
  if (left >= right) {
    return;
  }
  const width = box.right - box.left;
  const first = Math.floor(left);
  const last = Math.floor(right);
  addCell(cells, 0, first - box.left, width, round(AREA_UNIT * (first + 1 - left)), AREA_UNIT);
  if (last < box.right) {
    addCell(cells, 0, last - box.left, width, -round(AREA_UNIT * (last + 1 - right)), -AREA_UNIT);
  }
};

const scanOverlaps = (
  path: FlatPath,
  box: Bounds,
  band: Bounds,
  coverage: Uint8Array,
  chargeSort: ChargeSort | undefined,
  thinSample: number | undefined,
): void => {
  const edges: Array<Crossing> = [];
  visitEdges(path, (top, bottom, sign) => {
    if (top.y < box.bottom && bottom.y > box.top) {
      edges.push({ top, bottom, sign, x: 0, high: 0, low: 0 });
    }
  });
  const order = new CrossingOrder();
  sortCrossings(edges, topOf, order);
  const active: Array<Crossing> = [];
  const cells = allocate(Float64Array, box.right - box.left, 'the cells of a scanned row');
  const stride = band.right - band.left;
  const evenOdd = path.fillRule === 'even-odd';
  const thinRow = thinSample === undefined ? undefined : Math.floor(thinSample);
  let next = 0;
  // The least bottom among the active crossings: no crossing leaves the active list on a sample above it.
  let minBottom = Infinity;
  for (let row = box.top; row < box.bottom; row++) {
    if (active.length === 0) {
      // Rows that no edge reaches keep the zeros the coverage was filled with, so their samples, charged by no visit, are not taken.
      const waiting = edges[next];
      if (waiting === undefined) {
        return;
      }
      if (waiting.top.y >= row + 1) {
        row = Math.floor(waiting.top.y) - 1;
        continue;
      }
    }
    cells.fill(0);
    const visibleMidpoint = row === thinRow ? thinSample : undefined;
    const samples = visibleMidpoint === undefined ? SUBROWS : 1;
    for (let sample = 0; sample < samples; sample++) {
      const y = visibleMidpoint ?? row + (sample + 0.5) / SUBROWS;
      if (y >= minBottom) {
        let count = 0;
        minBottom = Infinity;
        for (const crossing of active) {
          if (y < crossing.bottom.y) {
            active[count++] = crossing;
            minBottom = Math.min(minBottom, crossing.bottom.y);
          }
        }
        if (count !== active.length) {
          active.length = count;
        }
      }
      let edge = edges[next];
      while (edge !== undefined && edge.top.y <= y) {
        if (y < edge.bottom.y) {
          active.push(edge);
          minBottom = Math.min(minBottom, edge.bottom.y);
        }
        edge = edges[++next];
      }
      for (const crossing of active) {
        // Interpolation can round a vertical edge's x by one unit in the last place, which would reorder coincident vertical edges, such as those the guard band projects onto one side, on every sample.
        crossing.x = crossing.top.x === crossing.bottom.x ? crossing.top.x : xAt(crossing.top, crossing.bottom, y);
      }
      orderActive(active, order, chargeSort);
      let winding = 0;
      let inside = false;
      let from = 0;
      for (const { x, sign } of active) {
        winding += sign;
        // ISO 32000-1:2008, 8.5.3.3.2 and 8.5.3.3.3.
        const filled = evenOdd ? winding !== 2 * Math.floor(winding / 2) : winding !== 0;
        if (inside && !filled) {
          addSpan(cells, box, from, x);
        } else if (!inside && filled) {
          from = x;
        }
        inside = filled;
      }
    }
    const offset = (row - band.top) * stride + box.left - band.left;
    let sum = 0;
    for (let x = 0; x < cells.length; x++) {
      sum += cells[x] ?? 0;
      coverage[offset + x] = round((255 * sum) / (AREA_UNIT * SUBROWS));
    }
  }
};

// The coverage byte of a cell whose running sum of signed area is `sum`, by the fill rule, per ISO 32000-1:2008, 8.5.3.3.2 and 8.5.3.3.3.
const accumulatedByte = (sum: number, evenOdd: boolean): number => {
  const area = Math.abs(sum) / AREA_UNIT;
  const parity = area - 2 * Math.floor(area / 2);
  return round(255 * (evenOdd ? Math.min(parity, 2 - parity) : Math.min(area, 1)));
};

interface RowEdge {
  readonly top: Point;
  readonly bottom: Point;
  readonly sign: number;
  // The first pixel row of the box the edge reaches, and the row after its last.
  readonly first: number;
  readonly end: number;
}

const rowEdges = (path: FlatPath, box: Bounds, visit: (top: Point, bottom: Point, sign: number, first: number, end: number) => void): void => {
  visitEdges(path, (top, bottom, sign) => {
    const first = Math.max(box.top, Math.floor(top.y));
    const end = Math.min(box.bottom, Math.ceil(bottom.y));
    if (first < end) {
      visit(top, bottom, sign, first, end);
    }
  });
};

// The scratch the row scan of `box` holds, a row of cells and ROW_EDGE_BYTES for each edge reaching the box's rows, when accumulate mode scans it one row at a time: a box of more than ROW_SCAN_CELLS cells whose row scratch is no more than the eight bytes per cell of the whole box.
const rowScanBytes = (path: FlatPath, box: Bounds, width: number, height: number): number | undefined => {
  if (width * height <= ROW_SCAN_CELLS) {
    return undefined;
  }
  let count = 0;
  rowEdges(path, box, () => {
    count++;
  });
  const bytes = width * Float64Array.BYTES_PER_ELEMENT + count * ROW_EDGE_BYTES;
  return bytes <= width * height * Float64Array.BYTES_PER_ELEMENT ? bytes : undefined;
};

// Accumulate mode one row at a time: each edge adds to a row the pieces edge() adds to that row of the box's cells, and the cells hold integers, whose sums are exact in any order, so each row sums to what the box's cells give it.
// Each subpath is closed, so a row's pieces sum to 0 unless one reaches the last column, where addRow drops the rest of its cover; the cells outside the touched range therefore keep the coverage 0 already written, and only the cells within it are summed and cleared for the next row.
const scanRows = (path: FlatPath, box: Bounds, band: Bounds, coverage: Uint8Array): void => {
  const edges: Array<RowEdge> = [];
  rowEdges(path, box, (top, bottom, sign, first, end) => {
    edges.push({ top, bottom, sign, first, end });
  });
  edges.sort((a, b) => a.first - b.first);
  const width = box.right - box.left;
  const cells = allocate(Float64Array, width, 'the cells of a scanned row');
  const stride = band.right - band.left;
  const evenOdd = path.fillRule === 'even-odd';
  const touched: Touched = { first: Infinity, last: -Infinity };
  const active: Array<RowEdge> = [];
  let next = 0;
  for (let y = box.top; y < box.bottom; y++) {
    let count = 0;
    for (const rowEdge of active) {
      if (rowEdge.end > y) {
        active[count++] = rowEdge;
      }
    }
    if (count !== active.length) {
      active.length = count;
    }
    let waiting = edges[next];
    while (waiting !== undefined && waiting.first <= y) {
      active.push(waiting);
      waiting = edges[++next];
    }
    if (active.length === 0) {
      // Rows that no edge reaches keep the zeros the coverage was filled with.
      if (waiting === undefined) {
        return;
      }
      y = waiting.first - 1;
      continue;
    }
    for (const { top, bottom, sign } of active) {
      edgeRow(cells, 0, box, y, top, bottom, sign, touched);
    }
    const offset = (y - band.top) * stride + box.left - band.left;
    let sum = 0;
    for (let x = touched.first; x <= touched.last; x++) {
      sum += cells[x] ?? 0;
      cells[x] = 0;
      coverage[offset + x] = accumulatedByte(sum, evenOdd);
    }
    touched.first = Infinity;
    touched.last = -Infinity;
  }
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
 * Overlapping mode keeps the crossings of each sample in order by insertion, up to four moves per active crossing; past that it sorts them in full, calling `chargeSort` with their number before each such sort.
 */
export const scanCoverage = (
  path: FlatPath,
  band: Bounds,
  coverage: Uint8Array,
  memory: RenderMemory,
  mode: CoverageMode,
  chargeSort?: ChargeSort,
  thinSample?: number,
): void => {
  const pixels = bandPixels(band);
  memory.checkPixels(pixels);
  if (coverage.length !== pixels) {
    throw new RangeError('The coverage buffer must match the band.');
  }
  const box = intersectBounds(band, pixelBounds(pathBounds(path)));
  const width = box.right - box.left;
  const height = box.bottom - box.top;
  if (width === 0 || height === 0) {
    coverage.fill(0);
    return;
  }
  const overlapping = mode === 'overlapping';
  const rowBytes = overlapping ? undefined : rowScanBytes(path, box, width, height);
  const scratch = overlapping
    ? width * Float64Array.BYTES_PER_ELEMENT + RADIX_BYTES + crossingCount(path, box) * CROSSING_BYTES
    : (rowBytes ?? width * height * Float64Array.BYTES_PER_ELEMENT);
  memory.withBytes(scratch, () => {
    coverage.fill(0);
    if (overlapping) {
      scanOverlaps(path, box, band, coverage, chargeSort, thinSample);
      return;
    }
    if (rowBytes !== undefined) {
      scanRows(path, box, band, coverage);
      return;
    }
    const cells = allocate(Float64Array, width * height, "the cells of a path's box");
    visitEdges(path, (top, bottom, sign) => {
      edge(cells, box, top, bottom, sign);
    });
    const stride = band.right - band.left;
    const evenOdd = path.fillRule === 'even-odd';
    for (let row = 0; row < height; row++) {
      let sum = 0;
      const offset = (row + box.top - band.top) * stride + box.left - band.left;
      for (let x = 0; x < width; x++) {
        sum += cells[row * width + x] ?? 0;
        coverage[offset + x] = accumulatedByte(sum, evenOdd);
      }
    }
  });
};
