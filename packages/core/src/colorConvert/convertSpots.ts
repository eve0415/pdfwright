import type { ColorSource } from '../color/createColorTransform.ts';
import type { DocumentInternals } from '../document/documentInternals.ts';
import type { LoadedDocument } from '../document/loadDocument.ts';
import type { RenderingIntent } from '../icc/iccStructure.ts';
import type { PdfStream } from '../object/objectValues.ts';
import type { PdfDirectObject, PdfReference } from '../object/pdfObject.ts';
import type { ResourceVisit } from '../resourceGraph/walkResources.ts';
import type { CategoryItems } from './categoryItems.ts';
import type { FunctionSource, FunctionSources } from './functionSource.ts';
import type { ImageIntents } from './imageIntents.ts';
import type { PageResources } from './pageResources.ts';
import type { CarrierSeen, ResourceCarrier } from './resourceCarriers.ts';
import type { RewriteColorOptions } from './rewriteContent.ts';
import type { SampledCmykFunction } from './sampleCmykFunction.ts';
import type { SourceSpace, SpaceCache } from './sourceSpace.ts';
import type { ConvertedCmykFunction, StitchedChildren, StitchedCmykFunction } from './stitchCmykFunction.ts';

import { sameBytes } from '../bytes/compareBytes.ts';
import { hexText } from '../bytes/hexText.ts';
import { internalsOf } from '../document/documentInternals.ts';
import { UnsupportedFeatureError } from '../error/unsupportedFeatureError.ts';
import { ValidationError } from '../error/validationError.ts';
import { nameEquals, referenceKey } from '../object/objectValues.ts';
import { PdfDictionaryEntries } from '../object/pdfDictionaryEntries.ts';
import { pdfArray, pdfDictionary, pdfName } from '../object/pdfObject.ts';
import { memoryStreamBytes } from '../object/streamBytes.ts';
import { chargeItems } from '../operation/itemWork.ts';

import { imageItems } from './categoryItems.ts';
import { conversionTransform } from './conversionTransforms.ts';
import { deleteDiscarded, discardedFunctionObjects } from './discardedObjects.ts';
import { functionSources } from './functionSource.ts';
import { functionText } from './functionText.ts';
import { imageIntents } from './imageIntents.ts';
import { pageResources, pagesWalk, replacePageResources } from './pageResources.ts';
import { CarrierReplacement, carrierSeen, resourceCarriers } from './resourceCarriers.ts';
import { DEFAULT_GRID, DEFAULT_TOLERANCE, sampleCmykFunction } from './sampleCmykFunction.ts';
import { resolveSourceSpace, spaceCache, spaceKey } from './sourceSpace.ts';
import { isStitchingFunction, sampledFunctions, stitchCmykFunction, writeCmykFunction } from './stitchCmykFunction.ts';

/** The spot spaces converted, those of a resource dictionary counted once however many pages share it. */
export interface SpotConversionReport {
  readonly separations: number;
  readonly deviceN: number;
  readonly approximations: ReadonlyArray<{ readonly maxDeltaE2000: number }>;
}

export interface SpotContext {
  readonly document: LoadedDocument;
  readonly resources: PdfDictionaryEntries;
  readonly options: RewriteColorOptions;
  readonly memo: SpotMemo;
  /** The intent that what alone uses a planned space is painted with, asked for only when its tint transform is converted; absent for a space that any content can use. */
  readonly painted?: () => RenderingIntent;
}

/** What planning keeps, so that a colour space costs its sampling once however many names, pages and images reach it. No pass writes a function or colour space in the place of another, so what a reference names stays the same. */
interface SpotMemo {
  readonly spaces: SpaceCache;
  /** The converted tint transforms, by the text of the function, the alternate space it gives colours in, the number of its inputs and the intent. */
  readonly tints: Map<string, PlannedTint>;
  readonly children: StitchedChildren;
}

/** A converted tint transform and the indirect objects of the one it replaces. */
interface PlannedTint {
  readonly id: number;
  readonly converted: ConvertedTint;
  readonly discarded: ReadonlyArray<PdfReference>;
}

/** What writing keeps: the new object of each function, and of each converted space that was an indirect object, by its plan's key. */
interface SpotWriter {
  readonly document: LoadedDocument;
  readonly functions: Map<ConvertedCmykFunction, PdfReference>;
  readonly spaces: Map<string, PdfReference>;
}

/** What the passes of one conversion that reach spot colour spaces share, so that a space that both a resource and a shading name is converted and written once. */
export interface SpotSpaces {
  readonly memo: SpotMemo;
  readonly writer: SpotWriter;
}

export const spotSpaces = (document: LoadedDocument): SpotSpaces => ({
  memo: { spaces: spaceCache(), tints: new Map(), children: new Map() },
  writer: { document, functions: new Map(), spaces: new Map() },
});

type SampledFunction = SampledCmykFunction;

type ConvertedTint = ConvertedCmykFunction;

export interface SpotPlan {
  readonly name: Uint8Array;
  readonly original: Extract<PdfDirectObject, { kind: 'array' }>;
  /** The converted tint transform, or undefined for a DeviceN whose own alternate needs no conversion but whose Colorants do. */
  readonly tint: PlannedTint | undefined;
  /** For a space that is an indirect object, text that two plans share exactly when they convert that object alike. */
  readonly key: string | undefined;
  readonly kind: 'separation' | 'deviceN';
  readonly colorants: ReadonlyArray<SpotPlan>;
  readonly discarded: ReadonlyArray<PdfReference>;
  /** The spaces that `name` names around this one, outermost first, and for an indirect one the text that two plans share exactly when they convert it alike. */
  readonly holders: SpaceHolders;
}

interface SpaceHolders {
  readonly spaces: ReadonlyArray<Extract<PdfDirectObject, { kind: 'array' }>>;
  readonly key: string | undefined;
}

interface ColorantPlans {
  readonly plans: ReadonlyArray<SpotPlan>;
  readonly discarded: ReadonlyArray<PdfReference>;
}

interface ResourceSpotPlan {
  readonly resources: PdfDictionaryEntries;
  readonly spaces: PdfDictionaryEntries;
  readonly spots: ReadonlyArray<SpotPlan>;
  readonly discarded: ReadonlyArray<PdfReference>;
}

/** The pages whose resources are one dictionary, and what is converted in it, if anything. */
interface PagePlan {
  readonly references: Array<PdfReference>;
  readonly planned: ResourceSpotPlan | undefined;
}

interface CarrierPlan extends ResourceSpotPlan {
  readonly carrier: ResourceCarrier;
}

interface ImagePlan {
  readonly reference: PdfReference;
  readonly image: PdfStream;
  readonly spot: SpotPlan;
}

const COLOR_SPACE = pdfName('ColorSpace').bytes;
const COLORANTS = pdfName('Colorants').bytes;

const invalid = (detail: string): never => {
  throw new ValidationError(detail, 'color-space');
};

const checkedDimensions = (source: FunctionSource, dimensions: number): FunctionSource =>
  source.domain.length === dimensions * 2 ? source : invalid('tint function Domain has the wrong dimensions');

const alternateSource = (space: SourceSpace): ColorSource | undefined => (space.kind === 'rgb' || space.kind === 'gray' ? space.source : undefined);

/** The intent that the tint transform of a space planned with `context` is converted with; with the `document` intent that of a colour space definition where nothing alone uses the space. */
const tintIntent = ({ options, painted }: SpotContext): RenderingIntent =>
  options.intent === undefined || options.intent === 'document' ? (painted?.() ?? 'relativeColorimetric') : options.intent;

const sampleFunction = (context: SpotContext, space: SourceSpace & { kind: 'separation' | 'deviceN' }, read: FunctionSources): SampledFunction => {
  const dimensions = space.kind === 'separation' ? 1 : space.names.length;
  if (dimensions > 4) {
    throw new UnsupportedFeatureError('DeviceN has more than four colourants', 'device-n-components');
  }
  const source = alternateSource(space.alternate);
  if (source === undefined) {
    return invalid('spot alternate is not a convertible RGB or gray space');
  }
  const original = checkedDimensions(read(space.tint), dimensions);
  const transform = conversionTransform(context.options, source, tintIntent(context));
  const evaluate = (tints: ReadonlyArray<number>): Float64Array => {
    const output = new Float64Array(4);
    transform.convert(Float64Array.from(original.evaluate(tints)), output);
    return output;
  };
  return sampleCmykFunction({
    dimensions,
    domain: original.domain,
    evaluate,
    evaluationBytes: original.evaluationBytes,
    destination: context.options.outputProfile,
    lut8LabEncoding: context.options.lut8LabEncoding,
    grid: 17,
    minimumGrid: Math.max(DEFAULT_GRID, original.minimumGrid(original.domain)),
  });
};

const stitchedFunction = (context: SpotContext, space: SourceSpace & { kind: 'separation' | 'deviceN' }, read: FunctionSources): StitchedCmykFunction => {
  if (space.kind === 'deviceN') {
    // ISO 32000-1:2008, 7.10.4 and 8.6.6.5: a stitching function takes one input and a DeviceN tint transform takes one input per colorant.
    if (space.names.length !== 1) {
      return invalid('tint function Domain has the wrong dimensions');
    }
    throw new UnsupportedFeatureError('DeviceN stitching functions are unsupported', 'device-n-stitching');
  }
  const known = { children: context.memo.children, key: `${tintIntent(context)}|${spaceKey(space.alternate, context.memo.spaces)}` };
  return stitchCmykFunction(context.document, space.tint, known, child => sampleFunction(context, { ...space, tint: child }, read));
};

const convertedTint = (context: SpotContext, space: SourceSpace & { kind: 'separation' | 'deviceN' }): ConvertedTint => {
  const internals = internalsOf(context.document);
  if (internals === undefined) {
    return invalid('document internals are unavailable');
  }
  const read = functionSources(internals, 'tint function');
  return isStitchingFunction(internals, space.tint) ? stitchedFunction(context, space, read) : sampleFunction(context, space, read);
};

const plannedTint = (
  context: SpotContext,
  space: SourceSpace & { kind: 'separation' | 'deviceN' },
  held: { readonly functionValue: PdfDirectObject; readonly internals: DocumentInternals },
): PlannedTint => {
  const { memo } = context;
  const { functionValue, internals } = held;
  const key = `${functionText(functionValue)}|${space.kind}|${String(space.names.length)}|${tintIntent(context)}|${spaceKey(space.alternate, memo.spaces)}`;
  let planned = memo.tints.get(key);
  if (planned === undefined) {
    planned = { id: memo.tints.size, converted: convertedTint(context, space), discarded: discardedFunctionObjects(internals, functionValue) };
    memo.tints.set(key, planned);
  }
  return planned;
};

const planKey = (value: PdfDirectObject, tint: PlannedTint | undefined, colorants: ReadonlyArray<SpotPlan>): string | undefined =>
  value.kind === 'reference'
    ? `${referenceKey(value)}|${String(tint?.id)}|${colorants.map(({ name, tint: colorant }) => `${hexText(name)}=${String(colorant?.id)}`).join(',')}`
    : undefined;

const checkNChannel = (context: SpotContext, original: Extract<PdfDirectObject, { kind: 'array' }>): void => {
  const internals = internalsOf(context.document);
  if (internals === undefined) {
    return invalid('document internals are unavailable');
  }
  const attributes = internals.objects.deref(original.items[4]);
  if (attributes?.kind !== 'dictionary') {
    return;
  }
  const subtype = internals.objects.deref(attributes.entries.get(pdfName('Subtype').bytes));
  if (subtype?.kind !== 'name' || new TextDecoder('latin1').decode(subtype.bytes) !== 'NChannel') {
    return;
  }
  const process = internals.objects.deref(attributes.entries.get(pdfName('Process').bytes));
  if (process?.kind !== 'dictionary') {
    return;
  }
  const color = process.entries.get(COLOR_SPACE);
  if (color === undefined) {
    return;
  }
  const space = resolveSourceSpace(context.document, color, {
    resources: context.resources,
    sourceRgbProfile: context.options.sourceRgbProfile,
    cache: context.memo.spaces,
  });
  if (space.kind === 'rgb') {
    throw new UnsupportedFeatureError('NChannel Process uses an RGB colour space', 'nchannel-process');
  }
};

const planSpace = (context: SpotContext, name: Uint8Array, value: PdfDirectObject, family?: 'separation'): SpotPlan | undefined => {
  const resolved = resolveSourceSpace(context.document, value, {
    resources: context.resources,
    sourceRgbProfile: context.options.sourceRgbProfile,
    options: { iccGray: context.options.iccGray ?? 'convert' },
    cache: context.memo.spaces,
  });
  if (resolved.kind !== 'separation' && (resolved.kind !== 'deviceN' || family === 'separation')) {
    return undefined;
  }
  const internals = internalsOf(context.document);
  if (internals === undefined) {
    return invalid('document internals are unavailable');
  }
  // Every name of one space reads its colorant names again.
  chargeItems(resolved.names.length);
  const convertible = alternateSource(resolved.alternate) !== undefined;
  const original = internals.objects.deref(value);
  if (original?.kind !== 'array') {
    return convertible ? invalid('spot colour space is not an array') : undefined;
  }
  const colorants = resolved.kind === 'deviceN' ? colorantPlans(context, original) : { plans: [], discarded: [] };
  if (!convertible && colorants.plans.length === 0) {
    return undefined;
  }
  if (resolved.kind === 'deviceN') {
    checkNChannel(context, original);
  }
  const discarded: Array<PdfReference> = [...colorants.discarded];
  if (value.kind === 'reference') {
    discarded.push(value);
  }
  const functionValue = original.items.at(3);
  if (functionValue === undefined) {
    return invalid('spot colour space is incomplete');
  }
  const tint = convertible ? plannedTint(context, resolved, { functionValue, internals }) : undefined;
  discarded.push(...(tint?.discarded ?? []));
  return {
    name,
    original,
    tint,
    key: planKey(value, tint, colorants.plans),
    kind: resolved.kind,
    colorants: colorants.plans,
    discarded,
    holders: { spaces: [], key: undefined },
  };
};

// ISO 32000-1:2008, 8.6.6.3 and 8.7.3.3: the second item of a Pattern space is its underlying space, which can be an Indexed one, and that of an Indexed space its base, which can be neither.
const HOLDERS = ['Pattern', 'Indexed', 'I'];
const MAXIMUM_HOLDERS = 2;

/** Plans the Separation or DeviceN space that `value` is, or that underlies it as a Pattern space, the base of an Indexed space or both. */
export const planSpot = (context: SpotContext, name: Uint8Array, value: PdfDirectObject): SpotPlan | undefined => {
  const internals = internalsOf(context.document);
  if (internals === undefined) {
    return invalid('document internals are unavailable');
  }
  const spaces: Array<Extract<PdfDirectObject, { kind: 'array' }>> = [];
  const discarded: Array<PdfReference> = [];
  let inner = value;
  while (spaces.length < MAXIMUM_HOLDERS) {
    const space = internals.objects.deref(inner);
    const [family, next] = space?.kind === 'array' ? space.items : [];
    const held = internals.objects.deref(family);
    if (space?.kind !== 'array' || next === undefined || !HOLDERS.some(holder => nameEquals(held, holder))) {
      break;
    }
    spaces.push(space);
    if (inner.kind === 'reference') {
      discarded.push(inner);
    }
    inner = next;
  }
  if (spaces.length === 0) {
    return planSpace(context, name, value);
  }
  // A name is a device space, or one of the resources that is converted there.
  const plan = internals.objects.deref(inner)?.kind === 'name' ? undefined : planSpace(context, name, inner);
  if (plan === undefined) {
    return undefined;
  }
  return { ...plan, holders: { spaces, key: planKey(value, plan.tint, plan.colorants) }, discarded: [...plan.discarded, ...discarded] };
};

// ISO 32000-1:2008, 8.6.6.5, Table 71: the Colorants entry of a DeviceN attributes dictionary maps colorant names to Separation colour spaces.
// The entries describe each colorant by itself and the DeviceN space paints through its own alternate, so they are converted as definitions whatever paints it.
const colorantPlans = ({ document, resources, options, memo }: SpotContext, original: Extract<PdfDirectObject, { kind: 'array' }>): ColorantPlans => {
  const context: SpotContext = { document, resources, options, memo };
  const internals = internalsOf(context.document);
  if (internals === undefined) {
    return invalid('document internals are unavailable');
  }
  const attributesValue = original.items.at(4);
  const attributes = internals.objects.deref(attributesValue);
  const colorantsValue = attributes?.kind === 'dictionary' ? attributes.entries.get(COLORANTS) : undefined;
  const colorants = internals.objects.deref(colorantsValue);
  if (colorants?.kind !== 'dictionary') {
    return { plans: [], discarded: [] };
  }
  chargeItems(colorants.entries.size);
  const plans: Array<SpotPlan> = [];
  for (const [name, value] of colorants.entries.entries()) {
    // ISO 32000-1:2008, 7.3.7: an entry whose value is null is treated as absent, which covers a reference to a missing object (7.3.10).
    if (internals.objects.deref(value)?.kind === 'null') {
      continue;
    }
    const plan = planSpace(context, name, value, 'separation');
    if (plan !== undefined) {
      plans.push(plan);
    }
  }
  const discarded = plans.flatMap(plan => plan.discarded);
  for (const value of [attributesValue, colorantsValue]) {
    if (plans.length > 0 && value?.kind === 'reference') {
      discarded.push(value);
    }
  }
  return { plans, discarded };
};

/** `unconverted` keeps the references of the ColorSpace categories found to hold nothing to convert, which holds for every resource dictionary that names them, so that none is read again. */
const resourceSpots = (context: SpotContext, unconverted: Set<string>): ResourceSpotPlan | undefined => {
  const { document, resources } = context;
  const internals = internalsOf(document);
  if (internals === undefined) {
    return invalid('document internals are unavailable');
  }
  const old = resources.get(COLOR_SPACE);
  const shared = old?.kind === 'reference' ? referenceKey(old) : undefined;
  const spaces = shared !== undefined && unconverted.has(shared) ? undefined : internals.objects.deref(old);
  if (spaces?.kind !== 'dictionary') {
    return undefined;
  }
  chargeItems(spaces.entries.size);
  const spots: Array<SpotPlan> = [];
  for (const [name, value] of spaces.entries.entries()) {
    const plan = planSpot(context, name, value);
    if (plan !== undefined) {
      spots.push(plan);
    }
  }
  if (spots.length === 0) {
    if (shared !== undefined) {
      unconverted.add(shared);
    }
    return undefined;
  }
  const discarded: Array<PdfReference> = [];
  if (old?.kind === 'reference') {
    discarded.push(old);
  }
  for (const spot of spots) {
    discarded.push(...spot.discarded);
  }
  return { resources, spaces: spaces.entries, spots, discarded };
};

const planPage = (
  shared: Omit<SpotContext, 'resources'>,
  page: PageResources,
  { plans, unconverted }: { readonly plans: Map<string, PagePlan>; readonly unconverted: Set<string> },
): void => {
  const known = plans.get(page.key);
  if (known === undefined) {
    plans.set(page.key, { references: [page.entry.reference], planned: resourceSpots({ ...shared, resources: page.entries }, unconverted) });
  } else {
    known.references.push(page.entry.reference);
  }
};

const planCarriers = (
  context: SpotContext,
  page: { index: number; reference: PdfReference },
  state: { seen: CarrierSeen; plans: Array<CarrierPlan>; unconverted: Set<string> },
): void => {
  const internals = internalsOf(context.document);
  if (internals === undefined) {
    return invalid('document internals are unavailable');
  }
  for (const carrier of resourceCarriers(internals, { ...page, resources: context.resources }, state.seen)) {
    const planned = resourceSpots({ ...context, resources: carrier.resources }, state.unconverted);
    if (planned !== undefined) {
      state.plans.push({ ...planned, carrier });
    }
  }
};

const sameTint = (left: ConvertedTint | undefined, right: ConvertedTint | undefined): boolean => {
  if (left === right) {
    return true;
  }
  if (left === undefined || right === undefined) {
    return false;
  }
  if (left.kind === 'sampled' && right.kind === 'sampled') {
    return sameBytes(left.data, right.data);
  }
  if (left.kind === 'stitched' && right.kind === 'stitched') {
    return (
      left.functions.length === right.functions.length &&
      left.functions.every((child, index) => sameBytes(child.data, right.functions[index]?.data ?? new Uint8Array()))
    );
  }
  return false;
};

const sameSpot = (left: SpotPlan, right: SpotPlan): boolean =>
  sameTint(left.tint?.converted, right.tint?.converted) &&
  left.colorants.length === right.colorants.length &&
  left.colorants.every((colorant, index) => {
    const other = right.colorants[index];
    return other !== undefined && sameBytes(colorant.name, other.name) && sameSpot(colorant, other);
  });

const scanImages = (
  context: SpotContext,
  { images, intents }: { readonly images: CategoryItems<PdfReference>; readonly intents: ImageIntents },
  plans: Map<number, ImagePlan>,
): void => {
  const internals = internalsOf(context.document);
  if (internals === undefined) {
    return invalid('document internals are unavailable');
  }
  for (const value of images.take(context.resources)) {
    const image = internals.objects.deref(value);
    if (image?.kind !== 'stream') {
      continue;
    }
    const color = image.dictionary.get(COLOR_SPACE);
    if (color === undefined) {
      continue;
    }
    const spot = planSpot({ ...context, painted: () => intents(value, image) }, new Uint8Array(), color);
    if (spot === undefined) {
      continue;
    }
    const previous = plans.get(value.objectNumber);
    if (previous !== undefined) {
      if (!sameSpot(previous.spot, spot)) {
        throw new ValidationError('shared spot image has conflicting source spaces', 'color-space');
      }
      continue;
    }
    plans.set(value.objectNumber, { reference: value, image, spot });
  }
};

const convertedAttributes = (writer: SpotWriter, spot: SpotPlan, attributes: PdfDirectObject): PdfDirectObject => {
  const internals = internalsOf(writer.document);
  if (internals === undefined) {
    return invalid('document internals are unavailable');
  }
  const entries = internals.objects.deref(attributes);
  const colorants = entries?.kind === 'dictionary' ? internals.objects.deref(entries.entries.get(COLORANTS)) : undefined;
  if (entries?.kind !== 'dictionary' || colorants?.kind !== 'dictionary') {
    return invalid('DeviceN Colorants are missing');
  }
  const mapped = new PdfDictionaryEntries(colorants.entries.entries());
  for (const colorant of spot.colorants) {
    mapped.set(colorant.name, convertedSpace(writer, colorant));
  }
  const converted = new PdfDictionaryEntries(entries.entries.entries());
  converted.set(COLORANTS, pdfDictionary(mapped));
  return pdfDictionary(converted);
};

const convertedArray = (writer: SpotWriter, spot: SpotPlan): PdfDirectObject => {
  const [family, colorants, alternate, tint, attributes, ...rest] = spot.original.items;
  if (family === undefined || colorants === undefined || alternate === undefined || tint === undefined) {
    return invalid('spot colour space is incomplete');
  }
  const items: Array<PdfDirectObject> =
    spot.tint === undefined
      ? [family, colorants, alternate, tint]
      : [family, colorants, pdfName('DeviceCMYK'), writeCmykFunction(writer.document, spot.tint.converted, writer.functions)];
  if (attributes !== undefined) {
    items.push(spot.colorants.length === 0 ? attributes : convertedAttributes(writer, spot, attributes));
  }
  items.push(...rest);
  return pdfArray(items);
};

/** The space that `build` gives, or the one object that is written of it for `key`, the text of a space that was an indirect object. */
const writtenSpace = (writer: SpotWriter, key: string | undefined, build: () => PdfDirectObject): PdfDirectObject => {
  if (key === undefined) {
    return build();
  }
  let reference = writer.spaces.get(key);
  if (reference === undefined) {
    reference = writer.document.object(build());
    writer.spaces.set(key, reference);
  }
  return reference;
};

/** The converted space inside its holders: one new object for every name of a space that was an indirect object, or an array. */
export const convertedSpace = (writer: SpotWriter, spot: SpotPlan): PdfDirectObject =>
  writtenSpace(writer, spot.holders.key, () =>
    spot.holders.spaces.reduceRight<PdfDirectObject>(
      (space, { items }) => pdfArray([...items.slice(0, 1), space, ...items.slice(2)]),
      writtenSpace(writer, spot.key, () => convertedArray(writer, spot)),
    ),
  );

const convertedResources = (writer: SpotWriter, plan: ResourceSpotPlan): PdfDictionaryEntries => {
  const spaces = new PdfDictionaryEntries(plan.spaces.entries());
  for (const spot of plan.spots) {
    spaces.set(spot.name, convertedSpace(writer, spot));
  }
  const resources = new PdfDictionaryEntries(plan.resources.entries());
  resources.set(COLOR_SPACE, pdfDictionary(spaces));
  return resources;
};

const applyPage = (writer: SpotWriter, { references, planned }: PagePlan): ReadonlyArray<PdfReference> =>
  planned === undefined ? [] : [...planned.discarded, ...replacePageResources(writer.document, references, convertedResources(writer, planned))];

const applyCarrier = (writer: SpotWriter, replacement: CarrierReplacement, plan: CarrierPlan): ReadonlyArray<PdfReference> => {
  replacement.replace(plan.carrier, convertedResources(writer, plan));
  return plan.discarded;
};

const applyImage = (writer: SpotWriter, plan: ImagePlan): Array<PdfReference> => {
  const dictionary = new PdfDictionaryEntries(plan.image.dictionary.entries());
  dictionary.set(COLOR_SPACE, convertedSpace(writer, plan.spot));
  writer.document.set(plan.reference, { kind: 'stream', dictionary, data: memoryStreamBytes(plan.image.data) });
  return [...plan.spot.discarded];
};

/** Converts RGB or calibrated-gray alternates while preserving every colorant name object, in page and image colour spaces, also those that underlie Pattern spaces and are the base of Indexed ones, and in the own resources of every form, tiling pattern, Type 3 font and appearance stream a page reaches; the ColorSpace resources of a soft-mask group, and of carriers only it reaches, keep theirs. The tint transform of an image is converted with the intent that `intents` gives it, and those of the resources, which any content can select, and of Colorants with that of a colour space definition. ISO 32000-1:2008, 8.6.6.4–5 defines Separation and DeviceN names, alternates and tint transforms. */
export const convertSpotSpaces = (
  document: LoadedDocument,
  options: RewriteColorOptions,
  { memo, writer }: SpotSpaces = spotSpaces(document),
  intents: ImageIntents = imageIntents(document, options),
): SpotConversionReport => {
  const internals = internalsOf(document);
  if (internals === undefined) {
    return invalid('document internals are unavailable');
  }
  const pages = new Map<string, PagePlan>();
  const carriers: Array<CarrierPlan> = [];
  const imageReferences = imageItems(internals.objects);
  const images = new Map<number, ImagePlan>();
  const unconverted = new Set<string>();
  const seenCarriers = carrierSeen();
  const shared = { document, options, memo };
  const visit = ({ resources }: ResourceVisit): void => {
    scanImages({ ...shared, resources }, { images: imageReferences, intents }, images);
  };
  const walk = pagesWalk(internals, visit, 'spot resources cannot be read');
  for (const page of pageResources(internals)) {
    planPage(shared, page, { plans: pages, unconverted });
    planCarriers(
      { ...shared, resources: page.entries },
      { index: page.index, reference: page.entry.reference },
      { seen: seenCarriers, plans: carriers, unconverted },
    );
    walk(page);
  }
  const planned = [
    ...[...pages.values()].flatMap(plan => plan.planned?.spots ?? []),
    ...carriers.flatMap(plan => plan.spots),
    ...[...images.values()].map(plan => plan.spot),
  ];
  if (planned.length === 0) {
    return { separations: 0, deviceN: 0, approximations: [] };
  }
  const discarded: Array<PdfReference> = [];
  for (const plan of pages.values()) {
    discarded.push(...applyPage(writer, plan));
  }
  const replacement = new CarrierReplacement(document, seenCarriers);
  for (const plan of carriers) {
    discarded.push(...applyCarrier(writer, replacement, plan));
  }
  discarded.push(...replacement.finish());
  for (const plan of images.values()) {
    discarded.push(...applyImage(writer, plan));
  }
  deleteDiscarded(document, internals, discarded);
  internals.objects.requireFullRewrite('color-conversion');
  // A DeviceN whose own tint needs no conversion counts only through its converted Colorants.
  const spots = planned
    .flatMap(spot => [spot, ...spot.colorants])
    .flatMap(spot => (spot.tint === undefined ? [] : [{ kind: spot.kind, converted: spot.tint.converted }]));
  const approximations = spots.flatMap(({ converted }) =>
    sampledFunctions(converted)
      .filter(item => item.maxDeltaE2000 > DEFAULT_TOLERANCE)
      .map(item => ({ maxDeltaE2000: item.maxDeltaE2000 })),
  );
  return {
    separations: spots.filter(spot => spot.kind === 'separation').length,
    deviceN: spots.filter(spot => spot.kind === 'deviceN').length,
    approximations,
  };
};
