// Writes packages/core/src/font/lineBreak/graphemeBreakProperties.ts, the character properties the extended grapheme cluster boundary rules of UAX #29 read, and packages/core/src/font/lineBreak/graphemeBreakTestCases.ts, the conformance test cases, from the Unicode Character Database.
// Run with: node scripts/generateGraphemeBreak.ts <directory holding the four files below>

import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

const VERSION = '18.0.0';
const COPYRIGHT = '© 2026 Unicode®, Inc.';
const SOURCES = {
  graphemeBreak: {
    file: 'GraphemeBreakProperty.txt',
    url: 'https://www.unicode.org/Public/18.0.0/ucd/auxiliary/GraphemeBreakProperty.txt',
    sha256: '0839dcb79e4ac639ecd538b1abf7c9d22e3f9dd265b7e182d33627aa4d75b45a',
  },
  coreProperties: {
    file: 'DerivedCoreProperties.txt',
    url: 'https://www.unicode.org/Public/18.0.0/ucd/DerivedCoreProperties.txt',
    sha256: '09c928886a178fcafd93c29e4bd59073a058e5a100b716d425cb563ab50f68c9',
  },
  emoji: {
    file: 'emoji-data.txt',
    url: 'https://www.unicode.org/Public/18.0.0/ucd/emoji/emoji-data.txt',
    sha256: '80d00f8e616a0ef27fd6b8de3b758c06383b5d917e2977709578e68baf733bf1',
  },
  test: {
    file: 'GraphemeBreakTest.txt',
    url: 'https://www.unicode.org/Public/18.0.0/ucd/auxiliary/GraphemeBreakTest.txt',
    sha256: 'b0cf047ee94485bbdc846de2b902f5f8a815f6b674f9d04223cddadd91c9df31',
  },
} as const;
const DIRECTORY = path.join(import.meta.dirname, '../packages/core/src/font/lineBreak');

// The short alias of each Grapheme_Cluster_Break value (PropertyValueAliases.txt, `gcb`).
const GCB_ALIASES: ReadonlyMap<string, string> = new Map([
  ['Control', 'CN'],
  ['CR', 'CR'],
  ['Extend', 'EX'],
  ['L', 'L'],
  ['LF', 'LF'],
  ['LV', 'LV'],
  ['LVT', 'LVT'],
  ['Prepend', 'PP'],
  ['Regional_Indicator', 'RI'],
  ['SpacingMark', 'SM'],
  ['T', 'T'],
  ['V', 'V'],
  ['ZWJ', 'ZWJ'],
]);
const INCB_VALUES: ReadonlySet<string> = new Set(['Linker', 'Consonant', 'Extend']);

type Source = (typeof SOURCES)[keyof typeof SOURCES];

const sha256 = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');

const hex = (codePoint: number): string => codePoint.toString(16).toUpperCase();

const read = async (directory: string, source: Source): Promise<string> => {
  const bytes = await readFile(path.join(directory, source.file));
  if (sha256(bytes) !== source.sha256) {
    throw new Error(`${source.file} does not have the sha256 of the file at ${source.url}`);
  }
  const text = bytes.toString('utf8');
  if (!text.includes(`# ${COPYRIGHT}`)) {
    throw new Error(`the copyright line of ${source.file} has changed`);
  }
  return text;
};

interface Range {
  first: number;
  last: number;
  fields: Array<string>;
}

// Each data line of a property file is `XXXX ; Value # comment` or `XXXX..XXXX ; Value # comment`, and of DerivedCoreProperties.txt's enumerated InCB property `XXXX ; InCB; Value # comment` (UAX #44, 4.2).
const dataLines = (text: string): Array<Range> =>
  text
    .split('\n')
    .filter(line => line.trim() !== '' && !line.startsWith('#'))
    .map(line => {
      const match = /^([0-9A-F]{4,6})(?:\.\.([0-9A-F]{4,6}))?\s*;\s*([A-Za-z0-9_]+(?:\s*;\s*[A-Za-z0-9_]+)*)\s*(?:#|$)/u.exec(line);
      if (match === null) {
        throw new Error(`unexpected line: ${line}`);
      }
      const [, first = '', last = first, fields = ''] = match;
      return { first: Number.parseInt(first, 16), last: Number.parseInt(last, 16), fields: fields.split(';').map(field => field.trim()) };
    });

// One value per code point of the whole code space, from the ranges given, and '' for the code points they do not list.
const perCodePoint = (ranges: ReadonlyArray<{ first: number; last: number; value: string }>): Array<string> => {
  const values = Array.from({ length: 0x11_00_00 }, () => '');
  for (const { first, last, value } of ranges) {
    for (let codePoint = first; codePoint <= last; codePoint++) {
      values[codePoint] = value;
    }
  }
  return values;
};

// Adjacent code points of one value joined into `FIRST;LAST;VALUE` lines, leaving out the code points whose value is `omitted`.
const joined = (values: ReadonlyArray<string>, omitted: string): Array<string> => {
  const lines: Array<string> = [];
  let first = 0;
  for (let codePoint = 1; codePoint <= values.length; codePoint++) {
    if (codePoint === values.length || values[codePoint] !== values[first]) {
      const value = values[first] ?? omitted;
      if (value !== omitted) {
        lines.push(`${hex(first)};${hex(codePoint - 1)};${value}`);
      }
      first = codePoint;
    }
  }
  return lines;
};

// GraphemeBreakTest.txt lines are `÷ XXXX × XXXX ÷ ... ÷ # comment`: every line starts with ÷ (GB1) and ends with ÷ (GB2), which are dropped, as are the spaces and comments.
const testCases = (text: string): Array<string> =>
  text
    .split('\n')
    .filter(line => line.trim() !== '' && !line.startsWith('#'))
    .map(line => {
      const match = /^÷ ((?:[0-9A-F]{4,6} [×÷] )*[0-9A-F]{4,6}) ÷\s*#/u.exec(line);
      if (match?.[1] === undefined) {
        throw new Error(`unexpected test line: ${line}`);
      }
      return match[1].replaceAll(' ', '');
    });

const header = (sources: ReadonlyArray<Source>, kept: string): Array<string> => [
  '// Generated by scripts/generateGraphemeBreak.ts from the Unicode Character Database: do not edit.',
  ...sources.map(source => `// Source: ${source.url} (Unicode ${VERSION}, sha256 ${source.sha256}).`),
  `// ${kept}`,
  `// ${COPYRIGHT}`,
  '// Distributed under the Unicode License v3, whose text is in THIRD-PARTY-NOTICES.md at the root of this package.',
  '',
];

const main = async (): Promise<void> => {
  const [directory] = process.argv.slice(2);
  if (directory === undefined) {
    throw new Error('usage: node scripts/generateGraphemeBreak.ts <input directory>');
  }
  const [graphemeBreak, coreProperties, emoji, test] = await Promise.all([
    read(directory, SOURCES.graphemeBreak),
    read(directory, SOURCES.coreProperties),
    read(directory, SOURCES.emoji),
    read(directory, SOURCES.test),
  ]);
  const breaks = perCodePoint(
    dataLines(graphemeBreak).map(({ first, last, fields: [value = ''] }) => {
      const alias = GCB_ALIASES.get(value);
      if (alias === undefined) {
        throw new Error(`unknown Grapheme_Cluster_Break value ${value}`);
      }
      return { first, last, value: alias };
    }),
  );
  const conjuncts = perCodePoint(
    dataLines(coreProperties)
      .filter(({ fields: [property] }) => property === 'InCB')
      .map(({ first, last, fields: [, value = ''] }) => {
        if (!INCB_VALUES.has(value)) {
          throw new Error(`unknown Indic_Conjunct_Break value ${value}`);
        }
        return { first, last, value };
      }),
  );
  const pictographic = perCodePoint(
    dataLines(emoji)
      .filter(({ fields: [property] }) => property === 'Extended_Pictographic')
      .map(({ first, last }) => ({ first, last, value: 'ExtPict' })),
  );
  const classes = joined(
    breaks.map((value, codePoint) =>
      [value === '' ? 'XX' : value, conjuncts[codePoint] ?? '', pictographic[codePoint] ?? ''].filter(part => part !== '').join('_'),
    ),
    'XX',
  );
  const properties = [
    ...header(
      [SOURCES.graphemeBreak, SOURCES.coreProperties, SOURCES.emoji],
      'Kept: the Grapheme_Cluster_Break value of each code point, its Indic_Conjunct_Break value other than None, and whether it is Extended_Pictographic. Comments are removed and adjacent ranges of one value joined.',
    ),
    '/** The grapheme break class of each code point other than Other with no other property (UAX #29, 3.1), in increasing order: one `FIRST;LAST;CLASS` line per range, code points in hexadecimal. The class is the short alias of the Grapheme_Cluster_Break value (PropertyValueAliases.txt: CN Control, EX Extend, PP Prepend, RI Regional_Indicator, SM SpacingMark, XX Other), followed by `_Linker`, `_Consonant` or `_Extend` for the Indic_Conjunct_Break value and by `_ExtPict` for Extended_Pictographic. */',
    `export const GRAPHEME_BREAK_CLASSES = \`${classes.join('\n')}\`;`,
    '',
  ].join('\n');
  const cases = testCases(test);
  const fixture = [
    ...header([SOURCES.test], 'Kept: each test line with its comment, its leading ÷ (GB1), its trailing ÷ (GB2) and its spaces removed.'),
    '/** The Grapheme_Cluster_Break conformance test cases, one per line: code points in hexadecimal, joined by `÷` where the extended grapheme cluster rules give a boundary and `×` where they do not. */',
    `export const GRAPHEME_BREAK_TEST_CASES = \`${cases.join('\n')}\`;`,
    '',
  ].join('\n');
  await writeFile(path.join(DIRECTORY, 'graphemeBreakProperties.ts'), properties);
  await writeFile(path.join(DIRECTORY, 'graphemeBreakTestCases.ts'), fixture);
  console.log(`wrote ${String(classes.length)} class ranges (${String(Buffer.byteLength(properties))} bytes) and ${String(cases.length)} test cases`);
};

await main();
