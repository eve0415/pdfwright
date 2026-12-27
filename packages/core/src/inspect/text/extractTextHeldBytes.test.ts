import type { LoadOptions } from '../../document/loadDocument.ts';
import type { RandomAccessSource } from '../../parse/sourcePages.ts';
import type { TestObject } from '../../testing/pdfBuilder.ts';
import type { ExtractTextOptions, PageText } from './extractText.ts';
import type { TextFont } from './shownFonts.ts';

import { describe, expect, it } from 'vitest';

import { createBudget } from '../../document/budget.ts';
import { loadDocument } from '../../document/loadDocument.ts';
import { InvalidArgumentError } from '../../error/invalidArgumentError.ts';
import { ResourceLimitError } from '../../error/resourceLimitError.ts';
import { HeldBytes } from '../../operation/heldBytes.ts';
import { latin1Bytes, latin1Text, streamBody } from '../../testing/pdfBuilder.ts';
import { syntheticTrueType } from '../../testing/syntheticTrueType.ts';
import { textPdfBytes } from '../../testing/textPdf.ts';

import { extractText, extractTextHeld } from './extractText.ts';

// A bound no page here comes near, so that the ledger refuses nothing and its holders take through it.
const LARGE = { maxBytes: 2 ** 40, reason: 'max-processed-bytes', call: 'extractText' } as const;
// With no parsed object kept between reads, the document's caches count nothing, so a reservation is never made room for by dropping them, and the counted peak is where the call refuses.
const UNCACHED = { parsedObjectCacheBytes: 0 } as const satisfies LoadOptions;

const program = syntheticTrueType({ name: 'Mono', glyphs: [{ advance: 500 }, { advance: 500, box: [0, 0, 500, 700] }], characters: [[0x41, 1]] });
// The same program with an fpgm table of 30,000 bytes, which no read here parses, so that its decode is most of what the call holds.
const largeProgram = syntheticTrueType({
  name: 'Mono',
  glyphs: [{ advance: 500 }, { advance: 500, box: [0, 0, 500, 700] }],
  characters: [[0x41, 1]],
  extraTables: [['fpgm', Array.from({ length: 30_000 }, () => 0)]],
});

// The bytes as ASCIIHexDecode data, without its end-of-data marker.
const hex = (bytes: Uint8Array): string => [...bytes].map(byte => byte.toString(16).padStart(2, '0')).join('');

// A Type 0 font over a CIDFontType2 font with an Identity CIDToGIDMap, so that each glyph's index is known and its ink box is read from the embedded program (ISO 32000-1:2008, 9.7.4.2 and Table 117), which the FontFile2 stream holds hex-encoded unless `raw`, so that decoding it makes a buffer of its own.
const cidFont = (raw = false, font: Uint8Array = program): ReadonlyArray<TestObject> => [
  { number: 100, body: '<</Type/Font/Subtype/Type0/BaseFont/Mono/Encoding/Identity-H/DescendantFonts[101 0 R]>>' },
  {
    number: 101,
    body: '<</Type/Font/Subtype/CIDFontType2/BaseFont/Mono/CIDSystemInfo<</Registry(Adobe)/Ordering(Identity)/Supplement 0>>/FontDescriptor 102 0 R/CIDToGIDMap/Identity/DW 500>>',
  },
  { number: 102, body: '<</Type/FontDescriptor/FontName/Mono/Flags 32/Ascent 800/Descent -200/FontFile2 103 0 R>>' },
  {
    number: 103,
    body: raw ? streamBody('', latin1Text(font)) : streamBody('/Filter/ASCIIHexDecode', `${hex(font)}>`),
  },
];

// A page showing `count` glyphs of CID 1 in one string.
const glyphs = (count: number, raw = false): Uint8Array =>
  textPdfBytes({ pages: [{ content: `BT /T 10 Tf 1 1 Td <${'0001'.repeat(count)}> Tj ET`, resources: '/Font<</T 100 0 R>>' }], objects: cidFont(raw) });

// A page showing three glyphs of CID 1 in the font whose program is `largeProgram`.
const largeGlyphs = textPdfBytes({
  pages: [{ content: `BT /T 10 Tf 1 1 Td <${'0001'.repeat(3)}> Tj ET`, resources: '/Font<</T 100 0 R>>' }],
  objects: cidFont(false, largeProgram),
});

// A page showing three glyphs of CID 1 in the font whose FontFile2 stream holds the program hex-encoded twice, the inner encoding ending in a character that is not a hexadecimal digit, so that the second ASCIIHexDecode filter fails once the first has written all of its output.
const failingChain = textPdfBytes({
  pages: [{ content: `BT /T 10 Tf 1 1 Td <${'0001'.repeat(3)}> Tj ET`, resources: '/Font<</T 100 0 R>>' }],
  objects: [
    ...cidFont().slice(0, 3),
    { number: 103, body: streamBody('/Filter[/ASCIIHexDecode/ASCIIHexDecode]', `${hex(latin1Bytes(`${hex(program)}zz>`))}>`) },
  ],
});

// A page showing three glyphs of CID 1 in the font whose descendant maps CIDs to glyphs through a CIDToGIDMap stream of 40,000 bytes, hex-encoded, which maps CID 1 to glyph 1 and every other CID to glyph 0 (ISO 32000-1:2008, Table 117).
const largeMapGlyphs = textPdfBytes({
  pages: [{ content: `BT /T 10 Tf 1 1 Td <${'0001'.repeat(3)}> Tj ET`, resources: '/Font<</T 100 0 R>>' }],
  objects: [
    ...cidFont().filter(({ number }) => number !== 101),
    {
      number: 101,
      body: '<</Type/Font/Subtype/CIDFontType2/BaseFont/Mono/CIDSystemInfo<</Registry(Adobe)/Ordering(Identity)/Supplement 0>>/FontDescriptor 102 0 R/CIDToGIDMap 104 0 R/DW 500>>',
    },
    { number: 104, body: streamBody('/Filter/ASCIIHexDecode', `${hex(Uint8Array.from({ length: 40_000 }, (_, at) => (at === 3 ? 1 : 0)))}>`) },
  ],
});

// The page of `largeMapGlyphs` with a W array of 500 widths from CID 0 (ISO 32000-1:2008, 9.7.4.3), whose lookup is built after the map is decoded, so that the call holds the decoded map and the lookup together, past what the map's decode held, until the font cache counts the font.
const largeMapWidthGlyphs = textPdfBytes({
  pages: [{ content: `BT /T 10 Tf 1 1 Td <${'0001'.repeat(3)}> Tj ET`, resources: '/Font<</T 100 0 R>>' }],
  objects: [
    ...cidFont().filter(({ number }) => number !== 101),
    {
      number: 101,
      body: `<</Type/Font/Subtype/CIDFontType2/BaseFont/Mono/CIDSystemInfo<</Registry(Adobe)/Ordering(Identity)/Supplement 0>>/FontDescriptor 102 0 R/CIDToGIDMap 104 0 R/DW 500/W[0[${Array.from({ length: 500 }, () => '500').join(' ')}]]>>`,
    },
    { number: 104, body: streamBody('/Filter/ASCIIHexDecode', `${hex(Uint8Array.from({ length: 40_000 }, (_, at) => (at === 3 ? 1 : 0)))}>`) },
  ],
});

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

// A page showing three glyphs of a Type 3 font in three shows of one glyph under a clip, inside a marked-content sequence with an MCID, whose procedure paints a filled square after a d1 (ISO 32000-1:2008, 9.6.5, Table 113), so that each show's pending glyph replaces the one before it; `prefix` comes before the content.
const type3Page = (prefix: string): Uint8Array =>
  textPdfBytes({
    pages: [{ content: `${prefix}q 0 0 50 50 re W n BT /F3 10 Tf 1 1 Td /P <</MCID 3>> BDC (a) Tj (a) Tj (a) Tj EMC ET Q`, resources: '/Font<</F3 110 0 R>>' }],
    objects: [
      {
        number: 110,
        body: '<</Type/Font/Subtype/Type3/FontBBox[0 0 1000 1000]/FontMatrix[0.001 0 0 0.001 0 0]/CharProcs<</a 111 0 R>>/Encoding<</Differences[97/a]>>/FirstChar 97/LastChar 97/Widths[1000]>>',
      },
      { number: 111, body: streamBody('', '1000 0 0 0 1000 1000 d1 0 0 1000 1000 re f') },
    ],
  });
const type3 = type3Page('');

// A page showing A, AA and A in three marked-content sequences that name one property list, whose ActualText is a string of `length` characters (ISO 32000-1:2008, 14.9.4).
const sharedSpans = (length: number): Uint8Array =>
  textPdfBytes({
    pages: [
      {
        content: `BT /F1 10 Tf 1 1 Td ${['A', 'AA', 'A'].map(text => `/Span /P BDC (${text}) Tj EMC`).join(' ')} ET`,
        resources: '/Font<</F1<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>>>/Properties<</P 120 0 R>>',
      },
    ],
    objects: [{ number: 120, body: `<</ActualText(${'x'.repeat(length)})>>` }],
  });

// `bytes` as a RandomAccessSource, which the document reads in pages on demand.
const randomAccess = (bytes: Uint8Array): RandomAccessSource => ({
  byteLength: bytes.length,
  read(offset, target) {
    target.set(bytes.subarray(offset, offset + target.length));
    return target.length;
  },
});

// A page's text with each font's embedded cmap, whose functions two loads make anew, replaced by whether it maps a character to glyph 1, so that the texts of two loads can be compared whole.
type ComparableText = Omit<PageText, 'fonts'> & {
  readonly fonts: ReadonlyArray<Omit<TextFont, 'cmap'> & { readonly cmap: boolean | undefined }>;
};

const comparable = (text: PageText): ComparableText => ({ ...text, fonts: text.fonts.map(font => ({ ...font, cmap: font.cmap?.mapsGlyph(1) })) });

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
  'The table of shared resources': [0, 0],
});

type Refusal = readonly [boolean, string, string | undefined] | undefined;

// The class, reason and holder of what `run` throws, the holder being what its detail names before "would hold"; undefined when it returns.
const thrownBy = (run: () => void): Refusal => {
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

// What extracting the first page of `bytes`, loaded under `load`, under `options` throws, as `thrownBy` gives it.
const refusal = (bytes: Uint8Array, options: ExtractTextOptions, load: LoadOptions = UNCACHED): Refusal =>
  thrownBy(() => extractText(loadDocument(bytes, load), 0, options));

const heldBy = (holder: string): readonly [boolean, string, string] => [true, 'max-held-bytes', holder];

// What extracting the first page of `bytes`, loaded with no parsed object kept, under `maxHeldBytes` throws, as `thrownBy` gives it, with the processed bytes the call charged.
const chargedRefusal = (bytes: Uint8Array, maxHeldBytes: number): { readonly refusal: Refusal; readonly processed: number } => {
  const document = loadDocument(bytes, UNCACHED);
  const budget = createBudget([document]);
  const refused = thrownBy(() => budget.run(() => extractText(document, 0, { maxHeldBytes })));
  return { refusal: refused, processed: budget.processedBytes.spent };
};

const groupForm = (number: number, attributes: string, content: string): TestObject => ({
  number,
  body: streamBody(`/Type/XObject/Subtype/Form/BBox[0 0 100 100]/Group<</S/Transparency${attributes}>>`, content),
});

// A page whose content can draw a group that shows two strings and one that fills two rectangles, both isolated, and one that shows a string and is not.
const groupsPage = (content: string): Uint8Array =>
  textPdfBytes({
    pages: [{ content, resources: '/Font<</F3 110 0 R>>/XObject<</Isolated 120 0 R/Filled 121 0 R/Plain 122 0 R>>' }],
    objects: [
      { number: 110, body: '<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>' },
      groupForm(120, '/I true', 'BT /F3 10 Tf (a) Tj (a) Tj ET'),
      groupForm(121, '/I true', '0 0 5 5 re f 0 0 6 6 re f'),
      groupForm(122, '', 'BT /F3 10 Tf (a) Tj ET'),
    ],
  });

const shownIn = (colour: string): string => `${colour} BT /F3 10 Tf (a) Tj ET`;

// What the glyph boxes hold on such a page at their peak, and after the call.
const boxes = (content: string): readonly [number, number] | undefined => holders(groupsPage(content)).holders['The glyph boxes'];

describe('extractText under a held-bytes ledger with a bound', () => {
  it('counts each glyph record with its code, so that three and seven glyphs differ by four records and their boxes', () => {
    expect([holders(glyphs(3)), holders(glyphs(7))]).toStrictEqual([
      {
        peak: 17_796,
        holders: {
          ...documentHolders(104),
          'The font metrics lookups': [2048, 0],
          'The font cache': [8355, 0],
          // The program, decoded from its hex form, which its ink boxes are read from, at its peak as its decoder copies it out: 1,820 bytes, the decoder's buffer of 1,024 bytes, grown from 256 through 512, beside the 796 bytes of the program, which stay taken.
          'The font programs': [1820, 0],
          'The optional content': [0, 0],
          // 610 bytes a glyph: 608 and its two bytes of code, with no text, since nothing maps CID 1 to any.
          'The glyph records': [1830, 0],
          'The glyph boxes': [1008, 0],
          'The clips of the glyphs': [0, 0],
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
          'The font programs': [1820, 0],
          'The optional content': [0, 0],
          'The glyph records': [4270, 0],
          'The glyph boxes': [2352, 0],
          'The clips of the glyphs': [0, 0],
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
      peak: 51_636,
      holders: {
        ...documentHolders(104),
        'The font metrics lookups': [2048, 0],
        'The font cache': [8355, 0],
        'The font programs': [1820, 0],
        'The optional content': [0, 0],
        'The glyph records': [610, 0],
        'The glyph boxes': [336, 0],
        'The clips of the glyphs': [0, 0],
        'The pending Type 3 glyphs': [0, 0],
        // 176 bytes for each of the 201 fills, the repeat included.
        'The covers': [35_376, 0],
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
      peak: 18_192,
      holders: {
        ...documentHolders(112),
        // The six operands of d1, 96 bytes each, while the font reads the procedure for its summary.
        'The font metrics lookups': [576, 0],
        'The font cache': [9710, 0],
        'The font programs': [0, 0],
        'The optional content': [0, 0],
        // 613 bytes a glyph: 608, a byte of code and two bytes for each of its text and its encoding text, a; and 120 once for the one marked-content sequence the three glyphs are shown in.
        'The glyph records': [1959, 0],
        // 336 bytes a glyph, whose d1 procedures paint in the black of the text, the plate that text starts on.
        'The glyph boxes': [1008, 0],
        // 768 bytes for the clip of the page's one path, and 32 for each of its 4 edges.
        'The clips of the glyphs': [896, 0],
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

  it('counts once each clip the glyphs and the fills after them keep, whether or not a graphics state still holds it', () => {
    // Each group's clip is a path of two curves of 4,096 chords each, 8,193 edges in all, kept past Q by the glyph shown under it; a fill under the last clip keeps no other.
    const group = 'q 0 0 m 0 999999999 0 -999999999 0 0 c 0 999999999 0 -999999999 0 0 c W n BT /F3 10 Tf (aa) Tj ET';
    const { holders: held } = holders(type3Page(`${group} Q ${group} 0 0 5 5 re f Q `));
    // 768 bytes for each clip and 640 for its index, 72 for each edge, and the clip of the page itself.
    expect(held['The clips of the glyphs']).toStrictEqual([2 * (768 + 640 + 8193 * 72) + 896, 0]);
    // A fill after a glyph, under a clip that no glyph is shown under, keeps that clip.
    const filled = 'BT /F3 10 Tf (a) Tj ET q 0 0 m 0 999999999 0 -999999999 0 0 c 0 999999999 0 -999999999 0 0 c W n 0 0 5 5 re f Q ';
    expect(holders(type3Page(filled)).holders['The clips of the glyphs']).toStrictEqual([768 + 640 + 8193 * 72 + 896, 0]);
    expect(refusal(type3Page(`${group} Q ${group} Q `), { maxHeldBytes: 1_000_000 })).toStrictEqual(heldBy('The clips of the glyphs'));
  });

  it('counts each show of text that prints otherwise than the one before it, and once each group that such text or a fill is in', () => {
    // 336 bytes a glyph, 120 for each change and 144 for each group.
    expect([
      boxes(`${shownIn('0 g')} ${shownIn('0 0 0 1 k')} /Plain Do`),
      boxes(`${shownIn('0 g')} ${shownIn('1 0 0 0 k')} ${shownIn('0 g')}`),
      boxes(`/Isolated Do ${shownIn('0 g')} /Isolated Do`),
      boxes(`${shownIn('0 g')} /Filled Do`),
    ]).toStrictEqual([
      [3 * 336, 0],
      [3 * 336 + 2 * 120, 0],
      [5 * 336 + 3 * 120 + 2 * 144, 0],
      [336 + 144, 0],
    ]);
  });

  it('counts the text spans share once, with each span and each glyph it lists', () => {
    // Beside three spans of 256 bytes, the four glyphs they list at 20, the four records at 613 and a list of one sequence for each span at 120, the string of 1,000 characters takes 6,000 bytes while it is decoded for the first span and 2,000 after.
    // At the peak the first span's text is decoding with the first record taken, or every span is kept, whichever is more.
    const { holders: held } = holders(sharedSpans(1000));
    expect(held['The glyph records']).toStrictEqual([613 + 6000, 0]);
    expect(holders(sharedSpans(200)).holders['The glyph records']).toStrictEqual([3 * 256 + 4 * 20 + 4 * 613 + 3 * 120 + 400, 0]);
  });

  it('counts a Type 3 glyph left out because its place is not finite as one waiting for its procedure', () => {
    // 34 `cm` operators of 2 × 10^9 overflow the CTM (ISO 32000-1:2008, 8.3.4), so no glyph is recorded.
    const { holders: held } = holders(type3Page('2000000000 0 0 2000000000 0 0 cm '.repeat(34)));
    expect([held['The glyph records'], held['The glyph boxes'], held['The pending Type 3 glyphs']]).toStrictEqual([
      [0, 0],
      [0, 0],
      [272, 0],
    ]);
  });

  it('counts no program an unfiltered stream gives as a view of a file held in memory, and counts one a source read on demand gives', () => {
    expect([holders(glyphs(3, true)).holders['The font programs'], holders(randomAccess(glyphs(3, true))).holders['The font programs']]).toStrictEqual([
      [0, 0],
      [796, 0],
    ]);
  });

  it('gives everything back when a holder refuses, whichever refuses', () => {
    // The glyph boxes, the font programs, the font metrics lookups with a decoded CIDToGIDMap taken, the cover index and the content interpretation with Type 3 glyphs pending, at the bounds the tests below refuse them at.
    for (const [bytes, maxBytes] of [
      [glyphs(3), 17_795],
      [glyphs(3), 14_162],
      [largeMapWidthGlyphs, 116_160],
      [covers, 51_635],
      [type3, 18_191],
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
    expect(extracted(covers, { maxHeldBytes: 51_636 })).toStrictEqual(extracted(covers));
    expect(() => extractText(loadDocument(covers, UNCACHED), 0, { maxHeldBytes: 51_635 })).toThrow(expect.objectContaining({ reason: 'max-held-bytes' }));
    expect(refusal(covers, { maxHeldBytes: 51_635 })).toStrictEqual(heldBy('The cover index'));
  });

  it('ends the call when the decoded program is refused, rather than reading the program as damaged', () => {
    // 14,162 bytes leave room for everything taken before the program is decoded and not for the first 256 bytes its decoder takes.
    expect(refusal(glyphs(3), { maxHeldBytes: 14_162 })).toStrictEqual(heldBy('The font programs'));
  });

  it('takes the program as its decoder writes it, extracting at the peak the decode sets and refusing the program one byte below it', () => {
    // The 14,162 bytes taken before the program, and its 63,580 bytes at their peak as its decoder copies it out: the decoder's buffer of 32,768 bytes, grown from 256 by doubling, beside the 30,812 bytes of the program, which stay taken.
    const counted = holders(largeGlyphs);
    expect([largeProgram.length, counted.peak, counted.holders['The font programs']]).toStrictEqual([30_812, 77_742, [63_580, 0]]);
    expect(extracted(largeGlyphs, { maxHeldBytes: 77_742 })).toStrictEqual(extracted(largeGlyphs));
    expect(refusal(largeGlyphs, { maxHeldBytes: 77_741 })).toStrictEqual(heldBy('The font programs'));
  });

  it('refuses the program before its decoder has written all of it', () => {
    // At 38,738 bytes, 24,576 past the 14,162 taken before the program, the decoder's buffer grows to 16,384 bytes beside the 8,192 it replaces and is refused growing to 32,768, so the 14,428 bytes of the program past the 16,384 it wrote are neither written nor charged; at 77,741 the program is refused only as it is copied out of a buffer holding all of it.
    const early = chargedRefusal(largeGlyphs, 38_738);
    const late = chargedRefusal(largeGlyphs, 77_741);
    expect([early.refusal, late.refusal, late.processed - early.processed]).toStrictEqual([heldBy('The font programs'), heldBy('The font programs'), 14_428]);
  });

  it('refuses an unfiltered program a source read on demand gives before the source is asked for its bytes', () => {
    // The 796 bytes of the program read from the source, past the 14,162 bytes taken before it, fit 14,958 bytes, and the call goes on to refuse the glyph records; at 14,957 the program is refused before they are read.
    const bytes = glyphs(3, true);
    const read = (maxHeldBytes: number): readonly [Refusal, number] => {
      let total = 0;
      const source: RandomAccessSource = {
        byteLength: bytes.length,
        read(offset, target) {
          total += target.length;
          target.set(bytes.subarray(offset, offset + target.length));
          return target.length;
        },
      };
      const refused = thrownBy(() => extractText(loadDocument(source, UNCACHED), 0, { maxHeldBytes }));
      return [refused, total];
    };
    const [refused, readRefused] = read(14_957);
    const [fitted, readFitted] = read(14_958);
    expect([refused, fitted, readFitted - readRefused]).toStrictEqual([heldBy('The font programs'), heldBy('The glyph records'), 796]);
  });

  it('takes a CIDToGIDMap stream as its decoder writes it, extracting at the peak the decode sets and refusing the map one byte below it', () => {
    // The 2,113 bytes taken before the map, and its 105,536 bytes at their peak as its decoder copies it out: the decoder's buffer of 65,536 bytes, grown from 256 by doubling, given back once the map is decoded, beside the 40,000 bytes of the map, which stay taken until the font cache counts the font.
    const counted = holders(largeMapGlyphs);
    expect([counted.peak, counted.holders['The font metrics lookups']]).toStrictEqual([107_649, [105_536, 0]]);
    expect(extracted(largeMapGlyphs, { maxHeldBytes: 107_649 })).toStrictEqual(extracted(largeMapGlyphs));
    expect(refusal(largeMapGlyphs, { maxHeldBytes: 107_648 })).toStrictEqual(heldBy('The font metrics lookups'));
  });

  it('refuses a CIDToGIDMap stream before its decoder has written all of it', () => {
    // At 51,265 bytes, 49,152 past the 2,113 taken before the map, the decoder's buffer grows to 32,768 bytes beside the 16,384 it replaces and is refused growing to 65,536, so the 7,232 bytes of the map past the 32,768 it wrote are neither written nor charged; at 107,648 the map is refused only as it is copied out of a buffer holding all of it.
    const early = chargedRefusal(largeMapGlyphs, 51_265);
    const late = chargedRefusal(largeMapGlyphs, 107_648);
    expect([early.refusal, late.refusal, late.processed - early.processed]).toStrictEqual([
      heldBy('The font metrics lookups'),
      heldBy('The font metrics lookups'),
      7232,
    ]);
  });

  it('keeps the decoded CIDToGIDMap taken while the W lookup is built, until the font cache counts the font', () => {
    // The font metrics lookups peak at 114,048 bytes once the W2 lookup is built: the 40,000 bytes of the decoded map, beside the 1,024 bytes of the W lookup, the 72,000 of its 500 entries at 144 bytes each, and the 1,024 of the W2 lookup, past the 105,536 bytes of the map's decode. The font cache's 48,355 bytes, which count the map, are taken once the map is given back, and the call peaks at 135,812 with the glyph boxes after them.
    const counted = holders(largeMapWidthGlyphs);
    expect([counted.peak, counted.holders['The font metrics lookups'], counted.holders['The font cache']]).toStrictEqual([135_812, [114_048, 0], [48_355, 0]]);
    expect(extracted(largeMapWidthGlyphs, { maxHeldBytes: 135_812 })).toStrictEqual(extracted(largeMapWidthGlyphs));
    // 116,161 bytes, the 2,113 taken before the map beside the lookups' peak, fit the lookups, which 116,160 refuses as the W2 lookup is built.
    expect([135_811, 116_161, 116_160].map(maxHeldBytes => refusal(largeMapWidthGlyphs, { maxHeldBytes }))).toStrictEqual([
      heldBy('The glyph boxes'),
      heldBy('The font cache'),
      heldBy('The font metrics lookups'),
    ]);
  });

  it('keeps nothing taken for a program whose second filter fails, once the first has written its output', () => {
    // The first filter's 1,595 bytes of output at its peak, beside the 2,048 bytes of the buffer they are copied out of; none of them stays taken once the second filter fails, so the rest of the call holds no more for the program.
    const counted = holders(failingChain);
    expect([counted.peak, counted.holders['The font programs']]).toStrictEqual([17_805, [3643, 0]]);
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

  it('refuses a bound that is not a non-negative safe integer, naming it', () => {
    for (const maxHeldBytes of [-1, 1.5, Number.POSITIVE_INFINITY]) {
      expect(() => extractText(loadDocument(glyphs(3)), 0, { maxHeldBytes })).toThrow(InvalidArgumentError);
      expect(() => extractText(loadDocument(glyphs(3)), 0, { maxHeldBytes })).toThrow(/maxHeldBytes/u);
    }
  });
});
