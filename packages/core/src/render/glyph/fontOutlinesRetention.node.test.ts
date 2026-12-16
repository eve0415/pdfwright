import type { PdfDictionaryEntries, PdfObject } from '../../object/pdfObject.ts';
import type { TestObject } from '../../testing/pdfBuilder.ts';
import type { GlyphPath } from './glyphPath.ts';

import { describe, expect, it } from 'vitest';

import { internalsOf } from '../../document/documentInternals.ts';
import { loadDocument } from '../../document/loadDocument.ts';
import { outlineFont } from '../../font/drawFont.ts';
import { FontCache } from '../../font/fontCache.ts';
import { fontDocument } from '../../font/testing/fontDocument.ts';
import { pdfName, pdfReference } from '../../object/pdfObject.ts';
import { inOperation } from '../../testing/inOperation.ts';
import { buildPdf, latin1Bytes, latin1Text, streamBody } from '../../testing/pdfBuilder.ts';
import { syntheticCffTable } from '../../testing/syntheticCff.ts';
import { syntheticTrueType } from '../../testing/syntheticTrueType.ts';
import { textPdfBytes } from '../../testing/textPdf.ts';
import { renderPage } from '../renderPage.ts';

import { fontOutlines } from './fontOutlines.ts';
import { GlyphOutlineCache } from './glyphOutlineCache.ts';
import { CLOSE, LINE, MOVE } from './glyphPath.ts';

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

// A simple TrueType font, object 10, whose descriptor 11 embeds the program as FontFile2 in stream 12, and object 13, which no font reads, in a document that holds only the object parsed last in an operation and none between operations.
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

// Node's process.memoryUsage takes no arguments and returns an object.
const isMemoryUsage = (value: unknown): value is () => object => typeof value === 'function';

// The bytes of the heap and of ArrayBuffers in use after two collections, which only the node project can count.
const heldBytes = (): number => {
  const gc: unknown = Object.getOwnPropertyDescriptor(globalThis, 'gc')?.value;
  if (!isCollector(gc)) {
    throw new Error('the node project must expose gc');
  }
  gc();
  gc();
  // Node defines globalThis.process with a getter.
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'process');
  const node: unknown = descriptor?.get === undefined ? descriptor?.value : descriptor.get.call(globalThis);
  if (typeof node !== 'object' || node === null || !('memoryUsage' in node) || !isMemoryUsage(node.memoryUsage)) {
    throw new Error('process.memoryUsage is not available');
  }
  const usage = node.memoryUsage();
  if (!('heapUsed' in usage) || typeof usage.heapUsed !== 'number' || !('arrayBuffers' in usage) || typeof usage.arrayBuffers !== 'number') {
    throw new Error('process.memoryUsage gives no heapUsed or arrayBuffers');
  }
  return usage.heapUsed + usage.arrayBuffers;
};

const entriesOf = (value: PdfObject | undefined): PdfDictionaryEntries => {
  if (value?.kind !== 'dictionary') {
    throw new Error(`the value is ${value?.kind ?? 'absent'}, not a dictionary`);
  }
  return value.entries;
};

// A name-keyed CFF program whose glyphs 1 to 3 are named A, B and C (SIDs 34 to 36) and whose built-in encoding gives A code 0x43, B code 0x41 and C code 0x42, so that it disagrees with every name.
const NAMED_CFF = syntheticCffTable({
  name: 'Test',
  characters: [],
  glyphs: [
    { advance: 100, box: [0, 0, 50, 60] },
    { advance: 500, box: [10, 0, 110, 100], sid: 34 },
    { advance: 300, box: [0, 10, 200, 30], sid: 35 },
    { advance: 400, box: [20, 20, 40, 90], sid: 36 },
  ],
  keying: { kind: 'name', encoding: [0x43, 0x41, 0x42] },
}).bytes;

// The rectangle syntheticCffTable draws for a box: from the lower left corner counterclockwise, back to it with a fourth line.
const cffBox = (x0: number, y0: number, x1: number, y1: number): GlyphPath => ({
  verbs: Uint8Array.of(MOVE, LINE, LINE, LINE, LINE, CLOSE),
  points: Float64Array.of(x0, y0, x1, y0, x1, y1, x0, y1, x0, y0),
});

// A Type1C simple font, object 10, whose descriptor and Encoding are written in it: the descriptor embeds the program as FontFile3 in stream 12 and holds an array of 100 empty dictionaries, and the Encoding names codes 0x41 and 0x42 A and B, so that the program's built-in encoding selects every other code. Object 13 is read by no font, in a document that holds only the object parsed last in an operation and none between operations.
const directDescriptorDocument = () =>
  fontDocument(
    [
      {
        number: 10,
        body: `<</Type/Font/Subtype/Type1/BaseFont/Test/Encoding<</Differences[65/A/B]>>/FontDescriptor<</Type/FontDescriptor/FontName/Test/Flags 32/FontFile3 12 0 R/Pad[${'<<>>'.repeat(100)}]>>>>`,
      },
      { number: 12, body: streamBody('/Subtype/Type1C', latin1Text(NAMED_CFF)) },
      { number: 13, body: '<</Filler 1>>' },
    ],
    { parsedObjectCacheBytes: 0 },
  );

// Reads font 10 as the direct dictionary a parse of object 10 gives, splits ABC into its glyphs and makes the font's outlines, then parses object 13 so that the document drops the font. Only weak references to the descriptor and Encoding dictionaries leave this function, with the outlines and the glyphs; no outline is drawn here.
const readOutlinesAlone = () => {
  const source = directDescriptorDocument();
  return inOperation(() => {
    const value = source.objects.deref(pdfReference(10, 0));
    if (value?.kind !== 'dictionary') {
      throw new Error('object 10 is not a dictionary');
    }
    const descriptor = new WeakRef(entriesOf(value.entries.get(pdfName('FontDescriptor').bytes)));
    const encoding = new WeakRef(entriesOf(value.entries.get(pdfName('Encoding').bytes)));
    const font = new FontCache(source, undefined, 'least-recently-used').font(value, 'direct font');
    const split = font.glyphs(latin1Bytes('ABC'), Number.POSITIVE_INFINITY, { checks: 0 });
    const glyphs = split.kind === 'glyphs' ? split.glyphs : [];
    const outlines = fontOutlines(source, outlineFont(font), new GlyphOutlineCache());
    source.objects.deref(pdfReference(13, 0));
    return { descriptor, encoding, outlines, glyphs };
  });
};

const SENTINEL = 9999;
const PARSED_LAST = 9998;
const PADDED_FONTS = 40;
const DESCRIPTOR_ITEMS = 5000;

// A page that selects PADDED_FONTS simple fonts, objects 200 on, each with a descriptor written in it that holds an array of DESCRIPTOR_ITEMS empty dictionaries and embeds no program, and shows one code in each; then draws image PARSED_LAST, so that the document, which holds only the object parsed last in an operation and none between operations, holds it rather than a font, and then image SENTINEL.
const paddedDescriptorsPage = (): Uint8Array => {
  const image = streamBody('/Type/XObject/Subtype/Image/Width 1/Height 1/BitsPerComponent 8/ColorSpace/DeviceGray', '\u0080');
  const objects: Array<TestObject> = [
    { number: SENTINEL, body: image },
    { number: PARSED_LAST, body: image },
  ];
  let fonts = '';
  let content = 'BT ';
  for (let font = 0; font < PADDED_FONTS; font++) {
    objects.push({
      number: 200 + font,
      body: `<</Type/Font/Subtype/Type1/BaseFont/Test/FontDescriptor<</Type/FontDescriptor/FontName/Test/Flags 32/Pad[${'<<>>'.repeat(DESCRIPTOR_ITEMS)}]>>>>`,
    });
    fonts += `/F${String(font)} ${String(200 + font)} 0 R`;
    content += `/F${String(font)} 1 Tf (A) Tj `;
  }
  return textPdfBytes({
    pages: [
      {
        content: `${content}ET /P Do /S Do`,
        resources: `/Font<<${fonts}>>/XObject<</P ${String(PARSED_LAST)} 0 R/S ${String(SENTINEL)} 0 R>>`,
        mediaBox: '0 0 10 10',
      },
    ],
    objects,
  });
};

describe('what a font read for its outlines keeps of a descriptor and Encoding written in the font dictionary', () => {
  it('lets both dictionaries be collected while the outlines are kept, which draw each code by its Differences name or the built-in encoding', async () => {
    const { descriptor, encoding, outlines, glyphs } = readOutlinesAlone();
    await collect();
    // 0x41 and 0x42 take A and B, glyphs 1 and 2, from Differences; 0x43 takes A, glyph 1, from the built-in encoding.
    expect([descriptor.deref(), encoding.deref(), glyphs.map(glyph => inOperation(() => outlines.outline(glyph)))]).toStrictEqual([
      undefined,
      undefined,
      [
        { kind: 'outline', glyph: 1, path: cffBox(10, 0, 110, 100), programAdvance: 500, pdfWidth: undefined },
        { kind: 'outline', glyph: 2, path: cffBox(0, 10, 200, 30), programAdvance: 300, pdfWidth: undefined },
        { kind: 'outline', glyph: 1, path: cffBox(10, 0, 110, 100), programAdvance: 500, pdfWidth: undefined },
      ],
    ]);
  });

  it('holds the descriptors of the fonts renderPage shows only while its font cache keeps them', () => {
    let held: number | undefined;
    const loaded = loadDocument(paddedDescriptorsPage(), {
      parsedObjectCacheBytes: 0,
      maxObjectValues: 1_000_000,
      beforeRead: read => {
        if (read.kind === 'object' && read.objectNumber === SENTINEL) {
          held ??= heldBytes();
        }
      },
    });
    const before = heldBytes();
    renderPage(loaded, 0);
    if (held === undefined) {
      throw new Error('the page did not draw image SENTINEL');
    }
    // Each descriptor counts about 1.5 MB, so the font cache keeps about 11 of the fonts; the page held about 21.1 MB while it was drawn, and about 60.9 MB when the outlines of each shown font kept its descriptor as written.
    expect(held - before).toBeLessThan(40_000_000);
  });
});
