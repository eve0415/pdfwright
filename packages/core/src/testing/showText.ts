import type { ContentBuilder } from '../document/contentBuilder.ts';
import type { PdfFont } from '../document/fontRecord.ts';

import { textAccessOf } from '../document/contentBuilder.ts';

/** Shows a string with an embedded font at a position, in one text object: BT, Tf, Tm, Tj with the string's two-byte codes as a hexadecimal string, ET (ISO 32000-1:2008, 9.4). */
export const showText = (content: ContentBuilder, font: PdfFont, size: number, position: readonly [number, number], text: string): void => {
  const access = textAccessOf(content);
  if (access === undefined) {
    throw new Error('the content builder has no text access');
  }
  const name = access.font(font);
  const codes = [...access.encode(font, text)].map(byte => byte.toString(16).toUpperCase().padStart(2, '0')).join('');
  access.write(`BT\n/${name} ${String(size)} Tf\n1 0 0 1 ${String(position[0])} ${String(position[1])} Tm\n<${codes}> Tj\nET\n`);
};
