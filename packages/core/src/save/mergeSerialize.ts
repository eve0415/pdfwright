import type { ObjectStore } from '../document/objectStore.ts';
import type { PdfDictionaryEntries } from '../object/pdfDictionaryEntries.ts';
import type { PdfDirectObject, PdfObject } from '../object/pdfObject.ts';
import type { SourceEntry, SourceNode } from '../parse/parseObject.ts';
import type { OriginalValue } from './originalValue.ts';
import type { SaveWarning } from './saveWarning.ts';

import { ByteWriter } from '../bytes/byteWriter.ts';
import { deepEqual } from '../object/deepEqual.ts';
import { LongNameKeys } from '../object/longNameKeys.ts';
import { latin1 } from '../object/objectValues.ts';
import { parsedDictionaryEntries } from '../object/pdfDictionaryEntries.ts';
import { pdfInteger, pdfName } from '../object/pdfObject.ts';
import { streamSpans } from '../object/streamBytes.ts';
import { DEFAULT_WALK_LIMITS } from '../object/valueWalk.ts';
import { isRegular } from '../parse/characterClass.ts';
import { STREAM_END, STREAM_START, needsSpace, writeName, writePdfObject } from '../serialize/serializeObject.ts';

import { PdfEmitter } from './emitter.ts';
import { originalValue } from './originalValue.ts';

export interface MergeContext {
  /** The value as it was parsed, with the spans of its parts; undefined for a new value. */
  readonly original: SourceNode | undefined;
  /** The bytes the original's spans index. */
  readonly bytes: Uint8Array;
  readonly fractionDigits: number;
  readonly warn: (warning: SaveWarning) => void;
}

const LENGTH = pdfName('Length').bytes;

/** The context that writes a value against `original`, as `originalValue` gives it, or as a new value when there is none. */
export const mergeContext = (original: OriginalValue | undefined, fractionDigits: number, warn: MergeContext['warn']): MergeContext => ({
  original: original?.node,
  bytes: original?.bytes ?? new Uint8Array(),
  fractionDigits,
  warn,
});

/** The last entry of the original with some key, and whether earlier entries had the key too. Maps hold it by the key `LongNameKeys` gives the entry's. */
interface LastEntry {
  readonly entry: SourceEntry;
  readonly repeated: boolean;
}

const lastEntries = (original: SourceNode, longNames: LongNameKeys): ReadonlyMap<string, LastEntry> => {
  const last = new Map<string, LastEntry>();
  for (const entry of original.entries ?? []) {
    const key = longNames.keyOf(latin1(entry.key));
    last.set(key, { entry, repeated: last.has(key) });
  }
  return last;
};

/**
 * Writes a changed value so that every part equal to the original is copied from the original's bytes: spellings such as 792.0 or #20 in names, six-digit reals and the spacing inside unchanged values survive.
 * Dictionaries are matched by key, arrays by index; a key the original held more than once is written once, with the last value, and reported.
 */
class MergeWriter {
  private readonly writer: ByteWriter;
  private readonly context: MergeContext;
  // The parts of the original whose new values differ from them, each dictionary with its last entries by key, as `compare` found them.
  private readonly changed = new Map<SourceNode, ReadonlyMap<string, LastEntry> | undefined>();
  private readonly longNames = new LongNameKeys();

  constructor(writer: ByteWriter, context: MergeContext) {
    this.writer = writer;
    this.context = context;
  }

  private copy(start: number, end: number): void {
    this.writer.writeBytes(this.context.bytes.subarray(start, end));
  }

  private lastEntry(lasts: ReadonlyMap<string, LastEntry>, name: Uint8Array): LastEntry | undefined {
    const key = this.longNames.find(latin1(name));
    return key === undefined ? undefined : lasts.get(key);
  }

  // Copied gaps can be empty where the original value began with a delimiter; a new value that begins with a regular character then needs white space to stay a separate token (ISO 32000-1:2008, 7.2.2).
  private separate(startsRegular: boolean): void {
    const { last } = this.writer;
    if (startsRegular && last !== undefined && isRegular(last)) {
      this.writer.writeByte(0x20);
    }
  }

  // Compares a value with the original part it replaces and records every part that differs, so that the writer reads each answer instead of comparing what lies below it at every level.
  // Each part of the original is reached once, whatever the value shares, so the walk is no longer than the parse that made the original.
  private compare(value: PdfDirectObject, original: SourceNode, depth: number): boolean {
    if (depth >= DEFAULT_WALK_LIMITS.recursionDepth) {
      const equal = deepEqual(value, original.value, 'strict');
      if (!equal) {
        this.changed.set(original, undefined);
      }
      return equal;
    }
    let equal: boolean;
    let last: ReadonlyMap<string, LastEntry> | undefined;
    if (value.kind === 'array' && original.items !== undefined) {
      const originals = original.items;
      equal = value.items.length === originals.length;
      for (const [index, item] of value.items.entries()) {
        const counterpart = originals[index];
        if (counterpart === undefined) {
          break;
        }
        equal = this.compare(item, counterpart, depth + 1) && equal;
      }
    } else if (value.kind === 'dictionary' && original.value.kind === 'dictionary') {
      last = lastEntries(original, this.longNames);
      equal = value.entries.size === original.value.entries.size;
      for (const [key, item] of value.entries.entries()) {
        const counterpart = this.lastEntry(last, key)?.entry.node;
        equal = counterpart !== undefined && this.compare(item, counterpart, depth + 1) && equal;
      }
    } else {
      equal = deepEqual(value, original.value, 'strict');
    }
    if (!equal) {
      this.changed.set(original, last);
    }
    return equal;
  }

  value(value: PdfDirectObject, original: SourceNode | undefined, depth = 0): void {
    // One comparison answers for the levels it walks down to; below them the next one starts.
    if (original !== undefined && depth % DEFAULT_WALK_LIMITS.recursionDepth === 0) {
      this.compare(value, original, 0);
    }
    const same = original !== undefined && !this.changed.has(original);
    this.separate(same ? isRegular(this.context.bytes[original.start] ?? 0x20) : value.kind !== 'dictionary' && value.kind !== 'array' && needsSpace(value));
    if (same) {
      this.copy(original.start, original.end);
    } else if (value.kind === 'dictionary' && original?.entries !== undefined) {
      this.dictionary(value.entries, original, depth);
    } else if (value.kind === 'array' && original?.items !== undefined) {
      this.array(value.items, original, depth);
    } else {
      writePdfObject(this.writer, value, this.context);
    }
  }

  private dictionary(entries: PdfDictionaryEntries, original: SourceNode, depth: number): void {
    const lasts = this.changed.get(original) ?? lastEntries(original, this.longNames);
    this.writer.writeAscii('<<');
    for (const [key, value] of entries.entries()) {
      const last = this.lastEntry(lasts, key);
      if (last === undefined) {
        writeName(this.writer, key);
        if (needsSpace(value)) {
          this.writer.writeByte(0x20);
        }
      } else {
        if (last.repeated) {
          this.context.warn({
            code: 'duplicate-key-resolved',
            detail: `a changed dictionary had the key /${latin1(key)} more than once; only the last value is written`,
          });
        }
        // The key's own spelling and the bytes between it and its value are kept.
        this.copy(last.entry.keyStart, last.entry.node.start);
      }
      this.value(value, last?.entry.node, depth + 1);
    }
    this.writer.writeAscii('>>');
  }

  private array(items: ReadonlyArray<PdfDirectObject>, original: SourceNode, depth: number): void {
    const originals = original.items ?? [];
    const [first] = originals;
    const last = originals.at(-1);
    this.writer.writeByte(0x5b);
    if (first !== undefined && items.length > 0) {
      this.copy(original.start + 1, first.start);
    }
    for (const [index, item] of items.entries()) {
      const previous = originals[index - 1];
      const current = originals[index];
      if (index > 0) {
        if (previous !== undefined && current !== undefined) {
          this.copy(previous.end, current.start);
        } else {
          this.writer.writeByte(0x20);
        }
      }
      this.value(item, current, depth + 1);
    }
    if (last !== undefined && items.length === originals.length) {
      this.copy(last.end, original.end - 1);
    }
    this.writer.writeByte(0x5d);
  }
}

// Writes a stream's dictionary against its original, with Length set to the length of its data, and `STREAM_START`.
const mergeStreamHead = (writer: ByteWriter, value: Extract<PdfObject, { kind: 'stream' }>, context: MergeContext): void => {
  const entries = parsedDictionaryEntries([...value.dictionary.entries()]);
  // Table 5, Length: "The number of bytes from the beginning of the line following the keyword stream to the last byte just before the keyword endstream".
  entries.set(LENGTH, pdfInteger(value.data.byteLength));
  new MergeWriter(writer, context).value({ kind: 'dictionary', entries }, context.original);
  writer.writeAscii(STREAM_START);
};

/** Serializes `value` against its original (ISO 32000-1:2008, 7.3.8.1: a stream's dictionary is followed by the keyword stream, its data and endstream). */
export const mergeSerialize = (writer: ByteWriter, value: PdfObject, context: MergeContext): void => {
  if (value.kind !== 'stream') {
    new MergeWriter(writer, context).value(value, context.original);
    return;
  }
  mergeStreamHead(writer, value, context);
  for (const chunk of streamSpans(value.data)) {
    writer.writeBytes(chunk);
  }
  writer.writeAscii(STREAM_END);
};

/** Emits what mergeSerialize writes, with a stream's data emitted as `PdfEmitter.data` emits it, so that long data is a view rather than a copy. */
export const emitMerged = (emitter: PdfEmitter, value: PdfObject, context: MergeContext): void => {
  if (value.kind !== 'stream') {
    mergeSerialize(emitter.writer, value, context);
    return;
  }
  mergeStreamHead(emitter.writer, value, context);
  emitter.data(value.data);
  emitter.writer.writeAscii(STREAM_END);
};

export interface ChangedObjectOptions {
  readonly store: ObjectStore;
  readonly fractionDigits: number;
}

const changedObjectContext = (objectNumber: number, options: ChangedObjectOptions): MergeContext =>
  mergeContext(originalValue(options.store, objectNumber), options.fractionDigits, () => {
    // The writers report duplicate keys when they write the object.
  });

/** The bytes a save writes for a changed or new direct value, preserving syntax carried forward from the source. */
export const changedObjectBytes = (objectNumber: number, value: PdfDirectObject, options: ChangedObjectOptions): Uint8Array => {
  const writer = new ByteWriter();
  mergeSerialize(writer, value, changedObjectContext(objectNumber, options));
  return writer.toUint8Array();
};

/** The bytes a save writes for a changed or new value, keeping views of stream spans for hashing. */
export const changedObjectChunks = (objectNumber: number, value: PdfObject, options: ChangedObjectOptions): ReadonlyArray<Uint8Array> => {
  const emitter = new PdfEmitter();
  emitMerged(emitter, value, changedObjectContext(objectNumber, options));
  return emitter.finish();
};
