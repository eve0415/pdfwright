import type { DocumentInternals } from '../document/documentInternals.ts';
import type { LoadedDocument } from '../document/loadDocument.ts';
import type { PdfStream } from '../object/objectValues.ts';
import type { PdfDirectObject, PdfReference } from '../object/pdfObject.ts';
import type { ResourceVisit } from '../resourceGraph/walkResources.ts';
import type { CategoryItems } from './categoryItems.ts';
import type { PageResources } from './pageResources.ts';
import type { CarrierSeen, ResourceCarrier } from './resourceCarriers.ts';
import type { RewriteColorOptions } from './rewriteContent.ts';
import type { SourceSpace } from './sourceSpace.ts';

import { internalsOf } from '../document/documentInternals.ts';
import { ValidationError } from '../error/validationError.ts';
import { referenceKey } from '../object/objectValues.ts';
import { PdfDictionaryEntries } from '../object/pdfDictionaryEntries.ts';
import { pdfArray, pdfDictionary, pdfInteger, pdfName, pdfString } from '../object/pdfObject.ts';
import { memoryStreamBytes } from '../object/streamBytes.ts';
import { chargeItems } from '../operation/itemWork.ts';

import { imageItems } from './categoryItems.ts';
import { conversionTransform } from './conversionTransforms.ts';
import { deleteDiscarded } from './discardedObjects.ts';
import { pageResources, pagesWalk, replacePageResources } from './pageResources.ts';
import { CarrierReplacement, carrierSeen, resourceCarriers } from './resourceCarriers.ts';
import { resolveSourceSpace } from './sourceSpace.ts';

/** The Indexed spaces converted, those of a resource dictionary counted once however many pages share it. */
export interface IndexedConversionReport {
  readonly indexed: number;
}

interface IndexedContext {
  readonly document: LoadedDocument;
  readonly resources: PdfDictionaryEntries;
  readonly options: RewriteColorOptions;
}

/** The new resources of the pages whose resources are one dictionary, or undefined when no space in it is replaced. */
interface PageUpdate {
  readonly references: Array<PdfReference>;
  readonly converted: ResourceResult;
}

interface ResourceResult {
  readonly resources: PdfDictionaryEntries | undefined;
  readonly discarded: ReadonlyArray<PdfReference>;
  readonly count: number;
}

/** The new resources that one pass gives pages, carriers and images. */
interface ResourceUpdates {
  readonly pages: ReadonlyMap<string, PageUpdate>;
  readonly images: ReadonlyMap<number, ImageUpdate>;
  readonly carriers: ReadonlyArray<CarrierUpdate>;
  readonly seen: CarrierSeen;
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

/** The Indexed space that takes the place of `space`, or a Pattern space over the one that takes the place of its underlying space, whose operands, an index, stay as they are. */
const convertedIndexedResource = (options: RewriteColorOptions, space: SourceSpace): PdfDirectObject | undefined => {
  if (space.kind === 'indexed') {
    return convertedIndexedSpace(options, space);
  }
  const converted = space.kind === 'pattern' && space.underlying?.kind === 'indexed' ? convertedIndexedSpace(options, space.underlying) : undefined;
  return converted === undefined ? undefined : pdfArray([pdfName('Pattern'), converted]);
};

const sourceSpaceOf = ({ document, resources, options }: IndexedContext, value: PdfDirectObject): SourceSpace =>
  resolveSourceSpace(document, value, {
    resources,
    sourceRgbProfile: options.sourceRgbProfile,
    options: { iccGray: options.iccGray ?? 'convert' },
  });

/** `unconverted` keeps the references of the ColorSpace categories found to hold nothing to convert, which holds for every resource dictionary that names them, so that none is read again. */
const convertedResources = (context: IndexedContext, unconverted: Set<string>): ResourceResult => {
  const { document, resources } = context;
  const internals = internalsOf(document);
  if (internals === undefined) {
    return invalid('document internals are unavailable');
  }
  const oldColors = resources.get(COLOR_SPACE);
  const shared = oldColors?.kind === 'reference' ? referenceKey(oldColors) : undefined;
  const colors = shared !== undefined && unconverted.has(shared) ? undefined : internals.objects.deref(oldColors);
  if (colors?.kind !== 'dictionary') {
    return { resources: undefined, discarded: [], count: 0 };
  }
  chargeItems(colors.entries.size);
  const mapped = new PdfDictionaryEntries(colors.entries.entries());
  const discarded: Array<PdfReference> = [];
  let count = 0;
  for (const [name, value] of colors.entries.entries()) {
    const replacement = convertedIndexedResource(context.options, sourceSpaceOf(context, value));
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
    if (shared !== undefined) {
      unconverted.add(shared);
    }
    return { resources: undefined, discarded: [], count };
  }
  const changed = new PdfDictionaryEntries(resources.entries());
  changed.set(COLOR_SPACE, pdfDictionary(mapped));
  if (oldColors?.kind === 'reference') {
    discarded.push(oldColors);
  }
  return { resources: changed, discarded, count };
};

/** Plans the resources of `page`, once for the pages that share them, and gives the number of spaces it replaces in them for the first of those pages. */
const planPage = (
  context: Omit<IndexedContext, 'resources'>,
  page: PageResources,
  state: { readonly updates: Map<string, PageUpdate>; readonly unconverted: Set<string> },
): number => {
  const { updates, unconverted } = state;
  const known = updates.get(page.key);
  if (known !== undefined) {
    known.references.push(page.entry.reference);
    return 0;
  }
  const converted = convertedResources({ ...context, resources: page.entries }, unconverted);
  updates.set(page.key, { references: [page.entry.reference], converted });
  return converted.count;
};

const planImages = (context: IndexedContext, images: CategoryItems<PdfReference>, updates: Map<number, ImageUpdate>): void => {
  const { document, resources, options } = context;
  const internals = internalsOf(document);
  if (internals === undefined) {
    return invalid('document internals are unavailable');
  }
  for (const value of images.take(resources)) {
    const image = internals.objects.deref(value);
    if (image?.kind !== 'stream') {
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
  state: { seen: CarrierSeen; updates: Array<CarrierUpdate>; unconverted: Set<string> },
): number => {
  const internals = internalsOf(context.document);
  if (internals === undefined) {
    return invalid('document internals are unavailable');
  }
  let count = 0;
  for (const carrier of resourceCarriers(internals, { ...page, resources: context.resources }, state.seen)) {
    const converted = convertedResources({ ...context, resources: carrier.resources }, state.unconverted);
    if (converted.resources !== undefined) {
      state.updates.push({ carrier, resources: converted.resources, discarded: converted.discarded });
      count += converted.count;
    }
  }
  return count;
};

const applyUpdates = (document: LoadedDocument, internals: DocumentInternals, updates: ResourceUpdates): void => {
  const pages = [...updates.pages.values()];
  if (pages.every(({ converted }) => converted.resources === undefined) && updates.images.size === 0 && updates.carriers.length === 0) {
    return;
  }
  const discarded: Array<PdfReference> = [];
  for (const { references, converted } of pages) {
    if (converted.resources !== undefined) {
      discarded.push(...replacePageResources(document, references, converted.resources), ...converted.discarded);
    }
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

/** Converts Indexed lookup tables in effective page ColorSpace resources, also those of the underlying spaces of Pattern spaces, and in the own resources of every form, tiling pattern, Type 3 font and appearance stream they reach, without changing painted indices. The ColorSpace resources of a soft-mask group, and of carriers only it reaches, keep their lookups. */
export const convertIndexedSpaces = (document: LoadedDocument, options: RewriteColorOptions): IndexedConversionReport => {
  const internals = internalsOf(document);
  if (internals === undefined) {
    return invalid('document internals are unavailable');
  }
  const pages = new Map<string, PageUpdate>();
  const images = new Map<number, ImageUpdate>();
  const carriers: Array<CarrierUpdate> = [];
  const seen = carrierSeen();
  const shared = { document, options };
  const unconverted = new Set<string>();
  const items = imageItems(internals.objects);
  const visit = ({ resources }: ResourceVisit): void => {
    planImages({ document, resources, options }, items, images);
  };
  const walk = pagesWalk(internals, visit, 'Indexed image resources cannot be read');
  let indexed = 0;
  for (const page of pageResources(internals)) {
    indexed += planPage(shared, page, { updates: pages, unconverted });
    indexed += planCarriers(
      { ...shared, resources: page.entries },
      { index: page.index, reference: page.entry.reference },
      { seen, updates: carriers, unconverted },
    );
    walk(page);
  }
  applyUpdates(document, internals, { pages, images, carriers, seen });
  return { indexed: indexed + images.size };
};
