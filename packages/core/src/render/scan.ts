import type { Bounds, FlatPath, Point } from './path.ts';
import type { RenderMemory } from './renderMemory.ts';

import { bandPixels, intersectBounds, pathBounds, pixelBounds } from './path.ts';

// A signed integer per cell keeps addition exact for the path's segment limit, regardless of edge order.
const AREA_UNIT = 4_294_967_296;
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

const edge = (cells: Float64Array, box: Bounds, top: Point, bottom: Point, sign: number): void => {
  const first = Math.max(box.top, Math.floor(top.y));
  const end = Math.min(box.bottom, Math.ceil(bottom.y));
  const width = box.right - box.left;
  const xAt = (y: number): number => {
    const t = (y - top.y) / (bottom.y - top.y);
    return top.x * (1 - t) + bottom.x * t;
  };
  for (let y = first; y < end; y++) {
    const y0 = Math.max(y, top.y);
    const y1 = Math.min(y + 1, bottom.y);
    const x0 = y0 === top.y ? top.x : xAt(y0);
    const x1 = y1 === bottom.y ? bottom.x : xAt(y1);
    const row = (y - box.top) * width;
    if (x0 <= x1) {
      addRow(cells, row, box, x0, y0 - y, x1, y1 - y, sign);
    } else {
      addRow(cells, row, box, x1, y1 - y, x0, y0 - y, sign);
    }
  }
};

const accumulate = (cells: Float64Array, box: Bounds, path: FlatPath): void => {
  const addEdge = (a: Point, b: Point): void => {
    if (a.y < b.y) {
      edge(cells, box, a, b, 1);
    } else if (a.y > b.y) {
      edge(cells, box, b, a, -1);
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

/**
 * Writes one byte of coverage per pixel in the band, including zeros outside the path.
 * Scratch is one 8-byte signed area delta per pixel in the intersection of the band and path box.
 * Area is integrated before applying the winding rule, so different windings within one pixel can approximate coverage.
 */
export const scanCoverage = (path: FlatPath, band: Bounds, coverage: Uint8Array, memory: RenderMemory): void => {
  const pixels = bandPixels(band);
  memory.checkPixels(pixels);
  if (coverage.length !== pixels) {
    throw new RangeError('The coverage buffer must match the band.');
  }
  const box = intersectBounds(band, pixelBounds(pathBounds(path)));
  const width = box.right - box.left;
  const height = box.bottom - box.top;
  memory.withBytes(width * height * Float64Array.BYTES_PER_ELEMENT, () => {
    coverage.fill(0);
    if (width === 0 || height === 0) {
      return;
    }
    const cells = new Float64Array(width * height);
    accumulate(cells, box, path);
    const stride = band.right - band.left;
    const evenOdd = path.fillRule === 'even-odd';
    for (let row = 0; row < height; row++) {
      let sum = 0;
      const offset = (row + box.top - band.top) * stride + box.left - band.left;
      for (let x = 0; x < width; x++) {
        sum += cells[row * width + x] ?? 0;
        // ISO 32000-1:2008, 8.5.3.3.2 and 8.5.3.3.3.
        const area = Math.abs(sum) / AREA_UNIT;
        const parity = area - 2 * Math.floor(area / 2);
        coverage[offset + x] = round(255 * (evenOdd ? Math.min(parity, 2 - parity) : Math.min(area, 1)));
      }
    }
  });
};
