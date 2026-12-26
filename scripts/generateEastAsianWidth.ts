// Writes packages/core/src/inspect/text/eastAsianWidth.ts from the Unicode Character Database file EastAsianWidth.txt.
// Run with: node scripts/generateEastAsianWidth.ts <directory holding EastAsianWidth.txt from its URL in scripts/unicodeData.ts>

import { writeFile } from 'node:fs/promises';
import path from 'node:path';

import { UCD, dataLines, header, hex, inputDirectory, joined, readUcd, sourceLine } from './unicodeData.ts';

const SCRIPT = 'generateEastAsianWidth.ts';
const OUTPUT = path.join(import.meta.dirname, '../packages/core/src/inspect/text/eastAsianWidth.ts');
const VALUES: ReadonlySet<string> = new Set(['A', 'F', 'H', 'N', 'Na', 'W']);

// Each data line gives a code point or range its East_Asian_Width value, A, F, H, N, Na or W. Only F and W are kept, with adjacent ranges joined.
const wide = (text: string): Array<string> => {
  const kept = dataLines(text).flatMap(({ first, last, fields: [value = ''] }) => {
    if (!VALUES.has(value)) {
      throw new Error(`unknown East_Asian_Width value ${value}`);
    }
    return value === 'F' || value === 'W' ? [{ first, last, value: '' }] : [];
  });
  return joined(kept).map(({ first, last }) => `${hex(first, 4)};${hex(last, 4)}`);
};

const main = async (): Promise<void> => {
  const lines = wide(await readUcd(inputDirectory(SCRIPT), UCD.eastAsianWidth));
  const output = [
    ...header(SCRIPT, [
      sourceLine(
        UCD.eastAsianWidth,
        ', with only its F and W ranges kept, adjacent ones joined; code points it does not list, which it gives the default N or, unassigned in some CJK blocks, W, are not included',
      ),
    ]),
    '/** The code points the file lists with East_Asian_Width F (fullwidth) or W (wide) (UAX #11): one `FIRST;LAST` line per range, in hexadecimal. */',
    `export const FULL_WIDTH_OR_WIDE = \`${lines.join('\n')}\`;`,
    '',
  ].join('\n');
  await writeFile(OUTPUT, output);
  console.log(`wrote ${String(lines.length)} ranges to ${OUTPUT}`);
};

await main();
