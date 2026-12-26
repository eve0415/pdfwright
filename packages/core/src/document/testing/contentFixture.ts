// Test support: the hooks a page's draw gives the content builder, for content built outside a page.

import type { BlendingSpace, ContentHooks } from '../contentBuilder.ts';
import type { DocumentHandles } from '../documentHandles.ts';

import { pdfReference } from '../../object/pdfObject.ts';
import { createDocumentHandles } from '../documentHandles.ts';
import { createContentHooks, createResourceRecord } from '../resourceRecord.ts';

/** The handles of a document of its own, whose colour spaces, shadings, separations, images and groups content may name. Each object it adds has a number of its own, as in a document. */
export const contentHandles = (): DocumentHandles => {
  let objects = 0;
  return createDocumentHandles({
    fractionDigits: 5,
    asciiOnlyColorants: false,
    object: () => {
      objects += 1;
      return pdfReference(objects, 0);
    },
  });
};

/** The hooks of one content stream of the document `handles` belongs to, with resources of its own. */
export const contentHooks = ({
  handles = contentHandles(),
  blendingSpace = 'DeviceCMYK',
}: { handles?: DocumentHandles; blendingSpace?: BlendingSpace } = {}): ContentHooks =>
  createContentHooks(createResourceRecord(), handles.records, { blendingSpace });
