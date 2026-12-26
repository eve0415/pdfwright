// Writes packages/core/src/font/lineBreak/graphemeBreakProperties.ts, the character properties the extended grapheme cluster boundary rules of UAX #29 read, and packages/core/src/font/lineBreak/graphemeBreakTestCases.ts, the conformance test cases, from the Unicode Character Database.
// Run with: node scripts/generateGraphemeBreak.ts <directory holding the four files it reads, which scripts/unicodeData.ts pins>

import { writeFile } from 'node:fs/promises';
import path from 'node:path';

import { SOURCES, dataLines, header, inputDirectory, joined, perCodePoint, readSource, testCases } from './unicodeData.ts';

const SCRIPT = path.basename(import.meta.filename);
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

const graphemeBreakAlias = (value: string): string => {
  const alias = GCB_ALIASES.get(value);
  if (alias === undefined) {
    throw new Error(`unknown Grapheme_Cluster_Break value ${value}`);
  }
  return alias;
};

const conjunctValue = (value: string): string => {
  if (!INCB_VALUES.has(value)) {
    throw new Error(`unknown Indic_Conjunct_Break value ${value}`);
  }
  return value;
};

const main = async (): Promise<void> => {
  const directory = inputDirectory(SCRIPT);
  const [graphemeBreak, coreProperties, emoji, test] = await Promise.all([
    readSource(directory, SOURCES.graphemeBreak),
    readSource(directory, SOURCES.coreProperties),
    readSource(directory, SOURCES.emoji),
    readSource(directory, SOURCES.graphemeBreakTest),
  ]);
  const breaks = perCodePoint(dataLines(graphemeBreak), ([value = '']) => graphemeBreakAlias(value), '');
  const conjuncts = perCodePoint(dataLines(coreProperties), ([property, value = '']) => (property === 'InCB' ? conjunctValue(value) : undefined), '');
  const pictographic = perCodePoint(dataLines(emoji), ([property]) => (property === 'Extended_Pictographic' ? 'ExtPict' : undefined), '');
  const classes = joined(
    breaks.map((value, codePoint) =>
      [value === '' ? 'XX' : value, conjuncts[codePoint] ?? '', pictographic[codePoint] ?? ''].filter(part => part !== '').join('_'),
    ),
    'XX',
  );
  const properties = [
    ...header(
      SCRIPT,
      [SOURCES.graphemeBreak, SOURCES.coreProperties, SOURCES.emoji],
      'Kept: the Grapheme_Cluster_Break value of each code point, its Indic_Conjunct_Break value other than None, and whether it is Extended_Pictographic. Comments are removed and adjacent ranges of one value joined.',
    ),
    '/** The grapheme break class of each code point other than Other with no other property (UAX #29, 3.1), in increasing order: one `FIRST;LAST;CLASS` line per range, code points in hexadecimal. The class is the short alias of the Grapheme_Cluster_Break value (PropertyValueAliases.txt: CN Control, EX Extend, PP Prepend, RI Regional_Indicator, SM SpacingMark, XX Other), followed by `_Linker`, `_Consonant` or `_Extend` for the Indic_Conjunct_Break value and by `_ExtPict` for Extended_Pictographic. */',
    `export const GRAPHEME_BREAK_CLASSES = \`${classes.join('\n')}\`;`,
    '',
  ].join('\n');
  // Every line starts with ÷ (GB1) and ends with ÷ (GB2).
  const cases = testCases(test, '÷');
  const fixture = [
    ...header(SCRIPT, [SOURCES.graphemeBreakTest], 'Kept: each test line with its comment, its leading ÷ (GB1), its trailing ÷ (GB2) and its spaces removed.'),
    '/** The Grapheme_Cluster_Break conformance test cases, one per line: code points in hexadecimal, joined by `÷` where the extended grapheme cluster rules give a boundary and `×` where they do not. */',
    `export const GRAPHEME_BREAK_TEST_CASES = \`${cases.join('\n')}\`;`,
    '',
  ].join('\n');
  await writeFile(path.join(DIRECTORY, 'graphemeBreakProperties.ts'), properties);
  await writeFile(path.join(DIRECTORY, 'graphemeBreakTestCases.ts'), fixture);
  console.log(`wrote ${String(classes.length)} class ranges (${String(Buffer.byteLength(properties))} bytes) and ${String(cases.length)} test cases`);
};

await main();
