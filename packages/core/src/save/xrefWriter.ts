import type { ByteWriter } from '../bytes/byteWriter.ts';
import type { WorkMeter } from '../error/workBudget.ts';
import type { PdfDirectObject } from '../object/pdfObject.ts';

import { allocate } from '../error/allocation.ts';
import { InvalidArgumentError } from '../error/invalidArgumentError.ts';
import { ZlibDeflater } from '../flate/deflate.ts';
import { parsedDictionaryEntries } from '../object/pdfDictionaryEntries.ts';
import { pdfArray, pdfInteger, pdfName, pdfString } from '../object/pdfObject.ts';
import { MAX_OBJECT_NUMBER } from '../xref/xrefSection.ts';

/** A cross-reference entry to write: type 0 free (next free number, generation), 1 in use (offset, generation), 2 compressed (object stream number, index). */
export interface Entry {
  readonly objectNumber: number;
  readonly type: 0 | 1 | 2;
  readonly field: number;
  readonly generation: number;
}

const pad = (value: number, width: number): string => String(value).padStart(width, '0');

/** The largest offset a cross-reference table entry holds in its ten digits (ISO 32000-1:2008, 7.5.4). */
export const MAX_TABLE_OFFSET = 9_999_999_999;

/** The largest generation a cross-reference table entry gives (ISO 32000-1:2008, 7.5.4: "The maximum generation number is 65,535"). */
export const MAX_TABLE_GENERATION = 65_535;

/** Refuses a save that would number an object above the largest object number a reference holds, which pdfwright itself would not read back. */
export const refuseObjectNumber = (objectNumber: number): void => {
  if (objectNumber > MAX_OBJECT_NUMBER) {
    throw new InvalidArgumentError(
      `the save would write object ${String(objectNumber)}, above ${String(MAX_OBJECT_NUMBER)}, the largest object number a reference holds`,
      'object-number-limit',
    );
  }
};

// ISO 32000-1:2008, 7.5.4: "nnnnnnnnnn ggggg n eol", each entry exactly 20 bytes; the end-of-line here is SP LF.
const tableLine = (entry: Omit<Entry, 'objectNumber'>): string => {
  if (entry.field > MAX_TABLE_OFFSET) {
    throw new InvalidArgumentError(
      `the save would write a cross-reference table entry for offset ${String(entry.field)}, above ${String(MAX_TABLE_OFFSET)}, the largest its ten digits hold`,
      'table-offset-limit',
    );
  }
  if (entry.generation > MAX_TABLE_GENERATION) {
    throw new InvalidArgumentError(
      `the save would write a cross-reference table entry for generation ${String(entry.generation)}, above ${String(MAX_TABLE_GENERATION)}, the largest a table gives; a full rewrite writes a cross-reference stream instead`,
      'table-generation-limit',
    );
  }
  return `${pad(entry.field, 10)} ${pad(entry.generation, 5)} ${entry.type === 1 ? 'n' : 'f'} \n`;
};

// 7.5.4: "the table may contain other free entries that link back to object number 0 and have a generation number of 65,535, even though these entries are not in the linked list itself."
const UNUSED = { type: 0, field: 0, generation: 65_535 } as const;
const UNUSED_LINE = tableLine(UNUSED);

export const writeTable = (writer: ByteWriter, entries: ReadonlyArray<Entry>): void => {
  writer.writeAscii('xref\n');
  // "Following this line shall be one or more cross-reference subsections"; an update that changes no object has one without entries.
  if (entries.length === 0) {
    writer.writeAscii('0 0\n');
  }
  for (let index = 0; index < entries.length;) {
    let end = index;
    while (end + 1 < entries.length && entries[end + 1]?.objectNumber === (entries[end]?.objectNumber ?? 0) + 1) {
      end++;
    }
    writer.writeAscii(`${String(entries[index]?.objectNumber ?? 0)} ${String(end - index + 1)}\n`);
    for (let run = index; run <= end; run++) {
      const entry = entries[run];
      if (entry !== undefined) {
        writer.writeAscii(tableLine(entry));
      }
    }
    index = end + 1;
  }
};

// Rows are generated and compressed this many bytes at a time, so a table of millions of numbers never exists uncompressed.
const PIECE_BYTES = 64 * 1024;

/** What generates rows asks whether to stop after each piece of them, since their number does not grow with the file. */
type RowMeter = Pick<WorkMeter, 'poll'>;

/** What a save charges for each row of an object number no object of the source and no change has, in a table or a stream: measured on Node 26 at 100 to 240 ns a row, against 5 ns for each byte an inflated stream is charged. */
export const UNUSED_ROW_CHARGE = 32;

/**
 * Writes a table of one subsection holding an entry for every object number from 0 to size - 1, where a number without an entry gets an unused free entry as it is written.
 * ISO 32000-1:2008, 7.5.4: the table "shall contain one entry for each object number from 0 to the maximum object number defined in the file, even if one or more of the object numbers in this range do not actually occur in the file."
 */
export const writeCoveringTable = (writer: ByteWriter, entries: ReadonlyMap<number, Entry>, size: number, meter?: RowMeter): void => {
  writer.writeAscii(`xref\n0 ${String(size)}\n`);
  const piece = Math.ceil(PIECE_BYTES / UNUSED_LINE.length);
  for (let objectNumber = 0; objectNumber < size; objectNumber++) {
    const entry = entries.get(objectNumber);
    writer.writeAscii(entry === undefined ? UNUSED_LINE : tableLine(entry));
    if ((objectNumber + 1) % piece === 0) {
      meter?.poll();
    }
  }
};

export const idArray = ([first, second]: readonly [Uint8Array, Uint8Array]): PdfDirectObject => pdfArray([pdfString(first, 'hex'), pdfString(second, 'hex')]);

export const byteWidth = (value: number): number => {
  let width = 1;
  while (value >= 2 ** (8 * width)) {
    width++;
  }
  return width;
};

/** The field widths a cross-reference stream needs for these entries: the second field and the third. */
export const fieldWidths = (entries: ReadonlyArray<Entry>): readonly [number, number] => {
  let field = 0;
  let generation = 0;
  for (const entry of entries) {
    field = Math.max(field, entry.field);
    generation = Math.max(generation, entry.generation);
  }
  return [byteWidth(field), byteWidth(generation)];
};

// ISO 32000-1:2008, 7.5.8.3, Table 18: type 0 entries hold the next free object number and a generation, type 1 entries an offset and a generation, high-order byte first.
class RowWriter {
  readonly data: Uint8Array;
  position = 0;
  private readonly widths: readonly [number, number];

  constructor(data: Uint8Array, widths: readonly [number, number]) {
    this.data = data;
    this.widths = widths;
  }

  put(entry: Omit<Entry, 'objectNumber'>): void {
    const { data, widths } = this;
    data[this.position++] = entry.type;
    for (let index = widths[0] - 1; index >= 0; index--) {
      data[this.position++] = Math.floor(entry.field / 2 ** (8 * index)) % 256;
    }
    for (let index = widths[1] - 1; index >= 0; index--) {
      data[this.position++] = Math.floor(entry.generation / 2 ** (8 * index)) % 256;
    }
  }
}

export const streamData = (entries: ReadonlyArray<Entry>, widths: readonly [number, number]): Uint8Array => {
  const rows = new RowWriter(allocate(Uint8Array, entries.length * (1 + widths[0] + widths[1]), 'the cross-reference stream rows'), widths);
  for (const entry of entries) {
    rows.put(entry);
  }
  return rows.data;
};

/** The entries of a cross-reference stream dictionary that describe its data, and the data. */
export interface PredictedXrefStream {
  /** W, Filter and DecodeParms, in that order. */
  readonly dictionary: ReadonlyArray<readonly [Uint8Array, PdfDirectObject]>;
  readonly data: Uint8Array;
}

// ISO 32000-1:2008, 7.4.4.4, Table 8: Predictor 12 is PNG prediction with the Up algorithm, whose tag byte is 2, on every row.
const PNG_UP = 2;

/**
 * A cross-reference stream holding an entry for every object number from 0 to size - 1, where a number without an entry gets an unused free entry, with its rows PNG Up predicted before Flate compression.
 * The type field is one byte, the second field as wide as the largest second field needs, and the third at least two bytes to hold the unused entry's generation of 65,535.
 */
export const predictedCoveringStream = (entries: ReadonlyMap<number, Entry>, size: number, meter?: RowMeter): PredictedXrefStream => {
  // An entry at or above size gets no row, so it does not widen the fields either.
  const widths = fieldWidths([...[...entries.values()].filter(entry => entry.objectNumber < size), { objectNumber: 0, ...UNUSED }]);
  const rowBytes = 1 + widths[0] + widths[1];
  // 7.4.4.4: "The postprediction data for each PNG-predicted row shall begin with an explicit algorithm tag"; the row above the first is all zeros.
  const tagged = rowBytes + 1;
  const rows = new RowWriter(new Uint8Array(Math.floor(PIECE_BYTES / tagged) * tagged), widths);
  const previous = new Uint8Array(rowBytes);
  const deflater = new ZlibDeflater();
  for (let objectNumber = 0; objectNumber < size; objectNumber++) {
    rows.data[rows.position++] = PNG_UP;
    const start = rows.position;
    rows.put(entries.get(objectNumber) ?? UNUSED);
    for (let index = 0; index < rowBytes; index++) {
      const byte = rows.data[start + index] ?? 0;
      rows.data[start + index] = (byte - (previous[index] ?? 0)) & 0xff;
      previous[index] = byte;
    }
    if (rows.position === rows.data.length) {
      deflater.write(rows.data);
      rows.position = 0;
      meter?.poll();
    }
  }
  deflater.write(rows.data.subarray(0, rows.position));
  // 7.5.8.2, Table 17: W gives the field widths in bytes. Table 8: Columns is the number of bytes in a row while Colors and BitsPerComponent keep their defaults of 1 and 8.
  const decodeParms = parsedDictionaryEntries([
    [pdfName('Predictor').bytes, pdfInteger(12)],
    [pdfName('Columns').bytes, pdfInteger(rowBytes)],
  ]);
  return {
    dictionary: [
      [pdfName('W').bytes, pdfArray([pdfInteger(1), pdfInteger(widths[0]), pdfInteger(widths[1])])],
      [pdfName('Filter').bytes, pdfName('FlateDecode')],
      [pdfName('DecodeParms').bytes, { kind: 'dictionary', entries: decodeParms }],
    ],
    data: deflater.finish(),
  };
};

export const indexRuns = (entries: ReadonlyArray<Entry>): PdfDirectObject => {
  const pairs: Array<number> = [];
  for (const entry of entries) {
    const last = pairs.length - 2;
    if (last >= 0 && (pairs[last] ?? 0) + (pairs[last + 1] ?? 0) === entry.objectNumber) {
      pairs[last + 1] = (pairs[last + 1] ?? 0) + 1;
    } else {
      pairs.push(entry.objectNumber, 1);
    }
  }
  return pdfArray(pairs.map(value => pdfInteger(value)));
};
