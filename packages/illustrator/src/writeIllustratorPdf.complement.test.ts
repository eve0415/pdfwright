import type { IllustratorDocument, Item, ProcessSwatch, RasterItem, RasterSamples, SpotColor } from './model/illustratorDocument.ts';
import type { NativeCompatibility } from './native/nativeCompatibility.ts';
import type { ImagePlane } from '@pdfwright/core';
import type { FlateRunOptions } from '@pdfwright/core/codec';

import { contiguousStreamBytes, createImagePlaneEncoder, loadDocument, pdfDate } from '@pdfwright/core';
import { joinFlateRuns } from '@pdfwright/core/codec';
import { renderPage } from '@pdfwright/core/render';
import { describe, expect, it } from 'vitest';

import { prepareDocument } from './model/prepareDocument.ts';
import { createRasterPlaneStore } from './model/rasterPlanes.ts';
import { writeNativeRuns } from './native/writeNative.ts';
import { normalizeModel } from './testing/normalizeModel.ts';
import { readIllustratorPdf } from './testing/readIllustratorPdf.ts';
import { writeIllustratorPdf } from './writeIllustratorPdf.ts';

const date = pdfDate({ year: 2026, month: 12, day: 20, hour: 12, minute: 0, second: 0, offset: 'Z' });
const varnish: SpotColor = { name: 'Varnish', alternate: { space: 'cmyk', components: [0.1, 0.6, 0.2, 0] } };
const black: ProcessSwatch = { name: 'K', cmyk: [0, 0, 0, 1] };
// Ink amounts with no sample in common with their complements, so that a missed or doubled inversion matches neither, and an alpha plane that is neither.
const ink = Uint8Array.of(0, 3, 40, 200, 251, 130);
const complement = Uint8Array.of(255, 252, 215, 55, 4, 125);
const alpha = Uint8Array.of(255, 128, 7, 255, 60, 200);
const forms = ['pdf', 'illustrator-17'] as const satisfies ReadonlyArray<NativeCompatibility>;
const spaces = ['spot', 'process'] as const;

const planeOf = (values: Uint8Array, options?: FlateRunOptions): ImagePlane => {
  const encoder = createImagePlaneEncoder({ width: 3, height: 2, components: 1 }, options);
  encoder.push(values);
  return encoder.finish();
};
// A raster of 3 by 2 pixels on 3 by 2 points at `x`, so that a page rendered at 72 ppi draws one pixel for each sample, neither reduced nor enlarged.
const rasterOf = (
  space: 'spot' | 'process',
  samples: RasterSamples,
  samplesAre: 'ink' | 'complement',
  alphaSamples: RasterSamples = alpha,
  x = 0,
): RasterItem => ({
  kind: 'raster',
  width: 3,
  height: 2,
  bounds: { x, y: 0, width: 3, height: 2 },
  color: space === 'spot' ? { space, spot: varnish, samples, samplesAre } : { space, swatch: black, samples, samplesAre },
  alpha: alphaSamples,
});
const documentOf = (items: ReadonlyArray<Item>, width = 3): IllustratorDocument => ({
  artboards: [{ width, height: 2 }],
  layers: [{ name: 'Art', items }],
  lastModified: date,
});
// The decoder maps every byte to one character, so string offsets equal byte offsets.
const latin1 = (bytes: Uint8Array): string => new TextDecoder('latin1').decode(bytes);
// Each raster's placement kind and the colour bytes stored, in native order.
const rasters = (native: Uint8Array) =>
  Array.from(latin1(native).matchAll(/\(\) \d XG\r[^\r]*\r\[[^\]]*\] \d+ \d+ (\d) Xh\r[^\r]*\r%%BeginData: (\d+)\rXI\n/gu), match => {
    const start = match.index + match[0].length;
    return { kind: match[1], stored: native.slice(start, start + Number(match[2]) - 3) };
  });
// The page rendered at 72 ppi, where the rasters are drawn at 1:1: a reduced image averages samples before its decode applies, rounding half up, which complements do not mirror.
const pixels = (pdf: Uint8Array) => renderPage(loadDocument(pdf), 0, { size: { kind: 'resolution', pixelsPerInch: 72 } }).rgba;
// The artboard identifier the native copy of compatibility 17 gives a document of one process raster of six samples of 0.
const artboardIdentifier = (samplesAre: 'ink' | 'complement') =>
  /%_\(([0-9a-f-]{36})\) \/String \(ArtboardUUID\) ,\r/u.exec(
    latin1(
      readIllustratorPdf(writeIllustratorPdf(documentOf([rasterOf('process', new Uint8Array(6), samplesAre)]), { compatibility: 'illustrator-17' })).native,
    ),
  )?.[1];
const contains = (haystack: Uint8Array, needle: Uint8Array): boolean => latin1(haystack).includes(latin1(needle));

describe('one-component rasters of complement samples', () => {
  it.each(forms)('draws a raster without alpha opaque under %s', compatibility => {
    const opaque = rasterOf('process', planeOf(complement), 'complement', new Uint8Array(6).fill(255));
    const bare: RasterItem = { kind: 'raster', width: 3, height: 2, bounds: { x: 0, y: 0, width: 3, height: 2 }, color: opaque.color };
    const draw = (item: RasterItem) => pixels(writeIllustratorPdf(documentOf([item]), { compatibility }));
    expect(draw(bare)).toStrictEqual(draw(opaque));
  });

  // The form of the PDF stores a spot raster as kind 3 with the ink amounts, and every other one-component raster as kind 2 with 255 less each.
  it.each(forms.flatMap(compatibility => spaces.map(space => ({ compatibility, space }))))(
    'store what ink samples store, with their kind, and read back as the ink amounts, in the $space form of $compatibility',
    ({ compatibility, space }) => {
      const kindThree = compatibility === 'pdf' && space === 'spot';
      const expected = [{ kind: kindThree ? '3' : '2', stored: kindThree ? ink : complement }];
      const documents = [
        rasterOf(space, ink, 'ink'),
        rasterOf(space, complement, 'complement'),
        rasterOf(space, planeOf(complement), 'complement', planeOf(alpha)),
      ].map(item => documentOf([item]));
      const read = documents.map(document => readIllustratorPdf(writeIllustratorPdf(document, { compatibility })));
      expect(read.map(({ native }) => rasters(native))).toStrictEqual([expected, expected, expected]);
      const colors = read.map(({ document }) => {
        const item = document.layers[0]?.items[0];
        return item?.kind === 'raster' && (item.color.space === 'spot' || item.color.space === 'process')
          ? { samples: item.color.samples, samplesAre: item.color.samplesAre }
          : undefined;
      });
      expect(colors).toStrictEqual(Array.from({ length: 3 }, () => ({ samples: ink, samplesAre: 'ink' })));
      expect(read.map(({ skipped }) => skipped)).toStrictEqual([[], [], []]);
    },
  );

  it.each(forms.flatMap(compatibility => spaces.map(space => ({ compatibility, space }))))(
    'draw the page pixels of ink samples at 1:1, in the $space form of $compatibility',
    ({ compatibility, space }) => {
      const drawn = (item: RasterItem) => pixels(writeIllustratorPdf(documentOf([item]), { compatibility }));
      const inkPixels = drawn(rasterOf(space, ink, 'ink'));
      expect(drawn(rasterOf(space, complement, 'complement'))).toStrictEqual(inkPixels);
      expect(drawn(rasterOf(space, planeOf(complement), 'complement', planeOf(alpha)))).toStrictEqual(inkPixels);
      // The complements drawn as ink amounts paint other pixels, so the equality above can fail.
      expect(drawn(rasterOf(space, complement, 'ink'))).not.toStrictEqual(inkPixels);
    },
  );

  it.each(forms)('round trip through the model with their samples as ink amounts, in the form of %s', compatibility => {
    const document = documentOf([rasterOf('spot', complement, 'complement'), rasterOf('process', planeOf(complement), 'complement', planeOf(alpha))]);
    expect(readIllustratorPdf(writeIllustratorPdf(document, { compatibility })).document).toStrictEqual(normalizeModel(document));
    expect(normalizeModel(document)).toStrictEqual(normalizeModel(documentOf([rasterOf('spot', ink, 'ink'), rasterOf('process', ink, 'ink')])));
  });

  it('reuses compressed gray and RGB spot planes in the attached form', () => {
    const spot: SpotColor = { name: 'Sky', alternate: { space: 'rgb', components: [0.2, 0.6, 1], nativeCmyk: [0.8, 0.3, 0, 0] } };
    const base = { kind: 'raster', width: 3, height: 2, bounds: { x: 0, y: 0, width: 3, height: 2 } } as const;
    const light = planeOf(ink, { md5: false });
    const dark = planeOf(complement);
    const document = documentOf([
      { ...base, color: { space: 'gray', samples: light } },
      { ...base, color: { space: 'spot', spot, samples: dark }, alpha: light },
      { ...base, color: { space: 'spot', spot, samples: light, samplesAre: 'complement' } },
    ]);
    const { runs } = writeNativeRuns(document, { compatibility: 'illustrator-17' }, prepareDocument(document));
    expect(runs).toHaveLength(8);
    expect(runs[1]).toBe(light.run);
    expect(runs[3]).toBe(dark.run);
    expect(runs[4]).toBe(light.run);
    expect(runs[6]).toBe(light.run);
  });

  // Counted without a double: the native copy holds the runs it is given, so the caller's runs in it show that the plane was not compressed again.
  it('write the caller’s compressed plane into the native copy of compatibility 17 and the page without compressing it again', () => {
    const colorPlane = planeOf(complement);
    const alphaPlane = planeOf(alpha);
    const compatibility = 'illustrator-17';
    const runsOf = (document: IllustratorDocument) =>
      writeNativeRuns(document, { compatibility, planes: createRasterPlaneStore() }, prepareDocument(document)).runs;
    const complementDocument = documentOf([rasterOf('process', colorPlane, 'complement', alphaPlane)]);
    const runs = runsOf(complementDocument);
    // The text before the planes, the colour plane, the alpha plane and the text after them.
    expect(runs).toHaveLength(4);
    expect(runs[1]).toBe(colorPlane.run);
    expect(runs[2]).toBe(alphaPlane.run);
    const inkPlane = planeOf(ink);
    const inkRuns = runsOf(documentOf([rasterOf('process', inkPlane, 'ink', alphaPlane)]));
    expect(inkRuns).toHaveLength(4);
    expect(inkRuns[1]).not.toBe(inkPlane.run);
    expect(inkRuns[2]).toBe(alphaPlane.run);
    expect(contains(writeIllustratorPdf(complementDocument, { compatibility }), contiguousStreamBytes(joinFlateRuns([colorPlane.run])))).toBe(true);
  });

  it('compress an array of complements once for the native copy of compatibility 17', () => {
    const planes = createRasterPlaneStore();
    const document = documentOf([rasterOf('spot', complement, 'complement')]);
    const { runs } = writeNativeRuns(document, { compatibility: 'illustrator-17', planes }, prepareDocument(document));
    expect(runs[1]).toBe(planes.plane(complement, { width: 3, height: 2, components: 1 }).run);
  });

  // The plane is the complement colour of the first raster, the alpha of the second and the ink colour of the third, the third with the first's alpha, so an image shared by colour and alpha plane alone would give one of them the wrong decode.
  it.each(forms)(
    'draw one plane as the complement colour of one raster, the alpha of another and the ink colour of a third at 1:1, in the form of %s',
    compatibility => {
      const shared = planeOf(complement);
      const alphaPlane = planeOf(alpha);
      const planes = documentOf(
        [
          rasterOf('process', shared, 'complement', alphaPlane, 0),
          rasterOf('spot', planeOf(ink), 'ink', shared, 3),
          rasterOf('spot', shared, 'ink', alphaPlane, 6),
        ],
        9,
      );
      const arrays = documentOf(
        [rasterOf('process', ink, 'ink', alpha, 0), rasterOf('spot', ink, 'ink', complement, 3), rasterOf('spot', complement, 'ink', alpha, 6)],
        9,
      );
      expect(pixels(writeIllustratorPdf(planes, { compatibility }))).toStrictEqual(pixels(writeIllustratorPdf(arrays, { compatibility })));
    },
  );

  // An all-zero ink plate is empty and an all-zero complement plate is solid, so the layers' digest, which counts each plane as its digest, must tell them apart.
  it('give an all-zero ink plate and an all-zero complement plate different artboard identifiers at compatibility 17', () => {
    const [inkIdentifier, complementIdentifier] = [artboardIdentifier('ink'), artboardIdentifier('complement')];
    expect(inkIdentifier).toMatch(/^[0-9a-f-]{36}$/u);
    expect(complementIdentifier).toMatch(/^[0-9a-f-]{36}$/u);
    expect(complementIdentifier).not.toBe(inkIdentifier);
  });

  // Neither the native copy nor the page reads a digest of such a plane: core shares a soft mask by comparing its bytes.
  it.each(forms)('write colour and alpha planes made without a digest, in the form of %s', compatibility => {
    const document = documentOf([
      rasterOf('process', planeOf(complement, { md5: false }), 'complement', planeOf(alpha, { md5: false })),
      rasterOf('spot', planeOf(ink, { md5: false }), 'ink', planeOf(alpha, { md5: false })),
    ]);
    const bytes = writeIllustratorPdf(document, { compatibility });
    expect(readIllustratorPdf(bytes).document).toStrictEqual(normalizeModel(document));
    expect(pixels(bytes)).toStrictEqual(
      pixels(writeIllustratorPdf(documentOf([rasterOf('process', ink, 'ink'), rasterOf('spot', ink, 'ink')]), { compatibility })),
    );
  });
});
