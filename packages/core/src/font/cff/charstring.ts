import type { Rectangle } from '../fontModel.ts';
import type { CffIndex, CffLayout } from './cffTable.ts';

import { ParseError } from '../../error/parseError.ts';
import { ResourceLimitError } from '../../error/resourceLimitError.ts';
import { UnsupportedFeatureError } from '../../error/unsupportedFeatureError.ts';

import { cffFontMatrixReader, shearsWithinTolerance } from './cffFontMatrix.ts';
import { DEFAULT_WIDTH_X, NOMINAL_WIDTH_X } from './cffFormat.ts';
import { fdIndexOf, objectAt } from './cffTable.ts';

// A Type 2 charstring interpreter (Adobe Technical Note #5177, The Type 2 Charstring Format). Every offset an error reports is in the CFF table.

/** The most arguments the argument stack holds (Adobe Technical Note #5177, Appendix B). */
export const MAX_CHARSTRING_ARGUMENTS = 48;

/** The most stem hints, horizontal and vertical together, a charstring declares (Adobe Technical Note #5177, Appendix B). */
export const MAX_STEM_HINTS = 96;

/** The most subroutine calls nested below a glyph's charstring (Adobe Technical Note #5177, Appendix B, "Subr nesting, stack limit"). */
export const MAX_SUBROUTINE_DEPTH = 10;

/** The longest charstring, of a glyph or a subroutine (Adobe Technical Note #5177, Appendix B). */
export const MAX_CHARSTRING_LENGTH = 65_535;

// Adobe Technical Note #5177, Appendix B: the transient array holds 32 elements.
const TRANSIENT_ELEMENTS = 32;

/** The steps the walk of a glyph may take: 4,096 plus 64 for each byte of its own charstring. A step is a number, an operator, a byte of a hint mask, or an argument on the stack when a walk that may reuse subroutine walks calls a subroutine, since it reads them all to recognise the state. */
export const charstringStepLimit = (length: number): number => 4096 + 64 * length;

/** The most subroutine walks one glyph's walk keeps for reuse; each holds at most MAX_CHARSTRING_ARGUMENTS arguments, so what a walk retains is bounded whatever its step budget. Past it, calls are walked in full, within the step budget. */
export const MAX_REUSED_WALKS = 1024;

/** Why walkGlyph stops before the end of a glyph: `invalid` for a charstring that breaks a rule of Adobe Technical Note #5177, `seac` for endchar with the four arguments of the deprecated seac form (Appendix C), `depth` for calls nested deeper than MAX_SUBROUTINE_DEPTH, and `steps` for a walk past charstringStepLimit. */
export type CharstringRefusalKind = 'invalid' | 'seac' | 'depth' | 'steps';

/** What walkGlyph throws for a glyph it does not walk to its end, with the offset in the CFF table where it stopped and the steps it took, the one that passed its limit included. Library internal: a font's program keeps its subroutines whole when a glyph it holds is refused or the walks of its glyphs run past their budget together (planSubroutines), and a name-keyed font refuses the glyph to content (fontObjects). */
export class CharstringRefusalError extends Error {
  readonly kind: CharstringRefusalKind;
  readonly offset: number;
  readonly steps: number;

  constructor(kind: CharstringRefusalKind, message: string, offset: number, steps: number) {
    super(message);
    this.name = 'CharstringRefusalError';
    this.kind = kind;
    this.offset = offset;
    this.steps = steps;
  }
}

/**
 * How walkGlyph treats irregularities that Adobe Technical Note #5177 forbids but that fonts in use carry and FreeType draws: `strict` refuses them, and `lenient` reads them as FreeType does.
 * - A glyph charstring that ends without endchar ends there, and a subroutine that ends without return or endchar returns there: some subsetting tools cut the final operator of a charstring.
 * - A stem hint declared after the first hint mask, or after the first line or curve, is ignored, so later hint masks keep the length the stems before it give: charstrings converted from Type 1 fonts, whose hint replacement redeclares stems in the middle of a path, carry them. A stem hint declared after a moveto but before any mask, line or curve still counts.
 * - An operator with more arguments than its pattern takes uses those FreeType uses and ignores the rest: a moveto the last ones, the width read before them; a stem hint or hint mask operator the pairs up to the last argument; hhcurveto and vvcurveto the last 4n or 4n + 1, and hvcurveto and vhcurveto the same without the 1; and rrcurveto, rcurveline and the flex operators the first ones. With too few for one curve, line or stem, those operators but the movetos and the flexes draw or declare nothing, and hlineto, vlineto and rlineto with none draw nothing.
 * - A line or curve drawn before the first moveto starts its contour at the current point, the origin: charstrings written by some converters begin with a line.
 */
export type CharstringMode = 'strict' | 'lenient';

/** The bias added to a subroutine number to give its index in an INDEX of `count` subroutines (Adobe Technical Note #5177, 4.7). */
export const subroutineBias = (count: number): number => (count < 1240 ? 107 : count < 33_900 ? 1131 : 32_768);

/** A charstring: a glyph's, or a subroutine of the global or a local Subr INDEX. */
export type CharstringOwner =
  | { readonly kind: 'glyph'; readonly index: number }
  | { readonly kind: 'global'; readonly index: number }
  | { readonly kind: 'local'; readonly subrs: CffIndex; readonly index: number };

/** A callsubr or callgsubr operator the walk executed: the charstring it is in, its offset, the bytes of the integer pushed just before it in the same charstring that gave the subroutine number, or undefined when the number was computed, came from elsewhere or was written in the 16.16 fixed form (Adobe Technical Note #5177, 3.2), and the subroutine called. */
export interface SubroutineCall {
  readonly owner: CharstringOwner;
  readonly at: number;
  readonly operand: readonly [number, number] | undefined;
  readonly kind: 'local' | 'global';
  readonly index: number;
}

/**
 * What a walk reports as it goes: the path in absolute glyph-space coordinates, each stem hint as its two edges, each hint mask with the charstring it is in, its offset and its bytes, and each subroutine call.
 * A walk with a path or stem callback walks every call; otherwise a subroutine called again in a state it was walked in is not walked again, so its masks and calls are reported on its first walk only, unless walkGlyph walks the glyph again without reuse.
 */
export interface CharstringVisitor {
  readonly moveTo?: (x: number, y: number) => void;
  readonly lineTo?: (x: number, y: number) => void;
  readonly curveTo?: (x1: number, y1: number, x2: number, y2: number, x3: number, y3: number) => void;
  readonly stem?: (direction: 'horizontal' | 'vertical', from: number, to: number) => void;
  readonly mask?: (operator: 'hintmask' | 'cntrmask', owner: CharstringOwner, at: number, bytes: Uint8Array) => void;
  readonly call?: (call: SubroutineCall) => void;
  /** Given, the deprecated seac form of endchar (Adobe Technical Note #5177, Appendix C) ends the glyph and reports its four arguments, the accent's offset and the StandardEncoding codes of the base and accent characters, in place of a refusal. */
  readonly seac?: (adx: number, ady: number, bchar: number, achar: number) => void;
  /** Called with the steps of the walk when it ends, however it ends, an error a callback of the visitor throws included; for a glyph walked again without reuse, called again with the steps of both walks. */
  readonly steps?: (count: number) => void;
  /** Given true, the walk computes no bounds and reports them as `empty`, or `undetermined` for a glyph that uses random, for a caller that reads only the width, the steps, the hint masks and the calls. */
  readonly skipBounds?: boolean;
}

/** A glyph's advance width in glyph-space units, the bounding box of the curves and lines it draws, [xMin yMin xMax yMax], or `empty` when it draws none, or `undetermined` when it uses the random operator, the steps its walk took, and the subroutine walks it kept for reuse. */
export interface GlyphWalk {
  readonly width: number;
  readonly bounds: readonly [number, number, number, number] | 'empty' | 'undetermined';
  readonly steps: number;
  readonly reusable: number;
}

type Box = [number, number, number, number];

/** What a subroutine called in one state did, to be reused when it is called again in that state. */
interface Summary {
  readonly box: Box | undefined;
  readonly reach: Box | undefined;
  readonly dx: number;
  readonly dy: number;
  readonly stack: ReadonlyArray<number>;
  readonly stems: number;
  readonly width: number | undefined;
  readonly moved: boolean;
  readonly masked: boolean;
  readonly ended: boolean;
  readonly depth: number;
}

interface Frame {
  readonly owner: CharstringOwner;
  readonly end: number;
  at: number;
  readonly serial: number;
  // For a subroutine whose walk may be reused: the state it was called in, the point it started from and whether it stayed independent of the transient array and random.
  readonly key: string | undefined;
  readonly x: number;
  readonly y: number;
  box: Box | undefined;
  // The box of every point a moveto, line or curve reached, control points included, kept for a walk that may reuse subroutine walks.
  reach: Box | undefined;
  pure: boolean;
  depth: number;
}

// Adobe Technical Note #5177, 4.1: the arguments of hflex (12 34), flex (12 35), hflex1 (12 36) and flex1 (12 37).
const FLEX_ARGUMENTS = new Map([
  [34, 7],
  [35, 13],
  [36, 9],
  [37, 11],
]);
const FLEX_NAMES = new Map([
  [34, 'hflex'],
  [35, 'flex'],
  [36, 'hflex1'],
  [37, 'flex1'],
]);

const growBox = (box: Box | undefined, x: number, y: number): Box =>
  box === undefined ? [x, y, x, y] : [Math.min(box[0], x), Math.min(box[1], y), Math.max(box[2], x), Math.max(box[3], y)];

const unionBox = (box: Box | undefined, other: Box | undefined): Box | undefined =>
  other === undefined ? box : growBox(growBox(box, other[0], other[1]), other[2], other[3]);

// 2^500, and 2^−520, which scales control values past 2^500 below 2^504, so that the discriminant's terms stay below 2^1014 rather than overflow and drop the turning point. A power of two scales exactly, so the roots do not move.
const EXTREMA_SCALED_PAST = 3.273390607896142e150;
const EXTREMA_SCALE = 2.913414348125081e-157;

// The values of t in (0, 1) where one coordinate of a cubic Bézier curve with control values p0 to p3 has a turning point: the roots of its derivative, (d0 − 2d1 + d2)t² + 2(d1 − d0)t + d0, where di is p(i+1) − p(i).
const extrema = (p0: number, p1: number, p2: number, p3: number): Array<number> => {
  const scale = Math.max(Math.abs(p0), Math.abs(p1), Math.abs(p2), Math.abs(p3)) > EXTREMA_SCALED_PAST ? EXTREMA_SCALE : 1;
  const d0 = p1 * scale - p0 * scale;
  const d1 = p2 * scale - p1 * scale;
  const d2 = p3 * scale - p2 * scale;
  const a = d0 - 2 * d1 + d2;
  const b = 2 * (d1 - d0);
  const roots = a === 0 ? (b === 0 ? [] : [-d0 / b]) : discriminantRoots(a, b, d0);
  return roots.filter(t => t > 0 && t < 1);
};

const discriminantRoots = (a: number, b: number, c: number): Array<number> => {
  const discriminant = b * b - 4 * a * c;
  if (discriminant < 0) {
    return [];
  }
  // q = −(b + sign(b)√discriminant) / 2 adds two numbers of one sign, so neither root (q / a and c / q) is the difference of nearly equal numbers that −b ± √discriminant cancels to when a is small beside b and c. Where q is 0, b and c are 0 and the double root is t = 0, outside (0, 1).
  const q = -(b + (b < 0 ? -1 : 1) * Math.sqrt(discriminant)) / 2;
  return q === 0 ? [] : [q / a, c / q];
};

const shifted = (box: Box, x: number, y: number): Box => [box[0] + x, box[1] + y, box[2] + x, box[3] + y];

// 2^1023. A reused summary moves the point by a displacement rounded where it was first walked, so a walk that reuses differs from one that does not by a few units in the last place a step; a point no further than this from the origin is finite in both.
const REUSE_REACH = 8.98846567431158e307;

const within = (value: number): boolean => Math.abs(value) <= REUSE_REACH;

const boxWithin = (box: Box): boolean => box.every(within);

// Whether a subroutine's summary, moved to start at (x, y), keeps its end, its box and every point it reached within REUSE_REACH of the origin.
const placesWithin = ({ box, reach, dx, dy }: Summary, x: number, y: number): boolean =>
  within(x + dx) && within(y + dy) && (box === undefined || boxWithin(shifted(box, x, y))) && (reach === undefined || boxWithin(shifted(reach, x, y)));

// Thrown by a walk that has reused a summary when it reaches a point past REUSE_REACH, with the steps it took, so that walkGlyph walks the glyph again without reuse.
class WalkAgainError extends Error {
  readonly steps: number;

  constructor(steps: number) {
    super('a walk that reused a subroutine walk reaches a point past 2^1023');
    this.steps = steps;
  }
}

const bezier = (t: number, p0: number, p1: number, p2: number, p3: number): number => {
  const s = 1 - t;
  return s * s * s * p0 + 3 * s * s * t * p1 + 3 * s * t * t * p2 + t * t * t * p3;
};

// The walk walkGlyph makes, reusing subroutine walks where `reuseAllowed` and its visitor allow, its steps counted from `stepsBefore`, which count against `budget` but not against the walk's own charstringStepLimit.
const walkCharstring = (
  table: Uint8Array,
  layout: CffLayout,
  glyph: number,
  visitor: CharstringVisitor,
  budget: number,
  mode: CharstringMode,
  reuseAllowed: boolean,
  stepsBefore: number,
): GlyphWalk => {
  const dict = layout.fontDicts[fdIndexOf(table, layout, glyph)];
  const privateOperators = dict?.privateDict.operators;
  const defaultWidth = privateOperators?.get(DEFAULT_WIDTH_X)?.operands[0] ?? 0;
  const nominalWidth = privateOperators?.get(NOMINAL_WIDTH_X)?.operands[0] ?? 0;
  const locals = dict?.privateDict.subrs;
  const [glyphStart, glyphEnd] = objectAt(table, layout.charStrings, glyph);
  const limit = Math.min(charstringStepLimit(glyphEnd - glyphStart), budget - stepsBefore);
  const lenient = mode === 'lenient';
  const reuse =
    reuseAllowed && !lenient && visitor.moveTo === undefined && visitor.lineTo === undefined && visitor.curveTo === undefined && visitor.stem === undefined;
  const summaries = new Map<string, Summary>();

  // The argument stack, and for each argument the offsets of the number that pushed it and of the frame it was pushed in, or −1 for a result.
  const stack: Array<number> = [];
  const pushedStart: Array<number> = [];
  const pushedEnd: Array<number> = [];
  const pushedIn: Array<number> = [];
  const transient = new Float64Array(TRANSIENT_ELEMENTS);
  let stems = 0;
  let width: number | undefined;
  let moved = false;
  let drawn = false;
  let masked = false;
  let ended = false;
  let undetermined = false;
  // Whether the walk has reused a summary, after which a point past REUSE_REACH walks the glyph again without reuse.
  let reused = false;
  let x = 0;
  let y = 0;
  let steps = stepsBefore;
  let serial = 0;
  let seed = 1;
  const refused = (kind: CharstringRefusalKind, message: string, at: number): CharstringRefusalError => new CharstringRefusalError(kind, message, at, steps);
  const invalid = (message: string, at: number): CharstringRefusalError => refused('invalid', message, at);
  const frames: Array<Frame> = [];
  let rootBox: Box | undefined;

  const charge = (count: number, at: number): void => {
    steps += count;
    if (steps - stepsBefore > limit) {
      throw refused('steps', `the walk of glyph ${String(glyph)} takes more than ${String(limit)} steps`, at);
    }
  };

  const top = (): Frame => {
    const frame = frames.at(-1);
    if (frame === undefined) {
      throw invalid('the charstring walk has no frame', glyphStart);
    }
    return frame;
  };

  const push = (value: number, at: number, start = -1, end = -1, frameSerial = -1): void => {
    if (stack.length === MAX_CHARSTRING_ARGUMENTS) {
      throw invalid(`a charstring pushes more than ${String(MAX_CHARSTRING_ARGUMENTS)} arguments`, at);
    }
    if (!Number.isFinite(value)) {
      throw invalid('a charstring operator gives a result no double holds', at);
    }
    stack.push(value);
    pushedStart.push(start);
    pushedEnd.push(end);
    pushedIn.push(frameSerial);
  };

  const pop = (at: number): number => {
    const value = stack.pop();
    pushedStart.pop();
    pushedEnd.pop();
    pushedIn.pop();
    if (value === undefined) {
      throw invalid('a charstring operator has too few arguments', at);
    }
    return value;
  };

  const clear = (): void => {
    if (stack.length === 0) {
      return;
    }
    stack.length = 0;
    pushedStart.length = 0;
    pushedEnd.length = 0;
    pushedIn.length = 0;
  };

  // A point a walk that has reused a summary reaches past REUSE_REACH may leave the doubles in a walk that reuses nothing, or stay within them, so the glyph is walked again without reuse.
  const settled = (px: number, py: number): void => {
    if (reused && !(within(px) && within(py))) {
      throw new WalkAgainError(steps);
    }
  };

  // Finite deltas can add up to a point no double holds; such a point is refused before any visitor or box sees it.
  const finite = (px: number, py: number, at: number): void => {
    settled(px, py);
    if (!Number.isFinite(px) || !Number.isFinite(py)) {
      throw invalid('a charstring moves its point past what a double holds', at);
    }
  };

  // A point a moveto, line or curve reaches, which a summary must keep within the doubles wherever it is reused.
  const reached = (px: number, py: number): void => {
    if (reuse) {
      settled(px, py);
      const frame = top();
      frame.reach = growBox(frame.reach, px, py);
    }
  };

  const skipBounds = visitor.skipBounds === true;
  const point = (px: number, py: number, at: number): void => {
    if (skipBounds) {
      return;
    }
    finite(px, py, at);
    const frame = top();
    frame.box = growBox(frame.box, px, py);
  };

  // A lenient walk starts a contour at the current point for a line or curve drawn before any moveto.
  const begin = (at: number, what: string): void => {
    if (!moved) {
      if (!lenient) {
        throw invalid(`a charstring draws a ${what} before its first moveto`, at);
      }
      moved = true;
      visitor.moveTo?.(x, y);
    }
    drawn = true;
  };

  const lineTo = (dx: number, dy: number, at: number): void => {
    begin(at, 'line');
    // A line of zero length draws no ink: FreeType drops it, and with it a contour that has no other segment, so it widens no bounds. A zero-length curve, which FreeType keeps, still does.
    if (dx !== 0 || dy !== 0) {
      point(x, y, at);
      x += dx;
      y += dy;
      finite(x, y, at);
      reached(x, y);
      point(x, y, at);
    }
    visitor.lineTo?.(x, y);
  };

  const curveTo = (dxa: number, dya: number, dxb: number, dyb: number, dxc: number, dyc: number, at: number): void => {
    begin(at, 'curve');
    const x0 = x;
    const y0 = y;
    const x1 = x0 + dxa;
    const y1 = y0 + dya;
    const x2 = x1 + dxb;
    const y2 = y1 + dyb;
    const x3 = x2 + dxc;
    const y3 = y2 + dyc;
    // Each point adds a finite argument to the one before, so a control point past the doubles leaves the end point there too.
    finite(x3, y3, at);
    reached(x1, y1);
    reached(x2, y2);
    reached(x3, y3);
    if (!skipBounds) {
      point(x0, y0, at);
      point(x3, y3, at);
      // Each turning point widens the box along its own axis only, so it is recorded with the start's other coordinate, which the curve reaches.
      for (const t of extrema(x0, x1, x2, x3)) {
        point(bezier(t, x0, x1, x2, x3), y0, at);
      }
      for (const t of extrema(y0, y1, y2, y3)) {
        point(x0, bezier(t, y0, y1, y2, y3), at);
      }
    }
    x = x3;
    y = y3;
    visitor.curveTo?.(x1, y1, x2, y2, x3, y3);
  };

  const moveTo = (dx: number, dy: number, at: number): void => {
    moved = true;
    x += dx;
    y += dy;
    finite(x, y, at);
    reached(x, y);
    visitor.moveTo?.(x, y);
  };

  // Adobe Technical Note #5177, 4.1 Note 4: the first stack-clearing operator of these takes the width as an extra first argument, which `extra` tells apart by the count of the others.
  const readWidth = (extra: boolean): void => {
    if (width === undefined) {
      width = extra ? nominalWidth + (stack[0] ?? 0) : defaultWidth;
      if (extra) {
        stack.shift();
        pushedStart.shift();
        pushedEnd.shift();
        pushedIn.shift();
      }
    }
  };

  const addStems = (direction: 'horizontal' | 'vertical', at: number): void => {
    // Adobe Technical Note #5177, 3.1 and 4.3: "All hints must be declared at the beginning of the charstring program", and a mask holds a bit for each stem declared there; FreeType ignores stems declared after a mask or once a path has begun, so a later one would give a mask another length than it reads.
    if (lenient && (masked || drawn)) {
      return;
    }
    if (stack.length > 0 && (masked || moved) && !lenient) {
      throw invalid('a charstring declares stem hints after its first hint mask or moveto', at);
    }
    if (stack.length % 2 !== 0 && !lenient) {
      throw invalid('a stem hint operator has an odd number of arguments', at);
    }
    let edge = 0;
    for (let index = stack.length % 2; index < stack.length; index += 2) {
      const from = edge + (stack[index] ?? 0);
      const to = from + (stack[index + 1] ?? 0);
      edge = to;
      stems++;
      if (stems > MAX_STEM_HINTS) {
        throw invalid(`a charstring declares more than ${String(MAX_STEM_HINTS)} stem hints`, at);
      }
      visitor.stem?.(direction, from, to);
    }
  };

  const markImpure = (): void => {
    for (const frame of frames) {
      frame.pure = false;
    }
  };

  // Leaves the current frame, with the box of what it drew merged into its caller's, and keeps its summary when its walk can be reused.
  const leave = (): void => {
    const frame = frames.pop();
    if (frame === undefined) {
      return;
    }
    const caller = frames.at(-1);
    if (caller === undefined) {
      rootBox = frame.box;
    } else {
      caller.box = unionBox(caller.box, frame.box);
      caller.reach = unionBox(caller.reach, frame.reach);
      caller.depth = Math.max(caller.depth, frame.depth + 1);
    }
    if (frame.key !== undefined && frame.pure && summaries.size < MAX_REUSED_WALKS) {
      summaries.set(frame.key, {
        box: frame.box === undefined ? undefined : shifted(frame.box, -frame.x, -frame.y),
        reach: frame.reach === undefined ? undefined : shifted(frame.reach, -frame.x, -frame.y),
        dx: x - frame.x,
        dy: y - frame.y,
        stack: [...stack],
        stems,
        width,
        moved,
        masked,
        ended,
        depth: frame.depth,
      });
    }
  };

  const enter = (owner: CharstringOwner, start: number, end: number, key: string | undefined): void => {
    if (end - start > MAX_CHARSTRING_LENGTH) {
      throw invalid(`a charstring is longer than ${String(MAX_CHARSTRING_LENGTH)} bytes`, start);
    }
    frames.push({ owner, end, at: start, serial: serial++, key, x, y, box: undefined, reach: undefined, pure: true, depth: 0 });
  };

  const call = (kind: 'local' | 'global', at: number): void => {
    const frame = top();
    const subrs = kind === 'local' ? locals : layout.globalSubrs;
    if (subrs === undefined) {
      throw invalid('callsubr is used in a font whose Font DICT has no local subroutines', at);
    }
    const literal = stack.length > 0 && pushedIn.at(-1) === frame.serial && pushedEnd.at(-1) === at;
    const operand: readonly [number, number] | undefined = literal ? [pushedStart.at(-1) ?? at, at] : undefined;
    const number = pop(at);
    const index = number + subroutineBias(subrs.count);
    if (!Number.isInteger(index) || index < 0 || index >= subrs.count) {
      throw invalid(`subroutine number ${String(number)} names no subroutine of ${String(subrs.count)}`, at);
    }
    visitor.call?.({ owner: frame.owner, at, operand, kind, index });
    if (frames.length > MAX_SUBROUTINE_DEPTH) {
      throw refused('depth', `subroutine calls are nested more than ${String(MAX_SUBROUTINE_DEPTH)} deep`, at);
    }
    const owner: CharstringOwner = kind === 'local' ? { kind, subrs, index } : { kind, index };
    const key = reuse
      ? `${kind}:${String(index)}:${String(stems)}:${width === undefined ? '' : String(width)}:${moved ? '1' : '0'}${masked ? '1' : '0'}:${stack.join(',')}`
      : undefined;
    // Building the key reads every argument, a step each.
    charge(key === undefined ? 0 : stack.length, at);
    const summary = key === undefined ? undefined : summaries.get(key);
    // A summary moved to a point where its end, its box or a point it reached lies past REUSE_REACH is not used: the subroutine is walked, so that its operators decide whether a point leaves the doubles as they would in a walk that reuses nothing.
    if (summary !== undefined && placesWithin(summary, x, y)) {
      reused = true;
      if (frames.length + summary.depth > MAX_SUBROUTINE_DEPTH) {
        throw refused('depth', `subroutine calls are nested more than ${String(MAX_SUBROUTINE_DEPTH)} deep`, at);
      }
      frame.depth = Math.max(frame.depth, summary.depth + 1);
      if (summary.box !== undefined) {
        frame.box = unionBox(frame.box, shifted(summary.box, x, y));
      }
      if (summary.reach !== undefined) {
        frame.reach = unionBox(frame.reach, shifted(summary.reach, x, y));
      }
      x += summary.dx;
      y += summary.dy;
      clear();
      for (const value of summary.stack) {
        push(value, at);
      }
      stems = summary.stems;
      width = summary.width;
      moved = summary.moved;
      masked = summary.masked;
      ended = summary.ended;
      return;
    }
    const [start, end] = objectAt(table, subrs, index);
    enter(owner, start, end, key);
  };

  const arg = (index: number): number => stack[index] ?? 0;

  // The argument `index` from the last, 0 being the last.
  const lastArg = (index: number): number => stack[stack.length - 1 - index] ?? 0;

  // Whether a curve operator that takes 4n or 4n + 1 arguments, n being at least 1, may have `count` of them. A lenient walk leaves the first two of 4n + 2 or 4n + 3 out, and with fewer than 4 left draws nothing, but has no reading of a single one.
  const curveCount = (count: number): boolean => (lenient ? count !== 1 : count >= 4 && count % 4 <= 1);

  // Adobe Technical Note #5177, 4.1: the curve operators that alternate between a horizontal and a vertical tangent, starting with `horizontal`, four arguments to a curve and an optional fifth last.
  const alternatingCurves = (horizontal: boolean, at: number): void => {
    const count = stack.length;
    if (!curveCount(count)) {
      throw invalid('an hvcurveto or vhcurveto has a count of arguments other than 4n or 4n + 1', at);
    }
    let across = horizontal;
    // Of 4n + 3 arguments FreeType leaves out the last too.
    const end = count % 4 === 3 ? count - 1 : count;
    for (let index = count % 4 > 1 ? 2 : 0; index + 4 <= end; index += 4) {
      const a = arg(index);
      const b = arg(index + 1);
      const c = arg(index + 2);
      const d = arg(index + 3);
      const last = index + 4 === end - 1 ? arg(end - 1) : 0;
      if (across) {
        curveTo(a, 0, b, c, last, d, at);
      } else {
        curveTo(0, a, b, c, d, last, at);
      }
      across = !across;
    }
  };

  // hhcurveto and vvcurveto: four arguments to a curve along one axis, after an optional first argument that offsets the first control point across it.
  const parallelCurves = (horizontal: boolean, at: number): void => {
    const count = stack.length;
    if (!curveCount(count)) {
      throw invalid('an hhcurveto or vvcurveto has a count of arguments other than 4n or 4n + 1', at);
    }
    let index = count % 4 > 1 ? 2 : 0;
    let across = 0;
    if (count % 2 === 1) {
      across = arg(index);
      index++;
    }
    for (; index + 4 <= count; index += 4) {
      const a = arg(index);
      const b = arg(index + 1);
      const c = arg(index + 2);
      const d = arg(index + 3);
      if (horizontal) {
        curveTo(a, across, b, c, d, 0, at);
      } else {
        curveTo(across, a, b, c, 0, d, at);
      }
      across = 0;
    }
  };

  const lines = (horizontal: boolean, at: number): void => {
    if (stack.length === 0 && !lenient) {
      throw invalid('an hlineto or vlineto has no arguments', at);
    }
    let across = horizontal;
    for (const value of stack) {
      if (across) {
        lineTo(value, 0, at);
      } else {
        lineTo(0, value, at);
      }
      across = !across;
    }
  };

  const expect = (pattern: (count: number) => boolean, name: string, at: number): void => {
    if (!pattern(stack.length)) {
      throw invalid(`${name} has ${String(stack.length)} arguments, a count its pattern does not allow`, at);
    }
  };

  const operator = (code: number, at: number, next: number): number => {
    const frame = top();
    switch (code) {
      case 1:
      case 18:
        readWidth(stack.length % 2 === 1);
        expect(count => lenient || count >= 2, 'hstem', at);
        addStems('horizontal', at);
        clear();
        return next;
      case 3:
      case 23:
        readWidth(stack.length % 2 === 1);
        expect(count => lenient || count >= 2, 'vstem', at);
        addStems('vertical', at);
        clear();
        return next;
      case 19:
      case 20: {
        readWidth(stack.length % 2 === 1);
        // Adobe Technical Note #5177, 4.3: arguments before a mask declare vertical stems, and the mask holds a bit for each stem, in whole bytes.
        addStems('vertical', at);
        clear();
        const length = Math.ceil(stems / 8);
        if (next + length > frame.end) {
          throw invalid('a hint mask runs past the end of its charstring', at);
        }
        charge(length, at);
        masked = true;
        visitor.mask?.(code === 19 ? 'hintmask' : 'cntrmask', frame.owner, at, table.slice(next, next + length));
        return next + length;
      }
      case 21:
        readWidth(lenient ? stack.length > 2 : stack.length === 3);
        expect(count => (lenient ? count >= 2 : count === 2), 'rmoveto', at);
        moveTo(lastArg(1), lastArg(0), at);
        clear();
        return next;
      case 22:
        readWidth(lenient ? stack.length > 1 : stack.length === 2);
        expect(count => (lenient ? count >= 1 : count === 1), 'hmoveto', at);
        moveTo(lastArg(0), 0, at);
        clear();
        return next;
      case 4:
        readWidth(lenient ? stack.length > 1 : stack.length === 2);
        expect(count => (lenient ? count >= 1 : count === 1), 'vmoveto', at);
        moveTo(0, lastArg(0), at);
        clear();
        return next;
      case 5:
        expect(count => (lenient || count >= 2) && count % 2 === 0, 'rlineto', at);
        for (let index = 0; index < stack.length; index += 2) {
          lineTo(arg(index), arg(index + 1), at);
        }
        clear();
        return next;
      case 6:
      case 7:
        lines(code === 6, at);
        clear();
        return next;
      case 8:
        expect(count => lenient || (count >= 6 && count % 6 === 0), 'rrcurveto', at);
        for (let index = 0; index + 6 <= stack.length; index += 6) {
          curveTo(arg(index), arg(index + 1), arg(index + 2), arg(index + 3), arg(index + 4), arg(index + 5), at);
        }
        clear();
        return next;
      case 24: {
        expect(count => (lenient ? count % 6 > 1 : count >= 8 && count % 6 === 2), 'rcurveline', at);
        const curves = stack.length - (stack.length % 6);
        for (let index = 0; index < curves; index += 6) {
          curveTo(arg(index), arg(index + 1), arg(index + 2), arg(index + 3), arg(index + 4), arg(index + 5), at);
        }
        lineTo(arg(curves), arg(curves + 1), at);
        clear();
        return next;
      }
      case 25: {
        expect(count => count >= 8 && count % 2 === 0, 'rlinecurve', at);
        const linesEnd = stack.length - 6;
        for (let index = 0; index < linesEnd; index += 2) {
          lineTo(arg(index), arg(index + 1), at);
        }
        curveTo(arg(linesEnd), arg(linesEnd + 1), arg(linesEnd + 2), arg(linesEnd + 3), arg(linesEnd + 4), arg(linesEnd + 5), at);
        clear();
        return next;
      }
      case 26:
      case 27:
        parallelCurves(code === 27, at);
        clear();
        return next;
      case 30:
      case 31:
        alternatingCurves(code === 31, at);
        clear();
        return next;
      case 10:
      case 29:
        call(code === 10 ? 'local' : 'global', at);
        return next;
      case 11:
        if (frames.length === 1) {
          throw invalid("return is used in a glyph's own charstring", at);
        }
        leave();
        return -1;
      case 14: {
        readWidth(stack.length === 1 || stack.length === 5);
        if (stack.length === 4 && visitor.seac !== undefined) {
          visitor.seac(arg(0), arg(1), arg(2), arg(3));
          ended = true;
          return -1;
        }
        if (stack.length === 4) {
          throw refused('seac', 'a charstring ends with the deprecated seac form of endchar, which composes standard-encoded glyphs', at);
        }
        expect(count => count === 0, 'endchar', at);
        ended = true;
        return -1;
      }
      default:
        throw invalid(`the charstring operator ${String(code)} is reserved`, at);
    }
  };

  const escapedOperator = (code: number, at: number): void => {
    switch (code) {
      // Adobe Technical Note #5177, Appendix C: dotsection is deprecated and "has always been treated as a no-op".
      case 0:
        clear();
        return;
      case 3:
      case 4: {
        const right = pop(at);
        const left = pop(at);
        push(code === 3 ? Number(left !== 0 && right !== 0) : Number(left !== 0 || right !== 0), at);
        return;
      }
      case 5:
        push(Number(pop(at) === 0), at);
        return;
      case 9:
        push(Math.abs(pop(at)), at);
        return;
      case 10:
      case 11:
      case 12:
      case 15:
      case 24: {
        const right = pop(at);
        const left = pop(at);
        if (code === 12 && right === 0) {
          throw invalid('a charstring divides by zero', at);
        }
        push(code === 10 ? left + right : code === 11 ? left - right : code === 12 ? left / right : code === 15 ? Number(left === right) : left * right, at);
        return;
      }
      case 14:
        push(-pop(at), at);
        return;
      case 18:
        pop(at);
        return;
      case 20: {
        const index = pop(at);
        const value = pop(at);
        transient[elementOf(index, at)] = value;
        markImpure();
        return;
      }
      case 21:
        push(transient[elementOf(pop(at), at)] ?? 0, at);
        markImpure();
        return;
      case 22: {
        const v2 = pop(at);
        const v1 = pop(at);
        const s2 = pop(at);
        const s1 = pop(at);
        push(v1 <= v2 ? s1 : s2, at);
        return;
      }
      case 23:
        // A value in (0, 1] from a fixed sequence; a glyph that uses it has no determined outline.
        seed = (seed * 16_807) % 2_147_483_647;
        push(seed / 2_147_483_647, at);
        undetermined = true;
        markImpure();
        return;
      case 26: {
        const value = pop(at);
        if (value < 0) {
          throw invalid('a charstring takes the square root of a negative number', at);
        }
        push(Math.sqrt(value), at);
        return;
      }
      case 27: {
        const value = pop(at);
        push(value, at);
        push(value, at);
        return;
      }
      case 28: {
        const second = pop(at);
        const first = pop(at);
        push(second, at);
        push(first, at);
        return;
      }
      case 29: {
        const index = pop(at);
        // "If i is negative, the top element is copied"; past the bottom of the stack, the result is undefined.
        const position = index < 0 ? stack.length - 1 : stack.length - 1 - Math.trunc(index);
        if (stack.length === 0 || position < 0) {
          throw invalid(`index ${String(index)} reaches past the bottom of the argument stack`, at);
        }
        push(stack[position] ?? 0, at);
        return;
      }
      case 30: {
        const shift = pop(at);
        const count = pop(at);
        if (!Number.isInteger(count) || count < 0 || count > stack.length || !Number.isInteger(shift)) {
          throw invalid(`roll of ${String(count)} elements by ${String(shift)} does not fit the argument stack`, at);
        }
        if (count > 0) {
          const elements = stack.splice(stack.length - count, count);
          const by = ((shift % count) + count) % count;
          const rolled = [...elements.slice(count - by), ...elements.slice(0, count - by)];
          pushedStart.length = stack.length;
          pushedEnd.length = stack.length;
          pushedIn.length = stack.length;
          for (const value of rolled) {
            push(value, at);
          }
        }
        return;
      }
      case 34:
      case 35:
      case 36:
      case 37:
        flex(code, at);
        clear();
        return;
      default:
        throw invalid(`the charstring operator 12 ${String(code)} is reserved`, at);
    }
  };

  const elementOf = (index: number, at: number): number => {
    if (!Number.isInteger(index) || index < 0 || index >= TRANSIENT_ELEMENTS) {
      throw invalid(`transient array element ${String(index)} is not from 0 to ${String(TRANSIENT_ELEMENTS - 1)}`, at);
    }
    return index;
  };

  // Adobe Technical Note #5177, 4.1: hflex, flex, hflex1 and flex1, each two curves; the flex depth only says when a renderer may draw them straight.
  const flex = (code: number, at: number): void => {
    const taken = FLEX_ARGUMENTS.get(code) ?? 0;
    expect(count => (lenient ? count >= taken : count === taken), FLEX_NAMES.get(code) ?? 'flex', at);
    const a = arg;
    if (code === 34) {
      curveTo(a(0), 0, a(1), a(2), a(3), 0, at);
      curveTo(a(4), 0, a(5), -a(2), a(6), 0, at);
    } else if (code === 35) {
      curveTo(a(0), a(1), a(2), a(3), a(4), a(5), at);
      curveTo(a(6), a(7), a(8), a(9), a(10), a(11), at);
    } else if (code === 36) {
      curveTo(a(0), a(1), a(2), a(3), a(4), 0, at);
      curveTo(a(5), 0, a(6), a(7), a(8), -(a(1) + a(3) + a(7)), at);
    } else {
      const dx = a(0) + a(2) + a(4) + a(6) + a(8);
      const dy = a(1) + a(3) + a(5) + a(7) + a(9);
      const horizontal = Math.abs(dx) > Math.abs(dy);
      curveTo(a(0), a(1), a(2), a(3), a(4), a(5), at);
      curveTo(a(6), a(7), a(8), a(9), horizontal ? a(10) : -dx, horizontal ? -dy : a(10), at);
    }
  };

  const needNumber = (length: number, at: number, end: number): void => {
    if (at + length > end) {
      throw invalid('a number runs past the end of its charstring', at);
    }
  };

  // The walk's flags change inside the closures above, which narrowing does not follow.
  const finished = (): boolean => ended;
  const determined = (): boolean => !undetermined;
  const run = (): void => {
    enter({ kind: 'glyph', index: glyph }, glyphStart, glyphEnd, undefined);
    while (!finished()) {
      const frame = top();
      if (frame.at >= frame.end && lenient) {
        if (frames.length === 1) {
          ended = true;
        } else {
          leave();
        }
        continue;
      }
      if (frame.at >= frame.end) {
        throw invalid(frames.length === 1 ? 'a glyph charstring ends without endchar' : 'a subroutine ends without return or endchar', frame.end);
      }
      const at = frame.at;
      const byte = table[at] ?? 0;
      charge(1, at);
      // Adobe Technical Note #5177, 3.2 and Table 1: numbers; 3.3: operators, 12 escaping a second byte.
      if (byte >= 32 && byte <= 246) {
        push(byte - 139, at, at, at + 1, frame.serial);
        frame.at = at + 1;
      } else if (byte >= 247 && byte <= 254) {
        needNumber(2, at, frame.end);
        const magnitude = (byte - (byte <= 250 ? 247 : 251)) * 256 + (table[at + 1] ?? 0) + 108;
        push(byte <= 250 ? magnitude : -magnitude, at, at, at + 2, frame.serial);
        frame.at = at + 2;
      } else if (byte === 28) {
        needNumber(3, at, frame.end);
        const value = (table[at + 1] ?? 0) * 256 + (table[at + 2] ?? 0);
        push(value >= 0x80_00 ? value - 0x1_00_00 : value, at, at, at + 3, frame.serial);
        frame.at = at + 3;
      } else if (byte === 255) {
        needNumber(5, at, frame.end);
        const value = (((table[at + 1] ?? 0) << 24) | ((table[at + 2] ?? 0) << 16) | ((table[at + 3] ?? 0) << 8) | (table[at + 4] ?? 0)) / 65_536;
        // A Fixed is not written as a subroutine number: FreeType refuses a call whose number is one, so rewriting it as an integer would draw what the source does not.
        push(value, at);
        frame.at = at + 5;
      } else if (byte === 12) {
        needNumber(2, at, frame.end);
        escapedOperator(table[at + 1] ?? 0, at);
        frame.at = at + 2;
      } else {
        // An operator may leave its frame (return) or enter another (a call), so the frame's position moves on first.
        frame.at = at + 1;
        const next = operator(byte, at, at + 1);
        if (next >= 0) {
          frame.at = next;
        }
      }
    }
    while (frames.length > 0) {
      leave();
    }
  };
  try {
    run();
  } finally {
    visitor.steps?.(steps);
  }
  return { width: width ?? defaultWidth, bounds: determined() ? (rootBox ?? 'empty') : 'undetermined', steps, reusable: summaries.size };
};

/**
 * Walks the charstring of `glyph` (Adobe Technical Note #5177), with the subroutines it calls, and reports to `visitor` what it draws and calls; returns the glyph's width and bounds.
 * The width is the Private DICT's nominalWidthX plus the extra first argument of the first stack-clearing operator (hstem, hstemhm, vstem, vstemhm, cntrmask, hintmask, rmoveto, hmoveto, vmoveto or endchar) when it has one, else defaultWidthX (3.1, 4.1 Note 4). Bounds include the turning points of curves.
 * Without a visitor for the path or stems, a subroutine called again in the same state, its operands, the stems declared before it and whether the width, a moveto and a hint mask have been read, is not walked again: its effect is reused, unless it used the transient array or random, or unless, moved to the point it is called from, its end, its box or a point it reached would lie more than 2^1023 from the origin, when it is walked again; at most MAX_REUSED_WALKS such effects are kept.
 * A reused effect moves the point by a displacement rounded where the subroutine was first walked, so once a walk has reused one, a point it reaches more than 2^1023 from the origin walks the glyph again from its start without reuse, within charstringStepLimit of its own and the budget left, and the walk decides whether a point leaves the doubles as a walk that reuses nothing does; the second walk reports its hint masks and calls again, and the steps of both are counted.
 * `budget` caps the steps below charstringStepLimit, for a caller that bounds the walks of many glyphs together. `mode` is `strict` by default; `lenient` reads the irregularities CharstringMode names instead of refusing them, and never reuses a subroutine walk.
 * Throws CharstringRefusalError of kind `invalid` for a reserved operator, a number or hint mask past the end of its charstring, more than MAX_CHARSTRING_ARGUMENTS arguments or MAX_STEM_HINTS stems, a stem hint declared after the first hint mask or moveto, an operator with too few arguments or a count its argument pattern does not allow, a line or curve before the first moveto, a subroutine number that is not an integer naming a subroutine, callsubr in a font whose Font DICT has no local subroutines, a charstring that ends without endchar or a subroutine without return or endchar, a charstring longer than MAX_CHARSTRING_LENGTH, a division by zero, the square root of a negative number, an index, roll or transient array element out of range, a result no double holds, and a moveto, line or curve whose point or control point no double holds, as finite arguments can sum to, and, where the walk computes bounds, a curve whose turning point evaluates past the largest double; of kind `seac` for endchar with the four arguments of the deprecated seac form (Appendix C); and of kind `depth` for calls nested deeper than MAX_SUBROUTINE_DEPTH and `steps` past charstringStepLimit or `budget`, whichever is smaller.
 */
export const walkGlyph = (
  table: Uint8Array,
  layout: CffLayout,
  glyph: number,
  visitor: CharstringVisitor = {},
  budget: number = Number.POSITIVE_INFINITY,
  mode: CharstringMode = 'strict',
): GlyphWalk => {
  try {
    return walkCharstring(table, layout, glyph, visitor, budget, mode, true, 0);
  } catch (error) {
    if (!(error instanceof WalkAgainError)) {
      throw error;
    }
    return walkCharstring(table, layout, glyph, visitor, budget, mode, false, error.steps);
  }
};

// A glyph box wider or taller than this many ems is taken as damage rather than an outline, as for TrueType glyph boxes, and so is one with an edge, or a top, further than this from the origin.
const MAX_GLYPH_EMS = 16;

const boxFits = (box: Rectangle, maxWidth: number, maxHeight: number): boolean => box[2] - box[0] <= maxWidth && box[3] - box[1] <= maxHeight;

/** Why and where walkGlyph stops before the end of a glyph. */
export interface CharstringRefusal {
  readonly kind: CharstringRefusalKind;
  readonly message: string;
  readonly offset: number;
}

/**
 * The error that refuses a glyph walkGlyph refuses: ResourceLimitError reason `font-charstring-steps` for a walk past its step budget, UnsupportedFeatureError reason `font-cff-seac` for the seac form of endchar in a name-keyed font, and ParseError reason `font-invalid` for any other refusal.
 * The seac form in a CID-keyed font is `font-invalid`, since it composes glyphs by StandardEncoding codes, which only a name-keyed font has (Adobe Technical Note #5177, Appendix C).
 */
export const charstringRefusalError = (refusal: CharstringRefusal, keying: CffLayout['keying']): ParseError | ResourceLimitError | UnsupportedFeatureError => {
  if (refusal.kind === 'seac' && keying === 'name') {
    return new UnsupportedFeatureError(
      'a glyph of a name-keyed CFF font ends with the deprecated seac form of endchar, which composes glyphs by StandardEncoding codes',
      'font-cff-seac',
    );
  }
  if (refusal.kind === 'steps') {
    return new ResourceLimitError('font-charstring-steps', refusal.message, refusal.offset);
  }
  return new ParseError(refusal.message, refusal.offset, 'font-invalid');
};

/** What the walks of a CFF font's glyphs give: each glyph's bounds, for a glyph walkGlyph does not walk to its end why, and for one it does the first call whose subroutine number the charstring computes. */
export interface CffGlyphWalks {
  /** The glyph's bounds in ems, glyph-space units divided by unitsPerEm, from the curves and lines walkGlyph finds: `empty` for a glyph that draws nothing, and undefined for an index past the glyph count, a glyph walkGlyph refuses or whose walk uses random, and a box wider or taller than 16 ems or with an edge more than 16 ems from the origin. */
  readonly bounds: (glyph: number) => Rectangle | 'empty' | undefined;
  /** The glyph's bounds in glyph-space units as walkGlyph reports them, with no limit on their size: `empty` for a glyph that draws nothing, `undetermined` for one whose walk uses random, and undefined for an index past the glyph count or a glyph walkGlyph refuses. */
  readonly glyphSpaceBounds: (glyph: number) => Rectangle | 'empty' | 'undetermined' | undefined;
  /** The top of the box in font units after applying the FontMatrix, or zero for an empty outline. Requires positive axis scales, a shear within a thousandth of 1 / unitsPerEm, no translation, a scaled box no wider or taller than 16 ems, and a top no more than 16 ems from the baseline. */
  readonly yMax: (glyph: number) => number | undefined;
  /** Why walkGlyph refuses the glyph, or undefined when it walks the glyph to its end or the index is past the glyph count. */
  readonly refusal: (glyph: number) => CharstringRefusal | undefined;
  /** The offset of the first callsubr or callgsubr the glyph's walk executes whose subroutine number is not an integer written just before it in the same charstring (SubroutineCall `operand`), or undefined when there is none, the walk is refused or the index is past the glyph count. */
  readonly computedCall: (glyph: number) => number | undefined;
}

/**
 * Walks the glyphs of a CFF font as they are asked for, each at most once for the life of the returned lookups.
 * It retains at most one entry per glyph of the parsed font (at most 65,535), with a box of four numbers or an empty or unavailable result, plus any refusal or computed call offset.
 * The entries are shared by vertical metrics, mark placement and glyph validation, and are released with the parsed font and its embedded handles.
 */
export const cffGlyphWalks = (table: Uint8Array, layout: CffLayout, unitsPerEm: number): CffGlyphWalks => {
  const matrixFor = cffFontMatrixReader(layout);
  const walks = new Map<
    number,
    {
      readonly box: Rectangle | 'empty' | 'undetermined' | undefined;
      readonly refusal: CharstringRefusal | undefined;
      readonly computedCall: number | undefined;
    }
  >();
  const walkOf = (glyph: number) => {
    if (!Number.isInteger(glyph) || glyph < 0 || glyph >= layout.charStrings.count) {
      return undefined;
    }
    let walk = walks.get(glyph);
    if (walk === undefined) {
      let computedCall: number | undefined;
      try {
        const { bounds } = walkGlyph(table, layout, glyph, {
          call: call => {
            if (call.operand === undefined) {
              computedCall ??= call.at;
            }
          },
        });
        walk = { box: bounds, refusal: undefined, computedCall };
      } catch (error) {
        if (!(error instanceof CharstringRefusalError)) {
          throw error;
        }
        walk = { box: undefined, refusal: { kind: error.kind, message: error.message, offset: error.offset }, computedCall: undefined };
      }
      walks.set(glyph, walk);
    }
    return walk;
  };
  return {
    bounds: glyph => {
      const box = walkOf(glyph)?.box;
      if (box === undefined || box === 'empty') {
        return box;
      }
      if (box === 'undetermined') {
        return undefined;
      }
      const limit = MAX_GLYPH_EMS * unitsPerEm;
      return boxFits(box, limit, limit) && box.every(edge => Math.abs(edge) <= limit)
        ? [box[0] / unitsPerEm, box[1] / unitsPerEm, box[2] / unitsPerEm, box[3] / unitsPerEm]
        : undefined;
    },
    glyphSpaceBounds: glyph => walkOf(glyph)?.box,
    yMax: glyph => {
      const box = walkOf(glyph)?.box;
      if (box === undefined || box === 'empty' || box === 'undetermined') {
        return box === 'empty' ? 0 : undefined;
      }
      const matrix = matrixFor(fdIndexOf(table, layout, glyph));
      if (matrix === undefined || !shearsWithinTolerance(matrix, unitsPerEm) || matrix[0] <= 0 || matrix[3] <= 0) {
        return undefined;
      }
      // ISO 32000-1:2008, 8.3.4: y' = b·x + d·y, so with d positive the top of the transformed box lies at its left or right top corner, which can lie above the transformed outline's top by at most |b| times the box's width.
      const top = box[3] * (matrix[3] * unitsPerEm) + Math.max(box[0] * matrix[1], box[2] * matrix[1]) * unitsPerEm;
      return Math.abs(top) <= MAX_GLYPH_EMS * unitsPerEm && boxFits(box, MAX_GLYPH_EMS / matrix[0], MAX_GLYPH_EMS / matrix[3]) ? top : undefined;
    },
    refusal: glyph => walkOf(glyph)?.refusal,
    computedCall: glyph => walkOf(glyph)?.computedCall,
  };
};
