import { UnsupportedFeatureError } from '@pdfwright/core';
import { describe, expect, it } from 'vitest';

import { savedNative, savedPath, savedText } from '../testing/nativeBuilder.ts';
import { atOffset, offsetAfter, offsetOf, thrown } from '../testing/nativeEdits.ts';
import { date } from '../testing/nativeFixtures.ts';
import { black, blackFill, filled, first, fourth, openSubpathOf, read, readBody, second, subpathOf, third } from '../testing/savedArtwork.ts';

import { readNative } from './readNative.ts';

describe('grammar of files saved by Illustrator', () => {
  const lead = [...blackFill, ...savedPath(fourth, ['f'])];

  // The fill rule each member is painted under counts, not the one in effect at *U.
  it('reads compound path members painted with equal paints written with other digits', () => {
    const body = [...blackFill, '0 Ae', '*u', ...savedPath(first, ['f']), '0.0 0 0 1.0 k', ...savedPath(second, ['f']), '*U'];
    expect(read(body)).toStrictEqual([[filled([first, second], black)]]);
  });

  it('reads a compound path under the fill rule its members are painted with', () => {
    const body = [...blackFill, '0 Ae', '*u', '1 XR', ...savedPath(first, ['f']), ...savedPath(second, ['f']), '0 XR', '*U'];
    expect(read(body)).toStrictEqual([[filled([first, second], black, 'evenodd')]]);
  });

  // F fills without closing its subpath, so those subpaths read open; the fill encloses the same area either way.
  it('reads F as an open fill, in a compound path whose members mix f and F and include a group', () => {
    const body = [
      ...blackFill,
      '0 Ae',
      '*u',
      ...savedPath(first, ['f']),
      '0 Ae',
      'u',
      ...savedPath(second, ['F']),
      'U',
      ...savedPath(third, ['F']),
      '*U',
      ...savedPath(fourth, ['F']),
    ];
    const compound = filled([first, second, third], black);
    expect(read(body)).toStrictEqual([
      [
        { ...compound, geometry: { ...compound.geometry, subpaths: [subpathOf(first), openSubpathOf(second), openSubpathOf(third)] } },
        { ...filled([fourth], black), geometry: { subpaths: [openSubpathOf(fourth)], fillRule: 'nonzero' } },
      ],
    ]);
  });

  it('leaves out a compound path whose members differ in transparency, and reads the path after it', () => {
    const compound = ['0 Ae', '*u', ...savedPath(first, ['f']), '0 0.3 0 0 0 Xy', ...savedPath(second, ['f']), '*U'];
    const alone = readNative(savedNative([[...lead, ...savedPath(first, ['f'])]], date), date);
    const read = readNative(savedNative([[...lead, ...compound, '0 1 0 0 0 Xy', ...savedPath(first, ['f'])]], date), date);
    expect(read.document.layers).toStrictEqual(alone.document.layers);
    expect(read.skipped).toMatchObject([{ kind: 'object-transparency', count: 1 }]);
  });
});

const clipping = (member: ReadonlyArray<string>): Array<string> => [
  ...blackFill,
  '0 Ae',
  'q',
  ...savedPath(third, ['f']),
  '0 Ae',
  '*u',
  ...savedPath(second, ['h', 'W', 'n']),
  ...member.flatMap(line => (line === 'f' ? ['h', 'W', 'n'] : [line])),
  '*U',
  'Q',
  '9 () XW',
  ...savedPath(first, ['f']),
];

describe('skipped content', () => {
  const kept = filled([first], black);

  const members = [
    { name: 'a guide', kind: 'guide', member: savedPath(fourth, ['(placeholder) *']) },
    { name: 'an unpainted path', kind: 'unpainted-path', member: savedPath(fourth, ['n']) },
    { name: 'a hidden path', kind: 'hidden-object', member: ['1 Xw', ...savedPath(fourth, ['f']), '0 Xw'] },
    { name: 'a path under a transparency', kind: 'object-transparency', member: ['0 0.5 1 0 0 Xy', ...savedPath(fourth, ['f']), '0 1 0 0 0 Xy'] },
  ] as const;
  // A member of a compound path cannot be left out alone, since the compound path without it is another shape.
  it.each(members)('leaves out a compound path with $name as a member whole, counted once', ({ kind, member }) => {
    const { bytes, items, skipped } = readBody([...blackFill, '0 Ae', '*u', ...savedPath(second, ['f']), ...member, '*U', ...savedPath(first, ['f'])]);
    expect(items).toStrictEqual([kept]);
    expect(skipped).toStrictEqual([{ kind, count: 1, firstOffset: offsetOf(bytes, '0 Ae\r*u\r') }]);
  });

  // A clipping path is never left out alone.
  it.each(members.slice(0, 3))('leaves out the clipping group of a compound clipping path with $name as a member, counted once', ({ kind, member }) => {
    const { bytes, items, skipped } = readBody(clipping(member));
    expect(items).toStrictEqual([kept]);
    expect(skipped).toStrictEqual([{ kind, count: 1, firstOffset: offsetOf(bytes, '0 Ae\rq\r') }]);
  });

  // A transparency changes nothing a clipping path does.
  it('reads a compound clipping path with a member under a transparency', () => {
    const [, , , transparent] = members;
    const { items, skipped } = readBody(clipping(transparent.member));
    expect(items).toStrictEqual([
      {
        kind: 'clipGroup',
        locked: false,
        clip: { subpaths: [subpathOf(second), subpathOf(fourth)], fillRule: 'nonzero' },
        items: [filled([third], black)],
      },
      kept,
    ]);
    expect(skipped).toStrictEqual([]);
  });

  it('refuses a compound path with a text record as a member', () => {
    const bytes = savedNative([[...blackFill, '0 Ae', '*u', ...savedPath(second, ['f']), ...savedText, '*U']], date);
    const error = thrown(() => readNative(bytes, date));
    expect(error).toBeInstanceOf(UnsupportedFeatureError);
    expect(error).toHaveProperty('message', expect.stringMatching(atOffset(offsetOf(bytes, '/AI11Text :'))));
  });

  it('leaves out a compound path with a member of a single point, and a clipping group clipped by a single point, each once', () => {
    const { bytes, items, skipped } = readBody([
      ...blackFill,
      '0 Ae',
      '*u',
      ...savedPath(second, ['f']),
      ...savedPath([[14, 10]], ['f']),
      '*U',
      '0 Ae',
      'q',
      ...savedPath(third, ['f']),
      ...savedPath([[15, 10]], ['h', 'W', 'n']),
      'Q',
      '9 () XW',
      ...savedPath(first, ['f']),
    ]);
    expect(items).toStrictEqual([kept]);
    expect(skipped).toStrictEqual([{ kind: 'point-path', count: 2, firstOffset: offsetOf(bytes, '0 Ae\r*u\r') }]);
  });

  it('leaves out a compound path whose member is hidden between its anchor count and its first point', () => {
    const { bytes, items, skipped } = readBody([
      ...blackFill,
      '0 Ae',
      '*u',
      ...savedPath(second, ['f']),
      '4 As',
      '1 Xw',
      ...savedPath(fourth, ['f']),
      '0 Xw',
      '*U',
      ...savedPath(first, ['f']),
    ]);
    expect(items).toStrictEqual([kept]);
    expect(skipped).toStrictEqual([{ kind: 'hidden-object', count: 1, firstOffset: offsetOf(bytes, '0 Ae\r*u\r') }]);
  });

  // How a hidden member is drawn is checked before it is left out, as for a hidden path outside a compound path.
  it.each([
    { case: 'a stroke width its layer has not set', member: ['0 R', '0 0 0 1 K', '1 Xw', ...savedPath(fourth, ['s']), '0 Xw'], reason: undefined },
    { case: 'a fill unlike the other members', member: ['1 Xw', '0 1 0 0 k', ...savedPath(fourth, ['f']), '0 Xw'], reason: undefined },
  ])('refuses a compound path with a hidden member and $case', ({ member, reason }) => {
    const bytes = savedNative([[...blackFill, '0 Ae', '*u', ...savedPath(second, ['f']), ...member, '*U']], date);
    const error = thrown(() => readNative(bytes, date));
    expect(error).toBeInstanceOf(UnsupportedFeatureError);
    expect(error).toMatchObject({ name: 'UnsupportedFeatureError', reason });
  });

  it('refuses a compound path whose members are drawn differently when another member is a guide', () => {
    const bytes = savedNative(
      [[...blackFill, '0 Ae', '*u', ...savedPath(second, ['f']), '0 1 0 0 k', ...savedPath(third, ['f']), ...savedPath(fourth, ['(placeholder) *']), '*U']],
      date,
    );
    const error = thrown(() => readNative(bytes, date));
    expect(error).toBeInstanceOf(UnsupportedFeatureError);
    expect(error).toHaveProperty('message', expect.stringMatching(atOffset(offsetAfter(bytes, '\r3 10 L\r'))));
  });
});
