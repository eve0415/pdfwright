import type { Clut } from '../icc/iccLut.ts';

import { sampleScale } from './sampleScale.ts';

const clip = (value: number): number => Math.min(1, Math.max(0, value));

/** Writes a CLUT's interpolated outputs for `input` into `output` from index 0, allocating nothing. */
export type ClutEvaluator = (input: ArrayLike<number>, output: Float64Array) => void;

/**
 * Compiles `clut` once for `mode` interpolation into an evaluator that allocates nothing per call.
 * ICC.1:2022, 10.10 and 10.12 place the last input fastest in CLUT storage; the CMM interpolation split follows LittleCMS cmsintrp.c: three inputs interpolate tetrahedrally or trilinearly, one or two multilinearly, and each input before the last three linearly between two interpolations of the rest.
 * ECMA-262, 6.1.6.1: Number addition is not associative, so every sum is taken in the order of one step per corner, the order this evaluator has always used, and each sample is divided by its scale where it is read.
 * The scratch it keeps is constant-size, at most 15 inputs and 15 outputs (ICC.1:2022, 10.10 and 10.11), and is not counted against any limit.
 */
export const compileClut = (clut: Clut, mode: 'trilinear' | 'tetrahedral'): ClutEvaluator => {
  const { values, inputChannels: inputs, outputChannels: outputs, gridPoints } = clut;
  const scale = sampleScale(values);
  // The step in `values` from a node to the next node along each axis.
  const strides = new Float64Array(inputs);
  let stride = outputs;
  for (let axis = inputs - 1; axis >= 0; axis--) {
    strides[axis] = stride;
    stride *= gridPoints[axis] ?? 1;
  }
  // The last three inputs, or all of them when there are fewer, are interpolated between the corners of one cell, corner k taking the high node on axis `first + a` where bit a of k is set.
  const first = Math.max(0, inputs - 3);
  const dimensions = inputs - first;
  let corners = 1;
  for (let axis = 0; axis < dimensions; axis++) {
    corners *= 2;
  }
  const cornerOffsets = new Float64Array(corners);
  for (let corner = 0; corner < corners; corner++) {
    let offset = 0;
    for (let axis = 0; axis < dimensions; axis++) {
      offset += ((corner >> axis) & 1) * (strides[first + axis] ?? 0);
    }
    cornerOffsets[corner] = offset;
  }
  const fractions = new Float64Array(inputs);
  const weights = new Float64Array(corners);
  // Two interpolations of the remaining inputs for each input before the last three.
  const levels = new Float64Array(2 * outputs * first);

  const tetrahedral = (base: number, output: Float64Array, at: number): void => {
    // The axes in descending order of fraction, equal fractions in ascending axis order.
    let a0 = first;
    let a1 = first + 1;
    let a2 = first + 2;
    let swap: number;
    if ((fractions[a1] ?? 0) > (fractions[a0] ?? 0)) {
      swap = a0;
      a0 = a1;
      a1 = swap;
    }
    if ((fractions[a2] ?? 0) > (fractions[a1] ?? 0)) {
      swap = a1;
      a1 = a2;
      a2 = swap;
      if ((fractions[a1] ?? 0) > (fractions[a0] ?? 0)) {
        swap = a0;
        a0 = a1;
        a1 = swap;
      }
    }
    const f0 = fractions[a0] ?? 0;
    const f1 = fractions[a1] ?? 0;
    const f2 = fractions[a2] ?? 0;
    const i1 = base + (strides[a0] ?? 0);
    const i2 = i1 + (strides[a1] ?? 0);
    const i3 = i2 + (strides[a2] ?? 0);
    for (let channel = 0; channel < outputs; channel++) {
      const v0 = (values[base + channel] ?? 0) / scale;
      const v1 = (values[i1 + channel] ?? 0) / scale;
      const v2 = (values[i2 + channel] ?? 0) / scale;
      const v3 = (values[i3 + channel] ?? 0) / scale;
      let sum = v0;
      sum = sum + f0 * (v1 - v0);
      sum = sum + f1 * (v2 - v1);
      sum = sum + f2 * (v3 - v2);
      output[at + channel] = sum;
    }
  };

  const multilinear = (base: number, output: Float64Array, at: number): void => {
    for (let corner = 0; corner < corners; corner++) {
      let weight = 1;
      for (let axis = 0; axis < dimensions; axis++) {
        const fraction = fractions[first + axis] ?? 0;
        weight *= ((corner >> axis) & 1) === 1 ? fraction : 1 - fraction;
      }
      weights[corner] = weight;
    }
    for (let channel = 0; channel < outputs; channel++) {
      let sum = 0;
      for (let corner = 0; corner < corners; corner++) {
        sum = sum + (weights[corner] ?? 0) * ((values[base + (cornerOffsets[corner] ?? 0) + channel] ?? 0) / scale);
      }
      output[at + channel] = sum;
    }
  };

  const [corner0 = 0, corner1 = 0, corner2 = 0, corner3 = 0, corner4 = 0, corner5 = 0, corner6 = 0, corner7 = 0] = cornerOffsets;
  // The multilinear cell of three axes written out: each corner's weight is the product multilinear takes, axis first first, without its leading factor 1, which IEEE 754 multiplication returns unchanged, and the corners are summed in multilinear's order.
  const trilinear = (base: number, output: Float64Array, at: number): void => {
    const f0 = fractions[first] ?? 0;
    const f1 = fractions[first + 1] ?? 0;
    const f2 = fractions[first + 2] ?? 0;
    const g0 = 1 - f0;
    const g1 = 1 - f1;
    const g2 = 1 - f2;
    const w0 = g0 * g1 * g2;
    const w1 = f0 * g1 * g2;
    const w2 = g0 * f1 * g2;
    const w3 = f0 * f1 * g2;
    const w4 = g0 * g1 * f2;
    const w5 = f0 * g1 * f2;
    const w6 = g0 * f1 * f2;
    const w7 = f0 * f1 * f2;
    for (let channel = 0; channel < outputs; channel++) {
      const at0 = base + channel;
      let sum = 0;
      sum = sum + w0 * ((values[at0 + corner0] ?? 0) / scale);
      sum = sum + w1 * ((values[at0 + corner1] ?? 0) / scale);
      sum = sum + w2 * ((values[at0 + corner2] ?? 0) / scale);
      sum = sum + w3 * ((values[at0 + corner3] ?? 0) / scale);
      sum = sum + w4 * ((values[at0 + corner4] ?? 0) / scale);
      sum = sum + w5 * ((values[at0 + corner5] ?? 0) / scale);
      sum = sum + w6 * ((values[at0 + corner6] ?? 0) / scale);
      sum = sum + w7 * ((values[at0 + corner7] ?? 0) / scale);
      output[at + channel] = sum;
    }
  };

  let cell = multilinear;
  if (dimensions === 3) {
    cell = mode === 'tetrahedral' ? tetrahedral : trilinear;
  }

  const interpolate = (axis: number, base: number, output: Float64Array, at: number): void => {
    if (axis === first) {
      cell(base, output, at);
      return;
    }
    const low = 2 * outputs * axis;
    const high = low + outputs;
    interpolate(axis + 1, base, levels, low);
    interpolate(axis + 1, base + (strides[axis] ?? 0), levels, high);
    const fraction = fractions[axis] ?? 0;
    for (let channel = 0; channel < outputs; channel++) {
      const value = levels[low + channel] ?? 0;
      output[at + channel] = value + fraction * ((levels[high + channel] ?? 0) - value);
    }
  };

  return (input, output) => {
    let base = 0;
    for (let axis = 0; axis < inputs; axis++) {
      const max = (gridPoints[axis] ?? 2) - 1;
      const position = clip(input[axis] ?? 0) * max;
      const lower = Math.min(Math.floor(position), max - 1);
      fractions[axis] = position - lower;
      base += lower * (strides[axis] ?? 0);
    }
    interpolate(0, base, output, 0);
  };
};

export const evaluateClut = (clut: Clut, input: ReadonlyArray<number>, mode: 'trilinear' | 'tetrahedral'): Array<number> => {
  const output = new Float64Array(clut.outputChannels);
  compileClut(clut, mode)(input, output);
  return [...output];
};
