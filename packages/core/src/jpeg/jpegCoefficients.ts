import type { ByteView } from '../object/spanView.ts';
import type { Component, EntropyReader, Frame, HuffmanTable, ScanComponent } from './jpegSyntax.ts';

import { allocate } from '../error/allocation.ts';

import { entropyReader, invalid, ZIGZAG } from './jpegSyntax.ts';

/** A grid of 8 × 8 blocks. */
export interface BlockGrid {
  readonly columns: number;
  readonly rows: number;
}

/** One scan's entropy-coded data and the parameters its SOS marker latched. */
export interface CoefficientScan {
  readonly data: ByteView;
  readonly start: number;
  readonly end: number;
  readonly components: ReadonlyArray<ScanComponent>;
  readonly restartInterval: number;
}

/** How far decoding a scan came. */
export interface ScanProgress {
  /** The rows of the scan's own MCUs decoded whole. */
  mcuRows: number;
  /** The offset of the first byte a tolerant scan passed over because no block codes it, undefined when there is none. */
  stray: number | undefined;
}

/** Bytes of one stored coefficient. */
const COEFFICIENT_BYTES = 2;

/** The values a stored coefficient can hold. */
export const INT16_MIN = -32_768;
export const INT16_MAX = 32_767;

/** The MCUs of an interleaved frame: ⌈X / (8 × Hmax)⌉ by ⌈Y / (8 × Vmax)⌉ (ITU-T T.81 (1992), A.2.3 and A.2.4). */
export const mcuGrid = (frame: Frame): BlockGrid => ({
  columns: Math.ceil(frame.width / (8 * frame.maxHorizontal)),
  rows: Math.ceil(frame.height / (8 * frame.maxVertical)),
});

/**
 * Each frame component's blocks in whole MCUs: (⌈X / (8 × Hmax)⌉ × Hi) by (⌈Y / (8 × Vmax)⌉ × Vi).
 * ITU-T T.81 (1992), A.2.3 and A.2.4: an interleaved scan codes every block of these grids, so a buffer of this size holds each component under any scan.
 */
export const paddedGrids = (frame: Frame): Array<BlockGrid> => {
  const mcus = mcuGrid(frame);
  return frame.components.map(component => ({ columns: mcus.columns * component.horizontal, rows: mcus.rows * component.vertical }));
};

/**
 * The blocks a non-interleaved scan of frame component `index` codes: ⌈xi / 8⌉ by ⌈yi / 8⌉, where xi = ⌈X × Hi / Hmax⌉ and yi = ⌈Y × Vi / Vmax⌉.
 * ITU-T T.81 (1992), A.1.1 defines xi and yi, and A.2.2 and A.2.4 complete only the last block of a row or column when Ns = 1, not the MCU.
 */
export const nonInterleavedGrid = (frame: Frame, index: number): BlockGrid => {
  const component = frame.components[index] ?? invalid(0, 'scan component is missing');
  const samplesWide = Math.ceil((frame.width * component.horizontal) / frame.maxHorizontal);
  const samplesHigh = Math.ceil((frame.height * component.vertical) / frame.maxVertical);
  return { columns: Math.ceil(samplesWide / 8), rows: Math.ceil(samplesHigh / 8) };
};

/** The MCUs one scan codes: the frame's when it interleaves components (ITU-T T.81 (1992), A.2.3), its component's own blocks when it does not (A.2.2). */
export const scanGrid = (frame: Frame, components: ReadonlyArray<{ readonly index: number }>): BlockGrid => {
  const [only] = components;
  return components.length === 1 && only !== undefined ? nonInterleavedGrid(frame, only.index) : mcuGrid(frame);
};

/** The number of the RSTm marker due before the MCU that follows `decodedMcus` of them, undefined where none is: one follows every `restartInterval` MCUs, numbered modulo 8 from 0, and an interval of 0 has none (ITU-T T.81 (1992), B.2.1 and B.2.4.4). */
export const restartDue = (restartInterval: number, decodedMcus: number): number | undefined =>
  restartInterval > 0 && decodedMcus > 0 && decodedMcus % restartInterval === 0 ? (decodedMcus / restartInterval - 1) % 8 : undefined;

/** The bytes of the quantized coefficient buffers for the padded component grids. */
export const coefficientBytes = (frame: Frame, coefficientsPerBlock: 1 | 64 = 64): number =>
  paddedGrids(frame).reduce((sum, grid) => sum + grid.columns * grid.rows * coefficientsPerBlock * COEFFICIENT_BYTES, 0);

/** The blocks one scan codes: every block of its MCUs when it interleaves components (A.2.3), its component's own grid when it does not (A.2.2). */
export const scanBlocks = (frame: Frame, components: ReadonlyArray<{ readonly index: number; readonly component: Component }>): number => {
  const grid = scanGrid(frame, components);
  // A non-interleaved MCU is one block.
  const blocks = components.length === 1 ? 1 : components.reduce((sum, scanned) => sum + scanned.component.horizontal * scanned.component.vertical, 0);
  return grid.columns * grid.rows * blocks;
};

/** Allocates one zeroed buffer per component, storing either DC alone or all 64 coefficients per block of its padded grid in natural order; a buffer the engine cannot allocate throws ResourceLimitError with reason `allocation-failed`. */
export const allocateCoefficients = (frame: Frame, coefficientsPerBlock: 1 | 64 = 64): Array<Int16Array> =>
  paddedGrids(frame).map(grid => allocate(Int16Array, grid.columns * grid.rows * coefficientsPerBlock, "a JPEG component's coefficients"));

/** Reads a sequential block's DC difference and adds it to the previous DC of its component (ITU-T T.81 (1992), F.1.1.5.1, F.2.1.3.1 and F.2.2.1). The scan header refuses a DC table that lists a category above 11, so the category read here is at most 11. */
export const readSequentialDc = (reader: EntropyReader, table: HuffmanTable, previous: number): number => previous + reader.signed(reader.huffman(table));

/** Reads a sequential block's AC run/size symbols (ITU-T T.81 (1992), F.2.2.2), optionally storing and dequantizing the values. */
export const readSequentialAc = (
  reader: EntropyReader,
  table: HuffmanTable,
  coefficients?: Int16Array | Int32Array,
  base = 0,
  quantization?: Uint16Array,
): void => {
  for (let index = 1; index < 64;) {
    const symbol = reader.huffman(table);
    if (symbol === 0) {
      break;
    }
    const run = Math.floor(symbol / 16);
    const size = symbol % 16;
    if (size === 0 && run !== 15) {
      return reader.refuse('AC run is invalid');
    }
    index += size === 0 ? 16 : run;
    // ITU-T T.81 (1992), F.2.2.2: a final ZRL may cover coefficients through position 63.
    if (index > 64 || (index === 64 && size !== 0)) {
      return reader.refuse('AC run exceeds block');
    }
    if (size === 0) {
      continue;
    }
    const value = reader.signed(size);
    if (coefficients !== undefined) {
      const natural = ZIGZAG[index] ?? 0;
      coefficients[base + natural] = quantization === undefined ? value : value * (quantization[natural] ?? 0);
    }
    index++;
  }
};

/**
 * Decodes one sequential scan (Ss 0, Se 63, Ah and Al 0) into the coefficient buffers of its components.
 * ITU-T T.81 (1992), E.2.3 to E.2.5 and F.2.1: MCUs in raster order, restart intervals counted in the scan's own MCUs with RSTm numbered modulo 8 from 0, and DC predictions reset at the scan's start and at each restart.
 * With `tolerant`, bits and bytes that no block codes before a restart marker or at the scan's end are passed over. `progress` is filled in as the scan is decoded.
 */
export const decodeSequentialScan = (
  scan: CoefficientScan,
  frame: Frame,
  buffers: ReadonlyArray<Int16Array>,
  coefficientsPerBlock: 1 | 64,
  tolerant: boolean,
  progress: ScanProgress,
): void => {
  const grids = paddedGrids(frame);
  const reader = entropyReader(scan.data, scan.start, scan.end, tolerant);
  const predictors = scan.components.map(() => 0);
  const interleaved = scan.components.length !== 1;
  const mcus = scanGrid(frame, scan.components);
  let decodedMcus = 0;
  for (let mcuRow = 0; mcuRow < mcus.rows; mcuRow++) {
    for (let mcuColumn = 0; mcuColumn < mcus.columns; mcuColumn++) {
      const restart = restartDue(scan.restartInterval, decodedMcus);
      if (restart !== undefined) {
        reader.restart(restart);
        predictors.fill(0);
      }
      for (const [position, scanned] of scan.components.entries()) {
        const buffer = buffers[scanned.index] ?? invalid(0, 'coefficient buffer is missing');
        const stride = (grids[scanned.index] ?? invalid(0, 'block grid is missing')).columns;
        // A non-interleaved MCU is one block (A.2.2); an interleaved one holds Hi × Vi blocks of each component (A.2.3).
        const across = interleaved ? scanned.component.horizontal : 1;
        const down = interleaved ? scanned.component.vertical : 1;
        for (let vertical = 0; vertical < down; vertical++) {
          for (let horizontal = 0; horizontal < across; horizontal++) {
            const base = ((mcuRow * down + vertical) * stride + mcuColumn * across + horizontal) * coefficientsPerBlock;
            const dc = readSequentialDc(reader, scanned.dc, predictors[position] ?? 0);
            // A value outside the stored range is refused rather than wrapped; AC sizes of at most 15 bits always fit.
            if (dc < INT16_MIN || dc > INT16_MAX) {
              return reader.refuse('DC coefficient is out of range');
            }
            buffer[base] = dc;
            readSequentialAc(reader, scanned.ac, coefficientsPerBlock === 64 ? buffer : undefined, base);
            predictors[position] = dc;
          }
        }
      }
      decodedMcus++;
    }
    progress.mcuRows = mcuRow + 1;
  }
  reader.finish();
  progress.stray = reader.stray;
};
