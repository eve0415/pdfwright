/** The components of a colour at a place along a ramp, from 0 at its start to 1 at its end. */
export interface RampPoint {
  readonly offset: number;
  readonly components: ReadonlyArray<number>;
}

/** The colours of a shading along its parametric variable t (ISO 32000-1:2008, 8.7.4.5.3), a function that is smooth between `breaks`. */
export interface RampFunction {
  readonly at: (t: number) => ReadonlyArray<number>;
  /** The values of t where the function can jump or bend, in any order. */
  readonly breaks: ReadonlyArray<number>;
  /** The parts each stretch between two breaks is evaluated in. */
  readonly parts: number;
}

/** The most a colour component between two stops differs from the function's, a quarter of an 8-bit level. */
const TOLERANCE = 1 / 1024;
// The most evaluations of one ramp, and the most stops it is written in.
const MAX_EVALUATIONS = 65_536;
const MAX_STOPS = 256;
// How far before a break the colour that leads up to it is read, as a part of the stretch: a stitching function takes the next subfunction at the break itself (ISO 32000-1:2008, 7.10.4).
const BEFORE = 1e-9;

const near = (left: ReadonlyArray<number>, right: ReadonlyArray<number>): boolean =>
  left.every((component, index) => Math.abs(component - (right[index] ?? Number.NaN)) <= TOLERANCE);

// The points a line drawn through the first keeps within TOLERANCE of every point left out: each point narrows the slopes the line may have, and a point outside them starts the next line at the one before it.
const simplified = (points: ReadonlyArray<RampPoint>): ReadonlyArray<RampPoint> => {
  const [first, ...rest] = points;
  if (first === undefined) {
    return [];
  }
  const kept = [first];
  let from = first;
  let last = first;
  let slopes: ReadonlyArray<readonly [low: number, high: number]> = [];
  for (const point of rest) {
    const length = point.offset - from.offset;
    const within = slopes.every(([low, high], index) => {
      const slope = ((point.components[index] ?? 0) - (from.components[index] ?? 0)) / length;
      return slope >= low && slope <= high;
    });
    if (!within) {
      kept.push(last);
      from = last;
      slopes = [];
    }
    const run = point.offset - from.offset;
    slopes = point.components.map((component, index) => {
      const [low, high] = slopes[index] ?? [Number.NEGATIVE_INFINITY, Number.POSITIVE_INFINITY];
      const rise = component - (from.components[index] ?? 0);
      return [Math.max(low, (rise - TOLERANCE) / run), Math.min(high, (rise + TOLERANCE) / run)];
    });
    last = point;
  }
  return last === first ? kept : [...kept, last];
};

/** The stops between which a colour that runs evenly stays within a quarter of an 8-bit level of the function from `start` to `end`, two at one offset where it jumps; undefined where that takes more than 256 stops or 65,536 evaluations. */
export const rampStops = ({ at, breaks, parts }: RampFunction, start: number, end: number): ReadonlyArray<RampPoint> | undefined => {
  const length = end - start;
  const places = [start, ...breaks.filter(place => place > start && place < end).toSorted((left, right) => left - right), end];
  if ((places.length - 1) * (parts + 1) > MAX_EVALUATIONS) {
    return undefined;
  }
  const runs: Array<Array<RampPoint>> = [];
  for (const [index, to] of places.entries()) {
    const from = places[index - 1];
    // Two breaks closer than the places a shading tells apart are one.
    if (from === undefined || to - from <= length * BEFORE) {
      continue;
    }
    const stretch = Array.from({ length: parts + 1 }, (_, part): RampPoint => {
      const t = part === parts && to !== end ? to - (to - from) * BEFORE : from + ((to - from) * part) / parts;
      return { offset: part === parts ? (to - start) / length : (t - start) / length, components: at(t) };
    });
    const run = runs.at(-1);
    const [first, ...rest] = stretch;
    const before = run?.at(-1);
    if (run !== undefined && first !== undefined && before !== undefined && near(before.components, first.components)) {
      run.push(...rest);
    } else {
      runs.push(stretch);
    }
  }
  const stops = runs.flatMap(run => simplified(run));
  return stops.length < 2 || stops.length > MAX_STOPS ? undefined : stops;
};
