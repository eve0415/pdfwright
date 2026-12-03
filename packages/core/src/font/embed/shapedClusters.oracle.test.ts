import { mkdtempDisposable, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { createDocument, embedFont, glyphClustersFromShaping, parseTrueTypeFont, pt, rect } from '@pdfwright/core';
import { expect, it } from 'vitest';

import { runChecked, runText } from '../../../../../scripts/readerOracle.ts';

const face = parseTrueTypeFont(new Uint8Array(await readFile('/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf')));

// Printed each string from a headless layout with DejaVu Sans at 2048 px (one em), with normal kerning and common ligatures enabled.
// Read original glyph IDs and origins from the printed text spans, rounded X to font units, and used the measured run widths for the final advances.
const samples = [
  {
    source: 'AVfi',
    glyphs: [
      { glyphId: 36, cluster: 0, xAdvance: 1270, yAdvance: 0, xOffset: 0, yOffset: 0 },
      { glyphId: 57, cluster: 1, xAdvance: 1401, yAdvance: 0, xOffset: 0, yOffset: 0 },
      { glyphId: 5042, cluster: 2, xAdvance: 1290, yAdvance: 0, xOffset: 0, yOffset: 0 },
    ],
    origins: [
      [36, 'A', 0, 0],
      [57, 'V', 1270, 0],
      [5042, 'fi', 2671, 0],
    ],
  },
  {
    source: 'Q\u0301a',
    glyphs: [
      { glyphId: 52, cluster: 0, xAdvance: 1612, yAdvance: 0, xOffset: 0, yOffset: 0 },
      { glyphId: 5923, cluster: 0, xAdvance: 0, yAdvance: 0, xOffset: -293, yOffset: 373 },
      { glyphId: 68, cluster: 2, xAdvance: 1255, yAdvance: 0, xOffset: 0, yOffset: 0 },
    ],
    origins: [
      [52, 'Q', 0, 0],
      [5923, '\u0301', 1319, 373],
      [68, 'a', 1612, 0],
    ],
  },
] as const;

const size = 64;
const x = 16;
const y = 32;
const pdf = (sample: (typeof samples)[number], positionedRun: boolean): Uint8Array => {
  const document = createDocument({ fractionDigits: 6 });
  const font = embedFont(document, face);
  document.addPage({ mediaBox: rect(pt(0), pt(0), pt(160), pt(112)) }).draw(content => {
    content.text(text => {
      if (positionedRun) {
        text.drawGlyphs(font, glyphClustersFromShaping(sample.source, sample.glyphs, face, 'ltr'), { size, matrix: [1, 0, 0, 1, x, y] });
      } else {
        for (const [glyphId, source, originX, originY] of sample.origins) {
          text.drawGlyphs(font, [{ text: source, glyphs: [{ glyphId, xAdvance: 0, yAdvance: 0, xOffset: 0, yOffset: 0 }] }], {
            size,
            matrix: [1, 0, 0, 1, x + originX / 32, y + originY / 32],
          });
        }
      }
    });
  });
  return document.save().toBytes();
};

const raster = async (file: string): Promise<Uint8Array> =>
  (await runChecked('mutool', ['draw', '-q', '-r', '288', '-c', 'gray', '-F', 'pgm', '-o', '-', file])).stdout;

it.each(samples)('extracts $source and matches the ink at each recorded glyph origin', async sample => {
  await using dir = await mkdtempDisposable(path.join(tmpdir(), 'pdfwright-positioned-text-'));
  const actual = path.join(dir.path, 'run.pdf');
  const expected = path.join(dir.path, 'placements.pdf');
  await writeFile(actual, pdf(sample, true));
  await writeFile(expected, pdf(sample, false));
  expect(await runText('mutool', ['draw', '-q', '-F', 'txt', actual])).toBe(`${sample.source}\n\n\f\n`);
  expect(await raster(actual)).toStrictEqual(await raster(expected));
});
