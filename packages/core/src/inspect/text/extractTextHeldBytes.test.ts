import type { LoadOptions } from '../../document/loadDocument.ts';
import type { RandomAccessSource } from '../../parse/sourcePages.ts';
import type { TestObject } from '../../testing/pdfBuilder.ts';
import type { ExtractTextOptions, PageText, TextFont } from './extractText.ts';

import { describe, expect, it } from 'vitest';

import { createBudget } from '../../document/budget.ts';
import { HeldBytes } from '../../document/heldBytes.ts';
import { loadDocument } from '../../document/loadDocument.ts';
import { InvalidArgumentError } from '../../error/invalidArgumentError.ts';
import { ResourceLimitError } from '../../error/resourceLimitError.ts';
import { latin1Text, streamBody } from '../../testing/pdfBuilder.ts';
import { syntheticTrueType } from '../../testing/syntheticTrueType.ts';
import { textPdfBytes } from '../../testing/textPdf.ts';

import { extractText, extractTextHeld } from './extractText.ts';

// A bound no page here comes near, so that the ledger refuses nothing and its holders take through it.
const LARGE = { maxBytes: 2 ** 40, reason: 'max-processed-bytes', call: 'extractText' } as const;
// With no parsed object kept between reads, the document's caches count nothing, so a reservation is never made room for by dropping them, and the counted peak is where the call refuses.
const UNCACHED = { parsedObjectCacheBytes: 0 } as const satisfies LoadOptions;

const program = syntheticTrueType({ name: 'Mono', glyphs: [{ advance: 500 }, { advance: 500, box: [0, 0, 500, 700] }], characters: [[0x41, 1]] });

// A Type 0 font over a CIDFontType2 font with an Identity CIDToGIDMap, so that each glyph's index is known and its ink box is read from the embedded program (ISO 32000-1:2008, 9.7.4.2 and Table 117), which the FontFile2 stream holds hex-encoded unless `raw`, so that decoding it makes a buffer of its own.
const cidFont = (raw = false): ReadonlyArray<TestObject> => [
  { number: 100, body: '<</Type/Font/Subtype/Type0/BaseFont/Mono/Encoding/Identity-H/DescendantFonts[101 0 R]>>' },
  {
    number: 101,
    body: '<</Type/Font/Subtype/CIDFontType2/BaseFont/Mono/CIDSystemInfo<</Registry(Adobe)/Ordering(Identity)/Supplement 0>>/FontDescriptor 102 0 R/CIDToGIDMap/Identity/DW 500>>',
  },
  { number: 102, body: '<</Type/FontDescriptor/FontName/Mono/Flags 32/Ascent 800/Descent -200/FontFile2 103 0 R>>' },
  {
    number: 103,
    body: raw
      ? streamBody('', latin1Text(program))
      : streamBody('/Filter/ASCIIHexDecode', `${[...program].map(byte => byte.toString(16).padStart(2, '0')).join('')}>`),
  },
];

// A page showing `count` glyphs of CID 1 in one string.
const glyphs = (count: number, raw = false): Uint8Array =>
  textPdfBytes({ pages: [{ content: `BT /T 10 Tf 1 1 Td <${'0001'.repeat(count)}> Tj ET`, resources: '/Font<</T 100 0 R>>' }], objects: cidFont(raw) });

// A page showing one glyph and then 200 opaque rectangle fills of different widths, the first 12 of which reach its box, so that the fills kept to test it against are most of what the call holds, and a repeat of the first, which the fills kept count again and the index, having seen its rectangle under its clip, does not.
const covers = textPdfBytes({
  pages: [
    {
      content: `BT /T 10 Tf 1 1 Td <0001> Tj ET 0 g ${Array.from({ length: 200 }, (_, at) => `${String(at)} 0 ${String(1000 + at)} 20 re f`).join(' ')} 0 0 1000 20 re f`,
      resources: '/Font<</T 100 0 R>>',
    },
  ],
  objects: cidFont(),
});

// A page showing three glyphs of a Type 3 font in three shows of one glyph under a clip, inside a marked-content sequence with an MCID, whose procedure paints a filled square after a d1 (ISO 32000-1:2008, 9.6.5, Table 113), so that each show's pending glyph replaces the one before it.
const type3 = textPdfBytes({
  pages: [{ content: 'q 0 0 50 50 re W n BT /F3 10 Tf 1 1 Td /P <</MCID 3>> BDC (a) Tj (a) Tj (a) Tj EMC ET Q', resources: '/Font<</F3 110 0 R>>' }],
  objects: [
    {
      number: 110,
      body: '<</Type/Font/Subtype/Type3/FontBBox[0 0 1000 1000]/FontMatrix[0.001 0 0 0.001 0 0]/CharProcs<</a 111 0 R>>/Encoding<</Differences[97/a]>>/FirstChar 97/LastChar 97/Widths[1000]>>',
    },
    { number: 111, body: streamBody('', '1000 0 0 0 1000 1000 d1 0 0 1000 1000 re f') },
  ],
});

// `bytes` as a RandomAccessSource, which the document reads in pages on demand.
const randomAccess = (bytes: Uint8Array): RandomAccessSource => ({
  byteLength: bytes.length,
  read(offset, target) {
    target.set(bytes.subarray(offset, offset + target.length));
    return target.length;
  },
});

// A page's text with each font's embedded cmap, whose functions two loads make anew, replaced by the characters it maps glyph 1 from, so that the texts of two loads can be compared whole.
type ComparableText = Omit<PageText, 'fonts'> & {
  readonly fonts: ReadonlyArray<Omit<TextFont, 'cmap'> & { readonly cmap: ReadonlyArray<number> | undefined }>;
};

const comparable = (text: PageText): ComparableText => ({ ...text, fonts: text.fonts.map(font => ({ ...font, cmap: font.cmap?.characters(1) })) });

interface Extracted {
  readonly text: ComparableText;
  readonly processed: number;
}

// What extracting the first page of `bytes`, freshly loaded under `load`, gives and charges, under `options` and with `held` as the call's ledger when one is given.
const extracted = (bytes: Uint8Array | RandomAccessSource, options: ExtractTextOptions = {}, held?: HeldBytes, load: LoadOptions = UNCACHED): Extracted => {
  const document = loadDocument(bytes, load);
  const budget = createBudget([document]);
  const text = budget.run(() => (held === undefined ? extractText(document, 0, options) : extractTextHeld(document, 0, options, held)));
  return { text: comparable(text), processed: budget.processedBytes.spent };
};

// Each holder's peak and what it still takes after the call, under a ledger with a bound no reservation reaches, with the ledger's peak, after checking that the call extracts and charges what one without a ledger does and gives everything back.
const holders = (bytes: Uint8Array | RandomAccessSource): { readonly peak: number; readonly holders: Record<string, readonly [number, number]> } => {
  const held = new HeldBytes(LARGE);
  expect(extracted(bytes, {}, held)).toStrictEqual(extracted(bytes));
  expect(held.usedBytes).toBe(0);
  return {
    peak: held.peakBytes,
    holders: Object.fromEntries(held.accounts.map(({ holder, peakBytes, rawBytes }) => [holder, [peakBytes, rawBytes] as const])),
  };
};

// The holders every page here has, as the call makes them, with what the document holds: none of its caches keep anything, its cross-reference index counts 16 bytes for each object number and it kept no warning or edit.
const documentHolders = (objectNumbers: number): Record<string, readonly [number, number]> => ({
  'The parsed-object caches': [0, 0],
  'The cross-reference index': [16 * objectNumbers, 0],
  'The document warnings': [0, 0],
  'The edited objects': [0, 0],
  'The endstream index': [0, 0],
});

// The class, reason and holder of what extracting the first page of `bytes`, loaded under `load`, under `options` throws, the holder being what its detail names before "would hold"; undefined when it returns.
const refusal = (bytes: Uint8Array, options: ExtractTextOptions, load: LoadOptions = UNCACHED): readonly [boolean, string, string | undefined] | undefined => {
  try {
    extractText(loadDocument(bytes, load), 0, options);
  } catch (error: unknown) {
    if (!(error instanceof Error)) {
      throw error;
    }
    return [error instanceof ResourceLimitError, 'reason' in error ? String(error.reason) : '', /^(.+?) would hold more than /u.exec(error.message)?.[1]];
  }
  return undefined;
};

const heldBy = (holder: string): readonly [boolean, string, string] => [true, 'max-held-bytes', holder];

describe('extractText under a held-bytes ledger with a bound', () => {
  it('counts each glyph record with its code, so that three and seven glyphs differ by four records and their boxes', () => {
    expect([holders(glyphs(3)), holders(glyphs(7))]).toStrictEqual([
      {
        peak: 17_796,
        holders: {
          ...documentHolders(104),
          'The font metrics lookups': [2048, 0],
          'The font cache': [8355, 0],
          // The 796 bytes of the program, decoded from its hex form, which its ink boxes are read from.
          'The font programs': [796, 0],
          'The optional content': [0, 0],
          // 610 bytes a glyph: 608 and its two bytes of code, with no text, since nothing maps CID 1 to any.
          'The glyph records': [1830, 0],
          'The glyph boxes': [1008, 0],
          'The pending Type 3 glyphs': [0, 0],
          'The covers': [0, 0],
          'The cover index': [0, 0],
          'The content interpretation': [841, 0],
          'The clipping paths': [0, 0],
          'The kept content': [0, 0],
          'The dropped fonts kept': [0, 0],
        },
      },
      {
        peak: 21_912,
        holders: {
          ...documentHolders(104),
          'The font metrics lookups': [2048, 0],
          'The font cache': [8355, 0],
          'The font programs': [796, 0],
          'The optional content': [0, 0],
          'The glyph records': [4270, 0],
          'The glyph boxes': [2352, 0],
          'The pending Type 3 glyphs': [0, 0],
          'The covers': [0, 0],
          'The cover index': [0, 0],
          'The content interpretation': [1173, 0],
          'The clipping paths': [0, 0],
          'The kept content': [0, 0],
          'The dropped fonts kept': [0, 0],
        },
      },
    ]);
  });

  it('counts the fills kept to test glyphs against, and the index of those that reach a glyph', () => {
    expect(holders(covers)).toStrictEqual({
      peak: 46_812,
      holders: {
        ...documentHolders(104),
        'The font metrics lookups': [2048, 0],
        'The font cache': [8355, 0],
        'The font programs': [796, 0],
        'The optional content': [0, 0],
        'The glyph records': [610, 0],
        'The glyph boxes': [336, 0],
        'The pending Type 3 glyphs': [0, 0],
        // 152 bytes for each of the 201 fills, the repeat included.
        'The covers': [30_552, 0],
        // Nothing for the repeat.
        'The cover index': [1197, 0],
        'The content interpretation': [675, 0],
        'The clipping paths': [0, 0],
        'The kept content': [0, 0],
        'The dropped fonts kept': [0, 0],
      },
    });
  });

  it('counts the texts and marked content of a record, and the Type 3 glyphs waiting for their procedure', () => {
    expect(holders(type3)).toStrictEqual({
      peak: 17_536,
      holders: {
        ...documentHolders(112),
        'The font metrics lookups': [0, 0],
        'The font cache': [9710, 0],
        'The font programs': [0, 0],
        'The optional content': [0, 0],
        // 733 bytes a glyph: 608, a byte of code, two bytes for each of its text and its encoding text, a, and 120 for its one marked-content sequence.
        'The glyph records': [2199, 0],
        'The glyph boxes': [1008, 0],
        // 136 bytes for the glyph of the show being added and 136 for the one of the show before it, which the added one replaces.
        'The pending Type 3 glyphs': [272, 0],
        'The covers': [0, 0],
        'The cover index': [0, 0],
        'The content interpretation': [1465, 0],
        'The clipping paths': [0, 0],
        'The kept content': [0, 0],
        'The dropped fonts kept': [0, 0],
      },
    });
  });

  it('counts no program an unfiltered stream gives as a view of a file held in memory, and counts one a source read on demand gives', () => {
    expect([holders(glyphs(3, true)).holders['The font programs'], holders(randomAccess(glyphs(3, true))).holders['The font programs']]).toStrictEqual([
      [0, 0],
      [796, 0],
    ]);
  });

  it('gives everything back when a holder refuses, whichever refuses', () => {
    // The glyph boxes, the font programs, the cover index and the content interpretation with Type 3 glyphs pending, at the bounds the tests below refuse them at.
    for (const [bytes, maxBytes] of [
      [glyphs(3), 17_795],
      [glyphs(3), 14_162],
      [covers, 46_811],
      [type3, 17_535],
    ] as const) {
      const held = new HeldBytes({ maxBytes, reason: 'max-held-bytes', call: 'extractText' });
      expect(() => extracted(bytes, {}, held)).toThrow(expect.objectContaining({ reason: 'max-held-bytes' }));
      expect([held.usedBytes, held.accounts.filter(({ rawBytes }) => rawBytes > 0)]).toStrictEqual([0, []]);
    }
  });

  it('takes nothing without a bound', () => {
    const held = new HeldBytes();
    extracted(glyphs(3), {}, held);
    expect([held.accounts, held.usedBytes]).toStrictEqual([[], 0]);
  });
});

describe('extractText maxHeldBytes', () => {
  it('extracts at the counted peak and refuses one byte below it, on pages of three and seven glyphs', () => {
    expect(extracted(glyphs(3), { maxHeldBytes: 17_796 })).toStrictEqual(extracted(glyphs(3)));
    expect(extracted(glyphs(7), { maxHeldBytes: 21_912 })).toStrictEqual(extracted(glyphs(7)));
    expect(() => extractText(loadDocument(glyphs(3), UNCACHED), 0, { maxHeldBytes: 17_795 })).toThrow(ResourceLimitError);
    expect(() => extractText(loadDocument(glyphs(7), UNCACHED), 0, { maxHeldBytes: 21_911 })).toThrow(expect.objectContaining({ reason: 'max-held-bytes' }));
    expect([refusal(glyphs(3), { maxHeldBytes: 17_795 }), refusal(glyphs(7), { maxHeldBytes: 21_911 })]).toStrictEqual([
      heldBy('The glyph boxes'),
      heldBy('The glyph boxes'),
    ]);
  });

  it('extracts at the peak the fills set and refuses one byte below it', () => {
    expect(extracted(covers, { maxHeldBytes: 46_812 })).toStrictEqual(extracted(covers));
    expect(() => extractText(loadDocument(covers, UNCACHED), 0, { maxHeldBytes: 46_811 })).toThrow(expect.objectContaining({ reason: 'max-held-bytes' }));
    expect(refusal(covers, { maxHeldBytes: 46_811 })).toStrictEqual(heldBy('The cover index'));
  });

  it('ends the call when the decoded program is refused, rather than reading the program as damaged', () => {
    // 14,162 bytes leave room for everything taken before the program is decoded and not for its 796 bytes.
    expect(refusal(glyphs(3), { maxHeldBytes: 14_162 })).toStrictEqual(heldBy('The font programs'));
  });

  it('takes the smaller of its own bound and the document cap LoadOptions.maxHeldBytes sets', () => {
    expect([
      refusal(glyphs(3), { maxHeldBytes: 17_796 }, { ...UNCACHED, maxHeldBytes: 17_795 }),
      refusal(glyphs(3), { maxHeldBytes: 17_795 }, { ...UNCACHED, maxHeldBytes: 17_796 }),
      refusal(glyphs(3), { maxHeldBytes: 17_796 }, { ...UNCACHED, maxHeldBytes: 17_796 }),
      // The cap alone bounds a call that sets no bound of its own.
      refusal(glyphs(3), {}, { ...UNCACHED, maxHeldBytes: 17_796 }),
      refusal(glyphs(3), {}, { ...UNCACHED, maxHeldBytes: 17_795 }),
    ]).toStrictEqual([heldBy('The glyph boxes'), heldBy('The glyph boxes'), undefined, undefined, heldBy('The glyph boxes')]);
  });

  it('drops the document caches before refusing, extracting the same glyphs at the peak of what the call cannot drop', () => {
    // Loaded with the caches at their default size, the call fills them past 17,796 when nothing bounds it, and at 17,796 they drop what they keep to make room.
    const unbounded = new HeldBytes(LARGE);
    extracted(glyphs(3), {}, unbounded, {});
    expect(unbounded.peakBytes).toBe(41_060);
    const cached = extracted(glyphs(3), { maxHeldBytes: 17_796 }, undefined, {});
    expect(cached.text).toStrictEqual(extracted(glyphs(3), {}, undefined, {}).text);
    expect(refusal(glyphs(3), { maxHeldBytes: 17_795 }, {})).toStrictEqual(heldBy('The glyph boxes'));
  });

  it('changes nothing at the largest safe integer', () => {
    for (const bytes of [glyphs(7), covers, type3]) {
      expect(extracted(bytes, { maxHeldBytes: Number.MAX_SAFE_INTEGER }, undefined, {})).toStrictEqual(extracted(bytes, {}, undefined, {}));
    }
  });

  it('refuses a bound that is not a non-negative safe integer, naming it, and reads null as absent', () => {
    for (const maxHeldBytes of [-1, 1.5, Number.POSITIVE_INFINITY]) {
      expect(() => extractText(loadDocument(glyphs(3)), 0, { maxHeldBytes })).toThrow(InvalidArgumentError);
      expect(() => extractText(loadDocument(glyphs(3)), 0, { maxHeldBytes })).toThrow(/maxHeldBytes/u);
    }
    // A null bound leaves the document cap alone to bound the call, extracting at the peak and refusing one byte below it.
    // @ts-expect-error -- a caller without type checking can pass null.
    const nulled: ExtractTextOptions = { maxHeldBytes: null };
    expect([
      refusal(glyphs(3), nulled, { ...UNCACHED, maxHeldBytes: 17_796 }),
      refusal(glyphs(3), nulled, { ...UNCACHED, maxHeldBytes: 17_795 }),
    ]).toStrictEqual([undefined, heldBy('The glyph boxes')]);
  });
});
