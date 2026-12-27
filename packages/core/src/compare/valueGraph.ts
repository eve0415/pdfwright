import type { DocumentInternals } from '../document/documentInternals.ts';
import type { StreamProducer } from '../document/editedObjects.ts';
import type { StreamFilter } from '../filter/decodeStream.ts';
import type { PdfDirectObject, PdfObject } from '../object/pdfObject.ts';
import type { StreamBytes } from '../object/streamBytes.ts';
import type { SpaceComponents } from '../parse/inlineImageData.ts';
import type { DuplicateKeys } from './duplicateKeys.ts';
import type { ValuePath, ValueSummary } from './pdfDifference.ts';
import type { Found, GraphFinding, LinkPlace, PairPlace, Place } from './valuePlace.ts';

import { sameBytes } from '../bytes/compareBytes.ts';
import { inlineSpaceComponents } from '../content/defaultColorSpace.ts';
import { isUnreadableObject } from '../document/unreadableObject.ts';
import { unsupportedFilter } from '../filter/filterPlan.ts';
import { createMd5 } from '../hash/md5.ts';
import { streamMd5 } from '../hash/streamMd5.ts';
import { deepEqual } from '../object/deepEqual.ts';
import { holdsName, LongNameKeys } from '../object/longNameKeys.ts';
import { dictionaryOf, latin1, nameEquals, numberOf, presentValue, referenceKey } from '../object/objectValues.ts';
import { forEachEntry, nullEntriesOf, PdfDictionaryEntries } from '../object/pdfDictionaryEntries.ts';
import { pdfName } from '../object/pdfObject.ts';
import { byteView } from '../object/spanView.ts';
import { sameStreamBytes } from '../object/streamBytes.ts';
import { chargeItems } from '../operation/itemWork.ts';
import { currentMeter } from '../operation/operation.ts';
import { serializeObject } from '../serialize/serializeObject.ts';

import { OperationWalk, sameOperations } from './contentTokens.ts';
import { decodeToImageData } from './decodedStream.ts';
import { duplicateKeys, NO_DUPLICATES, visitUnsharedDuplicates } from './duplicateKeys.ts';
import { followReferences } from './followReferences.ts';
import { untilEdited } from './untilEdited.ts';
import { linkPlace, rootPlace } from './valuePlace.ts';

export interface Mismatch {
  readonly place: Place;
  readonly a: ValueSummary;
  readonly b: ValueSummary;
}

export interface GraphReport {
  readonly mismatch: (mismatch: Mismatch) => void;
  readonly found: (found: GraphFinding) => void;
}

type Value = PdfObject | PdfDirectObject | undefined;

export interface DictionaryPair {
  readonly left: PdfDictionaryEntries;
  readonly right: PdfDictionaryEntries;
  readonly path: ValuePath;
  readonly skip?: ReadonlySet<string>;
}

const pageNumbers = (document: DocumentInternals): Map<string, number> => new Map(document.pages.map((page, index) => [referenceKey(page.reference), index]));

const NONE_SKIPPED: ReadonlySet<string> = new Set<string>();
const STREAM_KEYS = new Set(['Length', 'Filter', 'DecodeParms', 'DL']);
const LENGTH_KEY = new Set(['Length']);
const DATA_COMPARED_ELSEWHERE = new Set(['LastModified']);
const FILTER = pdfName('Filter').bytes;
const DECODE_PARMS = pdfName('DecodeParms').bytes;
const RESOURCES = pdfName('Resources').bytes;
const SUBTYPE = pdfName('Subtype').bytes;
const PATTERN_TYPE = pdfName('PatternType').bytes;
const CHAR_PROCS = 'CharProcs';

interface EncodedDigest {
  readonly length: number;
  readonly digest: Uint8Array;
}

const encodedDigest = (data: StreamBytes, producer: StreamProducer | undefined, storedBytes: StoredBytes): EncodedDigest => {
  if (producer === undefined) {
    storedBytes.read(data.byteLength);
    return { length: data.byteLength, digest: streamMd5(data) };
  }
  const hash = createMd5();
  let length = 0;
  for (const chunk of producer()) {
    hash.update(chunk);
    length += chunk.length;
  }
  return { length, digest: hash.digest() };
};

/** Whether the data of two streams is stored the same. Data compared is counted before it is read, unless the lengths tell it apart. */
export const sameStoredData = (storedBytes: StoredBytes, left: StreamBytes, right: StreamBytes): boolean => {
  if (left !== right && left.byteLength === right.byteLength) {
    storedBytes.read(left.byteLength);
  }
  return sameStreamBytes(left, right);
};

// The stored data of two streams, or what a document will write for one that it produces on save.
const storedData = (
  { a, b, storedBytes }: Pick<GraphContext, 'a' | 'b' | 'storedBytes'>,
  [left, right]: readonly [StreamObject, StreamObject],
): { readonly produced: boolean; readonly a: number; readonly b: number; readonly same: boolean } => {
  const producedA = a.objects.producerFor(left);
  const producedB = b.objects.producerFor(right);
  if (producedA === undefined && producedB === undefined) {
    return { produced: false, a: left.data.byteLength, b: right.data.byteLength, same: sameStoredData(storedBytes, left.data, right.data) };
  }
  const digestA = encodedDigest(left.data, producedA, storedBytes);
  const digestB = encodedDigest(right.data, producedB, storedBytes);
  const same = digestA.length === digestB.length && sameBytes(digestA.digest, digestB.digest);
  return { produced: true, a: digestA.length, b: digestB.length, same };
};

// The characters a summary shows of a longer text, and the longest text it shows whole.
const SUMMARY_CUT = 117;
const SUMMARY_LENGTH = 120;

// The start of a value: at least the first `room.left` characters of its text come from what is kept, as each item, entry and byte of a string or token writes at least one. A name is kept whole, since the serializer refuses one too long to write.
const startOf = (value: PdfDirectObject, room: { left: number }): PdfDirectObject => {
  room.left--;
  if (value.kind === 'string' || value.kind === 'invalid') {
    const bytes = value.bytes.subarray(0, Math.max(0, room.left));
    room.left -= bytes.length;
    return { ...value, bytes };
  }
  if (value.kind === 'array') {
    const items: Array<PdfDirectObject> = [];
    for (let index = 0; index < value.items.length && room.left > 0; index++) {
      items.push(startOf(value.items[index] ?? { kind: 'null' }, room));
    }
    return { kind: 'array', items };
  }
  if (value.kind === 'dictionary') {
    const entries = new PdfDictionaryEntries();
    for (const [key, entry] of value.entries.entries()) {
      if (room.left <= 0) {
        break;
      }
      entries.set(key, startOf(entry, room));
    }
    return { kind: 'dictionary', entries };
  }
  return value;
};

const serializedText = (value: PdfDirectObject): string => {
  try {
    return latin1(serializeObject(startOf(value, { left: SUMMARY_LENGTH + 1 }), { fractionDigits: 6 }));
  } catch {
    // Parsed names that the serializer refuses, such as ones with a null byte, are described by their kind.
    return value.kind;
  }
};

const shortened = (text: string): string => (text.length > SUMMARY_LENGTH ? `${text.slice(0, SUMMARY_CUT)}...` : text);

/** A short description of a value by the bytes it was written with. */
export const summarizeSource = (bytes: Uint8Array): ValueSummary => ({ kind: 'bytes', text: shortened(latin1(bytes.subarray(0, SUMMARY_LENGTH + 1))) });

/** A short description of a value for a difference report. */
export const summarize = (value: Value): ValueSummary => {
  if (value === undefined) {
    return { kind: 'absent', text: '' };
  }
  if (value.kind === 'stream') {
    return { kind: 'stream', text: `stream of ${String(value.data.byteLength)} bytes` };
  }
  return { kind: value.kind, text: shortened(serializedText(value)) };
};

const isNull = (value: Value): value is Extract<Value, { kind: 'null' }> | undefined => value === undefined || value.kind === 'null';

// Scalars compare by value: numbers whether integer or real (ISO 32000-1:2008, 7.3.3, NOTE 2), names, strings and invalid tokens by bytes, strings in either form, and a null the same as an absent value.
const scalarEqual = (left: Value, right: Value): boolean => {
  if (isNull(left) || isNull(right)) {
    return isNull(left) && isNull(right);
  }
  return deepEqual(left, right, 'lenient');
};

// The outcome of a pair whose whole graph compared equal.
const EQUAL: unique symbol = Symbol('equal');

/** The outcomes of pairs compared since the last edit, by what names their values. One that differs is kept as its place, whose component tells how. */
type Outcomes = Map<string, PairPlace | typeof EQUAL>;

/** A pair of values under comparison. */
interface Pair {
  readonly key: string;
  readonly place: PairPlace;
  /** Its position in the order the walk opened pairs. */
  readonly index: number;
  /** The outcomes that were in use when each of its values was read, which an edit made since has put out of use. */
  readonly read: readonly [Outcomes, Outcomes];
  /** How many findings of unfinished components came before it. */
  readonly foundBefore: number;
  /** The lowest index of an unfinished pair that it leads back to. */
  lowest: number;
}

/**
 * What a walk asks of two values:
 * - `value`: whether they mean the same, with stream data compared decoded and page references by position.
 * - `raw`: only whether the data of each stream they lead to, other than through a page, is stored the same, as private application data must survive byte for byte; data is never decoded.
 * - `exact`: whether they are the same in every value they lead to, pages included, as what names a stream's filters must be: each stream by all of its dictionary but Length and by its stored data.
 */
type GraphMode = 'value' | 'raw' | 'exact';

// What a chain of references that comes back to where it started reads as in the `exact` mode: unlike null, which an absent filter also reads as, it names nothing a decoder can apply. No file holds an invalid token of no bytes.
const LOOP: PdfObject = { kind: 'invalid', bytes: new Uint8Array(), reason: 'unknown-keyword' };

/** Names for the values that no object number names, which last as long as the comparison. */
class SiteNames {
  private readonly byValue: WeakMap<object, string> = new WeakMap<object, string>();
  private readonly byPlace: Map<string, string> = new Map<string, string>();
  private readonly placeKeys: LongNameKeys = new LongNameKeys();
  private count = 0;

  private next(): string {
    this.count++;
    return `#${String(this.count)}`;
  }

  /** The name of a direct value a walk starts from, by its identity. */
  ofStart(value: object): string {
    let name = this.byValue.get(value);
    if (name === undefined) {
      name = this.next();
      this.byValue.set(value, name);
    }
    return name;
  }

  /** The name of the direct value under one key of a named value of the first or second document, which names the same value also after the document parsed the object that holds it again, until an edit. */
  within(document: 0 | 1, site: string, key: string | number): string {
    const place = this.placeKeys.keyOf(`${String(document)} ${site}/${String(key)}`);
    let name = this.byPlace.get(place);
    if (name === undefined) {
      name = this.next();
      this.byPlace.set(place, name);
    }
    return name;
  }
}

/**
 * Charges bytes compared or hashed past an allowance of `free` bytes that reading or decoding them has paid for: comparing every one of them once costs less than that did, but any number of pairs can hold the same one (CWE-770).
 */
export class StoredBytes {
  private free: number;

  constructor(free: number) {
    this.free = free;
  }

  read(count: number): void {
    const paid = Math.max(0, count - this.free);
    this.free = Math.max(0, this.free - count);
    if (paid > 0) {
      currentMeter().charge(paid);
    }
  }
}

/** What every value graph of one comparison shares: the documents, where their pages are, and the pairs already compared. */
export interface GraphContext {
  readonly a: DocumentInternals;
  readonly b: DocumentInternals;
  readonly pagesA: ReadonlyMap<string, number>;
  readonly pagesB: ReadonlyMap<string, number>;
  /** The outcomes in each mode of the pairs compared since either document was last edited, so that an object many pages share is compared once. */
  readonly outcomes: () => Readonly<Record<GraphMode, Outcomes>>;
  /** The pairs of content streams found stored the same since either document was last edited, by the references to them, so that a stream many pages share is compared once. */
  readonly storedContent: () => Set<string>;
  readonly sites: SiteNames;
  /** Counts the strings, names, dictionary keys and stream data compared or hashed as stored, free up to the length of both files. */
  readonly storedBytes: StoredBytes;
}

export const graphContext = (a: DocumentInternals, b: DocumentInternals): GraphContext => ({
  a,
  b,
  pagesA: pageNumbers(a),
  pagesB: pageNumbers(b),
  outcomes: untilEdited([a.objects, b.objects], () => ({ value: new Map(), raw: new Map(), exact: new Map() })),
  storedContent: untilEdited([a.objects, b.objects], () => new Set<string>()),
  sites: new SiteNames(),
  storedBytes: new StoredBytes(a.objects.store.source.length + b.objects.store.source.length),
});

type StreamObject = Extract<PdfObject, { kind: 'stream' }>;

// The components of the spaces that inline images of a form or tiling pattern name in its own Resources (ISO 32000-1:2008, 7.8.3 and 8.9.7).
const ownSpaceComponents = ({ objects }: DocumentInternals, stream: StreamObject): SpaceComponents =>
  inlineSpaceComponents(
    value => objects.deref(value),
    () => dictionaryOf(objects.deref(stream.dictionary.get(RESOURCES))),
  );

interface EntryPair {
  readonly left: PdfDictionaryEntries;
  readonly right: PdfDictionaryEntries;
  readonly place: Place;
  readonly skip?: ReadonlySet<string>;
  /** The role of the value under a key. */
  readonly roleOf?: ((key: string) => Role | undefined) | undefined;
}

/** What a value is only by where it is: a Type 3 font's CharProcs dictionary, or a glyph procedure in one; an owner's PieceInfo, or the data dictionary of an application in one, whose LastModified is left out. */
type Role = 'glyphs' | 'glyph' | 'pieceInfo' | 'pieceData';

type Task =
  | { readonly kind: 'compare'; readonly left: Value; readonly right: Value; readonly place: Place; readonly role?: Role | undefined }
  | { readonly kind: 'data'; readonly left: StreamObject; readonly right: StreamObject; readonly place: Place; readonly role: Role | undefined }
  | { readonly kind: 'close' };

const UNREADABLE = Symbol('unreadable');

// The entries of a dictionary that a walk goes through, null ones included.
const entryCount = (entries: PdfDictionaryEntries): number => entries.size + nullEntriesOf(entries);

const isContainer = (value: Value): value is Extract<PdfDirectObject, { kind: 'array' | 'dictionary' }> =>
  value?.kind === 'array' || value?.kind === 'dictionary';

/** The findings of a pair compared by an earlier walk, or on another way of this one, being reported again. */
interface Visit {
  readonly entry: PairPlace;
  /** Where the walk met the pair. */
  readonly from: Place;
  next: number;
}

/**
 * Compares two value graphs after resolving references, never by object number; dictionaries compare as key sets with null values absent.
 * Each pair of values of which one at least is an indirect object is compared once in a comparison, which ends cycles: a pair already under comparison counts as equal, and pairs that lead to each other are finished together, by Tarjan's algorithm for strongly connected components.
 * Every walk that reaches a difference reports it once, so each page that shares an object with others reports the differences in it, from what the first of them found.
 * The walk keeps its own work list, so deep reference chains such as long outlines need no call stack.
 */
export class ValueGraph {
  private readonly context: GraphContext;
  private readonly report: GraphReport;
  private readonly mode: GraphMode;
  private readonly tasks: Array<Task> = [];
  /** The pairs being compared, innermost last. */
  private readonly open: Array<Pair> = [];
  /** The pairs of components not finished, in the order they were opened. */
  private readonly unfinished: Array<Pair> = [];
  /** The unfinished pairs by their keys, whatever has been edited since they were opened, so that a cycle ends. */
  private readonly unfinishedByKey = new Map<string, Pair>();
  /** What the unfinished pairs lead to that differs. */
  private readonly found: Array<Found> = [];
  /** The components whose findings this walk has reported. */
  private readonly reported = new Set<object>();
  private opened = 0;
  /** What names the values this walk started from. */
  private start: readonly [string, string] = ['', ''];

  constructor(context: GraphContext, report: GraphReport, mode: GraphMode = 'value') {
    this.context = context;
    this.mode = mode;
    this.report = report;
  }

  compare(left: Value, right: Value, path: ValuePath, role?: Role): void {
    const { sites } = this.context;
    this.start = [isContainer(left) ? sites.ofStart(left) : '', isContainer(right) ? sites.ofStart(right) : ''];
    this.tasks.push({ kind: 'compare', left, right, place: rootPlace(path), role });
    this.run();
  }

  /** Compares two dictionaries entry by entry, leaving out keys listed in `skip`. */
  entries({ left, right, path, skip }: DictionaryPair): void {
    this.start = [this.context.sites.ofStart(left), this.context.sites.ofStart(right)];
    this.pushEntries({ left, right, place: rootPlace(path), ...(skip === undefined ? null : { skip }) });
    this.run();
  }

  private run(): void {
    for (let task = this.tasks.pop(); task !== undefined; task = this.tasks.pop()) {
      if (task.kind === 'close') {
        this.close();
      } else if (task.kind === 'data') {
        this.data([task.left, task.right], task.place, task.role);
      } else {
        this.step([task.left, task.right], task.place, task.role);
      }
    }
  }

  // Entries are pushed in reverse so that they are compared, and reported, in order.
  private pushEntries({ left, right, place, skip = NONE_SKIPPED, roleOf }: EntryPair): void {
    chargeItems(Math.max(entryCount(left), entryCount(right)));
    const tasks: Array<Task> = [];
    const add = (key: Uint8Array, pair: { readonly left: Value; readonly right: Value }): void => {
      const name = latin1(key);
      if (!holdsName(skip, name)) {
        tasks.push({ kind: 'compare', ...pair, place: linkPlace(place, name), role: roleOf?.(name) });
      }
    };
    const { storedBytes } = this.context;
    forEachEntry(left, (key, value) => {
      storedBytes.read(key.length);
      add(key, { left: value, right: right.get(key) });
    });
    forEachEntry(right, (key, value) => {
      storedBytes.read(key.length);
      if (left.get(key) === undefined) {
        add(key, { left: undefined, right: value });
      }
    });
    for (let task = tasks.pop(); task !== undefined; task = tasks.pop()) {
      this.tasks.push(task);
    }
  }

  // Pages are compared page by page elsewhere, so a reference to a page, from an outline, an annotation or the structure tree, compares by the page's position.
  private samePage(left: Value, right: Value, place: Place): boolean {
    const pageA = left?.kind === 'reference' ? this.context.pagesA.get(referenceKey(left)) : undefined;
    const pageB = right?.kind === 'reference' ? this.context.pagesB.get(referenceKey(right)) : undefined;
    if (pageA === undefined && pageB === undefined) {
      return false;
    }
    if (pageA !== pageB) {
      const summary = (page: number | undefined, value: Value): ValueSummary =>
        page === undefined ? summarize(value) : { kind: 'page', text: `page ${String(page)}` };
      this.mismatch({ place, a: summary(pageA, left), b: summary(pageB, right) });
    }
    return true;
  }

  private mismatch(mismatch: Mismatch): void {
    if (this.mode !== 'raw') {
      this.find({ kind: 'mismatch', ...mismatch });
    }
  }

  // Reports a finding, and keeps it for the pairs being compared.
  private find(found: Exclude<Found, { kind: 'pair' }>): void {
    if (this.open.length > 0) {
      this.found.push(found);
    }
    this.tell(found, found.place);
  }

  private tell(found: Exclude<Found, { kind: 'pair' }>, place: Place): void {
    if (found.kind === 'mismatch') {
      this.report.mismatch({ place, a: found.a, b: found.b });
    } else {
      this.report.found({ ...found, place });
    }
  }

  // What names a value in its document: an object number, or for a direct array or dictionary where it is written.
  private site(document: 0 | 1, value: Value, place: Place): string | undefined {
    if (value?.kind === 'reference') {
      return referenceKey(value);
    }
    if (!isContainer(value)) {
      return undefined;
    }
    return place.kind === 'link' ? this.context.sites.within(document, this.holder(document, place.parent), place.key) : this.holder(document, place);
  }

  // What names the array or dictionary at a place. A direct one is named by the name of what holds it and one key, and its place keeps the name for everything else within it, so no name grows with the length of the path to it and each value on the path is named once (CWE-770).
  private holder(document: 0 | 1, place: Place): string {
    const unnamed: Array<LinkPlace> = [];
    let at = place;
    while (at.kind === 'link' && at.sites?.[document] === undefined) {
      unnamed.push(at);
      at = at.parent;
    }
    let site = (at.kind === 'link' || at.kind === 'pair' ? at.sites : this.start)?.[document] ?? '';
    for (let link = unnamed.pop(); link !== undefined; link = unnamed.pop()) {
      site = this.context.sites.within(document, site, link.key);
      link.sites ??= [undefined, undefined];
      link.sites[document] = site;
    }
    return site;
  }

  // What names both values of a pair that more than one place can lead to: one with an indirect object, or two direct values a walk starts from, such as Resources that pages inherit. Any other two direct values are compared only with the pair that holds them.
  private sites(left: Value, right: Value, place: Place): readonly [string, string] | undefined {
    if (left?.kind !== 'reference' && right?.kind !== 'reference' && place.kind !== 'root') {
      return undefined;
    }
    const a = this.site(0, left, place);
    const b = this.site(1, right, place);
    return a === undefined || b === undefined ? undefined : [a, b];
  }

  // The outcomes in use when each of two values met now was read: what a reference names is read only now, and a direct value was read with the innermost open pair. One that no open pair holds is named after a value the walk started from, by the identity of that value, so no edit changes what its name means.
  private readWith([left, right]: readonly [Value, Value], outcomes: Outcomes): Pair['read'] {
    const [leftHolder, rightHolder] = this.open.at(-1)?.read ?? [outcomes, outcomes];
    return [left?.kind === 'reference' ? outcomes : leftHolder, right?.kind === 'reference' ? outcomes : rightHolder];
  }

  // The place from which to compare a pair, or undefined when it needs no comparing; a pair that many places can lead to is opened, and closed once everything it leads to has been compared.
  private enter([left, right]: readonly [Value, Value], place: Place, role: Role | undefined): Place | undefined {
    const sites = this.sites(left, right, place);
    if (sites === undefined) {
      return place;
    }
    const outcomes = this.context.outcomes()[this.mode];
    const read = this.readWith([left, right], outcomes);
    // The name of a direct value says only where it is written, so a value read there before an edit is told from the one there now.
    // A stream is compared as content in one role and by its bytes in another, and a dictionary with its LastModified or without it.
    const key = [...sites.map((site, side) => (read[side] === outcomes ? site : `~${site}`)), role].join('|');
    const unfinished = this.unfinishedByKey.get(key);
    if (unfinished !== undefined) {
      this.leadsBack(place, unfinished, unfinished.index);
      return undefined;
    }
    const known = outcomes.get(key);
    if (known === EQUAL) {
      return undefined;
    }
    if (known !== undefined) {
      this.meet(known, place);
      return undefined;
    }
    const pair: Pair = {
      key,
      place: { kind: 'pair', from: place, sites, up: undefined, component: undefined },
      index: this.opened,
      read,
      foundBefore: this.found.length,
      lowest: this.opened,
    };
    this.opened++;
    this.open.push(pair);
    this.unfinished.push(pair);
    this.unfinishedByKey.set(key, pair);
    this.tasks.push({ kind: 'close' });
    return pair.place;
  }

  // A pair compared already and found to differ.
  private meet(pair: PairPlace, place: Place): void {
    if (this.open.length > 0) {
      this.found.push({ kind: 'pair', place, to: pair });
    }
    this.again(pair, place);
  }

  // Notes that the innermost open pair leads, by a place within it, to a pair that leads back to the unfinished one opened as `lowest`.
  private leadsBack(place: Place, to: Pair, lowest: number): void {
    const top = this.open.at(-1);
    if (top !== undefined && lowest < top.lowest) {
      top.lowest = lowest;
      top.place.up = { place, to: to.place };
    }
  }

  // Reports what a pair leads to that this walk has not reported yet, in the order it was found.
  private again(pair: PairPlace, place: Place): void {
    const visits: Array<Visit> = [];
    const visit = (entry: PairPlace, from: Place): void => {
      if (entry.component !== undefined && !this.reported.has(entry.component)) {
        this.reported.add(entry.component);
        chargeItems(entry.component.found.length);
        visits.push({ entry, from, next: 0 });
      }
    };
    visit(pair, place);
    for (let top = visits.at(-1); top !== undefined; top = visits.at(-1)) {
      const { entry, from } = top;
      const found = entry.component?.found[top.next];
      top.next++;
      if (found === undefined) {
        visits.pop();
        continue;
      }
      const at: Place = { kind: 'again', from, entry, to: found.place };
      if (found.kind === 'pair') {
        visit(found.to, at);
      } else {
        this.tell(found, at);
      }
    }
  }

  private close(): void {
    const pair = this.open.pop();
    if (pair === undefined) {
      return;
    }
    if (pair.lowest < pair.index) {
      this.leadsBack(pair.place.from, pair, pair.lowest);
      return;
    }
    // The pairs opened since the first pair of the component that are not finished yet are the component.
    const component = { found: this.found.splice(pair.foundBefore) };
    const equal = component.found.length === 0;
    const outcomes = this.context.outcomes()[this.mode];
    // What was read before an edit says nothing about the values now, so its pairs are compared again where they are next met. Every other pair of the component was opened within this one, so none of its values was read before both of this one's.
    const current = pair.read.every(kept => kept === outcomes);
    for (let member = this.unfinished.pop(); member !== undefined; member = member === pair ? undefined : this.unfinished.pop()) {
      this.unfinishedByKey.delete(member.key);
      if (!equal) {
        member.place.component = component;
      }
      if (current) {
        outcomes.set(member.key, equal ? EQUAL : member.place);
      }
    }
    if (equal) {
      return;
    }
    this.reported.add(component);
    if (this.open.length > 0) {
      this.found.push({ kind: 'pair', place: pair.place.from, to: pair.place });
    }
  }

  // A reference to a missing object reads as null (ISO 32000-1:2008, 7.3.10), which compares the same as a direct null or an absent value; an object that cannot be parsed is reported.
  private resolve(side: 'a' | 'b', value: Value, place: Place): Value | typeof UNREADABLE {
    if (value?.kind !== 'reference') {
      return value;
    }
    try {
      return presentValue(followReferences(this.context[side].objects, value, this.mode === 'exact' ? LOOP : undefined));
    } catch (error: unknown) {
      if (!isUnreadableObject(error)) {
        throw error;
      }
      // The comparison by value reports it; the comparison by stored bytes walks the same objects.
      if (this.mode !== 'raw') {
        this.find({ kind: 'undecodable', place, document: side, reason: error.message });
      }
      return UNREADABLE;
    }
  }

  private step([left, right]: readonly [Value, Value], at: Place, role: Role | undefined): void {
    if (this.mode !== 'exact' && this.samePage(left, right, at)) {
      return;
    }
    const place = this.enter([left, right], at, role);
    if (place === undefined) {
      return;
    }
    const a = this.resolve('a', left, place);
    const b = this.resolve('b', right, place);
    if (a === UNREADABLE || b === UNREADABLE) {
      return;
    }
    if (this.mode === 'value') {
      this.duplicates(left, right, place);
    }
    if (a?.kind === 'dictionary' && b?.kind === 'dictionary') {
      const skip = role === 'pieceData' ? DATA_COMPARED_ELSEWHERE : NONE_SKIPPED;
      this.pushEntries({ left: a.entries, right: b.entries, place, skip, roleOf: this.rolesIn(a.entries, role) });
    } else if (a?.kind === 'array' && b?.kind === 'array') {
      this.items([a.items, b.items], place);
    } else if (a?.kind === 'stream' && b?.kind === 'stream') {
      // Streams compare by dictionary, apart from the keys that describe the encoding unless the mode asks for them, then by data.
      this.tasks.push({ kind: 'data', left: a, right: b, place, role });
      this.pushEntries({ left: a.dictionary, right: b.dictionary, place, skip: this.mode === 'exact' ? LENGTH_KEY : STREAM_KEYS });
    } else if (!this.sameScalar(a, b)) {
      this.mismatch({ place, a: summarize(a), b: summarize(b) });
    }
  }

  // The roles of a dictionary's entries: the CharProcs of a Type 3 font hold its glyph procedures (ISO 32000-1:2008, 9.6.5, Table 112), and a PieceInfo holds the data dictionary of each application (14.5, Table 318).
  private rolesIn(entries: PdfDictionaryEntries, role: Role | undefined): ((key: string) => Role | undefined) | undefined {
    if (role === 'glyphs') {
      return () => 'glyph';
    }
    if (role === 'pieceInfo') {
      return () => 'pieceData';
    }
    return nameEquals(this.readable('a', entries.get(SUBTYPE)), 'Type3') ? key => (key === CHAR_PROCS ? 'glyphs' : undefined) : undefined;
  }

  // Whether a stream's data is a content stream: a form's (ISO 32000-1:2008, 8.10.1), a tiling pattern's (8.7.3.1) or a glyph procedure's (9.6.5).
  private isContent(side: 'a' | 'b', stream: StreamObject, role: Role | undefined): boolean {
    return (
      role === 'glyph' ||
      nameEquals(this.readable(side, stream.dictionary.get(SUBTYPE)), 'Form') ||
      numberOf(this.readable(side, stream.dictionary.get(PATTERN_TYPE))) === 1
    );
  }

  // A value that tells what holds it; one that cannot be parsed tells nothing, and is reported where it is compared.
  private readable(side: 'a' | 'b', value: PdfDirectObject | undefined): PdfObject | undefined {
    try {
      return this.context[side].objects.deref(value);
    } catch (error: unknown) {
      if (isUnreadableObject(error)) {
        return undefined;
      }
      throw error;
    }
  }

  private sameScalar(left: Value, right: Value): boolean {
    if (left !== undefined && right !== undefined && 'bytes' in left && 'bytes' in right && left.bytes.length === right.bytes.length) {
      this.context.storedBytes.read(left.bytes.length);
    }
    return scalarEqual(left, right);
  }

  // Readers disagree about which value a key held more than once has, so a duplicate in one document only is a difference (ISO 32000-1:2008, 7.3.7).
  private duplicates(left: Value, right: Value, place: Place): void {
    const held = (document: DocumentInternals, value: Value): DuplicateKeys =>
      value?.kind === 'reference' ? duplicateKeys(document, value.objectNumber) : NO_DUPLICATES;
    const duplicates = [held(this.context.a, left), held(this.context.b, right)] as const;
    visitUnsharedDuplicates(place, duplicates, (at, key, document) => {
      this.find({ kind: 'ambiguous-duplicate-key', place: at, key, document });
    });
  }

  private items([left, right]: readonly [ReadonlyArray<PdfDirectObject>, ReadonlyArray<PdfDirectObject>], place: Place): void {
    if (left.length !== right.length) {
      this.mismatch({
        place,
        a: { kind: 'array', text: `${String(left.length)} items` },
        b: { kind: 'array', text: `${String(right.length)} items` },
      });
      return;
    }
    chargeItems(left.length);
    // Pushed one at a time, in reverse, since a call takes only so many arguments.
    for (let index = left.length - 1; index >= 0; index--) {
      this.tasks.push({ kind: 'compare', left: left[index], right: right[index], place: linkPlace(place, index) });
    }
  }

  // Stream data is equal as raw bytes under the same resolved filters, else as decoded bytes, or operation by operation where both are content streams.
  private data([left, right]: readonly [StreamObject, StreamObject], place: Place, role: Role | undefined): void {
    const { a, b } = this.context;
    const mismatch = (lengthA: number, lengthB: number, bytes: string): void => {
      this.find({
        kind: 'mismatch',
        place,
        a: { kind: 'stream', text: `${String(lengthA)} ${bytes}` },
        b: { kind: 'stream', text: `${String(lengthB)} ${bytes}` },
      });
    };
    const undecodable = (document: 'a' | 'b', reason: string): void => {
      this.find({ kind: 'undecodable', place, document, reason });
    };
    const stored = storedData(this.context, [left, right]);
    // In the `exact` mode the filters are entries of the dictionaries, compared with them: asking `sameEncoding` here would take a call for each stream nested in another's parameters.
    if (stored.same && (this.mode === 'exact' || sameEncoding(this.context, [left, right]))) {
      return;
    }
    // Data a document produces on save has no decoded form to compare.
    if (this.mode !== 'value' || stored.produced) {
      mismatch(stored.a, stored.b, 'stored bytes');
      return;
    }
    const decodedA = decodeToImageData(a, left);
    const decodedB = decodeToImageData(b, right);
    if (!decodedA.ok) {
      undecodable('a', decodedA.reason);
    }
    if (!decodedB.ok) {
      undecodable('b', decodedB.reason);
    }
    if (!decodedA.ok || !decodedB.ok) {
      return;
    }
    const [imageA] = decodedA.remainingFilters;
    const [imageB] = decodedB.remainingFilters;
    // Image data that is still encoded the same way in both documents compares as encoded; encoded otherwise, it may still be the same image, which only decoding it could tell.
    if ((imageA !== undefined || imageB !== undefined) && !sameFilters(this.context, [decodedA.remainingFilters, decodedB.remainingFilters])) {
      if (imageA !== undefined) {
        undecodable('a', unsupportedFilter(imageA.name).message);
      }
      if (imageB !== undefined) {
        undecodable('b', unsupportedFilter(imageB.name).message);
      }
      return;
    }
    if (sameStreamBytes(decodedA.data, decodedB.data)) {
      return;
    }
    if (imageA === undefined && this.isContent('a', left, role) && this.isContent('b', right, role)) {
      const walkA = new OperationWalk({ bytes: byteView(decodedA.data), components: ownSpaceComponents(a, left) }, a.maxNesting);
      const walkB = new OperationWalk({ bytes: byteView(decodedB.data), components: ownSpaceComponents(b, right) }, b.maxNesting);
      const same = sameOperations(walkA, walkB);
      if (walkA.error !== undefined) {
        undecodable('a', walkA.error);
      }
      if (walkB.error !== undefined) {
        undecodable('b', walkB.error);
      }
      if (same || walkA.error !== undefined || walkB.error !== undefined) {
        return;
      }
    }
    mismatch(decodedA.data.byteLength, decodedB.data.byteLength, imageA === undefined ? 'decoded bytes' : 'encoded bytes');
  }
}

/** Whether each pair of values is the same in every value it leads to, however the documents number, order or spell them: numbers by value, names and strings by bytes, dictionaries by key with null entries absent, and streams by all of their dictionary but Length and by their stored data. A value that leads to an object that cannot be read is not the same as any. */
export const sameValues = (context: GraphContext, pairs: ReadonlyArray<readonly [Value, Value]>): boolean => {
  let same = true;
  const differ = (): void => {
    same = false;
  };
  const graph = new ValueGraph(context, { mismatch: differ, found: differ }, 'exact');
  for (const [left, right] of pairs) {
    graph.compare(left, right, []);
  }
  return same;
};

/** Whether two streams' data is encoded with the same filters and parameters (ISO 32000-1:2008, 7.3.8.2, Table 5). */
export const sameEncoding = (context: GraphContext, [left, right]: readonly [StreamObject, StreamObject]): boolean =>
  sameValues(context, [
    [left.dictionary.get(FILTER), right.dictionary.get(FILTER)],
    [left.dictionary.get(DECODE_PARMS), right.dictionary.get(DECODE_PARMS)],
  ]);

const parametersValue = (parameters: PdfDictionaryEntries | undefined): PdfDirectObject | undefined =>
  parameters === undefined ? undefined : { kind: 'dictionary', entries: parameters };

const sameFilters = (context: GraphContext, [left, right]: readonly [ReadonlyArray<StreamFilter>, ReadonlyArray<StreamFilter>]): boolean =>
  left.length === right.length &&
  left.every((filter, index) => filter.name === right[index]?.name) &&
  sameValues(
    context,
    left.map((filter, index) => [parametersValue(filter.parameters), parametersValue(right[index]?.parameters)]),
  );
