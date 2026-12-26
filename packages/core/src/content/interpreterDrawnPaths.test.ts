import type { InterpretOptions } from './interpretOptions.ts';
import type { RawPath } from './rawPath.ts';

import { describe, expect, it } from 'vitest';

import { InvalidArgumentError } from '../error/invalidArgumentError.ts';
import { ResourceLimitError } from '../error/resourceLimitError.ts';
import { checkRecordedSegments } from '../render/page/drawPath.ts';
import { MAX_PATH_SEGMENTS } from '../render/path.ts';
import { inOperation } from '../testing/inOperation.ts';
import { textPdf } from '../testing/textPdf.ts';

import { interpretPage } from './interpreter.ts';

// The path of each paint event and each clip event the page's content makes, in order, interpreted with a draw handler.
const drawnPaths = (content: string, options: InterpretOptions): Array<{ readonly event: string; readonly path: RawPath }> => {
  const document = textPdf({ pages: [{ content }] });
  const paths: Array<{ readonly event: string; readonly path: RawPath }> = [];
  inOperation(() =>
    interpretPage(document, 0, {
      ...options,
      draw: event => {
        if (event.kind === 'paint' && event.shape.kind === 'path') {
          paths.push({ event: event.event.kind, path: event.shape.path });
        } else if (event.kind === 'clip' && event.clip.kind === 'path') {
          paths.push({ event: 'clip', path: event.clip.path });
        }
      },
    }),
  );
  return paths;
};

// Each drawn path's event, verbs and points.
const shapes = (content: string, options: InterpretOptions): Array<[string, Array<number>, Array<number>]> =>
  drawnPaths(content, options).map(({ event, path }) => [event, [...path.verbs], [...path.points]]);

// The reason of the ResourceLimitError checkRecordedSegments throws for a path, or undefined when it throws none.
const refusal = (path: RawPath | undefined): string | undefined => {
  try {
    if (path !== undefined) {
      checkRecordedSegments(path);
    }
    return undefined;
  } catch (error: unknown) {
    if (error instanceof ResourceLimitError) {
      return error.reason;
    }
    throw error;
  }
};

describe('painted paths given without their points', () => {
  // Two lines are two segments; s closes the same lines first, which makes three.
  const OPEN_AND_CLOSED = '0 0 m 1 0 l 1 2 l S 0 0 m 1 0 l 1 2 l s';

  it('keeps the points of a painted path of maxDrawnPathSegments segments, and only the verbs of one of more, counting the closing line s adds', () => {
    expect(shapes(OPEN_AND_CLOSED, { maxDrawnPathSegments: 3 })).toStrictEqual([
      ['stroke', [0, 1, 1], [0, 0, 1, 0, 1, 2]],
      ['stroke', [0, 1, 1, 3], [0, 0, 1, 0, 1, 2]],
    ]);
    expect(shapes(OPEN_AND_CLOSED, { maxDrawnPathSegments: 2 })).toStrictEqual([
      ['stroke', [0, 1, 1], [0, 0, 1, 0, 1, 2]],
      ['stroke', [0, 1, 1, 3], []],
    ]);
  });

  it('counts the curves of a painted path as one segment each, not their three points', () => {
    const content = '0 0 m 1 1 2 2 3 3 c 4 4 5 5 6 6 c f';
    expect([2, 1].map(most => shapes(content, { maxDrawnPathSegments: most }))).toStrictEqual([
      [['fill', [0, 2, 2], [0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6]]],
      [['fill', [0, 2, 2], []]],
    ]);
  });

  it('keeps every point of every painted path when maxDrawnPathSegments is absent', () => {
    expect(shapes(OPEN_AND_CLOSED, { maxDrawnClipSegments: 0 })).toStrictEqual([
      ['stroke', [0, 1, 1], [0, 0, 1, 0, 1, 2]],
      ['stroke', [0, 1, 1, 3], [0, 0, 1, 0, 1, 2]],
    ]);
  });

  // The rectangle's three lines and its close are four segments; the paint comes before the clip W sets.
  it('decides the paint and the clip of one path each by its own bound', () => {
    const content = '0 0 2 3 re W f';
    const verbs = [0, 1, 1, 1, 3];
    const points = [0, 0, 2, 0, 2, 3, 0, 3];
    expect([
      shapes(content, { maxDrawnPathSegments: 3 }),
      shapes(content, { maxDrawnPathSegments: 3, maxDrawnClipSegments: 4 }),
      shapes(content, { maxDrawnPathSegments: 4, maxDrawnClipSegments: 3 }),
      shapes(content, { maxDrawnPathSegments: 3, maxDrawnClipSegments: 3 }),
    ]).toStrictEqual([
      [
        ['fill', verbs, []],
        ['clip', verbs, points],
      ],
      [
        ['fill', verbs, []],
        ['clip', verbs, points],
      ],
      [
        ['fill', verbs, points],
        ['clip', verbs, []],
      ],
      [
        ['fill', verbs, []],
        ['clip', verbs, []],
      ],
    ]);
  });

  it('gives a painted path past MAX_PATH_SEGMENTS with every verb and no points, which checkRecordedSegments refuses as it refuses the path with its points', () => {
    const content = `0 0 m ${'1 0 l '.repeat(MAX_PATH_SEGMENTS)}h f`;
    const [full] = drawnPaths(content, {});
    const [marked] = drawnPaths(content, { maxDrawnPathSegments: MAX_PATH_SEGMENTS });
    expect(full?.path.points.length).toBe(2 * (MAX_PATH_SEGMENTS + 1));
    expect(marked?.path.points.length).toBe(0);
    expect(marked?.path.verbs).toStrictEqual(full?.path.verbs);
    expect([refusal(marked?.path), refusal(full?.path)]).toStrictEqual(['render-path-segments', 'render-path-segments']);
  });

  it('keeps the points of a painted path of MAX_PATH_SEGMENTS segments, which checkRecordedSegments draws', () => {
    const content = `0 0 m ${'1 0 l '.repeat(MAX_PATH_SEGMENTS - 1)}h f`;
    const [kept] = drawnPaths(content, { maxDrawnPathSegments: MAX_PATH_SEGMENTS });
    expect([kept?.path.points.length, refusal(kept?.path)]).toStrictEqual([2 * MAX_PATH_SEGMENTS, undefined]);
  });

  it('refuses a maxDrawnPathSegments that is not a non-negative safe integer', () => {
    for (const value of [-1, 1.5]) {
      expect(() => drawnPaths('', { maxDrawnPathSegments: value })).toThrow(InvalidArgumentError);
      expect(() => drawnPaths('', { maxDrawnPathSegments: value })).toThrow(/maxDrawnPathSegments/);
    }
  });
});
