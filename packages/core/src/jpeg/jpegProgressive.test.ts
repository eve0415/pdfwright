import type { DecodeJpegOptions } from './decodeJpeg.ts';

import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { ParseError } from '../error/parseError.ts';
import { PdfwrightError } from '../error/pdfwrightError.ts';
import { ResourceLimitError } from '../error/resourceLimitError.ts';

import { decodeJpeg, inverseDct } from './decodeJpeg.ts';

// ITU-T T.81 (1992), B.1.1.4: a marker, then a two-byte length that counts itself, then the parameters.
const segment = (marker: number, payload: ReadonlyArray<number>): Array<number> => [
  0xff,
  marker,
  Math.floor((payload.length + 2) / 256),
  (payload.length + 2) % 256,
  ...payload,
];

// ITU-T T.81 (1992), B.2.4.1: Pq and Tq in one byte, then 64 elements in zigzag order.
const dqt = (selector: number, values: ReadonlyArray<number>): Array<number> => segment(0xdb, [selector, ...values]);

// ITU-T T.81 (1992), B.2.4.2: Tc and Th in one byte, 16 code-length counts, then the values.
const dht = (selector: number, counts: ReadonlyArray<number>, symbols: ReadonlyArray<number>): Array<number> =>
  segment(0xc4, [selector, ...counts, ...Array.from({ length: 16 - counts.length }, () => 0), ...symbols]);

// ITU-T T.81 (1992), B.2.2: P, Y, X, Nf, then Ci, Hi and Vi, Tqi for each component; SOF2 by default.
const sof = (height: number, width: number, components: ReadonlyArray<ReadonlyArray<number>>, marker = 0xc2): Array<number> =>
  segment(marker, [8, Math.floor(height / 256), height % 256, Math.floor(width / 256), width % 256, components.length, ...components.flat()]);

// ITU-T T.81 (1992), B.2.3: Ns, then Csj and Tdj, Taj for each component, then Ss, Se and Ah, Al.
const sos = (ids: ReadonlyArray<number>, start: number, end: number, high: number, low: number, selector = 0): Array<number> =>
  segment(0xda, [ids.length, ...ids.flatMap(id => [id, selector]), start, end, high * 16 + low]);

// ITU-T T.81 (1992), B.2.4.4: the restart interval in MCUs.
const dri = (interval: number): Array<number> => segment(0xdd, [Math.floor(interval / 256), interval % 256]);

const jpeg = (parts: ReadonlyArray<ReadonlyArray<number>>): Uint8Array => Uint8Array.from([0xff, 0xd8, ...parts.flat(), 0xff, 0xd9]);

// ITU-T T.81 (1992), B.1.1.5 and F.1.2.3: the bits are padded with ones to a byte boundary, and a 0xFF byte is followed by a stuffed 0x00.
const entropyBytes = (bits: string): Array<number> => {
  const padded = bits.padEnd(Math.ceil(bits.length / 8) * 8, '1');
  return Array.from({ length: padded.length / 8 }, (_, index) => Number.parseInt(padded.slice(index * 8, index * 8 + 8), 2)).flatMap(value =>
    value === 0xff ? [0xff, 0] : [value],
  );
};

const Q_EIGHT = dqt(
  0,
  Array.from({ length: 64 }, () => 8),
);

const decodedRows = (bytes: Uint8Array, options?: DecodeJpegOptions): Array<Uint8Array> => [...decodeJpeg(bytes, options).rows()];

interface Failure {
  readonly type: string;
  readonly reason: string | undefined;
}

// Names the error class and reason a call throws, and rethrows any other error so that a TypeError or RangeError fails the test.
const failure = (run: () => void): Failure => {
  try {
    run();
  } catch (error: unknown) {
    if (error instanceof ParseError) {
      return { type: 'parse', reason: error.reason };
    }
    if (error instanceof ResourceLimitError) {
      return { type: 'limit', reason: error.reason };
    }
    throw error;
  }
  throw new Error('JPEG was accepted');
};

const INVALID = { type: 'parse', reason: 'image-invalid' };

// Decodes every row, and names a refusal by the library's own errors; any other error is rethrown and fails the test.
const outcome = (bytes: Uint8Array): 'decoded' | 'refused' => {
  try {
    decodedRows(bytes);
    return 'decoded';
  } catch (error: unknown) {
    if (error instanceof PdfwrightError) {
      return 'refused';
    }
    throw error;
  }
};

/** A Huffman table segment with the code of each of its symbols. */
interface Code {
  readonly segment: Array<number>;
  readonly code: (symbol: number) => string;
}

// ITU-T T.81 (1992), Annex C: canonical codes assigned in order of length, then of the order the symbols are listed in.
const huffman = (selector: number, lengths: ReadonlyArray<readonly [number, number]>): Code => {
  const counts = Array.from({ length: 16 }, (_, index) => lengths.filter(([, length]) => length === index + 1).length);
  const ordered = lengths.toSorted((first, second) => first[1] - second[1]);
  const codes = new Map<number, string>();
  let code = 0;
  let previous = ordered[0]?.[1] ?? 1;
  for (const [symbol, length] of ordered) {
    code *= 2 ** (length - previous);
    previous = length;
    codes.set(symbol, code.toString(2).padStart(length, '0'));
    code++;
  }
  return {
    segment: dht(
      selector,
      counts,
      ordered.map(([symbol]) => symbol),
    ),
    code: symbol => codes.get(symbol) ?? '',
  };
};

// DC categories 0 to 11, the categories of an 8-bit frame (ITU-T T.81 (1992), Table F.1), as five-bit codes, and every AC symbol but run 15 and size 15, EOBn and ZRL included, as nine-bit codes; a count of 256 would not fit its byte.
const DC = huffman(
  0x00,
  Array.from({ length: 12 }, (_, category) => [category, 5] as const),
);
const AC = huffman(
  0x10,
  Array.from({ length: 255 }, (_, symbol) => [symbol, 9] as const),
);

const categoryOf = (value: number): number => (value === 0 ? 0 : Math.abs(value).toString(2).length);

// ITU-T T.81 (1992), F.1.2.1.1: a value is its size's count of bits, negative values in ones' complement.
const magnitudeBits = (value: number, size: number): string => (size === 0 ? '' : (value >= 0 ? value : value + 2 ** size - 1).toString(2).padStart(size, '0'));

interface Picture {
  readonly width: number;
  readonly height: number;
  /** The sampling factor byte of each component. */
  readonly sampling: ReadonlyArray<number>;
  /** Each component's blocks over its grid padded to whole MCUs, in raster order, each 64 quantized coefficients in zigzag order. */
  readonly blocks: ReadonlyArray<ReadonlyArray<ReadonlyArray<number>>>;
}

interface Layout {
  readonly factors: ReadonlyArray<{ readonly horizontal: number; readonly vertical: number }>;
  readonly maxHorizontal: number;
  readonly maxVertical: number;
  readonly mcuColumns: number;
  readonly mcuRows: number;
}

const layout = (image: { readonly width: number; readonly height: number; readonly sampling: ReadonlyArray<number> }): Layout => {
  const factors = image.sampling.map(value =>
    image.sampling.length === 1 ? { horizontal: 1, vertical: 1 } : { horizontal: Math.floor(value / 16), vertical: value % 16 },
  );
  const maxHorizontal = Math.max(...factors.map(factor => factor.horizontal));
  const maxVertical = Math.max(...factors.map(factor => factor.vertical));
  return {
    factors,
    maxHorizontal,
    maxVertical,
    mcuColumns: Math.ceil(image.width / (8 * maxHorizontal)),
    mcuRows: Math.ceil(image.height / (8 * maxVertical)),
  };
};

interface Grid {
  readonly columns: number;
  readonly rows: number;
}

// ITU-T T.81 (1992), A.1.1, A.2.2 and A.2.4: a non-interleaved scan codes ⌈xi / 8⌉ × ⌈yi / 8⌉ blocks, xi = ⌈X × Hi / Hmax⌉ and yi = ⌈Y × Vi / Vmax⌉.
const ownGrid = (image: Picture, component: number): Grid => {
  const { factors, maxHorizontal, maxVertical } = layout(image);
  const factor = factors[component] ?? { horizontal: Number.NaN, vertical: Number.NaN };
  return {
    columns: Math.ceil(Math.ceil((image.width * factor.horizontal) / maxHorizontal) / 8),
    rows: Math.ceil(Math.ceil((image.height * factor.vertical) / maxVertical) / 8),
  };
};

/** One scan: frame component indices, the band Ss to Se, the bit positions Ah and Al, and the restart interval. */
interface ScanSpec {
  readonly components: ReadonlyArray<number>;
  readonly start: number;
  readonly end: number;
  readonly high: number;
  readonly low: number;
  readonly interval?: number;
}

/**
 * The entropy-coded data of one scan of `picture`, written the way libjpeg-turbo's encoder writes it (jcphuff.c), from ITU-T T.81 (1992), G.1.2:
 * a DC first scan codes the difference of each DC arithmetically shifted right by Al; a DC refinement appends bit Al of each DC; an AC first scan codes the magnitudes shifted right by Al with EOB runs; an AC refinement codes each newly nonzero coefficient by the count of zero-history coefficients before it, its sign, and then the correction bits of the nonzero-history coefficients passed, with the correction bits of blocks in an EOB run after the run's code.
 * A sequential scan (`sequential`) codes each block whole with Annex F's run/size symbols and EOB.
 */
const scanData = (
  picture: Picture,
  spec: ScanSpec,
  sequential = false,
  tables: { readonly dc: Code; readonly ac: Code } = { dc: DC, ac: AC },
): Array<number> => {
  const { factors, mcuColumns, mcuRows } = layout(picture);
  const interleaved = spec.components.length > 1;
  const grid = interleaved ? { columns: mcuColumns, rows: mcuRows } : ownGrid(picture, spec.components[0] ?? Number.NaN);
  const scale = 2 ** spec.low;
  const interval = spec.interval ?? 0;
  const output: Array<number> = [];
  const predictors = spec.components.map(() => 0);
  let bits = '';
  let run = 0;
  let runCorrections = '';
  let restarts = 0;
  const flush = (): void => {
    if (run > 0) {
      const size = run.toString(2).length - 1;
      bits += tables.ac.code(size * 16) + magnitudeBits(run - 2 ** size, size) + runCorrections;
      run = 0;
      runCorrections = '';
    }
  };
  const endBlock = (corrections: string): void => {
    run++;
    runCorrections += corrections;
    if (run === 0x7f_ff) {
      flush();
    }
  };
  const acFirst = (block: ReadonlyArray<number>, eachBlock: boolean): void => {
    let zeros = 0;
    for (let position = spec.start === 0 ? 1 : spec.start; position <= spec.end; position++) {
      const value = block[position] ?? 0;
      const magnitude = Math.floor(Math.abs(value) / scale);
      if (magnitude === 0) {
        zeros++;
        continue;
      }
      flush();
      for (; zeros > 15; zeros -= 16) {
        bits += tables.ac.code(0xf0);
      }
      const size = categoryOf(magnitude);
      bits += tables.ac.code(zeros * 16 + size) + magnitudeBits(value < 0 ? -magnitude : magnitude, size);
      zeros = 0;
    }
    if (zeros > 0) {
      endBlock('');
      if (eachBlock) {
        flush();
      }
    }
  };
  const acRefine = (block: ReadonlyArray<number>): void => {
    const values = block.map(value => Math.floor(Math.abs(value) / scale));
    const last = values.findLastIndex((value, position) => value === 1 && position >= spec.start && position <= spec.end);
    let zeros = 0;
    let corrections = '';
    for (let position = spec.start; position <= spec.end; position++) {
      const value = values[position] ?? 0;
      if (value === 0) {
        zeros++;
        continue;
      }
      for (; zeros > 15 && position <= last; zeros -= 16) {
        flush();
        bits += tables.ac.code(0xf0) + corrections;
        corrections = '';
      }
      if (value > 1) {
        corrections += String(value % 2);
        continue;
      }
      flush();
      bits += tables.ac.code(zeros * 16 + 1) + ((block[position] ?? 0) < 0 ? '0' : '1') + corrections;
      corrections = '';
      zeros = 0;
    }
    if (zeros > 0 || corrections.length > 0) {
      endBlock(corrections);
    }
  };
  for (let mcu = 0; mcu < grid.columns * grid.rows; mcu++) {
    if (interval > 0 && mcu > 0 && mcu % interval === 0) {
      flush();
      output.push(...entropyBytes(bits), 0xff, 0xd0 + (restarts % 8));
      restarts++;
      bits = '';
      predictors.fill(0);
    }
    const column = mcu % grid.columns;
    const row = Math.floor(mcu / grid.columns);
    for (const [position, component] of spec.components.entries()) {
      const across = interleaved ? (factors[component]?.horizontal ?? Number.NaN) : 1;
      const down = interleaved ? (factors[component]?.vertical ?? Number.NaN) : 1;
      const stride = mcuColumns * (factors[component]?.horizontal ?? Number.NaN);
      for (let vertical = 0; vertical < down; vertical++) {
        for (let horizontal = 0; horizontal < across; horizontal++) {
          const block = picture.blocks[component]?.[(row * down + vertical) * stride + column * across + horizontal];
          if (block === undefined) {
            throw new Error('the picture has no block there');
          }
          if (spec.start === 0 && spec.high === 0) {
            const dc = Math.floor((block[0] ?? 0) / scale);
            const difference = dc - (predictors[position] ?? 0);
            predictors[position] = dc;
            bits += tables.dc.code(categoryOf(difference)) + magnitudeBits(difference, categoryOf(difference));
            if (sequential) {
              acFirst(block, true);
            }
          } else if (spec.start === 0) {
            bits += String(Math.floor((block[0] ?? 0) / scale) & 1);
          } else if (spec.high === 0) {
            acFirst(block, false);
          } else {
            acRefine(block);
          }
        }
      }
    }
  }
  flush();
  output.push(...entropyBytes(bits));
  return output;
};

// Components 1 and 4 take quantization table 0 and components 2 and 3 table 1, with values that differ per position.
const QUANTIZATION = [
  dqt(
    0,
    Array.from({ length: 64 }, (_, index) => 1 + ((index * 7) % 13)),
  ),
  dqt(
    1,
    Array.from({ length: 64 }, (_, index) => 2 + ((index * 5) % 17)),
  ),
];

const frameComponents = (picture: Picture): Array<Array<number>> =>
  picture.sampling.map((factors, index) => [index + 1, factors, index === 0 || index === 3 ? 0 : 1]);

interface FileOptions {
  readonly dnl?: { readonly frameHeight: number; readonly lines: number };
  readonly before?: ReadonlyArray<ReadonlyArray<number>>;
  readonly quantization?: ReadonlyArray<ReadonlyArray<number>>;
  /** The Huffman tables, DC and AC, the scans are coded with. */
  readonly tables?: { readonly dc: Code; readonly ac: Code };
}

/** A progressive JPEG of `picture` coded in `scans`, in that order. */
const progressiveJpeg = (picture: Picture, scans: ReadonlyArray<ScanSpec>, options: FileOptions = {}): Uint8Array =>
  jpeg([
    ...(options.before ?? []),
    ...(options.quantization ?? QUANTIZATION),
    (options.tables?.dc ?? DC).segment,
    (options.tables?.ac ?? AC).segment,
    sof(options.dnl?.frameHeight ?? picture.height, picture.width, frameComponents(picture)),
    ...scans.flatMap((scan, index) => [
      dri(scan.interval ?? 0),
      sos(
        scan.components.map(component => component + 1),
        scan.start,
        scan.end,
        scan.high,
        scan.low,
      ),
      scanData(picture, scan, false, options.tables),
      ...(index === 0 && options.dnl !== undefined ? [segment(0xdc, [options.dnl.lines >> 8, options.dnl.lines & 255])] : []),
    ]),
  ]);

/** A baseline JPEG of the same blocks: one sequential scan per component, so that any sampling factors are allowed. */
const baselineJpeg = (picture: Picture, options: FileOptions = {}): Uint8Array =>
  jpeg([
    ...(options.before ?? []),
    ...(options.quantization ?? QUANTIZATION),
    DC.segment,
    AC.segment,
    sof(options.dnl?.frameHeight ?? picture.height, picture.width, frameComponents(picture), 0xc0),
    ...picture.sampling.flatMap((_, component) => [
      sos([component + 1], 0, 63, 0, 0),
      scanData(picture, { components: [component], start: 0, end: 63, high: 0, low: 0 }, true),
      ...(component === 0 && options.dnl !== undefined ? [segment(0xdc, [options.dnl.lines >> 8, options.dnl.lines & 255])] : []),
    ]),
  ]);

// The blocks `picture` decodes to when only the given bit positions of each coefficient have been coded: coefficient k of component c keeps the bits at and above kept(c, k), and 0 when it has not been coded.
const truncated = (picture: Picture, kept: (component: number, position: number) => number | undefined): Picture => ({
  ...picture,
  blocks: picture.blocks.map((blocks, component) =>
    blocks.map(block =>
      block.map((value, position) => {
        const low = kept(component, position);
        if (low === undefined) {
          return 0;
        }
        // DC uses an arithmetic shift (A.4); AC divides the magnitude (G.1.2.2).
        return position === 0 ? Math.floor(value / 2 ** low) * 2 ** low : Math.sign(value) * Math.floor(Math.abs(value) / 2 ** low) * 2 ** low;
      }),
    ),
  ),
});

// mulberry32: a seeded generator whose sequence is the same in every runtime.
const seeded = (seed: number): (() => number) => {
  let state = seed;
  return () => {
    state = (state + 0x6d_2b_79_f5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 2 ** 32;
  };
};

// Blocks of seeded coefficients: DCs within ±1000, and AC coefficients that are mostly zero, some small and some large, so that bands, EOB runs, ZRLs and every bit position appear.
const seededPicture = (width: number, height: number, sampling: ReadonlyArray<number>, seed: number): Picture => {
  const next = seeded(seed);
  const signed = (limit: number): number => Math.floor(next() * (2 * limit + 1)) - limit;
  const { factors, mcuColumns, mcuRows } = layout({ width, height, sampling });
  return {
    width,
    height,
    sampling,
    blocks: factors.map(factor =>
      Array.from({ length: mcuColumns * factor.horizontal * mcuRows * factor.vertical }, () => {
        const density = next();
        return Array.from({ length: 64 }, (_, position) => {
          if (position === 0) {
            return signed(1000);
          }
          const roll = next();
          return roll < density * 0.3 ? signed(7) : roll < density * 0.35 ? signed(300) : 0;
        });
      }),
    ),
  };
};

// Every coefficient of a band in its first scan at Al = `low`, then one refinement per bit down to 0.
const bandScans = (components: ReadonlyArray<number>, start: number, end: number, low: number): Array<ScanSpec> =>
  Array.from({ length: low + 1 }, (_, index) => ({ components, start, end, high: index === 0 ? 0 : low - index + 1, low: low - index }));

// A complete progression like libjpeg-turbo's default for three components: DC interleaved at Al 1, the AC bands of each component, then the refinements.
const standardScans = (count: number): Array<ScanSpec> => {
  const all = Array.from({ length: count }, (_, component) => component);
  return [
    { components: all, start: 0, end: 0, high: 0, low: 1 },
    ...all.map(component => ({ components: [component], start: 1, end: 5, high: 0, low: 2 })),
    ...all.map(component => ({ components: [component], start: 6, end: 63, high: 0, low: 2 })),
    ...all.map(component => ({ components: [component], start: 1, end: 63, high: 2, low: 1 })),
    { components: all, start: 0, end: 0, high: 1, low: 0 },
    ...all.map(component => ({ components: [component], start: 1, end: 63, high: 1, low: 0 })),
  ];
};

const zigzagBlock = (entries: Record<number, number>): Array<number> => Array.from({ length: 64 }, (_, position) => entries[position] ?? 0);

const gray = (width: number, height: number, blocks: ReadonlyArray<ReadonlyArray<number>>): Picture => ({ width, height, sampling: [0x11], blocks: [blocks] });

describe('jpeg progressive scans', () => {
  it.each([
    { name: 'grey', picture: seededPicture(37, 21, [0x11], 1) },
    { name: '4:4:4', picture: seededPicture(37, 21, [0x11, 0x11, 0x11], 2) },
    { name: '4:2:0', picture: seededPicture(37, 21, [0x22, 0x11, 0x11], 3) },
    { name: 'CMYK', picture: seededPicture(37, 21, [0x11, 0x11, 0x11, 0x11], 4) },
    { name: '25 × 17 sampled 3 × 2, 2 × 1, 1 × 1', picture: seededPicture(25, 17, [0x32, 0x21, 0x11], 5) },
    { name: '1 × 25 sampled 1 × 4, 1 × 3, 1 × 1', picture: seededPicture(1, 25, [0x14, 0x13, 0x11], 6) },
  ])('decodes a complete $name progression to the rows of the same blocks in a baseline file', ({ picture }) => {
    const progressive = decodeJpeg(progressiveJpeg(picture, standardScans(picture.sampling.length)), { colorTransform: 0 });
    expect({ progressive: progressive.progressive, scans: progressive.scans, rows: [...progressive.rows()] }).toStrictEqual({
      progressive: true,
      scans: picture.sampling.length === 1 ? 6 : 2 + 4 * picture.sampling.length,
      rows: decodedRows(baselineJpeg(picture), { colorTransform: 0 }),
    });
  });

  it('decodes a DC first scan at Al to each DC with its low Al bits cleared, and a DC refinement to the next bit', () => {
    const picture = gray(24, 8, [zigzagBlock({ 0: -5 }), zigzagBlock({ 0: 6 }), zigzagBlock({ 0: 13 })]);
    const first = { components: [0], start: 0, end: 0, high: 0, low: 2 };
    const refined = { components: [0], start: 0, end: 0, high: 2, low: 1 };
    const options = { quantization: [Q_EIGHT] };
    // −5, 6 and 13 at Al 2 are −8, 4 and 12; at Al 1 they are −6, 6 and 12: the arithmetic shift rounds −5 down.
    expect(decodedRows(progressiveJpeg(picture, [first], options))).toStrictEqual(
      decodedRows(
        baselineJpeg(
          truncated(picture, () => 2),
          options,
        ),
      ),
    );
    expect(decodedRows(progressiveJpeg(picture, [first, refined], options))).toStrictEqual(
      decodedRows(
        baselineJpeg(
          truncated(picture, () => 1),
          options,
        ),
      ),
    );
    expect(truncated(picture, () => 1).blocks[0]?.map(block => block[0])).toStrictEqual([-6, 6, 12]);
    expect(decodedRows(progressiveJpeg(picture, [first, refined], options))).not.toStrictEqual(decodedRows(progressiveJpeg(picture, [first], options)));
  });

  it('decodes a file that ends after its DC scans, and one that leaves out refinements, to the coarser blocks', () => {
    const picture = seededPicture(40, 24, [0x22, 0x11, 0x11], 7);
    const scans = standardScans(3);
    // The first scan alone: DC at Al 1 and no AC coefficient.
    expect(decodedRows(progressiveJpeg(picture, scans.slice(0, 1)))).toStrictEqual(
      decodedRows(baselineJpeg(truncated(picture, (_, position) => (position === 0 ? 1 : undefined)))),
    );
    // Every first scan but no refinement: DC at Al 1 and AC at Al 2.
    expect(decodedRows(progressiveJpeg(picture, scans.slice(0, 7)))).toStrictEqual(
      decodedRows(baselineJpeg(truncated(picture, (_, position) => (position === 0 ? 1 : 2)))),
    );
  });

  it('applies refinement correction bits in order to the nonzero-history coefficients they pass, and continues an EOB run into the next block', () => {
    // A 16 × 8 grey image of two blocks, every DC 0, quantized by 8. The AC first scan of band 1 to 6 at Al 1 stores −2 at zigzag 1 and 2 at zigzag 3 of the first block, and 2 and −2 there in the second. The refinement then codes a new +1 at zigzag 4 after one zero-history coefficient, sign 1, and correction bits 1 for zigzag 1 and 0 for zigzag 3; then EOB1 with extension 0, a run of two blocks, whose second block takes correction bits 0 and 1.
    const first = huffman(0x10, [
      [0x00, 2],
      [0x01, 2],
      [0x11, 2],
    ]);
    const refine = huffman(0x10, [
      [0x00, 2],
      [0x11, 2],
      [0x10, 2],
    ]);
    const dcOnly = huffman(0x00, [[0, 1]]);
    const bytes = jpeg([
      Q_EIGHT,
      dcOnly.segment,
      first.segment,
      sof(8, 16, [[1, 0x11, 0]]),
      sos([1], 0, 0, 0, 0),
      entropyBytes('00'),
      sos([1], 1, 6, 0, 1),
      // 01 0 (−1), 10 1 (run 1, +1), 00 (EOB); 01 1 (+1), 10 0 (run 1, −1), 00.
      entropyBytes('010' + '101' + '00' + '011' + '100' + '00'),
      refine.segment,
      sos([1], 1, 6, 1, 0),
      entropyBytes('01' + '1' + '1' + '0' + '10' + '0' + '0' + '1'),
    ]);
    const expected = gray(16, 8, [zigzagBlock({ 1: -3, 3: 2, 4: 1 }), zigzagBlock({ 1: 2, 3: -3 })]);
    const options = { quantization: [Q_EIGHT] };
    expect(decodedRows(bytes)).toStrictEqual(decodedRows(baselineJpeg(expected, options)));
    // The correction bits applied in the other order, or the second block's applied to the first, decode to other samples.
    for (const wrong of [
      gray(16, 8, [zigzagBlock({ 1: -2, 3: 3, 4: 1 }), zigzagBlock({ 1: 3, 3: -2 })]),
      gray(16, 8, [zigzagBlock({ 1: -3, 3: 2, 4: 1 }), zigzagBlock({ 1: 3, 3: -2 })]),
    ]) {
      expect(decodedRows(baselineJpeg(wrong, options))).not.toStrictEqual(decodedRows(baselineJpeg(expected, options)));
    }
  });

  it('reads an EOB run of three blocks from its extension bits', () => {
    // A 32 × 8 grey image of four blocks with DCs 0. Band 1 to 63: +1 at zigzag 1, then EOB1 with extension 1, a run of three blocks; the fourth block holds −1 at zigzag 2.
    const table = huffman(0x10, [
      [0x00, 3],
      [0x01, 3],
      [0x10, 3],
      [0x11, 3],
      [0x20, 3],
    ]);
    const dcOnly = huffman(0x00, [[0, 1]]);
    const file = (run: string, rest: string): Uint8Array =>
      jpeg([
        Q_EIGHT,
        dcOnly.segment,
        table.segment,
        sof(8, 32, [[1, 0x11, 0]]),
        sos([1], 0, 0, 0, 0),
        entropyBytes('0000'),
        sos([1], 1, 63, 0, 0),
        entropyBytes(`0011${run}${rest}`),
      ]);
    const expected = gray(32, 8, [zigzagBlock({ 1: 1 }), zigzagBlock({}), zigzagBlock({}), zigzagBlock({ 2: -1 })]);
    // 011 0 is run 1 and size 1, −1; 000 is EOB.
    expect(decodedRows(file('010' + '1', '011' + '0' + '000'))).toStrictEqual(decodedRows(baselineJpeg(expected, { quantization: [Q_EIGHT] })));
    // EOB2 with extension 00 is a run of four blocks, the last one included; one of 00 1 is five, past the end of the scan.
    expect(decodedRows(file('100' + '00', ''))).toStrictEqual(
      decodedRows(baselineJpeg(gray(32, 8, [zigzagBlock({ 1: 1 }), zigzagBlock({}), zigzagBlock({}), zigzagBlock({})]), { quantization: [Q_EIGHT] })),
    );
    expect(failure(() => decodedRows(file('100' + '01', '')))).toStrictEqual(INVALID);
  });

  it('refuses an EOB run that continues past a restart marker, and decodes one that ends at it', () => {
    const picture = gray(32, 8, [zigzagBlock({ 0: 3 }), zigzagBlock({ 0: -2 }), zigzagBlock({ 0: 1 }), zigzagBlock({ 0: 4 })]);
    const dc = { components: [0], start: 0, end: 0, high: 0, low: 0, interval: 2 };
    // Every AC coefficient is 0, so each restart interval of two blocks is one EOB run of two.
    const bytes = progressiveJpeg(picture, [dc, { components: [0], start: 1, end: 63, high: 0, low: 0, interval: 2 }]);
    expect(decodedRows(bytes)).toStrictEqual(decodedRows(baselineJpeg(picture)));
    // The same scan coded as one run of four blocks across the restart marker of interval 2.
    const crossing = jpeg([
      ...QUANTIZATION,
      DC.segment,
      AC.segment,
      sof(8, 32, [[1, 0x11, 0]]),
      dri(2),
      sos([1], 0, 0, 0, 0),
      scanData(picture, dc),
      sos([1], 1, 63, 0, 0),
      entropyBytes(AC.code(0x20) + '00'),
      [0xff, 0xd0],
      entropyBytes(''),
    ]);
    expect(failure(() => decodedRows(crossing))).toStrictEqual(INVALID);
  });

  it('decodes a ZRL in a first scan and in a refinement, and refuses a run that passes the end of the band', () => {
    const picture = gray(8, 8, [zigzagBlock({ 0: 9, 2: 5, 20: -3, 40: 7, 41: -1, 60: 1 })]);
    const scans = [{ components: [0], start: 0, end: 0, high: 0, low: 0 }, ...bandScans([0], 1, 63, 2)];
    expect(decodedRows(progressiveJpeg(picture, scans))).toStrictEqual(decodedRows(baselineJpeg(picture)));
    // A band of 1 to 10 whose coefficient at zigzag 11 is coded as a run of 10 zeros reaches past Se.
    const table = huffman(0x10, [[0xa1, 1]]);
    const bytes = jpeg([
      Q_EIGHT,
      huffman(0x00, [[0, 1]]).segment,
      table.segment,
      sof(8, 8, [[1, 0x11, 0]]),
      sos([1], 0, 0, 0, 0),
      entropyBytes('0'),
      sos([1], 1, 10, 0, 0),
      entropyBytes('01'),
    ]);
    expect(failure(() => decodedRows(bytes))).toStrictEqual(INVALID);
  });

  it('refuses a refinement coefficient of a size other than 1', () => {
    // ITU-T T.81 (1992), G.1.2.3: SSSS is 1 for a newly nonzero coefficient of a refinement.
    const bytes = (symbol: number): Uint8Array =>
      jpeg([
        Q_EIGHT,
        huffman(0x00, [[0, 1]]).segment,
        huffman(0x10, [
          [0x00, 2],
          [symbol, 2],
        ]).segment,
        sof(8, 8, [[1, 0x11, 0]]),
        sos([1], 0, 0, 0, 0),
        entropyBytes('0'),
        sos([1], 1, 63, 0, 1),
        entropyBytes('00'),
        sos([1], 1, 63, 1, 0),
        entropyBytes('01' + '1' + '00'),
      ]);
    expect(decodedRows(bytes(0x01))).toStrictEqual(decodedRows(baselineJpeg(gray(8, 8, [zigzagBlock({ 1: 1 })]), { quantization: [Q_EIGHT] })));
    expect(failure(() => decodedRows(bytes(0x02)))).toStrictEqual(INVALID);
  });

  it('decodes each scan with the restart interval in effect at its SOS marker, counted in the scan’s own MCUs', () => {
    const picture = seededPicture(37, 21, [0x22, 0x11, 0x11], 8);
    const scans = standardScans(3).map((scan, index) => ({ ...scan, interval: [1, 2, 0, 3][index % 4] ?? 0 }));
    expect(decodedRows(progressiveJpeg(picture, scans))).toStrictEqual(decodedRows(baselineJpeg(picture)));
  });

  it('decodes four components whose DC scans interleave all four, under an Adobe YCCK transform', () => {
    // Adobe Technical Note #5116: an APP14 segment whose transform flag is 2.
    const adobe = segment(0xee, [...Array.from('Adobe', character => character.codePointAt(0) ?? 0), 0, 100, 0, 0, 0, 0, 2]);
    const picture = seededPicture(37, 21, [0x22, 0x11, 0x11, 0x22], 9);
    const image = decodeJpeg(progressiveJpeg(picture, standardScans(4), { before: [adobe] }));
    expect({ colorSpace: image.colorSpace, invertedCmyk: image.invertedCmyk, rows: [...image.rows()] }).toStrictEqual({
      colorSpace: 'cmyk',
      invertedCmyk: true,
      rows: decodedRows(baselineJpeg(picture, { before: [adobe] })),
    });
  });

  it('reports a progressive frame, its scans and its coefficient bytes, including a frame of one scan', () => {
    const picture = seededPicture(17, 9, [0x22, 0x11, 0x11], 10);
    const one = decodeJpeg(progressiveJpeg(picture, standardScans(3).slice(0, 1)));
    // 4 × 2 Y blocks and 2 × 1 blocks each of Cb and Cr, 128 bytes each.
    expect({ progressive: one.progressive, scans: one.scans, coefficientBytes: one.coefficientBytes }).toStrictEqual({
      progressive: true,
      scans: 1,
      coefficientBytes: 12 * 128,
    });
    expect(decodeJpeg(baselineJpeg(picture)).progressive).toBe(false);
  });
});

// One 8 × 8 block per component, every coefficient 0: under the `DC_ZERO` and `AC_EOB` tables each block of a scan is the one bit 0, a zero DC, an EOB, or a correction or DC refinement bit of 0.
const DC_ZERO = huffman(0x00, [[0, 1]]);
const AC_EOB = huffman(0x10, [[0x00, 1]]);

const grayScans = (scans: ReadonlyArray<ReadonlyArray<number>>, frame: ReadonlyArray<number> = sof(8, 8, [[1, 0x11, 0]])): Uint8Array =>
  jpeg([Q_EIGHT, DC_ZERO.segment, AC_EOB.segment, frame, ...scans.flatMap(header => [header, entropyBytes('0'.repeat(header[4] ?? 0))])]);

const DC_SCAN = sos([1], 0, 0, 0, 0);

// A DC first scan at Al 1, its refinement and an AC scan, with the table selector bytes given.
const withSelectors = (dc: number, refine: number, ac: number): Uint8Array =>
  grayScans([sos([1], 0, 0, 0, 1, dc), sos([1], 0, 0, 1, 0, refine), sos([1], 1, 63, 0, 0, ac)]);

// A DC first scan of one block whose DC is 0, which an AC scan must follow (ITU-T T.81 (1992), G.1.1.1.1).
const DC_TERMS = [sos([1], 0, 0, 0, 0), entropyBytes(DC.code(0))];
const SEQUENTIAL = 0xc0;

describe('the offset of a damaged code', () => {
  it.each<{ readonly name: string; readonly parts: ReadonlyArray<ReadonlyArray<number>>; readonly bits: string; readonly after?: ReadonlyArray<number> }>([
    { name: 'a sequential run of 1 with size 0', parts: [sof(8, 8, [[1, 0x11, 0]], SEQUENTIAL), sos([1], 0, 63, 0, 0)], bits: DC.code(0) + AC.code(0x10) },
    {
      name: 'a sequential run past the block',
      parts: [sof(8, 8, [[1, 0x11, 0]], SEQUENTIAL), sos([1], 0, 63, 0, 0)],
      bits: DC.code(0) + AC.code(0xf0).repeat(4),
    },
    {
      // Sixteen differences of 2,047 make 32,752, which a seventeenth takes past 32,767.
      name: 'a sequential DC past 16 bits',
      parts: [
        sof(
          8,
          136,
          [1, 2, 3].map(id => [id, 0x11, 0]),
          SEQUENTIAL,
        ),
        sos([1], 0, 63, 0, 0),
      ],
      bits: `${DC.code(11)}${'1'.repeat(11)}${AC.code(0)}`.repeat(16) + DC.code(11) + '1'.repeat(11),
      after: [...sos([2, 3], 0, 63, 0, 0), ...entropyBytes((DC.code(0) + AC.code(0)).repeat(34))],
    },
    { name: 'a DC past 16 bits', parts: [sof(8, 8, [[1, 0x11, 0]]), sos([1], 0, 0, 0, 13)], bits: `${DC.code(3)}100` },
    { name: 'a ZRL past the band', parts: [sof(8, 8, [[1, 0x11, 0]]), ...DC_TERMS, sos([1], 1, 10, 0, 0)], bits: AC.code(0xf0) },
    { name: 'a run past the band', parts: [sof(8, 8, [[1, 0x11, 0]]), ...DC_TERMS, sos([1], 1, 10, 0, 0)], bits: AC.code(0xa1) },
    { name: 'a magnitude category of 11', parts: [sof(8, 8, [[1, 0x11, 0]]), ...DC_TERMS, sos([1], 1, 10, 0, 0)], bits: AC.code(0x0b) },
    { name: 'an AC coefficient past 16 bits', parts: [sof(8, 8, [[1, 0x11, 0]]), ...DC_TERMS, sos([1], 1, 10, 0, 13)], bits: `${AC.code(0x03)}100` },
    {
      name: 'a refinement of size 2',
      parts: [sof(8, 8, [[1, 0x11, 0]]), ...DC_TERMS, sos([1], 1, 10, 0, 1), entropyBytes(AC.code(0)), sos([1], 1, 10, 1, 0)],
      bits: AC.code(0x02),
    },
    {
      name: 'a refinement run past the band',
      parts: [sof(8, 8, [[1, 0x11, 0]]), ...DC_TERMS, sos([1], 1, 10, 0, 1), entropyBytes(AC.code(0)), sos([1], 1, 10, 1, 0)],
      bits: `${AC.code(0xa1)}1`,
    },
    {
      // −4 at Al 13 is −32,768, whose next bit takes it past 16 bits.
      name: 'a correction past 16 bits',
      parts: [sof(8, 8, [[1, 0x11, 0]]), ...DC_TERMS, sos([1], 1, 10, 0, 13), entropyBytes(`${AC.code(0x03)}011${AC.code(0)}`), sos([1], 1, 10, 13, 12)],
      bits: `${AC.code(0)}1`,
    },
    {
      name: 'an EOB run of two blocks in an interval of one',
      parts: [
        dri(1),
        sof(8, 16, [[1, 0x11, 0]]),
        sos([1], 0, 0, 0, 0),
        [...entropyBytes(DC.code(0)), 0xff, 0xd0, ...entropyBytes(DC.code(0))],
        sos([1], 1, 10, 0, 0),
      ],
      bits: `${AC.code(0x10)}0`,
      after: [0xff, 0xd0, ...entropyBytes(AC.code(0))],
    },
    { name: 'an EOB run of two blocks in a scan of one', parts: [sof(8, 8, [[1, 0x11, 0]]), ...DC_TERMS, sos([1], 1, 10, 0, 0)], bits: `${AC.code(0x10)}0` },
  ])('is that of the byte after $name', ({ parts, bits, after = [] }) => {
    const before = [Q_EIGHT, DC.segment, AC.segment, ...parts];
    const image = decodeJpeg(jpeg([...before, entropyBytes(bits), after]));
    const refused = (): void => {
      for (const row of image.rows()) {
        expect(row).toBeInstanceOf(Uint8Array);
      }
    };
    expect(refused).toThrow(ParseError);
    expect(refused).toThrow(expect.objectContaining({ reason: 'image-invalid', offset: 2 + before.flat().length + entropyBytes(bits).length }));
  });
});

describe('jpeg progression rules', () => {
  it.each([
    // ITU-T T.81 (1992), Table B.3: Ss 0 to 63, Se Ss to 63 and 0 when Ss is 0, Ah and Al 0 to 13.
    ['a band that ends before it starts', [DC_SCAN, sos([1], 3, 2, 0, 0)], [DC_SCAN, sos([1], 3, 3, 0, 0)]],
    ['a band that ends at 64', [DC_SCAN, sos([1], 1, 64, 0, 0)], [DC_SCAN, sos([1], 1, 63, 0, 0)]],
    ['a band that starts at 0 and ends at 1', [sos([1], 0, 1, 0, 0)], [DC_SCAN]],
    ['an Al of 14', [sos([1], 0, 0, 0, 14)], [sos([1], 0, 0, 0, 13)]],
    ['an Ah of 14 after an Al of 14', [sos([1], 0, 0, 0, 14), sos([1], 0, 0, 14, 13)], [sos([1], 0, 0, 0, 13), sos([1], 0, 0, 13, 12)]],
    // G.1.1.1.2: each refinement improves the precision by one bit.
    ['a refinement of two bits', [sos([1], 0, 0, 0, 2), sos([1], 0, 0, 2, 0)], [sos([1], 0, 0, 0, 2), sos([1], 0, 0, 2, 1)]],
    // G.1.1.1.1: a component's first DC scan precedes its AC scans.
    ['an AC scan before the DC scan', [sos([1], 1, 63, 0, 0), DC_SCAN], [DC_SCAN, sos([1], 1, 63, 0, 0)]],
    // B.2.3 and G.1.1.1.2: Ah is 0 in the first scan of a band, and the Al of the scan before it afterwards.
    ['a second first scan of the DC', [DC_SCAN, DC_SCAN], [sos([1], 0, 0, 0, 1), sos([1], 0, 0, 1, 0)]],
    ['a second first scan of AC coefficients', [DC_SCAN, sos([1], 1, 5, 0, 1), sos([1], 5, 9, 0, 0)], [DC_SCAN, sos([1], 1, 5, 0, 1), sos([1], 6, 9, 0, 0)]],
    [
      'a refinement of a coefficient no scan has coded',
      [DC_SCAN, sos([1], 1, 5, 0, 1), sos([1], 1, 6, 1, 0)],
      [DC_SCAN, sos([1], 1, 5, 0, 1), sos([1], 1, 5, 1, 0)],
    ],
    ['a refinement whose Ah is not the previous Al', [sos([1], 0, 0, 0, 2), sos([1], 0, 0, 3, 2)], [sos([1], 0, 0, 0, 2), sos([1], 0, 0, 2, 1)]],
    ['a repeated refinement', [sos([1], 0, 0, 0, 1), sos([1], 0, 0, 1, 0), sos([1], 0, 0, 1, 0)], [sos([1], 0, 0, 0, 1), sos([1], 0, 0, 1, 0)]],
    [
      'a band refined from two first scans of different Al',
      [DC_SCAN, sos([1], 1, 5, 0, 2), sos([1], 6, 9, 0, 1), sos([1], 1, 9, 1, 0)],
      [DC_SCAN, sos([1], 1, 5, 0, 1), sos([1], 6, 9, 0, 1), sos([1], 1, 9, 1, 0)],
    ],
  ] as const)('refuses %s while reading the headers, and decodes its nearest valid order', (_, refused, accepted) => {
    expect(failure(() => decodeJpeg(grayScans(refused)))).toStrictEqual(INVALID);
    expect(decodedRows(grayScans(accepted))).toStrictEqual(Array.from({ length: 8 }, () => new Uint8Array(8).fill(128)));
  });

  it('refuses an AC scan of two components, and decodes a DC scan of two', () => {
    // ITU-T T.81 (1992), G.1.1.1.1: only DC scans interleave components.
    const three = sof(8, 8, [
      [1, 0x11, 0],
      [2, 0x11, 0],
      [3, 0x11, 0],
    ]);
    const dc = sos([1, 2, 3], 0, 0, 0, 0);
    expect(failure(() => decodeJpeg(grayScans([dc, sos([1, 2], 1, 63, 0, 0)], three)))).toStrictEqual(INVALID);
    expect(decodedRows(grayScans([dc, sos([1], 1, 63, 0, 0), sos([2], 1, 63, 0, 0)], three))).toHaveLength(8);
  });

  it('refuses a component with no first DC scan by the end of the image', () => {
    const three = sof(8, 8, [
      [1, 0x11, 0],
      [2, 0x11, 0],
      [3, 0x11, 0],
    ]);
    expect(failure(() => decodeJpeg(grayScans([sos([1, 2], 0, 0, 0, 0)], three)))).toStrictEqual(INVALID);
    expect(decodedRows(grayScans([sos([1, 2], 0, 0, 0, 0), sos([3], 0, 0, 0, 0)], three))).toHaveLength(8);
  });

  it('requires the DC table of a DC first scan and the AC table of an AC scan, and no table for a DC refinement', () => {
    // ITU-T T.81 (1992), B.2.3: a scan's table destination is installed by the time the scan needs it; Table B.3: Td and Ta are 0 to 3.
    expect(decodedRows(withSelectors(0x03, 0x33, 0x30))).toHaveLength(8);
    expect(failure(() => decodeJpeg(withSelectors(0x10, 0x00, 0x00)))).toStrictEqual(INVALID);
    expect(failure(() => decodeJpeg(withSelectors(0x00, 0x00, 0x01)))).toStrictEqual(INVALID);
    expect(failure(() => decodeJpeg(withSelectors(0x00, 0x40, 0x00)))).toStrictEqual(INVALID);
  });

  it('dequantizes each component with the table in effect at its first scan, and refuses a change to it before its later scans', () => {
    // ITU-T T.81 (1992), B.2.4: the quantization table is not altered between progressive scans of a component. Table 0 is 8 for both of Y's scans, redefined with the same values between them, and then 16 for the scans of Cb and Cr, which select it too.
    const block = zigzagBlock({ 0: 8, 1: 4 });
    const picture: Picture = { width: 8, height: 8, sampling: [0x11, 0x11, 0x11], blocks: [[block], [block], [block]] };
    const q16 = dqt(
      0,
      Array.from({ length: 64 }, () => 16),
    );
    const scan = (component: number, start: number, end: number): Array<number> => [
      ...sos([component + 1], start, end, 0, 0),
      ...scanData(picture, { components: [component], start, end, high: 0, low: 0 }),
    ];
    const bytes = (between: ReadonlyArray<number>, later: ReadonlyArray<number>): Uint8Array =>
      jpeg([
        Q_EIGHT,
        DC.segment,
        AC.segment,
        sof(8, 8, [
          [1, 0x11, 0],
          [2, 0x11, 0],
          [3, 0x11, 0],
        ]),
        scan(0, 0, 0),
        between,
        scan(0, 1, 63),
        later,
        scan(1, 0, 0),
        scan(2, 0, 0),
        scan(1, 1, 63),
        scan(2, 1, 63),
      ]);
    const rows = decodedRows(bytes(Q_EIGHT, q16), { colorTransform: 0 });
    // Y is dequantized by 8, and Cb and Cr by 16.
    const expected = decodedRows(
      baselineJpeg(picture, {
        quantization: [
          Q_EIGHT,
          dqt(
            1,
            Array.from({ length: 64 }, () => 16),
          ),
        ],
      }),
      { colorTransform: 0 },
    );
    expect(rows).toStrictEqual(expected);
    expect(rows[0]?.filter((_, index) => index % 3 === 0)).not.toStrictEqual(rows[0]?.filter((_, index) => index % 3 === 1));
    expect(failure(() => decodeJpeg(bytes(q16, [])))).toStrictEqual(INVALID);
    // A table changed and then restored to its first values was still altered between the component's scans.
    const q1 = dqt(
      0,
      Array.from({ length: 64 }, () => 1),
    );
    expect(failure(() => decodeJpeg(bytes([...q1, ...Q_EIGHT], [])))).toStrictEqual(INVALID);
  });

  it('decodes each scan with the Huffman tables installed when its SOS marker is read', () => {
    // The AC table is redefined between two AC scans: code 0 is EOB for the first and run 0, size 1 for the second.
    const second = huffman(0x10, [[0x01, 1]]);
    const bytes = jpeg([
      Q_EIGHT,
      DC_ZERO.segment,
      AC_EOB.segment,
      sof(8, 8, [[1, 0x11, 0]]),
      DC_SCAN,
      entropyBytes('0'),
      sos([1], 1, 1, 0, 0),
      entropyBytes('0'),
      second.segment,
      sos([1], 2, 2, 0, 0),
      entropyBytes('0' + '1'),
    ]);
    expect(decodedRows(bytes)).toStrictEqual(decodedRows(baselineJpeg(gray(8, 8, [zigzagBlock({ 2: 1 })]), { quantization: [Q_EIGHT] })));
  });

  it('refuses a coefficient outside the 16-bit range before storing it, and stores one at its end', () => {
    // A DC of 3 or −4 at Al 13 is 24,576 or −32,768; 4 is 32,768.
    expect(decodedRows(coarseDc(3))).toStrictEqual(Array.from({ length: 8 }, () => new Uint8Array(8).fill(255)));
    expect(decodedRows(coarseDc(-4))).toStrictEqual(Array.from({ length: 8 }, () => new Uint8Array(8).fill(0)));
    expect(failure(() => decodedRows(coarseDc(4)))).toStrictEqual(INVALID);
    // An AC first scan at Al 6 stores −512 as −32,768, which a correction bit at Al 5 would take to −32,800.
    const saturated = new Int32Array(64);
    saturated[1] = -32_768 * 8;
    const samples = inverseDct(saturated);
    expect(decodedRows(saturatedAc('0'))).toStrictEqual(Array.from({ length: 8 }, (_, y) => samples.slice(y * 8, y * 8 + 8)));
    expect(failure(() => decodedRows(saturatedAc('1')))).toStrictEqual(INVALID);
  });

  it('refuses an AC magnitude category above 10 and a DC difference category above 11, the largest an 8-bit frame codes', () => {
    // ITU-T T.81 (1992), Table F.1, Figure F.1 and Table F.2, which G.1.2.1 and G.1.2.2 apply to progressive scans. Each value is the largest of its category.
    expect(decodedRows(dcCategory(11))).toStrictEqual(oneCoefficientRows(0, 2047));
    expect(failure(() => decodedRows(dcCategory(12)))).toStrictEqual(INVALID);
    expect(decodedRows(acCategory(10))).toStrictEqual(oneCoefficientRows(1, 1023));
    expect(failure(() => decodedRows(acCategory(11)))).toStrictEqual(INVALID);
  });

  it('refuses a DC table that lists a category above 11 where a DC first scan selects it, even when the scan never codes it', () => {
    // ITU-T T.81 (1992), G.1.2.1: a DC first scan codes its differences as F.1.2.1 does, in categories 0 to 11 for 8-bit samples (Table F.1).
    expect(decodedRows(dcListing(11))).toStrictEqual(oneCoefficientRows(0, 0));
    expect(failure(() => decodeJpeg(dcListing(12)))).toStrictEqual(INVALID);
  });

  it('reports refinement data that ends early as truncated while iterating rows', () => {
    // Both blocks end their AC first scan at once, and the refinement after it holds no data.
    const bytes = (refinement: ReadonlyArray<number>): Uint8Array =>
      jpeg([
        Q_EIGHT,
        DC_ZERO.segment,
        AC_EOB.segment,
        sof(8, 16, [[1, 0x11, 0]]),
        DC_SCAN,
        entropyBytes('00'),
        sos([1], 1, 63, 0, 1),
        entropyBytes('00'),
        sos([1], 1, 63, 1, 0),
        refinement,
      ]);
    expect(decodedRows(bytes(entropyBytes('00')))).toStrictEqual(Array.from({ length: 8 }, () => new Uint8Array(16).fill(128)));
    const empty = decodeJpeg(bytes([]));
    expect(failure(() => [...empty.rows()])).toStrictEqual({ type: 'parse', reason: 'image-truncated' });
  });
});

// A grey block whose DC first scan at Al 13 codes `value`.
const coarseDc = (value: number): Uint8Array =>
  progressiveJpeg(gray(8, 8, [zigzagBlock({ 0: value * 2 ** 13 })]), [{ components: [0], start: 0, end: 0, high: 0, low: 13 }]);

// A grey progressive block whose DC first scan codes the largest difference of `category`.
const dcCategory = (category: number): Uint8Array =>
  jpeg([
    Q_EIGHT,
    huffman(0x00, [
      [category, 1],
      [0, 2],
    ]).segment,
    sof(8, 8, [[1, 0x11, 0]]),
    DC_SCAN,
    entropyBytes('0' + magnitudeBits(2 ** category - 1, category)),
  ]);
// A grey progressive block whose DC first scan codes category 0 with a table that also lists `category`.
const dcListing = (category: number): Uint8Array =>
  jpeg([
    Q_EIGHT,
    huffman(0x00, [
      [0, 1],
      [category, 2],
    ]).segment,
    sof(8, 8, [[1, 0x11, 0]]),
    DC_SCAN,
    entropyBytes('0'),
  ]);
// A grey progressive block whose AC first scan codes the largest magnitude of `size` at zigzag position 1.
const acCategory = (size: number): Uint8Array =>
  jpeg([
    Q_EIGHT,
    DC_ZERO.segment,
    huffman(0x10, [
      [size, 1],
      [0x00, 2],
    ]).segment,
    sof(8, 8, [[1, 0x11, 0]]),
    DC_SCAN,
    entropyBytes('0'),
    sos([1], 1, 1, 0, 0),
    entropyBytes('0' + magnitudeBits(2 ** size - 1, size)),
  ]);
// The rows of a block whose only nonzero quantized coefficient is `value` at `natural`, dequantized by 8.
const oneCoefficientRows = (natural: number, value: number): Array<Uint8Array> => {
  const coefficients = new Int32Array(64);
  coefficients[natural] = value * 8;
  const samples = inverseDct(coefficients);
  return Array.from({ length: 8 }, (_, y) => samples.slice(y * 8, y * 8 + 8));
};

// A grey block whose AC first scan at Al 6 stores −512 at zigzag 1 as −32,768, then a refinement at Al 5 whose EOB is followed by `correction`.
const saturatedAc = (correction: string): Uint8Array =>
  jpeg([
    Q_EIGHT,
    DC_ZERO.segment,
    huffman(0x10, [
      [0x00, 1],
      [0x0a, 2],
    ]).segment,
    sof(8, 8, [[1, 0x11, 0]]),
    DC_SCAN,
    entropyBytes('0'),
    sos([1], 1, 1, 0, 6),
    entropyBytes('10' + magnitudeBits(-512, 10)),
    sos([1], 1, 1, 6, 5),
    entropyBytes('0' + correction),
  ]);

// A grey progressive block of one DC scan, with `comments` comment segments between the frame header and the scan.
const commented = (comments: number): Uint8Array =>
  jpeg([
    Q_EIGHT,
    DC_ZERO.segment,
    AC_EOB.segment,
    sof(8, 8, [[1, 0x11, 0]]),
    ...Array.from({ length: comments }, () => segment(0xfe, [])),
    DC_SCAN,
    entropyBytes('0'),
  ]);

const stepsFailure = (run: () => void): string | undefined => {
  try {
    run();
  } catch (error: unknown) {
    if (error instanceof ResourceLimitError) {
      return error.reason;
    }
    throw error;
  }
  return undefined;
};

// The entropy-coded bytes of each scan: from the end of its SOS segment to the next marker other than a stuffed byte or RSTm.
const scanDataLengths = (bytes: Uint8Array): Array<number> =>
  [...bytes.entries()].flatMap(([index, value]) => {
    if (value !== 0xda || bytes[index - 1] !== 0xff) {
      return [];
    }
    const start = index + 1 + (bytes[index + 1] ?? 0) * 256 + (bytes[index + 2] ?? 0);
    let end = start;
    while (!(bytes[end] === 0xff && bytes[end + 1] !== 0 && !((bytes[end + 1] ?? 0) >= 0xd0 && (bytes[end + 1] ?? 0) <= 0xd7))) {
      end++;
    }
    return [end - start];
  });

// A grey 8 × 8 progression of one DC scan and then, for each AC position in turn, a first scan at Al 7 and its seven refinements: 505 scans, of which the first `count` are written.
const longProgression = (count: number): Uint8Array => {
  const scans = [
    DC_SCAN,
    ...Array.from({ length: 63 }, (_, index) =>
      Array.from({ length: 8 }, (_, step) => sos([1], index + 1, index + 1, step === 0 ? 0 : 8 - step, 7 - step)),
    ).flat(),
  ];
  return grayScans(scans.slice(0, count));
};

// Code lengths that give `symbols` one code each of 1 to 12 bits and `used` 16-bit codes, whose canonical codes then begin with twelve 1 bits.
const filler = (symbols: ReadonlyArray<number>, used: ReadonlyArray<number>): Array<readonly [number, number]> => [
  ...symbols.map((symbol, index) => [symbol, index + 1] as const),
  ...used.map(symbol => [symbol, 16] as const),
];

describe('jpeg progressive limits', () => {
  it('reads 500 scans by default and refuses the 501st while reading the headers', () => {
    expect(decodeJpeg(longProgression(500)).scans).toBe(500);
    expect(decodedRows(longProgression(500))).toStrictEqual(Array.from({ length: 8 }, () => new Uint8Array(8).fill(128)));
    expect(failure(() => decodeJpeg(longProgression(501)))).toStrictEqual({ type: 'limit', reason: 'max-scans' });
  });

  it('refuses marker segments, fill bytes and tables past 16 steps per coefficient plus 65,536, the sequential default, under the default limit', () => {
    // One block gives 1,024 + 65,536 steps for them, within the 6,144 + 65,536 the progressive frame has in all. Besides the comments: DQT 1 + 64, two DHT 1 + 16 + 1, SOF 1 and SOS 1; the one entropy-coded byte counts only in the total.
    const fits = 16 * 64 + 65_536 - (1 + 64) - 2 * (1 + 16 + 1) - 1 - 1;
    expect(decodedRows(commented(fits))).toStrictEqual(Array.from({ length: 8 }, () => new Uint8Array(8).fill(128)));
    expect(stepsFailure(() => decodeJpeg(commented(fits + 1)))).toBe('max-decode-steps');
  });

  it('reads progressive headers without allocating coefficients and checks their limit when rows start', () => {
    const bytes = progressiveJpeg(seededPicture(17, 9, [0x22, 0x11, 0x11], 11), standardScans(3).slice(0, 1));
    const header = decodeJpeg(bytes, { maxCoefficientBytes: 12 * 128 - 1 });
    expect(header.coefficientBytes).toBe(12 * 128);
    const read = () => [...header.rows()];
    expect(read).toThrow(ResourceLimitError);
    expect(read).toThrow(expect.objectContaining({ reason: 'max-coefficient-bytes' }));
    expect(decodedRows(bytes, { maxCoefficientBytes: 12 * 128 })).toStrictEqual(decodedRows(bytes));
    const unterminated = bytes.subarray(0, bytes.findIndex((value, index) => value === 0xda && bytes[index - 1] === 0xff) + 14);
    const truncated = () => decodeJpeg(unterminated, { maxCoefficientBytes: 12 * 128 - 1 });
    expect(truncated).toThrow(ParseError);
    expect(truncated).toThrow(expect.objectContaining({ reason: 'image-truncated' }));
  });

  it('counts the coefficient positions of each scan’s band in every block it codes, its bytes and restart markers, and the padded blocks, in rows', () => {
    // 24 × 9 grey: 3 × 2 blocks. The DC scan codes 6 positions with restart interval 2 (2 markers), band 1 to 5 codes 30, band 6 to 63 codes 348, and its refinement 1 to 63 codes 378; then 6 blocks of 64 are dequantized.
    const picture = seededPicture(24, 9, [0x11], 12);
    const scans = [
      { components: [0], start: 0, end: 0, high: 0, low: 0, interval: 2 },
      { components: [0], start: 1, end: 5, high: 0, low: 0 },
      { components: [0], start: 6, end: 63, high: 0, low: 1 },
      { components: [0], start: 6, end: 63, high: 1, low: 0 },
    ];
    const bytes = progressiveJpeg(picture, scans);
    const entropy = scanDataLengths(bytes).reduce((sum, length) => sum + length, 0);
    const decode = 6 + 2 + 30 + 348 + 348 + entropy + 6 * 64;
    const image = decodeJpeg(bytes, { maxDecodeSteps: decode - 1 });
    expect(stepsFailure(() => [...image.rows()])).toBe('max-decode-steps');
    expect(decodedRows(bytes, { maxDecodeSteps: decode })).toStrictEqual(decodedRows(baselineJpeg(picture)));
  });

  it('decodes a progression that codes every coefficient 14 times within the default work limit', () => {
    // Every coefficient of a grey image is coded 14 times, a first scan at Al 13 and 13 refinements, each scan with a restart after every block; every coefficient has magnitude 1,023, the largest 8-bit AC magnitude and the largest DC whose differences between blocks stay within DC category 11 (ITU-T T.81 (1992), Table F.1), so that each carries a sign and nine correction bits. Its 320 blocks take about 1,295 steps each, past 16 per coefficient plus 65,536.
    const next = seeded(13);
    const picture = gray(
      160,
      128,
      Array.from({ length: 320 }, () =>
        zigzagBlock(Object.fromEntries(Array.from({ length: 64 }, (_, position) => [position, 1023 * (next() < 0.5 ? -1 : 1)]))),
      ),
    );
    const scans = [...bandScans([0], 0, 0, 13), ...bandScans([0], 1, 63, 13)].map(scan => ({ ...scan, interval: 1 }));
    const bytes = progressiveJpeg(picture, scans);
    expect(stepsFailure(() => decodedRows(bytes, { maxDecodeSteps: 16 * 64 * 320 + 65_536 }))).toBe('max-decode-steps');
    expect(decodedRows(bytes)).toStrictEqual(decodedRows(baselineJpeg(picture)));
  });

  it('decodes 500 scans of one coefficient each, each restarted after every block, within the default work limit', () => {
    // A grey image whose DC is coded in 14 scans and each AC coefficient in a band of its own, 8 scans for the first 45 and 7 for the rest, 500 scans in all, each with a restart after every block; every AC magnitude is 128 to 1,023 and every DC magnitude 1,023, so that DC differences stay within category 11 and every block of every scan codes a value or a correction bit. The entropy-coded bytes and restart markers grow with scans × blocks, not with coefficients.
    const next = seeded(15);
    const picture = gray(
      128,
      128,
      Array.from({ length: 256 }, () =>
        zigzagBlock(
          Object.fromEntries(
            Array.from({ length: 64 }, (_, position) => [position, (position === 0 ? 1023 : 128 + Math.floor(next() * 896)) * (next() < 0.5 ? -1 : 1)]),
          ),
        ),
      ),
    );
    const scans = [
      ...bandScans([0], 0, 0, 13),
      ...Array.from({ length: 63 }, (_, index) => bandScans([0], index + 1, index + 1, index < 45 ? 7 : 6)).flat(),
    ].map(scan => ({ ...scan, interval: 1 }));
    expect(scans).toHaveLength(500);
    const bytes = progressiveJpeg(picture, scans);
    // It takes about 48 steps per coefficient: past 32 per coefficient plus 65,536.
    expect(stepsFailure(() => decodedRows(bytes, { maxDecodeSteps: 32 * 64 * 256 + 65_536 }))).toBe('max-decode-steps');
    expect(decodedRows(bytes)).toStrictEqual(decodedRows(baselineJpeg(picture)));
  });

  it('decodes 500 scans that each code a 16-bit code and stuffed bytes in every block within the default work limit', () => {
    // Every symbol the scans use takes a 16-bit code of mostly 1 bits, and every coefficient has magnitude 1,023, the largest whose DC differences stay within category 11, all of whose bits are 1, so that each block of each scan codes 1 bits and its bytes are stuffed.
    const tables = {
      dc: huffman(0x00, filler([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11], [0])),
      ac: huffman(0x10, filler([0x05, 0x06, 0x07, 0x08, 0x09, 0x0a, 0x11, 0x12, 0x13, 0x14, 0x15, 0x16], [0x00, 0x01, 0x02, 0x03, 0x04])),
    };
    const next = seeded(16);
    const picture = gray(
      128,
      128,
      Array.from({ length: 256 }, () =>
        zigzagBlock(Object.fromEntries(Array.from({ length: 64 }, (_, position) => [position, 1023 * (next() < 0.5 ? -1 : 1)]))),
      ),
    );
    const scans = [
      ...bandScans([0], 0, 0, 13),
      ...Array.from({ length: 63 }, (_, index) => bandScans([0], index + 1, index + 1, index < 45 ? 7 : 6)).flat(),
    ].map(scan => ({ ...scan, interval: 1 }));
    const bytes = progressiveJpeg(picture, scans, { tables });
    // It takes about 66 steps per coefficient: past 64 per coefficient plus 65,536, and within the default of 96 for a progressive frame.
    expect(stepsFailure(() => decodedRows(bytes, { maxDecodeSteps: 64 * 64 * 256 + 65_536 }))).toBe('max-decode-steps');
    expect(decodedRows(bytes)).toStrictEqual(decodedRows(baselineJpeg(picture)));
  });
});

// Factors of 1 to 4 for each component, reduced in order so that an interleaved MCU holds at most 10 data units (ITU-T T.81 (1992), B.2.3).
const samplingOf = (factors: ReadonlyArray<readonly [number, number]>): Array<number> => {
  let budget = 10;
  return factors.map(([wanted, tall], index) => {
    const available = factors.length === 1 ? 16 : budget - (factors.length - index - 1);
    const horizontal = Math.min(wanted, available);
    const vertical = Math.min(tall, Math.floor(available / horizontal));
    budget -= horizontal * vertical;
    return horizontal * 16 + vertical;
  });
};

describe('properties', () => {
  const scripts = fc.record({
    width: fc.integer({ min: 1, max: 33 }),
    height: fc.integer({ min: 1, max: 33 }),
    count: fc.constantFrom(1, 3, 4),
    factors: fc.array(fc.tuple(fc.integer({ min: 1, max: 4 }), fc.integer({ min: 1, max: 4 })), { minLength: 4, maxLength: 4 }),
    seed: fc.integer(),
    dcLow: fc.integer({ min: 0, max: 3 }),
    dcInterleaved: fc.boolean(),
    // Each component's AC cut points and the Al of each band's first scan.
    cuts: fc.array(fc.uniqueArray(fc.integer({ min: 2, max: 63 }), { maxLength: 3 }), { minLength: 4, maxLength: 4 }),
    lows: fc.array(fc.integer({ min: 0, max: 3 }), { minLength: 16, maxLength: 16 }),
    order: fc.array(fc.nat(), { minLength: 64, maxLength: 64 }),
    intervals: fc.array(fc.integer({ min: 0, max: 3 }), { minLength: 64, maxLength: 64 }),
  });

  it('decodes a random complete progression of seeded blocks, in any valid order, to the rows of the same blocks in a baseline file', async () => {
    await fc.assert(
      fc.property(scripts, ({ width, height, count, factors, seed, dcLow, dcInterleaved, cuts, lows, order, intervals }) => {
        const sampling = samplingOf(factors.slice(0, count));
        const picture = seededPicture(width, height, sampling, seed);
        const components = Array.from({ length: count }, (_, component) => component);
        const dcGroups = dcInterleaved ? [components] : components.map(component => [component]);
        const [firstDc, ...refineDc] = bandScans(components, 0, 0, dcLow);
        // A chain is one band's scans, refined in turn; chains are merged in the order `order` picks, each keeping its own order.
        const chains: Array<Array<ScanSpec>> = [
          ...dcGroups.map(group => refineDc.map(scan => ({ ...scan, components: group }))),
          ...components.flatMap(component => {
            const edges = [1, ...(cuts[component] ?? []).toSorted((first, second) => first - second), 64];
            return edges.slice(0, -1).map((start, band) => bandScans([component], start, (edges[band + 1] ?? 64) - 1, lows[component * 4 + band] ?? 0));
          }),
        ].filter(chain => chain.length > 0);
        const scans: Array<ScanSpec> = dcGroups.map(group => ({ ...(firstDc ?? { start: 0, end: 0, high: 0, low: 0 }), components: group }));
        for (let pick = 0; chains.length > 0; pick++) {
          const index = (order[pick % order.length] ?? 0) % chains.length;
          const [scan, ...rest] = chains[index] ?? [];
          if (scan !== undefined) {
            scans.push(scan);
          }
          if (rest.length === 0) {
            chains.splice(index, 1);
          } else {
            chains[index] = rest;
          }
        }
        const restarted = scans.map((scan, index) => ({ ...scan, interval: intervals[index % intervals.length] ?? 0 }));
        expect(decodedRows(progressiveJpeg(picture, restarted), { colorTransform: 0 })).toStrictEqual(
          decodedRows(baselineJpeg(picture), { colorTransform: 0 }),
        );
      }),
    );
  });

  it('decodes or refuses with a library error after any one byte of a progressive file changes, and reports every prefix as truncated', async () => {
    const base = progressiveJpeg(
      seededPicture(16, 16, [0x21, 0x11, 0x11], 14),
      standardScans(3).map((scan, index) => ({ ...scan, interval: index % 2 })),
    );
    expect(decodedRows(base)).toHaveLength(16);
    for (let length = 0; length < base.length; length++) {
      expect(failure(() => decodedRows(base.subarray(0, length)))).toStrictEqual({ type: 'parse', reason: 'image-truncated' });
    }
    await fc.assert(
      fc.property(fc.uint8Array({ minLength: base.length, maxLength: base.length }), values => {
        for (const [offset, value] of values.entries()) {
          const bytes = Uint8Array.from(base);
          bytes[offset] = value;
          expect(['decoded', 'refused']).toContain(outcome(bytes));
        }
      }),
    );
  });
});

describe('jpeg DNL scans', () => {
  it('uses the nonzero SOF height for the first scan step budget before DNL', () => {
    const picture = seededPicture(64, 8192, [0x11], 7);
    const scan = { components: [0], start: 0, end: 63, high: 0, low: 0, interval: 8 };
    const headers = [...QUANTIZATION, DC.segment, AC.segment, dri(scan.interval)];
    const data = [sos([1], 0, 63, 0, 0), scanData(picture, scan, true)];
    const withDnl = (frameHeight: number): Uint8Array =>
      jpeg([...headers, sof(frameHeight, 64, frameComponents(picture), 0xc0), ...data, segment(0xdc, [0x20, 0])]);
    const knownHeight = jpeg([...headers, sof(8192, 64, frameComponents(picture), 0xc0), ...data]);
    for (const scale of ['full', 'eighth'] as const) {
      const read = () => decodeJpeg(withDnl(8), { scale });
      expect(read).toThrow(ResourceLimitError);
      expect(read).toThrow(expect.objectContaining({ reason: 'max-decode-steps' }));
      expect(decodedRows(withDnl(0), { scale })).toStrictEqual(decodedRows(knownHeight, { scale }));
    }
  });

  it('checks decoded bytes at the nonzero SOF height before a shorter DNL', () => {
    const picture = seededPicture(512, 16, [0x11, 0x11, 0x11], 21);
    const scans = standardScans(3);
    for (const encode of [baselineJpeg, (input: Picture, options?: FileOptions) => progressiveJpeg(input, scans, options)]) {
      const withDnl = (frameHeight: number): Uint8Array => encode(picture, { dnl: { frameHeight, lines: 16 } });
      const read = () => decodeJpeg(withDnl(65_535));
      expect(read).toThrow(ResourceLimitError);
      expect(read).toThrow(expect.objectContaining({ reason: 'max-decoded-bytes' }));
      expect(decodedRows(withDnl(0))).toStrictEqual(decodedRows(encode(picture)));
    }
  });

  it.each([0, 1])('decodes progressive scans and refinements with restart interval %i', interval => {
    const picture = seededPicture(19, 17, [0x22, 0x11, 0x11], 39);
    const scans = standardScans(3).map(scan => ({ ...scan, interval }));
    for (const scale of ['full', 'eighth'] as const) {
      const options = { scale, colorTransform: 0 } as const;
      const expected = decodedRows(progressiveJpeg(picture, scans), options);
      for (const frameHeight of [0, 1]) {
        const bytes = progressiveJpeg(picture, scans, { dnl: { frameHeight, lines: picture.height } });
        const image = decodeJpeg(bytes, options);
        expect([image.frameHeight, image.scans, image.coefficientBytes]).toStrictEqual([17, scans.length, scale === 'full' ? 3072 : 48]);
        expect([...image.rows()]).toStrictEqual(expected);
      }
    }
  });

  it('decodes sequential component scans with a DNL after the first component', () => {
    const picture = seededPicture(19, 17, [0x22, 0x11, 0x11], 39);
    for (const scale of ['full', 'eighth'] as const) {
      const options = { scale, colorTransform: 0 } as const;
      expect(decodedRows(baselineJpeg(picture, { dnl: { frameHeight: 0, lines: 17 } }), options)).toStrictEqual(decodedRows(baselineJpeg(picture), options));
    }
  });

  it('checks the coefficient limit against DNL at both scales', () => {
    const picture = seededPicture(19, 17, [0x22, 0x11, 0x11], 39);
    const dnl = { frameHeight: 0, lines: 17 };
    for (const bytes of [baselineJpeg(picture, { dnl }), progressiveJpeg(picture, standardScans(3), { dnl })]) {
      for (const scale of ['full', 'eighth'] as const) {
        const maxCoefficientBytes = scale === 'full' ? 3072 : 48;
        expect(decodedRows(bytes, { scale, maxCoefficientBytes })).toStrictEqual(decodedRows(baselineJpeg(picture), { scale }));
        const read = () => decodedRows(bytes, { scale, maxCoefficientBytes: maxCoefficientBytes - 1 });
        expect(read).toThrow(ResourceLimitError);
        expect(read).toThrow(expect.objectContaining({ reason: 'max-coefficient-bytes' }));
      }
    }
  });

  const dc = sos([1], 0, 0, 0, 0);
  const ac = sos([1], 1, 63, 0, 0);
  const picture = gray(8, 8, [zigzagBlock({ 0: 9, 2: 3 })]);
  const dcData = scanData(picture, { components: [0], start: 0, end: 0, high: 0, low: 0 }, false);
  const acData = scanData(picture, { components: [0], start: 1, end: 63, high: 0, low: 0 }, false);
  const dnl = segment(0xdc, [0, 8]);
  const headersAtHeight = (height: number): Array<Array<number>> => [Q_EIGHT, DC.segment, AC.segment, sof(height, picture.width, frameComponents(picture))];
  const knownHeight = jpeg([...headersAtHeight(picture.height), dc, dcData, ac, acData]);

  it('rejects DNL after a later scan', () => {
    const headers = headersAtHeight(picture.height);
    const read = () => decodeJpeg(jpeg([...headers, dc, dcData, ac, acData, dnl]));
    expect(read).toThrow(ParseError);
    expect(read).toThrow(expect.objectContaining({ reason: 'image-invalid' }));
    expect(decodedRows(jpeg([...headers, dc, dcData, dnl, ac, acData]))).toStrictEqual(decodedRows(knownHeight));
  });

  it('rejects a second DNL before a valid second scan', () => {
    const firstScan = [...headersAtHeight(0), dc, dcData, dnl];
    const secondDnlOffset = jpeg(firstScan).length - 2;
    const read = () => decodeJpeg(jpeg([...firstScan, dnl, ac, acData]));
    expect(read).toThrow(ParseError);
    expect(read).toThrow(expect.objectContaining({ reason: 'image-invalid', offset: secondDnlOffset + 2 }));
    expect(decodedRows(jpeg([...firstScan, ac, acData]))).toStrictEqual(decodedRows(knownHeight));
  });

  it('uses the resolved height for the segment step budget after DNL', () => {
    const comment = segment(0xfe, []);
    const make = (comments: number): Uint8Array =>
      jpeg([...headersAtHeight(0), dc, dcData, dnl, ...Array.from({ length: comments }, () => comment), ac, acData]);
    // One block gives 65536 + 16 * 64 segment steps. Seven segments, 64 quantization entries and the DC and AC tables (28 and 271 steps) use 370.
    const commentsAtLimit = 65_536 + 16 * 64 - 370;
    expect(decodedRows(make(commentsAtLimit))).toStrictEqual(decodedRows(knownHeight));
    const read = () => decodeJpeg(make(commentsAtLimit + 1));
    expect(read).toThrow(ResourceLimitError);
    expect(read).toThrow(expect.objectContaining({ reason: 'max-decode-steps' }));
  });

  it.each([
    { limit: 'maxDecodedBytes', marker: 0xc0, spectralEnd: 63, options: { maxDecodedBytes: 64 }, stepsPerCoefficient: 16 },
    { limit: 'maxDecodedBytes', marker: 0xc2, spectralEnd: 0, options: { maxDecodedBytes: 64, maxCoefficientBytes: 1 }, stepsPerCoefficient: 96 },
  ])('bounds the provisional step budget by $limit', ({ marker, spectralEnd, options, stepsPerCoefficient }) => {
    const headers = [Q_EIGHT, DC.segment, AC.segment, sof(0, 8, [[1, 0x11, 0]], marker), sos([1], 0, spectralEnd, 0, 0)];
    const make = (count: number): Uint8Array => jpeg([...headers, Array.from({ length: count }, () => 0)]);
    // The byte limit allows one block. Five segments, 64 quantization entries and the DC and AC tables use 368 steps before the entropy data.
    const bytesAtLimit = 65_536 + stepsPerCoefficient * 64 - 368;
    const atLimit = make(bytesAtLimit);
    // At the limit the walk reaches EOI and reports the missing DNL at the end of the scan.
    const readAtLimit = () => decodeJpeg(atLimit, options);
    expect(readAtLimit).toThrow(ParseError);
    expect(readAtLimit).toThrow(expect.objectContaining({ reason: 'image-invalid', offset: atLimit.length - 2 }));
    const readPastLimit = () => decodeJpeg(make(bytesAtLimit + 1), options);
    expect(readPastLimit).toThrow(ResourceLimitError);
    expect(readPastLimit).toThrow(expect.objectContaining({ reason: 'max-decode-steps' }));
  });
});
