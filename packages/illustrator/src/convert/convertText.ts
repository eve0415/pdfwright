import type { PathGeometry, Point, Segment, Subpath } from '../model/illustratorDocument.ts';
import type { AffineMatrix, RefusedConstruct } from './convertPageToItems.ts';
import type { GlyphOutline } from '@pdfwright/core';
import type { PaintGlyph } from '@pdfwright/core/inspect';

import { compose } from './transform.ts';

// The subpaths of a glyph's outline in glyph space mapped by `matrix`, each closed by `h` as GlyphOutline closes every one; a subpath without a segment encloses nothing and is left out.
const subpathsOf = ({ segments: letters, points }: GlyphOutline, [a, b, c, d, e, f]: AffineMatrix, subpaths: Array<Subpath>): void => {
  let at = 0;
  const next = (): Point => {
    const x = points[at] ?? Number.NaN;
    const y = points[at + 1] ?? Number.NaN;
    at += 2;
    return [a * x + c * y + e, b * x + d * y + f];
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
      if (segments.length > 0) {
        subpaths.push({ start, segments });
      }
      segments = [];
    }
  }
};

/** Whether a glyph's outline has a segment, without which it encloses no area. */
const hasSegment = ({ outline }: PaintGlyph): boolean => outline?.kind === 'outline' && /[lqc]/v.test(outline.path.segments);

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

/** The control points of what `glyphGeometries` gives for the glyphs, counted from their outlines without mapping them: for each subpath with a segment, its start and 1, 2 or 3 for each line, quadratic or cubic curve. */
export const glyphPoints = (glyphs: ReadonlyArray<PaintGlyph>): number => {
  let total = 0;
  for (const { outline } of glyphs) {
    if (outline?.kind !== 'outline') {
      continue;
    }
    let subpath = 0;
    for (const letter of outline.path.segments) {
      if (letter === 'm') {
        subpath = 0;
      } else if (letter === 'l') {
        subpath += 1;
      } else if (letter === 'q') {
        subpath += 2;
      } else if (letter === 'c') {
        subpath += 3;
      } else {
        total += subpath === 0 ? 0 : subpath + 1;
        subpath = 0;
      }
    }
  }
  return total;
};

/** Whether some glyph's outline encloses area. */
export const glyphsEncloseArea = (glyphs: ReadonlyArray<PaintGlyph>): boolean => glyphs.some(hasSegment);

/** The outline of each glyph with a contour, in content order, mapped to the page by its matrix (ISO 32000-1:2008, 9.2.4 and 9.4.4) and by `matrix`, each one path filled by the nonzero winding number rule (9.2.3) with its quadratic curves kept. */
export const glyphGeometries = (glyphs: ReadonlyArray<PaintGlyph>, matrix: AffineMatrix): Array<PathGeometry> => {
  const geometries: Array<PathGeometry> = [];
  for (const glyph of glyphs) {
    const subpaths: Array<Subpath> = [];
    if (glyph.outline?.kind === 'outline') {
      subpathsOf(glyph.outline.path, compose(glyph.matrix, matrix), subpaths);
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
