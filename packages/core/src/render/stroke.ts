import type { StrokeLine, StrokeRun } from './dash.ts';
import type { FlatPath, FlatSubpath, GeometryWork, Point } from './path.ts';
import type { CoverageMode } from './scan.ts';

import { PATH_POINT_BYTES } from '../content/rawPath.ts';
import { ResourceLimitError } from '../error/resourceLimitError.ts';
import { vectorLength } from '../number/vectorLength.ts';
import { optionalCurrentMeter } from '../operation/operation.ts';

import { DASH_RUN_BYTES, DashPattern } from './dash.ts';
import {
  FLAT_SUBPATH_BYTES,
  GeometryError,
  HELD_SEGMENT_BYTES,
  HeldTally,
  MAX_PATH_SEGMENTS,
  PATH_TOLERANCE,
  PathSegments,
  checkPoint,
  samePoint,
} from './path.ts';

type Cap = 'butt' | 'round' | 'square';
type Join = 'miter' | 'round' | 'bevel';

export interface StrokeStyle {
  readonly width: number;
  readonly cap?: Cap;
  readonly join?: Join;
  readonly miterLimit?: number;
  readonly dash?: ReadonlyArray<number>;
  readonly phase?: number;
  /** With a dash pattern, maps each dash run, and the dot of each degenerate subpath, from the space the pattern is measured in to the space the pen strokes in, direction included; unchanged when absent. */
  readonly runMap?: (run: StrokeRun) => StrokeRun;
  /** Maps each point of the outline as it is kept, after it is checked and compared with the point before it, so that the outline is returned in the space the map leads to without a copy; unchanged when absent. */
  readonly pointMap?: (point: Point) => Point;
}

/** The bytes the lines of one subpath hold while it is stroked, for each line: its record forward and reversed, each with its direction and length, about 300 bytes in V8. */
export const STROKE_LINE_BYTES = 320;

/** The bytes beside STROKE_LINE_BYTES the lines of one subpath hold for each vertex inside a curve, which marks the line from it forward and the line to it reversed, about 16 bytes in V8. */
export const SMOOTH_LINE_BYTES = 32;

// The vertices the pairs [from, to) of `smooth` cover.
const smoothVertices = (smooth: ReadonlyArray<number>): number => {
  let vertices = 0;
  for (let index = 0; index + 1 < smooth.length; index += 2) {
    vertices += (smooth[index + 1] ?? 0) - (smooth[index] ?? 0);
  }
  return vertices;
};

const dot = (a: Point, b: Point): number => a.x * b.x + a.y * b.y;
const cross = (a: Point, b: Point): number => a.x * b.y - a.y * b.x;
const opposite = ({ x, y }: Point): Point => ({ x: -x, y: -y });
const normal = ({ x, y }: Point, side: number): Point => ({ x: -y * side, y: x * side });
const offset = (p: Point, d: Point, distance: number): Point => ({ x: p.x + d.x * distance, y: p.y + d.y * distance });

const lineBetween = (from: Point, to: Point, smoothStart: boolean): StrokeLine | undefined => {
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  const scale = Math.max(Math.abs(dx), Math.abs(dy));
  if (scale === 0) {
    return undefined;
  }
  const x = dx / scale;
  const y = dy / scale;
  const length = Math.sqrt(x * x + y * y);
  const distance = scale * length;
  if (!Number.isFinite(distance)) {
    throw new GeometryError('The stroke segment length must be finite.');
  }
  const direction = { x: x / length, y: y / length };
  return smoothStart ? { from, to, direction, length: distance, smoothStart } : { from, to, direction, length: distance };
};

// The lines between `start` and `points`, each marked smoothStart where it starts at a vertex inside one curve: one that `smooth`, pairs [from, to) of indexes into `points`, covers, together with every point that coincides with it, so that a curve's end that coincides with a point inside it stays a joint. The start, and so the closing joint, never is.
const linesOf = (start: Point, points: ReadonlyArray<Point>, closed: boolean, smooth: ReadonlyArray<number> = []): ReadonlyArray<StrokeLine> => {
  const lines: Array<StrokeLine> = [];
  let from = start;
  let inside = false;
  let range = 0;
  for (const [index, to] of points.entries()) {
    checkPoint(to);
    const line = lineBetween(from, to, inside);
    if (line !== undefined) {
      lines.push(line);
      inside = true;
    }
    while ((smooth[range + 1] ?? Infinity) <= index) {
      range += 2;
    }
    inside = inside && (smooth[range] ?? Infinity) <= index;
    from = to;
  }
  if (closed) {
    const closing = lineBetween(from, start, false);
    if (closing !== undefined) {
      lines.push(closing);
    }
  }
  return lines;
};

// Adds a point to the outline being made and returns whether it was kept, which it is unless it equals the point emitted before it.
type Emit = (p: Point) => boolean;

// A round edge can cross a pixel diagonally, so use a tighter chord tolerance to bound the coverage error.
const ROUND_TOLERANCE = PATH_TOLERANCE * 0.18;
const COS_THIRTY = Math.sqrt(3) / 2;
const OCTAGON_SAGITTA = 1 - Math.sqrt((1 + Math.sqrt(0.5)) / 2);
const DODECAGON_SAGITTA = 1 - Math.sqrt((1 + COS_THIRTY) / 2);

// A branch stops after 16 bisections, when a single arc can already exhaust the 65,536-segment outline budget.
const MAX_ARC_DEPTH = 16;

const arc = (emit: Emit, centre: Point, radius: number, a: Point, b: Point, depth = MAX_ARC_DEPTH): void => {
  const dx = a.x - b.x;
  const dy = a.y - b.y;
  const cosineHalf = Math.sqrt(Math.max(0, (1 + dot(a, b)) / 2));
  // The unit chord squared is four times sin² of the half-angle.
  const sagitta = radius * ((dx * dx + dy * dy) / (4 * (1 + cosineHalf)));
  if (sagitta <= ROUND_TOLERANCE) {
    // A point the outline drops counts no segment against its limit, and far from the origin most points of a large arc round to the one before them, so each dropped point of a bisected arc is charged before the arc goes on; an arc of one chord, such as the join of two segments that turn by a few units in the last place, is left uncharged, as the join's other points are.
    if (!emit(offset(centre, b, radius)) && depth < MAX_ARC_DEPTH) {
      optionalCurrentMeter()?.charge(PATH_POINT_BYTES);
    }
    return;
  }
  if (depth === 0) {
    throw new ResourceLimitError('render-path-segments', 'A round stroke exceeds the outline segment limit at the round stroke tolerance.');
  }
  const x = a.x + b.x;
  const y = a.y + b.y;
  const scale = Math.max(Math.abs(x), Math.abs(y));
  const scaledX = x / scale;
  const scaledY = y / scale;
  const length = vectorLength(scaledX, scaledY);
  const middle = { x: scaledX / length, y: scaledY / length };
  arc(emit, centre, radius, a, middle, depth - 1);
  arc(emit, centre, radius, middle, b, depth - 1);
};

const halfCircle = (emit: Emit, centre: Point, radius: number, from: Point, through: Point): void => {
  arc(emit, centre, radius, from, through);
  arc(emit, centre, radius, through, opposite(from));
};

interface Pen {
  readonly radius: number;
  readonly cap: Cap;
  readonly join: Join;
  readonly miterLimit: number;
}

// The tangent of half the turn gives the trim along each segment in pen radii.
const joinExtension = (before: StrokeLine, after: StrokeLine, turn: number): number => {
  const alignment = dot(before.direction, after.direction);
  const sine = Math.abs(turn);
  return alignment >= 0 ? sine / (1 + alignment) : (1 - alignment) / sine;
};

const withinMiter = (tip: Point, limit: number): boolean => {
  const x = tip.x / limit;
  const y = tip.y / limit;
  return x * x + y * y <= 1;
};

// Joins apply only where two segments connect, and the stroke follows a curve with sides parallel to it (ISO 32000-1:2008, 8.4.3.4 and 8.5.3.2), so at a vertex inside a curve the outline turns as a round join turns it, whatever the join.
const joinOf = (after: StrokeLine, { join }: Pen): Join => (after.smoothStart === true ? 'round' : join);

const joinAt = (emit: Emit, before: StrokeLine, after: StrokeLine, side: number, pen: Pen): void => {
  const { radius, miterLimit } = pen;
  const join = joinOf(after, pen);
  const centre = before.to;
  const a = normal(before.direction, side);
  const turn = cross(before.direction, after.direction);
  if (turn === 0) {
    emit(offset(centre, a, radius));
    return;
  }
  const extension = joinExtension(before, after, turn);
  if (turn * side > 0) {
    emit(offset(centre, offset(a, before.direction, -extension), radius));
    return;
  }
  if (join === 'miter') {
    const tip = offset(a, before.direction, extension);
    if (withinMiter(tip, miterLimit)) {
      emit(offset(centre, tip, radius));
      return;
    }
  }
  const b = normal(after.direction, side);
  emit(offset(centre, a, radius));
  if (join === 'round') {
    arc(emit, centre, radius, a, b);
  } else {
    emit(offset(centre, b, radius));
  }
};

const endPoint = (line: StrokeLine, side: number, atStart: boolean, pen: Pen): Point => {
  const capShift = pen.cap === 'square' ? (atStart ? -pen.radius : pen.radius) : 0;
  const centre = offset(atStart ? line.from : line.to, line.direction, capShift);
  return offset(centre, normal(line.direction, side), pen.radius);
};

const sideOf = (emit: Emit, lines: ReadonlyArray<StrokeLine>, first: StrokeLine, last: StrokeLine, closed: boolean, side: number, pen: Pen): void => {
  if (closed) {
    joinAt(emit, last, first, side, pen);
  } else {
    emit(endPoint(first, side, true, pen));
  }
  let previous = first;
  for (const [index, line] of lines.entries()) {
    if (index > 0) {
      joinAt(emit, previous, line, side, pen);
    }
    previous = line;
  }
  if (!closed) {
    emit(endPoint(last, side, false, pen));
  }
};

// A reversed line starts where the original ends, so it is marked as the original line after it is.
const reverseLines = (lines: ReadonlyArray<StrokeLine>): ReadonlyArray<StrokeLine> =>
  lines
    .map(({ from, to, direction, length }, index): StrokeLine =>
      lines[index + 1]?.smoothStart === true
        ? { from: to, to: from, direction: opposite(direction), length, smoothStart: true }
        : { from: to, to: from, direction: opposite(direction), length },
    )
    .reverse();

type Polygon = (draw: (emit: Emit) => void) => void;

const insideTrim = (before: StrokeLine, after: StrokeLine, radius: number) => {
  const turn = cross(before.direction, after.direction);
  if (turn === 0) {
    return { side: 0, distance: dot(before.direction, after.direction) < 0 ? Infinity : 0 };
  }
  return { side: turn > 0 ? 1 : -1, distance: joinExtension(before, after, turn) * radius };
};

// A segment whose inner offsets meet in reverse order needs a union of stroke pieces to avoid a spurious hole.
const needsPieces = (lines: ReadonlyArray<StrokeLine>, first: StrokeLine, last: StrokeLine, closed: boolean, { radius, cap }: Pen): boolean => {
  if (!closed && cap === 'butt') {
    const second = lines[1];
    const penultimate = lines.at(-2);
    // A neighbouring segment can extend past a butt cap even when the inner trim fits.
    if (
      second !== undefined &&
      penultimate !== undefined &&
      (radius * Math.abs(cross(first.direction, second.direction)) > first.length ||
        radius * Math.abs(cross(penultimate.direction, last.direction)) > last.length)
    ) {
      return true;
    }
  }

  const noTrim = { side: 0, distance: 0 };
  let start = closed ? insideTrim(last, first, radius) : noTrim;
  for (const [i, line] of lines.entries()) {
    const next = lines[i + 1] ?? (closed ? first : undefined);
    const end = next === undefined ? noTrim : insideTrim(line, next, radius);
    const trim = start.side === end.side ? start.distance + end.distance : Math.max(start.distance, end.distance);
    if (trim > line.length) {
      return true;
    }
    start = end;
  }
  return false;
};

const joinPiece = (polygon: Polygon, before: StrokeLine, after: StrokeLine, pen: Pen): void => {
  const { radius, miterLimit } = pen;
  const join = joinOf(after, pen);
  const turn = cross(before.direction, after.direction);
  const centre = before.to;
  if (turn === 0) {
    if (join === 'round' && dot(before.direction, after.direction) < 0) {
      capPiece(polygon, centre, before.direction, radius);
    }
    return;
  }
  const side = turn > 0 ? -1 : 1;
  const a = normal(before.direction, side);
  const b = normal(after.direction, side);
  const [first, last] = turn > 0 ? [a, b] : [b, a];
  polygon(emit => {
    emit(centre);
    emit(offset(centre, first, radius));
    if (join === 'round') {
      arc(emit, centre, radius, first, last);
      return;
    }
    if (join === 'miter') {
      const tip = offset(a, before.direction, joinExtension(before, after, turn));
      if (withinMiter(tip, miterLimit)) {
        emit(offset(centre, tip, radius));
      }
    }
    emit(offset(centre, last, radius));
  });
};

const capPiece = (polygon: Polygon, point: Point, direction: Point, radius: number): void => {
  polygon(emit => {
    const side = normal(direction, -1);
    emit(offset(point, side, radius));
    halfCircle(emit, point, radius, side, direction);
  });
};

const strokePieces = (lines: ReadonlyArray<StrokeLine>, first: StrokeLine, last: StrokeLine, closed: boolean, pen: Pen, polygon: Polygon): void => {
  const { radius, cap } = pen;
  for (const [i, line] of lines.entries()) {
    const next = lines[i + 1] ?? (closed ? first : undefined);
    const start = !closed && cap === 'square' && i === 0 ? offset(line.from, line.direction, -radius) : line.from;
    const end = next === undefined && cap === 'square' ? offset(line.to, line.direction, radius) : line.to;
    const side = normal(line.direction, -1);
    polygon(emit => {
      emit(offset(start, side, radius));
      emit(offset(end, side, radius));
      emit(offset(end, side, -radius));
      emit(offset(start, side, -radius));
    });
    if (next !== undefined) {
      joinPiece(polygon, line, next, pen);
    }
  }
  if (!closed && cap === 'round') {
    capPiece(polygon, first.from, opposite(first.direction), radius);
    capPiece(polygon, last.to, last.direction, radius);
  }
};

const outline = (lines: ReadonlyArray<StrokeLine>, closed: boolean, pen: Pen, polygon: Polygon): boolean => {
  const first = lines[0];
  const last = lines.at(-1);
  if (first === undefined || last === undefined) {
    return false;
  }
  if (needsPieces(lines, first, last, closed, pen)) {
    strokePieces(lines, first, last, closed, pen, polygon);
    return true;
  }
  const reverse = reverseLines(lines);
  const reverseFirst = reverse[0];
  const reverseLast = reverse.at(-1);
  if (reverseFirst === undefined || reverseLast === undefined) {
    return false;
  }

  if (closed) {
    polygon(emit => {
      sideOf(emit, lines, first, last, true, -1, pen);
    });
    polygon(emit => {
      sideOf(emit, reverse, reverseFirst, reverseLast, true, -1, pen);
    });
    return true;
  }
  polygon(emit => {
    sideOf(emit, lines, first, last, false, -1, pen);
    if (pen.cap === 'round') {
      const outward = normal(last.direction, -1);
      halfCircle(emit, last.to, pen.radius, outward, last.direction);
    }
    sideOf(emit, reverse, reverseFirst, reverseLast, false, -1, pen);
    if (pen.cap === 'round') {
      const outward = normal(first.direction, 1);
      halfCircle(emit, first.from, pen.radius, outward, opposite(first.direction));
    }
  });
  // With three or more segments, nonadjacent parts of the outline can overlap.
  return lines.length > 2;
};

const dotOutline = (emit: Emit, centre: Point, pen: Pen, direction: Point | undefined): void => {
  const { radius, cap } = pen;
  // ISO 32000-1:2008, 8.5.3.2 distinguishes degenerate subpaths from oriented zero-length dashes.
  if (cap === 'round') {
    const right = { x: 1, y: 0 };
    const down = { x: 0, y: 1 };
    emit(offset(centre, right, radius));
    if (radius * OCTAGON_SAGITTA > ROUND_TOLERANCE && radius * DODECAGON_SAGITTA <= ROUND_TOLERANCE) {
      // Three chords per quadrant keep small dots within tolerance without doubling the outline to 16 chords.
      for (const axis of [right, down, opposite(right), opposite(down)]) {
        const next = normal(axis, 1);
        emit(offset(centre, offset({ x: axis.x * COS_THIRTY, y: axis.y * COS_THIRTY }, next, 0.5), radius));
        emit(offset(centre, offset({ x: axis.x * 0.5, y: axis.y * 0.5 }, next, COS_THIRTY), radius));
        emit(offset(centre, next, radius));
      }
      return;
    }
    halfCircle(emit, centre, radius, right, down);
    halfCircle(emit, centre, radius, opposite(right), opposite(down));
  } else if (cap === 'square' && direction !== undefined) {
    const right = offset(centre, direction, radius);
    const left = offset(centre, direction, -radius);
    const side = normal(direction, 1);
    emit(offset(left, side, -radius));
    emit(offset(right, side, -radius));
    emit(offset(right, side, radius));
    emit(offset(left, side, radius));
  }
};

const strokeRun = (run: StrokeRun, pen: Pen, polygon: Polygon): void => {
  const [start, ...points] = run.points;
  if (start === undefined) {
    return;
  }
  const lines = linesOf(start, points, run.closed, run.smooth);
  if (lines.length === 0) {
    polygon(emit => {
      dotOutline(emit, start, pen, run.direction);
    });
  } else {
    outline(lines, run.closed, pen, polygon);
  }
};

interface StrokeOutline extends FlatPath {
  readonly coverageMode: CoverageMode;
}

/**
 * Builds a nonzero fill outline for device-space stroke parameters (ISO 32000-1:2008, 8.4.3).
 * The coverage mode accounts for overlaps between pieces, runs and subpaths.
 * The forward and reverse line lists hold one record per noncoincident segment.
 * Dash runs hold up to two points per dash step, and all output contours together hold at most 65,536 points.
 * Each output point and each dash step is added to `work` as it is made.
 * A point the outline drops as equal to the point before it adds nothing to `work`; when an arc of a round join or cap that bisected its chord at least once computed it, it is charged PATH_POINT_BYTES to the running operation's meter, when there is one, before the arc goes on, so that the meter stops an arc whose points round to one another, which the segment limit cannot.
 * Through `work.held` it takes HELD_SEGMENT_BYTES for each output point and FLAT_SUBPATH_BYTES for each output contour before keeping them, which it keeps; and while it strokes one subpath, STROKE_LINE_BYTES for each of the subpath's segments, its closing segment included, and SMOOTH_LINE_BYTES for each vertex its `smooth` marks, before making its lines, the dash runs it cuts as DashPattern.runs takes them, and each run `runMap` maps at DASH_RUN_BYTES and HELD_SEGMENT_BYTES a point, all given back once the subpath is stroked.
 */
export const strokePath = (
  path: FlatPath,
  { width, cap = 'butt', join = 'miter', miterLimit = 10, dash = [], phase = 0, runMap, pointMap }: StrokeStyle,
  work?: GeometryWork,
): StrokeOutline => {
  if (!Number.isFinite(width) || width < 0 || !Number.isFinite(miterLimit) || miterLimit < 1) {
    throw new GeometryError('Invalid stroke width or miter limit.');
  }
  const pen = { radius: width / 2, cap, join, miterLimit };
  const pattern = dash.length === 0 ? undefined : new DashPattern(dash, phase, work);
  const subpathHeld = new HeldTally(work?.held);
  const mapRun =
    pattern === undefined || runMap === undefined
      ? (run: StrokeRun): StrokeRun => run
      : (run: StrokeRun): StrokeRun => {
          subpathHeld.reserve(DASH_RUN_BYTES + run.points.length * HELD_SEGMENT_BYTES);
          return runMap(run);
        };
  const keep = pointMap ?? ((point: Point): Point => point);
  const subpaths: Array<FlatSubpath> = [];
  let overlapping = path.subpaths.length > 1 || pattern !== undefined;
  const input = new PathSegments();
  const output = new PathSegments(MAX_PATH_SEGMENTS, work);
  const polygon = (draw: (emit: Emit) => void): void => {
    let start: Point | undefined;
    let previous: Point | undefined;
    const points: Array<Point> = [];
    draw(point => {
      checkPoint(point);
      const kept = previous === undefined || !samePoint(previous, point);
      if (kept) {
        output.add();
        if (start === undefined) {
          start = keep(point);
        } else {
          points.push(keep(point));
        }
      }
      previous = point;
      return kept;
    });
    if (start !== undefined) {
      work?.held?.reserve(FLAT_SUBPATH_BYTES);
      subpaths.push({ start, points, closed: true });
    }
  };

  // One subpath's lines and dash runs are made in a call of their own, so that none of them is reachable once its reservation is given back.
  const strokeSubpath = ({ start, points, closed, smooth = [] }: FlatSubpath): void => {
    subpathHeld.reserve((points.length + (closed ? 1 : 0)) * STROKE_LINE_BYTES + smoothVertices(smooth) * SMOOTH_LINE_BYTES);
    const lines = linesOf(start, points, closed, smooth);
    if (lines.length === 0) {
      if (closed || points.length !== 0) {
        strokeRun(mapRun({ points: [start], closed: false }), pen, polygon);
      }
    } else if (pattern === undefined) {
      overlapping = outline(lines, closed, pen, polygon) || overlapping;
    } else {
      for (const run of pattern.runs(lines, closed, subpathHeld)) {
        strokeRun(mapRun(run), pen, polygon);
      }
    }
  };
  for (const subpath of path.subpaths) {
    input.add(subpath.points.length + (subpath.closed ? 1 : 0));
    checkPoint(subpath.start);
    try {
      strokeSubpath(subpath);
    } finally {
      subpathHeld.releaseAll();
    }
  }
  return { fillRule: 'nonzero', subpaths, coverageMode: overlapping ? 'overlapping' : 'accumulate' };
};
