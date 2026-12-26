// Writes packages/core/src/font/lineBreak/lineBreakProperties.ts, the character properties the Unicode Line Breaking Algorithm (UAX #14) reads, and packages/core/src/font/lineBreak/lineBreakTestCases.ts, the conformance test cases, from the Unicode Character Database.
// Run with: node scripts/generateLineBreak.ts <directory holding LineBreak.txt, EastAsianWidth.txt, DerivedGeneralCategory.txt, emoji-data.txt and LineBreakTest.txt from their URLs in scripts/unicodeData.ts>

import type { CodeRange, DataLine } from './unicodeData.ts';

import { writeFile } from 'node:fs/promises';
import path from 'node:path';

import { UCD, dataLines, header, hex, inputDirectory, perCodePoint, readUcd, runs, sourceLine } from './unicodeData.ts';

const SCRIPT = 'generateLineBreak.ts';
const DIRECTORY = path.join(import.meta.dirname, '../packages/core/src/font/lineBreak');

const values = (lines: ReadonlyArray<DataLine>): Array<CodeRange> => lines.map(({ first, last, fields: [value = ''] }) => ({ first, last, value }));

const hexLines = (ranges: ReadonlyArray<CodeRange>): Array<string> => ranges.map(({ first, last, value }) => `${hex(first)};${hex(last)};${value}`);

// The Line_Break class of every code point, with the resolutions UAX #14 LB1 gives in the absence of other criteria applied: AI, SG and XX are AL, and SA is CM for General_Category Mn or Mc and AL otherwise. CJ stays, since the strictness level resolves it. QU is split by General_Category into QU_Pi, QU_Pf and QU, which LB15a, LB15b and LB19 tell apart.
const lineBreakClasses = (lineBreak: string, categories: ReadonlyArray<string>): Array<string> => {
  const classes = perCodePoint(values(dataLines(lineBreak)), 'XX');
  return classes.map((value, codePoint) => {
    const category = categories[codePoint];
    switch (value) {
      case 'AI':
      case 'SG':
      case 'XX':
        return 'AL';
      case 'SA':
        return category === 'Mn' || category === 'Mc' ? 'CM' : 'AL';
      case 'QU':
        return category === 'Pi' || category === 'Pf' ? `QU_${category}` : 'QU';
      default:
        return value;
    }
  });
};

// LineBreakTest.txt lines are `× XXXX ÷ XXXX × ... ÷ # comment`: every line starts with × (LB2) and ends with ÷ (LB3), which are dropped, as are the spaces and comments.
const testCases = (text: string): Array<string> =>
  text
    .split('\n')
    .filter(line => line.trim() !== '' && !line.startsWith('#'))
    .map(line => {
      const match = /^× ((?:[0-9A-F]{4,6} [×÷] )*[0-9A-F]{4,6}) ÷\s*#/u.exec(line);
      if (match?.[1] === undefined) {
        throw new Error(`unexpected test line: ${line}`);
      }
      return match[1].replaceAll(' ', '');
    });

const main = async (): Promise<void> => {
  const directory = inputDirectory(SCRIPT);
  const [lineBreak, eastAsianWidth, generalCategory, emoji, test] = await Promise.all([
    readUcd(directory, UCD.lineBreak),
    readUcd(directory, UCD.eastAsianWidth),
    readUcd(directory, UCD.derivedGeneralCategory),
    readUcd(directory, UCD.emojiData),
    readUcd(directory, UCD.lineBreakTest),
  ]);
  const categories = perCodePoint(values(dataLines(generalCategory)), 'Cn');
  const classes = hexLines(runs(lineBreakClasses(lineBreak, categories), 'AL'));
  const widths = hexLines(
    runs(
      perCodePoint(values(dataLines(eastAsianWidth)), 'N').map(value => (value === 'A' || value === 'F' || value === 'W' || value === 'H' ? value : '')),
      '',
    ),
  );
  const pictographic = perCodePoint(
    values(dataLines(emoji)).filter(range => range.value === 'Extended_Pictographic'),
    '',
  );
  const unassignedPictographic = runs(
    pictographic.map((value, codePoint) => (value !== '' && categories[codePoint] === 'Cn' ? '-' : '')),
    '',
  ).map(({ first, last }) => `${hex(first)};${hex(last)}`);
  const properties = [
    ...header(SCRIPT, [
      sourceLine(UCD.lineBreak),
      sourceLine(UCD.eastAsianWidth),
      sourceLine(UCD.derivedGeneralCategory),
      sourceLine(UCD.emojiData),
      '// Kept: the Line_Break class of each code point with the resolutions of UAX #14 LB1 applied and QU split by General_Category; the East_Asian_Width values A, F, W and H; and the code points that are Extended_Pictographic and General_Category Cn. Comments are removed and adjacent ranges of one value joined.',
    ]),
    '/** The Line_Break class of each code point other than AL (UAX #14), in increasing order: one `FIRST;LAST;CLASS` line per range, code points in hexadecimal. AI, SG and XX are given as AL, and SA as CM for General_Category Mn and Mc and as AL otherwise (LB1); QU with General_Category Pi is QU_Pi, and with Pf is QU_Pf. */',
    `export const LINE_BREAK_CLASSES = \`${classes.join('\n')}\`;`,
    '',
    '/** The code points whose East_Asian_Width (UAX #11) is A (ambiguous), F (fullwidth), W (wide) or H (halfwidth), in increasing order: one `FIRST;LAST;VALUE` line per range, code points in hexadecimal. */',
    `export const EAST_ASIAN_WIDTHS = \`${widths.join('\n')}\`;`,
    '',
    '/** The code points that are Extended_Pictographic (UTS #51) and unassigned (General_Category Cn), which UAX #14 LB30b reads, in increasing order: one `FIRST;LAST` line per range, code points in hexadecimal. */',
    `export const UNASSIGNED_PICTOGRAPHIC = \`${unassignedPictographic.join('\n')}\`;`,
    '',
  ].join('\n');
  const cases = testCases(test);
  const fixture = [
    ...header(SCRIPT, [
      sourceLine(UCD.lineBreakTest),
      '// Kept: each test line with its comment, its leading × (LB2), its trailing ÷ (LB3) and its spaces removed.',
    ]),
    '/** The Line_Break conformance test cases, one per line: code points in hexadecimal, joined by `÷` where the default algorithm allows a break and `×` where it does not. */',
    `export const LINE_BREAK_TEST_CASES = \`${cases.join('\n')}\`;`,
    '',
  ].join('\n');
  await writeFile(path.join(DIRECTORY, 'lineBreakProperties.ts'), properties);
  await writeFile(path.join(DIRECTORY, 'lineBreakTestCases.ts'), fixture);
  console.log(
    `wrote ${String(classes.length)} class ranges, ${String(widths.length)} width ranges and ${String(unassignedPictographic.length)} pictographic ranges, and ${String(cases.length)} test cases`,
  );
};

await main();
