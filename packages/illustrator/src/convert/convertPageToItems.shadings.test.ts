import type { Gradient, Item, PathGeometry } from '../model/illustratorDocument.ts';
import type { Approximation, PlacedItems, RefusedConstruct } from './pageItems.ts';
import type { TestObject } from '@pdfwright/core/testing';

import { loadDocument, pdfDate } from '@pdfwright/core';
import { renderPage } from '@pdfwright/core/render';
import { buildPdf, streamBody } from '@pdfwright/core/testing';
import { describe, expect, it } from 'vitest';

import { readIllustratorPdf } from '../read/readIllustratorPdf.ts';
import { writeIllustratorPdf } from '../writeIllustratorPdf.ts';

import { convertPageToItems } from './convertPageToItems.ts';

const WIDTH = 200;
const HEIGHT = 100;

const sourcePdf = (content: string, resources: string, objects: ReadonlyArray<TestObject> = []): Uint8Array =>
  buildPdf([
    {
      xref: 'classic',
      trailer: '/Root 1 0 R',
      objects: [
        { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
        { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
        {
          number: 3,
          body: `<</Type/Page/Parent 2 0 R/MediaBox[0 0 ${String(WIDTH)} ${String(HEIGHT)}]/Contents 4 0 R/Group<</S/Transparency/CS/DeviceCMYK>>/Resources<<${resources}>>>>`,
        },
        { number: 4, body: streamBody('', content) },
        ...objects,
      ],
    },
  ]).bytes;

const PAGE: PathGeometry = {
  subpaths: [
    {
      start: [0, 0],
      segments: [
        { kind: 'line', to: [WIDTH, 0] },
        { kind: 'line', to: [WIDTH, HEIGHT] },
        { kind: 'line', to: [0, HEIGHT] },
      ],
    },
  ],
};

const convert = (bytes: Uint8Array): PlacedItems => {
  const [placed] = convertPageToItems(loadDocument(bytes), 0, { placements: [{ matrix: [1, 0, 0, 1, 0, 0], clip: PAGE }] }).placements;
  if (placed === undefined) {
    throw new Error('the page has one placement');
  }
  return placed;
};

const write = ({ item }: PlacedItems): Uint8Array =>
  writeIllustratorPdf(
    {
      artboards: [{ width: WIDTH, height: HEIGHT }],
      layers: [{ name: 'Art', items: item === undefined ? [] : [item] }],
      lastModified: pdfDate({ year: 2026, month: 12, day: 27, hour: 12, minute: 0, second: 0, offset: 'Z' }),
    },
    { compatibility: 'illustrator-17' },
  );

const pixels = (bytes: Uint8Array): Uint8ClampedArray => renderPage(loadDocument(bytes), 0, { size: { kind: 'resolution', pixelsPerInch: 72 } }).rgba;

// How many pixels of the converted page differ from the source's by more than `tolerance` in some channel.
const differing = (source: Uint8Array, converted: Uint8Array, tolerance: number): number => {
  const [before, after] = [pixels(source), pixels(converted)];
  let count = 0;
  for (let at = 0; at < before.length; at += 4) {
    count += [0, 1, 2, 3].some(channel => Math.abs((before[at + channel] ?? 0) - (after[at + channel] ?? 0)) > tolerance) ? 1 : 0;
  }
  return count;
};

const gradientsIn = (items: ReadonlyArray<Item>): ReadonlyArray<Gradient> =>
  items.flatMap(item => {
    if (item.kind === 'path') {
      return item.fill?.paint.kind === 'gradient' ? [item.fill.paint.gradient] : [];
    }
    return item.kind === 'raster' ? [] : gradientsIn(item.items);
  });

const EVEN = '<</FunctionType 2/Domain[0 1]/C0[1 0 0 0]/C1[0 0.2 1 0.1]/N 1>>';
// Three ranges: an even one, a curve run backwards and a curve that starts steeply, with a jump between each two.
const STITCHED = `<</FunctionType 3/Domain[0 1]/Bounds[0.3 0.6]/Encode[0 1 1 0 0 1]/Functions[${EVEN}<</FunctionType 2/Domain[0 1]/C0[0 1 0 0]/C1[0 0 0 1]/N 2.4>><</FunctionType 2/Domain[0 1]/C0[0 0 0 0]/C1[1 1 0 0]/N 0.6>>]>>`;
const TINTS = '<</FunctionType 2/Domain[0 1]/C0[0.1]/C1[1]/N 1>>';
const CURVED_TINT = '<</FunctionType 2/Domain[0 1]/C0[0 0 0 0]/C1[0 0.25 0.75 0.125]/N 2>>';
const gold = (tint = '<</FunctionType 2/Domain[0 1]/C0[0 0 0 0]/C1[0 0.25 0.75 0.125]/N 1>>'): string => `[/Separation/Gold/DeviceCMYK ${tint}]`;
const EXTENDED = '/Extend[true true]';

interface ShadingEntries {
  readonly type?: number;
  readonly space?: string;
  readonly colours?: string;
  readonly more?: string;
}
const shading = (coords: string, { type = 2, space = '/DeviceCMYK', colours = EVEN, more = EXTENDED }: ShadingEntries = {}): string =>
  `<</ShadingType ${String(type)}/ColorSpace ${space}/Coords[${coords}]/Function ${colours}${more}>>`;
const shown = (given: string): string => `/Shading<</S ${given}>>`;
const pattern = (given: string, more = ''): string => `/Pattern<</P<</PatternType 2/Shading ${given}${more}>>>>`;
const filled = (path: string): string => `/Pattern cs /P scn ${path}`;
const BOX = '20 20 160 60 re';

describe('convertPageToItems of shadings', () => {
  it.each<{ case: string; content: string; resources: string }>([
    { case: 'sh over the page', content: '/S sh', resources: shown(shading('20 0 180 0')) },
    { case: 'sh along a slanted axis under a clip', content: '30 20 m 160 30 l 100 90 l h W n /S sh', resources: shown(shading('60 20 120 60')) },
    {
      case: 'sh under a matrix that skews its lines of one colour',
      content: 'q 1.5 0.4 -0.7 0.8 40 10 cm 10 10 60 40 re W n /S sh Q',
      resources: shown(shading('20 10 60 40')),
    },
    { case: 'a path of one subpath', content: filled('30 20 m 160 30 l 100 90 l h f'), resources: pattern(shading('60 20 120 60')) },
    { case: 'a path with a hole', content: filled('20 20 120 60 re 50 30 40 40 re f*'), resources: pattern(shading('60 20 120 60')) },
    { case: 'a pattern matrix that skews', content: filled(`${BOX} f`), resources: pattern(shading('0 0 1 0'), '/Matrix[80 30 -20 60 40 10]') },
    { case: 'a radial shading', content: filled(`${BOX} f`), resources: pattern(shading('90 50 0 90 50 40', { type: 3 })) },
    {
      case: 'a radial shading turned and scaled',
      content: filled(`${BOX} f`),
      resources: pattern(shading('0 0 0 0 0 1', { type: 3 }), '/Matrix[20 20 -20 20 70 40]'),
    },
    { case: 'the BBox of an axial shading', content: '/S sh', resources: shown(shading('60 20 120 60', { more: `${EXTENDED}/BBox[40 10 150 70]` })) },
    {
      case: 'the BBox of a radial shading',
      content: filled(`${BOX} f`),
      resources: pattern(shading('90 50 0 90 50 40', { type: 3, more: `${EXTENDED}/BBox[60 30 150 90]` })),
    },
    { case: 'jumps and curves', content: filled(`${BOX} f`), resources: pattern(shading('20 0 180 0', { colours: STITCHED })) },
    { case: 'a part of the Domain', content: '/S sh', resources: shown(shading('20 0 180 0', { colours: STITCHED, more: `${EXTENDED}/Domain[0.2 0.7]` })) },
    {
      case: 'one function for each component',
      content: '/S sh',
      resources: shown(
        shading('20 0 180 0', {
          colours: `[${['0 1', '1 0', '0 0.5', '0.2 0'].map(ends => `<</FunctionType 2/Domain[0 1]/C0[${ends.split(' ')[0] ?? ''}]/C1[${ends.split(' ')[1] ?? ''}]/N 1>>`).join('')}]`,
        }),
      ),
    },
    {
      case: 'a component below 0 for half the ramp',
      content: '/S sh',
      resources: shown(shading('0 0 200 0', { colours: '<</FunctionType 2/Domain[0 1]/C0[0 0 0 -1]/C1[0 0 0 1]/N 1>>' })),
    },
    {
      case: 'a component outside its range on both sides of the middle of a part',
      content: '/S sh',
      resources: shown(shading('0 0 200 0', { colours: '<</FunctionType 2/Domain[0 1]/C0[0 0 0 -6.5]/C1[0 0 0 9.5]/N 1>>' })),
    },
    {
      case: 'circles hardly apart whose outer one alone extends far',
      content: '/S sh',
      resources: shown(shading('100 50 0 100.002 50 40', { type: 3 })),
    },
    {
      case: 'a Background a circle covers',
      content: filled(`${BOX} f`),
      resources: pattern(shading('100 50 0 100 50 120', { type: 3, more: '/Background[0 1 0 0]' })),
    },
    {
      case: 'a jump at the very end of a Domain that rounds below it',
      content: '/S sh',
      resources: shown(
        shading('0 0 100 0', {
          more: `${EXTENDED}/Domain[.05 .21]`,
          colours:
            '<</FunctionType 3/Domain[0 1]/Bounds[.21]/Encode[0 1 0 1]/Functions[<</FunctionType 2/Domain[0 1]/C0[0 0 0 0]/C1[0 0 0 0]/N 1>><</FunctionType 2/Domain[0 1]/C0[0 0 0 1]/C1[0 0 0 1]/N 1>>]>>',
        }),
      ),
    },
    { case: 'a Domain that runs backwards', content: '/S sh', resources: shown(shading('20 0 180 0', { more: `${EXTENDED}/Domain[1 0]` })) },
    {
      case: 'a Background the shading covers',
      content: filled(`${BOX} f`),
      resources: pattern(shading('0 0 200 0', { more: '/Extend[false false]/Background[0 1 0 0]' })),
    },
    { case: 'tints of a spot', content: filled(`${BOX} f`), resources: pattern(shading('20 0 180 0', { space: gold(), colours: TINTS })) },
    {
      case: 'an alpha constant',
      content: `0 0 0 1 k 0 0 100 100 re f /G gs ${filled(`${BOX} f`)}`,
      resources: `${pattern(shading('20 0 180 0'))}/ExtGState<</G<</ca 0.5>>>>`,
    },
    {
      case: 'a blend mode',
      content: `0 1 0 0 k 0 0 100 100 re f /G gs ${filled(`${BOX} f`)}`,
      resources: `${pattern(shading('20 0 180 0'))}/ExtGState<</G<</BM/Multiply>>>>`,
    },
    { case: 'a fill and a stroke after it', content: `0 0 0 1 K 6 w ${filled(`${BOX} f`)} ${BOX} S`, resources: pattern(shading('20 0 180 0')) },
  ])('draws $case as the source does, and the native copy reads back', ({ content, resources }) => {
    const source = sourcePdf(content, resources);
    const placed = convert(source);
    expect([placed.refused, placed.approximated]).toStrictEqual([[], []]);
    expect(gradientsIn(placed.item === undefined ? [] : [placed.item])).toHaveLength(1);
    const converted = write(placed);
    expect(differing(source, converted, 4)).toBe(0);
    expect(readIllustratorPdf(converted, {}).document.layers[0]?.items).toHaveLength(1);
  });

  // The renderer cuts a shading that does not extend at whole pixels, and a clip at parts of them, so the two differ along the ends alone.
  it.each<{ case: string; coords: string; type: number; more: string; edge: number }>([
    { case: 'an axial shading before its start', coords: '60 20 120 60', type: 2, more: '/Extend[false true]', edge: 100 },
    { case: 'an axial shading past both ends', coords: '60 20 120 60', type: 2, more: '', edge: 200 },
    { case: 'a radial shading past its circle', coords: '90 50 0 90 50 25', type: 3, more: '', edge: 200 },
  ])('leaves out what $case does not paint', ({ coords, type, more, edge }) => {
    const [source, extended] = [more, EXTENDED].map(entries => sourcePdf(filled(`${BOX} f`), pattern(shading(coords, { type, more: entries }))));
    if (source === undefined || extended === undefined) {
      throw new Error('both pages are built');
    }
    const placed = convert(source);
    expect(placed.refused).toStrictEqual([]);
    expect(differing(source, write(placed), 4)).toBeLessThan(edge);
    // Of the 9,600 pixels of the box, the extended shading paints others.
    expect(differing(source, write(convert(extended)), 4)).toBeGreaterThan(1000);
  });

  it('keeps a path of one subpath as the gradient-filled path itself, and clips a gradient to any other', () => {
    const [one, two] = [`${BOX} f`, `${BOX} 40 40 20 20 re f*`].map(path => convert(sourcePdf(filled(path), pattern(shading('20 0 180 0')))).item?.items[0]);
    expect(one?.kind).toBe('path');
    expect(two?.kind).toBe('clipGroup');
  });

  it('keeps a band of a sampled function no wider than its samples', () => {
    const samples = Array.from({ length: 513 }, (_, index) => (index === 257 ? 'ff' : '00')).join('');
    const table = { number: 5, body: streamBody('/FunctionType 0/Domain[0 1]/Range[0 1]/Size[513]/BitsPerSample 8/Filter/ASCIIHexDecode', `${samples}>`) };
    const { item } = convert(sourcePdf('/S sh', shown(shading('0 0 200 0', { space: gold(), colours: '5 0 R' })), [table]));
    const stops = gradientsIn(item === undefined ? [] : [item])[0]?.stops ?? [];
    expect(
      stops.map(({ offset, color }) => [Math.round(offset * 512), color.kind === 'spot' ? Math.round((color.tint ?? 1) * 1e6) / 1e6 : undefined]),
    ).toStrictEqual([
      [0, 0],
      [256, 0],
      [257, 1],
      [258, 0],
      [512, 0],
    ]);
  });

  it('shrinks a radial shading from its outer circle inward to the same gradient as one that grows', () => {
    const inward = '<</FunctionType 2/Domain[0 1]/C0[0 0.2 1 0.1]/C1[1 0 0 0]/N 1>>';
    const [grown, shrunk] = [shading('90 50 10 90 50 40', { type: 3 }), shading('90 50 40 90 50 10', { type: 3, colours: inward })].map(given => {
      const { item } = convert(sourcePdf('/S sh', shown(given)));
      return gradientsIn(item === undefined ? [] : [item])[0];
    });
    expect(grown?.shape).toStrictEqual({ kind: 'radial', center: [90, 50], radius: 40 });
    expect(grown?.stops.map(({ offset }) => offset)).toStrictEqual([0.25, 1]);
    expect(shrunk).toStrictEqual(grown);
  });

  it.each<{ case: string; space: string; colours: string; resources?: string; approximation: Approximation | undefined }>([
    { case: 'a four-component ICCBased space', space: '[/ICCBased 5 0 R]', colours: EVEN, approximation: 'icc-profile-dropped' },
    {
      case: 'DeviceCMYK under a DefaultCMYK',
      space: '/DeviceCMYK',
      colours: EVEN,
      resources: '/ColorSpace<</DefaultCMYK[/ICCBased 5 0 R]>>',
      approximation: 'icc-profile-dropped',
    },
    { case: 'a tint transform that is not linear', space: gold(CURVED_TINT), colours: TINTS, approximation: 'tint-transform-linearized' },
    { case: 'DeviceGray', space: '/DeviceGray', colours: TINTS, approximation: undefined },
  ])('counts the approximation of $case', ({ space, colours, resources = '', approximation }) => {
    const source = sourcePdf('/S sh', `${shown(shading('20 0 180 0', { space, colours }))}${resources}`, [{ number: 5, body: streamBody('/N 4', '') }]);
    expect(convert(source).approximated).toStrictEqual(approximation === undefined ? [] : [{ approximation, count: 1 }]);
  });

  it('paints nothing where the shading does not reach the path', () => {
    expect(convert(sourcePdf(filled(`${BOX} f`), pattern(shading('500 0 600 0', { more: '' }))))).toStrictEqual({
      item: undefined,
      refused: [],
      approximated: [],
    });
  });

  it.each<{ case: string; construct: RefusedConstruct; content?: string; resources: string; count?: number }>([
    { case: 'circles around two centres', construct: 'shading', resources: shown(shading('80 50 0 90 50 40', { type: 3 })) },
    {
      case: 'circles a matrix makes ellipses',
      construct: 'shading',
      content: filled(`${BOX} f`),
      resources: pattern(shading('0 0 0 0 0 1', { type: 3 }), '/Matrix[60 0 0 20 90 50]'),
    },
    { case: 'a hole inside the inner circle', construct: 'shading', resources: shown(shading('90 50 10 90 50 40', { type: 3, more: '/Extend[false true]' })) },
    { case: 'ends at one point', construct: 'shading', resources: shown(shading('20 0 20 0')) },
    {
      case: 'a Background the shading leaves in view',
      construct: 'shading',
      content: filled(`${BOX} f`),
      resources: pattern(shading('60 0 120 0', { more: '/Background[0 0 0 0.5]' })),
    },
    { case: 'a function-based shading', construct: 'shading', resources: shown(shading('0 0 1 1', { type: 1 })) },
    { case: 'a function of too few outputs', construct: 'shading', resources: shown(shading('20 0 180 0', { colours: TINTS })) },
    { case: 'a stroke', construct: 'shading', content: `/Pattern CS /P SCN 9 w ${BOX} S`, resources: pattern(shading('20 0 180 0')) },
    {
      case: 'RGB',
      construct: 'color-space',
      resources: shown(shading('20 0 180 0', { space: '/DeviceRGB', colours: '<</FunctionType 2/Domain[0 1]/C0[1 0 0]/C1[0 0 1]/N 1>>' })),
    },
    {
      case: 'an overprinting fill',
      construct: 'overprint-mode',
      content: `/G gs ${filled(`${BOX} f`)}`,
      resources: `${pattern(shading('20 0 180 0'))}/ExtGState<</G<</op true/OPM 1>>>>`,
    },
    {
      case: 'a fill the stroke of its operator knocks out',
      construct: 'knockout',
      content: `0 0 0 1 K 6 w /G gs ${filled(`${BOX} B`)}`,
      resources: `${pattern(shading('20 0 180 0'))}/ExtGState<</G<</CA 0.5/ca 0.5>>>>`,
      count: 2,
    },
    // Neither circle holds the other, so the extended shading is a cone.
    { case: 'circles hardly apart whose radii hardly differ', construct: 'shading', resources: shown(shading('100 50 10 100.008 50 10.004', { type: 3 })) },
    { case: 'a radius past the numbers of the native copy', construct: 'shading', resources: shown(shading('100 50 0 100 50 1000000000000000', { type: 3 })) },
    {
      case: 'a pattern with an alpha constant of its own',
      construct: 'shading',
      content: filled(`${BOX} f`),
      resources: pattern(shading('20 0 180 0'), '/ExtGState<</ca 0.25>>'),
    },
    {
      case: 'a spot of the name of the registration swatch',
      construct: 'spot-name',
      resources: shown(shading('20 0 180 0', { space: gold().replace('/Gold', '/#5BRegistration#5D'), colours: TINTS })),
    },
    {
      case: 'a circle a matrix without area flattens',
      construct: 'shading',
      content: '1 0 0 0 0 50 cm /S sh',
      resources: shown(shading('100 50 0 100 50 .02', { type: 3 })),
    },
    {
      case: 'a later subfunction of too few outputs',
      construct: 'shading',
      resources: shown(shading('20 0 180 0', { colours: `<</FunctionType 3/Domain[0 1]/Bounds[0.5]/Encode[0 1 0 1]/Functions[${EVEN}${TINTS}]>>` })),
    },
    {
      case: 'stitching intervals that name one long table and reach none of its samples',
      construct: 'shading',
      resources: shown(
        shading('20 0 180 0', {
          space: gold(),
          colours: `<</FunctionType 3/Domain[0 1]/Bounds[${Array.from({ length: 63 }, (_, index) => String((index + 1) / 64)).join(' ')}]/Encode[${'0 0 '.repeat(64)}]/Functions[${'5 0 R '.repeat(64)}]>>`,
        }),
      ),
    },
    // Rounded to five digits the ramp loses its slope, which would turn its lines of one colour by 0.02 degrees.
    { case: 'a slanted ramp too short for the digits the page writes', construct: 'shading', resources: shown(shading('100 50 100.011 50.000004')) },
    {
      case: 'a centre with more digits than a writer takes',
      construct: 'off-canvas',
      resources: shown(shading('1000000000000000.0 0 0 1000000000000000.0 0 10', { type: 3 })),
    },
    {
      case: 'a path with more digits than a writer takes',
      construct: 'off-canvas',
      content: filled('1000000000000000 0 100 100 re f'),
      resources: pattern(shading('20 0 180 0')),
    },
    { case: 'an axis longer than the canvas', construct: 'off-canvas', resources: shown(shading('-20000 0 20000 0')) },
  ])('refuses $case as $construct', ({ construct, content = '/S sh', resources, count = 1 }) => {
    const table = { number: 5, body: streamBody('/FunctionType 0/Domain[0 1]/Range[0 1]/Size[32768]/BitsPerSample 1/Encode[0 1]', '\0'.repeat(4096)) };
    expect(convert(sourcePdf(content, resources, [table]))).toStrictEqual({ item: undefined, refused: [{ construct, count }], approximated: [] });
  });

  it('refuses what a translucent gradient paints on a page whose own group is a knockout one', () => {
    const source = sourcePdf(`/G gs ${filled(`${BOX} f`)}`, `${pattern(shading('20 0 180 0'))}/ExtGState<</G<</ca 0.25>>>>`);
    const knockout = new TextEncoder().encode(new TextDecoder('latin1').decode(source).replace('/CS/DeviceCMYK>>', '/K true         >>'));
    expect(convert(knockout).refused).toStrictEqual([{ construct: 'knockout', count: 1 }]);
  });

  it('keeps an opaque overprinting stroke of the operator that fills with a gradient', () => {
    const source = sourcePdf(`/G gs 1 0 0 0 K 10 w ${filled(`${BOX} B`)}`, `${pattern(shading('20 0 180 0'))}/ExtGState<</G<</OP true/op false/OPM 1>>>>`);
    const { item, refused } = convert(source);
    expect(refused).toStrictEqual([]);
    expect(item?.items.map(child => child.kind === 'path' && child.stroke?.overprint)).toStrictEqual([undefined, true]);
  });

  it('judges a tint transform at the tints of the stops, not at the nearest 8-bit level', () => {
    // Full black below 0.501, and linear from there, where level 128 of 255 lies.
    const jump =
      '<</FunctionType 3/Domain[0 1]/Bounds[0.501]/Encode[0 1 0.501 1]/Functions[<</FunctionType 2/Domain[0 1]/C0[0 0 0 1]/C1[0 0 0 1]/N 1>><</FunctionType 2/Domain[0 1]/C0[0 0 0 0]/C1[0 0 0 1]/N 1>>]>>';
    const constant = '<</FunctionType 2/Domain[0 1]/C0[0.5]/C1[0.5]/N 1>>';
    // Full black from 0.499 to 0.501 alone, which no level and neither stop lies in.
    const band =
      '<</FunctionType 3/Domain[0 1]/Bounds[0.499 0.501]/Encode[0 0.499 0 1 0.501 1]/Functions[<</FunctionType 2/Domain[0 1]/C0[0 0 0 0]/C1[0 0 0 1]/N 1>><</FunctionType 2/Domain[0 1]/C0[0 0 0 1]/C1[0 0 0 1]/N 1>><</FunctionType 2/Domain[0 1]/C0[0 0 0 0]/C1[0 0 0 1]/N 1>>]>>';
    const across = '<</FunctionType 2/Domain[0 1]/C0[0.4985]/C1[0.5015]/N 1>>';
    for (const [space, colours] of [
      [gold(jump), constant],
      [gold(band), across],
    ] as const) {
      expect(convert(sourcePdf('/S sh', shown(shading('20 0 180 0', { space, colours })))).approximated).toStrictEqual([
        { approximation: 'tint-transform-linearized', count: 1 },
      ]);
    }
  });

  it('places a ramp or a path that reaches the edge of the canvas inside it', () => {
    const placements = [
      { coords: '0 0 8190 8190', left: 0, type: 2 },
      { coords: '-1000 -950 8000 8050', left: 0, type: 2 },
      { coords: '0 0 200 0', left: 7992, type: 2 },
      { coords: '100 50 0 100 50 40', left: 7992, type: 3 },
    ].map(({ coords, left, type }) => {
      const clip: PathGeometry = {
        subpaths: [
          {
            start: [left, 0],
            segments: [
              { kind: 'line', to: [left + WIDTH, 0] },
              { kind: 'line', to: [left + WIDTH, HEIGHT] },
              { kind: 'line', to: [left, HEIGHT] },
            ],
          },
        ],
      };
      const [placed] = convertPageToItems(loadDocument(sourcePdf('/S sh', shown(shading(coords, { type })))), 0, {
        placements: [{ matrix: [1, 0, 0, 1, left, 0], clip }],
      }).placements;
      return placed;
    });
    expect(placements.map(placed => [placed?.refused, placed === undefined ? undefined : write(placed).length > 0])).toStrictEqual(
      placements.map(() => [[], true]),
    );
  });

  it('bounds the evaluation of a shading by maxTintEvaluationBytes', () => {
    const document = loadDocument(sourcePdf('/S sh', shown(shading('20 0 180 0'))));
    expect(() => convertPageToItems(document, 0, { placements: [{ matrix: [1, 0, 0, 1, 0, 0], clip: PAGE }], maxTintEvaluationBytes: 300 })).toThrow(
      expect.objectContaining({ illustratorReason: 'max-tint-evaluation-bytes' }),
    );
  });
});
