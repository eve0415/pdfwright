import { mkdtempDisposable, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { buildPdf, streamBody } from '@pdfwright/core/testing';
import { expect, it } from 'vitest';

import { runChecked } from '../../../../scripts/readerOracle.ts';
import { PdfDictionaryEntries } from '../object/pdfDictionaryEntries.ts';
import { pdfArray, pdfInteger, pdfName } from '../object/pdfObject.ts';

import { createPdfFunction } from './pdfFunction.ts';

// The gray that Ghostscript paints 10-point squares in, each through a tint transform to DeviceGray that is the sampled function.
const ghostscriptGrays = async (entries: string, data: string, tints: ReadonlyArray<ReadonlyArray<number>>): Promise<ReadonlyArray<number>> => {
  const names = Array.from({ length: tints[0]?.length ?? 0 }, (_, index) => `/T${String(index)}`).join('');
  const { bytes } = buildPdf([
    {
      xref: 'classic',
      trailer: '/Root 1 0 R',
      objects: [
        { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
        { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
        {
          number: 3,
          body: `<</Type/Page/Parent 2 0 R/MediaBox[0 0 ${String(tints.length * 10)} 10]/Contents 4 0 R/Resources<</ColorSpace<</S[/DeviceN[${names}]/DeviceGray 5 0 R]>>>>>>`,
        },
        { number: 4, body: streamBody('', `/S cs ${tints.map((tint, index) => `${tint.join(' ')} scn ${String(index * 10)} 0 10 10 re f`).join(' ')}`) },
        { number: 5, body: streamBody(entries, data) },
      ],
    },
  ]);
  await using directory = await mkdtempDisposable(path.join(tmpdir(), 'pdfwright-function-'));
  const input = path.join(directory.path, 'page.pdf');
  const output = path.join(directory.path, 'page.pgm');
  await writeFile(input, bytes);
  await runChecked('gs', ['-q', '-dSAFER', '-dBATCH', '-dNOPAUSE', '-sDEVICE=pgmraw', '-r72', `-sOutputFile=${output}`, input]);
  const page = await readFile(output);
  // The last rows of the file are the last rows of the page; the pixel read lies 5 pixels into each square.
  const width = tints.length * 10;
  return tints.map((_, index) => page[page.length - 5 * width + index * 10 + 5] ?? -1);
};

const integers = (values: ReadonlyArray<number>) => pdfArray(values.map(value => pdfInteger(value)));

// MuPDF 1.25.1 and Poppler 25.03 interpolate linearly for either Order.
it.each([
  ['5 samples', [5], [0.2, 0.8, 0.1, 0.6, 0.4], [[0], [0.05], [0.3], [0.45], [0.6], [0.9], [1]]],
  [
    '4 samples by 2, linearly along the second axis',
    [4, 2],
    [0.2, 0.8, 0.3, 0.6, 0.9, 0.1, 0.7, 0.2],
    [
      [0.1, 0.2],
      [0.3, 0.5],
      [0.6, 0.7],
      [0.9, 0.4],
    ],
  ],
  [
    '4 samples by 4',
    [4, 4],
    [0.2, 0.8, 0.3, 0.6, 0.9, 0.1, 0.7, 0.2, 0.4, 0.6, 0.1, 0.5, 0.7, 0.3, 0.8, 0.2],
    [
      [0.1, 0.2],
      [0.3, 0.5],
      [0.6, 0.7],
      [0.9, 0.4],
    ],
  ],
])('interpolates %s of Order 3 as Ghostscript does', async (_, sizes, values, tints) => {
  const samples = values.map(value => Math.round(value * 255));
  const range = sizes.flatMap(() => [0, 1]);
  const evaluate = createPdfFunction({
    kind: 'stream',
    dictionary: new PdfDictionaryEntries([
      [pdfName('FunctionType').bytes, pdfInteger(0)],
      [pdfName('Domain').bytes, integers(range)],
      [pdfName('Range').bytes, integers([0, 1])],
      [pdfName('Size').bytes, integers(sizes)],
      [pdfName('BitsPerSample').bytes, pdfInteger(8)],
      [pdfName('Order').bytes, pdfInteger(3)],
    ]),
    data: Uint8Array.from(samples),
  });
  const grays = await ghostscriptGrays(
    `/FunctionType 0/Domain[${range.join(' ')}]/Range[0 1]/Size[${sizes.join(' ')}]/BitsPerSample 8/Order 3`,
    String.fromCodePoint(...samples),
    tints,
  );
  const differences = tints.map((tint, index) => Math.abs((evaluate(tint)[0] ?? 0) * 255 - (grays[index] ?? 0)));
  expect(differences.filter(difference => difference > 1.5)).toStrictEqual([]);
});
