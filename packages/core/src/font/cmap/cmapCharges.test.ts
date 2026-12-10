import type { LoadedDocument } from '@pdfwright/core';

import { createBudget, createDocument, embedFont, extractText, loadDocument, parseOpenTypeFont, pt, rect } from '@pdfwright/core';
import { renderPage } from '@pdfwright/core/render';
import { buildPdf, streamBody } from '@pdfwright/core/testing';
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

  it('charges a page of Type 0 fonts with embedded Encoding CMaps, a UseCMap chain and ToUnicode CMaps what it was charged when each mapping was an object, and 16 bytes for the code the chain leaves to the parent', () => {
    expect(charges(encodingPage)).toStrictEqual([13_561, 13_392]);
  });

  it('charges a page whose fonts share one damaged ToUnicode CMap what it was charged when each font copied its problems', () => {
    const damaged = streamBody(
      '',
      `1 begincodespacerange <00> <FF> endcodespacerange 3 beginbfchar <41> 5 <42> <D800> <43> endbfchar 1 begincidchar <44> /x endcidchar ${'usecmap '.repeat(50)} (cut`,
    );
    const fonts = [10, 11, 12].map(number => ({ number, body: '<</Type/Font/Subtype/Type1/BaseFont/Helvetica/ToUnicode 9 0 R>>' }));
    const open = (): LoadedDocument =>
      page('BT /A 12 Tf 10 100 Td (ABC) Tj /B 12 Tf (ABC) Tj /C 12 Tf (ABC) Tj ET', '/A 10 0 R/B 11 0 R/C 12 0 R', [{ number: 9, body: damaged }, ...fonts]);
    expect(charges(open)).toStrictEqual([5828, 5434]);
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
