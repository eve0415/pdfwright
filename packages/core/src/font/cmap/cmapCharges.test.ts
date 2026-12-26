import type { LoadedDocument } from '@pdfwright/core';
import type { CMapProvider } from '@pdfwright/core/inspect';
import type { RenderedPage } from '@pdfwright/core/render';

import { createBudget, createDocument, embedFont, loadDocument, parseOpenTypeFont, pt, rect, ResourceLimitError } from '@pdfwright/core';
import { extractText } from '@pdfwright/core/inspect';
import { renderPage } from '@pdfwright/core/render';
import { buildPdf, latin1Bytes, streamBody } from '@pdfwright/core/testing';
import { describe, expect, it, vi } from 'vitest';

import { syntheticTrueType } from '../../testing/syntheticTrueType.ts';

// The processed bytes `renderPage` and `extractText` charge for the first page of a document `open` loads, each on a document of its own under a budget of its own.
const charges = (open: () => LoadedDocument): [number, number] => {
  const charged = (call: (document: LoadedDocument) => void): number => {
    const document = open();
    const budget = createBudget([document]);
    budget.run(() => {
      call(document);
      return undefined;
    });
    return budget.processedBytes.spent;
  };
  return [charged(document => renderPage(document, 0, { size: { kind: 'fit', width: 32, height: 32 } })), charged(document => extractText(document, 0))];
};

// A one-page document whose page shows `content` with the fonts `fonts` names, beside `objects`.
const page = (content: string, fonts: string, objects: ReadonlyArray<{ readonly number: number; readonly body: string }>): LoadedDocument =>
  loadDocument(
    buildPdf([
      {
        xref: 'classic',
        objects: [
          { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
          { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
          { number: 3, body: `<</Type/Page/Parent 2 0 R/MediaBox[0 0 200 200]/Resources<</Font<<${fonts}>>>>/Contents 4 0 R>>` },
          { number: 4, body: streamBody('', content) },
          ...objects,
        ],
        trailer: '/Root 1 0 R',
      },
    ]).bytes,
  );

const DESCENDANT =
  '<</Type/Font/Subtype/CIDFontType2/BaseFont/T/CIDSystemInfo<</Registry(Adobe)/Ordering(Identity)/Supplement 0>>/DW 500/W[1[600 700]10 20 800 5[650]]>>';

// Type 0 fonts with embedded Encoding CMaps, one using another through UseCMap, and a ToUnicode CMap with an array destination, sharing a descendant whose W has singles and a range.
const encodingPage = (): LoadedDocument =>
  page('BT /A 12 Tf 10 100 Td <0102030415> Tj /B 12 Tf <010203> Tj /A 12 Tf <1516> Tj ET', '/A 10 0 R/B 20 0 R', [
    { number: 10, body: '<</Type/Font/Subtype/Type0/BaseFont/T/Encoding 12 0 R/DescendantFonts[11 0 R]/ToUnicode 14 0 R>>' },
    { number: 11, body: DESCENDANT },
    {
      number: 12,
      body: streamBody('/Type/CMap/CMapName/Child/UseCMap 13 0 R', '2 begincidrange <01> <03> 1 <02> <10> 20 endcidrange 1 begincidchar <15> 70000 endcidchar'),
    },
    {
      number: 13,
      body: streamBody(
        '/Type/CMap/CMapName/Parent',
        '2 begincodespacerange <00> <7F> <8000> <80FF> endcodespacerange 1 begincidrange <00> <7F> 300 endcidrange',
      ),
    },
    {
      number: 14,
      body: streamBody('', '1 begincodespacerange <00> <FF> endcodespacerange 2 beginbfrange <01> <04> [<0041> <D83DDE00> /x] <10> <20> <4E00> endbfrange'),
    },
    { number: 20, body: '<</Type/Font/Subtype/Type0/BaseFont/T/Encoding 21 0 R/DescendantFonts[11 0 R]/ToUnicode 14 0 R>>' },
    { number: 21, body: streamBody('', '1 begincodespacerange <00> <FF> endcodespacerange 3 begincidchar <01> 4 <02> 5 <01> 6 endcidchar') },
  ]);

// A page whose first `count` of fonts 10, 11 and 12, each written as `fontBody`, share CMap 9, written as `cmap`, beside `objects`, each showing code 41.
const sharing =
  (fontBody: string, objects: ReadonlyArray<{ readonly number: number; readonly body: string }>) =>
  (cmap: string, count: number): LoadedDocument => {
    const fonts = ['A', 'B', 'C'].slice(0, count).map((name, index) => ({ name, number: 10 + index }));
    return page(
      `BT 10 100 Td ${fonts.map(({ name }) => `/${name} 12 Tf <41> Tj`).join(' ')} ET`,
      fonts.map(({ name, number }) => `/${name} ${String(number)} 0 R`).join(''),
      [{ number: 9, body: streamBody('', cmap) }, ...objects, ...fonts.map(({ number }) => ({ number, body: fontBody }))],
    );
  };

// The charges `charges` gives for the page `open` makes with three fonts sharing `cmap`, less those with one, so that what the CMap's parse is charged, once in either, cancels.
const perFurtherFont = (open: (cmap: string, count: number) => LoadedDocument, cmap: string): [number, number] => {
  const [renderedOne, extractedOne] = charges(() => open(cmap, 1));
  const [renderedThree, extractedThree] = charges(() => open(cmap, 3));
  return [renderedThree - renderedOne, extractedThree - extractedOne];
};

const codeUnits = (details: ReadonlyArray<string>): number => details.reduce((sum, detail) => sum + detail.length, 0);

// The details fonts 11 and 12 report for `details`, as the content interpreter words them.
const reportedByFurtherFonts = (details: ReadonlyArray<string>): Array<string> =>
  [11, 12].flatMap(number => details.map(detail => `font ${String(number)}.0: ${detail}`));

describe('the charges of reading CMaps', () => {
  it('formats a shared ToUnicode destination warning once for extraction and never for rendering', () => {
    const damaged = streamBody('', '1 beginbfchar <41> <D800ABCD> endbfchar');
    const fonts = [10, 11, 12].map(number => ({ number, body: '<</Type/Font/Subtype/Type1/BaseFont/Helvetica/ToUnicode 9 0 R>>' }));
    const open = (): LoadedDocument =>
      page('BT /A 12 Tf 10 100 Td (A) Tj /B 12 Tf (A) Tj /C 12 Tf (A) Tj ET', '/A 10 0 R/B 11 0 R/C 12 0 R', [{ number: 9, body: damaged }, ...fonts]);
    using subarray = vi.spyOn(Uint8Array.prototype, 'subarray');
    const detailsBuilt = (): number =>
      subarray.mock.contexts.filter(bytes => {
        if (!ArrayBuffer.isView(bytes) || bytes.byteLength !== 4) {
          return false;
        }
        const shown = new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
        return shown[0] === 0xd8 && shown[3] === 0xcd;
      }).length;

    renderPage(open(), 0, { size: { kind: 'fit', width: 32, height: 32 } });
    const rendered = detailsBuilt();
    subarray.mockClear();
    const warnings = extractText(open(), 0).warnings;
    expect([rendered, detailsBuilt(), warnings.map(warning => [warning.code, warning.detail])]).toStrictEqual([
      0,
      1,
      [10, 11, 12].map(number => ['to-unicode-unreadable', `font ${String(number)}.0: the destination <d800abcd> has an unpaired surrogate`]),
    ]);
  });

  it('charges a page of Type 0 fonts with embedded Encoding CMaps, a UseCMap chain and a damaged ToUnicode CMap they share what it was charged when each mapping was an object, 16 bytes for the code the chain leaves to the parent, and the problems each font reads', () => {
    expect(charges(encodingPage)).toStrictEqual([13_561, 13_574]);
  });

  it('charges a page whose fonts share one damaged ToUnicode CMap for the problems each font reads', () => {
    const damaged = streamBody(
      '',
      `1 begincodespacerange <00> <FF> endcodespacerange 3 beginbfchar <41> 5 <42> <D800> <43> endbfchar 1 begincidchar <44> /x endcidchar ${'usecmap '.repeat(50)} (cut`,
    );
    const fonts = [10, 11, 12].map(number => ({ number, body: '<</Type/Font/Subtype/Type1/BaseFont/Helvetica/ToUnicode 9 0 R>>' }));
    const open = (): LoadedDocument =>
      page('BT /A 12 Tf 10 100 Td (ABC) Tj /B 12 Tf (ABC) Tj /C 12 Tf (ABC) Tj ET', '/A 10 0 R/B 11 0 R/C 12 0 R', [{ number: 9, body: damaged }, ...fonts]);
    expect(charges(open)).toStrictEqual([5828, 11_035]);
  });

  describe('each font that reads the problems of a CMap it shares', () => {
    it('charges extraction one byte for each code unit of each ToUnicode problem, and rendering, which reads none, nothing', () => {
      const open = sharing('<</Type/Font/Subtype/Type1/BaseFont/Helvetica/ToUnicode 9 0 R>>', []);
      const codespace = '1 begincodespacerange <00> <FF> endcodespacerange';
      const clean = perFurtherFont(open, `${codespace} 1 beginbfchar <41> <0041> endbfchar`);
      const one = ['the destination <d800> has an unpaired surrogate'];
      const three = [
        'the destination <d800> has an unpaired surrogate',
        'a bfchar entry is not a code and a string',
        'the destination <dc00abcd> has an unpaired surrogate',
      ];
      const oneCMap = `${codespace} 2 beginbfchar <41> <0041> <42> <D800> endbfchar`;
      const threeCMap = `${codespace} 4 beginbfchar <41> <0041> <42> <D800> <43> 5 <44> <DC00ABCD> endbfchar`;
      const [renderedOne, extractedOne] = perFurtherFont(open, oneCMap);
      const [renderedThree, extractedThree] = perFurtherFont(open, threeCMap);

      expect([renderedOne - clean[0], extractedOne - clean[1], renderedThree - clean[0], extractedThree - clean[1]]).toStrictEqual([
        0,
        2 * codeUnits(one),
        0,
        2 * codeUnits(three),
      ]);
      expect(extractText(open(threeCMap, 3), 0).warnings.map(warning => warning.detail)).toStrictEqual(
        [10, 11, 12].flatMap(number => three.map(detail => `font ${String(number)}.0: ${detail}`)),
      );
    });

    it('charges extraction one byte for each code unit of each Encoding CMap problem, and rendering what it charged for each warning it reads', () => {
      const open = sharing('<</Type/Font/Subtype/Type0/BaseFont/T/Encoding 9 0 R/DescendantFonts[8 0 R]>>', [{ number: 8, body: DESCENDANT }]);
      const codespace = '1 begincodespacerange <00> <FF> endcodespacerange';
      const clean = perFurtherFont(open, `${codespace} 1 begincidrange <00> <FF> 0 endcidrange`);
      const one = ['the Encoding CMap: a CID mapping at <41> is malformed'];
      const three = [
        'the Encoding CMap: a CID mapping at <41> is malformed',
        'the Encoding CMap: a CID mapping at <4243> is malformed',
        'the Encoding CMap: a CID mapping is incomplete',
      ];
      const oneCMap = `${codespace} 1 begincidrange <00> <FF> 0 endcidrange 1 begincidchar <41> /x endcidchar`;
      const threeCMap = `${codespace} 1 begincidrange <00> <FF> 0 endcidrange 1 begincidchar <41> /x endcidchar 1 begincidrange <4243> <4250> /y endcidrange 1 begincidchar <44> 5 <45> endcidchar`;
      const [renderedOne, extractedOne] = perFurtherFont(open, oneCMap);
      const [renderedThree, extractedThree] = perFurtherFont(open, threeCMap);

      expect([renderedOne - clean[0], extractedOne - clean[1], renderedThree - clean[0], extractedThree - clean[1]]).toStrictEqual([
        codeUnits(reportedByFurtherFonts(one)),
        2 * codeUnits(one),
        codeUnits(reportedByFurtherFonts(three)),
        2 * codeUnits(three),
      ]);
      expect(extractText(open(threeCMap, 3), 0).warnings.map(warning => warning.detail)).toStrictEqual(
        [10, 11, 12].flatMap(number => three.map(detail => `font ${String(number)}.0: ${detail}`)),
      );
    });
  });

  it("charges a page this library's font embedder wrote, its characters shown out of the order of their code points, what it was charged when each mapping was an object", () => {
    const characters = Array.from({ length: 40 }, (_, index) => 0x4e_00 + ((index * 17) % 40));
    const writer = createDocument();
    const font = embedFont(
      writer,
      parseOpenTypeFont(
        syntheticTrueType({
          name: 'Ideographs-Regular',
          unitsPerEm: 1000,
          glyphs: [{ advance: 1000 }, ...characters.map((_, index) => ({ advance: 900 + (index % 3) * 50, box: [100, -100, 900, 800] as const }))],
          characters: characters.map((character, index) => [character, index + 1] as const),
        }),
      ),
    );
    writer.addPage({ mediaBox: rect(pt(0), pt(0), pt(200), pt(200)) }).draw(content => {
      content.text(text => {
        text.font(font, 12);
        text.matrix(1, 0, 0, 1, 10, 100);
        text.show(String.fromCodePoint(...characters));
      });
    });
    const bytes = writer.save().toBytes();
    expect(charges(() => loadDocument(bytes))).toStrictEqual([37_747, 30_156]);
  });
});

const PROVIDED_SIZE = { kind: 'fit', width: 32, height: 32 } as const;

// A provider of Child, which names Parent through usecmap and maps codes 0041 and 0042, and Parent, which defines the codespace range, each followed by `padding` spaces, so that what the parse builds is the same at every padding.
const paddedProvider = (padding: number): CMapProvider => {
  const files = new Map([
    ['Child', `/Parent usecmap 2 begincidchar <0041> 7 <0042> 8 endcidchar${' '.repeat(padding)}`],
    ['Parent', `1 begincodespacerange <0000> <FFFF> endcodespacerange${' '.repeat(padding)}`],
  ]);
  return { cmap: name => (files.has(name) ? latin1Bytes(files.get(name) ?? '') : undefined) };
};

// A page showing a code in each of two fonts whose Encoding names Child.
const providedPage = (): LoadedDocument =>
  page('BT /A 12 Tf 10 100 Td <0041> Tj /B 12 Tf <0042> Tj ET', '/A 10 0 R/B 12 0 R', [
    { number: 10, body: '<</Type/Font/Subtype/Type0/BaseFont/T/Encoding/Child/DescendantFonts[11 0 R]>>' },
    { number: 11, body: DESCENDANT },
    { number: 12, body: '<</Type/Font/Subtype/Type0/BaseFont/U/Encoding/Child/DescendantFonts[11 0 R]>>' },
  ]);

// The processed bytes `call` charges on `providedPage` with the provider padded by `padding`.
const chargedWithProvider = (padding: number, call: (document: LoadedDocument, cmapProvider: CMapProvider) => void): number => {
  const document = providedPage();
  const budget = createBudget([document]);
  budget.run(() => {
    call(document, paddedProvider(padding));
    return undefined;
  });
  return budget.processedBytes.spent;
};

const renderedWith = (document: LoadedDocument, cmapProvider: CMapProvider): void => {
  renderPage(document, 0, { size: PROVIDED_SIZE, cmapProvider });
};

const extractedWith = (document: LoadedDocument, cmapProvider: CMapProvider): void => {
  expect(extractText(document, 0, { cmapProvider }).glyphs.map(glyph => glyph.cid)).toStrictEqual([7, 8]);
};

const renderedUnder = (padding: number, maxProcessedBytes: number): RenderedPage =>
  renderPage(providedPage(), 0, { size: PROVIDED_SIZE, cmapProvider: paddedProvider(padding), maxProcessedBytes });

describe('the CMaps a cmapProvider supplies', () => {
  it('charges each file it supplies one processed byte for each of its bytes, once a call however many fonts use it', () => {
    expect([
      chargedWithProvider(1000, renderedWith) - chargedWithProvider(0, renderedWith),
      chargedWithProvider(1000, extractedWith) - chargedWithProvider(0, extractedWith),
    ]).toStrictEqual([2000, 2000]);
  });

  it('charges a file before parsing it, so that a file past the CMap entry limit is refused for the processed bytes when they run out first', () => {
    // 66,000 entries, past the 65,536 a CMap may define, in blocks of 100 so that the operand limit is not reached first.
    const oversized = `1 begincodespacerange <0000> <FFFF> endcodespacerange ${`100 begincidchar ${'<0041> 7 '.repeat(100)}endcidchar `.repeat(660)}`;
    const cmapProvider: CMapProvider = { cmap: name => (name === 'Child' ? latin1Bytes(oversized) : undefined) };
    const rendered = (maxProcessedBytes?: number): RenderedPage =>
      renderPage(providedPage(), 0, { size: PROVIDED_SIZE, cmapProvider, ...(maxProcessedBytes === undefined ? null : { maxProcessedBytes }) });
    expect(() => rendered()).toThrow(ResourceLimitError);
    expect(() => rendered()).toThrow(expect.objectContaining({ reason: 'cmap-entries' }));
    expect(() => rendered(100_000)).toThrow(ResourceLimitError);
    expect(() => rendered(100_000)).toThrow(expect.objectContaining({ reason: 'max-processed-bytes' }));
  });

  it('renders at a maxProcessedBytes of what the render charges and refuses one byte under it, which smaller files fit', () => {
    const total = chargedWithProvider(1000, renderedWith);
    expect(() => renderedUnder(1000, total)).not.toThrow();
    expect(() => renderedUnder(999, total - 1)).not.toThrow();
    expect(() => renderedUnder(1000, total - 1)).toThrow(ResourceLimitError);
    expect(() => renderedUnder(1000, total - 1)).toThrow(expect.objectContaining({ reason: 'max-processed-bytes' }));
  });
});
