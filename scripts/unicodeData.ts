// What the generators of the Unicode tables share: the Unicode Character Database files they read, with the version, hashes and copyright line that an update of that version changes, the parsing and joining of code point ranges, and the header of a generated file.

import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';

export const UCD_VERSION = '18.0.0';
export const UCD_COPYRIGHT = '© 2026 Unicode®, Inc.';

/** A file of the Unicode Character Database a generator reads. */
export interface UcdSource {
  readonly file: string;
  readonly url: string;
  readonly sha256: string;
  /** Whether the file has a header that names its copyright, which UnicodeData.txt alone lacks. */
  readonly copyright: boolean;
}

const source = (location: string, sha256: string, copyright = true): UcdSource => ({
  file: path.posix.basename(location),
  url: `https://www.unicode.org/Public/${UCD_VERSION}/ucd/${location}`,
  sha256,
  copyright,
});

export const UCD = {
  derivedAge: source('DerivedAge.txt', '58b04334e3a31f9612694bbc3f6bff4a302b7d424565bca9c47e30aa74f8dbac'),
  derivedCoreProperties: source('DerivedCoreProperties.txt', '09c928886a178fcafd93c29e4bd59073a058e5a100b716d425cb563ab50f68c9'),
  derivedGeneralCategory: source('extracted/DerivedGeneralCategory.txt', 'd6b151d2d40ee9b1876d26f417980f45ffae47b6055ccf7203cb31f07a030f94'),
  eastAsianWidth: source('EastAsianWidth.txt', 'a0cf29eacd00cfcaec4381c6b7c281685f18dbb4e7ff82b4076ccb342ca839aa'),
  emojiData: source('emoji/emoji-data.txt', '80d00f8e616a0ef27fd6b8de3b758c06383b5d917e2977709578e68baf733bf1'),
  equivalentUnifiedIdeograph: source('EquivalentUnifiedIdeograph.txt', 'c86c80f6a0d1d47c9a5aadfbf1c26f1a732d662d9ccb0ed2d397919ecc47bf72'),
  graphemeBreakProperty: source('auxiliary/GraphemeBreakProperty.txt', '0839dcb79e4ac639ecd538b1abf7c9d22e3f9dd265b7e182d33627aa4d75b45a'),
  graphemeBreakTest: source('auxiliary/GraphemeBreakTest.txt', 'b0cf047ee94485bbdc846de2b902f5f8a815f6b674f9d04223cddadd91c9df31'),
  lineBreak: source('LineBreak.txt', 'ae8cf1970c73f3f1a12d77852df96c4b2b1723ca8b388e36bb5739250c6849de'),
  lineBreakTest: source('auxiliary/LineBreakTest.txt', 'fd9ff9eca411080085b41471bba79ae19d9db2e16924f9770b8509f1affd3f95'),
  scripts: source('Scripts.txt', '0071fd81b6aeae25f6e8bce8efec3066a6476a91b49bdb2f52dc76e817862a6a'),
  unicodeData: source('UnicodeData.txt', '0736451de439ae7baf1425136617da495e09ee5afbe6e394374db7009ea08950', false),
  verticalOrientation: source('VerticalOrientation.txt', '0803e09669d7aa7137de678e55b848bd418c6632694fa1b05f0b40941103c748'),
} as const;

/** The directory of input files the command line names; throws with the usage of `script` when it names none. */
export const inputDirectory = (script: string): string => {
  const [directory] = process.argv.slice(2);
  if (directory === undefined) {
    throw new Error(`usage: node scripts/${script} <input directory>`);
  }
  return directory;
};

/** The text of a source held in `directory`; throws unless it has the recorded sha256 and, where the file names one, the recorded copyright. */
export const readUcd = async (directory: string, { file, url, sha256, copyright }: UcdSource): Promise<string> => {
  const bytes = await readFile(path.join(directory, file));
  if (createHash('sha256').update(bytes).digest('hex') !== sha256) {
    throw new Error(`${file} does not have the sha256 of the file at ${url}`);
  }
  const text = bytes.toString('utf8');
  if (copyright && !text.includes(`# ${UCD_COPYRIGHT}`)) {
    throw new Error(`the copyright line of ${file} has changed`);
  }
  return text;
};

export interface CodeRange {
  first: number;
  last: number;
  value: string;
}

export interface DataLine {
  readonly first: number;
  readonly last: number;
  readonly fields: ReadonlyArray<string>;
}

// Each data line of a property file is `XXXX ; Value # comment` or `XXXX..XXXX ; Value # comment`, with further `; Value` fields for an enumerated property such as InCB (UAX #44, 4.2).
export const dataLines = (text: string): Array<DataLine> =>
  text
    .split('\n')
    .filter(line => line.trim() !== '' && !line.startsWith('#'))
    .map(line => {
      const match = /^([0-9A-F]{4,6})(?:\.\.([0-9A-F]{4,6}))?\s*;\s*([A-Za-z0-9_.]+(?:\s*;\s*[A-Za-z0-9_.]+)*)\s*(?:#|$)/u.exec(line);
      if (match === null) {
        throw new Error(`unexpected line: ${line}`);
      }
      const [, first = '', last = first, fields = ''] = match;
      return { first: Number.parseInt(first, 16), last: Number.parseInt(last, 16), fields: fields.split(';').map(field => field.trim()) };
    });

/** One value for each code point of the whole code space, from the ranges given, and `fallback` for the code points they do not list. */
export const perCodePoint = (ranges: ReadonlyArray<CodeRange>, fallback: string): Array<string> => {
  const values = Array.from({ length: 0x11_00_00 }, () => fallback);
  for (const { first, last, value } of ranges) {
    for (let codePoint = first; codePoint <= last; codePoint++) {
      values[codePoint] = value;
    }
  }
  return values;
};

/** The ranges in increasing order, adjacent ones of one value joined. */
export const joined = (ranges: ReadonlyArray<CodeRange>): Array<CodeRange> => {
  const result: Array<CodeRange> = [];
  for (const range of ranges.toSorted((left, right) => left.first - right.first)) {
    const previous = result.at(-1);
    if (previous !== undefined && previous.value === range.value && previous.last + 1 === range.first) {
      previous.last = range.last;
    } else {
      result.push({ ...range });
    }
  }
  return result;
};

/** The ranges of one value in a `perCodePoint` array, leaving out the code points whose value is `omitted`. */
export const runs = (values: ReadonlyArray<string>, omitted: string): Array<CodeRange> => {
  const result: Array<CodeRange> = [];
  let first = 0;
  for (let codePoint = 1; codePoint <= values.length; codePoint++) {
    if (codePoint === values.length || values[codePoint] !== values[first]) {
      const value = values[first] ?? omitted;
      if (value !== omitted) {
        result.push({ first, last: codePoint - 1, value });
      }
      first = codePoint;
    }
  }
  return result;
};

/** A code point in uppercase hexadecimal of at least `digits` digits. */
export const hex = (codePoint: number, digits = 1): string => codePoint.toString(16).toUpperCase().padStart(digits, '0');

/** The header line naming a source, `kept` saying after it what of the file is kept. */
export const sourceLine = ({ url, sha256 }: UcdSource, kept = ''): string => `// Source: ${url} (Unicode ${UCD_VERSION}, sha256 ${sha256})${kept}.`;

/** The lines that open a file `script` generates, `lines` naming its sources, ending with the empty line before its code. */
export const header = (script: string, lines: ReadonlyArray<string>): Array<string> => [
  `// Generated by scripts/${script} from the Unicode Character Database: do not edit.`,
  ...lines,
  `// ${UCD_COPYRIGHT}`,
  '// Distributed under the Unicode License v3, whose text is in THIRD-PARTY-NOTICES.md at the root of this package.',
  '',
];
