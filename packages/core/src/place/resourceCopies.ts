import type { ResourceCategory } from '../document/resourceSharing.ts';
import type { PdfDirectObject, PdfObject } from '../object/pdfObject.ts';
import type { Pruning, PruneResources, ResourceNameKeys } from './resourceNames.ts';
import type { ResourceObjects } from './resourceObjects.ts';
import type { ReachedResources } from './unfilteredStreams.ts';

import { ResourceLimitError } from '../error/resourceLimitError.ts';
import { UnsupportedFeatureError } from '../error/unsupportedFeatureError.ts';
import { VALUE_WEIGHT } from '../error/workBudget.ts';
import { PdfDictionaryEntries } from '../object/pdfDictionaryEntries.ts';
import { pdfName } from '../object/pdfObject.ts';
import { chargeItems } from '../operation/itemWork.ts';
import { currentMeter } from '../operation/operation.ts';

import { resourcePruner } from './resourceNames.ts';

const RESOURCES = pdfName('Resources').bytes;

/** The entries of a dictionary or the items of an array, by which a value is known when two wrappers hold it. */
export type Container = PdfDictionaryEntries | ReadonlyArray<PdfDirectObject>;

/** The container of a dictionary or array. */
export const containerOf = (value: Extract<PdfDirectObject, { kind: 'dictionary' | 'array' }>): Container =>
  value.kind === 'dictionary' ? value.entries : value.items;

/** The copies of resource dictionaries, and the dictionaries and arrays made anew that they hold more than once. */
export interface ResourceCopies {
  readonly dictionaries: ReadonlyMap<PdfDictionaryEntries, PdfDictionaryEntries>;
  readonly shared: ReadonlySet<Container>;
}

// The dictionaries whose copy differs from them: one its pruning changes, or one holding a font written directly whose Resources are such a dictionary.
const changedResources = ({ pruning, used, directFonts }: ReachedResources, prune: PruneResources): ReadonlySet<PdfDictionaryEntries> => {
  const changes = new Set<PdfDictionaryEntries>();
  for (const [resources, level] of pruning) {
    if (prune(resources, used.get(resources), level) !== resources) {
      changes.add(resources);
    }
  }
  // The dictionaries holding a font written directly, by the Resources of the font, each font read once and charged as `translate` charges a value it writes, then followed from each dictionary that changes, each holder reached charged once more.
  const holding = new Map<PdfDictionaryEntries, Array<PdfDictionaryEntries>>();
  for (const [resources, fonts] of directFonts) {
    for (const font of fonts.values()) {
      currentMeter().charge(VALUE_WEIGHT);
      const known = holding.get(font.resources) ?? [];
      holding.set(font.resources, known);
      known.push(resources);
    }
  }
  const changing = [...changes];
  for (let changed = changing.pop(); changed !== undefined; changed = changing.pop()) {
    for (const resources of holding.get(changed) ?? []) {
      currentMeter().charge(VALUE_WEIGHT);
      if (!changes.has(resources)) {
        changes.add(resources);
        changing.push(resources);
      }
    }
  }
  return changes;
};

class CopyWriter implements ResourceCopies {
  private readonly reached: ReachedResources;
  private readonly objects: ResourceObjects;
  private readonly maxNesting: number;
  private readonly prune: PruneResources;
  readonly dictionaries: Map<PdfDictionaryEntries, PdfDictionaryEntries> = new Map();
  readonly shared: Set<Container> = new Set();
  // The categories kept whole that the copies of several dictionaries hold, each of which can take a value holding it.
  private readonly sharedCategories = new Set<Container>();
  private readonly changes: ReadonlySet<PdfDictionaryEntries>;
  private readonly building = new Set<PdfDictionaryEntries>();
  // What `replacedAt` made of each object, by the length of the path from it to the font.
  private readonly replacements = new Map<PdfObject, Map<number, PdfDirectObject | undefined>>();
  // The copies of Resources written in a font.
  private readonly embedded = new Set<PdfDictionaryEntries>();
  // The levels of arrays and dictionaries in a value written directly, itself included, kept by the identity of each array and dictionary walked, so that a copy written in the copies holding it is walked once. A category that several copies hold is written as an object of its own, so it adds none.
  private readonly heights = new Map<Container, number>();

  constructor(reached: ReachedResources, objects: ResourceObjects, nameKeys: ResourceNameKeys, maxNesting: number) {
    this.reached = reached;
    this.objects = objects;
    this.maxNesting = maxNesting;
    this.prune = resourcePruner(
      nameKeys,
      value => objects.deref(value),
      category => {
        this.shared.add(category);
        this.sharedCategories.add(category);
      },
    );
    this.changes = changedResources(reached, this.prune);
  }

  private heightOf(value: PdfDirectObject): number {
    if (value.kind !== 'dictionary' && value.kind !== 'array') {
      return 0;
    }
    const container = containerOf(value);
    if (this.sharedCategories.has(container)) {
      return 0;
    }
    const known = this.heights.get(container);
    if (known !== undefined) {
      return known;
    }
    let below = 0;
    for (const item of value.kind === 'dictionary' ? Array.from(value.entries.entries(), ([, entry]) => entry) : value.items) {
      below = Math.max(below, this.heightOf(item));
    }
    this.heights.set(container, below + 1);
    return below + 1;
  }

  // A copy whose Resources nest in it deeper than the source's maxNesting could not be read back under it (as parseObject refuses a parsed value), and the walks over the copy recurse once a level.
  private tooDeepCopy(): ResourceLimitError {
    return new ResourceLimitError(
      'max-nesting',
      `the copy of a resource dictionary, with the Resources of the Type 3 fonts written directly in it, nests deeper than maxNesting (${String(this.maxNesting)})`,
    );
  }

  // The copy of a dictionary, each font written directly in it whose Resources change written as a copy holding their copy. A font whose Resources lead back to the dictionary holding it would hold its own copy, which no direct object can, so it is refused. `depth` is the level of arrays and dictionaries the copy is written at, counted from the object that holds it, and a copy that holds such a font with everything written in it must nest no deeper than maxNesting; a copy already made and reached again is checked where it is written again, by the height of the copy holding it.
  copyOf(resources: PdfDictionaryEntries, level: Pruning, depth: number): PdfDictionaryEntries {
    const known = this.dictionaries.get(resources);
    if (known !== undefined) {
      return known;
    }
    if (this.building.has(resources)) {
      throw new UnsupportedFeatureError(
        'a Type 3 font written directly holds, through its Resources, the resource dictionary it is written in',
        'optional-content',
      );
    }
    this.building.add(resources);
    const { pruning, used, directFonts } = this.reached;
    const replaced = new Map<ResourceCategory, Map<string, PdfDirectObject>>();
    for (const font of directFonts.get(resources)?.values() ?? []) {
      const inner = pruning.get(font.resources);
      if (inner === undefined || !this.changes.has(font.resources)) {
        continue;
      }
      // The font's Resources are written in the font dictionary, which `path` leads to from the entry of the category dictionary.
      const fontDepth = depth + 3 + font.path.length;
      if (fontDepth > this.maxNesting) {
        throw this.tooDeepCopy();
      }
      const copy = this.copyOf(font.resources, inner, fontDepth);
      const value = this.replacedAt(this.objects.lookup(resources, font.category, font.name), font.path, entries => {
        if (this.embedded.has(copy)) {
          this.shared.add(copy);
        }
        this.embedded.add(copy);
        chargeItems(entries.size);
        const written = new PdfDictionaryEntries(entries.entries());
        written.set(RESOURCES, { kind: 'dictionary', entries: copy });
        return { kind: 'dictionary', entries: written };
      });
      if (value !== undefined) {
        // The value is at the third level of the copy, whether or not the category holding it is one another copy holds.
        if (depth + 1 + this.heightOf(value) > this.maxNesting) {
          throw this.tooDeepCopy();
        }
        const names = replaced.get(font.category) ?? new Map<string, PdfDirectObject>();
        replaced.set(font.category, names);
        names.set(font.name, value);
      }
    }
    this.building.delete(resources);
    const copy = this.prune(resources, used.get(resources), level, replaced);
    if (replaced.size > 0 && depth - 1 + this.heightOf({ kind: 'dictionary', entries: copy }) > this.maxNesting) {
      throw this.tooDeepCopy();
    }
    this.dictionaries.set(resources, copy);
    return copy;
  }

  // `value` with the font dictionary that `path` leads to replaced by what `font` makes of it, every dictionary and array on the way a new one, or undefined when the path leads to no dictionary. Each object is replaced once, by its length of path, which tells the paths apart, so that all the names that lead to it hold the one replacement.
  private replacedAt(
    value: PdfDirectObject | undefined,
    path: ReadonlyArray<Uint8Array | number>,
    font: (entries: PdfDictionaryEntries) => PdfDirectObject,
  ): PdfDirectObject | undefined {
    const object = this.objects.deref(value);
    if (object?.kind !== 'dictionary' && object?.kind !== 'array') {
      return undefined;
    }
    const known = this.replacements.get(object) ?? new Map<number, PdfDirectObject | undefined>();
    this.replacements.set(object, known);
    let made = known.get(path.length);
    if (known.has(path.length)) {
      if (made?.kind === 'dictionary' || made?.kind === 'array') {
        this.shared.add(containerOf(made));
      }
      return made;
    }
    const [step, ...rest] = path;
    if (step === undefined) {
      made = object.kind === 'dictionary' ? font(object.entries) : undefined;
    } else if (typeof step === 'number') {
      const item = object.kind === 'array' ? this.replacedAt(object.items[step], rest, font) : undefined;
      if (object.kind === 'array' && item !== undefined) {
        chargeItems(object.items.length);
        made = { kind: 'array', items: object.items.with(step, item) };
      }
    } else {
      const entry = object.kind === 'dictionary' ? this.replacedAt(object.entries.get(step), rest, font) : undefined;
      if (object.kind === 'dictionary' && entry !== undefined) {
        chargeItems(object.entries.size);
        const entries = new PdfDictionaryEntries(object.entries.entries());
        entries.set(step, entry);
        made = { kind: 'dictionary', entries };
      }
    }
    known.set(path.length, made);
    return made;
  }
}

/** Copies every dictionary of `reached`, pruned to the names used in it, with each Type 3 font written directly in it whose Resources change written as a copy holding their copy; `nameKeys` gives the keys the names are held under. A copy that nests deeper than `maxNesting` throws ResourceLimitError `max-nesting`, and one that would hold itself UnsupportedFeatureError `optional-content`. */
export const copyResources = (reached: ReachedResources, objects: ResourceObjects, nameKeys: ResourceNameKeys, maxNesting: number): ResourceCopies => {
  const writer = new CopyWriter(reached, objects, nameKeys, maxNesting);
  // The copies are written as the Resources entry of a form, a form variant or a holder, each an object whose dictionary is the first level.
  for (const [resources, level] of reached.pruning) {
    writer.copyOf(resources, level, 2);
  }
  return writer;
};
