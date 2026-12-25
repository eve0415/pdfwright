import type { PaintContext } from '../../content/interpreter.ts';
import type { DocumentInternals } from '../../document/documentInternals.ts';
import type { PdfDictionaryEntries, PdfObject, PdfReference } from '../../object/pdfObject.ts';

import { dictionaryOf, latin1 } from '../../object/objectValues.ts';
import { pdfName } from '../../object/pdfObject.ts';

/** The key a warning about an indirect object uses as its subject, and how a detail names its object: `12 0 R`. */
export const referenceSubject = (reference: PdfReference): string => `${String(reference.objectNumber)} ${String(reference.generation)} R`;

/** A resource category whose names a warning detail gives. */
export type ResourceCategory = 'XObject' | 'Shading' | 'Pattern' | 'Font';

const CATEGORIES: Readonly<Record<ResourceCategory, Uint8Array>> = {
  XObject: pdfName('XObject').bytes,
  Shading: pdfName('Shading').bytes,
  Pattern: pdfName('Pattern').bytes,
  Font: pdfName('Font').bytes,
};

// The names of one category dictionary, by the reference each names and by the direct object each names; the first name of an object named twice.
interface Names {
  readonly byReference: ReadonlyMap<string, string>;
  readonly byObject: ReadonlyMap<PdfObject, string>;
}

// Built once for each category dictionary as parsed: an edit stores new objects and changes none in place, so the names of a dictionary kept here stay true.
const indexes = new WeakMap<PdfDictionaryEntries, Names>();

const namesOf = (entries: PdfDictionaryEntries): Names => {
  let names = indexes.get(entries);
  if (names === undefined) {
    const byReference = new Map<string, string>();
    const byObject = new Map<PdfObject, string>();
    for (const [key, value] of entries.entries()) {
      const name = latin1(key);
      if (value.kind === 'reference') {
        const subject = referenceSubject(value);
        if (!byReference.has(subject)) {
          byReference.set(subject, name);
        }
      } else if (!byObject.has(value)) {
        byObject.set(value, name);
      }
    }
    names = { byReference, byObject };
    indexes.set(entries, names);
  }
  return names;
};

const read = (document: DocumentInternals, value: PdfObject | undefined): PdfObject | undefined =>
  value?.kind === 'reference' ? document.objects.deref(value) : value;

/** The name under which `resources` lists `object`, an indirect object's reference or a direct object, in `category`, or undefined when it lists it under none. */
export const resourceName = (
  document: DocumentInternals,
  resources: PdfDictionaryEntries | undefined,
  category: ResourceCategory,
  object: PdfReference | PdfObject,
): string | undefined => {
  const entries = dictionaryOf(read(document, resources?.get(CATEGORIES[category])));
  if (entries === undefined) {
    return undefined;
  }
  const names = namesOf(entries);
  return object.kind === 'reference' ? names.byReference.get(referenceSubject(object)) : names.byObject.get(object);
};

/** An indirect object as a detail names it: its resource name in `category` of `resources` and its reference, `/Im1 (12 0 R)`, or the reference alone when no name lists it. */
export const namedReference = (
  document: DocumentInternals,
  resources: PdfDictionaryEntries | undefined,
  category: ResourceCategory,
  reference: PdfReference,
): string => {
  const name = resourceName(document, resources, category, reference);
  return name === undefined ? referenceSubject(reference) : `/${name} (${referenceSubject(reference)})`;
};

/** The content stream that holds a paint: a key that tells it apart from the page's other streams, and a phrase that names it in a detail. */
export interface HoldingStream {
  readonly key: string;
  readonly description: string;
}

const INDIRECT_FONT = /^(\d+)\.(\d+)$/u;
const DIRECT_FONT = /:([0-9a-f]+)$/u;

// A Type 3 font as a detail names it: an indirect font by its name in the Font resources of the stream that showed its text and its reference, a direct one by the name its key holds, else by its key.
const fontName = (document: DocumentInternals, resources: PdfDictionaryEntries | undefined, key: string): string => {
  const [, objectNumber, generation] = INDIRECT_FONT.exec(key) ?? [];
  if (objectNumber !== undefined && generation !== undefined) {
    return namedReference(document, resources, 'Font', { kind: 'reference', objectNumber: Number(objectNumber), generation: Number(generation) });
  }
  const hex = DIRECT_FONT.exec(key)?.[1];
  if (hex === undefined || hex.length % 2 !== 0) {
    return key;
  }
  return `/${latin1(Uint8Array.from({ length: hex.length / 2 }, (_, index) => Number.parseInt(hex.slice(index * 2, index * 2 + 2), 16)))}`;
};

/**
 * The innermost content stream of a paint's context: the page's content, a form XObject, a tiling pattern's cell, the glyph procedures of a Type 3 font (all of a font's procedures are one subject), an annotation's appearance or a soft mask's group.
 * A form, pattern or font is named from the resources of the stream that invoked it, the last but one of `resourceChain`, which an annotation's appearance starts with the page's resources.
 */
export const holdingStream = (
  document: DocumentInternals,
  context: PaintContext,
  resourceChain: ReadonlyArray<PdfDictionaryEntries | undefined>,
): HoldingStream => {
  const source = context.sources.at(-1);
  const parent = resourceChain.at(-2);
  switch (source?.kind) {
    case undefined:
    case 'page':
      return { key: 'page', description: "the page's content" };
    case 'form':
      return source.reference === undefined
        ? { key: 'form', description: 'a form with no object number' }
        : { key: `form:${referenceSubject(source.reference)}`, description: `form ${namedReference(document, parent, 'XObject', source.reference)}` };
    case 'tiling-pattern':
      return source.reference === undefined
        ? { key: 'tiling-pattern', description: 'a tiling pattern with no object number' }
        : {
            key: `tiling-pattern:${referenceSubject(source.reference)}`,
            description: `tiling pattern ${namedReference(document, parent, 'Pattern', source.reference)}`,
          };
    case 'type3-glyph':
      return { key: `type3:${source.font}`, description: `the glyph procedures of font ${fontName(document, parent, source.font)}` };
    case 'annotation':
      return { key: `annotation:${String(source.index)}`, description: `the appearance of annotation ${String(source.index)}` };
    case 'soft-mask':
      return source.group === undefined
        ? { key: 'soft-mask', description: 'a soft mask group with no object number' }
        : { key: `soft-mask:${referenceSubject(source.group)}`, description: `the soft mask group ${referenceSubject(source.group)}` };
  }
};
