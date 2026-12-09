import type { LoadedDocument } from '../../document/loadDocument.ts';
import type { TestObject } from '../../testing/pdfBuilder.ts';

import { describe, expect, it } from 'vitest';

import { createBudget } from '../../document/budget.ts';
import { loadDocument } from '../../document/loadDocument.ts';
import { latin1Text, streamBody } from '../../testing/pdfBuilder.ts';
import { syntheticCffTable } from '../../testing/syntheticCff.ts';
import { syntheticTrueType } from '../../testing/syntheticTrueType.ts';
import { textPdfBytes } from '../../testing/textPdf.ts';
import { renderPage } from '../renderPage.ts';

const PPI_72 = { kind: 'resolution', pixelsPerInch: 72 } as const;

// A TrueType program whose glyph for A is a rectangle of 4 points, with a table of `padding` zeros no reader looks at.
const program = (padding: number): Uint8Array =>
  syntheticTrueType({
    name: 'Refresh',
    glyphs: [{ advance: 500 }, { advance: 500, box: [0, 0, 500, 700] }],
    characters: [[0x41, 1]],
    extraTables: padding === 0 ? [] : [['zzzz', Array.from({ length: padding }, () => 0)]],
  });

// An embedded TrueType font, object 10, with its descriptor 11 and the program as FontFile2 in stream 12, and a font, object 20, with no program, for which fontProvider is asked.
const objects = (data: Uint8Array): ReadonlyArray<TestObject> => [
  {
    number: 10,
    body: '<</Type/Font/Subtype/TrueType/BaseFont/Refresh/Encoding/WinAnsiEncoding/FirstChar 65/LastChar 65/Widths[500]/FontDescriptor 11 0 R>>',
  },
  { number: 11, body: '<</Type/FontDescriptor/FontName/Refresh/Flags 32/Ascent 800/Descent -200/FontFile2 12 0 R>>' },
  { number: 12, body: streamBody('', latin1Text(data)) },
  { number: 20, body: '<</Type/Font/Subtype/TrueType/BaseFont/Missing/Encoding/WinAnsiEncoding/FirstChar 65/LastChar 65/Widths[500]>>' },
];

// A in the embedded font, A in the font fontProvider is asked for, then A in the embedded font twice.
const page = (data: Uint8Array): LoadedDocument =>
  loadDocument(
    textPdfBytes({
      pages: [
        {
          content: '0 0 1 rg BT 1 1 Td /F1 10 Tf (A) Tj /F2 10 Tf (A) Tj /F1 10 Tf (A) Tj (A) Tj ET',
          resources: '/Font<</F1 10 0 R/F2 20 0 R>>',
          entries: '/CropBox[0 0 22 12]',
        },
      ],
      objects: objects(data),
    }),
  );

// The processed bytes renderPage charges for the page, whose provider sets font 20 to itself when `edits` is set, which changes the document's object revision after the first two strings are shown.
const spent = (data: Uint8Array, edits: boolean): number => {
  const document = page(data);
  const budget = createBudget([document]);
  let asked = 0;
  budget.run(() => {
    const drawn = renderPage(document, 0, {
      size: PPI_72,
      fontProvider: () => {
        asked++;
        if (edits) {
          const font = { kind: 'reference', objectNumber: 20, generation: 0 } as const;
          document.set(font, document.get(font));
        }
        return undefined;
      },
    });
    expect(drawn.warnings.map(({ kind }) => kind)).toStrictEqual(['font-not-drawn']);
  });
  expect(asked).toBe(1);
  return budget.processedBytes.spent;
};

describe('a font read before the object revision changed', () => {
  it('has its program and glyph outline read again, charged again, once the revision has changed, and not for a later string shown under the same revision', () => {
    const data = program(0);
    // Without the edit the embedded font's program and its glyph's 4 points are read once for its three strings. With it, the first string after the change reads both again, and the second string takes them from what that read kept.
    expect(spent(data, false)).toBe(8899);
    expect(spent(data, true)).toBe(9868);
    // The program's 1,000 padding bytes and 16-byte table record are charged once more with the edit, as the data is read once more.
    const long = program(1000);
    expect(spent(long, true) - spent(data, true)).toBe(spent(long, false) - spent(data, false) + (long.length - data.length));
  });
});

// A simple TrueType font whose descriptor embeds stream `stream` as FontFile2.
const boxFont = (stream: number): string =>
  `<</Type/Font/Subtype/TrueType/BaseFont/Boxes/Encoding/WinAnsiEncoding/FirstChar 65/LastChar 65/Widths[500]/FontDescriptor<</Flags 32/FontFile2 ${String(stream)} 0 R>>>>`;
// A program whose glyph for A is a box 500 units wide and `height` units tall.
const boxProgram = (height: number): string =>
  streamBody(
    '',
    latin1Text(syntheticTrueType({ name: 'Boxes', glyphs: [{ advance: 500 }, { advance: 500, box: [0, 0, 500, height] }], characters: [[0x41, 1]] })),
  );
// A Helvetica font that counts more than a third of the content interpreter's font cache, so that three of them drop every other font.
const padFont = (number: number): TestObject => ({ number, body: `<</Type/Font/Subtype/Type1/BaseFont/Helvetica/Pad[${'0 '.repeat(90_000)}]>>` });

// The value of the pixel at (42, 14), inside the glyph of A shown last at x = 40 when it is drawn from the 700-unit box only, on a page that shows A in font 10, whose program draws a box 700 units tall, then A in font 11, for which fontProvider is asked and sets font 10 to font 12, whose program draws it 300 units tall, then drops font 10 with three large fonts and shows A in font 10 again.
// `variant` says how the model read before the edit draws once more after the edit and before the last A: through a selection of font 10 (plain), or through the graphics state that a Q restores (saved); `drawnAgain` whether it does.
const lastGlyph = (variant: 'plain' | 'saved', drawnAgain: boolean): number | undefined => {
  const middle =
    variant === 'plain'
      ? ` /M 10 Tf 1 0 0 1 20 10 Tm (A) Tj ${drawnAgain ? '/A 10 Tf 1 0 0 1 30 10 Tm (A) Tj' : ''}`
      : ` ET q BT /M 10 Tf 1 0 0 1 20 10 Tm (A) Tj ET Q BT ${drawnAgain ? '1 0 0 1 30 10 Tm (A) Tj' : ''}`;
  const document = loadDocument(
    textPdfBytes({
      pages: [
        {
          resources: '/Font<</A 10 0 R/M 11 0 R/P 20 0 R/U 21 0 R/V 22 0 R>>',
          content: `BT /A 10 Tf 1 0 0 1 10 10 Tm (A) Tj${middle} /P 10 Tf /U 10 Tf /V 10 Tf /A 10 Tf 1 0 0 1 40 10 Tm (A) Tj ET`,
          mediaBox: '0 0 60 30',
        },
      ],
      objects: [
        { number: 10, body: boxFont(13) },
        { number: 11, body: '<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>' },
        { number: 12, body: boxFont(14) },
        { number: 13, body: boxProgram(700) },
        { number: 14, body: boxProgram(300) },
        padFont(20),
        padFont(21),
        padFont(22),
      ],
    }),
  );
  const font = { kind: 'reference', objectNumber: 10, generation: 0 } as const;
  const bitmap = renderPage(document, 0, {
    size: PPI_72,
    fontProvider: () => {
      document.set(font, document.get({ kind: 'reference', objectNumber: 12, generation: 0 }));
      return undefined;
    },
  });
  return bitmap.rgba[(14 * bitmap.width + 42) * 4];
};

describe('a font whose objects an edit changed during the call', () => {
  it('is drawn from its edited program after it is read again, whether or not the model read before the edit was drawn after the edit', () => {
    expect([lastGlyph('plain', false), lastGlyph('plain', true), lastGlyph('saved', false), lastGlyph('saved', true)]).toStrictEqual([255, 255, 255, 255]);
  });
});

// A direct Type 3 font whose glyph a draws in font C, which its resources hold directly, a Type 0 font whose CID 1 advances `width` units.
const nestingType3 = (width: number): string =>
  `<</Type/Font/Subtype/Type3/FontBBox[0 0 1000 1000]/FontMatrix[0.001 0 0 0.001 0 0]/CharProcs<</a 40 0 R>>/Encoding<</Differences[97/a]>>/FirstChar 97/LastChar 97/Widths[1000]/Resources<</Font<</C<</Type/Font/Subtype/Type0/BaseFont/C/Encoding/Identity-H/DescendantFonts[<</Type/Font/Subtype/CIDFontType0/BaseFont/C/CIDSystemInfo<</Registry(Adobe)/Ordering(Identity)/Supplement 0>>/W[1[${String(width)}]]>>]>>>>>>>>`;

// The green value of pixel (47, 10), which the first of the two grey boxes the Type 3 glyph a draws at x = 40 covers, at 204, when its Type 0 font C advances 900 units, and leaves white when it advances 200. Font C, with no program, is held directly by the resources of the direct Type 3 font that the indirect ExtGState Font array 33 holds; the page shows a at x = 10, selects three fonts that drop both fonts from the font cache, and shows a at x = 40. fontProvider, asked for C at its first glyph, sets object `edited` to object 34, an array whose Type 3 font holds C with a width of 200.
const nestedBoxPixel = (edited: number): number | undefined => {
  const pads = [20, 21, 22];
  const document = loadDocument(
    textPdfBytes({
      pages: [
        {
          resources: `/ExtGState<</G 30 0 R>>/Font<<${pads.map(number => `/P${String(number)} ${String(number)} 0 R`).join('')}>>`,
          content: `1 0 0 rg BT /G gs 1 0 0 1 10 5 Tm (a) Tj ET BT ${pads.map(number => `/P${String(number)} 1 Tf`).join(' ')} ET BT /G gs 1 0 0 1 40 5 Tm (a) Tj ET`,
          mediaBox: '0 0 80 20',
        },
      ],
      objects: [
        { number: 30, body: '<</Font 33 0 R>>' },
        { number: 33, body: `[${nestingType3(900)} 12]` },
        { number: 34, body: `[${nestingType3(200)} 12]` },
        { number: 35, body: '1' },
        { number: 40, body: streamBody('', '1000 0 d0 BT /C 1000 Tf <00010001> Tj ET') },
        ...pads.map(number => ({ number, body: `<</Type/Font/Subtype/Type1/BaseFont/Helvetica/Pad[${'0 '.repeat(90_000)}]>>` })),
      ],
    }),
  );
  const bitmap = renderPage(document, 0, {
    size: PPI_72,
    fontProvider: () => {
      document.set({ kind: 'reference', objectNumber: edited, generation: 0 }, document.get({ kind: 'reference', objectNumber: 34, generation: 0 }));
      return undefined;
    },
  });
  return bitmap.rgba[(10 * bitmap.width + 47) * 4 + 1];
};

describe('a font held by a direct Type 3 font in an indirect ExtGState Font array', () => {
  it('is read again with its edited widths after an edit of the array, and not after an edit of another object', () => {
    expect([nestedBoxPixel(33), nestedBoxPixel(35)]).toStrictEqual([255, 204]);
  });
});

// The red value of pixels (12, 14) and (42, 14), 0 where the blue fill shows through the clip and 255 where it does not, on a page that clips, in render mode 7, to the glyph A of font 10 at x = 10, whose program draws it 700 units tall, then shows A in font 11 in render mode 0, for which fontProvider is asked and sets font 10 to font 12, whose program draws A 300 units tall, selects three large fonts that drop font 10, clips to A of font 10 again at x = 40 in the same text object, and fills the page in blue through the clip: (42, 14), 6 points above the baseline, is inside the 700-unit box only.
const clippedAfterEdit = (): [number | undefined, number | undefined] => {
  const document = loadDocument(
    textPdfBytes({
      pages: [
        {
          resources: '/Font<</A 10 0 R/M 11 0 R/P 20 0 R/U 21 0 R/V 22 0 R>>',
          content:
            'BT 7 Tr /A 10 Tf 1 0 0 1 10 10 Tm (A) Tj 0 Tr /M 10 Tf 1 0 0 1 20 20 Tm (A) Tj 7 Tr /P 10 Tf /U 10 Tf /V 10 Tf /A 10 Tf 1 0 0 1 40 10 Tm (A) Tj ET 0 0 1 rg 0 0 60 30 re f',
          mediaBox: '0 0 60 30',
        },
      ],
      objects: [
        { number: 10, body: boxFont(13) },
        { number: 11, body: '<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>' },
        { number: 12, body: boxFont(14) },
        { number: 13, body: boxProgram(700) },
        { number: 14, body: boxProgram(300) },
        padFont(20),
        padFont(21),
        padFont(22),
      ],
    }),
  );
  const bitmap = renderPage(document, 0, {
    size: PPI_72,
    fontProvider: () => {
      document.set({ kind: 'reference', objectNumber: 10, generation: 0 }, document.get({ kind: 'reference', objectNumber: 12, generation: 0 }));
      return undefined;
    },
  });
  return [bitmap.rgba[(14 * bitmap.width + 12) * 4], bitmap.rgba[(14 * bitmap.width + 42) * 4]];
};

describe('a text clip whose glyphs come from a font before and after an edit of its objects', () => {
  it('clips to each glyph with the outline of the program its font read', () => {
    expect(clippedAfterEdit()).toStrictEqual([0, 255]);
  });
});

// A simple Type1C font whose descriptor, written in it, embeds stream 15, a program whose glyph named A is a box 700 units tall and whose glyph named B one 300 units tall, its built-in encoding giving them codes 0x58 and 0x59; its Encoding dictionary, written in the font, names code 65 `name` through its Differences array.
const namedFont = (name: string): string =>
  `<</Type/Font/Subtype/Type1/BaseFont/Boxes/Encoding<</Differences[65/${name}]>>/FirstChar 65/LastChar 65/Widths[500]/FontDescriptor<</Flags 32/FontFile3 15 0 R>>>>`;

// The red value of pixels (12, 14) and (42, 14), 0 where a glyph covers them, on a page that shows A in font 10, which names the glyph A for it, at x = 10, then A in font 11, for which fontProvider is asked and sets font 10 to font 12, which names the glyph B for it, then drops font 10 with three large fonts and shows A in font 10 again at x = 40: (12, 14) and (42, 14), 6 points above the baseline, are inside the glyph A only.
const namedAfterEdit = (): [number | undefined, number | undefined] => {
  const cff = syntheticCffTable({
    name: 'Boxes',
    characters: [],
    glyphs: [{ advance: 500 }, { advance: 500, box: [0, 0, 500, 700], sid: 34 }, { advance: 500, box: [0, 0, 500, 300], sid: 35 }],
    keying: { kind: 'name', encoding: [0x58, 0x59] },
  }).bytes;
  const document = loadDocument(
    textPdfBytes({
      pages: [
        {
          resources: '/Font<</A 10 0 R/M 11 0 R/P 20 0 R/U 21 0 R/V 22 0 R>>',
          content: 'BT /A 10 Tf 1 0 0 1 10 10 Tm (A) Tj /M 10 Tf 1 0 0 1 20 10 Tm (A) Tj /P 10 Tf /U 10 Tf /V 10 Tf /A 10 Tf 1 0 0 1 40 10 Tm (A) Tj ET',
          mediaBox: '0 0 60 30',
        },
      ],
      objects: [
        { number: 10, body: namedFont('A') },
        { number: 11, body: '<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>' },
        { number: 12, body: namedFont('B') },
        { number: 15, body: streamBody('/Subtype/Type1C', latin1Text(cff)) },
        padFont(20),
        padFont(21),
        padFont(22),
      ],
    }),
  );
  const bitmap = renderPage(document, 0, {
    size: PPI_72,
    fontProvider: () => {
      document.set({ kind: 'reference', objectNumber: 10, generation: 0 }, document.get({ kind: 'reference', objectNumber: 12, generation: 0 }));
      return undefined;
    },
  });
  return [bitmap.rgba[(14 * bitmap.width + 12) * 4], bitmap.rgba[(14 * bitmap.width + 42) * 4]];
};

describe('a font whose Encoding dictionary, written in it, an edit changed during the call', () => {
  it('is drawn with the glyph its edited Differences name after it is read again', () => {
    expect(namedAfterEdit()).toStrictEqual([0, 255]);
  });
});
