import type { AffineMatrix } from '../geometry/transform.ts';
import type { Stroke } from '../model/illustratorDocument.ts';
import type { PageStroke } from './pageDraws.ts';
import type { PaintLine } from '@pdfwright/core/inspect';

import { strokeGeometryOf } from '../geometry/pathGeometry.ts';
import { compose, dashRange, dependsOnPath, keepsStroke, penWidth, scaledDash } from '../geometry/transform.ts';
import { exceedsStrokeWidthLimit, strokeStyleProblem, vanishesOnPage } from '../model/validateDocument.ts';

import { glyphGeometries } from './convertText.ts';

// The cap, join, miter limit and dash of a stroke drawn under `matrix` as the model holds them, each only where it differs from the model's default; an empty dash array is a solid line whatever its phase (ISO 32000-1:2008, 8.4.3.6).
const strokeStyle = (line: PaintLine, matrix: AffineMatrix): Pick<Stroke, 'cap' | 'join' | 'miterLimit' | 'dash'> => ({
  ...(line.cap === 'butt' ? null : { cap: line.cap === 'projecting-square' ? 'projecting' : line.cap }),
  ...(line.join === 'miter' ? null : { join: line.join }),
  ...(line.miterLimit === 10 ? null : { miterLimit: line.miterLimit }),
  ...(line.dash.length === 0 ? null : { dash: scaledDash({ array: line.dash, phase: line.dashPhase }, matrix) }),
});

// Whether every geometry the stroke draws under `matrix` keeps its miter joins and dashes when stroked by `pen` as by one scale; nothing is mapped where that does not depend on it, and the glyphs of text one at a time, so that a refused paint holds none.
const keepsShape = ({ shape, line }: PageStroke, matrix: AffineMatrix, pen: AffineMatrix): boolean => {
  if (!dependsOnPath(line, pen)) {
    return true;
  }
  if ('segments' in shape) {
    const geometry = strokeGeometryOf(shape, matrix);
    return geometry === undefined || keepsStroke(geometry, line, pen);
  }
  return shape.every(glyph => glyphGeometries([glyph], matrix).every(geometry => keepsStroke(geometry, line, pen)));
};

/** The pen a stroke is written with: its matrix, from user space to model coordinates, and the one width it draws. */
export interface Pen {
  readonly matrix: AffineMatrix;
  readonly width: number;
}

/** The pen of the stroke under `matrix`, the page's space to model coordinates, or why it is not written: the pen is an ellipse whose edge moves by more than 0.01 pt between its axes (ISO 32000-1:2008, 8.4.3.2), the writer refuses its width, miter limit or dash, it moves a dash end by as much, or one of its miter joins (8.4.3.5) passes none of the three tests of `keepsStroke`. What takes constant time is judged first, and a dash by its range, so that a long dash costs a refused stroke nothing. */
export const penUnder = (stroke: PageStroke, matrix: AffineMatrix): Pen | 'stroke-transform' | 'stroke-width' | 'stroke-style' => {
  const { line, transform } = stroke;
  // ISO 32000-1:2008, 8.4.3.2: the pen of text too is in user space, which the paint's matrix maps to the page, not in text space.
  const pen = compose(transform, matrix);
  const width = penWidth(line.width, pen);
  if (width === undefined) {
    return 'stroke-transform';
  }
  if (exceedsStrokeWidthLimit(width) || vanishesOnPage(width)) {
    return 'stroke-width';
  }
  const { miterLimit, dash, dashPhase: phase } = line;
  if (strokeStyleProblem(dash.length === 0 ? { miterLimit } : { miterLimit, dash: scaledDash({ array: dashRange(dash), phase }, pen) }) !== undefined) {
    return 'stroke-style';
  }
  return keepsShape(stroke, matrix, pen) ? { matrix: pen, width } : 'stroke-transform';
};

/** The stroke of the model that a stroke of the page is with its pen. */
export const strokeOf = ({ line, paint, overprint }: PageStroke, { matrix, width }: Pen): Stroke => ({
  paint,
  width,
  ...(overprint ? { overprint } : null),
  ...strokeStyle(line, matrix),
});
