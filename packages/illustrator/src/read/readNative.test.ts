import type { ClipGroup, FillRule, IllustratorDocument, Item, LinearGradient, Paint, PathItem, RasterItem, Subpath } from '../model/illustratorDocument.ts';
import type { NativeWorkLimits } from './nativeWork.ts';
import type { SkippedNativeKind } from './skippedNativeContent.ts';

import { ParseError, ResourceLimitError, UnsupportedFeatureError, pdfDate } from '@pdfwright/core';
import * as fc from 'fast-check';
import { describe, expect, it, vi } from 'vitest';

import { formatNativeNumber } from '../native/formatNativeNumber.ts';
import { writeNative } from '../native/writeNative.ts';
import { MATRIX_PLACEMENTS, cornerRaster } from '../testing/matrixRasters.ts';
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
import { normalizeModel } from '../testing/normalizeModel.ts';
import { writeIllustratorPdf } from '../writeIllustratorPdf.ts';

import { NativeWork } from './nativeWork.ts';
import { readNative } from './readNative.ts';

const date = pdfDate({ year: 2026, month: 9, day: 28, hour: 12, minute: 34, second: 56, offset: 'Z' });
const geometry = {
  subpaths: [
    {
      start: [0, 0],
      segments: [
        { kind: 'line', to: [10, 0] },
        { kind: 'line', to: [10, 10] },
        { kind: 'line', to: [0, 10] },
      ],
    },
  ],
} as const;
const [square] = geometry.subpaths;
const white = { name: 'White', alternate: { space: 'cmyk', components: [0.2, 0, 0, 0] } } as const;
const document: IllustratorDocument = {
  artboards: [{ width: 100, height: 70, name: 'Board' }],
  bleed: 3,
  layers: [
    { name: 'Hidden', visible: false, items: [] },
    {
      name: 'Design',
      opacity: 0.3,
      items: [
        { kind: 'path', geometry, fill: { paint: { kind: 'spot', spot: white, tint: 0.25 } } },
        { kind: 'path', geometry: { subpaths: [square, square] }, stroke: { paint: { kind: 'process', cmyk: [0, 0, 0, 1] }, width: 2 } },
        {
          kind: 'raster',
          width: 1,
          height: 1,
          bounds: { x: 5, y: 6, width: 7, height: 8 },
          color: { space: 'spot', spot: white },
          alpha: new Uint8Array([64]),
        },
        { kind: 'group', opacity: 0.5, items: [{ kind: 'path', geometry, fill: { paint: { kind: 'process', cmyk: [0, 0.5, 0, 0] } } }] },
        {
          kind: 'clipGroup',
          clip: geometry,
          items: [
            {
              kind: 'raster',
              width: 1,
              height: 1,
              bounds: { x: 1, y: 2, width: 3, height: 4 },
              color: { space: 'cmyk', samples: new Uint8Array([1, 2, 3, 4]) },
              alpha: new Uint8Array([128]),
            },
          ],
        },
      ],
    },
  ],
  lastModified: date,
  title: 'Round trip',
};
const encoder = new TextEncoder();
const nativeBytes = writeNative(document).bytes;
const shapedRaster = normalizeModel({
  ...document,
  layers: document.layers.map(layer => ({
    ...layer,
    items: layer.items.map(item =>
      item.kind === 'clipGroup' ? { ...item, items: item.items.map(child => ({ ...child, transparency: { alphaIsShape: true } })) } : item,
    ),
  })),
});

const HELD_ROOM = 1_000_000_000;

// Tells the most bytes held at once and what is held now, which the limits only bound.
class MeasuredWork extends NativeWork {
  peak = 0;

  constructor() {
    super({ maxProcessedBytes: Number.POSITIVE_INFINITY, maxHeldBytes: HELD_ROOM, stop: undefined });
  }

  get heldNow(): number {
    return HELD_ROOM - this.room().bytes;
  }

  override hold(bytes: number): void {
    super.hold(bytes);
    this.peak = Math.max(this.peak, this.heldNow);
  }
}

const heldBy = (bytes: Uint8Array): { readonly peak: number; readonly end: number } => {
  const work = new MeasuredWork();
  readNative(bytes, date, 'skip', work);
  return { peak: work.peak, end: work.heldNow };
};

const matchesAt = (bytes: Uint8Array, pattern: Uint8Array, start: number): boolean => pattern.every((byte, index) => bytes[start + index] === byte);

// The byte offset of the first occurrence of `needle`, searched in bytes because the raster planes are not UTF-8.
const offsetOf = (bytes: Uint8Array, needle: string): number => {
  const pattern = encoder.encode(needle);
  for (let start = 0; start + pattern.length <= bytes.length; start++) {
    if (matchesAt(bytes, pattern, start)) {
      return start;
    }
  }
  return -1;
};

// Replaces the first occurrence of a needle, failing when it is absent so that a fixture cannot silently stay valid.
const edited = (bytes: Uint8Array, needle: string, replacement: string | Uint8Array): Uint8Array => {
  const index = offsetOf(bytes, needle);
  if (index === -1) {
    throw new Error(`fixture bytes are missing ${JSON.stringify(needle)}`);
  }
  const inserted = typeof replacement === 'string' ? encoder.encode(replacement) : replacement;
  const output = new Uint8Array(bytes.length - encoder.encode(needle).length + inserted.length);
  output.set(bytes.subarray(0, index));
  output.set(inserted, index);
  output.set(bytes.subarray(index + encoder.encode(needle).length), index + inserted.length);
  return output;
};

// Moves the one artboard of native data this package wrote to the given edges, left, bottom, right and top, in its artboard array and its cropmarks alike.
const moved = (bytes: Uint8Array, edges: readonly [number, number, number, number]): Uint8Array => {
  const [left, bottom, right, top] = edges;
  return withArtboards(bytes, [artboardEntry({ left, bottom, right, top })], edges);
};

const planeRaster = (size: number): RasterItem => ({
  kind: 'raster',
  width: size,
  height: size,
  bounds: { x: 5, y: 6, width: 8, height: 2 },
  color: { space: 'spot', spot: white, samples: new Uint8Array(size * size).fill(7) },
  alpha: new Uint8Array(size * size).fill(9),
});
const planeNative = (size: number): Uint8Array =>
  writeNative({ artboards: [{ width: 100, height: 70 }], layers: [{ name: 'White', items: [planeRaster(size)] }], lastModified: date }).bytes;
// The reader inverts the planes of a kind 2 raster.
const asKindTwo = (bytes: Uint8Array): Uint8Array => edited(bytes, ' 3 Xh', ' 2 Xh');

const thrown = (action: () => void): Error | undefined => {
  try {
    action();
  } catch (error: unknown) {
    if (error instanceof Error) {
      return error;
    }
    throw error;
  }
  return undefined;
};

describe('native model reader', () => {
  it('recovers the artboard, layers, items and title from a synthesized native stream', () => {
    const read = readNative(writeNative(document).bytes, date);
    expect(read.document).toStrictEqual(normalizeModel(document));
    expect(read.header.get('%AI5_FileFormat')).toBe('14.0');
    expect(read.unknownBlocks).toStrictEqual([]);
  });

  it('reads negative zero as positive zero in layer and group opacity', () => {
    const zero = edited(edited(nativeBytes, '0 0.3 0 2 0 Xy', '0 0 0 2 0 Xy'), '0 0.5 0 0 0 Xy', '0 0 0 0 0 Xy');
    const negative = edited(edited(zero, '0 0 0 2 0 Xy', '0 -0 0 2 0 Xy'), '0 0 0 0 0 Xy', '0 -0 0 0 0 Xy');
    const read = readNative(negative, date);
    const layer = read.document.layers[1];
    const group = layer?.items[3];
    expect([Object.is(layer?.opacity, 0), Object.is(group?.kind === 'group' ? group.opacity : undefined, 0)]).toStrictEqual([true, true]);
    expect(read.document).toStrictEqual(readNative(zero, date).document);
    expect(read.skipped).toStrictEqual([]);
  });

  it('reads negative zero as positive zero in colour components and stroke style', () => {
    const body = [
      ...blackFill,
      '0 R',
      '-0 0.17 0.29 0.41 k',
      '0.13 -0 0.37 0.59 (Ochre) 0.25 X',
      '0 J 0 j -0 w 10 M [-0 2.5]-0 d',
      '3 4 m',
      '5 6 L',
      '7 9 L',
      'b',
    ];
    const result = readNative(savedNative([body], date), date);
    const path = result.document.layers[0]?.items[0];
    const fill = path?.kind === 'path' ? path.fill?.paint : undefined;
    const stroke = path?.kind === 'path' ? path.stroke : undefined;
    const spot = stroke?.paint.kind === 'spot' ? stroke.paint.spot.alternate : undefined;
    expect(
      [fill?.kind === 'process' && fill.cmyk[0], spot?.space === 'cmyk' && spot.components[1], stroke?.width, stroke?.dash?.array[0], stroke?.dash?.phase].map(
        value => Object.is(value, 0),
      ),
    ).toStrictEqual([true, true, true, true, true]);
    expect(result.document).toStrictEqual(readNative(savedNative([body.map(line => line.replaceAll('-0', '0'))], date), date).document);
    expect(result.skipped).toStrictEqual([]);
  });

  it('reads negative zero as positive zero in bleed', () => {
    const zero = edited(nativeBytes, '%_3 /Real (BleedTopValue) ,', '%_0 /Real (BleedTopValue) ,');
    const negative = edited(zero, '%_0 /Real (BleedTopValue) ,', '%_-0 /Real (BleedTopValue) ,');
    const result = readNative(negative, date);
    const { bleed } = result.document;
    expect(Object.is(typeof bleed === 'object' && 'top' in bleed ? bleed.top : undefined, 0)).toBe(true);
    expect(result.document).toStrictEqual(readNative(zero, date).document);
    expect(result.skipped).toStrictEqual([]);
  });

  it('reads negative zero as positive zero in layer colour', () => {
    const zero = writeNative({ ...document, layers: [{ name: 'Ink', color: [0, 83, 192], items: [] }] }).bytes;
    const negative = edited(zero, ' 0 83 192 0 50 0 Lb', ' -0 83 192 0 50 0 Lb');
    const result = readNative(negative, date);
    expect(Object.is(result.document.layers[0]?.color?.[0], 0)).toBe(true);
    expect(result.document).toStrictEqual(readNative(zero, date).document);
    expect(result.skipped).toStrictEqual([]);
  });

  it('reads no artboard name when the native data marks it as the default name', () => {
    const native = edited(nativeBytes, '%_0 /Bool (IsArtboardDefaultName) ,', '%_1 /Bool (IsArtboardDefaultName) ,');
    expect(readNative(native, date).document.artboards).toStrictEqual([{ x: 0, y: 0, width: 100, height: 70 }]);
  });

  it('reads an octal escape in a layer name as the character it codes', () => {
    // PostScript Language Reference, 3.2.2: \145 is the character with octal code 145, e.
    const native = edited(nativeBytes, '(Design) Ln', String.raw`(D\145sign) Ln`);
    expect(readNative(native, date).document.layers.map(layer => layer.name)).toStrictEqual(['Hidden', 'Design']);
  });

  // PostScript Language Reference, 3.2.2: inside a literal string a backslash before an end-of-line marker is dropped with it, so the name continues on the next line.
  it.each([
    { case: 'a layer name continued after a CR', needle: '(Design) Ln', replacement: '(Des\\\rign) Ln' },
    { case: 'a layer name continued after a CR and LF', needle: '(Design) Ln', replacement: '(Des\\\r\nign) Ln' },
    { case: 'a layer name continued after an LF', needle: '(Design) Ln', replacement: '(Des\\\nign) Ln' },
    { case: 'a spot name continued after a CR', needle: '(White) 0.75 x', replacement: '(Wh\\\rite) 0.75 x' },
    { case: 'a spot name continued after an LF', needle: '(White) 0.75 x', replacement: '(Wh\\\nite) 0.75 x' },
  ])('reads $case', ({ needle, replacement }) => {
    expect(readNative(edited(nativeBytes, needle, replacement), date).document).toStrictEqual(normalizeModel(document));
  });

  // The raw bytes of a name and the bytes its escapes code make one UTF-8 sequence, so é may be split between them.
  it.each([
    { case: 'a raw lead byte before an octal continuation byte', name: [...encoder.encode('(D'), 0xc3, ...encoder.encode(String.raw`\251sign) Ln`)] },
    { case: 'an octal lead byte before a raw continuation byte', name: [...encoder.encode(String.raw`(D\303`), 0xa9, ...encoder.encode('sign) Ln')] },
    { case: 'a raw lead byte before an escaped raw continuation byte', name: [...encoder.encode('(D'), 0xc3, 0x5c, 0xa9, ...encoder.encode('sign) Ln')] },
  ])('reads a layer name with $case', ({ name }) => {
    const native = edited(nativeBytes, '(Design) Ln', Uint8Array.from(name));
    expect(readNative(native, date).document.layers.map(layer => layer.name)).toStrictEqual(['Hidden', 'Désign']);
  });

  // A spot or artboard name is matched within its line, so a name whose escapes code a line or paragraph separator must still be matched as escapes; a separator split between raw and escaped bytes is written as escapes too.
  it.each([
    { case: 'octal escapes of a line separator', name: encoder.encode(String.raw`(Wh\342\200\250ite) 0.75 x`), expected: 'Wh\u2028ite' },
    {
      case: 'a raw lead byte before octal escapes of a line separator',
      name: Uint8Array.from([...encoder.encode('(Wh'), 0xe2, ...encoder.encode(String.raw`\200\250ite) 0.75 x`)]),
      expected: 'Wh\u2028ite',
    },
  ])('reads a spot name with $case', ({ name, expected }) => {
    const native = edited(nativeBytes, '(White) 0.75 x', name);
    expect(readNative(native, date).document.layers[1]?.items[0]).toMatchObject({ fill: { paint: { kind: 'spot', spot: { name: expected } } } });
  });

  // A backslash before a CR in a comment continues nothing, so the header still ends at %%EndComments.
  it('ends the header at %%EndComments after a comment whose last character is a backslash', () => {
    const native = edited(nativeBytes, '%%EndComments\r', '%%For: (x\\\r%%EndComments\r');
    const header = readNative(native, date).header;
    expect(header.get('%%For')).toBe('(x\\');
    expect([...header.keys()]).toStrictEqual([...readNative(nativeBytes, date).header.keys()]);
  });

  it('reads an artboard name with octal escapes of a paragraph separator', () => {
    const native = edited(nativeBytes, '%_(Board) /UnicodeString', String.raw`%_(Bo\342\200\251ard) /UnicodeString`);
    expect(readNative(native, date).document.artboards).toMatchObject([{ name: 'Bo\u2029ard' }]);
  });

  // The writer puts these separators in the name line as raw UTF-8, and only CR ends a native line.
  it.each([
    { case: 'a line separator', name: 'A\u2028B' },
    { case: 'a paragraph separator', name: 'A\u2029B' },
    { case: 'a next line (U+0085)', name: 'A\u0085B' },
  ])('reads back an artboard name with $case as the writer wrote it', ({ name }) => {
    const named: IllustratorDocument = { ...document, artboards: [{ width: 100, height: 70, name }] };
    expect(readNative(writeNative(named).bytes, date).document.artboards).toStrictEqual([{ x: 0, y: 0, width: 100, height: 70, name }]);
  });

  // A raw LF is no character of a name the writer writes, so a name line holding one is still refused.
  it('refuses an artboard name line with a raw line feed', () => {
    const native = edited(nativeBytes, '%_(Board) /UnicodeString', '%_(Bo\nard) /UnicodeString');
    expect(() => readNative(native, date)).toThrow(UnsupportedFeatureError);
    expect(() => readNative(native, date)).toThrow(/^unsupported native artboard line /u);
  });

  it('reports only the setup blocks it does not know', () => {
    const native = edited(
      edited(nativeBytes, '%%BeginSetup\r', '%%BeginSetup\r%AI9_BeginFoo\r%AI9_EndFoo\r'),
      '%%EndSetup\r',
      '%%EndSetup\r%AI9_BeginOutside\r%AI9_EndOutside\r',
    );
    expect(readNative(native, date).unknownBlocks).toStrictEqual(['%AI9_BeginFoo']);
  });

  it('recognises a clipping path of any length after the clipped items', () => {
    const count = 30_000;
    const segments = Array.from({ length: count }, (_, index) => {
      const angle = (2 * Math.PI * (index + 1)) / count;
      return { kind: 'line', to: [50 + 40 * Math.cos(angle), 35 + 30 * Math.sin(angle)] } as const;
    });
    const clipped: IllustratorDocument = {
      artboards: [{ width: 100, height: 70 }],
      layers: [
        {
          name: 'Clipped',
          items: [
            {
              kind: 'clipGroup',
              clip: { subpaths: [{ start: [90, 35], segments }] },
              items: [{ kind: 'path', geometry, fill: { paint: { kind: 'process', cmyk: [0, 0, 0, 1] } } }],
            },
          ],
        },
      ],
      lastModified: date,
    };
    const item = readNative(writeNative(clipped).bytes, date).document.layers[0]?.items[0];
    expect(item).toMatchObject({ kind: 'clipGroup', items: [{ kind: 'path' }] });
    expect(item).toHaveProperty('clip.subpaths.0.segments.length', count);
  });

  // A compound path is one path in the model, so its *u adds no level.
  it.each([
    { case: 'one subpath', subpaths: [square] },
    { case: 'two subpaths, written as a compound path', subpaths: [square, square] },
  ])('reads groups and clipping groups nested as deep as the writer allows around a path of $case', ({ subpaths }) => {
    let item: Item = { kind: 'path', geometry: { subpaths }, fill: { paint: { kind: 'process', cmyk: [0, 0, 0, 1] } } };
    for (let level = 0; level < 128; level += 2) {
      item = { kind: 'group', items: [{ kind: 'clipGroup', clip: geometry, items: [item] }] };
    }
    const nested: IllustratorDocument = { artboards: [{ width: 100, height: 70 }], layers: [{ name: 'Nested', items: [item] }], lastModified: date };
    const read = readNative(writeNative(nested).bytes, date).document.layers[0]?.items[0];
    expect(read).toHaveProperty(`${'items.0.'.repeat(127)}kind`, 'clipGroup');
    expect(read).toHaveProperty(`${'items.0.'.repeat(128)}kind`, 'path');
  });

  it.each([129, 200_000])('rejects groups nested %i deep with ResourceLimitError', depth => {
    const empty: IllustratorDocument = { artboards: [{ width: 100, height: 70 }], layers: [{ name: 'Nested', items: [] }], lastModified: date };
    const text = new TextDecoder().decode(writeNative(empty).bytes);
    expect(text).toContain('0 Xw\rLB\r');
    const nested = text.replace('0 Xw\rLB\r', `0 Xw\r${'0 Ae\ru\r'.repeat(depth)}${'U\r'.repeat(depth)}LB\r`);
    expect(() => readNative(new TextEncoder().encode(nested), date)).toThrow(ResourceLimitError);
    expect(() => readNative(new TextEncoder().encode(nested), date)).toThrow(expect.objectContaining({ illustratorReason: 'native-group-depth' }));
  });
});

// Each row edits the native copy of `document`, which the first test reads back whole, in one place; `at` is the text whose offset the error names.
const designLb = '1 1 1 1 0 0 1 1 255 79 79 0 50 0 Lb';
const unsupportedRows = [
  { name: 'cropmarks with five values', needle: '%AI3_Cropmarks: 0 0 100 70', replacement: '%AI3_Cropmarks: 0 0 100 70 5', at: '%AI3_Cropmarks' },
  { name: 'cropmarks whose right edge is 0', needle: '%AI3_Cropmarks: 0 0 100 70', replacement: '%AI3_Cropmarks: 0 0 0 70', at: '%AI3_Cropmarks' },
  {
    name: 'cropmarks whose right edge equals the left',
    needle: '%AI3_Cropmarks: 0 0 100 70',
    replacement: '%AI3_Cropmarks: 100 0 100 70',
    at: '%AI3_Cropmarks',
  },
  {
    name: 'cropmarks whose width rounds to 0',
    needle: '%AI3_Cropmarks: 0 0 100 70',
    replacement: '%AI3_Cropmarks: 0.1 0 0.10000000001 70',
    at: '%AI3_Cropmarks',
  },
  { name: 'cropmarks whose bottom and top are both 0', needle: '%AI3_Cropmarks: 0 0 100 70', replacement: '%AI3_Cropmarks: 0 0 100 0', at: '%AI3_Cropmarks' },
  { name: 'a layer state whose second field is not 1', needle: designLb, replacement: '1 0 1 1 0 0 1 1 255 79 79 0 50 0 Lb', at: '1 0 1 1 0 0 1 1' },
  { name: 'a layer state whose fourth field is neither 0 nor 1', needle: designLb, replacement: '1 1 1 2 0 0 1 1 255 79 79 0 50 0 Lb', at: '1 1 1 2 0 0 1 1' },
  { name: 'a layer state whose thirteenth field is not 50', needle: designLb, replacement: '1 1 1 1 0 0 1 1 255 79 79 0 49 0 Lb', at: '1 1 1 1 0 0 1 1' },
  { name: 'a layer state with a sixteenth field', needle: designLb, replacement: `${designLb} 0`, at: '1 1 1 1 0 0 1 1' },
  { name: 'an unknown group opener', needle: '0 Ae\ru\r', replacement: '0 Ae\rv\r', at: 'v\r4 As' },
  { name: 'compound path members that end with different operators', needle: '0 0 L\rs\r*U', replacement: '0 0 L\rb\r*U', at: 'b\r*U' },
  { name: 'a compound path with no members', needle: '0 Ae\r*u\r', replacement: '0 Ae\r*u\r*U\r0 Ae\r*u\r', at: '*U\r0 Ae\r*u' },
  { name: 'a filled path with no fill paint', needle: '0.2 0 0 0 (White) 0.75 x\r', replacement: '', at: 'f\r0 Ae\r*u' },
  { name: 'a spot raster under a process fill', needle: '0 O\r0.2 0 0 0 (White) 0 x\r', replacement: '0 O\r0 0 0 1 k\r', at: 'F\r%_/ArtDictionary' },
  // An escaped backslash leaves nothing to continue the name, so the CR after it ends the line.
  { name: 'a layer name split by a CR after an escaped backslash', needle: '(Design) Ln', replacement: '(Des\\\\\rign) Ln', at: '(Des\\\\\rign' },
] as const;

const parseRows = [
  { name: 'a layer without its end marker', needle: '%AI5_EndLayer--\r%%PageTrailer', replacement: '%%PageTrailer', at: `%AI5_BeginLayer\r${designLb}` },
  { name: 'a coordinate that is not a number', needle: '10 0 L', replacement: '1O 0 L', at: '1O 0 L' },
  { name: 'a hexadecimal coordinate', needle: '10 0 L', replacement: '0x10 0 L', at: '0x10 0 L' },
  { name: 'a binary CMYK component', needle: '0 0.5 0 0 k', replacement: '0 0b1 0 0 k', at: '0 0b1 0 0 k' },
  // The value on each side of the range the model allows, close enough that a binary comparison with 0 or 1 alone would let some of them through.
  { name: 'a layer opacity above 1', needle: '0 0.3 0 2 0 Xy', replacement: '0 1.00000000000000001 0 2 0 Xy', at: '0 1.00000000000000001 0 2 0 Xy' },
  { name: 'a layer opacity below 0', needle: '0 0.3 0 2 0 Xy', replacement: '0 -1e-400 0 2 0 Xy', at: '0 -1e-400 0 2 0 Xy' },
  { name: 'a group opacity above 1', needle: '0 0.5 0 0 0 Xy', replacement: '0 1.0000000001 0 0 0 Xy', at: '0 1.0000000001 0 0 0 Xy' },
  { name: 'a group opacity below 0', needle: '0 0.5 0 0 0 Xy', replacement: '0 -3 0 0 0 Xy', at: '0 -3 0 0 0 Xy' },
  { name: 'a CMYK component above 1', needle: '0 0.5 0 0 k', replacement: '0 9 0 0 k', at: '0 9 0 0 k' },
  { name: 'a CMYK component below 0', needle: '0 0.5 0 0 k', replacement: '0 0.5 0 -1e-400 k', at: '0 0.5 0 -1e-400 k' },
  {
    name: 'a spot alternate component above 1',
    needle: '0.2 0 0 0 (White) 0.75 x',
    replacement: '3.403e38 0 0 0 (White) 0.75 x',
    at: '3.403e38 0 0 0 (White)',
  },
  { name: 'a spot tint operand above 1', needle: '(White) 0.75 x', replacement: '(White) 7 x', at: '0.2 0 0 0 (White) 7 x' },
  { name: 'a spot tint operand below 0', needle: '(White) 0.75 x', replacement: '(White) -0.0000000001 x', at: '0.2 0 0 0 (White) -0.0000000001 x' },
  { name: 'a negative stroke width', needle: '0 J 0 j 2 w', replacement: '0 J 0 j -1e-400 w', at: '0 J 0 j -1e-400 w' },
  { name: 'a negative bleed', needle: '%_3 /Real (BleedTopValue) ,', replacement: '%_-3 /Real (BleedTopValue) ,', at: '%_-3 /Real (BleedTopValue) ,' },
  { name: 'a layer name whose closing parenthesis is escaped', needle: '(Design) Ln', replacement: String.raw`(Design\) Ln`, at: String.raw`(Design\) Ln` },
] as const;

describe('layer printing', () => {
  const hiddenLb = '0 1 1 1 0 0 0 0 79 128 255 0 50 0 Lb';
  const normalized = normalizeModel(document);
  const withPrinting = (hidden: boolean, design: boolean): IllustratorDocument<Uint8Array> => ({
    ...normalized,
    layers: normalized.layers.map((layer, index) => ({ ...layer, printable: index === 0 ? hidden : design })),
  });

  it.each([
    { case: 'a shown layer whose fourth field is 1', needle: designLb, replacement: designLb, expected: withPrinting(true, true) },
    {
      case: 'a shown layer whose fourth field is 0',
      needle: designLb,
      replacement: '1 1 1 0 0 0 1 1 255 79 79 0 50 0 Lb',
      expected: withPrinting(true, false),
    },
    // A file from another writer may mark a hidden layer as not printing, which this writer never does.
    {
      case: 'a hidden layer whose fourth field is 0',
      needle: hiddenLb,
      replacement: '0 1 1 0 0 0 0 0 79 128 255 0 50 0 Lb',
      expected: withPrinting(false, true),
    },
  ])('reads $case', ({ needle, replacement, expected }) => {
    const read = readNative(edited(nativeBytes, needle, replacement), date, 'refuse');
    expect(read.document).toStrictEqual(expected);
    expect(read.skipped).toStrictEqual([]);
  });

  it('reads back whether each layer prints, keeping a hidden layer printing', () => {
    const states = [
      { name: 'Shown printing', printable: true },
      { name: 'Shown not printing', printable: false, locked: true },
      { name: 'Hidden printing', visible: false, printable: true },
      { name: 'Hidden not printing', visible: false, printable: false },
    ] as const;
    const model: IllustratorDocument = { ...document, layers: states.map(state => ({ ...state, items: [] })) };
    const read = readNative(writeNative(model).bytes, date, 'refuse');
    // A hidden layer's native copy always records it as printing, so the last layer reads back printing.
    expect(read.document.layers.map(layer => [layer.name, layer.visible, layer.printable])).toStrictEqual([
      ['Shown printing', true, true],
      ['Shown not printing', true, false],
      ['Hidden printing', false, true],
      ['Hidden not printing', false, true],
    ]);
    expect(read.document).toStrictEqual(normalizeModel(model));
  });
});

describe('native grammar refusals', () => {
  it.each(unsupportedRows)('refuses $name with UnsupportedFeatureError at its line', ({ needle, replacement, at }) => {
    const text = edited(nativeBytes, needle, replacement);
    const error = thrown(() => readNative(text, date));
    expect(error).toBeInstanceOf(UnsupportedFeatureError);
    expect(error).toHaveProperty('message', expect.stringMatching(new RegExp(String.raw`native byte ${String(offsetOf(text, at))}\b`, 'u')));
  });

  it.each(parseRows)('refuses $name with ParseError at its line', ({ needle, replacement, at }) => {
    const text = edited(nativeBytes, needle, replacement);
    const error = thrown(() => readNative(text, date));
    expect(error).toBeInstanceOf(ParseError);
    expect(error).toMatchObject({ offset: offsetOf(text, at) });
  });

  // The token alone is 40 times what a message may hold, so a message that quoted it whole would show.
  const long = '0'.repeat(9999);
  it.each([
    { quoting: 'a line', needle: '10 0 L', replacement: `10 0 ${long}`, message: `unsupported native path operator 10 0 ${long}` },
    { quoting: 'a coordinate', needle: '10 0 L', replacement: `10 0x${long} L`, message: `expected a native number, got 0x${long}` },
    { quoting: 'a cap style', needle: '0 J 0 j 2 w', replacement: `0x${long} J 0 j 2 w`, message: `expected a finite native decimal number, got 0x${long}` },
    { quoting: 'a refused transparency', needle: '0 0.5 0 0 0 Xy', replacement: `0 ${long} 3 0 0 Xy`, message: `native group transparency 0 ${long}` },
  ])('cuts the message of a refusal quoting $quoting to 240 characters before its offset', ({ needle, replacement, message }) => {
    const text = edited(nativeBytes, needle, replacement);
    const error = thrown(() => readNative(text, date, 'refuse'));
    expect(error?.message.replace(/ at native byte \d+$/u, '')).toBe(`${message.slice(0, 239)}…`);
  });

  it.each([
    {
      where: 'after the last layer',
      needle: '%AI5_EndLayer--\r%%PageTrailer',
      replacement: '%AI5_EndLayer--\r0 0 0 1 k\r0 0 m\r10 0 L\r10 10 L\rf\r%%PageTrailer',
      at: '0 0 0 1 k\r0 0 m',
    },
    { where: 'before the first layer', needle: '%%EndSetup\r', replacement: '%%EndSetup\rf\r', at: 'f\r%AI5_BeginLayer' },
    { where: 'between two layers', needle: '%AI5_EndLayer--\r%AI5_BeginLayer', replacement: '%AI5_EndLayer--\rf\r%AI5_BeginLayer', at: 'f\r%AI5_BeginLayer' },
  ])('refuses a line outside every layer $where', ({ needle, replacement, at }) => {
    const bytes = edited(nativeBytes, needle, replacement);
    const error = thrown(() => readNative(bytes, date));
    expect(error).toBeInstanceOf(UnsupportedFeatureError);
    expect(error).toMatchObject({ name: 'UnsupportedFeatureError', reason: undefined });
    expect(error).toHaveProperty('message', expect.stringMatching(atOffset(offsetOf(bytes, at))));
  });

  it.each([
    { case: 'without %%EndSetup', needle: '%%EndSetup\r', replacement: 'placeholderUnknown\r' },
    { case: 'with %%EndSetup after its first layer', needle: '%%EndSetup\r', replacement: '' },
  ])('refuses native data $case', ({ needle, replacement }) => {
    const once = edited(nativeBytes, needle, replacement);
    const bytes = replacement === '' ? edited(once, '%AI5_EndLayer--\r', '%AI5_EndLayer--\r%%EndSetup\r') : once;
    const error = thrown(() => readNative(bytes, date));
    expect(error).toBeInstanceOf(UnsupportedFeatureError);
    expect(error).toMatchObject({ name: 'UnsupportedFeatureError', reason: undefined });
    expect(error).toHaveProperty('message', expect.stringMatching(atOffset(offsetOf(bytes, '%AI5_BeginLayer'))));
  });

  it('refuses native data without %AI3_Cropmarks', () => {
    const text = edited(nativeBytes, '%AI3_Cropmarks: 0 0 100 70\r', '');
    expect(() => readNative(text, date)).toThrow(UnsupportedFeatureError);
  });

  // The two refusals below share their class and offset with the general unknown-operator and no-paint refusals, so the message is what tells them apart.
  it('refuses a layer inside a layer as a sublayer', () => {
    const text = edited(nativeBytes, '0 Xw\r4 As\r', '0 Xw\r%AI5_BeginLayer\r4 As\r');
    const error = thrown(() => readNative(text, date));
    expect(error).toBeInstanceOf(UnsupportedFeatureError);
    expect(error).toHaveProperty('message', expect.stringMatching(/sublayer/u));
    expect(error).toHaveProperty(
      'message',
      expect.stringMatching(new RegExp(String.raw`native byte ${String(offsetOf(text, '%AI5_BeginLayer\r4 As'))}\b`, 'u')),
    );
  });

  it('refuses a path operator it does not know by name', () => {
    const text = edited(nativeBytes, 'f\r0 Ae\r*u', 'Z\r0 Ae\r*u');
    const error = thrown(() => readNative(text, date));
    expect(error).toBeInstanceOf(UnsupportedFeatureError);
    expect(error).toHaveProperty('message', expect.stringMatching(/operator Z\b/u));
  });

  describe('top-left coordinate range', () => {
    // A top-left copy stores y minus the 70 pt artboard height, so the reader adds 70 back and refuses a sum of 1e15 or more, which native numbers cannot hold.
    const topLeftBytes = writeNative(document, { nativeOrigin: 'artboard-top-left' }).bytes;

    it('refuses a native y that restores to 1e15', () => {
      const text = edited(topLeftBytes, '\r0 -70 m\r', '\r0 999999999999930 m\r');
      const error = thrown(() => readNative(text, date));
      expect(error).toBeInstanceOf(ParseError);
      expect(error).toMatchObject({ offset: offsetOf(text, '0 999999999999930 m') });
    });

    it('reads a native y that restores to one below 1e15', () => {
      const text = edited(topLeftBytes, '\r0 -70 m\r', '\r0 999999999999929 m\r');
      expect(readNative(text, date).document.layers[1]?.items[0]).toHaveProperty('geometry.subpaths.0.start', [0, 999_999_999_999_999]);
    });
  });
});

describe('artboards, line ends and rasters as Illustrator saves them', () => {
  const black = { kind: 'process', cmyk: [0, 0, 0, 1] } as const;
  const savedPath: PathItem = {
    kind: 'path',
    geometry: {
      subpaths: [
        {
          start: [2, 3],
          segments: [
            { kind: 'line', to: [12, 3] },
            { kind: 'line', to: [12, 9] },
          ],
        },
      ],
    },
    fill: { paint: black },
  };
  // Alpha 9 is a tab, so the raster planes stay ASCII and the fixtures can edit them as text.
  const savedRaster: RasterItem = {
    kind: 'raster',
    width: 1,
    height: 1,
    bounds: { x: 5, y: 6, width: 7, height: 8 },
    color: { space: 'cmyk', samples: Uint8Array.of(1, 2, 3, 4) },
    alpha: Uint8Array.of(9),
  };
  const saved: IllustratorDocument = {
    artboards: [{ width: 100, height: 70 }],
    layers: [{ name: 'Art', items: [savedPath, savedRaster] }],
    lastModified: date,
  };
  const savedBytes = writeNative(saved).bytes;

  // Left −30.25 and bottom 15.5 differ in sign and size, so adding instead of subtracting either corner, or taking one axis's corner for the other, moves every point.
  it('reads coordinates from the lower-left corner of an artboard away from the native origin', () => {
    const read = readNative(moved(savedBytes, [-30.25, 15.5, 69.75, 85.5]), date);
    const shiftedPath: Item = {
      kind: 'path',
      geometry: {
        subpaths: [
          {
            start: [32.25, -12.5],
            segments: [
              { kind: 'line', to: [42.25, -12.5] },
              { kind: 'line', to: [42.25, -6.5] },
            ],
          },
        ],
      },
      fill: { paint: black },
    };
    const shiftedRaster: Item = { ...savedRaster, bounds: { x: 35.25, y: -9.5, width: 7, height: 8 } };
    expect(read.document).toStrictEqual(normalizeModel({ ...saved, layers: [{ name: 'Art', items: [shiftedPath, shiftedRaster] }] }));
    expect(read.nativeOrigin).toBeUndefined();
  });

  // 0.3 − 0.1 and 100.1 − 0.1 are not exact in binary floating point, so a reader that does not round the restored value reads 0.19999999999999998 and 99.99999999999999.
  it('rounds coordinates restored from an artboard away from the native origin to native precision', () => {
    const text = edited(moved(savedBytes, [0.1, 0.1, 100.1, 70.1]), '\r2 3 m\r', '\r0.3 0.3 m\r');
    const read = readNative(text, date).document;
    expect(read.artboards).toStrictEqual([{ x: 0, y: 0, width: 100, height: 70 }]);
    expect(read.layers[0]?.items[0]).toHaveProperty('geometry.subpaths.0.start', [0.2, 0.2]);
  });

  // Illustrator writes more than ten fractional digits, which the writer cannot keep, so a coordinate on an axis whose corner is 0 is rounded too and reads the same after it is written again.
  it('rounds native coordinates to native precision on an axis whose corner is 0', () => {
    const text = edited(savedBytes, '\r2 3 m\r', '\r2.00000000001 3.00000000004 m\r');
    expect(readNative(text, date).document.layers[0]?.items[0]).toHaveProperty('geometry.subpaths.0.start', [2, 3]);
  });

  describe('restored x range', () => {
    // The artboard's left edge is −1, so the reader adds 1 to every native x and refuses a sum of 1e15 or more, which native numbers cannot hold.
    const leftShifted = moved(savedBytes, [-1, 0, 99, 70]);

    it('refuses a native x that restores to 1e15', () => {
      const text = edited(leftShifted, '\r2 3 m\r', '\r999999999999999 3 m\r');
      const error = thrown(() => readNative(text, date));
      expect(error).toBeInstanceOf(ParseError);
      expect(error).toMatchObject({ offset: offsetOf(text, '999999999999999 3 m') });
    });

    it('reads a native x that restores to one below 1e15', () => {
      const text = edited(leftShifted, '\r2 3 m\r', '\r999999999999998 3 m\r');
      expect(readNative(text, date).document.layers[0]?.items[0]).toHaveProperty('geometry.subpaths.0.start', [999_999_999_999_999, 3]);
    });
  });

  // One line keeps a bare CR, as some lines in files saved on Windows do; the raster count grows by the LF after its CR.
  it('reads native data with CR LF line ends as it reads the same data with CR', () => {
    const crLf = new TextDecoder()
      .decode(savedBytes)
      .replaceAll('\r', '\r\n')
      .replace('%%EndComments\r\n', '%%EndComments\r')
      .replace('%%BeginData: 7\r', '%%BeginData: 8\r');
    const read = readNative(encoder.encode(crLf), date);
    expect(read.document).toStrictEqual(normalizeModel(saved));
    expect(read.header).toStrictEqual(readNative(savedBytes, date).header);
  });

  const opaque = edited(
    edited(savedBytes, '8 4 1 18 1 0 4 4 0 0', '8 4 0 2 1 0 4 4 0 0'),
    '\u0001\u0002\u0003\u0004\t%%EndData',
    '\u0001\u0002\u0003\u0004%%EndData',
  );

  it('keeps the next raster or path transparency separate from a group without a trailer', () => {
    const transparency = { opacity: 0.62, blendMode: 'Hue' } as const;
    const group = { kind: 'group', items: [savedPath] } as const;
    const model = { ...saved, layers: [{ name: 'Art', items: [group, { ...savedRaster, transparency }, group, { ...savedPath, transparency }] }] };
    expect(readNative(writeNative(model).bytes, date, 'refuse').document).toStrictEqual(normalizeModel(model));
  });

  it('reads a raster without an alpha plane as opaque', () => {
    const { alpha, ...bare } = savedRaster;
    expect(alpha).toStrictEqual(Uint8Array.of(9));
    const expected: IllustratorDocument = { ...saved, layers: [{ name: 'Art', items: [savedPath, bare] }] };
    expect(readNative(opaque, date).document).toStrictEqual(normalizeModel(expected));
  });

  // The four colour bytes would serve a raster four pixels wide, so only the size line, which still says one pixel, shows the placement is wrong.
  it.each([
    { case: 'with an alpha plane', bytes: savedBytes },
    { case: 'without an alpha plane', bytes: opaque },
  ])('refuses a raster $case whose placement size differs from its size line', ({ bytes }) => {
    const error = thrown(() => readNative(edited(bytes, '] 1 1 0 Xh', '] 4 1 0 Xh'), date));
    expect(error).toBeInstanceOf(UnsupportedFeatureError);
    expect(error).toMatchObject({ illustratorReason: 'native-raster-format' });
  });

  // Two pixels of CMYK take eight colour bytes; the data holds four.
  it('refuses a raster whose colour plane is not four bytes for each pixel', () => {
    const twoWide = edited(edited(opaque, '] 1 1 0 Xh', '] 2 1 0 Xh'), '] 0 0 1 1 1 1 8 4', '] 0 0 2 1 2 1 8 4');
    const error = thrown(() => readNative(twoWide, date));
    expect(error).toBeInstanceOf(ParseError);
    expect(error).toMatchObject({ offset: offsetOf(twoWide, 'XI\n') });
  });

  // An entry the array holds is an artboard whatever else it holds, and a key it does not read, such as a second ArtboardUUID, changes nothing.
  it('reads a second artboard dictionary in the array, and ignores a repeated key it does not read', () => {
    const second = edited(
      savedBytes,
      '%_; (ArtboardArray) ,\r',
      '%_/Dictionary :\r%_150 70 /RealPointRelToROrigin\r%_ (PositionPoint1) ,\r%_200 30 /RealPointRelToROrigin\r%_ (PositionPoint2) ,\r%_1 /Bool (IsArtboardDefaultName) ,\r%_(x) /String (ArtboardUUID) ,\r%_(y) /String (ArtboardUUID) ,\r%_; ,\r%_; (ArtboardArray) ,\r',
    );
    expect(readNative(second, date).document.artboards).toStrictEqual([
      { x: 0, y: 0, width: 100, height: 70 },
      { x: 150, y: 30, width: 50, height: 40 },
    ]);
  });

  // Artboards are counted in the document data only, so header text that spells an artboard key counts none.
  it('reads one artboard when the creator comment spells an ArtboardUUID entry', () => {
    expect(readNative(writeNative(saved, { creator: '/String (ArtboardUUID) ,' }).bytes, date).document).toStrictEqual(normalizeModel(saved));
  });

  it.each(['0 1 0 1 0 Xy', '0 1 1 0 0 Xy', '0 1 0 0 2 Xy'])('skips a path whose transparency line is %s as object transparency', line => {
    const text = edited(savedBytes, '\r0 1 0 0 0 Xy\r', `\r${line}\r`);
    const read = readNative(text, date);
    expect(read.document).toStrictEqual(normalizeModel({ ...saved, layers: [{ name: 'Art', items: [savedRaster] }] }));
    expect(read.skipped).toStrictEqual([{ kind: 'object-transparency', count: 1, firstOffset: offsetOf(text, '3 As') }]);
    const error = thrown(() => readNative(text, date, 'refuse'));
    expect(error).toBeInstanceOf(UnsupportedFeatureError);
    expect(error).toMatchObject({ illustratorReason: 'native-object-transparency' });
    expect(error).toHaveProperty('message', expect.stringMatching(new RegExp(String.raw`native byte ${String(offsetOf(text, '3 As'))}\b`, 'u')));
  });

  describe('properties', () => {
    // Coordinates and corners with up to 14 fractional digits cover values the writer could write and values only Illustrator writes; the exact decimal formatting the writer uses is the independent result.
    const decimal = fc
      .tuple(fc.integer({ min: -999_999_999_999, max: 999_999_999_999 }), fc.integer({ min: 0, max: 14 }))
      .map(([digits, places]) => (digits / 10 ** places).toFixed(places));

    it('reads every restored coordinate as the writer formats it', async () => {
      await fc.assert(
        fc.property(decimal, decimal, (x, left) => {
          const corner = Number(left);
          const text = edited(moved(savedBytes, [corner, 0, corner + 100, 70]), '\r2 3 m\r', `\r${x} 3 m\r`);
          expect(readNative(text, date).document.layers[0]?.items[0]).toHaveProperty('geometry.subpaths.0.start', [
            Number(formatNativeNumber(Number(x) - corner)),
            3,
          ]);
        }),
      );
    });
  });
});

type Points = ReadonlyArray<readonly [number, number]>;
const black = { kind: 'process', cmyk: [0, 0, 0, 1] } as const;
// The stroke style the reader gives a stroke painted under 0 J 0 j 10 M []0 d, which is also the model's default.
const solidStyle = { cap: 'butt', join: 'miter', miterLimit: 10, dash: { array: [], phase: 0 } } as const;
const magenta = { kind: 'process', cmyk: [0, 1, 0, 0] } as const;
// Each outline has its own coordinates, so a needle naming one of its points finds only that outline.
const outline = (x: number): Points => [
  [x, 10],
  [x + 20, 10],
  [x + 20, 30],
  [x, 10],
];
const [first, second, third, fourth] = [outline(1), outline(2), outline(3), outline(4)];
const subpathOf = (points: Points): Subpath => {
  const [start = [0, 0], ...rest] = points;
  return { start, segments: rest.map(to => ({ kind: 'line', to, anchor: 'corner' })), closed: true };
};
const openSubpathOf = (points: Points): Subpath => ({ ...subpathOf(points), closed: false });
const filled = (points: ReadonlyArray<Points>, paint: Paint, fillRule: FillRule = 'nonzero'): PathItem => ({
  kind: 'path',
  locked: false,
  geometry: { subpaths: points.map(subpathOf), fillRule },
  fill: { paint, overprint: false },
});
// Every value a fill uses, set as those saves set it before the paths of a layer.
const blackFill = ['0 O', '0 0 0 1 k', '0 1 0 0 0 Xy', '0 XR'];
const defaultStyle = '0 J 0 j 1 w 10 M []0 d';
const read = (...bodies: ReadonlyArray<ReadonlyArray<string>>): ReadonlyArray<ReadonlyArray<Item>> =>
  readNative(savedNative(bodies, date), date).document.layers.map(layer => layer.items);
// The offset of the line that follows `before`, a needle that ends with a CR.
const offsetAfter = (bytes: Uint8Array, before: string): number => offsetOf(bytes, before) + encoder.encode(before).length;
const atOffset = (offset: number): RegExp => new RegExp(String.raw`native byte ${String(offset)}\b`, 'u');
// The offset of the line that holds `needle`.
const lineStart = (bytes: Uint8Array, needle: string): number => bytes.lastIndexOf(13, offsetOf(bytes, needle)) + 1;
const clipped = (inside: string, after: ReadonlyArray<string>): Array<string> => [
  ...blackFill,
  '0 Ae',
  'q',
  inside,
  ...savedPath(first, ['f']),
  ...savedPath(second, ['h', 'W', 'n']),
  'Q',
  '9 () XW',
  ...after,
  ...savedPath(third, ['f']),
];
// A path filled and stroked with the given paint lines, after every other value they use, and the item it reads as.
const fillAndStroke = (fill: string, stroke: string): Array<string> => [...blackFill, '0 R', defaultStyle, fill, stroke, ...savedPath(first, ['b'])];
const painted = (fill: Paint, stroke: Paint): PathItem => ({ ...filled([first], fill), stroke: { paint: stroke, width: 1, overprint: false, ...solidStyle } });
const stroked = (style: ReadonlyArray<string>, operator = 's'): Array<string> => [
  '0 R',
  '0 0 0 1 K',
  ...blackFill,
  defaultStyle,
  ...style,
  ...savedPath(first, [operator]),
];

describe('grammar of files saved by Illustrator', () => {
  it('reads a path without an anchor count whose state lines stand before it at item level', () => {
    const body = ['0 O', '0 0.5 0.25 0 k', '0 1 0 0 0 Xy', '0 J 0 j 1 w 10 M []0 d', '0 XR', ...savedPath(first, ['f'])];
    expect(read(body)).toStrictEqual([[filled([first], { kind: 'process', cmyk: [0, 0.5, 0.25, 0] })]]);
  });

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

  // The group's own transparency line stands before 0 0 Xd, so the path after the group is painted under the neutral line set before it.
  it('keeps the transparency in effect before a group after the group opacity lines', () => {
    const body = [...blackFill, '0 Ae', 'u', ...savedPath(first, ['f']), 'U', '0 0.5 0 0 0 Xy', '0 0 Xd', '6 () XW', ...savedPath(second, ['f'])];
    expect(read(body)).toStrictEqual([
      [{ kind: 'group', locked: false, opacity: 0.5, isolated: false, blendMode: 'Normal', items: [filled([first], black)] }, filled([second], black)],
    ]);
  });

  it('reads the lock set between a path object anchor count and its first point', () => {
    expect(read([...blackFill, '4 As', '1 A', ...savedPath(first, ['f'])])).toStrictEqual([[{ ...filled([first], black), locked: true }]]);
  });

  // The fill rule each member is painted under counts, not the one in effect at *U.
  it('reads compound path members painted with equal paints written with other digits', () => {
    const body = [...blackFill, '0 Ae', '*u', ...savedPath(first, ['f']), '0.0 0 0 1.0 k', ...savedPath(second, ['f']), '*U'];
    expect(read(body)).toStrictEqual([[filled([first, second], black)]]);
  });

  it('reads a compound path under the fill rule its members are painted with', () => {
    const body = [...blackFill, '0 Ae', '*u', '1 XR', ...savedPath(first, ['f']), ...savedPath(second, ['f']), '0 XR', '*U'];
    expect(read(body)).toStrictEqual([[filled([first, second], black, 'evenodd')]]);
  });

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
    const body = (flag: string): Array<string> => [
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
    const expected = [
      {
        kind: 'clipGroup',
        locked: false,
        clip: { subpaths: [subpathOf(second)], fillRule: 'nonzero' },
        items: [{ kind: 'group', locked: false, opacity: 1, isolated: false, blendMode: 'Normal', items: [filled([first], black)] }],
      },
      filled([third], black),
    ];
    expect(read(body('1 Ae'))).toStrictEqual([expected]);
    expect(read(body('0 Ae'))).toStrictEqual([expected]);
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

  it('reads an empty hidden layer that ends after 1 Xw', () => {
    expect(readNative(edited(nativeBytes, '1 Xw\r0 Xw\r', '1 Xw\r'), date).document).toStrictEqual(normalizeModel(document));
  });

  describe('rasters', () => {
    const versioned = '%AI17_Begin_Content_if_version_gt:24 17\r72 72 Xr\r%AI17_End_Versioned_Content\r';

    it('reads rasters without the versioned resolution block', () => {
      expect(readNative(edited(edited(nativeBytes, versioned, ''), versioned, ''), date).document).toStrictEqual(normalizeModel(document));
    });

    it('reads a raster whose resolution line gives another resolution', () => {
      expect(readNative(edited(nativeBytes, '\r72 72 Xr\r', '\r350 350 Xr\r'), date).document).toStrictEqual(normalizeModel(document));
    });

    it('reads the samples of a kind 2 spot raster as ink amounts, 255 less the bytes stored', () => {
      const raster = {
        kind: 'raster',
        width: 4,
        height: 1,
        bounds: { x: 5, y: 6, width: 8, height: 2 },
        color: { space: 'spot', spot: white, samples: Uint8Array.of(0, 41, 203, 255) },
        alpha: Uint8Array.of(0, 41, 203, 255),
      } as const satisfies RasterItem;
      const model: IllustratorDocument = { artboards: [{ width: 100, height: 70 }], layers: [{ name: 'White', items: [raster] }], lastModified: date };
      const bytes = writeNative(model).bytes;
      const kindTwo = edited(edited(bytes, '] 4 1 3 Xh', '] 4 1 2 Xh'), '8 1 1 16 1 3 4 4 0 0', '8 1 1 16 1 2 4 4 0 0');
      const rasterOf = (native: Uint8Array): Item | undefined => readNative(native, date).document.layers[0]?.items[0];
      expect(rasterOf(bytes)).toStrictEqual({ ...raster, locked: false, color: { ...raster.color, spot: white, samplesAre: 'ink' } });
      expect(rasterOf(kindTwo)).toStrictEqual({
        ...raster,
        locked: false,
        color: { ...raster.color, samples: Uint8Array.of(255, 214, 52, 0), samplesAre: 'ink' },
      });
    });

    it('gives the planes of a raster as plain views of the native data, whatever array holds it', () => {
      class DecoderOutput extends Uint8Array {}
      const native = new DecoderOutput(planeNative(3));
      const item = readNative(native, date).document.layers[0]?.items[0];
      const planes = item?.kind === 'raster' && item.color.space === 'spot' ? [item.color.samples, item.alpha] : [];
      const start = offsetOf(native, 'XI\n') + 3;
      expect(
        planes.map(plane => [plane !== undefined && Object.getPrototypeOf(plane) === Uint8Array.prototype, plane?.buffer === native.buffer, plane?.byteOffset]),
      ).toStrictEqual([
        [true, true, start],
        [true, true, start + 9],
      ]);
      expect(planes).toStrictEqual([new Uint8Array(9).fill(7), new Uint8Array(9).fill(9)]);
    });

    it('holds nothing for the planes it gives as views, and the samples it inverts', () => {
      const small = heldBy(planeNative(1)).end;
      expect(heldBy(planeNative(200)).end).toBe(small);
      expect(heldBy(asKindTwo(planeNative(200))).end).toBe(small + 40_000);
    });

    it('refuses a spot raster whose name bytes differ from the fill even when both decode to the same text', () => {
      const fill = edited(nativeBytes, '0 O\r0.2 0 0 0 (White) 0 x\r', '0 O\r0.2 0 0 0 (\\200) 0 x\r');
      const bytes = edited(fill, '/DeviceCMYK (White) /Separation] XC', String.raw`/DeviceCMYK (\377) /Separation] XC`);
      const read = (): void => {
        readNative(bytes, date);
      };
      expect(read).toThrow(UnsupportedFeatureError);
      expect(read).toThrow(atOffset(lineStart(bytes, 'F\r%_/ArtDictionary')));
    });

    it('reads a CMYK raster after the alpha-is-shape transparency line', () => {
      const raster = '0 1 0 0 0 Xy\r0 J 0 j 1 w 10 M []0 d\r0 XR\r%AI5_File:';
      const alphaIsShape = edited(nativeBytes, `q\r${raster}`, `q\r${raster.replace('0 1 0 0 0 Xy', '0 1 0 0 1 Xy')}`);
      expect(readNative(alphaIsShape, date).document).toStrictEqual(shapedRaster);
    });

    it.each([
      { case: 'a CMYK raster of kind 2', needle: '] 1 1 0 Xh', replacement: '] 1 1 2 Xh', at: '] 1 1 2 Xh' },
      { case: 'a spot raster of kind 0', needle: '] 1 1 3 Xh', replacement: '] 1 1 0 Xh', at: '] 1 1 0 Xh' },
    ])('refuses $case with UnsupportedFeatureError at its line', ({ needle, replacement, at }) => {
      const bytes = edited(nativeBytes, needle, replacement);
      const error = thrown(() => readNative(bytes, date));
      expect(error).toBeInstanceOf(UnsupportedFeatureError);
      expect(error).toHaveProperty('message', expect.stringMatching(atOffset(lineStart(bytes, at))));
    });
  });

  describe('paints', () => {
    // A gray level of 0.25 is black 0.75, which reading the level itself as black would not give.
    it('reads gray g and G as process black of one minus the level', () => {
      expect(read(fillAndStroke('0.25 g', '0 G'))).toStrictEqual([
        [painted({ kind: 'process', cmyk: [0, 0, 0, 0.75] }, { kind: 'process', cmyk: [0, 0, 0, 1] })],
      ]);
      expect(read(fillAndStroke('1 g', '0.75 G'))).toStrictEqual([
        [painted({ kind: 'process', cmyk: [0, 0, 0, 0] }, { kind: 'process', cmyk: [0, 0, 0, 0.25] })],
      ]);
    });

    it('reads a spot name 16 MiB long', () => {
      const name = 'a'.repeat(16 * 1024 * 1024);
      const spot = { name, alternate: { space: 'cmyk', components: [0.1, 0.2, 0.3, 0.4] } } as const;
      expect(read(fillAndStroke(`0.1 0.2 0.3 0.4 (${name}) 0.25 x`, '0 G'))).toStrictEqual([
        [painted({ kind: 'spot', spot, tint: 0.75 }, { kind: 'process', cmyk: [0, 0, 0, 1] })],
      ]);
    });

    // 1 − 0.7 in binary floating point is 0.30000000000000004, which writes as 0.3 and would not read back equal.
    it('reads a gray level as the black a native number would carry', () => {
      expect(read(fillAndStroke('0.7 g', '0.9 G'))).toStrictEqual([
        [painted({ kind: 'process', cmyk: [0, 0, 0, 0.3] }, { kind: 'process', cmyk: [0, 0, 0, 0.1] })],
      ]);
    });

    it('reads a named process colour with tint and flag 0 as its CMYK components', () => {
      expect(read(fillAndStroke('0.1 0.2 0.3 0.4 (placeholder) 0 0 Xk', '0.4 0.3 0.2 0.1 (other) 0 0 XK'))).toStrictEqual([
        [painted({ kind: 'process', cmyk: [0.1, 0.2, 0.3, 0.4] }, { kind: 'process', cmyk: [0.4, 0.3, 0.2, 0.1] })],
      ]);
    });

    // The two fills are one paint, so the compound path is read rather than refused as painted differently.
    it('reads compound path members filled with a gray and with the equal process black', () => {
      const body = [...blackFill, '0 Ae', '*u', '0.25 g', ...savedPath(first, ['f']), '0 0 0 0.75 k', ...savedPath(second, ['f']), '*U'];
      expect(read(body)).toStrictEqual([
        [
          {
            kind: 'path',
            locked: false,
            geometry: { subpaths: [subpathOf(first), subpathOf(second)], fillRule: 'nonzero' },
            fill: { paint: { kind: 'process', cmyk: [0, 0, 0, 0.75] }, overprint: false },
          },
        ],
      ]);
    });

    const rgbSpot = '0.07 0.19 0.31 0.43 0.56 0.68 0.82 (Copper Wash) 0.375 1 Xx';
    const copper: Paint = {
      kind: 'spot',
      spot: { name: 'Copper Wash', alternate: { space: 'rgb', nativeCmyk: [0.07, 0.19, 0.31, 0.43], components: [0.56, 0.68, 0.82] } },
      tint: 0.625,
    };

    it('reads RGB spot fills and strokes with distinct alternates and complementary tints', () => {
      const ink = '0.04 0.17 0.28 0.49 0.62 0.74 0.96 (Slate Ink) 0.8125 1 XX';
      const bytes = savedNative([fillAndStroke(rgbSpot, ink)], date);
      const result = readNative(bytes, date, 'refuse');
      expect(result.document.layers.map(layer => layer.items)).toStrictEqual([
        [
          painted(copper, {
            kind: 'spot',
            spot: { name: 'Slate Ink', alternate: { space: 'rgb', nativeCmyk: [0.04, 0.17, 0.28, 0.49], components: [0.62, 0.74, 0.96] } },
            tint: 0.1875,
          }),
        ],
      ]);
      expect(result.skipped).toStrictEqual([]);
    });

    it.each([
      { definition: 'CMYK components', fill: '0.07 0.19 0.31 0.43 (Copper Wash) 0.375 x', stroke: String.raw`0.07 0.19 0.31 0.44 (Copper\040Wash) 0.25 X` },
      { definition: 'RGB components', fill: rgbSpot, stroke: '0.07 0.19 0.31 0.43 0.57 0.68 0.82 (Copper Wash) 0.25 1 XX' },
      { definition: 'native CMYK components', fill: rgbSpot, stroke: '0.07 0.19 0.31 0.44 0.56 0.68 0.82 (Copper Wash) 0.25 1 XX' },
      { definition: 'alternate space', fill: rgbSpot, stroke: '0.07 0.19 0.31 0.43 (Copper Wash) 0.25 X' },
    ])('refuses one colorant with conflicting $definition across layers', ({ fill, stroke }) => {
      const bytes = savedNative(
        [
          [...blackFill, fill, ...savedPath(first, ['f'])],
          [...blackFill, '0 R', defaultStyle, stroke, ...savedPath(second, ['s'])],
        ],
        date,
      );
      const read = () => readNative(bytes, date);
      expect(read).toThrow(ParseError);
      expect(read).toThrow(expect.objectContaining({ illustratorReason: 'native-spot-identity', offset: lineStart(bytes, stroke) }));
    });

    const teal = '0.71 0.33 0.29 0.14 (Tidal Ink) 0.1875 x';
    const otherTeal = '0.72 0.33 0.29 0.14 (Tidal Ink) 0.3125 x';

    it.each([
      { kind: 'hidden-object', lines: ['1 Xw', otherTeal, ...savedPath(second, ['f']), '0 Xw'], start: '2 10 m' },
      { kind: 'guide', lines: [otherTeal, ...savedPath(second, ['(guide) *'])], start: '2 10 m' },
      {
        kind: 'appearance',
        lines: savedEffect([otherTeal, ...savedPath(second, ['f'])], savedPath(third, ['n'])),
        start: '0 Ae\ru\r',
      },
    ])('ignores a conflicting spot alternate used only by $kind', ({ kind, lines, start }) => {
      const kept = [...blackFill, teal, ...savedPath(first, ['f'])];
      const bytes = savedNative([[...kept, ...lines]], date);
      const result = readNative(bytes, date);
      const expected = readNative(savedNative([kept], date), date).document;
      expect(result.document).toStrictEqual(expected);
      expect(result.skipped).toStrictEqual([{ kind, count: 1, firstOffset: offsetOf(bytes, start) }]);
      expect(writeIllustratorPdf(result.document)).toStrictEqual(writeIllustratorPdf(expected));
    });

    it('reports the second retained spot definition after a conflicting hidden paint', () => {
      const laterTeal = '0.73 0.33 0.29 0.14 (Tidal Ink) 0.4375 x';
      const bytes = savedNative(
        [[...blackFill, teal, ...savedPath(first, ['f']), '1 Xw', otherTeal, ...savedPath(second, ['f']), '0 Xw', laterTeal, ...savedPath(third, ['f'])]],
        date,
      );
      const read = () => readNative(bytes, date);
      expect(read).toThrow(ParseError);
      expect(read).toThrow(expect.objectContaining({ illustratorReason: 'native-spot-identity', offset: lineStart(bytes, laterTeal) }));
    });

    it('reads and writes two spot definitions that round to the same components', () => {
      const native = (green: string): Uint8Array =>
        savedNative([[...blackFill, rgbSpot, ...savedPath(first, ['f']), rgbSpot.replace('0.68', green), ...savedPath(second, ['f'])]], date);
      const result = readNative(native('0.680000000049'), date);
      expect(result.skipped).toStrictEqual([]);
      const roundTrip = readNative(writeNative(result.document).bytes, date);
      expect(roundTrip.document).toStrictEqual(readNative(native('0.68'), date).document);
      expect(roundTrip.skipped).toStrictEqual([]);
      const conflicting = native('0.680000000051');
      const read = () => readNative(conflicting, date);
      expect(read).toThrow(ParseError);
      expect(read).toThrow(expect.objectContaining({ illustratorReason: 'native-spot-identity', offset: lineStart(conflicting, '0.680000000051') }));
    });

    it('reads a compound path whose RGB spot fill is written with two decimal spellings', () => {
      const body = [...blackFill, '0 Ae', '*u', rgbSpot, ...savedPath(first, ['f']), rgbSpot.replace('0.07', '0.070'), ...savedPath(second, ['f']), '*U'];
      expect(read(body)).toStrictEqual([[filled([first, second], copper)]]);
    });

    it('reads component and tint endpoints in both RGB spot paints', () => {
      const expected = {
        kind: 'spot',
        spot: { name: 'Glaze', alternate: { space: 'rgb', nativeCmyk: [0, 1, 0.23, 0.37], components: [1, 0, 0.76] } },
      } as const;
      const components = '0 1 0.23 0.37 1 0 0.76 (Glaze)';
      expect(read(fillAndStroke(`${components} 0 1 Xx`, `${components} 1 1 XX`))).toStrictEqual([
        [painted({ ...expected, tint: 1 }, { ...expected, tint: 0 })],
      ]);
    });

    it.each([
      { line: '0.07 0.19 0.31 0.43 (Copper Wash) 0.375 1 Xx', illustratorReason: 'native-spot-operands' },
      { line: 'XX', illustratorReason: 'native-spot-operands' },
      { line: '0.07 0.19 0.31 0.43 0.56 0.68 0.82 (Copper Wash) 0.375 1 2 XX', illustratorReason: 'native-spot-operands' },
      { line: '0.07 0.19 0.31 0.43 nope 0.68 0.82 (Copper Wash) 0.375 1 XX', illustratorReason: 'native-spot-operands' },
      { line: '0.07 0.19 0.31 0.43 0.56 0.68 0.82 /Copper 0.375 1 Xx', illustratorReason: 'native-spot-operands' },
      { line: '0.07 0.19 0.31 0.43 0.56 0.68 0.82 (Copper Wash) 0.375 true Xx', illustratorReason: 'native-spot-operands' },
      { line: '0.07 0.19 0.31 0.43 0.56 0.68 0.82 (Copper Wash) false 1 XX', illustratorReason: 'native-spot-operands' },
      { line: '-0.0000000001 0.19 0.31 0.43 0.56 0.68 0.82 (Copper Wash) 0.375 1 Xx', illustratorReason: 'native-spot-range' },
      { line: '0.07 0.19 0.31 1.0000000001 0.56 0.68 0.82 (Copper Wash) 0.375 1 XX', illustratorReason: 'native-spot-range' },
      { line: '0.07 0.19 0.31 0.43 0.56 -1e-400 0.82 (Copper Wash) 0.375 1 Xx', illustratorReason: 'native-spot-range' },
      { line: '0.07 0.19 0.31 0.43 0.56 0.68 1.00000000000000001 (Copper Wash) 0.375 1 XX', illustratorReason: 'native-spot-range' },
      { line: '0.07 0.19 0.31 0.43 0.56 0.68 0.82 (Copper Wash) -0.0000000001 1 Xx', illustratorReason: 'native-spot-range' },
      { line: '0.07 0.19 0.31 0.43 0.56 0.68 0.82 (Copper Wash) 1.0000000001 1 XX', illustratorReason: 'native-spot-range' },
    ])('refuses malformed RGB spot operands in $line', ({ line, illustratorReason }) => {
      const bytes = savedNative([[...blackFill, line]], date);
      const run = () => readNative(bytes, date);
      expect(run).toThrow(ParseError);
      expect(run).toThrow(expect.objectContaining({ illustratorReason, offset: startOf(bytes, line) }));
    });

    it('refuses compound path members painted differently when one paint is a spot colour whose alternate is RGB', () => {
      const body = [...blackFill, '0 Ae', '*u', ...savedPath(first, ['f']), rgbSpot, ...savedPath(second, ['f']), '*U'];
      const bytes = savedNative([body], date);
      const error = thrown(() => readNative(bytes, date));
      expect(error).toBeInstanceOf(UnsupportedFeatureError);
      expect(error).toMatchObject({ name: 'UnsupportedFeatureError', reason: undefined });
      expect(error).toHaveProperty('message', expect.stringMatching(/drawn differently/u));
    });

    it('refuses an unset stroke width of a path stroked with a spot colour whose alternate is RGB', () => {
      const bytes = savedNative([[...blackFill, '0 R', rgbSpot.replace(' Xx', ' XX'), ...savedPath(first, ['s'])]], date);
      const error = thrown(() => readNative(bytes, date));
      expect(error).toBeInstanceOf(UnsupportedFeatureError);
      expect(error).toHaveProperty('message', expect.stringMatching(/strokeWidth state is not set/u));
    });

    it('reads a stroked path while the fill is a spot colour whose alternate is RGB', () => {
      const { items, skipped } = readBody(['0 R', '0 0 0 1 K', ...blackFill, defaultStyle, rgbSpot, ...savedPath(first, ['s'])]);
      expect(items).toStrictEqual([
        {
          kind: 'path',
          locked: false,
          geometry: { subpaths: [subpathOf(first)], fillRule: 'nonzero' },
          stroke: { paint: black, width: 1, overprint: false, ...solidStyle },
        },
      ]);
      expect(skipped).toStrictEqual([]);
    });

    it.each([
      { case: 'a named process colour with a tint', line: '0.1 0.2 0.3 0.4 (placeholder) 0.5 0 Xk' },
      { case: 'a named process colour with a flag', line: '0.1 0.2 0.3 0.4 (placeholder) 0 1 XK' },
      { case: 'a spot colour with RGB components and flag 0', line: '0.1 0.2 0.3 0.4 1 0 0.5 (placeholder) 0 0 Xx' },
      { case: 'an RGB paint', line: '1 0 0.5 Xa' },
      { case: 'two named process colours on one line', line: '0 0 0 1 (placeholder) 0 0 Xk 0 1 0 0 (other) 0 0 Xk' },
      { case: 'two spot colours on one line', line: '0 0 0 1 (placeholder) 0 x 0 1 0 0 (other) 0 x' },
      { case: 'a named process colour with a tint below the smallest double', line: '0 0 0 1 (placeholder) 1e-400 0 Xk' },
      { case: 'a spot colour with RGB components and a flag just above 1', line: '0.1 0.2 0.3 0.4 1 0 0.5 (placeholder) 0 1.00000000000000001 Xx' },
    ])('refuses $case at its line, without a reason', ({ line }) => {
      const bytes = savedNative([[...blackFill, ...savedPath(fourth, ['f']), line, ...savedPath(first, ['f'])]], date);
      const error = thrown(() => readNative(bytes, date));
      expect(error).toBeInstanceOf(UnsupportedFeatureError);
      expect(error).toMatchObject({ name: 'UnsupportedFeatureError', reason: undefined });
      expect(error).toHaveProperty('message', expect.stringMatching(atOffset(startOf(bytes, line))));
    });

    // 0 and 1 are read by the tests above; a level just outside either end is no gray level.
    // A level that binary floating point would round onto 0 or 1 is still outside.
    it.each(['1.0000000001 g', '-0.0000000001 G', '1e300 g', '1.00000000000000001 g', '-1e-400 G'])(
      'refuses the gray level outside 0 to 1 in %s as malformed',
      line => {
        const bytes = savedNative([[...blackFill, line]], date);
        const error = thrown(() => readNative(bytes, date));
        expect(error).toBeInstanceOf(ParseError);
        expect(error).toMatchObject({ offset: startOf(bytes, line) });
      },
    );

    // The exact complements are 5e-11 and 1.5e-10, ties that round to even at ten digits as the writer rounds, where the binary complements round up.
    it('rounds the black of a gray level from its decimal digits', () => {
      expect(read(fillAndStroke('0.99999999995 g', '0.99999999985 G'))).toStrictEqual([
        [painted({ kind: 'process', cmyk: [0, 0, 0, 0] }, { kind: 'process', cmyk: [0, 0, 0, 0.0000000002] })],
      ]);
    });

    it('reads a spot colour whose name holds parentheses, escaped and balanced', () => {
      const name = String.raw`(Spot \( (inner) x)`;
      expect(read(fillAndStroke(`0.1 0.2 0.3 0.4 ${name} 0 x`, '0 G'))).toStrictEqual([
        [
          painted(
            { kind: 'spot', spot: { name: 'Spot ( (inner) x', alternate: { space: 'cmyk', components: [0.1, 0.2, 0.3, 0.4] } }, tint: 1 },
            { kind: 'process', cmyk: [0, 0, 0, 1] },
          ),
        ],
      ]);
    });

    it('keeps raw and octal bytes that do not decode as UTF-8 in a literal spot name', () => {
      const paint = '0.1 0.2 0.3 0.4 (placeholder) 0 x';
      const fixture = savedNative([fillAndStroke(paint, '0 G')], date);
      const replacement = Uint8Array.of(0x28, 0xff, ...encoder.encode(String.raw`\200`), 0x41, 0x29);
      const bytes = edited(fixture, '(placeholder)', replacement);
      expect(readNative(bytes, date).document.layers[0]?.items).toStrictEqual([
        painted(
          {
            kind: 'spot',
            spot: { name: '��A', nameBytes: Uint8Array.of(0xff, 0x80, 0x41), alternate: { space: 'cmyk', components: [0.1, 0.2, 0.3, 0.4] } },
            tint: 1,
          },
          { kind: 'process', cmyk: [0, 0, 0, 1] },
        ),
      ]);
    });

    it('keeps a raw spot name even when its literal has no escapes', () => {
      const paint = '0.1 0.2 0.3 0.4 (placeholder) 0 x';
      const fixture = savedNative([fillAndStroke(paint, '0 G')], date);
      const bytes = edited(fixture, '(placeholder)', Uint8Array.of(0x28, 0x80, 0x29));
      expect(readNative(bytes, date).document.layers[0]?.items).toStrictEqual([
        painted(
          { kind: 'spot', spot: { name: '�', nameBytes: Uint8Array.of(0x80), alternate: { space: 'cmyk', components: [0.1, 0.2, 0.3, 0.4] } }, tint: 1 },
          { kind: 'process', cmyk: [0, 0, 0, 1] },
        ),
      ]);
    });

    it('refuses two spot names that decode alike from different native bytes, and reads one name from equal bytes', () => {
      const fill = String.raw`0.1 0.2 0.3 0.4 (\200) 0 x`;
      const spot = { name: '�', nameBytes: Uint8Array.of(0x80), alternate: { space: 'cmyk', components: [0.1, 0.2, 0.3, 0.4] } } as const;
      expect(read(fillAndStroke(fill, String.raw`0.1 0.2 0.3 0.4 (\200) 0.5 X`))).toStrictEqual([
        [painted({ kind: 'spot', spot, tint: 1 }, { kind: 'spot', spot, tint: 0.5 })],
      ]);
      const stroke = String.raw`0.1 0.2 0.3 0.4 (\377) 0.5 X`;
      const bytes = savedNative([fillAndStroke(fill, stroke)], date);
      const refused = () => readNative(bytes, date);
      expect(refused).toThrow(ParseError);
      expect(refused).toThrow(expect.objectContaining({ illustratorReason: 'native-spot-identity', offset: lineStart(bytes, stroke) }));
    });

    it.each(['0x1 g', '0.2.5 g', '0.1 0.2 0.3 0.4 (placeholder) 0 O Xk'])('refuses %s as malformed', line => {
      const bytes = savedNative([[...blackFill, line]], date);
      const error = thrown(() => readNative(bytes, date));
      expect(error).toBeInstanceOf(ParseError);
      expect(error).toMatchObject({ offset: startOf(bytes, line) });
    });
  });

  // Every row starts with a path written without an anchor count, so the refusal is reached only by reading that path first.
  const lead = [...blackFill, ...savedPath(fourth, ['f'])];
  const refusalRows = [
    { name: 'an open stroked path', body: ['0 R', '0 0 0 1 K', ...savedPath(first, ['S'])], at: 'S\rLB' },
    { name: 'an open filled and stroked path', body: ['0 R', '0 0 0 1 K', ...savedPath(first, ['B'])], at: 'B\rLB' },
    { name: 'a group opened with 2 Ae', body: ['2 Ae', 'u', ...savedPath(first, ['f']), 'U', '9 () XW'], at: '2 Ae' },
    { name: 'a compound path opened with 1 Ae', body: ['1 Ae', '*u', ...savedPath(first, ['f']), '*U'], at: '1 Ae' },
    { name: 'plugin art opened with 1 Ae', body: ['1 Ae', '(placeholder) 0 1 2 XP', '9 () XW'], at: '1 Ae' },
    {
      name: 'a compound path member group opened with 1 Ae',
      body: ['0 Ae', '*u', ...savedPath(first, ['f']), '1 Ae', 'u', ...savedPath(second, ['f']), 'U', '*U'],
      at: '1 Ae',
    },
    {
      name: 'a clipping path inside a group on a layer',
      body: ['0 Ae', 'u', ...savedPath(second, ['h', 'W', 'n']), 'U', '9 () XW'],
      at: 'h\rW\rn\rU',
    },
    {
      name: 'a clipping path after a painted path in a group in a clipping group',
      body: [
        '0 Ae',
        'q',
        ...savedPath(first, ['f']),
        '0 Ae',
        'u',
        ...savedPath(third, ['f']),
        ...savedPath(second, ['h', 'W', 'n']),
        'U',
        '9 () XW',
        'Q',
        '9 () XW',
      ],
      at: 'h\rW\rn\rU',
    },
    {
      name: 'a clipping path before a painted path in a group in a clipping group',
      body: [
        '0 Ae',
        'q',
        ...savedPath(first, ['f']),
        '0 Ae',
        'u',
        ...savedPath(second, ['h', 'W', 'n']),
        ...savedPath(third, ['f']),
        'U',
        '9 () XW',
        'Q',
        '9 () XW',
      ],
      at: '3 10 m',
    },
    {
      name: 'a group holding a clipping path that is not the last object of its clipping group',
      body: ['0 Ae', 'q', '0 Ae', 'u', ...savedPath(second, ['h', 'W', 'n']), 'U', '9 () XW', ...savedPath(first, ['f']), 'Q', '9 () XW'],
      at: '1 10 m',
    },
    {
      name: 'a group holding a clipping path with an opacity',
      body: [
        '0 Ae',
        'q',
        ...savedPath(first, ['f']),
        '0 Ae',
        'u',
        ...savedPath(second, ['h', 'W', 'n']),
        'U',
        '0 0.5 0 0 0 Xy',
        '0 0 Xd',
        '6 () XW',
        'Q',
        '9 () XW',
      ],
      at: '0 0.5 0 0 0 Xy',
    },
    {
      name: 'a clipping path in a group in a group in a clipping group',
      body: [
        '0 Ae',
        'q',
        ...savedPath(first, ['f']),
        '0 Ae',
        'u',
        '0 Ae',
        'u',
        ...savedPath(second, ['h', 'W', 'n']),
        'U',
        '9 () XW',
        'U',
        '9 () XW',
        'Q',
        '9 () XW',
      ],
      at: 'h\rW\rn\rU',
    },
    {
      name: 'a clipping path that also strokes',
      body: ['0 Ae', 'q', ...savedPath(first, ['f']), ...savedPath(second, ['h', 'W', 's']), 'Q', '9 () XW'],
      at: 's\rQ',
    },
    {
      name: 'an open clipping path that also fills',
      body: ['0 Ae', 'q', ...savedPath(first, ['f']), ...savedPath(second, ['H', 'W', 'F']), 'Q', '9 () XW'],
      at: 'F\rQ',
    },
    {
      name: 'compound clipping path members that fill with different paints',
      body: [
        '0 Ae',
        'q',
        ...savedPath(first, ['f']),
        '0 Ae',
        '*u',
        ...savedPath(second, ['h', 'W', 'f']),
        '0 1 0 0 k',
        ...savedPath(third, ['h', 'W', 'f']),
        '*U',
        'Q',
        '9 () XW',
      ],
      at: 'h\rW\rf\r*U',
    },
    {
      name: 'compound clipping path members that fill under different overprints',
      body: [
        '0 Ae',
        'q',
        ...savedPath(first, ['f']),
        '0 Ae',
        '*u',
        ...savedPath(second, ['h', 'W', 'f']),
        '1 O',
        ...savedPath(third, ['h', 'W', 'f']),
        '*U',
        'Q',
        '9 () XW',
      ],
      at: 'h\rW\rf\r*U',
    },
    {
      name: 'compound clipping path members that fill under different transparencies',
      body: [
        '0 Ae',
        'q',
        ...savedPath(first, ['f']),
        '0 Ae',
        '*u',
        ...savedPath(second, ['h', 'W', 'f']),
        '0 0.5 0 0 0 Xy',
        ...savedPath(third, ['h', 'W', 'f']),
        '*U',
        'Q',
        '9 () XW',
      ],
      at: 'h\rW\rf\r*U',
    },
    {
      name: 'compound clipping path members of which one also fills',
      body: [
        '0 Ae',
        'q',
        ...savedPath(first, ['f']),
        '0 Ae',
        '*u',
        ...savedPath(second, ['h', 'W', 'f']),
        ...savedPath(third, ['h', 'W', 'n']),
        '*U',
        'Q',
        '9 () XW',
      ],
      at: 'h\rW\rn\r*U',
    },
    {
      name: 'a clipping group with an unsupported transparency',
      body: ['0 Ae', 'q', ...savedPath(first, ['f']), ...savedPath(second, ['h', 'W', 'n']), 'Q', '0 0.28 0 3 0 Xy', '0 0 Xd', '6 () XW'],
      at: '0 0.28 0 3 0 Xy',
    },
    {
      name: 'a clipping group with a group opacity line',
      body: ['0 Ae', 'q', ...savedPath(first, ['f']), ...savedPath(second, ['h', 'W', 'n']), 'Q', '0 0.3 0 0 0 Xy', '0 0 Xd', '6 () XW'],
      at: '0 0.3 0 0 0 Xy',
    },
    {
      name: 'compound path members under different fill rules',
      body: ['0 Ae', '*u', '1 XR', ...savedPath(first, ['f']), '0 XR', ...savedPath(second, ['f']), '*U'],
      at: 'f\r*U',
    },
    {
      name: 'compound path members under different locks',
      body: ['0 Ae', '*u', ...savedPath(first, ['f']), '1 A', ...savedPath(second, ['f']), '*U'],
      at: 'f\r*U',
    },
    {
      name: 'compound path members painted differently',
      body: ['0 Ae', '*u', ...savedPath(first, ['f']), '0 1 0 0 k', ...savedPath(second, ['f']), '*U'],
      at: 'f\r*U',
    },
    { name: 'a stroke with no stroke paint', body: savedPath(first, ['s']), at: 's\rLB' },
    { name: 'a named appearance after a state line', body: ['0 R', '6 (placeholder) XW'], at: '6 (placeholder) XW' },
    { name: 'a named appearance first in a group', body: ['0 Ae', 'u', '6 (placeholder) XW', ...savedPath(first, ['f']), 'U'], at: '6 (placeholder) XW' },
    {
      name: 'commented-out art that no named appearance follows',
      body: ['0 Ae', 'u', ...savedPath(first, ['f']), 'U', '0 0 Xd', '6 () XW', '%_0 Ae', '%_u', '%_U'],
      at: '%_0 Ae',
    },
    { name: 'a text record with a line that is no entry', body: ['/AI11Text :', '0 /FreeUndo ,', '1 2 m', ';', ''], at: '1 2 m' },
    { name: 'plugin art without its numbers', body: ['0 Ae', '(placeholder) XP', '9 () XW'], at: '(placeholder) XP' },
    {
      name: 'plugin art whose line holds further operators after its name',
      body: ['0 Ae', '(placeholder) 0 1 2 XP 0 1 0 0 k 0 Ae (other) 0 1 2 XP', '9 () XW', ...savedPath(second, ['f'])],
      at: '(placeholder) 0 1 2 XP 0',
    },
    {
      name: 'plugin art with its source art whose plugin line holds further operators',
      body: [
        ...savedPluginArtWithSource(savedPath(third, ['f']), savedPath(fourth, ['f'])).map(line =>
          line === '(placeholder) 0 1 2 XP' ? '(placeholder) 0 1 2 XP 0 1 0 0 k 0 Ae (other) 0 1 2 XP' : line,
        ),
        ...savedPath(second, ['f']),
      ],
      at: '(placeholder) 0 1 2 XP 0',
    },
    { name: 'plugin art whose name is unbalanced', body: ['0 Ae', '(place(holder) 0 1 2 XP', '9 () XW'], at: '(place(holder)' },
    {
      name: 'a named appearance line that holds further operators',
      body: [...savedPath(second, ['f']), '6 (placeholder) XW 0 1 0 0 k 6 (other) XW', ...savedPath(third, ['f'])],
      at: '6 (placeholder) XW 0',
    },
    { name: 'a guide line that holds further operators', body: savedPath(second, ['(placeholder) * 0 1 0 0 k (other) *']), at: '(placeholder) * 0' },
    {
      name: 'commented-out art followed by a path rather than a group',
      body: ['%_0 Ae', '%_u', '%_U', '%_9 () XW', ...savedPath(second, ['f'])],
      at: '%_0 Ae',
    },
    {
      name: 'commented-out art and a group that no plugin line follows',
      body: ['%_0 Ae', '%_u', '%_U', '%_9 () XW', '0 Ae', 'u', ...savedPath(second, ['f']), 'U', '9 () XW', ...savedPath(third, ['f'])],
      at: '3 10 m',
    },
    {
      name: 'commented-out art and a group followed by a group rather than plugin art',
      body: [
        '%_0 Ae',
        '%_u',
        '%_U',
        '%_9 () XW',
        '0 Ae',
        'u',
        ...savedPath(second, ['f']),
        'U',
        '9 () XW',
        '0 Ae',
        'u',
        ...savedPath(third, ['f']),
        'U',
        '9 () XW',
      ],
      at: 'u\r3 10 m',
    },
    { name: 'a commented-out point', body: ['%_0 0 m'], at: '%_0 0 m' },
    { name: 'a commented-out stroke width', body: ['%_1 w'], at: '%_1 w' },
    { name: 'a commented-out paint', body: ['%_0 0 0 1 k'], at: '%_0 0 0 1 k' },
    { name: 'a curve line with a second curve on it', body: ['0 0 m', '1 2 3 4 v 5 6 7 8 v', 'f'], at: '1 2 3 4 v 5 6 7 8 v' },
    { name: 'a curve line with an empty operand', body: ['0 0 m', '1  2 3 4 v', 'f'], at: '1  2 3 4 v' },
    { name: 'a point line with a third operand', body: ['0 0 m', '1 2 3 L', 'f'], at: '1 2 3 L' },
    { name: 'a paint line inside an art dictionary', body: ['%_/ArtDictionary :', '1 0 0 0 k', ...savedPath(first, ['f']), '%_;', '%_'], at: '1 0 0 0 k' },
  ] as const;

  it('leaves out a compound path whose members differ in transparency, and reads the path after it', () => {
    const compound = ['0 Ae', '*u', ...savedPath(first, ['f']), '0 0.3 0 0 0 Xy', ...savedPath(second, ['f']), '*U'];
    const alone = readNative(savedNative([[...lead, ...savedPath(first, ['f'])]], date), date);
    const read = readNative(savedNative([[...lead, ...compound, '0 1 0 0 0 Xy', ...savedPath(first, ['f'])]], date), date);
    expect(read.document.layers).toStrictEqual(alone.document.layers);
    expect(read.skipped).toMatchObject([{ kind: 'object-transparency', count: 1 }]);
  });

  it.each(refusalRows)('refuses $name with UnsupportedFeatureError at its line', ({ body, at }) => {
    const bytes = savedNative([[...lead, ...body]], date);
    const error = thrown(() => readNative(bytes, date));
    expect(error).toBeInstanceOf(UnsupportedFeatureError);
    expect(error).toMatchObject({ name: 'UnsupportedFeatureError', reason: undefined });
    expect(error).toHaveProperty('message', expect.stringMatching(atOffset(offsetOf(bytes, at))));
  });
});

const readBody = (body: ReadonlyArray<string>) => {
  const bytes = savedNative([body], date);
  const read = readNative(bytes, date);
  return { bytes, items: read.document.layers[0]?.items ?? [], skipped: read.skipped };
};
const refusal = (bytes: Uint8Array): Error | undefined => thrown(() => readNative(bytes, date, 'refuse'));
// The offset of the whole line or lines `start`, so that 6 10 m is not found inside 26 10 m.
const startOf = (bytes: Uint8Array, start: string): number => offsetOf(bytes, `\r${start}\r`) + 1;
// The Design layer's items are a path, a compound path, a spot raster, a group and a clipping group around a CMYK raster.
const withoutDesignItem = (index: number): IllustratorDocument =>
  normalizeModel({
    ...document,
    layers: document.layers.map(layer => (layer.name === 'Design' ? { ...layer, items: layer.items.filter((_, at) => at !== index) } : layer)),
  });
const latin1 = new TextDecoder('latin1');
const lastLine = (bytes: Uint8Array, needle: string): number => latin1.decode(bytes).lastIndexOf(needle);
const nestGroups = (count: number, lines: ReadonlyArray<string>): Array<string> => [
  ...Array.from({ length: count }, () => ['0 Ae', 'u']).flat(),
  ...lines,
  ...Array<string>(count).fill('U'),
];

// A layer body that holds an object the given number of times between two paths that are read.
const repeated = (object: ReadonlyArray<string>, count: number): Array<string> => [
  ...blackFill,
  ...savedPath(second, ['f']),
  ...Array.from({ length: count }, () => object).flat(),
  ...savedPath(first, ['f']),
];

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

  const members = [
    { name: 'a guide', kind: 'guide', member: savedPath(fourth, ['(placeholder) *']) },
    { name: 'an unpainted path', kind: 'unpainted-path', member: savedPath(fourth, ['n']) },
    { name: 'a hidden path', kind: 'hidden-object', member: ['1 Xw', ...savedPath(fourth, ['f']), '0 Xw'] },
    { name: 'a path under a transparency', kind: 'object-transparency', member: ['0 0.5 1 0 0 Xy', ...savedPath(fourth, ['f']), '0 1 0 0 0 Xy'] },
  ] as const;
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

  // A state line after an object's end belongs to no object, so a named appearance after it has no object to belong to.
  it.each([
    { name: 'a group', object: ['0 Ae', 'u', ...savedPath(second, ['f']), 'U'] },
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
    { name: 'a text object', object: [...savedText.slice(0, -1), '6 (placeholder) XW'] },
  ])('refuses a second named appearance after the one $name has', ({ object }) => {
    const bytes = savedNative([[...blackFill, ...object, '6 (other) XW']], date);
    const error = thrown(() => readNative(bytes, date));
    expect(error).toBeInstanceOf(UnsupportedFeatureError);
    expect(error).toHaveProperty('message', expect.stringMatching(atOffset(offsetOf(bytes, '6 (other) XW'))));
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

  it('refuses a transparency line with an operand that is no number as malformed', () => {
    const bytes = savedNative(
      [['0 O', '0 0 0 1 k', '0 XR', '0 placeholder 0 0 0 Xy', ...savedPath(second, ['f']), '0 1 0 0 0 Xy', ...savedPath(first, ['f'])]],
      date,
    );
    const error = thrown(() => readNative(bytes, date));
    expect(error).toBeInstanceOf(ParseError);
    expect(error).toMatchObject({ offset: offsetOf(bytes, '0 placeholder 0 0 0 Xy') });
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

  // Skipping the lines from 1 Xw to 0 Xw would leave the black fill in effect for the path after it.
  it('keeps the paint a hidden object sets in effect after it', () => {
    const { items, skipped } = readBody([...blackFill, '1 Xw', '0 1 0 0 k', ...savedPath(second, ['f']), '0 Xw', ...savedPath(first, ['f'])]);
    expect(items).toStrictEqual([filled([first], magenta)]);
    expect(skipped).toMatchObject([{ kind: 'hidden-object', count: 1 }]);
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
    const native = (lines: ReadonlyArray<string>): Uint8Array => savedNative([[...blackFill, ...lines]], date);
    const expected = Array.from({ length: 126 }).reduce<Item>(
      item => ({ kind: 'group', locked: false, isolated: false, opacity: 1, blendMode: 'Normal', items: [item] }),
      clipWithOpacity(0.42),
    );
    const { document: read, skipped } = readNative(native(nestGroups(126, [...clipBody, ...clipOpacityTrailer])), date);
    expect(read.layers[0]?.items).toStrictEqual([expected]);
    expect(skipped).toStrictEqual([]);

    const enclosing = native(nestGroups(127, [...clipBody, ...clipOpacityTrailer]));
    const enclosed = native(['0 Ae', 'q', ...nestGroups(127, savedPath(second, ['f'])), ...savedPath(fourth, ['h', 'W', 'n']), 'Q', ...clipOpacityTrailer]);
    for (const [bytes, offset] of [
      [enclosing, startOf(enclosing, '0 Ae\rq')],
      [enclosed, lastLine(enclosed, '0 Ae\ru\r')],
    ] as const) {
      const error = thrown(() => readNative(bytes, date));
      expect(error).toBeInstanceOf(ResourceLimitError);
      expect(error).toMatchObject({ illustratorReason: 'native-group-depth', offset });
    }
  });

  it("leaves a layer's nesting past the limit out under the layer's blend mode and still refuses it under the code 0", () => {
    const native = (trailer: string): Uint8Array =>
      savedNative([[...blackFill, ...nestGroups(127, [...clipBody, ...clipOpacityTrailer]), trailer, '0 0 Xd', '7 () XW']], date);
    const blended = native('3 1 0 2 0 Xy');
    const read = readNative(blended, date);
    expect(read.document.layers[0]?.items).toStrictEqual([]);
    expect(read.skipped).toStrictEqual([{ kind: 'object-transparency', count: 1, firstOffset: startOf(blended, '0 Ae\ru') }]);

    const normal = native('0 1 0 2 0 Xy');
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
    const group = (line: string): Array<string> => ['0 Ae', 'u', ...savedPath(second, ['f']), 'U', line, '0 0 Xd', '6 () XW'];
    const { bytes, items, skipped } = readBody([...blackFill, ...group('0 0.5 0 1 0 Xy'), ...group('0 0.5 1 0 0 Xy'), ...savedPath(first, ['f'])]);
    expect(items).toStrictEqual([{ kind: 'group', locked: false, opacity: 0.5, isolated: true, blendMode: 'Normal', items: [filled([second], black)] }, kept]);
    expect(skipped).toStrictEqual([{ kind: 'object-transparency', count: 1, firstOffset: offsetOf(bytes, '0 Ae\ru\r') }]);
  });

  describe('rasters', () => {
    // The native matrix N places sample (i, j), rows counted down, at N·(i, −j), so for this 1 × 1 raster the image matrix is [T0 T1 T2 T3 T4 − T2 T5 − T3] (ISO 32000-1:2008, 8.9.4).
    it.each([
      { case: 'mirrored', native: '[ -3 0 0 4 4 6 ]', matrix: [-3, 0, 0, 4, 4, 2] },
      { case: 'rotated', native: '[ 0 3 -4 0 5 6 ]', matrix: [0, 3, -4, 0, 9, 6] },
      { case: 'upside down', native: '[ 3 0 0 -4 1 2 ]', matrix: [3, 0, 0, -4, 1, 6] },
      { case: 'skewed', native: '[ 3 0 2 4 1 6 ]', matrix: [3, 0, 2, 4, -1, 2] },
    ] as const)('reads a CMYK raster $case by its matrix', ({ native, matrix }) => {
      const read = readNative(edited(nativeBytes, '[ 3 0 0 4 1 6 ] 1 1 0 Xh', `${native} 1 1 0 Xh`), date);
      const clip = read.document.layers[1]?.items[4];
      expect(clip?.kind === 'clipGroup' ? clip.items : undefined).toStrictEqual([
        { kind: 'raster', locked: false, width: 1, height: 1, matrix, color: { space: 'cmyk', samples: Uint8Array.of(1, 2, 3, 4) }, alpha: Uint8Array.of(128) },
      ]);
      expect(read.skipped).toStrictEqual([]);
    });

    it('reads a 3 × 2 raster turned a quarter turn anticlockwise by its matrix, its columns along y', () => {
      const turned = cornerRaster(MATRIX_PLACEMENTS.quarterTurnAnticlockwise);
      const bytes = writeNative({ ...document, layers: [{ name: 'Design', items: [turned] }] }).bytes;
      expect(latin1.decode(bytes)).toContain('\r[ 0 10 -6 0 40 50 ] 3 2 0 Xh\r');
      expect(readNative(bytes, date).document.layers[0]?.items).toStrictEqual([{ ...turned, locked: false, matrix: [0, 30, -12, 0, 52, 50] }]);
    });

    // 0.000000000062 × 1 = 0.000000000031 × 2, so the tokens as read are without area, while the matrix read from them, [1.86e-10 9.3e-11 4 2 36 48] in binary, and its rewrite at ten fractional digits are not.
    it('leaves out a 3 × 2 CMYK raster whose native tokens are without area while the matrix read from them is not', () => {
      const turned = writeNative({ ...document, layers: [{ name: 'Design', items: [cornerRaster(MATRIX_PLACEMENTS.quarterTurnAnticlockwise)] }] }).bytes;
      const bytes = edited(turned, '[ 0 10 -6 0 40 50 ] 3 2 0 Xh', '[ 0.000000000062 0.000000000031 2 1 40 50 ] 3 2 0 Xh');
      const read = readNative(bytes, date);
      expect(read.document.layers[0]?.items).toStrictEqual([]);
      expect(read.skipped).toStrictEqual([{ kind: 'raster-transform', count: 1, firstOffset: lastLine(bytes, '%AI5_File:') }]);
      expect(refusal(bytes)).toMatchObject({ illustratorReason: 'native-raster-transform' });
    });

    it('refuses a native raster matrix whose entry the native copy cannot write', () => {
      const bytes = edited(nativeBytes, '[ 3 0 0 4 1 6 ] 1 1 0 Xh', '[ 1e15 1 0 4 1 6 ] 1 1 0 Xh');
      const error = thrown(() => readNative(bytes, date));
      expect(error).toBeInstanceOf(ParseError);
      expect(error).toMatchObject({ offset: offsetOf(bytes, '[ 1e15 1') });
    });

    it('reads an upright native raster by its bounds', () => {
      const read = readNative(nativeBytes, date);
      const clip = read.document.layers[1]?.items[4];
      expect(clip?.kind === 'clipGroup' ? clip.items[0] : undefined).toHaveProperty('bounds', { x: 1, y: 2, width: 3, height: 4 });
    });

    // 3 × 2 = 6 × 1 exactly, so the first matrix maps the square to a line, and the second's first column has no length.
    it.each([
      { case: 'without area', kind: 'raster-transform', needle: '[ 3 0 0 4 1 6 ] 1 1 0 Xh', replacement: '[ 3 6 1 2 1 6 ] 1 1 0 Xh' },
      { case: 'with a zero column', kind: 'raster-transform', needle: '[ 3 0 0 4 1 6 ] 1 1 0 Xh', replacement: '[ 0 0 1 4 1 6 ] 1 1 0 Xh' },
      { case: 'under a transparency', kind: 'object-transparency', needle: 'q\r0 1 0 0 0 Xy\r', replacement: 'q\r0 0.5 0 1 0 Xy\r' },
    ] as const)('leaves out a CMYK raster $case and the clipping group it was the only item of', ({ kind, needle, replacement }) => {
      const bytes = edited(nativeBytes, needle, replacement);
      const read = readNative(bytes, date);
      expect(read.document).toStrictEqual(withoutDesignItem(4));
      expect(read.skipped).toStrictEqual([
        { kind: 'emptied-group', count: 1, firstOffset: offsetOf(bytes, '0 Ae\rq\r') },
        { kind, count: 1, firstOffset: lastLine(bytes, '%AI5_File:') },
      ]);
      expect(refusal(bytes)).toMatchObject({ illustratorReason: `native-${kind}` });
    });

    // An upright placement reads as bounds, whose sides are the scales times the pixel counts.
    it.each([
      { case: 'of no pixels', size: '0 0', placement: '[ 3 0 0 4 1 6 ]', bytes: 3, planes: new Uint8Array() },
      { case: 'whose width rounds to 0 at native precision', size: '1 1', placement: '[ 0.00000000001 0 0 4 1 6 ]', bytes: 7, planes: new Uint8Array(5) },
    ])('leaves out an upright raster $case', ({ size, placement, bytes, planes }) => {
      const pixels = Uint8Array.of(1, 2, 3, 4, 128);
      const written = '[ 3 0 0 4 1 6 ] 0 0 1 1 1 1 8 4 1 18 1 0 4 4 0 0\r%%BeginData: 7\rXI\n';
      const at = offsetOf(nativeBytes, written) + written.length;
      expect(nativeBytes.subarray(at, at + pixels.length)).toStrictEqual(pixels);
      const emptied = Uint8Array.of(...nativeBytes.subarray(0, at), ...planes, ...nativeBytes.subarray(at + pixels.length));
      const sized = edited(emptied, written, `${placement} 0 0 ${size} ${size} 8 4 1 18 1 0 4 4 0 0\r%%BeginData: ${String(bytes)}\rXI\n`);
      const native = edited(sized, '[ 3 0 0 4 1 6 ] 1 1 0 Xh', `${placement} ${size} 0 Xh`);
      const read = readNative(native, date);
      expect(read.document).toStrictEqual(withoutDesignItem(4));
      expect(read.skipped).toStrictEqual([
        { kind: 'emptied-group', count: 1, firstOffset: offsetOf(native, '0 Ae\rq\r') },
        { kind: 'raster-transform', count: 1, firstOffset: lastLine(native, '%AI5_File:') },
      ]);
    });

    it('reads a CMYK raster after the alpha-is-shape line', () => {
      const read = readNative(edited(nativeBytes, 'q\r0 1 0 0 0 Xy\r', 'q\r0 1 0 0 1 Xy\r'), date);
      expect(read.document).toStrictEqual(shapedRaster);
      expect(read.skipped).toStrictEqual([]);
    });

    // The fill in effect is not the raster's colorant, which is refused whether or not the raster's placement also has no area.
    it('refuses a spot raster placed without area and without its colorant in effect as the fill', () => {
      const bytes = edited(
        edited(nativeBytes, '[ 7 0 0 8 5 14 ] 1 1 3 Xh', '[ 7 14 4 8 5 14 ] 1 1 3 Xh'),
        '0.2 0 0 0 (White) 0 x\r0 1 0 0 0 Xy\r0 J 0 j 1 w 10 M []0 d\r0 XR\r%AI5_File:',
        '0 0 0 1 k\r0 1 0 0 0 Xy\r0 J 0 j 1 w 10 M []0 d\r0 XR\r%AI5_File:',
      );
      const error = thrown(() => readNative(bytes, date));
      expect(error).toBeInstanceOf(UnsupportedFeatureError);
      expect(error).toHaveProperty('message', expect.stringMatching(/unsupported native spot raster/u));
    });

    // The page draws a spot raster with overprint where the fill overprint before it is 1 O; the path after the raster still reads its own overprint line.
    // Placed without area too, it counts once, by its overprint, which its lines give first.
    it('leaves out a spot raster drawn with overprint once, placed without area or not', () => {
      const overprinted = edited(nativeBytes, '0 O\r0.2 0 0 0 (White) 0 x\r', '1 O\r0.2 0 0 0 (White) 0 x\r');
      for (const bytes of [overprinted, edited(overprinted, '[ 7 0 0 8 5 14 ] 1 1 3 Xh', '[ 7 14 4 8 5 14 ] 1 1 3 Xh')]) {
        const read = readNative(bytes, date);
        expect(read.document).toStrictEqual(withoutDesignItem(2));
        expect(read.skipped).toStrictEqual([{ kind: 'raster-overprint', count: 1, firstOffset: offsetOf(bytes, '%AI5_File:') }]);
        const error = refusal(bytes);
        expect(error).toBeInstanceOf(UnsupportedFeatureError);
        expect(error).toMatchObject({ illustratorReason: 'native-raster-overprint' });
        expect(error).toHaveProperty('message', expect.stringMatching(atOffset(offsetOf(bytes, '%AI5_File:'))));
      }
    });

    // The overprint set before the raster left out stays in effect for the group's path, which sets none.
    it('keeps the fill overprint set before a spot raster left out in effect after it', () => {
      const bytes = edited(
        edited(nativeBytes, '0 O\r0.2 0 0 0 (White) 0 x\r', '1 O\r0.2 0 0 0 (White) 0 x\r'),
        'u\r4 As\r0 O\r0 0.5 0 0 k\r',
        'u\r4 As\r0 0.5 0 0 k\r',
      );
      const overprintedGroup = {
        kind: 'group',
        opacity: 0.5,
        items: [{ kind: 'path', geometry, fill: { paint: { kind: 'process', cmyk: [0, 0.5, 0, 0] }, overprint: true } }],
      } as const;
      const expected = normalizeModel({
        ...document,
        layers: document.layers.map(layer =>
          layer.name === 'Design'
            ? { ...layer, items: layer.items.flatMap((item, at): Array<Item> => (at === 2 ? [] : at === 3 ? [overprintedGroup] : [item])) }
            : layer,
        ),
      });
      const read = readNative(bytes, date);
      expect(read.document).toStrictEqual(expected);
      expect(read.skipped).toStrictEqual([{ kind: 'raster-overprint', count: 1, firstOffset: offsetOf(bytes, '%AI5_File:') }]);
    });

    // This package writes no overprint line before a CMYK raster, so the fill overprint a path sets before it must not reach it.
    it('reads a CMYK raster written after a path that fills with overprint', () => {
      const overprinted: IllustratorDocument = {
        ...document,
        layers: [
          {
            name: 'Design',
            items: [
              { kind: 'path', geometry, fill: { paint: { kind: 'process', cmyk: [0, 0.5, 0, 0] }, overprint: true } },
              {
                kind: 'raster',
                width: 1,
                height: 1,
                bounds: { x: 1, y: 2, width: 3, height: 4 },
                color: { space: 'cmyk', samples: new Uint8Array([1, 2, 3, 4]) },
                alpha: new Uint8Array([128]),
              },
            ],
          },
        ],
      };
      const read = readNative(writeNative(overprinted).bytes, date);
      expect(read.document).toStrictEqual(normalizeModel(overprinted));
      expect(read.skipped).toStrictEqual([]);
    });

    // The raster is in a process colour and placed without area, and counts once, by its colour, which its lines give first.
    it('leaves out a raster in a named process colour once, placed without area or not', () => {
      const process = edited(nativeBytes, '1 [0.2 0 0 0 /DeviceCMYK (White) /Separation] XC', '1 [0.2 0 0 0 /DeviceCMYK (placeholder) /Process] XC');
      for (const bytes of [process, edited(process, '[ 7 0 0 8 5 14 ] 1 1 3 Xh', '[ 7 14 4 8 5 14 ] 1 1 3 Xh')]) {
        const read = readNative(bytes, date);
        expect(read.document).toStrictEqual(withoutDesignItem(2));
        expect(read.skipped).toStrictEqual([{ kind: 'raster-colour', count: 1, firstOffset: offsetOf(bytes, '%AI5_File:') }]);
      }
    });

    // Files saved by Illustrator at compatibility 17 write the swatch's own colour as the fill before its raster; each edit breaks one condition of reading the raster as a tint of the swatch.
    describe('a raster that tints a process swatch', () => {
      const tinted: IllustratorDocument = {
        ...document,
        layers: [
          {
            name: 'Design',
            items: [
              {
                kind: 'raster',
                width: 2,
                height: 1,
                bounds: { x: 1, y: 2, width: 6, height: 4 },
                color: { space: 'process', swatch: { name: 'Ｋ', cmyk: [0, 0, 0, 1] }, samples: Uint8Array.of(41, 255) },
                alpha: Uint8Array.of(128, 0),
              },
            ],
          },
        ],
      };
      const bytes = writeNative(tinted).bytes;
      const declaration = '1 [0 0 0 1 /DeviceCMYK (Ｋ) /Process] XC';
      const fill = '0 O\r0 0 0 1 (Ｋ) 0 0 Xk\r0 1 0 0 0 Xy';

      it('reads the swatch and the ink amounts', () => {
        const read = readNative(bytes, date);
        expect(read.document).toStrictEqual(normalizeModel(tinted));
        expect(read.skipped).toStrictEqual([]);
      });

      it.each([
        {
          case: 'a swatch at part tint',
          native: edited(edited(bytes, fill, fill.replace('1 (', '0.5 (')), declaration, declaration.replace('1 /D', '0.5 /D')),
          kind: 'raster-colour',
        },
        { case: 'another fill in effect', native: edited(bytes, fill, fill.replace('0 0 0 1', '0 0 0 0.5')), kind: 'raster-colour' },
        { case: 'a spot fill in effect', native: edited(bytes, fill, '0 O\r0 0 0 1 (Ｋ) 0 x\r0 1 0 0 0 Xy'), kind: 'raster-colour' },
        { case: 'a fill that overprints', native: edited(bytes, fill, fill.replace('0 O', '1 O')), kind: 'raster-colour' },
        { case: 'no fill set', native: edited(bytes, fill, '0 O\r0 1 0 0 0 Xy'), kind: 'raster-colour' },
        { case: 'a name that is not UTF-8', native: edited(bytes, declaration, declaration.replace('Ｋ', String.raw`\202\152`)), kind: 'raster-colour' },
        { case: 'a placement without area', native: edited(bytes, '[ 3 0 0 4 1 6 ] 2 1 2 Xh', '[ 3 6 1.5 3 1 6 ] 2 1 2 Xh'), kind: 'raster-transform' },
      ] as const)('leaves out one with $case', ({ native, kind }) => {
        const read = readNative(native, date);
        expect(read.document.layers.map(layer => layer.items)).toStrictEqual([[]]);
        expect(read.skipped.map(entry => [entry.kind, entry.count])).toStrictEqual([[kind, 1]]);
      });

      it('reads one mirrored by its matrix', () => {
        const read = readNative(edited(bytes, '[ 3 0 0 4 1 6 ] 2 1 2 Xh', '[ -3 0 0 4 7 6 ] 2 1 2 Xh'), date);
        expect(read.document.layers.map(layer => layer.items)).toStrictEqual([
          [
            {
              kind: 'raster',
              locked: false,
              width: 2,
              height: 1,
              matrix: [-6, 0, 0, 4, 7, 2],
              color: { space: 'process', swatch: { name: 'Ｋ', cmyk: [0, 0, 0, 1] }, samples: Uint8Array.of(41, 255), samplesAre: 'ink' },
              alpha: Uint8Array.of(128, 0),
            },
          ],
        ]);
        expect(read.skipped).toStrictEqual([]);
      });
    });

    it('refuses a process raster with four components', () => {
      const bytes = edited(nativeBytes, '/DeviceCMYK XN', '1 [0 0 0 1 /DeviceCMYK (placeholder) /Process] XC');
      const error = thrown(() => readNative(bytes, date));
      expect(error).toBeInstanceOf(UnsupportedFeatureError);
      expect(error).toHaveProperty('message', expect.stringMatching(atOffset(offsetOf(bytes, '[ 3 0 0 4 1 6 ] 1 1 0 Xh'))));
    });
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

// Native data with `count` artboards in a row, 200 points apart.
const many = (count: number): Uint8Array =>
  withArtboards(
    savedNative([[]], date),
    Array.from({ length: count }, (_, index) => artboardEntry({ left: index * 200, bottom: 0, right: index * 200 + 100, top: 70 })),
    [0, 0, 100, 70],
  );

// An artboard entry with an array of one dictionary, closed by keyed lines, before its own closing line.
const nested = (lines: ReadonlyArray<string>): Array<string> => [
  ...lines.slice(0, -1),
  '%_/Array :',
  '%_/Dictionary :',
  '%_0 /Int (Placeholder) ,',
  '%_; (Inner) ,',
  '%_; (Outer) ,',
  ...lines.slice(-1),
];

describe('several artboards', () => {
  // Three artboards whose order is neither by position nor by size, the second of them selected and in the cropmarks, so that coordinates measured from the first, from the selected one or from the cropmarks all differ.
  const front = { left: -40.5, bottom: 12.25, right: 59.5, top: 82.25 };
  const back = { left: 200.75, bottom: -150.5, right: 260.75, top: -110.5, name: 'Back', selected: true };
  const side = { left: -300, bottom: 300.125, right: -250, top: 330.125 };
  const three = (body: ReadonlyArray<string>, cropmarks: readonly [number, number, number, number] = [200.75, -150.5, 260.75, -110.5]): Uint8Array =>
    withArtboards(savedNative([body], date), [front, back, side].map(artboardEntry), cropmarks);
  const body = [
    ...blackFill,
    ...savedPath(
      [
        [-38.5, 15.25],
        [-18.5, 15.25],
        [-18.5, 35.25],
      ],
      ['f'],
    ),
    ...savedPath(
      [
        [202.75, -147.5],
        [222.75, -147.5],
        [222.75, -127.5],
      ],
      ['f'],
    ),
  ];

  it('reads every artboard in array order, each corner and every item measured from the first artboard', () => {
    const { document: read, nativeOrigin } = readNative(three(body), date);
    expect(read.artboards).toStrictEqual([
      { x: 0, y: 0, width: 100, height: 70 },
      { x: 241.25, y: -162.75, width: 60, height: 40, name: 'Back' },
      { x: -259.5, y: 287.875, width: 50, height: 30 },
    ]);
    expect(read.layers[0]?.items).toStrictEqual([
      {
        kind: 'path',
        locked: false,
        geometry: {
          subpaths: [
            {
              start: [2, 3],
              segments: [
                { kind: 'line', to: [22, 3], anchor: 'corner' },
                { kind: 'line', to: [22, 23], anchor: 'corner' },
              ],
              closed: true,
            },
          ],
          fillRule: 'nonzero',
        },
        fill: { paint: black, overprint: false },
      },
      // On the second artboard, still measured from the first: 202.75 + 40.5 and -147.5 - 12.25.
      {
        kind: 'path',
        locked: false,
        geometry: {
          subpaths: [
            {
              start: [243.25, -159.75],
              segments: [
                { kind: 'line', to: [263.25, -159.75], anchor: 'corner' },
                { kind: 'line', to: [263.25, -139.75], anchor: 'corner' },
              ],
              closed: true,
            },
          ],
          fillRule: 'nonzero',
        },
        fill: { paint: black, overprint: false },
      },
    ]);
    expect(nativeOrigin).toBeUndefined();
  });

  // The model's origin is the first artboard's lower-left corner, so the origin the reader names is that artboard's, wherever the cropmarks are.
  it.each([
    { case: 'at the native origin', first: { left: 0, bottom: 0, right: 100, top: 70 }, origin: 'artboard-bottom-left' },
    { case: 'below the native origin', first: { left: 0, bottom: -70, right: 100, top: 0 }, origin: 'artboard-top-left' },
    { case: 'away from the native origin', first: { left: 0.5, bottom: 0, right: 100.5, top: 70 }, origin: undefined },
  ] as const)('names the origin of a first artboard $case when the cropmarks are the second', ({ first, origin }) => {
    const bytes = withArtboards(savedNative([[]], date), [first, back].map(artboardEntry), [200.75, -150.5, 260.75, -110.5]);
    expect(readNative(bytes, date).nativeOrigin).toBe(origin);
  });

  it('reads the cropmarks when they are the first artboard as when they are another', () => {
    expect(readNative(three(body, [-40.5, 12.25, 59.5, 82.25]), date).document).toStrictEqual(readNative(three(body), date).document);
  });

  it.each([
    { case: 'match no artboard', cropmarks: [200.75, -150.5, 260.75, -110.25] },
    { case: 'take the edges of one artboard in another order', cropmarks: [200.75, -110.5, 260.75, -150.5] },
  ] as const)('refuses cropmarks that $case', ({ cropmarks }) => {
    const bytes = three(body, cropmarks);
    const error = thrown(() => readNative(bytes, date));
    expect(error).toBeInstanceOf(UnsupportedFeatureError);
    expect(error).toMatchObject({ name: 'UnsupportedFeatureError', reason: undefined });
    expect(error).toHaveProperty('message', expect.stringMatching(atOffset(offsetOf(bytes, '%AI3_Cropmarks'))));
  });

  // An entry that lacks or repeats a position point, or holds a dictionary of its own, places no artboard the reader can trust.
  const entry = artboardEntry(back);
  // Each refusal names the line it is at: the second entry's opening line, the second of its PositionPoint1 points, or the dictionary inside it.
  it.each([
    {
      case: 'no PositionPoint2',
      lines: entry.filter(line => !line.includes('PositionPoint2') && !line.startsWith('%_260.75')),
      at: (bytes: Uint8Array): number => offsetAfter(bytes, '%_; ,\r'),
    },
    {
      case: 'a second PositionPoint1',
      lines: [...entry.slice(0, 4), ...entry.slice(2, 4), ...entry.slice(4)],
      at: (bytes: Uint8Array): number => lastLine(bytes, '%_200.75 -110.5 /RealPointRelToROrigin\r'),
    },
    {
      case: 'a dictionary inside it',
      lines: [...entry.slice(0, 2), '%_/Dictionary :', '%_; ,', ...entry.slice(2)],
      at: (bytes: Uint8Array): number => lastLine(bytes, '%_/Dictionary :\r%_; ,'),
    },
  ])('refuses an artboard entry with $case', ({ lines, at }) => {
    const bytes = withArtboards(savedNative([[]], date), [artboardEntry(back), lines], [200.75, -150.5, 260.75, -110.5]);
    const error = thrown(() => readNative(bytes, date));
    expect(error).toBeInstanceOf(UnsupportedFeatureError);
    expect(error).toHaveProperty('message', expect.stringMatching(atOffset(at(bytes))));
  });

  // A structure inside an entry, closed by a keyed line, would otherwise end the walk early and leave artboards out unreported.
  it.each([
    { case: 'the second', at: 1 },
    { case: 'the first', at: 0 },
  ])('refuses an array closed by keyed lines inside $case artboard entry', ({ at }) => {
    const entries = [artboardEntry(front), artboardEntry(back)].map((lines, index) => (index === at ? nested(lines) : lines));
    const bytes = withArtboards(savedNative([body], date), entries, [-40.5, 12.25, 59.5, 82.25]);
    const error = thrown(() => readNative(bytes, date));
    expect(error).toBeInstanceOf(UnsupportedFeatureError);
    expect(error).toHaveProperty('message', expect.stringMatching(atOffset(offsetOf(bytes, '%_/Array :\r%_/Dictionary :\r%_0 /Int (Placeholder)'))));
  });

  // An array end line that names ArtboardArray in any other way is refused at that line, and position points with no artboard array around them at the first of them, so no artboard is left out.
  it.each([
    { end: '%_; (ArtboardArray) , ', at: '%_; (ArtboardArray) , ' },
    { end: '%_;  (ArtboardArray) ,', at: '%_;  (ArtboardArray) ,' },
    { end: '%_; (Artboards) ,', at: '%_ (PositionPoint1) ,' },
  ])('refuses artboard entries whose array ends with $end', ({ end, at }) => {
    const bytes = edited(three(body), '%_; (ArtboardArray) ,\r', `${end}\r`);
    const error = thrown(() => readNative(bytes, date));
    expect(error).toBeInstanceOf(UnsupportedFeatureError);
    expect(error).toHaveProperty('message', expect.stringMatching(atOffset(offsetOf(bytes, at))));
  });

  // Each edge is compared at native precision, so an entry written with an eleventh fractional digit is still the cropmarks' artboard.
  it('compares the cropmarks with an artboard one unit in the eleventh fractional digit wider at native precision', () => {
    const bytes = withArtboards(
      savedNative([[]], date),
      [artboardEntry({ left: 0, bottom: 0, right: 100.00000000001, top: 70 }), artboardEntry(back)],
      [0, 0, 100, 70],
    );
    expect(readNative(bytes, date).document.artboards[0]).toStrictEqual({ x: 0, y: 0, width: 100, height: 70 });
  });

  it('refuses cropmarks one unit in the tenth fractional digit narrower than every artboard', () => {
    const bytes = withArtboards(
      savedNative([[]], date),
      [artboardEntry({ left: 0, bottom: 0, right: 100.0000000001, top: 70 }), artboardEntry(back)],
      [0, 0, 100, 70],
    );
    expect(thrown(() => readNative(bytes, date))).toBeInstanceOf(UnsupportedFeatureError);
  });

  it.each([1e15, 999_999_999_999_999.9])('refuses a cropmark outside native precision at its offset (%s)', left => {
    const bytes = withArtboards(savedNative([[]], date), [artboardEntry(front), artboardEntry(back)], [left, 0, left + 100, 70]);
    const error = thrown(() => readNative(bytes, date));
    expect(error).toBeInstanceOf(ParseError);
    expect(error).toMatchObject({ offset: offsetOf(bytes, '%AI3_Cropmarks:') });
  });

  it('refuses an artboard edge outside native precision at the artboard offset', () => {
    const outside = { left: -1e15, bottom: 0, right: -1e15 + 100, top: 70 };
    const bytes = withArtboards(savedNative([[]], date), [artboardEntry(outside), artboardEntry(back)], [200.75, -150.5, 260.75, -110.5]);
    const error = thrown(() => readNative(bytes, date));
    expect(error).toBeInstanceOf(ParseError);
    expect(error).toMatchObject({ offset: offsetOf(bytes, '%_/Dictionary :\r%_0 /Bool (IsArtboardSelected) ,\r%_-1000000000000000 70') });
  });

  it('reads a 15-digit artboard width and refuses a 16-digit width at the artboard offset', () => {
    // The second artboard's x is half a unit at native precision, so it rounds to zero. The binary difference rounds up at the same precision.
    const page = (right: number): Uint8Array =>
      withArtboards(
        savedNative([[]], date),
        [artboardEntry({ left: 0.3, bottom: 0, right: 100.3, top: 70 }), artboardEntry({ left: 0.30000000005, bottom: 0, right, top: 70 })],
        [0.3, 0, 100.3, 70],
      );
    expect(readNative(page(999_999_999_999_999), date).document.artboards).toStrictEqual([
      { x: 0, y: 0, width: 100, height: 70 },
      { x: 0, y: 0, width: 999_999_999_999_999, height: 70 },
    ]);
    const bytes = page(1_000_000_000_000_000);
    const error = thrown(() => readNative(bytes, date));
    expect(error).toBeInstanceOf(ParseError);
    expect(error).toMatchObject({ offset: offsetOf(bytes, '%_/Dictionary :\r%_0 /Bool (IsArtboardSelected) ,\r%_0.30000000005 70') });
  });

  it('refuses a path coordinate that rounds outside native precision at the path offset', () => {
    const path = '999999999999999.9 0 m';
    const bytes = withArtboards(
      savedNative([[...blackFill, path, '20 0 L', '20 20 L', 'f']], date),
      [artboardEntry({ left: 0, bottom: 0, right: 100, top: 70 }), artboardEntry(back)],
      [0, 0, 100, 70],
    );
    const error = thrown(() => readNative(bytes, date));
    expect(error).toBeInstanceOf(ParseError);
    expect(error).toMatchObject({ offset: offsetOf(bytes, path) });
  });

  it.each([
    { case: 'right edge at its left edge', box: { ...back, right: 200.75 } },
    { case: 'top edge below its bottom edge', box: { ...back, top: -151 } },
  ])('refuses an artboard whose $case', ({ box }) => {
    const bytes = withArtboards(savedNative([[]], date), [artboardEntry(front), artboardEntry(box)], [-40.5, 12.25, 59.5, 82.25]);
    expect(thrown(() => readNative(bytes, date))).toBeInstanceOf(UnsupportedFeatureError);
  });

  // An artboard section the reader cannot parse exactly is refused, never read around, so no artboard is left out and no cropmarks stand in for an array.
  const backLines = artboardEntry(back);
  const otherArray = ['%_/Array :', ...backLines].map(line => `${line}\r`).join('');
  it.each([
    { case: 'document data whose end line has a trailing space', edit: ['%AI9_EndDocumentData\r', '%AI9_EndDocumentData \r'] },
    { case: 'document data without its end line', edit: ['%AI9_EndDocumentData\r', ''] },
    { case: 'a point key after a tab', edit: ['%_ (PositionPoint1) ,\r', '%_\t(PositionPoint1) ,\r'] },
    { case: 'a point line with a tab before its kind', edit: ['82.25 /RealPointRelToROrigin\r', '82.25\t/RealPointRelToROrigin\r'] },
    {
      case: 'a second artboard array whose end line has a trailing space',
      edit: ['%_; (ArtboardArray) ,\r', `%_; (ArtboardArray) ,\r${otherArray}%_; (ArtboardArray) , \r`],
    },
    { case: 'a second artboard array', edit: ['%_; (ArtboardArray) ,\r', `%_; (ArtboardArray) ,\r${otherArray}%_; (ArtboardArray) ,\r`] },
    {
      case: 'the artboard array inside another dictionary',
      edit: ['%_/Array :\r%_/Dictionary :\r%_0 /Bool', '%_/Dictionary :\r%_/Array :\r%_/Dictionary :\r%_0 /Bool'],
      also: ['%_; (ArtboardArray) ,\r', '%_; (ArtboardArray) ,\r%_; (Placeholder) ,\r'],
    },
    { case: 'a Name key after a tab', edit: ['(Back) /UnicodeString (Name) ,', '(Back) /UnicodeString\t(Name) ,'] },
    { case: 'a second Name', edit: ['%_(Back) /UnicodeString (Name) ,\r', '%_(Back) /UnicodeString (Name) ,\r%_(Wrong) /UnicodeString (Name) ,\r'] },
    {
      case: 'a default-name flag that contradicts itself',
      edit: ['%_0 /Bool (IsArtboardDefaultName) ,\r', '%_0 /Bool (IsArtboardDefaultName) ,\r%_1 /Bool (IsArtboardDefaultName) ,\r'],
    },
    { case: 'no Name and a default-name flag of 0', edit: ['%_(Back) /UnicodeString (Name) ,\r', ''] },
    { case: 'no default-name flag', edit: ['%_0 /Bool (IsArtboardDefaultName) ,\r', ''] },
  ])('refuses $case', ({ edit, also }) => {
    const [needle, replacement] = edit;
    const once = edited(three(body), needle ?? '', replacement ?? '');
    const bytes = also === undefined ? once : edited(once, also[0] ?? '', also[1] ?? '');
    for (const mode of ['skip', 'refuse'] as const) {
      const error = thrown(() => readNative(bytes, date, mode));
      expect(error).toBeInstanceOf(UnsupportedFeatureError);
      expect(error).toMatchObject({ name: 'UnsupportedFeatureError', reason: undefined });
    }
  });

  it('refuses an artboard array with no artboard', () => {
    const bytes = withArtboards(savedNative([[]], date), [], [0, 0, 100, 70]);
    expect(thrown(() => readNative(bytes, date))).toBeInstanceOf(UnsupportedFeatureError);
  });

  describe('count', () => {
    // The entries are counted before any of them is read, so the 1001st is refused for the count whatever it holds.
    it('refuses 1001 artboards whose last holds a dictionary of its own with ResourceLimitError', () => {
      const entries = Array.from({ length: 1001 }, (_, index) => artboardEntry({ left: index * 200, bottom: 0, right: index * 200 + 100, top: 70 }));
      const last = entries[1000] ?? [];
      entries[1000] = [...last.slice(0, -1), '%_/Dictionary :', '%_0 /Int (Placeholder) ,', '%_; ,', ...last.slice(-1)];
      const error = thrown(() => readNative(withArtboards(savedNative([[]], date), entries, [0, 0, 100, 70]), date));
      expect(error).toBeInstanceOf(ResourceLimitError);
      expect(error).toMatchObject({ illustratorReason: 'native-artboard-count' });
    });

    it('reads 1000 artboards', () => {
      const read = readNative(many(1000), date).document.artboards;
      expect(read).toHaveLength(1000);
      expect(read[999]).toStrictEqual({ x: 199_800, y: 0, width: 100, height: 70 });
    });

    it('refuses 1001 artboards with ResourceLimitError', () => {
      const error = thrown(() => readNative(many(1001), date));
      expect(error).toBeInstanceOf(ResourceLimitError);
      expect(error).toMatchObject({ illustratorReason: 'native-artboard-count' });
    });
  });
});

// A bleed line written in another way, or twice, would leave a bleed side read as 0 unreported.
describe('bleed', () => {
  const bled = writeNative({ ...document, layers: [] }).bytes;
  it.each([
    { case: 'after a tab', replacement: '%_3\t/Real (BleedLeftValue) ,\r' },
    { case: 'twice', replacement: '%_3 /Real (BleedLeftValue) ,\r%_4 /Real (BleedLeftValue) ,\r' },
  ])('refuses a bleed line written $case', ({ replacement }) => {
    const bytes = edited(bled, '%_3 /Real (BleedLeftValue) ,\r', replacement);
    expect(thrown(() => readNative(bytes, date))).toBeInstanceOf(UnsupportedFeatureError);
  });

  it('reads the bleed it wrote', () => {
    expect(readNative(bled, date).document.bleed).toStrictEqual({ left: 3, right: 3, top: 3, bottom: 3 });
  });
});

// With one artboard the cropmarks place it and give the native origin, as they did when the model held one artboard; the entry's position points are checked but place nothing.
describe('one artboard', () => {
  it('measures from the cropmarks when the entry is a little to the right of them', () => {
    const bytes = withArtboards(
      savedNative(
        [
          [
            ...blackFill,
            ...savedPath(
              [
                [6e-11, 3],
                [20, 3],
                [20, 20],
              ],
              ['f'],
            ),
          ],
        ],
        date,
      ),
      [artboardEntry({ left: 4e-11, bottom: 0, right: 100, top: 70 })],
      [0, 0, 100, 70],
    );
    const read = readNative(bytes, date);
    expect(read.document.artboards).toStrictEqual([{ x: 0, y: 0, width: 100, height: 70 }]);
    expect(read.document.layers[0]?.items[0]).toHaveProperty('geometry.subpaths.0.start', [1e-10, 3]);
    expect(read.nativeOrigin).toBe('artboard-bottom-left');
  });

  it('measures from the cropmarks when the entry is elsewhere', () => {
    const bytes = edited(
      savedNative(
        [
          [
            ...blackFill,
            ...savedPath(
              [
                [12, 23],
                [32, 23],
                [32, 43],
              ],
              ['f'],
            ),
          ],
        ],
        date,
      ),
      '%AI3_Cropmarks: 0 0 100 70',
      '%AI3_Cropmarks: 10 20 110 90',
    );
    const read = readNative(bytes, date);
    expect(read.document.artboards).toStrictEqual([{ x: 0, y: 0, width: 100, height: 70 }]);
    expect(read.document.layers[0]?.items[0]).toHaveProperty('geometry.subpaths.0.start', [2, 3]);
    expect(read.nativeOrigin).toBeUndefined();
  });
});

// Native data with one artboard named A.
const singleArtboard = (): Uint8Array =>
  withArtboards(savedNative([[]], date), [artboardEntry({ left: 0, bottom: 0, right: 100, top: 70, name: 'A' })], [0, 0, 100, 70]);

// Artboard data in the document data but outside its artboard array would be an artboard left out, so it is refused.
describe('artboard data outside the artboard array', () => {
  const stray = artboardEntry({ left: 200, bottom: 0, right: 300, top: 70, name: 'B' })
    .map(line => `${line}\r`)
    .join('');
  it.each([
    { case: 'a dictionary after the array', needle: '%_; (ArtboardArray) ,\r', replacement: `%_; (ArtboardArray) ,\r${stray}` },
    { case: 'a dictionary before the array', needle: '%_/Array :\r%_/Dictionary :\r%_0 /Bool', replacement: `${stray}%_/Array :\r%_/Dictionary :\r%_0 /Bool` },
    {
      case: 'a position point after the array',
      needle: '%_; (ArtboardArray) ,\r',
      replacement: '%_; (ArtboardArray) ,\r%_400 70 /RealPointRelToROrigin\r%_ (PositionPoint1) ,\r',
    },
  ])('refuses $case', ({ needle, replacement }) => {
    const bytes = edited(singleArtboard(), needle, replacement);
    expect(thrown(() => readNative(bytes, date))).toBeInstanceOf(UnsupportedFeatureError);
  });
});

// A name that spells a key the artboard section uses is text, not that key, so the writer's output reads back.
describe('names that spell artboard keys', () => {
  const named = (changes: Partial<IllustratorDocument>, layerName = 'Art'): IllustratorDocument => ({
    artboards: [{ width: 100, height: 70, name: 'Board' }],
    bleed: 3,
    layers: [
      {
        name: layerName,
        items: [{ kind: 'path', geometry, fill: { paint: { kind: 'spot', spot: { name: 'Spot', alternate: { space: 'cmyk', components: [0, 0, 0, 1] } } } } }],
      },
    ],
    lastModified: date,
    ...changes,
  });
  it.each([
    { case: 'an artboard named BleedLeftValue', model: named({ artboards: [{ width: 100, height: 70, name: 'BleedLeftValue' }] }) },
    { case: 'an artboard named ArtboardArray', model: named({ artboards: [{ width: 100, height: 70, name: 'ArtboardArray' }] }) },
    { case: 'a layer named BleedLeftValue', model: named({}, 'BleedLeftValue') },
    { case: 'a layer named PositionPoint1', model: named({}, 'PositionPoint1') },
    { case: 'a title BleedTopValue', model: named({ title: 'BleedTopValue' }) },
    {
      case: 'a spot named BleedRightValue',
      model: named({
        layers: [
          {
            name: 'Art',
            items: [
              {
                kind: 'path',
                geometry,
                fill: { paint: { kind: 'spot', spot: { name: 'BleedRightValue', alternate: { space: 'cmyk', components: [0, 0, 0, 1] } } } },
              },
            ],
          },
        ],
      }),
    },
  ])('reads back the writer output for $case', ({ model }) => {
    expect(readNative(writeNative(model).bytes, date).document).toStrictEqual(normalizeModel(model));
  });

  it('reads a layer named PositionPoint1 in native data without document data', () => {
    const text = new TextDecoder().decode(writeNative(named({}, 'PositionPoint1')).bytes);
    const start = text.indexOf('%AI9_BeginDocumentData\r');
    const end = text.indexOf('%AI9_EndDocumentData\r') + '%AI9_EndDocumentData\r'.length;
    const bytes = encoder.encode(`${text.slice(0, start)}${text.slice(end)}`);
    expect(readNative(bytes, date).document.layers.map(layer => layer.name)).toStrictEqual(['PositionPoint1']);
  });
});

// Registration paint lines, whose operand counts down from full ink.
const registrationFill = (operand: string, name = '[Registration]'): string => `1 1 1 1 (${name}) ${operand} Xs`;
const registrationStroke = (operand: string, name = '[Registration]'): string => `1 1 1 1 (${name}) ${operand} XS`;
const registration = (tint: number): Paint => ({ kind: 'registration', tint });

describe('registration', () => {
  const passer = '0 0 0.2 0 ([Passer]) 0 x';

  // The native operand counts down from full ink: 1 is tint 0 and 0.7 is tint 0.3, which a reader taking the operand as the tint would read as 0.7.
  it.each([
    { operand: '1', label: '0', tint: 0 },
    { operand: '0.7', label: '0.3', tint: 1 - 0.7 },
    { operand: '0', label: '1', tint: 1 },
  ])('reads a registration fill and stroke at native tint $operand as tint $label', ({ operand, tint }) => {
    expect(read(fillAndStroke(registrationFill(operand), registrationStroke(operand)))).toStrictEqual([[painted(registration(tint), registration(tint))]]);
  });

  it('reads a registration name outside ASCII into the document, and none for the default name', () => {
    const named = readNative(
      savedNative([fillAndStroke(registrationFill('0', '[レジストレーション]'), registrationStroke('1', '[レジストレーション]'))], date),
      date,
    );
    expect(named.document.registrationName).toBe('[レジストレーション]');
    const standard = readNative(savedNative([fillAndStroke(registrationFill('0'), registrationStroke('1'))], date), date);
    expect('registrationName' in standard.document).toBe(false);
  });

  it('gives no registration name when only a hidden object paints registration', () => {
    const bytes = savedNative(
      [[...blackFill, '1 Xw', registrationFill('0', '[Passer]'), ...savedPath(first, ['f']), '0 Xw', '0 0 0 1 k', ...savedPath(second, ['f'])]],
      date,
    );
    const result = readNative(bytes, date);
    expect('registrationName' in result.document).toBe(false);
    expect(result.skipped).toStrictEqual([{ kind: 'hidden-object', count: 1, firstOffset: offsetOf(bytes, '1 10 m') }]);
  });

  it('refuses registration components other than 1 1 1 1 as unsupported at their line', () => {
    const line = '1 1 1 0.5 ([Registration]) 0 Xs';
    const bytes = savedNative([[...blackFill, line, ...savedPath(first, ['f'])]], date);
    const error = thrown(() => readNative(bytes, date));
    expect(error).toBeInstanceOf(UnsupportedFeatureError);
    expect(error).toHaveProperty('message', expect.stringMatching(atOffset(lineStart(bytes, line))));
  });

  it.each([
    { case: 'an empty name', line: '1 1 1 1 () 0 Xs' },
    { case: 'a name that is not UTF-8', line: String.raw`1 1 1 1 (\377) 0 Xs` },
    { case: 'a name with a bell (U+0007)', line: String.raw`1 1 1 1 (Reg\007) 0 Xs` },
  ])('refuses a registration paint of $case, which the model cannot hold, as unsupported at its line', ({ line }) => {
    const bytes = savedNative([[...blackFill, line, ...savedPath(first, ['f'])]], date);
    const error = thrown(() => readNative(bytes, date));
    expect(error).toBeInstanceOf(UnsupportedFeatureError);
    expect(error).toHaveProperty('message', expect.stringMatching(atOffset(lineStart(bytes, line))));
  });

  it.each(['1.0000000001', '-0.0000000001'])('refuses the native tint operand %s at its line', operand => {
    const bytes = savedNative([[...blackFill, registrationFill(operand), ...savedPath(first, ['f'])]], date);
    const error = thrown(() => readNative(bytes, date));
    expect(error).toBeInstanceOf(ParseError);
    expect(error).toMatchObject({ illustratorReason: 'native-spot-range', offset: lineStart(bytes, registrationFill(operand)) });
  });

  it('reads the native tint operand 1.0 as tint 0', () => {
    expect(read([...blackFill, registrationFill('1.0'), ...savedPath(first, ['f'])])).toStrictEqual([[filled([first], registration(0))]]);
  });

  it('refuses a second registration name at its line, even on a hidden object', () => {
    const second = registrationStroke('0', '[Passer]');
    const bytes = savedNative(
      [
        [...blackFill, registrationFill('0'), ...savedPath(first, ['f'])],
        ['1 Xw', '0 R', defaultStyle, second, ...savedPath(third, ['s']), '0 Xw'],
      ],
      date,
    );
    const error = thrown(() => readNative(bytes, date));
    expect(error).toBeInstanceOf(ParseError);
    expect(error).toMatchObject({ illustratorReason: 'native-spot-identity', offset: lineStart(bytes, second) });
  });

  it.each([
    { order: 'before', body: [...blackFill, passer, ...savedPath(first, ['f']), registrationFill('0', '[Passer]'), ...savedPath(second, ['f'])] },
    { order: 'after', body: [...blackFill, registrationFill('0', '[Passer]'), ...savedPath(second, ['f']), passer, ...savedPath(first, ['f'])] },
  ])('refuses a kept spot with the registration name painted $order it, at the spot', ({ body }) => {
    const bytes = savedNative([body], date);
    const error = thrown(() => readNative(bytes, date));
    expect(error).toBeInstanceOf(ParseError);
    expect(error).toMatchObject({ illustratorReason: 'native-spot-identity', offset: lineStart(bytes, passer) });
  });

  it('refuses the first of two kept spots with the registration name, at its line', () => {
    const bytes = savedNative(
      [[...blackFill, passer, ...savedPath(first, ['f']), registrationFill('0', '[Passer]'), ...savedPath(second, ['f']), passer, ...savedPath(third, ['f'])]],
      date,
    );
    const error = thrown(() => readNative(bytes, date));
    expect(error).toBeInstanceOf(ParseError);
    expect(error).toMatchObject({ illustratorReason: 'native-spot-identity', offset: lineStart(bytes, passer) });
  });

  // The spot's bell (U+0007) decodes to U+FFFD, so its name is the registration name though its bytes differ.
  it('refuses a kept spot whose bytes decode to the registration name, at the spot', () => {
    const bell = String.raw`0 0 0.2 0 (Reg\007) 0 x`;
    const bytes = savedNative(
      [[...blackFill, bell, ...savedPath(first, ['f']), registrationFill('0', String.raw`Reg\357\277\275`), ...savedPath(second, ['f'])]],
      date,
    );
    const error = thrown(() => readNative(bytes, date));
    expect(error).toBeInstanceOf(ParseError);
    expect(error).toMatchObject({ illustratorReason: 'native-spot-identity', offset: lineStart(bytes, bell) });
  });

  it('reads a spot with the registration name when only a hidden object paints registration', () => {
    const bytes = savedNative(
      [[...blackFill, passer, ...savedPath(first, ['f']), '1 Xw', registrationFill('0', '[Passer]'), ...savedPath(second, ['f']), '0 Xw']],
      date,
    );
    expect(readNative(bytes, date).document.layers[0]?.items).toStrictEqual([
      filled([first], { kind: 'spot', spot: { name: '[Passer]', alternate: { space: 'cmyk', components: [0, 0, 0.2, 0] } }, tint: 1 }),
    ]);
  });

  it('refuses a kept raster swatch with the registration name, at its raster declaration', () => {
    const model: IllustratorDocument = {
      artboards: [{ width: 100, height: 70 }],
      registrationName: 'Passy',
      layers: [
        {
          name: 'Marks',
          items: [
            { kind: 'path', geometry, fill: { paint: { kind: 'registration' } } },
            {
              kind: 'raster',
              width: 1,
              height: 1,
              bounds: { x: 5, y: 6, width: 7, height: 8 },
              color: { space: 'process', swatch: { name: 'Passer', cmyk: [0, 0, 0, 1] }, samples: Uint8Array.of(9) },
              alpha: Uint8Array.of(255),
            },
          ],
        },
      ],
      lastModified: date,
    };
    let bytes = writeNative(model).bytes;
    expect(readNative(bytes, date).document.registrationName).toBe('Passy');
    while (offsetOf(bytes, '(Passy)') !== -1) {
      bytes = edited(bytes, '(Passy)', '(Passer)');
    }
    const error = thrown(() => readNative(bytes, date));
    expect(error).toBeInstanceOf(ParseError);
    expect(error).toMatchObject({ illustratorReason: 'native-spot-identity', offset: lineStart(bytes, '(Passer) /Process] XC') });
  });

  it('refuses a spot raster after a registration fill as unsupported', () => {
    const bytes = edited(nativeBytes, '0 O\r0.2 0 0 0 (White) 0 x\r', `0 O\r${registrationFill('0')}\r`);
    const error = thrown(() => readNative(bytes, date));
    expect(error).toBeInstanceOf(UnsupportedFeatureError);
    expect(error).toHaveProperty('message', expect.stringMatching(/unsupported native spot raster/u));
  });
});

const gold = { name: 'Gold', alternate: { space: 'cmyk', components: [0, 0.3, 0.9, 0.1] } } as const;
const sky = { name: 'Sky', alternate: { space: 'rgb', components: [0.2, 0.6, 1], nativeCmyk: [0.8, 0.3, 0, 0] } } as const;
// Three stops with asymmetric midpoints, a spot at tint 0.3 and a spot with an RGB alternate, so that a midpoint read from the neighbouring line, a tint read as its complement or a twin left unread changes the model.
const rampStops = [
  { offset: 0, midpoint: 0.3, color: { kind: 'process', cmyk: [1, 0, 0, 0] } },
  { offset: 0.4, midpoint: 0.7, color: { kind: 'spot', spot: gold, tint: 0.3 } },
  { offset: 1, color: { kind: 'spot', spot: sky } },
] as const;
const shadedPath = (start: readonly [number, number], end: readonly [number, number], stops: LinearGradient['stops'] = rampStops): PathItem => ({
  kind: 'path',
  geometry,
  fill: { paint: { kind: 'gradient', gradient: { shape: { kind: 'linear', start, end }, stops, name: 'Ramp' } } },
});
const yellowPath: PathItem = { kind: 'path', geometry, fill: { paint: { kind: 'process', cmyk: [0, 0, 1, 0] } } };
const shadedModel = (...items: ReadonlyArray<Item>): IllustratorDocument => ({
  artboards: [{ width: 100, height: 70 }],
  layers: [{ name: 'Art', items }],
  lastModified: date,
});
const shadedText = new TextDecoder().decode(writeNative(shadedModel(shadedPath([1, 2], [9, 7]), yellowPath)).bytes);
const lineOf = (text: string, pattern: RegExp): string => {
  const line = pattern.exec(text)?.[0];
  if (line === undefined) {
    throw new Error(`fixture text has no line matching ${String(pattern)}`);
  }
  return line;
};
const bgLine = lineOf(shadedText, /^1 \(Ramp\) [^\r]* Bg$/mu);
const xmLine = lineOf(shadedText, /^[^\r]* Xm$/mu);
// A token moved by one unit of its last written digit.
const nudged = (token: string): string => formatNativeNumber(Number(token) + 1e-10);
const withToken = (line: string, index: number, token: string): string => line.split(' ').with(index, token).join(' ');
// The native byte at which each mode refuses the text as unsupported, or what else it does.
const refusals = (text: string): ReadonlyArray<number | string> =>
  (['skip', 'refuse'] as const).map(mode => {
    const error = thrown(() => readNative(encoder.encode(text), date, mode));
    const at = error instanceof UnsupportedFeatureError ? /native byte (\d+)\b/u.exec(error.message)?.[1] : undefined;
    return at === undefined ? `not refused as unsupported: ${String(error)}` : Number(at);
  });
// The offset of the line of the text that holds `needle`, once for each mode.
const atLine = (text: string, needle: string): ReadonlyArray<number> => {
  const offset = lineStart(encoder.encode(text), needle);
  return [offset, offset];
};
const replaced = (text: string, needle: string, replacement: string): string => {
  if (!text.includes(needle)) {
    throw new Error(`fixture text is missing ${JSON.stringify(needle)}`);
  }
  return text.replace(needle, replacement);
};
// The stop lines of the Ramp definition and their twins, from the end of the ramp back.
const skyStop = '0.8 0.3 0 0 (Sky) 0 3 1 6 50 100 %_BS';
const skyTwin = '%_0.8 0.3 0 0 0.2 0.6 1 (Sky) 0 1 4 1 6 50 100 Bs';
const goldStop = '0 0.3 0.9 0.1 (Gold) 0.7 3 1 6 70 40 %_BS';
const cyanStop = '1 0 0 0 1 1 6 30 0 %_BS';
// A stop line followed by the twin that repeats it.
const withTwin = (line: string): string => `${line}\r%_${line.slice(0, -' %_BS'.length)} Bs`;
const rampDefinition = `%AI5_BeginGradient: (Ramp)\r(Ramp) 0 3 Bd\r[\r${skyStop}\r${skyTwin}\r${withTwin(goldStop)}\r${withTwin(cyanStop)}\rBD\r%AI5_EndGradient\r`;
// The stops of the first path's gradient as read from `text`.
const readStops = (text: string): LinearGradient['stops'] | undefined => {
  const item = readNative(encoder.encode(text), date).document.layers[0]?.items[0];
  return item?.kind === 'path' && item.fill?.paint.kind === 'gradient' ? item.fill.paint.gradient.stops : undefined;
};

// A box `width` wide under a ramp along x extends `width` along it.
const narrowBox = (width: number): Subpath => ({
  start: [0, 0],
  segments: [
    { kind: 'line', to: [width, 0] },
    { kind: 'line', to: [width, 10] },
    { kind: 'line', to: [0, 10] },
  ],
});
const acrossBox: LinearGradient = { shape: { kind: 'linear', start: [0, 5], end: [10, 5] }, stops: rampStops, name: 'Ramp' };

// The entries of every map and set the read makes, for layers that each hold paths filled with one gradient of spot stops.
const entriesFor = ({ stops: count, layers, paths }: { readonly stops: number; readonly layers: number; readonly paths: number }): number => {
  const stops = Array.from({ length: count }, (_, index) => ({
    offset: index / 100,
    ...(index === count - 1 ? null : { midpoint: 0.5 }),
    color: { kind: 'spot', spot: { ...gold, name: `Gold ${String(index)}` } } as const,
  }));
  const items = Array.from({ length: paths }, () => shadedPath([1, 2], [9, 7], stops));
  const model = { ...shadedModel(), layers: Array.from({ length: layers }, (_, index) => ({ name: `Layer ${String(index)}`, items })) };
  const bytes = writeNative(model).bytes;
  const set = vi.spyOn(Map.prototype, 'set');
  const add = vi.spyOn(Set.prototype, 'add');
  const read = readNative(bytes, date);
  const entries = set.mock.calls.length + add.mock.calls.length;
  set.mockRestore();
  add.mockRestore();
  expect(read.document).toStrictEqual(normalizeModel(model));
  return entries;
};

describe('gradient fills', () => {
  it('reads the written form back as the model and reports no unknown block once every definition is used', () => {
    const model = shadedModel(shadedPath([1, 2], [9, 7]), shadedPath([10, 0], [0, 10]), yellowPath);
    const read = readNative(writeNative(model).bytes, date);
    expect(read.document).toStrictEqual(normalizeModel(model));
    expect(read.unknownBlocks).toStrictEqual([]);
    const fill = read.document.layers[0]?.items[0];
    expect(fill?.kind === 'path' ? fill.fill : undefined).toStrictEqual({
      paint: {
        kind: 'gradient',
        gradient: {
          shape: { kind: 'linear', start: [2.25, 0], end: [10.25, 5] },
          stops: [
            { offset: 0, midpoint: 0.3, color: { kind: 'process', cmyk: [1, 0, 0, 0] } },
            { offset: 0.4, midpoint: 0.7, color: { kind: 'spot', spot: gold, tint: 1 - 0.7 } },
            { offset: 1, color: { kind: 'spot', spot: sky, tint: 1 } },
          ],
          name: 'Ramp',
        },
      },
      overprint: false,
    });
  });

  it('reads the ends of a ramp written under the top-left native origin', () => {
    const model = shadedModel(shadedPath([1.2345, 2], [9, 7.0001]));
    expect(readNative(writeNative(model, { nativeOrigin: 'artboard-top-left' }).bytes, date).document).toStrictEqual(normalizeModel(model));
  });

  it('reads an end of 0.1 + 0.2 back as 0.3, as normalizeModel gives it', () => {
    const model = shadedModel(shadedPath([0, 2], [0, 0.1 + 0.2]));
    const read = readNative(writeNative(model).bytes, date).document;
    expect(read).toStrictEqual(normalizeModel(model));
    const item = read.layers[0]?.items[0];
    expect(
      item?.kind === 'path' && item.fill?.paint.kind === 'gradient' && item.fill.paint.gradient.shape.kind === 'linear'
        ? item.fill.paint.gradient.shape.end
        : undefined,
    ).toStrictEqual([0, 0.3]);
  });

  it.each([
    { case: 'an unknown definition type', from: '(Ramp) 0 3 Bd', to: '(Ramp) 2 3 Bd', at: '(Ramp) 2 3 Bd' },
    { case: 'a count below its stops', from: '(Ramp) 0 3 Bd', to: '(Ramp) 0 2 Bd', at: '1 0 0 0 1 1 6 30 0 %_BS' },
    { case: 'a count above its stops', from: '(Ramp) 0 3 Bd', to: '(Ramp) 0 4 Bd', at: '(Ramp) 0 4 Bd' },
    { case: 'a gradient with no definition', from: '\rBb\r1 (Ramp)', to: '\rBb\r1 (Other)', at: '1 (Other)' },
    { case: 'a Bg flag other than 1', from: '\rBb\r1 (Ramp)', to: '\rBb\r2 (Ramp)', at: '2 (Ramp)' },
    { case: 'a yOrigin other than 0', from: bgLine, to: withToken(bgLine, 3, '1'), at: withToken(bgLine, 3, '1') },
    { case: 'a Bg matrix other than identity', from: bgLine, to: withToken(bgLine, 7, '0.5'), at: withToken(bgLine, 7, '0.5') },
    { case: 'an aspect ratio other than 1', from: bgLine, to: withToken(bgLine, 12, '2'), at: withToken(bgLine, 12, '2') },
    {
      case: 'stop operands other than 1 6',
      from: '1 0 0 0 1 1 6 30 0 %_BS\r%_1 0 0 0 1 1 6 30 0 Bs',
      to: '1 0 0 0 1 2 6 30 0 %_BS\r%_1 0 0 0 1 2 6 30 0 Bs',
      at: '1 0 0 0 1 2 6 30 0 %_BS',
    },
    {
      case: 'a gray stop',
      from: '1 0 0 0 1 1 6 30 0 %_BS\r%_1 0 0 0 1 1 6 30 0 Bs',
      to: '0.5 0 1 6 30 0 %_BS\r%_0.5 0 1 6 30 0 Bs',
      at: '0.5 0 1 6 30 0 %_BS',
    },
    { case: 'a stop and its twin that disagree', from: '%_1 0 0 0 1 1 6 30 0 Bs', to: '%_1 0 0 0 1 1 6 31 0 Bs', at: '%_1 0 0 0 1 1 6 31 0 Bs' },
    { case: 'an RGB twin with another tint', from: '(Sky) 0 1 4 1 6', to: '(Sky) 0.5 1 4 1 6', at: '(Sky) 0.5 1 4 1 6' },
    {
      case: 'stops that fall along the ramp',
      from: '1 0 0 0 1 1 6 30 0 %_BS\r%_1 0 0 0 1 1 6 30 0 Bs',
      to: '1 0 0 0 1 1 6 30 50 %_BS\r%_1 0 0 0 1 1 6 30 50 Bs',
      at: '0 0.3 0.9 0.1 (Gold) 0.7 3 1 6 70 40 %_BS',
    },
    {
      case: 'a single stop',
      from: `(Ramp) 0 3 Bd\r[\r${skyStop}\r${skyTwin}\r${withTwin(goldStop)}\r`,
      to: '(Ramp) 0 1 Bd\r[\r',
      at: '(Ramp) 0 1 Bd',
    },
    {
      case: 'a midpoint one unit below 13',
      from: withTwin(cyanStop),
      to: withTwin('1 0 0 0 1 1 6 12.9999999999 0 %_BS'),
      at: '1 0 0 0 1 1 6 12.9999999999 0 %_BS',
    },
    {
      case: 'a midpoint one unit above 87',
      from: withTwin(goldStop),
      to: withTwin('0 0.3 0.9 0.1 (Gold) 0.7 3 1 6 87.0000000001 40 %_BS'),
      at: '0 0.3 0.9 0.1 (Gold) 0.7 3 1 6 87.0000000001 40 %_BS',
    },
    {
      case: 'a ramp point one unit above 100',
      from: `${skyStop}\r${skyTwin}`,
      to: `${skyStop.replace(' 100 ', ' 100.0000000001 ')}\r${skyTwin.replace(' 100 ', ' 100.0000000001 ')}`,
      at: skyStop.replace(' 100 ', ' 100.0000000001 '),
    },
    {
      case: 'a last stop whose midpoint is not 50',
      from: `${skyStop}\r${skyTwin}`,
      to: `${skyStop.replace(' 50 100 ', ' 60 100 ')}\r${skyTwin.replace(' 50 100 ', ' 60 100 ')}`,
      at: skyStop.replace(' 50 100 ', ' 60 100 '),
    },
    { case: 'an RGB twin with another CMYK component', from: skyTwin, to: skyTwin.replace('%_0.8 ', '%_0.7 '), at: skyTwin.replace('%_0.8 ', '%_0.7 ') },
    { case: 'an RGB twin with another name', from: skyTwin, to: skyTwin.replace('(Sky)', '(Skye)'), at: skyTwin.replace('(Sky)', '(Skye)') },
    { case: 'an RGB twin with another ramp point', from: skyTwin, to: skyTwin.replace(' 100 Bs', ' 99 Bs'), at: skyTwin.replace(' 100 Bs', ' 99 Bs') },
    { case: 'a definition named twice', from: rampDefinition, to: `${rampDefinition}${rampDefinition}`, at: bgLine },
    { case: 'a Bd line under another name', from: '(Ramp) 0 3 Bd', to: '(Other) 0 3 Bd', at: '(Other) 0 3 Bd' },
    { case: 'a definition that does not end in %AI5_EndGradient', from: 'BD\r%AI5_EndGradient\r', to: 'BD\r%AI5_EndGradients\r', at: '%AI5_EndGradients' },
    // The gradient path's own 0 O is the first in the layer.
    { case: 'an overprinting gradient path', from: '0 Xw\r4 As\r0 O\r', to: '0 Xw\r4 As\r1 O\r', at: 'Bb' },
    { case: 'a gradient path that clips', from: 'Xm\rf\r0 BB', to: 'Xm\rh\rW\rn\r0 BB', at: 'h\rW\rn\r0 BB' },
  ])('refuses $case at its line under either mode', ({ from, to, at }) => {
    const text = replaced(shadedText, from, to);
    expect(refusals(text)).toStrictEqual(atLine(text, at));
  });

  it.each([
    { case: 'tint operand', stop: '0 0.3 0.9 0.1 (Gold) 1.0000000001 3 1 6 70 40 %_BS', from: goldStop },
    { case: 'process component', stop: '1 0 -0.0000000001 0 1 1 6 30 0 %_BS', from: cyanStop },
  ])('refuses a stop whose $case is outside 0 to 1 as malformed at its line', ({ stop, from }) => {
    const native = encoder.encode(replaced(shadedText, withTwin(from), withTwin(stop)));
    const error = thrown(() => readNative(native, date));
    expect(error).toBeInstanceOf(ParseError);
    expect(error).toMatchObject({ offset: startOf(native, stop) });
  });

  it('round trips one native unit of extent', () => {
    const model = shadedModel({ kind: 'path', geometry: { subpaths: [narrowBox(1e-10)] }, fill: { paint: { kind: 'gradient', gradient: acrossBox } } });
    const written = writeNative(model).bytes;
    const read = readNative(written, date);
    expect(read.document).toStrictEqual(normalizeModel(model));
    expect(writeNative(read.document).bytes).toStrictEqual(written);
  });

  it('reads circular gradients and refuses a shifted highlight, an ellipse and printing steps', () => {
    const model = shadedModel({
      kind: 'path',
      geometry,
      fill: { paint: { kind: 'gradient', gradient: { shape: { kind: 'radial', center: [5, 5], radius: 3 }, stops: rampStops } } },
    });
    const written = writeNative(model, { nativeOrigin: 'artboard-top-left' }).bytes;
    const text = new TextDecoder().decode(written);
    expect(readNative(written, date).document).toStrictEqual(normalizeModel(model));
    for (const [from, to] of [
      ['0 0 0 0 Bh', '1 0 0 0 Bh'],
      ['3 0 0 -3 5 -65 Bm', '3 0 0 -4 5 -65 Bm'],
      ['3 0 0 -3 5 -65 Bm', '3 0 0 -3 5.1 -65 Bm'],
    ] as const) {
      const changed = replaced(text, from, to);
      expect(refusals(changed)).toStrictEqual(atLine(changed, to));
    }
    const steps = replaced(shadedText, 'Xm\rf', 'Xm\r1 2 Bc\r3 4 Bm\rf');
    expect(refusals(steps)).toStrictEqual(atLine(steps, '1 2 Bc'));
  });

  // Each end is within the native number range, but the ramp between them is about 1.8e15 times the path's extent, more than a Bg line can hold.
  it('refuses an Xm line whose ramp the native copy cannot hold as out of range at the line, under either mode', () => {
    const unitBox = {
      start: [0, 0],
      segments: [
        { kind: 'line', to: [1, 0] },
        { kind: 'line', to: [1, 1] },
        { kind: 'line', to: [0, 1] },
      ],
    } as const;
    const model = shadedModel({
      kind: 'path',
      geometry: { subpaths: [unitBox] },
      fill: { paint: { kind: 'gradient', gradient: { ...acrossBox, shape: { kind: 'linear', start: [0, 0], end: [1, 1] } } } },
    });
    const written = new TextDecoder().decode(writeNative(model).bytes);
    const huge = '1800000000000000 1800000000000000 0 0 -900000000000000 -900000000000000 Xm';
    const bytes = encoder.encode(replaced(written, lineOf(written, /^[^\r]* Xm$/mu), huge));
    for (const mode of ['skip', 'refuse'] as const) {
      const error = thrown(() => readNative(bytes, date, mode));
      expect(error).toBeInstanceOf(ParseError);
      expect(error).toMatchObject({ offset: lineStart(bytes, huge) });
    }
  });

  // A single point has no extent along any ramp, so unlike a solid path of one point it is refused rather than skipped.
  it('refuses a gradient path of a single point at its Bg line under either mode', () => {
    const text = replaced(shadedText, '0 0 m\r10 0 L\r10 10 L\r0 10 L\r0 0 L\rBb\r', '0 0 m\rBb\r');
    expect(refusals(text)).toStrictEqual(atLine(text, bgLine));
  });

  it('refuses a gradient name that is not UTF-8 text at its Bd line', () => {
    const text = shadedText.replaceAll('(Ramp)', String.raw`(Ramp\377)`);
    expect(refusals(text)).toStrictEqual(atLine(text, String.raw`(Ramp\377) 0 3 Bd`));
  });

  it('reads the midpoints 13 and 87 at the ends of their range', () => {
    const text = replaced(
      replaced(shadedText, withTwin(cyanStop), withTwin('1 0 0 0 1 1 6 13 0 %_BS')),
      withTwin(goldStop),
      withTwin('0 0.3 0.9 0.1 (Gold) 0.7 3 1 6 87 40 %_BS'),
    );
    expect(readStops(text)).toStrictEqual([
      { offset: 0, midpoint: 0.13, color: { kind: 'process', cmyk: [1, 0, 0, 0] } },
      { offset: 0.4, midpoint: 0.87, color: { kind: 'spot', spot: gold, tint: 1 - 0.7 } },
      { offset: 1, color: { kind: 'spot', spot: sky, tint: 1 } },
    ]);
  });

  it('reads transparency on a gradient and compound path and restores neutral before a clip', () => {
    const transparency = { opacity: 0.37, blendMode: 'Overlay', alphaIsShape: true } as const;
    const compound = { ...yellowPath, geometry: { subpaths: [square, square] }, transparency };
    const model = shadedModel({ kind: 'clipGroup', clip: geometry, items: [{ ...shadedPath([1, 2], [9, 7]), transparency }, compound] }, yellowPath);
    const bytes = writeNative(model).bytes;
    const read = readNative(bytes, date, 'refuse');
    expect(read.document).toStrictEqual(normalizeModel(model));
    expect(writeNative(read.document).bytes).toStrictEqual(bytes);
  });

  it('skips a gradient with an unsupported transparency operand', () => {
    const text = replaced(shadedText, '0 O\r0 1 0 0 0 Xy\r', '0 O\r0 0.5 0 1 0 Xy\r');
    const read = readNative(encoder.encode(text), date);
    expect(read.document).toStrictEqual(normalizeModel(shadedModel(yellowPath)));
    expect(read.skipped).toStrictEqual([{ kind: 'object-transparency', count: 1, firstOffset: lineStart(encoder.encode(text), '4 As') }]);
    const error = thrown(() => readNative(encoder.encode(text), date, 'refuse'));
    expect(error).toBeInstanceOf(UnsupportedFeatureError);
    expect(error).toMatchObject({ illustratorReason: 'native-object-transparency' });
  });

  it('refuses a gradient in a compound path at its Bb line', () => {
    const text = replaced(replaced(shadedText, '0 Xw\r4 As\r', '0 Xw\r0 Ae\r*u\r4 As\r'), '\r0 BB\r', '\r0 BB\r*U\r');
    expect(refusals(text)).toStrictEqual(atLine(text, 'Bb'));
  });

  it.each([
    { operand: 'origin', index: 2 },
    { operand: 'angle', index: 4 },
    { operand: 'length', index: 5 },
  ])('refuses a Bg line whose $operand is one unit off the one its ramp gives, at the line', ({ index }) => {
    const changed = withToken(bgLine, index, nudged(bgLine.split(' ')[index] ?? ''));
    const text = replaced(shadedText, bgLine, changed);
    expect(refusals(text)).toStrictEqual(atLine(text, changed));
  });

  it.each([0, 2, 5])('refuses an Xm line whose entry %i is one unit off at the first disagreement', index => {
    const changed = withToken(xmLine, index, nudged(xmLine.split(' ')[index] ?? ''));
    const text = replaced(shadedText, xmLine, changed);
    expect(refusals(text)).toStrictEqual(atLine(text, index === 0 ? bgLine : changed));
  });

  it('refuses an Xm that only scales and moves the frame, with the rotation left to the Bg angle', () => {
    const [a = '', b = '', , , e = '', f = ''] = xmLine.split(' ');
    const scale = formatNativeNumber(Math.sqrt(Number(a) * Number(a) + Number(b) * Number(b)));
    const changed = `${scale} 0 0 ${scale} ${e} ${f} Xm`;
    const text = replaced(shadedText, xmLine, changed);
    expect(refusals(text)).toStrictEqual(atLine(text, bgLine));
  });

  it('leaves the fill unset after a gradient, so a later path that sets none is refused', () => {
    // A process fill before the gradient sets the fill, which the path after the gradient would otherwise take.
    const magentaPath: PathItem = { kind: 'path', geometry, fill: { paint: { kind: 'process', cmyk: [0, 1, 0, 0] } } };
    const written = new TextDecoder().decode(writeNative(shadedModel(yellowPath, shadedPath([1, 2], [9, 7]), magentaPath)).bytes);
    const text = replaced(written, '0 O\r0 1 0 0 k\r', '0 O\r');
    expect(refusals(text)).toStrictEqual(atLine(text, 'f\rLB'));
    // With a fill line of its own, the last path reads.
    const last = text.lastIndexOf('0 O\r0 1 0 0 0 Xy');
    const filled = `${text.slice(0, last)}0 O\r0 0 1 0 k\r${text.slice(last + '0 O\r'.length)}`;
    expect(readNative(encoder.encode(filled), date).skipped).toStrictEqual([]);
  });

  it('reads past an unused radial definition and reports its block', () => {
    const spare = '%AI5_BeginGradient: (Spare)\r(Spare) 1 2 Bd\r[\rBD\r%AI5_EndGradient\r';
    const read = readNative(encoder.encode(replaced(shadedText, '%AI5_BeginGradient: (Ramp)', `${spare}%AI5_BeginGradient: (Ramp)`)), date);
    expect(read.document).toStrictEqual(normalizeModel(shadedModel(shadedPath([1, 2], [9, 7]), yellowPath)));
    expect(read.unknownBlocks).toStrictEqual(['%AI5_BeginGradient:']);
  });

  it.each([
    { more: 'layers', layers: 9, paths: 1 },
    { more: 'paths', layers: 1, paths: 9 },
  ])('records the spots of a gradient once, so that $more it fills add as many entries for 60 stops as for 10', ({ layers, paths }) => {
    const added = [10, 60].map(stops => entriesFor({ stops, layers, paths }) - entriesFor({ stops, layers: 1, paths: 1 }));
    expect(added[1]).toBe(added[0]);
    // The stops themselves are recorded, so that a count that missed them could not pass.
    expect(entriesFor({ stops: 60, layers: 1, paths: 1 }) - entriesFor({ stops: 10, layers: 1, paths: 1 })).toBeGreaterThanOrEqual(50);
  });

  // The first layer hides its gradient path, so a read that took the gradient's spots as checked there would pass the conflict in the second.
  it('checks the spots of a gradient in the first layer that keeps a path of it', () => {
    const shaded = shadedPath([1, 2], [9, 7]);
    const goldFill: PathItem = { kind: 'path', geometry, fill: { paint: { kind: 'spot', spot: { ...gold, name: 'Gild' }, tint: 0.5 } } };
    const model = {
      ...shadedModel(),
      layers: [
        { name: 'A', items: [shaded] },
        { name: 'B', items: [shaded, goldFill] },
      ],
    };
    const written = replaced(new TextDecoder().decode(writeNative(model).bytes), '0 Xw\r4 As\r', '0 Xw\r1 Xw\r4 As\r');
    const fill = '0.5 0.3 0.9 0.1 (Gold) 0.5 x';
    const bytes = encoder.encode(replaced(written, '0 0.3 0.9 0.1 (Gild) 0.5 x', fill));
    const error = thrown(() => readNative(bytes, date));
    expect(error).toBeInstanceOf(ParseError);
    expect(error).toMatchObject({ illustratorReason: 'native-spot-identity', offset: lineStart(bytes, fill) });
  });

  it('refuses a stop spot that conflicts with a kept fill spot of its name, under either mode', () => {
    const goldFill: PathItem = {
      kind: 'path',
      geometry,
      fill: { paint: { kind: 'spot', spot: { ...gold, name: 'Gild', alternate: { space: 'cmyk', components: [0, 0.5, 0.9, 0.1] } }, tint: 0.5 } },
    };
    const written = new TextDecoder().decode(writeNative(shadedModel(shadedPath([1, 2], [9, 7]), goldFill)).bytes);
    const fill = '0 0.5 0.9 0.1 (Gold) 0.5 x';
    const bytes = encoder.encode(replaced(written, '0 0.5 0.9 0.1 (Gild) 0.5 x', fill));
    for (const mode of ['skip', 'refuse'] as const) {
      const error = thrown(() => readNative(bytes, date, mode));
      expect(error).toBeInstanceOf(ParseError);
      expect(error).toMatchObject({ illustratorReason: 'native-spot-identity', offset: lineStart(bytes, fill) });
    }
  });

  it('refuses a stop spot and a kept fill spot whose different literal bytes decode to one name', () => {
    const goldFill: PathItem = { kind: 'path', geometry, fill: { paint: { kind: 'spot', spot: { ...gold, name: 'Gild' }, tint: 0.5 } } };
    const written = new TextDecoder().decode(writeNative(shadedModel(shadedPath([1, 2], [9, 7]), goldFill)).bytes);
    // Both \376 and \377 are invalid UTF-8, which decodes to U+FFFD.
    const stops = replaced(
      written,
      '(Gold) 0.7 3 1 6 70 40 %_BS\r%_0 0.3 0.9 0.1 (Gold)',
      String.raw`(Gold\376) 0.7 3 1 6 70 40 %_BS` + '\r%_0 0.3 0.9 0.1 ' + String.raw`(Gold\376)`,
    );
    const fill = String.raw`0 0.3 0.9 0.1 (Gold\377) 0.5 x`;
    const bytes = encoder.encode(replaced(stops, '0 0.3 0.9 0.1 (Gild) 0.5 x', fill));
    for (const mode of ['skip', 'refuse'] as const) {
      const error = thrown(() => readNative(bytes, date, mode));
      expect(error).toBeInstanceOf(ParseError);
      expect(error).toMatchObject({ illustratorReason: 'native-spot-identity', offset: lineStart(bytes, fill) });
    }
  });

  it('refuses a kept stop spot named as the registration paint, at its stop line', () => {
    const registered: PathItem = { kind: 'path', geometry, fill: { paint: { kind: 'registration' } } };
    const written = new TextDecoder().decode(writeNative(shadedModel(shadedPath([1, 2], [9, 7]), registered)).bytes);
    const stop = '0 0.3 0.9 0.1 ([Registration]) 0.7 3 1 6 70 40 %_BS';
    const bytes = encoder.encode(
      replaced(written, '0 0.3 0.9 0.1 (Gold) 0.7 3 1 6 70 40 %_BS\r%_0 0.3 0.9 0.1 (Gold)', `${stop}\r%_0 0.3 0.9 0.1 ([Registration])`),
    );
    for (const mode of ['skip', 'refuse'] as const) {
      const error = thrown(() => readNative(bytes, date, mode));
      expect(error).toBeInstanceOf(ParseError);
      expect(error).toMatchObject({ illustratorReason: 'native-spot-identity', offset: lineStart(bytes, stop) });
    }
  });
});

const readUnder = (native: Uint8Array, limits: Partial<NativeWorkLimits>) => () =>
  readNative(
    native,
    date,
    'skip',
    new NativeWork({ maxProcessedBytes: Number.POSITIVE_INFINITY, maxHeldBytes: Number.POSITIVE_INFINITY, stop: undefined, ...limits }),
  );

const strokeStyle = (dash: string): Array<string> => ['0 R', `0 J 0 j 1 w 10 M [${dash}]0 d`];
const blackPath = [...blackFill, ...savedPath(first, ['f'])];
const spotLine = '0.1 0.2 0.3 0.4 (Tidal) 0 x';
const paintedTwice = (one: string, other: string): Array<string> => [...blackPath, one, ...savedPath(second, ['f']), other, ...savedPath(third, ['f'])];
const strokedTwice = (dash: string): Array<string> => [
  ...blackPath,
  '0 0 0 1 K',
  ...[second, third].flatMap(points => [...strokeStyle(dash), ...savedPath(points, ['s'])]),
];
const tintedRasters = (count: number, color: RasterItem['color']): Uint8Array =>
  writeNative(
    shadedModel(...Array.from({ length: count }, (): Item => ({ kind: 'raster', width: 1, height: 1, bounds: { x: 1, y: 2, width: 3, height: 4 }, color }))),
  ).bytes;
const heldAtEnd = (...bodies: ReadonlyArray<ReadonlyArray<string>>): number => heldBy(savedNative(bodies, date)).end;

// The figures are those of the README: 768 bytes for an object, 144 for a line segment, 640 beside four for each character of the line for a colour definition, and 16 for each length of a dash.
describe('what the native read holds at its end', () => {
  it('holds none of the paints, dashes and transparency that no kept item uses', () => {
    // The path that uses the dash is left out for its transparency.
    const unused = ['0.5 0 0 0 k', spotLine, ...strokeStyle('1 2 3'), '0 0 0 1 K', '0 0.5 1 0 0 Xy', ...savedPath(second, ['b']), '0 1 0 0 0 Xy', '0 0 0 1 k'];
    expect(heldAtEnd([...blackPath, ...unused])).toBe(heldAtEnd(blackPath));
  });

  it('holds a spot definition for each line a kept item uses', () => {
    const other = '0.1 0.2 0.3 0.4 (Tidal) 0.5 x';
    const definitions = 2 * 640 + 4 * (spotLine.length + other.length);
    expect(heldAtEnd(paintedTwice(spotLine, other)) - heldAtEnd(paintedTwice('0 0 0 0.5 k', '0 0 0 0.6 k'))).toBe(definitions);
  });

  it('holds a dash pattern once for the paths of a layer that share it', () => {
    expect(heldAtEnd(strokedTwice('1 2 3 4 5 6 7 8 9 10')) - heldAtEnd(strokedTwice(''))).toBe(10 * 16);
    expect(heldAtEnd(strokedTwice('1 2 3'), strokedTwice('1 2 3')) - heldAtEnd(strokedTwice(''), strokedTwice(''))).toBe(2 * 3 * 16);
  });

  it('holds a process swatch for each kept raster that tints it', () => {
    const color: RasterItem['color'] = { space: 'process', swatch: { name: 'Passer', cmyk: [0, 0, 0, 1] }, samples: Uint8Array.of(9) };
    const definition = 640 + 4 * '1 [0 0 0 1 /DeviceCMYK (Passer) /Process] XC'.length;
    // The raster is an object with one sample.
    expect(heldBy(tintedRasters(2, color)).end - heldBy(tintedRasters(1, color)).end).toBe(768 + 1 + definition);
  });

  it('holds nothing of a layer whose blend mode leaves its items out', () => {
    const blended = [1, 20].map(count => [...repeated([spotLine, ...savedPath(third, ['f'])], count), '1 0.5 0 2 0 Xy', '0 0 Xd', '7 () XW']);
    const [one = 0, twenty = 0] = blended.map(body => heldAtEnd(body));
    expect(twenty).toBe(one);
    // The layer itself is all that an empty one holds too.
    expect(one).toBe(heldAtEnd([]));
  });

  it('holds nothing of the objects in a clipping group left out', () => {
    const filledClip = edited(nativeBytes, 'h\rW\rn\r', 'h\rW\rf\r');
    expect(readNative(filledClip, date).skipped).toMatchObject([{ kind: 'filled-clip', count: 1 }]);
    // The group, its clipping path of four segments and its raster.
    expect(heldBy(nativeBytes).end - heldBy(filledClip).end).toBe(3 * 768 + 4 * 144);
  });
});

// Recorded from the implementation: the least each limit may be for the read of the document above, with its spots, groups and rasters, of the shaded artwork, a gradient of spots and an opaque path, and of a spot raster of 200 by 200 samples whose colour plane the read inverts. They move when a charge or a held size of the native read, or a byte the writer writes for these models, does.
describe('the limits of the native read', () => {
  it.each([
    { name: 'the document', native: nativeBytes, processed: 31_142, held: 27_655 },
    { name: 'a gradient path', native: encoder.encode(shadedText), processed: 15_300, held: 19_119 },
    { name: 'an inverted raster', native: asKindTwo(planeNative(200)), processed: 53_324, held: 54_515 },
  ])('reads $name under $processed processed and $held held bytes and refuses one less of either', ({ native, processed, held }) => {
    expect(readUnder(native, { maxProcessedBytes: processed, maxHeldBytes: held })()).toStrictEqual(readNative(native, date));
    for (const [limits, reason] of [
      [{ maxProcessedBytes: processed - 1 }, 'max-processed-bytes'],
      [{ maxHeldBytes: held - 1 }, 'max-held-bytes'],
    ] as const) {
      expect(readUnder(native, limits)).toThrow(ResourceLimitError);
      expect(readUnder(native, limits)).toThrow(expect.objectContaining({ reason }));
    }
  });
});
