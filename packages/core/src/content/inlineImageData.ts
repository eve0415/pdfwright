import type { HeldCount } from '../error/heldCount.ts';
import type { DataEnd } from '../flate/deflateEnd.ts';
import type { PdfDirectObject } from '../object/pdfObject.ts';
import type { ByteView } from '../object/spanView.ts';
import type { Lexer } from '../parse/lexer.ts';
import type { InlineImageParameters } from './inlineImageParameters.ts';

import { HeldMirror } from '../error/heldCount.ts';
import { ascii85DataEnd } from '../filter/ascii85.ts';
import { lzwDataEnd } from '../filter/lzw.ts';
import { runLengthDataEnd } from '../filter/runLength.ts';
import { deflateDataEnd } from '../flate/deflateEnd.ts';
import { knownFilterName } from '../object/filterName.ts';
import { latin1, nameOf } from '../object/objectValues.ts';
import { entryNamed } from '../object/pdfDictionaryEntries.ts';
import { byteAt } from '../object/spanView.ts';
import { isRegular, isWhitespace } from '../parse/characterClass.ts';

import { inlineImageParameters } from './inlineImageParameters.ts';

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

// The components of the other families an inline image can give as an array, as an Indexed space always is.
const ARRAY_COMPONENTS = new Map([...COMPONENTS, ['CalGray', 1], ['CalRGB', 3], ['Lab', 3], ['Separation', 1]]);

// The components a space can have that the parameters name and do not describe: every number a space other than DeviceN has, and a DeviceN space of more is left to the scan for EI, since each number tried is another place where the data of a damaged image could be taken to run on.
const LIKELY_COMPONENTS: ReadonlyArray<number> = [1, 2, 3, 4];

/** The number of components of a colour space that an inline image's parameters name or give without describing it, read from the document and the content's ColorSpace resources (ISO 32000-1:2008, 8.9.7); undefined for one they do not give. */
export type SpaceComponents = (space: PdfDirectObject) => number | undefined;

// The numbers of components the space can have, ascending: the one its family gives, or, for a space the parameters do not describe, such as a name in the ColorSpace resources (8.9.7), the one `components` gives, or else LIKELY_COMPONENTS; none for no space.
const possibleComponents = (
  mask: PdfDirectObject | undefined,
  space: PdfDirectObject | undefined,
  components: SpaceComponents | undefined,
): ReadonlyArray<number> => {
  if (mask?.kind === 'boolean' && mask.value) {
    return [1];
  }
  if (space?.kind === 'name') {
    const count = COMPONENTS.get(latin1(space.bytes)) ?? components?.(space);
    return count === undefined ? LIKELY_COMPONENTS : [count];
  }
  if (space?.kind !== 'array') {
    return [];
  }
  const [family, names] = space.items;
  const name = nameOf(family);
  const count =
    (name === 'DeviceN' && names?.kind === 'array' ? names.items.length : name === undefined ? undefined : ARRAY_COMPONENTS.get(name)) ?? components?.(space);
  return count === undefined ? LIKELY_COMPONENTS : [count];
};

const imageBits = (mask: PdfDirectObject | undefined, bits: PdfDirectObject | undefined): number | undefined => {
  if (bits?.kind === 'integer') {
    return bits.value;
  }
  return mask?.kind === 'boolean' && mask.value ? 1 : undefined;
};

// ISO 32000-1:2008, 8.9.3 pads each sample row to a byte boundary; 8.9.7, Table 93 gives inline image width, height, bits, colour space and filter keys.
// The lengths that the samples these parameters describe can have, ascending: one where they or `components` give the number of components, one for each likely number where they do not, and none for parameters that give no length.
const sampleLengths = (parameters: InlineImageParameters, components: SpaceComponents | undefined): ReadonlyArray<number> => {
  const width = parameters.get('Width');
  const height = parameters.get('Height');
  const mask = parameters.get('ImageMask');
  const bits = parameters.get('BitsPerComponent');
  const perComponent = imageBits(mask, bits);
  if (width?.kind !== 'integer' || height?.kind !== 'integer' || perComponent === undefined) {
    return [];
  }
  if (width.value <= 0 || height.value <= 0 || ![1, 2, 4, 8, 16].includes(perComponent)) {
    return [];
  }
  return possibleComponents(mask, parameters.get('ColorSpace'), components).flatMap(count => {
    const rowBits = width.value * count * perComponent;
    const length = Math.ceil(rowBits / 8) * height.value;
    return Number.isSafeInteger(rowBits) && Number.isSafeInteger(length) ? [length] : [];
  });
};

/** The lengths that unfiltered data with these parameters can have, ascending: one where they, or `components` for a space they only name, give the number of components, one for each likely number where neither does, and none for filtered data and for parameters that give no length. */
export const unfilteredImageLengths = (operands: ReadonlyArray<PdfDirectObject>, components?: SpaceComponents): ReadonlyArray<number> => {
  const parameters = inlineImageParameters(operands);
  return operands.length % 2 !== 0 || parameters.has('Filter') ? [] : sampleLengths(parameters, components);
};

type FirstFilter = 'jpeg' | 'hex' | 'ascii85' | 'flate' | 'lzw' | 'run-length';

// ISO 32000-1:2008, 7.4.1: the first filter of a chain is the one the stored bytes are encoded with.
const FIRST_FILTERS: ReadonlyMap<string, FirstFilter> = new Map([
  ['DCTDecode', 'jpeg'],
  ['ASCIIHexDecode', 'hex'],
  ['ASCII85Decode', 'ascii85'],
  ['Fl', 'flate'],
  ['FlateDecode', 'flate'],
  ['LZW', 'lzw'],
  ['LZWDecode', 'lzw'],
  ['RL', 'run-length'],
  ['RunLengthDecode', 'run-length'],
]);

const firstFilter = (parameters: InlineImageParameters): FirstFilter | undefined => {
  const filter = parameters.get('Filter');
  const first = filter?.kind === 'array' ? filter.items[0] : filter;
  return first?.kind === 'name' ? FIRST_FILTERS.get(knownFilterName(first.bytes) ?? '') : undefined;
};

// ISO 32000-1:2008, 7.4.4.3, Table 8: EarlyChange of the first filter, 1 by default.
const earlyChange = (parameters: InlineImageParameters): number => {
  const given = parameters.get('DecodeParms');
  const first = given?.kind === 'array' ? given.items[0] : given;
  const value = first?.kind === 'dictionary' ? entryNamed(first.entries, 'EarlyChange') : undefined;
  return value?.kind === 'integer' ? value.value : 1;
};

const MARKER = 0xff;

// ITU-T T.81 (1992), B.1.1.3: RSTm (0xD0 to 0xD7), SOI, EOI and TEM stand alone; every other marker begins a segment with a length.
const isRestart = (code: number): boolean => code >= 0xd0 && code <= 0xd7;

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
  // Takes a table's bytes before it is allocated.
  private readonly reserve: (bytes: number) => void;
  private table: Int32Array | undefined = undefined;

  constructor(bytes: ByteView, continues: (bytes: ByteView, position: number) => boolean, reserve: (bytes: number) => void) {
    this.bytes = bytes;
    this.continues = continues;
    this.reserve = reserve;
  }

  private emptyTable(): Int32Array {
    const { bytes } = this;
    this.reserve(Math.ceil(bytes.length / BLOCK) * Int32Array.BYTES_PER_ELEMENT);
    return new Int32Array(Math.ceil(bytes.length / BLOCK)).fill(-1);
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
    const table = (this.table ??= this.emptyTable());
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

/** Whether the SOI marker a JPEG starts with is at `position` (ITU-T T.81 (1992), B.1.1.3). */
export const startsJpeg = (bytes: ByteView, position: number): boolean => byteAt(bytes, position) === MARKER && byteAt(bytes, position + 1) === 0xd8;

/**
 * The offset after the EOI marker that the markers of a JPEG from `from`, the position after its SOI, lead to, or undefined where they lead to none.
 * Marker segments are skipped by their length (ITU-T T.81 (1992), B.1.1.4), and the entropy-coded data after SOS up to the position `scanEnd` gives for its start (B.1.1.5).
 * `enter` is asked at each position of a marker before it is read, and false ends the walk there.
 */
export const jpegEoiEnd = (
  bytes: ByteView,
  from: number,
  scanEnd: (from: number) => number,
  enter: (position: number) => boolean = () => true,
): number | undefined => {
  let position = from;
  while (position + 1 < bytes.length && enter(position)) {
    if (byteAt(bytes, position) !== MARKER) {
      return undefined;
    }
    const code = byteAt(bytes, position + 1) ?? 0;
    if (code === 0xd9) {
      return position + 2;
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
      position = scanEnd(position);
    }
  }
  return undefined;
};

// How many bytes after an EI tell whether content follows it: compressed data almost never has so many printable or white-space bytes in a row.
const CONTENT_BYTES = 16;

// How many bytes the reads of encoded data that find no end the image can have may cover, for each byte of the stream. Data that is whole ends where its read does, so only damaged images count toward this.
const FAILED_READS = 4;

// More than reading deflate data for its end holds at once, two Huffman tables of at most 920 entries of 4 bytes and what they are built from, or LZW data, 4,096 lengths of 2 bytes.
const DATA_END_BYTES = 16_384;

/** The bytes from the start of an inline image's data up to `end`, and the position of the EI after them. */
interface FoundEnd {
  readonly end: number;
  readonly ei: number;
}

/**
 * What the searches for the ends of one content stream's inline images learn, so that together they stay linear in the stream's length: where white-space runs and JPEG scan data end, and the marker positions from which a JPEG walk found no end.
 * A walk from a marker position always ends the same way, so a later walk that reaches a position an earlier walk failed from stops there.
 * Encoded data is read once to its end-of-data marker, and the reads that end no image cover at most FAILED_READS bytes for each byte of the stream, after which such data ends by its first EI alone.
 * The tables take at most 4 bytes per 64 bytes of the stream each, and the record of failed walks one bit per byte, each allocated only when first needed and taken through `held` before it is, until `release` gives them back.
 */
export class InlineImageEnds {
  private readonly bytes: ByteView;
  private readonly whitespace: RunEnds;
  private readonly scans: RunEnds;
  private readonly held: HeldMirror;
  private failed: Uint8Array | undefined = undefined;
  // The bytes covered by the reads of encoded data that ended no image.
  private failedReads = 0;
  // A position from which on no EI follows white space or has content after it, once a search has read to the end of the stream and found none.
  private unspacedFrom = Number.POSITIVE_INFINITY;

  constructor(bytes: ByteView, held?: HeldCount) {
    this.bytes = bytes;
    this.held = new HeldMirror(held);
    const reserve = (count: number): void => {
      this.held.to(this.held.bytes + count);
    };
    this.whitespace = new RunEnds(bytes, whitespaceContinues, reserve);
    this.scans = new RunEnds(bytes, scanContinues, reserve);
  }

  /** Gives back what the tables took through `held`, when the reader of the stream drops them. */
  release(): void {
    this.held.to(0);
  }

  // Whether an EI token is at `position`: ISO 32000-1:2008, 7.2.2: a token ends at white space, a delimiter or the end of the stream.
  private isEi(position: number): boolean {
    const { bytes } = this;
    return (
      byteAt(bytes, position) === 0x45 && byteAt(bytes, position + 1) === 0x49 && (position + 2 >= bytes.length || !isRegular(byteAt(bytes, position + 2) ?? 0))
    );
  }

  /** The position of the EI token at `from` or after the white space that starts there, or undefined when none follows. */
  eiAfter(from: number): number | undefined {
    const end = this.whitespace.end(from);
    return this.isEi(end) ? end : undefined;
  }

  /**
   * Where the data that starts at `start` ends by the first EI token that ends it: one that follows white space, or directly the end-of-data marker of `text`, `>` for hexadecimal data and `~>` for ASCII base-85 (7.4.2 and 7.4.3), or one that content follows.
   * Where the stream holds none, any other such EI ends it. In ASCII base-85 data, whose digits spell EI, neither that nor content after an EI ends it; undefined where that finds none.
   */
  first(start: number, text: 'hex' | 'ascii85' | undefined): FoundEnd | undefined {
    const { bytes } = this;
    let bare: number | undefined;
    for (let ei = start; ei + 1 < bytes.length; ei++) {
      if (!this.isEi(ei)) {
        continue;
      }
      if (isWhitespace(byteAt(bytes, ei - 1) ?? 0x20)) {
        return { end: Math.max(start, ei - 1), ei };
      }
      if ((text !== undefined && this.closesText(start, ei, text)) || (text !== 'ascii85' && this.contentFollows(ei + 2))) {
        return { end: ei, ei };
      }
      bare ??= ei;
      if (text !== 'ascii85' && start >= this.unspacedFrom) {
        break;
      }
    }
    if (text === 'ascii85') {
      return undefined;
    }
    this.unspacedFrom = Math.min(this.unspacedFrom, start);
    return bare === undefined ? undefined : { end: bare, ei: bare };
  }

  /**
   * Whether the bytes from `from`, after an EI that no white space precedes, read as content rather than as more image data: CONTENT_BYTES of them, or those left, are white space and printable ASCII, up to a string or name after an operator, which can hold any byte.
   * Where white space alone leads to another EI, that one ends the data, whose last bytes are the first.
   */
  private contentFollows(from: number): boolean {
    const { bytes } = this;
    if (this.eiAfter(from) !== undefined) {
      return false;
    }
    let letters = false;
    for (let position = from; position < Math.min(bytes.length, from + CONTENT_BYTES); position++) {
      const byte = byteAt(bytes, position) ?? 0;
      if (letters && (byte === 0x28 || byte === 0x2f)) {
        return true;
      }
      if (!isWhitespace(byte) && (byte < 0x21 || byte > 0x7e)) {
        return false;
      }
      letters ||= (byte >= 0x41 && byte <= 0x5a) || (byte >= 0x61 && byte <= 0x7a);
    }
    return true;
  }

  // Whether the end-of-data marker of the text from `start` ends right before `end`; white space may separate the two characters of `~>`.
  private closesText(start: number, end: number, text: 'hex' | 'ascii85'): boolean {
    const { bytes } = this;
    let position = end - 1;
    if (position < start || byteAt(bytes, position) !== 0x3e) {
      return false;
    }
    if (text === 'hex') {
      return true;
    }
    position--;
    while (position > start && isWhitespace(byteAt(bytes, position) ?? 0)) {
      position--;
    }
    return position >= start && byteAt(bytes, position) === 0x7e;
  }

  // Whether the white space from `start` to the EI at `ei` is what a writer puts between the data and EI, one or two characters such as a line feed or a carriage return and a line feed, and not NUL, which is a sample of 0.
  private separates(start: number, ei: number): boolean {
    const { bytes } = this;
    return ei - start <= 2 && byteAt(bytes, start) !== 0 && byteAt(bytes, ei - 1) !== 0;
  }

  /**
   * Where the data that starts at `start` ends when it has one of `lengths`, ascending, and EI follows it: after white space for the first length that has it so, or else directly; undefined when EI follows none.
   * Samples of 0 are white space too, so of the lengths that lead to the same EI the longest is the one that leaves out the fewest of them; one that ends right at the EI leaves out none, unless all it adds to the length before it is a separator.
   */
  measured(start: number, lengths: ReadonlyArray<number>): FoundEnd | undefined {
    const { bytes } = this;
    let spaced: FoundEnd | undefined;
    let direct: FoundEnd | undefined;
    // The end of the white space looked at last, which leads to no EI: a length that ends inside it leads to none either.
    let passed = 0;
    for (const length of lengths) {
      const end = start + length;
      if (end > (spaced?.ei ?? bytes.length - 1)) {
        break;
      }
      if (spaced !== undefined) {
        if (end < spaced.ei || !this.separates(spaced.end, end)) {
          spaced = { end, ei: spaced.ei };
        }
      } else if (end >= passed) {
        const ei = this.eiAfter(end);
        passed = this.whitespace.end(end);
        if (ei === end) {
          direct ??= { end, ei };
        } else if (ei !== undefined) {
          spaced = { end, ei };
        }
      }
    }
    return spaced ?? direct;
  }

  /**
   * Where the encoded data that starts at `start` ends by the end-of-data marker of its first filter, where an EI follows the marker, with or without white space between them: the end of FlateDecode data's zlib stream (7.4.4, RFC 1950, 2.2), the EOD code of LZWDecode and RunLengthDecode data (7.4.4.2 and 7.4.5) and `~>` for ASCII base-85 text (7.4.3).
   * Undefined for another filter, for data that ends without its marker, and for LZWDecode and RunLengthDecode data whose marker comes after another number of bytes than the image has, which can be the marker of a later image.
   */
  encoded(start: number, parameters: InlineImageParameters, components: SpaceComponents | undefined): FoundEnd | undefined {
    const filter = firstFilter(parameters);
    if (filter === undefined || filter === 'jpeg' || filter === 'hex' || this.failedReads > this.bytes.length * FAILED_READS) {
      return undefined;
    }
    const { end, reached } = this.dataEnd(start, filter, parameters, components);
    if (end !== undefined) {
      const ei = this.eiAfter(end);
      if (ei !== undefined) {
        // As after a JPEG, the one white-space character before EI is left out.
        return { end: Math.max(end, isWhitespace(byteAt(this.bytes, ei - 1) ?? 0) ? ei - 1 : ei), ei };
      }
    }
    this.failedReads += reached - start;
    return undefined;
  }

  private dataEnd(
    start: number,
    filter: 'flate' | 'lzw' | 'run-length' | 'ascii85',
    parameters: InlineImageParameters,
    components: SpaceComponents | undefined,
  ): DataEnd {
    const { bytes } = this;
    if (filter === 'ascii85') {
      return ascii85DataEnd(bytes, start);
    }
    if (filter === 'flate') {
      const data = this.whileHeld(() => deflateDataEnd(bytes, start));
      // The Adler-32 trailer of 4 bytes, which some writers leave out.
      return data.end !== undefined && this.eiAfter(data.end + 4) !== undefined ? { ...data, end: data.end + 4 } : data;
    }
    const data = filter === 'lzw' ? this.whileHeld(() => lzwDataEnd(bytes, start, earlyChange(parameters))) : runLengthDataEnd(bytes, start);
    const only = parameters.get('Filter');
    // With another filter after it, or a predictor's rows (7.4.4.4), the filter gives another number of bytes than the samples have.
    const lengths = (only?.kind === 'array' && only.items.length > 1) || parameters.has('DecodeParms') ? [] : sampleLengths(parameters, components);
    return lengths.length === 0 || lengths.includes(data.decoded) ? data : { ...data, end: undefined };
  }

  // Runs a read of encoded data with DATA_END_BYTES taken for what it holds.
  private whileHeld<T>(read: () => T): T {
    const kept = this.held.bytes;
    this.held.to(kept + DATA_END_BYTES);
    try {
      return read();
    } finally {
      this.held.to(kept);
    }
  }

  /**
   * The position of the EI after the JPEG that starts at `start`, or undefined when the bytes are not a JPEG whose markers lead to an EOI that EI follows, with or without white space between them.
   * The markers are followed as `jpegEoiEnd` follows them, so that bytes inside a COM segment or the scan data never end it.
   */
  jpegEi(start: number): number | undefined {
    if (!startsJpeg(this.bytes, start)) {
      return undefined;
    }
    const found = this.eiAfterEoi(start + 2, false);
    if (found === undefined) {
      // The same walk again, which notes each position it passes: a list of them would hold a number for each fill byte or RSTm.
      this.eiAfterEoi(start + 2, true);
    }
    return found;
  }

  // Follows the markers from `from` to an EOI and the EI after it; undefined where they lead to none, or to a position an earlier walk failed from. With `failing`, each position passed is recorded as one a walk fails from.
  private eiAfterEoi(from: number, failing: boolean): number | undefined {
    const end = jpegEoiEnd(
      this.bytes,
      from,
      scan => this.scans.end(scan),
      position => {
        if (this.failedFrom(position)) {
          return false;
        }
        if (failing) {
          this.fail(position);
        }
        return true;
      },
    );
    return end === undefined ? undefined : this.eiAfter(end);
  }

  private emptyRecord(): Uint8Array {
    this.held.to(this.held.bytes + Math.ceil(this.bytes.length / 8) + 1);
    return new Uint8Array(Math.ceil(this.bytes.length / 8) + 1);
  }

  private failedFrom(position: number): boolean {
    return this.failed !== undefined && ((this.failed[position >> 3] ?? 0) & (1 << (position & 7))) !== 0;
  }

  private fail(position: number): void {
    const failed = (this.failed ??= this.emptyRecord());
    failed[position >> 3] = (failed[position >> 3] ?? 0) | (1 << (position & 7));
  }
}

/**
 * Whether the data of an inline image, `length` bytes from `start` in its stream, ends where every renderer ends it: no E followed by I lies in it, EI follows it, with or without white space between them, and white space, `/`, `<` or the end of the stream follows the EI; MuPDF does not end it at an EI before another delimiter.
 * 8.9.7 does not say how the end of the data is found. Ghostscript 10.05.1, MuPDF 1.25.1 and Poppler 25.03 end `ID AEI` at that EI, and paint what follows.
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
  if (byteAt(stream, position) !== 0x45 || byteAt(stream, position + 1) !== 0x49) {
    return false;
  }
  const after = byteAt(stream, position + 2);
  return after === undefined || isWhitespace(after) || after === 0x2f || after === 0x3c;
};

interface InlineImageExtent {
  readonly start: number;
  readonly end: number;
}

// ISO 32000-1:2008, 8.9.7: "Unless the image uses ASCIIHexDecode or ASCII85Decode as one of its filters, the ID operator shall be followed by a single white-space character, and the next character shall be interpreted as the first byte of image data."
/**
 * Where in the lexer's source the data of an inline image starts and ends, for one whose parameters the lexer has just read up to and including ID; it leaves the lexer after the EI that ends the image.
 * Unfiltered data is measured from width, height, components and bits per component, so that an EI sequence inside the samples does not end it, when EI follows the measured length, with or without white space between them. Where the parameters do not give the number of components, as for a space the ColorSpace resources name, that is the length for the number `components` gives, or without one for 1, 2, 3 or 4.
 * Data whose first filter is DCTDecode ends before the white-space character that precedes the EI after the JPEG's EOI marker, or at EOI when none does, so that an EI sequence inside a COM segment or the scan data does not end it, when EI follows EOI.
 * Data whose first filter is FlateDecode, LZWDecode, RunLengthDecode or ASCII85Decode ends likewise after that filter's own end-of-data marker when EI follows it (`InlineImageEnds.encoded`).
 * Other data, and data that these do not end, ends by the first EI that follows white space or the text's end-of-data marker, or that content follows, or where there is none by the first other EI (`InlineImageEnds.first`).
 */
export const inlineImageExtent = (
  lexer: Lexer,
  operands: ReadonlyArray<PdfDirectObject>,
  ends: InlineImageEnds,
  components?: SpaceComponents,
): InlineImageExtent => {
  const { source: bytes } = lexer;
  const start = inlineImageStart(lexer);
  const measured = ends.measured(start, unfilteredImageLengths(operands, components));
  if (measured !== undefined) {
    lexer.seek(measured.ei + 2);
    return { start, end: measured.end };
  }
  const parameters = inlineImageParameters(operands);
  const filter = firstFilter(parameters);
  const jpeg = filter === 'jpeg' ? ends.jpegEi(start) : undefined;
  if (jpeg !== undefined) {
    lexer.seek(jpeg + 2);
    return { start, end: isWhitespace(byteAt(bytes, jpeg - 1) ?? 0) ? jpeg - 1 : jpeg };
  }
  const found = ends.encoded(start, parameters, components) ?? ends.first(start, filter === 'hex' || filter === 'ascii85' ? filter : undefined);
  if (found !== undefined) {
    lexer.seek(found.ei + 2);
    return { start, end: found.end };
  }
  lexer.seek(bytes.length);
  return { start, end: bytes.length };
};

/** The first stored image byte after ID and its white space (ISO 32000-1:2008, 8.9.7). */
const inlineImageStart = (lexer: Lexer): number =>
  Math.min(lexer.source.length, lexer.position + (isWhitespace(byteAt(lexer.source, lexer.position) ?? 0) ? 1 : 0));
