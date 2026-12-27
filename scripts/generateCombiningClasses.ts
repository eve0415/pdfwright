// Writes packages/core/src/font/fontFile/combiningClasses.ts from Unicode Character Database files.
// Run with: node scripts/generateCombiningClasses.ts <directory holding UnicodeData.txt, DerivedCoreProperties.txt and DerivedAge.txt, which scripts/unicodeData.ts pins>

import type { DataLine } from './unicodeData.ts';

import { writeFile } from 'node:fs/promises';
import path from 'node:path';

import { SOURCES, dataLines, header, hex, inputDirectory, joined, paddedHex, perCodePoint, readSource } from './unicodeData.ts';

const SCRIPT = path.basename(import.meta.filename);
const OUTPUT = path.join(import.meta.dirname, '../packages/core/src/font/fontFile/combiningClasses.ts');

// NFC gives the same result for every code point assigned by Unicode 17.0 in Node 26.15.1, Bun 1.5.0, Deno 2.9.10, Chromium 161 and workerd 1.20261217.1.
// Bun implements Unicode 18.0 and the others 17.0, so cap the age at 17.0.
const NFC_MAX_AGE = 17;

// Unicode Standard Annex #44, 5.1: columns 0, 2 and 3 of UnicodeData.txt give the code point, General_Category and Canonical_Combining_Class. Each mark is a line whose field is its placement.
const markLines = (unicodeData: string): Array<DataLine> =>
  unicodeData.split(/\r?\n/u).flatMap(line => {
    if (line === '') {
      return [];
    }
    const match = /^([0-9A-F]{4,6});([^;]+);([A-Z][a-z]);([0-9]{1,3})(?:;[^;]*){11}$/u.exec(line);
    if (match === null) {
      throw new Error(`unexpected line: ${line}`);
    }
    const [, code = '', name = '', category, combiningClass] = match;
    if (category !== 'Mn' && category !== 'Mc' && category !== 'Me') {
      return [];
    }
    if (name.endsWith(', First>') || name.endsWith(', Last>')) {
      throw new Error(`unexpected mark range: ${line}`);
    }
    const point = Number.parseInt(code, 16);
    const ccc = Number(combiningClass);
    const kind = category === 'Mc' ? 1 : ccc === 8 || ccc === 220 || ccc === 230 ? ccc : 2;
    return [{ first: point, last: point, fields: [hex(kind)] }];
  });

const main = async (): Promise<void> => {
  const directory = inputDirectory(SCRIPT);
  const [unicodeData, coreProperties, age] = await Promise.all([
    readSource(directory, SOURCES.unicodeData),
    readSource(directory, SOURCES.coreProperties),
    readSource(directory, SOURCES.age),
  ]);
  const marks = joined(
    perCodePoint(markLines(unicodeData), ([kind]) => kind, ''),
    '',
  );
  const ignorables = dataLines(coreProperties)
    .filter(({ fields: [property] }) => property === 'Default_Ignorable_Code_Point')
    .map(({ first, last }) => `${paddedHex(first)};${paddedHex(last)};1`);
  // Unicode Standard Annex #44, 5.14: DerivedAge lists the first assigned version of each code point.
  const assigned = joined(
    perCodePoint(dataLines(age), ([version]) => (Number(version) <= NFC_MAX_AGE ? '1' : undefined), ''),
    '',
  );
  const output = [
    ...header(
      SCRIPT,
      [SOURCES.unicodeData, SOURCES.coreProperties, SOURCES.age],
      `Kept: the code points of General_Category Mn, Mc and Me by placement, the Default_Ignorable_Code_Point ranges and the ranges assigned by Unicode ${String(NFC_MAX_AGE)}.0.`,
    ),
    '/** Inclusive hexadecimal mark ranges by placement: spacing (1), centred (2), Kana Voicing (8), Below (DC) or Above (E6). */',
    `export const MARK_RANGES = \`${marks.join('\n')}\`;`,
    '',
    '/** Inclusive hexadecimal ranges of Default_Ignorable_Code_Point. */',
    `export const IGNORABLE_RANGES = \`${ignorables.join('\n')}\`;`,
    '',
    `/** Inclusive hexadecimal ranges of code points assigned by Unicode ${String(NFC_MAX_AGE)}.0. */`,
    `export const NFC_RANGES = \`${assigned.join('\n')}\`;`,
    '',
  ].join('\n');
  await writeFile(OUTPUT, output);
};

await main();
