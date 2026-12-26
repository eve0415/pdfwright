// Writes packages/core/src/font/lineBreak/graphemeBreakProperties.ts, the character properties the extended grapheme cluster boundary rules of UAX #29 read, and packages/core/src/font/lineBreak/graphemeBreakTestCases.ts, the conformance test cases, from the Unicode Character Database.
// Run with: node scripts/generateGraphemeBreak.ts <directory holding GraphemeBreakProperty.txt, DerivedCoreProperties.txt, emoji-data.txt and GraphemeBreakTest.txt from their URLs in scripts/unicodeData.ts>

import { writeFile } from 'node:fs/promises';
import path from 'node:path';

import { UCD, dataLines, header, hex, inputDirectory, perCodePoint, readUcd, runs, sourceLine } from './unicodeData.ts';

const SCRIPT = 'generateGraphemeBreak.ts';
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

const main = async (): Promise<void> => {
  const directory = inputDirectory(SCRIPT);
  const [graphemeBreak, coreProperties, emoji, test] = await Promise.all([
    readUcd(directory, UCD.graphemeBreakProperty),
    readUcd(directory, UCD.derivedCoreProperties),
    readUcd(directory, UCD.emojiData),
    readUcd(directory, UCD.graphemeBreakTest),
  ]);
  const breaks = perCodePoint(
    dataLines(graphemeBreak).map(({ first, last, fields: [value = ''] }) => {
      const alias = GCB_ALIASES.get(value);
      if (alias === undefined) {
        throw new Error(`unknown Grapheme_Cluster_Break value ${value}`);
      }
      return { first, last, value: alias };
    }),
    '',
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
    '',
  );
  const pictographic = perCodePoint(
    dataLines(emoji)
      .filter(({ fields: [property] }) => property === 'Extended_Pictographic')
      .map(({ first, last }) => ({ first, last, value: 'ExtPict' })),
    '',
  );
  const classes = runs(
    breaks.map((value, codePoint) =>
      [value === '' ? 'XX' : value, conjuncts[codePoint] ?? '', pictographic[codePoint] ?? ''].filter(part => part !== '').join('_'),
    ),
    'XX',
  ).map(({ first, last, value }) => `${hex(first)};${hex(last)};${value}`);
  const properties = [
    ...header(SCRIPT, [
      sourceLine(UCD.graphemeBreakProperty),
      sourceLine(UCD.derivedCoreProperties),
      sourceLine(UCD.emojiData),
      '// Kept: the Grapheme_Cluster_Break value of each code point, its Indic_Conjunct_Break value other than None, and whether it is Extended_Pictographic. Comments are removed and adjacent ranges of one value joined.',
    ]),
    '/** The grapheme break class of each code point other than Other with no other property (UAX #29, 3.1), in increasing order: one `FIRST;LAST;CLASS` line per range, code points in hexadecimal. The class is the short alias of the Grapheme_Cluster_Break value (PropertyValueAliases.txt: CN Control, EX Extend, PP Prepend, RI Regional_Indicator, SM SpacingMark, XX Other), followed by `_Linker`, `_Consonant` or `_Extend` for the Indic_Conjunct_Break value and by `_ExtPict` for Extended_Pictographic. */',
    `export const GRAPHEME_BREAK_CLASSES = \`${classes.join('\n')}\`;`,
    '',
  ].join('\n');
  const cases = testCases(test);
  const fixture = [
    ...header(SCRIPT, [
      sourceLine(UCD.graphemeBreakTest),
      '// Kept: each test line with its comment, its leading ÷ (GB1), its trailing ÷ (GB2) and its spaces removed.',
    ]),
    '/** The Grapheme_Cluster_Break conformance test cases, one per line: code points in hexadecimal, joined by `÷` where the extended grapheme cluster rules give a boundary and `×` where they do not. */',
    `export const GRAPHEME_BREAK_TEST_CASES = \`${cases.join('\n')}\`;`,
    '',
  ].join('\n');
  await writeFile(path.join(DIRECTORY, 'graphemeBreakProperties.ts'), properties);
  await writeFile(path.join(DIRECTORY, 'graphemeBreakTestCases.ts'), fixture);
  console.log(`wrote ${String(classes.length)} class ranges (${String(Buffer.byteLength(properties))} bytes) and ${String(cases.length)} test cases`);
};

await main();
