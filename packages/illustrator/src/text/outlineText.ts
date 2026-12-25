import type { AffineMatrix } from '../convert/convertPageToItems.ts';
import type { Fill, Group, PathGeometry, PathItem, Point, Segment, Stroke, Subpath } from '../model/illustratorDocument.ts';
import type { GlyphOutline, OpenTypeFont, TextGlyph } from '@pdfwright/core';

import { InvalidArgumentError } from '@pdfwright/core';

import { DEFAULT_MAX_ITEM_POINTS, ItemPoints, limit, matrixOf } from '../convert/convertOptions.ts';
import { keepsStroke, penWidth, scaledDash } from '../convert/transform.ts';
import { IllustratorUnsupportedFeatureError } from '../error/illustratorUnsupportedFeatureError.ts';
import { coordinateNumber } from '../model/coordinateNumber.ts';

/** How `outlineText` sets a label and paints its glyphs. */
export interface OutlineTextOptions {
  /** The font size in points, a finite number of 0 or more, as `textWidth` takes it. */
  readonly fontSize: number;
  /** Maps the run's space, in points with y up and the run's origin at 0 0, to model coordinates. Its entries and its determinant must be finite, and its determinant not zero. */
  readonly matrix: AffineMatrix;
  /** The fill of every glyph. At least one of `fill` and `stroke` is required. */
  readonly fill?: Fill;
  /** The stroke of every glyph, its width and dash in the run's space: they are written times the mean of `matrix`'s two scales, or refused where `matrix` scales them unevenly. */
  readonly stroke?: Stroke;
  /** As `show`'s option of that name: attached marks placed over their base, the default, or drawn after it at their nominal advances. */
  readonly marks?: 'place' | 'leave';
  /** As `show`'s option of that name: `throw`, the default, throws MissingGlyphError for a character the font maps to no glyph, and `notdef` draws glyph 0 (.notdef) in its place. */
  readonly missingGlyph?: 'throw' | 'notdef';
  /** The most points the label's paths may hold, a positive safe integer, 2,097,152 by default as `convertPageToItems` takes it: each subpath's start and the end and control points of each segment, counted for every glyph each time the label shows it. */
  readonly maxItemPoints?: number;
}

// The point of a glyph's outline at x y in font units, placed at the glyph's origin and mapped by the matrix.
const pointOf = ([a, b, c, d, e, f]: AffineMatrix, glyph: TextGlyph, scale: number, x: number, y: number): Point => {
  const u = glyph.x + x * scale;
  const v = glyph.y + y * scale;
  return [a * u + c * v + e, b * u + d * v + f];
};

// The subpaths of a glyph's outline, every one closed by `h` (`GlyphOutline`).
const subpathsOf = (outline: GlyphOutline, glyph: TextGlyph, scale: number, matrix: AffineMatrix): ReadonlyArray<Subpath> => {
  const subpaths: Array<Subpath> = [];
  const { points } = outline;
  let at = 0;
  const next = (): Point => {
    const point = pointOf(matrix, glyph, scale, points[at] ?? Number.NaN, points[at + 1] ?? Number.NaN);
    at += 2;
    return point;
  };
  let start: Point = [0, 0];
  let segments: Array<Segment> = [];
  for (const letter of outline.segments) {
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
      segments = [];
    }
  }
  return subpaths;
};

/**
 * A text label as outlined glyphs: one path for each glyph `show` would draw for `text` that has an outline, in the order `show` draws them, all in one group, or undefined when no glyph has an outline, as for an empty string or one of spaces, since the writer refuses an empty group.
 *
 * `font.textGlyphs` lays the string out as `show` does, and each glyph's `font.glyphOutline`, multiplied by fontSize divided by unitsPerEm, is placed at the glyph's origin and mapped by `matrix`. Every subpath is closed and filled by the nonzero winding number rule, as glyph outlines are filled (ISO 32000-1:2008, 9.2.3), and TrueType's quadratic curves are kept as quadratic segments. A glyph of several contours is one path of several subpaths, which the writer writes as a compound path. The coordinates are exact, before the writer rounds them to its fractionDigits.
 *
 * The stroke's width and its dash lengths and phase are written times the mean of the two scales `matrix` applies, the singular values of its linear part. Where those scales differ, the pen would be an ellipse, which an Illustrator stroke of one width cannot draw: when its edge moves by more than 0.01 pt between the pen's two axes (ISO 32000-1:2008, 8.4.3.2), when the end of a dash could move by as much (8.4.3.6), or at a miter join (8.4.3.5) kept by none of three tests: both miters reach at most 0.01 pt past their bevels, both strokes miter and their tips lie within 0.01 pt of each other, or each mitered tip lies within 0.01 pt of the other stroke's outline along the line from the corner through it, the label is refused, as `convertPageToItems` refuses such a stroke. Every other refusal of the writer still applies when the group is written.
 *
 * Throws InvalidArgumentError when neither `fill` nor `stroke` is given, for a `matrix` that is not six finite numbers with a finite determinant other than 0, or for a `maxItemPoints` that is not a positive safe integer; IllustratorResourceLimitError with reason `max-item-points` when the label's glyphs hold more points than `maxItemPoints`, counted from their outlines before any path is built; IllustratorUnsupportedFeatureError with reason `illustrator-stroke-transform` for a stroke `matrix` would distort as above; and whatever `font.textGlyphs` and `font.glyphOutline` throw, such as InvalidArgumentError for a fontSize that is not a finite number of 0 or more and MissingGlyphError for an unmapped character.
 */
export const outlineText = (font: OpenTypeFont, text: string, options: OutlineTextOptions): Group | undefined => {
  const { fontSize, fill, stroke, marks, missingGlyph } = options;
  if (fill === undefined && stroke === undefined) {
    throw new InvalidArgumentError('outlineText: options must have a fill, a stroke or both', undefined, 'options');
  }
  const matrix = matrixOf(options.matrix, 'options.matrix', 'outlineText');
  const points = new ItemPoints(limit(options.maxItemPoints, 'maxItemPoints', 'outlineText') ?? DEFAULT_MAX_ITEM_POINTS, 'outlineText');
  let pen: Stroke | undefined;
  if (stroke !== undefined) {
    const width = penWidth(coordinateNumber(stroke.width), matrix);
    if (width === undefined) {
      throw new IllustratorUnsupportedFeatureError(
        'outlineText: the matrix scales the stroke by more than 0.01 pt unevenly between its axes',
        'illustrator-stroke-transform',
      );
    }
    pen = { ...stroke, width, ...(stroke.dash === undefined ? null : { dash: scaledDash(stroke.dash, matrix) }) };
  }
  // The stroke in the run's space, as `keepsStroke` takes it.
  const line = stroke && {
    width: coordinateNumber(stroke.width),
    join: stroke.join ?? 'miter',
    miterLimit: stroke.miterLimit ?? 10,
    dash: stroke.dash?.array ?? [],
  };
  const glyphs = font.textGlyphs(text, fontSize, { ...(marks === undefined ? null : { marks }), ...(missingGlyph === undefined ? null : { missingGlyph }) });
  const scale = fontSize / font.unitsPerEm;
  // glyphOutline reads a glyph again on every call, so each glyph of the label is read once. A path holds one point for each pair of an outline's coordinates, so the label's points are counted from its outlines, each time a glyph is shown, before any path is built.
  const outlines = new Map<number, GlyphOutline | undefined>();
  for (const { glyphId } of glyphs) {
    const outline = outlines.has(glyphId) ? outlines.get(glyphId) : font.glyphOutline(glyphId);
    outlines.set(glyphId, outline);
    points.count(outline === undefined ? 0 : outline.points.length / 2);
  }
  const items: Array<PathItem> = [];
  for (const glyph of glyphs) {
    const outline = outlines.get(glyph.glyphId);
    if (outline !== undefined) {
      const geometry: PathGeometry = { subpaths: subpathsOf(outline, glyph, scale, matrix), fillRule: 'nonzero' };
      if (line !== undefined && !keepsStroke(geometry, line, matrix)) {
        throw new IllustratorUnsupportedFeatureError(
          'outlineText: the matrix moves a miter join or a dash of the stroke by more than 0.01 pt',
          'illustrator-stroke-transform',
        );
      }
      items.push({
        kind: 'path',
        geometry,
        ...(fill === undefined ? null : { fill }),
        ...(pen === undefined ? null : { stroke: pen }),
      });
    }
  }
  return items.length === 0 ? undefined : { kind: 'group', items };
};
