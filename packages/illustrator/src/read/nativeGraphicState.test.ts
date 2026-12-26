import { UnsupportedFeatureError } from '@pdfwright/core';
import { describe, expect, it } from 'vitest';

import { savedNative, savedPath } from '../testing/nativeBuilder.ts';
import { atOffset, offsetAfter, thrown } from '../testing/nativeEdits.ts';
import { date } from '../testing/nativeFixtures.ts';
import {
  black,
  blackFill,
  clipped,
  defaultStyle,
  filled,
  first,
  fourth,
  magenta,
  read,
  readBody,
  second,
  solidStyle,
  subpathOf,
  third,
} from '../testing/savedArtwork.ts';

import { readNative } from './readNative.ts';

describe('grammar of files saved by Illustrator', () => {
  // A copy of the state per group would paint the sibling after the group black.
  it('keeps the paint last set inside a group in effect after the group ends', () => {
    const body = [...blackFill, '0 Ae', 'u', ...savedPath(first, ['f']), '0 1 0 0 k', ...savedPath(second, ['f']), 'U', ...savedPath(third, ['f'])];
    expect(read(body)).toStrictEqual([
      [
        { kind: 'group', locked: false, opacity: 1, isolated: false, blendMode: 'Normal', items: [filled([first], black), filled([second], magenta)] },
        filled([third], magenta),
      ],
    ]);
  });

  // Restoring the state saved at q would fill the path after the clipping group under the nonzero rule.
  it('keeps the fill rule last set inside a clipping group in effect after Q', () => {
    const body = [
      ...blackFill,
      '0 XR',
      '0 Ae',
      'q',
      ...savedPath(first, ['f']),
      '1 XR',
      ...savedPath(second, ['h', 'W', 'n']),
      'Q',
      '9 () XW',
      ...savedPath(third, ['f']),
    ];
    expect(read(body)).toStrictEqual([
      [
        { kind: 'clipGroup', locked: false, clip: { subpaths: [subpathOf(second)], fillRule: 'evenodd' }, items: [filled([first], black)] },
        filled([third], black, 'evenodd'),
      ],
    ]);
  });

  describe('paint after a clipping group', () => {
    it('reads a paint that Q would restore to the same value', () => {
      expect(read(clipped('0 0 0 1 k', []))[0]?.[1]).toStrictEqual(filled([third], black));
    });

    // Restoring at each Q would leave the black set before the first clipping group in effect, keeping the paint would leave magenta, so setting magenta inside the second group settles nothing.
    it('refuses a paint that one Q leaves ambiguous and a later clipping group sets to the same value', () => {
      const body = [
        ...clipped('0 1 0 0 k', []).slice(0, -savedPath(third, ['f']).length),
        '0 Ae',
        'q',
        '0 1 0 0 k',
        ...savedPath(fourth, ['f']),
        ...savedPath(first, ['h', 'W', 'n']),
        'Q',
        '9 () XW',
        ...savedPath(third, ['f']),
      ];
      const bytes = savedNative([body], date);
      const error = thrown(() => readNative(bytes, date));
      expect(error).toBeInstanceOf(UnsupportedFeatureError);
      expect(error).toHaveProperty('message', expect.stringMatching(atOffset(offsetAfter(bytes, '\r3 10 L\r'))));
    });

    it('reads a paint written with other digits than the equal paint Q would restore', () => {
      expect(read(clipped('0.0 0 0 1.0 k', []))[0]?.[1]).toStrictEqual(filled([third], black));
    });

    it('reads a paint set again after Q', () => {
      expect(read(clipped('0 1 0 0 k', ['0 1 0 0 k']))[0]?.[1]).toStrictEqual(filled([third], magenta));
    });

    // The files cannot tell whether Q restores the black set before q or keeps the magenta set inside.
    it('refuses a paint that Q would restore to another value', () => {
      const bytes = savedNative([clipped('0 1 0 0 k', [])], date);
      const error = thrown(() => readNative(bytes, date));
      expect(error).toBeInstanceOf(UnsupportedFeatureError);
      expect(error).toHaveProperty('message', expect.stringMatching(atOffset(offsetAfter(bytes, '\r3 10 L\r'))));
    });
  });

  // Each row's second layer sets every value its path uses except one, which only the first layer sets.
  it.each([
    { value: 'the fill paint', second: ['0 O', '0 1 0 0 0 Xy', '0 XR', ...savedPath(second, ['f'])] },
    { value: 'the fill rule', second: ['0 O', '0 0 0 1 k', '0 1 0 0 0 Xy', ...savedPath(second, ['f'])] },
    { value: 'the transparency', second: ['0 O', '0 0 0 1 k', '0 XR', ...savedPath(second, ['f'])] },
    { value: 'the stroke width', second: ['0 R', '0 0 0 1 K', '0 1 0 0 0 Xy', '0 J 0 j 10 M []0 d', ...savedPath(second, ['s'])] },
  ])('refuses a path that uses $value only an earlier layer sets', ({ second: body }) => {
    const bytes = savedNative([['0 R', '0 0 0 1 K', ...blackFill, defaultStyle, ...savedPath(first, ['b'])], body], date);
    const error = thrown(() => readNative(bytes, date));
    expect(error).toBeInstanceOf(UnsupportedFeatureError);
    expect(error).toHaveProperty('message', expect.stringMatching(atOffset(offsetAfter(bytes, '\r2 10 L\r'))));
  });

  it('reads the second layer of that fixture once it sets every value itself', () => {
    const body = ['0 R', '0 0 0 1 K', ...blackFill, defaultStyle, ...savedPath(second, ['s'])];
    expect(read(['0 R', '0 0 0 1 K', ...blackFill, defaultStyle, ...savedPath(first, ['b'])], body)[1]).toStrictEqual([
      {
        kind: 'path',
        locked: false,
        geometry: { subpaths: [subpathOf(second)], fillRule: 'nonzero' },
        stroke: { paint: black, width: 1, overprint: false, ...solidStyle },
      },
    ]);
  });

  // The transparency line inside the clipping group is the one written before a raster; whether Q restores the neutral line set before q those files cannot show.
  it('refuses a path that uses a transparency Q would restore to another value', () => {
    const body = [
      ...blackFill,
      '0 Ae',
      'q',
      ...savedPath(first, ['f']),
      '0 1 0 0 1 Xy',
      ...savedPath(second, ['h', 'W', 'n']),
      'Q',
      '9 () XW',
      ...savedPath(third, ['f']),
    ];
    const bytes = savedNative([body], date);
    const error = thrown(() => readNative(bytes, date));
    expect(error).toBeInstanceOf(UnsupportedFeatureError);
    expect(error).toMatchObject({ name: 'UnsupportedFeatureError', reason: undefined });
    expect(error).toHaveProperty('message', expect.stringMatching(atOffset(offsetAfter(bytes, '\r3 10 L\r'))));
  });

  it('refuses a cap a clipping group leaves ambiguous for a stroked path under a transparency', () => {
    const body = [
      '0 R',
      '0 0 0 1 K',
      ...blackFill,
      defaultStyle,
      '0 Ae',
      'q',
      '1 J',
      ...savedPath(first, ['f']),
      ...savedPath(second, ['h', 'W', 'n']),
      'Q',
      '9 () XW',
      '0 0.5 0 0 0 Xy',
      ...savedPath(third, ['S']),
    ];
    const bytes = savedNative([body], date);
    const error = thrown(() => readNative(bytes, date));
    expect(error).toBeInstanceOf(UnsupportedFeatureError);
    expect(error).toHaveProperty('message', expect.stringMatching(/cap state was last set inside a clipping group/u));
  });
});

describe('skipped content', () => {
  const kept = filled([first], black);

  // Skipping the lines from 1 Xw to 0 Xw would leave the black fill in effect for the path after it.
  it('keeps the paint a hidden object sets in effect after it', () => {
    const { items, skipped } = readBody([...blackFill, '1 Xw', '0 1 0 0 k', ...savedPath(second, ['f']), '0 Xw', ...savedPath(first, ['f'])]);
    expect(items).toStrictEqual([filled([first], magenta)]);
    expect(skipped).toMatchObject([{ kind: 'hidden-object', count: 1 }]);
  });

  // A clipping group's opacity leaves the ambiguity of its children's fill intact.
  it('refuses a path after a clipping group with opacity when Q may restore its fill', () => {
    const body = [
      ...blackFill,
      '0 Ae',
      'q',
      '0 1 0 0 k',
      ...savedPath(second, ['f']),
      ...savedPath(fourth, ['h', 'W', 'n']),
      'Q',
      '0 0.27 0 2 0 Xy',
      '0 0 Xd',
      '6 () XW',
      ...savedPath(third, ['f']),
    ];
    const bytes = savedNative([body], date);
    const error = thrown(() => readNative(bytes, date));
    expect(error).toBeInstanceOf(UnsupportedFeatureError);
    expect(error).toMatchObject({ name: 'UnsupportedFeatureError', reason: undefined });
    expect(error).toHaveProperty('message', expect.stringMatching(atOffset(offsetAfter(bytes, '\r3 10 L\r'))));
    const settled = readBody([...body.slice(0, -savedPath(third, ['f']).length), '0 1 0 0 k', ...savedPath(third, ['f'])]);
    expect(settled.items).toStrictEqual([
      {
        kind: 'group',
        locked: false,
        isolated: false,
        opacity: 0.27,
        blendMode: 'Normal',
        items: [{ kind: 'clipGroup', locked: false, clip: { subpaths: [subpathOf(fourth)], fillRule: 'nonzero' }, items: [filled([second], magenta)] }],
      },
      filled([third], magenta),
    ]);
    expect(settled.skipped).toStrictEqual([]);
  });

  it('keeps the neutral transparency first set inside a clipping group for following objects', () => {
    const { items, skipped } = readBody([
      '0 O',
      '0 0 0 1 k',
      '0 XR',
      '0 Ae',
      'q',
      '0 1 0 0 0 Xy',
      ...savedPath(second, ['f']),
      ...savedPath(fourth, ['h', 'W', 'n']),
      'Q',
      '9 () XW',
      ...savedPath(first, ['f']),
    ]);
    expect(items).toStrictEqual([
      { kind: 'clipGroup', locked: false, clip: { subpaths: [subpathOf(fourth)], fillRule: 'nonzero' }, items: [filled([second], black)] },
      kept,
    ]);
    expect(skipped).toStrictEqual([]);
  });

  it.each([
    { name: 'neutral transparency with an earlier transparency at q', before: ['0 0.76 0 0 0 Xy', ...savedPath(first, ['f'])], inside: '0 1 0 0 0 Xy' },
    { name: 'alpha-is-shape transparency with no earlier transparency at q', before: [], inside: '0 1 0 0 1 Xy' },
  ])('refuses to carry $name past Q', ({ before, inside }) => {
    const bytes = savedNative(
      [
        [
          '0 O',
          '0 0 0 1 k',
          '0 XR',
          ...before,
          '0 Ae',
          'q',
          inside,
          ...savedPath(second, ['f']),
          ...savedPath(fourth, ['h', 'W', 'n']),
          'Q',
          '9 () XW',
          ...savedPath(third, ['f']),
        ],
      ],
      date,
    );
    const error = thrown(() => readNative(bytes, date));
    expect(error).toBeInstanceOf(UnsupportedFeatureError);
    expect(error).toMatchObject({ name: 'UnsupportedFeatureError', reason: undefined });
    expect(error).toHaveProperty('message', expect.stringContaining('native transparency state was last set inside a clipping group'));
    expect(error).toHaveProperty('message', expect.stringMatching(atOffset(offsetAfter(bytes, '\r3 10 L\r'))));
  });

  it.each([
    { name: 'fill paint', changed: '0 1 0 0 k', key: 'fill', close: 'f' },
    { name: 'stroke width', changed: '3.75 w', key: 'strokeWidth', close: 's' },
  ])('refuses ambiguous $name after carrying neutral transparency past Q', ({ changed, key, close }) => {
    const bytes = savedNative(
      [
        [
          '0 R',
          '0 0 0 1 K',
          defaultStyle,
          '0 O',
          '0 0 0 1 k',
          '0 XR',
          '0 Ae',
          'q',
          '0 1 0 0 0 Xy',
          changed,
          ...savedPath(second, [close]),
          ...savedPath(fourth, ['h', 'W', 'n']),
          'Q',
          '9 () XW',
          ...savedPath(third, [close]),
        ],
      ],
      date,
    );
    const error = thrown(() => readNative(bytes, date));
    expect(error).toBeInstanceOf(UnsupportedFeatureError);
    expect(error).toMatchObject({ name: 'UnsupportedFeatureError', reason: undefined });
    expect(error).toHaveProperty('message', expect.stringContaining(`native ${key} state was last set inside a clipping group`));
    expect(error).toHaveProperty('message', expect.stringMatching(atOffset(offsetAfter(bytes, '\r3 10 L\r'))));
  });

  // The transparency Q may restore is refused before its value would leave the path out.
  it('refuses a path under a transparency a clipping group leaves ambiguous', () => {
    const body = [
      ...blackFill,
      '0 Ae',
      'q',
      ...savedPath(second, ['f']),
      '0 0.5 0 0 0 Xy',
      ...savedPath(fourth, ['h', 'W', 'n']),
      'Q',
      '9 () XW',
      ...savedPath(third, ['f']),
    ];
    const bytes = savedNative([body], date);
    const error = thrown(() => readNative(bytes, date));
    expect(error).toBeInstanceOf(UnsupportedFeatureError);
    expect(error).toMatchObject({ name: 'UnsupportedFeatureError', reason: undefined });
    expect(error).toHaveProperty('message', expect.stringMatching(atOffset(offsetAfter(bytes, '\r3 10 L\r'))));
  });
});
