import { ParseError, UnsupportedFeatureError } from '@pdfwright/core';
import { describe, expect, it } from 'vitest';

import { savedNative, savedPath } from '../testing/nativeBuilder.ts';
import { offsetOf, startOf, thrown } from '../testing/nativeEdits.ts';
import { date } from '../testing/nativeFixtures.ts';
import { black, blackFill, clipped, defaultStyle, filled, first, read, second, solidStyle, stroked, subpathOf } from '../testing/savedArtwork.ts';

import { readNative } from './readNative.ts';

describe('grammar of files saved by Illustrator', () => {
  describe('stroke style', () => {
    // Each row leaves the cap, join, miter limit and dash at what the model draws by the time the path is painted.
    it.each([
      { case: 'width and miter limit', style: ['2 w 10 M'] },
      { case: 'width and an empty dash', style: ['2 w []0 d'] },
      { case: 'cap, join and width', style: ['0 J 0 j 2 w'] },
      { case: 'an empty dash with a phase', style: ['2 w []3 d'] },
      { case: 'a cap set and set back before the path', style: ['2 w', '1 J', '0 J'] },
      { case: 'a dash set and then emptied before the path', style: ['[3 2 ]0 d', '2 w []3 d'] },
    ])('reads a stroke after lines setting $case', ({ style }) => {
      expect(read(stroked(style))).toStrictEqual([
        [
          {
            kind: 'path',
            locked: false,
            geometry: { subpaths: [subpathOf(first)], fillRule: 'nonzero' },
            stroke: { paint: black, width: 2, overprint: false, ...solidStyle },
          },
        ],
      ]);
    });

    it('reads a fill whatever the stroke style', () => {
      expect(read(stroked(['1 J 1 j 4 M [3 2 ]0 d'], 'f'))).toStrictEqual([[filled([first], black)]]);
    });

    // Cap and join styles 1 and 2 differ, so a table read off by one fails; a miter limit of exactly 1 is the least ISO 32000-1:2008, 8.4.3.5 allows.
    it.each([
      { case: 'round caps', style: ['2 w', '1 J'], expected: { cap: 'round' } },
      { case: 'projecting caps', style: ['2 w', '2 J'], expected: { cap: 'projecting' } },
      { case: 'round joins', style: ['2 w', '1 j'], expected: { join: 'round' } },
      { case: 'bevel joins', style: ['2 w', '2 j'], expected: { join: 'bevel' } },
      { case: 'a miter limit of 4', style: ['2 w', '4 M'], expected: { miterLimit: 4 } },
      { case: 'a miter limit of 1', style: ['2 w', '1 M'], expected: { miterLimit: 1 } },
      { case: 'a dash with a phase', style: ['2 w', '[3 2 1 ]1.5 d'], expected: { dash: { array: [3, 2, 1], phase: 1.5 } } },
      { case: 'a dash whose lengths a tab separates', style: ['2 w', '[3\t2 ]0 d'], expected: { dash: { array: [3, 2], phase: 0 } } },
      { case: 'a cap whose operand a tab separates', style: ['2 w', '1\tJ'], expected: { cap: 'round' } },
      { case: 'a cap and a join that a tab separates', style: ['2 w', '1 J\t2 j'], expected: { cap: 'round', join: 'bevel' } },
      { case: 'a dash with a space before its phase', style: ['2 w', '[2 3] 1 d'], expected: { dash: { array: [2, 3], phase: 1 } } },
      {
        case: 'every style on one line',
        style: ['2 J 1 j 2 w 4 M [3 2 ]0 d'],
        expected: { cap: 'projecting', join: 'round', miterLimit: 4, dash: { array: [3, 2], phase: 0 } },
      },
    ])('reads a stroke painted under $case', ({ style, expected }) => {
      expect(read(stroked(style))).toStrictEqual([
        [
          {
            kind: 'path',
            locked: false,
            geometry: { subpaths: [subpathOf(first)], fillRule: 'nonzero' },
            stroke: { paint: black, width: 2, overprint: false, ...solidStyle, ...expected },
          },
        ],
      ]);
    });

    // The last three round onto an allowed value in binary floating point.
    it.each(['3 J', '-1 j', '0.9999 M', '[0 0 ]0 d', '[3 -1 ]0 d', '0x1 J', '[0x10 ]0 d', '1.00000000000000001 J', '0.99999999999999999 M', '[-1e-400 3 ]0 d'])(
      'refuses the stroke style %s outside ISO 32000-1 as malformed',
      style => {
        const bytes = savedNative([stroked([style])], date);
        const error = thrown(() => readNative(bytes, date));
        expect(error).toBeInstanceOf(ParseError);
        expect(error).toMatchObject({ offset: startOf(bytes, style) });
      },
    );

    // The two dashes are one pattern written with other digits, so the members are drawn alike.
    it('reads compound path members stroked under one dash written two ways', () => {
      const body = [
        '0 R',
        '0 0 0 1 K',
        ...blackFill,
        defaultStyle,
        '0 Ae',
        '*u',
        '[3 2 ]0 d',
        ...savedPath(first, ['s']),
        '[3.0 2 ]0 d',
        ...savedPath(second, ['s']),
        '*U',
      ];
      expect(read(body)).toStrictEqual([
        [
          {
            kind: 'path',
            locked: false,
            geometry: { subpaths: [subpathOf(first), subpathOf(second)], fillRule: 'nonzero' },
            stroke: { paint: black, width: 1, overprint: false, ...solidStyle, dash: { array: [3, 2], phase: 0 } },
          },
        ],
      ]);
    });

    it.each([
      { case: 'dashes', change: '[3 2 ]0 d' },
      { case: 'caps', change: '1 J' },
      { case: 'joins', change: '2 j' },
      { case: 'miter limits', change: '4 M' },
    ])('refuses compound path members stroked under different $case', ({ change }) => {
      const body = ['0 R', '0 0 0 1 K', ...blackFill, defaultStyle, '0 Ae', '*u', ...savedPath(first, ['s']), change, ...savedPath(second, ['s']), '*U'];
      const bytes = savedNative([body], date);
      const error = thrown(() => readNative(bytes, date));
      expect(error).toBeInstanceOf(UnsupportedFeatureError);
      expect(error).toHaveProperty('message', expect.stringMatching(/drawn differently/u));
    });

    it('refuses a stroke whose dash a clipping group may restore to another pattern', () => {
      const bytes = savedNative([['0 R', '0 0 0 1 K', defaultStyle, ...clipped('[3 2 ]0 d', []).slice(0, -1), 's']], date);
      const error = thrown(() => readNative(bytes, date));
      expect(error).toBeInstanceOf(UnsupportedFeatureError);
      expect(error).toHaveProperty('message', expect.stringMatching(/dash state was last set inside a clipping group/u));
    });
  });
});

describe('skipped content', () => {
  it('refuses a transparency line with an operand that is no number as malformed', () => {
    const bytes = savedNative(
      [['0 O', '0 0 0 1 k', '0 XR', '0 placeholder 0 0 0 Xy', ...savedPath(second, ['f']), '0 1 0 0 0 Xy', ...savedPath(first, ['f'])]],
      date,
    );
    const error = thrown(() => readNative(bytes, date));
    expect(error).toBeInstanceOf(ParseError);
    expect(error).toMatchObject({ offset: offsetOf(bytes, '0 placeholder 0 0 0 Xy') });
  });
});
