// Writes packages/core/src/font/lineBreak/lineBreakProperties.ts, the character properties the Unicode Line Breaking Algorithm (UAX #14) reads, and packages/core/src/font/lineBreak/lineBreakTestCases.ts, the conformance test cases, from the Unicode Character Database.
// Run with: node scripts/generateLineBreak.ts <directory holding the five files below>

import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

const VERSION = '18.0.0';
const COPYRIGHT = '© 2026 Unicode®, Inc.';
const SOURCES = {
  lineBreak: {
    file: 'LineBreak.txt',
    url: 'https://www.unicode.org/Public/18.0.0/ucd/LineBreak.txt',
    sha256: 'ae8cf1970c73f3f1a12d77852df96c4b2b1723ca8b388e36bb5739250c6849de',
  },
  eastAsianWidth: {
    file: 'EastAsianWidth.txt',
    url: 'https://www.unicode.org/Public/18.0.0/ucd/EastAsianWidth.txt',
    sha256: 'a0cf29eacd00cfcaec4381c6b7c281685f18dbb4e7ff82b4076ccb342ca839aa',
  },
  generalCategory: {
    file: 'DerivedGeneralCategory.txt',
    url: 'https://www.unicode.org/Public/18.0.0/ucd/extracted/DerivedGeneralCategory.txt',
    sha256: 'd6b151d2d40ee9b1876d26f417980f45ffae47b6055ccf7203cb31f07a030f94',
  },
  emoji: {
    file: 'emoji-data.txt',
    url: 'https://www.unicode.org/Public/18.0.0/ucd/emoji/emoji-data.txt',
    sha256: '80d00f8e616a0ef27fd6b8de3b758c06383b5d917e2977709578e68baf733bf1',
  },
  test: {
    file: 'LineBreakTest.txt',
    url: 'https://www.unicode.org/Public/18.0.0/ucd/auxiliary/LineBreakTest.txt',
    sha256: 'fd9ff9eca411080085b41471bba79ae19d9db2e16924f9770b8509f1affd3f95',
  },
} as const;
const DIRECTORY = path.join(import.meta.dirname, '../packages/core/src/font/lineBreak');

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
  value: string;
}

// Each data line of a property file is `XXXX ; Value # comment` or `XXXX..XXXX ; Value # comment` (UAX #44, 4.2).
const dataLines = (text: string): Array<Range> =>
  text
    .split('\n')
    .filter(line => line.trim() !== '' && !line.startsWith('#'))
    .map(line => {
      const match = /^([0-9A-F]{4,6})(?:\.\.([0-9A-F]{4,6}))?\s*;\s*([A-Za-z0-9_]+)\s*(?:#|$)/u.exec(line);
      if (match === null) {
        throw new Error(`unexpected line: ${line}`);
      }
      const [, first = '', last = first, value = ''] = match;
      return { first: Number.parseInt(first, 16), last: Number.parseInt(last, 16), value };
    });

// One value per code point of the whole code space, from the ranges a file lists, and `fallback` for the code points it does not list.
const perCodePoint = (ranges: ReadonlyArray<Range>, fallback: string): Array<string> => {
  const values = Array.from({ length: 0x11_00_00 }, () => fallback);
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

// The Line_Break class of every code point, with the resolutions UAX #14 LB1 gives in the absence of other criteria applied: AI, SG and XX are AL, and SA is CM for General_Category Mn or Mc and AL otherwise. CJ stays, since the strictness level resolves it. QU is split by General_Category into QU_Pi, QU_Pf and QU, which LB15a, LB15b and LB19 tell apart.
const lineBreakClasses = (lineBreak: string, categories: ReadonlyArray<string>): Array<string> => {
  const classes = perCodePoint(dataLines(lineBreak), 'XX');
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

const header = (sources: ReadonlyArray<Source>, kept: string): Array<string> => [
  '// Generated by scripts/generateLineBreak.ts from the Unicode Character Database: do not edit.',
  ...sources.map(source => `// Source: ${source.url} (Unicode ${VERSION}, sha256 ${source.sha256}).`),
  `// ${kept}`,
  `// ${COPYRIGHT}`,
  '// Distributed under the Unicode License v3, whose text is in THIRD-PARTY-NOTICES.md at the root of this package.',
  '',
];

const main = async (): Promise<void> => {
  const [directory] = process.argv.slice(2);
  if (directory === undefined) {
    throw new Error('usage: node scripts/generateLineBreak.ts <input directory>');
  }
  const [lineBreak, eastAsianWidth, generalCategory, emoji, test] = await Promise.all([
    read(directory, SOURCES.lineBreak),
    read(directory, SOURCES.eastAsianWidth),
    read(directory, SOURCES.generalCategory),
    read(directory, SOURCES.emoji),
    read(directory, SOURCES.test),
  ]);
  const categories = perCodePoint(dataLines(generalCategory), 'Cn');
  const classes = joined(lineBreakClasses(lineBreak, categories), 'AL');
  const widths = joined(
    perCodePoint(dataLines(eastAsianWidth), 'N').map(value => (value === 'A' || value === 'F' || value === 'W' || value === 'H' ? value : '')),
    '',
  );
  const pictographic = perCodePoint(
    dataLines(emoji).filter(range => range.value === 'Extended_Pictographic'),
    '',
  );
  const unassignedPictographic = joined(
    pictographic.map((value, codePoint) => (value !== '' && categories[codePoint] === 'Cn' ? '-' : '')),
    '',
  ).map(line => line.replace(/;-$/u, ''));
  const properties = [
    ...header(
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
  const cases = testCases(test);
  const fixture = [
    ...header([SOURCES.test], 'Kept: each test line with its comment, its leading × (LB2), its trailing ÷ (LB3) and its spaces removed.'),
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
