// Writes packages/core/src/inspect/text/verticalOrientation.ts from the Unicode Character Database file VerticalOrientation.txt.
// Run with: node scripts/generateVerticalOrientation.ts <directory holding VerticalOrientation.txt from its URL in scripts/unicodeData.ts>

import { writeFile } from 'node:fs/promises';
import path from 'node:path';

import { UCD, dataLines, header, hex, inputDirectory, readUcd, sourceLine } from './unicodeData.ts';

const SCRIPT = 'generateVerticalOrientation.ts';
const OUTPUT = path.join(import.meta.dirname, '../packages/core/src/inspect/text/verticalOrientation.ts');
const VALUES: ReadonlySet<string> = new Set(['U', 'R', 'Tu', 'Tr']);

// Each data line gives a code point or range its Vertical_Orientation value, U, R, Tu or Tr. Only Tu and Tr are kept.
const transformed = (text: string): Array<string> =>
  dataLines(text).flatMap(({ first, last, fields: [value = ''] }) => {
    if (!VALUES.has(value)) {
      throw new Error(`unknown Vertical_Orientation value ${value}`);
    }
    return value === 'Tu' || value === 'Tr' ? [`${hex(first, 4)};${hex(last, 4)};${value}`] : [];
  });

const main = async (): Promise<void> => {
  const lines = transformed(await readUcd(inputDirectory(SCRIPT), UCD.verticalOrientation));
  const output = [
    ...header(SCRIPT, [sourceLine(UCD.verticalOrientation, ', with only its Tu and Tr lines kept, their comments removed')]),
    '/** The code points whose Vertical_Orientation is Tu or Tr (UAX #50), which fonts draw with a vertical alternate in vertical text: one `FIRST;LAST;VALUE` line per range, code points in hexadecimal. */',
    `export const TRANSFORMED_VERTICAL_ORIENTATION = \`${lines.join('\n')}\`;`,
    '',
  ].join('\n');
  await writeFile(OUTPUT, output);
  console.log(`wrote ${String(lines.length)} ranges to ${OUTPUT}`);
};

await main();
