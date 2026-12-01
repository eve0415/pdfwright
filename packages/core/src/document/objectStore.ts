import type { PdfDirectObject, PdfObject } from '../object/pdfObject.ts';
import type { ByteSource } from '../parse/byteSource.ts';
import type { FileSource } from '../parse/indirectObject.ts';
import type { LoadWarning } from '../parse/loadWarning.ts';
import type { FileParseLimits } from '../parse/parseObject.ts';
import type { ObjectIndex } from '../xref/objectIndex.ts';
import type { DecodedObjectStream, ObjectStreamContext } from '../xref/objectStream.ts';

import { GenerationMismatchError } from '../error/generationMismatchError.ts';
import { ParseError } from '../error/parseError.ts';
import { ResourceLimitError } from '../error/resourceLimitError.ts';
import { readDecodeInputs } from '../filter/decodeStream.ts';
import { parseIndirectObject } from '../parse/indirectObject.ts';
import { COMPRESSED, IN_FILE } from '../xref/objectIndex.ts';
import { decodeObjectStream, parseMember } from '../xref/objectStream.ts';

import { currentMeter } from './operation.ts';

export interface StoreContext extends ObjectStreamContext {
  readonly generationMismatch: 'error' | 'null';
  /** Approximate budget, in bytes, of each of the cache of parsed objects and the pool of spare decoded object streams; the four object streams used last are kept decoded outside both. */
  readonly parsedObjectCacheBytes: number;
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

// Stream data is free while it is a view of the source; data copied because it spans segments counts in full.
const objectCost = (object: StoredObject, source: ByteSource): number => {
  const { value } = object;
  const data = value.kind === 'stream' && !source.holds(value.data) ? value.data.byteLength : 0;
  return heapEstimate(syntaxLength(object.source)) + data;
};

// Heap bytes per member of a decoded object stream, for its member table; 56 were measured.
const BYTES_PER_MEMBER = 64;

// Heap bytes per spare decoded object stream, for the stream and its entry in the pool whatever its data and members; 292 were measured.
const BYTES_PER_STREAM = 320;

// Decoded object streams always kept, the most recently used, whatever their size and outside parsedObjectCacheBytes.
const PINNED_STREAMS = 4;

// House limit, not a PDF rule: parses of in-file objects and decodes of object streams nested in one another, as resolving a stream's Length, Filter or DecodeParms nests them, at most this many deep, so that a chain of such references cannot exhaust the call stack.
const MAX_RESOLUTION_DEPTH = 32;

// A parsed object or a spare decoded object stream, with the cost it was counted at.
interface CachedObject {
  readonly object: StoredObject;
  readonly cost: number;
}

// A decoded object stream with the span of the stream data it was decoded from.
interface Decoded {
  readonly stream: DecodedObjectStream;
  readonly dataStart: number;
  readonly dataEnd: number;
}

interface CachedStream {
  readonly decoded: Decoded;
  readonly cost: number;
}

const ENDSTREAM = [0x65, 0x6e, 0x64, 0x73, 0x74, 0x72, 0x65, 0x61, 0x6d];

/** The objects of a source file: resolved lazily from their byte spans and kept in a bounded cache. */
export class ObjectStore {
  readonly source: ByteSource;
  readonly index: ObjectIndex;
  private readonly context: StoreContext;
  // Parsed objects, least recently used first, costing at most parsedObjectCacheBytes apart from the one added last, and, after an object is added again by a parse nested in its own parse, apart from those added after its earlier place until the next add.
  private readonly cache = new Map<number, CachedObject>();
  private cached = 0;
  // Decoded object streams that left the pinned ones, least recently used first, in a pool of their own that costs at most parsedObjectCacheBytes; parsed objects and spare streams never evict each other.
  private readonly spare = new Map<number, CachedStream>();
  private spareCost = 0;
  // The PINNED_STREAMS decoded object streams used last, least recently used first, kept outside the cache and its budget so that reading members of up to that many streams in turn decodes each once.
  private readonly pinned = new Map<number, Decoded>();
  // In-file objects being parsed.
  private readonly resolving = new Set<number>();
  // Object streams being decoded, from the end of the stream object's parse until the decode returns; a parse nested in the decode does not clear it.
  private readonly decoding = new Set<number>();
  // Parses and decodes in progress, each nested in the one before; at most MAX_RESOLUTION_DEPTH.
  private depth = 0;
  private readonly duplicateKeys = new Set<number>();
  private readonly dangling = new Set<string>();
  private lastEndstream: number | undefined;

  constructor(source: ByteSource, index: ObjectIndex, context: StoreContext) {
    this.source = source;
    this.index = index;
    this.context = context;
  }

  /** Parsing limits retained from the load and reused when source syntax is parsed again. */
  get parseLimits(): FileParseLimits {
    return this.context;
  }

  // Adds a parsed object as the most recently used, then trims the cache to its budget without evicting that object.
  private remember(object: StoredObject): void {
    // A parse nested in a parse of the same object adds it twice; the later copy takes the earlier one's place in the order and replaces its cost.
    const earlier = this.cache.get(object.objectNumber);
    if (earlier !== undefined) {
      this.cached -= earlier.cost;
    }
    const cost = objectCost(object, this.source);
    this.cache.set(object.objectNumber, { object, cost });
    this.cached += cost;
    this.trim(object.objectNumber);
  }

  // Evicts parsed objects other than `kept`, least recently used first, until the cache is within its budget; each eviction removes one entry, so the work is constant per entry added.
  private trim(kept: number): void {
    for (const [number, oldest] of this.cache) {
      if (this.cached <= this.context.parsedObjectCacheBytes || number === kept) {
        return;
      }
      this.cache.delete(number);
      this.cached -= oldest.cost;
    }
  }

  // Decoded data is free while it is a view of the source, as stream data is; each member costs its entry in the member table, and the stream its own entry, so that no stream is free.
  private decodedCost(stream: DecodedObjectStream): number {
    const data = this.source.holds(stream.data) ? 0 : stream.data.byteLength;
    return BYTES_PER_STREAM + data + BYTES_PER_MEMBER * stream.members.length;
  }

  // Counts one more parse or decode nested in those in progress, refusing it past MAX_RESOLUTION_DEPTH. Every caller decrements the count in a finally block entered right after.
  private nest(): void {
    if (this.depth >= MAX_RESOLUTION_DEPTH) {
      throw new ResourceLimitError(
        'stream-resolution-depth',
        `resolving stream Length, Filter or DecodeParms entries nests more than ${String(MAX_RESOLUTION_DEPTH)} object parses and object-stream decodes`,
      );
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
   * The decoded object stream `objectNumber`. The four streams used last stay decoded outside the cache, whatever their size, and do not count against parsedObjectCacheBytes.
   * A stream that leaves those four joins a spare pool of its own, bounded by the same number of bytes as the parsed objects, and is read from there without decoding it again.
   * Warnings from decoding a stream are reported when it is decoded, so a stream read again from the four or from the spare pool reports none of them again.
   */
  objectStream(objectNumber: number): DecodedObjectStream {
    const pinned = this.pinned.get(objectNumber);
    if (pinned !== undefined) {
      this.pinned.delete(objectNumber);
      this.pinned.set(objectNumber, pinned);
      return pinned.stream;
    }
    const spare = this.spare.get(objectNumber);
    if (spare !== undefined) {
      this.spare.delete(objectNumber);
      this.spareCost -= spare.cost;
    }
    const decoded = this.decode(objectNumber, spare?.decoded);
    // Pinned after decoding, since a decode that resolves a member of another object stream pins that stream first.
    this.pinned.set(objectNumber, decoded);
    for (const [oldestNumber, oldest] of this.pinned) {
      if (this.pinned.size <= PINNED_STREAMS) {
        break;
      }
      this.pinned.delete(oldestNumber);
      this.keepSpare(oldestNumber, oldest);
    }
    return decoded.stream;
  }

  // Adds a stream that left the pinned ones to the spare pool, then evicts the other spare streams, least recently used first, until the pool is within its budget. A stream costing more than the whole budget is dropped instead, so that it does not empty the pool.
  private keepSpare(objectNumber: number, decoded: Decoded): void {
    const cost = this.decodedCost(decoded.stream);
    if (cost > this.context.parsedObjectCacheBytes) {
      return;
    }
    this.spare.set(objectNumber, { decoded, cost });
    this.spareCost += cost;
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
        readDecodeInputs(object.value, deref);
        return spare;
      }
      const stream = decodeObjectStream(objectNumber, object?.value ?? { kind: 'null' }, { ...this.context, deref }, currentMeter());
      return { stream, dataStart: span?.dataStart ?? -1, dataEnd: span?.dataEnd ?? -1 };
    } finally {
      this.decoding.delete(objectNumber);
      this.depth--;
    }
  }

  private parseCompressed(objectNumber: number, streamNumber: number, index: number): StoredObject {
    const stream = this.objectStream(streamNumber);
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

  private endstreamHint(): number {
    this.lastEndstream ??= this.source.lastIndexOf(ENDSTREAM);
    return this.lastEndstream;
  }

  /** Whether a dictionary in the object, as parsed from the source, holds a key more than once (ISO 32000-1:2008, 7.3.7: "Multiple entries in the same dictionary shall not have the same key"). */
  hasDuplicateKeys(objectNumber: number): boolean {
    return this.duplicateKeys.has(objectNumber);
  }

  /** Parses an object from its span, bypassing the cache; undefined for free and absent object numbers. With `data` 'skip', a stream's data is left empty. */
  parse(objectNumber: number, data: 'read' | 'skip' = 'read'): StoredObject | undefined {
    const entry = this.index.get(objectNumber);
    if (entry.type === COMPRESSED) {
      return this.parseCompressed(objectNumber, entry.location, entry.generation);
    }
    if (entry.type !== IN_FILE) {
      return undefined;
    }
    this.nest();
    this.resolving.add(objectNumber);
    try {
      const meter = currentMeter();
      const context = {
        ...this.context,
        warn: (warning: LoadWarning): void => {
          this.noteDuplicateKey(objectNumber, warning);
          this.context.warn(warning);
        },
      };
      const parsed = this.source.parseAt(entry.location, context, (window, local, lexContext) =>
        parseIndirectObject(
          window,
          local,
          {
            ...lexContext,
            maxNesting: this.context.maxNesting,
            maxObjectValues: this.context.maxObjectValues,
            resolveLength: (number, generation) => this.resolveLength(number, generation),
            lastEndstream: () => this.endstreamHint(),
            source: this.source,
            data,
          },
          meter,
        ),
      );
      if (parsed.objectNumber !== objectNumber || parsed.generation !== entry.generation) {
        throw new ParseError(`object ${String(objectNumber)} ${String(entry.generation)} is not at its cross-reference offset`, entry.location);
      }
      return parsed;
    } finally {
      this.resolving.delete(objectNumber);
      this.depth--;
    }
  }

  /**
   * The parsed object from the cache when present, and otherwise parsed without a stream's data, a stream then not cached: its data is then empty, and its source says where the data is, so that no data that spans segments is copied.
   * A stream whose Length does not hold is read as load reads it, its end found through windows that may copy data, with the same span.
   */
  loadWithoutData(objectNumber: number): StoredObject | undefined {
    const hit = this.cache.get(objectNumber);
    if (hit !== undefined) {
      this.cache.delete(objectNumber);
      this.cache.set(objectNumber, hit);
      return hit.object;
    }
    const object = this.parse(objectNumber, 'skip');
    // Only a stream lacks anything a later read needs, so any other object is cached as load caches it.
    if (object !== undefined && object.value.kind !== 'stream') {
      this.remember(object);
    }
    return object;
  }

  /** The parsed object, from the cache when present. */
  load(objectNumber: number): StoredObject | undefined {
    const hit = this.cache.get(objectNumber);
    if (hit !== undefined) {
      this.cache.delete(objectNumber);
      this.cache.set(objectNumber, hit);
      return hit.object;
    }
    const object = this.parse(objectNumber);
    if (object !== undefined) {
      this.remember(object);
    }
    return object;
  }

  /**
   * Resolves `objectNumber generation R`. ISO 32000-1:2008, 7.3.10: "An indirect reference to an undefined object shall not be considered an error by a conforming reader; it shall be treated as a reference to the null object."
   * pdfwright throws ParseError for a reference whose generation differs from the in-use entry's unless generationMismatch is 'null'.
   */
  resolve(objectNumber: number, generation: number): PdfObject {
    const entry = this.index.get(objectNumber);
    if (entry.type !== IN_FILE && entry.type !== COMPRESSED) {
      const label = `${String(objectNumber)} ${String(generation)} R`;
      if (!this.dangling.has(label)) {
        this.dangling.add(label);
        this.context.warn({ code: 'dangling-reference', detail: `reference ${label} has no in-use object and reads as null`, objectNumber });
      }
      return { kind: 'null' };
    }
    const expected = entry.type === IN_FILE ? entry.generation : 0;
    if (generation !== expected) {
      const detail = `reference ${String(objectNumber)} ${String(generation)} R names generation ${String(generation)}, but the in-use entry has generation ${String(expected)}`;
      if (this.context.generationMismatch === 'error') {
        throw new GenerationMismatchError(detail, entry.type === IN_FILE ? entry.location : 0);
      }
      this.context.warn({ code: 'generation-mismatch', detail, objectNumber });
      return { kind: 'null' };
    }
    return this.load(objectNumber)?.value ?? { kind: 'null' };
  }

  /** Follows a reference to its object; other values are returned unchanged. */
  deref(value: PdfDirectObject | undefined): PdfObject | undefined {
    if (value?.kind !== 'reference') {
      return value;
    }
    return this.resolve(value.objectNumber, value.generation);
  }
}
