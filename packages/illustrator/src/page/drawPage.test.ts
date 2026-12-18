import type { Artboard, Bleed, Fill, IllustratorDocument, Item, PathGeometry, PathItem, SpotColor, Stroke, Subpath } from '../model/illustratorDocument.ts';
import type { LoadedDocument, PdfObject } from '@pdfwright/core';

import {
  contiguousStreamBytes,
  PdfDictionaryEntries,
  UnsupportedFeatureError,
  ValidationError,
  createDocument,
  inflateZlib,
  loadDocument,
  pdfArray,
  pdfDate,
  pdfDictionary,
  pdfInteger,
  pdfName,
  pdfNameFromBytes,
  pdfReal,
} from '@pdfwright/core';
import { describe, expect, it } from 'vitest';

import { prepareDocument } from '../model/prepareDocument.ts';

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

const render = (model: IllustratorDocument): LoadedDocument => {
  const document = createDocument();
  drawPage(document, model);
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

// The page of a document prepared with open subpaths admitted.
const openContent = (items: ReadonlyArray<Item>): string => {
  const opened = model([{ name: 'Art', items }]);
  const document = createDocument();
  drawPage(document, opened, prepareDocument(opened, undefined, ['illustrator-open-path']));
  return pageContent(loadDocument(document.save().toBytes()));
};
const outlined = (closed: boolean): PathItem['geometry'] => ({ subpaths: [{ ...outline, closed }] });
const layerPage = (body: string): string => `q\n1 0 0 1 0 0 cm\n/OC /MC0 BDC\n${body}EMC\nQ\n`;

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

  it('refuses an open subpath before drawing it', () => {
    const open: PathItem = { ...path, geometry: { subpaths: [{ ...outline, closed: false }] } };
    const draw = () => drawPage(createDocument(), model([{ name: 'Art', items: [open] }]));
    expect(draw).toThrow(UnsupportedFeatureError);
    expect(draw).toThrow(expect.objectContaining({ reason: 'illustrator-open-path' }));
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
    const primer = { name: 'Primer', alternate: { space: 'cmyk', components: [0, 0, 0, 0.2] } } as const;
    const document = createDocument();
    drawPage(
      document,
      model(
        [
          { name: 'White', items: [{ kind: 'raster', width: 3, height: 1, bounds, color: { space: 'spot', spot: white }, alpha }] },
          { name: 'Primer', items: [{ kind: 'raster', width: 3, height: 1, bounds, color: { space: 'spot', spot: primer }, alpha }] },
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
    expect(pdf).toContain('/Separation /Primer');
  });

  it('gives a spot raster without samples full tint in every pixel', () => {
    const varnish: SpotColor = { name: 'Varnish', alternate: { space: 'cmyk', components: [0, 0, 0, 0.2] } };
    const primer: SpotColor = { name: 'Primer', alternate: { space: 'cmyk', components: [0, 0, 0, 0.3] } };
    const loaded = render(model([{ name: 'Art', items: [spotRaster(varnish), spotRaster(primer, Uint8Array.of(10, 20, 30))] }]));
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
      { colorant: 'Primer', samples: [10, 20, 30] },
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

  it('draws layer and isolated group opacity outside their forms', () => {
    const document = createDocument();
    drawPage(
      document,
      model([{ name: 'Primer', opacity: 0.3, items: [{ kind: 'group', opacity: 0.5, isolated: true, items: [path] }] }], { width: 50, height: 40 }),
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

  it.each([
    { opacity: 1, forms: 0 },
    { opacity: 0.999, forms: 1 },
  ])('draws a layer of opacity $opacity through $forms forms', ({ opacity, forms }) => {
    expect(formCount(render(model([{ name: 'Art', opacity, items: [path] }])))).toBe(forms);
  });

  describe('stroke styles', () => {
    const black = { kind: 'process', cmyk: [0, 0, 0, 1] } as const;
    // The page of a document prepared with stroke styles admitted, drawn with `fractionDigits` fractional digits.
    const styledContent = (style: Partial<Stroke>, fractionDigits?: number): string => {
      const styled = model([{ name: 'Art', items: [{ kind: 'path', geometry: path.geometry, stroke: { paint: black, width: 2, ...style } }] }]);
      const document = createDocument(fractionDigits === undefined ? {} : { fractionDigits });
      drawPage(document, styled, prepareDocument(styled, fractionDigits, ['illustrator-stroke-style']));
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
      const drawn = [true, false].map(closed => openContent([{ kind: 'path', geometry: outlined(closed), ...paints }]));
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
      expect(openContent([{ kind: 'clipGroup', clip, items: [] }])).toBe(
        layerPage('q\n10 10 m\n40 10 l\n40 30 l\n10 30 l\n20 15 m\n30 15 l\n25 25 l\nh\nW\nn\nQ\n'),
      );
    });
  });

  it('validates the model when no prepared document is given', () => {
    const duplicated = model([
      { name: 'Art', items: [path] },
      { name: 'Art', items: [path] },
    ]);
    expect(() => drawPage(createDocument(), duplicated)).toThrow(ValidationError);
    expect(() => drawPage(createDocument(), duplicated)).toThrow(expect.objectContaining({ reason: 'illustrator-model' }));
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
  drawPage(created, document, prepareDocument(document, undefined, ['illustrator-artboards']));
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
const drawBoardsPreparedFromOne = (): void => {
  drawPage(createDocument(), boards, prepareDocument({ ...boards, artboards: boards.artboards.slice(0, 1) }));
};

describe('pages of several artboards', () => {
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

  // An item meets a page's MediaBox when one of its edges lies on the opposite edge of the box, and not when it is half a point beyond: the first page's box is (−3, −3) to (103, 73) and the second's (147, −43) to (213, 13) in model coordinates.
  it.each([
    { edge: 'left edge at 103', page: 0, item: filled(103, 10, 110, 20), moves: ['10 10', '103 10'] },
    { edge: 'left edge at 103.5', page: 0, item: filled(103.5, 10, 110, 20), moves: ['10 10'] },
    { edge: 'right edge at 147', page: 1, item: filled(140, -20, 147, -10), moves: ['160 -30', '140 -20'] },
    { edge: 'right edge at 146.5', page: 1, item: filled(140, -20, 146.5, -10), moves: ['160 -30'] },
    { edge: 'top edge at -3', page: 0, item: filled(20, -10, 30, -3), moves: ['10 10', '20 -10'] },
    { edge: 'top edge at -3.5', page: 0, item: filled(20, -10, 30, -3.5), moves: ['10 10'] },
    { edge: 'bottom edge at 73', page: 0, item: filled(20, 73, 30, 80), moves: ['10 10', '20 73'] },
    { edge: 'bottom edge at 73.5', page: 0, item: filled(20, 73.5, 30, 80), moves: ['10 10'] },
  ])('draws an item whose $edge on page $page as $moves', ({ page, item, moves: expected }) => {
    const edged: IllustratorDocument = { ...boards, layers: [{ name: 'Base', items: [filled(10, 10, 40, 30), filled(160, -30, 190, 0), item] }] };
    expect(moves(contentOf(renderBoards(edged), page))).toStrictEqual(expected);
  });

  // A page that draws no item has the artboard as its ArtBox, as a single empty artboard does, wherever the artboard lies.
  it('gives a page that draws no item its TrimBox as its ArtBox', () => {
    const empty: IllustratorDocument = { ...boards, artboards: boards.artboards.slice(0, 2), layers: [{ name: 'Base', items: [filled(10, 10, 40, 30)] }] };
    const boxes = renderBoards(empty).page(1).boxes();
    expect({ art: boxes.ArtBox.rect, trim: boxes.TrimBox.rect }).toStrictEqual({ art: [3, 3, 63, 53], trim: [3, 3, 63, 53] });
  });

  it('refuses several artboards unless the prepared document admits them', () => {
    expect(drawBoardsPreparedFromOne).toThrow(UnsupportedFeatureError);
    expect(drawBoardsPreparedFromOne).toThrow(expect.objectContaining({ reason: 'illustrator-artboards' }));
  });
});
