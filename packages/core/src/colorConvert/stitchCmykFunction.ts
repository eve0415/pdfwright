import type { DocumentInternals } from '../document/documentInternals.ts';
import type { LoadedDocument } from '../document/loadDocument.ts';
import type { PdfObject, PdfReference } from '../object/pdfObject.ts';
import type { StitchedRange } from './functionSource.ts';
import type { SampledCmykFunction } from './sampleCmykFunction.ts';

import { requireInternals } from '../document/documentInternals.ts';
import { ValidationError } from '../error/validationError.ts';
import { dictionaryOf } from '../object/objectValues.ts';
import { PdfDictionaryEntries } from '../object/pdfDictionaryEntries.ts';
import { pdfArray, pdfDictionary, pdfInteger, pdfName } from '../object/pdfObject.ts';

import { stitchedRange } from './functionSource.ts';
import { functionText } from './functionText.ts';

export interface StitchedCmykFunction {
  readonly kind: 'stitched';
  readonly dictionary: PdfDictionaryEntries;
  readonly functions: ReadonlyArray<SampledCmykFunction>;
}

export type ConvertedCmykFunction = SampledCmykFunction | StitchedCmykFunction;

/** The converted subfunctions of stitching functions, by what sampling one depends on besides the function, and then by the text of the function, so that one that any number of Functions entries name costs its sampling once. */
export type StitchedChildren = Map<string, Map<string, SampledCmykFunction>>;

/** The sampled functions that `converted` is made of, each once. */
export const sampledFunctions = (converted: ConvertedCmykFunction): ReadonlyArray<SampledCmykFunction> =>
  converted.kind === 'sampled' ? [converted] : [...new Set(converted.functions)];

/** Whether a function is a stitching function, whose FunctionType, 3, may be indirect as any dictionary value may (ISO 32000-1:2008, 7.3.10 and 7.10.4). */
export const isStitchingFunction = (internals: DocumentInternals | undefined, source: PdfObject): boolean => {
  const type = internals?.objects.deref(dictionaryOf(source)?.get(pdfName('FunctionType').bytes));
  return type?.kind === 'integer' && type.value === 3;
};

/** Keeps Domain, Bounds and Encode while replacing each Type 3 child with a sampled CMYK function, which `compose` gives, with the Range of `source` for the colours in `known.channels` components that a child gives, once for each child that the map of `known.children` under `known.key` and that Range does not hold. */
export const stitchCmykFunction = (
  document: LoadedDocument,
  source: PdfObject,
  known: { readonly children: StitchedChildren; readonly key: string; readonly channels: number },
  compose: (child: PdfObject, range: StitchedRange | undefined) => SampledCmykFunction,
): StitchedCmykFunction => {
  if (source.kind !== 'dictionary') {
    throw new ValidationError('stitching function is not a dictionary', 'color-space');
  }
  const internals = requireInternals(document);
  const children = internals.objects.deref(source.entries.get(pdfName('Functions').bytes));
  if (children?.kind !== 'array' || children.items.length === 0) {
    throw new ValidationError('stitching function has no subfunctions', 'color-space');
  }
  const range = stitchedRange(internals, source.entries, known.channels);
  const key = range === undefined ? known.key : `${known.key}|${range.key}`;
  const sampled = known.children.get(key) ?? new Map<string, SampledCmykFunction>();
  known.children.set(key, sampled);
  const functions: Array<SampledCmykFunction> = [];
  for (const item of children.items) {
    const child = internals.objects.deref(item);
    if (child === undefined || child.kind === 'null') {
      throw new ValidationError('stitching subfunction is missing', 'color-space');
    }
    const text = functionText(item);
    const converted = sampled.get(text) ?? compose(child, range);
    sampled.set(text, converted);
    functions.push(converted);
  }
  const dictionary = new PdfDictionaryEntries(source.entries.entries());
  // ISO 32000-1:2008, 7.10.4 Table 41: the wrapper's Bounds and Encode still select its subfunctions.
  dictionary.set(pdfName('Range').bytes, pdfArray([0, 1, 0, 1, 0, 1, 0, 1].map(value => pdfInteger(value))));
  return { kind: 'stitched', dictionary, functions };
};

/** The object of `converted`, which is written once with each of its subfunctions, as `written` holds the objects written so far. */
export const writeCmykFunction = (
  document: LoadedDocument,
  converted: ConvertedCmykFunction,
  written: Map<ConvertedCmykFunction, PdfReference>,
): PdfReference => {
  const known = written.get(converted);
  if (known !== undefined) {
    return known;
  }
  let reference: PdfReference;
  if (converted.kind === 'sampled') {
    reference = document.object({ kind: 'stream', dictionary: converted.dictionary, data: converted.data });
  } else {
    const entries = new PdfDictionaryEntries(converted.dictionary.entries());
    entries.set(pdfName('Functions').bytes, pdfArray(converted.functions.map(item => writeCmykFunction(document, item, written))));
    reference = document.object(pdfDictionary(entries));
  }
  written.set(converted, reference);
  return reference;
};
