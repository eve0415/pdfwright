import type { ClipGroup, Item } from '../model/illustratorDocument.ts';
import type { SkippedNativeKind } from './skippedNativeContent.ts';

import { ParseError, ResourceLimitError, UnsupportedFeatureError } from '@pdfwright/core';
import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { writeNative } from '../native/writeNative.ts';
import { heldBy } from '../testing/measuredWork.ts';
import {
  artDictionary,
  artboardEntry,
  savedEffect,
  savedNative,
  savedPath,
  savedPluginArt,
  savedPluginArtWithSource,
  savedText,
  withArtboards,
} from '../testing/nativeBuilder.ts';
import { atOffset, edited, lastLine, lineStart, offsetAfter, offsetOf, startOf, thrown } from '../testing/nativeEdits.ts';
import { date } from '../testing/nativeFixtures.ts';
import {
  black,
  blackFill,
  defaultStyle,
  filled,
  first,
  fourth,
  magenta,
  openSubpathOf,
  outline,
  read,
  readBody,
  refusal,
  repeated,
  second,
  solidStyle,
  subpathOf,
  third,
} from '../testing/savedArtwork.ts';

import { readNative } from './readNative.ts';

const nestGroups = (count: number, lines: ReadonlyArray<string>): Array<string> => [
  ...Array.from({ length: count }, () => ['0 Ae', 'u']).flat(),
  ...lines,
  ...Array<string>(count).fill('U'),
];

// The objects that end as a group does, without the line that ends them.
const clipGroupOf = (ending: ReadonlyArray<string>): Array<string> => ['0 Ae', 'q', ...savedPath(second, ['f']), ...savedPath(fourth, ending), 'Q'];
const pluginArt = ['0 Ae', '(Placeholder) 0 1 2 XP', ...artDictionary];

const flaggedGroups = (flag: string): Array<string> => [
  ...blackFill,
  flag,
  'q',
  flag,
  'u',
  ...savedPath(first, ['f']),
  'U',
  ...artDictionary,
  '9 () XW',
  ...savedPath(second, ['h', 'W', 'n']),
  'Q',
  '9 () XW',
  ...savedPath(third, ['f']),
];

describe('grammar of files saved by Illustrator', () => {
  // The group's own transparency line stands before 0 0 Xd, so the path after the group is painted under the neutral line set before it.
  it('keeps the transparency in effect before a group after the group opacity lines', () => {
    const body = [...blackFill, '0 Ae', 'u', ...savedPath(first, ['f']), 'U', '0 0.5 0 0 0 Xy', '0 0 Xd', '6 () XW', ...savedPath(second, ['f'])];
    expect(read(body)).toStrictEqual([
      [{ kind: 'group', locked: false, opacity: 0.5, isolated: false, blendMode: 'Normal', items: [filled([first], black)] }, filled([second], black)],
    ]);
  });

  it('reads art dictionaries, state lines and appearance lines around group and clipping-group ends', () => {
    const body = [
      ...blackFill,
      '0 Ae',
      'q',
      ...savedPath(first, ['f']),
      ...artDictionary,
      ...savedPath(second, ['H', 'W', 'N']),
      ...artDictionary,
      'Q',
      ...artDictionary,
      '9 () XW',
      '0 Ae',
      'u',
      ...savedPath(third, ['f']),
      'U',
      ...artDictionary,
      '10 M',
      '0 0 Xd',
      '6 () XW',
      '0 Xw',
      '0 Ae',
      'q',
      ...savedPath(fourth, ['f']),
      ...savedPath(first, ['h', 'W', 'n']),
      'Q',
      '0 0 Xd',
      '6 () XW',
    ];
    expect(read(body)).toStrictEqual([
      [
        { kind: 'clipGroup', locked: false, clip: { subpaths: [openSubpathOf(second)], fillRule: 'nonzero' }, items: [filled([first], black)] },
        { kind: 'group', locked: false, opacity: 1, isolated: false, blendMode: 'Normal', items: [filled([third], black)] },
        { kind: 'clipGroup', locked: false, clip: { subpaths: [subpathOf(first)], fillRule: 'nonzero' }, items: [filled([fourth], black)] },
      ],
    ]);
  });

  it('reads a group and a clipping group opened with 1 Ae as it reads them opened with 0 Ae', () => {
    const expected = [
      {
        kind: 'clipGroup',
        locked: false,
        clip: { subpaths: [subpathOf(second)], fillRule: 'nonzero' },
        items: [{ kind: 'group', locked: false, opacity: 1, isolated: false, blendMode: 'Normal', items: [filled([first], black)] }],
      },
      filled([third], black),
    ];
    expect(read(flaggedGroups('1 Ae'))).toStrictEqual([expected]);
    expect(read(flaggedGroups('0 Ae'))).toStrictEqual([expected]);
  });

  it.each([
    { name: 'a path', clip: savedPath(second, ['h', 'W', 'n']), subpaths: [subpathOf(second)], fillRule: 'nonzero' },
    {
      name: 'a compound path under the even-odd rule',
      clip: ['1 XR', '0 Ae', '*u', ...savedPath(second, ['h', 'W', 'n']), ...savedPath(fourth, ['h', 'W', 'n']), '*U'],
      subpaths: [subpathOf(second), subpathOf(fourth)],
      fillRule: 'evenodd',
    },
  ] as const)('reads $name that is the only object of a group last in its clipping group as the clipping path', ({ clip, subpaths, fillRule }) => {
    const body = [
      ...blackFill,
      '0 Ae',
      'q',
      ...savedPath(first, ['f']),
      '0 Ae',
      'u',
      '0 1 0 0 0 Xy',
      ...clip,
      ...artDictionary,
      'U',
      ...artDictionary,
      '9 () XW',
      'Q',
      '9 () XW',
      '0 XR',
      ...savedPath(third, ['f']),
    ];
    expect(read(body)).toStrictEqual([
      [{ kind: 'clipGroup', locked: false, clip: { subpaths, fillRule }, items: [filled([first], black)] }, filled([third], black)],
    ]);
  });

  // A clipping path is never left out alone, so its clipping group goes with it.
  it('leaves out the clipping group whose clipping path is hidden inside a group', () => {
    const { bytes, items, skipped } = readBody([
      ...blackFill,
      '0 Ae',
      'q',
      ...savedPath(first, ['f']),
      '0 Ae',
      'u',
      '1 Xw',
      ...savedPath(second, ['h', 'W', 'n']),
      'U',
      '9 () XW',
      'Q',
      '9 () XW',
      '0 Xw',
      ...savedPath(third, ['f']),
    ]);
    expect(items).toStrictEqual([filled([third], black)]);
    expect(skipped).toStrictEqual([{ kind: 'hidden-object', count: 1, firstOffset: offsetOf(bytes, '0 Ae\rq\r') }]);
  });
});

const afterBlackFill = (lines: ReadonlyArray<string>): Uint8Array => savedNative([[...blackFill, ...lines]], date);

const groupUnder = (line: string): Array<string> => ['0 Ae', 'u', ...savedPath(second, ['f']), 'U', line, '0 0 Xd', '6 () XW'];

describe('skipped content', () => {
  const kept = filled([first], black);

  // Each construct leaves the paint state as it found it, has a first line no other line of its fixture has, and is written as files saved by Illustrator 28 to 31 write it.
  const constructs = [
    { name: 'a text object', kind: 'text', lines: savedText, start: '/AI11Text :' },
    { name: 'plugin art', kind: 'plugin-art', lines: savedPluginArt, start: '0 Ae\r(placeholder) 0 1 2 XP' },
    {
      name: 'plugin art with its source art',
      kind: 'plugin-art',
      lines: savedPluginArtWithSource(savedPath(outline(20), ['f']), savedPath(outline(21), ['f'])),
      start: '%_0 Ae',
    },
    { name: 'a guide', kind: 'guide', lines: savedPath(outline(5), ['(placeholder) *']), start: '5 10 m' },
    { name: 'an unpainted path', kind: 'unpainted-path', lines: savedPath(outline(6), ['n']), start: '6 10 m' },
    { name: 'a hidden path', kind: 'hidden-object', lines: ['1 Xw', ...savedPath(outline(7), ['f']), '0 Xw'], start: '7 10 m' },
    {
      name: 'a path under a transparency',
      kind: 'object-transparency',
      lines: ['0 0.5 1 0 0 Xy', ...savedPath(outline(8), ['f']), '0 1 0 0 0 Xy'],
      start: '8 10 m',
    },
    { name: 'a filled path of a single point', kind: 'point-path', lines: savedPath([[14, 10]], ['f']), start: '14 10 m' },
    {
      name: 'a clipping group whose clipping path also fills',
      kind: 'filled-clip',
      lines: ['0 Ae', 'q', ...savedPath(outline(15), ['f']), ...savedPath(outline(16), ['h', 'W', 'f']), 'Q', '9 () XW'],
      start: '0 Ae\rq\r15 10 m',
    },
    {
      name: 'a clipping group whose compound clipping path also fills',
      kind: 'filled-clip',
      lines: [
        '0 Ae',
        'q',
        ...savedPath(outline(17), ['f']),
        '0 Ae',
        '*u',
        ...savedPath(outline(18), ['h', 'W', 'f']),
        ...savedPath(outline(19), ['h', 'W', 'f']),
        '*U',
        'Q',
        '9 () XW',
      ],
      start: '0 Ae\rq\r17 10 m',
    },
    {
      name: 'a path with a named appearance',
      kind: 'appearance',
      lines: [...savedPath(outline(9), ['f']), ...artDictionary, '6 (placeholder) XW'],
      start: '9 10 m',
    },
    {
      name: 'a group with an effect',
      kind: 'appearance',
      lines: savedEffect(savedPath(outline(11), ['f']), savedPath(outline(12), ['n'])),
      start: '0 Ae\ru\r11 10 m',
    },
  ] as const satisfies Array<{ name: string; kind: SkippedNativeKind; lines: ReadonlyArray<string>; start: string }>;

  describe.each(constructs)('$name', ({ kind, lines, start }) => {
    it('is left out twice, counted twice from the first one, around a path that is read', () => {
      const { bytes, items, skipped } = readBody([...blackFill, ...lines, ...savedPath(first, ['f']), ...lines]);
      expect(items).toStrictEqual([kept]);
      expect(skipped).toStrictEqual([{ kind, count: 2, firstOffset: startOf(bytes, start) }]);
    });

    it('is refused with the reason that names its kind when content is refused', () => {
      const bytes = savedNative([[...blackFill, ...savedPath(first, ['f']), ...lines, ...lines]], date);
      const error = refusal(bytes);
      expect(error).toBeInstanceOf(UnsupportedFeatureError);
      expect(error).toMatchObject({ reason: undefined, illustratorReason: `native-${kind}` });
      expect(error).toHaveProperty('message', expect.stringMatching(atOffset(startOf(bytes, start))));
    });

    it('holds nothing once it is left out, so that twenty take no more than one', () => {
      const inGroup = ['0 Ae', 'u', ...lines, 'U', '9 () XW'];
      for (const object of [lines, inGroup]) {
        expect(heldBy(savedNative([repeated(object, 20)], date))).toStrictEqual(heldBy(savedNative([repeated(object, 1)], date)));
      }
    });

    it('is left out of a group, which keeps its other item', () => {
      const { items, skipped } = readBody([...blackFill, '0 Ae', 'u', ...lines, ...savedPath(first, ['f']), 'U', '9 () XW']);
      expect(items).toStrictEqual([{ kind: 'group', locked: false, opacity: 1, isolated: false, blendMode: 'Normal', items: [kept] }]);
      expect(skipped).toMatchObject([{ kind, count: 1 }]);
    });

    it('is left out of a clipping group, which keeps its clipping path and its other item', () => {
      const { items, skipped } = readBody([
        ...blackFill,
        '0 Ae',
        'q',
        ...lines,
        ...savedPath(first, ['f']),
        ...savedPath(second, ['h', 'W', 'n']),
        'Q',
        '9 () XW',
      ]);
      expect(items).toStrictEqual([{ kind: 'clipGroup', locked: false, clip: { subpaths: [subpathOf(second)], fillRule: 'nonzero' }, items: [kept] }]);
      expect(skipped).toMatchObject([{ kind, count: 1 }]);
    });

    // A group left with no item would not validate, and the writer puts an item before every clipping path.
    it('leaves out a group and a clipping group it is the only item of', () => {
      const body = [
        ...blackFill,
        '0 Ae',
        'u',
        ...lines,
        'U',
        '9 () XW',
        '0 Ae',
        'q',
        ...lines,
        ...savedPath(second, ['h', 'W', 'n']),
        'Q',
        '9 () XW',
        ...savedPath(first, ['f']),
      ];
      const { bytes, items, skipped } = readBody(body);
      expect(items).toStrictEqual([kept]);
      expect(skipped).toStrictEqual([
        { kind: 'emptied-group', count: 2, firstOffset: offsetOf(bytes, '0 Ae\ru\r') },
        { kind, count: 2, firstOffset: startOf(bytes, start) },
      ]);
    });
  });

  // A literal string on these lines is read in one pass whatever its length, here 16 MiB.
  const longName = 'a'.repeat(16 * 1024 * 1024);
  it.each([
    { name: 'a guide', kind: 'guide', lines: savedPath(outline(5), [`(${longName}) *`]), start: '5 10 m' },
    { name: 'plugin art', kind: 'plugin-art', lines: ['0 Ae', `(${longName}) 0 1 2 XP`, ...artDictionary, '9 () XW'], start: '0 Ae' },
    { name: 'a named appearance', kind: 'appearance', lines: [...savedPath(outline(9), ['f']), ...artDictionary, `6 (${longName}) XW`], start: '9 10 m' },
  ] as const)('leaves out $name whose string is 16 MiB long', ({ kind, lines, start }) => {
    const { bytes, items, skipped } = readBody([...blackFill, ...lines, ...savedPath(first, ['f'])]);
    expect(items).toStrictEqual([kept]);
    expect(skipped).toStrictEqual([{ kind, count: 1, firstOffset: startOf(bytes, start) }]);
  });

  // A state line after an object's end belongs to no object, so a named appearance after it has no object to belong to.
  it.each([
    { name: 'a group', object: ['0 Ae', 'u', ...savedPath(second, ['f']), 'U'] },
    { name: 'a clipping group', object: clipGroupOf(['h', 'W', 'n']) },
    { name: 'a clipping group left out with its filled clipping path', object: clipGroupOf(['h', 'W', 'f']) },
    { name: 'plugin art', object: pluginArt },
    { name: 'a text object', object: savedText },
    { name: 'a path', object: savedPath(second, ['f']) },
  ])('refuses a named appearance after a state line that follows $name', ({ object }) => {
    const bytes = savedNative([[...blackFill, ...object, '0 R', '1 (placeholder) XW']], date);
    const error = thrown(() => readNative(bytes, date));
    expect(error).toBeInstanceOf(UnsupportedFeatureError);
    expect(error).toMatchObject({ name: 'UnsupportedFeatureError', reason: undefined });
    expect(error).toHaveProperty('message', expect.stringMatching(atOffset(offsetOf(bytes, '1 (placeholder) XW'))));
  });

  it.each([
    { name: 'a path', object: [...savedPath(second, ['f']), '6 (placeholder) XW'] },
    { name: 'a group', object: ['0 Ae', 'u', ...savedPath(second, ['f']), 'U', '0 0 Xd', '6 (placeholder) XW'] },
    { name: 'a clipping group', object: [...clipGroupOf(['h', 'W', 'n']), '0 0 Xd', '6 (placeholder) XW'] },
    { name: 'a clipping group left out with its filled clipping path', object: [...clipGroupOf(['h', 'W', 'f']), '0 0 Xd', '6 (placeholder) XW'] },
    { name: 'plugin art', object: [...pluginArt, '0 0 Xd', '6 (placeholder) XW'] },
    { name: 'a text object', object: [...savedText.slice(0, -1), '6 (placeholder) XW'] },
  ])('refuses a second named appearance after the one $name has', ({ object }) => {
    const bytes = savedNative([[...blackFill, ...object, '6 (other) XW']], date);
    const error = thrown(() => readNative(bytes, date));
    expect(error).toBeInstanceOf(UnsupportedFeatureError);
    expect(error).toHaveProperty('message', expect.stringMatching(atOffset(offsetOf(bytes, '6 (other) XW'))));
  });

  it('takes a named appearance after plugin art with source art as its own, whatever state line stands before the art', () => {
    const plugin = savedPluginArtWithSource(savedPath(fourth, ['n']), savedPath(second, ['f']));
    const { bytes, items, skipped } = readBody([...blackFill, ...savedPath(first, ['f']), '0 R', ...plugin, '6 (placeholder) XW']);
    expect(items).toStrictEqual([kept]);
    expect(skipped).toStrictEqual([{ kind: 'plugin-art', count: 1, firstOffset: startOf(bytes, '%_0 Ae') }]);
  });

  // Only a group that skips emptied is left out; one empty in the native data is read as written.
  it('reads a group that is empty in the native data beside text that is left out', () => {
    const { items, skipped } = readBody([...blackFill, '0 Ae', 'u', ...savedText, '0 Ae', 'u', 'U', '9 () XW', 'U', '9 () XW']);
    expect(items).toStrictEqual([
      {
        kind: 'group',
        locked: false,
        opacity: 1,
        isolated: false,
        blendMode: 'Normal',
        items: [{ kind: 'group', locked: false, opacity: 1, isolated: false, blendMode: 'Normal', items: [] }],
      },
    ]);
    expect(skipped).toMatchObject([{ kind: 'text', count: 1 }]);
  });

  // The group's own 0 Xw does not make the group visible: every path in a hidden group is hidden, so the compound path or clipping group it belongs to goes whole.
  it.each([
    { name: 'a compound path', ending: ['f'], wrap: (compound: ReadonlyArray<string>): Array<string> => [...compound], start: '0 Ae\r*u\r' },
    {
      name: 'a compound clipping path',
      ending: ['h', 'W', 'n'],
      wrap: (compound: ReadonlyArray<string>): Array<string> => ['0 Ae', 'q', ...savedPath(third, ['f']), ...compound, 'Q', '9 () XW'],
      start: '0 Ae\rq\r',
    },
  ])('leaves out $name whole when a member group is hidden', ({ ending, wrap, start }) => {
    const compound = ['0 Ae', '*u', ...savedPath(second, ending), '1 Xw', '0 Ae', 'u', '0 Xw', ...savedPath(fourth, ending), 'U', '9 () XW', '*U'];
    const { bytes, items, skipped } = readBody([...blackFill, ...wrap(compound), ...savedPath(first, ['f'])]);
    expect(items).toStrictEqual([kept]);
    expect(skipped).toStrictEqual([{ kind: 'hidden-object', count: 1, firstOffset: offsetOf(bytes, start) }]);
  });

  // An unsupported transparency that ends the layer can apply to earlier siblings, including after an overprint line.
  it.each([
    { name: 'a group with a named appearance', trailer: ['0 Ae', 'u', ...savedPath(second, ['f']), 'U', '0 0.28 0 3 0 Xy', '0 0 Xd', '7 (placeholder) XW'] },
    {
      name: 'a clipping group followed by an overprint line',
      trailer: ['0 Ae', 'q', ...savedPath(second, ['f']), ...savedPath(fourth, ['h', 'W', 'n']), 'Q', '0 0.28 0 3 0 Xy', '0 0 Xd', '6 () XW', '1 O'],
    },
  ])('refuses the unsupported transparency of $name before the layer ends', ({ trailer }) => {
    const bytes = savedNative([[...blackFill, ...savedPath(first, ['f']), ...trailer]], date);
    const error = thrown(() => readNative(bytes, date));
    expect(error).toBeInstanceOf(UnsupportedFeatureError);
    expect(error).toMatchObject({ name: 'UnsupportedFeatureError', reason: undefined });
    expect(error).toHaveProperty('message', expect.stringMatching(atOffset(offsetOf(bytes, '0 0.28 0 3 0 Xy'))));
  });

  // A group emptied by skips is still the object its named appearance belongs to, so it counts once as an appearance and its text is not counted.
  it('counts an emptied group with a named appearance once, as an appearance', () => {
    const { bytes, items, skipped } = readBody([...blackFill, '0 Ae', 'u', ...savedText, 'U', '9 () XW', '1 (placeholder) XW', ...savedPath(first, ['f'])]);
    expect(items).toStrictEqual([kept]);
    expect(skipped).toStrictEqual([{ kind: 'appearance', count: 1, firstOffset: offsetOf(bytes, '0 Ae\ru\r') }]);
  });

  it('refuses a line it does not know after 1 Xw as unknown grammar when content is refused', () => {
    const bytes = savedNative([[...blackFill, ...savedPath(first, ['f']), '1 Xw', 'placeholderUnknown']], date);
    const error = refusal(bytes);
    expect(error).toBeInstanceOf(UnsupportedFeatureError);
    expect(error).toMatchObject({ name: 'UnsupportedFeatureError', reason: undefined });
    expect(error).toHaveProperty('message', expect.stringMatching(atOffset(offsetOf(bytes, 'placeholderUnknown'))));
  });

  // Leaving out the clipping path alone would leave its items unclipped.
  it('leaves out a clipping group whose clipping path is hidden, counted once', () => {
    const body = [
      ...blackFill,
      '0 Ae',
      'q',
      ...savedPath(third, ['f']),
      '1 Xw',
      ...savedPath(second, ['h', 'W', 'n']),
      'Q',
      '9 () XW',
      '0 Xw',
      ...savedPath(first, ['f']),
    ];
    const { bytes, items, skipped } = readBody(body);
    expect(items).toStrictEqual([kept]);
    expect(skipped).toStrictEqual([{ kind: 'hidden-object', count: 1, firstOffset: offsetOf(bytes, '0 Ae\rq\r') }]);
    const error = refusal(bytes);
    expect(error).toMatchObject({ illustratorReason: 'native-hidden-object' });
    expect(error).toHaveProperty('message', expect.stringMatching(atOffset(offsetOf(bytes, '2 10 m'))));
  });

  // The transparency line before 0 0 Xd belongs to the text, while the width line sets the stroke of what follows.
  it('restores the transparency a text object sets for itself and keeps the stroke width it sets', () => {
    const text = [...savedText.slice(0, -2), '0 0.5 0 0 0 Xy', '2 w', '0 0 Xd', '6 () XW'];
    const { items, skipped } = readBody(['0 R', '0 0 0 1 K', ...blackFill, defaultStyle, ...text, ...savedPath(first, ['b'])]);
    expect(items).toStrictEqual([{ ...kept, stroke: { paint: black, width: 2, overprint: false, ...solidStyle } }]);
    expect(skipped).toMatchObject([{ kind: 'text', count: 1 }]);
  });

  it('refuses a text record that no empty line ends', () => {
    const bytes = savedNative([[...blackFill, ...savedText.filter(line => line !== '')]], date);
    const error = thrown(() => readNative(bytes, date));
    expect(error).toBeInstanceOf(UnsupportedFeatureError);
    expect(error).toHaveProperty('message', expect.stringMatching(atOffset(offsetAfter(bytes, '\r;\r'))));
  });

  // Commented-out art belongs to the object before it when a named appearance follows, and to the plugin art after it when a group and a plugin line follow.
  it('leaves out the object before commented-out art only when a named appearance follows the art', () => {
    const source = ['%_0 Ae', '%_u', ...savedPath(fourth, ['f']).map(line => `%_${line}`), '%_U', '%_9 () XW'];
    const effect = readBody([...blackFill, ...savedPath(second, ['f']), ...source, '1 (placeholder) XW', ...savedPath(first, ['f'])]);
    expect(effect.items).toStrictEqual([kept]);
    expect(effect.skipped).toStrictEqual([{ kind: 'appearance', count: 1, firstOffset: startOf(effect.bytes, '2 10 m') }]);
    const plugin = readBody([
      ...blackFill,
      ...savedPath(second, ['f']),
      ...savedPluginArtWithSource(savedPath(fourth, ['f']), savedPath(third, ['f'])),
      ...savedPath(first, ['f']),
    ]);
    expect(plugin.items).toStrictEqual([filled([second], black), kept]);
    expect(plugin.skipped).toStrictEqual([{ kind: 'plugin-art', count: 1, firstOffset: startOf(plugin.bytes, '%_0 Ae') }]);
  });

  // The group the plugin draws sets magenta, which stays in effect; the commented-out source art's cyan sets nothing.
  it('keeps the paint the art plugin art draws sets in effect after it', () => {
    const { items, skipped } = readBody([
      ...blackFill,
      ...savedPluginArtWithSource(['1 0 0 0 k', ...savedPath(fourth, ['f'])], ['0 1 0 0 k', ...savedPath(second, ['f'])]),
      ...savedPath(first, ['f']),
    ]);
    expect(items).toStrictEqual([filled([first], magenta)]);
    expect(skipped).toMatchObject([{ kind: 'plugin-art', count: 1 }]);
  });

  // The clipping path is plugin art's drawn art, and a clipping path is never left out alone.
  it('leaves out a clipping group whose clipping path is drawn by plugin art with its source art, counted once', () => {
    const body = [
      ...blackFill,
      '0 Ae',
      'q',
      ...savedPath(third, ['f']),
      ...savedPluginArtWithSource(savedPath(fourth, ['n']), savedPath(second, ['h', 'W', 'n'])),
      'Q',
      '9 () XW',
      ...savedPath(first, ['f']),
    ];
    const { bytes, items, skipped } = readBody(body);
    expect(items).toStrictEqual([kept]);
    expect(skipped).toStrictEqual([{ kind: 'plugin-art', count: 1, firstOffset: offsetOf(bytes, '0 Ae\rq\r') }]);
    const error = refusal(bytes);
    expect(error).toMatchObject({ illustratorReason: 'native-plugin-art' });
    expect(error).toHaveProperty('message', expect.stringMatching(atOffset(startOf(bytes, '%_0 Ae'))));
  });

  // Commented-out art is plugin art only once its plugin line is read, so strict reading refuses the rest as unknown grammar too.
  it.each([
    { name: 'no plugin line', after: [...savedPath(third, ['f'])], at: '3 10 m' },
    { name: 'a group rather than plugin art', after: ['0 Ae', 'u', ...savedPath(third, ['f']), 'U', '9 () XW'], at: 'u\r3 10 m' },
  ])('refuses commented-out art and a group followed by $name without a reason when content is refused', ({ after, at }) => {
    const bytes = savedNative([[...blackFill, '%_0 Ae', '%_u', '%_U', '%_9 () XW', '0 Ae', 'u', ...savedPath(second, ['f']), 'U', '9 () XW', ...after]], date);
    const error = refusal(bytes);
    expect(error).toBeInstanceOf(UnsupportedFeatureError);
    expect(error).toMatchObject({ name: 'UnsupportedFeatureError', reason: undefined });
    expect(error).toHaveProperty('message', expect.stringMatching(atOffset(offsetOf(bytes, at))));
  });

  // Plugin art with its source art is recognised only whole, so a construct inside its drawn art is never reported before its plugin line is read.
  it.each([
    { name: 'plugin art', hidden: [] },
    { name: 'hidden plugin art', hidden: ['1 Xw'] },
  ])('refuses $name with its source art whose drawn text no plugin line follows without a reason when content is refused', ({ hidden }) => {
    const plugin = savedPluginArtWithSource(savedPath(fourth, ['f']), [...savedText, ...savedPath(second, ['f'])]).slice(0, -savedPluginArt.length);
    const bytes = savedNative([[...blackFill, ...hidden, ...plugin, ...savedPath(third, ['f'])]], date);
    for (const mode of ['skip', 'refuse'] as const) {
      const error = thrown(() => readNative(bytes, date, mode));
      expect(error).toBeInstanceOf(UnsupportedFeatureError);
      expect(error).toMatchObject({ name: 'UnsupportedFeatureError', reason: undefined });
      expect(error).toHaveProperty('message', expect.stringMatching(atOffset(startOf(bytes, '3 10 m'))));
    }
  });

  it.each([
    { name: 'a comment that is no group', source: ['%_1 w'], at: '%_1 w' },
    { name: 'a group that 9 () XW does not end', source: ['%_0 Ae', '%_u', '%_U'], at: '%_0 Ae' },
  ])('refuses commented-out $name before a group and a plugin line', ({ source, at }) => {
    const plugin = savedPluginArtWithSource([], savedPath(second, ['f'])).slice(4);
    const bytes = savedNative([[...blackFill, ...savedPath(fourth, ['f']), ...source, ...plugin, ...savedPath(first, ['f'])]], date);
    const error = thrown(() => readNative(bytes, date));
    expect(error).toBeInstanceOf(UnsupportedFeatureError);
    expect(error).toMatchObject({ name: 'UnsupportedFeatureError', reason: undefined });
    expect(error).toHaveProperty('message', expect.stringMatching(atOffset(startOf(bytes, at))));
  });

  // The drawn group ends as written too, since anything between its U and the plugin line's 0 Ae would set state for the objects after the construct, or give the group a transparency or appearance of its own.
  it.each([
    { name: 'a fill rule line with 0 0 Xd', end: ['1 XR', '0 0 Xd', '6 () XW'], at: '1 XR' },
    { name: 'a fill rule line', end: ['1 XR'], at: '1 XR' },
    { name: 'a paint line', end: ['0 1 0 0 k'], at: '0 1 0 0 k' },
    { name: 'a named appearance', end: ['0 0 Xd', '1 (placeholder) XW'], at: '0 0 Xd' },
    { name: 'an opacity', end: ['0 0.5 0 0 0 Xy', '0 0 Xd', '6 () XW'], at: '0 0.5 0 0 0 Xy' },
  ])('refuses plugin art with its source art whose drawn group ends with $name', ({ end, at }) => {
    const plugin = savedPluginArtWithSource(savedPath(fourth, ['f']), savedPath(second, ['f']));
    const drawnEnd = plugin.indexOf('U', plugin.indexOf('u') + 1);
    const lines = [...plugin.slice(0, drawnEnd + 1), ...end, ...plugin.slice(drawnEnd + 2)];
    const bytes = savedNative([[...blackFill, ...lines, ...savedPath(first, ['f'])]], date);
    for (const mode of ['skip', 'refuse'] as const) {
      const error = thrown(() => readNative(bytes, date, mode));
      expect(error).toBeInstanceOf(UnsupportedFeatureError);
      expect(error).toMatchObject({ name: 'UnsupportedFeatureError', reason: undefined });
      expect(error).toHaveProperty('message', expect.stringMatching(atOffset(startOf(bytes, at))));
    }
  });

  // A state line after the plugin line would set state for the objects after a construct left out whole, so the plugin line ends exactly as written.
  it.each([
    {
      name: 'that draws a clipping path',
      drawn: savedPath(second, ['h', 'W', 'n']),
      wrap: (plugin: ReadonlyArray<string>) => ['0 Ae', 'q', ...savedPath(third, ['f']), ...plugin, 'Q', '9 () XW'],
    },
    { name: 'that draws a path', drawn: savedPath(second, ['f']), wrap: (plugin: ReadonlyArray<string>) => [...plugin] },
  ])('refuses a fill rule line in the trailer of plugin art with its source art $name', ({ drawn, wrap }) => {
    const plugin = [...savedPluginArtWithSource(savedPath(fourth, ['n']), drawn).slice(0, -1), '1 XR', '0 0 Xd', '6 () XW'];
    const bytes = savedNative([[...blackFill, ...wrap(plugin), ...savedPath(first, ['f'])]], date);
    const error = thrown(() => readNative(bytes, date));
    expect(error).toBeInstanceOf(UnsupportedFeatureError);
    expect(error).toMatchObject({ name: 'UnsupportedFeatureError', reason: undefined });
    expect(error).toHaveProperty('message', expect.stringMatching(atOffset(startOf(bytes, '1 XR'))));
  });

  // The 0 Xw among the state lines before the drawn art does not make plugin art that starts after 1 Xw visible.
  it('leaves out plugin art with its source art that starts after 1 Xw as hidden', () => {
    const { bytes, items, skipped } = readBody([
      ...blackFill,
      '1 Xw',
      ...savedPluginArtWithSource(savedPath(fourth, ['f']), savedPath(second, ['f'])),
      ...savedPath(first, ['f']),
    ]);
    expect(items).toStrictEqual([kept]);
    expect(skipped).toStrictEqual([{ kind: 'hidden-object', count: 1, firstOffset: startOf(bytes, '%_0 Ae') }]);
    expect(refusal(bytes)).toMatchObject({ illustratorReason: 'native-hidden-object' });
  });

  it('refuses a state line after the plugin line of plugin art that draws a clipping path, before Q', () => {
    // The state line stands where the plugin line's 9 () XW would.
    const plugin = savedPluginArtWithSource(savedPath(fourth, ['n']), savedPath(second, ['h', 'W', 'n'])).slice(0, -1);
    const bytes = savedNative([[...blackFill, '0 Ae', 'q', ...savedPath(third, ['f']), ...plugin, '0 1 0 0 k', 'Q', '9 () XW']], date);
    const error = thrown(() => readNative(bytes, date));
    expect(error).toBeInstanceOf(UnsupportedFeatureError);
    expect(error).toMatchObject({ name: 'UnsupportedFeatureError', reason: undefined });
    expect(error).toHaveProperty('message', expect.stringMatching(atOffset(startOf(bytes, '0 1 0 0 k'))));
  });

  it('refuses plugin art with its source art whose drawn clipping path is not the last object of its clipping group', () => {
    const body = [
      ...blackFill,
      '0 Ae',
      'q',
      ...savedPluginArtWithSource(savedPath(fourth, ['n']), savedPath(second, ['h', 'W', 'n'])),
      ...savedPath(third, ['f']),
      'Q',
      '9 () XW',
    ];
    const bytes = savedNative([body], date);
    const error = thrown(() => readNative(bytes, date));
    expect(error).toBeInstanceOf(UnsupportedFeatureError);
    expect(error).toMatchObject({ name: 'UnsupportedFeatureError', reason: undefined });
    expect(error).toHaveProperty('message', expect.stringMatching(atOffset(startOf(bytes, '3 10 m'))));
  });

  // The art an effect draws sets magenta, which stays in effect; the source art's commented-out cyan sets nothing.
  it('leaves out an object with an effect while its drawn art sets state and its source art does not', () => {
    const effect = savedEffect(['0 1 0 0 k', ...savedPath(second, ['f'])], ['1 0 0 0 k', ...savedPath(fourth, ['f'])]);
    const { bytes, items, skipped } = readBody([...blackFill, ...effect, ...savedPath(first, ['f'])]);
    expect(items).toStrictEqual([filled([first], magenta)]);
    expect(skipped).toStrictEqual([{ kind: 'appearance', count: 1, firstOffset: offsetOf(bytes, '0 Ae\ru\r') }]);
  });

  // The text inside the group is part of the group the appearance leaves out, so it is not counted again; refusing content names the text, which is read first.
  it('counts a group left out for its named appearance once, whatever it holds', () => {
    const body = [...blackFill, '0 Ae', 'u', ...savedText, ...savedPath(second, ['f']), 'U', '0 0 Xd', '6 (placeholder) XW', ...savedPath(first, ['f'])];
    const { bytes, items, skipped } = readBody(body);
    expect(items).toStrictEqual([kept]);
    expect(skipped).toStrictEqual([{ kind: 'appearance', count: 1, firstOffset: offsetOf(bytes, '0 Ae\ru\r') }]);
    expect(refusal(bytes)).toMatchObject({ illustratorReason: 'native-text' });
  });

  const clipItem: ClipGroup = {
    kind: 'clipGroup',
    locked: false,
    clip: { subpaths: [subpathOf(fourth)], fillRule: 'nonzero' },
    items: [filled([second], black)],
  };
  const clipWithOpacity = (opacity: number): Item => ({
    kind: 'group',
    locked: false,
    opacity,
    isolated: false,
    blendMode: 'Normal',
    items: [clipItem],
  });
  const clipBody = ['0 Ae', 'q', ...savedPath(second, ['f']), ...savedPath(fourth, ['h', 'W', 'n']), 'Q'];
  const clipOpacityTrailer = ['0 0.42 0 2 0 Xy', '0 0 Xd', '6 () XW'];

  it('reads a clipping group with opacity before a sibling', () => {
    const { items, skipped } = readBody([...blackFill, ...clipBody, ...clipOpacityTrailer, ...savedPath(first, ['f'])]);
    expect(items).toStrictEqual([clipWithOpacity(0.42), kept]);
    expect(skipped).toStrictEqual([]);
  });

  it('keeps the layer and its preceding sibling opaque when the last clipping group has opacity', () => {
    const bytes = savedNative([[...blackFill, ...savedPath(first, ['f']), ...clipBody, ...clipOpacityTrailer, '0 Xw', ...artDictionary]], date);
    const { document: read, skipped } = readNative(bytes, date, 'refuse');
    expect(read.layers).toStrictEqual([
      { name: 'Layer 1', visible: true, locked: false, printable: true, opacity: 1, color: [79, 128, 255], items: [kept, clipWithOpacity(0.42)] },
    ]);
    expect(skipped).toStrictEqual([]);
  });

  it('leaves out a clipping group with an opacity trailer and a named appearance', () => {
    const { bytes, items, skipped } = readBody([...blackFill, ...clipBody, '0 0.83 0 2 0 Xy', '0 0 Xd', '7 (Finish) XW']);
    expect(items).toStrictEqual([]);
    expect(skipped).toStrictEqual([{ kind: 'appearance', count: 1, firstOffset: startOf(bytes, '0 Ae\rq') }]);
    const error = refusal(bytes);
    expect(error).toBeInstanceOf(UnsupportedFeatureError);
    expect(error).toMatchObject({ illustratorReason: 'native-appearance' });
  });

  it('keeps the inner skip counts when skips empty an opaque or translucent clipping group', () => {
    const emptyAfterSkips = ['0 Ae', 'q', ...savedPath(second, ['n']), ...savedText, ...savedPath(fourth, ['h', 'W', 'n']), 'Q'];
    for (const trailer of [['9 () XW'], clipOpacityTrailer]) {
      const { bytes, items, skipped } = readBody([...blackFill, ...emptyAfterSkips, ...trailer]);
      expect(items).toStrictEqual([]);
      expect(skipped).toStrictEqual([
        { kind: 'emptied-group', count: 1, firstOffset: startOf(bytes, '0 Ae\rq') },
        { kind: 'unpainted-path', count: 1, firstOffset: startOf(bytes, '2 10 m') },
        { kind: 'text', count: 1, firstOffset: startOf(bytes, '/AI11Text :') },
      ]);
      const error = refusal(bytes);
      expect(error).toBeInstanceOf(UnsupportedFeatureError);
      expect(error).toMatchObject({ illustratorReason: 'native-unpainted-path' });
    }
  });

  it.each([
    { name: 'an opaque', trailer: ['9 () XW'], expected: { ...clipItem, items: [] } },
    { name: 'a translucent', trailer: clipOpacityTrailer, expected: { ...clipWithOpacity(0.42), items: [{ ...clipItem, items: [] }] } },
  ])('round trips $name clipping group containing only its clipping path', ({ trailer, expected }) => {
    const bytes = savedNative([[...blackFill, '0 Ae', 'q', ...savedPath(fourth, ['h', 'W', 'n']), 'Q', ...trailer, ...savedPath(first, ['f'])]], date);
    const read = readNative(bytes, date, 'refuse');
    expect(read.document.layers[0]?.items).toStrictEqual([expected, kept]);
    expect(read.skipped).toStrictEqual([]);
    const roundTrip = readNative(writeNative(read.document).bytes, date, 'refuse');
    expect(roundTrip.document).toStrictEqual(read.document);
    expect(roundTrip.skipped).toStrictEqual([]);
  });

  it.each([
    { opacity: 0, expected: clipWithOpacity(0) },
    { opacity: 1, expected: clipItem },
  ])('reads the clipping group opacity boundary $opacity', ({ opacity, expected }) => {
    const { items, skipped } = readBody([...blackFill, ...clipBody, `0 ${String(opacity)} 0 2 0 Xy`, ...clipOpacityTrailer.slice(1)]);
    expect(items).toStrictEqual([expected]);
    expect(skipped).toStrictEqual([]);
  });

  it('reads negative zero as positive zero in clipping group opacity', () => {
    const { items, skipped } = readBody([...blackFill, ...clipBody, '0 -0 0 2 0 Xy', ...clipOpacityTrailer.slice(1)]);
    const [group] = items;
    expect(Object.is(group?.kind === 'group' ? group.opacity : undefined, 0)).toBe(true);
    expect(items).toStrictEqual([clipWithOpacity(0)]);
    expect(skipped).toStrictEqual([]);
  });

  it.each(['0x1', '-0.000000000000000012', '1.00000000000000001'])('checks the clipping group opacity operand %s', operand => {
    const xy = `0 ${operand} 0 2 0 Xy`;
    const bytes = savedNative([[...blackFill, ...clipBody, xy, ...clipOpacityTrailer.slice(1)]], date);
    const error = thrown(() => readNative(bytes, date));
    expect(error).toBeInstanceOf(ParseError);
    expect(error).toMatchObject({ name: 'ParseError', reason: undefined, offset: startOf(bytes, xy) });
  });

  it('requires a complete opacity trailer immediately after a clipping group', () => {
    const valid = readBody([...blackFill, ...clipBody, ...clipOpacityTrailer]);
    expect(valid.items).toStrictEqual([clipWithOpacity(0.42)]);
    expect(valid.skipped).toStrictEqual([]);

    const wrongType = '0 (bad) 0 2 0 Xy';
    const mistyped = savedNative([[...blackFill, ...clipBody, wrongType, ...clipOpacityTrailer.slice(1)]], date);
    const malformed = thrown(() => readNative(mistyped, date));
    expect(malformed).toBeInstanceOf(ParseError);
    expect(malformed).toMatchObject({ offset: startOf(mistyped, wrongType) });

    const incomplete = savedNative([[...blackFill, ...clipBody, ...clipOpacityTrailer.slice(0, -1)]], date);
    const truncated = thrown(() => readNative(incomplete, date));
    expect(truncated).toBeInstanceOf(UnsupportedFeatureError);
    expect(truncated).toHaveProperty('message', expect.stringMatching(atOffset(startOf(incomplete, 'LB'))));

    const orphan = savedNative([[...blackFill, ...savedPath(first, ['f']), 'Q', ...clipOpacityTrailer]], date);
    const unmatched = thrown(() => readNative(orphan, date));
    expect(unmatched).toBeInstanceOf(UnsupportedFeatureError);
    expect(unmatched).toHaveProperty('message', expect.stringMatching(atOffset(startOf(orphan, 'Q'))));
  });

  it('counts both the clipping group and its opacity group against the nesting limit', () => {
    const expected = Array.from({ length: 126 }).reduce<Item>(
      item => ({ kind: 'group', locked: false, isolated: false, opacity: 1, blendMode: 'Normal', items: [item] }),
      clipWithOpacity(0.42),
    );
    const { document: read, skipped } = readNative(afterBlackFill(nestGroups(126, [...clipBody, ...clipOpacityTrailer])), date);
    expect(read.layers[0]?.items).toStrictEqual([expected]);
    expect(skipped).toStrictEqual([]);

    const enclosing = afterBlackFill(nestGroups(127, [...clipBody, ...clipOpacityTrailer]));
    const enclosed = afterBlackFill([
      '0 Ae',
      'q',
      ...nestGroups(127, savedPath(second, ['f'])),
      ...savedPath(fourth, ['h', 'W', 'n']),
      'Q',
      ...clipOpacityTrailer,
    ]);
    for (const [bytes, offset] of [
      [enclosing, startOf(enclosing, '0 Ae\rq')],
      [enclosed, lastLine(enclosed, '0 Ae\ru\r')],
    ] as const) {
      const error = thrown(() => readNative(bytes, date));
      expect(error).toBeInstanceOf(ResourceLimitError);
      expect(error).toMatchObject({ illustratorReason: 'native-group-depth', offset });
    }
  });

  const deepLayerEndedBy = (trailer: string): Uint8Array =>
    savedNative([[...blackFill, ...nestGroups(127, [...clipBody, ...clipOpacityTrailer]), trailer, '0 0 Xd', '7 () XW']], date);

  it("leaves a layer's nesting past the limit out under the layer's blend mode and still refuses it under the code 0", () => {
    const blended = deepLayerEndedBy('3 1 0 2 0 Xy');
    const read = readNative(blended, date);
    expect(read.document.layers[0]?.items).toStrictEqual([]);
    expect(read.skipped).toStrictEqual([{ kind: 'object-transparency', count: 1, firstOffset: startOf(blended, '0 Ae\ru') }]);

    const normal = deepLayerEndedBy('0 1 0 2 0 Xy');
    const error = thrown(() => readNative(normal, date));
    expect(error).toBeInstanceOf(ResourceLimitError);
    expect(error).toMatchObject({ illustratorReason: 'native-group-depth', offset: startOf(normal, '0 Ae\rq') });
  });

  it('reads clipping group opacity at the artboard count limit and refuses one more artboard', () => {
    const native = savedNative([[...blackFill, ...clipBody, ...clipOpacityTrailer]], date);
    const artboards = Array.from({ length: 1001 }, (_, index) => ({ x: index * 120, y: 0, width: 100, height: 70 }));
    const entries = artboards.map(({ x, width, height }) => artboardEntry({ left: x, bottom: 0, right: x + width, top: height }));
    const read = readNative(withArtboards(native, entries.slice(0, 1000), [0, 0, 100, 70]), date);
    expect(read.document.artboards).toStrictEqual(artboards.slice(0, 1000));
    expect(read.document.layers[0]?.items).toStrictEqual([clipWithOpacity(0.42)]);
    expect(read.skipped).toStrictEqual([]);

    const error = thrown(() => readNative(withArtboards(native, entries, [0, 0, 100, 70]), date));
    expect(error).toBeInstanceOf(ResourceLimitError);
    expect(error).toMatchObject({ illustratorReason: 'native-artboard-count' });
  });

  it('keeps an unsupported clipping group transparency before a sibling out of the model', () => {
    const body = [...blackFill, ...clipBody, '0 0.42 0 3 0 Xy', '0 0 Xd', '6 () XW', ...savedPath(first, ['f'])];
    const { bytes, items, skipped } = readBody(body);
    expect(items).toStrictEqual([kept]);
    expect(skipped).toStrictEqual([{ kind: 'object-transparency', count: 1, firstOffset: offsetOf(bytes, '0 Ae\rq\r') }]);
  });

  // An unsupported transparency can also stand at the end of the layer, where its scope is unknown.
  it.each([
    { name: 'a path that is read', before: savedPath(first, ['f']) },
    { name: 'text that is left out', before: savedText },
  ])('refuses unsupported clipping group transparency at the end of a layer after $name', ({ before }) => {
    const bytes = savedNative(
      [
        [
          ...blackFill,
          ...before,
          '0 Ae',
          'q',
          ...savedPath(second, ['f']),
          ...savedPath(fourth, ['h', 'W', 'n']),
          'Q',
          '0 0.42 0 3 0 Xy',
          '0 0 Xd',
          '6 () XW',
          '0 Xw',
          ...artDictionary,
        ],
      ],
      date,
    );
    const error = thrown(() => readNative(bytes, date));
    expect(error).toBeInstanceOf(UnsupportedFeatureError);
    expect(error).toMatchObject({ name: 'UnsupportedFeatureError', reason: undefined });
    expect(error).toHaveProperty('message', expect.stringMatching(atOffset(offsetOf(bytes, '0 0.42 0 3 0 Xy'))));
  });

  it('distinguishes a layer opacity trailer from an unsupported clipping group transparency', () => {
    const unsupported = [...clipBody, '0 0.42 0 3 0 Xy', '0 0 Xd', '6 () XW'];
    const bytes = savedNative(
      [
        [...blackFill, ...unsupported, '0 Xw', ...artDictionary],
        [...blackFill, ...savedPath(first, ['f'])],
      ],
      date,
    );
    const { document: read, skipped } = readNative(bytes, date);
    expect(read.layers.map(({ opacity, items }) => ({ opacity, items }))).toStrictEqual([
      { opacity: 1, items: [] },
      { opacity: 1, items: [kept] },
    ]);
    expect(skipped).toStrictEqual([{ kind: 'object-transparency', count: 1, firstOffset: offsetOf(bytes, '0 Ae\rq\r') }]);
    // The trailer this package writes for a layer's opacity is the layer's, and leaves the clipping group to be read.
    const layerOpacity = readNative(savedNative([[...blackFill, ...clipBody, ...clipOpacityTrailer.slice(0, -1), '7 () XW']], date), date);
    expect(layerOpacity.document.layers.map(({ opacity, items }) => ({ opacity, items }))).toStrictEqual([
      {
        opacity: 0.42,
        items: [{ kind: 'clipGroup', locked: false, clip: { subpaths: [subpathOf(fourth)], fillRule: 'nonzero' }, items: [filled([second], black)] }],
      },
    ]);
    expect(layerOpacity.skipped).toStrictEqual([]);
  });

  // A transparency line that no object uses may be the opacity of the object before it or of the layer, so it is refused rather than read as neutral or lost.
  it.each([
    {
      name: 'after a clipping group with no 0 0 Xd before LB',
      body: [...savedPath(first, ['f']), '1 Ae', 'q', ...savedPath(second, ['f']), ...savedPath(fourth, ['h', 'W', 'n']), 'Q', '0 0.3 0 2 0 Xy'],
    },
    {
      name: 'after a group with no 0 0 Xd before another object',
      body: ['0 Ae', 'u', ...savedPath(second, ['f']), 'U', '0 0.3 0 0 0 Xy', ...savedPath(first, ['f'])],
    },
    { name: 'after a path before LB', body: [...savedPath(first, ['f']), '0 0.3 0 2 0 Xy'] },
    { name: 'replaced by another before any object uses it', body: ['0 0.3 0 2 0 Xy', '0 1 0 0 0 Xy', ...savedPath(first, ['f'])] },
  ])('refuses a transparency line $name', ({ body }) => {
    const bytes = savedNative([[...blackFill, ...body]], date);
    for (const mode of ['skip', 'refuse'] as const) {
      const error = thrown(() => readNative(bytes, date, mode));
      expect(error).toBeInstanceOf(UnsupportedFeatureError);
      expect(error).toMatchObject({ name: 'UnsupportedFeatureError', reason: undefined });
      expect(error).toHaveProperty('message', expect.stringMatching(atOffset(offsetOf(bytes, '0 0.3 0'))));
    }
  });

  it('leaves out plugin art whose name holds escaped and balanced parentheses', () => {
    const { bytes, items, skipped } = readBody([...blackFill, '0 Ae', String.raw`(place\)(hold) er) 0 1 2 XP`, '9 () XW', ...savedPath(first, ['f'])]);
    expect(items).toStrictEqual([kept]);
    expect(skipped).toStrictEqual([{ kind: 'plugin-art', count: 1, firstOffset: offsetOf(bytes, '0 Ae\r(place') }]);
  });

  // An object's own transparency line, followed by 0 0 Xd, neither replaces nor uses the line in effect before it, which the path after the object uses.
  it.each([
    {
      name: 'a group of text with an opacity',
      object: ['0 Ae', 'u', ...savedText, 'U', '0 0.3 0 0 0 Xy', '0 0 Xd', '6 () XW'],
      kinds: ['emptied-group', 'text', 'object-transparency'],
    },
    {
      name: 'text with the neutral transparency line',
      object: [...savedText.slice(0, -2), '0 1 0 0 0 Xy', ...savedText.slice(-2)],
      kinds: ['text', 'object-transparency'],
    },
    {
      name: 'plugin art with an opacity',
      object: ['0 Ae', '(placeholder) 0 1 2 XP', '0 0.3 0 0 0 Xy', '0 0 Xd', '6 () XW'],
      kinds: ['plugin-art', 'object-transparency'],
    },
  ])('keeps a transparency line in effect after $name for the path after it', ({ object, kinds }) => {
    const { items, skipped } = readBody([...blackFill, '0 0.5 1 0 0 Xy', ...object, ...savedPath(first, ['f'])]);
    expect(items).toStrictEqual([]);
    expect(skipped.map(({ kind, count }) => ({ kind, count }))).toStrictEqual(kinds.map(kind => ({ kind, count: 1 })));
  });

  it('keeps a transparency line set last inside a group with an opacity in effect after the group', () => {
    const { items, skipped } = readBody([
      ...blackFill,
      '0 Ae',
      'u',
      ...savedPath(second, ['f']),
      '0 0.5 1 0 0 Xy',
      'U',
      '0 0.3 0 0 0 Xy',
      '0 0 Xd',
      '6 () XW',
      ...savedPath(first, ['f']),
    ]);
    expect(items).toStrictEqual([{ kind: 'group', locked: false, opacity: 0.3, isolated: false, blendMode: 'Normal', items: [filled([second], black)] }]);
    expect(skipped.map(({ kind, count }) => ({ kind, count }))).toStrictEqual([{ kind: 'object-transparency', count: 1 }]);
  });

  it('refuses a transparency line that the neutral line after a group without 0 0 Xd replaces', () => {
    const bytes = savedNative([[...blackFill, '0 0.5 0 0 0 Xy', '0 Ae', 'u', ...savedText, 'U', '0 1 0 0 0 Xy', ...savedPath(first, ['f'])]], date);
    const error = thrown(() => readNative(bytes, date));
    expect(error).toBeInstanceOf(UnsupportedFeatureError);
    expect(error).toMatchObject({ name: 'UnsupportedFeatureError', reason: undefined });
    expect(error).toHaveProperty('message', expect.stringMatching(atOffset(offsetOf(bytes, '0 0.5 0 0 0 Xy'))));
  });

  it('reads a group and a path after it with the neutral transparency line between them', () => {
    expect(read([...blackFill, '0 Ae', 'u', ...savedPath(second, ['f']), 'U', '0 1 0 0 0 Xy', ...savedPath(first, ['f'])])).toStrictEqual([
      [{ kind: 'group', locked: false, opacity: 1, isolated: false, blendMode: 'Normal', items: [filled([second], black)] }, kept],
    ]);
  });

  // The path is left out as hidden first, so its named appearance adds no second count.
  it('counts a hidden object with a named appearance once, as hidden', () => {
    const { bytes, items, skipped } = readBody([
      ...blackFill,
      '1 Xw',
      ...savedPath(second, ['f']),
      ...artDictionary,
      '6 (placeholder) XW',
      '0 Xw',
      ...savedPath(first, ['f']),
    ]);
    expect(items).toStrictEqual([kept]);
    expect(skipped).toStrictEqual([{ kind: 'hidden-object', count: 1, firstOffset: offsetOf(bytes, '\r2 10 m\r') + 1 }]);
  });

  it('leaves out a group whose transparency has a knockout before another object, and reads a group with opacity', () => {
    const { bytes, items, skipped } = readBody([...blackFill, ...groupUnder('0 0.5 0 1 0 Xy'), ...groupUnder('0 0.5 1 0 0 Xy'), ...savedPath(first, ['f'])]);
    expect(items).toStrictEqual([{ kind: 'group', locked: false, opacity: 0.5, isolated: true, blendMode: 'Normal', items: [filled([second], black)] }, kept]);
    expect(skipped).toStrictEqual([{ kind: 'object-transparency', count: 1, firstOffset: offsetOf(bytes, '0 Ae\ru\r') }]);
  });

  describe('properties', () => {
    // Inserting a construct anywhere among paths that are read leaves the model as it is without the construct and counts the construct once, from its first line.
    it('leaves the model unchanged and counts one construct inserted between paths that are read', async () => {
      await fc.assert(
        fc.property(fc.integer({ min: 1, max: 4 }), fc.nat(), fc.constantFrom(...constructs), (count, at, { kind, lines, start }) => {
          const paths = Array.from({ length: count }, (_, index) => savedPath(outline(20 + index * 3), ['f']));
          const position = at % (count + 1);
          const without = readBody([...blackFill, ...paths.flat()]);
          const withConstruct = readBody([...blackFill, ...paths.slice(0, position).flat(), ...lines, ...paths.slice(position).flat()]);
          expect(withConstruct.items).toStrictEqual(without.items);
          expect(without.skipped).toStrictEqual([]);
          expect(withConstruct.skipped).toStrictEqual([{ kind, count: 1, firstOffset: startOf(withConstruct.bytes, start) }]);
        }),
      );
    });
  });
});

// A group and a clipping group around one path, each ended by the given transparency line and appearance.
const groupEndedBy = (line: string, appearance: string): Array<string> => ['0 Ae', 'u', ...savedPath(second, ['f']), 'U', line, '0 0 Xd', appearance];
const clipGroupEndedBy = (line: string, appearance: string): Array<string> => [
  '0 Ae',
  'q',
  ...savedPath(second, ['f']),
  ...savedPath(third, ['h', 'W', 'n']),
  'Q',
  line,
  '0 0 Xd',
  appearance,
];
// Each ended by its own transparency line under the given blend mode code, the group's with the given isolation operand.
const blendGroup = (code: string, isolated: '0' | '1'): Array<string> => groupEndedBy(`${code} 1 ${isolated} 0 0 Xy`, '6 () XW');
const blendClipGroup = (code: string): Array<string> => clipGroupEndedBy(`${code} 1 0 2 0 Xy`, '6 () XW');

// Each construct under the codes 1 and 15, the lowest and highest code above 0.
const underCodes = <T extends object>(constructs: ReadonlyArray<T>): Array<T & { code: string }> =>
  constructs.flatMap(construct => ['1', '15'].map(code => ({ ...construct, code })));

const expectLeftOut = ({
  bytes,
  code,
  start,
  items,
}: {
  bytes: (code: string) => Uint8Array;
  code: string;
  start: string;
  items: ReadonlyArray<Item>;
}): void => {
  const native = bytes(code);
  const read = readNative(native, date);
  expect(read.document.layers.map(layer => layer.items)).toStrictEqual([items]);
  expect(read.skipped).toStrictEqual([{ kind: 'object-transparency', count: 1, firstOffset: startOf(native, start) }]);
  const error = refusal(native);
  expect(error).toBeInstanceOf(UnsupportedFeatureError);
  expect(error).toMatchObject({ illustratorReason: 'native-object-transparency' });
  expect(error).toHaveProperty('message', expect.stringMatching(atOffset(startOf(native, start))));
};

describe('blend mode codes', () => {
  const kept = filled([first], black);
  const keptPath = savedPath(first, ['f']);
  const rasterNative = writeNative({
    artboards: [{ width: 100, height: 70 }],
    layers: [
      {
        name: 'Layer 1',
        items: [
          {
            kind: 'raster',
            width: 1,
            height: 1,
            bounds: { x: 5, y: 6, width: 7, height: 8 },
            color: { space: 'cmyk', samples: Uint8Array.of(1, 2, 3, 4) },
            alpha: Uint8Array.of(255),
          },
          kept,
        ],
      },
    ],
    lastModified: date,
  }).bytes;
  // Opacity 1 separates the rule from its nearest wrong version, a reader that drops the code: under the code 0, Normal, each of these lines is neutral or an opacity of 1.
  const objects = [
    {
      name: 'a path',
      bytes: (code: string) => savedNative([[...blackFill, `${code} 1 0 0 0 Xy`, ...savedPath(second, ['f']), '0 1 0 0 0 Xy', ...keptPath]], date),
      start: '2 10 m',
      items: [kept],
    },
    {
      name: 'a raster',
      bytes: (code: string) =>
        edited(rasterNative, '0 1 0 0 0 Xy\r0 J 0 j 1 w 10 M []0 d\r0 XR\r%AI5_File:', `${code} 1 0 0 0 Xy\r0 J 0 j 1 w 10 M []0 d\r0 XR\r%AI5_File:`),
      start: '%AI5_File:',
      items: [kept],
    },
    {
      name: 'a clipping group with a sibling after it',
      bytes: (code: string) => savedNative([[...blackFill, ...blendClipGroup(code), ...keptPath]], date),
      start: '0 Ae\rq',
      items: [kept],
    },
    {
      name: "a clipping group as the layer's only object",
      bytes: (code: string) => savedNative([[...blackFill, ...blendClipGroup(code)]], date),
      start: '0 Ae\rq',
      items: [],
    },
    {
      name: 'the last clipping group after a sibling',
      bytes: (code: string) => savedNative([[...blackFill, ...keptPath, ...blendClipGroup(code)]], date),
      start: '0 Ae\rq',
      items: [kept],
    },
    {
      name: "a layer's objects",
      bytes: (code: string) =>
        savedNative([[...blackFill, ...savedPath(second, ['f']), '0 Ae', 'u', ...keptPath, 'U', '9 () XW', `${code} 1 0 2 0 Xy`, '0 0 Xd', '7 () XW']], date),
      start: '2 10 m',
      items: [],
    },
  ];
  // Each group around the path at second, with the kept path beside it.
  const groups = [
    {
      name: 'a group with a sibling after it',
      bytes: (code: string) => savedNative([[...blackFill, ...blendGroup(code, '0'), ...keptPath]], date),
      start: '0 Ae\ru',
      isolated: false,
      around: (group: Item): Array<Item> => [group, kept],
    },
    {
      name: 'the last group after a sibling',
      bytes: (code: string) => savedNative([[...blackFill, ...keptPath, ...blendGroup(code, '0')]], date),
      start: '0 Ae\ru',
      isolated: false,
      around: (group: Item): Array<Item> => [kept, group],
    },
    {
      name: 'the last isolated group after a sibling',
      bytes: (code: string) => savedNative([[...blackFill, ...keptPath, ...blendGroup(code, '1')]], date),
      start: '0 Ae\ru',
      isolated: true,
      around: (group: Item): Array<Item> => [kept, group],
    },
  ];
  it.each([...underCodes(objects.slice(2)), ...objects.slice(0, 2).flatMap(object => ['4', '5', '8', '9'].map(code => ({ ...object, code })))])(
    'leaves out $name under blend code $code as object transparency',
    expectLeftOut,
  );

  // The code of each blend mode whose code is known, written out rather than taken from the writer's table.
  const codedModes = [
    ['0', 'Normal'],
    ['1', 'Multiply'],
    ['2', 'Screen'],
    ['3', 'Overlay'],
    ['6', 'ColorDodge'],
    ['7', 'ColorBurn'],
    ['10', 'Difference'],
    ['11', 'Exclusion'],
    ['12', 'Hue'],
    ['13', 'Saturation'],
    ['14', 'Color'],
    ['15', 'Luminosity'],
  ] as const;
  it.each(objects.slice(0, 2).flatMap(object => codedModes.map(([code, mode]) => ({ ...object, code, mode }))))(
    'reads $name under $mode',
    ({ bytes, code, mode }) => {
      const item = readNative(bytes(code), date, 'refuse').document.layers[0]?.items[0];
      expect(item?.kind === 'path' || item?.kind === 'raster' ? item.transparency : undefined).toStrictEqual(
        mode === 'Normal' ? undefined : { opacity: 1, blendMode: mode, alphaIsShape: false },
      );
    },
  );
  it.each(groups.flatMap(group => codedModes.map(([code, mode]) => ({ ...group, code, mode }))))(
    'reads $name under blend code $code as $mode, leaving nothing out',
    ({ bytes, code, isolated, mode, around }) => {
      const read = readNative(bytes(code), date, 'refuse');
      const group: Item = { kind: 'group', locked: false, opacity: 1, isolated, blendMode: mode, items: [filled([second], black)] };
      expect(read.document.layers.map(layer => layer.items)).toStrictEqual([around(group)]);
      expect(read.skipped).toStrictEqual([]);
    },
  );

  // Codes 4, 5, 8 and 9 stand for Darken, Lighten, HardLight and SoftLight in an order not confirmed.
  it.each(groups.flatMap(group => ['4', '5', '8', '9'].map(code => ({ ...group, code, items: [kept] }))))(
    'leaves out $name under blend code $code as object transparency',
    expectLeftOut,
  );

  // 16 is one past the highest code; the others spell a code in a form other than a plain decimal integer.
  it.each([...objects, ...groups].flatMap(construct => ['16', '01', '1.0', '+1', '-0'].map(code => ({ ...construct, code }))))(
    'refuses $name under the first operand $code without a reason',
    ({ bytes, code }) => {
      const native = bytes(code);
      for (const mode of ['skip', 'refuse'] as const) {
        const error = thrown(() => readNative(native, date, mode));
        expect(error).toBeInstanceOf(UnsupportedFeatureError);
        expect(error).toMatchObject({ name: 'UnsupportedFeatureError', reason: undefined });
        expect(error).toHaveProperty('message', expect.stringMatching(atOffset(lineStart(native, `${code} 1 `))));
      }
    },
  );

  // As the last object of a layer after a sibling, only the shape the writer gives the object's own opacity is the object's line; any other shape may be the layer's too.
  it.each([
    { name: "a group in a clipping group's shape", construct: groupEndedBy, line: '3 1 0 2 0 Xy', appearance: '6 () XW' },
    { name: 'a group with a named appearance', construct: groupEndedBy, line: '3 1 0 0 0 Xy', appearance: '7 (placeholder) XW' },
    { name: "a clipping group in a group's shape", construct: clipGroupEndedBy, line: '3 1 0 0 0 Xy', appearance: '6 () XW' },
    { name: 'a clipping group with a fourth operand of 3', construct: clipGroupEndedBy, line: '3 0.28 0 3 0 Xy', appearance: '6 () XW' },
    { name: 'a clipping group with a fourth operand of 3 at opacity 1', construct: clipGroupEndedBy, line: '3 1 0 3 0 Xy', appearance: '6 () XW' },
    { name: 'a clipping group with a named appearance', construct: clipGroupEndedBy, line: '3 1 0 2 0 Xy', appearance: '6 (Name) XW' },
  ])('refuses the blend mode line of $name as the last object after a sibling without a reason', ({ construct, line, appearance }) => {
    const native = savedNative([[...blackFill, ...keptPath, ...construct(line, appearance)]], date);
    for (const mode of ['skip', 'refuse'] as const) {
      const error = thrown(() => readNative(native, date, mode));
      expect(error).toBeInstanceOf(UnsupportedFeatureError);
      expect(error).toMatchObject({ name: 'UnsupportedFeatureError', reason: undefined });
      expect(error).toHaveProperty('message', expect.stringMatching(atOffset(offsetOf(native, line))));
    }
  });

  it('reads a layer with no object under a blend code with its opacity and nothing left out', () => {
    const native = savedNative([[...blackFill, '15 0.6 0 2 0 Xy', '0 0 Xd', '7 () XW']], date);
    const read = readNative(native, date, 'refuse');
    expect(read.document.layers.map(({ opacity, items }) => ({ opacity, items }))).toStrictEqual([{ opacity: 0.6, items: [] }]);
    expect(read.skipped).toStrictEqual([]);
  });

  it("counts a layer's objects once under its blend code, in place of what was counted inside", () => {
    const native = savedNative([[...blackFill, ...savedText, ...keptPath, '3 0.6 0 2 0 Xy', '0 0 Xd', '7 () XW']], date);
    const read = readNative(native, date);
    expect(read.document.layers.map(({ opacity, items }) => ({ opacity, items }))).toStrictEqual([{ opacity: 0.6, items: [] }]);
    expect(read.skipped).toStrictEqual([{ kind: 'object-transparency', count: 1, firstOffset: offsetOf(native, '/AI11Text :') }]);
    // A refusal inside the layer comes first, as inside a group left out whole.
    const error = refusal(native);
    expect(error).toBeInstanceOf(UnsupportedFeatureError);
    expect(error).toMatchObject({ illustratorReason: 'native-text' });
    expect(error).toHaveProperty('message', expect.stringMatching(atOffset(offsetOf(native, '/AI11Text :'))));
  });
});
