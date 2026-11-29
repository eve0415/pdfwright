import type { DocumentInternals } from '../document/documentInternals.ts';
import type { LoadedDocument } from '../document/loadDocument.ts';
import type { PdfStream } from '../font/fontValues.ts';
import type { PdfDirectObject, PdfReference } from '../object/pdfObject.ts';
import type { InlineNameIndex, NamedInlineImage } from './inlineResources.ts';
import type { PaintPlan, PlannedCarrier, ScopeOwner } from './paintScan.ts';
import type { OverprintNames, RewriteColorOptions } from './rewriteContent.ts';
import type { SpaceCache } from './sourceSpace.ts';

import { createColorTransform } from '../color/createColorTransform.ts';
import { internalsOf } from '../document/documentInternals.ts';
import { ResourceLimitError } from '../error/resourceLimitError.ts';
import { ValidationError } from '../error/validationError.ts';
import { deflateZlib } from '../flate/deflate.ts';
import { decodedData } from '../font/fontValues.ts';
import { PdfDictionaryEntries } from '../object/pdfDictionaryEntries.ts';
import { pdfArray, pdfDictionary, pdfInteger, pdfName, pdfReal } from '../object/pdfObject.ts';

import { deleteDiscarded } from './discardedObjects.ts';
import { addInlineXObjects, inlineNameIndex } from './inlineResources.ts';
import { addOverprintStates, chooseOverprintNames } from './overprintResources.ts';
import { scanPaint } from './paintScan.ts';
import { checkConversionRefusals } from './preflight.ts';
import { referenceKey } from './resourceCarriers.ts';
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
  readonly resources: PdfDictionaryEntries;
  readonly names: OverprintNames;
  readonly overprintAdjustments: number;
  readonly inlineImages: ReadonlyArray<NamedInlineImage>;
  readonly kind: 'appearance' | 'pattern' | 'glyph';
}

interface AnnotationPlan {
  readonly reference: PdfReference;
  readonly dictionary: PdfDictionaryEntries;
  readonly discarded: ReadonlyArray<PdfReference>;
}

interface Scan {
  readonly document: LoadedDocument;
  readonly internals: DocumentInternals;
  readonly options: RewriteColorOptions;
  readonly streams: Array<StreamPlan>;
  readonly annotations: Array<AnnotationPlan>;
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

const numberOf = (value: PdfDirectObject): number => {
  if (value.kind === 'integer') {
    return value.value;
  }
  if (value.kind === 'real' && typeof value.value === 'number') {
    return value.value;
  }
  throw new ValidationError('annotation colour component is not numeric', 'color-space');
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

/** The resource dictionary that `owner` holds as earlier passes left it, or undefined when the plan cannot name it again. */
const currentResources = (scan: Scan, owner: ScopeOwner): PdfDictionaryEntries | undefined => {
  if (owner.kind === 'page') {
    return scan.document.page(owner.index).resources();
  }
  if (owner.kind === 'none') {
    return undefined;
  }
  const resources = scan.internals.objects.deref(dictionaryOf(scan.document.get(owner.reference))?.get(RESOURCES));
  return resources?.kind === 'dictionary' ? resources.entries : undefined;
};

/** Plans a pattern or appearance with the start state the paint plan gives it, from its content and Resources as earlier passes left them: the form pass renames its Do operators and can give it Resources of its own, and the Indexed and spot passes replace its Resources or those of the page or carrier it takes its names from. */
const planCurrent = (scan: Scan, carrier: PlannedCarrier, cache: SpaceCache): void => {
  const stream = scan.document.get(carrier.reference);
  if (stream.kind !== 'stream') {
    throw new ValidationError(`${carrier.kind} is not a stream`, 'color-space');
  }
  const value = stream.dictionary.get(RESOURCES);
  const own = scan.internals.objects.deref(value);
  const resources = own?.kind === 'dictionary' ? own.entries : (currentResources(scan, carrier.owner) ?? carrier.resources);
  // Carriers that share a resource dictionary search its categories for free names once.
  const named = own?.kind === 'dictionary' ? value : undefined;
  const bytes = decodedData(scan.internals, stream);
  if (typeof bytes === 'string') {
    throw new ValidationError(`${carrier.kind} content cannot be read: ${bytes}`, 'color-operator');
  }
  const names = remembered(scan.overprintNames, categoryKey(named, resources, EXT_G_STATE), () => chooseOverprintNames(scan.document, resources));
  const images = (): InlineNameIndex =>
    remembered(scan.imageNames, categoryKey(named, resources, XOBJECT), () => {
      const category = scan.internals.objects.deref(resources.get(XOBJECT));
      return inlineNameIndex(category?.kind === 'dictionary' ? category.entries : undefined);
    });
  const rewritten = rewriteContentColors(scan.document, bytes, {
    resources,
    options: scan.options,
    initialState: carrier.start,
    overprintNames: names,
    inlineNames: start => images().free(start),
    cache,
  });
  if (rewritten.bytes.length > scan.internals.maxDecodedBytes) {
    throw new ResourceLimitError(`converted ${carrier.kind} exceeds maxDecodedBytes`);
  }
  if (rewritten.operators === 0 && rewritten.overprintAdjustments === 0) {
    return;
  }
  scan.streams.push({
    reference: carrier.reference,
    stream,
    data: deflateZlib(rewritten.bytes),
    resources,
    names,
    overprintAdjustments: rewritten.overprintAdjustments,
    inlineImages: rewritten.newInlineImages,
    kind: carrier.kind,
  });
};

/** Plans a glyph from the conversion the paint plan made: no pass renames a glyph's content, and the Indexed and spot passes leave the operands its conversion reads as they are. */
const planGlyph = (scan: Scan, carrier: PlannedCarrier): void => {
  const { output } = carrier;
  if (!output.changed) {
    return;
  }
  if (output.bytes.length > scan.internals.maxDecodedBytes) {
    throw new ResourceLimitError('converted glyph exceeds maxDecodedBytes');
  }
  scan.streams.push({
    reference: carrier.reference,
    stream: carrier.stream,
    data: deflateZlib(output.bytes),
    resources: carrier.resources,
    names: output.overprintNames,
    overprintAdjustments: 0,
    inlineImages: [],
    kind: 'glyph',
  });
};

const annotationColor = (scan: Scan, value: PdfDirectObject | undefined): PdfDirectObject | undefined => {
  // ISO 32000-1:2008, Table 164: three annotation colour components mean DeviceRGB; four mean DeviceCMYK.
  if (value?.kind !== 'array' || value.items.length !== 3) {
    return undefined;
  }
  const rgb = value.items.map(item => numberOf(item));
  if (rgb.every(component => component === 0) && scan.options.pureBlack !== 'convert') {
    return pdfArray([pdfInteger(0), pdfInteger(0), pdfInteger(0), pdfInteger(1)]);
  }
  const intent = scan.options.intent === undefined || scan.options.intent === 'document' ? 'relativeColorimetric' : scan.options.intent;
  const transform = createColorTransform({ kind: 'icc', profile: scan.options.sourceRgbProfile }, scan.options.outputProfile, {
    intent,
    blackPointCompensation: scan.options.blackPointCompensation !== false,
    lut8LabEncoding: scan.options.lut8LabEncoding ?? 'icc',
  });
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

const planAnnotations = (scan: Scan, page: PdfReference): void => {
  const owner = scan.internals.objects.deref(page);
  const pageDictionary = dictionaryOf(owner);
  const annotations = scan.internals.objects.deref(pageDictionary?.get(ANNOTS));
  if (annotations?.kind !== 'array') {
    return;
  }
  for (const entry of annotations.items) {
    if (entry.kind !== 'reference') {
      continue;
    }
    const annotation = scan.internals.objects.deref(entry);
    if (annotation?.kind !== 'dictionary') {
      continue;
    }
    const dictionary = new PdfDictionaryEntries(annotation.entries.entries());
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
    if (changed) {
      scan.annotations.push({ reference: entry, dictionary, discarded });
    }
  }
};

const apply = (scan: Scan): OtherCarrierReport => {
  const discarded: Array<PdfReference> = [];
  for (const plan of scan.streams) {
    const dictionary = new PdfDictionaryEntries(plan.stream.dictionary.entries());
    dictionary.set(FILTER, pdfName('FlateDecode'));
    dictionary.delete(DECODE_PARMS);
    if (plan.overprintAdjustments > 0 || plan.inlineImages.length > 0) {
      const resources = new PdfDictionaryEntries(plan.resources.entries());
      if (plan.overprintAdjustments > 0) {
        addOverprintStates(scan.document, resources, plan.names);
      }
      addInlineXObjects(scan.document, resources, plan.inlineImages);
      const oldResources = dictionary.get(RESOURCES);
      if (oldResources?.kind === 'reference') {
        discarded.push(oldResources);
      }
      dictionary.set(RESOURCES, pdfDictionary(resources));
    }
    scan.document.set(plan.reference, { kind: 'stream', dictionary, data: plan.data });
  }
  for (const plan of scan.annotations) {
    scan.document.set(plan.reference, pdfDictionary(plan.dictionary));
    discarded.push(...plan.discarded);
  }
  if (scan.streams.length > 0 || scan.annotations.length > 0) {
    deleteDiscarded(scan.document, scan.internals, discarded);
    scan.internals.objects.requireFullRewrite('color-conversion');
  }
  const kinds = scan.streams.map(plan => plan.kind);
  return {
    annotations: scan.annotations.length,
    appearances: kinds.filter(kind => kind === 'appearance').length,
    patterns: kinds.filter(kind => kind === 'pattern').length,
    glyphs: kinds.filter(kind => kind === 'glyph').length,
  };
};

/**
 * Converts colours in annotation arrays, and in the appearance streams, coloured tiling patterns and d0 Type 3 glyphs that `scanPaint` plans, each in the graphics state it starts in where content paints it, or in the default state when nothing paints it.
 * Plans every conversion before writing anything, and throws the plan's refusals: UnsupportedFeatureError when painted content converts one carrier in more than one way, or would give a carrier without Resources of its own Resources that do not serve every resource dictionary that paints it, and ValidationError `overprint-mode-change` or `color-operator` when a converted glyph would need an overprint state or an image XObject.
 * A carrier without Resources of its own is converted with the resources of the page or carrier it takes its names from as the earlier passes left them.
 */
export const convertOtherCarriers = (document: LoadedDocument, options: RewriteColorOptions, plan?: PaintPlan): OtherCarrierReport => {
  checkConversionRefusals(document, options.outputProfile);
  const internals = internalsOf(document);
  if (internals === undefined) {
    throw new ValidationError('document internals are unavailable');
  }
  const painted = plan ?? scanPaint(document, options);
  const scan: Scan = { document, internals, options, streams: [], annotations: [], overprintNames: new Map(), imageNames: new Map() };
  for (const carrier of painted.carriers) {
    if (carrier.kind === 'glyph') {
      planGlyph(scan, carrier);
    } else {
      planCurrent(scan, carrier, painted.cache);
    }
  }
  for (let page = 0; page < document.pageCount; page++) {
    const entry = internals.pages[page];
    if (entry === undefined) {
      throw new ValidationError('page entry is missing', 'color-space');
    }
    planAnnotations(scan, entry.reference);
  }
  return apply(scan);
};
