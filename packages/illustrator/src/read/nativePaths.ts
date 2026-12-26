import type {
  Fill,
  FillRule,
  GradientPaint,
  ObjectTransparency,
  PathGeometry,
  PathItem,
  Point,
  Segment,
  Stroke,
  Subpath,
} from '../model/illustratorDocument.ts';
import type { Cursor } from './nativeCursor.ts';
import type { GradientLines } from './nativeGradients.ts';
import type { LayerState } from './nativeGraphicState.ts';
import type { LayerHeld } from './nativeHeld.ts';
import type { LineRecord } from './nativeOutline.ts';
import type { Unholdable } from './nativeUnholdable.ts';

import { ParseError } from '@pdfwright/core';

import { expectLine, peekLine } from './nativeCursor.ts';
import { readGradientFill } from './nativeGradients.ts';
import { identityOf, setGraphic, used, usedFillRule } from './nativeGraphicState.ts';
import { CURVE_BYTES, LINE_BYTES, holdItem } from './nativeHeld.ts';
import { numbers } from './nativeNumbers.ts';
import { consumeStateLine, objectState } from './nativeStateLines.ts';
import { matchLiteralLine } from './nativeTokenizer.ts';
import { unsupported } from './nativeUnsupported.ts';

const modelPoint = (cursor: Cursor, values: ReadonlyArray<number>, offset: number): Point => {
  const [x, y] = values;
  if (x === undefined || y === undefined) {
    throw new ParseError('native point is missing coordinates', offset);
  }
  return [cursor.modelX(x, offset), cursor.modelY(y, offset)];
};

const SEGMENT_OPERANDS = new Map([
  ['L', 2],
  ['l', 2],
  ['C', 6],
  ['c', 6],
  ['V', 4],
  ['v', 4],
  ['Y', 4],
  ['y', 4],
]);

// Illustrator writes a curve whose first control point lies on the current point with v (V at a corner anchor) and one whose second control point lies on its end with y (Y), as the PDF operators v and y do; ISO 32000-1:2008, 8.5.2.1, Table 59.
const parseSubpath = (cursor: Cursor, held: LayerHeld): Subpath => {
  const first = cursor.takeRecord();
  // One token more than a line of this kind holds is enough to refuse a longer one, whose tokens would otherwise all be kept.
  const firstTokens = first.text.split(' ', 4);
  if (firstTokens.length !== 3 || firstTokens.at(-1) !== 'm') {
    throw unsupported(`native path must start with m, got ${first.text}`, first.offset);
  }
  const start = modelPoint(cursor, numbers(firstTokens.slice(0, 2), first.offset), first.offset);
  const segments: Array<Segment> = [];
  let current = start;
  while (!cursor.done()) {
    const line = peekLine(cursor);
    // A line commented out with %_ is never a segment.
    if (line === undefined || line.startsWith('%')) {
      break;
    }
    const offset = cursor.at();
    const operator = line.slice(line.lastIndexOf(' ') + 1);
    const operands = SEGMENT_OPERANDS.get(operator);
    if (operands === undefined) {
      break;
    }
    const tokens = line.split(' ', operands + 2);
    // A segment line holds its operands and its operator and nothing else, so a second operator on the line is never dropped.
    if (tokens.length !== operands + 1) {
      throw unsupported(`unsupported native path segment ${line}`, offset);
    }
    holdItem(held, operands === 2 ? LINE_BYTES : CURVE_BYTES);
    const smooth = operator === operator.toLowerCase();
    let segment: Segment;
    if (operator === 'L' || operator === 'l') {
      segment = { kind: 'line', to: modelPoint(cursor, numbers(tokens.slice(0, 2), offset), offset), anchor: smooth ? 'smooth' : 'corner' };
    } else if (operator === 'C' || operator === 'c') {
      const coordinates = numbers(tokens.slice(0, 6), offset);
      segment = {
        kind: 'curve',
        control1: modelPoint(cursor, coordinates.slice(0, 2), offset),
        control2: modelPoint(cursor, coordinates.slice(2, 4), offset),
        to: modelPoint(cursor, coordinates.slice(4, 6), offset),
        anchor: smooth ? 'smooth' : 'corner',
      };
    } else {
      const coordinates = numbers(tokens.slice(0, 4), offset);
      const control = modelPoint(cursor, coordinates.slice(0, 2), offset);
      const to = modelPoint(cursor, coordinates.slice(2, 4), offset);
      const firstOnCurrent = operator === 'V' || operator === 'v';
      segment = {
        kind: 'curve',
        control1: firstOnCurrent ? current : control,
        control2: firstOnCurrent ? control : to,
        to,
        anchor: smooth ? 'smooth' : 'corner',
      };
    }
    cursor.takeLine();
    segments.push(segment);
    current = segment.to;
  }
  return { start, segments };
};

/** How a path object ends: painted, filled with a gradient (instance, `f` or `F`, `0 BB`), as a clipping path (`h W n`, or `H W N` for one left open), as a clipping path that also fills (`h W f`), unpainted (`n`, `N` or `H` alone), or as a guide (`(op) *`). */
type PathEnding = 'fill' | 'gradient' | 'stroke' | 'fill-stroke' | 'clip' | 'filled-clip' | 'unpainted' | 'guide';

export const isClipEnding = (ending: PathEnding): boolean => ending === 'clip' || ending === 'filled-clip';

export interface PathObject {
  readonly subpath: Subpath;
  readonly ending: PathEnding;
  readonly operator: LineRecord;
  /** The gradient a gradient ending paints. */
  readonly gradient?: GradientPaint;
}

// The lower-case operators close the subpath before painting it and the upper-case ones leave it open, as the PostScript-derived operators of Illustrator's native format do: f and F fill, s and S stroke, b and B fill and stroke. Filling or clipping encloses the same area either way (ISO 32000-1:2008, 8.5.3.1), so only a stroke draws the difference.
const PAINT_ENDINGS = new Map<string, { readonly ending: PathEnding; readonly closed: boolean }>([
  ['f', { ending: 'fill', closed: true }],
  ['F', { ending: 'fill', closed: false }],
  ['s', { ending: 'stroke', closed: true }],
  ['S', { ending: 'stroke', closed: false }],
  ['b', { ending: 'fill-stroke', closed: true }],
  ['B', { ending: 'fill-stroke', closed: false }],
]);

interface PathEndingRead {
  readonly ending: PathEnding;
  readonly closed: boolean;
  readonly operator: LineRecord;
  readonly gradient?: GradientLines;
}

// A guide's ending: one PostScript literal string and *.
const GUIDE_ENDING = [/^/u, /^ \*$/u] as const;

const parsePathEnding = (cursor: Cursor): PathEndingRead => {
  const operator = cursor.takeRecord();
  const { text, offset } = operator;
  const painted = PAINT_ENDINGS.get(text);
  if (painted !== undefined) {
    return { ...painted, operator };
  }
  // Adobe Illustrator File Format Specification (1998): Bb … BB paints a gradient instance; the path inside fills it, open or closed, and nothing else is read there.
  if (text === 'Bb') {
    const radial = peekLine(cursor)?.endsWith(' Bh') === true;
    if (radial) {
      expectLine(cursor, '0 0 0 0 Bh');
    }
    const bg = cursor.takeRecord();
    const xm = cursor.takeRecord();
    const fill = cursor.takeRecord();
    if (fill.text !== 'f' && fill.text !== 'F') {
      throw unsupported(`unsupported native gradient path operator ${fill.text}`, fill.offset);
    }
    expectLine(cursor, '0 BB');
    return { ending: 'gradient', closed: fill.text === 'f', operator, gradient: { radial, bg, xm } };
  }
  if ((text === 'h' || text === 'H') && peekLine(cursor) === 'W') {
    cursor.takeLine();
    if (text === 'h' && peekLine(cursor) === 'f') {
      cursor.takeLine();
      return { ending: 'filled-clip', closed: true, operator };
    }
    expectLine(cursor, text === 'h' ? 'n' : 'N');
    return { ending: 'clip', closed: text === 'h', operator };
  }
  if (text === 'n' || text === 'N' || text === 'H') {
    return { ending: 'unpainted', closed: text === 'n', operator };
  }
  if (matchLiteralLine(text, ...GUIDE_ENDING) !== undefined) {
    return { ending: 'guide', closed: true, operator };
  }
  throw unsupported(`unsupported native path operator ${text}`, offset);
};

// A path object starts with its anchor count or, without one, with its first point; a line commented out with %_ starts none.
export const isPathStart = (line: string): boolean => /^\d+ As$/u.test(line) || /^[^%\s]\S* \S+ m$/u.test(line);

export const parsePathObject = (cursor: Cursor, state: LayerState): PathObject => {
  if (/^\d+ As$/u.test(peekLine(cursor) ?? '')) {
    cursor.takeLine();
  }
  while (consumeStateLine(cursor, state)) {
    // State lines between the anchor count and the first point set state like any other.
  }
  const subpath = parseSubpath(cursor, state);
  const { ending, closed, operator, gradient } = parsePathEnding(cursor);
  if (gradient === undefined) {
    return { subpath: { ...subpath, closed }, ending, operator };
  }
  const read = readGradientFill(cursor, subpath, gradient, state.gradients);
  // The gradient's definition is held for the whole read.
  state.spots.set(read.gradient, { offset: operator.offset, bytes: 0 });
  return { subpath: { ...subpath, closed }, ending, operator, gradient: read.paint };
};

interface Painting {
  readonly transparency?: ObjectTransparency;
  readonly fill?: Fill;
  readonly stroke?: Stroke;
}

const fillOf = (state: LayerState, offset: number): Fill => {
  const paint = used(state, 'fill', offset).value;
  const overprint = used(state, 'overprintFill', offset);
  return { paint, overprint };
};

const strokeOf = (state: LayerState, offset: number): Stroke => {
  const paint = used(state, 'stroke', offset).value;
  const width = used(state, 'strokeWidth', offset);
  const overprint = used(state, 'overprintStroke', offset);
  const cap = used(state, 'cap', offset);
  const join = used(state, 'join', offset);
  const miterLimit = used(state, 'miterLimit', offset);
  const dash = used(state, 'dash', offset).value;
  return { paint, width, overprint, cap, join, miterLimit, dash };
};

/** What a path object's operator draws with: its painting, or none for a clipping path, its fill rule and its lock. */
export interface Drawing {
  readonly painting: Painting | undefined;
  readonly fillRule: FillRule;
  readonly locked: boolean;
  /** Equal for two operators that draw alike, built from line identities so that it never holds a colorant name. */
  readonly signature: string;
}

// ISO 32000-1:2008, 8.5.3.2: a subpath of one point paints nothing when open, and a dot only under round caps when closed, which Ghostscript draws and MuPDF and poppler do not; the model has no subpath without a segment.
const POINT_PATH: Unholdable = { skip: 'point-path', description: 'native path with a subpath of a single point' };

export const drawingOf = ({ subpath, ending, operator: { offset }, gradient }: PathObject, state: LayerState): Drawing | Unholdable => {
  const { lock } = state;
  // The transparency in effect applies to every path object, even one it changes nothing for.
  state.unusedTransparency = undefined;
  if (gradient !== undefined) {
    const transparency = used(state, 'transparency', offset).value;
    const fillRule = usedFillRule(state, offset);
    if (used(state, 'overprintFill', offset)) {
      throw unsupported('native gradient fill overprints', offset);
    }
    // The gradient sets no fill colour, and what fill state it leaves is not known, so a later path that fills without setting one is refused.
    setGraphic(state, 'fill', undefined);
    if (transparency.kind === 'other') {
      return { skip: 'object-transparency', description: `native path under transparency ${transparency.line}` };
    }
    // A subpath of one point has no extent along the ramp, which readGradientFill has already refused.
    return {
      painting: { ...objectState(transparency), fill: { paint: gradient, overprint: false } },
      fillRule,
      locked: lock,
      signature: JSON.stringify(['gradient', fillRule, lock]),
    };
  }
  if (ending === 'guide') {
    return { skip: 'guide', description: 'native guide' };
  }
  if (ending === 'unpainted') {
    return { skip: 'unpainted-path', description: 'unpainted native path' };
  }
  if (ending === 'clip') {
    const fillRule = usedFillRule(state, offset);
    const signature = `clip ${fillRule} ${String(lock)}`;
    return subpath.segments.length === 0 ? { ...POINT_PATH, signature } : { painting: undefined, fillRule, locked: lock, signature };
  }
  if (ending === 'filled-clip') {
    // A clipping group in the model has no fill, so a clipping path that also fills leaves its clipping group out; every value the fill uses is still refused when it is unset or ambiguous.
    const fillRule = usedFillRule(state, offset);
    used(state, 'transparency', offset);
    fillOf(state, offset);
    const { graphic } = state;
    // Compound clipping path members that also fill are compared on everything the fill uses, as painted members are.
    const signature = JSON.stringify(['filled-clip', fillRule, lock, identityOf(graphic, 'fill'), graphic.overprintFill, identityOf(graphic, 'transparency')]);
    return { skip: 'filled-clip', description: 'native clipping path that also fills', signature };
  }
  // Every value the operator uses is refused when it is unset or ambiguous, before any of them decides that the path is left out.
  const transparency = used(state, 'transparency', offset).value;
  const fill = ending === 'stroke' ? undefined : fillOf(state, offset);
  const stroke = ending === 'fill' ? undefined : strokeOf(state, offset);
  // The stroke is the same under either fill rule, so a stroked path that fills nothing needs none set.
  const fillRule = fill === undefined ? (state.fillRule ?? 'nonzero') : usedFillRule(state, offset);
  if (transparency.kind === 'other') {
    return { skip: 'object-transparency', description: `native path under transparency ${transparency.line}` };
  }
  const { graphic } = state;
  const signature = JSON.stringify([
    ending,
    fillRule,
    lock,
    fill === undefined ? null : [identityOf(graphic, 'fill'), graphic.overprintFill],
    stroke === undefined
      ? null
      : [
          identityOf(graphic, 'stroke'),
          graphic.strokeWidth,
          graphic.overprintStroke,
          graphic.cap,
          graphic.join,
          graphic.miterLimit,
          identityOf(graphic, 'dash'),
        ],
  ]);
  if (subpath.segments.length === 0) {
    return { ...POINT_PATH, signature };
  }
  let painting: Painting;
  if (stroke === undefined) {
    painting = fill === undefined ? {} : { fill };
  } else {
    painting = fill === undefined ? { stroke } : { fill, stroke };
  }
  return { painting: { ...painting, ...objectState(transparency) }, fillRule, locked: lock, signature };
};

export const pathItem = (geometry: PathGeometry, painting: Painting, locked: boolean): PathItem => ({ kind: 'path', locked, geometry, ...painting });
