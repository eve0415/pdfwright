import type { TestSection } from '../testing/pdfBuilder.ts';
import type { PdfDocument } from './pdfDocument.ts';

import { mkdtempDisposable, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { runChecked, runQpdf } from '../../../../scripts/readerOracle.ts';
import { pt } from '../length/length.ts';
import { readMetadata } from '../metadata/readMetadata.ts';
import { buildPdf, latin1Bytes, latin1Text, streamBody } from '../testing/pdfBuilder.ts';

import { cmyk } from './color.ts';
import { loadDocument } from './loadDocument.ts';
import { createDocument } from './pdfDocument.ts';
import { rect } from './rect.ts';
import { pageContent } from './testing/inspectSaved.ts';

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

const truncate = (bytes: Uint8Array): Uint8Array => {
  const text = latin1Text(bytes);
  const startxref = /\nstartxref\n(\d+)\n%%EOF\n$/u.exec(text);
  const data = text.indexOf('\nstream\n', Number(startxref?.[1]));
  if (data === -1) {
    throw new Error('startxref does not name a stream');
  }
  return bytes.subarray(0, data + '\nstream\n'.length + 1);
};

const firstPage = { number: 3, body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 80 60]/Resources<<>>/Contents 5 0 R>>' };
const proofObjects = [
  { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
  { number: 2, body: '<</Type/Pages/Kids[3 0 R 4 0 R]/Count 2>>' },
  firstPage,
  { number: 4, body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 80 60]/Resources<<>>/Contents 6 0 R>>' },
  { number: 5, body: streamBody('', '0 .9 .8 0 k 10 5 30 40 re f') },
  { number: 6, body: streamBody('', '.7 0 0 .1 k 40 5 30 40 re f') },
];
const trailer = '/Root 1 0 R';
const classicSection = { xref: 'classic', objects: proofObjects, trailer } as const satisfies TestSection;
const firstPageStream = [{ number: 7, members: [firstPage], encoding: 'flate' }] as const;
const classicProof = buildPdf([classicSection], { header: '%PDF-1.4' });
const streamProof = buildPdf([
  { xref: 'stream', objects: proofObjects.filter(object => object.number !== firstPage.number), objectStreams: firstPageStream, trailer },
]).bytes;
const hybridProof = buildPdf([classicSection, { xref: 'hybrid', objects: [], objectStreams: firstPageStream, trailer }]).bytes;
const incrementalProof = buildPdf([
  classicSection,
  { xref: 'classic', objects: [{ number: 6, body: streamBody('', '0 .6 0 .1 k 20 10 55 30 re f') }], trailer },
]).bytes;
const reconstructedProof = latin1Bytes(classicProof.text.replace(/startxref\n\d+\n%%EOF\n$/u, 'startxref\n0\n%%EOF\n'));

describe('rewritten PDFs with object streams', () => {
  it.each([
    ['a classic table', classicProof.bytes, classicProof.bytes, 'intact', ['classic']],
    ['a cross-reference stream with object streams', streamProof, streamProof, 'intact', ['stream']],
    ['a hybrid update', hybridProof, hybridProof, 'intact', ['classic', 'hybrid']],
    ['an incremental update', incrementalProof, incrementalProof, 'intact', ['classic', 'classic']],
    ['a reconstructed index', reconstructedProof, classicProof.bytes, 'reconstructed', []],
  ] as const)('checks and renders a packed rewrite of %s', async (_, source, reference, status, kinds) => {
    const document = loadDocument(source);
    expect(document.structure.status).toBe(status);
    expect(document.structure.sections.map(section => (section.hybridStream === undefined ? section.kind : 'hybrid')).toSorted()).toStrictEqual(kinds);
    const packed = document.save({ mode: 'full', objectStreams: 'generate' });

    await using directory = await mkdtempDisposable(path.join(tmpdir(), 'pdfwright-rewritten-objstm-'));
    const original = path.join(directory.path, 'original.pdf');
    const generated = path.join(directory.path, 'generated.pdf');
    await writeFile(original, reference);
    await writeFile(generated, packed.toBytes());

    const check = await runQpdf(['--check', generated]);
    expect(check.stderr).toBe('');
    expect(check.stdout.toLowerCase()).not.toContain('warning');
    const xref = await runQpdf(['--show-xref', generated]);
    expect(xref.stdout).toMatch(/^2\/0: compressed; stream = \d+, index = 0$/mu);
    for (const render of [gs, mupdf]) {
      const expected = await renderPages(original, render);
      expect(expected[0]).not.toStrictEqual(expected[1]);
      expect(await renderPages(generated, render)).toStrictEqual(expected);
    }
  });

  it('passes the cross-reference check and renders intact and repaired pages like the source', async () => {
    await using directory = await mkdtempDisposable(path.join(tmpdir(), 'pdfwright-rewritten-objstm-'));
    const original = path.join(directory.path, 'original.pdf');
    const generated = path.join(directory.path, 'generated.pdf');
    const missingFooter = path.join(directory.path, 'missing-footer.pdf');
    const truncated = path.join(directory.path, 'truncated.pdf');
    const source = proof().save().toBytes();
    const document = loadDocument(source);
    const packed = document.save({ mode: 'full', objectStreams: 'generate' }).toBytes();
    const kept = document.save({ mode: 'full' }).toBytes();
    const text = latin1Text(packed);
    const startxref = /\nstartxref\n(\d+)\n%%EOF\n$/u.exec(text);
    expect(startxref?.[1]).toBeDefined();
    expect(text).toContain('/Type/ObjStm');
    expect(text).toMatch(/\n1 0 obj\n<<\/Type\/Catalog/u);
    expect(text).toMatch(/\n7 0 obj\n<<\/Title/u);
    await writeFile(original, source);
    await writeFile(generated, packed);
    await writeFile(missingFooter, packed.subarray(0, startxref?.index));
    await writeFile(truncated, truncate(packed));

    const check = await runQpdf(['--check', generated]);
    expect(check.stderr).toBe('');
    expect(check.stdout.toLowerCase()).not.toContain('warning');
    const offsets = new Map([...text.matchAll(/^(\d+) 0 obj$/gmu)].map(match => [Number(match[1]), match.index]));
    const xref = await runQpdf(['--show-xref', generated]);
    const uncompressed = (number: number): string => String(number) + '/0: uncompressed; offset = ' + String(offsets.get(number));
    expect(xref.stdout.trim().split('\n')).toStrictEqual([
      uncompressed(1),
      '2/0: compressed; stream = 8, index = 0',
      '3/0: compressed; stream = 8, index = 1',
      '4/0: compressed; stream = 8, index = 2',
      ...[5, 6, 7, 8, 9].map(uncompressed),
    ]);
    for (const render of [gs, mupdf]) {
      const expected = await renderPages(original, render);
      expect(expected[0]).not.toStrictEqual(expected[1]);
      for (const variant of [generated, missingFooter, truncated]) {
        expect(await renderPages(variant, render)).toStrictEqual(expected);
      }
    }

    const repaired = loadDocument(truncate(packed));
    const preserved = loadDocument(truncate(kept));
    expect([repaired.structure.status, repaired.pageCount]).toStrictEqual(['reconstructed', 2]);
    expect([pageContent(repaired, 0), pageContent(repaired, 1)]).toStrictEqual([pageContent(preserved, 0), pageContent(preserved, 1)]);
    expect(readMetadata(repaired, { scope: 'catalog' })).toStrictEqual(readMetadata(preserved, { scope: 'catalog' }));
  });
});
