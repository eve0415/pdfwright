import { mkdtempDisposable, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { rolldown } from 'rolldown';
import { describe, expect, it } from 'vitest';

import { workspacePackages } from './packageEntries.ts';
import { isTestSupport } from './sourceSyntax.ts';

const ROOT = path.dirname(import.meta.dirname);
const SOURCE = path.join(ROOT, 'packages', 'core', 'src');
const EMBED = `${path.join(SOURCE, 'font', 'embed')}${path.sep}`;
const PLACE = `${path.join(SOURCE, 'place')}${path.sep}`;
const LINE_BREAK = `${path.join(SOURCE, 'font', 'lineBreak')}${path.sep}`;

// The calls a caller makes without embedding a font: loading, creating, reading text and fonts, and reading a font file.
const ROOTS = {
  loadDocument: 'document/loadDocument.ts',
  createDocument: 'document/pdfDocument.ts',
  extractText: 'inspect/text/extractText.ts',
  listFonts: 'inspect/fonts/listFonts.ts',
  parseOpenTypeFont: 'font/fontFile/parseOpenTypeFont.ts',
} as const;

// The CMap name only the font writer emits, as a marker of its code in a bundle.
const MARKER = 'Adobe-Identity-UCS';

// A range of the Line_Break table, which only line breaking holds, as a marker of the table in a bundle.
const LINE_BREAK_MARKER = '30FC;30FC;CJ';

// A range of the grapheme break table, which only grapheme cluster segmentation holds, as a marker of the table in a bundle.
const GRAPHEME_BREAK_MARKER = '600;605;PP';

interface Bundled {
  /** Every module the bundler loaded for the export, by absolute path: what its static and dynamic imports reach, whether or not tree shaking keeps their code. */
  readonly modules: ReadonlyArray<string>;
  readonly code: string;
}

// A consumer's bundle of one export, or of every export when the name is `*`, and the module graph the bundler built for it.
const bundled = async (name: string, module: string): Promise<Bundled> => bundledFile(name, path.join(SOURCE, module));

// As bundled, for a module named by its absolute path.
const bundledFile = async (name: string, file: string): Promise<Bundled> => {
  await using directory = await mkdtempDisposable(path.join(tmpdir(), 'pdfwright-reachability-'));
  const entry = path.join(directory.path, 'entry.ts');
  await writeFile(entry, `export ${name === '*' ? '*' : `{ ${name} }`} from ${JSON.stringify(file)};\n`);
  const modules: Array<string> = [];
  const bundle = await rolldown({
    input: entry,
    logLevel: 'silent',
    plugins: [
      {
        name: 'record-modules',
        load: id => {
          modules.push(path.normalize(id.replace(/\?.*$/u, '')));
          return null;
        },
      },
    ],
  });
  const { output } = await bundle.generate({ format: 'esm' });
  await bundle.close();
  return { modules, code: output.map(chunk => (chunk.type === 'chunk' ? chunk.code : '')).join('\n') };
};

describe('font writer reachability', () => {
  it.each(Object.entries(ROOTS))(
    'keeps font/embed, line breaking and the page copier in place out of the module graph and the bundle of %s',
    async (name, module) => {
      const { modules, code } = await bundled(name, module);
      // The graph is the one the bundler walked: every root reaches the error classes.
      expect(modules).toContain(path.join(SOURCE, 'error', 'pdfwrightError.ts'));
      expect(modules.filter(file => file.startsWith(EMBED))).toStrictEqual([]);
      expect(modules.filter(file => file.startsWith(LINE_BREAK))).toStrictEqual([]);
      expect(modules.filter(file => file.startsWith(PLACE))).toStrictEqual([]);
      expect(code.includes(MARKER)).toBe(false);
      expect(code.includes(LINE_BREAK_MARKER)).toBe(false);
    },
  );

  it('reaches the page copier through the main entry of each package and no subpath', async () => {
    const entries = (await workspacePackages(ROOT)).flatMap(workspace =>
      workspace.entries.map(entry => [entry.specifier, path.join(workspace.directory, entry.source)] as const),
    );
    const reached = [];
    for (const [specifier, file] of entries) {
      const { modules } = await bundledFile('*', file);
      reached.push([specifier, modules.includes(file), modules.filter(module => module.startsWith(PLACE)).toSorted()]);
    }
    expect(reached).toStrictEqual(
      entries.map(([specifier]) => [
        specifier,
        true,
        ['@pdfwright/core', '@pdfwright/illustrator'].includes(specifier)
          ? [
              'copyPage.ts',
              'filterLayers.ts',
              'groupValue.ts',
              'layerArray.ts',
              'layerPlan.ts',
              'layerResources.ts',
              'mergeOptionalContent.ts',
              'oncePerObject.ts',
              'placePage.ts',
              'placementHost.ts',
              'resourceCopies.ts',
              'resourceNames.ts',
              'resourceObjects.ts',
              'selectedLayers.ts',
              'unfilteredStreams.ts',
            ]
              .map(file => path.join(PLACE, file))
              .toSorted()
          : [],
      ]),
    );
  });

  it('bundles the page copier only when placePage is imported from the main entry', async () => {
    const placement = await bundled('placePage', 'index.ts');
    const loading = await bundled('loadDocument', 'index.ts');
    expect(placement.modules).toContain(path.join(PLACE, 'copyPage.ts'));
    expect([placement.code.includes('max-copied-objects'), loading.code.includes('max-copied-objects'), loading.code.includes(MARKER)]).toStrictEqual([
      true,
      false,
      false,
    ]);
  });

  // The ends of inline images are found with the readers of the filters' end-of-data markers, whose modules hold their decoders too.
  it('keeps readContentOperations to the lexer and parser, the content reader and the ends of encoded data, without the interpreter, a document or a decode of filter chains', async () => {
    const { modules } = await bundled('readContentOperations', 'parse/contentOperations.ts');
    const reached = modules.filter(file => file.startsWith(SOURCE)).map(file => path.relative(SOURCE, file).split(path.sep).join('/'));
    expect(new Set(reached.map(file => file.split('/')[0]))).toStrictEqual(new Set(['bytes', 'error', 'filter', 'flate', 'object', 'parse', 'warning']));
    expect(reached.filter(file => /^(?:filter|parse)\//u.test(file)).toSorted()).toStrictEqual([
      'filter/ascii85.ts',
      'filter/lzw.ts',
      'filter/runLength.ts',
      'parse/contentOperations.ts',
      'parse/inlineImageData.ts',
      'parse/inlineImageParameters.ts',
      'parse/lexer.ts',
      'parse/loadWarning.ts',
      'parse/numberSpelling.ts',
      'parse/parseObject.ts',
      'parse/windowEndError.ts',
    ]);
  });

  it('bundles the line break table only when lineBreaks is imported from the main entry', async () => {
    const breaking = await bundled('lineBreaks', 'index.ts');
    const loading = await bundled('loadDocument', 'index.ts');
    expect(breaking.modules).toContain(path.join(LINE_BREAK, 'lineBreakProperties.ts'));
    expect([breaking.code.includes(LINE_BREAK_MARKER), loading.code.includes(LINE_BREAK_MARKER)]).toStrictEqual([true, false]);
  });

  it('bundles the grapheme break table with wrapText and keeps it out of the bundles of lineBreaks and loadDocument', async () => {
    const segmenting = await bundled('graphemeClusterBoundaries', 'font/lineBreak/graphemeClusters.ts');
    const wrapping = await bundled('wrapText', 'index.ts');
    const breaking = await bundled('lineBreaks', 'index.ts');
    const loading = await bundled('loadDocument', 'index.ts');
    expect(segmenting.modules).toContain(path.join(LINE_BREAK, 'graphemeBreakProperties.ts'));
    expect([segmenting.code, wrapping.code, breaking.code, loading.code].map(code => code.includes(GRAPHEME_BREAK_MARKER))).toStrictEqual([
      true,
      true,
      false,
      false,
    ]);
  });

  it('finds the interpreter in the module graph of extractText', async () => {
    const { modules } = await bundled('extractText', 'inspect/text/extractText.ts');
    expect(modules).toContain(path.join(SOURCE, 'content', 'interpreter.ts'));
  });

  it('finds font/embed in the module graph and the bundle of embedFont', async () => {
    const { modules, code } = await bundled('embedFont', 'font/embed/embedFont.ts');
    expect(modules).toContain(path.join(EMBED, 'toUnicodeCMap.ts'));
    expect(code.includes(MARKER)).toBe(true);
  });
});

// A refusal only the fixture builder throws, as a marker of its code in a bundle.
const BUILDER_MARKER = 'which a cross-reference entry cannot hold';

// The modules of the core package's source a bundle loaded, relative to its src directory.
const sourceModules = (files: ReadonlyArray<string>): Array<string> =>
  files.flatMap(file => (file.startsWith(`${SOURCE}${path.sep}`) ? [path.relative(SOURCE, file).split(path.sep).join('/')] : [])).toSorted();

const PACKAGES = await workspacePackages(ROOT);

// Every export of every package but the one that publishes the fixture builder, so that a new subpath is checked as soon as an exports map names it.
const SHIPPED = PACKAGES.flatMap(({ directory, entries }) =>
  entries
    .filter(({ specifier }) => specifier !== '@pdfwright/core/testing')
    .map(({ specifier, source }) => ({ specifier, file: path.join(directory, source) })),
);

// The fixture builder's entry, and the modules of the `testing/` directories of each package.
const isTestFile = (file: string): boolean =>
  file === path.join(SOURCE, 'testing.ts') ||
  PACKAGES.some(({ directory }) => {
    const source = path.join(directory, 'src') + path.sep;
    return file.startsWith(source) && isTestSupport(file.slice(source.length).split(path.sep).join('/'));
  });

describe('fixture builder reachability', () => {
  it('bundles the testing entry from the builder, the error classes and Flate compression with its input check only', async () => {
    const { modules, code } = await bundled('*', 'testing.ts');
    expect(sourceModules(modules)).toStrictEqual([
      'bytes/fixedBytes.ts',
      'bytes/isUint8Array.ts',
      'error/allocation.ts',
      'error/invalidArgumentError.ts',
      'error/pdfwrightError.ts',
      'error/resourceLimitError.ts',
      'flate/adler32.ts',
      'flate/bitWriter.ts',
      'flate/deflate.ts',
      'flate/deflateBlock.ts',
      'flate/huffmanEncoder.ts',
      'flate/lz77.ts',
      'flate/tables.ts',
      'testing.ts',
      'testing/buildPdfError.ts',
      'testing/pdfBuilder.ts',
    ]);
    expect(code.includes(BUILDER_MARKER)).toBe(true);
  });

  it.each(SHIPPED)('keeps the builder and test support out of the module graph and the bundle of $specifier', async ({ file }) => {
    const { modules, code } = await bundledFile('*', file);
    // The entry itself shows that the bundler walked the graph from it.
    expect(modules).toContain(file);
    expect(modules.filter(module => isTestFile(module))).toStrictEqual([]);
    expect(code.includes(BUILDER_MARKER)).toBe(false);
  });
});

it('keeps encoded image validation out of loadDocument', async () => {
  const { modules, code } = await bundled('loadDocument', ROOTS.loadDocument);
  expect(sourceModules(modules).filter(file => file === 'document/encodedImage.ts')).toStrictEqual([]);
  expect(
    modules
      .map(file => path.relative(SOURCE, file))
      .filter(file => /^(?:save|write)\//u.test(file))
      .toSorted(),
  ).toStrictEqual([
    'save/emitter.ts',
    'save/fileFrame.ts',
    'save/fullRewrite.ts',
    'save/incrementalSave.ts',
    'save/mergeSerialize.ts',
    'save/objectStreamWriter.ts',
    'save/originalValue.ts',
    'save/producedStream.ts',
    'save/savedPdf.ts',
    'save/trailerCopy.ts',
    'save/xrefWriter.ts',
  ]);
  expect(code).toMatch(/\bencodedStream\(reference\) \{/u);
  expect(code).toMatch(/\bdecodeStream\(reference, options/u);
});

it('keeps JPEG, inflate and predictor validation out of created documents', async () => {
  const { modules } = await bundled('createDocument', ROOTS.createDocument);
  expect(
    sourceModules(modules).filter(
      file => file.startsWith('jpeg/') || file === 'document/encodedImage.ts' || file === 'flate/inflate.ts' || file === 'filter/predictor.ts',
    ),
  ).toStrictEqual([]);
});

it('keeps JPEG decoding, inflate and predictor validation out of raw image preparation imported from the package entry', async () => {
  // Messages that only the JPEG decoder, inflate, the predictor and encoded image validation throw, as markers of their code in a bundle.
  const markers = ['JPEG decoding exceeds maxDecodeSteps', 'invalid backward distance', 'unknown PNG predictor tag', 'undefined image predictor'];
  const raw = await bundled('prepareImage', 'index.ts');
  expect(raw.code).toContain('image sample length does not match dimensions and colour space');
  expect(markers.filter(marker => raw.code.includes(marker))).toStrictEqual([]);
  const jpeg = await bundled('prepareJpegImage', 'index.ts');
  expect(markers.filter(marker => jpeg.code.includes(marker))).toStrictEqual(markers);
});
