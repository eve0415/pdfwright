import type { CubicSegment } from '../geometry/cubicSegments.ts';
import type { Anchor, Point, Subpath } from '../model/illustratorDocument.ts';

type Vector = readonly [x: number, y: number];

const difference = (to: Vector, from: Vector): Vector => [to[0] - from[0], to[1] - from[1]];

// The tangent at the first of the points, which points to the nearest one that differs from it, as a control point may lie on its own anchor; a zero vector when all are one point.
const tangent = ([at, ...others]: readonly [Vector, ...ReadonlyArray<Vector>]): Vector =>
  others.map(other => difference(other, at)).find(([x, y]) => x !== 0 || y !== 0) ?? [0, 0];

// A turn of less than 1 in 60, about 1°, counts as none, so that rounded coordinates do not make a corner of a tangent joint. `back` points against the direction the path arrives in.
const isSmooth = ([backX, backY]: Vector, [x, y]: Vector): boolean => {
  const along = -(backX * x + backY * y);
  return along > 0 && Math.abs(backX * y - backY * x) * 60 < along;
};

/**
 * The anchor each segment of a subpath ends on, with one more for the closing line when the writer adds one.
 * A segment's own `anchor` counts first. Any other is a corner, or, where the subpath says `anchors: 'tangent'`, smooth when the path goes through it without a turn; both ends of an open subpath are corners.
 * `written` gives a point as the native copy writes it, so that points that differ by less than its precision are one point here too.
 */
export const subpathAnchors = (
  subpath: Subpath,
  segments: ReadonlyArray<CubicSegment>,
  { closingLine, written }: { readonly closingLine: boolean; readonly written: (point: Point) => Vector },
): ReadonlyArray<Anchor> => {
  const { start } = subpath;
  const drawn: ReadonlyArray<CubicSegment> = closingLine ? [...segments, { kind: 'line', to: start }] : segments;
  if (subpath.anchors !== 'tangent') {
    return drawn.map(({ anchor }) => anchor ?? 'corner');
  }
  const tangents = drawn.map((segment, index) => {
    const [from, to] = [written(drawn[index - 1]?.to ?? start), written(segment.to)];
    const controls = segment.kind === 'curve' ? [written(segment.control1), written(segment.control2)] : [];
    return { leaving: tangent([from, ...controls, to]), back: tangent([to, ...controls.toReversed(), from]) };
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
