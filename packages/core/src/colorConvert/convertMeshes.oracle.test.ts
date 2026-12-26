import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import { runChecked, runQpdf } from '../../../../scripts/readerOracle.ts';
import { deltaE2000 } from '../color/deltaE2000.ts';
import { xyzToLab } from '../color/pcs.ts';
import { sourceEvaluator } from '../color/profilePipeline.ts';
import { loadDocument } from '../document/loadDocument.ts';
import { parseIccProfile } from '../icc/iccProfile.ts';
import { inOperationOf } from '../testing/inOperation.ts';
import { convertedMesh as mesh, functionMeshPdf, lattice, meshPdf, patch, sourceCorner, stitchedMeshPdf, trianglePdf as pdf } from '../testing/meshPdfs.ts';
import { buildPdf, latin1Text, streamBody } from '../testing/pdfBuilder.ts';

import { convertMeshShadings as convertMeshShadingsRaw } from './convertMeshes.ts';
import { MeshBitWriter } from './meshBitWriter.ts';

const convertMeshShadings = inOperationOf(convertMeshShadingsRaw);

const fixture = async (name: string): Promise<Uint8Array> =>
  Uint8Array.from(await readFile(new URL(`../../../../tests/fixtures/icc/${name}`, import.meta.url)));
const source = parseIccProfile(await fixture('sRGB.icm'));
const destination = parseIccProfile(await fixture('fogra28l.icc'));
const toPcs = sourceEvaluator(destination, 'relativeColorimetric', 'icc');

const lab = (channels: ReadonlyArray<number> | Float64Array): ReadonlyArray<number> => {
  const pcs = toPcs([...channels]);
  return pcs.space === 'Lab' ? pcs.values : xyzToLab(pcs.values);
};

const lowDepthMesh = (bits: 1 | 2 | 4, color: ReadonlyArray<number>): Uint8Array => {
  const writer = new MeshBitWriter();
  for (const [x, y] of [
    [0, 0],
    [100, 0],
    [0, 100],
  ]) {
    writer.write(2, 0);
    writer.write(8, x ?? 0);
    writer.write(8, y ?? 0);
    for (const value of color) {
      writer.write(bits, value);
    }
    writer.alignByte();
  }
  const meshBytes = latin1Text(writer.finish(1024));
  return buildPdf([
    {
      xref: 'classic',
      objects: [
        { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
        { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
        { number: 3, body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 100 100]/Contents 4 0 R/Resources<</Shading<</Sh1 5 0 R>>>>>>' },
        { number: 4, body: streamBody('', '/Sh1 sh') },
        {
          number: 5,
          body: streamBody(
            `/ShadingType 4/ColorSpace/DeviceRGB/BitsPerCoordinate 8/BitsPerComponent ${String(bits)}/BitsPerFlag 2/Decode[0 100 0 100 0 1 0 1 0 1]`,
            meshBytes,
          ),
        },
      ],
      trailer: '/Root 1 0 R',
    },
  ]).bytes;
};

const transicc = async (rgb: ReadonlyArray<number>): Promise<Array<number>> => {
  const sourcePath = fileURLToPath(new URL('../../../../tests/fixtures/icc/sRGB.icm', import.meta.url));
  const destinationPath = fileURLToPath(new URL('../../../../tests/fixtures/icc/fogra28l.icc', import.meta.url));
  const run = await runChecked(
    'transicc',
    ['-n', `-i${sourcePath}`, `-o${destinationPath}`, '-t1', '-b', '-c0'],
    new TextEncoder().encode(`${rgb.map(value => value * 255).join(' ')}\n`),
  );
  return new TextDecoder()
    .decode(run.stdout)
    .trim()
    .split(/\s+/u)
    .map(value => Number(value) / 100);
};

describe('converted mesh files', () => {
  it.each([
    { bits: 1, color: [0, 1, 1] },
    { bits: 2, color: [2, 1, 0] },
    { bits: 4, color: [12, 3, 2] },
  ] as const)('promotes $bits-bit converted vertex colours to eight bits', async ({ bits, color }) => {
    const document = loadDocument(lowDepthMesh(bits, color));
    convertMeshShadings(document, { sourceRgbProfile: source, outputProfile: destination });
    const converted = mesh(document);
    expect(converted.componentBits).toBe(8);
    expect(converted.data).toHaveLength(27);
    const actual = sourceCorner(converted.data).map(value => value / 255);
    const expected = await transicc(color.map(value => value / (2 ** bits - 1)));
    expect(deltaE2000(lab(actual), lab(expected))).toBeLessThanOrEqual(0.5);
  });

  it.each([
    { name: 'free-form', bytes: pdf.bytes },
    { name: 'lattice', bytes: meshPdf(5, lattice()) },
    { name: 'Coons', bytes: meshPdf(6, patch(6, true)) },
    { name: 'tensor', bytes: meshPdf(7, patch(7, true)) },
    { name: 'parametric', bytes: functionMeshPdf.bytes },
    { name: 'stitched', bytes: stitchedMeshPdf.bytes },
  ])('writes a valid $name mesh file', async ({ bytes }) => {
    const document = loadDocument(bytes);
    convertMeshShadings(document, { sourceRgbProfile: source, outputProfile: destination });
    const directory = await mkdtemp(path.join(tmpdir(), 'pdfwright-mesh-'));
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
