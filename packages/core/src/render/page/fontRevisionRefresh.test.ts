import type { LoadedDocument } from '../../document/loadDocument.ts';
import type { MissingFont } from '../../font/glyph/fontProvider.ts';
import type { TestObject } from '../../testing/pdfBuilder.ts';

import { describe, expect, it } from 'vitest';

import { createBudget } from '../../document/budget.ts';
import { loadDocument } from '../../document/loadDocument.ts';
import { ResourceLimitError } from '../../error/resourceLimitError.ts';
import { PdfDictionaryEntries, pdfDictionary, pdfInteger, pdfName, pdfReference } from '../../object/pdfObject.ts';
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
    expect(spent(data, false)).toBe(9249);
    expect(spent(data, true)).toBe(10_219);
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

// A direct Type 3 font whose glyph a draws in font C, which its resources hold directly, a Type 0 font whose CID 1 advances `width` units, selected by Tf, or by gs through an ExtGState whose Font array its resources hold directly.
const nestingType3 = (width: number, select: 'tf' | 'gs'): string => {
  const font = `<</Type/Font/Subtype/Type0/BaseFont/C/Encoding/Identity-H/DescendantFonts[<</Type/Font/Subtype/CIDFontType0/BaseFont/C/CIDSystemInfo<</Registry(Adobe)/Ordering(Identity)/Supplement 0>>/W[1[${String(width)}]]>>]>>`;
  const resources = select === 'tf' ? `/Font<</C ${font}>>` : `/ExtGState<</H<</Font[${font} 1000]>>>>`;
  return `<</Type/Font/Subtype/Type3/FontBBox[0 0 1000 1000]/FontMatrix[0.001 0 0 0.001 0 0]/CharProcs<</a 40 0 R>>/Encoding<</Differences[97/a]>>/FirstChar 97/LastChar 97/Widths[1000]/Resources<<${resources}>>>>`;
};

// The green value of pixel (47, 10), which the first of the two grey boxes the Type 3 glyph a draws at x = 40 covers, at 204, when its Type 0 font C advances 900 units, and leaves white when it advances 200. Font C, with no program, is held directly by the resources of the direct Type 3 font that the indirect ExtGState Font array 33 holds, and selected as `select` says; the page shows a at x = 10, with `drop` selects three fonts that drop both fonts from the font cache, and shows a at x = 40. fontProvider, asked for C at its first glyph, sets object `edited` to object 34, an array whose Type 3 font holds C with a width of 200.
const nestedBoxPixel = (edited: number, select: 'tf' | 'gs', drop: boolean): number | undefined => {
  const pads = [20, 21, 22];
  const dropping = drop ? `BT ${pads.map(number => `/P${String(number)} 1 Tf`).join(' ')} ET ` : '';
  const document = loadDocument(
    textPdfBytes({
      pages: [
        {
          resources: `/ExtGState<</G 30 0 R>>/Font<<${pads.map(number => `/P${String(number)} ${String(number)} 0 R`).join('')}>>`,
          content: `1 0 0 rg BT /G gs 1 0 0 1 10 5 Tm (a) Tj ET ${dropping}BT /G gs 1 0 0 1 40 5 Tm (a) Tj ET`,
          mediaBox: '0 0 80 20',
        },
      ],
      objects: [
        { number: 30, body: '<</Font 33 0 R>>' },
        { number: 33, body: `[${nestingType3(900, select)} 12]` },
        { number: 34, body: `[${nestingType3(200, select)} 12]` },
        { number: 35, body: '1' },
        { number: 40, body: streamBody('', `1000 0 d0 ${select === 'tf' ? 'BT /C 1000 Tf' : '/H gs BT'} <00010001> Tj ET`) },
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
    expect([nestedBoxPixel(33, 'tf', true), nestedBoxPixel(35, 'tf', true)]).toStrictEqual([255, 204]);
  });

  it('is read again with its edited widths after an edit of the array when the Type 3 font selects it by Tf or by gs, whether or not the fonts were dropped', () => {
    expect([nestedBoxPixel(33, 'tf', false), nestedBoxPixel(33, 'gs', false), nestedBoxPixel(33, 'gs', true), nestedBoxPixel(35, 'gs', false)]).toStrictEqual([
      255, 255, 255, 204,
    ]);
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

// A simple TrueType font with no program, object 10, whose descriptor 11 gives Flags 32, with BaseFont `name` and its one width `width`.
const missingFont = (name: string, width: number): string =>
  `<</Type/Font/Subtype/TrueType/BaseFont/${name}/Encoding/WinAnsiEncoding/FirstChar 65/LastChar 65/Widths[${String(width)}]/FontDescriptor 11 0 R>>`;
const MISSING_DESCRIPTOR: TestObject = { number: 11, body: '<</Type/FontDescriptor/FontName/Foo/Flags 32/Ascent 800/Descent -200>>' };
// A program whose glyph for A is a box 500 units wide and `height` units tall.
const providedProgram = (height: number): Uint8Array =>
  syntheticTrueType({ name: 'Provided', glyphs: [{ advance: 500 }, { advance: 500, box: [0, 0, 500, height] }], characters: [[0x41, 1]] });

// The requests fontProvider is asked with, and the red values of pixels (52, 12) and (52, 16) in the blue A shown at x = 50 after a selection of font 10 that follows its edit, 0 where the glyph covers them: 1 and 5 points above the baseline, inside a 700-unit box and outside a 300-unit one.
// The page shows A, or `shown`, in font 10, `original`, by default Foo with no program, then selects font 10 again and shows it again. fontProvider gives a program drawing A 700 units tall the first time and 300 units tall after, and at its first call replaces font 10 by object 12, `edited`. Object 13 is a descriptor of Flags 4, and object 14 one of Flags 32 that embeds stream 15 as a Type 1 program (FontFile).
interface Reselected {
  readonly asked: ReadonlyArray<MissingFont>;
  readonly pixels: ReadonlyArray<number | undefined>;
}

const reselectedAfterEdit = (
  edited: string,
  original: string = missingFont('Foo', 500),
  shown = '(A)',
  change: (font: MissingFont) => void = () => undefined,
): Reselected => {
  const document = loadDocument(
    textPdfBytes({
      pages: [
        {
          resources: '/Font<</F 10 0 R>>',
          content: `0 0 1 rg BT /F 10 Tf 1 0 0 1 10 11 Tm ${shown} Tj /F 10 Tf 1 0 0 1 50 11 Tm ${shown} Tj ET`,
          mediaBox: '0 0 60 30',
        },
      ],
      objects: [
        { number: 10, body: original },
        MISSING_DESCRIPTOR,
        { number: 12, body: edited },
        { number: 13, body: '<</Type/FontDescriptor/FontName/Foo/Flags 4/Ascent 800/Descent -200>>' },
        { number: 14, body: '<</Type/FontDescriptor/FontName/Foo/Flags 32/Ascent 800/Descent -200/FontFile 15 0 R>>' },
        { number: 15, body: streamBody('/Length1 4/Length2 0/Length3 0', 'abcd') },
      ],
    }),
  );
  const asked: Array<MissingFont> = [];
  const bitmap = renderPage(document, 0, {
    size: PPI_72,
    fontProvider: font => {
      asked.push({ ...font });
      change(font);
      if (asked.length === 1) {
        document.set({ kind: 'reference', objectNumber: 10, generation: 0 }, document.get({ kind: 'reference', objectNumber: 12, generation: 0 }));
        return providedProgram(700);
      }
      return providedProgram(300);
    },
  });
  const red = (x: number, y: number): number | undefined => bitmap.rgba[((bitmap.height - 1 - y) * bitmap.width + x) * 4];
  return { asked, pixels: [red(52, 12), red(52, 16)] };
};

// A Type 0 font, Bar, with no program, whose descendant's CIDSystemInfo gives `ordering`.
const type0 = (ordering: string): string =>
  `<</Type/Font/Subtype/Type0/BaseFont/Bar/Encoding/Identity-H/DescendantFonts[<</Type/Font/Subtype/CIDFontType2/BaseFont/Bar/CIDSystemInfo<</Registry(Adobe)/Ordering(${ordering})/Supplement 0>>/DW 500>>]>>`;

const type0WithFlags = (flags: number, ordering: string): string => type0(ordering).replace('/DW 500', `/FontDescriptor<</Flags ${String(flags)}>>/DW 500`);

// What a provider that changes the request it is given does to it.
const renameRequest = (font: MissingFont): void => {
  Reflect.set(font, 'name', 'Changed');
};

const FOO: MissingFont = { name: 'Foo', subtype: 'TrueType', reason: 'not-embedded', flags: 32, ordering: undefined };

interface DrawnAfterEmbed {
  readonly asked: number;
  readonly pixels: ReadonlyArray<number | undefined>;
  readonly charged: number;
}

// The page shows A in font 10, Foo, which has no program, at x = 10 and x = 30, selecting the font again before the second when `selectAgain` is set; at its first request fontProvider gives a program drawing A 700 units tall and, when `edits` is set, sets descriptor 11 to object 12, which embeds stream 13, a program drawing A 300 units tall.
// The red values of pixels 1 and 5 points above the baseline in the A shown at x = 30, 0 where the glyph covers them: both are inside a 700-unit box, and only the first inside a 300-unit one; and the processed bytes charged.
const drawnAfterEmbed = (edits: boolean, selectAgain: boolean): DrawnAfterEmbed => {
  const embedded = syntheticTrueType({ name: 'Embedded', glyphs: [{ advance: 500 }, { advance: 500, box: [0, 0, 500, 300] }], characters: [[0x41, 1]] });
  const document = loadDocument(
    textPdfBytes({
      pages: [
        {
          resources: '/Font<</F 10 0 R>>',
          content: `0 0 1 rg BT /F 10 Tf 1 0 0 1 10 10 Tm (A) Tj ${selectAgain ? '/F 10 Tf ' : ''}1 0 0 1 30 10 Tm (A) Tj ET`,
          mediaBox: '0 0 50 30',
        },
      ],
      objects: [
        { number: 10, body: missingFont('Foo', 500) },
        MISSING_DESCRIPTOR,
        { number: 12, body: '<</Type/FontDescriptor/FontName/Foo/Flags 32/Ascent 800/Descent -200/FontFile2 13 0 R>>' },
        { number: 13, body: streamBody('', latin1Text(embedded)) },
      ],
    }),
  );
  let asked = 0;
  const budget = createBudget([document]);
  const bitmap = budget.run(() =>
    renderPage(document, 0, {
      size: PPI_72,
      fontProvider: () => {
        asked++;
        if (edits) {
          document.set(pdfReference(11, 0), document.get(pdfReference(12, 0)));
        }
        return providedProgram(700);
      },
    }),
  );
  const red = (y: number): number | undefined => bitmap.rgba[((bitmap.height - 1 - y) * bitmap.width + 32) * 4];
  return { asked, pixels: [red(11), red(15)], charged: budget.processedBytes.spent };
};

// A predefined CMap, served by name, that gives its own CIDSystemInfo, Adobe-GB1-0, and maps each two-byte code to the CID of its value.
const GB_CMAP = new TextEncoder().encode(
  [
    '/CIDInit /ProcSet findresource begin 12 dict begin begincmap',
    '/CIDSystemInfo 3 dict dup begin /Registry (Adobe) def /Ordering (GB1) def /Supplement 0 def end def',
    '/CMapName /GB-EUC-H def /CMapType 1 def',
    '1 begincodespacerange <0000> <FFFF> endcodespacerange',
    '1 begincidrange <0000> <FFFF> 0 endcidrange',
    'endcmap CMapName currentdict /CMap defineresource pop end end',
  ].join('\n'),
);

// How a descendant writes its CIDSystemInfo entry and the entry's Ordering, and the object the edit sets to `value`.
interface WrittenOrdering {
  readonly info: string;
  readonly ordering: string;
  readonly edited: number;
  readonly value: string;
}

// The Orderings fontProvider is asked with during the call that edits, and those a fresh render of the edited document asks with.
interface AskedOrderings {
  readonly asked: ReadonlyArray<string | undefined>;
  readonly fresh: ReadonlyArray<string | undefined>;
}

// The Orderings fontProvider is asked with for font 10, a Type 0 font, Bar, with no program whose Encoding is `encoding` and whose descendant's CIDSystemInfo is `info`, with object 30 holding the Ordering (GB1) and object 31 a CIDSystemInfo dictionary of Ordering `ordering`, on a page that selects the font and shows <0041> twice; at its first call the provider sets object `edited` to `value`. Then the Orderings a fresh render of the edited document asks with.
const orderingAfterEdit = (encoding: string, { info, ordering, edited, value }: WrittenOrdering): AskedOrderings => {
  const document = loadDocument(
    textPdfBytes({
      pages: [
        {
          resources: '/Font<</F 10 0 R>>',
          content: 'BT /F 10 Tf 1 0 0 1 10 11 Tm <0041> Tj /F 10 Tf 1 0 0 1 30 11 Tm <0041> Tj ET',
          mediaBox: '0 0 60 30',
        },
      ],
      objects: [
        {
          number: 10,
          body: `<</Type/Font/Subtype/Type0/BaseFont/Bar/Encoding/${encoding}/DescendantFonts[<</Type/Font/Subtype/CIDFontType2/BaseFont/Bar/CIDSystemInfo ${info}/DW 500>>]>>`,
        },
        { number: 30, body: '(GB1)' },
        { number: 31, body: `<</Registry(Adobe)/Ordering ${ordering}/Supplement 0>>` },
        { number: 32, body: value },
      ],
    }),
  );
  const cmapProvider = { cmap: (name: string): Uint8Array | undefined => (name === 'GB-EUC-H' ? GB_CMAP : undefined) };
  const asked: Array<string | undefined> = [];
  renderPage(document, 0, {
    size: PPI_72,
    cmapProvider,
    fontProvider: request => {
      asked.push(request.ordering);
      if (asked.length === 1) {
        document.set(pdfReference(edited, 0), document.get(pdfReference(32, 0)));
      }
      return undefined;
    },
  });
  const fresh: Array<string | undefined> = [];
  renderPage(document, 0, {
    size: PPI_72,
    cmapProvider,
    fontProvider: request => {
      fresh.push(request.ordering);
      return undefined;
    },
  });
  return { asked, fresh };
};

describe('what fontProvider gave for a font whose objects an edit made during the call changed', () => {
  it('draws both strings from the same answer when the provider edits the selected font descriptor', () => {
    const source = textPdfBytes({
      pages: [{ resources: '/Font<</F 10 0 R>>', content: '0 0 1 rg BT /F 10 Tf 1 0 0 1 10 11 Tm (A) Tj 1 0 0 1 50 11 Tm (A) Tj ET', mediaBox: '0 0 60 30' }],
      objects: [
        { number: 10, body: missingFont('Foo', 500) },
        MISSING_DESCRIPTOR,
        { number: 12, body: MISSING_DESCRIPTOR.body.replace('/Flags 32', '/Flags 34') },
      ],
    });
    const document = loadDocument(source);
    const asked: Array<MissingFont> = [];
    const budget = createBudget([document]);
    const edited = budget.run(() =>
      renderPage(document, 0, {
        size: PPI_72,
        fontProvider: request => {
          asked.push(request);
          if (asked.length === 1) {
            document.set(pdfReference(11, 0), document.get(pdfReference(12, 0)));
            return providedProgram(700);
          }
          return providedProgram(300);
        },
      }),
    );
    expect(budget.processedBytes.spent).toBe(7678);
    const freshRequests: Array<MissingFont> = [];
    const fresh = renderPage(document, 0, {
      size: PPI_72,
      fontProvider: request => {
        freshRequests.push(request);
        return providedProgram(700);
      },
    });
    expect({ asked, freshRequests, edited }).toStrictEqual({
      asked: [FOO],
      freshRequests: [{ ...FOO, flags: 34 }],
      edited: fresh,
    });
  });

  it('draws the selection from the program it gave after the provider gives the selected font an embedded program, until the font is selected again', () => {
    expect([drawnAfterEmbed(false, false), drawnAfterEmbed(true, false), drawnAfterEmbed(true, true)]).toStrictEqual([
      { asked: 1, pixels: [0, 0], charged: 6047 },
      { asked: 1, pixels: [0, 0], charged: 7951 },
      { asked: 1, pixels: [0, 255], charged: 17_259 },
    ]);
  });

  it('reuses earlier requests and charges each request, the first included, before calling the provider', () => {
    const source = textPdfBytes({
      pages: [{ resources: '/Font<</F 10 0 R>>', content: `BT 1 1 Td ${'/F 10 Tf (A) Tj '.repeat(5)}ET`, mediaBox: '0 0 30 12' }],
      objects: [{ number: 10, body: missingFont('Foo', 500) }, MISSING_DESCRIPTOR],
    });
    const draw = (maxProcessedBytes: number, asked: Array<readonly [number | undefined, number]>): number => {
      const document = loadDocument(source);
      const budget = createBudget([document], { maxProcessedBytes });
      budget.run(() => {
        renderPage(document, 0, {
          size: PPI_72,
          fontProvider: ({ flags }) => {
            asked.push([flags, budget.processedBytes.spent]);
            const next = flags === 32 ? 33 : flags === 33 ? 34 : 33;
            document.set(pdfReference(11, 0), pdfDictionary(new PdfDictionaryEntries([[pdfName('Flags').bytes, pdfInteger(next)]])));
            return undefined;
          },
        });
      });
      return budget.processedBytes.spent;
    };
    const asked: Array<readonly [number | undefined, number]> = [];
    const requests = [
      [32, 4796],
      [33, 13_356],
      [34, 21_386],
    ];
    expect([draw(29_424, asked), asked]).toStrictEqual([29_424, requests]);
    for (const [limit, expected] of [
      [21_386, requests],
      [21_385, requests.slice(0, 2)],
    ] as const) {
      const askedAtLimit: Array<readonly [number | undefined, number]> = [];
      expect(() => draw(limit, [])).toThrow(ResourceLimitError);
      expect(() => draw(limit, askedAtLimit)).toThrow(expect.objectContaining({ reason: 'max-processed-bytes' }));
      expect(askedAtLimit).toStrictEqual(expected);
    }
  });

  it('distinguishes requests whose Flags and Ordering have the same concatenated spelling', () => {
    expect(reselectedAfterEdit(type0WithFlags(12, '3'), type0WithFlags(1, '23'), '<0041>').asked).toStrictEqual([
      { name: 'Bar', subtype: 'Type0', reason: 'not-embedded', flags: 1, ordering: '23' },
      { name: 'Bar', subtype: 'Type0', reason: 'not-embedded', flags: 12, ordering: '3' },
    ]);
  });

  it('is asked for again when the edit changed what the provider is asked with, and the second answer draws the font', () => {
    expect(reselectedAfterEdit(missingFont('Baz', 500))).toStrictEqual({ asked: [FOO, { ...FOO, name: 'Baz' }], pixels: [0, 255] });
  });

  it('is not asked for again when the font is read again with the same request, and the first answer draws it', () => {
    expect(reselectedAfterEdit(missingFont('Foo', 600))).toStrictEqual({ asked: [FOO], pixels: [0, 0] });
  });

  it('is not asked for again with the same request when it changed the request it was given', () => {
    expect(reselectedAfterEdit(missingFont('Foo', 600), missingFont('Foo', 500), '(A)', renameRequest)).toStrictEqual({ asked: [FOO], pixels: [0, 0] });
  });

  it('is asked for again when the edit changed only the Subtype, the Flags, the reason or the Ordering it is asked with', () => {
    const foo = missingFont('Foo', 500);
    const bar: MissingFont = { name: 'Bar', subtype: 'Type0', reason: 'not-embedded', flags: undefined, ordering: 'Identity' };
    expect([
      reselectedAfterEdit(foo.replace('/TrueType', '/Type1')).asked,
      reselectedAfterEdit(foo.replace('11 0 R', '13 0 R')).asked,
      reselectedAfterEdit(foo.replace('11 0 R', '14 0 R')).asked,
      reselectedAfterEdit(type0('Japan1'), type0('Identity'), '<0041>').asked,
    ]).toStrictEqual([
      [FOO, { ...FOO, subtype: 'Type1' }],
      [FOO, { ...FOO, flags: 4 }],
      [FOO, { ...FOO, reason: 'type1' }],
      [bar, { ...bar, ordering: 'Japan1' }],
    ]);
  });

  it('is asked for again with an edited Ordering that the descendant names, as a fresh render asks, also under a predefined CMap that gives its own CIDSystemInfo', () => {
    expect(
      ['GB-EUC-H', 'Identity-H'].flatMap(encoding =>
        [
          { info: '31 0 R', ordering: '30 0 R', edited: 30, value: '(Korea1)' },
          { info: '<</Registry(Adobe)/Ordering 30 0 R/Supplement 0>>', ordering: '30 0 R', edited: 30, value: '(Korea1)' },
          { info: '31 0 R', ordering: '(GB1)', edited: 31, value: '<</Registry(Adobe)/Ordering(Korea1)/Supplement 0>>' },
        ].map(written => orderingAfterEdit(encoding, written)),
      ),
    ).toStrictEqual(Array.from({ length: 6 }, () => ({ asked: ['GB1', 'Korea1'], fresh: ['Korea1'] })));
  });

  it('draws a simple font restored by Q from the program it was given, after the key was selected as a Type 0 font that cannot draw that program', () => {
    // Font 10, Foo, has no program; fontProvider gives a TrueType program and, at its first call, replaces font 10 by object 12, a Type 0 font, Bar, with no program, which a saved state selects to show <0041> before Q restores Foo.
    const bar =
      '<</Type/Font/Subtype/Type0/BaseFont/Bar/Encoding/Identity-H/DescendantFonts[<</Type/Font/Subtype/CIDFontType2/BaseFont/Bar/CIDSystemInfo<</Registry(Adobe)/Ordering(Identity)/Supplement 0>>/DW 500>>]>>';
    const document = loadDocument(
      textPdfBytes({
        pages: [
          {
            resources: '/Font<</F 10 0 R>>',
            content: '0 0 1 rg /F 10 Tf BT 1 0 0 1 10 11 Tm (A) Tj ET q /F 10 Tf BT 1 0 0 1 30 11 Tm <0041> Tj ET Q BT 1 0 0 1 50 11 Tm (A) Tj ET',
            mediaBox: '0 0 70 30',
          },
        ],
        objects: [{ number: 10, body: missingFont('Foo', 500) }, MISSING_DESCRIPTOR, { number: 12, body: bar }],
      }),
    );
    const asked: Array<MissingFont> = [];
    const bitmap = renderPage(document, 0, {
      size: PPI_72,
      fontProvider: font => {
        asked.push(font);
        if (asked.length === 1) {
          document.set({ kind: 'reference', objectNumber: 10, generation: 0 }, document.get({ kind: 'reference', objectNumber: 12, generation: 0 }));
        }
        return providedProgram(700);
      },
    });
    const pixel = (x: number, y: number): Array<number> => {
      const at = ((bitmap.height - 1 - y) * bitmap.width + x) * 4;
      return Array.from(bitmap.rgba.subarray(at, at + 3));
    };
    // Inside each glyph, 5 points above the baseline: Foo's glyphs drawn blue from the program, Bar's as a grey box.
    expect([pixel(12, 16), pixel(32, 16), pixel(52, 16)]).toStrictEqual([
      [0, 0, 255],
      [204, 204, 204],
      [0, 0, 255],
    ]);
    expect(asked).toStrictEqual([FOO, { name: 'Bar', subtype: 'Type0', reason: 'not-embedded', flags: undefined, ordering: 'Identity' }]);
    // The one font-not-drawn warning names Bar, whose glyph is the box.
    expect(bitmap.warnings.map(({ kind, detail }) => [kind, detail.split(':')[0]])).toStrictEqual([['font-not-drawn', 'Bar']]);
  });
});

// A simple TrueType font with no program, object `number`, whose indirect descriptor gives its Flags, 32, as an indirect object.
const indirectFlagsFont = (number: number, name: string): Array<TestObject> => [
  {
    number,
    body: `<</Type/Font/Subtype/TrueType/BaseFont/${name}/Encoding/WinAnsiEncoding/FirstChar 65/LastChar 65/Widths[500]/FontDescriptor ${String(number + 1)} 0 R>>`,
  },
  { number: number + 1, body: `<</Type/FontDescriptor/FontName/${name}/Flags ${String(number + 2)} 0 R/Ascent 800/Descent -200>>` },
  { number: number + 2, body: '32' },
];

describe('what fontProvider gave, in a call with no edit', () => {
  it('is taken for a font entry made again without reading what the provider was asked with again', () => {
    // Two fonts with no program, Foo and Bar, alternate with room for one font entry, so each entry is made twice; with no parsed object kept, each read of a descriptor and its Flags is parsed and charged again.
    const document = loadDocument(
      textPdfBytes({
        pages: [
          {
            content: '0 0 1 rg BT /A 10 Tf 1 1 Td (A) Tj /B 10 Tf (A) Tj /A 10 Tf (A) Tj /B 10 Tf (A) Tj ET',
            resources: '/Font<</A 10 0 R/B 20 0 R>>',
            mediaBox: '0 0 40 12',
          },
        ],
        objects: [...indirectFlagsFont(10, 'Foo'), ...indirectFlagsFont(20, 'Bar')],
      }),
      { parsedObjectCacheBytes: 1 },
    );
    const asked: Array<string | undefined> = [];
    const budget = createBudget([document]);
    budget.run(() =>
      renderPage(document, 0, {
        size: PPI_72,
        keptStateScaleBytes: 32_768,
        fontProvider: ({ name }) => {
          asked.push(name);
          return providedProgram(700);
        },
      }),
    );
    expect({ asked, charged: budget.processedBytes.spent }).toStrictEqual({ asked: ['Foo', 'Bar'], charged: 52_518 });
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
