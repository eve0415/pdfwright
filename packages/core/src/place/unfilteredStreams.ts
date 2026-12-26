import type { OperandStorage } from '../content/operands.ts';
import type { ResourceCategory } from '../document/resourceSharing.ts';
import type { PdfStream } from '../object/objectValues.ts';
import type { PdfDictionaryEntries } from '../object/pdfDictionaryEntries.ts';
import type { PdfDirectObject, PdfReference } from '../object/pdfObject.ts';
import type { LayerFilter } from './layerPlan.ts';
import type { Pruning, UsedNames } from './resourceNames.ts';
import type { ResourceObjects } from './resourceObjects.ts';

import { forEachNameUse } from '../content/nameUses.ts';
import { checkOperands } from '../content/operands.ts';
import { UnsupportedFeatureError } from '../error/unsupportedFeatureError.ts';
import { decodedBytesOrError } from '../filter/readStream.ts';
import { nameIs } from '../object/nameBytes.ts';
import { numberOf, referenceKey } from '../object/objectValues.ts';
import { pdfName } from '../object/pdfObject.ts';
import { chargeItems } from '../operation/itemWork.ts';
import { pollStop } from '../operation/operation.ts';
import { readTransientContent, STOP_POLL_OPERATIONS } from '../parse/contentOperations.ts';

import { ownResources, tooManyBytes, tooManyOperations } from './layerPlan.ts';
import { addName } from './resourceNames.ts';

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

/** An object whose own Resources a stream copied unfiltered reads, with that dictionary. */
export interface ResourceHolder {
  readonly reference: PdfReference;
  readonly resources: PdfDictionaryEntries;
}

/** A Type 3 font written directly where `path` leads from the entry `name` of `category`, and its own Resources. */
export interface DirectFont {
  readonly category: ResourceCategory;
  readonly name: string;
  readonly path: ReadonlyArray<Uint8Array | number>;
  readonly resources: PdfDictionaryEntries;
}

/** The resource dictionaries the streams of a placement read, filtered or not, and what is to be kept of each. */
export interface ReachedResources {
  /** How each dictionary read is pruned, in the order they were reached. */
  readonly pruning: ReadonlyMap<PdfDictionaryEntries, Pruning>;
  /** The names looked up in each dictionary. */
  readonly used: ReadonlyMap<PdfDictionaryEntries, UsedNames>;
  /** The Type 3 fonts written directly whose Resources are their own, by the resource dictionary whose entry holds them and the category and name of that entry. */
  readonly directFonts: ReadonlyMap<PdfDictionaryEntries, ReadonlyMap<string, DirectFont>>;
  /** The objects held by reference whose own Resources a stream copied unfiltered reads, by reference, in the order they were reached. */
  readonly holders: ReadonlyMap<string, ResourceHolder>;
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

const usesOptionalContent = (): UnsupportedFeatureError =>
  new UnsupportedFeatureError(
    'a soft-mask group, tiling pattern, Type 3 glyph procedure or form they draw, which are copied unfiltered, uses optional content',
    'optional-content',
  );

class UnfilteredStreams implements ReachedResources {
  private readonly context: LayerFilter;
  private readonly page: PdfDictionaryEntries | undefined;
  private readonly objects: ResourceObjects;
  readonly pruning: Map<PdfDictionaryEntries, Pruning> = new Map();
  readonly used: Map<PdfDictionaryEntries, UsedNames> = new Map();
  readonly directFonts: Map<PdfDictionaryEntries, Map<string, DirectFont>> = new Map();
  readonly holders: Map<string, ResourceHolder> = new Map();
  private readonly pending: Array<Reach> = [];
  // The names streams copied unfiltered use, by the dictionary they are looked up in, each queued once, so that `pending` grows with the names and not with the streams that use them.
  private readonly reached = new Map<PdfDictionaryEntries, UsedNames>();
  private readonly scanned = new Set<PdfDictionaryEntries | string>();
  private readonly procedures = new Map<string, Set<PdfDictionaryEntries | undefined>>();

  constructor(context: LayerFilter, page: PdfDictionaryEntries | undefined, objects: ResourceObjects) {
    this.context = context;
    this.page = page;
    this.objects = objects;
  }

  private raise(resources: PdfDictionaryEntries, level: Pruning): void {
    const current = this.pruning.get(resources);
    if (current === undefined || PRUNING_ORDER.indexOf(level) > PRUNING_ORDER.indexOf(current)) {
      this.pruning.set(resources, level);
    }
  }

  private namesOf(resources: PdfDictionaryEntries): UsedNames {
    let names = this.used.get(resources);
    if (names === undefined) {
      names = new Map();
      this.used.set(resources, names);
    }
    return names;
  }

  // Reads a stream copied unfiltered, whose names `resources` resolves: its own or those of `holder` when `own` is set, and the page's otherwise.
  private scan(stream: PdfStream, resources: PdfDictionaryEntries | undefined, own: boolean, holder: PdfReference | undefined): void {
    const { plan, document, budget } = this.context;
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
        this.objects.lookup(resources, 'Properties', plan.nameKeys.keyOf(checked.values[1].bytes)) !== undefined
      ) {
        throw usesOptionalContent();
      }
      forEachNameUse(operator, checked.values, operation.inlineImage, useName);
    }
    if (resources === undefined) {
      return;
    }
    const kept = this.namesOf(resources);
    const followed = this.reached.get(resources) ?? new Map<ResourceCategory, Set<string>>();
    this.reached.set(resources, followed);
    for (const [category, set] of names) {
      for (const name of set) {
        addName(kept, category, name);
        if (addName(followed, category, name)) {
          this.pending.push({ resources, category, name, unfiltered: true });
        }
      }
    }
    if (!own) {
      this.raise(resources, 'names');
      return;
    }
    this.raise(resources, 'properties');
    if (holder !== undefined) {
      this.holders.set(referenceKey(holder), { reference: holder, resources });
    }
  }

  // A form, soft-mask group or tiling pattern copied unfiltered, read with its own Resources or, without them, the page's.
  private scanStream(value: PdfDirectObject | undefined): void {
    const object = this.objects.deref(value);
    if (value?.kind !== 'reference' || object?.kind !== 'stream' || this.scanned.has(referenceKey(value))) {
      return;
    }
    this.scanned.add(referenceKey(value));
    const resources = object.dictionary.get(RESOURCES);
    const own = ownResources(this.context.plan, resources, this.objects.deref(resources));
    this.scan(object, own ?? this.page, own !== undefined, value);
  }

  // 9.6.5, Table 112: a Type 3 font's glyph procedures read its Resources or, without them, the page's. A font written directly at `place` is recorded there, since its copy is written in the copy of the dictionary that holds it; a procedure is read once for each resource dictionary it reads, since fonts that share it can hold different Resources.
  private scanFont(value: PdfDirectObject | undefined, place: FontPlace): void {
    const { objects, scanned, procedures } = this;
    const font = objects.deref(value);
    if (font?.kind !== 'dictionary') {
      return;
    }
    const subtype = objects.deref(font.entries.get(SUBTYPE));
    const charProcs = objects.dictionaryOf(font.entries.get(CHAR_PROCS));
    if (subtype?.kind !== 'name' || !nameIs(subtype.bytes, 'Type3') || charProcs === undefined) {
      return;
    }
    const resources = font.entries.get(RESOURCES);
    const own = ownResources(this.context.plan, resources, objects.deref(resources));
    if (value?.kind === 'dictionary' && own !== undefined) {
      const key = `${place.category} ${place.name}`;
      const held = this.directFonts.get(place.resources) ?? new Map<string, DirectFont>();
      this.directFonts.set(place.resources, held);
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
    const read = own ?? this.page;
    // Fonts can share one CharProcs dictionary.
    chargeItems(charProcs.size);
    for (const [, procedure] of charProcs.entries()) {
      const stream = objects.deref(procedure);
      if (procedure.kind !== 'reference' || stream?.kind !== 'stream') {
        continue;
      }
      const reads = procedures.get(referenceKey(procedure)) ?? new Set<PdfDictionaryEntries | undefined>();
      procedures.set(referenceKey(procedure), reads);
      if (!reads.has(read)) {
        reads.add(read);
        this.scan(stream, read, own !== undefined, holder);
      }
      // A font whose procedure another font already read with these Resources holds them all the same.
      if (holder !== undefined && own !== undefined) {
        this.holders.set(referenceKey(holder), { reference: holder, resources: own });
      }
    }
  }

  // 8.4.5, Table 58: a graphics state's soft mask draws its group, and its Font entry selects a font.
  private scanState(value: PdfDirectObject | undefined, place: FontPlace): void {
    const { objects } = this;
    const state = objects.dictionaryOf(value);
    const mask = objects.dictionaryOf(state?.get(SOFT_MASK));
    this.scanStream(mask?.get(GROUP));
    const font = objects.deref(state?.get(FONT));
    if (font?.kind === 'array') {
      this.scanFont(font.items[0], { ...place, path: [...place.path, FONT, 0] });
    }
  }

  // Follows the names the filtered streams keep, and those of every stream they reach.
  follow(): void {
    const { objects, pending } = this;
    const { plan } = this.context;
    for (const [resources, names] of plan.used) {
      this.raise(resources, plan.unresolved.has(resources) ? 'properties' : 'names');
      const copy = this.namesOf(resources);
      for (const [category, set] of names) {
        for (const name of set) {
          addName(copy, category, name);
          pending.push({ resources, category, name, unfiltered: false });
        }
      }
    }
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
      const value = objects.lookup(resources, category, name);
      const place: FontPlace = { resources, category, name, path: [] };
      if (category === 'ExtGState') {
        this.scanState(value, place);
      } else if (category === 'Font') {
        this.scanFont(value, place);
      } else if (category === 'Pattern') {
        // 8.7.3.1 and 8.7.4.1: a tiling pattern, PatternType 1, is a content stream; a shading pattern, 2, can carry a graphics state.
        const pattern = objects.deref(value);
        const entries = pattern?.kind === 'stream' ? pattern.dictionary : pattern?.kind === 'dictionary' ? pattern.entries : undefined;
        const type = numberOf(objects.deref(entries?.get(PATTERN_TYPE)));
        if (type === 1) {
          this.scanStream(value);
        } else if (type === 2) {
          this.scanState(entries?.get(EXT_G_STATE), { ...place, path: [EXT_G_STATE] });
        }
      } else if (category === 'XObject') {
        const object = objects.deref(value);
        if (object?.kind !== 'stream') {
          continue;
        }
        const entry = objects.deref(object.dictionary.get(OPTIONAL_CONTENT));
        if (entry !== undefined && entry.kind !== 'null') {
          throw usesOptionalContent();
        }
        const subtype = objects.deref(object.dictionary.get(SUBTYPE));
        if (subtype?.kind === 'name' && nameIs(subtype.bytes, 'Form')) {
          this.scanStream(value);
        } else if (value?.kind === 'reference' && object.dictionary.has(ALTERNATES)) {
          plan.images.set(referenceKey(value), value);
        }
      }
    }
  }
}

/** Follows the names the streams filtered with `filter.plan` keep to the streams they use that are copied unfiltered, `page` being the page's resources, reading each with the content reader against `filter.budget`, and tells which resource dictionaries all of them read. A stream copied unfiltered that uses optional content throws UnsupportedFeatureError `optional-content`; an image such a stream draws that has alternate images is recorded in `filter.plan.images`. */
export const followUnfilteredStreams = (filter: LayerFilter, page: PdfDictionaryEntries | undefined, objects: ResourceObjects): ReachedResources => {
  const streams = new UnfilteredStreams(filter, page, objects);
  streams.follow();
  return streams;
};
