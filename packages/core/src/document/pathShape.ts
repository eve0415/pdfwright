import type { Length } from '../length/length.ts';
import type { ContentNumber } from './contentBuilder.ts';

import { InvalidArgumentError } from '../error/invalidArgumentError.ts';
import { deterministicCosDegrees, deterministicSinDegrees } from '../function/deterministicMath.ts';
import { add, multiply, pt, subtract } from '../length/length.ts';

/** One path construction operator and its operands. */
export type PathCommand = readonly [operator: 'm' | 'l' | 'c' | 'h', operands: ReadonlyArray<Length>];

// ISO 32000-1:2008, 8.5.2.2 draws curves as cubic Béziers only. A quarter circle of radius r is the cubic whose control points lie k·r along the tangents at its ends, with k = 4(√2 − 1)/3, which puts the curve's midpoint on the circle.
const QUARTER_TURN_CONTROL = (4 * (Math.sqrt(2) - 1)) / 3;

// Shapes are computed in exact rationals and rounded only when written; pt reads a number exactly and refuses a non-finite one as the other operators' formatting does.
const exact = (value: ContentNumber): Length => (typeof value === 'number' ? pt(value) : value);

// The cosine and sine of an angle in degrees, exactly 0 and ±1 at multiples of 90°, where the kernels leave residues of about 10⁻¹⁶.
const direction = (degrees: number): readonly [cos: number, sin: number] => {
  if (degrees % 90 === 0) {
    const quadrant = ((degrees % 360) / 90 + 4) % 4;
    if (quadrant === 0) {
      return [1, 0];
    }
    if (quadrant === 1) {
      return [0, 1];
    }
    return quadrant === 2 ? [-1, 0] : [0, -1];
  }
  return [deterministicCosDegrees(degrees), deterministicSinDegrees(degrees)];
};

/** The closed subpath of an ellipse with radius `rx` along x and `ry` along y: a move to its point on the positive x axis, four quarter-turn curves counter-clockwise, and a close (ISO 32000-1:2008, 8.5.2, Table 59). */
export const ellipseCommands = (cx: ContentNumber, cy: ContentNumber, rx: ContentNumber, ry: ContentNumber): Array<PathCommand> => {
  const x = exact(cx);
  const y = exact(cy);
  const a = exact(rx);
  const b = exact(ry);
  const ka = multiply(a, QUARTER_TURN_CONTROL);
  const kb = multiply(b, QUARTER_TURN_CONTROL);
  const left = subtract(x, a);
  const right = add(x, a);
  const bottom = subtract(y, b);
  const top = add(y, b);
  return [
    ['m', [right, y]],
    ['c', [right, add(y, kb), add(x, ka), top, x, top]],
    ['c', [subtract(x, ka), top, left, add(y, kb), left, y]],
    ['c', [left, subtract(y, kb), subtract(x, ka), bottom, x, bottom]],
    ['c', [add(x, ka), bottom, right, subtract(y, kb), right, y]],
    ['h', []],
  ];
};

/** An arc in degrees, counter-clockwise for a positive sweep, starting with `start` to its first point and continuing with one cubic for each piece of at most 90°; a sweep beyond ±360° becomes one full turn. */
export const arcCommands = (
  cx: ContentNumber,
  cy: ContentNumber,
  r: ContentNumber,
  startAngle: number,
  sweepAngle: number,
  start: 'm' | 'l',
): Array<PathCommand> => {
  if (!Number.isFinite(startAngle) || !Number.isFinite(sweepAngle)) {
    throw new InvalidArgumentError('arc angles must be finite');
  }
  // % is exact, so the reduction moves no angle in (-360, 360) and keeps a large start from absorbing the sweep added to it.
  const first = startAngle % 360;
  const x = exact(cx);
  const y = exact(cy);
  const radius = exact(r);
  const sweep = Math.min(Math.max(sweepAngle, -360), 360);
  const pieces = Math.ceil(Math.abs(sweep) / 90);
  const at = (degrees: number): { cos: number; sin: number; x: Length; y: Length } => {
    const [cos, sin] = direction(degrees);
    return { cos, sin, x: add(x, multiply(radius, cos)), y: add(y, multiply(radius, sin)) };
  };
  let from = at(first);
  const commands: Array<PathCommand> = [[start, [from.x, from.y]]];
  if (pieces === 0) {
    return commands;
  }
  // A piece through angle θ has its control points 4/3 · tan(θ/4) · r along the tangents at its ends, the distance that puts the curve's midpoint on the circle; tan is taken as sin / cos, for which deterministic kernels exist.
  const quarter = sweep / pieces / 4;
  const reach = multiply(radius, (4 * deterministicSinDegrees(quarter)) / (3 * deterministicCosDegrees(quarter)));
  for (let index = 1; index <= pieces; index++) {
    const to = at(index === pieces ? first + sweep : first + (sweep * index) / pieces);
    commands.push([
      'c',
      [
        subtract(from.x, multiply(reach, from.sin)),
        add(from.y, multiply(reach, from.cos)),
        add(to.x, multiply(reach, to.sin)),
        subtract(to.y, multiply(reach, to.cos)),
        to.x,
        to.y,
      ],
    ]);
    from = to;
  }
  return commands;
};
