// Builds small PDF files with computed offsets for parser, editor and comparison tests.

import { InvalidArgumentError } from '../error/invalidArgumentError.ts';
import { deflateZlib } from '../flate/deflate.ts';

/** An indirect object of a test PDF, written as given; its body may be any text, so a test can write a malformed object on purpose. */
export interface TestObject {
  /** The object number, from 1 to 4294967295, the largest a cross-reference stream entry of four bytes can name. */
  readonly number: number;
  /** The generation, from 0 to 65535; 0 by default. An object-stream member's generation is not written, since its cross-reference entry holds its index instead. */
  readonly generation?: number;
  /** The text between "obj" and "endobj", in Latin-1, written without a check that it is valid PDF syntax. */
  readonly body: string;
}

/** An object stream of a test PDF (ISO 32000-1:2008, 7.5.7), with N, First and the member offsets computed from its members. */
export interface TestObjectStream {
  /** The object number of the stream itself. */
  readonly number: number;
  /** The objects stored in the stream, in this order, each followed by a line feed; at most 65536, since a cross-reference entry gives a member's index two bytes. */
  readonly members: ReadonlyArray<TestObject>;
  /** Extra entries for the object stream dictionary, written as given, such as "/Extends 9 0 R" or a second "/N" that contradicts the computed one. */
  readonly dictionary?: string;
  /** How the object stream's data is stored: unfiltered (`'none'`, the default) or with FlateDecode (`'flate'`). */
  readonly encoding?: 'none' | 'flate';
}

/** A free cross-reference entry. */
export interface TestFreeObject {
  /** The object number the entry frees, from 1 to 4294967295, which no other object or free entry of the section uses. */
  readonly number: number;
  /** The generation the object number takes when it is next used, from 0 to 65535. */
  readonly generation: number;
}

/** One revision of a test PDF: its objects followed by a cross-reference section and trailer whose offsets the builder computes. */
export interface TestSection {
  /** The top-level objects, in file order. A number may appear twice in one section, which writes two objects and indexes the later one, as a damaged file can. */
  readonly objects: ReadonlyArray<TestObject>;
  /** Free entries, which object 0 links in ascending order with the last pointing back at 0 (ISO 32000-1:2008, 7.5.4); the list holds this section's entries only, not those an earlier section freed. The free entries an original section writes outside the list, object 0 when nothing is listed and every unused number of a classic or hybrid table, point at object 0 with generation 65535. */
  readonly free?: ReadonlyArray<TestFreeObject>;
  /** The cross-reference format: a classic table (ISO 32000-1:2008, 7.5.4), a cross-reference stream (7.5.8), or a hybrid section (7.5.8.4), which writes top-level objects to a classic table whose XRefStm entry names a cross-reference stream for object-stream members. */
  readonly xref: 'classic' | 'stream' | 'hybrid';
  /** Trailer entries other than Size and Prev, written as given, such as "/Root 1 0 R"; a stream section writes them into the cross-reference stream's dictionary. */
  readonly trailer?: string;
  /** Object streams, which need a cross-reference stream to index their members, so a classic section cannot have them. */
  readonly objectStreams?: ReadonlyArray<TestObjectStream>;
  /** Object number of the cross-reference stream, from 1 to 4294967295, which no object, member or free entry of the section may use; defaults to one above every other number in the file, explicit cross-reference stream numbers included, counting up for each section that takes the default. */
  readonly xrefStreamNumber?: number;
  /** How the cross-reference stream's data is encoded: unfiltered by default, Flate, or Flate after the PNG Up predictor over rows of 7 bytes, as most writers do. A classic section has no cross-reference stream to encode. */
  readonly xrefStreamEncoding?: 'none' | 'flate' | 'flate-up';
}

/** A built test PDF, with the text and offsets a test needs to damage it on purpose: edit `text` and encode it again with `latin1Bytes`. */
export interface TestPdf {
  /** The file, one byte per character of `text`. */
  readonly bytes: Uint8Array;
  /** The file as Latin-1 text. */
  readonly text: string;
  /** Offset of the header of each object the sections write at top level, object streams included and cross-reference streams not, by object number; for a number written more than once, the offset of the last copy written, whichever copy the cross-reference data indexes. */
  readonly offsets: ReadonlyMap<number, number>;
  /** Offset of each cross-reference section, oldest first, which is what each startxref names. */
  readonly sections: ReadonlyArray<number>;
  /** One above the highest object number in the file, cross-reference streams included, which the newest section writes as Size. */
  readonly size: number;
}

/** What `buildPdf` writes before the first object. */
export interface BuildPdfOptions {
  /** The header line, written as given; "%PDF-1.7" by default. A binary comment line follows it. */
  readonly header?: string;
  /** Text written before the header, such as junk bytes a reader must skip; empty by default. The offsets count it. */
  readonly prefix?: string;
}

interface Entry {
  readonly type: 0 | 1 | 2;
  readonly second: number;
  readonly third: number;
}

/** Encodes text as Latin-1, one byte per character, for a test PDF's bytes or binary data inside a `TestObject` body; throws `InvalidArgumentError` `not-latin1` for a character above U+00FF, which has no single byte. */
export const latin1Bytes = (text: string): Uint8Array => {
  const bytes = new Uint8Array(text.length);
  for (let index = 0; index < bytes.length; index++) {
    const codePoint = text.codePointAt(index) ?? 0;
    if (codePoint > 0xff) {
      throw new InvalidArgumentError(`U+${codePoint.toString(16).toUpperCase()} is not a Latin-1 character`, 'not-latin1');
    }
    bytes[index] = codePoint;
  }
  return bytes;
};

/** Decodes bytes as Latin-1, one character per byte, so binary data such as a compressed stream can be written into a `TestObject` body and comes out unchanged in the built file. */
export const latin1Text = (bytes: Uint8Array): string => {
  let text = '';
  for (const byte of bytes) {
    text += String.fromCodePoint(byte);
  }
  return text;
};

/** A stream object body whose Length counts the characters of its data, which is the byte count once `buildPdf` writes it; data with a character above U+00FF is refused there, not here. The dictionary entries are written as given before Length, so a test can add a Filter or a second Length. */
export const streamBody = (dictionary: string, data: string): string => `<<${dictionary}/Length ${String(data.length)}>>\nstream\n${data}\nendstream`;

const pad = (value: number, width: number): string => String(value).padStart(width, '0');

// ISO 32000-1:2008, 7.5.4: an in-use entry gives a byte offset and a free entry the next free object number, each with a generation.
const classicLine = (entry: Entry | undefined): string => {
  if (entry === undefined) {
    return `0000000000 65535 f \n`;
  }
  return `${pad(entry.second, 10)} ${pad(entry.third, 5)} ${entry.type === 1 ? 'n' : 'f'} \n`;
};

const classicTable = (entries: ReadonlyMap<number, Entry>, first: boolean): string => {
  const numbers = [...entries.keys()].toSorted((left, right) => left - right);
  if (first) {
    const highest = numbers.at(-1) ?? 0;
    let text = `xref\n0 ${String(highest + 1)}\n`;
    for (let number = 0; number <= highest; number++) {
      text += classicLine(entries.get(number));
    }
    return text;
  }
  let text = 'xref\n';
  for (let index = 0; index < numbers.length;) {
    let end = index;
    while (end + 1 < numbers.length && numbers[end + 1] === (numbers[end] ?? 0) + 1) {
      end++;
    }
    text += `${String(numbers[index])} ${String(end - index + 1)}\n`;
    for (let run = index; run <= end; run++) {
      text += classicLine(entries.get(numbers[run] ?? 0));
    }
    index = end + 1;
  }
  return text;
};

interface StreamTable {
  readonly index: string;
  readonly data: string;
}

const streamTable = (entries: ReadonlyMap<number, Entry>): StreamTable => {
  const numbers = [...entries.keys()].toSorted((left, right) => left - right);
  let data = '';
  const pairs: Array<number> = [];
  for (const number of numbers) {
    const last = pairs.length - 2;
    if (last >= 0 && (pairs[last] ?? 0) + (pairs[last + 1] ?? 0) === number) {
      pairs[last + 1] = (pairs[last + 1] ?? 0) + 1;
    } else {
      pairs.push(number, 1);
    }
    const entry = entries.get(number) ?? { type: 0, second: 0, third: 0 };
    const second = [24, 16, 8, 0].map(shift => Math.floor(entry.second / 2 ** shift) % 256);
    data += String.fromCodePoint(entry.type, ...second, Math.floor(entry.third / 256), entry.third % 256);
  }
  return { index: pairs.join(' '), data };
};

const ROW = 7;

// ISO 32000-1:2008, 7.4.4.4 and Table 8: Predictor 12 prefixes each row with PNG filter type 2 (Up) and stores each byte less the byte above it, modulo 256.
const pngUp = (data: Uint8Array): Uint8Array => {
  const rows = data.length / ROW;
  const encoded = new Uint8Array(rows * (ROW + 1));
  for (let row = 0; row < rows; row++) {
    encoded[row * (ROW + 1)] = 2;
    for (let column = 0; column < ROW; column++) {
      const above = row === 0 ? 0 : (data[(row - 1) * ROW + column] ?? 0);
      encoded[row * (ROW + 1) + 1 + column] = ((data[row * ROW + column] ?? 0) - above + 256) % 256;
    }
  }
  return encoded;
};

// The PNG Up encoder uses the W[1 4 2] layout of the cross-reference stream (ISO 32000-1:2008, 7.5.8.2).
const encodedStreamData = (data: string, encoding: NonNullable<TestSection['xrefStreamEncoding']>): readonly [string, string] => {
  if (encoding === 'none') {
    return ['', data];
  }
  if (encoding === 'flate') {
    return ['/Filter/FlateDecode', latin1Text(deflateZlib(latin1Bytes(data)))];
  }
  return [`/Filter/FlateDecode/DecodeParms<</Columns ${String(ROW)}/Predictor 12>>`, latin1Text(deflateZlib(pngUp(latin1Bytes(data))))];
};

// The W[1 4 2] layout of the cross-reference stream (ISO 32000-1:2008, 7.5.8.2) gives an object number four bytes, as the next free number of a free entry or the number of a member's object stream, and a member's index two bytes; a classic entry has ten digits for the former (7.5.4).
const HIGHEST_NUMBER = 0xff_ff_ff_ff;
const MAX_MEMBERS = 65_536;

const highestNumber = (sections: ReadonlyArray<TestSection>): number => {
  let highest = 0;
  for (const section of sections) {
    for (const object of [...section.objects, ...(section.objectStreams ?? []), ...(section.free ?? [])]) {
      highest = Math.max(highest, object.number);
    }
    for (const stream of section.objectStreams ?? []) {
      for (const member of stream.members) {
        highest = Math.max(highest, member.number);
      }
    }
    highest = Math.max(highest, section.xrefStreamNumber ?? 0);
  }
  return highest;
};

class TestPdfWriter {
  text: string;
  size: number;
  private xrefNumber: number;
  readonly offsets = new Map<number, number>();
  readonly sections: Array<number> = [];

  constructor(sections: ReadonlyArray<TestSection>, options: BuildPdfOptions) {
    this.text = `${options.prefix ?? ''}${options.header ?? '%PDF-1.7'}\n%\u00E2\u00E3\u00CF\u00D3\n`;
    this.size = highestNumber(sections) + 1;
    this.xrefNumber = this.size;
  }

  private streamNumber(section: TestSection): number {
    const number = section.xrefStreamNumber ?? this.xrefNumber++;
    if (number > HIGHEST_NUMBER) {
      throw new InvalidArgumentError(`section ${String(this.sections.length)} would number its cross-reference stream ${String(number)}`, 'xref-stream-number');
    }
    this.size = Math.max(this.size, number + 1);
    return number;
  }

  private body(section: TestSection): Map<number, Entry> {
    const entries = new Map<number, Entry>();
    for (const object of section.objects) {
      this.offsets.set(object.number, this.text.length);
      entries.set(object.number, { type: 1, second: this.text.length, third: object.generation ?? 0 });
      this.text += `${String(object.number)} ${String(object.generation ?? 0)} obj\n${object.body}\nendobj\n`;
    }
    for (const stream of section.objectStreams ?? []) {
      let header = '';
      let body = '';
      for (const [position, member] of stream.members.entries()) {
        header += `${String(member.number)} ${String(body.length)} `;
        body += `${member.body}\n`;
        entries.set(member.number, { type: 2, second: stream.number, third: position });
      }
      this.offsets.set(stream.number, this.text.length);
      entries.set(stream.number, { type: 1, second: this.text.length, third: 0 });
      const dictionary = `/Type/ObjStm/N ${String(stream.members.length)}/First ${String(header.length + 1)}${stream.dictionary ?? ''}`;
      const [filter, data] = encodedStreamData(`${header}\n${body}`, stream.encoding ?? 'none');
      this.text += `${String(stream.number)} 0 obj\n${streamBody(dictionary + filter, data)}\nendobj\n`;
    }
    const free = (section.free ?? []).toSorted((left, right) => left.number - right.number);
    if (free.length > 0) {
      entries.set(0, { type: 0, second: free[0]?.number ?? 0, third: 65_535 });
      for (const [index, object] of free.entries()) {
        entries.set(object.number, { type: 0, second: free[index + 1]?.number ?? 0, third: object.generation });
      }
    }
    return entries;
  }

  private xrefStream(number: number, entries: ReadonlyMap<number, Entry>, trailer: string, encoding: TestSection['xrefStreamEncoding']): void {
    const table = streamTable(entries);
    const [filter, data] = encodedStreamData(table.data, encoding ?? 'none');
    this.text += `${String(number)} 0 obj\n${streamBody(`/Type/XRef/Size ${String(this.size)}/W[1 4 2]/Index[${table.index}]${filter}${trailer}`, data)}\nendobj\n`;
  }

  section(section: TestSection, first: boolean): void {
    const entries = this.body(section);
    const previous = this.sections.at(-1);
    const prev = previous === undefined ? '' : `/Prev ${String(previous)}`;
    const trailer = section.trailer ?? '';
    let offset = this.text.length;
    if (section.xref === 'hybrid') {
      const number = this.streamNumber(section);
      const streamOffset = this.text.length;
      this.xrefStream(number, new Map([...entries].filter(([, entry]) => entry.type === 2)), '', section.xrefStreamEncoding);
      const visible = new Map([...[...entries].filter(([, entry]) => entry.type !== 2), [number, { type: 1, second: streamOffset, third: 0 }] as const]);
      offset = this.text.length;
      if (first) {
        // ISO 32000-1:2008, 7.5.8.4: a reader consults the XRefStm stream only for an entry the classic section does not have, and a free entry is one it has, so the original table fills every unused number but leaves the object-stream members out.
        const highest = Math.max(...visible.keys());
        for (let number = 0; number <= highest; number++) {
          if (!entries.has(number) && !visible.has(number)) {
            visible.set(number, { type: 0, second: 0, third: 65_535 });
          }
        }
      }
      this.text += `${classicTable(visible, false)}trailer\n<</Size ${String(this.size)}${prev}/XRefStm ${String(streamOffset)}${trailer}>>\n`;
    } else if (section.xref === 'classic') {
      this.text += `${classicTable(entries, first)}trailer\n<</Size ${String(this.size)}${prev}${trailer}>>\n`;
    } else {
      const number = this.streamNumber(section);
      entries.set(number, { type: 1, second: offset, third: 0 });
      if (first && !entries.has(0)) {
        entries.set(0, { type: 0, second: 0, third: 65_535 });
      }
      this.xrefStream(number, entries, `${prev}${trailer}`, section.xrefStreamEncoding);
    }
    this.text += `startxref\n${String(offset)}\n%%EOF\n`;
    this.sections.push(offset);
  }
}

// A section the writer cannot express is refused rather than written as something else. A number may still appear twice in one section, which tests of duplicate objects rely on.
const numberable = (number: number): boolean => Number.isSafeInteger(number) && number >= 1 && number <= HIGHEST_NUMBER;

const checkSection = (section: TestSection, index: number): void => {
  // ISO 32000-1:2008, 7.5.8.3: only a cross-reference stream has type 2 entries for object-stream members; a classic table would list them as free.
  if (section.xref === 'classic' && (section.objectStreams?.length ?? 0) > 0) {
    throw new InvalidArgumentError(`section ${String(index)} has object streams but a classic cross-reference table`, 'classic-object-streams');
  }
  const objects = [...section.objects, ...(section.objectStreams ?? []).flatMap(stream => [stream, ...stream.members])];
  // ISO 32000-1:2008, 7.3.10: object numbers are positive integers and generations are non-negative; 7.5.4 limits a generation to five digits, at most 65535.
  for (const object of objects) {
    const generation = 'generation' in object ? (object.generation ?? 0) : 0;
    if (!numberable(object.number) || !Number.isInteger(generation) || generation < 0 || generation > 65_535) {
      throw new InvalidArgumentError(
        `section ${String(index)} has object ${String(object.number)} ${String(generation)}, which a cross-reference entry cannot hold`,
        'cross-reference-entry',
      );
    }
  }
  for (const stream of section.objectStreams ?? []) {
    if (stream.members.length > MAX_MEMBERS) {
      throw new InvalidArgumentError(
        `section ${String(index)} has object stream ${String(stream.number)} with ${String(stream.members.length)} members, more than a cross-reference entry can index`,
        'cross-reference-entry',
      );
    }
  }
  const free = section.free ?? [];
  for (const [position, object] of free.entries()) {
    const taken = objects.some(other => other.number === object.number) || free.findIndex(other => other.number === object.number) !== position;
    if (!numberable(object.number) || !Number.isInteger(object.generation) || object.generation < 0 || object.generation > 65_535 || taken) {
      throw new InvalidArgumentError(`section ${String(index)} cannot list object ${String(object.number)} ${String(object.generation)} as free`, 'free-entry');
    }
  }
  const stream = section.xrefStreamNumber;
  if (stream !== undefined && (section.xref === 'classic' || !numberable(stream) || [...objects, ...free].some(object => object.number === stream))) {
    throw new InvalidArgumentError(`section ${String(index)} cannot number its cross-reference stream ${String(stream)}`, 'xref-stream-number');
  }
  if (section.xref === 'classic' && section.xrefStreamEncoding !== undefined) {
    throw new InvalidArgumentError(
      `section ${String(index)} has a classic table, so it has no cross-reference stream to encode`,
      'classic-xref-stream-encoding',
    );
  }
};

/**
 * Writes one PDF for a test: the first section is the original file and each further section an incremental update (ISO 32000-1:2008, 7.5.6) whose Prev points at the one before, with every offset, Size, First and Length the builder writes computed.
 * Bodies, trailer entries and dictionary additions are written as given, so a test can build malformed objects, a missing or wrong Root, duplicate objects and contradictory entries; edit the returned `text` for damage the sections cannot express, such as a wrong startxref or a truncated file.
 * An empty list of sections writes only the header lines.
 * A first classic or hybrid section writes an entry for every number up to its highest, so a number in the tens of millions there makes a file longer than a JavaScript string can hold, and the engine's own error for that propagates.
 * The output is for tests: its layout follows what pdfwright's own tests need, not what a production writer emits.
 * Throws `InvalidArgumentError` for a section no cross-reference section can express, with the reason `classic-object-streams`, `cross-reference-entry`, `free-entry`, `xref-stream-number` or `classic-xref-stream-encoding`, and `not-latin1` for text with a character above U+00FF.
 */
export const buildPdf = (sections: ReadonlyArray<TestSection>, options: BuildPdfOptions = {}): TestPdf => {
  for (const [index, section] of sections.entries()) {
    checkSection(section, index);
  }
  const writer = new TestPdfWriter(sections, options);
  for (const [index, section] of sections.entries()) {
    writer.section(section, index === 0);
  }
  return { bytes: latin1Bytes(writer.text), text: writer.text, offsets: writer.offsets, sections: writer.sections, size: writer.size };
};
