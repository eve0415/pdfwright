import type { SyntheticCoverage, SyntheticGsub, SyntheticLangSys, SyntheticLookup, SyntheticSubtable } from '../../testing/syntheticGsub.ts';
import type { SyntheticFontOptions } from '../../testing/syntheticTrueType.ts';
import type { OpenTypeFont, ParseOpenTypeFontOptions } from './parseOpenTypeFont.ts';
import type { VerticalAlternateOptions } from './verticalAlternates.ts';

import * as fc from 'fast-check';
import { describe, expect, it, vi } from 'vitest';

import { InvalidArgumentError } from '../../error/invalidArgumentError.ts';
import { ParseError } from '../../error/parseError.ts';
import { ResourceLimitError } from '../../error/resourceLimitError.ts';
import { syntheticCff } from '../../testing/syntheticCff.ts';
import { syntheticCollection } from '../../testing/syntheticCollection.ts';
import { syntheticGsub } from '../../testing/syntheticGsub.ts';
import { syntheticTrueType, tag, u16, u32 } from '../../testing/syntheticTrueType.ts';

import { parseOpenTypeFont } from './parseOpenTypeFont.ts';

// 1,024 glyphs, so that glyph IDs above 255 give byte patterns that occur once in a GSUB table and locate the field an error names.
const GLYPHS = 1024;
const BASE: SyntheticFontOptions = {
  name: 'PdfwrightVertical-Regular',
  glyphs: Array.from({ length: GLYPHS }, (_, glyph) => (glyph < 4 ? { advance: 500 + 100 * glyph, box: [0, 0, 400, 700] } : { advance: 1000 })),
  characters: [
    [0x30_01, 1],
    [0x30_02, 2],
    [0x41, 3],
  ],
};

const trueType = (gsub: SyntheticGsub | ReadonlyArray<number> | undefined, options: ParseOpenTypeFontOptions = {}): OpenTypeFont =>
  parseOpenTypeFont(syntheticTrueType(gsub === undefined ? BASE : { ...BASE, gsub: 'scripts' in gsub ? syntheticGsub(gsub) : gsub }), options);

const cff = (gsub: SyntheticGsub, options: ParseOpenTypeFontOptions = {}): OpenTypeFont =>
  parseOpenTypeFont(
    syntheticCff({
      name: BASE.name,
      characters: BASE.characters,
      glyphs: BASE.glyphs.map(({ advance, box }) => (box === undefined ? { advance } : { advance, box })),
      gsub: syntheticGsub(gsub),
    }),
    options,
  );

// Every glyph the font substitutes under a selection, as [glyph, alternate] pairs in glyph order.
const substituted = (font: OpenTypeFont, options?: VerticalAlternateOptions): Array<readonly [number, number]> =>
  Array.from({ length: font.glyphCount }, (_, glyph) => [glyph, font.verticalAlternate(glyph, options)] as const).filter(
    ([glyph, alternate]) => glyph !== alternate,
  );

const single = (pairs: ReadonlyArray<readonly [number, number]>): SyntheticSubtable => {
  const sorted = pairs.toSorted(([left], [right]) => left - right);
  return { format: 2, coverage: { format: 1, glyphs: sorted.map(([glyph]) => glyph) }, substitutes: sorted.map(([, substitute]) => substitute) };
};

const lookup = (...pairs: ReadonlyArray<readonly [number, number]>): SyntheticLookup => ({ subtables: [single(pairs)] });

// A layout whose DFLT default language system names the given features, which list the given lookups.
const layout = (features: SyntheticGsub['features'], lookups: SyntheticGsub['lookups'], langSys?: SyntheticLangSys): SyntheticGsub => ({
  scripts: [{ tag: 'DFLT', defaultLangSys: langSys ?? { features: features.map((_, index) => index) } }],
  features,
  lookups,
});

// The offset of the one place a byte pattern occurs in a table.
const offsetOf = (table: ReadonlyArray<number>, pattern: ReadonlyArray<number>): number => {
  const found = table.flatMap((_, start) => (pattern.every((byte, index) => table[start + index] === byte) ? [start] : []));
  expect(found).toHaveLength(1);
  return found[0] ?? -1;
};

// Reads the vertical alternate of a glyph of a font with this GSUB table, which is when the table is read.
const reading =
  (gsub: SyntheticGsub | ReadonlyArray<number>, glyph = 1): (() => number) =>
  (): number =>
    trueType(gsub).verticalAlternate(glyph);

const vert = (lookups: SyntheticGsub['lookups']): SyntheticGsub => layout([{ tag: 'vert', lookups: lookups.map((_, index) => index) }], lookups);

// A feature naming `count` distinct lookups, each substituting one glyph of its own.
const distinctLookups = (count: number): SyntheticGsub =>
  layout(
    [{ tag: 'vert', lookups: Array.from({ length: count }, (_, index) => index) }],
    Array.from({ length: count }, (_, index) => lookup([0x1_00 + index, 0x2_00 + index])),
  );

const coveredGlyphs = (count: number): SyntheticGsub =>
  layout(
    [{ tag: 'vert', lookups: [0] }],
    [{ subtables: [{ format: 1, coverage: { format: 1, glyphs: Array.from({ length: count }, (_, index) => 4 + index) }, delta: 1 }] }],
  );

const coveredRanges = (count: number): SyntheticGsub =>
  layout(
    [{ tag: 'vert', lookups: [0] }],
    [
      {
        subtables: [
          { format: 1, coverage: { format: 2, ranges: Array.from({ length: count }, (_, index) => [4 + 3 * index, 5 + 3 * index] as const) }, delta: 1 },
        ],
      },
    ],
  );

// Reads the vertical alternate of glyph 0 of a font, which is when its GSUB table is read.
const firstRead =
  (font: OpenTypeFont): (() => number) =>
  (): number =>
    font.verticalAlternate(0);

// `records` vert FeatureRecords point at successive words of one run of the value 20, so each reads a Feature table of 20 lookup indices of lookup 20; the LookupList holds 21 lookups with no subtables.
const overlapping = (records: number): Array<number> => {
  const featureList = 30;
  const run = featureList + 2 + 6 * records;
  const words = records + 22;
  const lookupList = run + 2 * words;
  return [
    ...u16(1, 0, 10, featureList, lookupList),
    // ScriptList: DFLT, whose Script table's default language system names feature 0.
    ...u16(1),
    ...tag('DFLT'),
    ...u16(8, 4, 0, 0, 0xff_ff, 1, 0),
    ...u16(records),
    ...Array.from({ length: records }, (_, index) => [...tag('vert'), ...u16(2 + 6 * records + 2 * index)]).flat(),
    ...u16(...Array.from({ length: words }, () => 20)),
    ...u16(21, ...Array.from({ length: 21 }, () => 44)),
    ...u16(1, 0, 0),
  ];
};

// `count` scripts s0, s1 and on, whose Script tables each name a default LangSys table 2 bytes after the one before in one run of zero words, so that each LangSys table, which requires feature 0, overlaps the next; feature 0 is vert, whose one lookup maps glyph 1 to 2.
const overlappingLanguages = (count: number): Array<number> => {
  const scriptList = 10;
  const scripts = scriptList + 2 + 6 * count;
  const run = scripts + 4 * count;
  const featureList = run + 2 * (count + 2);
  return [
    ...u16(1, 0, scriptList, featureList, featureList + 14),
    ...u16(count),
    ...Array.from({ length: count }, (_, index) => [...tag(`s${String(index)}  `), ...u16(2 + 6 * count + 4 * index)]).flat(),
    ...Array.from({ length: count }, (_, index) => u16(run - scripts - 2 * index, 0)).flat(),
    ...u16(...Array.from({ length: count + 2 }, () => 0)),
    ...u16(1),
    ...tag('vert'),
    ...u16(8, 0, 1, 0),
    ...u16(1, 4, 1, 0, 1, 8, 2, 8, 1, 2, 1, 1, 1),
  ];
};

// The ScriptList and FeatureList share byte 10 and `count` records of a tag that is not vert; the first names an empty Script table after them. The lists take 2 + 2 × (2 + 6 × count) bytes and the Script table 4, against 16 + 6 × count: 22 of 22 for one record, and for two the ScriptList takes them to 30 of 28.
const sharedLists = (count: number): Array<number> => [
  ...u16(1, 0, 10, 10, 0, count),
  ...Array.from({ length: count }, () => [...tag('zzzz'), ...u16(2 + 6 * count)]).flat(),
  ...u16(0, 0),
];

// `count` scripts whose empty Script tables start 2 bytes apart in one run of zero words, then an empty FeatureList. The lists take 6 + 6 × count bytes and the Script tables 4 each, against 16 + 8 × count: 56 of 56 for 5 scripts, and 66 of 64 for 6, where the Script table of s5, at byte 58, passes the length.
const overlappingScripts = (count: number): Array<number> => {
  const run = 12 + 6 * count;
  return [
    ...u16(1, 0, 10, run + 2 * (count + 1), 0, count),
    ...Array.from({ length: count }, (_, index) => [...tag(`s${String(index)}  `), ...u16(2 + 6 * count + 2 * index)]).flat(),
    ...u16(...Array.from({ length: count + 1 }, () => 0)),
    ...u16(0),
  ];
};

// A vert feature names `count` lookups whose tables start 2 bytes apart in one run of the word 4, so each is a 14-byte lookup of type 4 with 4 subtables, which is skipped. The lists, the Feature table and the DFLT Script and LangSys tables take 34 + 4 × count bytes and each Lookup table 14, against 56 + 6 × count: 52 of 62 for one lookup, and for 4 lookups the fourth Lookup table, at byte 66, takes them to 86 of 80.
const overlappingLookups = (count: number): Array<number> => [
  ...u16(1, 0, 10, 30, 42 + 2 * count),
  ...u16(1),
  ...tag('DFLT'),
  ...u16(8, 4, 0, 0, 0xff_ff, 1, 0, 1),
  ...tag('vert'),
  ...u16(8, 0, count, ...Array.from({ length: count }, (_, index) => index)),
  ...u16(count, ...Array.from({ length: count }, (_, index) => 2 + 2 * count + 2 * index)),
  ...u16(...Array.from({ length: count + 6 }, () => 4)),
];

// A DFLT default language system that requires the feature at `index` and lists feature 0, of two vert features whose lookups map glyph 1 to 2 and 2 to 3.
const requiredFeature = (index: number): SyntheticGsub => ({
  scripts: [{ tag: 'DFLT', defaultLangSys: { required: index, features: [0] } }],
  features: [
    { tag: 'vert', lookups: [0] },
    { tag: 'vert', lookups: [1] },
  ],
  lookups: [lookup([1, 2]), lookup([2, 3])],
});

// An extension subtable that wraps a single substitution mapping glyph 1 to `substitute` right after it, and one whose extensionOffset is NULL, which names `type`.
const extensionOf = (substitute: number): SyntheticSubtable => ({ raw: [...u16(1, 1), ...u32(8), ...u16(2, 8, 1, substitute, 1, 1, 1)] });
const nullExtension = (type: number): SyntheticSubtable => ({ raw: [...u16(1, type), ...u32(0)] });

// What a call returns, or the reason and offset of the ParseError it throws.
const outcome = (call: () => number): number | string => {
  try {
    return call();
  } catch (error) {
    return error instanceof ParseError ? `${String(error.reason)} at ${String(error.offset)}` : String(error);
  }
};

// A GSUB table of one vert feature, whose lookup maps glyph 1 to 2, at byte 10, the LookupList at 24 and the ScriptList at 50, which lists DFLT, whose Script table at 64 names a default language system requiring the feature, and kana, whose record holds `kanaOffset` and whose Script table, `kana`, is written from byte 76 on.
const withKana = (kana: ReadonlyArray<number>, kanaOffset = 26): Array<number> => [
  ...u16(1, 0, 50, 10, 24, 1),
  ...tag('vert'),
  ...u16(8, 0, 1, 0),
  ...u16(1, 4, 1, 0, 1, 8, 2, 8, 1, 2, 1, 1, 1),
  ...u16(2),
  ...tag('DFLT'),
  ...u16(14),
  ...tag('kana'),
  ...u16(kanaOffset, 4, 0, 0, 0xff_ff, 1, 0),
  ...kana,
];

// The outcomes of a kana call and a call with no script on a font with this GSUB table, in that order of calls and the reverse.
const kanaAndDefault = (gsub: ReadonlyArray<number>, options: VerticalAlternateOptions): Array<number | string> => {
  const kanaFirst = trueType(gsub);
  const defaultFirst = trueType(gsub);
  const defaultOutcome = outcome(() => defaultFirst.verticalAlternate(1));
  return [
    outcome(() => kanaFirst.verticalAlternate(1, options)),
    outcome(() => kanaFirst.verticalAlternate(1)),
    outcome(() => defaultFirst.verticalAlternate(1, options)),
    defaultOutcome,
  ];
};

// Two scripts of an 86-byte table: hani, whose default LangSys table at byte 28 names `count` feature indices that run over kana's Script and LangSys tables, and kana, whose Script table at 34 names a default LangSys table at 38 that lists feature 0, a vert feature whose lookup maps glyph 1 to 2; hani's first index, read from byte 34, is 4, and its third 0. The FeatureList, LookupList, Feature and Lookup tables, the ScriptList and the two Script tables take 48 bytes, hani's LangSys table 6 + 2 × count and kana's 8: with 26 indices, to the end of the table, hani's never fits, and with 13, 88 bytes in all, the two do not both fit. `haniFirst` lists hani's ScriptRecord first.
const overlappingDefaults = (haniFirst: boolean, count: number): Array<number> => {
  const records = [
    [...tag('hani'), ...u16(14)],
    [...tag('kana'), ...u16(24)],
  ];
  return [
    ...u16(1, 0, 10, 46, 60),
    ...u16(2),
    ...(haniFirst ? records : records.toReversed()).flat(),
    ...u16(4, 0, 0, 0xff_ff, count),
    ...u16(4, 0, 0, 0xff_ff, 1, 0),
    ...u16(1),
    ...tag('vert'),
    ...u16(8, 0, 1, 0),
    ...u16(1, 4, 1, 0, 1, 8, 2, 8, 1, 2, 1, 1, 1),
  ];
};

// Script tables that overlap: hani's at `base` and kana's 4 bytes on, each with a NULL defaultLangSysOffset and `count` LangSysRecords of zero bytes, so that hani's records run over kana's Script table and both run over the same zeros. Each selects no feature, so a call that selects either gets the first vert feature, which maps glyph 1 to 2. DFLT, when `order` lists it, has an empty Script table after theirs, which overlaps nothing, and `pad` zero bytes end the table. The tables counted take 40 + 6 × scripts + 4 + 6 × count bytes each, and the table 76 + 6 × scripts + 6 × count bytes, plus `pad`. `order` lists the ScriptRecords.
type OverlappingScript = 'DFLT' | 'hani' | 'kana';
const scriptsOverZeros = (order: ReadonlyArray<OverlappingScript>, count: number, pad = 0): Array<number> => {
  const base = 12 + 6 * order.length;
  const offsets = { hani: base, kana: base + 4, DFLT: base + 8 + 6 * count } as const satisfies Record<OverlappingScript, number>;
  const lists = offsets.DFLT + (order.includes('DFLT') ? 4 : 0);
  return [
    ...u16(1, 0, 10, lists, lists + 14),
    ...u16(order.length),
    ...order.flatMap(script => [...tag(script), ...u16(offsets[script] - 10)]),
    ...u16(0, count, 0, count, ...Array.from({ length: 3 * count }, () => 0)),
    ...(order.includes('DFLT') ? u16(0, 0) : []),
    ...u16(1),
    ...tag('vert'),
    ...u16(8, 0, 1, 0),
    ...u16(1, 4, 1, 0, 1, 8, 2, 8, 1, 2, 1, 1, 1),
    ...Array.from({ length: pad }, () => 0),
  ];
};

// One Script table, kana's, whose LangSysRecords name JAN's LangSys table at byte 34 and ZHS's at 40, which lies inside JAN's feature indices. JAN's names `count` + 3 indices and ZHS's `count`, so both end on the same byte, and each index is 0, the vert feature mapping glyph 1 to 2, or out of range and skipped. The tables counted take 74 + 4 × count bytes, and the table 86 + 2 × count. `order` lists the LangSysRecords.
const overlappingLanguageTables = (order: ReadonlyArray<'JAN ' | 'ZHS '>, count: number): Array<number> => {
  const lists = 46 + 2 * count;
  return [
    ...u16(1, 0, 10, lists, lists + 14),
    ...u16(1),
    ...tag('kana'),
    ...u16(8, 0, 2),
    ...order.flatMap(language => [...tag(language), ...u16(language === 'JAN ' ? 16 : 22)]),
    ...u16(0, 0xff_ff, count + 3),
    ...u16(0, 0xff_ff, count, ...Array.from({ length: count }, () => 0)),
    ...u16(1),
    ...tag('vert'),
    ...u16(8, 0, 1, 0),
    ...u16(1, 4, 1, 0, 1, 8, 2, 8, 1, 2, 1, 1, 1),
  ];
};

// The outcome of selecting each script of `scriptsOverZeros(order, count, pad)`, by script.
const scriptsInOrder = (order: ReadonlyArray<OverlappingScript>, count: number, pad = 0): Record<string, number | string> => {
  const font = trueType(scriptsOverZeros(order, count, pad));
  return Object.fromEntries(order.toSorted().map(script => [script, outcome(() => font.verticalAlternate(1, { script }))]));
};

// The outcome of selecting kana with each language of `overlappingLanguageTables(order, count)`, by language.
const languagesInOrder = (order: ReadonlyArray<'JAN ' | 'ZHS '>, count: number): Record<string, number | string> => {
  const font = trueType(overlappingLanguageTables(order, count));
  return Object.fromEntries(['JAN', 'ZHS'].map(language => [language, outcome(() => font.verticalAlternate(1, { script: 'kana', language }))]));
};

// The outcome of selecting each script of `overlappingDefaults(haniFirst, count)` in the order given, by script.
const defaultsInOrder = (haniFirst: boolean, count: number, calls: ReadonlyArray<string>): Record<string, number | string> => {
  const font = trueType(overlappingDefaults(haniFirst, count));
  return Object.fromEntries(calls.map(script => [script, outcome(() => font.verticalAlternate(1, { script }))]));
};

// The outcome of selecting each script of `overlappingLanguages(count)` in the order given, by script.
const outcomesInOrder = (count: number, order: ReadonlyArray<number>): Record<string, number | string> => {
  const font = trueType(overlappingLanguages(count));
  return Object.fromEntries(order.map(index => [`s${String(index)}`, outcome(() => font.verticalAlternate(1, { script: `s${String(index)}` }))]));
};

const range = (first: number, last: number): SyntheticSubtable => ({ format: 1, coverage: { format: 2, ranges: [[first, last]] }, delta: 0x2_00 });

describe('verticalAlternate', () => {
  it('returns every glyph itself for a font with no GSUB table or no vert feature', () => {
    expect(substituted(trueType(undefined))).toStrictEqual([]);
    const other = layout([{ tag: 'liga', lookups: [0] }], [lookup([1, 2])]);
    expect(substituted(trueType(other))).toStrictEqual([]);
  });

  it('applies deltaGlyphID modulo 65536 in format 1 and the substitute at the coverage index in format 2', () => {
    const coverage: SyntheticCoverage = {
      format: 2,
      ranges: [
        [0x1_10, 0x1_12],
        [0x2_00, 0x2_01],
      ],
    };
    const gsub = layout(
      [{ tag: 'vert', lookups: [0, 1, 2] }],
      [
        { subtables: [{ format: 1, coverage: { format: 1, glyphs: [1, 2] }, delta: 0x1_00 }] },
        { subtables: [{ format: 1, coverage: { format: 1, glyphs: [0x3_00] }, delta: -0x2_ff }] },
        { subtables: [{ format: 2, coverage, substitutes: [0x3_10, 0x3_11, 0x3_12, 0x3_20, 0x3_21].toReversed() }] },
      ],
    );
    expect(substituted(trueType(gsub))).toStrictEqual([
      [1, 0x1_01],
      [2, 0x1_02],
      [0x1_10, 0x3_21],
      [0x1_11, 0x3_20],
      [0x1_12, 0x3_12],
      [0x2_00, 0x3_11],
      [0x2_01, 0x3_10],
      [0x3_00, 1],
    ]);
  });

  it('wraps a delta past 65535 around to glyph IDs from 0', () => {
    const gsub = layout([{ tag: 'vert', lookups: [0] }], [{ subtables: [{ format: 1, coverage: { format: 1, glyphs: [0x3_00, 0x3_ff] }, delta: -0x3_00 }] }]);
    // -0x300 is 0xFD00 as a uint16: 0x300 + 0xFD00 is 0x10000, which wraps to 0.
    expect(substituted(trueType(gsub))).toStrictEqual([
      [0x3_00, 0],
      [0x3_ff, 0xff],
    ]);
  });

  it('applies the lookups once each in LookupList order, each to the result of the one before', () => {
    // The features list lookup 2 before lookup 0, and lookup 2 twice: in LookupList order glyph 1 goes to 2 and then to 3, in feature order it stops at 2, and lookup 2 applied twice takes glyph 2 on to 4.
    const gsub = layout(
      [
        { tag: 'vert', lookups: [2] },
        { tag: 'vert', lookups: [2, 0, 2] },
      ],
      [lookup([1, 2]), lookup([9, 10]), lookup([2, 3], [3, 4])],
    );
    expect(substituted(trueType(gsub))).toStrictEqual([
      [1, 3],
      [2, 3],
      [3, 4],
    ]);
  });

  it('takes the first subtable of a lookup that covers a glyph', () => {
    const gsub = layout(
      [{ tag: 'vert', lookups: [0] }],
      [
        {
          subtables: [
            single([[5, 6]]),
            single([
              [5, 7],
              [8, 9],
            ]),
          ],
        },
      ],
    );
    expect(substituted(trueType(gsub))).toStrictEqual([
      [5, 6],
      [8, 9],
    ]);
  });

  it('applies the vert lookups of the language system, its required feature included, and none of vrt2', () => {
    const features = [
      { tag: 'vert', lookups: [0] },
      { tag: 'vrt2', lookups: [1] },
      { tag: 'vert', lookups: [2] },
    ];
    const lookups = [lookup([1, 0x1_01]), lookup([2, 0x1_02]), lookup([3, 0x1_03])];
    const gsub: SyntheticGsub = {
      scripts: [
        { tag: 'DFLT', defaultLangSys: { features: [0, 1, 2] } },
        {
          tag: 'kana',
          defaultLangSys: { features: [1] },
          languages: [
            ['JAN', { required: 2, features: [0, 1] }],
            ['KOR', { required: 1, features: [2] }],
          ],
        },
      ],
      features,
      lookups,
    };
    const font = trueType(gsub);
    expect(substituted(font)).toStrictEqual([
      [1, 0x1_01],
      [3, 0x1_03],
    ]);
    // kana's default language system lists vrt2 alone, so it takes the first vert feature.
    expect(substituted(font, { script: 'kana' })).toStrictEqual([[1, 0x1_01]]);
    expect(substituted(font, { script: 'kana', language: 'JAN' })).toStrictEqual([
      [1, 0x1_01],
      [3, 0x1_03],
    ]);
    expect(substituted(font, { script: 'kana', language: 'KOR' })).toStrictEqual([[3, 0x1_03]]);
  });

  it('selects the requested script, else DFLT, and within it the requested language system, else the default one, else the first vert feature', () => {
    const lookups = [lookup([1, 0x1_00]), lookup([1, 0x1_01]), lookup([1, 0x1_02]), lookup([1, 0x1_03]), lookup([1, 0x1_04])];
    const features = lookups.map((_, index) => ({ tag: 'vert', lookups: [index] }));
    const gsub: SyntheticGsub = {
      scripts: [
        { tag: 'hani', languages: [['ZHS', { features: [3] }]] },
        { tag: 'kana', defaultLangSys: { features: [1] }, languages: [['JAN ', { features: [2] }]] },
        { tag: 'DFLT', defaultLangSys: { features: [4] } },
      ],
      features,
      lookups,
    };
    const font = trueType(gsub);
    const alternate = (options?: VerticalAlternateOptions): number => font.verticalAlternate(1, options);
    expect([
      alternate(),
      alternate({ script: 'latn' }),
      alternate({ script: 'kana' }),
      alternate({ script: 'kana', language: 'JAN' }),
      alternate({ script: 'kana', language: 'JAN ' }),
      alternate({ script: 'kana', language: 'KOR' }),
      alternate({ script: 'hani', language: 'ZHS' }),
      alternate({ script: 'hani' }),
      alternate({ script: 'latn', language: 'JAN' }),
    ]).toStrictEqual([0x1_04, 0x1_04, 0x1_01, 0x1_02, 0x1_02, 0x1_01, 0x1_03, 0x1_00, 0x1_04]);
  });

  it('falls back from a script the font lacks, or no script, to DFLT, then to latn, then to the first vert feature', () => {
    const lookups = [lookup([1, 0x1_00]), lookup([1, 0x1_01]), lookup([1, 0x1_02]), lookup([1, 0x1_03])];
    const features = lookups.map((_, index) => ({ tag: 'vert', lookups: [index] }));
    const kana = { tag: 'kana', defaultLangSys: { features: [1] } };
    const latn = { tag: 'latn', defaultLangSys: { features: [2] } };
    const dflt = { tag: 'DFLT', defaultLangSys: { features: [3] } };
    const alternates = (scripts: SyntheticGsub['scripts']): Array<number> => {
      const font = trueType({ scripts, features, lookups });
      return [font.verticalAlternate(1), font.verticalAlternate(1, { script: 'hani' }), font.verticalAlternate(1, { script: 'kana' })];
    };
    expect(alternates([kana, latn, dflt])).toStrictEqual([0x1_03, 0x1_03, 0x1_01]);
    expect(alternates([kana, latn])).toStrictEqual([0x1_02, 0x1_02, 0x1_01]);
    expect(alternates([kana])).toStrictEqual([0x1_00, 0x1_00, 0x1_01]);
  });

  it('applies the first vert feature of the FeatureList when the selected language system lists no vert feature, with a required one as well', () => {
    // Feature 0 is liga, the first vert feature is feature 1, whose lookup comes last in the LookupList, and the last is feature 3, which substitutes glyph 2 alone; feature 4 is a vert feature with no lookups.
    const gsub: SyntheticGsub = {
      scripts: [
        {
          tag: 'kana',
          defaultLangSys: { features: [2] },
          languages: [
            ['JAN', { features: [0] }],
            ['KOR', { required: 3, features: [] }],
            ['ZHS', { features: [9] }],
            ['ZHT', { features: [4] }],
            ['VIT', { required: 3, features: [2] }],
          ],
        },
      ],
      features: [
        { tag: 'liga', lookups: [3] },
        { tag: 'vert', lookups: [2] },
        { tag: 'vert', lookups: [0] },
        { tag: 'vert', lookups: [1] },
        { tag: 'vert', lookups: [] },
      ],
      lookups: [lookup([1, 0x1_00]), lookup([2, 0x1_01]), lookup([1, 0x1_02]), lookup([1, 0x1_03])],
    };
    const font = trueType(gsub);
    expect(
      [undefined, { script: 'hani' }, { script: 'kana' }, ...['JAN', 'KOR', 'ZHS', 'ZHT', 'VIT'].map(language => ({ script: 'kana', language }))].map(options =>
        substituted(font, options),
      ),
    ).toStrictEqual([
      [[1, 0x1_02]],
      [[1, 0x1_02]],
      [[1, 0x1_00]],
      [[1, 0x1_02]],
      [
        [1, 0x1_02],
        [2, 0x1_01],
      ],
      [[1, 0x1_02]],
      [],
      [
        [1, 0x1_00],
        [2, 0x1_01],
      ],
    ]);
    expect(substituted(trueType({ ...gsub, scripts: [] }))).toStrictEqual([[1, 0x1_02]]);
  });

  it('reads a NULL Coverage offset as a Coverage table that covers no glyph, in either format, and still checks a format 2 substitute array', () => {
    for (const subtable of [{ raw: [...u16(2, 0, 1, 0x1_07)] }, { raw: [...u16(1, 0, 0x1_00)] }]) {
      expect(substituted(trueType(vert([{ subtables: [subtable, single([[1, 0x1_01]])] }])))).toStrictEqual([[1, 0x1_01]]);
    }
    // The substitute array of 0x105 glyphs runs past the end of the table.
    const truncated = syntheticGsub(vert([{ subtables: [{ raw: [...u16(2, 0, 0x1_05)] }] }]));
    expect(reading(truncated)).toThrow(ParseError);
    expect(reading(truncated)).toThrow(expect.objectContaining({ reason: 'font-truncated', offset: offsetOf(truncated, u16(2, 0, 0x1_05)) + 4 }));
  });

  it('reads a NULL subtable offset in a single substitution lookup as no subtable, and in an extension lookup as HarfBuzz reads it where it keeps the table and refuses it where HarfBuzz discards the table', () => {
    // Each lookup is listed with a second one, which maps glyph 2 to 0x120, so that a lookup that substitutes nothing and a refused table differ.
    const results = (entry: SyntheticLookup): Array<readonly [number, number]> | string => {
      const font = trueType(vert([entry, lookup([2, 0x1_20])]));
      try {
        return substituted(font);
      } catch (error) {
        return error instanceof ParseError ? `${String(error.reason)} at ${String(error.offset)}` : String(error);
      }
    };
    // The offset in GSUB of the one extension subtable whose extensionOffset is NULL and which names `type`.
    const nullAt = (entry: SyntheticLookup, type: number): number => offsetOf(syntheticGsub(vert([entry, lookup([2, 0x1_20])])), [...u16(1, type), ...u32(0)]);
    const refused: ReadonlyArray<SyntheticLookup> = [
      { type: 7, subtables: [nullExtension(1), extensionOf(0x1_05)] },
      { type: 7, subtables: [extensionOf(0x1_06), nullExtension(1)] },
      { type: 7, subtables: ['NULL', nullExtension(1), extensionOf(0x1_07)] },
    ];
    const mixedTypes: SyntheticLookup = { type: 7, subtables: [nullExtension(4), nullExtension(1)] };
    const lookups: ReadonlyArray<SyntheticLookup> = [
      { flag: 0x08, subtables: ['NULL', single([[1, 0x1_01]])] },
      { subtables: [single([[1, 0x1_02]]), 'NULL'] },
      { subtables: ['NULL', single([[1, 0x1_03]])], extension: true },
      { subtables: [single([[1, 0x1_04]]), 'NULL'], extension: true },
      { type: 7, subtables: [nullExtension(1), nullExtension(1)] },
      { type: 7, subtables: ['NULL', nullExtension(1)] },
      ...refused,
      mixedTypes,
    ];
    expect(lookups.map(entry => results(entry))).toStrictEqual([
      [
        [1, 0x1_01],
        [2, 0x1_20],
      ],
      [
        [1, 0x1_02],
        [2, 0x1_20],
      ],
      [[2, 0x1_20]],
      [[2, 0x1_20]],
      [[2, 0x1_20]],
      [[2, 0x1_20]],
      ...refused.map(entry => `font-invalid at ${String(nullAt(entry, 1) + 4)}`),
      `font-invalid at ${String(nullAt(mixedTypes, 1) + 2)}`,
    ]);
    expect(substituted(trueType(vert([{ type: 7, subtables: [nullExtension(1)] }, lookup([1, 0x1_06])])))).toStrictEqual([[1, 0x1_06]]);
  });

  it('reads a NULL Feature offset as a vert feature with no lookups, which counts as listed and can be the first vert feature', () => {
    const gsub: SyntheticGsub = {
      scripts: [
        { tag: 'DFLT', defaultLangSys: { features: [0] } },
        { tag: 'kana', defaultLangSys: { features: [1] } },
        { tag: 'latn', defaultLangSys: { features: [] } },
        { tag: 'hani', defaultLangSys: { features: [1, 2] } },
      ],
      features: [
        { tag: 'vert', lookups: [], table: 'NULL' },
        { tag: 'vert', lookups: [0] },
        { tag: 'vert', lookups: [], table: 'NULL' },
      ],
      lookups: [lookup([1, 0x1_01])],
    };
    const font = trueType(gsub);
    expect(['DFLT', 'kana', 'latn', 'hani'].map(script => font.verticalAlternate(1, { script }))).toStrictEqual([1, 0x1_01, 1, 0x1_01]);
    // DFLT lists only a NULL vert feature, which is not the first: listed, it keeps DFLT from taking the first vert feature, which kana lists.
    const listed = trueType({
      scripts: [
        { tag: 'DFLT', defaultLangSys: { features: [1] } },
        { tag: 'kana', defaultLangSys: { features: [0] } },
      ],
      features: [
        { tag: 'vert', lookups: [0] },
        { tag: 'vert', lookups: [], table: 'NULL' },
      ],
      lookups: [lookup([1, 0x1_01])],
    });
    expect([undefined, { script: 'DFLT' }, { script: 'kana' }].map(options => listed.verticalAlternate(1, options))).toStrictEqual([1, 1, 0x1_01]);
  });

  it('reads a NULL LookupList offset as a lookup that substitutes nothing', () => {
    expect(substituted(trueType(vert(['NULL'])))).toStrictEqual([]);
    expect(substituted(trueType(vert(['NULL', lookup([1, 0x1_01])])))).toStrictEqual([[1, 0x1_01]]);
  });

  it('reads a NULL Script or LangSys record offset as an empty table, which takes the first vert feature rather than another script or the default language system', () => {
    // Feature 0, the first vert feature, maps glyph 1 to 0x100 and no language system names it; features 1 and 2 map it to 0x101 and 0x102.
    const features = [0, 1, 2].map(index => ({ tag: 'vert', lookups: [index] }));
    const lookups = [lookup([1, 0x1_00]), lookup([1, 0x1_01]), lookup([1, 0x1_02])];
    const alternates = (scripts: SyntheticGsub['scripts'], calls: ReadonlyArray<VerticalAlternateOptions | undefined>): Array<number> => {
      const font = trueType({ scripts, features, lookups });
      return calls.map(options => font.verticalAlternate(1, options));
    };
    const dflt = { tag: 'DFLT', defaultLangSys: { features: [1] } };
    expect([
      alternates([dflt, { tag: 'kana', table: 'NULL' }], [undefined, { script: 'kana' }]),
      alternates([{ ...dflt, languages: [['JAN', 'NULL']] }], [undefined, { script: 'kana', language: 'JAN' }]),
      alternates(
        [
          { tag: 'DFLT', table: 'NULL' },
          { tag: 'latn', defaultLangSys: { features: [2] } },
        ],
        [undefined, { script: 'latn' }],
      ),
      alternates(
        [dflt, { tag: 'kana', defaultLangSys: { features: [2] }, languages: [['JAN', 'NULL']] }],
        [{ script: 'kana' }, { script: 'kana', language: 'JAN' }],
      ),
      // A NULL record is the first record of its tag, so a later record of the tag is not read.
      alternates([dflt, { tag: 'kana', table: 'NULL' }, { tag: 'kana', defaultLangSys: { features: [2] } }], [{ script: 'kana' }]),
      alternates(
        [
          {
            ...dflt,
            languages: [
              ['JAN', 'NULL'],
              ['JAN', { features: [2] }],
            ],
          },
        ],
        [{ script: 'kana', language: 'JAN' }],
      ),
    ]).toStrictEqual([[0x1_01, 0x1_00], [0x1_01, 0x1_00], [0x1_00, 0x1_02], [0x1_02, 0x1_00], [0x1_00], [0x1_00]]);
  });

  it('reads a single substitution wrapped in an extension lookup and skips lookups of other types', () => {
    const ligature: SyntheticSubtable = { raw: [...u16(1, 6, 0, 1, 1, 9)] };
    const gsub = layout(
      [{ tag: 'vert', lookups: [0, 1, 2, 3] }],
      [
        { subtables: [single([[1, 0x1_01]])], extension: true },
        { type: 4, subtables: [ligature] },
        { type: 4, subtables: [ligature], extension: true },
        { subtables: [single([[2, 0x1_02]])], flag: 0x18, markFilteringSet: 0 },
      ],
    );
    expect(substituted(trueType(gsub))).toStrictEqual([
      [1, 0x1_01],
      [2, 0x1_02],
    ]);
  });

  it('reads GSUB version 1.1 and later minor versions without reading a FeatureVariations table', () => {
    const base = layout([{ tag: 'vert', lookups: [0] }], [lookup([1, 2])]);
    for (const version of [
      [1, 1],
      [1, 7],
    ] as const) {
      expect(substituted(trueType({ ...base, version, featureVariations: 4 }))).toStrictEqual([[1, 2]]);
    }
  });

  it('gives the same alternates for TrueType and CFF outlines and for each face of a collection', () => {
    const first = layout([{ tag: 'vert', lookups: [0] }], [lookup([1, 0x1_01], [2, 0x1_02])]);
    const second = layout([{ tag: 'vert', lookups: [0] }], [lookup([2, 0x2_02])]);
    expect(substituted(cff(first))).toStrictEqual(substituted(trueType(first)));
    expect(substituted(cff(first))).toStrictEqual([
      [1, 0x1_01],
      [2, 0x1_02],
    ]);
    const collection = syntheticCollection([
      syntheticTrueType({ ...BASE, gsub: syntheticGsub(first) }),
      syntheticTrueType({ ...BASE, gsub: syntheticGsub(second) }),
    ]);
    expect(substituted(parseOpenTypeFont(collection, { face: 1 }))).toStrictEqual([[2, 0x2_02]]);
    expect(substituted(parseOpenTypeFont(collection, { face: 0 }))).toStrictEqual([
      [1, 0x1_01],
      [2, 0x1_02],
    ]);
  });

  it('refuses a glyph ID outside the font and a tag that is not one to four printable ASCII characters', () => {
    const font = trueType(layout([{ tag: 'vert', lookups: [0] }], [lookup([1, 2])]));
    for (const glyph of [-1, GLYPHS, 1.5, Number.NaN]) {
      expect(() => font.verticalAlternate(glyph)).toThrow(InvalidArgumentError);
      expect(() => font.verticalAlternate(glyph)).toThrow(expect.objectContaining({ reason: 'glyph-id' }));
    }
    for (const tag of ['', 'kanas', 'kána', '\t']) {
      expect(() => font.verticalAlternate(1, { script: tag })).toThrow(InvalidArgumentError);
      expect(() => font.verticalAlternate(1, { script: tag })).toThrow(expect.objectContaining({ reason: 'layout-tag' }));
      expect(() => font.verticalAlternate(1, { language: tag })).toThrow(InvalidArgumentError);
      expect(() => font.verticalAlternate(1, { language: tag })).toThrow(expect.objectContaining({ reason: 'layout-tag' }));
    }
    expect(font.verticalAlternate(1, { script: 'DFLT', language: '~' })).toBe(2);
  });

  it('reads GSUB on first use, so that a malformed table leaves parsing and measuring as they were', () => {
    const font = trueType([...u16(2, 0, 10, 10, 10)]);
    expect(font.textWidth('、A', 10)).toBe(14);
    expect(() => font.verticalAlternate(1)).toThrow(ParseError);
    expect(() => font.verticalAlternate(1)).toThrow(expect.objectContaining({ reason: 'font-invalid', offset: 0 }));
  });

  it('throws the same error on every call once the table has failed to read', () => {
    const font = trueType([...u16(1, 0, 10)]);
    const errors = [0, 1].map(() => {
      try {
        font.verticalAlternate(1);
      } catch (error) {
        return error;
      }
      return undefined;
    });
    expect(errors[0]).toBeInstanceOf(ParseError);
    expect(errors[1]).toBe(errors[0]);
  });

  it('reads only the lookups of vert, so that the lookups of vrt2 and other features are neither read nor counted', () => {
    const damaged: SyntheticLookup = { subtables: [{ raw: [...u16(9, 6, 0)] }] };
    const gsub: SyntheticGsub = {
      scripts: [{ tag: 'DFLT', defaultLangSys: { features: [0, 1, 2] } }],
      features: [
        { tag: 'liga', lookups: [1] },
        { tag: 'vrt2', lookups: [2] },
        { tag: 'vert', lookups: [0] },
      ],
      lookups: [lookup([1, 2]), damaged, damaged],
    };
    expect(substituted(trueType(gsub, { maxVerticalLookups: 1 }))).toStrictEqual([[1, 2]]);
  });
});

describe('verticalAlternate with a malformed GSUB table', () => {
  it('refuses a header, list or table that runs past the end of the table', () => {
    expect(reading([...u16(1, 0, 10, 10)])).toThrow(ParseError);
    expect(reading([...u16(1, 0, 10, 10)])).toThrow(expect.objectContaining({ reason: 'font-truncated', offset: 0 }));
    expect(reading([...u16(1, 1, 14, 14, 14, 2, 0, 0)])).toThrow(ParseError);
    expect(reading([...u16(1, 1, 14, 14, 14, 2, 0, 0)])).toThrow(expect.objectContaining({ reason: 'font-truncated', offset: 10 }));
    const whole = syntheticGsub(vert([lookup([0x1_23, 0x1_24])]));
    // Cutting the table inside the Coverage table's glyph array leaves its count pointing past the end.
    const coverage = offsetOf(whole, u16(1, 1, 0x1_23));
    expect(reading(whole.slice(0, coverage + 5), 0x1_23)).toThrow(ParseError);
    expect(reading(whole.slice(0, coverage + 5), 0x1_23)).toThrow(expect.objectContaining({ reason: 'font-truncated', offset: coverage + 2 }));
  });

  it('refuses a Script table, a LangSys table, Coverage range records, an extension subtable or a substitute array that runs past the end of the table', () => {
    // A ScriptList of one DFLT record, whose Script table at byte 18 is cut after 2 bytes, or holds a default LangSys at byte 22 that is cut after 4.
    expect(reading([...u16(1, 0, 10, 0, 0, 1), ...tag('DFLT'), ...u16(8, 0)])).toThrow(ParseError);
    expect(reading([...u16(1, 0, 10, 0, 0, 1), ...tag('DFLT'), ...u16(8, 0)])).toThrow(expect.objectContaining({ reason: 'font-truncated', offset: 16 }));
    expect(reading([...u16(1, 0, 10, 0, 0, 1), ...tag('DFLT'), ...u16(8, 4, 0, 0, 0xff_ff)])).toThrow(ParseError);
    expect(reading([...u16(1, 0, 10, 0, 0, 1), ...tag('DFLT'), ...u16(8, 4, 0, 0, 0xff_ff)])).toThrow(
      expect.objectContaining({ reason: 'font-truncated', offset: 18 }),
    );
    const ranges = syntheticGsub(vert([{ subtables: [{ raw: [...u16(1, 6, 1, 2, 1)] }] }]));
    expect(reading(ranges)).toThrow(ParseError);
    expect(reading(ranges)).toThrow(expect.objectContaining({ reason: 'font-truncated', offset: offsetOf(ranges, u16(1, 6, 1, 2, 1)) + 8 }));
    const extension = syntheticGsub(vert([{ type: 7, subtables: [{ raw: [...u16(1, 1)] }] }]));
    expect(reading(extension)).toThrow(ParseError);
    expect(reading(extension)).toThrow(expect.objectContaining({ reason: 'font-truncated', offset: offsetOf(extension, u16(7, 0, 1, 8, 1, 1)) + 6 }));
    // A format 2 subtable whose Coverage table, 6 bytes in, is a range of 10 glyphs that its 10 substitutes would hold, cut at the end of the Coverage table.
    const substitutes = syntheticGsub(vert([{ subtables: [{ raw: [...u16(2, 6, 10, 2, 1, 0x1_a0, 0x1_a9, 0)] }] }]));
    expect(reading(substitutes, 0x1_a0)).toThrow(ParseError);
    expect(reading(substitutes, 0x1_a0)).toThrow(
      expect.objectContaining({ reason: 'font-truncated', offset: offsetOf(substitutes, u16(2, 6, 10, 2, 1, 0x1_a0)) + 4 }),
    );
  });

  it('refuses a major version other than 1 and a Coverage table of an unknown format', () => {
    expect(reading({ ...vert([lookup([1, 2])]), version: [2, 0] })).toThrow(ParseError);
    expect(reading({ ...vert([lookup([1, 2])]), version: [2, 0] })).toThrow(expect.objectContaining({ reason: 'font-invalid', offset: 0 }));
    const coverage = syntheticGsub(vert([{ subtables: [{ raw: [...u16(1, 6, 1, 3, 0x1_31)] }] }]));
    expect(reading(coverage)).toThrow(ParseError);
    expect(reading(coverage)).toThrow(expect.objectContaining({ reason: 'font-invalid', offset: offsetOf(coverage, u16(3, 0x1_31)) }));
  });

  it('refuses Coverage glyphs out of order, repeated or past the last glyph', () => {
    for (const glyphs of [
      [0x1_41, 0x1_40],
      [0x1_41, 0x1_41],
      [0x1_41, GLYPHS],
    ]) {
      const bytes = syntheticGsub(vert([{ subtables: [{ format: 1, coverage: { format: 1, glyphs }, delta: 1 }] }]));
      expect(reading(bytes)).toThrow(ParseError);
      expect(reading(bytes)).toThrow(expect.objectContaining({ reason: 'font-invalid', offset: offsetOf(bytes, u16(1, 2, 0x1_41)) + 6 }));
    }
  });

  it('refuses Coverage ranges out of order, overlapping, reversed, past the last glyph or with a wrong startCoverageIndex', () => {
    const cases: ReadonlyArray<readonly [ReadonlyArray<readonly [number, number] | readonly [number, number, number]>, number]> = [
      [
        [
          [0x1_50, 0x1_51],
          [0x1_40, 0x1_41],
        ],
        6,
      ],
      [
        [
          [0x1_50, 0x1_52],
          [0x1_52, 0x1_53],
        ],
        6,
      ],
      [[[0x1_52, 0x1_50]], 0],
      [[[0x1_50, GLYPHS]], 0],
      [
        [
          [0x1_50, 0x1_51],
          [0x1_60, 0x1_61, 3],
        ],
        10,
      ],
    ];
    for (const [ranges, field] of cases) {
      const bytes = syntheticGsub(vert([{ subtables: [{ format: 1, coverage: { format: 2, ranges }, delta: 1 }] }]));
      const start = offsetOf(bytes, u16(2, ranges.length, ranges[0]?.[0] ?? 0));
      expect(reading(bytes)).toThrow(ParseError);
      expect(reading(bytes)).toThrow(expect.objectContaining({ reason: 'font-invalid', offset: start + 4 + field }));
    }
  });

  it('accepts a substitute at the last glyph and refuses one at glyphCount, a substitute count unlike the coverage and an unknown subtable format', () => {
    const deltaTo = (delta: number): SyntheticGsub => vert([{ subtables: [{ format: 1, coverage: { format: 1, glyphs: [0x3_71] }, delta }] }]);
    expect(reading(deltaTo(GLYPHS - 1 - 0x3_71), 0x3_71)()).toBe(GLYPHS - 1);
    const delta = syntheticGsub(deltaTo(GLYPHS - 0x3_71));
    expect(reading(delta)).toThrow(ParseError);
    expect(reading(delta)).toThrow(expect.objectContaining({ reason: 'font-invalid', offset: offsetOf(delta, u16(1, 6, GLYPHS - 0x3_71)) + 4 }));
    const substitute = (glyph: number): SyntheticGsub =>
      vert([{ subtables: [{ format: 2, coverage: { format: 1, glyphs: [0x1_72] }, substitutes: [glyph] }] }]);
    expect(reading(substitute(GLYPHS - 1), 0x1_72)()).toBe(GLYPHS - 1);
    const past = syntheticGsub(substitute(GLYPHS));
    expect(reading(past)).toThrow(ParseError);
    expect(reading(past)).toThrow(expect.objectContaining({ reason: 'font-invalid', offset: offsetOf(past, u16(2, 8, 1, GLYPHS)) + 6 }));
    const count = syntheticGsub(vert([{ subtables: [{ format: 2, coverage: { format: 1, glyphs: [0x1_73, 0x1_74] }, substitutes: [5, 6], count: 1 }] }]));
    expect(reading(count)).toThrow(ParseError);
    expect(reading(count)).toThrow(expect.objectContaining({ reason: 'font-invalid', offset: offsetOf(count, u16(2, 10, 1)) + 4 }));
    const format = syntheticGsub(vert([{ subtables: [{ raw: [...u16(3, 6, 0x1_75)] }] }]));
    expect(reading(format)).toThrow(ParseError);
    expect(reading(format)).toThrow(expect.objectContaining({ reason: 'font-invalid', offset: offsetOf(format, u16(3, 6, 0x1_75)) }));
  });

  it('refuses an extension of another format, one that wraps an extension and a lookup whose extensions wrap different types', () => {
    const wrapsExtension = syntheticGsub(vert([{ subtables: [single([[0x1_81, 2]])], extension: true, extensionTypes: [7] }]));
    expect(reading(wrapsExtension)).toThrow(ParseError);
    expect(reading(wrapsExtension)).toThrow(expect.objectContaining({ reason: 'font-invalid', offset: offsetOf(wrapsExtension, u16(1, 7, 0, 8)) + 2 }));
    const mixed = syntheticGsub(vert([{ subtables: [single([[0x1_82, 2]]), single([[0x1_83, 2]])], extension: true, extensionTypes: [1, 4] }]));
    expect(reading(mixed)).toThrow(ParseError);
    expect(reading(mixed)).toThrow(expect.objectContaining({ reason: 'font-invalid', offset: offsetOf(mixed, u16(1, 4, 0, 8)) + 2 }));
    const format = syntheticGsub(vert([{ type: 7, subtables: [{ raw: [...u16(2, 1, 0x1_84, 0x1_85)] }] }]));
    expect(reading(format)).toThrow(ParseError);
    expect(reading(format)).toThrow(expect.objectContaining({ reason: 'font-invalid', offset: offsetOf(format, u16(2, 1, 0x1_84)) }));
  });

  it('refuses Feature tables that overlap without coinciding once the tables read take more bytes than GSUB holds', () => {
    expect(trueType(overlapping(1)).verticalAlternate(1)).toBe(1);
    // The FeatureList (2 + 6 × 40 bytes) and LookupList (44 bytes) take 286 of 446 bytes, and each Feature table 44 more, so the fourth, 6 bytes into the run, passes the table's length.
    const table = overlapping(40);
    expect(table).toHaveLength(446);
    expect(reading(table)).toThrow(ParseError);
    expect(reading(table)).toThrow(expect.objectContaining({ reason: 'font-invalid', offset: 30 + 2 + 6 * 40 + 6 }));
  });

  it('refuses a ScriptList that overlaps the FeatureList once the two take more bytes than GSUB holds', () => {
    expect(reading(sharedLists(1))()).toBe(1);
    expect(reading(sharedLists(2))).toThrow(ParseError);
    expect(reading(sharedLists(2))).toThrow(expect.objectContaining({ reason: 'font-invalid', offset: 10 }));
  });

  it('refuses Script tables that overlap once the tables take more bytes than GSUB holds, each only for the calls that select it', () => {
    expect(trueType(overlappingScripts(5)).verticalAlternate(1, { script: 's4' })).toBe(1);
    const font = trueType(overlappingScripts(6));
    expect(() => font.verticalAlternate(1, { script: 's5' })).toThrow(ParseError);
    expect(() => font.verticalAlternate(1, { script: 's5' })).toThrow(expect.objectContaining({ reason: 'font-invalid', offset: 58 }));
    expect(font.verticalAlternate(1, { script: 's4' })).toBe(1);
  });

  it('refuses Lookup tables that overlap once the tables take more bytes than GSUB holds', () => {
    expect(reading(overlappingLookups(1))()).toBe(1);
    expect(reading(overlappingLookups(4))).toThrow(ParseError);
    expect(reading(overlappingLookups(4))).toThrow(expect.objectContaining({ reason: 'font-invalid', offset: 66 }));
  });

  it('refuses the language systems counted once the tables take more bytes than GSUB holds, only for the calls that select them, whatever the first call selects', () => {
    // The lists, the Feature and Lookup tables and the ScriptList take 28 + 6 × count bytes, and each script's Script and LangSys tables 10 more, against the 56 + 12 × count bytes of the table: 140 of 140 for 7 scripts, and 156 of 152 for 8, where the LangSys table of s7, at byte 106, passes the length.
    const forward = [0, 1, 2, 3, 4, 5, 6, 7];
    const accepted = { s0: 2, s1: 2, s2: 2, s3: 2, s4: 2, s5: 2, s6: 2 };
    expect(outcomesInOrder(7, forward.slice(0, 7))).toStrictEqual(accepted);
    expect(outcomesInOrder(7, forward.slice(0, 7).toReversed())).toStrictEqual(accepted);
    const refused = { ...accepted, s7: 'font-invalid at 106' };
    expect(outcomesInOrder(8, forward)).toStrictEqual(refused);
    expect(outcomesInOrder(8, forward.toReversed())).toStrictEqual(refused);
  });

  it('counts nothing for a LangSys table refused for the bytes the tables take, so a later table that fits is read, in either order of records and of calls', () => {
    expect(overlappingDefaults(true, 26)).toHaveLength(86);
    const expected = { hani: 'font-invalid at 28', kana: 2 };
    expect([
      defaultsInOrder(true, 26, ['hani', 'kana']),
      defaultsInOrder(true, 26, ['kana', 'hani']),
      defaultsInOrder(false, 26, ['hani', 'kana']),
      defaultsInOrder(false, 26, ['kana', 'hani']),
    ]).toStrictEqual([expected, expected, expected, expected]);
  });

  it('counts the Script tables and then the LangSys tables in offset order, so which of two overlapping tables is refused does not depend on the order of the records or of the calls', () => {
    // hani's LangSys table, at byte 28, is counted before kana's, at 38, which then takes the sum to 88 of 86.
    const expected = { hani: 2, kana: 'font-invalid at 38' };
    expect([
      defaultsInOrder(true, 13, ['hani', 'kana']),
      defaultsInOrder(true, 13, ['kana', 'hani']),
      defaultsInOrder(false, 13, ['hani', 'kana']),
      defaultsInOrder(false, 13, ['kana', 'hani']),
    ]).toStrictEqual([expected, expected, expected, expected]);
    // With 12 indices the two take 86 bytes of 86, and both are read.
    expect([true, false].map(haniFirst => defaultsInOrder(haniFirst, 12, ['hani', 'kana']))).toStrictEqual([
      { hani: 2, kana: 2 },
      { hani: 2, kana: 2 },
    ]);
  });

  it('counts overlapping Script tables in offset order whatever the order of their records, and refuses the one at the higher offset whether or not it overlaps another', () => {
    expect([
      // 96 bytes of 96: both are read.
      scriptsInOrder(['hani', 'kana'], 4),
      scriptsInOrder(['kana', 'hani'], 4),
      // 108 bytes of 102: kana's, at byte 28, is refused.
      scriptsInOrder(['hani', 'kana'], 5),
      scriptsInOrder(['kana', 'hani'], 5),
      // hani's and kana's take 114 bytes of 114, and DFLT's, at byte 68, which overlaps nothing, is refused.
      scriptsInOrder(['DFLT', 'hani', 'kana'], 5, 2),
      scriptsInOrder(['kana', 'hani', 'DFLT'], 5, 2),
    ]).toStrictEqual([
      { hani: 2, kana: 2 },
      { hani: 2, kana: 2 },
      { hani: 2, kana: 'font-invalid at 28' },
      { hani: 2, kana: 'font-invalid at 28' },
      { DFLT: 'font-invalid at 68', hani: 2, kana: 2 },
      { DFLT: 'font-invalid at 68', hani: 2, kana: 2 },
    ]);
  });

  it('counts overlapping LangSys tables in offset order whatever the order of the records that name them', () => {
    expect([
      // 110 bytes of 110: both are read.
      languagesInOrder(['JAN ', 'ZHS '], 9),
      languagesInOrder(['ZHS ', 'JAN '], 9),
      // 114 bytes of 112: ZHS's, at byte 40, is refused.
      languagesInOrder(['JAN ', 'ZHS '], 10),
      languagesInOrder(['ZHS ', 'JAN '], 10),
    ]).toStrictEqual([
      { JAN: 2, ZHS: 2 },
      { JAN: 2, ZHS: 2 },
      { JAN: 2, ZHS: 'font-invalid at 40' },
      { JAN: 2, ZHS: 'font-invalid at 40' },
    ]);
  });

  it('refuses a Script or LangSys table that does not read only for the calls that select it, in either order of calls', () => {
    const kana = { script: 'kana' };
    const japanese = { script: 'kana', language: 'JAN' };
    // Each case lists the kana call and the call with no script, made kana first and then with the call with no script first.
    const languages = Array.from({ length: 40 }, (_, index) => [...tag(`L${String(index).padStart(2, '0')} `), ...u16(4 + 240 + 2 * index)]).flat();
    expect([
      // A LangSys record whose offset runs past the end of the table.
      kanaAndDefault(withKana([...u16(0, 1), ...tag('JAN '), ...u16(0x2_00)]), japanese),
      // A default LangSys table whose feature indices run past the end of the table.
      kanaAndDefault(withKana([...u16(4, 0, 0, 0xff_ff, 50, 0)]), kana),
      // A Script record whose offset runs past the end of the table.
      kanaAndDefault(withKana([], 0x3_00), kana),
      // 40 language systems 2 bytes apart in one run of zero words, each requiring feature 0: those from the 19th, at byte 356, on pass the length of the table.
      kanaAndDefault(withKana([...u16(0, 40), ...languages, ...u16(...Array.from({ length: 42 }, () => 0))]), { script: 'kana', language: 'L39' }),
      kanaAndDefault(withKana([...u16(0, 40), ...languages, ...u16(...Array.from({ length: 42 }, () => 0))]), { script: 'kana', language: 'L17' }),
      // A language system naming feature 7 of 1 before feature 0, which is skipped.
      kanaAndDefault(withKana([...u16(4, 0, 0, 0xff_ff, 2, 7, 0)]), kana),
    ]).toStrictEqual([
      ['font-truncated at 84', 2, 'font-truncated at 84', 2],
      ['font-truncated at 84', 2, 'font-truncated at 84', 2],
      ['font-truncated at 62', 2, 'font-truncated at 62', 2],
      ['font-invalid at 398', 2, 'font-invalid at 398', 2],
      [2, 2, 2, 2],
      [2, 2, 2, 2],
    ]);
  });

  it('counts a Script or LangSys table that several records name once', () => {
    // DFLT and kana share one default LangSys table of 20 feature indices at byte 72, and then one Script table of 10 language records sharing that LangSys table: counted twice, either would pass the length of the table.
    const sharedLangSys = [
      ...u16(1, 0, 50, 10, 24, 1),
      ...tag('vert'),
      ...u16(8, 0, 1, 0),
      ...u16(1, 4, 1, 0, 1, 8, 2, 8, 1, 2, 1, 1, 1),
      ...u16(2),
      ...tag('DFLT'),
      ...u16(14),
      ...tag('kana'),
      ...u16(18, 8, 0, 4, 0, 0, 0xff_ff, 20, ...Array.from({ length: 20 }, () => 0)),
    ];
    const sharedScript = [
      ...u16(1, 0, 50, 10, 24, 1),
      ...tag('vert'),
      ...u16(8, 0, 1, 0),
      ...u16(1, 4, 1, 0, 1, 8, 2, 8, 1, 2, 1, 1, 1),
      ...u16(2),
      ...tag('DFLT'),
      ...u16(14),
      ...tag('kana'),
      ...u16(14, 64, 10),
      ...Array.from({ length: 10 }, (_, index) => [...tag(`L${String(index)}  `), ...u16(64)]).flat(),
      ...u16(0, 0xff_ff, 1, 0),
    ];
    expect([...kanaAndDefault(sharedLangSys, { script: 'kana' }), ...kanaAndDefault(sharedScript, { script: 'kana', language: 'L9' })]).toStrictEqual([
      2, 2, 2, 2, 2, 2, 2, 2,
    ]);
  });

  it('takes the first record of a script or language tag listed twice', () => {
    const gsub: SyntheticGsub = {
      scripts: [
        {
          tag: 'kana',
          defaultLangSys: { features: [0] },
          languages: [
            ['JAN', { features: [0] }],
            ['JAN', { features: [1] }],
          ],
        },
        { tag: 'kana', defaultLangSys: { features: [1] } },
      ],
      features: [
        { tag: 'vert', lookups: [0] },
        { tag: 'vert', lookups: [1] },
      ],
      lookups: [lookup([1, 0x1_00]), lookup([1, 0x1_01])],
    };
    const font = trueType(gsub);
    expect([font.verticalAlternate(1, { script: 'kana' }), font.verticalAlternate(1, { script: 'kana', language: 'JAN' })]).toStrictEqual([0x1_00, 0x1_00]);
  });

  it('reads a required feature index past the FeatureList as no required feature', () => {
    // As GNU Unifont's language systems give 0 with an empty FeatureList.
    expect([
      reading(requiredFeature(1))(),
      reading(requiredFeature(2))(),
      reading({ scripts: [{ tag: 'DFLT', defaultLangSys: { required: 0, features: [] } }], features: [], lookups: [] })(),
    ]).toStrictEqual([3, 2, 1]);
  });

  it('refuses a feature that names a lookup the LookupList lacks, and skips a feature index past the FeatureList', () => {
    const twoLookups = [lookup([1, 2]), lookup([2, 3])];
    expect(reading(layout([{ tag: 'vert', lookups: [1] }], twoLookups))()).toBe(1);
    const missingLookup = syntheticGsub(layout([{ tag: 'vert', lookups: [0, 1, 2] }], twoLookups));
    expect(reading(missingLookup)).toThrow(ParseError);
    expect(reading(missingLookup)).toThrow(expect.objectContaining({ reason: 'font-invalid', offset: offsetOf(missingLookup, u16(0, 3, 0, 1, 2)) + 8 }));
    const twoFeatures = [
      { tag: 'vert', lookups: [0] },
      { tag: 'vert', lookups: [1] },
    ];
    expect(reading(layout(twoFeatures, twoLookups, { features: [0, 1] }))()).toBe(3);
    // A language system's feature indices at and past featureCount name no feature, as HarfBuzz reads them.
    expect(reading(layout(twoFeatures, twoLookups, { features: [0, 2] }))()).toBe(2);
    expect(reading(layout([{ tag: 'vert', lookups: [0] }], twoLookups, { features: [7, 0] }))()).toBe(2);
  });
});

describe('verticalAlternate limits', () => {
  it('accepts maxVerticalLookups distinct lookups and refuses one more, counting a lookup named again, in its feature or another, once', () => {
    expect(substituted(trueType(distinctLookups(3), { maxVerticalLookups: 3 }))).toStrictEqual([
      [0x1_00, 0x2_00],
      [0x1_01, 0x2_01],
      [0x1_02, 0x2_02],
    ]);
    const repeated = layout(
      [
        { tag: 'vert', lookups: [0, 1, 2, 0] },
        { tag: 'vert', lookups: [2, 1] },
      ],
      [lookup([1, 2]), lookup([3, 4]), lookup([5, 6])],
    );
    expect(firstRead(trueType(repeated, { maxVerticalLookups: 3 }))).not.toThrow();
    expect(firstRead(trueType(distinctLookups(4), { maxVerticalLookups: 3 }))).toThrow(ResourceLimitError);
    expect(firstRead(trueType(distinctLookups(4), { maxVerticalLookups: 3 }))).toThrow(expect.objectContaining({ reason: 'max-vertical-lookups' }));
    expect(firstRead(trueType(distinctLookups(257)))).toThrow(ResourceLimitError);
    expect(firstRead(trueType(distinctLookups(257)))).toThrow(expect.objectContaining({ reason: 'max-vertical-lookups' }));
    expect(firstRead(trueType(distinctLookups(256)))).not.toThrow();
  });

  it('accepts maxCoverageRecords glyphs or ranges in one Coverage table and refuses one more', () => {
    expect(substituted(trueType(coveredGlyphs(5), { maxCoverageRecords: 5 }))).toStrictEqual([4, 5, 6, 7, 8].map(glyph => [glyph, glyph + 1]));
    expect(substituted(trueType(coveredRanges(5), { maxCoverageRecords: 5 }))).toStrictEqual(
      [4, 5, 7, 8, 10, 11, 13, 14, 16, 17].map(glyph => [glyph, glyph + 1]),
    );
    for (const gsub of [coveredGlyphs(6), coveredRanges(6)]) {
      expect(firstRead(trueType(gsub, { maxCoverageRecords: 5 }))).toThrow(ResourceLimitError);
      expect(firstRead(trueType(gsub, { maxCoverageRecords: 5 }))).toThrow(expect.objectContaining({ reason: 'max-coverage-records' }));
    }
  });

  it('counts every glyph each distinct subtable of each distinct lookup table covers against maxVerticalSubstitutions', () => {
    // Lookup 0 covers 10 glyphs from its first subtable, which it lists twice, and 5 of them again from its second; lookup 1 covers 2 more, 17 in all.
    const gsub = layout(
      [{ tag: 'vert', lookups: [0, 1] }],
      [{ subtables: [range(0x1_00, 0x1_09), range(0x1_00, 0x1_04)], subtableOrder: [0, 1, 0] }, { subtables: [range(0x1_10, 0x1_11)] }],
    );
    expect(substituted(trueType(gsub, { maxVerticalSubstitutions: 17 }))).toStrictEqual([
      ...Array.from({ length: 10 }, (_, index) => [0x1_00 + index, 0x3_00 + index]),
      [0x1_10, 0x3_10],
      [0x1_11, 0x3_11],
    ]);
    expect(firstRead(trueType(gsub, { maxVerticalSubstitutions: 16 }))).toThrow(ResourceLimitError);
    expect(firstRead(trueType(gsub, { maxVerticalSubstitutions: 16 }))).toThrow(expect.objectContaining({ reason: 'max-vertical-substitutions' }));
  });

  it('refuses a limit that is not a positive integer when the font is parsed', () => {
    for (const options of [{ maxVerticalLookups: 0 }, { maxCoverageRecords: 1.5 }, { maxVerticalSubstitutions: -1 }]) {
      expect(() => trueType(undefined, options)).toThrow(InvalidArgumentError);
    }
  });
});

// The Set additions one call makes when its language system names `records` FeatureRecords that all point at one Feature table of 16 lookups, the layout read beforehand.
const additionsForSharedFeature = (records: number): number => {
  const lookups = Array.from({ length: 16 }, (_, index) => lookup([0x1_00 + index, 0x2_00 + index]));
  const font = trueType({
    scripts: [
      { tag: 'DFLT', defaultLangSys: { features: [] } },
      { tag: 'kana', defaultLangSys: { features: Array.from({ length: records }, (_, index) => index) } },
    ],
    features: Array.from({ length: records }, (_, index) =>
      index === 0 ? { tag: 'vert', lookups: lookups.map((_, lookup) => lookup) } : { tag: 'vert', lookups: [], shares: 0 },
    ),
    lookups,
  });
  expect(font.verticalAlternate(0x1_00)).toBe(0x2_00);
  const additions = vi.spyOn(Set.prototype, 'add');
  try {
    expect(font.verticalAlternate(0x1_00, { script: 'kana' })).toBe(0x2_00);
    return additions.mock.calls.length;
  } finally {
    additions.mockRestore();
  }
};

describe('verticalAlternate work', () => {
  it('adds the lookups of a Feature table once, however many of the records a language system names point at it', () => {
    expect(additionsForSharedFeature(500)).toBe(additionsForSharedFeature(1));
  });
});

describe('properties', () => {
  // Rules over glyphs 0 to 7: lookups of subtables that each map some glyphs, in either format, optionally wrapped in extensions, and a feature that names some lookups in any order and repeats.
  const subtable = fc.uniqueArray(fc.integer({ min: 0, max: 7 }), { minLength: 1, maxLength: 6 }).chain(glyphs =>
    fc.record({
      glyphs: fc.constant(glyphs.toSorted((left, right) => left - right)),
      substitutes: fc.array(fc.integer({ min: 0, max: 7 }), { minLength: glyphs.length, maxLength: glyphs.length }),
      // At least -glyphs[0], so that no glyph moves below 0, which would wrap it past the last glyph.
      delta: fc.integer({ min: -Math.min(...glyphs), max: 8 }),
    }),
  );
  const rules = fc.record({
    lookups: fc.array(fc.record({ subtables: fc.array(subtable, { minLength: 1, maxLength: 3 }), extension: fc.boolean(), format2: fc.boolean() }), {
      minLength: 1,
      maxLength: 5,
    }),
    order: fc.array(fc.nat(), { minLength: 1, maxLength: 8 }),
  });

  it('agrees with composing the lookups by hand in LookupList order, the first covering subtable deciding', async () => {
    await fc.assert(
      fc.property(rules, ({ lookups, order }) => {
        const named = order.map(index => index % lookups.length);
        const gsub = layout(
          [{ tag: 'vert', lookups: named }],
          lookups.map(({ subtables, extension, format2 }) => ({
            extension,
            subtables: subtables.map(({ glyphs, substitutes, delta }): SyntheticSubtable =>
              format2
                ? { format: 2, coverage: { format: 1, glyphs }, substitutes }
                : { format: 1, coverage: { format: 2, ranges: glyphs.map(glyph => [glyph, glyph] as const) }, delta },
            ),
          })),
        );
        const maps = lookups.map(({ subtables, format2 }) => {
          const map = new Map<number, number>();
          for (const { glyphs, substitutes, delta } of subtables) {
            for (const [index, glyph] of glyphs.entries()) {
              if (!map.has(glyph)) {
                map.set(glyph, format2 ? (substitutes[index] ?? 0) : glyph + delta);
              }
            }
          }
          return map;
        });
        const applied = [...new Set(named)].toSorted((left, right) => left - right);
        const font = trueType(gsub);
        for (let glyph = 0; glyph < 8; glyph++) {
          const expected = applied.reduce((current, index) => maps[index]?.get(current) ?? current, glyph);
          expect(font.verticalAlternate(glyph)).toBe(expected);
        }
      }),
    );
  });
});
