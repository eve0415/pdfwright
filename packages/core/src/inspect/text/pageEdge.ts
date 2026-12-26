import type { Quad } from '../../content/clip.ts';
import type { Point } from '../../content/path.ts';
import type { PageText } from './extractText.ts';

/** The part of the page that is seen, [llx lly urx ury] in its default user space. */
export type PageBox = readonly [number, number, number, number];

/** The CropBox reduced to the MediaBox. ISO 32000-1:2008, 14.11.2.1: "The crop, bleed, trim, and art boxes shall not ordinarily extend beyond the boundaries of the media box. If they do, they are effectively reduced to their intersection with the media box." */
export const visibleBox = ({ cropBox, mediaBox }: Pick<PageText, 'cropBox' | 'mediaBox'>): PageBox | undefined => {
  if (cropBox === undefined || mediaBox === undefined) {
    return cropBox ?? mediaBox;
  }
  return [Math.max(cropBox[0], mediaBox[0]), Math.max(cropBox[1], mediaBox[1]), Math.min(cropBox[2], mediaBox[2]), Math.min(cropBox[3], mediaBox[3])];
};

const inBox = ([left, bottom, right, top]: PageBox, x: number, y: number): boolean => x >= left && x <= right && y >= bottom && y <= top;

/** Whether the box holds the whole quad, as it holds the convex quad's corners. */
export const boxHolds = (box: PageBox, [x0, y0, x1, y1, x2, y2, x3, y3]: Quad): boolean =>
  inBox(box, x0, y0) && inBox(box, x1, y1) && inBox(box, x2, y2) && inBox(box, x3, y3);

/** The corners of a convex polygon in order, none for an empty one. */
export type Polygon = ReadonlyArray<Point>;

// The part of a convex polygon where the coordinate `axis` is at least, or for `side` 'below' at most, `limit`. The coordinate of a corner made on the limit is the limit exactly, and its other coordinate stays between those of the corners it lies between. A corner that is not a number is outside.
const cutAt = (polygon: Polygon, { axis, limit, side }: { axis: 0 | 1; limit: number; side: 'above' | 'below' }): Polygon => {
  const kept: Array<Point> = [];
  const other = axis === 0 ? 1 : 0;
  const within = (point: Point): boolean => (side === 'above' ? point[axis] >= limit : point[axis] <= limit);
  let previous = polygon.at(-1);
  for (const point of polygon) {
    if (previous !== undefined && within(previous) !== within(point)) {
      const share = (limit - previous[axis]) / (point[axis] - previous[axis]);
      const across = previous[other] + share * (point[other] - previous[other]);
      const at = Math.min(Math.max(previous[other], point[other]), Math.max(Math.min(previous[other], point[other]), across));
      kept.push(axis === 0 ? [limit, at] : [at, limit]);
    }
    if (within(point)) {
      kept.push(point);
    }
    previous = point;
  }
  return kept;
};

/** The part of a quad that lies in the box, its edges included. */
export const partInBox = ([x0, y0, x1, y1, x2, y2, x3, y3]: Quad, [left, bottom, right, top]: PageBox): Polygon => {
  let part: Polygon = [
    [x0, y0],
    [x1, y1],
    [x2, y2],
    [x3, y3],
  ];
  part = cutAt(part, { axis: 0, limit: left, side: 'above' });
  part = cutAt(part, { axis: 0, limit: right, side: 'below' });
  part = cutAt(part, { axis: 1, limit: bottom, side: 'above' });
  return cutAt(part, { axis: 1, limit: top, side: 'below' });
};

/** Whether a quad reaches past the edges of the box into it: the part in the box is convex, so it lies on the edges alone only when all of it lies on one of them. */
export const reachesInto = (quad: Quad, box: PageBox): boolean => {
  const part = partInBox(quad, box);
  const [left, bottom, right, top] = box;
  return part.some(([x]) => x > left) && part.some(([x]) => x < right) && part.some(([, y]) => y > bottom) && part.some(([, y]) => y < top);
};

// The value a share of the way from `low` to `high`, `high` itself at the whole way, which the rounding of the product could miss.
const between = (low: number, high: number, share: number): number => (share === 1 ? high : low + (high - low) * share);

/** Whether some point of a grid spread evenly over a convex polygon, its edges included, passes the test: `samples` points across it at each of `samples` heights, tested in order up to the first that does. */
export const somePoint = (polygon: Polygon, samples: number, test: (x: number, y: number) => boolean): boolean => {
  const ys = polygon.map(([, y]) => y);
  const [low, high] = [Math.min(...ys), Math.max(...ys)];
  for (let row = 0; row < samples; row++) {
    const y = between(low, high, row / (samples - 1));
    let [left, right] = [Infinity, -Infinity];
    let previous = polygon.at(-1);
    for (const point of polygon) {
      if (previous !== undefined && y >= Math.min(previous[1], point[1]) && y <= Math.max(previous[1], point[1])) {
        const level = previous[1] === point[1];
        const x = level ? previous[0] : between(previous[0], point[0], (y - previous[1]) / (point[1] - previous[1]));
        left = Math.min(left, x, level ? point[0] : x);
        right = Math.max(right, x, level ? point[0] : x);
      }
      previous = point;
    }
    for (let column = 0; left <= right && column < samples; column++) {
      if (test(between(left, right, column / (samples - 1)), y)) {
        return true;
      }
    }
  }
  return false;
};

/** The boxes of a glyph that what hides it is measured against, as GlyphGeometry gives them. */
export interface GlyphBoxes {
  readonly core: Quad;
  readonly inner: Quad;
}
