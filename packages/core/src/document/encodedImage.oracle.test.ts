import type { ImageOptions, ImageSourceOptions } from './image.ts';

import { mkdtempDisposable, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { expect, it } from 'vitest';

import { runChecked, runQpdf, runTool } from '../../../../scripts/readerOracle.ts';
import { InvalidArgumentError } from '../error/invalidArgumentError.ts';
import { deflateZlib } from '../flate/deflate.ts';
import { dynamicBlock, lengths, zlib } from '../flate/testing/dynamicBlockFixture.ts';
import { prepareFlateImage, prepareJpegImage } from '../index.ts';
import { decodeJpeg } from '../jpeg/decodeJpeg.ts';
import { pt } from '../length/length.ts';
import { buildPdf, latin1Text } from '../testing/pdfBuilder.ts';

import { createDocument } from './pdfDocument.ts';
import { rect } from './rect.ts';
import { dnlImageJpeg, imageJpeg, rgbImageJpeg } from './testing/encodedImageFixture.ts';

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

// Each block decodes to bytes of 42 with one tree in a shape zlib's inflate accepts or refuses: a literal 42 and the end of block, or a literal 42 and a match of length 3 at distance 1.
const LITERAL = lengths(257, { 42: 1, 256: 1 });
const MATCH_LITERALS = lengths(258, { 42: 1, 256: 2, 257: 2 });
const literalBlock = (literal = LITERAL, codeLengthLengths?: ReadonlyArray<number>): Uint8Array =>
  dynamicBlock(literal, [0], [42, 256], codeLengthLengths === undefined ? {} : { codeLengthLengths });
const matchBlock = (distance: Array<number>): Uint8Array => dynamicBlock(MATCH_LITERALS, distance, [42, [257, 0], 256]);

it.each([
  { tree: 'a complete code-length code', raw: literalBlock(), bytes: 1, decoded: true },
  { tree: 'a complete code-length code of two one-bit codes', raw: literalBlock(LITERAL, lengths(19, { 0: 1, 1: 1 })), bytes: 1, decoded: true },
  { tree: 'a code-length code of two two-bit codes', raw: literalBlock(LITERAL, lengths(19, { 0: 2, 1: 2 })), bytes: 1, decoded: false },
  { tree: 'a code-length code of codes 0, 10 and 110', raw: literalBlock(LITERAL, lengths(19, { 0: 1, 1: 2, 2: 3 })), bytes: 1, decoded: false },
  { tree: 'a literal/length code of two two-bit codes', raw: literalBlock(lengths(257, { 42: 2, 256: 2 })), bytes: 1, decoded: false },
  { tree: 'a literal/length code of codes 0, 10 and 110', raw: literalBlock(lengths(257, { 42: 1, 43: 2, 256: 3 })), bytes: 1, decoded: false },
  { tree: 'a distance code with no codes', raw: dynamicBlock(LITERAL, [0, 0, 0], [42, 256]), bytes: 1, decoded: true },
  { tree: 'a distance code of one one-bit code', raw: matchBlock([1]), bytes: 4, decoded: true },
  {
    tree: 'a distance code of one one-bit code at distance symbol 3',
    raw: dynamicBlock(MATCH_LITERALS, [0, 0, 0, 1], [42, 42, 42, 42, [257, 3], 256]),
    bytes: 7,
    decoded: true,
  },
  { tree: 'a complete distance code of two one-bit codes', raw: matchBlock([1, 1]), bytes: 4, decoded: true },
  { tree: 'a distance code of one two-bit code', raw: matchBlock([2]), bytes: 4, decoded: false },
  { tree: 'a distance code of two two-bit codes', raw: matchBlock([2, 2]), bytes: 4, decoded: false },
  { tree: 'a distance code of codes 0, 10 and 110', raw: matchBlock([1, 2, 3]), bytes: 4, decoded: false },
])('prepares a zlib image stream with $tree exactly when qpdf inflates it', async ({ raw, bytes, decoded }) => {
  await using directory = await mkdtempDisposable(path.join(tmpdir(), 'pdfwright-flate-tree-'));
  const data = zlib(raw, new Uint8Array(bytes).fill(42));
  let prepared: boolean;
  try {
    prepareFlateImage({ width: bytes, height: 1, components: 1, bitsPerComponent: 8, data });
    prepared = true;
  } catch (error: unknown) {
    if (!(error instanceof InvalidArgumentError) || error.reason !== 'invalid-image-data') {
      throw error;
    }
    prepared = false;
  }
  // The stream is written as it is, through the test builder, since a refused one cannot be written through the library.
  const image = `<< /Type /XObject /Subtype /Image /Width ${String(bytes)} /Height 1 /ColorSpace /DeviceGray /BitsPerComponent 8 /Filter /FlateDecode /Length ${String(data.length)} >>\nstream\n${latin1Text(data)}\nendstream`;
  const file = path.join(directory.path, 'image.pdf');
  await writeFile(
    file,
    buildPdf([
      {
        objects: [
          { number: 1, body: '<< /Type /Catalog /Pages 2 0 R >>' },
          { number: 2, body: '<< /Type /Pages /Kids [3 0 R] /Count 1 >>' },
          { number: 3, body: '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 8 8] /Resources << /XObject << /Im1 4 0 R >> >> /Contents 5 0 R >>' },
          { number: 4, body: image },
          { number: 5, body: '<< /Length 23 >>\nstream\n8 0 0 8 0 0 cm /Im1 Do\nendstream' },
        ],
        xref: 'classic',
        trailer: '/Root 1 0 R',
      },
    ]).bytes,
  );
  // qpdf exits 0 having written the inflated bytes, 42 being the character *, or exits 3 with a warning naming the stream it could not inflate.
  const run = await runTool('qpdf', ['--show-object=4', '--filtered-stream-data', file]);
  const inflated = run.code === 0 && run.output === '*'.repeat(bytes);
  if (!inflated && !(run.code === 3 && run.output.includes('error decoding stream data for object 4 0'))) {
    throw new Error(`qpdf exited ${String(run.code)}: ${run.output}`);
  }
  expect({ prepared, inflated }).toStrictEqual({ prepared: decoded, inflated: decoded });
});
