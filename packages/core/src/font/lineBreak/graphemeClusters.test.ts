import { describe, expect, it } from 'vitest';

import { GRAPHEME_BREAK_TEST_CASES } from '../testing/graphemeBreakTestCases.ts';

import { graphemeClusterBoundaries } from './graphemeClusters.ts';

const text = (...codePoints: Array<number>): string => String.fromCodePoint(...codePoints);

describe('graphemeClusterBoundaries', () => {
  it('finds the boundaries of every Unicode 18.0.0 GraphemeBreakTest.txt case', () => {
    const cases = GRAPHEME_BREAK_TEST_CASES.split('\n');
    const failures = cases.flatMap(line => {
      const fields = line.split(/([×÷])/u);
      let input = '';
      const expected: Array<number> = [];
      fields.forEach(field => {
        if (field === '÷') {
          expected.push(input.length);
        } else if (field !== '×') {
          input += String.fromCodePoint(Number.parseInt(field, 16));
        }
      });
      // GB2 gives a boundary at the end of the text.
      expected.push(input.length);
      const found = graphemeClusterBoundaries(input);
      return found.join() === expected.join() ? [] : [{ line, expected, found }];
    });
    expect(cases).toHaveLength(853);
    expect(failures).toStrictEqual([]);
  });

  it('keeps a consonant after a virama whatever precedes the virama, as GB9c reads in Unicode 18.0.0', () => {
    // Unicode 17.0.0 required an InCB=Consonant before the InCB=Linker, so its rules break before U+0924 and U+0915 here.
    expect(graphemeClusterBoundaries(text(0x61, 0x09_4d, 0x09_24))).toStrictEqual([3]);
    expect(graphemeClusterBoundaries(text(0x09_4d, 0x09_15))).toStrictEqual([2]);
    // An InCB=Extend between the linker and the consonant keeps them together.
    expect(graphemeClusterBoundaries(text(0x09_15, 0x09_4d, 0x09_3c, 0x09_15, 0x09_3e, 0x09_15))).toStrictEqual([5, 6]);
    // U+093E is a SpacingMark with no InCB value: GB9a joins it to the linker, but it ends the GB9c sequence, so the break before U+0915 stands.
    expect(graphemeClusterBoundaries(text(0x09_15, 0x09_4d, 0x09_3e, 0x09_15))).toStrictEqual([3, 4]);
  });

  it('joins a pictograph after a zero width joiner only when Extend characters alone separate the joiner from the previous pictograph', () => {
    // GB11: U+1F600 U+0308 U+200D U+1F600 is one cluster, while in U+1F600 U+200D U+0308 U+200D U+1F600 the second U+200D follows U+0308, not a pictograph and Extend characters.
    expect(graphemeClusterBoundaries(text(0x1_f6_00, 0x03_08, 0x20_0d, 0x1_f6_00))).toStrictEqual([6]);
    expect(graphemeClusterBoundaries(text(0x1_f6_00, 0x20_0d, 0x03_08, 0x20_0d, 0x1_f6_00))).toStrictEqual([5, 7]);
    // U+093E joins the pictograph by GB9a, but it is a SpacingMark rather than Extend, so the U+200D after it does not join the next pictograph.
    expect(graphemeClusterBoundaries(text(0x1_f6_00, 0x09_3e, 0x20_0d, 0x1_f6_00))).toStrictEqual([4, 6]);
  });

  it('gives the empty text no boundary and reads a lone surrogate as a code point of class Other', () => {
    expect(graphemeClusterBoundaries('')).toStrictEqual([]);
    // GraphemeBreakProperty.txt lists no surrogate, so a U+0301 joins a lone high surrogate as it joins a letter (GB9).
    expect(graphemeClusterBoundaries(`a\u{301}${String.fromCharCode(0xd8_00)}\u{301}`)).toStrictEqual([2, 4]);
  });
});
