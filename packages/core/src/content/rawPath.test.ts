import type { RawPath } from './rawPath.ts';

import { describe, expect, it } from 'vitest';

import { ResourceLimitError } from '../error/resourceLimitError.ts';
import { currentMeter, withOperation } from '../operation/operation.ts';

import { MAX_PATH_POINTS, PATH_CLOSE, PATH_CURVE, PATH_LINE, PATH_MOVE, PathRecorder } from './rawPath.ts';

const NAMES = new Map([
  [PATH_MOVE, 'm'],
  [PATH_LINE, 'l'],
  [PATH_CURVE, 'c'],
  [PATH_CLOSE, 'h'],
]);

// The path as operators with their points, which a test compares whole.
const written = ({ verbs, points }: RawPath): Array<string> => {
  let at = 0;
  return [...verbs].map(verb => {
    const count = verb === PATH_CURVE ? 3 : verb === PATH_CLOSE ? 0 : 1;
    const operands = [...points.subarray(at * 2, (at + count) * 2)];
    at += count;
    return [...operands, NAMES.get(verb)].join(' ');
  });
};

// Runs `build` on a recorder inside an operation and returns the path with the processed bytes it charged.
const record = (build: (recorder: PathRecorder) => void, maxPoints?: number): { path: Array<string>; charged: number } =>
  withOperation([], { maxProcessedBytes: Number.MAX_SAFE_INTEGER, maxImageBytes: Number.MAX_SAFE_INTEGER }, () => {
    const recorder = new PathRecorder([2, 0, 0, 3, 5, 7], maxPoints);
    build(recorder);
    return { path: written(recorder.path()), charged: currentMeter().used };
  });

// A move and lines to `count` points in all.
const lines =
  (count: number) =>
  (recorder: PathRecorder): void => {
    recorder.moveTo(0, 0);
    for (let index = 1; index < count; index++) {
      recorder.lineTo(index, 0);
    }
  };

describe('PathRecorder', () => {
  it('keeps lines, curves and closes with their points in user space, and the matrix it was made with', () => {
    const recorder = withOperation([], { maxProcessedBytes: 1000, maxImageBytes: 0 }, () => {
      const built = new PathRecorder([2, 0, 0, 3, 5, 7]);
      built.moveTo(1, 2);
      built.lineTo(3, 2);
      built.curveTo([4, 5, 6, 7, 8, 9]);
      built.close();
      return built;
    });
    const path = recorder.path();
    expect(path.matrix).toStrictEqual([2, 0, 0, 3, 5, 7]);
    expect(written(path)).toStrictEqual(['1 2 m', '3 2 l', '4 5 6 7 8 9 c', 'h']);
    // Table 59: h makes the subpath's first point current.
    expect(recorder.currentPoint()).toStrictEqual([1, 2]);
  });

  // ISO 32000-1:2008, 8.5.2.1, Table 59.
  it('lets a move override the move before it, and keeps a move after a segment', () => {
    expect(
      record(recorder => {
        recorder.moveTo(1, 1);
        recorder.moveTo(2, 3);
        recorder.lineTo(4, 3);
        recorder.moveTo(5, 5);
      }).path,
    ).toStrictEqual(['2 3 m', '4 3 l', '5 5 m']);
    expect(
      record(recorder => {
        recorder.moveTo(1, 1);
        recorder.rectangle([2, 3, 4, 5]);
        recorder.moveTo(5, 5);
      }).path,
    ).toStrictEqual(['2 3 m', '6 3 l', '6 8 l', '2 8 l', 'h', '5 5 m']);
  });

  it('moves to the point of a line with no current point, and begins a subpath after h at the closed subpath first point', () => {
    expect(
      record(recorder => {
        recorder.lineTo(7, 8);
        recorder.lineTo(9, 8);
        recorder.close();
        recorder.close();
        recorder.curveTo([1, 2, 3, 4, 5, 6]);
      }).path,
    ).toStrictEqual(['7 8 m', '9 8 l', 'h', '7 8 m', '1 2 3 4 5 6 c']);
  });

  it('begins a curve with no current point at its first control point', () => {
    expect(
      record(recorder => {
        recorder.curveTo([1, 2, 3, 4, 5, 6]);
      }).path,
    ).toStrictEqual(['1 2 m', '1 2 3 4 5 6 c']);
  });

  it('closes nothing before a segment and closes a subpath once', () => {
    expect(
      record(recorder => {
        recorder.close();
        recorder.moveTo(1, 2);
        recorder.close();
        recorder.close();
      }).path,
    ).toStrictEqual(['1 2 m', 'h']);
  });

  it('writes re as a move, three lines and a closed subpath, and leaves its first corner current', () => {
    const { path } = record(recorder => {
      recorder.moveTo(7, 7);
      recorder.lineTo(8, 7);
      recorder.rectangle([1, 2, 3, -4]);
      recorder.close();
      recorder.lineTo(9, 9);
    });
    expect(path).toStrictEqual(['7 7 m', '8 7 l', '1 2 m', '4 2 l', '4 -2 l', '1 -2 l', 'h', '1 2 m', '9 9 l']);
  });

  it('gives a path that later segments, an overriding move among them, leave as it was', () => {
    const recorder = withOperation([], { maxProcessedBytes: 1000, maxImageBytes: 0 }, () => {
      const built = new PathRecorder([1, 0, 0, 1, 0, 0]);
      built.moveTo(1, 2);
      const before = built.path();
      built.moveTo(3, 4);
      built.lineTo(5, 6);
      return { before, after: built.path() };
    });
    expect([written(recorder.before), written(recorder.after)]).toStrictEqual([['1 2 m'], ['3 4 m', '5 6 l']]);
  });

  it('charges 16 processed bytes for each point it keeps and none for a close or an overriding move', () => {
    const { charged } = record(recorder => {
      recorder.moveTo(0, 0);
      recorder.moveTo(1, 1);
      recorder.lineTo(2, 2);
      recorder.curveTo([3, 3, 4, 4, 5, 5]);
      recorder.close();
      recorder.rectangle([0, 0, 1, 1]);
      // re begins with a move, which takes the place of the one before it.
      recorder.moveTo(6, 6);
      recorder.rectangle([0, 0, 1, 1]);
    });
    // 1 + 1 + 3 + 4 points, then 1 for the overridden move and 3 more for the lines of re.
    expect(charged).toBe(13 * 16);
  });

  it('keeps maxPoints points and throws ResourceLimitError path-points at one more', () => {
    expect(record(lines(5), 5).path).toHaveLength(5);
    expect(() => record(lines(6), 5)).toThrow(ResourceLimitError);
    expect(() => record(lines(6), 5)).toThrow(expect.objectContaining({ reason: 'path-points' }));
    // A curve's three points count against the limit together, so a refused curve leaves none of them behind.
    const recorder = new PathRecorder([1, 0, 0, 1, 0, 0], 4);
    expect(() => {
      withOperation([], { maxProcessedBytes: 1000, maxImageBytes: 0 }, () => {
        recorder.moveTo(0, 0);
        recorder.lineTo(1, 0);
        recorder.curveTo([2, 0, 3, 0, 4, 0]);
      });
    }).toThrow(expect.objectContaining({ reason: 'path-points' }));
    expect(written(recorder.path())).toStrictEqual(['0 0 m', '1 0 l']);
    expect(MAX_PATH_POINTS).toBe(1_048_576);
  });

  it('charges a point refused by the processed-bytes budget before keeping it', () => {
    const recorder = new PathRecorder([1, 0, 0, 1, 0, 0]);
    expect(() => {
      withOperation([], { maxProcessedBytes: 31, maxImageBytes: 0 }, () => {
        recorder.moveTo(0, 0);
        recorder.lineTo(1, 1);
      });
    }).toThrow(expect.objectContaining({ reason: 'max-processed-bytes' }));
    expect(written(recorder.path())).toStrictEqual(['0 0 m']);
  });
});
