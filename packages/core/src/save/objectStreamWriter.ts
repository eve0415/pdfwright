import type { PdfDictionaryEntries } from '../object/pdfDictionaryEntries.ts';
import type { PdfObject } from '../object/pdfObject.ts';
import type { Entry } from './xrefWriter.ts';

import { deflateZlib } from '../flate/deflate.ts';
import { parsedDictionaryEntries } from '../object/pdfDictionaryEntries.ts';
import { pdfInteger, pdfName } from '../object/pdfObject.ts';

import { refuseObjectNumber } from './incrementalSave.ts';

/** An object a save writes, offered to the packer. */
export interface PackCandidate {
  readonly objectNumber: number;
  readonly generation: number;
  readonly value: PdfObject;
}

export interface PackOptions {
  /** The number of the first new object stream; later ones follow it. */
  readonly firstNumber: number;
  /** The trailer the save writes, whose Root, Info and Encrypt references name objects kept top-level. */
  readonly trailer: PdfDictionaryEntries;
  /** The bytes of a candidate's value as the save would write them, asked only of candidates the other rules let in. */
  readonly serialize: (candidate: PackCandidate) => Uint8Array;
}

/** One new object stream: its number and its value, a stream whose dictionary holds Type, N, First, Filter and Length, all direct. */
export interface PackedObjectStream {
  readonly objectNumber: number;
  readonly value: Extract<PdfObject, { kind: 'stream' }>;
}

export interface PackedObjects {
  /** The new object streams, in ascending number. */
  readonly streams: ReadonlyArray<PackedObjectStream>;
  /** A type 2 cross-reference entry for each packed object, in ascending number. */
  readonly entries: ReadonlyArray<Entry>;
  /** The candidates left to be written as top-level objects, in the order given. */
  readonly topLevel: ReadonlyArray<PackCandidate>;
}

/** The most members an object stream holds. */
export const MAX_MEMBERS = 100;
/** The most bytes an object stream's members take, with the line feeds between them; a value longer than this stays top-level. */
export const MAX_MEMBER_BYTES = 65_536;

const LENGTH = pdfName('Length').bytes;
const ROOT = pdfName('Root').bytes;
const INFO = pdfName('Info').bytes;
const ENCRYPT = pdfName('Encrypt').bytes;
const LINE_FEED = 0x0a;

// The object numbers a candidate's own properties cannot rule out: the catalog, the Info dictionary, the encryption dictionary, and every stream's indirect Length.
const keptNumbers = (candidates: ReadonlyArray<PackCandidate>, trailer: PdfDictionaryEntries): Set<number> => {
  const kept = new Set<number>();
  for (const key of [ROOT, INFO, ENCRYPT]) {
    const value = trailer.get(key);
    if (value?.kind === 'reference') {
      kept.add(value.objectNumber);
    }
  }
  for (const { value } of candidates) {
    const length = value.kind === 'stream' ? value.dictionary.get(LENGTH) : undefined;
    if (length?.kind === 'reference') {
      kept.add(length.objectNumber);
    }
  }
  return kept;
};

interface Member {
  readonly objectNumber: number;
  readonly bytes: Uint8Array;
}

const ascii = (text: string): Uint8Array => Uint8Array.from(text, character => character.codePointAt(0) ?? 0);

// ISO 32000-1:2008, 7.5.7, Table 16: N pairs of integers, the object number and the offset relative to First, then the objects.
// The header ends with a line feed that First counts, so a first member that is a number cannot be read as part of the header, and members are separated by line feeds.
const objectStream = (members: ReadonlyArray<Member>): Extract<PdfObject, { kind: 'stream' }> => {
  const pairs: Array<string> = [];
  let offset = 0;
  for (const member of members) {
    pairs.push(`${String(member.objectNumber)} ${String(offset)}`);
    offset += member.bytes.length + 1;
  }
  const header = ascii(`${pairs.join(' ')}\n`);
  const data = new Uint8Array(header.length + offset - 1);
  data.set(header);
  let position = header.length;
  for (const [index, member] of members.entries()) {
    if (index > 0) {
      data[position++] = LINE_FEED;
    }
    data.set(member.bytes, position);
    position += member.bytes.length;
  }
  const encoded = deflateZlib(data);
  // Table 16: Type, N and First; the stream neither extends another nor uses a predictor.
  const dictionary = parsedDictionaryEntries([
    [pdfName('Type').bytes, pdfName('ObjStm')],
    [pdfName('N').bytes, pdfInteger(members.length)],
    [pdfName('First').bytes, pdfInteger(header.length)],
    [pdfName('Filter').bytes, pdfName('FlateDecode')],
    [LENGTH, pdfInteger(encoded.length)],
  ]);
  return { kind: 'stream', dictionary, data: encoded };
};

/**
 * Packs every candidate that may be stored in an object stream into new object streams, in ascending object number, each holding at most `MAX_MEMBERS` members of at most `MAX_MEMBER_BYTES` bytes.
 * ISO 32000-1:2008, 7.5.7 rules out streams, objects whose generation is not zero, the encryption dictionary and an object stream's Length, and requires that a member not consist solely of an object reference.
 * The catalog, the Info dictionary, every stream's indirect Length and any value longer than `MAX_MEMBER_BYTES` are also kept top-level, so a reader can find the root and the extent of every stream without decoding an object stream.
 */
export const packObjects = (candidates: ReadonlyArray<PackCandidate>, options: PackOptions): PackedObjects => {
  const kept = keptNumbers(candidates, options.trailer);
  const topLevel: Array<PackCandidate> = [];
  const members: Array<Member> = [];
  for (const candidate of candidates) {
    const { objectNumber, generation, value } = candidate;
    if (value.kind === 'stream' || value.kind === 'reference' || generation !== 0 || kept.has(objectNumber)) {
      topLevel.push(candidate);
      continue;
    }
    const bytes = options.serialize(candidate);
    if (bytes.length > MAX_MEMBER_BYTES) {
      topLevel.push(candidate);
      continue;
    }
    members.push({ objectNumber, bytes });
  }
  const ordered = members.toSorted((left, right) => left.objectNumber - right.objectNumber);
  const streams: Array<PackedObjectStream> = [];
  const entries: Array<Entry> = [];
  let start = 0;
  while (start < ordered.length) {
    let end = start;
    let bytes = -1;
    for (let member = ordered[end]; member !== undefined && end - start < MAX_MEMBERS; member = ordered[++end]) {
      if (bytes + 1 + member.bytes.length > MAX_MEMBER_BYTES) {
        break;
      }
      bytes += 1 + member.bytes.length;
    }
    // ISO 32000-1:2008, 7.5.7: a new object stream "shall always be assigned new object numbers".
    const objectNumber = options.firstNumber + streams.length;
    refuseObjectNumber(objectNumber);
    const group = ordered.slice(start, end);
    streams.push({ objectNumber, value: objectStream(group) });
    for (const [index, member] of group.entries()) {
      entries.push({ objectNumber: member.objectNumber, type: 2, field: objectNumber, generation: index });
    }
    start = end;
  }
  return { streams, entries, topLevel };
};
