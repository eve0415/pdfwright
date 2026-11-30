import type { IllustratorDocument, Item, PathItem, RasterItem } from '../model/illustratorDocument.ts';
import type { NativeRecord } from './nativeTokenizer.ts';

import { ParseError, ResourceLimitError, UnsupportedFeatureError, pdfDate } from '@pdfwright/core';
import fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { formatNativeNumber } from '../native/formatNativeNumber.ts';
import { writeNative } from '../native/writeNative.ts';
import { normalizeModel } from '../testing/normalizeModel.ts';

import { tokenizeNative } from './nativeTokenizer.ts';
import { layerSpans, readNative } from './readNative.ts';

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
const white = { name: 'White', alternate: [0.2, 0, 0, 0] } as const;
const document: IllustratorDocument = {
  artboard: { width: 100, height: 70, bleed: 3, name: 'Board' },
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

  it('reads no artboard name when the native data marks it as the default name', () => {
    const native = edited(nativeBytes, '%_0 /Bool (IsArtboardDefaultName) ,', '%_1 /Bool (IsArtboardDefaultName) ,');
    expect(readNative(native, date).document.artboard).toStrictEqual({ width: 100, height: 70, bleed: { top: 3, right: 3, bottom: 3, left: 3 } });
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
    expect(readNative(native, date).document.artboard).toMatchObject({ name: 'Bo\u2029ard' });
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
      artboard: { width: 100, height: 70 },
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

  it('reads groups and clipping groups nested as deep as the writer allows', () => {
    let item: Item = { kind: 'path', geometry, fill: { paint: { kind: 'process', cmyk: [0, 0, 0, 1] } } };
    for (let level = 0; level < 128; level += 2) {
      item = { kind: 'group', items: [{ kind: 'clipGroup', clip: geometry, items: [item] }] };
    }
    const nested: IllustratorDocument = { artboard: { width: 100, height: 70 }, layers: [{ name: 'Nested', items: [item] }], lastModified: date };
    const read = readNative(writeNative(nested).bytes, date).document.layers[0]?.items[0];
    expect(read).toHaveProperty(`${'items.0.'.repeat(127)}kind`, 'clipGroup');
    expect(read).toHaveProperty(`${'items.0.'.repeat(128)}kind`, 'path');
  });

  it.each([129, 200_000])('rejects groups nested %i deep with ResourceLimitError', depth => {
    const empty: IllustratorDocument = { artboard: { width: 100, height: 70 }, layers: [{ name: 'Nested', items: [] }], lastModified: date };
    const text = new TextDecoder().decode(writeNative(empty).bytes);
    expect(text).toContain('0 Xw\rLB\r');
    const nested = text.replace('0 Xw\rLB\r', `0 Xw\r${'0 Ae\ru\r'.repeat(depth)}${'U\r'.repeat(depth)}LB\r`);
    expect(() => readNative(new TextEncoder().encode(nested), date)).toThrow(ResourceLimitError);
    expect(() => readNative(new TextEncoder().encode(nested), date)).toThrow(expect.objectContaining({ reason: 'native-group-depth' }));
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
  { name: 'a layer state whose fourth field is not 1', needle: designLb, replacement: '1 1 1 0 0 0 1 1 255 79 79 0 50 0 Lb', at: '1 1 1 0 0 0 1 1' },
  { name: 'a layer state whose thirteenth field is not 50', needle: designLb, replacement: '1 1 1 1 0 0 1 1 255 79 79 0 49 0 Lb', at: '1 1 1 1 0 0 1 1' },
  { name: 'a layer state with a sixteenth field', needle: designLb, replacement: `${designLb} 0`, at: '1 1 1 1 0 0 1 1' },
  { name: 'an unknown group opener', needle: '0 Ae\ru\r', replacement: '0 Ae\rv\r', at: 'v\r4 As' },
  { name: 'compound path members that end with different operators', needle: '0 0 L\rs\r*U', replacement: '0 0 L\rb\r*U', at: 'b\r*U' },
  { name: 'a compound path with no members', needle: '0 Ae\r*u\r', replacement: '0 Ae\r*u\r*U\r0 Ae\r*u\r', at: '*U\r0 Ae\r*u' },
  { name: 'a filled path with no fill paint', needle: '0.2 0 0 0 (White) 0.75 x\r', replacement: '', at: 'f\r0 Ae\r*u' },
  { name: 'a spot raster without a spot paint before it', needle: '0 O\r0.2 0 0 0 (White) 0 x\r', replacement: '', at: 'F\r%_/ArtDictionary' },
  // An escaped backslash leaves nothing to continue the name, so the CR after it ends the line.
  { name: 'a layer name split by a CR after an escaped backslash', needle: '(Design) Ln', replacement: '(Des\\\\\rign) Ln', at: '(Des\\\\\rign' },
] as const;

const parseRows = [
  { name: 'a layer without its end marker', needle: '%AI5_EndLayer--\r%%PageTrailer', replacement: '%%PageTrailer', at: `%AI5_BeginLayer\r${designLb}` },
  { name: 'a coordinate that is not a number', needle: '10 0 L', replacement: '1O 0 L', at: '1O 0 L' },
  { name: 'a layer name whose closing parenthesis is escaped', needle: '(Design) Ln', replacement: String.raw`(Design\) Ln`, at: String.raw`(Design\) Ln` },
] as const;

describe('layer spans', () => {
  // Each record is reached through a getter that counts the read, so a scan that restarts from the first record for each layer reads far more records than the native data holds.
  it('reads each record of a native copy with many layers a bounded number of times', () => {
    const layers = Array.from({ length: 64 }, (_, index) => ({ name: `Layer ${String(index)}`, items: [] }));
    const records = tokenizeNative(writeNative({ ...document, layers }).bytes);
    let reads = 0;
    const counted: ArrayLike<NativeRecord> = { length: records.length };
    for (const [index, record] of records.entries()) {
      Object.defineProperty(counted, index, {
        get: () => {
          reads += 1;
          return record;
        },
      });
    }
    const spans = layerSpans(counted);
    expect(spans.map(({ start, end }) => [records[start], records[end]].map(record => (record?.kind === 'line' ? record.text : undefined)))).toStrictEqual(
      layers.map(() => ['%AI5_BeginLayer', '%AI5_EndLayer--']),
    );
    expect(reads).toBeLessThanOrEqual(records.length + layers.length);
  });

  it('ends a layer at the last record and refuses a layer that no record closes', () => {
    const begin = { kind: 'line', text: '%AI5_BeginLayer', offset: 4 } as const;
    const end = { kind: 'line', text: '%AI5_EndLayer--', offset: 20 } as const;
    const other = { kind: 'line', text: '0 A', offset: 36 } as const;
    expect(layerSpans([other, begin, other, end])).toStrictEqual([{ start: 1, end: 3 }]);
    expect(() => layerSpans([other, begin, other])).toThrow(ParseError);
    expect(() => layerSpans([other, begin, other])).toThrow(expect.objectContaining({ offset: 4 }));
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

  it('refuses a path operator other than f, s and b by name', () => {
    const text = edited(nativeBytes, 'f\r0 Ae\r*u', 'F\r0 Ae\r*u');
    const error = thrown(() => readNative(text, date));
    expect(error).toBeInstanceOf(UnsupportedFeatureError);
    expect(error).toHaveProperty('message', expect.stringMatching(/operator F\b/u));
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
  const saved: IllustratorDocument = { artboard: { width: 100, height: 70 }, layers: [{ name: 'Art', items: [savedPath, savedRaster] }], lastModified: date };
  const savedBytes = writeNative(saved).bytes;

  // Left −30.25 and bottom 15.5 differ in sign and size, so adding instead of subtracting either corner, or taking one axis's corner for the other, moves every point.
  it('reads coordinates from the lower-left corner of an artboard away from the native origin', () => {
    const read = readNative(edited(savedBytes, '%AI3_Cropmarks: 0 0 100 70', '%AI3_Cropmarks: -30.25 15.5 69.75 85.5'), date);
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
    const text = edited(edited(savedBytes, '%AI3_Cropmarks: 0 0 100 70', '%AI3_Cropmarks: 0.1 0.1 100.1 70.1'), '\r2 3 m\r', '\r0.3 0.3 m\r');
    const read = readNative(text, date).document;
    expect([read.artboard.width, read.artboard.height]).toStrictEqual([100, 70]);
    expect(read.layers[0]?.items[0]).toHaveProperty('geometry.subpaths.0.start', [0.2, 0.2]);
  });

  // Illustrator writes more than ten fractional digits, which the writer cannot keep, so a coordinate on an axis whose corner is 0 is rounded too and reads the same after it is written again.
  it('rounds native coordinates to native precision on an axis whose corner is 0', () => {
    const text = edited(savedBytes, '\r2 3 m\r', '\r2.00000000001 3.00000000004 m\r');
    expect(readNative(text, date).document.layers[0]?.items[0]).toHaveProperty('geometry.subpaths.0.start', [2, 3]);
  });

  describe('restored x range', () => {
    // The artboard's left edge is −1, so the reader adds 1 to every native x and refuses a sum of 1e15 or more, which native numbers cannot hold.
    const leftShifted = edited(savedBytes, '%AI3_Cropmarks: 0 0 100 70', '%AI3_Cropmarks: -1 0 99 70');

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

  it('reads a raster without an alpha plane as opaque', () => {
    const expected: IllustratorDocument = { ...saved, layers: [{ name: 'Art', items: [savedPath, { ...savedRaster, alpha: Uint8Array.of(255) }] }] };
    expect(readNative(opaque, date).document).toStrictEqual(normalizeModel(expected));
  });

  // The four colour bytes would serve a raster four pixels wide, so only the size line, which still says one pixel, shows the placement is wrong.
  it.each([
    { case: 'with an alpha plane', bytes: savedBytes },
    { case: 'without an alpha plane', bytes: opaque },
  ])('refuses a raster $case whose placement size differs from its size line', ({ bytes }) => {
    const error = thrown(() => readNative(edited(bytes, '] 1 1 0 Xh', '] 4 1 0 Xh'), date));
    expect(error).toBeInstanceOf(UnsupportedFeatureError);
    expect(error).toMatchObject({ reason: 'native-raster-format' });
  });

  // Two pixels of CMYK take eight colour bytes; the data holds four.
  it('refuses a raster whose colour plane is not four bytes for each pixel', () => {
    const twoWide = edited(edited(opaque, '] 1 1 0 Xh', '] 2 1 0 Xh'), '] 0 0 1 1 1 1 8 4', '] 0 0 2 1 2 1 8 4');
    const error = thrown(() => readNative(twoWide, date));
    expect(error).toBeInstanceOf(ParseError);
    expect(error).toMatchObject({ offset: offsetOf(twoWide, 'XI\n') });
  });

  it('refuses native data with two artboards', () => {
    const second = edited(savedBytes, '/String (ArtboardUUID) ,\r', '/String (ArtboardUUID) ,\r%_(second) /String (ArtboardUUID) ,\r');
    const error = thrown(() => readNative(second, date));
    expect(error).toBeInstanceOf(UnsupportedFeatureError);
    expect(error).toMatchObject({ reason: 'native-artboards' });
  });

  it('refuses a second artboard dictionary that has no ArtboardUUID', () => {
    const second = edited(
      savedBytes,
      '%_; (ArtboardArray) ,\r',
      '%_/Dictionary :\r%_0 0 /RealPointRelToROrigin\r%_ (PositionPoint1) ,\r%_; ,\r%_; (ArtboardArray) ,\r',
    );
    const error = thrown(() => readNative(second, date));
    expect(error).toBeInstanceOf(UnsupportedFeatureError);
    expect(error).toMatchObject({ reason: 'native-artboards' });
  });

  // Artboards are counted in the document data only, so header text that spells an artboard key counts none.
  it('reads one artboard when the creator comment spells an ArtboardUUID entry', () => {
    expect(readNative(writeNative(saved, { creator: '/String (ArtboardUUID) ,' }).bytes, date).document).toStrictEqual(normalizeModel(saved));
  });

  // The model has no opacity, blending or knockout on a path, so only the neutral state line can be read.
  it.each(['0 0.5 0 0 0 Xy', '0 1 1 0 0 Xy', '0 1 0 0 1 Xy'])('refuses a path whose transparency line is %s', line => {
    const text = edited(savedBytes, '\r0 1 0 0 0 Xy\r', `\r${line}\r`);
    const error = thrown(() => readNative(text, date));
    expect(error).toBeInstanceOf(UnsupportedFeatureError);
    expect(error).toMatchObject({ reason: 'native-path-transparency' });
    expect(error).toHaveProperty('message', expect.stringMatching(new RegExp(String.raw`native byte ${String(offsetOf(text, line))}\b`, 'u')));
  });

  describe('properties', () => {
    // Coordinates and corners with up to 14 fractional digits cover values the writer could write and values only Illustrator writes; the exact decimal formatting the writer uses is the independent result.
    const decimal = fc
      .tuple(fc.integer({ min: -999_999_999_999, max: 999_999_999_999 }), fc.integer({ min: 0, max: 14 }))
      .map(([digits, places]) => (digits / 10 ** places).toFixed(places));

    it('reads every restored coordinate as the writer formats it', () => {
      fc.assert(
        fc.property(decimal, decimal, (x, left) => {
          const corner = Number(left);
          const text = edited(
            edited(savedBytes, '%AI3_Cropmarks: 0 0 100 70', `%AI3_Cropmarks: ${left} 0 ${String(corner + 100)} 70`),
            '\r2 3 m\r',
            `\r${x} 3 m\r`,
          );
          expect(readNative(text, date).document.layers[0]?.items[0]).toHaveProperty('geometry.subpaths.0.start', [
            Number(formatNativeNumber(Number(x) - corner)),
            3,
          ]);
        }),
      );
    });
  });
});
