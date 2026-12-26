import type { DocumentInternals } from '../document/documentInternals.ts';
import type { LoadedDocument } from '../document/loadDocument.ts';
import type { PdfStream } from '../object/objectValues.ts';
import type { PdfDirectObject, PdfReference } from '../object/pdfObject.ts';
import type { CarrierSeen, ResourceCarrier } from './resourceCarriers.ts';
import type { RewriteColorOptions } from './rewriteContent.ts';
import type { SourceSpace } from './sourceSpace.ts';

import { internalsOf } from '../document/documentInternals.ts';
import { ValidationError } from '../error/validationError.ts';
import { nameEquals } from '../object/objectValues.ts';
import { PdfDictionaryEntries } from '../object/pdfDictionaryEntries.ts';
import { pdfArray, pdfDictionary, pdfInteger, pdfName, pdfString } from '../object/pdfObject.ts';
import { memoryStreamBytes } from '../object/streamBytes.ts';
import { walkResources } from '../resourceGraph/walkResources.ts';

import { conversionTransform } from './conversionTransforms.ts';
import { deleteDiscarded } from './discardedObjects.ts';
import { CarrierReplacement, carrierSeen, resourceCarriers } from './resourceCarriers.ts';
import { convertsToCmyk, resolveSourceSpace } from './sourceSpace.ts';

export interface IndexedConversionReport {
  readonly indexed: number;
}

interface IndexedContext {
  readonly document: LoadedDocument;
  readonly resources: PdfDictionaryEntries;
  readonly options: RewriteColorOptions;
  /** The space that takes the place of one of the ColorSpace resources, or undefined for one that stays as it is. */
  readonly replace: (space: SourceSpace) => PdfDirectObject | undefined;
}

interface PageUpdate {
  readonly reference: PdfReference;
  readonly resources: PdfDictionaryEntries;
  readonly discarded: ReadonlyArray<PdfReference>;
}

interface PageResult {
  readonly update: PageUpdate | undefined;
  readonly count: number;
}

interface ResourceResult {
  readonly resources: PdfDictionaryEntries | undefined;
  readonly discarded: ReadonlyArray<PdfReference>;
  readonly count: number;
}

/** The new resources that one pass gives pages, carriers and images. */
interface ResourceUpdates {
  readonly pages: ReadonlyArray<PageUpdate>;
  readonly images: ReadonlyMap<number, ImageUpdate>;
  readonly carriers: ReadonlyArray<CarrierUpdate>;
  readonly seen: CarrierSeen;
}

/** Whether a pass met a Pattern space whose underlying space `convertPatternSpaces` replaces. */
export interface PatternSpaces {
  found: boolean;
}

interface CarrierUpdate {
  readonly carrier: ResourceCarrier;
  readonly resources: PdfDictionaryEntries;
  readonly discarded: ReadonlyArray<PdfReference>;
}

interface ImageUpdate {
  readonly reference: PdfReference;
  readonly image: PdfStream;
  readonly colorSpace: PdfDirectObject;
  readonly discarded: PdfReference | undefined;
}

const COLOR_SPACE = pdfName('ColorSpace').bytes;
const RESOURCES = pdfName('Resources').bytes;
const XOBJECT = pdfName('XObject').bytes;
const SUBTYPE = pdfName('Subtype').bytes;

const invalid = (detail: string): never => {
  throw new ValidationError(detail, 'color-space');
};

type IndexedSpace = Extract<SourceSpace, { kind: 'indexed' }>;

const lookupFor = (options: RewriteColorOptions, indexed: IndexedSpace): Uint8Array | undefined => {
  const { base } = indexed;
  if (base.kind !== 'rgb' && base.kind !== 'gray') {
    return undefined;
  }
  const channels = base.kind === 'rgb' ? 3 : 1;
  if (indexed.lookup.length !== (indexed.hival + 1) * channels) {
    return invalid('Indexed lookup length disagrees with hival and its base space');
  }
  const intent = options.intent === undefined || options.intent === 'document' ? 'relativeColorimetric' : options.intent;
  const { source } = base;
  const transform = conversionTransform(options, source, intent);
  const output = new Uint8Array((indexed.hival + 1) * 4);
  // ISO 32000-1:2008, 8.6.6.3: each lookup entry stores one base-space colour; painted indices remain unchanged.
  transform.convertRow8(indexed.lookup, output, indexed.hival + 1);
  return output;
};

/** The Indexed space over DeviceCMYK that `space` converts to, or undefined for one whose base needs no conversion. */
export const convertedIndexedSpace = (options: RewriteColorOptions, space: IndexedSpace): PdfDirectObject | undefined => {
  const lookup = lookupFor(options, space);
  return lookup === undefined ? undefined : pdfArray([pdfName('Indexed'), pdfName('DeviceCMYK'), pdfInteger(space.hival), pdfString(lookup, 'hex')]);
};

/** A Pattern space over `underlying`. */
const patternSpace = (underlying: PdfDirectObject): PdfDirectObject => pdfArray([pdfName('Pattern'), underlying]);

/** The Pattern space over DeviceCMYK that takes the place of one whose colours conversion turns into DeviceCMYK (ISO 32000-1:2008, 8.7.3.3), or undefined for any other space. */
const convertedPatternSpace = (options: RewriteColorOptions, space: SourceSpace): PdfDirectObject | undefined =>
  space.kind === 'pattern' && space.underlying !== undefined && convertsToCmyk(options.deviceGray, space.underlying)
    ? patternSpace(pdfName('DeviceCMYK'))
    : undefined;

/** The Indexed space that takes the place of `space`, or a Pattern space over the one that takes the place of its underlying space, whose operands, an index, stay as they are. */
const convertedIndexedResource = (options: RewriteColorOptions, space: SourceSpace): PdfDirectObject | undefined => {
  if (space.kind === 'indexed') {
    return convertedIndexedSpace(options, space);
  }
  const converted = space.kind === 'pattern' && space.underlying?.kind === 'indexed' ? convertedIndexedSpace(options, space.underlying) : undefined;
  return converted === undefined ? undefined : patternSpace(converted);
};

const sourceSpaceOf = ({ document, resources, options }: Omit<IndexedContext, 'replace'>, value: PdfDirectObject): SourceSpace =>
  resolveSourceSpace(document, value, {
    resources,
    sourceRgbProfile: options.sourceRgbProfile,
    options: { iccGray: options.iccGray ?? 'convert' },
  });

/** The ColorSpace resources of `resources` with each Pattern space whose colours conversion turns into DeviceCMYK replaced, or undefined when they hold none; no other space is resolved. */
export const convertedPatternResources = (
  document: LoadedDocument,
  options: RewriteColorOptions,
  resources: PdfDictionaryEntries,
): PdfDictionaryEntries | undefined => {
  const internals = internalsOf(document);
  const colors = internals?.objects.deref(resources.get(COLOR_SPACE));
  if (internals === undefined || colors?.kind !== 'dictionary') {
    return undefined;
  }
  let mapped: PdfDictionaryEntries | undefined;
  for (const [name, value] of colors.entries.entries()) {
    const space = internals.objects.deref(value);
    const pattern = space?.kind === 'array' && nameEquals(internals.objects.deref(space.items[0]), 'Pattern');
    const replacement = pattern ? convertedPatternSpace(options, sourceSpaceOf({ document, resources, options }, value)) : undefined;
    if (replacement !== undefined) {
      mapped ??= new PdfDictionaryEntries(colors.entries.entries());
      mapped.set(name, replacement);
    }
  }
  return mapped;
};

const convertedResources = (context: IndexedContext): ResourceResult => {
  const { document, resources } = context;
  const internals = internalsOf(document);
  if (internals === undefined) {
    return invalid('document internals are unavailable');
  }
  const colors = internals.objects.deref(resources.get(COLOR_SPACE));
  if (colors?.kind !== 'dictionary') {
    return { resources: undefined, discarded: [], count: 0 };
  }
  const mapped = new PdfDictionaryEntries(colors.entries.entries());
  const discarded: Array<PdfReference> = [];
  let count = 0;
  for (const [name, value] of colors.entries.entries()) {
    const replacement = context.replace(sourceSpaceOf(context, value));
    if (replacement === undefined) {
      continue;
    }
    mapped.set(name, replacement);
    if (value.kind === 'reference') {
      discarded.push(value);
    }
    count++;
  }
  if (count === 0) {
    return { resources: undefined, discarded: [], count };
  }
  const changed = new PdfDictionaryEntries(resources.entries());
  changed.set(COLOR_SPACE, pdfDictionary(mapped));
  const oldColors = resources.get(COLOR_SPACE);
  if (oldColors?.kind === 'reference') {
    discarded.push(oldColors);
  }
  return { resources: changed, discarded, count };
};

const pageUpdate = (context: Omit<IndexedContext, 'resources'>, index: number): PageResult => {
  const page = context.document.page(index);
  const converted = convertedResources({ ...context, resources: page.resources() });
  return {
    update: converted.resources === undefined ? undefined : { reference: page.reference, resources: converted.resources, discarded: converted.discarded },
    count: converted.count,
  };
};

const planImages = (context: Omit<IndexedContext, 'replace'>, updates: Map<number, ImageUpdate>): void => {
  const { document, resources, options } = context;
  const internals = internalsOf(document);
  if (internals === undefined) {
    return invalid('document internals are unavailable');
  }
  const category = internals.objects.deref(resources.get(XOBJECT));
  if (category?.kind !== 'dictionary') {
    return;
  }
  for (const [, value] of category.entries.entries()) {
    if (value.kind !== 'reference') {
      continue;
    }
    const image = internals.objects.deref(value);
    if (image?.kind !== 'stream') {
      continue;
    }
    const subtype = internals.objects.deref(image.dictionary.get(SUBTYPE));
    if (subtype?.kind !== 'name' || new TextDecoder('latin1').decode(subtype.bytes) !== 'Image') {
      continue;
    }
    const original = image.dictionary.get(COLOR_SPACE);
    if (original === undefined) {
      continue;
    }
    const space = sourceSpaceOf(context, original);
    const replacement = space.kind === 'indexed' ? convertedIndexedSpace(options, space) : undefined;
    if (replacement === undefined) {
      continue;
    }
    const previous = updates.get(value.objectNumber);
    if (previous !== undefined) {
      if (JSON.stringify(previous.colorSpace) !== JSON.stringify(replacement)) {
        throw new ValidationError('shared Indexed image has conflicting source spaces', 'color-space');
      }
      continue;
    }
    updates.set(value.objectNumber, { reference: value, image, colorSpace: replacement, discarded: original.kind === 'reference' ? original : undefined });
  }
};

const planCarriers = (
  context: IndexedContext,
  page: { index: number; reference: PdfReference },
  state: { seen: CarrierSeen; updates: Array<CarrierUpdate>; converted?: (carrier: ResourceCarrier) => boolean },
): number => {
  const internals = internalsOf(context.document);
  if (internals === undefined) {
    return invalid('document internals are unavailable');
  }
  let count = 0;
  for (const carrier of resourceCarriers(internals, { ...page, resources: context.resources }, state.seen)) {
    if (state.converted?.(carrier) === false) {
      continue;
    }
    const converted = convertedResources({ ...context, resources: carrier.resources });
    if (converted.resources !== undefined) {
      state.updates.push({ carrier, resources: converted.resources, discarded: converted.discarded });
      count += converted.count;
    }
  }
  return count;
};

const applyUpdates = (document: LoadedDocument, internals: DocumentInternals, updates: ResourceUpdates): void => {
  if (updates.pages.length === 0 && updates.images.size === 0 && updates.carriers.length === 0) {
    return;
  }
  const discarded: Array<PdfReference> = [];
  for (const update of updates.pages) {
    const page = document.get(update.reference);
    if (page.kind !== 'dictionary') {
      return invalid('page is not a dictionary');
    }
    const oldResources = page.entries.get(RESOURCES);
    if (oldResources?.kind === 'reference') {
      discarded.push(oldResources);
    }
    discarded.push(...update.discarded);
    page.entries.set(RESOURCES, pdfDictionary(update.resources));
    document.set(update.reference, page);
  }
  for (const update of updates.images.values()) {
    const dictionary = new PdfDictionaryEntries(update.image.dictionary.entries());
    dictionary.set(COLOR_SPACE, update.colorSpace);
    document.set(update.reference, { kind: 'stream', dictionary, data: memoryStreamBytes(update.image.data) });
    if (update.discarded !== undefined) {
      discarded.push(update.discarded);
    }
  }
  const replacement = new CarrierReplacement(document, updates.seen);
  for (const update of updates.carriers) {
    replacement.replace(update.carrier, update.resources);
    discarded.push(...update.discarded);
  }
  discarded.push(...replacement.finish());
  deleteDiscarded(document, internals, discarded);
  internals.objects.requireFullRewrite('color-conversion');
};

/** Converts Indexed lookup tables in effective page ColorSpace resources, also those of the underlying spaces of Pattern spaces, and in the own resources of every form, tiling pattern, Type 3 font and appearance stream they reach, without changing painted indices. The ColorSpace resources of a soft-mask group, and of carriers only it reaches, keep their lookups. Notes in `patterns` whether `convertPatternSpaces` has a space to convert. */
export const convertIndexedSpaces = (document: LoadedDocument, options: RewriteColorOptions, patterns?: PatternSpaces): IndexedConversionReport => {
  const internals = internalsOf(document);
  if (internals === undefined) {
    return invalid('document internals are unavailable');
  }
  const pages: Array<PageUpdate> = [];
  const images = new Map<number, ImageUpdate>();
  const carriers: Array<CarrierUpdate> = [];
  const seen = carrierSeen();
  const shared = {
    document,
    options,
    replace: (space: SourceSpace): PdfDirectObject | undefined => {
      if (patterns !== undefined && convertedPatternSpace(options, space) !== undefined) {
        patterns.found = true;
      }
      return convertedIndexedResource(options, space);
    },
  };
  let indexed = 0;
  for (const [index, entry] of internals.pages.entries()) {
    const planned = pageUpdate(shared, index);
    if (planned.update !== undefined) {
      pages.push(planned.update);
    }
    indexed += planned.count;
    const context = { ...shared, resources: document.page(index).resources() };
    indexed += planCarriers(context, { index, reference: entry.reference }, { seen, updates: carriers });
    const resources: PdfDirectObject = { kind: 'dictionary', entries: document.page(index).resources() };
    const unreadable = walkResources(internals, entry, {
      resources,
      visit: visit => {
        planImages({ document, resources: visit.resources, options }, images);
      },
    });
    if (unreadable.length > 0) {
      throw new ValidationError('Indexed image resources cannot be read', 'unreadable-resource');
    }
  }
  applyUpdates(document, internals, { pages, images, carriers, seen });
  return { indexed: indexed + images.size };
};

/**
 * Replaces the Pattern spaces whose underlying space is RGB, calibrated gray or promoted DeviceGray by ones over DeviceCMYK, in the resources that `convertIndexedSpaces` converts, because the content that names them gives the colours of uncoloured tiling patterns in DeviceCMYK once it is converted (ISO 32000-1:2008, 8.7.3.3).
 * It runs after every pass that converts content, which reads the space the operands are given in. `drawn` holds the object numbers of the forms that content draws: any other form keeps its content, and so its spaces.
 */
export const convertPatternSpaces = (document: LoadedDocument, options: RewriteColorOptions, drawn: ReadonlySet<number>): void => {
  const internals = internalsOf(document);
  if (internals === undefined) {
    return invalid('document internals are unavailable');
  }
  const pages: Array<PageUpdate> = [];
  const carriers: Array<CarrierUpdate> = [];
  const seen = carrierSeen();
  const shared = { document, options, replace: (space: SourceSpace): PdfDirectObject | undefined => convertedPatternSpace(options, space) };
  // The form pass adds the copies it makes of drawn forms as new objects.
  const converted = ({ role, owner }: ResourceCarrier): boolean =>
    role !== 'form' || owner.kind !== 'object' || drawn.has(owner.reference.objectNumber) || internals.objects.added(owner.reference.objectNumber);
  for (const [index, entry] of internals.pages.entries()) {
    const planned = pageUpdate(shared, index);
    if (planned.update !== undefined) {
      pages.push(planned.update);
    }
    const context = { ...shared, resources: document.page(index).resources() };
    planCarriers(context, { index, reference: entry.reference }, { seen, updates: carriers, converted });
  }
  applyUpdates(document, internals, { pages, images: new Map(), carriers, seen });
};
