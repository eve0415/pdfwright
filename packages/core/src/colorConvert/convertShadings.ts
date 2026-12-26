import type { ColorTransform } from '../color/createColorTransform.ts';
import type { DocumentInternals } from '../document/documentInternals.ts';
import type { LoadedDocument } from '../document/loadDocument.ts';
import type { RenderingIntent } from '../icc/iccStructure.ts';
import type { PdfDirectObject, PdfObject, PdfReference } from '../object/pdfObject.ts';
import type { ResourceVisit } from '../resourceGraph/walkResources.ts';
import type { ShadingItems } from './categoryItems.ts';
import type { SpotSpaces } from './convertSpots.ts';
import type { FunctionSource, FunctionSources } from './functionSource.ts';
import type { PageResources } from './pageResources.ts';
import type { ShadingIntents } from './paintScan.ts';
import type { CarrierSeen, ResourceCarrier } from './resourceCarriers.ts';
import type { RewriteColorOptions } from './rewriteContent.ts';
import type { PlannedSpace } from './shadingSpace.ts';
import type { ConvertedCmykFunction, StitchedChildren } from './stitchCmykFunction.ts';

import { internalsOf } from '../document/documentInternals.ts';
import { ValidationError } from '../error/validationError.ts';
import { latin1 } from '../object/objectValues.ts';
import { PdfDictionaryEntries } from '../object/pdfDictionaryEntries.ts';
import { pdfArray, pdfDictionary, pdfName, pdfReal } from '../object/pdfObject.ts';
import { chargeItems } from '../operation/itemWork.ts';

import { CategoryItems, patternShading, shadingItems } from './categoryItems.ts';
import { conversionTransform } from './conversionTransforms.ts';
import { spotSpaces } from './convertSpots.ts';
import { deleteDiscarded, discardedFunctionObjects } from './discardedObjects.ts';
import { functionSources } from './functionSource.ts';
import { functionText } from './functionText.ts';
import { integerIn, numbersIn } from './indirectNumbers.ts';
import { pageResources, pagesWalk, replacePageResources } from './pageResources.ts';
import { shadingIntents, useKey } from './paintScan.ts';
import { CarrierReplacement, carrierSeen, referenceKey, resourceCarriers } from './resourceCarriers.ts';
import { DEFAULT_TOLERANCE, sampleCmykFunction } from './sampleCmykFunction.ts';
import { planShadingSpace } from './shadingSpace.ts';
import { resolveSourceSpace, spaceKey } from './sourceSpace.ts';
import { isStitchingFunction, sampledFunctions, stitchCmykFunction, writeCmykFunction } from './stitchCmykFunction.ts';

/** The shadings converted, those written directly in a resource dictionary counted once however many pages share it and paint them with the same intents. */
export interface ShadingConversionReport {
  readonly shadings: number;
  readonly approximations: ReadonlyArray<{ readonly maxDeltaE2000: number }>;
}

interface ShadingContext {
  readonly document: LoadedDocument;
  readonly resources: PdfDictionaryEntries;
  readonly options: RewriteColorOptions;
  readonly intent?: RenderingIntent | undefined;
  /** The converted functions, by the text of the function and all that sampling it depends on, so that a shading that several pages or names reach costs its sampling once. Nothing is written until every shading is planned, so what a reference names stays the same. */
  readonly functions: Map<string, PlannedFunction>;
  readonly children: StitchedChildren;
  readonly spots: SpotSpaces;
}

/** A converted function and the indirect objects of the one it replaces. */
interface PlannedFunction {
  readonly converted: ConvertedCmykFunction;
  readonly discarded: ReadonlyArray<PdfReference>;
}

/** What writing keeps: the new object of each converted function. */
interface ShadingWriter {
  readonly document: LoadedDocument;
  readonly functions: Map<ConvertedCmykFunction, PdfReference>;
}

interface ShadingPlan {
  readonly reference: PdfReference | undefined;
  readonly shading: Extract<PdfObject, { kind: 'dictionary' }>;
  /** The converted function, or the space that alone is replaced for a shading whose function gives tints or indices. */
  readonly conversion: PlannedFunction | PlannedSpace;
  readonly background: PdfDirectObject | undefined;
}

/** A shading written directly in a resource dictionary, or in a shading pattern that is. */
interface DirectShading {
  readonly name: Uint8Array;
  readonly shading: Extract<PdfObject, { kind: 'dictionary' }>;
  /** The pattern that holds the shading, or undefined for one in the Shading category. */
  readonly pattern: PdfDictionaryEntries | undefined;
}

interface DirectShadingPlan {
  readonly direct: DirectShading;
  readonly shading: ShadingPlan;
}

/** The pages whose resources are one dictionary and whose content paints each direct shading in it with one intent, and those shadings. */
interface PageShadingPlans {
  readonly references: Array<PdfReference>;
  readonly resources: PdfDictionaryEntries;
  readonly plans: ReadonlyArray<DirectShadingPlan>;
}

interface CarrierShadingPlans {
  readonly carrier: ResourceCarrier;
  readonly plans: ReadonlyArray<DirectShadingPlan>;
}

interface PatternShadingPlan {
  readonly pattern: PdfReference;
  readonly shading: ShadingPlan;
}

const SHADING = pdfName('Shading').bytes;
const PATTERN = pdfName('Pattern').bytes;
const COLOR_SPACE = pdfName('ColorSpace').bytes;
const SHADING_TYPE = pdfName('ShadingType').bytes;
const FUNCTION = pdfName('Function').bytes;
const DOMAIN = pdfName('Domain').bytes;
const BACKGROUND = pdfName('Background').bytes;
/** The error, in ΔE2000, above which the function of a shading is sampled more finely, and reported where that does not reduce it. */
const SHADING_TOLERANCE = 0.5;

const invalid = (detail: string): never => {
  throw new ValidationError(detail, 'color-space');
};

const documentInternals = (document: LoadedDocument): DocumentInternals => internalsOf(document) ?? invalid('document internals are unavailable');

const arrayNumbers = (document: LoadedDocument, value: PdfDirectObject | undefined, expected: number): Array<number> =>
  numbersIn(documentInternals(document), value, expected) ?? invalid(`shading numeric array does not hold ${String(expected)} numbers`);

const intentOf = ({ options, intent }: ShadingContext): RenderingIntent =>
  options.intent === undefined || options.intent === 'document' ? (intent ?? 'relativeColorimetric') : options.intent;

const backgroundFor = (
  document: LoadedDocument,
  value: PdfDirectObject | undefined,
  config: { readonly channels: number; readonly transform: ColorTransform },
): PdfDirectObject | undefined => {
  const { channels, transform } = config;
  if (value === undefined) {
    return undefined;
  }
  const input = arrayNumbers(document, value, channels);
  const output = new Float64Array(4);
  transform.convert(Float64Array.from(input), output);
  return pdfArray([...output].map(component => pdfReal(component)));
};

const composed =
  ({ evaluate }: FunctionSource, transform: ColorTransform) =>
  (input: ReadonlyArray<number>): Float64Array => {
    const output = new Float64Array(4);
    transform.convert(Float64Array.from(evaluate(input)), output);
    return output;
  };

const stitchedShading = (
  context: ShadingContext,
  source: PdfObject,
  config: { read: FunctionSources; transform: ColorTransform; key: string },
): ConvertedCmykFunction =>
  stitchCmykFunction(context.document, source, { children: context.children, key: config.key }, child => {
    if (child.kind !== 'dictionary' && child.kind !== 'stream') {
      return invalid('stitching subfunction is invalid');
    }
    const { read, transform } = config;
    const fn = read(child);
    const { domain, evaluationBytes } = fn;
    if (domain.length !== 2) {
      return invalid('stitching subfunction must take one input');
    }
    return sampleCmykFunction({
      dimensions: 1,
      domain,
      evaluate: composed(fn, transform),
      evaluationBytes,
      destination: context.options.outputProfile,
      lut8LabEncoding: context.options.lut8LabEncoding,
      minimumGrid: fn.minimumGrid(domain),
      midpointTolerance: SHADING_TOLERANCE,
    });
  });

const sampledShading = (config: {
  context: ShadingContext;
  value: PdfDirectObject;
  transform: ColorTransform;
  channels: number;
  dimensions: number;
  domain: ReadonlyArray<number>;
  /** Text that two transforms share exactly when they are one. */
  key: string;
}): ConvertedCmykFunction => {
  const { context, value, transform, channels, dimensions, domain, key } = config;
  const internals = documentInternals(context.document);
  const read = functionSources(internals, 'shading function');
  const sourceFunction = internals.objects.deref(value);
  if (dimensions === 1 && sourceFunction !== undefined && isStitchingFunction(internals, sourceFunction)) {
    return stitchedShading(context, sourceFunction, { read, transform, key });
  }
  const fn = read(value, channels);
  return sampleCmykFunction({
    dimensions,
    domain,
    evaluate: composed(fn, transform),
    evaluationBytes: fn.evaluationBytes,
    destination: context.options.outputProfile,
    lut8LabEncoding: context.options.lut8LabEncoding,
    grid: 65,
    minimumGrid: fn.minimumGrid(domain),
    midpointTolerance: SHADING_TOLERANCE,
  });
};

const planShading = (
  context: ShadingContext,
  reference: PdfReference | undefined,
  shading: Extract<PdfObject, { kind: 'dictionary' }>,
): ShadingPlan | undefined => {
  const type = integerIn(documentInternals(context.document), shading.entries.get(SHADING_TYPE));
  if (type === undefined || type < 1 || type > 3) {
    return undefined;
  }
  const color = shading.entries.get(COLOR_SPACE);
  if (color === undefined) {
    return invalid('shading ColorSpace is missing');
  }
  const space = resolveSourceSpace(context.document, color, {
    resources: context.resources,
    sourceRgbProfile: context.options.sourceRgbProfile,
    options: { iccGray: context.options.iccGray ?? 'convert' },
    cache: context.spots.memo.spaces,
  });
  if (space.kind !== 'rgb' && space.kind !== 'gray') {
    const planned = planShadingSpace(context, color, { resolved: space, intent: intentOf(context) });
    return planned === undefined ? undefined : { reference, shading, conversion: planned, background: undefined };
  }
  const channels = space.kind === 'rgb' ? 3 : 1;
  const dimensions = type === 1 ? 2 : 1;
  const domain =
    shading.entries.get(DOMAIN) === undefined
      ? Array.from({ length: dimensions }, () => [0, 1]).flat()
      : arrayNumbers(context.document, shading.entries.get(DOMAIN), dimensions * 2);
  const functionValue = shading.entries.get(FUNCTION);
  if (functionValue === undefined) {
    return invalid('function shading has no Function');
  }
  const intent = intentOf(context);
  const transform = conversionTransform(context.options, space.source, intent);
  const conversion = `${intent}|${spaceKey(space, context.spots.memo.spaces)}`;
  const key = `${functionText(functionValue)}|${String(dimensions)}|${domain.join(' ')}|${conversion}`;
  let planned = context.functions.get(key);
  if (planned === undefined) {
    planned = {
      converted: sampledShading({ context, value: functionValue, transform, channels, dimensions, domain, key: conversion }),
      discarded: discardedFunctionObjects(documentInternals(context.document), functionValue),
    };
    context.functions.set(key, planned);
  }
  return {
    reference,
    shading,
    conversion: planned,
    background: backgroundFor(context.document, shading.entries.get(BACKGROUND), { channels, transform }),
  };
};

const scanResources = (context: ShadingContext, found: ShadingItems, plans: Map<number, ShadingPlan>, usage: ShadingIntents): void => {
  const internals = internalsOf(context.document);
  if (internals === undefined) {
    return invalid('document internals are unavailable');
  }
  for (const items of [found.shadings, found.patternShadings]) {
    for (const reference of items.take(context.resources)) {
      const shading = plans.has(reference.objectNumber) ? undefined : internals.objects.deref(reference);
      if (shading?.kind !== 'dictionary') {
        continue;
      }
      const planned = planShading({ ...context, intent: usage.indirect.get(reference.objectNumber) }, reference, shading);
      if (planned !== undefined) {
        plans.set(reference.objectNumber, planned);
      }
    }
  }
};

/** The shading patterns in Pattern categories that hold their shading as a direct dictionary. */
const directPatternItems = (objects: DocumentInternals['objects']): CategoryItems<PdfReference> =>
  new CategoryItems(objects, PATTERN, value => (value.kind === 'reference' && patternShading(objects, value)?.kind === 'dictionary' ? value : undefined));

const directPatternPlans = (
  context: ShadingContext,
  patterns: CategoryItems<PdfReference>,
  plans: Map<number, PatternShadingPlan>,
  usage: ShadingIntents,
): void => {
  const internals = internalsOf(context.document);
  if (internals === undefined) {
    return invalid('document internals are unavailable');
  }
  for (const value of patterns.take(context.resources)) {
    const direct = plans.has(value.objectNumber) ? undefined : patternShading(internals.objects, value);
    if (direct?.kind !== 'dictionary') {
      continue;
    }
    const shading = planShading({ ...context, intent: usage.patterns.get(value.objectNumber) }, undefined, direct);
    if (shading !== undefined) {
      plans.set(value.objectNumber, { pattern: value, shading });
    }
  }
};

/** What planning direct shadings keeps: the plans of pages, by the dictionary and the intents its shadings are painted with, the direct shadings of each dictionary of a page, and the indirect categories gone through. */
interface DirectShadings {
  readonly plans: Map<string, PageShadingPlans>;
  readonly found: Map<string, ReadonlyArray<DirectShading>>;
  readonly walked: Set<string>;
}

/** The direct shadings of the Shading category of `resources`, and those that the direct shading patterns of its Pattern category hold (ISO 32000-1:2008, 7.8.3 and Table 76). */
const directShadings = (internals: DocumentInternals, resources: PdfDictionaryEntries, walked: Set<string>): ReadonlyArray<DirectShading> =>
  [SHADING, PATTERN].flatMap(key => {
    const value = resources.get(key);
    const category = internals.objects.deref(value);
    if (category?.kind !== 'dictionary') {
      return [];
    }
    if (value?.kind === 'reference') {
      const id = `${latin1(key)} ${referenceKey(value)}`;
      if (walked.has(id)) {
        // Any number of resource dictionaries can name one category.
        chargeItems(category.entries.size);
      }
      walked.add(id);
    }
    return [...category.entries.entries()].flatMap(([name, entry]): Array<DirectShading> => {
      if (entry.kind !== 'dictionary') {
        return [];
      }
      if (key === SHADING) {
        return [{ name, shading: entry, pattern: undefined }];
      }
      const shading = patternShading(internals.objects, entry);
      return shading?.kind === 'dictionary' ? [{ name, shading, pattern: entry.entries }] : [];
    });
  });

/** The intent that content paints `direct` with in the scope `key` names. */
const directIntent = (usage: ShadingIntents, key: string, { name, pattern }: DirectShading): RenderingIntent | undefined =>
  (pattern === undefined ? usage.direct : usage.directPatterns).get(useKey(key, name));

const planDirect = (context: ShadingContext, direct: DirectShading): Array<DirectShadingPlan> => {
  const shading = planShading(context, undefined, direct.shading);
  return shading === undefined ? [] : [{ direct, shading }];
};

/** Plans the direct shadings of the resources of `page`, once for the pages that share the dictionary and paint each of them with the same intent. */
const planPageShadings = (context: ShadingContext, page: PageResources, state: DirectShadings & { readonly usage: ShadingIntents }): void => {
  const { plans, found: known, walked, usage } = state;
  let found = known.get(page.key);
  if (found === undefined) {
    found = directShadings(documentInternals(context.document), page.entries, walked);
    known.set(page.key, found);
  } else {
    // Every page that shares the dictionary looks the intent of each up again.
    chargeItems(found.length);
  }
  if (found.length === 0) {
    return;
  }
  const { reference } = page.entry;
  const intents = found.map(direct => directIntent(usage, referenceKey(reference), direct));
  const key = `${page.key}|${intents.join(',')}`;
  const alike = plans.get(key);
  if (alike !== undefined) {
    alike.references.push(reference);
    return;
  }
  const planned = found.flatMap((direct, index) => planDirect({ ...context, intent: intents[index] }, direct));
  plans.set(key, { references: [reference], resources: page.entries, plans: planned });
};

const carrierShadingPlans = (
  context: ShadingContext,
  page: { index: number; reference: PdfReference },
  state: { seen: CarrierSeen; usage: ShadingIntents; walked: Set<string> },
): Array<CarrierShadingPlans> => {
  const internals = documentInternals(context.document);
  return resourceCarriers(internals, { ...page, resources: context.resources }, state.seen).flatMap(carrier => {
    const { resources, key } = carrier;
    const plans = directShadings(internals, resources, state.walked).flatMap(direct =>
      planDirect({ ...context, resources, intent: directIntent(state.usage, key, direct) }, direct),
    );
    return plans.length === 0 ? [] : [{ carrier, plans }];
  });
};

const convertedDictionary = ({ document, functions }: ShadingWriter, plan: ShadingPlan): PdfDictionaryEntries => {
  const dictionary = new PdfDictionaryEntries(plan.shading.entries.entries());
  if ('write' in plan.conversion) {
    dictionary.set(COLOR_SPACE, plan.conversion.write());
    return dictionary;
  }
  dictionary.set(COLOR_SPACE, pdfName('DeviceCMYK'));
  dictionary.set(FUNCTION, writeCmykFunction(document, plan.conversion.converted, functions));
  if (plan.background !== undefined) {
    dictionary.set(BACKGROUND, plan.background);
  }
  return dictionary;
};

/** A copy of `original` with the shadings of `plans` converted in copies of the categories that hold them, whose own objects go to `discarded`. */
const convertedResources = (
  writer: ShadingWriter,
  original: PdfDictionaryEntries,
  { plans, discarded }: { readonly plans: ReadonlyArray<DirectShadingPlan>; readonly discarded: Array<PdfReference> },
): PdfDictionaryEntries => {
  const internals = documentInternals(writer.document);
  const resources = new PdfDictionaryEntries(original.entries());
  for (const key of [SHADING, PATTERN]) {
    const held = plans.filter(({ direct }) => (direct.pattern === undefined) === (key === SHADING));
    if (held.length === 0) {
      continue;
    }
    const value = original.get(key);
    const category = internals.objects.deref(value);
    if (category?.kind !== 'dictionary') {
      return invalid('Shading or Pattern resources are missing');
    }
    const mapped = new PdfDictionaryEntries(category.entries.entries());
    for (const { direct, shading } of held) {
      const converted = pdfDictionary(convertedDictionary(writer, shading));
      if (direct.pattern === undefined) {
        mapped.set(direct.name, converted);
      } else {
        const pattern = new PdfDictionaryEntries(direct.pattern.entries());
        pattern.set(SHADING, converted);
        mapped.set(direct.name, pdfDictionary(pattern));
      }
    }
    if (value?.kind === 'reference') {
      discarded.push(value);
    }
    resources.set(key, pdfDictionary(mapped));
  }
  return resources;
};

const applyDirectPages = (writer: ShadingWriter, groups: Iterable<PageShadingPlans>): Array<PdfReference> => {
  const discarded: Array<PdfReference> = [];
  for (const { references, resources, plans } of groups) {
    if (plans.length > 0) {
      discarded.push(...replacePageResources(writer.document, references, convertedResources(writer, resources, { plans, discarded })));
    }
  }
  return discarded;
};

const applyDirectCarriers = (writer: ShadingWriter, carriers: ReadonlyArray<CarrierShadingPlans>, seen: CarrierSeen): Array<PdfReference> => {
  const discarded: Array<PdfReference> = [];
  const replacement = new CarrierReplacement(writer.document, seen);
  for (const { carrier, plans } of carriers) {
    replacement.replace(carrier, convertedResources(writer, carrier.resources, { plans, discarded }));
  }
  for (const reference of replacement.finish()) {
    discarded.push(reference);
  }
  return discarded;
};

/**
 * Converts function, axial and radial shading functions while preserving geometry and stops, or, for a shading in a Separation, DeviceN or Indexed space, the alternate or base of that space. ISO 32000-1:2008, 8.7.4.5.2–4 and Tables 79–81 define their domains, coordinates and functions.
 * A direct shading, also one in a direct shading pattern, is converted in page resources and in the own resources of every form, tiling pattern, Type 3 font and appearance stream a page reaches, but not in a soft-mask group or what only it reaches.
 * With the `document` intent, a shading is sampled with the rendering intent in force where content paints it with sh, and a shading pattern with the intent its ExtGState selects or else the one the content in whose resources it is defined starts with (11.6.7), as `usage` holds them, so a glyph takes the intent of the text that shows it, a form the intent of the content that paints it, and a tiling pattern the intent of the content in whose resources it is defined; one shading painted with different intents throws ValidationError `color-space`.
 */
export const convertShadings = (
  document: LoadedDocument,
  options: RewriteColorOptions,
  usage: ShadingIntents = shadingIntents(document, options),
  spots: SpotSpaces = spotSpaces(document),
): ShadingConversionReport => {
  const internals = internalsOf(document);
  if (internals === undefined) {
    return invalid('document internals are unavailable');
  }
  const found = shadingItems(internals.objects, 'dictionary');
  const directPatterns = directPatternItems(internals.objects);
  const plans = new Map<number, ShadingPlan>();
  const patternPlans = new Map<number, PatternShadingPlan>();
  const direct: DirectShadings = { plans: new Map(), found: new Map(), walked: new Set() };
  const carrierDirect: Array<CarrierShadingPlans> = [];
  const seenCarriers = carrierSeen();
  const shared = { document, options, functions: new Map<string, PlannedFunction>(), children: new Map(), spots };
  const visit = ({ resources }: ResourceVisit): void => {
    scanResources({ ...shared, resources }, found, plans, usage);
    directPatternPlans({ ...shared, resources }, directPatterns, patternPlans, usage);
  };
  const walk = pagesWalk(internals, visit, 'shading resources cannot be read');
  for (const page of pageResources(internals)) {
    const context = { ...shared, resources: page.entries };
    planPageShadings(context, page, { ...direct, usage });
    // Plans are appended one at a time, because a page can hold more of them than one call takes arguments.
    for (const plan of carrierShadingPlans(
      context,
      { index: page.index, reference: page.entry.reference },
      { seen: seenCarriers, usage, walked: direct.walked },
    )) {
      carrierDirect.push(plan);
    }
    walk(page);
  }
  const all = [
    ...plans.values(),
    ...[...patternPlans.values()].map(item => item.shading),
    ...[...direct.plans.values()].flatMap(page => page.plans.map(item => item.shading)),
    ...carrierDirect.flatMap(carrier => carrier.plans.map(item => item.shading)),
  ];
  const discarded: Array<PdfReference> = [];
  const writer: ShadingWriter = { document, functions: new Map() };
  for (const plan of plans.values()) {
    if (plan.reference === undefined) {
      return invalid('indirect shading reference is missing');
    }
    document.set(plan.reference, { kind: 'dictionary', entries: convertedDictionary(writer, plan) });
  }
  for (const plan of patternPlans.values()) {
    const pattern = document.get(plan.pattern);
    if (pattern.kind !== 'dictionary') {
      return invalid('shading pattern is missing');
    }
    const dictionary = new PdfDictionaryEntries(pattern.entries.entries());
    dictionary.set(SHADING, pdfDictionary(convertedDictionary(writer, plan.shading)));
    document.set(plan.pattern, pdfDictionary(dictionary));
  }
  for (const reference of [...applyDirectPages(writer, direct.plans.values()), ...applyDirectCarriers(writer, carrierDirect, seenCarriers)]) {
    discarded.push(reference);
  }
  if (all.length > 0) {
    for (const conversion of new Set(all.map(plan => plan.conversion))) {
      for (const reference of conversion.discarded) {
        discarded.push(reference);
      }
    }
    deleteDiscarded(document, internals, discarded);
    internals.objects.requireFullRewrite('color-conversion');
  }
  const approximations = all.flatMap(({ conversion }) => {
    // A tint transform is sampled to the tolerance of a spot colour space, whatever names it.
    const { functions, tolerance } =
      'write' in conversion
        ? { functions: conversion.functions, tolerance: DEFAULT_TOLERANCE }
        : { functions: sampledFunctions(conversion.converted), tolerance: SHADING_TOLERANCE };
    return functions.filter(item => item.maxDeltaE2000 > tolerance).map(item => ({ maxDeltaE2000: item.maxDeltaE2000 }));
  });
  return { shadings: all.length, approximations };
};
