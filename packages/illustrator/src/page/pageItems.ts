import type { Bounds } from '../geometry/bounds.ts';
import type { Coordinate, Item, PathItem } from '../model/illustratorDocument.ts';

import { formatLength, formatNumber } from '@pdfwright/core';

import { itemBounds, unionBounds, writtenItem } from '../geometry/bounds.ts';
import { coordinateNumber } from '../model/coordinateNumber.ts';

/** A coordinate or length as the page writes it at `fractionDigits`. */
export const writtenNumber = (value: Coordinate, fractionDigits: number): number =>
  Number(typeof value === 'number' ? formatNumber(value, fractionDigits) : formatLength(value, fractionDigits));

// What one paint covers, as the model gives it or as the page writes it, and whether it is a line of width 0.
interface Mark {
  readonly bounds: Bounds;
  readonly hairline: boolean;
}

/** An item measured once, for every page to be judged against. */
export interface MeasuredItem {
  readonly item: Item;
  readonly bounds: Bounds;
  /** Each of its paints as given and as written; empty for a group, which paints what its items do. */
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
  return bounds && { bounds, hairline: item.kind === 'path' && item.stroke !== undefined && coordinateNumber(item.stroke.width) === 0 };
};

/** Measures items as given and in the numbers the page writes at `fractionDigits`, where points and stroke widths are each rounded; an item without bounds draws nothing and is left out. */
export const measureItems = (items: ReadonlyArray<Item>, fractionDigits: number): Array<MeasuredItem> => {
  const number = (value: Coordinate): number => writtenNumber(value, fractionDigits);
  const written = (item: Item): Item =>
    writtenItem(item, {
      point: ([x, y]) => [number(x), number(y)],
      width: number,
      raster: ({ bounds: { x, y, width, height } }) => ({ x: number(x), y: number(y), width: number(width), height: number(height) }),
    });
  const measured: Array<MeasuredItem> = [];
  for (const item of items) {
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
const paintsIn = ({ bounds, hairline }: Mark, page: Bounds, slack = NOISE): boolean => {
  const reaches = (low: number, high: number, from: number, to: number): boolean => {
    const least = hairline || high - low <= NOISE ? -slack : NOISE;
    return to - low > least && high - from > least;
  };
  return reaches(bounds.minX, bounds.maxX, page.minX, page.maxX) && reaches(bounds.minY, bounds.maxY, page.minY, page.maxY);
};

/** A page's MediaBox in model coordinates, as the model gives it and from the numbers the page writes at `fractionDigits`. */
export interface PageFrame {
  readonly given: Bounds;
  readonly written: Bounds;
  readonly fractionDigits: number;
}

/**
 * The measured items that paint on a page: those one of whose paints reaches inside its MediaBox both as given and as written, so that neither an item that rounding alone brings onto the page nor one it takes off is drawn. A group keeps only its items that do.
 * A line on the edge as given can be written up to two units of the last digit past it, since its place, the page's place and the page's size are each rounded.
 */
export const itemsOnPage = (measured: ReadonlyArray<MeasuredItem>, page: PageFrame): Array<{ readonly item: Item; readonly bounds: Bounds }> => {
  const slack = 2 / Number(`1e${String(page.fractionDigits)}`) + NOISE;
  return measured.flatMap(({ item, bounds, marks, children }) => {
    if (item.kind !== 'group' || children === undefined) {
      return marks.some(([given, written]) => paintsIn(given, page.given) && paintsIn(written, page.written, slack)) ? [{ item, bounds }] : [];
    }
    const kept = itemsOnPage(children, page);
    const keptBounds = unionBounds(kept.map(child => child.bounds));
    // The kept items are in order, so they are the group's own only when each is the item at its place; a filtered group inside is another object.
    const whole = kept.length === item.items.length && kept.every((child, index) => child.item === item.items[index]);
    return keptBounds === undefined ? [] : [{ item: whole ? item : { ...item, items: kept.map(child => child.item) }, bounds: keptBounds }];
  });
};
