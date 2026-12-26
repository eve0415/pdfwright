import type { PdfDirectObject, PdfObject } from '../object/pdfObject.ts';

import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { pdfDate } from '../date/pdfDate.ts';
import { createDocument } from '../document/pdfDocument.ts';
import { InvalidArgumentError } from '../error/invalidArgumentError.ts';
import { ValidationError } from '../error/validationError.ts';
import { PdfDictionaryEntries, pdfArray, pdfDictionary, pdfInteger, pdfName, pdfReference, pdfString } from '../object/pdfObject.ts';

import { pdfTextString, readInfoValues, decodeTextString, utf16FromUtf8 } from './documentInfo.ts';

const ascii = (bytes: Uint8Array): string => new TextDecoder('latin1').decode(bytes);

describe('document information', () => {
  it('writes ASCII text, UTF-16BE text, and explicit dates', () => {
    const date = pdfDate({ year: 2024, month: 2, day: 29, hour: 12, minute: 34, second: 56, offset: 'Z' });
    const document = createDocument({
      info: {
        title: 'Print (page)',
        author: '日本',
        subject: 'Proof',
        keywords: 'ink',
        creator: 'Artwork',
        producer: 'Press',
        creationDate: date,
        modificationDate: date,
      },
    });
    const pdf = ascii(document.save().toBytes());
    for (const fragment of [
      String.raw`/Title(Print \(page\))`,
      '/Author<FEFF65E5672C>',
      '/Subject(Proof)',
      '/Keywords(ink)',
      '/Creator(Artwork)',
      '/Producer(Press)',
      '/CreationDate(D:20240229123456Z)',
      '/ModDate(D:20240229123456Z)',
      '/Info',
    ]) {
      expect(pdf).toContain(fragment);
    }
  });

  it('uses PDFDocEncoding only for code points it maps to themselves', () => {
    const pdf = ascii(
      createDocument({ info: { title: 'a\u0018b', author: '\u007F', subject: 'tab\there\r\n', keywords: '\u0001' }, metadata: { xmp: false } })
        .save()
        .toBytes(),
    );
    for (const fragment of ['/Title<FEFF006100180062>', '/Author<FEFF007F>', String.raw`/Subject(tab\there\r\n)`, '/Keywords<FEFF0001>']) {
      expect(pdf).toContain(fragment);
    }
  });

  it('writes Trapped as a name', () => {
    const texts = (['True', 'False', 'Unknown'] as const).map(trapped =>
      ascii(
        createDocument({ info: { trapped }, metadata: { xmp: false } })
          .save()
          .toBytes(),
      ),
    );
    expect(texts.map(text => /\/Trapped\/(\w+)/u.exec(text)?.[1])).toStrictEqual(['True', 'False', 'Unknown']);
  });

  it('writes no implicit metadata or clock values', () => {
    const pdf = ascii(createDocument().save().toBytes());
    expect(pdf).not.toContain('/Info');
    expect(pdf).not.toContain('/Producer');
    expect(pdf).not.toContain('/CreationDate');
    expect(pdf).not.toContain('/ModDate');
  });

  it('encodes supplementary Unicode with its surrogate pair and rejects malformed text', () => {
    const pdf = ascii(
      createDocument({ info: { title: '😀' }, metadata: { xmp: false } })
        .save()
        .toBytes(),
    );
    expect(pdf).toContain('/Title<FEFFD83DDE00>');
    expect(() => createDocument({ info: { title: '\uD800' }, metadata: { xmp: false } }).save()).toThrow(ValidationError);
  });
});

const utf16 = (...units: Array<number>): Uint8Array => Uint8Array.from([0xfe, 0xff, ...units.flatMap(unit => [Math.floor(unit / 256), unit % 256])]);

const stringBytes = (value: PdfDirectObject): Uint8Array => (value.kind === 'string' ? value.bytes : new Uint8Array());

// Versions as versionNumber gives them: PDF 1.7, whose text strings are PDFDocEncoding or UTF-16BE, and PDF 2.0, which adds UTF-8.
const PDF_17 = 17;
const PDF_20 = 20;

// The UTF-16 code units of a string, and the tag a language escape's codes read as.
const units = (value: string): Array<number> => Array.from({ length: value.length }, (_, index) => value.charCodeAt(index));
const tag = (value: string): string => (value.length === 2 ? value : `${value.slice(0, 2)}-${value.slice(2)}`);

describe('reading text strings', () => {
  it('pairs surrogates at both ends of the low-surrogate range and replaces their neighbours', () => {
    // ISO 32000-1:2008, 7.9.2.2: UTF-16BE pairs a high surrogate with a low surrogate from DC00 through DFFF.
    const inputs = [utf16(0xd8_00, 0xdb_ff), utf16(0xd8_00, 0xdc_00), utf16(0xdb_ff, 0xdf_ff), utf16(0xdb_ff, 0xe0_00)];
    expect(inputs.map(bytes => decodeTextString(bytes, PDF_17))).toStrictEqual([
      { text: '\uFFFD\uFFFD', encoding: 'utf-16be', languages: [], replaced: 2 },
      { text: '\u{10000}', encoding: 'utf-16be', languages: [], replaced: 0 },
      { text: '\u{10FFFF}', encoding: 'utf-16be', languages: [], replaced: 0 },
      { text: '\uFFFD\uE000', encoding: 'utf-16be', languages: [], replaced: 1 },
    ]);
  });

  it('decodes PDFDocEncoding through Table D.2, replacing undefined codes', () => {
    expect(decodeTextString(Uint8Array.of(0x41, 0x80, 0x93, 0xa0, 0xe9, 0x7f, 0x09), PDF_17)).toStrictEqual({
      text: 'A•ﬁ€é�\t',
      encoding: 'pdfdoc',
      languages: [],
      replaced: 1,
    });
  });

  it('decodes UTF-16BE with surrogate pairs and replaces unpaired surrogates and an odd final byte', () => {
    expect(decodeTextString(utf16(0x5c_71, 0xd8_42, 0xdf_b7, 0xd8_00, 0x00_41), PDF_17)).toStrictEqual({
      text: '山\u{20BB7}�A',
      encoding: 'utf-16be',
      languages: [],
      replaced: 1,
    });
    expect(decodeTextString(Uint8Array.of(0xfe, 0xff, 0x00, 0x41, 0x00), PDF_17)).toStrictEqual({
      text: 'A�',
      encoding: 'utf-16be',
      languages: [],
      replaced: 1,
    });
  });

  // ISO 32000-1:2008, 7.9.2.2: only the bytes 254 followed by 255 mark UTF-16BE; anything else, including an empty string, is PDFDocEncoding.
  it.each([
    ['an empty string', new Uint8Array(), { text: '', encoding: 'pdfdoc', languages: [], replaced: 0 }],
    ['a byte-order mark alone', Uint8Array.of(0xfe, 0xff), { text: '', encoding: 'utf-16be', languages: [], replaced: 0 }],
    ['a lone 254 byte', Uint8Array.of(0xfe), { text: 'þ', encoding: 'pdfdoc', languages: [], replaced: 0 }],
    ['the marker bytes reversed', Uint8Array.of(0xff, 0xfe), { text: 'ÿþ', encoding: 'pdfdoc', languages: [], replaced: 0 }],
  ])('decodes %s', (_name, bytes, expected) => {
    expect(decodeTextString(bytes, PDF_17)).toStrictEqual(expected);
  });

  // ISO 32000-1:2008, 7.9.2.2: an escape is U+001B, two ASCII letters, optionally two more, and U+001B; anything else is text.
  it.each([
    ['numerals between two escapes', utf16(0x1b, 0x31_32, 0x1b, 0x41), { text: '\u001B\u3132\u001BA', languages: [], replaced: 0 }],
    ['an escape truncated at the end', utf16(0x1b, 0x6a_61), { text: '\u001B\u6A61', languages: [], replaced: 0 }],
    ['a country code without its closing escape', utf16(0x1b, 0x65_6e, 0x55_53), { text: '\u001B\u656E\u5553', languages: [], replaced: 0 }],
    ['a high surrogate before an escape', utf16(0xd8_00, 0x1b, 0x6a_61, 0x1b, 0x41), { text: '\uFFFDA', languages: ['ja'], replaced: 1 }],
    ['a lone low surrogate', utf16(0xdc_00, 0x41), { text: '\uFFFDA', languages: [], replaced: 1 }],
  ])('removes only well-formed language escapes and replaces only unpaired surrogates: %s', (_name, bytes, expected) => {
    expect(decodeTextString(bytes, PDF_17)).toStrictEqual({ encoding: 'utf-16be', ...expected });
  });

  it('removes language escapes and reports their codes', () => {
    const bytes = utf16(0x1b, 0x6a_61, 0x1b, 0x5c_71, 0x1b, 0x65_6e, 0x55_53, 0x1b, 0x41);
    expect(decodeTextString(bytes, PDF_17)).toStrictEqual({ text: '山A', encoding: 'utf-16be', languages: ['ja', 'en-US'], replaced: 0 });
  });

  // ISO 32000-2:2020, Table 35: a text string holds characters "encoded using either PDFDocEncoding, UTF-16BE or UTF-8", and 7.9.2.2.1, NOTE 4 says the UTF-8 marker "precludes beginning a string using PDFDocEncoding" with the characters ï»¿.
  it.each([
    ['an ASCII letter', [0x41], { text: 'A', replaced: 0 }],
    ['the marker alone', [], { text: '', replaced: 0 }],
    ['a second marker, which is text', [0xef, 0xbb, 0xbf, 0x41], { text: '﻿A', replaced: 0 }],
    ['two-, three- and four-byte sequences', [0xc3, 0xa9, 0xe5, 0xb1, 0xb1, 0xf0, 0xa0, 0xae, 0xb7], { text: 'é山\u{20BB7}', replaced: 0 }],
    ['an encoded U+FFFD, which is not a replacement', [0xef, 0xbf, 0xbd], { text: '�', replaced: 0 }],
    ['a sequence truncated at the end', [0x41, 0xe5, 0xb1], { text: 'A�', replaced: 1 }],
    ['a sequence cut short by an ASCII byte', [0xe5, 0x41], { text: '�A', replaced: 1 }],
    ['a continuation byte without a lead byte', [0x80, 0x41], { text: '�A', replaced: 1 }],
    ['an overlong two-byte form', [0xc0, 0x80], { text: '��', replaced: 2 }],
    ['an overlong three-byte form', [0xe0, 0x80, 0x80], { text: '���', replaced: 3 }],
    ['an encoded surrogate', [0xed, 0xa0, 0x80], { text: '���', replaced: 3 }],
    ['a code point above U+10FFFF', [0xf4, 0x90, 0x80, 0x80], { text: '����', replaced: 4 }],
    ['the largest code point', [0xf4, 0x8f, 0xbf, 0xbf], { text: '\u{10FFFF}', replaced: 0 }],
  ])('decodes UTF-8 after the bytes 239, 187 and 191: %s', (_name, bytes, expected) => {
    const utf8 = Uint8Array.of(0xef, 0xbb, 0xbf, ...bytes);
    expect(decodeTextString(utf8, PDF_20)).toStrictEqual({ encoding: 'utf8', languages: [], ...expected });
    // The replacements are written as U+FFFD, which is text of its own there.
    expect(decodeTextString(utf16FromUtf8(utf8), PDF_17)).toStrictEqual({ encoding: 'utf-16be', languages: [], ...expected, replaced: 0 });
  });

  it.each([
    ['the first two marker bytes', [0xef, 0xbb], 'ï»'],
    ['a different third byte', [0xef, 0xbb, 0xbe, 0x41], 'ï»¾A'],
    ['the marker after another byte', [0x41, 0xef, 0xbb, 0xbf], 'Aï»¿'],
  ])('reads %s as PDFDocEncoding', (_name, bytes, text) => {
    expect(decodeTextString(Uint8Array.from(bytes), PDF_20)).toStrictEqual({ text, encoding: 'pdfdoc', languages: [], replaced: 0 });
  });

  // In UTF-8, which PDF 2.0 adds, the escape character is the one byte 27; the codes between two of them are read as in UTF-16BE, a 2-letter language code and an optional 2-letter country code.
  it.each([
    [
      'a language and a country code',
      [0x1b, 0x6a, 0x61, 0x1b, 0xe5, 0xb1, 0xb1, 0x1b, 0x65, 0x6e, 0x55, 0x53, 0x1b, 0x41],
      { text: '山A', languages: ['ja', 'en-US'], replaced: 0 },
    ],
    ['numerals, which are not an escape', [0x1b, 0x31, 0x32, 0x1b, 0x41], { text: '\u001B12\u001BA', languages: [], replaced: 0 }],
    ['an escape truncated at the end', [0x1b, 0x6a, 0x61], { text: '\u001Bja', languages: [], replaced: 0 }],
    ['an escape the UTF-16BE form of', [0x00, 0x1b, 0x6a, 0x61, 0x00, 0x1b], { text: '\u0000\u001Bja\u0000\u001B', languages: [], replaced: 0 }],
    ['an escape after an unfinished sequence', [0xe5, 0x1b, 0x6a, 0x61, 0x1b, 0x41], { text: '�A', languages: ['ja'], replaced: 1 }],
  ])('removes UTF-8 language escapes: %s', (_name, bytes, expected) => {
    const utf8 = Uint8Array.of(0xef, 0xbb, 0xbf, ...bytes);
    expect(decodeTextString(utf8, PDF_20)).toStrictEqual({ encoding: 'utf8', ...expected });
    expect(decodeTextString(utf16FromUtf8(utf8), PDF_17)).toStrictEqual({ encoding: 'utf-16be', ...expected, replaced: 0 });
  });

  // ISO 32000-1:2008, 7.9.2.2: before PDF 2.0 a text string is "encoded in either PDFDocEncoding or the UTF-16BE Unicode character encoding scheme", so the bytes that mark UTF-8 in PDF 2.0 are the PDFDocEncoding characters ï»¿ and the byte 27 is ˙.
  it.each([
    ['PDF 1.0', 10, { text: 'ï»¿å±±˙ja˙', encoding: 'pdfdoc', languages: [], replaced: 0 }],
    ['PDF 1.7', PDF_17, { text: 'ï»¿å±±˙ja˙', encoding: 'pdfdoc', languages: [], replaced: 0 }],
    ['PDF 2.0', PDF_20, { text: '山', encoding: 'utf8', languages: ['ja'], replaced: 0 }],
  ])('reads the bytes 239, 187 and 191 and what follows them as a %s file holds them', (_name, version, expected) => {
    expect(decodeTextString(Uint8Array.of(0xef, 0xbb, 0xbf, 0xe5, 0xb1, 0xb1, 0x1b, 0x6a, 0x61, 0x1b), version)).toStrictEqual(expected);
  });

  // A long text string is decoded a few thousand code units at a time, so these lengths put a surrogate pair, a replacement and a language escape on either side of a chunk boundary.
  it.each([4094, 4095, 4096, 4097])('decodes a pair, a replacement and an escape after %i code units of each encoding', count => {
    const utf16Bytes = Uint8Array.from([
      0xfe,
      0xff,
      ...Array.from({ length: count }, () => [0x30, 0x42]).flat(),
      0xd8,
      0x3d,
      0xde,
      0x00,
      0xdc,
      0x00,
      0x00,
      0x1b,
      0x6a,
      0x61,
      0x00,
      0x1b,
      0x00,
      0x62,
    ]);
    const utf8Bytes = Uint8Array.from([
      0xef,
      0xbb,
      0xbf,
      ...new TextEncoder().encode('あ'.repeat(count)),
      0xf0,
      0x9f,
      0x98,
      0x80,
      0xff,
      0x1b,
      0x6a,
      0x61,
      0x1b,
      0x62,
    ]);
    const pdfDocBytes = Uint8Array.from([...Array.from({ length: count }, () => 0x41), 0x80, 0x7f, 0x62]);
    expect([decodeTextString(utf16Bytes, PDF_20), decodeTextString(utf8Bytes, PDF_20), decodeTextString(pdfDocBytes, PDF_20)]).toStrictEqual([
      { text: `${'あ'.repeat(count)}😀\uFFFDb`, encoding: 'utf-16be', languages: ['ja'], replaced: 1 },
      { text: `${'あ'.repeat(count)}😀\uFFFDb`, encoding: 'utf8', languages: ['ja'], replaced: 1 },
      { text: `${'A'.repeat(count)}\u2022\uFFFDb`, encoding: 'pdfdoc', languages: [], replaced: 1 },
    ]);
  });

  it('reads back every string the writer produces', () => {
    for (const text of ['Print (page)', '日本', 'a\u0018b', '😀', 'tab\there\r\n']) {
      const bytes = stringBytes(pdfTextString(text));
      expect(decodeTextString(bytes, PDF_17).text).toBe(text);
    }
  });
});

describe('writing text strings', () => {
  // ISO 32000-1:2008, Annex D, Table D.2 maps 0xE9 to U+00E9 too, but only the self-mapped ASCII range is written as PDFDocEncoding.
  it.each([
    ['é', pdfString(Uint8Array.of(0xfe, 0xff, 0x00, 0xe9), 'hex')],
    ['\u00FF', pdfString(Uint8Array.of(0xfe, 0xff, 0x00, 0xff), 'hex')],
    ['~', pdfString(Uint8Array.of(0x7e))],
  ])('writes %j in the encoding its code points need', (text, expected) => {
    expect(pdfTextString(text)).toStrictEqual(expected);
  });

  it.each([['\uD800'], ['\uDC00'], ['a\uDBFF']])('rejects the unpaired surrogate in %j', text => {
    expect(() => pdfTextString(text)).toThrow(ValidationError);
  });

  // ISO 32000-1:2008, 7.9.2.2: U+001B opens a language escape in UTF-16BE, and in PDFDocEncoding the byte 27 is dotaccent (Annex D, Table D.2), so no text string can hold the character.
  it.each([['\u001B'], ['a\u001Bb'], ['\u001B橡\u001BA'], ['日本\u001B']])('refuses the U+001B in %j', text => {
    expect(() => pdfTextString(text)).toThrow(InvalidArgumentError);
    expect(() => pdfTextString(text)).toThrow(expect.objectContaining({ code: 'invalid-argument', reason: undefined }));
    expect(() => pdfTextString(text)).toThrow(/U\+001B/u);
  });

  it.each([['\u001A'], ['\u001C'], ['˙']])('writes the neighbour %j of U+001B', text => {
    expect(decodeTextString(stringBytes(pdfTextString(text)), PDF_17).text).toBe(text);
  });

  it('refuses an Info value holding U+001B when a document is created without XMP', () => {
    expect(() => createDocument({ info: { title: 'a\u001Bb' }, metadata: { xmp: false } }).save()).toThrow(InvalidArgumentError);
  });
});

describe('reading document information', () => {
  it('reads text strings, names and other values by key', () => {
    const entries = new PdfDictionaryEntries([
      [pdfName('Title').bytes, pdfString(utf16(0x65_e5, 0x67_2c))],
      [pdfName('Trapped').bytes, pdfName('True')],
      [pdfName('Pages').bytes, pdfInteger(3)],
      [pdfName('Author').bytes, pdfReference(7, 0)],
    ]);
    const objects = new Map([[7, pdfString(Uint8Array.of(0x42))]]);
    const values = readInfoValues(entries, reference => objects.get(reference.objectNumber), PDF_17);
    expect(Object.fromEntries(values)).toStrictEqual({
      Title: { kind: 'text', text: '日本', encoding: 'utf-16be', languages: [], replaced: 0 },
      Trapped: { kind: 'name', name: 'True' },
      Pages: { kind: 'other', type: 'integer' },
      Author: { kind: 'text', text: 'B', encoding: 'pdfdoc', languages: [], replaced: 0 },
    });
  });

  it.each([
    ['PDF 1.7', PDF_17, { text: 'ï»¿å±±', encoding: 'pdfdoc', languages: [], replaced: 0 }],
    ['PDF 2.0', PDF_20, { text: '山', encoding: 'utf8', languages: [], replaced: 0 }],
  ])('reads a value that starts with the bytes 239, 187 and 191 as a %s file holds it', (_name, version, expected) => {
    const entries = new PdfDictionaryEntries([[pdfName('Title').bytes, pdfString(Uint8Array.of(0xef, 0xbb, 0xbf, 0xe5, 0xb1, 0xb1))]]);
    expect(Object.fromEntries(readInfoValues(entries, () => undefined, version))).toStrictEqual({ Title: { kind: 'text', ...expected } });
  });

  // ISO 32000-1:2008, 7.3.9: a null value, or a reference to an object that does not exist, is the same as an absent entry.
  it('leaves out null values and missing references and reports the kind of a dictionary or array', () => {
    const entries = new PdfDictionaryEntries([
      [pdfName('Title').bytes, { kind: 'null' }],
      [pdfName('Author').bytes, pdfReference(8, 0)],
      [pdfName('Subject').bytes, pdfReference(9, 0)],
      [pdfName('Keywords').bytes, pdfDictionary(new PdfDictionaryEntries())],
      [pdfName('Creator').bytes, pdfArray([])],
    ]);
    const objects = new Map<number, PdfObject>([[9, { kind: 'null' }]]);
    const values = readInfoValues(entries, reference => objects.get(reference.objectNumber), PDF_17);
    expect(Object.fromEntries(values)).toStrictEqual({
      Keywords: { kind: 'other', type: 'dictionary' },
      Creator: { kind: 'other', type: 'array' },
    });
  });
});

describe('properties', () => {
  // U+001B is left out because in UTF-16BE and UTF-8 it opens a language escape (ISO 32000-1:2008, 7.9.2.2), so the writer refuses it.
  const text = fc.string({ unit: 'binary', maxLength: 64 }).filter(value => !value.includes('\u001B'));

  it('refuses any text that holds U+001B', async () => {
    await fc.assert(
      fc.property(text, text, (before, after) => {
        expect(() => pdfTextString(`${before}\u001B${after}`)).toThrow(InvalidArgumentError);
      }),
    );
  });

  // The platform's UTF-8 decoder follows the same WHATWG algorithm, so it replaces the same subsequences; bytes 27 are left out because they may open a language escape.
  it('decodes any UTF-8 bytes without the byte 27 as the platform decoder does', async () => {
    const decoder = new TextDecoder('utf-8', { ignoreBOM: true });
    // The bytes at the edges of each lead and continuation range, so that the boundaries are met often.
    const edges = fc.constantFrom(0x41, 0x7f, 0x80, 0x8f, 0x90, 0x9f, 0xa0, 0xbf, 0xc0, 0xc1, 0xc2, 0xdf, 0xe0, 0xed, 0xef, 0xf0, 0xf4, 0xf5, 0xff);
    const byte = fc.oneof(
      edges,
      fc.integer({ min: 0, max: 255 }).filter(value => value !== 0x1b),
    );
    await fc.assert(
      fc.property(fc.array(byte, { maxLength: 24 }), bytes => {
        const read = decodeTextString(Uint8Array.of(0xef, 0xbb, 0xbf, ...bytes), PDF_20);
        expect([read.text, read.encoding, read.languages]).toStrictEqual([decoder.decode(Uint8Array.from(bytes)), 'utf8', []]);
      }),
    );
  });

  it('decodes the UTF-8 of any text without U+001B to that text with nothing replaced', async () => {
    await fc.assert(
      fc.property(text, value => {
        expect(decodeTextString(Uint8Array.of(0xef, 0xbb, 0xbf, ...new TextEncoder().encode(value)), PDF_20)).toStrictEqual({
          text: value,
          encoding: 'utf8',
          languages: [],
          replaced: 0,
        });
      }),
    );
  });

  it('decodes every byte of a PDFDocEncoding string as one character', () => {
    const lengths = Array.from({ length: 256 }, (_, byte) => Array.from(decodeTextString(Uint8Array.of(byte), PDF_20).text).length);
    expect(lengths).toStrictEqual(Array.from({ length: 256 }, () => 1));
  });

  // ISO 32000-1:2008, 7.9.2.2: a 2-byte ISO 639 language code and an optional 2-byte ISO 3166 country code, as ASCII.
  const code = fc.stringMatching(/^[A-Za-z]{2}(?:[A-Za-z]{2})?$/u);

  it.each([
    ['in UTF-16BE', [0xfe, 0xff], (value: string): Array<number> => units(value).flatMap(unit => [unit >> 8, unit & 0xff]), [0x00, 0x1b]],
    ['in UTF-8', [0xef, 0xbb, 0xbf], (value: string): Array<number> => [...new TextEncoder().encode(value)], [0x1b]],
  ])('removes language escapes %s between any characters and reports each in order', async (_name, marker, encode, escape) => {
    await fc.assert(
      fc.property(fc.array(fc.tuple(text, fc.option(code, { nil: undefined })), { maxLength: 6 }), parts => {
        const bytes = [
          ...marker,
          ...parts.flatMap(([chunk, codes]) => [...encode(chunk), ...(codes === undefined ? [] : [...escape, ...units(codes), ...escape])]),
        ];
        const read = decodeTextString(Uint8Array.from(bytes), PDF_20);
        expect([read.text, read.languages, read.replaced]).toStrictEqual([
          parts.map(([chunk]) => chunk).join(''),
          parts.flatMap(([, codes]) => (codes === undefined ? [] : [tag(codes)])),
          0,
        ]);
      }),
    );
  });

  it('reads back every string of Unicode scalar values the writer produces', async () => {
    await fc.assert(
      fc.property(text, value => {
        const read = decodeTextString(stringBytes(pdfTextString(value)), PDF_17);
        expect({ text: read.text, replaced: read.replaced, languages: read.languages }).toStrictEqual({ text: value, replaced: 0, languages: [] });
      }),
    );
  });
});
