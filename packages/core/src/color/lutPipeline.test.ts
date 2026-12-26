import type { Clut } from '../icc/iccLut.ts';
import type { MultiLut } from '../icc/iccMultiLut.ts';
import type { LutTag } from '../icc/iccProfile.ts';
import type { Curve, Matrix3 } from '../icc/iccTags.ts';

import { describe, expect, it } from 'vitest';

import { compileLutInPlace } from './lutPipeline.ts';
import { IDENTITY_CURVE, lut8 } from './testing/iccProfiles.ts';
import { largestDifference } from './testing/largestDifference.ts';

// The values are copied out, because the pipeline returns the buffer its next call overwrites.
const evaluateLut = (tag: LutTag, input: ReadonlyArray<number> | Float64Array, mode: 'trilinear' | 'tetrahedral'): Array<number> => [
  ...compileLutInPlace(tag, mode, 'values')(input),
];

const three = (curve: Curve): Array<Curve> => [curve, curve, curve];
const square: Curve = { kind: 'gamma', gamma: 2 };
const root: Curve = { kind: 'gamma', gamma: 0.5 };

// An affine CLUT whose every output is (64 + 128 · input) / 255, so it commutes with no curve stage around it.
const affineClut = lut8(3, 3, bits => bits.map(bit => 64 + 128 * bit)).clut;
const clutValue = (value: number): number => (64 + 128 * value) / 255;

// ICC.1:2022, 10.12 and 10.13: the matrix holds e1–e9 by rows, then the offsets e10–e12.
const MATRIX = [0.5, 0.1, 0, 0, 0.5, 0.1, 0.1, 0, 0.5] as const;
const OFFSET = [0.05, 0, 0] as const;
const clip = (value: number): number => Math.min(1, Math.max(0, value));
const matrixStage = (values: ReadonlyArray<number>, matrix: Matrix3, offset: ReadonlyArray<number> = [0, 0, 0]): Array<number> =>
  [0, 1, 2].map(
    row =>
      (matrix[row * 3] ?? 0) * (values[0] ?? 0) +
      (matrix[row * 3 + 1] ?? 0) * (values[1] ?? 0) +
      (matrix[row * 3 + 2] ?? 0) * (values[2] ?? 0) +
      (offset[row] ?? 0),
  );

const input = [0.2, 0.6, 0.9] as const;

describe('multi-process LUT stages', () => {
  it('runs a lutAtoB as A curves, CLUT, M curves, clipped matrix and B curves', () => {
    // ICC.1:2022, 10.12.1.
    const tag: MultiLut = { kind: 'lutAtoB', a: three(square), clut: affineClut, m: three(root), matrix: { m: MATRIX, offset: OFFSET }, b: three(square) };
    const expected = matrixStage(
      input.map(value => Math.sqrt(clutValue(value * value))),
      MATRIX,
      OFFSET,
    ).map(value => clip(value) ** 2);
    expect(largestDifference(evaluateLut(tag, input, 'tetrahedral'), expected)).toBeLessThan(1e-12);
  });

  it('runs a lutBtoA as B curves, clipped matrix, M curves, CLUT and A curves', () => {
    // ICC.1:2022, 10.13.1.
    const tag: MultiLut = { kind: 'lutBtoA', b: three(square), matrix: { m: MATRIX, offset: OFFSET }, m: three(root), clut: affineClut, a: three(square) };
    const expected = matrixStage(
      input.map(value => value * value),
      MATRIX,
      OFFSET,
    ).map(value => clutValue(Math.sqrt(clip(value))) ** 2);
    expect(largestDifference(evaluateLut(tag, input, 'tetrahedral'), expected)).toBeLessThan(1e-12);
  });

  it.each(['lutAtoB', 'lutBtoA'] as const)('clips the %s matrix output to [0, 1] before identity M curves', kind => {
    const tag: MultiLut = { kind, matrix: { m: [1.2, 0, 0, 0, 1, 0, 0, 0, 1], offset: [0, -0.1, 0] }, m: three(IDENTITY_CURVE), b: three(IDENTITY_CURVE) };
    expect(evaluateLut(tag, [1, 0, 0.5], 'tetrahedral')).toStrictEqual([1, 0, 0.5]);
  });

  it('runs a lutAtoB without CLUT or matrix as A curves, M curves and B curves', () => {
    const ramp: Curve = { kind: 'table', values: Uint16Array.of(16_384, 65_535) };
    const tag: MultiLut = { kind: 'lutAtoB', a: three(square), m: three(ramp), b: three(square) };
    const low = 16_384 / 65_535;
    const expected = input.map(value => (low + (1 - low) * value * value) ** 2);
    expect(largestDifference(evaluateLut(tag, input, 'tetrahedral'), expected)).toBeLessThan(1e-12);
  });
});

// ICC.1:2022, 10.10 and 10.11: matrix, input tables, CLUT, output tables, where only a three-input table has a matrix.
describe('lut8 and lut16 stages', () => {
  const tableMatrix = [0.5, 0.2, 0.1, 0.1, 0.6, 0.2, 0, 0.3, 0.4] as const;

  it.each(['lut8', 'lut16'] as const)('applies a three-input %s matrix before squaring input tables', kind => {
    const tag = { ...lut8(3, 3, bits => bits.map(bit => 255 * bit)), kind, matrix: tableMatrix, input: three(square) };
    const expected = matrixStage(input, tableMatrix).map(value => value * value);
    expect(largestDifference(evaluateLut(tag, input, 'tetrahedral'), expected)).toBeLessThan(1e-12);
  });

  it('skips the matrix of a four-input table', () => {
    const tag = { ...lut8(4, 1, ([first = 0]) => [255 * first]), kind: 'lut16' as const, matrix: tableMatrix };
    expect(evaluateLut(tag, [0.3, 0.6, 0.9, 0.1], 'tetrahedral')).toStrictEqual([0.3]);
  });
});

// A table curve of `count` samples rising unevenly from `from`, sample k being from + k × (k + 7) × step, below 65,536.
const risingTable = (count: number, from: number, step: number): Curve => ({
  kind: 'table',
  values: Uint16Array.from({ length: count }, (_, index) => from + index * (index + 7) * step),
});
// A CLUT whose sample k is (k · 40,503 + 12,345) mod 65,536, a sequence with no affine structure.
const sequenceClut = (gridPoints: ReadonlyArray<number>, outputChannels: number): Clut => ({
  gridPoints,
  inputChannels: gridPoints.length,
  outputChannels,
  values: Uint16Array.from(
    { length: gridPoints.reduce((product, points) => product * points, outputChannels) },
    (_, index) => (index * 40_503 + 12_345) % 65_536,
  ),
});
const SKEWED_MATRIX = [0.61, 0.23, -0.07, 0.11, 0.73, 0.19, -0.05, 0.29, 0.83] as const;
const SKEWED_OFFSET = [0.013, -0.021, 0.037] as const;
// The doubles each pipeline returned, recorded when every stage allocated its own array, on tags whose curves are uneven tables, whose CLUT has no affine structure and whose matrix has no zero entry; a change to the order of the pipeline's arithmetic moves some of them by an ulp or more.
const RECORDED_TAGS: ReadonlyArray<{
  name: string;
  tag: LutTag;
  inputs: ReadonlyArray<ReadonlyArray<number>>;
  trilinear: ReadonlyArray<ReadonlyArray<number>>;
  tetrahedral: ReadonlyArray<ReadonlyArray<number>>;
}> = [
  {
    name: 'a lutAtoB with every stage',
    tag: {
      kind: 'lutAtoB',
      a: [risingTable(9, 0, 500), risingTable(17, 100, 170), risingTable(5, 0, 1400)],
      clut: sequenceClut([3, 4, 3], 3),
      m: [risingTable(6, 300, 1000), risingTable(9, 0, 450), risingTable(33, 0, 50)],
      matrix: { m: SKEWED_MATRIX, offset: SKEWED_OFFSET },
      b: [risingTable(12, 0, 300), risingTable(7, 50, 800), risingTable(9, 0, 520)],
    },
    inputs: [
      [0, 0, 0],
      [1, 1, 1],
      [0.13, 0.71, 0.42],
      [0.5, 0.25, 0.75],
    ],
    trilinear: [
      [0.09865892367386217, 0.33876788070055974, 0.24474384701982882],
      [0.0942969494858541, 0.2146595066908425, 0.16261829717093182],
      [0.12382955460704763, 0.24190578274596522, 0.3068717229653589],
      [0.1412695377421844, 0.24537437672499066, 0.20130810836829466],
    ],
    tetrahedral: [
      [0.09865892367386217, 0.33876788070055974, 0.24474384701982882],
      [0.0681320837792034, 0.2047526926908111, 0.1639540241686629],
      [0.11571905221807494, 0.22424065263667511, 0.33638341234556235],
      [0.1183534480514209, 0.25634455628805164, 0.26711912519581366],
    ],
  },
  {
    name: 'a lutBtoA with every stage',
    tag: {
      kind: 'lutBtoA',
      b: [risingTable(12, 0, 300), risingTable(7, 50, 800), risingTable(9, 0, 520)],
      matrix: { m: SKEWED_MATRIX, offset: SKEWED_OFFSET },
      m: [risingTable(6, 300, 1000), risingTable(9, 0, 450), risingTable(33, 0, 50)],
      clut: sequenceClut([3, 3, 3], 4),
      a: [risingTable(9, 0, 500), risingTable(17, 100, 170), risingTable(5, 0, 1400), risingTable(20, 0, 130)],
    },
    inputs: [
      [0, 0, 0],
      [1, 1, 1],
      [0.13, 0.71, 0.42],
      [0.5, 0.25, 0.75],
    ],
    trilinear: [
      [0.10790937761173997, 0.6326125158369212, 0.33109633812798145, 0.017091444321648074],
      [0.3011503589256025, 0.4038534983720647, 0.2514143847098889, 0.21029139469636726],
      [0.27965316653371314, 0.30825799070602106, 0.4511703854813523, 0.29585898987414744],
      [0.3535421933316985, 0.2840544452783985, 0.48613298252434783, 0.3166814555859404],
    ],
    tetrahedral: [
      [0.10790937761173995, 0.6521913053440488, 0.31849969046714566, 0.017091444321648074],
      [0.32019927968887507, 0.37029335536228314, 0.2592552248141812, 0.16991567755946915],
      [0.12876975739228702, 0.5866531491640002, 0.3606270286187684, 0.16328962130575184],
      [0.29416266075273406, 0.40196714444933807, 0.569151900929864, 0.1477255423299719],
    ],
  },
  {
    name: 'a three-input lut16 with a matrix',
    tag: {
      kind: 'lut16',
      matrix: SKEWED_MATRIX,
      input: [risingTable(9, 0, 500), risingTable(17, 100, 170), risingTable(5, 0, 1400)],
      clut: sequenceClut([5, 5, 5], 3),
      output: [risingTable(12, 0, 300), risingTable(7, 50, 800), risingTable(9, 0, 520)],
    },
    inputs: [
      [0, 0, 0],
      [1, 1, 1],
      [0.13, 0.71, 0.42],
      [0.5, 0.25, 0.75],
    ],
    trilinear: [
      [0.08735658301200455, 0.6964245829292945, 0.2834349190670996],
      [0.3578029711833337, 0.1637063223363093, 0.5475794687390741],
      [0.3725802508318931, 0.21994087395282402, 0.3207645943804411],
      [0.2215201953635172, 0.3662197333468456, 0.43986401766867833],
    ],
    tetrahedral: [
      [0.08735658301200452, 0.6964245829292945, 0.28343491906709956],
      [0.3578029711833338, 0.2260829523360281, 0.6598467092273773],
      [0.3725802508318931, 0.3346621251809755, 0.2094261380346103],
      [0.3252645802300499, 0.3412455905821087, 0.4288261982394952],
    ],
  },
  {
    name: 'a four-input lut16',
    tag: {
      kind: 'lut16',
      matrix: SKEWED_MATRIX,
      input: [risingTable(9, 0, 500), risingTable(17, 100, 170), risingTable(5, 0, 1400), risingTable(20, 0, 130)],
      clut: sequenceClut([3, 3, 3, 3], 3),
      output: [risingTable(12, 0, 300), risingTable(7, 50, 800), risingTable(9, 0, 520)],
    },
    inputs: [
      [0, 0, 0, 0],
      [1, 1, 1, 1],
      [0.13, 0.71, 0.42, 0.06],
      [0.5, 0.25, 0.75, 0.1],
    ],
    trilinear: [
      [0.08762567416904231, 0.7005228990889639, 0.281118537847324],
      [0.38743180781921327, 0.12885127494795204, 0.4810027686908551],
      [0.3871108718655888, 0.17239835058560457, 0.33540776564125013],
      [0.4217929850094996, 0.3637713523613151, 0.32756582067976125],
    ],
    tetrahedral: [
      [0.08762567416904231, 0.7005228990889639, 0.281118537847324],
      [0.3184030106629372, 0.10467992021752055, 0.5692157890581602],
      [0.4180677659337736, 0.17986266283519003, 0.2974966636993551],
      [0.5264895185879745, 0.3539221385782482, 0.210759321696245],
    ],
  },
];

describe('recorded outputs', () => {
  it.each(
    RECORDED_TAGS.flatMap(({ name, tag, inputs, trilinear, tetrahedral }) => [
      { name, tag, inputs, mode: 'trilinear' as const, expected: trilinear },
      { name, tag, inputs, mode: 'tetrahedral' as const, expected: tetrahedral },
    ]),
  )('returns the recorded doubles for $name under $mode interpolation', ({ tag, inputs, mode, expected }) => {
    expect(inputs.map(input => evaluateLut(tag, input, mode))).toStrictEqual(expected);
  });
});
