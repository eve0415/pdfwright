import type { ContentBuilder } from '../document/contentBuilder.ts';
import type { PdfFont } from '../document/fontRecord.ts';

import { textAccessOf } from '../document/contentBuilder.ts';

/** Shows a string with an embedded font at a position, as the content builder's text access writes it. */
export const showText = (content: ContentBuilder, font: PdfFont, size: number, position: readonly [number, number], text: string): void => {
  const show = textAccessOf(content);
  if (show === undefined) {
    throw new Error('the content builder has no text access');
  }
  show(font, size, position, text);
};
