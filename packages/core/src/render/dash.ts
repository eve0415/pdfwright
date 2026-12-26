import type { GeometryWork, HeldRecords, Point } from './path.ts';

import { ResourceLimitError } from '../error/resourceLimitError.ts';

import { GeometryError, HELD_SEGMENT_BYTES, SMOOTH_RANGE_BYTES } from './path.ts';

export interface StrokeLine {
  readonly from: Point;
  readonly to: Point;
  readonly direction: Point;
  readonly length: number;
  /** Set when `from` is a vertex inside one curve, where the line connects to the line before it without a join. */
  readonly smoothStart?: true;
}

export interface StrokeRun {
  readonly points: ReadonlyArray<Point>;
  readonly closed: boolean;
  readonly direction?: Point;
  /** Pairs [from, to) of indexes into the points after the first of the vertices inside one curve, present once the run passes one. */
  readonly smooth?: ReadonlyArray<number>;
}

interface DashPosition {
  readonly index: number;
  readonly remaining: number;
}

const MAX_DASH_STEPS = 65_536;

/** The bytes the record of a dash run holds beside its points: the run and its array of points, made at its final length, about 72 bytes in V8. */
export const DASH_RUN_BYTES = 96;
const even = (value: number): boolean => value === 2 * Math.floor(value / 2);

// Scale by powers of two so even a phase much larger than the period can be reduced without a rounded quotient.
const phaseRemainder = (phase: number, period: number): number => {
  if (phase < period) {
    return phase;
  }
  let scale = period;
  while (scale * 2 <= phase) {
    scale *= 2;
  }
  while (scale > period) {
    if (phase >= scale) {
      phase -= scale;
    }
    scale /= 2;
  }
  return phase >= period ? phase - period : phase;
};

/**
 * Restarts the same normalized phase in each subpath, per ISO 32000-1:2008, 8.4.3.6.
 * Each dash step is added to `work` as it is taken, and so is each entry the constructor reads in checking the lengths, a pattern of more than 65,536 entries included, and in finding where the phase starts the pattern; those reads do not count against the step limit.
 */
export class DashPattern {
  private readonly lengths: ReadonlyArray<number>;
  private readonly size: number;
  private readonly initial: DashPosition;
  private readonly work: GeometryWork | undefined;
  private steps = 0;

  constructor(lengths: ReadonlyArray<number>, phase: number, work?: GeometryWork) {
    this.lengths = lengths;
    this.work = work;
    this.count(lengths.length);
    if (lengths.length > MAX_DASH_STEPS) {
      throw this.limit();
    }
    this.size = even(lengths.length) ? lengths.length : lengths.length * 2;
    let total = 0;
    for (const length of lengths) {
      if (!Number.isFinite(length) || length < 0) {
        throw new GeometryError('Dash lengths must be finite and nonnegative.');
      }
      total += length;
    }
    if (this.size !== lengths.length) {
      total *= 2;
    }
    if (!Number.isFinite(phase) || !Number.isFinite(total) || total <= 0) {
      throw new GeometryError('A dash pattern needs a finite positive period and a finite phase.');
    }
    const remainder = phaseRemainder(Math.abs(phase), total);
    let offset = phase < 0 && remainder !== 0 ? total - remainder : remainder;
    let position = this.at(0);
    while (offset > 0) {
      if (offset < position.remaining) {
        position = { index: position.index, remaining: position.remaining - offset };
        break;
      }
      offset -= position.remaining;
      position = this.next(position);
      this.count(1);
    }
    this.initial = position;
  }

  private count(steps: number): void {
    if (this.work !== undefined) {
      this.work.dashSteps += steps;
    }
  }

  private at(index: number): DashPosition {
    return { index, remaining: this.lengths[index < this.lengths.length ? index : index - this.lengths.length] ?? 0 };
  }

  private next({ index }: DashPosition): DashPosition {
    return this.at(index + 1 === this.size ? 0 : index + 1);
  }

  private limit(): ResourceLimitError {
    return new ResourceLimitError('render-dash-steps', 'A stroke exceeds 65,536 dash steps.');
  }

  private step(): void {
    this.steps++;
    this.count(1);
    if (this.steps > MAX_DASH_STEPS) {
      throw this.limit();
    }
  }

  /**
   * Retains one point per on-dash fragment endpoint, bounded by 65,536 fragments and zero-length entries per stroke.
   * Each run is taken through `held` before it is made, at DASH_RUN_BYTES and HELD_SEGMENT_BYTES for each point it keeps and SMOOTH_RANGE_BYTES for each range of vertices inside a curve it marks, and so is the run that joins the last run to the first across the seam of a closed subpath.
   * A run marks the line ends it continues past where the next line's `smoothStart` is set.
   */
  runs(lines: ReadonlyArray<StrokeLine>, closed: boolean, held?: HeldRecords): ReadonlyArray<StrokeRun> {
    let position = this.initial;
    const runs: Array<StrokeRun> = [];
    let points: Array<Point> | undefined;
    let smooth: Array<number> | undefined;
    let seamStart: StrokeRun | undefined;
    let seamEnd: StrokeRun | undefined;
    let startsAtSeam = false;
    let dotAtSeam = false;
    const finish = (endsAtSeam: boolean): void => {
      if (points !== undefined) {
        // The run keeps its points in an array of their own number, so that it holds none of the spare slots of the array they were gathered in.
        const run: StrokeRun = smooth === undefined ? { points: points.slice(), closed: false } : { points: points.slice(), closed: false, smooth };
        smooth = undefined;
        runs.push(run);
        if (startsAtSeam) {
          seamStart = run;
        }
        if (endsAtSeam) {
          seamEnd = run;
        }
        points = undefined;
      }
    };
    // Consecutive zero-length dashes share one point and direction, so one dot paints them all.
    const zeros = (at: Point, direction: Point, paint = true): void => {
      let painted = !paint;
      while (position.remaining === 0) {
        this.step();
        if (!painted && even(position.index)) {
          held?.reserve(DASH_RUN_BYTES + HELD_SEGMENT_BYTES);
          runs.push({ points: [at], closed: false, direction });
          painted = true;
        }
        position = this.next(position);
      }
    };

    for (const [index, line] of lines.entries()) {
      const last = index === lines.length - 1;
      let from = line.from;
      let offset = 0;
      while (offset < line.length) {
        zeros(from, line.direction);
        if (index === 0 && offset === 0) {
          dotAtSeam = runs.length !== 0;
        }
        this.step();
        const left = line.length - offset;
        const endsDash = position.remaining <= left;
        const endsLine = left <= position.remaining;
        const span = Math.min(left, position.remaining);
        const nextOffset = endsLine ? line.length : offset + span;
        const to = endsLine ? line.to : pointAlong(line, nextOffset);
        if (even(position.index)) {
          if (points === undefined) {
            held?.reserve(DASH_RUN_BYTES + HELD_SEGMENT_BYTES);
            points = [from];
            startsAtSeam = index === 0 && offset === 0;
          }
          held?.reserve(HELD_SEGMENT_BYTES);
          points.push(to);
          if (endsLine && !endsDash && lines[index + 1]?.smoothStart === true) {
            // Ranges index the points after the run's first, as strokeRun reads them.
            const at = points.length - 2;
            if (smooth === undefined) {
              held?.reserve(SMOOTH_RANGE_BYTES);
              smooth = [at, at + 1];
            } else if (smooth.at(-1) === at) {
              smooth[smooth.length - 1] = at + 1;
            } else {
              held?.reserve(SMOOTH_RANGE_BYTES);
              smooth.push(at, at + 1);
            }
          }
        }
        if (endsDash) {
          finish(last && endsLine);
          position = this.next(position);
        } else {
          position = { index: position.index, remaining: position.remaining - span };
        }
        offset = nextOffset;
        from = to;
      }
      if (last) {
        finish(true);
        zeros(line.to, line.direction, !closed || !dotAtSeam);
      }
    }
    if (closed && seamStart !== undefined && seamEnd !== undefined) {
      if (seamStart === seamEnd) {
        return runs.map(run => (run === seamStart ? { ...run, closed: true } : run));
      }
      const before = seamEnd.smooth ?? [];
      const after = seamStart.smooth ?? [];
      const ranges = (before.length + after.length) / 2;
      held?.reserve(DASH_RUN_BYTES + (seamEnd.points.length + seamStart.points.length) * HELD_SEGMENT_BYTES + ranges * SMOOTH_RANGE_BYTES);
      const points = [...seamEnd.points, ...seamStart.points.slice(1)];
      // The second run's points follow the first's, whose last is the second's first.
      const shift = seamEnd.points.length - 1;
      const merged: StrokeRun = ranges === 0 ? { points, closed: false } : { points, closed: false, smooth: [...before, ...after.map(index => index + shift)] };
      return runs.flatMap(run => (run === seamEnd ? [] : [run === seamStart ? merged : run]));
    }
    return runs;
  }
}

const pointAlong = (line: StrokeLine, distance: number): Point => ({
  x: line.from.x + line.direction.x * distance,
  y: line.from.y + line.direction.y * distance,
});
