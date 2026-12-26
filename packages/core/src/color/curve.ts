import type { Curve } from '../icc/iccTags.ts';

import { deterministicPow } from '../number/ieeeMath.ts';

import { sampleScale } from './sampleScale.ts';

const clip = (value: number): number => Math.min(1, Math.max(0, value));

const table = (values: Uint8Array | Uint16Array, scale: number, input: number): number => {
  const position = clip(input) * (values.length - 1);
  const low = Math.min(Math.floor(position), values.length - 2);
  const fraction = position - low;
  return (values[low] ?? 0) / scale + fraction * ((values[low + 1] ?? 0) / scale - (values[low] ?? 0) / scale);
};

// LittleCMS 2.16 cmsgamma.c, DefaultEvalParametricFn: a power whose base a × x + b is not positive is 0, since ICC.1:2022, 10.18 leaves the power of a negative base undefined.
const segmentPower = (base: number, exponent: number): number => (base > 0 ? deterministicPow(base, exponent) : 0);

const parametric = (curve: Extract<Curve, { kind: 'parametric' }>, input: number): number => {
  // ICC.1:2022, 10.18 Table 68 defines five piecewise power functions and clips outputs to [0,1].
  const [g = 1, a = 1, b = 0, c = 0, d = 0, e = 0, f = 0] = curve.params;
  if (curve.functionType === 0) {
    return deterministicPow(input, g);
  }
  if (curve.functionType === 1) {
    return input >= -b / a ? segmentPower(a * input + b, g) : 0;
  }
  if (curve.functionType === 2) {
    return input >= -b / a ? segmentPower(a * input + b, g) + c : c;
  }
  if (curve.functionType === 3) {
    return input >= d ? segmentPower(a * input + b, g) : c * input;
  }
  return input >= d ? segmentPower(a * input + b, g) + e : c * input + f;
};

export const evaluateCurve = (curve: Curve, input: number): number => {
  if (curve.kind === 'identity') {
    return input;
  }
  if (curve.kind === 'gamma') {
    return deterministicPow(clip(input), curve.gamma);
  }
  if (curve.kind === 'table') {
    return table(curve.values, sampleScale(curve.values), input);
  }
  return clip(parametric(curve, clip(input)));
};

/** What the curves of a pipeline's first stage are given: `rows`, the samples of image rows, among which the 256 values k / 255 of an 8-bit sample recur, or `values`, colours of any value. */
export type CurveInputs = 'rows' | 'values';

/**
 * Compiles `curve` into the function `evaluateCurve` applies to it, with a table's sample scale found once.
 * For `rows`, each value k / 255 is evaluated once and kept, in 2,048 bytes of constant-size scratch that is not counted against any limit, and every other input is evaluated as given, so every input gives what `evaluateCurve` gives.
 * An identity curve keeps nothing: it is the one kind that returns -0 for -0 rather than clipping it to +0, so -0 and +0 cannot share a kept value.
 */
export const compileCurve = (curve: Curve, inputs: CurveInputs): ((input: number) => number) => {
  let evaluate = (input: number): number => evaluateCurve(curve, input);
  if (curve.kind === 'table') {
    const { values } = curve;
    const scale = sampleScale(values);
    evaluate = input => table(values, scale, input);
  }
  if (inputs === 'values' || curve.kind === 'identity') {
    return evaluate;
  }
  const kept = new Float64Array(256).fill(Number.NaN);
  return input => {
    const code = Math.round(input * 255);
    if (code >= 0 && code <= 255 && code / 255 === input) {
      let value = kept[code] ?? Number.NaN;
      if (Number.isNaN(value)) {
        value = evaluate(input);
        kept[code] = value;
      }
      return value;
    }
    return evaluate(input);
  };
};

// The curve is read as increasing after its values are multiplied by `direction`, so one search serves increasing and decreasing curves.
interface Inversion {
  readonly direction: 1 | -1;
  readonly target: number;
  readonly top: number;
}

const invertBySearch = (curve: Curve, inversion: Inversion): number => {
  const value = (input: number): number => inversion.direction * evaluateCurve(curve, input);
  const reachesTop = inversion.target >= inversion.top;
  let low = 0;
  let high = 1;
  for (let index = 0; index < 40; index++) {
    const middle = (low + high) / 2;
    // Below the top value the search converges on the highest input at or below the target, and at the top on the lowest input that reaches it.
    const below = reachesTop ? value(middle) < inversion.top : value(middle) <= inversion.target;
    if (below) {
      low = middle;
    } else {
      high = middle;
    }
  }
  return (low + high) / 2;
};

// The buckets a table's range of samples is split into for its inversion, each holding where the search for a value in it starts: 2,048 bytes for each table curve object inverted, constant-size scratch that is not counted against any limit.
const BUCKETS = 1024;

// Each curve's compiled inverse, computed once per curve object and shared by every evaluator built from it: the inverse holds no mutable state, and a profile's curves are read-only, so a table changed in place after its first inversion keeps the buckets computed before the change.
const inverses = new WeakMap<Curve, (output: number) => number>();

// For a monotone table the segment starts at the highest sample at or below the target, however we find it.
// A bucket usually spans just one or two segments. Walk them in order, falling back to bisection for a crowded bucket or when rounding puts its start above the target.
// A table that changes direction must keep the original bisection order.
const tableInverse = (values: Uint8Array | Uint16Array, direction: 1 | -1, bottom: number, top: number): ((output: number) => number) => {
  const scale = sampleScale(values);
  const last = values.length - 1;
  const at = (index: number): number => (direction * (values[index] ?? 0)) / scale;
  // The lowest sample that reaches the top value; the segment before it rises to the top inside its span.
  let low = 0;
  let high = last;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (at(middle) >= top) {
      high = middle;
    } else {
      low = middle + 1;
    }
  }
  const atTop = high === 0 ? 0 : (high - 1 + (top - at(high - 1)) / (at(high) - at(high - 1))) / last;
  const first = direction * (values[0] ?? 0);
  const span = direction * (values[last] ?? 0) - first;
  let rising = last <= 65_535 && span > 0;
  for (let index = 1; rising && index <= last; index++) {
    rising = direction * (values[index] ?? 0) >= direction * (values[index - 1] ?? 0);
  }
  // Entry k is the highest sample at or below the start of bucket k, the integer comparison s × BUCKETS ≤ first × BUCKETS + k × span.
  const starts = rising ? new Uint16Array(BUCKETS) : undefined;
  if (starts !== undefined) {
    let sample = 0;
    for (let bucket = 0; bucket < BUCKETS; bucket++) {
      while (sample < last && direction * (values[sample + 1] ?? 0) * BUCKETS <= first * BUCKETS + bucket * span) {
        sample++;
      }
      starts[bucket] = sample;
    }
  }
  const bisect = (target: number): number => {
    let below = 0;
    let above = last;
    while (above - below > 1) {
      const middle = Math.floor((below + above) / 2);
      if (at(middle) <= target) {
        below = middle;
      } else {
        above = middle;
      }
    }
    return (below + (target - at(below)) / (at(above) - at(below))) / last;
  };
  const bucketsPerCode = rising ? BUCKETS / span : 0;
  return output => {
    const target = Math.min(top, Math.max(bottom, direction * output));
    if (target >= top) {
      return atTop;
    }
    if (starts !== undefined) {
      const bucket = Math.floor((target * scale - first) * bucketsPerCode);
      let index = starts[bucket] ?? last;
      let left = at(index);
      if (left <= target) {
        // Sixteen comparisons suffice to bisect even the largest bucketed table.
        const end = Math.min(last, index + 16);
        while (index < end) {
          const right = at(index + 1);
          if (right > target) {
            return (index + (target - left) / (right - left)) / last;
          }
          left = right;
          index++;
        }
      }
    }
    return bisect(target);
  };
};

const compile = (curve: Curve): ((output: number) => number) => {
  if (curve.kind === 'identity') {
    return output => output;
  }
  if (curve.kind === 'gamma') {
    const exponent = 1 / curve.gamma;
    return output => deterministicPow(clip(output), exponent);
  }
  if (curve.kind === 'table' && curve.values.length < 2) {
    return clip;
  }
  // ICC.1:2022, Annex F.1: a monotonically increasing or decreasing curve inverts by exchanging x and y. A flat stretch inverts to its highest x unless it ends at the end of the domain, where it inverts to its lowest x, and a value outside the curve's range inverts as the nearest value in it.
  const direction = evaluateCurve(curve, 1) < evaluateCurve(curve, 0) ? -1 : 1;
  const bottom = direction * evaluateCurve(curve, 0);
  const top = direction * evaluateCurve(curve, 1);
  if (curve.kind === 'table') {
    return tableInverse(curve.values, direction, bottom, top);
  }
  return output => invertBySearch(curve, { direction, target: Math.min(top, Math.max(bottom, direction * output)), top });
};

/** Compiles the inverse of `curve` once per curve object: identity and gamma curves invert directly, and table and parametric curves with their direction and ends computed once. */
export const compileInverse = (curve: Curve): ((output: number) => number) => {
  let inverse = inverses.get(curve);
  if (inverse === undefined) {
    inverse = compile(curve);
    inverses.set(curve, inverse);
  }
  return inverse;
};

export const invertCurve = (curve: Curve, output: number): number => compileInverse(curve)(output);
