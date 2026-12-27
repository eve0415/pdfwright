import type { PdfReference, ReadonlyPdfObject } from '../object/pdfObject.ts';
import type { ReadonlyPdfObjectWithoutData } from '../object/publicObject.ts';
import type { TestObject } from '../testing/pdfBuilder.ts';
import type { LoadOptions } from './loadDocument.ts';
import type { DecodedStream, DecodeStreamOptions } from './loadedStreams.ts';

import { unzlibSync } from 'fflate';
import { describe, expect, it } from 'vitest';

import fograBytes from '../../../../tests/fixtures/icc/fogra28l.icc?icc-bytes';
import srgbBytes from '../../../../tests/fixtures/icc/sRGB2014.icc?icc-bytes';
import { isUint8Array } from '../bytes/isUint8Array.ts';
import { convertToCmyk } from '../colorConvert/convertToCmyk.ts';
import { pageContent } from '../content/pageContent.ts';
import { GenerationMismatchError } from '../error/generationMismatchError.ts';
import { InvalidArgumentError } from '../error/invalidArgumentError.ts';
import { ParseError } from '../error/parseError.ts';
import { ResourceLimitError } from '../error/resourceLimitError.ts';
import { UnsupportedFeatureError } from '../error/unsupportedFeatureError.ts';
import { decodedData } from '../filter/readStream.ts';
import { deflateZlib } from '../flate/deflate.ts';
import { PdfDictionaryEntries } from '../object/pdfDictionaryEntries.ts';
import { pdfInteger, pdfName, pdfReference } from '../object/pdfObject.ts';
import { contiguousStreamBytes } from '../object/streamBytes.ts';
import { currentMeter } from '../operation/operation.ts';
import { inOperationOf } from '../testing/inOperation.ts';
import { buildPdf, latin1Bytes, latin1Text, streamBody } from '../testing/pdfBuilder.ts';

import { createBudget } from './budget.ts';
import { internalsOf, withDocumentOperation } from './documentInternals.ts';
import { loadDocument } from './loadDocument.ts';
import { readDecodedStream } from './loadedStreams.ts';

const reference = pdfReference(4, 0);
const filter = pdfName('Filter').bytes;
const columns = pdfName('Columns').bytes;

const fixture = (body: string, others: ReadonlyArray<TestObject> = [], resources = '') =>
  buildPdf([
    {
      xref: 'classic',
      trailer: '/Root 1 0 R',
      free: [{ number: 5, generation: 1 }],
      objects: [
        { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
        { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
        { number: 3, body: `<</Type/Page/Parent 2 0 R/MediaBox[0 0 10 10]/Resources<<${resources}>>/Contents 4 0 R>>` },
        { number: 4, body },
        ...others,
      ],
    },
  ]);

const load = (entries: string, data: Uint8Array, options?: LoadOptions) => loadDocument(fixture(streamBody(entries, latin1Text(data))).bytes, options);

// Literal LZW codes between Clear and EOD, all 9 bits wide (ISO 32000-1:2008, 7.4.4.2).
const lzw = (bytes: Uint8Array): Uint8Array => {
  const bits = [256, ...bytes, 257].map(code => code.toString(2).padStart(9, '0')).join('');
  const chunks = bits.match(/.{1,8}/gu) ?? [];
  return Uint8Array.from(chunks, chunk => Number.parseInt(chunk.padEnd(8, '0'), 2));
};

const hex = (bytes: Uint8Array): Uint8Array => latin1Bytes(`${[...bytes].map(byte => byte.toString(16).padStart(2, '0')).join('')}>`);
const raw = latin1Bytes('ABCD');
const predictorRows = Uint8Array.of(2, 10, 20, 30, 2, 2, 4, 6);
const predicted = Uint8Array.of(10, 20, 30, 12, 24, 36);
const predictor = '/DecodeParms<</Predictor 12/Columns 3>>';
const ascii85 = latin1Bytes('5sdq,~>');
const runLength = Uint8Array.of(3, ...raw, 128);
// A name of 300 bytes: 256 `A` and then 44 of `last`.
const longName = (last: string): string => `${'A'.repeat(256)}${last.repeat(44)}`;

describe('loaded stream decoding', () => {
  it('keeps the operation error when decoding exhausts equal operation and filter budgets', () => {
    const plain = Uint8Array.from({ length: 16_384 }, (_, index) => (index * 37 + 11) % 256);
    const data = deflateZlib(plain);
    const fits = load('/Filter/FlateDecode', data, { maxProcessedBytes: data.length + plain.length });
    const short = load('/Filter/FlateDecode', data, { maxProcessedBytes: data.length + plain.length - 1 });
    for (const document of [fits, short]) {
      expect(document.encodedStream(reference).data).toStrictEqual(data);
    }
    expect(fits.decodeStream(reference, { maxFilterOutputBytes: plain.length })).toStrictEqual({
      data: plain,
      filterOutputBytes: plain.length,
      remainingFilters: [],
      warnings: [],
    });
    const read = () => short.decodeStream(reference, { maxFilterOutputBytes: plain.length - 1 });
    expect(read).toThrow(ResourceLimitError);
    expect(read).toThrow(expect.objectContaining({ reason: 'max-processed-bytes' }));
  });

  it('accepts an empty stream at a zero-byte decoded limit and refuses one byte', () => {
    expect(load('', new Uint8Array()).decodeStream(reference, { maxDecodedBytes: 0 })).toStrictEqual({
      data: new Uint8Array(),
      filterOutputBytes: 0,
      remainingFilters: [],
      warnings: [],
    });
    const document = load('', Uint8Array.of(17));
    const read = () => document.decodeStream(reference, { maxDecodedBytes: 0 });
    expect(read).toThrow(ResourceLimitError);
    expect(read).toThrow(expect.objectContaining({ reason: 'max-decoded-bytes' }));
  });

  it('refuses non-object decode options with a typed error', () => {
    const document = load('', raw);
    const internals = internalsOf(document);
    if (internals === undefined) {
      throw new Error('expected a loaded document');
    }
    for (const options of [null, false, 17, 'options']) {
      const read = () => withDocumentOperation(document, () => readDecodedStream(internals.objects, reference, 100, options));
      expect(read).toThrow(InvalidArgumentError);
      expect(read).toThrow(expect.objectContaining({ reason: 'stream-options' }));
    }
  });

  it.each([
    { name: 'FlateDecode', data: deflateZlib(raw), expected: raw },
    { name: 'LZWDecode', data: lzw(raw), expected: raw },
    { name: 'ASCIIHexDecode', data: hex(raw), expected: raw },
    { name: 'ASCII85Decode', data: ascii85, expected: raw },
    { name: 'RunLengthDecode', data: runLength, expected: raw },
    { name: 'Crypt', data: raw, expected: raw, parms: '/DecodeParms<</Name/Identity>>', filterOutputBytes: 0 },
    { name: 'FlateDecode', data: deflateZlib(predictorRows), expected: predicted, parms: predictor, filterOutputBytes: 14 },
    { name: 'LZWDecode', data: lzw(predictorRows), expected: predicted, parms: predictor, filterOutputBytes: 14 },
  ])('decodes $name with decode parameters $parms', ({ name, data, expected, parms, filterOutputBytes = 4 }) => {
    const document = load(`/Filter/${name}${parms ?? ''}`, data);
    expect(document.decodeStream(reference)).toStrictEqual({ data: expected, filterOutputBytes, remainingFilters: [], warnings: [] });
    expect(document.encodedStream(reference).data).toStrictEqual(data);
  });

  it('uses filter order, expands abbreviations and resolves indirect Length, filters and parameter entries', () => {
    const encoded = hex(lzw(deflateZlib(predictorRows)));
    const file = fixture(`<</Filter 6 0 R/DecodeParms 7 0 R/Length 8 0 R>>\nstream\n${latin1Text(encoded)}\nendstream`, [
      { number: 6, body: '[/AHx/LZW 9 0 R]' },
      { number: 7, body: '[null null 10 0 R]' },
      { number: 8, body: String(encoded.length) },
      { number: 9, body: '/Fl' },
      { number: 10, body: '<</Columns 11 0 R/Predictor 12>>' },
      { number: 11, body: '3' },
    ]);
    const document = loadDocument(file.bytes);
    const stored = document.encodedStream(reference);
    expect(stored.filters).toStrictEqual([
      { name: 'ASCIIHexDecode', parameters: undefined },
      { name: 'LZWDecode', parameters: undefined },
      {
        name: 'FlateDecode',
        parameters: new PdfDictionaryEntries([
          [columns, pdfReference(11, 0)],
          [pdfName('Predictor').bytes, pdfInteger(12)],
        ]),
      },
    ]);
    expect(stored.dictionary.get(filter)).toStrictEqual(pdfReference(6, 0));
    expect(stored.data).toStrictEqual(encoded);
    expect(isUint8Array(stored.data) && stored.data.buffer).toBe(file.bytes.buffer);
    expect(document.decodeStream(reference)).toStrictEqual({
      data: predicted,
      filterOutputBytes: lzw(deflateZlib(predictorRows)).length + deflateZlib(predictorRows).length + predictorRows.length + predicted.length,
      remainingFilters: [],
      warnings: [],
    });
  });

  it('returns the same bytes as a page content read and keeps a caller’s changes out of later reads', () => {
    const document = load('/Filter[/Crypt/RL]', runLength);
    const internals = internalsOf(document);
    if (internals === undefined) {
      throw new Error('expected document internals');
    }
    const read = inOperationOf(pageContent);
    const page = internals.pages[0];
    if (page === undefined) {
      throw new Error('expected a page');
    }
    const decoded = document.decodeStream(reference);
    expect(decoded.data).toStrictEqual(raw);
    expect(read(internals, page)).toStrictEqual({ streams: [decoded.data], indexes: [0], problems: [] });
    decoded.data.fill(0);
    expect(document.decodeStream(reference).data).toStrictEqual(raw);
    expect(read(internals, page)).toStrictEqual({ streams: [raw], indexes: [0], problems: [] });
  });

  it.each(['', '/Filter/Crypt'])('gives the caller independent pass-through bytes for %s', entries => {
    const document = load(entries, raw);
    const stored = document.encodedStream(reference);
    const decoded = document.decodeStream(reference);
    expect(decoded).toStrictEqual({ data: raw, filterOutputBytes: 0, remainingFilters: [], warnings: [] });
    decoded.data.fill(0);
    expect(stored.data).toStrictEqual(raw);
    expect(document.decodeStream(reference).data).toStrictEqual(raw);
  });

  it('lists a repaired Flate checksum in the result', () => {
    const data = deflateZlib(raw);
    data[data.length - 1] = (data.at(-1) ?? 0) ^ 1;
    const document = load('/Filter/FlateDecode', data);
    const warnings = document.warnings;
    const decoded = document.decodeStream(reference);
    expect(decoded.data).toStrictEqual(raw);
    expect(decoded.warnings.map(warning => warning.code)).toStrictEqual(['flate-checksum-mismatch']);
    expect(document.warnings).toStrictEqual(warnings);
  });

  it('uses a higher or lower caller limit, with the boundary on filter output', () => {
    const document = load('/Filter/FlateDecode', deflateZlib(raw), { maxDecodedBytes: raw.length - 1 });
    expect(() => document.decodeStream(reference)).toThrow(ResourceLimitError);
    expect(() => document.decodeStream(reference)).toThrow(expect.objectContaining({ reason: 'max-decoded-bytes' }));
    expect(document.decodeStream(reference, { maxDecodedBytes: raw.length }).data).toStrictEqual(raw);
    const larger = load('/Filter/FlateDecode', deflateZlib(raw), { maxDecodedBytes: raw.length + 1 });
    expect(larger.decodeStream(reference, { maxDecodedBytes: raw.length }).data).toStrictEqual(raw);
    expect(() => larger.decodeStream(reference, { maxDecodedBytes: raw.length - 1 })).toThrow(ResourceLimitError);
    expect(() => larger.decodeStream(reference, { maxDecodedBytes: raw.length - 1 })).toThrow(expect.objectContaining({ reason: 'max-decoded-bytes' }));
  });

  it('stops decoding Flate output at the caller limit', () => {
    const plain = Uint8Array.of(83, 26, 95, 181, 49, 20, 222, 45);
    const data = deflateZlib(plain);
    const document = load('/Filter/FlateDecode', data);
    expect(document.encodedStream(reference).data).toStrictEqual(data);
    expect(document.decodeStream(reference, { maxDecodedBytes: plain.length }).data).toStrictEqual(plain);
    const options = { maxDecodedBytes: plain.length - 1 };
    const read = () => document.decodeStream(reference, options);
    expect(read).toThrow(ResourceLimitError);
    withDocumentOperation(document, () => {
      const meter = currentMeter();
      const before = meter.used;
      expect(read).toThrow(expect.objectContaining({ reason: 'max-decoded-bytes' }));
      expect(meter.used - before).toBe(data.length + options.maxDecodedBytes);
    });
  });

  it('stops within a filter when the output of the chain reaches the limit', () => {
    const total = runLength.length + raw.length;
    const document = load('/Filter[/FlateDecode/RunLengthDecode]', deflateZlib(runLength));
    expect(document.decodeStream(reference, { maxDecodedBytes: runLength.length, maxFilterOutputBytes: total })).toStrictEqual({
      data: raw,
      filterOutputBytes: total,
      remainingFilters: [],
      warnings: [],
    });
    // Replacing the EOD byte with a repeat missing its value makes the decoder fail if it reads beyond the literal run.
    const malformed = load('/Filter[/FlateDecode/RunLengthDecode]', deflateZlib(Uint8Array.of(3, ...raw, 129)));
    const read = () => malformed.decodeStream(reference, { maxFilterOutputBytes: total - 1 });
    expect(read).toThrow(ResourceLimitError);
    expect(read).toThrow(expect.objectContaining({ reason: 'max-filter-output-bytes' }));
  });

  it('leaves the stage sum uncapped when only a per-stage limit is set', () => {
    const document = load('/Filter[/FlateDecode/RunLengthDecode]', deflateZlib(runLength));
    expect(document.decodeStream(reference, { maxDecodedBytes: runLength.length })).toStrictEqual({
      data: raw,
      filterOutputBytes: runLength.length + raw.length,
      remainingFilters: [],
      warnings: [],
    });
  });

  it('charges a budget the bytes a decode produced before maxFilterOutputBytes refused it', () => {
    // The reason a budget entry's decode of the Flate stream of `raw` throws, if any, and what the budget spent.
    const spent = (options: DecodeStreamOptions): readonly [string | undefined, number] => {
      const document = load('/Filter/FlateDecode', deflateZlib(raw));
      const budget = createBudget([document]);
      const reason = budget.run(() => {
        try {
          document.decodeStream(reference, options);
          return undefined;
        } catch (error: unknown) {
          if (error instanceof ResourceLimitError) {
            return error.reason;
          }
          throw error;
        }
      });
      return [reason, budget.processedBytes.spent];
    };
    const [, whole] = spent({});
    // Three of the four bytes are inflated before the fourth is refused, so the refused decode charges one byte less than the whole one.
    expect([spent({ maxFilterOutputBytes: raw.length }), spent({ maxFilterOutputBytes: raw.length - 1 })]).toStrictEqual([
      [undefined, whole],
      ['max-filter-output-bytes', whole - 1],
    ]);
  });

  // Every stream of a file can name one parameter dictionary, which each result that holds it copies.
  it('charges a copy of an indirect parameter dictionary for its values and their bytes each time a result holds one, and a read of rows nothing', () => {
    const image = '/Type/XObject/Subtype/Image/Width 4/Height 1/ColorSpace/DeviceGray/BitsPerComponent 8/DecodeParms 6 0 R';
    const spent = (filter: string, parameters: string, read: (document: ReturnType<typeof load>) => object): number => {
      const document = loadDocument(fixture(streamBody(`${image}/Filter/${filter}`, latin1Text(runLength)), [{ number: 6, body: `<<${parameters}>>` }]).bytes);
      const budget = createBudget([document]);
      budget.run(() => read(document));
      const first = budget.processedBytes.spent;
      budget.run(() => read(document));
      return budget.processedBytes.spent - first;
    };
    const reads: ReadonlyArray<readonly [string, (document: ReturnType<typeof load>) => object]> = [
      ['RunLengthDecode', document => document.encodedStream(reference)],
      ['DCTDecode', document => document.decodeStream(reference, { imageFilters: 'stop' })],
      ['RunLengthDecode', document => [...document.imageRows(reference)]],
    ];
    // 512 entries whose names take three bytes each, and one entry whose string takes 20,000.
    const integers = Array.from({ length: 512 }, (_, index) => `/${String(index).padStart(3, 'K')} 0`).join('');
    const text = `/Private(${'x'.repeat(20_000)})`;
    const charges = reads.map(([filter, read]) => [integers, text].map(parameters => spent(filter, parameters, read) - spent(filter, '', read)));
    const copied = [512 * (128 + 3), 128 + 7 + 20_000];
    expect(charges).toStrictEqual([copied, copied, [0, 0]]);
  });

  it('reports the operation limit when its remaining bytes tie the filter allowance', () => {
    const rows = new Uint8Array(16_384).fill(1);
    const data = deflateZlib(rows);
    const samples = Uint8Array.from(rows, (_, index) => 1 + (index % 2));
    const total = rows.length + samples.length;
    const loadWithBudget = (maxFilterOutputBytes: number) => {
      const document = load('/Filter/FlateDecode/DecodeParms<</Predictor 2/Columns 2>>', data, { maxProcessedBytes: data.length + maxFilterOutputBytes });
      expect(document.encodedStream(reference).data).toStrictEqual(data);
      return () => document.decodeStream(reference, { maxFilterOutputBytes });
    };
    expect(loadWithBudget(total)()).toStrictEqual({ data: samples, filterOutputBytes: total, remainingFilters: [], warnings: [] });
    const read = loadWithBudget(total - 1);
    expect(read).toThrow(ResourceLimitError);
    expect(read).toThrow(expect.objectContaining({ reason: 'max-processed-bytes' }));
  });

  it('counts a PNG predictor separately even when row tags fit the per-filter allowance', () => {
    const total = predictorRows.length + predicted.length;
    const document = load(`/Filter/FlateDecode${predictor}`, deflateZlib(predictorRows));
    expect(document.decodeStream(reference, { maxDecodedBytes: predicted.length, maxFilterOutputBytes: total })).toStrictEqual({
      data: predicted,
      filterOutputBytes: total,
      remainingFilters: [],
      warnings: [],
    });
    const read = () => document.decodeStream(reference, { maxDecodedBytes: predicted.length, maxFilterOutputBytes: total - 1 });
    expect(read).toThrow(ResourceLimitError);
    expect(read).toThrow(expect.objectContaining({ reason: 'max-filter-output-bytes' }));
  });

  it.each([-1, 0.5, Number.MAX_SAFE_INTEGER + 1])('refuses an invalid filter output limit of %s', maxFilterOutputBytes => {
    const document = load('', raw);
    const read = () => document.decodeStream(reference, { maxFilterOutputBytes });
    expect(read).toThrow(InvalidArgumentError);
    expect(read).toThrow(expect.objectContaining({ reason: 'invalid-limit', argument: 'options.maxFilterOutputBytes' }));
  });

  it.each([{ maxDecodedBytes: -1 }, { maxDecodedBytes: 0.5 }, { maxDecodedBytes: Number.POSITIVE_INFINITY }])(
    'refuses an invalid decoded-size limit of $maxDecodedBytes',
    options => {
      const document = load('', raw);
      expect(() => document.decodeStream(reference, options)).toThrow(InvalidArgumentError);
      expect(() => document.decodeStream(reference, options)).toThrow(
        expect.objectContaining({ reason: 'invalid-limit', argument: 'options.maxDecodedBytes' }),
      );
    },
  );

  it('refuses an invalid image-filter policy', () => {
    const document = load('', raw);
    const options = Object.defineProperty({ imageFilters: 'stop' } satisfies DecodeStreamOptions, 'imageFilters', { value: 'decode' });
    expect(() => document.decodeStream(reference, options)).toThrow(InvalidArgumentError);
    expect(() => document.decodeStream(reference, options)).toThrow(expect.objectContaining({ reason: 'stream-options' }));
  });

  it('charges decoded output and raw input in each operation, and only parses for an encoded read', () => {
    const data = deflateZlib(new Uint8Array(16_384).fill(9));
    const budget = data.length + 16_384;
    const fits = load('/Filter/FlateDecode', data, { maxProcessedBytes: budget });
    const short = load('/Filter/FlateDecode', data, { maxProcessedBytes: budget - 1 });
    for (const document of [fits, short]) {
      // Leave the stream cached, so the upcoming calls pay only for decoding.
      expect(document.encodedStream(reference).data).toStrictEqual(data);
    }
    expect(fits.decodeStream(reference).data).toStrictEqual(new Uint8Array(16_384).fill(9));
    expect(() => short.decodeStream(reference)).toThrow(ResourceLimitError);
    expect(() => short.decodeStream(reference)).toThrow(expect.objectContaining({ reason: 'max-processed-bytes' }));

    const wire = new Uint8Array(budget + 1).fill(9);
    const large = load('', wire, { maxProcessedBytes: budget });
    expect(large.encodedStream(reference).data).toStrictEqual(wire);
    expect(() => large.decodeStream(reference)).toThrow(ResourceLimitError);
    expect(() => large.decodeStream(reference)).toThrow(expect.objectContaining({ reason: 'max-processed-bytes' }));
  });
});

describe('image filters', () => {
  it.each(['DCTDecode', 'JPXDecode', 'CCITTFaxDecode', 'JBIG2Decode'])('refuses %s by default and stops on request', name => {
    const file = fixture(streamBody(`/Filter/${name}`, latin1Text(raw)));
    const document = loadDocument(file.bytes);
    expect(() => document.decodeStream(reference)).toThrow(UnsupportedFeatureError);
    expect(() => document.decodeStream(reference)).toThrow(expect.objectContaining({ reason: 'stream-filter' }));
    const decoded = document.decodeStream(reference, { imageFilters: 'stop', maxDecodedBytes: raw.length });
    expect(decoded).toStrictEqual({ data: raw, filterOutputBytes: 0, remainingFilters: [{ name, parameters: undefined }], warnings: [] });
    decoded.data.fill(0);
    expect(document.encodedStream(reference).data).toStrictEqual(raw);
    expect(document.decodeStream(reference, { imageFilters: 'stop' }).data).toStrictEqual(raw);
    const tooSmall = () => document.decodeStream(reference, { imageFilters: 'stop', maxDecodedBytes: raw.length - 1 });
    expect(tooSmall).toThrow(ResourceLimitError);
    expect(tooSmall).toThrow(expect.objectContaining({ reason: 'max-decoded-bytes' }));
  });

  it('decodes ASCII85 before DCT and returns a copy of the remaining filter and its parameters', () => {
    const document = loadDocument(
      fixture(streamBody('/Filter[/ASCII85Decode/DCTDecode]/DecodeParms[null<</ColorTransform 6 0 R>>]', latin1Text(ascii85)), [{ number: 6, body: '1' }])
        .bytes,
    );
    expect(() => document.decodeStream(reference, { imageFilters: 'refuse' })).toThrow(UnsupportedFeatureError);
    expect(() => document.decodeStream(reference, { imageFilters: 'refuse' })).toThrow(expect.objectContaining({ reason: 'stream-filter' }));
    const options: DecodeStreamOptions = { imageFilters: 'stop', maxFilterOutputBytes: raw.length };
    const stopped = document.decodeStream(reference, options);
    const key = pdfName('ColorTransform').bytes;
    const expected = {
      data: raw,
      filterOutputBytes: raw.length,
      remainingFilters: [{ name: 'DCTDecode', parameters: new PdfDictionaryEntries([[key, pdfReference(6, 0)]]) }],
      warnings: [],
    };
    expect(stopped).toStrictEqual(expected);
    stopped.remainingFilters[0]?.parameters?.set(key, pdfInteger(0));
    expect(document.decodeStream(reference, options)).toStrictEqual(expected);
    const read = () => document.decodeStream(reference, { ...options, maxFilterOutputBytes: raw.length - 1 });
    expect(read).toThrow(ResourceLimitError);
    expect(read).toThrow(expect.objectContaining({ reason: 'max-filter-output-bytes' }));
  });

  it('keeps every supported filter after the first image filter in order', () => {
    const document = load('/Filter[/DCTDecode/RL/JPXDecode]', raw);
    expect(document.decodeStream(reference, { imageFilters: 'stop' })).toStrictEqual({
      data: raw,
      filterOutputBytes: 0,
      remainingFilters: ['DCTDecode', 'RunLengthDecode', 'JPXDecode'].map(name => ({ name, parameters: undefined })),
      warnings: [],
    });
  });
});

describe('stream read refusals', () => {
  it('lists an unknown filter but refuses to decode it, including after an image filter', () => {
    for (const image of ['', '/DCT']) {
      const document = load(`/Filter[${image}/Other]`, raw);
      expect(document.encodedStream(reference).filters.map(item => item.name)).toStrictEqual(image === '' ? ['Other'] : ['DCTDecode', 'Other']);
      expect(() => document.decodeStream(reference, { imageFilters: 'stop' })).toThrow(UnsupportedFeatureError);
      expect(() => document.decodeStream(reference, { imageFilters: 'stop' })).toThrow(expect.objectContaining({ reason: 'stream-filter' }));
    }
  });

  it('lists each long unknown filter name in full, read through as many references as the Filter array holds', () => {
    // Objects 10 and 11 are names of 300 bytes that differ only past byte 256.
    const document = loadDocument(
      fixture(streamBody('/Filter[10 0 R 11 0 R 10 0 R 10 0 R 11 0 R]', latin1Text(raw)), [
        { number: 10, body: `/${longName('B')}` },
        { number: 11, body: `/${longName('C')}` },
      ]).bytes,
    );
    expect(document.encodedStream(reference).filters.map(item => item.name)).toStrictEqual([
      longName('B'),
      longName('C'),
      longName('B'),
      longName('B'),
      longName('C'),
    ]);
  });

  it('lists a non-Identity Crypt filter but refuses decryption', () => {
    const document = load('/Filter/Crypt/DecodeParms<</Name/StdCF>>', raw);
    expect(document.encodedStream(reference).filters).toStrictEqual([
      { name: 'Crypt', parameters: new PdfDictionaryEntries([[pdfName('Name').bytes, pdfName('StdCF')]]) },
    ]);
    expect(() => document.decodeStream(reference)).toThrow(UnsupportedFeatureError);
    expect(() => document.decodeStream(reference)).toThrow(expect.objectContaining({ reason: 'crypt-filter' }));
  });

  it.each(['/Filter[42]', '/Filter/FlateDecode/DecodeParms 42', '/Filter[/DCTDecode 42]'])('refuses a malformed filter chain %s', entries => {
    const document = load(entries, raw);
    expect(() => document.encodedStream(reference)).toThrow(ParseError);
    expect(() => document.encodedStream(reference)).toThrow(expect.objectContaining({ reason: 'stream-filter' }));
    expect(() => document.decodeStream(reference, { imageFilters: 'stop' })).toThrow(ParseError);
    expect(() => document.decodeStream(reference, { imageFilters: 'stop' })).toThrow(expect.objectContaining({ reason: 'stream-filter' }));
  });

  it.each([
    { entries: '/Filter/FlateDecode/DecodeParms<</Columns/Oops>>', data: deflateZlib(raw) },
    { entries: '/Filter/Crypt/DecodeParms<</Name 42>>', data: raw },
    { entries: '/Filter[/AHx/Crypt]', data: hex(raw) },
  ])('lists $entries and refuses it while decoding', ({ entries, data }) => {
    const document = load(entries, data);
    expect(document.encodedStream(reference).data).toStrictEqual(data);
    expect(() => document.decodeStream(reference)).toThrow(ParseError);
    expect(() => document.decodeStream(reference)).toThrow(expect.objectContaining({ reason: 'stream-filter' }));
  });

  it('refuses external streams before using their embedded filter chain', () => {
    const document = load('/F(file)/Filter 42', raw);
    expect(() => document.encodedStream(reference)).toThrow(UnsupportedFeatureError);
    expect(() => document.encodedStream(reference)).toThrow(expect.objectContaining({ reason: 'external-stream' }));
    expect(() => document.decodeStream(reference)).toThrow(UnsupportedFeatureError);
    expect(() => document.decodeStream(reference)).toThrow(expect.objectContaining({ reason: 'external-stream' }));
  });

  it('reads a stream whose F entry is null directly or through a reference', () => {
    for (const entry of ['null', '6 0 R']) {
      const document = loadDocument(fixture(streamBody(`/F ${entry}/Filter/AHx`, latin1Text(hex(raw))), [{ number: 6, body: 'null' }]).bytes);
      expect(document.encodedStream(reference).data).toStrictEqual(hex(raw));
      expect(document.decodeStream(reference)).toStrictEqual({ data: raw, filterOutputBytes: raw.length, remainingFilters: [], warnings: [] });
    }
  });

  it('refuses absent, free, non-stream and deleted objects', () => {
    const document = load('', raw);
    document.delete(reference);
    for (const ref of [pdfReference(99, 0), pdfReference(5, 1), pdfReference(3, 0), reference]) {
      expect(() => document.encodedStream(ref)).toThrow(InvalidArgumentError);
      expect(() => document.encodedStream(ref)).toThrow(expect.objectContaining({ reason: 'not-a-stream' }));
      expect(() => document.decodeStream(ref)).toThrow(InvalidArgumentError);
      expect(() => document.decodeStream(ref)).toThrow(expect.objectContaining({ reason: 'not-a-stream' }));
    }
  });

  it('uses the document’s generation policy', () => {
    const wrong = pdfReference(reference.objectNumber, 1);
    const document = load('', raw);
    const offset = fixture(streamBody('', latin1Text(raw))).offsets.get(reference.objectNumber);
    expect(() => document.encodedStream(wrong)).toThrow(GenerationMismatchError);
    expect(() => document.encodedStream(wrong)).toThrow(expect.objectContaining({ offset }));
    expect(() => document.decodeStream(wrong)).toThrow(GenerationMismatchError);
    expect(() => document.decodeStream(wrong)).toThrow(expect.objectContaining({ offset }));
    const tolerant = load('', raw, { generationMismatch: 'null' });
    expect(() => tolerant.encodedStream(wrong)).toThrow(InvalidArgumentError);
    expect(() => tolerant.encodedStream(wrong)).toThrow(expect.objectContaining({ reason: 'not-a-stream' }));
    expect(() => tolerant.decodeStream(wrong)).toThrow(InvalidArgumentError);
    expect(() => tolerant.decodeStream(wrong)).toThrow(expect.objectContaining({ reason: 'not-a-stream' }));
  });

  it('uses the document’s generation policy for mismatched references to edited objects', () => {
    const wrong = pdfReference(reference.objectNumber, reference.generation + 1);
    const offset = fixture(streamBody('', latin1Text(raw))).offsets.get(reference.objectNumber);
    const document = load('', raw);
    document.replaceStreamData(reference, predicted, { filter: 'FlateDecode' });
    expect(document.decodeStream(reference)).toStrictEqual({ data: predicted, filterOutputBytes: predicted.length, remainingFilters: [], warnings: [] });
    for (const read of [() => document.encodedStream(wrong), () => document.decodeStream(wrong)]) {
      expect(read).toThrow(GenerationMismatchError);
      expect(read).toThrow(expect.objectContaining({ offset }));
    }
    const tolerant = load('', raw, { generationMismatch: 'null' });
    tolerant.replaceStreamData(reference, predicted, { filter: 'FlateDecode' });
    for (const read of [() => tolerant.encodedStream(wrong), () => tolerant.decodeStream(wrong)]) {
      expect(read).toThrow(InvalidArgumentError);
      expect(read).toThrow(expect.objectContaining({ reason: 'not-a-stream' }));
    }
  });
});

describe('encoded stream ownership', () => {
  it.each(['decode', 'full save'] as const)('refuses a detached unread stream segment during %s', operation => {
    const file = fixture(streamBody('', '17 29 m'));
    const start = file.text.indexOf('4 0 obj');
    const end = file.text.indexOf('endobj', start) + 'endobj'.length;
    const middle = file.bytes.slice(start, end);
    const document = loadDocument([file.bytes.slice(0, start), middle, file.bytes.slice(end)]);
    middle.buffer.transfer();
    const read = () => (operation === 'decode' ? document.decodeStream(reference) : document.save({ mode: 'full' }));
    expect(read).toThrow(InvalidArgumentError);
    expect(read).toThrow(expect.objectContaining({ reason: 'detached-input' }));
  });

  it('keeps the written Length when it differs from the stored byte count', () => {
    const document = loadDocument(fixture(`<</Length 99>>\nstream\n${latin1Text(raw)}\nendstream`).bytes);
    const stored = document.encodedStream(reference);
    expect(stored.dictionary.get(pdfName('Length').bytes)).toStrictEqual(pdfInteger(99));
    expect(stored.data).toStrictEqual(raw);
  });

  it('returns views of a stream across segments and decodes it independently', () => {
    const data = deflateZlib(predictorRows);
    const file = fixture(streamBody('/Filter/FlateDecode', latin1Text(data)));
    const split = file.text.indexOf('\nstream\n') + '\nstream\n'.length + 3;
    const document = loadDocument([file.bytes.subarray(0, split), file.bytes.subarray(split)]);
    const stored = document.encodedStream(reference);
    expect(stored.data).toStrictEqual({ byteLength: data.byteLength, spans: [data.subarray(0, 3), data.subarray(3)] });
    if (isUint8Array(stored.data)) {
      throw new Error('expected two stream spans');
    }
    expect(stored.data.spans.map(span => span.buffer === file.bytes.buffer)).toStrictEqual([true, true]);
    expect(document.encodedStream(reference).data).toBe(stored.data);
    expect(document.decodeStream(reference).data).toStrictEqual(unzlibSync(contiguousStreamBytes(stored.data)));
  });

  it.each(['detach', 'shrink'] as const)('refuses to hand out encoded bytes after a segment is changed by %s', change => {
    const payload = '0123456789abcdefghijklmnop';
    const file = fixture(streamBody('', payload));
    const start = file.text.indexOf(payload) + 3;
    const end = start + 12;
    for (const warm of [false, true]) {
      const buffer = new ArrayBuffer(end - start, { maxByteLength: payload.length });
      const middle = new Uint8Array(buffer);
      middle.set(file.bytes.subarray(start, end));
      const document = loadDocument([file.bytes.slice(0, start), middle, file.bytes.slice(end)]);
      const read = () => document.encodedStream(reference);
      if (warm) {
        read();
      }
      if (change === 'detach') {
        buffer.transfer();
      } else {
        buffer.resize(11);
      }
      expect(read).toThrow(InvalidArgumentError);
      expect(read).toThrow(expect.objectContaining({ reason: 'detached-input' }));
    }
  });

  it('reads replaced data and dictionaries, without copying a stream’s supplied bytes', () => {
    const document = load('/Filter/ASCIIHexDecode', hex(raw));
    document.replaceStreamData(reference, predictorRows, { filter: 'FlateDecode' });
    const replaced = document.encodedStream(reference);
    expect(replaced.dictionary.get(filter)).toStrictEqual(pdfName('FlateDecode'));
    expect(replaced.data).toStrictEqual(deflateZlib(predictorRows));
    expect(document.decodeStream(reference).data).toStrictEqual(predictorRows);

    const data = lzw(predictorRows);
    const parms = pdfName('DecodeParms').bytes;
    const dictionary = new PdfDictionaryEntries([
      [filter, pdfName('LZWDecode')],
      [
        parms,
        {
          kind: 'dictionary',
          entries: new PdfDictionaryEntries([
            [columns, pdfInteger(3)],
            [pdfName('Predictor').bytes, pdfInteger(12)],
          ]),
        },
      ],
    ]);
    document.set(reference, { kind: 'stream', dictionary, data });
    const stored = document.encodedStream(reference);
    expect(stored.data).toBe(data);
    expect(stored.dictionary).toStrictEqual(dictionary);
    stored.dictionary.delete(filter);
    stored.filters[0]?.parameters?.set(columns, pdfInteger(1));
    expect(document.encodedStream(reference).dictionary).toStrictEqual(dictionary);
    expect(document.decodeStream(reference).data).toStrictEqual(predicted);

    const added = document.object({ kind: 'stream', dictionary, data });
    expect(document.encodedStream(added).data).toBe(data);
    expect(document.decodeStream(added).data).toStrictEqual(predicted);
  });

  it('reads the generated bytes of an image converted to CMYK', () => {
    const image = pdfReference(6, 0);
    const file = fixture(
      streamBody('', '/Im Do'),
      [{ number: 6, body: streamBody('/Type/XObject/Subtype/Image/Width 2/Height 1/BitsPerComponent 8/ColorSpace/DeviceRGB', '\u00ff\0\0\0\u007f\u00ff') }],
      '/XObject<</Im 6 0 R>>',
    );
    const document = loadDocument(file.bytes);
    convertToCmyk(document, {
      sourceRgbProfile: srgbBytes,
      outputProfile: fograBytes,
      outputIntent: { outputConditionIdentifier: 'FOGRA28' },
    });
    const stored = document.encodedStream(image);
    const borrowed = document.read(image);
    if (borrowed.kind !== 'stream') {
      throw new Error('expected a converted image stream');
    }
    const generated = document.get(image);
    if (generated.kind !== 'stream') {
      throw new Error('expected a converted image stream');
    }
    expect(stored.dictionary.get(pdfName('ColorSpace').bytes)).toStrictEqual(pdfName('DeviceCMYK'));
    expect(stored.data).toStrictEqual(generated.data);
    expect(borrowed.data).toStrictEqual(stored.data);
    expect(document.encodedStream(image).data).not.toBe(stored.data);
    expect(document.decodeStream(image).data).toStrictEqual(unzlibSync(contiguousStreamBytes(generated.data)));
  });

  it('reads the dictionary of an image converted to CMYK without generating its bytes', () => {
    const image = pdfReference(6, 0);
    const file = fixture(
      streamBody('', '/Im Do'),
      [{ number: 6, body: streamBody('/Type/XObject/Subtype/Image/Width 2/Height 1/BitsPerComponent 8/ColorSpace/DeviceRGB', 'ÿ\0\0\0\u007fÿ') }],
      '/XObject<</Im 6 0 R>>',
    );
    const document = loadDocument(file.bytes);
    convertToCmyk(document, {
      sourceRgbProfile: srgbBytes,
      outputProfile: fograBytes,
      outputIntent: { outputConditionIdentifier: 'FOGRA28' },
    });
    const spent = (read: () => ReadonlyPdfObjectWithoutData) => {
      const budget = createBudget([document]);
      return { value: budget.run(read), charged: budget.processedBytes.spent };
    };
    const borrowed = spent(() => document.read(image));
    if (borrowed.value.kind !== 'stream') {
      throw new Error('expected a converted image stream');
    }
    // Generating the converted bytes is what the read with its data charges.
    expect(borrowed.charged).toBeGreaterThan(0);
    expect(spent(() => document.read(image, { streamData: 'omit' }))).toStrictEqual({
      value: { kind: 'stream', dictionary: borrowed.value.dictionary },
      charged: 0,
    });
  });
});

const splitFile = (entries: string, bytes: Uint8Array) => {
  const file = fixture(streamBody(entries, latin1Text(bytes)));
  const cut = file.text.indexOf('\nstream\n') + '\nstream\n'.length + 3;
  return { bytes: file.bytes, spans: [file.bytes.subarray(0, cut), file.bytes.subarray(cut)] };
};

describe('split stream reads', () => {
  it.each([1, 10, 100])('joins and charges unfiltered data once across %i internal reads', reads => {
    const bytes = latin1Bytes('Samples 239 17 97. '.repeat(97));
    const document = loadDocument(splitFile('', bytes).spans);
    const internals = internalsOf(document);
    if (internals === undefined) {
      throw new Error('expected document internals');
    }
    withDocumentOperation(document, () => {
      const stream = internals.objects.deref(reference);
      if (stream?.kind !== 'stream' || isUint8Array(stream.data)) {
        throw new Error('expected a split stream');
      }
      const meter = currentMeter();
      const before = meter.used;
      const results = Array.from({ length: reads }, () => decodedData(internals, stream));
      expect(results).toStrictEqual(Array.from({ length: reads }, () => bytes));
      expect(new Set(results).size).toBe(1);
      expect(meter.used - before).toBe((reads + 1) * bytes.length);
      const after = meter.used;
      expect(internals.objects.store.joinStream(stream.data)).toBe(results[0]);
      expect(meter.used).toBe(after);
    });
  });

  it('decodes split Flate data without charging or caching a join', () => {
    const payload = latin1Bytes('Odd samples, 19 217 83. '.repeat(12));
    const encoded = deflateZlib(payload);
    const { bytes, spans } = splitFile('/Filter/FlateDecode', encoded);
    const contiguous = loadDocument(bytes);
    const segmented = loadDocument(spans);
    const decode = (document: typeof contiguous) =>
      withDocumentOperation(document, () => {
        const value = document.decodeStream(reference);
        return { value, charged: currentMeter().used };
      });

    const one = decode(contiguous);
    const split = decode(segmented);
    expect(one.value).toStrictEqual({ data: payload, filterOutputBytes: payload.length, remainingFilters: [], warnings: [] });
    expect(split).toStrictEqual({ value: one.value, charged: one.charged + 128 + 2 * 256 });
    const store = internalsOf(segmented)?.objects.store;
    if (store === undefined) {
      throw new Error('expected document object store');
    }
    const stored = segmented.encodedStream(reference).data;
    expect(isUint8Array(stored)).toBe(false);
    withDocumentOperation(segmented, () => {
      const meter = currentMeter();
      const start = meter.used;
      expect(store.joinStream(stored)).toStrictEqual(encoded);
      expect(meter.used - start).toBe(encoded.length);
    });
  });

  it.each([Uint8Array.of(43, 9, 201, 48, 71, 103), Uint8Array.of(17, 103, 28, 219, 111, 2, 19, 83, 90)])(
    'returns and charges for a fresh identity copy even with a cached join (%j)',
    bytes => {
      const document = loadDocument(splitFile('/Filter/Crypt', bytes).spans);
      const internals = internalsOf(document);
      if (internals === undefined) {
        throw new Error('expected document internals');
      }
      const stored = document.encodedStream(reference).data;
      expect(isUint8Array(stored)).toBe(false);
      const joined = withDocumentOperation(document, () => internals.objects.store.joinStream(stored));
      const first = withDocumentOperation(document, () => {
        const meter = currentMeter();
        const before = meter.used;
        const result = document.decodeStream(reference, { imageFilters: 'stop', maxDecodedBytes: bytes.length, maxFilterOutputBytes: 0 });
        expect(meter.used - before).toBe(2 * bytes.length);
        return result;
      });
      expect(first).toStrictEqual({ data: bytes, filterOutputBytes: 0, remainingFilters: [], warnings: [] });
      expect(first.data.buffer).not.toBe(joined.buffer);
      first.data.fill(0);
      const second = document.decodeStream(reference);
      expect([second.data, joined]).toStrictEqual([bytes, bytes]);
      expect(second.data.buffer).not.toBe(joined.buffer);
      expect(second.data.buffer).not.toBe(first.data.buffer);
      const over = () => document.decodeStream(reference, { maxDecodedBytes: bytes.length - 1 });
      expect(over).toThrow(ResourceLimitError);
      expect(over).toThrow(expect.objectContaining({ reason: 'max-decoded-bytes' }));
    },
  );

  it.each([Uint8Array.of(9, 211, 72, 32, 247), Uint8Array.of(19, 42, 251, 69, 95, 13, 35, 71, 199)])(
    'charges for joining a produced identity result (%j)',
    bytes => {
      const document = load('', new Uint8Array());
      const objects = internalsOf(document)?.objects;
      if (objects === undefined) {
        throw new Error('expected document objects');
      }
      const produced = objects.addProduced(new PdfDictionaryEntries([]), function* () {
        yield bytes.slice(0, 2);
        yield bytes.slice(2);
      });
      withDocumentOperation(document, () => {
        const meter = currentMeter();
        const before = meter.used;
        expect(document.decodeStream(produced)).toStrictEqual({ data: bytes, filterOutputBytes: 0, remainingFilters: [], warnings: [] });
        expect(meter.used - before).toBe(128 + 2 * 256 + 2 * bytes.length);
      });
    },
  );

  it('counts predictor rows and their tags against the filter budget on segmented input', () => {
    const bytes = deflateZlib(Uint8Array.of(...predictorRows, 2));
    const file = splitFile('/Filter/FlateDecode' + predictor, bytes);
    const contiguous = loadDocument(file.bytes);
    const document = loadDocument(file.spans);
    const maxFilterOutputBytes = predictorRows.length + 1 + predicted.length;
    const read = (input: typeof document) =>
      withDocumentOperation(input, () => {
        const value = input.decodeStream(reference, { maxFilterOutputBytes, maxDecodedBytes: predicted.length });
        return { value, work: currentMeter().used };
      });
    const expected = {
      data: predicted,
      filterOutputBytes: maxFilterOutputBytes,
      remainingFilters: [],
      warnings: [],
    };
    expect(read(document)).toStrictEqual({ value: expected, work: read(contiguous).work + 128 + 2 * 256 });
    const over = () => document.decodeStream(reference, { maxFilterOutputBytes: maxFilterOutputBytes - 1, maxDecodedBytes: predicted.length });
    expect(over).toThrow(ResourceLimitError);
    expect(over).toThrow(expect.objectContaining({ reason: 'max-filter-output-bytes' }));
  });
});

// The object numbers a decode's observer is told about, in order, and what the decode returned or threw.
const observe = (decode: (options: DecodeStreamOptions) => DecodedStream): readonly [ReadonlyArray<number>, DecodedStream | Error] => {
  const numbers: Array<number> = [];
  const onIndirectRead: DecodeStreamOptions['onIndirectRead'] = followed => {
    numbers.push(followed.objectNumber);
  };
  try {
    return [numbers, decode({ onIndirectRead })];
  } catch (error: unknown) {
    if (error instanceof Error) {
      return [numbers, error];
    }
    throw error;
  }
};

// The error `run` throws, or undefined when it returns or is absent.
const thrownBy = (run: (() => object) | undefined): Error | undefined => {
  try {
    run?.();
  } catch (error: unknown) {
    if (error instanceof Error) {
      return error;
    }
    throw error;
  }
  return undefined;
};

// A callback result whose inspection throws `failure` from `trap`: reading then, testing for then, or reading the prototype. A get trap runs only for a property the has trap reports, so that result reports every property.
const failingResult = (trap: 'get' | 'has' | 'getPrototypeOf', failure: Error) => {
  const fail = (): never => {
    throw failure;
  };
  if (trap === 'get') {
    return new Proxy({}, { has: () => true, get: fail });
  }
  return new Proxy({}, trap === 'has' ? { has: fail } : { getPrototypeOf: fail });
};

const generator = function* (): Generator<number> {
  yield 1;
};

describe('indirect read observer', () => {
  // F, then the Filter array, a Filter item, the DecodeParms array, one dictionary named by both of its items, and the Flate filter's Predictor and Columns; the indirect Length is read with the stream.
  const predictedHex = hex(deflateZlib(predictorRows));
  const predictorChain = () =>
    loadDocument(
      fixture(`<</F 6 0 R/Filter 7 0 R/DecodeParms 8 0 R/Length 13 0 R>>\nstream\n${latin1Text(predictedHex)}\nendstream`, [
        { number: 6, body: 'null' },
        { number: 7, body: '[/AHx 9 0 R]' },
        { number: 8, body: '[10 0 R 10 0 R]' },
        { number: 9, body: '/Fl' },
        { number: 10, body: '<</Predictor 11 0 R/Columns 12 0 R>>' },
        { number: 11, body: '12' },
        { number: 12, body: '3' },
        { number: 13, body: String(predictedHex.length) },
      ]).bytes,
    );
  const predictorFollows = [6, 7, 9, 8, 10, 10, 11, 12];
  const predictorResult = {
    data: predicted,
    filterOutputBytes: deflateZlib(predictorRows).length + predictorRows.length + predicted.length,
    remainingFilters: [],
    warnings: [],
  };
  it('reports each follow in order, repeats and cache hits included, without changing the result', () => {
    const document = predictorChain();
    expect(observe(options => document.decodeStream(reference, options))).toStrictEqual([predictorFollows, predictorResult]);
    expect(observe(options => document.decodeStream(reference, options))).toStrictEqual([predictorFollows, predictorResult]);
    expect(predictorChain().decodeStream(reference)).toStrictEqual(predictorResult);
  });

  it('reports the follows each image-filter policy makes', () => {
    const document = loadDocument(
      fixture(streamBody('/F 6 0 R/Filter 7 0 R/DecodeParms 8 0 R', latin1Text(hex(raw))), [
        { number: 6, body: 'null' },
        { number: 7, body: '[/AHx 9 0 R/Fl]' },
        { number: 8, body: '[10 0 R 10 0 R 11 0 R]' },
        { number: 9, body: '/DCTDecode' },
        { number: 10, body: '<</ColorTransform 0>>' },
        { number: 11, body: '<</Predictor 12 0 R/Columns 13 0 R>>' },
        { number: 12, body: '12' },
        { number: 13, body: '3' },
      ]).bytes,
    );
    const [refused, error] = observe(options => document.decodeStream(reference, options));
    expect(refused).toStrictEqual([6, 7, 9, 8, 10, 10, 11]);
    expect(error).toBeInstanceOf(UnsupportedFeatureError);
    expect(error).toStrictEqual(expect.objectContaining({ reason: 'stream-filter' }));
    // 'stop' also reads the decoder values of the Flate filter after DCTDecode.
    expect(observe(options => document.decodeStream(reference, { ...options, imageFilters: 'stop' }))).toStrictEqual([
      [6, 7, 9, 8, 10, 10, 11, 12, 13],
      {
        data: raw,
        filterOutputBytes: raw.length,
        remainingFilters: [
          { name: 'DCTDecode', parameters: new PdfDictionaryEntries([[pdfName('ColorTransform').bytes, pdfInteger(0)]]) },
          {
            name: 'FlateDecode',
            parameters: new PdfDictionaryEntries([
              [pdfName('Predictor').bytes, pdfReference(12, 0)],
              [columns, pdfReference(13, 0)],
            ]),
          },
        ],
        warnings: [],
      },
    ]);
  });

  it('passes a copy of each reference and a read of the object the decode resolves', () => {
    const document = predictorChain();
    const read: Array<unknown> = [];
    const decoded = document.decodeStream(reference, {
      onIndirectRead: (followed, object) => {
        read.push(object());
        expect(object()).toBe(read.at(-1));
        // A change to the copy reaches neither this decode nor the stream's dictionary.
        Object.assign(followed, { objectNumber: 2 });
      },
    });
    expect([decoded, read]).toStrictEqual([predictorResult, predictorFollows.map(number => document.get(pdfReference(number, 0)))]);
    expect(observe(options => document.decodeStream(reference, options))).toStrictEqual([predictorFollows, predictorResult]);
  });

  it('decodes up to a cap equal to the follows and throws the observer’s error at one past it', () => {
    const refusal = new Error('too many objects');
    const capped = (cap: number) => {
      let calls = 0;
      return () =>
        predictorChain().decodeStream(reference, {
          onIndirectRead: () => {
            calls += 1;
            if (calls > cap) {
              throw refusal;
            }
          },
        });
    };
    expect(capped(predictorFollows.length)()).toStrictEqual(predictorResult);
    expect(capped(predictorFollows.length - 1)).toThrow(refusal);
    expect(observe(() => capped(predictorFollows.length - 1)())[1]).toBe(refusal);
  });

  it('resolves a failing reference once when the observer catches its read', () => {
    const parses: Array<number> = [];
    const document = loadDocument(fixture(streamBody('/Filter 6 0 R', latin1Text(raw)), [{ number: 6, body: '<</A' }]).bytes, {
      beforeRead: source => {
        parses.push(source.objectNumber);
      },
    });
    parses.length = 0;
    let caught: unknown;
    const decode = () =>
      document.decodeStream(reference, {
        onIndirectRead: (_, object) => {
          try {
            object();
          } catch (error: unknown) {
            caught = error;
          }
        },
      });
    expect(decode).toThrow(ParseError);
    expect(caught).toBeInstanceOf(ParseError);
    expect(observe(decode)[1]).toBe(caught);
    expect(parses).toStrictEqual([4, 6, 6]);
  });

  it('settles a read the observer kept without calling with the error its follow ended with', async () => {
    const document = predictorChain();
    const refusal = new Error('too many objects');
    let refusedRead: (() => ReadonlyPdfObject) | undefined;
    const refused = thrownBy(() =>
      document.decodeStream(reference, {
        onIndirectRead: (_, read) => {
          refusedRead = read;
          throw refusal;
        },
      }),
    );
    let late: Promise<Error | undefined> | undefined;
    // Set as a property, since the declared type takes no result.
    const options = Object.defineProperty({} satisfies DecodeStreamOptions, 'onIndirectRead', {
      value: (_: Readonly<PdfReference>, read: () => ReadonlyPdfObject) => {
        late = Promise.resolve().then(() => thrownBy(read));
        return late;
      },
    });
    const deferredError = thrownBy(() => document.decodeStream(reference, options));
    expect(refused).toBe(refusal);
    expect(thrownBy(refusedRead)).toBe(refusal);
    expect(deferredError).toBeInstanceOf(InvalidArgumentError);
    expect(deferredError).toStrictEqual(expect.objectContaining({ reason: 'read-observer-callback' }));
    expect(await late).toBe(deferredError);
  });

  it('settles a kept read with the error thrown while its result is inspected', () => {
    for (const trap of ['get', 'has'] as const) {
      const failure = new Error(trap);
      let kept: (() => ReadonlyPdfObject) | undefined;
      // Set as a property, since the declared type takes no result.
      const options = Object.defineProperty({} satisfies DecodeStreamOptions, 'onIndirectRead', {
        value: (_: Readonly<PdfReference>, read: () => ReadonlyPdfObject) => {
          kept = read;
          return failingResult(trap, failure);
        },
      });
      expect(thrownBy(() => predictorChain().decodeStream(reference, options))).toBe(failure);
      expect(thrownBy(kept)).toBe(failure);
    }
  });

  it('reads on past a result whose prototype cannot be read, which is neither a thenable nor an iterator', () => {
    // Set as a property, since the declared type takes no result.
    const options = Object.defineProperty({} satisfies DecodeStreamOptions, 'onIndirectRead', {
      value: () => failingResult('getPrototypeOf', new Error('getPrototypeOf')),
    });
    expect(predictorChain().decodeStream(reference, options)).toStrictEqual(predictorResult);
  });

  it('passes the generation of each reference it follows', () => {
    const document = loadDocument(
      fixture(`<</Filter 6 2 R/DecodeParms 7 3 R>>\nstream\n${latin1Text(hex(deflateZlib(predictorRows)))}\nendstream`, [
        { number: 6, generation: 2, body: '[/AHx/Fl]' },
        { number: 7, generation: 3, body: '[null<</Predictor 8 1 R/Columns 3>>]' },
        { number: 8, generation: 1, body: '12' },
      ]).bytes,
    );
    const followed: Array<Readonly<PdfReference>> = [];
    const decoded = document.decodeStream(reference, {
      onIndirectRead: copy => {
        followed.push(copy);
      },
    });
    expect([followed, decoded.data]).toStrictEqual([[pdfReference(6, 2), pdfReference(7, 3), pdfReference(8, 1)], predicted]);
  });

  it('charges a budget the same with an observer that reads, one that does not, and none', () => {
    const spent = (options: DecodeStreamOptions): number => {
      const document = predictorChain();
      const budget = createBudget([document]);
      expect(budget.run(() => document.decodeStream(reference, options))).toStrictEqual(predictorResult);
      return budget.processedBytes.spent;
    };
    const without = spent({});
    expect(without).toBeGreaterThan(predictorResult.filterOutputBytes);
    expect([spent({ onIndirectRead: (_, object) => void object() }), spent({ onIndirectRead: () => undefined })]).toStrictEqual([without, without]);
  });

  it.each([17, 'hook', {}, null])('refuses %o as the observer', value => {
    const document = predictorChain();
    const options = Object.defineProperty({} satisfies DecodeStreamOptions, 'onIndirectRead', { value });
    expect(() => document.decodeStream(reference, options)).toThrow(InvalidArgumentError);
    expect(() => document.decodeStream(reference, options)).toThrow(expect.objectContaining({ reason: 'stream-options' }));
  });

  const later = {
    'an async function': async () => {
      await Promise.resolve();
    },
    'a generator function': generator,
  } satisfies Record<string, () => object>;

  it.each(Object.entries(later))('refuses %s as the observer at the first follow', (_, deferredResult) => {
    const document = predictorChain();
    const numbers: Array<number> = [];
    // Set as a property, since the declared type takes no result.
    const options = Object.defineProperty({} satisfies DecodeStreamOptions, 'onIndirectRead', {
      value: (followed: Readonly<PdfReference>) => {
        numbers.push(followed.objectNumber);
        return deferredResult();
      },
    });
    const decode = () => document.decodeStream(reference, options);
    expect(decode).toThrow(InvalidArgumentError);
    expect(decode).toThrow(expect.objectContaining({ reason: 'read-observer-callback' }));
    expect(numbers).toStrictEqual([6, 6]);
  });
});
