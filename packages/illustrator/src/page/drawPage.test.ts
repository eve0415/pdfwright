import type {
  Artboard,
  Bleed,
  Coordinate,
  Fill,
  Gradient,
  GradientStop,
  IllustratorDocument,
  Item,
  Paint,
  PathGeometry,
  PathItem,
  RasterItem,
  RasterMatrix,
  SpotColor,
  Stroke,
  Subpath,
} from '../model/illustratorDocument.ts';
import type { MatrixPlacementName } from '../testing/matrixRasters.ts';
import type { ImagePlane, LoadedDocument, PdfDocument, PdfObject } from '@pdfwright/core';

import {
  PdfDictionaryEntries,
  ValidationError,
  contiguousStreamBytes,
  createDocument,
  createImagePlaneEncoder,
  loadDocument,
  mm,
  pdfArray,
  pdfDate,
  pdfDictionary,
  pdfInteger,
  pdfName,
  pdfNameFromBytes,
  pdfReal,
  serializeObject,
} from '@pdfwright/core';
import { inflateZlib } from '@pdfwright/core/codec';
import { listColorants, walkGeometry, walkPaints } from '@pdfwright/core/inspect';
import { renderPage } from '@pdfwright/core/render';
import { describe, expect, it } from 'vitest';

import { writtenItem } from '../geometry/bounds.ts';
import { coordinateNumber } from '../geometry/coordinateNumber.ts';
import { prepareDocument } from '../model/prepareDocument.ts';
import { createRasterPlaneStore } from '../model/rasterPlanes.ts';
import { writeNative } from '../native/writeNative.ts';
import { MATRIX_PLACEMENTS, MATRIX_PLACEMENT_NAMES, cornerRaster } from '../testing/matrixRasters.ts';
import { writeIllustratorPdf } from '../writeIllustratorPdf.ts';

import { drawPage } from './drawPage.ts';

const date = pdfDate({ year: 2026, month: 9, day: 28, hour: 12, minute: 0, second: 0, offset: 'Z' });
const outline: Subpath = {
  start: [10, 10],
  segments: [
    { kind: 'line', to: [40, 10] },
    { kind: 'line', to: [40, 30] },
    { kind: 'line', to: [10, 30] },
  ],
};
const fill: Fill = { paint: { kind: 'process', cmyk: [0, 0, 1, 0] } };
const stroke: Stroke = { paint: { kind: 'spot', spot: { name: 'Cut', alternate: { space: 'cmyk', components: [0, 1, 0, 0] } } }, width: 0 };
const path: PathItem = { kind: 'path', geometry: { subpaths: [outline] }, fill, stroke };

const latin1 = new TextDecoder('latin1');
const key = (text: string): Uint8Array => new TextEncoder().encode(text);

// Draws the pages of a model as the writer does, from what preparing it gives.
const draw = (document: PdfDocument, model: IllustratorDocument): void => {
  drawPage(document, model, prepareDocument(model));
};

const render = (model: IllustratorDocument): LoadedDocument => {
  const document = createDocument();
  draw(document, model);
  return loadDocument(document.save().toBytes());
};

const resolved = (loaded: LoadedDocument, value: PdfObject | undefined): PdfObject | undefined => (value?.kind === 'reference' ? loaded.get(value) : value);

const dictionaryOf = (loaded: LoadedDocument, value: PdfObject | undefined): PdfDictionaryEntries | undefined => {
  const object = resolved(loaded, value);
  return object?.kind === 'dictionary' ? object.entries : object?.kind === 'stream' ? object.dictionary : undefined;
};

const streamText = (loaded: LoadedDocument, value: PdfObject | undefined): string => {
  const object = resolved(loaded, value);
  return object?.kind === 'stream' ? latin1.decode(inflateZlib(contiguousStreamBytes(object.data)).data) : '';
};

const nameText = (value: PdfObject | undefined): string | undefined => (value?.kind === 'name' ? latin1.decode(value.bytes) : undefined);

const pageContent = (loaded: LoadedDocument): string => streamText(loaded, dictionaryOf(loaded, loaded.page(0).reference)?.get(key('Contents')));

// The ExtGState dictionary that each `gs` operator in the page content selects, in drawing order.
const selectedStates = (loaded: LoadedDocument): Array<PdfDictionaryEntries | undefined> => {
  const states = dictionaryOf(loaded, loaded.page(0).resources().get(key('ExtGState')));
  return [...pageContent(loaded).matchAll(/\/(\S+) gs\n/gu)].map(match => dictionaryOf(loaded, states?.get(key(match[1] ?? ''))));
};

// Starting at the page, the fill alphas set by the ExtGState resources of each stream in turn, following the form XObject that stream draws.
const alphasByForm = (loaded: LoadedDocument): Array<Array<number>> => {
  const levels: Array<Array<number>> = [];
  let resources: PdfDictionaryEntries | undefined = loaded.page(0).resources();
  while (resources !== undefined) {
    const states = [...(dictionaryOf(loaded, resources.get(key('ExtGState')))?.entries() ?? [])];
    levels.push(
      states.flatMap(([, state]) => {
        const alpha = dictionaryOf(loaded, state)?.get(key('ca'));
        return alpha?.kind === 'real' && typeof alpha.value === 'number' ? [alpha.value] : [];
      }),
    );
    const forms = [...(dictionaryOf(loaded, resources.get(key('XObject')))?.entries() ?? [])].map(([, form]) => dictionaryOf(loaded, form));
    const form = forms.find(entries => nameText(entries?.get(key('Subtype'))) === 'Form');
    resources = dictionaryOf(loaded, form?.get(key('Resources')));
  }
  return levels;
};

const formCount = (loaded: LoadedDocument): number =>
  [...(dictionaryOf(loaded, loaded.page(0).resources().get(key('XObject')))?.entries() ?? [])].filter(
    ([, value]) => nameText(dictionaryOf(loaded, value)?.get(key('Subtype'))) === 'Form',
  ).length;

const spotRaster = (spot: SpotColor, samples?: Uint8Array): Item => ({
  kind: 'raster',
  width: 3,
  height: 1,
  bounds: { x: 0, y: 0, width: 30, height: 10 },
  color: samples === undefined ? { space: 'spot', spot } : { space: 'spot', spot, samples },
  alpha: Uint8Array.of(255, 128, 0),
});

// The artboard with the document's bleed beside it, as one value.
const model = (
  layers: IllustratorDocument['layers'],
  { bleed, ...artboard }: Artboard & { readonly bleed?: Bleed } = { width: 100, height: 70 },
): IllustratorDocument =>
  bleed === undefined ? { artboards: [artboard], layers, lastModified: date } : { artboards: [artboard], bleed, layers, lastModified: date };

const itemsContent = (items: ReadonlyArray<Item>): string => {
  const opened = model([{ name: 'Art', items }]);
  const document = createDocument();
  draw(document, opened);
  return pageContent(loadDocument(document.save().toBytes()));
};
const outlined = (closed: boolean): PathItem['geometry'] => ({ subpaths: [{ ...outline, closed }] });
const layerPage = (body: string): string => `q\n1 0 0 1 0 0 cm\n/OC /MC0 BDC\n${body}EMC\nQ\n`;

// One row of `width` pixels, every sample 200.
const rowPlane = (width: number, components: 1 | 4): ImagePlane => {
  const encoder = createImagePlaneEncoder({ width, height: 1, components });
  encoder.push(new Uint8Array(width * components).fill(200));
  return encoder.finish();
};

// A rectangle 10 high from x0 to x1, filled with a process colour.
const band = (x0: number, x1: number, cmyk: readonly [number, number, number, number]): PathItem => ({
  kind: 'path',
  geometry: {
    subpaths: [
      {
        start: [x0, 0],
        segments: [
          { kind: 'line', to: [x1, 0] },
          { kind: 'line', to: [x1, 10] },
          { kind: 'line', to: [x0, 10] },
        ],
      },
    ],
  },
  fill: { paint: { kind: 'process', cmyk } },
});

// Each paint's operation, blend mode and alpha, and the transparency groups it is drawn in, as a reader of the page sees them.
const paintsOf = (loaded: LoadedDocument): Array<unknown> => {
  const paints: Array<unknown> = [];
  walkGeometry(loaded, 0, paint => {
    if (paint.operation !== 'clip') {
      paints.push({
        operation: paint.operation,
        blendMode: paint.blendMode,
        alpha: paint.alpha,
        groups: paint.transparencyGroups.map(({ alpha, isolated, knockout, blendMode }) => ({ alpha, isolated, knockout, blendMode })),
      });
    }
    return undefined;
  });
  return paints;
};

const pageBytes = (items: ReadonlyArray<Item>): Uint8Array => {
  const document = createDocument();
  draw(document, model([{ name: 'Art', items }]));
  return document.save().toBytes();
};

// The page of a 30 by 10 artboard holding the items, rendered at 72 pixels per inch, one pixel to the point.
const bandPixels = (items: ReadonlyArray<Item>): Uint8ClampedArray =>
  renderPage(render(model([{ name: 'Art', items }], { width: 30, height: 10 })), 0, { size: { kind: 'resolution', pixelsPerInch: 72 } }).rgba;

const registration = (tint: number): Paint => ({ kind: 'registration', tint });
// Registration fills and strokes at tints 0, 0.3 and 1, the fill at 0.3 overprinting, then a spot fill.
const registrationItems: ReadonlyArray<Item> = [
  { kind: 'path', geometry: path.geometry, fill: { paint: registration(0) } },
  { kind: 'path', geometry: path.geometry, fill: { paint: registration(0.3), overprint: true } },
  { kind: 'path', geometry: path.geometry, stroke: { paint: registration(0), width: 1 } },
  { kind: 'path', geometry: path.geometry, fill: { paint: registration(1) }, stroke: { paint: registration(1), width: 1 } },
  {
    kind: 'path',
    geometry: path.geometry,
    fill: { paint: { kind: 'spot', spot: { name: 'Gold', alternate: { space: 'cmyk', components: [0, 0.3, 0.9, 0.1] } } } },
  },
];

describe('visible Illustrator page', () => {
  it('writes distinct process colors to the fill and stroke channels', () => {
    const painted: PathItem = {
      kind: 'path',
      geometry: path.geometry,
      fill: { paint: { kind: 'process', cmyk: [0.1, 0.2, 0.3, 0.4] } },
      stroke: { paint: { kind: 'process', cmyk: [0.7, 0.6, 0.5, 0.4] }, width: 2 },
    };
    // ISO 32000-1:2008, 8.6.8, Table 74: k sets nonstroking CMYK, K sets stroking CMYK.
    expect(pageContent(render(model([{ name: 'Art', items: [painted] }])))).toBe(
      'q\n1 0 0 1 0 0 cm\n/OC /MC0 BDC\nq\n/GS1 gs\n0.1 0.2 0.3 0.4 k\n0.7 0.6 0.5 0.4 K\n2 w\n10 10 m\n40 10 l\n40 30 l\n10 30 l\nh\nB\nQ\nEMC\nQ\n',
    );
  });

  it.each([
    { edge: 'left', touching: { x: -13, y: 10, width: 10, height: 20 }, inside: { x: -12, y: 10, width: 10, height: 20 }, rect: [0, 13, 1, 33] },
    { edge: 'bottom', touching: { x: 10, y: -23, width: 20, height: 20 }, inside: { x: 10, y: -22, width: 20, height: 20 }, rect: [13, 0, 33, 1] },
  ])('omits art touching the $edge media edge and keeps a one-point overlap', ({ touching, inside, rect }) => {
    // ISO 32000-1:2008, 14.11.2.1: the ArtBox is constrained by the MediaBox, with CropBox as its default.
    const boxes = [touching, inside].map(bounds => {
      const raster: Item = { kind: 'raster', width: 1, height: 1, bounds, color: { space: 'cmyk', samples: new Uint8Array(4) }, alpha: Uint8Array.of(255) };
      const art = render(model([{ name: 'Art', items: [raster] }], { width: 100, height: 70, bleed: 3 }))
        .page(0)
        .boxes().ArtBox;
      return { rect: art.rect, explicit: art.explicit };
    });
    expect(boxes).toStrictEqual([
      { rect: [0, 0, 106, 76], explicit: false },
      { rect, explicit: true },
    ]);
  });

  it('places paths and clips in a bleed-offset CMYK page and leaves hidden layers out', () => {
    const loaded = render(
      model(
        [
          { name: 'Hidden', visible: false, items: [{ ...path, geometry: { subpaths: [{ start: [99, 99], segments: [{ kind: 'line', to: [100, 99] }] }] } }] },
          { name: 'Visible', items: [{ kind: 'clipGroup', clip: path.geometry, items: [path] }] },
        ],
        { width: 100, height: 70, bleed: 3 },
      ),
    );
    const content = pageContent(loaded);
    const boxes = loaded.page(0).boxes();
    const group = dictionaryOf(loaded, dictionaryOf(loaded, loaded.page(0).reference)?.get(key('Group')));
    // ISO 32000-1:2008, 14.11.2: the media box holds the trimmed page and its bleed, and the trim box the finished page.
    // ISO 32000-1:2008, 11.4.7: a page group is a transparency group dictionary whose CS names the group's colour space.
    expect({
      media: boxes.MediaBox.rect,
      trim: boxes.TrimBox.rect,
      // The visible art is the outline from (10, 10) to (40, 30), moved by the 3-point bleed.
      art: boxes.ArtBox.rect,
      group: [nameText(group?.get(key('S'))), nameText(group?.get(key('CS')))],
    }).toStrictEqual({ media: [0, 0, 106, 76], trim: [3, 3, 103, 73], art: [13, 13, 43, 33], group: ['Transparency', 'DeviceCMYK'] });
    expect(content.startsWith('q\n1 0 0 1 3 3 cm\n')).toBe(true);
    expect(content).not.toContain('99 99 m');
    expect(content).toContain('0 w\n');
    expect(content).toContain('B\n');
    expect(content).toContain('W\nn\n');
  });

  it('offsets every box and the content by a different bleed on each side', () => {
    const loaded = render(model([{ name: 'Art', items: [path] }], { width: 50, height: 40, bleed: { top: 1, right: 2, bottom: 3, left: 4 } }));
    const boxes = loaded.page(0).boxes();
    // ISO 32000-1:2008, 14.11.2: the bleed on each side widens the media box beyond the trim box by that side's amount.
    expect([boxes.MediaBox.rect, boxes.TrimBox.rect, boxes.ArtBox.rect]).toStrictEqual([
      [0, 0, 56, 44],
      [4, 3, 54, 43],
      [14, 13, 44, 33],
    ]);
    expect(pageContent(loaded).startsWith('q\n1 0 0 1 4 3 cm\n')).toBe(true);
  });

  // ISO 32000-1:2008, 14.11.2.1: an art box beyond the media box is reduced to its intersection with it, and a page without one falls back to the crop box.
  // The artboard is 100 × 70 with a 3-point bleed, so the media box runs from (0, 0) to (106, 76) and art at (x, y) lands at (x + 3, y + 3).
  it.each([
    // A raster from (−500, 10) to (−490, 30) lies wholly left of the media box.
    {
      case: 'leaves out the ArtBox of art outside the media box',
      bounds: { x: -500, y: 10, width: 10, height: 20 },
      art: { rect: [0, 0, 106, 76], explicit: false },
    },
    // A raster from (−10, 10) to (20, 30) crosses the left bleed edge at −3.
    {
      case: 'clamps the ArtBox of art that crosses the left bleed edge',
      bounds: { x: -10, y: 10, width: 30, height: 20 },
      art: { rect: [0, 13, 23, 33], explicit: true },
    },
    // A raster from (10, −10) to (30, 20) crosses the bottom bleed edge at −3.
    {
      case: 'clamps the ArtBox of art that crosses the bottom bleed edge',
      bounds: { x: 10, y: -10, width: 20, height: 30 },
      art: { rect: [13, 0, 33, 23], explicit: true },
    },
    // A raster from (90, 60) to (120, 90) crosses the right bleed edge at 103 and the top one at 73.
    {
      case: 'clamps the ArtBox of art that crosses the right and top bleed edges',
      bounds: { x: 90, y: 60, width: 30, height: 30 },
      art: { rect: [93, 63, 106, 76], explicit: true },
    },
    // A raster from (−10, −10) to (120, 90) crosses all four bleed edges.
    {
      case: 'clamps the ArtBox of art that crosses every bleed edge',
      bounds: { x: -10, y: -10, width: 130, height: 100 },
      art: { rect: [0, 0, 106, 76], explicit: true },
    },
  ])('$case', ({ bounds, art }) => {
    const raster: Item = {
      kind: 'raster',
      width: 1,
      height: 1,
      bounds,
      color: { space: 'cmyk', samples: new Uint8Array(4) },
      alpha: Uint8Array.of(255),
    };
    const { rect, explicit } = render(model([{ name: 'Art', items: [raster] }], { width: 100, height: 70, bleed: 3 }))
      .page(0)
      .boxes().ArtBox;
    expect({ rect, explicit }).toStrictEqual(art);
  });

  it('draws every subpath of a compound path and clip into one path painted by its fill rule', () => {
    const hole: Subpath = { start: [20, 15], segments: [{ kind: 'quadratic', control: [26, 27], to: [32, 15] }] };
    const pieces: PathGeometry = { subpaths: [outline, hole] };
    const evenOdd: PathGeometry = { ...pieces, fillRule: 'evenodd' };
    const content = pageContent(
      render(
        model([
          {
            name: 'Compound',
            items: [
              { kind: 'path', geometry: pieces, stroke },
              { kind: 'path', geometry: evenOdd, fill },
              { kind: 'path', geometry: evenOdd, fill, stroke },
              { kind: 'path', geometry: pieces, fill },
              { kind: 'clipGroup', clip: pieces, items: [path] },
              { kind: 'clipGroup', clip: evenOdd, items: [path] },
            ],
          },
        ]),
      ),
    );
    // The quadratic from (20, 15) through (26, 27) to (32, 15) is the cubic with controls (24, 23) and (28, 23).
    const geometry = '10 10 m\n40 10 l\n40 30 l\n10 30 l\nh\n20 15 m\n24 23 28 23 32 15 c\nh\n';
    const paths = [...content.matchAll(/10 10 m\n[^]*?\n(?:S|f\*?|B\*?|W\*?\nn)\n/gu)].map(match => match[0]);
    const painted = paths.filter(drawn => drawn.includes('20 15 m\n'));
    expect(painted).toStrictEqual(['S', 'f*', 'B*', 'f', 'W\nn', 'W*\nn'].map(operator => `${geometry}${operator}\n`));
  });

  it('draws spot rasters as Separation images sharing a soft mask', () => {
    const alpha = new Uint8Array([255, 128, 0]);
    const bounds = { x: 0, y: 0, width: 30, height: 10 };
    const white = { name: 'White', alternate: { space: 'cmyk', components: [0, 0, 0, 0.1] } } as const;
    const gloss = { name: 'Gloss', alternate: { space: 'cmyk', components: [0, 0, 0, 0.2] } } as const;
    const document = createDocument();
    draw(
      document,
      model(
        [
          { name: 'White', items: [{ kind: 'raster', width: 3, height: 1, bounds, color: { space: 'spot', spot: white }, alpha }] },
          { name: 'Gloss', items: [{ kind: 'raster', width: 3, height: 1, bounds, color: { space: 'spot', spot: gloss }, alpha }] },
          {
            name: 'Design',
            items: [
              { kind: 'raster', width: 1, height: 1, bounds, color: { space: 'cmyk', samples: new Uint8Array([0, 10, 20, 30]) }, alpha: new Uint8Array([255]) },
            ],
          },
        ],
        { width: 50, height: 40 },
      ),
    );
    const pdf = latin1.decode(document.save().toBytes());
    expect([
      pdf.includes('/ImageMask true'),
      pdf.match(/\/SMask \d+ 0 R/gu)?.length,
      new Set([...pdf.matchAll(/\/SMask (\d+) 0 R/gu)].map(match => match[1])).size,
    ]).toStrictEqual([false, 3, 2]);
    expect(pdf).toContain('/SMask');
    expect(pdf).toContain('/ColorSpace/DeviceCMYK');
    expect(pdf).toContain('/Separation /White');
    expect(pdf).toContain('/Separation /Gloss');
  });

  it('gives a spot raster without samples full tint in every pixel', () => {
    const varnish: SpotColor = { name: 'Varnish', alternate: { space: 'cmyk', components: [0, 0, 0, 0.2] } };
    const gloss: SpotColor = { name: 'Gloss', alternate: { space: 'cmyk', components: [0, 0, 0, 0.3] } };
    const loaded = render(model([{ name: 'Art', items: [spotRaster(varnish), spotRaster(gloss, Uint8Array.of(10, 20, 30))] }]));
    const images = [...(dictionaryOf(loaded, loaded.page(0).resources().get(key('XObject')))?.entries() ?? [])].flatMap(([, value]) => {
      const image = resolved(loaded, value);
      if (image?.kind !== 'stream') {
        return [];
      }
      const space = resolved(loaded, image.dictionary.get(key('ColorSpace')));
      const colorant = space?.kind === 'array' ? nameText(space.items[1]) : undefined;
      return [{ colorant, samples: [...inflateZlib(contiguousStreamBytes(image.data)).data] }];
    });
    expect(images.toSorted((left, right) => String(left.colorant).localeCompare(String(right.colorant)))).toStrictEqual([
      { colorant: 'Gloss', samples: [10, 20, 30] },
      { colorant: 'Varnish', samples: [255, 255, 255] },
    ]);
  });

  it('names a Separation by the spot colour name bytes when the spot has them', () => {
    // ISO 32000-1:2008, 8.6.6.4: the colorant name of a Separation colour space is a name object, which holds bytes rather than text.
    const spot: SpotColor = { name: 'Wei�', nameBytes: Uint8Array.of(0x57, 0x65, 0x69, 0xdf), alternate: { space: 'cmyk', components: [0, 0, 0, 0] } };
    const loaded = render(model([{ name: 'Art', items: [{ kind: 'path', geometry: path.geometry, fill: { paint: { kind: 'spot', spot } } }] }]));
    const spaces = [...(dictionaryOf(loaded, loaded.page(0).resources().get(key('ColorSpace')))?.entries() ?? [])].map(([, value]) => {
      const space = resolved(loaded, value);
      const colorant = space?.kind === 'array' ? space.items[1] : undefined;
      return colorant?.kind === 'name' ? [...colorant.bytes] : [];
    });
    expect(spaces).toStrictEqual([[0x57, 0x65, 0x69, 0xdf]]);
  });

  it('writes the Separation for an RGB spot with its colorant name bytes and tint transform', () => {
    const spot: SpotColor = {
      name: 'Plum� #7',
      nameBytes: Uint8Array.of(0x50, 0x6c, 0x75, 0x6d, 0xe9, 0x20, 0x23, 0x37),
      alternate: { space: 'rgb', components: [0.52, 0.31, 0.67], nativeCmyk: [0.17, 0.46, 0.09, 0.26] },
    };
    const loaded = render(model([{ name: 'Art', items: [{ kind: 'path', geometry: path.geometry, fill: { paint: { kind: 'spot', spot } } }] }]));
    const spaces = dictionaryOf(loaded, loaded.page(0).resources().get(key('ColorSpace')));
    expect([...(spaces?.entries() ?? [])].map(([, value]) => resolved(loaded, value))).toStrictEqual([
      pdfArray([
        pdfName('Separation'),
        pdfNameFromBytes(Uint8Array.of(0x50, 0x6c, 0x75, 0x6d, 0xe9, 0x20, 0x23, 0x37)),
        pdfName('DeviceRGB'),
        pdfDictionary(
          new PdfDictionaryEntries([
            [key('FunctionType'), pdfInteger(2)],
            [key('Domain'), pdfArray([pdfInteger(0), pdfInteger(1)])],
            [key('C0'), pdfArray([pdfInteger(1), pdfInteger(1), pdfInteger(1)])],
            [key('C1'), pdfArray([pdfReal(0.52), pdfReal(0.31), pdfReal(0.67)])],
            [key('N'), pdfInteger(1)],
          ]),
        ),
      ]),
    ]);
  });

  describe('registration', () => {
    // ISO 32000-1:2008, 8.6.6.4: the colorant All puts the tint on every separation, so a tint of 0 still paints, and knocks out every plate.
    it('paints each tint, 0 included, in the Separation of All with the overprint of its channel', () => {
      const paints: Array<unknown> = [];
      walkPaints(render(model([{ name: 'Art', items: registrationItems }])), 0, paint => {
        const colour = paint.mark === 'color' ? paint.color : undefined;
        const space = colour?.space;
        paints.push({
          operation: paint.operation,
          colorant: space?.family === 'Separation' ? space.colorant : space?.family,
          tint: colour?.components,
          overprint: paint.overprint,
        });
        return undefined;
      });
      expect(paints).toStrictEqual([
        { operation: 'fill', colorant: 'All', tint: [0], overprint: false },
        { operation: 'fill', colorant: 'All', tint: [0.3], overprint: true },
        { operation: 'stroke', colorant: 'All', tint: [0], overprint: false },
        { operation: 'fill', colorant: 'All', tint: [1], overprint: false },
        { operation: 'stroke', colorant: 'All', tint: [1], overprint: false },
        { operation: 'fill', colorant: 'Gold', tint: [1], overprint: false },
      ]);
    });

    it('lists All as the colorant kind all, beside the spot', () => {
      const [page] = listColorants(render(model([{ name: 'Art', items: registrationItems }])));
      expect(page?.colorants.map(colorant => [colorant.kind, latin1.decode(colorant.name)])).toStrictEqual([
        ['all', 'All'],
        ['spot', 'Gold'],
      ]);
    });

    it('shares one Separation of All, with the alternate full on every process colorant, between fill and stroke', () => {
      const loaded = render(model([{ name: 'Art', items: registrationItems }]));
      const spaces = [...(dictionaryOf(loaded, loaded.page(0).resources().get(key('ColorSpace')))?.entries() ?? [])].map(([, value]) =>
        resolved(loaded, value),
      );
      expect(spaces[0]).toStrictEqual(
        pdfArray([
          pdfName('Separation'),
          pdfName('All'),
          pdfName('DeviceCMYK'),
          pdfDictionary(
            new PdfDictionaryEntries([
              [key('FunctionType'), pdfInteger(2)],
              [key('Domain'), pdfArray([pdfInteger(0), pdfInteger(1)])],
              [key('C0'), pdfArray([pdfInteger(0), pdfInteger(0), pdfInteger(0), pdfInteger(0)])],
              [key('C1'), pdfArray([pdfInteger(1), pdfInteger(1), pdfInteger(1), pdfInteger(1)])],
              [key('N'), pdfInteger(1)],
            ]),
          ),
        ]),
      );
      expect(spaces).toHaveLength(2);
    });
  });

  it('sets fill and stroke overprint on their own channels', () => {
    const fillOnly: PathItem = { kind: 'path', geometry: path.geometry, fill: { ...fill, overprint: true } };
    const strokeOnly: PathItem = { kind: 'path', geometry: path.geometry, stroke: { ...stroke, overprint: true } };
    const flags = selectedStates(render(model([{ name: 'Art', items: [fillOnly, strokeOnly] }]))).map(state => {
      const flag = (name: string): boolean | number | undefined => {
        const value = state?.get(key(name));
        return value?.kind === 'boolean' || value?.kind === 'integer' ? value.value : undefined;
      };
      // ISO 32000-1:2008, 8.6.7 and Table 58: op is fill overprint, OP stroke overprint, and OPM 1 the nonzero overprint mode.
      return { op: flag('op'), OP: flag('OP'), OPM: flag('OPM') };
    });
    expect(flags).toStrictEqual([
      { op: true, OP: false, OPM: 1 },
      { op: false, OP: true, OPM: 1 },
    ]);
  });

  it('draws a spot raster with overprint where its color says so, and the next one without', () => {
    const color = { space: 'spot', spot: { name: 'White', alternate: { space: 'cmyk', components: [0, 0, 0, 0.1] } } } as const;
    const raster = { kind: 'raster', width: 1, height: 1, bounds: { x: 0, y: 0, width: 10, height: 10 }, color } as const;
    const drawn: Array<unknown> = [];
    walkPaints(render(model([{ name: 'Art', items: [{ ...raster, color: { ...color, overprint: true } }, raster] }])), 0, paint => {
      drawn.push(paint.overprint);
    });
    expect(drawn).toStrictEqual([true, false]);
  });

  it('draws layer and isolated group opacity outside their forms', () => {
    const document = createDocument();
    draw(
      document,
      model([{ name: 'Gloss', opacity: 0.3, items: [{ kind: 'group', opacity: 0.5, isolated: true, items: [path] }] }], { width: 50, height: 40 }),
    );
    const bytes = document.save().toBytes();
    const pdf = latin1.decode(bytes);
    const loaded = loadDocument(bytes);
    // ISO 32000-1:2008, 11.6.6: the I entry of a transparency group's attributes dictionary says whether the group is isolated.
    expect(pdf.match(/\/Subtype\/Form/gu)).toHaveLength(2);
    expect(pdf).toContain('/I true');
    expect(pdf).toContain('/I false');
    // ISO 32000-1:2008, 8.4.5 and Table 58: ca and CA in a graphics state parameter dictionary are the constant fill and stroke alpha.
    // The page sets the layer opacity before drawing the layer form, the layer form sets the group opacity before drawing the group form, and the group form sets none.
    expect(alphasByForm(loaded)).toStrictEqual([[0.3], [0.5], []]);
  });

  describe('group blend modes', () => {
    // ISO 32000-1:2008, 11.3.5, Tables 136 and 137, less the four whose native code is not confirmed.
    const modes = [
      'Normal',
      'Multiply',
      'Screen',
      'Overlay',
      'ColorDodge',
      'ColorBurn',
      'Difference',
      'Exclusion',
      'Hue',
      'Saturation',
      'Color',
      'Luminosity',
    ] as const;

    it.each(modes.flatMap(blendMode => [true, false].map(isolated => ({ blendMode, isolated }))))(
      'composites a group under $blendMode, isolated $isolated, as a whole and leaves the next path under Normal at alpha 1',
      ({ blendMode, isolated }) => {
        const blended: Item = { kind: 'group', opacity: 0.4, isolated, blendMode, items: [band(0, 10, [0, 1, 0, 0])] };
        const loaded = render(model([{ name: 'Art', items: [blended, band(10, 20, [1, 0, 0, 0])] }], { width: 30, height: 10 }));
        // ISO 32000-1:2008, 11.6.6: the blend mode and alpha at Do apply to the group as a whole and are reset inside it.
        expect(paintsOf(loaded)).toStrictEqual([
          { operation: 'fill', blendMode, alpha: 0.4, groups: [{ alpha: 0.4, isolated, knockout: false, blendMode }] },
          { operation: 'fill', blendMode: 'Normal', alpha: 1, groups: [] },
        ]);
      },
    );

    it('writes Normal as it writes a group with no blend mode', () => {
      expect(pageBytes([{ kind: 'group', opacity: 0.4, blendMode: 'Normal', items: [path] }])).toStrictEqual(
        pageBytes([{ kind: 'group', opacity: 0.4, items: [path] }]),
      );
    });

    it('multiplies each stripe by the square a non-isolated group under Multiply holds, and paints the square alone over paper', () => {
      const stripes = [band(0, 10, [0.05, 0.62, 0.9, 0]), band(10, 20, [0.85, 0.45, 0.03, 0.1])];
      const magenta = band(5, 25, [0.12, 0.78, 0.07, 0.04]);
      const backdrop = bandPixels(stripes);
      const source = bandPixels([magenta]);
      // The renderer blends in sRGB (docs/rendering.md): Multiply gives the product of the backdrop's and the source's bytes over the stripes, and over paper, whose bytes are 255, the source's.
      const expected = backdrop.map((value, index) => (index % 4 === 3 ? 255 : Math.round((value * (source[index] ?? 0)) / 255)));
      const multiplied = bandPixels([...stripes, { kind: 'group', blendMode: 'Multiply', items: [magenta] }]);
      expect(multiplied).toStrictEqual(expected);
      // Under Normal the square would cover both stripes, so the fixture tells Multiply from it.
      expect(bandPixels([...stripes, { kind: 'group', items: [magenta] }])).not.toStrictEqual(multiplied);
    });
  });

  it.each([
    { opacity: 1, forms: 0 },
    { opacity: 0.999, forms: 1 },
  ])('draws a layer of opacity $opacity through $forms forms', ({ opacity, forms }) => {
    expect(formCount(render(model([{ name: 'Art', opacity, items: [path] }])))).toBe(forms);
  });

  describe('stroke styles', () => {
    const black = { kind: 'process', cmyk: [0, 0, 0, 1] } as const;
    // The page of a stroke of this style, drawn with `fractionDigits` fractional digits.
    const styledContent = (style: Partial<Stroke>, fractionDigits?: number): string => {
      const styled = model([{ name: 'Art', items: [{ kind: 'path', geometry: path.geometry, stroke: { paint: black, width: 2, ...style } }] }]);
      const document = createDocument(fractionDigits === undefined ? {} : { fractionDigits });
      drawPage(document, styled, prepareDocument(styled, fractionDigits));
      return pageContent(loadDocument(document.save().toBytes()));
    };

    // ISO 32000-1:2008, 8.4.3.3 to 8.4.3.6 and 8.4.4, Table 57: J, j, M and d; a value at its initial value in 8.4.1, Table 52 writes no operator, so the page of a default stroke keeps its bytes.
    it.each([
      { case: 'the defaults left out', style: {}, operators: '' },
      { case: 'the defaults given', style: { cap: 'butt', join: 'miter', miterLimit: 10, dash: { array: [], phase: 0 } }, operators: '' },
      { case: 'round caps', style: { cap: 'round' }, operators: '1 J\n' },
      { case: 'projecting caps', style: { cap: 'projecting' }, operators: '2 J\n' },
      { case: 'round joins', style: { join: 'round' }, operators: '1 j\n' },
      { case: 'bevel joins', style: { join: 'bevel' }, operators: '2 j\n' },
      { case: 'a miter limit of 1', style: { miterLimit: 1 }, operators: '1 M\n' },
      { case: 'a miter limit of 2', style: { miterLimit: 2 }, operators: '2 M\n' },
      { case: 'a dash with a phase', style: { dash: { array: [3, 2, 1], phase: 1.5 } }, operators: '[3 2 1] 1.5 d\n' },
      { case: 'an empty dash with a phase', style: { dash: { array: [], phase: 3 } }, operators: '' },
      {
        case: 'every style',
        style: { cap: 'projecting', join: 'round', miterLimit: 4, dash: { array: [3, 2], phase: 0 } },
        operators: '2 J\n1 j\n4 M\n[3 2] 0 d\n',
      },
    ] as const satisfies Array<{ case: string; style: Partial<Stroke>; operators: string }>)('strokes $case', ({ style, operators }) => {
      expect(styledContent(style)).toBe(
        `q\n1 0 0 1 0 0 cm\n/OC /MC0 BDC\nq\n/GS1 gs\n0 0 0 1 K\n2 w\n${operators}10 10 m\n40 10 l\n40 30 l\n10 30 l\nh\nS\nQ\nEMC\nQ\n`,
      );
    });

    it('writes a dash length one unit of the page precision long', () => {
      expect(styledContent({ dash: { array: [0, 0.01], phase: 0 } }, 2)).toContain('\n[0 0.01] 0 d\n');
    });
  });

  describe('open subpaths', () => {
    const black = { kind: 'process', cmyk: [0, 0, 0, 1] } as const;

    // ISO 32000-1:2008, 8.5.2.1: h closes the subpath, so the same points painted closed and open differ only by it.
    it.each([
      { case: 'stroked', paints: { stroke: { paint: black, width: 2 } }, setup: '0 0 0 1 K\n2 w\n', operator: 'S' },
      { case: 'filled', paints: { fill: { paint: black } }, setup: '0 0 0 1 k\n', operator: 'f' },
      {
        case: 'filled and stroked',
        paints: { fill: { paint: black }, stroke: { paint: black, width: 2 } },
        setup: '0 0 0 1 k\n0 0 0 1 K\n2 w\n',
        operator: 'B',
      },
    ] as const)('closes a $case closed subpath with h and leaves an open one without it', ({ paints, setup, operator }) => {
      const drawn = [true, false].map(closed => itemsContent([{ kind: 'path', geometry: outlined(closed), ...paints }]));
      const body = (closing: string): string => layerPage(`q\n/GS1 gs\n${setup}10 10 m\n40 10 l\n40 30 l\n10 30 l\n${closing}${operator}\nQ\n`);
      expect(drawn).toStrictEqual([body('h\n'), body('')]);
    });

    it('clips by an open subpath without closing it, beside a closed one', () => {
      const clip: PathItem['geometry'] = {
        subpaths: [
          { ...outline, closed: false },
          {
            start: [20, 15],
            segments: [
              { kind: 'line', to: [30, 15] },
              { kind: 'line', to: [25, 25] },
            ],
          },
        ],
      };
      expect(itemsContent([{ kind: 'clipGroup', clip, items: [] }])).toBe(
        layerPage('q\n10 10 m\n40 10 l\n40 30 l\n10 30 l\n20 15 m\n30 15 l\n25 25 l\nh\nW\nn\nQ\n'),
      );
    });
  });

  describe('a raster that answers differently after validation', () => {
    const [color, alpha, wider] = [rowPlane(64, 4), rowPlane(64, 1), rowPlane(128, 4)];
    // Each getter answers as the model was validated until `validated` returns true.
    it.each([
      {
        case: 'width',
        raster: (validated: () => boolean): RasterItem => ({
          kind: 'raster',
          get width() {
            return validated() ? 1 : 64;
          },
          height: 1,
          bounds: { x: 0, y: 0, width: 64, height: 1 },
          color: { space: 'cmyk', samples: color },
          alpha,
        }),
      },
      {
        case: 'samples',
        raster: (validated: () => boolean): RasterItem => ({
          kind: 'raster',
          width: 64,
          height: 1,
          bounds: { x: 0, y: 0, width: 64, height: 1 },
          color: {
            space: 'cmyk',
            get samples() {
              return validated() ? wider : color;
            },
          },
          alpha,
        }),
      },
    ])('is refused when its $case changes', ({ raster }) => {
      let validated = false;
      const changed = model([{ name: 'Art', items: [raster(() => validated)] }]);
      const prepared = prepareDocument(changed);
      const draw = () => drawPage(createDocument(), changed, prepared, { compatibility: 'illustrator-17', planes: createRasterPlaneStore() });
      expect(draw).not.toThrow();
      validated = true;
      expect(draw).toThrow(ValidationError);
      expect(draw).toThrow(expect.objectContaining({ illustratorReason: 'illustrator-model' }));
    });
  });
});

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
const filled = (left: number, bottom: number, right: number, top: number): PathItem => ({
  kind: 'path',
  geometry: rectangle(left, bottom, right, top),
  fill,
});
// The second artboard lies below and right of the first and the third above and left of it, each of its own size; every visible layer is named on every page, the second draws only on the first artboard and the third only on the third, and the hidden layer's item lies on the second artboard outside the art the visible layers draw there.
const boards: IllustratorDocument = {
  artboards: [
    { width: 100, height: 70 },
    { x: 150, y: -40, width: 60, height: 50 },
    { x: -120, y: 90, width: 80, height: 30 },
  ],
  bleed: 3,
  layers: [
    { name: 'Base', items: [filled(10, 10, 40, 30), filled(160, -30, 190, 0), filled(-110, 95, -50, 115)] },
    { name: 'First only', items: [filled(50, 40, 60, 50)] },
    { name: 'Faded', opacity: 0.5, items: [{ kind: 'group', opacity: 0.5, isolated: true, items: [filled(-100, 100, -60, 110)] }] },
    { name: 'Hidden', visible: false, items: [filled(195, -38, 205, 5)] },
  ],
  lastModified: date,
};
const renderBoards = (document: IllustratorDocument): LoadedDocument => {
  const created = createDocument();
  drawPage(created, document, prepareDocument(document));
  return loadDocument(created.save().toBytes());
};
const contentOf = (loaded: LoadedDocument, index: number): string =>
  streamText(loaded, dictionaryOf(loaded, loaded.page(index).reference)?.get(key('Contents')));
// The first point of each subpath the page draws, in the order drawn.
const moves = (content: string): Array<string> => [...content.matchAll(/^(\S+ \S+) m$/gmu)].map(match => match[1] ?? '');
const referenceKey = (value: PdfObject | undefined): string => (value?.kind === 'reference' ? `${String(value.objectNumber)} ${String(value.generation)}` : '');

// The numbers of a form's BBox, each undefined that is not a number.
const bboxOf = (form: PdfDictionaryEntries | undefined): Array<number | undefined> | undefined => {
  const value = form?.get(key('BBox'));
  return value?.kind === 'array' ? value.items.map(item => (item.kind === 'integer' || item.kind === 'real' ? Number(item.value) : undefined)) : undefined;
};

// The ArtBox at 2 fractional digits of a page whose only item reaches `reach` inside its right edge, with or without a second artboard.
const artBoxOf = (reach: number, several: boolean) => {
  const document = model([{ name: 'Art', items: [filled(100 - reach, 10, 120, 20)] }], { width: 100, height: 70 });
  const created = createDocument({ fractionDigits: 2 });
  const boards = several ? { ...document, artboards: [...document.artboards, { x: 300, width: 50, height: 50 }] } : document;
  drawPage(created, boards, prepareDocument(boards, 2), { fractionDigits: 2 });
  const { ArtBox } = loadDocument(created.save().toBytes()).page(0).boxes();
  return { rect: ArtBox.rect, explicit: ArtBox.explicit };
};

// The image XObjects a page names.
const imagesOf = (loaded: LoadedDocument, page: number): Array<string> =>
  [...(dictionaryOf(loaded, loaded.page(page).resources().get(key('XObject')))?.entries() ?? [])].map(([, value]) => referenceKey(value));

const inkBlack = { paint: { kind: 'process', cmyk: [0, 0, 0, 1] } } as const;
const upright = (x: Coordinate, paints: Pick<PathItem, 'fill' | 'stroke'>): PathItem => ({
  kind: 'path',
  geometry: { subpaths: [{ start: [x, 10], segments: [{ kind: 'line', to: [x, 60] }], closed: false }] },
  ...paints,
});
const HAIRLINE = { stroke: { ...inkBlack, width: 0 } };
// The first points of the subpaths each page draws of `items` at `fractionDigits`, on artboards `boards`.
const drawnOn = (items: ReadonlyArray<Item>, artboards: ReadonlyArray<Artboard>, fractionDigits = 5): ReadonlyArray<ReadonlyArray<string>> => {
  const created = createDocument({ fractionDigits });
  const drawn: IllustratorDocument = { artboards, layers: [{ name: 'Art', items }], lastModified: date };
  drawPage(created, drawn, prepareDocument(drawn, fractionDigits), { fractionDigits });
  const loaded = loadDocument(created.save().toBytes());
  return artboards.map((_, index) => moves(contentOf(loaded, index)));
};
const SIDE_BY_SIDE: ReadonlyArray<Artboard> = [
  { width: 100, height: 70 },
  { x: 100, width: 100, height: 70 },
];

const WHITE = { paint: { kind: 'spot', spot: { name: 'White', alternate: { space: 'cmyk', components: [0.2, 0, 0, 0] } } } } as const satisfies Fill;
const painted = (left: number, bottom: number, right: number, top: number, paint: Fill): PathItem => ({ ...filled(left, bottom, right, top), fill: paint });
// Black on the first of two artboards side by side and a spot colour on the second.
const BLACK_LEFT = painted(10, 10, 90, 60, inkBlack);
const WHITE_RIGHT = painted(110, 10, 190, 60, WHITE);
// The names of the spot colours each page paints.
const paintedSpots = (loaded: LoadedDocument): ReadonlyArray<ReadonlyArray<string>> =>
  listColorants(loaded).map(page =>
    page.colorants.filter(colorant => colorant.kind === 'spot' && colorant.painted.length > 0).map(colorant => latin1.decode(colorant.name)),
  );
// Whether a form XObject that the page draws, at any depth, names a colour space resource.
const formsNameColorSpace = (loaded: LoadedDocument, resources: PdfDictionaryEntries | undefined): boolean =>
  [...(dictionaryOf(loaded, resources?.get(key('XObject')))?.entries() ?? [])].some(([, value]) => {
    const inner = dictionaryOf(loaded, dictionaryOf(loaded, value)?.get(key('Resources')));
    return inner?.has(key('ColorSpace')) === true || formsNameColorSpace(loaded, inner);
  });
const GOLD = { paint: { kind: 'spot', spot: { name: 'Gold', alternate: { space: 'cmyk', components: [0, 0.3, 0.9, 0.1] } } } } as const satisfies Fill;
const clipped = (clip: PathGeometry, items: ReadonlyArray<Item>): Item => ({ kind: 'clipGroup', clip, items });
// A clipping path across both artboards side by side.
const ACROSS = rectangle(5, 5, 195, 65);
const placed = (color: RasterItem['color'], x: number, width: number): RasterItem => ({
  kind: 'raster',
  width: 2,
  height: 1,
  bounds: { x, y: 10, width, height: 40 },
  color,
  alpha: Uint8Array.of(103, 255),
});
// A document of the art on its artboards, with a bleed of 3 or none.
const sheet = (items: ReadonlyArray<Item>, artboards: ReadonlyArray<Artboard> = SIDE_BY_SIDE, bleed?: number): IllustratorDocument =>
  bleed === undefined
    ? { artboards, layers: [{ name: 'Art', items }], lastModified: date }
    : { artboards, bleed, layers: [{ name: 'Art', items }], lastModified: date };
const nestedClips = [
  clipped(ACROSS, [
    clipped(rectangle(8, 8, 92, 62), [BLACK_LEFT]),
    clipped(rectangle(105, 8, 195, 62), [clipped(rectangle(108, 9, 192, 61), [WHITE_RIGHT])]),
    clipped(rectangle(80, 20, 120, 50), [painted(85, 25, 115, 45, GOLD)]),
  ]),
];
const clippedRasters = [
  clipped(ACROSS, [
    placed({ space: 'cmyk', samples: Uint8Array.of(40, 30, 20, 10, 3, 94, 28, 50) }, 50, 100),
    placed({ space: 'spot', spot: { name: 'Gold', alternate: { space: 'cmyk', components: [0, 0.3, 0.9, 0.1] } }, samples: Uint8Array.of(41, 203) }, 120, 60),
    painted(10, 10, 40, 60, inkBlack),
  ]),
];
// Lines of width 0 on the shared edge, under clips that span it, start at it and end at it, and a fill that its clip crops on the first page.
const edgeHairlines = [
  clipped(ACROSS, [upright(100, HAIRLINE), upright(100, { stroke: { ...GOLD, width: 0 } }), painted(10, 10, 40, 60, inkBlack)]),
  clipped(rectangle(100, 5, 195, 65), [upright(100, { stroke: { ...WHITE, width: 0 } }), painted(150, 10, 190, 60, inkBlack)]),
  clipped(rectangle(5, 5, 100, 65), [upright(100, HAIRLINE), painted(10, 10, 40, 60, inkBlack)]),
  clipped(ACROSS, [painted(0, 0, 100, 70, WHITE)]),
];
// The item moved left by `x`; whole numbers move exactly.
const movedLeft =
  (x: number) =>
  (item: Item): Item => {
    const moved = writtenItem(item.kind === 'clipGroup' ? { ...item, items: [] } : item, {
      point: ([pointX, pointY]) => [coordinateNumber(pointX) - x, pointY],
      width: coordinateNumber,
      raster: ({ bounds, matrix }) =>
        matrix === undefined
          ? { bounds: { ...bounds, x: coordinateNumber(bounds.x) - x } }
          : { matrix: [matrix[0], matrix[1], matrix[2], matrix[3], coordinateNumber(matrix[4]) - x, matrix[5]] },
    });
    return moved.kind === 'clipGroup' && item.kind === 'clipGroup' ? { ...moved, items: item.items.map(movedLeft(x)) } : moved;
  };
const pixels = (loaded: LoadedDocument, index: number): Uint8ClampedArray =>
  renderPage(loaded, index, { size: { kind: 'resolution', pixelsPerInch: 144 } }).rgba;

// The item inside a clip across `count` artboards placed as `readsFor` places them.
const clippedAcross = (item: Item, count: number): Item => clipped(rectangle(1, 1, count * 20 - 11, 9), [item]);
// How often drawing `count` artboards reads a coordinate of an item that lies off all of them, so that no page draws it.
const readsFor = (count: number, wrap: (item: Item, count: number) => Item = item => item): number => {
  let reads = 0;
  const counted: Coordinate = {
    get numerator() {
      reads++;
      return 5000n;
    },
    denominator: 1n,
  };
  const artboards = Array.from({ length: count }, (_, index) => ({ x: index * 20, width: 10, height: 10 }));
  drawnOn([wrap(upright(counted, { fill: inkBlack }), count)], artboards);
  return reads;
};

describe('pages of several artboards', () => {
  // ISO 32000-1:2008, 8.4.3.2 and 8.5.3.1: a line of width 0 and a fill without extent paint the pixels they lie on, so one on the edge two artboards share is on both pages, and the area of one of them, which only touches that edge, is not.
  it.each([
    { case: 'a line of width 0', mark: upright(100, HAIRLINE), on: [['100 10'], ['100 10']] },
    { case: 'a fill without width', mark: upright(100, { fill: inkBlack }), on: [['100 10'], ['100 10']] },
    { case: 'a line of width 0 a ten-thousandth of a point past the edge', mark: upright(100.0001, HAIRLINE), on: [[], ['100.0001 10']] },
    { case: 'a rectangle of lines of width 0 on one side', mark: { ...filled(100, 5, 190, 65), fill: undefined, ...HAIRLINE }, on: [['100 5'], ['100 5']] },
    { case: 'a filled rectangle on one side', mark: filled(100, 5, 190, 65), on: [[], ['100 5']] },
    { case: 'a line of width 2 whose edge is the edge', mark: upright(101, { stroke: { ...inkBlack, width: 2 } }), on: [[], ['101 10']] },
  ])('draws $case on the pages it paints', ({ mark: { fill, ...mark }, on }) => {
    expect(drawnOn([fill === undefined ? mark : { ...mark, fill }], SIDE_BY_SIDE)).toStrictEqual(on);
  });

  it('keeps of a group on each page only the items that paint there, with their spot colours', () => {
    const background: PathItem = {
      ...filled(100, 5, 190, 65),
      fill: { paint: { kind: 'spot', spot: { name: 'White', alternate: { space: 'cmyk', components: [0.2, 0, 0, 0] } } } },
    };
    const group: Item = { kind: 'group', opacity: 0.5, items: [background, { kind: 'group', items: [upright(100, HAIRLINE)] }] };
    const loaded = renderBoards({ artboards: SIDE_BY_SIDE, layers: [{ name: 'Art', items: [group] }], lastModified: date });
    expect(listColorants(loaded).map(page => page.colorants.some(colorant => colorant.kind === 'spot'))).toStrictEqual([false, true]);
    expect([0, 1].map(index => loaded.page(index).resources().has(key('XObject')))).toStrictEqual([true, true]);
  });

  // A group or clipping group whose only item is a group keeps of it only what paints on each page, as a group of several items does.
  it.each([
    { case: 'a group', wrap: (inner: Item): Item => ({ kind: 'group', items: [inner] }) },
    { case: 'a clipping group', wrap: (inner: Item): Item => clipped(ACROSS, [inner]) },
  ])('keeps of a group of opacity inside $case on each page only the items that paint there', ({ wrap }) => {
    const loaded = renderBoards({
      artboards: SIDE_BY_SIDE,
      layers: [{ name: 'Art', items: [wrap({ kind: 'group', opacity: 0.5, items: [BLACK_LEFT, WHITE_RIGHT] })] }],
      lastModified: date,
    });
    expect(paintedSpots(loaded)).toStrictEqual([[], ['White']]);
    expect([0, 1].map(index => formsNameColorSpace(loaded, loaded.page(index).resources()))).toStrictEqual([false, true]);
  });

  // ISO 32000-1:2008, 8.5.4: a clipping group paints only where its items do, so each page draws its clip and the items that paint there, and bounds its art by the clip.
  it('keeps of a clipping group on each page only the items that paint there, with their spot colours', () => {
    const loaded = renderBoards(sheet([clipped(ACROSS, [BLACK_LEFT, WHITE_RIGHT])]));
    expect(paintedSpots(loaded)).toStrictEqual([[], ['White']]);
    expect([0, 1].map(index => moves(contentOf(loaded, index)))).toStrictEqual([
      ['5 5', '10 10'],
      ['5 5', '110 10'],
    ]);
    expect([0, 1].map(index => loaded.page(index).boxes().ArtBox.rect)).toStrictEqual([
      [5, 5, 100, 65],
      [0, 5, 95, 65],
    ]);
  });

  it('leaves a clipping group none of whose items paint on a page off it, and gives that page its TrimBox as its ArtBox', () => {
    const loaded = renderBoards(sheet([clipped(ACROSS, [WHITE_RIGHT])]));
    const pages = [0, 1].map(index => {
      const { ArtBox, TrimBox } = loaded.page(index).boxes();
      return { moves: moves(contentOf(loaded, index)), clips: /^W\*?$/mu.test(contentOf(loaded, index)), art: ArtBox.rect, trim: TrimBox.rect };
    });
    expect(pages).toStrictEqual([
      { moves: [], clips: false, art: [0, 0, 100, 70], trim: [0, 0, 100, 70] },
      { moves: ['5 5', '110 10'], clips: true, art: [0, 5, 95, 65], trim: [0, 0, 100, 70] },
    ]);
  });

  it('keeps of nested clipping groups on each page only those whose clip and items paint there', () => {
    const loaded = renderBoards(sheet(nestedClips));
    expect([0, 1].map(index => moves(contentOf(loaded, index)))).toStrictEqual([
      ['5 5', '8 8', '10 10', '80 20', '85 25'],
      ['5 5', '105 8', '108 9', '110 10', '80 20', '85 25'],
    ]);
    expect(paintedSpots(loaded)).toStrictEqual([['Gold'], ['Gold', 'White']]);
  });

  // With a bleed of 3 the first page ends at 103 and the second begins at 97.
  it('shares a clipped raster across the edge between pages and leaves one on the second page only off the first', () => {
    const loaded = renderBoards(sheet(clippedRasters, SIDE_BY_SIDE, 3));
    const [first, second] = [imagesOf(loaded, 0), imagesOf(loaded, 1)];
    expect(first).toHaveLength(1);
    expect(second).toHaveLength(2);
    expect(second).toContain(first[0]);
    expect(paintedSpots(loaded)).toStrictEqual([[], ['Gold']]);
    expect(listColorants(loaded)[0]?.colorants.some(colorant => colorant.kind === 'spot')).toBe(false);
  });

  // ISO 32000-1:2008, 8.4.3.2 and 8.5.3.1: an item of a clipping group is judged by its own bounds, as an item of a group is.
  it.each([
    {
      case: 'a line of width 0 on the edge',
      item: upright(100, HAIRLINE),
      on: [
        ['5 5', '100 10'],
        ['5 5', '100 10'],
      ],
    },
    { case: 'a line of width 0 a ten-thousandth of a point past the edge', item: upright(100.0001, HAIRLINE), on: [[], ['5 5', '100.0001 10']] },
    { case: 'a line of width 0 a ten-thousandth of a point before the edge', item: upright(99.9999, HAIRLINE), on: [['5 5', '99.9999 10'], []] },
    { case: 'a fill from the edge', item: painted(100, 10, 190, 60, inkBlack), on: [[], ['5 5', '100 10']] },
    {
      case: 'a fill from a hundred-thousandth of a point before the edge',
      item: painted(99.99999, 10, 190, 60, inkBlack),
      on: [
        ['5 5', '99.99999 10'],
        ['5 5', '99.99999 10'],
      ],
    },
  ])('draws a clipping group holding $case on the pages the item paints', ({ item, on }) => {
    expect(drawnOn([clipped(ACROSS, [item])], SIDE_BY_SIDE)).toStrictEqual(on);
  });

  // A clipping path is an area, so one that only touches the edge leaves the group off that page, whatever lies on the edge inside it.
  it('leaves a clipping group whose clip only touches the edge off that page, though its line of width 0 lies on the edge', () => {
    expect(drawnOn([clipped(rectangle(100, 5, 195, 65), [upright(100, HAIRLINE)])], SIDE_BY_SIDE)).toStrictEqual([[], ['100 5', '100 10']]);
  });

  it('draws a clipping group with no items on each page its clip reaches and no other', () => {
    expect(drawnOn([clipped(ACROSS, []), clipped(rectangle(110, 5, 190, 65), [])], SIDE_BY_SIDE)).toStrictEqual([['5 5'], ['5 5', '110 5']]);
  });

  // A single artboard draws every item, so each page of several artboards renders as the art moved by minus its artboard's corner does on one.
  it.each([
    { case: 'a clipping group across the edge', items: [clipped(ACROSS, [BLACK_LEFT, WHITE_RIGHT])], bleed: undefined },
    { case: 'nested clipping groups', items: nestedClips, bleed: undefined },
    {
      case: 'a clipping group around a group of opacity',
      items: [clipped(ACROSS, [{ kind: 'group', opacity: 0.5, items: [BLACK_LEFT, WHITE_RIGHT] }])],
      bleed: undefined,
    },
    { case: 'clipped rasters', items: clippedRasters, bleed: 3 },
    { case: 'clipped lines of width 0 on the edge', items: edgeHairlines, bleed: undefined },
  ])('renders each page of $case as one artboard of the same art renders', ({ items, bleed }) => {
    const several = renderBoards(sheet(items, SIDE_BY_SIDE, bleed));
    for (const [index, { x, width, height }] of SIDE_BY_SIDE.entries()) {
      const left = coordinateNumber(x ?? 0);
      const alone = renderBoards(sheet(items.map(movedLeft(left)), [{ width, height }], bleed));
      const [page, oracle] = [pixels(several, index), pixels(alone, 0)];
      expect(page.some(value => value !== page[0])).toBe(true);
      expect(page).toStrictEqual(oracle);
    }
  });

  // The second artboard, 50 mm wide at 52 mm, ends at 102 mm: 289.13386 pt as a coordinate, and 147.40157 + 141.73228 = 289.13385 as the page places and sizes it.
  it('draws a line of width 0 on an edge that rounding puts a unit inside it', () => {
    const boards = [
      { width: mm(50), height: 70 },
      { x: mm(52), width: mm(50), height: 70 },
    ];
    expect(drawnOn([upright(mm(102), HAIRLINE)], boards)).toStrictEqual([[], ['289.13386 10']]);
  });

  // At 0 digits a stroke 15.4 wide at 110.4 is written 15 wide at 110, and reaches 102.5, inside the page that ends at 103; at 110.6 it is written at 111 and reaches 103.5, though 102.9 as given; and at 110.7 it touches the edge as given.
  it('draws what reaches the page both as given and as written at fractionDigits', () => {
    const boards = [
      { width: 103, height: 70 },
      { x: 300, width: 50, height: 70 },
    ];
    const strokes = [110.4, 110.6, 110.7].map(x => drawnOn([upright(x, { stroke: { ...inkBlack, width: 15.4 } })], boards, 0)[0]);
    expect(strokes).toStrictEqual([['110 10'], [], []]);
    // At 110, 14.3 is written 14 wide and touches the edge, and 14.6 is written 15 wide.
    const widths = [14.3, 14.6].map(width => drawnOn([upright(110, { stroke: { ...inkBlack, width } })], boards, 0)[0]);
    expect(widths).toStrictEqual([[], ['110 10']]);
    // Half a point is written as 0 wide, at 103 as given inside by 0.2 and as written on the edge.
    expect(drawnOn([filled(102.8, 10, 103.2, 20)], boards, 0)[0]).toStrictEqual(['103 10']);
  });

  it('reads the coordinates of an item as often for twelve artboards as for two', () => {
    expect(readsFor(12)).toBe(readsFor(2));
    // Inside a clip across every artboard, the item is measured once and drawn on none.
    expect(readsFor(12, clippedAcross)).toBe(readsFor(2, clippedAcross));
  });

  // ISO 32000-1:2008, 14.11.2: each page's MediaBox is its artboard with the bleed around it, its TrimBox the artboard and its ArtBox the art it draws, so the page of an artboard at (x, y) draws the model moved by (3 − x, 3 − y).
  it('draws one page for each artboard, moved by minus its corner, with the items that meet its MediaBox', () => {
    const loaded = renderBoards(boards);
    expect(loaded.pageCount).toBe(3);
    expect(
      [0, 1, 2].map(index => {
        const boxes = loaded.page(index).boxes();
        const content = contentOf(loaded, index);
        return { media: boxes.MediaBox.rect, trim: boxes.TrimBox.rect, art: boxes.ArtBox.rect, move: content.split('\n')[1], moves: moves(content) };
      }),
    ).toStrictEqual([
      { media: [0, 0, 106, 76], trim: [3, 3, 103, 73], art: [13, 13, 63, 53], move: '1 0 0 1 3 3 cm', moves: ['10 10', '50 40'] },
      { media: [0, 0, 66, 56], trim: [3, 3, 63, 53], art: [13, 13, 43, 43], move: '1 0 0 1 -147 43 cm', moves: ['160 -30'] },
      { media: [0, 0, 86, 36], trim: [3, 3, 83, 33], art: [13, 8, 73, 28], move: '1 0 0 1 123 -87 cm', moves: ['-110 95'] },
    ]);
  });

  // core creates a new optional content group on each call, so the writer creates each layer's once and every page names the same three.
  it('names one optional content group per layer on every page', () => {
    const loaded = renderBoards(boards);
    const properties = loaded.catalog().get(key('OCProperties'));
    const groups = properties?.kind === 'dictionary' ? properties.entries.get(key('OCGs')) : undefined;
    const listed = groups?.kind === 'array' ? groups.items.map(referenceKey) : [];
    expect(listed).toHaveLength(3);
    for (const index of [0, 1, 2]) {
      const named = [...(dictionaryOf(loaded, loaded.page(index).resources().get(key('Properties')))?.entries() ?? [])].map(([, value]) => referenceKey(value));
      expect(named).toStrictEqual(listed);
      expect(contentOf(loaded, index).match(/ BDC\n/gu)).toHaveLength(3);
    }
  });

  // ISO 32000-1:2008, 8.10.2, Table 95: a form's BBox is in form space, the user space its content is drawn in, which is the model's, so on the third page both the layer's opacity form and the group's form are bounded by its MediaBox moved by the artboard's corner, (−120 − 3, 90 − 3) to (−120 + 80 + 3, 90 + 30 + 3).
  it('bounds the forms of a page by its MediaBox in model coordinates', () => {
    const loaded = renderBoards(boards);
    const xObjects = (resources: PdfDictionaryEntries | undefined): Array<PdfDictionaryEntries | undefined> =>
      [...(dictionaryOf(loaded, resources?.get(key('XObject')))?.entries() ?? [])].map(([, value]) => dictionaryOf(loaded, value));
    const [layerForm] = xObjects(loaded.page(2).resources());
    const [groupForm] = xObjects(dictionaryOf(loaded, layerForm?.get(key('Resources'))));
    expect([bboxOf(layerForm), bboxOf(groupForm)]).toStrictEqual([
      [-123, 87, -37, 123],
      [-123, 87, -37, 123],
    ]);
    // The pages without the layer's items draw no form for it.
    expect([formCount(loaded), xObjects(loaded.page(1).resources())]).toStrictEqual([0, []]);
  });

  // An item paints on a page when it reaches inside the MediaBox as written at 5 fractional digits, and one that only touches an edge paints nothing there: the first page's box is (−3, −3) to (103, 73) and the second's (147, −43) to (213, 13) in model coordinates.
  it.each([
    { edge: 'left edge at 102.99999', page: 0, item: filled(102.99999, 10, 110, 20), moves: ['10 10', '102.99999 10'] },
    { edge: 'left edge at 102.999999', page: 0, item: filled(102.999999, 10, 110, 20), moves: ['10 10'] },
    { edge: 'right edge at 147.00001', page: 1, item: filled(140, -20, 147.00001, -10), moves: ['160 -30', '140 -20'] },
    { edge: 'right edge at 147', page: 1, item: filled(140, -20, 147, -10), moves: ['160 -30'] },
    { edge: 'top edge at -2.99999', page: 0, item: filled(20, -10, 30, -2.99999), moves: ['10 10', '20 -10'] },
    { edge: 'top edge at -3', page: 0, item: filled(20, -10, 30, -3), moves: ['10 10'] },
    { edge: 'bottom edge at 72.99999', page: 0, item: filled(20, 72.99999, 30, 80), moves: ['10 10', '20 72.99999'] },
    { edge: 'bottom edge at 73', page: 0, item: filled(20, 73, 30, 80), moves: ['10 10'] },
  ])('draws an item whose $edge on page $page as $moves', ({ page, item, moves: expected }) => {
    const edged: IllustratorDocument = { ...boards, layers: [{ name: 'Base', items: [filled(10, 10, 40, 30), filled(160, -30, 190, 0), item] }] };
    expect(moves(contentOf(renderBoards(edged), page))).toStrictEqual(expected);
  });

  // 52 mm as a sum of the first artboard's 50 and its bleed of 2 differs from the second's corner of 52 in the last binary digit, so the two are compared as the page writes them.
  it('leaves an item that touches the MediaBox of another artboard off its page, with its spot colour, and gives that page its TrimBox as its ArtBox', () => {
    const cover: Item = {
      kind: 'path',
      geometry: {
        subpaths: [
          {
            start: [mm(52), 0],
            segments: [
              { kind: 'line', to: [mm(102), 0] },
              { kind: 'line', to: [mm(102), mm(50)] },
              { kind: 'line', to: [mm(52), mm(50)] },
            ],
          },
        ],
      },
      fill: { paint: { kind: 'spot', spot: { name: 'White', alternate: { space: 'cmyk', components: [0.2, 0, 0, 0] } } } },
    };
    const loaded = renderBoards({
      artboards: [
        { width: mm(50), height: mm(50) },
        { x: mm(52), width: mm(50), height: mm(50) },
      ],
      bleed: mm(2),
      layers: [{ name: 'Art', items: [cover] }],
      lastModified: date,
    });
    const [blank, covered] = [0, 1].map(index => {
      const boxes = loaded.page(index).boxes();
      return {
        art: boxes.ArtBox.rect,
        trim: boxes.TrimBox.rect,
        moves: moves(contentOf(loaded, index)).length,
        spots: loaded.page(index).resources().has(key('ColorSpace')),
      };
    });
    expect(blank).toStrictEqual({ art: blank?.trim, trim: covered?.trim, moves: 0, spots: false });
    expect(covered).toStrictEqual({ art: covered?.trim, trim: covered?.trim, moves: 1, spots: true });
  });

  // ISO 32000-1:2008, 14.11.2.1: an item that reaches 0.004 pt inside the page is a strip of no width at 2 fractional digits, and one of 0.006 pt is 0.01 pt wide.
  it('decides the ArtBox from its edges as written at fractionDigits', () => {
    const strip = { rect: [99.99, 10, 100, 20], explicit: true };
    expect([artBoxOf(0.006, false), artBoxOf(0.006, true)]).toStrictEqual([strip, strip]);
    expect([artBoxOf(0.004, false), artBoxOf(0.004, true)]).toStrictEqual([
      { rect: [0, 0, 100, 70], explicit: false },
      { rect: [0, 0, 100, 70], explicit: true },
    ]);
  });

  // A hairline straight up has bounds of no width, inside the page all the same.
  it('gives a page whose art has no width its TrimBox as its ArtBox among several artboards, and none alone', () => {
    const hairline: Item = {
      kind: 'path',
      geometry: { subpaths: [{ start: [50, 10], segments: [{ kind: 'line', to: [50, 60] }], closed: false }] },
      stroke: { paint: { kind: 'process', cmyk: [0, 0, 0, 1] }, width: 0 },
    };
    const layers = [{ name: 'Art', items: [hairline] }];
    const [several, alone] = [renderBoards({ ...boards, layers }), render(model(layers, { width: 100, height: 70, bleed: 3 }))].map(loaded => {
      const { rect, explicit } = loaded.page(0).boxes().ArtBox;
      return { rect, explicit, moves: moves(contentOf(loaded, 0)) };
    });
    expect(several).toStrictEqual({ rect: [3, 3, 103, 73], explicit: true, moves: ['50 10'] });
    expect(alone).toStrictEqual({ rect: [0, 0, 106, 76], explicit: false, moves: ['50 10'] });
  });

  it('embeds a raster that several artboards show once, and one raster in two places of a single artboard twice, as it always has', () => {
    const raster: Item = {
      kind: 'raster',
      width: 1,
      height: 1,
      bounds: { x: 50, y: 10, width: 150, height: 20 },
      color: { space: 'cmyk', samples: Uint8Array.of(1, 2, 3, 4) },
      alpha: Uint8Array.of(200),
    };
    const shared = renderBoards({
      ...boards,
      artboards: [
        { width: 100, height: 70 },
        { x: 120, width: 60, height: 50 },
      ],
      layers: [{ name: 'Art', items: [raster] }],
    });
    expect(imagesOf(shared, 0)).toHaveLength(1);
    expect(imagesOf(shared, 1)).toStrictEqual(imagesOf(shared, 0));
    const twice = render(model([{ name: 'Art', items: [raster, raster] }]));
    expect(new Set(imagesOf(twice, 0)).size).toBe(2);
  });

  // A page that draws no item has the artboard as its ArtBox, as a single empty artboard does, wherever the artboard lies.
  it('gives a page that draws no item its TrimBox as its ArtBox', () => {
    const empty: IllustratorDocument = { ...boards, artboards: boards.artboards.slice(0, 2), layers: [{ name: 'Base', items: [filled(10, 10, 40, 30)] }] };
    const boxes = renderBoards(empty).page(1).boxes();
    expect({ art: boxes.ArtBox.rect, trim: boxes.TrimBox.rect }).toStrictEqual({ art: [3, 3, 63, 53], trim: [3, 3, 63, 53] });
  });
});

const placedBy = (name: MatrixPlacementName): IllustratorDocument => ({
  artboards: [{ width: 100, height: 100 }],
  layers: [{ name: 'Image', items: [cornerRaster(MATRIX_PLACEMENTS[name])] }],
  lastModified: date,
});
// The six numbers a matrix pattern captures.
const sixNumbers = (match: RegExpExecArray | null): ReadonlyArray<number> => {
  expect(match).not.toBeNull();
  return (match ?? []).slice(1).map(Number);
};

// Whether each page of `artboards`, written at `fractionDigits`, draws the image of a spot raster placed by `matrix`, and whether it paints its spot.
const spotRasterOn = (matrix: RasterMatrix, artboards: ReadonlyArray<Artboard>, fractionDigits?: number): ReadonlyArray<readonly [boolean, boolean]> => {
  const gold: SpotColor = { name: 'Gold', alternate: { space: 'cmyk', components: [0, 0.3, 0.9, 0.1] } };
  const raster: Item = { kind: 'raster', width: 3, height: 2, matrix, color: { space: 'spot', spot: gold }, alpha: new Uint8Array(6).fill(255) };
  const loaded = loadDocument(writeIllustratorPdf(sheet([raster], artboards), fractionDigits === undefined ? {} : { fractionDigits }));
  const colorants = listColorants(loaded);
  return artboards.map(
    (_, index) => [imagesOf(loaded, index).length === 1, colorants[index]?.colorants.some(colorant => colorant.kind === 'spot') === true] as const,
  );
};

const gradientFilled = (gradient: Gradient, geometry: PathGeometry = { subpaths: [outline] }): PathItem => ({
  kind: 'path',
  geometry,
  fill: { paint: { kind: 'gradient', gradient } },
});
const shadingText = (loaded: LoadedDocument, name: string): string => {
  const shading = resolved(loaded, dictionaryOf(loaded, loaded.page(0).resources().get(key('Shading')))?.get(key(name)));
  return shading === undefined ? '' : latin1.decode(serializeObject(shading, { fractionDigits: 5 }));
};

describe('gradient fills', () => {
  const gold: SpotColor = { name: 'Gold', alternate: { space: 'cmyk', components: [0, 0.2, 0.6, 0.1] } };
  const linear: Gradient = {
    shape: { kind: 'linear', start: [15, 20], end: [35, 20] },
    stops: [
      { offset: 0, midpoint: 0.75, color: { kind: 'process', cmyk: [0, 0, 0, 1] } },
      { offset: 1, color: { kind: 'process', cmyk: [0, 0, 0, 0] } },
    ],
  };
  const radial: Gradient = {
    shape: { kind: 'radial', center: [25, 20], radius: 8 },
    stops: [
      { offset: 0, color: { kind: 'spot', spot: gold, tint: 0.2 } },
      { offset: 1, color: { kind: 'spot', spot: gold } },
    ],
  };
  const board = [{ width: 50, height: 40 }] as const;

  it('clips to the path by its fill rule and paints the shading, extended past both ends', () => {
    const loaded = render(sheet([gradientFilled(linear), gradientFilled(radial, { subpaths: [outline], fillRule: 'evenodd' })], board));
    const square = '10 10 m\n40 10 l\n40 30 l\n10 30 l\nh\n';
    expect(pageContent(loaded)).toBe(layerPage(`q\n${square}W\nn\n/Sh1 sh\nQ\nq\n${square}W*\nn\n/Sh2 sh\nQ\n`));
    expect(shadingText(loaded, 'Sh1')).toBe(
      '<</ShadingType 2/ColorSpace/DeviceCMYK/Coords[15 20 35 20]/Function<</FunctionType 2/Domain[0 1]/C0[0 0 0 1]/C1[0 0 0 0]/N 2.40942>>/Extend[true true]>>',
    );
    expect(shadingText(loaded, 'Sh2')).toMatch(
      /^<<\/ShadingType 3\/ColorSpace.*\/Coords\[25 20 0 25 20 8\]\/Function<<\/FunctionType 2\/Domain\[0 1\]\/C0\[0\.2\]\/C1\[1\]\/N 1>>\/Extend\[true true\]>>$/u,
    );
    expect(listColorants(loaded)[0]?.colorants.some(colorant => colorant.kind === 'spot')).toBe(true);
  });

  it('shows the ramp inside the path, its end colours beyond it, and nothing outside the path', () => {
    const { rgba, width, height } = renderPage(render(sheet([gradientFilled(linear)], board)), 0);
    const red = (x: number): number => rgba[(Math.floor(height / 2) * width + Math.floor((x / 50) * width)) * 4] ?? -1;
    const [outside = 0, before = 0, early = 0, late = 0, after = 0] = [5, 12, 25, 33, 38].map(x => red(x));
    expect([outside, after]).toStrictEqual([255, 255]);
    expect(before).toBeLessThan(60);
    expect(early).toBeGreaterThan(before);
    expect(late).toBeGreaterThan(early);
    expect(late).toBeLessThan(255);
  });

  // ISO 32000-1:2008, 7.10.4: a stitching function's Bounds rise, so a stop that shares an end with another shows only where the shading goes on past that end.
  it.each<{ case: string; shape: Gradient['shape']; offsets: readonly [number, number, number, number]; grays: ReadonlyArray<number> }>([
    { case: 'at both ends of a ramp', shape: linear.shape, offsets: [0, 0, 1, 1], grays: [0, 255, 255, 0] },
    { case: 'nearer the ends of a ramp than 1/100,000', shape: linear.shape, offsets: [0, 0.000004, 0.999996, 1], grays: [0, 255, 255, 0] },
    { case: 'at the start, and at the end nearly', shape: linear.shape, offsets: [0, 0, 0.99999, 1], grays: [0, 255, 255, 0] },
    { case: 'at the end, and at the start nearly', shape: linear.shape, offsets: [0, 0.000006, 1, 1], grays: [0, 255, 255, 0] },
    { case: 'on the circle', shape: radial.shape, offsets: [0, 0.1, 1, 1], grays: [0, 255, 255, 0] },
  ])('shows the outer colour past two stops $case', ({ shape, offsets, grays }) => {
    const stops = [1, 0, 0, 1].map<GradientStop>((black, index) => ({ offset: offsets[index] ?? 0, color: { kind: 'process', cmyk: [0, 0, 0, black] } }));
    const gradient: Gradient = shape.kind === 'linear' ? { shape, stops } : { shape, stops };
    const { rgba, width, height } = renderPage(render(sheet([gradientFilled(gradient)], board)), 0);
    const light = (x: number): boolean => (rgba[(Math.floor(height / 2) * width + Math.floor((x / 50) * width)) * 4] ?? 0) > 127;
    // Before the ramp, at both sides inside it, and after it; the circle has no side before it, so its first place is past it on the left.
    expect([12, 20, 30, 38].map(x => light(x))).toStrictEqual(grays.map(gray => gray > 127));
  });

  it('keeps a narrow band of a ramp that goes on past its ends', () => {
    const offsets = [0, 0, 0.49999, 0.49999, 0.50001, 0.50001, 1];
    const stops = [1, 0, 0, 1, 1, 0, 0].map<GradientStop>((black, index) => ({
      offset: offsets[index] ?? 0,
      color: { kind: 'process', cmyk: [0, 0, 0, black] },
    }));
    const loaded = render(sheet([gradientFilled({ shape: linear.shape, stops })], board));
    expect(shadingText(loaded, 'Sh1')).toContain('/Bounds[1000 49999 50001 99000]');
    // At 0.98 of the scale the first two would fall on one part, and so would the last two, which go back from the end.
    const close = [0, 0, 0.0002501, 0.0002501, 0.0002601, 0.0002601, 0.99998, 0.99999, 1];
    const crowded = [1, 0, 0, 1, 1, 0, 0, 1, 0].map<GradientStop>((black, index) => ({
      offset: close[index] ?? 0,
      color: { kind: 'process', cmyk: [0, 0, 0, black] },
    }));
    const both = render(sheet([gradientFilled({ shape: linear.shape, stops: crowded })], board));
    expect(shadingText(both, 'Sh1')).toContain('/Bounds[1000 1025 1026 98998 98999 99000]');
  });

  it('draws one shading for a gradient that several paths and artboards paint, on each page in its own space', () => {
    const boards = [
      { width: 25, height: 40 },
      { x: 25, width: 25, height: 40 },
    ];
    const loaded = render(sheet([gradientFilled(linear), gradientFilled(linear)], boards));
    const references = [0, 1].map(index => dictionaryOf(loaded, loaded.page(index).resources().get(key('Shading')))?.get(key('Sh1')));
    expect(references[0]?.kind).toBe('reference');
    expect(references[1]).toStrictEqual(references[0]);
    expect(pageContent(loaded).match(/\/Sh\d+ sh/gu)).toStrictEqual(['/Sh1 sh', '/Sh1 sh']);
  });
});

describe('rasters placed by a matrix', () => {
  // ISO 32000-1:2008, 8.9.4: the matrix is the image's cm; 14.11.2.1: the ArtBox bounds the parallelogram it maps the unit square to.
  it.each([
    { name: 'upright', cm: '30 0 0 12 40 50', art: [40, 50, 70, 62] },
    { name: 'mirroredInX', cm: '-30 0 0 12 70 50', art: [40, 50, 70, 62] },
    { name: 'mirroredInY', cm: '30 0 0 -12 40 62', art: [40, 50, 70, 62] },
    { name: 'quarterTurnAnticlockwise', cm: '0 30 -12 0 52 50', art: [40, 50, 52, 80] },
    { name: 'quarterTurnClockwise', cm: '0 -30 12 0 40 80', art: [40, 50, 52, 80] },
    { name: 'turned30', cm: '25.98076 15 -6 10.3923 46 50', art: [40, 50, 71.98076, 75.3923] },
    { name: 'skewed', cm: '30 0 8 12 40 50', art: [40, 50, 78, 62] },
  ] as const)('draws a raster placed $name by its matrix, its ArtBox the hull of its corners', ({ name, cm, art }) => {
    const loaded = render(placedBy(name));
    expect(pageContent(loaded)).toBe(layerPage(`q\nq\n${cm} cm\n/Im1 Do\nQ\nQ\n`));
    expect(loaded.page(0).boxes().ArtBox.rect).toStrictEqual(art);
  });

  // The procset of the native copy puts sample (i, j), rows counted down, at N·(i, −j), and the page at M·(i/W, 1 − j/H) (ISO 32000-1:2008, 8.9.4); each corner of the image lands at the same point in both, to the ten digits each writes.
  it.each(MATRIX_PLACEMENT_NAMES)('places each corner of a raster placed %s at one point in the native copy and on the page', name => {
    const model = placedBy(name);
    const created = createDocument({ fractionDigits: 10 });
    drawPage(created, model, prepareDocument(model, 10), { fractionDigits: 10 });
    const [m0 = 0, m1 = 0, m2 = 0, m3 = 0, m4 = 0, m5 = 0] = sixNumbers(
      /\n(\S+) (\S+) (\S+) (\S+) (\S+) (\S+) cm\n\/Im1 Do\n/u.exec(pageContent(loadDocument(created.save().toBytes()))),
    );
    const [n0 = 0, n1 = 0, n2 = 0, n3 = 0, n4 = 0, n5 = 0] = sixNumbers(
      /\r\[ (\S+) (\S+) (\S+) (\S+) (\S+) (\S+) \] 3 2 0 Xh\r/u.exec(latin1.decode(writeNative(model).bytes)),
    );
    for (const [i, j] of [
      [0, 0],
      [3, 0],
      [0, 2],
      [3, 2],
    ] as const) {
      const [u, v] = [i / 3, 1 - j / 2];
      expect(Math.abs(m0 * u + m2 * v + m4 - (n0 * i - n2 * j + n4))).toBeLessThan(1e-9);
      expect(Math.abs(m1 * u + m3 * v + m5 - (n1 * i - n3 * j + n5))).toBeLessThan(1e-9);
    }
  });

  // The rectangle [10 10 −5 5 e f] is turned 45 degrees, with corners (e, f), (e + 10, f + 10), (e + 5, f + 15) and (e − 5, f + 5). A page shows it only where the parallelogram reaches inside, judged along its two edge normals as well as x and y (the separating axis theorem), so the hull alone does not put it on a page.
  it.each([
    { case: 'whose hull crosses into the second page while it passes above that page', e: 91, f: 62, on: [true, false] },
    { case: 'whose edge passes through the corner of the second page', e: 92, f: 62, on: [true, false] },
    { case: 'whose edge passes a thousandth of a point inside the corner of the second page', e: 92.001, f: 62, on: [true, true] },
    { case: 'whose corner touches the edge the pages share', e: 90, f: 20, on: [true, false] },
    { case: 'whose corner lies a thousandth of a point inside the second page', e: 90.001, f: 20, on: [true, true] },
  ])('draws a turned spot raster $case on the pages it paints, with its spot', ({ e, f, on }) => {
    const gold: SpotColor = { name: 'Gold', alternate: { space: 'cmyk', components: [0, 0.3, 0.9, 0.1] } };
    const turned: Item = {
      kind: 'raster',
      width: 3,
      height: 2,
      matrix: [10, 10, -5, 5, e, f],
      color: { space: 'spot', spot: gold },
      alpha: new Uint8Array(6).fill(255),
    };
    const loaded = loadDocument(writeIllustratorPdf(sheet([turned])));
    const colorants = listColorants(loaded);
    expect([0, 1].map(index => imagesOf(loaded, index).length === 1)).toStrictEqual(on);
    expect([0, 1].map(index => colorants[index]?.colorants.some(colorant => colorant.kind === 'spot'))).toStrictEqual(on);
  });

  // Its edge from (e, 62) along (10, 10) passes 5e-10 pt to the right of the corner (100, 70) of the second page, written as given at ten digits. Along the edge normal (−10, 10) that is an overlap of 5e-9, below the tolerance 1e-9 × |(−10, 10)| ≈ 1.41e-8 but above an unscaled 1e-9, so the raster only touches that page.
  it('keeps a turned spot raster off a page it reaches by less than the tolerance scaled by the length of the edge normal', () => {
    expect(spotRasterOn([10, 10, -5, 5, 92.0000000005, 62], SIDE_BY_SIDE, 10)).toStrictEqual([
      [true, true],
      [false, false],
    ]);
  });

  // The skew [40 0 60 50 10 10] has b = 0, so its corners are (10, 10), (50, 10), (110, 60) and (70, 60). At y = 20 the parallelogram spans x 22 to 62, so it misses the page x 80 to 200, y 0 to 20, which its bounding box, x 10 to 110, reaches.
  it('keeps a spot raster skewed along x alone off a page only its bounding box reaches', () => {
    expect(
      spotRasterOn(
        [40, 0, 60, 50, 10, 10],
        [
          { width: 100, height: 100 },
          { x: 80, width: 120, height: 20 },
        ],
      ),
    ).toStrictEqual([
      [true, true],
      [false, false],
    ]);
  });

  // Turned a quarter turn, the raster spans x 40.0004 to 52.0004, 0.0004 pt into the second page, but written at three digits its corners lie at x = 52, on the edge the pages share.
  it('keeps a turned spot raster off a page that only its matrix as given reaches and its matrix as written touches', () => {
    expect(
      spotRasterOn(
        [0, 30, -12, 0, 52.0004, 50],
        [
          { width: 52, height: 100 },
          { x: 52, width: 48, height: 100 },
        ],
        3,
      ),
    ).toStrictEqual([
      [true, true],
      [false, false],
    ]);
  });
});
