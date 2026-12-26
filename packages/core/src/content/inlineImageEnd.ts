import type { DecodeContext, FilterStep } from '../filter/decodeStream.ts';
import type { PdfDirectObject } from '../object/pdfObject.ts';
import type { ByteView } from '../object/spanView.ts';
import type { StreamBytes } from '../object/streamBytes.ts';
import type { InlineImageParameters } from './inlineImageParameters.ts';

import { ParseError } from '../error/parseError.ts';
import { UnsupportedFeatureError } from '../error/unsupportedFeatureError.ts';
import { decodeWithEnds, MAX_FILTER_ENTRIES } from '../filter/decodeStream.ts';
import { numberOf } from '../object/objectValues.ts';
import { PdfDictionaryEntries } from '../object/pdfDictionaryEntries.ts';
import { pdfArray, pdfName } from '../object/pdfObject.ts';
import { byteAt, byteRange, byteView } from '../object/spanView.ts';
import { isWhitespace } from '../parse/characterClass.ts';

import { endsAtFirstEi, isRestart, MARKER, scanContinues } from './inlineImageData.ts';
import { inlineImageParameters } from './inlineImageParameters.ts';

const hasEi = (bytes: ByteView): boolean => {
  for (let index = 0; index + 1 < bytes.length; index++) {
    if (byteAt(bytes, index) === 0x45 && byteAt(bytes, index + 1) === 0x49) {
      return true;
    }
  }
  return false;
};

const onlyWhitespace = (bytes: ByteView, from: number): boolean => {
  for (let index = from; index < bytes.length; index++) {
    if (!isWhitespace(byteAt(bytes, index) ?? 0)) {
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
const reading = (parameters: InlineImageParameters, space: InlineImageSpace): Reading => {
  const mask = parameters.get('ImageMask');
  // Ghostscript and Poppler end the data of an image whose ImageMask is not a boolean at the first EI, and MuPDF reads it by a length or draws nothing.
  if (mask !== undefined && mask.kind !== 'boolean') {
    return { kind: 'differs' };
  }
  const width = parameters.get('Width');
  const height = parameters.get('Height');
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
  const bits = parameters.get('BitsPerComponent');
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
export const jpegEnd = (bytes: ByteView): number | undefined => {
  if (byteAt(bytes, 0) !== MARKER || byteAt(bytes, 1) !== 0xd8) {
    return undefined;
  }
  let position = 2;
  while (position + 1 < bytes.length && byteAt(bytes, position) === MARKER) {
    const code = byteAt(bytes, position + 1) ?? 0;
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
    const length = (byteAt(bytes, position + 2) ?? 0) * 256 + (byteAt(bytes, position + 3) ?? 0);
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
export const ccittEnd = (bytes: ByteView, k: number): number | undefined => {
  const count = k < 0 ? 2 : 6;
  const tag = k > 0 ? 1 : 0;
  const total = bytes.length * 8;
  let zeros = 0;
  let runStart = 0;
  let lastEnd = -1;
  let streak = 0;
  for (let index = 0; index < total; index++) {
    if ((((byteAt(bytes, index >> 3) ?? 0) >> (7 - (index & 7))) & 1) === 0) {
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
const endsAtMarker = (step: FilterStep): boolean => step.end !== undefined && onlyWhitespace(byteView(step.input), step.end);

/**
 * Whether Ghostscript 10.05.1, MuPDF 1.25.1 and Poppler 25.03 all end the data of an inline image where this does: `length` bytes from `start` in its stream, which EI follows, with or without white space between them.
 * 8.9.7 does not say how the end is found. All three read unfiltered data by the length the parameters give, and decode filtered data, where Ghostscript then runs what follows each filter's end-of-data marker as operators up to EI, and MuPDF and Poppler, which stop decoding once they have the samples the image needs, skip to the next EI.
 * So unfiltered data has that length; filtered data decodes, through filters this implements, to each filter's end-of-data marker with only white space after it, and, where an E followed by I lies in it, to no more samples than the image needs; data whose first filter is DCTDecode ends at its EOI marker; and CCITTFaxDecode data, which this does not decode, has no E followed by I in it and ends at its EOFB or RTC marker, or is group 4 data without EOFB, which all three read to EI.
 * Inside an outermost ASCIIHexDecode or ASCII85Decode layer, which ends at its own EOD marker, a filter without an end-of-data marker of its own ends with the layer, and an E followed by I in the layer's text does not end CCITTFaxDecode data.
 * For parameters all three refuse, all three end the data at the first EI, which this reads alike where no E followed by I lies in it; for parameters they read differently, and for filters this does not implement, no data ends alike.
 * The data's length and what decoding it costs are charged to `context`. A decode that runs out of the operation's budget or exceeds maxDecodedBytes throws ResourceLimitError, except when the sample-count check already finds that renderers disagree.
 */
export const endsWhereRenderersEnd = (
  stream: ByteView,
  start: number,
  data: StreamBytes,
  operands: ReadonlyArray<PdfDirectObject>,
  space: InlineImageSpace,
  context: DecodeContext,
): boolean => {
  // The data is read a bounded number of times below, besides what decoding it charges.
  const length = data.byteLength;
  context.meter.charge(length);
  const parameters = inlineImageParameters(operands);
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
  const filter = parameters.get('Filter');
  const filters = filter?.kind === 'array' ? filter.items : filter === undefined ? [] : [filter];
  if (filters.length === 0) {
    return length === found.length;
  }
  const parms = parameters.get('DecodeParms');
  // A Filter or DecodeParms array longer than a decode reads is one this does not implement.
  if (filters.length > MAX_FILTER_ENTRIES || (parms?.kind === 'array' && parms.items.length > MAX_FILTER_ENTRIES)) {
    return false;
  }
  const names = filters.flatMap(item => {
    const name = item.kind === 'name' ? INLINE_FILTERS.get(latin1(item.bytes)) : undefined;
    return name === undefined ? [] : [pdfName(name)];
  });
  // Ghostscript and Poppler end the data of an image whose filter none of them implements at the first EI, and MuPDF reads past it.
  if (names.length !== filters.length) {
    return false;
  }
  const [outer] = names;
  const dictionary = new PdfDictionaryEntries([[pdfName('Filter').bytes, filter?.kind === 'array' || outer === undefined ? pdfArray(names) : outer]]);
  if (parms !== undefined) {
    dictionary.set(pdfName('DecodeParms').bytes, parms);
  }
  // ISO 32000-1:2008, 7.4.2 and 7.4.3: the text of an outermost ASCIIHexDecode or ASCII85Decode layer ends at its own EOD marker, and so does what the filters inside it read.
  const outerName = outer === undefined ? '' : latin1(outer.bytes);
  const inText = outerName === 'ASCIIHexDecode' || outerName === 'ASCII85Decode';
  // The renderers decode from the stream, where the white-space character the data leaves out before EI may be the last byte of the encoded data.
  const stored = byteRange(stream, start, start + length + (isWhitespace(byteAt(stream, start + length) ?? 0x45) ? 1 : 0));
  const encoded = byteView(stored);
  let steps: ReturnType<typeof decodeWithEnds>;
  try {
    // MuPDF and Poppler stop decoding once they have the samples the image needs and skip to the next E followed by I, which ends the data elsewhere than Ghostscript only where such a pair lies in it; so more samples than the image needs are refused only there.
    steps = decodeWithEnds({ kind: 'stream', dictionary, data: stored }, context, hasEi(encoded) ? found.length : undefined);
  } catch (error: unknown) {
    if (error instanceof ParseError || error instanceof UnsupportedFeatureError) {
      return false;
    }
    throw error;
  }
  // A filter inside such a layer that has no end-of-data marker of its own ends where the layer does.
  if (steps === undefined || !steps.steps.every((step, index) => endsAtMarker(step) || (inText && index > 0 && step.end === undefined))) {
    return false;
  }
  const [image, ...after] = steps.remainingFilters;
  if (image === undefined) {
    return true;
  }
  const input = byteView(steps.steps.at(-1)?.data ?? stored);
  if (after.length > 0) {
    return false;
  }
  if (image.name === 'DCTDecode') {
    const end = jpegEnd(input);
    return end !== undefined && onlyWhitespace(input, end);
  }
  // An E followed by I in CCITTFaxDecode data written in the content stream as it is can end it early; in the text of an ASCII layer the layer's EOD marker ends it.
  if (image.name !== 'CCITTFaxDecode' || (!inText && hasEi(encoded))) {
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
