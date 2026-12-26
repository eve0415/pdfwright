import type { LoadedDocument } from '../document/loadDocument.ts';
import type { PdfDirectObject, PdfName, PdfReference } from '../object/pdfObject.ts';
import type { ResourceCopy } from './resourceCopies.ts';
import type { RewriteColorOptions } from './rewriteContent.ts';

import { pageContent } from '../content/pageContent.ts';
import { internalsOf } from '../document/documentInternals.ts';
import { ResourceLimitError } from '../error/resourceLimitError.ts';
import { ValidationError } from '../error/validationError.ts';
import { deflateStreamBytes } from '../flate/deflateStreamBytes.ts';
import { PdfDictionaryEntries } from '../object/pdfDictionaryEntries.ts';
import { pdfName } from '../object/pdfObject.ts';
import { memoryStreamBytes } from '../object/streamBytes.ts';

import { combineContentStreams } from './combinedContent.ts';
import { deleteDiscarded } from './discardedObjects.ts';
import { chooseOverprintNames } from './overprintResources.ts';
import { pageResources } from './pageResources.ts';
import { ResourceCopies } from './resourceCopies.ts';
import { rewriteContentColors } from './rewriteContent.ts';
import { spaceCache } from './sourceSpace.ts';

interface PreparedPage {
  readonly reference: PdfReference;
  readonly encoded: Uint8Array;
  readonly oldContent: PdfDirectObject | undefined;
  /** The Resources it is given, when its conversion adds overprint states or image XObjects. */
  readonly copy: ResourceCopy | undefined;
}

export interface PageRewriteReport {
  readonly operators: number;
  readonly kOnly: number;
  readonly overprintAdjustments: number;
  readonly inlineImages: number;
}

const CONTENTS = pdfName('Contents').bytes;
const FILTER = pdfName('Filter').bytes;
const LENGTH = pdfName('Length').bytes;
const DECODE_PARMS = pdfName('DecodeParms').bytes;
const RESOURCES = pdfName('Resources').bytes;

const oldReferences = (document: LoadedDocument, contents: PdfDirectObject | undefined): Array<PdfReference> => {
  const result: Array<PdfReference> = [];
  if (contents?.kind === 'reference') {
    result.push(contents);
    const value = document.get(contents);
    if (value.kind === 'array') {
      for (const item of value.items) {
        if (item.kind === 'reference') {
          result.push(item);
        }
      }
    }
  } else if (contents?.kind === 'array') {
    for (const item of contents.items) {
      if (item.kind === 'reference') {
        result.push(item);
      }
    }
  }
  return result;
};

const applyPreparedPages = (document: LoadedDocument, prepared: ReadonlyArray<PreparedPage>): void => {
  const internals = internalsOf(document);
  if (internals === undefined) {
    throw new ValidationError('document internals are unavailable');
  }
  const discarded: Array<PdfReference> = [];
  const copies = new ResourceCopies(document, internals);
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
    const old = item.oldContent;
    discarded.push(...oldReferences(document, old));
    const first = old?.kind === 'reference' ? document.get(old) : undefined;
    const dictionary = first?.kind === 'stream' ? new PdfDictionaryEntries(first.dictionary.entries()) : new PdfDictionaryEntries();
    dictionary.set(FILTER, pdfName('FlateDecode'));
    dictionary.delete(DECODE_PARMS);
    dictionary.delete(LENGTH);
    const reference = document.object({ kind: 'stream', dictionary, data: item.encoded });
    page.entries.set(CONTENTS, reference);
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
  const internals = internalsOf(document);
  if (internals === undefined) {
    throw new ValidationError('document internals are unavailable');
  }
  const prepared: Array<PreparedPage> = [];
  let operators = 0;
  let kOnly = 0;
  let overprintAdjustments = 0;
  let inlineImages = 0;
  const cache = spaceCache();
  for (const { entry, entries: resources, key } of pageResources(internals)) {
    const content = pageContent(internals, entry);
    if (content.problems.length > 0) {
      throw new ValidationError(`page content cannot be converted: ${content.problems.map(problem => problem.detail).join('; ')}`, 'color-operator');
    }
    const decoded = combineContentStreams(content.streams);
    const names = chooseOverprintNames(document, resources);
    const rewritten = rewriteContentColors(document, memoryStreamBytes(decoded), { resources, options, overprintNames: names, patternSpace, cache });
    if (rewritten.operators === 0 && rewritten.overprintAdjustments === 0) {
      continue;
    }
    if (rewritten.bytes.byteLength > internals.maxDecodedBytes) {
      throw new ResourceLimitError('max-decoded-bytes', `converted page content exceeds maxDecodedBytes (${String(internals.maxDecodedBytes)} bytes)`);
    }
    const page = document.get(entry.reference);
    if (page.kind !== 'dictionary') {
      throw new ValidationError('page is not a dictionary');
    }
    const overprint = rewritten.overprintAdjustments > 0 ? names : undefined;
    const images = rewritten.newInlineImages;
    prepared.push({
      reference: entry.reference,
      encoded: deflateStreamBytes(rewritten.bytes),
      oldContent: page.entries.get(CONTENTS),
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
  applyPreparedPages(document, prepared);
  return { operators, kOnly, overprintAdjustments, inlineImages };
};
