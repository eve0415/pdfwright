// Writes packages/core/src/font/embed/unicodeScripts.ts from the Unicode Character Database file Scripts.txt.
// Run with: node scripts/generateUnicodeScripts.ts <directory holding Scripts.txt from its URL in scripts/unicodeData.ts>

import { writeFile } from 'node:fs/promises';
import path from 'node:path';

import { UCD, dataLines, header, hex, inputDirectory, joined, readUcd, sourceLine } from './unicodeData.ts';

const SCRIPT = 'generateUnicodeScripts.ts';
const OUTPUT = path.join(import.meta.dirname, '../packages/core/src/font/embed/unicodeScripts.ts');

// The Script values kept: Common and Inherited, which take the script of the text around them, and the scripts whose OpenType script tags vertical text selects.
const KEPT = new Set(['Common', 'Inherited', 'Latin', 'Greek', 'Cyrillic', 'Han', 'Hiragana', 'Katakana', 'Hangul', 'Bopomofo']);

// Lines of the kept values, sorted by code point, adjacent ranges of one value joined.
const ranges = (text: string): Array<string> =>
  joined(dataLines(text).flatMap(({ first, last, fields: [value = ''] }) => (KEPT.has(value) ? [{ first, last, value }] : []))).map(
    ({ first, last, value }) => `${hex(first)};${hex(last)};${value}`,
  );

const main = async (): Promise<void> => {
  const lines = ranges(await readUcd(inputDirectory(SCRIPT), UCD.scripts));
  const output = [
    ...header(SCRIPT, [
      sourceLine(UCD.scripts, ', with only the lines of the Script values below kept, their comments removed, and adjacent ranges of one value joined'),
    ]),
    `/** The code points whose Unicode Script (UAX #24) is ${[...KEPT].join(', ')}, in increasing order: one \`FIRST;LAST;VALUE\` line per range, code points in hexadecimal. */`,
    `export const SCRIPT_RANGES = \`${lines.join('\n')}\`;`,
    '',
  ].join('\n');
  await writeFile(OUTPUT, output);
  console.log(`wrote ${String(lines.length)} ranges to ${OUTPUT}`);
};

await main();
