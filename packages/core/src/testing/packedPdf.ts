import type { PdfDirectObject, PdfObject } from '../object/pdfObject.ts';
import type { PackedObjects } from '../save/objectStreamWriter.ts';
import type { Entry } from '../save/xrefWriter.ts';

import { ByteWriter } from '../bytes/byteWriter.ts';
import { PdfDictionaryEntries } from '../object/pdfDictionaryEntries.ts';
import { pdfInteger, pdfName } from '../object/pdfObject.ts';
import { writeFooter, writeHeader } from '../save/fileFrame.ts';
import { packObjects } from '../save/objectStreamWriter.ts';
import { predictedCoveringStream } from '../save/xrefWriter.ts';
import { serializeObject, writePdfObject } from '../serialize/serializeObject.ts';

/** A file assembled from the packer's output, and what the packer gave. */
export interface PackedPdf {
  readonly bytes: Uint8Array;
  readonly packed: PackedObjects;
  /** Every entry of the cross-reference stream, by object number. */
  readonly entries: ReadonlyMap<number, Entry>;
  /** The cross-reference stream's number, the highest object number in the file. */
  readonly highest: number;
}

export interface PackedPdfOptions {
  /** The file's length in bytes, reached with white space and a comment before startxref; by default the file has none. */
  readonly length?: number;
  /** Assembles a file whose highest object number is above a third of its length, which qpdf reads without the objects above that cutoff. */
  readonly sparse?: 'allow';
}

const OPTIONS = { fractionDigits: 6 } as const;

// The keys the assembler writes for the cross-reference stream itself, which trailer input must not replace.
const LAYOUT_KEYS = new Set(['Type', 'Size', 'Index', 'W', 'Filter', 'DecodeParms', 'Length', 'Prev']);

interface Layout {
  readonly packed: PackedObjects;
  readonly trailer: PdfDictionaryEntries;
  readonly highest: number;
}

// The file with `padding` bytes of white space and comment before startxref, where they move no offset.
const assemble = ({ packed, trailer, highest }: Layout, padding: number): Omit<PackedPdf, 'packed' | 'highest'> => {
  const writer = new ByteWriter();
  writeHeader(writer, '1.7');
  const entries = new Map<number, Entry>([[0, { objectNumber: 0, type: 0, field: 0, generation: 65_535 }]]);
  const write = (objectNumber: number, value: PdfObject): void => {
    entries.set(objectNumber, { objectNumber, type: 1, field: writer.length, generation: 0 });
    writer.writeAscii(`${String(objectNumber)} 0 obj\n`);
    writePdfObject(writer, value, OPTIONS);
    writer.writeAscii('\nendobj\n');
  };
  for (const candidate of packed.topLevel) {
    write(candidate.objectNumber, candidate.value);
  }
  for (const stream of packed.streams) {
    write(stream.objectNumber, stream.value);
  }
  for (const entry of packed.entries) {
    entries.set(entry.objectNumber, entry);
  }
  const xrefOffset = writer.length;
  entries.set(highest, { objectNumber: highest, type: 1, field: xrefOffset, generation: 0 });
  const xref = predictedCoveringStream(entries, highest + 1);
  const dictionary = new PdfDictionaryEntries([
    [pdfName('Type').bytes, pdfName('XRef')],
    [pdfName('Size').bytes, pdfInteger(highest + 1)],
    ...trailer.entries(),
    ...xref.dictionary,
  ]);
  writer.writeAscii(`${String(highest)} 0 obj\n`);
  writePdfObject(writer, { kind: 'stream', dictionary, data: xref.data }, OPTIONS);
  writer.writeAscii('\nendobj');
  if (padding > 0) {
    writer.writeAscii(`\n${padding > 1 ? '%' : ''}${'.'.repeat(Math.max(0, padding - 2))}`);
  }
  writeFooter(writer, xrefOffset);
  return { bytes: writer.toUint8Array(), entries };
};

// The file made `length` bytes long by padding, which fails when it is already longer.
const padded = (layout: Layout, length: number): Omit<PackedPdf, 'packed' | 'highest'> => {
  const padding = length - assemble(layout, 0).bytes.length;
  if (padding < 0) {
    throw new RangeError(`the file is already longer than ${String(length)} bytes`);
  }
  return assemble(layout, padding);
};

/**
 * A PDF 1.7 file of `objects`, numbered as given with generation 0: the objects the packer leaves top-level in ascending number, then its object streams, then a predicted cross-reference stream covering every number, numbered one above the last object stream.
 * `trailer` gives Root and any other trailer entries other than the stream's own layout keys.
 * Throws RangeError for a layout key in `trailer`, for a `length` shorter than the file, and, unless `sparse` allows it, for a file whose highest object number is above a third of its length, which qpdf would misread.
 */
export const packedPdf = (
  objects: ReadonlyMap<number, PdfObject>,
  trailer: ReadonlyArray<readonly [string, PdfDirectObject]>,
  options: PackedPdfOptions = {},
): PackedPdf => {
  const layoutKey = trailer.find(([key]) => LAYOUT_KEYS.has(key));
  if (layoutKey !== undefined) {
    throw new RangeError(`the trailer entry ${layoutKey[0]} would replace the cross-reference stream's own`);
  }
  const trailerEntries = new PdfDictionaryEntries(trailer.map(([key, value]) => [pdfName(key).bytes, value]));
  const candidates = [...objects].map(([objectNumber, value]) => ({ objectNumber, generation: 0, value }));
  const firstNumber = [...objects.keys()].reduce((highest, objectNumber) => Math.max(highest, objectNumber), 0) + 1;
  const packed = packObjects(candidates, { firstNumber, trailer: trailerEntries, serialize: candidate => serializeObject(candidate.value, OPTIONS) });
  const layout = { packed, trailer: trailerEntries, highest: firstNumber + packed.streams.length };
  const file = options.length === undefined ? assemble(layout, 0) : padded(layout, options.length);
  if (options.sparse !== 'allow' && layout.highest > Math.floor(file.bytes.length / 3)) {
    throw new RangeError(`object ${String(layout.highest)} is above a third of the file's ${String(file.bytes.length)} bytes`);
  }
  return { ...file, packed, highest: layout.highest };
};
