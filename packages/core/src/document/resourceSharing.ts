import type { ElasticCount } from '../error/heldCount.ts';
import type { PdfReference } from '../object/pdfObject.ts';
import type { HeldAccount } from '../operation/heldBytes.ts';
import type { EditedObjects } from './editedObjects.ts';
import type { PageEntry, TreeNode } from './pageTree.ts';

import { allocate } from '../error/allocation.ts';
import { GenerationMismatchError } from '../error/generationMismatchError.ts';
import { ElasticHolding } from '../error/heldCount.ts';
import { ParseError } from '../error/parseError.ts';
import { dictionaryOf, referenceKey } from '../object/objectValues.ts';
import { pdfName } from '../object/pdfObject.ts';
import { chargeItems } from '../operation/itemWork.ts';
import { currentMeter } from '../operation/operation.ts';

/** The resource dictionary categories of ISO 32000-1:2008, 7.8.3, Table 33 that map names to resources. */
export type ResourceCategory = 'ExtGState' | 'ColorSpace' | 'Pattern' | 'Shading' | 'XObject' | 'Font' | 'Properties';

const CATEGORIES = ['ExtGState', 'ColorSpace', 'Pattern', 'Shading', 'XObject', 'Font', 'Properties'] as const satisfies ReadonlyArray<ResourceCategory>;
const CATEGORY_KEYS = CATEGORIES.map(category => pdfName(category).bytes);

const RESOURCES = pdfName('Resources').bytes;

// What a page reaches: an object in a role, a category's being its index in CATEGORIES. The keys of generation 0 are numbers, which take less memory than strings.
type Key = number | string;
const ROLES = 16;
const RESOURCES_ROLE = 7;
// The object a page's own Resources names where it reaches nothing as one, being missing or damaged, but a change of it can change what the page reaches.
const READ_ROLE = 8;
const PAGE_ROLE = 9;
const DAMAGED_ROLE = 10;

const numberKey = (role: number, objectNumber: number): number => objectNumber * ROLES + role;
const keyOf = (role: number, reference: PdfReference): Key =>
  reference.generation === 0 ? numberKey(role, reference.objectNumber) : `${String(role)} ${referenceKey(reference)}`;

const NOTHING: ReadonlyArray<Key> = [];
// What a page whose Resources does not parse reaches.
const DAMAGED: ReadonlyArray<Key> = [DAMAGED_ROLE];

// The place that stands for every page not kept.
const OTHERS = -1;

// The page tree nodes remembered at most, more than the levels of most trees.
const MAX_NODES = 64;

// What a page kept, the list of the keys it reaches, a key in it, a key that is reached, the set of the places that reach a key several do, a place in one, a page tree node and an object number kept are each counted at. Measured on Node 26 on 4,000 to 7,000 pages, the whole held 0.6 to 0.97 of the count.
const PAGE_BYTES = 24;
const REACH_BYTES = 48;
const REACHED_BYTES = 8;
const KEY_BYTES = 56;
const SET_BYTES = 200;
const PLACE_BYTES = 40;
const NODE_BYTES = 160;
const NUMBER_BYTES = 40;

const reachBytes = (reach: ReadonlyArray<Key>): number => PAGE_BYTES + (reach.length === 0 ? 0 : REACH_BYTES + REACHED_BYTES * reach.length);

const samePage = (left: PageEntry, right: PageEntry): boolean => left.reference.objectNumber === right.reference.objectNumber;

/** A holder of the document that gives the table room: the bytes it takes now, and what has it drop at least so many of them. */
type Yielding = Pick<HeldAccount, 'countedBytes' | 'drop'>;

/** The order the pages are kept in: from the one at the index `first` on, or back with a `step` of -1, and around the ends of the document. */
interface PageOrder {
  readonly first: number;
  readonly step: 1 | -1;
}

/**
 * How many pages of a document reach each indirect Resources object and each indirect category object of one, for telling whether an object may be changed in place for one page (ISO 32000-1:2008, 7.8.3).
 * A question reads pages only until it finds one that shares the object, and each page read is kept, so that the questions of a document's pages together read each page once; an edit has the pages that read the edited object read again at the next question.
 * Under the count of a bounded call (`holdIn`) the table keeps the pages that fit and, of the others, only whether one reaches a key that a page kept reaches, so that questions about the pages in order read every page once for each run of pages that fits, not once for each question.
 */
export class ResourceSharing {
  private readonly objects: EditedObjects;
  private readonly pages: ReadonlyArray<PageEntry>;
  // What each page kept reaches, by its place in `order`, and for each key the place of the one page that reaches it or the places of the several that do, a page object itself being a key its own page reaches.
  private order: PageOrder = { first: 0, step: 1 };
  private readonly reaches: Array<ReadonlyArray<Key>> = [];
  private readonly places = new Map<Key, number | Set<number>>();
  // The bytes `reaches` and `places` are counted at.
  private pageBytes = 0;
  // Whether every page not kept was read for the keys the pages kept reach, which then have OTHERS among their places where one of those pages reaches them.
  private othersRead = false;
  // The objects that the page tree nodes and the pages not kept were read from, a change of which has every page read again, each marked at its number modulo the length.
  private watched: Uint8Array | undefined;
  // What the nodes read last give the pages under them.
  private readonly nodes = new Map<TreeNode, ReadonlyArray<Key> | undefined>();
  // The Resources objects that do not parse, each parsed once however many pages name it.
  private readonly failed = new Set<number>();
  // The holders that give the table room in the call running.
  private caches: ReadonlyArray<Yielding> = [];
  private readonly holding = new ElasticHolding(
    () => this.heldBytes,
    limit => {
      this.fit(limit);
    },
  );
  private asking = false;
  // The object revision the pages were read at, and one above the highest object number then: no page not kept reaches a later object until an object watched changes.
  private revision: number;
  private size: number;

  constructor(objects: EditedObjects, pages: ReadonlyArray<PageEntry>) {
    this.objects = objects;
    this.pages = pages;
    this.revision = objects.objectRevision;
    this.size = objects.size;
  }

  /** The bytes what the table keeps is counted at. */
  get heldBytes(): number {
    return this.pageBytes + (this.watched?.length ?? 0) + NODE_BYTES * this.nodes.size + NUMBER_BYTES * this.failed.size;
  }

  /**
   * Takes the bytes of what the table keeps through `count`, the call's count of what it holds, until the function returned is called, keeping only what fits.
   * The table takes room from `caches`, up to three quarters of what they and it share: dropping a page can have every page read again, where an object the caches drop is read again only when it is next used, and the quarter left keeps the object streams the pages are read from.
   */
  holdIn(count: ElasticCount, caches: ReadonlyArray<Yielding>): () => void {
    const previous = this.caches;
    this.caches = caches;
    const release = this.holding.holdIn(count);
    return () => {
      this.caches = previous;
      release();
    };
  }

  /** Drops what the table keeps, the page kept last first, until it counts `bytes` less, for another holder that needs the room, such as one that counts the objects a question reads. */
  dropHeld(bytes: number): void {
    this.holding.drop(() => {
      this.dropPast(this.heldBytes - bytes);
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
    const role = CATEGORIES.indexOf(category);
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
      this.update();
      return this.answer(page, keys);
    } catch (error: unknown) {
      // A call that ends in an error gives back the warnings it reported, so what it read is read again.
      this.forget();
      throw error;
    } finally {
      this.asking = false;
      this.holding.settle();
    }
  }

  private answer(page: PageEntry, keys: ReadonlyArray<Key>): boolean {
    if (keys.some(key => this.keptBeside(page, key))) {
      return true;
    }
    if (this.othersRead && !this.keeps(page)) {
      this.startAt(page);
    }
    if (this.othersRead) {
      if (keys.every(key => this.known(key))) {
        return false;
      }
    } else {
      if (this.keepUntil(page, keys)) {
        return true;
      }
      if (this.reaches.length < this.pages.length && !this.keeps(page)) {
        this.startAt(page);
        if (this.keepUntil(page, keys)) {
          return true;
        }
      }
      if (this.reaches.length === this.pages.length) {
        return false;
      }
    }
    return this.readOthers(page, keys);
  }

  private reachesOne(reach: ReadonlyArray<Key>, keys: ReadonlyArray<Key>): boolean {
    return keys.some(key => reach.includes(key));
  }

  private pageAt(place: number, { first, step }: PageOrder = this.order): PageEntry | undefined {
    const { length } = this.pages;
    return place < length ? this.pages[(first + step * place + length) % length] : undefined;
  }

  private keeps(page: PageEntry): boolean {
    return this.places.has(numberKey(PAGE_ROLE, page.reference.objectNumber));
  }

  // Whether the table tells which pages reach `key`, once the pages not kept were read.
  private known(key: Key): boolean {
    return key === DAMAGED_ROLE || this.places.has(key);
  }

  // Whether what the table keeps tells that a page other than `page` reaches `key`.
  private keptBeside(page: PageEntry, key: Key): boolean {
    const places = this.places.get(key);
    if (typeof places !== 'number') {
      // Each page has one place, so of several one is another's.
      return places !== undefined;
    }
    if (places === OTHERS) {
      return this.keeps(page);
    }
    const holder = this.pageAt(places);
    return holder !== undefined && !samePage(holder, page);
  }

  // Forgets the pages kept, to keep `page` first and then those on from it, or back from it where it comes before the page kept first until now.
  private startAt(page: PageEntry): void {
    const first = this.pages.indexOf(page);
    const step = first < this.order.first ? -1 : 1;
    this.forget();
    this.order = { first, step };
  }

  // Keeps the pages after those kept while they fit, until one other than `page` reaches one of `keys`, and gives whether one does.
  private keepUntil(page: PageEntry, keys: ReadonlyArray<Key>): boolean {
    const { order } = this;
    for (let place = this.reaches.length, next = this.pageAt(place); next !== undefined; next = this.pageAt(++place)) {
      const reach = this.read(next);
      // The reading can have had a page dropped, or every page and the order with them.
      if (this.order === order && this.reaches.length === place) {
        this.enter(place, reach);
      }
      this.holding.settle();
      if (!samePage(next, page) && this.reachesOne(reach, keys)) {
        return true;
      }
      if (this.reaches.length <= place) {
        break;
      }
    }
    return false;
  }

  // Reads every page not kept, noting the keys that the pages kept reach too, and gives whether one other than `page` reaches one of `keys`.
  private readOthers(page: PageEntry, keys: ReadonlyArray<Key>): boolean {
    this.othersRead = true;
    const { order } = this;
    let found = false;
    for (let place = this.reaches.length, next = this.pageAt(place); next !== undefined; next = this.pageAt(++place, order)) {
      const reach = this.read(next);
      // The reading can have had everything forgotten.
      if (this.order === order) {
        this.note(next, reach);
      }
      this.holding.settle();
      found ||= !samePage(next, page) && this.reachesOne(reach, keys);
    }
    return found;
  }

  // Notes what a page not kept reaches.
  private note(page: PageEntry, reach: ReadonlyArray<Key>): void {
    this.watch(page.reference.objectNumber);
    for (const key of reach) {
      // `read` gives one of these keys, as a number, for the object a page's own Resources names.
      if (typeof key === 'number' && (key % ROLES === RESOURCES_ROLE || key % ROLES === READ_ROLE)) {
        this.watch(Math.floor(key / ROLES));
      }
      if (this.known(key)) {
        this.addPlace(key, OTHERS);
      }
    }
  }

  private watch(objectNumber: number): void {
    // A byte for each object where numbering is dense, a sixteenth of what the index of the file's objects takes.
    this.watched ??= allocate(Uint8Array, Math.min(this.size, this.objects.store.index.heldBytes), 'the objects read for shared resources');
    this.watched[objectNumber % this.watched.length] = 1;
  }

  // Has the caches give up what the table keeps past `limit`, the bytes the call has room for, and drops what is past its share.
  private fit(limit: number): void {
    const cached = this.caches.reduce((bytes, cache) => bytes + cache.countedBytes, 0);
    const share = Math.floor(((limit + cached) / 4) * 3);
    const wanted = Math.min(this.heldBytes, share);
    let room = limit;
    for (const cache of this.caches) {
      if (room < wanted) {
        const taken = cache.countedBytes;
        cache.drop(wanted - room);
        room += taken - cache.countedBytes;
      }
    }
    this.dropPast(Math.min(room, share));
  }

  private dropPast(limit: number): void {
    // Where every page is kept, noting those dropped is as good as reading the others.
    this.othersRead ||= this.heldBytes > limit && this.reaches.length === this.pages.length;
    while (this.heldBytes > limit && this.reaches.length > 0) {
      this.dropLast();
    }
    if (this.heldBytes > limit) {
      this.forget();
    }
  }

  private dropLast(): void {
    const place = this.reaches.length - 1;
    const page = this.pageAt(place);
    const reach = this.reaches[place];
    this.leave(place);
    this.reaches.pop();
    if (this.othersRead && page !== undefined && reach !== undefined) {
      this.note(page, reach);
    }
  }

  private forget(): void {
    this.order = { first: 0, step: 1 };
    this.reaches.length = 0;
    this.pageBytes = 0;
    this.othersRead = false;
    this.watched = undefined;
    for (const kept of [this.places, this.nodes, this.failed]) {
      kept.clear();
    }
  }

  // Reads again the pages kept that read an object edited since the last question, and forgets every page where the edit can change what one not kept reaches.
  private update(): void {
    const { objects, watched, size } = this;
    const revision = objects.objectRevision;
    if (revision === this.revision) {
      return;
    }
    const stale = new Set<number>();
    const edited = (objectNumber: number): boolean => {
      this.failed.delete(objectNumber);
      for (const role of [PAGE_ROLE, RESOURCES_ROLE, READ_ROLE]) {
        const places = this.places.get(numberKey(role, objectNumber));
        for (const place of typeof places === 'number' ? [places] : (places ?? [])) {
          stale.add(place);
        }
      }
      return watched !== undefined && objectNumber < size && watched[objectNumber % watched.length] === 1;
    };
    if (objects.changedSince(this.revision, edited, currentMeter()) || !this.readAgain(stale)) {
      this.forget();
    }
    this.revision = revision;
    this.size = objects.size;
  }

  // Reads the pages at the places `stale` again; false where the table then no longer tells which pages reach a key it keeps.
  private readAgain(stale: ReadonlySet<number>): boolean {
    const reaches = new Map<number, ReadonlyArray<Key>>();
    for (const place of stale) {
      const page = this.pageAt(place);
      if (page !== undefined) {
        reaches.set(place, this.read(page));
      }
    }
    for (const [place, reach] of reaches) {
      // The reading can have had the page dropped with what it reached before the edit, and the page can come to reach an object no page kept did, for which the others were not read.
      if (place >= this.reaches.length || !reach.every(key => !this.othersRead || this.known(key) || this.later(key))) {
        return false;
      }
    }
    for (const [place, reach] of reaches) {
      this.leave(place);
      this.enter(place, reach);
    }
    this.holding.settle();
    return true;
  }

  // Whether `key` names an object added since the pages were read, which no page not kept reaches.
  private later(key: Key): boolean {
    return typeof key === 'number' && Math.floor(key / ROLES) >= this.size;
  }

  // Keeps what the page at `place`, one kept or the next, reaches.
  private enter(place: number, reach: ReadonlyArray<Key>): void {
    this.reaches[place] = reach;
    this.pageBytes += reachBytes(reach);
    for (const key of this.keysAt(place, reach)) {
      this.addPlace(key, place);
    }
  }

  // Takes back what `enter` kept of the page at `place`, whose entry in `reaches` stays.
  private leave(place: number): void {
    const reach = this.reaches[place];
    if (reach === undefined) {
      return;
    }
    this.pageBytes -= reachBytes(reach);
    for (const key of this.keysAt(place, reach)) {
      this.removePlace(key, place);
    }
  }

  private keysAt(place: number, reach: ReadonlyArray<Key>): ReadonlyArray<Key> {
    const page = this.pageAt(place);
    return page === undefined ? reach : [numberKey(PAGE_ROLE, page.reference.objectNumber), ...reach];
  }

  private addPlace(key: Key, place: number): void {
    const places = this.places.get(key);
    if (places === undefined) {
      this.places.set(key, place);
      this.pageBytes += KEY_BYTES;
    } else if (typeof places !== 'number') {
      this.pageBytes += places.has(place) ? 0 : PLACE_BYTES;
      places.add(place);
    } else if (places !== place) {
      this.places.set(key, new Set([places, place]));
      this.pageBytes += SET_BYTES + 2 * PLACE_BYTES;
    }
  }

  private removePlace(key: Key, place: number): void {
    const places = this.places.get(key);
    if (typeof places === 'number') {
      this.places.delete(key);
      this.pageBytes -= KEY_BYTES;
    } else if (places !== undefined) {
      places.delete(place);
      this.pageBytes -= PLACE_BYTES;
      const [only] = places;
      if (places.size === 1 && only !== undefined) {
        this.places.set(key, only);
        this.pageBytes -= SET_BYTES + PLACE_BYTES;
      }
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
    return through === undefined || reach.includes(numberKey(RESOURCES_ROLE, through)) ? reach : [...reach, numberKey(READ_ROLE, through)];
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
    // Watched and remembered only now, since the reading can have had everything forgotten.
    for (const number of numbers) {
      this.watch(number);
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
    chargeItems(1 + CATEGORIES.length);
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
        if (this.failed.has(value.objectNumber)) {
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
        this.failed.add(reference.objectNumber);
      }
      return DAMAGED;
    }
  }
}
