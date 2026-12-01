import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { describe, expect, it } from 'vitest';

import { reExports, unreadExports, workspacePackages } from './packageEntries.ts';

interface ExportEntry {
  readonly name: string;
  readonly source: URL;
}

const declarations = (index: string, root: URL): Array<ExportEntry> => reExports(index).map(({ name, from }) => ({ name, source: new URL(from, root) }));

const hasDoc = async (entry: ExportEntry, depth = 0): Promise<boolean> => {
  if (depth >= 4) {
    return false;
  }
  const text = await readFile(entry.source, 'utf8');
  const reExport = new RegExp(`export\\s+(?:type\\s+)?\\{[^}]*\\b${entry.name}\\b[^}]*\\}\\s+from\\s+'([^']+)'`, 'u').exec(text);
  if (reExport?.[1] !== undefined) {
    return hasDoc({ name: entry.name, source: new URL(reExport[1], entry.source) }, depth + 1);
  }
  const declaration = new RegExp(`export\\s+(?:declare\\s+)?(?:abstract\\s+)?(?:type|interface|class|const|function|enum)\\s+${entry.name}\\b`, 'u').exec(text);
  if (declaration?.index === undefined) {
    return false;
  }
  const previous = text.slice(0, declaration.index).trimEnd();
  return previous.endsWith('*/') && previous.lastIndexOf('/**') > previous.lastIndexOf('*/', previous.length - 3);
};

const undocumented = async (index: string, root: URL): Promise<Array<string>> => {
  const checks = await Promise.all(declarations(index, root).map(async entry => ({ name: entry.name, documented: await hasDoc(entry) })));
  return checks.filter(check => !check.documented).map(check => check.name);
};

const runtimeExports = async (indexUrl: URL): Promise<Array<string>> => {
  const entry: unknown = await import(indexUrl.href);
  return typeof entry === 'object' && entry !== null ? Object.keys(entry) : [];
};

const packages = await workspacePackages(path.dirname(import.meta.dirname));

// Every entry the manifests export, so a new subpath is checked as soon as an exports map names it.
const entries = packages.flatMap(({ directory, entries: list }) =>
  list.map(({ specifier, source }) => ({ specifier, indexUrl: pathToFileURL(path.join(directory, source)) })),
);

describe('public API docs', () => {
  it.each(entries)('documents each public export of $specifier at its declaration', async ({ indexUrl }) => {
    const index = await readFile(indexUrl, 'utf8');
    // Every export statement of an entry must be one `declarations` parses, or an export written in another form would go unchecked.
    expect(unreadExports(index)).toStrictEqual([]);
    const parsed = new Set(declarations(index, indexUrl).map(entry => entry.name));
    const runtime = await runtimeExports(indexUrl);
    expect(runtime.length).toBeGreaterThan(0);
    expect(runtime.filter(name => !parsed.has(name))).toStrictEqual([]);
    await expect(undocumented(index, indexUrl)).resolves.toStrictEqual([]);
  });
});

// The source module, declaration file and module the package's tsdown entry map builds for each entry name, in the form the exports maps name them.
const builtEntries = async (directory: string): Promise<Array<string>> => {
  const loaded: unknown = await import(pathToFileURL(path.join(directory, 'tsdown.config.ts')).href);
  const config = typeof loaded === 'object' && loaded !== null && 'default' in loaded ? loaded.default : undefined;
  if (typeof config !== 'object' || config === null || !('entry' in config) || typeof config.entry !== 'object' || config.entry === null) {
    throw new TypeError(`${directory}/tsdown.config.ts has no entry map`);
  }
  return Object.entries(config.entry).map(([name, source]) => `${String(source)} -> dist/${name}.d.ts, dist/${name}.js`);
};

describe('built entries', () => {
  it.each(packages.filter(candidate => !candidate.private))(
    'builds exactly the files the exports maps of $name publish, each from its source entry',
    async ({ directory, entries: list }) => {
      const published = list.map(({ source, types, module }) => `${source} -> ${String(types)}, ${String(module)}`);
      expect((await builtEntries(directory)).toSorted()).toStrictEqual(published.toSorted());
    },
  );
});
