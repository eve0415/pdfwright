import type { DocumentInternals } from '../document/documentInternals.ts';
import type { LoadedDocument } from '../document/loadDocument.ts';
import type { PdfStream } from '../object/objectValues.ts';
import type { PdfDirectObject, PdfReference } from '../object/pdfObject.ts';
import type { PaintPlan, PlannedCarrier } from './paintScan.ts';
import type { RewriteColorOptions } from './rewriteContent.ts';

import { requireInternals } from '../document/documentInternals.ts';
import { ResourceLimitError } from '../error/resourceLimitError.ts';
import { ValidationError } from '../error/validationError.ts';
import { deflateStreamBytes } from '../flate/deflateStreamBytes.ts';
import { setFlateEncoded } from '../object/flateEncoded.ts';
import { dictionaryOf, numbersOf } from '../object/objectValues.ts';
import { PdfDictionaryEntries } from '../object/pdfDictionaryEntries.ts';
import { pdfArray, pdfDictionary, pdfInteger, pdfName, pdfReal } from '../object/pdfObject.ts';

import { conversionTransform } from './conversionTransforms.ts';
import { convertForms } from './convertForms.ts';
import { deleteDiscarded } from './discardedObjects.ts';
import { scanPaint } from './paintScan.ts';
import { referenceKey } from './resourceCarriers.ts';

export interface OtherCarrierReport {
  readonly annotations: number;
  readonly appearances: number;
  readonly patterns: number;
  readonly glyphs: number;
}

interface GlyphPlan {
  readonly reference: PdfReference;
  readonly stream: PdfStream;
  readonly data: Uint8Array;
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
  readonly glyphs: Array<GlyphPlan>;
  readonly annotations: Array<AnnotationPlan>;
  readonly arrays: Array<AnnotationArrayPlan>;
  /** The objects that directly held annotations no longer name. */
  readonly discarded: Array<PdfReference>;
}

const ANNOTS = pdfName('Annots').bytes;
const MK = pdfName('MK').bytes;

/** Plans a glyph from the conversion the paint plan made: no pass renames its content, and the Indexed and spot passes leave the operands its conversion reads as they are. */
const planGlyph = (scan: Scan, { reference, stream, output }: PlannedCarrier): void => {
  if (output.bytes.byteLength > scan.internals.maxDecodedBytes) {
    throw new ResourceLimitError('max-decoded-bytes', 'converted glyph exceeds maxDecodedBytes');
  }
  scan.glyphs.push({ reference, stream, data: deflateStreamBytes(output.bytes) });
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

const apply = (scan: Scan): number => {
  const { discarded } = scan;
  for (const plan of scan.glyphs) {
    const dictionary = new PdfDictionaryEntries(plan.stream.dictionary.entries());
    setFlateEncoded(dictionary);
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
  if (scan.glyphs.length > 0 || scan.annotations.length > 0 || scan.arrays.length > 0) {
    deleteDiscarded(scan.document, scan.internals, discarded);
    scan.internals.objects.requireFullRewrite('color-conversion');
  }
  return scan.annotations.length + scan.arrays.reduce((sum, { converted }) => sum + converted, 0);
};

/**
 * Converts colours in the C, IC, BG and BC arrays of annotations, whose DA strings stay as they are, and in the d0 Type 3 glyphs that `scanPaint` plans, each in the graphics state it starts in where text shows it, or in the default state when nothing shows it, and counts them with the appearance streams and coloured tiling patterns that the form pass of `plan` converted.
 * Without `plan` it makes one, whose refusals `scanPaint` gives, and runs the form pass of it first.
 */
export const convertOtherCarriers = (document: LoadedDocument, options: RewriteColorOptions, plan?: PaintPlan): OtherCarrierReport => {
  const internals = requireInternals(document);
  const painted = plan ?? scanPaint(document, options);
  const scan: Scan = { document, internals, options, glyphs: [], annotations: [], arrays: [], discarded: [] };
  const converted = painted.carriers.filter(({ output }) => output.changed);
  const counted = (kind: PlannedCarrier['kind']): number => converted.filter(carrier => carrier.kind === kind).length;
  for (const carrier of converted) {
    if (carrier.kind === 'glyph') {
      planGlyph(scan, carrier);
    } else if (plan !== undefined && !plan.written.has(carrier)) {
      throw new ValidationError(`a ${carrier.kind} needs the form pass of the same plan to write its conversion first`);
    }
  }
  const annotated = new Set<string>();
  for (const entry of internals.pages) {
    planAnnotations(scan, entry.reference, annotated);
  }
  if (plan === undefined) {
    convertForms(document, options, painted);
  }
  const annotations = apply(scan);
  return { annotations, appearances: counted('appearance'), patterns: counted('pattern'), glyphs: counted('glyph') };
};
