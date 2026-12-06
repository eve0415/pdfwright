import { mkdtempDisposable, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { magick, runChecked } from '../../../../../scripts/readerOracle.ts';
import { imageObject, renderImagePage } from '../../testing/imagePage.ts';
import { textPdfBytes } from '../../testing/textPdf.ts';

const SIZE = 64;
const DICTIONARY = `/Width ${String(SIZE)}/Height ${String(SIZE)}/ColorSpace/DeviceGray/BitsPerComponent 8/Filter/DCTDecode`;
const CONTENT = `${String(SIZE)} 0 0 ${String(SIZE)} 0 0 cm /Im1 Do`;

// A 64 by 64 grey JPEG of a vertical ramp from black to white, as cjpeg writes it at quality 90 from ImageMagick's gradient, with one 8 by 8 block to an MCU.
const rampJpeg = async (): Promise<Uint8Array> => {
  const pgm = await magick(['-size', `${String(SIZE)}x${String(SIZE)}`, 'gradient:black-white', '-depth', '8', 'pgm:-'], new Uint8Array());
  return (await runChecked('cjpeg', ['-grayscale', '-quality', '90'], pgm)).stdout;
};

const pdfOf = (jpeg: Uint8Array): Uint8Array =>
  textPdfBytes({
    pages: [{ content: CONTENT, resources: '/XObject<</Im1 100 0 R>>', entries: `/CropBox[0 0 ${String(SIZE)} ${String(SIZE)}]` }],
    objects: [imageObject(100, DICTIONARY, jpeg)],
  });

// Ghostscript's grey of each pixel of the page at 72 pixels per inch, one point to a pixel.
const ghostscriptGrey = async (pdf: Uint8Array): Promise<Uint8Array> => {
  await using directory = await mkdtempDisposable(path.join(tmpdir(), 'pdfwright-jpeg-cut-'));
  const input = path.join(directory.path, 'page.pdf');
  const output = path.join(directory.path, 'page.pgm');
  await writeFile(input, pdf);
  await runChecked('gs', ['-q', '-dSAFER', '-dBATCH', '-dNOPAUSE', '-sDEVICE=pgmraw', '-r72', '-dUseCropBox', `-sOutputFile=${output}`, input]);
  const bytes = new Uint8Array(await readFile(output));
  return bytes.subarray(bytes.length - SIZE * SIZE);
};

// The largest difference between two greys over the rows from `top` to `bottom`, exclusive, of a 64-pixel-wide page.
const largestDifference = (left: ArrayLike<number>, right: ArrayLike<number>, top: number, bottom: number): number => {
  let largest = 0;
  for (let at = top * SIZE; at < bottom * SIZE; at++) {
    largest = Math.max(largest, Math.abs((left[at] ?? Number.NaN) - (right[at] ?? Number.NaN)));
  }
  return largest;
};

describe('a sequential JPEG cut short of its EOI marker', () => {
  it('draws the MCU rows decoded before the data ends as the whole JPEG draws them and as Ghostscript does, leaves the rest transparent and warns once', async () => {
    const whole = await rampJpeg();
    // The first 60 percent of the bytes, which ends inside the entropy-coded data.
    const cut = whole.subarray(0, Math.floor(whole.length * 0.6));
    const reference = renderImagePage({ width: SIZE, height: SIZE, content: CONTENT, objects: [imageObject(100, DICTIONARY, whole)] });
    expect(reference.warnings).toStrictEqual([]);
    const page = renderImagePage({ width: SIZE, height: SIZE, content: CONTENT, objects: [imageObject(100, DICTIONARY, cut)] });
    const greys = Array.from({ length: SIZE * SIZE }, (_, pixel) => page.rgba[pixel * 4] ?? Number.NaN);
    const alphas = Array.from({ length: SIZE * SIZE }, (_, pixel) => page.rgba[pixel * 4 + 3] ?? Number.NaN);
    // The rows drawn are opaque and the rows below them transparent, with no row in between.
    const drawn = alphas.indexOf(0) / SIZE;
    expect(Number.isInteger(drawn)).toBe(true);
    expect(alphas).toStrictEqual(Array.from({ length: SIZE * SIZE }, (_, pixel) => (pixel < drawn * SIZE ? 255 : 0)));
    // Whole MCU rows of 8 output rows are drawn, at least one and not all.
    expect([drawn % 8, drawn >= 8 && drawn < SIZE]).toStrictEqual([0, true]);
    expect([...page.rgba.subarray(0, drawn * SIZE * 4)]).toStrictEqual([...reference.rgba.subarray(0, drawn * SIZE * 4)]);
    const detail: unknown = expect.stringMatching(/^image \/Im1 \(100 0 R\) is damaged: the rows after its damage are not drawn: /u);
    expect(page.warnings).toStrictEqual([{ kind: 'image-damaged', detail, reason: 'image-truncated' }]);
    const gs = await ghostscriptGrey(pdfOf(cut));
    const wholeGs = await ghostscriptGrey(pdfOf(whole));
    const measured = { drawnRows: drawn, gs: largestDifference(greys, gs, 0, drawn), gsBelowAgainstWhole: largestDifference(gs, wholeGs, drawn, drawn + 8) };
    process.stdout.write(`JPEG cut short: ${JSON.stringify(measured)}\n`);
    // 3 levels, as for the JPEG photographs of photographs.oracle.test.ts: each decoder's inverse DCT in its own arithmetic, libjpeg's in fixed point.
    expect(measured.gs).toBeLessThanOrEqual(3);
    // Ghostscript fills the MCU row the data ends in with blocks of no detail past the end, so it departs from the whole JPEG there: the rows drawn are every row whose blocks the data holds whole.
    expect(measured.gsBelowAgainstWhole).toBeGreaterThan(3);
  }, 60_000);
});
