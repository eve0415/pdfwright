import type { StoredObject } from '../document/objectStore.ts';
import type { PdfDictionaryEntries } from '../object/pdfDictionaryEntries.ts';
import type { PdfObject } from '../object/pdfObject.ts';
import type { OperationBudgets } from '../operation/operation.ts';
import type { FileSource } from '../parse/indirectObject.ts';
import type { SavedPdf } from '../write/savedPdf.ts';
import type { SaveInput } from './incrementalSave.ts';
import type { MergeContext } from './mergeSerialize.ts';
import type { PackedObjectStream, PackedObjects } from './objectStreamWriter.ts';
import type { SaveWarning } from './saveWarning.ts';
import type { Entry } from './xrefWriter.ts';

import { ByteWriter } from '../bytes/byteWriter.ts';
import { isUint8Array } from '../bytes/isUint8Array.ts';
import { versionNumber } from '../document/readStructure.ts';
import { ParseError } from '../error/parseError.ts';
import { ResourceLimitError } from '../error/resourceLimitError.ts';
import { createMd5 } from '../hash/md5.ts';
import { parsedDictionaryEntries } from '../object/pdfDictionaryEntries.ts';
import { pdfInteger, pdfName } from '../object/pdfObject.ts';
import { currentMeter, currentSourceReads, operationBudgets, withBudgets } from '../operation/operation.ts';
import { isWhitespace } from '../parse/characterClass.ts';
import { STREAM_END } from '../serialize/serializeObject.ts';
import { savedPdf, streamedPdf } from '../write/savedPdf.ts';
import { locateStartxref, locatedEofEnd } from '../xref/locate.ts';
import { COMPRESSED, FREE, IN_FILE } from '../xref/objectIndex.ts';

import { PdfEmitter } from './emitter.ts';
import { writeFooter, writeHeader } from './fileFrame.ts';
import { refuseObjectNumber } from './incrementalSave.ts';
import { emitMerged, mergeSerialize } from './mergeSerialize.ts';
import { canPackValue, indirectLengthNumber, MAX_MEMBER_BYTES, packObjectCandidates } from './objectStreamWriter.ts';
import { originalValue } from './originalValue.ts';
import { writeLengthObject, writeProducedStream } from './producedStream.ts';
import { TRAILER_KEYS, copiedTrailerEntries, withTrailerChanges } from './trailerCopy.ts';
import { idArray, MAX_TABLE_GENERATION, MAX_TABLE_OFFSET, predictedCoveringStream, UNUSED_ROW_CHARGE, writeCoveringTable } from './xrefWriter.ts';

const TYPE = pdfName('Type').bytes;
const LINEARIZED = pdfName('Linearized').bytes;
const H = pdfName('H').bytes;
const S = pdfName('S').bytes;
const N = pdfName('N').bytes;
const LENGTH = pdfName('Length').bytes;
// The longest gap between two unchanged objects that is checked for white space and comments, so that they can be copied as one run.
const MAX_GAP = 4096;

interface CleanObject {
  readonly objectNumber: number;
  readonly generation: number;
  readonly start: number;
  readonly end: number;
}

interface RewrittenObject {
  readonly generation: number;
  readonly value: PdfObject | undefined;
  readonly stream?: NonNullable<FileSource['stream']>;
}

interface RewriteCandidate {
  readonly objectNumber: number;
  readonly packable: boolean;
  readonly lengthNumber: number | undefined;
  readonly fileSpan: { readonly start: number; readonly end: number } | undefined;
  readonly cleanMember: boolean;
}

const typeOf = (value: PdfObject): string => {
  let entries: PdfDictionaryEntries | undefined;
  if (value.kind === 'stream') {
    entries = value.dictionary;
  } else if (value.kind === 'dictionary') {
    ({ entries } = value);
  }
  const type = entries?.get(TYPE);
  return type?.kind === 'name' ? new TextDecoder('latin1').decode(type.bytes) : '';
};

// Whether every byte of `chunks` is white space, reading them only up to the first byte that is not.
const blank = (chunks: Iterable<Uint8Array>): boolean => {
  for (const chunk of chunks) {
    if (chunk.some(byte => !isWhitespace(byte))) {
      return false;
    }
  }
  return true;
};

const ignore = (): void => {
  // The values serialized here are new, so nothing is resolved against an original.
};

const identifiers = (trailer: PdfDictionaryEntries): readonly [Uint8Array, Uint8Array] | undefined => {
  const id = trailer.get(TRAILER_KEYS.id);
  if (id?.kind !== 'array') {
    return undefined;
  }
  const [first, second] = id.items;
  return first?.kind === 'string' && second?.kind === 'string' ? [first.bytes, second.bytes] : undefined;
};

// ISO 32000-1:2008, 14.4: a derived second identifier hashes the written body, which the emitter hashes as it writes it, so that a produced stream is generated once for both its length and the hash.
const layoutEmitter = (input: SaveInput): PdfEmitter => {
  const emitter = new PdfEmitter('part');
  if (input.fileIdentifier === 'derive' && identifiers(input.structure.trailer) !== undefined) {
    emitter.hashFrom(createMd5());
  }
  return emitter;
};

/**
 * Writes the whole document again, keeping every object's number and generation and copying the bytes of unchanged objects from the source.
 * Unchanged, cleanly parsed objects are copied in source order, runs of them as single views; changed, new and repaired objects follow in ascending number, serialized against their originals.
 * Object streams whose members did not change are kept as they are; the others are unpacked.
 * A rewrite can pack eligible objects into new object streams.
 */
export class FullRewriter {
  private readonly input: SaveInput;
  private readonly warnings: Array<SaveWarning>;
  private emitter: PdfEmitter;
  private entries = new Map<number, Entry>();
  private readonly clean: Array<CleanObject> = [];
  private readonly rewritten = new Map<number, RewrittenObject>();
  // The length of each produced stream as the first layout measured it, so that a second layout generates the stream again only to hash it.
  private readonly producedLengths = new Map<number, number>();
  private readonly dropped = new Set<number>();
  private readonly candidates: Array<RewriteCandidate> | undefined;
  private readonly packingWarnings = new Map<number, Array<SaveWarning>>();
  private keptStreams = false;
  // Whether an object written has a generation above the largest a cross-reference table gives.
  private highGeneration = false;
  private version: string;

  constructor(input: SaveInput, generate: boolean) {
    this.input = input;
    this.emitter = layoutEmitter(input);
    this.candidates = generate ? [] : undefined;
    this.warnings = [...input.warnings];
    this.version = input.structure.headerVersion === '' ? '1.7' : input.structure.headerVersion;
  }

  private warn(warning: SaveWarning): void {
    this.warnings.push(warning);
  }

  private isHintStream(number: number): boolean {
    const value = this.input.store.loadWithoutData(number)?.value;
    return value?.kind === 'stream' && value.dictionary.has(S);
  }

  // Annex F: the linearization dictionary is the first object and its H entry gives the offsets of the hint streams; the rewrite does not keep the layout they describe.
  private dropLinearization(): void {
    const { store } = this.input;
    let first: number | undefined;
    let lowest = Number.POSITIVE_INFINITY;
    for (const number of store.index.inUse()) {
      const entry = store.index.get(number);
      if (entry.type === IN_FILE && entry.location < lowest) {
        lowest = entry.location;
        first = number;
      }
    }
    const value = first === undefined ? undefined : store.loadWithoutData(first)?.value;
    if (first === undefined || value?.kind !== 'dictionary' || !value.entries.has(LINEARIZED)) {
      return;
    }
    this.dropped.add(first);
    const hints = value.entries.get(H);
    const offsets = new Set(
      hints?.kind === 'array' ? hints.items.filter((_, index) => index % 2 === 0).map(item => (item.kind === 'integer' ? item.value : -1)) : [],
    );
    // When bytes precede the header, H may count from the start of the file or, like the sections the index was read from, from the header, and an H that a later tool left behind can name any object.
    // An object H locates is therefore dropped only if it is a stream whose dictionary has S, which Table F.2 requires of a primary hint stream, so that a wrong offset never drops a live object.
    const shift = this.input.base?.shift ?? 0;
    for (const number of store.index.inUse()) {
      const entry = store.index.get(number);
      if (entry.type === IN_FILE && (offsets.has(entry.location) || offsets.has(entry.location - shift)) && this.isHintStream(number)) {
        this.dropped.add(number);
      }
    }
    this.warn({
      code: 'linearization-removed',
      detail: 'the linearization dictionary and hint streams are left out, since the rewrite does not keep the layout they describe',
    });
  }

  private reportJunk(): void {
    const { source } = this.input.store;
    const startxref = locateStartxref(source, this.input.store.parseLimits);
    const eof = startxref === undefined ? undefined : locatedEofEnd(source, startxref.keyword);
    const trailing = eof !== undefined && !blank(source.chunks(eof, source.length));
    if (this.input.structure.headerOffset > 0 || trailing) {
      this.warn({
        code: 'junk-dropped',
        detail: trailing
          ? `${String(source.length - eof)} bytes after the located %%EOF are left out, including any incomplete update or objects there`
          : 'bytes before the header are left out',
      });
    }
  }

  // An object stream is kept when it is not itself changed, none of the members the index gives it changed, and the index still gives it all N of its members; a member replaced by a later copy would otherwise survive as a stale copy, which Ghostscript's repair prefers.
  // A reconstructed file's object streams are all unpacked.
  private touchedStreams(): Set<number> {
    const { store, changes, structure } = this.input;
    const members = new Map<number, number>();
    const touched = new Set<number>();
    for (const number of store.index.inUse()) {
      const entry = store.index.get(number);
      if (entry.type !== COMPRESSED) {
        continue;
      }
      members.set(entry.location, (members.get(entry.location) ?? 0) + 1);
      if (changes.has(number) || changes.has(entry.location) || structure.status === 'reconstructed') {
        touched.add(entry.location);
      }
    }
    for (const [stream, count] of members) {
      const value = store.loadWithoutData(stream)?.value;
      const declared = value?.kind === 'stream' ? value.dictionary.get(N) : undefined;
      if (declared?.kind !== 'integer' || declared.value !== count) {
        touched.add(stream);
      }
    }
    return touched;
  }

  private place(number: number, object: StoredObject, touched: ReadonlySet<number>): void {
    const { source, value, generation } = object;
    // Cross-reference streams describe the source's layout and are never written; unpacked object streams are replaced by their members.
    if (typeOf(value) === 'XRef' || touched.has(number)) {
      return;
    }
    this.highGeneration ||= generation > MAX_TABLE_GENERATION;
    if (source.kind === 'file' && source.clean) {
      this.clean.push({ objectNumber: number, generation, start: source.objectStart, end: source.objectEnd });
      if (this.candidates !== undefined && (value.kind === 'stream' || source.valueEnd - source.valueStart <= MAX_MEMBER_BYTES)) {
        this.candidates.push({
          objectNumber: number,
          packable: canPackValue(value, generation),
          lengthNumber: indirectLengthNumber(value),
          fileSpan: { start: source.valueStart, end: source.valueEnd },
          cleanMember: false,
        });
      }
    } else {
      const stream = source.kind === 'file' ? source.stream : undefined;
      this.rewritten.set(number, {
        generation,
        value: this.candidates === undefined ? value : undefined,
        ...(stream === undefined ? undefined : { stream }),
      });
      this.rewriteCandidate(number, generation, value, source.kind === 'compressed' && source.clean);
    }
  }

  private rewriteCandidate(number: number, generation: number, value: PdfObject, cleanMember: boolean): void {
    // Rewritten streams get a direct Length or a freshly numbered Length object outside the candidates.
    this.candidates?.push({ objectNumber: number, packable: canPackValue(value, generation), lengthNumber: undefined, fileSpan: undefined, cleanMember });
  }

  private collect(): void {
    const { store, changes } = this.input;
    const touched = this.touchedStreams();
    const xrefStreams = this.input.base?.xrefStreams ?? new Map<number, number>();
    const unpacked: Array<number> = [];
    for (const number of store.index.inUse()) {
      const entry = store.index.get(number);
      // ISO 32000-1:2008, 7.5.4 keeps entry 0 for the head of the free list, so an in-use entry the source gives it names nothing the rewrite can write.
      // Cross-reference streams describe the source's layout and are never written; an ordinary object that reuses such a number is.
      if (number === 0 || changes.has(number) || this.dropped.has(number) || (entry.type === IN_FILE && xrefStreams.get(number) === entry.location)) {
        continue;
      }
      if (entry.type === COMPRESSED) {
        if (touched.has(entry.location)) {
          unpacked.push(number);
        } else {
          this.entries.set(number, { objectNumber: number, type: 2, field: entry.location, generation: entry.generation });
          this.keptStreams = true;
        }
        continue;
      }
      // Every object is read, so that one that cannot be read stops the save instead of being skipped.
      const object = store.parse(number, 'skip');
      if (object !== undefined) {
        this.place(number, object, touched);
      }
    }
    // Members are read stream by stream, so each unpacked object stream is decoded once.
    const order = (number: number): readonly [number, number] => [store.index.get(number).location, store.index.get(number).generation];
    for (const number of unpacked.toSorted((left, right) => order(left)[0] - order(right)[0] || order(left)[1] - order(right)[1])) {
      const object = store.load(number);
      if (object !== undefined) {
        this.place(number, object, touched);
      }
    }
    for (const [number, change] of changes) {
      if (!('deleted' in change)) {
        this.highGeneration ||= change.generation > MAX_TABLE_GENERATION;
        this.rewritten.set(number, change);
        this.rewriteCandidate(number, change.generation, change.value, false);
      }
    }
  }

  // ISO 32000-1:2008, 7.2.3: white space and comments, read through the segments, which for a source read in pages are the pages the objects were parsed from.
  private gapIsBlank(from: number, to: number): boolean {
    return to - from <= MAX_GAP && this.input.store.source.blankEnd(from, true, to) >= to;
  }

  private writeRuns(): void {
    const { emitter } = this;
    const { source } = this.input.store;
    const objects = this.clean.filter(object => !this.entries.has(object.objectNumber)).toSorted((left, right) => left.start - right.start);
    for (let index = 0; index < objects.length;) {
      const first = objects[index];
      if (first === undefined) {
        break;
      }
      // An object that starts before the run's end lies inside an object already in the run, as when a stream's data holds an object the index names, so it joins the run without extending it unless it ends later.
      let end = first.end;
      let next = index + 1;
      for (let following = objects[next]; following !== undefined; following = objects[++next]) {
        if (following.start >= end && !this.gapIsBlank(end, following.start)) {
          break;
        }
        end = Math.max(end, following.end);
      }
      const runOffset = emitter.offset;
      for (let member = index; member < next; member++) {
        const object = objects[member];
        if (object !== undefined) {
          this.entries.set(object.objectNumber, {
            objectNumber: object.objectNumber,
            type: 1,
            field: runOffset + object.start - first.start,
            generation: object.generation,
          });
        }
      }
      // A source read in pages leaves the run in the source, read again at every read of the output, past its page cache.
      if (source.pages === undefined) {
        for (const view of source.views(first.start, end)) {
          emitter.view(view);
        }
      } else {
        emitter.source({ reader: source.pages.pastCache, start: first.start, end });
      }
      emitter.writer.writeByte(0x0a);
      index = next;
    }
  }

  private mergeContext(number: number, warn: MergeContext['warn']): MergeContext {
    const { input } = this;
    const original = originalValue(input.store, number);
    return {
      original: original?.node,
      bytes: original?.bytes ?? new Uint8Array(),
      fractionDigits: input.fractionDigits,
      warn,
    };
  }

  private rewrittenValue(number: number, { value, stream }: RewrittenObject): PdfObject {
    const parsed = value ?? this.input.store.loadWithoutData(number)?.value;
    if (parsed === undefined) {
      throw new ParseError(`object ${String(number)} is missing from the source`, 0);
    }
    if (parsed.kind === 'stream' && stream !== undefined && parsed.data.byteLength !== stream.dataEnd - stream.dataStart) {
      return { ...parsed, data: this.input.store.source.streamBytes(stream.dataStart, stream.dataEnd, currentMeter()) };
    }
    return parsed;
  }

  private serializeCandidate({ objectNumber, fileSpan, cleanMember }: RewriteCandidate): Uint8Array {
    const { source } = this.input.store;
    if (fileSpan !== undefined) {
      const { start, end } = fileSpan;
      const [view, second] = source.views(start, end);
      return view !== undefined && second === undefined ? view : source.slice(start, end);
    }
    const warnings: Array<SaveWarning> = [];
    const context = this.mergeContext(objectNumber, warning => {
      warnings.push(warning);
    });
    if (cleanMember) {
      return context.bytes;
    }
    const value = this.rewritten.get(objectNumber)?.value ?? context.original?.value;
    if (value === undefined) {
      throw new ParseError(`object ${String(objectNumber)} is missing from the source`, 0);
    }
    const writer = new ByteWriter();
    mergeSerialize(writer, value, context);
    if (warnings.length > 0) {
      this.packingWarnings.set(objectNumber, warnings);
    }
    return writer.toUint8Array();
  }

  private pack(candidates: ReadonlyArray<RewriteCandidate>): PackedObjects<RewriteCandidate> {
    const { size } = this.input;
    return packObjectCandidates(
      candidates,
      {
        firstNumber: size,
        trailer: this.trailer(size),
        serialize: candidate => this.serializeCandidate(candidate),
        exclude: ({ objectNumber, fileSpan }) => {
          // Read the originals in the same order as a preserve rewrite, including objects that stay top-level.
          if (fileSpan === undefined) {
            originalValue(this.input.store, objectNumber);
          }
        },
      },
      candidate => candidate.packable,
      candidate => candidate.lengthNumber,
    );
  }

  private writePacked(streams: ReadonlyArray<PackedObjectStream>): void {
    const { emitter } = this;
    for (const { objectNumber, value } of streams) {
      this.entries.set(objectNumber, { objectNumber, type: 1, field: emitter.offset, generation: 0 });
      emitter.writer.writeAscii(`${String(objectNumber)} 0 obj\n`);
      emitMerged(emitter, value, { original: undefined, bytes: new Uint8Array(), fractionDigits: this.input.fractionDigits, warn: ignore });
      emitter.writer.writeAscii('\nendobj\n');
    }
  }

  private writeRewritten(reread: OperationBudgets | undefined): void {
    const { emitter, input } = this;
    const warn = (warning: SaveWarning): void => {
      this.warn(warning);
    };
    for (const number of [...this.rewritten.keys()].toSorted((left, right) => left - right)) {
      const object = this.rewritten.get(number);
      if (object === undefined) {
        continue;
      }
      if (this.entries.has(number)) {
        for (const warning of this.packingWarnings.get(number) ?? []) {
          this.warn(warning);
        }
        continue;
      }
      this.entries.set(number, { objectNumber: number, type: 1, field: emitter.offset, generation: object.generation });
      emitter.writer.writeAscii(`${String(number)} ${String(object.generation)} obj\n`);
      const read = () => [this.rewrittenValue(number, object), this.mergeContext(number, warn)] as const;
      const [value, context] = reread === undefined ? read() : withBudgets(reread, read);
      const produced = input.produced.get(number);
      if (produced === undefined) {
        emitMerged(emitter, value, context);
        emitter.writer.writeAscii('\nendobj\n');
      } else {
        const length = writeProducedStream(emitter, value, { stream: produced, context, measured: this.producedLengths.get(number) });
        this.producedLengths.set(number, length);
        emitter.writer.writeAscii('\nendobj\n');
        this.entries.set(produced.lengthNumber, { objectNumber: produced.lengthNumber, type: 1, field: emitter.offset, generation: 0 });
        writeLengthObject(emitter, produced, length);
      }
    }
  }

  // ISO 32000-1:2008, 7.5.4: object 0 heads the linked list of free entries and "The last free entry (the tail of the linked list) links back to object number 0".
  private freeEntries(): void {
    const { store, changes } = this.input;
    const free: Array<{ objectNumber: number; generation: number }> = [];
    const candidates = new Set([...store.index.freeEntries(), ...changes.keys(), ...this.dropped]);
    for (const number of [...candidates].toSorted((left, right) => left - right)) {
      if (number === 0) {
        continue;
      }
      if (this.entries.has(number)) {
        continue;
      }
      const change = changes.get(number);
      const entry = store.index.get(number);
      if (change === undefined && entry.type !== FREE && !this.dropped.has(number)) {
        continue;
      }
      let generation = entry.type === FREE ? entry.generation : 0;
      if (change !== undefined || entry.type === IN_FILE) {
        generation = Math.min((change?.generation ?? entry.generation) + 1, 65_535);
      }
      free.push({ objectNumber: number, generation });
    }
    this.entries.set(0, { objectNumber: 0, type: 0, field: free[0]?.objectNumber ?? 0, generation: 65_535 });
    for (const [index, object] of free.entries()) {
      this.entries.set(object.objectNumber, {
        objectNumber: object.objectNumber,
        type: 0,
        field: free[index + 1]?.objectNumber ?? 0,
        generation: object.generation,
      });
    }
  }

  // A reconstruction can adopt a cross-reference stream dictionary as the trailer, whose stream keys are left out like any stream section's.
  private trailerKind(): 'classic' | 'stream' {
    const { structure } = this.input;
    const type = structure.trailer.get(TYPE);
    return structure.lastSectionKind ?? (type?.kind === 'name' && new TextDecoder('latin1').decode(type.bytes) === 'XRef' ? 'stream' : 'classic');
  }

  // ISO 32000-1:2008, 7.5.8.1: "Beginning with PDF 1.5, cross-reference information may be stored in a cross-reference stream"; kept object streams need its type 2 entries (7.5.8).
  // An object read with a generation above the 65,535 a table gives (7.5.4) keeps it in a stream. A source longer than a table entry's ten digits reach (7.5.4) gets a stream too, decided from the input alone so that the header and the section agree; a shorter source whose output still outgrows them is refused by the table writer.
  private writesStream(generate: boolean): boolean {
    const { sections } = this.input.structure;
    return (
      generate ||
      this.keptStreams ||
      this.highGeneration ||
      versionNumber(this.version) >= 15 ||
      sections.some(section => section.kind === 'stream' || section.hybridStream !== undefined) ||
      this.trailerKind() === 'stream' ||
      this.input.store.source.length > MAX_TABLE_OFFSET
    );
  }

  // The trailer: Size, Root, Info and ID first, then the other entries of the source trailer that describe the document rather than a section.
  private trailer(size: number): PdfDictionaryEntries {
    const rest = withTrailerChanges(copiedTrailerEntries(this.input.structure.trailer, this.trailerKind()), this.input.trailerChanges);
    const trailer = parsedDictionaryEntries([[TRAILER_KEYS.size, pdfInteger(size)]]);
    for (const key of [TRAILER_KEYS.root, TRAILER_KEYS.info]) {
      const value = rest.get(key);
      if (value !== undefined) {
        trailer.set(key, value);
      }
    }
    for (const [key, value] of rest.entries()) {
      if (!trailer.has(key)) {
        trailer.set(key, value);
      }
    }
    trailer.delete(TRAILER_KEYS.id);
    return trailer;
  }

  // ISO 32000-1:2008, 14.4: the first identifier stays; the second is derived from the new contents. A source without ID gets none unless the caller supplies one.
  private identifier(trailerWithoutId: Uint8Array): readonly [Uint8Array, Uint8Array] | undefined {
    const { input } = this;
    if (input.fileIdentifier !== 'derive') {
      return input.fileIdentifier;
    }
    const previous = identifiers(input.structure.trailer);
    if (previous === undefined) {
      return undefined;
    }
    const hash = this.emitter.hashed();
    if (hash === undefined) {
      throw new Error('the body of a derived identifier was not hashed');
    }
    return [previous[0], hash.update(trailerWithoutId).digest()];
  }

  private serializeDictionary(dictionary: PdfDictionaryEntries): Uint8Array {
    const writer = new ByteWriter();
    mergeSerialize(
      writer,
      { kind: 'dictionary', entries: dictionary },
      { original: undefined, bytes: new Uint8Array(), fractionDigits: this.input.fractionDigits, warn: ignore },
    );
    return writer.toUint8Array();
  }

  private writeCrossReferenceStream(xrefNumber: number, offset: number, dictionary: PdfDictionaryEntries, generate: boolean): number | SaveWarning {
    const { data, dictionary: fields } = predictedCoveringStream(this.entries, xrefNumber + 1, currentMeter());
    for (const [key, value] of fields) {
      dictionary.set(key, value);
    }
    const header = String(xrefNumber) + ' 0 obj\n';
    const streamStart = '\nstream\n';
    const streamEnd = STREAM_END + '\nendobj';
    // A derived identifier is hexadecimal and has a fixed length, so a placeholder of that length lays out the stream before the identifier is derived.
    const { fileIdentifier, structure } = this.input;
    const previous = fileIdentifier === 'derive' ? identifiers(structure.trailer) : undefined;
    const placeholder = fileIdentifier === 'derive' ? (previous === undefined ? undefined : ([previous[0], new Uint8Array(16)] as const)) : fileIdentifier;
    if (placeholder !== undefined) {
      dictionary.set(TRAILER_KEYS.id, idArray(placeholder));
    }
    dictionary.set(LENGTH, pdfInteger(data.length));
    let bytes = this.serializeDictionary(dictionary);
    if (generate) {
      const footer = new ByteWriter();
      writeFooter(footer, offset);
      const length = offset + header.length + bytes.length + streamStart.length + data.length + streamEnd.length + footer.length;
      const cutoff = Math.floor(length / 3);
      if (xrefNumber > cutoff) {
        return {
          code: 'object-streams-skipped',
          objectNumber: xrefNumber,
          detail: 'object ' + String(xrefNumber) + ' would exceed the reader compatibility cutoff of ' + String(cutoff) + ' for the packed file',
        };
      }
    }
    if (previous !== undefined) {
      dictionary.delete(TRAILER_KEYS.id);
      dictionary.delete(LENGTH);
      const pair = this.identifier(this.serializeDictionary(dictionary));
      if (pair !== undefined) {
        dictionary.set(TRAILER_KEYS.id, idArray(pair));
      }
      dictionary.set(LENGTH, pdfInteger(data.length));
      bytes = this.serializeDictionary(dictionary);
    }
    this.emitter.writer.writeAscii(header);
    this.emitter.writer.writeBytes(bytes);
    this.emitter.writer.writeAscii(streamStart);
    this.emitter.data(data);
    this.emitter.writer.writeAscii(streamEnd);
    return offset;
  }

  // Every object number from 0 to Size - 1 gets an entry, generated as it is written; the entries added for unused numbers are limited, since each costs time to generate and a classic table cannot be compressed.
  private writeCrossReference(generate: boolean): number | SaveWarning {
    const { emitter } = this;
    this.freeEntries();
    // ISO 32000-1:2008, 7.5.8.2, Table 17: Size is one greater than the highest object number kept in the cross-reference data.
    let highest = 1;
    for (const number of this.entries.keys()) {
      highest = Math.max(highest, number + 1);
    }
    const xrefNumber = this.writesStream(generate) ? highest : undefined;
    if (xrefNumber !== undefined) {
      refuseObjectNumber(xrefNumber);
    }
    const size = xrefNumber === undefined ? highest : highest + 1;
    const unused = size - this.entries.size - (xrefNumber === undefined ? 0 : 1);
    const [limit, limitName, section, reason] =
      xrefNumber === undefined
        ? ([this.input.maxTableGapEntries, 'maxTableGapEntries', 'table', 'max-table-gap-entries'] as const)
        : ([this.input.maxGeneratedXrefEntries, 'maxGeneratedXrefEntries', 'stream', 'max-generated-xref-entries'] as const);
    if (unused > limit) {
      throw new ResourceLimitError(
        reason,
        `the cross-reference ${section} would hold ${String(unused)} entries for unused object numbers, more than ${limitName} (${String(limit)})`,
      );
    }
    const { offset } = emitter;
    if (xrefNumber !== undefined) {
      this.entries.set(xrefNumber, { objectNumber: xrefNumber, type: 1, field: offset, generation: 0 });
    }
    // The objects the rewrite read and left out were charged when they were read, so only the numbers the source has no object for are charged here, once for the layout kept, and refused before their rows are generated when the allowance has no room for them.
    let left = 0;
    for (const number of this.input.store.index.inUse()) {
      if (number < size && !this.entries.has(number)) {
        left++;
      }
    }
    const meter = currentMeter();
    const charge = (unused - left) * UNUSED_ROW_CHARGE;
    if (charge > meter.remaining) {
      meter.refuse();
    }
    const trailer = this.trailer(size);
    if (xrefNumber === undefined) {
      writeCoveringTable(emitter.writer, this.entries, size, meter);
      meter.charge(charge);
      const pair = this.identifier(this.serializeDictionary(trailer));
      if (pair !== undefined) {
        trailer.set(TRAILER_KEYS.id, idArray(pair));
      }
      emitter.writer.writeAscii('trailer\n');
      emitter.writer.writeBytes(this.serializeDictionary(trailer));
      return offset;
    }
    // Table 17, Index: "Default value: [0 Size]", the range the stream covers, so it is left out.
    const dictionary = parsedDictionaryEntries([[TYPE, pdfName('XRef')], ...trailer.entries()]);
    const written = this.writeCrossReferenceStream(xrefNumber, offset, dictionary, generate);
    if (typeof written === 'number') {
      meter.charge(charge);
    }
    return written;
  }

  private writeLayout(packed: PackedObjects<RewriteCandidate> | undefined, reread?: OperationBudgets): SaveWarning | undefined {
    const generate = packed !== undefined;
    for (const entry of packed?.entries ?? []) {
      this.entries.set(entry.objectNumber, entry);
    }
    // ISO 32000-1:2008, 7.5.8.1: cross-reference streams are a PDF 1.5 feature, so a rewrite that writes one declares at least that version in the header it writes.
    if (this.writesStream(generate) && versionNumber(this.version) < 15) {
      this.warn({ code: 'version-raised', detail: `the header version is raised from ${this.version} to 1.5 for the cross-reference stream` });
      this.version = '1.5';
    }
    writeHeader(this.emitter.writer, this.version);
    this.writeRuns();
    this.writeRewritten(reread);
    if (packed !== undefined) {
      this.writePacked(packed.streams);
    }
    // Writing the cross-reference section can move the emitter to a new writer, so the footer's writer is read after it.
    const xrefOffset = this.writeCrossReference(generate);
    if (typeof xrefOffset !== 'number') {
      return xrefOffset;
    }
    writeFooter(this.emitter.writer, xrefOffset);
    return undefined;
  }

  write(): SavedPdf {
    if (this.input.structure.linearized) {
      this.dropLinearization();
    }
    this.reportJunk();
    this.collect();
    const { candidates } = this;
    if (candidates === undefined) {
      this.writeLayout(undefined);
    } else {
      const entries = new Map(this.entries);
      const { version } = this;
      const warningCount = this.warnings.length;
      const packed = this.pack(candidates);
      // Packing already charged each rewritten original. Both layouts can reread it from the bounded cache or the source, and every byte a reread asks of the source counts against the save's own allowance (CWE-770).
      const reread = {
        ...operationBudgets({ maxProcessedBytes: Number.POSITIVE_INFINITY, maxImageBytes: this.input.maxImageBytes, stops: this.input.stops }),
        ...currentSourceReads(),
      };
      const skipped = this.writeLayout(packed, reread);
      if (skipped !== undefined) {
        this.entries = entries;
        this.emitter = layoutEmitter(this.input);
        this.version = version;
        this.warnings.length = warningCount;
        this.writeLayout(undefined, reread);
        this.warn(skipped);
      }
    }
    const details = { mode: 'full', warnings: this.warnings } as const;
    const parts = this.emitter.finishParts();
    // A document read from a RandomAccessSource saves as a StreamedSavedPdf even when it keeps no byte in the source, so that its saves share one type.
    if (this.input.store.source.pages === undefined && this.input.produced.size === 0 && parts.every(isUint8Array)) {
      return savedPdf(parts, details);
    }
    return streamedPdf(parts, {
      ...details,
      maxProcessedBytes: this.input.maxProcessedBytes,
      maxImageBytes: this.input.maxImageBytes,
      maxSourceReadBytes: this.input.maxSourceReadBytes,
      stops: this.input.stops,
      owner: this.input.owner,
    });
  }
}

export const fullRewrite = (input: SaveInput, generate: boolean): SavedPdf => new FullRewriter(input, generate).write();
