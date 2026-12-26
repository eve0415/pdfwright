import type { PdfDirectObject } from '../object/pdfObject.ts';
import type { ByteView } from '../object/spanView.ts';
import type { Lexer } from '../parse/lexer.ts';

import { byteAt, byteRange } from '../object/spanView.ts';
import { heldContiguousBytes } from '../object/streamBytes.ts';
import { isWhitespace } from '../parse/characterClass.ts';

/** The value of the first key among `names` in the key and value operands of an inline image. */
export const inlineParameter = (values: ReadonlyArray<PdfDirectObject>, names: ReadonlyArray<string>): PdfDirectObject | undefined => {
  for (let index = 0; index + 1 < values.length; index += 2) {
    const key = values[index];
    if (key?.kind === 'name' && names.includes(new TextDecoder('latin1').decode(key.bytes))) {
      return values[index + 1];
    }
  }
  return undefined;
};

const COMPONENTS = new Map([
  ['G', 1],
  ['DeviceGray', 1],
  ['RGB', 3],
  ['DeviceRGB', 3],
  ['CMYK', 4],
  ['DeviceCMYK', 4],
  ['I', 1],
  ['Indexed', 1],
]);

const imageComponents = (mask: PdfDirectObject | undefined, space: PdfDirectObject | undefined): number | undefined => {
  if (mask?.kind === 'boolean' && mask.value) {
    return 1;
  }
  return space?.kind === 'name' ? COMPONENTS.get(new TextDecoder('latin1').decode(space.bytes)) : undefined;
};

const imageBits = (mask: PdfDirectObject | undefined, bits: PdfDirectObject | undefined): number | undefined => {
  if (bits?.kind === 'integer') {
    return bits.value;
  }
  return mask?.kind === 'boolean' && mask.value ? 1 : undefined;
};

// ISO 32000-1:2008, 8.9.3 pads each sample row to a byte boundary; 8.9.7, Table 93 gives inline image width, height, bits, colour space and filter keys.
export const unfilteredImageLength = (parameters: ReadonlyArray<PdfDirectObject>): number | undefined => {
  if (parameters.length % 2 !== 0 || inlineParameter(parameters, ['F', 'Filter']) !== undefined) {
    return undefined;
  }
  const width = inlineParameter(parameters, ['W', 'Width']);
  const height = inlineParameter(parameters, ['H', 'Height']);
  const mask = inlineParameter(parameters, ['IM', 'ImageMask']);
  const bits = inlineParameter(parameters, ['BPC', 'BitsPerComponent']);
  const space = inlineParameter(parameters, ['CS', 'ColorSpace']);
  const components = imageComponents(mask, space);
  const perComponent = imageBits(mask, bits);
  if (width?.kind !== 'integer' || height?.kind !== 'integer' || components === undefined || perComponent === undefined) {
    return undefined;
  }
  if (width.value <= 0 || height.value <= 0 || ![1, 2, 4, 8, 16].includes(perComponent)) {
    return undefined;
  }
  const rowBits = width.value * components * perComponent;
  const length = Math.ceil(rowBits / 8) * height.value;
  return Number.isSafeInteger(rowBits) && Number.isSafeInteger(length) ? length : undefined;
};

// ISO 32000-1:2008, 8.9.7, Table 94 abbreviates DCTDecode as DCT; the first filter of a chain is the one the stored bytes are encoded with (7.4.1).
const firstFilterIsDct = (parameters: ReadonlyArray<PdfDirectObject>): boolean => {
  const filter = inlineParameter(parameters, ['F', 'Filter']);
  const first = filter?.kind === 'array' ? filter.items[0] : filter;
  if (first?.kind !== 'name') {
    return false;
  }
  const name = new TextDecoder('latin1').decode(first.bytes);
  return name === 'DCT' || name === 'DCTDecode';
};

export const MARKER = 0xff;

// ITU-T T.81 (1992), B.1.1.3: RSTm (0xD0 to 0xD7), SOI, EOI and TEM stand alone; every other marker begins a segment with a length.
export const isRestart = (code: number): boolean => code >= 0xd0 && code <= 0xd7;

// Bytes per entry of the tables of run ends.
const BLOCK = 64;

/**
 * For each block of BLOCK bytes, the end of a run that starts at the block's first byte, filled in when first needed.
 * Each lookup reads at most one block's bytes, and each table entry is computed once, so the lookups of one stream read each byte a bounded number of times however many images ask.
 */
class RunEnds {
  private readonly bytes: ByteView;
  // Whether the run continues past `position`.
  private readonly continues: (bytes: ByteView, position: number) => boolean;
  private table: Int32Array | undefined = undefined;

  constructor(bytes: ByteView, continues: (bytes: ByteView, position: number) => boolean) {
    this.bytes = bytes;
    this.continues = continues;
  }

  /** The first position at or after `from` where the run stops, or the stream's length. */
  end(from: number): number {
    const { bytes, continues } = this;
    let position = from;
    const blockEnd = Math.min(bytes.length, (Math.floor(from / BLOCK) + 1) * BLOCK);
    while (position < blockEnd && continues(bytes, position)) {
      position++;
    }
    return position < blockEnd || position >= bytes.length ? position : this.fromBlock(position / BLOCK);
  }

  private fromBlock(block: number): number {
    const { bytes, continues } = this;
    const table = (this.table ??= new Int32Array(Math.ceil(bytes.length / BLOCK)).fill(-1));
    const known = table[block] ?? -1;
    if (known >= 0) {
      return known;
    }
    let position = block * BLOCK;
    while (position < bytes.length && continues(bytes, position)) {
      position++;
      // A later block whose end is known ends this run too.
      const later = position % BLOCK === 0 ? (table[position / BLOCK] ?? -1) : -1;
      if (later >= 0) {
        position = later;
        break;
      }
    }
    // Every block that starts inside the run ends where it does; the blocks from a known one on are filled already.
    for (let index = block; index === block || (index * BLOCK < position && (table[index] ?? 0) < 0); index++) {
      table[index] = position;
    }
    return position;
  }
}

const whitespaceContinues = (bytes: ByteView, position: number): boolean => isWhitespace(byteAt(bytes, position) ?? 0);

// ITU-T T.81 (1992), B.1.1.5: entropy-coded data runs to the next marker that is not a stuffed 0xFF00 or an RSTm; the last byte of the stream cannot start a marker.
export const scanContinues = (bytes: ByteView, position: number): boolean =>
  position + 1 < bytes.length && !(byteAt(bytes, position) === MARKER && byteAt(bytes, position + 1) !== 0 && !isRestart(byteAt(bytes, position + 1) ?? 0));

/**
 * What the searches for the ends of one content stream's inline images learn, so that together they stay linear in the stream's length: where white-space runs and JPEG scan data end, and the marker positions from which a JPEG walk found no end.
 * A walk from a marker position always ends the same way, so a later walk that reaches a position an earlier walk failed from stops there.
 * The tables take at most 4 bytes per 64 bytes of the stream each, and the record of failed walks one bit per byte, each allocated only when first needed.
 */
export class InlineImageEnds {
  private readonly bytes: ByteView;
  private readonly whitespace: RunEnds;
  private readonly scans: RunEnds;
  private failed: Uint8Array | undefined = undefined;

  constructor(bytes: ByteView) {
    this.bytes = bytes;
    this.whitespace = new RunEnds(bytes, whitespaceContinues);
    this.scans = new RunEnds(bytes, scanContinues);
  }

  /** The position of the EI that the white space starting at `from` leads to, followed by white space or the end of the stream, or undefined when no white space or no such EI follows. */
  eiAfter(from: number): number | undefined {
    const { bytes } = this;
    const end = this.whitespace.end(from);
    return end > from &&
      byteAt(bytes, end) === 0x45 &&
      byteAt(bytes, end + 1) === 0x49 &&
      (end + 2 >= bytes.length || isWhitespace(byteAt(bytes, end + 2) ?? 0))
      ? end
      : undefined;
  }

  /**
   * The position of the EI after the JPEG that starts at `start`, or undefined when the bytes are not a JPEG whose markers lead to an EOI that white space and EI follow.
   * Marker segments are skipped by their length (ITU-T T.81 (1992), B.1.1.4) and entropy-coded data up to the next marker (B.1.1.5), so that bytes inside a COM segment or the scan data never end it.
   */
  jpegEi(start: number): number | undefined {
    const { bytes } = this;
    if (byteAt(bytes, start) !== MARKER || byteAt(bytes, start + 1) !== 0xd8) {
      return undefined;
    }
    const found = this.walkMarkers(start + 2, false);
    if (found === undefined) {
      // The same walk again, which notes each position it passes: a list of them would hold a number for each fill byte or RSTm.
      this.walkMarkers(start + 2, true);
    }
    return found;
  }

  // Follows the markers from `from` to an EOI and the EI after it; undefined where they lead to none, or to a position an earlier walk failed from. With `failing`, each position passed is recorded as one a walk fails from.
  private walkMarkers(from: number, failing: boolean): number | undefined {
    const { bytes } = this;
    let position = from;
    while (position + 1 < bytes.length && !this.failedFrom(position)) {
      if (failing) {
        this.fail(position);
      }
      const code = byteAt(bytes, position + 1) ?? 0;
      if (byteAt(bytes, position) !== MARKER) {
        return undefined;
      }
      if (code === 0xd9) {
        return this.eiAfter(position + 2);
      }
      // B.1.1.2: "Any marker may optionally be preceded by any number of fill bytes, which are bytes assigned code X'FF'".
      if (code === MARKER) {
        position++;
        continue;
      }
      if (code === 0x01 || isRestart(code)) {
        position += 2;
        continue;
      }
      const length = (byteAt(bytes, position + 2) ?? 0) * 256 + (byteAt(bytes, position + 3) ?? 0);
      if (position + 3 >= bytes.length || length < 2) {
        return undefined;
      }
      position += 2 + length;
      if (code === 0xda && position < bytes.length) {
        position = this.scans.end(position);
      }
    }
    return undefined;
  }

  private failedFrom(position: number): boolean {
    return this.failed !== undefined && ((this.failed[position >> 3] ?? 0) & (1 << (position & 7))) !== 0;
  }

  private fail(position: number): void {
    const failed = (this.failed ??= new Uint8Array(Math.ceil(this.bytes.length / 8) + 1));
    failed[position >> 3] = (failed[position >> 3] ?? 0) | (1 << (position & 7));
  }
}

/**
 * Whether the data of an inline image, `length` bytes from `start` in its stream, ends where every renderer ends it: no E followed by I lies in it, white space follows it, EI follows that white space, and white space or the end of the stream follows the EI.
 * 8.9.7 does not say how the end of the data is found. `inlineImageData` measures unfiltered data and passes an EI that white space does not surround; Ghostscript 10.05.1, MuPDF 1.25.1 and Poppler 25.03 end `ID AEI` at that EI, and paint what follows.
 * The bytes read are those of the data and of the white space after it, so that the images of a stream are read once between them.
 */
export const endsAtFirstEi = (stream: ByteView, start: number, length: number): boolean => {
  const end = start + length;
  for (let index = start; index + 1 < end; index++) {
    if (byteAt(stream, index) === 0x45 && byteAt(stream, index + 1) === 0x49) {
      return false;
    }
  }
  let position = end;
  while (position < stream.length && isWhitespace(byteAt(stream, position) ?? 0)) {
    position++;
  }
  return (
    position > end &&
    byteAt(stream, position) === 0x45 &&
    byteAt(stream, position + 1) === 0x49 &&
    (position + 2 >= stream.length || isWhitespace(byteAt(stream, position + 2) ?? 0))
  );
};

// ISO 32000-1:2008, 8.9.7: "Unless the image uses ASCIIHexDecode or ASCII85Decode as one of its filters, the ID operator shall be followed by a single white-space character, and the next character shall be interpreted as the first byte of image data."
/**
 * Reads the data of an inline image whose parameters the lexer has just read up to and including ID, and leaves the lexer after the EI that ends it.
 * Unfiltered data is measured from width, height, components and bits per component, so that an EI sequence inside the samples does not end it, when white space and EI follow the measured length.
 * Data whose first filter is DCTDecode ends before the white-space character that precedes the EI after the JPEG's EOI marker, so that an EI sequence inside a COM segment or the scan data does not end it, when white space and EI follow EOI.
 * Other data, and data that these do not end, ends before the white-space character that precedes the first EI between white-space characters.
 */
interface InlineImageExtent {
  readonly start: number;
  readonly end: number;
}

export const inlineImageData = (lexer: Lexer, parameters: ReadonlyArray<PdfDirectObject>, ends: InlineImageEnds): Uint8Array => {
  const { start, end } = inlineImageExtent(lexer, parameters, ends);
  return heldContiguousBytes(byteRange(lexer.source, start, end));
};

export const inlineImageExtent = (lexer: Lexer, parameters: ReadonlyArray<PdfDirectObject>, ends: InlineImageEnds): InlineImageExtent => {
  const { source: bytes } = lexer;
  const start = inlineImageStart(lexer);
  const length = unfilteredImageLength(parameters);
  const exact = length === undefined || start + length >= bytes.length ? undefined : ends.eiAfter(start + length);
  if (exact !== undefined && length !== undefined) {
    lexer.seek(exact + 2);
    return { start, end: start + length };
  }
  const jpeg = firstFilterIsDct(parameters) ? ends.jpegEi(start) : undefined;
  if (jpeg !== undefined) {
    lexer.seek(jpeg + 2);
    return { start, end: jpeg - 1 };
  }
  for (let position = start; position + 1 < bytes.length; position++) {
    if (
      byteAt(bytes, position) === 0x45 &&
      byteAt(bytes, position + 1) === 0x49 &&
      isWhitespace(byteAt(bytes, position - 1) ?? 0x20) &&
      (position + 2 >= bytes.length || isWhitespace(byteAt(bytes, position + 2) ?? 0x20))
    ) {
      lexer.seek(position + 2);
      return { start, end: Math.max(start, position - 1) };
    }
  }
  lexer.seek(bytes.length);
  return { start, end: bytes.length };
};

/** The first stored image byte after ID and its white space (ISO 32000-1:2008, 8.9.7). */
const inlineImageStart = (lexer: Lexer): number =>
  Math.min(lexer.source.length, lexer.position + (isWhitespace(byteAt(lexer.source, lexer.position) ?? 0) ? 1 : 0));
