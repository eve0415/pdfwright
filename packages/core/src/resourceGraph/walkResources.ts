import type { DocumentInternals } from '../document/documentInternals.ts';
import type { PageEntry } from '../document/pageTree.ts';
import type { ParseReason } from '../error/parseError.ts';
import type { FontOwner } from '../font/loadFont.ts';
import type { PdfDictionaryEntries } from '../object/pdfDictionaryEntries.ts';
import type { PdfDirectObject, PdfObject, PdfReference } from '../object/pdfObject.ts';

import { sameBytes } from '../bytes/compareBytes.ts';
import { isUnreadableObject } from '../document/unreadableObject.ts';
import { ParseError } from '../error/parseError.ts';
import { fontKey, fontResourceOwner, graphicsStateFontOwner } from '../font/loadFont.ts';
import { latin1 } from '../object/objectValues.ts';
import { pdfName } from '../object/pdfObject.ts';
import { chargeItems } from '../operation/itemWork.ts';

import { annotationFlags } from './annotationFlags.ts';
import { shadingPatternState } from './shadingPatternState.ts';

const FONT = pdfName('Font').bytes;
const XOBJECT = pdfName('XObject').bytes;
const PATTERN = pdfName('Pattern').bytes;
const EXT_G_STATE = pdfName('ExtGState').bytes;
const RESOURCES = pdfName('Resources').bytes;
const SOFT_MASK = pdfName('SMask').bytes;
const GROUP = pdfName('G').bytes;
const ANNOTS = pdfName('Annots').bytes;
const APPEARANCE = pdfName('AP').bytes;
const APPEARANCE_STATE = pdfName('AS').bytes;
const FLAGS = pdfName('F').bytes;
const SUBTYPE = pdfName('Subtype').bytes;
const TYPE3 = pdfName('Type3').bytes;
const ROOT = pdfName('Root').bytes;
const ACRO_FORM = pdfName('AcroForm').bytes;
const DEFAULT_RESOURCES = pdfName('DR').bytes;
const APPEARANCES = [
  ['N', pdfName('N').bytes],
  ['R', pdfName('R').bytes],
  ['D', pdfName('D').bytes],
] as const;

const dictionaryOf = (value: PdfObject | undefined): PdfDictionaryEntries | undefined => {
  if (value?.kind === 'dictionary') {
    return value.entries;
  }
  return value?.kind === 'stream' ? value.dictionary : undefined;
};

const referenceKey = (value: PdfDirectObject | undefined): string | undefined =>
  value?.kind === 'reference' ? `${String(value.objectNumber)}.${String(value.generation)}` : undefined;

const referenceOf = (value: PdfDirectObject | undefined): PdfReference | undefined => (value?.kind === 'reference' ? value : undefined);

/** The page entry a walk reached an object from. */
export type WalkEntry = 'Resources' | 'Annots' | 'AcroForm';

/** An object a walk could not parse, and the page entry it was reached from: `reason` is the error's message, and `errorReason` the ParseError's reason where it carries one. */
export interface UnreadableObject {
  readonly from: WalkEntry;
  readonly reason: string;
  readonly errorReason?: ParseReason;
}

/**
 * What a resource dictionary belongs to. A form, pattern or soft-mask group is identified by its reference, which a well-formed file always has because ISO 32000-1:2008, 7.3.8.1 says "All streams shall be indirect objects".
 * An annotation appearance is `printable` when the annotation prints (Table 165) and the appearance is its normal appearance, or the state of a normal appearance subdictionary that AS selects.
 */
export type ResourceOrigin =
  | { readonly kind: 'page' }
  | { readonly kind: 'acroform' }
  | { readonly kind: 'form'; readonly reference: PdfReference | undefined }
  | { readonly kind: 'tiling-pattern'; readonly reference: PdfReference | undefined }
  | { readonly kind: 'type3'; readonly font: PdfReference | undefined; readonly inheritsPageResources: boolean }
  | { readonly kind: 'soft-mask'; readonly group: PdfReference | undefined }
  | { readonly kind: 'annotation'; readonly index: number; readonly state: 'N' | 'R' | 'D'; readonly printable: boolean };

/** A resource dictionary a walk reached, with every origin it was reached through. */
export interface ResourceVisit {
  readonly resources: PdfDictionaryEntries;
  /** The dictionary's own reference when it is an indirect object. */
  readonly reference?: PdfReference;
  readonly origins: ReadonlyArray<ResourceOrigin>;
}

/** A font dictionary a walk reached: from a Font resource or a graphics state's Font entry. */
export interface FontVisit {
  readonly value: PdfDirectObject;
  readonly dictionary: PdfDictionaryEntries;
  /** The name of the Font resource, or of the ExtGState resource whose Font entry holds the font; empty for a font in an indirect graphics state parameter dictionary (see `graphicsStateFontOwner`). */
  readonly name: Uint8Array;
  /** The owner that `fontKey` in `font/loadFont.ts` takes with `name` to key a direct font as the content interpreter does. */
  readonly owner: string;
}

export interface ResourceWalk {
  /** The page's Resources value, own or inherited, as `inherited` in `document/loadedPage.ts` finds it with the caller's inheritance cache. */
  readonly resources: PdfDirectObject | undefined;
  /** The owner of the page's resource dictionary that names its direct fonts, as `pageResourcesOwner` in `font/loadFont.ts` gives it; `page` when absent. */
  readonly owner?: string;
  /** Called once per resource dictionary after the walk, in the order the walk read them. */
  readonly visit?: (visit: ResourceVisit) => void;
  /** The indirect categories that walks given the same set went through, so that each one that a further walk goes through again is charged, as any number of pages and appearances can name it. */
  readonly walked?: Set<string>;
  /** Report objects whose stream resolution nests too deeply as unreadable. */
  readonly tolerateStreamResolutionDepth?: boolean;
  /** Called once per font object; a ParseError it throws is reported as an unreadable object. */
  readonly font?: (font: FontVisit) => void;
}

// What an object holding resources is to the walk; the origin is completed with the object's reference.
type OwnerRole = { readonly kind: 'form' | 'tiling-pattern' | 'soft-mask' } | Extract<ResourceOrigin, { kind: 'annotation' }>;

// `owner` is what names direct fonts: of a resource dictionary, of the object holding one, or of a font visit's resource name.
type Visit =
  | {
      readonly kind: 'resources';
      readonly key: string;
      readonly value: PdfDirectObject;
      readonly origin: ResourceOrigin;
      readonly from: WalkEntry;
      readonly owner: string;
    }
  | { readonly kind: 'origin'; readonly key: string; readonly origin: ResourceOrigin }
  | { readonly kind: 'owner'; readonly value: PdfDirectObject | undefined; readonly role: OwnerRole; readonly from: WalkEntry; readonly owner: string }
  | { readonly kind: 'font'; readonly value: PdfDirectObject | undefined; readonly from: WalkEntry; readonly name: Uint8Array; readonly owner: string };

interface VisitRecord {
  readonly resources: PdfDictionaryEntries;
  readonly reference: PdfReference | undefined;
  readonly origins: Array<ResourceOrigin>;
  readonly originKeys: Set<string>;
}

const ownerKey = (value: PdfReference | undefined): string => referenceKey(value) ?? 'direct';

const originKey = (origin: ResourceOrigin): string => {
  if (origin.kind === 'page') {
    return 'page';
  }
  if (origin.kind === 'acroform') {
    return 'acroform';
  }
  if (origin.kind === 'form' || origin.kind === 'tiling-pattern') {
    return `${origin.kind} ${ownerKey(origin.reference)}`;
  }
  if (origin.kind === 'soft-mask') {
    return `soft-mask ${ownerKey(origin.group)}`;
  }
  if (origin.kind === 'type3') {
    return `type3 ${ownerKey(origin.font)} ${String(origin.inheritsPageResources)}`;
  }
  return `annotation ${String(origin.index)} ${origin.state} ${String(origin.printable)}`;
};

const ownerOrigin = (role: OwnerRole, reference: PdfReference | undefined): ResourceOrigin => {
  if (role.kind === 'annotation') {
    return role;
  }
  return role.kind === 'soft-mask' ? { kind: 'soft-mask', group: reference } : { kind: role.kind, reference };
};

/**
 * Walks from a page through its resources: resource dictionaries (ISO 32000-1:2008, 7.8.3), form XObjects, patterns, Type 3 fonts (9.6.5), a graphics state's Font entry (8.4.5, Table 58) and soft-mask groups (11.6.5.2, Table 144), and annotation appearance streams (12.5.5, Table 168).
 * Each object is read once; an object reached again through another origin adds that origin to its visit without being read or walked again, which also ends cycles.
 * An indirect category is gone through once, however many resource dictionaries name it.
 * A walk over several pages goes on where it ended for the page before, so that what pages share is walked once for all of them, and keeps no object between pages.
 */
class Walk {
  private readonly document: DocumentInternals;
  private readonly handlers: Omit<ResourceWalk, 'resources'>;
  private readonly seen = new Set<string>();
  /** The indirect categories, and the indirect Annots arrays and appearance subdictionaries, gone through. */
  private readonly gone = new Set<string>();
  private readonly resolved = new Map<string, PdfObject | undefined>();
  private readonly owners = new Map<string, string | undefined>();
  private readonly patternStates = new Set<string>();
  private readonly records = new Map<string, VisitRecord | undefined>();
  // The records whose visit is still to be made, by their key.
  private readonly unvisited = new Map<string, VisitRecord>();
  // Origins of resource dictionaries reached again before the walk has read them.
  private readonly pending = new Map<string, Array<ResourceOrigin>>();
  private readonly visits: Array<Visit> = [];
  private unreadable: Array<UnreadableObject> = [];
  private pageKey = 'page';
  private directOwners = 0;
  private from: WalkEntry = 'Resources';

  constructor(document: DocumentInternals, handlers: Omit<ResourceWalk, 'resources'>) {
    this.document = document;
    this.handlers = handlers;
  }

  /** Whether the walk reaches the indirect object `value` as `role` for the first time; always true for a direct value, which only its holder reaches. */
  private first(role: string, value: PdfDirectObject | undefined): boolean {
    const key = referenceKey(value);
    if (key === undefined) {
      return true;
    }
    const text = `${role} ${key}`;
    if (this.gone.has(text)) {
      return false;
    }
    this.gone.add(text);
    return true;
  }

  private record(error: unknown): void {
    if (!(error instanceof ParseError) && !(this.handlers.tolerateStreamResolutionDepth && isUnreadableObject(error))) {
      throw error;
    }
    this.unreadable.push(
      error instanceof ParseError && error.reason !== undefined
        ? { from: this.from, reason: error.message, errorReason: error.reason }
        : { from: this.from, reason: error.message },
    );
  }

  // Every indirect object is resolved at most once per walk, including those an annotation's appearance dictionary names several times.
  private read(value: PdfDirectObject | undefined): PdfObject | undefined {
    const key = referenceKey(value);
    if (key !== undefined && this.resolved.has(key)) {
      return this.resolved.get(key);
    }
    const object = this.resolve(value);
    if (key !== undefined) {
      this.resolved.set(key, object);
    }
    return object;
  }

  private resolve(value: PdfDirectObject | undefined): PdfObject | undefined {
    try {
      return this.document.objects.deref(value);
    } catch (error: unknown) {
      this.record(error);
      return undefined;
    }
  }

  /** Starts from a page's resources; `key` tells a direct dictionary from those of other pages of the same walk. */
  page(resources: PdfDirectObject | undefined, key = 'page'): void {
    this.pageKey = referenceKey(resources) ?? key;
    if (resources === undefined) {
      return;
    }
    this.visits.push({
      kind: 'resources',
      key: this.pageKey,
      value: resources,
      origin: { kind: 'page' },
      from: 'Resources',
      owner: this.handlers.owner ?? 'page',
    });
  }

  acroForm(): void {
    this.from = 'AcroForm';
    const trailer = this.document.objects.trailer(this.document.structure.trailer);
    const catalog = dictionaryOf(this.read(trailer.get(ROOT)));
    const form = dictionaryOf(this.read(catalog?.get(ACRO_FORM)));
    const resources = form?.get(DEFAULT_RESOURCES);
    if (resources === undefined) {
      return;
    }
    const key = referenceKey(resources) ?? 'AcroForm/DR';
    this.visits.push({ kind: 'resources', key, value: resources, origin: { kind: 'acroform' }, from: 'AcroForm', owner: key });
  }

  annotations(page: PageEntry): void {
    this.from = 'Annots';
    const list = dictionaryOf(this.read(page.reference))?.get(ANNOTS);
    const annotations = this.first('Annots', list) ? this.read(list) : undefined;
    for (const [index, annotation] of annotations?.kind === 'array' ? annotations.items.entries() : []) {
      const annotationDictionary = dictionaryOf(this.read(annotation));
      const { printable } = annotationFlags(this.read(annotationDictionary?.get(FLAGS)));
      const selected = this.read(annotationDictionary?.get(APPEARANCE_STATE));
      const appearance = dictionaryOf(this.read(annotationDictionary?.get(APPEARANCE)));
      for (const [state, key] of APPEARANCES) {
        const value = appearance?.get(key);
        const resolved = this.read(value);
        // 12.5.5: "The normal appearance shall be used when the annotation is not interacting with the user. This appearance is also used for printing the annotation."
        const prints = printable && state === 'N';
        // Table 168: an entry holds "either a single appearance stream or an appearance subdictionary"; Table 164, AS: "The annotation's appearance state, which selects the applicable appearance stream from an appearance subdictionary".
        // Without an AS naming one of its states, no state of a subdictionary prints.
        // An appearance stream is indirect (7.3.8.1), so the page owner stands in only for a malformed direct one.
        const owner = this.handlers.owner ?? 'page';
        if (resolved?.kind === 'stream') {
          this.owner(value, { kind: 'annotation', index, state, printable: prints }, owner);
        } else if (resolved?.kind === 'dictionary') {
          // Each annotation adds an origin to every stream of a subdictionary, which any number of annotations can name.
          if (!this.first('appearance', value)) {
            chargeItems(resolved.entries.size);
          }
          for (const [name, stream] of resolved.entries.entries()) {
            const chosen = prints && selected?.kind === 'name' && sameBytes(selected.bytes, name);
            this.owner(stream, { kind: 'annotation', index, state, printable: chosen }, owner);
          }
        }
      }
    }
  }

  private owner(value: PdfDirectObject | undefined, role: OwnerRole, owner: string): void {
    this.visits.push({ kind: 'owner', value, role, from: this.from, owner });
  }

  run(): ReadonlyArray<UnreadableObject> {
    for (let visit = this.visits.pop(); visit !== undefined; visit = this.visits.pop()) {
      if (visit.kind === 'origin') {
        this.origin(visit.key, visit.origin);
        continue;
      }
      this.from = visit.from;
      if (visit.kind === 'resources') {
        this.resources(visit);
      } else if (visit.kind === 'owner') {
        this.ownerVisit(visit);
      } else {
        this.fontVisit(visit);
      }
    }
    for (const [key, { resources, reference, origins }] of this.unvisited) {
      this.handlers.visit?.(reference === undefined ? { resources, origins } : { resources, reference, origins });
      // A dictionary that a later page reaches again is not visited again.
      this.records.set(key, undefined);
    }
    this.unvisited.clear();
    this.resolved.clear();
    this.pending.clear();
    const { unreadable } = this;
    this.unreadable = [];
    return unreadable;
  }

  // An object with a reference is walked at most once, whatever it was reached as.
  private once(value: PdfDirectObject | undefined): boolean {
    const key = referenceKey(value);
    if (key === undefined) {
      return true;
    }
    if (this.seen.has(key)) {
      return false;
    }
    this.seen.add(key);
    return true;
  }

  private origin(key: string, origin: ResourceOrigin): void {
    if (!this.records.has(key)) {
      const waiting = this.pending.get(key) ?? [];
      waiting.push(origin);
      this.pending.set(key, waiting);
      return;
    }
    const record = this.records.get(key);
    const known = originKey(origin);
    if (record === undefined || record.originKeys.has(known)) {
      return;
    }
    record.originKeys.add(known);
    record.origins.push(origin);
  }

  private resources({ key, value, origin, owner }: Extract<Visit, { kind: 'resources' }>): void {
    if (this.records.has(key)) {
      this.origin(key, origin);
      return;
    }
    const dictionary = this.once(value) ? dictionaryOf(this.read(value)) : undefined;
    const record: VisitRecord | undefined =
      dictionary === undefined
        ? undefined
        : { resources: dictionary, reference: referenceOf(value), origins: [origin], originKeys: new Set([originKey(origin)]) };
    this.records.set(key, record);
    if (record !== undefined) {
      this.unvisited.set(key, record);
    }
    for (const waiting of this.pending.get(key) ?? []) {
      this.origin(key, waiting);
    }
    this.pending.delete(key);
    if (dictionary === undefined) {
      return;
    }
    this.category(dictionary, FONT, (name, font) => {
      this.visits.push({ kind: 'font', value: font, from: this.from, ...fontResourceOwner(dictionary.get(FONT), owner, name) });
    });
    this.category(dictionary, XOBJECT, (_, form) => {
      this.owner(form, { kind: 'form' }, owner);
    });
    this.category(dictionary, PATTERN, (_, pattern) => {
      this.owner(pattern, { kind: 'tiling-pattern' }, owner);
    });
    this.category(dictionary, EXT_G_STATE, (name, state) => {
      this.graphicsState(state, graphicsStateFontOwner({ category: dictionary.get(EXT_G_STATE), state }, owner, name), owner);
    });
  }

  // The key under which the resources an owner holds are recorded: the resource dictionary's reference, or the owner itself for a direct dictionary.
  private resourcesKey(owner: string | undefined, resources: PdfDirectObject): string {
    return referenceKey(resources) ?? `in ${owner ?? `direct ${String(this.directOwners++)}`}`;
  }

  // A form XObject, a pattern, a soft-mask group or an appearance stream has its own resources.
  // The content interpreter names direct fonts in a stream's resources by the resource dictionary's reference, else the stream's, else the parent's owner.
  private ownerVisit({ value, role, owner: parent }: Extract<Visit, { kind: 'owner' }>): void {
    const owner = referenceKey(value);
    const origin = ownerOrigin(role, referenceOf(value));
    if (owner !== undefined && this.owners.has(owner)) {
      const key = this.owners.get(owner);
      if (key !== undefined) {
        this.visits.push({ kind: 'origin', key, origin });
      }
      return;
    }
    const object = this.read(value);
    const resources = dictionaryOf(object)?.get(RESOURCES);
    const key = resources === undefined ? undefined : this.resourcesKey(owner, resources);
    if (owner !== undefined) {
      this.owners.set(owner, key);
    }
    if (key !== undefined && resources !== undefined) {
      this.visits.push({ kind: 'resources', key, value: resources, origin, from: this.from, owner: referenceKey(resources) ?? owner ?? parent });
    }
    if (role.kind === 'tiling-pattern') {
      const state = shadingPatternState(object, item => this.read(item));
      if (state !== undefined) {
        const stateKey = referenceKey(state);
        if (stateKey === undefined || !this.patternStates.has(stateKey)) {
          if (stateKey !== undefined) {
            this.patternStates.add(stateKey);
          }
          const patternOwner = owner ?? `${parent}/Pattern ${String(this.directOwners++)}`;
          this.graphicsState(state, graphicsStateFontOwner({ category: undefined, state }, patternOwner, new Uint8Array()), patternOwner);
        }
      }
    }
  }

  private fontVisit({ value, name, owner }: Extract<Visit, { kind: 'font' }>): void {
    if (value === undefined || !this.once(value)) {
      return;
    }
    const dictionary = dictionaryOf(this.read(value));
    if (dictionary === undefined) {
      return;
    }
    try {
      this.handlers.font?.({ value, dictionary, name, owner });
    } catch (error: unknown) {
      this.record(error);
    }
    const subtype = this.read(dictionary.get(SUBTYPE));
    if (subtype?.kind !== 'name' || !sameBytes(subtype.bytes, TYPE3)) {
      return;
    }
    const font = referenceOf(value);
    const resources = dictionary.get(RESOURCES);
    // Table 112, Resources: "If any glyph descriptions refer to named resources but this dictionary is absent, the names shall be looked up in the resource dictionary of the page on which the font is used."
    // 7.3.7: "A dictionary entry whose value is null … shall be treated the same as if the entry does not exist", which covers a reference to a missing object (7.3.10).
    if (resources === undefined || this.read(resources)?.kind === 'null') {
      this.visits.push({ kind: 'origin', key: this.pageKey, origin: { kind: 'type3', font, inheritsPageResources: true } });
      return;
    }
    const key = this.resourcesKey(referenceKey(value), resources);
    // The interpreter names direct fonts in a Type 3 font's direct resources after the Type 3 font itself.
    this.visits.push({
      kind: 'resources',
      key,
      value: resources,
      origin: { kind: 'type3', font, inheritsPageResources: false },
      from: this.from,
      owner: referenceKey(resources) ?? fontKey(value, owner, name),
    });
  }

  private category(resources: PdfDictionaryEntries, key: Uint8Array, visit: (name: Uint8Array, value: PdfDirectObject) => void): void {
    const category = resources.get(key);
    const entries = this.first(latin1(key), category) ? dictionaryOf(this.read(category)) : undefined;
    const { walked } = this.handlers;
    if (walked !== undefined && category?.kind === 'reference') {
      const id = `${latin1(key)} ${String(category.objectNumber)} ${String(category.generation)}`;
      if (walked.has(id)) {
        chargeItems(entries?.size ?? 0);
      }
      walked.add(id);
    }
    for (const [name, value] of entries?.entries() ?? []) {
      visit(name, value);
    }
  }

  private graphicsState(value: PdfDirectObject, fontOwner: FontOwner, owner: string): void {
    const state = dictionaryOf(this.read(value));
    const font = this.read(state?.get(FONT));
    if (font?.kind === 'array') {
      this.visits.push({ kind: 'font', value: font.items[0], from: this.from, ...fontOwner });
    }
    const mask = dictionaryOf(this.read(state?.get(SOFT_MASK)));
    if (mask !== undefined) {
      this.owner(mask.get(GROUP), { kind: 'soft-mask' }, owner);
    }
  }
}

/**
 * Walks the resources a page reaches through its Resources and its annotations' appearances and reports each resource dictionary once, with every origin it was reached through.
 * Objects that cannot be parsed are returned, never skipped silently.
 */
export const walkResources = (document: DocumentInternals, page: PageEntry, handlers: ResourceWalk): ReadonlyArray<UnreadableObject> => {
  const walk = new Walk(document, handlers);
  walk.page(handlers.resources);
  walk.annotations(page);
  return walk.run();
};

/** Walks what `walkResources` walks from the page's Resources alone, so that what it finds holds for every page that shares them. */
export const walkPageResources = (document: DocumentInternals, handlers: ResourceWalk): ReadonlyArray<UnreadableObject> => {
  const walk = new Walk(document, handlers);
  walk.page(handlers.resources);
  return walk.run();
};

/** Walks what `walkResources` walks from the appearances of the page's annotations alone. */
export const walkAnnotationResources = (
  document: DocumentInternals,
  page: PageEntry,
  handlers: Omit<ResourceWalk, 'resources'>,
): ReadonlyArray<UnreadableObject> => {
  const walk = new Walk(document, handlers);
  walk.annotations(page);
  return walk.run();
};

/**
 * Walks the resources of several pages as one walk, one page at each call of the returned function, given the page's Resources value and text that tells it from those of other pages when it is a direct dictionary.
 * Each resource dictionary is visited once, for the first page that reaches it and with the origins it has there, and each font once; the call returns the objects it could not parse that no call before it met.
 */
export const resourceWalk = (
  document: DocumentInternals,
  handlers: Omit<ResourceWalk, 'resources'>,
): ((page: PageEntry, own: { readonly resources: PdfDirectObject | undefined; readonly key: string }) => ReadonlyArray<UnreadableObject>) => {
  const walk = new Walk(document, handlers);
  return (page, { resources, key }) => {
    walk.page(resources, key);
    walk.annotations(page);
    return walk.run();
  };
};

/** Walks AcroForm default resources, which ISO 32000-1:2008, 12.7.2 assigns to variable text field appearances independently of page resources. */
export const walkAcroFormResources = (document: DocumentInternals, handlers: ResourceWalk): ReadonlyArray<UnreadableObject> => {
  const walk = new Walk(document, handlers);
  walk.acroForm();
  return walk.run();
};
