import type { LutTag } from '../icc/iccProfile.ts';
import type { Curve, Matrix3 } from '../icc/iccTags.ts';

import { compileClut } from './clut.ts';
import { evaluateCurve } from './curve.ts';

const clip = (value: number): number => Math.min(1, Math.max(0, value));

export const applyMatrix = (values: ReadonlyArray<number> | Float64Array, matrix: Matrix3, offset: ReadonlyArray<number> = [0, 0, 0]): Array<number> => [
  matrix[0] * (values[0] ?? 0) + matrix[1] * (values[1] ?? 0) + matrix[2] * (values[2] ?? 0) + (offset[0] ?? 0),
  matrix[3] * (values[0] ?? 0) + matrix[4] * (values[1] ?? 0) + matrix[5] * (values[2] ?? 0) + (offset[1] ?? 0),
  matrix[6] * (values[0] ?? 0) + matrix[7] * (values[1] ?? 0) + matrix[8] * (values[2] ?? 0) + (offset[2] ?? 0),
];

const curves = (values: ReadonlyArray<number> | Float64Array, stages: ReadonlyArray<Curve> | undefined): Array<number> =>
  stages === undefined ? [...values] : stages.map((curve, index) => evaluateCurve(curve, values[index] ?? 0));

/** Compiles a lut tag once for `mode` CLUT interpolation into an evaluator of its whole pipeline. */
export const compileLut = (tag: LutTag, mode: 'trilinear' | 'tetrahedral'): ((input: ReadonlyArray<number> | Float64Array) => Array<number>) => {
  const { clut } = tag;
  const evaluator = clut === undefined ? undefined : compileClut(clut, mode);
  const scratch = new Float64Array(clut?.outputChannels ?? 0);
  const interpolate = (values: ReadonlyArray<number>): Array<number> => {
    evaluator?.(values, scratch);
    return [...scratch];
  };
  if ('input' in tag) {
    // ICC.1:2022, 10.10 and 10.11: matrix → input tables → CLUT → output tables.
    return input => {
      const matrixInput = input.length === 3 ? applyMatrix(input, tag.matrix) : [...input];
      return curves(interpolate(curves(matrixInput, tag.input)), tag.output);
    };
  }
  if (tag.kind === 'lutAtoB') {
    // ICC.1:2022, 10.12.1: A → CLUT → M → matrix → B.
    return input => {
      let values = curves(input, tag.a);
      if (tag.clut !== undefined) {
        values = interpolate(values);
      }
      values = curves(values, tag.m);
      if (tag.matrix !== undefined) {
        values = applyMatrix(values, tag.matrix.m, tag.matrix.offset).map(value => clip(value));
      }
      return curves(values, tag.b);
    };
  }
  // ICC.1:2022, 10.13.1: B → matrix → M → CLUT → A.
  return input => {
    let values = curves(input, tag.b);
    if (tag.matrix !== undefined) {
      values = applyMatrix(values, tag.matrix.m, tag.matrix.offset).map(value => clip(value));
    }
    values = curves(values, tag.m);
    if (tag.clut !== undefined) {
      values = interpolate(values);
    }
    return curves(values, tag.a);
  };
};

export const evaluateLut = (tag: LutTag, input: ReadonlyArray<number> | Float64Array, mode: 'trilinear' | 'tetrahedral'): Array<number> =>
  compileLut(tag, mode)(input);
