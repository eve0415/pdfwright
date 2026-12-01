import type { DecodeContext, FilterOutput } from '../filter/decodeStream.ts';
import type { PdfDirectObject } from '../object/pdfObject.ts';
import type { Lexer } from '../parse/lexer.ts';

import { ParseError } from '../error/parseError.ts';
import { ResourceLimitError } from '../error/resourceLimitError.ts';
import { UnsupportedFeatureError } from '../error/unsupportedFeatureError.ts';
import { decodeWithEnds } from '../filter/decodeStream.ts';
import { numberOf } from '../font/fontValues.ts';
import { PdfDictionaryEntries } from '../object/pdfDictionaryEntries.ts';
import { pdfArray, pdfName } from '../object/pdfObject.ts';
import { isWhitespace } from '../parse/characterClass.ts';

const inlineParameter = (values: ReadonlyArray<PdfDirectObject>, names: ReadonlyArray<string>): PdfDirectObject | undefined => {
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
const unfilteredImageLength = (parameters: ReadonlyArray<PdfDirectObject>): number | undefined => {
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
  private readonly bytes: Uint8Array;
  // Whether the run continues past `position`.
  private readonly continues: (bytes: Uint8Array, position: number) => boolean;
  private table: Int32Array | undefined = undefined;

  constructor(bytes: Uint8Array, continues: (bytes: Uint8Array, position: number) => boolean) {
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

const whitespaceContinues = (bytes: Uint8Array, position: number): boolean => isWhitespace(bytes[position] ?? 0);

// ITU-T T.81 (1992), B.1.1.5: entropy-coded data runs to the next marker that is not a stuffed 0xFF00 or an RSTm; the last byte of the stream cannot start a marker.
const scanContinues = (bytes: Uint8Array, position: number): boolean =>
  position + 1 < bytes.length && !(bytes[position] === MARKER && bytes[position + 1] !== 0 && !isRestart(bytes[position + 1] ?? 0));

/**
 * What the searches for the ends of one content stream's inline images learn, so that together they stay linear in the stream's length: where white-space runs and JPEG scan data end, and the marker positions from which a JPEG walk found no end.
 * A walk from a marker position always ends the same way, so a later walk that reaches a position an earlier walk failed from stops there.
 * The tables take at most 4 bytes per 64 bytes of the stream each, and the record of failed walks one bit per byte, each allocated only when first needed.
 */
export class InlineImageEnds {
  private readonly bytes: Uint8Array;
  private readonly whitespace: RunEnds;
  private readonly scans: RunEnds;
  private failed: Uint8Array | undefined = undefined;

  constructor(bytes: Uint8Array) {
    this.bytes = bytes;
    this.whitespace = new RunEnds(bytes, whitespaceContinues);
    this.scans = new RunEnds(bytes, scanContinues);
  }

  /** The position of the EI that the white space starting at `from` leads to, followed by white space or the end of the stream, or undefined when no white space or no such EI follows. */
  eiAfter(from: number): number | undefined {
    const { bytes } = this;
    const end = this.whitespace.end(from);
    return end > from && bytes[end] === 0x45 && bytes[end + 1] === 0x49 && (end + 2 >= bytes.length || isWhitespace(bytes[end + 2] ?? 0)) ? end : undefined;
  }

  /**
   * The position of the EI after the JPEG that starts at `start`, or undefined when the bytes are not a JPEG whose markers lead to an EOI that white space and EI follow.
   * Marker segments are skipped by their length (ITU-T T.81 (1992), B.1.1.4) and entropy-coded data up to the next marker (B.1.1.5), so that bytes inside a COM segment or the scan data never end it.
   */
  jpegEi(start: number): number | undefined {
    const { bytes } = this;
    if (bytes[start] !== MARKER || bytes[start + 1] !== 0xd8) {
      return undefined;
    }
    const markers: Array<number> = [];
    let position = start + 2;
    let found: number | undefined;
    while (position + 1 < bytes.length && !this.failedFrom(position)) {
      markers.push(position);
      const code = bytes[position + 1] ?? 0;
      if (bytes[position] !== MARKER) {
        break;
      }
      if (code === 0xd9) {
        found = this.eiAfter(position + 2);
        break;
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
      const length = (bytes[position + 2] ?? 0) * 256 + (bytes[position + 3] ?? 0);
      if (position + 3 >= bytes.length || length < 2) {
        break;
      }
      position += 2 + length;
      if (code === 0xda && position < bytes.length) {
        position = this.scans.end(position);
      }
    }
    if (found === undefined) {
      this.fail(markers);
    }
    return found;
  }

  private failedFrom(position: number): boolean {
    return this.failed !== undefined && ((this.failed[position >> 3] ?? 0) & (1 << (position & 7))) !== 0;
  }

  private fail(markers: ReadonlyArray<number>): void {
    const failed = (this.failed ??= new Uint8Array(Math.ceil(this.bytes.length / 8) + 1));
    for (const position of markers) {
      failed[position >> 3] = (failed[position >> 3] ?? 0) | (1 << (position & 7));
    }
  }
}

/**
 * Whether the data of an inline image, `length` bytes from `start` in its stream, ends where every renderer ends it: no E followed by I lies in it, white space follows it, EI follows that white space, and white space or the end of the stream follows the EI.
 * 8.9.7 does not say how the end of the data is found. `inlineImageData` measures unfiltered data and passes an EI that white space does not surround; Ghostscript 10.05.1, MuPDF 1.25.1 and Poppler 25.03 end `ID AEI` at that EI, and paint what follows.
 * The bytes read are those of the data and of the white space after it, so that the images of a stream are read once between them.
 */
export const endsAtFirstEi = (stream: Uint8Array, start: number, length: number): boolean => {
  const end = start + length;
  for (let index = start; index + 1 < end; index++) {
    if (stream[index] === 0x45 && stream[index + 1] === 0x49) {
      return false;
    }
  }
  let position = end;
  while (position < stream.length && isWhitespace(stream[position] ?? 0)) {
    position++;
  }
  return (
    position > end && stream[position] === 0x45 && stream[position + 1] === 0x49 && (position + 2 >= stream.length || isWhitespace(stream[position + 2] ?? 0))
  );
};

const hasEi = (bytes: Uint8Array): boolean => {
  for (let index = 0; index + 1 < bytes.length; index++) {
    if (bytes[index] === 0x45 && bytes[index + 1] === 0x49) {
      return true;
    }
  }
  return false;
};

const onlyWhitespace = (bytes: Uint8Array, from: number): boolean => {
  for (let index = from; index < bytes.length; index++) {
    if (!isWhitespace(bytes[index] ?? 0)) {
      return false;
    }
  }
  return true;
};

/** What the colour space of an inline image that is not an image mask gives: its number of components, or why it gives none. */
export type InlineImageSpace =
  | { readonly kind: 'components'; readonly count: number }
  | { readonly kind: 'absent' }
  | { readonly kind: 'pattern' }
  | { readonly kind: 'unnamed' }
  | { readonly kind: 'unknown' };

// How Ghostscript 10.05.1, MuPDF 1.25.1 and Poppler 25.03 find the end of an inline image's data from its parameters: all three by the length the parameters give, all three at the first EI as for parameters they all refuse, or not alike.
type Reading = { readonly kind: 'length'; readonly length: number } | { readonly kind: 'first-ei' } | { readonly kind: 'differs' };

const integral = (value: PdfDirectObject | undefined): number | undefined => {
  const number = numberOf(value);
  return number !== undefined && Number.isInteger(number) ? number : undefined;
};

// The readings each class was seen to give, a trap of operators placed inside the data or after its length telling them apart.
const reading = (parameters: ReadonlyArray<PdfDirectObject>, space: InlineImageSpace): Reading => {
  const mask = inlineParameter(parameters, ['IM', 'ImageMask']);
  // Ghostscript and Poppler end the data of an image whose ImageMask is not a boolean at the first EI, and MuPDF reads it by a length or draws nothing.
  if (mask !== undefined && mask.kind !== 'boolean') {
    return { kind: 'differs' };
  }
  const width = inlineParameter(parameters, ['W', 'Width']);
  const height = inlineParameter(parameters, ['H', 'Height']);
  // All three refuse an image without a positive width and height, and end its data at the first EI.
  const across = numberOf(width);
  const down = numberOf(height);
  if (across === undefined || down === undefined || across <= 0 || down <= 0) {
    return { kind: 'first-ei' };
  }
  // MuPDF rounds a width of 8.5 up to 9 columns, and Ghostscript and Poppler cut it to 8; all three read 8.0 as 8.
  const columns = integral(width);
  const rows = integral(height);
  if (columns === undefined || rows === undefined) {
    return { kind: 'differs' };
  }
  const bits = inlineParameter(parameters, ['BPC', 'BitsPerComponent']);
  let components = 1;
  let perComponent = 1;
  if (mask?.kind === 'boolean' && mask.value) {
    // 8.9.6.2: an image mask has 1 bit a sample; for any other value Ghostscript and Poppler end the data at the first EI, and MuPDF reads it by its length.
    if (bits !== undefined && integral(bits) !== 1) {
      return { kind: 'differs' };
    }
  } else {
    // Poppler ends the data at the first EI where BitsPerComponent is absent or written as a real, where the others read it by a length; all three do for 31 bits or more, and they differ for the counts 8.9.5.1 does not allow below that.
    if (bits?.kind !== 'integer') {
      return { kind: 'differs' };
    }
    if (bits.value >= 31) {
      return { kind: 'first-ei' };
    }
    if (![1, 2, 4, 8, 16].includes(bits.value)) {
      return { kind: 'differs' };
    }
    perComponent = bits.value;
    // Without a colour space Poppler ends the data at the first EI and Ghostscript draws nothing; with a Pattern space Ghostscript and Poppler end it at the first EI and MuPDF reads it by its length. All three end it there for a name that is neither a family nor a resource.
    if (space.kind === 'absent' || space.kind === 'pattern') {
      return { kind: 'differs' };
    }
    if (space.kind !== 'components') {
      return { kind: 'first-ei' };
    }
    components = space.count;
  }
  // ISO 32000-1:2008, 8.9.3 pads each sample row to a byte boundary.
  const length = Math.ceil((columns * components * perComponent) / 8) * rows;
  return Number.isSafeInteger(length) ? { kind: 'length', length } : { kind: 'differs' };
};

// ISO 32000-1:2008, 8.9.7, Table 94 abbreviates the filters an inline image may use.
const INLINE_FILTERS: ReadonlyMap<string, string> = new Map([
  ['AHx', 'ASCIIHexDecode'],
  ['A85', 'ASCII85Decode'],
  ['LZW', 'LZWDecode'],
  ['Fl', 'FlateDecode'],
  ['RL', 'RunLengthDecode'],
  ['CCF', 'CCITTFaxDecode'],
  ['DCT', 'DCTDecode'],
  ['ASCIIHexDecode', 'ASCIIHexDecode'],
  ['ASCII85Decode', 'ASCII85Decode'],
  ['LZWDecode', 'LZWDecode'],
  ['FlateDecode', 'FlateDecode'],
  ['RunLengthDecode', 'RunLengthDecode'],
  ['CCITTFaxDecode', 'CCITTFaxDecode'],
  ['DCTDecode', 'DCTDecode'],
]);

const latin1 = (bytes: Uint8Array): string => new TextDecoder('latin1').decode(bytes);

/**
 * The offset after the EOI marker of the JPEG at the start of `bytes`, or undefined when the bytes are not a JPEG whose markers lead to one.
 * Marker segments are skipped by their length (ITU-T T.81 (1992), B.1.1.4) and entropy-coded data up to the next marker that is not a stuffed 0xFF00 or an RSTm (B.1.1.5), each byte read once.
 */
export const jpegEnd = (bytes: Uint8Array): number | undefined => {
  if (bytes[0] !== MARKER || bytes[1] !== 0xd8) {
    return undefined;
  }
  let position = 2;
  while (position + 1 < bytes.length && bytes[position] === MARKER) {
    const code = bytes[position + 1] ?? 0;
    if (code === 0xd9) {
      return position + 2;
    }
    // B.1.1.2: "Any marker may optionally be preceded by any number of fill bytes".
    if (code === MARKER) {
      position++;
      continue;
    }
    if (code === 0x01 || isRestart(code)) {
      position += 2;
      continue;
    }
    const length = (bytes[position + 2] ?? 0) * 256 + (bytes[position + 3] ?? 0);
    if (position + 3 >= bytes.length || length < 2) {
      return undefined;
    }
    position += 2 + length;
    if (code === 0xda) {
      while (position < bytes.length && scanContinues(bytes, position)) {
        position++;
      }
    }
  }
  return undefined;
};

/**
 * The offset after the byte that holds the end of the marker that ends CCITT data encoded with `k` (ISO 32000-1:2008, 7.4.6, Table 11), or undefined where none comes: EOFB, two EOL codes, for group 4 (ITU-T T.6 (1988), 2.4.3), and RTC, six EOL codes each followed by a tag bit where `k` is positive, otherwise (ITU-T T.4 (2003), 4.1.4 and 4.2.4).
 * An EOL is eleven 0 bits and a 1, which fill bits may lengthen; no other code has more than seven 0 bits in a row, so the codes of the marker are the first EOLs that follow one another.
 * Each bit is read once.
 */
export const ccittEnd = (bytes: Uint8Array, k: number): number | undefined => {
  const count = k < 0 ? 2 : 6;
  const tag = k > 0 ? 1 : 0;
  const total = bytes.length * 8;
  let zeros = 0;
  let runStart = 0;
  let lastEnd = -1;
  let streak = 0;
  for (let index = 0; index < total; index++) {
    if ((((bytes[index >> 3] ?? 0) >> (7 - (index & 7))) & 1) === 0) {
      zeros++;
      continue;
    }
    if (zeros >= 11) {
      streak = streak > 0 && runStart === lastEnd ? streak + 1 : 1;
      index += tag;
      lastEnd = index + 1;
      if (streak === count) {
        return lastEnd <= total ? Math.ceil(lastEnd / 8) : undefined;
      }
    }
    zeros = 0;
    runStart = index + 1;
  }
  return undefined;
};

// Whether one filter's input ends at its end-of-data marker, with only white space after it.
const endsAtMarker = (step: FilterOutput & { readonly input: Uint8Array }): boolean => step.end !== undefined && onlyWhitespace(step.input, step.end);

/**
 * Whether Ghostscript 10.05.1, MuPDF 1.25.1 and Poppler 25.03 all end the data of an inline image where this does: `length` bytes from `start` in its stream, which white space and EI follow.
 * 8.9.7 does not say how the end is found. All three read unfiltered data by the length the parameters give, and decode filtered data, where Ghostscript then runs what follows each filter's end-of-data marker as operators up to EI, and MuPDF and Poppler, which stop decoding once they have the samples the image needs, skip to the next EI.
 * So unfiltered data has that length; filtered data decodes, through filters this implements, to each filter's end-of-data marker with only white space after it, and to no more samples than the image needs; data whose first filter is DCTDecode ends at its EOI marker; and CCITTFaxDecode data, which this does not decode, has no E followed by I in it and ends at its EOFB or RTC marker, or is group 4 data without EOFB, which all three read to EI.
 * For parameters all three refuse, all three end the data at the first EI, which this reads alike where no E followed by I lies in it; for parameters they read differently, and for filters this does not implement, no data ends alike.
 * The data's length and what decoding it costs are charged to `context`, and an operation budget running out is thrown.
 */
export const endsWhereRenderersEnd = (
  stream: Uint8Array,
  start: number,
  length: number,
  parameters: ReadonlyArray<PdfDirectObject>,
  space: InlineImageSpace,
  context: DecodeContext,
): boolean => {
  // The data is read a bounded number of times below, besides what decoding it charges.
  context.meter.charge(length);
  const data = stream.subarray(start, start + length);
  const found = reading(parameters, space);
  if (found.kind === 'differs') {
    return false;
  }
  if (found.kind === 'first-ei') {
    return endsAtFirstEi(stream, start, length);
  }
  if (!endsAtFirstEi(stream, start + length, 0)) {
    return false;
  }
  const filter = inlineParameter(parameters, ['F', 'Filter']);
  const filters = filter?.kind === 'array' ? filter.items : filter === undefined ? [] : [filter];
  if (filters.length === 0) {
    return length === found.length;
  }
  const names = filters.flatMap(item => {
    const name = item.kind === 'name' ? INLINE_FILTERS.get(latin1(item.bytes)) : undefined;
    return name === undefined ? [] : [pdfName(name)];
  });
  // Ghostscript and Poppler end the data of an image whose filter none of them implements at the first EI, and MuPDF reads past it.
  if (names.length !== filters.length) {
    return false;
  }
  const dictionary = new PdfDictionaryEntries([[pdfName('Filter').bytes, pdfArray(names)]]);
  const parms = inlineParameter(parameters, ['DP', 'DecodeParms']);
  if (parms !== undefined) {
    dictionary.set(pdfName('DecodeParms').bytes, parms);
  }
  let steps: ReturnType<typeof decodeWithEnds>;
  try {
    steps = decodeWithEnds({ kind: 'stream', dictionary, data }, context, found.length);
  } catch (error: unknown) {
    if (
      error instanceof ParseError ||
      error instanceof UnsupportedFeatureError ||
      (error instanceof ResourceLimitError && error.reason === 'max-decoded-bytes')
    ) {
      return false;
    }
    throw error;
  }
  if (!steps.steps.every(endsAtMarker)) {
    return false;
  }
  const [image, ...after] = steps.remainingFilters;
  if (image === undefined) {
    return true;
  }
  const input = steps.steps.at(-1)?.data ?? data;
  if (after.length > 0) {
    return false;
  }
  if (image.name === 'DCTDecode') {
    const end = jpegEnd(input);
    return end !== undefined && onlyWhitespace(input, end);
  }
  if (image.name !== 'CCITTFaxDecode' || hasEi(data)) {
    return false;
  }
  // ISO 32000-1:2008, 7.4.6, Table 11: K defaults to 0 and EndOfBlock to true. Without EndOfBlock the data ends after Rows rows, which this does not decode, and Ghostscript runs what follows them as operators.
  const k = image.parameters?.get(pdfName('K').bytes);
  const endOfBlock = image.parameters?.get(pdfName('EndOfBlock').bytes);
  if ((k !== undefined && k.kind !== 'integer') || (endOfBlock?.kind === 'boolean' && !endOfBlock.value)) {
    return false;
  }
  const encoding = k?.kind === 'integer' ? k.value : 0;
  const end = ccittEnd(input, encoding);
  // Group 4 data without EOFB all three read to EI; Ghostscript runs what follows other data that has no RTC.
  return end === undefined ? encoding < 0 : onlyWhitespace(input, end);
};

// ISO 32000-1:2008, 8.9.7: "Unless the image uses ASCIIHexDecode or ASCII85Decode as one of its filters, the ID operator shall be followed by a single white-space character, and the next character shall be interpreted as the first byte of image data."
/**
 * Reads the data of an inline image whose parameters the lexer has just read up to and including ID, and leaves the lexer after the EI that ends it.
 * Unfiltered data is measured from width, height, components and bits per component, so that an EI sequence inside the samples does not end it, when white space and EI follow the measured length.
 * Data whose first filter is DCTDecode ends before the white-space character that precedes the EI after the JPEG's EOI marker, so that an EI sequence inside a COM segment or the scan data does not end it, when white space and EI follow EOI.
 * Other data, and data that these do not end, ends before the white-space character that precedes the first EI between white-space characters.
 */
export const inlineImageData = (lexer: Lexer, parameters: ReadonlyArray<PdfDirectObject>, ends: InlineImageEnds): Uint8Array => {
  const { bytes } = lexer;
  const start = lexer.position + (isWhitespace(bytes[lexer.position] ?? 0) ? 1 : 0);
  const length = unfilteredImageLength(parameters);
  const exact = length === undefined || start + length >= bytes.length ? undefined : ends.eiAfter(start + length);
  if (exact !== undefined && length !== undefined) {
    lexer.seek(exact + 2);
    return bytes.subarray(start, start + length);
  }
  const jpeg = firstFilterIsDct(parameters) ? ends.jpegEi(start) : undefined;
  if (jpeg !== undefined) {
    lexer.seek(jpeg + 2);
    return bytes.subarray(start, jpeg - 1);
  }
  for (let position = start; position + 1 < bytes.length; position++) {
    if (
      bytes[position] === 0x45 &&
      bytes[position + 1] === 0x49 &&
      isWhitespace(bytes[position - 1] ?? 0x20) &&
      (position + 2 >= bytes.length || isWhitespace(bytes[position + 2] ?? 0x20))
    ) {
      lexer.seek(position + 2);
      return bytes.subarray(start, Math.max(start, position - 1));
    }
  }
  lexer.seek(bytes.length);
  return bytes.subarray(start);
};
