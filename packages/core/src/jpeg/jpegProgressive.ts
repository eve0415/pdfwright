import type { ByteView } from '../object/spanView.ts';
import type { ScanProgress } from './jpegCoefficients.ts';
import type { Component, EntropyReader, Frame, HuffmanTable } from './jpegSyntax.ts';

import { nonInterleavedGrid, paddedGrids } from './jpegCoefficients.ts';
import { entropyReader, invalid, ZIGZAG } from './jpegSyntax.ts';

/** One component of a progressive scan header with the Huffman tables its SOS marker latched: a DC first scan needs only the DC table, an AC scan only the AC table, and a DC refinement neither. */
export interface ProgressiveScanComponent {
  readonly component: Component;
  /** The component's position in the frame header. */
  readonly index: number;
  readonly dc: HuffmanTable | undefined;
  readonly ac: HuffmanTable | undefined;
}

/** One scan of a progressive frame: its entropy-coded data, the parameters its SOS marker latched, and its band and bit positions (ITU-T T.81 (1992), B.2.3). */
export interface ProgressiveScan {
  readonly data: ByteView;
  readonly start: number;
  readonly end: number;
  readonly components: ReadonlyArray<ProgressiveScanComponent>;
  readonly restartInterval: number;
  /** Ss, the first zigzag position of the band. */
  readonly spectralStart: number;
  /** Se, the last zigzag position of the band. */
  readonly spectralEnd: number;
  /** Ah, the bit position of the band's previous scan, 0 for its first scan. */
  readonly high: number;
  /** Al, the point transform of this scan. */
  readonly low: number;
}

const INT16_MIN = -32_768;
const INT16_MAX = 32_767;

// A reconstructed value outside the stored range is refused rather than wrapped.
const checked = (reader: EntropyReader, value: number): number =>
  value < INT16_MIN || value > INT16_MAX ? reader.refuse('coefficient is out of range') : value;

// ITU-T T.81 (1992), G.1.2.1 and F.2.2.1: a DC first scan codes the DC difference of the point-transformed value, which is stored shifted left by Al; returns the prediction for the next block. Table F.1: the difference categories of an 8-bit frame are 0 to 11, and the scan header refuses a DC table that lists a larger one.
const dcFirst = (reader: EntropyReader, table: HuffmanTable, previous: number, coefficients: Int16Array, base: number, scale: number): number => {
  const dc = previous + reader.signed(reader.huffman(table));
  coefficients[base] = checked(reader, dc * scale);
  return dc;
};

// ITU-T T.81 (1992), G.1.2.2 and Figure G.2: run/size symbols as in F.2.2.2 with each value shifted left by Al, and EOBn symbols that end this block and the next run − 1 blocks of the band; returns the blocks of the run still to skip. Figure F.1 and Table F.2: the magnitude categories of an 8-bit frame are 1 to 10.
const acFirst = (reader: EntropyReader, table: HuffmanTable, coefficients: Int16Array, base: number, scan: ProgressiveScan): number => {
  const { spectralEnd: end } = scan;
  const scale = 2 ** scan.low;
  for (let position = scan.spectralStart; position <= end; position++) {
    const symbol = reader.huffman(table);
    const run = symbol >> 4;
    const size = symbol & 15;
    if (size === 0) {
      if (run !== 15) {
        // The EOBn extension field holds the low n bits of a run of 2ⁿ to 2ⁿ⁺¹ − 1 blocks, this one included.
        return 2 ** run + (run > 0 ? reader.bitsOf(run) : 0) - 1;
      }
      // ZRL: sixteen zeros, which may end at the band's last position.
      position += 15;
      if (position > end) {
        return reader.refuse('AC run exceeds band');
      }
      continue;
    }
    if (size > 10) {
      return reader.refuse('AC magnitude category is invalid');
    }
    position += run;
    if (position > end) {
      return reader.refuse('AC run exceeds band');
    }
    coefficients[base + (ZIGZAG[position] ?? 0)] = checked(reader, reader.signed(size) * scale);
  }
  return 0;
};

// ITU-T T.81 (1992), G.1.2.3: one correction bit for a coefficient with a nonzero history; a 1 adds the bit position Al to its magnitude unless that bit is already set.
const correct = (reader: EntropyReader, coefficients: Int16Array, offset: number, coefficient: number, bit: number): void => {
  if (reader.bit() === 1 && (coefficient & bit) === 0) {
    coefficients[offset] = checked(reader, coefficient >= 0 ? coefficient + bit : coefficient - bit);
  }
};

/**
 * ITU-T T.81 (1992), G.1.2.3: one block of an AC refinement scan, starting `pending` blocks into an EOB run; returns the blocks of the run still to skip.
 * A symbol's RRRR counts the zero-history coefficients before a newly nonzero one, whose sign bit follows the code; then the walk to it reads one correction bit for each coefficient with a nonzero history it passes. ZRL walks past sixteen zero-history coefficients. An EOBn symbol reads its run's extension and then corrects every nonzero-history coefficient from the current position to the end of the band, as each later block of the run does from its start.
 */
const acRefine = (reader: EntropyReader, table: HuffmanTable, coefficients: Int16Array, base: number, scan: ProgressiveScan, pending: number): number => {
  const { spectralEnd: end } = scan;
  const bit = 2 ** scan.low;
  let position = scan.spectralStart;
  let run = pending;
  if (run === 0) {
    for (; position <= end; position++) {
      const symbol = reader.huffman(table);
      let zeros = symbol >> 4;
      const size = symbol & 15;
      let value = 0;
      if (size !== 0) {
        // A newly nonzero coefficient is ±1 at bit position Al, so SSSS is 1.
        if (size !== 1) {
          return reader.refuse('refinement coefficient size is not 1');
        }
        value = reader.bit() === 1 ? bit : -bit;
      } else if (zeros !== 15) {
        run = 2 ** zeros + (zeros > 0 ? reader.bitsOf(zeros) : 0);
        break;
      }
      for (;;) {
        if (position > end) {
          return reader.refuse('AC run exceeds band');
        }
        const offset = base + (ZIGZAG[position] ?? 0);
        const coefficient = coefficients[offset] ?? 0;
        if (coefficient !== 0) {
          correct(reader, coefficients, offset, coefficient, bit);
        } else if (zeros === 0) {
          break;
        } else {
          zeros--;
        }
        position++;
      }
      if (value !== 0) {
        coefficients[base + (ZIGZAG[position] ?? 0)] = value;
      }
    }
  }
  if (run === 0) {
    return 0;
  }
  for (; position <= end; position++) {
    const offset = base + (ZIGZAG[position] ?? 0);
    const coefficient = coefficients[offset] ?? 0;
    if (coefficient !== 0) {
      correct(reader, coefficients, offset, coefficient, bit);
    }
  }
  return run - 1;
};

type ScanKind = 'dc-first' | 'dc-refine' | 'ac-first' | 'ac-refine';

const kindOf = (scan: ProgressiveScan): ScanKind => {
  if (scan.spectralStart === 0) {
    return scan.high === 0 ? 'dc-first' : 'dc-refine';
  }
  return scan.high === 0 ? 'ac-first' : 'ac-refine';
};

/**
 * Decodes one scan of a progressive frame into the coefficient buffers of its components, whose quantized values earlier scans have stored. A buffer with one coefficient per block receives only DC scans.
 * ITU-T T.81 (1992), G.1.1.1.1 and A.2.2–A.2.3: a DC scan may interleave components and walk the frame's MCUs. A scan of one component walks its own grid of blocks. Restart intervals count the scan's own MCUs with RSTm numbered modulo 8 from 0 (B.2.1), and reset the DC predictions (F.2.1.3.1). An EOB run is coded within its restart interval (G.1.2.2), so one still pending at a restart marker or at the end of the scan is refused.
 * With `tolerant`, bits and bytes that no block codes before a restart marker or at the scan's end are passed over. `progress` is filled in as the scan is decoded.
 */
export const decodeProgressiveScan = (
  scan: ProgressiveScan,
  frame: Frame,
  buffers: ReadonlyArray<Int16Array>,
  coefficientsPerBlock: 1 | 64,
  tolerant: boolean,
  progress: ScanProgress,
): void => {
  const grids = paddedGrids(frame);
  const reader = entropyReader(scan.data, scan.start, scan.end, tolerant);
  const kind = kindOf(scan);
  const predictors = scan.components.map(() => 0);
  const [only] = scan.components;
  const interleaved = scan.components.length > 1 || only === undefined;
  const mcuGrid = interleaved
    ? { columns: Math.ceil(frame.width / (8 * frame.maxHorizontal)), rows: Math.ceil(frame.height / (8 * frame.maxVertical)) }
    : nonInterleavedGrid(frame, only.index);
  const targets = scan.components.map(scanned => ({
    buffer: buffers[scanned.index] ?? invalid(0, 'coefficient buffer is missing'),
    stride: (grids[scanned.index] ?? invalid(0, 'block grid is missing')).columns,
    table: kind === 'dc-first' ? scanned.dc : kind === 'dc-refine' ? undefined : scanned.ac,
    across: interleaved ? scanned.component.horizontal : 1,
    down: interleaved ? scanned.component.vertical : 1,
  }));
  const bit = 2 ** scan.low;
  let run = 0;
  let decodedMcus = 0;
  for (let mcuRow = 0; mcuRow < mcuGrid.rows; mcuRow++) {
    for (let mcuColumn = 0; mcuColumn < mcuGrid.columns; mcuColumn++) {
      if (scan.restartInterval > 0 && decodedMcus > 0 && decodedMcus % scan.restartInterval === 0) {
        if (run > 0) {
          return reader.refuse('EOB run continues past a restart marker');
        }
        reader.restart((decodedMcus / scan.restartInterval - 1) % 8);
        for (let position = 0; position < predictors.length; position++) {
          predictors[position] = 0;
        }
      }
      for (let position = 0; position < targets.length; position++) {
        const target = targets[position] ?? invalid(0, 'scan component is missing');
        const { buffer, table, across, down } = target;
        for (let vertical = 0; vertical < down; vertical++) {
          for (let horizontal = 0; horizontal < across; horizontal++) {
            const base = ((mcuRow * down + vertical) * target.stride + mcuColumn * across + horizontal) * coefficientsPerBlock;
            if (kind === 'dc-refine') {
              // ITU-T T.81 (1992), G.1.2.1: the next bit of the point-transformed DC value, appended below the bits already stored.
              if (reader.bit() === 1) {
                buffer[base] = (buffer[base] ?? 0) | bit;
              }
            } else if (table === undefined) {
              return invalid(0, 'scan table is missing');
            } else if (kind === 'dc-first') {
              predictors[position] = dcFirst(reader, table, predictors[position] ?? 0, buffer, base, bit);
            } else if (run > 0) {
              run = kind === 'ac-first' ? run - 1 : acRefine(reader, table, buffer, base, scan, run);
            } else {
              run = kind === 'ac-first' ? acFirst(reader, table, buffer, base, scan) : acRefine(reader, table, buffer, base, scan, 0);
            }
          }
        }
      }
      decodedMcus++;
    }
    progress.mcuRows = mcuRow + 1;
  }
  if (run > 0) {
    return reader.refuse('EOB run continues past the end of the scan');
  }
  reader.finish();
  progress.stray = reader.stray;
};
