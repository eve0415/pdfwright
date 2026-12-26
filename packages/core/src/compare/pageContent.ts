import type { DocumentInternals } from '../document/documentInternals.ts';
import type { PageEntry } from '../document/pageTree.ts';
import type { DecodeContext, StreamFilter } from '../filter/decodeStream.ts';
import type { PdfStream } from '../object/objectValues.ts';
import type { PdfDirectObject, PdfObject } from '../object/pdfObject.ts';
import type { ByteView, LocatedSpan } from '../object/spanView.ts';
import type { StreamBytes } from '../object/streamBytes.ts';
import type { ContentTokenReader } from './contentTokens.ts';
import type { Differences } from './differenceList.ts';
import type { ResolvedTexts } from './resolvedText.ts';

import { InlineImageEnds, inlineImageExtent } from '../content/inlineImageData.ts';
import { isUnreadableObject } from '../document/unreadableObject.ts';
import { ParseError } from '../error/parseError.ts';
import { ResourceLimitError } from '../error/resourceLimitError.ts';
import { UnsupportedFeatureError } from '../error/unsupportedFeatureError.ts';
import { decodeStreamBytes, decodeToImageFilter } from '../filter/decodeStream.ts';
import { pdfName } from '../object/pdfObject.ts';
import { byteView, SpanView } from '../object/spanView.ts';
import { sameStreamBytes, streamSpans } from '../object/streamBytes.ts';
import { currentMeter } from '../operation/operation.ts';
import { isWhitespace } from '../parse/characterClass.ts';
import { lexerForView } from '../parse/lexer.ts';

import { contentOperationIterator } from './contentTokens.ts';
import { duplicatesOf, reportDuplicates } from './duplicateKeys.ts';
import { sameText } from './resolvedText.ts';
import { rootPlace } from './valuePlace.ts';

const CONTENTS = pdfName('Contents').bytes;
const STREAM_BREAK = Uint8Array.of(0x0a);

const ignore = (): void => {
  // Decoding for comparison reports nothing; the documents' own warnings were given when they were loaded.
};

type Side = 'a' | 'b';

/** The content stream references of a page, read through an indirect array (ISO 32000-1:2008, 7.7.3.3, Table 30, Contents). */
const contentReferences = (document: DocumentInternals, page: PageEntry): Array<PdfDirectObject> => {
  const dictionary = document.objects.resolve(page.reference.objectNumber, page.reference.generation);
  const contents = dictionary.kind === 'dictionary' ? dictionary.entries.get(CONTENTS) : undefined;
  if (contents === undefined) {
    return [];
  }
  const resolved = document.objects.deref(contents);
  const references = resolved?.kind === 'array' ? [...resolved.items] : [contents];
  // ISO 32000-1:2008, 7.3.10: a reference to a missing object is a reference to null, which contributes no content.
  return references.filter(reference => document.objects.deref(reference)?.kind !== 'null');
};

type Decoded = { readonly ok: true; readonly bytes: StreamBytes } | { readonly ok: false; readonly reason: string };

const decodeContext = (document: DocumentInternals): DecodeContext => ({
  maxDecodedBytes: document.maxDecodedBytes,
  meter: currentMeter(),
  warn: ignore,
  deref: value => document.objects.deref(value),
});

// What `decode` gives, or why the data cannot be decoded; resource limits other than stream resolution depth propagate.
const decoded = <Result>(decode: () => Result): (Result & { readonly ok: true }) | Extract<Decoded, { ok: false }> => {
  try {
    return { ok: true, ...decode() };
  } catch (error: unknown) {
    if (isUnreadableObject(error) || error instanceof UnsupportedFeatureError) {
      return { ok: false, reason: error.message };
    }
    throw error;
  }
};

/** Decodes a stream for comparison; data that cannot be decoded is reported rather than skipped, and resource limits other than stream resolution depth propagate. */
export const decodeForComparison = (document: DocumentInternals, stream: PdfObject | undefined): Decoded =>
  stream?.kind === 'stream' ? decoded(() => ({ bytes: decodeStreamBytes(stream, decodeContext(document)) })) : { ok: false, reason: 'not a stream' };

/** Decodes a stream as `decodeForComparison`, up to its first image filter such as DCTDecode, which this library does not decode for comparison, with the filters from that one on. */
export const decodeToImageData = (
  document: DocumentInternals,
  stream: PdfStream,
): { readonly ok: true; readonly data: StreamBytes; readonly remainingFilters: ReadonlyArray<StreamFilter> } | Extract<Decoded, { ok: false }> =>
  decoded(() => decodeToImageFilter(stream, decodeContext(document)));

interface ContentSequence {
  readonly streams: ReadonlyArray<StreamBytes>;
  readonly length: number;
}

type DecodedContent = { readonly ok: true; readonly content: ContentSequence } | Extract<Decoded, { ok: false }>;

const referenceKey = (reference: PdfDirectObject | undefined): string | undefined =>
  reference?.kind === 'reference' ? `${String(reference.objectNumber)}.${String(reference.generation)}` : undefined;

const decodedContent = (document: DocumentInternals, references: ReadonlyArray<PdfDirectObject>): DecodedContent => {
  const streams: Array<StreamBytes> = [];
  const decodedStreams = new Map<string, StreamBytes>();
  let length = 0;
  for (const reference of references) {
    const key = referenceKey(reference);
    let bytes = key === undefined ? undefined : decodedStreams.get(key);
    if (bytes === undefined) {
      const result = decodeForComparison(document, document.objects.deref(reference));
      if (!result.ok) {
        return result;
      }
      ({ bytes } = result);
      if (key !== undefined) {
        decodedStreams.set(key, bytes);
      }
    }
    length += bytes.byteLength;
    if (length > document.maxDecodedBytes) {
      throw new ResourceLimitError(
        'max-decoded-bytes',
        `the content of a page decodes to more than maxDecodedBytes (${String(document.maxDecodedBytes)} bytes)`,
      );
    }
    streams.push(bytes);
  }
  return { ok: true, content: { streams, length } };
};

const sameStreams = (a: ContentSequence, b: ContentSequence): boolean => {
  const matches = new Map<StreamBytes, Set<StreamBytes>>();
  return (
    a.length === b.length &&
    a.streams.length === b.streams.length &&
    a.streams.every((left, index) => {
      const right = b.streams[index];
      if (right === undefined) {
        return false;
      }
      let known = matches.get(left);
      if (known?.has(right) === true) {
        return true;
      }
      if (!sameStreamBytes(left, right)) {
        return false;
      }
      if (known === undefined) {
        known = new Set();
        matches.set(left, known);
      }
      known.add(right);
      return true;
    })
  );
};

const pieces = function* ({ streams }: ContentSequence, breaks: boolean): Generator<Uint8Array, void> {
  const cached = new Map<StreamBytes, ReadonlyArray<Uint8Array>>();
  for (const [index, stream] of streams.entries()) {
    if (breaks && index > 0) {
      yield STREAM_BREAK;
    }
    let spans = cached.get(stream);
    if (spans === undefined) {
      spans = streamSpans(stream);
      cached.set(stream, spans);
    }
    for (const span of spans) {
      if (span.length > 0) {
        yield span;
      }
    }
  }
};

const samePieces = (a: ContentSequence, b: ContentSequence, breaks: boolean): boolean => {
  const left = pieces(a, breaks);
  const right = pieces(b, breaks);
  let l = left.next();
  let r = right.next();
  let x = 0;
  let y = 0;
  while (!l.done && !r.done) {
    const size = Math.min(l.value.length - x, r.value.length - y);
    for (let index = 0; index < size; index++) {
      if (l.value[x + index] !== r.value[y + index]) {
        return false;
      }
    }
    x += size;
    y += size;
    if (x === l.value.length) {
      l = left.next();
      x = 0;
    }
    if (y === r.value.length) {
      r = right.next();
      y = 0;
    }
  }
  return l.done === true && r.done === true;
};

// ISO 32000-1:2008, 7.7.3.3, Table 30: divisions are allowed only between tokens. A line feed preserves ordinary divisions, but ID reads image data only within its own stream.
// Without a line feed, the boundary must already have white space and comparison must interpret comments and strings before deciding equality.
const matchingBreaks = ({ streams }: ContentSequence, lineFeeds: boolean): boolean => {
  const checked = new Set<StreamBytes>();
  for (let index = 0; index + 1 < streams.length; index++) {
    const stream = streams[index];
    if (stream === undefined || checked.has(stream)) {
      continue;
    }
    const spans = streamSpans(stream);
    if (!lineFeeds) {
      const last = spans.at(-1)?.at(-1);
      if (last === undefined || !isWhitespace(last)) {
        return false;
      }
    }
    currentMeter().charge(stream.byteLength);
    for (const span of spans) {
      if (span.includes(0x49) || (!lineFeeds && (span.includes(0x25) || span.includes(0x28) || span.includes(0x3c)))) {
        return false;
      }
    }
    checked.add(stream);
  }
  return true;
};

const withBreakLength = ({ streams, length }: ContentSequence): number => length + Math.max(0, streams.length - 1);

// ISO 32000-1:2008, 7.7.3.3, Table 30, Contents: read the streams in order, with divisions only at lexical token boundaries.
// A line feed at each division keeps tokens separate and ends comments. Repeated streams share their span index.
const contentView = (sequence: ContentSequence): ContentTokenReader => {
  if (sequence.streams.length < 2) {
    return { bytes: byteView(sequence.streams[0] ?? new Uint8Array()) };
  }
  const views = new Map<StreamBytes, ByteView>();
  let offset = 0;
  const entries = sequence.streams.map(stream => {
    let view = views.get(stream);
    if (view === undefined) {
      view = byteView(stream);
      views.set(stream, view);
    }
    const start = offset;
    offset += view.length + 1;
    return { start, view };
  });
  let streamIndex = 0;
  const locateStream = (position: number): { readonly start: number; readonly view: ByteView } => {
    const current = entries[streamIndex];
    const next = entries[streamIndex + 1];
    let low = 0;
    let high = entries.length;
    if (current !== undefined && position >= current.start) {
      low = streamIndex;
      if (next !== undefined && position >= next.start) {
        low++;
      }
    }
    if (position < (entries[low + 1]?.start ?? offset)) {
      high = low + 1;
    }
    while (high - low > 1) {
      const middle = low + Math.floor((high - low) / 2);
      if ((entries[middle]?.start ?? offset) <= position) {
        low = middle;
      } else {
        high = middle;
      }
    }
    streamIndex = low;
    const entry = entries[low];
    if (entry === undefined) {
      throw new RangeError('position is outside the content streams');
    }
    return entry;
  };
  const locateSpan = (position: number): LocatedSpan => {
    const entry = locateStream(position);
    const local = position - entry.start;
    if (local === entry.view.length) {
      return { bytes: STREAM_BREAK, start: position };
    }
    if (SpanView.is(entry.view)) {
      const span = entry.view.containing(local);
      return { bytes: span.bytes, start: entry.start + span.start };
    }
    return { bytes: entry.view, start: entry.start };
  };
  const bytes = new SpanView({ byteLength: withBreakLength(sequence), locateSpan });
  const imageEnds = new Map<ByteView, InlineImageEnds>();
  return {
    bytes,
    readInlineImage: (lexer, parameters) => {
      const { view, start: base } = locateStream(lexer.position);
      const local = lexerForView(view, 0, lexer.position - base, true, lexer.context);
      let ends = imageEnds.get(view);
      if (ends === undefined) {
        ends = new InlineImageEnds(view);
        imageEnds.set(view, ends);
      }
      const { start, end } = inlineImageExtent(local, parameters, ends);
      lexer.seek(local.position + base);
      return { start: start + base, end: end + base };
    },
  };
};

// Streams with the same stored bytes under the same resolved filters hold the same content, without decoding.
const sameStored = (sides: Pick<PageSides, 'a' | 'b' | 'texts'>, [left, right]: readonly [PdfDirectObject, PdfDirectObject | undefined]): boolean => {
  const streamA = sides.a.objects.deref(left);
  const streamB = sides.b.objects.deref(right);
  // Table 30 allows only streams; two identical values of another kind contribute the same, whatever a reader makes of them.
  if (streamA?.kind !== 'stream' && streamB?.kind !== 'stream') {
    return sameText(sides.texts.a.value(streamA), sides.texts.b.value(streamB));
  }
  return (
    streamA?.kind === 'stream' &&
    streamB?.kind === 'stream' &&
    sameStreamBytes(streamA.data, streamB.data) &&
    sameText(sides.texts.a.encoding(streamA), sides.texts.b.encoding(streamB))
  );
};

// The content stream references of a page, or undefined with a difference when an object on the way cannot be parsed.
const readReferences = (
  page: number,
  [document, entry, side]: readonly [DocumentInternals, PageEntry, Side],
  differences: Differences,
): Array<PdfDirectObject> | undefined => {
  try {
    return contentReferences(document, entry);
  } catch (error: unknown) {
    if (!isUnreadableObject(error)) {
      throw error;
    }
    differences.push({ kind: 'undecodable', where: ['page', page, 'Contents'], document: side, reason: error.message });
    return undefined;
  }
};

interface PageSides {
  readonly a: DocumentInternals;
  readonly b: DocumentInternals;
  readonly pageA: PageEntry;
  readonly pageB: PageEntry;
  readonly texts: { readonly a: ResolvedTexts; readonly b: ResolvedTexts };
}

class OperationWalk {
  private readonly iterator: ReturnType<typeof contentOperationIterator>;
  count = 0;
  position = 0;
  error: string | undefined;

  constructor(view: ContentTokenReader, maxNesting: number, start = 0) {
    this.iterator = contentOperationIterator(view, maxNesting, currentMeter(), { start });
  }

  next(): string | undefined {
    try {
      const { value } = this.iterator.next();
      if (value !== undefined) {
        this.count++;
        this.position = value.end;
        return value.text;
      }
    } catch (error: unknown) {
      if (!(error instanceof ParseError)) {
        throw error;
      }
      this.error = error.message;
    }
    return undefined;
  }

  close(): void {
    this.iterator.return();
  }
}

// Count a trailing run of equal operations once the readers have been aligned by their end.
const sharedTail = (a: OperationWalk, b: OperationWalk, offset: number, comparable: number): number => {
  const longer = offset < 0 ? b : a;
  for (let index = 0; index < Math.abs(offset); index++) {
    longer.next();
  }
  let suffix = 0;
  for (let index = 0; index < comparable; index++) {
    suffix = a.next() === b.next() ? suffix + 1 : 0;
  }
  return suffix;
};

const reportOperations = (
  page: number,
  sequences: readonly [ContentSequence, ContentSequence],
  [nestingA, nestingB]: readonly [number, number],
  differences: Differences,
): void => {
  const viewA = contentView(sequences[0]);
  const viewB = contentView(sequences[1]);
  const a = new OperationWalk(viewA, nestingA);
  const b = new OperationWalk(viewB, nestingB);
  let prefix = 0;
  let prefixEndA = 0;
  let prefixEndB = 0;
  let suffix = 0;
  try {
    let left = a.next();
    let right = b.next();
    while (left !== undefined || right !== undefined) {
      if (left === right) {
        if (prefix + 1 === a.count) {
          prefix++;
          prefixEndA = a.position;
          prefixEndB = b.position;
        } else {
          suffix++;
        }
      } else {
        suffix = 0;
      }
      left = a.next();
      right = b.next();
    }
  } finally {
    a.close();
    b.close();
  }
  for (const [side, result] of [
    ['a', a],
    ['b', b],
  ] as const) {
    if (result.error !== undefined) {
      differences.push({ kind: 'undecodable', where: ['page', page, 'Contents'], document: side, reason: result.error });
    }
  }
  if (a.error !== undefined || b.error !== undefined || (prefix === a.count && prefix === b.count)) {
    return;
  }
  const comparable = Math.min(a.count, b.count);
  if (a.count !== b.count && comparable > prefix) {
    const left = new OperationWalk(viewA, nestingA, prefixEndA);
    const right = new OperationWalk(viewB, nestingB, prefixEndB);
    try {
      suffix = sharedTail(left, right, a.count - b.count, comparable - prefix);
    } finally {
      left.close();
      right.close();
    }
  }
  differences.push({
    kind: 'page-content',
    page,
    operationsA: a.count,
    operationsB: b.count,
    commonPrefix: prefix,
    commonSuffix: suffix,
  });
};

/**
 * Compares the content of one page, however it is split across streams or compressed: by stored bytes under the same filters, then by decoded bytes, then operation by operation.
 */
export const comparePageContent = (page: number, sides: PageSides, differences: Differences): void => {
  const left = readReferences(page, [sides.a, sides.pageA, 'a'], differences);
  const right = readReferences(page, [sides.b, sides.pageB, 'b'], differences);
  if (left === undefined || right === undefined) {
    return;
  }
  // A content stream's dictionary is read like any other (ISO 32000-1:2008, 7.3.7).
  for (let index = 0; index < Math.max(left.length, right.length); index++) {
    reportDuplicates(rootPlace(['page', page, 'Contents', index]), [duplicatesOf(sides.a, left[index]), duplicatesOf(sides.b, right[index])], differences);
  }
  const matchingReferences = new Set<string>();
  if (
    left.length === right.length &&
    left.every((reference, index) => {
      const other = right[index];
      const a = referenceKey(reference);
      const b = referenceKey(other);
      const pair = a === undefined || b === undefined ? undefined : `${a}:${b}`;
      if (pair !== undefined && matchingReferences.has(pair)) {
        return true;
      }
      if (!sameStored(sides, [reference, other])) {
        return false;
      }
      if (pair !== undefined) {
        matchingReferences.add(pair);
      }
      return true;
    })
  ) {
    return;
  }
  const decoded: Record<Side, DecodedContent> = { a: decodedContent(sides.a, left), b: decodedContent(sides.b, right) };
  for (const side of ['a', 'b'] as const) {
    const result = decoded[side];
    if (!result.ok) {
      differences.push({ kind: 'undecodable', where: ['page', page, 'Contents'], document: side, reason: result.reason });
    }
  }
  if (!decoded.a.ok || !decoded.b.ok) {
    return;
  }
  const a = decoded.a.content;
  const b = decoded.b.content;
  if (
    sameStreams(a, b) ||
    (withBreakLength(a) === withBreakLength(b) && samePieces(a, b, true) && matchingBreaks(a, true) && matchingBreaks(b, true)) ||
    (a.length === b.length && samePieces(a, b, false) && matchingBreaks(a, false) && matchingBreaks(b, false))
  ) {
    return;
  }
  reportOperations(page, [a, b], [sides.a.maxNesting, sides.b.maxNesting], differences);
};
