import type { DocumentInternals } from '../document/documentInternals.ts';
import type { PageEntry } from '../document/pageTree.ts';
import type { PdfStream } from '../object/objectValues.ts';
import type { PdfDirectObject, PdfReference } from '../object/pdfObject.ts';
import type { StreamBytes } from '../object/streamBytes.ts';
import type { HeldAccount } from '../operation/heldBytes.ts';
import type { InspectWarning, InspectWarningReason } from './inspectWarning.ts';

import { holdDocument, nestHeld } from '../document/documentHeld.ts';
import { readDecodedStream } from '../document/loadedStreams.ts';
import { InvalidArgumentError } from '../error/invalidArgumentError.ts';
import { ResourceLimitError } from '../error/resourceLimitError.ts';
import { unreadable } from '../error/unreadable.ts';
import { decodedBytesOrError } from '../filter/readStream.ts';
import { pdfName, pdfReference } from '../object/pdfObject.ts';
import { HeldBytes } from '../operation/heldBytes.ts';
import { truncatedDetail } from '../warning/warningText.ts';

import { InspectWarnings, MAX_INSPECT_WARNINGS, inspectWarning } from './inspectWarning.ts';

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

const pageLimitError = (maxDecodedBytes: number): ResourceLimitError =>
  new ResourceLimitError('max-decoded-bytes', `the content of a page decodes to more than maxDecodedBytes (${String(maxDecodedBytes)} bytes)`);

const notAStream = (index: number): string => `${label(index)} cannot be read: ${label(index)} is not a stream`;

type ContentReport = (detail: string, reason?: InspectWarningReason) => void;

// An item of a page's Contents that is a stream, with its position in the array, 0 for a Contents that is a single stream.
interface ContentItem {
  readonly index: number;
  readonly item: PdfDirectObject | undefined;
  readonly stream: PdfStream;
}

// The items of a page's Contents entry, a stream or an array of streams (ISO 32000-1:2008, 7.7.3.3, Table 30), or none, giving `report` why, when the entry cannot be read.
const contentsOf = (document: DocumentInternals, page: PageEntry, report: ContentReport): ReadonlyArray<PdfDirectObject | undefined> => {
  try {
    const dictionary = document.objects.resolve(page.reference.objectNumber, page.reference.generation);
    const entry = dictionary.kind === 'dictionary' ? dictionary.entries.get(CONTENTS) : undefined;
    const contents = document.objects.deref(entry);
    return contents?.kind === 'array' ? contents.items : [entry];
  } catch (error: unknown) {
    if (!unreadable(error)) {
      throw error;
    }
    report(`the page's Contents cannot be read: ${error.message}`, error.reason);
    return [];
  }
};

// The streams that items of a page's Contents name, in order, giving `report` why an item cannot be read.
const contentItems = function* (
  document: DocumentInternals,
  items: ReadonlyArray<PdfDirectObject | undefined>,
  report: ContentReport,
): Generator<ContentItem, void> {
  for (const [index, item] of items.entries()) {
    let stream;
    try {
      stream = document.objects.deref(item);
    } catch (error: unknown) {
      if (!unreadable(error)) {
        throw error;
      }
      // 7.8.2: the page's content is the concatenation of its streams, so one that cannot be read leaves the others to be read.
      report(`${label(index)} cannot be read: ${error.message}`, error.reason);
      continue;
    }
    // 7.3.10: a reference to a missing object is a reference to null, which contributes no content.
    if (stream === undefined || stream.kind === 'null') {
      continue;
    }
    if (stream.kind !== 'stream') {
      report(notAStream(index));
      continue;
    }
    yield { index, item, stream };
  }
};

/**
 * Decodes the content streams that items of a Contents array name, in order.
 * An item that cannot be read, is not a stream or cannot be decoded is left out and reported, and the items after it are still read (7.8.2); a null item, or a reference to a missing object, is skipped without a report (7.3.10).
 * Together the streams are held under the document's maxDecodedBytes, past which ResourceLimitError is thrown.
 */
export const decodeContentItems = (document: DocumentInternals, items: ReadonlyArray<PdfDirectObject | undefined>): PageContent => {
  const problems: Array<ContentProblem> = [];
  const streams: Array<StreamBytes> = [];
  const indexes: Array<number> = [];
  let total = 0;
  for (const { index, stream } of contentItems(document, items, (detail, reason) => problems.push(problem(detail, reason)))) {
    const data = decodedBytesOrError(document, stream);
    if (unreadable(data)) {
      problems.push(problem(`${label(index)} cannot be read: ${data.message}`, data.reason));
      continue;
    }
    total += data.byteLength;
    if (total > document.maxDecodedBytes) {
      throw pageLimitError(document.maxDecodedBytes);
    }
    streams.push(data);
    indexes.push(index);
  }
  return { streams, indexes, problems };
};

/** Decodes the streams of a page's Contents entry, a stream or an array of streams (ISO 32000-1:2008, 7.7.3.3, Table 30), as decodeContentItems decodes them. */
export const pageContent = (document: DocumentInternals, page: PageEntry): PageContent => {
  const problems: Array<ContentProblem> = [];
  const items = contentsOf(document, page, (detail, reason) => problems.push(problem(detail, reason)));
  return problems.length > 0 ? { streams: [], indexes: [], problems } : decodeContentItems(document, items);
};

/** A page's content streams decoded into arrays of the caller's own, with why any item of its Contents was left out. */
export interface PageContentStreams {
  /** The streams read, in the order of the Contents entry: `index` is the stream's position in the Contents array, 0 for a Contents that is a single stream, `reference` the stream object, and `data` the decoded bytes, which can be changed without affecting the document or another read. */
  readonly streams: ReadonlyArray<{ readonly index: number; readonly reference: PdfReference; readonly data: Uint8Array<ArrayBuffer> }>;
  /** A `content-unreadable` warning for each item that cannot be read, is not a stream or cannot be decoded, with the `reason` of the error behind it where that error carries one; past 1,024, the rest are counted in one `warnings-truncated` warning. */
  readonly warnings: ReadonlyArray<InspectWarning>;
}

// A per-call limit, a non-negative safe integer when given.
const optionalCount = (value: unknown, name: string): number | undefined => {
  if (value !== undefined && (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0)) {
    throw new InvalidArgumentError(`${name} must be a non-negative safe integer`, 'stream-options');
  }
  return value;
};

/**
 * Decodes the streams of a page's Contents entry, as LoadedPage.contentStreams does, each into an array of the caller's own, read by the rule `pageContent` reads them by (ISO 32000-1:2008, 7.7.3.3, Table 30, 7.8.2 and 7.3.10).
 * Each stream is decoded as LoadedDocument.decodeStream decodes it, with the allowance the streams before it leave of the smaller of the document's maxDecodedBytes and `options.maxDecodedBytes`, so that a stream past that total is refused inside its decode. Under the smaller of `options.maxHeldBytes` and the document's own cap, the call runs one held-bytes ledger, in which each entry already returned stays counted, its array's bytes and a fixed figure for its objects, while the streams after it decode (CWE-770).
 */
export const readPageContentStreams = (document: DocumentInternals, page: PageEntry, options: unknown = {}): PageContentStreams => {
  if (options === null || typeof options !== 'object') {
    throw new InvalidArgumentError('content stream options must be an object', 'stream-options');
  }
  const byteLimit = optionalCount('maxDecodedBytes' in options ? options.maxDecodedBytes : undefined, 'maxDecodedBytes');
  const heldLimit = optionalCount('maxHeldBytes' in options ? options.maxHeldBytes : undefined, 'maxHeldBytes');
  const maxDecodedBytes = Math.min(byteLimit ?? Number.POSITIVE_INFINITY, document.maxDecodedBytes);
  const maxHeldBytes = Math.min(heldLimit ?? Number.POSITIVE_INFINITY, document.maxHeldBytes);
  const held = new HeldBytes(
    maxHeldBytes === Number.POSITIVE_INFINITY ? undefined : { maxBytes: maxHeldBytes, reason: 'max-held-bytes', call: 'contentStreams' },
  );
  const unnest = nestHeld(document, held);
  try {
    if (!held.limited) {
      return readStreams(document, page, maxDecodedBytes, undefined);
    }
    const release = holdDocument(document, held);
    const kept = held.account('The decoded content streams');
    try {
      return readStreams(document, page, maxDecodedBytes, kept);
    } finally {
      // The arrays the caller receives are given back as the call ends.
      kept.release(kept.rawBytes);
      release();
    }
  } finally {
    unnest();
  }
};

/** What each stream the call returns is counted at beside its array's bytes, for its entry, its reference and the array's own objects: 320, above the at most 310 bytes an entry that 10,000 to 99,000 entries for empty streams held on Node 26, measured as heap used plus ArrayBuffers after a forced collection. */
const CONTENT_STREAM_ENTRY_HELD_BYTES = 320;

// Decodes each stream of the page's Contents under the total `maxDecodedBytes`, keeping each entry it returns counted in `kept` while the call runs, when it is given.
const readStreams = (document: DocumentInternals, page: PageEntry, maxDecodedBytes: number, kept: HeldAccount | undefined): PageContentStreams => {
  const warnings = new InspectWarnings();
  const streams: Array<PageContentStreams['streams'][number]> = [];
  const report = (detail: string, reason?: InspectWarningReason): void => {
    warnings.add('content-unreadable', detail, reason);
  };
  let total = 0;
  for (const { index, item } of contentItems(document, contentsOf(document, page, report), report)) {
    // 7.3.8.1: a stream is an indirect object, so only a reference names one.
    if (item?.kind !== 'reference') {
      report(notAStream(index));
      continue;
    }
    const reference = pdfReference(item.objectNumber, item.generation);
    let data;
    try {
      // Each decode runs in a ledger of its own nested in the call's, whose bound is the call's alone; decoder repair warnings are left out, as the content interpreter leaves them out.
      ({ data } = readDecodedStream(document.objects, reference, maxDecodedBytes - total, {}, undefined, document, new HeldBytes()));
    } catch (error: unknown) {
      if (error instanceof ResourceLimitError && error.reason === 'max-decoded-bytes') {
        throw pageLimitError(maxDecodedBytes);
      }
      if (!unreadable(error)) {
        throw error;
      }
      report(`${label(index)} cannot be read: ${error.message}`, error.reason);
      continue;
    }
    kept?.reserve(CONTENT_STREAM_ENTRY_HELD_BYTES + data.byteLength);
    total += data.byteLength;
    streams.push({ index, reference, data });
  }
  const reported =
    warnings.dropped === 0 ? warnings.kept : [...warnings.kept, inspectWarning('warnings-truncated', truncatedDetail(warnings.dropped, MAX_INSPECT_WARNINGS))];
  return { streams, warnings: reported };
};
