import type { PdfDirectObject, PdfObject } from '../object/pdfObject.ts';
import type { PackedObjects } from '../save/objectStreamWriter.ts';
import type { Entry } from '../save/xrefWriter.ts';

import { ByteWriter } from '../bytes/byteWriter.ts';
import { PdfDictionaryEntries } from '../object/pdfDictionaryEntries.ts';
import { pdfInteger, pdfName } from '../object/pdfObject.ts';
import { packObjects } from '../save/objectStreamWriter.ts';
import { predictedCoveringStream } from '../save/xrefWriter.ts';
import { serializeObject, writePdfObject } from '../serialize/serializeObject.ts';

/** A file assembled from the packer's output, and what the packer gave. */
export interface PackedPdf {
  readonly bytes: Uint8Array;
  readonly packed: PackedObjects;
  /** Every entry of the cross-reference stream, by object number. */
  readonly entries: ReadonlyMap<number, Entry>;
}

const OPTIONS = { fractionDigits: 6 } as const;

/**
 * A PDF 1.7 file of `objects`, numbered as given with generation 0: the objects the packer leaves top-level in ascending number, then its object streams, then a predicted cross-reference stream covering every number, numbered one above the last object stream.
 * `trailer` gives Root and any other trailer entries.
 */
export const packedPdf = (objects: ReadonlyMap<number, PdfObject>, trailer: ReadonlyArray<readonly [string, PdfDirectObject]>): PackedPdf => {
  const trailerEntries = new PdfDictionaryEntries(trailer.map(([key, value]) => [pdfName(key).bytes, value]));
  const candidates = [...objects].map(([objectNumber, value]) => ({ objectNumber, generation: 0, value }));
  const firstNumber = [...objects.keys()].reduce((highest, objectNumber) => Math.max(highest, objectNumber), 0) + 1;
  const packed = packObjects(candidates, { firstNumber, trailer: trailerEntries, serialize: candidate => serializeObject(candidate.value, OPTIONS) });
  const writer = new ByteWriter();
  writer.writeAscii('%PDF-1.7\n%');
  writer.writeBytes(Uint8Array.of(0xe2, 0xe3, 0xcf, 0xd3));
  writer.writeByte(0x0a);
  const entries = new Map<number, Entry>([[0, { objectNumber: 0, type: 0, field: 0, generation: 65_535 }]]);
  const write = (objectNumber: number, value: PdfObject): void => {
    entries.set(objectNumber, { objectNumber, type: 1, field: writer.length, generation: 0 });
    writer.writeAscii(`${String(objectNumber)} 0 obj\n`);
    writePdfObject(writer, value, OPTIONS);
    writer.writeAscii('\nendobj\n');
  };
  for (const candidate of packed.topLevel.toSorted((left, right) => left.objectNumber - right.objectNumber)) {
    write(candidate.objectNumber, candidate.value);
  }
  for (const stream of packed.streams) {
    write(stream.objectNumber, stream.value);
  }
  for (const entry of packed.entries) {
    entries.set(entry.objectNumber, entry);
  }
  const xrefNumber = firstNumber + packed.streams.length;
  const xrefOffset = writer.length;
  entries.set(xrefNumber, { objectNumber: xrefNumber, type: 1, field: xrefOffset, generation: 0 });
  const xref = predictedCoveringStream(entries, xrefNumber + 1);
  const dictionary = new PdfDictionaryEntries([
    [pdfName('Type').bytes, pdfName('XRef')],
    [pdfName('Size').bytes, pdfInteger(xrefNumber + 1)],
    ...trailerEntries.entries(),
    ...xref.dictionary,
  ]);
  writer.writeAscii(`${String(xrefNumber)} 0 obj\n`);
  writePdfObject(writer, { kind: 'stream', dictionary, data: xref.data }, OPTIONS);
  writer.writeAscii(`\nendobj\nstartxref\n${String(xrefOffset)}\n%%EOF\n`);
  return { bytes: writer.toUint8Array(), packed, entries };
};
