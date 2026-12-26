import type { GlyphCluster, TextBuilder } from '@pdfwright/core';

import { InvalidArgumentError, ValidationError, cmyk, createDocument, embedFont, glyphClustersFromShaping, loadDocument, pt, rect } from '@pdfwright/core';
import { extractText } from '@pdfwright/core/inspect';
import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { buildPdf } from '../testing/pdfBuilder.ts';

import { glyphFont, hebrewFont, ligaturePair, positioned } from './testing/glyphRunFixture.ts';

const pageBox = { mediaBox: rect(pt(0), pt(0), pt(200), pt(200)) };
const sources = (bytes: Uint8Array): string => {
  const page = extractText(loadDocument(bytes), 0);
  return page.glyphs
    .map(glyph =>
      glyph.actualText === undefined ? glyph.text : page.actualText[glyph.actualText]?.glyphs[0] === glyph.index ? page.actualText[glyph.actualText]?.text : '',
    )
    .join('');
};

describe('drawGlyphs', () => {
  it('extracts the source once when positioned runs share a paragraph', () => {
    const source = 'ab אבג';
    const document = createDocument();
    const font = embedFont(document, glyphFont);
    const forward = [0, 1, 2].map((cluster, index) => ({ cluster, ...positioned(index + 1, 500) }));
    const backward = [5, 4, 3].map((cluster, index) => ({ cluster, ...positioned(index + 3, 500) }));
    document.addPage(pageBox).draw(content => {
      content.text(text => {
        text.drawGlyphs(font, glyphClustersFromShaping(source, forward, glyphFont, 'ltr', { range: { start: 0, end: 3 } }), {
          size: 20,
          matrix: [1, 0, 0, 1, 10, 60],
        });
        text.drawGlyphs(font, glyphClustersFromShaping(source, backward, glyphFont, 'rtl', { range: { start: 3, end: 6 } }), {
          size: 20,
          matrix: [1, 0, 0, 1, 70, 60],
        });
      });
    });
    expect(sources(document.save().toBytes())).toBe(source);
  });

  it('draws a ligature and a kerned pair through the public entry and leaves show at the final pen', () => {
    const document = createDocument();
    const font = embedFont(document, glyphFont);
    document.addPage(pageBox).draw(content => {
      content.text(text => {
        text.drawGlyphs(font, ligaturePair, { size: 20, matrix: [1, 0, 0, 1, 10, 60] });
        text.show('A');
      });
    });
    const bytes = document.save().toBytes();
    const page = extractText(loadDocument(bytes), 0);
    expect(page.glyphs.map(g => [g.gid, g.text, g.origin])).toStrictEqual([
      [3, 'fi', [10, 60]],
      [4, 'A', [23, 60]],
      [5, 'V', [35.2, 60]],
      [4, 'A', [48.8, 60]],
    ]);
    expect(sources(bytes)).toBe('fiAVA');
    expect(page.actualText).toStrictEqual([]);
  });

  it('uses one ActualText span for a reordered cluster and no repeated Unicode mapping', () => {
    const document = createDocument();
    const font = embedFont(document, glyphFont);
    document.addPage(pageBox).draw(content => {
      content.text(text => {
        text.drawGlyphs(font, [{ text: 'fi', glyphs: [positioned(2, 300), positioned(1, 480)] }], { size: 20, matrix: [1, 0, 0, 1, 10, 30] });
      });
    });
    const bytes = document.save().toBytes();
    const page = extractText(loadDocument(bytes), 0);
    expect(page.glyphs.map(g => [g.gid, g.toUnicode, g.actualText, g.origin])).toStrictEqual([
      [2, null, 0, [10, 30]],
      [1, null, 0, [16, 30]],
    ]);
    expect(page.actualText).toStrictEqual([{ text: 'fi', language: undefined, glyphs: [0, 1] }]);
    expect(sources(bytes)).toBe('fi');
  });

  it('places a logical right-to-left run in font units using the rounded starting matrix', () => {
    const document = createDocument({ fractionDigits: 2 });
    const font = embedFont(document, hebrewFont);
    document.addPage(pageBox).draw(content => {
      content.text(text => {
        text.drawGlyphs(
          font,
          [
            { text: 'א', glyphs: [positioned(1, -768, 0, -768)] },
            { text: 'ב', glyphs: [positioned(2, -512, 0, -512)] },
          ],
          { size: 16, matrix: [1.004, 0, 0, 1, 100.004, 60.004] },
        );
      });
    });
    const bytes = document.save().toBytes();
    expect(extractText(loadDocument(bytes), 0).glyphs.map(g => [g.gid, g.origin])).toStrictEqual([
      [1, [94, 60]],
      [2, [90, 60]],
    ]);
    expect(sources(bytes)).toBe('אב');
  });

  it('applies both advances and offsets under a rotated matrix and makes move relative to the final pen', () => {
    const document = createDocument();
    const font = embedFont(document, glyphFont);
    document.addPage(pageBox).draw(content => {
      content.text(text => {
        text.drawGlyphs(
          font,
          [
            { text: 'fi', glyphs: [positioned(3, 650, 100, 50, -25)] },
            { text: 'A', glyphs: [positioned(4, -200, 300, -30, 40)] },
          ],
          { size: 20, matrix: [0, 2, -3, 0, 100, 50] },
        );
        text.move(1, 2);
        text.show('V');
      });
    });
    expect(extractText(loadDocument(document.save().toBytes()), 0).glyphs.map(g => [g.gid, g.origin])).toStrictEqual([
      [3, [101.5, 52]],
      [4, [91.6, 74.8]],
      [5, [70, 70]],
    ]);
  });

  it('sets its own font, matrix and text state, including in a group', () => {
    const document = createDocument();
    const font = embedFont(document, glyphFont);
    const group = document.group({ bbox: rect(pt(0), pt(0), pt(200), pt(200)) }, content => {
      content.text(text => {
        text.font(font, 30);
        text.characterSpacing(7);
        text.horizontalScaling(30);
        text.rise(9);
        text.matrix(2, 0, 0, 2, 40, 50);
        text.show('f');
        text.drawGlyphs(font, ligaturePair, { size: 20 });
        text.show('i');
      });
    });
    document.addPage(pageBox).draw(content => {
      content.group(group, [1, 0, 0, 1, 0, 0]);
    });
    expect(
      extractText(loadDocument(document.save().toBytes()), 0)
        .glyphs.slice(1)
        .map(g => [g.gid, g.origin]),
    ).toStrictEqual([
      [3, [0, 0]],
      [4, [13, 0]],
      [5, [25.2, 0]],
      [2, [38.8, 0]],
    ]);
  });

  it('keeps earlier content, CIDs and text state when a call fails during position validation', () => {
    const document = createDocument();
    const font = embedFont(document, glyphFont);
    document.addPage(pageBox).draw(content => {
      content.text(text => {
        text.drawGlyphs(font, [{ text: 'A', glyphs: [positioned(4, 700)] }], { size: 20, matrix: [1, 0, 0, 1, 10, 60] });
        const run = () => {
          text.drawGlyphs(font, ligaturePair, { size: 2_147_483_647, matrix: [1, 0, 0, 1, 2_147_483_647, 0] });
        };
        expect(run).toThrow(InvalidArgumentError);
        expect(run).toThrow(expect.objectContaining({ reason: 'glyph-position' }));
        text.show('i');
      });
    });
    expect(extractText(loadDocument(document.save().toBytes()), 0).glyphs.map(g => [g.gid, g.cid, g.origin])).toStrictEqual([
      [4, 1, [10, 60]],
      [2, 2, [24, 60]],
    ]);
  });

  it('undoes glyph CIDs when the surrounding draw fails', () => {
    const document = createDocument();
    const font = embedFont(document, glyphFont);
    const page = document.addPage(pageBox);
    expect(() => {
      page.draw(content => {
        content.text(text => {
          text.drawGlyphs(font, ligaturePair, { size: 20 });
        });
        throw new RangeError('draw');
      });
    }).toThrow(RangeError);
    page.draw(content => {
      content.text(text => {
        text.drawGlyphs(font, [{ text: 'fi', glyphs: [positioned(3, 650)] }], { size: 20 });
      });
    });
    expect(extractText(loadDocument(document.save().toBytes()), 0).glyphs.map(g => [g.gid, g.text, g.cid])).toStrictEqual([[3, 'fi', 1]]);
  });

  it('refuses a font from another document with a distinguishing argument error', () => {
    const document = createDocument();
    const font = embedFont(createDocument(), glyphFont);
    document.addPage(pageBox).draw(content => {
      content.text(text => {
        const run = () => {
          text.drawGlyphs(font, ligaturePair, { size: 20 });
        };
        expect(run).toThrow(InvalidArgumentError);
        expect(run).toThrow(expect.objectContaining({ reason: 'glyph-font' }));
      });
    });
  });

  it.each([0, -1, Number.NaN, Infinity, 2_147_483_648])('refuses font size %s', size => {
    const document = createDocument();
    const font = embedFont(document, glyphFont);
    document.addPage(pageBox).draw(content => {
      content.text(text => {
        const run = () => {
          text.drawGlyphs(font, ligaturePair, { size });
        };
        expect(run).toThrow(InvalidArgumentError);
        expect(run).toThrow(expect.objectContaining({ reason: 'glyph-position' }));
      });
    });
  });

  it('accepts the maximum size and matrix coordinate and refuses one past the coordinate', () => {
    const document = createDocument();
    const font = embedFont(document, glyphFont);
    const clusters = [{ text: 'fi', glyphs: [positioned(3, 0)] }];
    document.addPage(pageBox).draw(content => {
      content.text(text => {
        text.drawGlyphs(font, clusters, { size: 2_147_483_647, matrix: [1, 0, 0, 1, -2_147_483_647, 2_147_483_647] });
        const run = () => {
          text.drawGlyphs(font, clusters, { size: 20, matrix: [1, 0, 0, 1, 2_147_483_648, 0] });
        };
        expect(run).toThrow(InvalidArgumentError);
        expect(run).toThrow(expect.objectContaining({ reason: 'glyph-position' }));
      });
    });
    expect(extractText(loadDocument(document.save().toBytes()), 0).glyphs.map(g => [g.text, g.origin])).toStrictEqual([
      ['fi', [-2_147_483_647, 2_147_483_647]],
    ]);
  });

  it('checks white overprint before recording any glyph and lets an empty run leave the pen untouched', () => {
    const document = createDocument();
    const font = embedFont(document, glyphFont);
    document.addPage(pageBox).draw(content => {
      content.fillColor(cmyk(0, 0, 0, 0));
      content.graphicsState({ overprintFill: true, overprintMode: 1 });
      content.text(text => {
        const run = () => {
          text.drawGlyphs(font, ligaturePair, { size: 20 });
        };
        expect(run).toThrow(ValidationError);
        expect(run).toThrow(expect.objectContaining({ reason: 'invisible-overprint' }));
        text.drawGlyphs(font, ligaturePair, { size: 20, acknowledgeInvisibleOverprint: true });
        text.drawGlyphs(font, [], { size: 50 });
        text.show('i', { acknowledgeInvisibleOverprint: true });
      });
    });
    expect(extractText(loadDocument(document.save().toBytes()), 0).glyphs.map(g => [g.gid, g.cid, g.origin])).toStrictEqual([
      [3, 1, [0, 0]],
      [4, 2, [13, 0]],
      [5, 3, [25.2, 0]],
      [2, 4, [38.8, 0]],
    ]);
  });

  it('raises a loaded PDF 1.3 to 1.4 for replacement text and preserves appended CIDs', () => {
    const document = loadDocument(
      buildPdf(
        [
          {
            xref: 'classic',
            objects: [
              { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
              { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
              { number: 3, body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 200 200]/Resources<<>>>>' },
            ],
            trailer: '/Root 1 0 R',
          },
        ],
        { header: '%PDF-1.3' },
      ).bytes,
    );
    const font = embedFont(document, glyphFont);
    document.page(0).appendContent(content => {
      content.text(text => {
        text.drawGlyphs(font, [{ text: 'fi', glyphs: [positioned(2, 300), positioned(1, 480)] }], { size: 20, matrix: [1, 0, 0, 1, 10, 30] });
      });
    });
    const saved = document.save();
    expect(saved.warnings.map(w => w.code)).toContain('version-raised');
    expect(sources(saved.toBytes())).toBe('fi');
    document.page(0).appendContent(content => {
      content.text(text => {
        text.drawGlyphs(font, ligaturePair, { size: 20, matrix: [1, 0, 0, 1, 10, 60] });
      });
    });
    expect(sources(document.save().toBytes())).toBe('fifiAV');
  });

  it('refuses use after the text callback closes', () => {
    const document = createDocument();
    const font = embedFont(document, glyphFont);
    let captured: TextBuilder | undefined;
    document.addPage(pageBox).draw(content => {
      content.text(text => {
        text.drawGlyphs(font, ligaturePair, { size: 20 });
        captured = text;
      });
    });
    const run = () => captured?.drawGlyphs(font, ligaturePair, { size: 20 });
    expect(run).toThrow(ValidationError);
    expect(run).toThrow(expect.objectContaining({ reason: 'text-object' }));
    expect(extractText(loadDocument(document.save().toBytes()), 0).glyphs.map(g => g.gid)).toStrictEqual([3, 4, 5]);
    expect(sources(document.save().toBytes())).toBe('fiAV');
  });

  it('preserves a small advance between cancelling large advances at the written precision', () => {
    const document = createDocument({ fractionDigits: 10 });
    const font = embedFont(document, glyphFont);
    document.addPage(pageBox).draw(content => {
      content.text(text => {
        text.drawGlyphs(
          font,
          [
            { text: 'fi', glyphs: [positioned(3, 2_000_000_000)] },
            { text: 'A', glyphs: [positioned(4, 0.00000001)] },
            { text: 'V', glyphs: [positioned(5, -2_000_000_000)] },
          ],
          { size: 1000 },
        );
        text.show('i');
      });
    });
    expect(extractText(loadDocument(document.save().toBytes()), 0).glyphs.map(g => [g.gid, g.origin])).toStrictEqual([
      [3, [0, 0]],
      [4, [2_000_000_000, 0]],
      [5, [2_000_000_000, 0]],
      [2, [0.00000001, 0]],
    ]);
  });

  describe('properties', () => {
    it('writes every supplied origin and final pen without accumulating serialization rounding', async () => {
      await fc.assert(
        fc.property(
          fc.array(
            fc.tuple(
              fc.integer({ min: -100, max: 100 }),
              fc.integer({ min: -100, max: 100 }),
              fc.integer({ min: -50, max: 50 }),
              fc.integer({ min: -50, max: 50 }),
            ),
            { minLength: 1, maxLength: 15 },
          ),
          values => {
            const document = createDocument({ fractionDigits: 3 });
            const font = embedFont(document, glyphFont);
            const clusters: ReadonlyArray<GlyphCluster> = values.map(([x, y, dx, dy]) => ({ text: 'fi', glyphs: [positioned(3, x, y, dx, dy)] }));
            document.addPage(pageBox).draw(content => {
              content.text(text => {
                text.drawGlyphs(font, clusters, { size: 13, matrix: [1, 0, 0, 1, 50, 50] });
                text.show('i');
              });
            });
            let x = 50;
            let y = 50;
            const origins = values.map(([ax, ay, dx, dy]) => {
              const at: [number, number] = [Number((x + dx * 0.013).toFixed(3)), Number((y + dy * 0.013).toFixed(3))];
              x += ax * 0.013;
              y += ay * 0.013;
              return at;
            });
            origins.push([Number(x.toFixed(3)), Number(y.toFixed(3))]);
            expect(extractText(loadDocument(document.save().toBytes()), 0).glyphs.map(g => g.origin)).toStrictEqual(origins);
            expect(sources(document.save().toBytes())).toBe('fi'.repeat(values.length) + 'i');
          },
        ),
      );
    });
  });
});
