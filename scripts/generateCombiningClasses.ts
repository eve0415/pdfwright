// Writes packages/core/src/font/fontFile/combiningClasses.ts from Unicode Character Database files.
// Run with: node scripts/generateCombiningClasses.ts <directory holding UnicodeData.txt, DerivedCoreProperties.txt and DerivedAge.txt from their URLs in scripts/unicodeData.ts>

import type { CodeRange } from './unicodeData.ts';

import { writeFile } from 'node:fs/promises';

import { UCD, dataLines, header, hex, inputDirectory, joined, readUcd, sourceLine } from './unicodeData.ts';

const SCRIPT = 'generateCombiningClasses.ts';

// NFC gives the same result for every code point assigned by Unicode 17.0 in Node 26.15.1, Bun 1.5.0, Deno 2.9.10, Chromium 161 and workerd 1.20261217.1.
// Bun implements Unicode 18.0 and the others 17.0, so cap the age at 17.0.
const NFC_MAX_AGE = 17;

// Unicode Standard Annex #44, 5.1: columns 0, 2 and 3 give the code point, General_Category and Canonical_Combining_Class.
const markRanges = (unicode: string): Array<CodeRange> => {
  const marks: Array<CodeRange> = [];
  for (const line of unicode.split(/\r?\n/u)) {
    if (line === '') {
      continue;
    }
    const match = /^([0-9A-F]{4,6});([^;]+);([A-Z][a-z]);([0-9]{1,3})(?:;[^;]*){11}$/u.exec(line);
    if (match === null) {
      throw new Error(`unexpected line: ${line}`);
    }
    const [, code = '', name = '', category, combiningClass] = match;
    if (category !== 'Mn' && category !== 'Mc' && category !== 'Me') {
      continue;
    }
    if (name.endsWith(', First>') || name.endsWith(', Last>')) {
      throw new Error(`unexpected mark range: ${line}`);
    }
    const point = Number.parseInt(code, 16);
    const ccc = Number(combiningClass);
    const kind = category === 'Mc' ? 1 : ccc === 8 || ccc === 220 || ccc === 230 ? ccc : 2;
    marks.push({ first: point, last: point, value: kind.toString(16).toUpperCase() });
  }
  return joined(marks);
};

const ignorableRanges = (core: string): Array<CodeRange> =>
  dataLines(core).flatMap(({ first, last, fields: [property] }) => (property === 'Default_Ignorable_Code_Point' ? [{ first, last, value: '1' }] : []));

// Unicode Standard Annex #44, 5.14: DerivedAge lists the first assigned version of each code point.
const assignedRanges = (age: string): Array<CodeRange> =>
  joined(dataLines(age).flatMap(({ first, last, fields: [version = ''] }) => (Number(version) <= NFC_MAX_AGE ? [{ first, last, value: '1' }] : [])));

const hexLines = (ranges: ReadonlyArray<CodeRange>, digits = 1): string =>
  ranges.map(({ first, last, value }) => `${hex(first, digits)};${hex(last, digits)};${value}`).join('\n');

const main = async (): Promise<void> => {
  const directory = inputDirectory(SCRIPT);
  const [unicode, core, age] = await Promise.all([
    readUcd(directory, UCD.unicodeData),
    readUcd(directory, UCD.derivedCoreProperties),
    readUcd(directory, UCD.derivedAge),
  ]);
  const output = [
    ...header(SCRIPT, [sourceLine(UCD.unicodeData), sourceLine(UCD.derivedCoreProperties), sourceLine(UCD.derivedAge)]),
    '/** Inclusive hexadecimal mark ranges by placement: spacing (1), centred (2), Kana Voicing (8), Below (DC) or Above (E6). */',
    `export const MARK_RANGES = \`${hexLines(markRanges(unicode))}\`;`,
    '',
    '/** Inclusive hexadecimal ranges of Default_Ignorable_Code_Point. */',
    `export const IGNORABLE_RANGES = \`${hexLines(ignorableRanges(core), 4)}\`;`,
    '',
    `/** Inclusive hexadecimal ranges of code points assigned by Unicode ${String(NFC_MAX_AGE)}.0. */`,
    `export const NFC_RANGES = \`${hexLines(assignedRanges(age))}\`;`,
    '',
  ].join('\n');
  await writeFile(new URL('../packages/core/src/font/fontFile/combiningClasses.ts', import.meta.url), output);
};

await main();
