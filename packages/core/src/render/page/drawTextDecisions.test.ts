import type { GlyphPath } from '../../font/glyph/glyphPath.ts';
import type { PathSubpath } from '../path.ts';

import { describe, expect, it } from 'vitest';

import { CLOSE, CUBIC, LINE, MOVE, QUADRATIC } from '../../font/glyph/glyphPath.ts';

import { glyphSubpaths } from './drawText.ts';

const glyph = (verbs: ReadonlyArray<number>, points: ReadonlyArray<number>): GlyphPath => ({
  verbs: Uint8Array.from(verbs),
  points: Float64Array.from(points),
});

const at = (x: number, y: number) => ({ x, y });

describe('glyphSubpaths', () => {
  // Under [1 0 0 2 10 20] a point (x, y) is (x + 10, 2y + 20).
  const MATRIX = [1, 0, 0, 2, 10, 20] as const;

  it('raises each quadratic curve to the cubic that traces it from the pen and maps every point', () => {
    // A quadratic from p0 with control point q to p2 is the cubic whose control points are p0 + 2/3 (q − p0) and p2 + 2/3 (q − p2), with the pen at the end of the segment before it.
    // Q1 from (0, 0) via (3, 6) to (6, 0): (2, 4) and (4, 4). Q2 from Q1's end (6, 0) via (9, -6) to (12, 0): (6 + 2, 0 - 4) = (8, -4) and (12 - 2, 0 - 4) = (10, -4).
    // Q3 from the line's end (12, -3) via (15, -3) to (15, 0): (14, -3) and (15 + 0, 0 - 2) = (15, -2).
    // The cubic's points (15, 3), (18, 3) and (18, 0) are mapped as they are; the second subpath is the line from (1, 1) to (1, 4).
    const path = glyph(
      [MOVE, QUADRATIC, QUADRATIC, LINE, QUADRATIC, CUBIC, CLOSE, MOVE, LINE, CLOSE],
      [0, 0, 3, 6, 6, 0, 9, -6, 12, 0, 12, -3, 15, -3, 15, 0, 15, 3, 18, 3, 18, 0, 1, 1, 1, 4],
    );
    const expected: Array<PathSubpath> = [
      {
        start: at(10, 20),
        segments: [
          { kind: 'cubic', first: at(12, 28), second: at(14, 28), end: at(16, 20) },
          { kind: 'cubic', first: at(18, 12), second: at(20, 12), end: at(22, 20) },
          { kind: 'line', end: at(22, 14) },
          { kind: 'cubic', first: at(24, 14), second: at(25, 16), end: at(25, 20) },
          { kind: 'cubic', first: at(25, 26), second: at(28, 26), end: at(28, 20) },
        ],
        closed: true,
      },
      { start: at(11, 22), segments: [{ kind: 'line', end: at(11, 28) }], closed: true },
    ];
    expect(glyphSubpaths(path, MATRIX)).toStrictEqual(expected);
  });

  it('closes a subpath once, and ignores a close that follows another close or opens the path', () => {
    const path = glyph([CLOSE, MOVE, LINE, LINE, CLOSE, CLOSE, CLOSE, MOVE, LINE, CLOSE], [0, 0, 2, 0, 2, 1, 5, 5, 6, 5]);
    expect(glyphSubpaths(path, MATRIX)).toStrictEqual([
      {
        start: at(10, 20),
        segments: [
          { kind: 'line', end: at(12, 20) },
          { kind: 'line', end: at(12, 22) },
        ],
        closed: true,
      },
      { start: at(15, 30), segments: [{ kind: 'line', end: at(16, 30) }], closed: true },
    ]);
  });
});
