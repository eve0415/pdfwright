import type { PagePlacement } from '../convert/convertPageToItems.ts';
import type {
  GradientStop,
  IllustratorDocument,
  Item,
  Layer,
  LineCap,
  LineJoin,
  LinearGradient,
  PathGeometry,
  Point,
  RasterItem,
  SpotColor,
  Stroke,
  Subpath,
} from '../model/illustratorDocument.ts';
import type { OutlineTextOptions } from '../text/outlineText.ts';
import type { OpenTypeFont } from '@pdfwright/core';

import { loadDocument, mm, pdfDate } from '@pdfwright/core';
import { buildPdf, latin1Text, streamBody } from '@pdfwright/core/testing';

import { convertPageToItems } from '../convert/convertPageToItems.ts';
import { outlineText } from '../text/outlineText.ts';

import { labelCff, labelCffProgram, labelTrueType, labelTrueTypeProgram } from './labelFonts.ts';

const point = (x: number, y: number): Point => [mm(x), mm(y)];
const CURVE = 0.5522847498;

const rectangle = ([left, bottom, right, top]: readonly [number, number, number, number]): PathGeometry => ({
  subpaths: [
    {
      start: point(left, bottom),
      segments: [
        { kind: 'line', to: point(right, bottom) },
        { kind: 'line', to: point(right, top) },
        { kind: 'line', to: point(left, top) },
      ],
    },
  ],
});

const circle = (centerX: number, centerY: number, radius: number): PathGeometry => ({
  subpaths: [
    {
      start: point(centerX + radius, centerY),
      segments: [
        {
          kind: 'curve',
          control1: point(centerX + radius, centerY + CURVE * radius),
          control2: point(centerX + CURVE * radius, centerY + radius),
          to: point(centerX, centerY + radius),
          anchor: 'smooth',
        },
        {
          kind: 'curve',
          control1: point(centerX - CURVE * radius, centerY + radius),
          control2: point(centerX - radius, centerY + CURVE * radius),
          to: point(centerX - radius, centerY),
          anchor: 'smooth',
        },
        {
          kind: 'curve',
          control1: point(centerX - radius, centerY - CURVE * radius),
          control2: point(centerX - CURVE * radius, centerY - radius),
          to: point(centerX, centerY - radius),
          anchor: 'smooth',
        },
        {
          kind: 'curve',
          control1: point(centerX + CURVE * radius, centerY - radius),
          control2: point(centerX + radius, centerY - CURVE * radius),
          to: point(centerX + radius, centerY),
          anchor: 'smooth',
        },
      ],
    },
  ],
});

const roundedDie = (): PathGeometry => {
  const left = 5;
  const bottom = 5;
  const right = 95;
  const top = 65;
  const radius = 5;
  const tangent = CURVE * radius;
  return {
    subpaths: [
      {
        start: point(left + radius, bottom),
        segments: [
          { kind: 'line', to: point(right - radius, bottom) },
          {
            kind: 'curve',
            control1: point(right - radius + tangent, bottom),
            control2: point(right, bottom + radius - tangent),
            to: point(right, bottom + radius),
            anchor: 'smooth',
          },
          { kind: 'line', to: point(right, top - radius) },
          {
            kind: 'curve',
            control1: point(right, top - radius + tangent),
            control2: point(right - radius + tangent, top),
            to: point(right - radius, top),
            anchor: 'smooth',
          },
          { kind: 'line', to: point(left + radius, top) },
          {
            kind: 'curve',
            control1: point(left + radius - tangent, top),
            control2: point(left, top - radius + tangent),
            to: point(left, top - radius),
            anchor: 'smooth',
          },
          { kind: 'line', to: point(left, bottom + radius) },
          {
            kind: 'curve',
            control1: point(left, bottom + radius - tangent),
            control2: point(left + radius - tangent, bottom),
            to: point(left + radius, bottom),
            anchor: 'smooth',
          },
        ],
      },
    ],
  };
};

/** Builds the synthetic six-layer artwork used for Illustrator 30.8.2 manual checks. */
export const manualCheckModel = (): IllustratorDocument<Uint8Array> => {
  const cut: SpotColor = { name: 'Cut', alternate: { space: 'cmyk', components: [0, 1, 0, 0] } };
  const legacyCut: SpotColor = {
    name: 'ＣＵＴ',
    nameBytes: Uint8Array.of(0x82, 0x62, 0x82, 0x74, 0x82, 0x73),
    alternate: { space: 'cmyk', components: [0, 1, 0, 0] },
  };
  const white: SpotColor = { name: 'White', alternate: { space: 'cmyk', components: [0.2, 0, 0, 0] } };
  const primer: SpotColor = { name: 'Primer', alternate: { space: 'cmyk', components: [0, 0, 0, 0.2] } };
  const clip = roundedDie();
  const rasterWidth = 30;
  const rasterHeight = 20;
  const alpha = new Uint8Array(rasterWidth * rasterHeight);
  const cmyk = new Uint8Array(rasterWidth * rasterHeight * 4);
  for (let y = 0; y < rasterHeight; y++) {
    for (let x = 0; x < rasterWidth; x++) {
      const index = y * rasterWidth + x;
      const [fromX, fromY] = [(x + 0.5 - rasterWidth / 2) / 13, (y + 0.5 - rasterHeight / 2) / 8];
      const radius = Math.sqrt(fromX * fromX + fromY * fromY);
      alpha[index] = Math.round(255 * Math.max(0, Math.min(1, (1 - radius) / 0.35)));
      cmyk[index * 4] = Math.floor((x / rasterWidth) * 255);
      cmyk[index * 4 + 1] = Math.floor((y / rasterHeight) * 255);
      cmyk[index * 4 + 2] = 32;
      cmyk[index * 4 + 3] = 0;
    }
  }
  const bounds = { x: mm(20), y: mm(15), width: mm(60), height: mm(40) };
  const rampWidth = 16;
  const rampAlpha = new Uint8Array(rampWidth * 2);
  const rampCmyk = new Uint8Array(rampWidth * 2 * 4);
  for (let y = 0; y < 2; y++) {
    for (let x = 0; x < rampWidth; x++) {
      rampAlpha[y * rampWidth + x] = x * 17;
      rampCmyk[(y * rampWidth + x) * 4 + 1] = 255;
    }
  }
  return {
    artboards: [{ width: mm(100), height: mm(70) }],
    bleed: mm(3),
    layers: [
      {
        name: '非表示',
        visible: false,
        items: [{ kind: 'path', geometry: rectangle([0, 0, 10, 10]), fill: { paint: { kind: 'process', cmyk: [0, 0, 0, 1] } } }],
      },
      {
        name: 'Design',
        items: [
          {
            kind: 'clipGroup',
            clip,
            items: [
              { kind: 'raster', width: rasterWidth, height: rasterHeight, bounds, color: { space: 'cmyk', samples: cmyk }, alpha },
              {
                kind: 'raster',
                width: rampWidth,
                height: 2,
                bounds: { x: mm(42), y: mm(8), width: mm(16), height: mm(4) },
                color: { space: 'cmyk', samples: rampCmyk },
                alpha: rampAlpha,
              },
            ],
          },
        ],
      },
      {
        name: 'Primer 30%',
        opacity: 0.3,
        items: [
          {
            kind: 'clipGroup',
            clip,
            items: [{ kind: 'raster', width: rasterWidth, height: rasterHeight, bounds, color: { space: 'spot', spot: primer }, alpha }],
          },
        ],
      },
      {
        name: 'White',
        items: [
          {
            kind: 'clipGroup',
            clip,
            items: [{ kind: 'raster', width: rasterWidth, height: rasterHeight, bounds, color: { space: 'spot', spot: white }, alpha }],
          },
        ],
      },
      {
        name: 'Spot shapes',
        items: [
          {
            kind: 'path',
            geometry: rectangle([20, 20, 40, 40]),
            fill: { paint: { kind: 'spot', spot: white } },
            stroke: { paint: { kind: 'spot', spot: cut }, width: 1 },
          },
          { kind: 'path', geometry: circle(65, 35, 8), fill: { paint: { kind: 'spot', spot: white, tint: 0.375 } } },
          { kind: 'path', geometry: rectangle([45, 15, 55, 25]), fill: { paint: { kind: 'spot', spot: cut }, overprint: true } },
        ],
      },
      {
        name: 'Die (outer)',
        items: [
          { kind: 'path', geometry: clip, stroke: { paint: { kind: 'spot', spot: cut }, width: 0.25 } },
          { kind: 'path', geometry: circle(50, 35, 20), stroke: { paint: { kind: 'spot', spot: legacyCut }, width: 0 } },
        ],
      },
    ],
    lastModified: pdfDate({ year: 2026, month: 9, day: 28, hour: 12, minute: 0, second: 0, offset: 'Z' }),
    title: 'Illustrator manual check',
  };
};

// A 10 mm square around a 4 mm square, both drawn counterclockwise, so the inner one is filled by the nonzero rule and empty by the even-odd rule.
const nested = (left: number): ReadonlyArray<Subpath> => [
  ...rectangle([left, 10, left + 10, 20]).subpaths,
  ...rectangle([left + 3, 13, left + 7, 17]).subpaths,
];

/** Builds compound paths and clips under both fill rules for the Illustrator compound-path check. */
export const compoundManualCheckModel = (): IllustratorDocument<Uint8Array> => {
  const cut: SpotColor = { name: 'Cut', alternate: { space: 'cmyk', components: [0, 1, 0, 0] } };
  const outlineWithHole = [...roundedDie().subpaths, ...circle(50, 35, 12).subpaths];
  const arch: Subpath = { start: point(10, 25), segments: [{ kind: 'quadratic', control: point(15, 38), to: point(20, 25) }] };
  const black = { paint: { kind: 'process', cmyk: [0, 0, 0, 0.6] } } as const;
  const paleCyan: RasterItem<Uint8Array> = {
    kind: 'raster',
    width: 2,
    height: 2,
    bounds: { x: mm(0), y: mm(0), width: mm(100), height: mm(70) },
    color: { space: 'cmyk', samples: new Uint8Array(16).map((_, index) => (index % 4 === 0 ? 77 : 0)) },
    alpha: new Uint8Array(4).fill(255),
  };
  return {
    artboards: [{ width: mm(100), height: mm(70) }],
    bleed: mm(3),
    layers: [
      { name: 'Even-odd clip', items: [{ kind: 'clipGroup', clip: { subpaths: outlineWithHole, fillRule: 'evenodd' }, items: [paleCyan] }] },
      {
        name: 'Compound fills',
        items: [
          { kind: 'path', geometry: { subpaths: [...nested(10), arch] }, fill: black },
          { kind: 'path', geometry: { subpaths: nested(80), fillRule: 'evenodd' }, fill: black },
        ],
      },
      { name: 'Compound die', items: [{ kind: 'path', geometry: { subpaths: outlineWithHole }, stroke: { paint: { kind: 'spot', spot: cut }, width: 0.25 } }] },
    ],
    lastModified: pdfDate({ year: 2026, month: 9, day: 28, hour: 12, minute: 0, second: 0, offset: 'Z' }),
    title: 'Illustrator compound path check',
  };
};

/** Adds lock states to the standard artwork for the Illustrator Layers panel check. */
export const lockedManualCheckModel = (): IllustratorDocument<Uint8Array> => {
  const standard = manualCheckModel();
  return {
    ...standard,
    layers: [
      ...standard.layers,
      {
        name: 'Locked layer',
        locked: true,
        items: [{ kind: 'path', geometry: rectangle([5, 5, 15, 15]), fill: { paint: { kind: 'process', cmyk: [0, 0, 0, 1] } } }],
      },
      {
        name: 'Locked object',
        items: [{ kind: 'path', locked: true, geometry: rectangle([40, 5, 50, 15]), fill: { paint: { kind: 'process', cmyk: [0, 0, 1, 0] } } }],
      },
      {
        name: 'Locked and hidden',
        locked: true,
        visible: false,
        items: [{ kind: 'path', geometry: rectangle([70, 5, 80, 15]), fill: { paint: { kind: 'process', cmyk: [0, 1, 1, 0] } } }],
      },
    ],
  };
};

/**
 * Builds closed paths with each stroke style for the Illustrator stroke-style check.
 * The triangles' apexes join at about 53° and their base corners at about 63°, miter ratios of about 2.24 and 1.90 (ISO 32000-1:2008, 8.4.3.5), so a miter limit of 2 bevels the apex and miters the base.
 */
export const strokeManualCheckModel = (): IllustratorDocument<Uint8Array> => {
  const black = { kind: 'process', cmyk: [0, 0, 0, 1] } as const;
  const triangle = (left: number, style: Partial<Stroke>): Item<Uint8Array> => ({
    kind: 'path',
    geometry: {
      subpaths: [
        {
          start: point(left, 40),
          segments: [
            { kind: 'line', to: point(left + 10, 60) },
            { kind: 'line', to: point(left + 20, 40) },
          ],
        },
      ],
    },
    stroke: { paint: black, width: mm(3), ...style },
  });
  const dashed = (left: number, cap: LineCap): Item<Uint8Array> => ({
    kind: 'path',
    geometry: rectangle([left, 10, left + 26, 24]),
    stroke: { paint: black, width: mm(2), cap, dash: { array: [mm(4), mm(3)], phase: mm(2) } },
  });
  return {
    artboards: [{ width: mm(100), height: mm(70) }],
    bleed: mm(3),
    layers: [
      { name: 'Joins', items: [triangle(6, {}), triangle(30, { join: 'round' }), triangle(54, { join: 'bevel' }), triangle(78, { miterLimit: 2 })] },
      { name: 'Dashes', items: [dashed(6, 'butt'), dashed(37, 'round'), dashed(68, 'projecting')] },
    ],
    lastModified: pdfDate({ year: 2026, month: 12, day: 18, hour: 12, minute: 0, second: 0, offset: 'Z' }),
    title: 'Illustrator stroke style check',
  };
};

/**
 * Builds open subpaths for the Illustrator open-path check.
 * Each stroked chevron pairs one line cap with one line join (ISO 32000-1:2008, 8.4.3.3 and 8.4.3.4), the two filled paths leave their closing side open, and the clipping path leaves out the left side of its rectangle, which encloses the same area as the closed rectangle (8.5.4).
 */
export const openPathManualCheckModel = (): IllustratorDocument<Uint8Array> => {
  const black = { kind: 'process', cmyk: [0, 0, 0, 1] } as const;
  const chevron = (left: number, cap: LineCap, join: LineJoin): Item<Uint8Array> => ({
    kind: 'path',
    geometry: {
      subpaths: [
        {
          start: point(left, 60),
          segments: [
            { kind: 'line', to: point(left + 10, 42) },
            { kind: 'line', to: point(left + 20, 60) },
          ],
          closed: false,
        },
      ],
    },
    stroke: { paint: black, width: mm(3), cap, join },
  });
  const corner = (left: number): Subpath => ({
    start: point(left, 12),
    segments: [
      { kind: 'line', to: point(left + 20, 12) },
      { kind: 'line', to: point(left + 20, 30) },
    ],
    closed: false,
  });
  return {
    artboards: [{ width: mm(100), height: mm(70) }],
    bleed: mm(3),
    layers: [
      { name: 'Open strokes', items: [chevron(8, 'butt', 'miter'), chevron(40, 'round', 'round'), chevron(72, 'projecting', 'bevel')] },
      {
        name: 'Open fills',
        items: [
          { kind: 'path', geometry: { subpaths: [corner(8)] }, fill: { paint: { kind: 'process', cmyk: [0, 0.6, 1, 0] } } },
          {
            kind: 'path',
            geometry: { subpaths: [corner(40)] },
            fill: { paint: { kind: 'process', cmyk: [0, 0.6, 1, 0] } },
            stroke: { paint: black, width: mm(1) },
          },
        ],
      },
      {
        name: 'Open clip',
        items: [
          {
            kind: 'clipGroup',
            clip: {
              subpaths: [
                {
                  start: point(72, 10),
                  segments: [
                    { kind: 'line', to: point(92, 10) },
                    { kind: 'line', to: point(92, 30) },
                    { kind: 'line', to: point(72, 30) },
                  ],
                  closed: false,
                },
              ],
            },
            items: [{ kind: 'path', geometry: rectangle([70, 8, 94, 32]), fill: { paint: { kind: 'process', cmyk: [1, 0, 0, 0] } } }],
          },
        ],
      },
    ],
    lastModified: pdfDate({ year: 2026, month: 12, day: 18, hour: 12, minute: 0, second: 0, offset: 'Z' }),
    title: 'Illustrator open path check',
  };
};

/**
 * Three artboards of different sizes at different positions for the Illustrator manual check of several artboards: Front, 100 × 70 mm, at the origin; Back, 60 × 50 mm, 20 mm right of Front and 30 mm lower; and 帯 ラベル, 80 × 30 mm, 20 mm above Front and 10 mm left of it. Each layer draws on every artboard, so a page that misplaces an artboard shows another artboard's artwork.
 */
export const artboardManualCheckModel = (): IllustratorDocument<Uint8Array> => {
  const artboards = [
    { left: 0, bottom: 0, width: 100, height: 70, name: 'Front' },
    { left: 120, bottom: -30, width: 60, height: 50, name: 'Back' },
    { left: -10, bottom: 90, width: 80, height: 30, name: '帯 ラベル' },
  ] as const;
  return {
    artboards: artboards.map(({ left, bottom, width, height, name }) => ({ x: mm(left), y: mm(bottom), width: mm(width), height: mm(height), name })),
    bleed: mm(3),
    layers: [
      {
        name: 'Fills',
        items: artboards.map(({ left, bottom }, index) => ({
          kind: 'path',
          geometry: rectangle([left + 10, bottom + 10, left + 25 + 10 * index, bottom + 25]),
          fill: { paint: { kind: 'process', cmyk: [index === 0 ? 1 : 0, index === 1 ? 1 : 0, index === 2 ? 1 : 0, 0] } },
        })),
      },
      {
        name: 'Frames',
        items: artboards.map(({ left, bottom, width, height }) => ({
          kind: 'path',
          geometry: rectangle([left + 5, bottom + 5, left + width - 5, bottom + height - 5]),
          stroke: { paint: { kind: 'process', cmyk: [0, 0, 0, 1] }, width: mm(0.5) },
        })),
      },
    ],
    lastModified: pdfDate({ year: 2026, month: 12, day: 18, hour: 12, minute: 0, second: 0, offset: 'Z' }),
    title: 'Illustrator artboard check',
  };
};

/** Artwork for the manual check of a native copy attached to a page another writer drew: a CMYK filled rectangle and a CMYK raster on one layer, and a frame stroked in the spot `Cut` on another, on a 100 × 70 mm artboard. */
export const attachedPageManualCheckModel = (): IllustratorDocument<Uint8Array> => ({
  artboards: [{ width: mm(100), height: mm(70) }],
  layers: [
    {
      name: 'Attached artwork',
      items: [
        { kind: 'path', geometry: rectangle([10, 10, 50, 40]), fill: { paint: { kind: 'process', cmyk: [0, 0.6, 1, 0] } } },
        {
          kind: 'raster',
          width: 2,
          height: 2,
          bounds: { x: mm(60), y: mm(15), width: mm(30), height: mm(30) },
          color: { space: 'cmyk', samples: Uint8Array.of(255, 0, 0, 0, 0, 255, 0, 0, 0, 0, 255, 0, 0, 0, 0, 255) },
          alpha: Uint8Array.of(255, 255, 255, 255),
        },
      ],
    },
    {
      name: 'Attached cut line',
      items: [
        {
          kind: 'path',
          geometry: rectangle([5, 5, 95, 65]),
          stroke: { paint: { kind: 'spot', spot: { name: 'Cut', alternate: { space: 'cmyk', components: [0, 1, 0, 0] } } }, width: mm(0.5) },
        },
      ],
    },
  ],
  lastModified: pdfDate({ year: 2026, month: 12, day: 20, hour: 12, minute: 0, second: 0, offset: 'Z' }),
});

// A layer of one rectangle 18 mm wide and 50 mm tall, 10 mm above the artboard's bottom edge, filled with a process colour.
const filledLayer = (name: string, left: number, cmyk: readonly [number, number, number, number]): Layer<Uint8Array> => ({
  name,
  items: [{ kind: 'path', geometry: rectangle([left, 10, left + 18, 60]), fill: { paint: { kind: 'process', cmyk } } }],
});

/**
 * Four layers that tell printing apart from showing, for the Illustrator manual check, each holding one rectangle 18 mm wide on a 100 × 70 mm artboard.
 * From the top of the Layers panel: Prints, shown and printing, black; Does not print, shown and not printing, yellow, the one process plate no other shown layer uses; Hidden, hidden and printing, cyan; and Hidden, prints, hidden and given `printable: false`, which its native copy records as printing, magenta.
 */
export const nonPrintingLayerManualCheckModel = (): IllustratorDocument<Uint8Array> => {
  return {
    artboards: [{ width: mm(100), height: mm(70) }],
    layers: [
      { ...filledLayer('Hidden, prints', 78, [0, 1, 0, 0]), visible: false, printable: false },
      { ...filledLayer('Hidden', 54, [1, 0, 0, 0]), visible: false },
      { ...filledLayer('Does not print', 30, [0, 0, 1, 0]), printable: false },
      filledLayer('Prints', 6, [0, 0, 0, 1]),
    ],
    lastModified: pdfDate({ year: 2026, month: 12, day: 21, hour: 12, minute: 0, second: 0, offset: 'Z' }),
  };
};

/**
 * Rasters that tint the black process swatch for the Illustrator manual check: a ramp from no ink on the left to black on the right, and a disc with a soft edge on three layers, as a CMYK design, the plate under it and the same plate at 30 %.
 */
export const processRasterManualCheckModel = (): IllustratorDocument<Uint8Array> => {
  const swatch = { name: 'C=0 M=0 Y=0 K=100', cmyk: [0, 0, 0, 1] } as const;
  const cut: SpotColor = {
    name: 'Ｃｕｔ',
    nameBytes: Uint8Array.of(0x82, 0x62, 0x82, 0x95, 0x82, 0x94),
    alternate: { space: 'rgb', components: [0, 0, 1], nativeCmyk: [0.92, 0.75, 0, 0] },
  };
  const size = 64;
  const alpha = new Uint8Array(size * size);
  const cmyk = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const index = y * size + x;
      const [fromX, fromY] = [x + 0.5 - size / 2, y + 0.5 - size / 2];
      const distance = Math.sqrt(fromX * fromX + fromY * fromY);
      alpha[index] = Math.round(255 * Math.max(0, Math.min(1, (size / 2 - distance) / 6)));
      cmyk[index * 4] = x * 4;
      cmyk[index * 4 + 1] = y * 4;
      cmyk[index * 4 + 2] = x < size / 2 ? 200 : 0;
    }
  }
  const bounds = { x: mm(10), y: mm(10), width: mm(40), height: mm(40) };
  const disc: PathGeometry = circle(30, 30, 22);
  const plate: RasterItem<Uint8Array> = { kind: 'raster', width: size, height: size, bounds, color: { space: 'process', swatch, samples: alpha }, alpha };
  const steps = 16;
  const ramp: RasterItem<Uint8Array> = {
    kind: 'raster',
    width: steps,
    height: 1,
    bounds: { x: mm(10), y: mm(62), width: mm(40), height: mm(6) },
    color: { space: 'process', swatch, samples: Uint8Array.from({ length: steps }, (_, step) => step * 17) },
    alpha: new Uint8Array(steps).fill(255),
  };
  const clipped = (item: RasterItem<Uint8Array>): ReadonlyArray<Item<Uint8Array>> => [{ kind: 'clipGroup', clip: disc, items: [item] }];
  return {
    artboards: [{ width: mm(60), height: mm(72) }],
    layers: [
      { name: 'プライマー', opacity: 0.3, items: clipped(plate) },
      { name: '白', items: clipped(plate) },
      { name: 'デザイン', items: clipped({ ...plate, color: { space: 'cmyk', samples: cmyk } }) },
      { name: 'Ramp', items: [ramp] },
      { name: 'Cut line', items: [{ kind: 'path', geometry: disc, stroke: { paint: { kind: 'spot', spot: cut }, width: 0.001 } }] },
    ],
    lastModified: pdfDate({ year: 2026, month: 12, day: 19, hour: 12, minute: 0, second: 0, offset: 'Z' }),
    title: 'Illustrator process raster check',
  };
};

// A generated design page of 100 by 100 points: a CMYK raster ramp under a square clip, a square in the spot 特色 named in Shift_JIS, two squares in a transparency group drawn at alpha 0.5, and an overprinting black bar.
const placedDesign = (): Uint8Array => {
  // 16 by 8 pixels, cyan rising across and magenta down.
  const ramp = Array.from({ length: 8 * 16 }, (_, pixel) => [(pixel % 16) * 17, Math.floor(pixel / 16) * 36, 0, 0]).flat();
  const hex = `${ramp.map(value => value.toString(16).padStart(2, '0')).join('')}>`;
  const content = [
    'q 10 50 40 40 re W n q 60 0 0 30 5 55 cm /I Do Q Q',
    '/S cs 1 scn 10 10 30 30 re f',
    'q /A gs /G Do Q',
    'q /O gs 0 0 0 1 k 50 10 40 10 re f Q',
  ].join('\n');
  // ISO 32000-1:2008, 7.3.5: the colorant name 特色 as its Shift_JIS bytes 93 C1 90 46.
  const resources =
    '/ColorSpace<</S[/Separation/#93#C1#90#46/DeviceCMYK<</FunctionType 2/Domain[0 1]/C0[0 0 0 0]/C1[0 0.5 1 0]/N 1>>]>>/XObject<</I 5 0 R/G 6 0 R>>/ExtGState<</A<</ca 0.5/CA 0.5>>/O<</op true/OP true/OPM 1>>>>';
  return buildPdf([
    {
      xref: 'classic',
      trailer: '/Root 1 0 R',
      objects: [
        { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
        { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
        { number: 3, body: `<</Type/Page/Parent 2 0 R/MediaBox[0 0 100 100]/Contents 4 0 R/Resources<<${resources}>>>>` },
        { number: 4, body: streamBody('', content) },
        { number: 5, body: streamBody('/Type/XObject/Subtype/Image/Filter/ASCIIHexDecode/Width 16/Height 8/BitsPerComponent 8/ColorSpace/DeviceCMYK', hex) },
        {
          number: 6,
          body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 100 100]/Group<</S/Transparency>>', '0 1 0 0 k 55 55 25 25 re f 0 0 1 0 k 65 65 25 25 re f'),
        },
      ],
    },
  ]).bytes;
};

// An octagon cut from the box of a placement whose lower-left corner is x y, 100 points on a side.
const octagon = (x: number, y: number): PathGeometry => ({
  subpaths: [
    {
      start: [x + 10, y],
      segments: [
        { kind: 'line', to: [x + 90, y] },
        { kind: 'line', to: [x + 100, y + 10] },
        { kind: 'line', to: [x + 100, y + 90] },
        { kind: 'line', to: [x + 90, y + 100] },
        { kind: 'line', to: [x + 10, y + 100] },
        { kind: 'line', to: [x, y + 90] },
        { kind: 'line', to: [x, y + 10] },
      ],
    },
  ],
});

/** Four placements of a generated design page, converted with `convertPageToItems`, the lower right one turned a quarter anticlockwise, each a clipping group of an octagon; it throws if the converter refuses or approximates anything, so that the file holds the whole design. */
export const placedArtworkManualCheckModel = (): IllustratorDocument => {
  const placements: ReadonlyArray<PagePlacement> = [
    { matrix: [1, 0, 0, 1, 20, 20], clip: octagon(20, 20) },
    { matrix: [0, 1, -1, 0, 240, 20], clip: octagon(140, 20) },
    { matrix: [1, 0, 0, 1, 20, 140], clip: octagon(20, 140) },
    { matrix: [1, 0, 0, 1, 140, 140], clip: octagon(140, 140) },
  ];
  const converted = convertPageToItems(loadDocument(placedDesign()), 0, { placements });
  const items = converted.placements.map(({ item, refused, approximated }) => {
    if (item === undefined || refused.length > 0 || approximated.length > 0) {
      throw new Error('the placed design must convert whole');
    }
    return item;
  });
  return {
    artboards: [{ width: 260, height: 260 }],
    layers: [{ name: 'Placed artwork', items }],
    lastModified: pdfDate({ year: 2026, month: 12, day: 20, hour: 12, minute: 0, second: 0, offset: 'Z' }),
    title: 'Illustrator placed artwork check',
  };
};

// A label outlined with `outlineText`, which must have a glyph with an outline.
const label = (font: OpenTypeFont, text: string, options: OutlineTextOptions): Item => {
  const group = outlineText(font, text, options);
  if (group === undefined) {
    throw new Error('the label must have an outline');
  }
  return group;
};

// The widths of the label TrueType font's l, o and =, in glyph space, 1,000 units to the em.
const TEXT_WIDTHS = Array.from({ length: 0x6f - 0x3d + 1 }, (_, at) =>
  String(
    new Map([
      [0x3d, 500],
      [0x6c, 375],
      [0x6f, 437.5],
    ]).get(at + 0x3d) ?? 0,
  ),
).join(' ');

// A generated page of 180 by 90 points with the label fonts embedded: TrueType l, o and = in render mode 2, filled black and stroked cyan; CFF あ in magenta; and a yellow rectangle clipped by TrueType o in render mode 7.
const textDesign = (): Uint8Array => {
  const content = [
    '0 0 0 1 k 1 0 0 0 K BT /T 36 Tf 2 Tr 10 50 Td (lo=) Tj ET',
    '0 1 0 0 k BT /C 36 Tf 0 Tr 80 50 Td <0001> Tj ET',
    'q BT /T 48 Tf 7 Tr 130 10 Td (o) Tj ET 0 0 1 0 k 120 5 50 40 re f Q',
  ].join('\n');
  return buildPdf([
    {
      xref: 'classic',
      trailer: '/Root 1 0 R',
      objects: [
        { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
        { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
        { number: 3, body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 180 90]/Contents 4 0 R/Resources<</Font<</T 5 0 R/C 8 0 R>>>>>>' },
        { number: 4, body: streamBody('', content) },
        {
          number: 5,
          body: `<</Type/Font/Subtype/TrueType/BaseFont/Label/Encoding/WinAnsiEncoding/FirstChar 61/LastChar 111/Widths[${TEXT_WIDTHS}]/FontDescriptor 6 0 R>>`,
        },
        { number: 6, body: '<</Type/FontDescriptor/FontName/Label/Flags 32/Ascent 800/Descent -200/FontFile2 7 0 R>>' },
        { number: 7, body: streamBody('', latin1Text(labelTrueTypeProgram())) },
        { number: 8, body: '<</Type/Font/Subtype/Type0/BaseFont/LabelCff/Encoding/Identity-H/DescendantFonts[9 0 R]>>' },
        {
          number: 9,
          body: '<</Type/Font/Subtype/CIDFontType0/BaseFont/LabelCff/CIDSystemInfo<</Registry(Adobe)/Ordering(Identity)/Supplement 0>>/FontDescriptor 10 0 R/DW 625>>',
        },
        { number: 10, body: '<</Type/FontDescriptor/FontName/LabelCff/Flags 4/Ascent 800/Descent -200/FontFile3 11 0 R>>' },
        { number: 11, body: streamBody('/Subtype/OpenType', latin1Text(labelCffProgram())) },
      ],
    },
  ]).bytes;
};

/** Four labels outlined with `outlineText` at 36 points in the synthetic label fonts: TrueType `o` with its counter, the composite `=`, `x` with a mark below and one above and the shifted `l`, in black; CFF `あ` with its counter, in black; `o=` stroked in magenta with no fill; and `ol` in cyan, turned a quarter anticlockwise; and, on a layer of its own above them, a generated page of TrueType text in render mode 2, CFF text and a text clip in render mode 7 converted with `convertPageToItems`, which throws if the converter refuses or approximates anything. */
export const outlinedTextManualCheckModel = (): IllustratorDocument => {
  const trueType = labelTrueType();
  const black = { paint: { kind: 'process', cmyk: [0, 0, 0, 1] } } as const;
  const [placed] = convertPageToItems(loadDocument(textDesign()), 0, {
    placements: [
      {
        matrix: [1, 0, 0, 1, 10, 145],
        clip: {
          subpaths: [
            {
              start: [10, 145],
              segments: [
                { kind: 'line', to: [190, 145] },
                { kind: 'line', to: [190, 235] },
                { kind: 'line', to: [10, 235] },
              ],
            },
          ],
        },
      },
    ],
  }).placements;
  if (placed?.item === undefined || placed.refused.length > 0 || placed.approximated.length > 0) {
    throw new Error('the text design must convert whole');
  }
  return {
    artboards: [{ width: 200, height: 240 }],
    layers: [
      {
        name: 'Outlined text',
        items: [
          label(trueType, 'o=x\u0323\u0301 l', { fontSize: 36, matrix: [1, 0, 0, 1, 20, 90], fill: black }),
          label(labelCff(), '\u3042', { fontSize: 36, matrix: [1, 0, 0, 1, 140, 90], fill: black }),
          label(trueType, 'o=', { fontSize: 36, matrix: [1, 0, 0, 1, 20, 20], stroke: { paint: { kind: 'process', cmyk: [0, 1, 0, 0] }, width: 1 } }),
          label(trueType, 'ol', { fontSize: 36, matrix: [0, 1, -1, 0, 180, 20], fill: { paint: { kind: 'process', cmyk: [1, 0, 0, 0] } } }),
        ],
      },
      { name: 'Converted text', items: [placed.item] },
    ],
    lastModified: pdfDate({ year: 2026, month: 12, day: 20, hour: 12, minute: 0, second: 0, offset: 'Z' }),
    title: 'Illustrator outlined text check',
  };
};

/** The blend mode codes whose mode is not confirmed, each with the opacity its group is written at in place of the code, so that the manual-check script can find the group's trailer in the native copy and write the code there. */
export const RAW_BLEND_CODES: ReadonlyArray<readonly [code: number, opacity: number]> = [
  [4, 0.996],
  [5, 0.997],
  [8, 0.998],
  [9, 0.999],
];

// The blend mode of each native code from 0 to 15, in code order, or the raw code where the mode is not confirmed.
const BLEND_GRID = [
  'Normal',
  'Multiply',
  'Screen',
  'Overlay',
  4,
  5,
  'ColorDodge',
  'ColorBurn',
  8,
  9,
  'Difference',
  'Exclusion',
  'Hue',
  'Saturation',
  'Color',
  'Luminosity',
] as const;

// The bottom edge, in millimetres, of a row of the blend-mode grid, counted from the top.
const blendRowBottom = (row: number): number => 120 - row * 40;

/**
 * Artwork for the Illustrator blend-mode check on a 160 × 200 mm artboard.
 * The bottom layer, `Backdrop`, holds an orange stripe and a blue stripe under each row of a 4 by 4 grid of 40 mm cells; above it, one layer for each native blend code from 0 to 15, named by the code and its mode, or `raw` for codes 4, 5, 8 and 9, holds one group at opacity 1, not isolated, around a magenta square that straddles both stripes of its row and the paper above them, the grid read from the upper left in code order.
 * The groups of codes 4, 5, 8 and 9 are under Normal at the opacities `RAW_BLEND_CODES` gives, which the manual-check script replaces with the code in the native copy.
 * The top layer holds, above the grid, a clipping group whose last item is a group under Multiply at opacity 0.5 holding a magenta rectangle wider than the clip, over an orange stripe of the backdrop.
 */
export const blendManualCheckModel = (): IllustratorDocument<Uint8Array> => {
  const orange = [0, 0.6, 1, 0] as const;
  const blue = [1, 0.6, 0, 0] as const;
  const magenta = { paint: { kind: 'process', cmyk: [0, 1, 0, 0] } } as const;
  const stripes = [0, 1, 2, 3].flatMap((row): Array<Item<Uint8Array>> => [
    { kind: 'path', geometry: rectangle([0, blendRowBottom(row) + 4, 160, blendRowBottom(row) + 16]), fill: { paint: { kind: 'process', cmyk: orange } } },
    { kind: 'path', geometry: rectangle([0, blendRowBottom(row) + 16, 160, blendRowBottom(row) + 24]), fill: { paint: { kind: 'process', cmyk: blue } } },
  ]);
  const cells = BLEND_GRID.map((mode, code): Layer<Uint8Array> => {
    const left = (code % 4) * 40 + 8;
    const bottom = blendRowBottom(Math.floor(code / 4)) + 8;
    const square: Item<Uint8Array> = { kind: 'path', geometry: rectangle([left, bottom, left + 24, bottom + 24]), fill: magenta };
    if (typeof mode === 'number') {
      const opacity = RAW_BLEND_CODES.find(([raw]) => raw === mode)?.[1] ?? 1;
      return { name: `${String(code)} raw`, items: [{ kind: 'group', opacity, isolated: false, items: [square] }] };
    }
    return { name: `${String(code)} ${mode}`, items: [{ kind: 'group', opacity: 1, isolated: false, blendMode: mode, items: [square] }] };
  });
  return {
    artboards: [{ width: mm(160), height: mm(200) }],
    layers: [
      {
        name: 'Backdrop',
        items: [...stripes, { kind: 'path', geometry: rectangle([0, 172, 160, 184]), fill: { paint: { kind: 'process', cmyk: orange } } }],
      },
      ...cells,
      {
        name: 'Clipped Multiply 50%',
        items: [
          {
            kind: 'clipGroup',
            clip: rectangle([40, 166, 120, 194]),
            items: [
              { kind: 'path', geometry: rectangle([44, 168, 60, 192]), fill: { paint: { kind: 'process', cmyk: blue } } },
              { kind: 'group', opacity: 0.5, blendMode: 'Multiply', items: [{ kind: 'path', geometry: rectangle([20, 170, 140, 190]), fill: magenta }] },
            ],
          },
        ],
      },
    ],
    lastModified: pdfDate({ year: 2026, month: 12, day: 21, hour: 12, minute: 0, second: 0, offset: 'Z' }),
  };
};

// The two lines of a crop mark at the artboard corner (x, y), each 4 mm long and 5 mm in from the corner, `sx` and `sy` pointing into the artboard.
const cropMark = (x: number, y: number, sx: 1 | -1, sy: 1 | -1): PathGeometry => ({
  subpaths: [
    { start: point(x + sx * 5, y), segments: [{ kind: 'line', to: point(x + sx * 5, y + sy * 4) }], closed: false },
    { start: point(x, y + sy * 5), segments: [{ kind: 'line', to: point(x + sx * 4, y + sy * 5) }], closed: false },
  ],
});

/**
 * Registration artwork for the Illustrator manual check on a 100 × 70 mm artboard, under the default registration name.
 * The bottom layer, `Spot`, holds a rectangle filled with the spot `特色` over the left half; the top layer, `Registration`, holds crop marks at the four corners stroked in registration at 0.25 pt and 100 %, a square filled in registration at 30 % that lies half over the spot rectangle, and a square stroked in registration at 1 pt and 100 % beside it.
 */
export const registrationManualCheckModel = (): IllustratorDocument<Uint8Array> => {
  const registration = { kind: 'registration', tint: 1 } as const;
  const marks = [cropMark(0, 0, 1, 1), cropMark(100, 0, -1, 1), cropMark(100, 70, -1, -1), cropMark(0, 70, 1, -1)].map((geometry): Item<Uint8Array> => ({
    kind: 'path',
    geometry,
    stroke: { paint: registration, width: 0.25 },
  }));
  return {
    artboards: [{ width: mm(100), height: mm(70) }],
    layers: [
      {
        name: 'Spot',
        items: [
          {
            kind: 'path',
            geometry: rectangle([0, 0, 50, 70]),
            fill: { paint: { kind: 'spot', spot: { name: '特色', alternate: { space: 'cmyk', components: [0, 0.6, 1, 0.1] } } } },
          },
        ],
      },
      {
        name: 'Registration',
        items: [
          ...marks,
          { kind: 'path', geometry: rectangle([40, 25, 60, 45]), fill: { paint: { kind: 'registration', tint: 0.3 } } },
          { kind: 'path', geometry: rectangle([70, 25, 90, 45]), stroke: { paint: registration, width: 1 } },
        ],
      },
    ],
    lastModified: pdfDate({ year: 2026, month: 12, day: 21, hour: 12, minute: 0, second: 0, offset: 'Z' }),
  };
};

const COS_30 = Math.sqrt(3) / 2;

// A square of side 6 pt stroked in black around a point, on top of the raster whose corner it marks.
const cornerMark = (x: number, y: number): Item<Uint8Array> => ({
  kind: 'path',
  geometry: {
    subpaths: [
      {
        start: [x - 3, y - 3],
        segments: [
          { kind: 'line', to: [x + 3, y - 3] },
          { kind: 'line', to: [x + 3, y + 3] },
          { kind: 'line', to: [x - 3, y + 3] },
        ],
      },
    ],
  },
  stroke: { paint: { kind: 'process', cmyk: [0, 0, 0, 1] }, width: 0.5 },
});

/** The placements of the rasters of `matrixRasterManualCheckModel`, in points: upright, mirrored, a quarter turn anticlockwise, a quarter turn clockwise, 30 degrees anticlockwise and skewed, each 60 pt along its rows and 24 pt along its columns. */
export const MANUAL_CHECK_MATRICES: ReadonlyArray<readonly [a: number, b: number, c: number, d: number, e: number, f: number]> = [
  [60, 0, 0, 24, 30, 170],
  [-60, 0, 0, 24, 210, 170],
  [0, 60, -24, 0, 290, 150],
  [0, -60, 24, 0, 330, 210],
  [60 * COS_30, 30, -12, 24 * COS_30, 60, 40],
  [60, 0, 16, 24, 170, 50],
];

/**
 * Rasters placed by matrices for the Illustrator manual check, on a 400 × 250 pt artboard, on one layer, `Matrices`.
 * Each of six 3 × 2 pixel CMYK rasters has a cyan top-left pixel, a magenta top-right one, a yellow bottom-left one and a black bottom-right one, with white between, and is placed by one of `MANUAL_CHECK_MATRICES`; a 4 × 2 pixel spot plate of `特色`, each row a ramp from no ink on the left to full tint on the right, is turned 30 degrees anticlockwise. Above each raster a black square of side 6 pt is centred where its top-left corner must land, at (e + c, f + d) of its matrix (ISO 32000-1:2008, 8.9.4).
 */
export const matrixRasterManualCheckModel = (): IllustratorDocument<Uint8Array> => {
  const corners = Uint8Array.of(255, 0, 0, 0, 0, 0, 0, 0, 0, 255, 0, 0, 0, 0, 255, 0, 0, 0, 0, 0, 0, 0, 0, 255);
  const plate = [80 * COS_30, 40, -16, 32 * COS_30, 280, 30] as const;
  const rasters = MANUAL_CHECK_MATRICES.map((matrix): RasterItem<Uint8Array> => ({
    kind: 'raster',
    width: 3,
    height: 2,
    matrix,
    color: { space: 'cmyk', samples: corners },
    alpha: new Uint8Array(6).fill(255),
  }));
  const spot: RasterItem<Uint8Array> = {
    kind: 'raster',
    width: 4,
    height: 2,
    matrix: plate,
    color: {
      space: 'spot',
      spot: { name: '特色', alternate: { space: 'cmyk', components: [0, 0.6, 1, 0.1] } },
      samples: Uint8Array.of(0, 85, 170, 255, 0, 85, 170, 255),
    },
    alpha: new Uint8Array(8).fill(255),
  };
  const marks = [...MANUAL_CHECK_MATRICES, plate].map(([, , c, d, e, f]) => cornerMark(e + c, f + d));
  return {
    artboards: [{ width: 400, height: 250 }],
    layers: [{ name: 'Matrices', items: [...rasters, spot, ...marks] }],
    lastModified: pdfDate({ year: 2026, month: 12, day: 21, hour: 12, minute: 0, second: 0, offset: 'Z' }),
  };
};

const box = (left: number, bottom: number, right: number, top: number): Subpath => ({
  start: [left, bottom],
  segments: [
    { kind: 'line', to: [right, bottom] },
    { kind: 'line', to: [right, top] },
    { kind: 'line', to: [left, top] },
  ],
});

const shaded = (subpath: Subpath, start: Point, end: Point, stops: ReadonlyArray<GradientStop>, name?: string): Item<Uint8Array> => {
  const gradient: LinearGradient = { shape: { kind: 'linear', start, end }, stops, ...(name === undefined ? null : { name }) };
  return { kind: 'path', geometry: { subpaths: [subpath] }, fill: { paint: { kind: 'gradient', gradient } } };
};

const CYAN_TO_BLACK: ReadonlyArray<GradientStop> = [
  { offset: 0, color: { kind: 'process', cmyk: [1, 0, 0, 0] } },
  { offset: 1, color: { kind: 'process', cmyk: [0, 0, 0, 1] } },
];

/**
 * Linear gradient fills for the Illustrator manual check, on a 400 × 300 pt artboard in three rows, measured in points from its lower-left corner:
 * - top row: `Cyan to black` across a rectangle from x 20 to 120, its ramp from 20 % inside the left edge to 20 % before the right; the same definition on a shape whose top is a curve, at 30°; and `Yellow to cyan` pointing down and to the left;
 * - middle row: `Three stops`, white, magenta and black at 0, 30 % and 100 % with midpoints of 20 % and 80 %; `Gold to white`, from the spot `Gold` with its CMYK alternate at 30 % tint; and `Sky to yellow`, from the spot `Sky` with its RGB alternate to process yellow;
 * - bottom row: an unnamed magenta-to-yellow gradient running up, and `Open path` filling an open subpath.
 */
export const gradientManualCheckModel = (): IllustratorDocument<Uint8Array> => {
  const gold: SpotColor = { name: 'Gold', alternate: { space: 'cmyk', components: [0, 0.3, 0.9, 0.1] } };
  const sky: SpotColor = { name: 'Sky', alternate: { space: 'rgb', components: [0.2, 0.6, 1], nativeCmyk: [0.8, 0.3, 0, 0] } };
  const curved: Subpath = {
    start: [150, 200],
    segments: [
      { kind: 'curve', control1: [150, 300], control2: [250, 300], to: [250, 200] },
      { kind: 'line', to: [250, 180] },
      { kind: 'line', to: [150, 180] },
    ],
  };
  const open: Subpath = {
    start: [150, 20],
    segments: [
      { kind: 'line', to: [250, 20] },
      { kind: 'line', to: [200, 80] },
    ],
    closed: false,
  };
  return {
    artboards: [{ width: 400, height: 300 }],
    layers: [
      {
        name: 'Gradients',
        items: [
          shaded(box(20, 200, 120, 260), [40, 230], [100, 230], CYAN_TO_BLACK, 'Cyan to black'),
          // 30° from (170, 190): 60 pt along (cos 30°, sin 30°).
          shaded(curved, [170, 190], [170 + 30 * Math.sqrt(3), 220], CYAN_TO_BLACK, 'Cyan to black'),
          shaded(
            box(280, 200, 380, 260),
            [370, 255],
            [290, 205],
            [
              { offset: 0, color: { kind: 'process', cmyk: [0, 0, 1, 0] } },
              { offset: 1, color: { kind: 'process', cmyk: [1, 0, 0, 0] } },
            ],
            'Yellow to cyan',
          ),
          shaded(
            box(20, 100, 120, 160),
            [20, 130],
            [120, 130],
            [
              { offset: 0, midpoint: 0.2, color: { kind: 'process', cmyk: [0, 0, 0, 0] } },
              { offset: 0.3, midpoint: 0.8, color: { kind: 'process', cmyk: [0, 1, 0, 0] } },
              { offset: 1, color: { kind: 'process', cmyk: [0, 0, 0, 1] } },
            ],
            'Three stops',
          ),
          shaded(
            box(150, 100, 250, 160),
            [150, 130],
            [250, 130],
            [
              { offset: 0, color: { kind: 'spot', spot: gold, tint: 0.3 } },
              { offset: 1, color: { kind: 'process', cmyk: [0, 0, 0, 0] } },
            ],
            'Gold to white',
          ),
          shaded(
            box(280, 100, 380, 160),
            [280, 130],
            [380, 130],
            [
              { offset: 0, color: { kind: 'spot', spot: sky } },
              { offset: 1, color: { kind: 'process', cmyk: [0, 0, 1, 0] } },
            ],
            'Sky to yellow',
          ),
          shaded(
            box(20, 20, 120, 80),
            [70, 20],
            [70, 80],
            [
              { offset: 0, color: { kind: 'process', cmyk: [0, 1, 0, 0] } },
              { offset: 1, color: { kind: 'process', cmyk: [0, 0, 1, 0] } },
            ],
          ),
          shaded(
            open,
            [150, 50],
            [250, 50],
            [
              { offset: 0, color: { kind: 'process', cmyk: [0, 0, 0, 1] } },
              { offset: 1, color: { kind: 'process', cmyk: [1, 0, 0, 0] } },
            ],
            'Open path',
          ),
        ],
      },
    ],
    lastModified: pdfDate({ year: 2026, month: 12, day: 21, hour: 12, minute: 0, second: 0, offset: 'Z' }),
  };
};

/** The curve reaches y = 95, with its controls at 120, so its centre is at y = 52.5. */
export const radialManualCheckModel = (): IllustratorDocument<Uint8Array> => ({
  artboards: [{ width: 240, height: 130 }],
  lastModified: pdfDate({ year: 2026, month: 12, day: 21, hour: 12, minute: 0, second: 0, offset: 'Z' }),
  gradientName: 'Farbverlauf',
  layers: [
    {
      name: 'Circles',
      items: [
        {
          kind: 'path',
          geometry: { subpaths: [box(10, 10, 110, 90)] },
          fill: { paint: { kind: 'gradient', gradient: { shape: { kind: 'radial', center: [60, 50], radius: 35 }, stops: CYAN_TO_BLACK } } },
        },
        {
          kind: 'path',
          transparency: { opacity: 0.65 },
          geometry: {
            subpaths: [
              {
                start: [130, 20],
                segments: [
                  { kind: 'curve', control1: [130, 120], control2: [230, 120], to: [230, 20] },
                  { kind: 'line', to: [230, 10] },
                  { kind: 'line', to: [130, 10] },
                ],
              },
            ],
          },
          fill: {
            paint: {
              kind: 'gradient',
              gradient: {
                shape: { kind: 'radial', center: [180, 52.5], radius: 48 },
                stops: [
                  { offset: 0, midpoint: 0.3, color: { kind: 'process', cmyk: [0, 1, 0, 0] } },
                  { offset: 1, color: { kind: 'process', cmyk: [0, 0, 1, 0] } },
                ],
              },
            },
          },
        },
      ],
    },
  ],
});

/** Repeated layer names, gray without alpha, a spot with RGB alternate and a transparent compound path. */
export const objectManualCheckModel = (): IllustratorDocument<Uint8Array> => ({
  artboards: [{ width: 240, height: 130 }],
  lastModified: pdfDate({ year: 2026, month: 12, day: 21, hour: 12, minute: 0, second: 0, offset: 'Z' }),
  layers: [
    {
      name: 'Art',
      items: [
        {
          kind: 'raster',
          width: 4,
          height: 1,
          bounds: { x: 10, y: 10, width: 220, height: 48 },
          color: { space: 'gray', samples: Uint8Array.of(0, 85, 170, 255) },
        },
        {
          kind: 'raster',
          width: 4,
          height: 1,
          bounds: { x: 10, y: 72, width: 220, height: 48 },
          color: {
            space: 'spot',
            spot: { name: 'Sky', alternate: { space: 'rgb', components: [0.2, 0.6, 1], nativeCmyk: [0.8, 0.3, 0, 0] } },
            samples: Uint8Array.of(255, 170, 85, 0),
          },
          alpha: Uint8Array.of(255, 192, 128, 64),
          transparency: { opacity: 0.7, blendMode: 'Multiply', alphaIsShape: true },
        },
      ],
    },
    {
      name: 'Art',
      items: [
        {
          kind: 'path',
          geometry: { fillRule: 'evenodd', subpaths: [box(40, 30, 200, 100), box(60, 43, 180, 87)] },
          fill: { paint: { kind: 'process', cmyk: [0, 1, 0, 0] } },
          transparency: { opacity: 0.4, blendMode: 'Screen' },
        },
      ],
    },
  ],
});
