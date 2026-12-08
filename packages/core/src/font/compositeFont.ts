import type { PdfDictionaryEntries } from '../object/pdfDictionaryEntries.ts';
import type { PdfDirectObject } from '../object/pdfObject.ts';
import type { CodeRange } from './cmap/parseCMap.ts';
import type { CidFontSubtype, DescendantFont, VerticalMetrics } from './fontModel.ts';
import type { FontSource } from './fontValues.ts';

import { currentMeter } from '../document/operation.ts';
import { pdfName } from '../object/pdfObject.ts';

import { MappingTable } from './cmap/mappingTable.ts';
import { decodedData, dictionaryOf, latin1, nameOf, numberOf, numbersOf } from './fontValues.ts';

const DESCENDANT_FONTS = pdfName('DescendantFonts').bytes;
const SUBTYPE = pdfName('Subtype').bytes;
const WIDTH_ARRAY = pdfName('W').bytes;
const VERTICAL_ARRAY = pdfName('W2').bytes;
const DEFAULT_VERTICAL = pdfName('DW2').bytes;
const DEFAULT_WIDTH = pdfName('DW').bytes;
const CID_TO_GID_MAP = pdfName('CIDToGIDMap').bytes;
const CID_SYSTEM_INFO = pdfName('CIDSystemInfo').bytes;
const REGISTRY = pdfName('Registry').bytes;
const ORDERING = pdfName('Ordering').bytes;

const cidSubtype = (name: string | undefined): CidFontSubtype => (name === 'CIDFontType0' || name === 'CIDFontType2' ? name : 'other');

/** ISO 32000-1:2008, Table 121, DescendantFonts: "A one-element array specifying the CIDFont dictionary that is the descendant of this Type 0 font." */
export const descendantOf = (source: FontSource, font: PdfDictionaryEntries): DescendantFont | undefined => {
  const array = source.objects.deref(font.get(DESCENDANT_FONTS));
  const [item] = array?.kind === 'array' ? array.items : [];
  const dictionary = dictionaryOf(source.objects.deref(item));
  if (dictionary === undefined) {
    return undefined;
  }
  const subtype = nameOf(source.objects.deref(dictionary.get(SUBTYPE)));
  return { subtype: cidSubtype(subtype), dictionary, reference: item?.kind === 'reference' ? item : undefined };
};

/** The registry and ordering of a CIDSystemInfo dictionary (Table 116), as text. */
export const collectionOf = (
  source: FontSource,
  dictionary: PdfDictionaryEntries | undefined,
): { readonly registry: string; readonly ordering: string } | undefined => {
  const info = dictionaryOf(source.objects.deref(dictionary?.get(CID_SYSTEM_INFO)));
  const registry = source.objects.deref(info?.get(REGISTRY));
  const ordering = source.objects.deref(info?.get(ORDERING));
  if (registry?.kind !== 'string' || ordering?.kind !== 'string') {
    return undefined;
  }
  return { registry: latin1(registry.bytes), ordering: latin1(ordering.bytes) };
};

/** CID metrics of the W or W2 form, looked up as ranges of 2-byte codes whose value is the CID. */
export type CidMetric<T> = CodeRange & { readonly metric: T };

/** How a W or W2 array is read: `size` numbers per metric, made into a value by `make`, each entry built charged `entryBytes`. */
export interface MetricFormat<T> {
  readonly size: number;
  readonly make: (numbers: ReadonlyArray<number>) => T;
  readonly entryBytes: number;
}

// About the bytes one built entry of W holds, and one of W2, while the lookup table is built: the entry with its numbers, its slot in the list of entries, and its place in the table. On Node 26, measured by slope over tables of 16,385 to 65,536 entries with integer and real metrics, a single held about 100 to 176 bytes in W and 176 to 256 in W2, and a range less, so between about 0.5 and 1.4 bytes are held for each byte charged.
/** The processed bytes a built entry of W is charged, about what it holds (see `cidMetrics`). */
export const W_ENTRY_BYTES: number = 144;
/** The processed bytes a built entry of W2 is charged. */
export const W2_ENTRY_BYTES: number = 192;

// ISO 32000-1:2008, Annex C, Table C.1: 65,535 is the "Maximum value of a CID (character identifier)".
const MAX_CID = 65_535;

// The numbers of a `c [ … ]` group's array, read item by item up to the first item that is not a number and to the last metric whose CID is no more than MAX_CID, without the numbers left over after its last complete metric.
const groupNumbers = (source: FontSource, items: ReadonlyArray<PdfDirectObject>, first: number, size: number): Array<number> => {
  const most = first > MAX_CID ? 0 : (MAX_CID - first + 1) * size;
  const numbers: Array<number> = [];
  for (const item of items) {
    const number = numbers.length < most ? numberOf(source.objects.deref(item)) : undefined;
    if (number === undefined) {
      break;
    }
    numbers.push(number);
  }
  numbers.length -= numbers.length % size;
  return numbers;
};

/**
 * Reads the groups of a W or W2 array (ISO 32000-1:2008, 9.7.4.3): `c [m1 m2 …]`, consecutive CIDs from c each taking `size` numbers, or `cfirst clast m`, one metric of `size` numbers for a range.
 * The clause says nothing of malformed groups, which are read as follows. CIDs are checked by their numeric value, so a real such as `2.0` is read as the CID 2, although for the first W format the clause says c "shall be an integer" and 7.3.3 makes `2.0` a real object.
 * In a `c [ … ]` group, a value that is not a number ends that group: the metrics before it are kept, the rest of its array is dropped, and reading goes on with the next group. Numbers left over after the last complete metric of such an array are dropped, and so are the metrics of CIDs past 65,535, the largest CID of Annex C, Table C.1, so a group starting past it gives none and reading goes on with the next group. A `cfirst clast m` group is one entry whatever CIDs it spans, and is kept as it is.
 * The whole reading ends, keeping the groups before it, at a starting CID that is not a number whose value is a non-negative integer, and at a `cfirst clast m` group whose clast is not a number whose value is an integer no less than cfirst, or which is not followed by `size` numbers.
 * Each group's entries are charged to the operation, `entryBytes` each, before they are built, duplicates included.
 */
export const cidMetrics = <T>(
  source: FontSource,
  value: PdfDirectObject | undefined,
  { size, make, entryBytes }: MetricFormat<T>,
): MappingTable<CidMetric<T>> => {
  const meter = currentMeter();
  const array = source.objects.deref(value);
  const items = array?.kind === 'array' ? array.items.map(item => source.objects.deref(item)) : [];
  const metrics: Array<CidMetric<T>> = [];
  let index = 0;
  while (index < items.length) {
    const first = numberOf(items[index]);
    const next = items[index + 1];
    if (first === undefined || !Number.isInteger(first) || first < 0) {
      break;
    }
    if (next?.kind === 'array') {
      const numbers = groupNumbers(source, next.items, first, size);
      meter.charge((numbers.length / size) * entryBytes);
      for (let group = 0; group < numbers.length; group += size) {
        const cid = first + group / size;
        metrics.push({ length: 2, low: cid, high: cid, metric: make(numbers.slice(group, group + size)) });
      }
      index += 2;
      continue;
    }
    const last = numberOf(next);
    const numbers = items.slice(index + 2, index + 2 + size).map(item => numberOf(item));
    if (last === undefined || !Number.isInteger(last) || last < first || numbers.length < size || numbers.includes(undefined)) {
      break;
    }
    meter.charge(entryBytes);
    metrics.push({ length: 2, low: first, high: last, metric: make(numbers.map(number => number ?? 0)) });
    index += 2 + size;
  }
  return new MappingTable(metrics);
};

/** A CIDFont's widths, and the number of ranges kept from W. */
export interface CidWidths {
  readonly width: (cid: number) => number;
  readonly entries: number;
}

/** A CIDFont's width for a CID in glyph space: from W, else DW, whose "Default value: 1000" (Table 117). */
export const cidWidths = (source: FontSource, descendant: PdfDictionaryEntries): CidWidths => {
  const table = cidMetrics(source, descendant.get(WIDTH_ARRAY), { size: 1, make: ([width = 0]) => width, entryBytes: W_ENTRY_BYTES });
  const fallback = numberOf(source.objects.deref(descendant.get(DEFAULT_WIDTH))) ?? 1000;
  return { width: cid => table.find({ value: cid, length: 2 })?.metric ?? fallback, entries: table.size };
};

/** A CIDFontType2 font's glyph indexes, and the decoded bytes of the stream they are read from. */
export interface CidToGid {
  readonly gid: (cid: number) => number;
  readonly bytes: number;
}

/**
 * A CIDFontType2 font's glyph index for a CID (Table 117, CIDToGIDMap): the identity when the entry is absent or the name Identity; from a stream, "the glyph index for a particular CID value c shall be a 2-byte value stored in bytes 2 × c and 2 × c + 1, where the first byte shall be the high-order byte".
 * A CID past the end of the stream selects glyph 0. A map that cannot be read is returned as the reason.
 */
export const cidToGid = (source: FontSource, descendant: PdfDictionaryEntries): CidToGid | string => {
  const value = source.objects.deref(descendant.get(CID_TO_GID_MAP));
  if (value === undefined || nameOf(value) === 'Identity') {
    return { gid: cid => cid, bytes: 0 };
  }
  if (value.kind !== 'stream') {
    return 'the CIDToGIDMap entry is not the name Identity or a stream';
  }
  const data = decodedData(source, value);
  if (typeof data === 'string') {
    return `the CIDToGIDMap stream cannot be decoded: ${data}`;
  }
  return { gid: cid => (data[2 * cid] ?? 0) * 256 + (data[2 * cid + 1] ?? 0), bytes: data.byteLength };
};

/** A CIDFont's writing mode 1 metrics, and the number of ranges kept from W2. */
export interface CidVertical {
  readonly vertical: (cid: number, w0: number) => VerticalMetrics;
  readonly entries: number;
}

/**
 * A CIDFont's writing mode 1 metrics for a CID with horizontal width `w0`, in glyph space (ISO 32000-1:2008, 9.7.4.3): from W2, whose groups are "the vertical component of the vertical displacement vector w1 … followed by the horizontal and vertical components for the position vector v", else from DW2, "Default value: [ 880 −1000 ]" (Table 117), whose position vector's horizontal component "shall be half the glyph width".
 */
export const cidVertical = (source: FontSource, descendant: PdfDictionaryEntries): CidVertical => {
  const table = cidMetrics(source, descendant.get(VERTICAL_ARRAY), {
    size: 3,
    make: ([w1 = 0, vx = 0, vy = 0]): VerticalMetrics => ({ w1, vx, vy }),
    entryBytes: W2_ENTRY_BYTES,
  });
  const defaults = numbersOf(source, descendant.get(DEFAULT_VERTICAL));
  const [vy, w1] = defaults?.length === 2 ? defaults : [880, -1000];
  return { vertical: (cid, w0) => table.find({ value: cid, length: 2 })?.metric ?? { w1: w1 ?? -1000, vx: w0 / 2, vy: vy ?? 880 }, entries: table.size };
};
