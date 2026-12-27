import type { Gradient, IllustratorDocument, Item, Layer, LinearGradient, PathItem, SpotColor, Subpath } from '../model/illustratorDocument.ts';

import { ValidationError, createImagePlaneEncoder, pdfDate } from '@pdfwright/core';
import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { comparison } from '../../../core/src/testing/byteComparison.ts';
import { readNative } from '../read/readNative.ts';
import { normalizeModel } from '../testing/normalizeModel.ts';

import { nameBasedUuid } from './nameBasedUuid.ts';
import { writeNative } from './writeNative.ts';

const artboardUuid = (bytes: Uint8Array): string | undefined =>
  /%_\(([0-9a-f-]{36})\) \/String \(ArtboardUUID\) ,\r/u.exec(new TextDecoder().decode(bytes))?.[1];
// Searches the bytes rather than decoded text, because multi-byte layer names would shift string offsets.
const indexOf = (bytes: Uint8Array, marker: string): number => {
  const needle = new TextEncoder().encode(marker);
  for (let start = 0; start + needle.length <= bytes.length; start++) {
    if (needle.every((byte, index) => bytes[start + index] === byte)) {
      return start;
    }
  }
  return -1;
};

const date = pdfDate({ year: 2026, month: 9, day: 28, hour: 12, minute: 34, second: 0, offset: 'Z' });
const path: PathItem = {
  kind: 'path',
  geometry: {
    subpaths: [
      {
        start: [1, 2],
        segments: [
          { kind: 'line', to: [11, 2] },
          { kind: 'line', to: [11, 12] },
          { kind: 'line', to: [1, 12] },
        ],
      },
    ],
  },
  fill: { paint: { kind: 'process', cmyk: [0, 0, 1, 0] } },
};
const hiddenLayer: Layer = { name: '非表示', visible: false, items: [path] };
const baseLayer: Layer = { name: 'Base 30%', opacity: 0.3, items: [{ kind: 'group', opacity: 0.5, isolated: true, items: [path] }] };
const document: IllustratorDocument = {
  artboards: [{ width: 100, height: 70 }],
  layers: [hiddenLayer, baseLayer],
  lastModified: date,
};

const xmlIdentifiers = (bytes: Uint8Array): Array<string> =>
  [...new TextDecoder().decode(bytes).matchAll(/%_\/XMLUID : \((.*?)\) ; \(AI10_ArtUID\) ,\r/gu)].map(match => match[1] ?? '');
const namedLayers = (names: ReadonlyArray<string>): IllustratorDocument => ({ ...document, layers: names.map(name => ({ name, items: [] })) });

describe('layer XML identifiers', () => {
  it('writes the escaped name of each layer whose escaped name no other layer shares', () => {
    expect(xmlIdentifiers(writeNative(namedLayers(['Base 30%', 'Die (outer)', 'A_B'])).bytes)).toStrictEqual([
      'Base_30_x25_',
      'Die__x28_outer_x29_',
      'A_x5f_B',
    ]);
  });

  it.each([
    { case: 'two identical names', names: ['A%', 'A%'], expected: ['A_x25_', 'A_x25__1_'] },
    // A percent sign and the space-delimited text of its escape both escape to A_x25_.
    { case: 'two names whose escaped names agree', names: ['A%', 'A x25 '], expected: ['A_x25_', 'A_x25__1_'] },
    { case: 'the same two names in the other order', names: ['A x25 ', 'A%'], expected: ['A_x25_', 'A_x25__1_'] },
    // The third name escapes to A_x25__1_, the identifier the first suffix would give, so the second layer takes the next number.
    { case: 'a suffix that another layer escapes to', names: ['A%', 'A x25 ', 'A x25  1 '], expected: ['A_x25_', 'A_x25__2_', 'A_x25__1_'] },
    {
      case: 'four names whose escaped names agree',
      names: ['A%%', 'A x25 %', 'A% x25 ', 'A x25  x25 '],
      expected: ['A_x25__x25_', 'A_x25__x25__1_', 'A_x25__x25__2_', 'A_x25__x25__3_'],
    },
  ])('numbers the later layers of $case', ({ names, expected }) => {
    const { bytes } = writeNative(namedLayers(names));
    expect(xmlIdentifiers(bytes)).toStrictEqual(expected);
    expect(readNative(bytes, date).document.layers.map(layer => layer.name)).toStrictEqual(names);
  });
});

describe('native data assembly', () => {
  it('writes the metadata prefix, setup, layer order and transparency trailers', () => {
    const result = writeNative(document);
    const text = new TextDecoder().decode(result.bytes);
    expect(new TextDecoder().decode(result.bytes.slice(0, result.metaDataLength))).toMatch(/%%EndComments\r$/u);
    expect(text).toContain('%%BeginProlog\r%%EndProlog\r%%BeginSetup\r%AI5_BeginPalette\r');
    expect(text.indexOf('(非表示) Ln')).toBeLessThan(text.indexOf('(Base 30%) Ln'));
    expect(text).toContain('0 1 1 1 0 0 0 0 79 128 255 0 50 0 Lb\r(非表示) Ln\r');
    expect(text).toContain('U\r0 0.5 1 0 0 Xy\r0 0 Xd\r6 () XW\r0 0.3 0 2 0 Xy\r0 0 Xd\r7 () XW\r');
  });

  it('writes the active artboard index immediately after the artboard array', () => {
    const text = new TextDecoder().decode(writeNative(document).bytes);
    expect(text).toContain('%_; (ArtboardArray) ,\r%_0 /Int (CropAreaActive) ,\r');
  });

  it('writes locked and hidden layer state independently', () => {
    const locked = {
      ...document,
      layers: [
        { ...hiddenLayer, locked: true },
        { ...baseLayer, locked: true, visible: false },
      ],
    };
    const text = new TextDecoder().decode(writeNative(locked).bytes);
    expect(text).toContain('%AI5_OpenViewLayers: 22\r');
    expect(text).toContain('0 1 0 1 0 0 0 0 79 128 255 0 50 0 Lb\r');
    expect(text).toContain('1 A\r1 Xw\r0 A\r0 Xw\r');
  });

  it('writes a layer marked as printing as it writes one with no printing field', () => {
    const marked = { ...document, layers: document.layers.map(layer => ({ ...layer, printable: true })) };
    expect(writeNative(marked).bytes).toStrictEqual(writeNative(document).bytes);
  });

  it('places item lock state before a path and resets it for the next item', () => {
    const locked = { ...document, layers: [{ name: 'Objects', items: [{ ...path, locked: true }, path] }] };
    const text = new TextDecoder().decode(writeNative(locked).bytes);
    expect(text).toContain('0 A\r0 Xw\r1 A\r4 As\r');
    expect(text).toMatch(/f\r0 A\r4 As\r/u);
  });

  it.each([
    ['artboard-bottom-left', -904, 509],
    ['artboard-top-left', -904, 439],
  ] as const)('centres OpenToView on the artboard with the %s origin', (nativeOrigin, left, top) => {
    const text = new TextDecoder().decode(writeNative(document, { nativeOrigin }).bytes);
    const prefix = `${String(left)} ${String(top)} 1`;
    const block = `%AI17_Begin_Content_if_version_gt:24 4\r%AI10_OpenToVie: ${prefix} 0 0 0 1908 1024 26 0 0 1926 50 0 0 0 1 1 0 1 1 0 1\r%AI17_Alternate_Content\r%AI9_OpenToView: ${prefix} 1908 1024 26 0 0 1926 50 0 0 0 1 1 0 1 1 0 1\r%AI17_End_Versioned_Content\r`;
    const layerLine = '%AI5_OpenViewLayers: 76\r';
    const emptyTwin = '%AI17_Begin_Content_if_version_gt:24 4\r%AI17_Alternate_Content\r%AI17_End_Versioned_Content\r';
    expect(text).toContain(`${block}${layerLine}${emptyTwin}`);
  });

  it('is deterministic and changes its artboard UUID with layer content', () => {
    const first = writeNative(document);
    const second = writeNative(document);
    expect(first.bytes).toStrictEqual(second.bytes);
    const changed = writeNative({ ...document, layers: [{ ...hiddenLayer, name: 'Hidden' }, baseLayer] });
    const uuid = artboardUuid(first.bytes);
    expect(uuid).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-3[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u);
    expect(artboardUuid(second.bytes)).toBe(uuid);
    expect(artboardUuid(changed.bytes)).not.toBe(uuid);
  });

  it('derives the artboard UUID from the layer bytes between the setup and the page trailer', () => {
    const { bytes } = writeNative(document);
    const setupEnd = indexOf(bytes, '%%EndSetup\r') + '%%EndSetup\r'.length;
    const layers = bytes.slice(setupEnd, indexOf(bytes, '%%PageTrailer\r'));
    expect(new TextDecoder().decode(layers)).toMatch(/^%AI5_BeginLayer\r[^]*%AI5_EndLayer--\r$/u);
    expect(artboardUuid(bytes)).toBe(nameBasedUuid('artboard', layers));
  });

  it('derives each artboard’s identifier from the layer bytes as written, raster planes included', () => {
    const encoder = createImagePlaneEncoder({ width: 3, height: 1, components: 1 });
    encoder.push(Uint8Array.of(0, 40, 200));
    const raster: Item = {
      kind: 'raster',
      width: 3,
      height: 1,
      bounds: { x: 0, y: 0, width: 3, height: 1 },
      // A process raster is stored as 255 less each ink amount, so the bytes written are not the plane's samples.
      color: { space: 'process', swatch: { name: 'Black plate', cmyk: [0, 0, 0, 1] }, samples: encoder.finish() },
      alpha: Uint8Array.of(255, 128, 1),
    };
    const { bytes } = writeNative({
      ...document,
      artboards: [
        { width: 100, height: 70 },
        { x: 120, width: 100, height: 70 },
      ],
      layers: [{ name: 'Art', items: [raster] }],
    });
    const setupEnd = indexOf(bytes, '%%EndSetup\r') + '%%EndSetup\r'.length;
    const layers = bytes.slice(setupEnd, indexOf(bytes, '%%PageTrailer\r'));
    expect(indexOf(layers, 'XI\n')).toBeGreaterThan(0);
    const identifiers = [...new TextDecoder('latin1').decode(bytes).matchAll(/%_\(([0-9a-f-]{36})\) \/String \(ArtboardUUID\) ,\r/gu)].map(match => match[1]);
    expect(identifiers).toStrictEqual([nameBasedUuid('artboard', layers), nameBasedUuid('artboard', layers, '1')]);
  });

  it('ends with the page trailer after the last layer', () => {
    expect(new TextDecoder().decode(writeNative(document).bytes)).toMatch(
      /%AI5_EndLayer--\r%%PageTrailer\rgsave annotatepage grestore showpage\r%%Trailer\r%%EOF\r$/u,
    );
  });

  it('validates the document before writing it', () => {
    expect(() => writeNative({ ...document, artboards: [{ width: 0, height: 70 }] })).toThrow(ValidationError);
  });

  it('moves native coordinates to the artboard’s top-left origin', () => {
    const text = new TextDecoder().decode(writeNative(document, { nativeOrigin: 'artboard-top-left' }).bytes);
    expect(text).toContain('1 -68 m\r');
    expect(text).toContain('%_0 0 /RealPointRelToROrigin\r');
  });
});

describe('properties', () => {
  const spots: ReadonlyArray<SpotColor> = [
    { name: 'White', alternate: { space: 'cmyk', components: [0.2, 0, 0, 0] } },
    { name: 'Cut', alternate: { space: 'cmyk', components: [0, 1, 0, 0] } },
  ];
  const coordinate = fc.integer({ min: 0, max: 60 });
  const paint = fc.oneof(
    fc.record({
      kind: fc.constant('process'),
      cmyk: fc.tuple(fc.constantFrom(0, 0.5, 1), fc.constantFrom(0, 1), fc.constantFrom(0, 1), fc.constantFrom(0, 1)),
    }),
    fc.record({ kind: fc.constant('spot'), spot: fc.constantFrom(...spots), tint: fc.constantFrom(0.25, 1) }),
  );
  const subpath = fc.tuple(coordinate, coordinate, fc.integer({ min: 1, max: 30 }), fc.integer({ min: 1, max: 30 })).map(([x, y, width, height]): Subpath => ({
    start: [x, y],
    segments: [
      { kind: 'line', to: [x + width, y] },
      { kind: 'curve', control1: [x + width, y + height], control2: [x, y + height], to: [x, y + height], anchor: 'smooth' },
    ],
  }));
  const geometry = fc.record({
    subpaths: fc.array(subpath, { minLength: 1, maxLength: 2 }),
    fillRule: fc.constantFrom('nonzero' as const, 'evenodd' as const),
  });
  const pathItem = fc.record({ kind: fc.constant('path'), locked: fc.boolean(), geometry, fill: fc.record({ paint, overprint: fc.boolean() }) });
  const item: fc.Arbitrary<Item> = fc.letrec<{ item: Item }>(tie => ({
    item: fc.oneof(
      { depthSize: 'small' },
      pathItem,
      fc.record({
        kind: fc.constant('group'),
        opacity: fc.constantFrom(0.5, 1),
        isolated: fc.boolean(),
        blendMode: fc.constantFrom('Normal' as const, 'Multiply' as const, 'Luminosity' as const),
        items: fc.array(tie('item'), { minLength: 1, maxLength: 2 }),
      }),
      fc.record({ kind: fc.constant('clipGroup'), clip: geometry, items: fc.array(tie('item'), { minLength: 1, maxLength: 2 }) }),
    ),
  })).item;
  const model = fc
    .array(
      fc.record({
        visible: fc.boolean(),
        locked: fc.boolean(),
        printable: fc.boolean(),
        opacity: fc.constantFrom(0.3, 1),
        items: fc.array(item, { maxLength: 3 }),
      }),
      {
        minLength: 1,
        maxLength: 3,
      },
    )
    .map((layers): IllustratorDocument => ({ ...document, layers: layers.map((layer, index): Layer => ({ ...layer, name: `Layer ${String(index + 1)}` })) }));

  it('writes the same bytes again after reading its own output', async () => {
    await fc.assert(
      fc.property(model, original => {
        const first = writeNative(original).bytes;
        expect(comparison(writeNative(readNative(first, date).document).bytes, first)).toStrictEqual([first.byteLength, -1]);
      }),
    );
  });
});

const gold: SpotColor = { name: 'Gold', alternate: { space: 'cmyk', components: [0, 0.3, 0.9, 0.1] } };
const sky: SpotColor = { name: 'Sky', alternate: { space: 'rgb', components: [0.2, 0.6, 1], nativeCmyk: [0.8, 0.3, 0, 0] } };
// Zeta is used first and Alpha second, so their name order is the reverse of their paint order. Zeta's midpoint is on its first stop, Alpha's are asymmetric, and Gold's tint 0.3 is written as 0.7.
const zeta: LinearGradient = {
  shape: { kind: 'linear', start: [2, 3], end: [10, 3] },
  stops: [
    { offset: 0, midpoint: 0.35, color: { kind: 'process', cmyk: [1, 0, 0, 0] } },
    { offset: 1, color: { kind: 'process', cmyk: [0, 0, 0, 1] } },
  ],
  name: 'Zeta',
};
const alpha: LinearGradient = {
  shape: { kind: 'linear', start: [2, 3], end: [10, 11] },
  stops: [
    { offset: 0, midpoint: 0.2, color: { kind: 'process', cmyk: [0, 1, 0, 0] } },
    { offset: 0.3, midpoint: 0.8, color: { kind: 'spot', spot: gold, tint: 0.3 } },
    { offset: 1, color: { kind: 'spot', spot: sky } },
  ],
  name: 'Alpha',
};
const shaded = (gradient: Gradient): PathItem => ({ kind: 'path', geometry: path.geometry, fill: { paint: { kind: 'gradient', gradient } } });
const shadedDocument: IllustratorDocument = {
  ...document,
  layers: [
    // The same definition at another ramp is written once.
    { name: 'Hidden', visible: false, items: [shaded(zeta), shaded({ ...zeta, shape: { kind: 'linear', start: [2, 3], end: [2, 11] } })] },
    { name: 'Shown', items: [shaded(alpha)] },
  ],
};
const text = (bytes: Uint8Array): string => new TextDecoder().decode(bytes);
const between = (value: string, from: string, to: string): string => value.slice(value.indexOf(from), value.indexOf(to));

// Two process stops at the ends of the ramp, with the default midpoint.
const twoStops = (first: readonly [number, number, number, number], last: readonly [number, number, number, number]): LinearGradient['stops'] => [
  { offset: 0, color: { kind: 'process', cmyk: first } },
  { offset: 1, color: { kind: 'process', cmyk: last } },
];
const blue = twoStops([1, 0, 0, 0], [0, 0, 1, 0]);
const grey = twoStops([0, 0, 0, 0.4], [0, 1, 0, 0]);
const unnamed = (stops: LinearGradient['stops']): PathItem => shaded({ shape: zeta.shape, stops });

describe('gradient definitions', () => {
  it('names radial and linear definitions separately and writes radial stops from the centre out', () => {
    const radial = { shape: { kind: 'radial', center: [6, 7], radius: 3 }, stops: zeta.stops } as const;
    const model = { ...document, gradientName: 'Ramp', layers: [{ name: 'Art', items: [shaded(radial), unnamed(radial.stops)] }] };
    const lines = text(writeNative(model).bytes);
    expect(between(lines, '(Ramp) 1 2 Bd', '%AI5_EndGradient')).toBe(
      '(Ramp) 1 2 Bd\r[\r1 0 0 0 1 1 6 35 0 %_BS\r%_1 0 0 0 1 1 6 35 0 Bs\r0 0 0 1 1 1 6 50 100 %_BS\r%_0 0 0 1 1 1 6 50 100 Bs\rBD\r',
    );
    expect(lines).toContain('(Ramp 2) 0 2 Bd\r');
    expect(lines).toContain('Bb\r0 0 0 0 Bh\r1 (Ramp) 0 0 0 0.6 1 0 0 1 0 0 1 Bg\r3 0 0 -3 6 7 Bm\rf\r0 BB\r');
  });

  it('writes each definition once in name order, its stops from the end of the ramp back with a commented twin each', () => {
    expect(between(text(writeNative(shadedDocument).bytes), '%%BeginSetup', '%AI5_BeginPalette')).toBe(
      [
        '%%BeginSetup',
        '2 Bn',
        '%AI5_BeginGradient: (Alpha)',
        '(Alpha) 0 3 Bd',
        '[',
        '0.8 0.3 0 0 (Sky) 0 3 1 6 50 100 %_BS',
        '%_0.8 0.3 0 0 0.2 0.6 1 (Sky) 0 1 4 1 6 50 100 Bs',
        '0 0.3 0.9 0.1 (Gold) 0.7 3 1 6 80 30 %_BS',
        '%_0 0.3 0.9 0.1 (Gold) 0.7 3 1 6 80 30 Bs',
        '0 1 0 0 1 1 6 20 0 %_BS',
        '%_0 1 0 0 1 1 6 20 0 Bs',
        'BD',
        '%AI5_EndGradient',
        '%AI5_BeginGradient: (Zeta)',
        '(Zeta) 0 2 Bd',
        '[',
        '0 0 0 1 1 1 6 50 100 %_BS',
        '%_0 0 0 1 1 1 6 50 100 Bs',
        '1 0 0 0 1 1 6 35 0 %_BS',
        '%_1 0 0 0 1 1 6 35 0 Bs',
        'BD',
        '%AI5_EndGradient',
        '',
      ].join('\r'),
    );
  });

  it('lists stop spots as the document spots and the process plates of stops on shown layers alone', () => {
    const written = text(writeNative(shadedDocument).bytes);
    expect(written).toContain('\r%%DocumentProcessColors: Magenta\r');
    expect(written).toContain('\r%%DocumentCustomColors: (Gold)\r%%+ (Sky)\r%%CMYKCustomColor: 0 0.3 0.9 0.1 (Gold)\r%%RGBCustomColor: 0.2 0.6 1 (Sky)\r');
    expect(between(written, '%AI5_BeginPalette', '%AI5_EndPalette')).toBe(
      '%AI5_BeginPalette\r0 0 Pb\r0 0.3 0.9 0.1 (Gold) 0 x\r(Gold)\rPc\r0.8 0.3 0 0 0.2 0.6 1 (Sky) 0 1 Xx\r(Sky)\rPc\rPB\r',
    );
    const shown = text(writeNative({ ...shadedDocument, layers: shadedDocument.layers.map(layer => ({ ...layer, visible: true })) }).bytes);
    expect(shown).toContain('\r%%DocumentProcessColors: Cyan Magenta Black\r');
  });

  // Given names take the first two default names, so the counter skips both, and an unnamed stop list used twice is written once under one name.
  it('names each distinct unnamed stop list with the next default name that no gradient is given', () => {
    const model: IllustratorDocument = {
      ...document,
      layers: [
        {
          name: 'Shown',
          items: [
            shaded({ ...zeta, name: 'Unnamed gradient' }),
            unnamed(blue),
            unnamed(grey),
            unnamed(blue),
            shaded({ shape: zeta.shape, stops: twoStops([0, 1, 1, 0], [0, 0, 0, 0.7]), name: 'Unnamed gradient 2' }),
          ],
        },
      ],
    };
    const written = text(writeNative(model).bytes);
    expect(between(written, '%%BeginSetup', '%AI5_BeginPalette')).toBe(
      [
        '%%BeginSetup',
        '4 Bn',
        '%AI5_BeginGradient: (Unnamed gradient)',
        '(Unnamed gradient) 0 2 Bd',
        '[',
        '0 0 0 1 1 1 6 50 100 %_BS',
        '%_0 0 0 1 1 1 6 50 100 Bs',
        '1 0 0 0 1 1 6 35 0 %_BS',
        '%_1 0 0 0 1 1 6 35 0 Bs',
        'BD',
        '%AI5_EndGradient',
        '%AI5_BeginGradient: (Unnamed gradient 2)',
        '(Unnamed gradient 2) 0 2 Bd',
        '[',
        '0 0 0 0.7 1 1 6 50 100 %_BS',
        '%_0 0 0 0.7 1 1 6 50 100 Bs',
        '0 1 1 0 1 1 6 50 0 %_BS',
        '%_0 1 1 0 1 1 6 50 0 Bs',
        'BD',
        '%AI5_EndGradient',
        '%AI5_BeginGradient: (Unnamed gradient 3)',
        '(Unnamed gradient 3) 0 2 Bd',
        '[',
        '0 0 1 0 1 1 6 50 100 %_BS',
        '%_0 0 1 0 1 1 6 50 100 Bs',
        '1 0 0 0 1 1 6 50 0 %_BS',
        '%_1 0 0 0 1 1 6 50 0 Bs',
        'BD',
        '%AI5_EndGradient',
        '%AI5_BeginGradient: (Unnamed gradient 4)',
        '(Unnamed gradient 4) 0 2 Bd',
        '[',
        '0 1 0 0 1 1 6 50 100 %_BS',
        '%_0 1 0 0 1 1 6 50 100 Bs',
        '0 0 0 0.4 1 1 6 50 0 %_BS',
        '%_0 0 0 0.4 1 1 6 50 0 Bs',
        'BD',
        '%AI5_EndGradient',
        '',
      ].join('\r'),
    );
    expect(Array.from(written.matchAll(/^1 \((.*)\) \S+ 0 \S+ \S+ 1 0 0 1 0 0 1 Bg$/gmu), ([, name]) => name)).toStrictEqual([
      'Unnamed gradient',
      'Unnamed gradient 3',
      'Unnamed gradient 4',
      'Unnamed gradient 3',
      'Unnamed gradient 2',
    ]);
    expect(readNative(writeNative(model).bytes, date).document).toStrictEqual(normalizeModel(model));
  });

  it('writes nothing for gradients in a document without one', () => {
    expect(between(text(writeNative(document).bytes), '%%BeginSetup', '%AI5_BeginPalette')).toBe('%%BeginSetup\r');
  });
});
