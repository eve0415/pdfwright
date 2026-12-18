import type { StreamBytes } from '../../object/streamBytes.ts';
import type { LayerFilterBudget } from './filterLayers.ts';

import fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { OptionalContent } from '../../content/optionalContent.ts';
import { InvalidArgumentError } from '../../error/invalidArgumentError.ts';
import { ParseError } from '../../error/parseError.ts';
import { ResourceLimitError } from '../../error/resourceLimitError.ts';
import { extractText } from '../../inspect/text/extractText.ts';
import { streamBytesFromSpans } from '../../object/streamBytes.ts';
import { renderPage } from '../../render/renderPage.ts';
import { inOperation } from '../../testing/inOperation.ts';
import { latin1Bytes, latin1Text, streamBody } from '../../testing/pdfBuilder.ts';
import { syntheticTrueType } from '../../testing/syntheticTrueType.ts';
import { textPdfBytes } from '../../testing/textPdf.ts';
import { internalsOf } from '../documentInternals.ts';
import { loadDocument } from '../loadDocument.ts';
import { stopCheck, withOperation } from '../operation.ts';

import { filterLayers, layerFilterBudget } from './filterLayers.ts';

interface Fixture {
  readonly catalog: string;
  readonly resources: string;
  readonly objects: ReadonlyArray<{ readonly number: number; readonly body: string }>;
  readonly size: number;
}

const IMAGE = {
  number: 20,
  body: streamBody('/Type/XObject/Subtype/Image/Width 2/Height 1/ColorSpace/DeviceRGB/BitsPerComponent 8/Filter/ASCIIHexDecode', 'ff000000ff00>'),
};
const FORM = { number: 21, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 64 64]', '0 0 1 rg 0 0 4 4 re f') };
const SHADING = {
  number: 22,
  body: '<</ShadingType 2/ColorSpace/DeviceRGB/Coords[0 0 64 0]/Function<</FunctionType 2/Domain[0 1]/C0[1 0 0]/C1[0 0 1]/N 1>>/Extend[true true]>>',
};
const FONT = { number: 23, body: '<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>' };
// An embedded TrueType font whose A is a 500 by 700 box, and a Type 3 font whose A procedure fills a 600 by 800 box in the fill colour, so that text in either is drawn.
const TRUE_TYPE = [
  { number: 24, body: '<</Type/Font/Subtype/TrueType/BaseFont/Mono/Encoding/WinAnsiEncoding/FirstChar 65/LastChar 65/Widths[500]/FontDescriptor 25 0 R>>' },
  { number: 25, body: '<</Type/FontDescriptor/FontName/Mono/Flags 32/Ascent 800/Descent -200/FontFile2 26 0 R>>' },
  {
    number: 26,
    body: streamBody(
      '',
      latin1Text(syntheticTrueType({ name: 'Mono', glyphs: [{ advance: 500 }, { advance: 500, box: [0, 0, 500, 700] }], characters: [[0x41, 1]] })),
    ),
  },
];
const TYPE3 = [
  {
    number: 27,
    body: '<</Type/Font/Subtype/Type3/FontBBox[0 0 1000 1000]/FontMatrix[0.001 0 0 0.001 0 0]/CharProcs<</A 28 0 R>>/Encoding<</Type/Encoding/Differences[65/A]>>/FirstChar 65/LastChar 65/Widths[1000]/Resources<<>>>>',
  },
  { number: 28, body: streamBody('', '1000 0 d0 0 0 600 800 re f') },
];
// A form that shows text in the TrueType font, in the render mode it inherits.
const TEXT_FORM = { number: 29, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 64 64]/Resources<</Font<</TT 24 0 R>>>>', '/TT 8 Tf (AAA) Tj') };

// A is off and B on in the default configuration, so the kept layer is the second one listed. U is a group OCProperties does not list, C a membership dictionary whose visibility expression hides its content while renderers that ignore VE draw it, Gone names an object that does not exist, and Bad one that cannot be parsed.
const LAYERS: Fixture = {
  catalog: '/OCProperties<</OCGs[10 0 R 11 0 R]/D<</OFF[10 0 R]>>>>',
  resources:
    '/Properties<</A 10 0 R/B 11 0 R/U 12 0 R/C 13 0 R/Gone 99 0 R/Bad 14 0 R>>/XObject<</Im 20 0 R/Fm 21 0 R/FmT 29 0 R/Bad 14 0 R>>/Shading<</Sh 22 0 R>>/Font<</F 23 0 R/TT 24 0 R/T3 27 0 R/Bad 14 0 R>>' +
    '/ExtGState<</S3<</Font[27 0 R 9]>>/STT<</Font[24 0 R 9]>>/Sized<</Font[27 0 R]>>>>',
  objects: [
    { number: 10, body: '<</Type/OCG/Name(A)>>' },
    { number: 11, body: '<</Type/OCG/Name(B)>>' },
    { number: 12, body: '<</Type/OCG/Name(U)>>' },
    { number: 13, body: '<</Type/OCMD/OCGs[11 0 R]/VE[/Not 11 0 R]>>' },
    { number: 14, body: '<</Type/OCG/Name(Bad' },
    IMAGE,
    FORM,
    SHADING,
    FONT,
    ...TRUE_TYPE,
    ...TYPE3,
    TEXT_FORM,
  ],
  size: 64,
};

const documentWith = (content: string, fixture: Fixture) =>
  loadDocument(
    textPdfBytes({
      pages: [{ content, resources: fixture.resources, mediaBox: `0 0 ${String(fixture.size)} ${String(fixture.size)}` }],
      objects: fixture.objects,
      catalog: fixture.catalog,
    }),
  );

const references = (numbers: ReadonlyArray<number>): string => numbers.map(number => `${String(number)} 0 R`).join(' ');

type Limits = Parameters<typeof layerFilterBudget>[1];

// Filters content against the resources and optional content of a document made from `fixture`, read once for every call, counting against `budget`, inside the operation `within` opens.
const filterIn = (fixture: Fixture) => {
  const document = documentWith('', fixture);
  const internals = internalsOf(document);
  if (internals === undefined) {
    throw new Error('the document has no internals');
  }
  return (
    content: StreamBytes,
    unlayered: 'keep' | 'drop' = 'keep',
    budget: LayerFilterBudget = layerFilterBudget('filterLayers', {}),
    within: (run: () => Uint8Array<ArrayBuffer>) => Uint8Array<ArrayBuffer> = inOperation,
  ): string =>
    latin1Text(
      within(() =>
        filterLayers(content, document.page(0).resources(), {
          document: internals,
          optionalContent: new OptionalContent(internals, 'default'),
          unlayered,
          budget,
        }),
      ),
    );
};

const filter = (content: string, unlayered: 'keep' | 'drop' = 'keep', limits: Limits = {}, fixture: Fixture = LAYERS): string =>
  filterIn(fixture)(latin1Bytes(content), unlayered, layerFilterBudget('filterLayers', limits));

const render = (content: string, optionalContent: 'default' | 'ignore', fixture: Fixture = LAYERS) =>
  renderPage(documentWith(content, fixture), 0, { optionalContent, size: { kind: 'fit', width: fixture.size, height: fixture.size } }).rgba;

// The text and origin of each glyph extractText gives for a page with `content`, other than x and y.
const keptGlyphs = (content: string, optionalContent: 'default' | 'ignore') =>
  extractText(documentWith(content, { ...LAYERS, size: 200 }), 0, { optionalContent })
    .glyphs.filter(glyph => glyph.text !== 'x' && glyph.text !== 'y')
    .map(glyph => [glyph.text, ...glyph.origin]);

const PAGE = [
  // A hidden fill and a kept fill: the colour set in the hidden layer stays.
  '/OC /A BDC 1 0 0 rg 0 0 30 10 re f EMC',
  '/OC /B BDC 0 0 1 rg 0 40 10 20 re f EMC',
  // A hidden stroke and a kept stroke, the line width set in the hidden layer staying.
  '/OC /A BDC 3 w 5 5 m 20 30 l S EMC',
  '/OC /B BDC 0 g 40 5 m 60 25 l S EMC',
  // A clip opened in A, whose paint becomes n, used by a fill in B, with Q in B.
  '/OC /A BDC q 40 40 20 15 re W f EMC /OC /B BDC 1 1 0 rg 0 30 64 34 re f Q EMC',
  // A hidden inline image in its own group, and a hidden shading beside a kept triangle.
  '/OC /A BDC q 10 0 0 10 50 50 cm BI /W 1 /H 1 /CS /G /BPC 8 /F /AHx ID 80> EI Q EMC',
  'q /OC /A BDC /Sh sh EMC /OC /B BDC 0 0 m 5 0 l 0 5 l f EMC Q',
  // A dead group, a group holding an unbalanced Artifact sequence, and one holding BX and EX.
  'q /OC /A BDC 0.5 g 1 1 9 9 re f EMC Q',
  'q /Artifact BMC /OC /A BDC 2 2 7 7 re f EMC Q 0 0 0 1 k EMC',
  'q BX /OC /A BDC 3 3 3 3 re f EMC EX Q',
  // A membership dictionary written in place naming the hidden group is unlayered; a named group OCGs does not list has no effect.
  '/OC <</Type/OCMD/OCGs[10 0 R]>> BDC 0.25 g 20 20 4 4 re f EMC',
  '/OC /U BDC 0 0 1 rg 50 0 14 8 re f EMC',
  // Content outside any optional content.
  '0.75 g 30 50 6 6 re f',
  // Kept invisible text alone in its group.
  'q /OC /B BDC BT /F 8 Tf 3 Tr 2 2 Td (ocr) Tj ET EMC Q',
  // A hidden and a kept image XObject, each in its group.
  '/OC /A BDC q 8 0 0 8 0 50 cm /Im Do Q EMC',
  '/OC /B BDC q 8 0 0 4 54 56 cm /Im Do Q EMC',
].join('\n');

const KEPT_PAGE = [
  '1 0 0 rg 0 0 1 rg 0 40 10 20 re f 3 w 0 g 40 5 m 60 25 l S q 40 40 20 15 re W n 1 1 0 rg 0 30 64 34 re f Q q 0 0 m 5 0 l 0 5 l f Q',
  '/Artifact BMC 0 0 0 1 k EMC',
  'BX EX 0.25 g 20 20 4 4 re f 0 0 1 rg 50 0 14 8 re f 0.75 g 30 50 6 6 re f',
  'q BT /F 8 Tf 3 Tr 2 2 Td (ocr) Tj ET Q',
  'q 8 0 0 4 54 56 cm /Im Do Q ',
].join('\n');

describe('filterLayers', () => {
  it('writes what a page mixing paths, a crossing clip, images, a shading, dead groups and invisible text draws in the kept layer, with unlayered content kept or dropped', () => {
    expect([filter(PAGE), filter(PAGE, 'drop')]).toStrictEqual([
      KEPT_PAGE,
      [
        '1 0 0 rg 0 0 1 rg 0 40 10 20 re f 3 w 0 g 40 5 m 60 25 l S q 40 40 20 15 re W n 1 1 0 rg 0 30 64 34 re f Q q 0 0 m 5 0 l 0 5 l f Q',
        '/Artifact BMC 0 0 0 1 k EMC',
        'BX EX 0.25 g 0 0 1 rg 0.75 g q BT /F 8 Tf 3 Tr 2 2 Td (ocr) Tj ET Q',
        'q 8 0 0 4 54 56 cm /Im Do Q ',
      ].join('\n'),
    ]);
  });

  it('draws with optional content ignored what the page draws under the selection', () => {
    expect(render(KEPT_PAGE, 'ignore')).toStrictEqual(render(PAGE, 'default'));
  });

  it('hides content of a membership dictionary whose reading renderers contest, as the renderer hides it', () => {
    const page = '/OC /C BDC 1 0 0 rg 0 0 30 10 re f EMC /OC /B BDC 0 0 1 rg 0 40 10 20 re f EMC';
    const filtered = filter(page);
    expect(filtered).toBe('1 0 0 rg 0 0 1 rg 0 40 10 20 re f ');
    expect(render(filtered, 'ignore')).toStrictEqual(render(page, 'default'));
  });

  it('reads a name the Properties resources do not resolve as unlayered, and removes its marking', () => {
    expect([filter('/OC /Gone BDC 0 0 5 5 re f EMC'), filter('/OC /Gone BDC 0 0 5 5 re f EMC', 'drop')]).toStrictEqual(['0 0 5 5 re f ', '']);
  });

  it('reads a property list or an XObject that cannot be parsed as none, as the interpreter reads it', () => {
    expect([filter('/OC /Bad BDC 0 0 5 5 re f EMC'), filter('/OC /Bad BDC 0 0 5 5 re f EMC', 'drop'), filter('/OC /A BDC /Bad Do EMC')]).toStrictEqual([
      '0 0 5 5 re f ',
      '',
      '',
    ]);
  });

  it('throws the ParseError of content that cannot be read', () => {
    const content = '/OC /A BDC 0 0 5 5 re f EMC (unterminated';
    expect(() => filter(content)).toThrow(ParseError);
    expect(() => filter(content)).toThrow(expect.objectContaining({ offset: 28 }));
  });

  it('writes the same bytes for content split into spans at any position as for the content in one array', () => {
    const content =
      '/OC /A BDC 0 0 m 10 10 l S EMC  q /OC /A BDC 0 0 5 5 re f EMC Q\n/OC /B BDC 1 1 m 5 5 l S EMC q BX /OC /A BDC 1 1 3 3 re W f EMC EX Q q /OC /A BDC 1 1 3 3 re W f EMC /OC /B BDC 0 0 9 9 re f EMC Q BT /T3 8 Tf 12.50 Tr /OC /A BDC (A) Tj EMC ET';
    const contiguous = filter(content);
    const run = filterIn(LAYERS);
    const bytes = latin1Bytes(content);
    const split = Array.from({ length: bytes.length - 1 }, (_, index) =>
      run(streamBytesFromSpans([bytes.subarray(0, index + 1), bytes.subarray(index + 1)], bytes.length)),
    );
    expect(contiguous).toBe('1 1 m 5 5 l S BX EX q 1 1 3 3 re W n 0 0 9 9 re f Q BT /T3 8 Tf 12.50 Tr 3 Tr (A) Tj 12.50 Tr ET');
    expect(split).toStrictEqual(split.map(() => contiguous));
  });

  it('hides what optional content nested in hidden optional content holds, and keeps what unlayered optional content nested in a visible layer holds', () => {
    expect([
      filter('/OC /A BDC /OC /B BDC 0 0 9 9 re f EMC EMC'),
      filter('/OC /B BDC /OC /A BDC 0 0 9 9 re f EMC EMC'),
      filter('/OC /B BDC /OC /U BDC 0 0 9 9 re f EMC EMC', 'drop'),
      filter('/OC /U BDC 0 0 9 9 re f EMC', 'drop'),
    ]).toStrictEqual(['', '', '0 0 9 9 re f ', '']);
  });

  it('gives marked content that is not optional content the visibility of the optional content around it', () => {
    expect([
      filter('/OC /A BDC /Span BMC 0 0 9 9 re f EMC EMC'),
      filter('/OC /B BDC /Span BMC 0 0 9 9 re f EMC EMC', 'drop'),
      filter('/Span BMC 0 0 9 9 re f EMC', 'drop'),
    ]).toStrictEqual(['/Span BMC EMC ', '/Span BMC 0 0 9 9 re f EMC ', '/Span BMC EMC']);
  });

  it('decides a path at its painting operator, keeping the operators malformed content puts inside the path object', () => {
    expect([
      filter('/OC /B BDC 0 0 m 10 10 l EMC /OC /A BDC S EMC'),
      filter('/OC /A BDC 0 0 m 10 10 l EMC /OC /B BDC S EMC'),
      filter('/OC /A BDC 0 0 m 1 0 0 1 5 5 cm 10 0 l /Span BMC 10 10 l EMC f EMC'),
    ]).toStrictEqual(['', '0 0 m 10 10 l S ', '1 0 0 1 5 5 cm /Span BMC EMC ']);
  });

  it('ends a hidden path that q or Q falls inside with n, and keeps the group it crosses', () => {
    expect([filter('/OC /A BDC 0 0 m q 5 5 l Q f EMC'), filter('/OC /A BDC q 0 0 m Q 5 5 l f EMC'), filter('/OC /A BDC 0 0 m q 5 5 l f Q EMC')]).toStrictEqual([
      '0 0 m q 5 5 l Q n ',
      'q 0 0 m Q 5 5 l n ',
      '0 0 m q 5 5 l n Q ',
    ]);
  });

  it('keeps a group that a pending clip crosses, since Q does not restore it, and draws with optional content ignored what the original draws', () => {
    const before = '0 0 1 rg W q /OC /A BDC 0 0 5 5 re f EMC Q 0 0 9 9 re f 0 1 0 rg 0 0 64 64 re f';
    const inside = '0 0 1 rg q W Q 0 0 9 9 re f 0 1 0 rg 0 0 64 64 re f';
    const filtered = [filter(before), filter(inside)];
    expect(filtered).toStrictEqual(['0 0 1 rg W q 0 0 5 5 re n Q 0 0 9 9 re f 0 1 0 rg 0 0 64 64 re f', inside]);
    expect(filtered.map(content => render(content, 'ignore'))).toStrictEqual([render(before, 'default'), render(inside, 'default')]);
  });

  it('removes a group whose only paint is a visible n, which paints nothing', () => {
    expect(filter('q 0 0 5 5 re W n Q')).toBe('');
  });

  it('keeps a group inside a text object or one a text object crosses, an unbalanced Q, and a group still open at the end', () => {
    expect([
      filter('BT q /OC /A BDC 0 0 5 5 re f EMC Q ET'),
      filter('q BT /OC /A BDC 0 0 5 5 re f EMC Q ET'),
      filter('BT q /OC /A BDC 0 0 5 5 re f EMC ET Q'),
      filter('Q /OC /A BDC 0 0 5 5 re f EMC'),
      filter('q /OC /A BDC 0 0 5 5 re f EMC'),
    ]).toStrictEqual(['BT q Q ET', 'q BT Q ET', 'BT q ET Q', 'Q ', 'q ']);
  });

  it('removes an EMC with no sequence open in the stream, and keeps balanced marked content that is not optional content', () => {
    expect([filter('EMC 0 0 5 5 re f EMC'), filter('/Span <</ActualText (x)>> BDC /OC /A BDC 0 0 5 5 re S EMC EMC')]).toStrictEqual([
      '0 0 5 5 re f ',
      '/Span <</ActualText (x)>> BDC EMC',
    ]);
  });

  it('removes a marked-content pair balanced inside a removed group, and keeps one whose partner is outside it', () => {
    expect([
      filter('q /Span BMC q /OC /A BDC 0 0 5 5 re f EMC EMC Q Q'),
      filter('/Span BMC q /OC /A BDC 0 0 5 5 re f EMC EMC Q'),
      filter('q q /Span BMC /OC /A BDC 0 0 5 5 re f EMC Q Q EMC'),
    ]).toStrictEqual(['', '/Span BMC EMC', '/Span BMC EMC']);
  });

  it('keeps every BX and EX of nested removed groups, however many there are', () => {
    const count = 2 ** 17 + 1;
    expect(filter(`q q ${'BX '.repeat(count)}Q Q`)).toBe(Array.from({ length: count }, () => 'BX').join(' '));
  });

  it('copies a form XObject whatever its visibility, keeping its group, and removes a hidden image XObject or a missing one', () => {
    expect(filter('q /OC /A BDC /Fm Do EMC Q q /OC /A BDC /Im Do EMC Q q /OC /A BDC /Missing Do EMC Q')).toBe('q /Fm Do Q ');
  });

  it('copies operators the interpreter ignores, such as BDC without its property list', () => {
    expect(filter('/OC BDC 0 0 5 5 re f EMC')).toBe('/OC BDC 0 0 5 5 re f ');
  });

  it('keeps apart two regular tokens that a removal or a render-mode wrapper brings together', () => {
    expect([
      filter('q BX/OC/A BDC 0 0 1 1 re f EMC EX Q'),
      filter('0 0 1 1 re W/OC/A BDC f EMC'),
      filter('BT/TT 8 Tf/OC/A BDC 0 0(A)"/OC/A BDC(A)Tj EMC EMC/OC/B BDC(A)Tj EMC ET'),
    ]).toStrictEqual(['BX EX', '0 0 1 1 re W n ', 'BT/TT 8 Tf 3 Tr 0 0(A)"(A)Tj 0 Tr (A)Tj ET']);
  });

  describe('hidden text', () => {
    // One text object in the embedded TrueType font mixing hidden and kept Tj, TJ, ' and " in modes 0, 2, 4 and 7, the kept layer second, with a fill after it that the text in modes 4 and 7 clips.
    const MIXED = [
      'q BT /TT 8 Tf 9 TL 2 50 Td',
      '/OC /A BDC (AA) Tj EMC /OC /B BDC (A) Tj EMC',
      '2 Tr /OC /A BDC [(A) -500 (A)] TJ EMC /OC /B BDC [(AAA)] TJ EMC',
      "4 Tr /OC /A BDC (AAAA) ' EMC /OC /B BDC (A) ' EMC",
      '7 Tr /OC /A BDC 2 1 (AA) " EMC /OC /B BDC 0 0 (AAA) " EMC',
      'ET 0 0 1 rg 0 0 64 64 re f Q',
    ].join('\n');

    it('writes hidden shows in a mode that paints nothing and keeps the clip of those in clipping modes, restoring the mode in force after them', () => {
      expect(filter(MIXED)).toBe(
        [
          'q BT /TT 8 Tf 9 TL 2 50 Td',
          '3 Tr (AA) Tj 0 Tr (A) Tj 2 Tr 3 Tr [(A) -500 (A)] TJ 2 Tr [(AAA)] TJ 4 Tr 7 Tr (AAAA) \' 4 Tr (A) \' 7 Tr 2 1 (AA) " 0 0 (AAA) " ET 0 0 1 rg 0 0 64 64 re f Q',
        ].join('\n'),
      );
    });

    it('draws with optional content ignored what text in each mode draws and clips under the selection', () => {
      expect(render(filter(MIXED), 'ignore')).toStrictEqual(render(MIXED, 'default'));
    });

    it('writes a hidden show of a Type 3 font in mode 3 in every mode, and draws what the original draws under the selection', () => {
      const content = 'q BT /T3 8 Tf 4 Tr 2 2 Td /OC /A BDC (A) Tj EMC /OC /B BDC (A) Tj EMC 7 Tr 20 20 Td /OC /A BDC (A) Tj EMC ET 1 0 0 rg 40 0 24 64 re f Q';
      const filtered = filter(content);
      expect(filtered).toBe('q BT /T3 8 Tf 4 Tr 2 2 Td 3 Tr (A) Tj 4 Tr (A) Tj 7 Tr 20 20 Td 3 Tr (A) Tj 7 Tr ET 1 0 0 rg 40 0 24 64 re f Q');
      expect(render(filtered, 'ignore')).toStrictEqual(render(content, 'default'));
    });

    it('wraps consecutive hidden shows in one wrapper, and those a kept show separates in one each', () => {
      expect([
        filter("BT /TT 8 Tf /OC /A BDC (A) Tj 0 -9 Td (AA) Tj EMC /OC /A BDC (A) ' EMC ET"),
        filter('BT /TT 8 Tf /OC /A BDC (A) Tj EMC /OC /B BDC (A) Tj EMC /OC /A BDC (AA) Tj EMC ET'),
      ]).toStrictEqual(["BT /TT 8 Tf 3 Tr (A) Tj 0 -9 Td (AA) Tj (A) ' 0 Tr ET", 'BT /TT 8 Tf 3 Tr (A) Tj 0 Tr (A) Tj 3 Tr (AA) Tj 0 Tr ET']);
    });

    it('ends a run of hidden shows at an operator that sets or saves the render mode or draws a form, and draws with optional content ignored what the original draws under the selection', () => {
      const cases = [
        // Tr inside the run.
        ['BT /TT 8 Tf 2 50 Td /OC /A BDC (A) Tj 2 Tr (A) Tj EMC ET', 'BT /TT 8 Tf 2 50 Td 3 Tr (A) Tj 0 Tr 2 Tr 3 Tr (A) Tj 2 Tr ET'],
        // q and Q between hidden shows, and a kept show after Q, which has mode 0 restored.
        ['BT /TT 8 Tf 2 50 Td q /OC /A BDC (A) Tj EMC Q /OC /A BDC (A) Tj EMC ET', 'BT /TT 8 Tf 2 50 Td q 3 Tr (A) Tj 0 Tr Q 3 Tr (A) Tj 0 Tr ET'],
        [
          'BT /TT 8 Tf 2 50 Td /OC /A BDC (A) Tj q (A) Tj Q EMC /OC /B BDC (A) Tj EMC ET',
          'BT /TT 8 Tf 2 50 Td 3 Tr (A) Tj 0 Tr q 3 Tr (A) Tj 0 Tr Q (A) Tj ET',
        ],
        // A form between hidden shows draws in the render mode in force.
        ['BT /TT 8 Tf 2 50 Td /OC /A BDC (A) Tj EMC /FmT Do /OC /A BDC (A) Tj EMC ET', 'BT /TT 8 Tf 2 50 Td 3 Tr (A) Tj 0 Tr /FmT Do 3 Tr (A) Tj 0 Tr ET'],
      ] as const;
      expect(cases.map(([content]) => filter(content))).toStrictEqual(cases.map(([, filtered]) => filtered));
      expect(cases.map(([content]) => render(filter(content), 'ignore'))).toStrictEqual(cases.map(([content]) => render(content, 'default')));
      expect(filter('BT /TT 8 Tf /OC /A BDC (A) Tj /Fm Do (A) Tj EMC ET')).toBe('BT /TT 8 Tf 3 Tr (A) Tj 0 Tr /Fm Do 3 Tr (A) Tj 0 Tr ET');
    });

    it('takes the render mode and font that Q restores, and draws with optional content ignored what the original draws under the selection', () => {
      const content = '/TT 8 Tf 4 Tr q /T3 8 Tf 0 Tr Q BT 2 50 Td /OC /A BDC (A) Tj EMC /OC /B BDC (A) Tj EMC ET 0 0 1 rg 0 0 64 64 re f';
      const filtered = filter(content);
      expect([
        filter('/TT 8 Tf 4 Tr q /T3 8 Tf 0 Tr Q BT /OC /A BDC (A) Tj EMC ET'),
        filter('q 7 Tr Q BT /TT 8 Tf /OC /A BDC (A) Tj EMC ET'),
        filtered,
      ]).toStrictEqual([
        '/TT 8 Tf 4 Tr BT 7 Tr (A) Tj 4 Tr ET',
        'BT /TT 8 Tf 3 Tr (A) Tj 0 Tr ET',
        '/TT 8 Tf 4 Tr BT 2 50 Td 7 Tr (A) Tj 4 Tr (A) Tj ET 0 0 1 rg 0 0 64 64 re f',
      ]);
      expect(render(filtered, 'ignore')).toStrictEqual(render(content, 'default'));
      const unclipped = 'q 7 Tr Q BT /TT 8 Tf 2 50 Td /OC /A BDC (A) Tj EMC ET';
      expect(render(filter(unclipped), 'ignore')).toStrictEqual(render(unclipped, 'default'));
    });

    it('leaves unwrapped a hidden show in a render mode past either end of Table 106, except in a Type 3 font, and draws with optional content ignored what the original draws', () => {
      expect([
        filter('BT /TT 8 Tf 8 Tr /OC /A BDC (A) Tj EMC ET'),
        filter('BT /TT 8 Tf -1 Tr /OC /A BDC (A) Tj EMC ET'),
        filter('BT /T3 8 Tf 8 Tr /OC /A BDC (A) Tj EMC ET'),
      ]).toStrictEqual(['BT /TT 8 Tf 8 Tr (A) Tj ET', 'BT /TT 8 Tf -1 Tr (A) Tj ET', 'BT /T3 8 Tf 8 Tr 3 Tr (A) Tj 8 Tr ET']);
      const content = 'q BT /TT 8 Tf 8 Tr 2 50 Td /OC /A BDC (AA) Tj EMC ET 0 0 1 rg 0 0 64 64 re f Q';
      expect(render(filter(content), 'ignore')).toStrictEqual(render(content, 'default'));
    });

    it('restores the render mode in force with its Tr operand as written', () => {
      expect(filter('BT /TT 8 Tf 2.0 Tr /OC /A BDC (A) Tj EMC ET')).toBe('BT /TT 8 Tf 2.0 Tr 3 Tr (A) Tj 2.0 Tr ET');
    });

    it('takes the font from a graphics state Font entry of the form [font size], and keeps the font in force for one of another form', () => {
      expect([
        filter('BT /TT 8 Tf 7 Tr /S3 gs /OC /A BDC (A) Tj EMC ET'),
        filter('BT /T3 8 Tf 7 Tr /STT gs /OC /A BDC (A) Tj EMC ET'),
        filter('BT /TT 8 Tf 7 Tr /Sized gs /OC /A BDC (A) Tj EMC ET'),
      ]).toStrictEqual(['BT /TT 8 Tf 7 Tr /S3 gs 3 Tr (A) Tj 7 Tr ET', 'BT /T3 8 Tf 7 Tr /STT gs (A) Tj ET', 'BT /TT 8 Tf 7 Tr /Sized gs (A) Tj ET']);
    });

    it('writes a hidden show in a font that cannot be resolved, or before any font is selected, in mode 3', () => {
      expect([
        filter('BT /Missing 8 Tf 7 Tr /OC /A BDC (A) Tj EMC ET'),
        filter('BT /Bad 8 Tf 7 Tr /OC /A BDC (A) Tj EMC ET'),
        filter('BT 5 Tr /OC /A BDC (A) Tj EMC ET'),
        filter('BT /TT 8 Tf 7 Tr /OC /A BDC (A) Tj EMC 3 Tr /OC /A BDC (A) Tj EMC ET'),
      ]).toStrictEqual([
        'BT /Missing 8 Tf 7 Tr 3 Tr (A) Tj 7 Tr ET',
        'BT /Bad 8 Tf 7 Tr 3 Tr (A) Tj 7 Tr ET',
        'BT 5 Tr 3 Tr (A) Tj 5 Tr ET',
        'BT /TT 8 Tf 7 Tr (A) Tj 3 Tr (A) Tj ET',
      ]);
    });

    it('keeps a hidden " so that the kept text after it is extracted where the original shows it', () => {
      const content = 'BT /F 10 Tf 14 TL 50 50 Td /OC /A BDC 3 1 (xy) " EMC /OC /B BDC (B C) Tj EMC ET';
      const filtered = filter(content);
      expect(filtered).toBe('BT /F 10 Tf 14 TL 50 50 Td 3 Tr 3 1 (xy) " 0 Tr (B C) Tj ET');
      expect(keptGlyphs(filtered, 'ignore')).toStrictEqual(keptGlyphs(content, 'default'));
      // After xy, each Helvetica glyph 5 wide plus 1 of character spacing, one line of 14 down; the space takes 3 of word spacing besides.
      expect(keptGlyphs(content, 'default')).toStrictEqual([
        ['B', 62, 36],
        [' ', 69.67, 36],
        ['C', 76.45, 36],
      ]);
    });

    it('removes a q…Q group outside a text object whose only shows are hidden, and keeps one inside a text object', () => {
      expect([
        filter('q BT /TT 8 Tf /OC /A BDC (A) Tj EMC ET Q'),
        filter('q BT /TT 8 Tf 7 Tr /OC /A BDC (A) Tj EMC ET Q'),
        filter('BT /TT 8 Tf q /OC /A BDC (A) Tj EMC Q ET'),
      ]).toStrictEqual(['', '', 'BT /TT 8 Tf q 3 Tr (A) Tj 0 Tr Q ET']);
    });

    it('keeps a q…Q group holding a hidden show outside a text object, whose advance Q does not undo, so that a later show is extracted where the original shows it', () => {
      const content = 'BT /F 10 Tf 50 50 Td ET q /OC /A BDC (xyxy) Tj EMC Q /OC /B BDC (B) Tj EMC';
      const filtered = filter(content);
      expect(filtered).toBe('BT /F 10 Tf 50 50 Td ET q 3 Tr (xyxy) Tj 0 Tr Q (B) Tj ');
      expect(keptGlyphs(filtered, 'ignore')).toStrictEqual(keptGlyphs(content, 'default'));
      // After xyxy, each Helvetica glyph 5 wide.
      expect(keptGlyphs(content, 'default')).toStrictEqual([['B', 70, 50]]);
    });
  });

  describe('limits', () => {
    const content = 'q 0 0 5 5 re f Q';

    it('reads content of exactly maxOperations operations and maxContentBytes bytes, and refuses one past either', () => {
      expect(filter(content, 'keep', { maxOperations: 4, maxContentBytes: content.length })).toBe(content);
      expect(() => filter(content, 'keep', { maxOperations: 3 })).toThrow(ResourceLimitError);
      expect(() => filter(content, 'keep', { maxOperations: 3 })).toThrow(expect.objectContaining({ reason: 'max-operations' }));
      expect(() => filter(content, 'keep', { maxContentBytes: content.length - 1 })).toThrow(ResourceLimitError);
      expect(() => filter(content, 'keep', { maxContentBytes: content.length - 1 })).toThrow(expect.objectContaining({ reason: 'max-content-bytes' }));
    });

    it('counts the operations and bytes of every stream filtered against one budget', () => {
      // Filters the content twice against one budget with `limits`.
      const twice = (limits: Limits): ReadonlyArray<string> => {
        const run = filterIn(LAYERS);
        const budget = layerFilterBudget('filterLayers', limits);
        return [run(latin1Bytes(content), 'keep', budget), run(latin1Bytes(content), 'keep', budget)];
      };
      expect([twice({ maxOperations: 8 }), twice({ maxContentBytes: 2 * content.length })]).toStrictEqual([
        [content, content],
        [content, content],
      ]);
      expect(() => twice({ maxOperations: 7 })).toThrow(ResourceLimitError);
      expect(() => twice({ maxOperations: 7 })).toThrow(expect.objectContaining({ reason: 'max-operations' }));
      expect(() => twice({ maxContentBytes: 2 * content.length - 1 })).toThrow(ResourceLimitError);
      expect(() => twice({ maxContentBytes: 2 * content.length - 1 })).toThrow(expect.objectContaining({ reason: 'max-content-bytes' }));
    });

    it("asks the operation's stop check after 256 operations, and not after 255", () => {
      const run = filterIn(LAYERS);
      // How many times a stop check that always stops is asked while `count` operations are filtered, and what the filter returns or throws.
      const stopped = (count: number): { readonly asks: number; readonly result: unknown } => {
        let armed = false;
        let asks = 0;
        const shouldStop = (): boolean => {
          if (armed) {
            asks++;
          }
          return armed;
        };
        let result: unknown;
        try {
          result = run(latin1Bytes('n '.repeat(count)), 'keep', layerFilterBudget('filterLayers', {}), filtering =>
            withOperation([], { maxProcessedBytes: Number.MAX_SAFE_INTEGER, maxImageBytes: Number.MAX_SAFE_INTEGER, stops: [stopCheck(shouldStop)] }, () => {
              // The ask an operation makes when it starts is not the filter's.
              armed = true;
              return filtering();
            }),
          );
        } catch (error: unknown) {
          result = error;
        }
        return { asks, result };
      };
      const [under, at] = [stopped(255), stopped(256)];
      expect(under).toStrictEqual({ asks: 0, result: 'n '.repeat(255) });
      expect(at.asks).toBe(1);
      expect(at.result).toBeInstanceOf(ResourceLimitError);
      expect(at.result).toStrictEqual(expect.objectContaining({ reason: 'stopped' }));
    });

    it('counts the bytes render-mode wrappers add against maxContentBytes, so that a long Tr operand cannot grow the output past it', () => {
      const spelling = `${'0'.repeat(1000)}2`;
      const hidden = `BT /F 8 Tf ${spelling} Tr /OC /A BDC (A) Tj EMC ET`;
      // 3 Tr and a space before the show, and the Tr operand as written with Tr after it, each with a space that may separate it from the byte before it.
      const needed = hidden.length + ' 3 Tr '.length + ' '.length + spelling.length + ' Tr'.length;
      expect(filter(hidden, 'keep', { maxContentBytes: needed })).toBe(`BT /F 8 Tf ${spelling} Tr 3 Tr (A) Tj ${spelling} Tr ET`);
      expect(() => filter(hidden, 'keep', { maxContentBytes: needed - 1 })).toThrow(ResourceLimitError);
      expect(() => filter(hidden, 'keep', { maxContentBytes: needed - 1 })).toThrow(expect.objectContaining({ reason: 'max-content-bytes' }));
    });

    it('refunds the bytes of wrappers inside a q…Q group it removes, which are never written', () => {
      const content = 'q BT /TT 8 Tf /OC /A BDC (A) Tj EMC ET Q';
      expect(filter(content, 'keep', { maxContentBytes: content.length })).toBe('');
      expect(() => filter(content, 'keep', { maxContentBytes: content.length - 1 })).toThrow(ResourceLimitError);
      expect(() => filter(content, 'keep', { maxContentBytes: content.length - 1 })).toThrow(expect.objectContaining({ reason: 'max-content-bytes' }));
    });

    it('counts the wrappers inside a q…Q group that stays once the group has decided to keep them', () => {
      const content = 'q BT /TT 8 Tf /OC /A BDC (A) Tj EMC ET 0 0 1 1 re f Q';
      // 3 Tr and 0 Tr, each with a space that may separate it from the byte before it, and the space after 3 Tr.
      const needed = content.length + ' 3 Tr '.length + ' 0 Tr'.length;
      expect(filter(content, 'keep', { maxContentBytes: needed })).toBe('q BT /TT 8 Tf 3 Tr (A) Tj 0 Tr ET 0 0 1 1 re f Q');
      expect(() => filter(content, 'keep', { maxContentBytes: needed - 1 })).toThrow(ResourceLimitError);
      expect(() => filter(content, 'keep', { maxContentBytes: needed - 1 })).toThrow(expect.objectContaining({ reason: 'max-content-bytes' }));
    });

    it('refuses a limit that is not a non-negative safe integer', () => {
      expect(() => layerFilterBudget('filterLayers', { maxOperations: -1 })).toThrow(InvalidArgumentError);
      expect(() => layerFilterBudget('filterLayers', { maxContentBytes: 0.5 })).toThrow(InvalidArgumentError);
    });

    it('reads graphics states and marked content nested 64 deep, and refuses 65', () => {
      expect(filter(`${'q '.repeat(64)}${'Q '.repeat(64)}`)).toBe('');
      expect(() => filter('q '.repeat(65))).toThrow(ResourceLimitError);
      expect(() => filter('q '.repeat(65))).toThrow(expect.objectContaining({ reason: 'graphics-state-depth' }));
      expect(filter(`${'/S BMC '.repeat(64)}${'EMC '.repeat(64)}`)).toBe(`${'/S BMC '.repeat(64)}${'EMC '.repeat(64)}`);
      expect(() => filter('/S BMC '.repeat(65))).toThrow(ResourceLimitError);
      expect(() => filter('/S BMC '.repeat(65))).toThrow(expect.objectContaining({ reason: 'marked-content-depth' }));
    });
  });

  describe('properties', () => {
    // Up to four groups, G0 to G3, with Z, an off group the reference for 'drop' puts unlayered paints in.
    const GROUPS = [30, 31, 32, 33];
    const Z = 34;
    const SIZE = 32;
    // Colours of generated paints; the forced hidden paint is magenta and the forced kept paint cyan, which no other paint uses.
    const COLOURS = ['1 0 0', '0 0 1', '1 1 0', '0.2 0.4 0.6', '0 0.5 0', '0.9 0.6 0.3'];
    const PAINTS = ['f', 'f*', 'F', 'S', 's', 'B', 'B*', 'b', 'b*'];
    const SEPARATORS = [' ', '\n', '\r\n', ' % note\n'];

    type Scope = number | 'none';
    type Rect = readonly [number, number, number, number];

    // A run of content in one scope; a paint is an operator whose visibility counts, which the 'drop' reference hides when its scope is unlayered.
    interface Piece {
      readonly scope: Scope;
      readonly parts: ReadonlyArray<string | { readonly paint: string }>;
    }

    interface Case {
      readonly states: ReadonlyArray<boolean>;
      readonly pieces: ReadonlyArray<Piece>;
      readonly separator: string;
      readonly glued: boolean;
    }

    const rect: fc.Arbitrary<Rect> = fc.tuple(
      fc.integer({ min: 0, max: 28 }),
      fc.integer({ min: 0, max: 28 }),
      fc.integer({ min: 1, max: 18 }),
      fc.integer({ min: 1, max: 18 }),
    );
    const colour = fc.constantFrom(...COLOURS);

    const fill = (scopes: fc.Arbitrary<Scope>): fc.Arbitrary<ReadonlyArray<Piece>> =>
      fc
        .record({
          scope: scopes,
          paintScope: fc.option(scopes, { nil: undefined }),
          shape: rect,
          rgb: colour,
          paint: fc.constantFrom(...PAINTS),
          inside: fc.constantFrom('none', 'cm', 'span'),
          wrapped: fc.boolean(),
        })
        .map(({ scope, paintScope, shape: [x, y, w, h], rgb, paint, inside, wrapped }) => {
          // An asymmetric triangle, with cm or a marked-content sequence inside the path object in some runs.
          const between = inside === 'cm' ? ['1 0 0 1 1 0 cm'] : inside === 'span' ? ['/Span BMC'] : [];
          const close = inside === 'span' ? ['EMC'] : [];
          const construction = [
            `${rgb} rg ${rgb} RG`,
            `${String(x)} ${String(y)} m`,
            ...between,
            `${String(x + w)} ${String(y)} l`,
            `${String(x)} ${String(y + h)} l`,
            'h',
            ...close,
          ];
          const pieces: ReadonlyArray<Piece> =
            paintScope === undefined
              ? [{ scope, parts: [...construction, { paint }] }]
              : [
                  { scope, parts: construction },
                  { scope: paintScope, parts: [{ paint }] },
                ];
          return wrapped ? [{ scope: 'none', parts: ['q'] }, ...pieces, { scope: 'none', parts: ['Q'] }] : pieces;
        });

    // q and a clip opened in one scope, a fill in another, and Q in a third: graphics state is not layered.
    const clipPieces = (
      scopes: { readonly clip: Scope; readonly fill: Scope; readonly close: Scope },
      clipRect: Rect,
      clipPaint: string,
      fillRect: Rect,
      rgb: string,
    ): ReadonlyArray<Piece> => [
      { scope: scopes.clip, parts: ['q', `${clipRect.join(' ')} re`, 'W', clipPaint === 'n' ? 'n' : { paint: clipPaint }] },
      { scope: scopes.fill, parts: [`${rgb} rg`, `${fillRect.join(' ')} re`, { paint: 'f' }] },
      { scope: scopes.close, parts: ['Q'] },
    ];

    const clip = (scopes: fc.Arbitrary<Scope>): fc.Arbitrary<ReadonlyArray<Piece>> =>
      fc
        .record({
          clipScope: scopes,
          clipRect: rect,
          clipPaint: fc.constantFrom('n', ...PAINTS),
          fillScope: scopes,
          fillRect: rect,
          rgb: colour,
          closeScope: scopes,
        })
        .map(({ clipScope, clipRect, clipPaint, fillScope, fillRect, rgb, closeScope }) =>
          clipPieces({ clip: clipScope, fill: fillScope, close: closeScope }, clipRect, clipPaint, fillRect, rgb),
        );

    const image = (scopes: fc.Arbitrary<Scope>): fc.Arbitrary<ReadonlyArray<Piece>> =>
      fc.record({ scope: scopes, shape: rect, inline: fc.boolean() }).map(({ scope, shape: [x, y, w, h], inline }) => [
        {
          scope,
          parts: [
            'q',
            `${String(w)} 0 0 ${String(h)} ${String(x)} ${String(y)} cm`,
            { paint: inline ? 'BI /W 2 /H 1 /CS /RGB /BPC 8 /F /AHx ID 00ff00ff00ff> EI' : '/Im Do' },
            'Q',
          ],
        },
      ]);

    // A text-showing operator of each kind, whose strings show the drawn glyph A.
    const SHOWS = ['(AA) Tj', '[(A) -400 (A)] TJ', "(A) '", '1 0.5 (A) "'];

    interface Show {
      readonly scope: Scope;
      readonly show: string;
      // A render mode set, outside any optional content, before the show.
      readonly mode?: number | undefined;
    }

    // A text object in the TrueType or the Type 3 font in one render mode, its shows each in its own scope, some after a change of render mode, and after it, in the same group, a fill that text in a clipping mode clips.
    const textPieces = (font: 'TT' | 'T3', mode: number, origin: readonly [number, number], shows: ReadonlyArray<Show>, rgb: string): ReadonlyArray<Piece> => [
      { scope: 'none', parts: ['q', 'BT', `/${font} 6 Tf`, `${String(mode)} Tr`, '5 TL', `${String(origin[0])} ${String(origin[1])} Td`] },
      ...shows.flatMap(({ scope, show, mode: before }): ReadonlyArray<Piece> => [
        ...(before === undefined ? [] : [{ scope: 'none' as const, parts: [`${String(before)} Tr`] }]),
        { scope, parts: [{ paint: show }] },
      ]),
      { scope: 'none', parts: ['ET', `${rgb} rg`, `${String(origin[0])} ${String(origin[1] - 16)} 16 24 re`, { paint: 'f' }, 'Q'] },
    ];

    const font = fc.constantFrom<'TT' | 'T3'>('TT', 'T3');
    // Every mode of Table 106 and one past either end.
    const mode = fc.integer({ min: -1, max: 8 });

    const text = (scopes: fc.Arbitrary<Scope>): fc.Arbitrary<ReadonlyArray<Piece>> =>
      fc
        .record({
          font,
          mode,
          origin: fc.tuple(fc.integer({ min: 0, max: 24 }), fc.integer({ min: 4, max: 26 })),
          shows: fc.array(fc.record({ scope: scopes, show: fc.constantFrom(...SHOWS), mode: fc.option(mode, { nil: undefined }) }), {
            minLength: 1,
            maxLength: 4,
          }),
          rgb: colour,
        })
        .map(({ font: name, mode: value, origin, shows, rgb }) => textPieces(name, value, origin, shows, rgb));

    const shading = (scopes: fc.Arbitrary<Scope>): fc.Arbitrary<ReadonlyArray<Piece>> =>
      fc.record({ scope: scopes, shape: rect }).map(({ scope, shape }) => [
        { scope: 'none', parts: ['q', `${shape.join(' ')} re`, 'W', 'n'] },
        { scope, parts: [{ paint: '/Sh sh' }] },
        { scope: 'none', parts: ['Q'] },
      ]);

    const layered: fc.Arbitrary<Case> = fc.integer({ min: 2, max: 4 }).chain(count =>
      fc
        .record({
          states: fc.array(fc.boolean(), { minLength: count, maxLength: count }),
          off: fc.integer({ min: 0, max: count - 1 }),
          on: fc.integer({ min: 0, max: count - 2 }),
          separator: fc.constantFrom(...SEPARATORS),
          glued: fc.boolean(),
        })
        .chain(({ states, off, on, separator, glued }) => {
          // At least one group off and another on.
          const kept = on >= off ? on + 1 : on;
          const forced = states.map((state, index) => (index === off ? false : index === kept ? true : state));
          const scopes: fc.Arbitrary<Scope> = fc.oneof(fc.integer({ min: 0, max: count - 1 }), fc.constant<Scope>('none'));
          const items = fc.array(fc.oneof(fill(scopes), clip(scopes), image(scopes), shading(scopes), text(scopes)), { maxLength: 8 });
          const shownText = fc.record({ font, mode, hidden: fc.constantFrom(...SHOWS), kept: fc.constantFrom(...SHOWS), rgb: colour });
          return fc.tuple(items, rect, rect, fc.constantFrom(...PAINTS), shownText).map(([generated, unlayered, clipShape, clipPaint, shown]): Case => {
            const pieces: ReadonlyArray<ReadonlyArray<Piece>> = [
              // A clip opened in the off group and used in the kept one.
              clipPieces({ clip: off, fill: kept, close: kept }, clipShape, clipPaint, [0, 0, SIZE, SIZE], '0.5 0.5 0.5'),
              // The generated items inside one group, so that a cm they leave in force cannot move the probes below.
              [{ scope: 'none', parts: ['q'] }],
              ...generated,
              [{ scope: 'none', parts: ['Q'] }],
              // A hidden show and a kept one after it in one text object, away from the probes below.
              textPieces(
                shown.font,
                shown.mode,
                [8, 14],
                [
                  { scope: off, show: shown.hidden },
                  { scope: kept, show: shown.kept },
                ],
                shown.rgb,
              ),
              // An unlayered paint, which 'drop' removes.
              [{ scope: 'none', parts: ['0.3 g', `${unlayered.join(' ')} re`, { paint: 'f' }] }],
              // The hidden paint and, last, the kept paint, each where nothing is painted over it.
              [{ scope: off, parts: ['1 0 1 rg', '0 0 6 6 re', { paint: 'f' }] }],
              [{ scope: kept, parts: ['0 1 1 rg', '26 26 6 6 re', { paint: 'f' }] }],
            ];
            return { states: forced, pieces: pieces.flat(), separator, glued };
          });
        }),
    );

    const fixtureOf = ({ states }: Case): Fixture => {
      const used = GROUPS.slice(0, states.length);
      const off = used.filter((_, index) => states[index] === false);
      return {
        catalog: `/OCProperties<</OCGs[${references([...used, Z])}]/D<</OFF[${references([...off, Z])}]>>>>`,
        resources: `/Properties<<${used.map((number, index) => `/G${String(index)} ${String(number)} 0 R`).join('')}/Z ${String(Z)} 0 R>>/XObject<</Im 20 0 R>>/Shading<</Sh 22 0 R>>/Font<</TT 24 0 R/T3 27 0 R>>`,
        objects: [...[...used, Z].map(number => ({ number, body: `<</Type/OCG/Name(${String(number)})>>` })), IMAGE, SHADING, ...TRUE_TYPE, ...TYPE3],
        size: SIZE,
      };
    };

    // The content, and for 'drop' with each unlayered paint inside the off group Z, so that the renderer, which reads no 'drop', hides it.
    const contentOf = ({ pieces, separator, glued }: Case, hideUnlayered: boolean): string =>
      pieces
        .map(({ scope, parts }) => {
          const body = parts
            .map(part => {
              if (typeof part === 'string') {
                return part;
              }
              return hideUnlayered && scope === 'none' ? `/OC /Z BDC${separator}${part.paint}${separator}EMC` : part.paint;
            })
            .join(separator);
          return scope === 'none' ? body : `/OC${glued ? '' : ' '}/G${String(scope)} BDC${separator}${body}${separator}EMC`;
        })
        .join(separator);

    // The colour of a device pixel, whose rows run down from the top of the page.
    const pixel = (rgba: Uint8Array | Uint8ClampedArray, x: number, y: number): ReadonlyArray<number> => [
      ...rgba.subarray((y * SIZE + x) * 4, (y * SIZE + x) * 4 + 3),
    ];

    it('draws with optional content ignored what the original draws under the selection, pixel for pixel', () => {
      fc.assert(
        fc.property(layered, fc.constantFrom<'keep' | 'drop'>('keep', 'drop'), (generated, unlayered) => {
          const fixture = fixtureOf(generated);
          const filtered = filter(contentOf(generated, false), unlayered, {}, fixture);
          const reference = render(contentOf(generated, unlayered === 'drop'), 'default', fixture);
          const result = render(filtered, 'ignore', fixture);
          // The selection hides the magenta paint at the bottom left, and the cyan paint at the top right survives filtering.
          expect(pixel(reference, 2, 29)).not.toStrictEqual([255, 0, 255]);
          expect(pixel(result, 29, 2)).toStrictEqual([0, 255, 255]);
          expect(result).toStrictEqual(reference);
        }),
      );
    });
  });
});
