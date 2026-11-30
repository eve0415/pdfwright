import type { ParseReason } from '../error/parseError.ts';
import type { ExifOrientation, IccChunks } from './jpegMetadata.ts';

import { InvalidArgumentError } from '../error/invalidArgumentError.ts';
import { ParseError } from '../error/parseError.ts';
import { ResourceLimitError } from '../error/resourceLimitError.ts';
import { UnsupportedFeatureError } from '../error/unsupportedFeatureError.ts';

import { assembleIccProfile, isExifSegment, isIccSegment, readExifOrientation, readIccChunk } from './jpegMetadata.ts';

/** A JPEG whose headers have been read; its samples are decoded when `rows` is iterated. */
export interface DecodedJpeg {
  /** Samples per row, from the frame header (ITU-T T.81, B.2.2). */
  readonly width: number;
  /** Rows, from the frame header (ITU-T T.81, B.2.2). */
  readonly height: number;
  /** Samples per pixel in each row `rows` yields: 1 for grey, 3 for RGB, 4 for CMYK. */
  readonly components: 1 | 3 | 4;
  /** The colour space of the samples `rows` yields: under a nonzero colour transform, three-component YCbCr is converted to RGB and four-component YCCK to CMYK. */
  readonly colorSpace: 'gray' | 'rgb' | 'cmyk';
  /** The transform flag of an Adobe APP14 segment, or undefined when the file has none. */
  readonly adobeColorTransform: number | undefined;
  /**
   * True when the image has four components and an Adobe APP14 segment, the files in which Adobe applications store CMYK inverted, a sample of 0 meaning full ink and 255 none. The segment carries no polarity of its own, so this is the convention's hint rather than a fact the file proves. False for grey and three-component images, and for four components without the segment.
   * The samples are never inverted: under transform 0 they are as stored, and from YCCK, C, M and Y are 255 minus the YCbCr-to-RGB result while K is as stored. libjpeg does not invert them either, and documents the convention as Photoshop's. A PDF processor renders DCTDecode DeviceCMYK samples as decoded and inverts them only through the image's Decode array, so a caller that keeps such an image as DCT and trusts the hint gives it `Decode [1 0 1 0 1 0 1 0]`.
   */
  readonly invertedCmyk: boolean;
  /** The ICC profile reassembled from APP2 `ICC_PROFILE` segments (ICC.1:2022, Annex B.4), or undefined when the file has none. It is returned as bytes and not parsed; `parseIccProfile` reads it. */
  readonly iccProfile: Uint8Array | undefined;
  /** The Orientation value (1 to 8) of the first APP1 Exif segment's primary image directory, or undefined when there is none or it cannot be read. The samples are not rotated. */
  readonly orientation: ExifOrientation | undefined;
  /** Decodes the image from the start on each call and yields one row of interleaved 8-bit samples at a time, top row first; damaged entropy data throws ParseError during iteration. */
  readonly rows: () => Generator<Uint8Array>;
}

/** Limits and the PDF colour transform default for `decodeJpeg`. */
export interface DecodeJpegOptions {
  /** Largest width × height × components accepted, 16 MiB by default; a larger image throws ResourceLimitError before any sample is decoded. */
  readonly maxDecodedBytes?: number;
  /** Maximum storage for one MCU row, 4 MiB by default; a wider image throws ResourceLimitError before any sample is decoded. */
  readonly maxRowBytes?: number;
  /** PDF DCTDecode ColorTransform when APP14 does not provide one; defaults to 1 for three components and 0 for one or four. 1 converts three-component YCbCr to RGB and four-component YCCK to CMYK, and is ignored for one component (ISO 32000-1:2008, 7.4.8, Table 13). Invalid caller values throw InvalidArgumentError; invalid PDF /ColorTransform values throw ParseError during transcoding. */
  readonly colorTransform?: 0 | 1;
}

interface Component {
  readonly id: number;
  readonly horizontal: number;
  readonly vertical: number;
  readonly quantization: number;
}

interface Frame {
  readonly width: number;
  readonly height: number;
  readonly components: ReadonlyArray<Component>;
  readonly maxHorizontal: number;
  readonly maxVertical: number;
}

interface HuffmanTable {
  readonly minimum: Int32Array;
  readonly maximum: Int32Array;
  readonly offsets: Int32Array;
  readonly symbols: Uint8Array;
}

interface ScanComponent {
  readonly component: Component;
  /** The component's position in the frame header, which orders the planes and the output samples. */
  readonly index: number;
  readonly dc: HuffmanTable;
  readonly ac: HuffmanTable;
  readonly quantization: Uint16Array;
}

interface Scan {
  readonly data: Uint8Array;
  readonly start: number;
  readonly end: number;
  readonly frame: Frame;
  readonly components: ReadonlyArray<ScanComponent>;
  readonly restartInterval: number;
  readonly conversion: 'none' | 'ycbcr' | 'ycck';
}

interface MarkerLocation {
  readonly marker: number;
  readonly next: number;
}

interface SegmentBounds {
  readonly start: number;
  readonly end: number;
}

interface ParserState {
  readonly quantization: Array<Uint16Array | undefined>;
  readonly dc: Array<HuffmanTable | undefined>;
  readonly ac: Array<HuffmanTable | undefined>;
  frame: Frame | undefined;
  restartInterval: number;
  adobeColorTransform: number | undefined;
  readonly iccChunks: IccChunks;
  orientation: ExifOrientation | undefined;
  exifRead: boolean;
}

const ZIGZAG = [
  0, 1, 8, 16, 9, 2, 3, 10, 17, 24, 32, 25, 18, 11, 4, 5, 12, 19, 26, 33, 40, 48, 41, 34, 27, 20, 13, 6, 7, 14, 21, 28, 35, 42, 49, 56, 57, 50, 43, 36, 29, 22,
  15, 23, 30, 37, 44, 51, 58, 59, 52, 45, 38, 31, 39, 46, 53, 60, 61, 54, 47, 55, 62, 63,
];

// Fixed constants and evaluation order make IDCT rounding repeatable across runtimes.
const COSINE = [
  [1, 0.98078528040323043, 0.92387953251128674, 0.83146961230254524, Math.SQRT1_2, 0.55557023301960229, 0.38268343236508984, 0.19509032201612833],
  [1, 0.83146961230254524, 0.38268343236508984, -0.19509032201612819, -Math.SQRT1_2, -0.98078528040323043, -0.92387953251128685, -0.55557023301960218],
  [1, 0.55557023301960229, -0.38268343236508973, -0.98078528040323043, -Math.SQRT1_2, 0.1950903220161283, 0.92387953251128652, 0.83146961230254546],
  [1, 0.19509032201612833, -0.92387953251128674, -0.55557023301960218, Math.SQRT1_2, 0.83146961230254546, -0.38268343236508989, -0.98078528040323065],
];

const invalid = (offset: number, detail: string, reason: ParseReason = 'image-invalid'): never => {
  throw new ParseError(`invalid JPEG: ${detail}`, offset, reason);
};

const unsupported = (
  reason:
    | 'jpeg-progressive'
    | 'jpeg-arithmetic'
    | 'jpeg-lossless'
    | 'jpeg-12-bit'
    | 'jpeg-components'
    | 'jpeg-multi-scan'
    | 'jpeg-color-transform'
    | 'jpeg-process',
): never => {
  throw new UnsupportedFeatureError(`JPEG feature is unsupported: ${reason}`, reason);
};

const byte = (data: Uint8Array, offset: number): number => data[offset] ?? invalid(offset, 'truncated marker segment', 'image-truncated');
const word = (data: Uint8Array, offset: number): number => byte(data, offset) * 256 + byte(data, offset + 1);

const markerAt = (data: Uint8Array, position: number): MarkerLocation => {
  if (byte(data, position) !== 0xff) {
    return invalid(position, 'expected marker');
  }
  let next = position + 1;
  while (byte(data, next) === 0xff) {
    next++;
  }
  const marker = byte(data, next);
  if (marker === 0) {
    return invalid(next, 'unexpected stuffed byte outside scan');
  }
  return { marker, next: next + 1 };
};

const segment = (data: Uint8Array, position: number): SegmentBounds => {
  const length = word(data, position);
  if (length < 2) {
    return invalid(position, 'marker segment length is invalid');
  }
  if (position + length > data.length) {
    return invalid(position, 'marker segment is truncated', 'image-truncated');
  }
  return { start: position + 2, end: position + length };
};

const frameComponent = (data: Uint8Array, position: number): Component => {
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
const frameHeader = (data: Uint8Array, bounds: SegmentBounds): Frame => {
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
  const [only] = components;
  if (count === 1 && only !== undefined) {
    // ITU-T T.81 (1992), A.2.2: a scan of one component is non-interleaved, one data unit per MCU in raster order, and A.1.1 makes a lone component the frame's own size whatever its factors.
    return { width, height, components: [{ ...only, horizontal: 1, vertical: 1 }], maxHorizontal: 1, maxVertical: 1 };
  }
  const maxHorizontal = Math.max(...components.map(component => component.horizontal));
  const maxVertical = Math.max(...components.map(component => component.vertical));
  return { width, height, components, maxHorizontal, maxVertical };
};

// ITU-T T.81 (1992), B.2.4.1 and Figure B.6 specify DQT element precision and zigzag ordering.
const quantizationTables = (data: Uint8Array, bounds: SegmentBounds, tables: Array<Uint16Array | undefined>): void => {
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
    tables[destination] = table;
  }
};

// ITU-T T.81 (1992), B.2.4.2 and Figure B.7 define the 16 code-length counts and their values.
const huffmanTables = (
  data: Uint8Array,
  bounds: SegmentBounds,
  tables: { readonly dc: Array<HuffmanTable | undefined>; readonly ac: Array<HuffmanTable | undefined> },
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
    const counts = data.subarray(position, position + 16);
    position += 16;
    const symbolCount = counts.reduce((sum, count) => sum + count, 0);
    if (position + symbolCount > end || symbolCount === 0) {
      return invalid(position, 'Huffman values are invalid');
    }
    const symbols = data.slice(position, position + symbolCount);
    position += symbolCount;
    const minimum = new Int32Array(17);
    const maximum = new Int32Array(17);
    const offsets = new Int32Array(17);
    minimum.fill(-1);
    maximum.fill(-1);
    let code = 0;
    let offset = 0;
    for (let length = 1; length <= 16; length++) {
      const count = counts[length - 1] ?? 0;
      if (code + count > 2 ** length) {
        return invalid(position, 'Huffman code lengths oversubscribe the tree');
      }
      if (count > 0) {
        minimum[length] = code;
        maximum[length] = code + count - 1;
        offsets[length] = offset;
      }
      code = (code + count) * 2;
      offset += count;
    }
    const table = { minimum, maximum, offsets, symbols };
    if (tableClass === 0) {
      tables.dc[destination] = table;
    } else {
      tables.ac[destination] = table;
    }
  }
};

const scanHeader = (
  data: Uint8Array,
  bounds: SegmentBounds,
  setup: {
    readonly frame: Frame;
    readonly quantization: ReadonlyArray<Uint16Array | undefined>;
    readonly dc: ReadonlyArray<HuffmanTable | undefined>;
    readonly ac: ReadonlyArray<HuffmanTable | undefined>;
  },
): Array<ScanComponent> => {
  const { start, end } = bounds;
  const { frame, quantization, dc, ac } = setup;
  // ITU-T T.81 (1992), B.2.3: one SOS with every frame component is an interleaved sequential scan.
  const count = byte(data, start);
  if (count !== frame.components.length) {
    return unsupported('jpeg-multi-scan');
  }
  // ITU-T T.81 (1992), B.2.3: an interleaved scan's MCU holds at most 10 data units; a frame scanned one component at a time has no such bound.
  if (count > 1 && frame.components.reduce((sum, component) => sum + component.horizontal * component.vertical, 0) > 10) {
    return invalid(start, 'interleaved MCU exceeds 10 data units');
  }
  if (end - start !== 1 + count * 2 + 3) {
    return invalid(start, 'scan header length is invalid');
  }
  const components: Array<ScanComponent> = [];
  for (let index = 0; index < count; index++) {
    const position = start + 1 + index * 2;
    const id = byte(data, position);
    const selector = byte(data, position + 1);
    const frameIndex = frame.components.findIndex(item => item.id === id);
    const component = frame.components[frameIndex];
    // ITU-T T.81 (1992), B.2.3: each scan component is a frame component, once, in the frame header's order.
    if (component === undefined || frameIndex <= (components.at(-1)?.index ?? -1)) {
      return invalid(position, 'scan component is invalid');
    }
    const dcTable = dc[Math.floor(selector / 16)];
    const acTable = ac[selector % 16];
    const quantizationTable = quantization[component.quantization];
    if (dcTable === undefined || acTable === undefined || quantizationTable === undefined) {
      return invalid(position, 'scan table is missing');
    }
    components.push({ component, index: frameIndex, dc: dcTable, ac: acTable, quantization: quantizationTable });
  }
  const spectralStart = byte(data, end - 3);
  const spectralEnd = byte(data, end - 2);
  const approximation = byte(data, end - 1);
  if (spectralStart !== 0 || spectralEnd !== 63 || approximation !== 0) {
    return unsupported('jpeg-progressive');
  }
  return components;
};

const scanEnd = (data: Uint8Array, start: number, frameHeight: number): number => {
  // ITU-T T.81 (1992), B.1.1.5 and B.2.1: FF00 is entropy data, RSTn separates intervals, and EOI closes the frame.
  for (let position = start; position < data.length;) {
    if (data[position] !== 0xff) {
      position++;
      continue;
    }
    let markerPosition = position + 1;
    while (data[markerPosition] === 0xff) {
      markerPosition++;
    }
    const marker = byte(data, markerPosition);
    if (marker === 0 || (marker >= 0xd0 && marker <= 0xd7)) {
      position = markerPosition + 1;
      continue;
    }
    // ITU-T T.81 (1992), B.2.1, B.2.2 and B.2.5: Y = 0 leaves the number of lines to a DNL segment, which is then mandatory and immediately follows the first scan.
    if ((marker === 0xd9 || marker === 0xda) && frameHeight === 0) {
      return invalid(position, 'frame of height 0 has no define number of lines segment');
    }
    if (marker === 0xd9) {
      return position;
    }
    if (marker === 0xda) {
      return unsupported('jpeg-multi-scan');
    }
    // ITU-T T.81 (1992), B.2.5: a DNL segment at the end of the first scan defines or redefines the number of lines; Table B.10: Ld is 4 and NL is 1 to 65535.
    if (marker === 0xdc) {
      const bounds = segment(data, markerPosition + 1);
      if (bounds.end - bounds.start !== 2 || word(data, bounds.start) === 0) {
        return invalid(bounds.start, 'define number of lines segment is invalid');
      }
      return unsupported('jpeg-process');
    }
    return invalid(position, 'unexpected marker after entropy data');
  }
  return invalid(data.length, 'missing end of image', 'image-truncated');
};

class EntropyReader {
  private readonly data: Uint8Array;
  private readonly end: number;
  private position: number;
  private bits = 0;
  private count = 0;

  constructor(data: Uint8Array, start: number, end: number) {
    this.data = data;
    this.position = start;
    this.end = end;
  }

  bit(): number {
    if (this.count === 0) {
      const { position } = this;
      if (position >= this.end) {
        return invalid(position, 'truncated entropy data', 'image-truncated');
      }
      this.bits = byte(this.data, this.position++);
      if (this.bits === 0xff && byte(this.data, this.position++) !== 0) {
        return invalid(position, 'marker inside entropy code');
      }
      this.count = 8;
    }
    this.count--;
    return Math.floor(this.bits / 2 ** this.count) % 2;
  }

  bitsOf(length: number): number {
    let result = 0;
    for (let index = 0; index < length; index++) {
      result = result * 2 + this.bit();
    }
    return result;
  }

  huffman(table: HuffmanTable): number {
    let code = 0;
    for (let length = 1; length <= 16; length++) {
      code = code * 2 + this.bit();
      const minimum = table.minimum[length] ?? -1;
      const maximum = table.maximum[length] ?? -1;
      if (minimum >= 0 && code <= maximum) {
        return table.symbols[(table.offsets[length] ?? 0) + code - minimum] ?? invalid(this.position, 'Huffman symbol is missing');
      }
    }
    return invalid(this.position, 'Huffman code is invalid');
  }

  signed(length: number): number {
    if (length === 0) {
      return 0;
    }
    const value = this.bitsOf(length);
    return value < 2 ** (length - 1) ? value - (2 ** length - 1) : value;
  }

  restart(number: number): void {
    // ITU-T T.81 (1992), F.1.2.3: the bits left before a restart marker pad the segment to a byte with 1 bits.
    if (this.bits % 2 ** this.count !== 2 ** this.count - 1) {
      return invalid(this.position, 'invalid pad bits before restart marker');
    }
    this.count = 0;
    if (this.position >= this.end || byte(this.data, this.position++) !== 0xff) {
      return invalid(this.position, 'restart marker is missing');
    }
    while (this.position < this.end && this.data[this.position] === 0xff) {
      this.position++;
    }
    if (byte(this.data, this.position++) !== 0xd0 + number) {
      return invalid(this.position, 'restart marker sequence is invalid');
    }
  }

  finish(): void {
    // ITU-T T.81 (1992), B.1.1.5: unused Huffman bits at the end of a segment are all 1.
    if (this.position !== this.end || this.bits % 2 ** this.count !== 2 ** this.count - 1) {
      invalid(this.position, 'trailing entropy data or invalid pad bits');
    }
  }
}

const cosine = (position: number, frequency: number): number => {
  const value = COSINE[position < 4 ? position : 7 - position]?.[frequency] ?? 0;
  return position < 4 || frequency % 2 === 0 ? value : -value;
};

// The basis value of sample `position` for coefficient `frequency`, at index position * 8 + frequency.
const BASIS = Float64Array.from({ length: 64 }, (_, index) => cosine(Math.floor(index / 8), index % 8));

const clamp = (value: number): number => Math.max(0, Math.min(255, Math.round(value)));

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

// Decodes one data unit into `coefficients`, dequantized, and returns its DC value for the next unit's prediction.
const block = (reader: EntropyReader, component: ScanComponent, previous: number, coefficients: Int32Array): number => {
  // ITU-T T.81 (1992), F.2.2.1 and F.2.2.2: DC differences and AC run/size symbols use separate Huffman tables.
  coefficients.fill(0);
  const dcLength = reader.huffman(component.dc);
  if (dcLength > 16) {
    return invalid(0, 'DC category is invalid');
  }
  const dc = previous + reader.signed(dcLength);
  coefficients[0] = dc * (component.quantization[0] ?? 0);
  for (let index = 1; index < 64;) {
    const symbol = reader.huffman(component.ac);
    if (symbol === 0) {
      break;
    }
    const run = Math.floor(symbol / 16);
    const size = symbol % 16;
    if (size === 0 && run !== 15) {
      return invalid(0, 'AC run is invalid');
    }
    index += size === 0 ? 16 : run;
    // ITU-T T.81 (1992), F.2.2.2: a final ZRL may cover coefficients through position 63.
    if (index > 64 || (index === 64 && size !== 0)) {
      return invalid(0, 'AC run exceeds block');
    }
    if (size === 0) {
      continue;
    }
    const natural = ZIGZAG[index] ?? 0;
    coefficients[natural] = reader.signed(size) * (component.quantization[natural] ?? 0);
    index++;
  }
  return dc;
};

interface Plane {
  readonly width: number;
  readonly samples: Uint8Array;
}

// The working storage `rows` holds for one MCU row: every component's data units across the frame, then one output row of interleaved samples.
const rowBytes = (frame: Frame): number => {
  const mcuColumns = Math.ceil(frame.width / (8 * frame.maxHorizontal));
  const units = frame.components.reduce((sum, component) => sum + component.horizontal * component.vertical, 0);
  return mcuColumns * 64 * units + frame.width * frame.components.length;
};

// What one call of `rows` reuses from data unit to data unit, so that two calls decode independently.
interface DecodeState {
  readonly scan: Scan;
  readonly reader: EntropyReader;
  readonly predictors: Array<number>;
  readonly planes: ReadonlyArray<Plane>;
  readonly coefficients: Int32Array;
  readonly scratch: Float64Array;
}

const decodeMcu = (state: DecodeState, mcuColumn: number): void => {
  const { scan, reader, predictors, planes, coefficients, scratch } = state;
  for (let position = 0; position < scan.components.length; position++) {
    const scanned = scan.components[position] ?? invalid(0, 'scan component is missing');
    const { component } = scanned;
    const plane = planes[scanned.index] ?? invalid(0, 'component plane is missing');
    for (let vertical = 0; vertical < component.vertical; vertical++) {
      for (let horizontal = 0; horizontal < component.horizontal; horizontal++) {
        predictors[position] = block(reader, scanned, predictors[position] ?? 0, coefficients);
        const x = (mcuColumn * component.horizontal + horizontal) * 8;
        inverseDctInto(coefficients, scratch, plane.samples, vertical * 8 * plane.width + x, plane.width);
      }
    }
  }
};

// Upsampling replicates: output pixel (x, y) of an MCU row takes component sample (⌊x × Hi / Hmax⌋, ⌊y × Vi / Vmax⌋), the nearest-neighbour rule libjpeg applies with fancy upsampling off.
const upsample = (frame: Frame, planes: ReadonlyArray<Plane>, localY: number, output: Uint8Array): void => {
  const count = frame.components.length;
  const { width, maxHorizontal, maxVertical } = frame;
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

const renderRow = (scan: Scan, planes: ReadonlyArray<Plane>, localY: number): Uint8Array => {
  const { frame } = scan;
  const output = new Uint8Array(frame.width * frame.components.length);
  upsample(frame, planes, localY, output);
  if (scan.conversion === 'ycbcr') {
    convertYcbcr(output, 3);
  } else if (scan.conversion === 'ycck') {
    convertYcck(output);
  }
  return output;
};

const rows = function* (scan: Scan, maxRowBytes: number): Generator<Uint8Array> {
  const { frame } = scan;
  if (rowBytes(frame) > maxRowBytes) {
    throw new ResourceLimitError('max-row-bytes', 'JPEG MCU row exceeds maxRowBytes');
  }
  const mcuColumns = Math.ceil(frame.width / (8 * frame.maxHorizontal));
  const mcuRows = Math.ceil(frame.height / (8 * frame.maxVertical));
  // Every data unit of an MCU row is written before its rows are read, so the planes are reused from one MCU row to the next.
  const planes = frame.components.map(component => {
    const width = mcuColumns * component.horizontal * 8;
    return { width, samples: new Uint8Array(width * component.vertical * 8) };
  });
  const state: DecodeState = {
    scan,
    reader: new EntropyReader(scan.data, scan.start, scan.end),
    predictors: scan.components.map(() => 0),
    planes,
    coefficients: new Int32Array(64),
    scratch: createInverseDctScratch(),
  };
  let decodedMcus = 0;
  for (let mcuRow = 0; mcuRow < mcuRows; mcuRow++) {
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
    }
    for (let localY = 0; localY < frame.maxVertical * 8 && mcuRow * frame.maxVertical * 8 + localY < frame.height; localY++) {
      yield renderRow(scan, planes, localY);
    }
  }
};

const parseHeaderSegment = (input: {
  readonly state: ParserState;
  readonly data: Uint8Array;
  readonly marker: number;
  readonly bounds: SegmentBounds;
}): void => {
  const { state, data, marker, bounds } = input;
  if (marker === 0xc0 || marker === 0xc1) {
    if (state.frame !== undefined) {
      invalid(bounds.start, 'multiple frames');
    }
    state.frame = frameHeader(data, bounds);
  } else if (marker === 0xdb) {
    quantizationTables(data, bounds, state.quantization);
  } else if (marker === 0xc4) {
    huffmanTables(data, bounds, state);
  } else if (marker === 0xdd) {
    if (bounds.end - bounds.start !== 2) {
      invalid(bounds.start, 'restart interval length is invalid');
    }
    state.restartInterval = word(data, bounds.start);
  } else if (marker === 0xee) {
    const adobe = [65, 100, 111, 98, 101];
    if (bounds.end - bounds.start >= 12 && adobe.every((value, index) => data[bounds.start + index] === value)) {
      // Adobe Technical Note #5116: the transform flag is 0, 1 or 2. A later APP14 segment replaces an earlier one's flag, as in libjpeg, so an unknown flag is refused where it is read.
      state.adobeColorTransform = byte(data, bounds.start + 11);
      if (state.adobeColorTransform > 2) {
        unsupported('jpeg-color-transform');
      }
    }
  } else if (marker === 0xe2 && isIccSegment(data, bounds)) {
    readIccChunk(data, bounds, state.iccChunks);
  } else if (marker === 0xe1 && !state.exifRead && isExifSegment(data, bounds)) {
    state.exifRead = true;
    state.orientation = readExifOrientation(data, bounds);
  } else if (!(marker >= 0xe0 && marker <= 0xef) && marker !== 0xfe) {
    invalid(bounds.start, 'unsupported marker');
  }
};

const finishScan = (input: {
  readonly state: ParserState;
  readonly data: Uint8Array;
  readonly bounds: SegmentBounds;
  readonly start: number;
  readonly maxRowBytes: number;
  readonly maxDecodedBytes: number;
  readonly colorTransform: 0 | 1 | undefined;
}): DecodedJpeg => {
  const { state, data, bounds, start, maxRowBytes, maxDecodedBytes, colorTransform } = input;
  const { frame, quantization, dc, ac, restartInterval, adobeColorTransform } = state;
  if (frame === undefined) {
    return invalid(bounds.start, 'scan has no frame');
  }
  const count = frame.components.length;
  // Adobe Technical Note #5116: an APP14 transform flag of 2 is YCCK, whose K needs a fourth component.
  if (adobeColorTransform === 2 && count !== 4) {
    return unsupported('jpeg-color-transform');
  }
  const components = scanHeader(data, bounds, { frame, quantization, dc, ac });
  // Both limits are known from the headers, so they are checked before the entropy-coded data is read.
  if (rowBytes(frame) > maxRowBytes) {
    throw new ResourceLimitError('max-row-bytes', 'JPEG MCU row exceeds maxRowBytes');
  }
  if (frame.width * frame.height * count > maxDecodedBytes) {
    throw new ResourceLimitError('max-decoded-bytes', 'JPEG decoded samples exceed maxDecodedBytes');
  }
  const end = scanEnd(data, start, frame.height);
  // ISO 32000-1:2008, 7.4.8, Table 13: an Adobe marker overrides DecodeParms ColorTransform, whose absent default is 1 for three components and 0 otherwise; a nonzero transform turns three components from YCbCr to RGB and four from YCCK to CMYK.
  const transform = adobeColorTransform ?? colorTransform ?? (count === 3 ? 1 : 0);
  const conversion = transform === 0 || count === 1 ? 'none' : count === 3 ? 'ycbcr' : 'ycck';
  const scan: Scan = { data, start, end, frame, components, restartInterval, conversion };
  const iccProfile = assembleIccProfile(state.iccChunks, bounds.start);
  const color =
    count === 4
      ? ({ components: 4, colorSpace: 'cmyk' } as const)
      : count === 3
        ? ({ components: 3, colorSpace: 'rgb' } as const)
        : ({ components: 1, colorSpace: 'gray' } as const);
  return {
    width: frame.width,
    height: frame.height,
    ...color,
    adobeColorTransform,
    invertedCmyk: count === 4 && adobeColorTransform !== undefined,
    iccProfile,
    orientation: state.orientation,
    rows: () => rows(scan, maxRowBytes),
  };
};

const checkFrameMarker = (marker: number): void => {
  if (marker === 0xcc || (marker >= 0xc9 && marker <= 0xcf)) {
    unsupported('jpeg-arithmetic');
  }
  if (marker === 0xc2 || marker === 0xc6) {
    unsupported('jpeg-progressive');
  }
  if (marker === 0xc3 || marker === 0xc7) {
    unsupported('jpeg-lossless');
  }
  if (marker === 0xc5 || marker === 0xc8 || marker === 0xf7) {
    unsupported('jpeg-process');
  }
};

/**
 * Reads a baseline or extended sequential 8-bit Huffman JPEG with one scan (ITU-T T.81 (1992), B.2 and Annex F), grey, three-component or four-component, with any sampling factors from 1 to 4, and returns its headers with a row decoder.
 * Each component is upsampled to the frame's largest factors by replication, the nearest-neighbour rule libjpeg uses with fancy upsampling off where each factor divides the largest one (libjpeg refuses other ratios); libjpeg's default "fancy" upsampling interpolates 2:1 chroma instead, so its samples can differ by a few levels near edges in a subsampled component.
 * Progressive, lossless, arithmetic-coded, 12-bit and multi-scan files, frames of 2 or more than 4 components, and files with a DNL segment after the scan, which a frame of height 0 requires, throw UnsupportedFeatureError with a `jpeg-*` reason; malformed files, including an interleaved MCU of more than 10 data units, throw ParseError with an `image-*` reason; images past `maxDecodedBytes` or `maxRowBytes` throw ResourceLimitError; invalid options throw InvalidArgumentError.
 */
export const decodeJpeg = (data: Uint8Array, options: DecodeJpegOptions = {}): DecodedJpeg => {
  if (byte(data, 0) !== 0xff || byte(data, 1) !== 0xd8) {
    return invalid(0, 'missing start of image');
  }
  const maxRowBytes = options.maxRowBytes ?? 4 * 1024 * 1024;
  if (!Number.isSafeInteger(maxRowBytes) || maxRowBytes < 1) {
    throw new InvalidArgumentError('maxRowBytes must be a positive integer');
  }
  const maxDecodedBytes = options.maxDecodedBytes ?? 16 * 1024 * 1024;
  if (!Number.isSafeInteger(maxDecodedBytes) || maxDecodedBytes < 1) {
    throw new InvalidArgumentError('maxDecodedBytes must be a positive integer');
  }
  const requestedTransform: unknown = options.colorTransform;
  if (requestedTransform !== undefined && requestedTransform !== 0 && requestedTransform !== 1) {
    throw new InvalidArgumentError('JPEG colorTransform must be 0 or 1');
  }
  const state: ParserState = {
    quantization: [],
    dc: [],
    ac: [],
    frame: undefined,
    restartInterval: 0,
    adobeColorTransform: undefined,
    iccChunks: { count: 0, chunks: new Map() },
    orientation: undefined,
    exifRead: false,
  };
  let position = 2;
  while (position < data.length) {
    const current = markerAt(data, position);
    position = current.next;
    if (current.marker === 0xd9) {
      return invalid(position, 'end of image precedes scan');
    }
    if (current.marker >= 0xd0 && current.marker <= 0xd7) {
      return invalid(position, 'restart marker outside scan');
    }
    checkFrameMarker(current.marker);
    const bounds = segment(data, position);
    position = bounds.end;
    if (current.marker === 0xda) {
      return finishScan({ state, data, bounds, start: position, maxRowBytes, maxDecodedBytes, colorTransform: options.colorTransform });
    }
    parseHeaderSegment({ state, data, marker: current.marker, bounds });
  }
  return invalid(position, 'missing scan', 'image-truncated');
};
