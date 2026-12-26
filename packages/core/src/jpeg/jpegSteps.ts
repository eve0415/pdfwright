import type { Frame } from './jpegSyntax.ts';

import { WorkBudget } from '../error/workBudget.ts';

import { paddedGrids } from './jpegCoefficients.ts';

/** The budgets reading the headers charges: entropy-coded bytes to `steps` alone, and every other step to both. */
export interface HeaderBudgets {
  readonly steps: WorkBudget;
  readonly segmentSteps: WorkBudget;
}

export const chargeSegments = (budgets: HeaderBudgets, count: number): void => {
  budgets.segmentSteps.charge(count);
  budgets.steps.charge(count);
};

export const STEPS_MESSAGE = 'JPEG decoding exceeds maxDecodeSteps';

export const decodeSteps = (limit: number, used: number): WorkBudget => {
  const steps = new WorkBudget(limit, 'max-decode-steps', STEPS_MESSAGE);
  steps.charge(used);
  return steps;
};

// The steps reading the headers may take before the frame header is read, and the steps every default limit adds to the frame's own.
export const BASE_DECODE_STEPS = 65_536;

// The default maxDecodeSteps: steps per coefficient of the padded component grids, and the base. DecodeJpegOptions.maxDecodeSteps documents what a frame can take against it.
export const defaultDecodeSteps = (frame: Frame, progressive: boolean): number =>
  (progressive ? 96 : 16) * 64 * paddedGrids(frame).reduce((sum, grid) => sum + grid.columns * grid.rows, 0) + BASE_DECODE_STEPS;
