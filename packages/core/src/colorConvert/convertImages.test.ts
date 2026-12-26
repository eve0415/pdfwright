import type { LoadedDocument } from '../document/loadDocument.ts';
import type { PdfObject } from '../object/pdfObject.ts';

import { describe, expect, it } from 'vitest';

import fograBytes from '../../../../tests/fixtures/icc/fogra28l.icc?icc-bytes';
import srgbBytes from '../../../../tests/fixtures/icc/sRGB.icm?icc-bytes';
import { createBudget } from '../document/budget.ts';
import { internalsOf } from '../document/documentInternals.ts';
import { loadDocument } from '../document/loadDocument.ts';
import { ParseError } from '../error/parseError.ts';
import { ResourceLimitError } from '../error/resourceLimitError.ts';
import { deflateZlib } from '../flate/deflate.ts';
import { decodeJpeg } from '../jpeg/decodeJpeg.ts';
import { pdfName, pdfReference } from '../object/pdfObject.ts';
import { streamDescriptorBytes } from '../object/streamBytes.ts';
import { currentMeter, withOperation } from '../operation/operation.ts';
import { dht, dqt, segment } from '../testing/jpegFixture.ts';
import { buildPdf, latin1Bytes, latin1Text, streamBody } from '../testing/pdfBuilder.ts';

import { convertToCmyk } from './convertToCmyk.ts';

const WIDTH = 64;
// The length of the saved file of the colour-key test below.
const SAVED_LENGTH = 182_337;

// A page that draws one flat DeviceRGB image of WIDTH by `height` samples, Flate-encoded after the PNG Up predictor when `predicted`, whose dictionary declares `declared` rows, with the length of the image's encoded data.
interface ImageDocument {
  readonly bytes: Uint8Array;
  readonly encoded: number;
}

const imageDocument = (height: number, predicted: boolean, declared = height): ImageDocument => {
  const row = WIDTH * 3;
  const samples = predicted ? new Uint8Array((row + 1) * height).map((_, index) => (index % (row + 1) === 0 ? 2 : 0)) : new Uint8Array(row * height).fill(0x80);
  const data = deflateZlib(samples);
  const parameters = predicted ? `/DecodeParms<</Predictor 12/Colors 3/Columns ${String(WIDTH)}>>` : '';
  const bytes = buildPdf([
    {
      xref: 'classic',
      objects: [
        { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
        { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
        { number: 3, body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 100 100]/Resources<</XObject<</Im 5 0 R>>>>/Contents 4 0 R>>' },
        { number: 4, body: streamBody('', '/Im Do') },
        {
          number: 5,
          body: streamBody(
            `/Type/XObject/Subtype/Image/Width ${String(WIDTH)}/Height ${String(declared)}/BitsPerComponent 8/ColorSpace/DeviceRGB/Filter/FlateDecode${parameters}`,
            latin1Text(data),
          ),
        },
      ],
      trailer: '/Root 1 0 R',
    },
  ]).bytes;
  return { bytes, encoded: data.length };
};

// The bytes one call on `document` charges, read from inside an operation on the same document, which the call joins.
const charged = (document: LoadedDocument, call: () => void): number =>
  withOperation([document], { maxProcessedBytes: Number.MAX_SAFE_INTEGER, maxImageBytes: Number.MAX_SAFE_INTEGER }, () => {
    call();
    return currentMeter().used;
  });

// What converting and then saving a document charges.
const conversionCharges = (bytes: Uint8Array): readonly [number, number] => {
  const document = loadDocument(bytes);
  const conversion = charged(document, () =>
    convertToCmyk(document, { sourceRgbProfile: srgbBytes, outputProfile: fograBytes, outputIntent: { outputConditionIdentifier: 'FOGRA28' } }),
  );
  return [conversion, charged(document, () => document.save())];
};

it('drops the decoded length stated for data it replaces', () => {
  const objects = [
    { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
    { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
    { number: 3, body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 9 9]/Resources<</XObject<</Im 5 0 R/Fm 6 0 R>>>>/Contents 4 0 R>>' },
    { number: 4, body: streamBody('/DL 25', '1 0 0 rg 0 0 1 1 re f /Im Do /Fm Do') },
    { number: 5, body: streamBody('/Type/XObject/Subtype/Image/Width 1/Height 1/BitsPerComponent 8/ColorSpace/DeviceRGB/DL 3', 'abc') },
    { number: 6, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 1 1]/DL 23', '0 1 0 rg 0 0 1 1 re f') },
  ];
  const document = loadDocument(buildPdf([{ xref: 'classic', objects, trailer: '/Root 1 0 R' }]).bytes);
  convertToCmyk(document, { sourceRgbProfile: srgbBytes, outputProfile: fograBytes, outputIntent: { outputConditionIdentifier: 'FOGRA28' } });
  const contents = document.get(pdfReference(3, 0));
  const content = contents.kind === 'dictionary' ? contents.entries.get(pdfName('Contents').bytes) : undefined;
  const written = [content, pdfReference(5, 0), pdfReference(6, 0)].map(reference => {
    const stream = reference?.kind === 'reference' ? document.read(reference, { streamData: 'omit' }) : undefined;
    return stream?.kind === 'stream' ? ['Filter', 'DL'].map(key => stream.dictionary.get(pdfName(key).bytes)) : undefined;
  });
  const flate = [pdfName('FlateDecode'), undefined];
  expect(written).toStrictEqual([flate, flate, flate]);
});

describe('the processed bytes of image conversion', () => {
  // Two images that differ only in height, whose encoded data have lengths of the same number of digits, so that every other charge is equal and the difference is what the image rows charge.
  it.each([
    { kind: 'Flate', predicted: false },
    { kind: 'Flate with the PNG Up predictor', predicted: true },
  ])('charges the encoded data of a $kind image each time its rows are read, and none of the rows the conversion streams', ({ predicted }) => {
    const short = imageDocument(100, predicted);
    const tall = imageDocument(300, predicted);
    expect(String(short.encoded).length).toBe(String(tall.encoded).length);
    const [shortConversion, shortSave] = conversionCharges(short.bytes);
    const [tallConversion, tallSave] = conversionCharges(tall.bytes);
    const encoded = tall.encoded - short.encoded;
    // Conversion reads the rows once, to check them, and so does the save, to measure the converted stream.
    expect([tallConversion - shortConversion, tallSave - shortSave]).toStrictEqual([encoded, encoded]);
  });

  it('reads no more of an image than its dimensions call for, refusing data that inflates past them', () => {
    const document = loadDocument(imageDocument(300, false, 100).bytes);
    expect(() =>
      convertToCmyk(document, { sourceRgbProfile: srgbBytes, outputProfile: fograBytes, outputIntent: { outputConditionIdentifier: 'FOGRA28' } }),
    ).toThrow(expect.objectContaining({ name: 'ValidationError', reason: 'color-space' }));
  });
});

// A page that draws image 5, whose dictionary entries other than its type and data are `entries`, beside `objects`.
const drawing = (entries: string, data: Uint8Array, objects: ReadonlyArray<{ readonly number: number; readonly body: string }> = []): Uint8Array =>
  buildPdf([
    {
      xref: 'classic',
      objects: [
        { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
        { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
        { number: 3, body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 100 100]/Resources<</XObject<</Im 5 0 R>>>>/Contents 4 0 R>>' },
        { number: 4, body: streamBody('', '/Im Do') },
        { number: 5, body: streamBody(`/Type/XObject/Subtype/Image${entries}`, latin1Text(data)) },
        ...objects,
      ],
      trailer: '/Root 1 0 R',
    },
  ]).bytes;

const CONVERSION = { sourceRgbProfile: srgbBytes, outputProfile: fograBytes, outputIntent: { outputConditionIdentifier: 'FOGRA28' } } as const;

const reasonOf = (run: () => void): string => {
  try {
    run();
    return 'done';
  } catch (error: unknown) {
    return error instanceof ResourceLimitError ? `${error.name} ${error.reason}` : error instanceof Error ? error.name : String(error);
  }
};

// A flat 64 by 100 RGB image: 19,200 decoded bytes, which Flate encodes in a few dozen.
const rgb = `/Width ${String(WIDTH)}/Height 100/BitsPerComponent 8/ColorSpace/DeviceRGB/Filter/FlateDecode`;
const declared = WIDTH * 100 * 3;
const flat = deflateZlib(new Uint8Array(declared).fill(0x80));

// How converting the flat image's file ends under a maxImageBytes.
const convertingFlat = (maxImageBytes: number): string => reasonOf(() => convertToCmyk(loadDocument(drawing(rgb, flat), { maxImageBytes }), CONVERSION));

describe('maxImageBytes', () => {
  it('charges an image once at its declared decoded size: conversion passes at that size and is refused one byte below it', () => {
    expect([convertingFlat(declared), convertingFlat(declared - 1)]).toStrictEqual(['done', 'ResourceLimitError max-image-bytes']);
  });

  it('refuses before decoding any row: data that cannot be inflated is refused by the budget below the declared size', () => {
    const broken = latin1Bytes('not Flate data');
    const at = (maxImageBytes: number): string => reasonOf(() => convertToCmyk(loadDocument(drawing(rgb, broken), { maxImageBytes }), CONVERSION));
    expect([at(declared - 1), at(declared)]).toStrictEqual(['ResourceLimitError max-image-bytes', 'ParseError']);
  });

  it('counts a soft mask with Matte as an image of its own', () => {
    // A DeviceGray soft mask of the image's size, whose Matte says the image's samples were preblended with black.
    const mask = {
      number: 6,
      body: streamBody(
        `/Type/XObject/Subtype/Image/Width ${String(WIDTH)}/Height 100/BitsPerComponent 8/ColorSpace/DeviceGray/Matte[0 0 0]`,
        latin1Text(new Uint8Array(WIDTH * 100).fill(0xff)),
      ),
    };
    const both = declared + WIDTH * 100;
    const at = (maxImageBytes: number): string =>
      reasonOf(() => convertToCmyk(loadDocument(drawing(`${rgb}/SMask 6 0 R`, flat, [mask]), { maxImageBytes }), CONVERSION));
    expect([at(both), at(both - 1)]).toStrictEqual(['done', 'ResourceLimitError max-image-bytes']);
  });

  it('charges each operation once however many times it reads the rows, and gives every read of a streamed save its own budget', () => {
    // A colour-key mask that every sample matches, so that saving generates the converted samples and an explicit stencil, two readings of the same rows.
    const document = loadDocument(drawing(`${rgb}/Mask[128 128 128 128 128 128]`, flat), { maxImageBytes: declared });
    convertToCmyk(document, CONVERSION);
    const saved = document.save();
    expect(saved.kind).toBe('streamed');
    const lengths = [saved.toBytes().length, saved.toBytes().length, saved.byteLength];
    expect(lengths).toStrictEqual([SAVED_LENGTH, SAVED_LENGTH, SAVED_LENGTH]);
  });

  it('refuses a small file that declares an enormous image before decoding any of it, at the default', () => {
    // 100,000 by 100,000 RGB samples, 30 GB decoded, declared by a file of a few hundred bytes.
    const enormous = drawing('/Width 100000/Height 100000/BitsPerComponent 8/ColorSpace/DeviceRGB/Filter/FlateDecode', deflateZlib(new Uint8Array(1024)));
    expect(reasonOf(() => convertToCmyk(loadDocument(enormous), CONVERSION))).toBe('ResourceLimitError max-image-bytes');
  });
});

// Two rows of two RGB pixels, every byte different, so that a byte read out of place shows.
const samples = Uint8Array.of(10, 200, 30, 90, 40, 250, 5, 60, 120, 220, 15, 80);
const size = '/Width 2/Height 2/BitsPerComponent 8/ColorSpace/DeviceRGB';
// The converted samples of an image of that size whose other entries are `entries`.
const converted = (entries: string, data: Uint8Array): Uint8Array => {
  const document = loadDocument(drawing(`${size}${entries}`, data));
  convertToCmyk(document, CONVERSION);
  return loadDocument(document.save().toBytes()).decodeStream(pdfReference(5, 0)).data;
};

// Rows of `length` bytes after the PNG Up predictor (tag 2), the first against a row of zeros.
const up = (length: number): Uint8Array =>
  Uint8Array.from(
    Array.from({ length: samples.length / length }, (_, row) => [
      2,
      ...samples.subarray(row * length, (row + 1) * length).map((value, index) => value - (row === 0 ? 0 : (samples[(row - 1) * length + index] ?? 0))),
    ]).flat(),
  );

// ISO 32000-1:2008, 7.4.4.3, Table 8: a predictor's Colors and Columns give its rows, which need not be the image's.
describe('an image whose predictor rows differ in length from its own', () => {
  const chains = [
    { chain: 'Flate', filter: '/FlateDecode', parameters: (columns: string) => columns, encode: (data: Uint8Array) => deflateZlib(data) },
    {
      chain: 'ASCIIHex and Flate',
      filter: '[/ASCIIHexDecode/FlateDecode]',
      parameters: (columns: string) => `[null ${columns}]`,
      encode: (data: Uint8Array) => latin1Bytes(`${deflateZlib(data).toHex()}>`),
    },
  ];

  it.each(chains.flatMap(chain => [3, 12].map(length => ({ ...chain, length }))))(
    'converts the same samples from predictor rows of $length bytes in a $chain chain',
    ({ filter, parameters, encode, length }) => {
      const columns = `<</Predictor 12/Colors 3/Columns ${String(length / 3)}>>`;
      expect(converted(`/Filter${filter}/DecodeParms${parameters(columns)}`, encode(up(length)))).toStrictEqual(converted('', samples));
    },
  );

  // ISO 32000-1:2008, 7.3.8.2, Table 5: DecodeParms holds the parameters of the filters, so without one there is nothing it applies to.
  it('leaves the samples of an unfiltered image as they are whatever predictor its DecodeParms names', () => {
    expect(converted('/DecodeParms<</Predictor 2/Colors 3/Columns 2>>', samples)).toStrictEqual(converted('', samples));
  });

  // TIFF Predictor 2 adds each component to the one a pixel to its left, and starts again at each of its own rows, here twice as long as the image's.
  it('undoes TIFF prediction along the predictor rows rather than the image rows', () => {
    const differences = samples.map((value, index) => value - (index < 3 ? 0 : (samples[index - 3] ?? 0)));
    expect(converted('/Filter/FlateDecode/DecodeParms<</Predictor 2/Colors 3/Columns 4>>', deflateZlib(differences))).toStrictEqual(converted('', samples));
  });

  // The data that decodes is what the dimensions call for: a tag with no byte of a row after it decodes to nothing, and one byte more does not.
  it.each(chains)('accepts a tag after the last predictor row in a $chain chain, and refuses a byte after that tag', ({ filter, parameters, encode }) => {
    const entries = `/Filter${filter}/DecodeParms${parameters('<</Predictor 12/Colors 3/Columns 2>>')}`;
    expect(converted(entries, encode(Uint8Array.of(...up(6), 2)))).toStrictEqual(converted('', samples));
    expect(() => converted(entries, encode(Uint8Array.of(...up(6), 2, 0)))).toThrow(
      expect.objectContaining({ name: 'ValidationError', reason: 'color-space' }),
    );
  });
});

const hexed = (bytes: Uint8Array): Uint8Array => latin1Bytes(`${bytes.toHex()}>`);

describe('an image whose data does not decode to its rows', () => {
  it.each([
    ['holds a byte too few', '/Filter/ASCIIHexDecode', hexed(samples.subarray(1)), 'ValidationError', 'color-space'],
    ['holds a byte too many', '/Filter/ASCIIHexDecode', hexed(Uint8Array.of(...samples, 0)), 'ValidationError', 'color-space'],
    ['holds a character that is no hexadecimal digit', '/Filter/ASCIIHexDecode', latin1Bytes('0g>'), 'ParseError', 'stream-data'],
    ['ends inside a run', '/Filter/RunLengthDecode', Uint8Array.of(11, ...samples.subarray(1)), 'ParseError', 'stream-data'],
    ['ends inside a deflate block', '/Filter/FlateDecode', deflateZlib(samples).subarray(0, 8), 'ParseError', 'stream-data'],
    ['is behind a filter that is not decoded', '/Filter/CCITTFaxDecode', samples, 'UnsupportedFeatureError', 'stream-filter'],
    ['is behind a Crypt filter that needs decryption', '/Filter/Crypt/DecodeParms<</Name/StdCF>>', samples, 'UnsupportedFeatureError', 'crypt-filter'],
    ['has a Filter that is not a name', '/Filter 1', samples, 'ValidationError', 'color-space'],
    ['has DecodeParms of another type', '/Filter/FlateDecode/DecodeParms false', deflateZlib(samples), 'ParseError', 'stream-filter'],
    ['has a Columns that is not an integer', '/Filter/FlateDecode/DecodeParms<</Columns 1.5>>', deflateZlib(samples), 'ParseError', 'stream-filter'],
  ])('is refused when it %s', (_, entries, data, name, reason) => {
    expect(() => converted(entries, data)).toThrow(expect.objectContaining({ name, reason }));
  });

  it('is converted through 32 filters and refused behind 33', () => {
    const through = (filters: number): Uint8Array => {
      let data = samples;
      for (let made = 0; made < filters; made++) {
        data = deflateZlib(data);
      }
      return converted(`/Filter[${'/FlateDecode'.repeat(filters)}]`, data);
    };
    expect(through(32)).toStrictEqual(converted('', samples));
    expect(() => through(33)).toThrow(expect.objectContaining({ name: 'ResourceLimitError', reason: 'render-filter-stages' }));
  });

  // ISO 32000-1:2008, 7.3.8.2, Table 5 sets no limit on the filters of a stream.
  it.each([
    ['needs no conversion', '/DeviceCMYK', '/FlateDecode', []],
    ['is a JPEG kept with its profile', '/DeviceRGB', '/DCTDecode', [{ ref: pdfReference(5, 0), filter: 'DCTDecode', tagged: 'added' }]],
  ])('is left as it is behind any number of filters when it %s', (_, space, last, keptRgbImages) => {
    const filter = `[${'/ASCIIHexDecode'.repeat(33)}${last}]`;
    const document = loadDocument(drawing(`/Width 1/Height 1/BitsPerComponent 8/ColorSpace${space}/Filter${filter}`, latin1Bytes('data')));
    const encoded = () => {
      const image = document.get(pdfReference(5, 0));
      return image.kind === 'stream' && [image.dictionary.get(pdfName('Filter').bytes), image.data];
    };
    const before = encoded();
    expect(convertToCmyk(document, CONVERSION).images).toStrictEqual({ converted: 0, keptRgbImages });
    expect(encoded()).toStrictEqual(before);
  });

  it('is converted from a predictor row of 4 MiB and refused with one a byte longer', () => {
    const predicted = (columns: number): Uint8Array =>
      converted(`/Filter/FlateDecode/DecodeParms<</Predictor 12/Columns ${String(columns)}>>`, deflateZlib(Uint8Array.of(0, ...samples)));
    expect(predicted(4_194_304)).toStrictEqual(converted('', samples));
    expect(() => predicted(4_194_305)).toThrow(expect.objectContaining({ name: 'ResourceLimitError', reason: 'predictor-row-bytes' }));
  });

  // The data holds a byte of that row, which only a predictor that is accepted finds too short.
  it.each([
    ['reads a predictor row as long as an image row of more than 4 MiB', 4_194_306, 'ValidationError', 'color-space'],
    ['refuses a predictor row a byte longer than an image row of more than 4 MiB', 4_194_307, 'ResourceLimitError', 'predictor-row-bytes'],
  ])('%s', (_, columns, name, reason) => {
    const entries = `/Width 1398102/Height 1/BitsPerComponent 8/ColorSpace/DeviceRGB/Filter/FlateDecode/DecodeParms<</Predictor 12/Columns ${String(columns)}>>`;
    const document = loadDocument(drawing(entries, deflateZlib(Uint8Array.of(0, 1))), { maxDecodedBytes: 2 ** 26 });
    expect(() => convertToCmyk(document, CONVERSION)).toThrow(expect.objectContaining({ name, reason }));
  });
});

// The calls that converting makes to shouldStop for an image whose zlib stream begins with `empty` empty stored blocks (RFC 1951, 3.2.4) before the one block that holds its samples.
const asked = (empty: number): number => {
  const encoded = deflateZlib(Uint8Array.of(10, 20, 30));
  const block = [0x00, 0x00, 0x00, 0xff, 0xff];
  const data = Uint8Array.of(...encoded.subarray(0, 2), ...Array.from({ length: empty }, () => block).flat(), ...encoded.subarray(2));
  let calls = 0;
  const document = loadDocument(drawing('/Width 1/Height 1/BitsPerComponent 8/ColorSpace/DeviceRGB/Filter/FlateDecode', data), {
    shouldStop: () => {
      calls++;
      return false;
    },
  });
  calls = 0;
  convertToCmyk(document, CONVERSION);
  return calls;
};

describe('the stop checks of image conversion', () => {
  it('asks after every 256 deflate blocks of an image, which conversion inflates once', () => {
    const base = asked(254);
    expect([asked(255) - base, asked(510) - base, asked(511) - base]).toStrictEqual([1, 1, 2]);
  });
});

// ITU-T T.81 (1992), B.2: one 8 × 8 MCU with three components and one bit each for DC category zero and AC end-of-block, with an ICC profile segment.
const table = (selector: number): Array<number> => dht(selector, [1], [0]);
const UNIT_STEPS = dqt(
  0,
  Array.from({ length: 64 }, () => 1),
);
const jpeg = Uint8Array.of(
  0xff,
  0xd8,
  ...segment(0xe2, [0x49, 0x43, 0x43, 0x5f, 0x50, 0x52, 0x4f, 0x46, 0x49, 0x4c, 0x45, 0, 1, 1, 19, 41, 57]),
  ...UNIT_STEPS,
  ...table(0),
  ...table(0x10),
  ...segment(0xc0, [8, 0, 8, 0, 8, 3, 1, 0x11, 0, 2, 0x11, 0, 3, 0x11, 0]),
  ...segment(0xda, [3, 1, 0, 2, 0, 3, 0, 0, 63, 0]),
  0x03,
  0xff,
  0xd9,
);

// ISO 32000-1:2008, 7.3.10: a reference to an object that does not exist is a reference to null, and 7.3.9 makes an entry whose value is null the same as an absent one.
it('converts an image whose Filter names an object that does not exist as an unfiltered one', () => {
  const entries = '/Width 1/Height 1/BitsPerComponent 8/ColorSpace/DeviceRGB';
  const data = Uint8Array.of(255, 0, 0);
  const samples = (filter: string): Uint8Array => {
    const document = loadDocument(drawing(`${entries}${filter}`, data));
    convertToCmyk(document, CONVERSION);
    return document.decodeStream(pdfReference(5, 0)).data;
  };
  expect(samples('/Filter 99 0 R')).toStrictEqual(samples(''));
});

it('reads, transcodes and retains segmented JPEG data without caching a join', () => {
  const bytes = drawing('/Width 8/Height 8/BitsPerComponent 8/ColorSpace/DeviceRGB/Filter/DCTDecode', jpeg);
  const offset = latin1Text(bytes).indexOf(latin1Text(jpeg));
  const spans = [
    bytes.subarray(0, offset + 1),
    bytes.subarray(offset + 1, offset + 14),
    bytes.subarray(offset + 14, offset + jpeg.length - 2),
    bytes.subarray(offset + jpeg.length - 2),
  ];
  const reference = pdfReference(5, 0);
  for (const mode of ['transcode', 'keep-icc-tagged'] as const) {
    const contiguous = loadDocument(bytes);
    const split = loadDocument(spans);
    const stored = split.encodedStream(reference).data;
    contiguous.encodedStream(reference);
    const store = internalsOf(split)?.objects.store;
    if (store === undefined) {
      throw new Error('expected an object store');
    }
    const check = charged(split, () => {
      const image = decodeJpeg(stored);
      expect([image.width, image.height, image.components, image.iccProfile]).toStrictEqual([8, 8, 3, Uint8Array.of(19, 41, 57)]);
      expect([...image.rows()]).toStrictEqual(Array.from({ length: 8 }, () => new Uint8Array(24).fill(128)));
    });
    expect(check).toBe(0);
    const options = { ...CONVERSION, compressedRgbImages: mode };
    const baseCost = charged(contiguous, () => convertToCmyk(contiguous, options));
    const spanCost = charged(split, () => convertToCmyk(split, options));
    expect(spanCost - baseCost).toBe(mode === 'transcode' ? 0 : streamDescriptorBytes(spans.length));
    const kept = mode === 'keep-icc-tagged';
    expect(kept ? split.encodedStream(reference).data : undefined).toStrictEqual(kept ? stored : undefined);
    expect(
      charged(split, () => {
        expect(store.joinStream(stored)).toStrictEqual(jpeg);
      }),
    ).toBe(jpeg.length);
    expect(split.save().toBytes()).toStrictEqual(contiguous.save().toBytes());
  }
});

// The report's tag, and the colour space that the saved image names with every reference in it resolved: its family, and the length of the profile it refers to.
const keptJpeg = (space: string, resources: string): readonly [string | undefined, ReadonlyArray<unknown>] => {
  const source = buildPdf([
    {
      xref: 'classic',
      objects: [
        { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
        { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
        { number: 3, body: `<</Type/Page/Parent 2 0 R/MediaBox[0 0 100 100]/Resources<</XObject<</Im 5 0 R>>${resources}>>/Contents 4 0 R>>` },
        { number: 4, body: streamBody('', '/Im Do') },
        {
          number: 5,
          body: streamBody(`/Type/XObject/Subtype/Image/Width 8/Height 8/BitsPerComponent 8/ColorSpace ${space}/Filter/DCTDecode`, latin1Text(jpeg)),
        },
        { number: 6, body: '/DeviceRGB' },
      ],
      trailer: '/Root 1 0 R',
    },
  ]).bytes;
  const document = loadDocument(source);
  const [image] = convertToCmyk(document, CONVERSION).images.keptRgbImages;
  const saved = loadDocument(document.save().toBytes());
  const resolved = (value: PdfObject | undefined): PdfObject | undefined => (value?.kind === 'reference' ? resolved(saved.get(value)) : value);
  const stream = saved.get(pdfReference(5, 0));
  const written = stream.kind === 'stream' ? resolved(stream.dictionary.get(pdfName('ColorSpace').bytes)) : undefined;
  const [family, detail] = written?.kind === 'array' ? written.items : [];
  const length = detail?.kind === 'reference' ? saved.decodeStream(detail).data.length : undefined;
  return [image?.tagged, [family, length]];
};

describe('the colour space of a kept RGB JPEG', () => {
  it.each(['/DeviceRGB', '6 0 R', '[/DeviceRGB]', '[6 0 R]'])('is made the source profile when the image gives it as %s', space => {
    expect(keptJpeg(space, '')).toStrictEqual(['added', [pdfName('ICCBased'), srgbBytes.length]]);
  });

  it.each(['/DeviceRGB', '6 0 R', '[/DeviceRGB]', '[6 0 R]'])('is made the CalRGB DefaultRGB of the resources when the image gives it as %s', space => {
    expect(keptJpeg(space, '/ColorSpace<</DefaultRGB[/CalRGB<</WhitePoint[0.9505 1 1.089]>>]>>')).toStrictEqual(['added', [pdfName('CalRGB'), undefined]]);
  });
});

// A JP2 file (ISO/IEC 15444-1, Annex I) that holds only its signature and a colr box naming enumerated colour space `space`.
const jp2 = (space: number): Uint8Array =>
  latin1Bytes(
    `\u0000\u0000\u0000\u000CjP  \r\n\u0087\n\u0000\u0000\u0000\u0017jp2h\u0000\u0000\u0000\u000Fcolr\u0001\u0000\u0000\u0000\u0000\u0000${String.fromCodePoint(space)}`,
  );

// What converting two pages that draw one JPX image without a ColorSpace reports, and whether it leaves the image's data as it was.
const untaggedJpx = (space: number, options: { readonly compressedRgbImages?: 'refuse'; readonly hex?: boolean } = {}) => {
  const { hex = false, ...conversion } = options;
  const data = hex ? latin1Bytes(`${Array.from(jp2(space), byte => byte.toString(16).padStart(2, '0')).join('')}>`) : jp2(space);
  const pageBody = '<</Type/Page/Parent 2 0 R/MediaBox[0 0 100 100]/Resources<</XObject<</Im 5 0 R>>>>/Contents 4 0 R>>';
  const document = loadDocument(
    buildPdf([
      {
        xref: 'classic',
        objects: [
          { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
          { number: 2, body: '<</Type/Pages/Kids[3 0 R 6 0 R]/Count 2>>' },
          { number: 3, body: pageBody },
          { number: 4, body: streamBody('', '/Im Do') },
          {
            number: 5,
            body: streamBody(`/Type/XObject/Subtype/Image/Width 1/Height 1/Filter${hex ? '[/ASCIIHexDecode/JPXDecode]' : '/JPXDecode'}`, latin1Text(data)),
          },
          { number: 6, body: pageBody },
        ],
        trailer: '/Root 1 0 R',
      },
    ]).bytes,
  );
  const report = convertToCmyk(document, { ...CONVERSION, ...conversion });
  expect(document.encodedStream(pdfReference(5, 0)).data).toStrictEqual(data);
  return report.images;
};

// ISO 32000-1:2008, 7.4.9: a JPX image without a ColorSpace takes the colour space its data names.
describe('a JPX image without a ColorSpace', () => {
  it('is reported once as kept when it holds sRGB, however many pages draw it', () => {
    expect(untaggedJpx(16)).toStrictEqual({ converted: 0, keptRgbImages: [{ ref: pdfReference(5, 0), filter: 'JPXDecode', tagged: 'jpx-colr' }] });
  });

  it.each([
    ['gray', 17],
    ['CMYK', 12],
  ] as const)('needs no conversion when it holds %s, also where compressed RGB images are refused', (_, space) => {
    const none = { converted: 0, keptRgbImages: [] };
    expect([untaggedJpx(space), untaggedJpx(space, { compressedRgbImages: 'refuse' })]).toStrictEqual([none, none]);
  });

  // ISO 32000-1:2008, 7.4.1: the first filter of an array decodes the data first.
  it('is read behind an ASCII filter as without it', () => {
    expect([16, 17].map(space => untaggedJpx(space, { hex: true }))).toStrictEqual([untaggedJpx(16), untaggedJpx(17)]);
    expect(() => untaggedJpx(18, { hex: true })).toThrow(expect.objectContaining({ name: 'UnsupportedFeatureError', reason: 'jpx-color-space' }));
  });

  it('is refused when its colour space is not one of those', () => {
    expect(() => untaggedJpx(18)).toThrow(expect.objectContaining({ name: 'UnsupportedFeatureError', reason: 'jpx-color-space' }));
  });
});

// A page that runs `content` with the image XObjects `names` gives, beside `objects`.
const page = (content: string, names: string, objects: ReadonlyArray<{ readonly number: number; readonly body: string }>): Uint8Array =>
  buildPdf([
    {
      xref: 'classic',
      objects: [
        { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
        { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
        { number: 3, body: `<</Type/Page/Parent 2 0 R/MediaBox[0 0 100 100]/Resources<</XObject<<${names}>>>>/Contents 4 0 R>>` },
        { number: 4, body: streamBody('', content) },
        ...objects,
      ],
      trailer: '/Root 1 0 R',
    },
  ]).bytes;

describe('the image bytes of saving a converted image', () => {
  // Samples that differ from row to row, so that Flate encodes them in hundreds of bytes rather than a few dozen.
  const varied = latin1Text(deflateZlib(new Uint8Array(declared).map((_, index) => (index * 37) % 251)));
  const mask = streamBody(
    `/Type/XObject/Subtype/Image/Width ${String(WIDTH)}/Height 100/BitsPerComponent 8/ColorSpace/DeviceGray/Matte[0 0 0]`,
    latin1Text(new Uint8Array(WIDTH * 100).fill(0xff)),
  );
  const jpegImage = '/Type/XObject/Subtype/Image/Width 8/Height 8/BitsPerComponent 8/ColorSpace/DeviceRGB/Filter/DCTDecode';
  const smallMask = streamBody(
    '/Type/XObject/Subtype/Image/Width 8/Height 8/BitsPerComponent 8/ColorSpace/DeviceGray/Matte[0 0 0]',
    latin1Text(new Uint8Array(8 * 8).fill(0xff)),
  );
  // Each file with the decoded size of every image its save reads.
  const files = [
    ['an image', page('/Im Do', '/Im 5 0 R', [{ number: 5, body: streamBody(`/Type/XObject/Subtype/Image${rgb}`, varied) }]), declared],
    [
      'an image with a colour-key stencil',
      page('/Im Do', '/Im 5 0 R', [{ number: 5, body: streamBody(`/Type/XObject/Subtype/Image${rgb}/Mask[128 255 0 255 0 255]`, varied) }]),
      declared,
    ],
    [
      'an image blended with a soft mask Matte',
      page('/Im Do', '/Im 5 0 R', [
        { number: 5, body: streamBody(`/Type/XObject/Subtype/Image${rgb}/SMask 6 0 R`, varied) },
        { number: 6, body: mask },
      ]),
      declared + WIDTH * 100,
    ],
    [
      'two images',
      page('/Im Do /Im2 Do', '/Im 5 0 R/Im2 6 0 R', [
        { number: 5, body: streamBody(`/Type/XObject/Subtype/Image${rgb}`, varied) },
        { number: 6, body: streamBody(`/Type/XObject/Subtype/Image${rgb}`, varied) },
      ]),
      2 * declared,
    ],
    ['a transcoded JPEG image', page('/Im Do', '/Im 5 0 R', [{ number: 5, body: streamBody(jpegImage, latin1Text(jpeg)) }]), 3 * 8 * 8],
    [
      'a transcoded JPEG image blended with a soft mask Matte',
      page('/Im Do', '/Im 5 0 R', [
        { number: 5, body: streamBody(`${jpegImage}/SMask 6 0 R`, latin1Text(jpeg)) },
        { number: 6, body: smallMask },
      ]),
      3 * 8 * 8 + 8 * 8,
    ],
    ['a transcoded inline JPEG image', page(`BI /W 8 /H 8 /BPC 8 /CS /RGB /F /DCT ID\n${latin1Text(jpeg)}\nEI`, '', []), 3 * 8 * 8],
  ] as const;
  const saves = [
    ['preserves object streams', { mode: 'full' }],
    ['packs objects', { mode: 'full', objectStreams: 'generate' }],
  ] as const;

  // How a save of the converted file ends in a budget of `limits`, with the processed and image bytes the budget was charged.
  const saving = (bytes: Uint8Array, save: (typeof saves)[number][1], limits: { readonly maxImageBytes: number; readonly maxProcessedBytes?: number }) => {
    const document = loadDocument(bytes);
    convertToCmyk(document, { ...CONVERSION, compressedRgbImages: 'transcode' });
    const budget = createBudget([document], limits);
    const outcome = reasonOf(() => budget.run(() => document.save(save)));
    return [outcome, budget.processedBytes.spent, budget.imageBytes.spent];
  };

  // A save reads each image again, so it charges each at its declared size once, and does so before it writes any of the file: a budget short of both image and processed bytes refuses the image.
  describe.each(files)('%s', (_, bytes, size) => {
    it.each(saves)('in a save that %s, fits at its declared size and is refused one byte below it before any processed byte is charged', (__, save) => {
      const fits = saving(bytes, save, { maxImageBytes: size });
      expect([fits[0], fits[2], saving(bytes, save, { maxImageBytes: size - 1, maxProcessedBytes: 0 }).slice(0, 2)]).toStrictEqual([
        'done',
        size,
        ['ResourceLimitError max-image-bytes', 0],
      ]);
    });
  });
});

// An APP2 ICC_PROFILE segment holding chunk `sequence` of `count`, as long as the one `jpeg` holds after its SOI marker (ICC.1:2022, Annex B.4).
const iccChunk = (sequence: number, count: number): Array<number> =>
  segment(0xe2, [0x49, 0x43, 0x43, 0x5f, 0x50, 0x52, 0x4f, 0x46, 0x49, 0x4c, 0x45, 0, sequence, count, 19, 41, 57]);
// `jpeg` without that segment.
const BARE_JPEG = Uint8Array.of(0xff, 0xd8, ...jpeg.subarray(2 + iccChunk(1, 1).length));

const transcoded = (bytes: Uint8Array): Uint8Array => {
  const document = loadDocument(bytes);
  convertToCmyk(document, { ...CONVERSION, compressedRgbImages: 'transcode' });
  return document.save().toBytes();
};

describe.each([
  ['an image XObject', (data: Uint8Array) => drawing('/Width 8/Height 8/BitsPerComponent 8/ColorSpace/DeviceRGB/Filter/DCTDecode', data)],
  ['an inline image', (data: Uint8Array) => page(`BI /W 8 /H 8 /BPC 8 /CS /RGB /F /DCT ID\n${latin1Text(data)}\nEI`, '', [])],
] as const)('transcoding the JPEG of %s for its samples alone', (_place, drawn) => {
  // The scan's one entropy-coded byte is cut off with the EOI marker.
  const cut = (): Uint8Array => transcoded(drawn(BARE_JPEG.subarray(0, -3)));

  it.each([
    ['a chunk of its ICC profile missing', Uint8Array.of(0xff, 0xd8, ...iccChunk(1, 2), ...BARE_JPEG.subarray(2))],
    ['two bytes after its last block', Uint8Array.of(...BARE_JPEG.subarray(0, -2), 0, 0, 0xff, 0xd9)],
    ['a comment after its last scan', Uint8Array.of(...BARE_JPEG.subarray(0, -2), ...segment(0xfe, [104, 105]), 0xff, 0xd9)],
    ['no EOI marker', BARE_JPEG.subarray(0, -2)],
  ])('gives one with %s the file of the whole JPEG alone', (_name, data) => {
    expect(transcoded(drawn(data))).toStrictEqual(transcoded(drawn(BARE_JPEG)));
  });

  it('refuses one whose data ends before its last block, as image-truncated', () => {
    expect(cut).toThrow(ParseError);
    expect(cut).toThrow(expect.objectContaining({ reason: 'image-truncated' }));
  });
});

// `BARE_JPEG` with its three components labelled R, G and B in its frame and scan headers, after the segment `before`.
const labelledRgb = (before: ReadonlyArray<number> = []): Uint8Array =>
  Uint8Array.of(
    0xff,
    0xd8,
    ...before,
    ...UNIT_STEPS,
    ...table(0),
    ...table(0x10),
    ...segment(0xc0, [8, 0, 8, 0, 8, 3, 82, 0x11, 0, 71, 0x11, 0, 66, 0x11, 0]),
    ...segment(0xda, [3, 82, 0, 71, 0, 66, 0, 0, 63, 0]),
    0x03,
    0xff,
    0xd9,
  );

const inline = (data: Uint8Array): Uint8Array => page(`BI /W 8 /H 8 /BPC 8 /CS /RGB /F /DCT ID\n${latin1Text(data)}\nEI`, '', []);
const ambiguous = (bytes: Uint8Array, compressedRgbImages: 'keep-icc-tagged' | 'transcode' = 'transcode') => {
  const document = loadDocument(bytes);
  const { ambiguousJpegs } = convertToCmyk(document, { ...CONVERSION, compressedRgbImages });
  return { document, ambiguousJpegs };
};

describe('the report of a JPEG converted under an assumed colour transform', () => {
  const JPEG_ENTRIES = '/Width 8/Height 8/BitsPerComponent 8/ColorSpace/DeviceRGB/Filter/DCTDecode';
  it('names the image XObject whose components are labelled R, G and B with nothing that gives their transform', () => {
    expect(ambiguous(drawing(JPEG_ENTRIES, labelledRgb())).ambiguousJpegs).toStrictEqual([pdfReference(5, 0)]);
  });

  it('names the image XObject an inline image moved to', () => {
    const { document, ambiguousJpegs } = ambiguous(inline(labelledRgb()));
    expect(ambiguousJpegs).toHaveLength(1);
    const [reference] = ambiguousJpegs;
    const image = reference === undefined ? undefined : document.get(reference);
    expect(image).toMatchObject({ kind: 'stream' });
    expect(image?.kind === 'stream' ? image.dictionary.get(latin1Bytes('Subtype')) : undefined).toStrictEqual(pdfName('Image'));
  });

  it.each([
    ['whose components are 1, 2 and 3', drawing(JPEG_ENTRIES, BARE_JPEG)],
    ['whose dictionary gives ColorTransform', drawing(`${JPEG_ENTRIES}/DecodeParms<</ColorTransform 1>>`, labelledRgb())],
    ['with a JFIF segment', drawing(JPEG_ENTRIES, labelledRgb(segment(0xe0, [0x4a, 0x46, 0x49, 0x46, 0, 1, 2, 0, 0, 1, 0, 1, 0, 0])))],
    ['of an inline image whose components are 1, 2 and 3', inline(BARE_JPEG)],
  ])('names none for a JPEG %s', (_name, bytes) => {
    expect(ambiguous(bytes).ambiguousJpegs).toStrictEqual([]);
  });

  it('names none for a JPEG kept encoded, whose samples it does not convert', () => {
    expect(ambiguous(drawing(JPEG_ENTRIES, labelledRgb()), 'keep-icc-tagged').ambiguousJpegs).toStrictEqual([]);
  });
});
