import type { InlineImageSpace } from './inlineImageEnd.ts';

import { describe, expect, it } from 'vitest';

import { encodeAscii85 } from '../colorConvert/inlineAscii85.ts';
import { ResourceLimitError } from '../error/resourceLimitError.ts';
import { processedBytesBudget } from '../error/workBudget.ts';
import { deflateZlib } from '../flate/deflate.ts';
import { byteRange, byteView } from '../object/spanView.ts';
import { directValues, readContent } from '../parse/contentOperations.ts';
import { latin1Bytes, latin1Text } from '../testing/pdfBuilder.ts';
import { atEveryCut } from '../testing/streamCuts.ts';

import { ccittEnd, endsWhereRenderersEnd, jpegEnd } from './inlineImageEnd.ts';

const quiet = (): void => {
  // Decode warnings do not matter to these tests.
};

// ITU-T T.81 (1992), B.1.1.4: a marker segment's two length bytes count themselves and the parameters after them.
const segment = (marker: number, payload: string): string => `\u00ff${String.fromCodePoint(marker)}\u0000${String.fromCodePoint(payload.length + 2)}${payload}`;
// SOI, a COM segment, SOS, entropy-coded data with a stuffed byte and a restart marker, then EOI.
const jpeg = (comment: string, scan: string): string =>
  `\u00ff\u00d8${segment(0xfe, comment)}${segment(0xda, '\u0001\u0001\u0000\u0000?\u0000')}${scan}\u00ff\u0000x\u00ff\u00d0y\u00ff\u00d9`;

const GRAY: InlineImageSpace = { kind: 'components', count: 1 };

it('requires both SOI bytes before accepting a JPEG end marker', () => {
  for (const [first, second, expected] of [
    [0xff, 0xd8, 4],
    [0, 0xd8, undefined],
    [0xff, 0, undefined],
  ] as const) {
    const bytes = Uint8Array.of(first, second, 0xff, 0xd9);
    for (const input of [bytes, ...atEveryCut(bytes)]) {
      expect(jpegEnd(byteView(input))).toBe(expected);
    }
  }
});

// ITU-T T.81 (1992), B.1.1.2: "Any marker may optionally be preceded by any number of fill bytes, which are bytes assigned code X'FF'".
it('reads a JPEG with a fill byte before a segment and before EOI to the end of EOI', () => {
  const bytes = Uint8Array.of(0xff, 0xd8, 0xff, 0xff, 0xfe, 0, 2, 0xff, 0xff, 0xd9);
  for (const input of [bytes, ...atEveryCut(bytes)]) {
    expect(jpegEnd(byteView(input))).toBe(10);
  }
});

const text = (bytes: Uint8Array): string => latin1Text(bytes);

// Whether every renderer ends the data of the inline image of the content where this reads it, with the space given and a budget of `budget` bytes.
const alike = (content: string, space: InlineImageSpace = GRAY, budget = Number.MAX_SAFE_INTEGER): boolean => {
  const bytes = latin1Bytes(content);
  const image = [...readContent(bytes, 32)].find(operation => operation.inlineImage !== undefined)?.inlineImage;
  if (image === undefined) {
    throw new Error('the content holds no inline image');
  }
  return endsWhereRenderersEnd(bytes, image.data.byteOffset - bytes.byteOffset, image.data, directValues(image.parameters), space, {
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

// LZWDecode data of 16 zero bytes without EOD, and RunLengthDecode data of 16 zero bytes without the EOD byte 128.
const LZW_OPEN = ((): string => {
  const bits = [256, ...Array.from({ length: 16 }, () => 0)].map(code => code.toString(2).padStart(9, '0')).join('');
  return packBits(bits);
})();
const RL_OPEN = 'ñ\u0000';
// Group 4 data then EOFB whose ASCII85 text, s8VEI and what follows, holds an E followed by I.
const G4_EI_TEXT = text(encodeAscii85(latin1Bytes(`ÿÿëæÿ${EOFB}`)));
const A85_CCF = '/IM true /W 8 /H 40 /F [/A85 /CCF] /DP [null <</K -1 /Columns 8 /Rows 40>>]';

// An image of one sample behind `count` FlateDecode filters.
const behindFilters = (count: number): string => {
  const data = Array.from({ length: count }).reduce<Uint8Array>(bytes => deflateZlib(bytes), Uint8Array.of(65));
  return `BI /W 1 /H 1 /BPC 8 /CS /G /F [${'/Fl '.repeat(count)}] ID ${text(data)}\nEI`;
};

// An image of one sample behind one FlateDecode filter, with `count` items in its DecodeParms array.
const withParms = (count: number): string => `BI /W 1 /H 1 /BPC 8 /CS /G /F /Fl /DP [${'null '.repeat(count)}] ID ${text(deflateZlib(Uint8Array.of(65)))}\nEI`;

describe('the end every renderer gives inline image data', () => {
  it('is known through 33 filters, the most a decode reads, and not through 34', () => {
    expect([alike(behindFilters(33)), alike(behindFilters(34))]).toStrictEqual([true, false]);
  });

  it('is known with 33 items of DecodeParms, the most a decode reads, and not with 34', () => {
    expect([alike(withParms(33)), alike(withParms(34))]).toStrictEqual([true, false]);
  });

  // Ghostscript 10.05.1, MuPDF 1.25.1 and Poppler 25.03 read the data by the length of the samples; Ghostscript runs as operators what follows that length before EI, and MuPDF and Poppler skip to the next EI.
  it.each([
    ['an image mask with EI inside its data of the length its parameters give', 'BI /IM true /W 24 /H 1 ID AEI\nEI', GRAY, true],
    ['an image mask one byte past that length', 'BI /IM true /W 16 /H 1 ID ABC\nEI', GRAY, false],
    ['an image mask two bytes short of it', 'BI /IM true /W 32 /H 1 ID AB\nEI', GRAY, false],
    // The line feed is the last byte of the length, and EI follows it.
    ['an image mask one byte short of it before a line feed', 'BI /IM true /W 32 /H 1 ID ABC\nEI', GRAY, true],
    ['data that EI follows without white space', 'BI /W 1 /H 1 /BPC 8 /CS /G ID AEI', GRAY, true],
    ['ASCII85Decode data that EI follows without white space', 'BI /W 1 /H 1 /BPC 8 /CS /G /F /A85 ID 5l~>EI', GRAY, true],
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
    // MuPDF and Poppler skip from the samples the image needs to the next E followed by I; without one in the data, more samples end it where Ghostscript does.
    ['ASCII85Decode data that decodes to more samples than the image needs', `BI ${MASK} /F /A85 ID zzzzzz~>\nEI`, true],
    [
      'ASCII85Decode data whose text holds EI and operators past the samples the image needs',
      `BI ${MASK} /F /A85 ID zzzzEI Q 0 g 20 20 260 360 re f q~>\nEI`,
      false,
    ],
    ['RunLengthDecode data that decodes to more samples than the image needs', `BI ${MASK} /F /RL ID ï\u0000\u0080\nEI`, true],
    ['RunLengthDecode data with EI in a run past the samples the image needs', `BI ${MASK} /F /RL ID ñ\u0000\u0003xEIx\u0080\nEI`, false],
    ['FlateDecode data that decodes to more samples than the image needs', `BI ${MASK} /F /Fl ID ${text(deflateZlib(new Uint8Array(32)))}\nEI`, true],
    ['ASCII85Decode data a character of which it refuses', `BI ${MASK} /F /A85 ID zz{z~>\nEI`, false],
    ['ASCIIHexDecode data with operators after >', `BI ${MASK} /F /AHx ID 00>${OPERATORS}\nEI`, false],
    ['ASCIIHexDecode data that ends at >', `BI ${MASK} /F /AHx ID 00>\nEI`, true],
    ['RunLengthDecode data that ends at 128', `BI ${MASK} /F /RL ID ñ\u0000\u0080\nEI`, true],
    ['RunLengthDecode data with operators after 128', `BI ${MASK} /F /RL ID ñ\u0000\u0080${OPERATORS}\nEI`, false],
    ['FlateDecode data that ends at its trailer', `BI ${MASK} /F /Fl ID ${zlib}\nEI`, true],
    // The last byte of this data's trailer is white space, which the reader takes for what separates the data from EI.
    ['FlateDecode data that EI follows without white space', `BI ${MASK} /F /Fl ID ${text(deflateZlib(Uint8Array.of(9)))}EI`, true],
    ['FlateDecode data with operators after its trailer', `BI ${MASK} /F /Fl ID ${zlib}${OPERATORS}\nEI`, false],
    ['LZWDecode data that ends at EOD', `BI ${MASK} /F /LZW ID ${lzw(Array.from({ length: 16 }, () => 0))}\nEI`, true],
    ['LZWDecode data with operators after EOD', `BI ${MASK} /F /LZW ID ${lzw(Array.from({ length: 16 }, () => 0))}${OPERATORS}\nEI`, false],
    ['a chain of ASCIIHexDecode and FlateDecode that ends at >', `BI ${MASK} /F [/AHx /Fl] ID ${hex(zlib)}>\nEI`, true],
    ['a chain whose ASCIIHexDecode output holds a byte after the zlib stream', `BI ${MASK} /F [/AHx /Fl] ID ${hex(zlib)}41>\nEI`, false],
    // An outermost ASCII layer ends at its own EOD marker, and a filter inside it without an end-of-data marker of its own ends there too.
    ['LZWDecode data without EOD', `BI ${MASK} /F /LZW ID ${LZW_OPEN}\nEI`, false],
    ['the same LZWDecode data inside ASCIIHexDecode that ends at >', `BI ${MASK} /F [/AHx /LZW] ID ${hex(LZW_OPEN)}>\nEI`, true],
    ['RunLengthDecode data without 128', `BI ${MASK} /F /RL ID ${RL_OPEN}\nEI`, false],
    [
      'the same RunLengthDecode data inside ASCII85Decode that ends at ~>',
      `BI ${MASK} /F [/A85 /RL] ID ${text(encodeAscii85(latin1Bytes(RL_OPEN)))}\nEI`,
      true,
    ],
    [
      'LZWDecode data with a byte after EOD inside ASCIIHexDecode',
      `BI ${MASK} /F [/AHx /LZW] ID ${hex(lzw(Array.from({ length: 16 }, () => 0)))}41>\nEI`,
      false,
    ],
    ['a filter none of the renderers implements', `BI ${MASK} /F /Foo ID zzzz\nEI`, false],
    ['JPXDecode, which inline images do not use', `BI ${MASK} /F /JPX ID zzzz\nEI`, false],
    ['DCTDecode data that ends at EOI', `BI /W 1 /H 1 /BPC 8 /CS /G /F /DCT ID ${jpeg('c', 'A')}\nEI`, true],
    ['DCTDecode data with operators after EOI', `BI /W 1 /H 1 /BPC 8 /CS /G /F /DCT ID ${jpeg('c', 'A')}${OPERATORS}\nEI`, false],
    ['group 4 CCITTFaxDecode data that ends at EOFB', `BI ${CCF} ID ${G4}${EOFB}\nEI`, true],
    ['group 4 CCITTFaxDecode data with operators after EOFB', `BI ${CCF} ID ${G4}${EOFB}${OPERATORS}\nEI`, false],
    // Without EOFB all three decode the rows and skip to EI.
    ['group 4 CCITTFaxDecode data without EOFB, with operators after its rows', `BI ${CCF} ID ${G4}${OPERATORS}\nEI`, true],
    ['group 4 CCITTFaxDecode data with an EI in it', `BI ${CCF} ID ${G4}EI${EOFB}\nEI`, false],
    ['group 4 CCITTFaxDecode data whose ASCII85Decode text holds EI', `BI ${A85_CCF} ID ${G4_EI_TEXT}\nEI`, true],
    ['the same text with operators after ~>', `BI ${A85_CCF} ID ${G4_EI_TEXT}${OPERATORS}\nEI`, false],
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

it('keeps renderer agreement and charged work for filtered images across every cut', () => {
  const filters = [
    ['/AHx', '1370>'],
    ['/A85', text(encodeAscii85(Uint8Array.of(19, 112)))],
    ['/Fl', text(deflateZlib(Uint8Array.of(19, 112)))],
    ['/LZW', lzw([19, 112])],
    ['/RL', '\u0001\u0013p\u0080'],
    ['/DCT', jpeg(' EI in the comment ', 'xy')],
  ] as const;
  for (const [filter, encoded] of filters) {
    const content = latin1Bytes(`BI /W 2 /H 1 /BPC 8 /CS /G /F ${filter} ID ${encoded}\nEI`);
    const first = [...readContent(content, 32)][0]?.inlineImage;
    if (first === undefined) {
      throw new Error('expected an inline image');
    }
    const start = first.data.byteOffset - content.byteOffset;
    const parameters = directValues(first.parameters);
    const read = (bytes: ReturnType<typeof byteView>) => {
      const meter = processedBytesBudget(1_000_000);
      const agrees = endsWhereRenderersEnd(bytes, start, byteRange(bytes, start, start + first.data.length), parameters, GRAY, {
        maxDecodedBytes: 512,
        meter,
        warn: quiet,
      });
      return { agrees, work: meter.used };
    };
    const one = read(content);
    expect(one.agrees).toBe(true);
    for (const split of atEveryCut(content)) {
      expect(read(byteView(split))).toStrictEqual(one);
    }
  }
});
