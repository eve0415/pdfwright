import type { Membership, SelectedGroups } from '../content/optionalContent.ts';
import type { PdfDirectObject, PdfObject, PdfReference } from '../object/pdfObject.ts';
import type { StreamBytes } from '../object/streamBytes.ts';
import type { PageCopy } from './copyPage.ts';
import type { Container, FilteredContent, FormVariant, LayerFilterBudget } from './filterLayers.ts';
import type { CopiedObject } from './placementHost.ts';

import { MAX_EXPRESSION_DEPTH, OptionalContent } from '../content/optionalContent.ts';
import { unreadable } from '../error/unreadable.ts';
import { VALUE_WEIGHT } from '../error/workBudget.ts';
import { deflateStreamBytes } from '../flate/deflateStreamBytes.ts';
import { dictionaryOf, latin1, nameOf, referenceKey } from '../object/objectValues.ts';
import { PdfDictionaryEntries } from '../object/pdfDictionaryEntries.ts';
import { pdfName } from '../object/pdfObject.ts';
import { chargeItems } from '../operation/itemWork.ts';
import { currentMeter } from '../operation/operation.ts';

import { containerOf, filterLayers, LayerPlan, layerResources } from './filterLayers.ts';

const TYPE = pdfName('Type').bytes;
const RESOURCES = pdfName('Resources').bytes;
const XOBJECT = pdfName('XObject').bytes;
const FILTER = pdfName('Filter').bytes;
const OPTIONAL_CONTENT = pdfName('OC').bytes;
const ALTERNATES = pdfName('Alternates').bytes;
const OC_PROPERTIES = pdfName('OCProperties').bytes;
const GROUPS = pdfName('OCGs').bytes;
const EXPRESSION = pdfName('VE').bytes;
const FLATE = pdfName('FlateDecode');
// A variant copies its form's dictionary but for these entries: its data is new and Flate-encoded, and it is no longer optional.
const DROPPED: ReadonlySet<string> = new Set(['OC', 'Filter', 'DecodeParms', 'Length', 'DL']);

// Filtered output is Flate-encoded before the form record keeps it, charged as the placement charges the content streams it joins.
const encoded = (bytes: Uint8Array): Uint8Array => {
  currentMeter().charge(bytes.byteLength);
  return deflateStreamBytes(bytes);
};

// A reader that keeps each value whose visibility the filter asks for, a property list or a form or image OC entry, so that the groups the page's content names can be listed.
class NamingOptionalContent extends OptionalContent {
  readonly named: Array<PdfDirectObject> = [];
  private readonly seen = new Set<string | PdfDictionaryEntries>();

  override membership(value: PdfDirectObject | undefined): Membership {
    const key = value?.kind === 'reference' ? referenceKey(value) : value?.kind === 'dictionary' ? value.entries : undefined;
    if (value !== undefined && key !== undefined && !this.seen.has(key)) {
      this.seen.add(key);
      this.named.push(value);
    }
    return super.membership(value);
  }
}

// Defined outside placeSelection, so that the form record it reaches keeps the overlay and the copies but not the source document, which closures made there share a scope with.
const overlayLookup =
  (overlay: ReadonlyMap<number, CopiedObject>, at: PageCopy['at']): PageCopy['at'] =>
  id =>
    overlay.get(id) ?? at(id);

// The form variants and alternate images added to one copy of XObject resources, by name, each with the id it is written under, with how many resource dictionaries hold that copy and, once it is written as an object of its own, its reference.
interface AddedForms {
  holders: number;
  readonly names: Map<string, number>;
  written: PdfReference | undefined;
}

// Gives each copy that leads from `roots` to one the overlay replaces an object of its own there. A copy is written once however many placements of the page reference it, so one left as it was would lead this placement to what a `merge` placement writes, or that one to what this one does.
const separateHolders = (roots: ReadonlyArray<PdfDirectObject | undefined>, overlay: Map<number, CopiedObject>, at: PageCopy['at']): void => {
  const changed = [...overlay.keys()].filter(id => id >= 0);
  if (changed.length === 0) {
    return;
  }
  // The copies that reference each copy reached, and the values left to read, each with the copy that holds it.
  const holders = new Map<number, Array<number>>();
  const pending: Array<{ readonly value: PdfDirectObject; readonly holder: number | undefined }> = [];
  const push = (value: PdfDirectObject | undefined, holder: number | undefined): void => {
    if (value?.kind === 'reference' || value?.kind === 'array' || value?.kind === 'dictionary') {
      pending.push({ value, holder });
    }
  };
  for (const root of roots) {
    push(root, undefined);
  }
  for (let item = pending.pop(); item !== undefined; item = pending.pop()) {
    const { value, holder } = item;
    if (value.kind === 'reference') {
      const id = value.objectNumber;
      const known = holders.get(id);
      const listed = known ?? [];
      if (holder !== undefined) {
        listed.push(holder);
      }
      if (known === undefined) {
        holders.set(id, listed);
        const copy = at(id);
        push(copy?.kind === 'stream' ? { kind: 'dictionary', entries: copy.dictionary } : copy?.value, id);
      }
    } else if (value.kind === 'array') {
      chargeItems(value.items.length);
      for (const child of value.items) {
        push(child, holder);
      }
    } else if (value.kind === 'dictionary') {
      chargeItems(value.entries.size);
      for (const [, child] of value.entries.entries()) {
        push(child, holder);
      }
    }
  }
  for (let id = changed.pop(); id !== undefined; id = changed.pop()) {
    for (const holder of holders.get(id) ?? []) {
      const copy = overlay.has(holder) ? undefined : at(holder);
      if (copy !== undefined) {
        overlay.set(holder, { ...copy });
        changed.push(holder);
      }
    }
  }
};

/** What a placement under a selection reads: the page copy, its content decoded and joined, the selection, what happens to content outside any optional content, the budget the filter counts against, and how the placement reads objects it does not copy. */
export interface SelectionInput {
  readonly page: PageCopy;
  readonly content: StreamBytes;
  readonly selection: SelectedGroups;
  readonly unlayered: 'keep' | 'drop';
  readonly budget: LayerFilterBudget;
  readonly outside: <R>(read: () => R) => R;
}

/** What a placement under a selection writes in place of the page's content and Resources. */
export interface SelectedPlacement {
  /** The form's Resources, a new dictionary whose references name copies: written directly, or, when a form variant or another copied stream holds it too, a reference to it that `at` looks up. */
  readonly resources: PdfDirectObject;
  /** The page's filtered content, Flate-encoded. */
  readonly content: Uint8Array;
  /** Looks up copies as the page copy does, with each form variant and each resource dictionary that several objects hold under a new negative id and the images and unfiltered streams the filter changes, with the objects that lead to them, written in place of their copies. */
  readonly at: PageCopy['at'];
  /** The groups OCProperties OCGs lists, in its order, that the page's content names and the selection turns on. */
  readonly kept: ReadonlyArray<PdfReference>;
}

/**
 * Filters a copied page to what it draws under a selection and writes the result over the copy, changing none of the copies the placement host keeps (ISO 32000-1:2008, 8.11.3.1).
 * The filter reads the source, so its plan names source objects; each is mapped to its copy through the page copy's references, and the pruned resource dictionaries, whose category dictionaries the page copy does not list, are rebuilt from the copies as new dictionaries, each written once however many streams read it.
 * A form variant is a new stream copying its form's dictionary without OC; an image drawn that has an OC or Alternates entry and a soft-mask group, tiling pattern, form or Type 3 font copied unfiltered whose Resources change are written as new objects in place of their copies, and so is each object that leads to one of these, so that another placement of the same page, earlier or later, uses the copies as they were.
 */
export const placeSelection = ({ page, content, selection, unlayered, budget, outside }: SelectionInput): SelectedPlacement => {
  const { source } = page;
  const sourceDeref = (value: PdfDirectObject | undefined): PdfObject | undefined => {
    try {
      return source.objects.deref(value);
    } catch (error: unknown) {
      if (!unreadable(error)) {
        throw error;
      }
      return undefined;
    }
  };
  const copyDeref = (value: PdfDirectObject | undefined, at: PageCopy['at'] = page.at): PdfDirectObject | undefined => {
    if (value?.kind !== 'reference') {
      return value;
    }
    const copy = at(value.objectNumber);
    return copy?.kind === 'value' ? copy.value : undefined;
  };
  const optionalContent = new NamingOptionalContent(source, selection);
  // Reading the configuration reads OCProperties, which the form does not copy.
  outside(() => optionalContent.membership(undefined));
  const object = sourceDeref(page.resourceReference);
  const resources = object?.kind === 'dictionary' ? object.entries : undefined;
  const plan = new LayerPlan();
  const filter = { document: source, optionalContent, unlayered, budget, plan };
  const filtered = filterLayers(content, resources, filter);
  const pruned = layerResources(filter, resources);

  const ids = new Map<string, Array<number>>();
  for (const { reference, id } of page.references) {
    const key = referenceKey(reference);
    const known = ids.get(key) ?? [];
    known.push(id);
    ids.set(key, known);
  }
  const overlay = new Map<number, CopiedObject>();
  const placedAt = overlayLookup(overlay, page.at);

  // The variants drawn, each with the id it is written under; a variant whose form has no copy is not written, and the name drawing it resolves to nothing.
  const fresh = new Map<FormVariant, { readonly id: number; readonly copy: Extract<CopiedObject, { kind: 'stream' }> }>();
  for (const variant of plan.variants) {
    const [formId] = ids.get(referenceKey(variant.form)) ?? [];
    const copy = formId === undefined ? undefined : page.at(formId);
    if (variant.content !== undefined && copy?.kind === 'stream') {
      fresh.set(variant, { id: -1 - fresh.size, copy });
    }
  }
  let nextId = -1 - fresh.size;
  // Writes `value` as an object of its own, under a new id.
  const objectOf = (value: PdfDirectObject): PdfReference => {
    const id = nextId--;
    overlay.set(id, { kind: 'value', value });
    return { kind: 'reference', objectNumber: id, generation: 0 };
  };
  // The objects written for the values the pruned dictionaries hold more than once.
  const sharedObjects = new Map<Container, PdfReference>();
  // What fills the shared objects whose values are not written yet, which is done apart from the values holding them, since one can hold itself and chains of them can be long.
  const unfilled: Array<() => void> = [];
  // `kept`, a value of a pruned dictionary, written with the values of `copy` that stand where it keeps those of `original`: what it keeps as it is takes the copy's value, and a dictionary or array it makes anew is made anew of the copy's, as an object of its own where the pruned dictionaries hold it more than once.
  const translate = (kept: PdfDirectObject, original: PdfDirectObject | undefined, copy: PdfDirectObject | undefined): PdfDirectObject | undefined => {
    currentMeter().charge(VALUE_WEIGHT);
    if (copy === undefined || kept === original || (kept.kind !== 'dictionary' && kept.kind !== 'array')) {
      return copy;
    }
    const container = containerOf(kept);
    const known = sharedObjects.get(container);
    if (known !== undefined) {
      return known;
    }
    const from = sourceDeref(original);
    const to = copyDeref(copy);
    if (to?.kind !== kept.kind) {
      return copy;
    }
    let made: PdfDirectObject;
    let fill: () => void;
    if (kept.kind === 'dictionary') {
      const entries = new PdfDictionaryEntries();
      made = { kind: 'dictionary', entries };
      fill = () => {
        for (const [key, value] of kept.entries.entries()) {
          const written = translate(value, from?.kind === 'dictionary' ? from.entries.get(key) : undefined, dictionaryOf(to)?.get(key));
          if (written !== undefined) {
            entries.set(key, written);
          }
        }
      };
    } else {
      const copied = to.kind === 'array' ? to.items : [];
      const items: Array<PdfDirectObject> = [];
      made = { kind: 'array', items };
      fill = () => {
        for (const [index, item] of kept.items.entries()) {
          items.push(translate(item, from?.kind === 'array' ? from.items[index] : undefined, copied[index]) ?? { kind: 'null' });
        }
      };
    }
    if (!pruned.shared.has(container)) {
      fill();
      return made;
    }
    const object = objectOf(made);
    sharedObjects.set(container, object);
    unfilled.push(fill);
    return object;
  };
  // `translate` with every shared object it reaches filled.
  const translated: typeof translate = (kept, original, copy) => {
    const written = translate(kept, original, copy);
    for (let fill = unfilled.pop(); fill !== undefined; fill = unfilled.pop()) {
      fill();
    }
    return written;
  };
  // The names filtered streams add to the XObject dictionary that a resource dictionary keeps whole, by its reference, or to the XObject resources of one that prunes them or writes them directly, for which nothing else reads them.
  const addedForms = new Map<string, AddedForms>();
  const formsOf = (dictionary: PdfDictionaryEntries | undefined): AddedForms => {
    // A category that pruning changes is a new dictionary written directly, so one still held by reference is kept whole.
    const kept = dictionary === undefined ? undefined : (pruned.dictionaries.get(dictionary) ?? dictionary).get(XOBJECT);
    const key = kept?.kind === 'reference' ? referenceKey(kept) : undefined;
    const forms = (key === undefined ? undefined : addedForms.get(key)) ?? { holders: 0, names: new Map(), written: undefined };
    if (key !== undefined) {
      addedForms.set(key, forms);
    }
    forms.holders++;
    return forms;
  };
  // What reads each source resource dictionary, a dictionary the page lacks included: how many objects written here hold its copy, and the names its filtered streams add to its XObject resources, undefined for none.
  const readers = new Map<PdfDictionaryEntries | undefined, { holders: number; forms: AddedForms | undefined; written: PdfReference | undefined }>();
  const readerOf = (dictionary: PdfDictionaryEntries | undefined) => {
    const known = readers.get(dictionary) ?? { holders: 0, forms: undefined, written: undefined };
    readers.set(dictionary, known);
    return known;
  };
  const record = (dictionary: PdfDictionaryEntries | undefined, stream: FilteredContent): void => {
    const reader = readerOf(dictionary);
    reader.holders++;
    for (const [name, drawn] of stream.names) {
      const id = 'image' in drawn ? ids.get(referenceKey(drawn.image))?.[0] : fresh.get(drawn)?.id;
      if (id !== undefined) {
        reader.forms ??= formsOf(dictionary);
        reader.forms.names.set(name, id);
      }
    }
  };
  record(resources, filtered);
  for (const variant of fresh.keys()) {
    if (variant.content !== undefined) {
      record(variant.resources, variant.content);
    }
  }
  for (const { reference, resources: held } of pruned.holders) {
    readerOf(held).holders += ids.get(referenceKey(reference))?.length ?? 0;
  }
  // The XObject resources `copy` with the names of `forms` added. An XObject dictionary that several resource dictionaries keep whole is written once, as an object they all name, so that what is held and written grows with its entries and not with those dictionaries.
  const xObjectsFor = (forms: AddedForms, copy: PdfDirectObject | undefined): PdfDirectObject => {
    if (forms.written !== undefined) {
      return forms.written;
    }
    const held = dictionaryOf(copyDeref(copy));
    chargeItems((held?.size ?? 0) + forms.names.size);
    const entries = new PdfDictionaryEntries(held?.entries());
    for (const [name, id] of forms.names) {
      entries.set(pdfName(name).bytes, { kind: 'reference', objectNumber: id, generation: 0 });
    }
    const value: PdfDirectObject = { kind: 'dictionary', entries };
    if (forms.holders < 2) {
      return value;
    }
    forms.written = objectOf(value);
    return forms.written;
  };
  // The copy of the source resource dictionary `dictionary`, held as `original` in the source and as `copy` in the copy, pruned as the plan prunes it, with the names its filtered streams add. One that several objects hold, as forms without Resources all hold the page's, is made once and written as an object they all name, so that what is held and written grows with the dictionary and not with its holders.
  const resourcesFor = (
    dictionary: PdfDictionaryEntries | undefined,
    original: PdfDirectObject | undefined,
    copy: PdfDirectObject | undefined,
  ): PdfDirectObject => {
    const reader = readerOf(dictionary);
    if (reader.written !== undefined) {
      return reader.written;
    }
    const kept = dictionary === undefined ? undefined : (pruned.dictionaries.get(dictionary) ?? dictionary);
    // The Resources of fonts written directly can be an object written already.
    const written = kept === undefined ? undefined : copyDeref(translated({ kind: 'dictionary', entries: kept }, original, copy), placedAt);
    const entries = new PdfDictionaryEntries(dictionaryOf(written)?.entries());
    if (reader.forms !== undefined) {
      entries.set(XOBJECT, xObjectsFor(reader.forms, entries.get(XOBJECT)));
    }
    const value: PdfDirectObject = { kind: 'dictionary', entries };
    if (reader.holders < 2) {
      return value;
    }
    reader.written = objectOf(value);
    return reader.written;
  };

  for (const [variant, { id, copy }] of fresh) {
    if (variant.content === undefined) {
      continue;
    }
    const dictionary = new PdfDictionaryEntries([...copy.dictionary.entries()].filter(([key]) => !DROPPED.has(latin1(key))));
    dictionary.set(FILTER, FLATE);
    // 7.8.3: the names of a form without Resources of its own resolve against the page's, as the filter read them, so the variant is given those explicitly.
    const form = sourceDeref(variant.form);
    const own = form?.kind === 'stream' ? form.dictionary.get(RESOURCES) : undefined;
    const [original, copied] = sourceDeref(own)?.kind === 'dictionary' ? [own, copy.dictionary.get(RESOURCES)] : [page.resourceReference, page.copy.resources];
    dictionary.set(RESOURCES, resourcesFor(variant.resources, original, copied));
    overlay.set(id, { kind: 'stream', dictionary, data: encoded(variant.content.bytes), views: false });
  }
  // 8.11.3.3: an image drawn in kept content is drawn whatever its OC entry says, and 8.9.5.4: no alternate is drawn in its place.
  for (const reference of plan.images.values()) {
    for (const id of ids.get(referenceKey(reference)) ?? []) {
      const copy = page.at(id);
      if (copy?.kind === 'stream') {
        const dictionary = new PdfDictionaryEntries(copy.dictionary.entries());
        dictionary.delete(OPTIONAL_CONTENT);
        dictionary.delete(ALTERNATES);
        overlay.set(id, { ...copy, dictionary });
      }
    }
  }
  for (const { reference, resources: held } of pruned.holders) {
    const holder = sourceDeref(reference);
    const original = holder?.kind === 'stream' ? holder.dictionary : holder?.kind === 'dictionary' ? holder.entries : undefined;
    for (const id of ids.get(referenceKey(reference)) ?? []) {
      const copy = page.at(id);
      const copied = copy?.kind === 'stream' ? copy.dictionary : copy?.value.kind === 'dictionary' ? copy.value.entries : undefined;
      if (copy === undefined || copied === undefined) {
        continue;
      }
      const entries = new PdfDictionaryEntries(copied.entries());
      entries.set(RESOURCES, resourcesFor(held, original?.get(RESOURCES), copied.get(RESOURCES)));
      overlay.set(id, copy.kind === 'stream' ? { ...copy, dictionary: entries } : { kind: 'value', value: { kind: 'dictionary', entries } });
    }
  }

  // ISO 32000-1:2008, 8.11.2.1 and 8.11.4.3, Table 101: the groups the configuration lists, in its order, read outside the copy.
  const listed = outside(() => {
    const properties = sourceDeref(page.catalog?.get(OC_PROPERTIES));
    const groups = properties?.kind === 'dictionary' ? sourceDeref(properties.entries.get(GROUPS)) : undefined;
    const items = groups?.kind === 'array' ? groups.items : [];
    currentMeter().charge(VALUE_WEIGHT * items.length);
    return items.filter(item => item.kind === 'reference');
  });
  const listedKeys = new Set(listed.map(referenceKey));
  // 8.11.2.2, Table 99: a membership dictionary names groups in OCGs, a group or an array of them, and in VE, a visibility expression of nested arrays.
  const named = new Set<string>();
  // Each object is walked once, so that an expression whose arrays share or reach back to others costs its size, as the reader's memoised reads do.
  const walked = new Set<string>();
  const collect = (value: PdfDirectObject | undefined, depth: number): void => {
    currentMeter().charge(VALUE_WEIGHT);
    if (value?.kind === 'reference') {
      const key = referenceKey(value);
      named.add(key);
      if (listedKeys.has(key) || walked.has(key)) {
        return;
      }
      walked.add(key);
    }
    const resolved = value?.kind === 'reference' ? sourceDeref(value) : value;
    if (resolved?.kind === 'array' && depth < MAX_EXPRESSION_DEPTH) {
      for (const item of resolved.items) {
        collect(item, depth + 1);
      }
    }
  };
  for (const value of optionalContent.named) {
    if (value.kind === 'reference') {
      named.add(referenceKey(value));
    }
    const resolved = value.kind === 'reference' && listedKeys.has(referenceKey(value)) ? undefined : sourceDeref(value);
    if (resolved?.kind === 'dictionary' && nameOf(sourceDeref(resolved.entries.get(TYPE))) === 'OCMD') {
      collect(resolved.entries.get(GROUPS), 0);
      collect(resolved.entries.get(EXPRESSION), 0);
    }
  }
  const kept: Array<PdfReference> = [];
  const reported = new Set<string>();
  for (const reference of listed) {
    const key = referenceKey(reference);
    if (named.has(key) && selection.on.has(key) && !reported.has(key)) {
      reported.add(key);
      kept.push(reference);
    }
  }

  const written = resourcesFor(resources, page.resourceReference, page.copy.resources);
  separateHolders([written, page.copy.group], overlay, placedAt);
  return {
    resources: written,
    content: encoded(filtered.bytes),
    at: placedAt,
    kept,
  };
};
