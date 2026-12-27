import type { LoadedDocument } from '../document/loadDocument.ts';
import type { PdfDirectObject } from '../object/pdfObject.ts';
import type { RevisedObjects } from '../operation/itemWork.ts';
import type { ConvertedInlineImage } from './convertInlineImage.ts';
import type { RewriteColorOptions } from './rewriteContent.ts';

import { requireInternals } from '../document/documentInternals.ts';
import { ValidationError } from '../error/validationError.ts';
import { latin1 } from '../object/objectValues.ts';
import { PdfDictionaryEntries } from '../object/pdfDictionaryEntries.ts';
import { pdfDictionary, pdfInteger, pdfName } from '../object/pdfObject.ts';
import { memoryStreamBytes } from '../object/streamBytes.ts';
import { chargeItems, operationMemo } from '../operation/itemWork.ts';

import { noteAmbiguousJpeg } from './conversionTransforms.ts';
import { iccBasedRgb } from './profileObjects.ts';

export interface NamedInlineImage extends ConvertedInlineImage {
  readonly name: string;
}

const XOBJECT = pdfName('XObject').bytes;

/** The index `n` of a name that is `PWIM` followed by `String(n)`, which moving an inline image to an image XObject can generate, or undefined. */
const generatedIndex = (name: string): number | undefined => {
  const digits = name.startsWith('PWIM') ? name.slice('PWIM'.length) : '';
  const index = /^(?:0|[1-9]\d*)$/u.test(digits) ? Number(digits) : Number.NaN;
  return Number.isSafeInteger(index) ? index : undefined;
};

/** The generated image names an XObject category holds, as ascending indexes, the entries the search examined, and the first index from a start on that it does not hold. */
export interface InlineNameIndex {
  readonly held: ReadonlyArray<number>;
  readonly steps: number;
  readonly free: (start: number) => number;
}

/** The generated image names of XObject category `category`, read once, so that each name an inline image takes is found with a binary search. */
export const inlineNameIndex = (category: PdfDictionaryEntries | undefined): InlineNameIndex => {
  const found: Array<number> = [];
  let steps = 0;
  for (const [key] of category?.entries() ?? []) {
    steps++;
    const index = generatedIndex(latin1(key));
    if (index !== undefined) {
      found.push(index);
    }
  }
  const held = found.toSorted((left, right) => left - right);
  // For each held index, the first index past the run of consecutive held indexes it starts.
  const after: Array<number> = [];
  for (let index = held.length - 1; index >= 0; index--) {
    const value = held[index] ?? 0;
    after[index] = held[index + 1] === value + 1 ? (after[index + 1] ?? value + 1) : value + 1;
  }
  return {
    held,
    steps,
    free: start => {
      let low = 0;
      for (let high = held.length; low < high;) {
        const middle = (low + high) >> 1;
        if ((held[middle] ?? 0) < start) {
          low = middle + 1;
        } else {
          high = middle;
        }
      }
      return held[low] === start ? (after[low] ?? start) : start;
    },
  };
};

// The held indexes, and the first free index past each, at 8 bytes a number.
const keptNames = operationMemo<InlineNameIndex>(({ held }) => held.length * 16);

/** The index of the generated image names of `category`, an XObject category read through `objects`, made and charged once in an operation for all the contents whose resources name the category. */
export const inlineNamesOf = (objects: RevisedObjects, category: PdfDictionaryEntries | undefined): InlineNameIndex =>
  category === undefined
    ? inlineNameIndex(undefined)
    : keptNames(category, objects, () => {
        chargeItems(category.size);
        return inlineNameIndex(category);
      });

/** The dictionary of the image XObject that an inline image moves to, with `colorSpace` as its ColorSpace unless it keeps its own. */
export const movedImageEntries = (image: ConvertedInlineImage, colorSpace: PdfDirectObject): PdfDictionaryEntries =>
  new PdfDictionaryEntries([
    [pdfName('Type').bytes, pdfName('XObject')],
    [pdfName('Subtype').bytes, pdfName('Image')],
    [pdfName('Width').bytes, pdfInteger(image.width)],
    [pdfName('Height').bytes, pdfInteger(image.height)],
    [pdfName('BitsPerComponent').bytes, pdfInteger(image.bits)],
    [pdfName('ColorSpace').bytes, image.keptSpace ?? colorSpace],
    [pdfName('Filter').bytes, image.keptFilter ?? pdfName('FlateDecode')],
    ...(image.carried ?? []).map(([key, value]) => [pdfName(key).bytes, value] as const),
  ]);

/** Adds each image that inline images of a content moved to as an image XObject of `resources`, noting those of a JPEG whose colour transform was assumed in the conversion `options` scope. */
export const addInlineXObjects = (
  document: LoadedDocument,
  resources: PdfDictionaryEntries,
  images: ReadonlyArray<NamedInlineImage>,
  options: RewriteColorOptions,
): void => {
  if (images.length === 0) {
    return;
  }
  const internals = requireInternals(document);
  const category = internals.objects.deref(resources.get(XOBJECT));
  const mapped = category?.kind === 'dictionary' ? new PdfDictionaryEntries(category.entries.entries()) : new PdfDictionaryEntries();
  for (const image of images) {
    const name = pdfName(image.name).bytes;
    if (mapped.has(name)) {
      throw new ValidationError('inline image resource name is already in use', 'color-space');
    }
    const dictionary = movedImageEntries(
      image,
      image.keptProfile === undefined
        ? pdfName('DeviceCMYK')
        : iccBasedRgb(document, internals, { profile: image.keptProfile, sourceRgbProfile: options.sourceRgbProfile }),
    );
    const reference =
      image.produce === undefined
        ? document.object({ kind: 'stream', dictionary, data: memoryStreamBytes(image.data) })
        : internals.objects.addProduced(dictionary, image.produce);
    if (image.ambiguousTransform === true) {
      noteAmbiguousJpeg(options, reference);
    }
    mapped.set(name, reference);
  }
  resources.set(XOBJECT, pdfDictionary(mapped));
};
