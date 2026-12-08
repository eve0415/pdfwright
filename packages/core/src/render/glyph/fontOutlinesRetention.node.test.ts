import { describe, expect, it } from 'vitest';

import { internalsOf } from '../../document/documentInternals.ts';
import { loadDocument } from '../../document/loadDocument.ts';
import { FontCache } from '../../font/loadFont.ts';
import { pdfReference } from '../../object/pdfObject.ts';
import { inOperation } from '../../testing/inOperation.ts';
import { buildPdf, latin1Bytes, latin1Text, streamBody } from '../../testing/pdfBuilder.ts';
import { syntheticTrueType } from '../../testing/syntheticTrueType.ts';

import { fontOutlines, outlineFont } from './fontOutlines.ts';
import { GlyphOutlineCache } from './glyphOutlineCache.ts';

const isCollector = (value: unknown): value is () => void => typeof value === 'function';

// The node project starts its workers with --expose-gc.
const collect = async (): Promise<void> => {
  const gc: unknown = Object.getOwnPropertyDescriptor(globalThis, 'gc')?.value;
  if (!isCollector(gc)) {
    throw new Error('the node project must expose gc');
  }
  // A WeakRef keeps its target until the job that made or read it has ended, so each collection runs in a later task.
  for (let pass = 0; pass < 5; pass += 1) {
    await new Promise(resolve => {
      setTimeout(resolve, 0);
    });
    gc();
  }
};

// A TrueType program whose glyph for A is a box of 500 by 700 units.
const data = syntheticTrueType({
  name: 'Kept',
  glyphs: [{ advance: 500 }, { advance: 500, box: [0, 0, 500, 700] }],
  characters: [[0x41, 1]],
});

// A simple TrueType font, object 10, whose descriptor 11 embeds the program as FontFile2 in stream 12, and object 13, which no font reads, in a document whose cache of parsed objects keeps only the object parsed last.
const document = () => {
  const loaded = loadDocument(
    buildPdf([
      {
        xref: 'classic',
        objects: [
          { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
          { number: 2, body: '<</Type/Pages/Kids[]/Count 0>>' },
          {
            number: 10,
            body: '<</Type/Font/Subtype/TrueType/BaseFont/Kept/Encoding/WinAnsiEncoding/FirstChar 65/LastChar 65/Widths[500]/FontDescriptor 11 0 R>>',
          },
          { number: 11, body: '<</Type/FontDescriptor/FontName/Kept/Flags 32/Ascent 800/Descent -200/FontFile2 12 0 R>>' },
          { number: 12, body: streamBody('', latin1Text(data)) },
          { number: 13, body: '<</Filler 1>>' },
        ],
        trailer: '/Root 1 0 R',
      },
    ]).bytes,
    { parsedObjectCacheBytes: 0 },
  );
  const source = internalsOf(loaded);
  if (source === undefined) {
    throw new Error('the document has no internals');
  }
  return source;
};

describe('what a font read for its outlines keeps of its font descriptor', () => {
  it('lets the descriptor dictionary be collected once the document drops it, while the font draws from its program', async () => {
    const source = document();
    // Only a weak reference to the dictionary leaves this function. Reading object 13 drops the descriptor the font model was built from, so that the descriptor is parsed again, last, before fontOutlines reads it, and fontOutlines reads that copy; reading the program and object 13 again then drops it from the document's cache.
    const read = () =>
      inOperation(() => {
        const font = new FontCache(source, undefined, 'least-recently-used').font(pdfReference(10, 0), '10.0');
        const split = font.glyphs(latin1Bytes('A'), Number.POSITIVE_INFINITY, { checks: 0 });
        const [glyph] = split.kind === 'glyphs' ? split.glyphs : [];
        if (glyph === undefined) {
          throw new Error('A does not split');
        }
        source.objects.deref(pdfReference(13, 0));
        const descriptor = source.objects.deref(pdfReference(11, 0));
        if (descriptor?.kind !== 'dictionary') {
          throw new Error('object 11 is not a dictionary');
        }
        const weak = new WeakRef(descriptor.entries);
        const outlines = fontOutlines(source, outlineFont(font), new GlyphOutlineCache());
        const drawn = outlines.outline(glyph).kind;
        source.objects.deref(pdfReference(13, 0));
        return { weak, outlines, drawn };
      });
    const { weak, outlines, drawn } = read();
    await collect();
    expect([drawn, inOperation(() => outlines.program()), weak.deref()]).toStrictEqual(['outline', { kind: 'drawable' }, undefined]);
  });
});
