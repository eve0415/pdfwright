import type { DocumentInternals } from '../../document/documentInternals.ts';
import type { LoadOptions, LoadedDocument } from '../../document/loadDocument.ts';
import type { TestObject } from '../../testing/pdfBuilder.ts';
import type { SampleStream } from './imageDescription.ts';
import type { SampleRows, SampleRowsOptions } from './sampleRows.ts';

import { describe, expect, it } from 'vitest';

import { internalsOf } from '../../document/documentInternals.ts';
import { loadDocument } from '../../document/loadDocument.ts';
import { InvalidArgumentError } from '../../error/invalidArgumentError.ts';
import { ParseError } from '../../error/parseError.ts';
import { ResourceLimitError } from '../../error/resourceLimitError.ts';
import { readStreamFilters } from '../../filter/decodeStream.ts';
import { decodedBytes } from '../../filter/readStream.ts';
import { deflateZlib } from '../../flate/deflate.ts';
import { inflateStreamChunksOnce } from '../../flate/inflate.ts';
import { pdfReference } from '../../object/pdfObject.ts';
import { currentMeter, operationBudgets, withBudgets } from '../../operation/operation.ts';
import { latin1Text, streamBody } from '../../testing/pdfBuilder.ts';
import { textPdfBytes } from '../../testing/textPdf.ts';
import { RenderMemory } from '../renderMemory.ts';

import { jpegScaleOf, openSampleRows, undecodableFilter } from './sampleRows.ts';

const UNLIMITED = { maxProcessedBytes: Number.MAX_SAFE_INTEGER, maxImageBytes: Number.MAX_SAFE_INTEGER };

interface TestImage {
  /** The image dictionary's entries other than Length, as PDF syntax. */
  readonly dictionary: string;
  readonly data: Uint8Array;
}

interface Loaded {
  readonly internals: DocumentInternals;
  /** The sample streams of the images, objects 100, 101 and so on, read as drawing reads them. */
  readonly streams: ReadonlyArray<SampleStream>;
}

// A file whose objects from 100 are the images, beside `others`.
const imagesFile = (images: ReadonlyArray<TestImage>, others: ReadonlyArray<TestObject> = []): Uint8Array =>
  textPdfBytes({
    pages: [{ content: '' }],
    objects: [...images.map((image, index) => ({ number: 100 + index, body: streamBody(image.dictionary, latin1Text(image.data)) })), ...others],
  });

// A document whose objects from 100 are the images, beside `others`, and their sample streams, read outside the operations the tests measure so that parsing them is not counted there.
const load = (images: ReadonlyArray<TestImage>, options?: LoadOptions, others: ReadonlyArray<TestObject> = []): Loaded =>
  loaded(loadDocument(imagesFile(images, others), options), images.length);

// The sample streams of the `count` images of `document`, objects 100, 101 and so on, read outside the operations the tests measure.
const loaded = (document: LoadedDocument, count: number): Loaded => {
  const internals = internalsOf(document);
  if (internals === undefined) {
    throw new Error('the document has no internals');
  }
  const streams = withBudgets(operationBudgets(UNLIMITED), () =>
    Array.from({ length: count }, (_, index) => {
      const object = internals.objects.deref(pdfReference(100 + index, 0));
      if (object?.kind !== 'stream') {
        throw new Error(`object ${String(100 + index)} is not a stream`);
      }
      return {
        dictionary: object.dictionary,
        data: object.data,
        key: object,
        filters: readStreamFilters(object, value => internals.objects.deref(value), currentMeter()),
      };
    }),
  );
  return { internals, streams };
};

const optionsOf = (
  grid: { readonly width: number; readonly height: number; readonly channels: number; readonly bits: number },
  overrides: Partial<SampleRowsOptions> = {},
): SampleRowsOptions => ({
  ...grid,
  maxCoefficientBytes: 1 << 30,
  predictorRows: 'within-image-row',
  cells: undefined,
  declared: Math.ceil((grid.width * grid.channels * grid.bits) / 8) * grid.height,
  memory: new RenderMemory(),
  ...overrides,
});

interface Measured<T> {
  readonly result: T;
  /** What the operation's processed-bytes meter and image budget were charged. */
  readonly processed: number;
  readonly images: number;
}

// Runs `run` as one operation and reports what it charged.
const measured = <T>(run: () => T): Measured<T> => {
  const budgets = operationBudgets(UNLIMITED);
  const result = withBudgets(budgets, run);
  return { result, processed: budgets.meter.used, images: budgets.images.used };
};

const at = (streams: ReadonlyArray<SampleStream>, index: number): SampleStream => {
  const stream = streams[index];
  if (stream === undefined) {
    throw new Error(`there is no image ${String(index)}`);
  }
  return stream;
};

const rowsOf = (opened: SampleRows): Iterator<Uint8Array, unknown> => {
  if (opened.kind !== 'rows') {
    throw new Error(`the stream is undecodable through ${opened.filter}`);
  }
  return opened.rows;
};

// The first `count` rows, each copied as it is yielded, without asking for the step after them.
const take = (rows: Iterator<Uint8Array, unknown>, count: number): Array<Array<number>> =>
  Array.from({ length: count }, () => {
    const step = rows.next();
    if (step.done === true) {
      throw new Error('the rows ended early');
    }
    return [...step.value];
  });

// Every row until the iterator ends, each copied as it is yielded.
const drain = (rows: Iterator<Uint8Array, unknown>): Array<Array<number>> => {
  const result: Array<Array<number>> = [];
  for (let step = rows.next(); step.done !== true; step = rows.next()) {
    result.push([...step.value]);
  }
  return result;
};

/** The rows yielded before an error, and the error. */
interface Interrupted {
  readonly rows: Array<Array<number>>;
  readonly error: unknown;
}

const rowsUntilError = (rows: Iterator<Uint8Array, unknown>): Interrupted => {
  const result: Array<Array<number>> = [];
  try {
    for (let step = rows.next(); step.done !== true; step = rows.next()) {
      result.push([...step.value]);
    }
  } catch (error: unknown) {
    return { rows: result, error };
  }
  throw new Error('the rows ended without an error');
};

const flate = (bytes: ReadonlyArray<number>): Uint8Array => deflateZlib(Uint8Array.from(bytes));

// ISO 32000-1:2008, 7.4.4.2: LZW codes packed from the most significant bit, here a clear-table code, one 9-bit literal code per byte and the end-of-data code. Fewer than 250 literals keep every code 9 bits wide under either EarlyChange.
const lzwLiterals = (bytes: ReadonlyArray<number>): Uint8Array => {
  const codes = [256, ...bytes, 257];
  const bits = codes.map(code => code.toString(2).padStart(9, '0')).join('');
  const padded = bits.padEnd(Math.ceil(bits.length / 8) * 8, '0');
  return Uint8Array.from({ length: padded.length / 8 }, (_, index) => Number.parseInt(padded.slice(index * 8, index * 8 + 8), 2));
};

// ITU-T T.81 (1992), B.1.1.4: a marker, then a two-byte length that counts itself, then the parameters.
const segment = (marker: number, payload: ReadonlyArray<number>): Array<number> => [
  0xff,
  marker,
  (payload.length + 2) >> 8,
  (payload.length + 2) & 255,
  ...payload,
];

// ITU-T T.81 (1992), F.1.2.1.1: a DC difference is its category's code, here four bits, followed by the category's count of magnitude bits, negative values in ones' complement.
const dcBits = (difference: number): string => {
  const magnitude = Math.abs(difference);
  const category = magnitude === 0 ? 0 : magnitude.toString(2).length;
  const value = difference >= 0 ? difference : difference + 2 ** category - 1;
  return category.toString(2).padStart(4, '0') + (category === 0 ? '' : value.toString(2).padStart(category, '0'));
};

/**
 * A baseline JPEG whose data units hold only a DC coefficient quantised by 8, so each data unit is the uniform value 128 plus its DC, predicted from the unit of the same component before it (ITU-T T.81 (1992), F.1.2.1).
 * Its `components` are numbered from 1, each sampled once per MCU and interleaved in one scan, so the differences come in MCU order, one data unit of each component in turn (A.2.3); one component is greyscale in raster order.
 * Its tables, which every component shares: a quantisation table of 8 then ones (B.2.4.1), DC categories 0 to 11 as the four-bit codes 0000 to 1011, and the AC end-of-block symbol as the one-bit code 0 (B.2.4.2), which ends each data unit.
 */
const dcJpeg = (width: number, height: number, differences: ReadonlyArray<number>, components = 1): Uint8Array => {
  const ids = Array.from({ length: components }, (_, index) => index + 1);
  const bits = differences.map(difference => `${dcBits(difference)}0`).join('');
  // B.1.1.5 and F.1.2.3: the entropy-coded bits are padded with ones, and a 0xFF byte is followed by a stuffed 0x00.
  const padded = bits.padEnd(Math.ceil(bits.length / 8) * 8, '1');
  const entropy = Array.from({ length: padded.length / 8 }, (_, index) => Number.parseInt(padded.slice(index * 8, index * 8 + 8), 2)).flatMap(value =>
    value === 0xff ? [0xff, 0] : [value],
  );
  return Uint8Array.from([
    0xff,
    0xd8,
    ...segment(0xdb, [0, 8, ...Array.from({ length: 63 }, () => 1)]),
    ...segment(0xc4, [0x00, 0, 0, 0, 12, ...Array.from({ length: 12 }, () => 0), ...Array.from({ length: 12 }, (_, index) => index)]),
    ...segment(0xc4, [0x10, 1, ...Array.from({ length: 15 }, () => 0), 0]),
    ...segment(0xc0, [8, height >> 8, height & 255, width >> 8, width & 255, components, ...ids.flatMap(id => [id, 0x11, 0])]),
    ...segment(0xda, [components, ...ids.flatMap(id => [id, 0x00]), 0, 63, 0]),
    ...entropy,
    0xff,
    0xd9,
  ]);
};

// 17 by 9 samples are three by two data units: the DC differences 3, -5, 10, 1, -2 and 4 make the units 131, 126, 136 over 137, 135, 139.
const JPEG = dcJpeg(17, 9, [3, -5, 10, 1, -2, 4]);
const JPEG_ROW_TOP = [...Array.from({ length: 8 }, () => 131), ...Array.from({ length: 8 }, () => 126), 136];
const JPEG_ROW_BOTTOM = [...Array.from({ length: 8 }, () => 137), ...Array.from({ length: 8 }, () => 135), 139];
const JPEG_ROWS = [...Array.from({ length: 8 }, () => JPEG_ROW_TOP), JPEG_ROW_BOTTOM];
const JPEG_GRID = { width: 17, height: 9, channels: 1, bits: 8 } as const;
// One 8 by 8 MCU of three components whose DC differences 3, -5 and 10 make them 131, 123 and 138.
const THREE_COMPONENT_JPEG = dcJpeg(8, 8, [3, -5, 10], 3);

const hex = (bytes: Uint8Array): Uint8Array => new TextEncoder().encode(`${Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('')}>`);

// The smallest sourcePageBytes, in which the JPEGs below are read from a source.
const PAGED_JPEG_PAGE = 4096;

// The DC terms of a grey JPEG 512 samples wide in `rows` rows of data units: about 90 above and below 128 in turn, each offset by a different amount, so that no two neighbouring units agree.
const targetsOf = (rows: number): Array<number> => Array.from({ length: 64 * rows }, (_, index) => (index % 2 === 0 ? 90 : -90) + ((index * 37) % 61) - 30);

// That JPEG after a comment segment of `comment` bytes (ITU-T T.81 (1992), B.2.4.5), by which its end is placed.
const jpegOf = (rows: number, comment: number): Uint8Array => {
  const targets = targetsOf(rows);
  const plain = dcJpeg(
    512,
    8 * rows,
    targets.map((target, index) => target - (targets[index - 1] ?? 0)),
  );
  return Uint8Array.from([
    0xff,
    0xd8,
    ...segment(
      0xfe,
      Array.from({ length: comment }, () => 0x63),
    ),
    ...plain.subarray(2),
  ]);
};

// The rows of that JPEG: each data unit the uniform value 128 plus its DC term.
const expectedRows = (rows: number): Array<Array<number>> => {
  const targets = targetsOf(rows);
  return Array.from({ length: 8 * rows }, (_, row) =>
    Array.from({ length: 512 }, (_, column) => Math.min(255, Math.max(0, 128 + (targets[Math.floor(row / 8) * 64 + Math.floor(column / 8)] ?? 0)))),
  );
};

const gridOf = (rows: number) => ({ width: 512, height: 8 * rows, channels: 1, bits: 8 }) as const;

// A file whose object 100 is that JPEG's image, with `data` as its data.
const fileOf = (rows: number, data: Uint8Array): Uint8Array =>
  imagesFile([{ dictionary: `/Width 512/Height ${String(8 * rows)}/BitsPerComponent 8/Filter/DCTDecode`, data }]);

// Where the data of the file's image starts.
const startOf = (bytes: Uint8Array): number => {
  const text = latin1Text(bytes);
  return text.indexOf('stream\n', text.indexOf('/DCTDecode')) + 'stream\n'.length;
};

// A RandomAccessSource over `bytes` that records each read as its offset and length, and runs `before` first, which can make a read fail.
const pagedSource = (bytes: Uint8Array, reads: Array<readonly [number, number]>, before?: (offset: number, target: Uint8Array) => number | undefined) => ({
  byteLength: bytes.length,
  read(offset: number, target: Uint8Array): number {
    reads.push([offset, target.length]);
    const result = before?.(offset, target);
    if (result !== undefined) {
      return result;
    }
    target.set(bytes.subarray(offset, offset + target.length));
    return target.length;
  },
});

describe('undecodableFilter', () => {
  it.each([
    [['DCTDecode'], undefined],
    [['ASCIIHexDecode', 'DCTDecode'], undefined],
    [['DCTDecode', 'FlateDecode'], 'DCTDecode'],
    [['ASCIIHexDecode', 'DCTDecode', 'FlateDecode'], 'DCTDecode'],
  ])('judges DCTDecode decodable only as the last filter of %j, naming %s', (names, expected) => {
    // The JPEG decoder reads its data whole and decodes it to samples, so no filter can follow it.
    expect(undecodableFilter(names)).toBe(expected);
  });
});

describe('jpegScaleOf', () => {
  // Frame components' sampling factors (ITU-T T.81 (1992), A.1.1): every component at full resolution, chroma halved across, and chroma halved both ways.
  const FULL = [
    { horizontal: 1, vertical: 1 },
    { horizontal: 1, vertical: 1 },
    { horizontal: 1, vertical: 1 },
  ];
  const HALVED_ACROSS = [
    { horizontal: 2, vertical: 1 },
    { horizontal: 1, vertical: 1 },
    { horizontal: 1, vertical: 1 },
  ];
  const HALVED_BOTH = [
    { horizontal: 2, vertical: 2 },
    { horizontal: 1, vertical: 1 },
    { horizontal: 1, vertical: 1 },
  ];

  // 160 by 160 samples onto `columns` by `rows` cells: 20 cells are an eightfold reduction, 10 a sixteenfold one, and one cell more falls just short of each.
  it.each([
    ['4:4:4', 20, 20, 'eighth', FULL],
    ['4:4:4', 21, 20, 'full', FULL],
    ['4:4:4', 20, 21, 'full', FULL],
    ['grey', 20, 20, 'eighth', [{ horizontal: 1, vertical: 1 }]],
    ['grey with factors 2 by 2', 20, 20, 'eighth', [{ horizontal: 2, vertical: 2 }]],
    ['4:2:2', 10, 20, 'eighth', HALVED_ACROSS],
    ['4:2:2', 11, 20, 'full', HALVED_ACROSS],
    ['4:2:2', 10, 21, 'full', HALVED_ACROSS],
    ['4:2:2', 20, 10, 'full', HALVED_ACROSS],
    ['4:2:0', 10, 10, 'eighth', HALVED_BOTH],
    ['4:2:0', 11, 10, 'full', HALVED_BOTH],
    ['4:2:0', 10, 11, 'full', HALVED_BOTH],
    ['4:2:0', 20, 20, 'full', HALVED_BOTH],
  ] as const)('decodes %s reduced onto %i by %i cells at %s scale', (_name, columns, rows, scale, components) => {
    expect(jpegScaleOf(160, 160, { columns, rows }, components)).toBe(scale);
  });

  it('takes the factors of an odd ratio exactly: chroma at 2 of 3 across needs cells of 12 samples', () => {
    const components = [
      { horizontal: 3, vertical: 1 },
      { horizontal: 2, vertical: 1 },
    ];
    // 10 × 8 × 3 = 240 ≤ 120 × 2, and 11 × 8 × 3 = 264 > 240.
    expect(jpegScaleOf(120, 8, { columns: 10, rows: 1 }, components)).toBe('eighth');
    expect(jpegScaleOf(120, 8, { columns: 11, rows: 1 }, components)).toBe('full');
  });
});

describe('openSampleRows', () => {
  describe('without a filter', () => {
    it('cuts the declared rows from the data, charging the declared size to the image budget and every encoded byte to the meter', () => {
      // Two bytes past the declared six are read with the stream but are not a row.
      const { internals, streams } = load([{ dictionary: '/Width 3/Height 2/BitsPerComponent 8', data: Uint8Array.of(10, 20, 30, 40, 50, 60, 70, 80) }]);
      const run = measured(() => {
        const opened = openSampleRows(internals, at(streams, 0), optionsOf({ width: 3, height: 2, channels: 1, bits: 8 }));
        return { shape: opened.kind === 'rows' ? [opened.width, opened.height, opened.channels, opened.bits] : opened, rows: drain(rowsOf(opened)) };
      });
      expect(run).toStrictEqual({
        result: {
          shape: [3, 2, 1, 8],
          rows: [
            [10, 20, 30],
            [40, 50, 60],
          ],
        },
        processed: 8,
        images: 6,
      });
    });

    it('cuts rows of packed samples, each starting on a byte', () => {
      // 10 one-bit samples take two bytes a row.
      const { internals, streams } = load([
        { dictionary: '/Width 10/Height 2/BitsPerComponent 1', data: Uint8Array.of(0b1011_0010, 0b0100_0000, 0b0001_1111, 0b1100_0000) },
      ]);
      const rows = measured(() => drain(rowsOf(openSampleRows(internals, at(streams, 0), optionsOf({ width: 10, height: 2, channels: 1, bits: 1 })))));
      expect(rows.result).toStrictEqual([
        [0b1011_0010, 0b0100_0000],
        [0b0001_1111, 0b1100_0000],
      ]);
    });

    it('yields the rows the data holds and then throws image-truncated at the first missing row, and none for data that just holds every row', () => {
      const data = Uint8Array.of(10, 20, 30, 40, 50, 60, 70, 80, 90);
      const { internals, streams } = load([
        { dictionary: '/Width 3/Height 3/BitsPerComponent 8', data },
        { dictionary: '/Width 3/Height 3/BitsPerComponent 8', data: data.subarray(0, 8) },
      ]);
      const grid = { width: 3, height: 3, channels: 1, bits: 8 } as const;
      const full = measured(() => drain(rowsOf(openSampleRows(internals, at(streams, 0), optionsOf(grid)))));
      const short = measured(() => rowsUntilError(rowsOf(openSampleRows(internals, at(streams, 1), optionsOf(grid)))));
      expect(full.result).toStrictEqual([
        [10, 20, 30],
        [40, 50, 60],
        [70, 80, 90],
      ]);
      expect(short.result.rows).toStrictEqual([
        [10, 20, 30],
        [40, 50, 60],
      ]);
      expect(short.result.error).toBeInstanceOf(ParseError);
      expect(short.result.error).toStrictEqual(expect.objectContaining({ reason: 'image-truncated' }));
    });
  });

  describe('a lone FlateDecode', () => {
    const SAMPLES = [12, 250, 7, 99, 0, 31, 64, 200, 3, 77, 141, 18];

    it('yields the inflated rows, charging the encoded bytes and each inflated byte, as decoding the stream whole charges, and the declared size to the image budget', () => {
      // 4 by 3 grey samples; decoding the same stream whole charges its encoded bytes and its inflated output (ISO 32000-1:2008, 7.3.8.2), the same total the rows charge.
      const encoded = flate(SAMPLES);
      const { internals, streams } = load([{ dictionary: '/Width 4/Height 3/BitsPerComponent 8/Filter/FlateDecode', data: encoded }]);
      const stream = at(streams, 0);
      const rows = measured(() => take(rowsOf(openSampleRows(internals, stream, optionsOf({ width: 4, height: 3, channels: 1, bits: 8 }))), 3));
      const whole = measured(() => decodedBytes(internals, { kind: 'stream', dictionary: stream.dictionary, data: stream.data }));
      expect(rows).toStrictEqual({
        result: [SAMPLES.slice(0, 4), SAMPLES.slice(4, 8), SAMPLES.slice(8)],
        processed: encoded.length + SAMPLES.length,
        images: 12,
      });
      expect(whole.processed).toBe(rows.processed);
    });

    it.each([
      ['no filter', ''],
      ['only an identity Crypt filter', '/Filter/Crypt'],
    ])('copies the rows of a stream with %s, whose bytes the caller can detach while a mask is read', (_, filter) => {
      const { internals, streams } = load([{ dictionary: `/Width 4/Height 3/BitsPerComponent 8${filter}`, data: Uint8Array.from(SAMPLES) }]);
      const { result } = measured(() => {
        const step = rowsOf(openSampleRows(internals, at(streams, 0), optionsOf({ width: 4, height: 3, channels: 1, bits: 8 }))).next();
        return step.done === true ? undefined : { samples: [...step.value], held: step.value.buffer.byteLength };
      });
      // A row that borrowed the file's bytes would hold the whole file.
      expect(result).toStrictEqual({ samples: SAMPLES.slice(0, 4), held: 4 });
    });

    it('reads rows in a single inflated chunk without allocating a buffer for each', () => {
      const { internals, streams } = load([{ dictionary: '/Width 4/Height 3/BitsPerComponent 8/Filter/FlateDecode', data: flate(SAMPLES) }]);
      const buffers = new Set<ArrayBufferLike>();
      const result = measured(() => {
        const rows = rowsOf(openSampleRows(internals, at(streams, 0), optionsOf({ width: 4, height: 3, channels: 1, bits: 8 })));
        const samples: Array<number> = [];
        for (let step = rows.next(); step.done !== true; step = rows.next()) {
          buffers.add(step.value.buffer);
          samples.push(...step.value);
        }
        return samples;
      });
      expect(result.result).toStrictEqual(SAMPLES);
      expect(buffers.size).toBe(1);
    });

    it.each([
      ['an indirect 1', '/DecodeParms<</Predictor 99 0 R>>'],
      ['null', '/DecodeParms<</Predictor null>>'],
    ])('inflates once, reserving nothing against the memory, a stream whose Predictor is %s, as one without a predictor', (_case, parameters) => {
      // The streamed chain would reserve its stages' buffers, which a memory with no room refuses.
      const { internals, streams } = load(
        [{ dictionary: `/Width 4/Height 3/BitsPerComponent 8/Filter/FlateDecode${parameters}`, data: flate(SAMPLES) }],
        undefined,
        [{ number: 99, body: '1' }],
      );
      const memory = new RenderMemory({ maxRenderBytes: 0 });
      const rows = measured(() =>
        drain(rowsOf(openSampleRows(internals, at(streams, 0), optionsOf({ width: 4, height: 3, channels: 1, bits: 8 }, { memory })))),
      );
      expect(rows.result).toStrictEqual([SAMPLES.slice(0, 4), SAMPLES.slice(4, 8), SAMPLES.slice(8)]);
    });

    it('charges each inflated chunk as the rows reach it, so reading the first row of a long stream does not charge the rest', () => {
      // Three rows of 40,000 samples inflate to more than one chunk.
      const samples = Array.from({ length: 120_000 }, (_, index) => (index * 7) % 251);
      const encoded = flate(samples);
      const firstChunk = inflateStreamChunksOnce(encoded, { maxOutputBytes: Number.MAX_SAFE_INTEGER, meter: undefined }).next().value?.byteLength ?? 0;
      expect(firstChunk).toBeGreaterThanOrEqual(40_000);
      expect(firstChunk).toBeLessThan(120_000);
      const { internals, streams } = load([{ dictionary: '/Width 40000/Height 3/BitsPerComponent 8/Filter/FlateDecode', data: encoded }]);
      const grid = { width: 40_000, height: 3, channels: 1, bits: 8 } as const;
      const first = measured(() => take(rowsOf(openSampleRows(internals, at(streams, 0), optionsOf(grid))), 1));
      const all = measured(() => take(rowsOf(openSampleRows(internals, at(streams, 0), optionsOf(grid))), 3));
      expect([first.result, first.processed]).toStrictEqual([[samples.slice(0, 40_000)], encoded.length + firstChunk]);
      expect([all.result, all.processed]).toStrictEqual([
        [samples.slice(0, 40_000), samples.slice(40_000, 80_000), samples.slice(80_000)],
        encoded.length + 120_000,
      ]);
    });

    it('throws image-truncated at the first missing row after yielding the earlier rows, and not for data that just holds every row', () => {
      const { internals, streams } = load([
        { dictionary: '/Width 4/Height 3/BitsPerComponent 8/Filter/FlateDecode', data: flate(SAMPLES) },
        { dictionary: '/Width 4/Height 3/BitsPerComponent 8/Filter/FlateDecode', data: flate(SAMPLES.slice(0, 11)) },
      ]);
      const grid = { width: 4, height: 3, channels: 1, bits: 8 } as const;
      const full = measured(() => drain(rowsOf(openSampleRows(internals, at(streams, 0), optionsOf(grid)))));
      const short = measured(() => rowsUntilError(rowsOf(openSampleRows(internals, at(streams, 1), optionsOf(grid)))));
      expect(full.result).toStrictEqual([SAMPLES.slice(0, 4), SAMPLES.slice(4, 8), SAMPLES.slice(8)]);
      expect(short.result.rows).toStrictEqual([SAMPLES.slice(0, 4), SAMPLES.slice(4, 8)]);
      expect(short.result.error).toBeInstanceOf(ParseError);
      expect(short.result.error).toStrictEqual(expect.objectContaining({ reason: 'image-truncated' }));
    });

    it('yields the declared rows and ends when the inflated data holds a whole row more in the same chunk', () => {
      // 4 by 2 grey samples over 12 inflated bytes, which arrive as one chunk: rows 12 250 7 99 and 0 31 64 200, then the iterator ends without cutting 141 18 3 77; the meter is charged the encoded bytes and all 12 inflated ones, the image budget the declared 4 × 2.
      const encoded = flate(SAMPLES);
      const { internals, streams } = load([{ dictionary: '/Width 4/Height 2/BitsPerComponent 8/Filter/FlateDecode', data: encoded }]);
      const run = measured(() => drain(rowsOf(openSampleRows(internals, at(streams, 0), optionsOf({ width: 4, height: 2, channels: 1, bits: 8 })))));
      expect(run).toStrictEqual({ result: [SAMPLES.slice(0, 4), SAMPLES.slice(4, 8)], processed: encoded.length + 12, images: 8 });
    });

    it('undoes TIFF Predictor 2 on 8-bit RGB samples, each component predicted from the same component of the sample to its left (ISO 32000-1:2008, 7.4.4.4)', () => {
      // Rows 10 20 30, 15 25 35 and 200 100 50, 190 120 40, encoded as their differences modulo 256.
      const encoded = flate([10, 20, 30, 5, 5, 5, 200, 100, 50, 246, 20, 246]);
      const { internals, streams } = load([
        { dictionary: '/Width 2/Height 2/BitsPerComponent 8/Filter/FlateDecode/DecodeParms<</Predictor 2/Colors 3/Columns 2>>', data: encoded },
      ]);
      const rows = measured(() => drain(rowsOf(openSampleRows(internals, at(streams, 0), optionsOf({ width: 2, height: 2, channels: 3, bits: 8 })))));
      expect(rows.result).toStrictEqual([
        [10, 20, 30, 15, 25, 35],
        [200, 100, 50, 190, 120, 40],
      ]);
    });

    it('undoes TIFF Predictor 2 on packed 4-bit samples, modulo 16', () => {
      // Samples 3, 12, 7 are encoded as 3, 9 and 11, which is 7 - 12 modulo 16.
      const { internals, streams } = load([
        {
          dictionary: '/Width 3/Height 1/BitsPerComponent 4/Filter/FlateDecode/DecodeParms<</Predictor 2/BitsPerComponent 4/Columns 3>>',
          data: flate([0x39, 0xb0]),
        },
      ]);
      const rows = measured(() => drain(rowsOf(openSampleRows(internals, at(streams, 0), optionsOf({ width: 3, height: 1, channels: 1, bits: 4 })))));
      expect(rows.result).toStrictEqual([[0x3c, 0x70]]);
    });

    it('undoes PNG predictors Sub, Up, Average and Paeth tagged on successive rows, each row from the row above it undone (ISO 32000-1:2008, 7.4.4.4)', () => {
      // 2 RGB samples a row, so the byte to the left of a component is three back. The rows are 10 20 30 40 60 90, 12 25 33 50 70 80, 100 90 80 100 50 90 and 101 95 70 120 40 45.
      // Sub (1): 10 20 30, then 40 − 10, 60 − 20 and 90 − 30. Up (2): row 1 less row 0, 2 5 3 10 10 and 80 − 90 = 246.
      // Average (3): less floor((left + above) / 2), where the left of the first sample is 0: 100 − 6, 90 − 12, 80 − 16, then 100 − 75, 50 − 80 = 226 and 90 − 80. Rounding the average up instead would give 90 − 13 for the second byte.
      // Paeth (4): the first sample predicts from above, its left and upper left being 0: 101 − 100, 95 − 90, 70 − 80 = 246; the second picks the left 101 for red, the above 50 for green and the upper left 80 for blue: 19, 246 and 45 − 80 = 221.
      const encoded = flate([1, 10, 20, 30, 30, 40, 60, 2, 2, 5, 3, 10, 10, 246, 3, 94, 78, 64, 25, 226, 10, 4, 1, 5, 246, 19, 246, 221]);
      const { internals, streams } = load([
        { dictionary: '/Width 2/Height 4/BitsPerComponent 8/Filter/FlateDecode/DecodeParms<</Predictor 15/Colors 3/Columns 2>>', data: encoded },
      ]);
      const rows = measured(() => drain(rowsOf(openSampleRows(internals, at(streams, 0), optionsOf({ width: 2, height: 4, channels: 3, bits: 8 })))));
      expect(rows.result).toStrictEqual([
        [10, 20, 30, 40, 60, 90],
        [12, 25, 33, 50, 70, 80],
        [100, 90, 80, 100, 50, 90],
        [101, 95, 70, 120, 40, 45],
      ]);
    });

    it('undoes Paeth on every row of a stream, each row predicted from the row above as undone', () => {
      // The rows 10 20 30 40 60 90, 60 88 33 20 30 35 and 100 90 80 100 50 90, all tagged Paeth (4), 2 RGB samples a row. With p = left + above − upper left, the predictor is whichever of left, above and upper left is nearest p, in that order on a tie.
      // Row 0: above and upper left are 0, so each byte predicts from its left: 10 20 30 30 40 60.
      // Row 1: the first sample predicts from above, 50 68 3; the second from its left for red and green, 20 − 60 = 216 and 30 − 88 = 198, and from above for blue, 35 − 90 = 201.
      // Row 2: the first sample from above, 40 2 47; the second from the upper left 60 for red (p = 100 + 20 − 60 = 60), from above 30 for green (p = 32) and from its left 80 for blue (p = 82): 40, 20 and 10.
      const encoded = flate([4, 10, 20, 30, 30, 40, 60, 4, 50, 68, 3, 216, 198, 201, 4, 40, 2, 47, 40, 20, 10]);
      const { internals, streams } = load([
        { dictionary: '/Width 2/Height 3/BitsPerComponent 8/Filter/FlateDecode/DecodeParms<</Predictor 14/Colors 3/Columns 2>>', data: encoded },
      ]);
      const rows = measured(() => drain(rowsOf(openSampleRows(internals, at(streams, 0), optionsOf({ width: 2, height: 3, channels: 3, bits: 8 })))));
      expect(rows.result).toStrictEqual([
        [10, 20, 30, 40, 60, 90],
        [60, 88, 33, 20, 30, 35],
        [100, 90, 80, 100, 50, 90],
      ]);
    });

    it('cuts image rows from predictor rows shorter than them, undoing a partial last predictor row as far as it goes, as decodeStream does', () => {
      // DeviceGray images of 9 by 3 and 6 by 3 samples, 27 and 18 bytes, predicted in rows of 4 bytes: the last predictor row holds 3 bytes and 2.
      const samples = [12, 250, 7, 99, 0, 31, 64, 200, 3, 77, 141, 18, 5, 66, 190, 240, 1, 33, 120, 9, 44, 202, 17, 88, 230, 61, 150];
      const predictorRows = (count: number): Array<Array<number>> =>
        Array.from({ length: Math.ceil(count / 4) }, (_, row) => samples.slice(row * 4, Math.min(count, row * 4 + 4)));
      // PNG Up (2): each byte less the byte above it.
      const up = predictorRows(27).flatMap((row, index) => [
        2,
        ...row.map((byte, column) => (byte - (index === 0 ? 0 : (samples[(index - 1) * 4 + column] ?? 0)) + 256) % 256),
      ]);
      // TIFF Predictor 2: each byte after the first of a row less the byte to its left.
      const tiff = predictorRows(18).flatMap(row => row.map((byte, column) => (column === 0 ? byte : (byte - (row[column - 1] ?? 0) + 256) % 256)));
      const { internals, streams } = load([
        { dictionary: '/Width 9/Height 3/BitsPerComponent 8/Filter/FlateDecode/DecodeParms<</Predictor 12/Columns 4>>', data: flate(up) },
        { dictionary: '/Width 6/Height 3/BitsPerComponent 8/Filter/FlateDecode/DecodeParms<</Predictor 2/Columns 4>>', data: flate(tiff) },
      ]);
      const png = measured(() => drain(rowsOf(openSampleRows(internals, at(streams, 0), optionsOf({ width: 9, height: 3, channels: 1, bits: 8 })))));
      const tiffRows = measured(() => drain(rowsOf(openSampleRows(internals, at(streams, 1), optionsOf({ width: 6, height: 3, channels: 1, bits: 8 })))));
      expect([png.result, tiffRows.result]).toStrictEqual([
        [samples.slice(0, 9), samples.slice(9, 18), samples.slice(18, 27)],
        [samples.slice(0, 6), samples.slice(6, 12), samples.slice(12, 18)],
      ]);
    });

    it('decodes a TIFF predictor row longer than the image row only as far as the chunk that holds the image row, under predictorRows any', () => {
      // A DeviceGray image of 3,509 by 1 samples whose TIFF predictor rows are 4,194,304 samples of 1 bit, 524,288 bytes: the first inflated chunk of 64 KiB is undone as it arrives and fills the predictor's first chunk, which holds the image row.
      const data = Uint8Array.from({ length: 524_288 }, (_, index) => (index * 37 + 11) % 256);
      const encoded = deflateZlib(data);
      const { internals, streams } = load([
        {
          dictionary: '/Width 3509/Height 1/BitsPerComponent 8/Filter/FlateDecode/DecodeParms<</Predictor 2/BitsPerComponent 1/Columns 4194304>>',
          data: encoded,
        },
      ]);
      // Each bit of the row is its encoded bit plus the bit before it, modulo 2 (ISO 32000-1:2008, 7.4.4.4, NOTE 1).
      let bit = 0;
      const expected = [...data.subarray(0, 3509)].map(byte => {
        let decoded = 0;
        for (let shift = 7; shift >= 0; shift--) {
          bit ^= (byte >> shift) & 1;
          decoded |= bit << shift;
        }
        return decoded;
      });
      const grid = { width: 3509, height: 1, channels: 1, bits: 8 } as const;
      const rows = measured(() => drain(rowsOf(openSampleRows(internals, at(streams, 0), optionsOf(grid, { predictorRows: 'any' })))));
      expect(rows).toStrictEqual({ result: [expected], processed: encoded.length + 65_536 + 65_536, images: 3509 });
    });

    it("reserves the stages' buffers and the predictor's row while the rows are read, refused past the memory's room and released when the iterator is returned", () => {
      // The FlateDecode stage holds 2 × 64 KiB of chunks, its 32 KiB window and 128.25 KiB of Huffman tables, 295,168 bytes; the predictor's stage 2 × 64 KiB, 131,072 bytes; and its row of 2 RGB samples 6 bytes: 426,246 bytes.
      const dictionary = '/Width 2/Height 2/BitsPerComponent 8/Filter/FlateDecode/DecodeParms<</Predictor 2/Colors 3/Columns 2>>';
      const { internals, streams } = load([{ dictionary, data: flate([10, 20, 30, 5, 5, 5, 200, 100, 50, 246, 20, 246]) }]);
      const grid = { width: 2, height: 2, channels: 3, bits: 8 } as const;
      const memory = new RenderMemory({ maxRenderBytes: 426_246 });
      const held = measured(() => {
        const rows = rowsOf(openSampleRows(internals, at(streams, 0), optionsOf(grid, { memory })));
        const first = take(rows, 1);
        rows.return?.(undefined);
        return { first, peak: memory.peakBytes, after: memory.usedBytes };
      });
      expect(held.result).toStrictEqual({ first: [[10, 20, 30, 15, 25, 35]], peak: 426_246, after: 0 });
      const tight = new RenderMemory({ maxRenderBytes: 426_245 });
      expect(() => measured(() => take(rowsOf(openSampleRows(internals, at(streams, 0), optionsOf(grid, { memory: tight }))), 1))).toThrow(
        expect.objectContaining({ reason: 'max-render-bytes' }),
      );
      expect(tight.usedBytes).toBe(0);
    });

    it.each([
      ['Predictor 15/Colors 1000000000/Columns 99999999', 'PNG rows of 99,999,999,000,000,000 bytes', [0, 0]],
      ['Predictor 2/Colors 1000000000/Columns 99999999', 'TIFF rows of as many', [2, 0]],
      ['Predictor 15/Colors 10000000/Columns 100000000/BitsPerComponent 16', 'rows of 2,000,000,000,000,000 bytes', [0, 0]],
    ])(
      'refuses a predictor of %s, %s, with ResourceLimitError predictor-row-bytes before reserving its row, and under predictorRows any decodes the bytes that arrive',
      (parameters, _rows, firstRow) => {
        // The 6 bytes 2 0 0 2 0 0 are the start of a first predictor row: tagged Up from a row of zeros under a PNG predictor, and the first sample under TIFF Predictor 2, so either way they decode to themselves less a PNG tag.
        const dictionary = `/Width 2/Height 2/BitsPerComponent 8/Filter/FlateDecode/DecodeParms<</${parameters}>>`;
        const { internals, streams } = load([{ dictionary, data: flate([2, 0, 0, 2, 0, 0]) }]);
        const grid = { width: 2, height: 2, channels: 1, bits: 8 } as const;
        const memory = new RenderMemory();
        const first = (): Array<Array<number>> =>
          measured(() => take(rowsOf(openSampleRows(internals, at(streams, 0), optionsOf(grid, { memory }))), 1)).result;
        expect(first).toThrow(ResourceLimitError);
        expect(first).toThrow(expect.objectContaining({ reason: 'predictor-row-bytes' }));
        expect(memory.usedBytes).toBe(0);
        const any = measured(() => {
          const rows = rowsOf(openSampleRows(internals, at(streams, 0), optionsOf(grid, { memory, predictorRows: 'any' })));
          const read = take(rows, 1);
          rows.return?.(undefined);
          return read;
        });
        expect({ first: any.result, after: memory.usedBytes }).toStrictEqual({ first: [firstRow], after: 0 });
      },
    );
  });

  describe('other chains of stream filters, streamed', () => {
    it('streams an LZWDecode stream past maxDecodedBytes, charging the encoded and decoded bytes and the declared size', () => {
      const samples = [5, 250, 17, 130, 66, 201, 9, 44, 180, 33, 91, 222];
      const encoded = lzwLiterals(samples);
      const { internals, streams } = load([{ dictionary: '/Width 4/Height 3/BitsPerComponent 8/Filter/LZWDecode', data: encoded }], { maxDecodedBytes: 11 });
      const rows = measured(() => drain(rowsOf(openSampleRows(internals, at(streams, 0), optionsOf({ width: 4, height: 3, channels: 1, bits: 8 })))));
      expect(rows).toStrictEqual({
        result: [samples.slice(0, 4), samples.slice(4, 8), samples.slice(8)],
        processed: encoded.length + 12,
        images: 12,
      });
    });

    // The LZWDecode stage holds its 64 KiB output chunk and the full one being read, 2 × 65,536, its table of 4,096 entries of 6 bytes and an entry of 4,096 bytes: 159,744.
    it("reserves the LZWDecode stage's 159,744 bytes while the rows are read, refused one byte short and released when the iterator is returned", () => {
      const { internals, streams } = load([
        { dictionary: '/Width 4/Height 3/BitsPerComponent 8/Filter/LZWDecode', data: lzwLiterals([5, 250, 17, 130, 66, 201, 9, 44, 180, 33, 91, 222]) },
      ]);
      const grid = { width: 4, height: 3, channels: 1, bits: 8 } as const;
      const memory = new RenderMemory({ maxRenderBytes: 159_744 });
      const held = measured(() => {
        const rows = rowsOf(openSampleRows(internals, at(streams, 0), optionsOf(grid, { memory })));
        const first = take(rows, 1);
        const during = memory.usedBytes;
        rows.return?.(undefined);
        return { first, during, after: memory.usedBytes };
      });
      expect(held.result).toStrictEqual({ first: [[5, 250, 17, 130]], during: 159_744, after: 0 });
      const tight = new RenderMemory({ maxRenderBytes: 159_743 });
      const open = (): void => {
        measured(() => take(rowsOf(openSampleRows(internals, at(streams, 0), optionsOf(grid, { memory: tight }))), 1));
      };
      expect(open).toThrow(ResourceLimitError);
      expect(open).toThrow(expect.objectContaining({ reason: 'max-render-bytes' }));
      expect(tight.usedBytes).toBe(0);
    });

    it('decodes no more of a RunLengthDecode stream than the 64 KiB chunk that holds the rows asked for', () => {
      // ISO 32000-1:2008, 7.4.5: a length byte of 129 repeats the next byte 128 times; 2,048 such runs of the byte 7 and 128, the end of data, give 4 rows of 65,536 bytes.
      const encoded = Uint8Array.from({ length: 2048 * 2 + 1 }, (_, index) => (index === 4096 ? 128 : index % 2 === 0 ? 129 : 7));
      const { internals, streams } = load([{ dictionary: '/Width 65536/Height 4/BitsPerComponent 8/Filter/RunLengthDecode', data: encoded }]);
      const run = measured(() => take(rowsOf(openSampleRows(internals, at(streams, 0), optionsOf({ width: 65_536, height: 4, channels: 1, bits: 8 }))), 1));
      expect(run.result).toStrictEqual([Array.from({ length: 65_536 }, () => 7)]);
      expect(run.processed).toBe(encoded.length + 65_536);
      expect(run.images).toBe(4 * 65_536);
    });

    it('throws image-truncated at the first missing row of a streamed chain', () => {
      const { internals, streams } = load([
        { dictionary: '/Width 4/Height 3/BitsPerComponent 8/Filter/ASCIIHexDecode', data: hex(Uint8Array.of(1, 2, 3, 4, 5, 6, 7, 8, 9)) },
      ]);
      const short = measured(() => rowsUntilError(rowsOf(openSampleRows(internals, at(streams, 0), optionsOf({ width: 4, height: 3, channels: 1, bits: 8 })))));
      expect(short.result.rows).toStrictEqual([
        [1, 2, 3, 4],
        [5, 6, 7, 8],
      ]);
      expect(short.result.error).toBeInstanceOf(ParseError);
      expect(short.result.error).toStrictEqual(expect.objectContaining({ reason: 'image-truncated' }));
    });

    it.each([
      [
        'refused by beforeRead',
        '1',
        {
          beforeRead: read => {
            if (read.kind === 'object' && read.objectNumber === 99) {
              throw new Error('refused');
            }
          },
        },
      ],
      ['that does not parse', '<</A', {}],
    ] satisfies Array<[string, string, LoadOptions]>)(
      'reads the rows of an ASCIIHexDecode stream whose unused DecodeParms Predictor is an indirect object %s without reading it',
      (_case, body, options) => {
        const { internals, streams } = load(
          [
            {
              dictionary: '/Width 2/Height 2/BitsPerComponent 8/Filter/ASCIIHexDecode/DecodeParms<</Predictor 99 0 R>>',
              data: hex(Uint8Array.of(9, 80, 160, 3)),
            },
          ],
          options,
          [{ number: 99, body }],
        );
        const rows = measured(() => drain(rowsOf(openSampleRows(internals, at(streams, 0), optionsOf({ width: 2, height: 2, channels: 1, bits: 8 })))));
        expect(rows.result).toStrictEqual([
          [9, 80],
          [160, 3],
        ]);
      },
    );
  });

  describe('DCTDecode', () => {
    it('yields the full-scale rows, charging the encoded bytes, then the width of each row before it is made', () => {
      const { internals, streams } = load([{ dictionary: '/Width 17/Height 9/BitsPerComponent 8/Filter/DCTDecode', data: JPEG }]);
      const run = measured(() => {
        const opened = openSampleRows(internals, at(streams, 0), optionsOf(JPEG_GRID));
        return { shape: opened.kind === 'rows' ? [opened.width, opened.height, opened.channels, opened.bits] : opened, rows: take(rowsOf(opened), 9) };
      });
      // A sequential frame in one scan keeps no coefficients, so nothing is charged for them.
      expect(run).toStrictEqual({ result: { shape: [17, 9, 1, 8], rows: JPEG_ROWS }, processed: JPEG.length + 9 * 17, images: 17 * 9 });
    });

    it('yields an eighth of the size, rounded up, from the DC terms when its cells each span 8 samples or more', () => {
      const { internals, streams } = load([{ dictionary: '/Width 17/Height 9/BitsPerComponent 8/Filter/DCTDecode', data: JPEG }]);
      const run = measured(() => {
        // 2 × 8 ≤ 17 across and 1 × 8 ≤ 9 down.
        const opened = openSampleRows(internals, at(streams, 0), optionsOf(JPEG_GRID, { cells: { columns: 2, rows: 1 } }));
        return { shape: opened.kind === 'rows' ? [opened.width, opened.height, opened.channels, opened.bits] : opened, rows: take(rowsOf(opened), 2) };
      });
      expect(run).toStrictEqual({
        result: {
          shape: [3, 2, 1, 8],
          rows: [
            [131, 126, 136],
            [137, 135, 139],
          ],
        },
        processed: JPEG.length + 2 * 3,
        images: 17 * 9,
      });
    });

    it('decodes the filters before DCTDecode whole first, charging the encoded bytes, the items of Filter and their output as the stream decoding does', () => {
      const encoded = hex(JPEG);
      const { internals, streams } = load([{ dictionary: '/Width 17/Height 9/BitsPerComponent 8/Filter[/AHx/DCTDecode]', data: encoded }]);
      const run = measured(() => take(rowsOf(openSampleRows(internals, at(streams, 0), optionsOf(JPEG_GRID))), 9));
      expect(run).toStrictEqual({ result: JPEG_ROWS, processed: encoded.length + 2 * 128 + JPEG.length + 9 * 17, images: 17 * 9 });
    });

    it('undoes a predictor before DCTDecode whose row, the whole JPEG data, is longer than the image row, under predictorRows within-image-row', () => {
      // One PNG Sub row (ISO 32000-1:2008, 7.4.4.4) of the JPEG's bytes, each less the byte to its left: a predictor row far longer than the 17-byte image row.
      const sub = [...JPEG].map((byte, index) => (byte - (JPEG[index - 1] ?? 0) + 256) % 256);
      const dictionary = `/Width 17/Height 9/BitsPerComponent 8/Filter[/FlateDecode/DCTDecode]/DecodeParms[<</Predictor 11/Columns ${String(JPEG.length)}>> null]`;
      const { internals, streams } = load([{ dictionary, data: flate([1, ...sub]) }]);
      const run = measured(() => take(rowsOf(openSampleRows(internals, at(streams, 0), optionsOf(JPEG_GRID, { predictorRows: 'within-image-row' }))), 9));
      expect(run.result).toStrictEqual(JPEG_ROWS);
    });

    it('throws ParseError stream-filter for a ColorTransform other than 0 or 1 (ISO 32000-1:2008, 7.4.8, Table 13)', () => {
      const { internals, streams } = load([
        { dictionary: '/Width 17/Height 9/BitsPerComponent 8/Filter/DCTDecode/DecodeParms<</ColorTransform 2>>', data: JPEG },
        { dictionary: '/Width 17/Height 9/BitsPerComponent 8/Filter/DCTDecode/DecodeParms<</ColorTransform 1>>', data: JPEG },
        { dictionary: '/Width 17/Height 9/BitsPerComponent 8/Filter/DCTDecode/DecodeParms<</ColorTransform -1>>', data: JPEG },
        { dictionary: '/Width 17/Height 9/BitsPerComponent 8/Filter/DCTDecode/DecodeParms<</ColorTransform 0>>', data: JPEG },
      ]);
      const open = (index: number): Measured<Array<Array<number>>> =>
        measured(() => take(rowsOf(openSampleRows(internals, at(streams, index), optionsOf(JPEG_GRID))), 9));
      // 2 and -1 are one past each end of the values Table 13 allows; -1 is refused, not read as an absent entry.
      for (const index of [0, 2]) {
        expect(() => open(index)).toThrow(ParseError);
        expect(() => open(index)).toThrow(expect.objectContaining({ reason: 'stream-filter' }));
      }
      // ColorTransform is ignored for one component.
      expect(open(1).result).toStrictEqual(JPEG_ROWS);
      expect(open(3).result).toStrictEqual(JPEG_ROWS);
    });

    it("throws ParseError image-invalid for a JPEG whose components are not the colour space's", () => {
      const { internals, streams } = load([{ dictionary: '/Width 17/Height 9/BitsPerComponent 8/Filter/DCTDecode', data: JPEG }]);
      const open = (): void => {
        measured(() => openSampleRows(internals, at(streams, 0), optionsOf({ ...JPEG_GRID, channels: 3 })));
      };
      expect(open).toThrow(ParseError);
      expect(open).toThrow(expect.objectContaining({ reason: 'image-invalid' }));
    });

    it("throws ParseError image-invalid for a JPEG with more components than the colour space's, and reads the same JPEG in a space of its three", () => {
      const dictionary = '/Width 8/Height 8/BitsPerComponent 8/Filter/DCTDecode/DecodeParms<</ColorTransform 0>>';
      const { internals, streams } = load([{ dictionary, data: THREE_COMPONENT_JPEG }]);
      const open = (channels: number): Measured<Array<Array<number>>> =>
        measured(() => take(rowsOf(openSampleRows(internals, at(streams, 0), optionsOf({ width: 8, height: 8, channels, bits: 8 }))), 8));
      expect(() => open(1)).toThrow(ParseError);
      expect(() => open(1)).toThrow(expect.objectContaining({ reason: 'image-invalid' }));
      // ColorTransform 0 keeps the components as stored: 128 + 3, 128 − 5 and 128 + 10 for every sample.
      const row = Array.from({ length: 8 }, () => [131, 123, 138]).flat();
      expect(open(3).result).toStrictEqual(Array.from({ length: 8 }, () => row));
    });
  });

  describe('DCTDecode from a source read in pages', () => {
    // The length of the image's data, the JPEG and junk after it, the same for every JPEG so that where the data starts does not depend on it.
    const LENGTH = 6 * PAGED_JPEG_PAGE;
    // Every height used has three digits, so the data starts at the same offset for each.
    const START = startOf(fileOf(100, new Uint8Array(LENGTH)));
    // Each span of the data as a read of the source asks for it, the first from the data's start to the end of its page and each other a page or what is left of the data.
    const SPANS = Array.from({ length: 7 }, (_, index) => {
      const offset = index === 0 ? START : (Math.floor(START / PAGED_JPEG_PAGE) + index) * PAGED_JPEG_PAGE;
      return [offset, Math.min(PAGED_JPEG_PAGE * (Math.floor(offset / PAGED_JPEG_PAGE) + 1), START + LENGTH) - offset] as const;
    });
    // The span that holds the byte `position` bytes into the data.
    const spanAt = (position: number): number => Math.floor((START + position) / PAGED_JPEG_PAGE) - Math.floor(START / PAGED_JPEG_PAGE);

    interface PagedJpeg {
      readonly bytes: Uint8Array;
      readonly rows: number;
      /** Where the JPEG's entropy-coded data starts and ends, counted from the data's start. */
      readonly scan: readonly [number, number];
    }

    // A file whose image data is a JPEG whose EOI marker ends `end` bytes into the data, after a comment segment of at least `least` bytes and fewer than 400 more, followed by junk to LENGTH bytes.
    const pagedJpeg = (end: number, least = 0): PagedJpeg => {
      for (let rows = 13; rows < 125; rows++) {
        const comment = end - jpegOf(rows, 0).length;
        if (comment >= least && comment < least + 400) {
          const jpeg = jpegOf(rows, comment);
          const data = new Uint8Array(LENGTH).fill(0x6a);
          data.set(jpeg);
          const bytes = fileOf(rows, data);
          if (startOf(bytes) !== START) {
            throw new Error('the data moved');
          }
          const sos = jpeg.findIndex((byte, index) => byte === 0xff && jpeg[index + 1] === 0xda);
          return { bytes, rows, scan: [sos + 2 + 256 * (jpeg[sos + 2] ?? 0) + (jpeg[sos + 3] ?? 0), jpeg.length - 2] };
        }
      }
      throw new Error(`no JPEG ends ${String(end)} bytes into the data`);
    };

    const inData = ([offset]: readonly [number, number]): boolean => offset >= START && offset < START + LENGTH;
    const segmentsOf = (bytes: Uint8Array): Array<Uint8Array> =>
      Array.from({ length: Math.ceil(bytes.length / PAGED_JPEG_PAGE) }, (_, index) => bytes.subarray(index * PAGED_JPEG_PAGE, (index + 1) * PAGED_JPEG_PAGE));
    // The end of the JPEG's EOI marker in the middle of the data's third span, on the last byte of that span, and on the first byte of the fourth.
    const THIRD_END = (Math.floor(START / PAGED_JPEG_PAGE) + 3) * PAGED_JPEG_PAGE - START;
    const ends: ReadonlyArray<readonly [string, number]> = [
      ['in the middle of the third span', THIRD_END - PAGED_JPEG_PAGE / 2],
      ['on the last byte of the third span', THIRD_END],
      ['on the first byte of the fourth span', THIRD_END + 1],
    ];

    it.each(ends)(
      'reads the pages up to the one that holds an EOI marker %s, and then the scan again from its start, yielding and charging the rows the segment array does',
      (_name, end) => {
        const { bytes, rows, scan } = pagedJpeg(end);
        const reads: Array<readonly [number, number]> = [];
        const paged = loaded(loadDocument(pagedSource(bytes, reads), { sourcePageBytes: PAGED_JPEG_PAGE }), 1);
        reads.length = 0;
        const read = ({ internals, streams }: Loaded) => measured(() => drain(rowsOf(openSampleRows(internals, at(streams, 0), optionsOf(gridOf(rows))))));
        const run = read(paged);
        expect(run).toStrictEqual(read(loaded(loadDocument(segmentsOf(bytes)), 1)));
        expect(run.result).toStrictEqual(expectedRows(rows));
        expect(reads.filter(inData)).toStrictEqual([...SPANS.slice(0, spanAt(end - 1) + 1), ...SPANS.slice(spanAt(scan[0]), spanAt(scan[1] - 1) + 1)]);
      },
    );

    it('reads the pages up to the one that holds the EOI marker once when the scan starts in the page before it, which it keeps', () => {
      const end = THIRD_END - PAGED_JPEG_PAGE / 2;
      // The comment runs past the end of the data's first span, so that the scan starts in the second.
      const { bytes, rows, scan } = pagedJpeg(end, PAGED_JPEG_PAGE - (START % PAGED_JPEG_PAGE) + 200);
      expect([spanAt(scan[0]), spanAt(end - 1)]).toStrictEqual([1, 2]);
      const reads: Array<readonly [number, number]> = [];
      const paged = loaded(loadDocument(pagedSource(bytes, reads), { sourcePageBytes: PAGED_JPEG_PAGE }), 1);
      reads.length = 0;
      const run = measured(() => drain(rowsOf(openSampleRows(paged.internals, at(paged.streams, 0), optionsOf(gridOf(rows))))));
      expect(run.result).toStrictEqual(expectedRows(rows));
      expect(reads.filter(inData)).toStrictEqual(SPANS.slice(0, 3));
    });

    it('reads the pages up to the EOI marker once when fill bytes over more than two pages precede it (ITU-T T.81 (1992), B.1.1.2), and then the scan again', () => {
      const rows = 13;
      const plain = jpegOf(rows, 0);
      // 12,500 fill bytes before the EOI marker run over more than the two pages the layout keeps.
      const jpeg = Uint8Array.from([...plain.subarray(0, -2), ...Array.from({ length: 12_500 }, () => 0xff), 0xff, 0xd9]);
      const data = new Uint8Array(LENGTH).fill(0x6a);
      data.set(jpeg);
      const bytes = fileOf(rows, data);
      const sos = plain.findIndex((byte, index) => byte === 0xff && plain[index + 1] === 0xda);
      const scan = [sos + 2 + 256 * (plain[sos + 2] ?? 0) + (plain[sos + 3] ?? 0), plain.length - 2] as const;
      expect([startOf(bytes), spanAt(scan[0]), spanAt(scan[1] - 1), spanAt(jpeg.length - 1)]).toStrictEqual([START, 0, 0, 3]);
      const reads: Array<readonly [number, number]> = [];
      const paged = loaded(loadDocument(pagedSource(bytes, reads), { sourcePageBytes: PAGED_JPEG_PAGE }), 1);
      reads.length = 0;
      const read = ({ internals, streams }: Loaded) => measured(() => drain(rowsOf(openSampleRows(internals, at(streams, 0), optionsOf(gridOf(rows))))));
      const run = read(paged);
      expect(run).toStrictEqual(read(loaded(loadDocument(segmentsOf(bytes)), 1)));
      expect(run.result).toStrictEqual(expectedRows(rows));
      expect(reads.filter(inData)).toStrictEqual([...SPANS.slice(0, 4), SPANS[0]]);
    });

    it('reads the JPEG within a maxSourceReadBytes of what it asks for, and refuses its last read one byte past it after yielding the rows decoded before that read', () => {
      const { bytes, rows } = pagedJpeg(THIRD_END - PAGED_JPEG_PAGE / 2);
      const reads: Array<readonly [number, number]> = [];
      const paged = loaded(loadDocument(pagedSource(bytes, reads), { sourcePageBytes: PAGED_JPEG_PAGE }), 1);
      const opened = () => rowsOf(openSampleRows(paged.internals, at(paged.streams, 0), optionsOf(gridOf(rows))));
      reads.length = 0;
      expect(withBudgets(operationBudgets(UNLIMITED), () => drain(opened()))).toStrictEqual(expectedRows(rows));
      const asked = reads.reduce((sum, [, length]) => sum + length, 0);
      expect(withBudgets(operationBudgets({ ...UNLIMITED, maxSourceReadBytes: asked }), () => drain(opened()))).toStrictEqual(expectedRows(rows));
      const refused = withBudgets(operationBudgets({ ...UNLIMITED, maxSourceReadBytes: asked - 1 }), () => rowsUntilError(opened()));
      expect(refused.error).toBeInstanceOf(ResourceLimitError);
      expect(refused.error).toMatchObject({ reason: 'max-source-read-bytes' });
      // The scan's first two spans are read again before its third, so the 70 MCU rows of 8 rows decoded before the scan reaches the third are yielded first.
      expect(refused.rows).toStrictEqual(expectedRows(rows).slice(0, 560));
    });

    it.each<readonly [string, number, (target: Uint8Array) => number, new (...args: never) => Error, string]>([
      [
        'a throw at the first read of the third span',
        1,
        () => {
          throw new Error('gone');
        },
        ResourceLimitError,
        'source-read-failed',
      ],
      [
        'a throw at its second read',
        2,
        () => {
          throw new Error('gone');
        },
        ResourceLimitError,
        'source-read-failed',
      ],
      ['a short count at the first read of the third span', 1, target => target.length - 1, InvalidArgumentError, 'source-read-result'],
      ['a short count at its second read', 2, target => target.length - 1, InvalidArgumentError, 'source-read-result'],
    ])('passes %s through the decoder as the source refused it', (_name, occurrence, fail, type, reason) => {
      const { bytes, rows } = pagedJpeg(THIRD_END - PAGED_JPEG_PAGE / 2);
      let seen = 0;
      const paged = loaded(
        loadDocument(
          pagedSource(bytes, [], (offset, target) => {
            if (offset === (Math.floor(START / PAGED_JPEG_PAGE) + 2) * PAGED_JPEG_PAGE) {
              seen++;
              if (seen === occurrence) {
                return fail(target);
              }
            }
            return undefined;
          }),
          { sourcePageBytes: PAGED_JPEG_PAGE },
        ),
        1,
      );
      const read = () => measured(() => drain(rowsOf(openSampleRows(paged.internals, at(paged.streams, 0), optionsOf(gridOf(rows))))));
      let error: unknown;
      try {
        read();
      } catch (error_: unknown) {
        error = error_;
      }
      expect(error).toBeInstanceOf(type);
      expect(error).toMatchObject({ reason });
      expect(seen).toBe(occurrence);
    });
  });

  describe('undecodable filters', () => {
    it.each([
      ['/JPXDecode', 'JPXDecode'],
      ['/JBIG2Decode', 'JBIG2Decode'],
      ['/CCF', 'CCITTFaxDecode'],
      ['/CCITTFaxDecode', 'CCITTFaxDecode'],
      ['/Unknown', 'Unknown'],
      ['[/Unknown/JPXDecode]', 'Unknown'],
      ['[/FlateDecode/JPXDecode]', 'JPXDecode'],
      ['[/DCTDecode/FlateDecode]', 'DCTDecode'],
    ])('names the first filter of %s that is not decoded, %s, and charges nothing', (filter, name) => {
      const { internals, streams } = load([{ dictionary: `/Width 2/Height 2/BitsPerComponent 8/Filter${filter}`, data: Uint8Array.of(1, 2, 3, 4) }]);
      const run = measured(() => openSampleRows(internals, at(streams, 0), optionsOf({ width: 2, height: 2, channels: 1, bits: 8 })));
      expect(run).toStrictEqual({ result: { kind: 'undecodable', filter: name }, processed: 0, images: 0 });
    });
  });

  describe('the image budget', () => {
    it('is charged the declared size once per stream object in an operation, while the meter is charged each read', () => {
      const data = Uint8Array.of(10, 20, 30, 40, 50, 60);
      const { internals, streams } = load([
        { dictionary: '/Width 3/Height 2/BitsPerComponent 8', data },
        { dictionary: '/Width 3/Height 2/BitsPerComponent 8', data },
      ]);
      const grid = { width: 3, height: 2, channels: 1, bits: 8 } as const;
      const read = (stream: SampleStream): Array<Array<number>> => drain(rowsOf(openSampleRows(internals, stream, optionsOf(grid))));
      const sameTwice = measured(() => [read(at(streams, 0)), read(at(streams, 0))]);
      const twoObjects = measured(() => [read(at(streams, 0)), read(at(streams, 1))]);
      expect([sameTwice.processed, sameTwice.images]).toStrictEqual([12, 6]);
      expect([twoObjects.processed, twoObjects.images]).toStrictEqual([12, 12]);
    });
  });
});
