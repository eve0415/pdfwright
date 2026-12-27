import type { RenderWarning } from '@pdfwright/core/render';

import { loadDocument } from '@pdfwright/core';
import { encodePng, renderPage } from '@pdfwright/core/render';

export interface PagePreview {
  readonly png: Uint8Array;
  readonly warnings: ReadonlyArray<RenderWarning>;
}

export const previewPage = (input: Uint8Array, pageIndex: number): PagePreview => {
  const page = renderPage(loadDocument(input), pageIndex, { size: { kind: 'resolution', pixelsPerInch: 144 } });
  return { png: encodePng(page), warnings: page.warnings };
};
