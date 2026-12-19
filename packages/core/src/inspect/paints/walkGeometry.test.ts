import type { Matrix } from '../../content/matrix.ts';
import type { TestObject } from '../../testing/pdfBuilder.ts';
import type { TestPage } from '../../testing/textPdf.ts';
import type { GeometryPaint, PaintLine, PaintPath, WalkGeometryOptions } from './walkGeometry.ts';
import type { PagePaint, PaintWalk, WalkPaintsOptions } from './walkPaints.ts';

import fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { IDENTITY, multiply, transformPoint } from '../../content/matrix.ts';
import { loadDocument } from '../../document/loadDocument.ts';
import { InvalidArgumentError } from '../../error/invalidArgumentError.ts';
import { ResourceLimitError } from '../../error/resourceLimitError.ts';
import { streamBody } from '../../testing/pdfBuilder.ts';
import { textPdfBytes } from '../../testing/textPdf.ts';

import { walkGeometry } from './walkGeometry.ts';
import { walkPaints } from './walkPaints.ts';

interface Walked {
  readonly paints: ReadonlyArray<GeometryPaint>;
  readonly walk: PaintWalk;
}

const bytesOf = (page: TestPage, objects: ReadonlyArray<TestObject> = [], catalog = ''): Uint8Array => textPdfBytes({ pages: [page], objects, catalog });

const walked = (bytes: Uint8Array, options: WalkGeometryOptions = {}): Walked => {
  const paints: Array<GeometryPaint> = [];
  const walk = walkGeometry(
    loadDocument(bytes),
    0,
    paint => {
      paints.push(paint);
      return undefined;
    },
    options,
  );
  return { paints, walk };
};

const geometryOf = (page: TestPage, objects: ReadonlyArray<TestObject> = []): ReadonlyArray<unknown> =>
  walked(bytesOf(page, objects)).paints.map(({ operation, path, line }) => ({ operation, path, line }));

// The matrix x' = 300 - 2y, y' = 2x + 100: rotated, scaled and translated, so that swapping x and y, a sign or the translation gives other numbers.
const CTM = '0 2 -2 0 300 100 cm ';
const DEFAULT_LINE: PaintLine = { width: 1, cap: 'butt', join: 'miter', miterLimit: 10, dash: [], dashPhase: 0 };
// The triangle 10 10, 20 10, 20 20 under CTM.
const TRIANGLE = '10 10 m 20 10 l 20 20 l';
const TRIANGLE_POINTS = [280, 120, 280, 140, 260, 140];

// Each path construction and painting operator, with its paints under CTM.
const OPERATORS: ReadonlyArray<readonly [string, string, ReadonlyArray<unknown>]> = [
  [
    'm, l and c, stroked open',
    '10 20 m 30 40 l 50 60 70 80 90 100 c S',
    [{ operation: 'stroke', path: { segments: 'mlc', points: [260, 120, 220, 160, 180, 200, 140, 240, 100, 280], rule: 'nonzero' }, line: DEFAULT_LINE }],
  ],
  // Table 59: v takes the current point as its first control point, here 10 10, which neither of its operands is.
  [
    'v',
    '10 10 m 20 30 40 50 v f',
    [{ operation: 'fill', path: { segments: 'mc', points: [280, 120, 280, 120, 240, 140, 200, 180], rule: 'nonzero' }, line: undefined }],
  ],
  // Table 59: y takes its end point as its second control point, here 40 50, which neither the current point nor its first operand is.
  [
    'y',
    '10 10 m 20 30 40 50 y f',
    [{ operation: 'fill', path: { segments: 'mc', points: [280, 120, 240, 140, 200, 180, 200, 180], rule: 'nonzero' }, line: undefined }],
  ],
  [
    're',
    '10 20 30 40 re f',
    [{ operation: 'fill', path: { segments: 'mlllh', points: [260, 120, 260, 180, 180, 180, 180, 120], rule: 'nonzero' }, line: undefined }],
  ],
  ['h', `${TRIANGLE} h f`, [{ operation: 'fill', path: { segments: 'mllh', points: TRIANGLE_POINTS, rule: 'nonzero' }, line: undefined }]],
  ['f*', `${TRIANGLE} f*`, [{ operation: 'fill', path: { segments: 'mll', points: TRIANGLE_POINTS, rule: 'even-odd' }, line: undefined }]],
  ['s', `${TRIANGLE} s`, [{ operation: 'stroke', path: { segments: 'mllh', points: TRIANGLE_POINTS, rule: 'nonzero' }, line: DEFAULT_LINE }]],
  [
    'b',
    `${TRIANGLE} b`,
    [
      { operation: 'fill', path: { segments: 'mllh', points: TRIANGLE_POINTS, rule: 'nonzero' }, line: undefined },
      { operation: 'stroke', path: { segments: 'mllh', points: TRIANGLE_POINTS, rule: 'nonzero' }, line: DEFAULT_LINE },
    ],
  ],
  [
    'b*',
    `${TRIANGLE} b*`,
    [
      { operation: 'fill', path: { segments: 'mllh', points: TRIANGLE_POINTS, rule: 'even-odd' }, line: undefined },
      { operation: 'stroke', path: { segments: 'mllh', points: TRIANGLE_POINTS, rule: 'even-odd' }, line: DEFAULT_LINE },
    ],
  ],
  [
    'B*',
    `${TRIANGLE} B*`,
    [
      { operation: 'fill', path: { segments: 'mll', points: TRIANGLE_POINTS, rule: 'even-odd' }, line: undefined },
      { operation: 'stroke', path: { segments: 'mll', points: TRIANGLE_POINTS, rule: 'even-odd' }, line: DEFAULT_LINE },
    ],
  ],
];

describe('paths', () => {
  it.each(OPERATORS)('gives the path of %s in page space', (_name, content, expected) => {
    expect(geometryOf({ content: `${CTM}${content}` })).toStrictEqual(expected);
  });

  it.each(OPERATORS)('gives the path of %s in a form whose Matrix is CTM in page space', (_name, content, expected) => {
    const objects = [{ number: 100, body: streamBody('/Type/XObject/Subtype/Form/BBox[-1000 -1000 1000 1000]/Matrix[0 2 -2 0 300 100]', content) }];
    expect(geometryOf({ content: '/F Do', resources: '/XObject<</F 100 0 R>>' }, objects)).toStrictEqual(expected);
  });

  it("maps a form's path through its Matrix and the matrix that draws it", () => {
    // 8.10.1: the form's Matrix [2 0 0 3 10 20] is concatenated with CTM, giving [0 4 -6 0 260 120].
    const objects = [{ number: 100, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 100 100]/Matrix[2 0 0 3 10 20]', '1 1 m 4 5 l S') }];
    expect(geometryOf({ content: `${CTM}/F Do`, resources: '/XObject<</F 100 0 R>>' }, objects)).toStrictEqual([
      { operation: 'stroke', path: { segments: 'ml', points: [254, 124, 230, 136], rule: 'nonzero' }, line: DEFAULT_LINE },
    ]);
  });

  it('gives the fill and the stroke of B one path object, fill first', () => {
    const { paints } = walked(bytesOf({ content: `${CTM}${TRIANGLE} B` }));
    expect(paints.map(({ operation }) => operation)).toStrictEqual(['fill', 'stroke']);
    expect(paints[0]?.path).toBe(paints[1]?.path);
    expect(paints[0]?.path).toStrictEqual({ segments: 'mll', points: TRIANGLE_POINTS, rule: 'nonzero' });
  });

  it('gives two paths of the same points two objects', () => {
    const { paints } = walked(bytesOf({ content: `${CTM}${TRIANGLE} f ${TRIANGLE} f` }));
    expect(paints[0]?.path).toStrictEqual(paints[1]?.path);
    expect(paints[0]?.path).not.toBe(paints[1]?.path);
  });

  it('gives a hidden paint its path, and no path to text, images or shadings', () => {
    const resources =
      '/Properties<</Off 100 0 R>>/Font<</F1<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>>>/XObject<</I 101 0 R>>/Shading<</Sh<</ShadingType 2/ColorSpace/DeviceGray/Coords[0 0 1 0]/Function<</FunctionType 2/Domain[0 1]/N 1>>>>>>';
    const objects = [
      { number: 100, body: '<</Type/OCG/Name(Off)>>' },
      { number: 101, body: streamBody('/Type/XObject/Subtype/Image/Width 1/Height 1/ColorSpace/DeviceGray/BitsPerComponent 8', '\u0080') },
    ];
    const content = `/OC /Off BDC ${TRIANGLE} f EMC BT /F1 12 Tf (A) Tj ET /I Do /Sh sh`;
    const { paints } = walked(bytesOf({ content: `${CTM}${content}`, resources }, objects, '/OCProperties<</OCGs[100 0 R]/D<</OFF[100 0 R]>>>>'));
    expect(paints.map(paint => ({ operation: paint.operation, mark: paint.mark, path: paint.path, line: paint.line }))).toStrictEqual([
      { operation: 'fill', mark: 'none', path: { segments: 'mll', points: TRIANGLE_POINTS, rule: 'nonzero' }, line: undefined },
      { operation: 'text-fill', mark: 'colour', path: undefined, line: undefined },
      { operation: 'image', mark: 'unknown', path: undefined, line: undefined },
      { operation: 'shading', mark: 'unknown', path: undefined, line: undefined },
    ]);
  });

  it('gives no path, and no warning, to a painting operator with no current path', () => {
    const { paints, walk } = walked(bytesOf({ content: `S f f* B 0 0 m n 2 w S` }));
    expect([paints.map(({ operation, path, line }) => ({ operation, path, line })), walk.complete, walk.warnings]).toStrictEqual([
      [
        { operation: 'stroke', path: undefined, line: DEFAULT_LINE },
        { operation: 'fill', path: undefined, line: undefined },
        { operation: 'fill', path: undefined, line: undefined },
        { operation: 'fill', path: undefined, line: undefined },
        { operation: 'stroke', path: undefined, line: DEFAULT_LINE },
        { operation: 'stroke', path: undefined, line: { ...DEFAULT_LINE, width: 2 } },
      ],
      true,
      [],
    ]);
  });

  it('gives frozen paths and lines', () => {
    const [paint] = walked(bytesOf({ content: `[2 1] 0 d ${TRIANGLE} S` })).paints;
    expect([
      Object.isFrozen(paint?.path),
      Object.isFrozen(paint?.path?.points),
      Object.isFrozen(paint?.line),
      Object.isFrozen(paint?.line?.dash),
    ]).toStrictEqual([true, true, true, true]);
  });
});

describe('line style', () => {
  const STROKE = '0 0 m 10 0 l S';

  it('reads the line parameters w, J, j, M and d set, and a graphics state parameter dictionary', () => {
    const resources = '/ExtGState<</G<</LW 4/LC 2/LJ 1/ML 3/D[[2 5]1]>>>>';
    expect(
      geometryOf({ content: `${STROKE} q 2.5 w 1 J 2 j 7 M [3 1.5] 0.5 d ${STROKE} Q /G gs ${STROKE} 0 0 m 10 0 l f`, resources }).map(
        paint => typeof paint === 'object' && paint !== null && 'line' in paint && paint.line,
      ),
    ).toStrictEqual([
      DEFAULT_LINE,
      { width: 2.5, cap: 'round', join: 'bevel', miterLimit: 7, dash: [3, 1.5], dashPhase: 0.5 },
      { width: 4, cap: 'projecting-square', join: 'round', miterLimit: 3, dash: [2, 5], dashPhase: 1 },
      undefined,
    ]);
  });

  it('reads an empty dash array as a solid line', () => {
    const lines = walked(bytesOf({ content: `[4 2] 1 d ${STROKE} [] 0 d ${STROKE}` })).paints.map(({ line }) => line);
    expect(lines).toStrictEqual([
      { ...DEFAULT_LINE, dash: [4, 2], dashPhase: 1 },
      { ...DEFAULT_LINE, dash: [], dashPhase: 0 },
    ]);
  });

  it('gives the strokes under one dash array one dash object, whatever else of the line changes', () => {
    const lines = walked(bytesOf({ content: `[3 1 2] 0.5 d ${STROKE} 2 w ${STROKE}` })).paints.map(({ line }) => line);
    expect(lines.map(line => line?.width)).toStrictEqual([1, 2]);
    expect(lines[0]?.dash).toBe(lines[1]?.dash);
    expect(lines[0]?.dash).toStrictEqual([3, 1, 2]);
  });

  it('gives a glyph stroke its line and no path', () => {
    const resources = '/Font<</F1<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>>>';
    expect(geometryOf({ content: '0.5 w 1 j BT /F1 12 Tf 2 Tr 10 10 Td (A) Tj ET', resources })).toStrictEqual([
      { operation: 'text-fill', path: undefined, line: undefined },
      { operation: 'text-stroke', path: undefined, line: { ...DEFAULT_LINE, width: 0.5, join: 'round' } },
    ]);
  });
});

// `count` cm operators of 2,000,000,000: 33 make a finite matrix of about 8.6e306, 34 an infinite one (ISO 32000-1:2008, 8.3.4).
const overflowing = (count: number): string => '2000000000 0 0 2000000000 0 0 cm '.repeat(count);

// Each warning's code, and what its detail says the paint is reported without.
const warned = (walk: PaintWalk): ReadonlyArray<readonly [string, string | undefined]> =>
  walk.warnings.map(({ code, detail }) => [code, /reported without its (?<field>\w+)/u.exec(detail)?.groups?.['field']]);

describe('points that are not finite', () => {
  it('gives no path for a matrix that is not finite, with the warning of its transform', () => {
    const { paints, walk } = walked(bytesOf({ content: `${overflowing(40)}${TRIANGLE} f` }));
    expect([paints.map(({ transform, path }) => ({ transform, path })), walk.complete, warned(walk)]).toStrictEqual([
      [{ transform: undefined, path: undefined }],
      false,
      [['bad-operands', 'transform']],
    ]);
  });

  it('gives no path where a finite matrix takes a point past the finite numbers, and a path where it does not', () => {
    const near = walked(bytesOf({ content: `${overflowing(33)}0 0 m 0.1 0 l S` }));
    const far = walked(bytesOf({ content: `${overflowing(33)}0 0 m 1000 0 l S` }));
    expect([
      [near.paints.map(({ path }) => path), near.walk.complete, warned(near.walk)],
      [far.paints.map(({ path }) => path), far.walk.complete, warned(far.walk)],
    ]).toStrictEqual([
      [[{ segments: 'ml', points: [0, 0, 8.589934592000001e305, 0], rule: 'nonzero' }], true, []],
      [[undefined], false, [['bad-operands', 'path']]],
    ]);
  });
});

// A form whose path has 5 points, drawn `draws` times.
const formDrawn = (draws: number): Uint8Array =>
  bytesOf({ content: '/F Do '.repeat(draws), resources: '/XObject<</F 100 0 R>>' }, [
    { number: 100, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 10 10]', '0 0 m 1 0 l 1 1 l 0 1 l 0 0 l f') },
  ]);

// One path of 4 × `rectangles` points, and a move after them where `extra` is set.
const longPath = (rectangles: number, extra: boolean): Uint8Array => bytesOf({ content: `${'0 0 1 1 re '.repeat(rectangles)}${extra ? '0 0 m ' : ''}f` });

describe('maxPathPoints', () => {
  it("counts a form's path at each draw", () => {
    const passed = walked(formDrawn(1000), { maxPathPoints: 5000 });
    expect([passed.walk.paints, passed.paints.every(({ path }) => path?.points.length === 10)]).toStrictEqual([1000, true]);
    expect(() => walked(formDrawn(1000), { maxPathPoints: 4999 })).toThrow(expect.objectContaining({ reason: 'max-path-points' }));
    expect(() => walked(formDrawn(1000), { maxPathPoints: 4999 })).toThrow(ResourceLimitError);
  });

  it('counts the path a fill and stroke share once', () => {
    const shared = bytesOf({ content: '0 0 m 1 0 l 1 1 l 0 1 l 0 0 l B' });
    expect(walked(shared, { maxPathPoints: 5 }).walk.paints).toBe(2);
    expect(() => walked(shared, { maxPathPoints: 4 })).toThrow(expect.objectContaining({ reason: 'max-path-points' }));
    expect(() => walked(shared, { maxPathPoints: 4 })).toThrow(ResourceLimitError);
  });

  it('takes 0, which walks a page without a path and refuses any path', () => {
    const resources = '/Font<</F1<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>>>';
    const text = walked(bytesOf({ content: 'BT /F1 12 Tf (A) Tj ET', resources }), { maxPathPoints: 0 });
    expect([text.paints.map(({ operation }) => operation), text.walk.complete]).toStrictEqual([['text-fill'], true]);
    expect(() => walked(bytesOf({ content: `${TRIANGLE} f` }), { maxPathPoints: 0 })).toThrow(expect.objectContaining({ reason: 'max-path-points' }));
    expect(() => walked(bytesOf({ content: `${TRIANGLE} f` }), { maxPathPoints: 0 })).toThrow(ResourceLimitError);
  });

  it('keeps the bound of 1,048,576 points on one path, whatever maxPathPoints is', () => {
    const atBound = walked(longPath(262_144, false), { maxPathPoints: 2_000_000 });
    expect(atBound.paints.map(({ path }) => path?.points.length)).toStrictEqual([2_097_152]);
    expect(() => walked(longPath(262_144, true), { maxPathPoints: 2_000_000 })).toThrow(expect.objectContaining({ reason: 'path-points' }));
    expect(() => walked(longPath(262_144, true), { maxPathPoints: 2_000_000 })).toThrow(ResourceLimitError);
  });
});

describe('clipping paths', () => {
  it('keeps no points of the clipping paths a page and the form it draws keep at once', () => {
    // Each clip holds 65,536 points, 1 MiB as 16-byte points, and 81,920 verbs.
    const clip = `${'0 0 1 1 re '.repeat(16_384)}W n `;
    const bytes = bytesOf({ content: `${clip}/F Do`, resources: '/XObject<</F 100 0 R>>' }, [
      { number: 100, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 10 10]', `${clip}0 0 1 1 re f`) },
    ]);
    const { paints, walk } = walked(bytes, { maxHeldBytes: 524_288 });
    expect([paints.map(({ path }) => path?.segments), walk.complete]).toStrictEqual([['mlllh'], true]);
  });
});

describe('options', () => {
  const page = bytesOf({ content: `${TRIANGLE} f` });
  const refused = (options: unknown): string => {
    try {
      walkGeometry(loadDocument(page), 0, () => undefined, Object.fromEntries(Object.entries(options ?? {})));
    } catch (error: unknown) {
      if (error instanceof InvalidArgumentError) {
        return error.message;
      }
      throw error;
    }
    return 'accepted';
  };

  it('refuses forms, annotations view and a maxPathPoints that is not a non-negative safe integer, naming the call', () => {
    expect(
      [{ forms: 'every-draw' }, { forms: 'once-per-state' }, { annotations: 'view' }, { maxPathPoints: -1 }, { maxPathPoints: 1.5 }, { maxOperations: -1 }].map(
        options => refused(options),
      ),
    ).toStrictEqual([
      expect.stringMatching(/^walkGeometry: forms /u),
      expect.stringMatching(/^walkGeometry: forms /u),
      expect.stringMatching(/^walkGeometry: annotations /u),
      expect.stringMatching(/^walkGeometry: maxPathPoints /u),
      expect.stringMatching(/^walkGeometry: maxPathPoints /u),
      expect.stringMatching(/^walkGeometry: maxOperations /u),
    ]);
    expect([refused({ forms: undefined, maxPathPoints: null }), refused({ maxPathPoints: 3 })]).toStrictEqual(['accepted', 'accepted']);
  });
});

// The paints of walkPaints that walkGeometry gives, without their geometry.
const withoutGeometry = ({ path: _path, line: _line, ...paint }: GeometryPaint): PagePaint => paint;

const both = (bytes: Uint8Array, options: WalkPaintsOptions): ReadonlyArray<unknown> => {
  const painted: Array<PagePaint> = [];
  const paintWalk = walkPaints(
    loadDocument(bytes),
    0,
    paint => {
      painted.push(paint);
      return undefined;
    },
    options,
  );
  const geometry = walked(bytes, options);
  return [
    [painted, paintWalk],
    [geometry.paints.map(paint => withoutGeometry(paint)), geometry.walk],
  ];
};

const TYPE3 = [
  {
    number: 110,
    body: '<</Type/Font/Subtype/Type3/FontBBox[0 0 1000 1000]/FontMatrix[0.001 0 0 0.001 0 0]/CharProcs<</a 111 0 R/b 112 0 R>>/Encoding<</Differences[97/a/b]>>/FirstChar 97/LastChar 98/Widths[1000 1000]/Resources<<>>>>',
  },
  { number: 111, body: streamBody('', '1000 0 0 0 800 700 d1 0 0 800 700 re f') },
  { number: 112, body: streamBody('', '1000 0 d0 1 0 0 rg 0 0 m 600 0 l 300 700 l b') },
];

describe('parity with walkPaints', () => {
  it.each<[string, TestPage, ReadonlyArray<TestObject>, WalkPaintsOptions & { readonly catalog?: string }]>([
    [
      'a soft mask',
      { content: `/SM gs 1 0 0 rg ${TRIANGLE} f`, resources: '/ExtGState<</SM<</SMask<</S/Luminosity/G 100 0 R>>>>>>' },
      [{ number: 100, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 100 100]/Group<</S/Transparency/CS/DeviceGray>>', `1 g ${TRIANGLE} f`) }],
      {},
    ],
    [
      'a tiling pattern',
      { content: `/Pattern cs /P scn 0 0 1 RG ${TRIANGLE} B`, resources: '/Pattern<</P 100 0 R>>' },
      [
        {
          number: 100,
          body: streamBody('/PatternType 1/PaintType 1/TilingType 1/BBox[0 0 5 5]/XStep 5/YStep 5/Resources<<>>', '0 1 0 rg 0 0 5 5 re f 0 0 m 5 5 l S'),
        },
      ],
      {},
    ],
    ['Type 3 text', { content: 'BT /T3 12 Tf 2 Tr 10 10 Td (ab) Tj ET', resources: '/Font<</T3 110 0 R>>' }, TYPE3, {}],
    [
      'forms',
      { content: `${CTM}/F Do 1 0 0 1 5 5 cm /F Do`, resources: '/XObject<</F 100 0 R>>' },
      [{ number: 100, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 100 100]/Matrix[2 0 0 3 10 20]', `[1 2] 0 d ${TRIANGLE} b`) }],
      {},
    ],
    [
      'annotations',
      { content: `${TRIANGLE} f`, entries: '/Annots[100 0 R 102 0 R]' },
      [
        { number: 100, body: '<</Type/Annot/Subtype/Square/Rect[0 0 10 10]/F 4/AP<</N 101 0 R>>>>' },
        { number: 101, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 10 10]', `0 0 1 rg ${TRIANGLE} S`) },
        { number: 102, body: '<</Type/Annot/Subtype/Square/Rect[0 0 10 10]/F 4>>' },
      ],
      { annotations: 'printable' },
    ],
    [
      'optional content',
      { content: `/OC /Off BDC ${TRIANGLE} f EMC /OC /On BDC 2 w ${TRIANGLE} S EMC`, resources: '/Properties<</Off 100 0 R/On 101 0 R>>' },
      [
        { number: 100, body: '<</Type/OCG/Name(Off)>>' },
        { number: 101, body: '<</Type/OCG/Name(On)>>' },
      ],
      { catalog: '/OCProperties<</OCGs[100 0 R 101 0 R]/D<</OFF[100 0 R]>>>>' },
    ],
  ])('gives the paints, warnings and result of walkPaints on a page with %s', (_name, page, objects, { catalog, ...options }) => {
    const [painted, geometry] = both(bytesOf(page, objects, catalog), options);
    expect(geometry).toStrictEqual(painted);
  });
});

// A path construction operator with its operands, and a painting operator (ISO 32000-1:2008, Tables 59 and 60).
type Construction =
  | { readonly op: 'm' | 'l'; readonly at: readonly [number, number] }
  | { readonly op: 'c'; readonly at: readonly [number, number, number, number, number, number] }
  | { readonly op: 'v' | 'y'; readonly at: readonly [number, number, number, number] }
  | { readonly op: 're'; readonly at: readonly [number, number, number, number] }
  | { readonly op: 'h' };
type Painting = 'f' | 'f*' | 'S' | 's' | 'B' | 'B*' | 'b' | 'b*';

const coordinate = fc.integer({ min: -1000, max: 1000 });
const pair = fc.tuple(coordinate, coordinate);
const construction: fc.Arbitrary<Construction> = fc.oneof(
  fc.record({ op: fc.constantFrom('m' as const, 'l' as const), at: pair }),
  fc.record({ op: fc.constant('c' as const), at: fc.tuple(coordinate, coordinate, coordinate, coordinate, coordinate, coordinate) }),
  fc.record({ op: fc.constantFrom('v' as const, 'y' as const, 're' as const), at: fc.tuple(coordinate, coordinate, coordinate, coordinate) }),
  fc.record({ op: fc.constant('h' as const) }),
);
const opening: fc.Arbitrary<Construction> = fc.oneof(
  fc.record({ op: fc.constant('m' as const), at: pair }),
  fc.record({ op: fc.constant('re' as const), at: fc.tuple(coordinate, coordinate, coordinate, coordinate) }),
);
const entry = fc.integer({ min: -4, max: 4 });
// Matrices of small integers, after which 0, 33 or 40 cm operators of 2,000,000,000 take the matrix towards or past the finite numbers.
const matrices = fc.tuple(fc.array(fc.tuple(entry, entry, entry, entry, entry, entry), { maxLength: 3 }), fc.constantFrom(0, 33, 40));

// The segments and user-space points of a path, as Table 59 builds them: m replaces an m before it, a segment after a closed subpath begins a new one at its start, h closes an open subpath only, and re is a closed subpath of its own.
const modelled = (operations: ReadonlyArray<Construction>, close: boolean): { readonly segments: string; readonly points: ReadonlyArray<number> } => {
  let segments = '';
  const points: Array<number> = [];
  let open = false;
  let current: readonly [number, number] = [0, 0];
  let start: readonly [number, number] = [0, 0];
  const moveTo = (x: number, y: number): void => {
    if (segments.endsWith('m')) {
      points.splice(-2, 2);
    } else {
      segments += 'm';
    }
    points.push(x, y);
    open = true;
    current = start = [x, y];
  };
  const extend = (): void => {
    if (!open) {
      moveTo(...current);
    }
  };
  const closePath = (): void => {
    if (open) {
      segments += 'h';
      open = false;
      current = start;
    }
  };
  for (const operation of operations) {
    switch (operation.op) {
      case 'm': {
        moveTo(...operation.at);
        break;
      }
      case 'l': {
        extend();
        segments += 'l';
        points.push(...operation.at);
        current = operation.at;
        break;
      }
      case 'c': {
        extend();
        segments += 'c';
        points.push(...operation.at);
        current = [operation.at[4], operation.at[5]];
        break;
      }
      case 'v': {
        const [x2, y2, x3, y3] = operation.at;
        const [x1, y1] = current;
        extend();
        segments += 'c';
        points.push(x1, y1, x2, y2, x3, y3);
        current = [x3, y3];
        break;
      }
      case 'y': {
        const [x1, y1, x3, y3] = operation.at;
        extend();
        segments += 'c';
        points.push(x1, y1, x3, y3, x3, y3);
        current = [x3, y3];
        break;
      }
      case 're': {
        const [x, y, width, height] = operation.at;
        segments += 'mlllh';
        points.push(x, y, x + width, y, x + width, y + height, x, y + height);
        open = false;
        current = start = [x, y];
        break;
      }
      case 'h': {
        closePath();
        break;
      }
    }
  }
  if (close) {
    closePath();
  }
  return { segments, points };
};

const written = (operation: Construction): string => (operation.op === 'h' ? 'h' : `${operation.at.join(' ')} ${operation.op}`);

describe('properties', () => {
  it('reports each point as its matrix maps its operands, or no path where one is not finite, with the segments of Table 59', () => {
    fc.assert(
      fc.property(
        opening,
        fc.array(construction, { maxLength: 12 }),
        fc.constantFrom<Painting>('f', 'f*', 'S', 's', 'B', 'B*', 'b', 'b*'),
        matrices,
        (first, rest, painting, [chain, overflows]) => {
          const operations = [first, ...rest];
          const operands: ReadonlyArray<Matrix> = [...chain, ...Array.from({ length: overflows }, (): Matrix => [2e9, 0, 0, 2e9, 0, 0])];
          const content = `${operands.map(matrix => `${matrix.join(' ')} cm `).join('')}${operations.map(operation => written(operation)).join(' ')} ${painting}`;
          // ISO 32000-1:2008, 8.3.4: each cm premultiplies the matrix.
          const ctm = operands.reduce<Matrix>((matrix, operand) => multiply(operand, matrix), IDENTITY);
          const { segments, points } = modelled(operations, painting === 's' || painting === 'b' || painting === 'b*');
          const mapped: Array<number> = [];
          for (let at = 0; at < points.length; at += 2) {
            mapped.push(...transformPoint(ctm, points[at] ?? 0, points[at + 1] ?? 0));
          }
          const rule = painting.endsWith('*') ? 'even-odd' : 'nonzero';
          const path: PaintPath | undefined = mapped.every(value => Number.isFinite(value)) ? { segments, points: mapped, rule } : undefined;
          const operationsPainted = painting === 'f' || painting === 'f*' ? ['fill'] : painting === 'S' || painting === 's' ? ['stroke'] : ['fill', 'stroke'];
          const { paints, walk } = walked(bytesOf({ content }));
          expect(paints.map(paint => ({ operation: paint.operation, path: paint.path }))).toStrictEqual(
            operationsPainted.map(operation => ({ operation, path })),
          );
          expect(paints.every(paint => paint.path?.points.every(value => Number.isFinite(value)) ?? true)).toBe(true);
          expect(walk.complete).toBe(path !== undefined);
        },
      ),
    );
  });
});
