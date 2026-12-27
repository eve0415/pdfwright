import type {
  Artboard,
  Coordinate,
  Fill,
  Gradient,
  GradientStop,
  IllustratorDocument,
  Item,
  Layer,
  LinearGradient,
  PathItem,
  RasterBounds,
  RasterItem,
  RasterMatrix,
  Point,
  SpotColor,
  Subpath,
} from './illustratorDocument.ts';
import type { ImagePlane } from '@pdfwright/core';

import { UnsupportedFeatureError, ValidationError, createDocument, createImagePlaneEncoder, mm, pdfDate } from '@pdfwright/core';
import { describe, expect, it } from 'vitest';

import { IllustratorValidationError } from '../error/illustratorValidationError.ts';
import { writeNative } from '../native/writeNative.ts';
import { drawPage } from '../page/drawPage.ts';
import { writeIllustratorPdf } from '../writeIllustratorPdf.ts';

import { validateDocument } from './validateDocument.ts';

const date = pdfDate({ year: 2026, month: 9, day: 28, hour: 12, minute: 0, second: 0, offset: 'Z' });
const spot: SpotColor = { name: 'White', alternate: { space: 'cmyk', components: [0, 0, 0, 0] } };
const square: Subpath = {
  start: [0, 0],
  segments: [
    { kind: 'line', to: [10, 0] },
    { kind: 'line', to: [10, 10] },
    { kind: 'line', to: [0, 10] },
  ],
};
const path: PathItem = { kind: 'path', geometry: { subpaths: [square] }, fill: { paint: { kind: 'spot', spot } } };
const raster: RasterItem & { readonly bounds: RasterBounds } = {
  kind: 'raster',
  width: 2,
  height: 1,
  bounds: { x: 0, y: 0, width: mm(10), height: mm(5) },
  color: { space: 'cmyk', samples: new Uint8Array(8) },
  alpha: new Uint8Array([255, 0]),
};
const layer: Layer = { name: 'Artwork', items: [path, raster] };
const board: Artboard = { width: mm(100), height: mm(70) };
const document: IllustratorDocument = {
  artboards: [board],
  layers: [layer],
  lastModified: date,
};
const validates =
  (candidate: IllustratorDocument): (() => void) =>
  () => {
    validateDocument(candidate);
  };

const corrupt = (source: IllustratorDocument, key: keyof IllustratorDocument, value: unknown): IllustratorDocument => {
  const candidate = { ...source };
  Object.defineProperty(candidate, key, { value, enumerable: true });
  return candidate;
};

// A String object, which a JavaScript caller can pass where a string is expected.
const boxed = (value: string): object => Reflect.construct(String, [value]);

const withItems = (items: ReadonlyArray<Item>, artboard: Artboard = board): IllustratorDocument => ({
  ...document,
  artboards: [artboard],
  layers: [{ name: 'A', items }],
});
const withUntypedItems = (items: ReadonlyArray<unknown>): IllustratorDocument => corrupt(document, 'layers', [{ name: 'A', items }]);
const fillPath = (fill: Fill): PathItem => ({ kind: 'path', geometry: { subpaths: [square] }, fill });
const spotPath = (color: SpotColor, tint?: number): PathItem =>
  fillPath({ paint: tint === undefined ? { kind: 'spot', spot: color } : { kind: 'spot', spot: color, tint } });
const withMiterLimit = (miterLimit: number): IllustratorDocument =>
  withItems([{ ...path, stroke: { paint: { kind: 'process', cmyk: [0, 0, 0, 1] }, width: 2, miterLimit } }]);
// A path whose one segment runs from the start back to the origin, so the start is the only coordinate that can be wrong.
const withStart = (x: unknown, y: unknown, artboard: Artboard = board): IllustratorDocument =>
  corrupt({ ...document, artboards: [artboard] }, 'layers', [
    { name: 'A', items: [{ ...path, geometry: { subpaths: [{ start: [x, y], segments: [{ kind: 'line', to: [0, 0] }] }] } }] },
  ]);
const bled = (width: number, height: number, bleed: unknown): IllustratorDocument => corrupt({ ...document, artboards: [{ width, height }] }, 'bleed', bleed);
const placed = (width: number, height: number): RasterItem => ({ ...raster, bounds: { x: 8232, y: 8282, width, height } });

const byMatrix = (matrix: RasterMatrix, width = 2, height = 1): RasterItem => ({
  kind: 'raster',
  width,
  height,
  matrix,
  color: { space: 'cmyk', samples: new Uint8Array(width * height * 4) },
  alpha: new Uint8Array(width * height),
});

const planeOf = (width: number, height: number, components: 1 | 3 | 4): ImagePlane => {
  const encoder = createImagePlaneEncoder({ width, height, components });
  encoder.push(new Uint8Array(width * height * components));
  return encoder.finish();
};

const tinted = (name: string, cmyk: readonly [number, number, number, number], length = 2): RasterItem => ({
  ...raster,
  color: { space: 'process', swatch: { name, cmyk }, samples: new Uint8Array(length) },
});

// The validator reports model errors as ValidationError with a typed reason and unsupported fields or kinds as UnsupportedFeatureError; anything else names the error it threw.
const outcomeOf = (candidate: IllustratorDocument): string => {
  try {
    validateDocument(candidate);
    return 'accepted';
  } catch (error) {
    if (error instanceof UnsupportedFeatureError) {
      return 'unsupported';
    }
    if (error instanceof IllustratorValidationError && error.illustratorReason === 'illustrator-model') {
      return 'model';
    }
    if (error instanceof IllustratorValidationError && error.illustratorReason === 'illustrator-spot-identity') {
      return 'spot-identity';
    }
    return `other: ${String(error)}`;
  }
};

const nested = (levels: number): Item => {
  let item: Item = path;
  for (let index = 0; index < levels; index++) {
    item = { kind: 'group', items: [item] };
  }
  return item;
};

const gray = (count: number) => withItems([{ ...raster, color: { space: 'gray', samples: new Uint8Array(count) } }]);
describe('illustrator document validation', () => {
  it('counts clipping groups toward the 128-level nesting limit', () => {
    let item: Item = path;
    for (let depth = 0; depth < 128; depth++) {
      item = { kind: 'clipGroup', clip: path.geometry, items: [item] };
    }
    expect(validates(withItems([item]))).not.toThrow();
    const validate = validates(withItems([{ kind: 'clipGroup', clip: path.geometry, items: [item] }]));
    expect(validate).toThrow(ValidationError);
    expect(validate).toThrow(expect.objectContaining({ illustratorReason: 'illustrator-model' }));
  });

  it.each([path, raster])('checks object transparency on a $kind before drawing', item => {
    for (const opacity of [0, 1]) {
      expect(outcomeOf(withItems([{ ...item, transparency: { opacity } }]))).toBe('accepted');
    }
    for (const opacity of [-0.01, 1.01]) {
      expect(outcomeOf(withItems([{ ...item, transparency: { opacity } }]))).toBe('model');
    }
    for (const blendMode of ['Darken', 'Lighten', 'SoftLight', 'HardLight'] as const) {
      const validate = validates(withItems([{ ...item, transparency: { blendMode } }]));
      expect(validate).toThrow(UnsupportedFeatureError);
      expect(validate).toThrow(expect.objectContaining({ illustratorReason: 'illustrator-blend-mode' }));
    }
    // Alpha as shape alone, and an opacity the native copy writes as 1, draw as an opaque object does.
    for (const transparency of [{ alphaIsShape: true }, { opacity: 1 - 2 ** -40 }] as const) {
      expect(() => writeIllustratorPdf(withItems([{ ...item, transparency }]))).not.toThrow();
    }
    for (const transparency of [{ opacity: 0.999 }, { blendMode: 'Multiply', alphaIsShape: true }] as const) {
      const write = () => writeIllustratorPdf(withItems([{ ...item, transparency }]));
      expect(write).toThrow(UnsupportedFeatureError);
      expect(write).toThrow(expect.objectContaining({ illustratorReason: 'illustrator-object-transparency' }));
    }
  });

  it('accepts a CMYK artboard with a spot path and an alpha raster', () => {
    expect(validates(document)).not.toThrow();
  });

  it('accepts finite coordinates with bigint terms beyond Number range', () => {
    const huge = 10n ** 400n;
    const ten = { numerator: huge * 10n, denominator: huge };
    expect(
      validates({
        ...document,
        artboards: [{ width: ten, height: ten }],
        layers: [{ name: 'Artwork', items: [{ ...path, geometry: { subpaths: [{ ...square, start: [ten, 0] }] } }] }],
      }),
    ).not.toThrow();
  });

  it('accepts layer and item locks', () => {
    expect(validates({ ...document, layers: [{ ...layer, locked: true, items: [{ ...path, locked: true }] }] })).not.toThrow();
  });

  it('accepts repeated names and rejects controls in layer names', () => {
    expect(validates({ ...document, layers: [layer, layer] })).not.toThrow();
    expect(validates({ ...document, layers: [{ name: 'Bad\nname', items: [path] }] })).toThrow(ValidationError);
  });

  it('accepts distinct layer names whose XML identifiers collide and rejects lone surrogates', () => {
    expect(
      validates({
        ...document,
        layers: [
          { name: 'A B', items: [] },
          { name: 'A_B', items: [] },
          { name: 'A%', items: [] },
          { name: 'A_x25_', items: [] },
        ],
      }),
    ).not.toThrow();
    // Two different names whose XML identifiers collide: the underscore escapes to _x5f_ and each space becomes an underscore.
    const colliding: IllustratorDocument = {
      ...document,
      layers: [
        { name: 'A_', items: [] },
        { name: 'A x5f ', items: [] },
      ],
    };
    expect(validates(colliding)).not.toThrow();
    expect(validates({ ...document, layers: [{ name: '\uD800', items: [] }] })).toThrow(ValidationError);
  });

  it.each([
    { case: 'an artboard wider than the canvas', candidate: { ...document, artboards: [{ width: 16_384, height: 10 }] } },
    { case: 'a layer opacity above 1', candidate: { ...document, layers: [{ name: 'A', opacity: 1.1, items: [path] }] } },
    { case: 'an infinite coordinate', candidate: withItems([{ ...path, geometry: { subpaths: [{ ...square, start: [Infinity, 0] }] } }]) },
    { case: 'a short raster alpha plane', candidate: withItems([{ ...raster, alpha: new Uint8Array(1) }]) },
    { case: 'a path with neither fill nor stroke', candidate: withItems([{ kind: 'path', geometry: path.geometry }]) },
    { case: 'a CMYK component above 1', candidate: withItems([fillPath({ paint: { kind: 'process', cmyk: [1.1, 0, 0, 0] } })]) },
    { case: 'a CMYK component below 0', candidate: withItems([fillPath({ paint: { kind: 'process', cmyk: [0, 0, 0, -0.1] } })]) },
    { case: 'a spot alternate above 1', candidate: withItems([spotPath({ name: 'Varnish', alternate: { space: 'cmyk', components: [0, 0, 1.1, 0] } })]) },
    { case: 'a spot tint above 1', candidate: withItems([spotPath(spot, 1.1)]) },
  ])('rejects $case as an invalid model', ({ candidate }) => {
    expect(outcomeOf(candidate)).toBe('model');
  });

  it('gives caller validation failures a typed reason', () => {
    const invalid: Array<IllustratorDocument> = [
      { ...document, layers: [{ ...layer, name: '' }] },
      { ...document, layers: [{ ...layer, opacity: 2 }] },
      { ...document, layers: [{ ...layer, items: [{ ...raster, alpha: new Uint8Array(1) }] }] },
    ];
    for (const candidate of invalid) {
      expect(() => {
        validateDocument(candidate);
      }).toThrow(expect.objectContaining({ illustratorReason: 'illustrator-model' }));
    }
  });

  it('rejects oversized bleed, strokes and PDF colorant names before writing', () => {
    expect(validates({ ...document, artboards: [{ width: 100, height: 100 }], bleed: 1e9 })).toThrow(ValidationError);
    expect(
      validates({ ...document, layers: [{ name: 'A', items: [{ ...path, stroke: { paint: { kind: 'process', cmyk: [0, 0, 0, 1] }, width: 1e14 } }] }] }),
    ).toThrow(ValidationError);
    for (const nameBytes of [Uint8Array.of(0), new Uint8Array(128).fill(65)]) {
      expect(
        validates({ ...document, layers: [{ name: 'A', items: [{ ...path, fill: { paint: { kind: 'spot', spot: { ...spot, nameBytes } } } }] }] }),
      ).toThrow(ValidationError);
    }
  });

  it('rejects empty paths and raster scales that serialize as zero', () => {
    expect(validates({ ...document, layers: [{ name: 'A', items: [{ ...path, geometry: { subpaths: [{ start: [0, 0], segments: [] }] } }] }] })).toThrow(
      ValidationError,
    );
    expect(
      validates({ ...document, layers: [{ name: 'A', items: [{ kind: 'clipGroup', clip: { subpaths: [{ start: [0, 0], segments: [] }] }, items: [path] }] }] }),
    ).toThrow(ValidationError);
    const tiny = {
      ...raster,
      width: 1000,
      height: 1,
      bounds: { x: 0, y: 0, width: 1e-8, height: 1 },
      color: { space: 'cmyk' as const, samples: new Uint8Array(4000) },
      alpha: new Uint8Array(1000),
    };
    expect(validates({ ...document, layers: [{ name: 'A', items: [tiny] }] })).toThrow(ValidationError);
  });

  it('accepts several subpaths, either fill rule and quadratic segments', () => {
    const hole: Subpath = { start: [2, 2], segments: [{ kind: 'quadratic', control: [5, 8], to: [8, 2] }] };
    const compound: PathItem = { ...path, geometry: { subpaths: [square, hole], fillRule: 'evenodd' } };
    const clip: Item = { kind: 'clipGroup', clip: { subpaths: [square, hole], fillRule: 'nonzero' }, items: [path] };
    expect(validates({ ...document, layers: [{ name: 'A', items: [compound, clip] }] })).not.toThrow();
  });

  it('rejects a path without subpaths, an unknown fill rule or anchors value and unknown subpath fields', () => {
    expect(validates({ ...document, layers: [{ name: 'A', items: [{ ...path, geometry: { subpaths: [] } }] }] })).toThrow(ValidationError);
    const badRule = corrupt(document, 'layers', [{ name: 'A', items: [{ ...path, geometry: { subpaths: [square], fillRule: 'winding' } }] }]);
    expect(validates(badRule)).toThrow(ValidationError);
    const badAnchors = corrupt(document, 'layers', [{ name: 'A', items: [{ ...path, geometry: { subpaths: [{ ...square, anchors: 'smooth' }] } }] }]);
    expect(validates(badAnchors)).toThrow(ValidationError);
    expect(validates(badAnchors)).toThrow(expect.objectContaining({ illustratorReason: 'illustrator-model' }));
    const openSubpath = { ...path, geometry: { subpaths: [{ ...square, open: true }] } };
    expect(validates({ ...document, layers: [{ name: 'A', items: [openSubpath] }] })).toThrow(UnsupportedFeatureError);
    const arc = corrupt(document, 'layers', [
      { name: 'A', items: [{ ...path, geometry: { subpaths: [{ start: [0, 0], segments: [{ kind: 'arc', to: [1, 1] }] }] } }] },
    ]);
    expect(validates(arc)).toThrow(UnsupportedFeatureError);
  });

  it('reports deeply nested groups as a validation error', () => {
    expect(validates(withItems([nested(20_000)]))).toThrow(ValidationError);
  });

  it('accepts groups nested 128 levels deep and rejects 129', () => {
    expect(outcomeOf(withItems([nested(128)]))).toBe('accepted');
    expect(outcomeOf(withItems([nested(129)]))).toBe('model');
  });

  it('reports malformed bleed and non-boolean flags as validation errors', () => {
    const malformed: Array<IllustratorDocument> = [
      bled(100, 100, { top: 1 }),
      corrupt(document, 'layers', [{ ...layer, visible: 'false' }]),
      corrupt(document, 'layers', [{ ...layer, locked: 'true' }]),
      corrupt(document, 'layers', [{ ...layer, items: [{ ...path, fill: { ...path.fill, overprint: 'true' } }] }]),
      corrupt(document, 'layers', [{ ...layer, items: [{ kind: 'group', isolated: 'yes', items: [path] }] }]),
    ];
    for (const candidate of malformed) {
      expect(() => {
        validateDocument(candidate);
      }).toThrow(ValidationError);
    }
    const options = { compression: 'zstandard' as const };
    Object.defineProperty(options, 'compression', { value: 'unknown' });
    expect(() => writeIllustratorPdf(document, options)).toThrow(ValidationError);
  });

  // Values TypeScript's types refuse, which a caller without type checking or one reading JSON can pass.
  const untypedPath = (changes: object): IllustratorDocument => withUntypedItems([{ ...path, ...changes }]);
  const untypedSubpath = (changes: object): IllustratorDocument => untypedPath({ geometry: { subpaths: [{ ...square, ...changes }] } });
  const untypedDate = (changes: object): IllustratorDocument => corrupt(document, 'lastModified', { ...date, ...changes });
  it.each([
    { case: 'three process components', candidate: untypedPath({ fill: { paint: { kind: 'process', cmyk: [0, 0, 1] } } }) },
    { case: 'five process components', candidate: untypedPath({ stroke: { paint: { kind: 'process', cmyk: [0, 0, 1, 0, 0.5] }, width: 1 } }) },
    { case: 'no process components', candidate: untypedPath({ fill: { paint: { kind: 'process' } } }) },
    { case: 'a fill without a paint', candidate: untypedPath({ fill: {} }) },
    { case: 'a stroke without a paint', candidate: untypedPath({ stroke: { width: 1 } }) },
    { case: 'two layer colour channels', candidate: corrupt(document, 'layers', [{ ...layer, color: [1, 2] }]) },
    { case: 'four layer colour channels', candidate: corrupt(document, 'layers', [{ ...layer, color: [1, 2, 3, 4] }]) },
    { case: 'a layer colour that is not an array', candidate: corrupt(document, 'layers', [{ ...layer, color: 255 }]) },
    { case: 'a point of three numbers', candidate: untypedSubpath({ start: [0, 0, 0] }) },
    { case: 'a point of one number', candidate: untypedSubpath({ segments: [{ kind: 'line', to: [5] }] }) },
    { case: 'no point', candidate: untypedSubpath({ segments: [{ kind: 'line' }] }) },
    { case: 'an unknown segment anchor', candidate: untypedSubpath({ segments: [{ kind: 'line', to: [5, 5], anchor: 'smoth' }] }) },
    { case: 'a subpath without segments', candidate: untypedSubpath({ segments: undefined }) },
    { case: 'a segment that is not an object', candidate: untypedSubpath({ segments: ['line'] }) },
    { case: 'a group without items', candidate: withUntypedItems([{ kind: 'group' }]) },
    { case: 'a raster without a colour', candidate: withUntypedItems([{ ...raster, color: undefined }]) },
    { case: 'a date without fields', candidate: corrupt(document, 'lastModified', {}) },
    { case: 'month 13', candidate: untypedDate({ month: 13 }) },
    { case: 'a day its month does not have', candidate: untypedDate({ month: 2, day: 30 }) },
    { case: 'a date without a UTC offset', candidate: untypedDate({ offset: undefined }) },
    { case: 'a UTC offset of 24 hours', candidate: untypedDate({ offset: { sign: '+', hours: 24, minutes: 0 } }) },
  ])('refuses $case as a model error before anything is written', ({ candidate }) => {
    expect(outcomeOf(candidate)).toBe('model');
  });

  it('accepts a curve with a smooth anchor and a date at a UTC offset', () => {
    const curved = untypedSubpath({ segments: [{ kind: 'curve', control1: [1, 1], control2: [4, 1], to: [5, 5], anchor: 'smooth' }] });
    expect([outcomeOf(curved), outcomeOf(untypedDate({ offset: { sign: '+', hours: 9, minutes: 30 } }))]).toStrictEqual(['accepted', 'accepted']);
  });

  it('rejects conflicting spot definitions using the same colorant bytes', () => {
    const different: SpotColor = { name: 'White', alternate: { space: 'cmyk', components: [0, 0, 0, 0.5] } };
    const second: PathItem = { ...path, fill: { paint: { kind: 'spot', spot: different } } };
    expect(outcomeOf(withItems([path, second]))).toBe('spot-identity');
  });

  it('rejects unsupported artwork fields with a typed feature error', () => {
    const rgbDocument = { ...document, colorSpace: 'RGB' };
    const openPath = { ...path, open: true };
    const gradientPath = { ...path, gradient: { kind: 'linear' } };
    expect(validates(rgbDocument)).toThrow(UnsupportedFeatureError);
    expect(validates({ ...document, layers: [{ name: 'A', items: [openPath] }] })).toThrow(UnsupportedFeatureError);
    expect(validates({ ...document, layers: [{ name: 'A', items: [gradientPath] }] })).toThrow(UnsupportedFeatureError);
  });

  describe('artboard', () => {
    const sized = (width: number, height: number): IllustratorDocument => ({ ...document, artboards: [{ width, height }] });
    const second = (artboard: unknown): IllustratorDocument => corrupt(document, 'artboards', [board, artboard]);
    it.each([
      { case: 'width 0', candidate: sized(0, 100), outcome: 'model' },
      { case: 'width -1', candidate: sized(-1, 100), outcome: 'model' },
      { case: 'width 14400', candidate: sized(14_400, 100), outcome: 'accepted' },
      { case: 'width 14400.001', candidate: sized(14_400.001, 100), outcome: 'model' },
      { case: 'height 0', candidate: sized(100, 0), outcome: 'model' },
      { case: 'height -1', candidate: sized(100, -1), outcome: 'model' },
      { case: 'height 14400', candidate: sized(100, 14_400), outcome: 'accepted' },
      { case: 'height 14400.001', candidate: sized(100, 14_400.001), outcome: 'model' },
      { case: 'the name Board 1', candidate: { ...document, artboards: [{ ...board, name: 'Board 1' }] }, outcome: 'accepted' },
      { case: 'an empty name', candidate: { ...document, artboards: [{ ...board, name: '' }] }, outcome: 'model' },
      { case: 'a name with a line feed', candidate: { ...document, artboards: [{ ...board, name: 'Board\n1' }] }, outcome: 'model' },
      { case: 'an unknown field', candidate: corrupt(document, 'artboards', [{ ...board, orientation: 'portrait' }]), outcome: 'unsupported' },
      { case: 'no artboard', candidate: corrupt(document, 'artboards', []), outcome: 'model' },
      { case: 'artboards that are no array', candidate: corrupt(document, 'artboards', board), outcome: 'model' },
      { case: 'a first artboard at 0 0', candidate: { ...document, artboards: [{ ...board, x: 0, y: 0 }] }, outcome: 'accepted' },
      { case: 'a first artboard at 1 0', candidate: { ...document, artboards: [{ ...board, x: 1 }] }, outcome: 'model' },
      { case: 'a first artboard at 0 -1', candidate: { ...document, artboards: [{ ...board, y: -1 }] }, outcome: 'model' },
      { case: 'a second artboard away from 0 0', candidate: second({ x: -300, y: 25, width: 50, height: 40, name: 'Second' }), outcome: 'accepted' },
      { case: 'a second artboard of width 0', candidate: second({ x: 200, y: 0, width: 0, height: 40 }), outcome: 'model' },
      { case: 'a second artboard with a corner that is no coordinate', candidate: second({ x: '200', y: 0, width: 50, height: 40 }), outcome: 'model' },
      { case: 'a second artboard with an empty name', candidate: second({ width: 50, height: 40, name: '' }), outcome: 'model' },
      { case: 'a second artboard with an unknown field', candidate: second({ width: 50, height: 40, bleed: 3 }), outcome: 'unsupported' },
    ] as const)('gives $case the outcome $outcome', ({ candidate, outcome }) => {
      expect(outcomeOf(candidate)).toBe(outcome);
    });
  });

  describe('bleed', () => {
    const sides = { top: 1, right: 2, bottom: 3, left: 4 } as const;
    it.each([
      { case: 'a negative bleed', candidate: bled(100, 100, -1), outcome: 'model' },
      { case: 'a zero bleed', candidate: bled(100, 100, 0), outcome: 'accepted' },
      { case: 'different bleed on each side', candidate: bled(100, 100, sides), outcome: 'accepted' },
      { case: 'a negative left bleed', candidate: bled(100, 100, { ...sides, left: -1 }), outcome: 'model' },
      // Left plus right is 6 and top plus bottom is 4, so a limit summed over the wrong pair of sides gives the other outcome.
      { case: 'a page exactly 14400 wide with its bleed', candidate: bled(14_394, 100, sides), outcome: 'accepted' },
      { case: 'a page one point wider than 14400 with its bleed', candidate: bled(14_395, 100, sides), outcome: 'model' },
      { case: 'a page exactly 14400 tall with its bleed', candidate: bled(100, 14_396, sides), outcome: 'accepted' },
      { case: 'a page one point taller than 14400 with its bleed', candidate: bled(100, 14_397, sides), outcome: 'model' },
      { case: 'an exact-length bleed', candidate: bled(100, 100, mm(3)), outcome: 'accepted' },
      { case: 'a string bleed', candidate: bled(100, 100, '3'), outcome: 'model' },
      { case: 'bleed sides with an unknown side', candidate: bled(100, 100, { ...sides, inner: 1 }), outcome: 'unsupported' },
    ] as const)('gives $case the outcome $outcome', ({ candidate, outcome }) => {
      expect(outcomeOf(candidate)).toBe(outcome);
    });
  });

  // A field of the wrong type is a ValidationError that names the field, never a TypeError from code that assumed its type.
  it.each([
    { case: 'an artboard x of null', candidate: corrupt(document, 'artboards', [{ ...board, x: null }]), field: 'artboard x' },
    { case: 'an artboard y that is a string', candidate: corrupt(document, 'artboards', [{ ...board, y: '0' }]), field: 'artboard y' },
    { case: 'an artboard width of null', candidate: corrupt(document, 'artboards', [{ ...board, width: null }]), field: 'artboard width' },
    { case: 'an artboard name that is a number', candidate: corrupt(document, 'artboards', [{ ...board, name: 3 }]), field: 'artboard name' },
    { case: 'an artboard that is a number', candidate: corrupt(document, 'artboards', [3]), field: 'artboard' },
    { case: 'a layer name that is a number', candidate: corrupt(document, 'layers', [{ ...layer, name: 3 }]), field: 'layer name' },
    { case: 'a title that is a number', candidate: corrupt(document, 'title', 3), field: 'title' },
    { case: 'no layers', candidate: corrupt(document, 'layers', undefined), field: 'layers' },
    { case: 'layers that are a string', candidate: corrupt(document, 'layers', 'x'), field: 'layers' },
    { case: 'a layer without items', candidate: corrupt(document, 'layers', [{ name: 'A' }]), field: 'items' },
    { case: 'layer items that are a string', candidate: corrupt(document, 'layers', [{ name: 'A', items: 'x' }]), field: 'items' },
    { case: 'a layer item that is a number', candidate: corrupt(document, 'layers', [{ name: 'A', items: [3] }]), field: 'item' },
    { case: 'no lastModified', candidate: corrupt(document, 'lastModified', undefined), field: 'lastModified' },
  ])('refuses $case with ValidationError naming the field', ({ candidate, field }) => {
    expect(outcomeOf(candidate)).toBe('model');
    expect(validates(candidate)).toThrow(new RegExp(`^${field} `, 'u'));
  });

  describe('title', () => {
    it.each([
      { case: 'a space (U+0020)', title: ' ', outcome: 'accepted' },
      { case: 'a tilde (U+007E)', title: 'Box ~ lid', outcome: 'accepted' },
      { case: 'a unit separator (U+001F)', title: 'A\u001FB', outcome: 'model' },
      { case: 'a tab', title: 'A\tB', outcome: 'model' },
      { case: 'a delete (U+007F)', title: 'A\u007FB', outcome: 'model' },
      { case: 'the first code point past delete (U+0080)', title: 'A\u0080B', outcome: 'accepted' },
      { case: 'an accented letter', title: 'Café', outcome: 'accepted' },
      { case: 'kana and kanji', title: '型抜き（表面）', outcome: 'accepted' },
      { case: 'a character outside the Basic Multilingual Plane', title: 'Sheet 😀', outcome: 'accepted' },
      { case: 'the last code point (U+10FFFF)', title: '\u{10FFFF}', outcome: 'accepted' },
      { case: 'a lone high surrogate', title: 'A\uD83DB', outcome: 'model' },
      { case: 'a lone low surrogate', title: 'A\uDE00B', outcome: 'model' },
      { case: 'surrogates in the wrong order', title: '\uDE00\uD83D', outcome: 'model' },
    ] as const)('gives a title with $case the outcome $outcome', ({ title, outcome }) => {
      expect(outcomeOf({ ...document, title })).toBe(outcome);
    });

    it.each([
      { case: 'a control character', title: 'A\u001FB' },
      { case: 'a lone surrogate', title: 'A\uD83DB' },
    ])('refuses a title with $case with ValidationError naming the title', ({ title }) => {
      expect(validates({ ...document, title })).toThrow(ValidationError);
      expect(validates({ ...document, title })).toThrow(/^title /u);
    });

    // The first and last surrogate code units, each alone, and a pair in the wrong order.
    it.each([
      { case: 'a lone U+D800', title: 'A\uD800B' },
      { case: 'a lone U+DFFF', title: 'A\uDFFFB' },
      { case: 'a low surrogate before a high one', title: 'A\uDC00\uD800B' },
    ])('refuses a title with $case as a model error', ({ title }) => {
      expect(validates({ ...document, title })).toThrow(ValidationError);
      expect(validates({ ...document, title })).toThrow(expect.objectContaining({ illustratorReason: 'illustrator-model' }));
    });
  });

  describe('coordinates', () => {
    it.each([
      // −5 / −1 would be the valid coordinate 5, so only the denominator check rejects it.
      { case: 'a rational with a negative denominator', x: { numerator: -5n, denominator: -1n } },
      { case: 'a rational with a number numerator', x: { numerator: 1, denominator: 1n } },
      { case: 'NaN', x: Number.NaN },
      { case: 'a string', x: '5' },
    ])('rejects $case as a coordinate', ({ x }) => {
      expect(outcomeOf(withStart(x, 0))).toBe('model');
    });

    it('accepts a rational whose terms are both positive', () => {
      expect(outcomeOf(withStart({ numerator: 5n, denominator: 1n }, 0))).toBe('accepted');
    });

    it('accepts a 10-point rational whose numerator alone is beyond Number range', () => {
      expect(outcomeOf(withStart({ numerator: 10n ** 309n, denominator: 10n ** 308n }, 0))).toBe('accepted');
    });

    // A 100 × 200 artboard sits on the 16383-point Illustrator canvas with its origin at floor(8191.5 − 50) = 8141 points from the canvas's left edge and floor(8191.5 − 100) = 8091 points from its bottom edge.
    const artboard = { width: 100, height: 200 };
    it.each([
      { x: -8141, y: 0, outcome: 'accepted' },
      { x: -8141.5, y: 0, outcome: 'model' },
      { x: 8242, y: 0, outcome: 'accepted' },
      { x: 8242.5, y: 0, outcome: 'model' },
      { x: 0, y: -8091, outcome: 'accepted' },
      { x: 0, y: -8091.5, outcome: 'model' },
      { x: 0, y: 8292, outcome: 'accepted' },
      { x: 0, y: 8292.5, outcome: 'model' },
    ] as const)('gives a path point at ($x, $y) the outcome $outcome', ({ x, y, outcome }) => {
      expect(outcomeOf(withStart(x, y, artboard))).toBe(outcome);
    });

    // A second artboard's corners are native coordinates on the canvas the first places, so its lower-left corner and its upper-right one, x + 20 and y + 30, meet the same limits as a path point, but for the upper edge, which the top of the canvas bounds 1 pt lower.
    it.each([
      { x: -8141, y: 0, outcome: 'accepted' },
      { x: -8141.5, y: 0, outcome: 'model' },
      { x: 8222, y: 0, outcome: 'accepted' },
      { x: 8222.5, y: 0, outcome: 'model' },
      { x: 0, y: -8091, outcome: 'accepted' },
      { x: 0, y: -8091.5, outcome: 'model' },
      { x: 0, y: 8261, outcome: 'accepted' },
      { x: 0, y: 8261.5, outcome: 'model' },
    ] as const)('gives a 20 × 30 second artboard at ($x, $y) the outcome $outcome', ({ x, y, outcome }) => {
      expect(outcomeOf({ ...withItems([], artboard), artboards: [artboard, { x, y, width: 20, height: 30 }] })).toBe(outcome);
    });

    it.each([
      { width: 10, height: 10, outcome: 'accepted' },
      { width: 10.5, height: 10, outcome: 'model' },
      { width: 10, height: 10.5, outcome: 'model' },
    ] as const)('gives a raster at (8232, 8282) of $width × $height points the outcome $outcome', ({ width, height, outcome }) => {
      expect(outcomeOf(withItems([placed(width, height)], artboard))).toBe(outcome);
    });
  });

  describe('spot colours', () => {
    const glaze: SpotColor = { name: 'Amber Glaze', alternate: { space: 'rgb', components: [0, 1, 0.67], nativeCmyk: [1, 0, 0.24, 0.81] } };

    it.each([
      { definition: 'CMYK components', color: spot, vary: (delta: number) => ({ space: 'cmyk', components: [delta, 0, 0, 0] }) as const },
      {
        definition: 'RGB components',
        color: glaze,
        vary: (delta: number) => ({ space: 'rgb', components: [0, 1, 0.67 + delta], nativeCmyk: [1, 0, 0.24, 0.81] }) as const,
      },
      {
        definition: 'native CMYK components',
        color: glaze,
        vary: (delta: number) => ({ space: 'rgb', components: [0, 1, 0.67], nativeCmyk: [1, 0, 0.24, 0.81 + delta] }) as const,
      },
    ])('compares spot $definition at written precision', ({ color, vary }) => {
      const write = (delta: number): Uint8Array =>
        writeIllustratorPdf(withItems([spotPath(color, 0.375), spotPath({ ...color, alternate: vary(delta) }, 0.625)]), { fractionDigits: 10 });
      expect(write(0.000000000049)).toStrictEqual(write(0));
      const conflicting = () => write(0.000000000051);
      expect(conflicting).toThrow(ValidationError);
      expect(conflicting).toThrow(expect.objectContaining({ illustratorReason: 'illustrator-spot-identity' }));
    });

    it.each([
      { space: 'CMYK', alternate: (value: number) => ({ space: 'cmyk', components: [0.38, 0.57, 0.16, value] }) as const },
      { space: 'RGB', alternate: (value: number) => ({ space: 'rgb', components: [0.26, 0.74, value], nativeCmyk: [0.38, 0.57, 0.16, 0.4] }) as const },
    ])('writes identical page bytes for equal native $space definitions in either order', ({ alternate }) => {
      const ink = (value: number): SpotColor => ({ name: 'Harbor Ink', alternate: alternate(value) });
      const write = (first: number, second: number): Uint8Array => writeIllustratorPdf(withItems([spotPath(ink(first), 0.375), spotPath(ink(second), 0.625)]));
      // The lower value shares the ten-digit native value, but rounds down at five digits on its own.
      const boundary = 0.276135;
      const below = 0.27613499999998;
      const expected = write(boundary, boundary);
      expect(write(boundary, below)).toStrictEqual(expected);
      expect(write(below, boundary)).toStrictEqual(expected);
    });

    it('accepts RGB spot components at both endpoints with consistent definitions', () => {
      expect(validates(withItems([spotPath(glaze, 0), spotPath({ ...glaze }, 1)]))).not.toThrow();
    });

    it.each([
      { field: 'alternate', value: undefined },
      { field: 'space', value: 'lab' },
      { field: 'components', value: [0, 1] },
      { field: 'components', value: [0, 1, 0.67, 0.42] },
      { field: 'components', value: [-0.0000000001, 1, 0.67] },
      { field: 'components', value: [0, 1.0000000001, 0.67] },
      { field: 'components', value: [0, Number.NaN, 0.67] },
      { field: 'components', value: [0, 1, '0.67'] },
      { field: 'nativeCmyk', value: undefined },
      { field: 'nativeCmyk', value: [1, 0, 0.24] },
      { field: 'nativeCmyk', value: [1, 0, 0.24, 0.81, 0.57] },
      { field: 'nativeCmyk', value: [1.0000000001, 0, 0.24, 0.81] },
      { field: 'nativeCmyk', value: [1, -0.0000000001, 0.24, 0.81] },
      { field: 'nativeCmyk', value: [1, 0, Number.NaN, 0.81] },
    ])('refuses invalid spot $field with value $value', ({ field, value }) => {
      const alternate = field === 'alternate' ? value : { ...glaze.alternate, [field]: value };
      const candidate = withUntypedItems([{ ...path, fill: { paint: { kind: 'spot', spot: { ...glaze, alternate } } } }]);
      const validate = validates(candidate);
      expect(validate).toThrow(ValidationError);
      expect(validate).toThrow(expect.objectContaining({ illustratorReason: 'illustrator-model' }));
    });

    it.each([
      { definition: 'alternate space', alternate: { space: 'cmyk', components: [1, 0, 0.24, 0.81] } },
      { definition: 'RGB components', alternate: { space: 'rgb', components: [0, 1, 0.68], nativeCmyk: [1, 0, 0.24, 0.81] } },
      { definition: 'native CMYK components', alternate: { space: 'rgb', components: [0, 1, 0.67], nativeCmyk: [1, 0, 0.24, 0.82] } },
    ] as const)('refuses one colorant with conflicting $definition', ({ alternate }) => {
      const write = () => writeIllustratorPdf(withItems([spotPath(glaze), spotPath({ ...glaze, alternate })]));
      expect(write).toThrow(ValidationError);
      expect(write).toThrow(expect.objectContaining({ illustratorReason: 'illustrator-spot-identity' }));
    });

    it('accepts exactly one gray byte per pixel only in the native copy', () => {
      expect(outcomeOf(gray(2))).toBe('accepted');
      expect(outcomeOf(gray(3))).toBe('model');
      const write = () => writeIllustratorPdf(gray(2));
      expect(write).toThrow(UnsupportedFeatureError);
      expect(write).toThrow(expect.objectContaining({ illustratorReason: 'illustrator-raster-gray' }));
    });

    it('refuses a spot raster with an RGB alternate', () => {
      const candidate = withItems([{ ...raster, color: { space: 'spot', spot: glaze } }]);
      const write = () => writeIllustratorPdf(candidate);
      expect(write).toThrow(UnsupportedFeatureError);
      expect(write).toThrow(expect.objectContaining({ illustratorReason: 'illustrator-raster-spot-alternate' }));
    });

    it('accepts page colorant bytes that are no encoding of spot.name', () => {
      // Illustrator on a Japanese system names the colorant Ｂｌｕｅ in Shift_JIS on the page.
      const blue: SpotColor = { ...spot, name: 'Ｂｌｕｅ', nameBytes: Uint8Array.of(0x82, 0x61, 0x82, 0x8c, 0x82, 0x95, 0x82, 0x85) };
      expect(outcomeOf(withItems([spotPath(blue), spotPath({ ...spot, name: 'Blue', nameBytes: new TextEncoder().encode('Red') })]))).toBe('accepted');
    });

    it('holds each spot name to one page colorant and each page colorant to one name', () => {
      const blueBytes = Uint8Array.of(0x82, 0x61, 0x82, 0x8c, 0x82, 0x95, 0x82, 0x85);
      const blue: SpotColor = { ...spot, name: 'Ｂｌｕｅ', nameBytes: blueBytes };
      const red: SpotColor = {
        ...spot,
        name: 'Ｒｅｄ',
        nameBytes: Uint8Array.of(0x82, 0x71, 0x82, 0x85, 0x82, 0x84),
        alternate: { space: 'cmyk', components: [0, 1, 0, 0] },
      };
      expect(outcomeOf(withItems([spotPath(blue), spotPath(red), spotPath({ ...blue })]))).toBe('accepted');
      const cases: ReadonlyArray<{ readonly pair: ReadonlyArray<SpotColor>; readonly message: RegExp }> = [
        { pair: [blue, { ...blue, nameBytes: new TextEncoder().encode('Ｂｌｕｅ') }], message: /^spot name /u },
        { pair: [blue, { ...red, nameBytes: blueBytes, alternate: blue.alternate }], message: /^spot colorant bytes /u },
        {
          pair: [
            { ...spot, name: 'Blue', nameBytes: new TextEncoder().encode('Red') },
            { ...spot, name: 'Red' },
          ],
          message: /^spot colorant bytes /u,
        },
      ];
      for (const { pair, message } of cases) {
        const validate = validates(withItems(pair.map(color => spotPath(color))));
        expect(validate).toThrow(ValidationError);
        expect(validate).toThrow(expect.objectContaining({ illustratorReason: 'illustrator-spot-identity' }));
        expect(validate).toThrow(message);
      }
    });

    it.each([
      { name: 'All', field: 'name', color: { ...spot, name: 'All' } },
      { name: 'None', field: 'nameBytes', color: { ...spot, name: 'X', nameBytes: new TextEncoder().encode('None') } },
    ])('refuses the reserved colorant $name with a typed reason', ({ field, color }) => {
      const validate = validates(withItems([spotPath(color)]));
      expect(validate).toThrow(ValidationError);
      expect(validate).toThrow(expect.objectContaining({ reason: 'reserved-colorant' }));
      expect(validate).toThrow(new RegExp(String.raw`^spot\.${field} `, 'u'));
    });

    it('holds the page colorant bytes, not the native name, to the colorant limits', () => {
      const longName = 'é'.repeat(64);
      expect(new TextEncoder().encode(longName)).toHaveLength(128);
      expect(outcomeOf(withItems([spotPath({ ...spot, name: longName, nameBytes: new Uint8Array(127).fill(0x41) })]))).toBe('accepted');
      expect(outcomeOf(withItems([spotPath({ ...spot, name: 'None', nameBytes: new TextEncoder().encode('X') })]))).toBe('accepted');
    });

    it.each([
      { value: 'an empty text name', field: 'name', color: { ...spot, name: '' } },
      { value: 'an empty byte name', field: 'nameBytes', color: { ...spot, nameBytes: new Uint8Array(0) } },
      { value: 'a NUL byte', field: 'nameBytes', color: { ...spot, nameBytes: Uint8Array.of(65, 0, 66) } },
      { value: '128 raw bytes', field: 'nameBytes', color: { ...spot, nameBytes: new Uint8Array(128).fill(0x23) } },
      { value: '128 UTF-8 bytes', field: 'name', color: { ...spot, name: 'é'.repeat(64) } },
      { value: 'U+007F', field: 'name', color: { ...spot, name: 'A\u007FB' } },
      { value: 'a C0 control', field: 'name', color: { ...spot, name: 'A\nB' } },
      { value: 'a lone surrogate', field: 'name', color: { ...spot, name: 'A\uD800B' } },
    ])('names the field when refusing $value', ({ field, color }) => {
      const validate = validates(withItems([spotPath(color)]));
      expect(validate).toThrow(ValidationError);
      expect(validate).toThrow(expect.objectContaining({ illustratorReason: 'illustrator-model' }));
      expect(validate).toThrow(new RegExp(String.raw`^spot\.${field} `, 'u'));
    });

    it('rejects an array passed as spot.nameBytes', () => {
      const color = { ...spot };
      Object.defineProperty(color, 'nameBytes', { value: [65], enumerable: true });
      const validate = validates(withItems([spotPath(color)]));
      expect(validate).toThrow(ValidationError);
      expect(validate).toThrow(expect.objectContaining({ illustratorReason: 'illustrator-model' }));
      expect(validate).toThrow(/^spot\.nameBytes /u);
    });

    it.each([
      { case: 'an empty name', color: { name: '', alternate: { space: 'cmyk', components: [0, 0, 0, 0] } }, outcome: 'model' },
      { case: 'a name with a line feed', color: { name: 'Var\nnish', alternate: { space: 'cmyk', components: [0, 0, 0, 0] } }, outcome: 'model' },
      {
        case: 'empty name bytes',
        color: { name: 'Varnish', nameBytes: new Uint8Array(0), alternate: { space: 'cmyk', components: [0, 0, 0, 0] } },
        outcome: 'model',
      },
      {
        case: '127 name bytes',
        color: { name: 'A'.repeat(127), nameBytes: new Uint8Array(127).fill(65), alternate: { space: 'cmyk', components: [0, 0, 0, 0] } },
        outcome: 'accepted',
      },
      { case: 'an alternate component of 1', color: { name: 'Varnish', alternate: { space: 'cmyk', components: [0, 0, 0, 1] } }, outcome: 'accepted' },
      { case: 'an alternate component below 0', color: { name: 'Varnish', alternate: { space: 'cmyk', components: [-0.1, 0, 0, 0] } }, outcome: 'model' },
      { case: 'a NaN alternate component', color: { name: 'Varnish', alternate: { space: 'cmyk', components: [0, Number.NaN, 0, 0] } }, outcome: 'model' },
    ] as const)('gives a spot with $case the outcome $outcome', ({ color, outcome }) => {
      expect(outcomeOf(withItems([spotPath(color)]))).toBe(outcome);
    });

    it.each([
      { tint: 0, outcome: 'accepted' },
      { tint: 1, outcome: 'accepted' },
      { tint: -0.1, outcome: 'model' },
      { tint: Number.NaN, outcome: 'model' },
    ] as const)('gives a spot tint of $tint the outcome $outcome', ({ tint, outcome }) => {
      expect(outcomeOf(withItems([spotPath(spot, tint)]))).toBe(outcome);
    });

    it('accepts one spot written as two separate but equal objects', () => {
      expect(outcomeOf(withItems([path, spotPath({ name: 'White', alternate: { space: 'cmyk', components: [0, 0, 0, 0] } })]))).toBe('accepted');
    });
  });

  describe('paint and stroke', () => {
    // ISO 32000-1:2008, 8.4.3.3 defines butt, round and projecting square caps.
    it('accepts each line cap and refuses an unknown cap name', () => {
      for (const cap of ['butt', 'round', 'projecting'] as const) {
        const stroke = { paint: { kind: 'process' as const, cmyk: [0, 0, 0, 1] as const }, width: 2, cap };
        expect(validates(withItems([{ ...path, stroke }]))).not.toThrow();
      }
      const stroke = { paint: { kind: 'process' as const, cmyk: [0, 0, 0, 1] as const }, width: 2 };
      Object.defineProperty(stroke, 'cap', { value: 'square', enumerable: true });
      const validate = validates(withItems([{ ...path, stroke }]));
      expect(validate).toThrow(ValidationError);
      expect(validate).toThrow(expect.objectContaining({ illustratorReason: 'illustrator-model' }));
    });

    it('accepts a miter limit of one and rejects smaller or non-finite limits', () => {
      // ISO 32000-1:2008, 8.4.3.5: the miter limit is at least 1.
      expect(validates(withMiterLimit(1))).not.toThrow();
      for (const miterLimit of [1 - Number.EPSILON, Number.NaN, Infinity]) {
        const validate = validates(withMiterLimit(miterLimit));
        expect(validate).toThrow(ValidationError);
        expect(validate).toThrow(expect.objectContaining({ illustratorReason: 'illustrator-model' }));
      }
    });

    // ISO 32000-1:2008, 8.4.3.5: the page writes the miter limit with `fractionDigits` fractional digits, so a limit that rounding would move, up or down, could miter a join that the native copy and the bounds bevel, or bevel one they miter.
    it.each([
      { case: '2.6 at 0 digits', miterLimit: 2.6, fractionDigits: 0, outcome: 'model' },
      { case: '3 at 0 digits', miterLimit: 3, fractionDigits: 0, outcome: 'accepted' },
      { case: '2.62 at 1 digit', miterLimit: 2.62, fractionDigits: 1, outcome: 'model' },
      { case: '2.6 at 1 digit', miterLimit: 2.6, fractionDigits: 1, outcome: 'accepted' },
      { case: '1.00001 at 5 digits', miterLimit: 1.00001, fractionDigits: undefined, outcome: 'accepted' },
      { case: '1.000011 at 5 digits', miterLimit: 1.000011, fractionDigits: undefined, outcome: 'model' },
    ] as const)('gives a miter limit of $case the outcome $outcome', ({ miterLimit, fractionDigits, outcome }) => {
      const validate = (): string => {
        try {
          validateDocument(withMiterLimit(miterLimit), fractionDigits);
          return 'accepted';
        } catch (error) {
          return error instanceof IllustratorValidationError && error.illustratorReason === 'illustrator-model' ? 'model' : 'other';
        }
      };
      expect(validate()).toBe(outcome);
    });

    // ISO 32000-1:2008, 8.4.3.6: the phase is a distance into the pattern, and the page writer refuses one below 0, so the model refuses it rather than reduce it modulo the pattern, which would change its value.
    it.each([
      { case: 'the smallest negative phase', phase: -Number.MIN_VALUE, outcome: 'model' },
      { case: 'a rational phase just below 0', phase: { numerator: -1n, denominator: 10n ** 30n }, outcome: 'model' },
      { case: 'a phase of 0', phase: 0, outcome: 'accepted' },
      { case: 'a phase of 1.5', phase: 1.5, outcome: 'accepted' },
    ] as const)('gives a dash with $case the outcome $outcome', ({ phase, outcome }) => {
      expect(outcomeOf(withItems([{ ...path, stroke: { paint: { kind: 'process', cmyk: [0, 0, 0, 1] }, width: 2, dash: { array: [3, 2], phase } } }]))).toBe(
        outcome,
      );
    });

    // The page writes dash lengths with `fractionDigits` fractional digits, rounding ties to even, and refuses a pattern whose lengths all round to 0 and a positive length that rounds to 0, which the page would draw as an empty dash; a length one unit of that precision long survives, and so does a length of exactly 0.
    const dashed = (array: ReadonlyArray<Coordinate>): IllustratorDocument =>
      withItems([{ ...path, stroke: { paint: { kind: 'process', cmyk: [0, 0, 0, 1] }, width: 2, dash: { array, phase: 0 } } }]);
    it.each([
      { case: 'one length of half a unit at 5 digits', array: [0.000005], fractionDigits: undefined },
      { case: 'two lengths below half a unit at 5 digits', array: [0.000004, 0.000004], fractionDigits: undefined },
      { case: 'one length of half a unit at 2 digits', array: [0.005], fractionDigits: 2 },
      { case: 'a rational length of half a unit at 0 digits', array: [{ numerator: 1n, denominator: 2n }], fractionDigits: 0 },
      { case: 'two lengths of 0', array: [0, 0], fractionDigits: undefined },
      { case: 'a length of half a unit beside one of 1 at 2 digits', array: [0.005, 1], fractionDigits: 2 },
      { case: 'a rational length of half a unit beside one of 1 at 0 digits', array: [{ numerator: 1n, denominator: 2n }, 1], fractionDigits: 0 },
    ] as const)('refuses a dash of $case', ({ array, fractionDigits }) => {
      const validate = (): void => {
        validateDocument(dashed(array), fractionDigits);
      };
      expect(validate).toThrow(ValidationError);
      expect(validate).toThrow(expect.objectContaining({ illustratorReason: 'illustrator-model' }));
    });
    it.each([
      { case: 'one length of one unit at 5 digits', array: [0.00001], fractionDigits: undefined },
      { case: 'a zero length and one of one unit at 5 digits', array: [0, 0.00001], fractionDigits: undefined },
      { case: 'one length of one unit at 2 digits', array: [0.01], fractionDigits: 2 },
      { case: 'a rational length of one unit at 0 digits', array: [{ numerator: 1n, denominator: 1n }], fractionDigits: 0 },
      { case: 'a length of one unit beside one of 1 at 2 digits', array: [0.01, 1], fractionDigits: 2 },
      { case: 'a rational length of 0 beside one of 1 at 0 digits', array: [{ numerator: 0n, denominator: 1n }, 1], fractionDigits: 0 },
    ] as const)('accepts a dash of $case', ({ array, fractionDigits }) => {
      expect(() => {
        validateDocument(dashed(array), fractionDigits);
      }).not.toThrow();
    });

    // The native copy writes a number with at most 15 significant digits, so a style value whose whole part needs 16 is refused before anything is written.
    it.each([
      { case: 'a miter limit of 999999999999999', style: { miterLimit: 999_999_999_999_999 }, outcome: 'accepted' },
      { case: 'a miter limit of 1e15', style: { miterLimit: 1e15 }, outcome: 'model' },
      { case: 'a dash length of 999999999999999', style: { dash: { array: [999_999_999_999_999], phase: 0 } }, outcome: 'accepted' },
      { case: 'a dash length of 1e15', style: { dash: { array: [1, 1e15], phase: 0 } }, outcome: 'model' },
      { case: 'a dash phase of 999999999999999', style: { dash: { array: [1], phase: 999_999_999_999_999 } }, outcome: 'accepted' },
      { case: 'a dash phase of 1e15', style: { dash: { array: [1], phase: 1e15 } }, outcome: 'model' },
    ] as const)('gives $case the outcome $outcome', ({ style, outcome }) => {
      expect(outcomeOf(withItems([{ ...path, stroke: { paint: { kind: 'process', cmyk: [0, 0, 0, 1] }, width: 2, ...style } }]))).toBe(outcome);
    });

    const stroked = (width: number): PathItem => ({ ...path, stroke: { paint: { kind: 'process', cmyk: [0, 0, 0, 1] }, width } });
    it.each([
      { case: 'an unknown paint kind', candidate: withUntypedItems([{ ...path, fill: { paint: { kind: 'rgb' } } }]), outcome: 'unsupported' },
      {
        case: 'an unknown process paint field',
        candidate: withUntypedItems([{ ...path, fill: { paint: { kind: 'process', cmyk: [0, 0, 0, 1], profile: 'FOGRA39' } } }]),
        outcome: 'unsupported',
      },
      { case: 'a stroke width of -1', candidate: withItems([stroked(-1)]), outcome: 'model' },
      { case: 'a stroke width of 0', candidate: withItems([stroked(0)]), outcome: 'accepted' },
      { case: 'a stroke width of 14400', candidate: withItems([stroked(14_400)]), outcome: 'accepted' },
      { case: 'a stroke width of 14400.001', candidate: withItems([stroked(14_400.001)]), outcome: 'model' },
    ] as const)('gives $case the outcome $outcome', ({ candidate, outcome }) => {
      expect(outcomeOf(candidate)).toBe(outcome);
    });
  });

  describe('rasters', () => {
    const sized = (width: number, height: number): typeof raster => {
      const pixels = Math.max(0, Math.round(width * height));
      return { ...raster, width, height, color: { space: 'cmyk', samples: new Uint8Array(pixels * 4) }, alpha: new Uint8Array(pixels) };
    };
    const varnish: SpotColor = { name: 'Varnish', alternate: { space: 'cmyk', components: [0, 0, 0, 0.2] } };
    it.each([
      { case: 'zero pixels wide', candidate: withItems([sized(0, 1)]), outcome: 'model' },
      // −1 × −1 and 1.5 × 2 multiply to whole pixel counts, so only the dimension check rejects them.
      { case: 'minus one pixel each way', candidate: withItems([sized(-1, -1)]), outcome: 'model' },
      { case: '1.5 pixels wide', candidate: withItems([sized(1.5, 2)]), outcome: 'model' },
      { case: 'one CMYK sample byte short', candidate: withItems([{ ...raster, color: { space: 'cmyk', samples: new Uint8Array(7) } }]), outcome: 'model' },
      { case: 'one CMYK sample byte over', candidate: withItems([{ ...raster, color: { space: 'cmyk', samples: new Uint8Array(9) } }]), outcome: 'model' },
      {
        case: 'spot samples for each pixel',
        candidate: withItems([{ ...raster, color: { space: 'spot', spot: varnish, samples: new Uint8Array(2) } }]),
        outcome: 'accepted',
      },
      {
        case: 'no spot samples for 2^32 pixels',
        candidate: withItems([{ kind: 'raster', width: 2 ** 16, height: 2 ** 16, bounds: raster.bounds, color: { space: 'spot', spot: varnish } }]),
        outcome: 'accepted',
      },
      {
        // 2^32 + 1 = 641 × 6700417.
        case: 'no spot samples for 2^32 + 1 pixels',
        candidate: withItems([{ kind: 'raster', width: 641, height: 6_700_417, bounds: raster.bounds, color: { space: 'spot', spot: varnish } }]),
        outcome: 'model',
      },
      { case: 'no spot samples', candidate: withItems([{ ...raster, color: { space: 'spot', spot: varnish } }]), outcome: 'accepted' },
      {
        case: 'one spot sample short',
        candidate: withItems([{ ...raster, color: { space: 'spot', spot: varnish, samples: new Uint8Array(1) } }]),
        outcome: 'model',
      },
      {
        case: 'an RGB colour space',
        candidate: withUntypedItems([{ ...raster, color: { space: 'rgb', samples: new Uint8Array(6) } }]),
        outcome: 'unsupported',
      },
      { case: 'a string lock', candidate: withUntypedItems([{ ...raster, locked: 'yes' }]), outcome: 'model' },
      // One pixel across 1e-10 points is the smallest scale the native number format keeps with its ten fractional digits; 4e-11 rounds to zero.
      { case: 'a scale of 1e-10', candidate: withItems([{ ...sized(1, 1), bounds: { x: 0, y: 0, width: 1e-10, height: 1 } }]), outcome: 'accepted' },
      { case: 'a scale of 4e-11', candidate: withItems([{ ...sized(1, 1), bounds: { x: 0, y: 0, width: 4e-11, height: 1 } }]), outcome: 'model' },
      { case: 'one process sample for each pixel', candidate: withItems([tinted('K', [0, 0, 0, 1])]), outcome: 'accepted' },
      { case: 'one process sample byte short', candidate: withItems([tinted('K', [0, 0, 0, 1], 1)]), outcome: 'model' },
      { case: 'one process sample byte over', candidate: withItems([tinted('K', [0, 0, 0, 1], 3)]), outcome: 'model' },
      { case: 'an empty swatch name', candidate: withItems([tinted('', [0, 0, 0, 1])]), outcome: 'model' },
      { case: 'a swatch component above 1', candidate: withItems([tinted('K', [0, 0, 0, 1.5])]), outcome: 'model' },
      { case: 'a swatch of two plates', candidate: withItems([tinted('MY', [0, 1, 1, 0])]), outcome: 'unsupported' },
      { case: 'a swatch at part tint', candidate: withItems([tinted('K', [0, 0, 0, 0.5])]), outcome: 'unsupported' },
      { case: 'two swatches of one plate', candidate: withItems([tinted('K', [0, 0, 0, 1]), tinted('Black ink', [0, 0, 0, 1])]), outcome: 'accepted' },
      { case: 'one swatch name on two plates', candidate: withItems([tinted('K', [0, 0, 0, 1]), tinted('K', [1, 0, 0, 0])]), outcome: 'model' },
      { case: 'a swatch name a later spot has', candidate: withItems([tinted('White', [0, 0, 0, 1]), spotPath(spot)]), outcome: 'model' },
      {
        case: 'a later spot of its plate in the same colour',
        candidate: withItems([tinted('K', [0, 0, 0, 1]), spotPath({ name: 'Black', alternate: { space: 'cmyk', components: [0, 0, 0, 1] } })]),
        outcome: 'accepted',
      },
      {
        case: 'a later spot of its plate in another colour',
        candidate: withItems([tinted('K', [0, 0, 0, 1]), spotPath({ name: 'Black', alternate: { space: 'cmyk', components: [0.5, 0, 0, 1] } })]),
        outcome: 'spot-identity',
      },
      {
        case: 'compressed planes of its size',
        candidate: withItems([{ ...raster, color: { space: 'cmyk', samples: planeOf(2, 1, 4) }, alpha: planeOf(2, 1, 1) }]),
        outcome: 'accepted',
      },
      { case: 'a compressed plane of its pixel count in another shape', candidate: withItems([{ ...raster, alpha: planeOf(1, 2, 1) }]), outcome: 'model' },
      { case: 'a compressed plane of one pixel more', candidate: withItems([{ ...raster, alpha: planeOf(3, 1, 1) }]), outcome: 'model' },
      {
        case: 'a compressed plane of three components',
        candidate: withItems([{ ...raster, color: { space: 'cmyk', samples: planeOf(2, 1, 3) } }]),
        outcome: 'model',
      },
      {
        // Only the size says that the plane fills the raster: its run holds three samples.
        case: 'a copy of a compressed plane with another size',
        candidate: withItems([{ ...raster, alpha: { ...planeOf(3, 1, 1), width: 2 } }]),
        outcome: 'model',
      },
      { case: 'samples that are neither', candidate: withUntypedItems([{ ...raster, alpha: [255, 0] }]), outcome: 'model' },
      ...(['ink', 'complement'] as const).flatMap(samplesAre => [
        {
          case: `spot samples that are ${samplesAre}`,
          candidate: withItems([{ ...raster, color: { space: 'spot', spot: varnish, samples: new Uint8Array(2), samplesAre } }]),
          outcome: 'accepted',
        },
        {
          case: `process samples that are ${samplesAre}`,
          candidate: withItems([{ ...raster, color: { space: 'process', swatch: { name: 'K', cmyk: [0, 0, 0, 1] }, samples: new Uint8Array(2), samplesAre } }]),
          outcome: 'accepted',
        },
      ]),
      {
        case: 'spot samples that are negative',
        candidate: withUntypedItems([{ ...raster, color: { space: 'spot', spot: varnish, samples: new Uint8Array(2), samplesAre: 'negative' } }]),
        outcome: 'model',
      },
      {
        case: 'process samples that are negative',
        candidate: withUntypedItems([
          { ...raster, color: { space: 'process', swatch: { name: 'K', cmyk: [0, 0, 0, 1] }, samples: new Uint8Array(2), samplesAre: 'negative' } },
        ]),
        outcome: 'model',
      },
      // Absent samples are the full tint whatever they would be the complement of.
      {
        case: 'no spot samples that are complement',
        candidate: withItems([{ ...raster, color: { space: 'spot', spot: varnish, samplesAre: 'complement' } }]),
        outcome: 'model',
      },
      {
        case: 'no spot samples that are ink',
        candidate: withItems([{ ...raster, color: { space: 'spot', spot: varnish, samplesAre: 'ink' } }]),
        outcome: 'accepted',
      },
    ] as const)('gives a raster with $case the outcome $outcome', ({ candidate, outcome }) => {
      expect(outcomeOf(candidate)).toBe(outcome);
    });

    describe('placed by a matrix', () => {
      const square100 = { width: 100, height: 100 };
      // A 100 pt artboard puts the canvas's left edge at x = −8141 and its right edge at 8242. [6 8 −4 3] turns the raster so that its rightmost corner is (e + a, f + b) and its leftmost (e + c, f + d).
      it.each([
        { case: 'both bounds and a matrix', candidate: withUntypedItems([{ ...raster, matrix: [6, 8, -4, 3, 0, 0] }]), outcome: 'model' },
        { case: 'neither bounds nor a matrix', candidate: withUntypedItems([{ ...byMatrix([6, 8, -4, 3, 0, 0]), matrix: undefined }]), outcome: 'model' },
        { case: 'an entry that is not finite', candidate: withItems([byMatrix([6, 8, -4, Number.POSITIVE_INFINITY, 0, 0])]), outcome: 'model' },
        {
          case: 'an entry that is not a number',
          candidate: withUntypedItems([{ ...byMatrix([6, 8, -4, 3, 0, 0]), matrix: [6, 8, -4, '3', 0, 0] }]),
          outcome: 'model',
        },
        { case: 'five entries', candidate: withUntypedItems([{ ...byMatrix([6, 8, -4, 3, 0, 0]), matrix: [6, 8, -4, 3, 0] }]), outcome: 'model' },
        { case: 'a turned matrix', candidate: withItems([byMatrix([6, 8, -4, 3, 0, 0])], square100), outcome: 'accepted' },
        // 30 × 10 = 20 × 15, so the matrix maps the square to a line.
        { case: 'a matrix without area', candidate: withItems([byMatrix([30, 20, 15, 10, 0, 0])], square100), outcome: 'model' },
        { case: 'a zero column', candidate: withItems([byMatrix([0, 0, 15, 10, 0, 0])], square100), outcome: 'model' },
        // 0.3 × 0.2 = 0.1 × 0.6 exactly, while the native copy of a 3 × 7 raster writes 0.1, 0.0333333333, 0.0857142857 and 0.0285714286, whose determinant is not 0.
        {
          case: 'a matrix without area as given whose native copy keeps its area',
          candidate: withItems([byMatrix([0.3, 0.1, 0.6, 0.2, 0, 0], 3, 7)], square100),
          outcome: 'model',
        },
        // As given, 1 + 3e-11 leaves the determinant 3e-11, but the native copy writes each entry of a 1 × 1 raster with ten fractional digits, as 1, and 1 + 3e-10 as 1.0000000003.
        {
          case: 'a matrix whose native copy rounds to one without area',
          candidate: withItems([byMatrix([1, 1, 1, 1 + 3e-11, 0, 0], 1, 1)], square100),
          outcome: 'model',
        },
        {
          case: 'a matrix whose native copy keeps its area',
          candidate: withItems([byMatrix([1, 1, 1, 1 + 3e-10, 0, 0], 1, 1)], square100),
          outcome: 'accepted',
        },
        { case: 'its rightmost corner on the canvas edge', candidate: withItems([byMatrix([6, 8, -4, 3, 8236, 0])], square100), outcome: 'accepted' },
        { case: 'its rightmost corner past the canvas edge', candidate: withItems([byMatrix([6, 8, -4, 3, 8236.001, 0])], square100), outcome: 'model' },
        { case: 'its leftmost corner on the canvas edge', candidate: withItems([byMatrix([6, 8, -4, 3, -8137, 0])], square100), outcome: 'accepted' },
        { case: 'its leftmost corner past the canvas edge', candidate: withItems([byMatrix([6, 8, -4, 3, -8137.001, 0])], square100), outcome: 'model' },
      ] as const)('gives a raster with $case the outcome $outcome', ({ candidate, outcome }) => {
        expect(outcomeOf(candidate)).toBe(outcome);
      });
    });

    // The field is not one of a CMYK raster's, so it is refused as every unknown field is, whichever value it has.
    it.each(['ink', 'complement'])('refuses CMYK samples that are %s as an unsupported field', samplesAre => {
      const refused = validates(withUntypedItems([{ ...raster, color: { space: 'cmyk', samples: new Uint8Array(8), samplesAre } }]));
      expect(refused).toThrow(UnsupportedFeatureError);
      expect(refused).toThrow(expect.objectContaining({ name: 'UnsupportedFeatureError', reason: undefined }));
    });
  });

  describe('groups and items', () => {
    it.each([
      { case: 'an empty group', candidate: withItems([{ kind: 'group', items: [] }]), outcome: 'model' },
      { case: 'a clip group with only its clipping path', candidate: withItems([{ kind: 'clipGroup', clip: path.geometry, items: [] }]), outcome: 'accepted' },
      { case: 'a group opacity of 1', candidate: withItems([{ kind: 'group', opacity: 1, items: [path] }]), outcome: 'accepted' },
      { case: 'a group opacity of 1.1', candidate: withItems([{ kind: 'group', opacity: 1.1, items: [path] }]), outcome: 'model' },
      { case: 'a text item', candidate: withUntypedItems([{ kind: 'text', text: 'Hello' }]), outcome: 'unsupported' },
    ] as const)('gives $case the outcome $outcome', ({ candidate, outcome }) => {
      expect(outcomeOf(candidate)).toBe(outcome);
    });

    const blended = (blendMode: unknown): IllustratorDocument => withUntypedItems([{ kind: 'group', blendMode, items: [path] }]);

    // ISO 32000-1:2008, 11.3.5, Tables 136 and 137: the 16 standard blend modes, of which these 12 have a confirmed native code.
    it.each(['Normal', 'Multiply', 'Screen', 'Overlay', 'ColorDodge', 'ColorBurn', 'Difference', 'Exclusion', 'Hue', 'Saturation', 'Color', 'Luminosity'])(
      'accepts a group under the blend mode %s',
      mode => {
        expect(outcomeOf(blended(mode))).toBe('accepted');
      },
    );

    it.each(['Darken', 'Lighten', 'HardLight', 'SoftLight'])(
      'refuses a group under the blend mode %s, whose native code is not confirmed, before writing',
      mode => {
        for (const write of [
          validates(blended(mode)),
          () => writeIllustratorPdf(blended(mode)),
          () => writeNative(blended(mode)),
          () => drawPage(createDocument(), blended(mode)),
        ]) {
          expect(write).toThrow(UnsupportedFeatureError);
          expect(write).toThrow(expect.objectContaining({ illustratorReason: 'illustrator-blend-mode' }));
        }
      },
    );

    it.each([
      { case: 'Compatible', blendMode: 'Compatible' },
      { case: 'a name in the wrong case', blendMode: 'multiply' },
      { case: 'the number 1', blendMode: 1 },
      { case: 'a String object', blendMode: boxed('Multiply') },
      { case: 'null', blendMode: null },
    ])('refuses a group blend mode of $case as a model error', ({ blendMode }) => {
      expect(validates(blended(blendMode))).toThrow(ValidationError);
      expect(validates(blended(blendMode))).toThrow(expect.objectContaining({ illustratorReason: 'illustrator-model' }));
    });
  });

  describe('layers', () => {
    const coloured = (color: unknown): IllustratorDocument => corrupt(document, 'layers', [{ name: 'A', color, items: [path] }]);
    it.each([
      { case: 'the colour [255, 0, 0]', candidate: coloured([255, 0, 0]), outcome: 'accepted' },
      { case: 'the colour [256, 0, 0]', candidate: coloured([256, 0, 0]), outcome: 'model' },
      { case: 'the colour [0, 1.5, 0]', candidate: coloured([0, 1.5, 0]), outcome: 'model' },
      { case: 'the colour [0, 0, -1]', candidate: coloured([0, 0, -1]), outcome: 'model' },
      { case: 'an empty name', candidate: { ...document, layers: [{ name: '', items: [path] }] }, outcome: 'model' },
      { case: 'printing off on a shown layer', candidate: { ...document, layers: [{ ...layer, printable: false }] }, outcome: 'accepted' },
      { case: 'printing off on a hidden layer', candidate: { ...document, layers: [{ ...layer, visible: false, printable: false }] }, outcome: 'accepted' },
      { case: 'printing on', candidate: { ...document, layers: [{ ...layer, printable: true }] }, outcome: 'accepted' },
      { case: 'printing given as the string false', candidate: corrupt(document, 'layers', [{ ...layer, printable: 'false' }]), outcome: 'model' },
      { case: 'printing given as 0', candidate: corrupt(document, 'layers', [{ ...layer, printable: 0 }]), outcome: 'model' },
    ] as const)('gives a layer with $case the outcome $outcome', ({ candidate, outcome }) => {
      expect(outcomeOf(candidate)).toBe(outcome);
    });
  });
});

const several = (artboards: IllustratorDocument['artboards'], bleed?: IllustratorDocument['bleed']): IllustratorDocument => ({
  artboards,
  ...(bleed === undefined ? null : { bleed }),
  layers: [],
  lastModified: document.lastModified,
});

// What validation says of a document: accepted, or the reason of its ValidationError.
const judged = (candidate: IllustratorDocument, fractionDigits?: number): string => {
  try {
    validateDocument(candidate, fractionDigits);
    return 'accepted';
  } catch (error) {
    return error instanceof IllustratorValidationError ? error.illustratorReason : 'other';
  }
};

const grid = (count: number) =>
  several(Array.from({ length: count }, (_, index) => ({ x: (index % 100) * 12, y: Math.floor(index / 100) * 12, width: 10, height: 10 })));

const reaching = (top: number) =>
  several([
    { width: 100, height: 100 },
    { x: 200, y: top - 50, width: 50, height: 50 },
  ]);

describe('several artboards', () => {
  it('accepts 1000 artboards, as the reader does, and refuses 1001', () => {
    expect([1000, 1001].map(count => judged(grid(count)))).toStrictEqual(['accepted', 'illustrator-model']);
  });

  // Half of a 100 pt artboard below 8191.5 is 8141.5, so the first one's top edge lies 8141 pt below that of the canvas, and an artboard reaches it with its own top edge at 100 + 8141.
  it('accepts an artboard whose top edge is that of the canvas, and refuses one above it', () => {
    expect([8241, 8241.01].map(top => judged(reaching(top)))).toStrictEqual(['accepted', 'illustrator-model']);
  });

  // The reader takes a page for an artboard up to 0.005 pt from its size. The page writes its TrimBox from the bleed to the bleed plus the size: at 2 digits 100.004 + 0.004 becomes 100.01 and 0.004 becomes 0.
  it.each([
    { case: '100.005 at 1 digit', size: 100.005, bleed: 0, fractionDigits: 1, outcome: 'accepted' },
    { case: '100.006 at 1 digit', size: 100.006, bleed: 0, fractionDigits: 1, outcome: 'illustrator-page-size' },
    { case: '100.006 at 2 digits', size: 100.006, bleed: 0, fractionDigits: 2, outcome: 'accepted' },
    { case: '100.3 at 0 digits', size: 100.3, bleed: 0, fractionDigits: 0, outcome: 'illustrator-page-size' },
    { case: '100.004 with a bleed of 0.004 at 2 digits', size: 100.004, bleed: 0.004, fractionDigits: 2, outcome: 'illustrator-page-size' },
    { case: '100.004 with a bleed of 0.004 at 3 digits', size: 100.004, bleed: 0.004, fractionDigits: 3, outcome: 'accepted' },
  ])('judges a page of $case as $outcome on either side', ({ size, bleed, fractionDigits, outcome }) => {
    const first = { width: 100, height: 100 };
    for (const second of [
      { x: 200, width: size, height: 100 },
      { x: 200, width: 100, height: size },
    ]) {
      expect(judged(several([first, second], bleed), fractionDigits)).toBe(outcome);
    }
    expect(judged(several([{ width: size, height: size }], bleed), fractionDigits)).toBe('accepted');
  });
});

const registrationPath = (channel: 'fill' | 'stroke', tint: number | undefined): PathItem => {
  const paint = tint === undefined ? { kind: 'registration' as const } : { kind: 'registration' as const, tint };
  return channel === 'fill' ? fillPath({ paint }) : { kind: 'path', geometry: { subpaths: [square] }, stroke: { paint, width: 1 } };
};
const registrationLine: PathItem = registrationPath('stroke', 1);

const namedSpot = (name: string): SpotColor => ({ name, alternate: { space: 'cmyk', components: [0, 0, 0.2, 0] } });

describe('registration', () => {
  it.each([
    { channel: 'fill', tint: 0 },
    { channel: 'fill', tint: 0.3 },
    { channel: 'fill', tint: 1 },
    { channel: 'fill', tint: undefined },
    { channel: 'stroke', tint: 0 },
    { channel: 'stroke', tint: 0.3 },
    { channel: 'stroke', tint: 1 },
    { channel: 'stroke', tint: undefined },
  ] as const)('accepts a registration $channel at tint $tint', ({ channel, tint }) => {
    expect(outcomeOf(withItems([registrationPath(channel, tint)]))).toBe('accepted');
  });

  it.each([
    { channel: 'fill', tint: -1e-12 },
    { channel: 'fill', tint: 1 + 2 ** -52 },
    { channel: 'stroke', tint: -1e-12 },
    { channel: 'stroke', tint: 1 + 2 ** -52 },
    { channel: 'fill', tint: Number.NaN },
  ] as const)('refuses a registration $channel at tint $tint as a model error', ({ channel, tint }) => {
    const validate = validates(withItems([registrationPath(channel, tint)]));
    expect(validate).toThrow(ValidationError);
    expect(validate).toThrow(expect.objectContaining({ illustratorReason: 'illustrator-model' }));
  });

  it('refuses an unknown field on a registration paint as unsupported', () => {
    const paint = { kind: 'registration', tint: 1 };
    Object.defineProperty(paint, 'spot', { value: spot, enumerable: true });
    expect(validates(withUntypedItems([{ kind: 'path', geometry: { subpaths: [square] }, fill: { paint } }]))).toThrow(UnsupportedFeatureError);
  });

  it.each([
    { case: 'a localized name', name: '[レジストレーション]', outcome: 'accepted' },
    { case: 'a name of one space', name: ' ', outcome: 'accepted' },
    { case: 'an empty name', name: '', outcome: 'model' },
    { case: 'a number', name: 1, outcome: 'model' },
    { case: 'a bell (U+0007)', name: 'Reg\u0007', outcome: 'model' },
    { case: 'a delete (U+007F)', name: 'Reg\u007F', outcome: 'model' },
    { case: 'a lone surrogate', name: 'Reg\uD83D', outcome: 'model' },
  ] as const)('gives a registrationName of $case the outcome $outcome', ({ name, outcome }) => {
    expect(outcomeOf(corrupt(withItems([registrationLine]), 'registrationName', name))).toBe(outcome);
  });

  it.each([
    { case: 'a spot fill named [Registration]', items: [spotPath(namedSpot('[Registration]'))], registrationName: undefined, outcome: 'model' },
    { case: 'a process swatch named [Registration]', items: [tinted('[Registration]', [0, 0, 0, 1])], registrationName: undefined, outcome: 'model' },
    {
      case: 'a spot raster named [Registration]',
      items: [{ ...raster, color: { space: 'spot' as const, spot: namedSpot('[Registration]') } }],
      registrationName: undefined,
      outcome: 'model',
    },
    { case: 'a spot fill named the custom registration name', items: [spotPath(namedSpot('Passer'))], registrationName: 'Passer', outcome: 'model' },
    { case: 'a process swatch named the custom registration name', items: [tinted('Passer', [0, 0, 0, 1])], registrationName: 'Passer', outcome: 'model' },
    {
      case: 'a spot named [Registration] beside a custom name',
      items: [spotPath(namedSpot('[Registration]'))],
      registrationName: 'Passer',
      outcome: 'accepted',
    },
    { case: 'a spot named [Registration] with a suffix', items: [spotPath(namedSpot('[Registration] '))], registrationName: undefined, outcome: 'accepted' },
  ])('gives $case the outcome $outcome whether or not a path paints registration', ({ items, registrationName, outcome }) => {
    for (const painted of [items, [...items, registrationLine]]) {
      const candidate = withItems(painted);
      expect(outcomeOf(registrationName === undefined ? candidate : { ...candidate, registrationName })).toBe(outcome);
    }
  });

  it('refuses a raster in registration as unsupported', () => {
    const validate = validates(withUntypedItems([{ ...raster, color: { space: 'registration', samples: new Uint8Array(2) } }]));
    expect(validate).toThrow(UnsupportedFeatureError);
  });
});

const cyan = { kind: 'process', cmyk: [1, 0, 0, 0] } as const;
const black = { kind: 'process', cmyk: [0, 0, 0, 1] } as const;
const twoStops: ReadonlyArray<GradientStop> = [
  { offset: 0, color: cyan },
  { offset: 1, color: black },
];
const ramp = (gradient: Partial<LinearGradient> & { readonly start?: Point; readonly end?: Point } = {}): LinearGradient => {
  const { start = [2, 5], end = [8, 5], ...rest } = gradient;
  return { shape: { kind: 'linear', start, end }, stops: twoStops, ...rest };
};
const gradientPath = (gradient: Gradient = ramp(), subpaths: ReadonlyArray<Subpath> = [square]): PathItem => ({
  kind: 'path',
  geometry: { subpaths },
  fill: { paint: { kind: 'gradient', gradient } },
});
const withStops = (...stops: ReadonlyArray<GradientStop>): IllustratorDocument => withItems([gradientPath(ramp({ stops }))]);
const refusesAsGradient = (candidate: IllustratorDocument): void => {
  const validate = validates(candidate);
  expect(validate).toThrow(UnsupportedFeatureError);
  expect(validate).toThrow(expect.objectContaining({ illustratorReason: 'illustrator-gradient' }));
};

// A horizontal ramp across a box whose width is its extent along the ramp.
const box = (width: number): Subpath => ({
  start: [0, 0],
  segments: [
    { kind: 'line', to: [width, 0] },
    { kind: 'line', to: [width, 1] },
    { kind: 'line', to: [0, 1] },
  ],
});
const stopSpot = (spotColor: SpotColor): LinearGradient =>
  ramp({
    stops: [
      { offset: 0, color: { kind: 'spot', spot: spotColor, tint: 0.3 } },
      { offset: 1, color: black },
    ],
  });

const radialModel = (center: Point, radius = 1) => withItems([gradientPath({ shape: { kind: 'radial', center, radius }, stops: twoStops }, [box(3)])]);
describe('gradient fills', () => {
  it('checks both centre offsets and the stored radius of a radial gradient', () => {
    expect(outcomeOf(radialModel([1.5001, 0.4999]))).toBe('accepted');
    refusesAsGradient(radialModel([1.50010000001, 0.5]));
    refusesAsGradient(radialModel([1.5001000001, 0.5]));
    refusesAsGradient(radialModel([1.5, 0.4998999999]));
    expect(outcomeOf(radialModel([1.5, 0.5], 1e-10))).toBe('accepted');
    expect(outcomeOf(radialModel([1.5, 0.5], 1e-11))).toBe('model');
    expect(outcomeOf(radialModel([1.5, 0.5], -1))).toBe('model');
  });
  it('accepts a linear gradient fill of two process stops on a closed path', () => {
    expect(outcomeOf(withItems([gradientPath()]))).toBe('accepted');
  });

  it('refuses what the native gradient form cannot hold with illustrator-gradient', () => {
    const paint = { kind: 'gradient', gradient: ramp() } as const;
    refusesAsGradient(withUntypedItems([{ kind: 'path', geometry: { subpaths: [square] }, stroke: { paint, width: 1 } }]));
    refusesAsGradient(withItems([{ ...gradientPath(), stroke: { paint: black, width: 1 } }]));
    refusesAsGradient(withItems([gradientPath(ramp(), [square, { start: [20, 20], segments: [{ kind: 'line', to: [30, 20] }] }])]));
    refusesAsGradient(withItems([{ ...gradientPath(), fill: { paint, overprint: true } }]));
    expect(outcomeOf(withItems([{ ...gradientPath(), fill: { paint, overprint: false } }]))).toBe('accepted');
  });

  it('requires at least two stops', () => {
    expect(outcomeOf(withStops({ offset: 0, color: cyan }))).toBe('model');
    expect(outcomeOf(withStops({ offset: 0, color: cyan }, { offset: 0, color: black }))).toBe('accepted');
  });

  it.each([
    { offsets: [-(2 ** -52), 1], outcome: 'model' },
    { offsets: [0, 1], outcome: 'accepted' },
    { offsets: [0, 1 + 2 ** -52], outcome: 'model' },
    { offsets: [0.6, 0.4], outcome: 'model' },
    { offsets: [0.4, 0.4], outcome: 'accepted' },
    { offsets: [0.2, 0.7], outcome: 'accepted' },
    { offsets: [Number.NaN, 1], outcome: 'model' },
  ])('gives offsets $offsets the outcome $outcome', ({ offsets, outcome }) => {
    expect(outcomeOf(withStops({ offset: offsets[0] ?? 0, color: cyan }, { offset: offsets[1] ?? 0, color: black }))).toBe(outcome);
  });

  it.each([
    { midpoint: 0.13, outcome: 'accepted' },
    { midpoint: 0.13 - 2 ** -52, outcome: 'model' },
    { midpoint: 0.87, outcome: 'accepted' },
    { midpoint: 0.87 + 2 ** -52, outcome: 'model' },
  ])('gives a midpoint of $midpoint the outcome $outcome', ({ midpoint, outcome }) => {
    expect(outcomeOf(withStops({ offset: 0, midpoint, color: cyan }, { offset: 1, color: black }))).toBe(outcome);
  });

  it('refuses a midpoint on the last stop', () => {
    expect(outcomeOf(withStops({ offset: 0, midpoint: 0.5, color: cyan }, { offset: 1, midpoint: 0.5, color: black }))).toBe('model');
  });

  it.each([
    { case: 'start equal to end', start: [5, 5], end: [5, 5], outcome: 'model' },
    { case: 'a start off the canvas to the left', start: [-9000, 5], end: [8, 5], outcome: 'model' },
    { case: 'a displacement of one native unit', start: [2, 5], end: [2 + 1e-10, 5], outcome: 'accepted' },
    { case: 'a displacement rounding to zero', start: [2, 5], end: [2 + 1e-11, 5], outcome: 'model' },
    { case: 'a fractional start', start: [2, 5 + 5e-5], end: [8, 5], outcome: 'accepted' },
    { case: 'an end of 0.1 + 0.2, which ten digits write as 0.3', start: [2, 5], end: [8, 0.1 + 0.2], outcome: 'accepted' },
  ] as const)('gives $case the outcome $outcome', ({ start, end, outcome }) => {
    expect(outcomeOf(withItems([gradientPath(ramp({ start, end }))]))).toBe(outcome);
  });

  it('requires a positive extent at native precision along the ramp', () => {
    expect(outcomeOf(withItems([gradientPath(ramp({ start: [0, 0], end: [1, 0] }), [box(1e-10)])]))).toBe('accepted');
    expect(outcomeOf(withItems([gradientPath(ramp({ start: [0, 0], end: [1, 0] }), [box(1e-11)])]))).toBe('model');
    expect(outcomeOf(withItems([gradientPath(ramp({ start: [0, 0], end: [0, 1] }), [box(1e-11)])]))).toBe('accepted');
  });

  it('refuses one name with two stop lists and accepts it with one', () => {
    const other: ReadonlyArray<GradientStop> = [
      { offset: 0, color: cyan },
      { offset: 1, color: cyan },
    ];
    expect(outcomeOf(withItems([gradientPath(ramp({ name: 'G' })), gradientPath(ramp({ name: 'G', stops: other }))]))).toBe('model');
    expect(outcomeOf(withItems([gradientPath(ramp({ name: 'G' })), gradientPath(ramp({ name: 'G', start: [3, 5] }))]))).toBe('accepted');
  });

  it.each([
    { case: 'an empty name', name: '', outcome: 'model' },
    { case: 'a bell (U+0007)', name: 'G\u0007', outcome: 'model' },
    { case: 'a lone surrogate', name: 'G\uD83D', outcome: 'model' },
    { case: 'a name of one space', name: ' ', outcome: 'accepted' },
  ])('gives a gradient name of $case the outcome $outcome', ({ name, outcome }) => {
    expect(outcomeOf(withItems([gradientPath(ramp({ name }))]))).toBe(outcome);
  });

  it('refuses a stop colour of kind gradient or registration as an unknown paint kind', () => {
    for (const color of [{ kind: 'gradient', gradient: ramp() }, { kind: 'registration' }]) {
      const gradient = {
        shape: { kind: 'linear', start: [2, 5], end: [8, 5] },
        stops: [
          { offset: 0, color },
          { offset: 1, color: black },
        ],
      };
      const validate = validates(withUntypedItems([{ kind: 'path', geometry: { subpaths: [square] }, fill: { paint: { kind: 'gradient', gradient } } }]));
      expect(validate).toThrow(UnsupportedFeatureError);
      expect(validate).toThrow(expect.objectContaining({ name: 'UnsupportedFeatureError', reason: undefined }));
    }
  });

  it('refuses a radial shape with linear endpoints', () => {
    const gradient = { shape: { kind: 'radial', start: [2, 5], end: [8, 5] }, stops: twoStops };
    const validate = validates(withUntypedItems([{ kind: 'path', geometry: { subpaths: [square] }, fill: { paint: { kind: 'gradient', gradient } } }]));
    expect(validate).toThrow(UnsupportedFeatureError);
    expect(validate).toThrow(expect.objectContaining({ name: 'UnsupportedFeatureError', reason: undefined }));
  });

  it("checks stop spots as the document's spots", () => {
    const otherWhite: SpotColor = { name: 'White', alternate: { space: 'cmyk', components: [0.1, 0, 0, 0] } };
    expect(outcomeOf(withItems([spotPath(spot), gradientPath(stopSpot(otherWhite))]))).toBe('spot-identity');
    expect(outcomeOf(withItems([spotPath(spot), gradientPath(stopSpot(spot))]))).toBe('accepted');
    expect(outcomeOf(withItems([gradientPath(stopSpot(namedSpot('[Registration]')))]))).toBe('model');
    expect(outcomeOf({ ...withItems([gradientPath(stopSpot(namedSpot('Passer')))]), registrationName: 'Passer' })).toBe('model');
    expect(outcomeOf(withItems([gradientPath(stopSpot(namedSpot('Black'))), tinted('Black', [0, 0, 0, 1])]))).toBe('model');
  });

  it.each([
    { case: 'the gradient paint', at: (gradient: object) => ({ kind: 'gradient', gradient, extra: 1 }) },
    { case: 'the gradient', at: (gradient: object) => ({ kind: 'gradient', gradient: { ...gradient, extra: 1 } }) },
    {
      case: 'the shape',
      at: (gradient: object) => ({ kind: 'gradient', gradient: { ...gradient, shape: { kind: 'linear', start: [2, 5], end: [8, 5], extra: 1 } } }),
    },
    { case: 'a stop', at: (gradient: object) => ({ kind: 'gradient', gradient: { ...gradient, stops: [{ offset: 0, color: cyan, extra: 1 }, twoStops[1]] } }) },
  ])('refuses an unknown field on $case as unsupported', ({ at }) => {
    const validate = validates(withUntypedItems([{ kind: 'path', geometry: { subpaths: [square] }, fill: { paint: at(ramp()) } }]));
    expect(validate).toThrow(UnsupportedFeatureError);
    expect(validate).toThrow(expect.objectContaining({ name: 'UnsupportedFeatureError', reason: undefined }));
  });
});
