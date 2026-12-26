import type { PathGeometry, Point, Segment, Subpath } from '../model/illustratorDocument.ts';
import type { AffineMatrix, RefusedConstruct } from './convertPageToItems.ts';
import type { GlyphOutline } from '@pdfwright/core';
import type { PaintGlyph } from '@pdfwright/core/inspect';

import { compose } from './transform.ts';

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

const glyphHasSegment = ({ outline }: PaintGlyph): boolean => outline?.kind === 'outline' && /[lqc]/v.test(outline.path.segments);

/**
 * Why the glyphs of a text paint or text clip cannot be converted, or undefined where each has a known position and an outline:
 * `geometry-not-finite` where the walk gives no glyphs, as for a glyph whose matrix is not finite; otherwise, for the first glyph that cannot be, `text-outline-` and the reason its outline is unavailable, where `renderPage` draws a box in its place, or `text-position-unknown` where its position is unknown, which `renderPage` takes to be where the position was last known.
 */
export const glyphRefusal = (glyphs: ReadonlyArray<PaintGlyph> | undefined): RefusedConstruct | undefined => {
  if (glyphs === undefined) {
    return 'geometry-not-finite';
  }
  for (const { outline, positionKnown } of glyphs) {
    // The walk reads every glyph's outline under glyphOutlines `read`, which the converter asks for, so a glyph without one was not kept.
    if (outline?.kind !== 'outline') {
      return `text-outline-${outline?.reason ?? 'not-kept'}`;
    }
    if (!positionKnown) {
      return 'text-position-unknown';
    }
  }
  return undefined;
};

/** The control points of what `glyphGeometries` gives for the glyphs, counted without mapping them: each pair of an outline's coordinates is one, a subpath's start or the end or a control point of a segment. */
export const glyphPoints = (glyphs: ReadonlyArray<PaintGlyph>): number =>
  glyphs.reduce((total, { outline }) => (outline?.kind === 'outline' ? total + outline.path.points.length / 2 : total), 0);

/** Whether some glyph's outline has a segment, without which the glyphs paint nothing and a clip of them hides everything under it. */
export const glyphsHaveSegment = (glyphs: ReadonlyArray<PaintGlyph>): boolean => glyphs.some(glyphHasSegment);

/** The outline of each glyph with a contour, in content order, mapped to the page by its matrix (ISO 32000-1:2008, 9.2.4 and 9.4.4) and by `matrix`, each one path filled by the nonzero winding number rule (9.2.3) with its quadratic curves kept. */
export const glyphGeometries = (glyphs: ReadonlyArray<PaintGlyph>, matrix: AffineMatrix): Array<PathGeometry> => {
  const geometries: Array<PathGeometry> = [];
  for (const glyph of glyphs) {
    const subpaths: Array<Subpath> = [];
    if (glyph.outline?.kind === 'outline') {
      const [a, b, c, d, e, f] = compose(glyph.matrix, matrix);
      outlineSubpaths(glyph.outline.path, (x, y) => [a * x + c * y + e, b * x + d * y + f], subpaths);
    }
    if (subpaths.length > 0) {
      geometries.push({ subpaths });
    }
  }
  return geometries;
};

/** The clip of a text object's glyphs: every glyph's outline mapped as `glyphGeometries` maps it, as one path clipped by the nonzero winding number rule, as `renderPage` reads a text clip (ISO 32000-1:2008, 9.3.6); undefined where no glyph has a contour. */
export const glyphClip = (glyphs: ReadonlyArray<PaintGlyph>, matrix: AffineMatrix): PathGeometry | undefined => {
  const subpaths = glyphGeometries(glyphs, matrix).flatMap(geometry => geometry.subpaths);
  return subpaths.length === 0 ? undefined : { subpaths };
};
