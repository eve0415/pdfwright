import type { ElasticCount, HeldCount } from '../error/heldCount.ts';
import type { PdfDirectObject, PdfObject } from '../object/pdfObject.ts';
import type { SegmentedStreamBytes, SourceStreamBytes, StreamBytes } from '../object/streamBytes.ts';
import type { CallbackResult } from '../operation/deferredResult.ts';
import type { ByteSource } from '../parse/byteSource.ts';
import type { EndstreamIndex } from '../parse/endstreamIndex.ts';
import type { FileSource, ParsedIndirectObject } from '../parse/indirectObject.ts';
import type { IrregularToken, LexContext } from '../parse/lexer.ts';
import type { LoadWarning } from '../parse/loadWarning.ts';
import type { FileParseLimits } from '../parse/parseObject.ts';
import type { HeaderMismatch, ObjectIndex } from '../xref/objectIndex.ts';
import type { DecodedObjectStream, ObjectStreamContext } from '../xref/objectStream.ts';
import type { SourceRead } from './loadDocument.ts';
import type { CallOutcome } from './loadLog.ts';

import { isUint8Array } from '../bytes/isUint8Array.ts';
import { RecencyMap } from '../collection/recencyMap.ts';
import { GenerationMismatchError } from '../error/generationMismatchError.ts';
import { ElasticHolding, TakenCount } from '../error/heldCount.ts';
import { InvalidArgumentError } from '../error/invalidArgumentError.ts';
import { ParseError } from '../error/parseError.ts';
import { ResourceLimitError } from '../error/resourceLimitError.ts';
import { readDecodeInputs } from '../filter/decodeStream.ts';
import { latin1 } from '../object/objectValues.ts';
import { pdfName } from '../object/pdfObject.ts';
import { heldContiguousBytes, isSourceStreamBytes, streamDescriptorBytes } from '../object/streamBytes.ts';
import { absorbRejection, deferred } from '../operation/deferredResult.ts';
import { askLevel, currentMeter, mustPropagate, operationKey } from '../operation/operation.ts';
import { parseIndirectObject } from '../parse/indirectObject.ts';
import { Lexer } from '../parse/lexer.ts';
import { MAX_LOAD_WARNINGS } from '../parse/loadWarning.ts';
import { chargeLexer } from '../parse/parseObject.ts';
import { ABSENT, COMPRESSED, IN_FILE, headerMatches } from '../xref/objectIndex.ts';
import { decodeObjectStream, OBJECT_STREAM_MEMBER_BYTES, parseMember } from '../xref/objectStream.ts';

/** Runs a read that one object's parse makes of other objects, so that a caller can count it apart from the parse. */
export type Aside = <R>(read: () => R) => R;

export interface StoreContext extends ObjectStreamContext {
  readonly generationMismatch: 'error' | 'null';
  /** The index of the source's endstream keywords, which the load and the document's reads share. */
  readonly endstreams: EndstreamIndex;
  /** Approximate budget, in bytes, of each of the cache of parsed objects and the pool of spare decoded object streams; the object streams used last are kept decoded outside both. */
  readonly parsedObjectCacheBytes: number;
  /** Approximate budget, in bytes, of the at most four decoded object streams used last, counted as the spare pool counts them; a stream that alone costs more is kept only for the rest of the operation that read it. */
  readonly maxPinnedObjectStreamBytes: number;
  /** Called before each parse of an object of the source and each decode of an object stream; a throw refuses the read. */
  readonly beforeRead?: ((read: SourceRead) => CallbackResult) | undefined;
}

/** Where a compressed object's value is: its span in the decoded object stream. */
export interface CompressedSource {
  readonly kind: 'compressed';
  readonly streamNumber: number;
  readonly index: number;
  readonly valueStart: number;
  readonly valueEnd: number;
  readonly clean: boolean;
}

export type IndirectSource = FileSource | CompressedSource;

export interface StoredObject {
  readonly objectNumber: number;
  readonly generation: number;
  readonly value: PdfObject;
  readonly source: IndirectSource;
}

// Heap bytes per source byte of a parsed dictionary, rounded up from the 10-entry page dictionary measured at 5,619 bytes of heap for about 150 source bytes.
const HEAP_PER_SOURCE_BYTE = 40;

/** The heap bytes a parsed value is estimated to take, from the length of its syntax: the value's span, or a stream's dictionary alone. */
export const heapEstimate = (syntaxLength: number): number => HEAP_PER_SOURCE_BYTE * syntaxLength + 128;

/** The length of an object's syntax in its source, without a stream's data. */
export const syntaxLength = (span: IndirectSource): number =>
  (span.kind === 'file' ? (span.stream?.dictionaryEnd ?? span.valueEnd) : span.valueEnd) - span.valueStart;

// Borrowed source buffers are free, as is data within one page of a source read in pages. A segmented value keeps a wrapper and one view per span, and data across pages costs what it would as views of page-sized segments.
const objectCost = (object: StoredObject, source: ByteSource): number => {
  const { value } = object;
  const syntax = heapEstimate(syntaxLength(object.source));
  if (value.kind !== 'stream') {
    return syntax;
  }
  const { data } = value;
  if (isUint8Array(data)) {
    return syntax + (source.holds(data) ? 0 : data.byteLength);
  }
  return syntax + streamDescriptorBytes(isSourceStreamBytes(data) ? data.spanCount : data.spans.length);
};

/** Where reads of how objects are written (`ObjectStore.spelling`) keep the object streams they decode for the reads after them. `cost` is the bytes the store counts a decoded stream as holding. A Map keeps them all. */
export interface DecodedStreams {
  /** Takes what a decode writes and the member table before each is allocated, and gets it all back when the decode ends, before `set` takes `cost`. */
  readonly decoding?: HeldCount | undefined;
  get(streamNumber: number): DecodedObjectStream | undefined;
  set(streamNumber: number, stream: DecodedObjectStream, cost: number): void;
}

// Heap bytes per spare decoded object stream, for the stream and its entry in the pool whatever its data and members; 292 were measured.
const BYTES_PER_STREAM = 320;

// Overhead of a joined array kept without a parsed object, including its cache entry.
const BYTES_PER_JOIN = 256;

// Decoded object streams kept, the most recently used, outside parsedObjectCacheBytes and within maxPinnedObjectStreamBytes.
const PINNED_STREAMS = 4;

/** The default of `maxPinnedObjectStreamBytes`: four object streams of `maxDecodedBytes` of data and `maxObjectStreamMembers` members each, which keeps the four used last whatever their size, capped at the largest safe integer. */
export const defaultMaxPinnedObjectStreamBytes = (maxDecodedBytes: number, maxObjectStreamMembers: number): number =>
  Math.min(PINNED_STREAMS * (BYTES_PER_STREAM + maxDecodedBytes + OBJECT_STREAM_MEMBER_BYTES * maxObjectStreamMembers), Number.MAX_SAFE_INTEGER);

// House limit, not a PDF rule: parses of in-file objects and decodes of object streams nested in one another, as resolving a stream's Length, Filter or DecodeParms nests them, at most this many deep, so that a chain of such references cannot exhaust the call stack.
const MAX_RESOLUTION_DEPTH = 32;

// A call made on the document, inside `outer` when another call on it made it: whether it is running, and once it has ended, whether its warnings were dropped.
interface StoreCall {
  readonly outer: StoreCall | undefined;
  state: 'running' | 'kept' | 'forgotten';
}

// Something the store came to keep: `warned` is the call it was read in when the read reported a warning, itself or through a read it made, or was served something kept with a call whose warnings could still be dropped. The store does not report those warnings again while it keeps it.
interface Kept {
  readonly warned: StoreCall | undefined;
}

// Whether the warnings reported by the read that gave `kept` were dropped with its call, or with a call that one ran in.
const forgotten = ({ warned }: Kept): boolean => {
  for (let call = warned; call !== undefined; call = call.outer) {
    if (call.state === 'forgotten') {
      return true;
    }
  }
  return false;
};

// Whether the warnings reported by the read that gave `kept` can still be dropped, which the end of a running call does.
const unsettled = ({ warned }: Kept): boolean => {
  for (let call = warned; call !== undefined; call = call.outer) {
    if (call.state === 'running') {
      return true;
    }
  }
  return false;
};

// An entry of the cache of parsed objects, linked to the entries used just before and just after it.
type Cached = CachedObject | CachedJoin;

// A parsed object, including any contiguous copy of its stream data, cached under its object number.
interface CachedObject extends Kept {
  readonly object: StoredObject;
  cost: number;
  joined?: Uint8Array;
  older: Cached | undefined;
  newer: Cached | undefined;
}

// A contiguous copy of stream data that no cached parsed object holds, cached under a key of its own.
interface CachedJoin {
  readonly key: symbol;
  readonly joined: Uint8Array;
  readonly cost: number;
  older: Cached | undefined;
  newer: Cached | undefined;
}

const cacheKey = (entry: Cached): number | symbol => ('object' in entry ? entry.object.objectNumber : entry.key);

// A decoded object stream with the span of the stream data it was decoded from.
interface Decoded {
  readonly stream: DecodedObjectStream;
  readonly dataStart: number;
  readonly dataEnd: number;
}

interface CachedStream extends Kept {
  readonly decoded: Decoded;
  readonly cost: number;
}

/** How the source writes an object: whether every renderer reads it as the store does, and whether a literal string in it holds a CARRIAGE RETURN, which they read differently. */
export interface Spelling {
  readonly regular: boolean;
  readonly carriageReturn: boolean;
}

const REGULAR: Spelling = { regular: true, carriageReturn: false };
const IRREGULAR: Spelling = { regular: false, carriageReturn: true };

// An object of the file read as the holder of a Length: its value where it is a length, and whether it is regular.
interface LengthHolder {
  readonly length: number | undefined;
  readonly regular: boolean;
}

// An object read again: its value, how it is written, and the objects its stream's Length names.
interface Reread {
  readonly value: PdfObject;
  readonly spelling: Spelling;
  readonly lengths: ReadonlyArray<number>;
}

// Whether an integer has endobj after it, as every other value has to renderers: without the keyword, the object ends where its value does.
const closedInteger = (value: PdfObject, source: FileSource): boolean => value.kind !== 'integer' || source.objectEnd > source.valueEnd;

const LENGTH = pdfName('Length').bytes;

const quietly = (): void => {
  // Reported when the object was first read.
};

// The `LexContext.irregularToken` that records in `spelling` what it is told of: an irregular literal string is one that holds a CARRIAGE RETURN, and an irregular number or name makes the object irregular.
const recordIn =
  (spelling: { regular: boolean; carriageReturn: boolean }) =>
  (_offset: number, kind: IrregularToken): void => {
    if (kind === 'string') {
      spelling.carriageReturn = true;
    } else {
      spelling.regular = false;
    }
  };

/** The objects of a source file: resolved lazily from their byte spans and kept in a bounded cache. */
export class ObjectStore {
  readonly source: ByteSource;
  readonly index: ObjectIndex;
  private readonly context: StoreContext;
  // Parsed objects and joined stream data, least recently used first, costing at most parsedObjectCacheBytes.
  private readonly cache = new RecencyMap<number | symbol, Cached>(cacheKey);
  private readonly streamKeys = new WeakMap<SegmentedStreamBytes | SourceStreamBytes, number | symbol>();
  private cached = 0;
  // Decoded object streams that left the pinned ones, least recently used first, in a pool of their own that costs at most parsedObjectCacheBytes; parsed objects and spare streams never evict each other.
  private readonly spare = new Map<number, CachedStream>();
  private spareCost = 0;
  // At most PINNED_STREAMS decoded object streams used last, least recently used first, kept outside the cache and its budget so that reading members of up to that many streams in turn decodes each once, costing at most maxPinnedObjectStreamBytes.
  private readonly pinned = new Map<number, CachedStream>();
  private pinnedCost = 0;
  // For each running operation, keyed as operationKey gives it, the stream read last of those that alone cost more than maxPinnedObjectStreamBytes, released with the operation's budgets.
  private readonly held = new WeakMap<WeakKey, Kept & { readonly objectNumber: number; readonly stream: DecodedObjectStream }>();
  // For each running operation, keyed as operationKey gives it, the parsed object read last of those that alone cost more than parsedObjectCacheBytes, released with the operation's budgets.
  private readonly heldObjects = new WeakMap<WeakKey, Kept & { readonly object: StoredObject }>();
  // In-file objects being parsed.
  private readonly resolving = new Set<number>();
  // Object streams being decoded, from the end of the stream object's parse until the decode returns; a parse nested in the decode does not clear it.
  private readonly decoding = new Set<number>();
  // Parses and decodes in progress, each nested in the one before; at most MAX_RESOLUTION_DEPTH.
  private depth = 0;
  // The number of shouldStop callbacks that were running when the outermost parse or decode in progress started.
  private depthAsk = 0;
  private readonly duplicateKeys = new Set<number>();
  // How the source writes each object asked about, and whether each object stream asked about can hold regular members.
  private readonly spellings = new Map<number, Spelling>();
  private readonly containers = new Map<number, boolean>();
  private readonly lengthHolders = new Map<number, LengthHolder>();
  private watcher: ((objectNumber: number) => void) | undefined = undefined;
  // The object numbers of the first MAX_LOAD_WARNINGS dangling references, each warned once, with the call each was warned in; a dangling reference to any other object number warns at every read, and the log counts what it does not keep.
  private readonly dangling = new Map<number, Kept>();
  // The innermost call running on the document, and the number of warnings the store has reported and of times it served something whose warnings could still be dropped.
  private call: StoreCall | undefined = undefined;
  private reports = 0;
  /** Where each stream whose Length does not hold ends, as the context gives it. */
  readonly endstreams: EndstreamIndex;
  // What the count of the call running has taken for the parsed objects, the spare streams and the pinned streams.
  private readonly holding = new ElasticHolding(
    () => this.heldCost(),
    limit => {
      this.dropPast(limit);
    },
  );
  private readonly beforeRead: ((read: SourceRead) => CallbackResult) | undefined;
  // Whether beforeRead is running, during which no object of the store may be read.
  private observing = false;
  /** The first in-file entry found, when its object was read, not to hold its object's header; only an index whose checks were deferred to the reads can have one. */
  headerMismatch: HeaderMismatch | undefined = undefined;

  constructor(source: ByteSource, index: ObjectIndex, context: StoreContext) {
    this.source = source;
    this.index = index;
    this.context = {
      ...context,
      warn: warning => {
        this.reports++;
        context.warn(warning);
      },
    };
    this.endstreams = context.endstreams;
    this.beforeRead = context.beforeRead;
  }

  // Refuses a read of the store's objects made from inside beforeRead, from inside the read of a RandomAccessSource, or from inside a shouldStop asked while a parse or decode of the store is in progress, whether a cache would serve it or not.
  private enter(): void {
    if (this.observing) {
      throw new InvalidArgumentError('the beforeRead callback read an object of the document it observes', 'read-observer-reentry');
    }
    if (this.source.pages?.busy === true) {
      throw new InvalidArgumentError("the source's read read an object of the document it serves", 'source-read-reentry');
    }
    // A read made from a shouldStop asked during a parse or decode would find that one in progress and take it for a cycle.
    if (this.depth > 0 && askLevel() > this.depthAsk) {
      throw new InvalidArgumentError('a shouldStop callback read an object of a document while the document was resolving one', 'should-stop-reentry');
    }
  }

  // Whether the in-file entry of `objectNumber` holds its object's header where its check was deferred to the object's first read, recording the first entry that does not.
  private headerHolds(objectNumber: number, location: number, generation: number): boolean {
    if (this.index.headerChecked(objectNumber)) {
      return true;
    }
    if (!headerMatches(this.source, location, { objectNumber, generation }, this.context)) {
      this.headerMismatch ??= { objectNumber, offset: location };
      return false;
    }
    this.index.markHeaderChecked(objectNumber);
    return true;
  }

  /** Checks every in-file entry whose check was deferred to its object's read, and returns the first entry found not to hold its object's header, by a read or by this check. */
  checkHeaders(): HeaderMismatch | undefined {
    if (this.index.headerChecksDeferred) {
      for (const objectNumber of this.index.inUse()) {
        const entry = this.index.get(objectNumber);
        if (entry.type === IN_FILE) {
          this.headerHolds(objectNumber, entry.location, entry.generation);
        }
      }
    }
    return this.headerMismatch;
  }

  // Reports to beforeRead the parse of object `objectNumber` where the index locates it, before the parse starts; nothing for an object the index does not locate.
  private announceObject(objectNumber: number): void {
    if (this.beforeRead === undefined) {
      return;
    }
    const entry = this.index.get(objectNumber);
    if (entry.type === IN_FILE) {
      this.announce(this.beforeRead, { kind: 'object', objectNumber, location: { kind: 'file', offset: entry.location } });
    } else if (entry.type === COMPRESSED) {
      this.announce(this.beforeRead, { kind: 'object', objectNumber, location: { kind: 'object-stream', stream: entry.location, index: entry.generation } });
    }
  }

  // Reports to beforeRead the decode of object stream `streamNumber`, before the decode starts.
  private announceStream(streamNumber: number): void {
    if (this.beforeRead !== undefined) {
      this.announce(this.beforeRead, { kind: 'object-stream', objectNumber: streamNumber, offset: this.index.get(streamNumber).location });
    }
  }

  // Runs beforeRead with no read of the store allowed, turning its throw into the refusal of the read, an exhaustion that every tolerant reader lets through. A result whose work runs later, such as an async callback's promise, could refuse nothing, so it is refused instead.
  private announce(beforeRead: (read: SourceRead) => CallbackResult, read: SourceRead): void {
    let later: 'thenable' | 'iterator' | undefined = undefined;
    this.observing = true;
    try {
      const result = beforeRead(read);
      later = deferred(result);
      absorbRejection(result);
    } catch (error: unknown) {
      const what = read.kind === 'object' ? `the parse of object ${String(read.objectNumber)}` : `the decode of object stream ${String(read.objectNumber)}`;
      throw new ResourceLimitError('read-refused', `beforeRead refused ${what}`, undefined, { cause: error });
    } finally {
      this.observing = false;
    }
    if (later !== undefined) {
      throw new InvalidArgumentError(
        `beforeRead returned ${later === 'thenable' ? 'a promise or other thenable' : 'an iterator'}, whose work runs after the read it was asked about; the callback must refuse a read by throwing before it returns`,
        'read-observer-callback',
      );
    }
  }

  /** Parsing limits retained from the load and reused when source syntax is parsed again. */
  get parseLimits(): FileParseLimits {
    return this.context;
  }

  /** Whether `bytes` is the array the store's parses share for every name so spelled (LexContext `names`). It reads at most 127 bytes. */
  sharesName(bytes: Uint8Array): boolean {
    const { names } = this.context;
    return names !== undefined && bytes.length <= 127 && names.get(latin1(bytes)) === bytes;
  }

  // Adds a parsed object as the most recently used, then trims the cache to its budget without evicting that object. An object that alone costs more than the budget is not cached and leaves the cached ones in place: it is held for the rest of the running operation, until the operation reads another such object.
  private remember(object: StoredObject, warned: StoreCall | undefined): void {
    // A parse nested in a parse of the same object adds it twice; the later copy takes the earlier one's place in the order and replaces its cost.
    const earlier = this.cachedObject(object.objectNumber);
    if (earlier !== undefined) {
      this.cached -= earlier.cost;
    }
    const cost = objectCost(object, this.source);
    if (object.value.kind === 'stream' && !isUint8Array(object.value.data)) {
      this.streamKeys.set(object.value.data, object.objectNumber);
    }
    const key = operationKey();
    // CWE-770: the parsed objects kept between operations cost at most the budget, so one that alone costs more is kept only while the operation that read it runs.
    if (cost > this.context.parsedObjectCacheBytes) {
      if (earlier !== undefined) {
        this.cache.delete(object.objectNumber);
      }
      if (key !== undefined) {
        this.heldObjects.set(key, { object, warned });
      }
      return;
    }
    // A copy held by a parse nested in this one would otherwise be served once the cache evicts this copy.
    if (key !== undefined && this.heldObjects.get(key)?.object.objectNumber === object.objectNumber) {
      this.heldObjects.delete(key);
    }
    this.cache.set({ object, warned, cost, older: undefined, newer: undefined });
    this.cached += cost;
    this.trim(object.objectNumber);
    this.holding.settle();
  }

  // Evicts entries other than `kept`, least recently used first, until the cache is within its budget, which `kept` alone never costs more than; each eviction removes one entry and `kept` is passed once, so the work is constant per entry added.
  private trim(kept: number | symbol): void {
    for (let entry = this.cache.oldest(); entry !== undefined && this.cached > this.context.parsedObjectCacheBytes;) {
      // Deleting an entry clears its links, so the next one is read first.
      const next = entry.newer;
      const key = cacheKey(entry);
      if (key !== kept) {
        this.cache.delete(key);
        this.cached -= entry.cost;
      }
      entry = next;
    }
  }

  // The parsed object held for the running operation, for one that alone costs more than the budget.
  private heldObject(objectNumber: number): (Kept & { readonly object: StoredObject }) | undefined {
    const key = operationKey();
    const held = key === undefined ? undefined : this.heldObjects.get(key);
    return held?.object.objectNumber === objectNumber && !forgotten(held) ? held : undefined;
  }

  // The decoded object stream held for the running operation, for one that alone costs more than maxPinnedObjectStreamBytes.
  private heldStream(objectNumber: number): (Kept & { readonly stream: DecodedObjectStream }) | undefined {
    const key = operationKey();
    const held = key === undefined ? undefined : this.held.get(key);
    return held?.objectNumber === objectNumber && !forgotten(held) ? held : undefined;
  }

  // The running call when the store has reported a warning, or served something whose warnings could still be dropped, since it had counted `reports`.
  private warnedSince(reports: number): StoreCall | undefined {
    return this.reports === reports ? undefined : this.call;
  }

  // Counts something kept that a read in progress is given, when its warnings could still be dropped: what that read gives is then forgotten with it, since the next read of either is to report them.
  private serve(kept: Kept): void {
    if (unsettled(kept)) {
      this.reports++;
    }
  }

  // The parsed object from the cache, or held for the running operation, without making it the most recently used.
  private keptObject(objectNumber: number): StoredObject | undefined {
    return this.cachedObject(objectNumber)?.object ?? this.heldObject(objectNumber)?.object;
  }

  private cachedObject(objectNumber: number): CachedObject | undefined {
    const entry = this.cache.get(objectNumber);
    return entry !== undefined && 'object' in entry ? entry : undefined;
  }

  /**
   * Read-only contiguous bytes for consumers that need an array. Consumers that read spans directly have no need to keep a joined copy.
   * A join counts against the parsed-object cache and is charged again after eviction.
   */
  readonly joinStream: (data: StreamBytes) => Uint8Array = data => {
    if (isUint8Array(data)) {
      return data;
    }
    // Data within one page stands for the view a segment gives, which is neither charged nor kept.
    if (isSourceStreamBytes(data) && data.spanCount === 1) {
      return data.bytes();
    }
    const known = this.streamKeys.get(data);
    const entry = known === undefined ? undefined : this.cache.get(known);
    // Resolving a filter parameter can evict the object or replace it with a fresh parse before its data is needed.
    const parsed = entry !== undefined && 'object' in entry ? entry : undefined;
    if (typeof known === 'number' && (parsed?.object.value.kind !== 'stream' || parsed.object.value.data !== data)) {
      return heldContiguousBytes(data, currentMeter());
    }
    if (entry?.joined !== undefined) {
      this.cache.setNewest(entry);
      return entry.joined;
    }
    const joined = heldContiguousBytes(data, currentMeter());
    const cost = joined.byteLength + (parsed === undefined ? BYTES_PER_JOIN : 0);
    if ((entry?.cost ?? 0) + cost <= this.context.parsedObjectCacheBytes) {
      let added: Cached;
      if (parsed === undefined) {
        // Data that no parsed object holds keeps the key of its evicted join, or takes a new one.
        const key = typeof known === 'symbol' ? known : Symbol();
        this.streamKeys.set(data, key);
        added = { key, joined, cost, older: undefined, newer: undefined };
      } else {
        parsed.cost += cost;
        parsed.joined = joined;
        added = parsed;
      }
      this.cached += cost;
      this.cache.setNewest(added);
      this.trim(cacheKey(added));
      this.holding.settle();
    }
    return joined;
  };

  /** Releases the joined copy of superseded stream data, keeping any parsed source object. */
  discardStreamJoin(objectNumber: number, previous: PdfObject | undefined, replacement: PdfObject | undefined): void {
    const old = previous ?? this.cachedObject(objectNumber)?.object.value;
    if (old?.kind !== 'stream' || isUint8Array(old.data) || (replacement?.kind === 'stream' && replacement.data === old.data)) {
      return;
    }
    const key = this.streamKeys.get(old.data);
    if (key === undefined) {
      return;
    }
    const entry = this.cache.get(key);
    if (entry?.joined === undefined) {
      return;
    }
    if ('object' in entry) {
      const value = entry.object.value;
      if (value.kind === 'stream' && value.data === old.data) {
        entry.cost -= entry.joined.byteLength;
        this.cached -= entry.joined.byteLength;
        delete entry.joined;
      }
    } else {
      this.cache.delete(key);
      this.cached -= entry.cost;
    }
    this.holding.settle();
  }

  // Decoded data is free while it is a view of a file held in memory, as stream data is; data a source read in pages read for the decode is memory of the pool's own and counts, as decoded data does. Each member costs its entry in the member table, and the stream its own entry, so that no stream is free.
  private decodedCost(stream: DecodedObjectStream): number {
    const data = this.source.pages === undefined && this.source.holds(stream.data) ? 0 : stream.data.byteLength;
    return BYTES_PER_STREAM + data + OBJECT_STREAM_MEMBER_BYTES * stream.members.length;
  }

  // Counts one more parse or decode nested in those in progress, refusing it past MAX_RESOLUTION_DEPTH. Every caller decrements the count in a finally block entered right after.
  private nest(): void {
    if (this.depth >= MAX_RESOLUTION_DEPTH) {
      throw new ResourceLimitError(
        'stream-resolution-depth',
        `resolving stream Length, Filter or DecodeParms entries nests more than ${String(MAX_RESOLUTION_DEPTH)} object parses and object-stream decodes`,
      );
    }
    if (this.depth === 0) {
      this.depthAsk = askLevel();
    }
    this.depth++;
  }

  // ISO 32000-1:2008, 7.3.10, EXAMPLE 3: a stream's Length may be an indirect object, even one that follows the stream. A Length whose resolution is already in progress cannot be used.
  private resolveLength(objectNumber: number, generation: number): number | undefined {
    const entry = this.index.get(objectNumber);
    // ISO 32000-1:2008, 7.5.7 forbids storing "An object representing the value of the Length entry in an object stream dictionary" in an object stream; such a Length is read as unresolvable.
    if (this.inProgress(objectNumber) || (entry.type === COMPRESSED && this.inProgress(entry.location))) {
      return undefined;
    }
    if ((entry.type !== IN_FILE && entry.type !== COMPRESSED) || (entry.type === IN_FILE && entry.generation !== generation)) {
      return undefined;
    }
    const value = this.load(objectNumber)?.value;
    return value?.kind === 'integer' && value.value >= 0 ? value.value : undefined;
  }

  // Whether object `objectNumber` is being parsed, or decoded as an object stream.
  private inProgress(objectNumber: number): boolean {
    return this.resolving.has(objectNumber) || this.decoding.has(objectNumber);
  }

  /**
   * The decoded object stream `objectNumber`. Up to four streams used last stay decoded outside the cache and do not count against parsedObjectCacheBytes; those used least recently leave them while they cost more than maxPinnedObjectStreamBytes together.
   * A stream that alone costs more than maxPinnedObjectStreamBytes is not pinned and leaves the pinned ones in place: it is held for the rest of the running operation, until the operation reads another such stream, and offered to the spare pool.
   * A stream that leaves the pinned ones joins a spare pool of its own, bounded by the same number of bytes as the parsed objects, and is read from there without decoding it again.
   * Warnings from decoding a stream are reported when it is decoded, so a stream read again from the pinned ones, the stream held for the operation or the spare pool reports none of them again.
   */
  objectStream(objectNumber: number): DecodedObjectStream {
    // Reached only through parse and memberSyntax, which refuse a read made from inside beforeRead.
    const pinned = this.pinned.get(objectNumber);
    if (pinned !== undefined) {
      this.pinned.delete(objectNumber);
      this.pinned.set(objectNumber, pinned);
      this.serve(pinned);
      return pinned.decoded.stream;
    }
    const key = operationKey();
    const held = this.heldStream(objectNumber);
    if (held !== undefined) {
      this.serve(held);
      return held.stream;
    }
    const spare = this.spare.get(objectNumber);
    const reports = this.reports;
    let decoded: Decoded;
    if (spare === undefined) {
      decoded = this.decode(objectNumber);
    } else {
      this.spare.delete(objectNumber);
      this.spareCost -= spare.cost;
      try {
        decoded = this.decode(objectNumber, spare.decoded);
      } catch (error: unknown) {
        // A read refused while reading the spare form's objects leaves it in the pool, so that the call made again reads it from there and does not decode it again.
        this.keepSpare(objectNumber, spare);
        throw error;
      }
    }
    // A spare form read again keeps the call that decoded it, whose warnings it reported, so that forgetting a later call does not drop it.
    const served = spare !== undefined && decoded === spare.decoded ? spare : undefined;
    if (served !== undefined) {
      this.serve(served);
    }
    const warned = served === undefined ? this.warnedSince(reports) : served.warned;
    // Pinned after decoding, since a decode that resolves a member of another object stream pins that stream first.
    const cost = this.decodedCost(decoded.stream);
    // CWE-770: ISO 32000-1:2008, 7.5.7 sets no bound on an object stream's decoded size, so the streams kept between operations are bounded by their cost as well as their number, and one that alone costs more than the bound is kept only while the operation that read it runs.
    if (cost > this.context.maxPinnedObjectStreamBytes) {
      if (key !== undefined) {
        this.held.set(key, { objectNumber, stream: decoded.stream, warned });
      }
      this.keepSpare(objectNumber, { decoded, cost, warned });
      this.holding.settle();
      return decoded.stream;
    }
    this.pinned.set(objectNumber, { decoded, cost, warned });
    this.pinnedCost += cost;
    for (const [oldestNumber, oldest] of this.pinned) {
      if (this.pinned.size <= PINNED_STREAMS && this.pinnedCost <= this.context.maxPinnedObjectStreamBytes) {
        break;
      }
      this.pinned.delete(oldestNumber);
      this.pinnedCost -= oldest.cost;
      this.keepSpare(oldestNumber, oldest);
    }
    this.holding.settle();
    return decoded.stream;
  }

  /**
   * Takes what the parsed objects, the spare streams and the pinned streams cost through `count`, the call's count of what it holds, until the function returned is called, which gives it all back and returns to the count attached before, so that a call made inside another on the same document counts the caches in its own count.
   * The caches keep what fits in the count's room: as they grow, and when they are attached, they drop what does not fit, least recently used first, the parsed objects before the spare streams and those before the pinned streams, and `dropHeld` drops what another holder needs. What they drop is read and charged again when it is next used.
   */
  holdIn(count: ElasticCount): () => void {
    return this.holding.holdIn(count);
  }

  /** Drops what the caches keep, least recently used first, as `holdIn` orders them, until they cost `bytes` less or keep nothing, and gives back what they dropped. Nothing is dropped while the caches are being brought within the count. */
  dropHeld(bytes: number): void {
    this.holding.drop(() => {
      this.dropPast(this.heldCost() - bytes);
    });
  }

  /** What the two object streams used last cost, without which reading objects of two streams in turn, as pages and their Resources can be, decodes one for each object. `dropHeld` drops them after everything else. */
  get lastUsedBytes(): number {
    return [...this.pinned.values()].slice(-2).reduce((bytes, { cost }) => bytes + cost, 0);
  }

  // Drops what the caches keep until they cost at most `limit` or keep nothing.
  private dropPast(limit: number): void {
    while (this.heldCost() > limit && this.dropOldest()) {
      // Each step drops one entry.
    }
  }

  // What the parsed objects, the spare streams and the pinned streams cost together.
  private heldCost(): number {
    return this.cached + this.spareCost + this.pinnedCost;
  }

  // Drops the parsed object or join used least recently, or else the spare stream, or else the pinned stream; false when none is kept.
  private dropOldest(): boolean {
    const entry = this.cache.oldest();
    if (entry !== undefined) {
      this.cache.delete(cacheKey(entry));
      this.cached -= entry.cost;
      return true;
    }
    const [spare] = this.spare;
    if (spare !== undefined) {
      this.spare.delete(spare[0]);
      this.spareCost -= spare[1].cost;
      return true;
    }
    const [pinned] = this.pinned;
    if (pinned !== undefined) {
      this.pinned.delete(pinned[0]);
      this.pinnedCost -= pinned[1].cost;
      return true;
    }
    return false;
  }

  // Adds a stream that left the pinned ones to the spare pool, then evicts the other spare streams, least recently used first, until the pool is within its budget. A stream costing more than the whole budget is dropped instead, so that it does not empty the pool.
  private keepSpare(objectNumber: number, stream: CachedStream): void {
    if (stream.cost > this.context.parsedObjectCacheBytes) {
      return;
    }
    this.spare.set(objectNumber, stream);
    this.spareCost += stream.cost;
    for (const [number, oldest] of this.spare) {
      if (this.spareCost <= this.context.parsedObjectCacheBytes) {
        return;
      }
      this.spare.delete(number);
      this.spareCost -= oldest.cost;
    }
  }

  // Decodes object stream `objectNumber`. Given its decoded form from the spare pool, and when the stream object read now spans the same data, it instead reads only the objects a decode reads, in the same order, so that the parsed objects kept, and every error, are those a decode would leave.
  private decode(objectNumber: number, spare?: Decoded): Decoded {
    const entry = this.index.get(objectNumber);
    // Table 18, type 2: "The generation number of the object stream shall be implicitly 0."
    if (entry.type !== IN_FILE || entry.generation !== 0) {
      throw new ParseError(`object stream ${String(objectNumber)} has no in-file entry with generation 0`, 0);
    }
    if (this.inProgress(objectNumber)) {
      throw new ParseError(`cyclic dependency while decoding object stream ${String(objectNumber)}`, entry.location);
    }
    const object = this.load(objectNumber);
    // Keep resolution active through Filter and DecodeParms dereferencing (ISO 32000-1:2008, 7.3.8.2, Table 5), after load has finished parsing the stream.
    this.nest();
    this.decoding.add(objectNumber);
    try {
      const deref = (value: PdfDirectObject | undefined): PdfObject | undefined => this.deref(value);
      // A parse made while the resolution of the stream's Length was in progress ends elsewhere than one made after it.
      const span = object?.source.kind === 'file' ? object.source.stream : undefined;
      if (spare !== undefined && object?.value.kind === 'stream' && span?.dataStart === spare.dataStart && span.dataEnd === spare.dataEnd) {
        readDecodeInputs(object.value, deref, currentMeter());
        return spare;
      }
      this.announceStream(objectNumber);
      const stream = decodeObjectStream(
        objectNumber,
        object?.value ?? { kind: 'null' },
        { ...this.context, deref, joinIdentity: this.joinStream },
        currentMeter(),
      );
      return { stream, dataStart: span?.dataStart ?? -1, dataEnd: span?.dataEnd ?? -1 };
    } finally {
      this.decoding.delete(objectNumber);
      this.depth--;
    }
  }

  /**
   * The syntax of object-stream member `objectNumber`, for reading it again to copy or compare it verbatim; undefined for an object no object stream holds, or a member its stream does not list.
   * Unless the member's parsed object is cached, reading its syntax is reported to beforeRead as a parse of the member, before its object stream is decoded.
   */
  memberSyntax(objectNumber: number): Uint8Array | undefined {
    this.enter();
    const entry = this.index.get(objectNumber);
    if (entry.type !== COMPRESSED) {
      return undefined;
    }
    if (this.keptObject(objectNumber) === undefined) {
      this.announceObject(objectNumber);
    }
    const stream = this.objectStream(entry.location);
    const member = stream.members[entry.generation];
    return member === undefined ? undefined : stream.data.subarray(member.start, member.end);
  }

  private parseCompressed(objectNumber: number, streamNumber: number, index: number, aside: Aside | undefined): StoredObject {
    const stream = aside === undefined ? this.objectStream(streamNumber) : aside(() => this.objectStream(streamNumber));
    let clean = true;
    const value = parseMember(
      stream,
      { objectNumber, index },
      {
        ...this.context,
        warn: warning => {
          clean = false;
          this.noteDuplicateKey(objectNumber, warning);
          this.context.warn(warning);
        },
      },
      currentMeter(),
    );
    const member = stream.members[index];
    const source: CompressedSource = { kind: 'compressed', streamNumber, index, valueStart: member?.start ?? 0, valueEnd: member?.end ?? 0, clean };
    return { objectNumber, generation: 0, value, source };
  }

  private noteDuplicateKey(objectNumber: number, warning: LoadWarning): void {
    if (warning.code === 'duplicate-key') {
      this.duplicateKeys.add(objectNumber);
    }
  }

  /** Whether a dictionary in the object, as parsed from the source, holds a key more than once (ISO 32000-1:2008, 7.3.7: "Multiple entries in the same dictionary shall not have the same key"). */
  hasDuplicateKeys(objectNumber: number): boolean {
    return this.duplicateKeys.has(objectNumber);
  }

  /**
   * Parses an object from its span, bypassing the cache; undefined for free and absent object numbers. With `data` 'skip', a stream's data is left empty.
   * `aside` runs the reads of other objects the parse needs: resolving an indirect Length, and decoding the object stream that holds the object.
   */
  parse(objectNumber: number, data: 'read' | 'skip' = 'read', aside?: Aside): StoredObject | undefined {
    this.enter();
    const entry = this.index.get(objectNumber);
    if (entry.type === COMPRESSED) {
      this.announceObject(objectNumber);
      return this.parseCompressed(objectNumber, entry.location, entry.generation, aside);
    }
    if (entry.type !== IN_FILE) {
      return undefined;
    }
    this.announceObject(objectNumber);
    // ISO 32000-1:2008, 7.5.4: an in-use entry gives the offset of "the beginning of the object", its header "n g obj" (7.3.10).
    if (!this.headerHolds(objectNumber, entry.location, entry.generation)) {
      throw new ParseError(`object ${String(objectNumber)} is not at its cross-reference offset`, entry.location, 'xref-entry-offset');
    }
    this.nest();
    this.resolving.add(objectNumber);
    try {
      const context = {
        ...this.context,
        warn: (warning: LoadWarning): void => {
          this.noteDuplicateKey(objectNumber, warning);
          this.context.warn(warning);
        },
      };
      return this.parseInFile(objectNumber, entry, context, data, (number, generation) =>
        aside === undefined ? this.resolveLength(number, generation) : aside(() => this.resolveLength(number, generation)),
      );
    } finally {
      this.resolving.delete(objectNumber);
      this.depth--;
    }
  }

  // Parses the object of the file at the offset of its in-use entry, and refuses one whose header gives another object number or generation (ISO 32000-1:2008, 7.3.10 and 7.5.4). Every parse of an object of the file is this one, so that reading it again for its spelling judges what was read.
  private parseInFile(
    objectNumber: number,
    entry: { readonly location: number; readonly generation: number },
    context: LexContext,
    data: 'read' | 'skip',
    resolveLength: (objectNumber: number, generation: number) => number | undefined,
  ): ParsedIndirectObject {
    const parsed = this.source.parseAt(entry.location, context, currentMeter(), (window, local, lexContext, parseMeter) =>
      parseIndirectObject(
        window,
        local,
        {
          ...lexContext,
          maxNesting: this.context.maxNesting,
          maxObjectValues: this.context.maxObjectValues,
          resolveLength,
          endstreams: this.endstreams,
          source: this.source,
          data,
        },
        parseMeter,
      ),
    );
    if (parsed.objectNumber !== objectNumber || parsed.generation !== entry.generation) {
      throw new ParseError(`object ${String(objectNumber)} ${String(entry.generation)} is not at its cross-reference offset`, entry.location);
    }
    return parsed;
  }

  /**
   * The parsed object from the cache when present, and otherwise parsed without a stream's data, a stream then not cached: its data is then empty, and its source says where the data is, without allocating views of that data.
   * A stream whose Length does not hold is read as load reads it, its end found from the index of the source's endstream keywords, with the same span.
   * `aside` runs the reads of other objects a parse needs, as for `parse`; a cached object needs none.
   */
  loadWithoutData(objectNumber: number, aside?: Aside): StoredObject | undefined {
    this.enter();
    this.watcher?.(objectNumber);
    const hit = this.cachedObject(objectNumber);
    if (hit !== undefined) {
      this.cache.setNewest(hit);
      return hit.object;
    }
    const held = this.heldObject(objectNumber);
    if (held !== undefined) {
      return held.object;
    }
    const reports = this.reports;
    const object = this.parse(objectNumber, 'skip', aside);
    // Only a stream lacks anything a later read needs, so any other object is cached as load caches it.
    if (object !== undefined && object.value.kind !== 'stream') {
      this.remember(object, this.warnedSince(reports));
    }
    return object;
  }

  /**
   * Begins a call on the document, inside the call running on it when one is, and returns what ends it.
   * A call that ends with its warnings dropped drops each parsed object, decoded object stream and dangling reference kept during it whose read reported a warning, itself or through a read it made, or used something else dropped with it, so that the next read parses, decodes and warns again; what was read without a warning, or before the call, stays.
   */
  beginCall(): (outcome: CallOutcome) => void {
    const call: StoreCall = { outer: this.call, state: 'running' };
    this.call = call;
    const { reports } = this;
    return outcome => {
      this.call = call.outer;
      call.state = outcome === 'drop' ? 'forgotten' : 'kept';
      if (outcome === 'drop' && this.reports !== reports) {
        this.dropForgotten();
      }
    };
  }

  // Drops from the caches what a forgotten call reported warnings of; what is held for a running operation is passed over when it is next asked for.
  private dropForgotten(): void {
    for (let entry = this.cache.oldest(); entry !== undefined;) {
      // Deleting an entry clears its links, so the next one is read first.
      const next = entry.newer;
      if ('object' in entry && forgotten(entry)) {
        this.cache.delete(entry.object.objectNumber);
        this.cached -= entry.cost;
      }
      entry = next;
    }
    for (const [objectNumber, dangling] of this.dangling) {
      if (forgotten(dangling)) {
        this.dangling.delete(objectNumber);
      }
    }
    for (const [objectNumber, pinned] of this.pinned) {
      if (forgotten(pinned)) {
        this.pinned.delete(objectNumber);
        this.pinnedCost -= pinned.cost;
      }
    }
    for (const [objectNumber, spare] of this.spare) {
      if (forgotten(spare)) {
        this.spare.delete(objectNumber);
        this.spareCost -= spare.cost;
      }
    }
  }

  /** Tells a watcher that an object was read otherwise than from the store, as one that was set is. */
  noteRead(objectNumber: number): void {
    this.enter();
    this.watcher?.(objectNumber);
  }

  /** Runs `run`, calling `seen` with the number of each object read from the store meanwhile, from the cache or not. */
  watch<T>(seen: (objectNumber: number) => void, run: () => T): T {
    const outer = this.watcher;
    this.watcher = seen;
    try {
      return run();
    } finally {
      this.watcher = outer;
    }
  }

  /**
   * How the source writes object `objectNumber`, read again from its bytes: whether it is regular, and whether a literal string in it holds a CARRIAGE RETURN.
   * An object is regular where no number or name in it is one `LexContext.irregularToken` reports, its stream ends where its Length says, and the object that holds an indirect Length is regular and no stream; a member of an object stream, where the stream's own object is regular so, with a Length that is direct or held in an object of the file (ISO 32000-1:2008, 7.5.7), and the header of the stream gives one pair of numbers a member, with no object number twice and offsets that increase.
   * Nothing further is followed, so no chain or cycle of Length objects or object streams is walked. A free object number is regular, one the cross-reference data has no entry for is not, and neither is an object that cannot be read again.
   * The read charges the operation as a parse does, once for each object of a document and once for each object that holds a Length however many streams name it, and leaves the parsed objects kept, the decoded object streams kept and their order, the warnings and the repeated keys as they are. `decoded` keeps the object streams decoded for the calls that share it, where the store does not hold them.
   * Only what must pass through every tolerant reader is thrown: the exhaustion of an operation's budget, a read that beforeRead refused, and a read of the source that failed or returned what it must not.
   */
  spelling(objectNumber: number, decoded: DecodedStreams = new Map<number, DecodedObjectStream>()): Spelling {
    this.enter();
    const known = this.spellings.get(objectNumber);
    if (known !== undefined) {
      return known;
    }
    let spelling = IRREGULAR;
    try {
      const entry = this.index.get(objectNumber);
      if (entry.type === COMPRESSED) {
        spelling = this.container(entry.location, decoded) ? this.member(objectNumber, entry, decoded).spelling : IRREGULAR;
      } else if (entry.type === IN_FILE) {
        spelling = this.inFile(objectNumber, decoded);
      } else {
        // Ghostscript 10.05.1 looks in the body of the file for an object the cross-reference data has no entry for, and reads one written there, where this reads null; Ghostscript, MuPDF 1.25.1 and Poppler 25.03 read a free one as null.
        spelling = entry.type === ABSENT ? IRREGULAR : REGULAR;
      }
    } catch (error: unknown) {
      if (mustPropagate(error)) {
        throw error;
      }
    }
    this.spellings.set(objectNumber, spelling);
    return spelling;
  }

  // Reads an object of the file again from its span, without the store's caches or its record of what is being read. `lengthOf` gives the value of an indirect Length.
  private reread(objectNumber: number, data: 'read' | 'skip', lengthOf: (objectNumber: number) => number | undefined): Reread {
    this.announceObject(objectNumber);
    const entry = this.index.get(objectNumber);
    // What the parse's callbacks find.
    const read = { regular: true, carriageReturn: false };
    const lengths: Array<number> = [];
    const context: StoreContext = {
      ...this.context,
      // The warnings were reported when the object was first read. A stream that does not end where its Length says is read otherwise by Ghostscript 10.05.1 and Poppler 25.03, which read to the Length; all three renderers read an object without endobj at the offset the cross-reference data gives, as this does, but for an integer, which MuPDF 1.25.1 reads on as the start of a reference into the next object.
      warn: warning => {
        read.regular &&= warning.code !== 'stream-length-recovered';
      },
      irregularToken: recordIn(read),
    };
    const parsed = this.parseInFile(objectNumber, entry, context, data, number => {
      lengths.push(number);
      return lengthOf(number);
    });
    return {
      value: parsed.value,
      spelling: { regular: read.regular && closedInteger(parsed.value, parsed.source), carriageReturn: read.carriageReturn },
      lengths,
    };
  }

  // An object of the file that the store keeps parsed, with the tokens of its value read again and nothing built from them: the same answer as reading it again whole, for the bytes of the value alone. Undefined for an object the store does not keep.
  private scanned(objectNumber: number, lengthOf: (objectNumber: number) => number | undefined): Reread | undefined {
    const kept = this.keptObject(objectNumber);
    if (kept?.source.kind !== 'file') {
      return undefined;
    }
    const { value, source } = kept;
    const end = source.stream?.dictionaryEnd ?? source.valueEnd;
    const spelling = { regular: true, carriageReturn: false };
    const context: LexContext = {
      maxTokenBytes: this.context.maxTokenBytes,
      maxObjectBytes: this.context.maxObjectBytes,
      warn: quietly,
      irregularToken: recordIn(spelling),
    };
    const meter = currentMeter();
    this.source.parseAt(source.valueStart, context, meter, (window, local, lexContext, parseMeter) => {
      const lexer = new Lexer(window, local, lexContext);
      try {
        for (let token = lexer.peek(); token.kind !== 'eof' && window.base + token.start < end; token = lexer.peek()) {
          lexer.next();
        }
      } finally {
        chargeLexer(parseMeter, lexer);
      }
    });
    spelling.regular &&= closedInteger(value, source);
    // A stream ends where its Length says when the Length is the length of the data it was read with.
    const lengths: Array<number> = [];
    if (value.kind === 'stream' && source.stream !== undefined) {
      const length = value.dictionary.get(LENGTH);
      if (length?.kind === 'reference') {
        lengths.push(length.objectNumber);
      }
      const declared = length?.kind === 'reference' ? lengthOf(length.objectNumber) : length?.kind === 'integer' ? length.value : undefined;
      spelling.regular &&= declared === source.stream.dataEnd - source.stream.dataStart;
    }
    return { value, spelling, lengths };
  }

  // An object of the file read as the Length of a stream, or as a value a decode needs: with no Length of its own followed.
  private leaf(objectNumber: number): Reread {
    return this.reread(objectNumber, 'skip', () => undefined);
  }

  // An object that holds a Length, of the file or a member of an object stream, read once however many streams name it: its value where it is a length, and whether it is regular and no stream with a Length of its own. A member is read only where its object stream can hold regular members, through `decoded`. Kept only once the read has finished; one that cannot be read is no length and not regular.
  private lengthHolder(objectNumber: number, decoded: DecodedStreams = new Map<number, DecodedObjectStream>()): LengthHolder {
    const known = this.lengthHolders.get(objectNumber);
    if (known !== undefined) {
      return known;
    }
    let holder: LengthHolder = { length: undefined, regular: false };
    try {
      const entry = this.index.get(objectNumber);
      let read: Reread | undefined;
      if (entry.type === IN_FILE) {
        read = this.leaf(objectNumber);
      } else if (entry.type === COMPRESSED && this.container(entry.location, decoded)) {
        read = this.member(objectNumber, entry, decoded);
      }
      if (read !== undefined) {
        const { value, spelling, lengths } = read;
        holder = { length: value.kind === 'integer' && value.value >= 0 ? value.value : undefined, regular: spelling.regular && lengths.length === 0 };
      }
    } catch (error: unknown) {
      if (mustPropagate(error)) {
        throw error;
      }
    }
    this.lengthHolders.set(objectNumber, holder);
    return holder;
  }

  // The value of an indirect Length held in an object of the file, and nothing for one held elsewhere.
  private lengthInFile(objectNumber: number): number | undefined {
    return this.index.get(objectNumber).type === IN_FILE ? this.lengthHolder(objectNumber).length : undefined;
  }

  // Whether the object that holds a Length in the file is regular: no stream with a Length of its own.
  private regularLength(objectNumber: number): boolean {
    return this.index.get(objectNumber).type === IN_FILE && this.lengthHolder(objectNumber).regular;
  }

  // An object of the file, whose stream's Length an object of the file or a member of an object stream holds.
  private inFile(objectNumber: number, decoded: DecodedStreams): Spelling {
    const lengthOf = (length: number): number | undefined => this.lengthHolder(length, decoded).length;
    const { spelling, lengths } = this.scanned(objectNumber, lengthOf) ?? this.reread(objectNumber, 'skip', lengthOf);
    const regular = spelling.regular && lengths.every(length => this.lengthHolder(length, decoded).regular);
    return { regular, carriageReturn: spelling.carriageReturn };
  }

  // Whether an object stream is one whose members can be regular: an object of the file, regular with a Length that is direct or held in an object of the file, and with a regular header. Read once for each stream, and kept only once the read has finished, so that a read the budget ends is made again in full.
  private container(streamNumber: number, decoded: DecodedStreams): boolean {
    const known = this.containers.get(streamNumber);
    if (known !== undefined) {
      return known;
    }
    const entry = this.index.get(streamNumber);
    let regular = false;
    try {
      if (entry.type === IN_FILE && entry.generation === 0) {
        const { spelling, lengths } = this.reread(streamNumber, 'skip', length => this.lengthInFile(length));
        regular = spelling.regular && lengths.every(length => this.regularLength(length)) && this.regularHeader(this.decodedStream(streamNumber, decoded));
      }
    } catch (error: unknown) {
      if (mustPropagate(error)) {
        throw error;
      }
    }
    this.containers.set(streamNumber, regular);
    return regular;
  }

  // A decoded object stream from where the store keeps it, without moving it there, or decoded for `decoded` alone.
  private decodedStream(streamNumber: number, decoded: DecodedStreams): DecodedObjectStream {
    const kept =
      this.pinned.get(streamNumber)?.decoded.stream ??
      this.heldStream(streamNumber)?.stream ??
      this.spare.get(streamNumber)?.decoded.stream ??
      decoded.get(streamNumber);
    if (kept !== undefined) {
      return kept;
    }
    const value = this.keptObject(streamNumber)?.value ?? this.reread(streamNumber, 'read', length => this.lengthInFile(length)).value;
    // What a decode reads besides the stream is read as a Length is: from an object of the file, which the store's caches are not asked for.
    const deref = (item: PdfDirectObject | undefined): PdfObject | undefined => {
      if (item?.kind !== 'reference') {
        return item;
      }
      if (this.index.get(item.objectNumber).type !== IN_FILE) {
        throw new ParseError(`object stream ${String(streamNumber)} is decoded with an object that is no object of the file`, 0);
      }
      return this.keptObject(item.objectNumber)?.value ?? this.leaf(item.objectNumber).value;
    };
    this.announceStream(streamNumber);
    const held = decoded.decoding === undefined ? undefined : new TakenCount(decoded.decoding);
    let stream: DecodedObjectStream;
    try {
      stream = decodeObjectStream(streamNumber, value, { ...this.context, warn: quietly, deref, held }, currentMeter());
    } finally {
      held?.release(held.bytes);
    }
    decoded.set(streamNumber, stream, this.decodedCost(stream));
    return stream;
  }

  // Whether the header of an object stream gives one pair of numbers a member, none of them irregular, with no object number twice and offsets that increase (7.5.7: "The offsets shall be in increasing order"): Poppler 25.03 refuses a stream whose offsets decrease, and MuPDF 1.25.1 reads the first member of a repeated number.
  private regularHeader(stream: DecodedObjectStream): boolean {
    let regular = true;
    const lexer = new Lexer({ bytes: stream.data.subarray(0, stream.first), base: 0, final: true }, 0, {
      maxTokenBytes: this.context.maxTokenBytes,
      maxObjectBytes: this.context.maxObjectBytes,
      warn: quietly,
      irregularToken: () => {
        regular = false;
      },
    });
    const numbers = new Set<number>();
    let last = -1;
    let count = 0;
    try {
      for (let token = lexer.next(); token.kind !== 'eof'; token = lexer.next()) {
        const number = token.kind === 'integer' ? token.value : -1;
        if (count % 2 === 0) {
          regular &&= number >= 0 && !numbers.has(number);
          numbers.add(number);
        } else {
          regular &&= number > last;
          last = number;
        }
        count++;
      }
    } finally {
      chargeLexer(currentMeter(), lexer);
    }
    return regular && count === stream.members.length * 2;
  }

  // A member of an object stream whose container is regular, read with a context of its own so that its warnings, reported when it was first read, are not reported again.
  private member(objectNumber: number, entry: { readonly location: number; readonly generation: number }, decoded: DecodedStreams): Reread {
    const spelling = { regular: true, carriageReturn: false };
    this.announceObject(objectNumber);
    const value = parseMember(
      this.decodedStream(entry.location, decoded),
      { objectNumber, index: entry.generation },
      {
        ...this.context,
        warn: quietly,
        irregularToken: recordIn(spelling),
      },
      currentMeter(),
    );
    return { value, spelling, lengths: [] };
  }

  /** The parsed object, from the cache when present. */
  load(objectNumber: number): StoredObject | undefined {
    this.enter();
    this.watcher?.(objectNumber);
    const hit = this.cachedObject(objectNumber);
    if (hit !== undefined) {
      this.cache.setNewest(hit);
      this.serve(hit);
      return hit.object;
    }
    const held = this.heldObject(objectNumber);
    if (held !== undefined) {
      this.serve(held);
      return held.object;
    }
    const reports = this.reports;
    const object = this.parse(objectNumber);
    if (object !== undefined) {
      this.remember(object, this.warnedSince(reports));
    }
    return object;
  }

  /**
   * Resolves `objectNumber generation R`. ISO 32000-1:2008, 7.3.10: "An indirect reference to an undefined object shall not be considered an error by a conforming reader; it shall be treated as a reference to the null object."
   * pdfwright throws ParseError for a reference whose generation differs from the in-use entry's unless generationMismatch is 'null'.
   */
  resolve(objectNumber: number, generation: number): PdfObject {
    this.enter();
    const entry = this.index.get(objectNumber);
    if (entry.type !== IN_FILE && entry.type !== COMPRESSED) {
      this.watcher?.(objectNumber);
      const dangling = this.dangling.get(objectNumber);
      if (dangling === undefined) {
        if (this.dangling.size < MAX_LOAD_WARNINGS) {
          this.dangling.set(objectNumber, { warned: this.call });
        }
        this.context.warn({
          code: 'dangling-reference',
          detail: `reference ${String(objectNumber)} ${String(generation)} R has no in-use object and reads as null`,
          objectNumber,
        });
      } else {
        this.serve(dangling);
      }
      return { kind: 'null' };
    }
    const expected = entry.type === IN_FILE ? entry.generation : 0;
    if (generation !== expected) {
      return this.mismatched(objectNumber, generation, expected, entry.type === IN_FILE ? entry.location : 0);
    }
    return this.load(objectNumber)?.value ?? { kind: 'null' };
  }

  /** Reads `objectNumber generation R`, whose object is in use with the generation `expected`, under the generationMismatch policy: GenerationMismatchError at `offset` under 'error', and otherwise a warning and null. */
  mismatched(objectNumber: number, generation: number, expected: number, offset: number): PdfObject {
    const detail = `reference ${String(objectNumber)} ${String(generation)} R names generation ${String(generation)}, but the in-use entry has generation ${String(expected)}`;
    if (this.context.generationMismatch === 'error') {
      throw new GenerationMismatchError(detail, offset);
    }
    this.context.warn({ code: 'generation-mismatch', detail, objectNumber });
    return { kind: 'null' };
  }

  /** Follows a reference to its object; other values are returned unchanged. */
  deref(value: PdfDirectObject | undefined): PdfObject | undefined {
    if (value?.kind !== 'reference') {
      return value;
    }
    return this.resolve(value.objectNumber, value.generation);
  }
}
