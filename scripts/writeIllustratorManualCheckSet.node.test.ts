import type { Item } from '../packages/illustrator/src/model/illustratorDocument.ts';
import type { ContainerFacts } from '../packages/illustrator/src/testing/readIllustratorPdf.ts';

import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { env, execPath, stdout } from 'node:process';
import { zstdDecompressSync } from 'node:zlib';

import * as fc from 'fast-check';
import { describe, expect, it, vi } from 'vitest';

import { createDocument, loadDocument, pdfName } from '../packages/core/src/index.ts';
import { comparison } from '../packages/core/src/testing/byteComparison.ts';
import { attachPrivateData } from '../packages/illustrator/src/container/privateData.ts';
import { prepareDocument } from '../packages/illustrator/src/model/prepareDocument.ts';
import { writeNative } from '../packages/illustrator/src/native/writeNative.ts';
import { drawPage } from '../packages/illustrator/src/page/drawPage.ts';
import {
  attachedPageManualCheckModel,
  blendManualCheckModel,
  gradientManualCheckModel,
  radialManualCheckModel,
  objectManualCheckModel,
  manualCheckModel,
  nonPrintingLayerManualCheckModel,
  matrixRasterManualCheckModel,
  registrationManualCheckModel,
} from '../packages/illustrator/src/testing/manualCheckModel.ts';
import { normalizeModel } from '../packages/illustrator/src/testing/normalizeModel.ts';
import { readIllustratorContainer, readIllustratorPdf } from '../packages/illustrator/src/testing/readIllustratorPdf.ts';

import { readIllustratorExportManifest } from './illustratorExports.ts';
import { contentSizeFrame, isInsideDirectory, writeDiagnosticLadder, writeManualCheckSet } from './writeIllustratorManualCheckSet.ts';

const exportsDirectory = env['PDFWRIGHT_ADOBE_EXPORTS_DIR'];
if (exportsDirectory === undefined) {
  stdout.write('Local Illustrator transplant ladder not run: PDFWRIGHT_ADOBE_EXPORTS_DIR is unset.\n');
}
const manifest = exportsDirectory === undefined ? undefined : await readIllustratorExportManifest(exportsDirectory);
const ladderSource = manifest?.samples[manifest.ladderSample]?.file ?? '';

const repository = path.resolve(import.meta.dirname, '..');
const script = path.join(import.meta.dirname, 'writeIllustratorManualCheckSet.ts');
// Native data is handled as one character per byte, so offsets in the text are offsets in the bytes.
const latin1 = { decode: (bytes: Uint8Array): string => Buffer.from(bytes).toString('latin1') };

const inTemporaryDirectory = async <T>(prefix: string, run: (directory: string) => Promise<T>): Promise<T> => {
  const directory = await mkdtemp(path.join(tmpdir(), prefix));
  try {
    return await run(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
};

const withManualCheckSet = async <T>(run: (directory: string, names: ReadonlyArray<string>) => Promise<T>): Promise<T> =>
  inTemporaryDirectory('pdfwright-illustrator-manual-', async directory => run(directory, await writeManualCheckSet(directory)));

const container = async (directory: string, name: string): Promise<ContainerFacts> => readIllustratorContainer(await readFile(path.join(directory, name)));
const total = (lengths: ReadonlyArray<number>): number => lengths.reduce((sum, length) => sum + length, 0);
const occurrences = (text: string, part: string): number => text.split(part).length - 1;
// A length in points as millimetres, to the nearest thousandth.
const toMm = (value: unknown): number => Math.round((Number(value) * 25.4 * 1000) / 72) / 1000;

// The wrapper Illustrator writes before the Zstandard frame in the joined private-data blocks.
const WRAPPER_LENGTH = '%AI24_ZStandard_Data'.length;
const RAW_BLOCK_SIZE = 128 * 1024;

// An item of the placed-artwork variant as its clipping path's segment count, a raster's size and position, a group's opacity, a spot fill's name and bytes, or a process fill's colour and overprint.
type ItemSummary =
  | { readonly clip: number | undefined; readonly items: ReadonlyArray<ItemSummary> }
  | { readonly raster: readonly [number, number]; readonly bounds: unknown }
  | { readonly opacity: number | undefined; readonly items: ReadonlyArray<ItemSummary> }
  | { readonly spot: string; readonly bytes: ReadonlyArray<number> }
  | { readonly cmyk: ReadonlyArray<number> | undefined; readonly overprint: boolean | undefined };

const summary = (item: Item): ItemSummary => {
  switch (item.kind) {
    case 'clipGroup': {
      return { clip: item.clip.subpaths[0]?.segments.length, items: item.items.map(summary) };
    }
    case 'raster': {
      return { raster: [item.width, item.height], bounds: item.bounds };
    }
    case 'group': {
      return { opacity: item.opacity, items: item.items.map(summary) };
    }
    default: {
      const paint = item.fill?.paint;
      return paint?.kind === 'spot'
        ? { spot: paint.spot.name, bytes: [...(paint.spot.nameBytes ?? [])] }
        : { cmyk: paint?.kind === 'process' ? paint.cmyk : undefined, overprint: item.fill?.overprint };
    }
  }
};

// An item of the outlined-text variant: a group as its paths' subpath counts, fill colours and stroke colours and widths.
const glyphPaths = (item: Item): ReadonlyArray<unknown> =>
  item.kind === 'group'
    ? item.items.map(child =>
        child.kind === 'path'
          ? [
              child.geometry.subpaths.length,
              child.geometry.fillRule,
              child.fill?.paint.kind === 'process' ? child.fill.paint.cmyk : undefined,
              child.stroke?.paint.kind === 'process' ? [child.stroke.paint.cmyk, child.stroke.width] : undefined,
            ]
          : child.kind,
      )
    : [item.kind];

// A converted item: a clipping group as the subpaths of its clip and its items, and a path as glyphPaths gives a glyph's.
const converted = (item: Item): ReadonlyArray<unknown> =>
  item.kind === 'clipGroup'
    ? [item.clip.subpaths.length, item.items.map(converted)]
    : item.kind === 'path'
      ? [
          item.geometry.subpaths.length,
          item.geometry.fillRule,
          item.fill?.paint.kind === 'process' ? item.fill.paint.cmyk : undefined,
          item.stroke?.paint.kind === 'process' ? [item.stroke.paint.cmyk, item.stroke.width] : undefined,
        ]
      : [item.kind];

// One copy of the placed design: its octagon, the ramp under its square clip at `bounds`, the spot square, the group of two squares under its form's BBox, and the overprinting bar.
const placedCopy = (
  raster: readonly [number, number],
  bounds: { readonly x: number; readonly y: number; readonly width: number; readonly height: number },
): ItemSummary => ({
  clip: 8,
  items: [
    { clip: 4, items: [{ raster, bounds }] },
    { spot: '特色', bytes: [0x93, 0xc1, 0x90, 0x46] },
    {
      opacity: 0.5,
      items: [
        {
          clip: 4,
          items: [
            { cmyk: [0, 1, 0, 0], overprint: false },
            { cmyk: [0, 0, 1, 0], overprint: false },
          ],
        },
      ],
    },
    { cmyk: [0, 0, 0, 1], overprint: true },
  ],
});

describe('illustrator manual-check file set', () => {
  it('writes the PDFs and a checklist that names each of them', async () => {
    await withManualCheckSet(async (directory, names) => {
      await expect(readdir(directory)).resolves.toStrictEqual([...names, 'CHECKLIST.md']);
      const standard = await readFile(path.join(directory, '01-standard.pdf'));
      expect(new TextDecoder().decode(standard.subarray(0, 8))).toBe('%PDF-1.7');
      const checklist = await readFile(path.join(directory, 'CHECKLIST.md'), 'utf8');
      const listed = [...checklist.matchAll(/^- `([^`]+)`:/gmu)].map(match => match[1]);
      expect(listed).toStrictEqual(names);
    });
  });

  it.each([
    { case: 'the repository root', directory: repository },
    { case: 'a directory inside the repository', directory: path.join(repository, 'tmp-manual') },
    { case: 'a relative path inside the repository', directory: path.relative(process.cwd(), path.join(repository, 'scripts', 'tmp-manual')) },
  ])('refuses $case as the output directory', async ({ directory }) => {
    await expect(writeManualCheckSet(directory)).rejects.toThrow(/outside the repository/u);
  });

  it('writes the locked variant', async () => {
    await withManualCheckSet(async directory => {
      const locked = readIllustratorPdf(await readFile(path.join(directory, '07-locked.pdf')));
      expect(locked.document.layers.slice(-3)).toMatchObject([
        { name: 'Locked layer', locked: true },
        { name: 'Locked object', locked: false, items: [{ locked: true }] },
        { name: 'Locked and hidden', locked: true, visible: false },
      ]);
    });
  });

  it('writes the compound-path variant with its clipped raster', async () => {
    await withManualCheckSet(async directory => {
      const compound = readIllustratorPdf(await readFile(path.join(directory, '08-compound.pdf')));
      expect(compound.document.layers).toMatchObject([
        { name: 'Even-odd clip', items: [{ kind: 'clipGroup', clip: { fillRule: 'evenodd' }, items: [{ kind: 'raster' }] }] },
        { name: 'Compound fills', items: [{ geometry: { fillRule: 'nonzero' } }, { geometry: { fillRule: 'evenodd' } }] },
        { name: 'Compound die', items: [{ kind: 'path', geometry: { fillRule: 'nonzero' } }] },
      ]);
    });
  });

  it('writes the stroke-style variant with every style it lists', async () => {
    await withManualCheckSet(async directory => {
      const strokes = readIllustratorPdf(await readFile(path.join(directory, '09-stroke-styles.pdf')));
      const styles = strokes.document.layers.map(layer =>
        layer.items.map(item =>
          item.kind === 'path' && item.stroke !== undefined ? [item.stroke.cap, item.stroke.join, item.stroke.miterLimit, item.stroke.dash] : [],
        ),
      );
      const solid = { array: [], phase: 0 };
      const dash = { array: [11.3385826772, 8.5039370079], phase: 5.6692913386 };
      expect(styles).toStrictEqual([
        [
          ['butt', 'miter', 10, solid],
          ['butt', 'round', 10, solid],
          ['butt', 'bevel', 10, solid],
          ['butt', 'miter', 2, solid],
        ],
        [
          ['butt', 'miter', 10, dash],
          ['round', 'miter', 10, dash],
          ['projecting', 'miter', 10, dash],
        ],
      ]);
    });
  });

  // Each artboard reads back with its name and its corner and size in millimetres, and has its own page.
  it.each(['11-artboards.pdf', '25-artboards-17.ai'])('writes %s with every artboard it lists, one page each', async filename => {
    await withManualCheckSet(async directory => {
      const bytes = await readFile(path.join(directory, filename));
      const read = readIllustratorPdf(bytes);
      expect(read.document.artboards.map(({ x, y, width, height, name }) => [name, toMm(x), toMm(y), toMm(width), toMm(height)])).toStrictEqual([
        ['Front', 0, 0, 100, 70],
        ['Back', 120, -30, 60, 50],
        ['帯 ラベル', -10, 90, 80, 30],
      ]);
      expect(loadDocument(bytes).pageCount).toBe(3);
    });
  });

  it('writes the process-raster variant with a ramp and one plate on two layers, all tints of one swatch', async () => {
    await withManualCheckSet(async directory => {
      const { document } = readIllustratorPdf(await readFile(path.join(directory, '12-process-raster.pdf')));
      const tints = document.layers.map(({ name, opacity, items }) => {
        const [item] = items.flatMap(entry => (entry.kind === 'clipGroup' ? entry.items : [entry]));
        return {
          name,
          opacity,
          tint: item?.kind === 'raster' && item.color.space === 'process' ? item.color : undefined,
          alpha: item?.kind === 'raster' ? item.alpha : undefined,
        };
      });
      const [shadow, black, design, ramp, outline] = tints;
      const swatch = { name: 'C=0 M=0 Y=0 K=100', cmyk: [0, 0, 0, 1] };
      expect(tints.map(({ name, opacity, tint }) => [name, opacity, tint?.swatch])).toStrictEqual([
        ['影', 0.3, swatch],
        ['黒版', 1, swatch],
        ['絵柄', 1, undefined],
        ['Ramp', 1, swatch],
        ['Outline', 1, undefined],
      ]);
      expect(ramp?.tint?.samples).toStrictEqual(Uint8Array.from({ length: 16 }, (_, step) => step * 17));
      // The plate and its 30 % copy are the design's own soft edge.
      expect([black?.tint?.samples, black?.alpha, shadow?.tint?.samples]).toStrictEqual([design?.alpha, design?.alpha, design?.alpha]);
      expect(new Set(design?.alpha).size).toBeGreaterThan(8);
      expect(outline?.alpha).toBeUndefined();
    });
  });

  it('writes the placed-artwork variant as four clip groups of the converted design, the second turned a quarter', async () => {
    await withManualCheckSet(async directory => {
      const { document } = readIllustratorPdf(await readFile(path.join(directory, '15-placed-artwork.pdf')));
      const [layer] = document.layers;
      expect([layer?.name, layer?.items.map(summary)]).toStrictEqual([
        'Placed artwork',
        [
          placedCopy([16, 8], { x: 25, y: 75, width: 60, height: 30 }),
          // x' = 240 − y, y' = 20 + x: the ramp's box from 5 55 to 65 85 lands on 155 25 to 185 85.
          placedCopy([8, 16], { x: 155, y: 25, width: 30, height: 60 }),
          placedCopy([16, 8], { x: 25, y: 195, width: 60, height: 30 }),
          placedCopy([16, 8], { x: 145, y: 195, width: 60, height: 30 }),
        ],
      ]);
    });
  });

  it('writes the outlined-text variant as four groups of one path for each glyph with an outline, a glyph of several contours as one path, and a layer of converted text', async () => {
    await withManualCheckSet(async directory => {
      const { document } = readIllustratorPdf(await readFile(path.join(directory, '16-outlined-text.pdf')));
      const [layer, convertedLayer] = document.layers;
      // The placement's clip holding l, o and = filled black and stroked cyan, あ in magenta, and the yellow rectangle under the clip of o.
      expect([convertedLayer?.name, convertedLayer?.items.map(converted)]).toStrictEqual([
        'Converted text',
        [
          [
            1,
            [
              [1, 'nonzero', [0, 0, 0, 1], [[1, 0, 0, 0], 1]],
              [2, 'nonzero', [0, 0, 0, 1], [[1, 0, 0, 0], 1]],
              [2, 'nonzero', [0, 0, 0, 1], [[1, 0, 0, 0], 1]],
              [2, 'nonzero', [0, 1, 0, 0], undefined],
              [2, [[1, 'nonzero', [0, 0, 1, 0], undefined]]],
            ],
          ],
        ],
      ]);
      const black = [0, 0, 0, 1];
      const cyan = [1, 0, 0, 0];
      const magenta = [[0, 1, 0, 0], 1];
      expect([layer?.name, layer?.items.map(glyphPaths)]).toStrictEqual([
        'Outlined text',
        [
          // o, =, the mark below, the mark above, x and l, the marks drawn before their base.
          [
            [2, 'nonzero', black, undefined],
            [2, 'nonzero', black, undefined],
            [1, 'nonzero', black, undefined],
            [1, 'nonzero', black, undefined],
            [1, 'nonzero', black, undefined],
            [1, 'nonzero', black, undefined],
          ],
          [[2, 'nonzero', black, undefined]],
          [
            [2, 'nonzero', undefined, magenta],
            [2, 'nonzero', undefined, magenta],
          ],
          [
            [2, 'nonzero', cyan, undefined],
            [1, 'nonzero', cyan, undefined],
          ],
        ],
      ]);
    });
  });

  it('writes the compatibility 17 variants with the artwork of the files they name', async () => {
    await withManualCheckSet(async directory => {
      const read = async (name: string) => readIllustratorPdf(await readFile(path.join(directory, name)));
      const [tints, standard, tints17, standard17] = await Promise.all([
        read('12-process-raster.pdf'),
        read('01-standard.pdf'),
        read('13-compatibility-17.ai'),
        read('14-compatibility-17-spots.ai'),
      ]);
      expect([tints17.document, standard17.document]).toStrictEqual([tints.document, standard.document]);
      expect([tints17, standard17].map(({ compression, header }) => [compression.kind, header.get('%AI5_FileFormat')])).toStrictEqual([
        ['zlib', '13.0'],
        ['zlib', '13.0'],
      ]);
    });
  });

  it('writes the attached-page variant as a drawn page whose native copy reads back as its artwork, saved in full', async () => {
    await withManualCheckSet(async directory => {
      const bytes = await readFile(path.join(directory, '17-attached-page.ai'));
      const read = readIllustratorPdf(bytes);
      expect(read.document).toStrictEqual(normalizeModel(attachedPageManualCheckModel()));
      expect(read.skipped).toStrictEqual([]);
      expect(read.versions()).toStrictEqual({ containerVersion: 11, creatorVersion: 30, roundtripStreamType: 1, roundtripVersion: 17 });
      expect(read.compression.kind).toBe('zlib');
      expect(new TextDecoder().decode(bytes.subarray(0, 8))).toBe('%PDF-1.7');
      const loaded = loadDocument(bytes);
      expect([loaded.pageCount, loaded.structure.sections.length, loaded.catalog().has(pdfName('OCProperties').bytes)]).toStrictEqual([1, 1, false]);
    });
  });

  it('writes the non-printing layer variant, whose layers read back shown and printing as written', async () => {
    await withManualCheckSet(async (directory, names) => {
      expect(names).toContain('18-non-printing-layer.ai');
      const read = readIllustratorPdf(await readFile(path.join(directory, '18-non-printing-layer.ai')));
      // The last layer was given as not printing, and its native copy records it as printing because it is hidden.
      expect(read.document.layers.map(({ name, visible, printable }) => [name, visible, printable])).toStrictEqual([
        ['Hidden, prints', false, true],
        ['Hidden', false, true],
        ['Does not print', true, false],
        ['Prints', true, true],
      ]);
      expect(read.document).toStrictEqual(normalizeModel(nonPrintingLayerManualCheckModel()));
      expect(read.skipped).toStrictEqual([]);
    });
  });

  it('writes the blend-mode variant with each unconfirmed code in its group trailer, which the reader leaves out, and the other groups under their modes', async () => {
    await withManualCheckSet(async (directory, names) => {
      expect(names).toContain('19-blend-modes.pdf');
      const read = readIllustratorPdf(await readFile(path.join(directory, '19-blend-modes.pdf')));
      const native = latin1.decode(read.native);
      // Each code replaces the one trailer that the opacity marking its group gave, and no marking opacity is left.
      expect(['4', '5', '8', '9'].map(code => occurrences(native, `U\r${code} 1 0 0 0 Xy\r0 0 Xd\r6 () XW\r`))).toStrictEqual([1, 1, 1, 1]);
      expect(['0.996', '0.997', '0.998', '0.999'].map(opacity => occurrences(native, ` ${opacity} `))).toStrictEqual([0, 0, 0, 0]);
      const model = blendManualCheckModel();
      const kept = { ...model, layers: model.layers.map(layer => (layer.name.endsWith(' raw') ? { ...layer, items: [] } : layer)) };
      expect(read.document).toStrictEqual(normalizeModel(kept));
      expect(read.skipped).toStrictEqual([{ kind: 'object-transparency', count: 4, firstOffset: native.indexOf('0 Ae\ru\r', native.indexOf('(4 raw) Ln')) }]);
      // The clipping path after the group under Multiply carries the neutral line.
      expect(native).toContain('U\r1 0.5 0 0 0 Xy\r0 0 Xd\r6 () XW\r4 As\r0 1 0 0 0 Xy\r');
    });
  });

  it('writes the registration variant, which lists the registration swatch once and reads back with its registration paints', async () => {
    await withManualCheckSet(async (directory, names) => {
      expect(names).toContain('20-registration.pdf');
      const read = readIllustratorPdf(await readFile(path.join(directory, '20-registration.pdf')));
      const native = latin1.decode(read.native);
      expect(occurrences(native, '%%CMYKProcessColor: 1 1 1 1 ([Registration])\r')).toBe(1);
      expect(occurrences(native, '0 0 Pb\r1 1 1 1 ([Registration]) 0 Xs\r([Registration])\rPc\r')).toBe(1);
      expect(read.document).toStrictEqual(normalizeModel(registrationManualCheckModel()));
      expect(read.document.layers[1]?.items.map(item => (item.kind === 'path' ? [item.fill?.paint, item.stroke?.paint] : []))).toStrictEqual([
        ...Array.from({ length: 4 }, () => [undefined, { kind: 'registration', tint: 1 }]),
        [{ kind: 'registration', tint: 1 - 0.7 }, undefined],
        [undefined, { kind: 'registration', tint: 1 }],
      ]);
      expect(read.skipped).toStrictEqual([]);
    });
  });

  it('writes the matrix-raster variant, which reads back with each raster placed as written', async () => {
    await withManualCheckSet(async (directory, names) => {
      expect(names).toContain('21-matrix-rasters.pdf');
      const read = readIllustratorPdf(await readFile(path.join(directory, '21-matrix-rasters.pdf')));
      expect(read.document).toStrictEqual(normalizeModel(matrixRasterManualCheckModel()));
      expect(read.skipped).toStrictEqual([]);
    });
  });

  it('writes the gradient variant, attached to a drawn page, which reads back with its gradients', async () => {
    await withManualCheckSet(async (directory, names) => {
      expect(names).toContain('22-gradients.ai');
      const read = readIllustratorPdf(await readFile(path.join(directory, '22-gradients.ai')));
      expect(read.document).toStrictEqual(normalizeModel(gradientManualCheckModel()));
      expect(read.skipped).toStrictEqual([]);
      // Seven definitions: the first is used twice and the unnamed one takes the default name.
      expect(latin1.decode(read.native)).toContain('\r7 Bn\r');
      expect(latin1.decode(read.native)).toContain('\r%AI5_BeginGradient: (Unnamed gradient)\r');
    });
  });

  it('attaches radial, transparency and raster checks with distinct layers of the same name', async () => {
    await withManualCheckSet(async directory => {
      const radial = readIllustratorPdf(await readFile(path.join(directory, '23-radial.ai')));
      const objects = readIllustratorPdf(await readFile(path.join(directory, '24-objects.ai')));
      expect(radial.document).toStrictEqual(normalizeModel(radialManualCheckModel()));
      expect(objects.document).toStrictEqual(normalizeModel(objectManualCheckModel()));
      expect(radial.skipped).toStrictEqual([]);
      expect(objects.skipped).toStrictEqual([]);
      expect(
        radial.document.layers.map(layer =>
          layer.items.map(item => (item.kind === 'path' && item.fill?.paint.kind === 'gradient' ? item.fill.paint.gradient.name : undefined)),
        ),
      ).toStrictEqual([['Farbverlauf', 'Farbverlauf 2']]);
      expect(objects.document.layers.map(layer => layer.name)).toStrictEqual(['Art', 'Art']);
      expect(
        objects.document.layers.flatMap(layer =>
          layer.items.map(item => (item.kind === 'raster' ? [item.color.space, item.alpha, item.transparency] : item.kind)),
        ),
      ).toStrictEqual([
        ['gray', undefined, undefined],
        ['spot', Uint8Array.of(255, 192, 128, 64), { blendMode: 'Multiply', opacity: 0.7, alphaIsShape: true }],
        'path',
      ]);
    });
  });

  it('writes the open-path variant with every open subpath, cap and join it lists', async () => {
    await withManualCheckSet(async directory => {
      const open = readIllustratorPdf(await readFile(path.join(directory, '10-open-paths.pdf')));
      const describeItem = (item: Item): ReadonlyArray<unknown> => {
        if (item.kind === 'path') {
          return [item.geometry.subpaths.map(subpath => subpath.closed), item.fill !== undefined, item.stroke?.cap, item.stroke?.join];
        }
        return item.kind === 'clipGroup' ? [item.clip.subpaths.map(subpath => subpath.closed), item.items.map(describeItem)] : [];
      };
      expect(open.document.layers.map(layer => [layer.name, layer.items.map(describeItem)])).toStrictEqual([
        [
          'Open strokes',
          [
            [[false], false, 'butt', 'miter'],
            [[false], false, 'round', 'round'],
            [[false], false, 'projecting', 'bevel'],
          ],
        ],
        [
          'Open fills',
          [
            [[false], true, undefined, undefined],
            [[false], true, 'butt', 'miter'],
          ],
        ],
        ['Open clip', [[[false], [[[true], true, undefined, undefined]]]]],
      ]);
    });
  });

  it('keeps identical native artwork across compression variants that differ in their frames', async () => {
    await withManualCheckSet(async directory => {
      const [standard, contentSize, rawBlocks] = await Promise.all(
        ['01-standard.pdf', '02-content-size.pdf', '04-raw-blocks.pdf'].map(async name => container(directory, name)),
      );
      if (standard === undefined || contentSize === undefined || rawBlocks === undefined) {
        throw new Error('a compression variant is missing');
      }
      expect([contentSize.native, rawBlocks.native]).toStrictEqual([standard.native, standard.native]);
      // RFC 8878, 3.1.1.1.1: 0xa0 sets a 4-byte Frame_Content_Size and the Single_Segment_flag, which drops the 1-byte Window_Descriptor.
      expect([standard.compression, contentSize.compression]).toStrictEqual([
        { kind: 'zstandard', frameHeaderDescriptor: 0, windowDescriptor: 0x58 },
        { kind: 'zstandard', frameHeaderDescriptor: 0xa0, windowDescriptor: undefined },
      ]);
      expect(total(contentSize.blockLengths)).toBe(total(standard.blockLengths) + 3);
      // RFC 8878, 3.1.1 and 3.1.1.2: a 6-byte header, then one 3-byte header per raw block of at most 128 KiB, each carrying its bytes unchanged.
      const length = standard.native.length;
      expect(total(rawBlocks.blockLengths)).toBe(WRAPPER_LENGTH + 6 + 3 * Math.ceil(length / RAW_BLOCK_SIZE) + length);
      expect(total(standard.blockLengths)).toBeLessThan(total(rawBlocks.blockLengths));
    });
  });

  it('writes the top-left variant with the top-left native origin', async () => {
    await withManualCheckSet(async directory => {
      const origins = await Promise.all(
        ['01-standard.pdf', '05-top-left.pdf'].map(async name => readIllustratorPdf(await readFile(path.join(directory, name))).nativeOrigin),
      );
      expect(origins).toStrictEqual(['artboard-bottom-left', 'artboard-top-left']);
    });
  });

  it('writes the unequal-dates variant as an incremental update of the standard file with a newer page date', async () => {
    await withManualCheckSet(async directory => {
      const standardBytes = await readFile(path.join(directory, '01-standard.pdf'));
      const unequalBytes = await readFile(path.join(directory, '06-unequal-dates.pdf'));
      const [standard, unequal] = [readIllustratorContainer(standardBytes), readIllustratorContainer(unequalBytes)];
      expect(standard.pageDate).toStrictEqual(standard.applicationDate);
      expect(unequal.applicationDate).toStrictEqual(standard.applicationDate);
      expect(unequal.pageDate).not.toStrictEqual(unequal.applicationDate);
      // ISO 32000-1:2008, 7.5.6: an incremental update appends to the original file and leaves its bytes unchanged.
      expect(unequalBytes.length).toBeGreaterThan(standardBytes.length);
      expect(unequalBytes.subarray(0, standardBytes.length)).toStrictEqual(standardBytes);
    });
  });
});

describe('the repository boundary', () => {
  const root = path.resolve('/work/repo');

  it.each([
    { case: 'the root itself', target: '/work/repo', inside: true },
    { case: 'a child', target: '/work/repo/scripts', inside: true },
    { case: 'a nested child', target: '/work/repo/scripts/out/set', inside: true },
    { case: 'a child whose name starts with two dots', target: '/work/repo/..hidden', inside: true },
    { case: 'a sibling whose name starts with the root name', target: '/work/repo-manual-check-1', inside: false },
    { case: 'a sibling inside which the root name is a prefix of a directory', target: '/work/repository/scripts', inside: false },
    { case: 'the parent', target: '/work', inside: false },
    { case: 'an unrelated path', target: '/elsewhere/repo', inside: false },
    { case: 'a path with dot-dot segments that resolves inside', target: '/work/repo/scripts/../docs', inside: true },
    { case: 'a path with dot-dot segments that resolves outside', target: '/work/repo/../repo-copy', inside: false },
    { case: 'a path with dot-dot segments that leaves and re-enters the root', target: '/work/other/../repo/scripts', inside: true },
  ])('treats $case as inside: $inside', ({ target, inside }) => {
    expect(isInsideDirectory(root, path.resolve(target))).toBe(inside);
  });

  it('resolves a relative target against the working directory', () => {
    expect(isInsideDirectory(root, path.relative(process.cwd(), '/work/repo/scripts'))).toBe(true);
    expect(isInsideDirectory(root, path.relative(process.cwd(), '/work/repo-manual-check-1'))).toBe(false);
  });
});

interface FrameFacts {
  readonly magic: Uint8Array;
  readonly descriptor: number | undefined;
  readonly contentSize: number;
  readonly decoded: Uint8Array;
}

const frameFacts = (native: Uint8Array): FrameFacts => {
  const frame = contentSizeFrame(native);
  return {
    magic: frame.subarray(0, 4),
    descriptor: frame.at(4),
    contentSize: new DataView(frame.buffer, frame.byteOffset, frame.byteLength).getUint32(5, true),
    decoded: new Uint8Array(zstdDecompressSync(frame)),
  };
};

describe('content-size frame', () => {
  // RFC 8878, 3.1.1: the magic number 0xFD2FB528 is stored little-endian.
  const magic = Uint8Array.of(0x28, 0xb5, 0x2f, 0xfd);

  it.each([
    { case: 'the manual-check native data', native: writeNative(manualCheckModel()).bytes },
    { case: 'no data', native: new Uint8Array(0) },
    { case: 'data longer than one block', native: Uint8Array.from({ length: 300_000 }, (_, index) => index % 251) },
  ])('declares the content size of $case and decodes to it', ({ native }) => {
    const { decoded, ...facts } = frameFacts(native);
    expect(facts).toStrictEqual({ magic, descriptor: 0xa0, contentSize: native.length });
    expect(comparison(decoded, native)).toStrictEqual([native.byteLength, -1]);
  });

  describe('properties', () => {
    const bytes = fc.oneof(
      fc.uint8Array({ maxLength: 4096 }),
      fc.array(fc.integer({ min: 0, max: 3 }), { maxLength: 4096 }).map(values => Uint8Array.from(values)),
    );

    it('decodes to the input and declares its length', async () => {
      await fc.assert(
        fc.property(bytes, native => {
          expect(frameFacts(native)).toStrictEqual({ magic, descriptor: 0xa0, contentSize: native.length, decoded: native });
        }),
      );
    });
  });
});

// A stand-in for an Illustrator export: the generated native data with every structure the diagnostic ladder transplants planted in it.
const planted = {
  plugins: '%AI5_Begin_NonPrinting\rsynthetic plugin groups\r%AI5_End_NonPrinting--\r',
  artStyles: '%AI5_Begin_NonPrinting\rsynthetic art styles\r%AI5_End_NonPrinting--\r',
  styleList: '%AI5_Begin_NonPrinting\rsynthetic art style list\r%AI5_End_NonPrinting--\r',
  symbolList: '%AI5_Begin_NonPrinting\rsynthetic symbol list\r%AI5_End_NonPrinting--\r',
  registration: '1 1 1 1 ([Registration]) 0 1 synthetic Pc\r',
  registrationComment: '%%CMYKProcessColor: 1 1 1 1 ([Registration])\r',
  textDocument: '%AI11_BeginTextDocument\r/SyntheticText 1 2 /RulerOrigin ,\r%AI11_EndTextDocument\r',
  documentData: '%_/SyntheticSourceData ,\r',
  creator: '%%Creator: Synthetic Illustrator\r',
} as const;

const plant = (native: string, target: string, addition: string): string => {
  if (!native.includes(target)) {
    throw new Error(`the generated native data has no ${target}`);
  }
  return native.replace(target, `${target}${addition}`);
};

const syntheticExportNative = (): string => {
  let native = latin1.decode(writeNative(manualCheckModel()).bytes);
  native = native.replace('%%Creator: @pdfwright/illustrator\r', planted.creator);
  native = plant(native, '%%BeginSetup\r', `${planted.plugins}${planted.artStyles}${planted.styleList}${planted.symbolList}`);
  native = plant(native, '%AI5_BeginPalette\r', planted.registration);
  native = native.replace('%%EndComments\r', `${planted.registrationComment}%%EndComments\r`);
  native = native.replace('%%EndSetup\r', `${planted.textDocument}%%EndSetup\r`);
  return plant(native, '%AI9_BeginDocumentData\r', planted.documentData);
};

const exportPdf = (native: string): Uint8Array => {
  const model = manualCheckModel();
  const document = createDocument();
  const pages = drawPage(document, model, prepareDocument(model));
  const bytes = Buffer.from(native, 'latin1');
  const endComments = '%%EndComments\r';
  attachPrivateData(document, pages, {
    native: { bytes, metaDataLength: native.indexOf(endComments) + endComments.length },
    lastModified: model.lastModified,
    options: { compression: 'zstandard' },
  });
  return document.save().toBytes();
};

const diagnosticNames = [
  'diagnostic-01-plugin-groups.pdf',
  'diagnostic-02-art-styles.pdf',
  'diagnostic-03-art-style-list.pdf',
  'diagnostic-04-symbol-list.pdf',
  'diagnostic-05-registration.pdf',
  'diagnostic-06-text-document.pdf',
  'diagnostic-07-document-data.pdf',
  'diagnostic-08-creator.pdf',
  'diagnostic-09-indirect-dictionary.pdf',
] as const;

interface LadderStep {
  readonly nonPrinting: number;
  readonly registration: boolean;
  readonly textDocument: boolean;
  readonly sourceDocumentData: boolean;
  readonly creator: string;
  readonly illustratorPieceKind: string | undefined;
}

const documentData = (native: string): string => /%AI9_BeginDocumentData\r[\s\S]*?%AI9_EndDocumentData\r/u.exec(native)?.[0] ?? '';
const generatedDocumentData = documentData(latin1.decode(writeNative(manualCheckModel()).bytes));

// Facts that hold for any export the ladder starts from, read back from each written file.
const ladderStep = (pdf: Uint8Array): LadderStep => {
  const native = latin1.decode(readIllustratorContainer(pdf).native);
  const loaded = loadDocument(pdf);
  const pageObject = loaded.get(loaded.page(0).reference);
  // ISO 32000-1:2008, 14.5: the page's PieceInfo dictionary holds the Illustrator page-piece dictionary.
  const pieceInfo = pageObject.kind === 'dictionary' ? pageObject.entries.get(pdfName('PieceInfo').bytes) : undefined;
  return {
    nonPrinting: occurrences(native, '%AI5_Begin_NonPrinting\r'),
    registration: native.includes('%%CMYKProcessColor:'),
    textDocument: native.includes('%AI11_BeginTextDocument\r'),
    sourceDocumentData: documentData(native) !== generatedDocumentData,
    creator: /%%Creator:[^\r]*\r/u.exec(native)?.[0] ?? '',
    illustratorPieceKind: pieceInfo?.kind === 'dictionary' ? pieceInfo.entries.get(pdfName('Illustrator').bytes)?.kind : undefined,
  };
};

const expectedSteps = (sourceCreator: string): Array<LadderStep> => {
  const generated = '%%Creator: @pdfwright/illustrator\r';
  return [1, 2, 3, 4, 5, 6, 7, 8, 9].map(step => ({
    nonPrinting: Math.min(step, 4),
    registration: step >= 5,
    textDocument: step >= 6,
    sourceDocumentData: step >= 7,
    creator: step >= 8 ? sourceCreator : generated,
    illustratorPieceKind: step === 9 ? 'reference' : 'dictionary',
  }));
};

const readLadder = async (directory: string): Promise<Array<Uint8Array>> =>
  Promise.all(diagnosticNames.map(async name => readFile(path.join(directory, name))));

describe('illustrator diagnostic ladder', () => {
  it('adds one transplanted structure per file, cumulatively, from the export it reads', async () => {
    await inTemporaryDirectory('pdfwright-illustrator-exports-', async root => {
      await writeFile(path.join(root, 'source.pdf'), exportPdf(syntheticExportNative()));
      vi.stubEnv('PDFWRIGHT_ADOBE_EXPORTS_DIR', root);
      const output = path.join(root, 'ladder');
      await expect(writeDiagnosticLadder(output, 'source.pdf')).resolves.toStrictEqual(diagnosticNames);
      const files = await readLadder(output);
      expect(files.map(ladderStep)).toStrictEqual(expectedSteps(planted.creator));
      const additions = [
        [planted.plugins],
        [planted.artStyles],
        [planted.styleList],
        [planted.symbolList],
        [planted.registration, planted.registrationComment],
        ['/SyntheticText '],
        [planted.documentData],
        [planted.creator],
        [],
      ];
      const present = files.map(pdf => {
        const native = latin1.decode(readIllustratorContainer(pdf).native);
        return additions.map(parts => parts.length > 0 && parts.every(part => native.includes(part)));
      });
      expect(present).toStrictEqual(diagnosticNames.map((_, file) => additions.map((parts, step) => parts.length > 0 && step <= file)));
      const rewritten = files.slice(5).map(pdf => latin1.decode(readIllustratorContainer(pdf).native));
      for (const native of rewritten) {
        expect(native).not.toContain('1 2 /RulerOrigin ,');
        expect(native).toMatch(/\/SyntheticText \d+(?:\.\d+)? \d+(?:\.\d+)? \/RulerOrigin ,/u);
      }
    });
  });

  it.each([
    { case: 'no Setup section', native: (): string => syntheticExportNative().replace('%%BeginSetup\r', ''), marker: '%%BeginSetup' },
    { case: 'no NonPrinting blocks', native: (): string => latin1.decode(writeNative(manualCheckModel()).bytes), marker: '%AI5_Begin_NonPrinting' },
    { case: 'no text document', native: (): string => syntheticExportNative().replace(planted.textDocument, ''), marker: '%AI11_BeginTextDocument' },
  ])('refuses an export with $case and names the missing marker', async ({ native, marker }) => {
    await inTemporaryDirectory('pdfwright-illustrator-exports-', async root => {
      await writeFile(path.join(root, 'source.pdf'), exportPdf(native()));
      vi.stubEnv('PDFWRIGHT_ADOBE_EXPORTS_DIR', root);
      await expect(writeDiagnosticLadder(path.join(root, 'ladder'), 'source.pdf')).rejects.toThrow(`diagnostic marker is absent: ${marker}`);
    });
  });

  it('requires the exports directory variable', async () => {
    vi.stubEnv('PDFWRIGHT_ADOBE_EXPORTS_DIR', undefined);
    await inTemporaryDirectory('pdfwright-illustrator-ladder-', async directory => {
      await expect(writeDiagnosticLadder(directory, 'source.pdf')).rejects.toThrow(/PDFWRIGHT_ADOBE_EXPORTS_DIR is required/u);
    });
  });

  it.each([
    { case: 'a parent-directory path', relative: '../source.pdf' },
    { case: 'a sibling directory that shares the name as a prefix', relative: '../exports-evil/source.pdf' },
    { case: 'an absolute path', relative: '/etc/source.pdf' },
    { case: 'the directory itself', relative: '' },
  ])('refuses an export given as $case', async ({ relative }) => {
    await inTemporaryDirectory('pdfwright-illustrator-exports-', async parent => {
      const root = path.join(parent, 'exports');
      await mkdir(root);
      vi.stubEnv('PDFWRIGHT_ADOBE_EXPORTS_DIR', root);
      await expect(writeDiagnosticLadder(path.join(parent, 'ladder'), relative)).rejects.toThrow(/inside PDFWRIGHT_ADOBE_EXPORTS_DIR/u);
    });
  });

  it.each([
    { case: 'the repository root', directory: repository },
    { case: 'a directory inside the repository', directory: path.join(repository, 'tmp-diagnostic') },
  ])('refuses $case as the output directory', async ({ directory }) => {
    await inTemporaryDirectory('pdfwright-illustrator-exports-', async root => {
      vi.stubEnv('PDFWRIGHT_ADOBE_EXPORTS_DIR', root);
      await expect(writeDiagnosticLadder(directory, 'source.pdf')).rejects.toThrow(/outside the repository/u);
    });
  });

  it.skipIf(exportsDirectory === undefined)('writes diagnostic transplants of the local export to an external directory', async () => {
    await inTemporaryDirectory('pdfwright-illustrator-ladder-', async directory => {
      const sourceNative = latin1.decode(readIllustratorContainer(await readFile(path.resolve(exportsDirectory ?? '', ladderSource))).native);
      const sourceCreator = /%%Creator:[^\r]*\r/u.exec(sourceNative)?.[0] ?? '';
      await expect(writeDiagnosticLadder(directory, ladderSource)).resolves.toStrictEqual(diagnosticNames);
      const files = await readLadder(directory);
      expect(files.map(ladderStep)).toStrictEqual(expectedSteps(sourceCreator));
    });
  });
});

interface CommandResult {
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

const runCommand = (directory: string | undefined, ...rest: ReadonlyArray<string>): CommandResult => {
  const result = spawnSync(execPath, [script, ...(directory === undefined ? [] : [directory]), ...rest], { encoding: 'utf8' });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
};

describe('manual-check command line', () => {
  it('writes the file set and prints the output directory', async () => {
    await inTemporaryDirectory('pdfwright-illustrator-manual-', async directory => {
      const output = path.join(directory, 'set');
      expect(runCommand(output)).toMatchObject({ status: 0, stdout: `${output}\n` });
      await expect(readdir(output)).resolves.toContain('CHECKLIST.md');
    });
  });

  it('asks for an output directory when none is given', () => {
    const result = runCommand(undefined);
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('provide an output directory');
  });

  it.each([
    { case: 'an unknown flag', rest: ['--transplant'] },
    { case: 'an unknown flag with a path', rest: ['--transplant', 'source.pdf'] },
    { case: 'the transplant flag without a path', rest: ['--transplant-from'] },
  ])('refuses $case', async ({ rest }) => {
    await inTemporaryDirectory('pdfwright-illustrator-manual-', directory => {
      const result = runCommand(path.join(directory, 'set'), ...rest);
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain('use --transplant-from');
      return Promise.resolve();
    });
  });
});
