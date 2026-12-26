import type { WorkspacePackage } from './packageEntries.ts';

import { readFile } from 'node:fs/promises';
import path from 'node:path';

import { parseAst } from 'rolldown/parseAst';
import { expect, it } from 'vitest';

import { workspacePackages } from './packageEntries.ts';

const ROOT = path.dirname(import.meta.dirname);

// The directories of each package whose shipped modules import each other at run time, both ways.
// oxlint's `import/no-cycle` keeps the modules themselves free of runtime cycles; these lists keep whole directories from growing into each other, since a module added to one side of a pair can then pull in the other side's code.
// A change that adds a pair moves the module it needs below both directories instead, as `object/`, `filter/readStream.ts` and `operation/` of core hold what every reader shares. A change that ends a pair removes it here.
const TWO_WAY: Readonly<Record<string, ReadonlyArray<string>>> = {
  '@pdfwright/core': ['content <-> document', 'document <-> font', 'document <-> metadata'],
  '@pdfwright/illustrator': [],
};

/** The relative specifiers of the module's imports and re-exports that stay in the built code, those with at least one name that is not a type. */
const runtimeSpecifiers = (code: string): Array<string> =>
  parseAst(code, { lang: 'ts', sourceType: 'module' })
    .body.flatMap(statement => {
      if (statement.type === 'ImportDeclaration') {
        const typeOnly =
          statement.importKind === 'type' ||
          (statement.specifiers.length > 0 && statement.specifiers.every(name => name.type === 'ImportSpecifier' && name.importKind === 'type'));
        return typeOnly ? [] : [statement.source.value];
      }
      if (statement.type === 'ExportNamedDeclaration' && statement.source !== null) {
        const typeOnly = statement.exportKind === 'type' || (statement.specifiers.length > 0 && statement.specifiers.every(name => name.exportKind === 'type'));
        return typeOnly ? [] : [statement.source.value];
      }
      return statement.type === 'ExportAllDeclaration' && statement.exportKind !== 'type' ? [statement.source.value] : [];
    })
    .filter(specifier => specifier.startsWith('.'));

const directoryOf = (module: string): string => module.split('/')[0] ?? '';

// Each directory of the package's source and one it imports at run time, as `from to`, over every module its entries load.
const importedDirectories = async ({ directory, entries }: WorkspacePackage): Promise<ReadonlySet<string>> => {
  const source = path.join(directory, 'src');
  const edges = new Set<string>();
  // Every entry the manifest exports, so that a new subpath is walked as soon as the exports map names it.
  const seen = new Set<string>(entries.map(entry => path.posix.relative('src', entry.source)));
  // A Set visits the modules added while it is walked, so this reaches every module an entry loads.
  for (const module of seen) {
    for (const specifier of runtimeSpecifiers(await readFile(path.join(source, module), 'utf8'))) {
      const target = path.posix.join(path.posix.dirname(module), specifier);
      seen.add(target);
      if (module.includes('/') && target.includes('/') && directoryOf(module) !== directoryOf(target)) {
        edges.add(`${directoryOf(module)} ${directoryOf(target)}`);
      }
    }
  }
  return edges;
};

it.each(await workspacePackages(ROOT))('keeps the directories of $name that import each other at run time to the listed pairs', async workspace => {
  const edges = await importedDirectories(workspace);
  // Every package has an error/ its other directories import, which shows that the walk went past the entries.
  expect([...edges].some(edge => edge.endsWith(' error'))).toBe(true);
  const pairs = [...edges].flatMap(edge => {
    const [from = '', to = ''] = edge.split(' ');
    return from < to && edges.has(`${to} ${from}`) ? [`${from} <-> ${to}`] : [];
  });
  expect(pairs.toSorted()).toStrictEqual(TWO_WAY[workspace.name]);
});
