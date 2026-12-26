import type { PdfDirectObject } from '../object/pdfObject.ts';
import type { CmykFunctionConfig, SampledCmykFunction } from './sampleCmykFunction.ts';

import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import fograBytes from '../../../../tests/fixtures/icc/fogra28l.icc?icc-bytes';
import { deltaE2000 } from '../color/deltaE2000.ts';
import { iccProfile, lut8 } from '../color/testing/iccProfiles.ts';
import { ResourceLimitError } from '../error/resourceLimitError.ts';
import { VALUE_WEIGHT } from '../error/workBudget.ts';
import { inflateZlib } from '../flate/inflate.ts';
import { parseIccProfile } from '../icc/iccProfile.ts';
import { pdfArray, pdfInteger, pdfName, pdfReal } from '../object/pdfObject.ts';
import { currentMeter, withOperation } from '../operation/operation.ts';
import { comparison } from '../testing/byteComparison.ts';
import { inOperation, inOperationOf } from '../testing/inOperation.ts';

import { sampleCmykFunction as sampleCmykFunctionRaw } from './sampleCmykFunction.ts';

const sampleCmykFunction = inOperationOf(sampleCmykFunctionRaw);

const destination = parseIccProfile(fograBytes);

const samples = (sampled: SampledCmykFunction): Uint8Array => inflateZlib(sampled.data).data;

const entries = (sampled: SampledCmykFunction): Record<string, PdfDirectObject> =>
  Object.fromEntries([...sampled.dictionary.entries()].map(([key, value]) => [new TextDecoder('latin1').decode(key), value]));

const oneInput = (evaluate: (input: number) => ReadonlyArray<number>, options?: Partial<CmykFunctionConfig>): SampledCmykFunction =>
  sampleCmykFunction({
    dimensions: 1,
    domain: [0, 1],
    evaluate: ([input]) => Float64Array.from(evaluate(input ?? Number.NaN)),
    evaluationBytes: 0,
    destination,
    lut8LabEncoding: undefined,
    ...options,
  });

const cyanRamp = (input: number): ReadonlyArray<number> => [input, 0, 0, 0];
const cyanWave = (input: number): ReadonlyArray<number> => [0.5 + 0.5 * Math.sin(40 * input), 0, 0, 0];
const cyanCurve = (input: number): ReadonlyArray<number> => [input ** 2, 0, 0, 0];
// Every grid with an even number of points puts the midpoint of one interval on the step, so refining never meets a tolerance.
const step = (input: number): ReadonlyArray<number> => (input < 0.5 ? [0, 0, 0, 0] : [1, 1, 1, 1]);
// Four distinct outputs on [0, 0.1), [0.1, 0.5), [0.5, 0.9) and [0.9, 1], so sampling the wrong domain changes the samples.
const pieces = (input: number): ReadonlyArray<number> => {
  if (input < 0.1) {
    return [0, 0, 0, 0];
  }
  if (input < 0.5) {
    return [0.25, 0.5, 0.75, 1];
  }
  return input < 0.9 ? [0, 1 / 65_535, 1, 0.5] : [1, 1, 1, 1];
};

const word = (value: number): ReadonlyArray<number> => [Math.floor(value / 256), value % 256];

const product = (inputs: ReadonlyArray<number>): number => inputs.reduce((result, input) => (result * (input - 2)) / 4, 1);

describe('sampled CMYK functions', () => {
  it.each([
    [5, 10],
    [2, 316],
  ])('samples %d inputs on a grid of %d, within 100000 samples', (dimensions, grid) => {
    const sampled = sampleCmykFunction({
      dimensions,
      domain: Array.from({ length: dimensions }, () => [0, 1]).flat(),
      evaluate: () => new Float64Array(4),
      evaluationBytes: 0,
      destination,
      lut8LabEncoding: undefined,
      grid,
    });
    expect(entries(sampled)['Size']).toStrictEqual(pdfArray(Array.from({ length: dimensions }, () => pdfInteger(grid))));
  });

  it.each([
    [2, 317],
    [5, 11],
  ])('refuses %d inputs on a grid of %d, beyond 100000 samples', (dimensions, grid) => {
    expect(() =>
      sampleCmykFunction({
        dimensions,
        domain: Array.from({ length: dimensions }, () => [0, 1]).flat(),
        evaluate: () => new Float64Array(4),
        evaluationBytes: 0,
        destination,
        lut8LabEncoding: undefined,
        grid,
      }),
    ).toThrow(ResourceLimitError);
    expect(() =>
      sampleCmykFunction({
        dimensions,
        domain: Array.from({ length: dimensions }, () => [0, 1]).flat(),
        evaluate: () => new Float64Array(4),
        evaluationBytes: 0,
        destination,
        lut8LabEncoding: undefined,
        grid,
      }),
    ).toThrow(expect.objectContaining({ reason: 'color-function-samples' }));
  });

  // Each sample of the grid, and the centre of each cell between them or of at most 4,096 of them, evaluates the function once.
  it.each([
    ['two inputs on a grid of 3', { dimensions: 2, domain: [0, 1, 0, 1], grid: 3 }, 9 + 4],
    ['two inputs on a grid of 65', { dimensions: 2, domain: [0, 1, 0, 1], grid: 65 }, 65 ** 2 + 4096],
    ['four inputs on a grid of 17', { dimensions: 4, domain: [0, 1, 0, 1, 0, 1, 0, 1], grid: 17 }, 17 ** 4 + 4096],
    ['one input on a grid of 256', { dimensions: 1, domain: [0, 1] }, 256 + 255],
  ])('charges each evaluation for %s as one value and what the function takes', (_, config, evaluations) => {
    let evaluated = 0;
    const evaluate = (): Float64Array => {
      evaluated++;
      return new Float64Array(4);
    };
    const used = inOperation(() => {
      sampleCmykFunctionRaw({ ...config, evaluate, evaluationBytes: 40, destination, lut8LabEncoding: undefined });
      return currentMeter().used;
    });
    expect([evaluated, used]).toStrictEqual([evaluations, evaluations * (VALUE_WEIGHT + 40)]);
  });

  it('charges a sample before it evaluates the function, so that a stop check ends the sampling between two of them', () => {
    const stop = new Error('stop');
    let evaluated = 0;
    const evaluate = (): Float64Array => {
      evaluated++;
      return new Float64Array(4);
    };
    const check = (): void => {
      if (evaluated > 0) {
        throw stop;
      }
    };
    const limits = { maxProcessedBytes: Number.MAX_SAFE_INTEGER, maxImageBytes: 0, stops: [check] };
    const run = (): SampledCmykFunction =>
      withOperation([], limits, () =>
        sampleCmykFunctionRaw({ dimensions: 4, domain: [0, 1, 0, 1, 0, 1, 0, 1], evaluate, evaluationBytes: 65_536, destination, lut8LabEncoding: undefined }),
      );
    expect(run).toThrow(stop);
    expect(evaluated).toBe(1);
  });

  // The ramp interpolates exactly, and the wave's midpoint error is about 0.12 at 256 samples and 0.03 at 512.
  it.each([
    ['a cyan ramp', cyanRamp, 256],
    ['a cyan wave', cyanWave, 512],
  ])('starts %s at 256 samples and doubles them until the midpoints are within 0.1', (_, evaluate, grid) => {
    const sampled = oneInput(evaluate);
    expect(entries(sampled)['Size']).toStrictEqual(pdfArray([pdfInteger(grid)]));
    expect(sampled.maxDeltaE2000).toBeLessThanOrEqual(0.1);
  });

  it('keeps the grid whose midpoint error equals the tolerance and refines past one just below it', () => {
    const coarse = oneInput(cyanCurve, { minimumGrid: 2, midpointTolerance: Number.POSITIVE_INFINITY });
    const atLimit = oneInput(cyanCurve, { minimumGrid: 2, midpointTolerance: coarse.maxDeltaE2000 });
    const belowLimit = oneInput(cyanCurve, { minimumGrid: 2, midpointTolerance: coarse.maxDeltaE2000 * (1 - Number.EPSILON * 4) });
    expect([coarse.maxDeltaE2000 > 0, entries(atLimit)['Size'], entries(belowLimit)['Size']]).toStrictEqual([
      true,
      pdfArray([pdfInteger(2)]),
      pdfArray([pdfInteger(4)]),
    ]);
  });

  it('stops refining at 4096 samples and reports the remaining midpoint error', () => {
    const sampled = oneInput(step, { minimumGrid: 2048 });
    expect(entries(sampled)['Size']).toStrictEqual(pdfArray([pdfInteger(4096)]));
    expect(sampled.maxDeltaE2000).toBeGreaterThan(0.1);
    expect(samples(sampled)).toHaveLength(4096 * 4 * 2);
  });

  // A lut8 A2B table whose a and b vary with cyan alone. ICC.1:2022, 6.3.4.2, Table 13 reads them in steps of 255 to the unit; the `adobe` encoding in steps of 256.
  it.each([
    { lut8LabEncoding: 'icc', step: 255 },
    { lut8LabEncoding: 'adobe', step: 256 },
  ] as const)('measures the midpoint error with the $lut8LabEncoding encoding of a lut8 destination', ({ lut8LabEncoding, step: unit }) => {
    const lut8Destination = iccProfile({
      header: { profileClass: 'output', colorSpace: 'CMYK', pcs: 'Lab' },
      deviceToPcs: { 1: lut8(4, 3, ([cyan = 0]) => [200, 128 + 100 * cyan, 128 - 100 * cyan]) },
    });
    const lab = (cyan: number): ReadonlyArray<number> => [(200 / 255) * 100, ((128 + 100 * cyan) / 255) * unit - 128, ((128 - 100 * cyan) / 255) * unit - 128];
    // On a 2-point grid the midpoint of cyan = input² is 0.25, and the table interpolates its ends to 0.5.
    const sampled = oneInput(cyanCurve, { destination: lut8Destination, lut8LabEncoding, minimumGrid: 2, midpointTolerance: Number.POSITIVE_INFINITY });
    expect(sampled.maxDeltaE2000).toBeCloseTo(deltaE2000(lab(0.25), lab(0.5)), 9);
  });

  // ISO 32000-1:2008, 7.10.2 Table 39: samples are BitsPerSample-bit unsigned integers, high-order byte first, each mapped over the output Range.
  it('rounds each channel to 16 bits, high byte first, over the domain the caller gives', () => {
    const sampled = oneInput(pieces, { domain: [0.2, 0.8], minimumGrid: 2, midpointTolerance: Number.POSITIVE_INFINITY });
    expect(samples(sampled)).toStrictEqual(Uint8Array.of(0x40, 0x00, 0x80, 0x00, 0xbf, 0xff, 0xff, 0xff, 0x00, 0x00, 0x00, 0x01, 0xff, 0xff, 0x80, 0x00));
    expect(entries(sampled)).toStrictEqual({
      FunctionType: pdfInteger(0),
      Domain: pdfArray([pdfReal(0.2), pdfReal(0.8)]),
      Range: pdfArray([0, 1, 0, 1, 0, 1, 0, 1].map(value => pdfInteger(value))),
      Size: pdfArray([pdfInteger(2)]),
      BitsPerSample: pdfInteger(16),
      Order: pdfInteger(1),
      Filter: pdfName('FlateDecode'),
    });
  });

  // ISO 32000-1:2008, 7.10.2: the first input varies fastest in the sample table.
  it('samples a two-input function on its fixed grid with the first input varying fastest', () => {
    const sampled = sampleCmykFunction({
      dimensions: 2,
      domain: [0, 1, 10, 20],
      evaluate: ([first = 0, second = 0]) => Float64Array.of(first, (second - 10) / 10, first < 0.5 ? 0 : 1, 0),
      evaluationBytes: 0,
      destination,
      lut8LabEncoding: undefined,
      grid: 3,
    });
    const levels = [0, 32_768, 65_535];
    const expected = Array.from({ length: 9 }, (_, index) => {
      const first = levels[index % 3] ?? 0;
      return [...word(first), ...word(levels[Math.floor(index / 3)] ?? 0), ...word(index % 3 === 0 ? 0 : 65_535), 0, 0];
    }).flat();
    expect(samples(sampled)).toStrictEqual(Uint8Array.from(expected));
    expect(entries(sampled)['Size']).toStrictEqual(pdfArray([pdfInteger(3), pdfInteger(3)]));
  });

  // Table 39: a sampled function is interpolated between its samples along each input, which gives a product of its inputs exactly and a step in none of the cells it crosses.
  it.each([
    { name: 'two inputs', dimensions: 2, grid: 65 },
    { name: 'three inputs', dimensions: 3, grid: 17 },
    { name: 'four inputs', dimensions: 4, grid: 17 },
  ])('measures the error of $name between the samples', ({ dimensions, grid }) => {
    const domain = Array.from({ length: dimensions }, () => [2, 6]).flat();
    const measured = (cyan: (inputs: ReadonlyArray<number>) => number): number =>
      sampleCmykFunction({
        dimensions,
        domain,
        evaluate: inputs => Float64Array.of(cyan(inputs), 0, 0, 0),
        evaluationBytes: 0,
        destination,
        lut8LabEncoding: undefined,
        grid,
      }).maxDeltaE2000;
    expect(measured(product)).toBeLessThan(1e-6);
    // The step along the last input is within the cells around 4.001.
    expect(measured(inputs => ((inputs.at(-1) ?? 0) < 4.001 ? 0 : 1))).toBeGreaterThan(10);
  });
});

// A cyan and magenta wave whose frequency decides how many doublings the midpoint tolerance needs.
const wave =
  (frequency: number, phase: number) =>
  (input: number): ReadonlyArray<number> => [0.5 + 0.5 * Math.sin(frequency * input + phase), 0.5 + 0.5 * Math.cos(frequency * input), 0, 0];

describe('properties', () => {
  it('chooses the first doubled grid whose own midpoint error meets the tolerance, up to 4096', async () => {
    await fc.assert(
      fc.property(
        fc.double({ min: 1, max: 60, noNaN: true }),
        fc.double({ min: 0, max: 6, noNaN: true }),
        fc.integer({ min: 1, max: 8 }),
        fc.double({ min: 0.05, max: 1, noNaN: true }),
        (frequency, phase, exponent, tolerance) => {
          const minimumGrid = 2 ** exponent;
          const evaluate = wave(frequency, phase);
          const single = (grid: number): SampledCmykFunction => oneInput(evaluate, { minimumGrid: grid, midpointTolerance: Number.POSITIVE_INFINITY });
          let grid = minimumGrid;
          while (grid < 4096 && single(grid).maxDeltaE2000 > tolerance) {
            grid *= 2;
          }
          const sampled = oneInput(evaluate, { minimumGrid, midpointTolerance: tolerance });
          const expected = single(grid);
          const expectedSamples = samples(expected);
          expect([entries(sampled)['Size'], sampled.maxDeltaE2000, comparison(samples(sampled), expectedSamples)]).toStrictEqual([
            pdfArray([pdfInteger(grid)]),
            expected.maxDeltaE2000,
            [expectedSamples.byteLength, -1],
          ]);
          expect(samples(sampled)).toHaveLength(grid * 4 * 2);
        },
      ),
    );
  }, 60_000);
});
