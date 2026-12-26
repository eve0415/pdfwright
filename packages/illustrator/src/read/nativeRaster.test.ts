import type { IllustratorDocument, Item, RasterItem } from '../model/illustratorDocument.ts';

import { ParseError, UnsupportedFeatureError } from '@pdfwright/core';
import { latin1Text } from '@pdfwright/core/testing';
import { describe, expect, it } from 'vitest';

import { writeNative } from '../native/writeNative.ts';
import { MATRIX_PLACEMENTS, cornerRaster } from '../testing/matrixRasters.ts';
import { heldBy } from '../testing/measuredWork.ts';
import { atOffset, edited, lastLine, lineStart, offsetOf, thrown } from '../testing/nativeEdits.ts';
import { asKindTwo, date, document, geometry, nativeBytes, planeNative, white } from '../testing/nativeFixtures.ts';
import { normalizeModel } from '../testing/normalizeModel.ts';
import { refusal } from '../testing/savedArtwork.ts';

import { readNative } from './readNative.ts';

const shapedRaster = normalizeModel({
  ...document,
  layers: document.layers.map(layer => ({
    ...layer,
    items: layer.items.map(item =>
      item.kind === 'clipGroup' ? { ...item, items: item.items.map(child => ({ ...child, transparency: { alphaIsShape: true } })) } : item,
    ),
  })),
});

// The Design layer's items are a path, a compound path, a spot raster, a group and a clipping group around a CMYK raster.
const withoutDesignItem = (index: number): IllustratorDocument =>
  normalizeModel({
    ...document,
    layers: document.layers.map(layer => (layer.name === 'Design' ? { ...layer, items: layer.items.filter((_, at) => at !== index) } : layer)),
  });

const rasterOf = (native: Uint8Array): Item | undefined => readNative(native, date).document.layers[0]?.items[0];

describe('grammar of files saved by Illustrator', () => {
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
});

describe('skipped content', () => {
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
      expect(latin1Text(bytes)).toContain('\r[ 0 10 -6 0 40 50 ] 3 2 0 Xh\r');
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
        expect(read.skipped).toStrictEqual([{ kind: 'raster-color', count: 1, firstOffset: offsetOf(bytes, '%AI5_File:') }]);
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
          kind: 'raster-color',
        },
        { case: 'another fill in effect', native: edited(bytes, fill, fill.replace('0 0 0 1', '0 0 0 0.5')), kind: 'raster-color' },
        { case: 'a spot fill in effect', native: edited(bytes, fill, '0 O\r0 0 0 1 (Ｋ) 0 x\r0 1 0 0 0 Xy'), kind: 'raster-color' },
        { case: 'a fill that overprints', native: edited(bytes, fill, fill.replace('0 O', '1 O')), kind: 'raster-color' },
        { case: 'no fill set', native: edited(bytes, fill, '0 O\r0 1 0 0 0 Xy'), kind: 'raster-color' },
        { case: 'a name that is not UTF-8', native: edited(bytes, declaration, declaration.replace('Ｋ', String.raw`\202\152`)), kind: 'raster-color' },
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
});
