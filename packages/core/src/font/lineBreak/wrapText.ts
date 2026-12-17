import type { LineBreakStrictness } from './lineBreaks.ts';

import { InvalidArgumentError } from '../../error/invalidArgumentError.ts';
import { shownValue } from '../../error/shownValue.ts';

import { isStrictness, lineBreaks } from './lineBreaks.ts';

/** Measures a piece of text, such as `(segment) => font.textWidth(segment, size)`: the width, a finite number of 0 or more, in the unit of `maxWidth`. */
export type TextMeasure = (segment: string) => number;

/** A line of `wrapText`: the text from the UTF-16 offset `start` up to `end`, and its width. */
export interface WrappedLine {
  readonly text: string;
  readonly start: number;
  readonly end: number;
  /** The width of the text, without its trailing spaces and line terminator. */
  readonly width: number;
}

/** Options of `wrapText`. */
export interface WrapTextOptions {
  /** The strictness `lineBreaks` finds the opportunities with, as CSS Text Module Level 3 (CRD 2026-08-14, 5.2) names the levels of `line-break`: `strict`, the default, `normal` or `loose`. */
  readonly strictness?: LineBreakStrictness;
}

const SPACE = 0x20;

// The characters of the classes BK, CR, LF and NL, after which a line must end (UAX #14 LB4 and LB5).
const isLineTerminator = (code: number): boolean =>
  code === 0x0a || code === 0x0b || code === 0x0c || code === 0x0d || code === 0x85 || code === 0x20_28 || code === 0x20_29;

// The strictness a call asks for, after checking its arguments as a caller without type checking can pass them.
const checkArguments = (text: unknown, measure: unknown, maxWidth: unknown, options: unknown): LineBreakStrictness => {
  if (typeof text !== 'string') {
    throw new InvalidArgumentError(`wrapText: text ${shownValue(text)} is not a string`, 'wrap-text-input', 'text');
  }
  if (typeof measure !== 'function') {
    throw new InvalidArgumentError(`wrapText: measure ${shownValue(measure)} is not a function`, 'wrap-text-input', 'measure');
  }
  if (typeof maxWidth !== 'number' || Number.isNaN(maxWidth) || maxWidth < 0) {
    throw new InvalidArgumentError(`wrapText: maxWidth ${shownValue(maxWidth)} is not a number of 0 or more`, 'wrap-text-input', 'maxWidth');
  }
  if (options === undefined) {
    return 'strict';
  }
  if (typeof options !== 'object' || options === null) {
    throw new InvalidArgumentError(`wrapText: options ${shownValue(options)} is not an object`, 'wrap-text-input', 'options');
  }
  const strictness = 'strictness' in options ? options.strictness : undefined;
  if (strictness === undefined) {
    return 'strict';
  }
  if (!isStrictness(strictness)) {
    throw new InvalidArgumentError(
      `wrapText: strictness ${shownValue(strictness)} is not 'strict', 'normal' or 'loose'`,
      'wrap-text-input',
      'options.strictness',
    );
  }
  return strictness;
};

/**
 * Wraps a text into lines no wider than `maxWidth` where it can, ending lines only at the line break opportunities `lineBreaks` finds (UAX #14, Unicode 18.0.0) with the strictness `options.strictness` names, `strict` by default, as CSS Text Module Level 3 (CRD 2026-08-14, 5.2) names the levels of `line-break`: it fills each line with as many segments between opportunities as fit, ends a line at each mandatory break, and returns the lines in order. Their texts join back to the text, and an empty text has no lines; a text that ends in a line terminator has no empty line after it.
 *
 * `measure` is called once with each segment's text up to its trailing spaces, and once with those spaces where an allowed break follows them; never with an empty string or a line terminator. A line's `width` is the sum of the widths of the pieces on it, left to right, without the spaces at its end, which do not count against `maxWidth` (UAX #14 LB7), and without its line terminator. A line fits when its width is at most `maxWidth`. With `font.textWidth` as the measure, the sum equals the width of the line measured whole where the font's advances add across the breaks, as they do in font units (a `fontSize` equal to `unitsPerEm`); at another size the sum can differ from the whole by floating-point rounding.
 *
 * A segment wider than `maxWidth` on its own, such as a word with no opportunity inside it, takes a line of its own whose width exceeds `maxWidth`: no emergency break inside it, as CSS `overflow-wrap: anywhere` would make, is taken. An unmapped U+200B ZERO WIDTH SPACE measures 0 with `textWidth`, so it adds an opportunity without adding width.
 *
 * The line texts keep their trailing spaces and line terminator: draw each line's text without them with `show`, which refuses a character the font does not map, and move to the next line with `move`. The work is that of `lineBreaks`, plus at most two calls of `measure` per opportunity.
 *
 * Throws InvalidArgumentError reason `wrap-text-input` for a text that is not a string, a measure that is not a function, a `maxWidth` that is not a number of 0 or more, options that are not an object or a strictness other than `strict`, `normal` and `loose`, with an `argument` naming which, and reason `wrap-text-width` when `measure` returns a value that is not a finite number of 0 or more.
 */
export const wrapText = (text: string, measure: TextMeasure, maxWidth: number, options?: WrapTextOptions): Array<WrappedLine> => {
  const strictness = checkArguments(text, measure, maxWidth, options);
  const measured = (piece: string): number => {
    if (piece === '') {
      return 0;
    }
    const width: unknown = measure(piece);
    if (typeof width !== 'number' || !Number.isFinite(width) || width < 0) {
      throw new InvalidArgumentError(`wrapText: measure returned ${shownValue(width)}, which is not a finite number of 0 or more`, 'wrap-text-width');
    }
    return width;
  };
  const lines: Array<WrappedLine> = [];
  // The start of the current line, its width up to the end of its last segment's text, and the width of the spaces after that text.
  let start = 0;
  let width = 0;
  let spaces = 0;
  let previous = 0;
  for (const { offset, kind } of lineBreaks(text, { strictness })) {
    let spacesEnd = offset;
    while (spacesEnd > previous && isLineTerminator(text.charCodeAt(spacesEnd - 1))) {
      spacesEnd--;
    }
    let contentEnd = spacesEnd;
    while (contentEnd > previous && text.charCodeAt(contentEnd - 1) === SPACE) {
      contentEnd--;
    }
    if (contentEnd > previous) {
      const contentWidth = measured(text.slice(previous, contentEnd));
      // The fit test and the stored width add the same pieces in the same order, so a line that passes it is no wider than maxWidth.
      const lineWidth = width + spaces + contentWidth;
      if (previous > start && lineWidth > maxWidth) {
        lines.push({ text: text.slice(start, previous), start, end: previous, width });
        start = previous;
        width = contentWidth;
      } else {
        width = lineWidth;
      }
      spaces = 0;
    }
    if (kind === 'mandatory') {
      lines.push({ text: text.slice(start, offset), start, end: offset, width });
      start = offset;
      width = 0;
      spaces = 0;
    } else {
      spaces += measured(text.slice(contentEnd, spacesEnd));
    }
    previous = offset;
  }
  return lines;
};
