import type { Found } from '../document/loadedPage.ts';

import { referenceKey } from '../object/objectValues.ts';

/** Text that pages share when their Resources entry, as `inherited` in `document/loadedPage.ts` finds it, is one dictionary: an indirect object that they name or inherit, or one that a page tree node holds directly (ISO 32000-1:2008, 7.7.3.4); undefined for a page's own direct dictionary, which no other page has. */
export const sharedResourcesKey = (found: Found | undefined): string | undefined => {
  if (found?.value.kind === 'reference') {
    return `object ${referenceKey(found.value)}`;
  }
  return found?.from === undefined ? undefined : `node ${referenceKey(found.from)}`;
};
