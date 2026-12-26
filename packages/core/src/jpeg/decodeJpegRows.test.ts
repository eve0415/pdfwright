import type { SegmentedStreamBytes } from '../object/streamBytes.ts';

import { describe, expect, it } from 'vitest';

import { ParseError } from '../error/parseError.ts';
import { ResourceLimitError } from '../error/resourceLimitError.ts';
import { AC_EOB, DC_CATEGORIES, dcBits, dcJpeg, dht, dqt, entropyBytes, jpeg, Q_EIGHT, segment, sof, sos } from '../testing/jpegFixture.ts';

import { decodeJpeg, decodeJpegRows } from './decodeJpeg.ts';

// A 24 by 20 DC-only grey JPEG in one sequential scan, 3 by 3 blocks of 8 by 8, each a different flat grey.
const GREY = dcJpeg({ width: 24, height: 20, differences: [12, -5, 9, -20, 3, 7, -11, 4, 15] });
// Three components, the first sampled 2 by 2 and the others 1 by 1, so that one MCU row covers 16 rows: 2 by 2 MCUs of 6 blocks each.
const SAMPLED = dcJpeg({
  width: 24,
  height: 20,
  sampling: [0x22, 0x11, 0x11],
  differences: Array.from({ length: 4 * 6 }, (_, index) => ((index * 7) % 9) - 4),
});

const rowsOf = (rows: Iterable<Uint8Array>): Array<Array<number>> => Array.from(rows, row => [...row]);

// An ICC_PROFILE APP2 segment holding chunk `sequence` of `count` (ICC.1:2022, Annex B.4).
const iccChunk = (sequence: number, count: number, samples: ReadonlyArray<number>): Array<number> =>
  segment(0xe2, [...new TextEncoder().encode('ICC_PROFILE\0'), sequence, count, ...samples]);

describe('decodeJpegRows', () => {
  it('gives the rows decodeJpeg gives, with the same header', () => {
    const { jpeg } = decodeJpegRows(GREY);
    const whole = decodeJpeg(GREY);
    expect(rowsOf(jpeg.rows())).toStrictEqual(rowsOf(whole.rows()));
    expect({ ...jpeg, rows: undefined }).toStrictEqual({ ...whole, rows: undefined });
  });

  it('bounds its samples by maxDecodedBytes only when it is given, since its caller holds one row at a time', () => {
    // 24 × 20 × 1 = 480 output bytes.
    expect(() => decodeJpeg(GREY, { maxDecodedBytes: 479 })).toThrow(expect.objectContaining({ reason: 'max-decoded-bytes' }));
    expect(decodeJpeg(GREY, { maxDecodedBytes: 480 }).height).toBe(20);
    expect(() => decodeJpegRows(GREY, { maxDecodedBytes: 479 })).toThrow(ResourceLimitError);
    expect(() => decodeJpegRows(GREY, { maxDecodedBytes: 479 })).toThrow(expect.objectContaining({ reason: 'max-decoded-bytes' }));
    expect(decodeJpegRows(GREY, { maxDecodedBytes: 480 }).jpeg.height).toBe(20);
    // 4,104 × 4,104 grey samples pass decodeJpeg's default of 16 MiB, and decodeJpegRows has none; no row is decoded here, so the scan holds one block.
    const large = jpeg(
      [Q_EIGHT, DC_CATEGORIES, AC_EOB, sof({ height: 4104, width: 4104, components: [[1, 0x11, 0]] }), sos([[1, 0x00]])],
      entropyBytes('00000'),
    );
    expect(() => decodeJpeg(large)).toThrow(expect.objectContaining({ reason: 'max-decoded-bytes' }));
    expect(decodeJpegRows(large).jpeg.height).toBe(4104);
  });

  it('walks a first scan of a frame of height 0 under the 65,535 lines DNL may give, not under the default maxDecodedBytes, which does not bound it', () => {
    // ITU-T T.81 (1992), B.2.2 and B.2.5: a grey frame 2,048 wide with Y = 0 whose DNL gives 1,040 lines, 256 by 130 blocks restarted after each row of blocks. Each block is a DC difference of +2,047 or −2,047 in turn, its category 11 code of 4 bits, 11 magnitude bits and the 1-bit end of block, 2 bytes, so the first scan holds 130 × 512 entropy-coded bytes and 129 restart markers, 66,818 bytes, before DNL.
    // Until DNL the walk is bounded by the default steps of the tallest frame its limits allow, 65,535 lines here; a maxDecodedBytes of 1 allows no line, leaving the 65,536 steps of a frame with no blocks, which the scan's bytes pass.
    // Each row of blocks begins at the predicted DC 0, so its blocks have the DC terms 2,047 and 0 in turn, 128 + 2,047 clamped to 255 and 128, and every row is 255 eight times, then 128 eight times, 128 times over.
    const width = 2048;
    const lines = 1040;
    const bytes = dcJpeg({
      width,
      height: lines,
      interval: width / 8,
      differences: Array.from({ length: (width / 8) * (lines / 8) }, (_, index) => (index % 2 === 0 ? 2047 : -2047)),
      dnl: { frameHeight: 0, lines },
    });
    const expected = Uint8Array.from({ length: width }, (_, column) => (Math.floor(column / 8) % 2 === 0 ? 255 : 128));
    const { jpeg: decoded } = decodeJpegRows(bytes);
    expect(() => decodeJpegRows(bytes, { maxDecodedBytes: 1 })).toThrow(expect.objectContaining({ reason: 'max-decode-steps' }));
    let rows = 0;
    let unlike = 0;
    for (const row of decoded.rows()) {
      rows++;
      if (row.length !== width || row.some((sample, column) => sample !== expected[column])) {
        unlike++;
      }
    }
    expect([decoded.sofHeight, decoded.frameHeight, rows, unlike]).toStrictEqual([0, lines, lines, 0]);
  });

  it.each([
    ['whole', [iccChunk(2, 2, [3, 4]), iccChunk(1, 2, [1, 2])]],
    ['with a chunk missing', [iccChunk(1, 2, [1, 2])]],
    ['with a chunk numbered 0', [iccChunk(0, 1, [1, 2])]],
    ['with a repeated chunk', [iccChunk(1, 1, [1, 2]), iccChunk(1, 1, [1, 2])]],
  ])('gives the rows of a JPEG whose ICC profile is %s, and no profile', (_name, before) => {
    // The bound is that of its two samples, which does not count a profile.
    const { jpeg: decoded } = decodeJpegRows(dcJpeg({ width: 2, height: 1, differences: [7], before }), { maxDecodedBytes: 2 });
    expect([decoded.iccProfile, rowsOf(decoded.rows())]).toStrictEqual([undefined, [[135, 135]]]);
  });

  it('still refuses an MCU row past maxRowBytes', () => {
    // One MCU row of the grey image: 3 MCUs of one 8 by 8 block, 192 bytes of planes, and one output row of 24 bytes.
    expect(decodeJpegRows(GREY, { maxRowBytes: 216 }).bandBytes).toBe(216);
    expect(() => decodeJpegRows(GREY, { maxRowBytes: 215 })).toThrow(ResourceLimitError);
    expect(() => decodeJpegRows(GREY, { maxRowBytes: 215 })).toThrow(expect.objectContaining({ reason: 'max-row-bytes' }));
  });

  it('gives the bytes and the output rows one MCU row holds', () => {
    expect(decodeJpegRows(GREY)).toMatchObject({ bandBytes: 216, bandRows: 8 });
    // Two MCUs across, each 4 blocks of the first component and 1 of each other, 6 × 64 bytes each, and one output row of 24 × 3 bytes; an MCU row covers 2 × 8 rows.
    expect(decodeJpegRows(SAMPLED)).toMatchObject({ bandBytes: 2 * 6 * 64 + 72, bandRows: 16 });
    // At eighth scale a block is one sample: 2 × 6 bytes and one output row of 3 × 3 bytes, over 2 rows.
    expect(decodeJpegRows(SAMPLED, { scale: 'eighth' })).toMatchObject({ bandBytes: 2 * 6 + 9, bandRows: 2 });
  });
});

// A 16 by 24 grey JPEG in one sequential scan, three MCU rows of two 8 by 8 blocks, whose greys are 148 and 113, 163 and 151, 160 and 190. Its eight entropy-coded bytes begin at offset 149 and EOI follows them at 157; the blocks' codes end after 10, 21, 32, 41, 50 and 60 bits, so the data's first 3 bytes hold MCU row 0 whole, its first 5 the first block of row 1 too, and its first 6 rows 0 and 1 whole.
const CUT_DIFFERENCES = [20, -35, 50, -12, 9, 30];
const WHOLE = dcJpeg({ width: 16, height: 24, differences: CUT_DIFFERENCES });
const ENTROPY_START = 149;

/** The rows an iteration yields before it throws, and what it throws, undefined when it ends. */
interface RowsRead {
  readonly rows: Array<Array<number>>;
  readonly error: unknown;
}

const rowsBeforeError = (rows: Iterable<Uint8Array>): RowsRead => {
  const read: Array<Array<number>> = [];
  try {
    for (const row of rows) {
      read.push([...row]);
    }
  } catch (error: unknown) {
    return { rows: read, error };
  }
  return { rows: read, error: undefined };
};

// A sequential scan of one component of one 8 by 8 block holding a DC difference, whose AC coefficients end at once.
const oneBlockScan = (id: number, difference: number): Array<number> => [...sos([[id, 0x00]]), ...entropyBytes(`${dcBits(difference)}0`)];

// One output row of the 16 by 24 image: 8 samples of each of its MCU row's two greys.
const greyRow = (left: number, right: number): Array<number> => [...Array.from({ length: 8 }, () => left), ...Array.from({ length: 8 }, () => right)];
const WHOLE_ROWS = [
  ...Array.from({ length: 8 }, () => greyRow(148, 113)),
  ...Array.from({ length: 8 }, () => greyRow(163, 151)),
  ...Array.from({ length: 8 }, () => greyRow(160, 190)),
];

// A frame of one 8 by 8 block of each of three components with the identifiers `ids`, after the segments `before`.
const labelled = (ids: ReadonlyArray<number>, before: ReadonlyArray<ReadonlyArray<number>> = []): Uint8Array =>
  jpeg(
    [...before, Q_EIGHT, DC_CATEGORIES, AC_EOB, sof({ height: 8, width: 8, components: ids.map(id => [id, 0x11, 0]) }), sos(ids.map(id => [id, 0x00]))],
    entropyBytes([20, -35, 50].map(difference => `${dcBits(difference)}0`).join('')),
  );

const text = (value: string): Array<number> => [...new TextEncoder().encode(value)];

describe('decodeJpegRows on components labelled R, G and B', () => {
  const RGB = [82, 71, 66];
  // JFIF 1.02: 14 bytes of fixed fields. Adobe Technical Note #5116: an APP14 segment whose last byte is the transform.
  const jfif = segment(0xe0, [...text('JFIF\0'), 1, 2, 0, 0, 1, 0, 1, 0, 0]);
  const adobe = segment(0xee, [...text('Adobe'), 0, 100, 0, 0, 0, 0, 1]);

  it.each([
    ['alone', labelled(RGB), {}, true],
    ['under a JFIF segment', labelled(RGB, [jfif]), {}, false],
    ['under an Adobe segment', labelled(RGB, [adobe]), {}, false],
    ['with a ColorTransform', labelled(RGB), { colorTransform: 1 }, false],
    ['in the order B, G, R', labelled(RGB.toReversed()), {}, false],
    ['1, 2 and 3', labelled([1, 2, 3]), {}, false],
  ] as const)('converts labels %s from YCbCr, and says whether that is by the default alone', (_name, data, options, ambiguous) => {
    const { jpeg: decoded, ambiguousTransform } = decodeJpegRows(data, options);
    expect(ambiguousTransform).toBe(ambiguous);
    expect(rowsOf(decoded.rows())).toStrictEqual(rowsOf(decodeJpeg(labelled([1, 2, 3])).rows()));
  });
});

// The three-component image of one 8 by 8 block each whose components are each coded in a scan of its own, or in one progressive DC scan; each of the two forms with the entropy-coded data of its scans changed by `change`.
const THREE = [1, 2, 3].map(id => [id, 0x11, 0]);
const threeScans = (change: (entropy: ReadonlyArray<number>) => ReadonlyArray<number>): Uint8Array =>
  jpeg(
    [
      Q_EIGHT,
      DC_CATEGORIES,
      AC_EOB,
      sof({ height: 8, width: 8, components: THREE }),
      ...[20, -35, 50].flatMap((difference, index) => [sos([[index + 1, 0x00]]), change(entropyBytes(`${dcBits(difference)}0`))]),
    ],
    [],
  );
// Each component's AC scan codes an end of block, the one bit 0.
const progressiveScans = (change: (entropy: ReadonlyArray<number>) => ReadonlyArray<number>): Uint8Array =>
  jpeg(
    [
      Q_EIGHT,
      DC_CATEGORIES,
      AC_EOB,
      sof({ height: 8, width: 8, components: THREE, marker: 0xc2 }),
      sos(
        THREE.map(([id = 0]) => [id, 0x00]),
        [0, 0, 0],
      ),
      change(entropyBytes([20, -35, 50].map(dcBits).join(''))),
      ...[1, 2, 3].flatMap(id => [sos([[id, 0x00]], [1, 63, 0]), change(entropyBytes('0'))]),
    ],
    [],
  );
const oneScan = (change: (entropy: ReadonlyArray<number>) => ReadonlyArray<number>): Uint8Array =>
  Uint8Array.of(...WHOLE.subarray(0, ENTROPY_START), ...change([...WHOLE.subarray(ENTROPY_START, -2)]), 0xff, 0xd9);

const unchanged = (entropy: ReadonlyArray<number>): ReadonlyArray<number> => entropy;
// The last bit of each scan is a pad bit.
const zeroPad = (entropy: ReadonlyArray<number>): ReadonlyArray<number> => [...entropy.slice(0, -1), (entropy.at(-1) ?? 0) - 1];
const followed = (entropy: ReadonlyArray<number>): ReadonlyArray<number> => [...entropy, 0, 0];

describe('decodeJpegRows on what no block of a scan codes', () => {
  it.each([
    ['one sequential scan', oneScan],
    ['a sequential scan for each component', threeScans],
    ['progressive scans', progressiveScans],
  ])('gives every row of %s with pad bits of 0 or bytes after the last block, and records the bytes', (_name, build) => {
    const rows = rowsOf(decodeJpeg(build(unchanged)).rows());
    const { jpeg: padded, passed: passedPad } = decodeJpegRows(build(zeroPad));
    expect([rowsBeforeError(padded.rows()), passedPad.error]).toStrictEqual([{ rows, error: undefined }, undefined]);
    const { jpeg: trailed, passed } = decodeJpegRows(build(followed));
    expect(passed.error).toBeUndefined();
    expect(rowsBeforeError(trailed.rows())).toStrictEqual({ rows, error: undefined });
    expect(passed.error).toBeInstanceOf(ParseError);
    // The two bytes follow the first scan's own data.
    const clean = build(unchanged);
    const first = build(followed).findIndex((value, index) => value !== clean[index]);
    expect(passed.error).toMatchObject({ reason: 'image-invalid', offset: first });
    for (const strict of [build(zeroPad), build(followed)]) {
      expect(() => rowsOf(decodeJpeg(strict).rows())).toThrow(expect.objectContaining({ reason: 'image-invalid' }));
    }
  });

  it('gives an eighth of a progressive JPEG with a restart marker after the last block of an AC scan', () => {
    const restarted = progressiveScans(entropy => (entropy.length === 1 ? [...entropy, 0xff, 0xd0] : entropy));
    const eighth = { scale: 'eighth' } as const;
    expect(rowsOf(decodeJpegRows(restarted, eighth).jpeg.rows())).toStrictEqual(rowsOf(decodeJpeg(progressiveScans(unchanged), eighth).rows()));
    expect(() => rowsOf(decodeJpeg(restarted, eighth).rows())).toThrow(expect.objectContaining({ reason: 'image-invalid' }));
  });
});

describe('decodeJpegRows on what follows the last scan', () => {
  it.each([
    ['one sequential scan', oneScan],
    ['a sequential scan for each component', threeScans],
    ['progressive scans', progressiveScans],
  ])('gives every row of %s followed by a comment, a table and an application segment', (_name, build) => {
    const whole = build(unchanged);
    const followed = Uint8Array.of(...whole.subarray(0, -2), ...segment(0xfe, [104, 105]), ...Q_EIGHT, ...segment(0xe1, [1]), 0xff, 0xd9);
    const { jpeg: decoded, passed } = decodeJpegRows(followed);
    expect(rowsBeforeError(decoded.rows())).toStrictEqual({ rows: rowsOf(decodeJpeg(whole).rows()), error: undefined });
    expect([decoded.byteLength, passed.error]).toStrictEqual([followed.length, undefined]);
    expect(() => decodeJpeg(followed)).toThrow(expect.objectContaining({ reason: 'image-invalid' }));
  });
});

// A sequential scan of component `id` alone, of one block for each DC difference.
const blocks = (id: number, differences: ReadonlyArray<number>): Array<number> => [
  ...sos([[id, 0x00]]),
  ...entropyBytes(differences.map(difference => `${dcBits(difference)}0`).join('')),
];

describe('decodeJpegRows on data that ends before its EOI marker', () => {
  it('decodes the uncut image to the greys its DC terms give', () => {
    expect(WHOLE.subarray(ENTROPY_START - 2, ENTROPY_START)).toStrictEqual(Uint8Array.of(0x3f, 0));
    expect(WHOLE.subarray(ENTROPY_START + 8)).toStrictEqual(Uint8Array.of(0xff, 0xd9));
    expect(rowsOf(decodeJpegRows(WHOLE).jpeg.rows())).toStrictEqual(WHOLE_ROWS);
  });

  it.each([
    ['inside the second MCU row, before its first block ends', 3, 8],
    ['inside the second MCU row, after its first block, which is not yielded', 5, 8],
    ['inside the third MCU row', 6, 16],
  ] as const)('yields the whole MCU rows before data cut %s, then throws image-truncated', (_where, kept, rows) => {
    const cut = WHOLE.subarray(0, ENTROPY_START + kept);
    const { jpeg } = decodeJpegRows(cut);
    expect(jpeg.height).toBe(24);
    const read = rowsBeforeError(jpeg.rows());
    expect(read.rows).toStrictEqual(WHOLE_ROWS.slice(0, rows));
    expect(read.error).toBeInstanceOf(ParseError);
    expect(read.error).toMatchObject({ reason: 'image-truncated', offset: ENTROPY_START + kept });
  });

  it('leaves decodeJpeg refusing the cut data before any row, as missing its end of image', () => {
    const cut = WHOLE.subarray(0, ENTROPY_START + 6);
    expect(() => decodeJpeg(cut)).toThrow(ParseError);
    expect(() => decodeJpeg(cut)).toThrow(expect.objectContaining({ reason: 'image-truncated', offset: ENTROPY_START + 6 }));
  });

  it.each([
    ['with no EOI marker', 8],
    ['ending on the first byte of its EOI marker', 9],
  ] as const)('yields every row of data whose entropy-coded data is whole %s, with no error', (_where, kept) => {
    const { jpeg } = decodeJpegRows(WHOLE.subarray(0, ENTROPY_START + kept));
    expect(rowsBeforeError(jpeg.rows())).toStrictEqual({ rows: WHOLE_ROWS, error: undefined });
  });

  it('yields the rows before data that ends on the 0xFF of a stuffed byte, then throws image-truncated', () => {
    // A difference of 2047 codes as 1011 followed by eleven 1 bits (ITU-T T.81 (1992), F.1.2.1.1), which puts a 0xFF byte, stuffed with 0x00, at offset 152 after the 21 bits of MCU row 0.
    const stuffed = dcJpeg({ width: 16, height: 24, differences: [20, -35, 2047, -2047, 9, 30] });
    expect(stuffed.subarray(ENTROPY_START + 3, ENTROPY_START + 5)).toStrictEqual(Uint8Array.of(0xff, 0));
    const read = rowsBeforeError(decodeJpegRows(stuffed.subarray(0, ENTROPY_START + 4)).jpeg.rows());
    expect(read.rows).toStrictEqual(WHOLE_ROWS.slice(0, 8));
    expect(read.error).toBeInstanceOf(ParseError);
    expect(read.error).toMatchObject({ reason: 'image-truncated' });
  });

  it.each([
    ['in one array', (bytes: Uint8Array): Uint8Array | SegmentedStreamBytes => bytes],
    [
      'in spans of one byte',
      (bytes: Uint8Array): Uint8Array | SegmentedStreamBytes => ({
        byteLength: bytes.length,
        spans: Array.from(bytes, (_, index) => bytes.subarray(index, index + 1)),
      }),
    ],
  ] as const)('yields the rows before data held %s and cut inside MCU row 2 of a restart interval of one MCU, then throws image-truncated', (_layout, held) => {
    // A restart marker after every MCU: entropy-coded data walked byte by byte, whose MCU row 2 starts at offset 171 and is cut after its first byte.
    const restarted = dcJpeg({ width: 16, height: 24, differences: CUT_DIFFERENCES, interval: 1 });
    const rows = rowsOf(decodeJpegRows(held(restarted)).jpeg.rows());
    const read = rowsBeforeError(decodeJpegRows(held(restarted.subarray(0, 172))).jpeg.rows());
    expect(read.rows).toStrictEqual(rows.slice(0, 16));
    expect(read.error).toBeInstanceOf(ParseError);
    expect(read.error).toMatchObject({ reason: 'image-truncated' });
  });

  it('yields the rows of the restart intervals before data cut inside a later interval, then throws image-truncated', () => {
    // A restart interval of two MCUs, one MCU row: MCU row 0 in offsets 155 to 157, RST0, row 1 in 160 to 162, RST1, row 2 in 165 to 167. Each restart resets the DC prediction to 0 (ITU-T T.81 (1992), F.2.1.3.1), so the rows' greys are 148 and 113, 178 and 166, 137 and 167.
    const restarted = dcJpeg({ width: 16, height: 24, differences: CUT_DIFFERENCES, interval: 2 });
    expect([restarted[158], restarted[159], restarted[163], restarted[164]]).toStrictEqual([0xff, 0xd0, 0xff, 0xd1]);
    const restartedRows = [
      ...Array.from({ length: 8 }, () => greyRow(148, 113)),
      ...Array.from({ length: 8 }, () => greyRow(178, 166)),
      ...Array.from({ length: 8 }, () => greyRow(137, 167)),
    ];
    expect(rowsOf(decodeJpegRows(restarted).jpeg.rows())).toStrictEqual(restartedRows);
    const read = rowsBeforeError(decodeJpegRows(restarted.subarray(0, 166)).jpeg.rows());
    expect(read.rows).toStrictEqual(restartedRows.slice(0, 16));
    expect(read.error).toBeInstanceOf(ParseError);
    expect(read.error).toMatchObject({ reason: 'image-truncated', offset: 166 });
  });

  it('throws image-truncated before any row for data cut inside its headers', () => {
    // Offset 30 lies inside the quantisation table, the first segment after SOI.
    expect(() => decodeJpegRows(WHOLE.subarray(0, 30))).toThrow(ParseError);
    expect(() => decodeJpegRows(WHOLE.subarray(0, 30))).toThrow(expect.objectContaining({ reason: 'image-truncated' }));
  });

  it('yields the rows of a progressive frame whose blocks all have a DC coefficient before its data ends, then throws image-truncated', () => {
    // The same blocks in one progressive DC first scan: each block is its DC difference's code alone (ITU-T T.81 (1992), G.1.2.1), 9, 10, 10, 8, 8 and 9 bits, so that 5 of its 7 bytes hold MCU rows 0 and 1 whole.
    const progressive = jpeg(
      [Q_EIGHT, DC_CATEGORIES, sof({ height: 24, width: 16, components: [[1, 0x11, 0]], marker: 0xc2 }), sos([[1, 0x00]], [0, 0, 0])],
      entropyBytes(CUT_DIFFERENCES.map(difference => dcBits(difference)).join('')),
    );
    expect(rowsOf(decodeJpegRows(progressive).jpeg.rows())).toStrictEqual(WHOLE_ROWS);
    const cut = progressive.subarray(0, progressive.length - 4);
    const { jpeg: decoded, passed } = decodeJpegRows(cut);
    const read = rowsBeforeError(decoded.rows());
    expect(read.rows).toStrictEqual(WHOLE_ROWS.slice(0, 16));
    expect(read.error).toBeInstanceOf(ParseError);
    expect(read.error).toMatchObject({ reason: 'image-truncated', offset: cut.length });
    expect(passed.error).toBe(read.error);
    expect(() => decodeJpeg(cut)).toThrow(expect.objectContaining({ reason: 'image-truncated', offset: cut.length }));
  });

  it('yields the MCU rows a sequential frame in several scans holds of every component, then throws image-truncated', () => {
    // An 8 by 32 image of two MCU rows, each of two luma blocks above each other and one block of each chroma component (ITU-T T.81 (1992), A.2.2), its luma coded last. Each of the four luma blocks takes 10 bits, so 4 of the scan's 5 bytes hold three of them, which make one MCU row whole.
    const components = [
      [1, 0x12, 0],
      [2, 0x11, 0],
      [3, 0x11, 0],
    ];
    const whole = jpeg(
      [Q_EIGHT, DC_CATEGORIES, AC_EOB, sof({ height: 32, width: 8, components }), blocks(2, [0, 0]), blocks(3, [0, 0]), blocks(1, [16, 17, 18, 19])],
      [],
    );
    const rows = rowsOf(decodeJpeg(whole).rows());
    expect(rows.map(([red]) => red).filter((_, row) => row % 8 === 0)).toStrictEqual([144, 161, 179, 198]);
    const cut = whole.subarray(0, whole.length - 3);
    const read = rowsBeforeError(decodeJpegRows(cut).jpeg.rows());
    expect(read.rows).toStrictEqual(rows.slice(0, 16));
    expect(read.error).toMatchObject({ name: 'ParseError', reason: 'image-truncated', offset: cut.length });
  });

  it.each([
    ['a sequential scan for each component', threeScans],
    ['progressive scans', progressiveScans],
  ])('yields every row of %s whose data lacks only its EOI marker, or ends in a marker segment after its last scan, with no error', (_name, build) => {
    const whole = build(unchanged);
    const rows = rowsOf(decodeJpeg(whole).rows());
    const bare = whole.subarray(0, -2);
    const comment = segment(0xfe, [1, 2, 3]);
    // Two and one bytes of the marker, whole or cut, and the comment cut inside its length and inside its data.
    for (const data of [bare, whole.subarray(0, -1), ...[1, 2, 3, 6].map(length => Uint8Array.of(...bare, ...comment.slice(0, length)))]) {
      const { jpeg: decoded, passed } = decodeJpegRows(data);
      expect(rowsBeforeError(decoded.rows())).toStrictEqual({ rows, error: undefined });
      expect(passed.error).toBeUndefined();
      expect(rowsBeforeError(decodeJpegRows(data, { scale: 'eighth' }).jpeg.rows())).toStrictEqual({
        rows: rowsOf(decodeJpeg(whole, { scale: 'eighth' }).rows()),
        error: undefined,
      });
    }
  });

  // A grey 8 by 16 frame in four progressive scans: its DC coefficients 3 and 6 without their last bit, that bit, and its AC coefficients without and with theirs. Each block has 3 at zigzag position 1, which the scan at Al 1 codes as 1. Every quantisation value is 64, so that each scan moves the samples.
  const AC_SIZES = dht(0x10, [0, 3], [0x00, 0x01, 0x11]);
  const REFINED = [
    { header: sos([[1, 0x00]], [0, 0, 0x01]), entropy: entropyBytes(dcBits(1) + dcBits(2)) },
    { header: sos([[1, 0x00]], [0, 0, 0x10]), entropy: entropyBytes('10') },
    { header: sos([[1, 0x00]], [1, 63, 0x01]), entropy: entropyBytes('01100' + '01100') },
    { header: sos([[1, 0x00]], [1, 63, 0x10]), entropy: entropyBytes('001' + '001') },
  ];
  const refined = (scans: number): Uint8Array =>
    jpeg(
      [
        dqt(
          0,
          Array.from({ length: 64 }, () => 64),
        ),
        DC_CATEGORIES,
        AC_SIZES,
        sof({ height: 16, width: 8, components: [[1, 0x11, 0]], marker: 0xc2 }),
        ...REFINED.slice(0, scans).flatMap(({ header, entropy }) => [header, entropy]),
      ],
      [],
    );

  it('yields every row of a progressive frame whose scans take every coefficient to its last bit, with no error, when its data lacks its EOI marker', () => {
    const { jpeg: decoded, passed } = decodeJpegRows(refined(4).subarray(0, -2));
    expect(rowsBeforeError(decoded.rows())).toStrictEqual({ rows: rowsOf(decodeJpeg(refined(4)).rows()), error: undefined });
    expect(passed.error).toBeUndefined();
  });

  it('reports the scans that data without an EOI marker lacks at an eighth of its size only while DC bits are missing', () => {
    const eighth = { scale: 'eighth' } as const;
    const errors = [1, 2, 3].map(scans => rowsBeforeError(decodeJpegRows(refined(scans).subarray(0, -2), eighth).jpeg.rows()).error);
    expect(errors).toStrictEqual([expect.objectContaining({ name: 'ParseError', reason: 'image-truncated' }), undefined, undefined]);
  });

  it.each([1, 2, 3])('yields every row of a progressive frame as its first %i of 4 scans give them when the data ends after them or inside the next', scans => {
    const rows = rowsOf(decodeJpeg(refined(scans)).rows());
    expect(rows).toHaveLength(16);
    expect(rows).not.toStrictEqual(rowsOf(decodeJpeg(refined(scans + 1)).rows()));
    const bare = refined(scans).subarray(0, -2);
    // The next scan's header, and with it nothing of its entropy-coded data.
    for (const data of [bare, Uint8Array.of(...bare, ...(REFINED[scans]?.header ?? []))]) {
      const read = rowsBeforeError(decodeJpegRows(data).jpeg.rows());
      expect(read.rows).toStrictEqual(rows);
      expect(read.error).toMatchObject({ name: 'ParseError', reason: 'image-truncated', offset: data.length });
    }
  });

  it('throws image-truncated before any row for a frame of three components cut inside a first scan that codes only the first', () => {
    // Three components of one 8 by 8 block, each in a scan of its own; the first scan's two entropy-coded bytes, after SOI, the tables, the frame header and its SOS segment, are cut to one.
    const headers = [Q_EIGHT, DC_CATEGORIES, AC_EOB, sof({ height: 8, width: 8, components: [1, 2, 3].map(id => [id, 0x11, 0]) })];
    const whole = jpeg([...headers, oneBlockScan(1, 20), oneBlockScan(2, -35), oneBlockScan(3, 50)], []);
    const cut = whole.subarray(0, 2 + [...headers, sos([[1, 0x00]])].flat().length + 1);
    expect(() => decodeJpegRows(cut)).toThrow(ParseError);
    expect(() => decodeJpegRows(cut)).toThrow(expect.objectContaining({ reason: 'image-truncated', offset: cut.length }));
  });

  it('throws image-truncated before any row for a frame of height 0 cut inside its first scan, before the DNL segment that gives its height', () => {
    // The 16 by 24 image with Y = 0 in its frame header and a DNL segment of 24 lines after its scan (ITU-T T.81 (1992), B.2.5): its headers are as long as the uncut image's, so its entropy-coded bytes begin at offset 149 too, and the data is cut one byte into them.
    const cut = dcJpeg({ width: 16, height: 24, differences: CUT_DIFFERENCES, dnl: { frameHeight: 0, lines: 24 } }).subarray(0, ENTROPY_START + 1);
    expect(() => decodeJpegRows(cut)).toThrow(ParseError);
    expect(() => decodeJpegRows(cut)).toThrow(expect.objectContaining({ reason: 'image-truncated', offset: cut.length }));
  });
});
