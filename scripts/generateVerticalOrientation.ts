// Writes packages/core/src/inspect/text/verticalOrientation.ts from the Unicode Character Database file VerticalOrientation.txt.
// Run with: node scripts/generateVerticalOrientation.ts <directory holding VerticalOrientation.txt, which scripts/unicodeData.ts pins>

import { writeFile } from 'node:fs/promises';
import path from 'node:path';

import { SOURCES, dataLines, header, inputDirectory, paddedHex, readSource } from './unicodeData.ts';

const SCRIPT = path.basename(import.meta.filename);
const OUTPUT = path.join(import.meta.dirname, '../packages/core/src/inspect/text/verticalOrientation.ts');

const main = async (): Promise<void> => {
  const text = await readSource(inputDirectory(SCRIPT), SOURCES.verticalOrientation);
  // The one field is the Vertical_Orientation value, U, R, Tu or Tr. Only Tu and Tr are kept, line by line.
  const lines = dataLines(text).flatMap(({ first, last, fields: [value] }) =>
    value === 'Tu' || value === 'Tr' ? [`${paddedHex(first)};${paddedHex(last)};${value}`] : [],
  );
  const output = [
    ...header(SCRIPT, [SOURCES.verticalOrientation], 'Kept: only its Tu and Tr lines, their comments removed.'),
    '/** The code points whose Vertical_Orientation is Tu or Tr (UAX #50), which fonts draw with a vertical alternate in vertical text: one `FIRST;LAST;VALUE` line per range, code points in hexadecimal. */',
    `export const TRANSFORMED_VERTICAL_ORIENTATION = \`${lines.join('\n')}\`;`,
    '',
  ].join('\n');
  await writeFile(OUTPUT, output);
  console.log(`wrote ${String(lines.length)} ranges to ${OUTPUT}`);
};

await main();
