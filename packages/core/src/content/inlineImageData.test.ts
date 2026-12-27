import type { PdfDirectObject } from '../object/pdfObject.ts';
import type { SpaceComponents } from './inlineImageData.ts';

import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { runLengthDataEnd } from '../filter/runLength.ts';
import { deflateZlib } from '../flate/deflate.ts';
import { parsedDictionaryEntries } from '../object/pdfDictionaryEntries.ts';
import { pdfArray, pdfName } from '../object/pdfObject.ts';
import { byteView, SpanView } from '../object/spanView.ts';
import { DEFAULT_MAX_TOKEN_BYTES, Lexer, lexerForView } from '../parse/lexer.ts';
import { latin1Bytes, latin1Text } from '../testing/pdfBuilder.ts';
import { atEveryCut } from '../testing/streamCuts.ts';

import { endsAtFirstEi, InlineImageEnds, inlineImageExtent } from './inlineImageData.ts';
import { inlineImageParameters } from './inlineImageParameters.ts';

const integer = (value: number): PdfDirectObject => ({ kind: 'integer', value });

const quiet = (): void => {
  // Lexer warnings do not matter to these tests.
};

// Reads the data after the first ID in the text and returns it with the text that follows EI.
// Reads the data after the ID at or after `from` with the stream's record of image ends.
const readWith = (
  bytes: Uint8Array,
  ends: InlineImageEnds,
  parameters: ReadonlyArray<PdfDirectObject>,
  from: number,
  components?: SpaceComponents,
): readonly [string, string] => {
  const lexer = new Lexer({ bytes, base: 0, final: true }, 0, {
    warn: quiet,
    maxTokenBytes: DEFAULT_MAX_TOKEN_BYTES,
    maxObjectBytes: Number.POSITIVE_INFINITY,
    names: new Map(),
  });
  lexer.seek(latin1Text(bytes).indexOf('ID', from) + 2);
  const { start, end } = inlineImageExtent(lexer, parameters, ends, components);
  return [latin1Text(bytes.subarray(start, end)), latin1Text(bytes.subarray(lexer.position))];
};

const read = (text: string, parameters: ReadonlyArray<PdfDirectObject>, components?: SpaceComponents): readonly [string, string] => {
  const bytes = latin1Bytes(text);
  return readWith(bytes, new InlineImageEnds(bytes), parameters, 0, components);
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

// ISO 32000-1:2008, 7.4.4.2: the codes of `text` at 9 bits each, which no table of fewer than 254 entries passes, after the code that clears the table and before EOD.
const lzw = (text: string): string => {
  const bits = [256, ...Array.from(text, character => character.codePointAt(0) ?? 0), 257].map(code => code.toString(2).padStart(9, '0')).join('');
  return Array.from({ length: Math.ceil(bits.length / 8) }, (_, index) =>
    String.fromCodePoint(Number.parseInt(bits.slice(index * 8, index * 8 + 8).padEnd(8, '0'), 2)),
  ).join('');
};
const storedFlate = (text: string): string => latin1Text(deflateZlib(latin1Bytes(text), { level: 0 }));
const literalRun = (text: string): string => `${String.fromCodePoint(text.length - 1)}${text}`;
const filtered = (filter: PdfDirectObject, width: number): Array<PdfDirectObject> => [pdfName('F'), filter, ...gray(width, 1, 8)];

// The bytes read to find the ends of a number of images whose data only an EI right after it ends, with no content after the EI; -1 where one is found elsewhere.
const readsOfBareEnds = (images: number): number => {
  const { view, reads } = counted(latin1Bytes('ID abEI \u0001 '.repeat(images)));
  const ends = new InlineImageEnds(view);
  const found = Array.from({ length: images }, (_, index) => ends.first(index * 10 + 3, undefined)?.ei === index * 10 + 5);
  return found.includes(false) ? -1 : reads();
};

// The bytes read to look for the end markers of a number of images, none of whose ASCII base-85 text has one.
const readsOfUnended = (images: number): number => {
  const { view, reads } = counted(latin1Bytes('ID !!!\nEI '.repeat(images)));
  const ends = new InlineImageEnds(view);
  const parameters = inlineImageParameters(filtered(pdfName('A85'), 2));
  const found = Array.from({ length: images }, (_, index) => ends.encoded(index * 10 + 3, parameters, undefined));
  expect(found.every(end => end === undefined)).toBe(true);
  return reads();
};

const lzwParameters = (early: number): Array<PdfDirectObject> => [
  ...filtered(pdfName('LZW'), 1),
  pdfName('DP'),
  { kind: 'dictionary', entries: parsedDictionaryEntries([[pdfName('EarlyChange').bytes, integer(early)]]) },
];
const neverAsked = (): number => {
  throw new Error('the resources were asked for a space');
};

describe('inline image data', () => {
  it('scans for EI when ImageMask is false and BitsPerComponent is absent', () => {
    const parameters = [
      pdfName('W'),
      integer(48),
      pdfName('H'),
      integer(1),
      pdfName('IM'),
      { kind: 'boolean', value: false } as const,
      pdfName('CS'),
      pdfName('G'),
    ];
    expect(read('ID\nA EI B EI Q', parameters)).toStrictEqual(['A', ' B EI Q']);
  });

  it.each(['width', 'height'] as const)('scans for EI when only the %s is a real', dimension => {
    const real: PdfDirectObject = { kind: 'real', value: 6 };
    const parameters = [
      pdfName('W'),
      dimension === 'width' ? real : integer(1),
      pdfName('H'),
      dimension === 'height' ? real : integer(1),
      pdfName('BPC'),
      integer(8),
      pdfName('CS'),
      pdfName('G'),
    ];
    expect(read('ID\nA EI B EI Q', parameters)).toStrictEqual(['A', ' B EI Q']);
  });

  it('scans for EI when row bits exceed safe integer precision even if the byte length is safe', () => {
    const prefix = latin1Bytes('ID A EI B');
    const suffix = latin1Bytes(' EI Q');
    const zero = Uint8Array.of(0);
    const end = 3 + 2 ** 51;
    const bytes = new SpanView({
      byteLength: end + suffix.length,
      locateSpan: position =>
        position < prefix.length ? { bytes: prefix, start: 0 } : position >= end ? { bytes: suffix, start: end } : { bytes: zero, start: position },
    });
    const lexer = lexerForView(bytes, 0, 2, true, {
      warn: quiet,
      maxTokenBytes: DEFAULT_MAX_TOKEN_BYTES,
      maxObjectBytes: Number.POSITIVE_INFINITY,
      names: new Map(),
    });
    expect(inlineImageExtent(lexer, gray(2 ** 50, 1, 16), new InlineImageEnds(bytes))).toStrictEqual({ start: 3, end: 4 });
    expect(lexer.position).toBe(7);
  });

  it('measures unfiltered data from width, height, components and bits, so EI inside the samples does not end it', () => {
    expect(read('ID\nA EI B EI Q', gray(6, 1, 8))).toStrictEqual(['A EI B', ' Q']);
  });

  it('pads each sample row to a whole byte', () => {
    expect(read('ID\n EI \nEI Q', gray(3, 4, 1))).toStrictEqual([' EI ', ' Q']);
  });

  it('scans for EI between white space when the data is filtered or its length does not end at EI', () => {
    const filtered = [pdfName('F'), pdfName('AHx'), ...gray(6, 1, 8)];
    expect([read('ID\nA EI B EI Q', filtered), read('ID\nA EI B EI Q', gray(3, 1, 8))]).toStrictEqual([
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

  // 8.9.7: the ColorSpace value may be an Indexed space as an array, whose samples are indexes, or name a space of the ColorSpace resources, here of 3 components and of 4.
  it.each([
    ['an Indexed space', 6, pdfArray([pdfName('I'), pdfName('RGB'), integer(1), pdfName('X')]), 'A EI B'],
    ['an Indexed space under its full name', 6, pdfArray([pdfName('Indexed'), pdfName('DeviceCMYK'), integer(1), pdfName('X')]), 'A EI B'],
    ['a Lab space', 2, pdfArray([pdfName('Lab')]), 'A EI B'],
    ['a DeviceN space of 6 colorants', 1, pdfArray([pdfName('DeviceN'), pdfArray(Array.from('ABCDEF', name => pdfName(name)))]), 'A EI B'],
    ['an ICCBased space of 3 components', 2, pdfArray([pdfName('ICCBased'), { kind: 'reference', objectNumber: 9, generation: 0 }]), 'A EI B'],
    ['a resource of 3 components', 2, pdfName('R0'), 'A EI B'],
    ['a resource of 4 components', 3, pdfName('R0'), `A EI ${'B'.repeat(7)}`],
    // The bytes of black samples are white space, and lengths for 1 and 2 components end among them before the same EI.
    ['a resource of 3 components whose samples end in 0', 2, pdfName('R0'), 'A\u0000\u0000\u0000\u0000\u0000'],
  ] as const)('measures the data in %s', (_, width, space, samples) => {
    expect(read(`ID\n${samples}\nEI Q`, [...gray(width, 1, 8).slice(0, 6), pdfName('CS'), space])).toStrictEqual([samples, ' Q']);
  });

  // The bytes of black samples are white space, so the length for fewer components ends among them before the same EI.
  it.each([
    ['3 components whose samples end in 0 right before EI', 2, 'A\u0000\u0000\u0000\u0000\u0000', ''],
    ['3 components whose samples are all 0', 4, '\u0000'.repeat(12), ''],
    ['4 components whose last sample is 0 right before EI', 1, 'ABC\u0000', ''],
    ['4 components whose last 2 samples are 0 right before EI', 1, 'AB\u0000\u0000', ''],
    ['3 components whose samples end in spaces right before EI', 4, `A${' '.repeat(11)}`, ''],
    // A pixel and the separator together have the length for more components.
    ['1 component before a line feed', 1, 'A', '\n'],
    ['1 component of 2 pixels before a carriage return and a line feed', 2, 'AB', '\r\n'],
    ['3 components of 0 before a line feed', 1, '\u0000\u0000\u0000', '\n'],
  ] as const)('measures the data of a named space of %s', (_, width, samples, separator) => {
    expect(read(`ID\n${samples}${separator}EI Q`, image(width, 1, 8, 'R0'))).toStrictEqual([samples, ' Q']);
  });

  it('scans for EI where the data in a named space has the length of 5 components', () => {
    expect(read(`ID\nA EI ${'B'.repeat(10)}\nEI Q`, image(3, 1, 8, 'R0'))).toStrictEqual(['A', ` ${'B'.repeat(10)}\nEI Q`]);
  });

  // The first width given measures the data to the first EI, and the last one past it.
  it.each([
    ['the same spelling', ['W', 'W']],
    ['its abbreviation and then its full name', ['W', 'Width']],
    ['its full name and then its abbreviation', ['Width', 'W']],
  ] as const)('measures the data by the last value of a key written twice in %s', (_, [first, last]) => {
    expect(read('ID\nA EI B EI Q', [pdfName(first), integer(1), ...gray(6, 1, 8).slice(2), pdfName(last), integer(6)])).toStrictEqual(['A EI B', ' Q']);
  });

  it('measures the data without an entry whose value is null, which is absent', () => {
    expect(read('ID\nA EI B EI Q', [...gray(6, 1, 8), pdfName('F'), { kind: 'null' }])).toStrictEqual(['A EI B', ' Q']);
  });

  // Each set of parameters, if it were measured, would end the data exactly at an EI that the scan for EI passes over.
  it.each([
    ['an odd number of parameters', 'ID\nA EI B EI Q', [...gray(6, 1, 8), pdfName('D')], ['A', ' B EI Q']],
    ['3 bits per component', 'ID\nA EI B EI Q', gray(16, 1, 3), ['A', ' B EI Q']],
    ['no colour space', 'ID\nA EI B EI Q', gray(6, 1, 8).slice(0, 6), ['A', ' B EI Q']],
    ['a width of 0', 'ID\n \nEI Q', gray(0, 1, 8), [' ', ' Q']],
    ['a height of 0', 'ID\n \nEI Q', gray(6, 0, 8), [' ', ' Q']],
    ['negative width and height', 'ID\nA EI B EI Q', gray(-6, -1, 8), ['A', ' B EI Q']],
  ] as const)('scans for EI when the parameters have %s', (_, text, parameters, expected) => {
    expect(read(text, parameters)).toStrictEqual(expected);
  });

  // ISO 32000-1:2008, 8.9.7 asks for no white space before EI, and Ghostscript 10.05.1, MuPDF 1.25.1 and Poppler 25.03 end each of these at the EI after it.
  it.each([
    ['samples of the measured length', 'A EI B', gray(6, 1, 8)],
    ['samples in a named space', 'A EI BCDE', image(3, 1, 8, 'R0')],
    ['ASCII base-85 text', '5l~>', [pdfName('F'), pdfName('A85'), ...gray(1, 1, 8)]],
    ['ASCII base-85 text whose end marker white space divides', '5l~ \n>', [pdfName('F'), pdfName('ASCII85Decode')]],
    ['hexadecimal text, first of two filters', '41>', [pdfName('F'), pdfArray([pdfName('AHx'), pdfName('Fl')])]],
    ['a JPEG', jpeg(' EI ', 'A'), dct(pdfName('DCT'))],
  ] as const)('ends %s at an EI right after it, past which another image follows', (_, data, parameters) => {
    expect(read(`ID ${data}EI Q BI ID x EI`, parameters)).toStrictEqual([data, ' Q BI ID x EI']);
  });

  // An EI among 16 or more bytes of content ends the data before it, and one that other bytes follow is taken for data.
  it.each([
    ['content follows, past which another image has an EI after white space', '\u0000A\u0080', ' Q 1 0 0 rg 0 0 9 9 re f BI /W 1 /H 1 ID A\nEI Q'],
    ['content follows, past which others follow white space or none', 'xEIy', ' Q zEI Q z EI'],
    ['an operator and a string of any bytes follow', 'xy', '\nQ(\u00E9\u0001)Tj z EI'],
    ['an operator and a name of any bytes follow', 'xy', '\nQ/\u00E9 gs z EI'],
    ['the stream ends', 'xy', ''],
    ['15 bytes of content and another byte follow, and no EI after white space', 'xy', ` ${'Q'.repeat(14)}\u0001 Q`],
    ['16 bytes of content and another byte follow', 'xy', ` ${'Q'.repeat(15)}\u0001 z EI`],
  ])('ends other data at an EI right after it where %s', (_, data, after) => {
    expect(read(`ID ${data}EI${after}`, [pdfName('F'), pdfName('Fl')])).toStrictEqual([data, after]);
  });

  it.each([
    ['15 bytes of content and another byte', `xyEI ${'Q'.repeat(14)}\u0001`],
    ['a string of any bytes before any operator', 'xyEI (\u0001'],
    ['white space and the EI that ends the data', 'xyEI'],
  ])('does not end other data at an EI in it that %s follow, where a later EI follows white space', (_, data) => {
    expect(read(`ID ${data}\nEI Q`, [pdfName('F'), pdfName('Fl')])).toStrictEqual([data, ' Q']);
  });

  // 7.4.3: the digits of ASCII base-85 are the characters ! to u, E and I among them.
  it('ends ASCII base-85 text after its end marker, not at an EI among its digits before a line feed', () => {
    expect(read('ID 5lEI\n5lEI5l~>EI Q', [pdfName('F'), pdfName('A85')])).toStrictEqual(['5lEI\n5lEI5l~>', ' Q']);
  });

  it('takes ASCII base-85 text that holds EI and no end marker to the end of the content', () => {
    expect(read('ID 5lEI Q', [pdfName('F'), pdfName('A85')])).toStrictEqual(['5lEI Q', '']);
  });

  // An EI, after white space or among printable characters, inside data whose filter ends it at its own marker (7.4.3 to 7.4.5).
  it.each([
    ['FlateDecode data that stores printable samples', storedFlate('AEI ABCDEFGHIJKLMNOPQ'), filtered(pdfName('Fl'), 21)],
    ['FlateDecode data that stores a whole inline image', storedFlate('A EI Q BI /W 1 ID x\nEI Q'), filtered(pdfName('FlateDecode'), 24)],
    ['FlateDecode data without its Adler-32 trailer', storedFlate('A EI ABCDEFGHIJKLMNOPQ').slice(0, -4), filtered(pdfName('Fl'), 22)],
    ['RunLengthDecode data', `${literalRun('AEI ABCDEFGHIJKLMNOPQ')}\u0080`, filtered(pdfName('RL'), 21)],
    ['RunLengthDecode data, first of two filters', `${literalRun('A EI 9>')}\u0080`, filtered(pdfArray([pdfName('RunLengthDecode'), pdfName('AHx')]), 21)],
    // The codes 4, 169 and 72, at 9 bits each, hold the bytes of a space, EI and a space.
    ['LZWDecode data', lzw('\u0000\u0001\u0004\u00A9H\u0000'), filtered(pdfName('LZW'), 6)],
    ['ASCII base-85 text with a line that is EI', '!!! EI ~>', filtered(pdfName('A85'), 4)],
  ])('ends %s at its end-of-data marker, past an EI in it', (_, data, parameters) => {
    for (const separator of ['\n', '']) {
      expect(read(`ID ${data}${separator}EI Q z EI`, parameters)).toStrictEqual([data, ' Q z EI']);
    }
  });

  it('reads the codes of LZWDecode data by the EarlyChange of its first filter', () => {
    // 254 codes of 9 bits fill the table to 511 entries, where the next code takes 10 bits only with EarlyChange 1.
    const data = lzw('AB'.repeat(127));
    const ends = [0, 1].map(
      early => new InlineImageEnds(latin1Bytes(`ID ${data}\nEI Q`)).encoded(3, inlineImageParameters(lzwParameters(early)), undefined)?.end,
    );
    expect(ends).toStrictEqual([3 + data.length, undefined]);
  });

  // MuPDF 1.25.1 and Poppler 25.03 stop decoding at the samples the image needs and paint what follows the first image.
  it('ends RunLengthDecode data without its marker at the EI after it, not at the marker of a later image, which comes after more samples', () => {
    // The spaces before the second ID make the run lengths read past the first image's data lead to the second image's marker.
    const after = ` Q1 w BI /W 2 /H 1 /BPC 8 /CS /G /F /RL${' '.repeat(13)}ID ${literalRun('AB')}\u0080\nEI Q`;
    const text = `ID ${literalRun('AB')}\nEI${after}`;
    expect(runLengthDataEnd(latin1Bytes(text), 3).end).toBe(text.length - 5);
    expect(read(text, filtered(pdfName('RL'), 2))).toStrictEqual([literalRun('AB'), after]);
  });

  it('covers a bounded number of bytes for each byte of the content however many images have data without its marker', () => {
    const [once, twice, thrice] = [readsOfUnended(100), readsOfUnended(200), readsOfUnended(300)];
    expect([twice < 2.1 * once, thrice < 3.1 * once]).toStrictEqual([true, true]);
  });

  // 7.2.2, Table 2: a delimiter ends a token as white space does.
  it.each(Array.from('()<>[]{}/%'))('ends data at an EI that the delimiter %s follows', delimiter => {
    const after = `${delimiter}x Q z EI`;
    expect([
      read(`ID A EI B\nEI${after}`, gray(6, 1, 8)),
      read(`ID A EI BEI${after}`, gray(6, 1, 8)),
      read(`ID A\nEI${after}`, gray(6, 1, 8)),
      read(`ID ${storedFlate('A EI B')}EI${after}`, filtered(pdfName('Fl'), 6)),
    ]).toStrictEqual([
      ['A EI B', after],
      ['A EI B', after],
      ['A', after],
      [storedFlate('A EI B'), after],
    ]);
  });

  it.each([
    ['3 components, the last sample of which is a line feed before EI', 3, '\u00FD@\n', ''],
    ['2 components before a line feed', 2, '\u00FD@', '\n'],
    ['6 components, past an EI where fewer would end', 6, 'A EIBC', '\n'],
  ])('measures the data in a space that the resources give %s', (_, count, samples, separator) => {
    const asked: Array<PdfDirectObject> = [];
    const components: SpaceComponents = space => {
      asked.push(space);
      return count;
    };
    expect([read(`ID ${samples}${separator}EI Q`, image(1, 1, 8, 'Z'), components), asked]).toStrictEqual([[samples, ' Q'], [pdfName('Z')]]);
  });

  it('does not ask the resources for a space the parameters describe', () => {
    expect(read('ID A EI B\nEI Q', image(2, 1, 8, 'RGB'), neverAsked)).toStrictEqual(['A EI B', ' Q']);
  });

  it('reads the content after an EI right after filtered data once, however many such images it holds', () => {
    const [once, twice, thrice] = [readsOfBareEnds(100), readsOfBareEnds(200), readsOfBareEnds(300)];
    expect(thrice - twice).toBe(twice - once);
  });

  describe('DCT-encoded data', () => {
    it.each([
      ['a COM segment', jpeg(' EI ', 'A'), pdfName('DCT')],
      ['the entropy-coded data', jpeg('c', ' EI '), pdfName('DCTDecode')],
      ['a COM segment, DCT first in a filter array', jpeg('\nEI\n', 'A'), pdfArray([pdfName('DCT'), pdfName('Fl')])],
    ] as const)('ends the data at the end of the JPEG, past an EI sequence inside %s', (_, data, filter) => {
      expect(read(`ID ${data}\nEI Q`, dct(filter))).toStrictEqual([data, ' Q']);
    });

    // ITU-T T.81 (1992), B.1.1.2 allows any number of 0xFF fill bytes before a marker: one before the COM segment and one before EOI here.
    it('ends the data at the end of a JPEG with a fill byte before a segment and before EOI', () => {
      const data = `ÿØÿ${segment(0xfe, ' EI ')}ÿÿÙ`;
      expect(read(`ID ${data}\nEI Q`, dct(pdfName('DCT')))).toStrictEqual([data, ' Q']);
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
      const second = ends.jpegEi(latin1Text(bytes).lastIndexOf('\u00FF\u00D8'));
      const readSecond = reads() - readFirst;
      const secondRead = readWith(bytes, ends, dct(pdfName('DCT')), 4);
      // The second walk reads its SOI marker and stops at the COM marker the first walk passed.
      expect([firstRead[0], secondRead, second, readSecond]).toStrictEqual([first.slice(0, -9), ['\u00FF\u00D8\u00FF\u00FE\u0000\u0002y', ' Q'], undefined, 2]);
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

  it.each([['no white space after EI', 'ID\nA EI B EIQ EI Q', ['A', ' B EIQ EI Q']]] as const)(
    'scans for EI when the measured data is followed by %s',
    (_, text, expected) => {
      expect(read(text, gray(6, 1, 8))).toStrictEqual(expected);
    },
  );
});

const COMPONENTS = { G: 1, RGB: 3, CMYK: 4 } as const;

describe('properties', () => {
  it('returns the samples of an unfiltered image whatever bytes they hold, and stops after its EI', async () => {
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
    await fc.assert(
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
    ['EI right after the data', 'AEI Q', 1, true],
    ['an EI in the data', 'EI EI Q', 2, false],
    ['an E that ends the data before white space and I', 'E I EI Q', 1, false],
    ['EI at the end of the stream', 'AB \n EI', 2, true],
    ['EI before another letter', 'A EIQ', 1, false],
    ['EI before a name', 'A EI/G gs', 1, true],
    ['EI before a hexadecimal string', 'A EI<41> Tj', 1, true],
    ['EI before a literal string, where MuPDF reads on', 'A EI(a) Tj', 1, false],
    ['no EI', 'A Q', 1, false],
    ['no data', ' EI Q', 0, true],
  ])('reads data with %s', (_name, text, length, plain) => {
    expect(endsAtFirstEi(latin1Bytes(text), 0, length)).toBe(plain);
  });

  it('reads the data and the white space after it, and no byte of what follows, however many images share the stream', () => {
    expect([readsOfImages(100), readsOfImages(400)]).toStrictEqual([600, 2400]);
  });
});

it('rejects data with an earlier EI pair even when its letters are split by a cut', () => {
  const bytes = latin1Bytes('xxEIxx EI');
  for (const input of [bytes, ...atEveryCut(bytes)]) {
    expect(endsAtFirstEi(byteView(input), 0, 6)).toBe(false);
  }
});
