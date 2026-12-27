import type { ElasticCount } from '../error/heldCount.ts';
import type { PdfReference } from '../object/pdfObject.ts';
import type { EditedObjects } from './editedObjects.ts';
import type { PageEntry, TreeNode } from './pageTree.ts';

import { allocate } from '../error/allocation.ts';
import { GenerationMismatchError } from '../error/generationMismatchError.ts';
import { ElasticHolding } from '../error/heldCount.ts';
import { ParseError } from '../error/parseError.ts';
import { dictionaryOf, referenceKey } from '../object/objectValues.ts';
import { pdfName } from '../object/pdfObject.ts';
import { chargeItems } from '../operation/itemWork.ts';
import { currentMeter, operationSpent, optionalCurrentMeter } from '../operation/operation.ts';
import { MAX_OBJECT_NUMBER } from '../xref/xrefSection.ts';

/** The resource dictionary categories of ISO 32000-1:2008, 7.8.3, Table 33 that map names to resources. */
export type ResourceCategory = 'ExtGState' | 'ColorSpace' | 'Pattern' | 'Shading' | 'XObject' | 'Font' | 'Properties';

/** Every resource category, in the order of Table 33. */
export const RESOURCE_CATEGORIES: ReadonlyArray<ResourceCategory> = ['ExtGState', 'ColorSpace', 'Pattern', 'Shading', 'XObject', 'Font', 'Properties'];
const CATEGORY_KEYS = RESOURCE_CATEGORIES.map(category => pdfName(category).bytes);

const RESOURCES = pdfName('Resources').bytes;

// What a page reaches: an object in a role, a category's being its index in RESOURCE_CATEGORIES. A key is a number for an object number an object can have, at generation 0, and a string for any other reference.
type Key = number | string;
const ROLES = 16;
const RESOURCES_ROLE = 7;
// The object a page's own Resources names where it reaches nothing as one, being missing or damaged, but a change of it can change what the page reaches.
const READ_ROLE = 8;
const DAMAGED_ROLE = 9;
// The objects the page tree nodes were read from, a change of which has every page read again.
const NODE_ROLE = 10;
// The Resources objects that do not parse, each parsed once however many pages name it.
const FAILED_ROLE = 11;

const isNumber = (objectNumber: number): boolean => objectNumber > 0 && objectNumber <= MAX_OBJECT_NUMBER;
const numberKey = (role: number, objectNumber: number): number => objectNumber * ROLES + role;
const keyOf = (role: number, reference: PdfReference): Key =>
  reference.generation === 0 && isNumber(reference.objectNumber) ? numberKey(role, reference.objectNumber) : `${String(role)} ${referenceKey(reference)}`;
const roleOf = (key: number): number => key % ROLES;
const objectOf = (key: number): number => Math.floor(key / ROLES);

const NOTHING: ReadonlyArray<Key> = [];
// What a page whose Resources does not parse reaches.
const DAMAGED: ReadonlyArray<Key> = [numberKey(DAMAGED_ROLE, 1)];

// The page tree nodes remembered at most, more than the levels of most trees.
const MAX_NODES = 64;

// What the table's own maps, a typed array beside its elements, a map entry, the list of the string keys of a page that reaches any, one of those keys and a page tree node are each counted at. Measured on Node 26 on 4,000 to 7,000 pages, the whole held 0.6 to 1 of the count.
const TABLE_BYTES = 2048;
const ARRAY_BYTES = 200;
const ENTRY_BYTES = 56;
const LIST_BYTES = 104;
const STRING_BYTES = 96;
const NODE_BYTES = 160;

// The numbers whose bits one word of a KeySet holds.
const WORD = 32;

const wordOf = (key: number): number => numberKey(roleOf(key), Math.floor(objectOf(key) / WORD));
const bitOf = (key: number): number => 1 << (objectOf(key) % WORD);

// A set of number keys, in a map entry for every 32 object numbers of a role that has one of them, since the pages of most documents name objects whose numbers follow one another.
class KeySet {
  private readonly words = new Map<number, number>();

  /** The map entries the set takes. */
  get size(): number {
    return this.words.size;
  }

  has(key: number): boolean {
    return ((this.words.get(wordOf(key)) ?? 0) & bitOf(key)) !== 0;
  }

  add(key: number): void {
    const word = wordOf(key);
    this.words.set(word, (this.words.get(word) ?? 0) | bitOf(key));
  }

  delete(key: number): void {
    const word = wordOf(key);
    const left = (this.words.get(word) ?? 0) & ~bitOf(key);
    if (left === 0) {
      this.words.delete(word);
    } else {
      this.words.set(word, left);
    }
  }

  clear(): void {
    this.words.clear();
  }
}

// The bytes the running operation has processed and asked a RandomAccessSource for, 0 outside one.
const spent = (): number => {
  if (optionalCurrentMeter() === undefined) {
    return 0;
  }
  const { processedBytes, sourceReadBytes } = operationSpent();
  return processedBytes + sourceReadBytes;
};

const samePage = (left: PageEntry, right: PageEntry): boolean => left.reference.objectNumber === right.reference.objectNumber;

/**
 * How many pages of a document reach each indirect Resources object and each indirect category object of one, for telling whether an object may be changed in place for one page (ISO 32000-1:2008, 7.8.3).
 * A question reads pages, in the document's order, only until it finds one that shares the object, and each page read is kept, so that the questions of a document's pages, asked in any order, together read each page once; an edit has the pages that read the edited object read again at the next question.
 * Of a page it keeps only the numbers of the objects it reaches, and of an object only how many pages reach it, so that the whole takes less than the document's cross-reference index for most documents.
 * Under the count of a bounded call (`holdIn`) the table is kept whole or not at all: a question asked while it does not fit reads every page up to one that shares the object, and keeps none.
 */
export class ResourceSharing {
  private readonly objects: EditedObjects;
  private readonly pages: ReadonlyArray<PageEntry>;
  // How many of the document's first pages are kept.
  private kept = 0;
  // The places of the pages in `pages`, in the order of their object numbers; made when a page is first looked up.
  private byNumber: Uint32Array | undefined;
  // For each role a page kept reaches an object in, the number of that object for each page, 0 for none; and the string keys of each page kept that reaches any.
  private readonly columns = new Map<number, Uint32Array>();
  private readonly strings = new Map<number, ReadonlyArray<string>>();
  private stringBytes = 0;
  // The number keys that one page kept reaches, with the keys of NODE_ROLE and FAILED_ROLE; and how many pages kept reach each key that several do, or that is a string.
  private readonly marks = new KeySet();
  private readonly counts = new Map<Key, number>();
  // What the nodes read last give the pages under them.
  private readonly nodes = new Map<TreeNode, ReadonlyArray<Key> | undefined>();
  // Has other holders of the call running drop so many bytes, or nothing, returning false, where they cannot.
  private claim: (bytes: number) => boolean = () => false;
  private readonly holding = new ElasticHolding(
    () => this.heldBytes,
    limit => {
      const past = this.heldBytes - limit;
      if (past > 0 && (this.idle || !this.claim(past))) {
        this.forget();
      }
    },
  );
  private asking = false;
  // The page asked about last.
  private last: PageEntry | undefined;
  // The object revision the pages were read at.
  private revision: number;
  // The bytes spent on reading the pages kept, those that the calls the table was held in, but for the one running, spent since the last question, and what the operation had spent when that call, or the last question in it, began to count.
  private cost = 0;
  private unasked = 0;
  private since = 0;

  constructor(objects: EditedObjects, pages: ReadonlyArray<PageEntry>) {
    this.objects = objects;
    this.pages = pages;
    this.revision = objects.objectRevision;
  }

  /** The bytes what the table keeps is counted at. */
  get heldBytes(): number {
    const arrays = this.columns.size + (this.byNumber === undefined ? 0 : 1);
    return (
      (this.kept === 0 ? 0 : TABLE_BYTES) +
      arrays * (ARRAY_BYTES + Uint32Array.BYTES_PER_ELEMENT * this.pages.length) +
      ENTRY_BYTES * (this.marks.size + this.counts.size) +
      this.stringBytes +
      NODE_BYTES * this.nodes.size
    );
  }

  /** Whether every page is kept. */
  get whole(): boolean {
    return this.kept === this.pages.length;
  }

  /**
   * Whether the calls the table was held in have spent as much since the last question as reading the pages kept took, and it gives its room to a holder that needs it.
   * So a loop that edits a page and then reads it keeps the table, however full the caches are, while calls that only read lose to it about what one reading of the pages costs at most.
   */
  get idle(): boolean {
    return !this.asking && this.unasked + spent() - this.since >= this.cost;
  }

  /**
   * Takes the bytes of what the table keeps through `count`, the call's count of what it holds, until the function returned is called, forgetting it when it does not fit.
   * Unless it is idle, `claim` is first asked to have other holders drop the bytes that do not fit; it has them drop nothing and returns false where they cannot.
   */
  holdIn(count: ElasticCount, claim: (bytes: number) => boolean): () => void {
    const previous = this.claim;
    this.claim = claim;
    this.since = spent();
    const release = this.holding.holdIn(count);
    return () => {
      this.unasked += Math.max(0, spent() - this.since);
      this.since = spent();
      this.claim = previous;
      release();
    };
  }

  /** Forgets the table, for another holder that needs the room, such as one that counts the objects a question reads. */
  dropHeld(): void {
    this.holding.drop(() => {
      this.forget();
    });
  }

  /** Whether a page other than `page` has the object `reference` names as its Resources, own or inherited. */
  resources(page: PageEntry, reference: PdfReference): boolean {
    return this.reachedByAnother(page, [keyOf(RESOURCES_ROLE, reference)]);
  }

  /** Whether a page other than `page` has the object `reference` names as the `category` of its Resources, or may have it. */
  category(page: PageEntry, category: ResourceCategory, reference: PdfReference): boolean {
    // Resources that do not parse may still name a category object of the file, so it is treated as shared and copied rather than changed; they cannot name an object added since loading, such as that copy. The same goes for a category Table 33 does not have, which only a caller without type checking can ask about.
    const unknown = !this.objects.added(reference.objectNumber);
    const role = RESOURCE_CATEGORIES.indexOf(category);
    return role === -1 ? unknown : this.reachedByAnother(page, [keyOf(role, reference), ...(unknown ? DAMAGED : [])]);
  }

  // Whether a page other than `page` reaches one of `keys`.
  private reachedByAnother(page: PageEntry, keys: ReadonlyArray<Key>): boolean {
    if (this.asking) {
      // A question that a caller's shouldStop asks while another reads the pages leaves the table to that one.
      return this.pages.some(other => !samePage(other, page) && this.reachesOne(this.read(other), keys));
    }
    this.asking = true;
    try {
      this.update(page);
      return this.answer(page, keys);
    } catch (error: unknown) {
      // A call that ends in an error gives back the warnings it reported, so what it read is read again.
      this.forget();
      throw error;
    } finally {
      this.last = page;
      this.unasked = 0;
      this.since = spent();
      this.holding.settle();
      this.asking = false;
    }
  }

  private answer(page: PageEntry, keys: ReadonlyArray<Key>): boolean {
    const own = this.kept === 0 ? undefined : this.placeOf(page.reference.objectNumber);
    let found = keys.some(key => this.keptBeside(own, key));
    for (let place = this.kept; !found && place < this.pages.length; place++) {
      const other = this.pages[place];
      if (other === undefined) {
        break;
      }
      const before = spent();
      const reach = this.read(other);
      // The reading can have had the pages before this one dropped, or they did not fit.
      if (place === this.kept) {
        this.enter(place, reach);
        this.kept++;
        this.cost += spent() - before;
      }
      this.holding.settle();
      found = !samePage(other, page) && this.reachesOne(reach, keys);
    }
    return found;
  }

  private reachesOne(reach: ReadonlyArray<Key>, keys: ReadonlyArray<Key>): boolean {
    return keys.some(key => reach.includes(key));
  }

  // Whether a page kept other than the one at the place `own` reaches `key`.
  private keptBeside(own: number | undefined, key: Key): boolean {
    const count = this.countOf(key);
    return count > 1 || (count === 1 && (own === undefined || !this.reaches(own, key)));
  }

  private reaches(place: number, key: Key): boolean {
    return typeof key === 'number' ? this.columns.get(roleOf(key))?.[place] === objectOf(key) : this.strings.get(place)?.includes(key) === true;
  }

  // The place in `pages` of the page whose object number is `objectNumber`, or undefined when no page has it.
  private placeOf(objectNumber: number): number | undefined {
    const { pages } = this;
    const numberAt = (place: number): number => pages[place]?.reference.objectNumber ?? 0;
    if (this.byNumber === undefined) {
      const places = allocate(Uint32Array, pages.length, 'the places of the pages');
      for (const place of places.keys()) {
        places[place] = place;
      }
      this.byNumber = places.sort((left, right) => numberAt(left) - numberAt(right));
    }
    let low = 0;
    let high = pages.length - 1;
    while (low <= high) {
      const middle = Math.floor((low + high) / 2);
      const place = this.byNumber[middle] ?? 0;
      const number = numberAt(place);
      if (number === objectNumber) {
        return place;
      }
      if (number < objectNumber) {
        low = middle + 1;
      } else {
        high = middle - 1;
      }
    }
    return undefined;
  }

  private forget(): void {
    this.kept = 0;
    this.cost = 0;
    this.byNumber = undefined;
    this.stringBytes = 0;
    for (const kept of [this.columns, this.strings, this.marks, this.counts, this.nodes]) {
      kept.clear();
    }
  }

  // Reads again the pages kept that read an object edited since the last question, or forgets every page where the edit is of an object the page tree nodes were read from.
  private update(page: PageEntry): void {
    const { objects } = this;
    const revision = objects.objectRevision;
    if (revision === this.revision) {
      return;
    }
    // Most edits are of what the page asked about now or before it reads, so that these are looked at before every page is.
    const near = new Set(this.kept === 0 ? [] : [page, this.last ?? page].map(({ reference }) => this.placeOf(reference.objectNumber) ?? this.kept));
    const stale = new Set<number>();
    const elsewhere = new Set<number>();
    const edited = (objectNumber: number): boolean => {
      this.marks.delete(numberKey(FAILED_ROLE, objectNumber));
      if (this.kept > 0) {
        const own = this.placeOf(objectNumber) ?? this.kept;
        if (own < this.kept) {
          stale.add(own);
        }
        let readers = this.countOf(numberKey(RESOURCES_ROLE, objectNumber)) + this.countOf(numberKey(READ_ROLE, objectNumber));
        for (const place of near) {
          if (this.readFrom(place, objectNumber)) {
            stale.add(place);
            readers--;
          }
        }
        if (readers > 0) {
          elsewhere.add(objectNumber);
        }
      }
      return this.marks.has(numberKey(NODE_ROLE, objectNumber));
    };
    if (objects.changedSince(this.revision, edited, currentMeter())) {
      this.forget();
    }
    if (elsewhere.size > 0) {
      currentMeter().charge(this.kept);
      const [resources, read] = [RESOURCES_ROLE, READ_ROLE].map(role => this.columns.get(role));
      for (let place = 0; place < this.kept; place++) {
        if (elsewhere.has(resources?.[place] ?? 0) || elsewhere.has(read?.[place] ?? 0)) {
          stale.add(place);
        }
      }
    }
    for (const place of stale) {
      const other = this.pages[place];
      if (other !== undefined && place < this.kept) {
        const reach = this.read(other);
        // The reading can have had the pages dropped.
        if (place < this.kept) {
          this.leave(place);
          this.enter(place, reach);
        }
      }
    }
    this.revision = revision;
  }

  // Whether the page at `place` reads its Resources from the object `objectNumber`.
  private readFrom(place: number, objectNumber: number): boolean {
    return [RESOURCES_ROLE, READ_ROLE].some(role => this.reaches(place, numberKey(role, objectNumber)));
  }

  // How many pages kept reach `key`.
  private countOf(key: Key): number {
    return this.counts.get(key) ?? (typeof key === 'number' && this.marks.has(key) ? 1 : 0);
  }

  private setCount(key: Key, count: number): void {
    const marked = count === 1 && typeof key === 'number';
    if (marked || count === 0) {
      this.counts.delete(key);
    } else {
      this.counts.set(key, count);
    }
    if (marked) {
      this.marks.add(key);
    } else if (typeof key === 'number') {
      this.marks.delete(key);
    }
  }

  // Keeps what the page at `place` reaches, of which nothing is kept.
  private enter(place: number, reach: ReadonlyArray<Key>): void {
    const strings: Array<string> = [];
    for (const key of reach) {
      this.setCount(key, this.countOf(key) + 1);
      if (typeof key === 'string') {
        strings.push(key);
        continue;
      }
      let column = this.columns.get(roleOf(key));
      if (column === undefined) {
        column = allocate(Uint32Array, this.pages.length, 'the objects the pages reach');
        this.columns.set(roleOf(key), column);
      }
      column[place] = objectOf(key);
    }
    if (strings.length > 0) {
      this.strings.set(place, strings);
      this.stringBytes += LIST_BYTES + STRING_BYTES * strings.length;
    }
  }

  // Takes back what `enter` kept of the page at `place`.
  private leave(place: number): void {
    for (const [role, column] of this.columns) {
      const objectNumber = column[place] ?? 0;
      if (objectNumber !== 0) {
        const key = numberKey(role, objectNumber);
        this.setCount(key, this.countOf(key) - 1);
        column[place] = 0;
      }
    }
    const strings = this.strings.get(place);
    if (strings !== undefined) {
      for (const key of strings) {
        this.setCount(key, this.countOf(key) - 1);
      }
      this.strings.delete(place);
      this.stringBytes -= LIST_BYTES + STRING_BYTES * strings.length;
    }
  }

  // What a page reaches.
  private read(page: PageEntry): ReadonlyArray<Key> {
    let through: number | undefined;
    const own = this.named(page.reference, objectNumber => {
      through = objectNumber;
    });
    // ISO 32000-1:2008, 7.7.3.4: as when reading the page, no ancestor's Resources applies instead of one that does not parse.
    const reach = own ?? this.inherited(page.parent) ?? NOTHING;
    // An object number no object can have is never edited.
    return through === undefined || !isNumber(through) || reach.includes(numberKey(RESOURCES_ROLE, through))
      ? reach
      : [...reach, numberKey(READ_ROLE, through)];
  }

  // What the nearest node above that has a Resources reaches.
  private inherited(parent: TreeNode | undefined): ReadonlyArray<Key> | undefined {
    const passed: Array<TreeNode> = [];
    const numbers: Array<number> = [];
    let named: ReadonlyArray<Key> | undefined;
    for (let node = parent; node !== undefined && named === undefined; node = node.parent) {
      if (this.nodes.has(node)) {
        named = this.nodes.get(node);
        break;
      }
      passed.push(node);
      numbers.push(node.reference.objectNumber);
      named = this.named(node.reference, objectNumber => {
        numbers.push(objectNumber);
      });
    }
    // Marked and remembered only now, since the reading can have had everything forgotten.
    for (const number of numbers) {
      this.marks.add(numberKey(NODE_ROLE, number));
    }
    if (this.nodes.size + passed.length > MAX_NODES) {
      this.nodes.clear();
    }
    for (const node of passed) {
      this.nodes.set(node, named);
    }
    return named;
  }

  // What the Resources entry of one page or page tree node reaches, undefined when it has none; `through` takes the number of the object a reference there names.
  private named(holder: PdfReference, through: (objectNumber: number) => void): ReadonlyArray<Key> | undefined {
    // The entry and the categories of the dictionary it names, each looked up once.
    chargeItems(1 + RESOURCE_CATEGORIES.length);
    let reference: PdfReference | undefined;
    try {
      const dictionary = this.objects.resolve(holder.objectNumber, holder.generation);
      if (dictionary.kind !== 'dictionary') {
        return DAMAGED;
      }
      const value = dictionary.entries.get(RESOURCES);
      if (value?.kind === 'reference') {
        reference = value;
        through(value.objectNumber);
        if (this.marks.has(numberKey(FAILED_ROLE, value.objectNumber))) {
          return DAMAGED;
        }
      }
      const resources = this.objects.deref(value);
      // A reference to a missing object reads as null (7.3.10), which is the same as an absent entry (7.3.7).
      if (resources === undefined || resources.kind === 'null') {
        return undefined;
      }
      const keys = reference === undefined ? [] : [keyOf(RESOURCES_ROLE, reference)];
      // Content interpretation reads the dictionary of a stream given as Resources, so its categories count too.
      const entries = dictionaryOf(resources);
      for (const [role, key] of CATEGORY_KEYS.entries()) {
        const entry = entries?.get(key);
        if (entry?.kind === 'reference') {
          keys.push(keyOf(role, entry));
        }
      }
      // A copy without the room `push` made for more.
      return keys.length === 0 ? NOTHING : keys.slice();
    } catch (error: unknown) {
      if (!(error instanceof ParseError) || error instanceof GenerationMismatchError) {
        throw error;
      }
      if (reference !== undefined) {
        this.marks.add(numberKey(FAILED_ROLE, reference.objectNumber));
      }
      return DAMAGED;
    }
  }
}
