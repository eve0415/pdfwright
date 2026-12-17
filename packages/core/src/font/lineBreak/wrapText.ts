import type { LineBreakStrictness } from './lineBreaks.ts';

import { InvalidArgumentError } from '../../error/invalidArgumentError.ts';
import { shownValue } from '../../error/shownValue.ts';
import { sourceClusterStarts } from '../fontFile/textUnits.ts';

import { graphemeClusterBoundaries } from './graphemeClusters.ts';
import { lineBreaks, strictnessOption } from './lineBreaks.ts';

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

/** What `wrapText` does with a segment wider than `maxWidth` on its own, named after the values of the CSS `overflow-wrap` property (CSS Text Module Level 3, CRD 2026-08-14, 5.4): `normal` leaves it whole on a line of its own, and `anywhere` splits it between extended grapheme clusters. */
export type OverflowWrap = 'normal' | 'anywhere';

/** Options of `wrapText`. */
export interface WrapTextOptions {
  /** The strictness `lineBreaks` finds the opportunities with, as CSS Text Module Level 3 (CRD 2026-08-14, 5.2) names the levels of `line-break`: `strict`, the default, `normal` or `loose`. */
  readonly strictness?: LineBreakStrictness;
  /** `anywhere` splits a segment wider than `maxWidth` on its own between extended grapheme clusters, as CSS `overflow-wrap: anywhere` does; `normal`, the default, leaves it whole on a line of its own. */
  readonly overflowWrap?: OverflowWrap;
}

const SPACE = 0x20;

// The characters of the classes BK, CR, LF and NL, after which a line must end (UAX #14 LB4 and LB5).
const isLineTerminator = (code: number): boolean =>
  code === 0x0a || code === 0x0b || code === 0x0c || code === 0x0d || code === 0x85 || code === 0x20_28 || code === 0x20_29;

// The options a call asks for, after checking its arguments as a caller without type checking can pass them.
const checkArguments = (
  text: unknown,
  measure: unknown,
  maxWidth: unknown,
  options: unknown,
): { readonly strictness: LineBreakStrictness; readonly overflowWrap: OverflowWrap } => {
  if (typeof text !== 'string') {
    throw new InvalidArgumentError(`wrapText: text ${shownValue(text)} is not a string`, 'wrap-text-input', 'text');
  }
  if (typeof measure !== 'function') {
    throw new InvalidArgumentError(`wrapText: measure ${shownValue(measure)} is not a function`, 'wrap-text-input', 'measure');
  }
  if (typeof maxWidth !== 'number' || Number.isNaN(maxWidth) || maxWidth < 0) {
    throw new InvalidArgumentError(`wrapText: maxWidth ${shownValue(maxWidth)} is not a number of 0 or more`, 'wrap-text-input', 'maxWidth');
  }
  const strictness = strictnessOption(options, 'wrapText', 'wrap-text-input');
  const overflowWrap = typeof options === 'object' && options !== null && 'overflowWrap' in options ? options.overflowWrap : undefined;
  if (overflowWrap === undefined) {
    return { strictness, overflowWrap: 'normal' };
  }
  if (overflowWrap !== 'normal' && overflowWrap !== 'anywhere') {
    throw new InvalidArgumentError(
      `wrapText: overflowWrap ${shownValue(overflowWrap)} is not 'normal' or 'anywhere'`,
      'wrap-text-input',
      'options.overflowWrap',
    );
  }
  return { strictness, overflowWrap };
};

/**
 * Wraps a text into lines no wider than `maxWidth` where it can, ending lines only at the line break opportunities `lineBreaks` finds (UAX #14, Unicode 18.0.0) with the strictness `options.strictness` names, `strict` by default, as CSS Text Module Level 3 (CRD 2026-08-14, 5.2) names the levels of `line-break`, or, under `options.overflowWrap: 'anywhere'`, between the clusters of a segment wider than `maxWidth`: it fills each line with as many segments between opportunities as fit, ends a line at each mandatory break, and returns the lines in order. Their texts join back to the text, and an empty text has no lines; a text that ends in a line terminator has no empty line after it.
 *
 * `measure` is called once with each segment's text up to its trailing spaces, and once with those spaces where an allowed break follows them; never with an empty string or a line terminator. A line's `width` is the sum of the widths of the pieces on it, left to right, without the spaces at its end, which do not count against `maxWidth` (UAX #14 LB7), and without its line terminator. A line fits when its width is at most `maxWidth`. With `font.textWidth` as the measure, the sum equals the width of the line measured whole where the font's advances add across the breaks, as they do in font units (a `fontSize` equal to `unitsPerEm`); at another size the sum can differ from the whole by floating-point rounding.
 *
 * A segment wider than `maxWidth` on its own, such as a word with no opportunity inside it, takes a line of its own whose width exceeds `maxWidth` under `options.overflowWrap: 'normal'`, the default. Under `'anywhere'`, as CSS `overflow-wrap: anywhere` breaks it (CSS Text Module Level 3, CRD 2026-08-14, 5.4), it is split after it has moved to a new line: into pieces at the extended grapheme cluster boundaries of UAX #29 (Unicode 18.0.0), the typographic character units of CSS Text Module Level 3, 1, that do not fall inside a group of a base and its marks that `show` draws whole. The pieces go on the line while the line's width with them is at most `maxWidth`, at least one on each line, so a single cluster wider than `maxWidth` takes a line of its own, and the last piece's line takes the segments that follow as any line does; spaces at the end of a piece hang at the end of a line like the spaces after a segment. No hyphen is inserted. `measure` is also called once with each piece, after the call with the whole segment, except that spaces ending a piece are measured apart from the text before them, as a segment's trailing spaces are; a line that holds pieces has the sum of their widths as its width, whatever the whole measured. A segment no wider than `maxWidth` is never split, so text whose segments all fit gives the same lines and the same calls of `measure` in either mode. An unmapped U+200B ZERO WIDTH SPACE measures 0 with `textWidth`, so it adds an opportunity without adding width.
 *
 * The line texts keep their trailing spaces and line terminator: draw each line's text without them with `show`, which refuses a character the font does not map, and move to the next line with `move`. The work is that of `lineBreaks`, plus at most two calls of `measure` per opportunity; under `'anywhere'`, the first segment wider than `maxWidth` adds one grapheme cluster segmentation of the text, and each such segment one call per piece.
 *
 * Throws InvalidArgumentError reason `wrap-text-input` for a text that is not a string, a measure that is not a function, a `maxWidth` that is not a number of 0 or more, options that are not an object, a strictness other than `strict`, `normal` and `loose` or an overflowWrap other than `normal` and `anywhere`, with an `argument` naming which, and reason `wrap-text-width` when `measure` returns a value that is not a finite number of 0 or more.
 */
export const wrapText = (text: string, measure: TextMeasure, maxWidth: number, options?: WrapTextOptions): Array<WrappedLine> => {
  const { strictness, overflowWrap } = checkArguments(text, measure, maxWidth, options);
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
  // The offsets where a segment may be split, read over the whole text on the first segment that needs them: the extended grapheme cluster boundaries, the index of the first one not yet passed, and whether a group of sourceClusters starts at an offset.
  let boundaries: ReadonlyArray<number> | undefined;
  let boundary = 0;
  let groupStarts: ((offset: number) => boolean) | undefined;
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
      // A segment wider than maxWidth on its own did not fit after anything, so it starts the line here. Its pieces go on the line while they fit, and each line takes at least one (CSS Text Module Level 3, CRD 2026-08-14, 5.4).
      if (overflowWrap === 'anywhere' && contentWidth > maxWidth) {
        boundaries ??= graphemeClusterBoundaries(text);
        groupStarts ??= sourceClusterStarts(text);
        while ((boundaries[boundary] ?? contentEnd) <= previous) {
          boundary++;
        }
        width = 0;
        spaces = 0;
        let pieceStart = previous;
        while (pieceStart < contentEnd) {
          // A split falls between extended grapheme clusters (UAX #29, Unicode 18.0.0; CSS Text Module Level 3, 1) and never inside a group that show draws whole. A boundary at or after the end of the segment's text stays for the segments after it, since the last cluster can run past that end.
          let pieceEnd = contentEnd;
          for (let next = boundaries[boundary]; next !== undefined && next < contentEnd; next = boundaries[boundary]) {
            boundary++;
            if (groupStarts(next)) {
              pieceEnd = next;
              break;
            }
          }
          // A piece is measured as a segment is, up to its trailing spaces and then those spaces, which hang at the end of a line: a space inside the segment, which UAX #14 LB13 keeps with what follows, is a piece of its own, and a space after a Prepend ends the Prepend's cluster (UAX #29 GB9b).
          let pieceContentEnd = pieceEnd;
          while (pieceContentEnd > pieceStart && text.charCodeAt(pieceContentEnd - 1) === SPACE) {
            pieceContentEnd--;
          }
          if (pieceContentEnd > pieceStart) {
            const pieceWidth = measured(text.slice(pieceStart, pieceContentEnd));
            const pieceLineWidth = width + spaces + pieceWidth;
            if (pieceStart > start && pieceLineWidth > maxWidth) {
              lines.push({ text: text.slice(start, pieceStart), start, end: pieceStart, width });
              start = pieceStart;
              width = pieceWidth;
            } else {
              width = pieceLineWidth;
            }
            spaces = 0;
          }
          spaces += measured(text.slice(pieceContentEnd, pieceEnd));
          pieceStart = pieceEnd;
        }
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
