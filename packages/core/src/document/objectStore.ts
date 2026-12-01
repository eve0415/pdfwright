import type { PdfDirectObject, PdfObject } from '../object/pdfObject.ts';
import type { ByteSource } from '../parse/byteSource.ts';
import type { FileSource } from '../parse/indirectObject.ts';
import type { LexContext } from '../parse/lexer.ts';
import type { LoadWarning } from '../parse/loadWarning.ts';
import type { FileParseLimits } from '../parse/parseObject.ts';
import type { ObjectIndex } from '../xref/objectIndex.ts';
import type { DecodedObjectStream, ObjectStreamContext } from '../xref/objectStream.ts';

import { GenerationMismatchError } from '../error/generationMismatchError.ts';
import { ParseError } from '../error/parseError.ts';
import { ResourceLimitError } from '../error/resourceLimitError.ts';
import { isExhausted } from '../error/workBudget.ts';
import { readDecodeInputs } from '../filter/decodeStream.ts';
import { pdfName } from '../object/pdfObject.ts';
import { parseIndirectObject } from '../parse/indirectObject.ts';
import { Lexer } from '../parse/lexer.ts';
import { chargeLexer } from '../parse/parseObject.ts';
import { ABSENT, COMPRESSED, IN_FILE } from '../xref/objectIndex.ts';
import { decodeObjectStream, parseMember } from '../xref/objectStream.ts';
import { MAX_OBJECT_NUMBER } from '../xref/xrefSection.ts';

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
const BUCKET_BITS = 5;
const BUCKET_MASK = (1 << BUCKET_BITS) - 1;

// A fixed-size cover of the object numbers that answered inactive, using 32 buckets sharing a prefix and a mask of their low bits.
// A number inside the bounds that matches both masks can request a fresh read.
interface InactiveChecks {
  readonly first: number;
  readonly last: number;
  readonly shift: number;
  readonly buckets: number;
  readonly lowBits: number;
}

const bucket = (number: number, shift: number): number => 1 << ((number >>> shift) & BUCKET_MASK);

const widenBuckets = (checks: InactiveChecks, shift: number): number => {
  if (shift === checks.shift) {
    return checks.buckets;
  }
  const prefix = (checks.first >>> checks.shift) & ~BUCKET_MASK;
  let widened = 0;
  for (let remaining = checks.buckets; remaining !== 0; remaining &= remaining - 1) {
    const index = 31 - Math.clz32(remaining & -remaining);
    widened = bucket(prefix + index, shift - checks.shift) | widened;
  }
  return widened;
};

const mergeInactive = (left: InactiveChecks | undefined, right: InactiveChecks): InactiveChecks => {
  if (left === undefined || left === right) {
    return right;
  }
  const first = Math.min(left.first, right.first);
  const last = Math.max(left.last, right.last);
  // Use the finest buckets whose upper bits agree for the whole range.
  const shift = Math.max(0, 32 - BUCKET_BITS - Math.clz32(first ^ last));
  const buckets = widenBuckets(left, shift) | widenBuckets(right, shift);
  const lowBits = left.lowBits | right.lowBits;
  return first === left.first && last === left.last && buckets === left.buckets && lowBits === left.lowBits ? left : { first, last, shift, buckets, lowBits };
};

interface Resolution {
  readonly start: number;
  depth: number;
  // Only active ancestors at the starting depth or shallower are recorded individually, so at most MAX_RESOLUTION_DEPTH object numbers.
  requiredActive?: Array<number>;
  inactive?: InactiveChecks;
}

// Heap estimate for the array of active ancestors, including its header and backing storage.
const resolutionCost = (resolution: Resolution): number => (resolution.requiredActive === undefined ? 0 : 48 + 16 * resolution.requiredActive.length);

interface ResolutionCounts {
  readonly entries: number;
  readonly total: number;
  readonly max: number;
}

// A parsed object or a spare decoded object stream, with the cost it was counted at.
interface CachedObject {
  readonly object: StoredObject;
  readonly cost: number;
  readonly resolution: Resolution;
}

// A decoded object stream with the span of the stream data it was decoded from.
interface Decoded {
  readonly stream: DecodedObjectStream;
  readonly dataStart: number;
  readonly dataEnd: number;
}

interface CachedDecoded extends Decoded {
  readonly resolution: Resolution;
}

interface CachedStream {
  readonly decoded: CachedDecoded;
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

const LENGTH = pdfName('Length').bytes;

const quietly = (): void => {
  // Reported when the object was first read.
};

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
  private readonly pinned = new Map<number, CachedDecoded>();
  // Objects being parsed or decoded, with the depth of their innermost parse or decode.
  private readonly activeObjects = new Map<number, number>();
  // Parses and decodes in progress, each nested in the one before; at most MAX_RESOLUTION_DEPTH.
  private depth = 0;
  private resolution: Resolution | undefined;
  private readonly duplicateKeys = new Set<number>();
  // How the source writes each object asked about, and whether each object stream asked about can hold regular members.
  private readonly spellings = new Map<number, Spelling>();
  private readonly containers = new Map<number, boolean>();
  private readonly lengthHolders = new Map<number, LengthHolder>();
  private watcher: ((objectNumber: number) => void) | undefined = undefined;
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

  /** Counts cycle checks and fixed-size covers retained by the store's caches. */
  cacheResolutionCounts(): ResolutionCounts {
    let total = 0;
    let max = 0;
    for (const group of [this.cache.values(), this.pinned.values(), this.spare.values()]) {
      for (const entry of group) {
        const resolution = 'decoded' in entry ? entry.decoded.resolution : entry.resolution;
        const count = (resolution.requiredActive?.length ?? 0) + Number(resolution.inactive !== undefined);
        total += count;
        max = Math.max(max, count);
      }
    }
    return { entries: this.cache.size + this.pinned.size + this.spare.size, total, max };
  }

  // Adds a parsed object as the most recently used, then trims the cache to its budget without evicting that object.
  private remember(object: StoredObject, resolution: Resolution): void {
    // A parse nested in a parse of the same object adds it twice; the later copy takes the earlier one's place in the order and replaces its cost.
    const earlier = this.cache.get(object.objectNumber);
    if (earlier !== undefined) {
      this.cached -= earlier.cost;
    }
    const cost = objectCost(object, this.source) + resolutionCost(resolution);
    this.cache.set(object.objectNumber, { object, cost, resolution });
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

  private checkDepth(depth: number): void {
    if (depth > MAX_RESOLUTION_DEPTH) {
      throw new ResourceLimitError(
        'stream-resolution-depth',
        `resolving stream Length, Filter or DecodeParms entries nests more than ${String(MAX_RESOLUTION_DEPTH)} object parses and object-stream decodes`,
      );
    }
  }

  private recordDepth(depth: number): void {
    const resolution = this.resolution;
    if (resolution !== undefined) {
      resolution.depth = Math.max(resolution.depth, depth - resolution.start);
    }
  }

  private recordCheck(resolution: Resolution, objectNumber: number, activeDepth: number | undefined): void {
    if (activeDepth === undefined) {
      if (objectNumber <= MAX_OBJECT_NUMBER) {
        const lowBits = bucket(objectNumber, 0);
        resolution.inactive = mergeInactive(resolution.inactive, { first: objectNumber, last: objectNumber, shift: 0, buckets: lowBits, lowBits });
      }
      return;
    }
    if (activeDepth <= resolution.start) {
      const required = (resolution.requiredActive ??= []);
      if (!required.includes(objectNumber)) {
        required.push(objectNumber);
      }
    }
  }

  private recordResolution(depth: number, child: Resolution): void {
    this.recordDepth(depth);
    const resolution = this.resolution;
    if (resolution === undefined) {
      return;
    }
    if (child.inactive !== undefined) {
      resolution.inactive = mergeInactive(resolution.inactive, child.inactive);
    }
    if (child.requiredActive !== undefined) {
      for (const number of child.requiredActive) {
        this.recordCheck(resolution, number, this.activeObjects.get(number));
      }
    }
  }

  // Measures the deepest nested parse or decode, relative to the start of this read, including those already cached.
  private measure<T>(read: () => T) {
    const outer = this.resolution;
    const start = this.depth;
    const resolution: Resolution = { start, depth: 0 };
    this.resolution = resolution;
    try {
      return { value: read(), resolution };
    } finally {
      this.resolution = outer;
      this.recordResolution(start + resolution.depth, resolution);
    }
  }

  // Reuse only when every required ancestor is still active and every other active ancestor is outside the cover of earlier inactive answers.
  private canReuse(resolution: Resolution): boolean {
    const { requiredActive, inactive } = resolution;
    let unmatched = requiredActive?.length ?? 0;
    for (const number of this.activeObjects.keys()) {
      if (requiredActive?.includes(number) === true) {
        unmatched--;
      } else if (
        inactive !== undefined &&
        number >= inactive.first &&
        number <= inactive.last &&
        (inactive.buckets & bucket(number, inactive.shift)) !== 0 &&
        (inactive.lowBits & bucket(number, 0)) !== 0
      ) {
        return false;
      }
    }
    return unmatched === 0;
  }

  private countCached(resolution: Resolution): boolean {
    if (!this.canReuse(resolution)) {
      return false;
    }
    const depth = this.depth + resolution.depth;
    this.checkDepth(depth);
    this.recordResolution(depth, resolution);
    return true;
  }

  private nest(objectNumber: number): number | undefined {
    this.checkDepth(this.depth + 1);
    this.recordDepth(++this.depth);
    const previous = this.activeObjects.get(objectNumber);
    this.activeObjects.set(objectNumber, this.depth);
    return previous;
  }

  private unnest(objectNumber: number, previous: number | undefined): void {
    if (previous === undefined) {
      this.activeObjects.delete(objectNumber);
    } else {
      this.activeObjects.set(objectNumber, previous);
    }
    this.depth--;
  }

  // ISO 32000-1:2008, 7.3.10, EXAMPLE 3: a stream's Length may be an indirect object, even one that follows the stream. A Length whose resolution is already in progress cannot be used.
  private resolveLength(objectNumber: number, generation: number): number | undefined {
    const entry = this.index.get(objectNumber);
    if ((entry.type !== IN_FILE && entry.type !== COMPRESSED) || (entry.type === IN_FILE && entry.generation !== generation)) {
      return undefined;
    }
    // ISO 32000-1:2008, 7.5.7 forbids storing "An object representing the value of the Length entry in an object stream dictionary" in an object stream; such a Length is read as unresolvable.
    const checked = entry.type === COMPRESSED ? entry.location : objectNumber;
    const activeDepth = this.activeObjects.get(checked);
    const resolution = this.resolution;
    if (activeDepth !== undefined) {
      if (resolution !== undefined) {
        this.recordCheck(resolution, checked, activeDepth);
      }
      return undefined;
    }
    const value = this.load(objectNumber)?.value;
    // An in-file object that is no stream cannot be active during a nested read: neither parsing nor decoding it follows references.
    if (resolution !== undefined && (entry.type === COMPRESSED || value?.kind === 'stream')) {
      this.recordCheck(resolution, checked, undefined);
    }
    return value?.kind === 'integer' && value.value >= 0 ? value.value : undefined;
  }

  // Whether object `objectNumber` is being parsed, or decoded as an object stream.
  private inProgress(objectNumber: number): boolean {
    const activeDepth = this.activeObjects.get(objectNumber);
    const resolution = this.resolution;
    if (resolution !== undefined && activeDepth !== undefined) {
      this.recordCheck(resolution, objectNumber, activeDepth);
    }
    return activeDepth !== undefined;
  }

  /**
   * The decoded object stream `objectNumber`. The four streams used last stay decoded outside the cache, whatever their size, and do not count against parsedObjectCacheBytes.
   * A stream that leaves those four joins a spare pool of its own, bounded by the same number of bytes as the parsed objects, and is read from there without decoding it again.
   * Warnings from decoding a stream are reported when it is decoded, so a stream read again from the four or from the spare pool reports none of them again.
   */
  objectStream(objectNumber: number): DecodedObjectStream {
    const pinned = this.pinned.get(objectNumber);
    if (pinned !== undefined && this.countCached(pinned.resolution)) {
      this.pinned.delete(objectNumber);
      this.pinned.set(objectNumber, pinned);
      return pinned.stream;
    }
    const kept = this.spare.get(objectNumber)?.decoded;
    const { value, resolution } = this.measure(() => {
      const value = this.decode(objectNumber, kept !== undefined && this.canReuse(kept.resolution) ? kept : undefined);
      const resolution = this.resolution;
      // The inactive Length checks already guard against newly active ancestors.
      // A successful decode can take a new path when started outside this read only if it needed an active ancestor from this read to complete.
      if (resolution?.requiredActive !== undefined) {
        this.recordCheck(resolution, objectNumber, undefined);
      }
      return value;
    });
    const decoded = { ...value, resolution };
    // Keep the previous decode until its replacement succeeds. Nested reads may have moved it to the spare pool.
    this.pinned.delete(objectNumber);
    const spare = this.spare.get(objectNumber);
    if (spare !== undefined) {
      this.spare.delete(objectNumber);
      this.spareCost -= spare.cost;
    }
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
  private keepSpare(objectNumber: number, decoded: CachedDecoded): void {
    const cost = this.decodedCost(decoded.stream) + resolutionCost(decoded.resolution);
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
    const previous = this.nest(objectNumber);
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
      this.unnest(objectNumber, previous);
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
    const previous = this.nest(objectNumber);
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
      this.unnest(objectNumber, previous);
    }
  }

  /**
   * The parsed object from the cache when present, and otherwise parsed without a stream's data, a stream then not cached: its data is then empty, and its source says where the data is, so that no data that spans segments is copied.
   * A stream whose Length does not hold is read as load reads it, its end found through windows that may copy data, with the same span.
   */
  loadWithoutData(objectNumber: number): StoredObject | undefined {
    this.watcher?.(objectNumber);
    const hit = this.cache.get(objectNumber);
    if (hit !== undefined && this.countCached(hit.resolution)) {
      this.cache.delete(objectNumber);
      this.cache.set(objectNumber, hit);
      return hit.object;
    }
    const { value: object, resolution } = this.measure(() => this.parse(objectNumber, 'skip'));
    // Only a stream lacks anything a later read needs, so any other object is cached as load caches it.
    if (object !== undefined && object.value.kind !== 'stream') {
      this.remember(object, resolution);
    }
    return object;
  }

  /** Tells a watcher that an object was read otherwise than from the store, as one that was set is. */
  noteRead(objectNumber: number): void {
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
   * Only the exhaustion of an operation's budget is thrown.
   */
  spelling(objectNumber: number, decoded: Map<number, DecodedObjectStream> = new Map<number, DecodedObjectStream>()): Spelling {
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
      if (isExhausted(error)) {
        throw error;
      }
    }
    this.spellings.set(objectNumber, spelling);
    return spelling;
  }

  // Reads an object of the file again from its span, without the store's caches or its record of what is being read. `lengthOf` gives the value of an indirect Length.
  private reread(objectNumber: number, data: 'read' | 'skip', lengthOf: (objectNumber: number) => number | undefined): Reread {
    const entry = this.index.get(objectNumber);
    // What the parse's callbacks find.
    const read = { regular: true, carriageReturn: false, missingEndobj: false };
    const lengths: Array<number> = [];
    const context: StoreContext = {
      ...this.context,
      // The warnings were reported when the object was first read. A stream that does not end where its Length says is read otherwise by Ghostscript 10.05.1 and Poppler 25.03, which read to the Length; all three renderers read an object without endobj at the offset the cross-reference data gives, as this does, but for an integer, which MuPDF 1.25.1 reads on as the start of a reference into the next object.
      warn: warning => {
        read.regular &&= warning.code !== 'stream-length-recovered';
        read.missingEndobj ||= warning.code === 'missing-endobj';
      },
      irregularToken: (_offset, kind) => {
        if (kind === 'string') {
          read.carriageReturn = true;
        } else {
          read.regular = false;
        }
      },
    };
    const meter = currentMeter();
    const parsed = this.source.parseAt(entry.location, context, (window, local, lexContext) =>
      parseIndirectObject(
        window,
        local,
        {
          ...lexContext,
          maxNesting: this.context.maxNesting,
          maxObjectValues: this.context.maxObjectValues,
          resolveLength: number => {
            lengths.push(number);
            return lengthOf(number);
          },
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
    return {
      value: parsed.value,
      spelling: { regular: read.regular && !(read.missingEndobj && parsed.value.kind === 'integer'), carriageReturn: read.carriageReturn },
      lengths,
    };
  }

  // An object of the file that the store keeps parsed, with the tokens of its value read again and nothing built from them: the same answer as reading it again whole, for the bytes of the value alone. Undefined for an object the store does not keep.
  private scanned(objectNumber: number, lengthOf: (objectNumber: number) => number | undefined): Reread | undefined {
    const kept = this.cache.get(objectNumber)?.object;
    if (kept?.source.kind !== 'file') {
      return undefined;
    }
    const { value, source } = kept;
    const end = source.stream?.dictionaryEnd ?? source.valueEnd;
    let regular = true;
    let carriageReturn = false;
    const context: LexContext = {
      maxTokenBytes: this.context.maxTokenBytes,
      warn: quietly,
      irregularToken: (_offset, kind) => {
        if (kind === 'string') {
          carriageReturn = true;
        } else {
          regular = false;
        }
      },
    };
    const meter = currentMeter();
    this.source.parseAt(source.valueStart, context, (window, local, lexContext) => {
      const lexer = new Lexer(window, local, lexContext);
      try {
        for (let token = lexer.peek(); token.kind !== 'eof' && window.base + token.start < end; token = lexer.peek()) {
          lexer.next();
        }
      } finally {
        chargeLexer(meter, lexer);
      }
    });
    // What the parse recorded says whether an integer has endobj after it: without the keyword, the object ends where its value does.
    regular &&= value.kind !== 'integer' || source.objectEnd > source.valueEnd;
    // A stream ends where its Length says when the Length is the length of the data it was read with.
    const lengths: Array<number> = [];
    if (value.kind === 'stream' && source.stream !== undefined) {
      const length = value.dictionary.get(LENGTH);
      if (length?.kind === 'reference') {
        lengths.push(length.objectNumber);
      }
      const declared = length?.kind === 'reference' ? lengthOf(length.objectNumber) : length?.kind === 'integer' ? length.value : undefined;
      regular &&= declared === source.stream.dataEnd - source.stream.dataStart;
    }
    return { value, spelling: { regular, carriageReturn }, lengths };
  }

  // An object of the file read as the Length of a stream, or as a value a decode needs: with no Length of its own followed.
  private leaf(objectNumber: number): Reread {
    return this.reread(objectNumber, 'skip', () => undefined);
  }

  // An object that holds a Length, of the file or a member of an object stream, read once however many streams name it: its value where it is a length, and whether it is regular and no stream with a Length of its own. A member is read only where its object stream can hold regular members, through `decoded`. Kept only once the read has finished; one that cannot be read is no length and not regular.
  private lengthHolder(objectNumber: number, decoded: Map<number, DecodedObjectStream> = new Map<number, DecodedObjectStream>()): LengthHolder {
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
      if (isExhausted(error)) {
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
  private inFile(objectNumber: number, decoded: Map<number, DecodedObjectStream>): Spelling {
    const lengthOf = (length: number): number | undefined => this.lengthHolder(length, decoded).length;
    const { spelling, lengths } = this.scanned(objectNumber, lengthOf) ?? this.reread(objectNumber, 'skip', lengthOf);
    const regular = spelling.regular && lengths.every(length => this.lengthHolder(length, decoded).regular);
    return { regular, carriageReturn: spelling.carriageReturn };
  }

  // Whether an object stream is one whose members can be regular: an object of the file, regular with a Length that is direct or held in an object of the file, and with a regular header. Read once for each stream, and kept only once the read has finished, so that a read the budget ends is made again in full.
  private container(streamNumber: number, decoded: Map<number, DecodedObjectStream>): boolean {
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
      if (isExhausted(error)) {
        throw error;
      }
    }
    this.containers.set(streamNumber, regular);
    return regular;
  }

  // A decoded object stream from where the store keeps it, without moving it there, or decoded for `decoded` alone.
  private decodedStream(streamNumber: number, decoded: Map<number, DecodedObjectStream>): DecodedObjectStream {
    const kept = this.pinned.get(streamNumber)?.stream ?? this.spare.get(streamNumber)?.decoded.stream ?? decoded.get(streamNumber);
    if (kept !== undefined) {
      return kept;
    }
    const value = this.cache.get(streamNumber)?.object.value ?? this.reread(streamNumber, 'read', length => this.lengthInFile(length)).value;
    // What a decode reads besides the stream is read as a Length is: from an object of the file, which the store's caches are not asked for.
    const deref = (item: PdfDirectObject | undefined): PdfObject | undefined => {
      if (item?.kind !== 'reference') {
        return item;
      }
      if (this.index.get(item.objectNumber).type !== IN_FILE) {
        throw new ParseError(`object stream ${String(streamNumber)} is decoded with an object that is no object of the file`, 0);
      }
      return this.cache.get(item.objectNumber)?.object.value ?? this.leaf(item.objectNumber).value;
    };
    const stream = decodeObjectStream(streamNumber, value, { ...this.context, warn: quietly, deref }, currentMeter());
    decoded.set(streamNumber, stream);
    return stream;
  }

  // Whether the header of an object stream gives one pair of numbers a member, none of them irregular, with no object number twice and offsets that increase (7.5.7: "The offsets shall be in increasing order"): Poppler 25.03 refuses a stream whose offsets decrease, and MuPDF 1.25.1 reads the first member of a repeated number.
  private regularHeader(stream: DecodedObjectStream): boolean {
    let regular = true;
    const lexer = new Lexer({ bytes: stream.data.subarray(0, stream.first), base: 0, final: true }, 0, {
      maxTokenBytes: this.context.maxTokenBytes,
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
  private member(objectNumber: number, entry: { readonly location: number; readonly generation: number }, decoded: Map<number, DecodedObjectStream>): Reread {
    let regular = true;
    let carriageReturn = false;
    const value = parseMember(
      this.decodedStream(entry.location, decoded),
      { objectNumber, index: entry.generation },
      {
        ...this.context,
        warn: quietly,
        irregularToken: (_offset, kind) => {
          if (kind === 'string') {
            carriageReturn = true;
          } else {
            regular = false;
          }
        },
      },
      currentMeter(),
    );
    return { value, spelling: { regular, carriageReturn }, lengths: [] };
  }

  /** The parsed object, from the cache when present. */
  load(objectNumber: number): StoredObject | undefined {
    this.watcher?.(objectNumber);
    const hit = this.cache.get(objectNumber);
    if (hit !== undefined && this.countCached(hit.resolution)) {
      this.cache.delete(objectNumber);
      this.cache.set(objectNumber, hit);
      return hit.object;
    }
    const { value: object, resolution } = this.measure(() => this.parse(objectNumber));
    if (object !== undefined) {
      this.remember(object, resolution);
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
      this.watcher?.(objectNumber);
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
