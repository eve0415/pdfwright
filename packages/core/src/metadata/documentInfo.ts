import type { PdfDate } from '../date/pdfDate.ts';
import type { PdfDirectObject, PdfObject, PdfReference } from '../object/pdfObject.ts';

import { pdfDateObject } from '../date/pdfDate.ts';
import { InvalidArgumentError } from '../error/invalidArgumentError.ts';
import { ValidationError } from '../error/validationError.ts';
import { pdfDocEncodingUnicode } from '../font/encoding/simpleEncodings.ts';
import { PdfDictionaryEntries } from '../object/pdfDictionaryEntries.ts';
import { pdfName, pdfString } from '../object/pdfObject.ts';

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

// ISO 32000-1:2008, 7.9.2.2 encodes text strings as PDFDocEncoding or UTF-16BE with a FE FF byte-order marker.
export const pdfTextString = (value: string): PdfDirectObject => {
  refuseEscapeCharacter(value);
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
  /** 'utf8' for a string that starts with the bytes 239, 187 and 191, an encoding ISO 32000-2:2020, Table 35 lists with the other two, "either PDFDocEncoding, UTF-16BE or UTF-8", and ISO 32000-1:2008, 7.9.2.2 does not; it is read whatever version the file declares. */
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
  | { readonly kind: 'other'; readonly type: PdfObject['kind'] };

const isAsciiLetter = (byte: number | undefined): boolean => byte !== undefined && ((byte >= 0x41 && byte <= 0x5a) || (byte >= 0x61 && byte <= 0x7a));

// ISO 32000-1:2008, 7.9.2.2: an escape is U+001B, "A 2- byte ISO 639 language code", "(Optional) A 2-byte ISO 3166 country code" and U+001B again, the codes as ASCII bytes.
// ISO 32000-2:2020, 7.9.2.2.2 writes U+001B "for strings encoded in UTF-16BE, the byte sequence 0 followed by 27; for strings encoded in UTF-8 the byte value 27", so `width` is 2 or 1; the codes after it are read as for UTF-16BE.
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

// Decoded text is built a chunk of code units at a time: a string grown one character at a time keeps a node per character until it is flattened, which for a long ActualText span costs many times the text's own size.
const CHUNK = 4096;

class TextBuilder {
  private readonly parts: Array<string> = [];
  private units: Array<number> = [];

  push(code: number): void {
    if (code > 0xff_ff) {
      this.units.push(0xd8_00 + Math.floor((code - 0x1_00_00) / 1024), 0xdc_00 + ((code - 0x1_00_00) % 1024));
    } else {
      this.units.push(code);
    }
    if (this.units.length >= CHUNK) {
      this.flush();
    }
  }

  text(): string {
    this.flush();
    return this.parts.join('');
  }

  private flush(): void {
    this.parts.push(String.fromCharCode(...this.units));
    this.units = [];
  }
}

const readUtf16 = (bytes: Uint8Array): TextString => {
  const text = new TextBuilder();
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
  const text = new TextBuilder();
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

const utf8Marked = (bytes: Uint8Array): boolean => bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf;

const readPdfDoc = (bytes: Uint8Array): TextString => {
  const text = new TextBuilder();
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

/**
 * Decodes a text string (ISO 32000-1:2008, 7.9.2.2, with UTF-8 from ISO 32000-2:2020, Table 35 and 7.9.2.2): UTF-16BE after the bytes 254 and 255, UTF-8 after the bytes 239, 187 and 191, each with language escapes removed, and PDFDocEncoding through Annex D otherwise.
 * UTF-8 is read whatever version the file declares: ISO 32000-2:2020, 7.9.2.2.1, NOTE 4 says the marker "precludes beginning a string using PDFDocEncoding" with the characters it would spell there, ï»¿.
 */
export const readTextString = (bytes: Uint8Array): TextString => {
  if (bytes[0] === 0xfe && bytes[1] === 0xff) {
    return readUtf16(bytes);
  }
  if (utf8Marked(bytes)) {
    return readUtf8(bytes);
  }
  return readPdfDoc(bytes);
};

/** Decodes a text string as a file of a version before PDF 2.0 holds it, where ISO 32000-1:2008, 7.9.2.2 has "either PDFDocEncoding or the UTF-16BE Unicode character encoding scheme", so a string that starts with the bytes 239, 187 and 191 is PDFDocEncoding text that starts with ï»¿. */
export const readTextStringBeforePdf20 = (bytes: Uint8Array): TextString => (utf8Marked(bytes) ? readPdfDoc(bytes) : readTextString(bytes));

/**
 * Re-encodes a UTF-8 text string as UTF-16BE, its language escapes included, for a file of a version before PDF 2.0, where a text string is "encoded in either PDFDocEncoding or the UTF-16BE Unicode character encoding scheme" (ISO 32000-1:2008, 7.9.2.2); any other string is returned as it is.
 * Returns undefined for a UTF-8 string with no such form that reads the same: one holding ill-formed UTF-8, or U+001B outside a language escape.
 */
export const textStringBeforePdf20 = (bytes: Uint8Array): Uint8Array | undefined => {
  const decoded = readTextString(bytes);
  if (decoded.encoding !== 'utf8') {
    return bytes;
  }
  if (decoded.replaced > 0 || decoded.text.includes('\u001B')) {
    return undefined;
  }
  const out: Array<number> = [0xfe, 0xff];
  let index = 3;
  while (index < bytes.length) {
    const escape = languageEscape(bytes, index, 1);
    if (escape !== undefined) {
      // 7.9.2.2: in UTF-16BE the escape is "the byte sequence 0 followed by 27", and the codes are ASCII bytes in both encodings.
      out.push(0, ESCAPE, ...bytes.subarray(index + 1, escape.end - 1), 0, ESCAPE);
      index = escape.end;
      continue;
    }
    const { code = 0xff_fd, end } = utf8Sequence(bytes, index);
    const units = code > 0xff_ff ? [0xd8_00 + Math.floor((code - 0x1_00_00) / 1024), 0xdc_00 + ((code - 0x1_00_00) % 1024)] : [code];
    for (const unit of units) {
      out.push(Math.floor(unit / 256), unit % 256);
    }
    index = end;
  }
  return Uint8Array.from(out);
};

const latin1 = (bytes: Uint8Array): string => {
  let text = '';
  for (const byte of bytes) {
    text += String.fromCodePoint(byte);
  }
  return text;
};

// ISO 32000-1:2008, 14.3.3: "The value associated with any key not specifically mentioned in Table 317 shall be a text string"; Trapped is a name.
/** The values of a document information dictionary by key, with indirect values resolved through `deref`. */
export const readInfoValues = (entries: PdfDictionaryEntries, deref: (reference: PdfReference) => PdfObject | undefined): ReadonlyMap<string, InfoValue> => {
  const values = new Map<string, InfoValue>();
  for (const [key, stored] of entries.entries()) {
    const value = stored.kind === 'reference' ? (deref(stored) ?? { kind: 'null' }) : stored;
    if (value.kind === 'null') {
      continue;
    }
    if (value.kind === 'string') {
      values.set(latin1(key), { kind: 'text', ...readTextString(value.bytes) });
    } else if (value.kind === 'name') {
      values.set(latin1(key), { kind: 'name', name: latin1(value.bytes) });
    } else {
      values.set(latin1(key), { kind: 'other', type: value.kind });
    }
  }
  return values;
};
