import { describe, expect, it } from 'vitest';

import { coordinateNumber } from '../geometry/coordinateNumber.ts';

import {
  MANUAL_CHECK_MATRICES,
  RAW_BLEND_CODES,
  blendManualCheckModel,
  lockedManualCheckModel,
  manualCheckModel,
  matrixRasterManualCheckModel,
} from './manualCheckModel.ts';

const raster = (name: string, index: number) => {
  const layer = manualCheckModel().layers.find(value => value.name === name);
  const image = layer?.items.flatMap(item => (item.kind === 'clipGroup' ? item.items.filter(child => child.kind === 'raster') : [])).at(index);
  if (image?.alpha === undefined) {
    throw new Error('raster is missing');
  }
  return { ...image, alpha: image.alpha };
};

describe('manual-check raster alpha', () => {
  it('gives the artwork and spot plates the same feathered shape', () => {
    const design = raster('Design', 0);
    const white = raster('White', 0);
    const primer = raster('Primer 30%', 0);
    expect(white.alpha).toStrictEqual(design.alpha);
    expect(primer.alpha).toStrictEqual(design.alpha);
    expect(new Set(design.alpha).size).toBeGreaterThan(2);
    expect([design.alpha[0], design.alpha[10 * design.width + 15]]).toStrictEqual([0, 255]);
  });

  it('includes a small horizontal alpha ramp', () => {
    const ramp = raster('Design', 1);
    expect(ramp.alpha[0]).toBe(0);
    expect(ramp.alpha[ramp.width - 1]).toBe(255);
    expect([...ramp.alpha.subarray(0, ramp.width)]).toStrictEqual([...ramp.alpha.subarray(ramp.width)]);
  });
});

describe('locked manual-check artwork', () => {
  it('adds a locked layer, locked object, and locked hidden layer', () => {
    const standard = manualCheckModel();
    const locked = lockedManualCheckModel();
    expect(locked.layers.slice(0, standard.layers.length)).toStrictEqual(standard.layers);
    expect(locked.layers.slice(standard.layers.length)).toMatchObject([
      { name: 'Locked layer', locked: true, items: [{}] },
      { name: 'Locked object', items: [{ locked: true }] },
      { name: 'Locked and hidden', locked: true, visible: false, items: [{}] },
    ]);
  });
});

describe('blend-mode manual-check artwork', () => {
  it('gives each code from 0 to 15 a layer whose one group is opaque and not isolated, under its mode or, for an unconfirmed code, under Normal at the opacity that marks it', () => {
    const { layers } = blendManualCheckModel();
    const cells = layers
      .slice(1, -1)
      .map(({ name, items }) => [name, items.map(item => (item.kind === 'group' ? [item.opacity, item.isolated, item.blendMode] : item.kind))]);
    expect(cells).toStrictEqual([
      ['0 Normal', [[1, false, 'Normal']]],
      ['1 Multiply', [[1, false, 'Multiply']]],
      ['2 Screen', [[1, false, 'Screen']]],
      ['3 Overlay', [[1, false, 'Overlay']]],
      ['4 raw', [[0.996, false, undefined]]],
      ['5 raw', [[0.997, false, undefined]]],
      ['6 ColorDodge', [[1, false, 'ColorDodge']]],
      ['7 ColorBurn', [[1, false, 'ColorBurn']]],
      ['8 raw', [[0.998, false, undefined]]],
      ['9 raw', [[0.999, false, undefined]]],
      ['10 Difference', [[1, false, 'Difference']]],
      ['11 Exclusion', [[1, false, 'Exclusion']]],
      ['12 Hue', [[1, false, 'Hue']]],
      ['13 Saturation', [[1, false, 'Saturation']]],
      ['14 Color', [[1, false, 'Color']]],
      ['15 Luminosity', [[1, false, 'Luminosity']]],
    ]);
    expect(RAW_BLEND_CODES).toStrictEqual([
      [4, 0.996],
      [5, 0.997],
      [8, 0.998],
      [9, 0.999],
    ]);
    expect([layers[0]?.name, layers.at(-1)?.name]).toStrictEqual(['Backdrop', 'Clipped Multiply 50%']);
  });

  it('ends the clipping group above the grid with a group under Multiply at opacity 0.5', () => {
    const clip = blendManualCheckModel().layers.at(-1)?.items[0];
    expect(clip?.kind === 'clipGroup' ? clip.items.at(-1) : undefined).toMatchObject({ kind: 'group', opacity: 0.5, blendMode: 'Multiply' });
  });
});

describe('matrix-raster manual-check artwork', () => {
  it('places six CMYK rasters and a one-colour spot plate by matrices, each marked where its top-left corner lands', () => {
    const items = matrixRasterManualCheckModel().layers.flatMap(layer => layer.items);
    const rasters = items.flatMap(item => (item.kind === 'raster' ? [{ matrix: item.matrix?.map(coordinateNumber), space: item.color.space }] : []));
    expect(rasters.map(({ space }) => space)).toStrictEqual(['cmyk', 'cmyk', 'cmyk', 'cmyk', 'cmyk', 'cmyk', 'spot']);
    expect(rasters.slice(0, 6).map(({ matrix }) => matrix)).toStrictEqual(MANUAL_CHECK_MATRICES);
    // Each mark is a square of side 6 centred on (e + c, f + d), its first point 3 below and left of it.
    const marks = items.flatMap(item => (item.kind === 'path' ? [item.geometry.subpaths[0]?.start] : []));
    expect(marks).toStrictEqual(rasters.map(({ matrix = [] }) => [(matrix[4] ?? 0) + (matrix[2] ?? 0) - 3, (matrix[5] ?? 0) + (matrix[3] ?? 0) - 3]));
  });
});
