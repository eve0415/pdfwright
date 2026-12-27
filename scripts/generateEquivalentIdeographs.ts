// Writes packages/core/src/inspect/text/equivalentIdeographs.ts from the Unicode Character Database file EquivalentUnifiedIdeograph.txt.
// Run with: node scripts/generateEquivalentIdeographs.ts <directory holding EquivalentUnifiedIdeograph.txt, which scripts/unicodeData.ts pins>

import { writeFile } from 'node:fs/promises';
import path from 'node:path';

import { SOURCES, dataLines, header, inputDirectory, paddedHex, readSource } from './unicodeData.ts';

const SCRIPT = path.basename(import.meta.filename);
const OUTPUT = path.join(import.meta.dirname, '../packages/core/src/inspect/text/equivalentIdeographs.ts');

const main = async (): Promise<void> => {
  const text = await readSource(inputDirectory(SCRIPT), SOURCES.equivalentIdeograph);
  // The one field is the equivalent unified ideograph of the code point or of each code point of the range.
  const lines = dataLines(text).flatMap(({ first, last, fields: [target = ''] }) =>
    Array.from({ length: last - first + 1 }, (_, offset) => `${paddedHex(first + offset)};${target}`),
  );
  const output = [
    ...header(SCRIPT, [SOURCES.equivalentIdeograph], 'Kept: every mapping, with the comment lines removed and each range written out one code point per line.'),
    '/** The Equivalent_Unified_Ideograph property: one `XXXX;YYYY` line per CJK radical or stroke with its equivalent unified ideograph, both in hexadecimal. */',
    `export const EQUIVALENT_UNIFIED_IDEOGRAPHS = \`${lines.join('\n')}\`;`,
    '',
  ].join('\n');
  await writeFile(OUTPUT, output);
  console.log(`wrote ${String(lines.length)} code points to ${OUTPUT}`);
};

await main();
