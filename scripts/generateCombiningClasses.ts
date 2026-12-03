import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';

const SOURCE = 'https://www.unicode.org/Public/18.0.0/ucd/extracted/DerivedCombiningClass.txt';
const SHA256 = 'ef6b2611cfb660dba3f6b458b9eb4b05f44ed2417302ee7749d7f0f348793121';

const input = process.argv[2];
if (input === undefined) {
  throw new Error('usage: node scripts/generateCombiningClasses.ts <DerivedCombiningClass.txt>');
}
const bytes = await readFile(input);
if (createHash('sha256').update(bytes).digest('hex') !== SHA256) {
  throw new Error(`DerivedCombiningClass.txt does not have the sha256 of the file at ${SOURCE}`);
}

const classes = new Map<number, Array<string>>([
  [220, []],
  [230, []],
]);
for (const [, start = '', end = start, value] of bytes.toString('utf8').matchAll(/^([0-9A-F]+)(?:\.\.([0-9A-F]+))?\s+;\s+(220|230)\s+#/gmu)) {
  classes.get(Number(value))?.push(`${start};${end}`);
}

const output = [
  `// Source: ${SOURCE} (Unicode 18.0.0, sha256 ${SHA256}).`,
  '// © 2026 Unicode®, Inc.',
  '// Distributed under the Unicode License v3 in THIRD-PARTY-NOTICES.md.',
  '',
  ...Array.from(classes, ([value, ranges]) => [
    `/** Inclusive hexadecimal code point ranges for Canonical_Combining_Class ${String(value)}. */`,
    `export const CLASS_${String(value)} = \`${ranges.join('\n')}\`;`,
    '',
  ]).flat(),
].join('\n');
await writeFile(new URL('../packages/core/src/font/embed/combiningClasses.ts', import.meta.url), output);
