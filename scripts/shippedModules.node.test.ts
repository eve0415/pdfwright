import { readFile } from 'node:fs/promises';
import path from 'node:path';

import { expect, it } from 'vitest';

import { workspacePackages } from './packageEntries.ts';
import { isTestSupport, relativeSpecifiers, sourceModules } from './sourceSyntax.ts';

const ROOT = path.dirname(import.meta.dirname);

// The modules under `source` that the entries load or import a type from, themselves included.
const reached = async (source: string, entries: ReadonlyArray<string>): Promise<ReadonlySet<string>> => {
  const seen = new Set(entries);
  // A Set visits the modules added while it is walked.
  for (const module of seen) {
    for (const specifier of relativeSpecifiers(await readFile(path.join(source, module), 'utf8'), 'all')) {
      seen.add(path.posix.join(path.posix.dirname(module), specifier));
    }
  }
  return seen;
};

it.each(await workspacePackages(ROOT))('keeps what only tests use in the testing/ directories of $name, and out of every other entry', async workspace => {
  const source = path.join(workspace.directory, 'src');
  const entries = workspace.entries.map(entry => ({ specifier: entry.specifier, module: path.posix.relative('src', entry.source) }));
  const all = await reached(
    source,
    entries.map(({ module }) => module),
  );
  const shipped = await reached(
    source,
    entries.filter(({ specifier }) => specifier !== '@pdfwright/core/testing').map(({ module }) => module),
  );
  const modules = await sourceModules(source);
  expect({
    unreached: modules.filter(module => !isTestSupport(module) && !all.has(module)),
    testSupport: [...shipped].filter(module => isTestSupport(module)),
  }).toStrictEqual({ unreached: [], testSupport: [] });
});
