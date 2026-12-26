import type { DocumentInternals } from '../document/documentInternals.ts';
import type { LoadedDocument } from '../document/loadDocument.ts';
import type { PdfStream } from '../object/objectValues.ts';
import type { PdfDirectObject, PdfReference } from '../object/pdfObject.ts';
import type { InlineNameIndex } from './inlineResources.ts';
import type { PaintPlan, PlannedCarrier } from './paintScan.ts';
import type { ResourceCopy } from './resourceCopies.ts';
import type { OverprintNames, RewriteColorOptions } from './rewriteContent.ts';

import { internalsOf } from '../document/documentInternals.ts';
import { ResourceLimitError } from '../error/resourceLimitError.ts';
import { ValidationError } from '../error/validationError.ts';
import { decodedBytes } from '../filter/readStream.ts';
import { deflateStreamBytes } from '../flate/deflateStreamBytes.ts';
import { numbersOf } from '../object/objectValues.ts';
import { PdfDictionaryEntries } from '../object/pdfDictionaryEntries.ts';
import { pdfArray, pdfDictionary, pdfInteger, pdfName, pdfReal } from '../object/pdfObject.ts';
import { memoryStreamBytes } from '../object/streamBytes.ts';

import { conversionTransform } from './conversionTransforms.ts';
import { deleteDiscarded } from './discardedObjects.ts';
import { inlineNameIndex } from './inlineResources.ts';
import { chooseOverprintNames } from './overprintResources.ts';
import { scanPaint } from './paintScan.ts';
import { referenceKey } from './resourceCarriers.ts';
import { ResourceCopies } from './resourceCopies.ts';
import { rewriteContentColors } from './rewriteContent.ts';

export interface OtherCarrierReport {
  readonly annotations: number;
  readonly appearances: number;
  readonly patterns: number;
  readonly glyphs: number;
}

interface StreamPlan {
  readonly reference: PdfReference;
  readonly stream: PdfStream;
  readonly data: Uint8Array;
  /** The Resources it is given, when its conversion adds overprint states or image XObjects. */
  readonly copy: ResourceCopy | undefined;
  readonly kind: 'appearance' | 'pattern' | 'glyph';
}

interface AnnotationPlan {
  readonly reference: PdfReference;
  readonly dictionary: PdfDictionaryEntries;
  readonly discarded: ReadonlyArray<PdfReference>;
}

/** An Annots array that holds converted annotations directly. */
interface AnnotationArrayPlan {
  /** The array when it is an object, or else the page that holds it. */
  readonly holder: { readonly kind: 'array' | 'page'; readonly reference: PdfReference };
  readonly annotations: PdfDirectObject;
  /** How many of its annotations are converted ones. */
  readonly converted: number;
}

interface Scan {
  readonly document: LoadedDocument;
  readonly internals: DocumentInternals;
  readonly options: RewriteColorOptions;
  readonly streams: Array<StreamPlan>;
  readonly annotations: Array<AnnotationPlan>;
  readonly arrays: Array<AnnotationArrayPlan>;
  /** The objects that directly held annotations no longer name. */
  readonly discarded: Array<PdfReference>;
  /** The free overprint state names and the generated image names of each category that carriers share, by `categoryKey`. */
  readonly overprintNames: Map<string, OverprintNames>;
  readonly imageNames: Map<string, InlineNameIndex>;
}

const RESOURCES = pdfName('Resources').bytes;
const EXT_G_STATE = pdfName('ExtGState').bytes;
const XOBJECT = pdfName('XObject').bytes;
const FILTER = pdfName('Filter').bytes;
const DECODE_PARMS = pdfName('DecodeParms').bytes;
const ANNOTS = pdfName('Annots').bytes;
const MK = pdfName('MK').bytes;

const dictionaryOf = (value: PdfDirectObject | PdfStream | undefined): PdfDictionaryEntries | undefined => {
  if (value?.kind === 'dictionary') {
    return value.entries;
  }
  return value?.kind === 'stream' ? value.dictionary : undefined;
};

/** The identity of category `key` of `resources`, which `value` names, when carriers can share it: an indirect category, or a direct one in an indirect resource dictionary. */
const categoryKey = (value: PdfDirectObject | undefined, resources: PdfDictionaryEntries, key: Uint8Array): string | undefined => {
  const category = resources.get(key);
  if (category?.kind === 'reference') {
    return referenceKey(category);
  }
  return value?.kind === 'reference' ? `${referenceKey(value)} ${new TextDecoder('latin1').decode(key)}` : undefined;
};

const remembered = <T>(memo: Map<string, T>, key: string | undefined, find: () => T): T => {
  const known = key === undefined ? undefined : memo.get(key);
  if (known !== undefined) {
    return known;
  }
  const found = find();
  if (key !== undefined) {
    memo.set(key, found);
  }
  return found;
};

/** Plans a glyph, or a pattern or appearance without Resources of its own, from the conversion the paint plan made: no pass renames its content, and the Indexed and spot passes leave the operands its conversion reads as they are. */
const planOutput = (scan: Scan, carrier: PlannedCarrier, stream: PdfStream = carrier.stream): void => {
  const { output } = carrier;
  if (!output.changed) {
    return;
  }
  if (output.overprintAdjustments > 0 || output.newInlineImages.length > 0) {
    throw new ValidationError(
      `a ${carrier.kind} without Resources whose conversion adds resources needs the form pass of the same plan to give it Resources first`,
    );
  }
  if (output.bytes.byteLength > scan.internals.maxDecodedBytes) {
    throw new ResourceLimitError('max-decoded-bytes', `converted ${carrier.kind} exceeds maxDecodedBytes`);
  }
  scan.streams.push({
    reference: carrier.reference,
    stream,
    data: deflateStreamBytes(output.bytes),
    copy: undefined,
    kind: carrier.kind,
  });
};

/**
 * Plans a pattern or appearance with the start state the paint plan gives it, from its content and Resources as earlier passes left them: the form pass renames its Do operators and gives it Resources of its own when it renames them or when its conversion adds overprint states or image XObjects, and the Indexed and spot passes replace its Resources.
 * A carrier that still has no Resources of its own takes the conversion the plan made, because no earlier pass changes its content or what its operators convert to; when the plan was made for this pass alone, the resources it was made in are still those its names resolve in.
 */
const planCurrent = (scan: Scan, carrier: PlannedCarrier, place: { plan: PaintPlan; current: boolean }): void => {
  const stream = scan.document.get(carrier.reference);
  if (stream.kind !== 'stream') {
    throw new ValidationError(`${carrier.kind} is not a stream`, 'color-space');
  }
  const value = stream.dictionary.get(RESOURCES);
  const own = scan.internals.objects.deref(value);
  if (own?.kind !== 'dictionary' && !place.current) {
    planOutput(scan, carrier, stream);
    return;
  }
  const resources = own?.kind === 'dictionary' ? own.entries : carrier.resources;
  // Carriers that share a resource dictionary search its categories for free names once.
  const named = own?.kind === 'dictionary' ? value : undefined;
  const bytes = decodedBytes(scan.internals, stream);
  if (typeof bytes === 'string') {
    throw new ValidationError(`${carrier.kind} content cannot be read: ${bytes}`, 'color-operator');
  }
  const names = remembered(scan.overprintNames, categoryKey(named, resources, EXT_G_STATE), () => chooseOverprintNames(scan.document, resources));
  const imageNames = (): InlineNameIndex =>
    remembered(scan.imageNames, categoryKey(named, resources, XOBJECT), () => {
      const category = scan.internals.objects.deref(resources.get(XOBJECT));
      return inlineNameIndex(category?.kind === 'dictionary' ? category.entries : undefined);
    });
  const rewritten = rewriteContentColors(scan.document, memoryStreamBytes(bytes), {
    resources,
    options: scan.options,
    initialState: carrier.start,
    overprintNames: names,
    inlineNames: start => imageNames().free(start),
    patternSpace: place.plan.patternSpace,
    cache: place.plan.cache,
  });
  if (rewritten.bytes.byteLength > scan.internals.maxDecodedBytes) {
    throw new ResourceLimitError('max-decoded-bytes', `converted ${carrier.kind} exceeds maxDecodedBytes`);
  }
  if (rewritten.operators === 0 && rewritten.overprintAdjustments === 0) {
    return;
  }
  const overprint = rewritten.overprintAdjustments > 0 ? names : undefined;
  const images = rewritten.newInlineImages;
  scan.streams.push({
    reference: carrier.reference,
    stream,
    data: deflateStreamBytes(rewritten.bytes),
    copy:
      overprint === undefined && images.length === 0
        ? undefined
        : { resources, identity: named?.kind === 'reference' ? referenceKey(named) : undefined, forms: [], overprint, images },
    kind: carrier.kind,
  });
};

const annotationColor = (scan: Scan, value: PdfDirectObject | undefined): PdfDirectObject | undefined => {
  // ISO 32000-1:2008, Table 164: three annotation colour components mean DeviceRGB; four mean DeviceCMYK.
  const color = scan.internals.objects.deref(value);
  if (color?.kind !== 'array' || color.items.length !== 3) {
    return undefined;
  }
  const rgb = numbersOf(scan.internals, color);
  if (rgb === undefined) {
    throw new ValidationError('annotation colour component is not numeric', 'color-space');
  }
  if (rgb.every(component => component === 0) && scan.options.pureBlack !== 'convert') {
    return pdfArray([pdfInteger(0), pdfInteger(0), pdfInteger(0), pdfInteger(1)]);
  }
  const intent = scan.options.intent === undefined || scan.options.intent === 'document' ? 'relativeColorimetric' : scan.options.intent;
  const transform = conversionTransform(scan.options, { kind: 'icc', profile: scan.options.sourceRgbProfile }, intent);
  const result = new Float64Array(4);
  transform.convert(Float64Array.from(rgb), result);
  return pdfArray([...result].map(component => pdfReal(component)));
};

const replaceColor = (scan: Scan, dictionary: PdfDictionaryEntries, key: Uint8Array): boolean => {
  const converted = annotationColor(scan, dictionary.get(key));
  if (converted === undefined) {
    return false;
  }
  dictionary.set(key, converted);
  return true;
};

/** The dictionary of an annotation with its colours converted, and the object that it no longer names, or undefined for one that conversion leaves as it is. */
const convertedAnnotation = (scan: Scan, entries: PdfDictionaryEntries): Omit<AnnotationPlan, 'reference'> | undefined => {
  const dictionary = new PdfDictionaryEntries(entries.entries());
  let changed = replaceColor(scan, dictionary, pdfName('C').bytes);
  changed = replaceColor(scan, dictionary, pdfName('IC').bytes) || changed;
  const oldMk = dictionary.get(MK);
  const mk = scan.internals.objects.deref(oldMk);
  const discarded: Array<PdfReference> = [];
  if (mk?.kind === 'dictionary') {
    const mapped = new PdfDictionaryEntries(mk.entries.entries());
    const background = replaceColor(scan, mapped, pdfName('BG').bytes);
    const border = replaceColor(scan, mapped, pdfName('BC').bytes);
    if (background || border) {
      if (oldMk?.kind === 'reference') {
        discarded.push(oldMk);
      }
      dictionary.set(MK, pdfDictionary(mapped));
      changed = true;
    }
  }
  return changed ? { dictionary, discarded } : undefined;
};

/** Plans the annotations of `page`, each once however many pages or items name it; `seen` holds the pages, Annots arrays and annotations planned, by `referenceKey`. */
const planAnnotations = (scan: Scan, page: PdfReference, seen: Set<string>): void => {
  const first = (reference: PdfReference): boolean => {
    const key = referenceKey(reference);
    const known = seen.has(key);
    seen.add(key);
    return !known;
  };
  const list = first(page) ? dictionaryOf(scan.internals.objects.deref(page))?.get(ANNOTS) : undefined;
  const annotations = list?.kind === 'reference' && !first(list) ? undefined : scan.internals.objects.deref(list);
  if (annotations?.kind !== 'array') {
    return;
  }
  // ISO 32000-1:2008, 7.3.10: an annotation can be a direct item of the array, which then holds the converted one.
  const direct = new Map<number, PdfDirectObject>();
  for (const [index, entry] of annotations.items.entries()) {
    if (entry.kind === 'reference' && !first(entry)) {
      continue;
    }
    const annotation = scan.internals.objects.deref(entry);
    const converted = annotation?.kind === 'dictionary' ? convertedAnnotation(scan, annotation.entries) : undefined;
    if (converted === undefined) {
      continue;
    }
    if (entry.kind === 'reference') {
      scan.annotations.push({ reference: entry, ...converted });
    } else {
      direct.set(index, pdfDictionary(converted.dictionary));
      scan.discarded.push(...converted.discarded);
    }
  }
  if (direct.size > 0) {
    scan.arrays.push({
      holder: list?.kind === 'reference' ? { kind: 'array', reference: list } : { kind: 'page', reference: page },
      annotations: pdfArray(annotations.items.map((item, index) => direct.get(index) ?? item)),
      converted: direct.size,
    });
  }
};

const apply = (scan: Scan): OtherCarrierReport => {
  const { discarded } = scan;
  const copies = new ResourceCopies(scan.document, scan.internals);
  for (const { copy } of scan.streams) {
    if (copy !== undefined) {
      copies.plan(copy);
    }
  }
  for (const plan of scan.streams) {
    const dictionary = new PdfDictionaryEntries(plan.stream.dictionary.entries());
    dictionary.set(FILTER, pdfName('FlateDecode'));
    dictionary.delete(DECODE_PARMS);
    if (plan.copy !== undefined) {
      const oldResources = dictionary.get(RESOURCES);
      if (oldResources?.kind === 'reference') {
        discarded.push(oldResources);
      }
      dictionary.set(RESOURCES, copies.write(plan.copy));
    }
    scan.document.set(plan.reference, { kind: 'stream', dictionary, data: plan.data });
  }
  for (const plan of scan.annotations) {
    scan.document.set(plan.reference, pdfDictionary(plan.dictionary));
    discarded.push(...plan.discarded);
  }
  for (const { holder, annotations } of scan.arrays) {
    if (holder.kind === 'array') {
      scan.document.set(holder.reference, annotations);
    } else {
      const page = new PdfDictionaryEntries(dictionaryOf(scan.internals.objects.deref(holder.reference))?.entries());
      page.set(ANNOTS, annotations);
      scan.document.set(holder.reference, pdfDictionary(page));
    }
  }
  if (scan.streams.length > 0 || scan.annotations.length > 0 || scan.arrays.length > 0) {
    deleteDiscarded(scan.document, scan.internals, discarded);
    scan.internals.objects.requireFullRewrite('color-conversion');
  }
  const kinds = scan.streams.map(plan => plan.kind);
  return {
    annotations: scan.annotations.length + scan.arrays.reduce((sum, { converted }) => sum + converted, 0),
    appearances: kinds.filter(kind => kind === 'appearance').length,
    patterns: kinds.filter(kind => kind === 'pattern').length,
    glyphs: kinds.filter(kind => kind === 'glyph').length,
  };
};

/**
 * Converts colours in the C, IC, BG and BC arrays of annotations, whose DA strings stay as they are, and in the appearance streams, coloured tiling patterns and d0 Type 3 glyphs that `scanPaint` plans, each in the graphics state it starts in where content paints it, or in the default state when nothing paints it.
 * Plans every conversion before writing anything, and throws the plan's refusals: UnsupportedFeatureError with reason `shared-carrier` when painted content converts one carrier in more than one way, or would give a carrier without Resources of its own Resources that do not serve every resource dictionary that paints it, and ValidationError `overprint-mode-change` or `color-operator` when a converted glyph that text shows would need an overprint state or an image XObject; a glyph that nothing shows and whose conversion would need one is left as it is.
 * A carrier without Resources of its own after the form pass is written as the plan converted it; one whose conversion adds overprint states or image XObjects throws ValidationError unless the plan was made by this call, because the form pass of the same plan gives such a carrier Resources of its own.
 */
export const convertOtherCarriers = (document: LoadedDocument, options: RewriteColorOptions, plan?: PaintPlan): OtherCarrierReport => {
  const internals = internalsOf(document);
  if (internals === undefined) {
    throw new ValidationError('document internals are unavailable');
  }
  const painted = plan ?? scanPaint(document, options);
  const scan: Scan = {
    document,
    internals,
    options,
    streams: [],
    annotations: [],
    arrays: [],
    discarded: [],
    overprintNames: new Map(),
    imageNames: new Map(),
  };
  for (const carrier of painted.carriers) {
    if (carrier.kind === 'glyph') {
      planOutput(scan, carrier);
    } else {
      planCurrent(scan, carrier, { plan: painted, current: plan === undefined });
    }
  }
  const annotated = new Set<string>();
  for (const entry of internals.pages) {
    planAnnotations(scan, entry.reference, annotated);
  }
  return apply(scan);
};
