import type { LoadedDocument } from '../document/loadDocument.ts';
import type { PdfName, PdfReference } from '../object/pdfObject.ts';
import type { ResourceCopy } from './resourceCopies.ts';
import type { RewriteColorOptions } from './rewriteContent.ts';

import { pageContent } from '../content/pageContent.ts';
import { requireInternals } from '../document/documentInternals.ts';
import { ResourceLimitError } from '../error/resourceLimitError.ts';
import { ValidationError } from '../error/validationError.ts';
import { deflateStreamBytes } from '../flate/deflateStreamBytes.ts';
import { pdfName } from '../object/pdfObject.ts';
import { memoryStreamBytes } from '../object/streamBytes.ts';

import { combineContentStreams } from './combinedContent.ts';
import { deleteDiscarded } from './discardedObjects.ts';
import { chooseOverprintNames } from './overprintResources.ts';
import { pageResources } from './pageResources.ts';
import { replacePageContents } from './replacePageContents.ts';
import { ResourceCopies } from './resourceCopies.ts';
import { keptGlyphs, rewriteContentColors } from './rewriteContent.ts';
import { spaceCache } from './sourceSpace.ts';

interface PreparedPage {
  readonly reference: PdfReference;
  readonly encoded: Uint8Array;
  /** The Resources it is given, when its conversion adds overprint states or image XObjects. */
  readonly copy: ResourceCopy | undefined;
}

/** The operators of page content converted, those converted to black ink alone, and the overprint states added. */
export interface PageRewriteReport {
  readonly operators: number;
  readonly kOnly: number;
  readonly overprintAdjustments: number;
  readonly inlineImages: number;
}

const RESOURCES = pdfName('Resources').bytes;

const applyPreparedPages = (document: LoadedDocument, prepared: ReadonlyArray<PreparedPage>, options: RewriteColorOptions): void => {
  const internals = requireInternals(document);
  const discarded: Array<PdfReference> = [];
  const copies = new ResourceCopies(document, internals, options);
  for (const { copy } of prepared) {
    if (copy !== undefined) {
      copies.plan(copy);
    }
  }
  for (const item of prepared) {
    const page = document.get(item.reference);
    if (page.kind !== 'dictionary') {
      throw new ValidationError('page is not a dictionary');
    }
    for (const reference of replacePageContents(document, internals, page.entries, item.encoded)) {
      discarded.push(reference);
    }
    if (item.copy !== undefined) {
      const oldResources = page.entries.get(RESOURCES);
      if (oldResources?.kind === 'reference') {
        discarded.push(oldResources);
      }
      page.entries.set(RESOURCES, copies.write(item.copy));
    }
    document.set(item.reference, page);
  }
  deleteDiscarded(document, internals, discarded);
  internals.objects.requireFullRewrite('color-conversion');
};

/** Rewrites page colour operators, with `patternSpace` as `rewriteContentColors` takes it, then switches each changed page to one content stream. */
export const rewritePageColors = (document: LoadedDocument, options: RewriteColorOptions, patternSpace?: PdfName): PageRewriteReport => {
  const internals = requireInternals(document);
  const prepared: Array<PreparedPage> = [];
  let operators = 0;
  let kOnly = 0;
  let overprintAdjustments = 0;
  let inlineImages = 0;
  const cache = spaceCache();
  const glyphs = keptGlyphs();
  for (const { entry, entries: resources, key } of pageResources(internals)) {
    const content = pageContent(internals, entry);
    if (content.problems.length > 0) {
      throw new ValidationError(`page content cannot be converted: ${content.problems.map(problem => problem.detail).join('; ')}`, 'color-operator');
    }
    const decoded = combineContentStreams(content.streams);
    const names = chooseOverprintNames(document, resources);
    const rewritten = rewriteContentColors(document, memoryStreamBytes(decoded), { resources, options, overprintNames: names, patternSpace, cache, glyphs });
    if (rewritten.operators === 0 && rewritten.overprintAdjustments === 0) {
      continue;
    }
    if (rewritten.bytes.byteLength > internals.maxDecodedBytes) {
      throw new ResourceLimitError('max-decoded-bytes', `converted page content exceeds maxDecodedBytes (${String(internals.maxDecodedBytes)} bytes)`);
    }
    const overprint = rewritten.overprintAdjustments > 0 ? names : undefined;
    const images = rewritten.newInlineImages;
    prepared.push({
      reference: entry.reference,
      encoded: deflateStreamBytes(rewritten.bytes),
      copy: overprint === undefined && images.length === 0 ? undefined : { resources, identity: key, forms: [], overprint, images },
    });
    operators += rewritten.operators;
    kOnly += rewritten.kOnly;
    overprintAdjustments += rewritten.overprintAdjustments;
    inlineImages += rewritten.inlineImages;
  }
  if (prepared.length === 0) {
    return { operators, kOnly, overprintAdjustments, inlineImages };
  }
  applyPreparedPages(document, prepared, options);
  return { operators, kOnly, overprintAdjustments, inlineImages };
};
