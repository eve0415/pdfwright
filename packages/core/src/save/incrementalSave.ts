import type { ObjectChange, TrailerChange } from '../document/editedObjects.ts';
import type { ObjectStore } from '../document/objectStore.ts';
import type { DocumentStructure, SaveBase } from '../document/readStructure.ts';
import type { StopCheck } from '../error/workBudget.ts';
import type { ByteSource } from '../parse/byteSource.ts';
import type { SaveDetails, SavedPdf } from '../write/savedPdf.ts';
import type { EmittedPart } from './emitter.ts';
import type { OriginalValue } from './originalValue.ts';
import type { NumberedStream } from './producedStream.ts';
import type { SaveWarning } from './saveWarning.ts';
import type { Entry } from './xrefWriter.ts';

import { ByteWriter } from '../bytes/byteWriter.ts';
import { isUint8Array } from '../bytes/isUint8Array.ts';
import { InvalidArgumentError } from '../error/invalidArgumentError.ts';
import { createMd5 } from '../hash/md5.ts';
import { PdfDictionaryEntries, pdfArray, pdfInteger, pdfName } from '../object/pdfObject.ts';
import { savedPdf, streamedPdf } from '../write/savedPdf.ts';
import { FREE } from '../xref/objectIndex.ts';
import { MAX_OBJECT_NUMBER } from '../xref/xrefSection.ts';

import { PdfEmitter } from './emitter.ts';
import { writeFooter } from './fileFrame.ts';
import { emitMerged, mergeSerialize } from './mergeSerialize.ts';
import { annotateOriginal, originalValue } from './originalValue.ts';
import { writeLengthObject, writeProducedStream } from './producedStream.ts';
import { TRAILER_KEYS, copiedTrailerEntries, withTrailerChanges } from './trailerCopy.ts';
import { fieldWidths, idArray, indexRuns, streamData, writeTable } from './xrefWriter.ts';

export interface SaveInput {
  readonly store: ObjectStore;
  readonly changes: ReadonlyMap<number, ObjectChange>;
  readonly produced: ReadonlyMap<number, NumberedStream>;
  /** Trailer entries set or removed since loading, applied over the entries copied from the source trailer. */
  readonly trailerChanges: ReadonlyArray<TrailerChange>;
  /** One above the highest object number in use or assigned. */
  readonly size: number;
  readonly structure: DocumentStructure;
  readonly base: SaveBase | undefined;
  readonly fractionDigits: number;
  /** Most entries a classic table covering every object number may hold for numbers without an object. */
  readonly maxTableGapEntries: number;
  /** Most entries a cross-reference stream covering every object number may hold for numbers without an object. */
  readonly maxGeneratedXrefEntries: number;
  readonly fileIdentifier: 'derive' | readonly [Uint8Array, Uint8Array];
  /** Warnings found before serialization, such as a raised version. */
  readonly warnings: ReadonlyArray<SaveWarning>;
  /** The processed-bytes budget of each read of a streamed result, which generates its produced streams again. */
  readonly maxProcessedBytes: number;
  /** The image-bytes budget of each read of a streamed result. */
  readonly maxImageBytes: number;
  /** The budget of the bytes each read of a streamed result asks of a RandomAccessSource. */
  readonly maxSourceReadBytes: number;
  /** The checks of the document's `shouldStop` that each read of a streamed result runs. */
  readonly stops?: ReadonlyArray<StopCheck> | undefined;
  /** The document saved, whose running budget entry a synchronous read of a streamed result charges. */
  readonly owner: object;
}

// ISO 32000-1:2008, 7.5.4: a deleted object's entry is added to the linked list of free entries, and "The entry's generation number shall be incremented by 1"; at 65,535 "it shall never be reused".
const freeEntries = (store: ObjectStore, freed: ReadonlyArray<{ objectNumber: number; generation: number }>): Array<Entry> => {
  if (freed.length === 0) {
    return [];
  }
  const head = store.index.get(0);
  const previousHead = head.type === FREE ? head.location : 0;
  const entries: Array<Entry> = [{ objectNumber: 0, type: 0, field: freed[0]?.objectNumber ?? 0, generation: 65_535 }];
  for (const [index, object] of freed.entries()) {
    entries.push({
      objectNumber: object.objectNumber,
      type: 0,
      field: freed[index + 1]?.objectNumber ?? previousHead,
      generation: Math.min(object.generation + 1, 65_535),
    });
  }
  return entries;
};

const baseTrailerNode = (input: SaveInput): OriginalValue | undefined => {
  if (input.base === undefined) {
    return undefined;
  }
  const { bytes } = input.store.source.copy(input.base.trailerStart, input.base.trailerEnd);
  return annotateOriginal(bytes, input.store.parseLimits);
};

const identifiers = (trailer: PdfDictionaryEntries): readonly [Uint8Array, Uint8Array] | undefined => {
  const id = trailer.get(TRAILER_KEYS.id);
  if (id?.kind !== 'array') {
    return undefined;
  }
  const [first, second] = id.items;
  return first?.kind === 'string' && second?.kind === 'string' ? [first.bytes, second.bytes] : undefined;
};

interface Written {
  readonly entries: Array<Entry>;
  readonly freed: Array<{ objectNumber: number; generation: number }>;
}

// Writes each changed and new object once, in ascending number, against its parsed original.
const writeObjects = (emitter: PdfEmitter, input: SaveInput, warn: (warning: SaveWarning) => void): Written => {
  const shift = input.base?.shift ?? 0;
  const written: Written = { entries: [], freed: [] };
  for (const objectNumber of [...input.changes.keys()].toSorted((left, right) => left - right)) {
    const change = input.changes.get(objectNumber);
    if (change === undefined) {
      continue;
    }
    if ('deleted' in change) {
      written.freed.push({ objectNumber, generation: change.generation });
      continue;
    }
    written.entries.push({ objectNumber, type: 1, field: emitter.offset - shift, generation: change.generation });
    emitter.writer.writeAscii(`${String(objectNumber)} ${String(change.generation)} obj\n`);
    const original = originalValue(input.store, objectNumber);
    const context = { original: original?.node, bytes: original?.bytes ?? new Uint8Array(), fractionDigits: input.fractionDigits, warn };
    const produced = input.produced.get(objectNumber);
    if (produced === undefined) {
      emitMerged(emitter, change.value, context);
    } else {
      const length = writeProducedStream(emitter, change.value, { stream: produced, context });
      emitter.writer.writeAscii('\nendobj\n');
      written.entries.push({ objectNumber: produced.lengthNumber, type: 1, field: emitter.offset - shift, generation: 0 });
      writeLengthObject(emitter, produced, length);
      continue;
    }
    emitter.writer.writeAscii('\nendobj\n');
  }
  return written;
};

interface SectionRequest {
  readonly previousSection: number;
  readonly entries: ReadonlyArray<Entry>;
  readonly warn: (warning: SaveWarning) => void;
}

/** Refuses a save that would number an object above the largest object number a reference holds, which pdfwright itself would not read back. */
export const refuseObjectNumber = (objectNumber: number): void => {
  if (objectNumber > MAX_OBJECT_NUMBER) {
    throw new InvalidArgumentError(
      `the save would write object ${String(objectNumber)}, above ${String(MAX_OBJECT_NUMBER)}, the largest object number a reference holds`,
      'object-number-limit',
    );
  }
};

// ISO 32000-1:2008, 7.5.6: "The added trailer shall contain all the entries except the Prev entry (if present) from the previous trailer, whether modified or not. In addition, the added trailer dictionary shall contain a Prev entry".
const trailerEntries = (input: SaveInput, request: SectionRequest, size: number): PdfDictionaryEntries => {
  const { structure } = input;
  const trailer = withTrailerChanges(copiedTrailerEntries(structure.trailer, structure.lastSectionKind ?? 'classic'), input.trailerChanges);
  const previousSize = structure.trailer.get(TRAILER_KEYS.size);
  // A previous Size is a parsed integer, written back as read even beyond the Annex C range that pdfInteger enforces for new values.
  trailer.set(TRAILER_KEYS.size, { kind: 'integer', value: Math.max(previousSize?.kind === 'integer' ? previousSize.value : 0, size) });
  trailer.set(TRAILER_KEYS.prev, pdfInteger(request.previousSection - (input.base?.shift ?? 0)));
  trailer.delete(TRAILER_KEYS.id);
  return trailer;
};

interface Identified {
  readonly emitter: PdfEmitter;
  /** Serializes the trailer or stream dictionary for output, without ID. */
  readonly withoutId: () => Uint8Array;
}

// ISO 32000-1:2008, 14.4: the first identifier "shall not change when the file is incrementally updated"; the second is "a changing identifier based on the file's contents at the time it was last updated". A source without ID gets none unless the caller supplies one.
const derivesIdentifier = (input: SaveInput): readonly [Uint8Array, Uint8Array] | undefined =>
  input.fileIdentifier === 'derive' ? identifiers(input.structure.trailer) : undefined;

// The second identifier hashes the previous pair, then the update as the emitter hashed it from its start, then the section's trailer or stream dictionary.
const fileIdentifier = (input: SaveInput, request: Identified): readonly [Uint8Array, Uint8Array] | undefined => {
  if (input.fileIdentifier !== 'derive') {
    return input.fileIdentifier;
  }
  const previous = identifiers(input.structure.trailer);
  if (previous === undefined) {
    return undefined;
  }
  const hash = request.emitter.hashed();
  if (hash === undefined) {
    throw new Error('the update of a derived identifier was not hashed');
  }
  return [previous[0], hash.update(request.withoutId()).digest()];
};

const writeClassicSection = (emitter: PdfEmitter, input: SaveInput, request: SectionRequest): number => {
  const { offset } = emitter;
  writeTable(emitter.writer, request.entries);
  const trailer = trailerEntries(input, request, input.size);
  const original = baseTrailerNode(input);
  const context = { original: original?.node, bytes: original?.bytes ?? new Uint8Array(), fractionDigits: input.fractionDigits, warn: request.warn };
  const pair = fileIdentifier(input, {
    emitter,
    withoutId: () => {
      const writer = new ByteWriter();
      mergeSerialize(writer, { kind: 'dictionary', entries: trailer }, context);
      return writer.toUint8Array();
    },
  });
  if (pair !== undefined) {
    trailer.set(TRAILER_KEYS.id, idArray(pair));
  }
  emitter.writer.writeAscii('trailer\n');
  mergeSerialize(emitter.writer, { kind: 'dictionary', entries: trailer }, context);
  return offset;
};

// ISO 32000-1:2008, 7.5.8: the update's cross-reference information is a new cross-reference stream; 7.5.8.3: "an entry for it shall exist in either a cross-reference stream (usually itself) or in a cross-reference table". It is written unfiltered, with the smallest field widths that hold its values.
const writeStreamSection = (emitter: PdfEmitter, input: SaveInput, request: SectionRequest): number => {
  const { offset } = emitter;
  const number = input.size;
  const shift = input.base?.shift ?? 0;
  const entries = [...request.entries, { objectNumber: number, type: 1, field: offset - shift, generation: 0 } as const].toSorted(
    (left, right) => left.objectNumber - right.objectNumber,
  );
  const widths = fieldWidths(entries);
  const dictionary = new PdfDictionaryEntries([[TRAILER_KEYS.type, pdfName('XRef')]]);
  for (const [key, value] of trailerEntries(input, request, number + 1).entries()) {
    dictionary.set(key, value);
  }
  dictionary.set(TRAILER_KEYS.index, indexRuns(entries));
  dictionary.set(TRAILER_KEYS.w, pdfArray([pdfInteger(1), pdfInteger(widths[0]), pdfInteger(widths[1])]));
  const original = baseTrailerNode(input);
  const context = { original: original?.node, bytes: original?.bytes ?? new Uint8Array(), fractionDigits: input.fractionDigits, warn: request.warn };
  const data = streamData(entries, widths);
  const pair = fileIdentifier(input, {
    emitter,
    withoutId: () => {
      const writer = new ByteWriter();
      mergeSerialize(writer, { kind: 'stream', dictionary, data }, context);
      return writer.toUint8Array();
    },
  });
  if (pair !== undefined) {
    dictionary.set(TRAILER_KEYS.id, idArray(pair));
  }
  emitter.writer.writeAscii(`${String(number)} 0 obj\n`);
  mergeSerialize(emitter.writer, { kind: 'stream', dictionary, data }, context);
  emitter.writer.writeAscii('\nendobj');
  return offset;
};

// ISO 32000-1:2008, 7.5.6: the original file, unchanged. A file held in memory is emitted as views of its arrays; a source read in pages is one part, read again from the source at every read of the output, past its page cache.
const emitOriginal = (emitter: PdfEmitter, source: ByteSource): void => {
  const { pages } = source;
  if (pages !== undefined) {
    emitter.source({ reader: pages.pastCache, start: 0, end: source.length });
    return;
  }
  for (const segment of source.inMemory() ?? []) {
    emitter.view(segment);
  }
};

// The saved file: buffered when every part is an array and no stream is produced, else streamed, so that each read generates the produced streams and reads the source parts again.
const output = (parts: ReadonlyArray<EmittedPart>, input: SaveInput, details: SaveDetails): SavedPdf => {
  if (input.produced.size === 0 && parts.every(isUint8Array)) {
    return savedPdf(parts, details);
  }
  return streamedPdf(parts, {
    ...details,
    maxProcessedBytes: input.maxProcessedBytes,
    maxImageBytes: input.maxImageBytes,
    maxSourceReadBytes: input.maxSourceReadBytes,
    stops: input.stops,
    owner: input.owner,
  });
};

/**
 * Appends the changes to the source as an incremental update in the format of the section startxref names: after a classic section a classic section and trailer, after a cross-reference stream a cross-reference stream.
 * pdfwright writes the same section format as the newest section, keeping the Prev chain's format consistent.
 * ISO 32000-1:2008, 7.5.6: "changes shall be appended to the end of the file, leaving its original contents intact."
 */
export const incrementalSave = (input: SaveInput): SavedPdf => {
  const { store, structure } = input;
  const [newest] = structure.sections;
  if (newest === undefined || structure.status === 'reconstructed') {
    throw new InvalidArgumentError(
      'the cross-reference data of this file was reconstructed; an incremental update would inherit sections that pdfwright could not verify',
    );
  }
  const warnings: Array<SaveWarning> = [...input.warnings];
  const warn = (warning: SaveWarning): void => {
    warnings.push(warning);
  };
  const emitter = new PdfEmitter('part');
  emitOriginal(emitter, store.source);
  const details = { mode: 'incremental', warnings } as const;
  // Without changes the source is the update; a caller who supplies a file identifier gets an update section that carries it.
  if (input.changes.size === 0 && input.trailerChanges.length === 0 && input.fileIdentifier === 'derive') {
    return output(emitter.finishParts(), input, details);
  }
  // The update's cross-reference stream takes the number Size, above every object it writes.
  if (structure.lastSectionKind === 'stream') {
    refuseObjectNumber(input.size);
  }
  // Annex F, Table F.1, L: "A mismatch indicates that the file is not linearized and shall be treated as ordinary PDF, ignoring linearization information."
  if (structure.linearized) {
    warn({ code: 'linearization-invalidated', detail: 'the update makes the file an ordinary PDF; its linearization data no longer applies' });
  }
  const last = store.source.byteAt(store.source.length - 1);
  if (last !== 0x0a && last !== 0x0d) {
    emitter.writer.writeByte(0x0a);
  }
  // The update is hashed from here, where it starts.
  const previous = derivesIdentifier(input);
  if (previous !== undefined) {
    emitter.hashFrom(createMd5().update(previous[0]).update(previous[1]));
  }
  const written = writeObjects(emitter, input, warn);
  const entries = [...written.entries, ...freeEntries(store, written.freed)].toSorted((left, right) => left.objectNumber - right.objectNumber);
  const request = { previousSection: newest.offset, entries, warn };
  const xrefOffset = structure.lastSectionKind === 'stream' ? writeStreamSection(emitter, input, request) : writeClassicSection(emitter, input, request);
  // The offset of the last cross-reference section counts from the header, like the sections it was read from.
  writeFooter(emitter.writer, xrefOffset - (input.base?.shift ?? 0));
  return output(emitter.finishParts(), input, details);
};
