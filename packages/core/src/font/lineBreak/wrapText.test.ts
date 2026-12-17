import type { TextMeasure, WrappedLine } from './wrapText.ts';

import fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { InvalidArgumentError } from '../../error/invalidArgumentError.ts';
import { syntheticTrueType } from '../../testing/syntheticTrueType.ts';
import { parseOpenTypeFont } from '../fontFile/parseOpenTypeFont.ts';

import { lineBreaks } from './lineBreaks.ts';
import { wrapText } from './wrapText.ts';

// A caller without type checking can pass any value, so the tests do.
const untyped = (text: unknown, measure: unknown, maxWidth: unknown, options?: unknown): Array<WrappedLine> =>
  // @ts-expect-error -- a caller without type checking can pass any value.
  wrapText(text, measure, maxWidth, options);

// Widths that differ per character, so that a piece measured at the wrong boundary changes the sum.
const WEIGHTS = new Map([
  ['a', 7],
  ['b', 11],
  ['c', 10],
  ['d', 10],
  ['e', 10],
  ['f', 10],
  ['g', 10],
  ['h', 10],
  [' ', 5],
  ['漢', 13],
  ['ぁ', 4],
  ['〜', 3],
  ['、', 17],
  ['「', 2],
  ['\u200B', 0],
]);

const weigh = (segment: string): number => {
  let sum = 0;
  for (const character of segment) {
    const weight = WEIGHTS.get(character);
    if (weight === undefined) {
      throw new Error(`no weight for U+${(character.codePointAt(0) ?? 0).toString(16)}`);
    }
    sum += weight;
  }
  return sum;
};

// WEIGHTS, checking that measure sees no empty string and no line terminator.
const checkedWeigh: TextMeasure = segment => {
  expect(segment).not.toBe('');
  expect(segment).not.toContain('\n');
  return weigh(segment);
};

// A measure, by WEIGHTS unless given another, that records what it was called with.
const recorded = (inner: TextMeasure = weigh): { calls: Array<string>; measure: TextMeasure } => {
  const calls: Array<string> = [];
  return {
    calls,
    measure: segment => {
      calls.push(segment);
      return inner(segment);
    },
  };
};

// The text up to its trailing spaces and line terminator.
const trimmed = (text: string): string => text.replace(/ *(?:\r\n|[\n\v\f\r\u0085\u2028\u2029])?$/u, '');

describe('wrapText', () => {
  it('fits a line exactly maxWidth wide and breaks one a unit wider, not counting the spaces at its end', () => {
    const fitting = recorded();
    // a is 7 and b 11, so `ab` is 18, `cd` 20, and `ab cd` 18 + 5 + 20 = 43.
    expect(wrapText('ab cd ef', fitting.measure, 43)).toStrictEqual([
      { text: 'ab cd ', start: 0, end: 6, width: 43 },
      { text: 'ef', start: 6, end: 8, width: 20 },
    ]);
    expect(fitting.calls).toStrictEqual(['ab', ' ', 'cd', ' ', 'ef']);
    // The space between ab and cd counts, so 42, the width without it plus 4, does not hold them.
    expect(wrapText('ab cd ef', weigh, 42)).toStrictEqual([
      { text: 'ab ', start: 0, end: 3, width: 18 },
      { text: 'cd ', start: 3, end: 6, width: 20 },
      { text: 'ef', start: 6, end: 8, width: 20 },
    ]);
  });

  it('stores the width the fit test compared, summed left to right', () => {
    // (0.3 + 0.2) + 0.1 is 0.6, while 0.3 + (0.2 + 0.1) is 0.6000000000000001, which would exceed maxWidth.
    const fractional = new Map([
      ['a', 0.3],
      [' ', 0.2],
      ['b', 0.1],
    ]);
    const measure: TextMeasure = segment => fractional.get(segment) ?? Number.NaN;
    expect(wrapText('a b', measure, 0.6)).toStrictEqual([{ text: 'a b', start: 0, end: 3, width: 0.6 }]);
  });

  it('counts the spaces at the start of a line', () => {
    // `  ab` is 5 + 5 + 18 = 28, and adding ` cd` would make 53.
    expect(wrapText('  ab cd', weigh, 28)).toStrictEqual([
      { text: '  ab ', start: 0, end: 5, width: 28 },
      { text: 'cd', start: 5, end: 7, width: 20 },
    ]);
    expect(wrapText('  ab cd', weigh, 27)).toStrictEqual([
      { text: '  ', start: 0, end: 2, width: 0 },
      { text: 'ab ', start: 2, end: 5, width: 18 },
      { text: 'cd', start: 5, end: 7, width: 20 },
    ]);
  });

  it('ends a line at each mandatory break, without measuring the line terminator or the spaces before it', () => {
    const { calls, measure } = recorded();
    expect(wrapText('ab \ncd\r\n\r\nef', measure, Number.POSITIVE_INFINITY)).toStrictEqual([
      { text: 'ab \n', start: 0, end: 4, width: 18 },
      { text: 'cd\r\n', start: 4, end: 8, width: 20 },
      { text: '\r\n', start: 8, end: 10, width: 0 },
      { text: 'ef', start: 10, end: 12, width: 20 },
    ]);
    expect(calls).toStrictEqual(['ab', 'cd', 'ef']);
    // U+2028 LINE SEPARATOR is BK; it is built from its code point, since written in a string literal it stops the workers project from loading the module.
    const separator = String.fromCodePoint(0x20_28);
    expect(wrapText(`ab${separator}cd\n`, weigh, 0)).toStrictEqual([
      { text: `ab${separator}`, start: 0, end: 3, width: 18 },
      { text: 'cd\n', start: 3, end: 6, width: 20 },
    ]);
  });

  it('gives an empty text no lines and calls no measure', () => {
    const { calls, measure } = recorded();
    expect(wrapText('', measure, 10)).toStrictEqual([]);
    expect(calls).toStrictEqual([]);
  });

  it('puts a run with no break opportunity wider than maxWidth on a line of its own, wider than maxWidth', () => {
    // abcdefgh is 7 + 11 + 60 = 78.
    expect(wrapText('ab abcdefgh cd', weigh, 50)).toStrictEqual([
      { text: 'ab ', start: 0, end: 3, width: 18 },
      { text: 'abcdefgh ', start: 3, end: 12, width: 78 },
      { text: 'cd', start: 12, end: 14, width: 20 },
    ]);
    expect(wrapText('abcdefgh ab', weigh, 50)).toStrictEqual([
      { text: 'abcdefgh ', start: 0, end: 9, width: 78 },
      { text: 'ab', start: 9, end: 11, width: 18 },
    ]);
  });

  it('breaks Japanese text at an unmapped U+200B, which adds no width with textWidth', () => {
    // 漢 advances 1000 units and ぁ 500, and .notdef 700; the font maps no U+200B.
    const font = parseOpenTypeFont(
      syntheticTrueType({
        name: 'WrapText',
        glyphs: [{ advance: 700 }, { advance: 1000 }, { advance: 500 }],
        characters: [
          [0x6f_22, 1],
          [0x30_41, 2],
        ],
      }),
    );
    const { calls, measure } = recorded(segment => font.textWidth(segment, 1000));
    // The default strictness allows no break before the small kana ぁ, so without U+200B the first three characters stay together.
    expect(wrapText('漢ぁぁ漢', measure, 1500)).toStrictEqual([
      { text: '漢ぁぁ', start: 0, end: 3, width: 2000 },
      { text: '漢', start: 3, end: 4, width: 1000 },
    ]);
    expect(wrapText('漢ぁ\u200Bぁ漢', measure, 1500)).toStrictEqual([
      { text: '漢ぁ\u200B', start: 0, end: 3, width: 1500 },
      { text: 'ぁ漢', start: 3, end: 5, width: 1500 },
    ]);
    expect(calls).toStrictEqual(['漢ぁぁ', '漢', '漢ぁ\u200B', 'ぁ', '漢']);
  });

  it('breaks at the opportunities of the strictness it is given, strict by default', () => {
    // lineBreaks gives 漢〜漢ぁ the offsets [2, 4] under strict, [1, 2, 4] under normal and [1, 2, 3, 4] under loose; 13 is the width of 漢.
    const strict = [
      { text: '漢〜', start: 0, end: 2, width: 16 },
      { text: '漢ぁ', start: 2, end: 4, width: 17 },
    ];
    expect(wrapText('漢〜漢ぁ', weigh, 13)).toStrictEqual(strict);
    expect(wrapText('漢〜漢ぁ', weigh, 13, {})).toStrictEqual(strict);
    expect(wrapText('漢〜漢ぁ', weigh, 13, { strictness: 'strict' })).toStrictEqual(strict);
    expect(wrapText('漢〜漢ぁ', weigh, 13, { strictness: 'normal' })).toStrictEqual([
      { text: '漢', start: 0, end: 1, width: 13 },
      { text: '〜', start: 1, end: 2, width: 3 },
      { text: '漢ぁ', start: 2, end: 4, width: 17 },
    ]);
    expect(wrapText('漢〜漢ぁ', weigh, 13, { strictness: 'loose' })).toStrictEqual([
      { text: '漢', start: 0, end: 1, width: 13 },
      { text: '〜', start: 1, end: 2, width: 3 },
      { text: '漢', start: 2, end: 3, width: 13 },
      { text: 'ぁ', start: 3, end: 4, width: 4 },
    ]);
  });

  it('refuses options that are not an object and a strictness other than strict, normal and loose', () => {
    for (const options of [null, 'loose', 42]) {
      expect(() => untyped('ab', weigh, 10, options)).toThrow(InvalidArgumentError);
      expect(() => untyped('ab', weigh, 10, options)).toThrow(expect.objectContaining({ reason: 'wrap-text-input', argument: 'options' }));
    }
    expect(() => untyped('ab', weigh, 10, { strictness: 'anywhere' })).toThrow(InvalidArgumentError);
    expect(() => untyped('ab', weigh, 10, { strictness: 'anywhere' })).toThrow(
      expect.objectContaining({ reason: 'wrap-text-input', argument: 'options.strictness' }),
    );
    expect(untyped('ab', weigh, 10, { strictness: undefined })).toStrictEqual([{ text: 'ab', start: 0, end: 2, width: 18 }]);
  });

  it('refuses a text that is not a string, a measure that is not a function and a maxWidth below 0', () => {
    expect(() => untyped(1, weigh, 10)).toThrow(InvalidArgumentError);
    expect(() => untyped(1, weigh, 10)).toThrow(expect.objectContaining({ reason: 'wrap-text-input', argument: 'text' }));
    expect(() => untyped('ab', 'weigh', 10)).toThrow(InvalidArgumentError);
    expect(() => untyped('ab', 'weigh', 10)).toThrow(expect.objectContaining({ reason: 'wrap-text-input', argument: 'measure' }));
    expect(() => untyped('ab', weigh, '10')).toThrow(InvalidArgumentError);
    expect(() => untyped('ab', weigh, '10')).toThrow(expect.objectContaining({ reason: 'wrap-text-input', argument: 'maxWidth' }));
    expect(() => untyped('ab', weigh, Number.NaN)).toThrow(InvalidArgumentError);
    expect(() => untyped('ab', weigh, Number.NaN)).toThrow(expect.objectContaining({ reason: 'wrap-text-input', argument: 'maxWidth' }));
    expect(() => untyped('ab', weigh, -Number.MIN_VALUE)).toThrow(InvalidArgumentError);
    expect(() => untyped('ab', weigh, -Number.MIN_VALUE)).toThrow(expect.objectContaining({ reason: 'wrap-text-input', argument: 'maxWidth' }));
    expect(wrapText('ab', weigh, 0)).toStrictEqual([{ text: 'ab', start: 0, end: 2, width: 18 }]);
  });

  it('refuses a width from measure that is not a finite number of 0 or more', () => {
    for (const width of [-Number.MIN_VALUE, Number.NaN, Number.POSITIVE_INFINITY, '1', undefined]) {
      expect(() => untyped('ab cd', () => width, 10)).toThrow(InvalidArgumentError);
      expect(() => untyped('ab cd', () => width, 10)).toThrow(expect.objectContaining({ reason: 'wrap-text-width' }));
    }
    expect(wrapText('ab cd', () => 0, 0)).toStrictEqual([{ text: 'ab cd', start: 0, end: 5, width: 0 }]);
  });

  describe('properties', () => {
    const texts = fc.string({ unit: fc.constantFrom('a', 'b', ' ', '\n', '漢', 'ぁ', '、', '「', '\u200B') });

    it('returns lines that join back to the text, measure their text without trailing spaces, and take every segment that fits', () => {
      fc.assert(
        fc.property(texts, fc.integer({ min: 0, max: 60 }), (text, maxWidth) => {
          const lines = wrapText(text, checkedWeigh, maxWidth);
          const breaks = lineBreaks(text);
          const allowed = new Set(breaks.filter(({ kind }) => kind === 'allowed').map(({ offset }) => offset));
          const mandatory = breaks.filter(({ kind }) => kind === 'mandatory').map(({ offset }) => offset);
          expect(lines.map(line => line.text).join('')).toBe(text);
          expect(lines.map(line => line.start)).toStrictEqual(lines.map((_, index) => lines[index - 1]?.end ?? 0));
          expect(lines.map(line => line.text)).toStrictEqual(lines.map(({ start, end }) => text.slice(start, end)));
          expect(lines.map(line => line.width)).toStrictEqual(lines.map(line => weigh(trimmed(line.text))));
          // Every mandatory break ends a line, and every other line end is an allowed break.
          expect(mandatory.every(offset => lines.some(({ end }) => end === offset))).toBe(true);
          expect(lines.every(({ end }) => allowed.has(end) || mandatory.includes(end))).toBe(true);
          // A line wider than maxWidth holds one segment: no allowed break inside it.
          const inside = lines.filter(line => line.width > maxWidth).flatMap(line => [...allowed].filter(offset => offset > line.start && offset < line.end));
          expect(inside).toStrictEqual([]);
          // A line that ends at an allowed break could not take the next segment.
          const taking = lines
            .filter(line => allowed.has(line.end))
            .map(line => weigh(trimmed(text.slice(line.start, breaks.find(({ offset }) => offset > line.end)?.offset))));
          expect(taking.filter(width => width <= maxWidth)).toStrictEqual([]);
        }),
      );
    });
  });
});
