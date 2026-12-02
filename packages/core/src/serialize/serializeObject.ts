import type { PdfDirectObject, PdfObject } from '../object/pdfObject.ts';

import { ByteWriter } from '../bytes/byteWriter.ts';
import { InvalidArgumentError } from '../error/invalidArgumentError.ts';
import { formatLength } from '../length/length.ts';
import { MAX_INTEGER, formatInteger, formatNumber } from '../number/formatNumber.ts';
import { assertNameBytes } from '../object/nameBytes.ts';
import { PdfDictionaryEntries } from '../object/pdfDictionaryEntries.ts';
import { pdfInteger, pdfName } from '../object/pdfObject.ts';
import { retainStreamBytes, streamSpans } from '../object/streamBytes.ts';
import { isRegular } from '../parse/characterClass.ts';

/** Required precision for serialized PDF reals. */
export interface SerializeOptions {
  /** Fractional digits, an integer from 0 to 10, rounded with ties to even; no default. */
  fractionDigits: number;
}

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

export const writeName = (writer: ByteWriter, bytes: Uint8Array): void => {
  assertNameBytes(bytes);
  // ISO 32000-1:2008, 7.3.5 requires hexadecimal escapes for nonregular name bytes and for NUMBER SIGN.
  writer.writeByte(0x2f);
  for (const byte of bytes) {
    if (byte < 0x21 || byte > 0x7e || DELIMITERS.includes(String.fromCodePoint(byte))) {
      writer.writeByte(0x23);
      writeHexByte(writer, byte);
    } else {
      writer.writeByte(byte);
    }
  }
};

const writeString = (writer: ByteWriter, bytes: Uint8Array, encoding: 'literal' | 'hex'): void => {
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
  // ISO 32000-1:2008, 7.2.2: "A sequence of consecutive regular characters comprises a single token." Anything else would change the tokens around it.
  if (bytes.length === 0 || !bytes.every(byte => isRegular(byte))) {
    throw new InvalidArgumentError('an invalid token must be one run of regular characters');
  }
  writer.writeBytes(bytes);
};

const writeDirectObject = (writer: ByteWriter, object: PdfDirectObject, options: SerializeOptions): void => {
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
      // ISO 32000-1:2008, Annex C, C.2: writers "should remain within" Table C.1, which pdfInteger enforces for new values; an integer read from a file is written back as read, up to the exact range of a number.
      if (!Number.isSafeInteger(object.value)) {
        throw new InvalidArgumentError('integer out of range');
      }
      writer.writeAscii(Object.is(object.value, -0) ? '0' : String(object.value));
      break;
    }
    case 'real': {
      const token = typeof object.value === 'number' ? formatNumber(object.value, options.fractionDigits) : formatLength(object.value, options.fractionDigits);
      // ISO 32000-1:2008, 7.3.3 permits integers wherever reals are expected; whole values beyond the supported integer range need a decimal point.
      writer.writeAscii(!token.includes('.') && Math.abs(Number(token)) > MAX_INTEGER ? `${token}.0` : token);
      break;
    }
    case 'name': {
      writeName(writer, object.bytes);
      break;
    }
    case 'string': {
      writeString(writer, object.bytes, object.encoding);
      break;
    }
    case 'array': {
      writer.writeByte(0x5b);
      for (let index = 0; index < object.items.length; index++) {
        if (index > 0) {
          writer.writeByte(0x20);
        }
        const item = object.items[index];
        if (item !== undefined) {
          writeDirectObject(writer, item, options);
        }
      }
      writer.writeByte(0x5d);
      break;
    }
    case 'dictionary': {
      // ISO 32000-1:2008, 7.3.7 defines dictionaries as name-value pairs between double angle brackets.
      writer.writeAscii('<<');
      for (const [key, value] of object.entries.entries()) {
        writeName(writer, key);
        if (needsSpace(value)) {
          writer.writeByte(0x20);
        }
        writeDirectObject(writer, value, options);
      }
      writer.writeAscii('>>');
      break;
    }
    case 'reference': {
      writer.writeAscii(`${formatInteger(object.objectNumber)} ${formatInteger(object.generation)} R`);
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

/** Writes a stream's dictionary, with Length set to the length of its data, and the keyword stream with its end-of-line marker; the data and `STREAM_END` follow. */
export const writeStreamHead = (writer: ByteWriter, object: Extract<PdfObject, { kind: 'stream' }>, options: SerializeOptions): void => {
  const entries = new PdfDictionaryEntries(object.dictionary.entries());
  entries.set(pdfName('Length').bytes, pdfInteger(object.data.byteLength));
  writeDirectObject(writer, { kind: 'dictionary', entries }, options);
  // ISO 32000-1:2008, 7.3.8.1 permits LF after stream and recommends an EOL after data before endstream.
  writer.writeAscii('\nstream\n');
};

/** What follows a stream's data: an end-of-line marker and the keyword endstream. */
export const STREAM_END = '\nendstream';

export const writePdfObject = (writer: ByteWriter, object: PdfObject, options: SerializeOptions): void => {
  if (object.kind !== 'stream') {
    writeDirectObject(writer, object, options);
    return;
  }
  writeStreamHead(writer, object, options);
  for (const chunk of streamSpans(object.data)) {
    writer.writeBytes(chunk);
  }
  writer.writeAscii(STREAM_END);
};

/**
 * Serializes a PDF object into one contiguous array using the selected real-number precision.
 * Integer objects accept any safe integer, including values outside the range for pdfInteger.
 * Other integer values raise InvalidArgumentError. Invalid segmented stream data raises InvalidArgumentError with reason `invalid-stream-data`.
 */
export const serializeObject = (object: PdfObject, options: SerializeOptions): Uint8Array => {
  const value = object.kind === 'stream' ? { ...object, data: retainStreamBytes(object.data) } : object;
  const writer = new ByteWriter();
  writePdfObject(writer, value, options);
  return writer.toUint8Array();
};
