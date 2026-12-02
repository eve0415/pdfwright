import type { Quad } from './clip.ts';
import type { Matrix } from './matrix.ts';

import fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { currentMeter, withOperation } from '../document/operation.ts';
import { ResourceLimitError } from '../error/resourceLimitError.ts';
import { inOperationOf } from '../testing/inOperation.ts';

import { Clip, rectanglePath } from './clip.ts';
import { IDENTITY, transformPoint } from './matrix.ts';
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

// Rectangles 0…100, 1…99 and so on, each inside the one before, intersected in that order.
const nested = (count: number): Clip =>
  Array.from({ length: count }, (_, index) => index).reduce(
    (clip, index) => clip.intersect(rectanglePath([index, index, 100 - index, 100 - index], IDENTITY), 'nonzero'),
    Clip.NONE,
  );

const TURN_30: Matrix = [Math.cos(Math.PI / 6), Math.sin(Math.PI / 6), -Math.sin(Math.PI / 6), Math.cos(Math.PI / 6), 0, 0];

describe('clip work', () => {
  it(
    'charges a point test 4 bytes for each path it visits and each edge it walks',
    inOperationOf(() => {
      const comb = Clip.NONE.intersect(manyVertices(100), 'nonzero');
      // Inside the bounds, the test walks all 100 edges, also for a point within 1e-6 of one; outside the bounds it stops there.
      expect([
        measured(() => comb.classifyPoint(50, 50)),
        measured(() => comb.classifyPoint(50, -1e-7)),
        measured(() => comb.classifyPoint(150, 50)),
      ]).toStrictEqual([
        ['inside', 404],
        ['inside', 404],
        ['outside', 4],
      ]);
    }),
  );

  it(
    'answers a point farther than 1e-6 inside an axis-aligned rectangle, or a chain of them, without walking edges',
    inOperationOf(() => {
      const square = Clip.NONE.intersect(rectanglePath([0, 0, 100, 100], IDENTITY), 'nonzero');
      const quarterTurn = Clip.NONE.intersect(rectanglePath([0, 0, 100, 100], [0, 1, -1, 0, 0, 0]), 'nonzero');
      const turned = Clip.NONE.intersect(rectanglePath([0, 0, 100, 100], TURN_30), 'nonzero');
      const chain = nested(50);
      expect([
        measured(() => square.classifyPoint(50, 50)),
        measured(() => quarterTurn.classifyPoint(-50, 50)),
        measured(() => chain.classifyPoint(50, 50)),
        measured(() => chain.classifyPoint(60, 50)),
        // A rectangle turned 30° is walked edge by edge.
        measured(() => turned.classifyPoint(0, 50)),
      ]).toStrictEqual([
        ['inside', 4],
        ['inside', 4],
        ['inside', 4],
        ['outside', 4],
        ['inside', 20],
      ]);
    }),
  );

  it(
    'walks the edges of a rectangle for a point within 1e-6 of its sides, where a corner counts only within 1e-6 of the corner point',
    inOperationOf(() => {
      const square = Clip.NONE.intersect(rectanglePath([0, 0, 100, 100], IDENTITY), 'nonzero');
      const chain = nested(50);
      expect([
        measured(() => square.classifyPoint(100 + 5e-7, 50)),
        measured(() => square.classifyPoint(100 + 5e-7, 100 + 5e-7)),
        measured(() => square.classifyPoint(100 + 9e-7, 100 + 9e-7)),
        // Next to the innermost rectangle, 49…51, the chain walks that rectangle's 4 edges and answers each of the other 49 from its bounds.
        measured(() => chain.classifyPoint(51 + 5e-7, 50)),
      ]).toStrictEqual([
        ['inside', 20],
        ['inside', 20],
        ['outside', 20],
        ['inside', 216],
      ]);
    }),
  );

  it(
    'charges a quad test for the setup, the five samples and four times the edges of each path whose bounds it meets',
    inOperationOf(() => {
      const comb = Clip.NONE.intersect(manyVertices(100), 'nonzero');
      const square = Clip.NONE.intersect(rectanglePath([0, 0, 100, 100], IDENTITY), 'nonzero');
      // 1 for the bounds, 16 for the setup, 5 × 101 for the samples and 4 × 100 for the edges make 922 steps; the square's samples take 1 step each and its edges 4 × 4.
      expect([
        measured(() => comb.classifyQuad(quad([40, 40, 60, 60]))),
        measured(() => comb.classifyQuad(quad([200, 200, 210, 210]))),
        measured(() => square.classifyQuad(quad([40, 40, 60, 60]))),
      ]).toStrictEqual([
        ['inside', 3688],
        ['outside', 4],
        ['inside', 152],
      ]);
    }),
  );

  it('runs a test that the processed-bytes budget holds exactly and refuses it one byte short', () => {
    const comb = Clip.NONE.intersect(manyVertices(100), 'nonzero');
    const classify = (maxProcessedBytes: number): string =>
      withOperation([], { maxProcessedBytes, maxImageBytes: Number.MAX_SAFE_INTEGER }, () => comb.classifyPoint(50, 50));
    expect(classify(404)).toBe('inside');
    expect(() => classify(403)).toThrow(ResourceLimitError);
    expect(() => classify(403)).toThrow(expect.objectContaining({ reason: 'max-processed-bytes' }));
  });

  it(
    'counts no edge for a subpath of one point',
    inOperationOf(() => {
      // A rectangle with a second subpath of one point is no longer read as a rectangle, so a point test walks its 4 edges.
      const path = new PathBuilder(IDENTITY);
      path.rectangle([0, 0, 100, 100]);
      path.moveTo(50, 50);
      expect(measured(() => Clip.NONE.intersect(path, 'nonzero').classifyPoint(30, 30))).toStrictEqual(['inside', 20]);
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
});

type Polygon = ReadonlyArray<readonly [number, number]>;

const pathOf = (polygons: ReadonlyArray<Polygon>): PathBuilder => {
  const path = new PathBuilder(IDENTITY);
  for (const [[x, y] = [0, 0], ...rest] of polygons) {
    path.moveTo(x, y);
    for (const [nextX, nextY] of rest) {
      path.lineTo(nextX, nextY);
    }
  }
  return path;
};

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

describe('properties', () => {
  it(
    'classifies points the same whichever way each subpath is drawn',
    inOperationOf(() => {
      fc.assert(
        fc.property(polygons, fc.tuple(small, small), (shape, [x, y]) => {
          const forward = pathOf(shape);
          const backward = pathOf(shape.map(polygon => polygon.toReversed()));
          expect(RULES.map(rule => Clip.NONE.intersect(backward, rule).classifyPoint(x / 2, y / 2))).toStrictEqual(
            RULES.map(rule => Clip.NONE.intersect(forward, rule).classifyPoint(x / 2, y / 2)),
          );
        }),
      );
    }),
  );

  it(
    'classifies points and quads against a rectangle as the intervals they span relate',
    inOperationOf(() => {
      const span = fc.tuple(fc.integer({ min: -50, max: 50 }), fc.integer({ min: 1, max: 50 }));
      // Points fall on quarters, so each is on the rectangle's boundary or at least 0.25 from it; quads fall on halves, so none touches it.
      const point = fc.tuple(fc.integer({ min: -400, max: 400 }), fc.integer({ min: -400, max: 400 })).map(([x, y]) => [x / 4, y / 4] as const);
      const halves = fc
        .tuple(fc.integer({ min: -110, max: 110 }), fc.integer({ min: 1, max: 100 }))
        .map(([start, length]) => [start + 0.5, start + 0.5 + length] as const);
      fc.assert(
        fc.property(span, span, point, halves, halves, ([left, width], [bottom, height], [x, y], [qLeft, qRight], [qBottom, qTop]) => {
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
      );
    }),
  );

  it(
    'classifies a quad inside one clip path only when every point of a grid over it is inside, and outside only when none is',
    inOperationOf(() => {
      fc.assert(
        fc.property(
          polygons,
          fc.constantFrom(...RULES),
          offCoordinate,
          offCoordinate,
          fc.integer({ min: 1, max: 20 }),
          fc.integer({ min: 1, max: 20 }),
          (shape, rule, left, bottom, width, height) => {
            const clip = Clip.NONE.intersect(pathOf(shape), rule);
            const found = clip.classifyQuad(quad([left, bottom, left + width, bottom + height]));
            const grid = Array.from({ length: 81 }, (_, index) =>
              clip.classifyPoint(left + (width * (index % 9)) / 8, bottom + (height * Math.floor(index / 9)) / 8),
            );
            const disagreeing = found === 'partial' ? [] : grid.filter(point => point !== found);
            expect(disagreeing).toStrictEqual([]);
          },
        ),
      );
    }),
  );

  it(
    'answers points and quads against chains of axis-aligned rectangles as the walk over their edges does',
    inOperationOf(() => {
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
      fc.assert(
        fc.property(
          scale,
          fc.array(rectangle, { minLength: 1, maxLength: 3 }),
          matrix,
          fc.array(point, { minLength: 1, maxLength: 12 }),
          (factor, shapes, ctm, picks) => {
            const rectangles = shapes.map(([x0, y0, x1, y1, how]) => [x0 * factor, y0 * factor, x1 * factor, y1 * factor, how] as const);
            // The rectangle alone, and the same rectangle with a second subpath of one point at its first corner, which adds no edge and leaves its bounds as they are but is walked edge by edge, under the even-odd rule, by which a rectangle is filled the same.
            let [plain, walked] = [Clip.NONE, Clip.NONE];
            for (const box of rectangles) {
              const alone = new PathBuilder(ctm);
              draw(alone, box);
              const decoy = new PathBuilder(ctm);
              draw(decoy, box);
              decoy.moveTo(box[0], box[1]);
              [plain, walked] = [plain.intersect(alone, 'nonzero'), walked.intersect(decoy, 'even-odd')];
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
          },
        ),
        // A rectangle from y −1.5e308 to 1.5e308, where the difference between a point high inside it and its lower side overflows.
        { examples: [[3e306, [[0, -50, 1, 50, 'counter-clockwise']], IDENTITY, [[0, 0.5, 0.85, 0, 0]]]] },
      );
    }),
  );
});
