import type { Deref } from '../filter/filterPlan.ts';
import type { PdfDirectObject } from '../object/pdfObject.ts';

import { knownFilterName } from '../object/filterName.ts';
import { presentValue } from '../object/objectValues.ts';
import { chargeItems } from '../operation/itemWork.ts';

/** A filter that encodes an image as colour data of its own, which the passes keep, transcode or refuse rather than convert row by row (ISO 32000-1:2008, 7.4.8 and 7.4.9). */
export type CompressedFilter = 'DCTDecode' | 'JPXDecode';

/** The compressed filter among the names of an image's filters, abbreviations expanded, or undefined when there is none. */
export const compressedFilter = (names: ReadonlyArray<string | undefined>): CompressedFilter | undefined => {
  if (names.includes('JPXDecode')) {
    return 'JPXDecode';
  }
  return names.includes('DCTDecode') ? 'DCTDecode' : undefined;
};

/** What the Filter entry of an image says of how its samples are encoded. */
export interface ImageEncoding {
  readonly compressed: CompressedFilter | undefined;
  /** The number of filters the entry gives. */
  readonly filters: number;
  /** Whether an item of the entry is not a name, which a decode refuses. */
  readonly malformed: boolean;
}

/**
 * Reads the Filter entry of an image XObject or an inline image, the entry and each item of its array through `deref`, with an abbreviation expanded.
 * The passes ask this of images they leave as they are too, so a chain longer than a decode takes is given like any other, and only decoding the image refuses it.
 * Any number of images can name one array (CWE-770), so each item is charged as an item read again is, and nothing is kept of a name that names no filter.
 */
export const imageEncoding = (filter: PdfDirectObject | undefined, deref: Deref): ImageEncoding => {
  const value = presentValue(deref(filter));
  if (value?.kind === 'array') {
    chargeItems(value.items.length);
  }
  const items = value?.kind === 'array' ? value.items : value === undefined ? [] : [filter];
  const names = new Set<string>();
  let malformed = false;
  for (const item of items) {
    const name = deref(item);
    if (name?.kind !== 'name') {
      malformed = true;
      continue;
    }
    const known = knownFilterName(name.bytes);
    if (known !== undefined) {
      names.add(known);
    }
  }
  return { compressed: compressedFilter([...names]), filters: items.length, malformed };
};
