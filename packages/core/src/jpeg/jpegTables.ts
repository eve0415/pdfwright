import type { ByteView } from '../object/spanView.ts';
import type { HeaderBudgets } from './jpegSteps.ts';
import type { HuffmanTable, SegmentBounds } from './jpegSyntax.ts';

import { byteAt } from '../object/spanView.ts';

import { chargeSegments } from './jpegSteps.ts';
import { buildHuffmanTable, byte, invalid, word, ZIGZAG } from './jpegSyntax.ts';

// A Huffman table as a DHT segment defines it, checked but built into its decoding form only when a scan selects it, so that tables no scan uses cost no more than reading them.
export interface HuffmanDefinition {
  readonly data: ByteView;
  /** The offset of the 16 code-length counts; the values follow them. */
  readonly start: number;
  readonly symbolCount: number;
  /** Whether the code-length counts assign more codes of some length than the codes of that length can hold. */
  readonly oversubscribed: boolean;
  /** Whether the table assigns the code of all 1 bits of some length, which ITU-T T.81 (1992), C.2 reserves. */
  readonly allOnes: boolean;
  /** The largest value the table lists. */
  readonly largestValue: number;
  table: HuffmanTable | undefined;
}

// ITU-T T.81 (1992), B.2.4.1 and Figure B.6 specify DQT element precision and zigzag ordering.
export const quantizationTables = (
  data: ByteView,
  bounds: SegmentBounds,
  state: HeaderBudgets & { readonly quantization: Array<Uint16Array | undefined>; readonly quantizationChanges: Array<number> },
): void => {
  const { quantization: tables, quantizationChanges: changes } = state;
  const { start, end } = bounds;
  let position = start;
  while (position < end) {
    const selector = byte(data, position++);
    const precision = Math.floor(selector / 16);
    const destination = selector % 16;
    if (precision > 1 || destination > 3) {
      return invalid(position - 1, 'quantization table selector is invalid');
    }
    const size = precision === 0 ? 1 : 2;
    chargeSegments(state, 64);
    if (position + 64 * size > end) {
      return invalid(position, 'quantization table is short');
    }
    const table = new Uint16Array(64);
    for (let index = 0; index < 64; index++) {
      const value = precision === 0 ? byte(data, position++) : word(data, position);
      if (precision === 1) {
        position += 2;
      }
      if (value === 0) {
        return invalid(position, 'zero quantization value');
      }
      table[ZIGZAG[index] ?? 0] = value;
    }
    const previous = tables[destination];
    if (previous !== undefined && previous.some((value, index) => value !== table[index])) {
      changes[destination] = (changes[destination] ?? 0) + 1;
    }
    tables[destination] = table;
  }
};

// ITU-T T.81 (1992), B.2.4.2 and Figure B.7 define the 16 code-length counts and their values; the selector and the value count are checked here, whether or not a scan selects the table, and the code lengths when a scan selects it, which builds it.
export const huffmanTables = (
  data: ByteView,
  bounds: SegmentBounds,
  tables: HeaderBudgets & { readonly dc: Array<HuffmanDefinition | undefined>; readonly ac: Array<HuffmanDefinition | undefined> },
): void => {
  const { start, end } = bounds;
  let position = start;
  while (position < end) {
    const selector = byte(data, position++);
    const tableClass = Math.floor(selector / 16);
    const destination = selector % 16;
    if (tableClass > 1 || destination > 3 || position + 16 > end) {
      return invalid(position - 1, 'Huffman table selector is invalid');
    }
    const countsStart = position;
    let symbolCount = 0;
    let code = 0;
    let oversubscribed = false;
    let allOnes = false;
    for (let length = 1; length <= 16; length++) {
      const count = byteAt(data, countsStart + length - 1) ?? 0;
      oversubscribed ||= code + count > 1 << length;
      // ITU-T T.81 (1992), C.2: the code of all 1 bits of each length is reserved as a prefix for longer codes, so the last code of a length is below it.
      allOnes ||= count > 0 && code + count === 1 << length;
      code = (code + count) * 2;
      symbolCount += count;
    }
    position += 16;
    chargeSegments(tables, 16 + symbolCount);
    // ITU-T T.81 (1992), B.2.4.2 and Table B.5 make each value Vi,j one byte and set no limit on how many a table lists, so a table of more than 256 values must repeat one. libjpeg, whose tables hold 256 values, refuses such a table wherever it is defined, and qpdf, MuPDF and djpeg fail on it, so it is refused here.
    if (position + symbolCount > end || symbolCount === 0 || symbolCount > 256) {
      return invalid(position, 'Huffman values are invalid');
    }
    let largestValue = 0;
    for (let index = position; index < position + symbolCount; index++) {
      largestValue = Math.max(largestValue, byteAt(data, index) ?? 0);
    }
    position += symbolCount;
    const definition = { data, start: countsStart, symbolCount, oversubscribed, allOnes, largestValue, table: undefined };
    if (tableClass === 0) {
      tables.dc[destination] = definition;
    } else {
      tables.ac[destination] = definition;
    }
  }
};

// ITU-T T.81 (1992), C.2: the codes are generated from the code lengths in order, so lengths that oversubscribe the tree give no code table; a table that assigns the code of all 1 bits is refused too. Both are refused where a scan selects the table, as libjpeg does, which checks the code lengths when it builds a table for a scan and so decodes a file whose oversubscribed table no scan selects.
export const huffmanTable = (definition: HuffmanDefinition | undefined): HuffmanTable | undefined => {
  if (definition === undefined || definition.table !== undefined) {
    return definition?.table;
  }
  const { data, start, symbolCount } = definition;
  if (definition.oversubscribed) {
    return invalid(start, 'Huffman code lengths oversubscribe the tree');
  }
  if (definition.allOnes) {
    return invalid(start, 'Huffman code of all 1 bits');
  }
  definition.table = buildHuffmanTable(data, start, symbolCount);
  return definition.table;
};

// ITU-T T.81 (1992), F.1.2.1.1 and Table F.1: 8-bit samples code DC differences in categories 0 to 11, and G.1.2.1: a progressive DC first scan codes them the same way. Categories 12 to 15 belong to 12-bit samples (F.1.5.1, Table F.6), which frameHeader refuses, so a DC table listing one is refused where a scan selects it.
const LARGEST_DC_CATEGORY = 11;

export const dcHuffmanTable = (definition: HuffmanDefinition | undefined): HuffmanTable | undefined => {
  if (definition !== undefined && definition.largestValue > LARGEST_DC_CATEGORY) {
    return invalid(definition.start, 'Huffman DC table lists a category above 11');
  }
  return huffmanTable(definition);
};
