import type { Quad } from '../../content/clip.ts';
import type { GraphicsState } from '../../content/interpreter.ts';
import type { Matrix } from '../../content/matrix.ts';
import type { FontGlyph, FontModel, Rectangle } from '../../font/fontModel.ts';

import { glyphDisplacement } from '../../content/interpreter.ts';
import { multiply, multiplyAt, transformPoint } from '../../content/matrix.ts';
import { vectorLength } from '../../number/vectorLength.ts';

/** Where a glyph is painted, in the page's default user space. */
export interface GlyphGeometry {
  readonly origin: readonly [number, number];
  readonly advance: readonly [number, number];
  readonly quad: Quad;
  /**
   * The box a cut into the glyph is measured against, in the quad's corner order: the glyph's ink box where the font gives one, the bounding box of an embedded TrueType glyph or the d1 box of a Type 3 glyph; otherwise the core box, in horizontal writing the advance box from 0.12 em below the baseline to 0.88 em above it, within the font's extent, and in vertical writing one em across the column, centred on the glyph, and its vertical advance.
   * Where the em of a Type 3 glyph is not the unit of text space, as in a font drawn in device pixels, the core box is the advance box, or the em box of the font's own em where the font gives no extent.
   */
  readonly core: Quad;
  /** The core box inset by CORE_BOX_TOLERANCE on every side, or to its centre line where it is narrower than twice that: what a cut must reach to count. */
  readonly coreInner: Quad;
  /** The font's CapHeight in glyph space, 0 where it gives none, for a glyph in horizontal writing whose core box stands in for ink its font, other than a Type 3 font, does not give; undefined for every other. */
  readonly capHeight: number | undefined;
  readonly fontSize: number;
  /**
   * Whether the glyph cannot be seen for its size: the em square, one unit of text space, maps to the paper, on which a unit of user space is UserUnit points long (ISO 32000-1:2008, 7.7.3.3, Table 30), with an absolute determinant below 10⁻⁶ or narrower than half a point in its thinnest direction. A UserUnit below 1 counts as 1, since the "range of supported values shall be implementation-dependent".
   * A unit of text space need not be the em of a Type 3 font, whose FontMatrix can make its glyphs many units high, so such a glyph is seen too when a square as wide as the longer side of its d1 box or of the FontBBox is large enough.
   */
  readonly degenerate: boolean;
  readonly extentEstimated: boolean;
}

// Below these a glyph cannot be seen: a matrix that flattens it, or an em square under half a point on paper.
const DEGENERATE_DETERMINANT = 1e-6;
const SMALLEST_EM = 0.5;

// Whether a square with sides of `side`, mapped by the matrix, flattens to nothing or to less than half a unit across in the thinnest direction: the smallest singular value of the linear part is its determinant over the largest.
const flattens = ([a, b, c, d]: Matrix, side: number): boolean => {
  const [p, q, r, t] = [a * side, b * side, c * side, d * side];
  const determinant = Math.abs(p * t - q * r);
  const sum = p * p + q * q + r * r + t * t;
  const largest = Math.sqrt((sum + Math.sqrt(Math.max(0, sum * sum - 4 * determinant * determinant))) / 2);
  return determinant < DEGENERATE_DETERMINANT || largest === 0 || determinant / largest < SMALLEST_EM;
};

// The linear part of a matrix applied to a vector.
const transformVector = ([a, b, c, d]: Matrix, x: number, y: number): readonly [number, number] => [a * x + c * y, b * x + d * y];

// The text-space y of a glyph-space point, through the font's glyph matrix in the arithmetic order of transformPoint (ISO 32000-1:2008, 8.3.4).
const textY = ([, b, , d, , f]: Matrix, x: number, y: number): number => b * x + d * y + f;

const hasArea = ([left, bottom, right, top]: Rectangle): boolean => right > left && top > bottom;

interface TextExtent {
  readonly range: readonly [number, number];
  readonly estimated: boolean;
}

/**
 * The vertical extent of a horizontal glyph's box in text space, and whether it is the default guess.
 * A Type 3 glyph takes its d1 bounding box (ISO 32000-1:2008, 9.6.5, Table 113), else the font's FontBBox (Table 112), both in glyph space; a d1 box without area, which Chromium writes for spaces, is not used. Other glyphs take the font's descent and ascent.
 */
const textExtent = (font: FontModel, glyph: FontGlyph | undefined): TextExtent => {
  const box = glyph?.type3Box !== undefined && hasArea(glyph.type3Box) ? glyph.type3Box : font.type3?.fontBBox;
  // The y range of the glyph-space corners in text space is put in order there, since a FontMatrix may flip the y axis or rotate.
  const matrix = font.glyphMatrix;
  if (box !== undefined) {
    const [left, bottom, right, top] = box;
    const leftBottom = textY(matrix, left, bottom);
    const rightBottom = textY(matrix, right, bottom);
    const rightTop = textY(matrix, right, top);
    const leftTop = textY(matrix, left, top);
    return { range: [Math.min(leftBottom, rightBottom, rightTop, leftTop), Math.max(leftBottom, rightBottom, rightTop, leftTop)], estimated: false };
  }
  const { descent, ascent, estimated } = font.verticalExtent;
  const low = textY(matrix, 0, descent);
  const high = textY(matrix, 0, ascent);
  return { range: [Math.min(low, high), Math.max(low, high)], estimated };
};

// ISO 32000-1:2008, 8.3.4: transform each corner in the arithmetic order of transformPoint.
const quadOf = ([a, b, c, d, e, f]: Matrix, [left, bottom, right, top]: TextRectangle): Quad => [
  a * left + c * bottom + e,
  b * left + d * bottom + f,
  a * right + c * bottom + e,
  b * right + d * bottom + f,
  a * right + c * top + e,
  b * right + d * top + f,
  a * left + c * top + e,
  b * left + d * top + f,
];

// The advance box and core box in text space, and the displacement the glyph moves the text position by.
interface TextBox {
  readonly rectangle: TextRectangle;
  readonly core: TextRectangle;
  readonly displacement: readonly [number, number] | undefined;
  readonly estimated: boolean;
}

// The ideographic em box of a horizontal glyph in text space, where the em is one unit: from 0.12 below the baseline to 0.88 above it.
const EM_BOTTOM = -0.12;
const EM_TOP = 0.88;

/** [left bottom right top] in text space. */
type TextRectangle = readonly [number, number, number, number];

// An ink box wider or taller than this many ems is taken as damage.
const MAX_INK_EMS = 16;

// The box of glyph-space corners in text space, through the font's glyph matrix, which may flip or rotate them.
const textBoxOf = (font: FontModel, [left, bottom, right, top]: Rectangle): TextRectangle => {
  const points = [
    transformPoint(font.glyphMatrix, left, bottom),
    transformPoint(font.glyphMatrix, right, bottom),
    transformPoint(font.glyphMatrix, right, top),
    transformPoint(font.glyphMatrix, left, top),
  ];
  const xs = points.map(([x]) => x);
  const ys = points.map(([, y]) => y);
  return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
};

// The longer side of a text-space box.
const longerSide = ([left, bottom, right, top]: TextRectangle): number => Math.max(right - left, top - bottom);

// The widest a glyph of a font whose em is one unit of text space is taken to be, in ems: twice the em, over the 1.5 em or so of the widest dashes and ligatures and under the widths of a font of a few pixels.
const MAX_EM_WIDTH = 2;

// The em of a Type 3 font in units of text space, one where its glyphs do not say otherwise.
// A font drawn in device pixels, whose FontMatrix maps each to a unit of text space, has glyphs many units wide. The widest of the font tells it from a font whose em is the unit and one of whose boxes is damaged, and a narrow or zero-width glyph of it from a damaged box; where every width is 0, the FontBBox does, or the glyph's own box.
const type3Em = (font: FontModel, glyph: FontGlyph | undefined): number => {
  if (font.type3 === undefined) {
    return 1;
  }
  const { widest, fontBBox } = font.type3;
  const box = fontBBox ?? glyph?.type3Box;
  const em = widest > 0 || box === undefined ? widest : longerSide(textBoxOf(font, box));
  return em > MAX_EM_WIDTH ? em : 1;
};

// What a glyph can be seen by at its size under the text rendering matrix, with a unit of user space `userUnit` points long: its em square, or for a Type 3 glyph too small by that, a box; undefined when it cannot be seen. A box of any size counts, since what of it shows is for the page to bound.
const seenBy = (font: FontModel, glyph: FontGlyph | undefined, { trm, userUnit }: { trm: Matrix; userUnit: number }): 'em' | 'box' | undefined => {
  if (!flattens(trm, userUnit)) {
    return 'em';
  }
  if (font.type3 === undefined) {
    return undefined;
  }
  // ISO 32000-1:2008, 9.2.4: "for a Type 3 font, the transformation from glyph space to text space shall be defined by a font matrix".
  const toPage = multiply(font.glyphMatrix, trm);
  const seen = [glyph?.type3Box, font.type3.fontBBox].some(box => box !== undefined && hasArea(box) && !flattens(toPage, userUnit * longerSide(box)));
  return seen ? 'box' : undefined;
};

// What a glyph can be seen by at its size, undefined where GlyphGeometry's `degenerate` is set. The UserUnit is asked for only where one above 1 could make the glyph large enough.
const seenOnPaper = (font: FontModel, glyph: FontGlyph | undefined, { trm, userUnit }: { trm: Matrix; userUnit: () => number }): 'em' | 'box' | undefined => {
  const seen = seenBy(font, glyph, { trm, userUnit: 1 });
  if (seen !== undefined) {
    return seen;
  }
  const unit = userUnit();
  return unit > 1 ? seenBy(font, glyph, { trm, userUnit: unit }) : undefined;
};

// The scale a glyph's boxes are measured at: the units of text space its em spans, and whether that is one, so that limits in ems suit the glyph. They do not suit a glyph seen by its box alone either, whose em square is too small to see.
interface Scale {
  readonly em: number;
  readonly unit: boolean;
}

const scaleOf = (font: FontModel, glyph: FontGlyph | undefined, seen: 'em' | 'box' | undefined): Scale => {
  const em = type3Em(font, glyph);
  return { em, unit: em === 1 && seen !== 'box' };
};

/**
 * The glyph's ink box in text space relative to its origin 0, where the font gives one: a Type 3 glyph's d1 bounding box (ISO 32000-1:2008, 9.6.5, Table 113) through its FontMatrix, or the `glyf` bounding box of an embedded TrueType glyph, whose em is one unit of text space.
 * Undefined for a glyph that paints nothing, a d0 glyph, a font without such a program, and a program or entry that cannot be read.
 */
const inkOf = (font: FontModel, glyph: FontGlyph | undefined, { unit }: Scale): TextRectangle | undefined => {
  if (glyph === undefined || glyph.empty) {
    return undefined;
  }
  if (font.type3 !== undefined) {
    if (glyph.type3Box === undefined || !hasArea(glyph.type3Box)) {
      return undefined;
    }
    const box = textBoxOf(font, glyph.type3Box);
    return unit && longerSide(box) > MAX_INK_EMS ? undefined : box;
  }
  if (glyph.gid === undefined) {
    return undefined;
  }
  const reading = font.embeddedGlyphBounds();
  const bounds = reading?.kind === 'bounds' ? reading.bounds.bounds(glyph.gid) : undefined;
  return bounds === undefined || bounds === 'empty' ? undefined : bounds;
};

/**
 * How deep, in ems, a clip or cover must cut into a glyph's ink box, or its core box where the font gives no ink box, from any side before the glyph counts as partly hidden.
 */
export const CORE_BOX_TOLERANCE = 0.1;

// The box shrunk by CORE_BOX_TOLERANCE on every side, each axis to its middle where the box is narrower than twice the tolerance.
const inset = ([left, bottom, right, top]: TextRectangle): TextRectangle => {
  const [low, high] = [Math.min(left, right), Math.max(left, right)];
  const [under, over] = [Math.min(bottom, top), Math.max(bottom, top)];
  const [x0, x1] = high - low > 2 * CORE_BOX_TOLERANCE ? [low + CORE_BOX_TOLERANCE, high - CORE_BOX_TOLERANCE] : [(low + high) / 2, (low + high) / 2];
  const [y0, y1] = over - under > 2 * CORE_BOX_TOLERANCE ? [under + CORE_BOX_TOLERANCE, over - CORE_BOX_TOLERANCE] : [(under + over) / 2, (under + over) / 2];
  return [x0, y0, x1, y1];
};

// Horizontal writing: the glyph's origin is text-space (0, 0) and its box spans the width w0 and the font's descent to ascent; the core box keeps the part of that extent inside the em box, or the whole extent when none is.
// It is the whole extent too where the em is not the unit of text space, and the em box of that em where the extent is a guess.
const horizontalBox = (font: FontModel, glyph: FontGlyph | undefined, { state, scale }: { state: GraphicsState; scale: Scale }): TextBox => {
  const width = glyph?.width ?? 0;
  const { range, estimated } = textExtent(font, glyph);
  const [descent, ascent] = range;
  const [bottom, top] = scale.unit || estimated ? [Math.max(descent, EM_BOTTOM * scale.em), Math.min(ascent, EM_TOP * scale.em)] : [descent, ascent];
  return {
    rectangle: [0, descent, width, ascent],
    core: bottom < top ? [0, bottom, width, top] : [0, descent, width, ascent],
    displacement: glyph === undefined ? undefined : glyphDisplacement(glyph, 0, state),
    estimated,
  };
};

// ISO 32000-1:2008, 9.2.4: "In vertical writing, the glyph position shall be described by a position vector from the origin used for horizontal writing (origin 0) to the origin used for vertical writing (origin 1)", and the text position is origin 1.
// The glyph's box spans its width w0 from origin 0, at −v from the text position, and its vertical displacement w1 down from the text position.
const verticalBox = (glyph: FontGlyph | undefined, state: GraphicsState): TextBox => {
  const metrics = glyph?.vertical;
  if (glyph === undefined || metrics === undefined) {
    return { rectangle: [0, 0, 0, 0], core: [0, 0, 0, 0], displacement: undefined, estimated: false };
  }
  const left = -metrics.vx;
  const right = left + (glyph.width ?? 0);
  // The core box is one em wide, centred on the glyph's box, and no wider than it.
  const centre = (left + right) / 2;
  return {
    rectangle: [left, metrics.w1, right, 0],
    core: [Math.max(left, centre - 0.5), metrics.w1, Math.min(right, centre + 0.5), 0],
    displacement: glyphDisplacement(glyph, 1, state),
    estimated: false,
  };
};

/**
 * The advance box of a glyph shown with the text matrix that `textMatrix` holds at `at` to `at + 5`, at 0 when omitted (ISO 32000-1:2008, 9.4.4), or of a string that could not be split when `glyph` is undefined, which then has no size.
 * `origin` is the text position: origin 0 in horizontal writing, origin 1 in vertical writing. `advance` is the glyph's own displacement, without the TJ numbers after it, transformed by Tm × CTM.
 * `userUnit` gives the page's UserUnit, 1 when omitted, which only `degenerate` depends on; it is called only for a glyph too small to see at a UserUnit of 1.
 * Quad corners are, in text space, the origin side's bottom, the far side's bottom, the far side's top and the origin side's top in horizontal writing, and the left bottom, right bottom, right top and left top in vertical writing.
 */
export const glyphGeometry = (
  font: FontModel,
  glyph: FontGlyph | undefined,
  { state, textMatrix, at = 0, userUnit = () => 1 }: { state: GraphicsState; textMatrix: ArrayLike<number>; at?: number; userUnit?: () => number },
): GlyphGeometry => {
  // The text rendering matrix of 9.4.4, Trm = [Tfs×Th 0 0 Tfs 0 Trise] × Tm × CTM, mapping text space to the page's default user space.
  const toPage = multiplyAt(textMatrix, at, state.ctm);
  const trm = multiply([state.fontSize * state.horizontalScaling, 0, 0, state.fontSize, 0, state.rise], toPage);
  const seen = seenOnPaper(font, glyph, { trm, userUnit });
  const scale = scaleOf(font, glyph, seen);
  const box = font.writingMode === 1 ? verticalBox(glyph, state) : horizontalBox(font, glyph, { state, scale });
  const [dx, dy] = box.displacement ?? [0, 0];
  // In vertical writing the glyph's origin 0 lies at −v from the text position (9.2.4).
  const [vx, vy] = font.writingMode === 1 ? [glyph?.vertical?.vx ?? 0, glyph?.vertical?.vy ?? 0] : [0, 0];
  const ink = inkOf(font, glyph, scale);
  const measured: TextRectangle = ink === undefined ? box.core : [ink[0] - vx, ink[1] - vy, ink[2] - vx, ink[3] - vy];
  return {
    origin: transformPoint(trm, 0, 0),
    advance: transformVector(toPage, dx, dy),
    quad: quadOf(trm, box.rectangle),
    core: quadOf(trm, measured),
    coreInner: quadOf(trm, inset(measured)),
    capHeight: ink === undefined && font.writingMode === 0 && font.type3 === undefined ? (font.capHeight ?? 0) : undefined,
    fontSize: vectorLength(trm[2], trm[3]),
    degenerate: seen === undefined,
    extentEstimated: box.estimated,
  };
};
