// What the scripts that generate tables from the Unicode Character Database share: the one version they read, its files and their hashes, the checked read, the parsers, the range joiner and the header of a generated file.
// To move to another version, change VERSION, COPYRIGHT and the hashes here, run every script that imports this module, and update packages/core/THIRD-PARTY-NOTICES.md and every README, guide and source comment that names the version: unicodeData.node.test.ts fails while one names another.

import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';

export const VERSION = '18.0.0';
export const COPYRIGHT = '© 2026 Unicode®, Inc.';

/** A file of the Unicode Character Database, pinned by its hash. */
export interface UnicodeSource {
  readonly file: string;
  readonly url: string;
  readonly sha256: string;
  /** Whether the file has a copyright line to check: UnicodeData.txt has no comments. */
  readonly copyrighted: boolean;
}

const source = (location: string, sha256: string, copyrighted = true): UnicodeSource => ({
  file: path.posix.basename(location),
  url: `https://www.unicode.org/Public/${VERSION}/ucd/${location}`,
  sha256,
  copyrighted,
});

export const SOURCES = {
  age: source('DerivedAge.txt', '58b04334e3a31f9612694bbc3f6bff4a302b7d424565bca9c47e30aa74f8dbac'),
  coreProperties: source('DerivedCoreProperties.txt', '09c928886a178fcafd93c29e4bd59073a058e5a100b716d425cb563ab50f68c9'),
  eastAsianWidth: source('EastAsianWidth.txt', 'a0cf29eacd00cfcaec4381c6b7c281685f18dbb4e7ff82b4076ccb342ca839aa'),
  emoji: source('emoji/emoji-data.txt', '80d00f8e616a0ef27fd6b8de3b758c06383b5d917e2977709578e68baf733bf1'),
  equivalentIdeograph: source('EquivalentUnifiedIdeograph.txt', 'c86c80f6a0d1d47c9a5aadfbf1c26f1a732d662d9ccb0ed2d397919ecc47bf72'),
  generalCategory: source('extracted/DerivedGeneralCategory.txt', 'd6b151d2d40ee9b1876d26f417980f45ffae47b6055ccf7203cb31f07a030f94'),
  graphemeBreak: source('auxiliary/GraphemeBreakProperty.txt', '0839dcb79e4ac639ecd538b1abf7c9d22e3f9dd265b7e182d33627aa4d75b45a'),
  graphemeBreakTest: source('auxiliary/GraphemeBreakTest.txt', 'b0cf047ee94485bbdc846de2b902f5f8a815f6b674f9d04223cddadd91c9df31'),
  lineBreak: source('LineBreak.txt', 'ae8cf1970c73f3f1a12d77852df96c4b2b1723ca8b388e36bb5739250c6849de'),
  lineBreakTest: source('auxiliary/LineBreakTest.txt', 'fd9ff9eca411080085b41471bba79ae19d9db2e16924f9770b8509f1affd3f95'),
  scripts: source('Scripts.txt', '0071fd81b6aeae25f6e8bce8efec3066a6476a91b49bdb2f52dc76e817862a6a'),
  unicodeData: source('UnicodeData.txt', '0736451de439ae7baf1425136617da495e09ee5afbe6e394374db7009ea08950', false),
  verticalOrientation: source('VerticalOrientation.txt', '0803e09669d7aa7137de678e55b848bd418c6632694fa1b05f0b40941103c748'),
} as const satisfies Record<string, UnicodeSource>;

/** The directory of downloaded files a generator is run with. */
export const inputDirectory = (script: string): string => {
  const [directory] = process.argv.slice(2);
  if (directory === undefined) {
    throw new Error(`usage: node scripts/${script} <input directory>`);
  }
  return directory;
};

/** The text of a pinned file in the directory, refused when its bytes or its copyright line are not the pinned ones. */
export const readSource = async (directory: string, { file, url, sha256, copyrighted }: UnicodeSource): Promise<string> => {
  const bytes = await readFile(path.join(directory, file));
  if (createHash('sha256').update(bytes).digest('hex') !== sha256) {
    throw new Error(`${file} does not have the sha256 of the file at ${url}`);
  }
  const text = bytes.toString('utf8');
  if (copyrighted && !text.includes(`# ${COPYRIGHT}`)) {
    throw new Error(`the copyright line of ${file} has changed`);
  }
  return text;
};

/** A data line of a property file: a code point or a range of them, and the fields after it. */
export interface DataLine {
  readonly first: number;
  readonly last: number;
  readonly fields: ReadonlyArray<string>;
}

// Each data line of a property file is `XXXX ; Value # comment` or `XXXX..XXXX ; Value # comment`, and an enumerated or string property of DerivedCoreProperties.txt has a second field, as in `XXXX ; InCB; Value # comment` (UAX #44, 4.2).
export const dataLines = (text: string): Array<DataLine> =>
  text.split('\n').flatMap(line => {
    const data = line.split('#', 1)[0]?.trim() ?? '';
    if (data === '') {
      return [];
    }
    const [range = '', ...fields] = data.split(';').map(field => field.trim());
    const match = /^([0-9A-F]{4,6})(?:\.\.([0-9A-F]{4,6}))?$/u.exec(range);
    if (match === null || fields.length === 0 || !fields.every(field => /^[A-Za-z0-9_.]+$/u.test(field))) {
      throw new Error(`unexpected line: ${line}`);
    }
    const [, first = '', last = first] = match;
    return [{ first: Number.parseInt(first, 16), last: Number.parseInt(last, 16), fields }];
  });

/** A conformance test file's cases: `opening XXXX × XXXX ÷ ... ÷ # comment` lines without their first and last marks, which every line has, their spaces and their comments. */
export const testCases = (text: string, opening: '×' | '÷'): Array<string> => {
  const pattern = new RegExp(`^${opening} ((?:[0-9A-F]{4,6} [×÷] )*[0-9A-F]{4,6}) ÷\\s*#`, 'u');
  return text
    .split('\n')
    .filter(line => line.trim() !== '' && !line.startsWith('#'))
    .map(line => {
      const match = pattern.exec(line);
      if (match?.[1] === undefined) {
        throw new Error(`unexpected test line: ${line}`);
      }
      return match[1].replaceAll(' ', '');
    });
};

export const hex = (codePoint: number): string => codePoint.toString(16).toUpperCase();

/** A code point as the property files write one, with at least four digits. */
export const paddedHex = (codePoint: number): string => hex(codePoint).padStart(4, '0');

/** One value per code point of the whole code space: what `valueOf` gives the fields of the lines that list it, and `fallback` where no line gives one. */
export const perCodePoint = (
  lines: ReadonlyArray<DataLine>,
  valueOf: (fields: ReadonlyArray<string>) => string | undefined,
  fallback: string,
): Array<string> => {
  const values = Array.from({ length: 0x11_00_00 }, () => fallback);
  for (const { first, last, fields } of lines) {
    const value = valueOf(fields);
    if (value !== undefined) {
      values.fill(value, first, last + 1);
    }
  }
  return values;
};

/** Adjacent code points of one value joined into `FIRST;LAST;VALUE` lines, leaving out the code points whose value is `omitted`. */
export const joined = (values: ReadonlyArray<string>, omitted: string): Array<string> => {
  const lines: Array<string> = [];
  let first = 0;
  for (let codePoint = 1; codePoint <= values.length; codePoint++) {
    if (codePoint === values.length || values[codePoint] !== values[first]) {
      const value = values[first] ?? omitted;
      if (value !== omitted) {
        lines.push(`${hex(first)};${hex(codePoint - 1)};${value}`);
      }
      first = codePoint;
    }
  }
  return lines;
};

/** The `FIRST;LAST` lines of the code points for which `kept` holds of the fields, adjacent ones joined. */
export const joinedRanges = (lines: ReadonlyArray<DataLine>, kept: (fields: ReadonlyArray<string>) => boolean): Array<string> =>
  joined(
    perCodePoint(lines, fields => (kept(fields) ? '-' : undefined), ''),
    '',
  ).map(line => line.slice(0, -2));

/** The comment lines that head a generated file, and the blank line after them: the script that wrote it, the files it read, what was kept of them and their licence. */
export const header = (script: string, sources: ReadonlyArray<UnicodeSource>, kept: string): Array<string> => [
  `// Generated by scripts/${script} from the Unicode Character Database: do not edit.`,
  ...sources.map(({ url, sha256 }) => `// Source: ${url} (Unicode ${VERSION}, sha256 ${sha256}).`),
  `// ${kept}`,
  `// ${COPYRIGHT}`,
  '// Distributed under the Unicode License v3, whose text is in THIRD-PARTY-NOTICES.md at the root of this package.',
  '',
];
