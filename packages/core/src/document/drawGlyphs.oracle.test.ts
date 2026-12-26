import { mkdtempDisposable, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { runChecked, runText } from '../../../../scripts/readerOracle.ts';
import { embedFont } from '../font/embed/embedFont.ts';
import { extractText } from '../inspect/text/extractText.ts';
import { pt } from '../length/length.ts';

import { loadDocument } from './loadDocument.ts';
import { createDocument } from './pdfDocument.ts';
import { rect } from './rect.ts';
import { glyphFont, ligaturePair, positioned } from './testing/glyphRunFixture.ts';

const pdf = (kind: 'glyphs' | 'rectangles' | 'blank'): Uint8Array => {
  const document = createDocument();
  const font = embedFont(document, glyphFont);
  document.addPage({ mediaBox: rect(pt(0), pt(0), pt(100), pt(100)) }).draw(content => {
    if (kind === 'glyphs') {
      content.text(text => {
        text.drawGlyphs(font, ligaturePair, { size: 20, matrix: [1, 0, 0, 1, 10, 60] });
        text.drawGlyphs(font, [{ text: 'fi', glyphs: [positioned(2, 300), positioned(1, 480)] }], { size: 20, matrix: [1, 0, 0, 1, 10, 30] });
      });
    } else if (kind === 'rectangles') {
      // Independent rectangle positions: fi advances 13, A advances 12.2, and the reversed cluster places f six points after i.
      for (const [x, y, width, height] of [
        [10, 60, 12, 14],
        [23, 60, 13, 14],
        [35.2, 60, 12, 13],
        [10, 30, 3.6, 10],
        [16, 30, 8, 14],
      ] as const) {
        content.path(p => p.rect(x, y, width, height));
        content.fill('nonzero');
      }
    }
  });
  return document.save().toBytes();
};

describe('positioned glyphs against independent PDF readers', () => {
  it('renders ligatures, kerning and reordered clusters as independently placed rectangles', async () => {
    await using directory = await mkdtempDisposable(path.join(tmpdir(), 'pdfwright-glyphs-'));
    const rasters: Record<string, Uint8Array> = {};
    for (const kind of ['glyphs', 'rectangles', 'blank'] as const) {
      const file = path.join(directory.path, `${kind}.pdf`);
      await writeFile(file, pdf(kind));
      await runChecked('qpdf', ['--check', file]);
      // At 360 dpi every rectangle edge is an integer pixel; disabling text and graphics antialiasing removes rasterizer-specific edge coverage.
      rasters[kind] = (await runChecked('mutool', ['draw', '-q', '-r', '360', '-A', '0', '-c', 'gray', '-F', 'pgm', '-o', '-', file])).stdout;
    }
    expect(rasters['glyphs']).toStrictEqual(rasters['rectangles']);
    expect(rasters['glyphs']).not.toStrictEqual(rasters['blank']);
  });

  it('extracts each source cluster once with Poppler and MuPDF', async () => {
    await using directory = await mkdtempDisposable(path.join(tmpdir(), 'pdfwright-glyphs-'));
    const bytes = pdf('glyphs');
    expect(extractText(loadDocument(bytes), 0).glyphs.map(g => g.gid)).toStrictEqual([3, 4, 5, 2, 1]);
    const file = path.join(directory.path, 'glyphs.pdf');
    await writeFile(file, bytes);
    const poppler = await runText('pdftotext', ['-raw', file, '-']);
    const output = path.join(directory.path, 'text.txt');
    await runChecked('mutool', ['draw', '-q', '-F', 'txt', '-o', output, file]);
    const mupdf = await readFile(output, 'utf8');
    expect([poppler, mupdf].map(text => text.replaceAll(/[\s\f]/gu, ''))).toStrictEqual(['fiAVfi', 'fiAVfi']);
  });
});
