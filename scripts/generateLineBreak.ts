// Writes packages/core/src/font/lineBreak/lineBreakProperties.ts, the character properties the Unicode Line Breaking Algorithm (UAX #14) reads, and packages/core/src/font/lineBreak/lineBreakTestCases.ts, the conformance test cases, from the Unicode Character Database.
// Run with: node scripts/generateLineBreak.ts <directory holding the five files it reads, which scripts/unicodeData.ts pins>

import { writeFile } from 'node:fs/promises';
import path from 'node:path';

import { SOURCES, dataLines, header, inputDirectory, joined, perCodePoint, readSource, testCases } from './unicodeData.ts';

const SCRIPT = path.basename(import.meta.filename);
const DIRECTORY = path.join(import.meta.dirname, '../packages/core/src/font/lineBreak');

// The Line_Break class of every code point, with the resolutions UAX #14 LB1 gives in the absence of other criteria applied: AI, SG and XX are AL, and SA is CM for General_Category Mn or Mc and AL otherwise. CJ stays, since the strictness level resolves it. QU is split by General_Category into QU_Pi, QU_Pf and QU, which LB15a, LB15b and LB19 tell apart.
const lineBreakClasses = (lineBreak: string, categories: ReadonlyArray<string>): Array<string> => {
  const classes = perCodePoint(dataLines(lineBreak), ([value]) => value, 'XX');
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

const main = async (): Promise<void> => {
  const directory = inputDirectory(SCRIPT);
  const [lineBreak, eastAsianWidth, generalCategory, emoji, test] = await Promise.all([
    readSource(directory, SOURCES.lineBreak),
    readSource(directory, SOURCES.eastAsianWidth),
    readSource(directory, SOURCES.generalCategory),
    readSource(directory, SOURCES.emoji),
    readSource(directory, SOURCES.lineBreakTest),
  ]);
  const categories = perCodePoint(dataLines(generalCategory), ([value]) => value, 'Cn');
  const classes = joined(lineBreakClasses(lineBreak, categories), 'AL');
  const widths = joined(
    perCodePoint(dataLines(eastAsianWidth), ([value]) => (value === 'A' || value === 'F' || value === 'W' || value === 'H' ? value : undefined), ''),
    '',
  );
  const pictographic = perCodePoint(dataLines(emoji), ([property]) => (property === 'Extended_Pictographic' ? property : undefined), '');
  const unassignedPictographic = joined(
    pictographic.map((value, codePoint) => (value !== '' && categories[codePoint] === 'Cn' ? '-' : '')),
    '',
  ).map(line => line.replace(/;-$/u, ''));
  const properties = [
    ...header(
      SCRIPT,
      [SOURCES.lineBreak, SOURCES.eastAsianWidth, SOURCES.generalCategory, SOURCES.emoji],
      'Kept: the Line_Break class of each code point with the resolutions of UAX #14 LB1 applied and QU split by General_Category; the East_Asian_Width values A, F, W and H; and the code points that are Extended_Pictographic and General_Category Cn. Comments are removed and adjacent ranges of one value joined.',
    ),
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
  // Every line starts with × (LB2) and ends with ÷ (LB3).
  const cases = testCases(test, '×');
  const fixture = [
    ...header(SCRIPT, [SOURCES.lineBreakTest], 'Kept: each test line with its comment, its leading × (LB2), its trailing ÷ (LB3) and its spaces removed.'),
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
