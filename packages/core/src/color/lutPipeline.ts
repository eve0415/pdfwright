import type { Clut } from '../icc/iccLut.ts';
import type { LutTag } from '../icc/iccProfile.ts';
import type { Curve, Matrix3 } from '../icc/iccTags.ts';
import type { CurveInputs } from './curve.ts';

import { compileClut } from './clut.ts';
import { compileCurve } from './curve.ts';

const clip = (value: number): number => Math.min(1, Math.max(0, value));

export const applyMatrix = (values: ReadonlyArray<number> | Float64Array, matrix: Matrix3, offset: ReadonlyArray<number> = [0, 0, 0]): Array<number> => [
  matrix[0] * (values[0] ?? 0) + matrix[1] * (values[1] ?? 0) + matrix[2] * (values[2] ?? 0) + (offset[0] ?? 0),
  matrix[3] * (values[0] ?? 0) + matrix[4] * (values[1] ?? 0) + matrix[5] * (values[2] ?? 0) + (offset[1] ?? 0),
  matrix[6] * (values[0] ?? 0) + matrix[7] * (values[1] ?? 0) + matrix[8] * (values[2] ?? 0) + (offset[2] ?? 0),
];

// One step of a compiled pipeline: it reads its input as an array read with `?? 0` does, an entry past the input's length being 0, and returns its own buffer, exactly as long as the array the step returned when it allocated one, or its input unchanged where the step copied it.
export type Values = ReadonlyArray<number> | Float64Array;
type Step = (input: Values) => Values;

const curveStep = (stages: ReadonlyArray<Curve> | undefined, inputs: CurveInputs): Step => {
  if (stages === undefined) {
    return input => input;
  }
  const output = new Float64Array(stages.length);
  const curves = stages.map(curve => compileCurve(curve, inputs));
  return input => {
    for (let index = 0; index < output.length; index++) {
      const curve = curves[index];
      output[index] = curve === undefined ? 0 : curve(input[index] ?? 0);
    }
    return output;
  };
};

const matrixStep = (matrix: Matrix3, offset: ReadonlyArray<number>, clipped: boolean): Step => {
  const output = new Float64Array(3);
  const [o0 = 0, o1 = 0, o2 = 0] = offset;
  return input => {
    const v0 = input[0] ?? 0;
    const v1 = input[1] ?? 0;
    const v2 = input[2] ?? 0;
    const x = matrix[0] * v0 + matrix[1] * v1 + matrix[2] * v2 + o0;
    const y = matrix[3] * v0 + matrix[4] * v1 + matrix[5] * v2 + o1;
    const z = matrix[6] * v0 + matrix[7] * v1 + matrix[8] * v2 + o2;
    output[0] = clipped ? clip(x) : x;
    output[1] = clipped ? clip(y) : y;
    output[2] = clipped ? clip(z) : z;
    return output;
  };
};

const clutStep = (clut: Clut | undefined, mode: 'trilinear' | 'tetrahedral'): Step => {
  if (clut === undefined) {
    return input => input;
  }
  const evaluate = compileClut(clut, mode);
  const output = new Float64Array(clut.outputChannels);
  return input => {
    evaluate(input, output);
    return output;
  };
};

/**
 * Compiles a lut tag once for `mode` CLUT interpolation into an evaluator of its whole pipeline that allocates nothing: it returns the buffer of its last step, or its input where every step copies it, which the next call overwrites.
 * Each step keeps a buffer of at most 15 entries (ICC.1:2022, 10.10 to 10.13), constant-size scratch that is not counted against any limit.
 * The curves of the first stage the input meets, the input tables of a lut8 or lut16 tag, the A curves of a lutAtoB tag or the B curves of a lutBtoA tag, are compiled for `inputs`, and every other curve for `values`.
 */
export const compileLutInPlace = (tag: LutTag, mode: 'trilinear' | 'tetrahedral', inputs: CurveInputs): ((input: Values) => Values) => {
  if ('input' in tag) {
    // ICC.1:2022, 10.10 and 10.11: matrix → input tables → CLUT → output tables; the matrix applies to three inputs only.
    const matrix = matrixStep(tag.matrix, [0, 0, 0], false);
    const input = curveStep(tag.input, inputs);
    const clut = clutStep(tag.clut, mode);
    const output = curveStep(tag.output, 'values');
    return values => output(clut(input(values.length === 3 ? matrix(values) : values)));
  }
  const curvesA = curveStep(tag.a, tag.kind === 'lutAtoB' ? inputs : 'values');
  const curvesM = curveStep(tag.m, 'values');
  const curvesB = curveStep(tag.b, tag.kind === 'lutAtoB' ? 'values' : inputs);
  const clut = clutStep(tag.clut, mode);
  const matrix = tag.matrix === undefined ? (values: Values): Values => values : matrixStep(tag.matrix.m, tag.matrix.offset, true);
  if (tag.kind === 'lutAtoB') {
    // ICC.1:2022, 10.12.1: A → CLUT → M → matrix → B.
    return values => curvesB(matrix(curvesM(clut(curvesA(values)))));
  }
  // ICC.1:2022, 10.13.1: B → matrix → M → CLUT → A.
  return values => curvesA(clut(curvesM(matrix(curvesB(values)))));
};

export const evaluateLut = (tag: LutTag, input: ReadonlyArray<number> | Float64Array, mode: 'trilinear' | 'tetrahedral'): Array<number> => [
  ...compileLutInPlace(tag, mode, 'values')(input),
];
