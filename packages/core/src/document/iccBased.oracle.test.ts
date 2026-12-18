import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { expect, it } from 'vitest';

import { runChecked, runQpdf, runText } from '../../../../scripts/readerOracle.ts';
import { pt } from '../length/length.ts';
import { iccProfileBytes, lut16Tag } from '../testing/iccProfileBytes.ts';

import { createDocument } from './pdfDocument.ts';
import { rect } from './rect.ts';

const SRGB = fileURLToPath(new URL('../../../../tests/fixtures/icc/sRGB2014.icc', import.meta.url));

// A CMYK profile whose sixteen corners are far apart in Lab, so that a reader that ignored the profile and drew the DeviceCMYK alternate would land tens of levels away from it.
const profile = iccProfileBytes({
  profileClass: 'prtr',
  colorSpace: 'CMYK',
  pcs: 'Lab ',
  tags: [
    [
      'A2B0',
      lut16Tag(
        4,
        3,
        Array.from({ length: 16 }, (_, index) => [
          (index & 1) === 0 ? 61_000 : 8000,
          (index & 4) === 0 ? 28_000 : 47_000,
          (index & 2) === 0 ? 26_000 : 42_000,
        ]).flat(),
      ),
    ],
  ],
});

// No colour of all zeros: Ghostscript 10.05.1 painted 0 0 0 0 in this space as white, where LittleCMS gives the profile's colour for it.
const COLOURS = [
  [0.1, 0.2, 0.3, 0.4],
  [0.9, 0, 0.5, 0.25],
  [0.02, 0.05, 0.01, 0],
  [1, 1, 1, 1],
  [0.6, 0.7, 0, 0.05],
] as const;

// Ghostscript's PPM header, which may hold comment lines, then one RGB triple per pixel, top row first.
const pixels = (ppm: Uint8Array): { readonly width: number; readonly data: Uint8Array } => {
  const header = /^P6\s+(?:#[^\n]*\n\s*)*(\d+)\s+(\d+)\s+255\s/u.exec(new TextDecoder('latin1').decode(ppm.subarray(0, 256)));
  if (header === null) {
    throw new Error('invalid PPM output');
  }
  return { width: Number(header[1]), data: ppm.subarray(header[0].length) };
};

// LittleCMS through the profile into the ICC's sRGB2014, relative colorimetric with black point compensation, which are Ghostscript's defaults; components in percent.
const littleCms = async (file: string): Promise<Array<Array<number>>> => {
  const input = COLOURS.map(colour => colour.map(component => String(component * 100)).join(' ')).join('\n');
  const output = await runText('transicc', [`-i${file}`, `-o${SRGB}`, '-t1', '-b', '-n'], `${input}\n`);
  return output
    .trim()
    .split(/\r?\n/u)
    .map(line => line.trim().split(/\s+/u).map(Number))
    .filter(row => row.length === 3 && row.every(value => Number.isFinite(value)));
};

it('draws ICCBased colours that qpdf accepts and Ghostscript renders within 2 levels of LittleCMS on the same profile', async () => {
  const document = createDocument();
  const space = document.iccBased({ profile });
  // One 10 pt square per colour in a row, so that each fills a 10-pixel square at 72 ppi.
  document.addPage({ mediaBox: rect(pt(0), pt(0), pt(10 * COLOURS.length), pt(10)) }).draw(content => {
    for (const [index, colour] of COLOURS.entries()) {
      content.fillColor(space.color(...colour));
      content.path(shape => shape.rect(10 * index, 0, 10, 10));
      content.fill('nonzero');
    }
  });
  const directory = await mkdtemp(path.join(tmpdir(), 'pdfwright-icc-based-'));
  try {
    const pdf = path.join(directory, 'icc-based.pdf');
    const icc = path.join(directory, 'profile.icc');
    await writeFile(pdf, document.save().toBytes());
    await writeFile(icc, profile);
    await runQpdf(['--check', pdf]);
    const { width, data } = pixels(
      (await runChecked('gs', ['-q', '-dNOPAUSE', '-dBATCH', '-dSAFER', '-sDEVICE=ppmraw', '-r72', '-sOutputFile=-', pdf])).stdout,
    );
    // The centre of each square, on the middle row.
    const rendered = COLOURS.map((_, index) => [...data.subarray(3 * (5 * width + 10 * index + 5), 3 * (5 * width + 10 * index + 5) + 3)]);
    const reference = await littleCms(icc);
    expect(reference).toHaveLength(COLOURS.length);
    const differences = rendered.flatMap((row, index) => row.map((value, channel) => Math.abs(value - (reference[index]?.[channel] ?? Number.NaN))));
    expect(Math.max(...differences)).toBeLessThanOrEqual(2);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
