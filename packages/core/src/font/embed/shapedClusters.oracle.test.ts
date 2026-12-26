import { mkdtempDisposable, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { createDocument, embedFont, glyphClustersFromShaping, loadDocument, parseOpenTypeFont, pt, rect } from '@pdfwright/core';
import { extractText } from '@pdfwright/core/inspect';
import { expect, it } from 'vitest';

import { runChecked, runText } from '../../../../../scripts/readerOracle.ts';

const face = parseOpenTypeFont(new Uint8Array(await readFile('/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf')));

// HarfBuzz 10.2.0 produced these glyph records with hb_shape and DejaVu Sans at its default scale of 2048 units per em.
// Each reference origin is the original run pen position plus the glyph offset.
const samples = [
  {
    source: 'AVfi',
    direction: 'ltr',
    pen: [0, 0],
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
    direction: 'ltr',
    pen: [0, 0],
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
  {
    source: 'ש☀\u200d☂',
    direction: 'rtl',
    pen: [5123, 0],
    glyphs: [
      { glyphId: 3802, cluster: 1, xAdvance: 1836, yAdvance: 0, xOffset: 0, yOffset: 0 },
      { glyphId: 3, cluster: 1, xAdvance: 0, yAdvance: 0, xOffset: 0, yOffset: 0 },
      { glyphId: 3800, cluster: 1, xAdvance: 1836, yAdvance: 0, xOffset: 0, yOffset: 0 },
      { glyphId: 1344, cluster: 0, xAdvance: 1451, yAdvance: 0, xOffset: 0, yOffset: 0 },
    ],
    origins: [
      [3802, '☂', 0, 0],
      [3, '\u200d', 1836, 0],
      [3800, '☀', 1836, 0],
      [1344, 'ש', 3672, 0],
    ],
  },
  {
    source: 'Q\u0301a',
    direction: 'btt',
    pen: [0, -4768],
    glyphs: [
      { glyphId: 68, cluster: 2, xAdvance: 0, yAdvance: -2384, xOffset: -627, yOffset: -1751 },
      { glyphId: 52, cluster: 0, xAdvance: 0, yAdvance: -2384, xOffset: -806, yOffset: -1820 },
      { glyphId: 5923, cluster: 0, xAdvance: 0, yAdvance: 0, xOffset: 513, yOffset: 937 },
    ],
    origins: [
      [68, 'a', -627, -1751],
      [52, 'Q', -806, -4204],
      [5923, '\u0301', 513, -3831],
    ],
  },
] as const;

const size = 64;
const x = 32;
const y = 160;
const pdf = (sample: (typeof samples)[number], positionedRun: boolean): Uint8Array => {
  const document = createDocument({ fractionDigits: 6 });
  const font = embedFont(document, face);
  document.addPage({ mediaBox: rect(pt(0), pt(0), pt(224), pt(224)) }).draw(content => {
    content.text(text => {
      if (positionedRun) {
        const [penX, penY] = sample.pen;
        text.drawGlyphs(font, glyphClustersFromShaping(sample.source, sample.glyphs, face, sample.direction), {
          size,
          matrix: [1, 0, 0, 1, x + penX / 32, y + penY / 32],
        });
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

const extractedSource = (bytes: Uint8Array): string => {
  const page = extractText(loadDocument(bytes), 0);
  return page.glyphs
    .map(glyph => {
      if (glyph.actualText === undefined) {
        return glyph.text;
      }
      const span = page.actualText[glyph.actualText];
      return span?.glyphs[0] === glyph.index ? span.text : '';
    })
    .join('');
};

it.each(samples)('extracts $source in $direction and matches the ink at each recorded glyph origin', async sample => {
  await using dir = await mkdtempDisposable(path.join(tmpdir(), 'pdfwright-positioned-text-'));
  const actual = path.join(dir.path, 'run.pdf');
  const expected = path.join(dir.path, 'placements.pdf');
  const bytes = pdf(sample, true);
  await writeFile(actual, bytes);
  await writeFile(expected, pdf(sample, false));
  const source = sample.direction === 'ltr' ? await runText('mutool', ['draw', '-q', '-F', 'txt', actual]) : extractedSource(bytes);
  expect(source).toBe(sample.direction === 'ltr' ? `${sample.source}\n\n\f\n` : sample.source);
  expect(await raster(actual)).toStrictEqual(await raster(expected));
});
