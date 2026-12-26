// Checks what a consumer installs: packs every published package from a fresh build, installs the tarballs together into a project outside the repository, and imports every entry of each package there under Node, Bun and Deno.
// The entries are the subpaths the manifests' exports maps name, which must be the same in `exports` and `publishConfig.exports`; each runtime must see the same export names as each entry's source module, and must run one call into each package.
// Every name each source module exports must also type-check through the published declarations, each value in a value position, under Deno and under TypeScript's node16 and bundler resolutions, a tarball may hold only the files its exports maps, the modules they load and its files list name, and a built module must keep the copyright and modification notices of its source.

import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtempDisposable, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

import { missingNotices } from './packagedNotices.ts';
import { reExports, workspacePackages } from './packageEntries.ts';
import { typeCheckFailures, typeConsumer } from './typeConsumer.ts';

const REPO = path.dirname(import.meta.dirname);
const BIN = path.join(REPO, 'node_modules', '.bin');

const run = promisify(execFile);

// Every file under `directory`, relative to it with forward slashes.
const filesUnder = async (directory: string): Promise<Array<string>> =>
  (await readdir(directory, { recursive: true, withFileTypes: true }))
    .filter(entry => entry.isFile())
    .map(entry => path.relative(directory, path.join(entry.parentPath, entry.name)).split(path.sep).join('/'));

// The files a built module or declaration file loads through relative imports, and the files those load in turn, relative to the package; a declaration file's `./x.js` is `./x.d.ts`.
const importClosure = async (installed: string, targets: ReadonlyArray<string>): Promise<Set<string>> => {
  const reached = new Set<string>();
  const pending = [...targets];
  for (let current = pending.pop(); current !== undefined; current = pending.pop()) {
    if (reached.has(current) || !existsSync(path.join(installed, current))) {
      continue;
    }
    reached.add(current);
    const text = await readFile(path.join(installed, current), 'utf8');
    for (const match of text.matchAll(/\b(?:from|import)\s*\(?\s*["'](\.{1,2}\/[^"']+)["']/gu)) {
      const imported = path.posix.join(path.posix.dirname(current), match[1] ?? '');
      pending.push(current.endsWith('.d.ts') ? imported.replace(/\.js$/u, '.d.ts') : imported);
    }
  }
  return reached;
};

// The files of an installed package that neither its exports maps, the modules those load, nor the non-directory entries of its `files` list name; a file a build leaves that nothing names would ship unseen.
const unnamedFiles = async (installed: string, targets: ReadonlyArray<string>): Promise<Array<string>> => {
  const manifest: unknown = JSON.parse(await readFile(path.join(installed, 'package.json'), 'utf8'));
  const listed = typeof manifest === 'object' && manifest !== null && 'files' in manifest && Array.isArray(manifest.files) ? manifest.files : [];
  const named = await importClosure(
    installed,
    targets.map(target => path.posix.normalize(target)),
  );
  named.add('package.json');
  for (const file of listed) {
    if (typeof file === 'string') {
      named.add(path.posix.normalize(file));
    }
  }
  return (await filesUnder(installed)).filter(file => !named.has(file)).toSorted();
};

// The notices that the source modules of a package hold and the modules built from them lack, each with its built file; the build writes `src/x.ts` to `dist/x.js`.
const droppedNotices = async (directory: string, installed: string): Promise<Array<string>> => {
  const dropped: Array<string> = [];
  for (const file of (await filesUnder(installed)).filter(name => name.startsWith('dist/') && name.endsWith('.js')).toSorted()) {
    const source = path.join(directory, file.replace(/^dist\/(.*)\.js$/u, 'src/$1.ts'));
    // Without its source a module's notices are unknown, so a build that merges or renames modules fails here instead of passing unchecked.
    const notices = missingNotices(await readFile(source, 'utf8'), await readFile(path.join(installed, file), 'utf8'));
    dropped.push(...notices.map(notice => `${file}: ${notice}`));
  }
  return dropped;
};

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

// Runs in the consumer project with no type stripping, so it is plain JavaScript; it prints the runtime it ran in, each entry's export names, the page count of an Illustrator PDF and of a fixture PDF read back with the core package, whether a fixture builder refusal is the main entry's error class, the size of a rendered page and whether its PNG decodes to the samples the page paints, and whether a render limit error is the main entry's error class.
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
const { buildPdf, streamBody } = await import('@pdfwright/core/testing');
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
  sharedErrorClass = error instanceof InvalidArgumentError && error.buildReason === 'classic-object-streams';
}
const { ResourceLimitError } = await import('@pdfwright/core');
const { decodePng } = await import('@pdfwright/core/codec');
const { encodePng, renderPage } = await import('@pdfwright/core/render');
// A 10 by 10 point page with a blue rectangle over its top left 4 by 5 points, drawn at one pixel a point.
const painted = loadDocument(buildPdf([{
  xref: 'classic',
  objects: [
    { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
    { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
    { number: 3, body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 10 10]/Contents 4 0 R>>' },
    { number: 4, body: streamBody('', '0 0 1 rg 0 5 4 5 re f') },
  ],
  trailer: '/Root 1 0 R',
}]).bytes);
const page = renderPage(painted, 0, { size: { kind: 'resolution', pixelsPerInch: 72 } });
const png = decodePng(encodePng(page));
const expectedSamples = Array.from({ length: 100 }, (_, pixel) => (pixel % 10 < 4 && pixel < 50 ? [0, 0, 255] : [255, 255, 255])).flat();
const rendered = [page.width, page.height, png.colorType, png.samples.length === expectedSamples.length && expectedSamples.every((value, index) => png.samples[index] === value)];
let renderErrorClass = false;
try {
  renderPage(painted, 0, { maxPixels: 0 });
} catch (error) {
  renderErrorClass = error instanceof ResourceLimitError && error.reason === 'max-render-pixels';
}
console.log(JSON.stringify({ runtime, exports, pageCount, fixturePageCount, sharedErrorClass, rendered, renderErrorClass }));
`;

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
    const targets = await exportTargets(path.join(installed, 'package.json'));
    for (const target of targets) {
      if (!existsSync(path.join(installed, target))) {
        failures.push(`${name}: the exports map names ${target}, which the tarball does not contain`);
      }
    }
    for (const file of await unnamedFiles(installed, targets)) {
      failures.push(`${name}: the tarball holds ${file}, which neither the exports map, the modules it loads, nor the files list names`);
    }
    for (const notice of await droppedNotices(directory, installed)) {
      failures.push(`${name}: the tarball lacks a notice of its source in ${notice}`);
    }
    for (const { specifier, source } of entries) {
      const module: unknown = await import(path.join(directory, source));
      if (typeof module !== 'object' || module === null) {
        throw new Error(`${specifier}'s source entry did not load as a module`);
      }
      expected[specifier] = Object.keys(module).toSorted();
      const file = `types${String(typeFiles.length)}.ts`;
      await writeFile(path.join(consumer, file), typeConsumer(specifier, reExports(await readFile(path.join(directory, source), 'utf8'))));
      typeFiles.push(file);
    }
  }

  failures.push(...(await typeCheckFailures(consumer, typeFiles)));

  await writeFile(path.join(consumer, 'consumer.mjs'), consumerScript(Object.keys(expected)));
  const runtimes = [
    ['node', process.execPath, []],
    ['bun', path.join(BIN, 'bun'), []],
    ['deno', path.join(BIN, 'deno'), ['run', '--allow-read']],
  ] as const;
  for (const [runtime, command, args] of runtimes) {
    const want = JSON.stringify({
      runtime,
      exports: expected,
      pageCount: 1,
      fixturePageCount: 1,
      sharedErrorClass: true,
      rendered: [10, 10, 'rgb', true],
      renderErrorClass: true,
    });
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
