import type { Bounds, Vector } from '../geometry/bounds.ts';
import type { Coordinate, Item, PathItem } from '../model/illustratorDocument.ts';

import { formatLength, formatNumber } from '@pdfwright/core';

import { itemBounds, unionBounds, writtenItem } from '../geometry/bounds.ts';
import { coordinateNumber } from '../model/coordinateNumber.ts';
import { matrixCorners } from '../model/rasterMatrix.ts';

/** A coordinate or length as the page writes it at `fractionDigits`. */
export const writtenNumber = (value: Coordinate, fractionDigits: number): number =>
  Number(typeof value === 'number' ? formatNumber(value, fractionDigits) : formatLength(value, fractionDigits));

// What one paint covers, as the model gives it or as the page writes it, whether it is a line of width 0, and for a raster its matrix turns or skews, the four corners of its parallelogram in order around it.
interface Mark {
  readonly bounds: Bounds;
  readonly hairline: boolean;
  readonly corners?: readonly [Vector, Vector, Vector, Vector];
}

/** An item measured once, for every page to be judged against. */
export interface MeasuredItem {
  readonly item: Item;
  readonly bounds: Bounds;
  /** Each of its paints as given and as written; empty for a group, which paints what its items do; for a clipping group with items, its clipping path alone, inside which its items paint. */
  readonly marks: ReadonlyArray<readonly [given: Mark, written: Mark]>;
  readonly children: ReadonlyArray<MeasuredItem> | undefined;
}

// Each subpath of a path is filled and stroked by itself, so that a line among areas keeps its own bounds.
const pathParts = ({ geometry, fill, stroke }: PathItem): ReadonlyArray<PathItem> =>
  geometry.subpaths.flatMap((subpath): ReadonlyArray<PathItem> => {
    const part = { kind: 'path', geometry: { subpaths: [subpath] } } as const;
    return [...(fill === undefined ? [] : [{ ...part, fill }]), ...(stroke === undefined ? [] : [{ ...part, stroke }])];
  });

const markOf = (item: Item): Mark | undefined => {
  const bounds = itemBounds(item);
  if (item.kind === 'raster' && item.matrix !== undefined && (coordinateNumber(item.matrix[1]) !== 0 || coordinateNumber(item.matrix[2]) !== 0)) {
    return bounds && { bounds, hairline: false, corners: matrixCorners(item.matrix) };
  }
  return bounds && { bounds, hairline: item.kind === 'path' && item.stroke !== undefined && coordinateNumber(item.stroke.width) === 0 };
};

/** Measures items as given and in the numbers the page writes at `fractionDigits`, where points and stroke widths are each rounded; an item without bounds draws nothing and is left out. */
export const measureItems = (items: ReadonlyArray<Item>, fractionDigits: number): Array<MeasuredItem> => {
  const number = (value: Coordinate): number => writtenNumber(value, fractionDigits);
  const written = (item: Item): Item =>
    writtenItem(item, {
      point: ([x, y]) => [number(x), number(y)],
      width: number,
      raster: ({ bounds, matrix }) =>
        matrix === undefined
          ? { bounds: { x: number(bounds.x), y: number(bounds.y), width: number(bounds.width), height: number(bounds.height) } }
          : { matrix: [number(matrix[0]), number(matrix[1]), number(matrix[2]), number(matrix[3]), number(matrix[4]), number(matrix[5])] },
    });
  const measured: Array<MeasuredItem> = [];
  for (const item of items) {
    // A clipping group is its clip's one mark with its items measured within; one with no items stays a leaf, drawn wherever its clip reaches.
    if (item.kind === 'clipGroup' && item.items.length > 0) {
      const [given, asWritten] = [markOf(item), markOf(written(item))];
      if (given !== undefined && asWritten !== undefined) {
        measured.push({ item, bounds: given.bounds, marks: [[given, asWritten]], children: measureItems(item.items, fractionDigits) });
      }
      continue;
    }
    if (item.kind === 'group') {
      const children = measureItems(item.items, fractionDigits);
      const bounds = unionBounds(children.map(child => child.bounds));
      if (bounds !== undefined) {
        measured.push({ item, bounds, marks: [], children });
      }
      continue;
    }
    const marks = (item.kind === 'path' ? pathParts(item) : [item]).flatMap((part): Array<readonly [Mark, Mark]> => {
      const [given, asWritten] = [markOf(part), markOf(written(part))];
      return given === undefined || asWritten === undefined ? [] : [[given, asWritten]];
    });
    const bounds = itemBounds(item);
    if (bounds !== undefined) {
      measured.push({ item, bounds, marks, children: undefined });
    }
  }
  return measured;
};

// Above what binary rounding leaves in a sum of coordinates, and below the digits a page writes by default.
const NOISE = 1e-9;

// ISO 32000-1:2008, 8.4.3.2 and 8.5.3.1: a line of width 0, and a fill of no extent along an axis, paint the pixels they lie on, so one on the edge of a page paints there, up to `slack` past it, while an area that only touches the edge paints beyond it.
// A turned or skewed raster's parallelogram is kept off a page its bounds reach when one of its two edge normals separates them too, which with the axes decides whether two convex polygons overlap (the separating axis theorem); along a normal of length `scale`, every distance and so every tolerance is `scale` times as long.
const paintsIn = ({ bounds, hairline, corners }: Mark, page: Bounds, slack = NOISE): boolean => {
  const reaches = (low: number, high: number, from: number, to: number, scale = 1): boolean => {
    const least = hairline || high - low <= NOISE * scale ? -slack * scale : NOISE * scale;
    return to - low > least && high - from > least;
  };
  if (!reaches(bounds.minX, bounds.maxX, page.minX, page.maxX) || !reaches(bounds.minY, bounds.maxY, page.minY, page.maxY)) {
    return false;
  }
  if (corners === undefined) {
    return true;
  }
  const [origin, row, , column] = corners;
  const pageCorners = [
    [page.minX, page.minY],
    [page.maxX, page.minY],
    [page.maxX, page.maxY],
    [page.minX, page.maxY],
  ] as const;
  return [row, column].every(([x, y]) => {
    const normal = [origin[1] - y, x - origin[0]] as const;
    const scale = Math.sqrt(normal[0] * normal[0] + normal[1] * normal[1]);
    const project = (points: ReadonlyArray<Vector>): Vector => {
      const along = points.map(([pointX, pointY]) => normal[0] * pointX + normal[1] * pointY);
      return [Math.min(...along), Math.max(...along)];
    };
    const [low, high] = project(corners);
    const [from, to] = project(pageCorners);
    return scale === 0 || reaches(low, high, from, to, scale);
  });
};

/** A page's MediaBox in model coordinates, as the model gives it and from the numbers the page writes at `fractionDigits`. */
export interface PageFrame {
  readonly given: Bounds;
  readonly written: Bounds;
  readonly fractionDigits: number;
}

/**
 * The measured items that paint on a page: those one of whose paints reaches inside its MediaBox both as given and as written, so that neither an item that rounding alone brings onto the page nor one it takes off is drawn. A group or clipping group keeps only its items that do, and a clipping group is left out where its clip does not reach, or where it has items and none of them do.
 * A line on the edge as given can be written up to two units of the last digit past it, since its place, the page's place and the page's size are each rounded.
 */
export const itemsOnPage = (measured: ReadonlyArray<MeasuredItem>, page: PageFrame): Array<{ readonly item: Item; readonly bounds: Bounds }> => {
  const slack = 2 / Number(`1e${String(page.fractionDigits)}`) + NOISE;
  const paints = (marks: MeasuredItem['marks']): boolean =>
    marks.some(([given, written]) => paintsIn(given, page.given) && paintsIn(written, page.written, slack));
  return measured.flatMap(({ item, bounds, marks, children }) => {
    if ((item.kind !== 'group' && item.kind !== 'clipGroup') || children === undefined) {
      return paints(marks) ? [{ item, bounds }] : [];
    }
    // ISO 32000-1:2008, 8.5.4: the clip bounds what its items can paint, so a clipping group paints on a page only where its clip and one of its items each reach; it keeps the clip's bounds, and its items and clip are each judged by their own.
    if (item.kind === 'clipGroup' && !paints(marks)) {
      return [];
    }
    const kept = itemsOnPage(children, page);
    const keptBounds = item.kind === 'clipGroup' && kept.length > 0 ? bounds : unionBounds(kept.map(child => child.bounds));
    // The kept items are in order, so they are the group's own only when each is the item at its place; a filtered group inside is another object.
    const whole = kept.length === item.items.length && kept.every((child, index) => child.item === item.items[index]);
    return keptBounds === undefined ? [] : [{ item: whole ? item : { ...item, items: kept.map(child => child.item) }, bounds: keptBounds }];
  });
};
