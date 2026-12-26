import type { GeometryWork } from '../path.ts';

import { currentMeter } from '../../operation/operation.ts';

/** The processed bytes the conversion of a colour to sRGB is charged before it, where a paint converts more than its own: by an image's row converter, each of the 2^n codes of one component, each miss of the cache of two to four components and each pixel past four; and each sample of a shading's Function. */
export const CONVERSION_BYTES = 32;

/** The processed bytes each segment a flattened path or a stroke outline emits is charged: the two 8-byte coordinates of its end point. */
export const SEGMENT_BYTES = 16;

/** The processed bytes each dash step is charged, and each dash array entry a stroke reads: a step adds at most one point to a dash run, the size of a segment. */
export const DASH_STEP_BYTES = 16;

/** The processed bytes each step of the coverage mode test is charged, and each piece it places in a sweep. */
export const MODE_STEP_BYTES = 1;

/** Charges `steps` of the coverage mode test (coverageModeOf) to the running operation's meter. */
export const chargeModeSteps = (steps: number): void => {
  currentMeter().charge(steps * MODE_STEP_BYTES);
};

/** The cells swept by the scan converter, and the pixels composited or intersected with a mask, that count as one processed byte. */
export const CELLS_PER_BYTE = 4;

/** The sample-edge visits of the overlapping scan mode that count as one processed byte, beside the cells it sweeps. */
export const VISITS_PER_BYTE = 2;

/** The processed bytes the accumulate scan mode is charged for each piece it cuts an edge into, one for each pixel row and one for each further column the edge crosses, beside the cells it sweeps: a piece takes about 6 to 24 ns, up to what a charged byte stands for. */
export const EDGE_STEP_BYTES = 1;

/** The processed bytes charged for each pixel a paint or a group blends under a blend mode other than Normal, in place of the cell of compositing it: a blend function costs several times what compositing under Normal does. */
export const BLEND_PIXEL_BYTES = 2;

/** The processed bytes an image draw is charged for each pixel it composites and each plane it samples there, its colours and its soft mask, beside the cell of compositing it: sampling a plane at a pixel through the inverse of the image matrix costs about what a fill spends on 4 cells. */
export const PLANE_SAMPLE_BYTES = 1;

/**
 * Charges rendering work to the running operation's processed-bytes meter, carrying the fraction of a byte that cells and visits leave over from one charge to the next, so that many small paths are charged their total rather than each rounding to nothing.
 * It retains one number, the remainder below one byte, for the call that made it.
 */
export class RenderCharges {
  private remainder = 0;

  /** Charges `count` emitted segments. */
  segments(count: number): void {
    currentMeter().charge(count * SEGMENT_BYTES);
  }

  /** Charges the segments and dash steps counted in `work`. */
  work({ segments, dashSteps }: GeometryWork): void {
    currentMeter().charge(segments * SEGMENT_BYTES + dashSteps * DASH_STEP_BYTES);
  }

  /** Charges `count` cells swept or pixels composited or intersected. */
  cells(count: number): void {
    this.fraction(count / CELLS_PER_BYTE);
  }

  /** Charges `count` samples of an image's planes at the pixels it composites. */
  planeSamples(count: number): void {
    currentMeter().charge(count * PLANE_SAMPLE_BYTES);
  }

  /** Charges `count` pixels blended under a blend mode other than Normal. */
  blended(count: number): void {
    currentMeter().charge(count * BLEND_PIXEL_BYTES);
  }

  /** Charges `count` sample-edge visits of the overlapping scan mode. */
  visits(count: number): void {
    this.fraction(count / VISITS_PER_BYTE);
  }

  private fraction(bytes: number): void {
    const total = this.remainder + bytes;
    const whole = Math.floor(total);
    this.remainder = total - whole;
    if (whole > 0) {
      currentMeter().charge(whole);
    }
  }
}
