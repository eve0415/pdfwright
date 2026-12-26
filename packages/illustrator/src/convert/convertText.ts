import type { AffineMatrix } from '../geometry/transform.ts';
import type { PathGeometry, Subpath } from '../model/illustratorDocument.ts';
import type { RefusedConstruct } from './convertPageToItems.ts';
import type { PaintGlyph } from '@pdfwright/core/inspect';

import { outlineSubpaths } from '../geometry/pathGeometry.ts';
import { compose } from '../geometry/transform.ts';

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
