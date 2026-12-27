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
  /** The parts each stretch between two breaks is read in before any is halved. */
  readonly parts: number;
}

// The most a colour component between two stops differs from the function's is a quarter of an 8-bit level: half of it between the points read, half in the points left out.
const TOLERANCE = 1 / 2048;
// The most evaluations of one ramp, and the most stops it is written in.
const MAX_EVALUATIONS = 65_536;
const MAX_STOPS = 256;
// How far from a break the colours on its two sides are read, as a part of the stretch: at the break itself a stitching function takes the next subfunction (ISO 32000-1:2008, 7.10.4), which an Encode that runs backwards makes the one before.
const BESIDE = 1e-9;
// The part of the ramp below which a change of colour is a jump, under the 1/100,000 a shading places a stop to.
const JUMP = 1e-6;

const near = (left: ReadonlyArray<number>, right: ReadonlyArray<number>): boolean =>
  left.every((component, index) => Math.abs(component - (right[index] ?? Number.NaN)) <= TOLERANCE);

const between = (left: RampPoint, right: RampPoint, part: number): ReadonlyArray<number> =>
  left.components.map((component, index) => component + ((right.components[index] ?? Number.NaN) - component) * part);

// Where between two points the colour is read besides their middle, which a change that is alike on its two sides leaves even: a component that leaves the range of its space on both, for one.
const ASIDE = 0.3125;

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

// Reads the points of a ramp in the order of t, as runs without a jump.
class RampReader {
  readonly runs: Array<Array<RampPoint>> = [];
  private readonly at: RampFunction['at'];
  private evaluations = 0;

  constructor(at: RampFunction['at']) {
    this.at = at;
  }

  /** Whether the ramp took more evaluations than it may, after which nothing is read. */
  spent(): boolean {
    return this.evaluations >= MAX_EVALUATIONS;
  }

  read(t: number, offset: number): RampPoint {
    this.evaluations++;
    return { offset, components: this.at(t) };
  }

  /** Adds a point, which starts a run where it is another colour at the offset of the last. */
  add(point: RampPoint): void {
    const run = this.runs.at(-1);
    const last = run?.at(-1);
    if (run === undefined || last === undefined) {
      this.runs.push([point]);
    } else if (point.offset > last.offset) {
      run.push(point);
    } else if (!near(last.components, point.components)) {
      this.runs.push([{ offset: last.offset, components: point.components }]);
    }
  }

  /** Adds the colour at the end itself in place of the one read beside it, or after it where the two differ. */
  finish(point: RampPoint): void {
    const run = this.runs.at(-1);
    const last = run?.at(-1);
    if (run !== undefined && last !== undefined && near(last.components, point.components)) {
      run[run.length - 1] = point;
    } else {
      this.add(point);
    }
  }

  /** Adds the points between two, halving the way until its middle and a place aside from it have the colours an even run gives them, or it is short enough for its change of colour to be a jump, and then the second. */
  reach(from: RampPoint, to: RampPoint, tOf: (offset: number) => number): void {
    if (!this.spent() && !near(from.components, to.components) && to.offset - from.offset <= JUMP) {
      this.add({ offset: to.offset, components: from.components });
    } else if (!this.spent() && to.offset - from.offset > JUMP) {
      const offset = (from.offset + to.offset) / 2;
      const middle = this.read(tOf(offset), offset);
      const aside = from.offset + (to.offset - from.offset) * ASIDE;
      if (!near(middle.components, between(from, to, 0.5)) || !near(this.read(tOf(aside), aside).components, between(from, to, ASIDE))) {
        this.reach(from, middle, tOf);
        this.reach(middle, to, tOf);
        return;
      }
    }
    this.add(to);
  }
}

/**
 * The stops between which a colour that runs evenly stays within a quarter of an 8-bit level of the function from `start` to `end`, two at one offset where it jumps, at the ends too, whose own colours a shading extends by.
 * A change between two breaks narrower than a part that leaves its middle even is not seen. Undefined where the ramp takes more than 256 stops or 65,536 evaluations.
 */
export const rampStops = ({ at, breaks, parts }: RampFunction, start: number, end: number): ReadonlyArray<RampPoint> | undefined => {
  if (start > end) {
    return rampStops({ at, breaks, parts }, end, start)
      ?.map(({ offset, components }) => ({ offset: 1 - offset, components }))
      .toReversed();
  }
  const length = end - start;
  const places = [start];
  for (const place of [...new Set(breaks)].filter(value => value > start && value < end).toSorted((left, right) => left - right)) {
    // Two breaks closer than a jump is wide are one.
    if (place - (places.at(-1) ?? start) > length * BESIDE && end - place > length * BESIDE) {
      places.push(place);
    }
  }
  places.push(end);
  if ((places.length - 1) * parts > MAX_EVALUATIONS) {
    return undefined;
  }
  const reader = new RampReader(at);
  const tOf = (offset: number): number => start + length * offset;
  reader.add(reader.read(start, 0));
  for (const [index, to] of places.entries()) {
    const from = places[index - 1];
    if (from === undefined) {
      continue;
    }
    if (reader.spent()) {
      return undefined;
    }
    const beside = (to - from) * BESIDE;
    const offsetOf = (t: number): number => (t === end ? 1 : (t - start) / length);
    let last = reader.read(from + beside, offsetOf(from));
    reader.add(last);
    for (let part = 1; part <= parts && !reader.spent(); part++) {
      const t = part === parts ? to : from + ((to - from) * part) / parts;
      const next = reader.read(part === parts ? to - beside : t, offsetOf(t));
      reader.reach(last, next, tOf);
      last = next;
    }
  }
  reader.finish(reader.read(end, 1));
  if (reader.spent()) {
    return undefined;
  }
  const stops = reader.runs.flatMap(run => simplified(run));
  const [only] = stops;
  // One colour all along is one run whose ends are kept, so a lone stop is that of a ramp of one point.
  return only === undefined || stops.length < 2 || stops.length > MAX_STOPS ? undefined : stops;
};
