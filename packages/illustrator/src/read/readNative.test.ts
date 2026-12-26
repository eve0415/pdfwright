import type { IllustratorDocument, Item, PathItem, RasterItem } from '../model/illustratorDocument.ts';
import type { NativeWorkLimits } from './nativeWork.ts';

import { ParseError, ResourceLimitError, UnsupportedFeatureError } from '@pdfwright/core';
import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { writeNative } from '../native/writeNative.ts';
import { formatNativeNumber } from '../syntax/formatNativeNumber.ts';
import { heldBy } from '../testing/measuredWork.ts';
import { savedNative, savedPath, savedPluginArtWithSource } from '../testing/nativeBuilder.ts';
import { atOffset, edited, encoder, moved, offsetOf, thrown } from '../testing/nativeEdits.ts';
import { asKindTwo, date, designLb, document, geometry, nativeBytes, planeNative, shadedModel, shadedText } from '../testing/nativeFixtures.ts';
import { normalizeModel } from '../testing/normalizeModel.ts';
import { blackFill, first, fourth, repeated, second, third } from '../testing/savedArtwork.ts';

import { NativeWork } from './nativeWork.ts';
import { readNative } from './readNative.ts';

const [square] = geometry.subpaths;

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

describe('grammar of files saved by Illustrator', () => {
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

  it.each(refusalRows)('refuses $name with UnsupportedFeatureError at its line', ({ body, at }) => {
    const bytes = savedNative([[...lead, ...body]], date);
    const error = thrown(() => readNative(bytes, date));
    expect(error).toBeInstanceOf(UnsupportedFeatureError);
    expect(error).toMatchObject({ name: 'UnsupportedFeatureError', reason: undefined });
    expect(error).toHaveProperty('message', expect.stringMatching(atOffset(offsetOf(bytes, at))));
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
    { name: 'the document', native: nativeBytes, processed: 31_142, held: 27_685 },
    { name: 'a gradient path', native: encoder.encode(shadedText), processed: 15_300, held: 19_149 },
    { name: 'an inverted raster', native: asKindTwo(planeNative(200)), processed: 53_324, held: 54_687 },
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
