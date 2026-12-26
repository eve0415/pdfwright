import type { Dereferencer } from '../object/objectValues.ts';
import type { PdfDirectObject, PdfObject } from '../object/pdfObject.ts';

import { referenceKey } from '../object/objectValues.ts';
import { chargeItems } from '../operation/itemWork.ts';

/**
 * What a value names at the end of its references: an object whose value is itself a reference is followed to what that names. A chain that returns to itself names nothing and reads as `loop`.
 * Each reference past the first is charged, since an object is parsed once but any number of values can lead through one chain (CWE-770).
 */
export const followReferences = (objects: Dereferencer['objects'], value: PdfDirectObject | undefined, loop?: PdfObject): PdfObject | undefined => {
  let resolved = objects.deref(value);
  if (value?.kind !== 'reference' || resolved?.kind !== 'reference') {
    return resolved;
  }
  const followed = new Set([referenceKey(value)]);
  while (resolved?.kind === 'reference') {
    const key = referenceKey(resolved);
    if (followed.has(key)) {
      return loop;
    }
    chargeItems(1);
    followed.add(key);
    resolved = objects.deref(resolved);
  }
  return resolved;
};
