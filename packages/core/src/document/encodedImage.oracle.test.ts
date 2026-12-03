import type { ImageOptions, ImageSourceOptions } from './image.ts';

import { mkdtempDisposable, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { expect, it } from 'vitest';

import { runChecked, runQpdf } from '../../../../scripts/readerOracle.ts';
import { InvalidArgumentError } from '../error/invalidArgumentError.ts';
import { deflateZlib } from '../flate/deflate.ts';
import { prepareFlateImage, prepareJpegImage } from '../index.ts';
import { decodeJpeg } from '../jpeg/decodeJpeg.ts';
import { pt } from '../length/length.ts';

import { dnlImageJpeg, imageJpeg, rgbImageJpeg } from './encodedImageFixture.ts';
import { createDocument } from './pdfDocument.ts';
import { rect } from './rect.ts';

const pdf = (options: ImageOptions | ImageSourceOptions): Uint8Array => {
  const document = createDocument();
  const image = document.image(options);
  document.addPage({ mediaBox: rect(pt(0), pt(0), pt(8), pt(8)) }).draw(content => {
    content.image(image, [8, 0, 0, 8, 0, 0]);
  });
  return document.save().toBytes();
};

it.each(['Flate', 'baseline', 'progressive', 'CMYK', 'mask'] as const)(
  'checks %s streams with qpdf and renders every pixel like raw samples in MuPDF, Poppler and Ghostscript',
  async kind => {
    await using directory = await mkdtempDisposable(path.join(tmpdir(), 'pdfwright-encoded-image-'));
    const components = kind === 'CMYK' ? 4 : 3;
    const jpeg = imageJpeg(components, kind === 'progressive');
    const decoded = decodeJpeg(jpeg);
    const samples = Uint8Array.from([...decoded.rows()].flatMap(row => [...row])).map(sample => (decoded.invertedCmyk ? 255 - sample : sample));
    const common = { width: 8, height: 8, bitsPerComponent: 8, colorSpace: components === 4 ? 'DeviceCMYK' : 'DeviceRGB' } as const;
    const alpha = Uint8Array.from({ length: 64 }, (_, index) => (kind === 'mask' ? 32 : (index * 53 + 17) % 256));
    const raw: ImageOptions = { ...common, samples, softMask: { width: 8, height: 8, samples: alpha } };
    const layout = { width: 8, height: 8, components, bitsPerComponent: 8 } as const;
    const softMask =
      kind === 'mask'
        ? ({ width: 8, height: 8, data: imageJpeg(1), filter: 'DCTDecode' } as const)
        : ({ width: 8, height: 8, data: deflateZlib(alpha), filter: 'FlateDecode' } as const);
    const source =
      kind === 'Flate' || kind === 'mask'
        ? prepareFlateImage({ ...layout, data: deflateZlib(samples), softMask })
        : prepareJpegImage({ ...layout, data: jpeg, softMask });
    const input: ImageSourceOptions = { source, colorSpace: common.colorSpace };
    const images: Array<Array<Uint8Array>> = [[], [], []];
    for (const [name, options] of [
      ['raw', raw],
      ['encoded', input],
    ] as const) {
      const file = path.join(directory.path, `${name}.pdf`);
      const output = path.join(directory.path, `${name}-mu.ppm`);
      const poppler = path.join(directory.path, `${name}-poppler`);
      const ghostscript = path.join(directory.path, `${name}-gs.ppm`);
      await writeFile(file, pdf(options));
      await runQpdf(['--check', file]);
      await runChecked('mutool', ['draw', '-q', '-r', '72', '-c', 'rgb', '-o', output, file]);
      await runChecked('pdftoppm', ['-r', '72', '-singlefile', file, poppler]);
      await runChecked('gs', ['-q', '-dNOPAUSE', '-dBATCH', '-dSAFER', '-sDEVICE=ppmraw', '-r72', `-sOutputFile=${ghostscript}`, file]);
      for (const [index, image] of [output, `${poppler}.ppm`, ghostscript].entries()) {
        images[index]?.push(new Uint8Array(await readFile(image)));
      }
    }
    for (const imagesByRenderer of images) {
      expect(imagesByRenderer[1]).toStrictEqual(imagesByRenderer[0]);
    }
  },
);

const LAYOUT = { width: 8, height: 8, components: 3, bitsPerComponent: 8 } as const;

it.each([
  {
    name: 'predictor 16',
    run: () =>
      prepareFlateImage({
        ...LAYOUT,
        data: deflateZlib(Uint8Array.from({ length: 8 * 25 }, (_, index) => (index % 25 === 0 ? 0 : 31))),
        decodeParms: { predictor: 16, columns: 8, colors: 3 },
      }),
    reason: 'invalid-image-data',
  },
  { name: 'DNL height 0', run: () => prepareJpegImage({ ...LAYOUT, data: dnlImageJpeg(0) }), reason: 'image-jpeg-dnl' },
  { name: 'DNL height 16', run: () => prepareJpegImage({ ...LAYOUT, data: dnlImageJpeg(16) }), reason: 'image-jpeg-dnl' },
  { name: 'RGB without APP14', run: () => prepareJpegImage({ ...LAYOUT, data: rgbImageJpeg(false) }), reason: 'image-jpeg-color-transform' },
] as const)('refuses $name before writing an image that PDF readers interpret differently', ({ run, reason }) => {
  expect(run).toThrow(InvalidArgumentError);
  expect(run).toThrow(expect.objectContaining({ reason }));
});
