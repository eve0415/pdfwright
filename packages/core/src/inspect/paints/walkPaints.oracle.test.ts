import type { TestObject } from '../../testing/pdfBuilder.ts';
import type { TestPage } from '../../testing/textPdf.ts';

import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { runChecked } from '../../../../../scripts/readerOracle.ts';
import { cmyk } from '../../document/color.ts';
import { createDocument } from '../../document/pdfDocument.ts';
import { rect } from '../../document/rect.ts';
import { embedFont } from '../../font/embed/embedFont.ts';
import { parseTrueTypeFont } from '../../font/fontFile/parseTrueTypeFont.ts';
import { pt } from '../../length/length.ts';
import { streamBody } from '../../testing/pdfBuilder.ts';
import { syntheticTrueType } from '../../testing/syntheticTrueType.ts';
import { textPdfBytes } from '../../testing/textPdf.ts';

import { paintsOnlyWhite } from './paintsOnlyWhiteExample.ts';

// Pages of 100 by 100 points, each painting one case over the middle of the page. The README's check says whether a page paints only white; each renderer, whether it leaves every pixel white.

const AREA = '20 20 60 60 re';
const TINT = (zero: string, one: string): string => `<</FunctionType 2/Domain[0 1]/C0[${zero}]/C1[${one}]/N 1>>`;
const INVERT = TINT('1', '0');

interface Case {
  readonly name: string;
  readonly page?: TestPage;
  readonly objects?: ReadonlyArray<TestObject>;
  readonly catalog?: string;
  readonly bytes?: () => Uint8Array;
}

const OFF = { catalog: '/OCProperties<</OCGs[10 0 R]/D<</OFF[10 0 R]>>>>', objects: [{ number: 10, body: '<</Type/OCG/Name(Off)>>' }] };

const type3 = (procedure: string): ReadonlyArray<TestObject> => [
  {
    number: 20,
    body: '<</Type/Font/Subtype/Type3/FontBBox[0 0 1000 1000]/FontMatrix[0.001 0 0 0.001 0 0]/CharProcs<</a 21 0 R>>/Encoding<</Differences[97/a]>>/FirstChar 97/LastChar 97/Widths[1000]/Resources<<>>>>',
  },
  { number: 21, body: streamBody('', procedure) },
];

const font = parseTrueTypeFont(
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

// Each case as the check reads it and as each renderer inks it, Ghostscript 10.05.1 printing, MuPDF 1.25.1 and Poppler 25.03.
// The check accepts no page a renderer inks. It rejects some that every renderer leaves white, where the walk cannot know the colour, or where a later paint or nothing at all cancels the ink: these are the cost of its unknowns.
const EXPECTED: ReadonlyArray<readonly [string, boolean, boolean, boolean, boolean]> = [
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
];

describe('the paint check against Ghostscript, MuPDF and Poppler', () => {
  it('accepts no page a renderer inks, apart from the recorded differences of each renderer', { timeout: 300_000 }, async () => {
    const directory = await mkdtemp(path.join(tmpdir(), 'pdfwright-paints-'));
    try {
      const table = await Promise.all(
        CASES.map(async (testCase, index) => {
          const bytes = testCase.bytes?.() ?? textPdfBytes({ pages: [testCase.page ?? {}], objects: testCase.objects ?? [], catalog: testCase.catalog ?? '' });
          const file = path.join(directory, `${String(index)}.pdf`);
          await writeFile(file, bytes);
          const rendered = await Promise.all(RENDERERS.map(async renderer => inked(await render(renderer, file))));
          return [testCase.name, paintsOnlyWhite(bytes, 0), ...rendered] as const;
        }),
      );
      expect(table).toStrictEqual(EXPECTED);
      // The claim itself: no page the check accepts is inked by a renderer, other than the annotation MuPDF and Poppler draw for display.
      expect(
        table.filter(([name, white, ...inks]) => white && inks.some(Boolean) && name !== 'a red appearance of an annotation that does not print'),
      ).toStrictEqual([]);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });
});
