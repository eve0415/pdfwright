// Type-checks what a consumer imports from installed packages, so that a `types` target that is missing, holds another entry's declarations, or declares a value as a type only fails.

import type { ReExport } from './packageEntries.ts';

import { execFile } from 'node:child_process';
import path from 'node:path';
import { promisify } from 'node:util';

const BIN = path.join(path.dirname(import.meta.dirname), 'node_modules', '.bin');

const run = promisify(execFile);

/** A module that imports every name an entry exports: the types as types, and the values as values used in a value position, which a declaration of the same name as a type alone cannot satisfy. */
export const typeConsumer = (specifier: string, exported: ReadonlyArray<ReExport>): string => {
  const types = exported.flatMap(({ name, typeOnly }) => (typeOnly ? [name] : []));
  const values = exported.flatMap(({ name, typeOnly }) => (typeOnly ? [] : [name]));
  return [
    types.length > 0 ? `import type { ${types.join(', ')} } from '${specifier}';\n` : '',
    values.length > 0 ? `import { ${values.join(', ')} } from '${specifier}';\nexport const values = [${values.join(', ')}];\n` : '',
    types.length > 0 ? `export type Types = [${types.join(', ')}];\n` : '',
  ].join('');
};

// Each checker reads the published `types` conditions: Deno, and TypeScript under the Node and bundler module resolutions a consumer's tsconfig may choose.
const CHECKERS = [
  ['deno check', path.join(BIN, 'deno'), ['check']],
  [
    'TypeScript with node16 resolution',
    path.join(BIN, 'tsrs'),
    ['--noEmit', '--strict', '--target', 'esnext', '--module', 'node16', '--moduleResolution', 'node16'],
  ],
  [
    'TypeScript with bundler resolution',
    path.join(BIN, 'tsrs'),
    ['--noEmit', '--strict', '--target', 'esnext', '--module', 'preserve', '--moduleResolution', 'bundler'],
  ],
] as const;

/** The checkers that reject `files` in the consumer project `directory`, each with its output. */
export const typeCheckFailures = async (directory: string, files: ReadonlyArray<string>): Promise<Array<string>> => {
  const failures: Array<string> = [];
  for (const [checker, command, args] of CHECKERS) {
    try {
      await run(command, [...args, ...files], { cwd: directory });
    } catch (error: unknown) {
      const output =
        typeof error === 'object' && error !== null && 'stdout' in error && 'stderr' in error ? `${String(error.stdout)}${String(error.stderr)}` : '';
      failures.push(`${checker}: the installed declarations do not type-check:\n${output}`);
    }
  }
  return failures;
};
