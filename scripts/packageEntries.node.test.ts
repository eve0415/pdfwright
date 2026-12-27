import { mkdir, mkdtempDisposable, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { reExports, unreadExports, workspacePackages } from './packageEntries.ts';
import { readManifest } from './packageManifest.ts';

const FILE = '/repo/packages/alpha/package.json';

const published = (subpath: string, stem: string) => [subpath, { types: `./dist/${stem}.d.ts`, default: `./dist/${stem}.js` }] as const;

interface ManifestFields {
  readonly name?: string;
  readonly exports?: unknown;
  readonly publishConfig?: unknown;
}

const manifest = (overrides: ManifestFields = {}) => ({
  name: '@scope/alpha',
  exports: { '.': './src/index.ts', './extra': './src/extra.ts' },
  publishConfig: { exports: Object.fromEntries([published('.', 'index'), published('./extra', 'extra')]) },
  ...overrides,
});

describe('package entries', () => {
  it('lists each subpath with its specifier, source module and published files', () => {
    expect(readManifest(FILE, manifest())).toStrictEqual({
      name: '@scope/alpha',
      private: false,
      entries: [
        { subpath: '.', specifier: '@scope/alpha', source: 'src/index.ts', types: 'dist/index.d.ts', module: 'dist/index.js' },
        { subpath: './extra', specifier: '@scope/alpha/extra', source: 'src/extra.ts', types: 'dist/extra.d.ts', module: 'dist/extra.js' },
      ],
    });
  });

  it('reads a private package without publishConfig', () => {
    expect(readManifest(FILE, { name: 'private-alpha', private: true, exports: { '.': './src/index.ts' } })).toStrictEqual({
      name: 'private-alpha',
      private: true,
      entries: [{ subpath: '.', specifier: 'private-alpha', source: 'src/index.ts', types: undefined, module: undefined }],
    });
  });

  it.each([
    ['a subpath only exports names', manifest({ exports: { '.': './src/index.ts', './extra': './src/extra.ts', './third': './src/third.ts' } })],
    [
      'a subpath only publishConfig.exports names',
      manifest({ publishConfig: { exports: Object.fromEntries([published('.', 'index'), published('./extra', 'extra'), published('./third', 'third')]) } }),
    ],
    ['the same number of different subpaths', manifest({ exports: { '.': './src/index.ts', './other': './src/extra.ts' } })],
  ])('refuses exports maps where %s', (_, input) => {
    expect(() => readManifest(FILE, input)).toThrow(/exports names .* but publishConfig\.exports names/u);
  });

  it.each([
    ['no name', { exports: { '.': './src/index.ts' }, private: true }, /has no package name/u],
    ['a string exports', manifest({ exports: './src/index.ts' }), /exports is not a map of subpaths/u],
    ['an empty exports', manifest({ exports: {} }), /exports names no entry/u],
    ['a pattern subpath', manifest({ exports: { '.': './src/index.ts', './*': './src/*.ts' } }), /has the key \.\/\*/u],
    [
      'a condition map in exports',
      manifest({ exports: { '.': { default: './src/index.ts' }, './extra': './src/extra.ts' } }),
      /exports target of \. is not a \.\/ path/u,
    ],
    ['a published package without publishConfig.exports', manifest({ publishConfig: {} }), /publishConfig\.exports is not a map/u],
    [
      'a published entry without types',
      manifest({ publishConfig: { exports: { '.': { default: './dist/index.js' }, './extra': published('./extra', 'extra')[1] } } }),
      /\. has no types condition/u,
    ],
    [
      'a published entry without default',
      manifest({ publishConfig: { exports: { '.': { types: './dist/index.d.ts' }, './extra': published('./extra', 'extra')[1] } } }),
      /\. has no default condition/u,
    ],
  ])('refuses a manifest with %s', (_, input, error) => {
    expect(() => readManifest(FILE, input)).toThrow(error);
  });

  it('reads every package directory that has a manifest, in directory order, and refuses a tree with none', async () => {
    await using root = await mkdtempDisposable(path.join(tmpdir(), 'pdfwright-entries-'));
    await mkdir(path.join(root.path, 'packages', 'empty'), { recursive: true });
    await expect(workspacePackages(root.path)).rejects.toThrow(/no package found/u);
    for (const [directory, name] of [
      ['beta', '@scope/beta'],
      ['alpha', '@scope/alpha'],
    ] as const) {
      await mkdir(path.join(root.path, 'packages', directory));
      await writeFile(path.join(root.path, 'packages', directory, 'package.json'), JSON.stringify(manifest({ name })));
    }
    expect((await workspacePackages(root.path)).map(({ directory, name, entries }) => [directory, name, entries.map(entry => entry.specifier)])).toStrictEqual([
      [path.join(root.path, 'packages', 'alpha'), '@scope/alpha', ['@scope/alpha', '@scope/alpha/extra']],
      [path.join(root.path, 'packages', 'beta'), '@scope/beta', ['@scope/beta', '@scope/beta/extra']],
    ]);
  });
});

describe('entry re-exports', () => {
  const text = [
    "export { alpha, beta as gamma } from './one.ts';",
    "export type { Delta } from './two.ts';",
    "export { type Epsilon, zeta } from './three.ts';",
  ].join('\n');

  it('names each re-exported binding with its module and whether it is a type', () => {
    expect(reExports(text)).toStrictEqual([
      { name: 'alpha', from: './one.ts', typeOnly: false },
      { name: 'gamma', from: './one.ts', typeOnly: false },
      { name: 'Delta', from: './two.ts', typeOnly: true },
      { name: 'Epsilon', from: './three.ts', typeOnly: true },
      { name: 'zeta', from: './three.ts', typeOnly: false },
    ]);
    expect(unreadExports(text)).toStrictEqual([]);
  });

  it('reports export statements of other forms', () => {
    expect(unreadExports(`${text}\nexport const eta = 1;\nexport * from './four.ts';`)).toStrictEqual(['export const eta = 1;', "export * from './four.ts';"]);
  });
});

const packages = await workspacePackages(path.dirname(import.meta.dirname));
const runtimeTypeChecks = packages.map(({ name, directory, entries }) => ({
  name,
  config: path.join(directory, 'tsconfig.runtime.json'),
  sources: entries.map(entry => entry.source),
}));

describe('runtime type check', () => {
  // A list of what ships, so that no test or test helper brings the declarations of its dependencies into the check.
  it.each(runtimeTypeChecks)('checks $name from the source of each export and nothing beside', async ({ config, sources }) => {
    const parsed: unknown = JSON.parse(await readFile(config, 'utf8'));
    expect(parsed).toStrictEqual({ extends: './tsconfig.json', compilerOptions: { lib: ['ESNext'] }, files: sources, include: [] });
  });
});
