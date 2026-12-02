import type { PdfDictionaryEntries } from '../object/pdfDictionaryEntries.ts';
import type { PdfDirectObject, PdfObject } from '../object/pdfObject.ts';
import type { Entry } from './xrefWriter.ts';

import { InvalidArgumentError } from '../error/invalidArgumentError.ts';
import { deflateZlib } from '../flate/deflate.ts';
import { parsedDictionaryEntries } from '../object/pdfDictionaryEntries.ts';
import { pdfInteger, pdfName } from '../object/pdfObject.ts';
import { DEFAULT_WALK_LIMITS } from '../object/valueWalk.ts';

import { refuseObjectNumber } from './incrementalSave.ts';

/** How a save stores the objects that ISO 32000-1:2008, 7.5.7 allows in object streams. */
export type ObjectStreamMode = 'preserve' | 'generate';

export const readObjectStreamMode = (options: unknown): ObjectStreamMode => {
  if (options === undefined) {
    return 'preserve';
  }
  if (typeof options !== 'object' || options === null) {
    throw new InvalidArgumentError('save options must be an object', 'invalid-save-options');
  }
  const mode = 'objectStreams' in options ? options.objectStreams : undefined;
  if (mode === undefined) {
    return 'preserve';
  }
  if (mode !== 'preserve' && mode !== 'generate') {
    throw new InvalidArgumentError("objectStreams must be 'preserve' or 'generate'", 'invalid-object-stream-mode');
  }
  return mode;
};

/** An object a save writes, offered to the packer. */
export interface PackCandidate {
  readonly objectNumber: number;
  readonly generation: number;
  readonly value: PdfObject;
}

/** What the packer needs besides the candidates. */
export interface PackOptions<Candidate = PackCandidate> {
  /** The number of the first new object stream, a safe integer above every candidate's number; later streams follow it. */
  readonly firstNumber: number;
  /** The trailer the save writes, whose Root, Info and Encrypt references name objects kept top-level. */
  readonly trailer: PdfDictionaryEntries;
  /**
   * The bytes of a candidate's value as the save would write them, asked only of candidates the other rules let in, in ascending object number.
   * The packer reads the bytes only until the stream that holds them is compressed.
   */
  readonly serialize: (candidate: Candidate) => Uint8Array;
  /** Visits candidates excluded before serialization, in the same number order as `serialize`. */
  readonly exclude?: (candidate: Candidate) => void;
}

/** One new object stream: its number and its value, a stream whose dictionary holds Type, N, First, Filter and Length, all direct. */
export interface PackedObjectStream {
  readonly objectNumber: number;
  readonly value: Extract<PdfObject, { kind: 'stream' }>;
}

/** The packer's result: the new object streams, where each packed object now is, and the objects to write top-level. */
export interface PackedObjects<Candidate = PackCandidate> {
  /** The new object streams, in ascending number from `firstNumber`. */
  readonly streams: ReadonlyArray<PackedObjectStream>;
  /** A type 2 cross-reference entry for each packed object, in ascending number. */
  readonly entries: ReadonlyArray<Entry>;
  /** The candidates left to be written as top-level objects, in ascending number. */
  readonly topLevel: ReadonlyArray<Candidate>;
}

/** The most members an object stream holds. */
export const MAX_MEMBERS = 100;
/** The most bytes an object stream's members take, with the line feeds between them; a value longer than this stays top-level. */
export const MAX_MEMBER_BYTES = 65_536;
/** The most arrays and dictionaries a packed value nests, itself included; a value nested deeper stays top-level. */
export const MAX_MEMBER_NESTING = 100;

const LENGTH = pdfName('Length').bytes;
const ROOT = pdfName('Root').bytes;
const INFO = pdfName('Info').bytes;
const ENCRYPT = pdfName('Encrypt').bytes;
const LINE_FEED = 0x0a;

// Refuses numbers that would make the cross-reference data ambiguous: each candidate once, as a positive safe integer, below the first new object stream.
const validate = (candidates: ReadonlyArray<{ readonly objectNumber: number }>, firstNumber: number): void => {
  if (!Number.isSafeInteger(firstNumber) || firstNumber < 1) {
    throw new InvalidArgumentError(`the first object stream number ${String(firstNumber)} is not a positive integer`, 'invalid-object-number');
  }
  refuseObjectNumber(firstNumber);
  const seen = new Set<number>();
  for (const { objectNumber } of candidates) {
    if (!Number.isSafeInteger(objectNumber) || objectNumber < 1) {
      throw new InvalidArgumentError(`object number ${String(objectNumber)} is not a positive integer`, 'invalid-object-number');
    }
    // ISO 32000-1:2008, 7.5.7: the object streams take "new object numbers", so every candidate's number lies below the first of them.
    if (objectNumber >= firstNumber) {
      throw new InvalidArgumentError(`object ${String(objectNumber)} is not below the first new object stream, ${String(firstNumber)}`, 'object-number-in-use');
    }
    if (seen.has(objectNumber)) {
      throw new InvalidArgumentError(`object ${String(objectNumber)} is offered twice`, 'duplicate-object-number');
    }
    seen.add(objectNumber);
  }
};

// The object numbers a candidate's own properties cannot rule out: the catalog, the Info dictionary, the encryption dictionary, and every stream's indirect Length.
const keptNumbers = <Candidate>(
  candidates: ReadonlyArray<Candidate>,
  trailer: PdfDictionaryEntries,
  lengthOf: (candidate: Candidate) => number | undefined,
): Set<number> => {
  const kept = new Set<number>();
  for (const key of [ROOT, INFO, ENCRYPT]) {
    const value = trailer.get(key);
    if (value?.kind === 'reference') {
      kept.add(value.objectNumber);
    }
  }
  for (const candidate of candidates) {
    const length = lengthOf(candidate);
    if (length !== undefined) {
      kept.add(length);
    }
  }
  return kept;
};

// House rule: MuPDF parses an object stream as a whole and fails on a token that is not valid PDF or on a value nested about 250 levels deep, losing every member with it.
// Past the walk's identity threshold, a container already reached at least as deep is not walked again, so shared containers cannot expand the walk without a bound; an undefined item is left to the writer, which refuses it.
export const parsesWhole = (value: PdfObject, trackAfterValues: number = DEFAULT_WALK_LIMITS.trackAfterValues): boolean => {
  const pending: Array<readonly [PdfObject, number]> = [[value, 1]];
  let walked = 0;
  let deepest: Map<object, number> | undefined;
  for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
    const [item, depth] = next;
    if (item.kind === 'invalid') {
      return false;
    }
    if (item.kind === 'array' || item.kind === 'dictionary') {
      if (depth > MAX_MEMBER_NESTING) {
        return false;
      }
      const held = item.kind === 'array' ? item.items : item.entries;
      walked += item.kind === 'array' ? item.items.length : item.entries.size;
      if (deepest === undefined && walked > trackAfterValues) {
        deepest = new Map();
      }
      if (deepest !== undefined) {
        if ((deepest.get(held) ?? 0) >= depth) {
          continue;
        }
        deepest.set(held, depth);
      }
      const children: ReadonlyArray<PdfDirectObject | undefined> = item.kind === 'array' ? item.items : [...item.entries.entries()].map(([, child]) => child);
      for (const child of children) {
        if (child !== undefined) {
          pending.push([child, depth + 1]);
        }
      }
    }
  }
  return true;
};

// 7.5.7 rules out streams, references alone and generations other than zero. House rule: MuPDF 1.25 reports a packed null as missing from its object stream and repairs the whole file, so a null stays top-level.
export const canPackValue = (value: PdfObject, generation: number): boolean =>
  value.kind !== 'stream' && value.kind !== 'reference' && value.kind !== 'null' && generation === 0 && parsesWhole(value);

/** The number of the object giving a stream's indirect Length, if any. */
export const indirectLengthNumber = (value: PdfObject): number | undefined => {
  const length = value.kind === 'stream' ? value.dictionary.get(LENGTH) : undefined;
  return length?.kind === 'reference' ? length.objectNumber : undefined;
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

// Collects members in ascending number and compresses each stream as soon as the next member would not fit, so it holds one stream's members at a time.
class StreamBuilder {
  readonly streams: Array<PackedObjectStream> = [];
  readonly entries: Array<Entry> = [];
  private members: Array<Member> = [];
  private bytes = -1;
  private readonly firstNumber: number;

  constructor(firstNumber: number) {
    this.firstNumber = firstNumber;
  }

  add(member: Member): void {
    if (this.members.length === MAX_MEMBERS || this.bytes + 1 + member.bytes.length > MAX_MEMBER_BYTES) {
      this.finish();
    }
    this.entries.push({ objectNumber: member.objectNumber, type: 2, field: this.firstNumber + this.streams.length, generation: this.members.length });
    this.members.push(member);
    this.bytes += 1 + member.bytes.length;
  }

  finish(): void {
    if (this.members.length === 0) {
      return;
    }
    // ISO 32000-1:2008, 7.5.7: a new object stream "shall always be assigned new object numbers".
    const objectNumber = this.firstNumber + this.streams.length;
    refuseObjectNumber(objectNumber);
    this.streams.push({ objectNumber, value: objectStream(this.members) });
    this.members = [];
    this.bytes = -1;
  }
}

/**
 * Packs every candidate that may be stored in an object stream into new object streams, in ascending object number, each holding at most `MAX_MEMBERS` members of at most `MAX_MEMBER_BYTES` bytes.
 * ISO 32000-1:2008, 7.5.7 rules out streams, objects whose generation is not zero, the encryption dictionary and an object stream's Length, and requires that a member not consist solely of an object reference.
 * The catalog, the Info dictionary, every stream's indirect Length and nulls are also kept top-level, so a reader can find the root and the extent of every stream without decoding an object stream.
 * So is a value holding a token that is not valid PDF or nested deeper than `MAX_MEMBER_NESTING`, since a reader that parses an object stream as a whole loses every member when it cannot parse one.
 * A value longer than `MAX_MEMBER_BYTES` stays top-level too: that is a rule of what is packed, not a limit on the input, so it throws nothing.
 *
 * Preconditions the caller keeps:
 * - Candidates include every stream the save writes, so that each indirect Length is found.
 * - The output is not linearized: 7.5.7 forbids the linearization dictionary, the document catalog and page objects in the object streams of a linearized file, and page objects are packed here.
 * - The highest object number the file writes, new object streams and the cross-reference stream included, is at most a third of the final file length in bytes, rounded down; qpdf 12.2 ignores higher numbers and loses every member of their streams. A caller that cannot keep this does not pack.
 *
 * InvalidArgumentError refuses, before anything is packed, a `firstNumber` that is not a positive safe integer (`invalid-object-number`) or that is above the largest object number (`object-number-limit`), and a candidate number that is not a positive safe integer (`invalid-object-number`), is not below `firstNumber` (`object-number-in-use`) or is repeated (`duplicate-object-number`).
 * The work is linear in the candidates apart from one sort of them, and at most one stream's members, about 64 KiB, and the value being placed are held at a time.
 */
export const packObjects = (candidates: ReadonlyArray<PackCandidate>, options: PackOptions): PackedObjects =>
  packObjectCandidates(
    candidates,
    options,
    candidate => canPackValue(candidate.value, candidate.generation),
    candidate => indirectLengthNumber(candidate.value),
  );

/** Packs candidates using facts that need neither the value nor its source syntax to stay in memory. */
export const packObjectCandidates = <Candidate extends { readonly objectNumber: number }>(
  candidates: ReadonlyArray<Candidate>,
  options: PackOptions<Candidate>,
  canPack: (candidate: Candidate) => boolean,
  lengthOf: (candidate: Candidate) => number | undefined,
): PackedObjects<Candidate> => {
  validate(candidates, options.firstNumber);
  const kept = keptNumbers(candidates, options.trailer, lengthOf);
  const topLevel: Array<Candidate> = [];
  const builder = new StreamBuilder(options.firstNumber);
  for (const candidate of candidates.toSorted((left, right) => left.objectNumber - right.objectNumber)) {
    if (kept.has(candidate.objectNumber) || !canPack(candidate)) {
      options.exclude?.(candidate);
      topLevel.push(candidate);
      continue;
    }
    const bytes = options.serialize(candidate);
    if (bytes.length > MAX_MEMBER_BYTES) {
      topLevel.push(candidate);
      continue;
    }
    builder.add({ objectNumber: candidate.objectNumber, bytes });
  }
  builder.finish();
  return { streams: builder.streams, entries: builder.entries, topLevel };
};
