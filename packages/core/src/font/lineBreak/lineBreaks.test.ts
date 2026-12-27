import type { LineBreak, LineBreakStrictness } from './lineBreaks.ts';

import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { InvalidArgumentError } from '../../error/invalidArgumentError.ts';
import { LINE_BREAK_TEST_CASES } from '../testing/lineBreakTestCases.ts';

import { lineBreaks } from './lineBreaks.ts';

// A caller without type checking can pass any value, so the tests do.
const untyped = (text: unknown, options?: unknown): Array<LineBreak> =>
  // @ts-expect-error -- a caller without type checking can pass any value.
  lineBreaks(text, options);

const LEVELS = ['strict', 'normal', 'loose'] as const satisfies Array<LineBreakStrictness>;

// The break offsets of a text under each strictness level.
const byLevel = (text: string): Record<LineBreakStrictness, Array<number>> => ({
  strict: lineBreaks(text, { strictness: 'strict' }).map(({ offset }) => offset),
  normal: lineBreaks(text, { strictness: 'normal' }).map(({ offset }) => offset),
  loose: lineBreaks(text, { strictness: 'loose' }).map(({ offset }) => offset),
});

// The offsets in either list, in increasing order.
const union = (left: ReadonlyArray<number>, right: ReadonlyArray<number>): Array<number> => [...new Set([...left, ...right])].toSorted((x, y) => x - y);

describe('lineBreaks', () => {
  it('finds the breaks of every Unicode 18.0.0 LineBreakTest.txt case with the default strictness', () => {
    const cases = LINE_BREAK_TEST_CASES.split('\n');
    const failures = cases.flatMap(line => {
      const fields = line.split(/([×÷])/u);
      let text = '';
      const expected: Array<number> = [];
      fields.forEach(field => {
        if (field === '÷') {
          expected.push(text.length);
        } else if (field !== '×') {
          text += String.fromCodePoint(Number.parseInt(field, 16));
        }
      });
      // LB3 breaks at the end of the text.
      expected.push(text.length);
      const found = lineBreaks(text).map(({ offset }) => offset);
      return found.join() === expected.join() ? [] : [{ line, expected, found }];
    });
    expect(cases).toHaveLength(19_346);
    expect(failures).toStrictEqual([]);
  });

  it('marks the breaks after hard line breaks and at the end of the text mandatory, and treats CR LF as one', () => {
    // U+2028 LINE SEPARATOR and U+000B LINE TABULATION are BK, and U+0085 NEXT LINE is NL. They are built from code points: written in a string literal, U+2028 stops the workers project from loading the module.
    const [separator = '', next = '', tabulation = ''] = [0x20_28, 0x85, 0x0b].map(codePoint => String.fromCodePoint(codePoint));
    expect(lineBreaks(`a b\r\nc\nd${separator}e${next}f${tabulation}g\rh`)).toStrictEqual([
      { offset: 2, kind: 'allowed' },
      { offset: 5, kind: 'mandatory' },
      { offset: 7, kind: 'mandatory' },
      { offset: 9, kind: 'mandatory' },
      { offset: 11, kind: 'mandatory' },
      { offset: 13, kind: 'mandatory' },
      { offset: 15, kind: 'mandatory' },
      { offset: 16, kind: 'mandatory' },
    ]);
    expect(lineBreaks('a\n')).toStrictEqual([{ offset: 2, kind: 'mandatory' }]);
    expect(lineBreaks('')).toStrictEqual([]);
  });

  it('gives UTF-16 offsets at code point boundaries, and reads a lone surrogate as AL', () => {
    // U+1F600 is ID, which breaks on both sides; U+20000 is ID too.
    expect(lineBreaks('😀𠀀a')).toStrictEqual([
      { offset: 2, kind: 'allowed' },
      { offset: 4, kind: 'allowed' },
      { offset: 5, kind: 'mandatory' },
    ]);
    // SG resolves to AL (LB1), and LB28 keeps AL pairs together, while an ID breaks before it.
    expect(lineBreaks('a\uD800b\uDC00漢\uD800')).toStrictEqual([
      { offset: 4, kind: 'allowed' },
      { offset: 5, kind: 'allowed' },
      { offset: 6, kind: 'mandatory' },
    ]);
  });

  it('allows a break before U+301C and U+30A0 from normal on, and not before small kana until loose', () => {
    expect(byLevel('漢〜漢')).toStrictEqual({ strict: [2, 3], normal: [1, 2, 3], loose: [1, 2, 3] });
    expect(byLevel('漢゠漢')).toStrictEqual({ strict: [2, 3], normal: [1, 2, 3], loose: [1, 2, 3] });
    // LB16 keeps an NS character after a closing bracket, except those the level allows a break before.
    expect(byLevel('」〜')).toStrictEqual({ strict: [2], normal: [1, 2], loose: [1, 2] });
    // CSS Text 3 keeps small kana and U+30FC off a line start under normal, where ICU's line_normal_cj.txt resolves CJ to ID.
    expect(byLevel('漢ぁ漢')).toStrictEqual({ strict: [2, 3], normal: [2, 3], loose: [1, 2, 3] });
    expect(byLevel('カッコー')).toStrictEqual({ strict: [2, 4], normal: [2, 4], loose: [1, 2, 3, 4] });
    expect(byLevel('」ぁ')).toStrictEqual({ strict: [2], normal: [2], loose: [1, 2] });
    // Under loose a CJ character still reads as NS after it, so LB23a does not keep it before U+0025 PO.
    expect(byLevel('ッ%')).toStrictEqual({ strict: [1, 2], normal: [1, 2], loose: [1, 2] });
    // U+30FC is not of class ID, so loose allows no break between it and U+2013.
    expect(byLevel('漢ー–漢')).toStrictEqual({ strict: [3, 4], normal: [3, 4], loose: [1, 3, 4] });
  });

  it('allows a break before the iteration marks and the centred punctuation, and between IN characters, only under loose', () => {
    expect(byLevel('漢々〻ゝゞヽヾ')).toStrictEqual({ strict: [7], normal: [7], loose: [1, 2, 3, 4, 5, 6, 7] });
    expect(byLevel('漢・漢：漢；漢･漢‼漢⁇漢⁈漢⁉漢！漢？')).toStrictEqual({
      strict: [2, 4, 6, 8, 10, 12, 14, 16, 18, 20],
      normal: [2, 4, 6, 8, 10, 12, 14, 16, 18, 20],
      loose: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20],
    });
    // U+203D is NS like U+203C beside it, but loose does not name it.
    expect(byLevel('漢‽')).toStrictEqual({ strict: [2], normal: [2], loose: [2] });
    expect(byLevel('漢……漢‥‥')).toStrictEqual({ strict: [3, 6], normal: [3, 6], loose: [2, 3, 5, 6] });
  });

  it('never splits a pair of U+2014 or of U+2015', () => {
    // LB17 keeps B2 pairs, and LB28 keeps U+2015, which is AI resolved to AL.
    for (const level of LEVELS) {
      expect([level, lineBreaks('漢——漢――漢', { strictness: level }).map(({ offset }) => offset)]).toStrictEqual([level, [1, 3, 4, 6, 7]]);
    }
  });

  it('allows a break before a wide or ambiguous suffix and after such a prefix only under loose', () => {
    // U+00B0 and U+FF05 are PO with East_Asian_Width A and F, U+0025 is PO with Na.
    expect(byLevel('1°1％1%')).toStrictEqual({ strict: [6], normal: [6], loose: [1, 3, 6] });
    // U+FFE5 is PR with East_Asian_Width F, U+0024 is PR with Na.
    expect(byLevel('￥1 $1')).toStrictEqual({ strict: [3, 5], normal: [3, 5], loose: [1, 3, 5] });
    // loose relaxes the break after a prefix, not the one before it: U+FFE5 after a number stays with it.
    expect(byLevel('1￥')).toStrictEqual({ strict: [2], normal: [2], loose: [2] });
    // U+FE6A SMALL PERCENT SIGN is PO with East_Asian_Width W, neither A nor F.
    expect(byLevel('1﹪')).toStrictEqual({ strict: [2], normal: [2], loose: [1, 2] });
  });

  it('keeps a hyphen that starts a line after a newline with its word', () => {
    // LB20a: the start of a line can be the one a hard break makes, not only the start of the text.
    expect(lineBreaks('x\n-a').map(({ offset }) => offset)).toStrictEqual([2, 4]);
  });

  it('keeps an opening bracket, a decimal point and a digit with the prefix before them', () => {
    // LB25: PR × OP IS NU.
    expect(lineBreaks('$(.5').map(({ offset }) => offset)).toStrictEqual([4]);
  });

  it('allows a break before U+2010 and U+2013 after an ideograph only under loose', () => {
    expect(byLevel('漢‐漢–漢')).toStrictEqual({ strict: [2, 4, 5], normal: [2, 4, 5], loose: [1, 2, 3, 4, 5] });
    expect(byLevel('a‐b–c')).toStrictEqual({ strict: [2, 4, 5], normal: [2, 4, 5], loose: [2, 4, 5] });
    // U+2012 FIGURE DASH is BA like U+2013, but loose does not name it.
    expect(byLevel('漢‒漢')).toStrictEqual({ strict: [2, 3], normal: [2, 3], loose: [2, 3] });
    // U+1F44D is EB, which other rules treat as ID, but loose names ID alone here.
    expect(byLevel('👍‐')).toStrictEqual({ strict: [3], normal: [3], loose: [3] });
  });

  it('refuses a text that is not a string, options that are not an object and an unknown strictness', () => {
    expect(() => untyped(42)).toThrow(InvalidArgumentError);
    expect(() => untyped(42)).toThrow(expect.objectContaining({ reason: 'line-break-input', argument: 'text' }));
    expect(() => untyped('a', null)).toThrow(InvalidArgumentError);
    expect(() => untyped('a', null)).toThrow(expect.objectContaining({ reason: 'line-break-input', argument: 'options' }));
    expect(() => untyped('a', 'loose')).toThrow(InvalidArgumentError);
    expect(() => untyped('a', 'loose')).toThrow(expect.objectContaining({ reason: 'line-break-input', argument: 'options' }));
    expect(() => untyped('a', { strictness: 'anywhere' })).toThrow(InvalidArgumentError);
    expect(() => untyped('a', { strictness: 'anywhere' })).toThrow(expect.objectContaining({ reason: 'line-break-input', argument: 'options.strictness' }));
    expect([untyped('a', {}), untyped('a', { strictness: undefined })]).toStrictEqual([[{ offset: 1, kind: 'mandatory' }], [{ offset: 1, kind: 'mandatory' }]]);
  });

  describe('properties', () => {
    // CJ, PO with East_Asian_Width Na and F, PR with Na and F, ID, NS, IN, BA and HH characters, among them those the levels name.
    const character = fc.constantFrom('ッ', 'ー', '%', '％', '$', '￥', '漢', '々', '〜', '…', '–', '‐');

    it('allows every break of strict under normal, and every break of normal under loose', async () => {
      await fc.assert(
        fc.property(fc.array(character, { maxLength: 12 }), characters => {
          const { strict, normal, loose } = byLevel(characters.join(''));
          expect([union(strict, normal), union(normal, loose)]).toStrictEqual([normal, loose]);
        }),
      );
    });
  });
});
