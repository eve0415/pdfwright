import type { HeldCount } from '../error/heldCount.ts';
import type { PdfDictionaryEntries } from '../object/pdfDictionaryEntries.ts';
import type { PdfDirectObject, PdfObject } from '../object/pdfObject.ts';
import type { CidFontSubtype, DescendantFont, VerticalMetrics } from './fontModel.ts';
import type { FontSource } from './fontValues.ts';

import { TakenCount } from '../error/heldCount.ts';
import { decodedData } from '../filter/readStream.ts';
import { dictionaryOf, latin1, nameOf, numberOf, numbersOf, presentValue } from '../object/objectValues.ts';
import { pdfName } from '../object/pdfObject.ts';
import { currentMeter } from '../operation/operation.ts';

import { MappingTable } from './cmap/mappingTable.ts';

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

/** How a W or W2 array is read: `size` numbers per metric, made into a value by `make`, each entry built charged `entryBytes`. */
export interface MetricFormat<T> {
  readonly size: number;
  readonly make: (numbers: ReadonlyArray<number>) => T;
  readonly entryBytes: number;
}

// The bytes one entry of W, and one of W2, is charged before it is built, more than it holds: the entry's numbers and their columns while the table is built, then its bounds and metric. On Node 26, over tables of 32,769 entries with integer and real metrics, a built W entry held about 12 bytes and a W2 entry 60 to 115, between about 0.08 and 0.6 bytes for each byte charged.
// The same figures are what a W or W2 lookup is counted as holding for each entry, through the `held` cidMetrics is given.
const W_ENTRY_BYTES = 144;
const W2_ENTRY_BYTES = 192;

/** The bytes a W or W2 lookup holds beside its entries, counted through the `held` cidMetrics is given: the closure, its MappingTable and the headers of the table's typed arrays, the metrics array, and the entry of the font cache's map that keeps the lookup. On Node 26 a lookup of one entry held about 772 bytes in W and 868 in W2 with such an entry, and of 4,096 entries about 12 bytes an entry in W and 108 in W2 beside them. */
export const METRIC_LOOKUP_BYTES = 1024;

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

// The metric of a CID, from a table and the metrics of its positions; made apart from the reading of W, so that the closure keeps nothing that reading builds.
const metricLookup =
  <T>(table: MappingTable, metrics: ReadonlyArray<T>) =>
  (cid: number): T | undefined => {
    const position = table.find({ value: cid, length: 2 });
    return position < 0 ? undefined : metrics[position];
  };

/**
 * Reads the groups of a W or W2 array (ISO 32000-1:2008, 9.7.4.3): `c [m1 m2 …]`, consecutive CIDs from c each taking `size` numbers, or `cfirst clast m`, one metric of `size` numbers for a range.
 * The clause says nothing of malformed groups, which are read as follows. CIDs are checked by their numeric value, so a real such as `2.0` is read as the CID 2, although for the first W format the clause says c "shall be an integer" and 7.3.3 makes `2.0` a real object.
 * In a `c [ … ]` group, a value that is not a number ends that group: the metrics before it are kept, the rest of its array is dropped, and reading goes on with the next group. Numbers left over after the last complete metric of such an array are dropped, and so are the metrics of CIDs past 65,535, the largest CID of Annex C, Table C.1, so a group starting past it gives none and reading goes on with the next group. A `cfirst clast m` group is one entry whatever CIDs it spans, and is kept as it is.
 * The whole reading ends, keeping the groups before it, at a starting CID that is not a number whose value is a non-negative integer, and at a `cfirst clast m` group whose clast is not a number whose value is an integer no less than cfirst, or which is not followed by `size` numbers.
 * Each group's entries are charged to the operation, `entryBytes` each, before they are built, duplicates included, and a `c [ … ]` group that gives none is charged as one. An item is dereferenced only when the reading reaches it, so that what a font reads of an array any number of fonts can name is bounded by what it is charged.
 * `held`, where given, takes METRIC_LOOKUP_BYTES before the reading starts and `entryBytes` for each entry of a group before the group is built, as it is charged: at least what the lookup holds, since `entryBytes` is more than an entry holds while the table is built and after.
 */
export const cidMetrics = <T>(
  source: FontSource,
  value: PdfDirectObject | undefined,
  { size, make, entryBytes }: MetricFormat<T>,
  held?: HeldCount,
): ((cid: number) => T | undefined) => {
  const meter = currentMeter();
  held?.reserve(METRIC_LOOKUP_BYTES);
  const array = source.objects.deref(value);
  const items = array?.kind === 'array' ? array.items : [];
  const item = (index: number): PdfObject | undefined => source.objects.deref(items[index]);
  // The entries as ranges of 2-byte codes whose value is the CID, for MappingTable, and the metric of each.
  const lengths: Array<number> = [];
  const lows: Array<number> = [];
  const highs: Array<number> = [];
  const metrics: Array<T> = [];
  const entry = (low: number, high: number, metric: T): void => {
    lengths.push(2);
    lows.push(low);
    highs.push(high);
    metrics.push(metric);
  };
  let index = 0;
  while (index < items.length) {
    const first = numberOf(item(index));
    if (first === undefined || !Number.isInteger(first) || first < 0) {
      break;
    }
    const next = item(index + 1);
    if (next?.kind === 'array') {
      const numbers = groupNumbers(source, next.items, first, size);
      meter.charge(Math.max(1, numbers.length / size) * entryBytes);
      held?.reserve((numbers.length / size) * entryBytes);
      for (let group = 0; group < numbers.length; group += size) {
        const cid = first + group / size;
        entry(cid, cid, make(numbers.slice(group, group + size)));
      }
      index += 2;
      continue;
    }
    const last = numberOf(next);
    if (last === undefined || !Number.isInteger(last) || last < first) {
      break;
    }
    const numbers = Array.from({ length: size }, (_, offset) => numberOf(item(index + 2 + offset)));
    if (numbers.includes(undefined)) {
      break;
    }
    meter.charge(entryBytes);
    held?.reserve(entryBytes);
    entry(first, last, make(numbers.map(number => number ?? 0)));
    index += 2 + size;
  }
  const { table, order } = MappingTable.build({ lengths, lows, highs });
  return metricLookup(
    table,
    Array.from(order, position => metrics[position]),
  );
};

/** A CIDFont's width for a CID in glyph space: from W, else DW, whose "Default value: 1000" (Table 117). `held` is taken as cidMetrics takes it. */
export const cidWidths = (source: FontSource, descendant: PdfDictionaryEntries, held?: HeldCount): ((cid: number) => number) => {
  const table = cidMetrics(source, descendant.get(WIDTH_ARRAY), { size: 1, make: ([width = 0]) => width, entryBytes: W_ENTRY_BYTES }, held);
  const fallback = numberOf(source.objects.deref(descendant.get(DEFAULT_WIDTH))) ?? 1000;
  return cid => table(cid) ?? fallback;
};

/** A CIDFontType2 font's glyph indexes, and the decoded bytes of the stream they are read from. */
export interface CidToGid {
  readonly gid: (cid: number) => number;
  readonly bytes: number;
}

/**
 * A CIDFontType2 font's glyph index for a CID (Table 117, CIDToGIDMap): the identity when the entry is absent or the name Identity; from a stream, "the glyph index for a particular CID value c shall be a 2-byte value stored in bytes 2 × c and 2 × c + 1, where the first byte shall be the high-order byte".
 * A CID past the end of the stream selects glyph 0. A map that cannot be read is returned as the reason.
 * Given `held`, the decode takes through it each buffer before it is allocated, as decodedData does, so that a map past the room left is refused before its bytes are; once the map is decoded it gives back all but the decoded map, which stays taken for the caller to give back once what the model holds, which counts the map's bytes (FontCache), takes it, and a map that fails to decode gives back everything.
 */
export const cidToGid = (source: FontSource, descendant: PdfDictionaryEntries, held?: HeldCount): CidToGid | string => {
  const value = presentValue(source.objects.deref(descendant.get(CID_TO_GID_MAP)));
  if (value === undefined || nameOf(value) === 'Identity') {
    return { gid: cid => cid, bytes: 0 };
  }
  if (value.kind !== 'stream') {
    return 'the CIDToGIDMap entry is not the name Identity or a stream';
  }
  const taken = held === undefined ? undefined : new TakenCount(held);
  let data: Uint8Array | string;
  try {
    data = decodedData(source, value, taken);
  } catch (error) {
    taken?.release(taken.bytes);
    throw error;
  }
  if (typeof data === 'string') {
    taken?.release(taken.bytes);
    return `the CIDToGIDMap stream cannot be decoded: ${data}`;
  }
  taken?.release(taken.bytes - Math.min(taken.bytes, data.byteLength));
  return { gid: cid => (data[2 * cid] ?? 0) * 256 + (data[2 * cid + 1] ?? 0), bytes: data.byteLength };
};

/**
 * A CIDFont's writing mode 1 metrics for a CID with horizontal width `w0`, in glyph space (ISO 32000-1:2008, 9.7.4.3): from W2, whose groups are "the vertical component of the vertical displacement vector w1 … followed by the horizontal and vertical components for the position vector v", else from DW2, "Default value: [ 880 −1000 ]" (Table 117), whose position vector's horizontal component "shall be half the glyph width".
 * `held` is taken as cidMetrics takes it.
 */
export const cidVertical = (source: FontSource, descendant: PdfDictionaryEntries, held?: HeldCount): ((cid: number, w0: number) => VerticalMetrics) => {
  const table = cidMetrics(
    source,
    descendant.get(VERTICAL_ARRAY),
    {
      size: 3,
      make: ([w1 = 0, vx = 0, vy = 0]): VerticalMetrics => ({ w1, vx, vy }),
      entryBytes: W2_ENTRY_BYTES,
    },
    held,
  );
  const [vy = 880, w1 = -1000] = numbersOf(source, descendant.get(DEFAULT_VERTICAL), 2) ?? [];
  return (cid, w0) => table(cid) ?? { w1, vx: w0 / 2, vy };
};
