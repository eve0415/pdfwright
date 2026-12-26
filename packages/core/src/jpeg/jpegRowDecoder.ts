import type { ByteView } from '../object/spanView.ts';
import type { CoefficientScan, ScanProgress } from './jpegCoefficients.ts';
import type { ProgressiveScan } from './jpegProgressive.ts';
import type { BlockSize, Conversion, Plane } from './jpegRowOutput.ts';
import type { EntropyReader, Frame, ScanComponent } from './jpegSyntax.ts';

import { ParseError } from '../error/parseError.ts';
import { ResourceLimitError } from '../error/resourceLimitError.ts';
import { WorkBudget } from '../error/workBudget.ts';

import {
  allocateCoefficients,
  coefficientBytes,
  decodeSequentialScan,
  mcuGrid,
  paddedGrids,
  readSequentialAc,
  readSequentialDc,
  restartDue,
  scanBlocks,
} from './jpegCoefficients.ts';
import { createInverseDctScratch, dcSample, inverseDctInto } from './jpegInverseDct.ts';
import { decodeProgressiveScan } from './jpegProgressive.ts';
import { checkRowBytes, outputDimensions, renderRow, rowPlanes } from './jpegRowOutput.ts';
import { STEPS_MESSAGE } from './jpegSteps.ts';
import { entropyReader, invalid } from './jpegSyntax.ts';

export const coefficientsPerBlock = (blockSize: BlockSize): 1 | 64 => (blockSize === 1 ? 1 : 64);

export interface Scan {
  readonly data: ByteView;
  readonly start: number;
  readonly end: number;
  readonly frame: Frame;
  readonly components: ReadonlyArray<ScanComponent>;
  readonly restartInterval: number;
  readonly conversion: Conversion;
}

// One scan of the index `decodeJpeg` builds while it reads the headers: where its entropy-coded data lies and what its SOS marker latched.
interface SequentialEntry extends CoefficientScan {
  readonly kind: 'sequential';
  readonly restarts: number;
}

interface ProgressiveEntry extends ProgressiveScan {
  readonly kind: 'progressive';
  readonly restarts: number;
  readonly invalidSkippedOffset: number | undefined;
}

export type ScanEntry = SequentialEntry | ProgressiveEntry;

/** The first damage that reading a JPEG for its samples alone passed over, recorded as its rows are decoded. */
export interface PassedDamage {
  /** The error decodeJpeg throws for it, undefined while there is none. */
  error: ParseError | undefined;
}

interface RowLimits {
  readonly blockSize: BlockSize;
  readonly maxRowBytes: number;
  readonly maxDecodeSteps: number;
  /** What the rows pass over is recorded here, or undefined to pass over nothing. */
  readonly passed: PassedDamage | undefined;
}

const createBlockTransform = () => ({
  coefficients: new Int32Array(64),
  scratch: createInverseDctScratch(),
});

// What one call of `rows` reuses from data unit to data unit, so that two calls decode independently.
interface DecodeState {
  readonly scan: Scan;
  readonly reader: EntropyReader;
  readonly predictors: Array<number>;
  readonly planes: ReadonlyArray<Plane>;
  readonly blockSize: BlockSize;
  readonly transform: ReturnType<typeof createBlockTransform> | undefined;
}

const decodeMcu = (state: DecodeState, mcuColumn: number): void => {
  const { scan, reader, predictors, planes, blockSize, transform } = state;
  for (let position = 0; position < scan.components.length; position++) {
    const scanned = scan.components[position] ?? invalid(0, 'scan component is missing');
    const { component } = scanned;
    const plane = planes[scanned.index] ?? invalid(0, 'component plane is missing');
    for (let vertical = 0; vertical < component.vertical; vertical++) {
      for (let horizontal = 0; horizontal < component.horizontal; horizontal++) {
        const dc = readSequentialDc(reader, scanned.dc, predictors[position] ?? 0);
        predictors[position] = dc;
        const offset = (vertical * plane.width + mcuColumn * component.horizontal + horizontal) * blockSize;
        if (transform === undefined) {
          readSequentialAc(reader, scanned.ac);
          plane.samples[offset] = dcSample(dc, scanned.quantization);
        } else {
          const { coefficients, scratch } = transform;
          coefficients.fill(0);
          coefficients[0] = dc * (scanned.quantization[0] ?? 0);
          readSequentialAc(reader, scanned.ac, coefficients, 0, scanned.quantization);
          inverseDctInto(coefficients, scratch, plane.samples, offset, plane.width);
        }
      }
    }
  }
};

// What an iteration of `rows` charges before it decodes a scan: the coefficient positions of its band in each block it codes, 64 for a sequential scan, the entropy-coded bytes and the restart markers.
const scanSteps = (frame: Frame, scan: ScanEntry): number =>
  scanBlocks(frame, scan.components) * (scan.kind === 'sequential' ? 64 : scan.spectralEnd - scan.spectralStart + 1) + (scan.end - scan.start) + scan.restarts;

// Records that `stray` is the first byte that no block of a scan codes, unless something was recorded before.
const passStray = (passed: PassedDamage | undefined, stray: number | undefined): void => {
  if (passed !== undefined && stray !== undefined) {
    passed.error ??= new ParseError('invalid JPEG: its data holds bytes that none of its blocks codes', stray, 'image-invalid');
  }
};

export const rows = function* (scan: Scan, entry: ScanEntry, limits: RowLimits): Generator<Uint8Array<ArrayBuffer>> {
  const { frame } = scan;
  const { blockSize } = limits;
  checkRowBytes(frame, blockSize, limits.maxRowBytes);
  new WorkBudget(limits.maxDecodeSteps, 'max-decode-steps', STEPS_MESSAGE).charge(scanSteps(frame, entry));
  const { columns: mcuColumns, rows: mcuRows } = mcuGrid(frame);
  const { width, height } = outputDimensions(frame, blockSize);
  const mcuHeight = frame.maxVertical * blockSize;
  // Every data unit of an MCU row is written before its rows are read, so the planes are reused from one MCU row to the next.
  const planes = rowPlanes(frame, mcuColumns, blockSize);
  const state: DecodeState = {
    scan,
    reader: entropyReader(scan.data, scan.start, scan.end, limits.passed !== undefined),
    predictors: scan.components.map(() => 0),
    planes,
    blockSize,
    transform: blockSize === 8 ? createBlockTransform() : undefined,
  };
  let decodedMcus = 0;
  for (let mcuRow = 0; mcuRow < mcuRows; mcuRow++) {
    state.reader.checkInput();
    for (let mcuColumn = 0; mcuColumn < mcuColumns; mcuColumn++) {
      const restart = restartDue(scan.restartInterval, decodedMcus);
      if (restart !== undefined) {
        state.reader.restart(restart);
        state.predictors.fill(0);
      }
      decodeMcu(state, mcuColumn);
      decodedMcus++;
    }
    if (mcuRow === mcuRows - 1) {
      state.reader.finish();
      passStray(limits.passed, state.reader.stray);
    }
    for (let localY = 0; localY < mcuHeight && mcuRow * mcuHeight + localY < height; localY++) {
      yield renderRow(scan, planes, localY, width);
    }
  }
};

interface CoefficientImage extends RowLimits {
  readonly maxCoefficientBytes: number;
  readonly frame: Frame;
  readonly conversion: Conversion;
  readonly scans: ReadonlyArray<ScanEntry>;
  /** Each component's quantization table, taken when its first scan starts. */
  readonly quantization: ReadonlyArray<Uint16Array | undefined>;
  /** The error to throw once every row is yielded, for data that ends before the scans that would complete them, undefined for whole data. */
  readonly missing: ParseError | undefined;
}

export const isTruncation = (error: unknown): error is ParseError => error instanceof ParseError && error.reason === 'image-truncated';

// Decodes scans into one coefficient buffer per component, then reconstructs one MCU row of samples at a time.
export const coefficientRows = function* (image: CoefficientImage): Generator<Uint8Array<ArrayBuffer>> {
  const { frame, scans, quantization: tables, blockSize } = image;
  checkRowBytes(frame, blockSize, image.maxRowBytes);
  const grids = paddedGrids(frame);
  // Every scan and the pass that dequantizes and inverse-DCTs each block of the padded grids are charged before the buffer is allocated.
  new WorkBudget(image.maxDecodeSteps, 'max-decode-steps', STEPS_MESSAGE).charge(
    scans.reduce((sum, scan) => sum + scanSteps(frame, scan), 0) + 64 * grids.reduce((sum, grid) => sum + grid.columns * grid.rows, 0),
  );
  const stride = coefficientsPerBlock(blockSize);
  if (coefficientBytes(frame, stride) > image.maxCoefficientBytes) {
    throw new ResourceLimitError('max-coefficient-bytes', 'JPEG coefficients exceed maxCoefficientBytes');
  }
  const buffers = allocateCoefficients(frame, stride);
  const { passed } = image;
  const tolerant = passed !== undefined;
  const { columns: mcuColumns, rows: mcuRows } = mcuGrid(frame);
  let cut = image.missing;
  // The frame's MCU rows in which each component's blocks all have a DC coefficient. A tolerant reading ends at the first scan cut short, since a later scan is coded against the coefficients it lacks, and yields the rows whose blocks all have one, coarser where only AC coefficients or refinements are missing.
  const codedRows = frame.components.map(() => 0);
  for (const scan of scans) {
    const progress: ScanProgress = { mcuRows: 0, stray: undefined };
    let ended = false;
    try {
      if (scan.kind === 'sequential') {
        decodeSequentialScan(scan, frame, buffers, stride, tolerant, progress);
      } else if (blockSize === 8 || scan.spectralStart === 0) {
        decodeProgressiveScan(scan, frame, buffers, stride, tolerant, progress);
      } else if (scan.invalidSkippedOffset !== undefined) {
        return invalid(scan.invalidSkippedOffset, 'invalid byte stuffing or restart marker in AC scan');
      }
    } catch (error: unknown) {
      if (!tolerant || !isTruncation(error)) {
        throw error;
      }
      cut = error;
      ended = true;
    }
    passStray(passed, progress.stray);
    if (scan.kind === 'sequential' || (scan.spectralStart === 0 && scan.high === 0)) {
      for (const { index, component } of scan.components) {
        // ITU-T T.81 (1992), A.2.2 and A.2.3: a row of a non-interleaved scan's MCUs is one row of blocks, and one of an interleaved scan's is the frame's.
        codedRows[index] = ended ? Math.floor(progress.mcuRows / (scan.components.length === 1 ? component.vertical : 1)) : mcuRows;
      }
    }
    if (ended) {
      break;
    }
  }
  if (passed !== undefined && cut !== undefined) {
    passed.error = cut;
  }
  const drawnRows = Math.min(...codedRows);
  const { width, height } = outputDimensions(frame, blockSize);
  const mcuHeight = frame.maxVertical * blockSize;
  const planes = rowPlanes(frame, mcuColumns, blockSize);
  const transform = blockSize === 8 ? createBlockTransform() : undefined;
  for (let mcuRow = 0; mcuRow < drawnRows; mcuRow++) {
    for (const [index, component] of frame.components.entries()) {
      const buffer = buffers[index] ?? invalid(0, 'coefficient buffer is missing');
      const table = tables[index] ?? invalid(0, 'quantization table is missing');
      const plane = planes[index] ?? invalid(0, 'component plane is missing');
      const columns = grids[index]?.columns ?? 0;
      for (let vertical = 0; vertical < component.vertical; vertical++) {
        const blockRow = mcuRow * component.vertical + vertical;
        for (let column = 0; column < columns; column++) {
          const base = (blockRow * columns + column) * stride;
          const offset = (vertical * plane.width + column) * blockSize;
          if (transform === undefined) {
            plane.samples[offset] = dcSample(buffer[base] ?? 0, table);
          } else {
            const { coefficients, scratch } = transform;
            // ITU-T T.81 (1992), A.3.4: dequantization multiplies each coefficient by its quantization value.
            for (let natural = 0; natural < 64; natural++) {
              coefficients[natural] = (buffer[base + natural] ?? 0) * (table[natural] ?? 0);
            }
            inverseDctInto(coefficients, scratch, plane.samples, offset, plane.width);
          }
        }
      }
    }
    for (let localY = 0; localY < mcuHeight && mcuRow * mcuHeight + localY < height; localY++) {
      yield renderRow(image, planes, localY, width);
    }
  }
  if (cut !== undefined) {
    throw cut;
  }
};
