import type { LoadOptions } from '../../document/loadDocument.ts';
import type { ListColorantsOptions, PageColorants } from './listColorants.ts';

import { describe, expect, it } from 'vitest';

import { createBudget } from '../../document/budget.ts';
import { loadDocument } from '../../document/loadDocument.ts';
import { InvalidArgumentError } from '../../error/invalidArgumentError.ts';
import { ResourceLimitError } from '../../error/resourceLimitError.ts';
import { HeldBytes } from '../../operation/heldBytes.ts';
import { streamBody } from '../../testing/pdfBuilder.ts';
import { textPdfBytes } from '../../testing/textPdf.ts';
import { walkPaints } from '../paints/walkPaints.ts';

import { listColorants, listColorantsHeld } from './listColorants.ts';

// A bound no call here comes near, so that the ledger refuses nothing and its holders take through it.
const LARGE = { maxBytes: 2 ** 40, reason: 'max-processed-bytes', call: 'listColorants' } as const;
// With no parsed object kept between reads, the document's caches count nothing, so that a reservation is made room for by dropping fonts alone.
const UNCACHED = { parsedObjectCacheBytes: 0 } as const satisfies LoadOptions;

const SPOT = '[/Separation/Spot/DeviceCMYK<</FunctionType 2/Domain[0 1]/C0[0 0 0 0]/C1[0 1 0 0]/N 1>>]';
// An array of `items` zeros written directly in a font dictionary, which the font cache counts at 72 bytes an item.
const pad = (items: number): string => `/Pad[${'0 '.repeat(items)}]`;

// Two pages that each select the same `count` Helvetica fonts in turn and show a glyph in each, in a Separation colour, each font padded so that it counts 78,006 bytes once its glyph is kept: 240 of them count 18,721,440 bytes, past the 16 MiB a least-recently-used cache keeps, so that one would read the first fonts again on the second page.
const manyFonts = (count: number): Uint8Array => {
  const numbers = Array.from({ length: count }, (_, at) => 100 + at);
  const content = `/CS0 cs 1 scn BT ${numbers.map(number => `/F${String(number)} 1 Tf (a) Tj`).join(' ')} ET`;
  const resources = `/Font<<${numbers.map(number => `/F${String(number)} ${String(number)} 0 R`).join('')}>>/ColorSpace<</CS0 ${SPOT}>>`;
  return textPdfBytes({
    pages: [
      { content, resources },
      { content, resources },
    ],
    objects: numbers.map(number => ({ number, body: `<</Type/Font/Subtype/Type1/BaseFont/Helvetica${pad(1000)}>>` })),
  });
};

// A Type 3 font A, whose glyph fills in its own Separation colour Glyph (ISO 32000-1:2008, 9.6.5), and a Helvetica font B, each padded: the first page shows a glyph in A and then in B, and the second a glyph in A, so that a bound that holds one of them but not both drops A for B and reads it again for the second page, where a broken read again would lose the colorant Glyph.
const twoFonts = textPdfBytes({
  pages: [
    { content: 'BT /FA 1 Tf (a) Tj /FB 1 Tf (a) Tj ET', resources: '/Font<</FA 100 0 R/FB 101 0 R>>' },
    { content: 'BT /FA 1 Tf (a) Tj ET', resources: '/Font<</FA 100 0 R>>' },
  ],
  objects: [
    {
      number: 100,
      body: `<</Type/Font/Subtype/Type3/FontBBox[0 0 1 1]/FontMatrix[1 0 0 1 0 0]/CharProcs<</g 102 0 R>>/Encoding<</Type/Encoding/Differences[97/g]>>/FirstChar 97/LastChar 97/Widths[1]/Resources<</ColorSpace<</S[/Separation/Glyph/DeviceCMYK<</FunctionType 2/Domain[0 1]/C0[0 0 0 0]/C1[1 0 0 0]/N 1>>]>>>>${pad(500)}>>`,
    },
    { number: 101, body: `<</Type/Font/Subtype/Type1/BaseFont/Helvetica${pad(400)}>>` },
    { number: 102, body: streamBody('', '1 0 d0 /S cs 1 scn 0 0 1 1 re f') },
  ],
});

// The Type 3 font of twoFonts alone, shown inside q and Q on the first page, so that no graphics state selects it afterwards, before an array of 500 numbers as the operand of d, which the content interpretation counts at 48,272 bytes until d runs; the second page shows a glyph in the font again.
const readAgain = textPdfBytes({
  pages: [
    { content: `q BT /FA 1 Tf (a) Tj ET Q [${'0 '.repeat(500)}] 0 d`, resources: '/Font<</FA 100 0 R>>' },
    { content: 'BT /FA 1 Tf (a) Tj ET', resources: '/Font<</FA 100 0 R>>' },
  ],
  objects: [
    {
      number: 100,
      body: `<</Type/Font/Subtype/Type3/FontBBox[0 0 1 1]/FontMatrix[1 0 0 1 0 0]/CharProcs<</g 101 0 R>>/Encoding<</Type/Encoding/Differences[97/g]>>/FirstChar 97/LastChar 97/Widths[1]/Resources<</ColorSpace<</S[/Separation/Glyph/DeviceCMYK<</FunctionType 2/Domain[0 1]/C0[0 0 0 0]/C1[1 0 0 0]/N 1>>]>>>>${pad(500)}>>`,
    },
    { number: 101, body: streamBody('', '1 0 d0 /S cs 1 scn 0 0 1 1 re f') },
  ],
});

// A Type 0 font written directly in the page's resources, its descendant holding a W array of 5,000 widths, so that comparing a later value with it would take past the 4,096 free steps of a comparison (ISO 32000-1:2008, 9.7.4.3).
const directFont = textPdfBytes({
  pages: [
    {
      content: 'BT /F0 1 Tf <0001> Tj ET',
      resources: `/Font<</F0<</Type/Font/Subtype/Type0/BaseFont/X/Encoding/Identity-H/DescendantFonts[<</Type/Font/Subtype/CIDFontType0/BaseFont/X/CIDSystemInfo<</Registry(Adobe)/Ordering(Identity)/Supplement 0>>/FontDescriptor<</Type/FontDescriptor/FontName/X/Flags 4>>/W[0[${'500 '.repeat(5000)}]]>>]>>>>`,
    },
  ],
});

interface Listed {
  readonly pages: ReadonlyArray<PageColorants>;
  readonly processed: number;
}

// What listing the colorants of `bytes`, freshly loaded under `load`, returns and charges, under `options` and with `held` as the call's ledger when one is given.
const listed = (bytes: Uint8Array, options: ListColorantsOptions = {}, held?: HeldBytes, load: LoadOptions = UNCACHED): Listed => {
  const document = loadDocument(bytes, load);
  const budget = createBudget([document]);
  const pages = budget.run(() => (held === undefined ? listColorants(document, options) : listColorantsHeld(document, options, held)));
  return { pages, processed: budget.processedBytes.spent };
};

// The colorant names of each page and how each is reached, which tell the pages apart.
const names = ({ pages }: Listed): ReadonlyArray<ReadonlyArray<string>> =>
  pages.map(({ colorants }) => colorants.map(({ name, painted }) => `${String.fromCharCode(...name)} ${painted.join(',')}`));

// Each holder's peak and what it still takes after the call, under a ledger with a bound no reservation reaches, with the ledger's peak, after checking that the call returns and charges what one without a ledger does and gives everything back.
const holders = (bytes: Uint8Array): { readonly peak: number; readonly holders: Record<string, readonly [number, number]> } => {
  const held = new HeldBytes(LARGE);
  expect(listed(bytes, {}, held)).toStrictEqual(listed(bytes));
  expect(held.usedBytes).toBe(0);
  return {
    peak: held.peakBytes,
    holders: Object.fromEntries(held.accounts.map(({ holder, peakBytes, rawBytes }) => [holder, [peakBytes, rawBytes] as const])),
  };
};

// The class, reason and holder of what `run` throws, the holder being what its detail names before "would hold"; undefined when it returns.
const refusalOf = (run: () => void): readonly [boolean, string, string | undefined] | undefined => {
  try {
    run();
  } catch (error: unknown) {
    if (!(error instanceof Error)) {
      throw error;
    }
    return [error instanceof ResourceLimitError, 'reason' in error ? String(error.reason) : '', /^(.+?) would hold more than /u.exec(error.message)?.[1]];
  }
  return undefined;
};

// What listing the colorants of `bytes`, loaded under `load`, under `options` throws, as refusalOf gives it.
const refusal = (bytes: Uint8Array, options: ListColorantsOptions, load: LoadOptions = UNCACHED): ReturnType<typeof refusalOf> =>
  refusalOf(() => listColorants(loadDocument(bytes, load), options));

// What walking the second page of twoFonts under `bound` throws, as refusalOf gives it, with `visit` run at each paint with the document.
const walkRefusal = (bound: number | undefined, visit: (document: ReturnType<typeof loadDocument>) => void): ReturnType<typeof refusalOf> => {
  const document = loadDocument(twoFonts, UNCACHED);
  return refusalOf(() =>
    walkPaints(
      document,
      1,
      () => {
        visit(document);
        return undefined;
      },
      bound === undefined ? {} : { maxHeldBytes: bound },
    ),
  );
};

const heldBy = (holder: string): readonly [boolean, string, string] => [true, 'max-held-bytes', holder];

// What the document holds in every call here: none of its caches keep anything, its cross-reference index counts 16 bytes for each object number and it kept no warning or edit.
const documentHolders = (objectNumbers: number): Record<string, readonly [number, number]> => ({
  'The parsed-object caches': [0, 0],
  'The cross-reference index': [16 * objectNumbers, 0],
  'The document warnings': [0, 0],
  'The edited objects': [0, 0],
  'The endstream index': [0, 0],
  'The table of shared resources': [0, 0],
});

// The holders of every call here, as the call makes them, with what the document holds of `objectNumbers` object numbers.
const callHolders = (
  objectNumbers: number,
  varying: { readonly fonts: number; readonly interpretation: number; readonly dropped: number },
): Record<string, readonly [number, number]> => ({
  ...documentHolders(objectNumbers),
  'The font cache': [varying.fonts, 0],
  'The optional content': [0, 0],
  'The content interpretation': [varying.interpretation, 0],
  'The clipping paths': [0, 0],
  'The kept content': [0, 0],
  'The dropped fonts kept': [varying.dropped, 0],
});

// Lists the colorants of the first page of `document`, under no bound of its own.
const listFirst = (document: ReturnType<typeof loadDocument>): void => {
  listColorants(document, { pages: [0] });
};

describe('listColorants under a held-bytes ledger with a bound', () => {
  it('keeps every font of a call whose fonts count past 16 MiB, charging nothing more, under a bound that is not reached', () => {
    const many = manyFonts(240);
    expect(holders(many)).toStrictEqual({
      // The fonts at 1.15 times their count, beside the cross-reference index and the content interpretation.
      peak: 21_535_754,
      // Each of the 240 fonts counts 78,006 bytes: 4,096 for a simple font, 73,206 for its dictionary, 72,296 of them for its padding, and 704 for the glyph it keeps, so that all of them pass 16,777,216.
      holders: callHolders(340, { fonts: 18_721_440, interpretation: 658, dropped: 0 }),
    });
    const unbounded = listed(many, {}, undefined, {});
    expect(listed(many, { maxHeldBytes: Number.MAX_SAFE_INTEGER }, undefined, {})).toStrictEqual(unbounded);
    expect(names(unbounded)).toStrictEqual([['Spot text'], ['Spot text']]);
  });

  it('charges a font written directly as without a bound, keeping nothing to compare a later value with', () => {
    expect(listed(directFont, { maxHeldBytes: Number.MAX_SAFE_INTEGER }, undefined, {})).toStrictEqual(listed(directFont, {}, undefined, {}));
  });

  it('gives everything back when a holder refuses, whichever refuses', () => {
    // The font cache, refused the Type 3 font, and the content interpretation, refused the operands of the first Tf beside the 1,632 bytes of the cross-reference index.
    for (const [bytes, maxBytes, holder] of [
      [twoFonts, 59_960, 'The font cache'],
      [readAgain, 1700, 'The content interpretation'],
    ] as const) {
      const held = new HeldBytes({ maxBytes, reason: 'max-held-bytes', call: 'listColorants' });
      expect(() => listed(bytes, {}, held)).toThrow(expect.objectContaining({ reason: 'max-held-bytes' }));
      expect([held.usedBytes, held.accounts.filter(({ rawBytes }) => rawBytes > 0)]).toStrictEqual([0, []]);
      expect(refusal(bytes, { maxHeldBytes: maxBytes })).toStrictEqual(heldBy(holder));
    }
  });

  it('takes nothing without a bound', () => {
    const held = new HeldBytes();
    listed(twoFonts, {}, held);
    expect([held.accounts, held.usedBytes]).toStrictEqual([[], 0]);
  });
});

describe('listColorants maxHeldBytes', () => {
  it('drops a font for another holder and reads it again when next selected, charged its count, with the colorants of a call without a bound', () => {
    const unbounded = listed(readAgain);
    // 62,000 bytes hold the font, at 57,960, or the array, at 48,368 with the 0 after it, beside the 1,632 of the cross-reference index, but not both.
    const bounded = listed(readAgain, { maxHeldBytes: 62_000 });
    expect(bounded.pages).toStrictEqual(unbounded.pages);
    expect(names(unbounded)).toStrictEqual([['Glyph fill,type3-glyph'], ['Glyph fill,type3-glyph']]);
    // The 50,400 bytes the font counts, charged as the array drops it, the 1,089 loading it again charges, and the 1,943 of reading the tint transform again, whose parsed object was dropped before the font.
    expect(bounded.processed - unbounded.processed).toBe(53_432);
  });

  it('drops the font read least recently, not the one loaded first', () => {
    const font = { body: `<</Type/Font/Subtype/Type1/BaseFont/Helvetica${pad(300)}>>` };
    const resources = '/Font<</FA 100 0 R/FB 101 0 R/FC 102 0 R>>';
    const bytes = textPdfBytes({
      pages: [
        { content: 'BT /FA 1 Tf (a) Tj /FB 1 Tf (a) Tj /FA 1 Tf (a) Tj /FC 1 Tf (a) Tj ET', resources },
        { content: 'BT /FB 1 Tf (a) Tj /FA 1 Tf (a) Tj ET', resources },
      ],
      objects: [100, 101, 102].map(number => ({ number, ...font })),
    });
    const bounded = listed(bytes, { maxHeldBytes: 66_000 });
    expect(bounded.pages).toStrictEqual(listed(bytes).pages);
    // At FC's load the font read least recently is FB, while the first loaded is FA, so that dropping in the order the fonts were loaded would drop FA instead and charge 562,622 bytes.
    expect(bounded.processed).toBe(590_228);
  });

  it("empties the document's caches before it drops a font for another, keeping both fonts where they fit without the caches", () => {
    // 100,677 bytes hold both fonts beside what the call holds, as the peak with the caches off gives, but not beside the parsed objects the cache keeps.
    const held = new HeldBytes({ maxBytes: 100_677, reason: 'max-held-bytes', call: 'listColorants' });
    const cached = listed(twoFonts, {}, held, {});
    expect(cached.pages).toStrictEqual(listed(twoFonts, {}, undefined, {}).pages);
    expect(held.peakBytes).toBe(100_677);
    // The parsed objects fill the room the fonts leave and give it back as each font needs it, so that both fonts, 85,206 bytes, are kept together.
    expect(Object.fromEntries(held.accounts.map(({ holder, peakBytes, rawBytes }) => [holder, [peakBytes, rawBytes] as const]))).toStrictEqual({
      ...callHolders(103, { fonts: 85_206, interpretation: 1042, dropped: 0 }),
      'The parsed-object caches': [64_488, 0],
    });
  });

  it('lists at the smallest bound that holds the largest font beside what the call holds, and refuses one byte below it', () => {
    const held = new HeldBytes({ maxBytes: 59_961, reason: 'max-held-bytes', call: 'listColorants' });
    expect(listed(twoFonts, {}, held).pages).toStrictEqual(listed(twoFonts).pages);
    // The Type 3 font's 50,400 bytes at 1.15 times, 57,960, the 1,648 bytes of the cross-reference index and the 353 the content interpretation holds as the font keeps its glyph; the Helvetica font, 34,806 bytes, drops the Type 3 font and is dropped for it on the second page.
    expect(held.peakBytes).toBe(59_961);
    expect(Object.fromEntries(held.accounts.map(({ holder, peakBytes, rawBytes }) => [holder, [peakBytes, rawBytes] as const]))).toStrictEqual(
      // The Type 3 font enters the reserve of dropped fonts when the content interpretation needs room while a graphics state still selects it.
      callHolders(103, { fonts: 50_400, interpretation: 1042, dropped: 50_400 }),
    );
    expect([refusal(twoFonts, { maxHeldBytes: 59_961 }), refusal(twoFonts, { maxHeldBytes: 59_960 })]).toStrictEqual([undefined, heldBy('The font cache')]);
  });

  it('takes the smaller of its own bound and the document cap LoadOptions.maxHeldBytes sets', () => {
    expect([
      refusal(twoFonts, { maxHeldBytes: 59_961 }, { ...UNCACHED, maxHeldBytes: 59_960 }),
      refusal(twoFonts, { maxHeldBytes: 59_960 }, { ...UNCACHED, maxHeldBytes: 59_961 }),
      refusal(twoFonts, { maxHeldBytes: 59_961 }, { ...UNCACHED, maxHeldBytes: 59_961 }),
      // The cap alone bounds a call that sets no bound of its own.
      refusal(twoFonts, {}, { ...UNCACHED, maxHeldBytes: 59_961 }),
      refusal(twoFonts, {}, { ...UNCACHED, maxHeldBytes: 59_960 }),
    ]).toStrictEqual([heldBy('The font cache'), heldBy('The font cache'), undefined, undefined, heldBy('The font cache')]);
  });

  it('counts what it holds in the bound of a call it runs inside', () => {
    // The walk of the second page alone holds at most 71,857 bytes; the colorants of the first page, listed at the paint, hold the same font in a cache of their own beside it, which the bound of the walk refuses.
    expect([walkRefusal(80_000, () => undefined), walkRefusal(80_000, listFirst), walkRefusal(undefined, listFirst)]).toStrictEqual([
      undefined,
      heldBy('The font cache'),
      undefined,
    ]);
  });

  it('refuses a bound that is not a non-negative safe integer, naming it, and reads null as absent', () => {
    for (const maxHeldBytes of [-1, 1.5, Number.POSITIVE_INFINITY]) {
      expect(() => listColorants(loadDocument(twoFonts), { maxHeldBytes })).toThrow(InvalidArgumentError);
      expect(() => listColorants(loadDocument(twoFonts), { maxHeldBytes })).toThrow(/maxHeldBytes/u);
    }
    // A null bound leaves the document cap alone to bound the call, listing at the smallest bound and refusing one byte below it.
    // @ts-expect-error -- a caller without type checking can pass null.
    const nulled: ListColorantsOptions = { maxHeldBytes: null };
    expect([refusal(twoFonts, nulled, { ...UNCACHED, maxHeldBytes: 59_961 }), refusal(twoFonts, nulled, { ...UNCACHED, maxHeldBytes: 59_960 })]).toStrictEqual([
      undefined,
      heldBy('The font cache'),
    ]);
  });
});

// A page that shows a glyph of a CIDFontType2 font whose CIDToGIDMap stream of `length` bytes, hex-encoded, maps CID 1 to glyph 1 and every other CID to glyph 0 (ISO 32000-1:2008, Table 117).
const mapped = (length: number): Uint8Array =>
  textPdfBytes({
    pages: [{ content: 'BT /A 10 Tf 10 10 Td <0001> Tj ET', resources: '/Font<</A 100 0 R>>' }],
    objects: [
      { number: 100, body: '<</Type/Font/Subtype/Type0/BaseFont/Boxes/Encoding/Identity-H/DescendantFonts[101 0 R]>>' },
      {
        number: 101,
        body: '<</Type/Font/Subtype/CIDFontType2/BaseFont/Boxes/CIDSystemInfo<</Registry(Adobe)/Ordering(Identity)/Supplement 0>>/DW 500/CIDToGIDMap 103 0 R/FontDescriptor 102 0 R>>',
      },
      { number: 102, body: '<</Type/FontDescriptor/FontName/Boxes/Flags 4/Ascent 800/Descent -200>>' },
      { number: 103, body: streamBody('/Filter/ASCIIHexDecode', `${Array.from({ length }, (_, at) => (at === 3 ? '01' : '00')).join('')}>`) },
    ],
  });
const map = mapped(40_000);

// A page that shows a glyph of a CIDFontType2 font whose W array gives each of CIDs 0 to 499 a width in a group of its own (ISO 32000-1:2008, 9.7.4.3), so that its lookup is built and charged one entry at a time.
const widths = textPdfBytes({
  pages: [{ content: 'BT /A 10 Tf 10 10 Td <0001> Tj ET', resources: '/Font<</A 100 0 R>>' }],
  objects: [
    { number: 100, body: '<</Type/Font/Subtype/Type0/BaseFont/Boxes/Encoding/Identity-H/DescendantFonts[101 0 R]>>' },
    {
      number: 101,
      body: `<</Type/Font/Subtype/CIDFontType2/BaseFont/Boxes/CIDSystemInfo<</Registry(Adobe)/Ordering(Identity)/Supplement 0>>/DW 500/W[${Array.from({ length: 500 }, (_, cid) => `${String(cid)}[500]`).join(' ')}]/FontDescriptor 102 0 R>>`,
    },
    { number: 102, body: '<</Type/FontDescriptor/FontName/Boxes/Flags 4/Ascent 800/Descent -200>>' },
  ],
});

// What listing the colorants of `bytes` under `maxHeldBytes` throws, as refusalOf gives it, with the processed bytes the call charged.
const chargedRefusal = (bytes: Uint8Array, maxHeldBytes: number): { readonly refusal: ReturnType<typeof refusalOf>; readonly processed: number } => {
  const document = loadDocument(bytes, UNCACHED);
  const budget = createBudget([document]);
  const refused = refusalOf(() => budget.run(() => listColorants(document, { maxHeldBytes })));
  return { refusal: refused, processed: budget.processedBytes.spent };
};

describe('listColorants maxHeldBytes over a W lookup', () => {
  it('takes the lookup as it is built, refusing it entry by entry before the font is counted', () => {
    // Each entry is charged and taken at 144 bytes before it is built, which the font cache counts at 1.15 times, 165 or 166 bytes; a bound 166 bytes above another lets exactly one more entry be built and charged before the refusal, where one that took the lookups only with the font's count would refuse both at that count, charged alike. At 96,335 every entry is built, and the font is refused as its count is taken.
    const early = chargedRefusal(widths, 54_335);
    const next = chargedRefusal(widths, 54_501);
    const late = chargedRefusal(widths, 96_335);
    expect([early.refusal, next.refusal, late.refusal, next.processed - early.processed, late.processed]).toStrictEqual([
      heldBy('The font cache'),
      heldBy('The font cache'),
      heldBy('The font cache'),
      144,
      281_938,
    ]);
  });
});

describe('listColorants maxHeldBytes over a CIDToGIDMap stream', () => {
  it('takes the map as its decoder writes it, listing at the peak the decode sets and refusing the map one byte below it', () => {
    // The font cache peaks at 105,536 bytes as the decoder copies the map out: the decoder's buffer of 65,536 bytes, grown from 256 by doubling, beside the 40,000 bytes of the map, which stay taken until the font cache counts the font. At 1.15 times that counts 121,367 bytes, beside the 2,097 the call holds then.
    const counted = holders(map);
    expect([counted.peak, counted.holders['The font cache']]).toStrictEqual([123_464, [105_536, 0]]);
    expect(listed(map, { maxHeldBytes: 123_464 })).toStrictEqual(listed(map));
    expect(refusal(map, { maxHeldBytes: 123_463 })).toStrictEqual(heldBy('The font cache'));
  });

  it('refuses the map before its decoder has written all of it', () => {
    // At 115,146 bytes, one short of the 2,097 the call holds and the 113,050 its decoder's 98,304 bytes count at 1.15 as its buffer grows to 65,536 bytes beside the 32,768 it replaces, the 7,232 bytes of the map past the 32,768 it wrote are neither written nor charged; at 123,463 the map is refused only as it is copied out of a buffer holding all of it.
    const early = chargedRefusal(map, 115_146);
    const late = chargedRefusal(map, 123_463);
    expect([early.refusal, late.refusal, late.processed - early.processed]).toStrictEqual([heldBy('The font cache'), heldBy('The font cache'), 7232]);
  });

  it('gives back the decoded map right before the font cache takes the count of its font, which includes it', () => {
    // With a map of 32,000 bytes the decode peaks at 64,768 bytes, its buffer of 32,768 beside the map, and the font cache then counts the font at 41,586, the map among it, so that counting the map a second time beside that count would reach 73,586.
    const counted = holders(mapped(32_000));
    expect([counted.peak, counted.holders['The font cache']]).toStrictEqual([76_581, [64_768, 0]]);
  });
});
