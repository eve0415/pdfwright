import type { DocumentInternals } from '../document/documentInternals.ts';
import type { PageEntry } from '../document/pageTree.ts';
import type { StreamBytes } from '../object/streamBytes.ts';
import type { InspectWarningReason } from './inspectWarning.ts';

import { ResourceLimitError } from '../error/resourceLimitError.ts';
import { decodedBytesOrError } from '../font/fontValues.ts';
import { pdfName } from '../object/pdfObject.ts';

import { unreadable } from './unreadable.ts';

const CONTENTS = pdfName('Contents').bytes;

/** Why a page's Contents, or one of its streams, could not be read, with the reason of the error behind it where that error carries one. */
export interface ContentProblem {
  readonly detail: string;
  readonly reason?: InspectWarningReason;
}

/** A page's decoded content streams, and why any of them could not be read. */
export interface PageContent {
  readonly streams: ReadonlyArray<StreamBytes>;
  /** The index in the Contents array of each stream read. */
  readonly indexes: ReadonlyArray<number>;
  readonly problems: ReadonlyArray<ContentProblem>;
}

const problem = (detail: string, reason: InspectWarningReason | undefined): ContentProblem => (reason === undefined ? { detail } : { detail, reason });

const label = (index: number): string => `content stream ${String(index)}`;

/**
 * Decodes the streams of a page's Contents entry, a stream or an array of streams (ISO 32000-1:2008, 7.7.3.3, Table 30), in order.
 * An item that cannot be read, is not a stream or cannot be decoded is left out and reported, and the items after it are still read (7.8.2); a null item, or a reference to a missing object, is skipped without a report (7.3.10).
 * Together the streams are held under the document's maxDecodedBytes, past which ResourceLimitError is thrown.
 */
export const pageContent = (document: DocumentInternals, page: PageEntry): PageContent => {
  const problems: Array<ContentProblem> = [];
  const streams: Array<StreamBytes> = [];
  const indexes: Array<number> = [];
  try {
    const dictionary = document.objects.resolve(page.reference.objectNumber, page.reference.generation);
    const contents = dictionary.kind === 'dictionary' ? document.objects.deref(dictionary.entries.get(CONTENTS)) : undefined;
    const items = contents?.kind === 'array' ? contents.items : [dictionary.kind === 'dictionary' ? dictionary.entries.get(CONTENTS) : undefined];
    let total = 0;
    for (const [index, item] of items.entries()) {
      let stream;
      try {
        stream = document.objects.deref(item);
      } catch (error: unknown) {
        if (!unreadable(error)) {
          throw error;
        }
        // 7.8.2: the page's content is the concatenation of its streams, so one that cannot be read leaves the others to be read.
        problems.push(problem(`${label(index)} cannot be read: ${error.message}`, error.reason));
        continue;
      }
      // 7.3.10: a reference to a missing object is a reference to null, which contributes no content.
      if (stream === undefined || stream.kind === 'null') {
        continue;
      }
      if (stream.kind !== 'stream') {
        problems.push({ detail: `${label(index)} cannot be read: ${label(index)} is not a stream` });
        continue;
      }
      const data = decodedBytesOrError(document, stream);
      if (unreadable(data)) {
        problems.push(problem(`${label(index)} cannot be read: ${data.message}`, data.reason));
        continue;
      }
      total += data.byteLength;
      if (total > document.maxDecodedBytes) {
        throw new ResourceLimitError(
          'max-decoded-bytes',
          `the content of a page decodes to more than maxDecodedBytes (${String(document.maxDecodedBytes)} bytes)`,
        );
      }
      streams.push(data);
      indexes.push(index);
    }
  } catch (error: unknown) {
    if (!unreadable(error)) {
      throw error;
    }
    problems.push(problem(`the page's Contents cannot be read: ${error.message}`, error.reason));
  }
  return { streams, indexes, problems };
};
