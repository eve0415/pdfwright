import type { DashPattern, FillRule, LineCap, LineJoin, Paint, PathItem } from '../model/illustratorDocument.ts';
import type { Cursor } from './nativeCursor.ts';
import type { LayerState, Transparency } from './nativeGraphicState.ts';
import type { Decimal } from './nativeNumbers.ts';
import type { LineRecord } from './nativeOutline.ts';

import { ParseError } from '@pdfwright/core';

import { blendModeOfCode } from '../syntax/blendModeCodes.ts';

import { expectLine, peekLine } from './nativeCursor.ts';
import { colorDefinition, setGraphic, tagged, taggedDash } from './nativeGraphicState.ts';
import { decimalOf, equalsInteger, notNegative, numbers, real } from './nativeNumbers.ts';
import { paintIdentity, parsePaint, readRgbSpot } from './nativePaints.ts';
import { readRegistration } from './nativeRegistration.ts';
import { matchLiteralLine } from './nativeTokenizer.ts';
import { unsupported } from './nativeUnsupported.ts';

/** The paint operators that set the fill; their capitalised forms set the stroke. */
const FILL_PAINTS: ReadonlySet<string> = new Set(['k', 'x', 'g', 'Xk', 'Xx', 'Xs']);

const fillRuleOf = (line: string): FillRule | undefined => {
  if (line === '0 XR') {
    return 'nonzero';
  }
  if (line === '1 XR') {
    return 'evenodd';
  }
  return undefined;
};

// A stroke style line sets any of the line cap (J), line join (j), line width (w), miter limit (M) and dash pattern (d), in that order, as observed in files saved by Illustrator 28 to 31; the PostScript operators of the same names, whose operands any white space separates.
const STYLE_ENTRY = /(\S+)\s+([JjwM])(?:\s+|$)|\[([^\]]*)\]\s*(\S+)\s+d(?:\s+|$)/uy;

// ISO 32000-1:2008, 8.4.3.3 and 8.4.3.4: line cap and line join styles 0, 1 and 2.
const LINE_CAPS = ['butt', 'round', 'projecting'] as const satisfies Array<LineCap>;
const LINE_JOINS = ['miter', 'round', 'bevel'] as const satisfies Array<LineJoin>;

const styleIndex = (value: Decimal, name: string, offset: number): 0 | 1 | 2 => {
  for (const index of [0, 1, 2] as const) {
    if (equalsInteger(value, index)) {
      return index;
    }
  }
  throw new ParseError(`native line ${name} style is not 0, 1 or 2`, offset);
};

// ISO 32000-1:2008, 8.4.3.6: the dash lengths are not negative and not all 0, and an empty array paints a solid line, whatever the phase, so it is read with phase 0.
const dashOf = (lengths: string, phaseToken: string | undefined, offset: number): DashPattern => {
  decimalOf(phaseToken, offset);
  const phase = real(phaseToken, offset);
  const array: Array<number> = [];
  let allZero = true;
  // The tokens are read one at a time, so that a line of any number of them keeps only their values.
  for (const [token] of lengths.matchAll(/\S+/gu)) {
    const { negative, digits } = decimalOf(token, offset);
    if (negative) {
      throw new ParseError('native dash lengths are negative or all 0', offset);
    }
    allZero &&= digits === '';
    array.push(real(token, offset));
  }
  if (allZero && array.length > 0) {
    throw new ParseError('native dash lengths are negative or all 0', offset);
  }
  return array.length === 0 ? { array, phase: 0 } : { array, phase };
};

const applyStyleLine = ({ text, offset }: LineRecord, state: LayerState): boolean => {
  // An entry later on the line replaces an earlier one of its operator, so that a line of any number of them keeps one of each.
  const entries = new Map<string, () => void>();
  STYLE_ENTRY.lastIndex = 0;
  while (STYLE_ENTRY.lastIndex < text.length) {
    const match = STYLE_ENTRY.exec(text);
    if (match === null) {
      return false;
    }
    const [, value, operator, lengths, phase] = match;
    if (operator === undefined) {
      const dash = dashOf(lengths ?? '', phase, offset);
      entries.set('d', () => {
        setGraphic(state, 'dash', taggedDash(state, dash));
      });
      continue;
    }
    const decimal = decimalOf(value, offset);
    if (operator === 'J') {
      const cap = LINE_CAPS[styleIndex(decimal, 'cap', offset)];
      entries.set(operator, () => {
        setGraphic(state, 'cap', cap);
      });
    } else if (operator === 'j') {
      const join = LINE_JOINS[styleIndex(decimal, 'join', offset)];
      entries.set(operator, () => {
        setGraphic(state, 'join', join);
      });
    } else if (operator === 'M') {
      // ISO 32000-1:2008, 8.4.3.5: a miter limit is at least 1.
      if (decimal.negative || decimal.digits === '' || decimal.point < 1) {
        throw new ParseError('native miter limit is below 1', offset);
      }
      const limit = real(value, offset);
      entries.set(operator, () => {
        setGraphic(state, 'miterLimit', limit);
      });
    } else {
      const width = notNegative(value, offset, 'stroke width');
      entries.set(operator, () => {
        setGraphic(state, 'strokeWidth', width);
      });
    }
  }
  for (const apply of entries.values()) {
    apply();
  }
  return entries.size > 0;
};

// Files saved by Illustrator 28 to 31 use a decimal blend code from 0 through 15 (ISO 32000-1:2008, 11.3.5).
export const TRANSPARENCY_LINE: RegExp = /^(?:[0-9]|1[0-5]) (\S+) (\S+) (\S+) (\S+) Xy$/u;

const transparencyOf = ({ text, offset }: LineRecord): Transparency => {
  const [code, alpha, third, fourth, shape] = text.split(' ');
  const blendMode = blendModeOfCode(Number(code));
  const opacity = real(alpha, offset);
  if (blendMode === undefined || third !== '0' || fourth !== '0' || (shape !== '0' && shape !== '1') || opacity < 0 || opacity > 1) {
    return { kind: 'other', line: text };
  }
  const alphaIsShape = shape === '1';
  if (blendMode === 'Normal' && opacity === 1 && !alphaIsShape) {
    return { kind: 'neutral' };
  }
  return { kind: 'object', transparency: { opacity, blendMode, alphaIsShape } };
};

export const objectState = (value: Transparency): Pick<PathItem, 'transparency'> => (value.kind === 'object' ? { transparency: value.transparency } : {});

// The line that opens an art dictionary.
export const ART_DICTIONARY = '%_/ArtDictionary :';

export const skipArtDictionary = (cursor: Cursor): void => {
  expectLine(cursor, ART_DICTIONARY);
  while (!cursor.done() && peekLine(cursor) !== '%_;') {
    // Every line of an art dictionary is a comment, so a line that is not one would be artwork.
    const { text, offset } = cursor.takeRecord();
    if (!text.startsWith('%')) {
      throw unsupported(`native art dictionary holds the line ${text}`, offset);
    }
  }
  expectLine(cursor, '%_;');
  expectLine(cursor, '%_');
};

export const skipArtDictionaries = (cursor: Cursor): void => {
  while (peekLine(cursor) === ART_DICTIONARY) {
    skipArtDictionary(cursor);
  }
};

// A named appearance: a number, then one non-empty PostScript literal string, then XW, so that a second command on the line is never taken as part of the name.
const NAMED_APPEARANCE = [/^\d+ /u, /^ XW$/u] as const;

export const isNamedAppearance = (line: string): boolean => {
  const appearance = matchLiteralLine(line, ...NAMED_APPEARANCE);
  return appearance !== undefined && appearance[1] !== '()';
};

// Reads one line that sets state and reports whether it did; any other line is left unread.
export const consumeStateLine = (cursor: Cursor, state: LayerState): boolean => {
  const line = peekLine(cursor);
  if (line === undefined) {
    return false;
  }
  const offset = cursor.at();
  if (line === ART_DICTIONARY) {
    skipArtDictionary(cursor);
    return true;
  }
  // A line commented out with %_, such as a copy of art an appearance replaces, sets no state.
  if (line.startsWith('%')) {
    return false;
  }
  if (line === '0 A' || line === '1 A') {
    state.lock = cursor.takeLine() === '1 A';
    return true;
  }
  // Ap and D change neither the model nor the painted page: D is the direction flag of a compound path member, which keeps the direction its points give it.
  if (/^[01] (?:Ap|D)$/u.test(line)) {
    cursor.takeLine();
    return true;
  }
  if (line === '0 Xw' || line === '1 Xw') {
    state.hidden = cursor.takeLine() === '1 Xw';
    return true;
  }
  if (/^[01] [OR]$/u.test(line)) {
    setGraphic(state, line.endsWith('O') ? 'overprintFill' : 'overprintStroke', cursor.takeLine().startsWith('1'));
    return true;
  }
  const rule = fillRuleOf(line);
  if (rule !== undefined) {
    cursor.takeLine();
    state.fillRule = rule;
    return true;
  }
  const paintOperator = /(?:^| )(X[xX])$| (k|K|x|X|g|G|Xk|XK|Xa|XA|Xs|XS)$/u.exec(line);
  if (paintOperator !== null) {
    const record = cursor.takeRecord();
    const operator = paintOperator[1] ?? paintOperator[2] ?? '';
    let paint: Paint;
    if (paintOperator[1] !== undefined) {
      paint = readRgbSpot(record);
    } else if (operator === 'Xs' || operator === 'XS') {
      paint = readRegistration(record, state.registration);
    } else {
      paint = parsePaint(record);
    }
    if (paint.kind === 'spot') {
      state.spots.set(paint.spot, colorDefinition(state, record));
    }
    // A paint is identified by its value, so that the same colour written two ways is one paint.
    const channel = FILL_PAINTS.has(operator) ? 'fill' : 'stroke';
    setGraphic(state, channel, tagged(state, paintIdentity(paint), paint));
    return true;
  }
  if (TRANSPARENCY_LINE.test(line)) {
    numbers(line.split(' ').slice(1, 5), offset);
    const record = cursor.takeRecord();
    const transparency = transparencyOf(record);
    const value = tagged(state, JSON.stringify(transparency), transparency);
    // A transparency line that no object uses before another replaces it would be lost, whether it was meant for the object before it or for the layer.
    const unused = state.unusedTransparency;
    if (unused !== undefined && state.graphic.transparency?.id !== value.id) {
      throw unsupported(`native transparency line ${unused.text} is used by no object`, unused.offset);
    }
    setGraphic(state, 'transparency', value);
    state.unusedTransparency = transparency.kind === 'neutral' ? undefined : record;
    return true;
  }
  const record = cursor.peek();
  if (record?.kind === 'line' && applyStyleLine(record, state)) {
    cursor.takeLine();
    return true;
  }
  return false;
};
