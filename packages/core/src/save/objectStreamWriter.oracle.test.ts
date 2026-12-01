import type { PdfDirectObject, PdfObject } from '../object/pdfObject.ts';

import { mkdtempDisposable, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { readerReports, runChecked, runQpdf, runTool } from '../../../../scripts/readerOracle.ts';
import { PdfDictionaryEntries, pdfArray, pdfDictionary, pdfInteger, pdfName, pdfReal, pdfReference, pdfString } from '../object/pdfObject.ts';
import { packedPdf } from '../testing/packedPdf.ts';
import { latin1Bytes } from '../testing/pdfBuilder.ts';

const dictionary = (entries: ReadonlyArray<readonly [string, PdfDirectObject]>): Extract<PdfObject, { kind: 'dictionary' }> =>
  pdfDictionary(new PdfDictionaryEntries(entries.map(([key, value]) => [pdfName(key).bytes, value])));

const box = (...values: ReadonlyArray<PdfDirectObject>): PdfDirectObject => pdfArray([...values]);

// Object 2, the first member of the first object stream, is a bare number that the page's TrimBox refers to, so a reader that runs the header into it reads another box. The members after it end in names and numbers, hold strings that spell keywords, nest deeply, and are empty or null.
const OBJECTS = new Map<number, PdfObject>([
  [
    1,
    dictionary([
      ['Type', pdfName('Catalog')],
      ['Pages', pdfReference(3, 0)],
    ]),
  ],
  [2, pdfInteger(190)],
  [
    3,
    dictionary([
      ['Type', pdfName('Pages')],
      ['Kids', pdfArray([pdfReference(4, 0)])],
      ['Count', pdfInteger(1)],
    ]),
  ],
  [
    4,
    dictionary([
      ['Type', pdfName('Page')],
      ['Parent', pdfReference(3, 0)],
      ['MediaBox', box(pdfInteger(0), pdfInteger(0), pdfInteger(200), pdfInteger(200))],
      ['TrimBox', box(pdfInteger(10), pdfInteger(10), pdfReference(2, 0), pdfInteger(180))],
      ['Contents', pdfReference(5, 0)],
      ['Resources', dictionary([])],
    ]),
  ],
  [5, { kind: 'stream', dictionary: new PdfDictionaryEntries(), data: latin1Bytes('0 0 0 1 k 20 20 60 60 re f\n') }],
  [6, pdfName('EndsInAName')],
  [7, pdfInteger(-42)],
  [8, pdfString(latin1Bytes('endobj endstream 6 0 obj'))],
  [9, { kind: 'null' }],
  [10, dictionary([])],
  [11, Array.from({ length: 30 }).reduce<PdfDirectObject>(inner => pdfArray([inner]), pdfReal(0.5))],
  [12, pdfString(Uint8Array.of(0x25, 0x0a, 0xff), 'hex')],
  ...Array.from({ length: 200 }, (_, index) => [13 + index, pdfInteger(index)] as const),
]);

// Members as qpdf and MuPDF print them: MuPDF between its own obj and endobj lines, which are dropped here, and with upper-case hexadecimal digits. Object 9, a null, stays top-level.
const SHOWN = new Map<number, readonly [string, string]>([
  [2, ['190', '190']],
  [6, ['/EndsInAName', '/EndsInAName']],
  [7, ['-42', '-42']],
  [8, ['(endobj endstream 6 0 obj)', '(endobj endstream 6 0 obj)']],
  [9, ['null', 'null']],
  [10, ['<< >>', '<< >>']],
  [12, ['<250aff>', '<250AFF>']],
  [212, ['199', '199']],
]);

// What each reader prints for an object, and what it reports on stderr, where a repair or a parse error shows.
const shownBy = async (file: string, objectNumber: number): Promise<ReadonlyArray<string>> => {
  const qpdf = await runQpdf([`--show-object=${String(objectNumber)}`, file]);
  const mupdf = await runChecked('mutool', ['show', file, String(objectNumber)]);
  const value = new TextDecoder().decode(mupdf.stdout).trim().split('\n').slice(1, -1).join(' ');
  return [qpdf.stdout.trim(), qpdf.stderr, value, mupdf.stderr];
};

// A page tree and a number far above it, so that the file is short for its highest object number: the members' stream is 301 and the cross-reference stream 302.
const SPARSE = new Map<number, PdfObject>([
  [
    1,
    dictionary([
      ['Type', pdfName('Catalog')],
      ['Pages', pdfReference(2, 0)],
    ]),
  ],
  [
    2,
    dictionary([
      ['Type', pdfName('Pages')],
      ['Kids', pdfArray([pdfReference(3, 0)])],
      ['Count', pdfInteger(1)],
    ]),
  ],
  [
    3,
    dictionary([
      ['Type', pdfName('Page')],
      ['Parent', pdfReference(2, 0)],
      ['MediaBox', box(pdfInteger(0), pdfInteger(0), pdfReference(300, 0), pdfInteger(10))],
    ]),
  ],
  [300, pdfInteger(10)],
]);

// qpdf 12.2 reads no object numbered above a third of the file's length in bytes, rounded down; the packer's callers keep the highest number at or below it.
const checked = async (
  length: number,
): Promise<{ readonly code: number; readonly warnings: ReadonlyArray<string>; readonly shown?: ReadonlyArray<string> }> => {
  await using directory = await mkdtempDisposable(path.join(tmpdir(), 'pdfwright-objstm-'));
  const file = path.join(directory.path, 'boundary.pdf');
  await writeFile(file, packedPdf(SPARSE, [['Root', pdfReference(1, 0)]], { length, sparse: 'allow' }).bytes);
  const check = await runTool('qpdf', ['--check', file]);
  const warnings = check.output
    .split('\n')
    .filter(line => line.startsWith('WARNING'))
    .map(line => line.replace(file, 'FILE'));
  return check.code === 0 ? { code: check.code, warnings, shown: await shownBy(file, 300) } : { code: check.code, warnings };
};

describe('object streams read by qpdf, MuPDF, Ghostscript and poppler', () => {
  it('reads the box through a first member that is a bare number, and every member the packer wrote', async () => {
    await using directory = await mkdtempDisposable(path.join(tmpdir(), 'pdfwright-objstm-'));
    const { bytes, entries } = packedPdf(OBJECTS, [['Root', pdfReference(1, 0)]]);
    const file = path.join(directory.path, 'packed.pdf');
    await writeFile(file, bytes);
    const reports = await readerReports(file);
    expect(reports.map(report => [report.tool, report.code, report.trimBox, report.notices])).toStrictEqual([
      ['qpdf', 0, [10, 10, 190, 180], []],
      ['mutool', 0, [10, 10, 190, 180], []],
      ['gs', 0, [10, 10, 190, 180], []],
      ['poppler', 0, [10, 10, 190, 180], []],
    ]);
    const xref = (await runQpdf(['--show-xref', file])).stdout;
    expect(xref.trim().split('\n')).toStrictEqual(
      [...entries.values()]
        .filter(entry => entry.objectNumber !== 0)
        .toSorted((left, right) => left.objectNumber - right.objectNumber)
        .map(entry =>
          entry.type === 1
            ? `${String(entry.objectNumber)}/0: uncompressed; offset = ${String(entry.field)}`
            : `${String(entry.objectNumber)}/0: compressed; stream = ${String(entry.field)}, index = ${String(entry.generation)}`,
        ),
    );
    const shown = await Promise.all([...SHOWN.keys()].map(async objectNumber => shownBy(file, objectNumber)));
    expect(shown).toStrictEqual([...SHOWN.values()].map(([qpdf, mupdf]) => [qpdf, '', mupdf, '']));
  });

  it('checks a file whose highest object number, 302, is a third of its 906 bytes', async () => {
    await expect(checked(906)).resolves.toStrictEqual({ code: 0, warnings: [], shown: ['10', '', '10', ''] });
  });

  it('warns about a file one byte shorter, whose highest object number qpdf does not read', async () => {
    await expect(checked(905)).resolves.toStrictEqual({
      code: 3,
      warnings: ['WARNING: FILE: reported number of objects (303) is not one plus the highest object number (301)'],
    });
  });
});
