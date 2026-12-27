import { closeSync, openSync, writeSync } from 'node:fs';
import { Readable } from 'node:stream';
import { isUint8Array } from 'node:util/types';
import { createDeflate } from 'node:zlib';

/** The image each page of a generated print file holds. */
export interface PrintImage {
  readonly width: number;
  readonly height: number;
  readonly colorSpace: 'DeviceRGB' | 'DeviceCMYK';
  /** The sample rows of one page's image, top row first, generated afresh at each call. */
  readonly rows: () => Iterable<Uint8Array>;
}

const writeAll = (file: number, bytes: Uint8Array): number => {
  let offset = 0;
  while (offset < bytes.length) {
    offset += writeSync(file, bytes, offset);
  }
  return bytes.length;
};

/**
 * Writes an A4 print file of `pageCount` pages to `filePath`, each page drawing its own `image`, two stroked rectangles and a Separation colour space, without holding the file in memory.
 * Returns the total length of the image streams, which a save that leaves the images as they are carries unchanged.
 */
export const writePrintFixture = async (filePath: string, pageCount: number, image: PrintImage): Promise<number> => {
  const file = openSync(filePath, 'w+');
  const encoder = new TextEncoder();
  let length = 0;
  const offsets: Array<number> = [0];
  let imageBytes = 0;
  const write = (value: string | Uint8Array): void => {
    length += writeAll(file, typeof value === 'string' ? encoder.encode(value) : value);
  };
  const start = (number: number): void => {
    offsets[number] = length;
    write(`${String(number)} 0 obj\n`);
  };
  try {
    write('%PDF-1.7\n');
    start(1);
    write('<</Type/Catalog/Pages 2 0 R>>\nendobj\n');
    start(2);
    write(
      `<</Type/Pages/Count ${String(pageCount)}/Kids[${Array.from({ length: pageCount }, (_, index) => `${String(3 + index * 3)} 0 R`).join(' ')}]>>\nendobj\n`,
    );
    const writePage = async (page: number): Promise<void> => {
      const number = 3 + page * 3;
      start(number);
      write(
        `<</Type/Page/Parent 2 0 R/MediaBox[0 0 595.28 841.89]/Resources<</XObject<</Im ${String(number + 2)} 0 R>>/ColorSpace<</Spot[/Separation/Varnish/DeviceCMYK<</FunctionType 2/Domain[0 1]/C0[0 0 0 0]/C1[0 0 0 0.2]/N 1>>]>>>>/Contents ${String(number + 1)} 0 R>>\nendobj\n`,
      );
      const content = 'q 595 0 0 841 0 0 cm /Im Do Q 0 0 0 1 k 5 5 585 831 re S /Spot cs 1 scn 20 20 555 801 re S';
      start(number + 1);
      write(`<</Length ${String(content.length)}>>\nstream\n${content}\nendstream\nendobj\n`);
      start(number + 2);
      const dictionaryAt = length;
      write(' '.repeat(180));
      write('stream\n');
      const streamAt = length;
      for await (const chunk of Readable.from(image.rows()).pipe(createDeflate({ level: 1 }))) {
        if (!isUint8Array(chunk)) {
          throw new TypeError('deflate returned non-byte data');
        }
        write(chunk);
      }
      const streamLength = length - streamAt;
      imageBytes += streamLength;
      write('\nendstream\nendobj\n');
      const dictionary = `<</Type/XObject/Subtype/Image/Width ${String(image.width)}/Height ${String(image.height)}/ColorSpace/${image.colorSpace}/BitsPerComponent 8/Filter/FlateDecode/Length ${String(streamLength)}>>`;
      if (dictionary.length > 180) {
        throw new Error('image dictionary is too long');
      }
      writeSync(file, dictionary.padEnd(180, ' '), dictionaryAt);
    };
    const writePages = async (page: number): Promise<void> => {
      if (page === pageCount) {
        return;
      }
      await writePage(page);
      await writePages(page + 1);
    };
    await writePages(0);
    const xref = length;
    write(`xref\n0 ${String(offsets.length)}\n0000000000 65535 f \n`);
    for (const offset of offsets.slice(1)) {
      write(`${String(offset).padStart(10, '0')} 00000 n \n`);
    }
    write(`trailer<</Size ${String(offsets.length)}/Root 1 0 R>>\nstartxref\n${String(xref)}\n%%EOF\n`);
  } finally {
    closeSync(file);
  }
  return imageBytes;
};
