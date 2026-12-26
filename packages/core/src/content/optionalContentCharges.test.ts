import type { LoadedDocument } from '../document/loadDocument.ts';
import type { TestObject } from '../testing/pdfBuilder.ts';

import { describe, expect, it } from 'vitest';

import { createBudget } from '../document/budget.ts';
import { loadDocument } from '../document/loadDocument.ts';
import { listColorants } from '../inspect/colorants/listColorants.ts';
import { walkPaints } from '../inspect/paints/walkPaints.ts';
import { extractText } from '../inspect/text/extractText.ts';
import { renderPage } from '../render/renderPage.ts';
import { streamBody } from '../testing/pdfBuilder.ts';
import { textPdfBytes } from '../testing/textPdf.ts';

const GROUPS = 40;
const group = (index: number): string => `${String(100 + index)} 0 R`;
const groups = (from: number, count: number): string => Array.from({ length: count }, (_, index) => group(from + index)).join(' ');

// Listed groups 100 to 139, every third off, each with a usage dictionary that a print application names with categories in two orders; group 99 is unlisted.
const groupObjects: ReadonlyArray<TestObject> = [
  ...Array.from({ length: GROUPS }, (_, index) => ({
    number: 100 + index,
    body: `<</Type/OCG/Name(G${String(index)})/Usage<</Print<</PrintState/${index % 5 === 0 ? 'OFF' : 'ON'}>>/View<</ViewState/ON>>>>>>`,
  })),
  { number: 99, body: '<</Type/OCG/Name(U)>>' },
];

const catalog = `/OCProperties<</OCGs[${groups(0, GROUPS)}]/D<</OFF[${Array.from({ length: GROUPS / 3 }, (_, index) => group(index * 3)).join(' ')}]/AS[<</Event/Print/Category[/Print/View]/OCGs[${groups(0, 20)}]>><</Event/Print/Category[/Language/View/Foo]/OCGs[${groups(10, 20)}]>>]>>>>`;

const nested = (levels: number, inner: string): string => '[/And '.repeat(levels) + inner + ']'.repeat(levels);

// Membership dictionaries 300 onwards: every policy over OCGs arrays of growing size, unlisted, missing, stale and unreadable members, and visibility expressions with every operator, nested to the limit, malformed, empty and leading back to each other.
const memberships: ReadonlyArray<string> = [
  ...['AllOn', 'AnyOn', 'AnyOff', 'AllOff', 'Odd'].flatMap((policy, index) =>
    [1, 3, 7].map(size => `<</Type/OCMD/OCGs[${groups(index * 5, size)}]/P/${policy}>>`),
  ),
  `<</Type/OCMD/OCGs ${group(2)}>>`,
  `<</Type/OCMD/OCGs[99 0 R ${group(4)} null 9000 0 R ${group(5).replace(' 0 R', ' 1 R')} 700 0 R 701 0 R 5]>>`,
  `<</Type/OCMD/VE[/Or ${group(0)} [/Not ${group(1)}] [/And ${group(2)} ${group(3)}]]>>`,
  `<</Type/OCMD/VE 500 0 R>>`,
  `<</Type/OCMD/VE[/And 500 0 R ${group(7)}]>>`,
  `<</Type/OCMD/VE 501 0 R/OCGs[${group(8)}]>>`,
  `<</Type/OCMD/VE[/Not]/OCGs[${group(9)}]/P/AllOff>>`,
  '<</Type/OCMD/VE[]>>',
  `<</Type/OCMD/VE 502 0 R/OCGs[${group(11)}]>>`,
  `<</Type/OCMD/VE[/And 99 0 R]>>`,
  `<</Type/OCMD/VE 700 0 R/OCGs[${group(12)}]>>`,
];

const expressions: ReadonlyArray<TestObject> = [
  { number: 500, body: nested(31, group(6)) },
  { number: 501, body: '[/Or 502 0 R]' },
  { number: 502, body: `[/And 501 0 R ${group(10)}]` },
  { number: 700, body: '<</Damaged' },
  { number: 701, body: '<</Damaged' },
];

const form = (oc: string, content: string): string =>
  streamBody(`/Type/XObject/Subtype/Form/BBox[0 0 10 10]/OC ${oc}/Resources<</XObject<</Im 800 0 R>>>>`, content);

// One page that draws a fill in each membership's marked content, with forms, an image and annotations whose OC entries name groups, memberships, a missing and an unreadable object, and marked content written in place.
const layered = (): LoadedDocument => {
  const names = memberships.map((_, index) => `/M${String(index)} ${String(300 + index)} 0 R`);
  const marked = memberships.map((_, index) => `/OC /M${String(index)} BDC ${String(index % 10)} ${String(index % 7)} 1 1 re f EMC`);
  const content = [
    ...marked,
    `/OC /G0 BDC 0 0 2 2 re f /OC /G3 BDC /Fm Do EMC EMC`,
    `/OC <</Type/OCMD/OCGs[${group(1)} ${group(3)}]/P/AllOn>> BDC 1 1 2 2 re f EMC`,
    '/F0 Do /F1 Do /F2 Do /F3 Do /Im Do',
  ].join('\n');
  return loadDocument(
    textPdfBytes({
      pages: [
        {
          content,
          mediaBox: '0 0 10 10',
          resources: `/Properties<<${names.join('')}/G0 ${group(0)}/G3 ${group(3)}>>/XObject<</Fm 801 0 R/F0 802 0 R/F1 803 0 R/F2 804 0 R/F3 805 0 R/Im 806 0 R>>`,
          entries: '/Annots[810 0 R 811 0 R 812 0 R]',
        },
      ],
      objects: [
        ...groupObjects,
        ...memberships.map((body, index) => ({ number: 300 + index, body })),
        ...expressions,
        { number: 800, body: streamBody('/Type/XObject/Subtype/Image/Width 1/Height 1/BitsPerComponent 8/ColorSpace/DeviceGray', '\u0080') },
        { number: 801, body: form(group(3), '/Im Do') },
        { number: 802, body: form('9000 0 R', '0 0 5 5 re f') },
        { number: 803, body: form('700 0 R', '0 0 5 5 re f') },
        { number: 804, body: form('301 0 R', '/Im Do') },
        { number: 805, body: form(group(5).replace(' 0 R', ' 1 R'), '0 0 5 5 re f') },
        { number: 806, body: streamBody(`/Type/XObject/Subtype/Image/Width 1/Height 1/BitsPerComponent 8/ColorSpace/DeviceGray/OC ${group(6)}`, '@') },
        { number: 810, body: `<</Type/Annot/Subtype/Square/F 4/Rect[0 0 5 5]/OC ${group(9)}/AP<</N 801 0 R>>>>` },
        { number: 811, body: '<</Type/Annot/Subtype/Square/F 4/Rect[0 0 5 5]/OC 9001 0 R/AP<</N 801 0 R>>>>' },
        { number: 812, body: '<</Type/Annot/Subtype/Square/F 4/Rect[0 0 5 5]/OC 701 0 R/AP<</N 801 0 R>>>>' },
      ],
      catalog,
    }),
  );
};

const charged = (call: (document: LoadedDocument) => void): number => {
  const document = layered();
  const budget = createBudget([document]);
  budget.run(() => {
    call(document);
    return undefined;
  });
  return budget.processedBytes.spent;
};

// What an entry charges in a mode on a page whose group 13 is on in D, has a View usage that a usage application with Event Print names and that turns it off, and has a Print usage dictionary 50 padded to 5000 bytes with no PrintState.
const chargedInMode = (call: (document: LoadedDocument, optionalContent: 'default' | 'print') => void, optionalContent: 'default' | 'print'): number => {
  const document = loadDocument(
    textPdfBytes({
      pages: [{ content: '/OC /G BDC 0 0 5 5 re f EMC', mediaBox: '0 0 10 10', resources: '/Properties<</G 13 0 R>>' }],
      objects: [
        { number: 13, body: '<</Type/OCG/Name(G)/Usage<</View<</ViewState/OFF>>/Print 50 0 R>>>>' },
        { number: 50, body: `<</Subtype/Watermark/Pad(${'x'.repeat(5000)})>>` },
      ],
      catalog: '/OCProperties<</OCGs[13 0 R]/D<</AS[<</Event/Print/Category[/View]/OCGs[13 0 R]>>]>>>>',
    }),
  );
  const budget = createBudget([document]);
  budget.run(() => {
    call(document, optionalContent);
    return undefined;
  });
  return budget.processedBytes.spent;
};

describe('what reading optional content charges', () => {
  it('charges each entry what it charged when the reader kept parsed records of each reading', () => {
    // Recorded before the reader kept its readings as integers and shared memberships: keeping less changes no charge. listColorants also charges the 11 XObject resources of the page and its forms, 128 bytes each.
    expect({
      extractText: charged(document => extractText(document, 0)),
      extractTextIgnoring: charged(document => extractText(document, 0, { optionalContent: 'ignore' })),
      walkPaints: charged(document => walkPaints(document, 0, () => undefined)),
      listColorants: charged(document => listColorants(document)),
      renderPage: charged(document => renderPage(document, 0, { size: { kind: 'fit', width: 10, height: 10 } })),
    }).toStrictEqual({ extractText: 120_226, extractTextIgnoring: 59_060, walkPaints: 126_248, listColorants: 128_028, renderPage: 151_691 });
  });

  it('charges the print mode for the Print usage it reads where the default mode stops at a category that changes the state', () => {
    // The View usage already changes the state, so the default mode looks no further; the print mode reads dictionary 50, whose missing PrintState leaves the state unchanged.
    const entries = {
      renderPage: (document: LoadedDocument, optionalContent: 'default' | 'print') => {
        renderPage(document, 0, { size: { kind: 'fit', width: 10, height: 10 }, optionalContent });
      },
      extractText: (document: LoadedDocument, optionalContent: 'default' | 'print') => {
        extractText(document, 0, { optionalContent });
      },
      walkPaints: (document: LoadedDocument, optionalContent: 'default' | 'print') => {
        walkPaints(document, 0, () => undefined, { optionalContent });
      },
      listColorants: (document: LoadedDocument, optionalContent: 'default' | 'print') => {
        listColorants(document, { optionalContent });
      },
    };
    expect(
      Object.fromEntries(
        Object.entries(entries).map(([name, call]) => [name, { default: chargedInMode(call, 'default'), print: chargedInMode(call, 'print') }]),
      ),
    ).toStrictEqual({
      renderPage: { default: 2343, print: 8027 },
      extractText: { default: 2194, print: 7878 },
      walkPaints: { default: 2561, print: 13_280 },
      listColorants: { default: 2194, print: 7878 },
    });
  });
});
