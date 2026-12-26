import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { runQpdf } from '../../../../scripts/readerOracle.ts';
import { loadDocument } from '../document/loadDocument.ts';
import { parseIccProfile } from '../icc/iccProfile.ts';
import { inOperationOf } from '../testing/inOperation.ts';
import { axialShadingPdf, directShadingPdf, formShadingPdf, functionShadingPdf, radialShadingPdf, stitchedShadingPdf } from '../testing/shadingPdfs.ts';

import { convertShadings as convertShadingsRaw } from './convertShadings.ts';

const convertShadings = inOperationOf(convertShadingsRaw);

const fixture = async (name: string): Promise<Uint8Array> =>
  Uint8Array.from(await readFile(new URL(`../../../../tests/fixtures/icc/${name}`, import.meta.url)));
const source = parseIccProfile(await fixture('sRGB.icm'));
const destination = parseIccProfile(await fixture('fogra28l.icc'));

describe('converted shading files', () => {
  it.each([
    { name: 'axial', bytes: axialShadingPdf.bytes },
    { name: 'function', bytes: functionShadingPdf.bytes },
    { name: 'radial', bytes: radialShadingPdf.bytes },
    { name: 'stitched', bytes: stitchedShadingPdf.bytes },
    { name: 'direct', bytes: directShadingPdf.bytes },
    { name: 'form', bytes: formShadingPdf.bytes },
  ])('writes a valid $name shading file', async ({ bytes }) => {
    const document = loadDocument(bytes);
    convertShadings(document, { sourceRgbProfile: source, outputProfile: destination });
    const directory = await mkdtemp(path.join(tmpdir(), 'pdfwright-shading-'));
    try {
      const file = path.join(directory, 'converted.pdf');
      await writeFile(file, document.save().toBytes());
      // runQpdf rejects unless qpdf exits 0, so a warning (exit 3) fails the test as well as an error.
      await expect(runQpdf(['--check', file])).resolves.toMatchObject({ stderr: '' });
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});
