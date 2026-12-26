import type { SavedPdf, ShapedGlyph, ShapingDirection } from '@pdfwright/core';

import { createDocument, embedFont, glyphClustersFromShaping, parseOpenTypeFont, pt, rect } from '@pdfwright/core';

export type GlyphRecord =
  | { g: number; cl: number; ax: number; ay: number; dx: number; dy: number }
  | { codepoint: number; cluster: number; xAdvance?: number; yAdvance?: number; xOffset?: number; yOffset?: number };

export const drawPositionedRun = (
  fontBytes: Uint8Array,
  source: string,
  range: { start: number; end: number },
  direction: ShapingDirection,
  records: ReadonlyArray<GlyphRecord>,
): SavedPdf => {
  const glyphs = records.map((record): ShapedGlyph => {
    if ('g' in record) {
      const { g, cl, ax, ay, dx, dy } = record;
      return { glyphId: g, cluster: cl, xAdvance: ax, yAdvance: ay, xOffset: dx, yOffset: dy };
    }
    const { codepoint, cluster, xAdvance, yAdvance, xOffset, yOffset } = record;
    if (xAdvance === undefined || yAdvance === undefined || xOffset === undefined || yOffset === undefined) {
      throw new Error('Expected advances and offsets for every positioned glyph');
    }
    return { glyphId: codepoint, cluster, xAdvance, yAdvance, xOffset, yOffset };
  });

  const document = createDocument();
  const face = parseOpenTypeFont(fontBytes);
  const font = embedFont(document, face);
  const clusters = glyphClustersFromShaping(source, glyphs, face, direction, { range });
  document.addPage({ mediaBox: rect(pt(0), pt(0), pt(612), pt(792)) }).draw(content => {
    content.text(text => {
      text.drawGlyphs(font, clusters, { size: 12, matrix: [1, 0, 0, 1, 36, 72] });
    });
  });
  return document.save();
};
