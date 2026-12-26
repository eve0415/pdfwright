import type { ByteView } from '../object/spanView.ts';
import type { MemoryStreamBytes } from '../object/streamBytes.ts';
import type { CoefficientScan, ScanProgress } from './jpegCoefficients.ts';
import type { ExifOrientation, IccChunks } from './jpegMetadata.ts';
import type { ProgressiveScan, ProgressiveScanComponent } from './jpegProgressive.ts';
import type { Component, EntropyReader, Frame, HuffmanTable, ScanComponent, SegmentBounds } from './jpegSyntax.ts';

import { borrowBytes } from '../bytes/fixedBytes.ts';
import { isUint8Array } from '../bytes/isUint8Array.ts';
import { allocateBytes } from '../error/allocation.ts';
import { InvalidArgumentError } from '../error/invalidArgumentError.ts';
import { ParseError } from '../error/parseError.ts';
import { ResourceLimitError } from '../error/resourceLimitError.ts';
import { UnsupportedFeatureError } from '../error/unsupportedFeatureError.ts';
import { WorkBudget } from '../error/workBudget.ts';
import { byteAt, byteView, SpanView } from '../object/spanView.ts';
import { retainStreamBytes } from '../object/streamBytes.ts';

import {
  allocateCoefficients,
  coefficientBytes,
  decodeSequentialScan,
  paddedGrids,
  readSequentialAc,
  readSequentialDc,
  scanBlocks,
} from './jpegCoefficients.ts';
import { assembleIccProfile, isExifSegment, isIccSegment, readExifOrientation, readIccChunk } from './jpegMetadata.ts';
import { decodeProgressiveScan } from './jpegProgressive.ts';
import { buildHuffmanTable, byte, entropyReader, invalid, segment, word, ZIGZAG } from './jpegSyntax.ts';

/** A JPEG whose headers have been read; its samples are decoded when `rows` is iterated. */
export interface DecodedJpeg {
  /** Encoded byte length through the first EOI marker, excluding any trailing bytes. */
  readonly byteLength: number;
  /** Whether a DNL segment is present (ITU-T T.81 (1992), B.2.5). */
  readonly hasDnl: boolean;
  /** Width in pixels at the requested scale. */
  readonly width: number;
  /** Height in pixels at the requested scale. */
  readonly height: number;
  /** Encoded frame width in pixels at every scale. */
  readonly frameWidth: number;
  /** Frame height in pixels at every scale, resolved from DNL when present. */
  readonly frameHeight: number;
  /** The original Y value from the SOF segment, including 0, before any DNL resolution (ITU-T T.81 (1992), B.2.2 and B.2.5). */
  readonly sofHeight: number;
  /** Original SOF component descriptors in frame order (ITU-T T.81 (1992), B.2.2), including unnormalized sampling factors for grey frames; these do not select the colour transform. */
  readonly frameComponents: ReadonlyArray<{
    /** Component identifier Ci. */
    readonly id: number;
    /** Horizontal sampling factor Hi, from 1 to 4. */
    readonly horizontal: number;
    /** Vertical sampling factor Vi, from 1 to 4. */
    readonly vertical: number;
    /** Quantization table destination selector Tqi, from 0 to 3. */
    readonly quantizationTable: number;
  }>;
  /** The effective output scale. */
  readonly scale: JpegScale;
  /** Samples per pixel in each row `rows` yields: 1 for grey, 3 for RGB, 4 for CMYK. */
  readonly components: 1 | 3 | 4;
  /** The colour space of the samples `rows` yields: under a nonzero colour transform, three-component YCbCr is converted to RGB and four-component YCCK to CMYK. */
  readonly colorSpace: 'gray' | 'rgb' | 'cmyk';
  /** The transform flag of an Adobe APP14 segment, or undefined when the file has none. */
  readonly adobeColorTransform: number | undefined;
  /** The major version byte of the first JFIF APP0 segment (JFIF 1.02) that holds all 14 bytes of fixed fields and has a major version other than 1, counting segments between scans, or undefined when there is none; JFIF 1.02 is major version 1. */
  readonly unexpectedJfifMajorVersion: number | undefined;
  /**
   * True when the image has four components and an Adobe APP14 segment, the files in which Adobe applications store CMYK inverted, a sample of 0 meaning full ink and 255 none. The segment carries no polarity of its own, so this is the convention's hint rather than a fact the file proves. False for grey and three-component images, and for four components without the segment.
   * The samples are never inverted: under transform 0 they are as stored, and from YCCK, C, M and Y are 255 minus the YCbCr-to-RGB result while K is as stored. libjpeg does not invert them either, and documents the convention as Photoshop's. A PDF processor renders DCTDecode DeviceCMYK samples as decoded and inverts them only through the image's Decode array, so a caller that keeps such an image as DCT and trusts the hint gives it `Decode [1 0 1 0 1 0 1 0]`.
   */
  readonly invertedCmyk: boolean;
  /** The ICC profile reassembled from APP2 `ICC_PROFILE` segments (ICC.1:2022, Annex B.4), or undefined when the file has none. It is returned as bytes and not parsed; `parseIccProfile` reads it. */
  readonly iccProfile: Uint8Array<ArrayBuffer> | undefined;
  /** The Orientation value (1 to 8) of the first APP1 Exif segment's primary image directory, or undefined when there is none or it cannot be read. The samples are not rotated. */
  readonly orientation: ExifOrientation | undefined;
  /** True for a progressive frame (SOF2, ITU-T T.81 (1992), Annex G), false for a sequential one (SOF0 or SOF1). */
  readonly progressive: boolean;
  /** The number of scans in the frame (ITU-T T.81 (1992), B.2.3). */
  readonly scans: number;
  /** The bytes of quantized coefficients each started iteration of `rows` allocates, 0 when the frame is sequential and its single scan is decoded one MCU row at a time without storing coefficients. */
  readonly coefficientBytes: number;
  /** Decodes the image from the start on each call and yields one row of interleaved 8-bit samples at a time, top row first; damaged codes in decoded scans throw ParseError during iteration. A progressive frame, or a sequential frame coded in several scans, uses a buffer of `coefficientBytes` before the first row is yielded. */
  readonly rows: () => Generator<Uint8Array<ArrayBuffer>>;
}

/** Output scale, limits and the PDF colour transform default for `decodeJpeg`. */
export interface DecodeJpegOptions {
  /**
   * Output scale, `'full'` by default. `'eighth'` returns ⌈frameWidth / 8⌉ × ⌈frameHeight / 8⌉ samples per component using only the DC terms.
   * A successful eighth-scale decode does not show that the JPEG is valid. A file that decodes at eighth scale may be refused at full scale.
   * In progressive AC scans, only full scale checks Huffman codes and magnitude bits, run lengths and bands, refinement sizes and coefficient ranges, EOB runs crossing a restart or scan boundary, missing or misplaced restarts, padding before restarts or at scan end, and entropy data that ends too early or has bytes after the final block.
   */
  readonly scale?: JpegScale;
  /** Largest output width × height × components accepted, 16 MiB by default; a larger image throws ResourceLimitError before any sample is decoded. It also bounds the ICC profile reassembled from APP2 segments, on its own, which throws ResourceLimitError before it is allocated. */
  readonly maxDecodedBytes?: number;
  /** Maximum storage for one MCU row, 4 MiB by default; a wider image throws ResourceLimitError before any sample is decoded. */
  readonly maxRowBytes?: number;
  /** Largest coefficient buffer, 32 MiB by default: a progressive frame or a sequential frame coded in several scans stores 128 bytes per block of every component's grid padded to whole MCUs, or 2 bytes at eighth scale. A larger buffer throws ResourceLimitError when row decoding starts, before the buffer is allocated; header-only reading does not apply this limit. The limit applies to each started iteration of `rows`, so two iterations alive at once hold two buffers; the colour converters iterate an image several times, each iteration finishing before the next starts. */
  readonly maxCoefficientBytes?: number;
  /** Most scans read, 500 by default; the next SOS marker throws ResourceLimitError while the headers are read. */
  readonly maxScans?: number;
  /**
   * Most work steps in one reading of the headers by `decodeJpeg` and in each iteration of `rows`, each counted on its own; past it, ResourceLimitError is thrown. Both scales charge the same steps.
   * Reading the headers counts 1 per marker segment, 1 per fill byte before a marker, 64 per quantization table, 16 plus its value count per Huffman table, and each scan's entropy-coded bytes, and refuses as soon as the count passes the limit. An iteration of `rows` counts, before it allocates or decodes anything, the coefficient positions of each scan's band in every block the scan codes (64 for a sequential scan) plus the scan's entropy-coded bytes and restart markers, and for a frame decoded through coefficients 64 per block of the padded grids it dequantizes.
   * The default is 16 steps per coefficient of the frame (64 per block of every component's grid padded to whole MCUs) for a sequential frame and 96 for a progressive one, plus 65,536, and 65,536 until the frame header has been read. For a frame of height 0, the first scan temporarily uses the largest height allowed by `maxDecodedBytes` and by the 65535-line format limit; DNL then rechecks all charged steps against the resolved frame. Non-entropy header steps keep the 65,536 base limit until DNL. Under the default, the header steps other than entropy-coded bytes also count on their own against the sequential default, so a progressive frame's larger default goes only to entropy-coded data. A sequential frame takes 1 step per coefficient in one scan and 2 in several, plus its entropy-coded bytes. A progressive frame visits each coefficient in at most 14 scans, a first scan and 13 refinements, so its coefficients take at most 15 steps each, and its entropy-coded bytes and restart markers grow with its scans times the blocks each codes: 500 scans restarted after every block, each block coding a 16-bit code in stuffed bytes, take about 66 steps per coefficient, and the longest such data without fill bytes at most about 74.
   */
  readonly maxDecodeSteps?: number;
  /** PDF DCTDecode ColorTransform when APP14 does not provide one; defaults to 1 for three components and 0 for one or four. 1 converts three-component YCbCr to RGB and four-component YCCK to CMYK, and is ignored for one component (ISO 32000-1:2008, 7.4.8, Table 13). Invalid caller values throw InvalidArgumentError; invalid PDF /ColorTransform values throw ParseError during transcoding. */
  readonly colorTransform?: 0 | 1;
}

type Conversion = 'none' | 'ycbcr' | 'ycck';
/** The scale a JPEG is decoded at: every sample, or one sample for each 8 by 8 block. */
export type JpegScale = 'full' | 'eighth';

/** Picks the scale of a JPEG from its frame components' sampling factors, once its frame header is read. */
export type JpegScaleChooser = (components: ReadonlyArray<{ readonly horizontal: number; readonly vertical: number }>) => JpegScale;
type BlockSize = 1 | 8;

const coefficientsPerBlock = (blockSize: BlockSize): 1 | 64 => (blockSize === 1 ? 1 : 64);

const outputDimensions = (frame: Frame, blockSize: BlockSize) => ({
  width: Math.ceil((frame.width * blockSize) / 8),
  height: Math.ceil((frame.height * blockSize) / 8),
});

interface Scan {
  readonly data: ByteView;
  readonly start: number;
  readonly end: number;
  readonly frame: Frame;
  readonly components: ReadonlyArray<ScanComponent>;
  readonly restartInterval: number;
  readonly conversion: Conversion;
}

interface MarkerLocation {
  readonly marker: number;
  readonly next: number;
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

type ScanEntry = SequentialEntry | ProgressiveEntry;

// A Huffman table as a DHT segment defines it, checked but built into its decoding form only when a scan selects it, so that tables no scan uses cost no more than reading them.
interface HuffmanDefinition {
  readonly data: ByteView;
  /** The offset of the 16 code-length counts; the values follow them. */
  readonly start: number;
  readonly symbolCount: number;
  /** Whether the code-length counts assign more codes of some length than the codes of that length can hold. */
  readonly oversubscribed: boolean;
  /** Whether the table assigns the code of all 1 bits of some length, which ITU-T T.81 (1992), C.2 reserves. */
  readonly allOnes: boolean;
  /** The largest value the table lists. */
  readonly largestValue: number;
  table: HuffmanTable | undefined;
}

interface JpegFrame extends Frame {
  readonly sofHeight: number;
  readonly frameComponents: DecodedJpeg['frameComponents'];
}

interface ParserState {
  readonly quantization: Array<Uint16Array | undefined>;
  /** How many times each quantization table destination has been given values other than those it held. */
  readonly quantizationChanges: Array<number>;
  readonly dc: Array<HuffmanDefinition | undefined>;
  readonly ac: Array<HuffmanDefinition | undefined>;
  frame: JpegFrame | undefined;
  hasDnl: boolean;
  /** Whether the frame header is SOF2. */
  progressive: boolean;
  /** Each frame component's quantization table, taken when its first scan starts. */
  readonly latched: Array<Uint16Array | undefined>;
  /** The changes its quantization table destination had seen when each frame component's first scan started. */
  readonly latchedChanges: Array<number>;
  /** For a progressive frame, the Al of the last scan that coded each component's coefficient at each zigzag position, 64 per component, or −1 before any scan has coded it. */
  approximation: Int8Array;
  restartInterval: number;
  adobeColorTransform: number | undefined;
  /** Whether a JFIF APP0 segment has been read. */
  jfif: boolean;
  unexpectedJfifMajorVersion: number | undefined;
  readonly iccChunks: IccChunks;
  orientation: ExifOrientation | undefined;
  exifRead: boolean;
  iccProfile: Uint8Array<ArrayBuffer> | undefined;
  readonly scans: Array<ScanEntry>;
  /** Whether each frame component has been in a scan. */
  readonly scanned: Array<boolean>;
  /** Whether a marker segment has been read since the last scan's entropy-coded data. */
  segmentAfterScan: boolean;
  /** Whether the data ended inside a scan's entropy-coded data, which ends the image there. */
  endedAtData: boolean;
  steps: WorkBudget;
  /** The steps of marker segments, fill bytes and tables, every step but the entropy-coded bytes, which `steps` also counts. */
  segmentSteps: WorkBudget;
}

/** The budgets reading the headers charges: entropy-coded bytes to `steps` alone, and every other step to both. */
interface HeaderBudgets {
  readonly steps: WorkBudget;
  readonly segmentSteps: WorkBudget;
}

const chargeSegments = (budgets: HeaderBudgets, count: number): void => {
  budgets.segmentSteps.charge(count);
  budgets.steps.charge(count);
};

interface Limits {
  /** Set when the frame header is read where a chooser picks the scale; nothing before the frame header reads it. */
  blockSize: BlockSize;
  readonly maxRowBytes: number;
  readonly maxDecodedBytes: number;
  // The output samples accepted: maxDecodedBytes for decodeJpeg, whose caller may hold them all; unbounded for decodeJpegRows without that option, whose caller holds one row at a time.
  readonly maxSampleBytes: number;
  readonly maxCoefficientBytes: number;
  readonly maxScans: number;
  readonly maxDecodeSteps: number | undefined;
  /** Whether the file is read for its samples alone, as decodeJpegRows describes, so that what does not change them is not refused. */
  readonly tolerant: boolean;
}

// Fixed constants and evaluation order make IDCT rounding repeatable across runtimes.
const COSINE = [
  [1, 0.98078528040323043, 0.92387953251128674, 0.83146961230254524, Math.SQRT1_2, 0.55557023301960229, 0.38268343236508984, 0.19509032201612833],
  [1, 0.83146961230254524, 0.38268343236508984, -0.19509032201612819, -Math.SQRT1_2, -0.98078528040323043, -0.92387953251128685, -0.55557023301960218],
  [1, 0.55557023301960229, -0.38268343236508973, -0.98078528040323043, -Math.SQRT1_2, 0.1950903220161283, 0.92387953251128652, 0.83146961230254546],
  [1, 0.19509032201612833, -0.92387953251128674, -0.55557023301960218, Math.SQRT1_2, 0.83146961230254546, -0.38268343236508989, -0.98078528040323065],
];

const unsupported = (reason: 'jpeg-12-bit' | 'jpeg-arithmetic' | 'jpeg-color-transform' | 'jpeg-components' | 'jpeg-lossless' | 'jpeg-process'): never => {
  throw new UnsupportedFeatureError(`JPEG feature is unsupported: ${reason}`, reason);
};

// ITU-T T.81 (1992), B.1.1.2: any marker may be preceded by fill bytes X'FF', each charged as one step, and refused as soon as they pass the steps left.
const markerAt = (data: ByteView, position: number, budgets: HeaderBudgets): MarkerLocation => {
  if (byte(data, position) !== 0xff) {
    return invalid(position, 'expected marker');
  }
  const room = Math.min(budgets.steps.remaining, budgets.segmentSteps.remaining);
  let next = position + 1;
  while (byte(data, next) === 0xff) {
    next++;
    if (next - position - 1 > room) {
      chargeSegments(budgets, next - position - 1);
    }
  }
  chargeSegments(budgets, next - position - 1);
  const marker = byte(data, next);
  if (marker === 0) {
    return invalid(next, 'unexpected stuffed byte outside scan');
  }
  return { marker, next: next + 1 };
};

const frameComponent = (data: ByteView, position: number): Component => {
  const id = byte(data, position);
  const factors = byte(data, position + 1);
  const horizontal = Math.floor(factors / 16);
  const vertical = factors % 16;
  const quantization = byte(data, position + 2);
  // ITU-T T.81 (1992), B.2.2: Hi and Vi are 1 to 4 and Tqi is 0 to 3.
  if (horizontal < 1 || horizontal > 4 || vertical < 1 || vertical > 4 || quantization > 3) {
    return invalid(position, 'frame component parameters are invalid');
  }
  return { id, horizontal, vertical, quantization };
};

// ITU-T T.81 (1992), B.2.2 and Table B.2 define SOF component identifiers, precision and sampling factors.
const frameHeader = (data: ByteView, bounds: SegmentBounds): JpegFrame => {
  const { start, end } = bounds;
  if (end - start < 6) {
    return invalid(start, 'frame header is short');
  }
  const precision = byte(data, start);
  if (precision !== 8) {
    return unsupported('jpeg-12-bit');
  }
  const height = word(data, start + 1);
  const width = word(data, start + 3);
  const count = byte(data, start + 5);
  // ITU-T T.81 (1992), B.2.2: Nf is at least 1.
  if (count === 0) {
    return invalid(start + 5, 'frame has no components');
  }
  if (count !== 1 && count !== 3 && count !== 4) {
    return unsupported('jpeg-components');
  }
  if (width === 0 || end - start !== 6 + count * 3) {
    return invalid(start, 'frame geometry is invalid');
  }
  const components: Array<Component> = [];
  for (let index = 0; index < count; index++) {
    const position = start + 6 + index * 3;
    const component = frameComponent(data, position);
    if (components.some(item => item.id === component.id)) {
      return invalid(position, 'duplicate component identifier');
    }
    components.push(component);
  }
  const frameComponents = components.map(({ id, horizontal, vertical, quantization }) => ({ id, horizontal, vertical, quantizationTable: quantization }));
  const [only] = components;
  if (count === 1 && only !== undefined) {
    // ITU-T T.81 (1992), A.2.2: a scan of one component is non-interleaved, one data unit per MCU in raster order, and A.1.1 makes a lone component the frame's own size whatever its factors.
    return { width, height, sofHeight: height, frameComponents, components: [{ ...only, horizontal: 1, vertical: 1 }], maxHorizontal: 1, maxVertical: 1 };
  }
  const maxHorizontal = Math.max(...components.map(component => component.horizontal));
  const maxVertical = Math.max(...components.map(component => component.vertical));
  return { width, height, sofHeight: height, frameComponents, components, maxHorizontal, maxVertical };
};

// ITU-T T.81 (1992), B.2.4.1 and Figure B.6 specify DQT element precision and zigzag ordering.
const quantizationTables = (
  data: ByteView,
  bounds: SegmentBounds,
  state: HeaderBudgets & { readonly quantization: Array<Uint16Array | undefined>; readonly quantizationChanges: Array<number> },
): void => {
  const { quantization: tables, quantizationChanges: changes } = state;
  const { start, end } = bounds;
  let position = start;
  while (position < end) {
    const selector = byte(data, position++);
    const precision = Math.floor(selector / 16);
    const destination = selector % 16;
    if (precision > 1 || destination > 3) {
      return invalid(position - 1, 'quantization table selector is invalid');
    }
    const size = precision === 0 ? 1 : 2;
    chargeSegments(state, 64);
    if (position + 64 * size > end) {
      return invalid(position, 'quantization table is short');
    }
    const table = new Uint16Array(64);
    for (let index = 0; index < 64; index++) {
      const value = precision === 0 ? byte(data, position++) : word(data, position);
      if (precision === 1) {
        position += 2;
      }
      if (value === 0) {
        return invalid(position, 'zero quantization value');
      }
      table[ZIGZAG[index] ?? 0] = value;
    }
    const previous = tables[destination];
    if (previous !== undefined && previous.some((value, index) => value !== table[index])) {
      changes[destination] = (changes[destination] ?? 0) + 1;
    }
    tables[destination] = table;
  }
};

// ITU-T T.81 (1992), B.2.4.2 and Figure B.7 define the 16 code-length counts and their values; the selector and the value count are checked here, whether or not a scan selects the table, and the code lengths when a scan selects it, which builds it.
const huffmanTables = (
  data: ByteView,
  bounds: SegmentBounds,
  tables: HeaderBudgets & { readonly dc: Array<HuffmanDefinition | undefined>; readonly ac: Array<HuffmanDefinition | undefined> },
): void => {
  const { start, end } = bounds;
  let position = start;
  while (position < end) {
    const selector = byte(data, position++);
    const tableClass = Math.floor(selector / 16);
    const destination = selector % 16;
    if (tableClass > 1 || destination > 3 || position + 16 > end) {
      return invalid(position - 1, 'Huffman table selector is invalid');
    }
    const countsStart = position;
    let symbolCount = 0;
    let code = 0;
    let oversubscribed = false;
    let allOnes = false;
    for (let length = 1; length <= 16; length++) {
      const count = byteAt(data, countsStart + length - 1) ?? 0;
      oversubscribed ||= code + count > 1 << length;
      // ITU-T T.81 (1992), C.2: the code of all 1 bits of each length is reserved as a prefix for longer codes, so the last code of a length is below it.
      allOnes ||= count > 0 && code + count === 1 << length;
      code = (code + count) * 2;
      symbolCount += count;
    }
    position += 16;
    chargeSegments(tables, 16 + symbolCount);
    // ITU-T T.81 (1992), B.2.4.2 and Table B.5 make each value Vi,j one byte and set no limit on how many a table lists, so a table of more than 256 values must repeat one. libjpeg, whose tables hold 256 values, refuses such a table wherever it is defined, and qpdf, MuPDF and djpeg fail on it, so it is refused here.
    if (position + symbolCount > end || symbolCount === 0 || symbolCount > 256) {
      return invalid(position, 'Huffman values are invalid');
    }
    let largestValue = 0;
    for (let index = position; index < position + symbolCount; index++) {
      largestValue = Math.max(largestValue, byteAt(data, index) ?? 0);
    }
    position += symbolCount;
    const definition = { data, start: countsStart, symbolCount, oversubscribed, allOnes, largestValue, table: undefined };
    if (tableClass === 0) {
      tables.dc[destination] = definition;
    } else {
      tables.ac[destination] = definition;
    }
  }
};

// ITU-T T.81 (1992), C.2: the codes are generated from the code lengths in order, so lengths that oversubscribe the tree give no code table; a table that assigns the code of all 1 bits is refused too. Both are refused where a scan selects the table, as libjpeg does, which checks the code lengths when it builds a table for a scan and so decodes a file whose oversubscribed table no scan selects.
const huffmanTable = (definition: HuffmanDefinition | undefined): HuffmanTable | undefined => {
  if (definition === undefined || definition.table !== undefined) {
    return definition?.table;
  }
  const { data, start, symbolCount } = definition;
  if (definition.oversubscribed) {
    return invalid(start, 'Huffman code lengths oversubscribe the tree');
  }
  if (definition.allOnes) {
    return invalid(start, 'Huffman code of all 1 bits');
  }
  definition.table = buildHuffmanTable(data, start, symbolCount);
  return definition.table;
};

// ITU-T T.81 (1992), F.1.2.1.1 and Table F.1: 8-bit samples code DC differences in categories 0 to 11, and G.1.2.1: a progressive DC first scan codes them the same way. Categories 12 to 15 belong to 12-bit samples (F.1.5.1, Table F.6), which frameHeader refuses, so a DC table listing one is refused where a scan selects it.
const LARGEST_DC_CATEGORY = 11;

const dcHuffmanTable = (definition: HuffmanDefinition | undefined): HuffmanTable | undefined => {
  if (definition !== undefined && definition.largestValue > LARGEST_DC_CATEGORY) {
    return invalid(definition.start, 'Huffman DC table lists a category above 11');
  }
  return huffmanTable(definition);
};

interface ScanSelector {
  readonly component: Component;
  readonly index: number;
  /** Td × 16 + Ta. */
  readonly selector: number;
  readonly position: number;
}

// ITU-T T.81 (1992), B.2.3 and Table B.3: Ns is 1 to 4, Ls is 6 + 2 × Ns, and each scan component is a frame component, once, in the frame header's order.
const scanSelectors = (data: ByteView, bounds: SegmentBounds, frame: Frame): Array<ScanSelector> => {
  const { start, end } = bounds;
  const count = byte(data, start);
  if (count < 1 || count > 4 || end - start !== 1 + count * 2 + 3) {
    return invalid(start, 'scan header length is invalid');
  }
  const selectors: Array<ScanSelector> = [];
  for (let index = 0; index < count; index++) {
    const position = start + 1 + index * 2;
    const id = byte(data, position);
    const frameIndex = frame.components.findIndex(item => item.id === id);
    const component = frame.components[frameIndex];
    if (component === undefined || frameIndex <= (selectors.at(-1)?.index ?? -1)) {
      return invalid(position, 'scan component is invalid');
    }
    selectors.push({ component, index: frameIndex, selector: byte(data, position + 1), position });
  }
  // ITU-T T.81 (1992), B.2.3: an interleaved scan's MCU holds at most 10 data units of the scan's components; a non-interleaved scan has no such bound.
  if (count > 1 && selectors.reduce((sum, selected) => sum + selected.component.horizontal * selected.component.vertical, 0) > 10) {
    return invalid(start, 'interleaved MCU exceeds 10 data units');
  }
  return selectors;
};

const scanHeader = (data: ByteView, bounds: SegmentBounds, state: ParserState, frame: Frame): Array<ScanComponent> => {
  const { end } = bounds;
  const { quantization, dc, ac, scanned } = state;
  const components = scanSelectors(data, bounds, frame).map(({ component, index, selector, position }): ScanComponent => {
    // ITU-T T.81 (1992), 3.1.116 and 4.10: a sequential process codes each component completely within a single scan.
    if (scanned[index] === true) {
      return invalid(position, 'component is coded in an earlier scan');
    }
    // ITU-T T.81 (1992), B.2.3 and B.2.4: a scan uses the Huffman tables installed when its SOS marker is read, and B.2.2: a component uses the quantization table installed when its scan starts.
    const dcTable = dcHuffmanTable(dc[Math.floor(selector / 16)]);
    const acTable = huffmanTable(ac[selector % 16]);
    const quantizationTable = quantization[component.quantization];
    if (dcTable === undefined || acTable === undefined || quantizationTable === undefined) {
      return invalid(position, 'scan table is missing');
    }
    return { component, index, dc: dcTable, ac: acTable, quantization: quantizationTable };
  });
  // ITU-T T.81 (1992), B.2.3 and Table B.3: a sequential scan has Ss 0, Se 63 and Ah, Al 0.
  if (byte(data, end - 3) !== 0 || byte(data, end - 2) !== 63 || byte(data, end - 1) !== 0) {
    return invalid(end - 3, 'sequential scan parameters are invalid');
  }
  return components;
};

interface ProgressiveHeader {
  readonly components: Array<ProgressiveScanComponent>;
  readonly spectralStart: number;
  readonly spectralEnd: number;
  readonly high: number;
  readonly low: number;
}

/**
 * Reads a progressive scan header and checks it against the scans before it, recording the bit position it leaves each coefficient at.
 * ITU-T T.81 (1992), Table B.3: Ss is 0 to 63, Se is Ss to 63 and 0 when Ss is 0, Ah and Al are 0 to 13, and Td and Ta are 0 to 3. G.1.1.1.1: only DC scans interleave components, and a component's first DC scan precedes its AC scans. G.1.1.1.2: a band's first scan has Ah 0, and each later scan has Ah equal to the Al before it and improves the precision by one bit. B.2.4: the quantization table is not altered between progressive scans of a component.
 */
const progressiveHeader = (data: ByteView, bounds: SegmentBounds, state: ParserState, frame: Frame): ProgressiveHeader => {
  const { end } = bounds;
  const selectors = scanSelectors(data, bounds, frame);
  const spectralStart = byte(data, end - 3);
  const spectralEnd = byte(data, end - 2);
  const high = byte(data, end - 1) >> 4;
  const low = byte(data, end - 1) & 15;
  const dc = spectralStart === 0;
  if (spectralEnd > 63 || spectralEnd < spectralStart || (dc && spectralEnd !== 0) || high > 13 || low > 13 || (high !== 0 && low !== high - 1)) {
    return invalid(end - 3, 'progressive scan parameters are invalid');
  }
  if (!dc && selectors.length > 1) {
    return invalid(end - 3, 'AC scan interleaves components');
  }
  const { approximation, latched, latchedChanges, quantization, quantizationChanges } = state;
  const components = selectors.map(({ component, index, selector, position }): ProgressiveScanComponent => {
    const dcSelector = selector >> 4;
    const acSelector = selector & 15;
    const dcTable = dc && high === 0 ? dcHuffmanTable(state.dc[dcSelector]) : undefined;
    const acTable = dc ? undefined : huffmanTable(state.ac[acSelector]);
    if (dcSelector > 3 || acSelector > 3 || (dc && high === 0 && dcTable === undefined) || (!dc && acTable === undefined)) {
      return invalid(position, 'scan table is missing');
    }
    const table = quantization[component.quantization];
    const changes = quantizationChanges[component.quantization] ?? 0;
    if (latched[index] === undefined) {
      if (table === undefined) {
        return invalid(position, 'scan table is missing');
      }
      latched[index] = table;
      latchedChanges[index] = changes;
    } else if (latchedChanges[index] !== changes) {
      return invalid(position, 'quantization table changed between scans of a component');
    }
    const base = index * 64;
    if (!dc && approximation[base] === -1) {
      return invalid(position, 'AC scan precedes the first DC scan of its component');
    }
    for (let zigzag = spectralStart; zigzag <= spectralEnd; zigzag++) {
      if ((approximation[base + zigzag] ?? -1) !== (high === 0 ? -1 : high)) {
        return invalid(
          position,
          high === 0 ? 'coefficient is coded in an earlier first scan' : 'refinement does not follow the previous scan of its coefficient',
        );
      }
      approximation[base + zigzag] = low;
    }
    return { component, index, dc: dcTable, ac: acTable };
  });
  return { components, spectralStart, spectralEnd, high, low };
};

interface ScanExtent {
  /** The offset of the marker that ends the entropy-coded data, or of the end of the data when `marker` is undefined. */
  readonly end: number;
  /** The marker that ends the entropy-coded data, undefined when the data ends first. */
  readonly marker: number | undefined;
  /** The offset of the last 0xFF before that marker's code, past the fill bytes that precede it, or `end` when `marker` is undefined. */
  readonly markerStart: number;
  readonly restarts: number;
  readonly invalidSkippedOffset: number | undefined;
}

// The walk stops one byte past the steps left, so entropy-coded data longer than the budget is refused without being read to its end.
// With `endsAtData`, data that ends inside the entropy-coded data, or on a 0xFF byte whose marker code is missing, ends the scan there instead of being refused.
const scanEnd = (data: ByteView, start: number, steps: WorkBudget, restartInterval: number, endsAtData: boolean, maxSkippedRestarts?: number): ScanExtent => {
  const stop = Math.min(data.length, start + (steps.limit - steps.used) + 1);
  // ITU-T T.81 (1992), B.1.1.2, B.1.1.5 and B.2.1: FF00 is entropy data, RSTm separates intervals and may follow fill bytes, and any other marker ends the scan.
  let restarts = 0;
  let invalidSkippedOffset: number | undefined;
  const spans = SpanView.is(data) ? data : undefined;
  const bytes = SpanView.is(data) ? undefined : data;
  // A restart after every MCU leaves short runs between markers. A byte loop avoids a native search call for every run.
  const dense = restartInterval === 1;
  const search = bytes !== undefined && !dense && stop < bytes.length ? bytes.subarray(0, stop) : bytes;
  let denseSpan: Uint8Array | undefined;
  let spanStart = 0;
  let spanEnd = 0;
  for (let position = start; position < stop;) {
    if (spans !== undefined && dense) {
      for (;;) {
        if (denseSpan === undefined || position >= spanEnd) {
          const { bytes: span, start: base } = spans.containing(position);
          denseSpan = span;
          spanStart = base;
          spanEnd = base + span.length;
        }
        const end = Math.min(spanEnd, stop);
        let offset = position - spanStart;
        const length = end - spanStart;
        while (offset < length && denseSpan[offset] !== 0xff) {
          offset++;
        }
        position = spanStart + offset;
        if (position < end || position === stop) {
          break;
        }
      }
    } else if (search === undefined) {
      position = spans?.indexOf(0xff, position, stop) ?? -1;
    } else if (dense) {
      while (position < stop && search[position] !== 0xff) {
        position++;
      }
    } else {
      position = search.indexOf(0xff, position);
    }
    if (position < 0 || position === stop) {
      break;
    }
    let markerPosition = position + 1;
    let marker = bytes !== undefined ? bytes[markerPosition] : markerPosition < spanEnd ? denseSpan?.[markerPosition - spanStart] : spans?.at(markerPosition);
    if (marker === 0xff && markerPosition < stop) {
      markerPosition++;
      if (bytes !== undefined) {
        while (markerPosition < stop && bytes[markerPosition] === 0xff) {
          markerPosition++;
        }
        marker = bytes[markerPosition];
      } else {
        // Keep the offset local to the span, as the search above does: V8's Maglev miscompiled a loop that advanced an absolute position and indexed the span by its difference from the span start.
        while (markerPosition < stop) {
          if (denseSpan !== undefined && markerPosition < spanEnd) {
            let offset = markerPosition - spanStart;
            const length = Math.min(spanEnd, stop) - spanStart;
            while (offset < length && denseSpan[offset] === 0xff) {
              offset++;
            }
            markerPosition = spanStart + offset;
            if (offset < length) {
              marker = denseSpan[offset];
              break;
            }
          } else {
            marker = spans?.at(markerPosition);
            if (marker !== 0xff) {
              break;
            }
            markerPosition++;
          }
        }
        if (markerPosition === stop) {
          marker = markerPosition < spanEnd ? denseSpan?.[markerPosition - spanStart] : spans?.at(markerPosition);
        }
      }
    }
    // Fill bytes that run to the stop are more than the steps left; a marker code at the stop is read, since it is not entropy-coded data.
    if (markerPosition === stop && stop < data.length && byteAt(data, markerPosition) === 0xff) {
      break;
    }
    if (endsAtData && markerPosition >= data.length) {
      return { end: position, marker: undefined, markerStart: position, restarts, invalidSkippedOffset };
    }
    marker ??= byte(data, markerPosition);
    if (marker === 0 || (marker >= 0xd0 && marker <= 0xd7)) {
      if (maxSkippedRestarts !== undefined && invalidSkippedOffset === undefined) {
        // ITU-T T.81 (1992), B.2.1: restart markers are numbered modulo eight beginning with RST0.
        const invalidMarker = marker === 0 ? markerPosition !== position + 1 : restarts >= maxSkippedRestarts || marker !== 0xd0 + (restarts % 8);
        if (invalidMarker) {
          invalidSkippedOffset = position;
        }
      }
      restarts += marker === 0 ? 0 : 1;
      position = markerPosition + 1;
      continue;
    }
    return { end: position, marker, markerStart: markerPosition - 1, restarts, invalidSkippedOffset };
  }
  // The bytes walked are charged first, so data past the steps left is refused as work rather than reported as truncated; data that ends within them ends the scan when `endsAtData`, and its bytes are charged as a scan's are.
  if (endsAtData && stop === data.length) {
    return { end: stop, marker: undefined, markerStart: stop, restarts, invalidSkippedOffset };
  }
  steps.charge(stop - start);
  return invalid(data.length, 'missing end of image', 'image-truncated');
};

const cosine = (position: number, frequency: number): number => {
  const value = COSINE[position < 4 ? position : 7 - position]?.[frequency] ?? 0;
  return position < 4 || frequency % 2 === 0 ? value : -value;
};

// The basis value of sample `position` for coefficient `frequency`, at index position * 8 + frequency.
const BASIS = Float64Array.from({ length: 64 }, (_, index) => cosine(Math.floor(index / 8), index % 8));

const clamp = (value: number): number => Math.max(0, Math.min(255, Math.round(value)));

// ITU-T T.81 (1992), A.3.3, F.2.1.4 and F.2.1.5: dequantize the DC term, whose IDCT weight is 1/8 everywhere, then level-shift and clamp the result.
const dcSample = (dc: number, quantization: Uint16Array): number => clamp(128 + (dc * (quantization[0] ?? 0)) / 8);

/** Working storage `inverseDctInto` needs: eight rows of the first pass, then the sums of the second. */
export const createInverseDctScratch = (): Float64Array => new Float64Array(128);

// ITU-T T.81 (1992), A.3.3 and F.2.1.5: inverse-DCT one dequantized 8-by-8 data unit and add the 8-bit level shift, writing sample (x, y) to destination[offset + y * stride + x].
// Each sum adds its terms in the order of increasing frequency, and a term whose coefficient is zero is left out: it is ±0, which changes no sum that starts at +0, so the samples are those of the full 8-term sums.
export const inverseDctInto = (coefficients: Int32Array, scratch: Float64Array, destination: Uint8Array, offset: number, stride: number): void => {
  let acOnly = true;
  for (let index = 1; index < 64 && acOnly; index++) {
    acOnly = (coefficients[index] ?? 0) === 0;
  }
  if (acOnly) {
    // Only S00 is nonzero, so every first-pass sum is S00 / √2 × 1 and every second-pass sum √2⁻¹ times that, the same value at every position.
    const level = clamp(128 + (Math.SQRT1_2 * (Math.SQRT1_2 * (coefficients[0] ?? 0))) / 4);
    for (let y = 0; y < 8; y++) {
      destination.fill(level, offset + y * stride, offset + y * stride + 8);
    }
    return;
  }
  scratch.fill(0);
  for (let row = 0; row < 8; row++) {
    const base = row * 8;
    let populated = false;
    for (let frequency = 0; frequency < 8; frequency++) {
      const coefficient = coefficients[base + frequency] ?? 0;
      if (coefficient === 0) {
        continue;
      }
      populated = true;
      const weighted = frequency === 0 ? Math.SQRT1_2 * coefficient : coefficient;
      for (let x = 0; x < 8; x++) {
        scratch[base + x] = (scratch[base + x] ?? 0) + weighted * (BASIS[x * 8 + frequency] ?? 0);
      }
    }
    if (populated) {
      // Row 0 is the second pass's frequency 0 and carries its 1/√2 scale; the other rows have a scale of 1.
      if (row === 0) {
        for (let x = 0; x < 8; x++) {
          scratch[x] = Math.SQRT1_2 * (scratch[x] ?? 0);
        }
      }
      for (let y = 0; y < 8; y++) {
        for (let x = 0; x < 8; x++) {
          scratch[64 + y * 8 + x] = (scratch[64 + y * 8 + x] ?? 0) + (scratch[base + x] ?? 0) * (BASIS[y * 8 + row] ?? 0);
        }
      }
    }
  }
  for (let y = 0; y < 8; y++) {
    const target = offset + y * stride;
    for (let x = 0; x < 8; x++) {
      destination[target + x] = clamp(128 + (scratch[64 + y * 8 + x] ?? 0) / 4);
    }
  }
};

/** Inverse-DCTs one dequantized data unit of 64 coefficients in natural order into 64 samples in raster order. */
export const inverseDct = (coefficients: Int32Array): Uint8Array => {
  const output = new Uint8Array(64);
  inverseDctInto(coefficients, createInverseDctScratch(), output, 0, 8);
  return output;
};

interface Plane {
  readonly width: number;
  readonly samples: Uint8Array;
}

// The working storage `rows` holds for one MCU row: every component's data units across the frame, then one output row of interleaved samples.
const rowBytes = (frame: Frame, blockSize: BlockSize): number => {
  const mcuColumns = Math.ceil(frame.width / (8 * frame.maxHorizontal));
  const units = frame.components.reduce((sum, component) => sum + component.horizontal * component.vertical, 0);
  return mcuColumns * blockSize * blockSize * units + outputDimensions(frame, blockSize).width * frame.components.length;
};

const rowPlanes = (frame: Frame, mcuColumns: number, blockSize: BlockSize): Array<Plane> =>
  frame.components.map(component => {
    const width = mcuColumns * component.horizontal * blockSize;
    return { width, samples: allocateBytes(width * component.vertical * blockSize, "an MCU row of a JPEG component's samples") };
  });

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

// Upsampling replicates: output pixel (x, y) of an MCU row takes component sample (⌊x × Hi / Hmax⌋, ⌊y × Vi / Vmax⌋), the nearest-neighbour rule libjpeg applies with fancy upsampling off.
const upsample = (frame: Frame, planes: ReadonlyArray<Plane>, localY: number, output: Uint8Array): void => {
  const count = frame.components.length;
  const width = output.length / count;
  const { maxHorizontal, maxVertical } = frame;
  for (const [index, component] of frame.components.entries()) {
    const plane = planes[index] ?? invalid(0, 'component plane is missing');
    const { samples } = plane;
    const start = Math.floor((localY * component.vertical) / maxVertical) * plane.width;
    if (component.horizontal === maxHorizontal) {
      for (let x = 0, target = index; x < width; x++, target += count) {
        output[target] = samples[start + x] ?? 0;
      }
    } else {
      const { horizontal } = component;
      for (let x = 0, target = index; x < width; x++, target += count) {
        output[target] = samples[start + Math.floor((x * horizontal) / maxHorizontal)] ?? 0;
      }
    }
  }
};

// ITU-T T.871 (2011), 7: R = Y + 1.402 (Cr − 128), G = Y − 0.344136 (Cb − 128) − 0.714136 (Cr − 128), B = Y + 1.772 (Cb − 128).
const convertYcbcr = (output: Uint8Array, stride: number): void => {
  for (let offset = 0; offset < output.length; offset += stride) {
    const y = output[offset] ?? 0;
    const cb = (output[offset + 1] ?? 128) - 128;
    const cr = (output[offset + 2] ?? 128) - 128;
    output[offset] = clamp(y + 1.402 * cr);
    output[offset + 1] = clamp(y - 0.344136 * cb - 0.714136 * cr);
    output[offset + 2] = clamp(y + 1.772 * cb);
  }
};

// Adobe Technical Note #5116 and ISO 32000-1:2008, 7.4.8, Table 13: YCCK holds the YCbCr form of the complements of C, M and Y, so each is 255 minus the converted value; K is stored untransformed.
const convertYcck = (output: Uint8Array): void => {
  convertYcbcr(output, 4);
  for (let offset = 0; offset < output.length; offset += 4) {
    output[offset] = 255 - (output[offset] ?? 0);
    output[offset + 1] = 255 - (output[offset + 1] ?? 0);
    output[offset + 2] = 255 - (output[offset + 2] ?? 0);
  }
};

const renderRow = (
  scan: { readonly frame: Frame; readonly conversion: Conversion },
  planes: ReadonlyArray<Plane>,
  localY: number,
  width: number,
): Uint8Array<ArrayBuffer> => {
  const { frame } = scan;
  const output = allocateBytes(width * frame.components.length, 'a row of JPEG samples');
  upsample(frame, planes, localY, output);
  if (scan.conversion === 'ycbcr') {
    convertYcbcr(output, 3);
  } else if (scan.conversion === 'ycck') {
    convertYcck(output);
  }
  return output;
};

// DQT, DHT, DRI, COM and SOS; APPn is checked by range.
const BETWEEN_SCANS: ReadonlySet<number> = new Set([0xdb, 0xc4, 0xdd, 0xfe, 0xda]);

const STEPS_MESSAGE = 'JPEG decoding exceeds maxDecodeSteps';

const decodeSteps = (limit: number, used: number): WorkBudget => {
  const steps = new WorkBudget(limit, 'max-decode-steps', STEPS_MESSAGE);
  steps.charge(used);
  return steps;
};

// The steps reading the headers may take before the frame header is read, and the steps every default limit adds to the frame's own.
const BASE_DECODE_STEPS = 65_536;

// The default maxDecodeSteps: steps per coefficient of the padded component grids, and the base. A sequential frame needs 2 per coefficient and its entropy-coded bytes. A progressive frame visits each coefficient at most 14 times and dequantizes it once, 15 steps; its entropy-coded bytes and restart markers grow with scans × blocks, and in 500 scans of one coefficient each, restarted after every block, a block takes at most 11 steps in a first scan (its position, a 16-bit code and up to 11 magnitude bits in seven stuffed bytes, the restart marker and the restart) and 9 in a refinement, so 64 first scans and 436 refinements take about 74 per coefficient with dequantization.
const defaultDecodeSteps = (frame: Frame, progressive: boolean): number =>
  (progressive ? 96 : 16) * 64 * paddedGrids(frame).reduce((sum, grid) => sum + grid.columns * grid.rows, 0) + BASE_DECODE_STEPS;

// What an iteration of `rows` charges before it decodes a scan: the coefficient positions of its band in each block it codes, 64 for a sequential scan, the entropy-coded bytes and the restart markers.
const scanSteps = (frame: Frame, scan: ScanEntry): number =>
  scanBlocks(frame, scan.components) * (scan.kind === 'sequential' ? 64 : scan.spectralEnd - scan.spectralStart + 1) + (scan.end - scan.start) + scan.restarts;

const checkRowBytes = (frame: Frame, blockSize: BlockSize, maxRowBytes: number): void => {
  if (rowBytes(frame, blockSize) > maxRowBytes) {
    throw new ResourceLimitError('max-row-bytes', 'JPEG MCU row exceeds maxRowBytes');
  }
};

interface RowLimits {
  readonly blockSize: BlockSize;
  readonly maxRowBytes: number;
  readonly maxDecodeSteps: number;
  /** What the rows pass over is recorded here, or undefined to pass over nothing. */
  readonly passed: PassedDamage | undefined;
}

// Records that `stray` is the first byte that no block of a scan codes, unless something was recorded before.
const passStray = (passed: PassedDamage | undefined, stray: number | undefined): void => {
  if (passed !== undefined && stray !== undefined) {
    passed.error ??= new ParseError('invalid JPEG: its data holds bytes that none of its blocks codes', stray, 'image-invalid');
  }
};

const rows = function* (scan: Scan, entry: ScanEntry, limits: RowLimits): Generator<Uint8Array<ArrayBuffer>> {
  const { frame } = scan;
  const { blockSize } = limits;
  checkRowBytes(frame, blockSize, limits.maxRowBytes);
  new WorkBudget(limits.maxDecodeSteps, 'max-decode-steps', STEPS_MESSAGE).charge(scanSteps(frame, entry));
  const mcuColumns = Math.ceil(frame.width / (8 * frame.maxHorizontal));
  const mcuRows = Math.ceil(frame.height / (8 * frame.maxVertical));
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
      if (scan.restartInterval > 0 && decodedMcus > 0 && decodedMcus % scan.restartInterval === 0) {
        state.reader.restart((decodedMcus / scan.restartInterval - 1) % 8);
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

const isTruncation = (error: unknown): error is ParseError => error instanceof ParseError && error.reason === 'image-truncated';

// Decodes scans into one coefficient buffer per component, then reconstructs one MCU row of samples at a time.
const coefficientRows = function* (image: CoefficientImage): Generator<Uint8Array<ArrayBuffer>> {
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
  const mcuColumns = Math.ceil(frame.width / (8 * frame.maxHorizontal));
  const mcuRows = Math.ceil(frame.height / (8 * frame.maxVertical));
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

const parseHeaderSegment = (input: {
  readonly state: ParserState;
  readonly data: ByteView;
  readonly marker: number;
  readonly bounds: SegmentBounds;
  readonly tolerant: boolean;
}): void => {
  const { state, data, marker, bounds, tolerant } = input;
  // JFIF 1.02: an APP0 segment whose identifier is "JFIF\0" gives the version's major and minor bytes after it, within 14 bytes of fixed fields; libjpeg reads the version from every such segment, between scans too.
  const jfif = [74, 70, 73, 70, 0];
  if (marker === 0xe0 && bounds.end - bounds.start >= 14 && jfif.every((value, index) => byteAt(data, bounds.start + index) === value)) {
    state.jfif = true;
    const major = byte(data, bounds.start + 5);
    if (major !== 1) {
      state.unexpectedJfifMajorVersion ??= major;
    }
  }
  if (marker === 0xc0 || marker === 0xc1 || marker === 0xc2) {
    if (state.frame !== undefined) {
      invalid(bounds.start, 'multiple frames');
    }
    state.frame = frameHeader(data, bounds);
    state.progressive = marker === 0xc2;
    state.approximation = new Int8Array(state.frame.components.length * 64).fill(-1);
  } else if (marker === 0xdb) {
    quantizationTables(data, bounds, state);
  } else if (marker === 0xc4) {
    huffmanTables(data, bounds, state);
  } else if (marker === 0xdd) {
    if (bounds.end - bounds.start !== 2) {
      invalid(bounds.start, 'restart interval length is invalid');
    }
    state.restartInterval = word(data, bounds.start);
  } else if (marker >= 0xe0 && marker <= 0xef && state.scans.length > 0) {
    // The colour transform, ICC profile and orientation are those the headers before the first scan give; an application segment between scans is skipped.
  } else if (marker === 0xee) {
    const adobe = [65, 100, 111, 98, 101];
    if (bounds.end - bounds.start >= 12 && adobe.every((value, index) => byteAt(data, bounds.start + index) === value)) {
      // Adobe Technical Note #5116: the transform flag is 0, 1 or 2. A later APP14 segment replaces an earlier one's flag, as in libjpeg, so an unknown flag is refused where it is read.
      state.adobeColorTransform = byte(data, bounds.start + 11);
      if (state.adobeColorTransform > 2) {
        unsupported('jpeg-color-transform');
      }
    }
  } else if (marker === 0xe2 && isIccSegment(data, bounds)) {
    // A caller that reads the samples alone is given no profile, so its segments are not read.
    if (!tolerant) {
      readIccChunk(data, bounds, state.iccChunks);
    }
  } else if (marker === 0xe1 && !state.exifRead && isExifSegment(data, bounds)) {
    state.exifRead = true;
    state.orientation = readExifOrientation(data, bounds);
  } else if (!(marker >= 0xe0 && marker <= 0xef) && marker !== 0xfe) {
    invalid(bounds.start, 'unsupported marker');
  }
};

const checkFrameBytes = (frame: Frame, limits: Limits): void => {
  checkRowBytes(frame, limits.blockSize, limits.maxRowBytes);
  const { width, height } = outputDimensions(frame, limits.blockSize);
  if (width * height * frame.components.length > limits.maxSampleBytes) {
    throw new ResourceLimitError('max-decoded-bytes', 'JPEG decoded samples exceed maxDecodedBytes');
  }
};

// Until DNL gives the height, bound the entropy walk by the largest frame the byte limits could accept, without allocating samples or coefficients.
const heightLimit = (frame: Frame, limits: Limits): number => {
  const { width } = outputDimensions(frame, limits.blockSize);
  const sampleHeight = Math.floor(limits.maxSampleBytes / (width * frame.components.length)) * (8 / limits.blockSize);
  // ITU-T T.81 (1992), B.2.5, Table B.10: NL is at most 65535.
  return Math.min(65_535, sampleHeight);
};

const defineNumberOfLines = (input: {
  readonly state: ParserState;
  readonly data: ByteView;
  readonly end: number;
  readonly markerStart: number;
  readonly frame: JpegFrame;
  readonly limits: Limits;
}): number => {
  const { state, data, end, markerStart, frame, limits } = input;
  // ITU-T T.81 (1992), B.2.1 and B.2.5: DNL immediately follows the first scan, defines or redefines Y, and has Ld = 4 and NL from 1 to 65535.
  if (state.scans.length !== 0) {
    return invalid(end, 'define number of lines segment follows a later scan');
  }
  chargeSegments(state, markerStart - end);
  const marker = markerAt(data, markerStart, state);
  const bounds = segment(data, marker.next);
  chargeSegments(state, 1);
  if (bounds.end - bounds.start !== 2 || word(data, bounds.start) === 0) {
    return invalid(bounds.start, 'define number of lines segment is invalid');
  }
  const resolved = { ...frame, height: word(data, bounds.start) };
  checkFrameBytes(resolved, limits);
  state.frame = resolved;
  state.hasDnl = true;
  if (limits.maxDecodeSteps === undefined) {
    state.steps = decodeSteps(defaultDecodeSteps(resolved, state.progressive), state.steps.used);
    state.segmentSteps = decodeSteps(defaultDecodeSteps(resolved, false), state.segmentSteps.used);
  }
  return bounds.end;
};

// Indexes one scan and checks the frame's limits before reading entropy data, or when DNL resolves a height of zero.
const indexScan = (input: { readonly state: ParserState; readonly data: ByteView; readonly bounds: SegmentBounds; readonly limits: Limits }): number => {
  const { state, data, bounds, limits } = input;
  const { frame } = state;
  if (frame === undefined) {
    return invalid(bounds.start, 'scan has no frame');
  }
  const count = frame.components.length;
  const first = state.scans.length === 0;
  // Adobe Technical Note #5116: an APP14 transform flag of 2 is YCCK, whose K needs a fourth component.
  if (first && state.adobeColorTransform === 2 && count !== 4) {
    return unsupported('jpeg-color-transform');
  }
  const progressive = state.progressive ? progressiveHeader(data, bounds, state, frame) : undefined;
  const sequential = progressive === undefined ? scanHeader(data, bounds, state, frame) : undefined;
  const components = progressive?.components ?? sequential ?? [];
  const { blockSize } = limits;
  if (first) {
    checkFrameBytes(frame, limits);
    if (frame.height === 0 && limits.maxDecodeSteps === undefined) {
      state.steps = decodeSteps(defaultDecodeSteps({ ...frame, height: heightLimit(frame, limits) }, state.progressive), state.steps.used);
    }
  }
  const start = bounds.end;
  const restartInterval = state.restartInterval;
  let maxSkippedRestarts: number | undefined;
  // The bytes of an AC scan that an eighth scale skips change nothing it draws, so a tolerant reading does not check them.
  if (blockSize === 1 && progressive !== undefined && progressive.spectralStart > 0 && !limits.tolerant) {
    maxSkippedRestarts = restartInterval === 0 ? 0 : Math.floor((scanBlocks(frame, components) - 1) / restartInterval);
  }
  const { end, marker, markerStart, restarts, invalidSkippedOffset } = scanEnd(data, start, state.steps, restartInterval, limits.tolerant, maxSkippedRestarts);
  state.steps.charge(end - start);
  // ITU-T T.81 (1992), B.1.1.2: the marker that ends the scan is read from the last of the fill bytes before it, which scanEnd has walked, so that a source read in pages is not read again from the first; they are charged where markerAt would charge them.
  let next = markerStart;
  if (marker === undefined) {
    // ITU-T T.81 (1992), B.2.5: a frame of height 0 needs the DNL segment after this scan before its first row.
    if (frame.height === 0) {
      return invalid(data.length, 'missing end of image', 'image-truncated');
    }
    state.endedAtData = true;
  } else if (marker === 0xdc) {
    next = defineNumberOfLines({ state, data, end, markerStart, frame, limits });
  } else if (frame.height === 0) {
    // ITU-T T.81 (1992), B.2.2 and B.2.5: DNL is mandatory when Y = 0.
    return invalid(end, 'frame of height 0 has no define number of lines segment');
  }
  if (first) {
    state.iccProfile = assembleIccProfile(state.iccChunks, bounds.start, limits.maxDecodedBytes);
  }
  if (progressive !== undefined) {
    state.scans.push({ kind: 'progressive', data, start, end, restartInterval, restarts, invalidSkippedOffset, ...progressive });
  } else if (sequential !== undefined) {
    for (const scanned of sequential) {
      state.scanned[scanned.index] = true;
      state.latched[scanned.index] = scanned.quantization;
    }
    state.scans.push({ kind: 'sequential', data, start, end, components: sequential, restartInterval, restarts });
  }
  if (marker !== 0xdc) {
    chargeSegments(state, markerStart - end);
  }
  state.segmentAfterScan = false;
  return next;
};

/** Whether a frame's component identifiers are the letters R, G and B, which readers built on libjpeg take as RGB samples and ISO 32000-1:2008, 7.4.8, Table 13 gives no meaning. */
export const labelledRgb = (components: ReadonlyArray<{ readonly id: number }>): boolean =>
  components.length === 3 && components.every(({ id }, index) => id === [82, 71, 66][index]);

const conversionOf = (count: number, transform: number): Conversion => (transform === 0 || count === 1 ? 'none' : count === 3 ? 'ycbcr' : 'ycck');

// Completes the image at its EOI marker.
// What decodeJpegRows gives beside each decoded image.
const bands = new WeakMap<DecodedJpeg, Omit<RowByRowJpeg, 'jpeg'>>();

const finishImage = (input: {
  readonly state: ParserState;
  readonly data: ByteView;
  readonly position: number;
  readonly limits: Limits;
  readonly scale: JpegScale;
  readonly colorTransform: 0 | 1 | undefined;
}): DecodedJpeg => {
  const { state, data, position, limits, scale, colorTransform } = input;
  const { frame, adobeColorTransform, scans } = state;
  const [first] = scans;
  if (frame === undefined || first === undefined) {
    return invalid(position, 'end of image precedes scan');
  }
  // ITU-T T.81 (1992), B.2.4 and Figure B.2: table and miscellaneous segments precede a scan, so one before EOI has no scan to apply to.
  if (state.segmentAfterScan && !limits.tolerant) {
    return invalid(position, 'marker segment after the last scan');
  }
  // ITU-T T.81 (1992), 3.1.116 and 4.10: every component of a sequential frame is coded in a scan; G.1.1.1.1: every component of a progressive frame has a first DC scan, and the scans that would code its AC coefficients or refine any of them may be absent.
  if (state.progressive ? frame.components.some((_, index) => state.approximation[index * 64] === -1) : state.scanned.some(scanned => !scanned)) {
    return state.endedAtData ? invalid(position, 'missing end of image', 'image-truncated') : invalid(position, 'component has no scan');
  }
  const count = frame.components.length;
  // ISO 32000-1:2008, 7.4.8, Table 13: an Adobe marker overrides DecodeParms ColorTransform, whose absent default is 1 for three components and 0 otherwise; a nonzero transform turns three components from YCbCr to RGB and four from YCCK to CMYK.
  const conversion = conversionOf(count, adobeColorTransform ?? colorTransform ?? (count === 3 ? 1 : 0));
  const color =
    count === 4
      ? ({ components: 4, colorSpace: 'cmyk' } as const)
      : count === 3
        ? ({ components: 3, colorSpace: 'rgb' } as const)
        : ({ components: 1, colorSpace: 'gray' } as const);
  const maxDecodeSteps = limits.maxDecodeSteps ?? defaultDecodeSteps(frame, state.progressive);
  // libjpeg reads three components as YCbCr under a JFIF segment, by the transform of an Adobe one, and with neither as RGB when they are labelled R, G and B.
  const ambiguousTransform = adobeColorTransform === undefined && colorTransform === undefined && !state.jfif && labelledRgb(frame.components);
  const { blockSize } = limits;
  const passed: PassedDamage = { error: undefined };
  // ITU-T T.81 (1992), G.1.1.1.2: the scans of a progressive frame are complete when each coefficient's last scan has Al 0, so data that ends after them lacks nothing; an eighth scale reads the DC coefficients alone.
  const complete = !state.progressive || state.approximation.every((low, index) => low === 0 || (blockSize === 1 && index % 64 !== 0));
  const image = {
    frame,
    conversion,
    scans,
    quantization: state.latched,
    blockSize,
    maxRowBytes: limits.maxRowBytes,
    maxDecodeSteps,
    maxCoefficientBytes: limits.maxCoefficientBytes,
    passed: limits.tolerant ? passed : undefined,
    missing: state.endedAtData && !complete ? new ParseError('invalid JPEG: missing end of image', position, 'image-truncated') : undefined,
  };
  const header = {
    byteLength: position,
    hasDnl: state.hasDnl,
    ...outputDimensions(frame, blockSize),
    frameWidth: frame.width,
    frameHeight: frame.height,
    sofHeight: frame.sofHeight,
    frameComponents: frame.frameComponents,
    scale,
    ...color,
    adobeColorTransform,
    unexpectedJfifMajorVersion: state.unexpectedJfifMajorVersion,
    invertedCmyk: count === 4 && adobeColorTransform !== undefined,
    iccProfile: state.iccProfile,
    orientation: state.orientation,
    progressive: state.progressive,
    scans: scans.length,
  };
  const rowSource = function* (read: () => Generator<Uint8Array<ArrayBuffer>>): Generator<Uint8Array<ArrayBuffer>> {
    if (SpanView.is(data)) {
      data.checkSpans();
    }
    yield* read();
  };
  // A sequential frame in one scan is decoded one MCU row at a time without storing coefficients.
  let decoded: DecodedJpeg;
  if (first.kind === 'sequential' && scans.length === 1) {
    const scan: Scan = { data, start: first.start, end: first.end, frame, components: first.components, restartInterval: first.restartInterval, conversion };
    decoded = { ...header, coefficientBytes: 0, rows: SpanView.is(data) ? () => rowSource(() => rows(scan, first, image)) : () => rows(scan, first, image) };
  } else {
    decoded = {
      ...header,
      coefficientBytes: coefficientBytes(frame, coefficientsPerBlock(blockSize)),
      rows: SpanView.is(data) ? () => rowSource(() => coefficientRows(image)) : () => coefficientRows(image),
    };
  }
  bands.set(decoded, { bandBytes: rowBytes(frame, blockSize), bandRows: frame.maxVertical * blockSize, passed, ambiguousTransform });
  return decoded;
};

const checkFrameMarker = (marker: number): void => {
  if (marker === 0xcc || (marker >= 0xc9 && marker <= 0xcf)) {
    unsupported('jpeg-arithmetic');
  }
  if (marker === 0xc3 || marker === 0xc7) {
    unsupported('jpeg-lossless');
  }
  // ITU-T T.81 (1992), Table B.1: SOF5 and SOF6 are the differential sequential and progressive processes of hierarchical mode.
  if (marker === 0xc5 || marker === 0xc6 || marker === 0xc8 || marker === 0xf7) {
    unsupported('jpeg-process');
  }
};

const positiveInteger = (value: number | undefined, fallback: number, name: string): number => {
  const resolved = value ?? fallback;
  if (!Number.isSafeInteger(resolved) || resolved < 1) {
    throw new InvalidArgumentError(`${name} must be a positive integer`);
  }
  return resolved;
};

// The encoded bytes a caller passes, as the reader the decoder reads them through.
const inputView = (input: MemoryStreamBytes): ByteView => {
  if (isUint8Array(input)) {
    // Reading the SOI of a detached contiguous input has always reported a truncated JPEG.
    byte(input, 0);
    return borrowBytes(input);
  }
  return byteView(retainStreamBytes(input));
};

// decodeJpeg and decodeJpegRows: `tolerant` reads the file for its samples alone and lifts the default bound on the output samples, which a caller holding one row at a time does not hold; `scaleOf`, when given, picks the scale in place of `options.scale` once the frame header is read.
const decodeWith = (data: ByteView, options: DecodeJpegOptions, tolerant: boolean, scaleOf?: JpegScaleChooser): DecodedJpeg => {
  if (byte(data, 0) !== 0xff || byte(data, 1) !== 0xd8) {
    return invalid(0, 'missing start of image');
  }
  const requestedScale: unknown = options.scale;
  if (requestedScale !== undefined && requestedScale !== 'full' && requestedScale !== 'eighth') {
    throw new InvalidArgumentError('JPEG scale must be full or eighth');
  }
  let scale: JpegScale = requestedScale ?? 'full';
  // Null takes the default, as it does for the other limits.
  const requestedSteps = options.maxDecodeSteps ?? undefined;
  // The options are validated in the order the limits list them, so that an invalid maxRowBytes is named before an invalid maxDecodedBytes.
  const maxRowBytes = positiveInteger(options.maxRowBytes, 4 * 1024 * 1024, 'maxRowBytes');
  const maxDecodedBytes = positiveInteger(options.maxDecodedBytes, 16 * 1024 * 1024, 'maxDecodedBytes');
  const limits: Limits = {
    blockSize: scale === 'eighth' ? 1 : 8,
    maxRowBytes,
    maxDecodedBytes,
    maxSampleBytes: tolerant && (options.maxDecodedBytes ?? undefined) === undefined ? Number.MAX_SAFE_INTEGER : maxDecodedBytes,
    maxCoefficientBytes: positiveInteger(options.maxCoefficientBytes, 32 * 1024 * 1024, 'maxCoefficientBytes'),
    maxScans: positiveInteger(options.maxScans, 500, 'maxScans'),
    maxDecodeSteps: requestedSteps === undefined ? undefined : positiveInteger(requestedSteps, 0, 'maxDecodeSteps'),
    tolerant,
  };
  const requestedTransform: unknown = options.colorTransform;
  if (requestedTransform !== undefined && requestedTransform !== 0 && requestedTransform !== 1) {
    throw new InvalidArgumentError('JPEG colorTransform must be 0 or 1');
  }
  const state: ParserState = {
    quantization: [],
    quantizationChanges: [],
    dc: [],
    ac: [],
    frame: undefined,
    hasDnl: false,
    progressive: false,
    latched: [],
    latchedChanges: [],
    approximation: new Int8Array(0),
    restartInterval: 0,
    adobeColorTransform: undefined,
    jfif: false,
    unexpectedJfifMajorVersion: undefined,
    iccChunks: { count: 0, chunks: new Map() },
    orientation: undefined,
    exifRead: false,
    iccProfile: undefined,
    scans: [],
    scanned: [],
    segmentAfterScan: false,
    endedAtData: false,
    steps: decodeSteps(limits.maxDecodeSteps ?? BASE_DECODE_STEPS, 0),
    segmentSteps: decodeSteps(limits.maxDecodeSteps ?? BASE_DECODE_STEPS, 0),
  };
  if (SpanView.is(data)) {
    data.checkCurrentSpan();
  }
  const finish = (position: number): DecodedJpeg => finishImage({ state, data, position, limits, scale, colorTransform: requestedTransform });
  const read = (): DecodedJpeg => {
    let position = 2;
    for (;;) {
      const current = markerAt(data, position, state);
      position = current.next;
      if (current.marker === 0xd9) {
        return finish(position);
      }
      if (current.marker >= 0xd0 && current.marker <= 0xd7) {
        return invalid(position, 'restart marker outside scan');
      }
      // ITU-T T.81 (1992), B.2.1 and Figure B.2: after a scan come tables and miscellaneous segments (B.2.4) before the next scan, or EOI.
      if (state.scans.length > 0 && !BETWEEN_SCANS.has(current.marker) && !(current.marker >= 0xe0 && current.marker <= 0xef)) {
        return invalid(position, 'unexpected marker after entropy data');
      }
      checkFrameMarker(current.marker);
      if (current.marker === 0xda && state.scans.length === limits.maxScans) {
        throw new ResourceLimitError('max-scans', 'JPEG scans exceed maxScans');
      }
      const bounds = segment(data, position);
      position = bounds.end;
      chargeSegments(state, 1);
      if (current.marker === 0xda) {
        position = indexScan({ state, data, bounds, limits });
        if (state.endedAtData) {
          return finish(data.length);
        }
        continue;
      }
      const before = state.frame;
      parseHeaderSegment({ state, data, marker: current.marker, bounds, tolerant });
      state.segmentAfterScan = state.scans.length > 0;
      if (before === undefined && state.frame !== undefined) {
        if (scaleOf !== undefined) {
          scale = scaleOf(state.frame.components);
          limits.blockSize = scale === 'eighth' ? 1 : 8;
        }
        state.scanned.push(...state.frame.components.map(() => false));
        if (limits.maxDecodeSteps === undefined) {
          // The default limit depends on the frame, so the steps taken so far are carried into budgets of the frame's own limits. Steps other than entropy-coded bytes take at most a sequential frame's default whatever the process, since only a progressive frame's entropy-coded data grows with its scans.
          state.steps = decodeSteps(defaultDecodeSteps(state.frame, state.progressive), state.steps.used);
          state.segmentSteps = decodeSteps(defaultDecodeSteps(state.frame, false), state.segmentSteps.used);
        }
      }
    }
  };
  try {
    return read();
  } catch (error: unknown) {
    // Data that ends inside a marker segment after a scan ends the image there, as data that ends inside a scan does.
    if (tolerant && state.scans.length > 0 && !state.endedAtData && isTruncation(error)) {
      state.endedAtData = true;
      return finish(data.length);
    }
    throw error;
  }
};

/**
 * Reads a baseline, extended sequential or progressive 8-bit Huffman JPEG (ITU-T T.81 (1992), B.2, Annex F and Annex G), grey, three-component or four-component, with any sampling factors from 1 to 4, its components coded in one scan or in several, and returns its headers with a row decoder.
 * Encoded bytes can be held by one array or by ordered spans. Both borrow their buffers, including shared and resizable memory, at their current length. Keep the arrays intact and their buffers attached while the decoder is in use; a later read that reaches a detached buffer or one shrunk below its retained range throws InvalidArgumentError with reason `detached-input`.
 * A sequential frame in one scan is decoded one MCU row at a time; a sequential frame in several scans, interleaved or not, and a progressive frame are decoded through a buffer of their quantized coefficients, each scan with the Huffman tables and restart interval in effect at its SOS marker, and each component with the quantization table in effect when its first scan starts.
 * At eighth scale each block gives one sample from its DC coefficient. Sequential scans still decode their AC symbols, and progressive AC scans are walked for markers and byte stuffing without decoding their Huffman codes or coefficients.
 * A DNL segment immediately after the first scan supplies the frame height and is required when SOF gives height 0 (T.81, B.2.5). DNL can change a nonzero SOF height only if the SOF height also passes every applicable limit. Before reading DNL, `decodeJpeg` checks byte limits against the nonzero SOF height and uses that height to set the default step budget for the first scan. The height is resolved and byte limits checked before returning. The row iterator checks the encoded MCU row count against the resolved height.
 * A progressive frame's scans follow T.81's progression: a component's first DC scan before its AC scans, one first scan for each coefficient, and each refinement one bit below the scan before it; AC scans and refinements may be absent, so a file of DC scans alone is decoded.
 * Each component is upsampled to the frame's largest factors by replication, the nearest-neighbour rule libjpeg uses with fancy upsampling off where each factor divides the largest one (libjpeg refuses other ratios); libjpeg's default "fancy" upsampling interpolates 2:1 chroma instead, so its samples can differ by a few levels near edges in a subsampled component.
 * Lossless, hierarchical, arithmetic-coded and 12-bit files and frames of 2 or more than 4 components throw UnsupportedFeatureError with a `jpeg-*` reason; malformed files, including an interleaved MCU of more than 10 data units, a Huffman table that a scan selects whose code lengths oversubscribe the tree, a DC Huffman table that a scan selects listing a category above 11, a component coded in no scan, a sequential component coded in two, and a progressive scan out of order, throw ParseError with an `image-*` reason; files past `maxDecodedBytes`, `maxRowBytes`, `maxCoefficientBytes`, `maxScans` or `maxDecodeSteps` throw ResourceLimitError; invalid options throw InvalidArgumentError.
 * A coefficient buffer, row buffer or ICC profile within its limit that the engine cannot allocate throws ResourceLimitError with reason `allocation-failed`.
 */
export const decodeJpeg = (input: MemoryStreamBytes, options: DecodeJpegOptions = {}): DecodedJpeg => decodeWith(inputView(input), options, false);

/** The first damage that reading a JPEG for its samples alone passed over, recorded as its rows are decoded. */
export interface PassedDamage {
  /** The error decodeJpeg throws for it, undefined while there is none. */
  error: ParseError | undefined;
}

/** A JPEG read by decodeJpegRows, the bytes its rows hold while one MCU row is decoded, the row planes of one MCU row and one output row, and the output rows one MCU row gives, which `rows` decodes together before yielding the first of them, and the damage `rows` passed over in the MCU rows and scans it has decoded. */
export interface RowByRowJpeg {
  readonly jpeg: DecodedJpeg;
  readonly bandBytes: number;
  readonly bandRows: number;
  readonly passed: Readonly<PassedDamage>;
  /** Whether the samples are converted from YCbCr by the default of ISO 32000-1:2008, 7.4.8, Table 13 alone although the components are labelled R, G and B: with no Adobe segment, no JFIF segment and no `colorTransform`, readers built on libjpeg take such samples as RGB. */
  readonly ambiguousTransform: boolean;
}

/**
 * Reads the samples of a JPEG that a PDF image holds, as decodeJpeg does with the same options and limits, for a caller that takes each row `rows` yields as it is yielded and keeps none of them: `maxDecodedBytes` bounds its output samples only when it is given, since such a caller holds one MCU row at a time, `bandBytes`, which `maxRowBytes` bounds, beside the coefficient buffer of a progressive frame or a sequential frame in several scans, which `maxCoefficientBytes` bounds.
 * A frame of height 0 takes its height from DNL within the 65535-line format limit alone. `scaleOf`, when given, picks the scale from the frame components' sampling factors once the frame header is read, in place of `options.scale`.
 * What does not change the samples is not refused, where decodeJpeg throws ParseError:
 * - the APP2 segments of an ICC profile are not read, and `iccProfile` is undefined, since the image's ColorSpace gives its colour (ISO 32000-1:2008, 8.9.5.1, Table 89).
 * - the pad bits before a restart marker and at the end of a scan may have any value, and whole bytes there that no block codes are passed over, which `passed` records.
 * - table and miscellaneous segments after the last scan, which apply to no scan, are read and passed over.
 * An eighth scale checks nothing in the bytes of the progressive AC scans it skips.
 *
 * Data that ends before its EOI marker, inside a scan or after one, ends the image there. `rows` yields every row, with no error, when the scans the data holds are whole and complete the image, as those of a sequential frame that code every component do, or those of a progressive frame that take every coefficient to its last bit. Otherwise it yields the rows the data gives and then throws ParseError `image-truncated`: for a sequential frame the MCU rows decoded before the end, and for a progressive frame those in which every component has its DC coefficients, coarser for the AC coefficients and refinements that are missing. A scan that ends short of its last block at a marker ends the image in the same way, and the scans after it are not decoded. Data that ends before some component's first scan, or before the DNL segment of a frame of height 0, is refused before any row.
 */
export const decodeJpegRows = (input: MemoryStreamBytes, options: DecodeJpegOptions = {}, scaleOf?: JpegScaleChooser): RowByRowJpeg =>
  decodeViewRows(inputView(input), options, scaleOf);

/** decodeJpegRows over a byte view the library made, such as a SpanView that reads data in a source read in pages a page at a time as the decoder reaches it, so that no page after the one that holds the EOI marker is read (ITU-T T.81 (1992), B.2.1). */
export const decodeViewRows = (data: ByteView, options: DecodeJpegOptions, scaleOf?: JpegScaleChooser): RowByRowJpeg => {
  const jpeg = decodeWith(data, options, true, scaleOf);
  return { jpeg, ...(bands.get(jpeg) ?? { bandBytes: 0, bandRows: 1, passed: { error: undefined }, ambiguousTransform: false }) };
};
