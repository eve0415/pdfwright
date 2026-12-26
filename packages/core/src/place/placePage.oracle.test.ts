import type { LoadedDocument } from '../index.ts';

import { mkdtempDisposable, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { expect, it } from 'vitest';

import { runChecked, runQpdf } from '../../../../scripts/readerOracle.ts';
import {
  UnsupportedFeatureError,
  createDocument,
  embedFont,
  loadDocument,
  parseOpenTypeFont,
  pdfDictionary,
  pdfName,
  pdfReference,
  placePage,
  pt,
  rect,
  rgb,
} from '../index.ts';
import { extractText } from '../inspect.ts';
import { buildPdf, streamBody } from '../testing/pdfBuilder.ts';
import { syntheticTrueType } from '../testing/syntheticTrueType.ts';

const FONT = parseOpenTypeFont(
  syntheticTrueType({ name: 'Placemark', characters: [[65, 1]], glyphs: [{ advance: 550 }, { advance: 640, box: [40, 0, 500, 690] }] }),
);

const source = (rotate: number, unit: number): LoadedDocument => {
  const document = loadDocument(
    buildPdf([
      {
        xref: 'classic',
        objects: [
          { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
          { number: 2, body: '<</Type/Pages/Count 1/Kids[3 0 R]>>' },
          {
            number: 3,
            body: `<</Type/Page/Parent 2 0 R/MediaBox[10 20 130 100]/Rotate ${String(rotate)}/UserUnit ${String(unit)}/Group<</S/Transparency/CS/DeviceRGB/I false>>/Contents[4 0 R 5 0 R]/Resources<</XObject<</Im 8 0 R>>/Shading<</Shade 6 0 R>>/ExtGState<</Blend 7 0 R>>>>>>`,
          },
          { number: 4, body: streamBody('', '17 75.25 m 110 75.25 l S\n21 81 19 8 re f\nq /Blend gs 1 0 0 rg') },
          { number: 5, body: streamBody('', '17 28 23 13 re f Q\nq 50 28 22 20 re W n /Shade sh Q\nq 23 0 0 18 86 30 cm /Im Do Q') },
          {
            number: 6,
            body: '<</ShadingType 2/ColorSpace/DeviceRGB/Coords[50 28 72 48]/Function<</FunctionType 2/Domain[0 1]/C0[0 0 1]/C1[0 1 0]/N 1>>/Extend[true true]>>',
          },
          { number: 7, body: '<</Type/ExtGState/BM/Difference>>' },
          {
            number: 8,
            body: streamBody(
              '/Type/XObject/Subtype/Image/Width 2/Height 1/BitsPerComponent 8/ColorSpace/DeviceRGB/SMask 9 0 R/Filter/ASCIIHexDecode',
              'ff00ff008000>',
            ),
          },
          {
            number: 9,
            body: streamBody('/Type/XObject/Subtype/Image/Width 2/Height 1/BitsPerComponent 8/ColorSpace/DeviceGray/Filter/ASCIIHexDecode', '40e0>'),
          },
        ],
        trailer: '/Root 1 0 R',
      },
    ]).bytes,
  );
  const font = embedFont(document, FONT, { embeddingRights: 'granted' });
  document.page(0).appendContent(
    content => {
      content.text(text => {
        text.font(font, 21);
        text.matrix(1, 0, 0, 1, 23, 50);
        text.show('AAA');
      });
    },
    { isolate: false },
  );
  return loadDocument(document.save({ mode: 'full' }).chunks);
};

interface Raster {
  readonly width: number;
  readonly height: number;
  readonly data: Uint8Array;
}

const pixels = (ppm: Uint8Array): Raster => {
  const header = new TextDecoder().decode(ppm.subarray(0, 100)).match(/^P6\s+(?:#[^\n]*\n)*(\d+)\s+(\d+)\s+255\s/u);
  if (header === null) {
    throw new Error('expected a binary RGB PPM');
  }
  const width = Number(header[1]);
  const height = Number(header[2]);
  const data = ppm.subarray(header[0].length);
  expect(data.length).toBe(3 * width * height);
  return { width, height, data };
};

type Renderer = 'ghostscript' | 'mupdf' | 'poppler';

const render = async (renderer: Renderer, file: string, dpi: string, event?: 'view' | 'print'): Promise<ReturnType<typeof pixels>> => {
  switch (renderer) {
    case 'ghostscript':
      return pixels(
        (
          await runChecked('gs', [
            '-q',
            '-dBATCH',
            '-dNOPAUSE',
            '-dSAFER',
            '-sDEVICE=ppmraw',
            `-r${dpi}`,
            '-sOutputFile=-',
            ...(event === undefined ? [] : [`-dPrinted=${String(event === 'print')}`]),
            file,
          ])
        ).stdout,
      );
    case 'mupdf':
      return pixels((await runChecked('mutool', ['draw', '-q', '-r', dpi, '-c', 'rgb', '-F', 'ppm', '-o', '-', file, '1'])).stdout);
    case 'poppler':
      if (event === 'print') {
        const postscript = await runChecked('pdftops', ['-level3', '-r', dpi, file, '-']);
        return pixels(
          (await runChecked('gs', ['-q', '-dBATCH', '-dNOPAUSE', '-dSAFER', '-sDEVICE=ppmraw', `-r${dpi}`, '-sOutputFile=-', '-'], postscript.stdout)).stdout,
        );
      }
      return pixels((await runChecked('pdftoppm', ['-r', dpi, '-singlefile', file])).stdout);
  }
};

it.each([
  ['ghostscript', 90, 1],
  ['mupdf', 180, 2],
  ['poppler', 270, 1],
] as const)('renders the source and placement at equal size in %s with Rotate %s and UserUnit %s', async (renderer, rotate, unit) => {
  const original = source(rotate, unit);
  const target = createDocument();
  const form = placePage(target, original, 0);
  target.addPage({ mediaBox: rect(pt(0), pt(0), pt(form.width), pt(form.height)), group: { colorSpace: 'DeviceRGB' } }).draw(content => {
    content.fillColor(rgb(1, 1, 1));
    content.path(p => p.rect(0, 0, form.width, form.height));
    content.fill('nonzero');
    content.path(p => p.rect(0, 0, form.width, form.height));
    content.clip('nonzero');
    content.lineWidth(11);
    content.fillColor(rgb(0, 1, 0));
    content.strokeColor(rgb(0, 0, 1));
    content.text(text => {
      text.characterSpacing(13);
      text.horizontalScaling(60);
      text.rise(9);
    });
    content.transform(2, 0, 0, 0.5, 12, 7);
    content.form(form, [0.5, 0, 0, 2, -6, -14]);
  });
  await using dir = await mkdtempDisposable(path.join(tmpdir(), 'pdfwright-place-'));
  const input = path.join(dir.path, 'source.pdf');
  const output = path.join(dir.path, 'placed.pdf');
  await writeFile(input, original.save({ mode: 'full' }).toBytes());
  await writeFile(output, target.save().toBytes());
  await runQpdf(['--check', input]);
  await runQpdf(['--check', output]);
  const expected = await render(renderer, input, '144');
  const actual = await render(renderer, output, '144');
  expect([actual.width, actual.height]).toStrictEqual([expected.width, expected.height]);
  // Poppler antialiases edges inside placed transparency groups differently from page edges at 144 dpi.
  let outsideTolerance = 0;
  for (let i = 0; i < expected.data.length; i += 3) {
    if ([0, 1, 2].some(channel => Math.abs((expected.data[i + channel] ?? 0) - (actual.data[i + channel] ?? 0)) > 6)) {
      outsideTolerance++;
    }
  }
  expect(outsideTolerance / (expected.width * expected.height)).toBeLessThanOrEqual(0.015);
  expect(extractText(loadDocument(target.save().chunks), 0).glyphs.map(glyph => glyph.text)).toStrictEqual(
    extractText(original, 0).glyphs.map(glyph => glyph.text),
  );
});

const statePage = (body: string): Uint8Array =>
  buildPdf([
    {
      xref: 'classic',
      objects: [
        { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
        { number: 2, body: '<</Type/Pages/Count 1/Kids[3 0 R]>>' },
        { number: 3, body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 120 80]/Contents 4 0 R>>' },
        { number: 4, body: streamBody('', body) },
      ],
      trailer: '/Root 1 0 R',
    },
  ]).bytes;

it.each([
  ['open path', '1 0 0 rg 10 10 20 20 re f 50 10 20 20 re'],
  ['pending clip', '1 0 0 rg 10 10 20 20 re f 0 0 5 5 re W'],
  ['stroke adjustment', '10 10 m 100 10 l S'],
] as const)('renders a placed page with %s like the source page in all three renderers', async (_, artwork) => {
  const blue = '0 0 1 rg 80 40 30 30 re f';
  const target = createDocument();
  const form = placePage(target, loadDocument(statePage(artwork)), 0);
  target.addPage({ mediaBox: rect(pt(0), pt(0), pt(120), pt(80)) }).draw(content => {
    content.form(form, [1, 0, 0, 1, 0, 0]);
    content.fillColor(rgb(0, 0, 1));
    content.path(p => p.rect(80, 40, 30, 30));
    content.fill('nonzero');
  });

  await using dir = await mkdtempDisposable(path.join(tmpdir(), 'pdfwright-place-state-'));
  const input = path.join(dir.path, 'source.pdf');
  const output = path.join(dir.path, 'placed.pdf');
  const caller = path.join(dir.path, 'caller.pdf');
  await writeFile(input, statePage(artwork));
  await writeFile(caller, statePage(blue));
  await writeFile(output, target.save().toBytes());
  const differences = [];
  for (const renderer of ['ghostscript', 'mupdf', 'poppler'] as const) {
    const sourcePage = await render(renderer, input, '144');
    const callerPage = await render(renderer, caller, '144');
    const actual = await render(renderer, output, '144');
    // The caller's rectangle is disjoint from the source artwork.
    const changed = actual.data.reduce((count, byte, index) => {
      const mark = callerPage.data[index];
      const expected = mark === 255 ? sourcePage.data[index] : mark;
      return count + Number(byte !== expected);
    }, 0);
    differences.push([renderer, actual.width, actual.height, changed]);
  }
  expect(differences).toStrictEqual([
    ['ghostscript', 240, 160, 0],
    ['mupdf', 240, 160, 0],
    ['poppler', 240, 160, 0],
  ]);
});

const layer = (number: number, name: string, usage = '') => ({
  number,
  body: `<</Type/OCG/Name(${name})${usage}>>`,
});

it.each([
  ['ghostscript', 'view'],
  ['ghostscript', 'print'],
  ['mupdf', 'view'],
  ['poppler', 'view'],
  ['poppler', 'print'],
] as const)('renders placed optional content like the source in %s %s mode', async (renderer, event) => {
  const original = buildPdf([
    {
      xref: 'classic',
      trailer: '/Root 1 0 R',
      objects: [
        {
          number: 1,
          body: '<</Type/Catalog/Pages 2 0 R/OCProperties<</OCGs[5 0 R 6 0 R 7 0 R]/D<</OFF[6 0 R]/AS[<</Event/Print/Category[/Print]/OCGs[7 0 R]>>]>>>>>>',
        },
        { number: 2, body: '<</Type/Pages/Count 1/Kids[3 0 R]>>' },
        {
          number: 3,
          body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 100 100]/Resources<</Properties<</Shown 5 0 R/Hidden 6 0 R/Screen 7 0 R/Membership 8 0 R>>/XObject<</Hidden 9 0 R>>>>/Contents 4 0 R>>',
        },
        {
          number: 4,
          body: streamBody(
            '',
            '/OC /Shown BDC 1 0 0 rg 10 10 20 20 re f EMC /OC /Hidden BDC 0 0 1 rg 40 10 20 20 re f EMC /Hidden Do /OC /Screen BDC 0 g 70 10 20 20 re f EMC /OC /Membership BDC 1 0 1 rg 10 50 20 20 re f EMC',
          ),
        },
        layer(5, 'Shown'),
        layer(6, 'Hidden'),
        layer(7, 'Screen', '/Usage<</Print<</PrintState/OFF>>>>'),
        { number: 8, body: '<</Type/OCMD/OCGs[5 0 R]/P/AllOff>>' },
        { number: 9, body: streamBody('/Type/XObject/Subtype/Form/OC 6 0 R/BBox[0 0 100 100]/Resources<<>>', '0 1 0 rg 40 50 20 20 re f') },
      ],
    },
  ]).bytes;
  const target = createDocument();
  const form = placePage(target, loadDocument(original), 0);
  target.addPage({ mediaBox: rect(pt(0), pt(0), pt(100), pt(100)) }).draw(content => {
    content.form(form, [1, 0, 0, 1, 0, 0]);
  });
  await using dir = await mkdtempDisposable(path.join(tmpdir(), 'pdfwright-place-layers-'));
  const input = path.join(dir.path, 'source.pdf');
  const output = path.join(dir.path, 'placed.pdf');
  await writeFile(input, original);
  await writeFile(output, target.save().toBytes());
  await runQpdf(['--check', input]);
  await runQpdf(['--check', output]);
  const [expected, actual] = await Promise.all([render(renderer, input, '72', event), render(renderer, output, '72', event)]);
  const at = (x: number, y: number): Array<number> => [...expected.data.subarray(3 * (y * expected.width + x), 3 * (y * expected.width + x) + 3)];
  expect([at(20, 80), at(50, 80), at(50, 40), at(20, 40), at(80, 80)]).toStrictEqual([
    [255, 0, 0],
    [255, 255, 255],
    [255, 255, 255],
    [255, 255, 255],
    event === 'print' && renderer === 'ghostscript' ? [255, 255, 255] : [0, 0, 0],
  ]);
  expect([actual.width, actual.height, actual.data]).toStrictEqual([expected.width, expected.height, expected.data]);
});

const marks = (x: number, layer?: string): string => {
  const square = `0 0 1 rg ${String(x)} 10 12 12 re f`;
  return layer === undefined ? square : `/OC /${layer} BDC ${square} EMC`;
};

const layeredPage = (artwork: string, resources: string, catalog: string, objects: ReadonlyArray<{ number: number; body: string }>): Uint8Array =>
  buildPdf([
    {
      xref: 'classic',
      trailer: '/Root 1 0 R',
      objects: [
        { number: 1, body: `<</Type/Catalog/Pages 2 0 R${catalog}>>` },
        { number: 2, body: '<</Type/Pages/Count 1/Kids[3 0 R]>>' },
        { number: 3, body: `<</Type/Page/Parent 2 0 R/MediaBox[0 0 100 100]/Resources<<${resources}>>/Contents 4 0 R>>` },
        { number: 4, body: streamBody('', artwork) },
        ...objects,
      ],
    },
  ]).bytes;

const layerModes = [
  ['ghostscript', 'view'],
  ['ghostscript', 'print'],
  ['mupdf', 'view'],
  ['mupdf', 'print'],
  ['mupdf', 'export'],
  ['poppler', 'view'],
  ['poppler', 'print'],
] as const;

const renderLayerPage = async (directory: string, name: string, bytes: Uint8Array): Promise<ReadonlyArray<Raster>> => {
  const file = path.join(directory, `${name}.pdf`);
  await writeFile(file, bytes);
  const rasters = [];
  for (const [renderer, event] of layerModes) {
    if (renderer === 'mupdf') {
      const script = path.join(directory, 'layer-render.js');
      const output = path.join(directory, 'layer-render.ppm');
      await writeFile(
        script,
        'var doc = Document.openDocument(scriptArgs[0]); doc.loadPage(0).toPixmap(Matrix.identity, ColorSpace.DeviceRGB, false, true, scriptArgs[1]).saveAsPNM(scriptArgs[2]);',
      );
      await runChecked('mutool', ['run', script, file, event.charAt(0).toUpperCase() + event.slice(1), output]);
      rasters.push(pixels(await readFile(output)));
    } else {
      rasters.push(await render(renderer, file, '72', event));
    }
  }
  return rasters;
};

const placeLayerPage = (input: Uint8Array, optionalContent: 'merge' | 'refuse'): Uint8Array => {
  const target = createDocument();
  const form = placePage(target, loadDocument(input), 0, { optionalContent });
  target.addPage({ mediaBox: rect(pt(0), pt(0), pt(100), pt(100)) }).draw(content => {
    content.form(form, [1, 0, 0, 1, 0, 0]);
  });
  return target.save().toBytes();
};

it('renders plain artwork from a catalog with repeated keys and unused layers', async () => {
  const original = layeredPage(`${marks(8)} ${marks(32)}`, '', '/PageMode/UseNone/PageMode/UseOC/OCProperties<</OCGs[20 0 R]/D<<>>>>', [layer(20, 'Unused')]);
  await using dir = await mkdtempDisposable(path.join(tmpdir(), 'pdfwright-place-plain-'));
  const expected = await renderLayerPage(dir.path, 'source', original);
  for (const mode of ['merge', 'refuse'] as const) {
    expect(await renderLayerPage(dir.path, mode, placeLayerPage(original, mode))).toStrictEqual(expected);
  }
});

const layerCatalog = (groups: string, d: string, extra = ''): string => `/OCProperties<</OCGs[${groups}]/D<<${d}>>${extra}>>`;
const twoLayerSource = (d: string, extra = ''): Uint8Array =>
  layeredPage(`${marks(8, 'A')} ${marks(32, 'B')}`, '/Properties<</A 20 0 R/B 21 0 R>>', layerCatalog('20 0 R 21 0 R', d, extra), [
    layer(20, 'A'),
    layer(21, 'B'),
  ]);

const addLayerPages = (target: LoadedDocument, inputs: ReadonlyArray<Uint8Array>): Uint8Array => {
  const forms = inputs.map(input => placePage(target, loadDocument(input), 0));
  target.page(0).appendContent(content => {
    for (const form of forms) {
      content.form(form, [1, 0, 0, 1, 0, 0]);
    }
  });
  return target.save().toBytes();
};

const targetBytes = (off: string): Uint8Array => layeredPage('', '', layerCatalog('20 0 R', `/OFF[${off}]`), [layer(20, 'Unused')]);

it('preserves visibility at the last existing object and refuses a dangling target layer reference', async () => {
  const input = twoLayerSource('/OFF[21 0 R]');
  await using dir = await mkdtempDisposable(path.join(tmpdir(), 'pdfwright-place-layer-reference-'));
  const expected = await renderLayerPage(dir.path, 'source', input);
  const existing = addLayerPages(loadDocument(targetBytes('20 0 R')), [input]);
  expect(await renderLayerPage(dir.path, 'existing', existing)).toStrictEqual(expected);
  const place = (): Uint8Array => addLayerPages(loadDocument(targetBytes('20 0 R 21 0 R 22 0 R')), [input]);
  expect(place).toThrow(UnsupportedFeatureError);
  expect(place).toThrow(expect.objectContaining({ reason: 'optional-content-conflict' }));
});

it('refuses a missing target layer before allocation can change layer visibility', async () => {
  const input = twoLayerSource('/OFF[21 0 R]');
  const existing = layer(20, 'Target');
  const target = (objects: ReadonlyArray<ReturnType<typeof layer>>): Uint8Array =>
    layeredPage(marks(64, 'T'), '/Properties<</T 20 0 R>>', layerCatalog('20 0 R 21 0 R', '/OFF[20 0 R]'), objects);
  const valid = target([existing, layer(21, 'Unused')]);
  await using dir = await mkdtempDisposable(path.join(tmpdir(), 'pdfwright-place-missing-layer-'));
  const sourceRasters = await renderLayerPage(dir.path, 'source', input);
  const targetRasters = await renderLayerPage(dir.path, 'target', valid);
  const placed = addLayerPages(loadDocument(valid), [input]);
  expect(await renderLayerPage(dir.path, 'placed', placed)).toStrictEqual(combineLayerRasters(sourceRasters, targetRasters));
  const place = (): Uint8Array => addLayerPages(loadDocument(target([existing])), [input]);
  expect(place).toThrow(UnsupportedFeatureError);
  expect(place).toThrow(expect.objectContaining({ reason: 'optional-content-conflict' }));
});

it('preserves placed and target visibility across unknown target state entries', async () => {
  const source = twoLayerSource('/OFF[21 0 R]');
  const target = layeredPage(marks(64, 'T'), '/Properties<</T 20 0 R>>', layerCatalog('20 0 R', '/BaseState/OFF/ON[/Unknown 20 0 R]'), [layer(20, 'Target')]);
  await using dir = await mkdtempDisposable(path.join(tmpdir(), 'pdfwright-place-layer-order-'));
  const original = await renderLayerPage(dir.path, 'source', source);
  const before = await renderLayerPage(dir.path, 'target', target);
  const placed = await renderLayerPage(dir.path, 'placed', addLayerPages(loadDocument(target), [source]));
  expect(placed).toStrictEqual(combineLayerRasters(original, before));
});

const combineLayerRasters = (first: ReadonlyArray<Raster>, second: ReadonlyArray<Raster>): ReadonlyArray<Raster> =>
  first.map(({ width, height, data }, index) => ({
    width,
    height,
    data: data.map((byte, offset) => Math.min(byte, second[index]?.data[offset] ?? 255)),
  }));

it('refuses source visibility that differs after an unknown source state entry', async () => {
  const source = twoLayerSource('/OFF[/Unknown 21 0 R]');
  const control = twoLayerSource('/OFF[21 0 R]');
  await using dir = await mkdtempDisposable(path.join(tmpdir(), 'pdfwright-place-source-layer-order-'));
  const original = await renderLayerPage(dir.path, 'source', source);
  const expected = await renderLayerPage(dir.path, 'control', control);
  expect(original.map((raster, index) => raster.data.every((byte, offset) => byte === expected[index]?.data[offset]))).toStrictEqual([
    true,
    true,
    true,
    true,
    true,
    false,
    false,
  ]);
  const place = (): Uint8Array => placeLayerPage(source, 'merge');
  expect(place).toThrow(UnsupportedFeatureError);
  expect(place).toThrow(expect.objectContaining({ reason: 'optional-content-conflict' }));
});

it.each(['target', 'source'])('preserves opposite states for equal group dictionaries from another %s', async collision => {
  const first = twoLayerSource('/OFF[21 0 R]');
  const second = layeredPage(`${marks(64, 'A')} ${marks(80, 'B')}`, '/Properties<</A 20 0 R/B 21 0 R>>', layerCatalog('20 0 R 21 0 R', '/OFF[20 0 R]'), [
    { number: 20, body: '<</Name<41>/Type/OCG>>' },
    layer(21, 'B'),
  ]);
  const blank = layeredPage('', '', '', []);
  const target = loadDocument(collision === 'target' ? first : blank);
  const sources = collision === 'target' ? [second] : [first, second];
  await using dir = await mkdtempDisposable(path.join(tmpdir(), 'pdfwright-place-equal-layers-'));
  const expected = combineLayerRasters(await renderLayerPage(dir.path, 'first', first), await renderLayerPage(dir.path, 'second', second));
  const placed = addLayerPages(target, sources);
  expect(await renderLayerPage(dir.path, 'placed', placed)).toStrictEqual(expected);
  await runQpdf(['--check', path.join(dir.path, 'placed.pdf')]);
});

it('preserves the print usage of a group separated from an equal target group', async () => {
  const groups = [layer(20, 'Ink', '/Usage<</Print<</PrintState/OFF>>>>')];
  const catalog = layerCatalog('20 0 R', '/AS[<</Event/Print/Category[/Print]/OCGs[20 0 R]>>]');
  const input = layeredPage(marks(8, 'Ink'), '/Properties<</Ink 20 0 R>>', catalog, groups);
  const target = layeredPage(marks(64, 'Ink'), '/Properties<</Ink 20 0 R>>', catalog, groups);
  await using dir = await mkdtempDisposable(path.join(tmpdir(), 'pdfwright-place-equal-print-usage-'));
  const sourceRasters = await renderLayerPage(dir.path, 'source', input);
  const targetRasters = await renderLayerPage(dir.path, 'target', target);
  const placed = await renderLayerPage(dir.path, 'placed', addLayerPages(loadDocument(target), [input]));
  expect(placed).toStrictEqual(combineLayerRasters(sourceRasters, targetRasters));
});

it('preserves placed visibility when the target applies an alternate configuration', async () => {
  const source = twoLayerSource('/OFF[21 0 R]');
  const target = layeredPage(marks(64, 'T'), '/Properties<</T 20 0 R>>', layerCatalog('20 0 R', '/OFF[20 0 R]', '/Configs[<</BaseState/OFF/ON[20 0 R]>>]'), [
    layer(20, 'Target'),
  ]);
  await using dir = await mkdtempDisposable(path.join(tmpdir(), 'pdfwright-place-layer-configs-'));
  const original = await renderLayerPage(dir.path, 'source', source);
  const before = await renderLayerPage(dir.path, 'target', target);
  const placed = await renderLayerPage(dir.path, 'placed', addLayerPages(loadDocument(target), [source]));
  expect(placed).toStrictEqual(combineLayerRasters(original, before));
});

it.each([
  ['unlisted membership', '/OCGs[21 0 R]/P/AllOff', layerCatalog('20 0 R', '')],
  ['unlisted expression operand', '/OCGs[20 0 R]/VE[/Not 21 0 R]', layerCatalog('20 0 R', '')],
  ['missing configuration', '/OCGs[21 0 R]/P/AllOff', ''],
] as const)('refuses to put %s into another layer configuration', async (_, membership, catalog) => {
  const source = layeredPage(`${marks(8, 'M')} ${marks(32)}`, '/Properties<</M 22 0 R>>', catalog, [
    layer(20, 'A'),
    layer(21, 'Unlisted'),
    { number: 22, body: `<</Type/OCMD${membership}>>` },
  ]);
  const target = layeredPage('', '', layerCatalog('20 0 R', '/BaseState/OFF'), [layer(20, 'Target')]);
  await using dir = await mkdtempDisposable(path.join(tmpdir(), 'pdfwright-place-unlisted-layer-'));
  const original = await renderLayerPage(dir.path, 'source', source);
  const blank = await renderLayerPage(dir.path, 'target', target);
  expect(original.map(raster => [raster.width, raster.height])).toStrictEqual(blank.map(raster => [raster.width, raster.height]));
  expect(original.map(({ width, data }) => data[(84 * width + 38) * 3])).toStrictEqual(layerModes.map(() => 0));
  const place = (): Uint8Array => addLayerPages(loadDocument(target), [source]);
  expect(place).toThrow(UnsupportedFeatureError);
  expect(place).toThrow(expect.objectContaining({ reason: 'optional-content-conflict' }));
});

it.each([
  ['group states', '', '1.5'],
  ['visibility expression', '/VE[/Not 21 0 R]', '1.6'],
] as const)('renders placed %s at the required file version', async (_, expression, version) => {
  const input =
    expression === ''
      ? twoLayerSource('/OFF[21 0 R]')
      : layeredPage(`${marks(8, 'M')} ${marks(32, 'B')}`, '/Properties<</M 22 0 R/B 21 0 R>>', layerCatalog('21 0 R', '/OFF[21 0 R]'), [
          layer(21, 'B'),
          { number: 22, body: `<</Type/OCMD/OCGs[21 0 R]/P/AllOff${expression}>>` },
        ]);
  const blank = layeredPage('', '', '', []);
  blank.set(new TextEncoder().encode('%PDF-1.4'));
  await using dir = await mkdtempDisposable(path.join(tmpdir(), 'pdfwright-place-layer-version-'));
  const original = await renderLayerPage(dir.path, 'source', input);
  const placed = addLayerPages(loadDocument(blank), [input]);
  expect(await renderLayerPage(dir.path, 'placed', placed)).toStrictEqual(original);
  expect(loadDocument(placed).catalog().get(pdfName('Version').bytes)).toStrictEqual(pdfName(version));
});

it('preserves ON and OFF artwork when the target base state is Unchanged', async () => {
  const source = twoLayerSource('/BaseState/OFF/ON[20 0 R]');
  const target = layeredPage(
    `${marks(64, 'T')} ${marks(80, 'Other')}`,
    '/Properties<</T 20 0 R/Other 21 0 R>>',
    layerCatalog('20 0 R 21 0 R', '/BaseState/Unchanged/OFF[20 0 R]'),
    [layer(20, 'Target hidden'), layer(21, 'Target shown')],
  );
  await using dir = await mkdtempDisposable(path.join(tmpdir(), 'pdfwright-place-layer-unchanged-'));
  const original = await renderLayerPage(dir.path, 'source', source);
  const before = await renderLayerPage(dir.path, 'target', target);
  const placed = await renderLayerPage(dir.path, 'placed', addLayerPages(loadDocument(target), [source]));
  expect(placed).toStrictEqual(combineLayerRasters(original, before));
});

const equalSource = (usage: string): Uint8Array =>
  layeredPage(`${marks(8, 'A')} ${marks(32, 'B')}`, '/Properties<</A 20 0 R/B 21 0 R>>', layerCatalog('20 0 R 21 0 R', '/OFF[20 0 R]'), [
    layer(20, 'Layer'),
    layer(21, 'Layer', usage),
  ]);

// ISO 32000-1:2008, 8.11.2.1: equal dictionaries are distinct groups. MuPDF applies the source's ON and OFF arrays by value, so only the distinguished source reads as the standard does in its three modes.
it('places equal groups with opposite source states as the standard reads them', async () => {
  await using dir = await mkdtempDisposable(path.join(tmpdir(), 'pdfwright-place-source-collision-'));
  const equal = equalSource('');
  const original = await renderLayerPage(dir.path, 'equal', equal);
  const distinguished = await renderLayerPage(dir.path, 'distinct', equalSource('/Usage<<>>'));
  expect(original.map((page, index) => page.data.every((byte, offset) => byte === distinguished[index]?.data[offset]))).toStrictEqual([
    true,
    true,
    false,
    false,
    false,
    true,
    true,
  ]);
  expect(await renderLayerPage(dir.path, 'placed', placeLayerPage(equal, 'merge'))).toStrictEqual(distinguished);
});

const carried = (number: number, name: string, state: 'on' | 'off', added: boolean) => ({
  source: pdfReference(number, 0),
  name,
  state,
  added,
  target: { kind: 'PdfOptionalContentGroup' },
});

it('renders the layers from successive draws after refusing a changed registration', async () => {
  const source = twoLayerSource('/OFF[21 0 R]');
  const second = layeredPage(
    `${marks(64, 'C')} ${marks(80, 'D')}`,
    '/Properties<</C 20 0 R/D 21 0 R>>',
    layerCatalog('20 0 R 21 0 R', '/BaseState/OFF/ON[21 0 R]'),
    [layer(20, 'C'), layer(21, 'D')],
  );
  const document = loadDocument(source);
  const target = loadDocument(layeredPage('', '', '', []));
  const firstForm = placePage(target, document, 0);
  target.page(0).appendContent(content => {
    content.form(firstForm, [1, 0, 0, 1, 0, 0]);
  });
  addLayerPages(target, [second]);
  const changed = loadDocument(twoLayerSource('/OFF[21 0 R]/Locked[21 0 R]'));
  document.set(pdfReference(1, 0), pdfDictionary(changed.catalog()));
  const next = placePage(target, document, 0);
  const draw = (): void => {
    target.page(0).appendContent(content => {
      content.form(next, [1, 0, 0, 1, 0, 0]);
    });
  };
  await using dir = await mkdtempDisposable(path.join(tmpdir(), 'pdfwright-place-layer-draws-'));
  const expected = combineLayerRasters(await renderLayerPage(dir.path, 'first', source), await renderLayerPage(dir.path, 'second', second));
  expect(draw).toThrow(UnsupportedFeatureError);
  expect(draw).toThrow(expect.objectContaining({ reason: 'optional-content-conflict' }));
  expect(await renderLayerPage(dir.path, 'placed', target.save().toBytes())).toStrictEqual(expected);
  expect([firstForm.placement.optionalContent, next.placement.optionalContent]).toStrictEqual([
    { groups: [carried(20, 'A', 'on', true), carried(21, 'B', 'off', true)], hidden: 1, kept: [], alternateConfigurations: 0 },
    { groups: [carried(20, 'A', 'on', false), carried(21, 'B', 'off', false)], hidden: 1, kept: [], alternateConfigurations: 0 },
  ]);
});

it('renders the same layer states after a loaded target is rewritten with object streams', async () => {
  const source = twoLayerSource('/OFF[21 0 R]');
  const originalTarget = layeredPage(
    marks(64, 'T'),
    '/Properties<</T 20 0 R>>',
    layerCatalog('20 0 R', '/OFF[20 0 R]', '/Configs[<</BaseState/OFF/ON[20 0 R]>>]'),
    [layer(20, 'Target')],
  );
  const target = loadDocument(originalTarget);
  const form = placePage(target, loadDocument(source), 0);
  target.page(0).appendContent(content => {
    content.form(form, [1, 0, 0, 1, 0, 0]);
  });
  const bytes = target.save({ objectStreams: 'generate' }).toBytes();
  await using dir = await mkdtempDisposable(path.join(tmpdir(), 'pdfwright-place-packed-layers-'));
  const expected = combineLayerRasters(await renderLayerPage(dir.path, 'source', source), await renderLayerPage(dir.path, 'target', originalTarget));
  expect(await renderLayerPage(dir.path, 'packed', bytes)).toStrictEqual(expected);
  await runQpdf(['--check', path.join(dir.path, 'packed.pdf')]);
});

it('renders a page placed with chosen groups as the source with the other groups off in its default configuration', async () => {
  // A clip set in A and used in B, squares in A, B and C, a form whose own OC entry names C, and a form with its own Resources that fills in B and in A.
  const artwork = [
    `${marks(8, 'A')} ${marks(32, 'B')} ${marks(56, 'C')}`,
    '/OC /A BDC q 40 40 20 20 re W n EMC /OC /B BDC 1 0 0 rg 30 30 40 40 re f Q EMC',
    'q 1 0 0 1 0 70 cm /Fm Do Q q 1 0 0 1 40 70 cm /Fn Do Q',
  ].join('\n');
  const objects = [
    layer(20, 'A'),
    layer(21, 'B'),
    layer(22, 'C'),
    { number: 30, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 20 20]/OC 22 0 R', '0 1 0 rg 0 0 12 12 re f') },
    {
      number: 31,
      body: streamBody(
        '/Type/XObject/Subtype/Form/BBox[0 0 30 20]/Resources<</Properties<</A 20 0 R/B 21 0 R>>>>',
        '/OC /B BDC 0 0 1 rg 0 0 12 12 re f EMC /OC /A BDC 0 1 0 rg 14 0 12 12 re f EMC',
      ),
    },
  ];
  const resources = '/Properties<</A 20 0 R/B 21 0 R/C 22 0 R>>/XObject<</Fm 30 0 R/Fn 31 0 R>>';
  const original = layeredPage(artwork, resources, layerCatalog('20 0 R 21 0 R 22 0 R', '/OFF[21 0 R]'), objects);
  const selected = layeredPage(artwork, resources, layerCatalog('20 0 R 21 0 R 22 0 R', '/OFF[20 0 R 22 0 R]'), objects);
  const target = createDocument();
  const form = placePage(target, loadDocument(original), 0, { optionalContent: { on: [pdfReference(21, 0)] } });
  target.addPage({ mediaBox: rect(pt(0), pt(0), pt(100), pt(100)) }).draw(content => {
    content.form(form, [1, 0, 0, 1, 0, 0]);
  });
  await using dir = await mkdtempDisposable(path.join(tmpdir(), 'pdfwright-place-selection-'));
  const placed = path.join(dir.path, 'placed.pdf');
  await writeFile(placed, target.save().toBytes());
  await runQpdf(['--check', placed]);
  const expected = await renderLayerPage(dir.path, 'selected', selected);
  expect(await renderLayerPage(dir.path, 'placed', await readFile(placed))).toStrictEqual(expected);
  expect(await renderLayerPage(dir.path, 'original', original)).not.toStrictEqual(expected);
});
