import type { OperandStorage } from '../content/operands.ts';
import type { ResourceCategory } from '../document/resourceSharing.ts';
import type { PdfStream } from '../object/objectValues.ts';
import type { PdfDirectObject, PdfObject, PdfReference } from '../object/pdfObject.ts';
import type { LayerFilter } from './layerPlan.ts';
import type { Pruning, UsedNames } from './resourceNames.ts';

import { forEachNameUse } from '../content/nameUses.ts';
import { checkOperands } from '../content/operands.ts';
import { ResourceLimitError } from '../error/resourceLimitError.ts';
import { unreadable } from '../error/unreadable.ts';
import { UnsupportedFeatureError } from '../error/unsupportedFeatureError.ts';
import { VALUE_WEIGHT } from '../error/workBudget.ts';
import { decodedBytesOrError } from '../filter/readStream.ts';
import { nameIs } from '../object/nameBytes.ts';
import { numberOf, presentValue, referenceKey } from '../object/objectValues.ts';
import { entryNamed, PdfDictionaryEntries } from '../object/pdfDictionaryEntries.ts';
import { pdfName } from '../object/pdfObject.ts';
import { chargeItems } from '../operation/itemWork.ts';
import { currentMeter, pollStop } from '../operation/operation.ts';
import { readTransientContent, STOP_POLL_OPERATIONS } from '../parse/contentOperations.ts';

import { ownResources, tooManyBytes, tooManyOperations } from './layerPlan.ts';
import { addName, categoryKey, resourcePruner } from './resourceNames.ts';

const SUBTYPE = pdfName('Subtype').bytes;
const FONT = pdfName('Font').bytes;
const RESOURCES = pdfName('Resources').bytes;
const OPTIONAL_CONTENT = pdfName('OC').bytes;
const ALTERNATES = pdfName('Alternates').bytes;
const SOFT_MASK = pdfName('SMask').bytes;
const GROUP = pdfName('G').bytes;
const PATTERN_TYPE = pdfName('PatternType').bytes;
const EXT_G_STATE = pdfName('ExtGState').bytes;
const CHAR_PROCS = pdfName('CharProcs').bytes;

/** The entries of a dictionary or the items of an array, by which a value is known when two wrappers hold it. */
export type Container = PdfDictionaryEntries | ReadonlyArray<PdfDirectObject>;

/** The container of a dictionary or array. */
export const containerOf = (value: Extract<PdfDirectObject, { kind: 'dictionary' | 'array' }>): Container =>
  value.kind === 'dictionary' ? value.entries : value.items;

/** The resource dictionaries that the streams a plan filtered, and the streams they use that are copied unfiltered, read, each as its copy keeps it. */
export interface LayerResources {
  /** Each resource dictionary read, by identity, with the copy that takes its place: the page's, a form's own and that of a stream copied unfiltered alike. */
  readonly dictionaries: ReadonlyMap<PdfDictionaryEntries, PdfDictionaryEntries>;
  /** The soft-mask groups, tiling patterns and forms copied unfiltered, and the Type 3 fonts held by reference whose glyph procedures are, whose own Resources are a dictionary whose copy differs from it, each with that dictionary, in the order they were reached. A Type 3 font written directly is no holder: the copy of the dictionary it is written in holds a copy of it with the copy of its Resources. */
  readonly holders: ReadonlyArray<{ readonly reference: PdfReference; readonly resources: PdfDictionaryEntries }>;
  /** The dictionaries and arrays made anew that the copies hold more than once, such as a graphics state holding a Type 3 font that several names give, or a Font category holding one that several resource dictionaries name: each is to be written once, as an object of its own, or what is written grows with the names. Such a category can hold itself, through the Resources of a font in it. */
  readonly shared: ReadonlySet<Container>;
}

// A resource name to follow to the streams it makes the content use: the dictionary it is looked up in, and whether a stream copied unfiltered names it, for which an XObject is drawn unfiltered.
interface Reach {
  readonly resources: PdfDictionaryEntries;
  readonly category: ResourceCategory;
  readonly name: string;
  readonly unfiltered: boolean;
}

const PRUNING_ORDER: ReadonlyArray<Pruning> = ['names', 'properties'];

// Where a font is reached from a resource dictionary: the entry of a category, and the keys and indices that lead from its value to the font, empty for a font that is the value.
interface FontPlace {
  readonly resources: PdfDictionaryEntries;
  readonly category: ResourceCategory;
  readonly name: string;
  readonly path: ReadonlyArray<Uint8Array | number>;
}

// A Type 3 font written directly where `path` leads from the entry `name` of `category`, and its own Resources.
interface DirectFont {
  readonly category: ResourceCategory;
  readonly name: string;
  readonly path: ReadonlyArray<Uint8Array | number>;
  readonly resources: PdfDictionaryEntries;
}

const usesOptionalContent = (): UnsupportedFeatureError =>
  new UnsupportedFeatureError(
    'a soft-mask group, tiling pattern, Type 3 glyph procedure or form they draw, which are copied unfiltered, uses optional content',
    'optional-content',
  );

/**
 * Prunes the resource dictionaries that every stream filtered with `filter.plan` reads, `page` being the page's, to the names their kept operations look up, and checks the streams the content uses that are copied unfiltered. Call it once, after the last stream of the page is filtered.
 * A dictionary that a filtered stream reads keeps, of XObject, Font, ExtGState, ColorSpace, Pattern, Shading and Properties, only the entries the operations kept name (7.8.3, Table 33), the names of an inline image's ColorSpace entry included (8.9.7, Table 93), and the default colour spaces DefaultGray, DefaultRGB and DefaultCMYK, which apply without being named (8.6.5.6); a category left empty is left out, and every other key, ProcSet among them, is copied as it is. A renamed Do names a variant, not its source form, so the form's own entry goes unless a kept operation still names it. The names a form without Resources, and a stream copied unfiltered without them, look up count against the page's dictionary, where 7.8.3 and the content interpreter look them up. The Resources of a form whose kept operations name a resource absent from them keep every category whole but Properties, as qpdf's QPDFPageObjectHelper::removeUnreferencedResourcesHelper leaves such a dictionary unpruned, and Properties keeps only the entries the kept operations name, since a property list is reached only by a name that BDC or DP gives (14.6).
 * The streams copied unfiltered are those the kept names reach: the group of a graphics state's soft mask (11.6.5.2, Table 144), a tiling pattern's cell (8.7.3.1, Table 75), the ExtGState of a shading pattern (Table 76), the glyph procedures of a Type 3 font named by Tf or by a graphics state's Font entry (9.6.5, Table 112), and the forms those streams draw. Each is read once with the content reader. One that names a property list of its Properties resources in BDC with the tag OC (8.11.3.2), or draws an XObject that has an OC entry (8.11.3.3), throws UnsupportedFeatureError `optional-content`, since copying it would draw what the selection hides. Otherwise its bytes stay as they are and its own Resources keep every category whole but Properties, which keeps only the entries it names, so that a producer that copied a whole resource dictionary is not refused, whether or not it names a resource absent from them; a dictionary read both as such and by a filtered stream keeps the more of the two.
 * A Type 3 font written directly, in a Font category or in the Font array of a graphics state that the dictionary holds, as itself or as a shading pattern's ExtGState, is written in the copy of that dictionary as a copy of it whose Resources are their copy, the dictionaries and arrays on the way made anew too, each once however many names lead through it, and the category kept whole that holds the entry once however many resource dictionaries name it (7.3.8.1: only streams must be indirect); one whose Resources lead back to the dictionary it is written in, when that copy differs, throws UnsupportedFeatureError `optional-content`, since its copy would have to hold itself. Each copy counts as written directly as the Resources of an object's dictionary, at the second level of arrays and dictionaries, whether or not it or a value in it is written as an object of its own, except in a category that another copy holds too, of which it counts only the values made anew for it, and one that holds such a font must nest, with every value written directly in it, no deeper than the document's maxNesting, so that the placed objects load under it as `loadDocument` reads a parsed value; one that would throws ResourceLimitError `max-nesting` before the copy goes deeper. A glyph procedure is read once for each Resources it is read with, since fonts that share it can name different property lists by one name.
 * The operations and decoded bytes of the streams copied unfiltered count against `filter.budget` as the filtered ones do, and a stream that cannot be decoded throws the ParseError or UnsupportedFeatureError of its decoding.
 */
export const layerResources = (filter: LayerFilter, page: PdfDictionaryEntries | undefined): LayerResources => {
  const { plan, document, budget } = filter;
  // The dictionaries and arrays read by reference, so that every read of one object gives one instance and the values written directly in it keep one identity, however often the source reads the object again.
  const read = new Map<string, PdfObject>();
  const deref = (value: PdfDirectObject | undefined): PdfObject | undefined => {
    const known = value?.kind === 'reference' ? read.get(referenceKey(value)) : undefined;
    if (known !== undefined) {
      return known;
    }
    let object: PdfObject | undefined;
    try {
      object = document.objects.deref(value);
    } catch (error: unknown) {
      if (!unreadable(error)) {
        throw error;
      }
      return undefined;
    }
    if (value?.kind === 'reference' && (object?.kind === 'dictionary' || object?.kind === 'array')) {
      read.set(referenceKey(value), object);
    }
    return object;
  };
  const dictionaryOf = (value: PdfDirectObject | undefined): PdfDictionaryEntries | undefined => {
    const object = deref(value);
    return object?.kind === 'dictionary' ? object.entries : undefined;
  };
  // 7.8.3: the value a resource name, given by its key, stands for, as the filter's own lookup gives it.
  const lookup = (resources: PdfDictionaryEntries, category: ResourceCategory, name: string): PdfDirectObject | undefined => {
    const entries = dictionaryOf(resources.get(categoryKey(category)));
    const value = entries === undefined ? undefined : entryNamed(entries, plan.nameKeys.textOf(name));
    return presentValue(deref(value)) === undefined ? undefined : value;
  };
  const pruning = new Map<PdfDictionaryEntries, Pruning>();
  const used = new Map<PdfDictionaryEntries, UsedNames>();
  const raise = (resources: PdfDictionaryEntries, level: Pruning): void => {
    const current = pruning.get(resources);
    if (current === undefined || PRUNING_ORDER.indexOf(level) > PRUNING_ORDER.indexOf(current)) {
      pruning.set(resources, level);
    }
  };
  const namesOf = (resources: PdfDictionaryEntries): UsedNames => {
    let names = used.get(resources);
    if (names === undefined) {
      names = new Map();
      used.set(resources, names);
    }
    return names;
  };
  const pending: Array<Reach> = [];
  for (const [resources, names] of plan.used) {
    raise(resources, plan.unresolved.has(resources) ? 'properties' : 'names');
    const copy = namesOf(resources);
    for (const [category, set] of names) {
      for (const name of set) {
        addName(copy, category, name);
        pending.push({ resources, category, name, unfiltered: false });
      }
    }
  }
  const holders = new Map<string, { readonly reference: PdfReference; readonly resources: PdfDictionaryEntries }>();
  // The names streams copied unfiltered use, by the dictionary they are looked up in, each queued once, so that `pending` grows with the names and not with the streams that use them.
  const reached = new Map<PdfDictionaryEntries, UsedNames>();
  const scanned = new Set<PdfDictionaryEntries | string>();
  // Reads a stream copied unfiltered, whose names `resources` resolves: its own or those of `holder` when `own` is set, and the page's otherwise.
  const scan = (stream: PdfStream, resources: PdfDictionaryEntries | undefined, own: boolean, holder: PdfReference | undefined): void => {
    const decoded = decodedBytesOrError(document, stream);
    if (decoded instanceof Error) {
      throw decoded;
    }
    budget.contentBytes += decoded.byteLength;
    if (budget.contentBytes > budget.maxContentBytes) {
      throw tooManyBytes(budget.maxContentBytes);
    }
    const storage: OperandStorage = { kind: 'known', values: [], surplus: 0 };
    const names: UsedNames = new Map();
    const useName = (category: ResourceCategory, name: Uint8Array): void => {
      addName(names, category, plan.nameKeys.keyOf(name));
    };
    for (const operation of readTransientContent([decoded], document.maxNesting)) {
      if (++budget.operations > budget.maxOperations) {
        throw tooManyOperations(budget.maxOperations);
      }
      if (budget.operations % STOP_POLL_OPERATIONS === 0) {
        pollStop();
      }
      const { operator } = operation;
      const checked = checkOperands(operator, operation.operands, storage);
      if (checked.kind !== 'known' || resources === undefined) {
        continue;
      }
      if (
        operator === 'BDC' &&
        checked.values[0]?.kind === 'name' &&
        nameIs(checked.values[0].bytes, 'OC') &&
        checked.values[1]?.kind === 'name' &&
        lookup(resources, 'Properties', plan.nameKeys.keyOf(checked.values[1].bytes)) !== undefined
      ) {
        throw usesOptionalContent();
      }
      forEachNameUse(operator, checked.values, operation.inlineImage, useName);
    }
    if (resources === undefined) {
      return;
    }
    const kept = namesOf(resources);
    const followed = reached.get(resources) ?? new Map<ResourceCategory, Set<string>>();
    reached.set(resources, followed);
    for (const [category, set] of names) {
      for (const name of set) {
        addName(kept, category, name);
        if (addName(followed, category, name)) {
          pending.push({ resources, category, name, unfiltered: true });
        }
      }
    }
    if (!own) {
      raise(resources, 'names');
      return;
    }
    raise(resources, 'properties');
    if (holder !== undefined) {
      holders.set(referenceKey(holder), { reference: holder, resources });
    }
  };
  // The Type 3 fonts written directly whose Resources are their own, by the resource dictionary whose entry holds them and the category and name of that entry.
  const directFonts = new Map<PdfDictionaryEntries, Map<string, DirectFont>>();
  const procedures = new Map<string, Set<PdfDictionaryEntries | undefined>>();
  // A form, soft-mask group or tiling pattern copied unfiltered, read with its own Resources or, without them, the page's.
  const scanStream = (value: PdfDirectObject | undefined): void => {
    const object = deref(value);
    if (value?.kind !== 'reference' || object?.kind !== 'stream' || scanned.has(referenceKey(value))) {
      return;
    }
    scanned.add(referenceKey(value));
    const resources = object.dictionary.get(RESOURCES);
    const own = ownResources(plan, resources, deref(resources));
    scan(object, own ?? page, own !== undefined, value);
  };
  // 9.6.5, Table 112: a Type 3 font's glyph procedures read its Resources or, without them, the page's. A font written directly at `place` is recorded there, since its copy is written in the copy of the dictionary that holds it; a procedure is read once for each resource dictionary it reads, since fonts that share it can hold different Resources.
  const scanFont = (value: PdfDirectObject | undefined, place: FontPlace): void => {
    const font = deref(value);
    if (font?.kind !== 'dictionary') {
      return;
    }
    const subtype = deref(font.entries.get(SUBTYPE));
    const charProcs = dictionaryOf(font.entries.get(CHAR_PROCS));
    if (subtype?.kind !== 'name' || !nameIs(subtype.bytes, 'Type3') || charProcs === undefined) {
      return;
    }
    const resources = font.entries.get(RESOURCES);
    const own = ownResources(plan, resources, deref(resources));
    if (value?.kind === 'dictionary' && own !== undefined) {
      const key = `${place.category} ${place.name}`;
      const held = directFonts.get(place.resources) ?? new Map<string, DirectFont>();
      directFonts.set(place.resources, held);
      if (!held.has(key)) {
        held.set(key, { category: place.category, name: place.name, path: place.path, resources: own });
      }
    }
    const fontKey = value?.kind === 'reference' ? referenceKey(value) : font.entries;
    if (scanned.has(fontKey)) {
      return;
    }
    scanned.add(fontKey);
    const holder = value?.kind === 'reference' ? value : undefined;
    const read = own ?? page;
    // Fonts can share one CharProcs dictionary.
    chargeItems(charProcs.size);
    for (const [, procedure] of charProcs.entries()) {
      const stream = deref(procedure);
      if (procedure.kind !== 'reference' || stream?.kind !== 'stream') {
        continue;
      }
      const reads = procedures.get(referenceKey(procedure)) ?? new Set<PdfDictionaryEntries | undefined>();
      procedures.set(referenceKey(procedure), reads);
      if (!reads.has(read)) {
        reads.add(read);
        scan(stream, read, own !== undefined, holder);
      }
      // A font whose procedure another font already read with these Resources holds them all the same.
      if (holder !== undefined && own !== undefined) {
        holders.set(referenceKey(holder), { reference: holder, resources: own });
      }
    }
  };
  // 8.4.5, Table 58: a graphics state's soft mask draws its group, and its Font entry selects a font.
  const scanState = (value: PdfDirectObject | undefined, place: FontPlace): void => {
    const state = dictionaryOf(value);
    const mask = dictionaryOf(state?.get(SOFT_MASK));
    scanStream(mask?.get(GROUP));
    const font = deref(state?.get(FONT));
    if (font?.kind === 'array') {
      scanFont(font.items[0], { ...place, path: [...place.path, FONT, 0] });
    }
  };
  const seen = new Map<PdfDictionaryEntries, Set<string>>();
  for (let reach = pending.pop(); reach !== undefined; reach = pending.pop()) {
    const { resources, category, name, unfiltered } = reach;
    if (category === 'XObject' && !unfiltered) {
      continue;
    }
    const key = `${category} ${name}`;
    const done = seen.get(resources) ?? new Set<string>();
    seen.set(resources, done);
    if (done.has(key)) {
      continue;
    }
    done.add(key);
    const value = lookup(resources, category, name);
    const place: FontPlace = { resources, category, name, path: [] };
    if (category === 'ExtGState') {
      scanState(value, place);
    } else if (category === 'Font') {
      scanFont(value, place);
    } else if (category === 'Pattern') {
      // 8.7.3.1 and 8.7.4.1: a tiling pattern, PatternType 1, is a content stream; a shading pattern, 2, can carry a graphics state.
      const pattern = deref(value);
      const entries = pattern?.kind === 'stream' ? pattern.dictionary : pattern?.kind === 'dictionary' ? pattern.entries : undefined;
      const type = numberOf(deref(entries?.get(PATTERN_TYPE)));
      if (type === 1) {
        scanStream(value);
      } else if (type === 2) {
        scanState(entries?.get(EXT_G_STATE), { ...place, path: [EXT_G_STATE] });
      }
    } else if (category === 'XObject') {
      const object = deref(value);
      if (object?.kind !== 'stream') {
        continue;
      }
      const entry = deref(object.dictionary.get(OPTIONAL_CONTENT));
      if (entry !== undefined && entry.kind !== 'null') {
        throw usesOptionalContent();
      }
      const subtype = deref(object.dictionary.get(SUBTYPE));
      if (subtype?.kind === 'name' && nameIs(subtype.bytes, 'Form')) {
        scanStream(value);
      } else if (value?.kind === 'reference' && object.dictionary.has(ALTERNATES)) {
        plan.images.set(referenceKey(value), value);
      }
    }
  }
  // A dictionary whose copy differs from it: one its pruning changes, or one holding a font written directly whose Resources are such a dictionary.
  const shared = new Set<Container>();
  // The categories kept whole that the copies of several dictionaries hold, each of which can take a value holding it.
  const sharedCategories = new Set<Container>();
  const prune = resourcePruner(plan.nameKeys, deref, category => {
    shared.add(category);
    sharedCategories.add(category);
  });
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
  const dictionaries = new Map<PdfDictionaryEntries, PdfDictionaryEntries>();
  const building = new Set<PdfDictionaryEntries>();
  // What `replacedAt` made of each object, by the length of the path from it to the font.
  const replacements = new Map<PdfObject, Map<number, PdfDirectObject | undefined>>();
  // The copies of Resources written in a font.
  const embedded = new Set<PdfDictionaryEntries>();
  // The levels of arrays and dictionaries in a value written directly, itself included, kept by the identity of each array and dictionary walked, so that a copy written in the copies holding it is walked once. A category that several copies hold is written as an object of its own, so it adds none.
  const heights = new Map<Container, number>();
  const heightOf = (value: PdfDirectObject): number => {
    if (value.kind !== 'dictionary' && value.kind !== 'array') {
      return 0;
    }
    const container = containerOf(value);
    if (sharedCategories.has(container)) {
      return 0;
    }
    const known = heights.get(container);
    if (known !== undefined) {
      return known;
    }
    let below = 0;
    for (const item of value.kind === 'dictionary' ? Array.from(value.entries.entries(), ([, entry]) => entry) : value.items) {
      below = Math.max(below, heightOf(item));
    }
    heights.set(container, below + 1);
    return below + 1;
  };
  // A copy whose Resources nest in it deeper than the source's maxNesting could not be read back under it (as parseObject refuses a parsed value), and the walks over the copy recurse once a level.
  const tooDeepCopy = (): ResourceLimitError =>
    new ResourceLimitError(
      'max-nesting',
      `the copy of a resource dictionary, with the Resources of the Type 3 fonts written directly in it, nests deeper than maxNesting (${String(document.maxNesting)})`,
    );
  // The copy of a dictionary, each font written directly in it whose Resources change written as a copy holding their copy. A font whose Resources lead back to the dictionary holding it would hold its own copy, which no direct object can, so it is refused. `depth` is the level of arrays and dictionaries the copy is written at, counted from the object that holds it, and a copy that holds such a font with everything written in it must nest no deeper than maxNesting; a copy already made and reached again is checked where it is written again, by the height of the copy holding it.
  const copyOf = (resources: PdfDictionaryEntries, level: Pruning, depth: number): PdfDictionaryEntries => {
    const known = dictionaries.get(resources);
    if (known !== undefined) {
      return known;
    }
    if (building.has(resources)) {
      throw new UnsupportedFeatureError(
        'a Type 3 font written directly holds, through its Resources, the resource dictionary it is written in',
        'optional-content',
      );
    }
    building.add(resources);
    const replaced = new Map<ResourceCategory, Map<string, PdfDirectObject>>();
    for (const font of directFonts.get(resources)?.values() ?? []) {
      const inner = pruning.get(font.resources);
      if (inner === undefined || !changes.has(font.resources)) {
        continue;
      }
      // The font's Resources are written in the font dictionary, which `path` leads to from the entry of the category dictionary.
      const fontDepth = depth + 3 + font.path.length;
      if (fontDepth > document.maxNesting) {
        throw tooDeepCopy();
      }
      const copy = copyOf(font.resources, inner, fontDepth);
      const value = replacedAt(lookup(resources, font.category, font.name), font.path, entries => {
        if (embedded.has(copy)) {
          shared.add(copy);
        }
        embedded.add(copy);
        chargeItems(entries.size);
        const written = new PdfDictionaryEntries(entries.entries());
        written.set(RESOURCES, { kind: 'dictionary', entries: copy });
        return { kind: 'dictionary', entries: written };
      });
      if (value !== undefined) {
        // The value is at the third level of the copy, whether or not the category holding it is one another copy holds.
        if (depth + 1 + heightOf(value) > document.maxNesting) {
          throw tooDeepCopy();
        }
        const names = replaced.get(font.category) ?? new Map<string, PdfDirectObject>();
        replaced.set(font.category, names);
        names.set(font.name, value);
      }
    }
    building.delete(resources);
    const copy = prune(resources, used.get(resources), level, replaced);
    if (replaced.size > 0 && depth - 1 + heightOf({ kind: 'dictionary', entries: copy }) > document.maxNesting) {
      throw tooDeepCopy();
    }
    dictionaries.set(resources, copy);
    return copy;
  };
  // `value` with the font dictionary that `path` leads to replaced by what `font` makes of it, every dictionary and array on the way a new one, or undefined when the path leads to no dictionary. Each object is replaced once, by its length of path, which tells the paths apart, so that all the names that lead to it hold the one replacement.
  const replacedAt = (
    value: PdfDirectObject | undefined,
    path: ReadonlyArray<Uint8Array | number>,
    font: (entries: PdfDictionaryEntries) => PdfDirectObject,
  ): PdfDirectObject | undefined => {
    const object = deref(value);
    if (object?.kind !== 'dictionary' && object?.kind !== 'array') {
      return undefined;
    }
    const known = replacements.get(object) ?? new Map<number, PdfDirectObject | undefined>();
    replacements.set(object, known);
    let made = known.get(path.length);
    if (known.has(path.length)) {
      if (made?.kind === 'dictionary' || made?.kind === 'array') {
        shared.add(containerOf(made));
      }
      return made;
    }
    const [step, ...rest] = path;
    if (step === undefined) {
      made = object.kind === 'dictionary' ? font(object.entries) : undefined;
    } else if (typeof step === 'number') {
      const item = object.kind === 'array' ? replacedAt(object.items[step], rest, font) : undefined;
      if (object.kind === 'array' && item !== undefined) {
        chargeItems(object.items.length);
        made = { kind: 'array', items: object.items.with(step, item) };
      }
    } else {
      const entry = object.kind === 'dictionary' ? replacedAt(object.entries.get(step), rest, font) : undefined;
      if (object.kind === 'dictionary' && entry !== undefined) {
        chargeItems(object.entries.size);
        const entries = new PdfDictionaryEntries(object.entries.entries());
        entries.set(step, entry);
        made = { kind: 'dictionary', entries };
      }
    }
    known.set(path.length, made);
    return made;
  };
  // The copies are written as the Resources entry of a form, a form variant or a holder, each an object whose dictionary is the first level.
  for (const [resources, level] of pruning) {
    copyOf(resources, level, 2);
  }
  return { dictionaries, holders: [...holders.values()].filter(({ resources }) => dictionaries.get(resources) !== resources), shared };
};
