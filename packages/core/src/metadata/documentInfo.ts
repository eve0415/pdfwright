import type { PdfDate } from '../date/pdfDate.ts';
import type { PdfDirectObject, PdfObject, PdfReference } from '../object/pdfObject.ts';
import type { PdfObject as PublicPdfObject } from '../object/publicObject.ts';

import { pdfDateObject } from '../date/pdfDate.ts';
import { allocateBytes } from '../error/allocation.ts';
import { InvalidArgumentError } from '../error/invalidArgumentError.ts';
import { ValidationError } from '../error/validationError.ts';
import { pdfDocEncodingUnicode } from '../font/encoding/simpleEncodings.ts';
import { PdfDictionaryEntries } from '../object/pdfDictionaryEntries.ts';
import { pdfName, pdfString } from '../object/pdfObject.ts';
import { TextBuffer } from '../unicode/textBuffer.ts';

/** Optional trailer Info values for title, creators, dates, and Trapped; absent keys and empty strings are omitted (ISO 32000-1:2008, 14.3.3), text follows 7.9.2.2 and may not hold U+001B (InvalidArgumentError), and Trapped is a name from Table 317. */
export interface DocumentInfo {
  title?: string;
  author?: string;
  subject?: string;
  keywords?: string;
  creator?: string;
  producer?: string;
  creationDate?: PdfDate;
  modificationDate?: PdfDate;
  /** Whether the document has been trapped (ISO 32000-1:2008, Table 317); written as a name. */
  trapped?: 'True' | 'False' | 'Unknown';
}

// ISO 32000-1:2008, Annex D, Table D.2 maps these codes to the same Unicode code points; it marks the other C0 codes and 0x7F undefined and maps 0x18-0x1F to spacing accents.
const selfMapped = (code: number): boolean => (code >= 0x20 && code <= 0x7e) || code === 0x09 || code === 0x0a || code === 0x0d;

const ESCAPE = 0x1b;

/** Throws InvalidArgumentError for text holding U+001B, which no text string can hold: in UTF-16BE it opens a language escape (ISO 32000-1:2008, 7.9.2.2), and PDFDocEncoding maps the byte 27 to dotaccent (Annex D, Table D.2). */
export const refuseEscapeCharacter = (value: string): void => {
  if (value.includes('\u001B')) {
    throw new InvalidArgumentError('text contains U+001B, which a text string reads as the start of a language escape');
  }
};

const pdfDocCodes = new Map<number, number>();
for (let code = 0; code < 256; code++) {
  const unicode = pdfDocEncodingUnicode(code);
  if (unicode !== undefined) {
    pdfDocCodes.set(unicode, code);
  }
}

const encodePdfDoc = (value: string): Uint8Array | undefined => {
  const bytes = new Uint8Array(value.length);
  for (let index = 0; index < value.length; index++) {
    const code = pdfDocCodes.get(value.charCodeAt(index));
    if (code === undefined) {
      return undefined;
    }
    bytes[index] = code;
  }
  // A reader would take these initial bytes for a UTF-16BE, UTF-16LE or UTF-8 byte-order mark (ISO 32000-2:2020, 7.9.2.2).
  const utf16be = bytes[0] === 0xfe && bytes[1] === 0xff;
  const utf16le = bytes[0] === 0xff && bytes[1] === 0xfe;
  const utf8 = bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf;
  return utf16be || utf16le || utf8 ? undefined : bytes;
};

// ISO 32000-1:2008, 7.9.2.2 encodes text strings as PDFDocEncoding or UTF-16BE with a FE FF byte-order marker.
export const pdfTextString = (value: string, encoding: 'ascii' | 'pdfdoc' = 'ascii'): PdfDirectObject => {
  refuseEscapeCharacter(value);
  if (encoding === 'pdfdoc') {
    const bytes = encodePdfDoc(value);
    if (bytes !== undefined) {
      return pdfString(bytes);
    }
  }
  const units: Array<number> = [];
  let ascii = true;
  for (let index = 0; index < value.length; index++) {
    const code = value.codePointAt(index);
    if (code === undefined) {
      throw new ValidationError('invalid text character');
    }
    if (!selfMapped(code)) {
      ascii = false;
    }
    if (code >= 0xd8_00 && code <= 0xdf_ff) {
      throw new ValidationError('text contains an unpaired UTF-16 surrogate');
    }
    if (code > 0xff_ff) {
      const scalar = code - 0x1_00_00;
      units.push(0xd8_00 + Math.floor(scalar / 1024), 0xdc_00 + (scalar % 1024));
      index++;
    } else {
      units.push(code);
    }
  }
  if (ascii) {
    return pdfString(Uint8Array.from(units));
  }
  const bytes = new Uint8Array(units.length * 2 + 2);
  bytes[0] = 0xfe;
  bytes[1] = 0xff;
  for (let index = 0; index < units.length; index++) {
    const code = units[index] ?? 0;
    bytes[2 + index * 2] = Math.floor(code / 256);
    bytes[3 + index * 2] = code % 256;
  }
  return pdfString(bytes, 'hex');
};

// ISO 32000-1:2008, 14.3.3, Table 317 defines document information keys, and a value that is not known "should be omitted from the dictionary rather than included with an empty string as its value".
export const documentInfoDictionary = (info: DocumentInfo): PdfDictionaryEntries => {
  const entries = new PdfDictionaryEntries();
  for (const [key, value] of [
    ['Title', info.title],
    ['Author', info.author],
    ['Subject', info.subject],
    ['Keywords', info.keywords],
    ['Creator', info.creator],
    ['Producer', info.producer],
  ] as const) {
    if (value !== undefined && value !== '') {
      entries.set(pdfName(key).bytes, pdfTextString(value));
    }
  }
  if (info.creationDate !== undefined) {
    entries.set(pdfName('CreationDate').bytes, pdfDateObject(info.creationDate));
  }
  if (info.modificationDate !== undefined) {
    entries.set(pdfName('ModDate').bytes, pdfDateObject(info.modificationDate));
  }
  // Table 317, Trapped: "This shall be the name True, not the boolean value true".
  if (info.trapped !== undefined) {
    entries.set(pdfName('Trapped').bytes, pdfName(info.trapped));
  }
  return entries;
};

/** Decoded PDFDocEncoding, UTF-16BE or UTF-8 text with language tags and replacement count; malformed units become U+FFFD under ISO 32000-1:2008, 7.9.2.2 and Annex D, Table D.2, and, for UTF-8, as the WHATWG Encoding Standard's decoder replaces them. */
export interface TextString {
  readonly text: string;
  /** 'utf8' for a string that starts with the bytes 239, 187 and 191 in a PDF 2.0 file, an encoding ISO 32000-2:2020, Table 35 lists with the other two, "either PDFDocEncoding, UTF-16BE or UTF-8", and ISO 32000-1:2008, 7.9.2.2 does not. */
  readonly encoding: 'pdfdoc' | 'utf-16be' | 'utf8';
  /** The language escapes removed from UTF-16BE or UTF-8 text, in order, as the 2-letter language code with the 2-letter country code after a hyphen when one is given. */
  readonly languages: ReadonlyArray<string>;
  /** How many undecodable bytes or code units were read as U+FFFD: undefined PDFDocEncoding codes, unpaired surrogates, an odd final byte of UTF-16BE, and each maximal ill-formed UTF-8 subsequence. */
  readonly replaced: number;
}

/** A value of the document information dictionary: a text string, a name (Trapped), or another kind of object, whose kind is reported. */
export type InfoValue =
  | ({ readonly kind: 'text' } & TextString)
  | { readonly kind: 'name'; readonly name: string }
  | { readonly kind: 'other'; readonly type: PublicPdfObject['kind'] };

const isAsciiLetter = (byte: number | undefined): boolean => byte !== undefined && ((byte >= 0x41 && byte <= 0x5a) || (byte >= 0x61 && byte <= 0x7a));

// ISO 32000-1:2008, 7.9.2.2: an escape is U+001B, "A 2- byte ISO 639 language code", "(Optional) A 2-byte ISO 3166 country code" and U+001B again, the codes as ASCII bytes.
// In UTF-8, which PDF 2.0 adds, the escape character is the one byte 27 where UTF-16BE has the bytes 0 and 27, so `width` is 1 or 2; the codes after it are read as for UTF-16BE.
const languageEscape = (bytes: Uint8Array, start: number, width: 1 | 2): { readonly code: string; readonly end: number } | undefined => {
  const letters = (from: number): boolean => isAsciiLetter(bytes[from]) && isAsciiLetter(bytes[from + 1]);
  const escapeAt = (at: number): boolean => (width === 1 ? bytes[at] === ESCAPE : bytes[at] === 0 && bytes[at + 1] === ESCAPE);
  const codes = start + width;
  if (!escapeAt(start) || !letters(codes)) {
    return undefined;
  }
  const language = String.fromCodePoint(bytes[codes] ?? 0, bytes[codes + 1] ?? 0);
  if (escapeAt(codes + 2)) {
    return { code: language, end: codes + 2 + width };
  }
  if (!letters(codes + 2) || !escapeAt(codes + 4)) {
    return undefined;
  }
  return { code: `${language}-${String.fromCodePoint(bytes[codes + 2] ?? 0, bytes[codes + 3] ?? 0)}`, end: codes + 4 + width };
};

const readUtf16 = (bytes: Uint8Array): TextString => {
  const text = new TextBuffer();
  let replaced = 0;
  const languages: Array<string> = [];
  let index = 2;
  while (index + 1 < bytes.length) {
    const escape = languageEscape(bytes, index, 2);
    if (escape !== undefined) {
      languages.push(escape.code);
      index = escape.end;
      continue;
    }
    const unit = (bytes[index] ?? 0) * 256 + (bytes[index + 1] ?? 0);
    const next = (bytes[index + 2] ?? 0) * 256 + (bytes[index + 3] ?? 0);
    index += 2;
    if (unit >= 0xd8_00 && unit <= 0xdb_ff && index + 1 < bytes.length && next >= 0xdc_00 && next <= 0xdf_ff) {
      text.push(0x1_00_00 + (unit - 0xd8_00) * 1024 + (next - 0xdc_00));
      index += 2;
    } else if (unit >= 0xd8_00 && unit <= 0xdf_ff) {
      text.push(0xff_fd);
      replaced++;
    } else {
      text.push(unit);
    }
  }
  if (index < bytes.length) {
    text.push(0xff_fd);
    replaced++;
  }
  return { text: text.text(), encoding: 'utf-16be', languages, replaced };
};

/** One UTF-8 sequence of a text string: its code point, or undefined when it is ill-formed, and the offset after it. */
interface Utf8Sequence {
  readonly code: number | undefined;
  readonly end: number;
}

// The UTF-8 decoder of the WHATWG Encoding Standard, 8.1.1: the second byte's range depends on the lead byte, so that overlong forms, surrogates and code points above U+10FFFF are refused, and a byte that ends a sequence early is read again as the start of the next.
const utf8Sequence = (bytes: Uint8Array, start: number): Utf8Sequence => {
  const lead = bytes[start] ?? 0;
  if (lead < 0x80) {
    return { code: lead, end: start + 1 };
  }
  let needed: number;
  let code: number;
  let lower = 0x80;
  let upper = 0xbf;
  if (lead >= 0xc2 && lead <= 0xdf) {
    needed = 1;
    code = lead - 0xc0;
  } else if (lead >= 0xe0 && lead <= 0xef) {
    needed = 2;
    code = lead - 0xe0;
    lower = lead === 0xe0 ? 0xa0 : 0x80;
    upper = lead === 0xed ? 0x9f : 0xbf;
  } else if (lead >= 0xf0 && lead <= 0xf4) {
    needed = 3;
    code = lead - 0xf0;
    lower = lead === 0xf0 ? 0x90 : 0x80;
    upper = lead === 0xf4 ? 0x8f : 0xbf;
  } else {
    return { code: undefined, end: start + 1 };
  }
  let end = start + 1;
  for (let seen = 0; seen < needed; seen++) {
    const byte = bytes[end];
    if (byte === undefined || byte < lower || byte > upper) {
      return { code: undefined, end };
    }
    code = code * 64 + (byte - 0x80);
    lower = 0x80;
    upper = 0xbf;
    end++;
  }
  return { code, end };
};

const readUtf8 = (bytes: Uint8Array): TextString => {
  const text = new TextBuffer();
  let replaced = 0;
  const languages: Array<string> = [];
  let index = 3;
  while (index < bytes.length) {
    const escape = languageEscape(bytes, index, 1);
    if (escape !== undefined) {
      languages.push(escape.code);
      index = escape.end;
      continue;
    }
    const { code, end } = utf8Sequence(bytes, index);
    if (code === undefined) {
      text.push(0xff_fd);
      replaced++;
    } else {
      text.push(code);
    }
    index = end;
  }
  return { text: text.text(), encoding: 'utf8', languages, replaced };
};

/** Whether a text string starts with the bytes 239, 187 and 191, the only strings `decodeTextString` reads differently by version. */
export const utf8Marked = (bytes: Uint8Array): boolean => bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf;

/** The UTF-16BE text string that every PDF version reads as PDF 2.0 reads `bytes`, a text string `utf8Marked` finds: language escapes stay, and each ill-formed sequence becomes U+FFFD. */
export const utf16FromUtf8 = (bytes: Uint8Array): Uint8Array<ArrayBuffer> => {
  // Each byte after the 3-byte marker gives at most one code unit.
  const result = allocateBytes(2 * (bytes.length - 2), 'the bytes of a text string in UTF-16BE');
  let length = 0;
  const push = (unit: number): void => {
    result[length++] = Math.floor(unit / 256);
    result[length++] = unit % 256;
  };
  push(0xfe_ff);
  let index = 3;
  while (index < bytes.length) {
    const escape = languageEscape(bytes, index, 1);
    if (escape !== undefined) {
      const codes = bytes.subarray(index + 1, escape.end - 1);
      push(ESCAPE);
      result.set(codes, length);
      length += codes.length;
      push(ESCAPE);
      index = escape.end;
      continue;
    }
    const { code = 0xff_fd, end } = utf8Sequence(bytes, index);
    if (code > 0xff_ff) {
      const scalar = code - 0x1_00_00;
      push(0xd8_00 + Math.floor(scalar / 1024));
      push(0xdc_00 + (scalar % 1024));
    } else {
      push(code);
    }
    index = end;
  }
  return result.slice(0, length);
};

const readPdfDoc = (bytes: Uint8Array): TextString => {
  const text = new TextBuffer();
  let replaced = 0;
  for (const byte of bytes) {
    const unicode = pdfDocEncodingUnicode(byte);
    if (unicode === undefined) {
      replaced++;
    }
    text.push(unicode ?? 0xff_fd);
  }
  return { text: text.text(), encoding: 'pdfdoc', languages: [], replaced };
};

/** The first version that has text strings in UTF-8, as `versionNumber` writes it. */
export const PDF_2_0 = 20;

/**
 * Decodes a text string as a file of PDF version `version`, as `versionNumber` writes it, holds it: UTF-16BE after the bytes 254 and 255, and from PDF 2.0 UTF-8 after the bytes 239, 187 and 191, each with language escapes removed, and PDFDocEncoding through Annex D otherwise.
 * ISO 32000-1:2008, 7.9.2.2 has text strings "encoded in either PDFDocEncoding or the UTF-16BE Unicode character encoding scheme", so before PDF 2.0 a string that starts with the bytes 239, 187 and 191 is PDFDocEncoding text that starts with ï»¿.
 */
export const decodeTextString = (bytes: Uint8Array, version: number): TextString => {
  if (bytes[0] === 0xfe && bytes[1] === 0xff) {
    return readUtf16(bytes);
  }
  if (version >= PDF_2_0 && utf8Marked(bytes)) {
    return readUtf8(bytes);
  }
  return readPdfDoc(bytes);
};

const latin1 = (bytes: Uint8Array): string => {
  let text = '';
  for (const byte of bytes) {
    text += String.fromCodePoint(byte);
  }
  return text;
};

// ISO 32000-1:2008, 14.3.3: "The value associated with any key not specifically mentioned in Table 317 shall be a text string"; Trapped is a name.
/** The values of a document information dictionary by key, with indirect values resolved through `deref` and text strings decoded as a file of PDF version `version` holds them. */
export const readInfoValues = (
  entries: PdfDictionaryEntries,
  deref: (reference: PdfReference) => PdfObject | undefined,
  version: number,
): ReadonlyMap<string, InfoValue> => {
  const values = new Map<string, InfoValue>();
  for (const [key, stored] of entries.entries()) {
    const value = stored.kind === 'reference' ? (deref(stored) ?? { kind: 'null' }) : stored;
    if (value.kind === 'null') {
      continue;
    }
    if (value.kind === 'string') {
      values.set(latin1(key), { kind: 'text', ...decodeTextString(value.bytes, version) });
    } else if (value.kind === 'name') {
      values.set(latin1(key), { kind: 'name', name: latin1(value.bytes) });
    } else {
      values.set(latin1(key), { kind: 'other', type: value.kind });
    }
  }
  return values;
};
