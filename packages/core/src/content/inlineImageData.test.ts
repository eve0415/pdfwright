import type { PdfDirectObject } from '../object/pdfObject.ts';
import type { InlineImageSpace } from './inlineImageData.ts';

import fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { ResourceLimitError } from '../error/resourceLimitError.ts';
import { processedBytesBudget } from '../error/workBudget.ts';
import { deflateZlib } from '../flate/deflate.ts';
import { pdfArray, pdfName } from '../object/pdfObject.ts';
import { DEFAULT_MAX_TOKEN_BYTES, Lexer } from '../parse/lexer.ts';
import { latin1Bytes, latin1Text } from '../testing/pdfBuilder.ts';

import { directValues, readContent } from './contentOperations.ts';
import { ccittEnd, endsAtFirstEi, endsWhereRenderersEnd, InlineImageEnds, inlineImageData, jpegEnd } from './inlineImageData.ts';

const integer = (value: number): PdfDirectObject => ({ kind: 'integer', value });

const quiet = (): void => {
  // Lexer warnings do not matter to these tests.
};

// Reads the data after the first ID in the text and returns it with the text that follows EI.
// Reads the data after the ID at or after `from` with the stream's record of image ends.
const readWith = (bytes: Uint8Array, ends: InlineImageEnds, parameters: ReadonlyArray<PdfDirectObject>, from: number): readonly [string, string] => {
  const lexer = new Lexer({ bytes, base: 0, final: true }, 0, { warn: quiet, maxTokenBytes: DEFAULT_MAX_TOKEN_BYTES, names: new Map() });
  lexer.seek(latin1Text(bytes).indexOf('ID', from) + 2);
  const data = inlineImageData(lexer, parameters, ends);
  return [latin1Text(data), latin1Text(bytes.subarray(lexer.position))];
};

const read = (text: string, parameters: ReadonlyArray<PdfDirectObject>): readonly [string, string] => {
  const bytes = latin1Bytes(text);
  return readWith(bytes, new InlineImageEnds(bytes), parameters, 0);
};

// A view of `bytes` that counts the bytes read through it by index.
interface Counted {
  readonly view: Uint8Array;
  readonly reads: () => number;
}

const counted = (bytes: Uint8Array): Counted => {
  let reads = 0;
  const view = new Proxy(bytes, {
    get: (target, key) => {
      if (typeof key === 'string' && /^\d+$/u.test(key)) {
        reads++;
        return target[Number(key)];
      }
      return key === 'length' ? target.length : undefined;
    },
  });
  return { view, reads: () => reads };
};

const image = (width: number, height: number, bits: number, space = 'G'): Array<PdfDirectObject> => [
  pdfName('W'),
  integer(width),
  pdfName('H'),
  integer(height),
  pdfName('BPC'),
  integer(bits),
  pdfName('CS'),
  pdfName(space),
];

const gray = (width: number, height: number, bits: number): Array<PdfDirectObject> => image(width, height, bits);

// ITU-T T.81 (1992), B.1.1.4: a marker segment's two length bytes count themselves and the parameters after them.
const segment = (marker: number, payload: string): string => `ÿ${String.fromCodePoint(marker)}\u0000${String.fromCodePoint(payload.length + 2)}${payload}`;
// SOI, a COM segment, SOS, entropy-coded data with a stuffed byte and a restart marker, then EOI.
const jpeg = (comment: string, scan: string): string => `ÿØ${segment(0xfe, comment)}${segment(0xda, '\u0001\u0001\u0000\u0000?\u0000')}${scan}ÿ\u0000xÿÐyÿÙ`;
const dct = (filter: PdfDirectObject): Array<PdfDirectObject> => [pdfName('F'), filter, ...gray(1, 1, 8)];

describe('inline image data', () => {
  it('measures unfiltered data from width, height, components and bits, so EI inside the samples does not end it', () => {
    expect(read('ID\nA EI B EI Q', gray(6, 1, 8))).toStrictEqual(['A EI B', ' Q']);
  });

  it('pads each sample row to a whole byte', () => {
    expect(read('ID\n EI \nEI Q', gray(3, 4, 1))).toStrictEqual([' EI ', ' Q']);
  });

  it('scans for EI between white space when the data is filtered or its length does not end at EI', () => {
    const filtered = [pdfName('F'), pdfName('AHx'), ...gray(6, 1, 8)];
    expect([read('ID\nA EI B EI Q', filtered), read('ID\nA EI B EI Q', gray(2, 1, 8))]).toStrictEqual([
      ['A', ' B EI Q'],
      ['A', ' B EI Q'],
    ]);
  });

  it('keeps the first data byte when no white space follows ID', () => {
    expect(read('ID<~9j~> EI', [pdfName('F'), pdfName('A85')])).toStrictEqual(['<~9j~>', '']);
  });

  it('takes the rest of the content as data when no EI follows', () => {
    expect(read('ID\nABC', gray(6, 1, 8))).toStrictEqual(['ABC', '']);
  });

  // ISO 32000-1:2008, 8.9.7, Table 93 gives each key in full and abbreviated, and Table 94 the colour space abbreviations.
  it.each([
    [
      'full key names',
      'ID\nA EI B EI Q',
      [pdfName('Width'), integer(6), pdfName('Height'), integer(1), pdfName('BitsPerComponent'), integer(8), pdfName('ColorSpace'), pdfName('DeviceGray')],
      ['A EI B', ' Q'],
    ],
    ['three RGB components', 'ID\nA EI B EI Q', image(2, 1, 8, 'RGB'), ['A EI B', ' Q']],
    ['four CMYK components', 'ID\nAB EI CD EI Q', image(2, 1, 8, 'CMYK'), ['AB EI CD', ' Q']],
    // Table 93, BitsPerComponent: "If ImageMask is true, this entry is optional, but if specified, its value shall be 1".
    [
      'an image mask without BPC, one bit per sample',
      'ID\n EI EI Q',
      [pdfName('W'), integer(24), pdfName('H'), integer(1), pdfName('IM'), { kind: 'boolean', value: true }],
      [' EI', ' Q'],
    ],
  ] as const)('measures the data from %s', (_, text, parameters, expected) => {
    expect(read(text, parameters)).toStrictEqual(expected);
  });

  // Each set of parameters, if it were measured, would end the data exactly at an EI that the scan for EI passes over.
  it.each([
    ['an odd number of parameters', 'ID\nA EI B EI Q', [...gray(6, 1, 8), pdfName('D')], ['A', ' B EI Q']],
    ['3 bits per component', 'ID\nA EI B EI Q', gray(16, 1, 3), ['A', ' B EI Q']],
    ['a colour space resource name', 'ID\nA EI B EI Q', image(6, 1, 8, 'R0'), ['A', ' B EI Q']],
    ['a width of 0', 'ID\n \nEI Q', gray(0, 1, 8), [' ', ' Q']],
    ['a height of 0', 'ID\n \nEI Q', gray(6, 0, 8), [' ', ' Q']],
    ['negative width and height', 'ID\nA EI B EI Q', gray(-6, -1, 8), ['A', ' B EI Q']],
  ] as const)('scans for EI when the parameters have %s', (_, text, parameters, expected) => {
    expect(read(text, parameters)).toStrictEqual(expected);
  });

  describe('DCT-encoded data', () => {
    it.each([
      ['a COM segment', jpeg(' EI ', 'A'), pdfName('DCT')],
      ['the entropy-coded data', jpeg('c', ' EI '), pdfName('DCTDecode')],
      ['a COM segment, DCT first in a filter array', jpeg('\nEI\n', 'A'), pdfArray([pdfName('DCT'), pdfName('Fl')])],
    ] as const)('ends the data at the end of the JPEG, past an EI sequence inside %s', (_, data, filter) => {
      expect(read(`ID ${data}\nEI Q`, dct(filter))).toStrictEqual([data, ' Q']);
    });

    // As for other data, only the one white-space character before EI is left out.
    it('keeps the white space between the end of the JPEG and the character before EI', () => {
      const data = jpeg(' EI ', 'A');
      expect(read(`ID ${data}\r \nEI Q`, dct(pdfName('DCT')))).toStrictEqual([`${data}\r `, ' Q']);
    });

    it('scans for EI from the start of the data when bytes other than white space follow the end of the JPEG', () => {
      const data = jpeg(' EI ', 'A');
      const cut = data.indexOf(' EI ');
      expect(read(`ID ${data}xy EI Q`, dct(pdfName('DCT')))).toStrictEqual([data.slice(0, cut), `${data.slice(cut + 3)}xy EI Q`]);
    });

    // A JPEG cut short ends in its scan data, which the walk reads up to the next marker, here an end marker in the content after EI.
    it.each([
      ['the samples of a later inline image', '\nEI Q BI /W 4 /H 1 /CS /G /BPC 8 ID \u0001\u00FF\u00D9\u0002\nEI 1 0 0 RG'],
      ['a later string', '\nEI Q BT (\u00FF\u00D9) Tj ET'],
    ])('ends a JPEG without an end marker at the EI after it, not at an end marker in %s', (_, after) => {
      const cut = `\u00FF\u00D8${segment(0xda, '\u0001\u0001\u0000\u0000?\u0000')}abc`;
      expect(read(`ID ${cut}${after}`, dct(pdfName('DCT')))).toStrictEqual([cut, after.slice(3)]);
    });

    // The first JPEG's COM segment skips to the second's, so its walk passes the marker the second walk would visit first.
    it('stops a walk at a marker that a walk which found no end has passed', () => {
      const first = `\u00FF\u00D8${segment(0xfe, 'x\nEI ID \u00FF\u00D8')}`;
      const bytes = latin1Bytes(`ID ${first.slice(0, -10)}x\nEI ID \u00FF\u00D8\u00FF\u00FE\u0000\u0002y\nEI Q`);
      const { view, reads } = counted(bytes);
      const ends = new InlineImageEnds(view);
      const firstRead = readWith(bytes, ends, dct(pdfName('DCT')), 0);
      const readFirst = reads();
      const secondRead = readWith(bytes, ends, dct(pdfName('DCT')), 4);
      // The second walk reads its SOI marker and stops at the COM marker the first walk passed.
      expect([firstRead[0], secondRead, reads() - readFirst]).toStrictEqual([first.slice(0, -9), ['\u00FF\u00D8\u00FF\u00FE\u0000\u0002y', ' Q'], 2]);
    });

    it.each([
      ['no end marker', `ÿØ${segment(0xfe, ' EI ')}`],
      ['no start marker', `ÿà EI ÿÙ`],
      ['a segment length below 2', `ÿØÿþ\u0000\u0001 EI ÿÙ`],
    ])('scans for EI from the start of the data when it has %s', (_, data) => {
      const cut = data.indexOf(' EI ');
      expect(read(`ID ${data}\nEI Q`, dct(pdfName('DCT')))).toStrictEqual([data.slice(0, cut), data.slice(cut + 3).concat('\nEI Q')]);
    });

    it('scans for EI from the start of the data when DCT is not the first filter', () => {
      const data = jpeg(' EI ', 'A');
      const cut = data.indexOf(' EI ');
      expect(read(`ID ${data}\nEI Q`, dct(pdfArray([pdfName('A85'), pdfName('DCT')])))).toStrictEqual([data.slice(0, cut), `${data.slice(cut + 3)}\nEI Q`]);
    });
  });

  // ISO 32000-1:2008, 8.9.7 sets no bound on the white space before EI.
  it.each([64, 65, 1000])('measures data that %i white-space bytes separate from EI', count => {
    expect(read(`ID\nA EI B${' '.repeat(count)}EI Q`, gray(6, 1, 8))).toStrictEqual(['A EI B', ' Q']);
  });

  it.each([
    ['no white space before EI', 'ID\nA EI BEI Q', ['A', ' BEI Q']],
    ['no white space after EI', 'ID\nA EI B EIQ EI Q', ['A', ' B EIQ EI Q']],
  ] as const)('scans for EI when the measured data is followed by %s', (_, text, expected) => {
    expect(read(text, gray(6, 1, 8))).toStrictEqual(expected);
  });
});

const COMPONENTS = { G: 1, RGB: 3, CMYK: 4 } as const;

describe('properties', () => {
  it('returns the samples of an unfiltered image whatever bytes they hold, and stops after its EI', () => {
    const shape = fc.record({
      width: fc.integer({ min: 1, max: 16 }),
      height: fc.integer({ min: 1, max: 16 }),
      bits: fc.constantFrom(1, 2, 4, 8, 16),
      space: fc.constantFrom('G', 'RGB', 'CMYK'),
    });
    const sampled = shape.chain(({ width, height, bits, space }) =>
      fc
        .array(fc.constantFrom('E', 'I', ' ', '\n', 'A', '\u0000', '\u00FF'), {
          minLength: Math.ceil((width * COMPONENTS[space] * bits) / 8) * height,
          maxLength: Math.ceil((width * COMPONENTS[space] * bits) / 8) * height,
        })
        .map(samples => ({ parameters: image(width, height, bits, space), samples: samples.join('') })),
    );
    fc.assert(
      fc.property(sampled, ({ parameters, samples }) => {
        expect(read(`ID\n${samples}\nEI Q`, parameters)).toStrictEqual([samples, ' Q']);
      }),
    );
  });
});

// The bytes read to say where the data of each of a number of images ends, in a stream where no EI follows any of them; -1 where one is said to end plainly.
const readsOfImages = (images: number): number => {
  const { view, reads } = counted(latin1Bytes('AB  EX '.repeat(images)));
  const answers = Array.from({ length: images }, (_, index) => endsAtFirstEi(view, index * 7, 2));
  return answers.includes(true) ? -1 : reads();
};

describe('where every renderer ends inline image data', () => {
  it.each([
    ['white space and EI after the data', 'A EI Q', 1, true],
    ['EI right after the data', 'AEI Q', 1, false],
    ['an EI in the data', 'EI EI Q', 2, false],
    ['an E that ends the data before white space and I', 'E I EI Q', 1, false],
    ['EI at the end of the stream', 'AB \n EI', 2, true],
    ['EI before another letter', 'A EIQ', 1, false],
    ['no EI', 'A Q', 1, false],
    ['no data', ' EI Q', 0, true],
  ])('reads data with %s', (_name, text, length, plain) => {
    expect(endsAtFirstEi(latin1Bytes(text), 0, length)).toBe(plain);
  });

  it('reads the data and the white space after it, and no byte of what follows, however many images share the stream', () => {
    expect([readsOfImages(100), readsOfImages(400)]).toStrictEqual([600, 2400]);
  });
});

const GRAY: InlineImageSpace = { kind: 'components', count: 1 };

const text = (bytes: Uint8Array): string => latin1Text(bytes);

// Whether every renderer ends the data of the inline image of the content where this reads it, with the space given and a budget of `budget` bytes.
const alike = (content: string, space: InlineImageSpace = GRAY, budget = Number.MAX_SAFE_INTEGER): boolean => {
  const bytes = latin1Bytes(content);
  const image = [...readContent(bytes, 32)].find(operation => operation.inlineImage !== undefined)?.inlineImage;
  if (image === undefined) {
    throw new Error('the content holds no inline image');
  }
  return endsWhereRenderersEnd(bytes, image.data.byteOffset - bytes.byteOffset, image.data.length, directValues(image.parameters), space, {
    maxDecodedBytes: 1_000_000,
    meter: processedBytesBudget(budget),
    warn: quiet,
  });
};

// LZWDecode data of the bytes given, one 9-bit code a byte after a clear, then EOD (ISO 32000-1:2008, 7.4.4.2).
const lzw = (bytes: ReadonlyArray<number>): string => {
  const bits = [256, ...bytes, 257].map(code => code.toString(2).padStart(9, '0')).join('');
  const padded = bits.padEnd(Math.ceil(bits.length / 8) * 8, '0');
  return Array.from({ length: padded.length / 8 }, (_, index) => String.fromCodePoint(Number.parseInt(padded.slice(index * 8, index * 8 + 8), 2))).join('');
};

// Forty rows of group 4 data that each repeat the white line above (ITU-T T.6 (1988), 2.2.4, V0), then EOFB, as ImageMagick writes them.
const G4 = 'ÿ'.repeat(5);
const EOFB = '\u0000\u0010\u0001';
const CCF = '/IM true /W 8 /H 40 /F /CCF /DP <</K -1 /Columns 8 /Rows 40>>';

// Bits written high-order first into Latin-1 text, the last byte filled out with 0 bits.
const packBits = (bits: string): string => {
  const whole = bits.padEnd(Math.ceil(bits.length / 8) * 8, '0');
  return Array.from({ length: whole.length / 8 }, (_, index) => String.fromCodePoint(Number.parseInt(whole.slice(index * 8, index * 8 + 8), 2))).join('');
};
const EOL = '000000000001';
// Forty rows of eight white pixels in one-dimensional coding, the white run of 8 (ITU-T T.4 (2003), Table 2), with `eols` EOL codes after them.
const g3 = (eols: number): string => packBits(`${'10011'.repeat(40)}${EOL.repeat(eols)}`);
const G3_ROWS = g3(6);
// The same rows each after an EOL, as EndOfLine writes them, then RTC.
const G3_EOL_ROWS = packBits(`${`${EOL}10011`.repeat(40)}${EOL.repeat(6)}`);
// The same rows in mixed coding, each EOL followed by the tag bit 1 of a one-dimensional row, then RTC.
const G3_TAGGED = packBits(`${`${EOL}110011`.repeat(40)}${`${EOL}1`.repeat(6)}`);

// What follows a filter's end of data in the cases below: operators Ghostscript 10.05.1 runs and MuPDF 1.25.1 and Poppler 25.03 skip.
const OPERATORS = ' 0 g 0 0 1 1 re f';
const MASK = '/IM true /W 32 /H 4';

// The bytes of Latin-1 text written as hexadecimal digits.
const hex = (value: string): string => Array.from(latin1Bytes(value), byte => byte.toString(16).padStart(2, '0')).join('');

describe('the end every renderer gives inline image data', () => {
  // Ghostscript 10.05.1, MuPDF 1.25.1 and Poppler 25.03 read the data by the length of the samples; Ghostscript runs as operators what follows that length before EI, and MuPDF and Poppler skip to the next EI.
  it.each([
    ['an image mask with EI inside its data of the length its parameters give', 'BI /IM true /W 24 /H 1 ID AEI\nEI', GRAY, true],
    ['an image mask one byte past that length', 'BI /IM true /W 16 /H 1 ID ABC\nEI', GRAY, false],
    ['an image mask one byte short of it', 'BI /IM true /W 32 /H 1 ID ABC\nEI', GRAY, false],
    ['an image in a space of three components named by a resource', 'BI /W 1 /H 1 /BPC 8 /CS /X ID A B\nEI', { kind: 'components', count: 3 }, true],
    ['the same image in a space of one component', 'BI /W 1 /H 1 /BPC 8 /CS /X ID A B\nEI', GRAY, false],
    ['a width written as the real 24.0', 'BI /IM true /W 24.0 /H 1 ID AEI\nEI', GRAY, true],
    // MuPDF rounds 8.5 up and the others cut it.
    ['a width written as the real 8.5', 'BI /IM true /W 8.5 /H 1 ID A\nEI', GRAY, false],
    ['an image mask of 1.0 bits a sample', 'BI /IM true /BPC 1.0 /W 8 /H 1 ID A\nEI', GRAY, true],
    // Ghostscript and Poppler end the data at the first EI, and MuPDF reads it by its length.
    ['an image mask of 8 bits a sample', 'BI /IM true /BPC 8 /W 1 /H 1 ID A\nEI', GRAY, false],
    ['an ImageMask that is not a boolean', 'BI /IM 1 /W 8 /H 1 /BPC 8 /CS /G ID AAAAAAAA\nEI', GRAY, false],
    // Poppler ends the data at the first EI, and the others read it by a length.
    ['an image without BitsPerComponent', 'BI /W 1 /H 1 /CS /G ID A\nEI', GRAY, false],
    ['a BitsPerComponent written as the real 8.0', 'BI /W 1 /H 1 /BPC 8.0 /CS /G ID A\nEI', GRAY, false],
    ['a BitsPerComponent of 0', 'BI /W 1 /H 1 /BPC 0 /CS /G ID A\nEI', GRAY, false],
    ['a BitsPerComponent of 30', 'BI /W 1 /H 1 /BPC 30 /CS /G ID AAAA\nEI', GRAY, false],
    // All three end the data at the first EI for 31 bits or more.
    ['a BitsPerComponent of 31 and no EI in its data', 'BI /W 1 /H 1 /BPC 31 /CS /G ID AAAA\nEI', GRAY, true],
    ['a BitsPerComponent of 31 and an EI in its data', 'BI /W 1 /H 1 /BPC 31 /CS /G ID AEIA\nEI', GRAY, false],
    ['a BitsPerComponent of 16', 'BI /W 1 /H 1 /BPC 16 /CS /G ID AA\nEI', GRAY, true],
    ['no ColorSpace', 'BI /W 1 /H 1 /BPC 8 ID A\nEI', { kind: 'absent' }, false],
    ['a Pattern space', 'BI /W 1 /H 1 /BPC 8 /CS /P ID A\nEI', { kind: 'pattern' }, false],
    ['a ColorSpace name that names no resource and no EI in its data', 'BI /W 1 /H 1 /BPC 8 /CS /U ID A\nEI', { kind: 'unnamed' }, true],
    ['a ColorSpace name that names no resource and an EI in its data', 'BI /W 1 /H 1 /BPC 8 /CS /U ID AEI\nEI', { kind: 'unnamed' }, false],
    ['a width of 0 and no EI in its data', 'BI /IM true /W 0 /H 1 ID AB\nEI', GRAY, true],
    ['a width of 0 and an EI in its data', 'BI /IM true /W 0 /H 1 ID AEIB\nEI', GRAY, false],
    ['no height', 'BI /IM true /W 8 ID A\nEI', GRAY, true],
    ['a length past the safe integers', 'BI /IM true /W 99999999999 /H 99999999999 ID A\nEI', GRAY, false],
  ] as const)('reads %s', (_name, content, space, expected) => {
    expect(alike(content, space)).toBe(expected);
  });

  const zlib = text(deflateZlib(new Uint8Array(16)));
  // Ghostscript runs what follows a filter's end of data as operators, and MuPDF and Poppler, which stop decoding once they have the samples an image needs, skip to the next EI from there.
  it.each([
    ['ASCII85Decode data that ends at ~>', `BI ${MASK} /F /A85 ID zzzz~>\nEI`, true],
    ['ASCII85Decode data with white space after ~>', `BI ${MASK} /F /A85 ID zzzz~>\n \nEI`, true],
    ['ASCII85Decode data with operators after ~>', `BI ${MASK} /F /A85 ID zzzz~>${OPERATORS}\nEI`, false],
    ['ASCII85Decode data without ~>', `BI ${MASK} /F /A85 ID zzzz\nEI`, false],
    ['ASCII85Decode data that decodes to fewer samples than the image needs', `BI ${MASK} /F /A85 ID zzz~>\nEI`, true],
    ['ASCII85Decode data that decodes to one sample byte more than the image needs', `BI ${MASK} /F /A85 ID zzzzzz~>\nEI`, false],
    ['ASCII85Decode data a character of which it refuses', `BI ${MASK} /F /A85 ID zz{z~>\nEI`, false],
    ['ASCIIHexDecode data with operators after >', `BI ${MASK} /F /AHx ID 00>${OPERATORS}\nEI`, false],
    ['ASCIIHexDecode data that ends at >', `BI ${MASK} /F /AHx ID 00>\nEI`, true],
    ['RunLengthDecode data that ends at 128', `BI ${MASK} /F /RL ID ñ\u0000\u0080\nEI`, true],
    ['RunLengthDecode data with operators after 128', `BI ${MASK} /F /RL ID ñ\u0000\u0080${OPERATORS}\nEI`, false],
    ['FlateDecode data that ends at its trailer', `BI ${MASK} /F /Fl ID ${zlib}\nEI`, true],
    ['FlateDecode data with operators after its trailer', `BI ${MASK} /F /Fl ID ${zlib}${OPERATORS}\nEI`, false],
    ['LZWDecode data that ends at EOD', `BI ${MASK} /F /LZW ID ${lzw(Array.from({ length: 16 }, () => 0))}\nEI`, true],
    ['LZWDecode data with operators after EOD', `BI ${MASK} /F /LZW ID ${lzw(Array.from({ length: 16 }, () => 0))}${OPERATORS}\nEI`, false],
    ['a chain of ASCIIHexDecode and FlateDecode that ends at >', `BI ${MASK} /F [/AHx /Fl] ID ${hex(zlib)}>\nEI`, true],
    ['a chain whose ASCIIHexDecode output holds a byte after the zlib stream', `BI ${MASK} /F [/AHx /Fl] ID ${hex(zlib)}41>\nEI`, false],
    ['a filter none of the renderers implements', `BI ${MASK} /F /Foo ID zzzz\nEI`, false],
    ['JPXDecode, which inline images do not use', `BI ${MASK} /F /JPX ID zzzz\nEI`, false],
    ['DCTDecode data that ends at EOI', `BI /W 1 /H 1 /BPC 8 /CS /G /F /DCT ID ${jpeg('c', 'A')}\nEI`, true],
    ['DCTDecode data with operators after EOI', `BI /W 1 /H 1 /BPC 8 /CS /G /F /DCT ID ${jpeg('c', 'A')}${OPERATORS}\nEI`, false],
    ['group 4 CCITTFaxDecode data that ends at EOFB', `BI ${CCF} ID ${G4}${EOFB}\nEI`, true],
    ['group 4 CCITTFaxDecode data with operators after EOFB', `BI ${CCF} ID ${G4}${EOFB}${OPERATORS}\nEI`, false],
    // Without EOFB all three decode the rows and skip to EI.
    ['group 4 CCITTFaxDecode data without EOFB, with operators after its rows', `BI ${CCF} ID ${G4}${OPERATORS}\nEI`, true],
    ['group 4 CCITTFaxDecode data with an EI in it', `BI ${CCF} ID ${G4}EI${EOFB}\nEI`, false],
    // Without EndOfBlock, Ghostscript runs what follows the rows.
    [
      'group 4 CCITTFaxDecode data without EndOfBlock',
      `BI /IM true /W 8 /H 40 /F /CCF /DP <</K -1 /EndOfBlock false /Columns 8 /Rows 40>> ID ${G4}\nEI`,
      false,
    ],
    ['group 3 CCITTFaxDecode data that ends at RTC', `BI /IM true /W 8 /H 40 /F /CCF /DP <</Columns 8 /Rows 40>> ID ${G3_ROWS}\nEI`, true],
    ['group 3 CCITTFaxDecode data with operators after RTC', `BI /IM true /W 8 /H 40 /F /CCF /DP <</Columns 8 /Rows 40>> ID ${G3_ROWS}${OPERATORS}\nEI`, false],
    ['group 3 CCITTFaxDecode data without RTC', `BI /IM true /W 8 /H 40 /F /CCF /DP <</Columns 8 /Rows 40>> ID ${g3(0)}\nEI`, false],
    [
      'group 3 CCITTFaxDecode data in mixed coding that ends at RTC',
      `BI /IM true /W 8 /H 40 /F /CCF /DP <</K 2 /EndOfLine true /Columns 8 /Rows 40>> ID ${G3_TAGGED}\nEI`,
      true,
    ],
    ['CCITTFaxDecode data with a K that is no integer', `BI /IM true /W 8 /H 40 /F /CCF /DP <</K 0.0 /Columns 8 /Rows 40>> ID ${G3_ROWS}\nEI`, false],
  ] as const)('reads %s', (_name, content, expected) => {
    expect(alike(content)).toBe(expected);
  });

  it('charges the length of the data, and lets a budget that runs out through', () => {
    const content = 'BI /IM true /W 24 /H 1 ID AEI\nEI';
    expect(alike(content, GRAY, 3)).toBe(true);
    expect(() => alike(content, GRAY, 2)).toThrow(ResourceLimitError);
    expect(() => alike(content, GRAY, 2)).toThrow(expect.objectContaining({ reason: 'max-processed-bytes' }));
  });

  it('finds the end of a JPEG after its EOI, past markers in its comment and scan data, and none where its markers do not lead there', () => {
    const whole = jpeg(' EI ÿÙ', 'ÿ\u0000');
    expect(
      [whole, `${whole} EI`, whole.slice(0, -1), `A${whole}`, `ÿØ${segment(0xfe, 'c').slice(0, 3)}`].map(value => jpegEnd(latin1Bytes(value))),
    ).toStrictEqual([whole.length, whole.length, undefined, undefined, undefined]);
  });

  it('finds the end of CCITT data after its EOFB or RTC, and none where fewer EOL codes follow one another', () => {
    const answers = [
      [`${G4}${EOFB}`, -1],
      [`${G4}${EOFB} EI`, -1],
      [`${G4}\u0000\u0010\u0000`, -1],
      [`${G4}\u00000\u0001`, -1],
      [G3_ROWS, 0],
      [g3(5), 0],
      [G3_EOL_ROWS, 0],
      [G3_TAGGED, 2],
    ] as const;
    expect(answers.map(([value, k]) => ccittEnd(latin1Bytes(value), k))).toStrictEqual([
      8,
      8,
      undefined,
      undefined,
      G3_ROWS.length,
      undefined,
      G3_EOL_ROWS.length,
      G3_TAGGED.length,
    ]);
  });
});
