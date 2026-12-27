import type { PathGeometry, Point, Segment, Subpath } from '../model/illustratorDocument.ts';
import type { AffineMatrix } from './transform.ts';
import type { GlyphOutline } from '@pdfwright/core';
import type { PaintPath } from '@pdfwright/core/inspect';

/** The subpaths of a glyph's outline, each point as `map` places it, added to `subpaths`; `GlyphOutline` closes every subpath with `h` and holds none without a segment. */
export const outlineSubpaths = ({ segments: letters, points }: GlyphOutline, map: (x: number, y: number) => Point, subpaths: Array<Subpath>): void => {
  let at = 0;
  const next = (): Point => {
    const point = map(points[at] ?? Number.NaN, points[at + 1] ?? Number.NaN);
    at += 2;
    return point;
  };
  let start: Point = [0, 0];
  let segments: Array<Segment> = [];
  for (const letter of letters) {
    if (letter === 'm') {
      start = next();
      segments = [];
    } else if (letter === 'l') {
      segments.push({ kind: 'line', to: next() });
    } else if (letter === 'q') {
      const control = next();
      segments.push({ kind: 'quadratic', control, to: next() });
    } else if (letter === 'c') {
      const control1 = next();
      const control2 = next();
      segments.push({ kind: 'curve', control1, control2, to: next() });
    } else {
      subpaths.push({ start, segments });
    }
  }
};

const mapPoint = ([a, b, c, d, e, f]: AffineMatrix, x: number, y: number): Point => [a * x + c * y + e, b * x + d * y + f];

interface MappedSubpath {
  readonly start: Point;
  readonly segments: Array<Segment>;
  closed: boolean;
}

// The subpaths of a path mapped by `matrix`, with whether `h` closes each (ISO 32000-1:2008, 8.5.2.1). A segment after `h` without `m` starts a subpath at the start of the one `h` closed; a subpath without a segment encloses nothing and is left out.
const subpathsOf = (path: PaintPath, matrix: AffineMatrix): Array<MappedSubpath> => {
  const subpaths: Array<MappedSubpath> = [];
  const { points } = path;
  let at = 0;
  const next = (): Point => {
    const point = mapPoint(matrix, points[at] ?? Number.NaN, points[at + 1] ?? Number.NaN);
    at += 2;
    return point;
  };
  let start: Point | undefined;
  let current: MappedSubpath | undefined;
  const open = (): MappedSubpath => {
    if (current === undefined) {
      current = { start: start ?? [0, 0], segments: [], closed: false };
      subpaths.push(current);
    }
    return current;
  };
  for (const letter of path.segments) {
    if (letter === 'm') {
      start = next();
      current = undefined;
    } else if (letter === 'l') {
      open().segments.push({ kind: 'line', to: next() });
    } else if (letter === 'c') {
      const control1 = next();
      const control2 = next();
      open().segments.push({ kind: 'curve', control1, control2, to: next() });
    } else if (current !== undefined) {
      current.closed = true;
      current = undefined;
    }
  }
  return subpaths.filter(subpath => subpath.segments.length > 0);
};

/** Whether a path has a line or curve, without which it paints nothing, whether filled or stroked, and a clip of it hides everything under it. */
export const hasSegment = (path: PaintPath): boolean => path.segments.includes('l') || path.segments.includes('c');

/** A fill or clip geometry mapped by `matrix`, every subpath written closed, which encloses the same area (ISO 32000-1:2008, 8.5.3.1); undefined for a path without a segment. */
export const areaOf = (path: PaintPath, matrix: AffineMatrix): PathGeometry | undefined => {
  const subpaths: Array<Subpath> = subpathsOf(path, matrix).map(({ start, segments }) => ({ start, segments }));
  if (subpaths.length === 0) {
    return undefined;
  }
  return path.rule === 'even-odd' ? { subpaths, fillRule: 'evenodd' } : { subpaths };
};

/** The geometry of a stroke, or of a fill painted with one, mapped by `matrix`, with each subpath that `h` does not close marked open, which a fill closes by itself; undefined for a path without a segment. */
export const strokeGeometryOf = (path: PaintPath, matrix: AffineMatrix): PathGeometry | undefined => {
  const subpaths: Array<Subpath> = subpathsOf(path, matrix).map(({ start, segments, closed }) => (closed ? { start, segments } : { start, segments, closed }));
  if (subpaths.length === 0) {
    return undefined;
  }
  return path.rule === 'even-odd' ? { subpaths, fillRule: 'evenodd' } : { subpaths };
};
