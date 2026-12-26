import type { ElasticCount } from '../error/heldCount.ts';
import type { PdfReference } from '../object/pdfObject.ts';
import type { EditedObjects } from './editedObjects.ts';
import type { PageEntry, TreeNode } from './pageTree.ts';

import { GenerationMismatchError } from '../error/generationMismatchError.ts';
import { ElasticHolding } from '../error/heldCount.ts';
import { ParseError } from '../error/parseError.ts';
import { dictionaryOf, referenceKey } from '../object/objectValues.ts';
import { pdfName } from '../object/pdfObject.ts';
import { chargeItems } from '../operation/itemWork.ts';
import { currentMeter } from '../operation/operation.ts';

/** The resource dictionary categories of ISO 32000-1:2008, 7.8.3, Table 33 that map names to resources. */
export type ResourceCategory = 'ExtGState' | 'ColorSpace' | 'Pattern' | 'Shading' | 'XObject' | 'Font' | 'Properties';

/** Every resource category, in the order of Table 33. */
export const RESOURCE_CATEGORIES: ReadonlyArray<ResourceCategory> = ['ExtGState', 'ColorSpace', 'Pattern', 'Shading', 'XObject', 'Font', 'Properties'];
const CATEGORY_KEYS = RESOURCE_CATEGORIES.map(category => ({ category, key: pdfName(category).bytes }));

const RESOURCES = pdfName('Resources').bytes;

// What a page read, a key it reaches or the object it reads that through, a key counted, an object pages read their keys through, a page tree node and an object number kept are each counted at. Measured on Node 26 on 20,000 pages, the whole held 0.74 to 0.94 of the count where each page or its one node names Resources of its own, and less where pages share a node.
const PAGE_BYTES = 144;
const REACHED_BYTES = 48;
const COUNTED_KEY_BYTES = 72;
const DEPENDED_BYTES = 224;
const NODE_BYTES = 96;
const NUMBER_BYTES = 40;

// The keys of the indirect Resources object and category objects that one page or page tree node names, undefined when it has no Resources, or that an object read for them does not parse.
type Named = ReadonlyArray<string> | 'damaged' | undefined;

interface Reach {
  readonly keys: ReadonlyArray<string>;
  readonly damaged: boolean;
  /** The object number of the page's own Resources reference, a change of which can change `keys`. */
  readonly through: number | undefined;
}

const reachedBy = ({ keys, through }: Reach): number => keys.length + (through === undefined ? 0 : 1);

const categoryKey = (category: ResourceCategory, reference: PdfReference): string => `${category} ${referenceKey(reference)}`;

/**
 * How many pages of a document reach each indirect Resources object and each indirect category object of one, for telling whether an object may be changed in place for one page (ISO 32000-1:2008, 7.8.3).
 * A question reads pages only until it finds one that shares the object, and each page read is kept, so that the questions of a document's pages together read each page once; an edit has the pages that read the edited object read again at the next question.
 * Under the count of a bounded call (`holdIn`), pages that do not fit in its room are not kept, and a question then reads every page it asks about again.
 */
export class ResourceSharing {
  private readonly objects: EditedObjects;
  private readonly pages: ReadonlyArray<PageEntry>;
  // The reach of each of the first pages, as many as were read, and how many of them reach each key.
  private reaches: Array<Reach> = [];
  private readonly counts = new Map<string, number>();
  // How many keys the pages read reach, one more counted for each page that reads them through an object of its own.
  private reached = 0;
  private damaged = 0;
  private readonly pageOf = new Map<number, number>();
  private readonly dependents = new Map<number, Set<number>>();
  // What each page tree node read gives the pages under it, and the numbers of the objects that was read from, a change of which has every page read again.
  private readonly nodes = new Map<TreeNode, Named>();
  private readonly nodeObjects = new Set<number>();
  // The Resources objects that do not parse, each parsed once however many pages name it.
  private readonly failed = new Set<number>();
  private readonly holding = new ElasticHolding(
    () => this.heldBytes,
    limit => {
      if (this.heldBytes > limit) {
        this.forget();
      }
    },
  );
  private asking = false;
  private revision: number;

  constructor(objects: EditedObjects, pages: ReadonlyArray<PageEntry>) {
    this.objects = objects;
    this.pages = pages;
    this.revision = objects.objectRevision;
  }

  /** The bytes the pages kept are counted at. */
  get heldBytes(): number {
    return (
      PAGE_BYTES * this.reaches.length +
      REACHED_BYTES * this.reached +
      COUNTED_KEY_BYTES * this.counts.size +
      DEPENDED_BYTES * this.dependents.size +
      NODE_BYTES * this.nodes.size +
      NUMBER_BYTES * (this.nodeObjects.size + this.failed.size)
    );
  }

  /** Takes the bytes of the pages kept through `count`, the call's count of what it holds, until the function returned is called, forgetting them all when they do not fit in its room. */
  holdIn(count: ElasticCount): () => void {
    return this.holding.holdIn(count);
  }

  /** Forgets every page kept, for another holder that needs the room, and gives back their bytes; nothing while a question reads the pages it counts. */
  dropHeld(): void {
    if (!this.asking) {
      this.holding.drop(() => {
        this.forget();
      });
    }
  }

  /** Whether a page other than `page` has the object `reference` names as its Resources, own or inherited. */
  resources(page: PageEntry, reference: PdfReference): boolean {
    return this.reachedByAnother(page, referenceKey(reference), false);
  }

  /** Whether a page other than `page` has the object `reference` names as the `category` of its Resources, or may have it. */
  category(page: PageEntry, category: ResourceCategory, reference: PdfReference): boolean {
    // Resources that do not parse may still name a category object of the file, so it is treated as shared and copied rather than changed; they cannot name an object added since loading, such as that copy. The same goes for a category Table 33 does not have, which only a caller without type checking can ask about.
    const unknown = !this.objects.added(reference.objectNumber);
    return RESOURCE_CATEGORIES.includes(category) ? this.reachedByAnother(page, categoryKey(category, reference), unknown) : unknown;
  }

  private reachedByAnother(page: PageEntry, key: string, countDamaged: boolean): boolean {
    const shared = (): boolean => {
      const own = this.reaches[this.pageOf.get(page.reference.objectNumber) ?? this.reaches.length];
      const reaching = (this.counts.get(key) ?? 0) - (own?.keys.includes(key) === true ? 1 : 0);
      return reaching > 0 || (countDamaged && this.damaged - (own?.damaged === true ? 1 : 0) > 0);
    };
    const outer = this.asking;
    this.asking = true;
    try {
      this.update();
      while (!shared()) {
        const next = this.pages[this.reaches.length];
        if (next === undefined) {
          return false;
        }
        const held = this.heldBytes;
        this.pageOf.set(next.reference.objectNumber, this.reaches.length);
        this.reaches.push(this.counted(this.reaches.length, next));
        if (!this.holding.take(this.heldBytes - held)) {
          this.forget();
          this.holding.settle();
          return this.found(page, key, countDamaged);
        }
      }
      return true;
    } catch (error: unknown) {
      // A call that ends in an error gives back the warnings it reported, so what it read is read again.
      this.forget();
      throw error;
    } finally {
      this.asking = outer;
      this.holding.settle();
    }
  }

  // The answer of `reachedByAnother` from a reading of each page that keeps none, and the nodes above them only while they fit.
  private found(page: PageEntry, key: string, countDamaged: boolean): boolean {
    let own = false;
    for (const other of this.pages) {
      const { keys, damaged } = this.read(other);
      this.holding.settle();
      if (!keys.includes(key) && !(countDamaged && damaged)) {
        continue;
      }
      // One place of the page asked about in the page tree is its own.
      if (own || other.reference.objectNumber !== page.reference.objectNumber) {
        return true;
      }
      own = true;
    }
    return false;
  }

  private forget(): void {
    this.reaches = [];
    this.reached = 0;
    this.damaged = 0;
    for (const kept of [this.counts, this.pageOf, this.dependents, this.nodes, this.nodeObjects, this.failed]) {
      kept.clear();
    }
  }

  // Reads again the pages that read an object edited since the last question.
  private update(): void {
    const { objects } = this;
    const revision = objects.objectRevision;
    if (revision === this.revision) {
      return;
    }
    const stale = new Set<number>();
    const edited = (objectNumber: number): boolean => {
      this.failed.delete(objectNumber);
      const page = this.pageOf.get(objectNumber);
      if (page !== undefined) {
        stale.add(page);
      }
      for (const dependent of this.dependents.get(objectNumber) ?? []) {
        stale.add(dependent);
      }
      return this.nodeObjects.has(objectNumber);
    };
    if (objects.changedSince(this.revision, edited, currentMeter())) {
      this.forget();
    }
    for (const index of stale) {
      this.uncount(index);
    }
    for (const index of stale) {
      const page = this.pages[index];
      if (page !== undefined && index < this.reaches.length) {
        this.reaches[index] = this.counted(index, page);
      }
    }
    this.revision = revision;
  }

  private uncount(index: number): void {
    const reach = this.reaches[index];
    if (reach === undefined) {
      return;
    }
    for (const key of reach.keys) {
      const count = (this.counts.get(key) ?? 0) - 1;
      if (count > 0) {
        this.counts.set(key, count);
      } else {
        this.counts.delete(key);
      }
    }
    this.reached -= reachedBy(reach);
    this.damaged -= reach.damaged ? 1 : 0;
    if (reach.through !== undefined) {
      const dependents = this.dependents.get(reach.through);
      dependents?.delete(index);
      if (dependents?.size === 0) {
        this.dependents.delete(reach.through);
      }
    }
  }

  private counted(index: number, page: PageEntry): Reach {
    const reach = this.read(page);
    for (const key of reach.keys) {
      this.counts.set(key, (this.counts.get(key) ?? 0) + 1);
    }
    this.reached += reachedBy(reach);
    this.damaged += reach.damaged ? 1 : 0;
    if (reach.through !== undefined) {
      const dependents = this.dependents.get(reach.through);
      if (dependents === undefined) {
        this.dependents.set(reach.through, new Set([index]));
      } else {
        dependents.add(index);
      }
    }
    return reach;
  }

  private read(page: PageEntry): Reach {
    let through: number | undefined;
    const own = this.named(page.reference, objectNumber => {
      through = objectNumber;
    });
    // ISO 32000-1:2008, 7.7.3.4: as when reading the page, no ancestor's Resources applies instead of one that does not parse.
    const named = own ?? this.inherited(page.parent);
    return named === 'damaged' ? { keys: [], damaged: true, through } : { keys: named ?? [], damaged: false, through };
  }

  // What the nearest node above that has a Resources names, remembered for every node passed.
  private inherited(parent: TreeNode | undefined): Named {
    const passed: Array<TreeNode> = [];
    let named: Named;
    for (let node = parent; node !== undefined && named === undefined; node = node.parent) {
      if (this.nodes.has(node)) {
        named = this.nodes.get(node);
        break;
      }
      passed.push(node);
      this.nodeObjects.add(node.reference.objectNumber);
      named = this.named(node.reference, objectNumber => {
        this.nodeObjects.add(objectNumber);
      });
    }
    for (const node of passed) {
      this.nodes.set(node, named);
    }
    return named;
  }

  // What the Resources entry of one page or page tree node names; `through` takes the number of the object a reference there names.
  private named(holder: PdfReference, through: (objectNumber: number) => void): Named {
    // The entry and the categories of the dictionary it names, each looked up once.
    chargeItems(1 + RESOURCE_CATEGORIES.length);
    let reference: PdfReference | undefined;
    try {
      const dictionary = this.objects.resolve(holder.objectNumber, holder.generation);
      if (dictionary.kind !== 'dictionary') {
        return 'damaged';
      }
      const value = dictionary.entries.get(RESOURCES);
      if (value?.kind === 'reference') {
        reference = value;
        through(value.objectNumber);
        if (this.failed.has(value.objectNumber)) {
          return 'damaged';
        }
      }
      const resources = this.objects.deref(value);
      // A reference to a missing object reads as null (7.3.10), which is the same as an absent entry (7.3.7).
      if (resources === undefined || resources.kind === 'null') {
        return undefined;
      }
      const keys = reference === undefined ? [] : [referenceKey(reference)];
      // Content interpretation reads the dictionary of a stream given as Resources, so its categories count too.
      const entries = dictionaryOf(resources);
      for (const { category, key } of CATEGORY_KEYS) {
        const entry = entries?.get(key);
        if (entry?.kind === 'reference') {
          keys.push(categoryKey(category, entry));
        }
      }
      return keys;
    } catch (error: unknown) {
      if (!(error instanceof ParseError) || error instanceof GenerationMismatchError) {
        throw error;
      }
      if (reference !== undefined) {
        this.failed.add(reference.objectNumber);
      }
      return 'damaged';
    }
  }
}
