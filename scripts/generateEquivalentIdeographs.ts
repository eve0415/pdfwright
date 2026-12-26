// Writes packages/core/src/inspect/text/equivalentIdeographs.ts from the Unicode Character Database file EquivalentUnifiedIdeograph.txt.
// Run with: node scripts/generateEquivalentIdeographs.ts <directory holding EquivalentUnifiedIdeograph.txt from its URL in scripts/unicodeData.ts>

import { writeFile } from 'node:fs/promises';
import path from 'node:path';

import { UCD, dataLines, header, hex, inputDirectory, readUcd, sourceLine } from './unicodeData.ts';

const SCRIPT = 'generateEquivalentIdeographs.ts';
const OUTPUT = path.join(import.meta.dirname, '../packages/core/src/inspect/text/equivalentIdeographs.ts');

// Each data line gives a code point or range its equivalent unified ideograph, in hexadecimal.
const mappings = (text: string): Array<string> =>
  dataLines(text).flatMap(({ first, last, fields: [target = ''] }) =>
    Array.from({ length: last - first + 1 }, (_, offset) => `${hex(first + offset, 4)};${target}`),
  );

const main = async (): Promise<void> => {
  const lines = mappings(await readUcd(inputDirectory(SCRIPT), UCD.equivalentUnifiedIdeograph));
  const output = [
    ...header(SCRIPT, [sourceLine(UCD.equivalentUnifiedIdeograph, ', with its comment lines removed and its ranges written out one code point per line')]),
    '/** The Equivalent_Unified_Ideograph property: one `XXXX;YYYY` line per CJK radical or stroke with its equivalent unified ideograph, both in hexadecimal. */',
    `export const EQUIVALENT_UNIFIED_IDEOGRAPHS = \`${lines.join('\n')}\`;`,
    '',
  ].join('\n');
  await writeFile(OUTPUT, output);
  console.log(`wrote ${String(lines.length)} code points to ${OUTPUT}`);
};

await main();
