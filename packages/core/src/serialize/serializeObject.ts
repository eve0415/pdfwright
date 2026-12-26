import type { PdfDirectObject, PdfObject } from '../object/pdfObject.ts';
import type { PdfObject as PublicPdfObject } from '../object/publicObject.ts';

import { ByteWriter } from '../bytes/byteWriter.ts';
import { isRegular } from '../bytes/characterClass.ts';
import { isUint8Array } from '../bytes/isUint8Array.ts';
import { InvalidArgumentError } from '../error/invalidArgumentError.ts';
import { formatLength } from '../length/length.ts';
import { MAX_INTEGER, formatInteger, formatNumber, formatShortestReal } from '../number/formatNumber.ts';
import { assertNameBytes } from '../object/nameBytes.ts';
import { PdfDictionaryEntries } from '../object/pdfDictionaryEntries.ts';
import { lockedRealPrecision, pdfInteger, pdfName } from '../object/pdfObject.ts';
import { retainStreamBytes, streamSpans } from '../object/streamBytes.ts';
import { DEFAULT_WALK_LIMITS, ValueWalk } from '../object/valueWalk.ts';

/** Required precision for serialized PDF reals. */
export interface SerializeOptions {
  /** Fractional digits, an integer from 0 to 10, rounded with ties to even; no default. */
  fractionDigits: number;
}

/** Options of the mode in which `writeDirectWith` writes what the content reader yields as read: reals at `fractionDigits` as `serializeObject` writes them or, when it is undefined, as the shortest decimal that reads back as the same number; names of any length, with a null byte as `#00`; and references whose numbers are any safe integers. Internal: not exported from the package. */
export interface AsReadOptions {
  readonly fractionDigits: number | undefined;
}

/** How `writeDirectWith` writes: with `serializeObject`'s options and checks; as the objects of a document are written, with the same options and checks but for names, which can come from a file and are written as read, of any length and with a null byte as `#00`; or in the as-read mode. The kind chooses the mode, so `serializeObject` reads the options it is given only to write a real. */
export type WriteMode =
  | { readonly kind: 'checked' | 'document'; readonly options: SerializeOptions }
  | { readonly kind: 'as-read'; readonly options: AsReadOptions };

const HEX = '0123456789ABCDEF';
const DELIMITERS = '#()<>[]{}/%';

const writeHexByte = (writer: ByteWriter, byte: number): void => {
  writer.writeByte(HEX.codePointAt(Math.floor(byte / 16)) ?? 0);
  writer.writeByte(HEX.codePointAt(byte % 16) ?? 0);
};

const writeEscape = (writer: ByteWriter, letter: number): void => {
  writer.writeByte(0x5c);
  writer.writeByte(letter);
};

// The escapers write each element as one byte, so the bytes of a name, a string or an invalid token from a caller without type checking, such as a negative or a 16-bit element, would be written as other bytes, which can end the token early.
const checkBytes = (bytes: unknown): void => {
  if (!isUint8Array(bytes)) {
    throw new InvalidArgumentError('the bytes of a name, a string or an invalid token must be a Uint8Array', 'invalid-stream-data');
  }
};

// ISO 32000-1:2008, 7.3.5 requires hexadecimal escapes for nonregular name bytes and for NUMBER SIGN.
const escapedInName = (byte: number): boolean => byte < 0x21 || byte > 0x7e || DELIMITERS.includes(String.fromCodePoint(byte));

/** The bytes `writeName` writes for a name, its slash included. */
export const nameSpellingLength = (bytes: Uint8Array): number => {
  let length = 1;
  for (const byte of bytes) {
    length += escapedInName(byte) ? 3 : 1;
  }
  return length;
};

// ISO 32000-1:2008, 7.3.5 defines a name as any bytes except null, and ISO 32000-2:2020, Annex C, Table C.1 calls 127 bytes a recommendation of previous versions; the lexer keeps longer names and a null byte, which this writes as #00, as read.
export const writeName = (writer: ByteWriter, bytes: Uint8Array): void => {
  checkBytes(bytes);
  writer.writeByte(0x2f);
  for (const byte of bytes) {
    if (escapedInName(byte)) {
      writer.writeByte(0x23);
      writeHexByte(writer, byte);
    } else {
      writer.writeByte(byte);
    }
  }
};

const writeNameWith = (writer: ByteWriter, bytes: Uint8Array, mode: WriteMode): void => {
  if (mode.kind === 'checked') {
    checkBytes(bytes);
    assertNameBytes(bytes);
  }
  writeName(writer, bytes);
};

// ISO 32000-1:2008, Annex C, C.2: writers "should remain within" Table C.1, which pdfInteger enforces for new values; an integer read from a file is written back as read, up to the exact range of a number.
const safeInteger = (value: number): string => {
  if (!Number.isSafeInteger(value)) {
    throw new InvalidArgumentError('integer out of range');
  }
  return Object.is(value, -0) ? '0' : String(value);
};

export const realToken = (object: Extract<PdfDirectObject, { kind: 'real' }>, mode: WriteMode): string => {
  const locked = object[lockedRealPrecision];
  let precision: number;
  if (locked !== undefined) {
    precision = locked;
  } else if (mode.kind !== 'as-read') {
    precision = mode.options.fractionDigits;
  } else if (mode.options.fractionDigits !== undefined) {
    precision = mode.options.fractionDigits;
  } else if (typeof object.value === 'number') {
    return formatShortestReal(object.value);
  } else {
    // A length's exact value need not have a finite decimal expansion, so it is written at 10 digits, the most serializeObject writes.
    precision = 10;
  }
  const token = typeof object.value === 'number' ? formatNumber(object.value, precision) : formatLength(object.value, precision);
  // ISO 32000-1:2008, 7.3.3 permits integers wherever reals are expected; whole values beyond the supported integer range need a decimal point.
  return !token.includes('.') && Math.abs(Number(token)) > MAX_INTEGER ? `${token}.0` : token;
};

const writeString = (writer: ByteWriter, bytes: Uint8Array, encoding: 'literal' | 'hex'): void => {
  checkBytes(bytes);
  if (encoding === 'hex') {
    // ISO 32000-1:2008, 7.3.4.3 encloses pairs of hexadecimal digits in angle brackets.
    writer.writeByte(0x3c);
    for (const byte of bytes) {
      writeHexByte(writer, byte);
    }
    writer.writeByte(0x3e);
    return;
  }
  // ISO 32000-1:2008, 7.3.4.2 defines backslash, control-character and octal escapes in literal strings.
  writer.writeByte(0x28);
  for (const byte of bytes) {
    if (byte === 0x5c || byte === 0x28 || byte === 0x29) {
      writer.writeByte(0x5c);
      writer.writeByte(byte);
    } else if (byte === 0x0d) {
      writeEscape(writer, 0x72);
    } else if (byte === 0x0a) {
      writeEscape(writer, 0x6e);
    } else if (byte === 0x09) {
      writeEscape(writer, 0x74);
    } else if (byte === 0x08) {
      writeEscape(writer, 0x62);
    } else if (byte === 0x0c) {
      writeEscape(writer, 0x66);
    } else if (byte < 0x20 || byte >= 0x7f) {
      writer.writeByte(0x5c);
      writer.writeByte(0x30 + Math.floor(byte / 64));
      writer.writeByte(0x30 + Math.floor((byte % 64) / 8));
      writer.writeByte(0x30 + (byte % 8));
    } else {
      writer.writeByte(byte);
    }
  }
  writer.writeByte(0x29);
};

export const needsSpace = (object: PdfDirectObject): boolean =>
  object.kind === 'null' ||
  object.kind === 'boolean' ||
  object.kind === 'integer' ||
  object.kind === 'real' ||
  object.kind === 'reference' ||
  object.kind === 'invalid';

const writeInvalid = (writer: ByteWriter, bytes: Uint8Array): void => {
  checkBytes(bytes);
  // ISO 32000-1:2008, 7.2.2: "A sequence of consecutive regular characters comprises a single token." Anything else would change the tokens around it.
  if (bytes.length === 0 || !bytes.every(byte => isRegular(byte))) {
    throw new InvalidArgumentError('an invalid token must be one run of regular characters');
  }
  writer.writeBytes(bytes);
};

const writeScalar = (writer: ByteWriter, object: Exclude<PdfDirectObject, { kind: 'array' | 'dictionary' }>, mode: WriteMode): void => {
  switch (object.kind) {
    case 'null': {
      writer.writeAscii('null');
      break;
    }
    case 'boolean': {
      writer.writeAscii(object.value ? 'true' : 'false');
      break;
    }
    case 'integer': {
      writer.writeAscii(safeInteger(object.value));
      break;
    }
    case 'real': {
      writer.writeAscii(realToken(object, mode));
      break;
    }
    case 'name': {
      writeNameWith(writer, object.bytes, mode);
      break;
    }
    case 'string': {
      writeString(writer, object.bytes, object.encoding);
      break;
    }
    case 'reference': {
      // ISO 32000-1:2008, 7.3.10; the parser reads any two integers before R as a reference, so the as-read mode writes any safe integers, as integers are written.
      const format = mode.kind === 'as-read' ? safeInteger : formatInteger;
      writer.writeAscii(`${format(object.objectNumber)} ${format(object.generation)} R`);
      break;
    }
    case 'invalid': {
      writeInvalid(writer, object.bytes);
      break;
    }
    default: {
      throw new InvalidArgumentError('only direct objects can be nested; ISO 32000-1:2008, 7.3.8.1 requires every stream to be an indirect object');
    }
  }
};

type PdfArray = Extract<PdfDirectObject, { kind: 'array' }>;
type PdfDictionary = Extract<PdfDirectObject, { kind: 'dictionary' }>;

type Open = { readonly container: PdfArray; index: number } | { readonly container: PdfDictionary; readonly entries: Iterator<[Uint8Array, PdfDirectObject]> };

// Below the walk's recursion depth; deeper containers are written on a stack of the walk's own, so nesting of any depth is written.
const writeValue = (writer: ByteWriter, object: PdfDirectObject, mode: WriteMode, walk: ValueWalk, depth: number): void => {
  if (object.kind !== 'array' && object.kind !== 'dictionary') {
    writeScalar(writer, object, mode);
    return;
  }
  if (depth >= walk.limits.recursionDepth) {
    writeDeep(writer, object, mode, walk);
    return;
  }
  if (object.kind === 'array') {
    const { items } = object;
    // The walk's count is kept inline, without a call, since most values never reach the point where identities are checked.
    walk.values += items.length;
    const tracked = walk.tracking || walk.values > walk.limits.trackAfterValues;
    if (tracked) {
      walk.enter(object);
    }
    writer.writeByte(0x5b);
    for (let index = 0; index < items.length; index++) {
      if (index > 0) {
        writer.writeByte(0x20);
      }
      const item = items[index] ?? walk.sparse(index);
      if (item.kind === 'array' || item.kind === 'dictionary') {
        writeValue(writer, item, mode, walk, depth + 1);
      } else {
        writeScalar(writer, item, mode);
      }
    }
    writer.writeByte(0x5d);
    if (tracked) {
      walk.leave(object);
    }
    return;
  }
  walk.values += object.entries.size;
  const tracked = walk.tracking || walk.values > walk.limits.trackAfterValues;
  if (tracked) {
    walk.enter(object);
  }
  // ISO 32000-1:2008, 7.3.7 defines dictionaries as name-value pairs between double angle brackets.
  writer.writeAscii('<<');
  for (const [key, value] of object.entries.entries()) {
    writeNameWith(writer, key, mode);
    if (needsSpace(value)) {
      writer.writeByte(0x20);
    }
    if (value.kind === 'array' || value.kind === 'dictionary') {
      writeValue(writer, value, mode, walk, depth + 1);
    } else {
      writeScalar(writer, value, mode);
    }
  }
  writer.writeAscii('>>');
  if (tracked) {
    walk.leave(object);
  }
};

const writeDeep = (writer: ByteWriter, object: PdfArray | PdfDictionary, mode: WriteMode, walk: ValueWalk): void => {
  walk.track();
  const open: Array<Open> = [];
  let next: PdfDirectObject | undefined = object;
  for (;;) {
    if (next?.kind === 'array') {
      walk.count(next.items.length);
      walk.enter(next);
      writer.writeByte(0x5b);
      open.push({ container: next, index: 0 });
    } else if (next?.kind === 'dictionary') {
      walk.count(next.entries.size);
      walk.enter(next);
      writer.writeAscii('<<');
      open.push({ container: next, entries: next.entries.entries() });
    } else if (next !== undefined) {
      writeScalar(writer, next, mode);
    }
    const top = open.at(-1);
    if (top === undefined) {
      return;
    }
    if ('index' in top) {
      if (top.index < top.container.items.length) {
        if (top.index > 0) {
          writer.writeByte(0x20);
        }
        next = top.container.items[top.index] ?? walk.sparse(top.index);
        top.index++;
        continue;
      }
      writer.writeByte(0x5d);
    } else {
      const entry = top.entries.next();
      if (entry.done !== true) {
        const [key, value] = entry.value;
        writeNameWith(writer, key, mode);
        if (needsSpace(value)) {
          writer.writeByte(0x20);
        }
        next = value;
        continue;
      }
      writer.writeAscii('>>');
    }
    open.pop();
    walk.leave(top.container);
    next = undefined;
  }
};

/** Writes a direct object under the given walk and its limits, in the given mode. */
export const writeDirectWith = (writer: ByteWriter, object: PdfDirectObject, mode: WriteMode, walk: ValueWalk): void => {
  writeValue(writer, object, mode, walk, 0);
};

/** What follows a stream's dictionary: the keyword stream and an end-of-line marker (ISO 32000-1:2008, 7.3.8.1 permits LF after stream). */
export const STREAM_START = '\nstream\n';

/** What follows a stream's data: an end-of-line marker, which 7.3.8.1 recommends, and the keyword endstream. */
export const STREAM_END = '\nendstream';

const writeStreamHeadWith = (writer: ByteWriter, object: Extract<PdfObject, { kind: 'stream' }>, mode: WriteMode, subject: string): void => {
  const entries = new PdfDictionaryEntries(object.dictionary.entries());
  entries.set(pdfName('Length').bytes, pdfInteger(object.data.byteLength));
  writeDirectWith(writer, { kind: 'dictionary', entries }, mode, new ValueWalk(subject, DEFAULT_WALK_LIMITS));
  writer.writeAscii(STREAM_START);
};

/** Writes a stream's dictionary, with Length set to the length of its data, and `STREAM_START`; the data and `STREAM_END` follow. */
export const writeStreamHead = (writer: ByteWriter, object: Extract<PdfObject, { kind: 'stream' }>, options: SerializeOptions, subject = 'the value'): void => {
  writeStreamHeadWith(writer, object, { kind: 'document', options }, subject);
};

const writeObjectWith = (writer: ByteWriter, object: PdfObject, mode: WriteMode, subject: string): void => {
  if (object.kind !== 'stream') {
    writeDirectWith(writer, object, mode, new ValueWalk(subject, DEFAULT_WALK_LIMITS));
    return;
  }
  writeStreamHeadWith(writer, object, mode, subject);
  for (const chunk of streamSpans(object.data)) {
    writer.writeBytes(chunk);
  }
  writer.writeAscii(STREAM_END);
};

/** Writes an object of a document; `subject` names it in the message of an error its value causes, such as `object 12 0`. */
export const writePdfObject = (writer: ByteWriter, object: PdfObject, options: SerializeOptions, subject = 'the value'): void => {
  writeObjectWith(writer, object, { kind: 'document', options }, subject);
};

const serializeWith = (object: PdfObject, mode: WriteMode, subject: string): Uint8Array<ArrayBuffer> => {
  const value = object.kind === 'stream' ? { ...object, data: retainStreamBytes(object.data) } : object;
  const writer = new ByteWriter();
  writeObjectWith(writer, value, mode, subject);
  return writer.toUint8Array();
};

/**
 * Serializes a PDF object into one contiguous array using the selected real-number precision.
 * Integer objects accept any safe integer, including values outside the range for pdfInteger.
 * A name or a dictionary key over 127 bytes or with a null byte, which a loaded file can hold and which saving a document writes as read, raises InvalidArgumentError without a reason.
 * Other integer values raise InvalidArgumentError. Invalid segmented stream data raises InvalidArgumentError with reason `invalid-stream-data`.
 * A name, a dictionary key, a string or an invalid token whose bytes are not a Uint8Array, such as an Int8Array or an array of numbers from a caller without type checking, raises InvalidArgumentError `invalid-stream-data`.
 * An array or dictionary that contains itself raises InvalidArgumentError `cyclic-object`, an array with a hole or an undefined item raises InvalidArgumentError `sparse-array`, and shared arrays and dictionaries that expand past the limits docs/editing.md gives raise ResourceLimitError `repeated-values`.
 */
export const serializeObject = (object: PublicPdfObject, options: SerializeOptions): Uint8Array<ArrayBuffer> =>
  serializeWith(object, { kind: 'checked', options }, 'the value');

/** As `serializeObject`, but writing an object as documents write it, with names as read, also when its stream data is still in a source read in pages. */
export const serializeValue = (object: PdfObject, options: SerializeOptions): Uint8Array<ArrayBuffer> => serializeNamed(object, options, 'the value');

/** Like serializeValue, with `subject` naming the object in the message of an error its value causes. */
export const serializeNamed = (object: PdfObject, options: SerializeOptions, subject: string): Uint8Array<ArrayBuffer> =>
  serializeWith(object, { kind: 'document', options }, subject);
