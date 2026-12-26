import type { Item, Layer, PathItem, RasterItem, Subpath } from '../model/illustratorDocument.ts';

import { UnsupportedFeatureError } from '@pdfwright/core';
import { describe, expect, it } from 'vitest';

import { escapeXmlIdentifier } from '../syntax/nativeString.ts';

import { nameBasedUuid } from './nameBasedUuid.ts';
import { createNativeWriter } from './nativeWriter.ts';
import { writeLayer } from './writeLayer.ts';

const square: Subpath = {
  start: [0, 0],
  segments: [
    { kind: 'line', to: [2, 0] },
    { kind: 'line', to: [2, 2] },
    { kind: 'line', to: [0, 2] },
  ],
};
const path: PathItem = { kind: 'path', geometry: { subpaths: [square] }, fill: { paint: { kind: 'process', cmyk: [0, 0, 0, 1] } } };
const raster: RasterItem<Uint8Array> = {
  kind: 'raster',
  width: 1,
  height: 1,
  bounds: { x: 0, y: 0, width: 1, height: 1 },
  color: { space: 'cmyk', samples: new Uint8Array([1, 2, 3, 4]) },
  alpha: new Uint8Array([255]),
};

const render = (layer: Layer, index = 0, xmlIdentifier = escapeXmlIdentifier(layer.name)): string => {
  const writer = createNativeWriter();
  writeLayer(writer, layer, { index, xmlIdentifier });
  return new TextDecoder('latin1').decode(writer.finish());
};

describe('native layers', () => {
  it('refuses an item of a kind the model does not have rather than leaving it out', () => {
    // @ts-expect-error a caller without type checking can give a kind the model does not have
    const item: Item = { kind: 'mesh' };
    const write = () => render({ name: 'Layer', items: [item] });
    expect(write).toThrow(UnsupportedFeatureError);
    expect(write).toThrow(expect.objectContaining({ name: 'UnsupportedFeatureError', reason: undefined }));
  });

  it('sets transparency once per compound path or raster and resets it before clipping', () => {
    const transparency = { blendMode: 'Screen', opacity: 0.27, alphaIsShape: true } as const;
    const compound = { ...path, geometry: { subpaths: [square, square] }, transparency };
    const items: ReadonlyArray<Item> = [compound, { ...raster, transparency: { opacity: 0.6 } }];
    const lines = render({ name: 'Layer', items: [{ kind: 'clipGroup', clip: path.geometry, items }] }).split('\r');
    expect(lines.filter(line => line.endsWith(' Xy') || line === 'W')).toStrictEqual(['2 0.27 0 0 1 Xy', '0 0.6 0 0 0 Xy', '0 1 0 0 0 Xy', 'W']);
  });
  it('cycles through all five default layer colours before repeating', () => {
    const colours = ['79 128 255', '255 79 79', '79 255 79', '79 79 255', '255 79 255', '79 128 255'];
    expect(colours.map((_, index) => render({ name: 'A', items: [] }, index))).toStrictEqual(
      colours.map(
        (colour, index) =>
          `%AI5_BeginLayer\r1 1 1 1 0 0 1 ${String(index)} ${colour} 0 50 0 Lb\r(A) Ln\r0 AE\r%_/ArtDictionary :\r%_/XMLUID : (A) ; (AI10_ArtUID) ,\r%_;\r%_\r0 A\r0 Xw\rLB\r%AI5_EndLayer--\r`,
      ),
    );
  });

  // The identifier differs from the escaped name, as it does for a layer whose escaped name an earlier layer already uses.
  it('writes an empty layer with the XMLUID it is given', () => {
    expect(render({ name: 'Base 30%', items: [] }, 0, 'Base_30_x25__1_')).toBe(
      '%AI5_BeginLayer\r1 1 1 1 0 0 1 0 79 128 255 0 50 0 Lb\r(Base 30%) Ln\r0 AE\r%_/ArtDictionary :\r%_/XMLUID : (Base_30_x25__1_) ; (AI10_ArtUID) ,\r%_;\r%_\r0 A\r0 Xw\rLB\r%AI5_EndLayer--\r',
    );
  });

  it.each([
    ['the second default colour at index 1', { name: 'A', items: [] }, 1, '1 1 1 1 0 0 1 1 255 79 79 0 50 0 Lb'],
    ['the first default colour again at index 5', { name: 'A', items: [] }, 5, '1 1 1 1 0 0 1 5 79 128 255 0 50 0 Lb'],
    ['the layer’s own colour over the default', { name: 'A', color: [1, 2, 3], items: [] }, 0, '1 1 1 1 0 0 1 0 1 2 3 0 50 0 Lb'],
  ] as const)('writes %s', (_name, layer, index, expected) => {
    expect(render(layer, index)).toContain(`\r${expected}\r`);
  });

  it.each([
    ['a visible locked layer whose path is unlocked', { locked: true, items: [path] }, '1 1 0 1 0 0 1', '1 A\r0 Xw\r0 A\r4 As\r'],
    ['a visible locked layer whose path is locked', { locked: true, items: [{ ...path, locked: true }] }, '1 1 0 1 0 0 1', '1 A\r0 Xw\r4 As\r'],
    ['a hidden locked empty layer', { visible: false, locked: true, items: [] }, '0 1 0 1 0 0 0', '1 A\r1 Xw\r0 Xw\rLB\r'],
    ['a hidden unlocked empty layer', { visible: false, items: [] }, '0 1 1 1 0 0 0', '0 A\r1 Xw\r0 Xw\rLB\r'],
    ['a hidden locked layer whose path is unlocked', { visible: false, locked: true, items: [path] }, '0 1 0 1 0 0 0', '1 A\r1 Xw\r0 A\r0 Xw\r4 As\r'],
  ] as const)('writes the lock and visibility state of %s', (_name, state, flags, expected) => {
    const text = render({ name: 'A', ...state });
    expect(text).toContain(`\r${flags} 0 79 128 255 0 50 0 Lb\r`);
    expect(text).toContain(`%_;\r%_\r${expected}`);
  });

  // With the lock set, the third field is 0 while the fourth varies, so a printing flag written in the wrong field shows. A hidden layer's native copy always records it as printing.
  it.each([
    ['a shown printing layer', { printable: true }, '1 1 1 1 0 0 1'],
    ['a shown printing locked layer', { printable: true, locked: true }, '1 1 0 1 0 0 1'],
    ['a shown layer that does not print', { printable: false }, '1 1 1 0 0 0 1'],
    ['a shown locked layer that does not print', { printable: false, locked: true }, '1 1 0 0 0 0 1'],
    ['a hidden printing layer', { visible: false, printable: true }, '0 1 1 1 0 0 0'],
    ['a hidden printing locked layer', { visible: false, printable: true, locked: true }, '0 1 0 1 0 0 0'],
    ['a hidden layer that does not print', { visible: false, printable: false }, '0 1 1 1 0 0 0'],
    ['a hidden locked layer that does not print', { visible: false, printable: false, locked: true }, '0 1 0 1 0 0 0'],
  ] as const)('writes the layer state line of %s', (_name, state, flags) => {
    expect(render({ name: 'A', ...state, items: [] }).split('\r')[1]).toBe(`${flags} 0 79 128 255 0 50 0 Lb`);
  });

  it('writes the lock state before a locked group and resets it for an unlocked child', () => {
    expect(render({ name: 'A', items: [{ kind: 'group', locked: true, items: [path] }] })).toContain('\r0 A\r0 Xw\r1 A\r0 Ae\ru\r0 A\r4 As\r');
  });

  it.each([
    ['a fully transparent layer', 0, '0 Xw\r0 0 0 2 0 Xy\r0 0 Xd\r7 () XW\rLB\r'],
    ['a translucent layer', 0.5, '0 Xw\r0 0.5 0 2 0 Xy\r0 0 Xd\r7 () XW\rLB\r'],
    ['an explicitly opaque layer', 1, '0 Xw\rLB\r'],
  ] as const)('writes the opacity trailer of %s', (_name, opacity, expected) => {
    expect(render({ name: 'A', opacity, items: [] })).toContain(`\r${expected}%AI5_EndLayer--\r`);
  });

  it('selects even-odd again for a clip after a raster has selected nonzero', () => {
    const compound: PathItem = { ...path, geometry: { subpaths: [square, square], fillRule: 'evenodd' } };
    const clipped: Item = { kind: 'clipGroup', clip: { subpaths: [square], fillRule: 'evenodd' }, items: [raster] };
    // The compound path selects even-odd and the raster's state lines select nonzero, so the clip has to select even-odd once more.
    expect([...render({ name: 'A', items: [compound, clipped] }).matchAll(/\d XR/gu)].map(match => match[0])).toStrictEqual(['1 XR', '0 XR', '1 XR']);
  });

  it('identifies nested rasters with identical bytes by their item paths', () => {
    const text = render({ name: 'A', items: [{ kind: 'group', items: [raster, raster] }] });
    expect([...text.matchAll(/%_\(([0-9a-f-]{36})\) \/UnicodeString \(AI24 ImageRawDataUUID\) ,\r/gu)].map(match => match[1])).toStrictEqual([
      nameBasedUuid('raster-color', raster.color.samples ?? new Uint8Array(), '0/0/0'),
      nameBasedUuid('raster-color', raster.color.samples ?? new Uint8Array(), '0/0/1'),
    ]);
  });
});
