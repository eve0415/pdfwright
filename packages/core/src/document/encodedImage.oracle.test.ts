import type { ImageOptions } from './image.ts';

import { mkdtempDisposable, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { expect, it } from 'vitest';

import { runChecked, runQpdf } from '../../../../scripts/readerOracle.ts';
import { deflateZlib } from '../flate/deflate.ts';
import { decodeJpeg } from '../jpeg/decodeJpeg.ts';
import { pt } from '../length/length.ts';

import { imageJpeg } from './encodedImageFixture.ts';
import { createDocument } from './pdfDocument.ts';
import { rect } from './rect.ts';

const pdf = (options: ImageOptions): Uint8Array => {
  const document = createDocument();
  const image = document.image(options);
  document.addPage({ mediaBox: rect(pt(0), pt(0), pt(8), pt(8)) }).draw(content => {
    content.image(image, [8, 0, 0, 8, 0, 0]);
  });
  return document.save().toBytes();
};

it.each(['Flate', 'baseline', 'progressive', 'CMYK', 'mask'] as const)(
  'checks %s streams with qpdf and renders every pixel like raw samples in MuPDF',
  async kind => {
    await using directory = await mkdtempDisposable(path.join(tmpdir(), 'pdfwright-encoded-image-'));
    const components = kind === 'CMYK' ? 4 : 3;
    const jpeg = imageJpeg(components, kind === 'progressive');
    const decoded = decodeJpeg(jpeg);
    const samples = Uint8Array.from([...decoded.rows()].flatMap(row => [...row])).map(sample => (decoded.invertedCmyk ? 255 - sample : sample));
    const common = { width: 8, height: 8, bitsPerComponent: 8, colorSpace: components === 4 ? 'DeviceCMYK' : 'DeviceRGB' } as const;
    const alpha = Uint8Array.from({ length: 64 }, (_, index) => (kind === 'mask' ? 32 : (index * 53 + 17) % 256));
    const raw: ImageOptions = { ...common, samples, softMask: { width: 8, height: 8, samples: alpha } };
    const input: ImageOptions = {
      ...common,
      data: kind === 'Flate' || kind === 'mask' ? deflateZlib(samples) : jpeg,
      filter: kind === 'Flate' || kind === 'mask' ? 'FlateDecode' : 'DCTDecode',
      softMask: { width: 8, height: 8, data: kind === 'mask' ? imageJpeg(1) : deflateZlib(alpha), filter: kind === 'mask' ? 'DCTDecode' : 'FlateDecode' },
    };
    const images: Array<Uint8Array> = [];
    for (const [name, options] of [
      ['raw', raw],
      ['encoded', input],
    ] as const) {
      const file = path.join(directory.path, `${name}.pdf`);
      const output = path.join(directory.path, `${name}.ppm`);
      await writeFile(file, pdf(options));
      await runQpdf(['--check', file]);
      await runChecked('mutool', ['draw', '-q', '-r', '72', '-c', 'rgb', '-o', output, file]);
      images.push(new Uint8Array(await readFile(output)));
    }
    expect(images[1]).toStrictEqual(images[0]);
  },
);
