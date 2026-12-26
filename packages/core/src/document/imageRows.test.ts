import type { PdfDirectObject, PdfReference } from '../object/pdfObject.ts';
import type { StreamBytes } from '../object/publicObject.ts';
import type { LoadWarning } from '../parse/loadWarning.ts';
import type { ImageRowsLayout, ImageRowsOptions } from './imageRows.ts';
import type { LoadedDocument, LoadOptions } from './loadDocument.ts';

import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import fograBytes from '../../../../tests/fixtures/icc/fogra28l.icc?icc-bytes';
import srgbBytes from '../../../../tests/fixtures/icc/sRGB2014.icc?icc-bytes';
import { convertToCmyk } from '../colorConvert/convertToCmyk.ts';
import { encodeAscii85 } from '../colorConvert/inlineAscii85.ts';
import { InvalidArgumentError } from '../error/invalidArgumentError.ts';
import { ParseError } from '../error/parseError.ts';
import { ResourceLimitError } from '../error/resourceLimitError.ts';
import { UnsupportedFeatureError } from '../error/unsupportedFeatureError.ts';
import { mustPropagate } from '../error/workBudget.ts';
import { adler32 } from '../flate/adler32.ts';
import { deflateZlib } from '../flate/deflate.ts';
import { walkPaints } from '../inspect/paints/walkPaints.ts';
import { decodeJpeg, decodeJpegRows } from '../jpeg/decodeJpeg.ts';
import { PdfDictionaryEntries } from '../object/pdfDictionaryEntries.ts';
import { pdfArray, pdfDictionary, pdfInteger, pdfName, pdfReference, pdfString } from '../object/pdfObject.ts';
import { operationBudgets, withBudgets } from '../operation/operation.ts';
import {
  AC_EOB,
  acBandJpeg,
  DC_CATEGORIES,
  dcBits,
  dcJpeg,
  dcRefinementJpeg,
  entropyBytes,
  jpeg,
  layout,
  Q_EIGHT,
  segment,
  sof,
  sos,
} from '../testing/jpegFixture.ts';
import { buildPdf, latin1Bytes, latin1Text, streamBody } from '../testing/pdfBuilder.ts';
import { atCuts, atEveryCut, cutPositions } from '../testing/streamCuts.ts';
import { zeroRunZlib } from '../testing/zeroRunZlib.ts';

import { createBudget } from './budget.ts';
import { internalsOf, withDocumentOperation } from './documentInternals.ts';
import { openImageRows, readImageRowsOptions } from './imageRows.ts';
import { loadDocument } from './loadDocument.ts';
import { readDecodedStream } from './loadedStreams.ts';

const source = buildPdf([
  {
    xref: 'classic',
    trailer: '/Root 1 0 R',
    objects: [
      { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
      { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
      { number: 3, body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 10 10]>>' },
    ],
  },
]).bytes;

const load = (options?: LoadOptions): LoadedDocument => loadDocument(source, options);

type Entries = Readonly<Record<string, PdfDirectObject>>;

const dictionaryOf = (entries: Entries): PdfDictionaryEntries =>
  new PdfDictionaryEntries(Object.entries(entries).map(([key, value]) => [pdfName(key).bytes, value]));

// An image XObject of `entries`, with Type and Subtype, holding `data`.
const addImage = (document: LoadedDocument, entries: Entries, data: StreamBytes): PdfReference =>
  document.object({ kind: 'stream', dictionary: dictionaryOf({ Type: pdfName('XObject'), Subtype: pdfName('Image'), ...entries }), data });

const gray = (width: number, height: number, bits = 8) => ({
  Width: pdfInteger(width),
  Height: pdfInteger(height),
  ColorSpace: pdfName('DeviceGray'),
  BitsPerComponent: pdfInteger(bits),
});

const rgb = (width: number, height: number, bits = 8) => ({ ...gray(width, height, bits), ColorSpace: pdfName('DeviceRGB') });

const flate = (parameters?: Entries) =>
  parameters === undefined ? { Filter: pdfName('FlateDecode') } : { Filter: pdfName('FlateDecode'), DecodeParms: pdfDictionary(dictionaryOf(parameters)) };

// A ColorSpace resource dictionary of `entries` (ISO 32000-1:2008, 7.8.3).
const spaces = (entries: Entries) => pdfDictionary(dictionaryOf(entries));

const concat = (parts: ReadonlyArray<Uint8Array>): Uint8Array<ArrayBuffer> => {
  const output = new Uint8Array(parts.reduce((total, part) => total + part.length, 0));
  let at = 0;
  for (const part of parts) {
    output.set(part, at);
    at += part.length;
  }
  return output;
};

// `count` rows of `size` bytes whose values differ between neighbours along both axes, so that every predictor's left, above and upper-left neighbours differ.
const sampleRows = (size: number, count: number, seed = 1): Array<Uint8Array<ArrayBuffer>> =>
  Array.from({ length: count }, (_, row) =>
    Uint8Array.from({ length: size }, (_unused, index) => (index * 37 + row * row * 11 + seed * 101 + ((index * row) % 7) * 29) % 256),
  );

// The device colour space of 1, 3 or 4 components.
const deviceSpace = (components: number): string => (components === 1 ? 'DeviceGray' : components === 3 ? 'DeviceRGB' : 'DeviceCMYK');

// `data` cut into rows of `size` bytes.
const sampleRowsOf = (data: Uint8Array, size: number): Array<Uint8Array> =>
  Array.from({ length: Math.ceil(data.length / size) }, (_, row) => data.subarray(row * size, row * size + size));

// ISO 32000-1:2008, 7.4.5: runs of up to 128 bytes copied literally, each led by its length less one, and 128 at the end of the data.
const runLengthEncode = (data: Uint8Array): Uint8Array<ArrayBuffer> => Uint8Array.of(...sampleRowsOf(data, 128).flatMap(run => [run.length - 1, ...run]), 128);

// The byte 42 run-length encoded `count` times over, and an image of one sample behind as many RunLengthDecode filters.
const encodedRuns = (count: number): Uint8Array => Array.from({ length: count }).reduce<Uint8Array>(data => runLengthEncode(data), Uint8Array.of(42));
const runLengthChain = (count: number) => ({ ...gray(1, 1), Filter: pdfArray(Array.from({ length: count }, () => pdfName('RunLengthDecode'))) });

// PNG Third Edition, 9.4: the Paeth predictor, written from the specification rather than shared with the decoder.
const paethPredictor = (left: number, above: number, upperLeft: number): number => {
  const estimate = left + above - upperLeft;
  const toLeft = Math.abs(estimate - left);
  const toAbove = Math.abs(estimate - above);
  const toUpperLeft = Math.abs(estimate - upperLeft);
  if (toLeft <= toAbove && toLeft <= toUpperLeft) {
    return left;
  }
  return toAbove <= toUpperLeft ? above : upperLeft;
};

// The rows filtered with the PNG filter type `tagOf` gives each row, each led by its tag (ISO 32000-1:2008, 7.4.4.4; PNG Third Edition, 9.2).
const pngEncode = (rows: ReadonlyArray<Uint8Array>, bytesPerPixel: number, tagOf: (row: number) => number): Uint8Array<ArrayBuffer> => {
  const output: Array<number> = [];
  for (const [row, samples] of rows.entries()) {
    const tag = tagOf(row);
    const above = rows[row - 1];
    output.push(tag);
    for (const [index, sample] of samples.entries()) {
      const left = index >= bytesPerPixel ? (samples[index - bytesPerPixel] ?? 0) : 0;
      const up = above?.[index] ?? 0;
      const upperLeft = index >= bytesPerPixel ? (above?.[index - bytesPerPixel] ?? 0) : 0;
      const prediction = [0, left, up, Math.floor((left + up) / 2), paethPredictor(left, up, upperLeft)][tag] ?? 0;
      output.push((sample - prediction + 256) % 256);
    }
  }
  return Uint8Array.from(output);
};

const componentAt = (row: Uint8Array, index: number, bits: number): number => {
  if (bits === 16) {
    return (row[index * 2] ?? 0) * 256 + (row[index * 2 + 1] ?? 0);
  }
  const bit = index * bits;
  return ((row[Math.floor(bit / 8)] ?? 0) >> (8 - bits - (bit % 8))) & ((1 << bits) - 1);
};

const setComponent = (row: Uint8Array, index: number, bits: number, value: number): void => {
  if (bits === 16) {
    row[index * 2] = Math.floor(value / 256);
    row[index * 2 + 1] = value % 256;
    return;
  }
  const bit = index * bits;
  const shift = 8 - bits - (bit % 8);
  const at = Math.floor(bit / 8);
  row[at] = ((row[at] ?? 0) & ~(((1 << bits) - 1) << shift)) | (value << shift);
};

// ISO 32000-1:2008, 7.4.4.4, NOTE 1: TIFF Predictor 2 replaces each component, after the first `colors`, with its difference from the same component of the sample to its left, modulo 2^bits.
const tiffEncode = (rows: ReadonlyArray<Uint8Array>, colors: number, columns: number, bits: number): Uint8Array<ArrayBuffer> =>
  concat(
    rows.map(samples => {
      const output = Uint8Array.from(samples);
      for (let index = colors; index < colors * columns; index++) {
        setComponent(output, index, bits, (componentAt(samples, index, bits) - componentAt(samples, index - colors, bits) + 2 ** bits) % 2 ** bits);
      }
      return output;
    }),
  );

// A zlib stream holding `bytes` in one final stored block (RFC 1950, 2.2; RFC 1951, 3.2.4), whose decoded bytes are its input byte for byte.
const storedZlib = (bytes: Uint8Array): Uint8Array<ArrayBuffer> => {
  const length = bytes.length;
  const check = adler32(bytes);
  return Uint8Array.of(
    0x78,
    0x01,
    0x01,
    length & 0xff,
    length >> 8,
    ~length & 0xff,
    (~length >> 8) & 0xff,
    ...bytes,
    check >>> 24,
    (check >>> 16) & 0xff,
    (check >>> 8) & 0xff,
    check & 0xff,
  );
};
// The bytes of a stored zlib stream before its block's data.
const STORED_HEADER = 7;

// A zlib stream holding `bytes` in stored blocks of up to 1,024 bytes, the last one final (RFC 1950, 2.2; RFC 1951, 3.2.4), so that its encoded data runs alongside its decoded data and inflating a chunk of output reads little input past it.
const storedBlocksZlib = (bytes: Uint8Array): Uint8Array<ArrayBuffer> => {
  const parts: Array<Uint8Array> = [Uint8Array.of(0x78, 0x01)];
  for (let at = 0; at < bytes.length; at += 1024) {
    const block = bytes.subarray(at, at + 1024);
    const length = block.length;
    parts.push(Uint8Array.of(at + 1024 >= bytes.length ? 1 : 0, length & 0xff, length >> 8, ~length & 0xff, (~length >> 8) & 0xff), block);
  }
  const check = adler32(bytes);
  parts.push(Uint8Array.of(check >>> 24, (check >>> 16) & 0xff, (check >>> 8) & 0xff, check & 0xff));
  return concat(parts);
};

// A zlib stream holding `symbols`, literals 0 to 255 or the length codes 280 to 287, in one final fixed Huffman block closed by its end-of-block code, with `check` as its Adler-32 (RFC 1950, 2.2; RFC 1951, 3.2.6), whose codes are packed from their most significant bit.
const fixedCodesZlib = (symbols: ReadonlyArray<number>, check: number): Uint8Array<ArrayBuffer> => {
  const output: Array<number> = [];
  let buffer = 0;
  let count = 0;
  const put = (value: number, length: number): void => {
    for (let bit = 0; bit < length; bit++) {
      buffer |= ((value >>> bit) & 1) << count;
      count++;
      if (count === 8) {
        output.push(buffer);
        buffer = 0;
        count = 0;
      }
    }
  };
  const code = (value: number, length: number): void => {
    for (let bit = length - 1; bit >= 0; bit--) {
      put((value >>> bit) & 1, 1);
    }
  };
  put(1, 1);
  put(1, 2);
  for (const symbol of symbols) {
    if (symbol < 144) {
      code(0b0011_0000 + symbol, 8);
    } else if (symbol < 256) {
      code(0b1_1001_0000 + symbol - 144, 9);
    } else {
      code(0b1100_0000 + symbol - 280, 8);
    }
  }
  code(0, 7);
  if (count > 0) {
    output.push(buffer);
  }
  return Uint8Array.of(0x78, 0x01, ...output, check >>> 24, (check >>> 16) & 0xff, (check >>> 8) & 0xff, check & 0xff);
};

// A zlib stream holding `bytes` as literals in one final fixed Huffman block (RFC 1951, 3.2.6).
const fixedLiteralsZlib = (bytes: Uint8Array): Uint8Array<ArrayBuffer> => fixedCodesZlib([...bytes], adler32(bytes));

// Literal LZW codes between Clear and EOD, all 9 bits wide (ISO 32000-1:2008, 7.4.4.2), for data of fewer than 250 bytes.
const lzwLiterals = (bytes: Uint8Array): Uint8Array<ArrayBuffer> => {
  const bits = [256, ...bytes, 257].map(code => code.toString(2).padStart(9, '0')).join('');
  const chunks = bits.match(/.{1,8}/gu) ?? [];
  return Uint8Array.from(chunks, chunk => Number.parseInt(chunk.padEnd(8, '0'), 2));
};

const readRows = (document: LoadedDocument, reference: PdfReference, options?: ImageRowsOptions): Array<Uint8Array> => [
  ...document.imageRows(reference, options),
];

// The layout fields of a read of rows other than heldBytes, which imageRowsHeldBytes.test.ts covers.
type RowsLayout = Omit<ImageRowsLayout, 'heldBytes'>;
const layoutOf = ({ width, height, components, bitsPerComponent, rowBytes, colorSpaceFamily, jpeg }: ImageRowsLayout): RowsLayout => ({
  width,
  height,
  components,
  bitsPerComponent,
  rowBytes,
  colorSpaceFamily,
  jpeg,
});

// An ICCBased space whose profile gives an indirect N of `components` (ISO 32000-1:2008, 8.6.5.5, Table 66).
const iccBased = (document: LoadedDocument, components: number): PdfDirectObject =>
  pdfArray([
    pdfName('ICCBased'),
    document.object({ kind: 'stream', dictionary: dictionaryOf({ N: document.object(pdfInteger(components)) }), data: new Uint8Array() }),
  ]);

// `count` colorant names, and a tint transform that reading the rows of an image does not read.
const inkNames = (count: number) => pdfArray(Array.from({ length: count }, (_, index) => pdfName(`Ink${String(index)}`)));
const tint = (document: LoadedDocument) =>
  document.object({ kind: 'stream', dictionary: dictionaryOf({ FunctionType: pdfInteger(4) }), data: new Uint8Array() });

// The rows read before the read throws, and what it throws.
const rowsUntilError = (generator: Iterable<Uint8Array>) => {
  const rows: Array<Uint8Array> = [];
  try {
    for (const row of generator) {
      rows.push(row);
    }
  } catch (error: unknown) {
    return { rows, error };
  }
  return { rows, error: undefined };
};

const readUntilError = (document: LoadedDocument, reference: PdfReference) => rowsUntilError(document.imageRows(reference));

const clamp = (value: number, high: number): number => Math.min(Math.max(value, 0), high);

/**
 * `rows` encoded so that the bytes decoded from the first `cut` encoded bytes can be counted from `cut` alone, without decoding:
 * - `stored`, one stored deflate block, which holds the bytes after its 7-byte header as they are (RFC 1951, 3.2.4);
 * - `fixed`, one fixed Huffman block of 8- and 9-bit literal codes after its 3 header bits, of which every code whose last bit is present decodes (RFC 1951, 3.2.6);
 * - `png`, one stored block of the rows each led by its PNG tag, of which the predictor yields every sample present after its row's tag (ISO 32000-1:2008, 7.4.4.4);
 * - `runs`, RunLengthDecode literal runs of `run` bytes, then 128, of which only whole runs decode (7.4.5).
 */
const cutFixture = (kind: 'stored' | 'fixed' | 'png' | 'runs', rows: ReadonlyArray<Uint8Array>, data: Uint8Array, run: number) => {
  const size = rows[0]?.length ?? 0;
  if (kind === 'stored') {
    return { entries: flate(), encoded: storedZlib(data), decodedAt: (cut: number) => clamp(cut - STORED_HEADER, data.length) };
  }
  if (kind === 'fixed') {
    // The bit after each literal's code, counted from the start of the deflate data.
    const ends: Array<number> = [];
    for (const byte of data) {
      ends.push((ends.at(-1) ?? 3) + (byte < 144 ? 8 : 9));
    }
    return { entries: flate(), encoded: fixedLiteralsZlib(data), decodedAt: (cut: number) => ends.filter(end => end <= (cut - 2) * 8).length };
  }
  if (kind === 'png') {
    const tagged = pngEncode(rows, 1, row => row % 5);
    return {
      entries: flate({ Predictor: pdfInteger(12), Columns: pdfInteger(size) }),
      encoded: storedZlib(tagged),
      decodedAt: (cut: number) => {
        const inflated = clamp(cut - STORED_HEADER, tagged.length);
        return Math.floor(inflated / (size + 1)) * size + Math.max((inflated % (size + 1)) - 1, 0);
      },
    };
  }
  const pieces = sampleRowsOf(data, run);
  return {
    entries: { Filter: pdfName('RunLengthDecode') },
    encoded: Uint8Array.from([...pieces.flatMap(piece => [piece.length - 1, ...piece]), 128]),
    decodedAt: (cut: number) => {
      let at = 0;
      let decoded = 0;
      for (const piece of pieces) {
        at += piece.length + 1;
        if (at <= cut) {
          decoded += piece.length;
        }
      }
      return decoded;
    },
  };
};

// `data` with its last byte changed, which for a zlib stream damages the Adler-32 of the inflated data (RFC 1950, 2.2).
const damagedLast = (data: Uint8Array): Uint8Array<ArrayBuffer> => {
  const damaged = Uint8Array.from(data);
  damaged[damaged.length - 1] = (damaged.at(-1) ?? 0) ^ 0xff;
  return damaged;
};

// `bytes` as hexadecimal digits, followed by `tail`.
const hexOf = (bytes: Uint8Array, tail = ''): Uint8Array => new TextEncoder().encode(`${bytes.toHex()}${tail}`);
// A zlib stream of `bytes` with a wrong Adler-32, then a byte after it and `after` spaces.
const trailedZlib = (bytes: Uint8Array, after = 0): Uint8Array =>
  concat([damagedLast(deflateZlib(bytes)), Uint8Array.of(0), new TextEncoder().encode(' '.repeat(after))]);

// The rows read, what the read throws, and every warning onWarning is given, in order.
const readWarnings = (document: LoadedDocument, reference: PdfReference, options?: ImageRowsOptions) => {
  const warnings: Array<LoadWarning> = [];
  const read = rowsUntilError(
    document.imageRows(reference, {
      ...options,
      onWarning: warning => {
        warnings.push(warning);
      },
    }),
  );
  return { ...read, warnings };
};

// The rows a read of every row with onWarning yields, calling `afterRows` once it has `height` of them, what it throws, and the warnings it gives.
const readCallingAfterRows = (document: LoadedDocument, reference: PdfReference, height: number, afterRows: () => void) => {
  const rows: Array<Uint8Array> = [];
  const warnings: Array<LoadWarning> = [];
  try {
    for (const row of document.imageRows(reference, {
      onWarning: warning => {
        warnings.push(warning);
      },
    })) {
      rows.push(row);
      if (rows.length === height) {
        afterRows();
      }
    }
  } catch (error: unknown) {
    return { rows, error, warnings };
  }
  return { rows, error: undefined, warnings };
};

// What `run` returns, or what it throws.
const outcome = <T>(run: () => T): { readonly value: T } | { readonly error: unknown } => {
  try {
    return { value: run() };
  } catch (error: unknown) {
    return { error };
  }
};

// The object numbers an onIndirectRead observer is told about, and what `run` returns.
const observe = <T>(run: (onIndirectRead: (reference: Readonly<PdfReference>) => void) => T): readonly [ReadonlyArray<number>, T] => {
  const numbers: Array<number> = [];
  const value = run(followed => {
    numbers.push(followed.objectNumber);
  });
  return [numbers, value];
};

const internalObjects = (document: LoadedDocument) => {
  const internals = internalsOf(document);
  if (internals === undefined) {
    throw new Error('expected a loaded document');
  }
  return internals.objects;
};

// The processed bytes `run` charges to fresh budgets of its own.
const chargeOf = (run: () => void): number => {
  const budgets = operationBudgets({ maxProcessedBytes: Number.MAX_SAFE_INTEGER, maxImageBytes: Number.MAX_SAFE_INTEGER });
  withBudgets(budgets, run);
  return budgets.meter.used;
};

// The processed bytes reading the first `count` rows charges once the call has opened them.
const rowsCharge = (document: LoadedDocument, reference: PdfReference, count: number): number => {
  const objects = internalObjects(document);
  const rows = withDocumentOperation(document, () => openImageRows(objects, reference, Number.MAX_SAFE_INTEGER));
  return chargeOf(() => {
    let read = 0;
    for (const _row of rows()) {
      read += 1;
      if (read === count) {
        break;
      }
    }
    expect(read).toBe(count);
  });
};

// The processed bytes decoding the stream charges, and those of reading its rows once the call has opened them.
const charges = (document: LoadedDocument, reference: PdfReference) => {
  const objects = internalObjects(document);
  const decoded = chargeOf(() => {
    readDecodedStream(objects, reference, Number.MAX_SAFE_INTEGER);
  });
  const rows = withDocumentOperation(document, () => openImageRows(objects, reference, Number.MAX_SAFE_INTEGER));
  return {
    decoded,
    rows: chargeOf(() => {
      for (const row of rows()) {
        expect(row.length).toBeGreaterThan(0);
      }
    }),
  };
};

// The rows read from an image and what the read throws, with what reading them charges once the call has opened them, less the encoded data.
const readCharged = (entries: Entries, data: Uint8Array) => {
  const document = load();
  const reference = addImage(document, entries, data);
  const objects = internalObjects(document);
  const open = withDocumentOperation(document, () => openImageRows(objects, reference, Number.MAX_SAFE_INTEGER));
  let read: ReturnType<typeof rowsUntilError> = { rows: [], error: undefined };
  const charged = chargeOf(() => {
    read = rowsUntilError(open());
  });
  return { ...read, charged: charged - data.length };
};

// The unconverted rows of the DeviceRGB image, object 5, of the page loadImagePage loads.
const imagePageRows = sampleRows(6, 3, 59);

// A document whose page draws an unfiltered DeviceRGB image of 2 by 3 samples, object 5.
const loadImagePage = (): LoadedDocument =>
  loadDocument(
    buildPdf([
      {
        xref: 'classic',
        trailer: '/Root 1 0 R',
        objects: [
          { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
          { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
          { number: 3, body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 10 10]/Resources<</XObject<</Im 5 0 R>>>>/Contents 4 0 R>>' },
          { number: 4, body: streamBody('', '/Im Do') },
          {
            number: 5,
            body: streamBody('/Type/XObject/Subtype/Image/Width 2/Height 3/BitsPerComponent 8/ColorSpace/DeviceRGB', latin1Text(concat(imagePageRows))),
          },
        ],
      },
    ]).bytes,
  );

const convert = (document: LoadedDocument): void => {
  convertToCmyk(document, { sourceRgbProfile: srgbBytes, outputProfile: fograBytes, outputIntent: { outputConditionIdentifier: 'FOGRA28' } });
};

// The rows decodeJpeg gives for `data`, under `colorTransform` when it is given.
const decoded = (data: Uint8Array, colorTransform?: 0 | 1): Array<Uint8Array> => [
  ...decodeJpeg(data, colorTransform === undefined ? {} : { colorTransform }).rows(),
];

// A DCTDecode image of `width` by `height` samples of 8 bits in the device space `space`, behind `filters`.
const dct = (space: string, width: number, height: number, filters: ReadonlyArray<string> = ['DCTDecode']) => ({
  Width: pdfInteger(width),
  Height: pdfInteger(height),
  ColorSpace: pdfName(space),
  BitsPerComponent: pdfInteger(8),
  Filter: pdfArray(filters.map(name => pdfName(name))),
});

// DecodeParms giving a ColorTransform of `value` (ISO 32000-1:2008, 7.4.8, Table 13).
const colorTransform = (value: number) => ({ DecodeParms: pdfDictionary(dictionaryOf({ ColorTransform: pdfInteger(value) })) });

describe('imageRows', () => {
  describe('predictors', () => {
    it.each([
      ['None', 0],
      ['Sub', 1],
      ['Up', 2],
      ['Average', 3],
      ['Paeth', 4],
    ])('undoes the PNG %s filter on every row as decodeStream does', (_name, tag) => {
      const document = load();
      // Five RGB samples a row: three bytes a pixel, so left, above and upper left are different bytes.
      const rows = sampleRows(15, 4);
      const reference = addImage(
        document,
        { ...rgb(5, 4), ...flate({ Predictor: pdfInteger(15), Colors: pdfInteger(3), Columns: pdfInteger(5) }) },
        deflateZlib(pngEncode(rows, 3, () => tag)),
      );
      const read = readRows(document, reference);
      expect(read).toStrictEqual(rows);
      expect(concat(read)).toStrictEqual(document.decodeStream(reference).data);
    });

    it('undoes 16-bit PNG rows whose filter changes from row to row', () => {
      const document = load();
      // Three 16-bit grey samples a row: two bytes a pixel.
      const rows = sampleRows(6, 10, 3);
      const reference = addImage(
        document,
        { ...gray(3, 10, 16), ...flate({ Predictor: pdfInteger(12), BitsPerComponent: pdfInteger(16), Columns: pdfInteger(3) }) },
        deflateZlib(pngEncode(rows, 2, row => (row * 3) % 5)),
      );
      const read = readRows(document, reference);
      expect(read).toStrictEqual(rows);
      expect(concat(read)).toStrictEqual(document.decodeStream(reference).data);
    });

    it.each([1, 2, 4, 8, 16])('undoes TIFF Predictor 2 at %i bits per component as decodeStream does', bits => {
      const document = load();
      // Seven RGB samples a row, which at 1, 2 and 4 bits end inside a byte, padded to it (ISO 32000-1:2008, 8.9.3).
      const size = Math.ceil((7 * 3 * bits) / 8);
      const rows = sampleRows(size, 5, bits).map(row => {
        const padded = Uint8Array.from(row);
        const used = 7 * 3 * bits;
        if (used % 8 !== 0) {
          padded[size - 1] = (padded[size - 1] ?? 0) & (0xff << (8 - (used % 8)));
        }
        return padded;
      });
      const reference = addImage(
        document,
        { ...rgb(7, 5, bits), ...flate({ Predictor: pdfInteger(2), Colors: pdfInteger(3), BitsPerComponent: pdfInteger(bits), Columns: pdfInteger(7) }) },
        deflateZlib(tiffEncode(rows, 3, 7, bits)),
      );
      const read = readRows(document, reference);
      expect(read).toStrictEqual(rows);
      expect(concat(read)).toStrictEqual(document.decodeStream(reference).data);
    });

    it('undoes TIFF Predictor 2 after LZWDecode', () => {
      const document = load();
      const rows = sampleRows(12, 6, 9);
      const reference = addImage(
        document,
        {
          ...rgb(4, 6),
          Filter: pdfName('LZWDecode'),
          DecodeParms: pdfDictionary(dictionaryOf({ Predictor: pdfInteger(2), Colors: pdfInteger(3), Columns: pdfInteger(4) })),
        },
        lzwLiterals(tiffEncode(rows, 3, 4, 8)),
      );
      const read = readRows(document, reference);
      expect(read).toStrictEqual(rows);
      expect(concat(read)).toStrictEqual(document.decodeStream(reference).data);
    });

    it('cuts image rows from predictor rows sized by DecodeParms rather than by the image', () => {
      const document = load();
      // Rows of 6 grey samples, predicted as rows of 4: the 24 bytes are 6 predictor rows and 4 image rows.
      const rows = sampleRows(6, 4, 5);
      const reference = addImage(
        document,
        { ...gray(6, 4), ...flate({ Predictor: pdfInteger(12), Columns: pdfInteger(4) }) },
        deflateZlib(pngEncode(sampleRowsOf(concat(rows), 4), 1, () => 2)),
      );
      expect(readRows(document, reference)).toStrictEqual(rows);
    });

    it('reads decode parameters given by reference', () => {
      const document = load();
      const rows = sampleRows(8, 3, 11);
      const columns = document.object(pdfInteger(8));
      const reference = addImage(
        document,
        { ...gray(8, 3), ...flate({ Predictor: pdfInteger(12), Columns: columns }) },
        deflateZlib(pngEncode(rows, 1, () => 4)),
      );
      expect(readRows(document, reference)).toStrictEqual(rows);
    });
  });

  describe('chains and input', () => {
    it.each<readonly [string, Entries, (data: Uint8Array) => Uint8Array]>([
      ['no filter', {}, data => data],
      [
        'ASCIIHexDecode then FlateDecode',
        { Filter: pdfArray([pdfName('ASCIIHexDecode'), pdfName('FlateDecode')]) },
        data => new TextEncoder().encode(`${deflateZlib(data).toHex()}>`),
      ],
      ['RunLengthDecode', { Filter: pdfName('RunLengthDecode') }, runLengthEncode],
      ['the identity Crypt filter', { Filter: pdfName('Crypt') }, data => data],
    ])('reads the rows of %s', (_name, entries, encode) => {
      const document = load();
      const rows = sampleRows(9, 30, 13);
      const reference = addImage(document, { ...rgb(3, 30), ...entries }, encode(concat(rows)));
      const read = readRows(document, reference);
      expect(read).toStrictEqual(rows);
      expect(concat(read)).toStrictEqual(document.decodeStream(reference).data);
    });

    it('cuts the same rows from unfiltered data split into two spans at every offset, row ends included', () => {
      const rows = sampleRows(5, 4, 61);
      const document = load();
      for (const data of atEveryCut(concat(rows))) {
        expect(readRows(document, addImage(document, gray(5, 4), data))).toStrictEqual(rows);
      }
    });

    it('reads the same rows from data cut into two spans at every offset', () => {
      const rows = sampleRows(15, 3, 17);
      const encoded = deflateZlib(pngEncode(rows, 3, row => row + 2));
      const document = load();
      for (const data of atEveryCut(encoded)) {
        const reference = addImage(document, { ...rgb(5, 3), ...flate({ Predictor: pdfInteger(15), Colors: pdfInteger(3), Columns: pdfInteger(5) }) }, data);
        expect(readRows(document, reference)).toStrictEqual(rows);
      }
    });

    it('reads the rows of an image a conversion generates, charged as decodeStream charges them', () => {
      const document = loadImagePage();
      convert(document);
      const reference = pdfReference(5, 0);
      const converted = document.decodeStream(reference).data;
      expect(converted.length).toBe(24);
      expect(readRows(document, reference)).toStrictEqual(sampleRowsOf(converted, 8));
      const { decoded, rows: charged } = charges(document, reference);
      expect(charged).toBe(decoded);
    });

    it('charges a budget the conversion that generates the image, image bytes included, as decodeStream does, only for rows read inside its entry', () => {
      // The processed and image bytes a budget is charged for the call made inside an entry and every row read inside another entry or after it.
      const spent = (inEntry: boolean) => {
        const document = loadImagePage();
        convert(document);
        const budget = createBudget([document]);
        const generator = budget.run(() => [document.imageRows(pdfReference(5, 0))])[0];
        const read = () => [...(generator ?? [])];
        expect(inEntry ? budget.run(read) : read()).toHaveLength(3);
        return { processed: budget.processedBytes.spent, image: budget.imageBytes.spent };
      };
      const decoded = loadImagePage();
      convert(decoded);
      const budget = createBudget([decoded]);
      budget.run(() => decoded.decodeStream(pdfReference(5, 0)));
      expect(budget.imageBytes.spent).toBeGreaterThan(0);
      expect(spent(true)).toStrictEqual({ processed: budget.processedBytes.spent, image: budget.imageBytes.spent });
      // The call reads only the conversion's edited objects, which cost nothing to read.
      expect(spent(false)).toStrictEqual({ processed: 0, image: 0 });
    });

    it('reads the image as it was at the call when a conversion replaces it before the first row', () => {
      const document = loadImagePage();
      const reference = pdfReference(5, 0);
      const rows = document.imageRows(reference);
      convert(document);
      expect(document.decodeStream(reference).data.length).toBe(24);
      expect([...rows]).toStrictEqual(imagePageRows);
    });

    it('reads the converted image as it was at the call when an edit replaces it before the first row', () => {
      const document = loadImagePage();
      convert(document);
      const reference = pdfReference(5, 0);
      const converted = document.decodeStream(reference).data;
      const rows = document.imageRows(reference);
      document.set(reference, { kind: 'stream', dictionary: dictionaryOf(gray(1, 1)), data: Uint8Array.of(9) });
      expect([...rows]).toStrictEqual(sampleRowsOf(converted, 8));
    });

    it('gives each row a fresh array the caller owns', () => {
      const document = load();
      const rows = sampleRows(4, 3, 19);
      const reference = addImage(document, gray(4, 3), concat(rows));
      const read = readRows(document, reference);
      expect(new Set(read.map(row => row.buffer)).size).toBe(3);
      read[0]?.fill(0);
      expect(readRows(document, reference)).toStrictEqual(rows);
    });

    it.each<readonly [string, Entries, number]>([
      ['an image mask', { Width: pdfInteger(9), Height: pdfInteger(2), ImageMask: { kind: 'boolean', value: true } }, 2],
      [
        'an Indexed space of 1 bit',
        { ...gray(9, 2, 1), ColorSpace: pdfArray([pdfName('Indexed'), pdfName('DeviceRGB'), pdfInteger(1), pdfString(new Uint8Array(6))]) },
        2,
      ],
      [
        'a DeviceN space of two colorants',
        { ...gray(3, 2), ColorSpace: pdfArray([pdfName('DeviceN'), pdfArray([pdfName('A'), pdfName('B')]), pdfName('DeviceCMYK'), { kind: 'null' }]) },
        6,
      ],
      [
        'a Lab space of 16 bits',
        {
          ...gray(3, 2, 16),
          ColorSpace: pdfArray([pdfName('Lab'), pdfDictionary(dictionaryOf({ WhitePoint: pdfArray([pdfInteger(1), pdfInteger(1), pdfInteger(1)]) }))]),
        },
        18,
      ],
      ['a DeviceCMYK space of 4 bits', { ...gray(3, 2, 4), ColorSpace: pdfName('DeviceCMYK') }, 6],
    ])('sizes the rows of %s by its components and bits (ISO 32000-1:2008, 8.9.3)', (_name, entries, size) => {
      const document = load();
      const rows = sampleRows(size, 2, 23);
      const reference = addImage(document, entries, concat(rows));
      expect(readRows(document, reference)).toStrictEqual(rows);
    });

    it('sizes the rows of an ICCBased space by its N', () => {
      const document = load();
      const profile = document.object({ kind: 'stream', dictionary: dictionaryOf({ N: pdfInteger(4) }), data: new Uint8Array() });
      const rows = sampleRows(12, 2, 29);
      const reference = addImage(document, { ...gray(3, 2), ColorSpace: pdfArray([pdfName('ICCBased'), profile]) }, concat(rows));
      expect(readRows(document, reference)).toStrictEqual(rows);
    });
  });

  describe('short and long data', () => {
    const rows = sampleRows(6, 4, 31);

    // The offset is the length of the decoded data: on a row's end, and 2 or 5 bytes into the fourth row of 6.
    it.each<readonly [string, Entries, Uint8Array, number]>([
      ['unfiltered data', {}, concat(rows.slice(0, 3)), 18],
      ['unfiltered data inside a row', {}, concat(rows).subarray(0, 23), 23],
      ['a whole zlib stream', flate(), deflateZlib(concat(rows).subarray(0, 20)), 20],
    ])('yields every whole row and then throws image-truncated at the end of the data when %s ends before the last row', (_name, entries, data, offset) => {
      const document = load();
      const reference = addImage(document, { ...gray(6, 4), ...entries }, data);
      const { rows: read, error } = readUntilError(document, reference);
      expect(read).toStrictEqual(rows.slice(0, 3));
      expect(error).toBeInstanceOf(ParseError);
      expect(error).toMatchObject({ reason: 'image-truncated', offset });
    });

    it('yields the rows before a deflate stream cut inside the last row, then throws image-truncated at the length inflated, where decodeStream throws the decoder error', () => {
      const document = load();
      const reference = addImage(document, { ...gray(6, 4), ...flate() }, storedZlib(concat(rows)).subarray(0, STORED_HEADER + 20));
      const { rows: read, error } = readUntilError(document, reference);
      expect(read).toStrictEqual(rows.slice(0, 3));
      expect(error).toBeInstanceOf(ParseError);
      // The stored block holds 20 of the 24 bytes: three rows and two bytes of the fourth.
      expect(error).toMatchObject({ reason: 'image-truncated', offset: 20 });
      // The deflate data after the 2-byte zlib header runs out at offset 25: the block header of 5 bytes and 20 bytes of the block.
      expect(() => document.decodeStream(reference)).toThrow(ParseError);
      expect(() => document.decodeStream(reference)).toThrow(expect.objectContaining({ reason: 'stream-data', offset: 25 }));
    });

    it('yields the predicted rows before a deflate stream cut inside the last row, then throws image-truncated at the length predicted, where decodeStream throws the decoder error', () => {
      const document = load();
      const encoded = storedZlib(pngEncode(rows, 1, row => row % 5));
      // The last row's tag and two of its six samples.
      const reference = addImage(
        document,
        { ...gray(6, 4), ...flate({ Predictor: pdfInteger(12), Columns: pdfInteger(6) }) },
        encoded.subarray(0, STORED_HEADER + 21 + 3),
      );
      const { rows: read, error } = readUntilError(document, reference);
      expect(read).toStrictEqual(rows.slice(0, 3));
      expect(error).toBeInstanceOf(ParseError);
      // The predictor yields the two samples of the row its input breaks off inside.
      expect(error).toMatchObject({ reason: 'image-truncated', offset: 20 });
      // The deflate data after the 2-byte zlib header runs out at offset 29: the block header of 5 bytes and 24 bytes of the block.
      expect(() => document.decodeStream(reference)).toThrow(ParseError);
      expect(() => document.decodeStream(reference)).toThrow(expect.objectContaining({ reason: 'stream-data', offset: 29 }));
    });

    it('yields the rows before a compressed block cut inside a Huffman code, then throws image-truncated at the length inflated, and the decoder error for a code the block cannot hold at the same place', () => {
      const document = load();
      // The block's 3 header bits and 8- and 9-bit literal codes put the first three rows in its first 153 bits, and the code of the 21st byte, from bit 171 to 180, is the one the cut at 176 bits leaves short.
      const literals = Uint8Array.from({ length: 24 }, (_, index) => (index * 37 + 11) % 256);
      const cut = addImage(document, { ...gray(6, 4), ...flate() }, fixedLiteralsZlib(literals).subarray(0, 2 + 22));
      // The same block whole, with the code of the 21st byte replaced by length code 286, which RFC 1951, 3.2.5 says does not occur, from bit 171 to 179.
      const symbols = [...literals];
      symbols[20] = 286;
      const corrupt = addImage(document, { ...gray(6, 4), ...flate() }, fixedCodesZlib(symbols, adler32(literals)));
      const before = [literals.slice(0, 6), literals.slice(6, 12), literals.slice(12, 18)];
      const read = [readUntilError(document, cut), readUntilError(document, corrupt)];
      expect(read.map(({ rows: decoded }) => decoded)).toStrictEqual([before, before]);
      expect(read.map(({ error }) => error instanceof ParseError)).toStrictEqual([true, true]);
      expect(read.map(({ error }) => error)).toStrictEqual([
        expect.objectContaining({ reason: 'image-truncated', offset: 20 }),
        expect.objectContaining({ reason: 'stream-data', offset: 23 }),
      ]);
      expect(() => document.decodeStream(cut)).toThrow(ParseError);
      expect(() => document.decodeStream(cut)).toThrow(expect.objectContaining({ reason: 'stream-data', offset: 22 }));
      expect(() => document.decodeStream(corrupt)).toThrow(ParseError);
      expect(() => document.decodeStream(corrupt)).toThrow(expect.objectContaining({ reason: 'stream-data', offset: 23 }));
    });

    // Rows 0 to 2 and two bytes of row 3 in five ASCII85Decode groups of five characters (ISO 32000-1:2008, 7.4.3).
    const groups = new TextDecoder().decode(encodeAscii85(concat(rows).subarray(0, 20))).replace('~>', '');

    it.each<readonly [string, Entries, Uint8Array, number, number, number]>([
      ['a zlib header cut after its first byte', flate(), Uint8Array.of(0x78), 0, 0, 1],
      // Rows 0 to 2 in literal runs of one row each, then the length byte of row 3 and three of its six bytes.
      [
        'a RunLengthDecode literal run cut inside its data',
        { Filter: pdfName('RunLengthDecode') },
        Uint8Array.from(rows.flatMap(row => [5, ...row])).subarray(0, 3 * 7 + 4),
        3,
        18,
        21,
      ],
      ['an ASCII85Decode final group of one character with no ~ after it', { Filter: pdfName('ASCII85Decode') }, latin1Bytes(`${groups}A`), 3, 20, 26],
      // s!!!! is 82 × 85^4, at most 2^32 - 1, so another character can complete s (ISO 32000-1:2008, 7.4.3).
      [
        'an ASCII85Decode final group of the highest one character that can be completed',
        { Filter: pdfName('ASCII85Decode') },
        latin1Bytes(`${groups}s`),
        3,
        20,
        26,
      ],
      // s8W-! is 2^32 - 1, so s8W- padded with u exceeds it, but ! completes it (ISO 32000-1:2008, 7.4.3).
      ['an ASCII85Decode final group that exceeds 2^32 - 1 with no ~ after it', { Filter: pdfName('ASCII85Decode') }, latin1Bytes(`${groups}s8W-`), 3, 20, 29],
    ])(
      'yields the rows decoded and then throws image-truncated at the length decoded for %s, where decodeStream throws stream-data',
      (_name, entries, data, count, offset, decoderOffset) => {
        const document = load();
        const reference = addImage(document, { ...gray(6, 4), ...entries }, data);
        const { rows: read, error } = readUntilError(document, reference);
        expect(read).toStrictEqual(rows.slice(0, count));
        expect(error).toBeInstanceOf(ParseError);
        expect(error).toMatchObject({ reason: 'image-truncated', offset });
        expect(() => document.decodeStream(reference)).toThrow(ParseError);
        expect(() => document.decodeStream(reference)).toThrow(expect.objectContaining({ reason: 'stream-data', offset: decoderOffset }));
      },
    );

    // A final group that ~> closes is the encoder's, so one of one character, which encodes no byte, or one that exceeds 2^32 - 1 is malformed rather than cut (ISO 32000-1:2008, 7.4.3).
    it.each([
      ['one character', 'A~>', 28],
      ['four characters that exceed 2^32 - 1', 's8W-~>', 31],
    ])('yields the rows decoded and then throws stream-data for an ASCII85Decode final group of %s that ~> closes', (_name, tail, offset) => {
      const document = load();
      const reference = addImage(document, { ...gray(6, 4), Filter: pdfName('ASCII85Decode') }, latin1Bytes(`${groups}${tail}`));
      const { rows: read, error } = readUntilError(document, reference);
      expect(read).toStrictEqual(rows.slice(0, 3));
      expect(error).toBeInstanceOf(ParseError);
      // The offset is the length of the whole input, as decodeStream gives it.
      expect(error).toMatchObject({ reason: 'stream-data', offset });
      expect(() => document.decodeStream(reference)).toThrow(ParseError);
      expect(() => document.decodeStream(reference)).toThrow(expect.objectContaining({ reason: 'stream-data', offset }));
    });

    // A final group above 2^32 - 1 even when completed with !, the lowest digit, is corrupt whatever follows it (ISO 32000-1:2008, 7.4.3): uu!!! is 4,436,439,000, t!!!! is 83 × 85^4 and s8W.! is 2^32 + 84.
    it.each([
      ['uu', 27],
      ['t', 26],
      ['s8W.', 29],
    ])(
      'yields the rows decoded and then throws stream-data for an ASCII85Decode final group %s that no characters can complete, with no ~ after it',
      (tail, offset) => {
        const document = load();
        const reference = addImage(document, { ...gray(6, 4), Filter: pdfName('ASCII85Decode') }, latin1Bytes(`${groups}${tail}`));
        const { rows: read, error } = readUntilError(document, reference);
        expect(read).toStrictEqual(rows.slice(0, 3));
        expect(error).toBeInstanceOf(ParseError);
        expect(error).toMatchObject({ reason: 'stream-data', offset });
        expect(() => document.decodeStream(reference)).toThrow(ParseError);
        expect(() => document.decodeStream(reference)).toThrow(expect.objectContaining({ reason: 'stream-data', offset }));
      },
    );

    it.each<readonly [string, Uint8Array]>([
      [
        'a deflate stream cut after the last row, inside its final block',
        storedZlib(concat([...rows, Uint8Array.of(1, 2, 3, 4, 5, 6)])).subarray(0, STORED_HEADER + 26),
      ],
      ['a zlib stream without its Adler-32 trailer', deflateZlib(concat(rows)).subarray(0, -4)],
      ['bytes after the zlib stream', concat([deflateZlib(concat(rows)), Uint8Array.of(0x6a, 0x75, 0x6e, 0x6b)])],
      ['more data than Height rows', deflateZlib(concat([...rows, ...sampleRows(6, 3, 37)]))],
    ])('yields every row and throws nothing for %s', (_name, data) => {
      const document = load();
      const reference = addImage(document, { ...gray(6, 4), ...flate() }, data);
      expect(readUntilError(document, reference)).toStrictEqual({ rows, error: undefined });
    });

    it('ignores a damaged predictor row after the last row, which decodeStream refuses', () => {
      const document = load();
      // A fifth row tagged 7, which no PNG filter type is.
      const encoded = deflateZlib(concat([pngEncode(rows, 1, () => 1), Uint8Array.of(7, 0, 0, 0, 0, 0, 0)]));
      const reference = addImage(document, { ...gray(6, 4), ...flate({ Predictor: pdfInteger(12), Columns: pdfInteger(6) }) }, encoded);
      expect(readUntilError(document, reference)).toStrictEqual({ rows, error: undefined });
      expect(() => document.decodeStream(reference)).toThrow(ParseError);
      // The predictor's error names the fifth row's tag: four tagged rows of seven bytes come before it.
      expect(() => document.decodeStream(reference)).toThrow(expect.objectContaining({ reason: 'stream-data', offset: 28 }));
    });
  });

  describe('a filter that fails or ends before the filters before it', () => {
    it.each([
      ['1 MiB', 4065],
      ['64 MiB', 260_113],
    ])(
      "charges an image whose PNG predictor refuses the first row's tag only the first chunk of a FlateDecode output that runs on for %s",
      (_name, matches) => {
        // A first row tagged 5, which no PNG filter type is, and 258 zeros for each match after it.
        const read = readCharged({ ...gray(100, 100), ...flate({ Predictor: pdfInteger(12), Columns: pdfInteger(100) }) }, zeroRunZlib([5], matches));
        expect(read.error).toBeInstanceOf(ParseError);
        expect(read.error).toStrictEqual(expect.objectContaining({ reason: 'stream-data', offset: 0 }));
        expect({ rows: read.rows, charged: read.charged }).toStrictEqual({ rows: [], charged: 65_536 });
      },
    );

    it('yields the row a later FlateDecode filter decodes before its end and then throws image-truncated, without reading on to the damage of the ASCIIHexDecode filter before it', () => {
      const document = load();
      // A zlib stream of one row of three samples, then a byte after it and a character that is not a hexadecimal digit.
      const reference = addImage(
        document,
        { ...gray(3, 2), Filter: pdfArray([pdfName('ASCIIHexDecode'), pdfName('FlateDecode')]) },
        new TextEncoder().encode(`${deflateZlib(Uint8Array.of(1, 2, 3)).toHex()}00G>`),
      );
      const read = readUntilError(document, reference);
      expect(read.error).toBeInstanceOf(ParseError);
      expect(read.error).toStrictEqual(expect.objectContaining({ reason: 'image-truncated', offset: 3 }));
      expect(read.rows).toStrictEqual([Uint8Array.of(1, 2, 3)]);
      expect(() => document.decodeStream(reference)).toThrow(expect.objectContaining({ reason: 'stream-data', offset: 24 }));
    });
  });

  describe('layout', () => {
    // Each image's Width, Height, components, BitsPerComponent and row size differ from one another where its geometry allows, so that a field read from another fails.
    it.each<readonly [string, (document: LoadedDocument) => Entries, RowsLayout]>([
      [
        'a 16-bit DeviceGray image',
        () => gray(3, 5, 16),
        { width: 3, height: 5, components: 1, bitsPerComponent: 16, rowBytes: 6, colorSpaceFamily: 'DeviceGray', jpeg: undefined },
      ],
      [
        'a DeviceRGB image',
        () => rgb(2, 7),
        { width: 2, height: 7, components: 3, bitsPerComponent: 8, rowBytes: 6, colorSpaceFamily: 'DeviceRGB', jpeg: undefined },
      ],
      [
        'a DeviceCMYK image',
        () => ({ ...gray(3, 2), ColorSpace: pdfName('DeviceCMYK') }),
        { width: 3, height: 2, components: 4, bitsPerComponent: 8, rowBytes: 12, colorSpaceFamily: 'DeviceCMYK', jpeg: undefined },
      ],
      [
        'an ICCBased image of four components, as many as DeviceCMYK',
        document => ({ ...gray(3, 2), ColorSpace: iccBased(document, 4) }),
        { width: 3, height: 2, components: 4, bitsPerComponent: 8, rowBytes: 12, colorSpaceFamily: 'ICCBased', jpeg: undefined },
      ],
      [
        'an ICCBased image of one component',
        document => ({ ...gray(5, 2, 4), ColorSpace: iccBased(document, 1) }),
        { width: 5, height: 2, components: 1, bitsPerComponent: 4, rowBytes: 3, colorSpaceFamily: 'ICCBased', jpeg: undefined },
      ],
      [
        'an Indexed image over DeviceRGB, whose samples are one index each (ISO 32000-1:2008, 8.6.6.3)',
        () => ({ ...gray(13, 3, 2), ColorSpace: pdfArray([pdfName('Indexed'), pdfName('DeviceRGB'), pdfInteger(3), pdfString(new Uint8Array(12))]) }),
        { width: 13, height: 3, components: 1, bitsPerComponent: 2, rowBytes: 4, colorSpaceFamily: 'Indexed', jpeg: undefined },
      ],
      [
        'a 1-bit DeviceGray image whose row rounds up to a byte (ISO 32000-1:2008, 8.9.3)',
        () => gray(3, 4, 1),
        { width: 3, height: 4, components: 1, bitsPerComponent: 1, rowBytes: 1, colorSpaceFamily: 'DeviceGray', jpeg: undefined },
      ],
      [
        'an image mask, which has no colour space (ISO 32000-1:2008, 8.9.6.2)',
        () => ({ Width: pdfInteger(10), Height: pdfInteger(3), ImageMask: { kind: 'boolean', value: true } }),
        { width: 10, height: 3, components: 1, bitsPerComponent: 1, rowBytes: 2, colorSpaceFamily: undefined, jpeg: undefined },
      ],
      [
        'a Separation image',
        document => ({ ...gray(6, 2, 4), ColorSpace: pdfArray([pdfName('Separation'), pdfName('Spot'), pdfName('DeviceCMYK'), tint(document)]) }),
        { width: 6, height: 2, components: 1, bitsPerComponent: 4, rowBytes: 3, colorSpaceFamily: 'Separation', jpeg: undefined },
      ],
      [
        'a DeviceN image of five colorants',
        document => ({ ...gray(2, 3), ColorSpace: pdfArray([pdfName('DeviceN'), inkNames(5), pdfName('DeviceCMYK'), tint(document)]) }),
        { width: 2, height: 3, components: 5, bitsPerComponent: 8, rowBytes: 10, colorSpaceFamily: 'DeviceN', jpeg: undefined },
      ],
      [
        'a Lab image',
        () => ({
          ...gray(4, 2),
          ColorSpace: pdfArray([pdfName('Lab'), pdfDictionary(dictionaryOf({ WhitePoint: pdfArray([pdfInteger(1), pdfInteger(1), pdfInteger(1)]) }))]),
        }),
        { width: 4, height: 2, components: 3, bitsPerComponent: 8, rowBytes: 12, colorSpaceFamily: 'Lab', jpeg: undefined },
      ],
    ])('gives the layout of %s, which its rows have', (_name, entries, expected) => {
      const document = load();
      const reference = addImage(document, entries(document), new Uint8Array(expected.rowBytes * expected.height));
      const rows = document.imageRows(reference);
      expect(layoutOf(rows)).toStrictEqual(expected);
      expect([...rows].map(row => row.length)).toStrictEqual(Array.from({ length: expected.height }, () => expected.rowBytes));
    });

    it('gives no JPEG header fields for a FlateDecode image', () => {
      const document = load();
      const rows = document.imageRows(addImage(document, { ...rgb(2, 3), ...flate() }, deflateZlib(concat(sampleRows(6, 3, 11)))));
      expect(layoutOf(rows)).toStrictEqual({
        width: 2,
        height: 3,
        components: 3,
        bitsPerComponent: 8,
        rowBytes: 6,
        colorSpaceFamily: 'DeviceRGB',
        jpeg: undefined,
      });
      expect([...rows]).toStrictEqual(sampleRows(6, 3, 11));
    });

    it('gives the layout before the first row, reading nothing from the source and following nothing more', () => {
      const bytes = buildPdf([
        {
          xref: 'classic',
          trailer: '/Root 1 0 R',
          objects: [
            { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
            { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
            { number: 3, body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 10 10]>>' },
            {
              number: 4,
              body: streamBody('/Type/XObject/Subtype/Image/Width 2/Height 3/BitsPerComponent 8/ColorSpace 5 0 R', latin1Text(concat(sampleRows(6, 3, 7)))),
            },
            { number: 5, body: '[6 0 R 7 0 R]' },
            { number: 6, body: '/ICCBased' },
            { number: 7, body: streamBody('/N 8 0 R', '') },
            { number: 8, body: '3' },
          ],
        },
      ]).bytes;
      const reads: Array<number> = [];
      const document = loadDocument({
        byteLength: bytes.length,
        read(offset: number, target: Uint8Array): number {
          reads.push(offset);
          target.set(bytes.subarray(offset, offset + target.length));
          return target.length;
        },
      });
      const image = pdfReference(4, 0);
      const follows = [5, 6, 7, 8];
      expect(observe(onIndirectRead => readRows(document, image, { onIndirectRead }))).toStrictEqual([follows, sampleRows(6, 3, 7)]);
      const [numbers, rows] = observe(onIndirectRead => document.imageRows(image, { onIndirectRead }));
      reads.length = 0;
      const fields = layoutOf(rows);
      expect([fields, reads, numbers]).toStrictEqual([
        { width: 2, height: 3, components: 3, bitsPerComponent: 8, rowBytes: 6, colorSpaceFamily: 'ICCBased', jpeg: undefined },
        [],
        follows,
      ]);
      expect([[...rows], numbers]).toStrictEqual([sampleRows(6, 3, 7), follows]);
    });
  });

  describe('refusals', () => {
    it.each(['JPXDecode', 'JBIG2Decode', 'CCITTFaxDecode', 'BrotliDecode'])('refuses %s from the call, before any row is read', name => {
      const document = load();
      const reference = addImage(document, { ...gray(2, 2), Filter: pdfArray([pdfName('ASCIIHexDecode'), pdfName(name)]) }, Uint8Array.of(0x3e));
      expect(() => document.imageRows(reference)).toThrow(UnsupportedFeatureError);
      expect(() => document.imageRows(reference)).toThrow(expect.objectContaining({ reason: 'stream-filter' }));
    });

    const parameters = (entries: Entries) => pdfDictionary(dictionaryOf(entries));
    const crypt = (name: PdfDirectObject) => ({
      Filter: pdfArray([pdfName('Crypt'), pdfName('FlateDecode')]),
      DecodeParms: pdfArray([parameters({ Name: name }), { kind: 'null' }]),
    });

    it.each<readonly [string, Entries, typeof ParseError | typeof UnsupportedFeatureError, string]>([
      ['a Columns that is a name', flate({ Columns: pdfName('X') }), ParseError, 'stream-filter'],
      ['a Predictor that is a name', flate({ Predictor: pdfName('X') }), ParseError, 'stream-filter'],
      ['a PNG predictor of 3 bits per component', flate({ Predictor: pdfInteger(12), BitsPerComponent: pdfInteger(3) }), ParseError, 'stream-filter'],
      ['Predictor 5, which Table 10 does not define', flate({ Predictor: pdfInteger(5) }), UnsupportedFeatureError, 'stream-filter'],
      [
        'an LZWDecode EarlyChange that is a name',
        { Filter: pdfName('LZWDecode'), DecodeParms: parameters({ EarlyChange: pdfName('X') }) },
        ParseError,
        'stream-filter',
      ],
      ['a Crypt filter that needs decryption', crypt(pdfName('StdCF')), UnsupportedFeatureError, 'crypt-filter'],
      ['a Crypt filter whose Name is not a name', crypt(pdfInteger(5)), ParseError, 'stream-filter'],
      ['a Crypt filter after the first', { Filter: pdfArray([pdfName('FlateDecode'), pdfName('Crypt')]) }, ParseError, 'stream-filter'],
    ])('refuses %s from the call, before any data is decoded', (_name, entries, errorClass, reason) => {
      const document = load();
      const reference = addImage(document, { ...gray(4, 2), ...entries }, deflateZlib(new Uint8Array(8)));
      expect(() => document.imageRows(reference)).toThrow(errorClass);
      expect(() => document.imageRows(reference)).toThrow(expect.objectContaining({ reason }));
      expect(() => document.decodeStream(reference)).toThrow(errorClass);
      expect(() => document.decodeStream(reference)).toThrow(expect.objectContaining({ reason }));
    });

    it('refuses a reference that names no stream', () => {
      const document = load();
      const reference = document.object(pdfInteger(1));
      expect(() => document.imageRows(reference)).toThrow(InvalidArgumentError);
      expect(() => document.imageRows(reference)).toThrow(expect.objectContaining({ reason: 'not-a-stream' }));
    });

    it.each<readonly [string, Entries]>([
      ['no Width', { Height: pdfInteger(2), ColorSpace: pdfName('DeviceGray'), BitsPerComponent: pdfInteger(8) }],
      ['a Height of 0', gray(2, 0)],
      ['a BitsPerComponent of 3', gray(2, 2, 3)],
      ['no BitsPerComponent', { Width: pdfInteger(2), Height: pdfInteger(2), ColorSpace: pdfName('DeviceGray') }],
      ['no ColorSpace', { Width: pdfInteger(2), Height: pdfInteger(2), BitsPerComponent: pdfInteger(8) }],
      ['a Pattern space', { ...gray(2, 2), ColorSpace: pdfName('Pattern') }],
      ['an image mask of 8 bits', { ...gray(2, 2), ImageMask: { kind: 'boolean', value: true } }],
    ])('refuses an image with %s from the call', (_name, entries) => {
      const document = load();
      const reference = addImage(document, entries, new Uint8Array(4));
      expect(() => document.imageRows(reference)).toThrow(ParseError);
      expect(() => document.imageRows(reference)).toThrow(expect.objectContaining({ reason: 'image-invalid' }));
    });

    // ISO 32000-1:2008, 8.6.5.4, Table 65 and 8.6.5.5, Table 66: a Lab space has 3 components and an ICCBased space N, whatever its Range, which gives only their values' bounds.
    it.each<readonly [string, string, number]>([
      ['an ICCBased space whose profile’s Range', '[/ICCBased 6 0 R]', 4],
      ['a Lab space whose dictionary', '[/Lab 5 0 R]', 3],
    ])('reads an image in %s cannot be read, which no row size depends on', (_name, space, components) => {
      const rows = sampleRows(2 * components, 2, components);
      const document = loadDocument(
        buildPdf([
          {
            xref: 'classic',
            trailer: '/Root 1 0 R',
            objects: [
              { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
              { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
              { number: 3, body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 10 10]>>' },
              { number: 4, body: streamBody(`/Type/XObject/Subtype/Image/Width 2/Height 2/BitsPerComponent 8/ColorSpace${space}`, latin1Text(concat(rows))) },
              { number: 5, body: '<</A' },
              { number: 6, body: streamBody('/N 4/Range 5 0 R', '') },
            ],
          },
        ]).bytes,
      );
      expect(() => document.get(pdfReference(5, 0))).toThrow(ParseError);
      expect(readRows(document, pdfReference(4, 0))).toStrictEqual(rows);
    });

    it('reads through 32 filters that decode and refuses 33 from the call', () => {
      const document = load();
      expect(readRows(document, addImage(document, runLengthChain(32), encodedRuns(32)))).toStrictEqual([Uint8Array.of(42)]);
      const refused = addImage(document, runLengthChain(33), encodedRuns(33));
      expect(() => document.imageRows(refused)).toThrow(ResourceLimitError);
      expect(() => document.imageRows(refused)).toThrow(expect.objectContaining({ reason: 'render-filter-stages' }));
    });
  });

  describe('colour space resources', () => {
    // Twelve distinct bytes: two rows of two samples read as DeviceGray take the first four, and as DeviceRGB all twelve, so a read in the wrong space gives other rows.
    const samples = Uint8Array.from({ length: 12 }, (_, index) => index * 17 + 3);
    // ISO 32000-1:2008, 7.8.3: image 5 names /CS0, which the page's ColorSpace resources map to DeviceGray and those of the form it also draws, object 6, to DeviceRGB; image 8 names /CS1, which only the form maps, to an indirect Indexed space, and image 9 names /CS2, which the form maps to Pattern.
    const document = loadDocument(
      buildPdf([
        {
          xref: 'classic',
          trailer: '/Root 1 0 R',
          objects: [
            { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
            { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
            {
              number: 3,
              body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 10 10]/Resources<</ColorSpace<</CS0/DeviceGray>>/XObject<</Im 5 0 R/Fm 6 0 R>>>>/Contents 4 0 R>>',
            },
            { number: 4, body: streamBody('', '/Im Do /Fm Do') },
            { number: 5, body: streamBody('/Type/XObject/Subtype/Image/Width 2/Height 2/BitsPerComponent 8/ColorSpace/CS0', latin1Text(samples)) },
            {
              number: 6,
              body: streamBody(
                '/Type/XObject/Subtype/Form/BBox[0 0 10 10]/Resources<</ColorSpace<</CS0/DeviceRGB/CS1 7 0 R/CS2/Pattern>>/XObject<</Im 5 0 R/Ix 8 0 R/Pt 9 0 R>>>>',
                '/Im Do /Ix Do /Pt Do',
              ),
            },
            { number: 7, body: '[/Indexed/DeviceRGB 1<000000FFFFFF>]' },
            { number: 8, body: streamBody('/Type/XObject/Subtype/Image/Width 2/Height 2/BitsPerComponent 8/ColorSpace/CS1', '\u0000\u0001\u0001\u0000') },
            { number: 9, body: streamBody('/Type/XObject/Subtype/Image/Width 2/Height 2/BitsPerComponent 8/ColorSpace/CS2', '\u0000\u0001\u0001\u0000') },
            { number: 10, body: streamBody('/Type/XObject/Subtype/Image/Width 2/Height 2/BitsPerComponent 8/ColorSpace/DeviceGray', latin1Text(samples)) },
            { number: 11, body: streamBody('/Type/XObject/Subtype/Image/Width 2/Height 2/BitsPerComponent 8/ColorSpace/Pattern', latin1Text(samples)) },
          ],
        },
      ]).bytes,
    );

    // The ColorSpace subdictionary of the Resources of object `number`, a page or a form, as `read` returns it.
    const colorSpacesOf = (number: number) => {
      const object = document.read(pdfReference(number, 0));
      const entries = object.kind === 'dictionary' ? object.entries : object.kind === 'stream' ? object.dictionary : undefined;
      const resources = entries?.get(pdfName('Resources').bytes);
      const colorSpaces = resources?.kind === 'dictionary' ? resources.entries.get(pdfName('ColorSpace').bytes) : undefined;
      if (colorSpaces?.kind !== 'dictionary') {
        throw new Error(`object ${String(number)} has no ColorSpace resources`);
      }
      return colorSpaces;
    };
    const page = colorSpacesOf(3);
    const form = colorSpacesOf(6);

    it('refuses an image whose ColorSpace names a resource unless the resources it is drawn with are given', () => {
      // ISO 32000-1:2008, 8.9.5.1, Table 89: an image XObject's ColorSpace is a colour space; only an inline image may name a ColorSpace resource (8.9.7).
      expect(() => document.imageRows(pdfReference(5, 0))).toThrow(ParseError);
      expect(() => document.imageRows(pdfReference(5, 0))).toThrow(expect.objectContaining({ reason: 'image-invalid' }));
    });

    it('resolves the name against the resources given, so one image reads in the space of each context that draws it', () => {
      const asPage = document.imageRows(pdfReference(5, 0), { colorSpaceResources: page });
      const asForm = document.imageRows(pdfReference(5, 0), { colorSpaceResources: form });
      expect([layoutOf(asPage), [...asPage], layoutOf(asForm), [...asForm]]).toStrictEqual([
        { width: 2, height: 2, components: 1, bitsPerComponent: 8, rowBytes: 2, colorSpaceFamily: 'DeviceGray', jpeg: undefined },
        sampleRowsOf(samples.subarray(0, 4), 2),
        { width: 2, height: 2, components: 3, bitsPerComponent: 8, rowBytes: 6, colorSpaceFamily: 'DeviceRGB', jpeg: undefined },
        sampleRowsOf(samples, 6),
      ]);
    });

    it('follows a reference the resources give, reporting it to onIndirectRead', () => {
      const [numbers, rows] = observe(onIndirectRead => {
        const read = document.imageRows(pdfReference(8, 0), { colorSpaceResources: form, onIndirectRead });
        return [layoutOf(read), [...read]];
      });
      expect([numbers, rows]).toStrictEqual([
        [7],
        [
          { width: 2, height: 2, components: 1, bitsPerComponent: 8, rowBytes: 2, colorSpaceFamily: 'Indexed', jpeg: undefined },
          [Uint8Array.of(0, 1), Uint8Array.of(1, 0)],
        ],
      ]);
    });

    it.each<readonly [string, number, () => NonNullable<ImageRowsOptions['colorSpaceResources']>]>([
      ['a name the resources do not map', 8, () => page],
      ['a name the resources map to Pattern', 9, () => form],
      ['a name the resources map to a Pattern array', 9, () => spaces({ CS2: pdfArray([pdfName('Pattern'), pdfName('DeviceRGB')]) })],
      ['a name the resources map to another name', 5, () => spaces({ CS0: pdfName('CS1'), CS1: pdfName('DeviceGray') })],
      ['a Pattern ColorSpace, whatever the resources map it to', 11, () => spaces({ Pattern: pdfName('DeviceGray') })],
    ])('refuses %s', (_name, number, resources) => {
      expect(() => document.imageRows(pdfReference(number, 0), { colorSpaceResources: resources() })).toThrow(ParseError);
      expect(() => document.imageRows(pdfReference(number, 0), { colorSpaceResources: resources() })).toThrow(
        expect.objectContaining({ reason: 'image-invalid' }),
      );
    });

    it('reads an image whose ColorSpace is a family name in that family, whatever the resources map the name to', () => {
      const read = document.imageRows(pdfReference(10, 0), { colorSpaceResources: spaces({ DeviceGray: pdfName('DeviceRGB') }) });
      expect([layoutOf(read), [...read]]).toStrictEqual([
        { width: 2, height: 2, components: 1, bitsPerComponent: 8, rowBytes: 2, colorSpaceFamily: 'DeviceGray', jpeg: undefined },
        sampleRowsOf(samples.subarray(0, 4), 2),
      ]);
    });

    it.each<readonly [string, unknown]>([
      ['a name', pdfName('DeviceGray')],
      ['a reference', pdfReference(7, 0)],
      ['an array', pdfArray([])],
      ['a dictionary with no entries', { kind: 'dictionary' }],
      ['a dictionary whose entries cannot be looked up', { kind: 'dictionary', entries: {} }],
      ['null', null],
      ['a number', 5],
    ])('refuses %s as the resources, for an image that names no resource too', (_name, value) => {
      const options = Object.defineProperty({} satisfies ImageRowsOptions, 'colorSpaceResources', { value });
      expect(() => document.imageRows(pdfReference(10, 0), options)).toThrow(InvalidArgumentError);
      expect(() => document.imageRows(pdfReference(10, 0), options)).toThrow(expect.objectContaining({ reason: 'stream-options' }));
    });
  });

  describe('DCTDecode', () => {
    interface Frame {
      readonly width: number;
      readonly height: number;
      readonly sampling?: ReadonlyArray<number>;
    }

    // The DC differences, in decoding order, of a frame whose every data unit is one level, 128 plus a target that differs between neighbours and between components, so that rows of different data units differ and a colour transform changes the samples (ITU-T T.81 (1992), A.2.3 and F.1.2.1).
    const differencesOf = (frame: Frame): Array<number> => {
      const { factors, mcuColumns, mcuRows } = layout(frame);
      const last = factors.map(() => 0);
      const differences: Array<number> = [];
      for (let mcu = 0; mcu < mcuColumns * mcuRows; mcu++) {
        for (const [component, factor] of factors.entries()) {
          for (let unit = 0; unit < factor.horizontal * factor.vertical; unit++) {
            const target = ((differences.length * 37) % 61) - 30 + component * 13;
            differences.push(target - (last[component] ?? 0));
            last[component] = target;
          }
        }
      }
      return differences;
    };

    const sequential = (frame: Frame, before?: ReadonlyArray<ReadonlyArray<number>>): Uint8Array =>
      dcJpeg({ ...frame, differences: differencesOf(frame), ...(before === undefined ? null : { before }) });

    // The same data units as a progressive frame (SOF2) of one grey component with a single DC first scan (ITU-T T.81 (1992), G.1.2.1), which keeps the coefficients of every data unit until its rows are read.
    const progressive = (frame: Frame): Uint8Array =>
      jpeg(
        [Q_EIGHT, DC_CATEGORIES, sof({ ...frame, components: [[1, 0x11, 0]], marker: 0xc2 }), sos([[1, 0x00]], [0, 0, 0])],
        entropyBytes(differencesOf(frame).map(dcBits).join('')),
      );

    const GREY = sequential({ width: 16, height: 24 });
    const SUBSAMPLED = sequential({ width: 32, height: 16, sampling: [0x22, 0x11, 0x11] });
    // Adobe Technical Note #5116: an APP14 segment of "Adobe", version 100, two flag words, then the transform, 2 for YCCK.
    const ADOBE_YCCK = segment(0xee, [0x41, 0x64, 0x6f, 0x62, 0x65, 0, 100, 0, 0, 0, 0, 2]);
    const CMYK_FRAME = { width: 16, height: 8, sampling: [0x11, 0x11, 0x11, 0x11] };
    const CMYK = sequential(CMYK_FRAME, [ADOBE_YCCK]);
    const PROGRESSIVE = progressive({ width: 16, height: 16 });
    // The rows of GREY with a SOF height of 0 and a DNL segment of 24 lines after the first scan (ITU-T T.81 (1992), B.2.5).
    const DNL = dcJpeg({ width: 16, height: 24, differences: differencesOf({ width: 16, height: 24 }), dnl: { frameHeight: 0, lines: 24 } });
    // Three components whose identifiers are 'R', 'G' and 'B' rather than their indices, with no Adobe or JFIF marker (ITU-T T.81 (1992), B.2.2).
    const NAMED_IDS = [0x52, 0x47, 0x42];
    const NAMED_RGB = jpeg(
      [Q_EIGHT, DC_CATEGORIES, AC_EOB, sof({ width: 8, height: 8, components: NAMED_IDS.map(id => [id, 0x11, 0]) }), sos(NAMED_IDS.map(id => [id, 0x00]))],
      entropyBytes([10, -5, 7].map(difference => `${dcBits(difference)}0`).join('')),
    );
    // The same Adobe segment with transform 0, the samples as stored.
    const ADOBE_STORED = segment(0xee, [0x41, 0x64, 0x6f, 0x62, 0x65, 0, 100, 0, 0, 0, 0, 0]);
    const CMYK_STORED = sequential(CMYK_FRAME, [ADOBE_STORED]);
    const TEN_SCANS = dcRefinementJpeg(10);
    const GREY_COMPONENT = { id: 1, horizontal: 1, vertical: 1, quantizationTable: 0 };
    const CMYK_COMPONENTS = [1, 2, 3, 4].map(id => ({ id, horizontal: 1, vertical: 1, quantizationTable: 0 }));

    it('decodes every fixture to rows its colour transform changes, so that a read under the wrong transform differs', () => {
      expect(decoded(SUBSAMPLED)).not.toStrictEqual(decoded(SUBSAMPLED, 0));
      expect(decoded(CMYK)).not.toStrictEqual(decoded(sequential(CMYK_FRAME)));
    });

    it.each<readonly [string, string, Uint8Array, Entries, () => Array<Uint8Array>]>([
      ['a grey frame', 'DeviceGray', GREY, {}, () => decoded(GREY)],
      ['a 4:2:0 YCbCr frame, converted to RGB under the absent ColorTransform’s default of 1', 'DeviceRGB', SUBSAMPLED, {}, () => decoded(SUBSAMPLED)],
      ['the same frame under ColorTransform 0, as stored', 'DeviceRGB', SUBSAMPLED, colorTransform(0), () => decoded(SUBSAMPLED, 0)],
      ['a YCCK frame that an Adobe marker converts to CMYK over ColorTransform 0', 'DeviceCMYK', CMYK, colorTransform(0), () => decoded(CMYK)],
      ['a progressive frame', 'DeviceGray', PROGRESSIVE, {}, () => decoded(PROGRESSIVE)],
    ])('yields the rows decodeJpeg gives for %s (ISO 32000-1:2008, 7.4.8)', (_name, space, data, entries, expected) => {
      const document = load();
      const { width, height } = decodeJpeg(data);
      const reference = addImage(document, { ...dct(space, width, height), ...entries }, data);
      expect(readRows(document, reference)).toStrictEqual(expected());
    });

    it('decodes the filters before DCTDecode first', () => {
      const document = load();
      const reference = addImage(document, dct('DeviceGray', 16, 24, ['FlateDecode', 'DCTDecode']), deflateZlib(GREY));
      expect(readRows(document, reference)).toStrictEqual(decoded(GREY));
    });

    it.each([
      ['wider and taller than', 8, 8],
      ['narrower and shorter than', 40, 40],
    ])('yields the rows of a frame %s Width and Height, which the frame takes precedence over', (_name, width, height) => {
      const document = load();
      const rows = readRows(document, addImage(document, dct('DeviceGray', width, height), GREY));
      expect(rows.map(row => row.length)).toStrictEqual(Array.from({ length: 24 }, () => 16));
      expect(rows).toStrictEqual(decoded(GREY));
    });

    // Each frame differs from the others in its scans, its coefficient bytes, its SOF height and DNL, its component identifiers and sampling, or its Adobe transform, so that a field read from another frame or another field fails.
    it.each<readonly [string, string, Uint8Array, RowsLayout]>([
      [
        'a sequential grey',
        'DeviceGray',
        GREY,
        {
          width: 16,
          height: 24,
          components: 1,
          bitsPerComponent: 8,
          rowBytes: 16,
          colorSpaceFamily: 'DeviceGray',
          jpeg: { scans: 1, coefficientBytes: 0, sofHeight: 24, hasDnl: false, frameComponents: [GREY_COMPONENT], adobeColorTransform: undefined },
        },
      ],
      [
        'a 10-scan progressive grey',
        'DeviceGray',
        TEN_SCANS,
        {
          width: 16,
          height: 16,
          components: 1,
          bitsPerComponent: 8,
          rowBytes: 16,
          colorSpaceFamily: 'DeviceGray',
          jpeg: { scans: 10, coefficientBytes: 512, sofHeight: 16, hasDnl: false, frameComponents: [GREY_COMPONENT], adobeColorTransform: undefined },
        },
      ],
      [
        'a DNL grey',
        'DeviceGray',
        DNL,
        {
          width: 16,
          height: 24,
          components: 1,
          bitsPerComponent: 8,
          rowBytes: 16,
          colorSpaceFamily: 'DeviceGray',
          jpeg: { scans: 1, coefficientBytes: 0, sofHeight: 0, hasDnl: true, frameComponents: [GREY_COMPONENT], adobeColorTransform: undefined },
        },
      ],
      [
        'a 4:2:0 RGB',
        'DeviceRGB',
        SUBSAMPLED,
        {
          width: 32,
          height: 16,
          components: 3,
          bitsPerComponent: 8,
          rowBytes: 96,
          colorSpaceFamily: 'DeviceRGB',
          jpeg: {
            scans: 1,
            coefficientBytes: 0,
            sofHeight: 16,
            hasDnl: false,
            frameComponents: [
              { id: 1, horizontal: 2, vertical: 2, quantizationTable: 0 },
              { id: 2, horizontal: 1, vertical: 1, quantizationTable: 0 },
              { id: 3, horizontal: 1, vertical: 1, quantizationTable: 0 },
            ],
            adobeColorTransform: undefined,
          },
        },
      ],
      [
        'an R, G and B identified RGB',
        'DeviceRGB',
        NAMED_RGB,
        {
          width: 8,
          height: 8,
          components: 3,
          bitsPerComponent: 8,
          rowBytes: 24,
          colorSpaceFamily: 'DeviceRGB',
          jpeg: {
            scans: 1,
            coefficientBytes: 0,
            sofHeight: 8,
            hasDnl: false,
            frameComponents: [
              { id: 82, horizontal: 1, vertical: 1, quantizationTable: 0 },
              { id: 71, horizontal: 1, vertical: 1, quantizationTable: 0 },
              { id: 66, horizontal: 1, vertical: 1, quantizationTable: 0 },
            ],
            adobeColorTransform: undefined,
          },
        },
      ],
      [
        'a YCCK',
        'DeviceCMYK',
        CMYK,
        {
          width: 16,
          height: 8,
          components: 4,
          bitsPerComponent: 8,
          rowBytes: 64,
          colorSpaceFamily: 'DeviceCMYK',
          jpeg: { scans: 1, coefficientBytes: 0, sofHeight: 8, hasDnl: false, frameComponents: CMYK_COMPONENTS, adobeColorTransform: 2 },
        },
      ],
      [
        'a stored CMYK',
        'DeviceCMYK',
        CMYK_STORED,
        {
          width: 16,
          height: 8,
          components: 4,
          bitsPerComponent: 8,
          rowBytes: 64,
          colorSpaceFamily: 'DeviceCMYK',
          jpeg: { scans: 1, coefficientBytes: 0, sofHeight: 8, hasDnl: false, frameComponents: CMYK_COMPONENTS, adobeColorTransform: 0 },
        },
      ],
    ])('gives the layout of %s frame, not Width and Height, with its header fields, before the first row', (_name, space, data, expected) => {
      const document = load();
      const rows = document.imageRows(addImage(document, dct(space, 5, 7), data));
      expect(layoutOf(rows)).toStrictEqual(expected);
      expect([...rows].map(row => row.length)).toStrictEqual(Array.from({ length: expected.height }, () => expected.rowBytes));
    });

    it('gives the header fields of a JPEG behind another filter, whose rows do not charge the encoded data again', () => {
      const document = load();
      const encoded = deflateZlib(TEN_SCANS);
      const reference = addImage(document, dct('DeviceGray', 16, 24, ['FlateDecode', 'DCTDecode']), encoded);
      const budget = createBudget([document]);
      const rows = budget.run(() => [document.imageRows(reference)] as const)[0];
      // The call charges the FlateDecode input and output, 91 encoded bytes and the 230-byte JPEG, and the two items of Filter at 128 each, when it reads the filters and when it decodes them.
      expect([encoded.length, TEN_SCANS.length, budget.processedBytes.spent]).toStrictEqual([91, 230, 833]);
      // The rows charge 512 coefficient bytes for each of 10 scans and 16 rows of 16 bytes, and not the encoded data.
      expect([budget.run(() => [...rows].length), budget.processedBytes.spent]).toStrictEqual([16, 833 + 512 * 10 + 16 * 16]);
      expect(rows.jpeg).toStrictEqual({
        scans: 10,
        coefficientBytes: 512,
        sofHeight: 16,
        hasDnl: false,
        frameComponents: [GREY_COMPONENT],
        adobeColorTransform: undefined,
      });
    });

    it('gives the header fields before the first row, charging the item of Filter alone and following no more than before', () => {
      const document = load();
      // An indirect ColorTransform, which the call follows and reports (ISO 32000-1:2008, 7.4.8, Table 13).
      const transform = document.object(pdfInteger(0));
      const reference = addImage(document, { ...dct('DeviceCMYK', 16, 8), DecodeParms: pdfDictionary(dictionaryOf({ ColorTransform: transform })) }, CMYK);
      const budget = createBudget([document]);
      const [numbers, rows] = budget.run(() => observe(onIndirectRead => document.imageRows(reference, { onIndirectRead })));
      const fields = budget.run(() => rows.jpeg);
      expect([fields, numbers, budget.processedBytes.spent]).toStrictEqual([
        { scans: 1, coefficientBytes: 0, sofHeight: 8, hasDnl: false, frameComponents: CMYK_COMPONENTS, adobeColorTransform: 2 },
        [transform.objectNumber],
        128,
      ]);
      // The rows, read in the budget's entry, charge it the encoded bytes and 8 rows of 64 bytes, and follow nothing more.
      expect([budget.run(() => [...rows]), numbers, budget.processedBytes.spent]).toStrictEqual([
        decoded(CMYK),
        [transform.objectNumber],
        128 + CMYK.length + 512,
      ]);
    });

    // The charge the header fields give for DCTDecode alone: the encoded bytes, then the coefficient bytes once per scan, then rowBytes for each row of an MCU row of 8 rows, each charged when its first row is read.
    it.each<readonly [string, Uint8Array, number, number, number]>([
      ['a 10-scan', TEN_SCANS, 230, 5478, 5606],
      ['a 2-scan', dcRefinementJpeg(2), 142, 1294, 1422],
      // Bytes after EOI are part of the stream data and charged, though the decoded JPEG's byteLength excludes them.
      ['a 10-scan (3 bytes after EOI)', Uint8Array.from([...dcRefinementJpeg(10), 0x0a, 0x0a, 0x0a]), 233, 5481, 5609],
    ])('reads %s progressive frame within the charge its header fields give, and a byte less stops it', (_name, data, encoded, firstRow, everyRow) => {
      const document = load();
      const reference = addImage(document, dct('DeviceGray', 16, 16), data);
      const { jpeg: fields, rowBytes } = document.imageRows(reference);
      expect(data.length).toBe(encoded);
      expect(fields === undefined ? undefined : encoded + fields.coefficientBytes * fields.scans + rowBytes * 8).toBe(firstRow);
      expect(fields === undefined ? undefined : encoded + fields.coefficientBytes * fields.scans + rowBytes * 16).toBe(everyRow);
      const read = (maxProcessedBytes: number) => {
        const { rows, error } = rowsUntilError(document.imageRows(reference, { maxProcessedBytes }));
        return { rows: rows.length, error: error instanceof ResourceLimitError ? error.reason : error };
      };
      expect([read(firstRow - 1), read(firstRow), read(everyRow - 1), read(everyRow)]).toStrictEqual([
        { rows: 0, error: 'max-processed-bytes' },
        { rows: 8, error: 'max-processed-bytes' },
        { rows: 8, error: 'max-processed-bytes' },
        { rows: 16, error: undefined },
      ]);
    });

    it.each<readonly [string, Uint8Array]>([
      ['the 10-scan frame', TEN_SCANS],
      ['the 2-scan frame', dcRefinementJpeg(2)],
    ])('decodes %s to the rows decodeJpeg gives', (_name, data) => {
      const document = load();
      expect(readRows(document, addImage(document, dct('DeviceGray', 16, 16), data))).toStrictEqual(decoded(data));
    });

    it.each<readonly [string, string, Uint8Array, number]>([
      ['a grey frame 16 samples wide', 'DeviceGray', GREY, 16],
      ['an RGB frame 32 samples wide', 'DeviceRGB', SUBSAMPLED, 96],
    ])('reads %s under a maxRowBytes of its row and refuses it a byte lower from the call, whatever Width says', (_name, space, data, row) => {
      const document = load();
      const reference = addImage(document, dct(space, 1000, 2), data);
      expect(readRows(document, reference, { maxRowBytes: row })).toStrictEqual(decoded(data));
      expect(() => document.imageRows(reference, { maxRowBytes: row - 1 })).toThrow(ResourceLimitError);
      expect(() => document.imageRows(reference, { maxRowBytes: row - 1 })).toThrow(expect.objectContaining({ reason: 'max-row-bytes' }));
    });

    it('reads a progressive frame under a maxCoefficientBytes of its coefficient bytes and refuses it a byte lower from the call', () => {
      const document = load();
      const reference = addImage(document, dct('DeviceGray', 16, 16), PROGRESSIVE);
      // Four blocks of 64 coefficients of 2 bytes each.
      expect(decodeJpeg(PROGRESSIVE).coefficientBytes).toBe(512);
      expect(readRows(document, reference, { maxCoefficientBytes: 512 })).toStrictEqual(decoded(PROGRESSIVE));
      expect(() => document.imageRows(reference, { maxCoefficientBytes: 511 })).toThrow(ResourceLimitError);
      expect(() => document.imageRows(reference, { maxCoefficientBytes: 511 })).toThrow(expect.objectContaining({ reason: 'max-coefficient-bytes' }));
      // A sequential frame in one scan keeps no coefficients.
      const grey = addImage(document, dct('DeviceGray', 16, 24), GREY);
      expect(readRows(document, grey, { maxCoefficientBytes: 1 })).toStrictEqual(decoded(GREY));
    });

    it('reads the 10-scan frame under a maxScans of 10 and refuses it under 9 from the call', () => {
      const document = load();
      const reference = addImage(document, dct('DeviceGray', 16, 16), TEN_SCANS);
      expect(readRows(document, reference, { maxScans: 10 })).toStrictEqual(decoded(TEN_SCANS));
      expect(() => document.imageRows(reference, { maxScans: 9 })).toThrow(ResourceLimitError);
      expect(() => document.imageRows(reference, { maxScans: 9 })).toThrow(expect.objectContaining({ reason: 'max-scans' }));
    });

    it('reads a 500-scan frame by default and refuses a 501-scan frame from the call', () => {
      const document = load();
      const atLimit = acBandJpeg(500);
      const pastLimit = acBandJpeg(501);
      // The 501-scan frame is well formed: decodeJpeg reads it under a limit of 501.
      expect(decodeJpeg(pastLimit, { maxScans: 501 }).scans).toBe(501);
      const reference = addImage(document, dct('DeviceGray', 16, 16), atLimit);
      expect(document.imageRows(reference).jpeg?.scans).toBe(500);
      expect(readRows(document, reference)).toStrictEqual(decoded(atLimit));
      const past = addImage(document, dct('DeviceGray', 16, 16), pastLimit);
      expect(() => document.imageRows(past)).toThrow(ResourceLimitError);
      expect(() => document.imageRows(past)).toThrow(expect.objectContaining({ reason: 'max-scans' }));
    });

    it.each<readonly [string, () => readonly [Entries, Uint8Array]]>([
      ['a DCTDecode image', () => [dct('DeviceGray', 16, 16), TEN_SCANS]],
      ['a FlateDecode image', () => [{ ...gray(3, 2), ...flate() }, deflateZlib(Uint8Array.of(1, 2, 3, 4, 5, 6))]],
    ])('refuses a maxScans of 0, 1.5, a string or null from the call on %s', (_name, image) => {
      const document = load();
      const [entries, data] = image();
      const reference = addImage(document, entries, data);
      for (const value of [0, 1.5, '4', null]) {
        const options = Object.defineProperty({} satisfies ImageRowsOptions, 'maxScans', { value });
        expect(() => document.imageRows(reference, options)).toThrow(InvalidArgumentError);
        expect(() => document.imageRows(reference, options)).toThrow(expect.objectContaining({ reason: 'invalid-limit', argument: 'options.maxScans' }));
      }
    });

    it('reads a FlateDecode image under a maxScans of 1 as it reads it without one', () => {
      const document = load();
      const reference = addImage(document, { ...gray(3, 2), ...flate() }, deflateZlib(Uint8Array.of(1, 2, 3, 4, 5, 6)));
      expect(readRows(document, reference, { maxScans: 1 })).toStrictEqual([Uint8Array.of(1, 2, 3), Uint8Array.of(4, 5, 6)]);
      expect(readRows(document, reference)).toStrictEqual([Uint8Array.of(1, 2, 3), Uint8Array.of(4, 5, 6)]);
    });

    it("counts the output of the filters before DCTDecode against maxFilterOutputBytes, and not the JPEG's own rows", () => {
      const large = sequential({ width: 64, height: 64 });
      const document = load();
      const reference = addImage(document, dct('DeviceGray', 64, 64, ['ASCIIHexDecode', 'DCTDecode']), new TextEncoder().encode(`${large.toHex()}>`));
      // The ASCIIHexDecode output is the JPEG, far shorter than the 4,096 bytes of its rows.
      expect(large.length).toBeLessThan(1024);
      expect(readRows(document, reference, { maxFilterOutputBytes: large.length })).toStrictEqual(decoded(large));
      expect(() => document.imageRows(reference, { maxFilterOutputBytes: large.length - 1 })).toThrow(ResourceLimitError);
      expect(() => document.imageRows(reference, { maxFilterOutputBytes: large.length - 1 })).toThrow(
        expect.objectContaining({ reason: 'max-filter-output-bytes' }),
      );
    });

    it('bounds the decode of the filters before DCTDecode by maxProcessedBytes from the call', () => {
      const encoded = deflateZlib(GREY);
      const document = load();
      const reference = addImage(document, dct('DeviceGray', 16, 24, ['FlateDecode', 'DCTDecode']), encoded);
      // The call processes the encoded bytes, the two items of Filter at 128 each and the FlateDecode output, the JPEG; the rows, which the same option bounds again, are not read here.
      const least = encoded.length + 256 + GREY.length;
      expect(() => document.imageRows(reference, { maxProcessedBytes: least })).not.toThrow();
      expect(() => document.imageRows(reference, { maxProcessedBytes: least - 1 })).toThrow(ResourceLimitError);
      expect(() => document.imageRows(reference, { maxProcessedBytes: least - 1 })).toThrow(expect.objectContaining({ reason: 'max-processed-bytes' }));
    });

    it('reads a predictor before DCTDecode whose row, the whole JPEG, is longer than the frame row, under predictorRows within-image-row, within maxRowBytes only', () => {
      const document = load();
      const reference = addImage(
        document,
        {
          ...dct('DeviceGray', 16, 24, ['FlateDecode', 'DCTDecode']),
          DecodeParms: pdfArray([pdfDictionary(dictionaryOf({ Predictor: pdfInteger(12), Columns: pdfInteger(GREY.length) })), { kind: 'null' }]),
        },
        deflateZlib(pngEncode([GREY], 1, () => 2)),
      );
      expect(GREY.length).toBeGreaterThan(16);
      expect(readRows(document, reference)).toStrictEqual(decoded(GREY));
      expect(readRows(document, reference, { maxRowBytes: GREY.length })).toStrictEqual(decoded(GREY));
      expect(() => document.imageRows(reference, { maxRowBytes: GREY.length - 1 })).toThrow(ResourceLimitError);
      expect(() => document.imageRows(reference, { maxRowBytes: GREY.length - 1 })).toThrow(expect.objectContaining({ reason: 'max-row-bytes' }));
    });

    it('refuses DCTDecode before another filter from the call', () => {
      const document = load();
      const reference = addImage(document, dct('DeviceGray', 16, 24, ['DCTDecode', 'FlateDecode']), deflateZlib(GREY));
      expect(() => document.imageRows(reference)).toThrow(UnsupportedFeatureError);
      expect(() => document.imageRows(reference)).toThrow(expect.objectContaining({ reason: 'stream-filter' }));
    });

    it.each<readonly [string, Uint8Array, Entries]>([
      ['an RGB frame in DeviceGray', SUBSAMPLED, dct('DeviceGray', 32, 16)],
      ['a grey frame in DeviceRGB', GREY, dct('DeviceRGB', 16, 24)],
      ['a BitsPerComponent of 4', GREY, { ...dct('DeviceGray', 16, 24), BitsPerComponent: pdfInteger(4) }],
      ['an image mask', GREY, { ...dct('DeviceGray', 16, 24), ImageMask: { kind: 'boolean', value: true }, BitsPerComponent: pdfInteger(1) }],
    ])('refuses %s with image-invalid from the call', (_name, data, entries) => {
      const document = load();
      const reference = addImage(document, entries, data);
      expect(() => document.imageRows(reference)).toThrow(ParseError);
      expect(() => document.imageRows(reference)).toThrow(expect.objectContaining({ reason: 'image-invalid' }));
    });

    // 2 and -1 are one past each end of the values Table 13 allows.
    it.each([2, -1])('refuses a ColorTransform of %i with stream-filter from the call (ISO 32000-1:2008, 7.4.8, Table 13)', value => {
      const document = load();
      const reference = addImage(document, { ...dct('DeviceRGB', 32, 16), ...colorTransform(value) }, SUBSAMPLED);
      expect(() => document.imageRows(reference)).toThrow(ParseError);
      expect(() => document.imageRows(reference)).toThrow(expect.objectContaining({ reason: 'stream-filter' }));
    });

    it('refuses damaged data of a filter before DCTDecode from the call', () => {
      const document = load();
      const reference = addImage(document, dct('DeviceGray', 16, 24, ['FlateDecode', 'DCTDecode']), deflateZlib(GREY).subarray(0, 20));
      expect(() => document.imageRows(reference)).toThrow(ParseError);
      expect(() => document.imageRows(reference)).toThrow(expect.objectContaining({ reason: 'stream-data' }));
    });

    it('yields the rows of a sequential scan decoded before its data ends, then throws image-truncated', () => {
      const cut = GREY.subarray(0, GREY.length - 6);
      const expected = rowsUntilError(decodeJpegRows(cut).jpeg.rows());
      expect(expected.rows.length).toBe(8);
      const document = load();
      const read = readUntilError(document, addImage(document, dct('DeviceGray', 16, 24), cut));
      expect(read.rows).toStrictEqual(expected.rows);
      expect(read.error).toBeInstanceOf(ParseError);
      expect(read.error).toMatchObject({ reason: 'image-truncated' });
    });

    it('yields every row of a progressive frame whose data ends before its AC coefficients, then throws image-truncated', () => {
      // GREY's frame of 2 by 3 blocks in one progressive DC first scan (ITU-T T.81 (1992), G.1.2.1).
      const progressive = jpeg(
        [Q_EIGHT, DC_CATEGORIES, sof({ height: 24, width: 16, components: [[1, 0x11, 0]], marker: 0xc2 }), sos([[1, 0x00]], [0, 0, 0])],
        entropyBytes([20, -35, 50, -12, 9, 30].map(difference => dcBits(difference)).join('')),
      );
      const document = load();
      const read = readUntilError(document, addImage(document, dct('DeviceGray', 16, 24), progressive.subarray(0, -2)));
      expect(read.rows).toStrictEqual(decoded(progressive));
      expect(read.error).toBeInstanceOf(ParseError);
      expect(read.error).toMatchObject({ reason: 'image-truncated', offset: progressive.length - 2 });
    });

    it('gives onWarning the FlateDecode trailer warnings of a filter before DCTDecode once every row is yielded', () => {
      const document = load();
      const reference = addImage(document, dct('DeviceGray', 16, 24, ['FlateDecode', 'DCTDecode']), damagedLast(deflateZlib(GREY)));
      const warnings: Array<string> = [];
      const rows: Array<Uint8Array> = [];
      const atLastRow: Array<number> = [];
      for (const row of document.imageRows(reference, {
        onWarning: warning => {
          warnings.push(warning.code);
        },
      })) {
        rows.push(row);
        if (rows.length === 24) {
          atLastRow.push(warnings.length);
        }
      }
      expect({ rows, warnings, atLastRow }).toStrictEqual({ rows: decoded(GREY), warnings: ['flate-checksum-mismatch'], atLastRow: [0] });
      expect(document.decodeStream(reference, { imageFilters: 'stop' }).warnings.map(({ code }) => code)).toStrictEqual(['flate-checksum-mismatch']);
    });

    it('reports an indirect ColorTransform to onIndirectRead and reads under it', () => {
      const document = loadDocument(
        buildPdf([
          {
            xref: 'classic',
            trailer: '/Root 1 0 R',
            objects: [
              { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
              { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
              { number: 3, body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 10 10]>>' },
              {
                number: 4,
                body: streamBody(
                  '/Type/XObject/Subtype/Image/Width 32/Height 16/ColorSpace/DeviceRGB/BitsPerComponent 8/Filter/DCTDecode/DecodeParms<</ColorTransform 5 0 R>>',
                  latin1Text(SUBSAMPLED),
                ),
              },
              { number: 5, body: '0' },
            ],
          },
        ]).bytes,
      );
      expect(observe(onIndirectRead => readRows(document, pdfReference(4, 0), { onIndirectRead }))).toStrictEqual([[5], decoded(SUBSAMPLED, 0)]);
    });

    it('reads a JPEG alone in a source read in pages no further than the page that holds its EOI marker', () => {
      const PAGE = 4096;
      const data = new Uint8Array(6 * PAGE).fill(0x6a);
      data.set(GREY);
      const bytes = buildPdf([
        {
          xref: 'classic',
          trailer: '/Root 1 0 R',
          objects: [
            { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
            { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
            { number: 3, body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 10 10]>>' },
            {
              number: 4,
              body: streamBody('/Type/XObject/Subtype/Image/Width 16/Height 24/ColorSpace/DeviceGray/BitsPerComponent 8/Filter/DCTDecode', latin1Text(data)),
            },
          ],
        },
      ]).bytes;
      const start = latin1Text(bytes).indexOf(latin1Text(GREY));
      const reads: Array<number> = [];
      const document = loadDocument(
        {
          byteLength: bytes.length,
          read(offset: number, target: Uint8Array): number {
            reads.push(offset);
            target.set(bytes.subarray(offset, offset + target.length));
            return target.length;
          },
        },
        { sourcePageBytes: PAGE, sourceCacheBytes: 2 * PAGE },
      );
      reads.length = 0;
      expect(readRows(document, pdfReference(4, 0))).toStrictEqual(decoded(GREY));
      const end = (Math.floor((start + GREY.length - 1) / PAGE) + 1) * PAGE;
      expect(reads.filter(offset => offset >= end)).toStrictEqual([]);
      expect(reads.filter(offset => offset >= start)).not.toStrictEqual([]);
    });
  });

  describe('limits', () => {
    it('reads an image row of maxRowBytes and refuses one a byte longer from the call', () => {
      const document = load();
      const reference = addImage(document, gray(10, 2), new Uint8Array(20));
      expect(readRows(document, reference, { maxRowBytes: 10 })).toStrictEqual([new Uint8Array(10), new Uint8Array(10)]);
      expect(() => document.imageRows(reference, { maxRowBytes: 9 })).toThrow(ResourceLimitError);
      expect(() => document.imageRows(reference, { maxRowBytes: 9 })).toThrow(expect.objectContaining({ reason: 'max-row-bytes' }));
    });

    it('reads a predictor row of maxRowBytes and refuses one a byte longer, wider than the image row', () => {
      const document = load();
      // Image rows of 4 bytes predicted as rows of 8.
      const rows = sampleRows(4, 4, 41);
      const reference = addImage(
        document,
        { ...gray(4, 4), ...flate({ Predictor: pdfInteger(12), Columns: pdfInteger(8) }) },
        deflateZlib(pngEncode(sampleRowsOf(concat(rows), 8), 1, () => 3)),
      );
      expect(readRows(document, reference, { maxRowBytes: 8, predictorRows: 'any' })).toStrictEqual(rows);
      expect(() => document.imageRows(reference, { maxRowBytes: 7, predictorRows: 'any' })).toThrow(ResourceLimitError);
      expect(() => document.imageRows(reference, { maxRowBytes: 7, predictorRows: 'any' })).toThrow(expect.objectContaining({ reason: 'max-row-bytes' }));
    });

    it('reads a predictor row as long as the image row whatever its Columns, and refuses one longer from the call unless predictorRows is any', () => {
      const document = load();
      // Image rows of 4 grey samples of 8 bits, 4 bytes each.
      const rows = sampleRows(4, 4, 83);
      const data = concat(rows);
      // Predictor rows of 8 samples of 4 bits, Columns twice the Width: 4 bytes, as long as an image row.
      const equal = addImage(
        document,
        { ...gray(4, 4), ...flate({ Predictor: pdfInteger(12), BitsPerComponent: pdfInteger(4), Columns: pdfInteger(8) }) },
        deflateZlib(pngEncode(rows, 1, () => 2)),
      );
      // Predictor rows of 5 samples of 8 bits: 5 bytes, a byte longer.
      const wider = addImage(
        document,
        { ...gray(4, 4), ...flate({ Predictor: pdfInteger(12), Columns: pdfInteger(5) }) },
        deflateZlib(pngEncode(sampleRowsOf(data, 5), 1, () => 2)),
      );
      // Predictor rows of 4 columns, the Width, of 2 colours: 8 bytes.
      const twoColours = addImage(
        document,
        { ...gray(4, 4), ...flate({ Predictor: pdfInteger(2), Colors: pdfInteger(2), Columns: pdfInteger(4) }) },
        deflateZlib(tiffEncode(sampleRowsOf(data, 8), 2, 4, 8)),
      );
      expect(readRows(document, equal)).toStrictEqual(rows);
      for (const reference of [wider, twoColours]) {
        expect(() => document.imageRows(reference)).toThrow(ResourceLimitError);
        expect(() => document.imageRows(reference)).toThrow(expect.objectContaining({ reason: 'predictor-row-bytes' }));
        expect(readRows(document, reference, { predictorRows: 'any' })).toStrictEqual(rows);
      }
      // A predictor row past maxRowBytes too is refused with max-row-bytes.
      expect(() => document.imageRows(wider, { maxRowBytes: 4 })).toThrow(expect.objectContaining({ reason: 'max-row-bytes' }));
    });

    it('refuses by default a row longer than 4 MiB', () => {
      const document = load();
      const atLimit = addImage(document, gray(4_194_304, 1), new Uint8Array());
      const pastLimit = addImage(document, gray(4_194_305, 1), new Uint8Array());
      expect(() => document.imageRows(atLimit)).not.toThrow();
      expect(() => document.imageRows(pastLimit)).toThrow(ResourceLimitError);
      expect(() => document.imageRows(pastLimit)).toThrow(expect.objectContaining({ reason: 'max-row-bytes' }));
    });

    it('opens a row the engine cannot allocate and throws ResourceLimitError allocation-failed at the first row, which mustPropagate lets through', () => {
      // pdfInteger refuses a Width past 2^31 - 1, so the file text carries it.
      const document = loadDocument(
        buildPdf([
          {
            xref: 'classic',
            trailer: '/Root 1 0 R',
            objects: [
              { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
              { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
              { number: 3, body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 10 10]>>' },
              {
                number: 4,
                body: streamBody('/Type/XObject/Subtype/Image/Width 9007199254740991/Height 2/ColorSpace/DeviceGray/BitsPerComponent 8', '01234567'),
              },
            ],
          },
        ]).bytes,
      );
      const rows = document.imageRows(pdfReference(4, 0), { maxRowBytes: Number.MAX_SAFE_INTEGER });
      expect(rows.rowBytes).toBe(9_007_199_254_740_991);
      const { rows: yielded, error } = rowsUntilError(rows);
      expect(yielded).toStrictEqual([]);
      expect(error).toBeInstanceOf(ResourceLimitError);
      expect(error).toStrictEqual(expect.objectContaining({ reason: 'allocation-failed', length: 9_007_199_254_740_991 }));
      expect(mustPropagate(error)).toBe(true);
    });

    it.each<readonly [unknown, string, string]>([
      [null, 'options', 'stream-options'],
      [false, 'options', 'stream-options'],
      [17, 'options', 'stream-options'],
      ['options', 'options', 'stream-options'],
      [{ maxRowBytes: -1 }, 'options.maxRowBytes', 'invalid-limit'],
      [{ maxRowBytes: 0.5 }, 'options.maxRowBytes', 'invalid-limit'],
      [{ maxRowBytes: '8' }, 'options.maxRowBytes', 'invalid-limit'],
      [{ maxProcessedBytes: -1 }, 'options.maxProcessedBytes', 'invalid-limit'],
      [{ maxFilterOutputBytes: -1 }, 'options.maxFilterOutputBytes', 'invalid-limit'],
      [{ maxCoefficientBytes: 0 }, 'options.maxCoefficientBytes', 'invalid-limit'],
      [{ maxCoefficientBytes: 1.5 }, 'options.maxCoefficientBytes', 'invalid-limit'],
      [{ maxCoefficientBytes: '8' }, 'options.maxCoefficientBytes', 'invalid-limit'],
      [{ maxScans: 0 }, 'options.maxScans', 'invalid-limit'],
      [{ maxHeldBytes: -1 }, 'options.maxHeldBytes', 'invalid-limit'],
      [{ predictorRows: 'none' }, 'options.predictorRows', 'stream-options'],
      [{ predictorRows: true }, 'options.predictorRows', 'stream-options'],
      [{ colorSpaceResources: 5 }, 'options.colorSpaceResources', 'stream-options'],
      [{ onIndirectRead: 17 }, 'options.onIndirectRead', 'stream-options'],
      [{ onWarning: 17 }, 'options.onWarning', 'stream-options'],
    ])('refuses the options %j with the argument %s', (options, argument, reason) => {
      const document = load();
      const reference = addImage(document, gray(1, 1), Uint8Array.of(1));
      const objects = internalObjects(document);
      const open = () => withDocumentOperation(document, () => openImageRows(objects, reference, Number.MAX_SAFE_INTEGER, readImageRowsOptions(options)));
      expect(open).toThrow(InvalidArgumentError);
      expect(open).toThrow(expect.objectContaining({ reason, argument }));
    });
  });

  describe('charges', () => {
    it.each<readonly [string, number, Entries, (rows: ReadonlyArray<Uint8Array>) => StreamBytes]>([
      [
        'FlateDecode with a PNG predictor',
        0,
        flate({ Predictor: pdfInteger(15), Colors: pdfInteger(3), Columns: pdfInteger(4) }),
        rows => deflateZlib(pngEncode(rows, 3, row => row % 5)),
      ],
      [
        'LZWDecode with TIFF Predictor 2',
        0,
        { Filter: pdfName('LZWDecode'), DecodeParms: pdfDictionary(dictionaryOf({ Predictor: pdfInteger(2), Colors: pdfInteger(3), Columns: pdfInteger(4) })) },
        rows => lzwLiterals(tiffEncode(rows, 3, 4, 8)),
      ],
      [
        'ASCIIHexDecode then FlateDecode',
        2,
        { Filter: pdfArray([pdfName('ASCIIHexDecode'), pdfName('FlateDecode')]) },
        rows => new TextEncoder().encode(deflateZlib(concat(rows)).toHex()),
      ],
    ])(
      'charges a read of every row what decodeStream charges, but for the items of a Filter array, which the call reads, for %s',
      (_name, items, entries, encode) => {
        const document = load();
        const reference = addImage(document, { ...rgb(4, 6), ...entries }, encode(sampleRows(12, 6, 43)));
        const { decoded, rows } = charges(document, reference);
        expect(rows + 128 * items).toBe(decoded);
      },
    );

    // ISO 32000-1:2008, 7.4.10: the Identity crypt filter passes the data through unchanged, so with it alone, as with no filter, nothing decodes, and the read is charged the encoded bytes once, as a read through a filter that decodes is, and nothing for the rows it copies out of them.
    // An RGB image of 4 by 6 samples: 72 bytes of rows, followed by 29 bytes past the last row in the longer data.
    it.each<readonly [string, number, Entries, (data: Uint8Array<ArrayBuffer>) => StreamBytes, number]>([
      ['no filter', 0, {}, data => data, 72],
      ['no filter', 29, {}, data => data, 101],
      ['no filter on segmented data', 0, {}, data => atCuts(data, [5, 40]), 72],
      ['no filter on segmented data', 29, {}, data => atCuts(data, [5, 40]), 101],
      ['the identity Crypt filter', 0, { Filter: pdfName('Crypt') }, data => data, 72],
      ['the identity Crypt filter', 29, { Filter: pdfName('Crypt') }, data => data, 101],
    ])('charges the encoded bytes once for %s, with %i bytes past the last row', (_name, past, entries, encode, encoded) => {
      const rows = sampleRows(12, 6, 43);
      const data = concat([...rows, sampleRows(past, 1, 7)[0] ?? new Uint8Array()]);
      const document = load();
      const reference = addImage(document, { ...rgb(4, 6), ...entries }, encode(data));
      expect(readRows(document, reference)).toStrictEqual(rows);
      expect({ every: rowsCharge(document, reference, 6), first: rowsCharge(document, reference, 1) }).toStrictEqual({ every: encoded, first: encoded });
    });

    it.each([
      ['no filter', {}],
      ['the identity Crypt filter', { Filter: pdfName('Crypt') }],
    ])('reads the rows of an image with %s at a maxProcessedBytes of its encoded bytes beyond the call, and refuses them one byte below', (_name, entries) => {
      const rows = sampleRows(12, 6, 43);
      const data = concat([...rows, sampleRows(29, 1, 7)[0] ?? new Uint8Array()]);
      const document = load();
      const reference = addImage(document, { ...rgb(4, 6), ...entries }, data);
      const call = chargeOf(() => {
        document.imageRows(reference);
      });
      const read = (maxProcessedBytes: number) => readRows(document, reference, { maxProcessedBytes });
      expect(read(call + 101)).toStrictEqual(rows);
      expect(() => read(call + 100)).toThrow(ResourceLimitError);
      expect(() => read(call + 100)).toThrow(expect.objectContaining({ reason: 'max-processed-bytes' }));
    });

    // A producer's 12 bytes are charged once, whether it yields one array or two, with the 640 bytes generating the data charges for the descriptor of two arrays (128 + 256 × 2, as streamDescriptorBytes estimates it).
    it.each<readonly [string, (data: Uint8Array<ArrayBuffer>) => ReadonlyArray<Uint8Array<ArrayBuffer>>, number]>([
      ['one array', data => [data], 12],
      ['two arrays', data => [data.slice(0, 5), data.slice(5)], 652],
    ])('charges a read of every row the data once, for an unfiltered generated stream of %s', (_name, split, charged) => {
      const document = load();
      const rows = sampleRows(4, 3, 67);
      const entries = { Type: pdfName('XObject'), Subtype: pdfName('Image'), ...gray(4, 3) };
      const reference = addImage(document, gray(4, 3), new Uint8Array());
      internalObjects(document).setProduced(reference, dictionaryOf(entries), function* () {
        yield* split(concat(rows));
      });
      expect(readRows(document, reference)).toStrictEqual(rows);
      expect(rowsCharge(document, reference, 3)).toBe(charged);
    });

    it('charges only the chunk of decoded data that holds the last row', () => {
      const document = load();
      const encoded = deflateZlib(concat(sampleRows(1000, 200, 47)));
      const reference = addImage(document, { ...gray(100, 1), ...flate() }, encoded);
      // decodeStream inflates all 200,000 bytes; the read stops after the first 64 KiB chunk, which holds the one row.
      expect(charges(document, reference)).toStrictEqual({ decoded: encoded.length + 200_000, rows: encoded.length + 65_536 });
    });

    // A DeviceGray image of 3,509 by 1 samples of 8 bits whose predictor rows are 4,194,304 samples of 1 bit, 524,288 bytes, read with predictorRows any.
    it.each<readonly [string, number, (row: Uint8Array) => Uint8Array, number]>([
      // The first inflated chunk of 64 KiB is undone as it arrives and fills the predictor's first chunk, which holds the image row.
      ['TIFF Predictor 2', 2, row => row, 65_536 + 65_536],
      // The first inflated chunk holds the tag and 65,535 bytes, so the second is inflated to fill the predictor's first chunk.
      ['a PNG predictor', 15, row => concat([Uint8Array.of(1), row]), 131_072 + 65_536],
    ])('decodes a predictor row of %s longer than the image row only as far as the chunk that holds the image row', (_name, predictor, encode, decoded) => {
      const document = load();
      const encoded = deflateZlib(encode(concat(sampleRows(4096, 128, 89))));
      const reference = addImage(
        document,
        { ...gray(3509, 1), ...flate({ Predictor: pdfInteger(predictor), BitsPerComponent: pdfInteger(1), Columns: pdfInteger(4_194_304) }) },
        encoded,
      );
      const expected = document.decodeStream(reference).data.slice(0, 3509);
      const objects = internalObjects(document);
      const rows = withDocumentOperation(document, () =>
        openImageRows(objects, reference, Number.MAX_SAFE_INTEGER, readImageRowsOptions({ predictorRows: 'any' })),
      );
      const read: Array<Uint8Array> = [];
      const charged = chargeOf(() => {
        read.push(...rows());
      });
      expect({ read, charged }).toStrictEqual({ read: [expected], charged: encoded.length + decoded });
    });

    // A file whose page draws object 10, a FlateDecode DeviceGray image of 1,000 by 200 samples: 200,000 decoded bytes, which a read decodes in chunks of up to 64 KiB, the first holding rows 0 to 64 and the fourth rows 196 to 199.
    const tallRows = sampleRows(1000, 200, 71);
    const tallEncoded = deflateZlib(concat(tallRows));
    const tallSource = buildPdf([
      {
        xref: 'classic',
        trailer: '/Root 1 0 R',
        objects: [
          { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
          { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
          { number: 3, body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 10 10]/Resources<</XObject<</Im 10 0 R>>>>/Contents 4 0 R>>' },
          { number: 4, body: streamBody('', '/Im Do') },
          {
            number: 10,
            body: streamBody(
              '/Type/XObject/Subtype/Image/Width 1000/Height 200/ColorSpace/DeviceGray/BitsPerComponent 8/Filter/FlateDecode',
              latin1Text(tallEncoded),
            ),
          },
        ],
      },
    ]).bytes;
    const tall = pdfReference(10, 0);
    // What reading every row charges once the call has opened them: the encoded data and every decoded chunk.
    const tallRowsCharge = tallEncoded.length + 200_000;
    // What the call alone charges a budget, on a fresh document.
    const tallCallCharge = (): number => {
      const document = loadDocument(tallSource);
      const budget = createBudget([document]);
      budget.run(() => {
        document.imageRows(tall);
      });
      return budget.processedBytes.spent;
    };

    // Every row of the image read after the entry that made the generator returns, on a document of `maxProcessedBytes`, and what the budget of that entry spent.
    const readAfterEntry = (maxProcessedBytes: number) => {
      const document = loadDocument(tallSource, { maxProcessedBytes });
      const budget = createBudget([document]);
      const generator = budget.run(() => [document.imageRows(tall)])[0];
      const rows: Array<Uint8Array> = [];
      try {
        for (const row of generator ?? []) {
          rows.push(row);
        }
      } catch (error: unknown) {
        return { rows, error, spent: budget.processedBytes.spent };
      }
      return { rows, error: undefined, spent: budget.processedBytes.spent };
    };

    // The rows a walk of the page reads in its visit, capped at what the walk alone charges and `rowsRoom` bytes, and what it throws.
    const cappedWalk = (rowsRoom: number) => {
      // The walk is measured after the call, which leaves the image's object parsed for the walk to read.
      const measured = loadDocument(tallSource);
      measured.imageRows(tall);
      const budget = createBudget([measured]);
      budget.run(() => walkPaints(measured, 0, () => undefined));
      const document = loadDocument(tallSource);
      const generator = document.imageRows(tall);
      const rows: Array<Uint8Array> = [];
      const visited = outcome(() =>
        walkPaints(
          document,
          0,
          () => {
            for (const row of generator) {
              rows.push(row);
            }
            return undefined;
          },
          { maxProcessedBytes: budget.processedBytes.spent + rowsRoom },
        ),
      );
      return { rows, outcome: 'error' in visited ? visited.error : undefined };
    };

    it('charges a budget the call and every row read inside its entry, refusing a row step one byte past its limit', () => {
      expect(charges(loadDocument(tallSource), tall).rows).toBe(tallRowsCharge);
      const call = tallCallCharge();
      const atLimit = loadDocument(tallSource);
      const fits = createBudget([atLimit], { maxProcessedBytes: call + tallRowsCharge });
      expect(fits.run(() => readRows(atLimit, tall))).toStrictEqual(tallRows);
      expect(fits.processedBytes.spent).toBe(call + tallRowsCharge);
      const pastLimit = loadDocument(tallSource);
      const short = createBudget([pastLimit], { maxProcessedBytes: call + tallRowsCharge - 1 });
      // The document's own limits leave the read room, so only the budget can refuse the fourth chunk, after the 196 rows the first three hold.
      const { rows, error } = short.run(() => readUntilError(pastLimit, tall));
      expect(rows).toStrictEqual(tallRows.slice(0, 196));
      expect(error).toBeInstanceOf(ResourceLimitError);
      expect(error).toMatchObject({ reason: 'max-processed-bytes' });
      expect(short.processedBytes.spent).toBe(call + tallRowsCharge);
    });

    it('charges a budget only the row steps run inside its entries, wherever the generator was made', () => {
      const call = tallCallCharge();
      const firstInside = loadDocument(tallSource);
      const first = createBudget([firstInside]);
      const rows = first.run(() => {
        const generator = firstInside.imageRows(tall);
        return { generator, first: generator.next() };
      });
      expect(rows.first).toStrictEqual({ done: false, value: tallRows[0] });
      expect([...rows.generator]).toStrictEqual(tallRows.slice(1));
      // The first step reads the encoded data and decodes the first chunk; the steps after the entry decode the other three.
      expect(first.processedBytes.spent).toBe(call + tallEncoded.length + 65_536);
      const restInside = loadDocument(tallSource);
      const rest = createBudget([restInside]);
      const generator = rest.run(() => [restInside.imageRows(tall)])[0];
      expect(generator?.next()).toStrictEqual({ done: false, value: tallRows[0] });
      expect(rest.run(() => [...(generator ?? [])])).toStrictEqual(tallRows.slice(1));
      expect(rest.processedBytes.spent).toBe(call + 200_000 - 65_536);
    });

    it('refuses a row read inside an entry once the budget has run out, though its chunk is decoded already', () => {
      const document = loadDocument(tallSource);
      const budget = createBudget([document], { maxProcessedBytes: tallCallCharge() + tallEncoded.length + 65_536 });
      const [first, decode, second] = budget.run(() => {
        const generator = document.imageRows(tall);
        // The first read decodes the first chunk, which holds the second row too, and the decode then runs the budget out.
        return [outcome(() => generator.next()), outcome(() => document.decodeStream(tall)), outcome(() => generator.next())];
      });
      expect(first).toStrictEqual({ value: { done: false, value: tallRows[0] } });
      for (const refused of [decode, second]) {
        expect('error' in refused ? refused.error : refused).toBeInstanceOf(ResourceLimitError);
        expect(refused).toMatchObject({ error: { reason: 'max-processed-bytes' } });
      }
    });

    it('charges the rows read from a callback of a call capped by its maxProcessedBytes to that cap', () => {
      expect(cappedWalk(tallRowsCharge)).toStrictEqual({ rows: tallRows, outcome: undefined });
      // The walk charges a little after its visit returns, so the cap one byte short refuses that rather than a row.
      const short = cappedWalk(tallRowsCharge - 1);
      expect(short.rows).toStrictEqual(tallRows);
      expect(short.outcome).toBeInstanceOf(ResourceLimitError);
      expect(short.outcome).toMatchObject({ reason: 'max-processed-bytes' });
    });

    it('runs the row steps outside any entry under budgets of the document limits that the read keeps, for a generator made inside an entry', () => {
      const call = tallCallCharge();
      expect(readAfterEntry(tallRowsCharge)).toStrictEqual({ rows: tallRows, error: undefined, spent: call });
      const short = readAfterEntry(tallRowsCharge - 1);
      expect(short.rows).toStrictEqual(tallRows.slice(0, 196));
      expect(short.error).toBeInstanceOf(ResourceLimitError);
      expect(short.error).toMatchObject({ reason: 'max-processed-bytes' });
      expect(short.spent).toBe(call);
    });

    // Every row of the image read under the option maxProcessedBytes `option`, on a document of `documentLimit`, inside an entry of a budget with room when `inEntry` holds; the rows read and what the read throws.
    const readUnderOption = (option: number, documentLimit: number, inEntry: boolean) => {
      const document = loadDocument(tallSource, { maxProcessedBytes: documentLimit });
      const generator = document.imageRows(tall, { maxProcessedBytes: option });
      const read = () => rowsUntilError(generator);
      return inEntry ? createBudget([document]).run(read) : read();
    };

    it.each([
      ['outside any entry', false],
      ['inside an entry with room', true],
    ])('bounds a read %s by the option maxProcessedBytes, at the limit and one byte past it', (_name, inEntry) => {
      expect(readUnderOption(tallRowsCharge, Number.MAX_SAFE_INTEGER, inEntry)).toStrictEqual({ rows: tallRows, error: undefined });
      const short = readUnderOption(tallRowsCharge - 1, Number.MAX_SAFE_INTEGER, inEntry);
      expect(short.rows).toStrictEqual(tallRows.slice(0, 196));
      expect(short.error).toBeInstanceOf(ResourceLimitError);
      expect(short.error).toMatchObject({ reason: 'max-processed-bytes' });
    });

    it('cannot raise the document limit with the option maxProcessedBytes', () => {
      const short = readUnderOption(Number.MAX_SAFE_INTEGER, tallRowsCharge - 1, false);
      expect(short.rows).toStrictEqual(tallRows.slice(0, 196));
      expect(short.error).toBeInstanceOf(ResourceLimitError);
      expect(short.error).toMatchObject({ reason: 'max-processed-bytes' });
    });

    it.each([-1, 0.5, '8', null, Number.MAX_SAFE_INTEGER + 1])(
      'refuses the option maxProcessedBytes %j from the call, before it resolves the stream',
      value => {
        const document = loadDocument(tallSource);
        // Object 3 is a page, which the call would refuse as not-a-stream once it resolved it.
        for (const reference of [tall, pdfReference(3, 0)]) {
          // @ts-expect-error -- a caller without type checking can pass any value.
          const open = () => document.imageRows(reference, { maxProcessedBytes: value });
          expect(open).toThrow(InvalidArgumentError);
          expect(open).toThrow(expect.objectContaining({ reason: 'invalid-limit' }));
        }
      },
    );
  });

  describe('maxFilterOutputBytes', () => {
    // A DeviceGray image of 4 by 3 samples behind FlateDecode then ASCIIHexDecode, whose inflated data is 300,000 spaces, which ASCIIHexDecode ignores (ISO 32000-1:2008, 7.4.2), then the samples in hexadecimal and the EOD marker.
    const whitespaceRows = sampleRows(4, 3, 79);
    const whitespaceEncoded = deflateZlib(new TextEncoder().encode(`${' '.repeat(300_000)}${concat(whitespaceRows).toHex()}>`));
    const whitespaceChain = { ...gray(4, 3), Filter: pdfArray([pdfName('FlateDecode'), pdfName('ASCIIHexDecode')]) };
    // What the filters produce: the 300,025 inflated bytes and the 12 samples.
    const whitespaceOutput = 300_037;

    it('reads a chain whose filters produce maxFilterOutputBytes in all, and refuses one whose filters produce a byte more', () => {
      const document = load();
      const reference = addImage(document, whitespaceChain, whitespaceEncoded);
      expect(document.decodeStream(reference).filterOutputBytes).toBe(whitespaceOutput);
      expect(rowsUntilError(document.imageRows(reference, { maxFilterOutputBytes: whitespaceOutput }))).toStrictEqual({
        rows: whitespaceRows,
        error: undefined,
      });
      const short = rowsUntilError(document.imageRows(reference, { maxFilterOutputBytes: whitespaceOutput - 1 }));
      expect(short.rows).toStrictEqual([]);
      expect(short.error).toBeInstanceOf(ResourceLimitError);
      expect(short.error).toMatchObject({ reason: 'max-filter-output-bytes' });
    });

    it('counts the output of each filter and predictor of an ordinary chain, as decodeStream counts it', () => {
      const document = load();
      const rows = sampleRows(4, 6, 83);
      const deflated = deflateZlib(pngEncode(rows, 1, row => row % 5));
      const reference = addImage(
        document,
        {
          ...gray(4, 6),
          Filter: pdfArray([pdfName('ASCIIHexDecode'), pdfName('FlateDecode')]),
          DecodeParms: pdfArray([{ kind: 'null' }, pdfDictionary(dictionaryOf({ Predictor: pdfInteger(12), Columns: pdfInteger(4) }))]),
        },
        new TextEncoder().encode(`${deflated.toHex()}>`),
      );
      // ASCIIHexDecode's output is the deflated data, FlateDecode's the 6 tagged rows of 5 bytes and the predictor's the 24 samples.
      const total = deflated.length + 30 + 24;
      expect(document.decodeStream(reference).filterOutputBytes).toBe(total);
      expect(readRows(document, reference, { maxFilterOutputBytes: total })).toStrictEqual(rows);
      expect(() => readRows(document, reference, { maxFilterOutputBytes: total - 1 })).toThrow(ResourceLimitError);
      expect(() => readRows(document, reference, { maxFilterOutputBytes: total - 1 })).toThrow(expect.objectContaining({ reason: 'max-filter-output-bytes' }));
    });

    it.each<readonly [string, Entries]>([
      ['no filter', {}],
      ['the identity Crypt filter', { Filter: pdfName('Crypt') }],
    ])('counts nothing for %s, whose copy of the data no filter produces', (_name, entries) => {
      const document = load();
      const rows = sampleRows(4, 3, 89);
      const reference = addImage(document, { ...gray(4, 3), ...entries }, concat(rows));
      expect(readRows(document, reference, { maxFilterOutputBytes: 0 })).toStrictEqual(rows);
    });

    it('counts the output up to the chunk that holds the last row, so it reads data whose output past the last row decodeStream refuses', () => {
      const document = load();
      const rows = sampleRows(100, 2000, 97);
      const reference = addImage(document, { ...gray(100, 1), ...flate() }, deflateZlib(concat(rows)));
      // The read decodes one chunk of 65,536 bytes, which holds the one row; decodeStream inflates all 200,000.
      expect(readRows(document, reference, { maxFilterOutputBytes: 65_536 })).toStrictEqual([rows[0]]);
      expect(() => readRows(document, reference, { maxFilterOutputBytes: 65_535 })).toThrow(ResourceLimitError);
      expect(() => readRows(document, reference, { maxFilterOutputBytes: 65_535 })).toThrow(expect.objectContaining({ reason: 'max-filter-output-bytes' }));
      expect(() => document.decodeStream(reference, { maxFilterOutputBytes: 65_536 })).toThrow(ResourceLimitError);
      expect(() => document.decodeStream(reference, { maxFilterOutputBytes: 65_536 })).toThrow(expect.objectContaining({ reason: 'max-filter-output-bytes' }));
    });

    it('throws max-processed-bytes in place of max-filter-output-bytes when both have the same bytes left', () => {
      const document = load();
      const reference = addImage(document, whitespaceChain, whitespaceEncoded);
      // The read of rows also charges maxProcessedBytes the encoded data, which no filter produces.
      const maxProcessedBytes = whitespaceEncoded.length + whitespaceOutput - 1;
      expect(() => readRows(document, reference, { maxProcessedBytes, maxFilterOutputBytes: whitespaceOutput - 1 })).toThrow(ResourceLimitError);
      expect(() => readRows(document, reference, { maxProcessedBytes, maxFilterOutputBytes: whitespaceOutput - 1 })).toThrow(
        expect.objectContaining({ reason: 'max-processed-bytes' }),
      );
      expect(() => readRows(document, reference, { maxProcessedBytes, maxFilterOutputBytes: whitespaceOutput - 2 })).toThrow(ResourceLimitError);
      expect(() => readRows(document, reference, { maxProcessedBytes, maxFilterOutputBytes: whitespaceOutput - 2 })).toThrow(
        expect.objectContaining({ reason: 'max-filter-output-bytes' }),
      );
    });

    // A DeviceGray image of 1,000 by 200 samples behind FlateDecode, which a read decodes in chunks of up to 64 KiB, the first holding rows 0 to 64 and the fourth rows 196 to 199.
    const tallRows = sampleRows(1000, 200, 101);
    const tallEncoded = deflateZlib(concat(tallRows));

    // The first row read outside any entry and the rest inside an entry of a budget, under `maxFilterOutputBytes`; the rows read, what the read throws and what the budget spent.
    const readAcrossEntry = (maxFilterOutputBytes: number) => {
      const document = load();
      const reference = addImage(document, { ...gray(1000, 200), ...flate() }, tallEncoded);
      const generator = document.imageRows(reference, { maxFilterOutputBytes });
      const first = generator.next();
      const budget = createBudget([document]);
      const rest = budget.run(() => rowsUntilError(generator));
      return { rows: first.done === true ? rest.rows : [first.value, ...rest.rows], error: rest.error, spent: budget.processedBytes.spent };
    };

    it('bounds the output of every step of one read together, inside an entry of a budget or not, and charges the entry the chunks read in it', () => {
      // The first step decodes the first chunk of 65,536 bytes outside the entry, and the steps inside it the other 134,464.
      expect(readAcrossEntry(200_000)).toStrictEqual({ rows: tallRows, error: undefined, spent: 134_464 });
      const short = readAcrossEntry(199_999);
      expect(short.rows).toStrictEqual(tallRows.slice(0, 196));
      expect(short.error).toBeInstanceOf(ResourceLimitError);
      expect(short.error).toMatchObject({ reason: 'max-filter-output-bytes' });
    });

    it.each([-1, 0.5, '8', null, Number.MAX_SAFE_INTEGER + 1])(
      'refuses the option maxFilterOutputBytes %j from the call, before it resolves the stream',
      value => {
        const document = load();
        const reference = addImage(document, gray(1, 1), Uint8Array.of(1));
        // Object 3 is a page, which the call would refuse as not-a-stream once it resolved it.
        for (const target of [reference, pdfReference(3, 0)]) {
          // @ts-expect-error -- a caller without type checking can pass any value.
          const open = () => document.imageRows(target, { maxFilterOutputBytes: value });
          expect(open).toThrow(InvalidArgumentError);
          expect(open).toThrow(expect.objectContaining({ reason: 'invalid-limit' }));
        }
      },
    );
  });

  describe('warnings', () => {
    const rows = sampleRows(6, 4, 31);
    // 1,024 rows of 64 bytes with a PNG predictor, whose 65,536 samples end exactly at the end of the predictor's one chunk.
    const alignedRows = sampleRows(64, 1024, 113);

    it.each<readonly [string, Entries, ReadonlyArray<Uint8Array>, Uint8Array, ReadonlyArray<string>]>([
      ['a FlateDecode stream whose Adler-32 is wrong', flate(), rows, damagedLast(deflateZlib(concat(rows))), ['flate-checksum-mismatch']],
      ['a FlateDecode stream without its Adler-32', flate(), rows, deflateZlib(concat(rows)).subarray(0, -4), ['flate-truncated-trailer']],
      ['bytes after a FlateDecode stream', flate(), rows, concat([deflateZlib(concat(rows)), Uint8Array.of(0x6a, 0x75, 0x6e, 0x6b)]), ['flate-trailing-data']],
      [
        'ASCIIHexDecode then a FlateDecode stream whose Adler-32 is wrong',
        { Filter: pdfArray([pdfName('ASCIIHexDecode'), pdfName('FlateDecode')]) },
        rows,
        new TextEncoder().encode(`${damagedLast(deflateZlib(concat(rows))).toHex()}>`),
        ['flate-checksum-mismatch'],
      ],
      [
        'a FlateDecode stream with a PNG predictor whose rows end on a 64 KiB boundary and whose Adler-32 is wrong',
        flate({ Predictor: pdfInteger(15), Columns: pdfInteger(64) }),
        alignedRows,
        damagedLast(deflateZlib(pngEncode(alignedRows, 1, row => row % 5))),
        ['flate-checksum-mismatch'],
      ],
      ['an intact FlateDecode stream', flate(), rows, deflateZlib(concat(rows)), []],
    ])('reports to onWarning, after the last row, what decodeStream warns of %s', (_name, entries, expected, data, codes) => {
      const document = load();
      const first = expected[0] ?? new Uint8Array();
      const reference = addImage(document, { ...gray(first.length, expected.length), ...entries }, data);
      const { warnings } = document.decodeStream(reference);
      expect(warnings.map(({ code }) => code)).toStrictEqual(codes);
      expect(readWarnings(document, reference)).toStrictEqual({ rows: expected, error: undefined, warnings });
    });

    it('reports nothing to a read that stops at the last row, though the FlateDecode stage ended before it', () => {
      const document = load();
      // 64 rows of 64 bytes with a PNG predictor, whose stage yields its one partial chunk, holding every row, only once the FlateDecode stage has read its trailer.
      const predicted = alignedRows.slice(0, 64);
      const reference = addImage(
        document,
        { ...gray(64, 64), ...flate({ Predictor: pdfInteger(15), Columns: pdfInteger(64) }) },
        damagedLast(deflateZlib(pngEncode(predicted, 1, row => row % 5))),
      );
      const warnings: Array<LoadWarning> = [];
      const generator = document.imageRows(reference, {
        onWarning: warning => {
          warnings.push(warning);
        },
      });
      const read = Array.from({ length: 64 }, () => {
        const step = generator.next();
        return step.done === true ? undefined : step.value;
      });
      generator.return(undefined);
      expect({ read, warnings }).toStrictEqual({ read: predicted, warnings: [] });
    });

    // A DeviceGray image of 256 by 256 samples behind FlateDecode then ASCIIHexDecode, whose inflated data is the 131,072 hexadecimal digits of the samples, two chunks of 65,536 bytes, so that the last row ends where the ASCIIHexDecode stage's first chunk does, then `pad` spaces, which ASCIIHexDecode ignores (ISO 32000-1:2008, 7.4.2), and the EOD marker, with a wrong Adler-32.
    const alignedSamples = sampleRows(256, 256, 127);
    const paddedChain = (pad: number): Uint8Array<ArrayBuffer> =>
      damagedLast(deflateZlib(new TextEncoder().encode(`${concat(alignedSamples).toHex()}${' '.repeat(pad)}>`)));
    const paddedEntries = { ...gray(256, 256), Filter: pdfArray([pdfName('FlateDecode'), pdfName('ASCIIHexDecode')]) };

    // The rows, error and warnings of a read of every row of that image, and what the read charges once the call has opened it.
    const paddedRead = (pad: number) => {
      const document = load();
      const encoded = paddedChain(pad);
      const reference = addImage(document, paddedEntries, encoded);
      const objects = internalObjects(document);
      const warnings: Array<string> = [];
      const open = withDocumentOperation(document, () =>
        openImageRows(
          objects,
          reference,
          Number.MAX_SAFE_INTEGER,
          readImageRowsOptions({
            onWarning: (warning: LoadWarning) => {
              warnings.push(warning.code);
            },
          }),
        ),
      );
      let read: ReturnType<typeof rowsUntilError> = { rows: [], error: undefined };
      const charged = chargeOf(() => {
        read = rowsUntilError(open());
      });
      return { ...read, warnings, past: charged - encoded.length };
    };

    // Up to the last row, the read decodes two chunks of inflated digits and one chunk of samples, 196,608 bytes.
    it('reaches the trailer when the step past the last row decodes 65,536 bytes, and reports nothing when it would decode one more', () => {
      // The third inflated chunk holds 65,535 spaces and the EOD marker, after which the FlateDecode stage reads its trailer.
      expect(paddedRead(65_535)).toStrictEqual({ rows: alignedSamples, error: undefined, warnings: ['flate-checksum-mismatch'], past: 196_608 + 65_536 });
      // The EOD marker lies in a fourth inflated chunk of one byte, which the step decodes and is not charged for.
      expect(paddedRead(65_536)).toStrictEqual({ rows: alignedSamples, error: undefined, warnings: [], past: 196_608 + 65_536 });
    });

    it('decodes at most 65,536 bytes past a last row that ends on a chunk boundary before a MiB of spaces', () => {
      expect(paddedRead(1_048_576)).toStrictEqual({ rows: alignedSamples, error: undefined, warnings: [], past: 196_608 + 65_536 });
    });

    // A DeviceGray image of 100 by 10 samples behind FlateDecode then ASCIIHexDecode, whose inflated data is the 2,000 hexadecimal digits of the samples and the EOD marker, which ends the ASCIIHexDecode filter in the first inflated chunk, then `after` spaces, with a wrong Adler-32.
    const endedSamples = sampleRows(100, 10, 131);
    const endedFirst = (after: number) => {
      const document = load();
      const reference = addImage(
        document,
        { ...gray(100, 10), Filter: pdfArray([pdfName('FlateDecode'), pdfName('ASCIIHexDecode')]) },
        damagedLast(deflateZlib(new TextEncoder().encode(`${concat(endedSamples).toHex()}>${' '.repeat(after)}`))),
      );
      return { ...readWarnings(document, reference), codes: document.decodeStream(reference).warnings.map(({ code }) => code) };
    };

    it('reports the warnings of a FlateDecode filter that a later filter ended before when the step reads its output on within 65,536 bytes, and none past them', () => {
      // The step reads the second inflated chunk of 65,536 bytes, which ends the output, and with one space more a third of one byte, which the bound refuses.
      const within = endedFirst(131_072 - 2001);
      const past = endedFirst(131_072 - 2000);
      expect({ rows: within.rows, error: within.error, warnings: within.warnings.map(({ code }) => code) }).toStrictEqual({
        rows: endedSamples,
        error: undefined,
        warnings: ['flate-checksum-mismatch'],
      });
      expect(within.codes).toStrictEqual(['flate-checksum-mismatch']);
      expect({ rows: past.rows, error: past.error, warnings: past.warnings }).toStrictEqual({ rows: endedSamples, error: undefined, warnings: [] });
    });

    // A DeviceGray image of 6 by 4 samples behind ASCIIHexDecode, FlateDecode and ASCIIHexDecode, whose middle filter outputs the hexadecimal digits of the samples with no EOD marker, so that the last filter ends at the end of that output, and has a wrong Adler-32 and a byte after it, so that it ends before the last row, with the first filter's data, `tail`, after its trailer.
    const middleSamples = sampleRows(6, 4, 137);
    const middleEnded = (tail: string) => {
      const document = load();
      const zlib = concat([damagedLast(deflateZlib(new TextEncoder().encode(concat(middleSamples).toHex()))), Uint8Array.of(0)]);
      const reference = addImage(
        document,
        { ...gray(6, 4), Filter: pdfArray([pdfName('ASCIIHexDecode'), pdfName('FlateDecode'), pdfName('ASCIIHexDecode')]) },
        new TextEncoder().encode(`${zlib.toHex()}${tail}`),
      );
      return { document, reference };
    };

    it("reports the warnings of a middle FlateDecode filter that ended before the last row once the step reads on the first filter's output to its end, and none when that output fails after the trailer", () => {
      const intact = middleEnded('>');
      const { warnings } = intact.document.decodeStream(intact.reference);
      expect(warnings.map(({ code }) => code)).toStrictEqual(['flate-checksum-mismatch', 'flate-trailing-data']);
      expect(readWarnings(intact.document, intact.reference)).toStrictEqual({ rows: middleSamples, error: undefined, warnings });
      const damaged = middleEnded('G>');
      expect(readWarnings(damaged.document, damaged.reference)).toStrictEqual({ rows: middleSamples, error: undefined, warnings: [] });
    });

    // A DeviceGray image of 6 by 4 samples behind `filters`, whose data `encode` gives from the digits of the samples, and the warnings decodeStream and the read with onWarning give for it.
    const chainWarnings = (filters: ReadonlyArray<string>, encode: (digits: Uint8Array) => Uint8Array) => {
      const document = load();
      const reference = addImage(
        document,
        { ...gray(6, 4), Filter: pdfArray(filters.map(name => pdfName(name))) },
        encode(new TextEncoder().encode(concat(middleSamples).toHex())),
      );
      return { decoded: document.decodeStream(reference).warnings, read: readWarnings(document, reference) };
    };

    it.each<readonly [string, ReadonlyArray<string>, (digits: Uint8Array) => Uint8Array, ReadonlyArray<string>]>([
      [
        'a FlateDecode filter whose input ends at its Adler-32, after one the step reads on',
        ['ASCIIHexDecode', 'FlateDecode', 'FlateDecode', 'ASCIIHexDecode'],
        digits => hexOf(trailedZlib(damagedLast(deflateZlib(digits))), '>'),
        ['flate-checksum-mismatch', 'flate-trailing-data', 'flate-checksum-mismatch'],
      ],
      [
        'two FlateDecode filters that both ended before the last row, read on from the later',
        ['ASCIIHexDecode', 'FlateDecode', 'ASCIIHexDecode', 'FlateDecode', 'ASCIIHexDecode'],
        digits => hexOf(trailedZlib(hexOf(trailedZlib(digits, 10)), 10), '>'),
        ['flate-checksum-mismatch', 'flate-trailing-data', 'flate-checksum-mismatch', 'flate-trailing-data'],
      ],
    ])('reports in chain order, as decodeStream does, the warnings of %s', (_name, filters, encode, codes) => {
      const { decoded, read } = chainWarnings(filters, encode);
      expect(decoded.map(({ code }) => code)).toStrictEqual(codes);
      expect(read).toStrictEqual({ rows: middleSamples, error: undefined, warnings: decoded });
    });

    it('reports in chain order, as decodeStream does, the warnings of two FlateDecode filters that the step reads on the output of, the first of them ending only as the second is read on', () => {
      const document = load();
      // ASCIIHexDecode, FlateDecode, FlateDecode and ASCIIHexDecode: the last filter reads the digits of the samples to the end of the third filter's output, which has a wrong Adler-32 and a byte after it and is followed in the second filter's output by 100 spaces; the second filter's data has a wrong Adler-32 and a byte after it too.
      const third = concat([damagedLast(deflateZlib(new TextEncoder().encode(concat(middleSamples).toHex()))), Uint8Array.of(0)]);
      const second = concat([damagedLast(deflateZlib(concat([third, new TextEncoder().encode(' '.repeat(100))]))), Uint8Array.of(0)]);
      const reference = addImage(
        document,
        { ...gray(6, 4), Filter: pdfArray([pdfName('ASCIIHexDecode'), pdfName('FlateDecode'), pdfName('FlateDecode'), pdfName('ASCIIHexDecode')]) },
        new TextEncoder().encode(`${second.toHex()}>`),
      );
      const { warnings } = document.decodeStream(reference);
      expect(warnings.map(({ code }) => code)).toStrictEqual([
        'flate-checksum-mismatch',
        'flate-trailing-data',
        'flate-checksum-mismatch',
        'flate-trailing-data',
      ]);
      expect(readWarnings(document, reference)).toStrictEqual({ rows: middleSamples, error: undefined, warnings });
    });

    it.each<readonly [string, number, number, number]>([
      ['256 rows of 256 bytes and 1 byte more, whose last row ends where the first chunk does', 256, 256, 1],
      ['600 rows of 100 bytes and 10,000 bytes more, which run into a second chunk', 100, 600, 10_000],
    ])('reports to onWarning a wrong Adler-32 of a FlateDecode stream whose data holds %s', (_name, width, height, extra) => {
      const document = load();
      const expected = sampleRows(width, height, 137);
      const reference = addImage(
        document,
        { ...gray(width, height), ...flate() },
        damagedLast(deflateZlib(concat([...expected, Uint8Array.from({ length: extra }, (_, index) => index % 251)]))),
      );
      const { warnings } = document.decodeStream(reference);
      expect(warnings.map(({ code }) => code)).toStrictEqual(['flate-checksum-mismatch']);
      expect(readWarnings(document, reference)).toStrictEqual({ rows: expected, error: undefined, warnings });
    });

    it('takes no step past the last row of an image with no FlateDecode filter', () => {
      const document = load();
      const tallRows = sampleRows(100, 2000, 139);
      const encoded = new TextEncoder().encode(`${concat(tallRows).toHex()}>`);
      const reference = addImage(document, { ...gray(100, 1), Filter: pdfName('ASCIIHexDecode') }, encoded);
      const objects = internalObjects(document);
      const read = (options: ImageRowsOptions) => {
        const open = withDocumentOperation(document, () => openImageRows(objects, reference, Number.MAX_SAFE_INTEGER, readImageRowsOptions(options)));
        return chargeOf(() => {
          expect(Array.from(open())).toStrictEqual([tallRows[0]]);
        });
      };
      // The row lies in the ASCIIHexDecode stage's first chunk of 65,536 bytes.
      expect({ without: read({}), with: read({ onWarning: () => undefined }) }).toStrictEqual({
        without: encoded.length + 65_536,
        with: encoded.length + 65_536,
      });
    });

    // A document read in pages of 4,096 bytes whose object 4 is a DeviceGray image of 100 by 600 samples behind FlateDecode, whose stored blocks hold the 60,000 bytes of `pagedRows`, which end in the stage's first chunk of 65,536 bytes, and 20,000 bytes more with a wrong Adler-32, so that the step past the last row reads pages that no row needed.
    const pagedRows = sampleRows(100, 600, 149);
    const pagedImage = buildPdf([
      {
        xref: 'classic',
        trailer: '/Root 1 0 R',
        objects: [
          { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
          { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
          { number: 3, body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 10 10]>>' },
          {
            number: 4,
            body: streamBody(
              '/Type/XObject/Subtype/Image/Width 100/Height 600/ColorSpace/DeviceGray/BitsPerComponent 8/Filter/FlateDecode',
              latin1Text(damagedLast(storedBlocksZlib(concat([...pagedRows, ...sampleRows(100, 200, 151)])))),
            ),
          },
        ],
      },
    ]).bytes;
    const PAGING = { sourcePageBytes: 4096, sourceCacheBytes: 8192 } as const;

    // A RandomAccessSource over the document that calls `onRead` before each read.
    const pagedSource = (onRead: () => void) => ({
      byteLength: pagedImage.length,
      read(offset: number, target: Uint8Array): number {
        onRead();
        target.set(pagedImage.subarray(offset, offset + target.length));
        return target.length;
      },
    });

    it('throws a failure of the source that the step past the last row meets, after every row', () => {
      const state = { failing: false };
      const document = loadDocument(
        pagedSource(() => {
          if (state.failing) {
            throw new Error('the source is gone');
          }
        }),
        PAGING,
      );
      const {
        rows: read,
        error,
        warnings,
      } = readCallingAfterRows(document, pdfReference(4, 0), 600, () => {
        state.failing = true;
      });
      expect({ read, warnings }).toStrictEqual({ read: pagedRows, warnings: [] });
      expect(error).toBeInstanceOf(ResourceLimitError);
      expect(error).toMatchObject({ reason: 'source-read-failed' });
    });

    it('ends without error and without warnings when a shouldStop stop meets the step past the last row', () => {
      expect(
        loadDocument(pagedImage)
          .decodeStream(pdfReference(4, 0))
          .warnings.map(({ code }) => code),
      ).toStrictEqual(['flate-checksum-mismatch']);
      // Armed once every row is read, so that the step's first read of the source passes and the ask before its second stops.
      const state = { armed: false, stop: false };
      const document = loadDocument(
        pagedSource(() => {
          state.stop ||= state.armed;
        }),
        PAGING,
      );
      const budget = createBudget([document], { shouldStop: () => state.stop });
      const read = budget.run(() =>
        readCallingAfterRows(document, pdfReference(4, 0), 600, () => {
          state.armed = true;
        }),
      );
      expect({ read, stop: state.stop }).toStrictEqual({ read: { rows: pagedRows, error: undefined, warnings: [] }, stop: true });
    });

    it.each<readonly [string, Entries, Uint8Array]>([
      [
        'a deflate stream cut after the last row, inside its final block',
        flate(),
        storedZlib(concat([...rows, Uint8Array.of(1, 2, 3, 4, 5, 6)])).subarray(0, STORED_HEADER + 26),
      ],
      [
        'a damaged predictor row after the last row',
        flate({ Predictor: pdfInteger(12), Columns: pdfInteger(6) }),
        // A fifth row tagged 7, which no PNG filter type is.
        deflateZlib(concat([pngEncode(rows, 1, () => 1), Uint8Array.of(7, 0, 0, 0, 0, 0, 0)])),
      ],
    ])('ends without error and without warnings when the step past the last row meets %s', (_name, entries, data) => {
      const document = load();
      const reference = addImage(document, { ...gray(6, 4), ...entries }, data);
      expect(() => document.decodeStream(reference)).toThrow(ParseError);
      expect(readWarnings(document, reference)).toStrictEqual({ rows, error: undefined, warnings: [] });
    });

    it('reads on past the last row only with onWarning', () => {
      const document = load();
      const encoded = deflateZlib(concat(sampleRows(1000, 200, 47)));
      const reference = addImage(document, { ...gray(100, 1), ...flate() }, encoded);
      const objects = internalObjects(document);
      const read = (options: ImageRowsOptions) => {
        const open = withDocumentOperation(document, () => openImageRows(objects, reference, Number.MAX_SAFE_INTEGER, readImageRowsOptions(options)));
        return chargeOf(() => {
          expect(Array.from(open())).toHaveLength(1);
        });
      };
      // The step inflates a second chunk of 65,536 bytes and is refused the third.
      expect({ without: read({}), with: read({ onWarning: () => undefined }) }).toStrictEqual({
        without: encoded.length + 65_536,
        with: encoded.length + 131_072,
      });
    });

    it('ends without error when the step past the last row meets maxProcessedBytes', () => {
      const document = load();
      const tallRows = sampleRows(100, 2000, 131);
      const encoded = deflateZlib(concat(tallRows));
      const reference = addImage(document, { ...gray(100, 1), ...flate() }, encoded);
      const call = chargeOf(() => {
        document.imageRows(reference);
      });
      // The row's chunk is charged within the limit, and the step's first chunk passes it.
      expect(readWarnings(document, reference, { maxProcessedBytes: call + encoded.length + 65_536 })).toStrictEqual({
        rows: [tallRows[0]],
        error: undefined,
        warnings: [],
      });
    });

    it('ends the read with the error onWarning throws, after every row', () => {
      const document = load();
      const reference = addImage(document, { ...gray(6, 4), ...flate() }, damagedLast(deflateZlib(concat(rows))));
      const thrown = new Error('stop here');
      const generator = document.imageRows(reference, {
        onWarning: () => {
          throw thrown;
        },
      });
      expect(rowsUntilError(generator)).toStrictEqual({ rows, error: thrown });
      expect(generator.next()).toStrictEqual({ done: true, value: undefined });
    });

    it.each([1, 'onWarning', null, {}])('refuses the option onWarning %j from the call, before it resolves the stream', value => {
      const document = load();
      const reference = addImage(document, gray(1, 1), Uint8Array.of(1));
      // Object 3 is a page, which the call would refuse as not-a-stream once it resolved it.
      for (const target of [reference, pdfReference(3, 0)]) {
        // @ts-expect-error -- a caller without type checking can pass any value.
        const open = () => document.imageRows(target, { onWarning: value });
        expect(open).toThrow(InvalidArgumentError);
        expect(open).toThrow(expect.objectContaining({ reason: 'stream-options' }));
      }
    });
  });

  describe('64 KiB chunks', () => {
    // A FlateDecode image of `width` by `height` samples of `components` components and `bits` bits, with no predictor, PNG Predictor 15 whose rows cycle through the five filter types, or TIFF Predictor 2 (ISO 32000-1:2008, 7.4.4.4). The read decodes the inflated data and the predictor's output in chunks of 65,536 bytes; a PNG row is led by its tag in the inflated data only. A row whose samples end inside a byte has the bits after them cleared, since a reader ignores them (ISO 32000-1:2008, 8.9.3).
    it.each<readonly [string, number, number, number, number, 'none' | 'png' | 'tiff']>([
      ['256 rows of 256 bytes with no DecodeParms, which end at the end of the one chunk', 256, 256, 1, 8, 'none'],
      ['65,537 rows of 1 byte with no DecodeParms, the last alone in a second chunk', 1, 65_537, 1, 8, 'none'],
      ['a row of 65,537 bytes with no DecodeParms, cut across two chunks', 65_537, 1, 1, 8, 'none'],
      ['3 rows of 43,691 bytes with no DecodeParms, whose last byte alone is in a third chunk', 43_691, 3, 1, 8, 'none'],
      ['300 rows of 256 bytes of 1-bit samples with no DecodeParms, the last sample of each padded', 2047, 300, 1, 1, 'none'],
      ['600 rows of 256 bytes of 4-bit samples with no DecodeParms, the last sample of each padded', 511, 600, 1, 4, 'none'],
      ['256 PNG rows of 255 bytes, which with their tags end at the end of the one inflated chunk', 255, 256, 1, 8, 'png'],
      ['256 PNG rows of 256 bytes, which end at the end of the one chunk of predictor output', 256, 256, 1, 8, 'png'],
      ['3 PNG rows of 43,691 bytes, whose last byte alone is in a third chunk of predictor output', 43_691, 3, 1, 8, 'png'],
      ['3 PNG rows of 43,690 bytes, which with their tags end one byte into a third inflated chunk', 43_690, 3, 1, 8, 'png'],
      ['3 PNG rows of 70,000 bytes, each longer than a chunk', 70_000, 3, 1, 8, 'png'],
      ['300 PNG rows of 900 RGB bytes over 5 chunks', 300, 300, 3, 8, 'png'],
      ['100 PNG rows of 1,530 bytes of 16-bit RGB samples', 255, 100, 3, 16, 'png'],
      ['300 PNG rows of 256 bytes of 1-bit samples', 2047, 300, 1, 1, 'png'],
      ['600 PNG rows of 256 bytes of 4-bit samples', 511, 600, 1, 4, 'png'],
      ['256 TIFF rows of 256 bytes, which end at the end of the one chunk', 256, 256, 1, 8, 'tiff'],
      ['3 TIFF rows of 43,691 bytes, whose last byte alone is in a third chunk', 43_691, 3, 1, 8, 'tiff'],
      ['3 TIFF rows of 90,000 RGB bytes, each longer than a chunk', 30_000, 3, 3, 8, 'tiff'],
      ['40 TIFF rows of 4,004 CMYK bytes over 3 chunks', 1001, 40, 4, 8, 'tiff'],
      ['100 TIFF rows of 1,530 bytes of 16-bit RGB samples', 255, 100, 3, 16, 'tiff'],
      ['300 TIFF rows of 256 bytes of 1-bit samples', 2047, 300, 1, 1, 'tiff'],
      ['600 TIFF rows of 256 bytes of 4-bit samples', 511, 600, 1, 4, 'tiff'],
    ])('reads %s', (_name, width, height, components, bits, predictor) => {
      const document = load();
      const used = width * components * bits;
      const rows = sampleRows(Math.ceil(used / 8), height, width).map(row => {
        if (used % 8 !== 0) {
          row[row.length - 1] = (row.at(-1) ?? 0) & (0xff << (8 - (used % 8)));
        }
        return row;
      });
      const parameters = { Colors: pdfInteger(components), BitsPerComponent: pdfInteger(bits), Columns: pdfInteger(width) };
      const encoded = {
        none: () => concat(rows),
        png: () => pngEncode(rows, Math.ceil((components * bits) / 8), row => row % 5),
        tiff: () => tiffEncode(rows, components, width, bits),
      }[predictor]();
      const reference = addImage(
        document,
        {
          ...gray(width, height, bits),
          ColorSpace: pdfName(deviceSpace(components)),
          ...(predictor === 'none' ? flate() : flate({ Predictor: pdfInteger(predictor === 'png' ? 15 : 2), ...parameters })),
        },
        deflateZlib(encoded),
      );
      expect(readRows(document, reference)).toStrictEqual(rows);
    });
  });

  describe('indirect read observer', () => {
    const observedRows = sampleRows(6, 3, 43);
    // A DeviceRGB-sized image of 2 by 3 samples whose every dictionary entry the call follows is indirect, numbered against the order the call follows them: F, Filter and its second item, DecodeParms, whose two items name one dictionary of an indirect Predictor 1 and Columns that both FlateDecode filters read, Width, Height, ImageMask, BitsPerComponent, and ColorSpace, an ICCBased array whose profile has an indirect N and an indirect Range with an indirect item, which counting its components does not read.
    const observedImage = (options?: LoadOptions): LoadedDocument =>
      loadDocument(
        buildPdf([
          {
            xref: 'classic',
            trailer: '/Root 1 0 R',
            objects: [
              { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
              { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
              { number: 3, body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 10 10]>>' },
              {
                number: 4,
                body: streamBody(
                  '/Type/XObject/Subtype/Image/F 20 0 R/Filter 19 0 R/DecodeParms 18 0 R/Width 17 0 R/Height 16 0 R/ImageMask 15 0 R/BitsPerComponent 14 0 R/ColorSpace 13 0 R',
                  latin1Text(deflateZlib(deflateZlib(concat(observedRows)))),
                ),
              },
              { number: 5, body: '1' },
              { number: 6, body: '[0 1 0 5 0 R 0 1]' },
              { number: 7, body: '3' },
              { number: 8, body: streamBody('/N 7 0 R/Range 6 0 R', '') },
              { number: 9, body: '6' },
              { number: 10, body: '1' },
              { number: 11, body: '<</Predictor 10 0 R/Columns 9 0 R>>' },
              { number: 12, body: '/Fl' },
              { number: 13, body: '[/ICCBased 8 0 R]' },
              { number: 14, body: '8' },
              { number: 15, body: 'false' },
              { number: 16, body: '3' },
              { number: 17, body: '2' },
              { number: 18, body: '[11 0 R 11 0 R]' },
              { number: 19, body: '[/FlateDecode 12 0 R]' },
              { number: 20, body: 'null' },
            ],
          },
        ]).bytes,
        options,
      );
    const image = pdfReference(4, 0);
    const follows = [20, 19, 12, 18, 11, 11, 17, 16, 15, 14, 13, 8, 7, 10, 9, 10, 9];

    it('reports each follow of the call in order, repeats and cache hits included, and none while the rows are read', () => {
      const document = observedImage();
      const [numbers, rows] = observe(onIndirectRead => document.imageRows(image, { onIndirectRead }));
      const reported = [...numbers];
      expect([reported, [...rows], numbers]).toStrictEqual([follows, observedRows, follows]);
      expect(observe(onIndirectRead => readRows(document, image, { onIndirectRead }))).toStrictEqual([follows, observedRows]);
      // decodeStream follows the same references of the stream and its filters, in the same order.
      expect(observe(onIndirectRead => document.decodeStream(image, { onIndirectRead }).data)).toStrictEqual([
        [20, 19, 12, 18, 11, 11, 10, 9, 10, 9],
        concat(observedRows),
      ]);
    });

    it('follows no ColorSpace of an image mask', () => {
      const document = load();
      const mask = document.object({ kind: 'boolean', value: true });
      const space = document.object(pdfName('DeviceGray'));
      const reference = addImage(document, { Width: pdfInteger(8), Height: pdfInteger(2), ImageMask: mask, ColorSpace: space }, Uint8Array.of(0x0f, 0xf0));
      expect(observe(onIndirectRead => readRows(document, reference, { onIndirectRead }))).toStrictEqual([
        [mask.objectNumber],
        [Uint8Array.of(0x0f), Uint8Array.of(0xf0)],
      ]);
    });

    it('passes a copy of each reference and a read of the object the call resolves', () => {
      const document = observedImage();
      const read: Array<unknown> = [];
      const rows = readRows(document, image, {
        onIndirectRead: (followed, object) => {
          read.push(object());
          expect(object()).toBe(read.at(-1));
          // A change to the copy reaches neither this read nor the image's dictionary.
          Object.assign(followed, { objectNumber: 2 });
        },
      });
      expect([rows, read]).toStrictEqual([observedRows, follows.map(number => document.get(pdfReference(number, 0)))]);
      expect(observe(onIndirectRead => readRows(document, image, { onIndirectRead }))).toStrictEqual([follows, observedRows]);
    });

    it('reads the rows under a cap equal to the follows and throws the observer’s error from the call at one past it', () => {
      const refusal = new Error('too many objects');
      const capped = (cap: number) => () => {
        let calls = 0;
        return observedImage().imageRows(image, {
          onIndirectRead: () => {
            calls += 1;
            if (calls > cap) {
              throw refusal;
            }
          },
        });
      };
      expect([...capped(follows.length)()]).toStrictEqual(observedRows);
      const refused = outcome(capped(follows.length - 1));
      expect('error' in refused ? refused.error : refused).toBe(refusal);
    });

    // With no parsed object kept, each object the read resolves again is parsed and charged again.
    it.each<readonly [string, LoadOptions]>([
      ['', {}],
      [', with no parsed object kept', { parsedObjectCacheBytes: 0 }],
    ])('charges a budget the same with an observer that reads, one that does not, and none%s', (_, loadOptions) => {
      const spent = (options: ImageRowsOptions): number => {
        const document = observedImage(loadOptions);
        const budget = createBudget([document]);
        expect(budget.run(() => readRows(document, image, options))).toStrictEqual(observedRows);
        return budget.processedBytes.spent;
      };
      const without = spent({});
      expect(without).toBeGreaterThan(concat(observedRows).length);
      expect([spent({ onIndirectRead: (_, object) => void object() }), spent({ onIndirectRead: () => undefined })]).toStrictEqual([without, without]);
    });

    it.each([17, 'hook', {}, null])('refuses %o as the observer', value => {
      const document = observedImage();
      const options = Object.defineProperty({} satisfies ImageRowsOptions, 'onIndirectRead', { value });
      expect(() => document.imageRows(image, options)).toThrow(InvalidArgumentError);
      expect(() => document.imageRows(image, options)).toThrow(expect.objectContaining({ reason: 'stream-options' }));
    });

    it.each<readonly [string, () => object]>([
      [
        'an async function',
        async () => {
          await Promise.resolve();
        },
      ],
      [
        'a generator function',
        function* () {
          yield 1;
        },
      ],
    ])('refuses %s as the observer at the first follow', (_, deferredResult) => {
      const document = observedImage();
      const numbers: Array<number> = [];
      // Set as a property, since the declared type takes no result.
      const options = Object.defineProperty({} satisfies ImageRowsOptions, 'onIndirectRead', {
        value: (followed: Readonly<PdfReference>) => {
          numbers.push(followed.objectNumber);
          return deferredResult();
        },
      });
      const result = outcome(() => document.imageRows(image, options));
      const error = 'error' in result ? result.error : result;
      expect(error).toBeInstanceOf(InvalidArgumentError);
      expect(error).toStrictEqual(expect.objectContaining({ reason: 'read-observer-callback' }));
      expect(numbers).toStrictEqual([20]);
    });
  });

  describe('properties', () => {
    it('yields the rows a cut leaves whole and then throws image-truncated at the length decoded, or reads every row where the cut falls after them, for every cut of FlateDecode, FlateDecode with a PNG predictor and RunLengthDecode data', async () => {
      const document = load();
      await fc.assert(
        fc.property(
          fc.integer({ min: 1, max: 7 }),
          fc.integer({ min: 1, max: 5 }),
          fc.constantFrom('stored', 'fixed', 'png', 'runs'),
          fc.integer({ min: 1, max: 9 }),
          fc.nat(99),
          (size, height, kind, run, seed) => {
            const rows = sampleRows(size, height, seed);
            const data = concat(rows);
            const { entries, encoded, decodedAt } = cutFixture(kind, rows, data, run);
            for (let cut = 0; cut <= encoded.length; cut++) {
              const reference = addImage(document, { ...gray(size, height), ...entries }, encoded.subarray(0, cut));
              const decoded = decodedAt(cut);
              const { rows: read, error } = readUntilError(document, reference);
              expect({ cut, rows: read, error: error instanceof ParseError ? { reason: error.reason, offset: error.offset } : error }).toStrictEqual(
                decoded >= data.length
                  ? { cut, rows, error: undefined }
                  : { cut, rows: rows.slice(0, Math.floor(decoded / size)), error: { reason: 'image-truncated', offset: decoded } },
              );
            }
          },
        ),
      );
    });

    it('reads the rows decodeStream gives for images past 64 KiB, whatever the offset of a 64 KiB chunk boundary in a row and the input spans', async () => {
      const document = load();
      await fc.assert(
        fc.property(fc.integer({ min: 1, max: 2100 }), fc.constantFrom(1, 3, 4), fc.nat(4), cutPositions, (width, components, firstTag, cuts) => {
          const size = width * components;
          const height = Math.ceil(70_000 / size);
          const rows = sampleRows(size, height, width);
          const encoded = deflateZlib(pngEncode(rows, components, row => (row + firstTag) % 5));
          const reference = addImage(
            document,
            {
              ...gray(width, height),
              ColorSpace: pdfName(deviceSpace(components)),
              ...flate({ Predictor: pdfInteger(15), Colors: pdfInteger(components), Columns: pdfInteger(width) }),
            },
            atCuts(encoded, cuts),
          );
          const read = readRows(document, reference);
          expect(read).toStrictEqual(rows);
          expect(concat(read)).toStrictEqual(document.decodeStream(reference).data);
        }),
        // The read chunks both the inflated data, where each row is led by its tag, and the predictor's output. Rows of 256 bytes, or 64 CMYK samples, end exactly at the first 64 KiB boundary of the predictor's output and one byte before it in the inflated data; rows of 255 bytes, or 85 RGB samples, end exactly at it in the inflated data and one byte before it in the predictor's output.
        {
          examples: [
            [256, 1, 0, [1]],
            [64, 4, 1, [1]],
            [255, 1, 2, [1]],
            [85, 3, 4, [1]],
          ],
        },
      );
    });
  });
});
