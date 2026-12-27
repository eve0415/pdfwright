import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { expect, it } from 'vitest';

import { readPlate, renderPlates } from '../../../../scripts/plateOracle.ts';
import { pt } from '../length/length.ts';

import { cmyk } from './color.ts';
import { createDocument } from './pdfDocument.ts';
import { rect } from './rect.ts';

it('prints a gradient between tints of a separation on its plate, with a hard edge and no ink past an end', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'pdfwright-shading-'));
  try {
    const document = createDocument();
    const gloss = document.separation({ name: 'Gloss', alternate: cmyk(0, 0, 0, 0.5) });
    const shading = document.shading({
      kind: 'axial',
      start: [10, 0],
      end: [90, 0],
      stops: [
        { offset: 0, color: gloss, tint: 0.2 },
        { offset: 0.5, color: gloss, tint: 0.6 },
        { offset: 0.5, color: gloss, tint: 1 },
        { offset: 1, color: gloss, tint: 1 },
      ],
      extend: [false, true],
    });
    document.addPage({ mediaBox: rect(pt(0), pt(0), pt(100), pt(20)), group: { colorSpace: 'DeviceCMYK' } }).draw(content => {
      content.shading(shading);
    });
    const file = path.join(directory, 'gradient.pdf');
    await writeFile(file, document.save().toBytes());
    const plate = await readPlate(await renderPlates(file, directory), new TextEncoder().encode('Gloss'));
    // At x 30, halfway along the first range, the tint is 0.4.
    const inks = [5, 30, 60, 95].map(x => plate.inkAt(x, 10));
    expect([0, 102, 255, 255].map((ink, index) => Math.abs((inks[index] ?? -99) - ink) <= 3)).toStrictEqual([true, true, true, true]);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
