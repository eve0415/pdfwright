import { readFile } from 'node:fs/promises';
import path from 'node:path';

import { parseAst } from 'rolldown/parseAst';
import { expect, it } from 'vitest';

import { workspacePackages } from './packageEntries.ts';

const ROOT = path.dirname(import.meta.dirname);
const SOURCE = path.join(ROOT, 'packages', 'core', 'src');
// Every entry core's manifest exports, so that a new subpath is walked as soon as the exports map names it.
const ENTRIES = (await workspacePackages(ROOT))
  .filter(({ name }) => name === '@pdfwright/core')
  .flatMap(({ entries }) => entries.map(({ source }) => path.posix.relative('src', source)));

// The directories of core whose shipped modules import each other at run time, both ways.
// oxlint's `import/no-cycle` keeps the modules themselves free of runtime cycles; this list keeps whole directories from growing into each other, since a module added to one side of a pair can then pull in the other side's code.
// A change that adds a pair moves the module it needs below both directories instead, as `object/`, `filter/readStream.ts` and `operation/` hold what every reader shares. A change that ends a pair removes it here.
const TWO_WAY = [
  'content <-> document',
  'content <-> font',
  'document <-> font',
  'document <-> metadata',
  'document <-> save',
  'font <-> inspect',
  'save <-> write',
] as const;

/** The relative specifiers of the module's imports and re-exports that stay in the built code, those with at least one name that is not a type. */
const runtimeSpecifiers = (code: string): Array<string> =>
  parseAst(code, { lang: 'ts', sourceType: 'module' }).body.flatMap(statement => {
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
  });

const directoryOf = (module: string): string => module.split('/')[0] ?? '';

it('keeps the directories of core that import each other at run time to the listed pairs', async () => {
  const edges = new Set<string>();
  const seen = new Set<string>(ENTRIES);
  // A Set visits the modules added while it is walked, so this reaches every module an entry loads.
  for (const module of seen) {
    for (const specifier of runtimeSpecifiers(await readFile(path.join(SOURCE, module), 'utf8'))) {
      const target = path.posix.join(path.posix.dirname(module), specifier);
      seen.add(target);
      if (module.includes('/') && target.includes('/') && directoryOf(module) !== directoryOf(target)) {
        edges.add(`${directoryOf(module)} ${directoryOf(target)}`);
      }
    }
  }
  const pairs = [...edges].flatMap(edge => {
    const [from = '', to = ''] = edge.split(' ');
    return from < to && edges.has(`${to} ${from}`) ? [`${from} <-> ${to}`] : [];
  });
  expect(pairs.toSorted()).toStrictEqual([...TWO_WAY]);
});
