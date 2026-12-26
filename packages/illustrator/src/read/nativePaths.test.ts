import type { Points } from '../testing/savedArtwork.ts';

import { describe, expect, it } from 'vitest';

import { savedPath } from '../testing/nativeBuilder.ts';
import { offsetOf, startOf } from '../testing/nativeEdits.ts';
import { black, blackFill, defaultStyle, filled, first, openSubpathOf, read, readBody, refusal, second, solidStyle } from '../testing/savedArtwork.ts';

describe('grammar of files saved by Illustrator', () => {
  it('reads a path without an anchor count whose state lines stand before it at item level', () => {
    const body = ['0 O', '0 0.5 0.25 0 k', '0 1 0 0 0 Xy', '0 J 0 j 1 w 10 M []0 d', '0 XR', ...savedPath(first, ['f'])];
    expect(read(body)).toStrictEqual([[filled([first], { kind: 'process', cmyk: [0, 0.5, 0.25, 0] })]]);
  });

  it('reads the lock set between a path object anchor count and its first point', () => {
    expect(read([...blackFill, '4 As', '1 A', ...savedPath(first, ['f'])])).toStrictEqual([[{ ...filled([first], black), locked: true }]]);
  });

  // S, B and F leave the subpath open; a last point on the start does not close it.
  it.each([
    { operator: 'S', painting: { stroke: { paint: black, width: 1, overprint: false, ...solidStyle } } },
    { operator: 'B', painting: { fill: { paint: black, overprint: false }, stroke: { paint: black, width: 1, overprint: false, ...solidStyle } } },
    { operator: 'F', painting: { fill: { paint: black, overprint: false } } },
  ])('reads a path ended with $operator as open, even when its last point is its start', ({ operator, painting }) => {
    const loop: Points = [...first, first[0] ?? [0, 0]];
    const item = read(['0 R', '0 0 0 1 K', ...blackFill, defaultStyle, ...savedPath(loop, [operator])])[0]?.[0];
    expect(item).toStrictEqual({ kind: 'path', locked: false, geometry: { subpaths: [openSubpathOf(loop)], fillRule: 'nonzero' }, ...painting });
  });

  // v puts the first control point on the current point and y puts the second on the end point; lower case marks a smooth anchor.
  it('reads v, V, y and Y as cubic curves with a control point on an anchor', () => {
    const body = [...blackFill, '10 10 m', '20 30 40 30 v', '50 20 60 10 y', '45 5 30 0 V', '20 2 10 10 Y', 'f'];
    const segments = [
      { kind: 'curve', control1: [10, 10], control2: [20, 30], to: [40, 30], anchor: 'smooth' },
      { kind: 'curve', control1: [50, 20], control2: [60, 10], to: [60, 10], anchor: 'smooth' },
      { kind: 'curve', control1: [60, 10], control2: [45, 5], to: [30, 0], anchor: 'corner' },
      { kind: 'curve', control1: [20, 2], control2: [10, 10], to: [10, 10], anchor: 'corner' },
    ];
    expect(read(body)).toStrictEqual([
      [
        {
          kind: 'path',
          locked: false,
          geometry: { subpaths: [{ start: [10, 10], segments, closed: true }], fillRule: 'nonzero' },
          fill: { paint: black, overprint: false },
        },
      ],
    ]);
  });
});

describe('skipped content', () => {
  const kept = filled([first], black);

  // A 1 Xw between the anchor count and the first point hides the path it stands in, as a lock line there locks it.
  it('leaves out a path hidden between its anchor count and its first point', () => {
    const { bytes, items, skipped } = readBody([...blackFill, '4 As', '1 Xw', ...savedPath(second, ['f']), '0 Xw', ...savedPath(first, ['f'])]);
    expect(items).toStrictEqual([kept]);
    expect(skipped).toStrictEqual([{ kind: 'hidden-object', count: 1, firstOffset: offsetOf(bytes, '4 As') }]);
    expect(refusal(bytes)).toMatchObject({ illustratorReason: 'native-hidden-object' });
  });

  // ISO 32000-1:2008, 8.5.3.2: an open point paints nothing and a closed one paints a dot only under round caps, which renderers disagree on.
  it.each(['S', 's', 'B'])('leaves out a path of a single point stroked with %s', operator => {
    const { bytes, items, skipped } = readBody([
      '0 R',
      '0 0 0 1 K',
      ...blackFill,
      defaultStyle,
      ...savedPath([[14, 10]], [operator]),
      ...savedPath(first, ['f']),
    ]);
    expect(items).toStrictEqual([kept]);
    expect(skipped).toStrictEqual([{ kind: 'point-path', count: 1, firstOffset: startOf(bytes, '14 10 m') }]);
    expect(refusal(bytes)).toMatchObject({ illustratorReason: 'native-point-path' });
  });
});
