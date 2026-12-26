import type { Matrix } from '../../content/matrix.ts';
import type { GlyphOutline } from '../fontFile/parseOpenTypeFont.ts';

import { ResourceLimitError } from '../../error/resourceLimitError.ts';

/** The verbs of a glyph path, one byte each. */
export const MOVE = 0;
export const LINE = 1;
export const QUADRATIC = 2;
export const CUBIC = 3;
export const CLOSE = 4;

/** The points each verb takes from `points`: a move and a line their end point, a quadratic Bézier curve its control point and end point, a cubic its two control points and end point, and a close none. */
export const VERB_POINTS = [1, 1, 2, 3, 0] as const;

/**
 * A glyph outline as subpaths: each starts with a move and ends with a close, and between them holds lines and quadratic or cubic Bézier curves, kept as the font program gives them (TrueType quadratic, CFF cubic).
 * `verbs` holds one verb per segment and `points` the x and y of the points the verbs take, in order.
 */
export interface GlyphPath {
  readonly verbs: Uint8Array<ArrayBuffer>;
  readonly points: Float64Array<ArrayBuffer>;
}

/**
 * The work reading glyph outlines cost, added to as each outline is read, for a caller that charges for drawing, since a small glyph entry can produce many points.
 * `points` counts, for a TrueType glyph, each point read from a simple glyph's entry, each point copied into a composite and each point of the finished outline, and for a CFF glyph each point of the finished outline; `components` counts the component records walked.
 * `steps` counts the steps of the charstring walks of a CFF glyph and of the glyphs its seac composes (GlyphWalk `steps`), those of a walk that draws nothing or is refused included; a TrueType glyph adds none.
 */
export interface OutlineWork {
  points: number;
  components: number;
  steps: number;
}

/** The most points (end and control points) one glyph outline may hold, a TrueType glyph's components included: 65,536. */
export const MAX_OUTLINE_POINTS = 65_536;

/** The most contours one glyph outline may hold, a TrueType glyph's components included: 16,384. */
export const MAX_OUTLINE_CONTOURS = 16_384;

// The letter of each verb in GlyphOutline's segments, as ASCII: MOVE `m`, LINE `l`, QUADRATIC `q`, CUBIC `c` and CLOSE `h`.
const SEGMENT_LETTERS = [0x6d, 0x6c, 0x71, 0x63, 0x68] as const;
const ascii = new TextDecoder();

/** A path as the frozen GlyphOutline it gives, its segments one letter a verb and its points copied in order; a path with no verb gives empty segments and points. */
export const glyphOutlineOf = ({ verbs, points }: GlyphPath): GlyphOutline =>
  Object.freeze({ segments: ascii.decode(verbs.map(verb => SEGMENT_LETTERS[verb] ?? 0x6d)), points: Object.freeze(Array.from(points)) });

/** The bytes a path holds in its two arrays. */
export const pathBytes = (path: GlyphPath): number => path.verbs.byteLength + path.points.byteLength;

/**
 * Builds a GlyphPath, closing each subpath at the next move and at the end; a move that follows a move replaces it, since a subpath with no segment draws nothing.
 * Past MAX_OUTLINE_POINTS points or MAX_OUTLINE_CONTOURS contours it throws ResourceLimitError with reason `glyph-outline-points` or `glyph-outline-contours`; the arrays grow by doubling, so building is linear in the points.
 */
export class GlyphPathBuilder {
  private verbs = new Uint8Array(16);
  private points = new Float64Array(32);
  private verbCount = 0;
  private pointCount = 0;
  private contours = 0;
  private open = false;
  private moved = false;

  private verb(verb: number): void {
    if (this.verbCount === this.verbs.length) {
      const grown = new Uint8Array(this.verbs.length * 2);
      grown.set(this.verbs);
      this.verbs = grown;
    }
    this.verbs[this.verbCount++] = verb;
  }

  private point(x: number, y: number): void {
    if (this.pointCount === MAX_OUTLINE_POINTS) {
      throw new ResourceLimitError('glyph-outline-points', `a glyph outline holds more than ${String(MAX_OUTLINE_POINTS)} points`);
    }
    if (2 * this.pointCount === this.points.length) {
      const grown = new Float64Array(this.points.length * 2);
      grown.set(this.points);
      this.points = grown;
    }
    this.points[2 * this.pointCount] = x;
    this.points[2 * this.pointCount + 1] = y;
    this.pointCount++;
  }

  // A segment after a close continues from the last point, as a new subpath.
  private segment(): void {
    if (!this.moved) {
      const x = this.pointCount === 0 ? 0 : (this.points[2 * this.pointCount - 2] ?? 0);
      const y = this.pointCount === 0 ? 0 : (this.points[2 * this.pointCount - 1] ?? 0);
      this.moveTo(x, y);
    }
    this.open = true;
  }

  moveTo(x: number, y: number): void {
    if (this.moved && !this.open) {
      this.points[2 * this.pointCount - 2] = x;
      this.points[2 * this.pointCount - 1] = y;
      return;
    }
    this.close();
    if (this.contours === MAX_OUTLINE_CONTOURS) {
      throw new ResourceLimitError('glyph-outline-contours', `a glyph outline holds more than ${String(MAX_OUTLINE_CONTOURS)} contours`);
    }
    this.contours++;
    this.verb(MOVE);
    this.point(x, y);
    this.moved = true;
  }

  lineTo(x: number, y: number): void {
    this.segment();
    this.verb(LINE);
    this.point(x, y);
  }

  quadraticTo(x1: number, y1: number, x: number, y: number): void {
    this.segment();
    this.verb(QUADRATIC);
    this.point(x1, y1);
    this.point(x, y);
  }

  cubicTo(x1: number, y1: number, x2: number, y2: number, x: number, y: number): void {
    this.segment();
    this.verb(CUBIC);
    this.point(x1, y1);
    this.point(x2, y2);
    this.point(x, y);
  }

  /** Closes the open subpath; a move with no segment after it is dropped. */
  close(): void {
    if (this.open) {
      this.verb(CLOSE);
    } else if (this.moved) {
      this.verbCount--;
      this.pointCount--;
      this.contours--;
    }
    this.open = false;
    this.moved = false;
  }

  build(): GlyphPath {
    this.close();
    return { verbs: this.verbs.slice(0, this.verbCount), points: this.points.slice(0, 2 * this.pointCount) };
  }
}

/** The path with each point mapped by `matrix` (ISO 32000-1:2008, 8.3.4: x′ = a·x + c·y + e, y′ = b·x + d·y + f); the identity returns the path itself. */
export const transformPath = (path: GlyphPath, [a, b, c, d, e, f]: Matrix): GlyphPath => {
  if (a === 1 && b === 0 && c === 0 && d === 1 && e === 0 && f === 0) {
    return path;
  }
  const points = new Float64Array(path.points.length);
  for (let index = 0; index < points.length; index += 2) {
    const x = path.points[index] ?? 0;
    const y = path.points[index + 1] ?? 0;
    points[index] = a * x + c * y + e;
    points[index + 1] = b * x + d * y + f;
  }
  return { verbs: path.verbs, points };
};
