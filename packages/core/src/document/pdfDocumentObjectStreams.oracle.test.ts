import type { PdfDocument } from './pdfDocument.ts';

import { mkdtempDisposable, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { runChecked, runQpdf } from '../../../../scripts/readerOracle.ts';
import { pt } from '../length/length.ts';
import { latin1Text } from '../testing/pdfBuilder.ts';

import { cmyk } from './color.ts';
import { createDocument } from './pdfDocument.ts';
import { rect } from './rect.ts';

const proof = (): PdfDocument => {
  const document = createDocument({ info: { title: 'Two plates' }, metadata: { xmp: false } });
  for (const [x, colour] of [
    [10, cmyk(0, 0.9, 0.8, 0)],
    [40, cmyk(0.7, 0, 0, 0.1)],
  ] as const) {
    document.addPage({ mediaBox: rect(pt(0), pt(0), pt(80), pt(60)) }).draw(content => {
      content.fillColor(colour);
      content.path(draw => draw.rect(x, 5, 30, 40));
      content.fill('nonzero');
    });
  }
  return document;
};

const gs = async (file: string, page: number): Promise<Uint8Array> => {
  const { stdout } = await runChecked('gs', [
    '-q',
    '-dNOPAUSE',
    '-dBATCH',
    '-dSAFER',
    `-dFirstPage=${String(page)}`,
    `-dLastPage=${String(page)}`,
    '-sDEVICE=ppmraw',
    '-r72',
    '-sOutputFile=-',
    file,
  ]);
  return stdout;
};

const mupdf = async (file: string, page: number): Promise<Uint8Array> => {
  const { stdout } = await runChecked('mutool', ['draw', '-q', '-r', '72', '-c', 'rgb', '-F', 'ppm', '-o', '-', file, String(page)]);
  return stdout;
};

const renderPages = async (file: string, render: typeof gs): Promise<ReadonlyArray<Uint8Array>> => [await render(file, 1), await render(file, 2)];

describe('created PDFs with object streams', () => {
  it('passes the cross-reference check and renders both pages like the classic save', async () => {
    await using directory = await mkdtempDisposable(path.join(tmpdir(), 'pdfwright-created-objstm-'));
    const classic = path.join(directory.path, 'classic.pdf');
    const generated = path.join(directory.path, 'generated.pdf');
    const document = proof();
    const bytes = document.save({ objectStreams: 'generate' }).toBytes();
    await writeFile(classic, document.save().toBytes());
    await writeFile(generated, bytes);

    const check = await runQpdf(['--check', generated]);
    expect(check.stderr).toBe('');
    expect(check.stdout.toLowerCase()).not.toContain('warning');
    const offsets = new Map([...latin1Text(bytes).matchAll(/^(\d+) 0 obj$/gmu)].map(match => [Number(match[1]), match.index]));
    const showXref = await runQpdf(['--show-xref', generated]);
    expect(showXref.stdout.trim().split('\n')).toStrictEqual([
      `1/0: uncompressed; offset = ${String(offsets.get(1))}`,
      '2/0: compressed; stream = 8, index = 0',
      '3/0: compressed; stream = 8, index = 1',
      '4/0: compressed; stream = 8, index = 2',
      ...[5, 6, 7, 8, 9].map(number => `${String(number)}/0: uncompressed; offset = ${String(offsets.get(number))}`),
    ]);
    for (const render of [gs, mupdf]) {
      const expected = await renderPages(classic, render);
      expect(expected[0]).not.toStrictEqual(expected[1]);
      expect(await renderPages(generated, render)).toStrictEqual(expected);
    }
  });

  it.each(['wrong startxref', 'truncated cross-reference stream'])('renders both pages after repairing %s', async damage => {
    await using directory = await mkdtempDisposable(path.join(tmpdir(), 'pdfwright-created-objstm-'));
    const classic = path.join(directory.path, 'classic.pdf');
    const damaged = path.join(directory.path, 'damaged.pdf');
    const document = proof();
    const bytes = document.save({ objectStreams: 'generate' }).toBytes();
    const text = latin1Text(bytes);
    const startxref = /\nstartxref\n(\d+)\n%%EOF\n$/u.exec(text);
    if (startxref === null || !text.startsWith('9 0 obj\n<</Type/XRef', Number(startxref[1]))) {
      throw new Error('startxref does not name the cross-reference stream');
    }
    if (damage === 'wrong startxref') {
      bytes.fill(0x30, startxref.index + '\nstartxref\n'.length, bytes.length - '\n%%EOF\n'.length);
      await writeFile(damaged, bytes);
    } else {
      const data = text.indexOf('\nstream\n', Number(startxref[1])) + '\nstream\n'.length;
      await writeFile(damaged, bytes.subarray(0, data + 1));
    }
    await writeFile(classic, document.save().toBytes());
    for (const render of [gs, mupdf]) {
      expect(await renderPages(damaged, render)).toStrictEqual(await renderPages(classic, render));
    }
  });
});
