// Writes packages/core/src/inspect/text/eastAsianWidth.ts from the Unicode Character Database file EastAsianWidth.txt.
// Run with: node scripts/generateEastAsianWidth.ts <directory holding EastAsianWidth.txt, which scripts/unicodeData.ts pins>

import { writeFile } from 'node:fs/promises';
import path from 'node:path';

import { SOURCES, dataLines, header, inputDirectory, joinedRanges, readSource } from './unicodeData.ts';

const SCRIPT = path.basename(import.meta.filename);
const OUTPUT = path.join(import.meta.dirname, '../packages/core/src/inspect/text/eastAsianWidth.ts');

const main = async (): Promise<void> => {
  const text = await readSource(inputDirectory(SCRIPT), SOURCES.eastAsianWidth);
  // The one field is the East_Asian_Width value, A, F, H, N, Na or W.
  const lines = joinedRanges(dataLines(text), ([value]) => value === 'F' || value === 'W');
  const output = [
    ...header(SCRIPT, [SOURCES.eastAsianWidth], 'Kept: only its F and W ranges, adjacent ones joined; code points it does not list have the default N.'),
    '/** The code points the file lists with East_Asian_Width F (fullwidth) or W (wide) (UAX #11): one `FIRST;LAST` line per range, in hexadecimal. */',
    `export const FULL_WIDTH_OR_WIDE = \`${lines.join('\n')}\`;`,
    '',
  ].join('\n');
  await writeFile(OUTPUT, output);
  console.log(`wrote ${String(lines.length)} ranges to ${OUTPUT}`);
};

await main();
