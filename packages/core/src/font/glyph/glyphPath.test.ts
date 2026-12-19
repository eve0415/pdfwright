import type { GlyphPath } from './glyphPath.ts';

import { describe, expect, it } from 'vitest';

import { ResourceLimitError } from '../../error/resourceLimitError.ts';

import {
  CUBIC,
  GlyphPathBuilder,
  LINE,
  MAX_OUTLINE_CONTOURS,
  MAX_OUTLINE_POINTS,
  MOVE,
  pathBytes,
  QUADRATIC,
  transformPath,
  VERB_POINTS,
} from './glyphPath.ts';

const M = 0;
const L = 1;
const Q = 2;
const C = 3;
const Z = 4;

// The verbs and points of a path as plain arrays, so that a failure prints them.
const contents = (path: GlyphPath) => ({
  verbs: Array.from(path.verbs),
  points: Array.from(path.points),
});

describe('verbs and points', () => {
  it('numbers the verbs and gives each the points it takes', () => {
    expect([MOVE, LINE, QUADRATIC, CUBIC]).toEqual([0, 1, 2, 3]);
    expect(VERB_POINTS).toEqual([1, 1, 2, 3, 0]);
  });

  it('writes a line as a move, a line and a close', () => {
    const builder = new GlyphPathBuilder();
    builder.moveTo(1, 2);
    builder.lineTo(3, 4);
    expect(contents(builder.build())).toEqual({ verbs: [M, L, Z], points: [1, 2, 3, 4] });
  });

  it('writes a quadratic curve with its control point before its end point', () => {
    const builder = new GlyphPathBuilder();
    builder.moveTo(1, 2);
    builder.quadraticTo(3, 4, 5, 6);
    expect(contents(builder.build())).toEqual({ verbs: [M, Q, Z], points: [1, 2, 3, 4, 5, 6] });
  });

  it('writes a cubic curve with its two control points before its end point', () => {
    const builder = new GlyphPathBuilder();
    builder.moveTo(1, 2);
    builder.cubicTo(3, 4, 5, 6, 7, 8);
    expect(contents(builder.build())).toEqual({ verbs: [M, C, Z], points: [1, 2, 3, 4, 5, 6, 7, 8] });
  });

  it('keeps the order of mixed segments', () => {
    const builder = new GlyphPathBuilder();
    builder.moveTo(1, 2);
    builder.cubicTo(3, 4, 5, 6, 7, 8);
    builder.lineTo(9, 10);
    builder.quadraticTo(11, 12, 13, 14);
    const path = builder.build();
    expect(contents(path)).toEqual({ verbs: [M, C, L, Q, Z], points: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14] });
    expect(path.verbs.reduce((sum, verb) => sum + (VERB_POINTS[verb] ?? 0), 0)).toBe(path.points.length / 2);
  });

  it('starts a segment with no move at the origin', () => {
    const builder = new GlyphPathBuilder();
    builder.lineTo(3, 4);
    expect(contents(builder.build())).toEqual({ verbs: [M, L, Z], points: [0, 0, 3, 4] });
  });

  it('builds an empty path from nothing, and from a move alone', () => {
    expect(contents(new GlyphPathBuilder().build())).toEqual({ verbs: [], points: [] });
    const builder = new GlyphPathBuilder();
    builder.moveTo(5, 6);
    expect(contents(builder.build())).toEqual({ verbs: [], points: [] });
  });

  it('keeps every segment of a path that outgrows the first arrays', () => {
    const builder = new GlyphPathBuilder();
    builder.moveTo(0.5, -0.5);
    for (let index = 1; index <= 100; index++) {
      builder.lineTo(index, 3 * index);
    }
    const path = builder.build();
    expect(Array.from(path.verbs)).toEqual([M, ...Array.from({ length: 100 }, () => L), Z]);
    expect(Array.from(path.points)).toEqual([0.5, -0.5, ...Array.from({ length: 100 }, (_, index) => [index + 1, 3 * (index + 1)]).flat()]);
  });
});

describe('subpaths', () => {
  it('closes a subpath at the next move', () => {
    const builder = new GlyphPathBuilder();
    builder.moveTo(1, 2);
    builder.lineTo(3, 4);
    builder.moveTo(5, 6);
    builder.quadraticTo(7, 8, 9, 10);
    expect(contents(builder.build())).toEqual({ verbs: [M, L, Z, M, Q, Z], points: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10] });
  });

  it('closes the open subpath at build', () => {
    const builder = new GlyphPathBuilder();
    builder.moveTo(1, 2);
    builder.lineTo(3, 4);
    expect(builder.build().verbs).toEqual(Uint8Array.of(M, L, Z));
  });

  it('closes a subpath at an explicit close once', () => {
    const builder = new GlyphPathBuilder();
    builder.moveTo(1, 2);
    builder.lineTo(3, 4);
    builder.close();
    builder.close();
    expect(contents(builder.build())).toEqual({ verbs: [M, L, Z], points: [1, 2, 3, 4] });
  });

  it('replaces a move that another move follows', () => {
    const builder = new GlyphPathBuilder();
    builder.moveTo(1, 2);
    builder.moveTo(3, 4);
    builder.moveTo(5, 6);
    builder.lineTo(7, 8);
    expect(contents(builder.build())).toEqual({ verbs: [M, L, Z], points: [5, 6, 7, 8] });
  });

  it('drops a move that no segment follows', () => {
    const builder = new GlyphPathBuilder();
    builder.moveTo(1, 2);
    builder.lineTo(3, 4);
    builder.moveTo(9, 9);
    expect(contents(builder.build())).toEqual({ verbs: [M, L, Z], points: [1, 2, 3, 4] });
  });

  it('drops a move that an explicit close follows, and a move after it starts a subpath of its own', () => {
    const builder = new GlyphPathBuilder();
    builder.moveTo(1, 2);
    builder.close();
    builder.moveTo(3, 4);
    builder.lineTo(5, 6);
    expect(contents(builder.build())).toEqual({ verbs: [M, L, Z], points: [3, 4, 5, 6] });
  });

  it('continues from the last point as a new subpath when a segment follows a close', () => {
    const builder = new GlyphPathBuilder();
    builder.moveTo(1, 2);
    builder.lineTo(3, 4);
    builder.close();
    builder.lineTo(5, 6);
    expect(contents(builder.build())).toEqual({ verbs: [M, L, Z, M, L, Z], points: [1, 2, 3, 4, 3, 4, 5, 6] });
  });

  it('continues from the end point of a curve, not its control point', () => {
    const builder = new GlyphPathBuilder();
    builder.moveTo(1, 2);
    builder.cubicTo(3, 4, 5, 6, 7, 8);
    builder.close();
    builder.quadraticTo(9, 10, 11, 12);
    expect(contents(builder.build())).toEqual({ verbs: [M, C, Z, M, Q, Z], points: [1, 2, 3, 4, 5, 6, 7, 8, 7, 8, 9, 10, 11, 12] });
  });
});

describe('limits', () => {
  it('pins the limits', () => {
    expect(MAX_OUTLINE_POINTS).toBe(65_536);
    expect(MAX_OUTLINE_CONTOURS).toBe(16_384);
  });

  it('holds 65,536 points and refuses the 65,537th', () => {
    const builder = new GlyphPathBuilder();
    builder.moveTo(0, 0);
    for (let index = 1; index < 65_536; index++) {
      builder.lineTo(index, -index);
    }
    expect(() => {
      builder.lineTo(0, 0);
    }).toThrow(ResourceLimitError);
    expect(() => {
      builder.lineTo(0, 0);
    }).toThrow(expect.objectContaining({ reason: 'glyph-outline-points' }));
  });

  it('builds a path of 65,536 points', () => {
    const builder = new GlyphPathBuilder();
    builder.moveTo(0, 0);
    for (let index = 1; index < 65_536; index++) {
      builder.lineTo(index, -index);
    }
    const path = builder.build();
    expect(path.verbs.length).toBe(65_537);
    expect(path.points.length).toBe(131_072);
    expect(path.points.at(-2)).toBe(65_535);
    expect(path.points.at(-1)).toBe(-65_535);
  });

  it('counts each point of a curve against the limit', () => {
    const quadratic = new GlyphPathBuilder();
    quadratic.moveTo(0, 0);
    for (let index = 0; index < 32_767; index++) {
      quadratic.quadraticTo(1, 1, 2, 2);
    }
    // 1 + 2 × 32,767 = 65,535 points, so one line fits and a curve of two points does not.
    expect(() => {
      quadratic.quadraticTo(1, 1, 2, 2);
    }).toThrow(expect.objectContaining({ reason: 'glyph-outline-points' }));

    const cubic = new GlyphPathBuilder();
    cubic.moveTo(0, 0);
    for (let index = 0; index < 21_845; index++) {
      cubic.cubicTo(1, 1, 2, 2, 3, 3);
    }
    // 1 + 3 × 21,845 = 65,536 points.
    expect(() => {
      cubic.lineTo(1, 1);
    }).toThrow(expect.objectContaining({ reason: 'glyph-outline-points' }));
  });

  it('holds 16,384 contours and refuses the 16,385th', () => {
    const builder = new GlyphPathBuilder();
    for (let index = 0; index < 16_384; index++) {
      builder.moveTo(index, 0);
      builder.lineTo(index, 1);
    }
    expect(() => {
      builder.moveTo(0, 0);
    }).toThrow(ResourceLimitError);
    expect(() => {
      builder.moveTo(0, 0);
    }).toThrow(expect.objectContaining({ reason: 'glyph-outline-contours' }));
  });

  it('builds a path of 16,384 contours', () => {
    const builder = new GlyphPathBuilder();
    for (let index = 0; index < 16_384; index++) {
      builder.moveTo(index, 0);
      builder.lineTo(index, 1);
    }
    const path = builder.build();
    expect(path.verbs.length).toBe(3 * 16_384);
    expect(Array.from(path.verbs.subarray(-6))).toEqual([M, L, Z, M, L, Z]);
    expect(Array.from(path.points.subarray(-8))).toEqual([16_382, 0, 16_382, 1, 16_383, 0, 16_383, 1]);
  });

  it('counts neither the moves it replaces nor the moves it drops against either limit', () => {
    const builder = new GlyphPathBuilder();
    for (let index = 0; index < 70_000; index++) {
      builder.moveTo(index, index);
      builder.moveTo(index, -index);
      builder.close();
    }
    builder.moveTo(1, 2);
    builder.lineTo(3, 4);
    expect(contents(builder.build())).toEqual({ verbs: [M, L, Z], points: [1, 2, 3, 4] });
  });
});

describe('transformPath', () => {
  const triangle = ((): GlyphPath => {
    const builder = new GlyphPathBuilder();
    builder.moveTo(1, 10);
    builder.quadraticTo(-4, 6, 0, 0);
    return builder.build();
  })();

  it('maps each point with x′ = a·x + c·y + e and y′ = b·x + d·y + f', () => {
    const mapped = transformPath(triangle, [2, 3, 5, 7, 11, 13]);
    expect(contents(mapped)).toEqual({ verbs: [M, Q, Z], points: [63, 86, 33, 43, 11, 13] });
  });

  it('is not the transpose of the matrix', () => {
    const mapped = transformPath(triangle, [2, 5, 3, 7, 11, 13]);
    expect(contents(mapped)).toEqual({ verbs: [M, Q, Z], points: [43, 88, 21, 35, 11, 13] });
  });

  it('leaves the path it maps unchanged', () => {
    transformPath(triangle, [2, 3, 5, 7, 11, 13]);
    expect(Array.from(triangle.points)).toEqual([1, 10, -4, 6, 0, 0]);
  });

  it('returns the identity as the same object', () => {
    expect(transformPath(triangle, [1, 0, 0, 1, 0, 0])).toBe(triangle);
  });

  it.each([
    ['a', [2, 0, 0, 1, 0, 0], [2, 10, -8, 6, 0, 0]],
    ['b', [1, 2, 0, 1, 0, 0], [1, 12, -4, -2, 0, 0]],
    ['c', [1, 0, 2, 1, 0, 0], [21, 10, 8, 6, 0, 0]],
    ['d', [1, 0, 0, 2, 0, 0], [1, 20, -4, 12, 0, 0]],
    ['e', [1, 0, 0, 1, 2, 0], [3, 10, -2, 6, 2, 0]],
    ['f', [1, 0, 0, 1, 0, 2], [1, 12, -4, 8, 0, 2]],
  ] as const)('does not return the path itself when only %s differs from the identity', (_entry, matrix, points) => {
    const mapped = transformPath(triangle, matrix);
    expect(mapped).not.toBe(triangle);
    expect(Array.from(mapped.points)).toEqual(points);
  });
});

describe('pathBytes', () => {
  it('counts one byte for each verb and eight for each coordinate', () => {
    expect(pathBytes({ verbs: new Uint8Array(5), points: new Float64Array(3) })).toBe(29);
  });

  it('counts a built path by its verbs and points', () => {
    const builder = new GlyphPathBuilder();
    builder.moveTo(1, 2);
    builder.lineTo(3, 4);
    expect(pathBytes(builder.build())).toBe(3 + 32);
  });

  it('counts an empty path as nothing', () => {
    expect(pathBytes(new GlyphPathBuilder().build())).toBe(0);
  });
});
