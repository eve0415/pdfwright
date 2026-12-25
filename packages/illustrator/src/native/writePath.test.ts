import type { Coordinate, PathItem, Point, SpotColor, Stroke, Subpath } from '../model/illustratorDocument.ts';
import type { FillRuleState, NativePathOptions } from './writePath.ts';
import type { Length } from '@pdfwright/core';

import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { createNativeWriter } from './nativeWriter.ts';
import { formatNativePoint, writePath } from './writePath.ts';

const white: SpotColor = { name: 'White', alternate: { space: 'cmyk', components: [0.2, 0, 0, 0] } };
const cut: SpotColor = { name: 'Cut', alternate: { space: 'cmyk', components: [0, 1, 0, 0] } };
const rectangle: PathItem = {
  kind: 'path',
  geometry: {
    subpaths: [
      {
        start: [10, 10],
        segments: [
          { kind: 'line', to: [30, 10] },
          { kind: 'line', to: [30, 20] },
          { kind: 'line', to: [10, 20] },
        ],
      },
    ],
  },
  // A tint other than 0.5, so that writing the tint and writing 1 minus the tint differ.
  fill: { paint: { kind: 'spot', spot: white, tint: 0.25 }, overprint: true },
  stroke: { paint: { kind: 'spot', spot: cut }, width: 0 },
};

const render = (item: PathItem, options?: NativePathOptions): string => {
  const writer = createNativeWriter();
  writePath(writer, item, options);
  return new TextDecoder().decode(writer.finish());
};

// Each path is drawn in lines of `l` and `c` for smooth anchors, and `L` and `C` for corners.
const drawn = (subpath: Subpath): ReadonlyArray<string> =>
  render({ kind: 'path', geometry: { subpaths: [subpath] }, fill: { paint: { kind: 'process', cmyk: [0, 0, 0, 1] } } })
    .split('\r')
    .filter(line => /^[-\d. ]+ [clCL]$/u.test(line));

describe('native paths', () => {
  it('writes a spot fill and hairline stroke as one closed object', () => {
    expect(render(rectangle)).toBe(
      '4 As\r1 O\r0.2 0 0 0 (White) 0.75 x\r0 R\r0 1 0 0 (Cut) 0 X\r0 1 0 0 0 Xy\r0 J 0 j 0 w 10 M []0 d\r0 XR\r10 10 m\r30 10 L\r30 20 L\r10 20 L\r10 10 L\rb\r',
    );
  });

  it.each([
    ['a spot fill at tint 0', { fill: { paint: { kind: 'spot', spot: white, tint: 0 } } }, '0 O\r0.2 0 0 0 (White) 1 x\r'],
    ['a spot fill at tint 1', { fill: { paint: { kind: 'spot', spot: white, tint: 1 } } }, '0 O\r0.2 0 0 0 (White) 0 x\r'],
    ['a spot fill without a tint at full strength', { fill: { paint: { kind: 'spot', spot: white } } }, '0 O\r0.2 0 0 0 (White) 0 x\r'],
    ['an overprinting process stroke', { stroke: { paint: { kind: 'process', cmyk: [0, 0, 1, 0] }, width: 1, overprint: true } }, '1 R\r0 0 1 0 K\r'],
  ] as const)('writes %s', (_name, paint, expected) => {
    expect(render({ kind: 'path', geometry: rectangle.geometry, ...paint })).toContain(`4 As\r${expected}0 1 0 0 0 Xy\r`);
  });

  // Tint 0.3 writes 0.7, so a written tint and a written complement differ.
  it.each([
    { tint: 0, fill: '1 1 1 1 ([Registration]) 1 Xs', stroke: '1 1 1 1 ([Registration]) 1 XS' },
    { tint: 0.3, fill: '1 1 1 1 ([Registration]) 0.7 Xs', stroke: '1 1 1 1 ([Registration]) 0.7 XS' },
    { tint: 1, fill: '1 1 1 1 ([Registration]) 0 Xs', stroke: '1 1 1 1 ([Registration]) 0 XS' },
    { tint: undefined, fill: '1 1 1 1 ([Registration]) 0 Xs', stroke: '1 1 1 1 ([Registration]) 0 XS' },
  ])('writes a registration fill and stroke at tint $tint', ({ tint, fill, stroke }) => {
    const paint = tint === undefined ? { kind: 'registration' as const } : { kind: 'registration' as const, tint };
    expect(render({ kind: 'path', geometry: rectangle.geometry, fill: { paint }, stroke: { paint, width: 1 } })).toContain(
      `4 As\r0 O\r${fill}\r0 R\r${stroke}\r0 1 0 0 0 Xy\r`,
    );
  });

  it('writes a registration paint under the name it is given, in UTF-8', () => {
    const lines = render(
      {
        kind: 'path',
        geometry: rectangle.geometry,
        fill: { paint: { kind: 'registration', tint: 0.3 } },
        stroke: { paint: { kind: 'registration' }, width: 1 },
      },
      { registrationName: '[Repère (1)]' },
    ).split('\r');
    expect(lines.slice(2, 5)).toStrictEqual([String.raw`1 1 1 1 ([Repère \(1\)]) 0.7 Xs`, '0 R', String.raw`1 1 1 1 ([Repère \(1\)]) 0 XS`]);
  });

  it('writes a smooth line anchor as l', () => {
    const smooth: PathItem = {
      kind: 'path',
      geometry: {
        subpaths: [
          {
            start: [0, 0],
            segments: [
              { kind: 'line', to: [5, 0], anchor: 'smooth' },
              { kind: 'line', to: [5, 5] },
            ],
          },
        ],
      },
      fill: { paint: { kind: 'process', cmyk: [0, 0, 0, 1] } },
    };
    expect(render(smooth)).toMatch(/\r0 0 m\r5 0 l\r5 5 L\r0 0 L\rf\r$/u);
  });

  it('tells anchors apart by the tangents, those of the closing line and the start too', () => {
    // A side of a rounded shape, whose closing line runs straight on through the start and out of the last curve.
    const subpath: Subpath = {
      start: [10, 0],
      segments: [
        { kind: 'line', to: [20, 0] },
        { kind: 'curve', control1: [25, 0], control2: [30, 5], to: [30, 10] },
        { kind: 'line', to: [0, 10] },
        { kind: 'curve', control1: [0, 5], control2: [2, 0], to: [5, 0] },
      ],
    };
    expect(drawn({ ...subpath, anchors: 'tangent' })).toStrictEqual(['20 0 l', '25 0 30 5 30 10 C', '0 10 L', '0 5 2 0 5 0 c', '10 0 l']);
    expect(drawn(subpath)).toStrictEqual(['20 0 L', '25 0 30 5 30 10 C', '0 10 L', '0 5 2 0 5 0 C', '10 0 L']);
    expect(drawn({ ...subpath, anchors: 'corner' })).toStrictEqual(drawn(subpath));
  });

  it.each([
    ['a turn of just under 1 in 60', [70, 0.999], ['10 0 l', '70 0.999 L', '0 0 L']],
    ['a turn of 1 in 60', [70, 1], ['10 0 L', '70 1 L', '0 0 L']],
    ['a turn straight back', [5, 0], ['10 0 L', '5 0 l', '0 0 L']],
  ] as const)('takes %s for what it is', (_name, to, lines) => {
    expect(
      drawn({
        start: [0, 0],
        segments: [
          { kind: 'line', to: [10, 0] },
          { kind: 'line', to },
        ],
        anchors: 'tangent',
      }),
    ).toStrictEqual(lines);
  });

  it('tells the tangents from the coordinates it writes', () => {
    // Raised to a cubic, the quadratic's control on its anchor comes out at 0.10000000000000002.
    const quadratic: Subpath = {
      start: [0, 0.1],
      segments: [
        { kind: 'line', to: [10, 0.1] },
        { kind: 'quadratic', control: [10, 0.1], to: [20, 0.1] },
      ],
      closed: false,
      anchors: 'tangent',
    };
    expect(drawn(quadratic)[0]).toBe('10 0.1 l');
    // The end lies on the start as written, so the control beside it is no tangent, however the unwritten digits differ.
    const closed = [4e-11, 0].map(y =>
      drawn({
        start: [10, 0],
        segments: [
          { kind: 'line', to: [20, 0] },
          { kind: 'line', to: [0, 10] },
          { kind: 'curve', control1: [5, 0], control2: [10, 0], to: [10, y] },
        ],
        anchors: 'tangent',
      }),
    );
    expect(closed).toStrictEqual(Array.from({ length: 2 }, () => ['20 0 L', '0 10 L', '5 0 10 0 10 0 c']));
  });

  it('keeps a given anchor, makes corners of open ends, and looks past control points that lie on their anchor', () => {
    const subpath: Subpath = {
      start: [0, 0],
      segments: [
        { kind: 'line', to: [10, 0], anchor: 'corner' },
        { kind: 'curve', control1: [12, 0], control2: [20, 0], to: [20, 0] },
        { kind: 'curve', control1: [20, 0], control2: [25, 0], to: [30, 5] },
        { kind: 'line', to: [35, 10] },
      ],
      anchors: 'tangent',
    };
    expect(drawn({ ...subpath, closed: false })).toStrictEqual(['10 0 L', '12 0 20 0 20 0 c', '20 0 25 0 30 5 c', '35 10 L']);
  });

  it('counts the anchors of every subpath in the form of PDFs alone, since saves at compatibility 17 have no As operator', () => {
    const compound: PathItem = { ...rectangle, geometry: { subpaths: [...rectangle.geometry.subpaths, ...rectangle.geometry.subpaths] } };
    const counted = render(compound, { compatibility: 'pdf' });
    expect(counted.match(/\d+ As\r/gu)).toStrictEqual(['4 As\r', '4 As\r']);
    expect(render(compound, { compatibility: 'illustrator-17' })).toBe(counted.replaceAll('4 As\r', ''));
  });

  it('decides the closing line on formatted coordinates', () => {
    // The last point formats to 0 0, the start, so no closing line is added; comparing raw numbers would add one and count 3 anchors.
    const nearlyClosed: PathItem = {
      kind: 'path',
      geometry: {
        subpaths: [
          {
            start: [0, 0],
            segments: [
              { kind: 'line', to: [5, 5] },
              { kind: 'line', to: [1e-11, 0] },
            ],
          },
        ],
      },
      fill: { paint: { kind: 'process', cmyk: [0, 0, 0, 1] } },
    };
    const text = render(nearlyClosed);
    expect(text).toMatch(/^2 As\r/u);
    expect(text).toMatch(/\r0 0 m\r5 5 L\r0 0 L\rf\r$/u);
  });

  it('formats an exact length without converting it to a number when there is no y offset', () => {
    // 5e-11 plus 1e-30 rounds up to the tenth decimal place, while its nearest double, 5e-11, rounds half to even, down to 0.
    const half: Length = { numerator: 5n * 10n ** 19n + 1n, denominator: 10n ** 30n };
    const item: PathItem = {
      kind: 'path',
      geometry: { subpaths: [{ start: [half, half], segments: [{ kind: 'line', to: [5, 5] }] }] },
      fill: { paint: { kind: 'process', cmyk: [0, 0, 0, 1] } },
    };
    expect(render(item)).toContain('\r0.0000000001 0.0000000001 m\r5 5 L\r0.0000000001 0.0000000001 L\rf\r');
  });

  it('shifts an exact length whose numerator alone is beyond Number range by the y offset', () => {
    // 10^309 / 10^308 is 10 points, and 10^309 is beyond Number range while 10^308 is not.
    const ten: Length = { numerator: 10n ** 309n, denominator: 10n ** 308n };
    const item: PathItem = {
      kind: 'path',
      geometry: { subpaths: [{ start: [5, ten], segments: [{ kind: 'line', to: [5, 5] }] }] },
      fill: { paint: { kind: 'process', cmyk: [0, 0, 0, 1] } },
    };
    expect(render(item, { yOffset: -100 })).toContain('\r5 -90 m\r5 -95 L\r5 -90 L\rf\r');
  });

  it('writes smooth curves and process fill in shifted coordinates', () => {
    const path: PathItem = {
      kind: 'path',
      geometry: {
        subpaths: [
          {
            start: [0, 0],
            segments: [
              { kind: 'curve', control1: [0, 5], control2: [5, 5], to: [5, 0], anchor: 'smooth' },
              { kind: 'line', to: [0, 0] },
            ],
          },
        ],
      },
      fill: { paint: { kind: 'process', cmyk: [0, 0, 1, 0] } },
    };
    const writer = createNativeWriter();
    writePath(writer, path, { yOffset: -70 });
    const text = new TextDecoder().decode(writer.finish());
    expect(text).toContain('2 As\r0 O\r0 0 1 0 k\r');
    expect(text).toContain('0 -70 m\r0 -65 5 -65 5 -70 c\r0 -70 L\rf\r');
    expect(text).toContain('0 J 0 j 1 w 10 M []0 d\r');
  });

  it('writes several subpaths as a compound path with the paint state on its first member', () => {
    const die: PathItem = {
      kind: 'path',
      geometry: {
        subpaths: [
          {
            start: [0, 0],
            segments: [
              { kind: 'line', to: [40, 0] },
              { kind: 'line', to: [40, 30] },
              { kind: 'line', to: [0, 30] },
            ],
          },
          { start: [10, 10], segments: [{ kind: 'quadratic', control: [15, 25], to: [20, 10] }] },
        ],
        fillRule: 'evenodd',
      },
      stroke: { paint: { kind: 'spot', spot: cut }, width: 0.25 },
    };
    const writer = createNativeWriter();
    writePath(writer, die, { yOffset: -100 });
    expect(new TextDecoder().decode(writer.finish())).toBe(
      [
        '0 Ae',
        '*u',
        '4 As',
        '0 R',
        '0 1 0 0 (Cut) 0 X',
        '0 1 0 0 0 Xy',
        '0 J 0 j 0.25 w 10 M []0 d',
        '1 XR',
        '0 -100 m',
        '40 -100 L',
        '40 -70 L',
        '0 -70 L',
        '0 -100 L',
        's',
        '2 As',
        '10 -90 m',
        '13.3333333333 -80 16.6666666667 -80 20 -90 C',
        '10 -90 L',
        's',
        '*U',
        '',
      ].join('\r'),
    );
  });

  it('selects the nonzero rule on a path that does not name one', () => {
    const writer = createNativeWriter();
    const state: FillRuleState = { value: 'evenodd' };
    writePath(writer, rectangle, { fillRuleState: state });
    expect(new TextDecoder().decode(writer.finish())).toContain('\r0 XR\r10 10 m\r');
    expect(state.value).toBe('nonzero');
  });

  it('records the even-odd rule a compound path selects', () => {
    const state: FillRuleState = { value: 'nonzero' };
    const compound: PathItem = { ...rectangle, geometry: { subpaths: [...rectangle.geometry.subpaths, ...rectangle.geometry.subpaths], fillRule: 'evenodd' } };
    expect(render(compound, { fillRuleState: state })).toContain('\r1 XR\r10 10 m\r');
    expect(state.value).toBe('evenodd');
  });
});

const black = { kind: 'process', cmyk: [0, 0, 0, 1] } as const;
const styled = (style: Partial<Stroke>): PathItem => ({ kind: 'path', geometry: rectangle.geometry, stroke: { paint: black, width: 2, ...style } });
// The line after the anchor count, the paint and overprint lines and the transparency line of a path with one paint.
const styleLine = (item: PathItem): string | undefined => render(item).split('\r')[4];

describe('native stroke style line', () => {
  // ISO 32000-1:2008, 8.4.3.3 and 8.4.3.4, Tables 54 and 55: the codes of styles 1 and 2 differ, so a table off by one fails; the dash is spelled with a space after each length, as in files saved by Illustrator 28 to 31.
  it.each([
    { case: 'the defaults left out', style: {}, line: '0 J 0 j 2 w 10 M []0 d' },
    { case: 'the defaults given', style: { cap: 'butt', join: 'miter', miterLimit: 10, dash: { array: [], phase: 0 } }, line: '0 J 0 j 2 w 10 M []0 d' },
    { case: 'round caps', style: { cap: 'round' }, line: '1 J 0 j 2 w 10 M []0 d' },
    { case: 'projecting caps', style: { cap: 'projecting' }, line: '2 J 0 j 2 w 10 M []0 d' },
    { case: 'round joins', style: { join: 'round' }, line: '0 J 1 j 2 w 10 M []0 d' },
    { case: 'bevel joins', style: { join: 'bevel' }, line: '0 J 2 j 2 w 10 M []0 d' },
    { case: 'a miter limit of 1', style: { miterLimit: 1 }, line: '0 J 0 j 2 w 1 M []0 d' },
    { case: 'a miter limit of 1.0000000001', style: { miterLimit: 1 + 1e-10 }, line: '0 J 0 j 2 w 1.0000000001 M []0 d' },
    { case: 'a miter limit of 2', style: { miterLimit: 2 }, line: '0 J 0 j 2 w 2 M []0 d' },
    { case: 'a dash with a phase', style: { dash: { array: [3, 2, 1], phase: 1.5 } }, line: '0 J 0 j 2 w 10 M [3 2 1 ]1.5 d' },
    {
      case: 'a dash of exact lengths',
      style: { dash: { array: [{ numerator: 1n, denominator: 3n }], phase: { numerator: 1n, denominator: 8n } } },
      line: '0 J 0 j 2 w 10 M [0.3333333333 ]0.125 d',
    },
    { case: 'an empty dash with a phase', style: { dash: { array: [], phase: 3 } }, line: '0 J 0 j 2 w 10 M []0 d' },
    {
      case: 'every style',
      style: { cap: 'projecting', join: 'round', miterLimit: 4, dash: { array: [3, 2], phase: 0 } },
      line: '2 J 1 j 2 w 4 M [3 2 ]0 d',
    },
  ] as const satisfies Array<{ case: string; style: Partial<Stroke>; line: string }>)('writes $case as $line', ({ style, line }) => {
    expect(styleLine(styled(style))).toBe(line);
  });

  it('writes the style of a path that is only filled as the defaults with width 1', () => {
    expect(styleLine({ kind: 'path', geometry: rectangle.geometry, fill: { paint: black } })).toBe('0 J 0 j 1 w 10 M []0 d');
  });

  it('writes the style of a compound path once, on its first member', () => {
    const compound: PathItem = {
      ...styled({ cap: 'round', join: 'bevel', miterLimit: 3, dash: { array: [5, 1], phase: 2 } }),
      geometry: {
        subpaths: [
          ...rectangle.geometry.subpaths,
          {
            start: [12, 12],
            segments: [
              { kind: 'line', to: [14, 12] },
              { kind: 'line', to: [14, 14] },
            ],
          },
        ],
      },
    };
    const lines = render(compound).split('\r');
    expect(lines.filter(line => line.endsWith(' d'))).toStrictEqual(['1 J 2 j 2 w 3 M [5 1 ]2 d']);
    expect(lines.indexOf('1 J 2 j 2 w 3 M [5 1 ]2 d')).toBeLessThan(lines.indexOf('s'));
  });
});

// The rectangle's outline, whose last point is not its start, closed or left open.
const sides: Subpath = {
  start: [10, 10],
  segments: [
    { kind: 'line', to: [30, 10] },
    { kind: 'line', to: [30, 20] },
    { kind: 'line', to: [10, 20] },
  ],
};
const outline = (closed: boolean): PathItem['geometry'] => ({ subpaths: [{ ...sides, closed }] });

describe('native open subpaths', () => {
  const process = { kind: 'process', cmyk: [0, 0, 0, 1] } as const;
  const points = '10 10 m\r30 10 L\r30 20 L\r10 20 L\r';

  // A closed subpath gets a closing line and a lowercase operator; the same points left open get neither, and have as many anchors.
  it.each([
    { case: 'filled', paints: { fill: { paint: process } }, closed: 'f', open: 'F' },
    { case: 'stroked', paints: { stroke: { paint: process, width: 1 } }, closed: 's', open: 'S' },
    { case: 'filled and stroked', paints: { fill: { paint: process }, stroke: { paint: process, width: 1 } }, closed: 'b', open: 'B' },
  ] as const)('ends a $case subpath with $closed when closed and $open when open', ({ paints, closed, open }) => {
    const written = [true, false].map(isClosed => render({ kind: 'path', geometry: outline(isClosed), ...paints }));
    expect(written.map(text => text.slice(0, 5))).toStrictEqual(['4 As\r', '4 As\r']);
    expect(written.map(text => text.slice(text.indexOf('0 XR\r') + 5))).toStrictEqual([`${points}10 10 L\r${closed}\r`, `${points}${open}\r`]);
  });

  // Both ends of an open subpath are anchors even where they share a point, so it has one more than the closed one.
  it('leaves an open subpath whose last point is its start without a closing line', () => {
    const loop: PathItem = {
      kind: 'path',
      geometry: { subpaths: [{ ...sides, segments: [...sides.segments, { kind: 'line', to: [10, 10] }], closed: false }] },
      stroke: { paint: process, width: 1 },
    };
    expect(render(loop)).toMatch(/^5 As\r[^]*\r10 10 m\r30 10 L\r30 20 L\r10 20 L\r10 10 L\rS\r$/u);
  });

  it('ends each member of a compound path by its own closing', () => {
    const compound: PathItem = {
      kind: 'path',
      geometry: {
        subpaths: [
          {
            start: [0, 0],
            segments: [
              { kind: 'line', to: [5, 0] },
              { kind: 'line', to: [5, 5] },
            ],
            closed: false,
          },
          {
            start: [1, 1],
            segments: [
              { kind: 'line', to: [2, 1] },
              { kind: 'line', to: [2, 2] },
            ],
          },
        ],
      },
      stroke: { paint: process, width: 1 },
    };
    expect(render(compound)).toMatch(/\r3 As\r[^]*\r0 0 m\r5 0 L\r5 5 L\rS\r3 As\r1 1 m\r2 1 L\r2 2 L\r1 1 L\rs\r\*U\r$/u);
  });
});

describe('native closing line', () => {
  const closedTriangle = (last: Point): PathItem => ({
    kind: 'path',
    geometry: {
      subpaths: [
        {
          start,
          segments: [
            { kind: 'line', to: [5, 5] },
            { kind: 'curve', control1: [4, 1], control2: [2, 0.5], to: last },
          ],
        },
      ],
    },
    fill: { paint: { kind: 'process', cmyk: [0, 0, 0, 1] } },
  });
  const start: Point = [0, 0];
  const fillState = '0 O\r0 0 0 1 k\r0 1 0 0 0 Xy\r0 J 0 j 1 w 10 M []0 d\r0 XR\r';

  it.each([
    ['the start object', start, '2 As', '0 0 m\r5 5 L\r4 1 2 0.5 0 0 C\rf\r'],
    ['an equal copy of the start', [0, 0], '2 As', '0 0 m\r5 5 L\r4 1 2 0.5 0 0 C\rf\r'],
    ['a different point that formats as the start', [1e-11, -1e-11], '2 As', '0 0 m\r5 5 L\r4 1 2 0.5 0 0 C\rf\r'],
    ['a point one tenth-decimal step from the start', [0, 1e-10], '3 As', '0 0 m\r5 5 L\r4 1 2 0.5 0 0.0000000001 C\r0 0 L\rf\r'],
  ] as const)('ends a closed subpath whose last point is %s', (_name, last, anchors, tail) => {
    expect(render(closedTriangle(last))).toBe(`${anchors}\r${fillState}${tail}`);
  });

  it('reuses the start for a last point that is the start object in shifted coordinates', () => {
    expect(render(closedTriangle(start), { yOffset: -100 })).toBe(`2 As\r${fillState}0 -100 m\r5 -95 L\r4 -99 2 -99.5 0 -100 C\rf\r`);
  });

  describe('properties', () => {
    const coordinate = fc.oneof(
      fc.double({ noNaN: true, min: -1e6, max: 1e6 }),
      fc.integer({ min: -1000, max: 1000 }),
      fc
        .tuple(fc.bigInt({ min: -10_000n, max: 10_000n }), fc.bigInt({ min: 1n, max: 97n }))
        .map(([numerator, denominator]): Coordinate => ({ numerator, denominator })),
    );
    const point = fc.tuple(coordinate, coordinate);
    const offset = fc.constantFrom(0, -100, -841.8897637795, 12.5);
    // Subpaths that revisit their own point objects, with a last point that is the start object, an equal copy of it, or a different point, and open or closed.
    const subpath = fc
      .tuple(point, fc.array(point, { minLength: 1, maxLength: 4 }), fc.constantFrom('same', 'copy', 'other'), fc.boolean())
      .map(([first, tail, close, closed]): Subpath => {
        const closing: Point = close === 'same' ? first : close === 'copy' ? [first[0], first[1]] : [1, 1];
        const to = [...tail, closing];
        return {
          start: first,
          segments: to.map((end, index) =>
            index % 2 === 0 ? ({ kind: 'line', to: end } as const) : ({ kind: 'curve', control1: first, control2: tail[0] ?? first, to: end } as const),
          ),
          closed,
        };
      });

    it('counts the anchors and writes the closing line from the formatted start and last point', async () => {
      await fc.assert(
        fc.property(subpath, offset, (path, yOffset) => {
          const [startX, startY] = formatNativePoint(path.start, yOffset);
          const [lastX, lastY] = formatNativePoint(path.segments.at(-1)?.to ?? path.start, yOffset);
          const closing = path.closed !== false && (lastX !== startX || lastY !== startY);
          const anchors = path.segments.length + (path.closed === false || closing ? 1 : 0);
          const lines = render({ ...rectangle, geometry: { subpaths: [path] } }, { yOffset }).split('\r');
          const move = lines.indexOf(`${startX} ${startY} m`);
          const end = lines.indexOf(path.closed === false ? 'B' : 'b');
          expect(lines[0]).toBe(`${String(anchors)} As`);
          expect(end - move - 1).toBe(path.segments.length + (closing ? 1 : 0));
          // The generator makes even-numbered segments lines and odd-numbered ones curves, so the last segment is a line when the count is odd.
          const lastSegment = ` ${lastX} ${lastY} ${path.segments.length % 2 === 1 ? 'L' : 'C'}`;
          expect(closing ? lines[end - 1] : ` ${lines[end - 1] ?? ''}`.slice(-lastSegment.length)).toBe(closing ? `${startX} ${startY} L` : lastSegment);
        }),
      );
    });
  });
});

// A path whose top side is the cubic from (0, 0) to (100, 0) with both controls at y = 100: on the curve it reaches 101.0532 along the ramp, its controls 140.5.
const curved = (closed: boolean): Subpath => ({
  start: [0, 0],
  segments: [
    { kind: 'curve', control1: [0, 100], control2: [100, 100], to: [100, 0] },
    { kind: 'line', to: [100, -20] },
    ...(closed ? [{ kind: 'line', to: [0, -20] } as const] : []),
  ],
  closed,
});
// A ramp off every axis, from inside the path's extent along it, so that the origin is not 0, the length not 1, and swapped or negated components change the angle.
const ramped = (subpath: Subpath, name?: string): PathItem => ({
  kind: 'path',
  geometry: { subpaths: [subpath] },
  fill: {
    paint: {
      kind: 'gradient',
      gradient: {
        shape: { kind: 'linear', start: [12, 3], end: [47, 31] },
        stops: [
          { offset: 0, color: { kind: 'process', cmyk: [1, 0, 0, 0] } },
          { offset: 1, color: { kind: 'process', cmyk: [0, 0, 0, 1] } },
        ],
        ...(name === undefined ? null : { name }),
      },
    },
  },
});

describe('gradient fills', () => {
  it('writes a vertical ramp with two points on each side of the outline', () => {
    const item: PathItem = {
      kind: 'path',
      geometry: {
        subpaths: [
          {
            start: [11, 7],
            segments: [
              { kind: 'line', to: [35.21, 7] },
              { kind: 'line', to: [35.21, 31.21] },
              { kind: 'line', to: [11, 31.21] },
            ],
          },
        ],
      },
      fill: {
        paint: {
          kind: 'gradient',
          gradient: {
            shape: { kind: 'linear', start: [19, 7], end: [19, 31.21] },
            name: 'Up',
            stops: [
              { offset: 0, color: { kind: 'process', cmyk: [1, 0, 0, 0] } },
              { offset: 1, color: { kind: 'process', cmyk: [0, 0, 0, 1] } },
            ],
          },
        },
      },
    };
    expect(render(item).split('Bb\r')[1]).toBe('1 (Up) 0 0 90 1 1 0 0 1 0 0 1 Bg\r0 24.21 28.21 0 9 7 Xm\rf\r0 BB\r');
  });

  // The Bg numbers are worked to 60 digits from the extent on the curve, −12.4939… to 101.0532… along (5, 4) / √41 for the closed path and 0 to 101.0532… for the open one; measuring the control points instead gives a length of 0.2928571429 and 0.3188888889.
  it('writes a closed gradient-filled path with no fill colour and the ramp numbers of its outline, ending in f', () => {
    expect(render(ramped(curved(true), 'Ramp'))).toBe(
      [
        '4 As',
        '0 O',
        '0 1 0 0 0 Xy',
        '0 J 0 j 1 w 10 M []0 d',
        '0 XR',
        '0 0 m',
        '0 100 100 100 100 0 C',
        '100 -20 L',
        '0 -20 L',
        '0 0 L',
        'Bb',
        '1 (Ramp) 0.2090622467 0 38.6598082541 0.3947425315 1 0 0 1 0 0 1 Bg',
        '35 28 73.6963697435 -92.1204621794 -14.8860040386 36.6075050483 Xm',
        'f',
        '0 BB',
        '',
      ].join('\r'),
    );
  });

  it('writes an open gradient-filled path ending in F, under the default name when it has none', () => {
    expect(render(ramped(curved(false)))).toBe(
      [
        '3 As',
        '0 O',
        '0 1 0 0 0 Xy',
        '0 J 0 j 1 w 10 M []0 d',
        '0 XR',
        '0 0 m',
        '0 100 100 100 100 0 C',
        '100 -20 L',
        'Bb',
        '1 (Unnamed gradient) 0.1112731806 0 38.6598082541 0.4435472615 1 0 0 1 0 0 1 Bg',
        '35 28 73.6963697435 -92.1204621794 -14.8860040386 36.6075050483 Xm',
        'F',
        '0 BB',
        '',
      ].join('\r'),
    );
  });

  // The same ramp the other way: −(180 − 38.6598082541) degrees, which the Gradient panel gives in (−180, 180].
  it('writes the angle of a ramp pointing down and to the left as a negative angle', () => {
    const reversed: PathItem = {
      kind: 'path',
      geometry: { subpaths: [curved(true)] },
      fill: {
        paint: {
          kind: 'gradient',
          gradient: {
            shape: { kind: 'linear', start: [47, 31], end: [12, 3] },
            stops: [
              { offset: 0, color: { kind: 'process', cmyk: [1, 0, 0, 0] } },
              { offset: 1, color: { kind: 'process', cmyk: [0, 0, 0, 1] } },
            ],
            name: 'Ramp',
          },
        },
      },
    };
    expect(render(reversed)).toContain(
      '\rBb\r1 (Ramp) 0.3961952218 0 -141.3401917459 0.3947425315 1 0 0 1 0 0 1 Bg\r-35 -28 -73.6963697435 92.1204621794 93.8103657049 -27.5129571311 Xm\rf\r0 BB\r',
    );
  });

  it('writes the name the document gives the gradient', () => {
    const item = ramped(curved(true));
    const paint = item.fill?.paint;
    const names = new Map(paint?.kind === 'gradient' ? [[paint.gradient, 'Unnamed gradient 2']] : []);
    expect(render(item, { gradientNames: names })).toContain('\rBb\r1 (Unnamed gradient 2) 0.2090622467 ');
  });
});
