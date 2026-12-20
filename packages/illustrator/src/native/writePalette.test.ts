import type { IllustratorDocument, ProcessSwatch, SpotColor } from '../model/illustratorDocument.ts';

import { pdfDate } from '@pdfwright/core';
import { describe, expect, it } from 'vitest';

import { createNativeWriter } from './nativeWriter.ts';
import { writePalette } from './writePalette.ts';

const date = pdfDate({ year: 2026, month: 9, day: 28, hour: 0, minute: 0, second: 0, offset: 'Z' });
const spot = (name: string, cyan: number): SpotColor => ({ name, alternate: { space: 'cmyk', components: [cyan, 0, 0, 0] } });
const white = spot('White', 0.1);
const lowerCut = spot('cut', 0.2);
const fullwidth = spot('Ａ', 0.3);
const emoji = spot('😀', 0.4);
const cut = spot('Cut', 0.5);
const cutter = spot('Cutter', 0.6);

const documentWith = (spots: ReadonlyArray<SpotColor>): IllustratorDocument => ({
  artboards: [{ width: 100, height: 70 }],
  layers: [
    {
      name: 'Spots',
      items: spots.map((color, index) =>
        index % 2 === 0
          ? {
              kind: 'path',
              geometry: { subpaths: [{ start: [0, 0], segments: [{ kind: 'line', to: [10, 0] }] }] },
              fill: { paint: { kind: 'spot', spot: color } },
            }
          : {
              kind: 'raster',
              width: 1,
              height: 1,
              bounds: { x: 0, y: 0, width: 1, height: 1 },
              color: { space: 'spot', spot: color },
              alpha: new Uint8Array([255]),
            },
      ),
    },
  ],
  lastModified: date,
});

const swatch = (color: SpotColor): string => `${String(color.alternate.components[0])} 0 0 0 (${color.name}) 0 x\r(${color.name})\rPc\r`;
const palette = (spots: ReadonlyArray<SpotColor>): string => `%AI5_BeginPalette\r0 0 Pb\r${spots.map(swatch).join('')}PB\r%AI5_EndPalette\r`;

const render = (document: IllustratorDocument, spots?: ReadonlyArray<SpotColor>): string => {
  const writer = createNativeWriter();
  if (spots === undefined) {
    writePalette(writer, document);
  } else {
    writePalette(writer, document, { spots, swatches: [], registration: false });
  }
  return new TextDecoder().decode(writer.finish());
};

describe('native setup', () => {
  it('writes every spot swatch from paths and rasters in UTF-8 byte order', () => {
    // UTF-16 code-unit order would put 😀 (D83D) before Ａ (FF21), and locale order would put lowercase cut next to Cut.
    expect(render(documentWith([emoji, cutter, fullwidth, lowerCut, white, cut]))).toBe(palette([cut, cutter, white, lowerCut, fullwidth, emoji]));
  });

  it('writes an empty palette for a document without spots', () => {
    expect(render(documentWith([]))).toBe('%AI5_BeginPalette\r0 0 Pb\rPB\r%AI5_EndPalette\r');
  });

  it('writes the process swatches that rasters tint, in UTF-8 byte order, before the spots', () => {
    // The names sort the other way than the plates and the order given.
    const swatches: ReadonlyArray<ProcessSwatch> = [
      { name: 'Ａ', cmyk: [0, 0, 1, 0] },
      { name: 'b', cmyk: [0, 0, 0, 1] },
      { name: 'B', cmyk: [0, 1, 0, 0] },
    ];
    const document = documentWith([cut]);
    const tinted = swatches.map(swatch => ({
      kind: 'raster' as const,
      width: 1,
      height: 1,
      bounds: { x: 0, y: 0, width: 1, height: 1 },
      color: { space: 'process' as const, swatch, samples: Uint8Array.of(9) },
      alpha: Uint8Array.of(255),
    }));
    expect(render({ ...document, layers: [...document.layers, { name: 'Tints', items: tinted }] })).toBe(
      `%AI5_BeginPalette\r0 0 Pb\r0 1 0 0 (B) 0 0 Xk\r(B)\rPc\r0 0 0 1 (b) 0 0 Xk\r(b)\rPc\r0 0 1 0 (Ａ) 0 0 Xk\r(Ａ)\rPc\r${swatch(cut)}PB\r%AI5_EndPalette\r`,
    );
  });

  it('writes the spots it is given in place of the document’s', () => {
    expect(render(documentWith([white, cut]), [cutter])).toBe(palette([cutter]));
  });
});

const paletteOf = (document: IllustratorDocument): Uint8Array => {
  const writer = createNativeWriter();
  writePalette(writer, document);
  return writer.finish();
};

describe('palette of several artboards', () => {
  // The palette lists the document's spots, which no artboard owns, so a second artboard leaves it as the first alone gives it.
  it('writes the palette of a document with two artboards as of the first alone', () => {
    const one = documentWith([white]);
    const two = { ...one, artboards: [...one.artboards, { x: 150, y: 0, width: 50, height: 40 }] };
    expect(paletteOf(two)).toStrictEqual(paletteOf(one));
    expect(new TextDecoder().decode(paletteOf(two))).toContain('Pc');
  });
});

describe('registration swatch', () => {
  it('writes the registration swatch right after 0 0 Pb, before the process swatches and the spots', () => {
    const document = documentWith([cut]);
    const marks: IllustratorDocument = {
      ...document,
      registrationName: '[Passer]',
      layers: [
        ...document.layers,
        {
          name: 'Marks',
          items: [
            {
              kind: 'raster',
              width: 1,
              height: 1,
              bounds: { x: 0, y: 0, width: 1, height: 1 },
              color: { space: 'process', swatch: { name: 'K', cmyk: [0, 0, 0, 1] }, samples: Uint8Array.of(9) },
              alpha: Uint8Array.of(255),
            },
            {
              kind: 'path',
              geometry: { subpaths: [{ start: [0, 0], segments: [{ kind: 'line', to: [10, 0] }] }] },
              stroke: { paint: { kind: 'registration', tint: 0.3 }, width: 1 },
            },
          ],
        },
      ],
    };
    expect(render(marks)).toBe(
      `%AI5_BeginPalette\r0 0 Pb\r1 1 1 1 ([Passer]) 0 Xs\r([Passer])\rPc\r0 0 0 1 (K) 0 0 Xk\r(K)\rPc\r${swatch(cut)}PB\r%AI5_EndPalette\r`,
    );
  });

  it('writes no registration swatch for a document that paints none', () => {
    expect(render({ ...documentWith([cut]), registrationName: '[Passer]' })).toBe(palette([cut]));
  });
});
