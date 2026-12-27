import type { ProcessSwatch, RasterItem, RasterMatrix, RasterPlacement } from '../model/illustratorDocument.ts';
import type { Cursor } from './nativeCursor.ts';
import type { LayerState } from './nativeGraphicState.ts';
import type { Unholdable } from './nativeUnholdable.ts';

import { InvalidArgumentError, ParseError } from '@pdfwright/core';

import { IllustratorUnsupportedFeatureError } from '../error/illustratorUnsupportedFeatureError.ts';
import { singularMatrix } from '../geometry/rasterMatrix.ts';
import { invertedSamples } from '../model/invertedSamples.ts';
import { swatchPlate } from '../model/processSwatch.ts';
import { decodeSpotName, pageColorantBytes, spotNameKey } from '../model/spotName.ts';
import { rasterWithoutArea } from '../syntax/rasterTokens.ts';

import { expectLine, peekLine } from './nativeCursor.ts';
import { colorDefinition, used } from './nativeGraphicState.ts';
import { holdItem } from './nativeHeld.ts';
import { real } from './nativeNumbers.ts';
import { cmykOf } from './nativePaints.ts';
import { objectState } from './nativeStateLines.ts';
import { matchLiteralLine, parseNativeLiteralBytes } from './nativeTokenizer.ts';
import { unsupported } from './nativeUnsupported.ts';

// A raster's source line: the path of its linked file, one PostScript literal string, and a flag.
const RASTER_SOURCE = [/^/u, /^ [01] XG$/u] as const;
// The raster colour declaration of a spot raster: one component in a Separation space with a CMYK alternate.
const SEPARATION_DECLARATION = [/^1 \[(\S+) (\S+) (\S+) (\S+) \/DeviceCMYK /u, /^ \/Separation\] XC$/u] as const;
// One component tinting a named process colour.
const PROCESS_DECLARATION = [/^1 \[(\S+) (\S+) (\S+) (\S+) \/DeviceCMYK /u, /^ \/Process\] XC$/u] as const;

// The swatch a one-component raster in a named process colour tints, when a raster in the model can hold it: one plate at full tint with a name in UTF-8, and the fill in effect, which those files write before the raster, knocking out in the same colour. Any other is left out, since the model has no raster colour for it.
const tintedSwatch = (process: ReadonlyArray<string>, state: LayerState, offset: number): ProcessSwatch | undefined => {
  const { name, nameBytes } = decodeSpotName(parseNativeLiteralBytes(process[5] ?? '', offset));
  const cmyk = cmykOf(process, offset);
  const { fill, overprintFill } = state.graphic;
  const painted =
    fill?.value.kind === 'process' &&
    fill.value.cmyk.every((component, index) => component === cmyk[index]) &&
    overprintFill === false &&
    !state.ambiguous.has('fill') &&
    !state.ambiguous.has('overprintFill');
  return painted && name !== '' && nameBytes === undefined && swatchPlate(cmyk) !== undefined ? { name, cmyk } : undefined;
};

// Whether a matrix read has no area as the native copy would write it again, where an entry the native copy cannot write is out of range.
const matrixWithoutArea = (matrix: RasterMatrix, size: { readonly width: number; readonly height: number }, offset: number): boolean => {
  try {
    return rasterWithoutArea(matrix, size);
  } catch (error) {
    if (error instanceof InvalidArgumentError) {
      throw new ParseError('native raster matrix is out of range', offset);
    }
    throw error;
  }
};

// A view of the native data as a plain array, whatever subclass of Uint8Array the Zstandard decoder returned.
const planeView = (plane: Uint8Array): Uint8Array => new Uint8Array(plane.buffer, plane.byteOffset, plane.length);

export const parseRaster = (cursor: Cursor, state: LayerState): RasterItem<Uint8Array> | Unholdable => {
  const transparency = used(state, 'transparency', cursor.at()).value;
  let unholdable: Unholdable | undefined =
    transparency.kind === 'other' ? { skip: 'object-transparency', description: `native raster under transparency ${transparency.line}` } : undefined;
  expectLine(cursor, '%AI5_File:');
  expectLine(cursor, '%AI5_BeginRaster');
  const source = cursor.takeRecord();
  if (matchLiteralLine(source.text, ...RASTER_SOURCE) === undefined) {
    throw unsupported('unsupported raster source', source.offset);
  }
  const declaration = cursor.takeRecord();
  const gray = declaration.text === '/DeviceGray XN';
  const separation = matchLiteralLine(declaration.text, ...SEPARATION_DECLARATION);
  const process = matchLiteralLine(declaration.text, ...PROCESS_DECLARATION);
  let spot: { readonly nameBytes: Uint8Array; readonly components: readonly [number, number, number, number] } | undefined;
  let swatch: ProcessSwatch | undefined;
  if (separation !== undefined) {
    spot = {
      nameBytes: parseNativeLiteralBytes(separation[5] ?? '', declaration.offset),
      components: cmykOf(separation, declaration.offset),
    };
    // In files saved by Illustrator 28 to 31, the page draws a spot raster with overprint exactly where the fill overprint in effect before it is 1 O, which a raster in the model cannot do. Those files set no overprint before a CMYK raster, and this package writes none there, so a CMYK raster knocks out whatever overprint an earlier path set.
    if (used(state, 'overprintFill', declaration.offset)) {
      unholdable ??= { skip: 'raster-overprint', description: 'native spot raster drawn with overprint' };
    }
  } else if (process !== undefined) {
    swatch = tintedSwatch(process, state, declaration.offset);
    if (swatch !== undefined) {
      state.swatches.set(swatch, colorDefinition(state, declaration));
    }
    if (swatch === undefined) {
      unholdable ??= { skip: 'raster-color', description: 'native raster in a named process colour' };
    }
  } else if (!gray && declaration.text !== '/DeviceCMYK XN') {
    throw unsupported(`unsupported raster colour ${declaration.text}`, declaration.offset);
  }
  const tinted = spot !== undefined || process !== undefined;
  const matrixLine = cursor.takeRecord();
  const matrix = /^\[ (\S+) (\S+) (\S+) (\S+) (\S+) (\S+) \] (\d+) (\d+) ([023]) Xh$/u.exec(matrixLine.text);
  const at = matrixLine.offset;
  // The kind field is 0 on gray and CMYK rasters and 2 or 3 on spot and process rasters, as observed in files saved by Illustrator 28 to 31 and in this package's output.
  if (matrix === null || tinted === (matrix[9] === '0')) {
    throw unsupported('unsupported native raster matrix', at);
  }
  const scaleX = real(matrix[1], at);
  const skewY = real(matrix[2], at);
  const skewX = real(matrix[3], at);
  const scaleY = real(matrix[4], at);
  const width = real(matrix[7], at);
  const height = real(matrix[8], at);
  const left = cursor.modelX(real(matrix[5], at), at);
  const top = cursor.modelY(real(matrix[6], at), at);
  // The native matrix N places sample (i, j), rows counted down, at N·(i, −j), so the image matrix of ISO 32000-1:2008, 8.9.4 is [T0·W T1·W T2·H T3·H T4 − T2·H T5 − T3·H], whose top-left corner is the native one.
  const [a, b, c, d] = [scaleX * width, skewY * width, skewX * height, scaleY * height];
  const matrixRead: RasterMatrix = [a, b, c, d, left - c, top - d];
  const placement: RasterPlacement =
    scaleX > 0 && scaleY > 0 && skewY === 0 && skewX === 0
      ? // The matrix places the raster's top edge; the model keeps its bottom edge.
        { bounds: { x: left, y: top - d, width: a, height: d } }
      : { matrix: matrixRead };
  // A placement without area, of no pixels, or singular as its tokens give it or as the matrix read would be written, cannot be held, whichever way the model gives it.
  if (width === 0 || height === 0 || singularMatrix([scaleX, skewY, skewX, scaleY]) || matrixWithoutArea(matrixRead, { width, height }, at)) {
    unholdable ??= { skip: 'raster-transform', description: 'native raster placed without area' };
  }
  // The size line repeats the pixel size, then gives 8 bits per component and the component count, 4 for CMYK and 1 otherwise.
  const components = gray || tinted ? 1 : 4;
  const sizeLine = cursor.takeRecord();
  const size = /^\[ [^\]]* \] 0 0 (\d+) (\d+) (\d+) (\d+) 8 (\d+) [01] /u.exec(sizeLine.text);
  if (size === null || size[1] !== matrix[7] || size[2] !== matrix[8] || size[3] !== matrix[7] || size[4] !== matrix[8] || size[5] !== String(components)) {
    throw new IllustratorUnsupportedFeatureError(
      `raster size line does not match its placement at native byte ${String(sizeLine.offset)}`,
      'native-raster-format',
    );
  }
  const count = cursor.takeRecord();
  if (!/^%%BeginData: \d+$/u.test(count.text)) {
    throw unsupported('raster data count is missing', count.offset);
  }
  const data = cursor.takeData();
  expectLine(cursor, '%%EndData');
  expectLine(cursor, 'XH');
  // The resolution line only records the raster's resolution in pixels per inch; the matrix alone places the pixels.
  if (peekLine(cursor) === '%AI17_Begin_Content_if_version_gt:24 17') {
    cursor.takeLine();
    const resolution = cursor.takeRecord();
    const values = /^(\S+) (\S+) Xr$/u.exec(resolution.text);
    if (values === null || real(values[1], resolution.offset) <= 0 || real(values[2], resolution.offset) <= 0) {
      throw unsupported('unsupported raster resolution', resolution.offset);
    }
    expectLine(cursor, '%AI17_End_Versioned_Content');
  }
  expectLine(cursor, '%AI5_EndRaster');
  const ending = cursor.takeRecord();
  if (ending.text !== (tinted ? 'F' : 'N')) {
    throw unsupported(`unsupported native raster ending ${ending.text}`, ending.offset);
  }
  if (data.color.length !== width * height * components) {
    throw new ParseError('raster colour plane does not hold one byte for each component of each pixel', data.offset);
  }
  // A spot raster is read when the fill in effect, which this package and files saved by Illustrator 28 to 31 write before it, is the same colorant at full tint; reading one from its declaration alone is outside this reader, and that refusal comes before any skip.
  const fill = spot === undefined ? undefined : used(state, 'fill', ending.offset).value;
  if (
    spot !== undefined &&
    (fill?.kind !== 'spot' ||
      (fill.tint ?? 1) !== 1 ||
      spotNameKey(pageColorantBytes(fill.spot)) !== spotNameKey(spot.nameBytes) ||
      (fill.spot.alternate.space === 'rgb' ? fill.spot.alternate.nativeCmyk : fill.spot.alternate.components).some(
        (component, index) => component !== spot.components[index],
      ))
  ) {
    throw unsupported('unsupported native spot raster', ending.offset);
  }
  if (unholdable !== undefined) {
    return unholdable;
  }
  // The planes are views of the native data, which the read already holds, so only an inverted one is counted.
  const base = {
    kind: 'raster',
    ...objectState(transparency),
    locked: state.lock,
    width,
    height,
    ...placement,
    ...(data.alpha === undefined ? null : { alpha: planeView(data.alpha) }),
  } as const;
  if (!tinted) {
    return { ...base, color: { space: gray ? 'gray' : 'cmyk', samples: planeView(data.color) } };
  }
  // Files saved by Illustrator at compatibility 17 store a one-component raster of kind 2 as 255 less the Separation samples the page draws, which are ink amounts (ISO 32000-1:2008, 8.6.6.4, NOTE 5); by default this package writes a spot raster as kind 3 with the page's samples.
  let samples: Uint8Array;
  if (matrix[9] === '2') {
    cursor.work.charge(data.color.length);
    holdItem(state, data.color.length);
    samples = invertedSamples(data.color);
  } else {
    samples = planeView(data.color);
  }
  if (swatch !== undefined) {
    return { ...base, color: { space: 'process', swatch, samples, samplesAre: 'ink' } };
  }
  if (fill?.kind !== 'spot') {
    throw unsupported('missing spot raster fill', ending.offset);
  }
  return { ...base, color: { space: 'spot', spot: fill.spot, samples, samplesAre: 'ink' } };
};
