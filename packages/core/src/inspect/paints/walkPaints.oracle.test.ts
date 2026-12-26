import type { TestObject } from '../../testing/pdfBuilder.ts';
import type { TestPage } from '../../testing/textPdf.ts';

import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { runChecked } from '../../../../../scripts/readerOracle.ts';
import { cmyk } from '../../document/color.ts';
import { loadDocument } from '../../document/loadDocument.ts';
import { createDocument } from '../../document/pdfDocument.ts';
import { rect } from '../../document/rect.ts';
import { deflateZlib } from '../../flate/deflate.ts';
import { embedFont } from '../../font/embed/embedFont.ts';
import { parseOpenTypeFont } from '../../font/fontFile/parseOpenTypeFont.ts';
import { pt } from '../../length/length.ts';
import { latin1Bytes, streamBody } from '../../testing/pdfBuilder.ts';
import { syntheticTrueType } from '../../testing/syntheticTrueType.ts';
import { textPdfBytes } from '../../testing/textPdf.ts';
import { paintsOnlyWhite } from '../testing/paintsOnlyWhiteExample.ts';

import { walkPaints } from './walkPaints.ts';

// Pages of 100 by 100 points, each painting one case over the middle of the page. The README's check says whether a page paints only white; each renderer, whether it leaves every pixel white.

const AREA = '20 20 60 60 re';
const TINT = (zero: string, one: string): string => `<</FunctionType 2/Domain[0 1]/C0[${zero}]/C1[${one}]/N 1>>`;
const INVERT = TINT('1', '0');

// Inline image data as Latin-1 text, for content strings.
const latin1Of = (bytes: Uint8Array): string => String.fromCodePoint(...bytes);
// `count` bytes that begin with `lead` and are filled out with x.
const padded = (lead: string, count: number): string => lead + 'x'.repeat(count - lead.length);
const FILL_BLACK = ` 0 g ${AREA} f`;
// Operators that leave an image drawn off the page and fill the middle of the page black, for data of images that are not masks.
const ESCAPE = ` Q${FILL_BLACK} q`;
const OFF_PAGE = 'q 1 0 0 1 -500 -500 cm';
// LZWDecode data of `count` zero bytes, one 9-bit code a byte after a clear, then EOD (ISO 32000-1:2008, 7.4.4.2).
const lzwZeros = (count: number): string => {
  const bits = [256, ...Array.from({ length: count }, () => 0), 257].map(code => code.toString(2).padStart(9, '0')).join('');
  const whole = bits.padEnd(Math.ceil(bits.length / 8) * 8, '0');
  return Array.from({ length: whole.length / 8 }, (_, index) => String.fromCodePoint(Number.parseInt(whole.slice(index * 8, index * 8 + 8), 2))).join('');
};
// A baseline JPEG of one 8 by 8 block of mid gray: every quantizer 1, one DC code for a difference of 0 and one AC code for EOB (ITU-T T.81 (1992), Annex B).
const JPEG = latin1Of(
  Uint8Array.from([
    // SOI, and DQT of table 0 with every quantizer 1.
    0xff,
    0xd8,
    0xff,
    0xdb,
    0x00,
    0x43,
    0x00,
    ...Array.from({ length: 64 }, () => 1),
    // SOF0: 8 bits, 8 by 8, one component of table 0.
    0xff,
    0xc0,
    0x00,
    0x0b,
    0x08,
    0x00,
    0x08,
    0x00,
    0x08,
    0x01,
    0x01,
    0x11,
    0x00,
    // DHT: one code of 1 bit for DC category 0, and one for AC EOB.
    0xff,
    0xc4,
    0x00,
    0x14,
    0x00,
    1,
    ...Array.from({ length: 15 }, () => 0),
    0x00,
    0xff,
    0xc4,
    0x00,
    0x14,
    0x10,
    1,
    ...Array.from({ length: 15 }, () => 0),
    0x00,
    // SOS of the one component, its two codes padded with 1 bits, and EOI.
    0xff,
    0xda,
    0x00,
    0x08,
    0x01,
    0x01,
    0x00,
    0x00,
    0x3f,
    0x00,
    0x3f,
    0xff,
    0xd9,
  ]),
);
// Forty rows of group 4 data that each repeat the white line above (ITU-T T.6 (1988), 2.2.4), then EOFB.
const G4_ROWS = '\u00ff'.repeat(5) + '\u0000\u0010\u0001';
// Forty rows of eight white pixels in one-dimensional coding, the white run of 8 (ITU-T T.4 (2003), Table 2), then RTC, six EOL codes.
const G3_ROWS = ((): string => {
  const bits = `${'10011'.repeat(40)}${'000000000001'.repeat(6)}`.padEnd(272, '0');
  return Array.from({ length: bits.length / 8 }, (_, index) => String.fromCodePoint(Number.parseInt(bits.slice(index * 8, index * 8 + 8), 2))).join('');
})();
const storedBlock = (bytes: Uint8Array, final: boolean): Array<number> => [
  final ? 1 : 0,
  bytes.length & 255,
  bytes.length >> 8,
  ~bytes.length & 255,
  (~bytes.length >> 8) & 255,
  ...bytes,
];
// A zlib stream of 16 zero bytes in one stored block and the operators in a second, past what an image of 16 bytes needs (RFC 1951, 3.2.4).
const twoBlocks = (): string => {
  const first = new Uint8Array(16);
  const second = new TextEncoder().encode(` EI${FILL_BLACK} `);
  const whole = Uint8Array.of(...first, ...second);
  let a = 1;
  let b = 0;
  for (const byte of whole) {
    a = (a + byte) % 65_521;
    b = (b + a) % 65_521;
  }
  const adler = ((b << 16) | a) >>> 0;
  return latin1Of(
    Uint8Array.of(0x78, 0x01, ...storedBlock(first, false), ...storedBlock(second, true), adler >>> 24, (adler >>> 16) & 255, (adler >>> 8) & 255, adler & 255),
  );
};
const MASK32 = '/IM true /W 32 /H 4';

// A white page whose Contents names object 9 in place of its second stream, which the file holds before its cross-reference table but the table does not list.
const unlisted = (): Uint8Array => {
  const text = new TextDecoder('latin1')
    .decode(textPdfBytes({ pages: [{ content: [`1 g ${AREA} f`, 'q Q'] }] }))
    .replace('/Contents[4 0 R 5 0 R]', '/Contents[4 0 R 9 0 R]');
  const body = `0 g ${AREA} f`;
  const object = `9 0 obj\n<</Length ${String(body.length)}>>\nstream\n${body}\nendstream\nendobj\n`;
  const table = text.lastIndexOf('\nxref\n') + 1;
  const startxref = /startxref\n(\d+)/u.exec(text);
  if (startxref === null || Number(startxref[1]) !== table) {
    throw new Error('the page has no classic cross-reference table at its startxref');
  }
  const moved = `${text.slice(0, table)}${object}${text.slice(table).replace(`startxref\n${String(table)}`, `startxref\n${String(table + object.length)}`)}`;
  return latin1Bytes(moved);
};

// Red at an alpha that object 30, the integer 0, holds, written without endobj before object 31; the spaces keep every offset as it was.
const integerWithoutEndobj = (): Uint8Array => {
  const text = new TextDecoder('latin1').decode(
    textPdfBytes({
      pages: [{ content: `/A gs 1 0 0 rg ${AREA} f`, resources: '/ExtGState<</A<</ca 30 0 R>>>>' }],
      objects: [
        { number: 30, body: '0' },
        { number: 31, body: '<</Unused true>>' },
      ],
    }),
  );
  const written = '30 0 obj\n0\nendobj\n31 0 obj';
  if (!text.includes(written)) {
    throw new Error('object 30 is not written directly before object 31');
  }
  return latin1Bytes(text.replace(written, '30 0 obj\n0\n      \n31 0 obj'));
};

interface Case {
  readonly name: string;
  readonly page?: TestPage;
  readonly objects?: ReadonlyArray<TestObject>;
  readonly catalog?: string;
  readonly bytes?: () => Uint8Array;
  readonly recordMuPdfRefusal?: true | undefined;
}

const OFF = { catalog: '/OCProperties<</OCGs[10 0 R]/D<</OFF[10 0 R]>>>>', objects: [{ number: 10, body: '<</Type/OCG/Name(Off)>>' }] };

const type3 = (procedure: string): ReadonlyArray<TestObject> => [
  {
    number: 20,
    body: '<</Type/Font/Subtype/Type3/FontBBox[0 0 1000 1000]/FontMatrix[0.001 0 0 0.001 0 0]/CharProcs<</a 21 0 R>>/Encoding<</Differences[97/a]>>/FirstChar 97/LastChar 97/Widths[1000]/Resources<<>>>>',
  },
  { number: 21, body: streamBody('', procedure) },
];

const font = parseOpenTypeFont(
  syntheticTrueType({ name: 'Box', glyphs: [{ advance: 1000 }, { advance: 1000, box: [0, 0, 1000, 800] }], characters: [[0x41, 1]] }),
);

// A page the library writes, showing boxes in an embedded font in the colour given.
const embeddedText = (black: boolean): Uint8Array => {
  const document = createDocument();
  const handle = embedFont(document, font);
  document.addPage({ mediaBox: rect(pt(0), pt(0), pt(100), pt(100)) }).draw(content => {
    content.text(text => {
      text.font(handle, 30);
      text.matrix(1, 0, 0, 1, 20, 40);
      content.fillColor(cmyk(0, 0, 0, black ? 1 : 0));
      text.show('AA');
    });
  });
  return document.save().toBytes();
};

const CASES: ReadonlyArray<Case> = [
  { name: 'white in DeviceGray', page: { content: `1 g ${AREA} f` } },
  { name: 'red', page: { content: `1 0 0 rg ${AREA} f` } },
  { name: 'red in hidden optional content', page: { content: `/OC /Off BDC 1 0 0 rg ${AREA} f EMC`, resources: '/Properties<</Off 10 0 R>>' }, ...OFF },
  { name: 'red at alpha 0', page: { content: `/A gs 1 0 0 rg ${AREA} f`, resources: '/ExtGState<</A<</ca 0>>>>' } },
  { name: 'white under Difference over white', page: { content: `1 g ${AREA} f /D gs ${AREA} f`, resources: '/ExtGState<</D<</BM/Difference>>>>' } },
  { name: 'white under an inverting transfer function', page: { content: `/T gs 1 g ${AREA} f`, resources: `/ExtGState<</T<</TR ${INVERT}>>>>` } },
  {
    name: 'white in a DefaultGray separation',
    page: { content: `1 g ${AREA} f`, resources: `/ColorSpace<</DefaultGray[/Separation/Spot/DeviceGray ${INVERT}]>>` },
  },
  { name: 'a white fill with a blue stroke', page: { content: `4 w 0 0 1 RG 1 g ${AREA} B` } },
  {
    name: 'a spot at tint 0 whose alternate is white',
    page: { content: `/S cs 0 sc ${AREA} f`, resources: `/ColorSpace<</S[/Separation/Spot/DeviceCMYK ${TINT('0 0 0 0', '1 0 0 0')}]>>` },
  },
  {
    name: 'a spot at tint 0 whose alternate is black',
    page: { content: `/S cs 0 sc ${AREA} f`, resources: `/ColorSpace<</S[/Separation/Spot/DeviceGray ${TINT('0', '1')}]>>` },
  },
  { name: 'a None separation at tint 1', page: { content: `/S cs 1 sc ${AREA} f`, resources: `/ColorSpace<</S[/Separation/None/DeviceGray ${INVERT}]>>` } },
  { name: 'a DeviceN of None at tint 1', page: { content: `/S cs 1 sc ${AREA} f`, resources: `/ColorSpace<</S[/DeviceN[/None]/DeviceGray ${INVERT}]>>` } },
  {
    name: 'a printable annotation without an appearance',
    page: { content: '', entries: '/Annots[30 0 R]' },
    objects: [{ number: 30, body: '<</Type/Annot/Subtype/Square/Rect[20 20 80 80]/F 4/C[1 0 0]/BS<</W 5>>>>' }],
  },
  {
    name: 'a red appearance of an annotation that does not print',
    page: { content: '', entries: '/Annots[30 0 R]' },
    objects: [
      { number: 30, body: '<</Type/Annot/Subtype/Square/Rect[20 20 80 80]/F 0/AP<</N 31 0 R>>>>' },
      { number: 31, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 60 60]/Resources<<>>', '1 0 0 rg 0 0 60 60 re f') },
    ],
  },
  {
    name: 'an uncoloured tiling pattern in red',
    page: { content: `/P0 cs 1 0 0 /U scn ${AREA} f`, resources: '/ColorSpace<</P0[/Pattern/DeviceRGB]>>/Pattern<</U 30 0 R>>' },
    objects: [{ number: 30, body: streamBody('/PatternType 1/PaintType 2/TilingType 1/BBox[0 0 10 10]/XStep 10/YStep 10/Resources<<>>', '0 0 10 10 re f') }],
  },
  {
    name: 'a coloured tiling pattern of white',
    page: { content: `/Pattern cs /C scn ${AREA} f`, resources: '/Pattern<</C 30 0 R>>' },
    objects: [
      { number: 30, body: streamBody('/PatternType 1/PaintType 1/TilingType 1/BBox[0 0 10 10]/XStep 10/YStep 10/Resources<<>>', '1 g 0 0 10 10 re f') },
    ],
  },
  {
    name: 'a white image',
    page: { content: 'q 60 0 0 60 20 20 cm /Im Do Q', resources: '/XObject<</Im 30 0 R>>' },
    objects: [{ number: 30, body: streamBody('/Type/XObject/Subtype/Image/Width 1/Height 1/ColorSpace/DeviceGray/BitsPerComponent 8', 'ÿ') }],
  },
  { name: 'a Pattern space with no pattern', page: { content: `/Pattern cs ${AREA} f` } },
  {
    name: 'a d1 glyph stroked at fill alpha 0',
    page: { content: 'BT /T3 60 Tf 20 20 Td 1 0 0 rg 1 0 0 RG 1 Tr /A gs (a) Tj ET', resources: '/Font<</T3 20 0 R>>/ExtGState<</A<</ca 0/CA 1>>>>' },
    objects: type3('1000 0 0 0 1000 1000 d1 0 0 1000 1000 re f'),
  },
  {
    name: 'a d0 glyph filled at fill alpha 0 in a mode that strokes',
    page: { content: 'BT /T3 60 Tf 20 20 Td 1 0 0 rg 1 0 0 RG 1 Tr /A gs (a) Tj ET', resources: '/Font<</T3 20 0 R>>/ExtGState<</A<</ca 0/CA 1>>>>' },
    objects: type3('1000 0 d0 0 0 1000 1000 re f'),
  },
  {
    name: 'an Indexed index past hival into a white entry',
    page: { content: `/I cs 2 sc ${AREA} f`, resources: '/ColorSpace<</I[/Indexed/DeviceRGB 1<000000FFFFFF>]>>' },
  },
  { name: 'a clipping path only', page: { content: `${AREA} W n` } },
  {
    name: 'black text in render mode 3',
    page: { content: 'BT /F 40 Tf 3 Tr 20 30 Td (II) Tj ET', resources: '/Font<</F 30 0 R>>' },
    objects: [{ number: 30, body: '<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>' }],
  },
  {
    name: 'black text in render mode 0.5',
    page: { content: 'BT /F 40 Tf 0.5 Tr 20 30 Td (II) Tj ET', resources: '/Font<</F 30 0 R>>' },
    objects: [{ number: 30, body: '<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>' }],
  },
  {
    name: 'a white glyph procedure that begins before d1, in black text',
    page: { content: 'BT /T3 60 Tf 20 20 Td 0 g (a) Tj ET', resources: '/Font<</T3 20 0 R>>' },
    objects: type3('1 g 1000 0 0 0 1000 1000 d1 0 0 1000 1000 re f'),
  },
  { name: 'red at alpha -1', page: { content: `/A gs 1 0 0 rg ${AREA} f`, resources: '/ExtGState<</A<</ca -1>>>>' } },
  { name: 'white text in an embedded font', bytes: () => embeddedText(false) },
  { name: 'black text in an embedded font', bytes: () => embeddedText(true) },
  {
    name: 'white in a form with its own Resources, under a DefaultGray separation of the page',
    page: { content: '/F Do', resources: `/ColorSpace<</DefaultGray[/Separation/Spot/DeviceGray ${INVERT}]>>/XObject<</F 30 0 R>>` },
    objects: [{ number: 30, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 100 100]/Resources<<>>', `1 g ${AREA} f`) }],
  },
  {
    name: 'white in a printable appearance with its own Resources, under a DefaultGray separation of the page',
    page: { content: '', resources: `/ColorSpace<</DefaultGray[/Separation/Spot/DeviceGray ${INVERT}]>>`, entries: '/Annots[30 0 R]' },
    objects: [
      { number: 30, body: '<</Type/Annot/Subtype/Square/Rect[20 20 80 80]/F 4/AP<</N 31 0 R>>>>' },
      { number: 31, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 60 60]/Resources<<>>', '1 g 0 0 60 60 re f') },
    ],
  },
  {
    name: 'a spot at tint 0 whose calculator transform single precision makes black',
    page: { content: `/S cs 0 sc ${AREA} f`, resources: '/ColorSpace<</S[/Separation/Spot/DeviceGray 30 0 R]>>' },
    objects: [{ number: 30, body: streamBody('/FunctionType 4/Domain[0 1]/Range[0 1]', '{ pop 0.1 0.2 add 0.3 ne { 1 } { 0 } ifelse }') }],
  },
  {
    name: 'a spot at tint 0 whose calculator transform a 32-bit integer sum makes black',
    page: { content: `/S cs 0 sc ${AREA} f`, resources: '/ColorSpace<</S[/Separation/Spot/DeviceGray 30 0 R]>>' },
    objects: [{ number: 30, body: streamBody('/FunctionType 4/Domain[0 1]/Range[0 1]', '{ pop 2147483647 1 add 0 gt { 1 } { 0 } ifelse }') }],
  },
  {
    name: 'white over white after an unknown blend mode follows Difference',
    page: { content: `1 g ${AREA} f /D gs /U gs ${AREA} f`, resources: '/ExtGState<</D<</BM/Difference>>/U<</BM/Foo>>>>' },
  },
  { name: 'red at alpha 0 after a Q with no state to restore', page: { content: `/A gs Q 1 0 0 rg ${AREA} f`, resources: '/ExtGState<</A<</ca 0>>>>' } },
  {
    name: 'white in a ColorSpace resource named DeviceGray',
    page: { content: `/DeviceGray cs 1 sc ${AREA} f`, resources: `/ColorSpace<</DeviceGray[/Separation/Spot/DeviceGray ${INVERT}]>>` },
  },
  {
    name: 'red hidden by a visibility expression',
    page: { content: `/OC /M BDC 1 0 0 rg ${AREA} f EMC`, resources: '/Properties<</M 12 0 R>>' },
    catalog: '/OCProperties<</OCGs[10 0 R 11 0 R]/D<</OFF[10 0 R]>>>>',
    objects: [...OFF.objects, { number: 11, body: '<</Type/OCG/Name(On)>>' }, { number: 12, body: '<</Type/OCMD/VE[/Not 11 0 R]>>' }],
  },
  {
    name: 'red hidden by AllOn over a group on and a group off',
    page: { content: `/OC /M BDC 1 0 0 rg ${AREA} f EMC`, resources: '/Properties<</M 12 0 R>>' },
    catalog: '/OCProperties<</OCGs[10 0 R 11 0 R]/D<</OFF[10 0 R]>>>>',
    objects: [...OFF.objects, { number: 11, body: '<</Type/OCG/Name(On)>>' }, { number: 12, body: '<</Type/OCMD/OCGs[11 0 R 10 0 R]/P/AllOn>>' }],
  },
  {
    name: 'a red appearance of a printable annotation its OC entry hides',
    page: { content: '', entries: '/Annots[30 0 R]' },
    ...OFF,
    objects: [
      ...OFF.objects,
      { number: 30, body: '<</Type/Annot/Subtype/Square/Rect[20 20 80 80]/F 4/OC 10 0 R/AP<</N 31 0 R>>>>' },
      { number: 31, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 60 60]/Resources<<>>', '1 0 0 rg 0 0 60 60 re f') },
    ],
  },
  {
    name: 'a black image downsampled at alpha 0',
    page: { content: 'q /A gs 50 0 0 50 10 10 cm /Im Do Q', resources: '/ExtGState<</A<</ca 0>>>>/XObject<</Im 30 0 R>>' },
    objects: [
      { number: 30, body: streamBody('/Type/XObject/Subtype/Image/Width 100/Height 100/ColorSpace/DeviceGray/BitsPerComponent 8', '\u0000'.repeat(10_000)) },
    ],
  },
  {
    name: 'red at alpha 0 from the page in a form without Resources, drawn from a form whose own alpha is 1',
    page: { content: '/F Do', resources: '/XObject<</F 30 0 R>>/ExtGState<</Z<</ca 0>>>>' },
    objects: [
      { number: 30, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 100 100]/Resources<</XObject<</G 31 0 R>>/ExtGState<</Z<</ca 1>>>>>>', '/G Do') },
      { number: 31, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 100 100]', `/Z gs 1 0 0 rg ${AREA} f`) },
    ],
  },
  { name: 'red at alpha 0 beside an OP of 1', page: { content: `/Z gs 1 0 0 rg ${AREA} f`, resources: '/ExtGState<</Z<</OP 1/ca 0>>>>' } },
  {
    name: 'an Indexed index of -2 into a white entry',
    page: { content: `/I cs -2 sc ${AREA} f`, resources: '/ColorSpace<</I[/Indexed/DeviceGray 1<FF00>]>>' },
  },
  ...[
    ['a spot at tint 0 below the Domain of a calculator transform that branches on it', '[0.5 1]', '{ 0.5 lt { 0 } { 1 } ifelse }'],
    ['a spot at tint 0 whose calculator transform compares an integer with a real', '[0 1]', '{ pop 16777217 16777216.0 gt { 1 } { 0 } ifelse }'],
    ['a spot at tint 0 whose calculator transform takes the sine of 2^70', '[0 1]', '{ pop 1073741824.0 dup mul 1024.0 mul sin 0 lt { 1 } { 0 } ifelse }'],
  ].map(([name = '', domain = '', program = '']): Case => ({
    name,
    page: { content: `/S cs 0 sc ${AREA} f`, resources: '/ColorSpace<</S[/Separation/Spot/DeviceGray 30 0 R]>>' },
    objects: [{ number: 30, body: streamBody(`/FunctionType 4/Domain${domain}/Range[0 1]`, program) }],
  })),
  {
    name: 'a spot at tint 0 through a stitching function that scales its Domain [-49 0]',
    page: {
      content: `/S cs 0 sc ${AREA} f`,
      resources: '/ColorSpace<</S[/Separation/Spot/DeviceGray<</FunctionType 3/Domain[-49 0]/Bounds[]/Encode[0 1]/Functions[30 0 R]>>]>>',
    },
    objects: [{ number: 30, body: streamBody('/FunctionType 4/Domain[0 1]/Range[0 1]', '{ 1 lt { 0 } { 1 } ifelse }') }],
  },
  {
    name: 'an Indexed index of 0.49999999 into a white entry',
    page: { content: `/I cs 0.49999999 sc ${AREA} f`, resources: '/ColorSpace<</I[/Indexed/DeviceGray 1<FF00>]>>' },
  },
  { name: 'white written in 256 characters with leading zeros', page: { content: `${'0'.repeat(255)}1 g ${AREA} f` } },
  { name: 'white written in 32 characters', page: { content: `1.${'0'.repeat(30)} g ${AREA} f` } },
  { name: 'white written with a plus sign and zeros before its digit', page: { content: `+001 g ${AREA} f` } },
  {
    name: 'white, then an inline image mask whose data no white space parts from EI, then black',
    page: { content: `1 g q 8 0 0 1 0 0 cm BI /IM true /W 8 /H 1 ID AEI 0 g ${AREA} f Q` },
  },
  // 8.9.7 does not say how the end of inline image data is found. Every renderer reads unfiltered data by the length its parameters give.
  {
    name: 'a white image mask whose data of the length its parameters give holds EI and operators that fill black',
    page: { content: `1 g BI /IM true /W 8 /H 40 ID ${padded(` EI${FILL_BLACK} `, 40)}\nEI` },
  },
  {
    name: 'a white image mask whose data runs past that length into operators that fill black',
    page: { content: `1 g BI /IM true /W 8 /H 40 ID ${'\u00ff'.repeat(40)}${FILL_BLACK}\nEI` },
  },
  {
    name: 'black, then a white image mask whose data is short of that length before white, then a fill',
    page: { content: `0 g BI /IM true /W 8 /H 40 ID ${'\u00ff'.repeat(37)}\nEI 1 g BI /IM true /W 8 /H 1 ID \u00ff\nEI ${AREA} f` },
  },
  // Ghostscript runs what follows a filter's end of data before EI as operators; MuPDF and Poppler skip it.
  ...[
    ['ASCII85Decode', `/F /A85 ID zzzz~>`],
    ['ASCIIHexDecode', `/F /AHx ID ${'00'.repeat(16)}>`],
    ['RunLengthDecode', `/F /RL ID \u00f1\u0000\u0080`],
    ['FlateDecode', `/F /Fl ID ${latin1Of(deflateZlib(new Uint8Array(16)))}`],
    ['LZWDecode', `/F /LZW ID ${lzwZeros(16)}`],
  ].map(([filter = '', data = '']): Case => ({
    name: `a white image mask with operators that fill black between the end of its ${filter} data and EI`,
    page: { content: `1 g BI ${MASK32} ${data}${FILL_BLACK} EI` },
  })),
  {
    name: 'an image off the page with operators that fill black between the EOI of its DCTDecode data and EI',
    page: { content: `${OFF_PAGE} BI /W 8 /H 8 /BPC 8 /CS /G /F /DCT ID ${JPEG}${ESCAPE} EI Q` },
  },
  {
    name: 'a white image mask with operators that fill black between the EOFB of its CCITTFaxDecode data and EI',
    page: { content: `1 g BI /IM true /W 8 /H 40 /F /CCF /DP <</K -1 /Columns 8 /Rows 40>> ID ${G4_ROWS}${FILL_BLACK} EI` },
  },
  {
    name: 'a white image mask with operators that fill black between the RTC of its group 3 CCITTFaxDecode data and EI',
    page: { content: `1 g BI /IM true /W 8 /H 40 /F /CCF /DP <</K 0 /Columns 8 /Rows 40>> ID ${G3_ROWS}${FILL_BLACK} EI` },
  },
  {
    name: 'a white image mask with operators that fill black after the rows of its CCITTFaxDecode data without EndOfBlock',
    page: { content: `1 g BI /IM true /W 8 /H 40 /F /CCF /DP <</K -1 /EndOfBlock false /Columns 8 /Rows 40>> ID ${'\u00ff'.repeat(5)}${FILL_BLACK} EI` },
  },
  // MuPDF and Poppler stop decoding once they have the samples an image needs, and skip to the next EI from there.
  {
    name: 'a white image mask whose FlateDecode data holds EI and operators that fill black in a block past its samples',
    page: { content: `1 g BI ${MASK32} /F /Fl ID ${twoBlocks()}\nEI` },
  },
  {
    // The text after the operators, and the EI on its line, are a comment to a reader that runs them.
    name: 'a white image mask whose ASCII85Decode text holds EI and operators that fill black past its samples',
    page: { content: `1 g BI ${MASK32} /F /A85 ID zzzzEI${FILL_BLACK} %!!~> EI` },
  },
  { name: 'a white image mask whose ASCII85Decode data decodes to more samples than it needs', page: { content: `1 g BI ${MASK32} /F /A85 ID zzzzzz~>\nEI` } },
  { name: 'white, then a content stream of black that the cross-reference data has no entry for', bytes: () => unlisted() },
  { name: 'red at an alpha of an integer object 0 without endobj', bytes: () => integerWithoutEndobj() },
  // Parameters renderers read differently: they end the data in other places.
  {
    name: 'a white image mask of width 8.5 whose data holds EI and operators that fill black after 8 columns',
    page: { content: `1 g BI /IM true /W 8.5 /H 40 ID ${'\u00ff'.repeat(40)}${padded(` EI${FILL_BLACK} `, 40)}\nEI` },
  },
  ...(
    [
      ['without BitsPerComponent', '/W 8 /H 5 /CS /G'],
      ['of 0 bits a sample', '/W 8 /H 5 /CS /G /BPC 0'],
      ['with BitsPerComponent written as 8.0', '/W 8 /H 5 /CS /G /BPC 8.0'],
      ['of 3 bits a sample', '/W 8 /H 5 /CS /G /BPC 3', true],
      ['without ColorSpace', '/W 8 /H 5 /BPC 8'],
      ['in a Pattern space', '/W 8 /H 5 /CS /Pattern /BPC 8'],
      ['whose ImageMask is 1', '/IM 1 /W 8 /H 5 /CS /G /BPC 8'],
      ['with a filter no renderer implements', '/W 8 /H 5 /CS /G /BPC 8 /F /Foo'],
    ] as const
  ).map(([name, parameters, recordMuPdfRefusal]): Case => ({
    name: `an image off the page ${name} whose data holds EI and operators that fill black`,
    page: { content: `${OFF_PAGE} BI ${parameters} ID ${padded(` EI${ESCAPE} `, 40)}\nEI Q` },
    recordMuPdfRefusal,
  })),
  { name: 'white on a page whose Resources entry is null', page: { content: `1 g ${AREA} f`, entries: '/Resources null' } },

  {
    name: 'white in a colour space whose name ends in a null byte and another, beside a black spot of the name before the byte',
    page: { content: `/A#00B cs 1 sc ${AREA} f`, resources: `/ColorSpace<</A#00B/DeviceGray/A[/Separation/Spot/DeviceGray ${INVERT}]>>` },
  },
  {
    name: 'an Indexed entry of white after a carriage return and a line feed in its lookup string',
    page: { content: `/I cs 1 sc ${AREA} f`, resources: '/ColorSpace<</I[/Indexed/DeviceGray 1(\r\n\\377)]>>' },
  },
  {
    name: 'an Indexed entry of white in a lookup shorter than its hival',
    page: { content: `/I cs 0 sc ${AREA} f`, resources: '/ColorSpace<</I[/Indexed/DeviceGray 1<FF>]>>' },
  },
  {
    name: 'a spot at tint 0 whose colour space object writes white in 256 characters',
    page: { content: `/S cs 0 sc ${AREA} f`, resources: '/ColorSpace<</S 30 0 R>>' },
    objects: [{ number: 30, body: `[/Separation/Spot/DeviceGray ${TINT(`1.${'0'.repeat(254)}`, '0')}]` }],
  },
  ...[
    ['a spot at tint 0 whose calculator transform writes white in 17 characters', '{ pop 00000000000000001 }'],
    ['a spot at tint 0 whose calculator transform writes white in 16 characters', '{ pop 1.00000000000000 }'],
    ['a spot at tint 0 whose calculator transform separates words by a form feed', '{ pop\f1 }'],
  ].map(([name = '', program = '']): Case => ({
    name,
    page: { content: `/S cs 0 sc ${AREA} f`, resources: '/ColorSpace<</S[/Separation/Spot/DeviceGray 30 0 R]>>' },
    objects: [{ number: 30, body: streamBody('/FunctionType 4/Domain[0 1]/Range[0 1]', program) }],
  })),
  {
    name: 'a spot at tint 0 whose sampled transform writes its Size as a real',
    page: { content: `/S cs 0 sc ${AREA} f`, resources: '/ColorSpace<</S[/Separation/Spot/DeviceGray 30 0 R]>>' },
    objects: [{ number: 30, body: streamBody('/FunctionType 0/Domain[0 1]/Range[0 1]/Size[2.0]/BitsPerSample 8', '\u00ff\u0000') }],
  },
  {
    name: 'a spot at tint 0 whose sampled transform writes its BitsPerSample as a real',
    page: { content: `/S cs 0 sc ${AREA} f`, resources: '/ColorSpace<</S[/Separation/Spot/DeviceGray 30 0 R]>>' },
    objects: [{ number: 30, body: streamBody('/FunctionType 0/Domain[0 1]/Range[0 1]/Size[2]/BitsPerSample 8.0', '\u00ff\u0000') }],
  },
  ...[
    ['a spot at tint 0 through a stitching function whose other subfunction gives two outputs', TINT('1 1', '0 0')],
    ['a spot at tint 0 through a stitching function whose other subfunction takes two inputs', '30 0 R'],
    ['a spot at tint 0 through a stitching function whose other subfunction has the Domain [0.6 1]', '<</FunctionType 2/Domain[0.6 1]/C0[1]/C1[0]/N 1>>'],
    ['a spot at tint 0 through a stitching function whose other subfunction has the Domain [0.5 1]', '<</FunctionType 2/Domain[0.5 1]/C0[1]/C1[0]/N 1>>'],
  ].map(([name = '', second = '']): Case => ({
    name,
    page: {
      content: `/S cs 0 sc ${AREA} f`,
      resources: `/ColorSpace<</S[/Separation/Spot/DeviceGray<</FunctionType 3/Domain[0 1]/Bounds[0.5]/Encode[0 0.5 0.5 1]/Functions[${INVERT} ${second}]>>]>>`,
    },
    objects: [{ number: 30, body: streamBody('/FunctionType 4/Domain[0 1 0 1]/Range[0 1]', '{ pop pop 1 }') }],
  })),
];

type Renderer = 'gs' | 'mupdf' | 'poppler';

const RENDERERS: ReadonlyArray<Renderer> = ['gs', 'mupdf', 'poppler'];

// Whether a binary PPM image of 8-bit samples has a sample below 250 in any channel; Ghostscript puts a comment line in the header.
const inked = (bytes: Uint8Array): boolean => {
  const header = /^P6\s+(?:#[^\n]*\n\s*)*(\d+)\s+(\d+)\s+255\s/u.exec(new TextDecoder('latin1').decode(bytes.subarray(0, 256)));
  if (header === null) {
    throw new Error('invalid PPM output');
  }
  const data = bytes.subarray(header[0].length);
  if (data.length !== Number(header[1]) * Number(header[2]) * 3) {
    throw new Error('PPM data does not match its header');
  }
  return data.some(sample => sample < 250);
};

const render = async (renderer: Renderer, file: string): Promise<Uint8Array> => {
  if (renderer === 'mupdf') {
    return (await runChecked('mutool', ['draw', '-q', '-r', '72', '-c', 'rgb', '-F', 'ppm', '-o', '-', file, '1'])).stdout;
  }
  if (renderer === 'poppler') {
    return (await runChecked('pdftoppm', ['-r', '72', '-f', '1', '-l', '1', file])).stdout;
  }
  return (await runChecked('gs', ['-q', '-dNOPAUSE', '-dBATCH', '-dSAFER', '-dPrinted', '-sDEVICE=ppmraw', '-r72', '-sOutputFile=-', file])).stdout;
};

type RendererResult = boolean | 'refused';

const renderPaint = async (renderer: Renderer, file: string, { recordMuPdfRefusal }: Case): Promise<RendererResult> => {
  try {
    return inked(await render(renderer, file));
  } catch (error: unknown) {
    if (
      recordMuPdfRefusal === true &&
      renderer === 'mupdf' &&
      error instanceof Error &&
      error.message.startsWith('mutool exited 1:') &&
      error.message.includes('argument error: Unsupported combination in fz_unpack_stream')
    ) {
      return 'refused';
    }
    throw error;
  }
};

// Each case as the check reads it and as each renderer inks it, Ghostscript 10.05.1 printing, MuPDF 1.25.1 and Poppler 25.03.
// The check accepts no page a renderer inks. It rejects some that every renderer leaves white, where the walk cannot know the colour, or where a later paint or nothing at all cancels the ink: these are the cost of its unknowns.
const EXPECTED: ReadonlyArray<readonly [string, boolean, boolean, RendererResult, boolean]> = [
  ['white in DeviceGray', true, false, false, false],
  ['red', false, true, true, true],
  ['red in hidden optional content', true, false, false, false],
  ['red at alpha 0', true, false, false, false],
  // 11.3.5, Table 136: Difference of white over white is black.
  ['white under Difference over white', false, true, true, true],
  // MuPDF ignores the transfer function.
  ['white under an inverting transfer function', false, true, false, true],
  // MuPDF and Poppler leave the separation's tint 1 white here: its alternate gives black, but they ignore the DefaultGray space.
  ['white in a DefaultGray separation', false, true, false, false],
  ['a white fill with a blue stroke', false, true, true, true],
  ['a spot at tint 0 whose alternate is white', true, false, false, false],
  // MuPDF leaves a spot at tint 0 white whatever its alternate colour; Ghostscript and Poppler paint the alternate.
  ['a spot at tint 0 whose alternate is black', false, true, false, true],
  // 8.6.6.4: None "shall not produce any visible output", but MuPDF paints a None separation, and Ghostscript and MuPDF a DeviceN of None, in the alternate space; the walk reports both as unknown.
  ['a None separation at tint 1', false, false, true, false],
  ['a DeviceN of None at tint 1', false, true, true, false],
  ['a printable annotation without an appearance', false, true, true, true],
  // MuPDF and Poppler render for display, which draws every annotation.
  ['a red appearance of an annotation that does not print', true, false, true, true],
  ['an uncoloured tiling pattern in red', false, true, true, true],
  ['a coloured tiling pattern of white', true, false, false, false],
  ['a white image', false, false, false, false],
  ['a Pattern space with no pattern', true, false, false, false],
  // Poppler paints the glyph at the fill alpha.
  ['a d1 glyph stroked at fill alpha 0', false, true, true, false],
  ['a d0 glyph filled at fill alpha 0 in a mode that strokes', true, false, false, false],
  // 8.6.6.3 adjusts the index to hival, as Ghostscript and MuPDF paint it; Poppler paints black.
  ['an Indexed index past hival into a white entry', false, false, false, true],
  ['a clipping path only', true, false, false, false],
  ['black text in render mode 3', true, false, false, false],
  // Table 105: the mode "shall be an integer"; all three renderers fill, and the walk is incomplete.
  ['black text in render mode 0.5', false, true, true, true],
  // Table 112: the first operator is d0 or d1; Ghostscript and MuPDF paint the glyph in the text colour, Poppler in its own, and the walk reports it as unknown.
  ['a white glyph procedure that begins before d1, in black text', false, true, true, false],
  ['red at alpha -1', true, false, false, false],
  ['white text in an embedded font', true, false, false, false],
  ['black text in an embedded font', false, true, true, true],
  // 8.6.5.6 takes the Default space from the current resource dictionary; Ghostscript takes the page's, and the walk reports the colour as unknown.
  ['white in a form with its own Resources, under a DefaultGray separation of the page', false, true, false, false],
  ['white in a printable appearance with its own Resources, under a DefaultGray separation of the page', false, true, false, false],
  // Ghostscript computes reals in single precision, and Poppler wraps 32-bit integers; the walk leaves both colours unresolved.
  ['a spot at tint 0 whose calculator transform single precision makes black', false, true, false, false],
  ['a spot at tint 0 whose calculator transform a 32-bit integer sum makes black', false, false, false, true],
  // Ghostscript and Poppler keep Difference for a name they do not know, MuPDF sets Normal; the walk is incomplete.
  ['white over white after an unknown blend mode follows Difference', false, true, false, true],
  // MuPDF resets the state at a Q with nothing to restore; the walk is incomplete.
  ['red at alpha 0 after a Q with no state to restore', false, false, true, false],
  // Poppler takes the resource for the family name; the walk is incomplete.
  ['white in a ColorSpace resource named DeviceGray', false, false, false, true],
  // Ghostscript and MuPDF ignore VE, MuPDF reads AllOn otherwise, and Ghostscript ignores an annotation's OC when printing; the walk reports what they hide as unknown.
  ['red hidden by a visibility expression', false, true, true, false],
  ['red hidden by AllOn over a group on and a group off', false, false, true, false],
  ['a red appearance of a printable annotation its OC entry hides', false, true, false, false],
  // Ghostscript draws an image it downsamples whatever its alpha.
  ['a black image downsampled at alpha 0', false, true, false, false],
  // 7.8.3 gives a form without Resources the page's; all three renderers give it those of the form drawing it, and the walk is incomplete.
  ['red at alpha 0 from the page in a form without Resources, drawn from a form whose own alpha is 1', false, true, true, true],
  // Ghostscript drops a graphics state with an entry it refuses; the walk is incomplete.
  ['red at alpha 0 beside an OP of 1', false, true, false, false],
  // Poppler paints black from index -1.5 down; the walk leaves the colour unresolved.
  ['an Indexed index of -2 into a white entry', false, false, false, true],
  // Ghostscript and Poppler skip the clipping to the Domain, compare an integer with a real in single precision and reduce sin differently, and Poppler scales a stitching Domain otherwise; MuPDF draws no ink for a spot at tint 0. The walk gives none of these a colour.
  ['a spot at tint 0 below the Domain of a calculator transform that branches on it', false, true, false, true],
  ['a spot at tint 0 whose calculator transform compares an integer with a real', false, true, false, false],
  ['a spot at tint 0 whose calculator transform takes the sine of 2^70', false, true, false, true],
  ['a spot at tint 0 through a stitching function that scales its Domain [-49 0]', false, false, false, true],
  // Ghostscript and MuPDF read 0.49999999 as 0.5 and select entry 1; the walk is incomplete.
  ['an Indexed index of 0.49999999 into a white entry', false, true, true, false],
  // Ghostscript and MuPDF read a number into 256 characters and cut a longer one; the walk is incomplete for a number of more than 32.
  ['white written in 256 characters with leading zeros', false, true, true, false],
  ['white written in 32 characters', true, false, false, false],
  ['white written with a plus sign and zeros before its digit', true, false, false, false],
  // 8.9.7 does not say how the end of inline image data is found; all three renderers end it at an EI no white space precedes, and paint the black the walk reads as image data.
  ['white, then an inline image mask whose data no white space parts from EI, then black', false, true, true, true],
  // 8.9.7 does not say how the end of inline image data is found. All three read unfiltered data by its length; Ghostscript runs what follows that length before EI as operators, and MuPDF and Poppler skip to the next EI. The walk is incomplete for data of another length.
  ['a white image mask whose data of the length its parameters give holds EI and operators that fill black', true, false, false, false],
  ['a white image mask whose data runs past that length into operators that fill black', false, true, false, false],
  ['black, then a white image mask whose data is short of that length before white, then a fill', false, false, true, true],
  // Ghostscript runs what follows a filter's end of data before EI; the walk is incomplete.
  ['a white image mask with operators that fill black between the end of its ASCII85Decode data and EI', false, true, false, false],
  ['a white image mask with operators that fill black between the end of its ASCIIHexDecode data and EI', false, true, false, false],
  ['a white image mask with operators that fill black between the end of its RunLengthDecode data and EI', false, true, false, false],
  ['a white image mask with operators that fill black between the end of its FlateDecode data and EI', false, true, false, false],
  ['a white image mask with operators that fill black between the end of its LZWDecode data and EI', false, true, false, false],
  ['an image off the page with operators that fill black between the EOI of its DCTDecode data and EI', false, true, false, false],
  ['a white image mask with operators that fill black between the EOFB of its CCITTFaxDecode data and EI', false, true, false, false],
  ['a white image mask with operators that fill black between the RTC of its group 3 CCITTFaxDecode data and EI', false, true, false, false],
  ['a white image mask with operators that fill black after the rows of its CCITTFaxDecode data without EndOfBlock', false, true, false, false],
  // MuPDF and Poppler stop decoding once they have the samples the image needs and skip to the next EI; the walk is incomplete for data that decodes to more and holds an E followed by I.
  ['a white image mask whose FlateDecode data holds EI and operators that fill black in a block past its samples', false, false, false, true],
  ['a white image mask whose ASCII85Decode text holds EI and operators that fill black past its samples', false, false, true, true],
  // Without an E followed by I in the data, all three draw more samples than the image needs alike.
  ['a white image mask whose ASCII85Decode data decodes to more samples than it needs', true, false, false, false],
  // Ghostscript looks for object 9 in the body of the file and draws it, where MuPDF, Poppler and this read null; the walk is incomplete.
  ['white, then a content stream of black that the cross-reference data has no entry for', false, true, false, false],
  // MuPDF reads the integer on into object 31 as the start of a reference, fails, and draws the red opaque; the walk is incomplete.
  ['red at an alpha of an integer object 0 without endobj', false, false, true, false],
  // MuPDF rounds a width of 8.5 up, and the others cut it; Poppler ends the data at the first EI without BitsPerComponent or ColorSpace, MuPDF reads it by a length where the others end it there for 0 bits, a Pattern space, an ImageMask of 1 or a filter none implements. The walk is incomplete for each.
  ['a white image mask of width 8.5 whose data holds EI and operators that fill black after 8 columns', false, true, false, true],
  ['an image off the page without BitsPerComponent whose data holds EI and operators that fill black', false, false, false, true],
  ['an image off the page of 0 bits a sample whose data holds EI and operators that fill black', false, true, false, true],
  // ISO 32000-1:2008, 8.9.5.1 and Table 89 require an integer from the allowed sample depths.
  // Poppler ends the data at the first EI for 8.0, Ghostscript does so for 3, and MuPDF refuses the page for 3.
  ['an image off the page with BitsPerComponent written as 8.0 whose data holds EI and operators that fill black', false, false, false, true],
  ['an image off the page of 3 bits a sample whose data holds EI and operators that fill black', false, true, 'refused', false],
  ['an image off the page without ColorSpace whose data holds EI and operators that fill black', false, false, false, true],
  ['an image off the page in a Pattern space whose data holds EI and operators that fill black', false, true, false, true],
  ['an image off the page whose ImageMask is 1 whose data holds EI and operators that fill black', false, true, false, true],
  ['an image off the page with a filter no renderer implements whose data holds EI and operators that fill black', false, true, false, true],
  // The renderers draw these white; Ghostscript reads a null Resources entry as resources of the page's own, where inherited ones would apply.
  ['white on a page whose Resources entry is null', false, false, false, false],
  // Ghostscript and Poppler end a name at a null byte; the walk is incomplete.
  ['white in a colour space whose name ends in a null byte and another, beside a black spot of the name before the byte', false, true, false, true],
  // 7.3.4.2 reads a carriage return and line feed in a literal string as one byte; MuPDF and Poppler read two, and the walk is incomplete.
  ['an Indexed entry of white after a carriage return and a line feed in its lookup string', false, false, true, true],
  // 8.6.6.3: the lookup holds an entry for each index to hival; Poppler refuses a shorter one, and the walk leaves the colour unresolved.
  ['an Indexed entry of white in a lookup shorter than its hival', false, false, false, true],
  // Ghostscript fails to read an object with a number of 256 characters, and paints the spot black; the walk is incomplete.
  ['a spot at tint 0 whose colour space object writes white in 256 characters', false, true, false, false],
  // Ghostscript fails to read a calculator program with an integer of 17 characters, or with a form feed between words; the walk leaves the colour unresolved.
  ['a spot at tint 0 whose calculator transform writes white in 17 characters', false, true, false, false],
  ['a spot at tint 0 whose calculator transform writes white in 16 characters', true, false, false, false],
  ['a spot at tint 0 whose calculator transform separates words by a form feed', false, true, false, false],
  // Table 39 makes Size and BitsPerSample integers; Ghostscript and Poppler refuse a real Size, and Poppler a real BitsPerSample.
  ['a spot at tint 0 whose sampled transform writes its Size as a real', false, true, false, true],
  ['a spot at tint 0 whose sampled transform writes its BitsPerSample as a real', false, false, false, true],
  // 7.10.4: Ghostscript and Poppler refuse a stitching function for a subfunction of other counts, and Ghostscript for one whose Domain does not hold its subdomain, whichever subfunction the tint selects.
  ['a spot at tint 0 through a stitching function whose other subfunction gives two outputs', false, true, false, true],
  ['a spot at tint 0 through a stitching function whose other subfunction takes two inputs', false, true, false, true],
  ['a spot at tint 0 through a stitching function whose other subfunction has the Domain [0.6 1]', false, true, false, false],
  ['a spot at tint 0 through a stitching function whose other subfunction has the Domain [0.5 1]', true, false, false, false],
];

// The gray a binary PPM image of 8-bit samples has at its centre.
const centreGray = (bytes: Uint8Array): number => {
  const header = /^P6\s+(?:#[^\n]*\n\s*)*(\d+)\s+(\d+)\s+255\s/u.exec(new TextDecoder('latin1').decode(bytes.subarray(0, 256)));
  if (header === null) {
    throw new Error('invalid PPM output');
  }
  const width = Number(header[1]);
  const height = Number(header[2]);
  return bytes[header[0].length + (Math.floor(height / 2) * width + Math.floor(width / 2)) * 3] ?? -1;
};

// Multiplications by powers of ten of at most 10^7 that scale a number by 10^places.
const scaled = (places: number): string => {
  const factors: Array<string> = [];
  for (let left = places; left > 0; left -= 7) {
    factors.push(`1${'0'.repeat(Math.min(left, 7))} mul`);
  }
  return factors.join(' ');
};

// Type 4 programs that push one number written in 1 to 40 characters and scale it to the gray 0.5: an integer 1 after zeros, the real 1. after zeros, and a real with one digit, at the last of its places.
const NUMBER_FORMS: ReadonlyArray<readonly [string, (characters: number) => string | undefined]> = [
  ['integer', characters => `{ pop ${'0'.repeat(characters - 1)}1 0.5 mul }`],
  ['real', characters => (characters < 2 ? undefined : `{ pop ${'0'.repeat(characters - 2)}1. 0.5 mul }`)],
  ['tiny real', characters => (characters < 3 ? undefined : `{ pop 0.${'0'.repeat(characters - 3)}1 ${scaled(characters - 2)} 0.5 mul }`)],
];

// A spot at tint 1 over the whole page, whose alternate gray the program gives.
const programPage = (program: string): Uint8Array =>
  textPdfBytes({
    pages: [{ content: '/S cs 1 sc 0 0 600 800 re f', resources: '/ColorSpace<</S[/Separation/Spot/DeviceGray 30 0 R]>>' }],
    objects: [{ number: 30, body: streamBody('/FunctionType 4/Domain[0 1]/Range[0 1]', program) }],
  });

// Whether the walk gives the alternate colour of the one paint of a page.
const alternateKnown = (bytes: Uint8Array): boolean => {
  let known = false;
  walkPaints(loadDocument(bytes), 0, paint => {
    known = paint.mark === 'colour' && paint.colour.alternate !== undefined;
    return undefined;
  });
  return known;
};

// Whether the walk of the first page of a file is complete.
const walkComplete = (file: Uint8Array): boolean => walkPaints(loadDocument(file), 0, () => undefined).complete;

// The numbers from `from` to `to`.
const range = (from: number, to: number): Array<number> => Array.from({ length: to - from + 1 }, (_, index) => from + index);

// Pages for Ghostscript's pdfwrite to write again: white, white text, an image, and a spot at tint 0 whose alternate is white.
const SOURCES: ReadonlyArray<readonly [string, Uint8Array]> = [
  ['white', textPdfBytes({ pages: [{ content: `1 g ${AREA} f` }] })],
  [
    'white text',
    textPdfBytes({
      pages: [{ content: '1 g BT /F1 20 Tf 20 40 Td (AB) Tj ET', resources: '/Font<</F1<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>>>' }],
    }),
  ],
  [
    'an image',
    textPdfBytes({
      pages: [{ content: 'q 60 0 0 60 20 20 cm /Im Do Q', resources: '/XObject<</Im 30 0 R>>' }],
      objects: [{ number: 30, body: streamBody('/Type/XObject/Subtype/Image/Width 1/Height 1/ColorSpace/DeviceGray/BitsPerComponent 8', 'ÿ') }],
    }),
  ],
  [
    'a spot',
    textPdfBytes({
      pages: [{ content: `/S cs 0 sc ${AREA} f`, resources: `/ColorSpace<</S[/Separation/Spot/DeviceCMYK ${TINT('0 0 0 0', '1 0 0 0')}]>>` }],
    }),
  ],
];

describe('the numbers of a type 4 program against Ghostscript, MuPDF and Poppler', () => {
  it('gives a colour through a number of 1 to 40 characters only where every renderer reads the number as its value', { timeout: 600_000 }, async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'pdfwright-numbers-'));
    try {
      const rows: Array<readonly [string, number, boolean, ReadonlyArray<boolean>]> = [];
      for (const [form, program] of NUMBER_FORMS) {
        for (const characters of range(1, 40)) {
          const written = program(characters);
          if (written === undefined) {
            continue;
          }
          const bytes = programPage(written);
          const file = path.join(directory, `${form.replace(' ', '-')}-${String(characters)}.pdf`);
          await writeFile(file, bytes);
          const grays: Array<boolean> = [];
          for (const renderer of RENDERERS) {
            // The gray 0.5 is 127 or 128 of 255.
            grays.push(Math.abs(centreGray(await render(renderer, file)) - 127.5) <= 2);
          }
          rows.push([form, characters, alternateKnown(bytes), grays]);
        }
      }
      const charactersWhere = (form: string, test: (row: (typeof rows)[number]) => boolean): Array<number> =>
        rows.flatMap(row => (row[0] === form && test(row) ? [row[1]] : []));
      // Ghostscript 10.05.1 reads the first 16 characters of a number: it fails on an integer of 17, on a real whose period is its eighteenth character, and reads a digit past the sixteenth character as absent. MuPDF 1.25.1 and Poppler 25.03 read every one of these numbers as its value.
      expect(NUMBER_FORMS.map(([form]) => [form, charactersWhere(form, row => row[3][0] === true), charactersWhere(form, row => row[2])])).toStrictEqual([
        ['integer', range(1, 16), range(1, 16)],
        ['real', range(2, 17), range(2, 17)],
        ['tiny real', range(3, 16), range(3, 16)],
      ]);
      expect(rows.filter(row => row[3][1] !== true || row[3][2] !== true)).toStrictEqual([]);
      // The claim itself: no number gives a colour that a renderer reads otherwise.
      expect(rows.filter(row => row[2] && row[3].includes(false))).toStrictEqual([]);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});

describe('the walk of pages that Ghostscript writes', () => {
  // pdfwrite holds the Length of every stream in an object stream, which 7.5.7 forbids only for the Length of an object stream.
  it('is complete for a page pdfwrite wrote, as for the page it was written from', { timeout: 300_000 }, async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'pdfwright-pdfwrite-'));
    try {
      const table: Array<readonly [string, boolean, boolean, boolean]> = [];
      for (const [name, bytes] of SOURCES) {
        const source = path.join(directory, 'source.pdf');
        const written = path.join(directory, 'written.pdf');
        await writeFile(source, bytes);
        await runChecked('gs', ['-q', '-dNOPAUSE', '-dBATCH', '-dSAFER', '-sDEVICE=pdfwrite', `-sOutputFile=${written}`, source]);
        const output = new Uint8Array(await readFile(written));
        table.push([name, walkComplete(bytes), walkComplete(output), new TextDecoder('latin1').decode(output).includes('/ObjStm')]);
      }
      expect(table).toStrictEqual([
        ['white', true, true, true],
        ['white text', true, true, true],
        ['an image', true, true, true],
        ['a spot', true, true, true],
      ]);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});

describe('the paint check against Ghostscript, MuPDF and Poppler', () => {
  it('accepts no page a renderer inks, apart from the recorded differences of each renderer', { timeout: 300_000 }, async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'pdfwright-paints-'));
    try {
      const table = await Promise.all(
        CASES.map(async (testCase, index) => {
          const bytes = testCase.bytes?.() ?? textPdfBytes({ pages: [testCase.page ?? {}], objects: testCase.objects ?? [], catalog: testCase.catalog ?? '' });
          const file = path.join(directory, `${String(index)}.pdf`);
          await writeFile(file, bytes);
          const rendered = await Promise.all(RENDERERS.map(renderer => renderPaint(renderer, file, testCase)));
          return [testCase.name, paintsOnlyWhite(bytes, 0), ...rendered] as const;
        }),
      );
      expect(table).toStrictEqual(EXPECTED);
      // A page the check accepts renders white except for the annotation MuPDF and Poppler draw for display.
      expect(
        table.filter(([name, white, ...inks]) => white && inks.some(ink => ink !== false) && name !== 'a red appearance of an annotation that does not print'),
      ).toStrictEqual([]);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});
