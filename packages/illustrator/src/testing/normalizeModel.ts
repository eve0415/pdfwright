import type {
  Artboard,
  Bleed,
  Coordinate,
  DashPattern,
  Fill,
  GradientStop,
  GradientStopColor,
  IllustratorDocument,
  Item,
  Layer,
  Gradient,
  Paint,
  ObjectTransparency,
  PathGeometry,
  PathItem,
  Point,
  RasterItem,
  RasterPlacement,
  RasterSamples,
  Segment,
  SpotColor,
  Stroke,
  Subpath,
} from '../model/illustratorDocument.ts';

import { coordinateNumber } from '../geometry/coordinateNumber.ts';
import { cubicSegments } from '../geometry/cubicSegments.ts';
import { DEFAULT_REGISTRATION_NAME } from '../model/documentLimits.ts';
import { gradientDefinitions, rampPercent } from '../model/gradientDefinitions.ts';
import { invertedSamples } from '../model/invertedSamples.ts';
import { formatNativeNumber } from '../syntax/formatNativeNumber.ts';
import { canonicalLinear, linearVector } from '../syntax/gradientRamp.ts';

import { sampleBytes } from './sampleBytes.ts';

const number = (value: Coordinate): number => Number(formatNativeNumber(value));
const rawNumber = coordinateNumber;
const point = (value: Point): Point => [number(value[0]), number(value[1])];

const subpath = (value: Subpath): Subpath => {
  const start = point(value.start);
  const segments: Array<Segment> = cubicSegments(value).map(segment => {
    if (segment.kind === 'line') {
      return { kind: 'line', to: point(segment.to), anchor: segment.anchor ?? 'corner' };
    }
    return { kind: 'curve', control1: point(segment.control1), control2: point(segment.control2), to: point(segment.to), anchor: segment.anchor ?? 'corner' };
  });
  const closed = value.closed ?? true;
  const last = segments.at(-1)?.to;
  if (closed && last !== undefined && (last[0] !== start[0] || last[1] !== start[1])) {
    segments.push({ kind: 'line', to: start, anchor: 'corner' });
  }
  return { start, segments, closed };
};

const geometry = (value: PathGeometry): PathGeometry => ({ subpaths: value.subpaths.map(subpath), fillRule: value.fillRule ?? 'nonzero' });

const cmyk = ([c, m, y, k]: readonly [number, number, number, number]): readonly [number, number, number, number] => [
  number(c),
  number(m),
  number(y),
  number(k),
];

const spot = (value: SpotColor): SpotColor => {
  const { alternate } = value;
  const normalized: SpotColor = {
    name: value.name,
    alternate:
      alternate.space === 'rgb'
        ? {
            space: 'rgb',
            components: [number(alternate.components[0]), number(alternate.components[1]), number(alternate.components[2])],
            nativeCmyk: cmyk(alternate.nativeCmyk),
          }
        : { space: 'cmyk', components: cmyk(alternate.components) },
  };
  return value.nameBytes === undefined ? normalized : { ...normalized, nameBytes: value.nameBytes };
};

const paint = (value: Paint): Paint => {
  if (value.kind === 'process') {
    return { kind: 'process', cmyk: cmyk(value.cmyk) };
  }
  const nativeTint = number(1 - (value.tint ?? 1));
  return value.kind === 'registration' ? { kind: 'registration', tint: 1 - nativeTint } : { kind: 'spot', spot: spot(value.spot), tint: 1 - nativeTint };
};

const paintsRegistration = (items: ReadonlyArray<Item>): boolean =>
  items.some(value =>
    value.kind === 'path'
      ? value.fill?.paint.kind === 'registration' || value.stroke?.paint.kind === 'registration'
      : value.kind !== 'raster' && paintsRegistration(value.items),
  );

const stopColor = (value: GradientStopColor): GradientStopColor => {
  const normalized = paint(value);
  if (normalized.kind === 'registration') {
    throw new Error('registration is no stop colour');
  }
  return normalized;
};

// Offsets and midpoints as the reader gives them from their written percentages, a midpoint on every stop but the last.
const stop = (value: GradientStop, index: number, stops: ReadonlyArray<GradientStop>): GradientStop => {
  const offset = Number(rampPercent(value.offset)) / 100;
  const color = stopColor(value.color);
  return index === stops.length - 1 ? { offset, color } : { offset, midpoint: Number(rampPercent(value.midpoint ?? 0.5)) / 100, color };
};

type GradientNames = ReadonlyMap<Gradient, string>;

const fill = (value: Fill, gradientNames: GradientNames): Fill => {
  if (value.paint.kind !== 'gradient') {
    return { paint: paint(value.paint), overprint: value.overprint ?? false };
  }
  const { gradient } = value.paint;
  const name = gradientNames.get(gradient);
  if (name === undefined) {
    throw new Error('gradient has no name');
  }
  const common = { name, stops: gradient.stops.map(stop) };
  const { shape } = gradient;
  const normalized: Gradient =
    shape.kind === 'radial'
      ? { ...common, shape: { kind: 'radial', center: point(shape.center), radius: number(shape.radius) } }
      : { ...common, shape: canonicalLinear([number(shape.start[0]), number(shape.start[1])], linearVector(shape.start, shape.end)) };
  return {
    paint: { kind: 'gradient', gradient: normalized },
    overprint: false,
  };
};
const dash = (value: DashPattern | undefined): DashPattern =>
  value === undefined || value.array.length === 0 ? { array: [], phase: 0 } : { array: value.array.map(number), phase: number(value.phase) };

const stroke = (value: Stroke): Stroke => ({
  paint: paint(value.paint),
  width: number(value.width),
  overprint: value.overprint ?? false,
  cap: value.cap ?? 'butt',
  join: value.join ?? 'miter',
  miterLimit: value.miterLimit ?? 10,
  dash: dash(value.dash),
});

const path = (value: PathItem, gradientNames: GradientNames): PathItem => {
  const normalized = geometry(value.geometry);
  if (value.fill !== undefined && value.stroke !== undefined) {
    return { kind: 'path', locked: value.locked ?? false, geometry: normalized, fill: fill(value.fill, gradientNames), stroke: stroke(value.stroke) };
  }
  if (value.fill !== undefined) {
    return { kind: 'path', locked: value.locked ?? false, geometry: normalized, fill: fill(value.fill, gradientNames) };
  }
  if (value.stroke !== undefined) {
    return { kind: 'path', locked: value.locked ?? false, geometry: normalized, stroke: stroke(value.stroke) };
  }
  throw new Error('path has no paint');
};

// One-component samples as ink amounts, as the reader gives them.
const inkAmounts = (samples: RasterSamples, samplesAre: 'ink' | 'complement' | undefined): Uint8Array =>
  samplesAre === 'complement' ? invertedSamples(sampleBytes(samples)) : new Uint8Array(sampleBytes(samples));

// The placement as the reader gives it from the native tokens: bounds where they are upright, a matrix otherwise.
const placement = (value: RasterItem): RasterPlacement => {
  if (value.matrix === undefined) {
    const scaleX = number(rawNumber(value.bounds.width) / value.width);
    const scaleY = number(rawNumber(value.bounds.height) / value.height);
    const tx = number(value.bounds.x);
    const ty = number(rawNumber(value.bounds.y) + rawNumber(value.bounds.height));
    return { bounds: { x: tx, y: ty - scaleY * value.height, width: scaleX * value.width, height: scaleY * value.height } };
  }
  const { matrix } = value;
  const [a, b, c, d, e, f] = [
    rawNumber(matrix[0]),
    rawNumber(matrix[1]),
    rawNumber(matrix[2]),
    rawNumber(matrix[3]),
    rawNumber(matrix[4]),
    rawNumber(matrix[5]),
  ] as const;
  const tokens = [number(a / value.width), number(b / value.width), number(c / value.height), number(d / value.height)] as const;
  const [left, top] = [number(e + c), number(f + d)];
  const [readA, readB, readC, readD] = [tokens[0] * value.width, tokens[1] * value.width, tokens[2] * value.height, tokens[3] * value.height];
  if (tokens[0] > 0 && tokens[3] > 0 && tokens[1] === 0 && tokens[2] === 0) {
    return { bounds: { x: left, y: top - readD, width: readA, height: readD } };
  }
  return { matrix: [readA, readB, readC, readD, left - readC, top - readD] };
};

const raster = (value: RasterItem): RasterItem<Uint8Array> => {
  const color =
    value.color.space === 'cmyk' || value.color.space === 'gray'
      ? { space: value.color.space, samples: new Uint8Array(sampleBytes(value.color.samples)) }
      : value.color.space === 'process'
        ? {
            space: 'process' as const,
            swatch: value.color.swatch,
            samples: inkAmounts(value.color.samples, value.color.samplesAre),
            samplesAre: 'ink' as const,
          }
        : {
            space: 'spot' as const,
            spot: spot(value.color.spot),
            samples:
              value.color.samples === undefined
                ? new Uint8Array(value.width * value.height).fill(255)
                : inkAmounts(value.color.samples, value.color.samplesAre),
            samplesAre: 'ink' as const,
            overprint: value.color.overprint ?? false,
          };
  return {
    kind: 'raster',
    locked: value.locked ?? false,
    width: value.width,
    height: value.height,
    ...placement(value),
    color,
    ...(value.alpha === undefined ? null : { alpha: new Uint8Array(sampleBytes(value.alpha)) }),
  };
};

const objectState = (value: ObjectTransparency | undefined) => {
  const opacity = number(value?.opacity ?? 1);
  const blendMode = value?.blendMode ?? 'Normal';
  const alphaIsShape = value?.alphaIsShape ?? false;
  return opacity === 1 && blendMode === 'Normal' && !alphaIsShape ? {} : { transparency: { opacity, blendMode, alphaIsShape } };
};
const item = (value: Item, gradientNames: GradientNames): Item<Uint8Array> => {
  const child = (entry: Item): Item<Uint8Array> => item(entry, gradientNames);
  switch (value.kind) {
    case 'path': {
      return { ...path(value, gradientNames), ...objectState(value.transparency) };
    }
    case 'raster': {
      return { ...raster(value), ...objectState(value.transparency) };
    }
    case 'clipGroup': {
      return { kind: 'clipGroup', locked: value.locked ?? false, clip: geometry(value.clip), items: value.items.map(child) };
    }
    case 'group': {
      return {
        kind: 'group',
        locked: value.locked ?? false,
        opacity: number(value.opacity ?? 1),
        isolated: value.isolated ?? false,
        blendMode: value.blendMode ?? 'Normal',
        items: value.items.map(child),
      };
    }
    default: {
      throw new Error('unknown item kind');
    }
  }
};

const COLORS = [
  [79, 128, 255],
  [255, 79, 79],
  [79, 255, 79],
  [79, 79, 255],
  [255, 79, 255],
] as const;

const layer = (value: Layer, index: number, gradientNames: GradientNames): Layer<Uint8Array> => {
  const color = value.color ?? COLORS[index % COLORS.length] ?? COLORS[0];
  return {
    name: value.name,
    visible: value.visible ?? true,
    // The writer records a hidden layer as printing.
    printable: value.visible === false ? true : (value.printable ?? true),
    locked: value.locked ?? false,
    opacity: number(value.opacity ?? 1),
    color,
    items: value.items.map(entry => item(entry, gradientNames)),
  };
};

const artboard = (value: Artboard): Artboard => {
  const base: Artboard = { x: number(value.x ?? 0), y: number(value.y ?? 0), width: number(value.width), height: number(value.height) };
  return value.name === undefined ? base : { ...base, name: value.name };
};

const bleedSides = (bleed: Bleed): Bleed =>
  typeof bleed === 'number' || 'numerator' in bleed
    ? { top: number(bleed), right: number(bleed), bottom: number(bleed), left: number(bleed) }
    : { top: number(bleed.top), right: number(bleed.right), bottom: number(bleed.bottom), left: number(bleed.left) };

/** Materializes defaults and the native writer's decimal rounding for comparison with its reader, including each gradient's name, its canonical placement and its offsets and midpoints through their written percentages, which gives a registration name only when a path paints registration under a name other than the default. */
export const normalizeModel = (document: IllustratorDocument): IllustratorDocument<Uint8Array> => {
  const { names } = gradientDefinitions(document);
  const normalized: IllustratorDocument<Uint8Array> = {
    artboards: document.artboards.map(artboard),
    bleed: bleedSides(document.bleed ?? 0),
    layers: document.layers.map((value, index) => layer(value, index, names)),
    lastModified: document.lastModified,
    title: document.title ?? '',
  };
  const { registrationName } = document;
  return registrationName === undefined || registrationName === DEFAULT_REGISTRATION_NAME || !document.layers.some(value => paintsRegistration(value.items))
    ? normalized
    : { ...normalized, registrationName };
};
