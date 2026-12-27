import type { TextMeasure, WrappedLine } from './wrapText.ts';

import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { InvalidArgumentError } from '../../error/invalidArgumentError.ts';
import { syntheticTrueType } from '../../testing/syntheticTrueType.ts';
import { parseOpenTypeFont } from '../fontFile/parseOpenTypeFont.ts';
import { sourceClusters } from '../fontFile/textUnits.ts';

import { graphemeClusterBoundaries } from './graphemeClusters.ts';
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
  ['\u0301', 2],
  ['\u2060', 1],
  ['\u0E01', 6],
  ['\u0E33', 4],
  ['\u0915', 9],
  ['\u094D', 1],
  ['\u0937', 8],
  ['\u093F', 3],
  ['\u1000', 3],
  ['\u102C', 5],
  ['\u0600', 4],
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

// Half a unit per UTF-16 code unit.
const half: TextMeasure = segment => segment.length / 2;

// wrapText by WEIGHTS under overflowWrap anywhere.
const anywhere = (text: string, maxWidth: number): Array<WrappedLine> => wrapText(text, weigh, maxWidth, { overflowWrap: 'anywhere' });

// The offsets where anywhere may split: extended grapheme cluster boundaries that are also boundaries of sourceClusters.
const splitOffsets = (text: string): Array<number> => {
  const groupEnds = new Set<number>();
  let end = 0;
  for (const cluster of sourceClusters(text)) {
    end += cluster.text.length;
    groupEnds.add(end);
  }
  return graphemeClusterBoundaries(text).filter(offset => groupEnds.has(offset));
};
const clusterTexts = fc.string({
  unit: fc.constantFrom(
    'a',
    'b',
    ' ',
    '\n',
    '漢',
    '、',
    '\u200B',
    '\u0301',
    '\u2060',
    '\u0E01',
    '\u0E33',
    '\u0915',
    '\u094D',
    '\u0937',
    '\u1000',
    '\u102C',
    '\u0600',
  ),
});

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

  it('ends a line at each character of the classes BK, CR, LF and NL, and measures none of them', () => {
    // LF, LINE TABULATION, FORM FEED, CR, NEXT LINE, LINE SEPARATOR and PARAGRAPH SEPARATOR, built from code points as U+2028 is above.
    const terminators = [0x0a, 0x0b, 0x0c, 0x0d, 0x85, 0x20_28, 0x20_29].map(codePoint => String.fromCodePoint(codePoint));
    const letters = ['a', 'b', 'c', 'd', 'e', 'f', 'g'];
    const text = `${letters.map((letter, index) => `${letter}${terminators[index] ?? ''}`).join('')}h`;
    const { calls, measure } = recorded();
    expect(wrapText(text, measure, Number.POSITIVE_INFINITY).map(line => line.text)).toStrictEqual([
      ...letters.map((letter, index) => `${letter}${terminators[index] ?? ''}`),
      'h',
    ]);
    expect(calls).toStrictEqual([...letters, 'h']);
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

  describe('overflowWrap', () => {
    it('splits the address of the example into two lines under anywhere and leaves it whole under normal', () => {
      // UAX #14 LB25 keeps the hyphen with the digit after it, so the address has no opportunity.
      const address = 'order-1234567890@example.com';
      const whole = [{ text: address, start: 0, end: 28, width: 14 }];
      expect(wrapText(address, half, 8)).toStrictEqual(whole);
      expect(wrapText(address, half, 8, { overflowWrap: 'normal' })).toStrictEqual(whole);
      expect(untyped(address, half, 8, { overflowWrap: undefined })).toStrictEqual(whole);
      expect(wrapText(address, half, 8, { overflowWrap: 'anywhere' })).toStrictEqual([
        { text: 'order-1234567890', start: 0, end: 16, width: 8 },
        { text: '@example.com', start: 16, end: 28, width: 6 },
      ]);
    });

    it('splits a segment one unit wider than maxWidth and not one exactly maxWidth wide', () => {
      // abc is 7 + 11 + 10 = 28.
      const exact = recorded();
      expect(wrapText('abc', exact.measure, 28, { overflowWrap: 'anywhere' })).toStrictEqual([{ text: 'abc', start: 0, end: 3, width: 28 }]);
      expect(exact.calls).toStrictEqual(['abc']);
      expect(wrapText('abc', weigh, 27, { overflowWrap: 'anywhere' })).toStrictEqual([
        { text: 'ab', start: 0, end: 2, width: 18 },
        { text: 'c', start: 2, end: 3, width: 10 },
      ]);
      // A piece that brings the line to exactly maxWidth stays on it: aba is 25.
      expect(wrapText('abab', weigh, 25, { overflowWrap: 'anywhere' })).toStrictEqual([
        { text: 'aba', start: 0, end: 3, width: 25 },
        { text: 'b', start: 3, end: 4, width: 11 },
      ]);
    });

    it('moves an overflowing segment to a new line before splitting it, and lets the next segment share its last line', () => {
      // Four a are 28, and aa b is 14 + 5 + 11 = 30.
      const text = `ab ${'a'.repeat(10)} b`;
      expect(wrapText(text, weigh, 30)).toStrictEqual([
        { text: 'ab ', start: 0, end: 3, width: 18 },
        { text: 'aaaaaaaaaa ', start: 3, end: 14, width: 70 },
        { text: 'b', start: 14, end: 15, width: 11 },
      ]);
      expect(wrapText(text, weigh, 30, { overflowWrap: 'anywhere' })).toStrictEqual([
        { text: 'ab ', start: 0, end: 3, width: 18 },
        { text: 'aaaa', start: 3, end: 7, width: 28 },
        { text: 'aaaa', start: 7, end: 11, width: 28 },
        { text: 'aa b', start: 11, end: 15, width: 30 },
      ]);
    });

    it('hangs the spaces at the end of a piece at the end of a line and counts them inside one', () => {
      // UAX #14 LB13 keeps 、 with the spaces before it, so each text is one segment.
      expect(wrapText('ab 、', weigh, 20, { overflowWrap: 'anywhere' })).toStrictEqual([
        { text: 'ab ', start: 0, end: 3, width: 18 },
        { text: '、', start: 3, end: 4, width: 17 },
      ]);
      // a 、 is 7 + 5 + 17 = 29.
      expect(wrapText('a 、、', weigh, 30, { overflowWrap: 'anywhere' })).toStrictEqual([
        { text: 'a 、', start: 0, end: 3, width: 29 },
        { text: '、', start: 3, end: 4, width: 17 },
      ]);
      // UAX #14 LB7 and LB13 keep both spaces with the 、 after them in one segment, and the two space-only pieces add up: a 、 after them is 7 + 5 + 5 + 17 = 34.
      expect(wrapText('a  、、', weigh, 35, { overflowWrap: 'anywhere' })).toStrictEqual([
        { text: 'a  、', start: 0, end: 4, width: 34 },
        { text: '、', start: 4, end: 5, width: 17 },
      ]);
      // The space after the Prepend U+0600 ends its cluster (UAX #29 GB9b), and is measured apart from it as a segment's trailing spaces are.
      const prepended = recorded();
      expect(wrapText('a\u0600 、', prepended.measure, 20, { overflowWrap: 'anywhere' })).toStrictEqual([
        { text: 'a\u0600 ', start: 0, end: 3, width: 11 },
        { text: '、', start: 3, end: 4, width: 17 },
      ]);
      expect(prepended.calls).toStrictEqual(['a\u0600 、', 'a', '\u0600', ' ', '、']);
    });

    it('puts one cluster on each line at maxWidth 0', () => {
      expect(wrapText('ae\u0301b c', weigh, 0, { overflowWrap: 'anywhere' })).toStrictEqual([
        { text: 'a', start: 0, end: 1, width: 7 },
        { text: 'e\u0301', start: 1, end: 3, width: 12 },
        { text: 'b ', start: 3, end: 5, width: 11 },
        { text: 'c', start: 5, end: 6, width: 10 },
      ]);
    });

    it('splits a segment around a group longer than the 256 code units sourceClusters allows', () => {
      const marks = '\u0301'.repeat(300);
      expect(anywhere(`a${marks}b`, 0)).toStrictEqual([
        { text: `a${marks}`, start: 0, end: 301, width: 607 },
        { text: 'b', start: 301, end: 302, width: 11 },
      ]);
    });

    it('keeps a split offset inside a segment when the last cluster of the segment before runs into it', () => {
      // U+0600 is a Prepend (UAX #29 GB9b), so its cluster takes the space and both marks after it, across the opportunity UAX #14 LB18 gives after the space.
      expect(anywhere('a\u0600 \u0301\u0301bb', 0)).toStrictEqual([
        { text: 'a', start: 0, end: 1, width: 7 },
        { text: '\u0600 ', start: 1, end: 3, width: 4 },
        { text: '\u0301\u0301', start: 3, end: 5, width: 4 },
        { text: 'b', start: 5, end: 6, width: 11 },
        { text: 'b', start: 6, end: 7, width: 11 },
      ]);
    });

    it('splits a kinsoku pair only when it is wider than maxWidth on its own', () => {
      // 漢 is 13 and 、 17; UAX #14 LB13 keeps 、 with the character before it.
      expect(wrapText('漢、', weigh, 20)).toStrictEqual([{ text: '漢、', start: 0, end: 2, width: 30 }]);
      expect(wrapText('漢、', weigh, 20, { overflowWrap: 'anywhere' })).toStrictEqual([
        { text: '漢', start: 0, end: 1, width: 13 },
        { text: '、', start: 1, end: 2, width: 17 },
      ]);
      const pairs = [
        { text: '漢、', start: 0, end: 2, width: 30 },
        { text: '漢、', start: 2, end: 4, width: 30 },
      ];
      expect(wrapText('漢、漢、', weigh, 30)).toStrictEqual(pairs);
      expect(wrapText('漢、漢、', weigh, 30, { overflowWrap: 'anywhere' })).toStrictEqual(pairs);
    });

    it('splits only between extended grapheme clusters that sourceClusters also keeps apart', () => {
      // Each width is below one cluster, so a split inside a cluster would put its pieces on separate lines.
      expect(anywhere('e\u0301'.repeat(3), 11)).toStrictEqual([
        { text: 'e\u0301', start: 0, end: 2, width: 12 },
        { text: 'e\u0301', start: 2, end: 4, width: 12 },
        { text: 'e\u0301', start: 4, end: 6, width: 12 },
      ]);
      // U+0E33 THAI CHARACTER SARA AM is a SpacingMark (UAX #29 GB9a), which sourceClusters does not group.
      expect(anywhere('\u0E01\u0E33'.repeat(3), 9)).toStrictEqual([
        { text: '\u0E01\u0E33', start: 0, end: 2, width: 10 },
        { text: '\u0E01\u0E33', start: 2, end: 4, width: 10 },
        { text: '\u0E01\u0E33', start: 4, end: 6, width: 10 },
      ]);
      // UAX #29 GB9c keeps the conjunct whole, while sourceClusters splits it after the virama.
      expect(anywhere('\u0915\u094D\u0937\u093F'.repeat(2), 20)).toStrictEqual([
        { text: '\u0915\u094D\u0937\u093F', start: 0, end: 4, width: 21 },
        { text: '\u0915\u094D\u0937\u093F', start: 4, end: 8, width: 21 },
      ]);
      // UAX #29 breaks after U+2060 WORD JOINER, a Control (GB5), but sourceClusters keeps it with the base and the mark after it. The first group is 10 and the second 14, so 13 separates a split before b from one after either U+2060.
      expect(anywhere('a\u2060\u0301b\u2060\u0301', 13)).toStrictEqual([
        { text: 'a\u2060\u0301', start: 0, end: 3, width: 10 },
        { text: 'b\u2060\u0301', start: 3, end: 6, width: 14 },
      ]);
      // UAX #29 leaves the Mc U+102C MYANMAR VOWEL SIGN AA as Other, but sourceClusters groups it with its base. A cluster is 8; at 8, U+1000 and U+102C would fill the line apart as well as together, so 7 is the width that tells them apart.
      expect(anywhere('\u1000\u102C'.repeat(2), 7)).toStrictEqual([
        { text: '\u1000\u102C', start: 0, end: 2, width: 8 },
        { text: '\u1000\u102C', start: 2, end: 4, width: 8 },
      ]);
    });

    it('measures each piece of an overflowing segment once more, in order, and nothing more when every segment fits', () => {
      const splitting = recorded();
      expect(wrapText('ab abc', splitting.measure, 20, { overflowWrap: 'anywhere' })).toStrictEqual([
        { text: 'ab ', start: 0, end: 3, width: 18 },
        { text: 'ab', start: 3, end: 5, width: 18 },
        { text: 'c', start: 5, end: 6, width: 10 },
      ]);
      expect(splitting.calls).toStrictEqual(['ab', ' ', 'abc', 'a', 'b', 'c']);
      const fitting = recorded();
      wrapText('ab cd ef', fitting.measure, 43, { overflowWrap: 'anywhere' });
      expect(fitting.calls).toStrictEqual(['ab', ' ', 'cd', ' ', 'ef']);
    });

    it('refuses an overflowWrap other than normal and anywhere', () => {
      for (const overflowWrap of ['break-word', null, 1]) {
        expect(() => untyped('ab', weigh, 10, { overflowWrap })).toThrow(InvalidArgumentError);
        expect(() => untyped('ab', weigh, 10, { overflowWrap })).toThrow(
          expect.objectContaining({ reason: 'wrap-text-input', argument: 'options.overflowWrap' }),
        );
      }
    });
  });

  describe('properties', () => {
    const texts = fc.string({ unit: fc.constantFrom('a', 'b', ' ', '\n', '漢', 'ぁ', '、', '「', '\u200B') });

    it('returns lines that join back to the text, measure their text without trailing spaces, and take every segment that fits', async () => {
      await fc.assert(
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

    it('under anywhere, splits only overflowing segments and only between clusters', async () => {
      await fc.assert(
        fc.property(clusterTexts, fc.integer({ min: 0, max: 40 }), (text, maxWidth) => {
          const lines = wrapText(text, checkedWeigh, maxWidth, { overflowWrap: 'anywhere' });
          const breaks = lineBreaks(text).map(({ offset }) => offset);
          const splits = splitOffsets(text);
          expect(lines.map(line => line.text).join('')).toBe(text);
          expect(lines.map(line => line.start)).toStrictEqual(lines.map((_, index) => lines[index - 1]?.end ?? 0));
          expect(lines.map(line => line.text)).toStrictEqual(lines.map(({ start, end }) => text.slice(start, end)));
          expect(lines.map(line => line.width)).toStrictEqual(lines.map(line => weigh(trimmed(line.text))));
          // A line wider than maxWidth holds one cluster.
          const inside = lines
            .filter(line => line.width > maxWidth)
            .flatMap(line => splits.filter(offset => offset > line.start && offset < line.start + trimmed(line.text).length));
          expect(inside).toStrictEqual([]);
          // Every line end is an opportunity, or a split offset inside a segment wider than maxWidth on its own.
          const overflowing = breaks
            .map((offset, index) => {
              const start = breaks[index - 1] ?? 0;
              return { start, end: start + trimmed(text.slice(start, offset)).length };
            })
            .filter(({ start, end }) => weigh(text.slice(start, end)) > maxWidth);
          const stray = lines.filter(
            ({ end }) => !breaks.includes(end) && !(splits.includes(end) && overflowing.some(segment => end > segment.start && end < segment.end)),
          );
          expect(stray).toStrictEqual([]);
        }),
      );
    });

    it('under anywhere, gives the lines and calls of normal when every segment fits', async () => {
      await fc.assert(
        fc.property(clusterTexts, fc.integer({ min: 0, max: 20 }), (text, slack) => {
          const breaks = lineBreaks(text).map(({ offset }) => offset);
          const widest = Math.max(0, ...breaks.map((offset, index) => weigh(trimmed(text.slice(breaks[index - 1] ?? 0, offset)))));
          const normal = recorded(checkedWeigh);
          const splitting = recorded(checkedWeigh);
          const lines = wrapText(text, splitting.measure, widest + slack, { overflowWrap: 'anywhere' });
          expect(lines).toStrictEqual(wrapText(text, normal.measure, widest + slack));
          expect(splitting.calls).toStrictEqual(normal.calls);
        }),
      );
    });
  });
});
