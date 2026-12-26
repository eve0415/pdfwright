import type { PdfDocument, PdfForm } from '@pdfwright/core';

import { loadDocument, placePage } from '@pdfwright/core';
import { listOptionalContent } from '@pdfwright/core/inspect';

// Places the first page of `input` into `target` with only the layers named `name` drawn, as artwork with no layers of its own, leaving out the content outside any layer.
export const placeLayer = (target: PdfDocument, input: Uint8Array, name: string): PdfForm => {
  const source = loadDocument(input);
  const on = listOptionalContent(source, { pages: [] })
    .groups.filter(group => group.name?.text === name)
    .map(group => group.reference);
  return placePage(target, source, 0, { optionalContent: { on }, unlayered: 'drop' });
};
