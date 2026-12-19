import type { Plate, PlateFile } from '../../../../scripts/plateOracle.ts';
import type { Item, PathGeometry } from '../model/illustratorDocument.ts';
import type { AffineMatrix, PagePlacement } from './convertPageToItems.ts';

import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { loadDocument, pdfDate } from '@pdfwright/core';
import { buildPdf, streamBody } from '@pdfwright/core/testing';
import { describe, expect, it } from 'vitest';

import { readPlate, renderPlates } from '../../../../scripts/plateOracle.ts';
import { writeIllustratorPdf } from '../writeIllustratorPdf.ts';

import { convertPageToItems } from './convertPageToItems.ts';

// The design, a page of 100 by 100 points in DeviceCMYK and a Separation whose tint transform is linear from no ink, the colours whose plates renderers draw the same from the source and the converted page: a clip, two fills, a CMYK image with a soft mask, a Separation image and an image mask, each image's samples differing by row and column so that a wrong turn or mirror moves ink.
const GOLD = '[/Separation/Gold/DeviceCMYK<</FunctionType 2/Domain[0 1]/C0[0 0 0 0]/C1[0 0.25 0.75 0.125]/N 1>>]';
const hex = (values: ReadonlyArray<number>): string => `${values.map(value => value.toString(16).padStart(2, '0')).join('')}>`;
const ramp = (components: number, scale: number): Array<number> =>
  Array.from({ length: 16 }, (_, pixel) => Array.from({ length: components }, (_, component) => (pixel * scale + component * 40) % 256)).flat();
const DESIGN_CONTENT = [
  '5 5 90 90 re W n',
  '0.2 0.6 0 0 k 10 10 40 30 re f',
  '/S cs 0.5 scn 50 10 40 30 re f',
  'q 40 0 0 40 10 50 cm /I Do Q',
  'q 30 0 0 30 55 55 cm /J Do Q',
  'q 0 0 0 1 k 10 0 0 10 85 85 cm /M Do Q',
].join('\n');
const DESIGN_RESOURCES = `/ColorSpace<</S ${GOLD}>>/XObject<</I 5 0 R/J 6 0 R/M 7 0 R>>`;
const designObjects = (): ReadonlyArray<{ readonly number: number; readonly body: string }> => [
  {
    number: 5,
    body: streamBody(
      `/Type/XObject/Subtype/Image/Filter/ASCIIHexDecode/Width 4/Height 4/BitsPerComponent 8/ColorSpace/DeviceCMYK/SMask 8 0 R`,
      hex(ramp(4, 13)),
    ),
  },
  { number: 6, body: streamBody(`/Type/XObject/Subtype/Image/Filter/ASCIIHexDecode/Width 4/Height 4/BitsPerComponent 8/ColorSpace${GOLD}`, hex(ramp(1, 17))) },
  { number: 7, body: streamBody('/Type/XObject/Subtype/Image/Filter/ASCIIHexDecode/Width 4/Height 4/ImageMask true', hex([0x30, 0x60, 0xc0, 0x90])) },
  {
    number: 8,
    body: streamBody(
      '/Type/XObject/Subtype/Image/Filter/ASCIIHexDecode/Width 4/Height 4/BitsPerComponent 8/ColorSpace/DeviceGray',
      hex(ramp(1, 16).map(value => 255 - value)),
    ),
  },
];

const design = (): Uint8Array =>
  buildPdf([
    {
      xref: 'classic',
      trailer: '/Root 1 0 R',
      objects: [
        { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
        { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
        { number: 3, body: `<</Type/Page/Parent 2 0 R/MediaBox[0 0 100 100]/Contents 4 0 R/Resources<<${DESIGN_RESOURCES}>>>>` },
        { number: 4, body: streamBody('', DESIGN_CONTENT) },
        ...designObjects(),
      ],
    },
  ]).bytes;

const rectangle = (left: number, bottom: number, right: number, top: number): PathGeometry => ({
  subpaths: [
    {
      start: [left, bottom],
      segments: [
        { kind: 'line', to: [right, bottom] },
        { kind: 'line', to: [right, top] },
        { kind: 'line', to: [left, top] },
      ],
    },
  ],
});

// Upright, turned a quarter anticlockwise, mirrored across and turned a half, each clipped to its outline on a sheet of 400 by 300 points.
const placement = (
  matrix: AffineMatrix,
  box: readonly [number, number, number, number],
): PagePlacement & { readonly box: readonly [number, number, number, number] } => ({
  matrix,
  clip: rectangle(...box),
  box,
});
const PLACEMENTS = [
  placement([1, 0, 0, 1, 20, 20], [20, 20, 120, 120]),
  placement([0, 1, -1, 0, 260, 20], [160, 20, 260, 120]),
  placement([-1, 0, 0, 1, 380, 20], [280, 20, 380, 120]),
  placement([-1, 0, 0, -1, 120, 280], [20, 180, 120, 280]),
];

const numbers = (values: AffineMatrix): string => values.map(String).join(' ');

// The sheet as the source draws it: the design as a form XObject, drawn once for each placement under the clip of its outline.
const sourceSheet = (): Uint8Array => {
  const draws = PLACEMENTS.map(({ matrix, box: [left, bottom, right, top] }) => {
    return `q ${String(left)} ${String(bottom)} ${String(right - left)} ${String(top - bottom)} re W n ${numbers(matrix)} cm /P Do Q`;
  });
  return buildPdf([
    {
      xref: 'classic',
      trailer: '/Root 1 0 R',
      objects: [
        { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
        { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
        { number: 3, body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 400 300]/Contents 4 0 R/Resources<</XObject<</P 9 0 R>>>>>>' },
        { number: 4, body: streamBody('', draws.join('\n')) },
        ...designObjects(),
        { number: 9, body: streamBody(`/Type/XObject/Subtype/Form/BBox[0 0 100 100]/Resources<<${DESIGN_RESOURCES}>>`, DESIGN_CONTENT) },
      ],
    },
  ]).bytes;
};

const date = pdfDate({ year: 2026, month: 12, day: 20, hour: 12, minute: 0, second: 0, offset: 'Z' });

const PLATES = ['Cyan', 'Magenta', 'Yellow', 'Black', 'Gold'];

// Whether some pixel of `plate` within one pixel of (x, y), across or down, holds within `tolerance` of `ink`.
const near = (plate: Plate, x: number, y: number, ink: number, tolerance: number): boolean => {
  for (let dy = -1; dy <= 1; dy++) {
    for (let dx = -1; dx <= 1; dx++) {
      const u = x + dx;
      const v = y + dy;
      if (u >= 0 && v >= 0 && u < plate.width && v < plate.height && Math.abs(plate.inkAt(u, v) - ink) <= tolerance) {
        return true;
      }
    }
  }
  return false;
};

// The pixels of each plate whose ink no pixel of the other render within one pixel holds within `tolerance`, either way round, and the ink each render puts on the plate in all. Ghostscript takes an edge of an image that crosses a pixel into that pixel or not depending on whether the image is drawn upright or turned or mirrored, so an edge of a sample can lie one pixel apart in the two renders; a sample drawn in the wrong place lies a sample, 15 to 20 pixels here, apart.
const compare = async (
  source: ReadonlyArray<PlateFile>,
  converted: ReadonlyArray<PlateFile>,
  tolerance: number,
): Promise<Record<string, { readonly differing: number; readonly ink: readonly [number, number] }>> => {
  const result: Record<string, { readonly differing: number; readonly ink: readonly [number, number] }> = {};
  for (const name of PLATES) {
    const bytes = new TextEncoder().encode(name);
    const [left, right] = await Promise.all([readPlate(source, bytes), readPlate(converted, bytes)]);
    expect([right.width, right.height]).toStrictEqual([left.width, left.height]);
    let differing = 0;
    let leftInk = 0;
    let rightInk = 0;
    for (let y = 0; y < left.height; y++) {
      for (let x = 0; x < left.width; x++) {
        const a = left.inkAt(x, y);
        const b = right.inkAt(x, y);
        leftInk += a;
        rightInk += b;
        if (!near(right, x, y, a, tolerance) || !near(left, x, y, b, tolerance)) {
          differing++;
        }
      }
    }
    result[name] = { differing, ink: [leftInk, rightInk] };
  }
  return result;
};

describe('convertPageToItems render oracle', () => {
  it('converts a sheet of four placements of a design whose visible page Ghostscript separates at 150 dpi as it separates the source sheet', async () => {
    const { placements } = convertPageToItems(loadDocument(design()), 0, { placements: PLACEMENTS });
    expect(placements.map(({ refused, approximated }) => [refused, approximated])).toStrictEqual(PLACEMENTS.map(() => [[], []]));
    const items = placements.flatMap(({ item }): Array<Item> => (item === undefined ? [] : [item]));
    const converted = writeIllustratorPdf({ artboards: [{ width: 400, height: 300 }], layers: [{ name: 'Sheet', items }], lastModified: date });
    const directory = await mkdtemp(path.join(tmpdir(), 'pdfwright-illustrator-converted-sheet-'));
    try {
      const sourceFile = path.join(directory, 'source.pdf');
      const convertedFile = path.join(directory, 'converted.pdf');
      await writeFile(sourceFile, sourceSheet());
      await writeFile(convertedFile, converted);
      const sourcePlates = await renderPlates(sourceFile, path.join(directory, 'source'), true, 150);
      const convertedPlates = await renderPlates(convertedFile, path.join(directory, 'converted'), true, 150);
      const measured = await compare(sourcePlates, convertedPlates, 2);
      for (const name of PLATES) {
        expect(measured[name]?.ink[0]).toBeGreaterThan(0);
      }
      expect(Object.fromEntries(PLATES.map(name => [name, measured[name]?.differing]))).toStrictEqual({ Cyan: 0, Magenta: 0, Yellow: 0, Black: 0, Gold: 0 });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});
