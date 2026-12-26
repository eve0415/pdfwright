import type { InvalidArgumentReason } from '../error/invalidArgumentError.ts';
import type { WorkMeter } from '../error/workBudget.ts';
import type { PdfDictionaryEntries } from '../object/pdfDictionaryEntries.ts';
import type { PdfDirectObject, PdfObject, PdfReference, ReadonlyPdfObject } from '../object/pdfObject.ts';
import type { PdfObject as PublicPdfObject } from '../object/publicObject.ts';
import type { MemoryStreamBytes } from '../object/streamBytes.ts';
import type { ObjectResolver } from './loadedPage.ts';
import type { DecodedStreams, ObjectStore, Spelling } from './objectStore.ts';

import { InvalidArgumentError } from '../error/invalidArgumentError.ts';
import { cloneDirect, cloneObject, copyObject } from '../object/cloneObject.ts';
import { latin1 } from '../object/objectValues.ts';
import { forEachEntry } from '../object/pdfDictionaryEntries.ts';
import { inMemory } from '../object/publicObject.ts';
import { retainStreamBytes, streamBytesFromSpans, streamDescriptorBytes } from '../object/streamBytes.ts';
import { currentMeter } from '../operation/operation.ts';
import { withTrailerChanges } from '../save/trailerCopy.ts';
import { ABSENT, COMPRESSED, IN_FILE } from '../xref/objectIndex.ts';

/** A trailer entry a save sets, or removes when the value is undefined. */
export interface TrailerChange {
  readonly key: Uint8Array;
  readonly value: PdfDirectObject | undefined;
}

/** Why an edit needs the whole file written again: an incremental update would keep superseded content readable in earlier revisions. */
export type FullRewriteReason = Extract<InvalidArgumentReason, 'metadata-history' | 'signed-document' | 'color-conversion' | 'pdfx-preparation'>;

/** What a save hook needs to know about the save that runs it. */
export interface SaveHookContext {
  /** The fraction digits the save writes reals with. */
  readonly fractionDigits: number;
}

/**
 * Rewrites the changes a save writes, after every edit and before either writer runs, for objects whose content depends on everything else the save writes.
 * It works on the save's own copy of the changes, sets only objects that are already in use or already changed, and must give the same result for the same changes.
 */
export type SaveHook = (changes: Map<number, ObjectChange>, context: SaveHookContext) => void;

export type ObjectChange = { readonly generation: number; readonly value: PdfObject } | { readonly generation: number; readonly deleted: true };

/** An image a stream producer reads, by the key and declared decoded size it charges against the operation's image budget. */
export interface DeclaredImage {
  readonly image: WeakKey;
  readonly declared: number;
}

/** What each reading of a decoded JPEG's rows holds: the coefficients it keeps, as `DecodedJpeg.coefficientBytes` counts them, and the row of blocks being decoded. */
export interface JpegHeldBytes {
  readonly coefficientBytes: number;
  readonly bandBytes: number;
}

/** Recreates a changed stream's encoded bytes without retaining the complete result; `images` are the images it reads, which a save charges before it writes anything, and `jpeg` is what decoding the JPEG it reads holds while it runs, absent when it reads none. */
export interface StreamProducer {
  (): Generator<Uint8Array<ArrayBuffer>>;
  readonly images?: ReadonlyArray<DeclaredImage>;
  readonly jpeg?: JpegHeldBytes;
}

type PdfStream = Extract<PdfObject, { kind: 'stream' }>;

const streamMeter = {
  charge: (bytes: number): void => {
    currentMeter().charge(bytes);
  },
};

const WRITER_KEYS = new Set(['Size', 'Prev', 'XRefStm', 'ID']);

// An entry of the edit log that a later change of the same object superseded, which no question asks about.
const SUPERSEDED = -1;

// A copy of a value an edit gives, borrowing a stream's spans or copying a single array in shared or resizable memory.
const keptObject = (value: ReadonlyPdfObject): PdfObject => {
  const copy = cloneObject(value);
  return copy.kind === 'stream' ? { ...copy, data: retainStreamBytes(copy.data, streamMeter) } : copy;
};

// The name and key arrays a stored object holds, one for each place it holds one, each container walked once, no reference followed.
const namesOf = (change: ObjectChange | undefined): Array<Uint8Array> => {
  const arrays: Array<Uint8Array> = [];
  if (change === undefined || 'deleted' in change) {
    return arrays;
  }
  const pending: Array<PdfObject> = [change.value];
  const seen = new WeakSet<object>();
  for (let value = pending.pop(); value !== undefined; value = pending.pop()) {
    if (value.kind === 'name') {
      arrays.push(value.bytes);
    } else if (value.kind === 'array') {
      if (!seen.has(value.items)) {
        seen.add(value.items);
        for (const item of value.items) {
          pending.push(item);
        }
      }
    } else if (value.kind === 'dictionary' || value.kind === 'stream') {
      const entries = value.kind === 'dictionary' ? value.entries : value.dictionary;
      if (!seen.has(entries)) {
        seen.add(entries);
        forEachEntry(entries, (key, item) => {
          arrays.push(key);
          pending.push(item);
        });
      }
    }
  }
  return arrays;
};

/**
 * What a reference to a changed object reads. ISO 32000-1:2008, 7.5.4 frees a deleted object's entry, and 7.3.10 reads a reference to it as null, at any generation, as a free entry of the file reads.
 * ISO 32000-1:2008, 7.5.6: an object that was set "retains the same object number and generation number as before", so a reference naming another generation of an object the source holds is read under the generationMismatch policy, as one to an unedited object is, at the offset of the object the source writes or at 0 for a member of an object stream.
 * An added object takes a number the source holds no object for, so a reference naming it at another generation names no object, as it did before the object was added, and reads as null (7.3.10).
 */
export const readChange = (store: ObjectStore, objectNumber: number, generation: number, change: ObjectChange): PdfObject => {
  if ('deleted' in change) {
    return { kind: 'null' };
  }
  if (change.generation !== generation) {
    const entry = store.index.get(objectNumber);
    if (entry.type !== IN_FILE && entry.type !== COMPRESSED) {
      return { kind: 'null' };
    }
    return store.mismatched(objectNumber, generation, change.generation, entry.type === IN_FILE ? entry.location : 0);
  }
  return change.value;
};

const label = (reference: PdfReference): string => `${String(reference.objectNumber)} ${String(reference.generation)} R`;

// What undoes the edits of a run that has not ended: for each object it changed, the change and producer the object had when the run began, so that undoing the run costs what the run changed and not what the document holds.
interface UndoJournal {
  readonly objects: Map<number, { readonly change: ObjectChange | undefined; readonly producer: StreamProducer | undefined }>;
  // Every producer, from just before the run first took one from an object, since their order decides the numbers a save gives their Length objects.
  producers: ReadonlyMap<number, StreamProducer> | undefined;
  // The trailer edits before the run's first.
  trailerEdits: ReadonlyMap<string, TrailerChange> | undefined;
  // The edits just before the run first adopted others, which replaces every edit; the journal records nothing after it.
  adopted: EditedObjects | undefined;
  readonly next: number;
  readonly rewriteReason: FullRewriteReason | undefined;
  readonly incrementalRequired: boolean;
  readonly hook: SaveHook | undefined;
}

const storedValue = (change: ObjectChange | undefined): PdfObject | undefined => (change !== undefined && 'value' in change ? change.value : undefined);

interface ObjectWatch {
  readonly revision: number;
}

/** Checks whether an edit between two object revisions may change what the given objects resolve to. */
export type ObjectEditHistory = (earlier: number, later: number, read: (objectNumber: number) => boolean) => boolean;

// The edits made during a synchronous operation that compares past reads, kept by window: a window holds the edits made between two reads of the object revision, which no question can tell apart, since a question names only revisions that were read.
interface EditHistory {
  // The number of each object a window changed, once for each window, and the object revision of its first change in that window, in ascending order.
  readonly numbers: Array<number>;
  readonly revisions: Array<number>;
  // The object revision of the first trailer edit or adoption in each window that made one, in ascending order: such a change may change how any object resolves.
  readonly wholeStore: Array<number>;
  // The numbers the current window has an entry for, and whether it made a trailer edit or adoption, after which it needs no entry.
  readonly window: Set<number>;
  windowChangedAll: boolean;
}

// The index of the first of the ascending `revisions` that is later than `revision`.
const firstAfter = (revisions: ReadonlyArray<number>, revision: number): number => {
  let low = 0;
  let high = revisions.length;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if ((revisions[middle] ?? 0) > revision) {
      high = middle;
    } else {
      low = middle + 1;
    }
  }
  return low;
};

// A producer's chunks, the empty ones left out, charging the running meter for each chunk's descriptor.
const generate = (producer: StreamProducer): MemoryStreamBytes<ArrayBuffer> => {
  const chunks: Array<Uint8Array<ArrayBuffer>> = [];
  const meter = currentMeter();
  let length = 0;
  for (const chunk of producer()) {
    if (chunk.byteLength > 0) {
      const count = chunks.length;
      meter.charge(streamDescriptorBytes(count + 1) - streamDescriptorBytes(count));
      chunks.push(chunk);
      length += chunk.byteLength;
    }
  }
  return streamBytesFromSpans(chunks, length);
};

/** The source file's objects with the changes made to them: set, deleted and new objects, which are kept until the document is saved. */
export class EditedObjects implements ObjectResolver {
  readonly store: ObjectStore;
  readonly changes: Map<number, ObjectChange> = new Map<number, ObjectChange>();
  readonly producedStreams: Map<number, StreamProducer> = new Map<number, StreamProducer>();
  // The name and key arrays the stored edits hold, each with the number of times the indexed edits hold it, and the arrays each indexed object holds; made at the first question after an edit, and brought up to date at each later question from the objects changed since (`unindexed`), so that an edit itself walks nothing.
  private names: { readonly owners: WeakMap<Uint8Array, number>; readonly held: Map<number, ReadonlyArray<Uint8Array>> } | undefined;
  private readonly unindexed = new Set<number>();
  private next: number;
  private revision = 0;
  // The object revision the last read of `objectRevision` returned, if any: the next edit after it starts a window of the history.
  private revisionRead: number | undefined = undefined;
  private history: EditHistory | undefined;
  private watched: { readonly numbers: ReadonlySet<number>; revision: number } | undefined;
  // The objects changed since the last trailer edit or adoption, each at the object revision of its latest change, oldest first, with SUPERSEDED where a later change of the same number superseded an entry; and the object revision of that trailer edit or adoption, which may change how any object resolves.
  private edited: Array<number> = [];
  private editRevisions: Array<number> = [];
  private readonly lastEdit = new Map<number, number>();
  private superseded = 0;
  private wholeStoreRevision = 0;

  private objectStreams: ReadonlySet<number> | undefined = undefined;
  private readonly trailerEdits = new Map<string, TrailerChange>();
  private rewriteReason: FullRewriteReason | undefined = undefined;
  private incrementalRequired = false;
  private hook: SaveHook | undefined = undefined;
  // The journal of the innermost run whose failure undoes its edits.
  private journal: UndoJournal | undefined = undefined;

  constructor(store: ObjectStore) {
    this.store = store;
    // New object numbers start above every number a cross-reference section lists and are never taken from the free list; a trailer Size far above them would only stretch a rewrite's table.
    // ISO 32000-1:2008, 7.5.7 requires this for object streams and compressed objects ("they shall always be assigned new object numbers, not old ones taken from the free list"); pdfwright does it for every new object.
    this.next = Math.max(store.index.size, 1);
  }

  // Object streams that hold objects in use: replacing or deleting one would leave its members' entries pointing at nothing.
  private holdsObjects(objectNumber: number): boolean {
    if (this.objectStreams === undefined) {
      const streams = new Set<number>();
      for (const number of this.store.index.inUse()) {
        const entry = this.store.index.get(number);
        if (entry.type === COMPRESSED) {
          streams.add(entry.location);
        }
      }
      this.objectStreams = streams;
    }
    return this.objectStreams.has(objectNumber);
  }

  /** One above the highest object number in use or ever assigned. */
  get size(): number {
    return this.next;
  }

  /** Changes whenever an edit can change how indirect objects resolve. */
  get objectRevision(): number {
    this.revisionRead = this.revision;
    return this.revision;
  }

  /** The object revision, for `changedSince` alone: unlike a read of `objectRevision`, it starts no window of the edit history. */
  get latestRevision(): number {
    return this.revision;
  }

  /** Watches the indirect objects an index reads, replacing the previous watch. The set can grow as the index is extended. */
  watchObjects(numbers: ReadonlySet<number>): ObjectWatch {
    const watch = { numbers, revision: 0 };
    this.watched = watch;
    return watch;
  }

  /**
   * Whether an edit made after the object revision `revision` may change how an object for whose number `read` returns true resolves: a change of such an object, or a trailer edit or adoption, which may change how any object resolves.
   * It calls `read` once for each object changed since `revision` at most, and not at all when nothing changed since. A `meter` is charged one step for each entry of the log it reads, superseded entries included, up to and including the entry of an object for which `read` returns true.
   */
  changedSince(revision: number, read: (objectNumber: number) => boolean, meter?: WorkMeter): boolean {
    if (revision === this.revision) {
      return false;
    }
    if (this.wholeStoreRevision > revision) {
      return true;
    }
    const start = firstAfter(this.editRevisions, revision);
    let index = start;
    let changed = false;
    for (; index < this.edited.length && !changed; index++) {
      const number = this.edited[index] ?? SUPERSEDED;
      changed = number !== SUPERSEDED && read(number);
    }
    meter?.charge(index - start);
    return changed;
  }

  /**
   * Keeps the edits made during a synchronous operation that compares reads at different revisions, which may ask about any two object revisions `objectRevision` returned during it.
   * It keeps one entry for each object changed between two reads of the object revision, so that repeated edits of an object with no read between them hold no more than one.
   */
  withEditHistory<T>(run: (changedBetween: ObjectEditHistory) => T): T {
    const prior = this.history;
    const history = prior ?? { numbers: [], revisions: [], wholeStore: [], window: new Set<number>(), windowChangedAll: false };
    this.history = history;
    try {
      return run((earlier, later, read) => {
        if (earlier === later) {
          return false;
        }
        if (later === this.revision) {
          return this.changedSince(earlier, read);
        }
        const changedAll = history.wholeStore[firstAfter(history.wholeStore, earlier)];
        if (changedAll !== undefined && changedAll <= later) {
          return true;
        }
        const { numbers, revisions } = history;
        for (let index = firstAfter(revisions, earlier); index < numbers.length && (revisions[index] ?? 0) <= later; index++) {
          const number = numbers[index];
          if (number !== undefined && read(number)) {
            return true;
          }
        }
        return false;
      });
    } finally {
      this.history = prior;
    }
  }

  // The history of the current operation, with a new window started when the object revision was read since the last edit; called before the edit raises the revision.
  private historyWindow(): EditHistory | undefined {
    const { history } = this;
    if (history !== undefined && this.revisionRead === this.revision) {
      history.window.clear();
      history.windowChangedAll = false;
    }
    return history;
  }

  private objectChanged(number: number): void {
    const history = this.historyWindow();
    this.revision++;
    if (history !== undefined && !history.windowChangedAll && !history.window.has(number)) {
      history.window.add(number);
      history.numbers.push(number);
      history.revisions.push(this.revision);
    }
    if (this.watched?.numbers.has(number) === true) {
      this.watched.revision++;
    }
    const earlier = this.lastEdit.get(number);
    if (earlier !== undefined) {
      this.edited[earlier] = SUPERSEDED;
      this.superseded++;
    }
    this.lastEdit.set(number, this.edited.length);
    this.edited.push(number);
    this.editRevisions.push(this.revision);
    // Superseded entries are removed once they outnumber the others, so the log holds at most twice the objects changed since the last trailer edit or adoption, and each change costs a constant amount of work on average.
    if (this.superseded > this.lastEdit.size) {
      this.compactEdits();
    }
  }

  private compactEdits(): void {
    const edited: Array<number> = [];
    const revisions: Array<number> = [];
    for (const [index, number] of this.edited.entries()) {
      if (number !== SUPERSEDED) {
        this.lastEdit.set(number, edited.length);
        edited.push(number);
        revisions.push(this.editRevisions[index] ?? 0);
      }
    }
    this.edited = edited;
    this.editRevisions = revisions;
    this.superseded = 0;
  }

  // A change that may change how any object resolves: every entry of the log is older than it, so the log starts again.
  private wholeStoreChanged(): void {
    const history = this.historyWindow();
    this.revision++;
    if (history !== undefined && !history.windowChangedAll) {
      history.windowChangedAll = true;
      history.wholeStore.push(this.revision);
    }
    this.wholeStoreRevision = this.revision;
    this.edited = [];
    this.editRevisions = [];
    this.lastEdit.clear();
    this.superseded = 0;
  }

  /** Whether `objectNumber` was assigned by `add` rather than read from the source file. */
  added(objectNumber: number): boolean {
    return objectNumber >= this.store.index.size && objectNumber < this.next;
  }

  /** The generation of the in-use object `objectNumber`, or undefined when it is free or absent. */
  generationOf(objectNumber: number): number | undefined {
    const change = this.changes.get(objectNumber);
    if (change !== undefined) {
      return 'deleted' in change ? undefined : change.generation;
    }
    const entry = this.store.index.get(objectNumber);
    if (entry.type === IN_FILE) {
      return entry.generation;
    }
    return entry.type === COMPRESSED ? 0 : undefined;
  }

  resolve(objectNumber: number, generation: number): PdfObject {
    const change = this.changes.get(objectNumber);
    if (change === undefined) {
      return this.store.resolve(objectNumber, generation);
    }
    this.store.noteRead(objectNumber);
    return readChange(this.store, objectNumber, generation, change);
  }

  deref(value: PdfDirectObject | undefined): PdfObject | undefined {
    if (value?.kind !== 'reference') {
      return value;
    }
    return this.resolve(value.objectNumber, value.generation);
  }

  /** Whether the document keeps this name array in its edits or its table of shared names. An edit only notes the number of the object it changed, and the first question after edits walks the values they stored since the last question, each container once, so that an edit walks nothing. */
  readonly sharesName: (bytes: Uint8Array) => boolean = bytes => {
    if (this.changes.size === 0) {
      return this.store.sharesName(bytes);
    }
    return this.indexedNames().has(bytes) || this.store.sharesName(bytes);
  };

  // The index of the names the stored edits hold, made or brought up to date for the objects changed since the last question.
  private indexedNames(): WeakMap<Uint8Array, number> {
    let { names } = this;
    if (names === undefined) {
      names = { owners: new WeakMap(), held: new Map() };
      this.names = names;
      for (const number of this.changes.keys()) {
        this.unindexed.add(number);
      }
    }
    const { owners, held } = names;
    const count = (arrays: ReadonlyArray<Uint8Array>, amount: 1 | -1): void => {
      for (const array of arrays) {
        const owned = (owners.get(array) ?? 0) + amount;
        if (owned === 0) {
          owners.delete(array);
        } else {
          owners.set(array, owned);
        }
      }
    };
    for (const number of this.unindexed) {
      count(held.get(number) ?? [], -1);
      const arrays = namesOf(this.changes.get(number));
      count(arrays, 1);
      if (arrays.length === 0) {
        held.delete(number);
      } else {
        held.set(number, arrays);
      }
    }
    this.unindexed.clear();
    return owners;
  }

  /**
   * How the source writes an object (`ObjectStore.spelling`). An object that was set is judged by what the source wrote for its number, since a save copies the values a change left alone from the source as they are written; a new object has no written form until it is saved, and is regular.
   */
  spelling(objectNumber: number, decoded?: DecodedStreams): Spelling {
    if (this.changes.has(objectNumber) && this.store.index.get(objectNumber).type === ABSENT) {
      return { regular: true, carriageReturn: false };
    }
    return this.store.spelling(objectNumber, decoded);
  }

  /** A copy of the object that shares nothing with the document, stream data included; the source object is parsed once and cached, so its warnings are reported once. */
  get(reference: PdfReference): PublicPdfObject {
    const value = this.resolve(reference.objectNumber, reference.generation);
    if (value.kind === 'stream') {
      const stream = this.materializeStream(reference.objectNumber, value);
      if (stream !== value) {
        return inMemory(cloneObject(stream));
      }
    }
    return copyObject(value, streamMeter);
  }

  /** Runs the producer of a resolved stream, when it has one, keeping its fresh arrays in stream order. */
  materializeStream(objectNumber: number, stream: PdfStream): PdfStream {
    const data = this.generateStream(objectNumber);
    return data === undefined ? stream : { ...stream, data };
  }

  /** Generates the stream's data when it has a producer. */
  generateStream(objectNumber: number): MemoryStreamBytes<ArrayBuffer> | undefined {
    return this.streamGenerator(objectNumber)?.();
  }

  /** The stream's producer as it is now, when it has one, which generates its data as generateStream does each time it is called, whatever producer the stream has by then. */
  streamGenerator(objectNumber: number): (() => MemoryStreamBytes<ArrayBuffer>) | undefined {
    const producer = this.producedStreams.get(objectNumber);
    return producer === undefined ? undefined : () => generate(producer);
  }

  /** Replaces an image with a stream generated on each save and on direct reads. */
  setProduced(reference: PdfReference, dictionary: PdfDictionaryEntries, produce: StreamProducer): void {
    this.set(reference, { kind: 'stream', dictionary, data: new Uint8Array() });
    this.producedStreams.set(reference.objectNumber, produce);
  }

  /** Adds a generated stream and returns its reference. */
  addProduced(dictionary: PdfDictionaryEntries, produce: StreamProducer): PdfReference {
    const reference = this.add({ kind: 'stream', dictionary, data: new Uint8Array() });
    this.producedStreams.set(reference.objectNumber, produce);
    return reference;
  }

  /** Finds the producer for a changed stream returned by resolve or deref. */
  producerFor(value: PdfObject): StreamProducer | undefined {
    for (const [number, producer] of this.producedStreams) {
      const change = this.changes.get(number);
      if (change !== undefined && 'value' in change && change.value === value) {
        return producer;
      }
    }
    return undefined;
  }

  private current(reference: PdfReference): void {
    const generation = this.generationOf(reference.objectNumber);
    if (generation === undefined) {
      throw new InvalidArgumentError(`object ${label(reference)} is not in use; create objects with object()`);
    }
    if (generation !== reference.generation) {
      throw new InvalidArgumentError(`object ${String(reference.objectNumber)} has generation ${String(generation)}, not ${String(reference.generation)}`);
    }
    if (this.holdsObjects(reference.objectNumber)) {
      throw new InvalidArgumentError(`object ${label(reference)} is an object stream that holds objects in use`);
    }
  }

  // ISO 32000-1:2008, 7.5.6, EXAMPLE: a changed object "retains the same object number and generation number as before".
  set(reference: PdfReference, value: ReadonlyPdfObject): void {
    this.current(reference);
    this.record(reference, keptObject(value));
  }

  /** Stores an internally assembled value that shares no mutable objects with public callers. */
  setOwned(reference: PdfReference, value: PdfObject): void {
    this.current(reference);
    this.record(reference, value);
  }

  private record(reference: PdfReference, value: PdfObject): void {
    this.change(reference.objectNumber, { generation: reference.generation, value });
  }

  delete(reference: PdfReference): void {
    this.current(reference);
    this.change(reference.objectNumber, { generation: reference.generation, deleted: true });
  }

  private change(objectNumber: number, change: ObjectChange): void {
    const previous = this.changes.get(objectNumber);
    const { journal } = this;
    if (journal !== undefined && journal.adopted === undefined && !journal.objects.has(objectNumber)) {
      const producer = this.producedStreams.get(objectNumber);
      if (producer !== undefined) {
        journal.producers ??= new Map(this.producedStreams);
      }
      journal.objects.set(objectNumber, { change: previous, producer });
    }
    this.store.discardStreamJoin(objectNumber, storedValue(previous), storedValue(change));
    this.producedStreams.delete(objectNumber);
    // An edit only notes the number of the object it changed; the next `sharesName` question walks the value it stored.
    if (this.names !== undefined) {
      this.unindexed.add(objectNumber);
    }
    this.changes.set(objectNumber, change);
    this.objectChanged(objectNumber);
  }

  /**
   * Sets a trailer entry the next save writes, or removes it when the value is undefined.
   * Size, Prev, XRefStm and ID describe the saved file and are the writers' own.
   */
  setTrailerEntry(key: Uint8Array, value: PdfDirectObject | undefined): void {
    const name = latin1(key);
    if (WRITER_KEYS.has(name)) {
      throw new InvalidArgumentError(`the trailer ${name} entry is written by the save`);
    }
    if (this.journal !== undefined && this.journal.adopted === undefined) {
      this.journal.trailerEdits ??= new Map(this.trailerEdits);
    }
    this.trailerEdits.delete(name);
    this.trailerEdits.set(name, { key: Uint8Array.from(key), value: value === undefined ? undefined : cloneDirect(value) });
    this.wholeStoreChanged();
  }

  /** Marks the edits as needing a full rewrite: a save in auto mode then rewrites, and an incremental save throws InvalidArgumentError with this reason. */
  requireFullRewrite(reason: FullRewriteReason): void {
    this.rewriteReason ??= reason;
  }

  /** Why the edits need a full rewrite, or undefined when an incremental update may carry them. */
  get fullRewriteReason(): FullRewriteReason | undefined {
    return this.rewriteReason;
  }

  requireIncrementalSave(): void {
    this.incrementalRequired = true;
  }

  get needsIncrementalSave(): boolean {
    return this.incrementalRequired;
  }

  /** Sets the hook every later save runs, replacing any earlier one. */
  setSaveHook(hook: SaveHook | undefined): void {
    this.hook = hook;
  }

  get saveHook(): SaveHook | undefined {
    return this.hook;
  }

  /** The trailer entry changes, in the order they were last made. */
  get trailerChanges(): ReadonlyArray<TrailerChange> {
    return [...this.trailerEdits.values()];
  }

  /** The trailer as the next save writes its document entries: `base` with the changes applied. */
  trailer(base: PdfDictionaryEntries): PdfDictionaryEntries {
    return withTrailerChanges(base, this.trailerChanges);
  }

  /** Runs `run` and, when it throws, undoes every edit it made, adoptions included. A run can run another, whose edits it undoes too when it fails later. */
  undoneOnFailure<T>(run: () => T): T {
    const outer = this.journal;
    const journal: UndoJournal = {
      objects: new Map(),
      producers: undefined,
      trailerEdits: undefined,
      adopted: undefined,
      next: this.next,
      rewriteReason: this.rewriteReason,
      incrementalRequired: this.incrementalRequired,
      hook: this.hook,
    };
    this.journal = journal;
    let result: T;
    try {
      result = run();
    } catch (error: unknown) {
      this.journal = undefined;
      this.undo(journal);
      this.journal = outer;
      throw error;
    }
    this.journal = outer;
    if (outer !== undefined && outer.adopted === undefined) {
      for (const [objectNumber, previous] of journal.objects) {
        if (!outer.objects.has(objectNumber)) {
          outer.objects.set(objectNumber, previous);
        }
      }
      outer.producers ??= journal.producers;
      outer.trailerEdits ??= journal.trailerEdits;
      outer.adopted = journal.adopted;
    }
    return result;
  }

  private undo(journal: UndoJournal): void {
    const { objects, producers, trailerEdits, adopted } = journal;
    if (adopted !== undefined) {
      this.adopt(adopted);
    }
    for (const [objectNumber, { change }] of objects) {
      const current = storedValue(this.changes.get(objectNumber));
      if (current !== undefined) {
        this.store.discardStreamJoin(objectNumber, current, storedValue(change));
      }
      if (this.names !== undefined) {
        this.unindexed.add(objectNumber);
      }
      if (change === undefined) {
        this.changes.delete(objectNumber);
      } else {
        this.changes.set(objectNumber, change);
      }
    }
    if (producers !== undefined) {
      this.producedStreams.clear();
      for (const [objectNumber, producer] of producers) {
        this.producedStreams.set(objectNumber, producer);
      }
    }
    for (const [objectNumber, { producer }] of objects) {
      if (producer === undefined) {
        this.producedStreams.delete(objectNumber);
      }
    }
    if (trailerEdits !== undefined) {
      this.trailerEdits.clear();
      for (const [name, change] of trailerEdits) {
        this.trailerEdits.set(name, change);
      }
    }
    this.next = journal.next;
    this.rewriteReason = journal.rewriteReason;
    this.incrementalRequired = journal.incrementalRequired;
    this.hook = journal.hook;
    for (const objectNumber of objects.keys()) {
      this.objectChanged(objectNumber);
    }
    if (trailerEdits !== undefined) {
      this.wholeStoreChanged();
    }
  }

  /** A copy of these edits that shares the source: edits made to it change nothing here until they are adopted. */
  fork(): EditedObjects {
    const fork = new EditedObjects(this.store);
    fork.adopt(this);
    return fork;
  }

  /** Takes every edit of `other`, a fork of these edits, in place of these; nothing in it can fail, so a caller can make every edit that may fail on a fork first. */
  adopt(other: EditedObjects): void {
    if (this.journal !== undefined) {
      this.journal.adopted ??= this.fork();
    }
    for (const [number, previous] of this.changes) {
      const replacement = other.changes.get(number);
      if (previous !== replacement) {
        if (this.names !== undefined) {
          this.unindexed.add(number);
        }
        if ('value' in previous) {
          this.store.discardStreamJoin(number, previous.value, replacement !== undefined && 'value' in replacement ? replacement.value : undefined);
        }
      }
    }
    for (const [number, replacement] of other.changes) {
      if (this.names !== undefined && this.changes.get(number) !== replacement) {
        this.unindexed.add(number);
      }
      if (!this.changes.has(number)) {
        this.store.discardStreamJoin(number, undefined, 'value' in replacement ? replacement.value : undefined);
      }
    }
    this.changes.clear();
    for (const [objectNumber, change] of other.changes) {
      this.changes.set(objectNumber, change);
    }
    this.producedStreams.clear();
    for (const [objectNumber, producer] of other.producedStreams) {
      this.producedStreams.set(objectNumber, producer);
    }
    this.next = other.next;
    this.objectStreams = other.objectStreams;
    this.trailerEdits.clear();
    for (const [name, change] of other.trailerEdits) {
      this.trailerEdits.set(name, change);
    }
    this.rewriteReason = other.rewriteReason;
    this.incrementalRequired = other.incrementalRequired;
    this.hook = other.hook;
    this.wholeStoreChanged();
    if (this.watched !== undefined) {
      this.watched.revision++;
    }
  }

  add(value: ReadonlyPdfObject): PdfReference {
    const copy = keptObject(value);
    const objectNumber = this.next++;
    this.change(objectNumber, { generation: 0, value: copy });
    return { kind: 'reference', objectNumber, generation: 0 };
  }
}
