import type { CubicSegment } from '../model/cubicSegments.ts';
import type { Anchor, Point, Subpath } from '../model/illustratorDocument.ts';

import { coordinateNumber } from '../model/coordinateNumber.ts';

type Vector = readonly [x: number, y: number];

const difference = (to: Point, from: Point): Vector => [
  coordinateNumber(to[0]) - coordinateNumber(from[0]),
  coordinateNumber(to[1]) - coordinateNumber(from[1]),
];

// The tangent at the first of the points, which points to the nearest one that differs from it, as a control point may lie on its own anchor; a zero vector when all are one point.
const tangent = ([at, ...others]: readonly [Point, ...ReadonlyArray<Point>]): Vector =>
  others.map(other => difference(other, at)).find(([x, y]) => x !== 0 || y !== 0) ?? [0, 0];

// A turn of less than 1 in 60, about 1°, counts as none, so that rounded coordinates do not make a corner of a tangent joint. `back` points against the direction the path arrives in.
const isSmooth = ([backX, backY]: Vector, [x, y]: Vector): boolean => {
  const along = -(backX * x + backY * y);
  return along > 0 && Math.abs(backX * y - backY * x) * 60 < along;
};

/**
 * The anchor each segment of a subpath ends on, with one more for the closing line when the writer adds one.
 * A segment's own `anchor` counts first. Any other is a corner, or, where the subpath says `anchors: 'tangent'`, smooth when the path goes through it without a turn; both ends of an open subpath are corners.
 */
export const subpathAnchors = (subpath: Subpath, segments: ReadonlyArray<CubicSegment>, closingLine: boolean): ReadonlyArray<Anchor> => {
  const { start } = subpath;
  const drawn: ReadonlyArray<CubicSegment> = closingLine ? [...segments, { kind: 'line', to: start }] : segments;
  if (subpath.anchors !== 'tangent') {
    return drawn.map(({ anchor }) => anchor ?? 'corner');
  }
  const tangents = drawn.map((segment, index) => {
    const from = drawn[index - 1]?.to ?? start;
    const controls = segment.kind === 'curve' ? ([segment.control1, segment.control2] as const) : ([] as const);
    return { leaving: tangent([from, ...controls, segment.to]), back: tangent([segment.to, ...controls.toReversed(), from]) };
  });
  return drawn.map(({ anchor }, index) => {
    if (anchor !== undefined) {
      return anchor;
    }
    const next = tangents[index + 1] ?? (subpath.closed === false ? undefined : tangents[0]);
    const here = tangents[index];
    return here !== undefined && next !== undefined && isSmooth(here.back, next.leaving) ? 'smooth' : 'corner';
  });
};
