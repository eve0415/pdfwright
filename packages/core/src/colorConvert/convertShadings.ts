import type { ColorTransform } from '../color/createColorTransform.ts';
import type { LoadedDocument } from '../document/loadDocument.ts';
import type { WorkBudget } from '../error/workBudget.ts';
import type { PdfFunctionReader } from '../function/pdfFunction.ts';
import type { RenderingIntent } from '../icc/iccStructure.ts';
import type { PdfStream } from '../object/objectValues.ts';
import type { PdfDirectObject, PdfObject, PdfReference } from '../object/pdfObject.ts';
import type { ShadingIntents } from './paintScan.ts';
import type { CarrierSeen, ResourceCarrier } from './resourceCarriers.ts';
import type { RewriteColorOptions } from './rewriteContent.ts';
import type { ConvertedCmykFunction } from './stitchCmykFunction.ts';

import { internalsOf } from '../document/documentInternals.ts';
import { ValidationError } from '../error/validationError.ts';
import { decodedData } from '../filter/readStream.ts';
import { pdfFunctionReader } from '../function/pdfFunction.ts';
import { PdfDictionaryEntries } from '../object/pdfDictionaryEntries.ts';
import { pdfArray, pdfDictionary, pdfName, pdfReal } from '../object/pdfObject.ts';
import { walkResources } from '../resourceGraph/walkResources.ts';

import { conversionTransform } from './conversionTransforms.ts';
import { deleteDiscarded, discardedFunctionObjects } from './discardedObjects.ts';
import { functionText } from './functionText.ts';
import { carrierScanBudget, scanShadingIntents, useKey } from './paintScan.ts';
import { checkConversionRefusals } from './preflight.ts';
import { CarrierReplacement, carrierSeen, referenceKey, resourceCarriers } from './resourceCarriers.ts';
import { sampleCmykFunction } from './sampleCmykFunction.ts';
import { resolveSourceSpace, spaceKey } from './sourceSpace.ts';
import { isStitchingFunction, stitchCmykFunction, writeCmykFunction } from './stitchCmykFunction.ts';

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
  readonly functions: Map<string, ConvertedCmykFunction>;
}

/** What writing keeps: the new object of each converted function. */
interface ShadingWriter {
  readonly document: LoadedDocument;
  readonly functions: Map<ConvertedCmykFunction, PdfReference>;
}

interface ShadingPlan {
  readonly reference: PdfReference | undefined;
  readonly shading: Extract<PdfObject, { kind: 'dictionary' }>;
  readonly sampled: ConvertedCmykFunction;
  readonly background: PdfDirectObject | undefined;
  readonly discarded: ReadonlyArray<PdfReference>;
}

interface DirectShadingPlan {
  readonly page: PdfReference;
  readonly resources: PdfDictionaryEntries;
  readonly name: Uint8Array;
  readonly shading: ShadingPlan;
}

interface CarrierShadingPlan {
  readonly carrier: ResourceCarrier;
  readonly resources: PdfDictionaryEntries;
  readonly name: Uint8Array;
  readonly shading: ShadingPlan;
}

interface PatternShadingPlan {
  readonly pattern: PdfReference;
  readonly shading: ShadingPlan;
}

const SHADING = pdfName('Shading').bytes;
const PATTERN = pdfName('Pattern').bytes;
const PATTERN_TYPE = pdfName('PatternType').bytes;
const COLOR_SPACE = pdfName('ColorSpace').bytes;
const SHADING_TYPE = pdfName('ShadingType').bytes;
const FUNCTION = pdfName('Function').bytes;
const DOMAIN = pdfName('Domain').bytes;
const BACKGROUND = pdfName('Background').bytes;
const RESOURCES = pdfName('Resources').bytes;

const invalid = (detail: string): never => {
  throw new ValidationError(detail, 'color-space');
};

const numeric = (value: PdfDirectObject): number => {
  if (value.kind === 'integer') {
    return value.value;
  }
  if (value.kind === 'real') {
    return typeof value.value === 'number' ? value.value : Number(value.value.numerator) / Number(value.value.denominator);
  }
  return invalid('shading function has a nonnumeric value');
};

const arrayNumbers = (value: PdfDirectObject | undefined, expected: number): Array<number> => {
  if (value?.kind !== 'array' || value.items.length !== expected) {
    return invalid('shading numeric array has the wrong length');
  }
  return value.items.map(item => numeric(item));
};

const decodedFunction = (document: LoadedDocument, value: PdfObject): PdfObject => {
  const internals = internalsOf(document);
  if (internals === undefined) {
    return invalid('document internals are unavailable');
  }
  const object = value.kind === 'stream' ? value : internals.objects.deref(value);
  if (object === undefined) {
    return invalid('shading function is missing');
  }
  if (object.kind !== 'stream') {
    return object;
  }
  const data = decodedData(internals, object);
  if (typeof data === 'string') {
    return invalid(`shading function cannot be decoded: ${data}`);
  }
  const decoded: PdfStream = { kind: 'stream', dictionary: object.dictionary, data };
  return decoded;
};

const functionReader = (document: LoadedDocument): PdfFunctionReader => pdfFunctionReader(item => decodedFunction(document, item));

const evaluator = (document: LoadedDocument, value: PdfDirectObject, channels: number): ((input: ReadonlyArray<number>) => Array<number>) => {
  const read = functionReader(document);
  if (value.kind !== 'array') {
    return read(value);
  }
  if (value.items.length !== channels) {
    return invalid('shading Function array disagrees with its colour space');
  }
  const functions = value.items.map(item => read(item));
  return input => functions.map(fn => fn(input)[0] ?? 0);
};

const intentOf = ({ options, intent }: ShadingContext): RenderingIntent =>
  options.intent === undefined || options.intent === 'document' ? (intent ?? 'relativeColorimetric') : options.intent;

const backgroundFor = (value: PdfDirectObject | undefined, channels: number, transform: ColorTransform): PdfDirectObject | undefined => {
  if (value === undefined) {
    return undefined;
  }
  const input = arrayNumbers(value, channels);
  const output = new Float64Array(4);
  transform.convert(Float64Array.from(input), output);
  return pdfArray([...output].map(component => pdfReal(component)));
};

const stitchedShading = (context: ShadingContext, source: PdfObject, transform: ColorTransform): ConvertedCmykFunction => {
  const read = functionReader(context.document);
  return stitchCmykFunction(context.document, source, child => {
    const decoded = decodedFunction(context.document, child);
    if (decoded.kind !== 'dictionary' && decoded.kind !== 'stream') {
      return invalid('stitching subfunction is invalid');
    }
    const fn = read(decoded);
    const { domain } = fn;
    if (domain.length !== 2) {
      return invalid('stitching subfunction must take one input');
    }
    const evaluate = (input: ReadonlyArray<number>): Float64Array => {
      const output = new Float64Array(4);
      transform.convert(Float64Array.from(fn(input)), output);
      return output;
    };
    return sampleCmykFunction({ dimensions: 1, domain, evaluate, destination: context.options.outputProfile, minimumGrid: 2, midpointTolerance: 0.5 });
  });
};

const sampledShading = (config: {
  context: ShadingContext;
  value: PdfDirectObject;
  transform: ColorTransform;
  channels: number;
  dimensions: number;
  domain: ReadonlyArray<number>;
}): ConvertedCmykFunction => {
  const { context, value, transform, channels, dimensions, domain } = config;
  const sourceFunction = decodedFunction(context.document, value);
  if (dimensions === 1 && isStitchingFunction(internalsOf(context.document), sourceFunction)) {
    return stitchedShading(context, sourceFunction, transform);
  }
  const fn = evaluator(context.document, value, channels);
  const evaluate = (values: ReadonlyArray<number>): Float64Array => {
    const output = new Float64Array(4);
    transform.convert(Float64Array.from(fn(values)), output);
    return output;
  };
  return sampleCmykFunction({ dimensions, domain, evaluate, destination: context.options.outputProfile, grid: 65, minimumGrid: 2, midpointTolerance: 0.5 });
};

const discardedFunctions = (document: LoadedDocument, functionValue: PdfDirectObject): Array<PdfReference> => {
  const internals = internalsOf(document);
  if (internals === undefined) {
    return invalid('document internals are unavailable');
  }
  return discardedFunctionObjects(internals, functionValue);
};

const planShading = (
  context: ShadingContext,
  reference: PdfReference | undefined,
  shading: Extract<PdfObject, { kind: 'dictionary' }>,
): ShadingPlan | undefined => {
  const type = shading.entries.get(SHADING_TYPE);
  if (type?.kind !== 'integer' || type.value < 1 || type.value > 3) {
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
  });
  if (space.kind !== 'rgb' && space.kind !== 'gray') {
    return undefined;
  }
  const channels = space.kind === 'rgb' ? 3 : 1;
  const dimensions = type.value === 1 ? 2 : 1;
  const domain =
    shading.entries.get(DOMAIN) === undefined
      ? Array.from({ length: dimensions }, () => [0, 1]).flat()
      : arrayNumbers(shading.entries.get(DOMAIN), dimensions * 2);
  const functionValue = shading.entries.get(FUNCTION);
  if (functionValue === undefined) {
    return invalid('function shading has no Function');
  }
  const intent = intentOf(context);
  const transform = conversionTransform(context.options, space.source, intent);
  const key = `${functionText(functionValue)}|${String(dimensions)}|${domain.join(' ')}|${intent}|${spaceKey(space)}`;
  const sampled = context.functions.get(key) ?? sampledShading({ context, value: functionValue, transform, channels, dimensions, domain });
  context.functions.set(key, sampled);
  return {
    reference,
    shading,
    sampled,
    background: backgroundFor(shading.entries.get(BACKGROUND), channels, transform),
    discarded: discardedFunctions(context.document, functionValue),
  };
};

const scanResources = (context: ShadingContext, plans: Map<number, ShadingPlan>, usage: ShadingIntents): void => {
  const internals = internalsOf(context.document);
  if (internals === undefined) {
    return invalid('document internals are unavailable');
  }
  const planReference = (value: PdfDirectObject): void => {
    if (value.kind !== 'reference' || plans.has(value.objectNumber)) {
      return;
    }
    const shading = internals.objects.deref(value);
    if (shading?.kind !== 'dictionary') {
      return;
    }
    const planned = planShading({ ...context, intent: usage.indirect.get(value.objectNumber) }, value, shading);
    if (planned !== undefined) {
      plans.set(value.objectNumber, planned);
    }
  };
  const category = internals.objects.deref(context.resources.get(SHADING));
  if (category?.kind === 'dictionary') {
    for (const [, value] of category.entries.entries()) {
      planReference(value);
    }
  }
  const patterns = internals.objects.deref(context.resources.get(PATTERN));
  if (patterns?.kind !== 'dictionary') {
    return;
  }
  for (const [, value] of patterns.entries.entries()) {
    const pattern = internals.objects.deref(value);
    if (pattern?.kind !== 'dictionary') {
      continue;
    }
    const type = pattern.entries.get(PATTERN_TYPE);
    if (type?.kind !== 'integer' || type.value !== 2) {
      continue;
    }
    const shading = pattern.entries.get(SHADING);
    if (shading !== undefined) {
      planReference(shading);
    }
  }
};

const directPatternPlans = (context: ShadingContext, plans: Map<number, PatternShadingPlan>, usage: ShadingIntents): void => {
  const internals = internalsOf(context.document);
  if (internals === undefined) {
    return invalid('document internals are unavailable');
  }
  const category = internals.objects.deref(context.resources.get(PATTERN));
  if (category?.kind !== 'dictionary') {
    return;
  }
  for (const [, value] of category.entries.entries()) {
    if (value.kind !== 'reference' || plans.has(value.objectNumber)) {
      continue;
    }
    const pattern = internals.objects.deref(value);
    if (pattern?.kind !== 'dictionary') {
      continue;
    }
    const type = pattern.entries.get(PATTERN_TYPE);
    if (type?.kind !== 'integer' || type.value !== 2) {
      continue;
    }
    const direct = pattern.entries.get(SHADING);
    if (direct?.kind !== 'dictionary') {
      continue;
    }
    const shading = planShading({ ...context, intent: usage.patterns.get(value.objectNumber) }, undefined, direct);
    if (shading !== undefined) {
      plans.set(value.objectNumber, { pattern: value, shading });
    }
  }
};

const directPagePlans = (context: ShadingContext, page: PdfReference, usage: ShadingIntents): Array<DirectShadingPlan> => {
  const internals = internalsOf(context.document);
  if (internals === undefined) {
    return invalid('document internals are unavailable');
  }
  const category = internals.objects.deref(context.resources.get(SHADING));
  if (category?.kind !== 'dictionary') {
    return [];
  }
  const plans: Array<DirectShadingPlan> = [];
  for (const [name, value] of category.entries.entries()) {
    if (value.kind !== 'dictionary') {
      continue;
    }
    const shading = planShading({ ...context, intent: usage.direct.get(useKey(referenceKey(page), name)) }, undefined, value);
    if (shading !== undefined) {
      plans.push({ page, resources: context.resources, name, shading });
    }
  }
  return plans;
};

const carrierShadingPlans = (
  context: ShadingContext,
  page: { index: number; reference: PdfReference },
  state: { seen: CarrierSeen; usage: ShadingIntents },
): Array<CarrierShadingPlan> => {
  const internals = internalsOf(context.document);
  if (internals === undefined) {
    return invalid('document internals are unavailable');
  }
  const plans: Array<CarrierShadingPlan> = [];
  for (const carrier of resourceCarriers(internals, { ...page, resources: context.resources }, state.seen)) {
    const shadings = internals.objects.deref(carrier.resources.get(SHADING));
    if (shadings?.kind !== 'dictionary') {
      continue;
    }
    for (const [name, entry] of shadings.entries.entries()) {
      if (entry.kind !== 'dictionary') {
        continue;
      }
      const shading = planShading({ ...context, resources: carrier.resources, intent: state.usage.direct.get(useKey(carrier.key, name)) }, undefined, entry);
      if (shading !== undefined) {
        plans.push({ carrier, resources: carrier.resources, name, shading });
      }
    }
  }
  return plans;
};

const convertedDictionary = ({ document, functions }: ShadingWriter, plan: ShadingPlan): PdfDictionaryEntries => {
  const functionReference = functions.get(plan.sampled) ?? writeCmykFunction(document, plan.sampled);
  functions.set(plan.sampled, functionReference);
  const dictionary = new PdfDictionaryEntries(plan.shading.entries.entries());
  dictionary.set(COLOR_SPACE, pdfName('DeviceCMYK'));
  dictionary.set(FUNCTION, functionReference);
  if (plan.background !== undefined) {
    dictionary.set(BACKGROUND, plan.background);
  }
  return dictionary;
};

const applyDirectPages = (writer: ShadingWriter, plans: ReadonlyArray<DirectShadingPlan>): Array<PdfReference> => {
  const { document } = writer;
  const internals = internalsOf(document);
  if (internals === undefined) {
    return invalid('document internals are unavailable');
  }
  const grouped = new Map<number, Array<DirectShadingPlan>>();
  for (const plan of plans) {
    const list = grouped.get(plan.page.objectNumber) ?? [];
    list.push(plan);
    grouped.set(plan.page.objectNumber, list);
  }
  const discarded: Array<PdfReference> = [];
  for (const group of grouped.values()) {
    const [first] = group;
    if (first === undefined) {
      continue;
    }
    const page = document.get(first.page);
    if (page.kind !== 'dictionary') {
      return invalid('page is not a dictionary');
    }
    const category = internals.objects.deref(first.resources.get(SHADING));
    if (category?.kind !== 'dictionary') {
      return invalid('Shading resources are missing');
    }
    const mapped = new PdfDictionaryEntries(category.entries.entries());
    for (const plan of group) {
      mapped.set(plan.name, { kind: 'dictionary', entries: convertedDictionary(writer, plan.shading) });
      discarded.push(...plan.shading.discarded);
    }
    const resources = new PdfDictionaryEntries(first.resources.entries());
    const oldShadings = resources.get(SHADING);
    if (oldShadings?.kind === 'reference') {
      discarded.push(oldShadings);
    }
    resources.set(SHADING, pdfDictionary(mapped));
    const oldResources = page.entries.get(RESOURCES);
    if (oldResources?.kind === 'reference') {
      discarded.push(oldResources);
    }
    page.entries.set(RESOURCES, pdfDictionary(resources));
    document.set(first.page, page);
  }
  return discarded;
};

const applyDirectCarriers = (writer: ShadingWriter, plans: ReadonlyArray<CarrierShadingPlan>, seen: CarrierSeen): Array<PdfReference> => {
  const { document } = writer;
  const internals = internalsOf(document);
  if (internals === undefined) {
    return invalid('document internals are unavailable');
  }
  const grouped = new Map<string, Array<CarrierShadingPlan>>();
  for (const plan of plans) {
    const list = grouped.get(plan.carrier.key) ?? [];
    list.push(plan);
    grouped.set(plan.carrier.key, list);
  }
  const discarded: Array<PdfReference> = [];
  const replacement = new CarrierReplacement(document, seen);
  for (const group of grouped.values()) {
    const [first] = group;
    if (first === undefined) {
      continue;
    }
    const category = internals.objects.deref(first.resources.get(SHADING));
    if (category?.kind !== 'dictionary') {
      return invalid('carrier Shading resources are missing');
    }
    const mapped = new PdfDictionaryEntries(category.entries.entries());
    for (const plan of group) {
      mapped.set(plan.name, { kind: 'dictionary', entries: convertedDictionary(writer, plan.shading) });
      discarded.push(...plan.shading.discarded);
    }
    const resources = new PdfDictionaryEntries(first.resources.entries());
    const oldShadings = resources.get(SHADING);
    if (oldShadings?.kind === 'reference') {
      discarded.push(oldShadings);
    }
    resources.set(SHADING, pdfDictionary(mapped));
    replacement.replace(first.carrier, resources);
  }
  for (const reference of replacement.finish()) {
    discarded.push(reference);
  }
  return discarded;
};

/**
 * Converts function, axial and radial shading functions while preserving geometry and stops. ISO 32000-1:2008, 8.7.4.5.2–4 and Tables 79–81 define their domains, coordinates and functions.
 * A direct shading is converted in page resources and in the own resources of every form, tiling pattern, Type 3 font and appearance stream a page reaches, but not in a soft-mask group or what only it reaches.
 * With the `document` intent, a shading is sampled with the rendering intent in force where content paints it with sh, and a shading pattern with the intent its ExtGState selects or else the one the content in whose resources it is defined starts with (11.6.7), as `scanShadingIntents` finds them, so a glyph takes the intent of the text that shows it, a form the intent of the content that paints it, and a tiling pattern the intent of the content in whose resources it is defined; one shading painted with different intents throws ValidationError `color-space`.
 * Repeated work of that scan past `budget`, `maxCarrierScanSteps` steps when no budget is given, throws ResourceLimitError.
 * `inherited` names the forms to which the form pass gave Resources made from those of the content that paints them, so that a pattern defined in that content still starts in the state of its owner.
 */
export const convertShadings = (
  document: LoadedDocument,
  options: RewriteColorOptions,
  budget?: WorkBudget,
  inherited?: ReadonlySet<string>,
): ShadingConversionReport => {
  checkConversionRefusals(document, options.outputProfile);
  const internals = internalsOf(document);
  if (internals === undefined) {
    return invalid('document internals are unavailable');
  }
  const usage: ShadingIntents =
    options.intent === undefined || options.intent === 'document'
      ? scanShadingIntents(document, options, budget ?? carrierScanBudget(options.maxCarrierScanSteps), inherited)
      : { indirect: new Map(), direct: new Map(), patterns: new Map() };
  const plans = new Map<number, ShadingPlan>();
  const patternPlans = new Map<number, PatternShadingPlan>();
  const direct: Array<DirectShadingPlan> = [];
  const carrierDirect: Array<CarrierShadingPlan> = [];
  const seenCarriers = carrierSeen();
  const shared = { document, options, functions: new Map<string, ConvertedCmykFunction>() };
  for (let page = 0; page < document.pageCount; page++) {
    const entry = internals.pages[page];
    if (entry === undefined) {
      return invalid('page entry is missing');
    }
    const effective = document.page(page).resources();
    // Plans are appended one at a time, because a page can hold more of them than one call takes arguments.
    for (const plan of directPagePlans({ ...shared, resources: effective }, entry.reference, usage)) {
      direct.push(plan);
    }
    for (const plan of carrierShadingPlans({ ...shared, resources: effective }, { index: page, reference: entry.reference }, { seen: seenCarriers, usage })) {
      carrierDirect.push(plan);
    }
    const resources: PdfDirectObject = { kind: 'dictionary', entries: effective };
    const unreadable = walkResources(internals, entry, {
      resources,
      visit: visit => {
        scanResources({ ...shared, resources: visit.resources }, plans, usage);
        directPatternPlans({ ...shared, resources: visit.resources }, patternPlans, usage);
      },
    });
    if (unreadable.length > 0) {
      throw new ValidationError('shading resources cannot be read', 'unreadable-resource');
    }
  }
  const discarded: Array<PdfReference> = [];
  const writer: ShadingWriter = { document, functions: new Map() };
  for (const plan of plans.values()) {
    if (plan.reference === undefined) {
      return invalid('indirect shading reference is missing');
    }
    document.set(plan.reference, { kind: 'dictionary', entries: convertedDictionary(writer, plan) });
    discarded.push(...plan.discarded);
  }
  for (const plan of patternPlans.values()) {
    const pattern = document.get(plan.pattern);
    if (pattern.kind !== 'dictionary') {
      return invalid('shading pattern is missing');
    }
    const dictionary = new PdfDictionaryEntries(pattern.entries.entries());
    dictionary.set(SHADING, pdfDictionary(convertedDictionary(writer, plan.shading)));
    document.set(plan.pattern, pdfDictionary(dictionary));
    discarded.push(...plan.shading.discarded);
  }
  for (const reference of [...applyDirectPages(writer, direct), ...applyDirectCarriers(writer, carrierDirect, seenCarriers)]) {
    discarded.push(reference);
  }
  if (plans.size > 0 || patternPlans.size > 0 || direct.length > 0 || carrierDirect.length > 0) {
    deleteDiscarded(document, internals, discarded);
    internals.objects.requireFullRewrite('color-conversion');
  }
  const all = [
    ...plans.values(),
    ...[...patternPlans.values()].map(item => item.shading),
    ...direct.map(item => item.shading),
    ...carrierDirect.map(item => item.shading),
  ];
  const approximations = all.flatMap(plan => {
    const functions = plan.sampled.kind === 'sampled' ? [plan.sampled] : plan.sampled.functions;
    return functions.filter(item => item.maxDeltaE2000 > 0.5).map(item => ({ maxDeltaE2000: item.maxDeltaE2000 }));
  });
  return { shadings: all.length, approximations };
};
