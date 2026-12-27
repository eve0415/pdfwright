import type { LoadedDocument, LoadOptions } from '@pdfwright/core';
import type { RenderedPage, RenderWarning } from '@pdfwright/core/render';

import { glob, readFile } from 'node:fs/promises';
import path from 'node:path';

import { createBudget, loadDocument, ResourceLimitError } from '@pdfwright/core';
import { renderPage } from '@pdfwright/core/render';
import { describe, expect, it } from 'vitest';

import { smallMemoryLoadOptions, smallMemoryRenderOptions } from './smallMemoryExample.ts';

const REPO = path.join(import.meta.dirname, '../../../../..');

/** What drawing one page under one option set gave: its size, a digest of its pixels and its warnings, or the error it threw. */
type PageOutcome =
  | {
      readonly file: string;
      readonly page: number;
      readonly width: number;
      readonly height: number;
      readonly digest: string;
      readonly warnings: ReadonlyArray<RenderWarning>;
    }
  | { readonly file: string; readonly page: number; readonly error: unknown };

interface Measurement {
  readonly files: ReadonlyArray<string>;
  /** The pages of the files that load under both sets, drawn under the defaults and under the set, in the same order. */
  readonly defaults: ReadonlyArray<PageOutcome>;
  readonly set: ReadonlyArray<PageOutcome>;
  /** The processed bytes the set charges each page beyond what the defaults charge, for the pages where the two differ. */
  readonly extraCharges: ReadonlyArray<number>;
  /** The same, with each page drawn on a freshly loaded document. */
  readonly freshExtraCharges: ReadonlyArray<number>;
  /** How many pages were drawn on freshly loaded documents under each set. */
  readonly freshPages: number;
  /** The files that load under the defaults and not under the set, with the error the set throws. */
  readonly refusedBySet: ReadonlyMap<string, unknown>;
  /** The files that load under neither, with the name of the error each throws under the defaults and under the set. */
  readonly failUnderBoth: ReadonlyMap<string, readonly [string, string]>;
}

/** The PDFs committed to the repository: the test corpus, without the govdocs1 files fetched into a subdirectory, and the Illustrator-shaped fixtures. */
const committedPdfs = async (): Promise<Array<string>> => {
  const files = await Array.fromAsync(glob(['packages/core/test/corpus/*/*.pdf', 'tests/fixtures/illustrator-shaped/*.pdf'], { cwd: REPO }));
  return files.toSorted((left, right) => (left < right ? -1 : Number(left > right)));
};

const loaded = (input: Uint8Array, options: LoadOptions = {}): LoadedDocument | Error => {
  try {
    return loadDocument(input, options);
  } catch (error) {
    if (error instanceof Error) {
      return error;
    }
    throw error;
  }
};

const digest = async (page: RenderedPage): Promise<string> => new Uint8Array(await crypto.subtle.digest('SHA-256', page.rgba)).toHex();

// Draws every page in order on one document, so that what its caches keep from earlier pages is part of each page's charge, as it is for a caller drawing a whole file.
const drawPages = async (
  file: string,
  document: LoadedDocument,
  draw: (pageIndex: number) => RenderedPage,
): Promise<{ outcomes: Array<PageOutcome>; charges: Array<number> }> => {
  const outcomes: Array<PageOutcome> = [];
  const charges: Array<number> = [];
  for (let page = 0; page < document.pageCount; page++) {
    const budget = createBudget([document]);
    try {
      const drawn = budget.run(() => draw(page));
      outcomes.push({ file, page, width: drawn.width, height: drawn.height, digest: await digest(drawn), warnings: drawn.warnings });
    } catch (error) {
      outcomes.push({ file, page, error });
    }
    charges.push(budget.processedBytes.spent);
  }
  return { outcomes, charges };
};

// Draws each page on its own freshly loaded document, so that no earlier page's draw is part of its charge.
const chargeFreshPages = (
  input: Uint8Array,
  options: LoadOptions,
  draw: (document: LoadedDocument, pageIndex: number) => RenderedPage,
  pageCount: number,
): Array<number> =>
  Array.from({ length: pageCount }, (_, page) => {
    const document = loadDocument(input, options);
    const budget = createBudget([document]);
    budget.run(() => draw(document, page));
    return budget.processedBytes.spent;
  });

const measure = async (): Promise<Measurement> => {
  const files = await committedPdfs();
  const defaults: Array<PageOutcome> = [];
  const set: Array<PageOutcome> = [];
  const extraCharges: Array<number> = [];
  const freshExtraCharges: Array<number> = [];
  let freshPages = 0;
  const refusedBySet = new Map<string, unknown>();
  const failUnderBoth = new Map<string, readonly [string, string]>();
  for (const file of files) {
    const input = new Uint8Array(await readFile(path.join(REPO, file)));
    const underDefaults = loaded(input);
    const underSet = loaded(input, smallMemoryLoadOptions);
    if (underDefaults instanceof Error && underSet instanceof Error) {
      failUnderBoth.set(file, [underDefaults.name, underSet.name]);
    } else if (underSet instanceof Error) {
      refusedBySet.set(file, underSet);
    } else if (underDefaults instanceof Error) {
      throw new Error(`${file} loads under the set and not under the defaults`, { cause: underDefaults });
    } else {
      const drawnByDefaults = await drawPages(file, underDefaults, page => renderPage(underDefaults, page));
      const drawnBySet = await drawPages(file, underSet, page => renderPage(underSet, page, smallMemoryRenderOptions));
      defaults.push(...drawnByDefaults.outcomes);
      set.push(...drawnBySet.outcomes);
      extraCharges.push(...drawnBySet.charges.map((charge, page) => charge - (drawnByDefaults.charges[page] ?? 0)).filter(extra => extra !== 0));
      const freshByDefaults = chargeFreshPages(input, {}, (document, page) => renderPage(document, page), underDefaults.pageCount);
      const freshBySet = chargeFreshPages(
        input,
        smallMemoryLoadOptions,
        (document, page) => renderPage(document, page, smallMemoryRenderOptions),
        underSet.pageCount,
      );
      freshPages += freshBySet.length;
      freshExtraCharges.push(...freshBySet.map((charge, page) => charge - (freshByDefaults[page] ?? 0)).filter(extra => extra !== 0));
    }
  }
  return { files, defaults, set, extraCharges, freshExtraCharges, freshPages, refusedBySet, failUnderBoth };
};

let measurement: Promise<Measurement> | undefined;
const measured = (): Promise<Measurement> => (measurement ??= measure());

// The paragraph of docs/rendering.md that states what the corpus gives under the set.
const corpusParagraph = async (): Promise<string> => {
  const guide = await readFile(path.join(REPO, 'docs/rendering.md'), 'utf8');
  const heading = '### What the set refuses or degrades\n\n';
  const start = guide.indexOf(heading);
  if (start === -1) {
    throw new Error(`docs/rendering.md has no heading ${heading.trim()}`);
  }
  const body = guide.slice(start + heading.length);
  return body.slice(0, body.indexOf('\n'));
};

const grouped = new Intl.NumberFormat('en-US');

describe('the small-memory set on the committed corpus', { timeout: 120_000 }, () => {
  it('draws the pages that load under both sets with identical pixels and warnings', async () => {
    const { defaults, set } = await measured();
    expect(set).toStrictEqual(defaults);
    // Warnings that most pages carry make their parity a check, not an agreement on empty lists.
    expect(defaults.filter(page => 'warnings' in page && page.warnings.length > 0).length).toBeGreaterThan(defaults.length / 2);
    expect(defaults.filter(page => 'error' in page)).toStrictEqual([]);
  });

  it('refuses at load only the lexer test whose arrays nest past the set', async () => {
    const { refusedBySet } = await measured();
    expect([...refusedBySet.keys()]).toStrictEqual(['packages/core/test/corpus/qpdf/weird-tokens.pdf']);
    const refusal = refusedBySet.get('packages/core/test/corpus/qpdf/weird-tokens.pdf');
    expect(refusal).toBeInstanceOf(ResourceLimitError);
    expect(refusal).toStrictEqual(expect.objectContaining({ reason: 'max-nesting' }));
  });

  it('fails to load the same files with the same errors under both sets', async () => {
    const { failUnderBoth } = await measured();
    expect(Object.fromEntries(failUnderBoth)).toStrictEqual({
      'packages/core/test/corpus/cabinet/encryption_nocopy.pdf': ['EncryptedDocumentError', 'EncryptedDocumentError'],
      'packages/core/test/corpus/cabinet/encryption_openpassword.pdf': ['EncryptedDocumentError', 'EncryptedDocumentError'],
      'packages/core/test/corpus/qpdf/V4-aes.pdf': ['EncryptedDocumentError', 'EncryptedDocumentError'],
      'packages/core/test/corpus/qpdf/bad1.pdf': ['ParseError', 'ParseError'],
      'packages/core/test/corpus/qpdf/duplicate-page-inherited.pdf': ['ParseError', 'ParseError'],
      'packages/core/test/corpus/qpdf/encrypted-40-bit-R3.pdf': ['EncryptedDocumentError', 'EncryptedDocumentError'],
      'packages/core/test/corpus/safedocs/Dialect-DictIsStream.pdf': ['ParseError', 'ParseError'],
    });
  });

  it('states the measured figures in the guide', async () => {
    const { files, defaults, extraCharges, freshExtraCharges, freshPages, failUnderBoth } = await measured();
    const loadingUnderBoth = new Set(defaults.map(page => page.file));
    const paragraph = await corpusParagraph();
    expect(paragraph).toContain(`Of the ${grouped.format(files.length)} PDFs committed to the repository`);
    expect(paragraph).toContain(
      `the ${grouped.format(loadingUnderBoth.size)} that load under the defaults and under the set, ${grouped.format(defaults.length)} pages, draw identical pixels and warnings under both.`,
    );
    expect(paragraph).toContain(
      `The set charges ${grouped.format(extraCharges.length)} of those pages ${grouped.format(Math.min(...extraCharges))} to ${grouped.format(Math.max(...extraCharges))} more processed bytes when each set draws every page in page order on one loaded document`,
    );
    expect(freshPages).toBe(defaults.length);
    expect(freshExtraCharges).toStrictEqual([]);
    expect(paragraph).toContain('A page drawn on a freshly loaded document is charged the same under both.');
    expect(paragraph).toContain(`The other ${grouped.format(failUnderBoth.size)} fail to load under both.`);
  });
});
