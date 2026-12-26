import type { Curve } from '../icc/iccTags.ts';

import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { compileCurve, compileInverse, evaluateCurve } from './curve.ts';

const table = (samples: ReadonlyArray<number>): Curve => ({ kind: 'table', values: Uint16Array.from(samples) });
const invertCurve = (curve: Curve, output: number): number => compileInverse(curve)(output);

describe('icc curve domains', () => {
  it('clips gamma and parametric inputs before exponentiation', () => {
    expect(evaluateCurve({ kind: 'gamma', gamma: 1.8 }, -0.1)).toBe(0);
    expect(evaluateCurve({ kind: 'gamma', gamma: 1.8 }, 1.1)).toBe(1);
    expect(evaluateCurve({ kind: 'parametric', functionType: 0, params: [1.8] }, -0.1)).toBe(0);
    expect(invertCurve({ kind: 'gamma', gamma: 1.8 }, -0.1)).toBe(0);
  });
});

// ICC.1:2022, 10.18, Table 68: the five parametric function types, each with its own threshold, and every output clipped to [0, 1].
describe('icc parametric curves', () => {
  it.each([
    // Type 2 is (a·x + b)^g + c from x = -b/a, and c below it.
    { type: 2 as const, params: [2, 1, -0.5, 0.1], input: 0.25, expected: 0.1 },
    { type: 2 as const, params: [2, 1, -0.5, 0.1], input: 0.5, expected: 0.1 },
    { type: 2 as const, params: [2, 1, -0.5, 0.1], input: 0.75, expected: 0.0625 + 0.1 },
    // Type 3 is (a·x + b)^g from x = d, and c·x below it; these parameters jump at d, so the comparison at d is observable.
    { type: 3 as const, params: [2, 0.5, 0.3, 0.4, 0.5], input: 0.25, expected: 0.1 },
    { type: 3 as const, params: [2, 0.5, 0.3, 0.4, 0.5], input: 0.5, expected: 0.3025 },
    { type: 3 as const, params: [2, 0.5, 0.3, 0.4, 0.5], input: 0.8, expected: 0.49 },
    // Type 4 is (a·x + b)^g + e from x = d, and c·x + f below it.
    { type: 4 as const, params: [2, 0.5, 0.3, 0.4, 0.5, 0.05, 0.02], input: 0.25, expected: 0.12 },
    { type: 4 as const, params: [2, 0.5, 0.3, 0.4, 0.5, 0.05, 0.02], input: 0.5, expected: 0.3525 },
    { type: 4 as const, params: [2, 0.5, 0.3, 0.4, 0.5, 0.05, 0.02], input: 0.8, expected: 0.54 },
    // Where a·x + b is negative the power is 0, whichever side of -b/a or d the input lies on (LittleCMS 2.16 cmsgamma.c, DefaultEvalParametricFn).
    { type: 1 as const, params: [2.4, -1, 0.5], input: 0.75, expected: 0 },
    { type: 2 as const, params: [2.4, -1, 0.5, 0.25], input: 0.75, expected: 0.25 },
    { type: 3 as const, params: [2.4, 1, -0.25, 0.5, 0.125], input: 0.0625, expected: 0.03125 },
    { type: 3 as const, params: [2.4, 1, -0.25, 0.5, 0.125], input: 0.125, expected: 0 },
    { type: 3 as const, params: [2, 1, -0.25, 0.5, 0.125], input: 0.75, expected: 0.25 },
    { type: 4 as const, params: [2.4, 1, -0.25, 0.5, 0.125, 0.375, 0.0625], input: 0.125, expected: 0.375 },
    { type: 4 as const, params: [2, 1, -0.25, 0.5, 0.125, 0.375, 0.0625], input: 0.75, expected: 0.625 },
    // The outer clip holds type 1 with g = 1, a = 2 and b = -0.5 at 1 where it would reach 1.5.
    { type: 1 as const, params: [1, 2, -0.5], input: 1, expected: 1 },
    { type: 4 as const, params: [2, 0.5, 0.3, 0.4, 0.5, 0.05, -0.3], input: 0.25, expected: 0 },
  ])('evaluates function type $type with $params at $input as $expected', ({ type, params, input, expected }) => {
    expect(evaluateCurve({ kind: 'parametric', functionType: type, params }, input)).toBeCloseTo(expected, 12);
  });

  it('raises a type 0 curve to a non-integer power', () => {
    expect(evaluateCurve({ kind: 'parametric', functionType: 0, params: [2.4] }, 0.5)).toBeCloseTo(0.5 ** 2.4, 12);
  });
});

describe('icc sampled curves', () => {
  it('clips inputs outside [0, 1] to the end samples', () => {
    expect(evaluateCurve(table([16_384, 65_535]), -0.2)).toBeCloseTo(16_384 / 65_535, 12);
    expect(evaluateCurve(table([16_384, 65_535]), 1.2)).toBe(1);
  });

  it.each([
    { label: '8-bit (0, 255)', values: Uint8Array.of(0, 255), expected: 0.5 },
    { label: '8-bit (0, 51)', values: Uint8Array.of(0, 51), expected: 0.1 },
    { label: '16-bit (0, 51)', values: Uint16Array.of(0, 51), expected: 25.5 / 65_535 },
  ])('scales $label samples to the unit range at 0.5', ({ values, expected }) => {
    expect(evaluateCurve({ kind: 'table', values }, 0.5)).toBeCloseTo(expected, 12);
  });

  it('passes identity curves through in both directions without clipping', () => {
    expect(evaluateCurve({ kind: 'identity' }, 2)).toBe(2);
    expect(invertCurve({ kind: 'identity' }, 2)).toBe(2);
    expect(invertCurve({ kind: 'identity' }, -0.5)).toBe(-0.5);
  });

  it.each([
    { output: -1, expected: 0 },
    { output: 0.3, expected: 0.3 },
    { output: 2, expected: 1 },
  ])('inverts a one-sample table as the clipped identity: $output gives $expected', ({ output, expected }) => {
    expect(invertCurve(table([40_000]), output)).toBe(expected);
  });

  it.each([0, 30_000].flatMap(level => [...new Set([0, 0.2, level / 65_535, 1])].map(output => ({ level, output }))))(
    'inverts a flat table at level $level to its lowest input, since the flat stretch ends the domain: $output',
    ({ level, output }) => {
      expect(invertCurve(table([level, level, level]), output)).toBe(0);
    },
  );
});

describe('compiled curves', () => {
  // Identity is the one kind that keeps the sign of a zero input, so a value kept for +0 would be wrong for -0.
  it('returns -0 for -0 from an identity curve compiled for rows after converting +0', () => {
    const curve = compileCurve({ kind: 'identity' }, 'rows');
    expect(curve(0)).toBe(0);
    expect(curve(-0)).toBe(-0);
  });
});

// Expected inverses follow ICC.1:2022, Annex F.1: a flat stretch inverts to its highest x unless it ends at the end of the domain, where it inverts to its lowest x, and a value outside the curve's range inverts as the nearest value in it.
describe('icc curve inversion', () => {
  it('inverts an interior flat stretch to its highest input', () => {
    expect(invertCurve(table([0, 32_768, 32_768, 65_535]), 32_768 / 65_535)).toBeCloseTo(2 / 3, 9);
    expect(invertCurve(table([0, 0, 65_535]), 0)).toBeCloseTo(0.5, 9);
  });

  it('inverts a flat stretch that ends the domain to its lowest input', () => {
    expect(invertCurve(table([0, 32_768, 65_535, 65_535]), 1)).toBeCloseTo(2 / 3, 9);
  });

  it('inverts a value outside the curve range as the nearest value in it', () => {
    expect(invertCurve(table([16_384, 65_535]), 0)).toBeCloseTo(0, 9);
    expect(invertCurve(table([0, 32_768]), 1)).toBeCloseTo(1, 9);
    expect(invertCurve(table([0, 0, 32_768]), -1)).toBeCloseTo(0.5, 9);
  });

  it('inverts decreasing table curves', () => {
    expect(invertCurve(table([65_535, 0]), 0.25)).toBeCloseTo(0.75, 9);
    expect(invertCurve(table([65_535, 40_000, 12_000, 0]), 20_000 / 65_535)).toBeCloseTo((1 + 20_000 / 28_000) / 3, 9);
  });

  it('applies the flat stretch and range rules to decreasing table curves', () => {
    expect(invertCurve(table([65_535, 30_000, 30_000, 0]), 30_000 / 65_535)).toBeCloseTo(2 / 3, 9);
    expect(invertCurve(table([65_535, 0, 0]), 0)).toBeCloseTo(0.5, 9);
    expect(invertCurve(table([65_535, 0]), 2)).toBeCloseTo(0, 9);
    expect(invertCurve(table([65_535, 2000]), 0)).toBeCloseTo(1, 9);
  });

  it('applies the same rules to parametric curves', () => {
    // Function type 1 with g = 1, a = 2 and b = -0.5 is 0 up to x = 0.25 and reaches 1 at x = 0.75, where clipping holds it.
    const curve: Curve = { kind: 'parametric', functionType: 1, params: [1, 2, -0.5] };
    expect(invertCurve(curve, 0)).toBeCloseTo(0.25, 9);
    expect(invertCurve(curve, 0.5)).toBeCloseTo(0.5, 9);
    expect(invertCurve(curve, 1)).toBeCloseTo(0.75, 9);
  });
});

// Sample k of a 1,024-sample table rising in uneven steps, (k² / 1023 + k) × 32.03 rounded down.
const INCREASING = Array.from({ length: 1024 }, (_, index) => Math.floor(((index * index) / 1023 + index) * 32.03));

// The doubles inversion returned, recorded when it searched each table afresh on every call, at sample values, between them, at and past both ends, on flat stretches and on a table that is not monotonic; a change to the order of its arithmetic or to the segment it picks moves some of them.
const RECORDED: ReadonlyArray<{ name: string; curve: Curve; outputs: ReadonlyArray<number>; expected: ReadonlyArray<number> }> = [
  {
    name: 'an increasing 1,024-sample table',
    curve: table(INCREASING),
    outputs: [
      0,
      0.001,
      0.25,
      0.5,
      (INCREASING[700] ?? 0) / 65_535,
      ((INCREASING[700] ?? 0) + 1) / 65_535,
      0.999,
      (INCREASING[1023] ?? 0) / 65_535,
      1,
      1.5,
      -0.5,
    ],
    expected: [0, 0.002001924486803519, 0.3660408811618489, 0.6180555555555556, 0.6842619745845552, 0.6842748366517467, 0.9993530567774519, 1, 1, 1, 0],
  },
  {
    name: 'a decreasing 1,024-sample table',
    curve: table(INCREASING.toReversed()),
    outputs: [0, 0.001, 0.25, 0.5, (INCREASING[700] ?? 0) / 65_535, 0.999, (INCREASING[1023] ?? 0) / 65_535, 1, -0.5],
    expected: [1, 0.9979980755131965, 0.633959118838151, 0.3819444444444445, 0.31573802541544477, 0.0006469432225480643, 0, 0, 1],
  },
  {
    name: 'a table with interior and final flat stretches',
    curve: table([0, 1000, 20_000, 20_000, 20_000, 40_000, 65_535, 65_535, 65_535]),
    outputs: [0, 20_000 / 65_535, 30_000 / 65_535, 40_000 / 65_535, 1, 0.9],
    expected: [0, 0.5, 0.5625, 0.625, 0.75, 0.7179190327002154],
  },
  {
    name: 'a table with an initial flat stretch below its top',
    curve: table([0, 0, 0, 30_000, 65_000]),
    outputs: [0, 0.2, 65_000 / 65_535, 1],
    expected: [0.5, 0.609225, 1, 1],
  },
  {
    name: 'a decreasing table with flat stretches',
    curve: table([65_535, 65_535, 30_000, 30_000, 0, 0]),
    outputs: [0, 30_000 / 65_535, 0.75, 1, 0.2],
    expected: [0.8, 0.6, 0.29221190375685946, 0.2, 0.71262],
  },
  {
    name: 'a table that is not monotonic',
    curve: table([0, 50_000, 10_000, 40_000, 30_000, 65_535]),
    outputs: [0, 0.1, 0.3, 0.5, 0.7, 1],
    expected: [0, 0.026214000000000005, 0.4644033333333333, 0.5517833333333333, 0.8893457154917688, 1],
  },
  {
    name: 'a two-sample table',
    curve: table([1000, 64_000]),
    outputs: [0, 0.5, 1],
    expected: [0, 0.5042460317460318, 1],
  },
  {
    name: 'an 8-bit table',
    curve: { kind: 'table', values: Uint8Array.of(0, 3, 40, 41, 41, 200, 255) },
    outputs: [0, 41 / 255, 0.5, 1, 0.01],
    expected: [0, 0.6666666666666666, 0.7573375262054508, 1, 0.14166666666666666],
  },
];

describe('recorded inversions', () => {
  it.each(RECORDED)('returns the recorded doubles for $name', ({ curve, outputs, expected }) => {
    expect(outputs.map(output => invertCurve(curve, output))).toStrictEqual(expected);
  });
});

// The double `step` places from a positive `value`, by its IEEE 754 bit pattern.
const adjacent = (value: number, step: -1 | 0 | 1): number => {
  const view = new DataView(new ArrayBuffer(8));
  view.setFloat64(0, value);
  view.setBigInt64(0, view.getBigInt64(0) + BigInt(step));
  return view.getFloat64(0);
};

// ICC.1:2022, Annex F.1, by a scan of every sample: the segment from the highest sample at or below the target, or, at the top value, the segment ending at the lowest sample that reaches it.
const scanned = (samples: ReadonlyArray<number>, output: number): number => {
  const last = samples.length - 1;
  const direction = (samples[last] ?? 0) < (samples[0] ?? 0) ? -1 : 1;
  const at = (index: number): number => (direction * (samples[index] ?? 0)) / 65_535;
  const top = direction * evaluateCurve(table(samples), 1);
  const target = Math.min(top, Math.max(direction * evaluateCurve(table(samples), 0), direction * output));
  if (target >= top) {
    const reaching = samples.findIndex((_, index) => at(index) >= top);
    return reaching === 0 ? 0 : (reaching - 1 + (top - at(reaching - 1)) / (at(reaching) - at(reaching - 1))) / last;
  }
  const below = samples.findLastIndex((_, index) => index < last && at(index) <= target);
  return (below + (target - at(below)) / (at(below + 1) - at(below))) / last;
};

it('inverts crowded buckets on the last step of a short scan and beyond it, including a flat stretch', () => {
  const samples = [...Array.from({ length: 17 }, (_, index) => index), 16, 19, 65_535];
  const curve = table(samples);
  const targets = [15.5, 16, 17.5].map(code => code / 65_535);
  expect(targets.map(target => invertCurve(curve, target))).toStrictEqual(targets.map(target => scanned(samples, target)));
});

describe('properties', () => {
  // Strictly monotonic tables: distinct 16-bit samples, sorted up or down.
  const strictTable = fc
    .tuple(fc.uniqueArray(fc.integer({ min: 0, max: 65_535 }), { minLength: 2, maxLength: 24 }), fc.boolean())
    .map(([samples, increasing]) => samples.toSorted((left, right) => (increasing ? left - right : right - left)));
  const unit = fc.double({ min: 0, max: 1, noNaN: true });

  it('inverts a strictly monotonic table to an input it maps back to the target', async () => {
    await fc.assert(
      fc.property(strictTable, unit, (samples, position) => {
        const curve = table(samples);
        const low = Math.min(evaluateCurve(curve, 0), evaluateCurve(curve, 1));
        const high = Math.max(evaluateCurve(curve, 0), evaluateCurve(curve, 1));
        const target = low + position * (high - low);
        expect(evaluateCurve(curve, invertCurve(curve, target))).toBeCloseTo(target, 9);
      }),
    );
  });

  // Tables whose samples are multiples of 255 from 0 to 256 × 255, sorted up or down with repeats, so that splitting their range into any multiple of 256 equal parts puts boundaries on sample values; targets are a sample's value and the doubles next to it.
  const edgeTable = fc
    .tuple(fc.array(fc.integer({ min: 0, max: 256 }), { maxLength: 40 }), fc.boolean())
    .map(([steps, increasing]) => [0, ...steps, 256].map(step => step * 255).toSorted((left, right) => (increasing ? left - right : right - left)));
  it('inverts a monotonic table to the doubles a scan of every sample gives, at and beside each sample value', async () => {
    await fc.assert(
      fc.property(edgeTable, fc.nat(), fc.constantFrom(-1, 0, 1), (samples, pick, step: -1 | 0 | 1) => {
        const output = adjacent((samples[pick % samples.length] ?? 0) / 65_535, step);
        expect(invertCurve(table(samples), output)).toBe(scanned(samples, output));
      }),
    );
  });

  // Types 0–2 with g ≥ 1 and a > 0 never fall on [0, 1], and with b < 0 they are flat up to -b / a, where a·x + b is 0; g ≥ 1 bounds the slope, so a 1e-12 search error stays below 1e-9 in the output.
  // Types 3 and 4 take the same power segment from d up, flat while a·x + b is negative, and a line below d whose slope c (type 3) or offset f (type 4) is solved so the two segments meet at d, since a jump leaves outputs no input reaches; d ≥ 0.05 keeps the line's slope below 40.
  const parametric = fc.oneof(
    fc.tuple(fc.double({ min: 1, max: 3, noNaN: true })).map(([g]): Curve => ({ kind: 'parametric', functionType: 0, params: [g] })),
    fc
      .tuple(fc.double({ min: 1, max: 3, noNaN: true }), fc.double({ min: 0.5, max: 2, noNaN: true }), fc.double({ min: -0.5, max: 0.5, noNaN: true }))
      .map(([g, a, b]): Curve => ({ kind: 'parametric', functionType: 1, params: [g, a, b] })),
    fc
      .tuple(
        fc.double({ min: 1, max: 3, noNaN: true }),
        fc.double({ min: 0.5, max: 2, noNaN: true }),
        fc.double({ min: -0.5, max: 0.5, noNaN: true }),
        fc.double({ min: 0, max: 0.3, noNaN: true }),
      )
      .map(([g, a, b, c]): Curve => ({ kind: 'parametric', functionType: 2, params: [g, a, b, c] })),
    fc
      .tuple(
        fc.double({ min: 1, max: 3, noNaN: true }),
        fc.double({ min: 0.5, max: 2, noNaN: true }),
        fc.double({ min: -0.5, max: 0.5, noNaN: true }),
        fc.double({ min: 0.05, max: 0.95, noNaN: true }),
      )
      .map(([g, a, b, d]): Curve => ({ kind: 'parametric', functionType: 3, params: [g, a, b, Math.max(0, a * d + b) ** g / d, d] })),
    fc
      .tuple(
        fc.double({ min: 1, max: 3, noNaN: true }),
        fc.double({ min: 0.5, max: 2, noNaN: true }),
        fc.double({ min: -0.5, max: 0.5, noNaN: true }),
        fc.double({ min: 0, max: 4, noNaN: true }),
        fc.double({ min: 0.05, max: 0.95, noNaN: true }),
        fc.double({ min: 0, max: 0.3, noNaN: true }),
      )
      .map(([g, a, b, c, d, e]): Curve => ({ kind: 'parametric', functionType: 4, params: [g, a, b, c, d, e, Math.max(0, a * d + b) ** g + e - c * d] })),
  );

  it('inverts an increasing parametric curve to an input it maps back to the target', async () => {
    await fc.assert(
      fc.property(parametric, unit, (curve, position) => {
        const low = evaluateCurve(curve, 0);
        const target = low + position * (evaluateCurve(curve, 1) - low);
        expect(evaluateCurve(curve, invertCurve(curve, target))).toBeCloseTo(target, 9);
      }),
    );
  });

  // ICC.1:2022, Annex F.1: a flat stretch inverts to its highest x unless it ends at the end of the domain, where it inverts to its lowest x.
  it('inverts a flat stretch to its highest input, or to its lowest when it ends the domain', async () => {
    await fc.assert(
      fc.property(
        strictTable.filter(samples => samples.length >= 3),
        fc.nat(),
        fc.nat(),
        (samples, first, second) => {
          const last = samples.length - 1;
          const start = first % samples.length;
          const end = start + (second % (samples.length - start));
          const level = samples[start] ?? 0;
          const flat = samples.map((value, index) => (index >= start && index <= end ? level : value));
          const expected = end === last ? start / last : end / last;
          expect(invertCurve(table(flat), level / 65_535)).toBeCloseTo(expected, 12);
        },
      ),
    );
  });

  // Every kind of curve: tables of 8-bit and 16-bit samples from 0 to 20 entries, so that the tables of fewer than 2 entries are among them, and parametric curves of every function type with parameters that can make the base of the power negative.
  const anyCurve = fc.oneof(
    fc.constant<Curve>({ kind: 'identity' }),
    fc.double({ min: 0.2, max: 3, noNaN: true }).map((gamma): Curve => ({ kind: 'gamma', gamma })),
    fc.array(fc.integer({ min: 0, max: 255 }), { maxLength: 20 }).map((samples): Curve => ({ kind: 'table', values: Uint8Array.from(samples) })),
    fc.array(fc.integer({ min: 0, max: 65_535 }), { maxLength: 20 }).map((samples): Curve => ({ kind: 'table', values: Uint16Array.from(samples) })),
    fc
      .tuple(fc.constantFrom(0, 1, 2, 3, 4), fc.array(fc.double({ min: -2, max: 3, noNaN: true }), { minLength: 7, maxLength: 7 }))
      .map(([functionType, params]): Curve => ({ kind: 'parametric', functionType, params })),
  );
  // The 8-bit sample values k / 255 and the codes one past each end, zeros of both signs, and values between and outside the codes, spread evenly and, as fc.double spreads them, mostly near 0.
  const curveInput = fc.oneof(
    fc.integer({ min: -1, max: 256 }).map(code => code / 255),
    fc.constantFrom(0, -0, 1),
    fc.integer({ min: -499_991, max: 1_499_973 }).map(step => step / 999_983),
    fc.double({ min: -0.5, max: 1.5, noNaN: true }),
  );

  it('compiles a curve into the function evaluateCurve applies, for rows on a value it has kept and for any value', async () => {
    await fc.assert(
      fc.property(anyCurve, fc.array(curveInput, { minLength: 1, maxLength: 40 }), (curve, inputs) => {
        const rows = compileCurve(curve, 'rows');
        const values = compileCurve(curve, 'values');
        for (const input of [...inputs, ...inputs]) {
          const expected = evaluateCurve(curve, input);
          expect(rows(input)).toBe(expected);
          expect(values(input)).toBe(expected);
        }
      }),
    );
  });
});
