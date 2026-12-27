import type { Matrix } from '../../number/matrix.ts';
import type { TestObject } from '../../testing/pdfBuilder.ts';
import type { TestPage } from '../../testing/textPdf.ts';
import type { GeometryClip, GeometryPaint, PaintClip, PaintGlyph, PaintLine, PaintPath, WalkGeometryOptions } from './walkGeometry.ts';
import type { PagePaint, PaintWalk, WalkPaintsOptions } from './walkPaints.ts';

import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { interpretPage } from '../../content/interpreter.ts';
import { OptionalContent } from '../../content/optionalContent.ts';
import { createBudget } from '../../document/budget.ts';
import { internalsOf } from '../../document/documentInternals.ts';
import { loadDocument } from '../../document/loadDocument.ts';
import { InvalidArgumentError } from '../../error/invalidArgumentError.ts';
import { ResourceLimitError } from '../../error/resourceLimitError.ts';
import { IDENTITY, multiply, transformPoint } from '../../number/matrix.ts';
import { pdfReference } from '../../object/pdfObject.ts';
import { HeldBytes } from '../../operation/heldBytes.ts';
import { inOperation } from '../../testing/inOperation.ts';
import { streamBody } from '../../testing/pdfBuilder.ts';
import { textPdf, textPdfBytes } from '../../testing/textPdf.ts';
import { loadMisplaced } from '../../testing/unreadableContent.ts';

import { walkGeometry, walkGeometryHeld } from './walkGeometry.ts';
import { walkPaints } from './walkPaints.ts';

interface Walked {
  readonly paints: ReadonlyArray<GeometryPaint>;
  readonly items: ReadonlyArray<GeometryPaint | GeometryClip>;
  readonly walk: PaintWalk;
}

const isPaint = (item: GeometryPaint | GeometryClip): item is GeometryPaint => item.operation !== 'clip';

const bytesOf = (page: TestPage, objects: ReadonlyArray<TestObject> = [], catalog = ''): Uint8Array => textPdfBytes({ pages: [page], objects, catalog });

const walked = (bytes: Uint8Array, options: WalkGeometryOptions = {}): Walked => {
  const items: Array<GeometryPaint | GeometryClip> = [];
  const walk = walkGeometry(
    loadDocument(bytes),
    0,
    item => {
      items.push(item);
      return undefined;
    },
    options,
  );
  return { paints: items.filter(item => isPaint(item)), items, walk };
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
      { operation: 'text-fill', mark: 'color', path: undefined, line: undefined },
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

describe('overprint', () => {
  it('gives a fill the nonstroking flag and a stroke the stroking flag, with the overprint mode (ISO 32000-1:2008, 8.4.5, Table 58)', () => {
    const page: TestPage = { content: '/S gs 0 0 10 10 re B', resources: '/ExtGState<</S<</OP false/op true/OPM 1>>>>' };
    expect(walked(bytesOf(page)).paints.map(({ operation, overprint, overprintMode }) => [operation, overprint, overprintMode])).toStrictEqual([
      ['fill', true, 1],
      ['stroke', false, 1],
    ]);
  });
});

// `count` cm operators of 2,000,000,000: 33 make a finite matrix of about 8.6e306, 34 an infinite one (ISO 32000-1:2008, 8.3.4).
const overflowing = (count: number): string => '2000000000 0 0 2000000000 0 0 cm '.repeat(count);

// Each warning's code, and what its detail says the paint is reported without.
const warned = (walk: PaintWalk): ReadonlyArray<readonly [string, string | undefined]> =>
  walk.warnings.map(({ code, detail }) => [code, /reported without its (?<field>\w+)/u.exec(detail)?.groups?.['field']]);

describe('points that are not finite', () => {
  it('gives a clip node no path, or no glyphs, where a point or a glyph matrix is not finite, with a warning', () => {
    const resources = '/Font<</F1<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>>>';
    const { items, walk } = walked(bytesOf({ content: `${overflowing(40)}0 0 1 1 re W n BT /F1 10 Tf 7 Tr (A) Tj ET`, resources }));
    expect([
      items.map(item => (item.operation === 'clip' ? [item.clip.kind, item.clip.path, item.clip.glyphs] : item.operation)),
      walk.complete,
      warned(walk),
    ]).toStrictEqual([
      [
        ['path', undefined, undefined],
        ['glyphs', undefined, undefined],
      ],
      false,
      [
        ['bad-operands', 'path'],
        ['bad-operands', 'glyphs'],
      ],
    ]);
  });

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
  // Each draw reports the form's 5 points and the 4 of its BBox clip, so 5,000 would pass a count that left the clips out.
  it("counts a form's path and its BBox clip at each draw", () => {
    const passed = walked(formDrawn(1000), { maxPathPoints: 9000 });
    expect([passed.walk.paints, passed.items.length, passed.paints.every(({ path }) => path?.points.length === 10)]).toStrictEqual([1000, 2000, true]);
    expect(() => walked(formDrawn(1000), { maxPathPoints: 8999 })).toThrow(expect.objectContaining({ reason: 'max-path-points' }));
    expect(() => walked(formDrawn(1000), { maxPathPoints: 8999 })).toThrow(ResourceLimitError);
  });

  it('counts a clipping path a form makes once at each draw, when its event is given', () => {
    // Each draw reports the 4 points of the BBox clip and the 4 of the W n clip: 16 over two draws.
    const bytes = bytesOf({ content: '/F Do /F Do', resources: '/XObject<</F 100 0 R>>' }, [
      { number: 100, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 10 10]', '0 0 1 1 re W n') },
    ]);
    const passed = walked(bytes, { maxPathPoints: 16 });
    expect(passed.items.map(item => (item.operation === 'clip' ? `${item.clip.kind} ${String(item.clip.id)}` : item.operation))).toStrictEqual([
      'bbox 0',
      'path 1',
      'bbox 2',
      'path 3',
    ]);
    expect(() => walked(bytes, { maxPathPoints: 15 })).toThrow(expect.objectContaining({ reason: 'max-path-points' }));
    expect(() => walked(bytes, { maxPathPoints: 15 })).toThrow(ResourceLimitError);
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

// Whether walkPaints reads the first page of `bytes` without refusing it.
const readByWalkPaints = (bytes: Uint8Array): boolean => walkPaints(loadDocument(bytes), 0, () => undefined).complete;

// One clipping path of `points` points in `subpaths` closed subpaths, each a move, lines and h, then a fill under it.
const subpathsClip = (points: number, subpaths: number): Uint8Array =>
  bytesOf({
    content: `${Array.from({ length: subpaths }, (_, at) => {
      const lines = Math.floor(points / subpaths) + (at < points % subpaths ? 1 : 0) - 1;
      return `0 0 m${' 1 0 l 0 1 l'.repeat(lines >> 1)}${lines % 2 === 1 ? ' 1 1 l' : ''} h`;
    }).join(' ')} W n 0 0 1 1 re f`,
  });

// `count` text objects in render mode 7, each between q and Q and showing `glyphs` glyphs of Helvetica, then `extra` glyphs in one more.
const textClips = (count: number, glyphs: number, extra: number): Uint8Array =>
  bytesOf({
    content: `${`q BT /F1 1 Tf 7 Tr (${'A'.repeat(glyphs)}) Tj ET Q `.repeat(count)}${extra > 0 ? `q BT /F1 1 Tf 7 Tr (${'A'.repeat(extra)}) Tj ET Q ` : ''}0 0 1 1 re f`,
    resources: '/Font<</F1<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>>>',
  });

// Four dash arrays of 16,000 values and one of `last`, each set after a q so that the saved states hold the ones before it, and a stroke under them.
const heldDashes = (last: number): Uint8Array =>
  bytesOf({
    content: `${[16_000, 16_000, 16_000, 16_000, last].map(length => `q [${'1 '.repeat(length)}] 0 d `).join('')}0 0 m 10 0 l S${' Q'.repeat(5)}`,
  });

// The reason of the ResourceLimitError walking the first page of `bytes` throws, undefined when it returns; any other error is thrown on.
const refusedReason = (bytes: Uint8Array): string | undefined => {
  try {
    walked(bytes);
  } catch (error: unknown) {
    if (error instanceof ResourceLimitError) {
      return error.reason;
    }
    throw error;
  }
  return undefined;
};

describe('limits of the draw handler', () => {
  it('keeps 8,192 clipping paths at once and throws clip-paths at one more, which walkPaints reads', () => {
    const nested = (clips: number): Uint8Array => bytesOf({ content: `${'0 0 1 1 re W n '.repeat(clips)}0 0 1 1 re f` });
    const atLimit = walked(nested(8192));
    expect([atLimit.walk.paints, atLimit.items.length - atLimit.paints.length, atLimit.walk.complete]).toStrictEqual([1, 8192, true]);
    expect(refusedReason(nested(8193))).toBe('clip-paths');
    expect(readByWalkPaints(nested(8193))).toBe(true);
    // A clipping path Q drops is no longer kept, so more than 8,192 over the page pass.
    const dropped = walked(bytesOf({ content: `${'q 0 0 1 1 re W n Q '.repeat(8193)}0 0 1 1 re f` }));
    expect([dropped.items.length - dropped.paints.length, dropped.walk.complete]).toStrictEqual([8193, true]);
  });

  // 277,564 points and as many verbs and 4 closes, at one byte a verb and 16 a point, are 4,718,592 bytes; a fifth subpath closes once more.
  it('keeps clipping paths of 4,718,592 bytes at once and throws clip-paths at one byte more, which walkPaints reads', () => {
    const atLimit = walked(subpathsClip(277_564, 4));
    expect([atLimit.items.flatMap(item => (item.operation === 'clip' ? [item.clip.path?.segments.length] : [])), atLimit.walk.complete]).toStrictEqual([
      [277_568],
      true,
    ]);
    expect(refusedReason(subpathsClip(277_564, 5))).toBe('clip-paths');
    expect(readByWalkPaints(subpathsClip(277_564, 5))).toBe(true);
  });

  // 256 text objects of 1,024 glyphs: each text clip Q drops counts against the page's glyphs, but only one is kept at a time.
  it('adds 262,144 glyphs to clips over the page and throws clip-glyphs at one more, which walkPaints reads', () => {
    const atLimit = walked(textClips(256, 1024, 0));
    expect([atLimit.items.length - atLimit.paints.length, atLimit.walk.complete]).toStrictEqual([256, true]);
    expect(refusedReason(textClips(256, 1024, 1))).toBe('clip-glyphs');
    expect(readByWalkPaints(textClips(256, 1024, 1))).toBe(true);
  });

  it('holds 65,536 values in the dash arrays of the saved graphics states and throws graphics-state-operands at one more, which walkPaints reads', () => {
    const atLimit = walked(heldDashes(1536));
    expect([atLimit.paints.map(({ line }) => line?.dash.length), atLimit.walk.complete]).toStrictEqual([[1536], true]);
    expect(refusedReason(heldDashes(1537))).toBe('graphics-state-operands');
    expect(readByWalkPaints(heldDashes(1537))).toBe(true);
    // Five arrays of 16,000 values, 80,000 in all.
    expect(refusedReason(heldDashes(16_000))).toBe('graphics-state-operands');
    expect(readByWalkPaints(heldDashes(16_000))).toBe(true);
  });
});

// With no parsed object kept between reads, the document's caches count nothing, so the counted peak is where the call refuses.
const uncached = (bytes: Uint8Array): ReturnType<typeof loadDocument> => loadDocument(bytes, { parsedObjectCacheBytes: 0 });

// What the walk's copies of the glyphs of text paints hold as the ledger counts them.
const textGlyphsHeld = (held: HeldBytes): number | undefined => held.accounts.find(({ holder }) => holder === 'The text glyphs')?.rawBytes;

describe('held bytes', () => {
  // Two rectangles and a text clip of two glyphs, nested, twice between q and Q: what Q drops is given back, so the clips of one group are counted at once and those of two would count twice.
  const group = 'q 0.5 0.5 9 9 re W n 1.5 1.5 7 7 re W n BT /F1 1 Tf 7 Tr 2 2 Td (AB) Tj ET Q ';
  const nested = bytesOf({ content: `${group}${group}0 0 1 1 re f`, resources: '/Font<</F1<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>>>' });

  // The clipping paths of one group take 4,975 bytes, which the ledger counts at 1.1 times: the interpreter's 69 bytes for each rectangle, 164 for each glyph and 1,181 for Helvetica, and the copies' 640 bytes a node and 88 a point, a glyph four points.
  it("counts the walk's copies of the clipping paths kept beside the interpreter's, and gives them back at Q", () => {
    const held = new HeldBytes({ maxBytes: 2 ** 40, reason: 'max-held-bytes', call: 'walkGeometry' });
    const walk = walkGeometryHeld(uncached(nested), 0, () => undefined, {}, held);
    expect([walk.complete, held.usedBytes, held.peakBytes, held.accounts.find(({ holder }) => holder === 'The clipping paths')?.peakBytes]).toStrictEqual([
      true,
      0,
      12_823,
      4975,
    ]);
  });

  it('walks the page under a maxHeldBytes of its peak and refuses it one byte below with max-held-bytes', () => {
    const atPeak = walkGeometry(uncached(nested), 0, () => undefined, { maxHeldBytes: 12_823 });
    expect(atPeak.complete).toBe(true);
    let refused: unknown;
    try {
      walkGeometry(uncached(nested), 0, () => undefined, { maxHeldBytes: 12_822 });
    } catch (error: unknown) {
      refused = error;
    }
    expect(refused).toBeInstanceOf(ResourceLimitError);
    // The refusal's detail names the holder, here the clipping paths with the copies.
    expect(refused).toStrictEqual(expect.objectContaining({ reason: 'max-held-bytes' }));
    expect(refused instanceof Error ? /^(.+?) would hold more than /u.exec(refused.message)?.[1] : undefined).toBe('The clipping paths');
  });

  // Two fills of 1,000 points in a tiling pattern's colour, each giving an area node, a copy of its path in page space; the second paint gives back what the first's node holds.
  const tiledFills = (): Uint8Array => {
    const fill = `0 0 m${' 1 0 l 0 1 l'.repeat(499)} 1 1 l f `;
    return bytesOf({ content: `/Pattern cs /P1 scn ${fill}${fill}`, resources: PATTERN }, tiling('0 1 0 rg 0 0 5 5 re f'));
  };

  // An area node of 1,000 points takes 640 bytes and 88 a point, 88,640, held once at a time.
  it("counts the walk's copy of each tiling pattern's area and gives it back at the next paint", () => {
    const held = new HeldBytes({ maxBytes: 2 ** 40, reason: 'max-held-bytes', call: 'walkGeometry' });
    const items: Array<GeometryPaint | GeometryClip> = [];
    const walk = walkGeometryHeld(uncached(tiledFills()), 0, item => void items.push(item), {}, held);
    expect(items.flatMap(item => (item.operation === 'clip' && item.clip.kind === 'pattern-fill' ? [item.clip.path?.points.length] : []))).toStrictEqual([
      2000, 2000,
    ]);
    expect([walk.complete, held.usedBytes, held.peakBytes, held.accounts.find(({ holder }) => holder === 'The tiling areas')?.peakBytes]).toStrictEqual([
      true,
      0,
      92_368,
      88_640,
    ]);
  });

  // A paint in a deeper stream, and a clip, a form's BBox among them, end the hold of the area before them: it is held while its cell is drawn, and no longer once the form F begins.
  it("gives back a tiling pattern's area at the first clip or paint after its cell, in a deeper stream too", () => {
    const fill = `0 0 m${' 1 0 l 0 1 l'.repeat(499)} 1 1 l f`;
    const bytes = bytesOf({ content: `q /Pattern cs /P1 scn ${fill} Q /F Do`, resources: `${PATTERN}/XObject<</F 100 0 R>>` }, [
      { number: 100, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 10 10]', '0 0 1 1 re f') },
      ...tiling('0 1 0 rg 0 0 5 5 re f'),
    ]);
    const held = new HeldBytes({ maxBytes: 2 ** 40, reason: 'max-held-bytes', call: 'walkGeometry' });
    const seen: Array<readonly [string | undefined, number | undefined]> = [];
    walkGeometryHeld(
      uncached(bytes),
      0,
      item => void seen.push([summary([item])[0], held.accounts.find(({ holder }) => holder === 'The tiling areas')?.rawBytes]),
      {},
      held,
    );
    expect(seen).toStrictEqual([
      ['clip 0 pattern-fill', 88_640],
      ['clip 1 bbox < 0', 88_640],
      ['fill @ 1 0', 88_640],
      ['clip 2 bbox', 0],
      ['fill @ 2', 0],
    ]);
  });

  // A soft mask's group, drawn at gs (11.6.5.2), ends the hold of the area before it too, before its BBox is clipped.
  it("gives back a tiling pattern's area when a soft mask's group begins", () => {
    const fill = `0 0 m${' 1 0 l 0 1 l'.repeat(499)} 1 1 l f`;
    const bytes = bytesOf(
      { content: `q /Pattern cs /P1 scn ${fill} Q /SM gs`, resources: `${PATTERN}/ExtGState<</SM<</SMask<</S/Luminosity/G 100 0 R>>>>>>` },
      [
        { number: 100, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 10 10]/Group<</S/Transparency/CS/DeviceGray>>', '1 g 0 0 1 1 re f') },
        ...tiling('0 1 0 rg 0 0 5 5 re f'),
      ],
    );
    const held = new HeldBytes({ maxBytes: 2 ** 40, reason: 'max-held-bytes', call: 'walkGeometry' });
    const seen: Array<readonly [string | undefined, number | undefined]> = [];
    walkGeometryHeld(
      uncached(bytes),
      0,
      item => void seen.push([summary([item])[0], held.accounts.find(({ holder }) => holder === 'The tiling areas')?.rawBytes]),
      {},
      held,
    );
    expect(seen).toStrictEqual([
      ['clip 0 pattern-fill', 88_640],
      ['clip 1 bbox < 0', 88_640],
      ['fill @ 1 0', 88_640],
      ['clip 2 bbox', 0],
      ['fill @ 2', 0],
    ]);
  });

  // The reason and holder of the ResourceLimitError walking tiledFills under `maxHeldBytes` throws, undefined when it returns; any other error is thrown on.
  const refusal = (maxHeldBytes: number): readonly [string, string | undefined] | undefined => {
    try {
      walkGeometry(uncached(tiledFills()), 0, () => undefined, { maxHeldBytes });
    } catch (error: unknown) {
      if (error instanceof ResourceLimitError) {
        return [error.reason, /^(.+?) would hold more than /u.exec(error.message)?.[1]];
      }
      throw error;
    }
    return undefined;
  };

  // The ledger holds 2,176 bytes when the first area is reserved, so a bound of 90,815 refuses the area itself, where one without its 88 bytes a point would pass it.
  it("walks the page under a maxHeldBytes of its peak, refuses it one byte below, and refuses a tiling pattern's area one byte below what it needs", () => {
    expect([refusal(92_368), refusal(92_367), refusal(90_816), refusal(90_815)]).toStrictEqual([
      undefined,
      ['max-held-bytes', 'The content interpretation'],
      ['max-held-bytes', 'The clipping paths'],
      ['max-held-bytes', 'The tiling areas'],
    ]);
  });

  // 352 bytes a glyph, four points of 88: the fill and the stroke of a mode 2 show of three glyphs share 1,056, the next show of one glyph holds 352 alone, and the fill after it none.
  it('counts the glyphs of each text paint and gives them back at the next paint', () => {
    const bytes = bytesOf({
      content: 'BT /F1 1 Tf 2 Tr (ABC) Tj 0 Tr (D) Tj ET 0 0 1 1 re f',
      resources: '/Font<</F1<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>>>',
    });
    const held = new HeldBytes({ maxBytes: 2 ** 40, reason: 'max-held-bytes', call: 'walkGeometry' });
    const seen: Array<readonly [string, number | undefined]> = [];
    const walk = walkGeometryHeld(uncached(bytes), 0, item => void seen.push([item.operation, textGlyphsHeld(held)]), {}, held);
    expect([seen, walk.complete, textGlyphsHeld(held)]).toStrictEqual([
      [
        ['text-fill', 1056],
        ['text-stroke', 1056],
        ['text-fill', 352],
        ['fill', 0],
      ],
      true,
      0,
    ]);
  });

  // The CTM of about 8.6e306 is finite, and Trm at size 1000 is not, so the paint keeps no glyphs and holds none.
  it('gives back at once what the glyphs of a text paint took where the matrix of one is not finite', () => {
    const bytes = bytesOf({ content: `${overflowing(33)}BT /F1 1000 Tf (A) Tj ET`, resources: '/Font<</F1<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>>>' });
    const held = new HeldBytes({ maxBytes: 2 ** 40, reason: 'max-held-bytes', call: 'walkGeometry' });
    const seen: Array<readonly [string, number | undefined]> = [];
    walkGeometryHeld(uncached(bytes), 0, item => void seen.push([item.operation, textGlyphsHeld(held)]), {}, held);
    expect(seen).toStrictEqual([['text-fill', 0]]);
  });

  // A show of 1,000 glyphs in mode 0 takes 352,000 bytes for its glyphs, before they are made.
  const longShow = (): Uint8Array =>
    bytesOf({ content: `BT /F1 1 Tf (${'A'.repeat(1000)}) Tj ET`, resources: '/Font<</F1<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>>>' });

  const textRefusal = (maxHeldBytes: number): readonly [string, string | undefined] | undefined => {
    try {
      walkGeometry(uncached(longShow()), 0, () => undefined, { maxHeldBytes });
    } catch (error: unknown) {
      if (error instanceof ResourceLimitError) {
        return [error.reason, /^(.+?) would hold more than /u.exec(error.message)?.[1]];
      }
      throw error;
    }
    return undefined;
  };

  it('walks a text paint under a maxHeldBytes of its peak and refuses it one byte below, at its glyphs', () => {
    const held = new HeldBytes({ maxBytes: 2 ** 40, reason: 'max-held-bytes', call: 'walkGeometry' });
    walkGeometryHeld(uncached(longShow()), 0, () => undefined, {}, held);
    expect([held.peakBytes, textRefusal(425_427), textRefusal(425_426)]).toStrictEqual([425_427, undefined, ['max-held-bytes', 'The text glyphs']]);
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

  it('refuses forms, and a maxPathPoints or maxOperations that is not a non-negative safe integer, naming the call', () => {
    expect(
      [{ forms: 'every-draw' }, { forms: 'once-per-state' }, { maxPathPoints: null }, { maxPathPoints: -1 }, { maxPathPoints: 1.5 }, { maxOperations: -1 }].map(
        options => refused(options),
      ),
    ).toStrictEqual([
      expect.stringMatching(/^walkGeometry: forms /u),
      expect.stringMatching(/^walkGeometry: forms /u),
      expect.stringMatching(/^walkGeometry: maxPathPoints /u),
      expect.stringMatching(/^walkGeometry: maxPathPoints /u),
      expect.stringMatching(/^walkGeometry: maxPathPoints /u),
      expect.stringMatching(/^walkGeometry: maxOperations /u),
    ]);
    expect([refused({ forms: undefined, maxPathPoints: undefined }), refused({ maxPathPoints: 3 })]).toStrictEqual(['accepted', 'accepted']);
  });
});

// The paints of walkPaints that walkGeometry gives, without their geometry.
const withoutGeometry = ({
  path: _path,
  line: _line,
  clip: _clip,
  image: _image,
  imageSubstitute: _imageSubstitute,
  transparencyGroups: _groups,
  cells: _cells,
  fullTintAlternate: _fullTint,
  alphaConstant: _alphaConstant,
  ownBlendMode: _ownBlendMode,
  glyphs: _glyphs,
  shading: _shading,
  ...paint
}: GeometryPaint): PagePaint => paint;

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

type ParityPage = readonly [string, TestPage, ReadonlyArray<TestObject>, WalkPaintsOptions & { readonly catalog?: string }];

// Group 130, drawn at ca 0.5 in the Normal blend mode, non-isolated and knockout, draws group 131, isolated and knockout, at ca 0.25 in Multiply between two fills of its own; the page fills once before it.
const NESTED_GROUPS: TestPage = { content: '0 0 9 9 re f /A gs /G Do', resources: '/XObject<</G 130 0 R>>/ExtGState<</A<</ca 0.5>>>>' };
const NESTED_GROUP_OBJECTS: ReadonlyArray<TestObject> = [
  {
    number: 130,
    body: streamBody(
      '/Type/XObject/Subtype/Form/BBox[0 0 100 100]/Group<</S/Transparency/K true>>/Resources<</XObject<</G 131 0 R>>/ExtGState<</B<</ca 0.25/BM/Multiply>>>>>>',
      '0 0 1 1 re f q /B gs /G Do Q 0 0 3 3 re f',
    ),
  },
  { number: 131, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 50 50]/Group<</S/Transparency/I true/K true>>', '0 0 2 2 re f') },
];

// Image 140 drawn through the names A and B, image mask 141, an inline image and a fill.
const IMAGES: TestPage = {
  content: 'q 5 0 0 5 0 0 cm /A Do /B Do /M Do Q BI /W 1 /H 1 /CS /G /BPC 8 ID \u0080 EI 0 0 1 1 re f',
  resources: '/XObject<</A 140 0 R/B 140 0 R/M 141 0 R>>',
};
const IMAGE_OBJECTS: ReadonlyArray<TestObject> = [
  { number: 140, body: streamBody('/Type/XObject/Subtype/Image/Width 1/Height 1/ColorSpace/DeviceGray/BitsPerComponent 8', '\u0080') },
  { number: 141, body: streamBody('/Type/XObject/Subtype/Image/Width 1/Height 1/ImageMask true/BitsPerComponent 1', '\u0080') },
];

// A Separation whose Type 4 tint transform gives 0.75 t², 0.5 t, 0 and 0.25 in DeviceCMYK, so that the alternate at one tint is no multiple of that at another.
const SPOT_RESOURCES = '/ColorSpace<</S[/Separation/Spot/DeviceCMYK 100 0 R]>>';
const SPOT_OBJECTS: ReadonlyArray<TestObject> = [
  { number: 100, body: streamBody('/FunctionType 4/Domain[0 1]/Range[0 1 0 1 0 1 0 1]', '{ dup dup mul 0.75 mul exch 0.5 mul 0 0.25 }') },
];

// The Default spaces image 200 meets: object 201 is an ICCBased space of four components, 202 another, 203 one of three and 204 no ICCBased space.
const DEFAULT_SPACES: ReadonlyArray<TestObject> = [
  { number: 201, body: '[/ICCBased 211 0 R]' },
  { number: 202, body: '[/ICCBased 212 0 R]' },
  { number: 203, body: '[/ICCBased 213 0 R]' },
  { number: 204, body: '[/CalGray<</WhitePoint[1 1 1]>>]' },
  { number: 211, body: streamBody('/N 4', '') },
  { number: 212, body: streamBody('/N 4', '') },
  { number: 213, body: streamBody('/N 3', '') },
];
const deviceImage = (colorSpace: string): TestObject => ({
  number: 200,
  body: streamBody(`/Type/XObject/Subtype/Image/Width 1/Height 1/BitsPerComponent 8/ColorSpace ${colorSpace}`, '\u0080\u0080\u0080\u0080'),
});
const defaultsOf = (entries: string) => `/ColorSpace<<${entries}>>`;
const DEFAULT_TINT = '<</FunctionType 2/Domain[0 1]/C0[0 0 0 0]/C1[0.5 0.25 0 0]/N 1>>';
const iccSpace = (components: number) => ({ family: 'ICCBased', components });

const PARITY_PAGES: ReadonlyArray<ParityPage> = [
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
  ['nested transparency groups', NESTED_GROUPS, NESTED_GROUP_OBJECTS, {}],
  ['images', IMAGES, IMAGE_OBJECTS, {}],
  ['a Separation colour at two tints', { content: '/S cs 0.5 scn 0 0 1 1 re f 0.25 scn 0 0 2 2 re f', resources: SPOT_RESOURCES }, SPOT_OBJECTS, {}],
  [
    'clips',
    {
      content: `q 0 0 50 50 re W n 1 1 9 9 re W* f /F Do BT /F1 10 Tf 7 Tr 5 5 Td (AB) Tj ET 0 0 1 1 re f Q 2 2 3 3 re f`,
      resources: '/XObject<</F 100 0 R>>/Font<</F1<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>>>',
    },
    [{ number: 100, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 10 10]/Matrix[2 0 0 2 5 5]', '1 1 3 3 re W n 0 0 5 5 re f') }],
    {},
  ],
  [
    'a form whose data does not inflate',
    { content: `/F Do ${TRIANGLE} f`, resources: '/XObject<</F 100 0 R>>' },
    [{ number: 100, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 10 10]/Filter/FlateDecode', 'not deflated') }],
    {},
  ],
  [
    'an annotation appearance whose data does not inflate',
    { content: `${TRIANGLE} f`, entries: '/Annots[100 0 R]' },
    [
      { number: 100, body: '<</Type/Annot/Subtype/Square/Rect[0 0 10 10]/F 4/AP<</N 101 0 R>>>>' },
      { number: 101, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 10 10]/Filter/FlateDecode', 'not deflated') },
    ],
    { annotations: 'printable' },
  ],
  ['a string as the operand of w', { content: `(x) w ${TRIANGLE} S` }, [], {}],
];

const cmyk = (components: ReadonlyArray<number>) => ({ space: { family: 'DeviceCMYK' }, components, substituted: false, alternate: undefined });

const SPOT_TINT = '<</FunctionType 2/Domain[0 1]/C0[0 0 0 0]/C1[0.5 0.25 0 0]/N 1>>';

// A page drawing `content` with `resources`: image Im and shading Sh in the Indexed space over object 11, a Separation, image Sa in a Separation whose alternate space is object 11, and image Sd in a Separation over DeviceCMYK; `loadMisplaced` makes object 11 fail where it is read.
const misplacedSpacePage = (content: string, resources: string): ReturnType<typeof loadMisplaced> =>
  loadMisplaced(
    [
      {
        xref: 'classic',
        objects: [
          { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
          { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
          {
            number: 3,
            body: `<</Type/Page/Parent 2 0 R/MediaBox[0 0 10 10]/Resources<<${resources}/XObject<</Im 12 0 R/Sa 14 0 R/Sd 15 0 R>>/Shading<</Sh 13 0 R>>>>/Contents 4 0 R>>`,
          },
          { number: 4, body: streamBody('', content) },
          { number: 11, body: `[/Separation/Spot/DeviceCMYK ${SPOT_TINT}]` },
          { number: 12, body: streamBody('/Type/XObject/Subtype/Image/Width 1/Height 1/BitsPerComponent 8/ColorSpace[/Indexed 11 0 R 0<00>]', '\u0000') },
          { number: 13, body: '<</ShadingType 2/ColorSpace[/Indexed 11 0 R 0<00>]/Coords[0 0 1 0]/Function<</FunctionType 2/Domain[0 1]/C0[0]/C1[0]/N 1>>>>' },
          {
            number: 14,
            body: streamBody(`/Type/XObject/Subtype/Image/Width 1/Height 1/BitsPerComponent 8/ColorSpace[/Separation/Spot 11 0 R ${SPOT_TINT}]`, '\u0080'),
          },
          {
            number: 15,
            body: streamBody(`/Type/XObject/Subtype/Image/Width 1/Height 1/BitsPerComponent 8/ColorSpace[/Separation/Spot/DeviceCMYK ${SPOT_TINT}]`, '\u0080'),
          },
        ],
        trailer: '/Root 1 0 R',
      },
    ],
    [11],
  );

// The name of what cannot be read, the content and resources, and the `complete`, warning codes and full-tint alternates walkGeometry gives.
const MISPLACED_SPACES: ReadonlyArray<readonly [string, string, string, readonly [boolean, ReadonlyArray<string>, ReadonlyArray<unknown>]]> = [
  ["an image's Indexed base", '/Im Do', '', [true, [], [undefined]]],
  ["a shading's Indexed base", '/Sh sh', '', [true, [], [undefined]]],
  ["the alternate space of an image's Separation", '/Sa Do', '', [true, [], [undefined]]],
  ['the Default space of the alternate space of an image', '/Sd Do', '/ColorSpace<</DefaultCMYK 11 0 R>>', [true, [], [undefined]]],
  [
    'the Default space of the alternate space of a fill',
    '/S cs 0.5 scn 0 0 1 1 re f 0 0 2 2 re f',
    `/ColorSpace<</S[/Separation/Spot/DeviceCMYK ${SPOT_TINT}]/DefaultCMYK 11 0 R>>`,
    [false, ['content-unreadable', 'content-unreadable', 'renderers-differ'], [cmyk([0.5, 0.25, 0, 0]), cmyk([0.5, 0.25, 0, 0])]],
  ],
  [
    'the Indexed base of a fill given two components',
    '/I cs 0 0 sc 0 0 1 1 re f',
    '/ColorSpace<</I[/Indexed 11 0 R 0<00>]>>',
    [false, ['content-unreadable', 'renderers-differ', 'renderers-differ'], [undefined]],
  ],
];

// Helvetica, object 120, with the widths 500 for A and 600 for B, so that each glyph moves the text position by its own amount.
const HELVETICA: ReadonlyArray<TestObject> = [
  { number: 120, body: '<</Type/Font/Subtype/Type1/BaseFont/Helvetica/FirstChar 65/LastChar 66/Widths[500 600]>>' },
];
const HELVETICA_RESOURCES = '/Font<</F1 120 0 R>>';

// A glyph of Helvetica, object 120, with its glyph-space-to-page matrix.
const helveticaGlyph = (code: number, matrix: PaintGlyph['matrix'], positionKnown = true): PaintGlyph => ({
  font: '120.0',
  code,
  cid: undefined,
  gid: undefined,
  matrix,
  positionKnown,
  outline: undefined,
});

describe('text glyphs', () => {
  it('gives the fill and the stroke of a mode 2 show one frozen array of its glyphs, fill first, and each show its own', () => {
    const { paints } = walked(bytesOf({ content: 'BT /F1 10 Tf 2 Tr 100 200 Td (AB) Tj (A) Tj ET', resources: HELVETICA_RESOURCES }, HELVETICA));
    const [fill, stroke, nextFill, nextStroke] = paints;
    expect([
      paints.map(({ operation }) => operation),
      fill?.glyphs === stroke?.glyphs,
      nextFill?.glyphs === nextStroke?.glyphs,
      fill?.glyphs === nextFill?.glyphs,
      paints.every(({ glyphs }) => Object.isFrozen(glyphs) && glyphs?.every(glyph => Object.isFrozen(glyph) && Object.isFrozen(glyph.matrix))),
      fill?.glyphs,
      nextFill?.glyphs,
    ]).toStrictEqual([
      ['text-fill', 'text-stroke', 'text-fill', 'text-stroke'],
      true,
      true,
      false,
      true,
      [helveticaGlyph(65, [0.01, 0, 0, 0.01, 100, 200]), helveticaGlyph(66, [0.01, 0, 0, 0.01, 105, 200])],
      [helveticaGlyph(65, [0.01, 0, 0, 0.01, 111, 200])],
    ]);
  });

  it('maps each glyph from glyph space to the page by 1/1000 and then Trm, under a rotated text matrix and a scaling CTM', () => {
    // ISO 32000-1:2008, 9.4.4: Trm = [10 0 0 10 0 0] × [0 1 -1 0 100 200] × [2 0 0 3 50 60] = [0 30 -20 0 250 660] for A, and B 5 text space units on, the width 500 at size 10, along the text matrix's x, page y 15 up; 9.2.4 scales glyph space by 1/1000 before it.
    // Scaling after Trm would give the translation 0.25 0.66, and taking the CTM before Tm the matrix [0 20 -30 0 40 250].
    const { paints } = walked(bytesOf({ content: '2 0 0 3 50 60 cm BT /F1 10 Tf 0 1 -1 0 100 200 Tm (AB) Tj ET', resources: HELVETICA_RESOURCES }, HELVETICA));
    expect(paints.map(({ operation, glyphs }) => [operation, glyphs])).toStrictEqual([
      ['text-fill', [helveticaGlyph(65, [0, 0.03, -0.02, 0, 250, 660]), helveticaGlyph(66, [0, 0.03, -0.02, 0, 250, 675])]],
    ]);
  });

  it('moves a glyph of vertical writing from its origin 1 at the text position by the position vector to its origin 0', () => {
    // ISO 32000-1:2008, 9.7.4.3: DW 500 and DW2 [500 -1000] give v = (250, 500) and w1 = -1000 in glyph space, so each glyph's origin 0 lies at (-0.25, -0.5) in text space from the position, which the rotated Tm maps to page (5, -2.5) from it; the second glyph is 10 units down the text matrix's y, page x 10 on.
    // Moving by v in page space would give the translations 99.75 199.5 and 109.75 199.5.
    const objects = [
      { number: 120, body: '<</Type/Font/Subtype/Type0/BaseFont/Test/Encoding/Identity-V/DescendantFonts[121 0 R]>>' },
      {
        number: 121,
        body: '<</Type/Font/Subtype/CIDFontType2/BaseFont/Test/CIDSystemInfo<</Registry(Adobe)/Ordering(Identity)/Supplement 0>>/DW 500/DW2[500 -1000]/CIDToGIDMap 122 0 R>>',
      },
      { number: 122, body: streamBody('', '\u0000\u0007\u0000\u0009\u0000\u000b') },
    ];
    const { paints } = walked(bytesOf({ content: 'BT /F1 10 Tf 0 1 -1 0 100 200 Tm <00010002> Tj ET', resources: '/Font<</F1 120 0 R>>' }, objects));
    expect(paints.map(({ glyphs }) => glyphs)).toStrictEqual([
      [
        { font: '120.0', code: 1, cid: 1, gid: 9, matrix: [0, 0.01, -0.01, 0, 105, 197.5], positionKnown: true, outline: undefined },
        { font: '120.0', code: 2, cid: 2, gid: 11, matrix: [0, 0.01, -0.01, 0, 115, 197.5], positionKnown: true, outline: undefined },
      ],
    ]);
  });

  it('gives a string its font cannot split no glyphs, and the glyphs after it an unknown position until Td sets it again', () => {
    // No 90ms-RKSJ-H CMap is read, so <8341> is not split; the next A is placed where the position was last known, 5 text space units after the first A.
    const objects = [
      ...HELVETICA,
      { number: 121, body: '<</Type/Font/Subtype/Type0/BaseFont/Test/Encoding/90ms-RKSJ-H/DescendantFonts[122 0 R]>>' },
      { number: 122, body: '<</Type/Font/Subtype/CIDFontType2/BaseFont/Test/CIDSystemInfo<</Registry(Adobe)/Ordering(Japan1)/Supplement 0>>>>' },
    ];
    const content = 'BT /F1 10 Tf 100 200 Td (A) Tj /J 10 Tf <8341> Tj /F1 10 Tf (A) Tj 0 -20 Td (A) Tj ET';
    const { paints } = walked(bytesOf({ content, resources: '/Font<</F1 120 0 R/J 121 0 R>>' }, objects));
    expect(paints.map(({ operation, glyphs }) => [operation, glyphs])).toStrictEqual([
      ['text-fill', [helveticaGlyph(65, [0.01, 0, 0, 0.01, 100, 200])]],
      ['text-fill', []],
      ['text-fill', [helveticaGlyph(65, [0.01, 0, 0, 0.01, 105, 200], false)]],
      ['text-fill', [helveticaGlyph(65, [0.01, 0, 0, 0.01, 100, 180])]],
    ]);
  });

  it('gives the glyphs of a mode 6 show to its paints and, at ET, to its clip node alike', () => {
    const { items } = walked(bytesOf({ content: 'BT /F1 10 Tf 6 Tr 100 200 Td (AB) Tj ET', resources: HELVETICA_RESOURCES }, HELVETICA));
    const glyphs = [helveticaGlyph(65, [0.01, 0, 0, 0.01, 100, 200]), helveticaGlyph(66, [0.01, 0, 0, 0.01, 105, 200])];
    expect(items.map(item => (item.operation === 'clip' ? [item.clip.kind, item.clip.glyphs] : [item.operation, item.glyphs]))).toStrictEqual([
      ['text-fill', glyphs],
      ['text-stroke', glyphs],
      ['glyphs', glyphs],
    ]);
  });

  it('gives text in a Type 3 font, its glyph procedures and every paint that is not text no glyphs', () => {
    // Code a's procedure fills a rectangle; c names no procedure, so its text paint is given at the next paint.
    const { paints } = walked(bytesOf({ content: 'BT /T3 12 Tf 10 10 Td (ac) Tj ET 0 0 1 1 re B', resources: '/Font<</T3 110 0 R>>' }, TYPE3));
    expect(paints.map(({ operation, glyphs }) => [operation, glyphs])).toStrictEqual([
      ['fill', undefined],
      ['text-fill', undefined],
      ['fill', undefined],
      ['stroke', undefined],
    ]);
  });

  it('gives no glyphs where a glyph matrix leaves the finite numbers under a finite CTM, with a warning for each paint', () => {
    // The CTM of about 8.6e306 is finite, and Trm at size 1000 is not.
    const { paints, walk } = walked(bytesOf({ content: `${overflowing(33)}BT /F1 1000 Tf 2 Tr (A) Tj ET`, resources: HELVETICA_RESOURCES }, HELVETICA));
    expect([paints.map(({ operation, glyphs }) => [operation, glyphs]), walk.complete, warned(walk)]).toStrictEqual([
      [
        ['text-fill', undefined],
        ['text-stroke', undefined],
      ],
      false,
      [
        ['bad-operands', 'glyphs'],
        ['bad-operands', 'glyphs'],
      ],
    ]);
  });

  it('gives no glyphs under a CTM that is not finite, with the warning of its transform alone', () => {
    const { paints, walk } = walked(bytesOf({ content: `${overflowing(40)}BT /F1 10 Tf (A) Tj ET`, resources: HELVETICA_RESOURCES }, HELVETICA));
    expect([paints.map(({ operation, transform, glyphs }) => [operation, transform, glyphs]), walk.complete, warned(walk)]).toStrictEqual([
      [['text-fill', undefined, undefined]],
      false,
      [['bad-operands', 'transform']],
    ]);
  });
});

describe('parity with walkPaints', () => {
  it.each(PARITY_PAGES)('gives the paints, warnings and result of walkPaints on a page with %s', (_name, page, objects, { catalog, ...options }) => {
    const [painted, geometry] = both(bytesOf(page, objects, catalog), options);
    expect(geometry).toStrictEqual(painted);
  });

  // The pages of damaged content above, which a draw handler interprets otherwise than walkPaints does, so that their parity is not that of two walks without a warning.
  it('warns of damaged content as walkPaints does, and is incomplete', () => {
    const damaged = PARITY_PAGES.slice(-3).map(([_name, page, objects, { catalog, ...options }]) => {
      const { walk } = walked(bytesOf(page, objects, catalog), options);
      return [walk.complete, walk.warnings.map(({ code }) => code)];
    });
    expect(damaged).toStrictEqual([
      [false, ['content-unreadable']],
      [false, ['content-unreadable']],
      [false, ['bad-operands']],
    ]);
  });

  // Each page meets object 11, misplaced so that it fails where it is read, only through a colour space; the space names in its resources are S, I and the Default space, and the image Im and shading Sh.
  it('gives an image whose device space has a Default space that cannot be read an unknown one, with no warning', () => {
    const substitutes: Array<unknown> = [];
    const walk = walkGeometry(misplacedSpacePage('/Sd Do', '/ColorSpace<</DefaultCMYK 11 0 R>>'), 0, item => {
      substitutes.push(isPaint(item) ? item.imageSubstitute : item);
      return undefined;
    });
    expect([substitutes, walk.complete, walk.warnings]).toStrictEqual([['unknown'], true, []]);
  });

  it.each(MISPLACED_SPACES)('gives the paints, warnings and result of walkPaints where %s cannot be read', (_name, content, resources, expected) => {
    const load = () => misplacedSpacePage(content, resources);
    const painted: Array<PagePaint> = [];
    const paintWalk = walkPaints(load(), 0, paint => {
      painted.push(paint);
      return undefined;
    });
    const geometry: Array<GeometryPaint> = [];
    const geometryWalk = walkGeometry(load(), 0, item => {
      if (isPaint(item)) {
        geometry.push(item);
      }
      return undefined;
    });
    expect([geometry.map(paint => withoutGeometry(paint)), geometryWalk]).toStrictEqual([painted, paintWalk]);
    expect([geometryWalk.complete, geometryWalk.warnings.map(({ code }) => code), geometry.map(({ fullTintAlternate }) => fullTintAlternate)]).toStrictEqual(
      expected,
    );
  });

  // The interpreter's clip events, with each path mapped by its matrix, as walkGeometry should give them; the areas of tiling patterns are walkGeometry's own.
  it.each(PARITY_PAGES)('gives the clip events of the interpreter in order on a page with %s', (_name, page, objects, { catalog, annotations }) => {
    const bytes = bytesOf(page, objects, catalog);
    const parts = internalsOf(loadDocument(bytes));
    const drawn: Array<unknown> = [];
    inOperation(() =>
      interpretPage(parts ?? textPdf({ pages: [] }), 0, {
        annotations: annotations ?? 'none',
        optionalContent: catalog === undefined || parts === undefined ? 'ignore' : new OptionalContent(parts),
        draw: event => {
          if (event.kind === 'clip') {
            const { clip } = event;
            drawn.push(
              clip.kind === 'glyphs'
                ? ['glyphs', clip.glyphs.length]
                : [clip.origin === 'bbox' ? 'bbox' : 'path', mapped(clip.path.points, clip.path.matrix), clip.rule],
            );
          }
          return undefined;
        },
      }),
    );
    const { items } = walked(bytes, annotations === undefined ? {} : { annotations });
    const clips = items.flatMap(item => (item.operation === 'clip' ? [item.clip] : []));
    expect(
      clips
        .filter(({ kind }) => kind !== 'pattern-fill' && kind !== 'pattern-stroke')
        .map(({ kind, path, glyphs }) => (kind === 'glyphs' ? [kind, glyphs?.length] : [kind, path?.points, path?.rule])),
    ).toStrictEqual(drawn);
    // Every node a paint's clip reaches was given as an event before the paint.
    const given = new Set<PaintClip>();
    const ungiven: Array<number> = [];
    for (const item of items) {
      if (item.operation === 'clip') {
        given.add(item.clip);
      } else if (!chain(item.clip).every(node => given.has(node))) {
        ungiven.push(item.sequence);
      }
    }
    expect(ungiven).toStrictEqual([]);
  });
});

// The points of a recorded path mapped by its matrix.
const mapped = (points: ArrayLike<number>, matrix: Matrix): ReadonlyArray<number> =>
  Array.from({ length: points.length / 2 }, (_, at) => transformPoint(matrix, points[2 * at] ?? Number.NaN, points[2 * at + 1] ?? Number.NaN)).flat();

// A clip node and its parents, innermost first.
const chain = (clip: PaintClip | undefined): ReadonlyArray<PaintClip> => (clip === undefined ? [] : [clip, ...chain(clip.parent)]);

// Each item as one line: a clip event as its node's id, kind and the ids of its parents, a paint as its operation and the ids of its clip chain.
const ids = (clip: PaintClip | undefined): string =>
  chain(clip)
    .map(({ id }) => ` ${String(id)}`)
    .join('');
const summary = (items: ReadonlyArray<GeometryPaint | GeometryClip>): ReadonlyArray<string> =>
  items.map(item =>
    item.operation === 'clip'
      ? `clip ${String(item.clip.id)} ${item.clip.kind}${item.clip.parent === undefined ? '' : ` <${ids(item.clip.parent)}`}`
      : `${item.operation} @${ids(item.clip)}`,
  );

const LAYERS = '/OCProperties<</OCGs[100 0 R 101 0 R]/D<</OFF[101 0 R]>>>>';
const LAYER_OBJECTS: ReadonlyArray<TestObject> = [
  { number: 100, body: '<</Type/OCG/Name(On)>>' },
  { number: 101, body: '<</Type/OCG/Name(Off)>>' },
];

// A coloured tiling pattern, object 110, whose 5 by 5 cell runs `cell`.
const tilingBody = (cell: string, resources = ''): string =>
  streamBody(`/PatternType 1/PaintType 1/TilingType 1/BBox[0 0 5 5]/XStep 5/YStep 5/Resources<<${resources}>>`, cell);
const tiling = (cell: string): ReadonlyArray<TestObject> => [{ number: 110, body: tilingBody(cell) }];
const PATTERN = '/Pattern<</P1 110 0 R>>';

// Groups 100, on, and 101, off, and 102, on; the membership dictionaries 103, of 102 and 100, and 104, whose visibility expression names 102 and, under Not, 101; and forms and an annotation under them.
const CLIP_LAYERS = '/OCProperties<</OCGs[100 0 R 101 0 R 102 0 R]/D<</OFF[101 0 R]>>>>';
const PROPERTIES = '/Properties<</On 100 0 R/Off 101 0 R/Third 102 0 R/M 103 0 R/V 104 0 R>>';
const layerForm = (number: number, dictionary: string, content: string): TestObject => ({
  number,
  body: streamBody(`/Type/XObject/Subtype/Form/BBox[0 0 100 100]${dictionary}`, content),
});
const CLIP_LAYER_OBJECTS: ReadonlyArray<TestObject> = [
  ...LAYER_OBJECTS,
  { number: 102, body: '<</Type/OCG/Name(Third)>>' },
  { number: 103, body: '<</Type/OCMD/OCGs[102 0 R 100 0 R]>>' },
  { number: 104, body: '<</Type/OCMD/OCGs[100 0 R]/VE[/And 102 0 R[/Not 101 0 R]]>>' },
  layerForm(120, '/OC 101 0 R', '1 1 5 5 re W n'),
  layerForm(121, '/OC 103 0 R/Resources<</XObject<</F 120 0 R>>>>', '/F Do 2 2 5 5 re W n'),
  layerForm(122, `/OC 101 0 R/Resources<<${PROPERTIES}${PATTERN}>>`, '/Pattern cs /P1 scn 0 0 9 9 re f'),
  layerForm(123, '/OC 101 0 R/Resources<</ExtGState<</S<</SMask<</S/Luminosity/G 125 0 R>>>>>>>>', '/S gs'),
  layerForm(124, '/OC 101 0 R', 'BT 7 Tr (A) Tj ET'),
  layerForm(125, '/Group<</S/Transparency/CS/DeviceGray>>', ''),
  layerForm(128, '', '1 1 5 5 re W n'),
  { number: 126, body: '<</Type/Annot/Subtype/Square/Rect[0 0 10 10]/F 4/OC 102 0 R/AP<</N 128 0 R>>>>' },
  ...tiling('3 3 1 1 re W n'),
];
// Each clip of a page, in order, as its kind and the object numbers of its groups.
const clipGroups = (
  content: string,
  options: WalkGeometryOptions = {},
  entries = '',
): ReadonlyArray<readonly [PaintClip['kind'], ...ReadonlyArray<number>]> => {
  const resources = `${PROPERTIES}/XObject<</F 120 0 R/Nested 121 0 R/Tiled 122 0 R/Masked 123 0 R/Text 124 0 R>>`;
  const { items } = walked(bytesOf({ content, resources, entries }, CLIP_LAYER_OBJECTS, CLIP_LAYERS), options);
  return items.flatMap(item =>
    item.operation === 'clip' ? [[item.clip.kind, ...item.optionalContentGroups.map(({ objectNumber }) => objectNumber)] as const] : [],
  );
};

// How many clips the walk of a page gives before it ends, and the reason of the ResourceLimitError that ends it. The page draws a form that only clips, under a membership dictionary that names one group `copies` times; OCProperties OCGs, its ON array and those names, read once for the form's visibility and again for its groups, count 1 + on + 2 × copies.
const clipsUntilRefused = (copies: number, on: number): readonly [number, string | undefined] => {
  const objects = [
    { number: 100, body: '<</Type/OCG/Name(A)>>' },
    { number: 103, body: `<</Type/OCMD/OCGs[${'100 0 R '.repeat(copies)}]>>` },
    layerForm(120, '/OC 103 0 R', ''),
  ];
  const catalog = `/OCProperties<</OCGs[100 0 R]/D<</ON[${'100 0 R '.repeat(on)}]>>>>`;
  const document = loadDocument(bytesOf({ content: '/F Do', resources: '/XObject<</F 120 0 R>>' }, objects, catalog), { maxObjectValues: 1_000_000 });
  let clips = 0;
  try {
    walkGeometry(document, 0, () => {
      clips++;
      return undefined;
    });
  } catch (error: unknown) {
    if (error instanceof ResourceLimitError) {
      return [clips, error.reason];
    }
    throw error;
  }
  return [clips, undefined];
};

describe('optional content groups', () => {
  it('names the groups of each paint and clip and of the sequences open at them as walkPaints does', () => {
    // Form 120 is under group Off (101) and opens On (100) again, which the page opened around it.
    const objects: ReadonlyArray<TestObject> = [
      ...LAYER_OBJECTS,
      {
        number: 120,
        body: streamBody(
          '/Type/XObject/Subtype/Form/BBox[0 0 100 100]/OC 101 0 R/Resources<</Properties<</On 100 0 R>>>>',
          '/OC /On BDC 0 0 10 10 re f EMC 0 0 5 5 re S',
        ),
      },
    ];
    const page: TestPage = { content: '/OC /On BDC 0 0 50 50 re W n /F Do EMC', resources: '/Properties<</On 100 0 R>>/XObject<</F 120 0 R>>' };
    const bytes = bytesOf(page, objects, LAYERS);
    const [on, off] = [pdfReference(100, 0), pdfReference(101, 0)];
    const { items } = walked(bytes);
    expect(items.map(item => [item.operation, item.optionalContentGroups, item.markedContent.map(sequence => sequence.optionalContentGroups)])).toStrictEqual([
      ['clip', [on], [[on]]],
      ['clip', [on, off], [[on]]],
      ['fill', [on, off], [[on], [on]]],
      ['stroke', [on, off], [[on]]],
    ]);
    const [painted, geometry] = both(bytes, {});
    expect(geometry).toStrictEqual(painted);
  });

  // ISO 32000-1:2008, 8.11.3.2 for marked content and 8.11.3.3 for a form's OC entry; 8.11.2.2, Table 99, for a membership dictionary, whose VE, where present, is read in place of OCGs.
  it.each<readonly [string, string, ReadonlyArray<readonly [PaintClip['kind'], ...ReadonlyArray<number>]>]>([
    ['a sequence, closed before the next clip', '/OC /Off BDC 0 0 1 1 re W n EMC 0 0 2 2 re W n', [['path', 101], ['path']]],
    ['nested sequences, the repeated group once', '/OC /On BDC /OC /Third BDC /OC /On BDC 0 0 1 1 re W n EMC EMC EMC', [['path', 100, 102]]],
    ["a form's OC entry, its BBox among them, and not the clip after the form", '/F Do 0 0 1 1 re W n', [['bbox', 101], ['path', 101], ['path']]],
    [
      'nested forms, outermost first',
      '/Nested Do',
      [
        ['bbox', 102, 100],
        ['bbox', 102, 100, 101],
        ['path', 102, 100, 101],
        ['path', 102, 100],
      ],
    ],
    [
      'a sequence around a form',
      '/OC /Third BDC /F Do EMC',
      [
        ['bbox', 102, 101],
        ['path', 102, 101],
      ],
    ],
    ['a membership dictionary, in the order of its OCGs', '/OC /M BDC 0 0 1 1 re W n EMC', [['path', 102, 100]]],
    ['a visibility expression, the group under Not among them', '/OC /V BDC 0 0 1 1 re W n EMC', [['path', 102, 101]]],
    [
      'the form whose fill a tiling pattern paints: its area, the cell and the clip in the cell',
      '/Tiled Do',
      [
        ['bbox', 101],
        ['pattern-fill', 101],
        ['bbox', 101],
        ['path', 101],
      ],
    ],
    [
      'the form that sets a soft mask, whose group is drawn under it',
      '/Masked Do',
      [
        ['bbox', 101],
        ['bbox', 101],
      ],
    ],
    [
      'the form that shows a text clip, here one that cannot be read',
      '/Text Do',
      [
        ['bbox', 101],
        ['glyphs', 101],
      ],
    ],
  ])('gives each clip the groups of %s', (_name, content, expected) => {
    expect(clipGroups(content)).toStrictEqual(expected);
  });

  it("gives the clips of an annotation's appearance the groups of the annotation's OC entry", () => {
    expect(clipGroups('', { annotations: 'printable' }, '/Annots[126 0 R]')).toStrictEqual([
      ['bbox', 102],
      ['path', 102],
    ]);
  });

  it('names the same groups in each mode that reads optional content, whatever it hides, and none with ignore', () => {
    const content = '/OC /On BDC /F Do EMC';
    const named = [
      ['bbox', 100, 101],
      ['path', 100, 101],
    ];
    expect([
      clipGroups(content, { optionalContent: 'default' }),
      clipGroups(content, { optionalContent: 'print' }),
      clipGroups(content, { optionalContent: { on: [pdfReference(101, 0)] } }),
      clipGroups(content, { optionalContent: 'ignore' }),
    ]).toStrictEqual([named, named, named, [['bbox'], ['path']]]);
  });

  it('counts the arrays it reads again for the groups of a clip against the 1,000,000 entries of optional-content-entries', { timeout: 60_000 }, () => {
    expect([clipsUntilRefused(499_999, 1), clipsUntilRefused(499_999, 2)]).toStrictEqual([
      [1, undefined],
      [0, 'optional-content-entries'],
    ]);
  });

  it('gives a clip and the paint after it one frozen list', () => {
    const objects = [...CLIP_LAYER_OBJECTS, layerForm(127, '/OC 101 0 R', '0 0 1 1 re W n 0 0 1 1 re f')];
    const { items } = walked(bytesOf({ content: '/OC /Third BDC /G Do EMC', resources: `${PROPERTIES}/XObject<</G 127 0 R>>` }, objects, CLIP_LAYERS));
    const [box, clip, fill] = items;
    expect([items.length, fill?.optionalContentGroups, Object.isFrozen(fill?.optionalContentGroups)]).toStrictEqual([
      3,
      [pdfReference(102, 0), pdfReference(101, 0)],
      true,
    ]);
    expect(box?.optionalContentGroups).toBe(fill?.optionalContentGroups);
    expect(clip?.optionalContentGroups).toBe(fill?.optionalContentGroups);
  });
});

// Each clip's kind and transform, and the warnings of what paints and clips are reported without.
const transforms = (page: TestPage, objects: ReadonlyArray<TestObject> = []): ReadonlyArray<unknown> => {
  const { items, walk } = walked(bytesOf(page, objects));
  return [items.flatMap(item => (item.operation === 'clip' ? [[item.clip.kind, item.transform]] : [])), walk.complete, warned(walk)];
};

describe('the transform of a clip event', () => {
  it("is the matrix in force at the clip, with a form's Matrix for its BBox and the paint's for a tiling pattern's area", () => {
    // 8.10.1: the form's Matrix [1 0 0 1 5 7] under [2 0 0 3 10 20] gives [2 0 0 3 20 41]. 8.7.3.1: the pattern's Matrix maps its cell to the page's space, whatever cm the paint is under.
    const objects = [
      { number: 100, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 9 9]/Matrix[1 0 0 1 5 7]', '0 0 1 1 re W n') },
      { number: 110, body: streamBody('/PatternType 1/PaintType 1/TilingType 1/BBox[0 0 5 5]/XStep 5/YStep 5/Matrix[4 0 0 5 1 2]/Resources<<>>', '') },
    ];
    const page = {
      content: 'q 2 0 0 3 10 20 cm 0 0 9 9 re W n /F Do /Pattern cs /P1 scn 0 0 1 1 re f BT 7 Tr /H 1 Tf (A) Tj ET Q 0 0 9 9 re W n',
      resources: `${PATTERN}/XObject<</F 100 0 R>>/Font<</H<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>>>`,
    };
    expect(transforms(page, objects)).toStrictEqual([
      [
        ['path', [2, 0, 0, 3, 10, 20]],
        ['bbox', [2, 0, 0, 3, 20, 41]],
        ['path', [2, 0, 0, 3, 20, 41]],
        ['pattern-fill', [2, 0, 0, 3, 10, 20]],
        ['bbox', [4, 0, 0, 5, 1, 2]],
        ['glyphs', [2, 0, 0, 3, 10, 20]],
        ['path', [1, 0, 0, 1, 0, 0]],
      ],
      true,
      [],
    ]);
  });

  it('is undefined where the matrix is not finite, with one warning, that of the path the clip lacks or its own', () => {
    expect(transforms({ content: `${overflowing(40)}0 0 1 1 re W n` })).toStrictEqual([[['path', undefined]], false, [['bad-operands', 'path']]]);
    // The path is mapped by the matrix at its first segment, which is finite.
    expect(transforms({ content: `0 0 1 1 re ${overflowing(40)}W n` })).toStrictEqual([[['path', undefined]], false, [['bad-operands', 'transform']]]);
  });

  it('is undefined in the cell of a tiling pattern that a paint under a matrix that is not finite draws, as that of a paint there', () => {
    const page = { content: `/Pattern cs /P1 scn ${overflowing(40)}0 0 1 1 re f`, resources: PATTERN };
    expect(transforms(page, tiling('0 0 1 1 re W n 0 0 1 1 re f'))).toStrictEqual([
      [
        ['pattern-fill', undefined],
        ['bbox', undefined],
        ['path', undefined],
      ],
      false,
      [
        ['bad-operands', undefined],
        ['bad-operands', 'path'],
        ['bad-operands', 'transform'],
        ['bad-operands', 'transform'],
        ['bad-operands', 'transform'],
      ],
    ]);
  });
});

// A paint's transparency groups as their object numbers, outermost first.
const groupNumbers = (paint: GeometryPaint | undefined): ReadonlyArray<number | undefined> | undefined =>
  paint?.transparencyGroups.map(({ reference }) => reference?.objectNumber);

describe('images and transparency groups', () => {
  it('gives an image and an image mask the image XObject each draws, one reference whatever name draws it, and an inline image none', () => {
    const document = loadDocument(bytesOf(IMAGES, IMAGE_OBJECTS));
    const paints: Array<GeometryPaint> = [];
    walkGeometry(document, 0, item => {
      if (isPaint(item)) {
        paints.push(item);
      }
      return undefined;
    });
    expect(paints.map(({ operation, inline, image }) => [operation, inline, image])).toStrictEqual([
      ['image', false, pdfReference(140, 0)],
      ['image', false, pdfReference(140, 0)],
      ['image-mask', false, pdfReference(141, 0)],
      ['image', true, undefined],
      ['fill', false, undefined],
    ]);
    // The reference reads the samples of the image the paint draws.
    const image = paints[0]?.image;
    expect(image === undefined ? undefined : [...document.imageRows(image)]).toStrictEqual([Uint8Array.of(0x80)]);
  });

  it('gives each paint the transparency groups drawing it, outermost first, with their alpha, blend mode, I and K, and none outside a group', () => {
    const { items, paints } = walked(bytesOf(NESTED_GROUPS, NESTED_GROUP_OBJECTS));
    const outerBox = items.find(item => item.operation === 'clip' && item.clip.kind === 'bbox');
    const box = outerBox?.operation === 'clip' ? outerBox.clip : undefined;
    // ISO 32000-1:2008, 11.6.6, Table 147: I and K; the alpha constant and blend mode in force at Do composite the group (11.6.4.4).
    const outer = { reference: pdfReference(130, 0), alpha: 0.5, isolated: false, knockout: true, blendMode: 'Normal', clip: undefined };
    const inner = { reference: pdfReference(131, 0), alpha: 0.25, isolated: true, knockout: true, blendMode: 'Multiply', clip: box };
    expect(paints.map(({ transparencyGroups }) => transparencyGroups)).toStrictEqual([[], [outer], [outer, inner], [outer]]);
    expect(paints.map(({ alpha }) => alpha)).toStrictEqual([1, 0.5, 0.125, 0.5]);
    const [page, before, nested, after] = paints;
    expect(box).toBeDefined();
    expect(nested?.transparencyGroups[1]?.clip).toBe(box);
    expect(nested?.transparencyGroups[0]).toBe(before?.transparencyGroups[0]);
    expect(after?.transparencyGroups).toBe(before?.transparencyGroups);
    const arrays = [page, before, nested].map(paint => paint?.transparencyGroups ?? []);
    expect([...arrays, ...arrays.flat()].every(value => Object.isFrozen(value))).toBe(true);
  });

  it('gives the paints of one draw of a group one entry, each draw its own, with the clip in force where it is drawn', () => {
    const objects = [{ number: 150, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 10 10]/Group<</S/Transparency>>', '0 0 1 1 re f 0 0 2 2 re f') }];
    const content = '0 0 50 50 re W n 0 0 1 1 re f /G Do 0 0 40 40 re W n 0 0 2 2 re f /G Do';
    const { items, paints } = walked(bytesOf({ content, resources: '/XObject<</G 150 0 R>>' }, objects));
    expect(summary(items)).toStrictEqual([
      'clip 0 path',
      'fill @ 0',
      'clip 1 bbox < 0',
      'fill @ 1 0',
      'fill @ 1 0',
      'clip 2 path < 0',
      'fill @ 2 0',
      'clip 3 bbox < 2 0',
      'fill @ 3 2 0',
      'fill @ 3 2 0',
    ]);
    const boxes = items.flatMap(item => (item.operation === 'clip' && item.clip.kind === 'bbox' ? [item.clip] : []));
    const [firstBefore, first, firstAgain, secondBefore, second, secondAgain] = paints;
    const [one, two] = [first?.transparencyGroups[0], second?.transparencyGroups[0]];
    expect([firstAgain?.transparencyGroups[0], secondAgain?.transparencyGroups[0]]).toStrictEqual([one, two]);
    expect(firstAgain?.transparencyGroups[0]).toBe(one);
    expect(secondAgain?.transparencyGroups[0]).toBe(two);
    expect(two).not.toBe(one);
    expect(two).toStrictEqual({ ...one, clip: secondBefore?.clip });
    expect(one?.clip).toBe(firstBefore?.clip);
    expect(one?.clip).toBe(boxes[0]?.parent);
    expect(two?.clip).toBe(secondBefore?.clip);
    expect(two?.clip).toBe(boxes[1]?.parent);
    expect(two?.clip).not.toBe(one?.clip);
  });

  it('gives a group whose BBox cannot be read the clip in force at its Do, the BBox of the form drawing it', () => {
    const objects = [
      { number: 160, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 10 10]/Resources<</XObject<</G 161 0 R>>>>', '/G Do') },
      { number: 161, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 10]/Group<</S/Transparency>>', '0 0 1 1 re f') },
    ];
    const { items, paints } = walked(bytesOf({ content: '/F Do', resources: '/XObject<</F 160 0 R>>' }, objects));
    expect(summary(items)).toStrictEqual(['clip 0 bbox', 'fill @ 0']);
    const [box] = items;
    expect(paints[0]?.transparencyGroups[0]?.clip).toBe(box?.operation === 'clip' ? box.clip : 'no clip event');
  });

  it("starts a soft mask's group and the groups it draws with no transparency groups around them, and gives a tiling cell those of its paint", () => {
    const objects = [
      {
        number: 170,
        body: streamBody(
          '/Type/XObject/Subtype/Form/BBox[0 0 10 10]/Group<</S/Transparency>>/Resources<</ExtGState<</SM<</SMask<</S/Luminosity/G 171 0 R>>>>>>/Pattern<</P 172 0 R>>>>',
          '/SM gs 0 0 1 1 re f /Pattern cs /P scn 0 0 4 4 re f',
        ),
      },
      {
        number: 171,
        body: streamBody(
          '/Type/XObject/Subtype/Form/BBox[0 0 10 10]/Group<</S/Transparency/CS/DeviceGray>>/Resources<</XObject<</N 173 0 R>>>>',
          '1 g 0 0 1 1 re f /N Do',
        ),
      },
      { number: 173, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 10 10]/Group<</S/Transparency>>', '0 0 1 1 re f') },
      { number: 172, body: streamBody('/PatternType 1/PaintType 1/TilingType 1/BBox[0 0 5 5]/XStep 5/YStep 5/Resources<<>>', '0 1 0 rg 0 0 5 5 re f') },
    ];
    const { paints } = walked(bytesOf({ content: '/G Do', resources: '/XObject<</G 170 0 R>>' }, objects));
    expect(paints.map(paint => [paint.sources.at(-1)?.kind, groupNumbers(paint)])).toStrictEqual([
      ['soft-mask', []],
      ['form', [173]],
      ['form', [170]],
      ['tiling-pattern', [170]],
    ]);
    expect(paints[3]?.transparencyGroups).toBe(paints[2]?.transparencyGroups);
  });

  it("gives a tiling cell's paints the alpha constant and blend mode of the paint that draws the cell, which no entry gives", () => {
    // ISO 32000-1:2008, 11.6.7: the cell is an implicit non-isolated group composited at the alpha constant and blend mode of the paint that draws it, here 0.5 and Multiply inside group 170 drawn at 0.25 and Normal.
    const objects = [
      {
        number: 170,
        body: streamBody(
          '/Type/XObject/Subtype/Form/BBox[0 0 10 10]/Group<</S/Transparency>>/Resources<</ExtGState<</B<</ca 0.5/BM/Multiply>>>>/Pattern<</P 172 0 R>>>>',
          '/B gs /Pattern cs /P scn 0 0 4 4 re f',
        ),
      },
      { number: 172, body: streamBody('/PatternType 1/PaintType 1/TilingType 1/BBox[0 0 5 5]/XStep 5/YStep 5/Resources<<>>', '0 1 0 rg 0 0 5 5 re f') },
    ];
    const { paints } = walked(bytesOf({ content: '/A gs /G Do', resources: '/XObject<</G 170 0 R>>/ExtGState<</A<</ca 0.25>>>>' }, objects));
    expect(
      paints.map(paint => [
        paint.sources.at(-1)?.kind,
        paint.alpha,
        paint.blendMode,
        paint.transparencyGroups.map(({ alpha, blendMode }) => [alpha, blendMode]),
      ]),
    ).toStrictEqual([['tiling-pattern', 0.125, 'Multiply', [[0.25, 'Normal']]]]);
  });

  it("gives a tiling cell's paints the blend mode of the paint that draws the cell over that of a group the cell draws", () => {
    // ISO 32000-1:2008, 11.6.7: the cell, drawn at 0.25 and Multiply, encloses group 174, drawn at 0.5 and Screen, so Multiply composites what the group gives.
    const objects = [
      {
        number: 172,
        body: streamBody(
          '/PatternType 1/PaintType 1/TilingType 1/BBox[0 0 5 5]/XStep 5/YStep 5/Resources<</ExtGState<</S<</ca 0.5/BM/Screen>>>>/XObject<</G 174 0 R>>>>',
          '/S gs /G Do',
        ),
      },
      { number: 174, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 10 10]/Group<</S/Transparency>>', '0 1 0 rg 0 0 1 1 re f') },
    ];
    const { paints } = walked(
      bytesOf({ content: '/A gs /Pattern cs /P scn 0 0 4 4 re f', resources: '/Pattern<</P 172 0 R>>/ExtGState<</A<</ca 0.25/BM/Multiply>>>>' }, objects),
    );
    expect(
      paints.map(paint => [
        paint.sources.at(-1)?.kind,
        paint.alpha,
        paint.blendMode,
        paint.transparencyGroups.map(({ alpha, blendMode }) => [alpha, blendMode]),
      ]),
    ).toStrictEqual([['form', 0.125, 'Multiply', [[0.5, 'Screen']]]]);
  });

  it('gives the paints of a tiling cell the paint drawing it: its alpha constant and overprint, and the fill its operator gave before a stroke', () => {
    const page = {
      content:
        '/A gs /Pattern CS /P1 SCN 0 0 4 4 re B 0 0 4 4 re f 0 0 4 4 re S BT /F1 10 Tf 2 Tr (a) Tj ET /Pattern cs /P1 scn 0 0 4 4 re B /B gs 0 G 0 0 4 4 re B',
      resources: `${PATTERN}/ExtGState<</A<</ca 0.75/CA 0.5/OP true/op false>>/B<</OP false/op true>>>>/Font<</F1<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>>>`,
    };
    const { paints } = walked(bytesOf(page, tiling('0 0 5 5 re f 0 0 2 2 re f')));
    // The stroke of S follows no fill of its own operator, nor does one whose operator fills in a tiling pattern's colour too, whose fill is no paint.
    const stroked = { alphaConstant: 0.5, overprint: true };
    expect(paints.map(({ sequence, operation, cells }) => [sequence, operation, cells])).toStrictEqual([
      [0, 'fill', []],
      [1, 'fill', [{ ...stroked, fill: 0 }]],
      [2, 'fill', [{ ...stroked, fill: 0 }]],
      [3, 'fill', []],
      [4, 'fill', [{ ...stroked, fill: undefined }]],
      [5, 'fill', [{ ...stroked, fill: undefined }]],
      [6, 'text-fill', []],
      [7, 'fill', [{ ...stroked, fill: 6 }]],
      [8, 'fill', [{ ...stroked, fill: 6 }]],
      [9, 'fill', [{ alphaConstant: 0.75, overprint: false, fill: undefined }]],
      [10, 'fill', [{ alphaConstant: 0.75, overprint: false, fill: undefined }]],
      [11, 'fill', [{ ...stroked, fill: undefined }]],
      [12, 'fill', [{ ...stroked, fill: undefined }]],
      [13, 'stroke', []],
      [14, 'fill', [{ alphaConstant: 0.75, overprint: true, fill: undefined }]],
      [15, 'fill', [{ alphaConstant: 0.75, overprint: true, fill: undefined }]],
    ]);
  });

  it('gives the cells a paint is drawn in, outermost first and one frozen entry for each draw, through the groups in them, and none to a soft mask', () => {
    const objects = [
      {
        number: 172,
        body: tilingBody(
          '0 0 1 1 re f /G Do /S gs 0 0 2 2 re f /I gs /Pattern cs /Q scn 0 0 3 3 re f',
          '/ExtGState<</S<</SMask<</S/Luminosity/G 175 0 R>>>>/I<</ca 0.25/op true>>>>/XObject<</G 174 0 R>>/Pattern<</Q 173 0 R>>',
        ),
      },
      { number: 173, body: tilingBody('0 0 1 1 re f') },
      { number: 174, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 10 10]/Group<</S/Transparency>>', '0 0 1 1 re f') },
      { number: 175, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 10 10]/Group<</S/Transparency/CS/DeviceGray>>', '0 0 1 1 re f') },
    ];
    const page = {
      content: '/A gs /Pattern cs /P scn 0 0 4 4 re f 0 0 4 4 re f 0 0 1 1 re W n 0 g 0 0 4 4 re f',
      resources: '/Pattern<</P 172 0 R>>/ExtGState<</A<</ca 0.5>>>>',
    };
    const { paints } = walked(bytesOf(page, objects));
    const outer = { alphaConstant: 0.5, overprint: false, fill: undefined };
    const inner = { alphaConstant: 0.25, overprint: true, fill: undefined };
    const drawn = [
      ['tiling-pattern', [outer]],
      ['form', [outer]],
      ['soft-mask', []],
      ['tiling-pattern', [outer]],
      ['tiling-pattern', [outer, inner]],
    ];
    expect(paints.map(paint => [paint.sources.at(-1)?.kind, paint.cells])).toStrictEqual([...drawn, ...drawn, ['page', []]]);
    const entries = paints.map(({ cells }) => cells[0]);
    expect([entries[1], entries[3], entries[4]].every(entry => entry === entries[0])).toBe(true);
    expect(entries[5]).not.toBe(entries[0]);
    expect(paints.flatMap(({ cells }) => [cells, ...cells]).every(value => Object.isFrozen(value))).toBe(true);
  });

  it('gives a Type 3 text paint, given only at the next paint after its group ends, the groups it was shown in', () => {
    const objects = [
      {
        number: 180,
        body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 100 100]/Group<</S/Transparency>>/Resources<</Font<</T3 181 0 R>>>>', 'BT /T3 12 Tf (a) Tj ET'),
      },
      {
        number: 181,
        // The code a names glyph b, which CharProcs lacks, so no procedure runs and the text paint waits for the next paint.
        body: '<</Type/Font/Subtype/Type3/FontBBox[0 0 1000 1000]/FontMatrix[0.001 0 0 0.001 0 0]/CharProcs<</a 182 0 R>>/Encoding<</Differences[97/b]>>/FirstChar 97/LastChar 97/Widths[1000]/Resources<<>>>>',
      },
      { number: 182, body: streamBody('', '1000 0 d0 0 0 1 1 re f') },
    ];
    const { paints } = walked(bytesOf({ content: '/G Do 0 0 1 1 re f', resources: '/XObject<</G 180 0 R>>' }, objects));
    expect(paints.map(paint => [paint.operation, groupNumbers(paint)])).toStrictEqual([
      ['text-fill', [180]],
      ['fill', []],
    ]);
  });
});

// What walkGeometry charges beyond walkPaints on a page with the spot space of SPOT_RESOURCES, which its paths add to in any space.
const chargedBeyondWalkPaints = (content: string): number => {
  const spent = (walk: typeof walkGeometry | typeof walkPaints): number => {
    const document = loadDocument(bytesOf({ content, resources: SPOT_RESOURCES }, SPOT_OBJECTS));
    const budget = createBudget([document]);
    budget.run(() => walk(document, 0, () => undefined));
    return budget.processedBytes.spent;
  };
  return spent(walkGeometry) - spent(walkPaints);
};

// Fills of a square in `space` at each of `tints`.
const tintedFills = (space: string, tints: ReadonlyArray<string>): string => `${space} cs ${tints.map(tint => `${tint} scn 0 0 1 1 re f`).join(' ')}`;

describe('full-tint alternates and alpha constants', () => {
  it('gives a Separation painted at tint 0.5 the alternate its tint transform gives at 1.0 (ISO 32000-1:2008, 8.6.6.4), one frozen object for the space', () => {
    const { paints } = walked(bytesOf({ content: '/S cs 0.5 scn 0 0 1 1 re f 0 0 2 2 re f', resources: SPOT_RESOURCES }, SPOT_OBJECTS));
    // The program gives 0.75 t², 0.5 t, 0 and 0.25: at 0.5 that is not half of what it gives at 1.0.
    expect(paints.map(paint => [paint.mark === 'none' ? undefined : paint.color?.alternate, paint.fullTintAlternate])).toStrictEqual([
      [cmyk([0.1875, 0.25, 0, 0.25]), cmyk([0.75, 0.5, 0, 0.25])],
      [cmyk([0.1875, 0.25, 0, 0.25]), cmyk([0.75, 0.5, 0, 0.25])],
    ]);
    const [first, second] = paints;
    expect(second?.fullTintAlternate).toBe(first?.fullTintAlternate);
    expect(Object.isFrozen(first?.fullTintAlternate)).toBe(true);
  });

  it('gives a Type 2 tint transform its C1, an Indexed space over a Separation that of the Separation (8.6.6.3), and an image none', () => {
    const page = {
      content: '/S cs 0.5 scn 0 0 1 1 re f /I cs 1 sc 0 0 1 1 re f /Im Do',
      resources: '/ColorSpace<</S 101 0 R/I[/Indexed 101 0 R 1<00FF>]>>/XObject<</Im 102 0 R>>',
    };
    const objects = [
      { number: 101, body: '[/Separation/Spot/DeviceCMYK<</FunctionType 2/Domain[0 1]/C0[0.25 0 0 0]/C1[0.5 0.75 0.125 1]/N 2>>]' },
      { number: 102, body: streamBody('/Type/XObject/Subtype/Image/Width 1/Height 1/BitsPerComponent 8/ColorSpace 101 0 R', '\u0080') },
    ];
    const { paints } = walked(bytesOf(page, objects));
    expect(paints.map(({ operation, fullTintAlternate }) => [operation, fullTintAlternate])).toStrictEqual([
      ['fill', cmyk([0.5, 0.75, 0.125, 1])],
      ['fill', cmyk([0.5, 0.75, 0.125, 1])],
      ['image', undefined],
    ]);
  });

  // An image drawn twice by the page and once by a form, each with the Default space its resource dictionary gives.
  it.each<[string, string, string, string, ReadonlyArray<unknown>]>([
    ['no Default space', '/DeviceCMYK', '', '', [undefined, undefined]],
    ['a Default space of another family', '/DeviceCMYK', defaultsOf('/DefaultRGB 201 0 R'), '', [undefined, undefined]],
    ['one the page gives, which a form without it leaves in doubt', '/DeviceCMYK', defaultsOf('/DefaultCMYK 201 0 R'), '', [iccSpace(4), 'unknown']],
    ['one both give', '/DeviceCMYK', defaultsOf('/DefaultCMYK 201 0 R'), defaultsOf('/DefaultCMYK 201 0 R'), [iccSpace(4), iccSpace(4)]],
    ['two that differ', '/DeviceCMYK', defaultsOf('/DefaultCMYK 201 0 R'), defaultsOf('/DefaultCMYK 202 0 R'), [iccSpace(4), 'unknown']],
    ['one the form alone gives', '/DeviceCMYK', '', defaultsOf('/DefaultCMYK 201 0 R'), [undefined, 'unknown']],
    ['one of three components', '/DeviceRGB', defaultsOf('/DefaultRGB 203 0 R'), defaultsOf('/DefaultRGB 203 0 R'), [iccSpace(3), iccSpace(3)]],
    ['one that is not ICCBased', '/DeviceGray', defaultsOf('/DefaultGray 204 0 R'), defaultsOf('/DefaultGray 204 0 R'), ['unknown', 'unknown']],
    ['a key given twice', '/DeviceCMYK', defaultsOf('/DefaultCMYK 201 0 R/DefaultCMYK 201 0 R'), defaultsOf('/DefaultCMYK 201 0 R'), ['unknown', 'unknown']],
    ['one that is null', '/DeviceCMYK', defaultsOf('/DefaultCMYK 299 0 R'), '', [undefined, undefined]],
    // 8.6.3: a space without parameters may be written as an array of its name alone.
    ...(['[/DeviceCMYK]', '[/Indexed[/DeviceCMYK]0<00000000>]', `[/Separation/A[/DeviceCMYK]${DEFAULT_TINT}]`] as const).map(
      (space): [string, string, string, string, ReadonlyArray<unknown>] => [
        `one both give, for the space ${space.slice(0, 26)}`,
        space,
        defaultsOf('/DefaultCMYK 201 0 R'),
        defaultsOf('/DefaultCMYK 201 0 R'),
        [iccSpace(4), iccSpace(4)],
      ],
    ),
    [
      'the base of an Indexed space',
      '[/Indexed/DeviceCMYK 0<00000000>]',
      defaultsOf('/DefaultCMYK 201 0 R'),
      defaultsOf('/DefaultCMYK 201 0 R'),
      [iccSpace(4), iccSpace(4)],
    ],
    [
      'a Separation alternate',
      `[/Separation/A/DeviceCMYK ${DEFAULT_TINT}]`,
      defaultsOf('/DefaultCMYK 201 0 R'),
      defaultsOf('/DefaultCMYK 201 0 R'),
      [iccSpace(4), iccSpace(4)],
    ],
    [
      'a DeviceN alternate',
      `[/DeviceN[/A]/DeviceCMYK ${DEFAULT_TINT}]`,
      defaultsOf('/DefaultCMYK 201 0 R'),
      defaultsOf('/DefaultCMYK 201 0 R'),
      [iccSpace(4), iccSpace(4)],
    ],
    ['a space that is no device space', '[/ICCBased 212 0 R]', defaultsOf('/DefaultCMYK 201 0 R'), defaultsOf('/DefaultCMYK 201 0 R'), [undefined, undefined]],
  ])('gives an image the space that replaces its device space (8.6.5.6), under %s', (_name, space, page, form, expected) => {
    const { paints } = walked(
      bytesOf({ content: '/Im Do /Im Do /F Do', resources: `/XObject<</Im 200 0 R/F 210 0 R>>${page}` }, [
        ...DEFAULT_SPACES,
        deviceImage(space),
        { number: 210, body: streamBody(`/Type/XObject/Subtype/Form/BBox[0 0 1 1]/Resources<</XObject<</Im 200 0 R>>${form}>>`, '/Im Do') },
      ]),
    );
    expect(paints.map(({ imageSubstitute }) => imageSubstitute)).toStrictEqual([expected[0], expected[0], expected[1]]);
  });

  it('gives an image of a glyph procedure the Default space the font gives, and a fill or an image mask none', () => {
    const font: ReadonlyArray<TestObject> = [
      {
        number: 110,
        body: '<</Type/Font/Subtype/Type3/FontBBox[0 0 1 1]/FontMatrix[1 0 0 1 0 0]/CharProcs<</a 111 0 R>>/Encoding<</Differences[97/a]>>/FirstChar 97/LastChar 97/Widths[1]/Resources<</XObject<</Im 200 0 R/M 141 0 R>>/ColorSpace<</DefaultCMYK 202 0 R>>>>>>',
      },
      { number: 111, body: streamBody('', '1 0 d0 /Im Do 0 0 0 1 k 0 0 1 1 re f /M Do') },
    ];
    const { paints } = walked(
      bytesOf({ content: 'BT /T3 1 Tf (a) Tj ET', resources: '/Font<</T3 110 0 R>>/ColorSpace<</DefaultCMYK 202 0 R>>' }, [
        ...DEFAULT_SPACES,
        ...IMAGE_OBJECTS,
        deviceImage('/DeviceCMYK'),
        ...font,
      ]),
    );
    expect(paints.map(({ operation, imageSubstitute }) => [operation, imageSubstitute])).toStrictEqual([
      ['image', iccSpace(4)],
      ['fill', undefined],
      ['image-mask', undefined],
    ]);
  });

  // ISO 32000-1:2008, 8.7.2 and 8.7.4: sh places a shading by the CTM, and a shading pattern by its Matrix and the space of the content stream that names it, whatever the CTM at the paint.
  it('gives a paint that shows a shading its reference or a copy of its dictionary, its matrix to the page and the space that replaces its own', () => {
    const direct = '<</ShadingType 2/ColorSpace/DeviceCMYK/Coords[0 0 1 0]/Function 220 0 R>>';
    const { paints } = walked(
      bytesOf(
        {
          content: 'q 2 0 0 3 10 5 cm /S sh /D sh /Pattern cs /P scn /Pattern CS /P SCN 0 0 1 1 re B Q /Pattern cs /T scn 0 0 1 1 re f 0 0 0 1 k 0 0 1 1 re f',
          resources: `/Shading<</S 221 0 R/D ${direct}>>/Pattern<</P<</PatternType 2/Matrix[4 0 0 4 1 1]/Shading 221 0 R>>/T<</PatternType 2/Shading ${direct}>>>>/ColorSpace<</DefaultCMYK 201 0 R>>`,
        },
        [
          ...DEFAULT_SPACES,
          { number: 220, body: '<</FunctionType 2/Domain[0 1]/C0[0 0 0 0]/C1[0 0 0 1]/N 1>>' },
          { number: 221, body: '<</ShadingType 2/ColorSpace/DeviceCMYK/Coords[0 0 1 0]/Function 220 0 R>>' },
        ],
      ),
    );
    const reference = { kind: 'reference', objectNumber: 221, generation: 0 };
    const [ctm, placed] = [
      [2, 0, 0, 3, 10, 5],
      [4, 0, 0, 4, 1, 1],
    ];
    expect(paints.map(({ operation, shading }) => [operation, shading?.shading.kind, shading?.pattern, shading?.transform, shading?.substitute])).toStrictEqual(
      [
        ['shading', 'reference', false, ctm, iccSpace(4)],
        ['shading', 'dictionary', false, ctm, iccSpace(4)],
        ['fill', 'reference', true, placed, iccSpace(4)],
        ['stroke', 'reference', true, placed, iccSpace(4)],
        ['fill', 'dictionary', true, [1, 0, 0, 1, 0, 0], iccSpace(4)],
        ['fill', undefined, undefined, undefined, undefined],
      ],
    );
    expect(paints[0]?.shading?.shading).toStrictEqual(reference);
  });

  it('says whether the ExtGState of a shading pattern composites it, and gives a paint of a d1 glyph the shading of the text', () => {
    const shading = '<</ShadingType 2/ColorSpace/DeviceCMYK/Coords[0 0 1 0]/Function<</FunctionType 2/Domain[0 1]/C0[0 0 0 0]/C1[0 0 0 1]/N 1>>>>';
    const states = [
      '',
      '/ExtGState<</ca 1/BM[/Unknown/Normal/Multiply]/SMask/None>>',
      '/ExtGState<</CA 0.5>>',
      '/ExtGState<</BM/Multiply>>',
      '/ExtGState<</SMask<</S/Alpha>>>>',
    ];
    const { paints } = walked(
      bytesOf({
        content: `/Pattern cs ${states.map((_, index) => `/P${String(index)} scn 0 0 1 1 re f`).join(' ')}`,
        resources: `/Pattern<<${states.map((state, index) => `/P${String(index)}<</PatternType 2/Shading ${shading}${state}>>`).join('')}>>`,
      }),
    );
    expect(paints.map(paint => paint.shading?.composited)).toStrictEqual([false, false, true, true, true]);
    const font: ReadonlyArray<TestObject> = [
      {
        number: 110,
        body: '<</Type/Font/Subtype/Type3/FontBBox[0 0 1 1]/FontMatrix[1 0 0 1 0 0]/CharProcs<</a 111 0 R>>/Encoding<</Differences[97/a]>>/FirstChar 97/LastChar 97/Widths[1]/Resources<<>>>>',
      },
      { number: 111, body: streamBody('', '1 0 0 0 1 1 d1 0 0 1 1 re S') },
    ];
    const glyph = walked(
      bytesOf(
        { content: '/Pattern cs /P scn BT /T3 1 Tf (a) Tj ET', resources: `/Font<</T3 110 0 R>>/Pattern<</P<</PatternType 2/Shading ${shading}>>>>` },
        font,
      ),
    );
    expect(glyph.paints.map(paint => [paint.operation, paint.shading?.pattern])).toStrictEqual([['stroke', true]]);
  });

  it('gives no shading for a pattern that names none, and no warning', () => {
    const { paints, walk } = walked(bytesOf({ content: '/Pattern cs /P scn 0 0 1 1 re f', resources: '/Pattern<</P<</PatternType 2/Shading 999 0 R>>>>' }));
    expect(paints.map(({ shading }) => shading)).toStrictEqual([undefined]);
    expect(walk.warnings.map(({ code }) => code)).not.toContain('bad-operands');
  });

  // The DeviceN space has one colorant and the tint transform of the Separations, so that only its family tells it apart.
  it('gives no full-tint alternate to DeviceN, DeviceCMYK and the colorants All and None', () => {
    const tint = '<</FunctionType 2/Domain[0 1]/C0[0 0 0 0]/C1[0.5 0.25 0 0]/N 1>>';
    const page = {
      content: '/N cs 1 scn 0 0 1 1 re f 0.5 0 0 0 k 0 0 1 1 re f /A cs 1 scn 0 0 1 1 re f /O cs 1 scn 0 0 1 1 re f /S cs 1 scn 0 0 1 1 re f',
      resources: `/ColorSpace<</N[/DeviceN[/A]/DeviceCMYK ${tint}]/A[/Separation/All/DeviceCMYK ${tint}]/O[/Separation/None/DeviceCMYK ${tint}]/S[/Separation/Spot/DeviceCMYK ${tint}]>>`,
    };
    const { paints } = walked(bytesOf(page));
    expect(paints.map(({ fullTintAlternate }) => fullTintAlternate)).toStrictEqual([undefined, undefined, undefined, undefined, cmyk([0.5, 0.25, 0, 0])]);
  });

  it('gives text in a Type 3 font none, whose glyph procedures give its colour (9.6.5)', () => {
    // Glyph b has no procedure, so the text paint is given in the fill colour with no glyph paints after it.
    const page = { content: '/S cs 0.5 scn 0 0 1 1 re f BT /T3 12 Tf (b) Tj ET', resources: `${SPOT_RESOURCES}/Font<</T3 110 0 R>>` };
    const font = [
      {
        number: 110,
        body: '<</Type/Font/Subtype/Type3/FontBBox[0 0 1000 1000]/FontMatrix[0.001 0 0 0.001 0 0]/CharProcs<<>>/Encoding<</Differences[98/b]>>/FirstChar 98/LastChar 98/Widths[1000]/Resources<<>>>>',
      },
    ];
    const { paints } = walked(bytesOf(page, [...SPOT_OBJECTS, ...font]));
    expect(paints.map(({ operation, fullTintAlternate }) => [operation, fullTintAlternate])).toStrictEqual([
      ['fill', cmyk([0.75, 0.5, 0, 0.25])],
      ['text-fill', undefined],
    ]);
  });

  // The transform gives the tint and the edited one 1 - 0.5 t, so that the full tint read before the edit, 1, differs from that read after it, 0.5; the second cs reads the space again.
  it('gives a colour set again after an edit of its tint transform during the walk the full tint of the edited transform', () => {
    const document = loadDocument(
      bytesOf({ content: '/S cs 0.25 sc 0 0 1 1 re f /S cs 0.25 sc 0 0 1 1 re f', resources: '/ColorSpace<</S[/Separation/Spot/DeviceGray 100 0 R]>>' }, [
        { number: 100, body: '<</FunctionType 2/Domain[0 1]/C0[0]/C1[1]/N 1>>' },
        { number: 102, body: '<</FunctionType 2/Domain[0 1]/C0[1]/C1[0.5]/N 1>>' },
      ]),
    );
    const colours: Array<ReadonlyArray<ReadonlyArray<number> | undefined>> = [];
    walkGeometry(document, 0, item => {
      if (isPaint(item)) {
        colours.push([item.mark === 'none' ? undefined : item.color?.alternate?.components, item.fullTintAlternate?.components]);
        if (colours.length === 1) {
          document.set(pdfReference(100, 0), document.get(pdfReference(102, 0)));
        }
      }
      return undefined;
    });
    expect(colours).toStrictEqual([
      [[0.25], [1]],
      [[0.875], [0.5]],
    ]);
  });

  it('evaluates the full tint once for a space however many paints and tints it has', () => {
    const spot = [chargedBeyondWalkPaints(tintedFills('/S', ['0.5'])), chargedBeyondWalkPaints(tintedFills('/S', ['0.5', '0.25', '0.125']))];
    const process = [
      chargedBeyondWalkPaints(tintedFills('/DeviceGray', ['0.5'])),
      chargedBeyondWalkPaints(tintedFills('/DeviceGray', ['0.5', '0.25', '0.125'])),
    ];
    expect(spot[0]).toBeGreaterThan(process[0] ?? Number.NaN);
    expect((spot[1] ?? 0) - (spot[0] ?? 0)).toBe((process[1] ?? 0) - (process[0] ?? 0));
  });

  it("gives each paint its own alpha constant, ca for a fill and CA for a stroke, without its groups' alphas (11.6.4.4)", () => {
    const objects = [
      {
        number: 103,
        body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 10 10]/Group<</S/Transparency>>/Resources<</ExtGState<</F<</ca 0.3>>>>>>', '/F gs 0 0 1 1 re f'),
      },
      {
        number: 104,
        body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 10 10]/Group<</S/Transparency>>/Resources<</ExtGState<</F<</ca 0.4>>>>>>', '/F gs 0 0 1 1 re f'),
      },
    ];
    const page = {
      content: 'q /G gs /A Do Q /B gs 0 0 1 1 re B q /Z gs /Zero Do Q',
      resources: '/XObject<</A 103 0 R/Zero 104 0 R>>/ExtGState<</G<</ca 0.7>>/B<</ca 0.5/CA 0.25>>/Z<</ca 0>>>>',
    };
    const { paints } = walked(bytesOf(page, objects));
    expect(
      paints.map(paint => [paint.operation, paint.alphaConstant, paint.alpha, paint.transparencyGroups.map(({ alpha }) => alpha), paint.mark]),
    ).toStrictEqual([
      ['fill', 0.3, 0.21, [0.7], 'color'],
      ['fill', 0.5, 0.5, [], 'color'],
      ['stroke', 0.25, 0.25, [], 'color'],
      ['fill', 0.4, 0, [0], 'none'],
    ]);
  });

  it("gives each paint its own blend mode, without its groups' or that of the paint drawing its tiling cell (11.3.5)", () => {
    const objects = [
      {
        number: 103,
        body: streamBody(
          '/Type/XObject/Subtype/Form/BBox[0 0 10 10]/Group<</S/Transparency>>/Resources<</ExtGState<</S<</BM/Screen>>>>>>',
          '0 0 1 1 re f /S gs 0 0 1 1 re f',
        ),
      },
      {
        number: 105,
        body: streamBody('/PatternType 1/PaintType 1/TilingType 1/BBox[0 0 5 5]/XStep 5/YStep 5/Resources<<>>', '0 0 5 5 re f'),
      },
      { number: 106, body: '<</Type/Annot/Subtype/Square/Rect[0 0 10 10]/F 4>>' },
    ];
    const page = {
      content: '/M gs /A Do 0 0 1 1 re f /Pattern cs /P scn 0 0 4 4 re f',
      resources: '/XObject<</A 103 0 R>>/Pattern<</P 105 0 R>>/ExtGState<</M<</BM/Multiply>>>>',
      entries: '/Annots[106 0 R]',
    };
    const { paints } = walked(bytesOf(page, objects), { annotations: 'printable' });
    expect(paints.map(paint => [paint.operation, paint.ownBlendMode, paint.blendMode])).toStrictEqual([
      ['fill', 'Normal', 'Multiply'],
      ['fill', 'Screen', 'Multiply'],
      ['fill', 'Multiply', 'Multiply'],
      ['fill', 'Normal', 'Multiply'],
      ['annotation', 'Normal', 'Normal'],
    ]);
  });

  it("gives a tiling cell's paint its own alpha constant, without that of the paint drawing the cell, and an annotation without an appearance 1", () => {
    const objects = [
      {
        number: 105,
        body: streamBody(
          '/PatternType 1/PaintType 1/TilingType 1/BBox[0 0 5 5]/XStep 5/YStep 5/Resources<</ExtGState<</C<</ca 0.25>>>>>>',
          '/C gs 0 0 5 5 re f',
        ),
      },
      { number: 106, body: '<</Type/Annot/Subtype/Square/Rect[0 0 10 10]/F 4>>' },
    ];
    const page = {
      content: '/A gs /Pattern cs /P scn 0 0 4 4 re f',
      resources: '/Pattern<</P 105 0 R>>/ExtGState<</A<</ca 0.5>>>>',
      entries: '/Annots[106 0 R]',
    };
    const { paints } = walked(bytesOf(page, objects), { annotations: 'printable' });
    expect(paints.map(paint => [paint.operation, paint.alphaConstant, paint.alpha, paint.transparencyGroups])).toStrictEqual([
      ['fill', 0.25, 0.125, []],
      ['annotation', 1, 1, []],
    ]);
  });
});

describe('clips', () => {
  it('gives a clip set before a layer to the paints of the next layer, and the parent clip after Q', () => {
    const content =
      'q 0 0 50 50 re W n /OC /On BDC 0 0 10 10 re f EMC /OC /Off BDC 0 0 5 5 re f q 1 1 8 8 re W n 2 2 3 3 re f Q 3 3 1 1 re f EMC Q 4 4 1 1 re f';
    const { items, paints } = walked(bytesOf({ content, resources: '/Properties<</On 100 0 R/Off 101 0 R>>' }, LAYER_OBJECTS, LAYERS));
    expect(summary(items)).toStrictEqual(['clip 0 path', 'fill @ 0', 'fill @ 0', 'clip 1 path < 0', 'fill @ 1 0', 'fill @ 0', 'fill @']);
    expect(paints.map(({ markedContent }) => markedContent.map(({ optionalContent }) => optionalContent))).toStrictEqual([
      ['visible'],
      ['hidden'],
      ['hidden'],
      ['hidden'],
      [],
    ]);
    expect(paints[0]?.clip).toBe(paints[1]?.clip);
    expect(paints[3]?.clip).toBe(paints[0]?.clip);
    const [first, , , second] = items;
    expect([first?.operation === 'clip' && first.clip.path, second?.operation === 'clip' && [second.hidden, second.clip.parent]]).toStrictEqual([
      { segments: 'mlllh', points: [0, 0, 50, 0, 50, 50, 0, 50], rule: 'nonzero' },
      [true, paints[0]?.clip],
    ]);
  });

  it('gives a clip set inside a hidden layer to the paints of the next layer', () => {
    // ISO 32000-1:2008, 8.11.3.1: hidden content still sets the clip.
    const content = '/OC /Off BDC 0 0 50 50 re W n EMC /OC /On BDC 0 0 10 10 re f EMC';
    const { items } = walked(bytesOf({ content, resources: '/Properties<</On 100 0 R/Off 101 0 R>>' }, LAYER_OBJECTS, LAYERS));
    expect(summary(items)).toStrictEqual(['clip 0 path', 'fill @ 0']);
    expect(items.map(item => (item.operation === 'clip' ? item.hidden : item.mark))).toStrictEqual([true, 'color']);
  });

  it('stops at a clip event its callback stops at', () => {
    const items: Array<GeometryClip | GeometryPaint> = [];
    const walk = walkGeometry(loadDocument(bytesOf({ content: '0 0 1 1 re W n 0 0 1 1 re f' })), 0, item => {
      items.push(item);
      return item.operation === 'clip' ? 'stop' : undefined;
    });
    expect([summary(items), walk.stopped, walk.paints]).toStrictEqual([['clip 0 path'], true, 0]);
  });

  it("gives a form's BBox as the first event inside the form, a new node at each draw, with the form's sources and marked content", () => {
    const objects = [...LAYER_OBJECTS, { number: 102, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 10 20]/Matrix[2 0 0 3 5 7]', '1 1 2 2 re f') }];
    const content = '0 0 50 50 re W n /OC /Off BDC /F Do EMC /F Do';
    const { items } = walked(bytesOf({ content, resources: '/XObject<</F 102 0 R>>/Properties<</Off 101 0 R>>' }, objects, LAYERS));
    expect(summary(items)).toStrictEqual(['clip 0 path', 'clip 1 bbox < 0', 'fill @ 1 0', 'clip 2 bbox < 0', 'fill @ 2 0']);
    const boxes = items.flatMap(item => (item.operation === 'clip' && item.clip.kind === 'bbox' ? [item] : []));
    expect(
      boxes.map(({ clip, sources, markedContent, hidden }) => ({
        path: clip.path,
        sources: sources.map(({ kind }) => kind),
        markedContent: markedContent.map(({ tag }) => tag),
        hidden,
      })),
    ).toStrictEqual([
      { path: { segments: 'mlllh', points: [5, 7, 25, 7, 25, 67, 5, 67], rule: 'nonzero' }, sources: ['page', 'form'], markedContent: ['OC'], hidden: true },
      { path: { segments: 'mlllh', points: [5, 7, 25, 7, 25, 67, 5, 67], rule: 'nonzero' }, sources: ['page', 'form'], markedContent: [], hidden: false },
    ]);
  });

  it('gives a W n clip an event and no paint, and a W f clip an event after its paint', () => {
    const { items, walk } = walked(bytesOf({ content: `${CTM}${TRIANGLE} W n ${TRIANGLE} h W f` }));
    expect([summary(items), walk.paints]).toStrictEqual([['clip 0 path', 'fill @ 0', 'clip 1 path < 0'], 1]);
    const [clipped, paint, filled] = items;
    expect(clipped?.operation === 'clip' && clipped.clip.path).toStrictEqual({ segments: 'mll', points: TRIANGLE_POINTS, rule: 'nonzero' });
    // A path the paint and its clip paint by one rule is one object.
    expect(filled?.operation === 'clip' && filled.clip.path).toBe(paint?.operation === 'fill' && paint.path);
  });

  it('gives a W* f clip the even-odd rule and its fill the nonzero rule', () => {
    const { items } = walked(bytesOf({ content: `${TRIANGLE} W* f` }));
    expect(items.map(item => (item.operation === 'clip' ? item.clip.path?.rule : item.path?.rule))).toStrictEqual(['nonzero', 'even-odd']);
  });

  it('gives the glyphs of text in render mode 7 at ET, each with its matrix from glyph space to the page, and the fill after it the clip', () => {
    // Trm for the first glyph is [10 0 0 10 0 0] × Tm = [0 10 -10 0 100 200]; the second is 5 text space units on, the width 500 at size 10 (ISO 32000-1:2008, 9.4.4).
    const resources = '/Font<</F1 120 0 R>>';
    const objects = [{ number: 120, body: '<</Type/Font/Subtype/Type1/BaseFont/Helvetica/FirstChar 65/LastChar 66/Widths[500 600]>>' }];
    const { items } = walked(bytesOf({ content: 'BT /F1 10 Tf 7 Tr 0 1 -1 0 100 200 Tm (AB) Tj ET 0 0 1 1 re f', resources }, objects));
    expect(summary(items)).toStrictEqual(['clip 0 glyphs', 'fill @ 0']);
    const [clip] = items;
    expect(clip?.operation === 'clip' && [clip.clip.path, clip.clip.line, clip.clip.glyphs]).toStrictEqual([
      undefined,
      undefined,
      [
        { font: '120.0', code: 65, cid: undefined, gid: undefined, matrix: [0, 0.01, -0.01, 0, 100, 200], positionKnown: true, outline: undefined },
        { font: '120.0', code: 66, cid: undefined, gid: undefined, matrix: [0, 0.01, -0.01, 0, 100, 205], positionKnown: true, outline: undefined },
      ],
    ]);
  });

  it('gives the glyphs of a CIDFontType2 font in a text clip the glyph index its CIDToGIDMap gives', () => {
    // ISO 32000-1:2008, 9.7.4.2, Table 117: the map gives CID n the glyph index in bytes 2n and 2n + 1, here 9 for CID 1 and 11 for CID 2, which an identity map would give as 1 and 2; the second glyph is 10 text space units on, the DW 1000 at size 10 (9.4.4).
    const objects = [
      { number: 120, body: '<</Type/Font/Subtype/Type0/BaseFont/Test/Encoding/Identity-H/DescendantFonts[121 0 R]>>' },
      {
        number: 121,
        body: '<</Type/Font/Subtype/CIDFontType2/BaseFont/Test/CIDSystemInfo<</Registry(Adobe)/Ordering(Identity)/Supplement 0>>/DW 1000/CIDToGIDMap 122 0 R>>',
      },
      { number: 122, body: streamBody('', '\u0000\u0007\u0000\u0009\u0000\u000b') },
    ];
    const { items } = walked(bytesOf({ content: 'BT /F1 10 Tf 7 Tr 0 1 -1 0 100 200 Tm <00010002> Tj ET', resources: '/Font<</F1 120 0 R>>' }, objects));
    expect(summary(items)).toStrictEqual(['clip 0 glyphs']);
    const [clip] = items;
    expect(clip?.operation === 'clip' && clip.clip.glyphs).toStrictEqual([
      { font: '120.0', code: 1, cid: 1, gid: 9, matrix: [0, 0.01, -0.01, 0, 100, 200], positionKnown: true, outline: undefined },
      { font: '120.0', code: 2, cid: 2, gid: 11, matrix: [0, 0.01, -0.01, 0, 100, 210], positionKnown: true, outline: undefined },
    ]);
  });

  it('gives text in a Type 3 font in render mode 7 its paints and no clip', () => {
    const { items } = walked(bytesOf({ content: 'BT /T3 12 Tf 7 Tr 10 10 Td (a) Tj ET 0 0 1 1 re f', resources: '/Font<</T3 110 0 R>>' }, TYPE3));
    expect(summary(items)).toStrictEqual(['fill @', 'fill @']);
  });

  it('gives a Type 3 text paint whose glyph procedure did not run before the BBox clip after it', () => {
    // Code 99 names no glyph procedure, so the text paint is given once the walk is past it; an annotation appearance's BBox clip, unlike W n, has no paint event of its own to show that.
    const objects = [
      ...TYPE3,
      { number: 100, body: '<</Type/Annot/Subtype/Square/Rect[0 0 10 10]/F 4/AP<</N 101 0 R>>>>' },
      { number: 101, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 10 10]', '0 0 1 1 re f') },
    ];
    const page = { content: 'BT /T3 12 Tf 10 10 Td (c) Tj ET', resources: '/Font<</T3 110 0 R>>', entries: '/Annots[100 0 R]' };
    const { items } = walked(bytesOf(page, objects), { annotations: 'printable' });
    expect(summary(items)).toStrictEqual(['text-fill @', 'clip 0 bbox', 'fill @ 0']);
  });

  it('gives a clip inside a Type 3 glyph procedure that ran, and no text paint for the glyph', () => {
    const objects = [
      {
        number: 110,
        body: '<</Type/Font/Subtype/Type3/FontBBox[0 0 1000 1000]/FontMatrix[0.001 0 0 0.001 0 0]/CharProcs<</a 111 0 R>>/Encoding<</Differences[97/a]>>/FirstChar 97/LastChar 97/Widths[1000]/Resources<<>>>>',
      },
      { number: 111, body: streamBody('', '1000 0 0 0 800 700 d1 0 0 400 400 re W n 0 0 800 700 re f') },
    ];
    const { items } = walked(bytesOf({ content: 'BT /T3 12 Tf 10 10 Td (a) Tj ET', resources: '/Font<</T3 110 0 R>>' }, objects));
    expect(summary(items)).toStrictEqual(['clip 0 path', 'fill @ 0']);
  });

  it('gives frozen nodes, numbered in the order they are given', () => {
    const { items } = walked(bytesOf({ content: 'q 0 0 9 9 re W n q 1 1 5 5 re W n Q 2 2 5 5 re W n 0 0 1 1 re f Q' }));
    const clips = items.flatMap(item => (item.operation === 'clip' ? [item.clip] : []));
    expect([clips.map(({ id }) => id), clips.map(({ parent }) => parent?.id), clips.every(node => Object.isFrozen(node))]).toStrictEqual([
      [0, 1, 2],
      [undefined, 0, 0],
      true,
    ]);
  });
});

// Helvetica as F1; T and U, Type 0 fonts whose Encodings are the predefined 90ms-RKSJ-H and the CMap 132, which maps the codes 0000 to 00FF itself and takes the others from 90ms-RKSJ-H; V, a Type 0 font without an Encoding; and the Type 3 fonts T3 and N, whose procedure e shows a string in T in mode 7 and leaves its text object open and whose procedure f has an ET alone.
const CLIP_FONTS: ReadonlyArray<TestObject> = [
  ...HELVETICA,
  ...TYPE3,
  { number: 130, body: '<</Type/Font/Subtype/Type0/BaseFont/Test/Encoding/90ms-RKSJ-H/DescendantFonts[133 0 R]>>' },
  { number: 131, body: '<</Type/Font/Subtype/Type0/BaseFont/Test/Encoding 132 0 R/DescendantFonts[133 0 R]>>' },
  {
    number: 132,
    body: streamBody(
      '/Type/CMap/CMapName/Embedded',
      '/90ms-RKSJ-H usecmap begincmap 1 begincodespacerange <0000> <FFFF> endcodespacerange 1 begincidrange <0000> <00FF> 0 endcidrange endcmap',
    ),
  },
  { number: 133, body: '<</Type/Font/Subtype/CIDFontType0/BaseFont/Test/CIDSystemInfo<</Registry(Adobe)/Ordering(Japan1)/Supplement 0>>/DW 1000>>' },
  { number: 134, body: '<</Type/Font/Subtype/Type0/BaseFont/Test/DescendantFonts[133 0 R]>>' },
  {
    number: 135,
    body: '<</Type/Font/Subtype/Type3/FontBBox[0 0 1000 1000]/FontMatrix[0.001 0 0 0.001 0 0]/CharProcs<</e 136 0 R/f 137 0 R>>/Encoding<</Differences[101/e/f]>>/FirstChar 101/LastChar 102/Widths[1000 1000]/Resources<</Font<</T 130 0 R>>>>>>',
  },
  { number: 136, body: streamBody('', '1000 0 d0 BT /T 40 Tf 7 Tr <82A0> Tj') },
  { number: 137, body: streamBody('', '1000 0 d0 ET') },
];
const CLIP_FONT_RESOURCES = '/Font<</F1 120 0 R/T3 110 0 R/T 130 0 R/U 131 0 R/V 134 0 R/N 135 0 R>>';

// A 90ms-RKSJ-H that maps the two codes of <82A082A2>.
const RKSJ = new TextEncoder().encode(
  '/CMapName /90ms-RKSJ-H def begincmap 1 begincodespacerange <8140> <9FFC> endcodespacerange 1 begincidrange <82A0> <82A2> 843 endcidrange endcmap',
);

// What the walk of `content` and a stroke after it reports: each item as `summary` gives it, the codes of each text clip's glyphs, whether the walk is complete, and its warnings that a clip is reported without something.
const textClipsOf = (content: string, options: WalkGeometryOptions = {}): ReadonlyArray<unknown> => {
  const { items, walk } = walked(bytesOf({ content: `${content} 5 5 50 50 re S`, resources: CLIP_FONT_RESOURCES }, CLIP_FONTS), options);
  return [
    summary(items),
    items.flatMap(item => (item.operation === 'clip' && item.clip.kind === 'glyphs' ? [item.clip.glyphs?.map(({ code }) => code)] : [])),
    walk.complete,
    warned(walk).filter(([, field]) => field !== undefined),
  ];
};

// `clips` text clips without glyphs, each inside the ones before it, and a fill under them.
const lostClips = (clips: number): Uint8Array =>
  bytesOf({ content: `${'BT /T 1 Tf 7 Tr <82A0> Tj ET '.repeat(clips)}0 0 1 1 re f`, resources: CLIP_FONT_RESOURCES }, CLIP_FONTS);

const LOST: ReadonlyArray<unknown> = [['clip 0 glyphs', 'stroke @ 0'], [undefined], false, [['font-unreadable', 'glyphs']]];

// ISO 32000-1:2008, 9.3.6: the outlines of every glyph shown in modes 4 to 7 are in the clip, so one with a string that cannot be read is not the clip of the strings that can.
describe('text clips with a string that cannot be read', () => {
  it.each([
    ['a predefined Encoding CMap no provider gives', 'BT /T 40 Tf 7 Tr 10 10 Td <82A082A2> Tj ET'],
    ['no Encoding CMap', 'BT /V 40 Tf 7 Tr 10 10 Td <82A0> Tj ET'],
    ['a code left to a CMap that the Encoding CMap uses and that is not available', 'BT /U 40 Tf 7 Tr 10 10 Td <82A0> Tj ET'],
    ['codes the Encoding CMap maps itself, which those of such a CMap could split otherwise', 'BT /U 40 Tf 7 Tr 10 10 Td <0001> Tj ET'],
    ['no font set', 'BT 7 Tr 10 10 Td (A) Tj ET'],
    ['a string before it that can be read', 'BT /F1 40 Tf 7 Tr 10 10 Td (A) Tj /T 40 Tf <82A0> Tj ET'],
    ['a string after it that can be read', 'BT /T 40 Tf 7 Tr 10 10 Td <82A0> Tj /F1 40 Tf (A) Tj ET'],
    ['a string in a TJ array', 'BT /T 40 Tf 7 Tr 10 10 Td [-100 <82A0>] TJ ET'],
  ])('gives the clip node of a text object with %s no glyphs, with a warning, and is not complete', (_name, content) => {
    expect(textClipsOf(content)).toStrictEqual(LOST);
  });

  it.each([
    [4, ['text-fill @']],
    [5, ['text-stroke @']],
    [6, ['text-fill @', 'text-stroke @']],
    [7, []],
  ])('gives the clip node of render mode %i no glyphs, after the paints of the text', (mode, painted) => {
    expect(textClipsOf(`BT /T 40 Tf ${String(mode)} Tr 10 10 Td <82A0> Tj ET`)).toStrictEqual([[...painted, 'clip 0 glyphs', 'stroke @ 0'], ...LOST.slice(1)]);
  });

  it.each([
    [0, ['text-fill @']],
    [3, []],
  ])('gives no clip node for a string shown in render mode %i, and is complete', (mode, painted) => {
    expect(textClipsOf(`BT /T 40 Tf ${String(mode)} Tr 10 10 Td <82A0> Tj ET`)).toStrictEqual([[...painted, 'stroke @'], [], true, []]);
  });

  it('gives the glyphs of the clipping strings where only one shown in another mode cannot be read', () => {
    expect(textClipsOf('BT /T 40 Tf 3 Tr 10 10 Td <82A0> Tj /F1 40 Tf 7 Tr (A) Tj ET')).toStrictEqual([['clip 0 glyphs', 'stroke @ 0'], [[65]], true, []]);
  });

  it.each([
    ['the Encoding CMap', 'T'],
    ['a CMap that the Encoding CMap uses', 'U'],
  ])('gives the glyphs of a string where the provider gives %s', (_name, font) => {
    const cmapProvider = { cmap: (name: string): Uint8Array | undefined => (name === '90ms-RKSJ-H' ? RKSJ : undefined) };
    expect(textClipsOf(`BT /${font} 40 Tf 7 Tr 10 10 Td <82A082A2> Tj ET`, { cmapProvider })).toStrictEqual([
      ['clip 0 glyphs', 'stroke @ 0'],
      [[33_440, 33_442]],
      true,
      [],
    ]);
  });

  // "If no glyphs are shown … no clipping shall occur"; a mode other than 3 has no effect on a Type 3 font.
  it.each([
    ['an empty string', 'BT /T 40 Tf 7 Tr 10 10 Td <> Tj ET', ['stroke @']],
    ['text in a Type 3 font alone', 'BT /T3 12 Tf 7 Tr 10 10 Td (a) Tj ET', ['fill @', 'stroke @']],
    ['a string before a second BT', 'BT /T 40 Tf 7 Tr 10 10 Td <82A0> Tj BT ET', ['stroke @']],
  ])('gives no clip node for a text object with %s, and is complete', (_name, content, items) => {
    expect(textClipsOf(content)).toStrictEqual([items, [], true, []]);
  });

  it('gives no clip node for text in a Type 3 font whose glyph procedure does not parse, which the font warns of', () => {
    const font =
      '<</Type/Font/Subtype/Type3/FontBBox[0 0 1 1]/FontMatrix[1 0 0 1 0 0]/CharProcs<</e 101 0 R>>/Encoding<</Differences[101/e]>>/FirstChar 101/LastChar 101/Widths[1]>>';
    const { items, walk } = walked(
      bytesOf({ content: 'BT /N 12 Tf 7 Tr (e) Tj ET 5 5 50 50 re S', resources: '/Font<</N 100 0 R>>' }, [
        { number: 100, body: font },
        { number: 101, body: '<<<<' },
      ]),
    );
    expect([summary(items), walk.complete, walk.warnings.map(({ code }) => code)]).toStrictEqual([
      ['stroke @'],
      false,
      ['font-unreadable', 'renderers-differ'],
    ]);
  });

  it('says it of the text object that shows the string alone, and gives the next its glyphs', () => {
    const lost = 'BT /T 40 Tf 7 Tr 10 10 Td <82A0> Tj ET';
    const read = 'BT /F1 40 Tf 10 10 Td (A) Tj ET';
    expect(textClipsOf(`${lost} ${read}`)).toStrictEqual([
      ['clip 0 glyphs', 'clip 1 glyphs < 0', 'stroke @ 1 0'],
      [undefined, [65]],
      false,
      [['font-unreadable', 'glyphs']],
    ]);
    // ET without a BT ends no text object of its own.
    expect(textClipsOf(`${lost} ET`)).toStrictEqual(LOST);
  });

  it('says it of the stream that shows the string alone, whether its text object shows the glyph of that stream or is in its procedure', () => {
    expect(textClipsOf('BT /F1 40 Tf 7 Tr 10 10 Td (A) Tj /N 12 Tf (e) Tj ET')).toStrictEqual([['clip 0 glyphs', 'stroke @ 0'], [[65]], true, []]);
    expect(textClipsOf('BT /T 40 Tf 7 Tr 10 10 Td <82A0> Tj /N 12 Tf (f) Tj ET')).toStrictEqual(LOST);
  });

  it('keeps 8,192 clipping paths at once, those without glyphs among them, and throws clip-paths at one more, which walkPaints reads', () => {
    const atLimit = walked(lostClips(8192));
    expect([atLimit.walk.paints, atLimit.items.length - atLimit.paints.length]).toStrictEqual([1, 8192]);
    expect(refusedReason(lostClips(8193))).toBe('clip-paths');
    expect(readByWalkPaints(lostClips(8193))).toBe(true);
  });

  // Each node holds the 640 bytes of its copy and no glyph; the second q … Q holds its own after the first's is given back.
  it('counts a clip node without glyphs as held until Q', () => {
    const group = 'q BT /T 1 Tf 7 Tr <82A0> Tj ET BT <82A0> Tj ET Q ';
    const held = new HeldBytes({ maxBytes: 2 ** 40, reason: 'max-held-bytes', call: 'walkGeometry' });
    walkGeometryHeld(uncached(bytesOf({ content: `${group}${group}0 0 1 1 re f`, resources: CLIP_FONT_RESOURCES }, CLIP_FONTS)), 0, () => undefined, {}, held);
    expect([held.usedBytes, held.accounts.find(({ holder }) => holder === 'The clipping paths')?.peakBytes]).toStrictEqual([0, 1280]);
  });
});

describe('tiling patterns', () => {
  it('gives the area of a pattern fill before the stroke of B, which shares its path, and the cell its BBox under that area', () => {
    const { items, walk } = walked(bytesOf({ content: '/Pattern cs /P1 scn 0 0 1 RG 0 0 100 100 re B', resources: PATTERN }, tiling('0 1 0 rg 0 0 5 5 re f')));
    expect([summary(items), walk.paints]).toStrictEqual([['clip 0 pattern-fill', 'stroke @', 'clip 1 bbox < 0', 'fill @ 1 0'], 2]);
    const [area, stroke] = items;
    expect(area?.operation === 'clip' && [area.clip.path, area.clip.line]).toStrictEqual([
      { segments: 'mlllh', points: [0, 0, 100, 0, 100, 100, 0, 100], rule: 'nonzero' },
      undefined,
    ]);
    expect(area?.operation === 'clip' && area.clip.path).toBe(stroke?.operation === 'stroke' && stroke.path);
  });

  it('gives the area a clip in force at the paint as its parent, which the cell paints carry below it', () => {
    const content = 'q 0 0 50 50 re W n /Pattern cs /P1 scn 0 0 100 100 re f Q';
    const { items } = walked(bytesOf({ content, resources: PATTERN }, tiling('0 1 0 rg 0 0 5 5 re f')));
    expect(summary(items)).toStrictEqual(['clip 0 path', 'clip 1 pattern-fill < 0', 'clip 2 bbox < 1 0', 'fill @ 2 1 0']);
  });

  it('gives the area of a pattern whose cell paints nothing', () => {
    const { items, walk } = walked(bytesOf({ content: '/Pattern cs /P1 scn 0 0 100 100 re f', resources: PATTERN }, tiling('0 0 m n')));
    expect([summary(items), walk.paints]).toStrictEqual([['clip 0 pattern-fill', 'clip 1 bbox < 0'], 0]);
  });

  it('gives the area of a pattern stroke with its line', () => {
    const { items } = walked(bytesOf({ content: '/Pattern CS /P1 SCN 2 w 0 0 m 10 0 l S', resources: PATTERN }, tiling('0 1 0 rg 0 0 5 5 re f')));
    expect(summary(items)).toStrictEqual(['clip 0 pattern-stroke', 'clip 1 bbox < 0', 'fill @ 1 0']);
    const [area] = items;
    expect(area?.operation === 'clip' && [area.clip.path, area.clip.line]).toStrictEqual([
      { segments: 'ml', points: [0, 0, 10, 0], rule: 'nonzero' },
      { ...DEFAULT_LINE, width: 2 },
    ]);
  });

  it('gives the area of a pattern stroke of B after the fill, which shares its path', () => {
    const { items } = walked(bytesOf({ content: '1 0 0 rg /Pattern CS /P1 SCN 0 0 100 100 re B', resources: PATTERN }, tiling('0 1 0 rg 0 0 5 5 re f')));
    expect(summary(items)).toStrictEqual(['fill @', 'clip 0 pattern-stroke', 'clip 1 bbox < 0', 'fill @ 1 0']);
    const [fill, area] = items;
    expect(area?.operation === 'clip' && [area.clip.path, area.clip.line]).toStrictEqual([
      { segments: 'mlllh', points: [0, 0, 100, 0, 100, 100, 0, 100], rule: 'nonzero' },
      DEFAULT_LINE,
    ]);
    expect(area?.operation === 'clip' && area.clip.path).toBe(fill?.operation === 'fill' && fill.path);
  });

  it('gives each cell of a B filled and stroked in two patterns the area of its own operation', () => {
    const objects = [
      ...tiling('0 1 0 rg 0 0 5 5 re f'),
      { number: 111, body: streamBody('/PatternType 1/PaintType 1/TilingType 1/BBox[0 0 5 5]/XStep 5/YStep 5/Resources<<>>', '1 0 0 rg 0 0 4 4 re f') },
    ];
    const content = '/Pattern cs /P1 scn /Pattern CS /P2 SCN 0 0 100 100 re B';
    const { items, paints } = walked(bytesOf({ content, resources: '/Pattern<</P1 110 0 R/P2 111 0 R>>' }, objects));
    expect(summary(items)).toStrictEqual(['clip 0 pattern-fill', 'clip 1 pattern-stroke', 'clip 2 bbox < 0', 'fill @ 2 0', 'clip 3 bbox < 1', 'fill @ 3 1']);
    expect(paints.map(({ path }) => path?.points)).toStrictEqual([
      [0, 0, 5, 0, 5, 5, 0, 5],
      [0, 0, 4, 0, 4, 4, 0, 4],
    ]);
  });

  it('counts the path a pattern fill and its W clip share once, and gives both one object, though the cell BBox comes between them', () => {
    // The area's 4 points and the BBox's 4: 12 would pass a walk that projected the W clip's path again.
    const bytes = bytesOf({ content: '/Pattern cs /P1 scn 0 0 100 100 re W f', resources: PATTERN }, tiling('0 0 m n'));
    const { items } = walked(bytes, { maxPathPoints: 8 });
    expect(summary(items)).toStrictEqual(['clip 0 pattern-fill', 'clip 1 bbox < 0', 'clip 2 path']);
    const [area, , clip] = items;
    expect(area?.operation === 'clip' && area.clip.path).toStrictEqual({ segments: 'mlllh', points: [0, 0, 100, 0, 100, 100, 0, 100], rule: 'nonzero' });
    expect(clip?.operation === 'clip' && clip.clip.path).toBe(area?.operation === 'clip' && area.clip.path);
    expect(() => walked(bytes, { maxPathPoints: 7 })).toThrow(expect.objectContaining({ reason: 'max-path-points' }));
    expect(() => walked(bytes, { maxPathPoints: 7 })).toThrow(ResourceLimitError);
  });

  it('gives the area event the marked content and visibility of the content around it', () => {
    const content = '/OC /Off BDC /Pattern cs /P1 scn 0 0 100 100 re f EMC 0 0 10 10 re f';
    const resources = `${PATTERN}/Properties<</Off 101 0 R>>`;
    const { items } = walked(bytesOf({ content, resources }, [...LAYER_OBJECTS, ...tiling('0 1 0 rg 0 0 5 5 re f')], LAYERS));
    expect(summary(items)).toStrictEqual(['clip 0 pattern-fill', 'clip 1 bbox < 0', 'fill @ 1 0', 'clip 2 pattern-fill', 'clip 3 bbox < 2', 'fill @ 3 2']);
    const areas = items.flatMap(item => (item.operation === 'clip' && item.clip.kind === 'pattern-fill' ? [item] : []));
    expect(areas.map(({ hidden, markedContent }) => [hidden, markedContent.map(({ tag }) => tag)])).toStrictEqual([
      [true, ['OC']],
      [false, []],
    ]);
  });

  it('gives text in a pattern colour no area, and its cell the clip in force at the show', () => {
    const resources = `${PATTERN}/Font<</F1<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>>>`;
    const content = '0 0 50 50 re W n /Pattern cs /P1 scn BT /F1 12 Tf (A) Tj ET';
    const { items } = walked(bytesOf({ content, resources }, tiling('0 1 0 rg 0 0 5 5 re f')));
    expect(summary(items)).toStrictEqual(['clip 0 path', 'clip 1 bbox < 0', 'fill @ 1 0']);
  });

  it("keeps a soft mask group's clips apart from the clip of the cell it is set in", () => {
    const objects = [
      {
        number: 110,
        body: streamBody(
          '/PatternType 1/PaintType 1/TilingType 1/BBox[0 0 5 5]/XStep 5/YStep 5/Resources<</ExtGState<</SM<</SMask<</S/Luminosity/G 111 0 R>>>>>>>>',
          '/SM gs 0 1 0 rg 0 0 5 5 re f',
        ),
      },
      { number: 111, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 100 100]/Group<</S/Transparency/CS/DeviceGray>>', `1 g ${TRIANGLE} f`) },
    ];
    const { items } = walked(bytesOf({ content: '/Pattern cs /P1 scn 0 0 100 100 re f', resources: PATTERN }, objects));
    expect(summary(items)).toStrictEqual(['clip 0 pattern-fill', 'clip 1 bbox < 0', 'clip 2 bbox', 'fill @ 2', 'fill @ 1 0']);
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
  it('reports each point as its matrix maps its operands, or no path where one is not finite, with the segments of Table 59', async () => {
    await fc.assert(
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
