import type { Matrix } from '../number/matrix.ts';
import type { Quad } from './clip.ts';

import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { ResourceLimitError } from '../error/resourceLimitError.ts';
import { IDENTITY, transformPoint } from '../number/matrix.ts';
import { currentMeter, withOperation } from '../operation/operation.ts';
import { inOperation, inOperationOf } from '../testing/inOperation.ts';

import { Clip, KeptClips, rectanglePath } from './clip.ts';
import { PathBuilder } from './path.ts';

const quad = ([left, bottom, right, top]: readonly [number, number, number, number]): Quad => [left, bottom, right, bottom, right, top, left, top];

// A square drawn counter-clockwise, or clockwise when asked.
const square = (
  path: PathBuilder,
  [left, bottom, size]: readonly [number, number, number],
  turn: 'counter-clockwise' | 'clockwise' = 'counter-clockwise',
): void => {
  const corners = [
    [left + size, bottom],
    [left + size, bottom + size],
    [left, bottom + size],
  ] as const;
  path.moveTo(left, bottom);
  for (const [x, y] of turn === 'clockwise' ? corners.toReversed() : corners) {
    path.lineTo(x, y);
  }
  path.close();
};

// A closed path of exactly `count` vertices around the square 0…100: the bottom side split into many short edges, then the top corners.
const manyVertices = (count: number): PathBuilder => {
  const path = new PathBuilder(IDENTITY);
  path.moveTo(0, 0);
  const steps = count - 3;
  for (let index = 1; index <= steps; index++) {
    path.lineTo((100 * index) / steps, 0);
  }
  path.lineTo(100, 100);
  path.lineTo(0, 100);
  path.close();
  return path;
};

// A rectangle 0…100 by 0…100 whose corners are quarter circles of radius 20, drawn with the usual cubic approximation.
const roundedRectangle = (): PathBuilder => {
  const path = new PathBuilder(IDENTITY);
  const k = 20 * 0.5523;
  path.moveTo(20, 0);
  path.lineTo(80, 0);
  path.curveTo([80 + k, 0, 100, 20 - k, 100, 20]);
  path.lineTo(100, 80);
  path.curveTo([100, 80 + k, 80 + k, 100, 80, 100]);
  path.lineTo(20, 100);
  path.curveTo([20 - k, 100, 0, 80 + k, 0, 80]);
  path.lineTo(0, 20);
  path.curveTo([0, 20 - k, 20 - k, 0, 20, 0]);
  path.close();
  return path;
};

describe('clip classification', () => {
  it(
    'classifies the initial clip without reading the quad',
    inOperationOf(() => {
      const corners = quad([1, 2, 3, 4]);
      let reads = 0;
      Object.defineProperty(corners, '0', {
        get: () => {
          reads++;
          return 1;
        },
      });
      const empty = Clip.NONE.intersect(new PathBuilder(IDENTITY), 'nonzero');
      const unknown = Clip.NONE.intersectUnknown();
      expect([Clip.NONE.classifyQuad(corners), reads]).toStrictEqual(['inside', 0]);
      expect([empty.classifyQuad(corners), unknown.classifyQuad(corners), reads]).toStrictEqual(['outside', 'unknown', 1]);
      expect([
        Clip.NONE.classifyPoint(Number.NaN, Infinity),
        empty.classifyPoint(Number.NaN, Infinity),
        unknown.classifyPoint(Number.NaN, Infinity),
      ]).toStrictEqual(['inside', 'outside', 'unknown']);
    }),
  );

  it(
    'classifies quads against a rectangle as inside, outside or partial',
    inOperationOf(() => {
      const clip = Clip.NONE.intersect(rectanglePath([0, 0, 100, 100], IDENTITY), 'nonzero');
      expect(
        [quad([10, 10, 20, 20]), quad([0, 0, 100, 100]), quad([150, 10, 160, 20]), quad([90, 10, 110, 20])].map(corners => clip.classifyQuad(corners)),
      ).toStrictEqual(['inside', 'inside', 'outside', 'partial']);
      expect([clip.classifyPoint(50, 50), clip.classifyPoint(-1, 50), Clip.NONE.classifyQuad(quad([-1e6, -1e6, 1e6, 1e6]))]).toStrictEqual([
        'inside',
        'outside',
        'inside',
      ]);
    }),
  );

  it(
    'applies the nonzero and even-odd rules to nested subpaths',
    inOperationOf(() => {
      const path = new PathBuilder(IDENTITY);
      square(path, [0, 0, 100]);
      square(path, [25, 25, 50]);
      // ISO 32000-1:2008, 8.5.3.3: both squares turn the same way, so the inner one has winding number 2 (inside by nonzero) and one crossing inside the outer (outside by even-odd).
      expect([Clip.NONE.intersect(path, 'nonzero').classifyPoint(50, 50), Clip.NONE.intersect(path, 'even-odd').classifyPoint(50, 50)]).toStrictEqual([
        'inside',
        'outside',
      ]);
      expect(Clip.NONE.intersect(path, 'even-odd').classifyQuad(quad([10, 10, 90, 90]))).toBe('partial');
      // Drawn clockwise, the winding numbers are −1 between the squares and −2 inside the inner one, so the even-odd parity is taken of a negative number.
      const clockwise = new PathBuilder(IDENTITY);
      square(clockwise, [0, 0, 100], 'clockwise');
      square(clockwise, [25, 25, 50], 'clockwise');
      const evenOdd = Clip.NONE.intersect(clockwise, 'even-odd');
      expect([evenOdd.classifyPoint(10, 10), evenOdd.classifyPoint(50, 50), Clip.NONE.intersect(clockwise, 'nonzero').classifyPoint(50, 50)]).toStrictEqual([
        'inside',
        'outside',
        'inside',
      ]);
    }),
  );

  it(
    'follows the curves of a rounded rectangle',
    inOperationOf(() => {
      const clip = Clip.NONE.intersect(roundedRectangle(), 'nonzero');
      // The corner square 0…4 lies inside the bounding box but outside the quarter circle; 10…14 is within it.
      // 6.5…8.5 lies within the quarter circle, 16.3 to 19.1 from its centre (20, 20), but wholly beyond its chord x + y = 20.
      expect([
        clip.classifyQuad(quad([0, 0, 4, 4])),
        clip.classifyQuad(quad([10, 10, 14, 14])),
        clip.classifyQuad(quad([2, 2, 14, 14])),
        clip.classifyQuad(quad([6.5, 6.5, 8.5, 8.5])),
      ]).toStrictEqual(['outside', 'inside', 'partial', 'inside']);
    }),
  );

  it(
    'intersects successive clips and finds a quad that holds part of a clip boundary',
    inOperationOf(() => {
      const triangle = new PathBuilder(IDENTITY);
      triangle.moveTo(0, 0);
      triangle.lineTo(150, 0);
      triangle.lineTo(0, 150);
      const clip = Clip.NONE.intersect(rectanglePath([0, 0, 100, 100], IDENTITY), 'nonzero').intersect(triangle, 'nonzero');
      // The quad 80…90 lies in the square but beyond the triangle's hypotenuse, and 110…120 by 10…20 in the triangle but beyond the square; a quad around a small clip's corner is partial though its corners are outside.
      expect([clip.classifyQuad(quad([10, 10, 20, 20])), clip.classifyQuad(quad([80, 80, 90, 90])), clip.classifyQuad(quad([110, 10, 120, 20]))]).toStrictEqual(
        ['inside', 'outside', 'outside'],
      );
      const small = Clip.NONE.intersect(rectanglePath([40, 40, 42, 42], IDENTITY), 'nonzero');
      expect(small.classifyQuad(quad([0, 0, 100, 100]))).toBe('partial');
    }),
  );

  it(
    'finds a notch whose vertices lie on the quad boundary',
    inOperationOf(() => {
      const notched = new PathBuilder(IDENTITY);
      for (const [x, y] of [
        [-100, -100],
        [5, -100],
        [5, 0],
        [10, 10],
        [6, 0],
        [6, -100],
        [100, -100],
        [100, 100],
        [-100, 100],
      ] as const) {
        notched.lineTo(x, y);
      }
      // The triangle (5, 0), (10, 10), (6, 0) is cut out of the quad although no clip vertex is strictly inside it and no clip edge crosses a side.
      expect(Clip.NONE.intersect(notched, 'nonzero').classifyQuad(quad([0, 0, 10, 10]))).toBe('partial');
    }),
  );

  it(
    'classifies a clip of 10,000 vertices and gives up at 10,001',
    inOperationOf(() => {
      const [limit, past] = [Clip.NONE.intersect(manyVertices(10_000), 'nonzero'), Clip.NONE.intersect(manyVertices(10_001), 'nonzero')];
      expect([limit.vertices, limit.classifyPoint(50, 50), limit.classifyPoint(150, 50), limit.classifyQuad(quad([10, 10, 20, 20]))]).toStrictEqual([
        10_000,
        'inside',
        'outside',
        'inside',
      ]);
      expect([past.vertices, past.classifyPoint(50, 50), past.classifyQuad(quad([10, 10, 20, 20]))]).toStrictEqual([10_001, 'unknown', 'unknown']);
    }),
  );

  it(
    'counts the vertices of every path of a clip against the limit',
    inOperationOf(() => {
      const half = Clip.NONE.intersect(manyVertices(5000), 'nonzero');
      expect([
        half.intersect(manyVertices(5000), 'nonzero').classifyPoint(50, 50),
        Clip.NONE.intersect(manyVertices(5001), 'nonzero').classifyPoint(50, 50),
        half.intersect(manyVertices(5001), 'nonzero').classifyPoint(50, 50),
      ]).toStrictEqual(['inside', 'inside', 'unknown']);
    }),
  );

  it(
    'classifies a quad outside two clips that each cross it but whose intersection misses it',
    inOperationOf(() => {
      // 0…50 wide and 60…100 wide: each crosses the quad 40…70, and together they leave nothing of it.
      const clip = Clip.NONE.intersect(rectanglePath([0, 0, 50, 100], IDENTITY), 'nonzero').intersect(rectanglePath([60, 0, 100, 100], IDENTITY), 'nonzero');
      expect([
        clip.classifyQuad(quad([40, 10, 70, 20])),
        Clip.NONE.intersect(rectanglePath([0, 0, 50, 100], IDENTITY), 'nonzero').classifyQuad(quad([40, 10, 70, 20])),
      ]).toStrictEqual(['outside', 'partial']);
    }),
  );

  it(
    'closes an open subpath with the edge from its last point back to its first',
    inOperationOf(() => {
      // ISO 32000-1:2008, 8.5.3.3.1: "Any subpaths that are open shall be implicitly closed before being filled"; here the implied edge x = 100 is the only one to the right of the point.
      const open = new PathBuilder(IDENTITY);
      open.moveTo(100, 0);
      open.lineTo(0, 0);
      open.lineTo(0, 100);
      open.lineTo(100, 100);
      expect(Clip.NONE.intersect(open, 'nonzero').classifyPoint(50, 50)).toBe('inside');
    }),
  );

  it(
    'finds a slit that only the crossing of a clip edge with a side of the quad reveals',
    inOperationOf(() => {
      // Every sample of the quad 0…10 is inside one of the two rectangles, no clip vertex or edge midpoint is strictly inside it, and the slit 2…3 runs through it.
      const slit = new PathBuilder(IDENTITY);
      slit.rectangle([-100, -100, 102, 200]);
      slit.rectangle([3, -100, 97, 200]);
      expect(Clip.NONE.intersect(slit, 'nonzero').classifyQuad(quad([0, 0, 10, 10]))).toBe('partial');
    }),
  );

  it(
    'classifies everything as unknown once intersected with a shape that is not known, whatever follows',
    inOperationOf(() => {
      const unknown = Clip.NONE.intersectUnknown();
      const narrowed = unknown.intersect(rectanglePath([0, 0, 100, 100], IDENTITY), 'nonzero');
      expect([
        unknown.classifyPoint(0, 0),
        unknown.classifyQuad(quad([0, 0, 1, 1])),
        narrowed.classifyPoint(50, 50),
        narrowed.classifyQuad(quad([10, 10, 20, 20])),
      ]).toStrictEqual(['unknown', 'unknown', 'unknown', 'unknown']);
    }),
  );

  it(
    'counts a point within 1e-6 of the clip boundary as on it',
    inOperationOf(() => {
      const clip = Clip.NONE.intersect(rectanglePath([0, 0, 100, 100], IDENTITY), 'nonzero');
      expect([clip.classifyPoint(100 + 1e-7, 50), clip.classifyPoint(100 + 1e-5, 50)]).toStrictEqual(['inside', 'outside']);
    }),
  );

  it(
    'finds a clip inside a quad whose corners are given clockwise',
    inOperationOf(() => {
      const small = Clip.NONE.intersect(rectanglePath([40, 40, 42, 42], IDENTITY), 'nonzero');
      expect(small.classifyQuad([0, 0, 0, 100, 100, 100, 100, 0])).toBe('partial');
    }),
  );

  it(
    'encloses nothing by a path of a single point or of no segments',
    inOperationOf(() => {
      const point = new PathBuilder(IDENTITY);
      point.moveTo(5, 5);
      expect([
        Clip.NONE.intersect(point, 'nonzero').classifyPoint(5, 5),
        Clip.NONE.intersect(new PathBuilder(IDENTITY), 'nonzero').classifyPoint(5, 5),
      ]).toStrictEqual(['outside', 'outside']);
    }),
  );

  it(
    'classifies a quad outside two clips whose intersection is a sliver between the points of its grid',
    inOperationOf(() => {
      // The clips overlap only on 50.1…50.6, which no point of the 9 by 9 grid over the quad 0…100, 12.5 apart, falls in.
      const clip = Clip.NONE.intersect(rectanglePath([-10, -10, 50.6, 110], IDENTITY), 'nonzero').intersect(
        rectanglePath([50.1, -10, 110, 110], IDENTITY),
        'nonzero',
      );
      expect([clip.classifyPoint(50.3, 50), clip.classifyQuad(quad([0, 0, 100, 100]))]).toStrictEqual(['inside', 'outside']);
    }),
  );
});

// What a classification answers, and the bytes it charges to the running operation.
const measured = <T>(classify: () => T): readonly [T, number] => {
  const before = currentMeter().used;
  const answer = classify();
  return [answer, currentMeter().used - before];
};

// Rectangles 0…100, 1…99 and so on wide, intersected in that order, each higher than the one before, so that none holds another.
const crossed = (count: number): Clip =>
  Array.from({ length: count }, (_, index) => index).reduce(
    (clip, index) => clip.intersect(rectanglePath([index, -index, 100 - index, 100 + index], IDENTITY), 'nonzero'),
    Clip.NONE,
  );

// The square 0…100 wide and 0…top high, with its bottom side split into 13 edges, 16 edges in all.
const tall = (top: number): Clip =>
  Clip.NONE.intersect(pathOf([[[0, 0], ...Array.from({ length: 13 }, (_, index) => [(100 * (index + 1)) / 13, 0] as const), [100, top], [0, top]]]), 'nonzero');

const TURN_30: Matrix = [Math.cos(Math.PI / 6), Math.sin(Math.PI / 6), -Math.sin(Math.PI / 6), Math.cos(Math.PI / 6), 0, 0];

describe('clip work', () => {
  it(
    'charges a point test 8 bytes for each path it visits and each edge it walks',
    inOperationOf(() => {
      const comb = Clip.NONE.intersect(manyVertices(12), 'nonzero');
      // Inside the bounds, the test walks all 12 edges, also for a point within 1e-6 of one; outside the bounds it stops there.
      expect([
        measured(() => comb.classifyPoint(50, 50)),
        measured(() => comb.classifyPoint(50, -1e-7)),
        measured(() => comb.classifyPoint(150, 50)),
      ]).toStrictEqual([
        ['inside', 104],
        ['inside', 104],
        ['outside', 8],
      ]);
    }),
  );

  it(
    'charges a clip 768 bytes and 32 for each edge it keeps, and one past the vertex limit, which keeps none, 768',
    inOperationOf(() => {
      const charged = [new PathBuilder(IDENTITY), rectanglePath([0, 0, 9, 9], IDENTITY), manyVertices(10_000), manyVertices(10_001)].map(path => {
        const [, bytes] = measured(() => Clip.NONE.intersect(path, 'nonzero'));
        return bytes;
      });
      expect(charged).toStrictEqual([768, 768 + 4 * 32, 768 + 10_000 * 32, 768]);
    }),
  );

  it(
    'answers a point farther than 1e-6 inside an axis-aligned rectangle, or a chain of them, without walking edges',
    inOperationOf(() => {
      const square = Clip.NONE.intersect(rectanglePath([0, 0, 100, 100], IDENTITY), 'nonzero');
      const quarterTurn = Clip.NONE.intersect(rectanglePath([0, 0, 100, 100], [0, 1, -1, 0, 0, 0]), 'nonzero');
      const turned = Clip.NONE.intersect(rectanglePath([0, 0, 100, 100], TURN_30), 'nonzero');
      const chain = crossed(50);
      expect([
        measured(() => square.classifyPoint(50, 50)),
        measured(() => quarterTurn.classifyPoint(-50, 50)),
        measured(() => chain.classifyPoint(50, 50)),
        measured(() => chain.classifyPoint(60, 50)),
        // A rectangle turned 30° is walked edge by edge.
        measured(() => turned.classifyPoint(0, 50)),
      ]).toStrictEqual([
        ['inside', 8],
        ['inside', 8],
        ['inside', 8],
        ['outside', 8],
        ['inside', 40],
      ]);
    }),
  );

  it(
    'walks the edges of a rectangle for a point within 1e-6 of its sides, where a corner counts only within 1e-6 of the corner point',
    inOperationOf(() => {
      const square = Clip.NONE.intersect(rectanglePath([0, 0, 100, 100], IDENTITY), 'nonzero');
      const chain = crossed(50);
      expect([
        measured(() => square.classifyPoint(100 + 5e-7, 50)),
        measured(() => square.classifyPoint(100 + 5e-7, 100 + 5e-7)),
        measured(() => square.classifyPoint(100 + 9e-7, 100 + 9e-7)),
        // Next to the narrowest rectangle, 49…51, the chain walks that rectangle's 4 edges and answers each of the other 49 from its bounds.
        measured(() => chain.classifyPoint(51 + 5e-7, 50)),
      ]).toStrictEqual([
        ['inside', 40],
        ['inside', 40],
        ['outside', 40],
        ['inside', 432],
      ]);
    }),
  );

  it(
    'charges a quad test for the setup, the five samples and four times the edges of each path whose bounds it meets',
    inOperationOf(() => {
      const comb = Clip.NONE.intersect(manyVertices(12), 'nonzero');
      const square = Clip.NONE.intersect(rectanglePath([0, 0, 100, 100], IDENTITY), 'nonzero');
      // 1 for the bounds, 16 for the setup, 5 × 13 for the samples and 4 × 12 for the edges make 130 steps; two of the samples in the square lie on its left side and take 5 steps, the others 1, and its edges 4 × 4.
      expect([
        measured(() => comb.classifyQuad(quad([40, 40, 60, 60]))),
        measured(() => comb.classifyQuad(quad([200, 200, 210, 210]))),
        measured(() => square.classifyQuad(quad([0, 40, 60, 60]))),
      ]).toStrictEqual([
        ['inside', 1040],
        ['outside', 8],
        ['inside', 368],
      ]);
    }),
  );

  it(
    'answers a quad farther than 1e-6 inside every one of a chain of rectangles, or outside one of the paths of any chain, in one step',
    inOperationOf(() => {
      const chain = crossed(50);
      const curved = chain.intersect(roundedRectangle(), 'nonzero');
      expect([
        measured(() => chain.classifyQuad(quad([49.5, 1, 50.5, 99]))),
        measured(() => chain.classifyQuad(quad([60, 1, 70, 99]))),
        measured(() => curved.classifyQuad(quad([60, 1, 70, 99]))),
      ]).toStrictEqual([
        ['inside', 8],
        ['outside', 8],
        ['outside', 8],
      ]);
    }),
  );

  it(
    'keeps only the smaller of two rectangles one of which holds the other, whichever comes first, and answers as with both',
    inOperationOf(() => {
      const [large, small] = [rectanglePath([0, 0, 100, 100], IDENTITY), rectanglePath([40, 40, 42, 42], IDENTITY)];
      const [alone, narrowed, widened] = [
        Clip.NONE.intersect(small, 'nonzero'),
        Clip.NONE.intersect(large, 'nonzero').intersect(small, 'nonzero'),
        Clip.NONE.intersect(small, 'nonzero').intersect(large, 'nonzero'),
      ];
      const flush = quad([40, 40, 41, 41]);
      const answer = measured(() => alone.classifyQuad(flush));
      expect([narrowed, widened].map(clip => [clip.vertices, measured(() => clip.classifyQuad(flush))])).toStrictEqual([
        [4, answer],
        [4, answer],
      ]);
      // The quad crosses the small rectangle alone; with the large one the grid of points over it, 12.5 apart, finds none inside both.
      expect([alone, narrowed, widened].map(clip => clip.classifyQuad(quad([0, 0, 100, 100])))).toStrictEqual(['partial', 'outside', 'outside']);
      // A rectangle that lies in several of the chain replaces them all, and one that crosses the last stays beside it.
      expect([crossed(50).intersect(rectanglePath([49.5, 10, 50.5, 90], IDENTITY), 'nonzero').vertices, crossed(50).vertices]).toStrictEqual([4, 200]);
    }),
  );

  it('runs a test that the processed-bytes budget holds exactly and refuses it one byte short', () => {
    const comb = inOperation(() => Clip.NONE.intersect(manyVertices(12), 'nonzero'));
    const classify = (maxProcessedBytes: number): string =>
      withOperation([], { maxProcessedBytes, maxImageBytes: Number.MAX_SAFE_INTEGER }, () => comb.classifyPoint(50, 50));
    expect(classify(104)).toBe('inside');
    expect(() => classify(103)).toThrow(ResourceLimitError);
    expect(() => classify(103)).toThrow(expect.objectContaining({ reason: 'max-processed-bytes' }));
  });

  it(
    'answers a point inside a rectangle with a second subpath of one point without walking edges',
    inOperationOf(() => {
      const path = new PathBuilder(IDENTITY);
      path.rectangle([0, 0, 100, 100]);
      path.moveTo(50, 50);
      const clip = Clip.NONE.intersect(path, 'nonzero');
      expect(measured(() => clip.classifyPoint(30, 30))).toStrictEqual(['inside', 8]);
    }),
  );

  it(
    'reads no vertex of a subpath of one point in a point or quad test',
    inOperationOf(() => {
      const plain = Clip.NONE.intersect(triangle(), 'nonzero');
      // 1000 subpaths of one point, left open, closed, or followed by another.
      const scattered = triangle();
      for (let index = 0; index < 1000; index++) {
        scattered.moveTo(index % 97, index % 89);
        if (index % 3 === 0) {
          scattered.close();
        }
      }
      const clip = Clip.NONE.intersect(scattered, 'nonzero');
      const [scatteredAnswers, plainAnswers] = [clip, plain].map(tested => [
        measured(() => tested.classifyPoint(50, 20)),
        measured(() => tested.classifyPoint(10, 90)),
        measured(() => tested.classifyQuad(quad([40, 10, 60, 30]))),
        measured(() => tested.classifyQuad(quad([-10, 10, 10, 30]))),
      ]);
      expect([scatteredAnswers, scattered.polygons()]).toStrictEqual([plainAnswers, triangle().polygons()]);
    }),
  );

  it(
    'counts the points of closed subpaths of one point towards the 10,000 vertices past which a clip is not tested',
    inOperationOf(() => {
      // A triangle has 3 vertices, so 9,997 closed subpaths of one point make the limit and 9,998 pass it.
      const clips = [9997, 9998].map(count => {
        const path = triangle();
        for (let index = 0; index < count; index++) {
          path.moveTo(index % 97, index % 89);
          path.close();
        }
        return Clip.NONE.intersect(path, 'nonzero');
      });
      expect(clips.map(clip => [clip.vertices, clip.classifyPoint(50, 20)])).toStrictEqual([
        [10_000, 'inside'],
        [10_001, 'unknown'],
      ]);
    }),
  );

  it(
    'classifies every point and quad outside a clip made only of subpaths of one point, charging one step for each',
    inOperationOf(() => {
      const points = new PathBuilder(IDENTITY);
      points.moveTo(10, 10);
      points.close();
      points.moveTo(50, 50);
      points.moveTo(90, 30);
      points.close();
      const answers = RULES.map(rule => Clip.NONE.intersect(points, rule)).map(clip => [
        measured(() => clip.classifyPoint(10, 10)),
        measured(() => clip.classifyPoint(50, 50)),
        measured(() => clip.classifyPoint(90, 30)),
        measured(() => clip.classifyPoint(50, 30)),
        measured(() => clip.classifyPoint(200, 200)),
        measured(() => clip.classifyQuad(quad([0, 0, 100, 100]))),
        measured(() => clip.classifyQuad(quad([40, 40, 60, 60]))),
        measured(() => clip.classifyQuad(quad([200, 200, 210, 210]))),
      ]);
      const expected = [
        ['outside', 8],
        ['outside', 8],
        ['outside', 8],
        ['outside', 8],
        ['outside', 8],
        ['outside', 8],
        ['outside', 8],
        ['outside', 8],
      ];
      expect(answers).toStrictEqual([expected, expected]);
    }),
  );

  it(
    'keeps a subpath of two points, whose boundary alone is inside, and charges its two edges',
    inOperationOf(() => {
      const line = pathOf([
        [
          [10, 10],
          [90, 50],
        ],
      ]);
      const dot = pathOf([
        [
          [30, 30],
          [30, 30],
        ],
      ]);
      const tests = (rule: 'nonzero' | 'even-odd'): ReadonlyArray<unknown> => {
        const [clip, spot] = [Clip.NONE.intersect(line, rule), Clip.NONE.intersect(dot, rule)];
        return [
          measured(() => clip.classifyPoint(50, 30)),
          measured(() => clip.classifyPoint(10, 10)),
          measured(() => clip.classifyPoint(50, 30 + 5e-7)),
          measured(() => clip.classifyPoint(50, 30 + 2e-6)),
          measured(() => clip.classifyPoint(50, 31)),
          measured(() => clip.classifyQuad(quad([40, 20, 60, 40]))),
          measured(() => clip.classifyQuad(quad([40, 40, 60, 60]))),
          measured(() => spot.classifyPoint(30, 30 + 5e-7)),
          measured(() => spot.classifyPoint(30, 30 + 2e-6)),
        ];
      };
      const expected = [
        ['inside', 24],
        ['inside', 24],
        ['inside', 24],
        ['outside', 24],
        ['outside', 24],
        ['partial', 256],
        ['outside', 288],
        ['inside', 24],
        ['outside', 8],
      ];
      expect(RULES.map(rule => tests(rule))).toStrictEqual([expected, expected]);
    }),
  );

  it(
    'classifies quads against the other subpaths when a subpath of one point has a coordinate that is not finite',
    inOperationOf(() => {
      const path = pathOf([
        [
          [0, 0],
          [100, 0],
          [50, 100],
        ],
        [[Number.NaN, 5]],
      ]);
      const clip = Clip.NONE.intersect(path, 'nonzero');
      expect([
        clip.classifyPoint(50, 20),
        clip.classifyPoint(500, 20),
        clip.classifyQuad(quad([40, 10, 60, 30])),
        clip.classifyQuad(quad([-10, 10, 10, 30])),
        clip.classifyQuad(quad([200, 10, 210, 30])),
      ]).toStrictEqual(['inside', 'outside', 'inside', 'partial', 'outside']);
    }),
  );

  it(
    'finds a point within 1e-6 inside the left side of a clip inside it, whatever shortcuts the clip takes',
    inOperationOf(() => {
      const comb = Clip.NONE.intersect(manyVertices(12), 'nonzero');
      const square = Clip.NONE.intersect(rectanglePath([0, 0, 100, 100], IDENTITY), 'nonzero');
      expect([comb.classifyPoint(5e-7, 50), comb.classifyPoint(-5e-7, 50), square.classifyPoint(5e-7, 50), square.classifyPoint(-5e-7, 50)]).toStrictEqual([
        'inside',
        'inside',
        'inside',
        'inside',
      ]);
    }),
  );

  it(
    'indexes a path of 16 edges or more once, then walks only the edges listed in the band of the point',
    inOperationOf(() => {
      const comb = Clip.NONE.intersect(manyVertices(100), 'nonzero');
      // The first test builds the index, 896 steps, and walks 2 edges; at y 50 the band holds the left and right sides, and at y 0 also the 97 edges of the bottom side.
      expect([
        measured(() => comb.classifyPoint(50, 50)),
        measured(() => comb.classifyPoint(50, 50)),
        measured(() => comb.classifyPoint(50, -1e-7)),
      ]).toStrictEqual([
        ['inside', 7192],
        ['inside', 24],
        ['inside', 800],
      ]);
    }),
  );

  it(
    'tests an axis-aligned quad against the edges listed in the bands its height spans, and any other quad against every edge',
    inOperationOf(() => {
      const comb = Clip.NONE.intersect(manyVertices(100), 'nonzero');
      comb.classifyPoint(50, 50);
      // The skewed quad's edge loop walks all 100 edges, 4 steps each.
      expect([
        measured(() => comb.classifyQuad(quad([40, 40, 60, 60]))),
        measured(() => comb.classifyQuad([40, 40, 61, 41, 60, 60, 39, 59])),
        measured(() => comb.classifyQuad(quad([40, -5, 60, 5]))),
      ]).toStrictEqual([
        ['inside', 800],
        ['inside', 3456],
        ['partial', 1000],
      ]);
    }),
  );

  it(
    'finds the boundary in an axis-aligned quad through edges listed only in the rows above its bottom',
    inOperationOf(() => {
      // A notch from the top side reaches into the quad, whose samples all lie inside the path: only the notch's two edges show the boundary there.
      const notched = Clip.NONE.intersect(
        pathOf([
          [[0, 0], ...Array.from({ length: 90 }, (_, index) => [((index + 1) * 100) / 90, 0] as const), [100, 100], [51, 100], [50.5, 40], [50, 100], [0, 100]],
        ]),
        'nonzero',
      );
      expect([notched.classifyPoint(50, 40), notched.classifyQuad(quad([40, 30, 60, 50]))]).toStrictEqual(['inside', 'partial']);
    }),
  );

  it(
    'keeps an index of edges that each span the whole height to a few bands, and charges the edges a test walks there',
    inOperationOf(() => {
      // 200 teeth 600 high: their 400 edges and the closing edge fit 8 entries per edge only in 7 bands, each holding all 400 teeth edges.
      const saw = new PathBuilder(IDENTITY);
      saw.moveTo(0, 0);
      for (let tooth = 0; tooth < 200; tooth++) {
        saw.lineTo(tooth * 10 + 5, 600);
        saw.lineTo(tooth * 10 + 10, 0);
      }
      saw.close();
      const clip = Clip.NONE.intersect(saw, 'nonzero');
      expect([measured(() => clip.classifyPoint(5, 300)), measured(() => clip.classifyPoint(5, 300))]).toStrictEqual([
        ['inside', 73_744],
        ['inside', 3208],
      ]);
    }),
  );

  it(
    'walks a path of 15 edges whole, and indexes a path of 16 edges at its first test',
    inOperationOf(() => {
      const fifteen = Clip.NONE.intersect(manyVertices(15), 'nonzero');
      const sixteen = Clip.NONE.intersect(manyVertices(16), 'nonzero');
      // 15 edges: 1 step for the path and 15 for the edges, at every test. 16 edges: the first test builds the index, 16 steps for the edges and 124 for the 16 bands holding 46 entries, and reads the 2 edges of the band at y 50.
      expect([
        measured(() => fifteen.classifyPoint(50, 50)),
        measured(() => fifteen.classifyPoint(50, 50)),
        measured(() => sixteen.classifyPoint(50, 50)),
        measured(() => sixteen.classifyPoint(50, 50)),
      ]).toStrictEqual([
        ['inside', 128],
        ['inside', 128],
        ['inside', 1144],
        ['inside', 24],
      ]);
    }),
  );

  it(
    'keeps 8 entries for each edge, and no more, when it indexes edges that each span every band',
    inOperationOf(() => {
      // 16 edges that each span the whole height: 16 bands would hold 256 entries and 8 bands hold 128, exactly 8 for each edge, so the index keeps 8 bands and each test reads all 16 edges.
      // The build is 16 steps for each of the two counts of bands tried, 2 × 128 for the entries, 8 for the bands and 16 for the edges, and the test adds 1 and 16.
      const polygon = Array.from({ length: 16 }, (_, index) => [index * 10, index % 2 === 0 ? 0 : 100] as const);
      const zigzag = Clip.NONE.intersect(pathOf([polygon]), 'nonzero');
      const walked = walkPoint([polygon], 'nonzero', [75, 50]);
      expect([measured(() => zigzag.classifyPoint(75, 50)), measured(() => zigzag.classifyPoint(75, 50))]).toStrictEqual([
        [walked ? 'inside' : 'outside', 2632],
        [walked ? 'inside' : 'outside', 136],
      ]);
    }),
  );

  it(
    'halves the bands of an index whose edges would take one entry more than 8 for each edge',
    inOperationOf(() => {
      // 17 edges whose spans take 137 entries in 17 bands, one more than 8 for each edge, so the index keeps 9 bands holding 77 entries.
      // The build is 17 steps for the edges, 17 for each of the two counts of bands tried, 2 × 77 for the entries and 9 for the bands, and each test adds 1 and the 12 edges listed in the band at y 50.
      const ys = [0, 25, 25, 50, 50, 0, 75, 75, 0, 100, 25, 50, 75, 25, 25, 0, 100];
      const clip = Clip.NONE.intersect(pathOf([ys.map((y, index) => [index * 10, y] as const)]), 'nonzero');
      expect([measured(() => clip.classifyPoint(5, 50)), measured(() => clip.classifyPoint(5, 50))]).toStrictEqual([
        ['outside', 1816],
        ['outside', 104],
      ]);
    }),
  );

  it(
    'counts the bands a quad reads with their entries, and walks every edge when the two together pass the edges of the path',
    inOperationOf(() => {
      // 16 edges in 16 bands: the quad's height, y 14 to 22, spans band 2, which lists 4 edges, and band 3, which lists 11, so it reads 2 bands and 15 entries, 17 in all, one more than the path's 16 edges.
      const ys = [0, 70, 20, 20, 20, 70, 70, 45, 20, 100, 70, 70, 0, 0, 20, 70];
      const clip = Clip.NONE.intersect(pathOf([ys.map((y, index) => [index * 10, y] as const)]), 'nonzero');
      clip.classifyPoint(5, 50);
      // 1 step for the path and 16 for the setup; the samples at x −5 and −2.5 lie outside the bounds, 1 step each, and those at (0, 14) and (0, 22) walk the 4 and 11 edges of their bands, 5 and 12 steps; then 2 for the bands read and 4 for each of the 16 edges make 103 steps.
      expect(measured(() => clip.classifyQuad([-5, 14, 0, 14, 0, 22, -5, 22]))).toStrictEqual(['outside', 824]);
    }),
  );

  it(
    'reads the bands a quad spans for a path of 16 edges, and walks every edge once they hold more entries than the path has edges',
    inOperationOf(() => {
      const comb = Clip.NONE.intersect(manyVertices(16), 'nonzero');
      comb.classifyPoint(50, 50);
      // Band 0 of the 16 holds 15 of the 16 edges, so a quad within it reads 1 band and 15 entries, exactly as many as the path has edges, and is charged those 16 reads and 4 steps for each of the 15 edges: 1 step for the path, 16 for the setup, 5 × 16 for the samples and 76 make 173 steps.
      // A quad in bands 0 and 1 reads 2 bands and 17 entries, one more than the edges, so it is charged the 2 bands and 4 steps for each of the 16 edges: 1 + 16 + (3 × 16 + 2 × 3) for the samples, which in band 1 meet the 2 sides, and 2 + 64 make 137 steps.
      expect([measured(() => comb.classifyQuad(quad([40, 1, 60, 3]))), measured(() => comb.classifyQuad(quad([40, 1, 60, 7])))]).toStrictEqual([
        ['inside', 1384],
        ['inside', 1096],
      ]);
    }),
  );

  it(
    'charges the edges of a path that has a coordinate past 2^1020 once for the index it refuses to build, and indexes a path whose largest coordinate is 2^1020',
    inOperationOf(() => {
      const limit = tall(2 ** 1020);
      const past = tall(2 ** 1021);
      // Past the limit each test walks the 16 edges, 17 steps, and the first adds the 16 steps of the refused build. At the limit the first test builds the index, 156 steps, and the next reads the 15 edges of band 0 for 16 steps.
      expect([
        measured(() => past.classifyPoint(50, 50)),
        measured(() => past.classifyPoint(50, 50)),
        measured(() => limit.classifyPoint(50, 50)),
        measured(() => limit.classifyPoint(50, 50)),
      ]).toStrictEqual([
        ['inside', 264],
        ['inside', 136],
        ['inside', 1248],
        ['inside', 128],
      ]);
    }),
  );

  it(
    'answers as the walk does where rounding decides it, far from the origin',
    inOperationOf(() => {
      // The first edge's nearest point to (0, 0), computed with t = 1, rounds to y 0, so the walk counts the point as on the boundary.
      const spike = pathOf([
        [
          [0, 2 ** 53 + 2],
          [0, 0.5],
          [100, 0.5],
          [100, -1],
          [200, -1],
          [200, 2 ** 53 + 2],
          ...Array.from({ length: 12 }, (_, index) => [190 - index * 10, 2 ** 53 + 2] as const),
        ],
      ]);
      // Every sample of the quad is inside, but the edge from (57068094, 17872283160953706) lies on the line of the quad's left side about 10^16 away, and rounding makes it cross that side.
      const wedge = pathOf([
        [
          [0, 0],
          [1e9, 0],
          [59_433_324, 18_613_013_354_269_476],
          [57_068_094, 17_872_283_160_953_706],
          [0, 1.9e16],
          ...Array.from({ length: 14 }, (_, index) => [0, 1.9e16 - (index + 1) * 1e15] as const),
        ],
      ]);
      const far = [
        21_025_467, 6_584_644_299_059_433, 23_323_221, 7_304_242_716_385_479, 22_383_696.903, 7_304_242_716_385_479, 20_085_942.903, 6_584_644_299_059_433,
      ] as const;
      expect([
        Clip.NONE.intersect(spike, 'nonzero').classifyPoint(0, 0),
        Clip.NONE.intersect(spike, 'nonzero').classifyPoint(0, -0.25),
        Clip.NONE.intersect(wedge, 'nonzero').classifyQuad(far),
      ]).toStrictEqual(['inside', 'outside', 'partial']);
    }),
  );
});

describe('kept clips', () => {
  it(
    'counts each clip and each it was made from once, with the index of a path of 16 edges or more, and gives all of it back',
    inOperationOf(() => {
      const taken: Array<number> = [];
      const kept = new KeptClips({
        reserve: bytes => {
          taken.push(bytes);
        },
        release: bytes => {
          taken.push(-bytes);
        },
      });
      const outer = Clip.NONE.intersect(manyVertices(15), 'nonzero');
      const [inner, other] = [outer.intersect(manyVertices(16), 'nonzero'), outer.intersect(manyVertices(10_001), 'nonzero')];
      for (const clip of [Clip.NONE, inner, outer, inner, other]) {
        kept.keep(clip);
      }
      kept.releaseHeld();
      kept.releaseHeld();
      const [walked, indexed] = [768 + 15 * 32, 768 + 640 + 16 * 72];
      expect(taken).toStrictEqual([indexed, walked, 768, -(indexed + walked + 768), -0]);
    }),
  );
});

describe('clip index margin', () => {
  it(
    'lists an edge in the band of a point that its nearest-point rounding puts on the edge, where the point lies outside the edge span by less than the margin',
    inOperationOf(() => {
      // 23 edges, so the path is indexed, and the largest coordinate 1e10 makes the margin about 5.7e-4 on top of 1e-6.
      // The edge from (100, 1e10) down to (100, 2608695615.2173924) ends 1.4e-6 above the point's y, and a band boundary falls between the two, so the edge is listed in the point's band only when the margin is wider than 1e-6. Rounding puts the nearest point of that edge onto the point, so the walk finds the point on the boundary, while the other edges show it outside.
      const top = 1e10;
      const end = 2_608_695_615.2173924;
      const path = pathOf([
        [
          [100, top],
          [100, end],
          [150, end],
          [150, -50],
          [200, -50],
          [200, top],
          ...Array.from({ length: 17 }, (_, index) => [200 - ((index + 1) * 50) / 9, top] as const),
        ],
      ]);
      const clip = Clip.NONE.intersect(path, 'nonzero');
      expect(clip.classifyPoint(100.00000000000001, 2_608_695_615.217391)).toBe('inside');
    }),
  );

  it(
    'lists an edge in the band of a point within 1e-6 of its end at ordinary coordinates, and finds a point 1.4e-6 from it outside',
    inOperationOf(() => {
      // A spike whose tip is at y 49.9999999, and a sawtooth of 19 edges at x 500 from y 0 to 100: 22 edges, indexed in 6 bands, so a band boundary falls at y 50, between the tip and the points.
      const path = pathOf([
        [
          [40, 0],
          [50, 49.9999999],
          [60, 0],
        ],
        Array.from({ length: 19 }, (_, index) => [500 + index * 10, index % 2 === 0 ? 0 : 100] as const),
      ]);
      const clip = Clip.NONE.intersect(path, 'nonzero');
      expect([clip.classifyPoint(50, 50.0000003), clip.classifyPoint(50, 50.0000013)]).toStrictEqual(['inside', 'outside']);
    }),
  );
});

type Polygon = ReadonlyArray<readonly [number, number]>;

// Adds a polygon to a path as a subpath, left open.
const trace = (path: PathBuilder, [[x, y] = [0, 0], ...rest]: Polygon): void => {
  path.moveTo(x, y);
  for (const [nextX, nextY] of rest) {
    path.lineTo(nextX, nextY);
  }
};

const pathOf = (polygons: ReadonlyArray<Polygon>): PathBuilder => {
  const path = new PathBuilder(IDENTITY);
  for (const polygon of polygons) {
    trace(path, polygon);
  }
  return path;
};

const triangle = (): PathBuilder =>
  pathOf([
    [
      [0, 0],
      [100, 0],
      [50, 100],
    ],
  ]);

const small = fc.integer({ min: -20, max: 20 });
const polygons = fc.array(fc.array(fc.tuple(small, small), { minLength: 1, maxLength: 8 }), { minLength: 1, maxLength: 4 });
const RULES = ['nonzero', 'even-odd'] as const;

// A coordinate with a fraction no integer clip coordinate shares, so that a quad's corners and grid points lie on no clip edge.
const offCoordinate = small.map(value => value + 0.3137);

// Draws a rectangle from opposite corners by re, by lines counter-clockwise, or by lines clockwise back to the first corner and closed.
const draw = (path: PathBuilder, [x0, y0, x1, y1, how]: readonly [number, number, number, number, string]): void => {
  if (how === 're') {
    path.rectangle([x0, y0, x1 - x0, y1 - y0]);
    return;
  }
  const corners =
    how === 'clockwise'
      ? ([
          [x0, y1],
          [x1, y1],
          [x1, y0],
          [x0, y0],
        ] as const)
      : ([
          [x1, y0],
          [x1, y1],
          [x0, y1],
        ] as const);
  path.moveTo(x0, y0);
  for (const [x, y] of corners) {
    path.lineTo(x, y);
  }
  path.close();
};

// The walk over every edge, written out apart from the clip, as the oracle for paths the clip indexes.
type Edge = readonly [readonly [number, number], readonly [number, number]];
const turnOf = (a: readonly [number, number], b: readonly [number, number], p: readonly [number, number]): number =>
  (b[0] - a[0]) * (p[1] - a[1]) - (b[1] - a[1]) * (p[0] - a[0]);
const edgesOfPolygons = (polygons: ReadonlyArray<ReadonlyArray<readonly [number, number]>>): Array<Edge> =>
  polygons.flatMap(polygon => (polygon.length > 1 ? polygon.map((point, index): Edge => [point, polygon[(index + 1) % polygon.length] ?? point]) : []));
const boundsOfPolygons = (polygons: ReadonlyArray<ReadonlyArray<readonly [number, number]>>): readonly [number, number, number, number] => {
  const points = polygons.flat();
  return [
    Math.min(...points.map(([x]) => x)),
    Math.min(...points.map(([, y]) => y)),
    Math.max(...points.map(([x]) => x)),
    Math.max(...points.map(([, y]) => y)),
  ];
};
const walkPoint = (polygons: ReadonlyArray<ReadonlyArray<readonly [number, number]>>, rule: 'nonzero' | 'even-odd', p: readonly [number, number]): boolean => {
  const [left, bottom, right, top] = boundsOfPolygons(polygons);
  if (p[0] < left - 1e-6 || p[0] > right + 1e-6 || p[1] < bottom - 1e-6 || p[1] > top + 1e-6) {
    return false;
  }
  let winding = 0;
  for (const [a, b] of edgesOfPolygons(polygons)) {
    const [dx, dy] = [b[0] - a[0], b[1] - a[1]];
    const length = dx * dx + dy * dy;
    const t = length === 0 ? 0 : Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / length));
    if (Math.hypot(a[0] + t * dx - p[0], a[1] + t * dy - p[1]) <= 1e-6) {
      return true;
    }
    if (a[1] <= p[1]) {
      if (b[1] > p[1] && turnOf(a, b, p) > 0) {
        winding++;
      }
    } else if (b[1] <= p[1] && turnOf(a, b, p) < 0) {
      winding--;
    }
  }
  return rule === 'nonzero' ? winding !== 0 : Math.abs(winding) % 2 === 1;
};
// Whether two segments cross at a point inside both, as the clip's edge loop tests it.
const crossing = ([a, b]: Edge, [c, d]: Edge): boolean => {
  const [d1, d2, d3, d4] = [turnOf(c, d, a), turnOf(c, d, b), turnOf(a, b, c), turnOf(a, b, d)];
  return ((d1 > 0 && d2 < 0) || (d1 < 0 && d2 > 0)) && ((d3 > 0 && d4 < 0) || (d3 < 0 && d4 > 0));
};
// A value moved by `units` units of its last place, about.
const nudge = (value: number, units: number): number => value + units * Math.abs(value) * Number.EPSILON;
const cornersOf = (corners: Quad): Array<readonly [number, number]> => [0, 2, 4, 6].map(at => [corners[at] ?? 0, corners[at + 1] ?? 0] as const);
const walkQuad = (
  polygons: ReadonlyArray<ReadonlyArray<readonly [number, number]>>,
  rule: 'nonzero' | 'even-odd',
  corners: ReadonlyArray<readonly [number, number]>,
): string => {
  const [left, bottom, right, top] = boundsOfPolygons(polygons);
  const [qLeft, qBottom, qRight, qTop] = boundsOfPolygons([corners]);
  if (!(left <= qRight && qLeft <= right && bottom <= qTop && qBottom <= top)) {
    return 'outside';
  }
  const [[x0, y0] = [0, 0], , [x2, y2] = [0, 0]] = corners;
  const samples = [...corners, [(x0 + x2) / 2, (y0 + y2) / 2] as const];
  const inside = samples.filter(sample => walkPoint(polygons, rule, sample)).length;
  if (inside !== 0 && inside !== samples.length) {
    return 'partial';
  }
  const sides = corners.map((corner, index): Edge => [corner, corners[(index + 1) % corners.length] ?? corner]);
  const within = (p: readonly [number, number]): boolean => {
    const signs = corners.map((corner, index) => Math.sign(turnOf(corner, corners[(index + 1) % corners.length] ?? corner, p)));
    return signs.every(sign => sign > 0) || signs.every(sign => sign < 0);
  };
  for (const edge of edgesOfPolygons(polygons)) {
    const [[ax, ay], [bx, by]] = edge;
    if (sides.some(side => crossing(side, edge)) || within(edge[0]) || within([(ax + bx) / 2, (ay + by) / 2])) {
      return 'partial';
    }
  }
  return inside === 0 ? 'outside' : 'inside';
};

describe('properties', () => {
  it('classifies points the same whichever way each subpath is drawn', async () => {
    await fc.assert(
      fc.property(
        polygons,
        fc.tuple(small, small),
        inOperationOf((shape, [x, y]) => {
          const forward = pathOf(shape);
          const backward = pathOf(shape.map(polygon => polygon.toReversed()));
          expect(RULES.map(rule => Clip.NONE.intersect(backward, rule).classifyPoint(x / 2, y / 2))).toStrictEqual(
            RULES.map(rule => Clip.NONE.intersect(forward, rule).classifyPoint(x / 2, y / 2)),
          );
        }),
      ),
    );
  });

  it('classifies points and quads against a rectangle as the intervals they span relate', async () => {
    const span = fc.tuple(fc.integer({ min: -50, max: 50 }), fc.integer({ min: 1, max: 50 }));
    // Points fall on quarters, so each is on the rectangle's boundary or at least 0.25 from it; quads fall on halves, so none touches it.
    const point = fc.tuple(fc.integer({ min: -400, max: 400 }), fc.integer({ min: -400, max: 400 })).map(([x, y]) => [x / 4, y / 4] as const);
    const halves = fc
      .tuple(fc.integer({ min: -110, max: 110 }), fc.integer({ min: 1, max: 100 }))
      .map(([start, length]) => [start + 0.5, start + 0.5 + length] as const);
    await fc.assert(
      fc.property(
        span,
        span,
        point,
        halves,
        halves,
        inOperationOf(([left, width], [bottom, height], [x, y], [qLeft, qRight], [qBottom, qTop]) => {
          const [right, top] = [left + width, bottom + height];
          const clip = Clip.NONE.intersect(rectanglePath([left, bottom, right, top], IDENTITY), 'nonzero');
          const pointInside = left <= x && x <= right && bottom <= y && y <= top;
          const quadInside = left <= qLeft && qRight <= right && bottom <= qBottom && qTop <= top;
          const quadOutside = qRight < left || right < qLeft || qTop < bottom || top < qBottom;
          expect([clip.classifyPoint(x, y), clip.classifyQuad(quad([qLeft, qBottom, qRight, qTop]))]).toStrictEqual([
            pointInside ? 'inside' : 'outside',
            quadInside ? 'inside' : quadOutside ? 'outside' : 'partial',
          ]);
        }),
      ),
    );
  });

  it('answers and charges points and quads the same with and without subpaths of one point', async () => {
    // Subpaths of one point, each inserted before a subpath of the shape, or after the last, and left open or closed.
    const stray = fc.array(fc.tuple(fc.nat(), small, small, fc.boolean()), { maxLength: 6 });
    await fc.assert(
      fc.property(
        polygons,
        stray,
        fc.constantFrom(...RULES),
        fc.array(fc.tuple(small, small, small, small), { minLength: 1, maxLength: 6 }),
        inOperationOf((shape, extra, rule, picks) => {
          const plain = new PathBuilder(IDENTITY);
          const scattered = new PathBuilder(IDENTITY);
          for (const [index, polygon] of [...shape, undefined].entries()) {
            for (const [before, x, y, closed] of extra) {
              if (before % (shape.length + 1) === index) {
                scattered.moveTo(x, y);
                if (closed) {
                  scattered.close();
                }
              }
            }
            if (polygon !== undefined) {
              trace(plain, polygon);
              trace(scattered, polygon);
            }
          }
          const answers = (clip: Clip): ReadonlyArray<unknown> =>
            picks.flatMap(([x, y, width, height]) => [
              measured(() => clip.classifyPoint(x / 2, y / 2)),
              measured(() => clip.classifyQuad(quad([x + 0.3137, y + 0.3137, x + 0.3137 + Math.abs(width) + 1, y + 0.3137 + Math.abs(height) + 1]))),
            ]);
          expect(answers(Clip.NONE.intersect(scattered, rule))).toStrictEqual(answers(Clip.NONE.intersect(plain, rule)));
        }),
      ),
    );
  });

  it('classifies a quad inside one clip path only when every point of a grid over it is inside, and outside only when none is', async () => {
    await fc.assert(
      fc.property(
        polygons,
        fc.constantFrom(...RULES),
        offCoordinate,
        offCoordinate,
        fc.integer({ min: 1, max: 20 }),
        fc.integer({ min: 1, max: 20 }),
        inOperationOf((shape, rule, left, bottom, width, height) => {
          const clip = Clip.NONE.intersect(pathOf(shape), rule);
          const found = clip.classifyQuad(quad([left, bottom, left + width, bottom + height]));
          const grid = Array.from({ length: 81 }, (_, index) =>
            clip.classifyPoint(left + (width * (index % 9)) / 8, bottom + (height * Math.floor(index / 9)) / 8),
          );
          const disagreeing = found === 'partial' ? [] : grid.filter(point => point !== found);
          expect(disagreeing).toStrictEqual([]);
        }),
      ),
    );
  });

  it('answers points and quads against chains of axis-aligned rectangles as the walk over their edges does', async () => {
    // 2^1014 keeps 50 times a coordinate within the magnitude the rectangle test takes and 2^1016 does not, 3e306 makes differences of coordinates overflow, and 1e308 makes coordinates overflow.
    const scale = fc.constantFrom(1, 1e-7, 1e-3, 1e3, 1e150, 2 ** 1014, 2 ** 1016, 3e306, 1e308);
    const corner = fc.integer({ min: -50, max: 50 });
    // Opposite corners, drawn by re, by lines counter-clockwise, or by lines clockwise back to the first corner and closed.
    const rectangle = fc.tuple(corner, corner, corner, corner, fc.constantFrom('re', 'counter-clockwise', 'clockwise'));
    const matrix = fc.constantFrom<Matrix>(IDENTITY, [2, 0, 0, 0.5, 3, -7], [0, 1, -1, 0, 0, 0], [-1, 0, 0, 1, 0, 0], [0.5, 0, 0, -4, 1e-3, 0], TURN_30);
    // A point between opposite corners of a rectangle in page space, at each corner or at a fraction of the way, which takes no difference of coordinates that could overflow, moved by a multiple of 1e-7 to land on either side of 1e-6 from a side.
    const between = fc.oneof({ arbitrary: fc.constantFrom(0, 1), weight: 3 }, { arbitrary: fc.double({ min: -0.5, max: 1.5, noNaN: true }), weight: 1 });
    const step = fc.integer({ min: -12, max: 12 });
    const point = fc.tuple(fc.nat(), between, between, step, step);
    await fc.assert(
      fc.property(
        scale,
        fc.array(rectangle, { minLength: 1, maxLength: 3 }),
        matrix,
        fc.array(point, { minLength: 1, maxLength: 12 }),
        inOperationOf((factor, shapes, ctm, picks) => {
          const rectangles = shapes.map(([x0, y0, x1, y1, how]) => [x0 * factor, y0 * factor, x1 * factor, y1 * factor, how] as const);
          // The rectangle alone, and the same rectangle drawn three times, which is no longer read as a rectangle and so is walked edge by edge, under the even-odd rule, by which three copies of a rectangle drawn the same way fill what one does.
          let [plain, walked] = [Clip.NONE, Clip.NONE];
          for (const box of rectangles) {
            const alone = new PathBuilder(ctm);
            draw(alone, box);
            const thrice = new PathBuilder(ctm);
            draw(thrice, box);
            draw(thrice, box);
            draw(thrice, box);
            [plain, walked] = [plain.intersect(alone, 'nonzero'), walked.intersect(thrice, 'even-odd')];
          }
          const points = picks.map(([which, u, v, stepX, stepY]) => {
            const [x0, y0, x1, y1] = rectangles[which % rectangles.length] ?? [0, 0, 0, 0];
            const [[ax, ay], [bx, by]] = [transformPoint(ctm, x0, y0), transformPoint(ctm, x1, y1)];
            return [(1 - u) * ax + u * bx + stepX * 1e-7, (1 - v) * ay + v * by + stepY * 1e-7] as const;
          });
          const quads = points.map(([x, y], index) => {
            const [otherX, otherY] = points[(index + 1) % points.length] ?? [x, y];
            return quad([Math.min(x, otherX), Math.min(y, otherY), Math.max(x, otherX), Math.max(y, otherY)]);
          });
          const answers = (clip: Clip): ReadonlyArray<unknown> => [
            ...points.map(([x, y]) => clip.classifyPoint(x, y)),
            ...quads.map(corners => clip.classifyQuad(corners)),
          ];
          expect(answers(plain)).toStrictEqual(answers(walked));
        }),
      ),
      // A rectangle from y −1.5e308 to 1.5e308, where the difference between a point high inside it and its lower side overflows.
      { examples: [[3e306, [[0, -50, 1, 50, 'counter-clockwise']], IDENTITY, [[0, 0.5, 0.85, 0, 0]]]] },
    );
  });
  it('answers points and quads against a path it indexes as the walk over every edge does', async () => {
    // Paths of 16 to 120 edges: stars and jittered circles, two subpaths, or points scattered at random, at scales and offsets where rounding near edges is large.
    const offset = fc.constantFrom(0, 1e8, 2 ** 40, 1e15, -(2 ** 52));
    const scale = fc.constantFrom(1, 1e-3, 1e3, 1e6);
    const shape = fc.oneof(
      fc.tuple(fc.integer({ min: 16, max: 120 }), fc.integer({ min: 1, max: 400 }), fc.boolean()).map(([count, radius, star]) => [
        Array.from({ length: count }, (_, index) => {
          const reach = star && index % 2 === 1 ? radius / 3 : radius;
          return [reach * Math.cos((2 * Math.PI * index) / count), reach * Math.sin((2 * Math.PI * index) / count)] as const;
        }),
      ]),
      fc.array(fc.tuple(fc.integer({ min: -50, max: 50 }), fc.integer({ min: -50, max: 50 })), { minLength: 16, maxLength: 60 }).map(points => [points]),
      fc
        .tuple(fc.integer({ min: 8, max: 60 }), fc.integer({ min: 20, max: 300 }))
        .map(([count, radius]) => [
          Array.from(
            { length: count },
            (_, index) => [radius * Math.cos((2 * Math.PI * index) / count), radius * Math.sin((2 * Math.PI * index) / count)] as const,
          ),
          Array.from(
            { length: count },
            (_, index) => [(radius / 2) * Math.cos((-2 * Math.PI * index) / count), (radius / 2) * Math.sin((-2 * Math.PI * index) / count)] as const,
          ),
        ]),
    );
    // A point at a vertex, moved by a few units in the last place, by about 1e-6, or a fraction of the way to another vertex.
    const pick = fc.tuple(
      fc.nat(),
      fc.nat(),
      fc.integer({ min: -3, max: 3 }),
      fc.constantFrom(0, 0, 1e-6, -1e-6, 2e-6, -2e-6),
      fc.double({ min: -0.2, max: 1.2, noNaN: true }),
    );
    await fc.assert(
      fc.property(
        shape,
        offset,
        offset,
        scale,
        fc.constantFrom(...RULES),
        fc.array(pick, { minLength: 4, maxLength: 24 }),
        inOperationOf((polygons, dx, dy, factor, rule, picks) => {
          const path = pathOf(polygons.map(polygon => polygon.map(([x, y]) => [dx + x * factor, dy + y * factor] as const)));
          const placed = path.polygons();
          const vertices = placed.flat();
          const clip = Clip.NONE.intersect(path, rule);
          const points = picks.map(([first, second, units, step, fraction]) => {
            const [ax, ay] = vertices[first % vertices.length] ?? [0, 0];
            const [bx, by] = vertices[second % vertices.length] ?? [0, 0];
            return [nudge(ax + (bx - ax) * fraction + step, units), nudge(ay + (by - ay) * fraction + step, -units)] as const;
          });
          const boxes = points.map(([x, y], index) => {
            const [otherX, otherY] = points[(index + 1) % points.length] ?? [x, y];
            return [Math.min(x, otherX), Math.min(y, otherY), Math.max(x, otherX), Math.max(y, otherY)] as const;
          });
          // Boxes about vertices, a few bands high, which hold a vertex of a concave corner with every sample on one side.
          const [, low, , high] = boundsOfPolygons(placed);
          const around = picks.map(([first, , , , fraction]) => {
            const [x, y] = vertices[first % vertices.length] ?? [0, 0];
            const half = (high - low) * (0.02 + Math.abs(fraction) / 8);
            return [x - half, y - half, x + half, y + half] as const;
          });
          const quads = [...boxes, ...around].map(([left, bottom, right, top], index): Quad =>
            index % 3 === 2 ? [left, bottom, right, bottom + (top - bottom) / 8, right, top, left, top] : quad([left, bottom, right, top]),
          );
          expect([...points.map(([x, y]) => clip.classifyPoint(x, y)), ...quads.map(corners => clip.classifyQuad(corners))]).toStrictEqual([
            ...points.map(point => (walkPoint(placed, rule, point) ? 'inside' : 'outside')),
            ...quads.map(corners => walkQuad(placed, rule, cornersOf(corners))),
          ]);
        }),
      ),
    );
  });
});
