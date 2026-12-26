import type { LoadedDocument } from '../document/loadDocument.ts';
import type { EffectiveBoxes } from '../document/loadedPage.ts';
import type { PdfDocument } from '../document/pdfDocument.ts';
import type { CopiedPage, CopyPageOptions } from '../place/copyPage.ts';

import { effectiveBoxes } from '../document/loadedPage.ts';
import { structureBytesBudget } from '../error/workBudget.ts';
import { preparePageCopy } from '../place/copyPage.ts';

/** Copies the objects a page reaches as `placePage` does, but makes no form of them: gives what was copied and the page's effective boxes, under a structure budget no test reaches. */
export const copyPage = (
  target: PdfDocument | LoadedDocument,
  source: LoadedDocument,
  pageIndex: number,
  options: CopyPageOptions = {},
): CopiedPage & { readonly boxes: EffectiveBoxes } =>
  preparePageCopy({
    target,
    source,
    pageIndex,
    options,
    readBoxes: effectiveBoxes,
    prepare: ({ copy, boxes }) => ({ ...copy, boxes }),
    uncopied: structureBytesBudget(Number.MAX_SAFE_INTEGER),
  });
