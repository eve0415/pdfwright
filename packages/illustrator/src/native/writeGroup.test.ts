import type { ClipGroup, Group, IllustratorDocument, Item, Layer, PathItem, RasterItem, Subpath } from '../model/illustratorDocument.ts';
import type { NativeWriter } from './nativeWriter.ts';
import type { FillRuleState } from './writePath.ts';

import { UnsupportedFeatureError, pdfDate } from '@pdfwright/core';
import { describe, expect, it } from 'vitest';

import { readNative } from '../read/readNative.ts';

import { createNativeWriter } from './nativeWriter.ts';
import { writeClipGroup, writeGroup } from './writeGroup.ts';
import { writeLayer } from './writeLayer.ts';
import { writeNative } from './writeNative.ts';
import { writePath } from './writePath.ts';

const decode = (bytes: Uint8Array): string => new TextDecoder().decode(bytes);
// Writes the path items a group hands it with the real path writer, so the output shows which items arrived and in what order.
const pathWriter =
  (writer: NativeWriter) =>
  (item: Item): void => {
    if (item.kind === 'path') {
      writePath(writer, item);
    }
  };
const paths = (...items: ReadonlyArray<PathItem>): string => {
  const writer = createNativeWriter();
  for (const item of items) {
    writePath(writer, item);
  }
  return decode(writer.finish());
};

const square: Subpath = {
  start: [0, 0],
  segments: [
    { kind: 'line', to: [2, 0] },
    { kind: 'line', to: [2, 2] },
    { kind: 'line', to: [0, 2] },
  ],
};
const path: PathItem = { kind: 'path', geometry: { subpaths: [square] }, fill: { paint: { kind: 'process', cmyk: [0, 0, 0, 1] } } };

const groupBytes = (group: Group): Uint8Array => {
  const writer = createNativeWriter();
  writeGroup(writer, group, { writeItem: pathWriter(writer) });
  return writer.finish();
};

describe('native groups', () => {
  it('writes the clipping path after its content', () => {
    const group: ClipGroup = { kind: 'clipGroup', clip: path.geometry, items: [path] };
    const writer = createNativeWriter();
    writeClipGroup(writer, group, {
      writeItem: () => {
        writePath(writer, path);
      },
      yOffset: -10,
    });
    const text = new TextDecoder().decode(writer.finish());
    expect(text).toMatch(/^0 Ae\rq\r/u);
    expect(text.indexOf('f\r')).toBeLessThan(text.indexOf('4 As\r0 -10 m\r'));
    expect(text).toMatch(/0 -10 L\rh\rW\rn\rQ\r9 \(\) XW\r$/u);
  });

  it('writes a clip of several subpaths as a compound path whose members each end with h W n', () => {
    const inner: Subpath = {
      start: [0.5, 0.5],
      segments: [
        { kind: 'line', to: [1.5, 0.5] },
        { kind: 'line', to: [1, 1.5] },
      ],
    };
    const group: ClipGroup = { kind: 'clipGroup', clip: { subpaths: [square, inner], fillRule: 'evenodd' }, items: [path] };
    const writer = createNativeWriter();
    writeClipGroup(writer, group, {
      writeItem: () => {
        writePath(writer, path);
      },
      yOffset: -10,
    });
    expect(new TextDecoder().decode(writer.finish())).toMatch(
      /f\r0 Ae\r\*u\r4 As\r1 XR\r0 -10 m\r2 -10 L\r2 -8 L\r0 -8 L\r0 -10 L\rh\rW\rn\r3 As\r0.5 -9.5 m\r1.5 -9.5 L\r1 -8.5 L\r0.5 -9.5 L\rh\rW\rn\r\*U\rQ\r9 \(\) XW\r$/u,
    );
  });

  it('ends an open clipping subpath with H W N and no closing line, beside a closed one ending with h W n', () => {
    const open: Subpath = { ...square, closed: false };
    const group: ClipGroup = { kind: 'clipGroup', clip: { subpaths: [open, square] }, items: [] };
    const writer = createNativeWriter();
    writeClipGroup(writer, group, { writeItem: pathWriter(writer) });
    expect(decode(writer.finish())).toBe(
      '0 Ae\rq\r0 Ae\r*u\r4 As\r0 0 m\r2 0 L\r2 2 L\r0 2 L\rH\rW\rN\r4 As\r0 0 m\r2 0 L\r2 2 L\r0 2 L\r0 0 L\rh\rW\rn\r*U\rQ\r9 () XW\r',
    );
  });

  it('writes XR on a clipping path only when its rule differs from the rule last selected in the layer', () => {
    const inner: ClipGroup = { kind: 'clipGroup', clip: { ...path.geometry, fillRule: 'evenodd' }, items: [path] };
    const outer: ClipGroup = { kind: 'clipGroup', clip: path.geometry, items: [inner] };
    const writer = createNativeWriter();
    writeLayer(writer, { name: 'Clips', items: [outer] }, { index: 0, xmlIdentifier: 'Clips' });
    // The painted path selects nonzero and the inner clip even-odd, so the outer clip has to select nonzero again.
    expect([...new TextDecoder().decode(writer.finish()).matchAll(/\d XR|h\rW/gu)].map(match => match[0])).toStrictEqual([
      '0 XR',
      '1 XR',
      'h\rW',
      '0 XR',
      'h\rW',
    ]);
    const plain = createNativeWriter();
    writeLayer(plain, { name: 'Clips', items: [{ ...outer, items: [path] }] }, { index: 0, xmlIdentifier: 'Clips' });
    expect([...new TextDecoder().decode(plain.finish()).matchAll(/\d XR|h\rW/gu)].map(match => match[0])).toStrictEqual(['0 XR', 'h\rW']);
  });

  it.each([
    ['an isolated translucent group', { opacity: 0.3, isolated: true }, '0 0.3 1 0 0 Xy\r0 0 Xd\r6 () XW\r'],
    ['a translucent group that is not isolated', { opacity: 0.5 }, '0 0.5 0 0 0 Xy\r0 0 Xd\r6 () XW\r'],
    ['an isolated opaque group', { opacity: 1, isolated: true }, '0 1 1 0 0 Xy\r0 0 Xd\r6 () XW\r'],
    ['a fully transparent group', { opacity: 0 }, '0 0 0 0 0 Xy\r0 0 Xd\r6 () XW\r'],
    ['an explicitly opaque group that is not isolated', { opacity: 1, isolated: false }, ''],
    ['a group with default transparency', {}, ''],
  ] as const)('writes the transparency trailer after U for %s', (_name, transparency, trailer) => {
    const group: Group = { kind: 'group', ...transparency, items: [path] };
    const writer = createNativeWriter();
    writeGroup(writer, group, { writeItem: pathWriter(writer) });
    expect(decode(writer.finish())).toBe(`0 Ae\ru\r${paths(path)}U\r${trailer}`);
  });

  // The native code of each blend mode whose code is known, written out rather than taken from the writer's table.
  it.each([
    ['Normal', '0'],
    ['Multiply', '1'],
    ['Screen', '2'],
    ['Overlay', '3'],
    ['ColorDodge', '6'],
    ['ColorBurn', '7'],
    ['Difference', '10'],
    ['Exclusion', '11'],
    ['Hue', '12'],
    ['Saturation', '13'],
    ['Color', '14'],
    ['Luminosity', '15'],
  ] as const)('writes the trailer of a group under %s with the code %s', (blendMode, code) => {
    const trailers = [
      { opacity: 0.4, isolated: true },
      { opacity: 0.4, isolated: false },
      { opacity: 1, isolated: false },
    ].map(transparency => {
      const writer = createNativeWriter();
      writeGroup(writer, { kind: 'group', ...transparency, blendMode, items: [path] }, { writeItem: pathWriter(writer) });
      return decode(writer.finish());
    });
    const trailer = (line: string): string => `0 Ae\ru\r${paths(path)}U\r${line}\r0 0 Xd\r6 () XW\r`;
    // At opacity 1 and not isolated only a mode other than Normal writes a trailer.
    expect(trailers).toStrictEqual([
      trailer(`${code} 0.4 1 0 0 Xy`),
      trailer(`${code} 0.4 0 0 0 Xy`),
      blendMode === 'Normal' ? `0 Ae\ru\r${paths(path)}U\r` : trailer(`${code} 1 0 0 0 Xy`),
    ]);
  });

  it('writes a group under Normal as it writes one with no blend mode', () => {
    for (const transparency of [{}, { opacity: 0.4 }, { isolated: true }]) {
      expect(groupBytes({ kind: 'group', ...transparency, blendMode: 'Normal', items: [path] })).toStrictEqual(
        groupBytes({ kind: 'group', ...transparency, items: [path] }),
      );
    }
  });

  it.each(['Darken', 'Lighten', 'HardLight', 'SoftLight'] as const)(
    'refuses a group under %s, whose native code is not confirmed, before writing a line',
    blendMode => {
      const writer = createNativeWriter();
      const write = (): void => {
        writeGroup(writer, { kind: 'group', blendMode, items: [path] }, { writeItem: pathWriter(writer) });
      };
      expect(write).toThrow(UnsupportedFeatureError);
      expect(write).toThrow(expect.objectContaining({ illustratorReason: 'illustrator-blend-mode' }));
      expect(writer.finish()).toStrictEqual(new Uint8Array());
    },
  );

  it('writes each item it holds in order before the clipping path or the group end', () => {
    const cyan: PathItem = { ...path, fill: { paint: { kind: 'process', cmyk: [1, 0, 0, 0] } } };
    const magenta: PathItem = { ...path, fill: { paint: { kind: 'process', cmyk: [0, 1, 0, 0] } } };
    const clipped = createNativeWriter();
    writeClipGroup(clipped, { kind: 'clipGroup', clip: path.geometry, items: [cyan, magenta] }, { writeItem: pathWriter(clipped) });
    expect(decode(clipped.finish())).toBe(`0 Ae\rq\r${paths(cyan, magenta)}4 As\r0 0 m\r2 0 L\r2 2 L\r0 2 L\r0 0 L\rh\rW\rn\rQ\r9 () XW\r`);
    const grouped = createNativeWriter();
    writeGroup(grouped, { kind: 'group', items: [cyan, magenta] }, { writeItem: pathWriter(grouped) });
    expect(decode(grouped.finish())).toBe(`0 Ae\ru\r${paths(cyan, magenta)}U\r`);
  });

  it.each([
    ['writes XR and selects nonzero after a layer state of even-odd', 'evenodd', '0 XR\r'],
    ['writes no XR after a layer state of nonzero', 'nonzero', ''],
  ] as const)('%s', (_name, before, xr) => {
    const state: FillRuleState = { value: before };
    const writer = createNativeWriter();
    writeClipGroup(writer, { kind: 'clipGroup', clip: path.geometry, items: [] }, { writeItem: pathWriter(writer), fillRuleState: state });
    expect(decode(writer.finish())).toBe(`0 Ae\rq\r4 As\r${xr}0 0 m\r2 0 L\r2 2 L\r0 2 L\r0 0 L\rh\rW\rn\rQ\r9 () XW\r`);
    expect(state.value).toBe('nonzero');
  });
});

// The lines that open and close layers, groups, clipping groups and compound paths, each anchor count, transparency line and fill rule line, and the W of each clipping path, in stream order.
const outline = (bytes: Uint8Array): Array<string> =>
  decode(bytes)
    .split('\r')
    .filter(line => /^(?:%AI5_BeginLayer|q|Q|u|U|\*u|\*U|W|\d+ As|\S+ \S+ \S+ \S+ \S+ Xy|\d XR)$/u.test(line));

describe('the transparency line before a clipping path', () => {
  const date = pdfDate({ year: 2026, month: 12, day: 21, hour: 9, minute: 0, second: 0, offset: 'Z' });
  const translucent: Group = { kind: 'group', opacity: 0.5, items: [path] };
  const clip = (items: ReadonlyArray<Item>): ClipGroup => ({ kind: 'clipGroup', clip: path.geometry, items });
  const inner: Subpath = {
    start: [0.5, 0.5],
    segments: [
      { kind: 'line', to: [1.5, 0.5] },
      { kind: 'line', to: [1, 1.5] },
    ],
  };
  const raster: RasterItem<Uint8Array> = {
    kind: 'raster',
    width: 1,
    height: 1,
    bounds: { x: 0, y: 0, width: 1, height: 1 },
    color: { space: 'cmyk', samples: Uint8Array.of(1, 2, 3, 4) },
    alpha: Uint8Array.of(255),
  };
  const written = (...layers: ReadonlyArray<Layer>): Uint8Array =>
    writeNative({ artboards: [{ width: 10, height: 10 }], layers: [...layers], lastModified: date } satisfies IllustratorDocument).bytes;
  const pathLines = ['4 As', '0 1 0 0 0 Xy', '0 XR'];
  const cases = [
    {
      name: 'a clipping group whose last item is a group at opacity',
      layers: [{ name: 'A', items: [clip([path, translucent])] }],
      lines: ['%AI5_BeginLayer', 'q', ...pathLines, 'u', ...pathLines, 'U', '0 0.5 0 0 0 Xy', '4 As', '0 1 0 0 0 Xy', 'W', 'Q'],
    },
    {
      name: 'an empty clipping group after a sibling group at opacity',
      layers: [{ name: 'B', items: [translucent, clip([])] }],
      lines: ['%AI5_BeginLayer', 'u', ...pathLines, 'U', '0 0.5 0 0 0 Xy', 'q', '4 As', '0 1 0 0 0 Xy', 'W', 'Q'],
    },
    {
      name: 'nested clipping groups, whose inner clipping path leaves the line neutral for the outer one',
      layers: [{ name: 'C', items: [clip([clip([translucent])])] }],
      lines: ['%AI5_BeginLayer', 'q', 'q', 'u', ...pathLines, 'U', '0 0.5 0 0 0 Xy', '4 As', '0 1 0 0 0 Xy', 'W', 'Q', '4 As', 'W', 'Q'],
    },
    {
      name: 'an empty clipping group first in a layer after a layer at opacity',
      layers: [
        { name: 'D1', opacity: 0.5, items: [path] },
        { name: 'D2', items: [clip([])] },
      ],
      lines: ['%AI5_BeginLayer', ...pathLines, '0 0.5 0 2 0 Xy', '%AI5_BeginLayer', 'q', '4 As', '0 1 0 0 0 Xy', '0 XR', 'W', 'Q'],
    },
    {
      name: 'a compound clipping path after a group at opacity',
      layers: [{ name: 'E', items: [{ kind: 'clipGroup', clip: { subpaths: [square, inner], fillRule: 'evenodd' }, items: [translucent] }] }],
      lines: ['%AI5_BeginLayer', 'q', 'u', ...pathLines, 'U', '0 0.5 0 0 0 Xy', '*u', '4 As', '0 1 0 0 0 Xy', '1 XR', 'W', '3 As', 'W', '*U', 'Q'],
    },
    {
      name: 'a clipping group whose last item is a neutral group holding a group at opacity',
      layers: [{ name: 'F', items: [clip([{ kind: 'group', items: [path, translucent] }])] }],
      lines: ['%AI5_BeginLayer', 'q', 'u', ...pathLines, 'u', ...pathLines, 'U', '0 0.5 0 0 0 Xy', 'U', '4 As', '0 1 0 0 0 Xy', 'W', 'Q'],
    },
    {
      name: 'a clipping group whose last item is an opaque group under Multiply',
      layers: [{ name: 'H', items: [clip([{ kind: 'group', blendMode: 'Multiply', items: [path] }])] }],
      lines: ['%AI5_BeginLayer', 'q', 'u', ...pathLines, 'U', '1 1 0 0 0 Xy', '4 As', '0 1 0 0 0 Xy', 'W', 'Q'],
    },
    {
      name: 'a clipping group whose last item is a path after a group at opacity',
      layers: [{ name: 'G', items: [clip([translucent, path])] }],
      lines: ['%AI5_BeginLayer', 'q', 'u', ...pathLines, 'U', '0 0.5 0 0 0 Xy', ...pathLines, '4 As', 'W', 'Q'],
    },
    {
      name: 'a clipping group whose last item is a raster after a group at opacity',
      layers: [{ name: 'I', items: [clip([translucent, raster])] }],
      lines: ['%AI5_BeginLayer', 'q', 'u', ...pathLines, 'U', '0 0.5 0 0 0 Xy', '0 1 0 0 0 Xy', '0 XR', '4 As', 'W', 'Q'],
    },
  ] satisfies ReadonlyArray<{ name: string; layers: ReadonlyArray<Layer>; lines: ReadonlyArray<string> }>;

  it.each(cases)('writes the neutral line inside the clipping path only where the last line written is not neutral: $name', ({ layers, lines }) => {
    expect(outline(written(...layers))).toStrictEqual(lines);
  });

  it.each(cases)('reads $name back under refuse and writes the same bytes again', ({ layers }) => {
    const bytes = written(...layers);
    const read = readNative(bytes, date, 'refuse');
    expect(read.skipped).toStrictEqual([]);
    expect(writeNative(read.document).bytes).toStrictEqual(bytes);
  });

  it("writes the line after the anchor count and before the clipping path's points", () => {
    expect(decode(written({ name: 'A', items: [clip([translucent])] }))).toContain(
      'U\r0 0.5 0 0 0 Xy\r0 0 Xd\r6 () XW\r4 As\r0 1 0 0 0 Xy\r0 0 m\r2 0 L\r2 2 L\r0 2 L\r0 0 L\rh\rW\rn\rQ\r9 () XW\r',
    );
  });
});
