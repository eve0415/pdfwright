// render/transparency/transparency.oracle.test.ts:526-532 checks every blend mode against the renderers on PDFs it builds by hand; this file checks the blend modes that createDocument writes through graphicsState and save.

import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { renderGsRgbPixel, renderRgbPixel } from '../../../../scripts/plateOracle.ts';
import { pt } from '../length/length.ts';

import { rgb } from './color.ts';
import { createDocument } from './pdfDocument.ts';
import { rect } from './rect.ts';

type Rgb = readonly [number, number, number];

// ISO 32000-1:2008, 11.3.5, Tables 136 and 137: B(cb, cs) for the backdrop cb = (0.8, 0.4, 0.2) and the source cs = (0.4, 0.2, 0.6), as sRGB levels computed by hand, the values of transparency.oracle.test.ts:454 and :460.
// SoftLight is separable and takes both branches of B and the cb <= 0.25 branch of D in Table 136; Luminosity is non-separable and goes through SetLum in Table 137.
const BLOCKS = [
  { mode: 'SoftLight', at: [10, 10], hand: [195.84, 65.28, 63.65] },
  { mode: 'Luminosity', at: [30, 10], hand: [154.53, 52.53, 1.53] },
] as const;

// What the source gives under Normal, which a reader uses for a BM it drops or does not know (11.3.5).
const NORMAL: Rgb = [102, 51, 153];

const RENDERERS = [
  ['Ghostscript', renderGsRgbPixel, 'gs.tif'],
  ['MuPDF', renderRgbPixel, 'mupdf.pam'],
] as const;

const distance = (first: Rgb, second: Rgb): number => Math.max(...first.map((value, index) => Math.abs(value - (second[index] ?? Number.NaN))));

// A 40 × 20 pt page whose DeviceRGB page group blends in sRGB without a CMYK profile, a backdrop over all of it, and a 20 pt block under each mode.
const blendPage = (): Uint8Array => {
  const document = createDocument();
  document.addPage({ mediaBox: rect(pt(0), pt(0), pt(40), pt(20)), group: { colorSpace: 'DeviceRGB' } }).draw(content => {
    content.fillColor(rgb(0.8, 0.4, 0.2));
    content.path(p => p.rect(0, 0, 40, 20));
    content.fill('nonzero');
    content.fillColor(rgb(0.4, 0.2, 0.6));
    for (const [index, { mode }] of BLOCKS.entries()) {
      content.save();
      content.graphicsState({ blendMode: mode });
      content.path(p => p.rect(20 * index, 0, 20, 20));
      content.fill('nonzero');
      content.restore();
    }
  });
  return document.save().toBytes();
};

describe('authored blend modes', () => {
  it('has hand values more than 4 levels from what Normal gives', () => {
    expect(BLOCKS.map(({ hand }) => distance(hand, NORMAL) > 4)).toStrictEqual([true, true]);
  });

  it.each(RENDERERS)('draws SoftLight and Luminosity within 2 levels of the hand values in %s', async (_, render, output) => {
    const directory = await mkdtemp(path.join(tmpdir(), 'pdfwright-blend-'));
    try {
      const file = path.join(directory, 'blend.pdf');
      await writeFile(file, blendPage());
      const misses: Array<{ mode: string; drawn: Rgb }> = [];
      for (const { mode, at, hand } of BLOCKS) {
        const drawn = await render(file, path.join(directory, output), at[0], at[1]);
        if (distance(drawn, hand) > 2) {
          misses.push({ mode, drawn });
        }
      }
      expect(misses).toStrictEqual([]);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});
