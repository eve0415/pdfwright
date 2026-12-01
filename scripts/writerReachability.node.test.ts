import { mkdtempDisposable, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { rolldown } from 'rolldown';
import { describe, expect, it } from 'vitest';

const SOURCE = path.join(path.dirname(import.meta.dirname), 'packages', 'core', 'src');
const EMBED = `${path.join(SOURCE, 'font', 'embed')}${path.sep}`;

// The modules a caller reaches without embedding a font: loading, creating, reading text and reading a font file.
const ROOTS = {
  loadDocument: 'document/loadDocument.ts',
  createDocument: 'document/pdfDocument.ts',
  extractText: 'inspect/text/extractText.ts',
  parseTrueTypeFont: 'font/fontFile/parseTrueTypeFont.ts',
} as const;

// Static imports and re-exports that load a module at run time; `import type` and `export type` are erased and load nothing.
const IMPORT = /(?:^|\n)\s*(?:import|export)(\s+type)?\b[^;'"]*?\bfrom\s+'([^']+)'|(?:^|\n)\s*import\s+'([^']+)'/gu;

const reachable = async (root: string): Promise<Set<string>> => {
  const seen = new Set<string>([root]);
  const pending = [root];
  for (let file = pending.pop(); file !== undefined; file = pending.pop()) {
    const text = await readFile(file, 'utf8');
    for (const match of text.matchAll(IMPORT)) {
      const specifier = match[1] === undefined ? (match[2] ?? match[3]) : undefined;
      if (specifier?.startsWith('.') !== true) {
        continue;
      }
      const target = path.resolve(path.dirname(file), specifier.replace(/\?.*$/u, ''));
      if (!seen.has(target) && target.endsWith('.ts')) {
        seen.add(target);
        pending.push(target);
      }
    }
  }
  return seen;
};

// The code a bundler keeps for one export, tree-shaken as a consumer's bundle would be.
const bundled = async (name: string, module: string): Promise<string> => {
  await using directory = await mkdtempDisposable(path.join(tmpdir(), 'pdfwright-reachability-'));
  const entry = path.join(directory.path, 'entry.ts');
  await writeFile(entry, `export { ${name} } from ${JSON.stringify(path.join(SOURCE, module))};\n`);
  const bundle = await rolldown({ input: entry, logLevel: 'silent' });
  const { output } = await bundle.generate({ format: 'esm' });
  await bundle.close();
  return output.map(chunk => (chunk.type === 'chunk' ? chunk.code : '')).join('\n');
};

// The CMap name only the font writer emits, as a marker of its code in a bundle.
const MARKER = 'Adobe-Identity-UCS';

describe('font writer reachability', () => {
  it.each(Object.entries(ROOTS))('keeps font/embed out of the static imports of %s', async (_, module) => {
    const files = await reachable(path.join(SOURCE, module));
    // The walk follows imports: every root reaches the error classes.
    expect(files.has(path.join(SOURCE, 'error', 'pdfwrightError.ts'))).toBe(true);
    expect([...files].filter(file => file.startsWith(EMBED))).toStrictEqual([]);
  });

  it('finds font/embed in the static imports of embedFont', async () => {
    const files = await reachable(path.join(SOURCE, 'font', 'embed', 'embedFont.ts'));
    expect(files.has(path.join(EMBED, 'toUnicodeCMap.ts'))).toBe(true);
  });

  it.each(Object.entries(ROOTS))("leaves the font writer's code out of a bundle of %s", async (name, module) => {
    expect((await bundled(name, module)).includes(MARKER)).toBe(false);
  });

  it("keeps the font writer's code in a bundle of embedFont", async () => {
    expect((await bundled('embedFont', 'font/embed/embedFont.ts')).includes(MARKER)).toBe(true);
  });
});
