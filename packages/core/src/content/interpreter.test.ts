import type { DocumentInternals } from '../document/documentInternals.ts';
import type { FontGlyph } from '../font/fontModel.ts';
import type { PdfDirectObject } from '../object/pdfObject.ts';
import type { TestObject } from '../testing/pdfBuilder.ts';
import type { TestPage } from '../testing/textPdf.ts';
import type { ColorSelectEvent, CoverEvent, MissingAppearanceEvent, PaintEvent, TextShowEvent } from './contentEvents.ts';
import type { ColorSpaceUse, PlateGroup } from './graphicsState.ts';
import type { InspectWarning } from './inspectWarning.ts';
import type { InterpretOptions, InterpretResult } from './interpretOptions.ts';

import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { internalsOf } from '../document/documentInternals.ts';
import { loadDocument } from '../document/loadDocument.ts';
import { InvalidArgumentError } from '../error/invalidArgumentError.ts';
import { ParseError } from '../error/parseError.ts';
import { ResourceLimitError } from '../error/resourceLimitError.ts';
import { FontCache } from '../font/fontCache.ts';
import { currentMeter, withOperation } from '../operation/operation.ts';
import { inOperation, inOperationOf } from '../testing/inOperation.ts';
import { buildPdf, latin1Bytes, latin1Text, streamBody } from '../testing/pdfBuilder.ts';
import { textPdf, textPdfBytes } from '../testing/textPdf.ts';
import { UNREADABLE_CONTENT_WARNINGS, unreadableContentInternals } from '../testing/unreadableContent.ts';

import { interpretPage as interpretPageRaw } from './interpreter.ts';
import { OptionalContent } from './optionalContent.ts';
import { ALL_PLATES } from './plates.ts';

const interpretPage = inOperationOf(interpretPageRaw);

interface Run {
  readonly covers: Array<CoverEvent>;
  readonly paints: Array<PaintEvent>;
  readonly texts: Array<TextShowEvent>;
  readonly selects: Array<ColorSelectEvent>;
  readonly missing: Array<MissingAppearanceEvent>;
  readonly result: InterpretResult;
}

// Code 32 is 278 thousandths wide and code 65 (A) 667, as in Helvetica.
const SIMPLE_FONT: TestObject = {
  number: 101,
  body: '<</Type/Font/Subtype/Type1/BaseFont/Helvetica/FirstChar 32/LastChar 65/Widths[278 278 355 556 556 889 667 191 333 333 389 584 278 333 278 278 556 556 556 556 556 556 556 556 556 556 278 278 584 584 584 556 1015 667]>>',
};
const CID_FONT: TestObject = {
  number: 104,
  body: '<</Type/Font/Subtype/CIDFontType2/BaseFont/Test/CIDSystemInfo<</Registry(Adobe)/Ordering(Identity)/Supplement 0>>/DW 1000/W[32[500]]>>',
};
const HORIZONTAL_FONT: TestObject = { number: 102, body: '<</Type/Font/Subtype/Type0/BaseFont/Test/Encoding/Identity-H/DescendantFonts[104 0 R]>>' };
const VERTICAL_FONT: TestObject = { number: 103, body: '<</Type/Font/Subtype/Type0/BaseFont/Test/Encoding/Identity-V/DescendantFonts[104 0 R]>>' };
const FONTS = [SIMPLE_FONT, HORIZONTAL_FONT, VERTICAL_FONT, CID_FONT];
const FONT_RESOURCES = '/Font<</F1 101 0 R/H 102 0 R/V 103 0 R/U 105 0 R>>';

const form = (number: number, dictionary: string, content: string): TestObject => ({
  number,
  body: streamBody(`/Type/XObject/Subtype/Form${dictionary}`, content),
});

const run = (page: TestPage, objects: ReadonlyArray<TestObject> = [], options: InterpretOptions = {}, catalog = ''): Run => {
  const paints: Array<PaintEvent> = [];
  const texts: Array<TextShowEvent> = [];
  const selects: Array<ColorSelectEvent> = [];
  const covers: Array<CoverEvent> = [];
  const missing: Array<MissingAppearanceEvent> = [];
  const document = textPdf({ pages: [page], objects: [...FONTS, ...objects], catalog });
  const result = interpretPage(document, 0, {
    ...options,
    cover: event => {
      covers.push(event);
    },
    paint: event => {
      paints.push(event);
    },
    text: event => {
      texts.push(event);
    },
    select: event => {
      selects.push(event);
    },
    missingAppearance: event => {
      missing.push(event);
    },
  });
  return { covers, paints, texts, selects, missing, result };
};

const textRun = (content: string, objects: ReadonlyArray<TestObject> = [], resources = ''): Run =>
  run({ content, resources: `${FONT_RESOURCES}${resources}` }, objects);

const round = (value: number): number => Math.round(value * 1e6) / 1e6;

// The glyphs a text-show event shows, without their positions.
const shownGlyphs = (text: TextShowEvent | undefined): Array<FontGlyph> | undefined => (text === undefined ? undefined : [...text.shown.glyphs]);

// Text as ASCIIHexDecode data, without its end marker.
const hex = (text: string): string => [...latin1Bytes(text)].map(byte => byte.toString(16).padStart(2, '0')).join('');

// A path of `count` rectangles 5 wide and 10 apart, none touching another.
const rectangles = (count: number): string => Array.from({ length: count }, (_, index) => `${String(index * 10)} 0 5 5 re`).join(' ');

// The translation of the text matrix at each shown glyph: where the glyph's origin is in unscaled text space.
const positions = (texts: ReadonlyArray<TextShowEvent>): Array<readonly [number, number]> =>
  texts.flatMap(text =>
    text.shown.glyphs.map(
      (_, index) => [round(text.shown.textMatrices[6 * index + 4] ?? Number.NaN), round(text.shown.textMatrices[6 * index + 5] ?? Number.NaN)] as const,
    ),
  );

// A name space by its name, an array space by its family name.
const spaceName = (use: ColorSpaceUse): string => {
  const family = use.space?.kind === 'array' ? use.space.items[0] : use.space;
  return family?.kind === 'name' ? latin1Text(family.bytes) : (family?.kind ?? 'unknown');
};

const paintSpaces = (paints: ReadonlyArray<PaintEvent>): Array<string> =>
  paints.map(paint => `${paint.kind}:${paint.colorSpaces.map(use => spaceName(use)).join(',')}`);

// A set of plates by the letters of the process plates, and V for the first spot colorant an interpretation meets, whose plate is the sixth bit.
const plateLetters = (plates: number): string =>
  plates === ALL_PLATES ? 'every plate' : ['C', 'M', 'Y', 'K', 'other', 'V'].filter((_, bit) => (plates & (1 << bit)) !== 0).join('');

// The group a cover handler has content in that is drawn, before anything else of the page, in a group composited in Multiply.
const MULTIPLIED_GROUP: PlateGroup = {
  parent: undefined,
  begin: 0,
  isolated: false,
  knockout: false,
  blendMode: 'Multiply',
  additive: false,
  converted: false,
};

// The group a fill is given in, drawn by /G Do after one fill of the page, in a group with these attributes that lies in one with those of `around`, if any, on a page whose Group entry is `page`.
const groupOf = (
  attributes: string,
  { page = '', around, resources = '' }: { page?: string; around?: string; resources?: string } = {},
): PlateGroup | undefined => {
  const groupForm = (number: number, entries: string, content: string): TestObject =>
    form(number, `/BBox[0 0 100 100]/Group<</S/Transparency${entries}>>/Resources<<${resources}/XObject<</G 120 0 R>>>>`, content);
  const { covers } = run(
    {
      content: `0 0 10 10 re f /${around === undefined ? 'G' : 'Around'} Do`,
      resources: '/XObject<</G 120 0 R/Around 121 0 R>>',
      entries: page === '' ? '' : `/Group${page}`,
    },
    [
      groupForm(120, attributes, '0 0 20 20 re f'),
      groupForm(121, around ?? '', '0 0 15 15 re f /G Do'),
      { number: 122, body: streamBody('/N 4', '') },
      { number: 123, body: streamBody('/N 3', '') },
      { number: 124, body: '/DeviceRGB' },
    ],
  );
  return covers.at(-1)?.group;
};

describe('graphics state', () => {
  it('propagates the processed-bytes budget when checking an inline image end', () => {
    // RunLengthDecode repeats one byte 128 times, then ends (ISO 32000-1:2008, 7.4.5).
    const pages = [{ content: 'BI /IM true /W 1024 /H 1 /F /RL ID \u0081\u0000\u0080\nEI', resources: '' }];
    const inspect = (maxProcessedBytes: number) => {
      const document = textPdf({ pages });
      return withOperation([], { maxProcessedBytes, maxImageBytes: Number.MAX_SAFE_INTEGER }, () => {
        const result = interpretPageRaw(document, 0, { ambiguous: () => undefined });
        return { result, used: currentMeter().used };
      });
    };
    const { result, used } = inspect(Number.MAX_SAFE_INTEGER);
    expect(result).toStrictEqual({ complete: true, warnings: [], operations: 1, stopped: false });
    expect(inspect(used)).toStrictEqual({ result, used });
    expect(() => inspect(used - 1)).toThrow(ResourceLimitError);
    expect(() => inspect(used - 1)).toThrow(expect.objectContaining({ reason: 'max-processed-bytes' }));
  });

  it('concatenates cm with the CTM and restores it with Q', () => {
    const { texts } = textRun('q 2 0 0 2 10 20 cm 1 0 0 1 5 5 cm BT /F1 10 Tf (A) Tj ET Q BT /F1 10 Tf (A) Tj ET');
    // ISO 32000-1:2008, 8.3.4: the operand is premultiplied, so [1 0 0 1 5 5] × [2 0 0 2 10 20] = [2 0 0 2 20 30].
    expect(texts.map(text => text.state.ctm)).toStrictEqual([
      [2, 0, 0, 2, 20, 30],
      [1, 0, 0, 1, 0, 0],
    ]);
  });

  it('reports the colour spaces each painting operator uses and each selection', () => {
    const { paints, selects } = run(
      { content: '/CS1 cs 0.5 scn 1 0 0 RG 0 0 10 10 re f 0 0 10 10 re S 0 0 10 10 re B 0 0 10 10 re n', resources: '/ColorSpace<</CS1 110 0 R>>' },
      [
        { number: 110, body: '[/Separation/Spot/DeviceCMYK 111 0 R]' },
        { number: 111, body: '<</FunctionType 2/Domain[0 1]/C1[0 1 0 0]/N 1>>' },
      ],
    );
    expect(paintSpaces(paints)).toStrictEqual(['fill:Separation', 'stroke:DeviceRGB', 'fill-stroke:Separation,DeviceRGB']);
    expect(selects.map(select => `${select.target}:${spaceName(select.use)}`)).toStrictEqual(['fill:Separation', 'stroke:DeviceRGB']);
    expect(paints[0]?.colorSpaces[0]?.components).toStrictEqual([0.5]);
    expect(paints.map(paint => paint.context.sources)).toStrictEqual([[{ kind: 'page' }], [{ kind: 'page' }], [{ kind: 'page' }]]);
  });

  // ISO 32000-1:2008, 8.6.8, Table 74: CS and cs "shall also set the current stroking colour to its initial value, which depends on the colour space".
  it.each([
    ['DeviceGray', '/DeviceGray', [0]],
    ['DeviceRGB', '/DeviceRGB', [0, 0, 0]],
    ['DeviceCMYK', '/DeviceCMYK', [0, 0, 0, 1]],
    ['DeviceCMYK named by a resource', '/C', [0, 0, 0, 1]],
    ['CalGray', '/G', [0]],
    ['CalRGB', '/R', [0, 0, 0]],
    ['Lab', '/L', [0, 0, 0]],
    ['Lab whose Range excludes 0', '/LR', [0, 10, -5]],
    ['Lab whose Range ends at 0', '/LZ', [0, 0, 0]],
    ['ICCBased', '/I', [0]],
    ['ICCBased whose Range excludes 0', '/IR', [0.25, -0.5, 0]],
    // 8.6.5.5: the parameter is a profile stream, so a dictionary is not one, whatever N it holds.
    ['ICCBased of a dictionary that is not a stream', '/ID', []],
    ['Indexed', '/X', [0]],
    ['Separation', '/S', [1]],
    ['DeviceN of three colorants', '/N', [1, 1, 1]],
    ['Pattern', '/Pattern', []],
    ['Pattern with an underlying space', '/P', []],
    ['a missing resource', '/Missing', []],
  ] as const)('sets the initial colour of %s when cs or CS selects it', (_, name, initial) => {
    const tint = '<</FunctionType 2/Domain[0 1]/C0[0 0 0 0]/C1[0 1 0 0]/N 1>>';
    const { selects } = run(
      {
        content: `${name} cs ${name} CS`,
        resources: `/ColorSpace<</C/DeviceCMYK/G[/CalGray<</WhitePoint[0.9505 1 1.089]>>]/R[/CalRGB<</WhitePoint[0.9505 1 1.089]>>]/L[/Lab<</WhitePoint[0.9505 1 1.089]>>]/LR[/Lab<</WhitePoint[0.9505 1 1.089]/Range[10 20 -30 -5]>>]/LZ[/Lab<</WhitePoint[0.9505 1 1.089]/Range[0 20 -30 0]>>]/I[/ICCBased 120 0 R]/IR[/ICCBased 121 0 R]/ID[/ICCBased<</N 3>>]/X[/Indexed/DeviceRGB 1<000000FFFFFF>]/S[/Separation/Spot/DeviceCMYK ${tint}]/N[/DeviceN[/A/B/C]/DeviceCMYK 122 0 R]/P[/Pattern/DeviceRGB]>>`,
      },
      [
        { number: 120, body: streamBody('/N 1', '') },
        { number: 121, body: streamBody('/N 3/Range[0.25 1 -1 -0.5 0 1]', '') },
        { number: 122, body: streamBody('/FunctionType 4/Domain[0 1 0 1 0 1]/Range[0 1 0 1 0 1 0 1]', '{ pop pop pop 0 0 0 0 }') },
      ],
    );
    expect(selects.map(select => [select.target, select.use.components])).toStrictEqual([
      ['fill', initial],
      ['stroke', initial],
    ]);
  });

  it('paints a fill in the initial colour of the space cs selected', () => {
    const { paints } = textRun('1 0 0 0 k /DeviceCMYK cs 0 0 10 10 re f');
    // Table 74: the initial DeviceCMYK colour is [0.0 0.0 0.0 1.0], not the colour k set before.
    expect(paints.map(paint => paint.colorSpaces[0]?.components)).toStrictEqual([[0, 0, 0, 1]]);
  });

  it('paints images, image masks, inline images and shadings in their colour spaces', () => {
    const { paints } = run(
      {
        content:
          '0 1 0 rg /Im1 Do /Im2 Do BI /W 1 /H 1 /CS /G /BPC 8 ID \u0000 EI BI /W 1 /H 1 /IM true ID \u0000 EI BI /W 1 /H 1 /CS /CS1 /BPC 8 ID \u0000 EI /Sh1 sh',
        resources: '/XObject<</Im1 110 0 R/Im2 111 0 R>>/ColorSpace<</CS1/DeviceCMYK>>/Shading<</Sh1 112 0 R>>',
      },
      [
        { number: 110, body: streamBody('/Type/XObject/Subtype/Image/Width 1/Height 1/ColorSpace/DeviceGray/BitsPerComponent 8', '\u0000') },
        { number: 111, body: streamBody('/Type/XObject/Subtype/Image/Width 1/Height 1/ImageMask true', '\u0000') },
        { number: 112, body: '<</ShadingType 2/ColorSpace/DeviceRGB/Coords[0 0 1 0]/Function 113 0 R>>' },
        { number: 113, body: '<</FunctionType 2/Domain[0 1]/C0[0 0 0]/C1[1 1 1]/N 1>>' },
      ],
    );
    expect(paintSpaces(paints)).toStrictEqual([
      'image:DeviceGray',
      'image-mask:DeviceRGB',
      'inline-image:DeviceGray',
      'inline-image-mask:DeviceRGB',
      'inline-image:DeviceCMYK',
      'shading:DeviceRGB',
    ]);
  });

  it('paints s as a stroke, F and f* as fills, and b, b* and B* as fill and stroke', () => {
    // ISO 32000-1:2008, 8.5.3.1, Table 60.
    const { paints } = textRun(['s', 'F', 'f*', 'b', 'b*', 'B*'].map(operator => `0 0 1 1 re ${operator}`).join(' '));
    expect(paints.map(paint => paint.kind)).toStrictEqual(['stroke', 'fill', 'fill', 'fill-stroke', 'fill-stroke', 'fill-stroke']);
  });

  it('paints an inline image without a colour space in none, and reports one that names no resource', () => {
    const { paints, result } = textRun('BI /W 1 /H 1 /BPC 8 ID \u0000 EI BI /W 1 /H 1 /BPC 8 /CS /Nope ID \u0000 EI');
    expect([paintSpaces(paints), result.warnings.map(warning => warning.code)]).toStrictEqual([
      ['inline-image:', 'inline-image:unknown'],
      ['resource-missing'],
    ]);
  });

  it.each([
    ['is not a stream', '<</Type/XObject/Subtype/Image>>', ['resource-missing']],
    // ISO 32000-1:2008, 8.8.2: a PostScript XObject is not painted on a display, so nothing is missing.
    ['has the Subtype PS', streamBody('/Type/XObject/Subtype/PS', 'x'), []],
    ['has no Subtype', streamBody('/Type/XObject', '0 0 1 1 re f'), ['resource-missing']],
    ['has a Subtype of another name', streamBody('/Type/XObject/Subtype/Forms', '0 0 1 1 re f'), ['resource-missing']],
    ['has a Subtype that is not a name', streamBody('/Type/XObject/Subtype(Form)', '0 0 1 1 re f'), ['resource-missing']],
  ])('paints nothing for an XObject that %s', (_, body, codes) => {
    const { paints, result } = run({ content: '/X Do', resources: '/XObject<</X 120 0 R>>' }, [{ number: 120, body }]);
    expect([paints, result.complete, result.warnings.map(warning => warning.code)]).toStrictEqual([[], codes.length === 0, codes]);
  });

  it('ignores a Q with no saved state to restore', () => {
    // ISO 32000-1:2008, 8.4.4, Table 57: Q restores "the most recently saved state", and here there is none.
    const { texts, result } = textRun('2 0 0 2 0 0 cm Q BT /F1 10 Tf (A) Tj ET');
    expect([texts.map(text => text.state.ctm), result.warnings]).toStrictEqual([[[2, 0, 0, 2, 0, 0]], []]);
  });

  it('reports a colour operand that is not a number, and SC drops a name operand', () => {
    // 8.6.8, Table 74: SC takes numbers only; SCN also takes a pattern name.
    const { paints, result } = textRun('(x) sc /DeviceRGB CS 1 0 0 /P SC 0 0 10 10 re S');
    expect([paints.map(paint => paint.colorSpaces[0]?.components), result.warnings.map(warning => warning.code)]).toStrictEqual([
      [[1, 0, 0]],
      ['bad-operands'],
    ]);
  });

  it('reports a graphics state parameter dictionary that is not a dictionary, or whose Font entry has no size', () => {
    const { texts, result } = textRun('BT /F1 10 Tf /Bad gs (A) Tj /NoSize gs (A) Tj ET', [], '/ExtGState<</Bad 5/NoSize<</Font[101 0 R]>>>>');
    expect([texts.map(text => text.state.fontSize), result.complete, result.warnings.map(warning => warning.code)]).toStrictEqual([
      [10, 10],
      false,
      ['resource-missing', 'bad-operands'],
    ]);
  });

  it('reads the streams of a Contents array with one operand stack', () => {
    const { texts, result } = run({ content: ['BT /F1 10', 'Tf (A) Tj ET'], resources: FONT_RESOURCES });
    expect([texts.length, result.complete, result.warnings]).toStrictEqual([1, true, []]);
  });

  it('takes resources inherited from the page tree', () => {
    const document = textPdf({ pages: [{ content: 'BT /F1 10 Tf (A) Tj ET' }], objects: FONTS, root: `/Resources<<${FONT_RESOURCES}>>` });
    const texts: Array<TextShowEvent> = [];
    interpretPage(document, 0, {
      text: event => {
        texts.push(event);
      },
    });
    expect(texts.map(text => text.font.key)).toStrictEqual(['101.0']);
  });
});

describe('text state', () => {
  it('sets the integers 0 to 7 as render modes, a real of such a value too, and reports any other number and keeps the mode in force', () => {
    // 9.3.6, Table 106.
    const shown = ['0', '7', '3.0', '8', '-1', '1.8'].map(mode => {
      const { texts, result } = textRun(`BT /F1 10 Tf 2 Tr ${mode} Tr (A) Tj ET`);
      return [texts[0]?.state.renderMode, result.complete, result.warnings.map(({ code }) => code)];
    });
    expect(shown).toStrictEqual([
      [0, true, []],
      [7, true, []],
      [3, true, []],
      [2, false, ['bad-operands']],
      [2, false, ['bad-operands']],
      [2, false, ['bad-operands']],
    ]);
  });

  it('advances by the glyph width and the character spacing', () => {
    // 9.4.4: tx = ((w0 − Tj/1000) × Tfs + Tc + Tw) × Th, so (0.667 × 10 + 2) × 1 = 8.67.
    expect(positions(textRun('BT /F1 10 Tf 2 Tc 100 200 Td (AA) Tj ET').texts)).toStrictEqual([
      [100, 200],
      [108.67, 200],
    ]);
  });

  it('applies word spacing to single-byte code 32 only', () => {
    // 9.3.3: word spacing applies to "the single-byte character code 32", never to the byte 32 in a two-byte code.
    expect(positions(textRun('BT /F1 10 Tf 5 Tw ( A) Tj ET').texts)).toStrictEqual([
      [0, 0],
      [7.78, 0],
    ]);
    expect(positions(textRun('BT /H 10 Tf 5 Tw <00200020> Tj ET').texts)).toStrictEqual([
      [0, 0],
      [5, 0],
    ]);
  });

  it('scales horizontal displacements and spacing but not vertical ones', () => {
    // Horizontal: ((0.667 × 10) + 1) × 0.5 = 3.835. Vertical, 9.3.4 leaves Tc unscaled: w1 = −1, so −1 × 10 + 1 = −9.
    expect(positions(textRun('BT /F1 10 Tf 50 Tz 1 Tc (AA) Tj ET').texts)).toStrictEqual([
      [0, 0],
      [3.835, 0],
    ]);
    expect(positions(textRun('BT /V 10 Tf 50 Tz 1 Tc <00200020> Tj ET').texts)).toStrictEqual([
      [0, 0],
      [0, -9],
    ]);
  });

  it('moves to the next line by the leading with T*, TD, quote and double quote', () => {
    // 9.4.2: T* is 0 −TL Td; TD sets TL to −ty; " sets Tw and Tc before it shows the string.
    const { texts } = textRun('BT /F1 10 Tf 12 TL 50 700 Td (A) Tj T* (A) Tj (A) \' 0 -20 TD (A) Tj 3 1 (A) " ET');
    expect(positions(texts)).toStrictEqual([
      [50, 700],
      [50, 688],
      [50, 676],
      [50, 656],
      [50, 636],
    ]);
    expect([texts.at(-1)?.state.wordSpacing, texts.at(-1)?.state.characterSpacing, texts.at(-1)?.state.leading]).toStrictEqual([3, 1, 20]);
  });

  it('keeps the rise, render mode and font size in the text state', () => {
    const { texts } = textRun('BT /F1 10 Tf 3 Ts 1 Tr 80 Tz (A) Tj ET');
    expect([texts[0]?.state.rise, texts[0]?.state.renderMode, texts[0]?.state.fontSize, texts[0]?.state.horizontalScaling]).toStrictEqual([3, 1, 10, 0.8]);
  });

  it('subtracts TJ numbers from the horizontal or the vertical coordinate', () => {
    // Table 109: a TJ number "shall be subtracted from the current horizontal or vertical coordinate, depending on the writing mode".
    expect(positions(textRun('BT /F1 10 Tf 50 Tz [(A) -500 (A)] TJ ET').texts)).toStrictEqual([
      [0, 0],
      [5.835, 0],
    ]);
    const vertical = textRun('BT /V 10 Tf [<0020> -500 <0020>] TJ ET');
    expect(positions(vertical.texts)).toStrictEqual([
      [0, 0],
      [0, -5],
    ]);
    expect(vertical.texts.map(text => text.adjustment)).toStrictEqual([undefined, -500]);
  });

  it('sets the font and size from a graphics state Font entry', () => {
    const { texts } = textRun('BT /GS1 gs (A) Tj ET', [], '/ExtGState<</GS1<</Font[101 0 R 20]>>>>');
    expect([texts[0]?.font.key, texts[0]?.state.fontSize]).toStrictEqual(['101.0', 20]);
  });

  it('paints text only in the render modes that fill or stroke', () => {
    const { paints, texts } = textRun('BT /F1 10 Tf 1 0 0 RG (A) Tj 1 Tr (A) Tj 2 Tr (A) Tj 3 Tr (A) Tj 7 Tr (A) Tj 4 Tr (A) Tj 5 Tr (A) Tj 6 Tr (A) Tj ET');
    // ISO 32000-1:2008, 9.3.6, Table 106: modes 4, 5 and 6 fill, stroke, and fill and stroke as 0, 1 and 2 do, and add to the clip.
    expect(paintSpaces(paints)).toStrictEqual([
      'text:DeviceGray',
      'text:DeviceRGB',
      'text:DeviceGray,DeviceRGB',
      'text:DeviceGray',
      'text:DeviceRGB',
      'text:DeviceGray,DeviceRGB',
    ]);
    expect(texts).toHaveLength(8);
  });

  it('loses the position after a glyph of unknown width until the next positioning operator', () => {
    const { texts } = textRun('BT /U 10 Tf (AA) Tj 10 10 Td (A) Tj ET', [{ number: 105, body: '<</Type/Font/Subtype/Type1/BaseFont/Unknown>>' }], '');
    expect(texts.flatMap(text => [...text.shown.positionKnown].map(known => known === 1))).toStrictEqual([true, false, true]);
  });

  it('adds up the TJ numbers between two strings and moves the first string by the numbers before it', () => {
    const between = textRun('BT /F1 10 Tf [(A) -200 -300 (A)] TJ ET').texts;
    const before = textRun('BT /F1 10 Tf [-1000 (A)] TJ ET').texts;
    // 6.67 for the glyph and 500 thousandths of 10 for the numbers; 1000 thousandths of 10 before the first string.
    expect([positions(between), between.map(text => text.adjustment), positions(before), before.map(text => text.adjustment)]).toStrictEqual([
      [
        [0, 0],
        [11.67, 0],
      ],
      [undefined, -500],
      [[10, 0]],
      [-1000],
    ]);
  });

  it('reports a TJ element that is neither a string nor a number and shows the strings around it', () => {
    const { texts, result } = textRun('BT /F1 10 Tf [(A) /N ( )] TJ ET');
    // The second string starts 6.67 along, after the A, and the bad element adds no TJ number.
    expect([
      texts.map(text => latin1Text(text.string)),
      positions(texts),
      texts.map(text => text.adjustment),
      result.complete,
      result.warnings.map(warning => warning.code),
    ]).toStrictEqual([
      ['A', ' '],
      [
        [0, 0],
        [6.67, 0],
      ],
      [undefined, undefined],
      false,
      ['bad-operands'],
    ]);
  });

  // ISO 32000-1:2008, 9.3.6, Table 106: modes 4 to 7 add the glyphs to the path for clipping, which ET applies; without the glyph outlines the clip's shape is not known.
  it.each([
    [0, '(A)', 'inside'],
    [1, '(A)', 'inside'],
    [2, '(A)', 'inside'],
    [3, '(A)', 'inside'],
    [4, '(A)', 'unknown'],
    [5, '(A)', 'unknown'],
    [6, '(A)', 'unknown'],
    [7, '(A)', 'unknown'],
    [7, '()', 'inside'],
  ] as const)('after a text object in render mode %i showing %s, classifies the origin against the clip as %s', (mode, string, expected) => {
    const { texts } = textRun(`BT /F1 10 Tf ${String(mode)} Tr ${string} Tj ET BT 0 Tr (A) Tj ET`);
    expect([texts[0]?.state.clip.classifyPoint(0, 0), texts[1]?.state.clip.classifyPoint(0, 0)]).toStrictEqual(['inside', expected]);
  });

  it('stops past maxGlyphs glyphs shown on the page', () => {
    const page = { resources: FONT_RESOURCES };
    expect(run({ ...page, content: 'BT /F1 10 Tf (A) Tj (A) Tj ET' }, [], { maxGlyphs: 2 }).texts).toHaveLength(2);
    expect(() => run({ ...page, content: 'BT /F1 10 Tf (A) Tj (A) Tj (A) Tj ET' }, [], { maxGlyphs: 2 })).toThrow(ResourceLimitError);
    expect(() => run({ ...page, content: 'BT /F1 10 Tf (A) Tj (A) Tj (A) Tj ET' }, [], { maxGlyphs: 2 })).toThrow(
      expect.objectContaining({ reason: 'max-glyphs' }),
    );
  });

  it('refuses a maxGlyphs that is not a non-negative safe integer', () => {
    const document = textPdf({ pages: [{ content: '' }] });
    expect(() => interpretPage(document, 0, { maxGlyphs: -1 })).toThrow(InvalidArgumentError);
    expect(() => interpretPage(document, 0, { maxGlyphs: 1.5 })).toThrow(InvalidArgumentError);
    expect(interpretPage(document, 0, { maxGlyphs: 0 }).complete).toBe(true);
  });

  it.each(['maxOperations', 'maxContentBytes'])('refuses a %s that is not a non-negative safe integer', key => {
    const document = textPdf({ pages: [{ content: '' }] });
    for (const value of [-1, 1.5, Number.NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, '10']) {
      const options: InterpretOptions = {};
      Reflect.set(options, key, value);
      expect(() => interpretPage(document, 0, options)).toThrow(InvalidArgumentError);
    }
    expect(interpretPage(document, 0, { maxOperations: 0, maxContentBytes: 0 }).complete).toBe(true);
  });

  it('stops a page with content at a limit of 0', () => {
    const document = textPdf({ pages: [{ content: 'q Q' }] });
    expect(() => interpretPage(document, 0, { maxOperations: 0 })).toThrow(expect.objectContaining({ reason: 'max-operations' }));
    expect(() => interpretPage(document, 0, { maxContentBytes: 0 })).toThrow(expect.objectContaining({ reason: 'max-content-bytes' }));
  });
});

// Fonts W1 and W2 read an embedded CMap of 2000 one-code ranges <0000> to <07CF>: the code FFFF matches none, so it costs 4000 checks, 2000 to read and 2000 to consume as invalid.
const WIDE_RANGES = Array.from({ length: 2000 }, (_, index) => `<${index.toString(16).padStart(4, '0')}>`.repeat(2));
const WIDE_CMAP = Array.from(
  { length: 20 },
  (_, block) => `100 begincodespacerange ${WIDE_RANGES.slice(block * 100, block * 100 + 100).join(' ')} endcodespacerange`,
).join('\n');
// The 4 codespace ranges of 90ms-RKSJ-H (ISO 32000-1:2008, 9.7.5.4, EXAMPLE): the code 8140 is compared with the two 1-byte ranges and then with <8140> <9FFC>, so it costs 3 checks.
const SHIFT_JIS_CMAP = '4 begincodespacerange <00> <80> <8140> <9FFC> <A0> <DF> <E040> <FCFC> endcodespacerange';
const cmapStream = (cmap: string): string => streamBody('/Type/CMap/CMapName/Test/CIDSystemInfo<</Registry(Adobe)/Ordering(Identity)/Supplement 0>>', cmap);
const sharing = (cmap: string): Array<TestObject> => [
  CID_FONT,
  { number: 120, body: '<</Type/Font/Subtype/Type0/BaseFont/Test/Encoding 122 0 R/DescendantFonts[104 0 R]>>' },
  { number: 121, body: '<</Type/Font/Subtype/Type0/BaseFont/Test/Encoding 122 0 R/DescendantFonts[104 0 R]>>' },
  { number: 122, body: cmapStream(cmap) },
];
// W2 reads its codes with a second Encoding stream of the same ranges, so the two fonts split their strings with two CMaps.
const separate = (cmap: string): Array<TestObject> => [
  ...sharing(cmap).filter(object => object.number !== 121),
  { number: 121, body: '<</Type/Font/Subtype/Type0/BaseFont/Test/Encoding 123 0 R/DescendantFonts[104 0 R]>>' },
  { number: 123, body: cmapStream(cmap) },
];
const SHARING_RESOURCES = '/Font<</W1 120 0 R/W2 121 0 R>>';
// A string of codes FFFF, each a miss in the CMap of 2000 ranges.
const misses = (count: number): string => `<${'FFFF'.repeat(count)}>`;

describe('codespace checks', () => {
  it('counts the checks of every string a page shows against one limit, whichever CMap splits them, so many short strings end in ResourceLimitError', () => {
    // Each font's TJ operation shows 650 strings of two misses, 8000 checks each, 5,200,000 for one CMap and within the limit alone: the first 1250 strings of the two take the count to its limit of 10,000,000, and the next check passes it.
    const content = `BT /W1 1 Tf [${'<FFFFFFFF> '.repeat(650)}] TJ /W2 1 Tf [${'<FFFFFFFF> '.repeat(650)}] TJ ET`;
    const document = textPdf({ pages: [{ content, resources: SHARING_RESOURCES }], objects: separate(WIDE_CMAP) });
    const shown: Array<number> = [];
    let thrown: unknown;
    try {
      interpretPage(document, 0, {
        text: event => {
          shown.push(event.shown.glyphs.length);
        },
      });
    } catch (error: unknown) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(ResourceLimitError);
    expect(thrown).toMatchObject({ code: 'resource-limit', reason: 'codespace-checks' });
    expect(shown).toStrictEqual(Array.from({ length: 1250 }, () => 2));
  });

  it('counts the checks of a form, a tiling pattern cell and an annotation appearance against the limit of the page that draws them', () => {
    // 625 misses in each of the page, the form and the pattern cell take 7,500,000 checks; the annotation appearance's 626th miss passes 10,000,000 and none of the four streams does alone.
    const nested = `/Resources<<${SHARING_RESOURCES}>>`;
    const objects = [
      ...sharing(WIDE_CMAP),
      form(140, `/BBox[0 0 10 10]${nested}`, `BT /W2 1 Tf ${misses(625)} Tj ET`),
      { number: 141, body: streamBody(`/PatternType 1/PaintType 1/TilingType 1/BBox[0 0 5 5]/XStep 5/YStep 5${nested}`, `BT /W1 1 Tf ${misses(625)} Tj ET`) },
      annotation(142, '/F 4/AP<</N 143 0 R>>'),
      form(143, `/BBox[0 0 10 5]${nested}`, `BT /W2 1 Tf ${misses(626)} Tj ET`),
    ];
    const content = `BT /W1 1 Tf ${misses(625)} Tj ET /X1 Do /Pattern cs /P1 scn 0 0 5 5 re f`;
    const resources = `${SHARING_RESOURCES}/XObject<</X1 140 0 R>>/Pattern<</P1 141 0 R>>`;
    const document = textPdf({ pages: [{ content, resources, entries: '/Annots[142 0 R]' }], objects });
    const shown: Array<number> = [];
    let thrown: unknown;
    try {
      interpretPage(document, 0, {
        annotations: 'all',
        text: event => {
          shown.push(event.shown.glyphs.length);
        },
      });
    } catch (error: unknown) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(ResourceLimitError);
    expect(thrown).toMatchObject({ code: 'resource-limit', reason: 'codespace-checks' });
    expect(shown).toStrictEqual([625, 625, 625]);
  });

  it('counts each page apart, so pages of a document sharing one font cache and one CMap each have the whole limit', () => {
    // Each page shows 1500 misses, 6,000,000 checks: the two pages together pass the limit of 10,000,000 and each alone does not.
    const page = { content: `BT /W1 1 Tf <${'FFFF'.repeat(750)}> Tj /W2 1 Tf <${'FFFF'.repeat(750)}> Tj ET`, resources: SHARING_RESOURCES };
    const document = textPdf({ pages: [page, page], objects: sharing(WIDE_CMAP) });
    const fonts = new FontCache(document, undefined, 'least-recently-used');
    const shown = [0, 1].map(index => {
      const glyphs: Array<number> = [];
      interpretPage(document, index, {
        fonts,
        text: event => {
          glyphs.push(event.shown.glyphs.length);
        },
      });
      return glyphs;
    });
    expect(shown).toStrictEqual([
      [750, 750],
      [750, 750],
    ]);
  });

  it('shows 999,000 codes of two fonts that share a CMap of the 90ms-RKSJ-H ranges on one page', () => {
    // 999,000 codes 8140 cost 2,997,000 checks, within the limit and within the default maxGlyphs of 1,000,000.
    const string = `<${'8140'.repeat(166_500)}>`;
    const content = `BT /W1 1 Tf ${string} Tj ${string} Tj ${string} Tj /W2 1 Tf ${string} Tj ${string} Tj ${string} Tj ET`;
    const document = textPdf({ pages: [{ content, resources: SHARING_RESOURCES }], objects: sharing(SHIFT_JIS_CMAP) });
    const shown: Array<number> = [];
    interpretPage(document, 0, {
      text: event => {
        shown.push(event.shown.glyphs.length);
      },
    });
    expect(shown).toStrictEqual(Array.from({ length: 6 }, () => 166_500));
  });
});

describe('clipping', () => {
  it(
    'intersects the clip with a path after the operator that paints it, in page space, until Q',
    inOperationOf(() => {
      const { texts, paints } = textRun('q 2 0 0 2 0 0 cm 0 0 50 50 re W f BT /F1 10 Tf (A) Tj ET Q BT /F1 10 Tf (A) Tj ET');
      const clipped = texts[0]?.state.clip;
      // ISO 32000-1:2008, 8.5.4: the clip changes "After the path has been painted", so the fill itself is not clipped by its own path.
      expect([
        clipped?.classifyPoint(90, 90),
        clipped?.classifyPoint(110, 90),
        texts[1]?.state.clip.vertices,
        paints.map(paint => paint.kind),
        paints[0]?.state.clip.classifyPoint(110, 90),
      ]).toStrictEqual(['inside', 'outside', 0, ['fill', 'text', 'text'], 'inside']);
    }),
  );

  it(
    'builds a path under the CTM in force when its first segment is added, whatever operators came before',
    inOperationOf(() => {
      const { covers, texts } = textRun('1 w 2 0 0 2 0 0 cm 0 0 100 100 re f 0.5 w 1 0 0 1 100 100 cm 0 0 50 50 re W n BT /F1 10 Tf (A) Tj ET');
      expect([covers.map(cover => cover.rectangle), texts[0]?.state.clip.classifyPoint(250, 250)]).toStrictEqual([[[0, 0, 200, 200]], 'inside']);
    }),
  );

  it(
    'keeps the CTM a path was started under when cm appears inside the path object',
    inOperationOf(() => {
      // 8.2 and Annex L, Figure 9 do not allow cm inside a path object; the triangle is built under the identity in force at its m.
      const { texts } = textRun('0 0 m 2 0 0 2 0 0 cm 50 0 l 50 50 l h W n BT /F1 10 Tf (A) Tj ET');
      expect([texts[0]?.state.clip.classifyPoint(40, 10), texts[0]?.state.clip.classifyPoint(90, 10)]).toStrictEqual(['inside', 'outside']);
    }),
  );

  it(
    'builds clips from curves and applies the even-odd rule of W*',
    inOperationOf(() => {
      const { texts } = textRun(
        '0 50 m 0 77.6 22.4 100 50 100 c 77.6 100 100 77.6 100 50 c 100 22.4 77.6 0 50 0 c 22.4 0 0 22.4 0 50 c h W n BT /F1 10 Tf (A) Tj ET 0 0 m 100 0 l 100 100 l 0 100 l h 25 25 m 75 25 l 75 75 l 25 75 l h W* n BT /F1 10 Tf (A) Tj ET',
      );
      // The circle of radius 50 about (50, 50) excludes (5, 5), inside its bounding square; the even-odd square then cuts out its middle.
      expect([texts[0]?.state.clip.classifyPoint(5, 5), texts[0]?.state.clip.classifyPoint(20, 50), texts[1]?.state.clip.classifyPoint(50, 50)]).toStrictEqual([
        'outside',
        'inside',
        'outside',
      ]);
    }),
  );

  it(
    'builds curves whose omitted control point is the current point or the end point',
    inOperationOf(() => {
      // v takes the current point as its first control point and y the end point as its second (8.5.2.2, Table 59); both bulge out to the right here.
      const { texts } = textRun('0 0 m 100 50 0 100 v h W n BT /F1 10 Tf (A) Tj ET 0 0 m 100 50 0 100 y h W n BT /F1 10 Tf (A) Tj ET');
      expect([
        texts[0]?.state.clip.classifyPoint(30, 50),
        texts[1]?.state.clip.classifyPoint(30, 50),
        texts[1]?.state.clip.classifyPoint(60, 50),
      ]).toStrictEqual(['inside', 'inside', 'outside']);
    }),
  );
});

describe('transparency', () => {
  const STATES =
    '/ExtGState<</Half<</ca 0.5/CA 0.25>>/Multiply<</BM/Multiply>>/Listed<</BM[/NoSuchMode/Normal]>>/Screened<</BM[/NoSuchMode/Screen]>>/Masked<</SMask<</S/Luminosity/G 110 0 R>>>>/Unmasked<</SMask/None>>>>';
  const GROUP: TestObject = {
    number: 110,
    body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 10 10]/Group<</S/Transparency/CS/DeviceGray>>', '0 g 0 0 10 10 re f'),
  };

  it('keeps the alpha constants, blend mode and soft mask of graphics state parameter dictionaries', () => {
    const { texts } = textRun('BT /F1 10 Tf /Half gs /Multiply gs /Masked gs (A) Tj /Unmasked gs /Listed gs (A) Tj /Screened gs (A) Tj ET', [GROUP], STATES);
    const [first, second, third] = texts.map(text => text.state);
    // ISO 32000-1:2008, 11.6.3: from an array a reader "shall use the first blend mode in the array that it recognizes".
    expect([
      first?.fillAlpha,
      first?.strokeAlpha,
      first?.blendMode,
      first?.softMask?.subtype,
      first?.softMask?.group,
      second?.softMask,
      second?.blendMode,
      third?.blendMode,
    ]).toStrictEqual([0.5, 0.25, 'Multiply', 'Luminosity', { kind: 'reference', objectNumber: 110, generation: 0 }, undefined, 'Normal', 'Screen']);
  });

  it('reads a soft mask S of Alpha or Luminosity, and any other name, a value that is not a name and an absent S as neither', () => {
    const named = ['Alpha', 'Luminosity', 'Alphabet', 'Alph', 'alpha', 'A'.repeat(65_000)].map(
      (name, index) => `/M${String(index)}<</SMask<</S/${name}/G 110 0 R>>>>`,
    );
    const resources = `/ExtGState<<${named.join('')}/M6<</SMask<</S 1/G 110 0 R>>>>/M7<</SMask<</G 110 0 R>>>>>>`;
    const content = Array.from({ length: 8 }, (_, index) => `/M${String(index)} gs (A) Tj`).join(' ');
    const { texts } = textRun(`BT /F1 10 Tf ${content} ET`, [GROUP], resources);
    expect(texts.map(({ state }) => [state.softMask?.group?.objectNumber, state.softMask?.subtype])).toStrictEqual([
      [110, 'Alpha'],
      [110, 'Luminosity'],
      ...Array.from({ length: 6 }, () => [110, undefined]),
    ]);
  });

  it('reads Compatible as Normal, a blend mode array with no recognised name as Normal, and keeps the blend mode when BM is absent', () => {
    const resources = `${STATES.slice(0, -2)}/Compat<</BM/Compatible>>/Unlisted<</BM[/NoSuchMode]>>>>`;
    const { texts } = textRun(
      'BT /F1 10 Tf /Multiply gs /Compat gs (A) Tj /Multiply gs /Unlisted gs (A) Tj /Multiply gs /Half gs (A) Tj ET',
      [GROUP],
      resources,
    );
    // ISO 32000-1:2008, 11.7.4.2: "The Compatible blend mode shall be treated as equivalent to Normal"; 11.6.3 falls back to Normal when no name in the array is recognised.
    expect(texts.map(text => text.state.blendMode)).toStrictEqual(['Normal', 'Normal', 'Multiply']);
  });

  it('composites a group inside a group with the product of their alphas and the outer blend mode', () => {
    const { paints } = run({ content: '/Half gs /Multiply gs /Outer Do', resources: `${STATES}/XObject<</Outer 120 0 R>>` }, [
      GROUP,
      form(
        120,
        '/BBox[0 0 100 100]/Group<</S/Transparency>>/Resources<</ExtGState<</Half<</ca 0.5>>/Scr<</BM/Screen>>>>/XObject<</Inner 121 0 R>>>>',
        '/Half gs /Scr gs /Inner Do',
      ),
      form(121, '/BBox[0 0 100 100]/Group<</S/Transparency>>', '0 0 1 1 re f'),
    ]);
    expect(paints.map(paint => [paint.state.fillAlpha, paint.state.blendMode, paint.state.group])).toStrictEqual([
      [
        1,
        'Normal',
        {
          alpha: 0.25,
          blendMode: 'Multiply',
          softMasked: false,
          transfer: undefined,
          plateGroup: { ...MULTIPLIED_GROUP, blendMode: 'Screen', parent: MULTIPLIED_GROUP },
        },
      ],
    ]);
  });

  it('reports opaque fills of axis-aligned rectangles in page space', () => {
    const { covers } = textRun('1 g 10 20 30 40 re f q 0 1 -1 0 100 0 cm 0 0 10 20 re f Q 0 0 10 10 re B');
    // The quarter turn maps the rectangle 0…10 by 0…20 onto 80…100 by 0…10.
    expect(covers.map(cover => cover.rectangle)).toStrictEqual([
      [10, 20, 40, 60],
      [80, 0, 100, 10],
      [0, 0, 10, 10],
    ]);
  });

  it('flattens curves only for a cover handler', () => {
    const further = [{ paint: () => undefined }, { text: () => undefined }, { draw: () => undefined }, { cover: () => undefined }].map(options => {
      // The two pages are of one length; the curve of the first takes 4,096 chords, each charged 16 bytes, and that of the second 68.
      const [far, near] = ['999999999', '000000100'].map(y => {
        const document = textPdf({ pages: [{ content: `0 0 m 0 ${y} 0 -${y} 0 0 c f` }] });
        return inOperation(() => {
          interpretPageRaw(document, 0, options);
          return currentMeter().used;
        });
      });
      return (far ?? 0) - (near ?? 0);
    });
    expect(further).toStrictEqual([0, 0, 0, 4028 * 16]);
  });

  it('reports a filled rectangle with an m before or after it, which leaves no mark', () => {
    // 8.5.2.1, Table 59: the m of re overrides the one before it, and a trailing m "shall produce no output".
    const covers = ['0 0 5 5 re f', '9 9 m 0 0 5 5 re f', '0 0 5 5 re 9 9 m f'].map(content => textRun(content).covers.map(cover => cover.rectangle));
    expect(covers).toStrictEqual([[[0, 0, 5, 5]], [[0, 0, 5, 5]], [[0, 0, 5, 5]]]);
  });

  it('reports each rectangle of a fill of rectangles that do not overlap', () => {
    const { covers } = textRun('1 g 0 0 5 5 re 5 5 5 5 re f 20 0 5 5 re 20 0 5 5 re f');
    // Rectangles that touch do not overlap; a rectangle drawn twice does.
    expect(covers.map(cover => cover.rectangle)).toStrictEqual([
      [0, 0, 5, 5],
      [5, 5, 10, 10],
    ]);
  });

  it('reports the rectangles of a fill of 64 and none of a fill of 65', () => {
    expect([textRun(`${rectangles(64)} f`).covers.map(cover => cover.rectangle), textRun(`${rectangles(65)} f`).covers]).toStrictEqual([
      Array.from({ length: 64 }, (_, index) => [index * 10, 0, index * 10 + 5, 5]),
      [],
    ]);
  });

  it.each([
    ['wholly outside its clip', 'q 0 0 5 5 re W n 20 20 5 5 re f Q'],
    ['under a clip whose shape is not known', 'q BT /F1 10 Tf 7 Tr (A) Tj ET 20 20 5 5 re f Q'],
    ['in the cell of a coloured tiling pattern', 'q /Pattern cs /Cell scn 20 20 5 5 re f Q'],
    ['in the procedure of a Type 3 glyph', 'BT /T3 10 Tf (a) Tj ET'],
  ])('does not report a fill %s', (_, content) => {
    const { covers } = run({ content: `${content} 0 0 10 10 re f`, resources: '/Font<</F1 101 0 R/T3 130 0 R>>/Pattern<</Cell 112 0 R>>' }, [
      { number: 112, body: streamBody('/PatternType 1/PaintType 1/TilingType 1/BBox[0 0 5 5]/XStep 5/YStep 5/Resources<<>>', '0 0 5 5 re f') },
      {
        number: 130,
        body: '<</Type/Font/Subtype/Type3/FontBBox[0 0 1000 1000]/FontMatrix[0.001 0 0 0.001 0 0]/CharProcs<</a 131 0 R>>/Encoding<</Differences[97/a]>>/FirstChar 97/LastChar 97/Widths[1000]>>',
      },
      { number: 131, body: streamBody('', '1000 0 d0 0 0 500 500 re f') },
    ]);
    // Only the fill that follows, of 0…10 on the page, covers.
    expect(covers.map(cover => cover.rectangle)).toStrictEqual([[0, 0, 10, 10]]);
  });

  it('applies the glyphs a text object adds to the clip to its own stream, not to a form drawn inside it', () => {
    // 9.3.6 applies them at the ET of their text object, which the ET of the form, with no BT before it, does not end.
    const { covers } = run({ content: 'BT /F1 10 Tf 7 Tr (A) Tj /Fm Do ET', resources: '/Font<</F1 101 0 R>>/XObject<</Fm 140 0 R>>' }, [
      form(140, '/BBox[0 0 100 100]', 'ET 0 0 10 10 re f'),
    ]);
    expect(covers.map(cover => cover.rectangle)).toStrictEqual([[0, 0, 10, 10]]);
  });

  it('resets transparency inside a transparency group and records how the group is composited', () => {
    const { covers, paints } = run(
      {
        content: 'q /Half gs /Multiply gs /Group Do /Plain Do Q',
        resources: `${STATES.slice(0, -2)}/Opaque<</ca 1/BM/Normal>>>>/XObject<</Group 120 0 R/Plain 121 0 R>>`,
      },
      [
        GROUP,
        form(120, '/BBox[0 0 100 100]/Group<</S/Transparency>>/Resources<</ExtGState<</Opaque<</ca 1>>>>>>', '0 0 100 100 re f /Opaque gs 0 0 100 100 re f'),
        form(121, '/BBox[0 0 100 100]', '0 0 10 10 re f'),
      ],
    );
    // ISO 32000-1:2008, 8.4.1, Table 52: the blend mode, soft mask and alpha constants are reset "at the beginning of execution of a transparency group XObject", and the group as a whole is composited with the values outside it.
    expect(paints.map(paint => [paint.state.fillAlpha, paint.state.blendMode, paint.state.group])).toStrictEqual([
      [1, 'Normal', { alpha: 0.5, blendMode: 'Multiply', softMasked: false, transfer: undefined, plateGroup: MULTIPLIED_GROUP }],
      [1, 'Normal', { alpha: 0.5, blendMode: 'Multiply', softMasked: false, transfer: undefined, plateGroup: MULTIPLIED_GROUP }],
      [0.5, 'Multiply', { alpha: 1, blendMode: 'Normal', softMasked: false, transfer: undefined, plateGroup: undefined }],
    ]);
    expect(covers).toStrictEqual([]);
  });

  describe('groups that change which plates their content prints on', () => {
    // The fill before the group makes a cover and a paint event.
    const isolated = { parent: undefined, begin: 2, isolated: true, knockout: false, blendMode: 'Normal', additive: false, converted: false };

    it('are the isolated and the knockout ones, and not one that is neither', () => {
      expect([groupOf(''), groupOf('/I false/K false/CS/DeviceRGB'), groupOf('/I true'), groupOf('/K true'), groupOf('/I true/K true')]).toStrictEqual([
        undefined,
        undefined,
        isolated,
        { ...isolated, isolated: false, knockout: true },
        { ...isolated, knockout: true },
      ]);
    });

    // ISO 32000-1:2008, 11.6.6, Table 147, CS. The colours of a group are converted where its space is not that of what it is drawn in, which is the inks of the press for a page that gives none.
    it.each([
      ['/DeviceCMYK', false, false],
      ['/DeviceRGB', true, true],
      ['124 0 R', true, true],
      ['/DeviceGray', true, true],
      ['[/CalRGB<</WhitePoint[1 1 1]>>]', true, true],
      ['[/ICCBased 123 0 R]', true, true],
      ['[/ICCBased 122 0 R]', false, true],
      ['[/Lab<</WhitePoint[1 1 1]>>]', false, true],
      ['/Nothing', false, true],
      ['null', false, false],
    ])('that are isolated and blend in %s are additive: %s, and converted: %s', (space, additive, converted) => {
      expect(groupOf(`/I true/CS ${space}`)).toStrictEqual({ ...isolated, additive, converted });
      // One that is not isolated blends in the space of the page, whatever its CS entry says.
      expect(groupOf(`/K true/CS ${space}`)).toStrictEqual({ ...isolated, isolated: false, knockout: true });
    });

    it('convert DeviceCMYK where a Default space of the group or the page replaces it', () => {
      const converted = groupOf('/I true/CS/DeviceCMYK', { resources: '/ColorSpace<</DefaultCMYK[/ICCBased 122 0 R]>>' });
      expect(converted).toStrictEqual({ ...isolated, converted: true });
    });

    it('blend in the space of the group or the page around them without one of their own, and are not converted in one of three components', () => {
      const [rgbPage, rgb] = [{ page: '<</S/Transparency/CS/DeviceRGB>>' }, { around: '/I true/CS/DeviceRGB' }];
      const outer = { ...isolated, additive: true };
      expect([
        groupOf('/I true', rgbPage),
        groupOf('/I true/CS/DeviceCMYK', rgbPage),
        groupOf('/I true/CS/DeviceRGB', rgbPage),
        groupOf('/I true/CS/DeviceRGB', { page: '<</CS/DeviceRGB>>' }),
        groupOf('/I true/CS/DeviceRGB', { page: '<</S/Transparency/CS[/ICCBased 122 0 R]>>' }),
      ]).toStrictEqual([outer, isolated, outer, { ...outer, converted: true }, { ...outer, converted: true }]);
      const parent = { ...outer, converted: true };
      expect([groupOf('/I true', rgb), groupOf('/I true/CS/DeviceCMYK', rgb), groupOf('', rgb)]).toStrictEqual([
        { ...outer, begin: 4, parent },
        { ...isolated, begin: 4, parent },
        parent,
      ]);
    });

    it('are read for a cover handler alone', () => {
      const groups: Array<unknown> = [];
      const document = textPdf({
        pages: [{ content: '/G Do', resources: '/XObject<</G 120 0 R>>' }],
        objects: [form(120, '/BBox[0 0 100 100]/Group<</S/Transparency/I true>>', '0 0 20 20 re f')],
      });
      interpretPage(document, 0, {
        paint: ({ state }) => {
          groups.push(state.group.plateGroup);
        },
      });
      expect(groups).toStrictEqual([undefined]);
    });
  });

  it.each([
    // ISO 32000-1:2008, 11.7.4.5, Table 149: an overprinting fill of any process space replaces every process plate, but the plate of a DeviceCMYK component of 0 in overprint mode 1 (8.6.7), and one of a Separation or DeviceN space the plates it names at any tint.
    ['0 0 0 0 k', '', 'CMYK', 'no cover'],
    ['0.1 0.2 0.3 0.4 k', 'CMYK', 'CMYK', 'CMYK'],
    ['0.1 0 0 0.4 k', 'CK', 'CMYK', 'CK'],
    // Table 74 allows a component from 0 to 1; Ghostscript 10.05.1 reads one below 0 as 0.
    ['-1 0.1 0 0 k', 'M', 'CMYK', 'M'],
    ['0.5 g', 'K', 'CMYK', 'CMYK'],
    ['1 g', '', 'CMYK', 'CMYK'],
    ['1 0 0 rg', 'CMYK', 'CMYK', 'CMYK'],
    ['1 1 1 rg', '', 'CMYK', 'CMYK'],
    // L* 1 with a* and b* 1 is near black.
    ['/Lab cs 1 1 1 sc', 'CMYK', 'CMYK', 'CMYK'],
    ['/Icc3 cs 0 1 1 sc', 'CMYK', 'CMYK', 'CMYK'],
    // Renderers read an ICCBased space of four components as DeviceCMYK or convert it, and both replace the plates of the components above 0.
    ['/Icc4 cs 0 0 0 1 sc', 'CMYK', 'CMYK', 'K'],
    ['/IndexedRgb cs 0 sc', 'CMYK', 'CMYK', 'CMYK'],
    ['/IndexedCmyk cs 0 sc', 'CMYK', 'CMYK', 'no cover'],
    ['/IndexedSpot cs 0 sc', 'V', 'no cover', 'no cover'],
    ['/Spot cs 1 sc', 'V', 'V', 'V'],
    ['/Spot cs 0 sc', '', 'V', 'V'],
    ['/Mixed cs 1 0 0 sc', 'C', 'CV', 'CV'],
    ['/Mixed cs 0 1 1 sc', 'V', 'CV', 'CV'],
    ['/Black cs 1 sc', 'K', 'K', 'K'],
    // Renderers differ on what an overprinting paint of All replaces.
    ['/All cs 1 sc', 'every plate', 'no cover', 'no cover'],
  ])('reports a fill in %s as putting ink on %s and, overprinting, as replacing %s in overprint mode 0 and %s in mode 1', (colour, inked, mode0, mode1) => {
    const resources =
      '/ExtGState<</O0<</op true/OPM 0>>/O1<</OP true/OPM 1>>/Off<</OP true/op false/OPM 1>>>>/ColorSpace<</Lab[/Lab<</WhitePoint[1 1 1]>>]/Icc3[/ICCBased 112 0 R]/Icc4[/ICCBased 113 0 R]/IndexedRgb[/Indexed/DeviceRGB 0<ffffff>]/IndexedCmyk[/Indexed/DeviceCMYK 0<01010101>]/IndexedSpot[/Indexed 114 0 R 0<ff>]/Spot 114 0 R/Mixed[/DeviceN[/Cyan/Varnish/None]/DeviceCMYK 111 0 R]/Black[/Separation/Black/DeviceCMYK 111 0 R]/All[/Separation/All/DeviceCMYK 111 0 R]>>';
    const objects = [
      { number: 111, body: '<</FunctionType 2/Domain[0 1]/C0[0 0 0 0]/C1[0 1 0 0]/N 1>>' },
      { number: 112, body: streamBody('/N 3', '') },
      { number: 113, body: streamBody('/N 4', '') },
      { number: 114, body: '[/Separation/Varnish/DeviceCMYK 111 0 R]' },
    ];
    const [replaced0, replaced1, knockedOut] = ['O0', 'O1', 'Off'].map(state => {
      const [cover] = run({ content: `${colour} /${state} gs 0 0 10 10 re f`, resources }, objects).covers;
      return cover === undefined ? 'no cover' : `${plateLetters(cover.inks)} for ${plateLetters(cover.replaces)}`;
    });
    const overprinted = (plates: string): string => (plates === 'no cover' ? plates : `${inked} for ${plates}`);
    expect([replaced0, replaced1, knockedOut]).toStrictEqual([overprinted(mode0), overprinted(mode1), `${inked} for every plate`]);
  });

  it('does not report fills in spaces whose colorants are all None', () => {
    const { covers } = run(
      {
        content: 'q /AllNone cs 1 1 sc 0 0 10 10 re f Q q /IndexedNone cs 1 sc 0 0 10 10 re f Q q /SomeNone cs 1 1 sc 10 10 10 10 re f Q 0 0 10 10 re f',
        resources:
          '/ColorSpace<</AllNone[/DeviceN[/None/None]/DeviceGray 111 0 R]/IndexedNone[/Indexed[/Separation/None/DeviceGray 111 0 R]1<00FF>]/SomeNone[/DeviceN[/None/Cyan]/DeviceCMYK 111 0 R]>>',
      },
      [{ number: 111, body: '<</FunctionType 2/Domain[0 1]/C0[0]/C1[1]/N 1>>' }],
    );
    // 8.6.6.5: a DeviceN component named None "shall never be painted", and the others are; an Indexed space paints in its base space (8.6.6.3).
    expect(covers.map(cover => cover.rectangle)).toStrictEqual([
      [10, 10, 20, 20],
      [0, 0, 10, 10],
    ]);
  });

  it(
    'does not report fills that could let what is below show through or that are not rectangles',
    inOperationOf(() => {
      const { covers } = run(
        {
          content: [
            'q /Half gs 0 0 10 10 re f Q',
            'q /Masked gs 0 0 10 10 re f Q',
            'q /Multiply gs 0 0 10 10 re f Q',
            'q /P0 cs /Pat scn 0 0 10 10 re f Q',
            'q /None cs 1 sc 0 0 10 10 re f Q',
            'q 1 1 -1 1 0 0 cm 0 0 10 10 re f Q',
            '0 0 m 10 0 l 0 10 l f 0 0 5 5 re 4 4 5 5 re f 0 0 10 10 re S',
            'q 0 0 5 5 re W n 0 0 10 10 re f Q',
            'q /Listed gs 0 0 50 50 re W n 0 0 10 10 re f Q',
          ],
          resources: `${STATES}/ColorSpace<</P0/Pattern/None[/Separation/None/DeviceGray 111 0 R]>>/Pattern<</Pat 112 0 R>>`,
        },
        [
          GROUP,
          { number: 111, body: '<</FunctionType 2/Domain[0 1]/C0[0]/C1[1]/N 1>>' },
          { number: 112, body: streamBody('/PatternType 1/PaintType 1/TilingType 1/BBox[0 0 5 5]/XStep 5/YStep 5/Resources<<>>', '0 0 5 5 re f') },
        ],
      );
      // Only the fills under clips cover, each with its clip: the part a clip cuts away paints nothing.
      expect(covers.map(cover => [cover.rectangle, cover.clip.classifyPoint(7, 7)])).toStrictEqual([
        [[0, 0, 10, 10], 'outside'],
        [[0, 0, 10, 10], 'inside'],
      ]);
    }),
  );
});

// A transfer function as the object number of the function, the object numbers of an array of four, or `none`.
const transferName = (transfer: PdfDirectObject | undefined): string => {
  if (transfer === undefined) {
    return 'none';
  }
  if (transfer.kind === 'array') {
    return transfer.items.map(item => transferName(item)).join(' ');
  }
  return transfer.kind === 'reference' ? String(transfer.objectNumber) : transfer.kind;
};

const transferOf = ({ state }: PaintEvent): string => transferName(state.transfer);

// The transfer function of the state, and after a slash that of the paint that draws the tiling cell the paint is in.
const transfersOf = ({ state }: PaintEvent): string => `${transferName(state.transfer)}/${transferName(state.group.transfer)}`;

describe('transfer functions', () => {
  // Function 140 inverts and 141 halves; neither is the identity.
  const FUNCTIONS: ReadonlyArray<TestObject> = [
    { number: 140, body: '<</FunctionType 2/Domain[0 1]/C0[1]/C1[0]/N 1>>' },
    { number: 141, body: '<</FunctionType 2/Domain[0 1]/C0[0]/C1[0.5]/N 1>>' },
  ];
  const STATES =
    '/ExtGState<</Inverting<</TR 140 0 R>>/Identity<</TR/Identity>>/Default<</TR 140 0 R/TR2/Default>>/Second<</TR/Identity/TR2 141 0 R>>/Four<</TR[140 0 R 141 0 R 140 0 R 141 0 R]>>/Half<</ca 0.5>>>>';
  const FILL = '0 0 1 1 re f';

  it('keeps the transfer function TR or TR2 sets, TR2 first, other than the identity and the default', () => {
    // ISO 32000-1:2008, 8.4.5, Table 58: TR2 is "Same as TR except that the value may also be the name Default, denoting the transfer function that was in effect at the start of the page. If both TR and TR2 are present in the same graphics state parameter dictionary, TR2 shall take precedence."
    const content = [
      FILL,
      '/Inverting gs',
      FILL,
      'q /Identity gs',
      FILL,
      'Q',
      FILL,
      '/Default gs',
      FILL,
      '/Inverting gs /Second gs',
      FILL,
      '/Four gs',
      FILL,
      '/Half gs',
      FILL,
    ].join(' ');
    const { paints } = run({ content, resources: STATES }, FUNCTIONS);
    expect(paints.map(paint => transferOf(paint))).toStrictEqual(['none', '140', 'none', '140', 'none', '141', '140 141 140 141', '140 141 140 141']);
  });

  it('reads no more objects than before for a caller that does not ask what renderers draw differently', () => {
    // Object 150 does not parse. Checking a family name against the ColorSpace resources, or a resource of a form without Resources against the form drawing it, reads it only for an ambiguous handler, which hears of the form's resource it cannot compare.
    const objects = [
      { number: 150, body: '<zz>' },
      { number: 151, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 10 10]/Resources<</XObject<</B 152 0 R>>/ExtGState 150 0 R>>', '/B Do') },
      { number: 152, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 10 10]', `/S gs ${FILL}`) },
    ];
    const page = { content: `/DeviceGray cs ${FILL} /A Do`, resources: '/ColorSpace<</DeviceGray 150 0 R>>/XObject<</A 151 0 R>>/ExtGState<</S<</ca 1>>>>' };
    const { result } = run(page, objects);
    const differ: Array<string> = [];
    const asked = run(page, objects, { ambiguous: detail => void differ.push(detail) });
    expect([result.complete, result.warnings, asked.result.complete, differ.length]).toStrictEqual([true, [], true, 1]);
  });

  it('keeps a transfer function that cannot be read, without reporting it', () => {
    // Object 150 does not parse; reading it to check for Identity is not a read of the page's content, which stays complete.
    const states = '/ExtGState<</Broken<</TR 150 0 R>>>>';
    const { paints, result } = run({ content: `/Broken gs ${FILL}`, resources: states }, [...FUNCTIONS, { number: 150, body: '<zz>' }]);
    expect([paints.map(paint => transferOf(paint)), result.complete, result.warnings]).toStrictEqual([['150'], true, []]);
  });

  it('paints a shading pattern under the transfer function of its own ExtGState', () => {
    // ISO 32000-1:2008, 8.7.4.1, Table 76: a shading pattern's ExtGState holds "graphics state parameters to be put into effect temporarily while the shading pattern is painted".
    const shading = '<</ShadingType 2/ColorSpace/DeviceGray/Coords[0 0 1 0]/Function<</FunctionType 2/Domain[0 1]/C0[1]/C1[1]/N 1>>>>';
    const patterns = `/Pattern<</Plain<</PatternType 2/Shading ${shading}>>/Inverted<</PatternType 2/Shading ${shading}/ExtGState<</TR 140 0 R>>>>/Reset<</PatternType 2/Shading ${shading}/ExtGState<</TR/Identity>>>>>>`;
    const content = `/Pattern cs /Plain scn ${FILL} /Inverted scn ${FILL} /Inverting gs /Plain scn ${FILL} /Reset scn ${FILL}`;
    const { paints } = run({ content, resources: `${STATES}${patterns}` }, FUNCTIONS);
    // A pattern that resets the transfer function keeps the paint's, which a renderer that does not apply the pattern's ExtGState applies.
    expect(paints.map(paint => transferOf(paint))).toStrictEqual(['none', '140', '140', '140']);
  });

  it('reads a TR or TR2 that refers to no object as absent', () => {
    // ISO 32000-1:2008, 7.3.10: a reference to an object that does not exist is "treated as a reference to the null object", and 7.3.7 reads a null entry as absent.
    const states = '/ExtGState<</Inverting<</TR 140 0 R>>/Missing2<</TR2 199 0 R/TR 141 0 R>>/Missing<</TR 199 0 R>>>>';
    const { paints } = run({ content: `/Inverting gs /Missing gs ${FILL} /Missing2 gs ${FILL}`, resources: states }, FUNCTIONS);
    expect(paints.map(paint => transferOf(paint))).toStrictEqual(['140', '141']);
  });

  const PATTERN: TestObject = {
    number: 142,
    body: streamBody('/PatternType 1/PaintType 1/TilingType 1/BBox[0 0 5 5]/XStep 5/YStep 5/Resources<<>>', '1 g 0 0 5 5 re f'),
  };

  it("draws a tiling cell under its parent stream's initial transfer function, and records the paint's apart", () => {
    // ISO 32000-1:2008, 8.7.3.1 installs "the graphics state that was in effect at the beginning of the pattern's parent content stream" for the cell, as Ghostscript 10.05.1 applies its transfer function; 11.7.5.2 takes the transfer function "in effect at the time of painting the last (topmost) elementary graphics object", the paint whose colour the cell is, as Poppler 25.03 applies it.
    const page = run({ content: `/Inverting gs /Pattern cs /P scn ${FILL}`, resources: `${STATES}/Pattern<</P 142 0 R>>` }, [...FUNCTIONS, PATTERN]);
    // The form begins under 140 and paints the pattern under 141.
    const objects = [
      ...FUNCTIONS,
      PATTERN,
      form(143, `/BBox[0 0 10 10]/Resources<<${STATES}/Pattern<</P 142 0 R>>>>`, `/Second gs /Pattern cs /P scn ${FILL}`),
    ];
    const formed = run({ content: '/Inverting gs /Fm Do', resources: `${STATES}/XObject<</Fm 143 0 R>>` }, objects);
    expect([page.paints.map(paint => transfersOf(paint)), formed.paints.map(paint => transfersOf(paint))]).toStrictEqual([
      ['140/none', 'none/140'],
      ['141/none', '140/141'],
    ]);
  });

  it('draws a form and a glyph procedure under the transfer function where they are drawn, and an annotation appearance under none', () => {
    const glyphFont: TestObject = {
      number: 143,
      body: '<</Type/Font/Subtype/Type3/FontBBox[0 0 1000 1000]/FontMatrix[0.001 0 0 0.001 0 0]/CharProcs<</a 144 0 R>>/Encoding<</Differences[97/a]>>/FirstChar 97/LastChar 97/Widths[1000]/Resources<<>>>>',
    };
    const objects = [
      ...FUNCTIONS,
      glyphFont,
      { number: 144, body: streamBody('', '1000 0 d0 0 0 10 10 re f') },
      form(145, '/BBox[0 0 10 10]/Resources<<>>', FILL),
      annotation(120, '/F 4/AP<</N 145 0 R>>'),
    ];
    const { paints } = run(
      {
        content: '/Inverting gs /Fm Do BT /T3 10 Tf (a) Tj ET',
        resources: `${STATES}/XObject<</Fm 145 0 R>>/Font<</T3 143 0 R>>`,
        entries: '/Annots[120 0 R]',
      },
      objects,
      { annotations: 'printable' },
    );
    expect(paints.map(paint => [paint.context.sources.at(-1)?.kind, transferOf(paint)])).toStrictEqual([
      ['form', '140'],
      ['page', '140'],
      ['type3-glyph', '140'],
      ['annotation', 'none'],
    ]);
  });
});

describe('marked content', () => {
  it('allows 64 nested graphics states and marked-content sequences', () => {
    expect([textRun('q '.repeat(64)).result.warnings, textRun('/Span BMC '.repeat(64)).result.warnings.map(warning => warning.code)]).toStrictEqual([
      [],
      ['marked-content-unbalanced'],
    ]);
  });

  it('limits graphics and marked-content nesting', () => {
    expect(() => textRun('q '.repeat(65))).toThrow(ResourceLimitError);
    expect(() => textRun('q '.repeat(65))).toThrow(expect.objectContaining({ reason: 'graphics-state-depth' }));
    expect(() => textRun('/Span BMC '.repeat(65))).toThrow(ResourceLimitError);
    expect(() => textRun('/Span BMC '.repeat(65))).toThrow(expect.objectContaining({ reason: 'marked-content-depth' }));
  });

  it('attaches inline and named property lists to what is shown inside a sequence', () => {
    const { texts, result } = run({
      content: '/P <</MCID 3>> BDC BT /F1 10 Tf (A) Tj /Span /MC0 BDC (A) Tj EMC ET EMC /Artifact BMC BT /F1 10 Tf (A) Tj ET EMC',
      resources: `${FONT_RESOURCES}/Properties<</MC0<</ActualText(x)>>>>`,
    });
    const tags = texts.map(text => text.markedContent.map(sequence => latin1Text(sequence.tag)));
    expect(tags).toStrictEqual([['P'], ['P', 'Span'], ['Artifact']]);
    const nested = texts.at(1)?.markedContent;
    expect([
      nested?.[0]?.properties?.get(new TextEncoder().encode('MCID')),
      nested?.[1]?.properties?.get(new TextEncoder().encode('ActualText'))?.kind,
    ]).toStrictEqual([{ kind: 'integer', value: 3 }, 'string']);
    expect([texts[0]?.markedContent[0]?.id === nested?.[0]?.id, texts[2]?.markedContent[0]?.properties, result.warnings]).toStrictEqual([true, undefined, []]);
  });

  it('keeps sequences apart from the graphics state stack', () => {
    // 14.6: marked-content and text object pairs must each nest properly, which a sequence opened before q and closed after Q does.
    const { texts } = textRun('q /Span <</ActualText(x)>> BDC Q BT /F1 10 Tf (A) Tj ET EMC');
    expect(texts.map(text => text.markedContent.length)).toStrictEqual([1]);
  });

  it('reports sequences that do not balance', () => {
    const { result } = textRun('EMC /Span BMC');
    expect([result.complete, result.warnings.map(warning => warning.code)]).toStrictEqual([true, ['marked-content-unbalanced', 'marked-content-unbalanced']]);
  });

  it('reports a property list name the resources do not define', () => {
    const { texts, result } = textRun('/Span /Nope BDC BT /F1 10 Tf (A) Tj ET EMC');
    expect([texts[0]?.markedContent.length, result.warnings.map(warning => warning.code)]).toStrictEqual([1, ['resource-missing']]);
  });
});

const internalsWith = (bytes: Uint8Array, maxNesting: number): DocumentInternals => {
  const parts = internalsOf(loadDocument(bytes, { maxNesting }));
  if (parts === undefined) {
    throw new Error('the document has no internals');
  }
  return parts;
};

// A page that draws `count` forms, each drawing the next, and the last one empty.
const formChain = (count: number): Uint8Array => {
  const chain = Array.from({ length: count }, (_, index) =>
    form(110 + index, `/BBox[0 0 1 1]/Resources<</XObject<</Next ${String(111 + index)} 0 R>>>>`, index === count - 1 ? '' : '/Next Do'),
  );
  return textPdfBytes({ pages: [{ content: '/Next Do', resources: '/XObject<</Next 110 0 R>>' }], objects: chain });
};

const sourceKinds = (events: ReadonlyArray<{ readonly context: { readonly sources: ReadonlyArray<{ readonly kind: string }> } }>): Array<string> =>
  events.map(event => event.context.sources.map(source => source.kind).join('/'));

// The bytes charged to interpret a page of three annotations, with a handler for missing appearances, when the first `drawn` draw appearance 130. It names its filter through object 131, padded by a comment of `padding` bytes, and the document keeps no parsed objects, so each decode parses object 131 again.
const sharedAppearanceUsed = (drawn: number, padding: number): number => {
  const annotations = [120, 121, 122].map((number, index) => annotation(number, index < drawn ? '/F 4/AP<</N 130 0 R>>' : '/F 4/AP<</X 130 0 R>>'));
  const bytes = textPdfBytes({
    pages: [{ content: '', entries: '/Annots[120 0 R 121 0 R 122 0 R]' }],
    objects: [
      ...annotations,
      { number: 130, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 50 50]/Filter 131 0 R', `${hex('0 g 0 0 1 1 re f')}>`) },
      { number: 131, body: `/ASCIIHexDecode %${'x'.repeat(padding)}\n` },
    ],
  });
  const document = internalsOf(loadDocument(bytes, { parsedObjectCacheBytes: 0 }));
  if (document === undefined) {
    throw new Error('the document has no internals');
  }
  return withOperation([], { maxProcessedBytes: Number.MAX_SAFE_INTEGER, maxImageBytes: Number.MAX_SAFE_INTEGER }, () => {
    interpretPageRaw(document, 0, { annotations: 'all', missingAppearance: () => undefined });
    return currentMeter().used;
  });
};

describe('forms', () => {
  it(
    'draws a form under its Matrix, clipped to its BBox, with its own resources',
    inOperationOf(() => {
      const { texts } = run({ content: 'q 1 0 0 1 100 100 cm /Fm1 Do Q', resources: '/XObject<</Fm1 110 0 R>>' }, [
        form(110, `/BBox[0 0 50 50]/Matrix[2 0 0 2 0 0]/Resources<<${FONT_RESOURCES}>>`, 'BT /F1 10 Tf 5 5 Td (A) Tj ET'),
      ]);
      // ISO 32000-1:2008, 8.10.1: Do concatenates the form's Matrix with the CTM and clips to the BBox, here 100…200 in page space.
      const [text] = texts;
      expect([text?.state.ctm, text?.state.clip.classifyPoint(150, 150), text?.state.clip.classifyPoint(250, 150), text?.context.sources]).toStrictEqual([
        [2, 0, 0, 2, 100, 100],
        'inside',
        'outside',
        [{ kind: 'page' }, { kind: 'form', reference: { kind: 'reference', objectNumber: 110, generation: 0 } }],
      ]);
    }),
  );

  it('takes the page resources for a form without Resources and restores the state afterwards', () => {
    const { texts, result } = run({ content: '/Fm1 Do BT /F1 10 Tf (A) Tj ET', resources: `${FONT_RESOURCES}/XObject<</Fm1 110 0 R>>` }, [
      form(110, '/BBox[0 0 50 50]', '2 0 0 2 0 0 cm q BT /F1 10 Tf (A) Tj ET'),
    ]);
    expect([texts.map(text => text.state.ctm), result.warnings]).toStrictEqual([
      [
        [2, 0, 0, 2, 0, 0],
        [1, 0, 0, 1, 0, 0],
      ],
      [],
    ]);
  });

  it('keeps marked content open across a form and refuses to close it from inside', () => {
    const { texts, result } = run({ content: '/P <</MCID 0>> BDC /Fm1 Do EMC', resources: `${FONT_RESOURCES}/XObject<</Fm1 110 0 R>>` }, [
      form(110, '/BBox[0 0 50 50]', 'EMC BT /F1 10 Tf (A) Tj ET /Span BMC'),
    ]);
    expect([texts.map(text => text.markedContent.length), result.warnings.map(warning => warning.code)]).toStrictEqual([
      [1],
      ['marked-content-unbalanced', 'marked-content-unbalanced'],
    ]);
  });

  it('does not enter a form already being drawn', () => {
    const { result } = run({ content: '/Fm1 Do', resources: '/XObject<</Fm1 110 0 R>>' }, [
      form(110, '/BBox[0 0 50 50]/Resources<</XObject<</Fm2 111 0 R>>>>', '/Fm2 Do'),
      form(111, '/BBox[0 0 50 50]/Resources<</XObject<</Fm1 110 0 R>>>>', '/Fm1 Do'),
    ]);
    expect([result.complete, result.warnings.map(warning => warning.code)]).toStrictEqual([false, ['content-cycle']]);
  });

  it('counts the operations of a form each time it is drawn and stops at maxOperations', () => {
    const page = { content: '/Fm1 Do /Fm1 Do', resources: '/XObject<</Fm1 110 0 R>>' };
    const objects = [form(110, '/BBox[0 0 50 50]', '0 g 0 0 1 1 re f')];
    expect([run(page, objects).result.operations, run(page, objects, { maxOperations: 8 }).result.complete]).toStrictEqual([8, true]);
    expect(() => run(page, objects, { maxOperations: 7 })).toThrow(ResourceLimitError);
    expect(() => run(page, objects, { maxOperations: 7 })).toThrow(expect.objectContaining({ reason: 'max-operations' }));
  });

  it('counts the content bytes of a form each time it is drawn and stops at maxContentBytes', () => {
    // About 1 MB of comment, which produces no operations for maxOperations to count: the page's 40 bytes and five times the form's 1,000,005 make 5,000,065.
    const page = { content: '/Fm1 Do\n'.repeat(5), resources: '/XObject<</Fm1 110 0 R>>' };
    const objects = [form(110, '/BBox[0 0 50 50]', `%${'x'.repeat(1_000_000)}\n0 g`)];
    expect([run(page, objects).result.operations, run(page, objects, { maxContentBytes: 5_000_065 }).result.complete]).toStrictEqual([10, true]);
    expect(() => run(page, objects, { maxContentBytes: 5_000_064 })).toThrow(ResourceLimitError);
    expect(() => run(page, objects, { maxContentBytes: 5_000_064 })).toThrow(expect.objectContaining({ reason: 'max-content-bytes' }));
  });

  it('stops at forms nested deeper than maxNesting', () => {
    // The page draws 7 forms, each inside the one before.
    const bytes = formChain(7);
    expect(() => interpretPage(internalsWith(bytes, 6), 0)).toThrow(ResourceLimitError);
    expect(() => interpretPage(internalsWith(bytes, 6), 0)).toThrow(expect.objectContaining({ reason: 'max-nesting' }));
    expect(interpretPage(internalsWith(bytes, 7), 0).warnings).toStrictEqual([]);
  });

  it('limits recursive content execution to 64 streams when maxNesting is raised', () => {
    expect(interpretPage(internalsWith(formChain(64), 200), 0).warnings).toStrictEqual([]);
    expect(() => interpretPage(internalsWith(formChain(65), 200), 0)).toThrow(ResourceLimitError);
    expect(() => interpretPage(internalsWith(formChain(65), 200), 0)).toThrow(expect.objectContaining({ reason: 'content-stream-depth' }));
  });

  describe('decoding a form drawn again', () => {
    // Each decode of the form charges its 33 bytes of ASCIIHexDecode data and its 16 decoded bytes.
    const HEX_FORM = streamBody('/Type/XObject/Subtype/Form/BBox[0 0 50 50]/Filter/ASCIIHexDecode', `${hex('0 g 0 0 1 1 re f')}>`);
    const DECODE = 33 + 16;

    // The bytes charged to interpret a page that draws form 110, `body`, `draws` times, with its content padded by a comment to one length whatever the count.
    const charged = (
      draws: number,
      maxProcessedBytes = Number.MAX_SAFE_INTEGER,
      body = HEX_FORM,
    ): { readonly result: InterpretResult; readonly used: number } => {
      const content = `${'/Fm1 Do\n'.repeat(draws)}%`.padEnd(8200, 'x');
      const document = textPdf({ pages: [{ content, resources: '/XObject<</Fm1 110 0 R>>' }], objects: [{ number: 110, body }] });
      return withOperation([], { maxProcessedBytes, maxImageBytes: Number.MAX_SAFE_INTEGER }, () => {
        const result = interpretPageRaw(document, 0);
        return { result, used: currentMeter().used };
      });
    };

    // `charged` for a form whose data passes through ASCIIHexDecode twice.
    const CHAINED_FORM = streamBody(
      '/Type/XObject/Subtype/Form/BBox[0 0 50 50]/Filter[/ASCIIHexDecode/ASCIIHexDecode]',
      `${hex(`${hex('0 g 0 0 1 1 re f')}>`)}>`,
    );
    const chained = (draws: number, maxProcessedBytes?: number): { readonly result: InterpretResult; readonly used: number } =>
      charged(draws, maxProcessedBytes, CHAINED_FORM);

    it('charges each draw of a form what decoding its data charges, also when it reads the content it keeps', () => {
      const [one, two, three, thousand] = [charged(1).used, charged(2).used, charged(3).used, charged(1000).used];
      expect([two - one, three - two, thousand - three]).toStrictEqual([DECODE, DECODE, 997 * DECODE]);
    });

    it('charges a draw of kept content nothing for the filter object its decode read, nor for the form the cache dropped to read it', () => {
      // Form 110 names its filter through object 111, and the document keeps no parsed objects but the one read last, so each decode reads object 111 again and the next draw parses object 110 again. From the fourth draw on, a draw reads the kept content, so object 110 stays the one read last.
      const content = '/Fm1 Do\n'.repeat(1000);
      const used = (draws: number): number => {
        const bytes = textPdfBytes({
          pages: [{ content: content.slice(0, draws * 8).padEnd(8000, ' '), resources: '/XObject<</Fm1 110 0 R>>' }],
          objects: [
            { number: 110, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 50 50]/Filter 111 0 R', `${hex('0 g 0 0 1 1 re f')}>`) },
            { number: 111, body: '/ASCIIHexDecode' },
          ],
        });
        const document = internalsOf(loadDocument(bytes, { parsedObjectCacheBytes: 0 }));
        if (document === undefined) {
          throw new Error('the document has no internals');
        }
        return withOperation([], { maxProcessedBytes: Number.MAX_SAFE_INTEGER, maxImageBytes: Number.MAX_SAFE_INTEGER }, () => {
          interpretPageRaw(document, 0);
          return currentMeter().used;
        });
      };
      expect(used(1000) - used(3)).toBe(997 * DECODE);
    });

    it('draws a form 1,000 times within the processed bytes of drawing it once and decoding its data 999 times more', () => {
      const budget = charged(1).used + 999 * DECODE;
      const { result } = charged(1000);
      expect([result.operations, charged(1000, budget).result]).toStrictEqual([4000, result]);
      expect(() => charged(1000, budget - 1)).toThrow(ResourceLimitError);
      expect(() => charged(1000, budget - 1)).toThrow(expect.objectContaining({ reason: 'max-processed-bytes' }));
    });

    it('charges a draw of kept content the output of each filter in a chain, the first as well as the last', () => {
      // Each decode charges the form's 67 bytes of data, 128 for each of the two items of Filter, the 33 bytes the first filter outputs and the 16 the second does.
      const each = 67 + 256 + 33 + 16;
      const [one, two, three, four] = [chained(1).used, chained(2).used, chained(3).used, chained(4).used];
      expect([two - one, three - two, four - three]).toStrictEqual([each, each, each]);
      const budget = one + 999 * each;
      expect(chained(1000, budget).result).toStrictEqual(chained(1000).result);
      expect(() => chained(1000, budget - 1)).toThrow(ResourceLimitError);
      expect(() => chained(1000, budget - 1)).toThrow(expect.objectContaining({ reason: 'max-processed-bytes' }));
    });

    it("throws the budget's error when the processed bytes run out in the decode that keeps a form's content", () => {
      // The second draw decodes the form and keeps its content: from what the first draw leaves to one byte under what the second charges, the budget runs out in that decode, in its data or in its output.
      const first = charged(1).used;
      expect(charged(2, first + DECODE).result).toStrictEqual(charged(2).result);
      for (let budget = first; budget < first + DECODE; budget += 1) {
        expect(() => charged(2, budget)).toThrow(ResourceLimitError);
        expect(() => charged(2, budget)).toThrow(expect.objectContaining({ reason: 'max-processed-bytes' }));
      }
    });

    it('draws each of two forms in its own content however they alternate', () => {
      const { paints } = run({ content: '/A Do /B Do /A Do /B Do /A Do /B Do', resources: '/XObject<</A 110 0 R/B 111 0 R>>' }, [
        form(110, '/BBox[0 0 50 50]/Filter/ASCIIHexDecode', `${hex('0.25 g 0 0 1 1 re f')}>`),
        form(111, '/BBox[0 0 50 50]/Filter/ASCIIHexDecode', `${hex('0.75 g 0 0 1 1 re f')}>`),
      ]);
      expect(paints.map(paint => paint.colorSpaces[0]?.components)).toStrictEqual([[0.25], [0.75], [0.25], [0.75], [0.25], [0.75]]);
    });

    it('reports a form that cannot be decoded each time it is drawn', () => {
      const { result } = run({ content: '/Fm1 Do /Fm1 Do /Fm1 Do', resources: '/XObject<</Fm1 110 0 R>>' }, [
        form(110, '/BBox[0 0 50 50]/Filter/FlateDecode', 'not deflate'),
      ]);
      expect([result.complete, result.warnings.map(warning => warning.code)]).toStrictEqual([
        false,
        ['content-unreadable', 'content-unreadable', 'content-unreadable'],
      ]);
    });

    // With a handler for missing appearances, an appearance is decoded before it is drawn, to tell whether it can be.
    it.each([
      ['without', {}],
      ['with', { missingAppearance: () => undefined }],
    ] as const)(
      'charges each annotation that draws a shared appearance what decoding its data charges, %s a handler for missing appearances',
      (_name, handlers) => {
        // Every page has three annotations, of which the first `drawn` draw the appearance; the others, of the same length, have no normal appearance.
        const usedFor = (drawn: number): number => {
          const annotations = [120, 121, 122].map((number, index) => annotation(number, index < drawn ? '/F 4/AP<</N 130 0 R>>' : '/F 4/AP<</X 130 0 R>>'));
          const document = textPdf({
            pages: [{ content: '', entries: '/Annots[120 0 R 121 0 R 122 0 R]' }],
            objects: [...annotations, { number: 130, body: HEX_FORM }],
          });
          return withOperation([], { maxProcessedBytes: Number.MAX_SAFE_INTEGER, maxImageBytes: Number.MAX_SAFE_INTEGER }, () => {
            interpretPageRaw(document, 0, { annotations: 'all', ...handlers });
            return currentMeter().used;
          });
        };
        const [one, two, three] = [usedFor(1), usedFor(2), usedFor(3)];
        expect([two - one, three - two]).toStrictEqual([DECODE, DECODE]);
      },
    );

    it('charges the third annotation that draws a shared appearance nothing for the filter object its decode read, with a handler for missing appearances', () => {
      // The third annotation draws the content the second kept, so its charge does not depend on the padding, which the two decodes before it each charge.
      expect([sharedAppearanceUsed(3, 10_000) - sharedAppearanceUsed(2, 10_000), sharedAppearanceUsed(2, 10_000) - sharedAppearanceUsed(2, 0)]).toStrictEqual([
        sharedAppearanceUsed(3, 0) - sharedAppearanceUsed(2, 0),
        20_000,
      ]);
    });
  });
});

// One page of the content and resources given, with the fonts above and `objects`.
const onePage = (content: string, objects: ReadonlyArray<TestObject>, resources: string): DocumentInternals =>
  textPdf({ pages: [{ content, resources }], objects: [...FONTS, ...objects] });

describe('forms run once for each state', () => {
  it.each([
    ['select', { select: () => undefined }],
    ['text', { text: () => undefined }],
    ['cover', { cover: () => undefined }],
    ['fontKey', { fontKey: () => undefined }],
    ['glyph', { glyph: () => undefined }],
  ] satisfies ReadonlyArray<[string, InterpretOptions]>)(
    'refuses once-per-state with a %s handler, whose events a skipped draw would drop',
    (_name, handlers) => {
      const document = onePage('', [], '');
      expect(() => interpretPage(document, 0, { ...handlers, forms: 'once-per-state' })).toThrow(InvalidArgumentError);
      expect(interpretPage(document, 0, { ...handlers, forms: 'every-draw' }).complete).toBe(true);
    },
  );

  it('refuses a forms mode outside its type', () => {
    expect(() => interpretPage(onePage('', [], ''), 0, Object.fromEntries([['forms', 'twice']]))).toThrow(InvalidArgumentError);
  });

  it.each(['every-draw', 'once-per-state'] as const)(
    'counts the paints of a skipped draw for the tiling cell and the glyph procedure it is in, as running it does (%s)',
    forms => {
      // The cell of pattern 110 and the d0 procedure of glyph a each draw form 111 twice, and the page paints the pattern and shows the glyph twice each.
      const document = onePage(
        `/Pattern cs /P scn 0 0 10 10 re f 0 0 10 10 re f BT /T3 10 Tf (aa) Tj ET`,
        [
          {
            number: 110,
            body: streamBody('/PatternType 1/PaintType 1/TilingType 1/BBox[0 0 5 5]/XStep 5/YStep 5/Resources<</XObject<</F 111 0 R>>>>', '/F Do /F Do'),
          },
          form(111, '/BBox[0 0 5 5]/Resources<<>>', '0 0 1 rg 0 0 5 5 re f'),
          {
            number: 112,
            body: '<</Type/Font/Subtype/Type3/FontBBox[0 0 1000 1000]/FontMatrix[0.001 0 0 0.001 0 0]/CharProcs<</a 113 0 R>>/Encoding<</Differences[97/a]>>/FirstChar 97/LastChar 97/Widths[1000]/Resources<</XObject<</F 111 0 R>>>>>>',
          },
          { number: 113, body: streamBody('', '1000 0 d0 /F Do /F Do') },
        ],
        '/Pattern<</P 110 0 R>>/Font<</T3 112 0 R>>',
      );
      const drawn: Array<readonly [number, number]> = [];
      let paints = 0;
      interpretPage(document, 0, {
        forms,
        paint: () => {
          paints++;
          return undefined;
        },
        drawn: event => {
          drawn.push([event.paints, event.visiblePaints]);
          return undefined;
        },
      });
      expect([drawn, paints]).toStrictEqual([
        [
          [2, 2],
          [2, 2],
          [2, 2],
          [2, 2],
        ],
        forms === 'every-draw' ? 2 + 8 + 2 : 2 + 2 + 2,
      ]);
    },
  );
});

describe('patterns', () => {
  const PATTERNS = '/ColorSpace<</RGBPattern[/Pattern/DeviceRGB]>>/Pattern<</Coloured 110 0 R/Uncoloured 111 0 R/Shaded 112 0 R>>';
  const OBJECTS: ReadonlyArray<TestObject> = [
    {
      number: 110,
      body: streamBody(
        `/PatternType 1/PaintType 1/TilingType 1/BBox[0 0 5 5]/XStep 5/YStep 5/Matrix[1 0 0 1 10 10]/Resources<<${FONT_RESOURCES}>>`,
        '1 0 0 rg 0 0 5 5 re f BT /F1 1 Tf (A) Tj ET',
      ),
    },
    { number: 111, body: streamBody('/PatternType 1/PaintType 2/TilingType 1/BBox[0 0 5 5]/XStep 5/YStep 5/Resources<<>>', '0 0 1 rg 0 0 5 5 re f') },
    { number: 112, body: '<</PatternType 2/Shading<</ShadingType 2/ColorSpace/DeviceCMYK/Coords[0 0 1 0]/Function 113 0 R>>>>' },
    { number: 113, body: '<</FunctionType 2/Domain[0 1]/C0[0 0 0 0]/C1[1 1 1 1]/N 1>>' },
  ];

  it('paints a coloured tiling pattern cell in pattern space, whatever the CTM at the paint', () => {
    const { paints, texts } = run({ content: '2 0 0 2 0 0 cm /Pattern cs /Coloured scn 0 0 10 10 re f', resources: PATTERNS }, OBJECTS);
    // 8.7.2: the pattern matrix maps to "the default coordinate system of the pattern’s parent content stream", the page's here.
    expect([paintSpaces(paints), sourceKinds(paints), texts.map(text => text.state.ctm)]).toStrictEqual([
      ['fill:Pattern', 'fill:DeviceRGB', 'text:DeviceRGB'],
      ['page', 'page/tiling-pattern', 'page/tiling-pattern'],
      [[1, 0, 0, 1, 10, 10]],
    ]);
  });

  it('paints an uncoloured tiling pattern in the base space, ignoring the colour operators of its cell', () => {
    const { paints, selects } = run({ content: '/RGBPattern cs 0 1 0 /Uncoloured scn 0 0 10 10 re f', resources: PATTERNS }, OBJECTS);
    expect([paintSpaces(paints), paints.map(paint => paint.colorSpaces.at(-1)?.components), paints.map(paint => paint.context.colour)]).toStrictEqual([
      ['fill:Pattern,DeviceRGB', 'fill:DeviceRGB'],
      [
        [0, 1, 0],
        [0, 1, 0],
      ],
      ['used', 'uncolored-pattern'],
    ]);
    expect(selects.map(select => select.context.colour)).toStrictEqual(['used', 'uncolored-pattern']);
  });

  it("starts a coloured cell from the state at the beginning of the pattern's parent content stream and applies its colours, wherever the pattern paints", () => {
    const plain = streamBody('/PatternType 1/PaintType 1/TilingType 1/BBox[0 0 5 5]/XStep 5/YStep 5/Resources<<>>', '0 0 5 5 re f');
    const glyphFont =
      '<</Type/Font/Subtype/Type3/FontBBox[0 0 1000 1000]/FontMatrix[0.001 0 0 0.001 0 0]/CharProcs<</a 121 0 R>>/Encoding<</Differences[97/a]>>/FirstChar 97/LastChar 97/Widths[1000]>>';
    const objects: Array<TestObject> = [
      { number: 115, body: plain },
      form(116, '/BBox[0 0 10 10]', '0 0 10 10 re f'),
      { number: 120, body: glyphFont },
      { number: 121, body: streamBody('', '1000 0 0 0 750 750 d1 0 0 750 750 re f') },
    ];
    const resources = '/Pattern<</Plain 115 0 R>>/XObject<</Fm 116 0 R>>/Font<</T3 120 0 R>>';
    const { paints, result } = run({ content: '/Pattern cs /Plain scn /Fm Do BT /T3 10 Tf (a) Tj ET', resources }, objects);
    // The form's fill, the text and the d1 glyph's fill each paint the cell. 8.7.3.1: the cell is painted after the reader "Installs the graphics state that was in effect at the beginning of the pattern’s parent content stream", the page's, whose fill colour is DeviceGray.
    const cells = paints.filter(paint => paint.context.sources.at(-1)?.kind === 'tiling-pattern');
    expect([result.warnings, cells.map(paint => `${paintSpaces([paint]).join(',')} ${paint.context.colour}`)]).toStrictEqual([
      [],
      ['fill:DeviceGray used', 'fill:DeviceGray used', 'fill:DeviceGray used'],
    ]);
  });

  describe('transparency of a tiling cell', () => {
    const cell = streamBody('/PatternType 1/PaintType 1/TilingType 1/BBox[0 0 5 5]/XStep 5/YStep 5/Resources<<>>', '0 0 5 5 re f');
    const states = '/ExtGState<</Clear<</ca 0>>/Opaque<</ca 1/CA 1>>/NoStroke<</ca 1/CA 0>>/Mask<</BM/Multiply/SMask<</S/Luminosity/G 130 0 R>>>>>>';
    const objects: Array<TestObject> = [
      { number: 115, body: cell },
      { number: 116, body: cell },
      form(120, `/BBox[0 0 10 10]/Resources<</Pattern<</P 115 0 R>>${states}>>`, '/Opaque gs /Pattern cs /P scn 0 0 10 10 re f'),
      form(121, '/BBox[0 0 10 10]/Group<</S/Transparency>>/Resources<</Pattern<</P 115 0 R>>>>', '/Pattern cs /P scn 0 0 10 10 re f'),
      form(130, '/BBox[0 0 10 10]/Group<</S/Transparency/CS/DeviceGray>>', '1 g 0 0 10 10 re f'),
    ];
    const resources = `/Pattern<</P 115 0 R/Q 116 0 R>>/XObject<</Fm 120 0 R/G 121 0 R>>${states}`;
    // The cell's own transparency parameters, then how its group is composited, for each paint the cell makes.
    const cells = (content: string): Array<unknown> =>
      run({ content, resources }, objects)
        .paints.filter(paint => paint.context.sources.at(-1)?.kind === 'tiling-pattern')
        .map(({ state }) => [state.fillAlpha, state.strokeAlpha, state.blendMode, state.softMask, state.group]);

    // ISO 32000-1:2008, 11.6.7: in the cell "those parameters related to transparency (blend mode, soft mask, and alpha constant) shall be initialized to their standard default values", and the result is painted "subject to the values of the graphics state parameters in effect at the time".
    it('composites the cell at the alpha of the paint, not of the stream that chose the pattern', () => {
      // The form starts at ca 0 and paints the pattern after setting ca 1.
      expect(cells('/Clear gs /Fm Do')).toStrictEqual([
        [1, 1, 'Normal', undefined, { alpha: 1, blendMode: 'Normal', softMasked: false, transfer: undefined, plateGroup: undefined }],
      ]);
    });

    it('composites the cell of a paint in a transparency group drawn at alpha 0 at alpha 0', () => {
      expect(cells('/Clear gs /G Do')).toStrictEqual([
        [1, 1, 'Normal', undefined, { alpha: 0, blendMode: 'Normal', softMasked: false, transfer: undefined, plateGroup: undefined }],
      ]);
    });

    it('composites the cells of a fill and stroke at the fill alpha and the stroke alpha', () => {
      expect(cells('/NoStroke gs /Pattern cs /P scn /Pattern CS /Q SCN 0 0 10 10 re B')).toStrictEqual([
        [1, 1, 'Normal', undefined, { alpha: 1, blendMode: 'Normal', softMasked: false, transfer: undefined, plateGroup: undefined }],
        [1, 1, 'Normal', undefined, { alpha: 0, blendMode: 'Normal', softMasked: false, transfer: undefined, plateGroup: undefined }],
      ]);
    });

    it('composites the cell with the blend mode and soft mask of the paint, and resets them inside it', () => {
      expect(cells('/Pattern cs /P scn /Mask gs 0 0 10 10 re f')).toStrictEqual([
        [1, 1, 'Normal', undefined, { alpha: 1, blendMode: 'Multiply', softMasked: true, transfer: undefined, plateGroup: undefined }],
      ]);
    });
  });

  it("says which of the operation's own spaces each space a pattern paints in comes from", () => {
    const { paints } = run(
      { content: '/Pattern cs /Shaded scn /RGBPattern CS 0 1 0 /Uncoloured SCN 0 0 10 10 re B 0 0 10 10 re f', resources: PATTERNS },
      OBJECTS,
    );
    expect(paints.map(paint => [paintSpaces([paint]).join(','), paint.spaceOf])).toStrictEqual([
      ['fill-stroke:Pattern,Pattern,DeviceCMYK,DeviceRGB', [0, 1, 0, 1]],
      ['fill:DeviceRGB', [0]],
      ['fill:Pattern,DeviceCMYK', [0, 0]],
    ]);
  });

  it('paints image masks in a pattern colour', () => {
    const { paints } = run({ content: '/Pattern cs /Shaded scn /Im Do BI /W 1 /H 1 /IM true ID \u0000 EI', resources: `${PATTERNS}/XObject<</Im 114 0 R>>` }, [
      ...OBJECTS,
      { number: 114, body: streamBody('/Type/XObject/Subtype/Image/Width 1/Height 1/ImageMask true', '\u0000') },
    ]);
    // 8.9.5, Table 89, ImageMask: "unmasked areas shall be painted using the current nonstroking colour", which may be a pattern.
    expect(paintSpaces(paints)).toStrictEqual(['image-mask:Pattern,DeviceCMYK', 'inline-image-mask:Pattern,DeviceCMYK']);
  });
});

describe('glyph procedures of Type 3 fonts', () => {
  const TYPE3_FONT =
    '<</Type/Font/Subtype/Type3/FontBBox[0 0 1000 1000]/FontMatrix[0.001 0 0 0.001 0 0]/CharProcs<</a 111 0 R/b 112 0 R>>/Encoding<</Differences[97/a/b]>>/FirstChar 97/LastChar 98/Widths[1000 1000]>>';
  const TYPE3: ReadonlyArray<TestObject> = [
    {
      number: 110,
      body: TYPE3_FONT,
    },
    { number: 111, body: streamBody('', '1000 0 d0 1 0 0 rg 0 0 500 500 re f') },
    { number: 112, body: streamBody('', '1000 0 0 0 750 750 d1 /CS1 cs 0 0 750 750 re f BT /F1 10 Tf (A) Tj ET') },
  ];

  it('draws each glyph under the font matrix and the text space, with d1 glyphs in the text colour', () => {
    const { paints, selects, texts } = run(
      { content: 'BT /T3 10 Tf 1 1 0 rg (ab) Tj ET', resources: `/Font<</T3 110 0 R/F1 101 0 R>>/ColorSpace<</CS1/DeviceCMYK>>` },
      TYPE3,
    );
    // 9.6.5: the glyph's CTM is "the concatenation of the font matrix … and the text space that was in effect at the time the text-showing operator was invoked".
    // Table 113: before each glyph, a text event in no space for the d0 glyph a, which paints itself, and in the text colour for the d1 glyph b, whose description gives only its shape.
    expect(paints.map(paint => [paint.kind, paint.context.colour, paint.state.ctm, paint.colorSpaces[0]?.components])).toStrictEqual([
      ['text', 'used', [1, 0, 0, 1, 0, 0], undefined],
      ['fill', 'used', [0.01, 0, 0, 0.01, 0, 0], [1, 0, 0]],
      ['text', 'used', [1, 0, 0, 1, 0, 0], [1, 1, 0]],
      ['fill', 'd1-glyph', [0.01, 0, 0, 0.01, 10, 0], [1, 1, 0]],
      ['text', 'd1-glyph', [0.01, 0, 0, 0.01, 10, 0], [1, 1, 0]],
    ]);
    // A glyph procedure's own text is not text of the page, and its resources fall back to the page's (Table 112, Resources).
    expect([texts.length, sourceKinds(selects), selects.map(select => select.context.colour)]).toStrictEqual([
      1,
      ['page', 'page/type3-glyph', 'page/type3-glyph'],
      ['used', 'used', 'd1-glyph'],
    ]);
  });

  it('names a direct font in the resources of a Type 3 font after the Type 3 font', () => {
    const DIRECT = '/Resources<</Font<</F9<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>>>>>';
    const { paints } = run({ content: 'BT /T3 10 Tf (ab) Tj ET', resources: '/Font<</T3 110 0 R>>' }, [
      {
        number: 110,
        body: `<</Type/Font/Subtype/Type3/FontBBox[0 0 1000 1000]/FontMatrix[0.001 0 0 0.001 0 0]/CharProcs<</a 111 0 R/b 112 0 R>>/Encoding<</Differences[97/a/b]>>/FirstChar 97/LastChar 98/Widths[1000 1000]${DIRECT}>>`,
      },
      { number: 111, body: streamBody('', '1000 0 d0 BT /F9 1 Tf (A) Tj ET') },
      { number: 112, body: streamBody('', '1000 0 d0 BT /F9 1 Tf (A) Tj ET') },
    ]);
    // The font model's key names a direct font by the nearest indirect object holding its resource dictionary, here the Type 3 font 110.
    expect(paints.filter(paint => paint.context.sources.length > 1).map(paint => paint.state.font?.selection.key)).toStrictEqual([
      'direct:110.0:4639',
      'direct:110.0:4639',
    ]);
  });

  it('reports a pattern chosen in a d1 glyph procedure, whose colour operators are ignored', () => {
    const { selects, paints } = run({ content: 'BT /T3 10 Tf (b) Tj ET', resources: '/Font<</T3 110 0 R>>/Pattern<</Shaded 120 0 R>>' }, [
      { number: 110, body: TYPE3_FONT.replace('/b 112 0 R', '/b 113 0 R') },
      { number: 113, body: streamBody('', '1000 0 0 0 750 750 d1 /Pattern cs /Shaded scn 0 0 750 750 re f') },
      { number: 120, body: '<</PatternType 2/Shading<</ShadingType 2/ColorSpace/DeviceCMYK/Coords[0 0 1 0]/Function 121 0 R>>>>' },
      { number: 121, body: '<</FunctionType 2/Domain[0 1]/C0[0 0 0 0]/C1[1 1 1 1]/N 1>>' },
    ]);
    const ignored = selects.filter(select => select.context.colour === 'd1-glyph');
    expect([
      ignored.map(select => spaceName(select.use)),
      ignored.map(select => select.use.pattern?.reference?.objectNumber),
      paintSpaces(paints),
    ]).toStrictEqual([
      ['Pattern', 'Pattern'],
      [undefined, 120],
      ['text:DeviceGray', 'fill:DeviceGray'],
    ]);
  });

  it.each([
    [0, 'inside'],
    [1, 'inside'],
    [2, 'inside'],
    [4, 'unknown'],
    [5, 'unknown'],
    [6, 'unknown'],
    [7, 'unknown'],
  ] as const)('draws the glyph procedures in render mode %i with the fill colour, the clip then %s', (mode, clip) => {
    const { paints } = run({ content: `BT /T3 10 Tf ${String(mode)} Tr 1 0 0 rg 0 0 0 1 K (a) Tj ET 20 20 5 5 re f`, resources: '/Font<</T3 110 0 R>>' }, [
      { number: 110, body: TYPE3_FONT },
      { number: 111, body: streamBody('', '1000 0 0 0 750 750 d1 0 0 750 750 re f') },
    ]);
    // ISO 32000-1:2008, 9.3.6: "Only a value of 3 for text rendering mode shall have any effect on text displayed in a Type 3 font"; the glyph outlines a clipping mode adds are not read, so the clip after ET is unknown in modes 4 to 7.
    expect([paintSpaces(paints), paints.map(paint => paint.state.clip.classifyPoint(22, 22))]).toStrictEqual([
      ['text:DeviceRGB', 'fill:DeviceRGB', 'fill:DeviceRGB'],
      ['inside', 'inside', clip],
    ]);
  });

  it('draws no glyph procedures for text that paints nothing', () => {
    const { paints } = run({ content: 'BT /T3 10 Tf 3 Tr (ab) Tj ET', resources: `/Font<</T3 110 0 R/F1 101 0 R>>/ColorSpace<</CS1/DeviceCMYK>>` }, TYPE3);
    expect(paints).toStrictEqual([]);
  });

  it('draws a glyph procedure under the horizontal scaling and the rise of the text space', () => {
    const { paints } = run({ content: 'BT /T3 10 Tf 50 Tz 3 Ts (a) Tj ET', resources: '/Font<</T3 110 0 R>>' }, TYPE3);
    // 9.4.4: text space is [Tfs × Th 0 0 Tfs 0 Trise] × Tm × CTM, here [5 0 0 10 0 3], and the glyph's CTM is the font matrix concatenated with it.
    expect(paints.filter(paint => paint.kind === 'fill').map(paint => paint.state.ctm.map(value => round(value)))).toStrictEqual([[0.005, 0, 0, 0.01, 0, 3]]);
  });

  it('counts text a glyph procedure shows against maxGlyphs with the text of the page', () => {
    const page = { content: 'BT /T3 10 Tf (b) Tj ET', resources: `/Font<</T3 110 0 R/F1 101 0 R>>/ColorSpace<</CS1/DeviceCMYK>>` };
    // The page shows b and the procedure of b shows A with F1: 2 glyphs.
    expect(run(page, TYPE3, { maxGlyphs: 2 }).paints.map(paint => paint.kind)).toStrictEqual(['text', 'fill', 'text']);
    expect(() => run(page, TYPE3, { maxGlyphs: 1 })).toThrow(ResourceLimitError);
    expect(() => run(page, TYPE3, { maxGlyphs: 1 })).toThrow(expect.objectContaining({ reason: 'max-glyphs' }));
    // Page text shown after the procedure has the budget the procedure's text left.
    const after = { ...page, content: 'BT /T3 10 Tf (b) Tj /F1 10 Tf (A) Tj ET' };
    expect(run(after, TYPE3, { maxGlyphs: 3 }).paints.map(paint => paint.kind)).toStrictEqual(['text', 'fill', 'text', 'text']);
    expect(() => run(after, TYPE3, { maxGlyphs: 2 })).toThrow(ResourceLimitError);
    expect(() => run(after, TYPE3, { maxGlyphs: 2 })).toThrow(expect.objectContaining({ reason: 'max-glyphs' }));
  });

  // Font 120 is a Type 3 font whose procedure for a shows aa in Type 3 font 122, whose procedure for a shows AAA in F1.
  const NESTED: ReadonlyArray<TestObject> = [
    {
      number: 120,
      body: '<</Type/Font/Subtype/Type3/FontBBox[0 0 1000 1000]/FontMatrix[0.001 0 0 0.001 0 0]/CharProcs<</a 121 0 R>>/Encoding<</Differences[97/a]>>/FirstChar 97/LastChar 97/Widths[1000]/Resources<</Font<</I 122 0 R>>>>>>',
    },
    { number: 121, body: streamBody('', '1000 0 d0 BT /I 10 Tf (aa) Tj ET') },
    {
      number: 122,
      body: '<</Type/Font/Subtype/Type3/FontBBox[0 0 1000 1000]/FontMatrix[0.001 0 0 0.001 0 0]/CharProcs<</a 123 0 R>>/Encoding<</Differences[97/a]>>/FirstChar 97/LastChar 97/Widths[1000]/Resources<</Font<</F1 101 0 R>>>>>>',
    },
    { number: 123, body: streamBody('', '1000 0 d0 BT /F1 10 Tf (AAA) Tj ET') },
  ];

  it('counts the glyphs of nested glyph procedures each time a procedure runs, on one budget with the page text', () => {
    // The page shows a in font 120 and AAAA in F1: 5 glyphs; the procedure of a shows aa: 2 glyphs; each of those runs the procedure that shows AAA: 6 glyphs. 13 in all.
    const page = { content: 'BT /O 10 Tf (a) Tj /F1 10 Tf (AAAA) Tj ET', resources: '/Font<</O 120 0 R/F1 101 0 R>>' };
    const { paints, texts } = run(page, NESTED, { maxGlyphs: 13 });
    // Each Type 3 glyph is a text paint, 3 in all, and each F1 string one more, 3 in all; only the page's strings are text of the page.
    expect([paints.map(paint => paint.kind), texts.map(text => latin1Text(text.string))]).toStrictEqual([
      ['text', 'text', 'text', 'text', 'text', 'text'],
      ['a', 'AAAA'],
    ]);
    expect(() => run(page, NESTED, { maxGlyphs: 12 })).toThrow(ResourceLimitError);
    expect(() => run(page, NESTED, { maxGlyphs: 12 })).toThrow(expect.objectContaining({ reason: 'max-glyphs' }));
  });

  it('does not enter a glyph procedure that shows its own glyph', () => {
    const { result } = run({ content: 'BT /T3 10 Tf (a) Tj ET', resources: '/Font<</T3 110 0 R>>' }, [
      { number: 110, body: TYPE3_FONT },
      { number: 111, body: streamBody('', '1000 0 d0 BT /T3 1 Tf (a) Tj ET') },
      { number: 112, body: streamBody('', '1000 0 d0') },
    ]);
    expect([result.complete, result.warnings.map(warning => warning.code)]).toStrictEqual([false, ['content-cycle']]);
  });
});

const appearance = (number: number, dictionary: string, box = '[0 0 10 5]'): TestObject =>
  form(number, `/BBox${box}${dictionary}/Resources<<${FONT_RESOURCES}>>`, 'BT /F1 1 Tf (A) Tj ET');
const annotation = (number: number, entries: string): TestObject => ({ number, body: `<</Type/Annot/Subtype/Square/Rect[100 100 200 150]${entries}>>` });

describe('annotations and soft masks', () => {
  const ANNOTATED: TestPage = { content: '', entries: '/Annots[120 0 R 121 0 R 122 0 R]' };
  const OBJECTS: ReadonlyArray<TestObject> = [
    annotation(120, '/F 4/AP<</N 130 0 R>>'),
    annotation(121, '/F 0/AP<</N 131 0 R>>'),
    annotation(122, '/F 4/AS/On/AP<</N<</Off 130 0 R/On 132 0 R>>>>'),
    appearance(130, ''),
    appearance(131, '/Matrix[0 1 -1 0 0 0]'),
    appearance(132, '/Matrix[1 0 0 1 0 0]', '[0 0 20 5]'),
  ];

  it('draws the normal appearances of annotations under the matrix AA of 12.5.5', () => {
    const printable = run(ANNOTATED, OBJECTS, { annotations: 'printable' });
    const all = run(ANNOTATED, OBJECTS, { annotations: 'all' });
    // The box 0…10 by 0…5 maps onto the Rect 100…200 by 100…150; rotated by the Matrix it is −5…0 by 0…10, so A = [20 0 0 5 200 100] and AA = Matrix × A. The On state's box 0…20 by 0…5 maps by [5 0 0 10 100 100].
    expect([run(ANNOTATED, OBJECTS).texts.length, printable.texts.map(text => text.state.ctm)]).toStrictEqual([
      0,
      [
        [10, 0, 0, 10, 100, 100],
        [5, 0, 0, 10, 100, 100],
      ],
    ]);
    expect(all.texts.map(text => [text.state.ctm, text.context.sources])).toStrictEqual([
      [[10, 0, 0, 10, 100, 100], [{ kind: 'annotation', index: 0, printable: true }]],
      [[0, 5, -20, 0, 200, 100], [{ kind: 'annotation', index: 1, printable: false }]],
      [[5, 0, 0, 10, 100, 100], [{ kind: 'annotation', index: 2, printable: true }]],
    ]);
  });

  it.each([
    ['no AP', '/F 4/Rect[100 100 200 150]'],
    ['an AP without N', '/F 4/Rect[100 100 200 150]/AP<</D 130 0 R>>'],
    ['an appearance subdictionary and no AS', '/F 4/Rect[100 100 200 150]/AP<</N<</On 130 0 R>>>>'],
    ['an AS that names no state of the subdictionary', '/F 4/Rect[100 100 200 150]/AS/Off/AP<</N<</On 130 0 R>>>>'],
    ['no Rect', '/F 4/AP<</N 130 0 R>>'],
  ])('draws nothing, warns of nothing and reports the missing appearance of an annotation with %s', (_, entries) => {
    const { texts, missing, result } = run(
      { content: '0 0 1 1 re f', entries: '/Annots[120 0 R]' },
      [{ number: 120, body: `<</Type/Annot/Subtype/Square${entries}>>` }, appearance(130, '')],
      {
        annotations: 'all',
      },
    );
    // The page's fill is event 0 and its cover event 1.
    expect([texts, result.warnings, missing]).toStrictEqual([
      [],
      [],
      [{ index: 0, printable: true, hidden: false, contested: false, reason: 'no-normal-appearance', sequence: 2 }],
    ]);
  });

  it('reports a missing appearance only for an annotation the mode chooses', () => {
    const page: TestPage = { content: '', entries: '/Annots[120 0 R 121 0 R]' };
    const objects = [annotation(120, '/F 0'), annotation(121, '/F 6')];
    // F 6 sets Hidden and Print: it does not print.
    expect([
      run(page, objects).missing,
      run(page, objects, { annotations: 'printable' }).missing,
      run(page, objects, { annotations: 'all' }).missing,
    ]).toStrictEqual([
      [],
      [],
      [
        { index: 0, printable: false, hidden: false, contested: false, reason: 'no-normal-appearance', sequence: 0 },
        { index: 1, printable: false, hidden: false, contested: false, reason: 'no-normal-appearance', sequence: 1 },
      ],
    ]);
  });

  it('reports the missing appearance of an annotation whose normal appearance stream cannot be decoded', () => {
    const { missing, result } = run(
      { content: '', entries: '/Annots[120 0 R]' },
      [annotation(120, '/F 4/AP<</N 130 0 R>>'), { number: 130, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 10 5]/Filter/NoSuchFilter', 'x') }],
      { annotations: 'printable' },
    );
    expect([missing, result.warnings.map(warning => warning.code)]).toStrictEqual([
      [{ index: 0, printable: true, hidden: false, contested: false, reason: 'no-normal-appearance', sequence: 0 }],
      ['content-unreadable'],
    ]);
  });

  it('reads the interactive form only for a handler of missing appearances', () => {
    // An AcroForm that cannot be parsed, and a widget with an appearance.
    const document = textPdf({
      pages: [{ content: '', entries: '/Annots[120 0 R]' }],
      objects: [
        ...FONTS,
        { number: 120, body: '<</Type/Annot/Subtype/Widget/FT/Tx/Rect[100 100 200 150]/F 4/AP<</N 130 0 R>>>>' },
        appearance(130, ''),
        { number: 150, body: '<</Fields[ /NeedAppearances true' },
      ],
      catalog: '/AcroForm 150 0 R',
    });
    const without = interpretPage(document, 0, { annotations: 'printable' });
    const reasons: Array<string> = [];
    const withHandler = interpretPage(document, 0, {
      annotations: 'printable',
      missingAppearance: event => {
        reasons.push(event.reason);
      },
    });
    expect([without.complete, without.warnings, withHandler.complete, withHandler.warnings.map(warning => warning.code), reasons]).toStrictEqual([
      true,
      [],
      false,
      ['content-unreadable'],
      [],
    ]);
  });

  it('reports a widget whose appearance a reader constructs under NeedAppearances, and draws the appearance it has', () => {
    // ISO 32000-1:2008, 12.7.2, Table 218: NeedAppearances is "A flag specifying whether to construct appearance streams and appearance dictionaries for all widget annotations in the document".
    const page: TestPage = { content: '', entries: '/Annots[120 0 R 121 0 R]' };
    const objects = [
      { number: 120, body: '<</Type/Annot/Subtype/Widget/FT/Tx/Rect[100 100 200 150]/F 4/AP<</N 130 0 R>>>>' },
      annotation(121, '/F 4/AP<</N 130 0 R>>'),
      appearance(130, ''),
    ];
    const needed = run(page, objects, { annotations: 'printable' }, '/AcroForm<</Fields[]/NeedAppearances true>>');
    const notNeeded = run(page, objects, { annotations: 'printable' }, '/AcroForm<</Fields[]/NeedAppearances false>>');
    expect([needed.missing, sourceKinds(needed.texts), notNeeded.missing, sourceKinds(notNeeded.texts)]).toStrictEqual([
      [{ index: 0, printable: true, hidden: false, contested: false, reason: 'need-appearances', sequence: 0 }],
      ['annotation', 'annotation'],
      [],
      ['annotation', 'annotation'],
    ]);
  });

  it('reports a widget whose appearance stream cannot be decoded as missing its appearance under NeedAppearances, and one with no appearance as constructed', () => {
    const page: TestPage = { content: '', entries: '/Annots[120 0 R 121 0 R]' };
    const objects = [
      { number: 120, body: '<</Type/Annot/Subtype/Widget/FT/Tx/Rect[100 100 200 150]/F 4/AP<</N 130 0 R>>>>' },
      { number: 121, body: '<</Type/Annot/Subtype/Widget/FT/Tx/Rect[100 100 200 150]/F 4>>' },
      { number: 130, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 10 5]/Filter/NoSuchFilter', 'x') },
    ];
    const { missing, result } = run(page, objects, { annotations: 'printable' }, '/AcroForm<</Fields[]/NeedAppearances true>>');
    expect([missing, result.warnings.map(warning => warning.code)]).toStrictEqual([
      [
        { index: 0, printable: true, hidden: false, contested: false, reason: 'no-normal-appearance', sequence: 0 },
        { index: 1, printable: true, hidden: false, contested: false, reason: 'need-appearances', sequence: 1 },
      ],
      ['content-unreadable'],
    ]);
  });

  it('maps an appearance onto a Rect given by any two opposite corners', () => {
    // ISO 32000-1:2008, 7.9.5: a rectangle is written as "a pair of diagonally opposite corners", here the upper right one first.
    const { texts } = run(
      { content: '', entries: '/Annots[120 0 R]' },
      [{ number: 120, body: '<</Type/Annot/Subtype/Square/F 4/Rect[200 150 100 100]/AP<</N 130 0 R>>>>' }, appearance(130, '')],
      {
        annotations: 'all',
      },
    );
    expect(texts.map(text => text.state.ctm)).toStrictEqual([[10, 0, 0, 10, 100, 100]]);
  });

  it('draws an appearance with no marked-content sequence open, whatever the page leaves open', () => {
    const { texts, result } = run({ content: '/P BMC', entries: '/Annots[120 0 R]' }, [annotation(120, '/F 4/AP<</N 130 0 R>>'), appearance(130, '')], {
      annotations: 'all',
    });
    expect([texts.map(text => text.markedContent), result.warnings.map(warning => warning.code)]).toStrictEqual([[[]], ['marked-content-unbalanced']]);
  });

  it('starts an appearance at the initial text position, wherever the page content leaves it', () => {
    // The page shows a string with no font, after which its text position is unknown, and leaves the text object open; the appearance shows its text with no BT, which would set the matrices to the identity matrix (ISO 32000-1:2008, 9.4.1).
    const { texts } = run(
      { content: 'BT 50 40 Td (A) Tj', entries: '/Annots[120 0 R]' },
      [annotation(120, '/F 4/AP<</N 130 0 R>>'), form(130, `/BBox[0 0 10 5]/Resources<<${FONT_RESOURCES}>>`, '/F1 1 Tf (A) Tj 2 3 Td (A) Tj')],
      { annotations: 'all' },
    );
    expect([positions(texts), texts.flatMap(text => [...text.shown.positionKnown])]).toStrictEqual([
      [
        [0, 0],
        [2, 3],
      ],
      [1, 1],
    ]);
  });

  it('draws a soft-mask group as its own context when a graphics state sets it', () => {
    const { paints } = run({ content: '2 0 0 2 0 0 cm /Masked gs 0 0 1 1 re f', resources: '/ExtGState<</Masked<</SMask<</S/Alpha/G 110 0 R>>>>>>' }, [
      form(110, '/BBox[0 0 10 10]/Group<</S/Transparency>>/Resources<<>>', '0.5 g 0 0 10 10 re f'),
    ]);
    // 11.6.5.2: the mask's coordinates are set by the CTM "at the moment the soft mask is established in the graphics state with the gs operator".
    expect([sourceKinds(paints), paints.map(paint => paint.state.ctm), paints.map(paint => paint.state.softMask === undefined)]).toStrictEqual([
      ['page/soft-mask', 'page'],
      [
        [2, 0, 0, 2, 0, 0],
        [2, 0, 0, 2, 0, 0],
      ],
      [true, false],
    ]);
  });
});

describe('damaged content', () => {
  it('ignores unknown operators with a warning, silently inside BX and EX', () => {
    const { result } = textRun('1 2 foo BX 3 bar EX');
    expect([result.complete, result.operations, result.warnings.map(warning => warning.code)]).toStrictEqual([true, 4, ['unknown-operator']]);
    // The detail names the operator, its offset and its stream.
    expect(result.warnings[0]?.detail).toMatch(/^foo\b.*\boffset 4\b.*\bcontent stream 0$/u);
  });

  it('skips an operator with bad operands and marks the page incomplete', () => {
    const { texts, result } = textRun('2 cm /F1 Tf BT /F1 10 Tf (A) Tj ET');
    expect([texts.length, result.complete, result.warnings.map(warning => warning.code)]).toStrictEqual([1, false, ['bad-operands', 'bad-operands']]);
  });

  it('reports a missing resource and text shown without a font', () => {
    const { result } = textRun('/Nope cs BT (A) Tj /Nope 10 Tf (A) Tj ET');
    expect([result.complete, result.warnings.map(warning => warning.code)]).toStrictEqual([
      false,
      ['resource-missing', 'resource-missing', 'resource-missing', 'resource-missing'],
    ]);
  });

  it('reports content that stops parsing part-way and keeps what came before', () => {
    const { paints, result } = textRun('0 0 10 10 re f (unterminated');
    expect([paints.map(paint => paint.kind), result.complete, result.warnings.map(warning => warning.code)]).toStrictEqual([
      ['fill'],
      false,
      ['content-unreadable'],
    ]);
  });

  // ISO 32000-1:2008, 7.8.3: the content of a page names its resources through the page's Resources.
  it.each([
    ['that is not a dictionary', '[1 2]', 'resource-missing'],
    ['that cannot be parsed', '<</A [ 1 2', 'content-unreadable'],
  ])('reports page Resources %s and goes on painting', (_, body, code) => {
    const { paints, result } = run({ content: '0 0 10 10 re f', entries: '/Resources 120 0 R' }, [{ number: 120, body }]);
    expect([paints.map(paint => paint.kind), result.complete, result.warnings.map(warning => warning.code)]).toStrictEqual([['fill'], false, [code]]);
  });

  it('reports a font whose dictionary parses but whose Widths cannot be read, and goes on', () => {
    const { texts, result } = run({ content: 'BT /Bad 10 Tf (A) Tj /F1 10 Tf (A) Tj ET', resources: '/Font<</F1 101 0 R/Bad 150 0 R>>' }, [
      { number: 150, body: '<</Type/Font/Subtype/Type1/BaseFont/Helvetica/FirstChar 65/LastChar 65/Widths 151 0 R>>' },
      { number: 151, body: '[667 (unterminated' },
    ]);
    expect([texts.map(text => text.font.key), result.complete, result.warnings.map(warning => warning.code)]).toStrictEqual([
      ['101.0'],
      false,
      ['font-unreadable', 'resource-missing'],
    ]);
  });

  it("reports a font's own warnings once however often it is shown", () => {
    const { texts, result } = textRun('BT /U 10 Tf (A) Tj (A) Tj ET', [{ number: 105, body: '<</Type/Font/Subtype/Type1/BaseFont/Unknown>>' }]);
    expect([texts.length, result.complete, result.warnings.map(warning => warning.code)]).toStrictEqual([2, true, ['widths-unknown']]);
  });

  it("reports a font's own warnings once when the font cache drops the font and reads it again", () => {
    // Six fonts of 90,000 values each, which together count more than MAX_FONT_CACHE_BYTES, so that the cache drops U before it is selected again.
    const pads = [110, 111, 112, 113, 114, 115];
    const { texts, result } = run(
      {
        content: `BT /U 10 Tf (A) Tj ${pads.map(number => `/P${String(number)} 10 Tf (A) Tj`).join(' ')} /U 10 Tf (A) Tj ET`,
        resources: `/Font<</U 105 0 R${pads.map(number => `/P${String(number)} ${String(number)} 0 R`).join('')}>>`,
      },
      [
        { number: 105, body: '<</Type/Font/Subtype/Type1/BaseFont/Unknown>>' },
        ...pads.map(number => ({ number, body: `<</Type/Font/Subtype/Type1/BaseFont/Helvetica/Pad[${'0 '.repeat(90_000)}]>>` })),
      ],
    );
    const [first, last] = [texts.at(0), texts.at(-1)];
    expect([first?.font === last?.font, first?.font.key, last?.font.key, shownGlyphs(last), result.warnings.map(warning => warning.code)]).toStrictEqual([
      false,
      '105.0',
      '105.0',
      shownGlyphs(first),
      ['widths-unknown'],
    ]);
  });

  it('names a stream by its index in the Contents array, counting items it skips', () => {
    // The unknown operator is in the second stream read, so the index of that stream and the index of the first stream read differ.
    const document = textPdf({
      pages: [{ entries: '/Contents[null 120 0 R 121 0 R]' }],
      objects: [
        { number: 120, body: streamBody('', '0 g') },
        { number: 121, body: streamBody('', 'foo') },
      ],
    });
    const { warnings } = interpretPage(document, 0);
    expect(warnings.map(warning => warning.code)).toStrictEqual(['unknown-operator']);
    expect(warnings[0]?.detail).toMatch(/\bcontent stream 2$/u);
  });

  it('keeps the first 1,024 warnings in order and counts all further warnings', () => {
    const kept = Array.from({ length: 1024 }, (_, index) => ({
      code: 'unknown-operator',
      detail: `${index % 2 === 0 ? 'z' : 'x'} at offset ${String(index * 2)} of content stream 0`,
    }));
    const content = 'z x '.repeat(512);
    for (const extra of [0, 1, 16_384]) {
      const result = interpretPage(textPdf({ pages: [{ content: content + 'zz '.repeat(extra) }] }), 0);
      expect([result.complete, result.operations, result.warnings, result.droppedWarnings]).toStrictEqual([
        true,
        1024 + extra,
        kept,
        extra === 0 ? undefined : extra,
      ]);
    }
  });

  it('cuts long operator and resource details and forwards the original details to a warning handler', () => {
    const name = 'b'.repeat(600);
    const operator = 'z'.repeat(600);
    const location = ' at offset 0 of content stream 0';
    const atLimit = 'x'.repeat(512 - location.length);
    const pastLimit = `${atLimit}x${location}`;
    const boundary = (token: string): InterpretResult => interpretPage(textPdf({ pages: [{ content: token }] }), 0);
    const document = textPdf({ pages: [{ content: `${operator} /${name} Do` }] });
    const original = [
      { code: 'unknown-operator', detail: `${operator}${location}` },
      { code: 'resource-missing', detail: `Do at offset 1203 of content stream 0: the XObject resource ${name} is not defined` },
    ];
    const seen: Array<InspectWarning> = [];
    const forwarded = interpretPage(document, 0, {
      warning: warning => {
        seen.push(warning);
      },
    });
    const kept = interpretPage(document, 0);
    expect([
      boundary(atLimit).warnings,
      boundary(`${atLimit}x`).warnings,
      kept.warnings,
      seen,
      forwarded.warnings,
      kept.complete,
      forwarded.complete,
    ]).toStrictEqual([
      [{ code: 'unknown-operator', detail: `${atLimit}${location}` }],
      [{ code: 'unknown-operator', detail: `${pastLimit.slice(0, 511)}…` }],
      original.map(({ code, detail }) => ({ code, detail: `${detail.slice(0, 511)}…` })),
      original,
      [],
      false,
      false,
    ]);
  });

  it('cuts an unreadable content detail before a surrogate pair', () => {
    const prefix = 'the content cannot be read further: ';
    const document = textPdf({ pages: [{ content: '0 0 10 10 re f' }] });
    for (const [beforePair, kept] of [
      [509, '😀'],
      [510, ''],
    ] as const) {
      const text = 'x'.repeat(beforePair - prefix.length);
      const { complete, warnings } = interpretPage(document, 0, {
        paint: () => {
          throw new ParseError(`${text}😀yz`, 0);
        },
      });
      expect([complete, warnings]).toStrictEqual([false, [{ code: 'content-unreadable', detail: `${prefix}${text}${kept}…` }]]);
    }
  });

  it('lets an error that is not about unreadable content propagate', () => {
    const failure = new Error('the paint handler failed');
    const document = textPdf({ pages: [{ content: '0 0 10 10 re f' }] });
    let thrown: unknown;
    try {
      interpretPage(document, 0, {
        paint: () => {
          throw failure;
        },
      });
    } catch (error: unknown) {
      thrown = error;
    }
    expect(thrown).toBe(failure);
  });

  it('reports a font object that cannot be parsed and goes on', () => {
    const { texts, result } = run({ content: 'BT /Bad 10 Tf (A) Tj /F1 10 Tf (A) Tj ET', resources: '/Font<</F1 101 0 R/Bad 150 0 R>>' }, [
      { number: 150, body: '<</Type/Font/Subtype/Type1/BaseFont(unterminated' },
    ]);
    expect([texts.length, result.complete, result.warnings.map(warning => warning.code)]).toStrictEqual([1, false, ['content-unreadable', 'resource-missing']]);
  });

  it('reports an object in an object stream whose filter is not supported and goes on', () => {
    const { bytes } = buildPdf([
      {
        xref: 'stream',
        objects: [
          { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
          { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
          { number: 3, body: `<</Type/Page/Parent 2 0 R/MediaBox[0 0 600 800]/Contents 4 0 R/Resources<<${FONT_RESOURCES}/ExtGState<</G 150 0 R>>>>>>` },
          { number: 4, body: streamBody('', '/G gs BT /F1 10 Tf (A) Tj ET') },
          ...FONTS,
        ],
        objectStreams: [{ number: 200, members: [{ number: 150, body: '<</ca 0.5>>' }], dictionary: '/Filter/Foo' }],
        trailer: '/Root 1 0 R',
      },
    ]);
    const texts: Array<TextShowEvent> = [];
    const result = interpretPage(internalsWith(bytes, 256), 0, {
      text: event => {
        texts.push(event);
      },
    });
    expect([texts.length, result.complete, result.warnings.map(warning => warning.code)]).toStrictEqual([1, false, ['content-unreadable']]);
  });

  it('reports content that cannot be decoded', () => {
    const damaged = textPdf({
      pages: [{ resources: FONT_RESOURCES, entries: '/Contents 120 0 R' }],
      objects: [...FONTS, { number: 120, body: streamBody('/Filter/FlateDecode', 'not deflate') }],
    });
    const result = interpretPage(damaged, 0, {});
    expect([result.complete, result.warnings.map(warning => warning.code)]).toStrictEqual([false, ['content-unreadable']]);
  });

  it('refuses a page index that is not a page', () => {
    const document = textPdf({ pages: [{ content: '' }] });
    expect(() => interpretPage(document, 1, {})).toThrow(InvalidArgumentError);
    expect(() => interpretPage(document, -1, {})).toThrow(InvalidArgumentError);
    expect(() => interpretPage(document, 0.5, {})).toThrow(InvalidArgumentError);
  });

  it('refuses an annotations mode it does not know', () => {
    const options: InterpretOptions = {};
    Reflect.set(options, 'annotations', 'bogus');
    expect(() => interpretPage(textPdf({ pages: [{ content: '' }] }), 0, options)).toThrow(InvalidArgumentError);
  });
});

type Six = readonly [number, number, number, number, number, number];

// The product of [a b 0; c d 0; e f 1] matrices written out row by row (ISO 32000-1:2008, 8.3.4), apart from the library's own.
const product = ([a, b, c, d, e, f]: Six, [a2, b2, c2, d2, e2, f2]: Six): Six => [
  a * a2 + b * c2,
  a * b2 + b * d2,
  c * a2 + d * c2,
  c * b2 + d * d2,
  e * a2 + f * c2 + e2,
  e * b2 + f * d2 + f2,
];

// Translations, scalings and quarter turns with small integer entries: every product is exact, and none is singular, so no step hides an earlier one.
const offset = fc.integer({ min: -10, max: 10 });
const factor = fc.constantFrom(-2, -1, 2);
const matrices = fc.oneof(
  fc.tuple(offset, offset).map(([x, y]): Six => [1, 0, 0, 1, x, y]),
  fc.tuple(factor, factor).map(([x, y]): Six => [x, 0, 0, y, 0, 0]),
  fc.constant<Six>([0, 1, -1, 0, 0, 0]),
);
const stackSteps = fc.array(
  fc.oneof(
    fc.constant({ kind: 'q' } as const),
    fc.constant({ kind: 'Q' } as const),
    fc.constant({ kind: 'show' } as const),
    matrices.map(matrix => ({ kind: 'cm', matrix }) as const),
  ),
  { minLength: 12, maxLength: 24 },
);

describe('properties', () => {
  it('shows text under the CTM a stack of q, Q and cm gives', async () => {
    await fc.assert(
      fc.property(stackSteps, steps => {
        const operators: Array<string> = [];
        const expected: Array<Six> = [];
        const saved: Array<Six> = [];
        let ctm: Six = [1, 0, 0, 1, 0, 0];
        for (const step of steps) {
          if (step.kind === 'q') {
            saved.push(ctm);
            operators.push('q');
          } else if (step.kind === 'Q') {
            // Only a Q that has a saved state to restore, so that the sequence balances.
            const restored = saved.pop();
            if (restored !== undefined) {
              ctm = restored;
              operators.push('Q');
            }
          } else if (step.kind === 'cm') {
            ctm = product(step.matrix, ctm);
            operators.push(`${step.matrix.join(' ')} cm`);
          } else {
            expected.push(ctm);
            operators.push('BT /F1 10 Tf (A) Tj ET');
          }
        }
        expect(textRun(operators.join(' ')).texts.map(text => text.state.ctm.map(value => value + 0))).toStrictEqual(
          expected.map(matrix => matrix.map(value => value + 0)),
        );
      }),
    );
  });
});

// `before` distinct names make /CS0 the next distinct name of the page's content: the 128th at 127, the last a stream shares an array for, and the 129th at 128.
const selectedNames = (before: number, handlers: InterpretOptions): Array<string> => {
  const content = `${Array.from({ length: before }, (_, index) => `/P${String(index)} gs`).join(' ')} /CS0 cs /CS0 cs`;
  const document = textPdf({ pages: [{ content, resources: '/ColorSpace<</CS0[/CalGray<</WhitePoint[0.9505 1 1.089]>>]>>' }] });
  const names: Array<Uint8Array | undefined> = [];
  interpretPage(document, 0, {
    ...handlers,
    select: event => {
      names.push(event.use.resourceName);
    },
  });
  return [...names.map(name => (name === undefined ? 'none' : latin1Text(name))), names[0] === names[1] ? 'shared' : 'apart'];
};

describe('names a content stream shares', () => {
  it.each([
    ['without a draw handler', {}],
    ['under a draw handler', { draw: () => undefined }],
  ])('gives equal names one array up to the 128th distinct name of a stream and a name past it an array of its own at each reading, %s', (_name, handlers) => {
    expect([selectedNames(127, handlers), selectedNames(128, handlers)]).toStrictEqual([
      ['CS0', 'CS0', 'shared'],
      ['CS0', 'CS0', 'apart'],
    ]);
  });
});

// A page that shows `content` in F1.
const shows = (content: string): DocumentInternals =>
  textPdf({ pages: [{ content: `BT /F1 10 Tf ${content} ET`, resources: FONT_RESOURCES }], objects: FONTS });

describe('glyphs counted against maxGlyphs', () => {
  // The page shows AA, 2 glyphs, before a nested stream that shows A is run twice: 4 glyphs in all.
  const PAGE_TEXT = 'BT /F1 10 Tf (AA) Tj ET';
  const SHOWS_A = 'BT /F1 1 Tf (A) Tj ET';

  it.each([
    [
      'tiling pattern cell',
      { content: `${PAGE_TEXT} /Pattern cs /P scn 0 0 1 1 re f 0 0 1 1 re f`, resources: `${FONT_RESOURCES}/Pattern<</P 140 0 R>>` },
      [{ number: 140, body: streamBody(`/PatternType 1/PaintType 1/TilingType 1/BBox[0 0 5 5]/XStep 5/YStep 5/Resources<<${FONT_RESOURCES}>>`, SHOWS_A) }],
      {},
    ],
    [
      'annotation appearance',
      { content: PAGE_TEXT, resources: FONT_RESOURCES, entries: '/Annots[120 0 R 121 0 R]' },
      [annotation(120, '/F 4/AP<</N 130 0 R>>'), annotation(121, '/F 4/AP<</N 130 0 R>>'), appearance(130, '')],
      { annotations: 'all' },
    ],
    [
      'soft-mask group',
      { content: `${PAGE_TEXT} /M gs /M gs`, resources: `${FONT_RESOURCES}/ExtGState<</M<</SMask<</S/Alpha/G 131 0 R>>>>>>` },
      [form(131, `/BBox[0 0 10 10]/Group<</S/Transparency>>/Resources<<${FONT_RESOURCES}>>`, SHOWS_A)],
      {},
    ],
  ] as const)('counts the glyphs of a %s each time it is run, on one budget with the page text', (_, page, objects, options) => {
    expect([run(page, objects, { ...options, maxGlyphs: 4 }).result.complete]).toStrictEqual([true]);
    expect(() => run(page, objects, { ...options, maxGlyphs: 3 })).toThrow(ResourceLimitError);
    expect(() => run(page, objects, { ...options, maxGlyphs: 3 })).toThrow(expect.objectContaining({ reason: 'max-glyphs' }));
  });

  it('counts the glyphs of text shown in render mode 3, which paints nothing', () => {
    const page = { content: 'BT /F1 10 Tf 3 Tr (AA) Tj (A) Tj ET', resources: FONT_RESOURCES };
    const { paints, texts } = run(page, [], { maxGlyphs: 3 });
    expect([paints.length, texts.map(text => text.shown.glyphs.length)]).toStrictEqual([0, [2, 1]]);
    expect(() => run(page, [], { maxGlyphs: 2 })).toThrow(ResourceLimitError);
    expect(() => run(page, [], { maxGlyphs: 2 })).toThrow(expect.objectContaining({ reason: 'max-glyphs' }));
  });

  it('counts a two-byte code of a composite font as one glyph, on the page and in a Type 3 glyph procedure', () => {
    // The page shows the codes 0041 and 0042 in an Identity-H font, a in Type 3 font 140, whose procedure shows 0043 and 0044 in that font, and then 0045: 6 glyphs from 11 bytes of strings.
    const objects: ReadonlyArray<TestObject> = [
      {
        number: 140,
        body: '<</Type/Font/Subtype/Type3/FontBBox[0 0 1000 1000]/FontMatrix[0.001 0 0 0.001 0 0]/CharProcs<</a 141 0 R>>/Encoding<</Differences[97/a]>>/FirstChar 97/LastChar 97/Widths[1000]/Resources<</Font<</H 102 0 R>>>>>>',
      },
      { number: 141, body: streamBody('', '1000 0 d0 BT /H 10 Tf <00430044> Tj ET') },
    ];
    const page = { content: 'BT /H 10 Tf <00410042> Tj /T3 10 Tf (a) Tj /H 10 Tf <0045> Tj ET', resources: '/Font<</H 102 0 R/T3 140 0 R>>' };
    expect(run(page, objects, { maxGlyphs: 6 }).texts.map(text => text.shown.glyphs.length)).toStrictEqual([2, 1, 1]);
    expect(() => run(page, objects, { maxGlyphs: 5 })).toThrow(ResourceLimitError);
    expect(() => run(page, objects, { maxGlyphs: 5 })).toThrow(expect.objectContaining({ reason: 'max-glyphs' }));
  });

  it('shows 1,000,000 glyphs without maxGlyphs and refuses one more', () => {
    const string = `(${'A'.repeat(999_999)}) Tj (A) Tj`;
    expect(interpretPage(shows(string), 0).complete).toBe(true);
    expect(() => interpretPage(shows(`${string} (A) Tj`), 0)).toThrow(ResourceLimitError);
    expect(() => interpretPage(shows(`${string} (A) Tj`), 0)).toThrow(expect.objectContaining({ reason: 'max-glyphs' }));
  });
});

// The BaseFont of each font shown by a page whose ExtGState 30 selects the direct font in Font array 33, while the text handler sets `edited` to object 34 after the first show; 34 is a Font array holding Courier.
const shownAfterEdit = (edited: number): Array<string> => {
  const document = textPdf({
    pages: [{ resources: '/ExtGState<</G 30 0 R>>', content: 'BT /G gs (A) Tj ET BT /G gs (A) Tj ET' }],
    objects: [
      { number: 30, body: '<</Font 33 0 R>>' },
      { number: 33, body: '[<</Type/Font/Subtype/Type1/BaseFont/Helvetica>> 12]' },
      { number: 34, body: '[<</Type/Font/Subtype/Type1/BaseFont/Courier>> 12]' },
      { number: 35, body: '1' },
    ],
  });
  const names: Array<string> = [];
  interpretPage(document, 0, {
    fonts: new FontCache(document, undefined, 'least-recently-used'),
    text: event => {
      names.push(event.font.baseFont === undefined ? '' : latin1Text(event.font.baseFont));
      if (names.length === 1) {
        document.objects.set(
          { kind: 'reference', objectNumber: edited, generation: 0 },
          document.objects.get({ kind: 'reference', objectNumber: 34, generation: 0 }),
        );
      }
      return undefined;
    },
  });
  return names;
};

describe('fonts an edit changes during the call', () => {
  it('reads a direct font in an indirect ExtGState Font array again at the next gs after an edit of the array, and not after an edit of another object', () => {
    expect([shownAfterEdit(33), shownAfterEdit(35)]).toStrictEqual([
      ['Helvetica', 'Courier'],
      ['Helvetica', 'Helvetica'],
    ]);
  });
});

describe('reasons of warnings', () => {
  it('gives each warning from a caught error the reason that error carries, and none when it carries none, whether kept or sent to the handler', () => {
    const reported: Array<InspectWarning> = [];
    const handled = unreadableContentInternals();
    interpretPage(handled, 0, {
      optionalContent: new OptionalContent(handled, 'default'),
      warning: warning => {
        reported.push(warning);
      },
    });
    const kept = unreadableContentInternals();
    expect([interpretPage(kept, 0, { optionalContent: new OptionalContent(kept, 'default') }).warnings, reported]).toStrictEqual([
      UNREADABLE_CONTENT_WARNINGS,
      UNREADABLE_CONTENT_WARNINGS,
    ]);
  });
});
