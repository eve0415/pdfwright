import type { IllustratorDocument, PathItem } from '../model/illustratorDocument.ts';
import type { NativeRecord } from '../read/nativeTokenizer.ts';
import type { ContainerFacts } from './readIllustratorPdf.ts';
import type { PdfObject } from '@pdfwright/core';

import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { env, stdout } from 'node:process';

import { loadDocument, mm, pdfDate, pdfName } from '@pdfwright/core';
import { describe, expect, it } from 'vitest';

import { readIllustratorExportManifest } from '../../../../scripts/illustratorExports.ts';
import { readIllustratorPdf as readPublicIllustratorPdf } from '../index.ts';
import { tokenizeNative } from '../read/nativeTokenizer.ts';
import { writeIllustratorPdf } from '../writeIllustratorPdf.ts';

import { decodeZstandard } from './decodeZstandard.ts';
import { endCommentsLength } from './endComments.ts';
import { artboardManualCheckModel, openPathManualCheckModel, strokeManualCheckModel } from './manualCheckModel.ts';
import { normalizeModel } from './normalizeModel.ts';
import { readIllustratorContainer, readIllustratorPdf } from './readIllustratorPdf.ts';

const exportsDirectory = env['PDFWRIGHT_ADOBE_EXPORTS_DIR'];
if (exportsDirectory === undefined) {
  stdout.write('Local Illustrator structure comparison not run: PDFWRIGHT_ADOBE_EXPORTS_DIR is unset.\n');
}

const manifest = exportsDirectory === undefined ? undefined : await readIllustratorExportManifest(exportsDirectory);
const samples = manifest?.samples ?? [];
const lockSample = manifest?.lockSample ?? '';
const strokeSample = manifest?.strokeSample ?? '';
const openPathSample = manifest?.openPathSample ?? '';
const artboardSample = manifest?.artboardSample ?? '';

const localSource = async (file: string): Promise<Uint8Array> => {
  if (exportsDirectory === undefined) {
    throw new Error('PDFWRIGHT_ADOBE_EXPORTS_DIR is unset');
  }
  return readFile(path.join(exportsDirectory, file));
};
const textLines = (records: ReadonlyArray<NativeRecord>): Array<string> => records.flatMap(record => (record.kind === 'line' ? [record.text] : []));
const stableKeys = (facts: ContainerFacts): Array<string> => facts.privateKeys.filter(name => !/^AI(?:PDF)?PrivateData\d+$/u.test(name));
const cropDeviation = (lines: ReadonlyArray<string>, widthMm: number, heightMm: number): number => {
  const crop = lines
    .find(line => line.startsWith('%AI3_Cropmarks: '))
    ?.slice('%AI3_Cropmarks: '.length)
    .split(' ')
    .map(Number);
  const width = mm(widthMm);
  const height = mm(heightMm);
  const expected = [0, 0, Number(width.numerator) / Number(width.denominator), Number(height.numerator) / Number(height.denominator)];
  return Math.max(...expected.map((value, index) => Math.abs(value - (crop?.[index] ?? Number.POSITIVE_INFINITY))));
};

const lockFields = (lines: ReadonlyArray<string>): Map<string, { readonly layer: string; readonly state: ReadonlyArray<string> }> => {
  const fields = new Map<string, { readonly layer: string; readonly state: ReadonlyArray<string> }>();
  const starts = lines.flatMap((line, index) => (line === '%AI5_BeginLayer' ? [index] : []));
  for (const start of starts) {
    const end = lines.findIndex((line, index) => index > start && (line === '%AI5_BeginLayer' || line === '%AI5_EndLayer--'));
    const lb = lines[start + 1]?.split(' ');
    const name = lines[start + 2];
    if (end === -1 || lb?.[14] !== 'Lb' || name === undefined || !name.endsWith(') Ln')) {
      throw new Error('invalid native layer lock structure');
    }
    const beforeItem = lines.slice(start + 3, end);
    const itemIndex = beforeItem.findIndex(line => /^\d+ As$/u.test(line));
    const state = (itemIndex === -1 ? beforeItem : beforeItem.slice(0, itemIndex)).filter(line => /^[01] (?:A|Xw)$/u.test(line));
    fields.set(name.slice(1, -4), { layer: [lb[0], lb[2], lb[6]].join(' '), state });
  }
  return fields;
};

// A line that sets any of the line cap, line join, line width, miter limit and dash, as the reader reads it.
const STYLE_LINE = /^(?:\S+\s+[JjwM]|\[[^\]]*\]\s*\S+\s+d)(?:\s+(?:\S+\s+[JjwM]|\[[^\]]*\]\s*\S+\s+d))*$/u;
const PATH_ENDINGS = new Set(['f', 'F', 's', 'S', 'b', 'B']);
const STYLE_SETTING = /(\[[^\]]*\]\s*\S+|\S+)\s+([JjwMd])(?=\s|$)/gu;
// For each painted path object in the layers, in order, the stroke style in effect at its painting operator, as [operator, operands] in the order J, j, w, M, d: Illustrator writes only the values that change from one path to the next.
const strokeStyles = (lines: ReadonlyArray<string>): Array<Array<readonly [string, string | undefined]>> => {
  const styles: Array<Array<readonly [string, string | undefined]>> = [];
  const current = new Map<string, string>();
  const setupEnd = lines.indexOf('%%EndSetup');
  if (setupEnd === -1) {
    throw new Error('native data has no %%EndSetup');
  }
  for (const line of lines.slice(setupEnd)) {
    if (STYLE_LINE.test(line)) {
      for (const [, operands = '', operator = ''] of line.matchAll(STYLE_SETTING)) {
        current.set(operator, operands);
      }
    } else if (PATH_ENDINGS.has(line)) {
      styles.push(['J', 'j', 'w', 'M', 'd'].map(operator => [operator, current.get(operator)]));
    }
  }
  return styles;
};

// The anchor count and the operators that end each path object in the layers, in order: an `N As` line, then a painting operator or the clipping lines h W n and H W N, so a closed and an open subpath end differently and the count of anchors written for each is compared with Illustrator's.
const PATH_ENDING_LINES = new Set([...PATH_ENDINGS, 'h', 'H', 'W', 'n', 'N']);
const ANCHOR_COUNT_LINE = /^\d+ As$/u;
const pathEndings = (lines: ReadonlyArray<string>): Array<string> => {
  const setupEnd = lines.indexOf('%%EndSetup');
  if (setupEnd === -1) {
    throw new Error('native data has no %%EndSetup');
  }
  return lines.slice(setupEnd).filter(line => PATH_ENDING_LINES.has(line) || ANCHOR_COUNT_LINE.test(line));
};

// Illustrator writes some coordinates with more digits than native precision keeps, so every fraction is compared at nine digits.
const rounded = (line: string): string => line.replaceAll(/-?\d+\.\d+/gu, number => String(Number(Number(number).toFixed(9))));
// Each artboard's dictionary as its values by key, since Illustrator orders the keys its own way, without the identifier's, which the package derives from the layers' bytes; the header comments and the CropAreaActive line that name an artboard; and for each page the keys of its PieceInfo dictionary and whether its application data is the first page's, named by reference.
// %AI3_TemplateBox is left out, since Illustrator replaces it when it saves a file of the package again, one of a single artboard too.
const ARTBOARD_HEADER_KEYS = ['%AI3_Cropmarks:', '%%PageOrigin:', '%AI3_TileBox:'];
const latin1 = new TextDecoder('latin1');
const artboardStructure = (pdf: Uint8Array) => {
  const lines = textLines(tokenizeNative(readIllustratorContainer(pdf).native)).map(rounded);
  const end = lines.indexOf('%_; (ArtboardArray) ,');
  const start = lines.lastIndexOf('%_/Array :', end);
  if (start === -1 || end === -1) {
    throw new Error('native data has no artboard array');
  }
  const artboards: Array<Record<string, string>> = [];
  let value: Array<string> = [];
  for (const line of lines.slice(start + 1, end)) {
    const key = /\((\w+)\) ,$/u.exec(line);
    if (line === '%_/Dictionary :') {
      artboards.push({});
    } else if (key === null) {
      value.push(line);
    } else {
      Object.assign(artboards.at(-1) ?? {}, { [key[1] ?? '']: key[1] === 'ArtboardUUID' ? '' : [...value, line].join('\n') });
      value = [];
    }
    if (line === '%_; ,') {
      value = [];
    }
  }
  const loaded = loadDocument(pdf);
  const resolved = (entry: PdfObject | undefined): PdfObject | undefined => (entry?.kind === 'reference' ? loaded.get(entry) : entry);
  const applications = Array.from({ length: loaded.pageCount }, (_, index) => {
    const page = loaded.get(loaded.page(index).reference);
    const pieceInfo = page.kind === 'dictionary' ? resolved(page.entries.get(pdfName('PieceInfo').bytes)) : undefined;
    return pieceInfo?.kind === 'dictionary' ? [...pieceInfo.entries.entries()].map(([key, entry]) => [latin1.decode(key), entry] as const) : [];
  });
  const [[[, first] = []] = []] = applications;
  const shared = first?.kind === 'reference' ? `${String(first.objectNumber)} ${String(first.generation)}` : undefined;
  return {
    artboards,
    header: lines.filter(line => ARTBOARD_HEADER_KEYS.some(key => line.startsWith(key))),
    cropArea: lines.filter(line => line.endsWith('/Int (CropAreaActive) ,')),
    pieceInfo: applications.map(entries =>
      entries.map(([key, entry]) => [key, entry.kind === 'reference' && `${String(entry.objectNumber)} ${String(entry.generation)}` === shared]),
    ),
  };
};

const rectangle: PathItem = {
  kind: 'path',
  geometry: {
    subpaths: [
      {
        start: [0, 0],
        segments: [
          { kind: 'line', to: [10, 0] },
          { kind: 'line', to: [10, 10] },
          { kind: 'line', to: [0, 10] },
        ],
      },
    ],
  },
  fill: { paint: { kind: 'process', cmyk: [0, 0, 0, 1] } },
};
const lockedModel: IllustratorDocument = {
  artboards: [{ width: mm(100), height: mm(70) }],
  bleed: mm(3),
  layers: [
    { name: 'Unlocked', items: [rectangle] },
    { name: 'Sublayer parent', items: [] },
    { name: 'Locked and hidden', locked: true, visible: false, items: [rectangle] },
    { name: 'Locked object', items: [{ ...rectangle, locked: true }] },
    { name: 'Locked layer', locked: true, items: [rectangle] },
  ],
  lastModified: pdfDate({ year: 2026, month: 9, day: 29, hour: 0, minute: 0, second: 0, offset: 'Z' }),
};

describe('local Illustrator structure comparison', () => {
  it.skipIf(lockSample === '')('matches Illustrator layer and object lock fields', async () => {
    const observedContainer = readIllustratorContainer(await localSource(lockSample));
    const writtenContainer = readIllustratorContainer(writeIllustratorPdf(lockedModel));
    const observed = textLines(tokenizeNative(observedContainer.native));
    const written = textLines(tokenizeNative(writtenContainer.native));
    const sourceFields = lockFields(observed);
    const writtenFields = lockFields(written);
    for (const [name, fields] of writtenFields) {
      expect(fields).toStrictEqual(sourceFields.get(name));
    }
    expect(sourceFields.get('Locked sublayer')).toMatchObject({ layer: '1 0 1', state: ['1 A', '0 Xw', '0 A'] });
    expect(observed.find(line => line.startsWith('%AI5_OpenViewLayers: '))).toBe('%AI5_OpenViewLayers: 37277');
    expect(written.find(line => line.startsWith('%AI5_OpenViewLayers: '))).toBe('%AI5_OpenViewLayers: 37277');
  });

  // The save is the stroke-style manual-check file opened and saved again by Illustrator with editing capabilities, so its paths are the ones the model writes, in the same order.
  it.skipIf(strokeSample === '')('matches the stroke style Illustrator gives each path', async () => {
    const observed = strokeStyles(textLines(tokenizeNative(readIllustratorContainer(await localSource(strokeSample)).native)));
    const written = strokeStyles(textLines(tokenizeNative(readIllustratorContainer(writeIllustratorPdf(strokeManualCheckModel())).native)));
    expect(new Set(written.map(style => JSON.stringify(style))).size).toBe(7);
    expect(observed).toStrictEqual(written);
  });

  // The save is the open-path manual-check file opened and saved again by Illustrator with editing capabilities, so its path objects are the ones the model writes, in the same order.
  it.skipIf(openPathSample === '')('matches Illustrator anchor counts and path-ending operators path by path', async () => {
    const observed = pathEndings(textLines(tokenizeNative(readIllustratorContainer(await localSource(openPathSample)).native)));
    const written = pathEndings(textLines(tokenizeNative(readIllustratorContainer(writeIllustratorPdf(openPathManualCheckModel())).native)));
    expect(written).toStrictEqual(['3 As', 'S', '3 As', 'S', '3 As', 'S', '3 As', 'F', '3 As', 'B', '4 As', 'f', '4 As', 'H', 'W', 'N']);
    expect(observed).toStrictEqual(written);
  });

  // The save is the artboard manual-check file opened and saved again by Illustrator with editing capabilities, so its artboards are the ones the model writes, in the same order.
  it.skipIf(artboardSample === '')(
    'matches the Illustrator artboards, the header comments that name an artboard and the application data each page refers to',
    async () => {
      const observed = artboardStructure(await localSource(artboardSample));
      const written = artboardStructure(writeIllustratorPdf(artboardManualCheckModel()));
      expect(written.artboards.map(artboard => Object.keys(artboard).length)).toStrictEqual([11, 11, 11]);
      expect(written.pieceInfo).toStrictEqual([[['Illustrator', true]], [['Illustrator', true]], [['Illustrator', true]]]);
      expect(observed).toStrictEqual(written);
    },
  );

  it.skipIf(exportsDirectory === undefined)('selects local structure samples', () => {
    expect(samples.length).toBeGreaterThan(0);
  });

  it.skipIf(exportsDirectory === undefined).each(samples)('$file keeps the observed native container and layer framing', async sample => {
    const facts = readIllustratorContainer(await localSource(sample.file));
    const records = tokenizeNative(facts.native);
    const lines = textLines(records);
    expect([
      facts.containerVersion,
      facts.creatorVersion,
      facts.roundtripStreamType,
      facts.roundtripVersion,
      facts.frameHeaderDescriptor,
      facts.windowDescriptor,
    ]).toStrictEqual([9, 30, 2, 30, 0, 0x58]);
    expect(facts.blockLengths).toStrictEqual([...Array.from({ length: sample.blocks - 1 }, () => 65_536), sample.lastLength]);
    expect(facts.pageDate).toStrictEqual(facts.applicationDate);
    expect([lines.filter(line => line === '%AI5_BeginLayer').length, records.filter(record => record.kind === 'rasterData').length]).toStrictEqual([
      sample.layers,
      sample.rasters,
    ]);
    const metaDataLength = endCommentsLength(facts.native);
    expect(metaDataLength).toBeGreaterThan(0);
    expect(facts.metaData).toStrictEqual(facts.native.slice(0, metaDataLength));
  });

  it.skipIf(exportsDirectory === undefined).each(samples)('$file keeps observed geometry and object grammar', async sample => {
    const facts = readIllustratorContainer(await localSource(sample.file));
    const lines = textLines(tokenizeNative(facts.native));
    expect(cropDeviation(lines, sample.widthMm, sample.heightMm)).toBeLessThan(1e-4);
    expect([
      lines.filter(line => line === 'f').length,
      lines.filter(line => line === 's').length,
      lines.filter(line => line === 'b').length,
      lines.filter(line => line === 'q').length,
      lines.filter(line => line === 'u').length,
    ]).toStrictEqual(sample.paint);
    expect(lines.filter(line => line === 'q')).toHaveLength(lines.filter(line => line === 'Q').length);
    expect(lines.filter(line => line === 'u')).toHaveLength(lines.filter(line => line === 'U').length);
  });

  it.skipIf(exportsDirectory === undefined).each(samples)('$file restores its native layers through the reader', async sample => {
    const read = readIllustratorPdf(await localSource(sample.file));
    expect(read.document.layers).toHaveLength(sample.layers);
    expect(read.unknownBlocks.length).toBeGreaterThan(0);
  });

  it.skipIf(exportsDirectory === undefined).each(samples)('$file reads through the public reader', async sample => {
    const bytes = await localSource(sample.file);
    const read = readPublicIllustratorPdf(bytes, { zstandard: decodeZstandard });
    expect(read.nativeOrigin).toBe('artboard-bottom-left');
    expect(read.compression).toStrictEqual({ kind: 'zstandard', frameHeaderDescriptor: 0, windowDescriptor: 0x58 });
    expect(read.blockLengths).toStrictEqual([...Array.from({ length: sample.blocks - 1 }, () => 65_536), sample.lastLength]);
    expect(read.lastModified.page).toStrictEqual(read.lastModified.application);
  });

  it.skipIf(exportsDirectory === undefined).each(samples)('$file rewrites its recovered artwork with the same structure', async sample => {
    const observed = readIllustratorPdf(await localSource(sample.file));
    const reproduced = readIllustratorPdf(writeIllustratorPdf(observed.document));
    expect(reproduced.document).toStrictEqual(normalizeModel(observed.document));
    expect(stableKeys(reproduced)).toStrictEqual(stableKeys(observed));
    expect([reproduced.containerVersion, reproduced.creatorVersion, reproduced.roundtripStreamType, reproduced.roundtripVersion]).toStrictEqual([9, 30, 2, 30]);
    expect([reproduced.frameHeaderDescriptor, reproduced.windowDescriptor]).toStrictEqual([observed.frameHeaderDescriptor, observed.windowDescriptor]);
    expect(reproduced.pageDate).toStrictEqual(reproduced.applicationDate);
  });
});
