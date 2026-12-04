import type { SavedPdf } from '@pdfwright/core';

import { createDocument, embedFont, mm, parseOpenTypeFont, rect } from '@pdfwright/core';

export const writeVerticalLine = (fontBytes: Uint8Array, line: string): SavedPdf => {
  const document = createDocument();
  const font = embedFont(document, parseOpenTypeFont(fontBytes), { writingMode: 'vertical', language: 'JAN' });
  document.addPage({ mediaBox: rect(mm(0), mm(0), mm(100), mm(148)) }).draw(content => {
    content.text(text => {
      text.font(font, 14);
      text.matrix(1, 0, 0, 1, mm(90), mm(138));
      text.show(line);
    });
  });
  return document.save();
};
