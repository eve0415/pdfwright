import type { PdfDirectObject, PdfObject } from '../object/pdfObject.ts';
import type { StreamBytes } from '../object/streamBytes.ts';
import type { LoadWarning } from '../parse/loadWarning.ts';

import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { encodeAscii85 } from '../colorConvert/inlineAscii85.ts';
import { ParseError } from '../error/parseError.ts';
import { ResourceLimitError } from '../error/resourceLimitError.ts';
import { UnsupportedFeatureError } from '../error/unsupportedFeatureError.ts';
import { WorkBudget, processedBytesBudget } from '../error/workBudget.ts';
import { deflateZlib } from '../flate/deflate.ts';
import { PdfDictionaryEntries, pdfArray, pdfDictionary, pdfInteger, pdfName, pdfReal, pdfReference } from '../object/pdfObject.ts';
import { HeldBytes } from '../operation/heldBytes.ts';
import { latin1Bytes } from '../testing/pdfBuilder.ts';
import { atCuts, atEveryCut, cutPositions, outcome } from '../testing/streamCuts.ts';

import { decodeOwnedStream, decodeStream, decodeWithEnds, readDecodeInputs, readStreamFilters, streamFilterNames } from './decodeStream.ts';

const unlimited = (): WorkBudget => processedBytesBudget(Number.MAX_SAFE_INTEGER);

type PdfStream = Extract<PdfObject, { kind: 'stream' }>;

const stream = <T extends StreamBytes>(data: T, entries: Array<[string, PdfDirectObject]>): PdfStream & { readonly data: T } => ({
  kind: 'stream',
  dictionary: new PdfDictionaryEntries(entries.map(([key, value]) => [pdfName(key).bytes, value])),
  data,
});

const ignore = (): void => {
  // Warnings are not under test here.
};

const dictionary = (entries: Array<[string, PdfDirectObject]>): PdfDirectObject =>
  pdfDictionary(new PdfDictionaryEntries(entries.map(([key, value]) => [pdfName(key).bytes, value])));

const NULL: PdfDirectObject = { kind: 'null' };

// PNG Up rows of four columns (a tag byte, then the difference from the row above) and the rows they decode to.
const upRows = Uint8Array.of(2, 1, 0, 16, 0, 2, 0, 0, 58, 0);
const upDecoded = Uint8Array.of(1, 0, 16, 0, 1, 0, 74, 0);
const pngColumns4 = dictionary([
  ['Predictor', pdfInteger(12)],
  ['Columns', pdfInteger(4)],
]);

// Resolves 9 0 R to the name ASCIIHexDecode, 10 0 R to the Predictor 12, Columns 4 dictionary, 11 0 R to the null object, 12 0 R to the name Identity, 13 0 R to the name StdCF, 14 0 R to the integer 3, 15 0 R to the reference 14 0 R, 16 0 R to the integer 12 and 17 0 R to the integer 0; any other reference names no object.
const objects = new Map<string, PdfObject>([
  ['9 0', pdfName('ASCIIHexDecode')],
  ['10 0', pngColumns4],
  ['11 0', NULL],
  ['12 0', pdfName('Identity')],
  ['13 0', pdfName('StdCF')],
  ['14 0', pdfInteger(3)],
  ['15 0', pdfReference(14, 0)],
  ['16 0', pdfInteger(12)],
  ['17 0', pdfInteger(0)],
]);
const deref = (value: PdfDirectObject | undefined): PdfObject | undefined =>
  value?.kind === 'reference' ? objects.get(`${String(value.objectNumber)} ${String(value.generation)}`) : value;

interface Decoded {
  data: Uint8Array;
  warnings: Array<LoadWarning>;
}

const decode = (input: PdfStream, maxDecodedBytes = 1_048_576): Decoded => {
  const warnings: Array<LoadWarning> = [];
  const data = decodeStream(input, {
    maxDecodedBytes,
    warn: warning => {
      warnings.push(warning);
    },
    meter: unlimited(),
  });
  return { data, warnings };
};

const text = new TextEncoder().encode('BT /F1 12 Tf (Hello) Tj ET\n'.repeat(20));

const hexText = (bytes: Uint8Array): Uint8Array => new TextEncoder().encode([...bytes].map(byte => byte.toString(16).padStart(2, '0')).join(''));

// Packs codes high-order bit first into bytes, as ISO 32000-1:2008, 7.4.4.2 describes.
const packCodes = (codes: ReadonlyArray<readonly [number, number]>): Uint8Array => {
  let bits = '';
  for (const [code, width] of codes) {
    bits += code.toString(2).padStart(width, '0');
  }
  bits = bits.padEnd(Math.ceil(bits.length / 8) * 8, '0');
  const bytes: Array<number> = [];
  for (let offset = 0; offset < bits.length; offset += 8) {
    bytes.push(Number.parseInt(bits.slice(offset, offset + 8), 2));
  }
  return Uint8Array.from(bytes);
};

// LZW data of one literal code per byte after a clear, all at 9 bits, ended by EOD.
const lzwLiterals = (bytes: Uint8Array): Uint8Array => packCodes([[256, 9], ...[...bytes].map(byte => [byte, 9] as const), [257, 9]]);

describe('stream decoding', () => {
  it('returns unfiltered data unchanged', () => {
    const input = stream(text, []);
    expect(decode(input).data).toStrictEqual(text);
  });

  it('limits unfiltered streams and empty filter arrays', () => {
    expect(() => decode(stream(text, []), 100)).toThrow(ResourceLimitError);
    expect(() => decode(stream(text, []), 100)).toThrow(expect.objectContaining({ reason: 'max-decoded-bytes' }));
    expect(() => decode(stream(text, [['Filter', pdfArray([])]]), 100)).toThrow(ResourceLimitError);
    expect(() => decode(stream(text, [['Filter', pdfArray([])]]), 100)).toThrow(expect.objectContaining({ reason: 'max-decoded-bytes' }));
  });

  it('accepts an unfiltered stream of exactly maxDecodedBytes and refuses one byte more', () => {
    expect(decode(stream(text, []), text.length).data).toStrictEqual(text);
    expect(() => decode(stream(text, []), text.length - 1)).toThrow(ResourceLimitError);
    expect(() => decode(stream(text, []), text.length - 1)).toThrow(expect.objectContaining({ reason: 'max-decoded-bytes' }));
  });

  it('inflates FlateDecode data given as a name or a one-element array', () => {
    const compressed = deflateZlib(text);
    const flate = pdfName('FlateDecode');
    const single = stream(compressed, [['Filter', flate]]);
    const listed = stream(compressed, [['Filter', pdfArray([flate])]]);
    expect(decode(single).data).toStrictEqual(text);
    expect(decode(listed).data).toStrictEqual(text);
  });

  it('applies a PNG predictor from DecodeParms', () => {
    const input = stream(deflateZlib(upRows), [
      ['Filter', pdfName('FlateDecode')],
      ['DecodeParms', pngColumns4],
    ]);
    expect(decode(input).data).toStrictEqual(upDecoded);
  });

  // ISO 32000-1:2008, 7.3.8.2, Table 5: with several filters, DecodeParms is an array with one entry per filter, null where a filter takes the defaults.
  it('applies each entry of a DecodeParms array to the filter at the same position', () => {
    const input = stream(hexText(deflateZlib(upRows)), [
      ['Filter', pdfArray([pdfName('ASCIIHexDecode'), pdfName('FlateDecode')])],
      ['DecodeParms', pdfArray([NULL, pngColumns4])],
    ]);
    expect(decode(input).data).toStrictEqual(upDecoded);
  });

  it('applies a single DecodeParms dictionary to the first of two filters only', () => {
    // The outer layer stores the inner zlib stream as PNG rows of four bytes tagged None, and the inner one holds the Up rows themselves, which the predictor would change if it reached them.
    const inner = deflateZlib(upRows);
    const rows: Array<number> = [];
    for (let offset = 0; offset < inner.length; offset += 4) {
      rows.push(0, ...inner.subarray(offset, offset + 4));
    }
    const input = stream(deflateZlib(Uint8Array.from(rows)), [
      ['Filter', pdfArray([pdfName('FlateDecode'), pdfName('FlateDecode')])],
      ['DecodeParms', pngColumns4],
    ]);
    expect(decode(input).data).toStrictEqual(upRows);
  });

  it.each([
    ['a real', pdfReal(4)],
    ['a name', pdfName('Four')],
  ])('refuses a decode parameter given as %s', (_, columns) => {
    const input = stream(deflateZlib(upRows), [
      ['Filter', pdfName('FlateDecode')],
      [
        'DecodeParms',
        dictionary([
          ['Predictor', pdfInteger(12)],
          ['Columns', columns],
        ]),
      ],
    ]);
    expect(() => decode(input)).toThrow(ParseError);
  });

  it('reports flate warnings as load warnings', () => {
    const compressed = deflateZlib(text);
    const damaged = new Uint8Array(compressed.length + 1);
    damaged.set(compressed);
    damaged[compressed.length - 1] = 0;
    damaged[compressed.length] = 0x0a;
    const input = stream(damaged, [['Filter', pdfName('FlateDecode')]]);
    expect(decode(input).warnings.map(warning => warning.code)).toStrictEqual(['flate-checksum-mismatch', 'flate-trailing-data']);
  });

  it('reports a truncated flate trailer as a load warning', () => {
    const input = stream(deflateZlib(text).subarray(0, -2), [['Filter', pdfName('FlateDecode')]]);
    const decoded = decode(input);
    expect([decoded.data, decoded.warnings.map(warning => warning.code)]).toStrictEqual([text, ['flate-truncated-trailer']]);
  });

  it('refuses filters it does not implement and output above maxDecodedBytes', () => {
    const jbig2 = stream(text, [['Filter', pdfName('JBIG2Decode')]]);
    const numeric = stream(text, [['Filter', pdfInteger(1)]]);
    const large = stream(deflateZlib(text), [['Filter', pdfName('FlateDecode')]]);
    expect(() => decode(jbig2)).toThrow(UnsupportedFeatureError);
    expect(() => decode(numeric)).toThrow(ParseError);
    expect(() => decode(large, 100)).toThrow(ResourceLimitError);
    expect(() => decode(large, 100)).toThrow(expect.objectContaining({ reason: 'max-decoded-bytes' }));
  });

  it('applies filters in order, accepts abbreviations and follows indirect filters when given a resolver', () => {
    const hex = hexText(deflateZlib(text));
    const chained = stream(hex, [['Filter', pdfArray([pdfName('AHx'), pdfName('FlateDecode')])]]);
    expect(decode(chained).data).toStrictEqual(text);
    const indirect = stream(hex, [['Filter', pdfReference(9, 0)]]);
    expect(decodeStream(indirect, { maxDecodedBytes: 1_048_576, warn: ignore, deref, meter: unlimited() })).toStrictEqual(deflateZlib(text));
    expect(() => decode(indirect)).toThrow(ParseError);
  });

  it('resolves references inside a Filter array and a DecodeParms reference through the resolver', () => {
    const input = stream(hexText(deflateZlib(upRows)), [
      ['Filter', pdfArray([pdfReference(9, 0), pdfName('FlateDecode')])],
      ['DecodeParms', pdfArray([NULL, pdfReference(10, 0)])],
    ]);
    expect(decodeStream(input, { maxDecodedBytes: 1_048_576, warn: ignore, deref, meter: unlimited() })).toStrictEqual(upDecoded);
    const direct = stream(deflateZlib(upRows), [
      ['Filter', pdfName('FlateDecode')],
      ['DecodeParms', pdfReference(10, 0)],
    ]);
    expect(decodeStream(direct, { maxDecodedBytes: 1_048_576, warn: ignore, deref, meter: unlimited() })).toStrictEqual(upDecoded);
  });

  // ISO 32000-1:2008, 7.3.8.2, Table 5: DecodeParms is a dictionary, or an array of dictionaries and nulls; a value of any other kind, or a reference left unresolved, is refused rather than read as defaults that would return the predictor rows undecoded.
  it.each([
    ['an indirect reference with no resolver', pdfReference(10, 0)],
    ['an integer', pdfInteger(5)],
    ['a name', pdfName('Predictor')],
    ['an array holding an indirect reference with no resolver', pdfArray([pdfReference(10, 0)])],
    ['an array holding an integer', pdfArray([pdfInteger(5)])],
  ])('refuses DecodeParms given as %s', (_, value) => {
    const input = stream(deflateZlib(upRows), [
      ['Filter', pdfName('FlateDecode')],
      ['DecodeParms', value],
    ]);
    expect(() => decode(input)).toThrow(ParseError);
    expect(() => decode(input)).toThrow(/DecodeParms/u);
  });

  it.each([
    ['DecodeParms', pdfReference(9, 0)],
    ['a DecodeParms array entry', pdfArray([pdfReference(9, 0)])],
  ])('refuses %s whose reference resolves to an object that is not a dictionary', (_, value) => {
    const input = stream(deflateZlib(upRows), [
      ['Filter', pdfName('FlateDecode')],
      ['DecodeParms', value],
    ]);
    expect(() => decodeStream(input, { maxDecodedBytes: 1_048_576, warn: ignore, deref, meter: unlimited() })).toThrow(ParseError);
  });

  // ISO 32000-1:2008, 7.3.10 (quoted below): a DecodeParms reference to no object reads as null, which leaves the filter on its defaults.
  it.each([
    ['DecodeParms', pdfReference(8, 0)],
    ['a DecodeParms array entry', pdfArray([pdfReference(8, 0)])],
  ])('reads %s that refers to no object as the defaults', (_, value) => {
    const input = stream(deflateZlib(upRows), [
      ['Filter', pdfName('FlateDecode')],
      ['DecodeParms', value],
    ]);
    expect(decodeStream(input, { maxDecodedBytes: 1_048_576, warn: ignore, deref, meter: unlimited() })).toStrictEqual(upRows);
  });

  // ISO 32000-1:2008, 7.3.10: "An indirect reference to an undefined object shall not be considered an error by a conforming reader; it shall be treated as a reference to the null object."
  it('reads a null Filter, given directly, as a reference to the null object or as a reference to no object, as no filter', () => {
    expect(decode(stream(text, [['Filter', NULL]])).data).toStrictEqual(text);
    for (const reference of [pdfReference(11, 0), pdfReference(8, 0)]) {
      expect(decodeStream(stream(text, [['Filter', reference]]), { maxDecodedBytes: 1_048_576, warn: ignore, deref, meter: unlimited() })).toStrictEqual(text);
    }
  });

  // ISO 32000-1:2008, 7.4.10: a Crypt filter other than Identity needs the document's security handler.
  it('refuses data through a Crypt filter that needs decryption', () => {
    const crypt = stream(text, [
      ['Filter', pdfName('Crypt')],
      ['DecodeParms', dictionary([['Name', pdfName('StdCF')]])],
    ]);
    expect(() => decode(crypt)).toThrow(UnsupportedFeatureError);
    // An unknown filter is refused too; the message is what says decryption is the reason.
    expect(() => decode(crypt)).toThrow(/decryption/u);
  });

  // ISO 32000-1:2008, 7.4.10, Table 14: Name defaults to Identity; 7.6.5, Table 26: Identity "Input data shall be passed through without any processing."
  it.each([
    ['DecodeParms naming Identity', [['DecodeParms', dictionary([['Name', pdfName('Identity')]])]]],
    ['DecodeParms with no Name', [['DecodeParms', dictionary([['Type', pdfName('CryptFilterDecodeParms')]])]]],
    ['no DecodeParms', []],
  ] satisfies Array<[string, Array<[string, PdfDirectObject]>]>)('passes data through the Identity crypt filter given %s', (_, extra) => {
    expect(decode(stream(text, [['Filter', pdfName('Crypt')], ...extra])).data).toStrictEqual(text);
  });

  it('decodes the filters after an Identity crypt filter', () => {
    const input = stream(deflateZlib(upRows), [
      ['Filter', pdfArray([pdfName('Crypt'), pdfName('FlateDecode')])],
      ['DecodeParms', pdfArray([NULL, pngColumns4])],
    ]);
    expect(decode(input).data).toStrictEqual(upDecoded);
  });

  // ISO 32000-1:2008, 7.4.10: "The Crypt filter shall be the first filter in the Filter array entry."
  it('refuses an Identity crypt filter after the first filter', () => {
    const input = stream(deflateZlib(text), [['Filter', pdfArray([pdfName('FlateDecode'), pdfName('Crypt')])]]);
    expect(() => decode(input)).toThrow(ParseError);
    expect(() => decode(input)).toThrow(/first/u);
  });

  it('refuses a crypt filter Name that is not a name', () => {
    const crypt = stream(text, [
      ['Filter', pdfName('Crypt')],
      ['DecodeParms', dictionary([['Name', pdfInteger(1)]])],
    ]);
    expect(() => decode(crypt)).toThrow(ParseError);
  });

  const cryptNamed = (name: PdfDirectObject): PdfStream =>
    stream(text, [
      ['Filter', pdfName('Crypt')],
      ['DecodeParms', dictionary([['Name', name]])],
    ]);

  // ISO 32000-1:2008, 7.3.9: "Specifying the null object as the value of a dictionary entry (7.3.7, "Dictionary Objects") shall be equivalent to omitting the entry entirely", and a reference to a nonexistent object is treated as null, so Name takes its default, Identity.
  it.each([
    ['a reference to Identity', pdfReference(12, 0)],
    ['a reference to the null object', pdfReference(11, 0)],
    ['a reference to no object', pdfReference(8, 0)],
    ['null', NULL],
  ])('passes data through a crypt filter whose Name is %s', (_, name) => {
    expect(decodeStream(cryptNamed(name), { maxDecodedBytes: 1_048_576, warn: ignore, deref, meter: unlimited() })).toStrictEqual(text);
  });

  it('refuses a crypt filter whose Name refers to a crypt filter that needs decryption', () => {
    const crypt = cryptNamed(pdfReference(13, 0));
    expect(() => decodeStream(crypt, { maxDecodedBytes: 1_048_576, warn: ignore, deref, meter: unlimited() })).toThrow(UnsupportedFeatureError);
    expect(() => decodeStream(crypt, { maxDecodedBytes: 1_048_576, warn: ignore, deref, meter: unlimited() })).toThrow(/decryption/u);
  });

  it('refuses a crypt filter Name given as a reference with no resolver', () => {
    expect(() => decode(cryptNamed(pdfReference(12, 0)))).toThrow(ParseError);
  });
});

// PNG Up rows of three columns and the rows they decode to; read as rows of one column they decode to other bytes.
const upRows3 = Uint8Array.of(2, 1, 2, 3, 2, 1, 1, 1);
const upDecoded3 = Uint8Array.of(1, 2, 3, 2, 3, 4);

const decodeFollowing = (input: PdfStream): Uint8Array => decodeStream(input, { maxDecodedBytes: 1_048_576, warn: ignore, deref, meter: unlimited() });

const flateWith = (data: Uint8Array, parameters: Array<[string, PdfDirectObject]>): PdfStream =>
  stream(deflateZlib(data), [
    ['Filter', pdfName('FlateDecode')],
    ['DecodeParms', dictionary(parameters)],
  ]);

const filterRefused: unknown = expect.objectContaining({ reason: 'stream-filter' });

// The 256 byte values once each, which no deflate match can shorten, so a decoder writes them one at a time, deflated and in ASCIIHex.
const distinct = Uint8Array.from({ length: 256 }, (_, index) => index);
const meteredStreams = [
  ['FlateDecode', deflateZlib(distinct)],
  ['ASCIIHexDecode', latin1Bytes(`${distinct.toHex()}>`)],
] as const;

// A decode charges its input and then its output; its meter lies inside an outer budget with room to spare.
const charged = (filter: string, data: Uint8Array, limits: { readonly maxDecodedBytes: number; readonly meter: number }) => {
  const outer = processedBytesBudget(1_000_000);
  const meter = processedBytesBudget(limits.meter, [outer]);
  const result = outcome(() => decodeStream(stream(data, [['Filter', pdfName(filter)]]), { maxDecodedBytes: limits.maxDecodedBytes, warn: ignore, meter }));
  return ['value' in result ? result.value : result.reason, outer.used];
};

describe('charges when a decode is refused', () => {
  it.each(meteredStreams)('charges a refused %s decode one byte past the room it had, counting the bytes it produced once', (filter, data) => {
    const cost = data.length + distinct.length;
    expect(charged(filter, data, { maxDecodedBytes: 1_048_576, meter: cost })).toStrictEqual([distinct, cost]);
    expect(charged(filter, data, { maxDecodedBytes: 1_048_576, meter: cost - 1 })).toStrictEqual(['max-processed-bytes', cost]);
    expect(charged(filter, data, { maxDecodedBytes: 1_048_576, meter: cost - 100 })).toStrictEqual(['max-processed-bytes', cost - 99]);
  });

  it.each(meteredStreams)('charges a %s decode refused for maxDecodedBytes the bytes it produced', (filter, data) => {
    expect(charged(filter, data, { maxDecodedBytes: distinct.length - 1, meter: 1_000_000 })).toStrictEqual([
      'max-decoded-bytes',
      data.length + distinct.length - 1,
    ]);
  });
});

describe('decode parameters given by reference', () => {
  // ISO 32000-1:2008, 7.3.10: "Any object in a PDF file may be labelled as an indirect object", and a decode parameter is read through one reference as the other entries of DecodeParms are.
  it.each([
    [
      'Columns',
      [
        ['Predictor', pdfInteger(12)],
        ['Columns', pdfReference(14, 0)],
      ],
    ],
    [
      'Predictor',
      [
        ['Predictor', pdfReference(16, 0)],
        ['Columns', pdfInteger(3)],
      ],
    ],
  ] satisfies Array<[string, Array<[string, PdfDirectObject]>]>)('follows a %s given by reference', (_, parameters) => {
    expect(decodeFollowing(flateWith(upRows3, parameters))).toStrictEqual(upDecoded3);
  });

  it('follows an EarlyChange given by reference', () => {
    const literals = Uint8Array.from({ length: 254 }, (_, index) => index % 200);
    const data = packCodes([[256, 9], ...[...literals].map(byte => [byte, 9] as const), [257, 9], [0xff, 8]]);
    const input = stream(data, [
      ['Filter', pdfName('LZWDecode')],
      ['DecodeParms', dictionary([['EarlyChange', pdfReference(17, 0)]])],
    ]);
    expect(decodeFollowing(input)).toStrictEqual(literals);
  });

  // ISO 32000-1:2008, 7.3.9: "Specifying the null object as the value of a dictionary entry (7.3.7, "Dictionary Objects") shall be equivalent to omitting the entry entirely", and 7.3.10 reads a reference to no object as null; Columns then takes its default, 1. A direct null is not a case here: a dictionary reads it as absent before the decoder sees it.
  it.each([
    ['a reference to the null object', pdfReference(11, 0)],
    ['a reference to no object', pdfReference(8, 0)],
  ])('reads a Columns of %s as the default', (_, columns) => {
    const input = flateWith(Uint8Array.of(2, 5, 2, 1), [
      ['Predictor', pdfInteger(12)],
      ['Columns', columns],
    ]);
    expect(decodeFollowing(input)).toStrictEqual(Uint8Array.of(5, 6));
  });

  it('refuses a Columns whose reference leads to another reference', () => {
    const input = flateWith(upRows3, [
      ['Predictor', pdfInteger(12)],
      ['Columns', pdfReference(15, 0)],
    ]);
    expect(() => decodeFollowing(input)).toThrow(ParseError);
    expect(() => decodeFollowing(input)).toThrow(filterRefused);
  });
});

describe('references read before decoding', () => {
  // A decode stops at a filter it refuses, so the parameters of the filters after it are never read; the Columns of the FlateDecode after it, object 14, must not be followed.
  it.each([
    ['a filter it does not implement', pdfName('DCTDecode'), NULL, UnsupportedFeatureError, []],
    ['a crypt filter that needs decryption', pdfName('Crypt'), dictionary([['Name', pdfReference(13, 0)]]), UnsupportedFeatureError, ['13 0']],
    ['a Filter item that is not a name', pdfInteger(1), NULL, ParseError, []],
    ['an LZWDecode whose EarlyChange is not an integer', pdfName('LZWDecode'), dictionary([['EarlyChange', pdfName('X')]]), ParseError, []],
    ['a FlateDecode whose Columns is not an integer', pdfName('FlateDecode'), dictionary([['Columns', pdfReal(3)]]), ParseError, []],
  ])('follows no reference of the filters after %s', (_, first, parameters, error, references) => {
    const followed: Array<string> = [];
    const recording = (value: PdfDirectObject | undefined): PdfObject | undefined => {
      if (value?.kind === 'reference') {
        followed.push(`${String(value.objectNumber)} ${String(value.generation)}`);
      }
      return deref(value);
    };
    const input = stream(deflateZlib(upRows3), [
      ['Filter', pdfArray([first, pdfName('FlateDecode')])],
      [
        'DecodeParms',
        pdfArray([
          parameters,
          dictionary([
            ['Predictor', pdfInteger(12)],
            ['Columns', pdfReference(14, 0)],
          ]),
        ]),
      ],
    ]);
    expect(() => decodeStream(input, { maxDecodedBytes: 1_048_576, warn: ignore, deref: recording, meter: unlimited() })).toThrow(error);
    expect(followed).toStrictEqual(references);
  });
});

describe('stream filter refusals', () => {
  it.each([
    ['a Filter that is not a name', stream(text, [['Filter', pdfInteger(1)]])],
    [
      'a DecodeParms that is not a dictionary',
      stream(deflateZlib(upRows), [
        ['Filter', pdfName('FlateDecode')],
        ['DecodeParms', pdfInteger(5)],
      ]),
    ],
    ['a Crypt filter after the first filter', stream(deflateZlib(text), [['Filter', pdfArray([pdfName('FlateDecode'), pdfName('Crypt')])]])],
    ['a decode parameter that is not an integer', flateWith(upRows3, [['Columns', pdfReal(3)]])],
    [
      'a crypt filter Name that is not a name',
      stream(text, [
        ['Filter', pdfName('Crypt')],
        ['DecodeParms', dictionary([['Name', pdfInteger(1)]])],
      ]),
    ],
  ])('refuses %s with the reason stream-filter', (_, input) => {
    expect(() => decode(input)).toThrow(ParseError);
    expect(() => decode(input)).toThrow(filterRefused);
  });

  it.each([
    ['a filter it does not implement', 'stream-filter', stream(text, [['Filter', pdfName('JBIG2Decode')]])],
    [
      'a crypt filter that needs decryption',
      'crypt-filter',
      stream(text, [
        ['Filter', pdfName('Crypt')],
        ['DecodeParms', dictionary([['Name', pdfName('StdCF')]])],
      ]),
    ],
  ])('refuses %s with the reason %s', (_, reason, input) => {
    expect(() => decode(input)).toThrow(UnsupportedFeatureError);
    expect(() => decode(input)).toThrow(expect.objectContaining({ reason }));
  });
});

describe('filter names', () => {
  const payload = new TextEncoder().encode('Man is distinguished');

  // ISO 32000-1:2008, Table 94 gives the abbreviated filter names, which decode as the full names do.
  it.each([
    ['A85', 'ASCII85Decode', new TextEncoder().encode('9jqo^BlbD-BleB1DJ+*+F(f,q~>')],
    ['LZW', 'LZWDecode', lzwLiterals(payload)],
    ['Fl', 'FlateDecode', deflateZlib(payload)],
    ['RL', 'RunLengthDecode', Uint8Array.of(payload.length - 1, ...payload, 128)],
    ['AHx', 'ASCIIHexDecode', hexText(payload)],
  ])('decodes %s as %s', (abbreviation, name, data) => {
    expect([decode(stream(data, [['Filter', pdfName(abbreviation)]])).data, decode(stream(data, [['Filter', pdfName(name)]])).data]).toStrictEqual([
      payload,
      payload,
    ]);
  });

  it.each([
    ['CCF', /CCITTFaxDecode/u],
    ['DCT', /DCTDecode/u],
  ])('refuses %s and names the filter it abbreviates', (abbreviation, name) => {
    const input = stream(text, [['Filter', pdfName(abbreviation)]]);
    expect(() => decode(input)).toThrow(UnsupportedFeatureError);
    expect(() => decode(input)).toThrow(name);
  });
});

describe('LZWDecode parameters', () => {
  it('reads EarlyChange from DecodeParms', () => {
    // 254 literal codes after a clear fill the table to 511 entries, so EOD is written with 9 bits, as EarlyChange 0 reads it; EarlyChange 1 reads 10 bits there, which with the byte after it name no table entry.
    const literals = Uint8Array.from({ length: 254 }, (_, index) => index % 200);
    const data = packCodes([[256, 9], ...[...literals].map(byte => [byte, 9] as const), [257, 9], [0xff, 8]]);
    const late = stream(data, [
      ['Filter', pdfName('LZWDecode')],
      ['DecodeParms', dictionary([['EarlyChange', pdfInteger(0)]])],
    ]);
    const early = stream(data, [['Filter', pdfName('LZWDecode')]]);
    expect(decode(late).data).toStrictEqual(literals);
    expect(() => decode(early)).toThrow(ParseError);
  });

  it('applies a PNG predictor from DecodeParms', () => {
    const input = stream(lzwLiterals(upRows), [
      ['Filter', pdfName('LZWDecode')],
      ['DecodeParms', pngColumns4],
    ]);
    expect(decode(input).data).toStrictEqual(upDecoded);
  });
});

const decodeWithin = (input: PdfStream, meter: WorkBudget, maxDecodedBytes = 1_048_576): Uint8Array =>
  decodeStream(input, { maxDecodedBytes, meter, warn: ignore });

const exhausted: unknown = expect.objectContaining({ name: 'ResourceLimitError', reason: 'max-processed-bytes' });

const contextOf = (meter: WorkBudget, follow: typeof deref) => ({ maxDecodedBytes: 1024, meter, warn: ignore, deref: follow });

// RunLengthDecode filters over their end-of-data byte alone (ISO 32000-1:2008, 7.4.5), which any number of them decodes to nothing, each filter's name behind a reference.
const runs = (filters: number, parameters: number): PdfStream =>
  stream(Uint8Array.of(128), [
    ['Filter', pdfArray(Array.from({ length: filters }, () => pdfReference(20, 0)))],
    ['DecodeParms', pdfArray(Array.from({ length: parameters }, () => NULL))],
  ]);

describe('the items of Filter and DecodeParms', () => {
  type Read = (input: PdfStream, meter: WorkBudget, follow: typeof deref) => void;
  // Each function that reads a stream's filters, and the bytes of the data it charges beside their items.
  const readers: ReadonlyArray<readonly [string, number, Read]> = [
    ['decodeStream', 1, (input, meter, follow) => decodeStream(input, contextOf(meter, follow))],
    ['decodeOwnedStream stopping at an image filter', 1, (input, meter, follow) => decodeOwnedStream(input, contextOf(meter, follow), true, undefined)],
    ['decodeWithEnds', 1, (input, meter, follow) => decodeWithEnds(input, contextOf(meter, follow))],
    ['readStreamFilters', 0, (input, meter, follow) => readStreamFilters(input, follow, meter)],
    [
      'readDecodeInputs',
      0,
      (input, meter, follow) => {
        readDecodeInputs(input, follow, meter);
      },
    ],
  ];
  const reading = (read: Read, input: PdfStream) => {
    const meter = unlimited();
    let follows = 0;
    const result = outcome(() => {
      read(input, meter, value => {
        follows += value?.kind === 'reference' ? 1 : 0;
        return value?.kind === 'reference' ? pdfName('RL') : value;
      });
    });
    return { result, follows, used: meter.used };
  };

  // Table 5 sets no limit on the filters of a chain, and 32 filters that decode and the identity Crypt filter are the most that decode as a stream.
  it.each(readers)('are read in each array by %s however many there are, each charged 128', (_name, data, read) => {
    expect([reading(read, runs(33, 33)), reading(read, runs(34, 400))]).toStrictEqual([
      { result: outcome(() => undefined), follows: 33, used: data + 66 * 128 },
      { result: outcome(() => undefined), follows: 34, used: data + 434 * 128 },
    ]);
  });

  it('are charged before any is read, so that a chain ends where the budget does', () => {
    let follows = 0;
    const meter = processedBytesBudget(1 + 34 * 128 - 1);
    const read = (): Uint8Array =>
      decodeStream(
        runs(34, 0),
        contextOf(meter, value => {
          follows += value?.kind === 'reference' ? 1 : 0;
          return value;
        }),
      );
    expect(read).toThrow(exhausted);
    expect(follows).toBe(0);
  });

  it('decode data through 40 filters, each charged what it gives', () => {
    // Each layer is one literal run of the layer inside it and the end-of-data byte (ISO 32000-1:2008, 7.4.5), 2 bytes longer.
    const data = Array.from({ length: 40 }).reduce<Uint8Array>(inner => Uint8Array.of(inner.length - 1, ...inner, 128), Uint8Array.of(65));
    const input = stream(data, [['Filter', pdfArray(Array.from({ length: 40 }, () => pdfName('RL')))]]);
    const meter = unlimited();
    expect(decodeStream(input, contextOf(meter, deref))).toStrictEqual(Uint8Array.of(65));
    // The 81 bytes of the outermost layer, and 79, 77 down to 1 of those inside it.
    expect(meter.used).toBe(81 + 40 * 128 + 40 * 40);
  });

  // An array of 2 numbers and a dictionary of 1, 5 values with the dictionary's own 2, which two filters share, and another of one value.
  it('are followed by parameter dictionaries that a result copies once each, charged 128 for each value in them', () => {
    const shared = dictionary([
      ['Predictor', pdfInteger(1)],
      ['Private', pdfArray([pdfInteger(1), dictionary([['K', pdfInteger(2)]])])],
    ]);
    const input = stream(Uint8Array.of(128), [
      ['Filter', pdfArray(['DCT', 'Fl', 'LZW'].map(name => pdfName(name)))],
      ['DecodeParms', pdfArray([shared, shared, dictionary([['EarlyChange', pdfInteger(0)]])])],
    ]);
    const meter = unlimited();
    const filters = readStreamFilters(input, deref, meter);
    expect(meter.used).toBe(6 * 128 + (5 + 1) * 128);
    expect(filters.map(({ parameters }) => parameters?.size)).toStrictEqual([2, 2, 1]);
    expect([filters[0]?.parameters === filters[1]?.parameters, shared.kind === 'dictionary' && filters[0]?.parameters === shared.entries]).toStrictEqual([
      true,
      false,
    ]);
    const short = processedBytesBudget(6 * 128 + 5 * 128);
    expect(() => readStreamFilters(input, deref, short)).toThrow(exhausted);
  });

  it('are not charged when Filter is a name and DecodeParms a dictionary', () => {
    const meter = unlimited();
    const input = stream(deflateZlib(upRows), [
      ['Filter', pdfName('Fl')],
      ['DecodeParms', pngColumns4],
    ]);
    expect(decodeStream(input, contextOf(meter, deref))).toStrictEqual(upDecoded);
    expect(meter.used).toBe(input.data.length + upRows.length + upDecoded.length);
  });

  it('quote 256 bytes of a longer name in the error of a decode, and are given whole, their bytes charged, when only read', () => {
    const name = `${'N'.repeat(255)}MO`;
    const input = stream(new Uint8Array(0), [['Filter', { kind: 'name', bytes: latin1Bytes(name) }]]);
    const decoding = () => decodeStream(input, contextOf(unlimited(), deref));
    expect(decoding).toThrow(UnsupportedFeatureError);
    expect(decoding).toThrow(`${'N'.repeat(255)}M filter`);
    const meter = unlimited();
    expect(readStreamFilters(input, deref, meter)).toStrictEqual([{ name, parameters: undefined }]);
    expect(meter.used).toBe(257);
  });
});

const follow = (value: PdfDirectObject | undefined) => (value?.kind === 'reference' ? pdfName('DCT') : value);

describe('the names a Filter entry gives', () => {
  it('are read through references, in order, abbreviations expanded, a longer name cut and an item that is no name undefined', () => {
    const long: PdfDirectObject = { kind: 'name', bytes: latin1Bytes(`${'N'.repeat(255)}MO`) };
    expect([
      streamFilterNames(undefined, follow, unlimited()),
      streamFilterNames(pdfReference(20, 0), follow, unlimited()),
      streamFilterNames(pdfArray([pdfName('A85'), pdfReference(20, 0), pdfInteger(1), long, pdfName('Crypt')]), follow, unlimited()),
    ]).toStrictEqual([[], ['DCTDecode'], ['ASCII85Decode', 'DCTDecode', undefined, `${'N'.repeat(255)}M`, 'Crypt']]);
  });

  it('are any number, each item of an array charged 128 bytes before any is read', () => {
    const names = pdfArray(Array.from({ length: 34 }, () => pdfReference(20, 0)));
    const read = (maxBytes: number) => {
      const meter = new WorkBudget(maxBytes, 'max-processed-bytes', 'exhausted');
      let follows = 0;
      const result = outcome(() => {
        expect(
          streamFilterNames(
            names,
            value => {
              follows += value?.kind === 'reference' ? 1 : 0;
              return follow(value);
            },
            meter,
          ),
        ).toStrictEqual(names.items.map(() => 'DCTDecode'));
      });
      return { result, follows };
    };
    expect([read(34 * 128), read(34 * 128 - 1)]).toStrictEqual([
      { result: outcome(() => undefined), follows: 34 },
      {
        result: outcome(() => {
          throw new ResourceLimitError('max-processed-bytes', 'exhausted');
        }),
        follows: 0,
      },
    ]);
  });
});

describe('stopping at an image filter', () => {
  it("gives the filters from it on with the stream's own parameter dictionaries, not copies", () => {
    const parameters = new PdfDictionaryEntries([[pdfName('ColorTransform').bytes, pdfInteger(0)]]);
    const input = stream(latin1Bytes('41>'), [
      ['Filter', pdfArray([pdfName('AHx'), pdfName('DCT')])],
      ['DecodeParms', pdfArray([NULL, pdfDictionary(parameters)])],
    ]);
    const { remainingFilters } = decodeOwnedStream(input, contextOf(unlimited(), deref), true, undefined);
    expect(remainingFilters.map(filter => [filter.name, filter.parameters === parameters])).toStrictEqual([['DCTDecode', true]]);
  });

  it.each([
    { name: 'an unknown filter', tail: pdfName('Other'), parameters: NULL, error: UnsupportedFeatureError, reason: 'stream-filter' },
    {
      name: 'Crypt outside the first position',
      tail: pdfName('Crypt'),
      parameters: dictionary([['Name', pdfName('StdCF')]]),
      error: ParseError,
      reason: 'stream-filter',
    },
    { name: 'a non-name filter', tail: pdfInteger(42), parameters: NULL, error: ParseError, reason: 'stream-filter' },
    { name: 'a non-dictionary DecodeParms entry', tail: pdfName('FlateDecode'), parameters: pdfInteger(42), error: ParseError, reason: 'stream-filter' },
    {
      name: 'an indirect non-integer Columns',
      tail: pdfName('FlateDecode'),
      parameters: dictionary([['Columns', pdfReference(9, 0)]]),
      error: ParseError,
      reason: 'stream-filter',
    },
    {
      name: 'an out-of-range Columns with a predictor',
      tail: pdfName('LZWDecode'),
      parameters: dictionary([
        ['Predictor', pdfInteger(12)],
        ['Columns', pdfInteger(0)],
      ]),
      error: ParseError,
      reason: 'stream-filter',
    },
  ])('refuses $name after an image filter without decoding the prefix', ({ tail, parameters, error, reason }) => {
    const data = deflateZlib(new Uint8Array(1024).fill(9));
    const input = stream(data, [
      ['Filter', pdfArray([pdfName('FlateDecode'), pdfName('DCTDecode'), tail])],
      ['DecodeParms', pdfArray([NULL, NULL, parameters])],
    ]);
    const meter = unlimited();
    const context = { maxDecodedBytes: 1024, meter, warn: ignore, deref };
    expect(() => decodeOwnedStream(input, context, true, undefined)).toThrow(error);
    // The data and the six items of Filter and DecodeParms, 128 each.
    expect(meter.used).toBe(data.length + 768);
    const nextMeter = unlimited();
    expect(() => decodeOwnedStream(input, { ...context, meter: nextMeter }, true, undefined)).toThrow(expect.objectContaining({ reason }));
    expect(nextMeter.used).toBe(data.length + 768);
  });

  it('refuses malformed parameters before the first image filter without decoding the prefix', () => {
    const data = deflateZlib(new Uint8Array(1024).fill(9));
    const input = stream(data, [
      ['Filter', pdfArray([pdfName('FlateDecode'), pdfName('LZWDecode'), pdfName('DCTDecode')])],
      ['DecodeParms', pdfArray([NULL, dictionary([['EarlyChange', pdfName('Oops')]])])],
    ]);
    const meter = unlimited();
    expect(() => decodeOwnedStream(input, { maxDecodedBytes: 1024, meter, warn: ignore }, true, undefined)).toThrow(ParseError);
    expect(meter.used).toBe(data.length + 5 * 128);
    expect(() => decodeOwnedStream(input, { maxDecodedBytes: 1024, meter: unlimited(), warn: ignore }, true, undefined)).toThrow(filterRefused);
  });
});

// The LZW codes of `count` bytes of 7 after a clear.
const sevens = (count: number): ReadonlyArray<readonly [number, number]> => [[256, 9], ...Array.from({ length: count }, () => [7, 9] as const)];

describe('decoded byte limits', () => {
  it.each([
    ['FlateDecode', deflateZlib(new Uint8Array(300).fill(7))],
    // Cleared halfway, so that every code has 9 bits (ISO 32000-1:2008, 7.4.4.2).
    ['LZWDecode', packCodes([...sevens(150), ...sevens(150), [257, 9]])],
    ['RunLengthDecode', Uint8Array.of(257 - 128, 7, 257 - 128, 7, 257 - 44, 7, 128)],
  ])('takes no output buffer longer than the limit for %s', (name, data) => {
    const input = stream(data, [['Filter', pdfName(name)]]);
    const held = new HeldBytes();
    const context = { ...contextOf(unlimited(), deref), maxDecodedBytes: 300, held: held.account('The decode') };
    expect(decodeStream(input, context)).toStrictEqual(new Uint8Array(300).fill(7));
    // The 256-byte buffer grows to the limit rather than to 512, and the 300 bytes of the result are copied out of it.
    expect([held.peakBytes, held.usedBytes]).toStrictEqual([600, 300]);
  });

  it.each([
    { name: 'FlateDecode', data: deflateZlib(upRows) },
    { name: 'LZWDecode', data: lzwLiterals(upRows) },
  ])('limits $name PNG output after removing row tags', ({ name, data }) => {
    const input = stream(data, [
      ['Filter', pdfName(name)],
      ['DecodeParms', pngColumns4],
    ]);
    const budget = data.length + upRows.length + upDecoded.length;
    expect(decodeWithin(input, processedBytesBudget(budget), upDecoded.length)).toStrictEqual(upDecoded);
    const tooSmall = () => decodeWithin(input, unlimited(), upDecoded.length - 1);
    expect(tooSmall).toThrow(ResourceLimitError);
    expect(tooSmall).toThrow(expect.objectContaining({ reason: 'max-decoded-bytes' }));
    const tooLittleWork = () => decodeWithin(input, processedBytesBudget(budget - 1), upDecoded.length);
    expect(tooLittleWork).toThrow(ResourceLimitError);
    expect(tooLittleWork).toThrow(exhausted);
  });

  it('bounds Identity Crypt output even when the next filter shrinks it', () => {
    const data = latin1Bytes('414243>');
    const input = stream(data, [['Filter', pdfArray([pdfName('Crypt'), pdfName('ASCIIHexDecode')])]]);
    expect(decodeWithin(input, unlimited(), data.length)).toStrictEqual(latin1Bytes('ABC'));
    const tooSmall = () => decodeWithin(input, unlimited(), data.length - 1);
    expect(tooSmall).toThrow(ResourceLimitError);
    expect(tooSmall).toThrow(expect.objectContaining({ reason: 'max-decoded-bytes' }));
  });

  it('checks the size of a segmented Identity Crypt input before the next filter', () => {
    const spans = ['12', '3', '4>'].map(latin1Bytes);
    const input = stream({ byteLength: 5, spans }, [['Filter', pdfArray([pdfName('Crypt'), pdfName('ASCIIHexDecode')])]]);
    // Five bytes read, two written and two items of Filter.
    const meter = processedBytesBudget(263);
    expect(decodeStream(input, { maxDecodedBytes: 5, meter, warn: ignore })).toStrictEqual(Uint8Array.of(0x12, 0x34));
    expect(meter.used).toBe(263);
    const over = (): Uint8Array => decodeStream(input, { maxDecodedBytes: 4, meter: processedBytesBudget(261), warn: ignore });
    expect(over).toThrow(ResourceLimitError);
    expect(over).toThrow(expect.objectContaining({ reason: 'max-decoded-bytes' }));
  });
});

describe('processed bytes', () => {
  const plain = Uint8Array.from({ length: 3000 }, (_, index) => (index * 7 + (index >> 4)) % 251);
  const deflated = deflateZlib(plain);
  const flate = stream(deflated, [['Filter', pdfName('FlateDecode')]]);

  it('charges the raw bytes and the bytes each filter produces, passing at their sum and refusing one byte less', () => {
    const total = deflated.length + plain.length;
    const meter = processedBytesBudget(total);
    expect([decodeWithin(flate, meter), meter.used]).toStrictEqual([plain, total]);
    expect(() => decodeWithin(flate, processedBytesBudget(total - 1))).toThrow(exhausted);
  });

  it('charges the predictor output on top of the inflated bytes', () => {
    const predicted = stream(deflateZlib(upRows), [
      ['Filter', pdfName('FlateDecode')],
      ['DecodeParms', pngColumns4],
    ]);
    const total = predicted.data.byteLength + upRows.length + upDecoded.length;
    const meter = processedBytesBudget(total);
    expect([decodeWithin(predicted, meter), meter.used]).toStrictEqual([upDecoded, total]);
    expect(() => decodeWithin(predicted, processedBytesBudget(total - 1))).toThrow(exhausted);
  });

  it('charges the output a Flate stream produced before an invalid block', () => {
    // A stored block that is not the last (RFC 1951, 3.2.4), followed by a block of the reserved type 11, which inflate refuses.
    const stored = plain.subarray(0, 700);
    const truncated = Uint8Array.of(0x78, 0x01, 0x00, 700 & 0xff, 700 >> 8, ~700 & 0xff, (~700 >> 8) & 0xff, ...stored, 0x07);
    const meter = processedBytesBudget(Number.MAX_SAFE_INTEGER);
    expect(() => decodeWithin(stream(truncated, [['Filter', pdfName('FlateDecode')]]), meter)).toThrow(ParseError);
    expect(meter.used).toBe(truncated.length + stored.length);
  });

  it('charges the predictor output of a complete inflate whose rows the predictor refuses', () => {
    // The second row's tag 5 is not a PNG filter type, so the predictor fails after it was charged.
    const rows = Uint8Array.of(0, 1, 2, 3, 4, 5, 1, 2, 3, 4);
    const refused = stream(deflateZlib(rows), [
      ['Filter', pdfName('FlateDecode')],
      ['DecodeParms', pngColumns4],
    ]);
    const meter = processedBytesBudget(Number.MAX_SAFE_INTEGER);
    expect(() => decodeWithin(refused, meter)).toThrow(ParseError);
    expect(meter.used).toBe(refused.data.byteLength + rows.length + 8);
  });

  // ISO 32000-1:2008, 7.4.4.3, Table 8 gives the values each parameter may hold, and 7.4.4.4, Table 10 the predictors. The data is a zlib header with wrong check bits (RFC 1950, 2.2) or an LZW code outside the table, so a decode that reached it would report the data instead.
  it.each([
    { filter: 'FlateDecode', predictor: 2, colors: 0, error: ParseError },
    { filter: 'FlateDecode', predictor: 9, colors: 1, error: UnsupportedFeatureError },
    { filter: 'LZWDecode', predictor: 2, colors: 0, error: ParseError },
    { filter: 'LZWDecode', predictor: 9, colors: 1, error: UnsupportedFeatureError },
  ])(
    'refuses $filter Predictor $predictor with Colors $colors before the filter decodes, charging only the encoded bytes',
    ({ filter, predictor, colors, error }) => {
      const data = filter === 'FlateDecode' ? Uint8Array.of(0x78, 0x02, 0x03, 0x00) : packCodes([[300, 9]]);
      const input = stream(data, [
        ['Filter', pdfName(filter)],
        [
          'DecodeParms',
          dictionary([
            ['Predictor', pdfInteger(predictor)],
            ['Colors', pdfInteger(colors)],
          ]),
        ],
      ]);
      const meter = unlimited();
      const refused = (): Uint8Array => decodeWithin(input, meter);
      expect(refused).toThrow(error);
      expect(meter.used).toBe(data.length);
      expect(refused).toThrow(expect.objectContaining({ reason: 'stream-filter' }));
    },
  );

  // Each filter's output passes the budget part way through, after the raw bytes were charged.
  const midway = [
    { filter: 'FlateDecode', data: deflated, produced: plain.length },
    { filter: 'ASCIIHexDecode', data: latin1Bytes(`${'41'.repeat(600)}>`), produced: 600 },
    { filter: 'ASCII85Decode', data: latin1Bytes(`${'z'.repeat(150)}~>`), produced: 600 },
    { filter: 'RunLengthDecode', data: Uint8Array.of(129, 1, 129, 2, 129, 3, 129, 4, 129, 5, 128), produced: 640 },
    { filter: 'LZWDecode', data: lzwLiterals(Uint8Array.from({ length: 200 }, (_, index) => 65 + (index % 26))), produced: 200 },
  ];

  it.each(midway)('refuses $filter output past the budget with the budget reason, and past maxDecodedBytes with that one', ({ filter, data, produced }) => {
    const input = stream(data, [['Filter', pdfName(filter)]]);
    const fits = processedBytesBudget(data.length + produced);
    expect(decodeWithin(input, fits).length).toBe(produced);
    expect(() => decodeWithin(input, processedBytesBudget(data.length + produced - 1))).toThrow(exhausted);
    expect(() => decodeWithin(input, processedBytesBudget(data.length + produced), produced - 1)).toThrow(
      expect.objectContaining({ name: 'ResourceLimitError', reason: 'max-decoded-bytes' }),
    );
  });
});

// What decoding with ends gives: for each filter its input length, end and output length, and the filters left.
const ends = (input: PdfStream & { readonly data: Uint8Array }, finalLimit?: number): ReadonlyArray<unknown> | undefined => {
  const found = decodeWithEnds(input, { maxDecodedBytes: 1_000_000, meter: unlimited(), warn: ignore }, finalLimit);
  return found === undefined
    ? undefined
    : [found.steps.map(step => [step.input.byteLength, step.end, step.data.byteLength]), found.remainingFilters.map(filter => filter.name)];
};

describe('decoding with the end of each filter', () => {
  it('charges encoded and decoded bytes at the work limit and propagates one byte past it', () => {
    const bytes = latin1Bytes('112B>');
    for (const data of [bytes, ...atEveryCut(bytes)]) {
      const input = stream(data, [['Filter', pdfName('ASCIIHexDecode')]]);
      const meter = processedBytesBudget(7);
      expect(decodeWithEnds(input, { maxDecodedBytes: 2, meter, warn: ignore }, 2)).toStrictEqual({
        steps: [{ input: data, data: Uint8Array.of(17, 43), end: 5 }],
        remainingFilters: [],
      });
      expect(meter.used).toBe(7);
      const read = () => decodeWithEnds(input, { maxDecodedBytes: 2, meter: processedBytesBudget(6), warn: ignore }, 2);
      expect(read).toThrow(ResourceLimitError);
      expect(read).toThrow(expect.objectContaining({ reason: 'max-processed-bytes' }));
    }
  });

  // A zlib stream of eight bytes, written as hexadecimal digits with white space after its >.
  const zlib = deflateZlib(latin1Bytes('ABCDEFGH'));
  const chained = () => stream(latin1Bytes(`${new TextDecoder().decode(hexText(zlib))}>\n `), [['Filter', pdfArray([pdfName('AHx'), pdfName('Fl')])]]);

  it('gives each filter its input, the end of its data and its output, up to the first image filter', () => {
    const image = stream(latin1Bytes(`${new TextDecoder().decode(hexText(Uint8Array.of(0xff, 0xd8)))}>`), [
      ['Filter', pdfArray([pdfName('AHx'), pdfName('DCT'), pdfName('Fl')])],
    ]);
    expect([ends(chained()), ends(image)]).toStrictEqual([
      [
        [
          [zlib.length * 2 + 3, zlib.length * 2 + 1, zlib.length],
          [zlib.length, zlib.length, 8],
        ],
        [],
      ],
      [[[5, 5, 2]], ['DCTDecode', 'FlateDecode']],
    ]);
  });

  it('bounds the output of the last filter by the limit given, and refuses a byte more', () => {
    expect(ends(chained(), 8)).toStrictEqual(ends(chained()));
    expect(ends(chained(), 7)).toBeUndefined();
  });
});

const toAsciiHex = (data: Uint8Array): Uint8Array => Uint8Array.of(...hexText(data), 0x3e);
const toRunLength = (data: Uint8Array): Uint8Array => {
  const encoded: Array<number> = [];
  for (let offset = 0; offset < data.length; offset += 128) {
    const run = data.subarray(offset, offset + 128);
    encoded.push(run.length - 1, ...run);
  }
  return Uint8Array.of(...encoded, 128);
};
// ISO 32000-1:2008, 7.4.4.2. Clear before a literal reaches the first code width change.
const toLzw = (data: Uint8Array): Uint8Array => {
  const codes: Array<readonly [number, number]> = [];
  for (const [index, byte] of data.entries()) {
    if (index % 128 === 0) {
      codes.push([256, 9]);
    }
    codes.push([byte, 9]);
  }
  return packCodes([...codes, [257, 9]]);
};

const readFilterChain = (data: StreamBytes, entries: Array<[string, PdfDirectObject]>, budget = 1_000_000, limit = 100_000, output = 1_000_000) => {
  const meter = processedBytesBudget(budget);
  const outputMeter = new WorkBudget(output, 'max-filter-output-bytes', 'filter output budget exhausted');
  const warnings: Array<LoadWarning> = [];
  const result = outcome(
    () =>
      decodeOwnedStream(
        stream(data, entries),
        {
          maxDecodedBytes: limit,
          meter,
          outputMeter,
          deref,
          warn: warning => {
            warnings.push(warning);
          },
        },
        false,
        undefined,
      ).data,
  );
  return { result, warnings, rawWork: meter.used, outputWork: outputMeter.used };
};

describe('segmented filter chains', () => {
  const firstFilters = [
    ['FlateDecode', deflateZlib],
    ['LZWDecode', toLzw],
    ['ASCII85Decode', encodeAscii85],
    ['ASCIIHexDecode', toAsciiHex],
    ['RunLengthDecode', toRunLength],
    ['Crypt', (data: Uint8Array): Uint8Array => data],
  ] as const;
  const lzwParams = dictionary([
    ['EarlyChange', pdfInteger(0)],
    ['Predictor', pdfReference(16, 0)],
    ['Colors', pdfInteger(1)],
    ['BitsPerComponent', pdfInteger(8)],
    ['Columns', pdfInteger(4)],
  ]);
  const tiffParams = dictionary([
    ['Predictor', pdfInteger(2)],
    ['Colors', pdfInteger(1)],
    ['BitsPerComponent', pdfInteger(4)],
    ['Columns', pdfInteger(3)],
  ]);

  it.each(firstFilters)('decodes %s first with positional, default and indirect parameters at every cut', (first, encode) => {
    const baseParams = first === 'Crypt' ? dictionary([['Name', pdfReference(12, 0)]]) : NULL;
    const inner = [
      { name: 'ASCIIHexDecode', data: latin1Bytes('B1437>'), params: NULL, decoded: Uint8Array.of(177, 67, 112) },
      { name: 'LZWDecode', data: toLzw(upRows), params: lzwParams, decoded: upDecoded },
      { name: 'FlateDecode', data: deflateZlib(upRows), params: pdfReference(10, 0), decoded: upDecoded },
      { name: 'FlateDecode', data: deflateZlib(Uint8Array.of(0x32, 0x4f, 0x1e, 0x1a)), params: tiffParams, decoded: Uint8Array.of(0x35, 0x9f, 0x1f, 0x0a) },
    ];
    for (const { name, data, params, decoded } of inner) {
      const bytes = encode(data);
      const entries: Array<[string, PdfDirectObject]> = [
        ['Filter', pdfArray([pdfName(first), pdfName(name)])],
        ['DecodeParms', pdfArray([baseParams, params])],
      ];
      const expected = readFilterChain(bytes, entries);
      expect(expected.result).toStrictEqual({ value: decoded });
      for (const split of atEveryCut(bytes)) {
        expect(readFilterChain(split, entries)).toStrictEqual(expected);
      }
    }
  });

  it.each(firstFilters.slice(0, 5))('charges raw input, output and partial output from %s at the limit and one past', (name, encode) => {
    const decoded = Uint8Array.of(7, 211, 67, 71, 19);
    const bytes = encode(decoded);
    const entries: Array<[string, PdfDirectObject]> = [['Filter', pdfName(name)]];
    const expected = readFilterChain(bytes, entries, bytes.length, decoded.length, decoded.length);
    expect(expected).toStrictEqual({ result: { value: decoded }, warnings: [], rawWork: bytes.length, outputWork: decoded.length });
    for (const split of atEveryCut(bytes)) {
      expect(readFilterChain(split, entries, bytes.length, decoded.length, decoded.length)).toStrictEqual(expected);
      expect(readFilterChain(split, entries, bytes.length - 1).result).toStrictEqual({ type: ResourceLimitError, reason: 'max-processed-bytes' });
      expect(readFilterChain(split, entries, bytes.length, decoded.length - 1)).toStrictEqual(
        readFilterChain(bytes, entries, bytes.length, decoded.length - 1),
      );
      expect(readFilterChain(split, entries, bytes.length, decoded.length, decoded.length - 1)).toStrictEqual(
        readFilterChain(bytes, entries, bytes.length, decoded.length, decoded.length - 1),
      );
    }
  });

  it.each([
    ['FlateDecode', deflateZlib],
    ['LZWDecode', toLzw],
  ] as const)('limits %s with PNG row tags and a tag-only final row at every cut', (name, encode) => {
    const rows = Uint8Array.of(...upRows, 2);
    const bytes = encode(rows);
    const entries: Array<[string, PdfDirectObject]> = [
      ['Filter', pdfName(name)],
      ['DecodeParms', pngColumns4],
    ];
    const produced = rows.length + upDecoded.length;
    const expected = readFilterChain(bytes, entries, bytes.length, upDecoded.length, produced);
    expect(expected).toStrictEqual({ result: { value: upDecoded }, warnings: [], rawWork: bytes.length, outputWork: produced });
    for (const split of atEveryCut(bytes)) {
      expect(readFilterChain(split, entries, bytes.length, upDecoded.length, produced)).toStrictEqual(expected);
      for (const [decoded, output] of [
        [upDecoded.length - 1, produced],
        [upDecoded.length, produced - 1],
      ] as const) {
        expect(readFilterChain(split, entries, bytes.length, decoded, output)).toStrictEqual(readFilterChain(bytes, entries, bytes.length, decoded, output));
      }
    }
  });

  it('preserves typed errors, warnings and work after damaged data at every cut', () => {
    const encoded = deflateZlib(upRows, { level: 0 });
    const entries: Array<[string, PdfDirectObject]> = [
      ['Filter', pdfName('FlateDecode')],
      ['DecodeParms', pngColumns4],
    ];
    for (const data of [
      encoded.subarray(0, encoded.length - 2),
      encoded.subarray(0, 9),
      Uint8Array.of(...encoded.subarray(0, encoded.length - 1), 99, 77),
      deflateZlib(Uint8Array.of(2, 19, 41, 53, 67, 7, 29)),
    ]) {
      for (const split of atEveryCut(data)) {
        expect(readFilterChain(split, entries)).toStrictEqual(readFilterChain(data, entries));
      }
    }
  });

  describe('properties', () => {
    it('decodes generated chains with and without prediction equivalently across cuts', async () => {
      await fc.assert(
        fc.property(
          fc.uint8Array({ minLength: 512, maxLength: 1536 }),
          cutPositions,
          fc.constantFrom(...firstFilters),
          fc.boolean(),
          (bytes, cuts, [first, encode], withPredictor) => {
            const rows = bytes.slice();
            for (let row = 0; row < rows.length; row += 5) {
              rows[row] = (rows[row] ?? 0) % 5;
            }
            const input = encode(deflateZlib(withPredictor ? rows : bytes));
            const entries: Array<[string, PdfDirectObject]> = [
              ['Filter', pdfArray([pdfName(first), pdfName('FlateDecode')])],
              ['DecodeParms', pdfArray([NULL, withPredictor ? pngColumns4 : NULL])],
            ];
            expect(readFilterChain(atCuts(input, cuts), entries)).toStrictEqual(readFilterChain(input, entries));
          },
        ),
      );
    });
  });
});
