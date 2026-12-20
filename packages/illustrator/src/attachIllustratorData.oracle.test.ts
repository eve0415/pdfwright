import type { IllustratorDocument } from './model/illustratorDocument.ts';

import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { text } from 'node:stream/consumers';

import { cmyk, createDocument, loadDocument, pdfDate, pt, rect } from '@pdfwright/core';
import { expect, it } from 'vitest';

import { attachIllustratorData } from './attachIllustratorData.ts';

const model: IllustratorDocument = {
  artboards: [{ width: 120, height: 80 }],
  lastModified: pdfDate({ year: 2026, month: 12, day: 20, hour: 9, minute: 0, second: 0, offset: 'Z' }),
  layers: [
    {
      name: 'Design',
      items: [
        {
          kind: 'path',
          geometry: {
            subpaths: [
              {
                start: [10, 10],
                segments: [
                  { kind: 'line', to: [60, 10] },
                  { kind: 'line', to: [60, 40] },
                  { kind: 'line', to: [10, 40] },
                ],
              },
            ],
          },
          fill: { paint: { kind: 'process', cmyk: [0, 0.5, 1, 0] } },
        },
        {
          kind: 'raster',
          width: 2,
          height: 1,
          bounds: { x: 70, y: 20, width: 40, height: 20 },
          color: { space: 'cmyk', samples: Uint8Array.of(200, 0, 0, 0, 0, 0, 180, 30) },
          alpha: Uint8Array.of(255, 128),
        },
      ],
    },
  ],
};

const qpdfCheck = async (file: string): Promise<{ readonly code: number | null; readonly output: string }> => {
  const child = spawn('qpdf', ['--check', file]);
  const [, stdout, stderr] = await Promise.all([once(child, 'close'), text(child.stdout), text(child.stderr)]);
  return { code: child.exitCode, output: `${stdout}${stderr}` };
};

it('writes full and incremental saves of a page with the native copy attached that qpdf finds no fault in', async () => {
  const page = createDocument();
  page.addPage({ mediaBox: rect(pt(0), pt(0), pt(120), pt(80)) }).draw(content => {
    content.fillColor(cmyk(0, 0.5, 1, 0));
    content.path(builder => builder.rect(10, 10, 50, 30));
    content.fill('nonzero');
  });
  const document = loadDocument(page.save().toBytes());
  attachIllustratorData(document, model);
  const directory = await mkdtemp(path.join(tmpdir(), 'pdfwright-attach-'));
  try {
    const reports = [];
    for (const mode of ['full', 'incremental'] as const) {
      const file = path.join(directory, `${mode}.pdf`);
      await writeFile(file, document.save({ mode }).toBytes());
      reports.push(await qpdfCheck(file));
    }
    expect(reports.map(({ code }) => code)).toStrictEqual([0, 0]);
    expect(reports.map(({ output }) => output.includes('No syntax or stream encoding errors found'))).toStrictEqual([true, true]);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
