import type { ObjectStore } from '../document/objectStore.ts';
import type { PdfDictionaryEntries } from '../object/pdfDictionaryEntries.ts';
import type { PdfDirectObject, PdfObject } from '../object/pdfObject.ts';
import type { SourceEntry, SourceNode } from '../parse/parseObject.ts';
import type { SaveWarning } from './saveWarning.ts';

import { ByteWriter } from '../bytes/byteWriter.ts';
import { deepEqual } from '../object/deepEqual.ts';
import { LongNameKeys } from '../object/longNameKeys.ts';
import { parsedDictionaryEntries } from '../object/pdfDictionaryEntries.ts';
import { pdfInteger, pdfName } from '../object/pdfObject.ts';
import { streamSpans } from '../object/streamBytes.ts';
import { isRegular } from '../parse/characterClass.ts';
import { STREAM_END, needsSpace, writeName, writePdfObject } from '../serialize/serializeObject.ts';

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

const latin1 = (bytes: Uint8Array): string => {
  let text = '';
  for (const byte of bytes) {
    text += String.fromCodePoint(byte);
  }
  return text;
};

/**
 * Writes a changed value so that every part equal to the original is copied from the original's bytes: spellings such as 792.0 or #20 in names, six-digit reals and the spacing inside unchanged values survive.
 * Dictionaries are matched by key, arrays by index; a key the original held more than once is written once, with the last value, and reported.
 */
class MergeWriter {
  private readonly writer: ByteWriter;
  private readonly context: MergeContext;

  constructor(writer: ByteWriter, context: MergeContext) {
    this.writer = writer;
    this.context = context;
  }

  private copy(start: number, end: number): void {
    this.writer.writeBytes(this.context.bytes.subarray(start, end));
  }

  // Copied gaps can be empty where the original value began with a delimiter; a new value that begins with a regular character then needs white space to stay a separate token (ISO 32000-1:2008, 7.2.2).
  private separate(startsRegular: boolean): void {
    const { last } = this.writer;
    if (startsRegular && last !== undefined && isRegular(last)) {
      this.writer.writeByte(0x20);
    }
  }

  value(value: PdfDirectObject, original: SourceNode | undefined): void {
    const same = original !== undefined && deepEqual(value, original.value, 'strict');
    this.separate(same ? isRegular(this.context.bytes[original.start] ?? 0x20) : value.kind !== 'dictionary' && value.kind !== 'array' && needsSpace(value));
    if (same) {
      this.copy(original.start, original.end);
    } else if (value.kind === 'dictionary' && original?.entries !== undefined) {
      this.dictionary(value.entries, original);
    } else if (value.kind === 'array' && original?.items !== undefined) {
      this.array(value.items, original);
    } else {
      writePdfObject(this.writer, value, this.context);
    }
  }

  dictionary(entries: PdfDictionaryEntries, original: SourceNode | undefined): void {
    const longNames = new LongNameKeys();
    // The last entry of each key, and whether the original held the key before it.
    const occurrences = new Map<string, { readonly last: SourceEntry; readonly repeated: boolean }>();
    for (const entry of original?.entries ?? []) {
      const key = longNames.keyOf(latin1(entry.key));
      occurrences.set(key, { last: entry, repeated: occurrences.has(key) });
    }
    this.writer.writeAscii('<<');
    for (const [key, value] of entries.entries()) {
      const found = occurrences.get(longNames.keyOf(latin1(key)));
      const last = found?.last;
      if (found?.repeated === true) {
        this.context.warn({
          code: 'duplicate-key-resolved',
          detail: `a changed dictionary had the key /${latin1(key)} more than once; only the last value is written`,
        });
      }
      if (last === undefined) {
        writeName(this.writer, key);
        if (needsSpace(value)) {
          this.writer.writeByte(0x20);
        }
      } else {
        // The key's own spelling and the bytes between it and its value are kept.
        this.copy(last.keyStart, last.node.start);
      }
      this.value(value, last?.node);
    }
    this.writer.writeAscii('>>');
  }

  private array(items: ReadonlyArray<PdfDirectObject>, original: SourceNode): void {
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
      this.value(item, current);
    }
    if (last !== undefined && items.length === originals.length) {
      this.copy(last.end, original.end - 1);
    }
    this.writer.writeByte(0x5d);
  }
}

// Writes a stream's dictionary against its original, with Length set to the length of its data, and the keyword stream with its end-of-line marker.
const mergeStreamHead = (writer: ByteWriter, value: Extract<PdfObject, { kind: 'stream' }>, context: MergeContext): void => {
  const entries = parsedDictionaryEntries([...value.dictionary.entries()]);
  // Table 5, Length: "The number of bytes from the beginning of the line following the keyword stream to the last byte just before the keyword endstream".
  entries.set(LENGTH, pdfInteger(value.data.byteLength));
  if (context.original !== undefined && deepEqual({ kind: 'dictionary', entries }, context.original.value, 'strict')) {
    writer.writeBytes(context.bytes.subarray(context.original.start, context.original.end));
  } else {
    new MergeWriter(writer, context).dictionary(entries, context.original);
  }
  writer.writeAscii('\nstream\n');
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

const changedObjectContext = (objectNumber: number, options: ChangedObjectOptions): MergeContext => {
  const original = originalValue(options.store, objectNumber);
  return {
    original: original?.node,
    bytes: original?.bytes ?? new Uint8Array(),
    fractionDigits: options.fractionDigits,
    warn: (): void => {
      // The writers report duplicate keys when they write the object.
    },
  };
};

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
