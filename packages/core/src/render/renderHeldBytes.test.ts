import type { RenderedPage, RenderPageOptions } from './renderPage.ts';

import { describe, expect, it } from 'vitest';

import { createBudget } from '../document/budget.ts';
import { loadDocument } from '../document/loadDocument.ts';
import { ResourceLimitError } from '../error/resourceLimitError.ts';
import { HeldBytes } from '../operation/heldBytes.ts';
import { latin1Text, streamBody } from '../testing/pdfBuilder.ts';
import { syntheticTrueType } from '../testing/syntheticTrueType.ts';
import { textPdfBytes } from '../testing/textPdf.ts';

import { renderPage, renderPageInterpreted } from './renderPage.ts';

const OPTIONS: RenderPageOptions = { size: { kind: 'resolution', pixelsPerInch: 72 } };
// A bound no page here comes near, so that the ledger refuses nothing and its holders take through it.
const LARGE = { maxBytes: 2 ** 40, reason: 'max-processed-bytes', call: 'renderPage' } as const;

const glyphs = syntheticTrueType({ name: 'Mono', glyphs: [{ advance: 500 }, { advance: 500, box: [0, 0, 500, 700] }], characters: [[0x41, 1]] });

// A 4 by 2 point page that keeps something in each cache a render keeps across paints: a Separation space in the colour resolver, a shading's outputs, a soft mask's transfer table, an embedded TrueType program and its outlines in a text clip, the content of a form drawn three times, nested clipping paths, and the optional content group a configuration turns off, whose green fill is hidden (ISO 32000-1:2008, 8.11.3.3).
const everyCache = textPdfBytes({
  pages: [
    {
      content: [
        '/S cs 0.6 scn 0 0 1 1 re f',
        'q 1 0 0 1 1 0 cm /Sh sh Q',
        'q /A gs 1 0 0 rg 2 0 1 1 re f Q',
        'q /Fm Do 1 0 0 1 1 1 cm /Fm Do 1 0 0 1 1 0 cm /Fm Do Q',
        'q 0 0 3.5 2 re W n q 0.5 0 3.5 2 re W n BT 7 Tr /F1 1 Tf 3 1 Td (AA) Tj ET 0 g 0 0 4 2 re f Q Q',
        '/OC /Off BDC 0 1 0 rg 0 0 4 2 re f EMC',
      ].join(' '),
      resources: [
        '/ColorSpace<</S[/Separation/Spot/DeviceRGB<</FunctionType 2/Domain[0 1]/C0[1 1 1]/C1[1 0 0]/N 1>>]>>',
        '/Shading<</Sh<</ShadingType 2/ColorSpace/DeviceGray/Coords[0 0 1 0]/Function<</FunctionType 2/Domain[0 1]/C0[0.2]/C1[0.8]/N 1>>>>>>',
        '/ExtGState<</A<</SMask<</S/Luminosity/G 11 0 R/TR<</FunctionType 2/Domain[0 1]/C0[1]/C1[0]/N 1>>>>>>>>',
        '/XObject<</Fm 13 0 R>>',
        '/Font<</F1 10 0 R>>',
        '/Properties<</Off 15 0 R>>',
      ].join(''),
      entries: '/CropBox[0 0 4 2]',
    },
  ],
  objects: [
    { number: 10, body: '<</Type/Font/Subtype/TrueType/BaseFont/Mono/Encoding/WinAnsiEncoding/FirstChar 65/LastChar 65/Widths[500]/FontDescriptor 12 0 R>>' },
    { number: 11, body: streamBody('/Type/XObject/Subtype/Form/BBox[2 0 3 1]/Group<</S/Transparency/CS/DeviceGray>>', '0.25 g 2 0 1 1 re f') },
    { number: 12, body: '<</Type/FontDescriptor/FontName/Mono/Flags 32/Ascent 800/Descent -200/FontFile2 14 0 R>>' },
    { number: 13, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 1 1]', '0 0 1 rg 0 0 1 1 re f') },
    { number: 14, body: streamBody('', latin1Text(glyphs)) },
    { number: 15, body: '<</Type/OCG/Name(Off)>>' },
  ],
  catalog: '/OCProperties<</OCGs[15 0 R]/D<</OFF[15 0 R]>>>>',
});

interface Rendered {
  readonly rgba: Array<number>;
  readonly warnings: ReadonlyArray<unknown>;
  readonly processed: number;
}

// What rendering the first page of a freshly loaded `bytes` draws and charges, with `held` as the call's ledger when one is given.
const rendered = (bytes: Uint8Array, held?: HeldBytes): Rendered => {
  const document = loadDocument(bytes);
  const budget = createBudget([document]);
  const page = budget.run(() =>
    held === undefined ? renderPage(document, 0, OPTIONS) : renderPageInterpreted(document, 0, OPTIONS, () => undefined, undefined, held),
  );
  return { rgba: [...page.rgba], warnings: page.warnings, processed: budget.processedBytes.spent };
};

// A rectangle clip of 5 verbs and 4 points of 16 bytes, 69 bytes, made `count` times, each inside the last when `nested`.
const clips = (count: number, nested: boolean): number => {
  const one = 'q 0 0 1 1 re W n ';
  const content = nested ? `${one.repeat(count)}0 g 0 0 1 1 re f ${'Q '.repeat(count)}` : `${one}0 g 0 0 1 1 re f Q `.repeat(count);
  const held = new HeldBytes(LARGE);
  rendered(textPdfBytes({ pages: [{ content, entries: '/CropBox[0 0 1 1]' }] }), held);
  return held.accounts.find(({ holder }) => holder === 'The clipping paths')?.peakBytes ?? -1;
};

describe('a render under a held-bytes ledger with a bound', () => {
  it('draws and charges what a render without one does, each holder taking through it and giving everything back', () => {
    const held = new HeldBytes(LARGE);
    const counted = rendered(everyCache, held);
    expect(counted).toStrictEqual(rendered(everyCache));
    expect(counted.warnings).toStrictEqual([]);
    expect(held.usedBytes).toBe(0);
    // The ledger's peak, after each holder's multiplier, so that a changed or swapped multiplier moves it.
    expect(held.peakBytes).toBe(77_896);
    // Each holder's peak, before its multiplier, and what it still takes after the call.
    expect(Object.fromEntries(held.accounts.map(({ holder, peakBytes, rawBytes }) => [holder, [peakBytes, rawBytes]]))).toStrictEqual({
      // The document's parsed objects as the call fills its caches, its 16 object numbers at 16 bytes each, and the 4 by 2 pixels of the page buffer.
      'The parsed-object caches': [42_280, 0],
      'The cross-reference index': [256, 0],
      'The document warnings': [0, 0],
      'The edited objects': [0, 0],
      'The endstream index': [0, 0],
      'The table of shared resources': [0, 0],
      'The page buffer': [32, 0],
      'The glyph outline cache': [819, 0],
      'The font programs': [1964, 0],
      'The colour resolver': [5847, 0],
      'The shading outputs': [7511, 0],
      'The transfer tables': [2647, 0],
      'The font metrics lookups': [0, 0],
      'The font cache': [8235, 0],
      'The optional content': [776, 0],
      'The content interpretation': [724, 0],
      'The clipping paths': [2018, 0],
      // The form's 21 bytes of content kept at its second draw, beside the records of it and of the mask group, each decoded once, 512 bytes each.
      'The kept content': [1045, 0],
      'The dropped fonts kept': [0, 0],
    });
  });

  it('gives back the clipping paths a Q drops, so that clips made and dropped in turn take what one takes, and nested ones what all take', () => {
    expect([clips(1, false), clips(3, false), clips(3, true)]).toStrictEqual([69, 69, 207]);
  });

  it('gives everything back when a limit ends the page inside the nested clips, after the form has drawn', () => {
    const held = new HeldBytes(LARGE);
    const document = loadDocument(everyCache);
    // 44 operations end the page inside the second clip, after the form's three draws, as the peaks of the clipping paths and the kept content show.
    const ended = (): RenderedPage => renderPageInterpreted(document, 0, { ...OPTIONS, maxOperations: 44 }, () => undefined, undefined, held);
    expect(ended).toThrow(ResourceLimitError);
    expect(ended).toThrow(expect.objectContaining({ reason: 'max-operations' }));
    const peaks = Object.fromEntries(held.accounts.map(({ holder, peakBytes }) => [holder, peakBytes]));
    expect([peaks['The clipping paths'], peaks['The kept content'], held.usedBytes, held.accounts.filter(({ rawBytes }) => rawBytes > 0)]).toStrictEqual([
      138,
      1045,
      0,
      [],
    ]);
  });

  it('gives back the glyph outlines read before an edit made during the call, before reading them again', () => {
    // Font F2 has no program, so fontProvider is asked for it, and its answer sets F2 to itself, which changes the document's object revision between the two strings shown in F1, whose outline cache is then made again.
    const document = loadDocument(
      textPdfBytes({
        pages: [
          { content: 'BT 1 1 Td /F1 1 Tf (A) Tj /F2 1 Tf (A) Tj /F1 1 Tf (A) Tj ET', resources: '/Font<</F1 10 0 R/F2 20 0 R>>', entries: '/CropBox[0 0 4 2]' },
        ],
        objects: [
          {
            number: 10,
            body: '<</Type/Font/Subtype/TrueType/BaseFont/Mono/Encoding/WinAnsiEncoding/FirstChar 65/LastChar 65/Widths[500]/FontDescriptor 12 0 R>>',
          },
          { number: 12, body: '<</Type/FontDescriptor/FontName/Mono/Flags 32/Ascent 800/Descent -200/FontFile2 14 0 R>>' },
          { number: 14, body: streamBody('', latin1Text(glyphs)) },
          { number: 20, body: '<</Type/Font/Subtype/TrueType/BaseFont/Missing/Encoding/WinAnsiEncoding/FirstChar 65/LastChar 65/Widths[500]>>' },
        ],
      }),
    );
    const held = new HeldBytes(LARGE);
    let asked = 0;
    const fontProvider = (): undefined => {
      asked++;
      const font = { kind: 'reference', objectNumber: 20, generation: 0 } as const;
      document.set(font, document.get(font));
      return undefined;
    };
    createBudget([document]).run(() => renderPageInterpreted(document, 0, { ...OPTIONS, fontProvider }, () => undefined, undefined, held));
    const outlines = held.accounts.find(({ holder }) => holder === 'The glyph outline cache');
    // The outline of A counts 819 bytes, read once before the edit and once after it, never both at once.
    expect([asked, outlines?.peakBytes, outlines?.rawBytes, held.usedBytes]).toStrictEqual([1, 819, 0, 0]);
  });

  it('takes nothing beside the render buffers without a bound', () => {
    const held = new HeldBytes();
    rendered(everyCache, held);
    expect(held.accounts).toStrictEqual([]);
    expect(held.usedBytes).toBe(0);
  });
});
