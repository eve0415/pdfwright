import type { PdfDirectObject, PdfObject, PdfReference } from '../object/pdfObject.ts';
import type { SaveWarning } from '../save/saveWarning.ts';
import type { ObjectChange } from './editedObjects.ts';
import type { BoxName, InheritedCache, ObjectResolver } from './loadedPage.ts';
import type { ObjectStore } from './objectStore.ts';
import type { PageEntry, TreeNode } from './pageTree.ts';

import { passesObjectLimit } from '../error/objectLimit.ts';
import { unreadable } from '../error/unreadable.ts';
import { deepEqual } from '../object/deepEqual.ts';
import { pdfName } from '../object/pdfObject.ts';
import { currentMeter } from '../operation/operation.ts';
import { Lexer } from '../parse/lexer.ts';
import { chargeLexer, fileValueLimit, parseObject } from '../parse/parseObject.ts';
import { changedObjectBytes } from '../save/mergeSerialize.ts';

import { readChange } from './editedObjects.ts';
import { checkPageBox, createInheritedCache, inherited, readPageRectangle } from './loadedPage.ts';

interface SavedBoxContext {
  readonly changes: ReadonlyMap<number, ObjectChange>;
  readonly fractionDigits: number;
}

const editedResolver = (store: ObjectStore, changes: ReadonlyMap<number, ObjectChange>): ObjectResolver => {
  const resolve = (objectNumber: number, generation: number): PdfObject => {
    const change = changes.get(objectNumber);
    if (change === undefined) {
      return store.resolve(objectNumber, generation);
    }
    return readChange(store, objectNumber, generation, change);
  };
  return { resolve, deref: value => (value?.kind === 'reference' ? resolve(value.objectNumber, value.generation) : value) };
};

const savedResolver = (store: ObjectStore, context: SavedBoxContext): ObjectResolver => {
  const cache = new Map<number, PdfObject>();
  const resolve = (objectNumber: number, generation: number): PdfObject => {
    const change = context.changes.get(objectNumber);
    if (change === undefined) {
      return store.resolve(objectNumber, generation);
    }
    if ('deleted' in change || change.generation !== generation) {
      return readChange(store, objectNumber, generation, change);
    }
    const cached = cache.get(objectNumber);
    if (cached !== undefined) {
      return cached;
    }
    if (change.value.kind === 'stream') {
      return change.value;
    }
    // Both save modes preserve unchanged coordinates, so validation must read the same merged bytes rather than round every coordinate anew.
    const bytes = changedObjectBytes(objectNumber, change.value, { store, fractionDigits: context.fractionDigits });
    const limits = store.parseLimits;
    const lexer = new Lexer({ bytes, base: 0, final: true }, 0, {
      maxTokenBytes: limits.maxTokenBytes,
      maxObjectBytes: limits.maxObjectBytes,
      names: new Map(),
      warn: (): void => {
        // Loading and saving report the source's warnings.
      },
    });
    try {
      const value = parseObject(lexer, limits.maxNesting, fileValueLimit(limits));
      cache.set(objectNumber, value);
      return value;
    } finally {
      chargeLexer(currentMeter(), lexer);
    }
  };
  return { resolve, deref: value => (value?.kind === 'reference' ? resolve(value.objectNumber, value.generation) : value) };
};

type PageRectangle = ReturnType<typeof readPageRectangle>;

interface BoxEntry {
  readonly value: PdfDirectObject;
  readonly owner: PdfReference;
  readonly name: BoxName;
}

const ownBox = (resolver: ObjectResolver, reference: PdfReference, name: BoxName): PdfDirectObject | undefined => {
  const page = resolver.resolve(reference.objectNumber, reference.generation);
  return page.kind === 'dictionary' ? page.entries.get(pdfName(name).bytes) : undefined;
};

const boxEntry = (resolver: ObjectResolver, page: PageEntry, { name, cache }: { name: BoxName; cache: InheritedCache }): BoxEntry | undefined => {
  // ISO 32000-1:2008, 7.7.3.3–7.7.3.4, Table 30: only MediaBox and CropBox are inheritable; default boxes have no coordinates to write.
  if (name === 'MediaBox' || name === 'CropBox') {
    const found = inherited(resolver, page, { key: pdfName(name).bytes, cache });
    return found === undefined ? undefined : { value: found.value, owner: found.from ?? page.reference, name };
  }
  const value = ownBox(resolver, page.reference, name);
  return value === undefined || resolver.deref(value)?.kind === 'null' ? undefined : { value, owner: page.reference, name };
};

const sameValue = (left: PdfObject | undefined, right: PdfObject | undefined): boolean =>
  left === undefined || right === undefined ? left === right : deepEqual(left, right, 'strict');

// Whether a box of the source and a box of the edited document are the same array.
const sameBox = (store: ObjectStore, value: PdfDirectObject | undefined, edited: ObjectResolver, entry: BoxEntry): boolean => {
  const original = store.deref(value);
  const current = edited.deref(entry.value);
  if (original?.kind !== 'array' || current?.kind !== 'array') {
    return sameValue(original, current);
  }
  return (
    original.items.length === current.items.length && original.items.every((item, index) => sameValue(store.deref(item), edited.deref(current.items[index])))
  );
};

// What `read` gives, or undefined where an object it reads cannot be read or passes a limit on one object, as the source's box that an edit replaces may.
const tolerated = <Value>(read: () => Value): Value | undefined => {
  try {
    return read();
  } catch (error: unknown) {
    if (unreadable(error) || passesObjectLimit(error)) {
      return undefined;
    }
    throw error;
  }
};

// Whether the page or node that gives a box has it in the source as well. A box the source holds but no reader can read is not the same as any; where the edited document still names it, the read of the changed box refuses the save.
const unchangedBox = (store: ObjectStore, edited: ObjectResolver, entry: BoxEntry): boolean =>
  tolerated(() => sameBox(store, ownBox(store, entry.owner, entry.name), edited, entry)) ?? false;

// Whether the box a page has is another than the one it had in the source, as the CropBox it inherits once its own is removed.
const replacedBox = (store: ObjectStore, edited: ObjectResolver, page: PageEntry, { entry, cache }: { entry: BoxEntry; cache: InheritedCache }): boolean => {
  const source = tolerated(() => boxEntry(store, page, { name: entry.name, cache }));
  return source === undefined || !(tolerated(() => sameBox(store, source.value, edited, entry)) ?? false);
};

const rectangleOf = (resolver: ObjectResolver, entry: BoxEntry | undefined): PageRectangle | undefined =>
  entry === undefined ? undefined : readPageRectangle(resolver, entry.value, `the ${entry.name}`);

const inside = (box: PageRectangle, media: PageRectangle): boolean => box[0] >= media[0] && box[1] >= media[1] && box[2] <= media[2] && box[3] <= media[3];

// Whether an edit reaches the page or a page tree node above it. A page whose boundaries were loaded direct reads them from those dictionaries alone, so without such an edit they are unchanged; an object added under a number a box names is read only through a reference, and such a page holds none. `known` keeps each node's answer, so a save walks each node once however deep the tree is.
const editedTree = (page: PageEntry, changes: ReadonlyMap<number, ObjectChange>, known: Map<TreeNode, boolean>): boolean => {
  if (changes.has(page.reference.objectNumber)) {
    return true;
  }
  const walked: Array<TreeNode> = [];
  let edited = false;
  for (let node = page.parent; node !== undefined; node = node.parent) {
    const answer = known.get(node);
    if (answer !== undefined) {
      edited = answer;
      break;
    }
    walked.push(node);
    if (changes.has(node.reference.objectNumber)) {
      edited = true;
      break;
    }
  }
  for (const node of walked) {
    known.set(node, edited);
  }
  return edited;
};

/** Validates changed page boundaries against their written coordinates, preserving unchanged input boxes, and warns of each page where a changed MediaBox leaves an unchanged box, or a CropBox the page comes to inherit unchanged, outside it that lay inside the source's. */
export const validateSavedPageBoxes = (store: ObjectStore, pages: ReadonlyArray<PageEntry>, context: SavedBoxContext, warnings: Array<SaveWarning>): void => {
  const edited = editedResolver(store, context.changes);
  const resolver = savedResolver(store, context);
  const cache = createInheritedCache();
  const editedCache = createInheritedCache();
  const sourceCache = createInheritedCache();
  const editedNodes = new Map<TreeNode, boolean>();
  for (const page of pages) {
    const touched = editedTree(page, context.changes, editedNodes);
    if (page.directBoxes && !touched) {
      continue;
    }
    // The source's MediaBox rectangle, when an edit changed the MediaBox the page has, by its value or, where the page inherits it, by the node that gives it; none where the source's cannot be read.
    const media = boxEntry(edited, page, { name: 'MediaBox', cache: editedCache });
    let earlier: PageRectangle | undefined;
    const inherits = touched && media?.owner.objectNumber !== page.reference.objectNumber;
    if (media !== undefined && (inherits || !unchangedBox(store, edited, media))) {
      earlier = tolerated(() => {
        const source = boxEntry(store, page, { name: 'MediaBox', cache: sourceCache });
        return source === undefined || sameBox(store, source.value, edited, media) ? undefined : rectangleOf(store, source);
      });
    }
    const left: Array<BoxName> = [];
    let inheritedCrop = false;
    for (const name of ['MediaBox', 'CropBox', 'BleedBox', 'TrimBox', 'ArtBox'] as const) {
      const entry = boxEntry(edited, page, { name, cache: editedCache });
      if (entry === undefined) {
        continue;
      }
      if (unchangedBox(store, edited, entry)) {
        const box = earlier === undefined || name === 'MediaBox' ? undefined : tolerated(() => rectangleOf(edited, entry));
        const now = box === undefined ? undefined : tolerated(() => rectangleOf(resolver, boxEntry(resolver, page, { name: 'MediaBox', cache })));
        if (earlier !== undefined && box !== undefined && now !== undefined && inside(box, earlier) && !inside(box, now)) {
          // Only MediaBox and CropBox are inherited, so another box the page has is its own, compared above.
          if (name === 'CropBox' && replacedBox(store, edited, page, { entry, cache: sourceCache })) {
            inheritedCrop = true;
          } else {
            left.push(name);
          }
        }
        continue;
      }
      const written = boxEntry(resolver, page, { name, cache });
      if (written === undefined) {
        continue;
      }
      const mediaWritten = boxEntry(resolver, page, { name: 'MediaBox', cache });
      checkPageBox(
        name,
        readPageRectangle(resolver, written.value, `the ${name}`),
        readPageRectangle(resolver, mediaWritten?.value ?? { kind: 'null' }, 'the MediaBox'),
      );
    }
    if (left.length > 0 || inheritedCrop) {
      const { objectNumber } = page.reference;
      const boxes = [...(left.length > 0 ? [`its unchanged ${left.join(', ')}`] : []), ...(inheritedCrop ? ['the CropBox it now inherits'] : [])].join(' and ');
      warnings.push({
        code: 'page-box-outside-media-box',
        detail: `the changed MediaBox of page ${String(objectNumber)} leaves ${boxes} extending beyond it`,
        objectNumber,
      });
    }
  }
};
