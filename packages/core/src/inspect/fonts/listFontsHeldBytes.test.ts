import type { LoadOptions } from '../../document/loadDocument.ts';
import type { FontInventory, ListFontsOptions } from './listFonts.ts';

import { describe, expect, it } from 'vitest';

import { hexText } from '../../bytes/hexText.ts';
import { createBudget } from '../../document/budget.ts';
import { loadDocument } from '../../document/loadDocument.ts';
import { InvalidArgumentError } from '../../error/invalidArgumentError.ts';
import { ResourceLimitError } from '../../error/resourceLimitError.ts';
import { HeldBytes } from '../../operation/heldBytes.ts';
import { latin1Bytes, streamBody } from '../../testing/pdfBuilder.ts';
import { textPdfBytes } from '../../testing/textPdf.ts';
import { walkPaints } from '../paints/walkPaints.ts';

import { listFonts, listFontsHeld } from './listFonts.ts';

// A bound no call here comes near, so that the ledger refuses nothing and its holders take through it.
const LARGE = { maxBytes: 2 ** 40, reason: 'max-processed-bytes', call: 'listFonts' } as const;
// With no parsed object kept between reads, the document's caches count nothing, so that a reservation is made room for by dropping fonts alone.
const UNCACHED = { parsedObjectCacheBytes: 0 } as const satisfies LoadOptions;

// `count` fonts, padded with an array of 1,000 numbers so that each counts 77,302 bytes, and 78,006 once it keeps a glyph, each shown on every one of `pages` pages.
const paddedFonts = (count: number, pages = 1): Uint8Array => {
  const numbers = Array.from({ length: count }, (_, at) => 100 + at);
  const page = {
    content: `BT ${numbers.map(number => `/F${String(number)} 1 Tf (a) Tj`).join(' ')} ET`,
    resources: `/Font<<${numbers.map(number => `/F${String(number)} ${String(number)} 0 R`).join('')}>>`,
  };
  return textPdfBytes({
    pages: Array.from({ length: pages }, () => page),
    objects: numbers.map(number => ({ number, body: `<</Type/Font/Subtype/Type1/BaseFont/Helvetica/Pad[${'0 '.repeat(1000)}]>>` })),
  });
};

// A page that shows the one glyph of a Type 3 font whose procedure is the stream object given.
const type3With = (glyph: string, content = ''): Uint8Array =>
  textPdfBytes({
    pages: [{ content, resources: '/Font<</T 100 0 R>>' }],
    objects: [
      {
        number: 100,
        body: '<</Type/Font/Subtype/Type3/FontBBox[0 0 1 1]/FontMatrix[1 0 0 1 0 0]/CharProcs<</g 101 0 R>>/Encoding<</Differences[97/g]>>/FirstChar 97/LastChar 97/Widths[1]>>',
      },
      { number: 101, body: glyph },
    ],
  });

// A Type 3 font whose one glyph procedure is hex-encoded and decodes to 20,024 bytes: a rectangle after a comment.
const procedure = `1000 0 d0 %${'x'.repeat(20_000)}\n0 0 1 1 re f`;
const type3 = type3With(streamBody('/Filter/ASCIIHexDecode', `${hexText(latin1Bytes(procedure))}>`));

// A glyph procedure of `length` bytes that draws an inline image whose data white space separates from EI.
const spacedImage = (length: number): string => {
  const image = '1000 0 d0 BI /W 1 /H 1 /BPC 8 /CS /G ID A';
  return streamBody('', `${image}${' '.repeat(length - image.length - 2)}EI`);
};

interface Listed {
  readonly inventory: FontInventory;
  readonly processed: number;
}

// What listing the fonts of `bytes`, freshly loaded under `load`, returns and charges, under `options` and with `held` as the call's ledger when one is given.
const listed = (bytes: Uint8Array, options: ListFontsOptions = {}, held?: HeldBytes, load: LoadOptions = UNCACHED): Listed => {
  const document = loadDocument(bytes, load);
  const budget = createBudget([document]);
  const inventory = budget.run(() => (held === undefined ? listFonts(document, options) : listFontsHeld(document, options, held)));
  return { inventory, processed: budget.processedBytes.spent };
};

// The most each holder that took anything took at once, and the ledger's peak, after checking that the call returns and charges what one without a ledger does and gives everything back.
const holders = (bytes: Uint8Array, options: ListFontsOptions = {}): { readonly holders: Record<string, number> } => {
  const held = new HeldBytes(LARGE);
  expect(listed(bytes, options, held)).toStrictEqual(listed(bytes, options));
  expect([held.usedBytes, held.accounts.filter(({ rawBytes }) => rawBytes > 0)]).toStrictEqual([0, []]);
  return { holders: Object.fromEntries(held.accounts.flatMap(({ holder, peakBytes }) => (peakBytes > 0 ? [[holder, peakBytes]] : []))) };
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

const refusal = (bytes: Uint8Array, options: ListFontsOptions, load: LoadOptions = UNCACHED): ReturnType<typeof refusalOf> =>
  refusalOf(() => listFonts(loadDocument(bytes, load), options));

// What walking a page that shows a padded font under a bound that holds the font once throws, as refusalOf gives it, with `visit` run at each paint with the document.
const walkRefusal = (visit: (document: ReturnType<typeof loadDocument>) => void): ReturnType<typeof refusalOf> => {
  const document = loadDocument(paddedFonts(1), UNCACHED);
  return refusalOf(() =>
    walkPaints(
      document,
      0,
      () => {
        visit(document);
        return undefined;
      },
      { maxHeldBytes: 120_000 },
    ),
  );
};

const listAgain = (document: ReturnType<typeof loadDocument>): void => {
  listFonts(document);
};

// A font with each subset tag, embedding a program of its own, all of one length, so that only the problems of the entries tell the counts of two files apart.
const subsets = (...tags: ReadonlyArray<string>): Uint8Array =>
  textPdfBytes({
    pages: [{ resources: `/Font<<${tags.map((_, at) => `/F${String(at)} 10${String(at)} 0 R`).join('')}>>` }],
    objects: tags.flatMap((tag, at) => [
      { number: 100 + at, body: `<</Type/Font/Subtype/TrueType/BaseFont/${tag}+Arial/FontDescriptor 11${String(at)} 0 R>>` },
      { number: 110 + at, body: `<</Type/FontDescriptor/FontName/${tag}+Arial/FontFile2 12${String(at)} 0 R>>` },
      { number: 120 + at, body: streamBody('', `program ${String(at)}`) },
    ]),
  });

// The details of the reused subset tags the fonts of `bytes` have as problems.
const reusedTags = (bytes: Uint8Array): ReadonlyArray<string> =>
  listed(bytes, { shownOn: false }).inventory.fonts.flatMap(({ problems }) =>
    problems.filter(({ code }) => code === 'subset-tag-reused').map(({ detail }) => detail),
  );

// Pages whose Resources is no dictionary, whose reason of 45 characters the call returns for the first 1,024 pages and keeps for every page.
const damagedPages = (pages: number): Uint8Array => textPdfBytes({ pages: Array.from({ length: pages }, () => ({ entries: '/Resources[1 2]' })) });

const heldBy = (holder: string): readonly [boolean, string, string] => [true, 'max-held-bytes', holder];

describe('listFonts under a held-bytes ledger with a bound', () => {
  it('counts the fonts it keeps and the inventory it returns, charging and returning what a call without one does', () => {
    expect(holders(paddedFonts(3, 2)).holders).toStrictEqual({
      'The cross-reference index': 16 * 103,
      'The font cache': 3 * 78_006,
      // Each entry counts 768 bytes, 233 and 229 for its name Helvetica and its subtype Type1, 10 for its key and 64 for the two pages that reach it and the two that show it.
      'The font inventory': 3 * (768 + 233 + 229 + 10 + 64),
      'The content interpretation': 658,
    });
  });

  it('counts the problems of an entry and the unreadable reasons', () => {
    // The second page's Resources is no dictionary, whose reason of 45 characters the call returns and keeps to compare with what the content reports.
    const bytes = textPdfBytes({
      pages: [{ resources: '/Font<</F1<</Type/Font/Subtype/Type3>>>>' }, { entries: '/Resources[1 2]' }],
    });
    const { fonts, unreadable } = listed(bytes).inventory;
    const [font] = fonts;
    const problems = font?.problems.map(({ detail }) => 96 + 2 * detail.length) ?? [];
    expect([problems.length, unreadable]).toStrictEqual([2, [{ page: 1, reason: 'the Resources of the page is not a dictionary' }]]);
    // The entry has no name, a subtype of 5 bytes, the key direct:3.0:4631 and one page.
    const entry = 768 + 229 + 2 * 15 + 16 + problems.reduce((sum, units) => sum + units, 0);
    expect(holders(bytes, { shownOn: false }).holders['The font inventory']).toBe(entry + 2 * (256 + 2 * 45));
  });

  it('counts the problem of each entry whose subset tag another program has', () => {
    const [reused, distinct] = [subsets('ABCDEF', 'ABCDEF'), subsets('ABCDEF', 'GHIJKL')];
    const detail = 'other fonts with the tag ABCDEF embed different programs';
    expect([reusedTags(reused), reusedTags(distinct)]).toStrictEqual([[detail, detail], []]);
    const counted = [reused, distinct].map(bytes => holders(bytes, { shownOn: false }).holders['The font inventory'] ?? 0);
    expect((counted[0] ?? 0) - (counted[1] ?? 0)).toBe(2 * (96 + 2 * detail.length));
  });

  it('counts the entry that tells how many unreadable reasons were left out', () => {
    const reason = '1 further unreadable entries were not kept past the first 1024';
    expect(listed(damagedPages(1025), { shownOn: false }).inventory.unreadable.at(-1)).toStrictEqual({ page: -1, reason, omitted: 1 });
    const kept = 256 + 2 * 45;
    expect([1024, 1025].map(pages => holders(damagedPages(pages), { shownOn: false }).holders['The font inventory'])).toStrictEqual([
      1024 * 2 * kept,
      1024 * 2 * kept + kept + 256 + 2 * reason.length,
    ]);
  });

  it('counts the operands and the table that finding the end of an inline image needs while it reads a Type 3 glyph procedure', () => {
    // Five names of eight bytes together at 336 bytes each and three integers at 96, beside four bytes for each 64 of the procedure; unfiltered data counts nothing.
    const operands = 5 * 336 + 8 + 3 * 96;
    const lengths = [128_000, 256_000];
    expect(lengths.map(length => holders(type3With(spacedImage(length)), { shownOn: false }).holders['The Type 3 glyph procedures'])).toStrictEqual(
      lengths.map(length => operands + 4 * (length / 64)),
    );
    // The font reads the procedure once more to tell what showing the glyph paints.
    const shown = lengths.map(length => holders(type3With(spacedImage(length), 'BT /T 1 Tf (a) Tj ET')).holders);
    const [short = {}, long = {}] = shown;
    expect(
      ['The Type 3 glyph procedures', 'The font cache', 'The content interpretation'].map(holder => (long[holder] ?? 0) - (short[holder] ?? 0)),
    ).toStrictEqual(Array.from({ length: 3 }, () => 4 * (128_000 / 64)));
  });

  it('counts what it keeps of a glyph procedure that the resources of another page can tell more of', () => {
    // Each names a resource: a font, an XObject the page has none of, and a space whose size would let the procedure be read.
    const [settled = 0, ...open] = ['/F1 1 Tf', '/Im0 Do', 'BI /W 4 /H 1 /BPC 8 /CS /Z ID abcd EI<ggg>\nEI'].map(
      operations => holders(type3With(streamBody('', `1000 0 d0 ${operations}`)), { shownOn: false }).holders['The font inventory'] ?? 0,
    );
    // A reading counts 1,024 bytes, and a name it draws 192 and three for each of its three characters.
    expect(open.map(bytes => bytes - settled)).toStrictEqual([1024 + 192 + 9, 1024]);
  });

  it('takes nothing without a bound', () => {
    const held = new HeldBytes();
    listed(paddedFonts(1), {}, held);
    expect([held.accounts, held.usedBytes]).toStrictEqual([[], 0]);
  });
});

describe('listFonts maxHeldBytes', () => {
  it('drops the fonts it has listed for the next one, charging their counts, with the inventory of a call without a bound', () => {
    const fonts = paddedFonts(2);
    const unbounded = listed(fonts);
    const bounded = listed(fonts, { maxHeldBytes: 120_000 });
    expect(bounded.inventory).toStrictEqual(unbounded.inventory);
    expect(unbounded.inventory.fonts.map(({ key, pages, shownOn }) => [key, pages, shownOn])).toStrictEqual([
      ['100.0', [0], [0]],
      ['101.0', [0], [0]],
    ]);
    // The font listed first is dropped for the other, and that one, with the glyph it then keeps, for the first as the content selects it.
    expect(bounded.processed - unbounded.processed).toBe(77_302 + 78_006);
  });

  it('lists at the smallest bound that holds a font beside the entries before it, and refuses one byte below it', () => {
    // A font at 1.15 times its 77,302 bytes, the first entry's 1,256 and page index, and the 1,632 bytes of the cross-reference index.
    const smallest = 88_898 + 1256 + 1632;
    const fonts = paddedFonts(2);
    expect(listed(fonts, { shownOn: false, maxHeldBytes: smallest }).inventory).toStrictEqual(listed(fonts, { shownOn: false }).inventory);
    expect(refusal(fonts, { shownOn: false, maxHeldBytes: smallest - 1 })).toStrictEqual(heldBy('The font cache'));
  });

  it('refuses the inventory past the bound, once the fonts are dropped', () => {
    // One entry with a page index for each of 6,000 pages, which count more than the font, beside 16 bytes for each object number.
    const pages = 6000;
    const bytes = textPdfBytes({
      pages: Array.from({ length: pages }, () => ({ resources: '/Font<</F1 6003 0 R>>' })),
      objects: [{ number: pages + 3, body: '<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>' }],
    });
    const smallest = 768 + 233 + 229 + 2 * '6003.0'.length + 16 * pages + 16 * (pages + 4);
    expect([refusal(bytes, { shownOn: false, maxHeldBytes: smallest }), refusal(bytes, { shownOn: false, maxHeldBytes: smallest - 1 })]).toStrictEqual([
      undefined,
      heldBy('The font inventory'),
    ]);
  });

  it('counts each buffer the decoding of a Type 3 glyph procedure writes into, refusing one that does not fit', () => {
    // The decoder's buffer of 32,768 bytes beside the 20,024 it copies out, and the 1,632 bytes of the cross-reference index, once the font is dropped.
    const smallest = 32_768 + 20_024 + 1632;
    expect(listed(type3, { maxHeldBytes: smallest }).inventory).toStrictEqual(listed(type3).inventory);
    expect(refusal(type3, { maxHeldBytes: smallest - 1 })).toStrictEqual(heldBy('The Type 3 glyph procedures'));
  });

  it('takes the smaller of its own bound and the document cap LoadOptions.maxHeldBytes sets, which bounds it alone too', () => {
    const smallest = 32_768 + 20_024 + 1632;
    const refused = heldBy('The Type 3 glyph procedures');
    expect([
      refusal(type3, { maxHeldBytes: smallest }, { ...UNCACHED, maxHeldBytes: smallest - 1 }),
      refusal(type3, { maxHeldBytes: smallest - 1 }, { ...UNCACHED, maxHeldBytes: smallest }),
      refusal(type3, {}, { ...UNCACHED, maxHeldBytes: smallest }),
      refusal(type3, {}, { ...UNCACHED, maxHeldBytes: smallest - 1 }),
    ]).toStrictEqual([refused, refused, undefined, refused]);
  });

  it('counts what it holds in the bound of a call it runs inside', () => {
    expect([walkRefusal(() => undefined), walkRefusal(listAgain)]).toStrictEqual([undefined, heldBy('The font cache')]);
  });

  it('refuses a bound that is not a non-negative safe integer, naming it', () => {
    for (const maxHeldBytes of [-1, 1.5, Number.POSITIVE_INFINITY]) {
      expect(() => listFonts(loadDocument(type3), { maxHeldBytes })).toThrow(InvalidArgumentError);
      expect(() => listFonts(loadDocument(type3), { maxHeldBytes })).toThrow(/maxHeldBytes/u);
    }
  });
});
