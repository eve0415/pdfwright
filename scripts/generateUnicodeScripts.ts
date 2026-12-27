// Writes packages/core/src/font/embed/unicodeScripts.ts from the Unicode Character Database file Scripts.txt.
// Run with: node scripts/generateUnicodeScripts.ts <directory holding Scripts.txt, which scripts/unicodeData.ts pins>

import { writeFile } from 'node:fs/promises';
import path from 'node:path';

import { SOURCES, dataLines, header, inputDirectory, joined, perCodePoint, readSource } from './unicodeData.ts';

const SCRIPT = path.basename(import.meta.filename);
const OUTPUT = path.join(import.meta.dirname, '../packages/core/src/font/embed/unicodeScripts.ts');

// The Script values kept: Common and Inherited, which take the script of the text around them, and the scripts whose OpenType script tags vertical text selects.
const KEPT = new Set(['Common', 'Inherited', 'Latin', 'Greek', 'Cyrillic', 'Han', 'Hiragana', 'Katakana', 'Hangul', 'Bopomofo']);

const main = async (): Promise<void> => {
  const text = await readSource(inputDirectory(SCRIPT), SOURCES.scripts);
  const lines = joined(
    perCodePoint(dataLines(text), ([value = '']) => (KEPT.has(value) ? value : undefined), ''),
    '',
  );
  const output = [
    ...header(SCRIPT, [SOURCES.scripts], 'Kept: only the lines of the Script values below, their comments removed, and adjacent ranges of one value joined.'),
    `/** The code points whose Unicode Script (UAX #24) is ${[...KEPT].join(', ')}, in increasing order: one \`FIRST;LAST;VALUE\` line per range, code points in hexadecimal. */`,
    `export const SCRIPT_RANGES = \`${lines.join('\n')}\`;`,
    '',
  ].join('\n');
  await writeFile(OUTPUT, output);
  console.log(`wrote ${String(lines.length)} ranges to ${OUTPUT}`);
};

await main();
