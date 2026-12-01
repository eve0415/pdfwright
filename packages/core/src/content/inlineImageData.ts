import type { PdfDirectObject } from '../object/pdfObject.ts';
import type { Lexer } from '../parse/lexer.ts';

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

const exactInlineEnd = (bytes: Uint8Array, start: number, length: number): number | undefined => {
  if (start + length >= bytes.length) {
    return undefined;
  }
  let end = start + length;
  while (end < bytes.length && isWhitespace(bytes[end] ?? 0)) {
    end++;
  }
  return end > start + length && bytes[end] === 0x45 && bytes[end + 1] === 0x49 && (end + 2 >= bytes.length || isWhitespace(bytes[end + 2] ?? 0))
    ? end + 2
    : undefined;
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

/** Bytes the JPEG walks of one content stream may still visit, so that walks that fail cannot together visit more than the stream's length. */
export interface JpegWalkBudget {
  remaining: number;
}

/**
 * The end of the JPEG that starts at `start`, after its EOI marker, or undefined when the bytes are not a JPEG that ends within them and within `budget`, which is charged the bytes walked.
 * Marker segments are skipped by their length (ITU-T T.81 (1992), B.1.1.4) and entropy-coded data up to the next marker that is not a stuffed 0xFF00 or an RSTm (B.1.1.5), so that bytes inside a COM segment or the scan data never end it.
 */
const jpegEnd = (bytes: Uint8Array, start: number, budget: JpegWalkBudget): number | undefined => {
  const limit = Math.min(bytes.length, start + budget.remaining);
  let position = start + 2;
  let end: number | undefined;
  if (bytes[start] === MARKER && bytes[start + 1] === 0xd8) {
    while (position + 1 < limit) {
      const code = bytes[position + 1] ?? 0;
      if (bytes[position] !== MARKER) {
        break;
      }
      if (code === 0xd9) {
        end = position + 2;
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
      if (position + 3 >= limit || length < 2) {
        break;
      }
      position += 2 + length;
      if (code === 0xda) {
        while (position + 1 < limit && !(bytes[position] === MARKER && bytes[position + 1] !== 0 && !isRestart(bytes[position + 1] ?? 0))) {
          position++;
        }
      }
    }
  }
  // The walk has read up to the two bytes of the marker it stopped at.
  budget.remaining -= Math.min(position + 2, limit) - start;
  return end;
};

// ISO 32000-1:2008, 8.9.7: "Unless the image uses ASCIIHexDecode or ASCII85Decode as one of its filters, the ID operator shall be followed by a single white-space character, and the next character shall be interpreted as the first byte of image data."
/**
 * Reads the data of an inline image whose parameters the lexer has just read up to and including ID, and leaves the lexer after the EI that ends it.
 * Unfiltered data is measured from width, height, components and bits per component, so that an EI sequence inside the samples does not end it.
 * Data whose first filter is DCTDecode ends at the first EI between white-space characters after the JPEG's EOI marker, so that an EI sequence inside a COM segment or the scan data does not end it; when the JPEG's markers cannot be followed to EOI within `budget`, the scan for EI starts at the data.
 * Other data ends at the first EI between white-space characters.
 */
export const inlineImageData = (lexer: Lexer, parameters: ReadonlyArray<PdfDirectObject>, budget: JpegWalkBudget): Uint8Array => {
  const { bytes } = lexer;
  const start = lexer.position + (isWhitespace(bytes[lexer.position] ?? 0) ? 1 : 0);
  const length = unfilteredImageLength(parameters);
  const exact = length === undefined ? undefined : exactInlineEnd(bytes, start, length);
  if (exact !== undefined && length !== undefined) {
    lexer.seek(exact);
    return bytes.subarray(start, start + length);
  }
  const from = firstFilterIsDct(parameters) ? (jpegEnd(bytes, start, budget) ?? start) : start;
  for (let position = from; position + 1 < bytes.length; position++) {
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
