import type { PdfObject } from '../object/pdfObject.ts';
import type { ObjectStreamMode } from '../save/objectStreamWriter.ts';
import type { Entry } from '../save/xrefWriter.ts';
import type { BufferedSavedPdf } from './savedPdf.ts';

import { InvalidArgumentError } from '../error/invalidArgumentError.ts';
import { PdfDictionaryEntries } from '../object/pdfDictionaryEntries.ts';
import { pdfInteger, pdfName } from '../object/pdfObject.ts';
import { PdfEmitter } from '../save/emitter.ts';
import { writeFooter, writeHeader } from '../save/fileFrame.ts';
import { refuseObjectNumber } from '../save/incrementalSave.ts';
import { packObjects } from '../save/objectStreamWriter.ts';
import { idArray, predictedCoveringStream } from '../save/xrefWriter.ts';
import { STREAM_END, serializeNamed, serializeObject, writePdfObject, writeStreamHead } from '../serialize/serializeObject.ts';

import { fileIdentifier } from './fileIdentifier.ts';
import { savedPdf } from './savedPdf.ts';

export interface IndirectObject {
  readonly objectNumber: number;
  readonly generation: number;
  readonly value: PdfObject;
}

/** The PDF versions a new document can declare, from the first with object streams and optional content (ISO 32000-1:2008, 7.5.7 and 8.11) to the one ISO 32000-1 defines. */
export type PdfVersion = '1.5' | '1.6' | '1.7';

export interface WriteOptions {
  /** The version the header declares, 1.7 by default. */
  readonly version?: PdfVersion | undefined;
  readonly fractionDigits: number;
  readonly fileIdentifier?: [Uint8Array, Uint8Array] | undefined;
  readonly objectStreams?: ObjectStreamMode;
}

const xrefEntry = (offset: number, generation: number, use: 'n' | 'f'): string =>
  `${String(offset).padStart(10, '0')} ${String(generation).padStart(5, '0')} ${use} \n`;

const startFile = (version: PdfVersion = '1.7'): PdfEmitter => {
  const emitter = new PdfEmitter();
  // ISO 32000-1:2008, 7.5.2 and 7.5.7: object streams need PDF 1.5, the earliest version offered, and caller-supplied objects and copied resources can use later features, so 1.7 is the default.
  writeHeader(emitter.writer, version);
  emitter.flush();
  return emitter;
};

// Each object is a chunk of its own, and long stream data a view of its own.
const writeObject = (emitter: PdfEmitter, { objectNumber, generation, value }: IndirectObject, options: WriteOptions): void => {
  emitter.writer.writeAscii(`${String(objectNumber)} ${String(generation)} obj\n`);
  const subject = `object ${String(objectNumber)} ${String(generation)}`;
  if (value.kind === 'stream') {
    writeStreamHead(emitter.writer, value, options, subject);
    emitter.data(value.data);
    emitter.writer.writeAscii(STREAM_END);
  } else {
    writePdfObject(emitter.writer, value, options, subject);
  }
  emitter.writer.writeAscii('\nendobj\n');
  emitter.flush();
};

const withIdentifiers = (emitter: PdfEmitter, trailer: PdfDictionaryEntries, size: number, options: WriteOptions): PdfDictionaryEntries => {
  const entries = new PdfDictionaryEntries(trailer.entries());
  entries.set(pdfName('Size').bytes, pdfInteger(size));
  entries.delete(pdfName('ID').bytes);
  const identifiers = options.fileIdentifier ?? fileIdentifier(emitter.finish(), serializeObject({ kind: 'dictionary', entries }, options));
  entries.set(pdfName('ID').bytes, idArray(identifiers));
  return entries;
};

const writeClassic = (ordered: ReadonlyArray<IndirectObject>, trailer: PdfDictionaryEntries, options: WriteOptions): BufferedSavedPdf => {
  const emitter = startFile(options.version);
  const offsets: Array<number> = [];
  for (const object of ordered) {
    offsets.push(emitter.offset);
    writeObject(emitter, object, options);
  }
  const entries = withIdentifiers(emitter, trailer, ordered.length + 1, options);
  const xrefOffset = emitter.offset;
  const { writer } = emitter;
  // ISO 32000-1:2008, 7.5.4 requires one subsection beginning at object 0 for an initial xref section and exactly 20 bytes per entry.
  writer.writeAscii(`xref\n0 ${String(ordered.length + 1)}\n`);
  writer.writeAscii(xrefEntry(0, 65_535, 'f'));
  for (let index = 0; index < ordered.length; index++) {
    writer.writeAscii(xrefEntry(offsets[index] ?? 0, ordered[index]?.generation ?? 0, 'n'));
  }
  writer.writeAscii('trailer\n');
  writePdfObject(writer, { kind: 'dictionary', entries }, options);
  writeFooter(writer, xrefOffset);
  return savedPdf(emitter.finish());
};

const writePacked = (
  ordered: ReadonlyArray<IndirectObject>,
  trailer: PdfDictionaryEntries,
  options: WriteOptions,
  firstNumber: number,
): BufferedSavedPdf | undefined => {
  const packed = packObjects(ordered, {
    firstNumber,
    trailer,
    serialize: candidate => serializeNamed(candidate.value, options, `object ${String(candidate.objectNumber)} 0`),
  });
  const xrefNumber = firstNumber + packed.streams.length;
  refuseObjectNumber(xrefNumber);

  const emitter = startFile(options.version);
  const entries = new Map<number, Entry>([[0, { objectNumber: 0, type: 0, field: 0, generation: 65_535 }]]);
  for (const entry of packed.entries) {
    entries.set(entry.objectNumber, entry);
  }
  for (const object of packed.topLevel) {
    entries.set(object.objectNumber, { objectNumber: object.objectNumber, type: 1, field: emitter.offset, generation: object.generation });
    writeObject(emitter, object, options);
  }
  for (const { objectNumber, value } of packed.streams) {
    entries.set(objectNumber, { objectNumber, type: 1, field: emitter.offset, generation: 0 });
    writeObject(emitter, { objectNumber, generation: 0, value }, options);
  }

  // ISO 32000-1:2008, 7.5.8: the stream contains the trailer entries and a row for itself.
  const xrefOffset = emitter.offset;
  entries.set(xrefNumber, { objectNumber: xrefNumber, type: 1, field: xrefOffset, generation: 0 });
  const xref = predictedCoveringStream(entries, xrefNumber + 1);
  const dictionary = new PdfDictionaryEntries([
    [pdfName('Type').bytes, pdfName('XRef')],
    ...withIdentifiers(emitter, trailer, xrefNumber + 1, options).entries(),
    ...xref.dictionary,
  ]);
  writeObject(emitter, { objectNumber: xrefNumber, generation: 0, value: { kind: 'stream', dictionary, data: xref.data } }, options);
  writeFooter(emitter.writer, xrefOffset);

  // Some readers ignore object numbers above one third of the final file length, including the cross-reference stream's own number.
  return xrefNumber <= Math.floor(emitter.offset / 3) ? savedPdf(emitter.finish()) : undefined;
};

/** Writes a new PDF. Generated stream numbers start at `firstGeneratedObjectNumber`, above the original objects. */
export const writeDocument = (
  objects: ReadonlyArray<IndirectObject>,
  trailer: PdfDictionaryEntries,
  options: WriteOptions,
  firstGeneratedObjectNumber: number = objects.length + 1,
): BufferedSavedPdf => {
  const ordered = objects.toSorted((left, right) => left.objectNumber - right.objectNumber);
  for (let index = 0; index < ordered.length; index++) {
    const object = ordered[index];
    if (object?.objectNumber !== index + 1 || !Number.isInteger(object.generation) || object.generation < 0 || object.generation > 65_535) {
      throw new InvalidArgumentError('indirect objects must have contiguous positive numbers and valid generations');
    }
  }
  const packed = options.objectStreams === 'generate' ? writePacked(ordered, trailer, options, firstGeneratedObjectNumber) : undefined;
  return packed ?? writeClassic(ordered, trailer, options);
};
