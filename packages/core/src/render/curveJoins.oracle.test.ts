import { mkdtempDisposable, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { loadDocument } from '@pdfwright/core';
import { decodePng } from '@pdfwright/core/codec';
import { renderPage } from '@pdfwright/core/render';
import { buildPdf, streamBody } from '@pdfwright/core/testing';
import { chromium } from 'playwright';
import { afterAll, describe, expect, it } from 'vitest';

import { runChecked } from '../../../../scripts/readerOracle.ts';

// Strokes of curves under miter and bevel joins against two stroke engines that connect the flattened pieces inside a curve without a join, as ISO 32000-1:2008, 8.4.3.4 and 8.5.3.2 draw a curve: cairo (pdftocairo), which forces round joins while it decomposes a spline, and Skia (Chromium's canvas), which offsets the curve itself and adds a disc at a cusp. Ghostscript, MuPDF and Poppler's Splash draw the join style at each flattened piece, so they show the defect this test guards against and do not judge it.

/** A rendered page as its ink, 255 minus the red or grey sample of black strokes on white paper, rows from the top. */
interface InkImage {
  readonly width: number;
  readonly height: number;
  readonly ink: Uint8Array;
}

type Operation = readonly ['m', number, number] | readonly ['c', number, number, number, number, number, number];

interface Scene {
  readonly name: string;
  readonly width: number;
  readonly join: 'miter' | 'bevel';
  readonly limit: number;
  readonly dash: ReadonlyArray<number>;
  readonly phase: number;
  readonly operations: ReadonlyArray<Operation>;
  readonly closed: boolean;
  /** Whether the stroke's lowest point lies on a turn inside a curve rather than at a corner between segments. */
  readonly lowestOnCurve: boolean;
}

const PAGE_WIDTH = 160;
const PAGE_HEIGHT = 120;

const TIGHT_TURN: ReadonlyArray<Operation> = [
  ['m', 80, 80],
  ['c', 70, 30, 80, 30, 70, 60],
];
const CORNER: ReadonlyArray<Operation> = [
  ['m', 10, 30],
  ['c', 30, 90, 60, 90, 80, 30],
  ['c', 100, 90, 130, 90, 150, 30],
];
const plain = { join: 'miter', limit: 10, dash: [], phase: 0, closed: false } as const;

const SCENES: ReadonlyArray<Scene> = [
  { ...plain, name: 'a tightly turning curve', width: 9, operations: TIGHT_TURN, lowestOnCurve: true },
  { ...plain, name: 'the tightly turning curve closed', width: 9, operations: TIGHT_TURN, closed: true, lowestOnCurve: true },
  { ...plain, name: 'the tightly turning curve with bevel joins', width: 9, join: 'bevel', operations: TIGHT_TURN, lowestOnCurve: true },
  { ...plain, name: 'the tightly turning curve dashed', width: 9, dash: [30, 4], operations: TIGHT_TURN, lowestOnCurve: true },
  {
    ...plain,
    name: 'a cusp',
    width: 9,
    operations: [
      ['m', 30, 20],
      ['c', 130, 110, 30, 110, 130, 20],
    ],
    lowestOnCurve: true,
  },
  {
    ...plain,
    name: 'a loop',
    width: 9,
    operations: [
      ['m', 20, 20],
      ['c', 170, 110, -10, 110, 140, 20],
    ],
    lowestOnCurve: true,
  },
  { ...plain, name: 'two curves meeting at a corner', width: 6, operations: CORNER, lowestOnCurve: false },
  { ...plain, name: 'two curves meeting at a corner past a miter limit of 1.5', width: 6, limit: 1.5, operations: CORNER, lowestOnCurve: false },
  { ...plain, name: 'two curves meeting at a corner dashed [500 1]', width: 6, dash: [500, 1], operations: CORNER, lowestOnCurve: false },
  { ...plain, name: 'two curves meeting at a corner dashed [40 3]', width: 6, dash: [40, 3], operations: CORNER, lowestOnCurve: false },
  {
    ...plain,
    name: 'a dashed wave',
    width: 4,
    dash: [12, 5],
    phase: 3,
    operations: [
      ['m', 10, 60],
      ['c', 30, 110, 50, 10, 80, 60],
      ['c', 110, 110, 130, 10, 150, 60],
    ],
    lowestOnCurve: true,
  },
];

// One pixel and ten pixels to the point.
const RESOLUTIONS = [72, 720] as const;

const content = ({ width, join, limit, dash, phase, operations, closed }: Scene): string =>
  [
    `${String(width)} w ${join === 'miter' ? '0' : '2'} j ${String(limit)} M [${dash.join(' ')}] ${String(phase)} d`,
    ...operations.map(([operator, ...operands]) => `${operands.join(' ')} ${operator}`),
    closed ? 'h S' : 'S',
  ].join(' ');

const pdfOf = (scene: Scene): Uint8Array =>
  buildPdf([
    {
      xref: 'classic',
      trailer: '/Root 1 0 R',
      objects: [
        { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
        { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
        { number: 3, body: `<</Type/Page/Parent 2 0 R/MediaBox[0 0 ${String(PAGE_WIDTH)} ${String(PAGE_HEIGHT)}]/Resources<<>>/Contents 4 0 R>>` },
        { number: 4, body: streamBody('', content(scene)) },
      ],
    },
  ]).bytes;

const rendered = (pdf: Uint8Array, pixelsPerInch: number): InkImage => {
  const page = renderPage(loadDocument(pdf), 0, { size: { kind: 'resolution', pixelsPerInch } });
  return {
    width: page.width,
    height: page.height,
    ink: Uint8Array.from({ length: page.width * page.height }, (_, pixel) => 255 - (page.rgba[pixel * 4] ?? Number.NaN)),
  };
};

// Page 1 of `pdf` drawn by cairo in 8-bit grey at its default anti-aliasing.
const cairo = async (pdf: Uint8Array, pixelsPerInch: number): Promise<InkImage> => {
  await using directory = await mkdtempDisposable(path.join(tmpdir(), 'pdfwright-curve-joins-'));
  const input = path.join(directory.path, 'page.pdf');
  await writeFile(input, pdf);
  await runChecked('pdftocairo', ['-gray', '-png', '-singlefile', '-r', String(pixelsPerInch), '-f', '1', '-l', '1', input, path.join(directory.path, 'page')]);
  const png = decodePng(new Uint8Array(await readFile(path.join(directory.path, 'page.png'))));
  if (png.channels !== 1 || png.bitDepth !== 8) {
    throw new Error('pdftocairo wrote no 8-bit grey PNG');
  }
  return { width: png.width, height: png.height, ink: Uint8Array.from(png.samples, sample => 255 - sample) };
};

let browser: ReturnType<typeof chromium.launch> | undefined;

afterAll(async () => {
  await (await browser)?.close();
});

const isInk = (value: unknown): value is ReadonlyArray<number> => Array.isArray(value) && value.every(item => typeof item === 'number');

// The scene stroked on Chromium's 2D canvas, flipped so that y runs up as in PDF user space and scaled to the resolution.
const skia = async (scene: Scene, pixelsPerInch: number): Promise<InkImage> => {
  browser ??= chromium.launch();
  const tab = await (await browser).newPage();
  const scale = pixelsPerInch / 72;
  const width = Math.round(PAGE_WIDTH * scale);
  const height = Math.round(PAGE_HEIGHT * scale);
  const script = `(() => {
    const scene = ${JSON.stringify(scene)};
    const canvas = new OffscreenCanvas(${String(width)}, ${String(height)});
    const g = canvas.getContext('2d');
    g.fillStyle = '#fff';
    g.fillRect(0, 0, ${String(width)}, ${String(height)});
    g.setTransform(${String(scale)}, 0, 0, ${String(-scale)}, 0, ${String(height)});
    g.lineWidth = scene.width;
    g.lineJoin = scene.join;
    g.miterLimit = scene.limit;
    g.lineCap = 'butt';
    g.setLineDash(scene.dash);
    g.lineDashOffset = scene.phase;
    g.beginPath();
    for (const [operator, ...operands] of scene.operations) {
      if (operator === 'm') g.moveTo(...operands); else g.bezierCurveTo(...operands);
    }
    if (scene.closed) g.closePath();
    g.stroke();
    const data = g.getImageData(0, 0, ${String(width)}, ${String(height)}).data;
    return Array.from({ length: ${String(width * height)} }, (_, pixel) => 255 - data[pixel * 4]);
  })()`;
  try {
    const ink: unknown = await tab.evaluate(script);
    if (!isInk(ink)) {
      throw new Error('the canvas returned no ink');
    }
    return { width, height, ink: Uint8Array.from(ink) };
  } finally {
    await tab.close();
  }
};

// Pixels where one image has at least half ink and the other none.
const grossPixels = (a: InkImage, b: InkImage): number =>
  a.ink.reduce((count, ink, pixel) => count + ((ink >= 128 && b.ink[pixel] === 0) || (ink === 0 && (b.ink[pixel] ?? 0) >= 128) ? 1 : 0), 0);

const inkedPixels = ({ ink }: InkImage): number => ink.reduce((count, value) => count + (value > 0 ? 1 : 0), 0);

// The row, from the top, of the lowest pixel with any ink.
const lowestRow = ({ width, height, ink }: InkImage): number => {
  for (let row = height - 1; row >= 0; row--) {
    if (ink.subarray(row * width, (row + 1) * width).some(value => value > 0)) {
      return row;
    }
  }
  return -1;
};

// The worst share either reference gave a correct stroke was 0.40 %, at the real closing joint of the closed curve at 720 pixels per inch, where a curve's end takes its direction from its last flattened chord rather than its tangent; a join drawn at each flattened piece differed by 1.07 % or more on every scene it changed.
const GROSS_SHARE = 0.0075;

describe.each(RESOLUTIONS)('at %i pixels per inch', pixelsPerInch => {
  it.each(SCENES)('strokes $name as cairo and Skia stroke it', { timeout: 120_000 }, async scene => {
    const pdf = pdfOf(scene);
    const ours = rendered(pdf, pixelsPerInch);
    const references = [await cairo(pdf, pixelsPerInch), await skia(scene, pixelsPerInch)];
    // Each reference's measures, with whether they meet the bounds, so that a failure shows the counts.
    const checks = references.map(reference => {
      const gross = grossPixels(ours, reference);
      const inked = inkedPixels(reference);
      const own = lowestRow(ours);
      const theirs = lowestRow(reference);
      const lowest = !scene.lowestOnCurve || Math.abs(own - theirs) <= 1;
      return { size: [reference.width, reference.height], gross, inked, own, theirs, within: inked > 0 && gross <= inked * GROSS_SHARE && lowest };
    });
    expect(checks).toStrictEqual(checks.map(check => ({ ...check, size: [ours.width, ours.height], within: true })));
  });
});
