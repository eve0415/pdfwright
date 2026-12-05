import type { DocumentInternals } from '../../document/documentInternals.ts';
import type { FontGlyph, FontModel } from '../../font/fontModel.ts';
import type { TestObject } from '../../testing/pdfBuilder.ts';
import type { FontOutlines, GlyphOutlineResult, KeptProgram } from './fontOutlines.ts';

import { describe, expect, it } from 'vitest';

import { internalsOf } from '../../document/documentInternals.ts';
import { loadDocument } from '../../document/loadDocument.ts';
import { currentMeter } from '../../document/operation.ts';
import { FontCache } from '../../font/loadFont.ts';
import { fontDocument } from '../../font/testing/fontDocument.ts';
import { pdfReference } from '../../object/pdfObject.ts';
import { inOperation } from '../../testing/inOperation.ts';
import { buildPdf, latin1Bytes, latin1Text, streamBody } from '../../testing/pdfBuilder.ts';
import { syntheticTrueType } from '../../testing/syntheticTrueType.ts';

import { fontOutlines } from './fontOutlines.ts';
import { FontPrograms } from './fontPrograms.ts';
import { GlyphOutlineCache } from './glyphOutlineCache.ts';

// A TrueType program whose glyph for A is a box, its length set by a table no reader looks at.
const program = (padding: number): Uint8Array =>
  syntheticTrueType({
    name: 'Shared',
    glyphs: [{ advance: 500 }, { advance: 500, box: [0, 0, 500, 700] }],
    characters: [[0x41, 1]],
    extraTables: padding === 0 ? [] : [['zzzz', Array.from({ length: padding }, () => 0)]],
  });

// What a TrueType program is counted for when kept: 1,024 bytes for the program's objects and its data. Its (3, 1) cmap subtable, read when a simple font first selects a glyph, adds 72 bytes for each of its 2 segments, A and the closing 0xFFFF.
const KEPT_BYTES = (data: Uint8Array): number => 1024 + data.length;
const LOOKUP_BYTES = 2 * 72;

// A simple TrueType font, object `number`, whose descriptor names the FontFile2 stream `stream`; Flags 32 and WinAnsiEncoding select A through the (3, 1) subtable.
const trueTypeFont = (number: number, stream: number): ReadonlyArray<TestObject> => [
  {
    number,
    body: `<</Type/Font/Subtype/TrueType/BaseFont/Shared/Encoding/WinAnsiEncoding/FirstChar 65/LastChar 65/Widths[500]/FontDescriptor ${String(number + 1)} 0 R>>`,
  },
  { number: number + 1, body: `<</Type/FontDescriptor/FontName/Shared/Flags 32/Ascent 800/Descent -200/FontFile2 ${String(stream)} 0 R>>` },
];

const streamObject = (number: number, data: Uint8Array): TestObject => ({ number, body: streamBody('', latin1Text(data)) });

// A simple TrueType font, object `number`, with no program, which a replacement program draws.
const missingFont = (number: number): TestObject => ({
  number,
  body: `<</Type/Font/Subtype/TrueType/BaseFont/Missing/Encoding/WinAnsiEncoding/FirstChar 65/LastChar 65/Widths[500]/FontDescriptor ${String(number + 1)} 0 R>>`,
});

const missingDescriptor = (number: number): TestObject => ({ number, body: '<</Type/FontDescriptor/FontName/Missing/Flags 32/Ascent 800/Descent -200>>' });

const fontAt = (source: DocumentInternals, number: number): FontModel =>
  inOperation(() => new FontCache(source, undefined).font(pdfReference(number, 0), `${String(number)}.0`));

const glyphA = (font: FontModel): FontGlyph => {
  const result = inOperation(() => font.glyphs(latin1Bytes('A'), Number.POSITIVE_INFINITY, { checks: 0 }));
  const [glyph] = result.kind === 'glyphs' ? result.glyphs : [];
  if (glyph === undefined) {
    throw new Error('A does not split');
  }
  return glyph;
};

// The processed bytes `run` charges.
const charged = (run: () => void): number =>
  inOperation(() => {
    const meter = currentMeter();
    const before = meter.remaining;
    run();
    return before - meter.remaining;
  });

// The processed bytes asking `outlines` whether its program can be drawn charges.
const programCharge = (outlines: FontOutlines | undefined): number => charged(() => outlines?.program());

// The kind of a glyph result, with a not-kept result's detail.
const kindOf = (result: GlyphOutlineResult): string => (result.kind === 'not-kept' ? `not-kept: ${result.detail}` : result.kind);

describe('font programs shared through one store', () => {
  it('reads a stream once for every font that names it', () => {
    const data = program(0);
    const source = fontDocument([...trueTypeFont(10, 100), ...trueTypeFont(20, 100), ...trueTypeFont(30, 100), streamObject(100, data)]);
    const programs = new FontPrograms<KeptProgram>();
    const cache = new GlyphOutlineCache();
    const outlines = [10, 20, 30].map(number => fontOutlines(source, fontAt(source, number), cache, undefined, undefined, programs));
    // The first font is charged what one font alone is, reading the stream object and its data; the others share what it read.
    const alone = fontDocument([...trueTypeFont(10, 100), streamObject(100, data)]);
    const single = fontOutlines(alone, fontAt(alone, 10), new GlyphOutlineCache());
    const once = charged(() => single.program());
    expect(once).toBeGreaterThan(data.length);
    expect(outlines.map(each => charged(() => each.program()))).toStrictEqual([once, 0, 0]);
    expect(programs.size).toBe(KEPT_BYTES(data));
    expect([10, 20, 30].map((number, index) => inOperation(() => outlines[index]?.outline(glyphA(fontAt(source, number))).kind))).toStrictEqual([
      'outline',
      'outline',
      'outline',
    ]);
    // The lookups are read once, for the first font that selects a glyph, and shared.
    expect(programs.size).toBe(KEPT_BYTES(data) + LOOKUP_BYTES);
  });

  it('drops the program used least recently for a program that needs its room, and reads it again, charged again, when it is needed', () => {
    const data = program(0);
    const source = fontDocument([
      ...trueTypeFont(10, 100),
      ...trueTypeFont(20, 200),
      ...trueTypeFont(30, 300),
      streamObject(100, data),
      streamObject(200, data),
      streamObject(300, data),
    ]);
    // Room for two programs and a byte less than a third.
    const programs = new FontPrograms<KeptProgram>(3 * KEPT_BYTES(data) - 1);
    const cache = new GlyphOutlineCache();
    const [a, b, c] = [10, 20, 30].map(number => fontOutlines(source, fontAt(source, number), cache, undefined, undefined, programs));
    // A, B, A again from the store, C dropping B, which A's use made the least recently used, B read again dropping A, and C still kept.
    // A first read is charged the stream object and its data; B read again is charged its data, the document having kept the object.
    const reads = [a, b, a, c, b, c].map(outlines => programCharge(outlines));
    const first = reads[0] ?? 0;
    expect(first).toBeGreaterThan(data.length);
    expect(reads).toStrictEqual([first, first, 0, first, data.length, 0]);
    expect(programs.size).toBe(2 * KEPT_BYTES(data));
  });

  it('reads a stream again after the object revision changes, keyed apart from what was read before', () => {
    const data = program(0);
    const document = loadDocument(
      buildPdf([
        {
          xref: 'classic',
          objects: [
            { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
            { number: 2, body: '<</Type/Pages/Kids[]/Count 0>>' },
            ...trueTypeFont(10, 100),
            streamObject(100, data),
          ],
          trailer: '/Root 1 0 R',
        },
      ]).bytes,
    );
    const source = internalsOf(document);
    if (source === undefined) {
      throw new Error('the document has no internals');
    }
    const programs = new FontPrograms<KeptProgram>();
    const read = (): number => {
      const outlines = fontOutlines(source, fontAt(source, 10), new GlyphOutlineCache(), undefined, undefined, programs);
      return charged(() => outlines.program());
    };
    const first = read();
    expect(read()).toBe(0);
    const font = { kind: 'reference', objectNumber: 10, generation: 0 } as const;
    document.set(font, document.get(font));
    // The document keeps the stream object, so the read under the new revision is charged the data alone, and both reads stay counted until the store drops them.
    expect(first).toBeGreaterThan(data.length);
    expect(read()).toBe(data.length);
    expect(programs.size).toBe(2 * KEPT_BYTES(data));
  });

  it('keeps a program that fills the store exactly, and not one counted a byte more, which its glyphs give as not kept without a second read', () => {
    const data = program(0);
    const objects = [...trueTypeFont(10, 100), streamObject(100, data)];
    const at = fontDocument(objects);
    const fits = fontOutlines(at, fontAt(at, 10), new GlyphOutlineCache(), undefined, undefined, new FontPrograms(KEPT_BYTES(data)));
    expect(inOperation(() => fits.program())).toStrictEqual({ kind: 'drawable' });

    const past = fontDocument(objects);
    const programs = new FontPrograms<KeptProgram>(KEPT_BYTES(data) - 1);
    const refused = fontOutlines(past, fontAt(past, 10), new GlyphOutlineCache(), undefined, undefined, programs);
    const detail = `the font program counts ${String(KEPT_BYTES(data))} bytes, which does not fit the ${String(KEPT_BYTES(data) - 1)} bytes held for font programs`;
    expect(inOperation(() => refused.program())).toStrictEqual({ kind: 'not-kept', detail });
    expect(charged(() => kindOf(refused.outline(glyphA(fontAt(past, 10)))))).toBe(0);
    expect(inOperation(() => kindOf(refused.outline(glyphA(fontAt(past, 10)))))).toBe(`not-kept: ${detail}`);
  });

  it('keeps the cmap lookups of a kept program while they fit, and gives the glyph as not kept when they do not', () => {
    const data = program(0);
    const objects = [...trueTypeFont(10, 100), streamObject(100, data)];
    const at = fontDocument(objects);
    const fits = fontOutlines(at, fontAt(at, 10), new GlyphOutlineCache(), undefined, undefined, new FontPrograms(KEPT_BYTES(data) + LOOKUP_BYTES));
    expect(inOperation(() => kindOf(fits.outline(glyphA(fontAt(at, 10)))))).toBe('outline');

    const past = fontDocument(objects);
    const refused = fontOutlines(past, fontAt(past, 10), new GlyphOutlineCache(), undefined, undefined, new FontPrograms(KEPT_BYTES(data) + LOOKUP_BYTES - 1));
    expect(inOperation(() => refused.program())).toStrictEqual({ kind: 'drawable' });
    expect(inOperation(() => kindOf(refused.outline(glyphA(fontAt(past, 10)))))).toBe(
      `not-kept: the font program with its cmap subtable lookups counts ${String(KEPT_BYTES(data) + LOOKUP_BYTES)} bytes, which does not fit the ${String(KEPT_BYTES(data) + LOOKUP_BYTES - 1)} bytes held for font programs`,
    );
  });
});

describe('replacement programs in the store', () => {
  it('pins a replacement program filling the store exactly, and refuses one counted a byte more', () => {
    const data = program(0);
    const source = fontDocument([missingFont(10), missingDescriptor(11)]);
    const fits = fontOutlines(source, fontAt(source, 10), new GlyphOutlineCache(), undefined, data, new FontPrograms(KEPT_BYTES(data)));
    expect(inOperation(() => fits.program())).toStrictEqual({ kind: 'drawable' });
    const refused = fontOutlines(source, fontAt(source, 10), new GlyphOutlineCache(), undefined, data, new FontPrograms(KEPT_BYTES(data) - 1));
    expect(inOperation(() => refused.program())).toStrictEqual({
      kind: 'not-kept',
      detail: `the program fontProvider gave counts ${String(KEPT_BYTES(data))} bytes, which does not fit the ${String(KEPT_BYTES(data) - 1)} bytes held for font programs`,
    });
  });

  it('counts one Uint8Array given for several fonts once, and an equal copy again', () => {
    const data = program(0);
    const source = fontDocument([missingFont(10), missingDescriptor(11), missingFont(20), missingDescriptor(21), missingFont(30), missingDescriptor(31)]);
    // Room for one program, its lookups and a byte less than a second program.
    const programs = new FontPrograms<KeptProgram>(2 * KEPT_BYTES(data) + LOOKUP_BYTES - 1);
    const statusOf = (number: number, given: Uint8Array): string => {
      const outlines = fontOutlines(source, fontAt(source, number), new GlyphOutlineCache(), undefined, given, programs);
      const status = inOperation(() => outlines.program());
      return status.kind === 'drawable' ? kindOf(inOperation(() => outlines.outline(glyphA(fontAt(source, number))))) : status.kind;
    };
    expect([statusOf(10, data), statusOf(20, data), statusOf(30, data.slice())]).toStrictEqual(['outline', 'outline', 'not-kept']);
    expect(programs.size).toBe(KEPT_BYTES(data) + LOOKUP_BYTES);
  });

  it('never drops a replacement program for a program the document embeds, which is not kept when it does not fit beside it', () => {
    const given = program(0);
    const embedded = program(100);
    const source = fontDocument([missingFont(10), missingDescriptor(11), ...trueTypeFont(20, 100), streamObject(100, embedded)]);
    // Room for either program alone, and for the replacement with its lookups, not for both programs.
    const programs = new FontPrograms<KeptProgram>(KEPT_BYTES(embedded) + LOOKUP_BYTES);
    const replaced = fontOutlines(source, fontAt(source, 10), new GlyphOutlineCache(), undefined, given, programs);
    expect(inOperation(() => replaced.program())).toStrictEqual({ kind: 'drawable' });
    const own = fontOutlines(source, fontAt(source, 20), new GlyphOutlineCache(), undefined, undefined, programs);
    expect(inOperation(() => own.program())).toStrictEqual({
      kind: 'not-kept',
      detail: `the font program counts ${String(KEPT_BYTES(embedded))} bytes, which does not fit the ${String(KEPT_BYTES(embedded) + LOOKUP_BYTES)} bytes held for font programs beside the ${String(KEPT_BYTES(given))} bytes of the programs fontProvider gave`,
    });
    expect(programs.size).toBe(KEPT_BYTES(given));
    expect(inOperation(() => kindOf(replaced.outline(glyphA(fontAt(source, 10)))))).toBe('outline');
    expect(programs.size).toBe(KEPT_BYTES(given) + LOOKUP_BYTES);
  });
});
