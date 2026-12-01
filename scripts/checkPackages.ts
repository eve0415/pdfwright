// Checks what a consumer installs: packs every published package from a fresh build, installs the tarballs together into a project outside the repository, and imports every entry of each package there under Node, Bun and Deno.
// The entries are the subpaths the manifests' exports maps name, which must be the same in `exports` and `publishConfig.exports`; each runtime must see the same export names as each entry's source module, and must run one call into each package.
// Every name each source module exports must also type-check through the published declarations, under Deno and under TypeScript's node16 and bundler resolutions.

import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtempDisposable, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

import { reExports, workspacePackages } from './packageEntries.ts';

const REPO = path.dirname(import.meta.dirname);
const BIN = path.join(REPO, 'node_modules', '.bin');

const run = promisify(execFile);

// The targets of an installed manifest's exports map, in whatever form npm left it.
const exportTargets = async (file: string): Promise<Array<string>> => {
  const manifest: unknown = JSON.parse(await readFile(file, 'utf8'));
  const targets: Array<string> = [];
  const collect = (value: unknown): void => {
    if (typeof value === 'string') {
      targets.push(value);
    } else if (typeof value === 'object' && value !== null) {
      for (const nested of Object.values(value)) {
        collect(nested);
      }
    }
  };
  collect(typeof manifest === 'object' && manifest !== null && 'exports' in manifest ? manifest.exports : undefined);
  return targets;
};

// Runs in the consumer project with no type stripping, so it is plain JavaScript; it prints the runtime it ran in, each entry's export names, the page count of an Illustrator PDF and of a fixture PDF read back with the core package, and whether a fixture builder refusal is the main entry's error class.
const consumerScript = (specifiers: ReadonlyArray<string>): string => `
const runtime = 'Bun' in globalThis ? 'bun' : 'Deno' in globalThis ? 'deno' : 'node';
const exports = {};
for (const specifier of ${JSON.stringify(specifiers)}) {
  exports[specifier] = Object.keys(await import(specifier)).sort();
}
const { loadDocument, pdfDate } = await import('@pdfwright/core');
const { writeIllustratorPdf } = await import('@pdfwright/illustrator');
const lastModified = pdfDate({ year: 2026, month: 1, day: 2, hour: 3, minute: 4, second: 5, offset: 'Z' });
const pageCount = loadDocument(writeIllustratorPdf({ artboards: [{ width: 100, height: 70 }], layers: [{ name: 'Layer', items: [] }], lastModified })).pageCount;
const { InvalidArgumentError } = await import('@pdfwright/core');
const { buildPdf } = await import('@pdfwright/core/testing');
const fixture = buildPdf([{
  xref: 'stream',
  objects: [
    { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
    { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
    { number: 3, body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 10 10]>>' },
  ],
  trailer: '/Root 1 0 R',
  xrefStreamEncoding: 'flate-up',
}]);
const fixturePageCount = loadDocument(fixture.bytes).pageCount;
let sharedErrorClass = false;
try {
  buildPdf([{ xref: 'classic', objects: [], objectStreams: [{ number: 1, members: [] }] }]);
} catch (error) {
  sharedErrorClass = error instanceof InvalidArgumentError && error.reason === 'classic-object-streams';
}
console.log(JSON.stringify({ runtime, exports, pageCount, fixturePageCount, sharedErrorClass }));
`;

// One module per entry that imports, as types, every name the entry's source module exports, so that a `types` target that is missing, or that holds another entry's declarations, fails to type-check.
const typeConsumer = (specifier: string, names: ReadonlyArray<string>): string => `import type { ${names.join(', ')} } from '${specifier}';\n`;

// Each checker reads the published `types` conditions: Deno, and TypeScript under the Node and bundler module resolutions a consumer's tsconfig may choose.
const typeCheckers = (files: ReadonlyArray<string>) =>
  [
    ['deno check', path.join(BIN, 'deno'), ['check', ...files]],
    [
      'TypeScript with node16 resolution',
      path.join(BIN, 'tsrs'),
      ['--noEmit', '--strict', '--target', 'esnext', '--module', 'node16', '--moduleResolution', 'node16', ...files],
    ],
    [
      'TypeScript with bundler resolution',
      path.join(BIN, 'tsrs'),
      ['--noEmit', '--strict', '--target', 'esnext', '--module', 'preserve', '--moduleResolution', 'bundler', ...files],
    ],
  ] as const;

const main = async (): Promise<void> => {
  // Read before the build, so that exports maps naming different subpaths fail in seconds.
  const packages = (await workspacePackages(REPO)).filter(candidate => !candidate.private);
  if (packages.length === 0) {
    throw new Error('no published package found under packages/');
  }

  for (const { directory } of packages) {
    await rm(path.join(directory, 'dist'), { recursive: true, force: true });
  }
  await run('pnpm', ['run', 'build'], { cwd: REPO });

  await using scratch = await mkdtempDisposable(path.join(tmpdir(), 'pdfwright-packages-'));
  if (!path.relative(REPO, scratch.path).startsWith('..')) {
    throw new Error(`the consumer project ${scratch.path} must be outside the repository`);
  }

  const tarballs: Array<string> = [];
  for (const [index, { directory }] of packages.entries()) {
    const destination = path.join(scratch.path, 'tarballs', String(index));
    await run('pnpm', ['pack', '--pack-destination', destination], { cwd: directory });
    const packed = await readdir(destination);
    if (packed.length !== 1 || packed[0] === undefined) {
      throw new Error(`pnpm pack wrote ${String(packed.length)} files for ${directory}`);
    }
    tarballs.push(path.join(destination, packed[0]));
  }

  const consumer = path.join(scratch.path, 'consumer');
  await mkdir(consumer);
  await writeFile(path.join(consumer, 'package.json'), JSON.stringify({ name: 'consumer', private: true, type: 'module' }));
  // Offline with an empty cache, so a dependency the tarballs do not supply fails the install instead of coming from the registry.
  await run('npm', ['install', '--offline', '--cache', path.join(scratch.path, 'npm-cache'), '--ignore-scripts', '--no-audit', '--no-fund', ...tarballs], {
    cwd: consumer,
  });

  const failures: Array<string> = [];
  const expected: Record<string, Array<string>> = {};
  const typeFiles: Array<string> = [];
  for (const { directory, name, entries } of packages) {
    const installed = path.join(consumer, 'node_modules', ...name.split('/'));
    for (const target of await exportTargets(path.join(installed, 'package.json'))) {
      if (!existsSync(path.join(installed, target))) {
        failures.push(`${name}: the exports map names ${target}, which the tarball does not contain`);
      }
    }
    for (const { specifier, source } of entries) {
      const module: unknown = await import(path.join(directory, source));
      if (typeof module !== 'object' || module === null) {
        throw new Error(`${specifier}'s source entry did not load as a module`);
      }
      expected[specifier] = Object.keys(module).toSorted();
      const file = `types${String(typeFiles.length)}.ts`;
      await writeFile(
        path.join(consumer, file),
        typeConsumer(
          specifier,
          reExports(await readFile(path.join(directory, source), 'utf8')).map(({ name: exported }) => exported),
        ),
      );
      typeFiles.push(file);
    }
  }

  for (const [checker, command, args] of typeCheckers(typeFiles)) {
    try {
      await run(command, args, { cwd: consumer });
    } catch (error: unknown) {
      const output =
        typeof error === 'object' && error !== null && 'stdout' in error && 'stderr' in error ? `${String(error.stdout)}${String(error.stderr)}` : '';
      failures.push(`${checker}: the installed declarations do not type-check:\n${output}`);
    }
  }

  await writeFile(path.join(consumer, 'consumer.mjs'), consumerScript(Object.keys(expected)));
  const runtimes = [
    ['node', process.execPath, []],
    ['bun', path.join(BIN, 'bun'), []],
    ['deno', path.join(BIN, 'deno'), ['run', '--allow-read']],
  ] as const;
  for (const [runtime, command, args] of runtimes) {
    const want = JSON.stringify({ runtime, exports: expected, pageCount: 1, fixturePageCount: 1, sharedErrorClass: true });
    try {
      const { stdout } = await run(command, [...args, 'consumer.mjs'], { cwd: consumer });
      if (stdout.trim() !== want) {
        failures.push(`${runtime}: expected\n  ${want}\nbut the installed packages gave\n  ${stdout.trim()}`);
      }
    } catch (error: unknown) {
      failures.push(`${runtime}: the installed packages failed to load: ${error instanceof Error ? error.message : 'unknown error'}`);
    }
  }

  if (failures.length > 0) {
    console.error('The packed packages do not work as installed:');
    for (const failure of failures) {
      console.error(`  ${failure}`);
    }
    process.exitCode = 1;
    return;
  }
  console.log(
    `${packages.map(({ name }) => name).join(' and ')} install from their tarballs, type-check, and load under Node, Bun and Deno with the source entries' exports.`,
  );
};

await main();
