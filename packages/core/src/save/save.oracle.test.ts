import type { LoadedDocument } from '../document/loadDocument.ts';
import type { BuildPdfOptions, TestObject, TestSection } from '../testing/pdfBuilder.ts';

import { mkdtemp, mkdtempDisposable, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { readPlate, renderPlates } from '../../../../scripts/plateOracle.ts';
import { readerReports, runChecked, runQpdf, runTool, spotColors } from '../../../../scripts/readerOracle.ts';
import { cmyk } from '../document/color.ts';
import { loadDocument } from '../document/loadDocument.ts';
import { rect } from '../document/rect.ts';
import { deflateZlib } from '../flate/deflate.ts';
import { pt } from '../length/length.ts';
import { pdfArray, pdfInteger, pdfName, pdfReference } from '../object/pdfObject.ts';
import { buildPdf, latin1Bytes, latin1Text, streamBody } from '../testing/pdfBuilder.ts';

const catalog = { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' };
const pages = { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' };
const page = {
  number: 3,
  body: "<</Type/Page/Parent 2 0 R/MediaBox[0 0 200 200]/ArtBox[0.242187 2.38184 199.611 192.0]/PieceInfo<</Illustrator 9 0 R>>/LastModified(D:20070624192720-05'00')/Contents 4 0 R/Resources<<>>>>",
};
const drawing = latin1Text(deflateZlib(latin1Bytes('0 0 0 1 k 20 20 60 60 re f')));
const content = { number: 4, body: streamBody('/Filter/FlateDecode', drawing) };
const piece = { number: 9, body: "<</LastModified(D:20070624192720-05'00')/Private 10 0 R>>" };
const privateData = { number: 10, body: streamBody('', '%AI private data') };
const hidden = { number: 11, body: '(an object only a cross-reference stream lists)' };

// The bases the incremental rule has to serve: classic, cross-reference streams with and without object streams (including a page in an object stream), and a hybrid cross-reference section.
const classicBase: Array<TestSection> = [{ xref: 'classic', objects: [catalog, pages, page, content, piece, privateData], trailer: '/Root 1 0 R' }];
const streamBase: Array<TestSection> = [{ xref: 'stream', objects: [catalog, pages, page, content, piece, privateData], trailer: '/Root 1 0 R' }];
const objectStreamBase: Array<TestSection> = [
  { xref: 'stream', objects: [catalog, content, privateData], objectStreams: [{ number: 6, members: [pages, page, piece] }], trailer: '/Root 1 0 R' },
];
const hybridBase: Array<TestSection> = [
  { xref: 'classic', objects: [catalog, pages, page, content, piece, privateData], trailer: '/Root 1 0 R' },
  { xref: 'hybrid', objects: [], objectStreams: [{ number: 12, members: [hidden] }], trailer: '/Root 1 0 R' },
];

const CASES = [
  ['classic', classicBase, 'incremental'],
  ['classic', classicBase, 'full'],
  ['stream', streamBase, 'incremental'],
  ['stream', streamBase, 'full'],
  ['object streams', objectStreamBase, 'incremental'],
  ['object streams', objectStreamBase, 'full'],
  ['hybrid', hybridBase, 'incremental'],
  ['hybrid', hybridBase, 'full'],
] as const;

const addPlate = (document: LoadedDocument): void => {
  const plate = document.separation({ name: 'Varnish', alternate: cmyk(0, 0, 0.2, 0) });
  document.page(0).appendContent(builder => {
    builder.fillColor(plate, 1);
    builder.path(draw => draw.rect(100, 100, 50, 50));
    builder.fill('nonzero');
  });
};

interface Checked {
  readonly reports: Array<Array<string | number | ReadonlyArray<number> | ReadonlyArray<string> | undefined>>;
  readonly spots: Array<string>;
}

const readEdited = async (sections: ReadonlyArray<TestSection>, mode: 'incremental' | 'full'): Promise<Checked> => {
  const directory = await mkdtemp(path.join(tmpdir(), 'pdfwright-save-'));
  try {
    const document = loadDocument(buildPdf(sections).bytes);
    document.page(0).setBox('TrimBox', rect(pt(10), pt(10), pt(190), pt(180)));
    addPlate(document);
    const file = path.join(directory, 'edited.pdf');
    await writeFile(file, document.save({ mode }).toBytes());
    const reports = await readerReports(file);
    return { reports: reports.map(report => [report.tool, report.code, report.trimBox, report.notices]), spots: await spotColors(file) };
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
};

interface Inks {
  readonly blackBefore: Array<number>;
  readonly blackAfter: Array<number>;
  readonly varnish: Array<number>;
}

// Pixels at 72 dpi, counted from the top left: inside the source's black square, inside the new varnish square, and outside both.
const SAMPLES = [
  [30, 170],
  [120, 75],
  [170, 20],
] as const;

const renderInks = async (): Promise<Inks> => {
  const directory = await mkdtemp(path.join(tmpdir(), 'pdfwright-plates-'));
  try {
    const source = buildPdf(objectStreamBase).bytes;
    const document = loadDocument(source);
    addPlate(document);
    const sourceFile = path.join(directory, 'source.pdf');
    const editedFile = path.join(directory, 'edited.pdf');
    await writeFile(sourceFile, source);
    await writeFile(editedFile, document.save().toBytes());
    const before = await renderPlates(sourceFile, path.join(directory, 'before'), true);
    const after = await renderPlates(editedFile, path.join(directory, 'after'), true);
    const black = new TextEncoder().encode('Black');
    const [blackBefore, blackAfter, varnish] = await Promise.all([
      readPlate(before, black),
      readPlate(after, black),
      readPlate(after, new TextEncoder().encode('Varnish')),
    ]);
    return {
      blackBefore: SAMPLES.map(([x, y]) => blackBefore.inkAt(x, y)),
      blackAfter: SAMPLES.map(([x, y]) => blackAfter.inkAt(x, y)),
      varnish: SAMPLES.map(([x, y]) => varnish.inkAt(x, y)),
    };
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
};

describe('saves read by qpdf, MuPDF, Ghostscript and poppler', () => {
  it.each(CASES)('reads the edited box without repairs: %s base, %s save', async (_, sections, mode) => {
    await expect(readEdited(sections, mode)).resolves.toStrictEqual({
      reports: [
        ['qpdf', 0, [10, 10, 190, 180], []],
        ['mutool', 0, [10, 10, 190, 180], []],
        ['gs', 0, [10, 10, 190, 180], []],
        ['poppler', 0, [10, 10, 190, 180], []],
      ],
      spots: ['Varnish'],
    });
  });

  it('renders the source plates unchanged and adds the new plate', async () => {
    await expect(renderInks()).resolves.toStrictEqual({ blackBefore: [255, 0, 0], blackAfter: [255, 0, 0], varnish: [0, 255, 0] });
  });
});

const boundarySource = (length: number) =>
  buildPdf([
    {
      xref: 'stream',
      objects: [catalog, { number: 6, body: streamBody('', 'a'.repeat(length)) }],
      objectStreams: [
        {
          number: 5,
          members: [
            { number: 2, body: '<</Type/Pages/Count 0/Kids[]>>' },
            { number: 3, body: '(member)' },
          ],
        },
      ],
      free: [{ number: 4, generation: 9 }],
      trailer: '/Root 1 0 R',
    },
  ]);

describe('predicted full-rewrite cross-reference streams', () => {
  it.each([
    [255, 1],
    [256, 2],
    [65_535, 2],
    [65_536, 3],
    [16_777_215, 3],
    [16_777_216, 4],
  ])('decodes all entries when the largest offset is %i and W uses %i bytes for it', async (offset, width) => {
    const padding = offset - (boundarySource(0).sections[0] ?? 0);
    // Each extra digit in Length also advances the cross-reference stream by one byte.
    const source = boundarySource(padding - (String(padding).length - 1));
    const saved = loadDocument(source.bytes).save({ mode: 'full' });
    const reloaded = loadDocument(saved.chunks);
    const { trailer } = reloaded.structure;
    const params = trailer.get(pdfName('DecodeParms').bytes);
    const predictor = params?.kind === 'dictionary' ? params.entries.get(pdfName('Predictor').bytes) : undefined;

    // ISO 32000-1:2008, 7.5.8.3, Table 18: type, byte offset or object number, then generation or member index.
    const entries = [
      [0, 4, 65_535],
      [1, source.offsets.get(1) ?? -1, 0],
      [2, 5, 0],
      [2, 5, 1],
      [0, 0, 9],
      [1, source.offsets.get(5) ?? -1, 0],
      [1, source.offsets.get(6) ?? -1, 0],
      [1, offset, 0],
    ] as const;
    const expected = Uint8Array.fromHex(
      entries
        .map(([type, field, third]) => type.toString(16).padStart(2, '0') + field.toString(16).padStart(width * 2, '0') + third.toString(16).padStart(4, '0'))
        .join(''),
    );
    await using directory = await mkdtempDisposable(path.join(tmpdir(), 'pdfwright-xref-'));
    const file = path.join(directory.path, 'rewritten.pdf');
    await writeFile(file, saved.toBytes());
    const checked = await runQpdf(['--check', file]);
    const qpdf = await runChecked('qpdf', ['--show-object=7', '--filtered-stream-data', file]);
    const mupdf = await runChecked('mutool', ['show', '-b', file, '7']);
    expect([checked.stderr, qpdf.stderr, mupdf.stderr, reloaded.warnings]).toStrictEqual(['', '', '', []]);
    expect([reloaded.decodeStream(pdfReference(7, 0)).data, qpdf.stdout, mupdf.stdout]).toStrictEqual([expected, expected, expected]);
    expect([reloaded.structure.sections[0], trailer.get(pdfName('W').bytes), predictor]).toStrictEqual([
      { kind: 'stream', offset },
      pdfArray([pdfInteger(1), pdfInteger(width), pdfInteger(2)]),
      pdfInteger(12),
    ]);
  });
});

// A page numbered 10,000, far above the other objects, so a reader that finds its TrimBox found the high object; the padding makes the file larger than three bytes per object number.
const highPage = { number: 10_000, body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 200 200]/TrimBox[10 10 190 180]/Contents 4 0 R/Resources<<>>>>' };
const highPages = { number: 2, body: '<</Type/Pages/Kids[10000 0 R]/Count 1>>' };
const padding = (bytes: number): TestObject => ({ number: 5, body: streamBody('', `%${'0'.repeat(bytes)}`) });

const rewrite = async <T>(sections: ReadonlyArray<TestSection>, options: BuildPdfOptions, read: (file: string) => Promise<T>): Promise<T> => {
  const directory = await mkdtemp(path.join(tmpdir(), 'pdfwright-sparse-'));
  try {
    const file = path.join(directory, 'rewritten.pdf');
    await writeFile(file, loadDocument(buildPdf(sections, options).bytes).save({ mode: 'full' }).toBytes());
    return await read(file);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
};

const qpdfFindsHighPage = async (file: string): Promise<[number, ReadonlyArray<string>, number, boolean]> => {
  const check = await runTool('qpdf', ['--check', file]);
  const shown = await runTool('qpdf', ['--show-object=10000', file]);
  return [check.code, check.output.split('\n').filter(line => line.includes('WARNING')), shown.code, shown.output.includes('/TrimBox [ 10 10 190 180 ]')];
};

const readersFindHighPage = async (file: string): Promise<Checked['reports']> => {
  const reports = await readerReports(file);
  return reports.filter(report => report.tool !== 'qpdf').map(report => [report.tool, report.code, report.trimBox, report.notices]);
};

// qpdf reads only object numbers below about a third of the file size, so the small file is left to the other readers and a padded one is given to qpdf.
describe('full rewrites of files with unused object numbers', () => {
  const streamSource: Array<TestSection> = [{ xref: 'stream', objects: [catalog, highPages, content, highPage], trailer: '/Root 1 0 R' }];
  const paddedStreamSource: Array<TestSection> = [
    { xref: 'stream', objects: [catalog, highPages, content, padding(40_000), highPage], trailer: '/Root 1 0 R' },
  ];
  const classicSource: Array<TestSection> = [
    { xref: 'classic', objects: [catalog, highPages, content], trailer: '/Root 1 0 R' },
    { xref: 'classic', objects: [highPage], trailer: '/Root 1 0 R' },
  ];

  it('are read by MuPDF, Ghostscript and poppler from a cross-reference stream source', async () => {
    await expect(rewrite(streamSource, {}, readersFindHighPage)).resolves.toStrictEqual([
      ['mutool', 0, [10, 10, 190, 180], []],
      ['gs', 0, [10, 10, 190, 180], []],
      ['poppler', 0, [10, 10, 190, 180], []],
    ]);
  });

  it('are read by qpdf from a cross-reference stream source of realistic size', async () => {
    await expect(rewrite(paddedStreamSource, {}, qpdfFindsHighPage)).resolves.toStrictEqual([0, [], 0, true]);
  });

  it('are read by qpdf from a classic PDF 1.4 source', async () => {
    await expect(rewrite(classicSource, { header: '%PDF-1.4' }, qpdfFindsHighPage)).resolves.toStrictEqual([0, [], 0, true]);
  });
});
