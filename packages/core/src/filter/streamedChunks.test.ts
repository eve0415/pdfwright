import type { PdfDirectObject, PdfObject } from '../object/pdfObject.ts';
import type { StreamBytes } from '../object/streamBytes.ts';
import type { LoadWarning } from '../parse/loadWarning.ts';

import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { encodeAscii85 } from '../colorConvert/inlineAscii85.ts';
import { ParseError } from '../error/parseError.ts';
import { ResourceLimitError } from '../error/resourceLimitError.ts';
import { isTruncatedInput } from '../error/truncatedInput.ts';
import { UnsupportedFeatureError } from '../error/unsupportedFeatureError.ts';
import { processedBytesBudget } from '../error/workBudget.ts';
import { adler32 } from '../flate/adler32.ts';
import { deflateZlib } from '../flate/deflate.ts';
import { PdfDictionaryEntries, pdfArray, pdfDictionary, pdfInteger, pdfName, pdfReference } from '../object/pdfObject.ts';
import { RenderMemory } from '../render/renderMemory.ts';
import { latin1Bytes } from '../testing/pdfBuilder.ts';
import { seededBytes } from '../testing/seededBytes.ts';
import { atCuts, cutPositions } from '../testing/streamCuts.ts';
import { zeroRunZlib } from '../testing/zeroRunZlib.ts';

import { decodeStream, readStreamFilters } from './decodeStream.ts';
import { streamedChunks, undecodableFilter } from './streamedChunks.ts';

type PdfStream = Extract<PdfObject, { kind: 'stream' }>;

// Resolves 20 0 R to a PNG Up predictor dictionary of four columns whose Predictor is 21 0 R, and 21 0 R to the integer 12; any other reference names no object.
const objects = new Map<string, PdfObject>([
  [
    '20 0',
    pdfDictionary(
      new PdfDictionaryEntries([
        [pdfName('Predictor').bytes, pdfReference(21, 0)],
        [pdfName('Columns').bytes, pdfInteger(4)],
      ]),
    ),
  ],
  ['21 0', pdfInteger(12)],
]);
const deref = (value: PdfDirectObject | undefined): PdfObject | undefined =>
  value?.kind === 'reference' ? objects.get(`${String(value.objectNumber)} ${String(value.generation)}`) : value;

type Parameters = ReadonlyArray<readonly [string, PdfDirectObject]>;

interface Link {
  readonly name: string;
  readonly parameters?: Parameters | PdfDirectObject | undefined;
}

const parametersObject = (parameters: Parameters | PdfDirectObject | undefined): PdfDirectObject => {
  if (parameters === undefined) {
    return { kind: 'null' };
  }
  if ('kind' in parameters) {
    return parameters;
  }
  return pdfDictionary(new PdfDictionaryEntries(parameters.map(([key, value]) => [pdfName(key).bytes, value])));
};

const streamOf = (data: StreamBytes, links: ReadonlyArray<Link>): PdfStream => ({
  kind: 'stream',
  dictionary: new PdfDictionaryEntries([
    [pdfName('Filter').bytes, pdfArray(links.map(({ name }) => pdfName(name)))],
    [pdfName('DecodeParms').bytes, pdfArray(links.map(({ parameters }) => parametersObject(parameters)))],
  ]),
  data,
});

const concat = (chunks: ReadonlyArray<Uint8Array>): Uint8Array => {
  const output = new Uint8Array(chunks.reduce((total, chunk) => total + chunk.length, 0));
  let at = 0;
  for (const chunk of chunks) {
    output.set(chunk, at);
    at += chunk.length;
  }
  return output;
};

interface Decoded {
  readonly bytes: Uint8Array;
  readonly error: unknown;
  readonly charged: number;
  readonly warnings: ReadonlyArray<LoadWarning>;
}

// decodeStream on the whole stream, with no limit on each filter's output unless `maxDecodedBytes` gives one, what it charged and the warnings it reported.
const decodeWhole = (stream: PdfStream, maxDecodedBytes = Number.MAX_SAFE_INTEGER): Decoded => {
  const meter = processedBytesBudget(Number.MAX_SAFE_INTEGER);
  const warnings: Array<LoadWarning> = [];
  const warn = (warning: LoadWarning): void => {
    warnings.push(warning);
  };
  try {
    const bytes = decodeStream(stream, { maxDecodedBytes, meter, warn, deref });
    return { bytes, error: undefined, charged: meter.used, warnings };
  } catch (error: unknown) {
    return { bytes: new Uint8Array(), error, charged: meter.used, warnings };
  }
};

// What decodeStream charges for the items of the arrays streamOf writes, 128 each.
const itemsCharge = (links: ReadonlyArray<Link>): number => 2 * links.length * 128;

// Every chunk streamedChunks yields, copied as it arrives, the error it ends with, what it charged and the warnings it reported; with `readOn`, a stage that ends reads its input on to its end.
const decodeStreamed = (
  stream: PdfStream,
  options: { readonly memory?: RenderMemory; readonly limit?: number; readonly readOn?: boolean; readonly maxPredictorRowBytes?: number } = {},
): Decoded => {
  const meter = processedBytesBudget(options.limit ?? Number.MAX_SAFE_INTEGER);
  const chunks: Array<Uint8Array> = [];
  const warnings: Array<LoadWarning> = [];
  const warn = (warning: LoadWarning): void => {
    warnings.push(warning);
  };
  try {
    for (const chunk of streamedChunks(stream.data, readStreamFilters(stream, deref, processedBytesBudget(Number.MAX_SAFE_INTEGER)), {
      meter,
      memory: options.memory ?? new RenderMemory(),
      deref,
      warn,
      readOn: () => options.readOn ?? false,
      maxPredictorRowBytes: options.maxPredictorRowBytes ?? Number.POSITIVE_INFINITY,
    })) {
      chunks.push(Uint8Array.from(chunk));
    }
    return { bytes: concat(chunks), error: undefined, charged: meter.used, warnings };
  } catch (error: unknown) {
    return { bytes: concat(chunks), error, charged: meter.used, warnings };
  }
};

interface Failure {
  readonly type: string;
  readonly reason: string | undefined;
  readonly offset?: number;
}

// The class and the distinguishing fields of an error: reason, and offset for a ParseError; undefined for no error.
const failure = (error: unknown): Failure | undefined => {
  if (error === undefined) {
    return undefined;
  }
  if (error instanceof ParseError) {
    return { type: 'ParseError', reason: error.reason, offset: error.offset };
  }
  if (error instanceof ResourceLimitError || error instanceof UnsupportedFeatureError) {
    return { type: error.name, reason: error.reason };
  }
  return { type: error instanceof Error ? error.name : typeof error, reason: error instanceof Error ? error.message : undefined };
};

// A test-side LZW encoder (ISO 32000-1:2008, 7.4.4.2), codes packed from the high-order bit. The decoder adds the entry for each code when it reads the next one, so a code's width follows the decoder's table, one entry behind the encoder's; when the table is full the encoder either clears it or goes on without adding entries.
const lzwEncode = (data: Uint8Array, earlyChange: 0 | 1, clearWhenFull = true): Uint8Array => {
  const bytes: Array<number> = [];
  let accumulator = 0;
  let bits = 0;
  let table = new Map<string, number>();
  let next = 258;
  const width = (size: number): number => {
    let result = 9;
    while (result < 12 && size + earlyChange >= 2 ** result) {
      result++;
    }
    return result;
  };
  const emit = (code: number): void => {
    const length = width(next - 1);
    accumulator = accumulator * 2 ** length + code;
    bits += length;
    while (bits >= 8) {
      bits -= 8;
      bytes.push(Math.floor(accumulator / 2 ** bits));
      accumulator %= 2 ** bits;
    }
  };
  const reset = (): void => {
    table = new Map(Array.from({ length: 256 }, (_, byte) => [String.fromCodePoint(byte), byte]));
    next = 258;
  };
  reset();
  emit(256);
  let current = '';
  for (const byte of data) {
    const extended = current + String.fromCodePoint(byte);
    if (table.has(extended)) {
      current = extended;
      continue;
    }
    emit(table.get(current) ?? 0);
    if (next < 4096) {
      table.set(extended, next++);
    } else if (clearWhenFull) {
      emit(256);
      reset();
    }
    current = String.fromCodePoint(byte);
  }
  if (current !== '') {
    emit(table.get(current) ?? 0);
  }
  emit(257);
  if (bits > 0) {
    bytes.push(accumulator * 2 ** (8 - bits));
  }
  return Uint8Array.from(bytes);
};

// LZWDecode codes written as given, each 9 bits wide from the high-order bit (ISO 32000-1:2008, 7.4.4.2), the last byte padded with zeros.
const nineBitCodes = (codes: ReadonlyArray<number>): Uint8Array => {
  const bits = codes.map(code => code.toString(2).padStart(9, '0')).join('');
  const padded = bits.padEnd(Math.ceil(bits.length / 8) * 8, '0');
  return Uint8Array.from({ length: padded.length / 8 }, (_, index) => Number.parseInt(padded.slice(index * 8, index * 8 + 8), 2));
};

// The decode parameters of `predictor` with Colors 0, which ISO 32000-1:2008, 7.4.4.3, Table 8 does not allow.
const colorsZero = (predictor: number): Parameters => [
  ['Predictor', pdfInteger(predictor)],
  ['Colors', pdfInteger(0)],
];

// A test-side RunLengthDecode encoder (ISO 32000-1:2008, 7.4.5): repeats of 2 to 128 bytes as 257 - count and the byte, everything else in literal runs of at most 128, and 128 at the end.
const runLengthEncode = (data: Uint8Array): Uint8Array => {
  const output: Array<number> = [];
  let at = 0;
  while (at < data.length) {
    let repeat = 1;
    while (repeat < 128 && data[at + repeat] === data[at]) {
      repeat++;
    }
    if (repeat >= 2) {
      output.push(257 - repeat, data[at] ?? 0);
      at += repeat;
      continue;
    }
    let end = at + 1;
    while (end < data.length && end - at < 128 && data[end] !== data[end + 1]) {
      end++;
    }
    output.push(end - at - 1, ...data.subarray(at, end));
    at = end;
  }
  output.push(128);
  return Uint8Array.from(output);
};

// A test-side ASCIIHexDecode encoder (ISO 32000-1:2008, 7.4.2): two hexadecimal digits a byte, white space after every `spacing` digits, and > at the end.
const asciiHexEncode = (data: Uint8Array, spacing = 7): Uint8Array => {
  let text = '';
  let digits = 0;
  for (const byte of data) {
    for (const digit of byte.toString(16).padStart(2, '0')) {
      text += digit;
      digits++;
      if (digits % spacing === 0) {
        text += digits % 2 === 0 ? '\n' : ' ';
      }
    }
  }
  return latin1Bytes(`${text}>`);
};

// Two hexadecimal digits a byte with no white space, and `tail` after them.
const hex = (bytes: Uint8Array, tail = '>'): Uint8Array => latin1Bytes(`${[...bytes].map(byte => byte.toString(16).padStart(2, '0')).join('')}${tail}`);

interface Predictor {
  readonly predictor: number;
  readonly colors: number;
  readonly bits: number;
  readonly columns: number;
}

const predictorParameters = ({ predictor, colors, bits, columns }: Predictor): Parameters => [
  ['Predictor', pdfInteger(predictor)],
  ['Colors', pdfInteger(colors)],
  ['BitsPerComponent', pdfInteger(bits)],
  ['Columns', pdfInteger(columns)],
];

const predictorRowBytes = ({ colors, bits, columns }: Predictor): number => Math.ceil((colors * bits * columns) / 8);

// PNG Third Edition, 9.4: the Paeth predictor.
const paethOf = (left: number, above: number, upperLeft: number): number => {
  const estimate = left + above - upperLeft;
  const toLeft = Math.abs(estimate - left);
  const toAbove = Math.abs(estimate - above);
  const toUpperLeft = Math.abs(estimate - upperLeft);
  if (toLeft <= toAbove && toLeft <= toUpperLeft) {
    return left;
  }
  return toAbove <= toUpperLeft ? above : upperLeft;
};

// A test-side PNG predictor encoder (ISO 32000-1:2008, 7.4.4.4): each row, the last one possibly partial, tagged by turns with the types 0 to 4 starting at `firstTag`, holding each byte less its prediction from the original bytes.
const pngEncode = (data: Uint8Array, predictor: Predictor, firstTag = 0): Uint8Array => {
  const size = predictorRowBytes(predictor);
  const bytesPerPixel = Math.max(1, Math.ceil((predictor.colors * predictor.bits) / 8));
  const output: Array<number> = [];
  for (let start = 0, row = 0; start < data.length; start += size, row++) {
    const tag = (firstTag + row) % 5;
    output.push(tag);
    for (let index = 0; index < size && start + index < data.length; index++) {
      const left = index >= bytesPerPixel ? (data[start + index - bytesPerPixel] ?? 0) : 0;
      const above = row > 0 ? (data[start - size + index] ?? 0) : 0;
      const upperLeft = row > 0 && index >= bytesPerPixel ? (data[start - size + index - bytesPerPixel] ?? 0) : 0;
      const prediction = [0, left, above, Math.floor((left + above) / 2), paethOf(left, above, upperLeft)][tag] ?? 0;
      output.push((256 + (data[start + index] ?? 0) - prediction) % 256);
    }
  }
  return Uint8Array.from(output);
};

const componentOf = (row: Uint8Array, index: number, bits: number): number => {
  if (bits === 16) {
    return (row[index * 2] ?? 0) * 256 + (row[index * 2 + 1] ?? 0);
  }
  const bit = index * bits;
  return Math.floor((row[Math.floor(bit / 8)] ?? 0) / 2 ** (8 - bits - (bit % 8))) % 2 ** bits;
};

const setComponent = (row: Uint8Array, index: number, bits: number, value: number): void => {
  if (bits === 16) {
    row[index * 2] = Math.floor(value / 256);
    row[index * 2 + 1] = value % 256;
    return;
  }
  const bit = index * bits;
  const shift = 8 - bits - (bit % 8);
  const byte = Math.floor(bit / 8);
  const current = row[byte] ?? 0;
  row[byte] = current - (Math.floor(current / 2 ** shift) % 2 ** bits) * 2 ** shift + value * 2 ** shift;
};

// A test-side TIFF Predictor 2 encoder (ISO 32000-1:2008, 7.4.4.4, NOTE 1): each component of a row less the same component of the sample to its left; a trailing partial row is encoded as far as its whole components go, and the part of a 16-bit component after them is left as it is.
const tiffEncode = (data: Uint8Array, predictor: Predictor): Uint8Array => {
  const size = predictorRowBytes(predictor);
  const output = Uint8Array.from(data);
  const { colors, bits, columns } = predictor;
  for (let start = 0; start < data.length; start += size) {
    const original = data.subarray(start, start + size);
    const row = output.subarray(start, start + size);
    const components = Math.min(colors * columns, Math.floor((original.length * 8) / bits));
    for (let index = colors; index < components; index++) {
      setComponent(row, index, bits, (2 ** bits + componentOf(original, index, bits) - componentOf(original, index - colors, bits)) % 2 ** bits);
    }
  }
  return output;
};

/** One filter of a generated chain, with its encoder. */
interface Spec {
  readonly link: Link;
  readonly encode: (data: Uint8Array) => Uint8Array;
}

const predictorArbitrary: fc.Arbitrary<Predictor | undefined> = fc.option(
  fc.record({
    predictor: fc.constantFrom(2, 10, 11, 12, 13, 14, 15),
    colors: fc.integer({ min: 1, max: 4 }),
    bits: fc.constantFrom(1, 2, 4, 8, 16),
    columns: fc.integer({ min: 1, max: 9 }),
  }),
  { nil: undefined },
);

const predict = (data: Uint8Array, predictor: Predictor | undefined, firstTag: number): Uint8Array => {
  if (predictor === undefined) {
    return data;
  }
  return predictor.predictor === 2 ? tiffEncode(data, predictor) : pngEncode(data, predictor, firstTag);
};

// The filters of a generated chain, each FlateDecode and LZWDecode filter with a predictor that `predictors` gives.
const specsWith = (predictors: fc.Arbitrary<Predictor | undefined>): fc.Arbitrary<Spec> =>
  fc.oneof(
    fc.record({ predictor: predictors, tag: fc.nat(4), name: fc.constantFrom('FlateDecode', 'Fl') }).map(({ predictor, tag, name }): Spec => ({
      link: { name, parameters: predictor === undefined ? undefined : predictorParameters(predictor) },
      encode: data => deflateZlib(predict(data, predictor, tag)),
    })),
    fc
      .record({ predictor: predictors, tag: fc.nat(4), early: fc.constantFrom<0 | 1>(0, 1), clear: fc.boolean() })
      .map(({ predictor, tag, early, clear }): Spec => ({
        link: { name: 'LZWDecode', parameters: [['EarlyChange', pdfInteger(early)], ...(predictor === undefined ? [] : predictorParameters(predictor))] },
        encode: data => lzwEncode(predict(data, predictor, tag), early, clear),
      })),
    fc.constant<Spec>({ link: { name: 'RunLengthDecode' }, encode: runLengthEncode }),
    fc.integer({ min: 1, max: 9 }).map((spacing): Spec => ({ link: { name: 'AHx' }, encode: data => asciiHexEncode(data, spacing) })),
    fc.constant<Spec>({ link: { name: 'ASCII85Decode' }, encode: encodeAscii85 }),
  );

const specArbitrary = specsWith(predictorArbitrary);

// A chain of one to four filters, possibly after the identity Crypt filter, and its data encoded from the last filter to the first.
const chainArbitrary = fc.record({
  data: fc.uint8Array({ maxLength: 1500 }),
  specs: fc.array(specArbitrary, { minLength: 1, maxLength: 4 }),
  crypt: fc.boolean(),
});

// One filter without a predictor, which decodes as a single stage, possibly after the identity Crypt filter.
const singleStageArbitrary = fc.record({
  data: fc.uint8Array({ maxLength: 1500 }),
  specs: fc.tuple(specsWith(fc.constant(undefined))),
  crypt: fc.boolean(),
});

const encodeChain = (data: Uint8Array, specs: ReadonlyArray<Spec>): Uint8Array => specs.toReversed().reduce((bytes, spec) => spec.encode(bytes), data);

const linksOf = (specs: ReadonlyArray<Spec>, crypt: boolean): ReadonlyArray<Link> => [...(crypt ? [{ name: 'Crypt' }] : []), ...specs.map(({ link }) => link)];

// Bytes that compress and repeat in places and not in others, from the MINSTD linear congruential generator, whose products stay below 2^53.
const sampleData = (length: number, seed: number): Uint8Array => {
  const data = new Uint8Array(length);
  let state = seed;
  for (let index = 0; index < length; index++) {
    state = (state * 48_271) % 2_147_483_647;
    data[index] = Math.floor(index / 997) % 3 === 0 ? (index >> 5) % 7 : Math.floor(state / 65_536) % 256;
  }
  return data;
};

// Between minLength and maxLength pseudo-random bytes masked with mask, drawn from a length and a seed.
const seeded = (minLength: number, maxLength: number, mask: number): fc.Arbitrary<Uint8Array> =>
  fc
    .tuple(fc.integer({ min: minLength, max: maxLength }), fc.nat({ max: 0xff_ff_ff_ff }))
    .map(([length, seed]) => seededBytes(length, seed).map(byte => byte & mask));

// A chain of `count` RunLengthDecode filters: 128 alone is no data, so any number of them decodes it to nothing.
const runs = (count: number): ReadonlyArray<Link> => Array.from({ length: count }, () => ({ name: 'RL' }));

// ASCIIHexDecode text whose `count` decoded bytes are `first` and then filler, followed by a character that is not a hexadecimal digit, which ends that filter with an error after them at offset 2 × count.
const failingAfter = (first: string, count: number): Uint8Array =>
  latin1Bytes(`${[...latin1Bytes(first.padEnd(count, '0'))].map(byte => byte.toString(16)).join('')}G>`);

/** The data a filter of a two-stage chain encodes, and how that filter reads it. */
interface Layer {
  readonly link: Link;
  readonly encoded: Uint8Array;
  /** The bytes of its input the filter reads before it ends or fails, or Infinity when it reads on to the end of its input. */
  readonly stop: number;
  readonly fails: boolean;
  /** The bytes the filter has written once it has read the first `length` bytes of its input, below `stop`. */
  readonly written: (length: number) => Uint8Array;
}

type LayerKind = 'AHx' | 'RL' | 'Fl';

// The pieces `data` splits into, each of at most `size` bytes.
const piecesOf = (data: Uint8Array, size: number): ReadonlyArray<Uint8Array> =>
  Array.from({ length: Math.ceil(data.length / size) }, (_, index) => data.subarray(index * size, (index + 1) * size));

// `data` encoded by a filter of `kind` and closed by its end of data, or by damage it fails on when `fails`, or for RunLengthDecode by nothing when `fails` is undefined: ASCIIHexDecode with no white space, then > or G (ISO 32000-1:2008, 7.4.2); RunLengthDecode as literal runs of at most `size` bytes, then 128 or a literal run that the data ends inside (7.4.5); FlateDecode as stored blocks of at most `size` bytes after the zlib header 78 01, then a last empty stored block and the Adler-32, or a block of the reserved type 11 (RFC 1950, 2.2; RFC 1951, 3.2.3 and 3.2.4). The written bytes count only what the filter writes once its input is in: a pair of digits, a whole run, or the stored bytes present.
const layerOf = (kind: LayerKind, data: Uint8Array, size: number, fails: boolean | undefined): Layer => {
  const pieces = piecesOf(data, size);
  if (kind === 'AHx') {
    const encoded = hex(data, fails === true ? 'G' : '>');
    return { link: { name: 'AHx' }, encoded, stop: encoded.length, fails: fails === true, written: length => data.subarray(0, Math.floor(length / 2)) };
  }
  if (kind === 'RL') {
    const runs = pieces.map(piece => [piece.length - 1, ...piece]);
    const end = fails === undefined ? [] : fails ? [5, 1, 2] : [128];
    const encoded = Uint8Array.from([...runs.flat(), ...end]);
    return {
      link: { name: 'RL' },
      encoded,
      stop: fails === false ? encoded.length : Number.POSITIVE_INFINITY,
      fails: false,
      written: length => {
        let at = 0;
        let whole = 0;
        for (const run of runs) {
          at += run.length;
          if (at <= length) {
            whole += run.length - 1;
          }
        }
        return data.subarray(0, whole);
      },
    };
  }
  const check = adler32(data);
  const blocks = pieces.map(piece => [0x00, piece.length, 0x00, 255 - piece.length, 0xff, ...piece]);
  const end = fails === true ? [0x07] : [0x01, 0x00, 0x00, 0xff, 0xff, check >>> 24, (check >>> 16) & 0xff, (check >>> 8) & 0xff, check & 0xff];
  const encoded = Uint8Array.from([0x78, 0x01, ...blocks.flat(), ...end]);
  return {
    link: { name: 'Fl' },
    encoded,
    // The inflater reads one byte past the Adler-32 to find data after it.
    stop: fails === true ? encoded.length : encoded.length + 1,
    fails: fails === true,
    written: length => {
      let at = 2;
      let present = 0;
      for (const block of blocks) {
        present += Math.max(0, Math.min(length - at - 5, block.length - 5));
        at += block.length;
      }
      return data.subarray(0, present);
    },
  };
};

// A later filter's data, possibly followed by bytes it does not read, cut at a position, for an earlier filter to encode.
const twoStageArbitrary = fc.record({
  data: fc.uint8Array({ maxLength: 30 }),
  later: fc.constantFrom<LayerKind>('AHx', 'RL', 'Fl'),
  laterFails: fc.constantFrom<boolean | undefined>(false, true, undefined),
  after: fc.uint8Array({ maxLength: 6 }),
  cut: fc.nat(),
  earlier: fc.constantFrom<LayerKind>('AHx', 'RL', 'Fl'),
  size: fc.integer({ min: 1, max: 9 }),
});

describe('undecodableFilter', () => {
  it.each([
    [['FlateDecode', 'LZWDecode', 'ASCIIHexDecode', 'ASCII85Decode', 'RunLengthDecode', 'Crypt'], undefined],
    [['DCTDecode'], undefined],
    [['ASCIIHexDecode', 'DCTDecode'], undefined],
    // The JPEG decoder reads its data whole and decodes it to samples, so no filter can follow it.
    [['DCTDecode', 'FlateDecode'], 'DCTDecode'],
    [['ASCIIHexDecode', 'DCTDecode', 'FlateDecode'], 'DCTDecode'],
    [['FlateDecode', 'JPXDecode'], 'JPXDecode'],
    [['JBIG2Decode'], 'JBIG2Decode'],
    [['CCITTFaxDecode', 'JPXDecode'], 'CCITTFaxDecode'],
    [['ASCIIHexDecode', 'Unknown'], 'Unknown'],
  ])('names the first filter of %j that keeps it from being read as rows: %s', (names, expected) => {
    expect(undecodableFilter(names)).toBe(expected);
  });
});

describe('streamedChunks', () => {
  describe('properties', () => {
    it('yields what decodeStream gives, charged what it charges less the encoded length and the items of the filter arrays, for chains of up to four filters', async () => {
      await fc.assert(
        fc.property(chainArbitrary, cutPositions, ({ data, specs, crypt }, cuts) => {
          const encoded = encodeChain(data, specs);
          const stream = streamOf(atCuts(encoded, cuts), linksOf(specs, crypt));
          const whole = decodeWhole(stream);
          const streamed = decodeStreamed(stream);
          expect(whole.error).toBeUndefined();
          expect(whole.bytes).toStrictEqual(data);
          expect(streamed.error).toBeUndefined();
          expect(streamed.bytes).toStrictEqual(data);
          expect(streamed.charged).toBe(whole.charged - encoded.length - itemsCharge(linksOf(specs, crypt)));
        }),
      );
    });

    it('throws the error class, reason and offset decodeStream throws for damaged data through a single filter without a predictor, and yields its bytes and warnings when it throws none', async () => {
      await fc.assert(
        fc.property(singleStageArbitrary, fc.nat(), fc.option(fc.nat(255), { nil: undefined }), ({ data, specs, crypt }, position, replacement) => {
          const encoded = encodeChain(data, specs);
          const at = position % (encoded.length + 1);
          // Either the data is cut at `at`, or the byte there is replaced.
          const damaged = replacement === undefined ? encoded.subarray(0, at) : Uint8Array.from(encoded, (byte, index) => (index === at ? replacement : byte));
          const stream = streamOf(damaged, linksOf(specs, crypt));
          const whole = decodeWhole(stream);
          const streamed = decodeStreamed(stream);
          // decodeStream gives no bytes when it throws, so the bytes are compared only when it does not.
          const compared = whole.error === undefined;
          expect({ failure: failure(streamed.error), bytes: compared ? streamed.bytes : undefined, warnings: streamed.warnings }).toStrictEqual({
            failure: failure(whole.error),
            bytes: compared ? whole.bytes : undefined,
            warnings: whole.warnings,
          });
        }),
      );
    });
    it('marks the errors of FlateDecode, RunLengthDecode and ASCII85Decode data cut at every position as data that ends inside an element, and of data with a byte replaced as decodeStream marks them', async () => {
      await fc.assert(
        fc.property(
          fc.uint8Array({ maxLength: 200 }),
          fc.constantFrom('FlateDecode', 'RunLengthDecode', 'ASCII85Decode'),
          fc.nat(255),
          cutPositions,
          (data, name, replacement, cuts) => {
            const encoded = name === 'FlateDecode' ? deflateZlib(data) : name === 'RunLengthDecode' ? runLengthEncode(data) : encodeAscii85(data);
            // The cut positions whose error is not marked, which none should be.
            const unmarked: Array<number> = [];
            for (let at = 0; at <= encoded.length; at++) {
              const cut = encoded.subarray(0, at);
              const replaced = Uint8Array.from(encoded, (byte, index) => (index === at ? replacement : byte));
              for (const damaged of [cut, replaced]) {
                // decodeStream's decoders over the data in one array and in spans, and the streamed decoders, FlateDecode's after ASCIIHexDecode, since a first FlateDecode stage runs decodeStream's inflater.
                const contiguous = decodeWhole(streamOf(damaged, [{ name }]));
                const whole = decodeWhole(streamOf(atCuts(damaged, cuts), [{ name }]));
                const streamed = decodeStreamed(
                  streamOf(name === 'FlateDecode' ? hex(damaged) : damaged, [...(name === 'FlateDecode' ? [{ name: 'AHx' }] : []), { name }]),
                );
                const marked = (error: unknown) => ({ failure: failure(error), truncated: isTruncatedInput(error) });
                expect([marked(contiguous.error), marked(streamed.error)]).toStrictEqual([marked(whole.error), marked(whole.error)]);
                if (damaged === cut && whole.error !== undefined && !isTruncatedInput(whole.error)) {
                  unmarked.push(at);
                }
              }
            }
            expect(unmarked).toStrictEqual([]);
          },
        ),
      );
    });

    it("throws the first failure in streaming order through two filters: the later filter's own, none where it ends first, or the earlier filter's once the later has read all of that filter's output", async () => {
      await fc.assert(
        fc.property(twoStageArbitrary, ({ data, later, laterFails, after, cut, earlier, size }) => {
          const second = layerOf(later, data, size, laterFails);
          // Bytes after the later filter's data only where it reads no further than its own end or failure.
          const input = concat([second.encoded, Number.isFinite(second.stop) ? after : new Uint8Array()]);
          const length = cut % (input.length + 1);
          const output = input.subarray(0, length);
          const secondAlone = decodeWhole(streamOf(output, [second.link]));
          // Each case runs with an earlier filter that ends after `output` and with one that fails after it, so the later filter's own failure is also checked against a failing earlier filter.
          for (const earlierFails of [false, true]) {
            const first = layerOf(earlier, output, size, earlierFails);
            // The oracle decodes the earlier filter whole, which outputs `output` and then ends or fails, and the later filter over that output alone.
            const firstWhole = decodeWhole(streamOf(first.encoded, [first.link]));
            expect(firstWhole.error === undefined ? firstWhole.bytes : undefined).toStrictEqual(earlierFails ? undefined : output);
            const needsMore =
              firstWhole.error === undefined
                ? { bytes: secondAlone.error === undefined ? secondAlone.bytes : second.written(length), failure: failure(secondAlone.error) }
                : { bytes: second.written(length), failure: failure(firstWhole.error) };
            const expected = length >= second.stop ? { bytes: data, failure: second.fails ? failure(secondAlone.error) : undefined } : needsMore;
            const streamed = decodeStreamed(streamOf(first.encoded, [first.link, second.link]));
            expect({ bytes: streamed.bytes, failure: failure(streamed.error) }).toStrictEqual(expected);
          }
        }),
      );
    });

    it('decodes LZWDecode data as decodeStream does through a full table, with either EarlyChange, whole or damaged', async () => {
      // Up to 12,000 unstructured bytes fill the 4,096-entry table; a block of 4,500 to 6,000 such bytes written twice fills it and then reads entries made just before it filled; bytes of two values build long entries and codes that define the entry they name.
      const bytes = fc.oneof(
        seeded(0, 12_000, 255),
        seeded(4500, 6000, 255).map(block => Uint8Array.from([...block, ...block])),
        seeded(0, 2000, 1),
      );
      const damage = fc.option(fc.tuple(fc.nat(), fc.option(fc.nat(255), { nil: undefined })), { nil: undefined });
      await fc.assert(
        fc.property(bytes, fc.constantFrom<0 | 1>(0, 1), fc.boolean(), damage, cutPositions, (data, early, clear, damaged, cuts) => {
          const encoded = lzwEncode(data, early, clear);
          // Either the data is cut at `at`, or the byte there is replaced.
          const at = damaged === undefined ? encoded.length : damaged[0] % (encoded.length + 1);
          const replacement = damaged?.[1];
          const input = replacement === undefined ? encoded.subarray(0, at) : Uint8Array.from(encoded, (byte, index) => (index === at ? replacement : byte));
          const stream = streamOf(atCuts(input, cuts), [{ name: 'LZWDecode', parameters: [['EarlyChange', pdfInteger(early)]] }]);
          const whole = decodeWhole(stream);
          const streamed = decodeStreamed(stream);
          // decodeStream gives no bytes when it throws, so the bytes are compared only when it does not.
          const compared = whole.error === undefined;
          expect({ failure: failure(streamed.error), bytes: compared ? streamed.bytes : undefined }).toStrictEqual({
            failure: failure(whole.error),
            bytes: compared ? whole.bytes : undefined,
          });
        }),
      );
    });
  });

  describe('damaged data', () => {
    // One input for each way a filter's data can be damaged, with the offset decodeStream reports for it; the zlib header 78 01 comes before each deflate block, and FlateDecode offsets count from the byte after it.
    it.each<readonly [string, ReadonlyArray<Link>, Uint8Array, number]>([
      ['an ASCIIHexDecode character that is not a digit', [{ name: 'AHx' }], latin1Bytes('12G4>'), 2],
      ['an ASCII85Decode z inside a group', [{ name: 'A85' }], latin1Bytes('9jzqo~>'), 2],
      ['an ASCII85Decode character outside ! to u', [{ name: 'A85' }], latin1Bytes('9jqo^v~>'), 5],
      ['an ASCII85Decode group past 2^32 - 1', [{ name: 'A85' }], latin1Bytes('s8W-"~>'), 4],
      ['a final ASCII85Decode group of one character', [{ name: 'A85' }], latin1Bytes('9~>'), 3],
      ['a final ASCII85Decode group past 2^32 - 1', [{ name: 'A85' }], latin1Bytes('s8~>'), 4],
      ['RunLengthDecode data that ends inside a literal run', [{ name: 'RL' }], Uint8Array.of(1, 9), 0],
      ['RunLengthDecode data that ends inside a repeated run', [{ name: 'RL' }], Uint8Array.of(200), 0],
      // The 9-bit codes 256, a clear, and 300, which names no entry of the table.
      ['an LZWDecode code that is not in the table', [{ name: 'LZW' }], Uint8Array.of(0x80, 0x4b, 0x00), 2],
      ['a zlib header of one byte', [{ name: 'Fl' }], Uint8Array.of(0x78), 1],
      ['a zlib header whose compression method is 9', [{ name: 'Fl' }], Uint8Array.of(0x79, 0x18, 0x03, 0x00), 0],
      ['the reserved block type 11', [{ name: 'Fl' }], Uint8Array.of(0x78, 0x01, 0x07), 1],
      ['a stored block whose NLEN is not the complement of LEN', [{ name: 'Fl' }], Uint8Array.of(0x78, 0x01, 0x01, 0x03, 0x00, 0xfd, 0xff, 1, 2, 3), 5],
      ['a stored block holding 3 of its 10 bytes', [{ name: 'Fl' }], Uint8Array.of(0x78, 0x01, 0x01, 0x0a, 0x00, 0xf5, 0xff, 1, 2, 3), 8],
      // A fixed block's header and five of the eight bits of the code for the literal 0 (RFC 1951, 3.2.6).
      ['a fixed Huffman code cut short', [{ name: 'Fl' }], Uint8Array.of(0x78, 0x01, 0x63), 1],
      // A fixed block whose first code is the length 3 at distance 1, before any byte is output.
      ['a match before any output', [{ name: 'Fl' }], Uint8Array.of(0x78, 0x01, 0x03, 0x02, 0x00), 2],
      [
        'an unknown PNG predictor tag',
        [{ name: 'Fl', parameters: predictorParameters({ predictor: 12, colors: 1, bits: 8, columns: 2 }) }],
        deflateZlib(Uint8Array.of(7, 0, 0)),
        0,
      ],
    ])('throws ParseError stream-data at the offset decodeStream gives for %s', (_name, links, data, offset) => {
      const stream = streamOf(data, links);
      const expected = { type: 'ParseError', reason: 'stream-data', offset };
      expect(failure(decodeWhole(stream).error)).toStrictEqual(expected);
      expect(failure(decodeStreamed(stream).error)).toStrictEqual(expected);
    });
  });

  describe('chunk boundaries', () => {
    const data = sampleData(200_003, 7);
    const chains: ReadonlyArray<readonly [string, ReadonlyArray<Link>, Uint8Array]> = [
      ['ASCIIHexDecode then FlateDecode', [{ name: 'AHx' }, { name: 'Fl' }], asciiHexEncode(deflateZlib(data), 3)],
      ['ASCII85Decode then LZWDecode', [{ name: 'A85' }, { name: 'LZW' }], encodeAscii85(lzwEncode(data, 1))],
      [
        'RunLengthDecode then FlateDecode with a PNG predictor of 7-byte rows',
        [
          { name: 'RL' },
          {
            name: 'Fl',
            parameters: predictorParameters({ predictor: 15, colors: 7, bits: 8, columns: 1 }),
          },
        ],
        runLengthEncode(deflateZlib(pngEncode(data, { predictor: 15, colors: 7, bits: 8, columns: 1 }, 1))),
      ],
      ['FlateDecode then ASCIIHexDecode', [{ name: 'Fl' }, { name: 'AHx' }], deflateZlib(asciiHexEncode(data, 5))],
      [
        'LZWDecode with EarlyChange 0 and TIFF Predictor 2 then ASCII85Decode',
        [
          { name: 'LZW', parameters: [['EarlyChange', pdfInteger(0)], ...predictorParameters({ predictor: 2, colors: 3, bits: 16, columns: 11 })] },
          { name: 'A85' },
        ],
        lzwEncode(tiffEncode(encodeAscii85(data), { predictor: 2, colors: 3, bits: 16, columns: 11 }), 0),
      ],
      ['FlateDecode then FlateDecode', [{ name: 'Fl' }, { name: 'Fl' }], deflateZlib(deflateZlib(data, { level: 0 }))],
    ];

    it.each(chains)('decodes %s across 64 KiB chunks as decodeStream does', (_, links, encoded) => {
      const stream = streamOf(encoded, links);
      const whole = decodeWhole(stream);
      const streamed = decodeStreamed(stream);
      expect(streamed.error).toBeUndefined();
      expect(streamed.bytes).toStrictEqual(data);
      expect(whole.bytes).toStrictEqual(data);
      expect(streamed.charged).toBe(whole.charged - encoded.length - itemsCharge(links));
    });

    it.each(chains)(
      'throws for %s cut or changed three quarters what decodeStream throws, where a filter that ends reads its input on',
      (_, links, encoded) => {
        const at = Math.floor((encoded.length * 3) / 4);
        for (const damaged of [encoded.subarray(0, at), Uint8Array.from(encoded, (byte, index) => (index === at ? byte ^ 0x5a : byte))]) {
          const stream = streamOf(damaged, links);
          const whole = decodeWhole(stream);
          const streamed = decodeStreamed(stream, { readOn: true });
          const compared = whole.error === undefined;
          expect({ failure: failure(streamed.error), bytes: compared ? streamed.bytes : undefined, warnings: streamed.warnings }).toStrictEqual({
            failure: failure(whole.error),
            bytes: compared ? whole.bytes : undefined,
            warnings: whole.warnings,
          });
        }
      },
    );
  });

  describe('each filter', () => {
    it('decodes ASCIIHexDecode, skipping white space, stopping at > and padding an odd final digit with 0', () => {
      expect(decodeStreamed(streamOf(latin1Bytes('41 4\n2 4>43'), [{ name: 'ASCIIHexDecode' }])).bytes).toStrictEqual(Uint8Array.of(0x41, 0x42, 0x40));
    });

    it('decodes ASCII85Decode with z, a final partial group and data after ~>', () => {
      // "9jqo^" is "Man ", and "/c" a final group of one byte, "."
      expect(decodeStreamed(streamOf(latin1Bytes('9jqo^ z/c~>!!'), [{ name: 'A85' }])).bytes).toStrictEqual(
        Uint8Array.of(0x4d, 0x61, 0x6e, 0x20, 0, 0, 0, 0, 0x2e),
      );
    });

    it('decodes an ASCII85Decode group of 2^32 − 1 and refuses one of 2^32 at the character that completes it (ISO 32000-1:2008, 7.4.3)', () => {
      // s8W-! is 82 × 85^4 + 23 × 85^3 + 54 × 85^2 + 12 × 85 + 0 = 4,294,967,295, the bytes FF FF FF FF; s8W-" is one more, and its fifth character is at offset 4.
      const largest = streamOf(latin1Bytes('s8W-!~>'), [{ name: 'A85' }]);
      const past = streamOf(latin1Bytes('s8W-"~>'), [{ name: 'A85' }]);
      expect(decodeStreamed(largest)).toStrictEqual({ bytes: Uint8Array.of(0xff, 0xff, 0xff, 0xff), error: undefined, charged: 4, warnings: [] });
      const refused = decodeStreamed(past);
      expect(refused.bytes).toStrictEqual(new Uint8Array());
      expect(refused.error).toBeInstanceOf(ParseError);
      expect(refused.error).toStrictEqual(expect.objectContaining({ offset: 4 }));
      expect(failure(refused.error)).toStrictEqual(failure(decodeWhole(past).error));
    });

    it('decodes RunLengthDecode literal and repeated runs and stops at 128', () => {
      expect(decodeStreamed(streamOf(Uint8Array.of(1, 7, 8, 254, 9, 128, 0, 5), [{ name: 'RL' }])).bytes).toStrictEqual(Uint8Array.of(7, 8, 9, 9, 9));
    });

    it('decodes a FlateDecode stage after another whose fixed block copies back into the stored block before it', () => {
      // RFC 1951, 3.2.4 to 3.2.6: a zlib header, a stored block of "abcdef", then a final fixed block of symbol 260 (length 6), distance code 4 with extra bit 1 (distance 6) and end of block 256, packed from the least significant bit, with no trailer.
      const fixed = [1, 1, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0];
      const packed = Array.from({ length: Math.ceil(fixed.length / 8) }, (_, byte) =>
        fixed.slice(byte * 8, byte * 8 + 8).reduce((value, bit, index) => value + bit * 2 ** index, 0),
      );
      const zlib = Uint8Array.of(0x78, 0x01, 0x00, 6, 0, 0xf9, 0xff, ...latin1Bytes('abcdef'), ...packed);
      const stream = streamOf(asciiHexEncode(zlib), [{ name: 'AHx' }, { name: 'Fl' }]);
      expect(decodeStreamed(stream).bytes).toStrictEqual(latin1Bytes('abcdefabcdef'));
      expect(decodeWhole(stream).bytes).toStrictEqual(latin1Bytes('abcdefabcdef'));
    });

    it('decodes LZWDecode with either EarlyChange through a full table of 4,096 entries', () => {
      const data = sampleData(30_000, 3);
      for (const early of [0, 1] as const) {
        for (const clear of [true, false]) {
          const stream = streamOf(lzwEncode(data, early, clear), [{ name: 'LZW', parameters: [['EarlyChange', pdfInteger(early)]] }]);
          expect(decodeStreamed(stream).bytes).toStrictEqual(data);
        }
      }
    });

    it('fails on LZWDecode data read with the other EarlyChange as decodeStream does, after the codes before the widths part', () => {
      const data = sampleData(5000, 5);
      const stream = streamOf(lzwEncode(data, 1), [{ name: 'LZW', parameters: [['EarlyChange', pdfInteger(0)]] }]);
      const streamed = decodeStreamed(stream);
      expect(streamed.error).toBeInstanceOf(ParseError);
      expect(failure(streamed.error)).toStrictEqual(failure(decodeWhole(stream).error));
      // The two settings agree on every code read while the table is more than one entry short of 512, each of which gives at least one byte.
      expect(streamed.bytes.subarray(0, 250)).toStrictEqual(data.subarray(0, 250));
    });

    it('passes data through the identity Crypt filter and decodes the filters after it', () => {
      const stream = streamOf(deflateZlib(Uint8Array.of(1, 2, 3)), [{ name: 'Crypt', parameters: [['Name', pdfName('Identity')]] }, { name: 'Fl' }]);
      expect(decodeStreamed(stream).bytes).toStrictEqual(Uint8Array.of(1, 2, 3));
    });

    it('yields the data unchanged with no filter', () => {
      const data = Uint8Array.of(5, 6, 7, 8);
      expect(decodeStreamed(streamOf(atCuts(data, [1]), [])).bytes).toStrictEqual(data);
    });
  });

  describe('predictors', () => {
    // PNG Up rows of four columns (a tag byte, then the difference from the row above) and the bytes they decode to.
    const upRows = [2, 1, 0, 16, 0, 2, 0, 0, 58, 0];
    const upDecoded = [1, 0, 16, 0, 1, 0, 74, 0];

    it('undoes a PNG predictor row by row from the row above, its parameters read through deref', () => {
      expect(decodeStreamed(streamOf(deflateZlib(Uint8Array.from(upRows)), [{ name: 'Fl', parameters: pdfReference(20, 0) }])).bytes).toStrictEqual(
        Uint8Array.from(upDecoded),
      );
    });

    it('undoes a partial last PNG row as far as it goes, and yields nothing for a last row of only its tag', () => {
      expect(decodeStreamed(streamOf(deflateZlib(Uint8Array.of(...upRows, 2, 5, 1)), [{ name: 'Fl', parameters: pdfReference(20, 0) }])).bytes).toStrictEqual(
        Uint8Array.of(...upDecoded, 6, 1),
      );
      expect(decodeStreamed(streamOf(deflateZlib(Uint8Array.of(...upRows, 1)), [{ name: 'Fl', parameters: pdfReference(20, 0) }])).bytes).toStrictEqual(
        Uint8Array.from(upDecoded),
      );
    });

    it('undoes each PNG type with each bit depth as decodeStream does', () => {
      const data = sampleData(1000, 11);
      for (const bits of [1, 2, 4, 8, 16]) {
        const predictor = { predictor: 10, colors: 3, bits, columns: 13 };
        const stream = streamOf(deflateZlib(pngEncode(data, predictor, 0)), [{ name: 'Fl', parameters: predictorParameters(predictor) }]);
        expect(decodeStreamed(stream).bytes).toStrictEqual(data);
        expect(decodeWhole(stream).bytes).toStrictEqual(data);
      }
    });

    it('undoes TIFF Predictor 2 for each bit depth, and a trailing partial row as far as its whole components go, as decodeStream does', () => {
      // 1,001 bytes end in a partial row for each depth: of 35 bytes at 16 bits, 17 whole components and a byte.
      const data = sampleData(1001, 13);
      for (const bits of [1, 2, 4, 8, 16]) {
        const predictor = { predictor: 2, colors: 3, bits, columns: 7 };
        const stream = streamOf(lzwEncode(tiffEncode(data, predictor), 1), [{ name: 'LZW', parameters: predictorParameters(predictor) }]);
        expect(decodeStreamed(stream).bytes).toStrictEqual(data);
        expect(decodeWhole(stream).bytes).toStrictEqual(data);
      }
    });

    it('refuses a predictor row longer than maxPredictorRowBytes with ResourceLimitError predictor-row-bytes before reading its input, and reads one at it', () => {
      // PNG Up rows of four columns, after ASCIIHexDecode, whose stage would charge its output if the predictor read it.
      const stream = streamOf(new TextEncoder().encode(`${deflateZlib(Uint8Array.from(upRows)).toHex()}>`), [
        { name: 'AHx' },
        { name: 'Fl', parameters: pdfReference(20, 0) },
      ]);
      const atLimit = decodeStreamed(stream, { maxPredictorRowBytes: 4 });
      const past = decodeStreamed(stream, { maxPredictorRowBytes: 3 });
      expect(atLimit.bytes).toStrictEqual(Uint8Array.from(upDecoded));
      expect(past.error).toBeInstanceOf(ResourceLimitError);
      expect({ error: failure(past.error), bytes: past.bytes, charged: past.charged }).toStrictEqual({
        error: { type: 'ResourceLimitError', reason: 'predictor-row-bytes' },
        bytes: new Uint8Array(),
        charged: 0,
      });
    });

    it('refuses predictor 3 with UnsupportedFeatureError stream-filter and Colors 0 with a PNG predictor with ParseError stream-filter, before the data is inflated', () => {
      const data = deflateZlib(Uint8Array.of(1, 2));
      const three = streamOf(data, [{ name: 'Fl', parameters: [['Predictor', pdfInteger(3)]] }]);
      const refused = decodeStreamed(three);
      expect(refused.error).toBeInstanceOf(UnsupportedFeatureError);
      expect(refused.error).toStrictEqual(expect.objectContaining({ reason: 'stream-filter' }));
      // Neither decoder inflates the data before it refuses the predictor, so decodeStream charges only the encoded bytes and the items.
      expect(refused.charged).toBe(0);
      expect(decodeWhole(three).charged).toBe(data.length + itemsCharge([{ name: 'Fl' }]));
      const colors = decodeStreamed(
        streamOf(data, [
          {
            name: 'Fl',
            parameters: [
              ['Predictor', pdfInteger(12)],
              ['Colors', pdfInteger(0)],
            ],
          },
        ]),
      );
      expect(colors.error).toBeInstanceOf(ParseError);
      expect(colors.error).toStrictEqual(expect.objectContaining({ reason: 'stream-filter' }));
      // A PNG predictor's parameters are refused before the data is inflated, so nothing is charged.
      expect(colors.charged).toBe(0);
    });

    it('refuses Predictor 2, 9 and 10 for their parameters before the data is inflated, as decodeStream does (ISO 32000-1:2008, 7.4.4.4, Table 10)', () => {
      const data = deflateZlib(Uint8Array.of(1, 2));
      // A zlib header whose check bits are wrong (RFC 1950, 2.2): 0x7801 is a multiple of 31, 0x7802 is not.
      const damaged = Uint8Array.of(0x78, 0x02, 0x03, 0x00);
      const refusal = { type: 'ParseError', reason: 'stream-filter', offset: 0 };
      const inflaterError = failure(decodeStreamed(streamOf(damaged, [{ name: 'Fl' }])).error);
      expect(inflaterError).toStrictEqual({ type: 'ParseError', reason: 'stream-data', offset: 0 });
      for (const predictor of [2, 9, 10]) {
        const intact = decodeStreamed(streamOf(data, [{ name: 'Fl', parameters: colorsZero(predictor) }]));
        const damagedStream = streamOf(damaged, [{ name: 'Fl', parameters: colorsZero(predictor) }]);
        expect([failure(intact.error), intact.charged, failure(decodeStreamed(damagedStream).error)]).toStrictEqual([refusal, 0, refusal]);
        expect(failure(decodeWhole(damagedStream).error)).toStrictEqual(refusal);
      }
    });
  });

  describe('damage', () => {
    it('yields the ASCIIHexDecode bytes before a character that is not a digit, then throws at its offset', () => {
      const result = decodeStreamed(streamOf(latin1Bytes('414243G44>'), [{ name: 'AHx' }]));
      expect(result.bytes).toStrictEqual(latin1Bytes('ABC'));
      expect(result.error).toBeInstanceOf(ParseError);
      expect(result.error).toStrictEqual(expect.objectContaining({ offset: 6 }));
    });

    it('yields the ASCII85Decode groups before a character outside ! to u, then throws at its offset', () => {
      const result = decodeStreamed(streamOf(latin1Bytes('9jqo^9j{o^~>'), [{ name: 'A85' }]));
      expect(result.bytes).toStrictEqual(latin1Bytes('Man '));
      expect(result.error).toBeInstanceOf(ParseError);
      expect(result.error).toStrictEqual(expect.objectContaining({ offset: 7 }));
    });

    it('gives a final ASCII85Decode group of one character the length of the whole input as its offset, data after ~> included', () => {
      const result = decodeStreamed(streamOf(latin1Bytes('9jqo^!~>abc'), [{ name: 'A85' }]));
      expect(result.bytes).toStrictEqual(latin1Bytes('Man '));
      expect(result.error).toBeInstanceOf(ParseError);
      expect(result.error).toStrictEqual(expect.objectContaining({ offset: 11 }));
    });

    // An open final group is cut only while ! can complete it within 2^32 - 1: s!!!! and s8W-! are at most 2^32 - 1, and uu!!!, t!!!! and s8W.! exceed it (ISO 32000-1:2008, 7.4.3).
    it('marks an ASCII85Decode final group with no ~ after it as data that ends inside an element in both decoders only while another character can complete it', () => {
      const marks = ['s', 's8W-', 'uu', 't', 's8W.'].map(tail => {
        const stream = streamOf(latin1Bytes(`9jqo^${tail}`), [{ name: 'A85' }]);
        return [decodeWhole(stream).error, decodeStreamed(stream).error].map(error => ({ failure: failure(error), truncated: isTruncatedInput(error) }));
      });
      // Each decoder's error is a ParseError stream-data at the length of the whole input, marked for s and s8W- only.
      const expected = [
        [6, true],
        [9, true],
        [7, false],
        [6, false],
        [9, false],
      ].map(([offset, truncated]) => {
        const mark = { failure: { type: 'ParseError', reason: 'stream-data', offset }, truncated };
        return [mark, mark];
      });
      expect(marks).toStrictEqual(expected);
    });

    it('yields the RunLengthDecode runs before a literal run the data ends inside, then throws at its length byte', () => {
      const result = decodeStreamed(streamOf(Uint8Array.of(254, 9, 3, 1, 2, 3), [{ name: 'RL' }]));
      expect(result.bytes).toStrictEqual(Uint8Array.of(9, 9, 9));
      expect(result.error).toBeInstanceOf(ParseError);
      expect(result.error).toStrictEqual(expect.objectContaining({ offset: 2 }));
    });

    it('yields the LZWDecode bytes before a code not in the table, then throws at the byte that completes it', () => {
      // Codes 256, 65, 66, then 300 at 9 bits each: the fourth code ends in the fifth byte.
      const result = decodeStreamed(streamOf(Uint8Array.of(0x80, 0x10, 0x48, 0x52, 0xc0, 0x00), [{ name: 'LZW' }]));
      expect(result.bytes).toStrictEqual(Uint8Array.of(65, 66));
      expect(result.error).toBeInstanceOf(ParseError);
      expect(result.error).toStrictEqual(expect.objectContaining({ offset: 4 }));
    });

    it('refuses a first LZWDecode code, or a first after a clear-table code, that names the entry it would define, and decodes such a code after another (ISO 32000-1:2008, 7.4.4.2)', () => {
      // The code one past the table stands for the previous entry followed by its own first byte, so with no previous code it names nothing.
      const first = streamOf(nineBitCodes([258, 65, 257]), [{ name: 'LZW' }]);
      const afterClear = streamOf(nineBitCodes([256, 66, 256, 258, 257]), [{ name: 'LZW' }]);
      // 65, then 258 as 65 followed by 65.
      const repeated = streamOf(nineBitCodes([256, 65, 258, 257]), [{ name: 'LZW' }]);
      // 258 ends in the second byte; after the clear-table code it is the fourth code, ending in the fifth byte, after 66 is written.
      const refusedFirst = decodeStreamed(first);
      const refusedAfterClear = decodeStreamed(afterClear);
      expect([refusedFirst.bytes, refusedAfterClear.bytes]).toStrictEqual([new Uint8Array(), Uint8Array.of(66)]);
      expect(refusedFirst.error).toBeInstanceOf(ParseError);
      expect(refusedAfterClear.error).toBeInstanceOf(ParseError);
      expect([refusedFirst.error, refusedAfterClear.error]).toStrictEqual([expect.objectContaining({ offset: 1 }), expect.objectContaining({ offset: 4 })]);
      expect(decodeStreamed(repeated)).toStrictEqual({ bytes: Uint8Array.of(65, 65, 65), error: undefined, charged: 3, warnings: [] });
    });

    it('yields what a FlateDecode stage after another inflated before the data ends, then throws what decodeStream throws', () => {
      const data = sampleData(150_000, 17);
      const compressed = deflateZlib(data);
      const stream = streamOf(asciiHexEncode(compressed.subarray(0, Math.floor(compressed.length / 2))), [{ name: 'AHx' }, { name: 'Fl' }]);
      const streamed = decodeStreamed(stream);
      expect(streamed.bytes.length).toBeGreaterThan(65_536);
      expect(streamed.bytes).toStrictEqual(data.subarray(0, streamed.bytes.length));
      expect(failure(streamed.error)).toStrictEqual(failure(decodeWhole(stream).error));
    });

    it('yields the PNG rows before a row whose tag is above 4, then throws at that row', () => {
      const result = decodeStreamed(
        streamOf(deflateZlib(Uint8Array.of(0, 1, 2, 5, 3, 4)), [
          {
            name: 'Fl',
            parameters: [
              ['Predictor', pdfInteger(10)],
              ['Columns', pdfInteger(2)],
            ],
          },
        ]),
      );
      expect(result.bytes).toStrictEqual(Uint8Array.of(1, 2));
      expect(result.error).toBeInstanceOf(ParseError);
      expect(result.error).toStrictEqual(expect.objectContaining({ offset: 3 }));
    });

    it('throws the error of the earlier filter once the later one has read all of its output, as decodeStream does', () => {
      // The inflated data ends early, and the hexadecimal text holds a bad character after it.
      const compressed = deflateZlib(sampleData(10_000, 19));
      const text = latin1Bytes(`${[...compressed.subarray(0, 100)].map(byte => byte.toString(16).padStart(2, '0')).join('')}ZZ>`);
      const stream = streamOf(text, [{ name: 'AHx' }, { name: 'Fl' }]);
      const streamed = decodeStreamed(stream);
      expect(streamed.error).toBeInstanceOf(ParseError);
      expect(streamed.error).toStrictEqual(expect.objectContaining({ offset: 200 }));
      expect(failure(streamed.error)).toStrictEqual(failure(decodeWhole(stream).error));
    });
  });

  describe('a later filter that fails or ends before an earlier filter does', () => {
    it("throws the later filter's error after one chunk of the earlier filter's output, where decodeStream throws the earlier filter's", () => {
      // The inflater refuses the zlib header 00 00 in the first chunk, and the hexadecimal text holds a bad character after more than 64 KiB of output.
      const text = asciiHexEncode(concat([Uint8Array.of(0, 0), sampleData(100_000, 37)]));
      const damaged = concat([text.subarray(0, -1), latin1Bytes('G>')]);
      const stream = streamOf(damaged, [{ name: 'AHx' }, { name: 'Fl' }]);
      const streamed = decodeStreamed(stream);
      expect({ bytes: streamed.bytes, failure: failure(streamed.error), charged: streamed.charged }).toStrictEqual({
        bytes: new Uint8Array(),
        failure: { type: 'ParseError', reason: 'stream-data', offset: 0 },
        charged: 65_536,
      });
      expect(failure(decodeWhole(stream).error)).toStrictEqual({ type: 'ParseError', reason: 'stream-data', offset: damaged.length - 2 });
    });

    it.each([
      ['1 MiB', 4065],
      ['64 MiB', 260_113],
    ])('charges a PNG predictor that refuses its first tag the first chunk of a FlateDecode output that runs on for %s', (_name, matches) => {
      // A first row tagged 5, which no PNG filter type is, in rows of 100 bytes, and 258 zeros for each match after it.
      const stream = streamOf(zeroRunZlib([5], matches), [
        { name: 'Fl', parameters: predictorParameters({ predictor: 12, colors: 1, bits: 8, columns: 100 }) },
      ]);
      const streamed = decodeStreamed(stream);
      expect({ bytes: streamed.bytes, failure: failure(streamed.error), charged: streamed.charged }).toStrictEqual({
        bytes: new Uint8Array(),
        failure: { type: 'ParseError', reason: 'stream-data', offset: 0 },
        charged: 65_536,
      });
    });

    it("stops a FlateDecode output that a middle filter reads much of and outputs little for at the chunk the last filter fails on, where decodeStream throws the middle filter's error", () => {
      // The middle ASCIIHexDecode filter's input, which FlateDecode outputs: a chunk of 65,536 bytes, G and then zeros, in 131,072 characters, a MiB of spaces, and G, which is not a hexadecimal digit, at offset 1,179,648. The last ASCIIHexDecode filter fails on G, its first byte.
      const middle = latin1Bytes(`47${'30'.repeat(65_535)}${' '.repeat(1_048_576)}G`);
      const stream = streamOf(deflateZlib(middle), [{ name: 'Fl' }, { name: 'AHx' }, { name: 'AHx' }]);
      const streamed = decodeStreamed(stream);
      // Two chunks of FlateDecode output and the middle filter's first chunk.
      expect({ bytes: streamed.bytes, failure: failure(streamed.error), charged: streamed.charged }).toStrictEqual({
        bytes: new Uint8Array(),
        failure: { type: 'ParseError', reason: 'stream-data', offset: 0 },
        charged: 131_072 + 65_536,
      });
      expect(failure(decodeWhole(stream).error)).toStrictEqual({ type: 'ParseError', reason: 'stream-data', offset: 1_179_648 });
    });

    it('throws the error of a later filter refused for its parameters without reading the earlier filter', () => {
      const stream = streamOf(latin1Bytes('41Z>'), [{ name: 'AHx' }, { name: 'LZW', parameters: [['EarlyChange', pdfName('One')]] }]);
      const streamed = decodeStreamed(stream);
      expect({ bytes: streamed.bytes, failure: failure(streamed.error), charged: streamed.charged }).toStrictEqual({
        bytes: new Uint8Array(),
        failure: { type: 'ParseError', reason: 'stream-filter', offset: 0 },
        charged: 0,
      });
      expect(failure(decodeWhole(stream).error)).toStrictEqual({ type: 'ParseError', reason: 'stream-data', offset: 2 });
    });

    it("ends without an error where a later filter ends before an earlier filter's damage, and throws that damage, as decodeStream does, where the later filter reads its input on", () => {
      const compressed = deflateZlib(Uint8Array.of(1, 2, 3));
      const stream = streamOf(hex(compressed, '00G>'), [{ name: 'AHx' }, { name: 'Fl' }]);
      expect(decodeStreamed(stream)).toStrictEqual({ bytes: Uint8Array.of(1, 2, 3), error: undefined, charged: compressed.length + 1 + 3, warnings: [] });
      const readOn = decodeStreamed(stream, { readOn: true });
      expect({ bytes: readOn.bytes, failure: failure(readOn.error), warnings: readOn.warnings }).toStrictEqual({
        bytes: Uint8Array.of(1, 2, 3),
        failure: { type: 'ParseError', reason: 'stream-data', offset: 2 * compressed.length + 2 },
        warnings: [],
      });
      expect(failure(decodeWhole(stream).error)).toStrictEqual(failure(readOn.error));
    });

    it("gives a final ASCII85Decode group of one character after another filter the length of the input read up to ~ as its offset, without reading on to that filter's damage", () => {
      const stream = streamOf(failingAfter('9~>', 100), [{ name: 'AHx' }, { name: 'A85' }]);
      const streamed = decodeStreamed(stream);
      expect({ bytes: streamed.bytes, failure: failure(streamed.error) }).toStrictEqual({
        bytes: new Uint8Array(),
        failure: { type: 'ParseError', reason: 'stream-data', offset: 2 },
      });
      expect(failure(decodeWhole(stream).error)).toStrictEqual({ type: 'ParseError', reason: 'stream-data', offset: 200 });
    });

    it('reads the stream data itself to its end after a filter fails, as decodeStream does', () => {
      // An ASCII85Decode final group of one character, whose error counts the whole input as its offset, in data of two spans.
      const data = latin1Bytes('9~>'.padEnd(300, ' '));
      const stream = streamOf(atCuts(data, [50]), [{ name: 'A85' }]);
      expect(failure(decodeStreamed(stream).error)).toStrictEqual({ type: 'ParseError', reason: 'stream-data', offset: 300 });
      expect(failure(decodeWhole(stream).error)).toStrictEqual({ type: 'ParseError', reason: 'stream-data', offset: 300 });
    });
  });

  describe('refused filters', () => {
    it.each(['DCTDecode', 'JPXDecode', 'JBIG2Decode', 'CCITTFaxDecode', 'BrotliDecode'])('throws UnsupportedFeatureError stream-filter for %s', name => {
      const result = decodeStreamed(streamOf(Uint8Array.of(1, 2), [{ name }]));
      expect(result.error).toBeInstanceOf(UnsupportedFeatureError);
      expect(result.error).toStrictEqual(expect.objectContaining({ reason: 'stream-filter' }));
    });

    it('throws ParseError stream-filter for a Crypt filter after the first', () => {
      const result = decodeStreamed(streamOf(latin1Bytes('41>'), [{ name: 'AHx' }, { name: 'Crypt' }]));
      expect(result.error).toBeInstanceOf(ParseError);
      expect(result.error).toStrictEqual(expect.objectContaining({ reason: 'stream-filter' }));
    });

    it('throws UnsupportedFeatureError crypt-filter for a Crypt filter that needs decryption', () => {
      const result = decodeStreamed(streamOf(Uint8Array.of(1), [{ name: 'Crypt', parameters: [['Name', pdfName('StdCF')]] }]));
      expect(result.error).toBeInstanceOf(UnsupportedFeatureError);
      expect(result.error).toStrictEqual(expect.objectContaining({ reason: 'crypt-filter' }));
    });
  });

  describe('charges', () => {
    // RunLengthDecode output that inflates, followed by data after its end, with a PNG predictor: three decoded outputs and the predictor's.
    const data = sampleData(5000, 23);
    const predictor = { predictor: 11, colors: 2, bits: 8, columns: 9 };
    const encoded = encodeAscii85(Uint8Array.of(...runLengthEncode(deflateZlib(pngEncode(data, predictor))), 0, 0, 0));
    const links = [{ name: 'A85' }, { name: 'RL' }, { name: 'Fl', parameters: predictorParameters(predictor) }];
    const stream = streamOf(encoded, links);

    it('charges each stage output and predictor output, decodeStream charges less the encoded length and the items of the filter arrays', () => {
      const whole = decodeWhole(stream);
      const streamed = decodeStreamed(stream);
      expect(streamed.bytes).toStrictEqual(data);
      expect(streamed.charged).toBe(whole.charged - encoded.length - itemsCharge(links));
    });

    it('charges each chunk of a single stage before it is yielded', () => {
      const data = sampleData(150_000, 47);
      const hexStream = streamOf(asciiHexEncode(data), [{ name: 'AHx' }]);
      const meter = processedBytesBudget(Number.MAX_SAFE_INTEGER);
      const charged: Array<readonly [number, number]> = [];
      let yielded = 0;
      for (const chunk of streamedChunks(hexStream.data, readStreamFilters(hexStream, deref, processedBytesBudget(Number.MAX_SAFE_INTEGER)), {
        meter,
        memory: new RenderMemory(),
        deref,
        warn: () => {
          expect.unreachable();
        },
        readOn: () => false,
        maxPredictorRowBytes: Number.POSITIVE_INFINITY,
      })) {
        yielded += chunk.byteLength;
        charged.push([yielded, meter.used]);
      }
      // 150,000 bytes come as two full chunks of 65,536 and the rest.
      expect(charged).toStrictEqual([
        [65_536, 65_536],
        [131_072, 131_072],
        [150_000, 150_000],
      ]);
    });

    it('decodes within a meter of exactly that charge and throws ResourceLimitError max-processed-bytes one byte below it', () => {
      const charge = decodeWhole(stream).charged - encoded.length - itemsCharge(links);
      expect(decodeStreamed(stream, { limit: charge }).bytes).toStrictEqual(data);
      const below = decodeStreamed(stream, { limit: charge - 1 });
      expect(below.error).toBeInstanceOf(ResourceLimitError);
      expect(below.error).toStrictEqual(expect.objectContaining({ reason: 'max-processed-bytes' }));
    });
  });

  describe('memory', () => {
    // What each stage reserves, by hand: 128 KiB of chunks for every stage; RunLengthDecode a literal run of 128 bytes; LZWDecode 4,096 table entries of 6 bytes and a 4 KiB entry; FlateDecode a 32 KiB window, two 64 KiB Huffman tables and a 256-byte one.
    const STAGE = 131_072;
    const FLATE = STAGE + 32_768 + 131_072 + 256;
    const png = { predictor: 12, colors: 1, bits: 8, columns: 1000 };

    it.each([
      ['ASCIIHexDecode', [{ name: 'AHx' }], latin1Bytes('41>'), STAGE],
      ['ASCII85Decode', [{ name: 'A85' }], latin1Bytes('9jqo^~>'), STAGE],
      ['RunLengthDecode', [{ name: 'RL' }], Uint8Array.of(0, 7, 128), STAGE + 128],
      ['LZWDecode', [{ name: 'LZW' }], lzwEncode(Uint8Array.of(1, 2, 3), 1), STAGE + 28_672],
      ['FlateDecode on the stream data', [{ name: 'Fl' }], deflateZlib(Uint8Array.of(1, 2, 3)), FLATE],
      ['FlateDecode after ASCIIHexDecode', [{ name: 'AHx' }, { name: 'Fl' }], asciiHexEncode(deflateZlib(Uint8Array.of(1, 2, 3))), STAGE + FLATE],
    ] as const)('reserves for %s what its stages hold, and throws ResourceLimitError max-render-bytes one byte short', (_, links, encoded, reserved) => {
      const stream = streamOf(encoded, links);
      const memory = new RenderMemory({ maxRenderBytes: reserved });
      const fits = decodeStreamed(stream, { memory });
      expect(fits.error).toBeUndefined();
      expect(fits.bytes).toStrictEqual(decodeWhole(stream).bytes);
      expect(memory.peakBytes).toBe(reserved);
      const short = decodeStreamed(stream, { memory: new RenderMemory({ maxRenderBytes: reserved - 1 }) });
      expect(short.error).toBeInstanceOf(ResourceLimitError);
      expect(short.error).toStrictEqual(expect.objectContaining({ reason: 'max-render-bytes' }));
    });

    it('grows a PNG tagged row as its bytes arrive and keeps the row above from the end of the first whole row', () => {
      // Two rows of 1,000 bytes: the tagged row grows to 256, 512 and 1,001 bytes, each time while the smaller one is copied (512 + 1,001 at most), and then the row above takes 1,000: 2,001 at the peak.
      const data = sampleData(2000, 41);
      const stream = streamOf(deflateZlib(pngEncode(data, png, 1)), [{ name: 'Fl', parameters: predictorParameters(png) }]);
      const peak = FLATE + STAGE + 2001;
      const memory = new RenderMemory({ maxRenderBytes: peak });
      expect(decodeStreamed(stream, { memory }).bytes).toStrictEqual(data);
      expect(memory.peakBytes).toBe(peak);
      const short = decodeStreamed(stream, { memory: new RenderMemory({ maxRenderBytes: peak - 1 }) });
      expect(short.error).toBeInstanceOf(ResourceLimitError);
      expect(short.error).toStrictEqual(expect.objectContaining({ reason: 'max-render-bytes' }));
    });

    it('throws a refused reservation at once, without yielding or charging the undone row the predictor holds', () => {
      // One byte short of the peak, the row above cannot be kept once the first row of 1,000 bytes is undone and written; that row is still in the predictor's partial chunk. The FlateDecode stage has yielded the two tagged rows of 1,001 bytes, charged as they were made.
      const data = sampleData(2000, 41);
      const stream = streamOf(deflateZlib(pngEncode(data, png, 1)), [{ name: 'Fl', parameters: predictorParameters(png) }]);
      const short = decodeStreamed(stream, { memory: new RenderMemory({ maxRenderBytes: FLATE + STAGE + 2001 - 1 }) });
      expect([short.bytes, failure(short.error), short.charged]).toStrictEqual([
        new Uint8Array(),
        { type: 'ResourceLimitError', reason: 'max-render-bytes' },
        2002,
      ]);
    });

    it('decodes the part of a PNG row of 20,000,000 columns that arrives, as decodeStream does, holding only 256 bytes of it', () => {
      const wide = { predictor: 12, colors: 1, bits: 8, columns: 20_000_000 };
      const stream = streamOf(deflateZlib(Uint8Array.of(0, 1, 2, 3)), [{ name: 'Fl', parameters: predictorParameters(wide) }]);
      const memory = new RenderMemory({ maxRenderBytes: FLATE + STAGE + 256 });
      expect(decodeStreamed(stream, { memory }).bytes).toStrictEqual(Uint8Array.of(1, 2, 3));
      expect(decodeWhole(stream).bytes).toStrictEqual(Uint8Array.of(1, 2, 3));
      const short = decodeStreamed(stream, { memory: new RenderMemory({ maxRenderBytes: FLATE + STAGE + 255 }) });
      expect(short.error).toBeInstanceOf(ResourceLimitError);
      expect(short.error).toStrictEqual(expect.objectContaining({ reason: 'max-render-bytes' }));
    });

    it('decodes the partial PNG row of a predictor whose row length is too long to count, as decodeStream does', () => {
      const huge = { predictor: 12, colors: 2_147_483_647, bits: 16, columns: 2_147_483_647 };
      const stream = streamOf(deflateZlib(Uint8Array.of(0, 1)), [{ name: 'Fl', parameters: predictorParameters(huge) }]);
      expect(decodeStreamed(stream).bytes).toStrictEqual(Uint8Array.of(1));
      expect(decodeWhole(stream).bytes).toStrictEqual(Uint8Array.of(1));
    });

    it('grows a TIFF Predictor 2 row of 300 bytes from 256, holding both while it copies', () => {
      const tiff = { predictor: 2, colors: 3, bits: 8, columns: 100 };
      const data = sampleData(300, 43);
      const stream = streamOf(deflateZlib(tiffEncode(data, tiff)), [{ name: 'Fl', parameters: predictorParameters(tiff) }]);
      const peak = FLATE + STAGE + 256 + 300;
      const memory = new RenderMemory({ maxRenderBytes: peak });
      expect(decodeStreamed(stream, { memory }).bytes).toStrictEqual(data);
      expect(memory.peakBytes).toBe(peak);
      const short = decodeStreamed(stream, { memory: new RenderMemory({ maxRenderBytes: peak - 1 }) });
      expect(short.error).toBeInstanceOf(ResourceLimitError);
      expect(short.error).toStrictEqual(expect.objectContaining({ reason: 'max-render-bytes' }));
    });

    it('holds the reservations while the rows are read and releases them when the generator is returned early, from a stage before another', () => {
      const rows = { predictor: 12, colors: 1, bits: 8, columns: 100 };
      const data = sampleData(200_000, 29);
      const stream = streamOf(deflateZlib(pngEncode(asciiHexEncode(data), rows, 2)), [{ name: 'Fl', parameters: predictorParameters(rows) }, { name: 'AHx' }]);
      const memory = new RenderMemory();
      const chunks = streamedChunks(stream.data, readStreamFilters(stream, deref, processedBytesBudget(Number.MAX_SAFE_INTEGER)), {
        meter: processedBytesBudget(Number.MAX_SAFE_INTEGER),
        memory,
        deref,
        warn: () => {
          expect.unreachable();
        },
        readOn: () => false,
        maxPredictorRowBytes: Number.POSITIVE_INFINITY,
      });
      const first = chunks.next();
      expect(first.done).toBe(false);
      expect(first.value).toStrictEqual(data.subarray(0, 65_536));
      // The inflater, the predictor with its tagged row of 101 bytes and the row above of 100, and the ASCIIHexDecode stage.
      expect(memory.usedBytes).toBe(FLATE + STAGE + 201 + STAGE);
      chunks.return(undefined);
      expect(memory.usedBytes).toBe(0);
    });

    it('releases the reservations of a stage whose output a later stage ended before when the generator ends, and reads that output on to its end only with readOn', () => {
      const stream = streamOf(deflateZlib(latin1Bytes(`414243>${' '.repeat(200_000)}`)), [{ name: 'Fl' }, { name: 'AHx' }]);
      for (const [readOn, inflated] of [
        [false, 65_536],
        [true, 200_007],
      ] as const) {
        const memory = new RenderMemory();
        const streamed = decodeStreamed(stream, { memory, readOn });
        expect({ bytes: streamed.bytes, error: streamed.error, charged: streamed.charged, used: memory.usedBytes }).toStrictEqual({
          bytes: latin1Bytes('ABC'),
          error: undefined,
          charged: inflated + 3,
          used: 0,
        });
      }
    });

    it('releases the reservations once the rows are read to their end, and after an error', () => {
      const memory = new RenderMemory();
      const encoded = deflateZlib(pngEncode(sampleData(5000, 31), png));
      expect(decodeStreamed(streamOf(encoded, [{ name: 'Fl', parameters: predictorParameters(png) }]), { memory }).error).toBeUndefined();
      expect(memory.usedBytes).toBe(0);
      const cut = decodeStreamed(streamOf(asciiHexEncode(encoded.subarray(0, 2000)), [{ name: 'AHx' }, { name: 'Fl', parameters: predictorParameters(png) }]), {
        memory,
      });
      expect(cut.error).toBeInstanceOf(ParseError);
      expect(memory.usedBytes).toBe(0);
    });
  });

  describe('filter stages', () => {
    it('decodes 32 filters, the identity Crypt filter not counted, and throws ResourceLimitError render-filter-stages for 33 before reading anything', () => {
      expect(decodeStreamed(streamOf(Uint8Array.of(128), runs(32))).error).toBeUndefined();
      expect(decodeStreamed(streamOf(Uint8Array.of(128), [{ name: 'Crypt' }, ...runs(32)])).error).toBeUndefined();
      const over = decodeStreamed(streamOf(Uint8Array.of(128), runs(33)));
      expect(over.error).toBeInstanceOf(ResourceLimitError);
      expect(over.error).toStrictEqual(expect.objectContaining({ reason: 'render-filter-stages' }));
      expect(over.charged).toBe(0);
      expect(decodeWhole(streamOf(Uint8Array.of(128), runs(33))).error).toBeUndefined();
    });

    it('decodes 32 FlateDecode filters each with a PNG predictor, 64 stages one inside another, within the default render gauge', () => {
      const rows = { predictor: 12, colors: 1, bits: 8, columns: 3 };
      const data = Uint8Array.of(1, 2, 3, 4, 5, 6, 7);
      const encoded = Array.from({ length: 32 }).reduce<Uint8Array>(bytes => deflateZlib(pngEncode(bytes, rows, 2)), data);
      const stream = streamOf(
        encoded,
        Array.from({ length: 32 }, () => ({ name: 'Fl', parameters: predictorParameters(rows) })),
      );
      const memory = new RenderMemory();
      const streamed = decodeStreamed(stream, { memory });
      expect(streamed.error).toBeUndefined();
      expect(streamed.bytes).toStrictEqual(data);
      expect(decodeWhole(stream).bytes).toStrictEqual(data);
      expect(memory.usedBytes).toBe(0);
    });
  });

  describe('warnings', () => {
    const compressed = deflateZlib(Uint8Array.of(1, 2, 3));
    const trailer = compressed.length - 4;
    const wrong = Uint8Array.from(compressed, (byte, index) => (index === compressed.length - 1 ? byte ^ 1 : byte));
    const cases: ReadonlyArray<readonly [string, Uint8Array, ReadonlyArray<LoadWarning>]> = [
      ['no warning', compressed, []],
      [
        'a trailer cut to two bytes',
        compressed.subarray(0, -2),
        [{ code: 'flate-truncated-trailer', detail: `FlateDecode data: truncated-trailer at byte ${String(trailer)}` }],
      ],
      ['a wrong checksum', wrong, [{ code: 'flate-checksum-mismatch', detail: `FlateDecode data: checksum-mismatch at byte ${String(trailer)}` }]],
      [
        'a wrong checksum and a byte after it',
        concat([wrong, Uint8Array.of(0)]),
        [
          { code: 'flate-checksum-mismatch', detail: `FlateDecode data: checksum-mismatch at byte ${String(trailer)}` },
          { code: 'flate-trailing-data', detail: `FlateDecode data: trailing-data at byte ${String(trailer + 4)}` },
        ],
      ],
    ];

    it.each(cases)('reports the FlateDecode warnings of %s on the stream data and after another filter read on, as decodeStream does', (_, zlib, expected) => {
      for (const stream of [streamOf(zlib, [{ name: 'Fl' }]), streamOf(hex(zlib), [{ name: 'AHx' }, { name: 'Fl' }])]) {
        const streamed = decodeStreamed(stream, { readOn: true });
        expect(streamed.bytes).toStrictEqual(Uint8Array.of(1, 2, 3));
        expect(streamed.warnings).toStrictEqual(expected);
        expect(decodeWhole(stream).warnings).toStrictEqual(expected);
      }
    });

    it('reports the warnings of two FlateDecode filters in chain order', () => {
      // The second filter's data has a wrong checksum and the first's a byte after its trailer.
      const inner = wrong;
      const outer = concat([deflateZlib(inner), Uint8Array.of(7)]);
      const stream = streamOf(outer, [{ name: 'Fl' }, { name: 'Fl' }]);
      const expected = [
        { code: 'flate-trailing-data', detail: `FlateDecode data: trailing-data at byte ${String(outer.length - 1)}` },
        { code: 'flate-checksum-mismatch', detail: `FlateDecode data: checksum-mismatch at byte ${String(trailer)}` },
      ];
      expect(decodeStreamed(stream).warnings).toStrictEqual(expected);
      expect(decodeWhole(stream).warnings).toStrictEqual(expected);
    });

    it('reports the warnings of a FlateDecode filter whose input runs on past its trailer only once that input is read on to its end', () => {
      // A wrong checksum and a byte after it, then the end of the ASCIIHexDecode data.
      const stream = streamOf(hex(concat([wrong, Uint8Array.of(0)])), [{ name: 'AHx' }, { name: 'Fl' }]);
      const expected = [
        { code: 'flate-checksum-mismatch', detail: `FlateDecode data: checksum-mismatch at byte ${String(trailer)}` },
        { code: 'flate-trailing-data', detail: `FlateDecode data: trailing-data at byte ${String(trailer + 4)}` },
      ];
      expect(decodeStreamed(stream).warnings).toStrictEqual([]);
      expect(decodeStreamed(stream, { readOn: true }).warnings).toStrictEqual(expected);
    });
  });

  describe('properties of the FlateDecode reader after another filter', () => {
    it('yields the bytes and throws the error inflate.ts gives on the stream data, for whole, cut and changed zlib data', async () => {
      await fc.assert(
        fc.property(
          fc.uint8Array({ maxLength: 3000 }),
          fc.constantFrom<0 | 1 | 6>(0, 1, 6),
          fc.nat(),
          fc.option(fc.nat(255), { nil: undefined }),
          (data, level, position, replacement) => {
            const zlib = deflateZlib(data, { level });
            const at = position % (zlib.length + 1);
            const damaged =
              position % 3 === 0
                ? zlib
                : replacement === undefined
                  ? zlib.subarray(0, at)
                  : Uint8Array.from(zlib, (byte, index) => (index === at ? replacement : byte));
            const direct = decodeStreamed(streamOf(damaged, [{ name: 'Fl' }]));
            const chained = decodeStreamed(streamOf(hex(damaged), [{ name: 'AHx' }, { name: 'Fl' }]));
            expect({ bytes: chained.bytes, failure: failure(chained.error), warnings: chained.warnings }).toStrictEqual({
              bytes: direct.bytes,
              failure: failure(direct.error),
              warnings: direct.warnings,
            });
          },
        ),
      );
    });
  });

  describe('charges with no filter that decodes', () => {
    it('charges nothing for segmented data, where decodeStream charges the data and a copy that joins it', () => {
      const data = atCuts(Uint8Array.of(5, 6, 7, 8), [1, 2]);
      for (const links of [[], [{ name: 'Crypt' }]]) {
        const streamed = decodeStreamed(streamOf(data, links));
        expect(streamed.bytes).toStrictEqual(Uint8Array.of(5, 6, 7, 8));
        expect(streamed.charged).toBe(0);
        expect(decodeWhole(streamOf(data, links)).charged).toBe(8 + itemsCharge(links));
      }
    });
  });
});
