import type { WorkMeter } from '../error/workBudget.ts';
import type { PdfDictionaryEntries } from './pdfDictionaryEntries.ts';
import type { PdfDirectObject, PdfObject } from './pdfObject.ts';

import { parsedDictionaryEntries } from './pdfDictionaryEntries.ts';
import { copyStreamBytes } from './streamBytes.ts';

/** Copies a dictionary and all of its direct values. */
export const cloneDictionary = (entries: PdfDictionaryEntries): PdfDictionaryEntries =>
  parsedDictionaryEntries([...entries.entries()].map(([key, item]) => [key, cloneDirect(item)] as const));

/** A copy of a direct object that shares nothing with it. */
export const cloneDirect = (value: PdfDirectObject): PdfDirectObject => {
  if (value.kind === 'array') {
    return { kind: 'array', items: value.items.map(item => cloneDirect(item)) };
  }
  if (value.kind === 'dictionary') {
    return { kind: 'dictionary', entries: cloneDictionary(value.entries) };
  }
  if (value.kind === 'name' || value.kind === 'string' || value.kind === 'invalid') {
    return { ...value, bytes: Uint8Array.from(value.bytes) };
  }
  if (value.kind === 'real' && typeof value.value !== 'number') {
    const { numerator, denominator } = value.value;
    return { kind: 'real', value: { numerator, denominator } };
  }
  return { ...value };
};

/** Like cloneDirect; a stream's dictionary is copied and its data, often a view of the input file, is shared. */
export const cloneObject = (value: PdfObject): PdfObject => {
  if (value.kind !== 'stream') {
    return cloneDirect(value);
  }
  return {
    kind: 'stream',
    dictionary: cloneDictionary(value.dictionary),
    data: value.data,
  };
};

/** Like cloneObject, with a stream's data copied as well, for handing a value to a caller who may change it. */
export const copyObject = (value: PdfObject, meter: Pick<WorkMeter, 'charge'>): PdfObject => {
  const copy = cloneObject(value);
  return copy.kind === 'stream' ? { ...copy, data: copyStreamBytes(copy.data, meter) } : copy;
};
