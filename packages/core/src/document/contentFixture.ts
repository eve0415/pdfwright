// Test support: the hooks a page's draw gives the content builder, for content built outside a page.

import type { BlendingSpace, ContentHooks } from './contentBuilder.ts';
import type { DocumentHandles } from './documentHandles.ts';

import { pdfReference } from '../object/pdfObject.ts';

import { createDocumentHandles } from './documentHandles.ts';
import { createContentHooks, createResourceRecord } from './resourceRecord.ts';

/** The handles of a document of its own, whose separations and images content may name. Its colour spaces and shadings all have object 1, so that only their names can be told apart. */
export const contentHandles = (): DocumentHandles => createDocumentHandles({ fractionDigits: 5, asciiOnlyColorants: false, object: () => pdfReference(1, 0) });

/** The hooks of one content stream of the document `handles` belongs to, with resources of its own. */
export const contentHooks = ({
  handles = contentHandles(),
  blendingSpace = 'DeviceCMYK',
}: { handles?: DocumentHandles; blendingSpace?: BlendingSpace } = {}): ContentHooks =>
  createContentHooks(createResourceRecord(), handles.records, { blendingSpace });
