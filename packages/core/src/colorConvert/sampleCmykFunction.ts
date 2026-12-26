import type { Lut8LabEncoding } from '../color/pcs.ts';
import type { IccProfile } from '../icc/iccProfile.ts';

import { ByteWriter } from '../bytes/byteWriter.ts';
import { deltaE2000 } from '../color/deltaE2000.ts';
import { labEvaluator } from '../color/profilePipeline.ts';
import { ResourceLimitError } from '../error/resourceLimitError.ts';
import { VALUE_WEIGHT } from '../error/workBudget.ts';
import { deflateZlib } from '../flate/deflate.ts';
import { wholePower } from '../number/wholePower.ts';
import { PdfDictionaryEntries } from '../object/pdfDictionaryEntries.ts';
import { pdfArray, pdfInteger, pdfName, pdfReal } from '../object/pdfObject.ts';
import { currentMeter } from '../operation/operation.ts';

export interface SampledCmykFunction {
  readonly kind: 'sampled';
  readonly dictionary: PdfDictionaryEntries;
  readonly data: Uint8Array;
  readonly maxDeltaE2000: number;
}

export interface CmykFunctionConfig {
  readonly dimensions: number;
  readonly domain: ReadonlyArray<number>;
  readonly evaluate: (values: ReadonlyArray<number>) => Float64Array;
  /** The processed bytes that `evaluate` takes for the function, besides converting its colour. */
  readonly evaluationBytes: number;
  readonly destination: IccProfile;
  /** How a lut8 tag of `destination` is read when the errors between samples are measured: the choice in the conversion's options, where undefined means `icc`. Required, so that no caller leaves the choice out. */
  readonly lut8LabEncoding: Lut8LabEncoding | undefined;
  readonly grid?: number;
  /** The samples that a function of one input is given at first, 256 by default, of at most 4096. */
  readonly minimumGrid?: number;
  readonly midpointTolerance?: number;
}

/** The samples that a function of one input is given at first where nothing asks for fewer or more. */
export const DEFAULT_GRID = 256;
/** The error, in ΔE2000, above which a function is sampled more finely, and reported where that does not reduce it, where nothing asks for another. */
export const DEFAULT_TOLERANCE = 0.1;
const MAXIMUM_GRID = 4096;

interface TintSamples {
  readonly grid: number;
  readonly values: Float64Array;
  readonly maxDeltaE2000: number;
}

// CWE-770: each sample evaluates the function and converts a colour, however few bytes describe the function, so each is charged before it is evaluated, which also asks `shouldStop` between them.
const evaluated = (config: CmykFunctionConfig, input: ReadonlyArray<number>): Float64Array => {
  currentMeter().charge(VALUE_WEIGHT + config.evaluationBytes);
  return config.evaluate(input);
};

const gridValues = (config: CmykFunctionConfig, grid: number): Float64Array => {
  const { dimensions, domain } = config;
  const count = wholePower(grid, dimensions);
  if (!Number.isSafeInteger(count) || count > 100_000) {
    throw new ResourceLimitError('color-function-samples', 'colour function table exceeds the sampling limit');
  }
  const values = new Float64Array(count * 4);
  for (let index = 0; index < count; index++) {
    const inputs: Array<number> = [];
    for (let axis = 0; axis < dimensions; axis++) {
      const fraction = (Math.floor(index / wholePower(grid, axis)) % grid) / (grid - 1);
      inputs.push((domain[axis * 2] ?? 0) + fraction * ((domain[axis * 2 + 1] ?? 1) - (domain[axis * 2] ?? 0)));
    }
    values.set(evaluated(config, inputs), index * 4);
  }
  return values;
};

/** The largest error, in ΔE2000, of the colour that interpolating the samples gives at the centre of a cell between them (ISO 32000-1:2008, 7.10.2), measured in every cell, or in `MAXIMUM_GRID` of them spread evenly over a grid with more. */
const centreError = (config: CmykFunctionConfig, values: Float64Array, grid: number): number => {
  const { dimensions, domain, destination } = config;
  const lab = labEvaluator(destination, 'relativeColorimetric', config.lut8LabEncoding ?? 'icc');
  const cells = grid - 1;
  let measured = cells;
  while (wholePower(measured, dimensions) > MAXIMUM_GRID) {
    measured--;
  }
  const count = wholePower(measured, dimensions);
  const corners = 2 ** dimensions;
  const strides = Array.from({ length: dimensions }, (_, axis) => wholePower(grid, axis));
  let maximum = 0;
  for (let index = 0; index < count; index++) {
    const cell = strides.map((_, axis) => Math.floor(((Math.floor(index / wholePower(measured, axis)) % measured) * cells) / measured));
    const input = cell.map((position, axis) => {
      const low = domain[axis * 2] ?? 0;
      return low + ((position + 0.5) / cells) * ((domain[axis * 2 + 1] ?? 1) - low);
    });
    const exact = evaluated(config, input);
    const interpolated = new Float64Array(4);
    for (let corner = 0; corner < corners; corner++) {
      const sample = strides.reduce((sum, stride, axis) => sum + ((cell[axis] ?? 0) + (Math.floor(corner / 2 ** axis) % 2)) * stride, 0);
      for (let channel = 0; channel < 4; channel++) {
        interpolated[channel] = (interpolated[channel] ?? 0) + (values[sample * 4 + channel] ?? 0) / corners;
      }
    }
    maximum = Math.max(maximum, deltaE2000(lab(exact), lab(interpolated)));
  }
  return maximum;
};

const samples = (config: CmykFunctionConfig): TintSamples => {
  if (config.dimensions > 1) {
    const grid = config.grid ?? 17;
    const values = gridValues(config, grid);
    return { grid, values, maxDeltaE2000: centreError(config, values, grid) };
  }
  for (let grid = Math.min(config.minimumGrid ?? DEFAULT_GRID, MAXIMUM_GRID); ; grid = Math.min(grid * 2, MAXIMUM_GRID)) {
    const values = gridValues(config, grid);
    const maxDeltaE2000 = centreError(config, values, grid);
    if (maxDeltaE2000 <= (config.midpointTolerance ?? DEFAULT_TOLERANCE) || grid >= MAXIMUM_GRID) {
      return { grid, values, maxDeltaE2000 };
    }
  }
};

/** Writes a Type 0 CMYK function and measures its error between the samples, which are doubled for a function of one input until it is within the tolerance. */
export const sampleCmykFunction = (config: CmykFunctionConfig): SampledCmykFunction => {
  const sampled = samples(config);
  const writer = new ByteWriter();
  for (const value of sampled.values) {
    const quantized = Math.round(value * 65_535);
    writer.writeByte(Math.floor(quantized / 256));
    writer.writeByte(quantized % 256);
  }
  const dictionary = new PdfDictionaryEntries([
    // ISO 32000-1:2008, 7.10.2 Table 39: Size fixes each input grid and BitsPerSample is 16 here.
    [pdfName('FunctionType').bytes, pdfInteger(0)],
    [pdfName('Domain').bytes, pdfArray(config.domain.map(value => pdfReal(value)))],
    [pdfName('Range').bytes, pdfArray([0, 1, 0, 1, 0, 1, 0, 1].map(value => pdfInteger(value)))],
    [pdfName('Size').bytes, pdfArray(Array.from({ length: config.dimensions }, () => pdfInteger(sampled.grid)))],
    [pdfName('BitsPerSample').bytes, pdfInteger(16)],
    [pdfName('Order').bytes, pdfInteger(1)],
    [pdfName('Filter').bytes, pdfName('FlateDecode')],
  ]);
  return { kind: 'sampled', dictionary, data: deflateZlib(writer.toUint8Array()), maxDeltaE2000: sampled.maxDeltaE2000 };
};
