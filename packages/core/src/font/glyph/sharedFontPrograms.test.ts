import type { DocumentInternals } from '../../document/documentInternals.ts';
import type { LoadOptions } from '../../document/loadDocument.ts';
import type { TestObject } from '../../testing/pdfBuilder.ts';
import type { SyntheticGlyph } from '../../testing/syntheticTrueType.ts';
import type { FontGlyph, FontModel } from '../fontModel.ts';
import type { FontOutlines, GlyphOutlineResult, KeptProgram, ProgramStatus } from './fontOutlines.ts';

import { describe, expect, it } from 'vitest';

import { internalsOf } from '../../document/documentInternals.ts';
import { loadDocument } from '../../document/loadDocument.ts';
import { deflateZlib } from '../../flate/deflate.ts';
import { pdfReference } from '../../object/pdfObject.ts';
import { currentMeter } from '../../operation/operation.ts';
import { inOperation } from '../../testing/inOperation.ts';
import { buildPdf, latin1Bytes, latin1Text, streamBody } from '../../testing/pdfBuilder.ts';
import { syntheticCffTable } from '../../testing/syntheticCff.ts';
import { syntheticTrueType } from '../../testing/syntheticTrueType.ts';
import { outlineFont } from '../drawFont.ts';
import { FontCache } from '../fontCache.ts';
import { fontDocument } from '../testing/fontDocument.ts';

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
  inOperation(() => new FontCache(source, undefined, 'least-recently-used').font(pdfReference(number, 0), `${String(number)}.0`));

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
    const outlines = [10, 20, 30].map(number => fontOutlines(source, outlineFont(fontAt(source, number)), cache, undefined, undefined, programs));
    // The first font is charged what one font alone is, reading the stream object and its data; the others share what it read.
    const alone = fontDocument([...trueTypeFont(10, 100), streamObject(100, data)]);
    const single = fontOutlines(alone, outlineFont(fontAt(alone, 10)), new GlyphOutlineCache());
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
    const [a, b, c] = [10, 20, 30].map(number => fontOutlines(source, outlineFont(fontAt(source, number)), cache, undefined, undefined, programs));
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
      const outlines = fontOutlines(source, outlineFont(fontAt(source, 10)), new GlyphOutlineCache(), undefined, undefined, programs);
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
    const fits = fontOutlines(at, outlineFont(fontAt(at, 10)), new GlyphOutlineCache(), undefined, undefined, new FontPrograms(KEPT_BYTES(data)));
    expect(inOperation(() => fits.program())).toStrictEqual({ kind: 'drawable' });

    const past = fontDocument(objects);
    const programs = new FontPrograms<KeptProgram>(KEPT_BYTES(data) - 1);
    const refused = fontOutlines(past, outlineFont(fontAt(past, 10)), new GlyphOutlineCache(), undefined, undefined, programs);
    const detail = `the font program counts ${String(KEPT_BYTES(data))} bytes, which does not fit the ${String(KEPT_BYTES(data) - 1)} bytes held for font programs`;
    expect(inOperation(() => refused.program())).toStrictEqual({ kind: 'not-kept', detail });
    // The store holds the verdict alone, counted 1,024 bytes and 2 for each character of its detail, and not the program.
    expect(programs.size).toBe(1024 + 2 * detail.length);
    expect(charged(() => kindOf(refused.outline(glyphA(fontAt(past, 10)))))).toBe(0);
    expect(inOperation(() => kindOf(refused.outline(glyphA(fontAt(past, 10)))))).toBe(`not-kept: ${detail}`);
  });

  it('keeps the cmap lookups of a kept program while they fit, and gives the glyph as not kept when they do not', () => {
    const data = program(0);
    const objects = [...trueTypeFont(10, 100), streamObject(100, data)];
    const at = fontDocument(objects);
    const fits = fontOutlines(
      at,
      outlineFont(fontAt(at, 10)),
      new GlyphOutlineCache(),
      undefined,
      undefined,
      new FontPrograms(KEPT_BYTES(data) + LOOKUP_BYTES),
    );
    expect(inOperation(() => kindOf(fits.outline(glyphA(fontAt(at, 10)))))).toBe('outline');

    const past = fontDocument(objects);
    const refused = fontOutlines(
      past,
      outlineFont(fontAt(past, 10)),
      new GlyphOutlineCache(),
      undefined,
      undefined,
      new FontPrograms(KEPT_BYTES(data) + LOOKUP_BYTES - 1),
    );
    expect(inOperation(() => refused.program())).toStrictEqual({ kind: 'drawable' });
    expect(inOperation(() => kindOf(refused.outline(glyphA(fontAt(past, 10)))))).toBe(
      `not-kept: the font program with its cmap subtable lookups counts ${String(KEPT_BYTES(data) + LOOKUP_BYTES)} bytes, which does not fit the ${String(KEPT_BYTES(data) + LOOKUP_BYTES - 1)} bytes held for font programs`,
    );
  });

  it('counts 72 bytes for each group of a format 12 lookup, and gives the glyph as not kept a byte short of them', () => {
    // Three codes apart from each other make three groups of the (3, 1) subtable.
    const data = syntheticTrueType({
      name: 'Shared',
      glyphs: [{ advance: 500 }, { advance: 500, box: [0, 0, 500, 700] }],
      characters: [],
      cmapSubtables: [
        {
          platform: 3,
          encoding: 1,
          format: 12,
          mappings: [
            [0x41, 1],
            [0x43, 1],
            [0x45, 1],
          ],
        },
      ],
    });
    const counted = KEPT_BYTES(data) + 3 * 72;
    const read = (maxBytes: number) => {
      const source = fontDocument([...trueTypeFont(10, 100), streamObject(100, data)]);
      const programs = new FontPrograms<KeptProgram>(maxBytes);
      const outlines = fontOutlines(source, outlineFont(fontAt(source, 10)), new GlyphOutlineCache(), undefined, undefined, programs);
      const kind = inOperation(() => kindOf(outlines.outline(glyphA(fontAt(source, 10)))));
      return { kind, size: programs.size };
    };
    expect([read(counted), read(counted - 1)]).toStrictEqual([
      { kind: 'outline', size: counted },
      {
        kind: `not-kept: the font program with its cmap subtable lookups counts ${String(counted)} bytes, which does not fit the ${String(counted - 1)} bytes held for font programs`,
        size: KEPT_BYTES(data),
      },
    ]);
  });
});

describe('a compressed program decoding past the store', () => {
  it('keeps a FlateDecode program decoding to the bytes the store holds, and not one decoding to a byte more, when the document allows more', () => {
    const data = program(0);
    const objects = [...trueTypeFont(10, 100), { number: 100, body: streamBody('/Filter/FlateDecode', latin1Text(deflateZlib(data))) }];
    const status = (maxBytes: number): ProgramStatus => {
      const source = fontDocument(objects);
      const outlines = fontOutlines(
        source,
        outlineFont(fontAt(source, 10)),
        new GlyphOutlineCache(),
        undefined,
        undefined,
        new FontPrograms<KeptProgram>(maxBytes),
      );
      return inOperation(() => outlines.program());
    };
    // At the data's length the decode fits and the count does not; a byte less and the inflate passes the bound.
    expect(status(data.length)).toStrictEqual({
      kind: 'not-kept',
      detail: `the font program counts ${String(KEPT_BYTES(data))} bytes, which does not fit the ${String(data.length)} bytes held for font programs`,
    });
    expect(status(data.length - 1)).toStrictEqual({
      kind: 'not-kept',
      detail: `the decoded font program passes the ${String(data.length - 1)} bytes held for font programs`,
    });
  });
});

// Font 10's program stream names its Filter, an empty array, as object 50 in object stream 90, beside object 51, a string of `padding` bytes; the document allows `maxDecodedBytes`, and the store holds a byte less than the program's data, so the program decodes under the store's bound and passes it.
const statusWith = (padding: number, maxDecodedBytes: number): ProgramStatus => {
  const data = program(0);
  const loaded = loadDocument(
    buildPdf([
      {
        xref: 'stream',
        trailer: '/Root 1 0 R',
        objects: [
          { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
          { number: 2, body: '<</Type/Pages/Kids[]/Count 0>>' },
          ...trueTypeFont(10, 100),
          { number: 100, body: streamBody('/Filter 50 0 R', latin1Text(data)) },
        ],
        objectStreams: [
          {
            number: 90,
            members: [
              { number: 50, body: '[]' },
              { number: 51, body: `(${'x'.repeat(padding)})` },
            ],
          },
        ],
      },
    ]).bytes,
    { maxDecodedBytes },
  );
  const source = internalsOf(loaded);
  if (source === undefined) {
    throw new Error('the document has no internals');
  }
  const outlines = fontOutlines(
    source,
    outlineFont(fontAt(source, 10)),
    new GlyphOutlineCache(),
    undefined,
    undefined,
    new FontPrograms<KeptProgram>(data.length - 1),
  );
  return inOperation(() => outlines.program());
};

describe('a decode limit met outside the decoded output of the program', () => {
  it('gives a program whose Filter object cannot be read as damaged, as the decode reports it', () => {
    const source = fontDocument([
      ...trueTypeFont(10, 100),
      { number: 100, body: streamBody('/Filter 50 0 R', latin1Text(program(0))) },
      { number: 50, body: '<</Unterminated' },
    ]);
    const outlines = fontOutlines(
      source,
      outlineFont(fontAt(source, 10)),
      new GlyphOutlineCache(),
      undefined,
      undefined,
      new FontPrograms<KeptProgram>(program(0).length - 1),
    );
    const detail: unknown = expect.stringMatching(/^the font program stream cannot be decoded: /u);
    expect(inOperation(() => outlines.program())).toStrictEqual({ kind: 'cannot-draw', reason: 'damaged', detail });
  });

  it('throws the document limit an object stream passes while the Filter is read, rather than leaving the program not kept', () => {
    const limit = 3 * program(0).length;
    expect(statusWith(0, limit)).toStrictEqual({
      kind: 'not-kept',
      detail: `the decoded font program passes the ${String(program(0).length - 1)} bytes held for font programs`,
    });
    expect(() => statusWith(limit, limit)).toThrow(expect.objectContaining({ reason: 'max-decoded-bytes' }));
  });
});

describe('the Filter objects of a program read before its decode', () => {
  // Font 10's program stream names its Filter and DecodeParms, empty arrays, as objects 50 and 51, in a document that allows 65,536 decoded bytes and keeps no parsed object between operations, so that reading both again parses both again.
  const limit = 65_536;
  const source = fontDocument(
    [
      ...trueTypeFont(10, 100),
      { number: 100, body: streamBody('/Filter 50 0 R/DecodeParms 51 0 R', latin1Text(program(0))) },
      { number: 50, body: '[]' },
      { number: 51, body: '[]' },
    ],
    {
      parsedObjectCacheBytes: 0,
      maxDecodedBytes: limit,
    },
  );
  const charge = (maxBytes: number): number =>
    programCharge(
      inOperation(() =>
        fontOutlines(source, outlineFont(fontAt(source, 10)), new GlyphOutlineCache(), undefined, undefined, new FontPrograms<KeptProgram>(maxBytes)),
      ),
    );

  it('parses the Filter and DecodeParms objects once when the store holds maxDecodedBytes, and twice, first under the document limits, when it holds a byte less', () => {
    const filter = charged(() => {
      source.objects.deref(pdfReference(50, 0));
      source.objects.deref(pdfReference(51, 0));
    });
    expect(filter).toBeGreaterThan(0);
    const wide = charge(limit);
    expect(charge(limit - 1) - wide).toBe(filter);
    expect(
      inOperation(() =>
        fontOutlines(source, outlineFont(fontAt(source, 10)), new GlyphOutlineCache(), undefined, undefined, new FontPrograms(limit - 1)).program(),
      ),
    ).toStrictEqual({
      kind: 'drawable',
    });
  });
});

describe('replacement programs in the store', () => {
  it('pins a replacement program filling the store exactly, and refuses one counted a byte more', () => {
    const data = program(0);
    const source = fontDocument([missingFont(10), missingDescriptor(11)]);
    const fits = fontOutlines(source, outlineFont(fontAt(source, 10)), new GlyphOutlineCache(), undefined, data, new FontPrograms(KEPT_BYTES(data)));
    expect(inOperation(() => fits.program())).toStrictEqual({ kind: 'drawable' });
    const refused = fontOutlines(source, outlineFont(fontAt(source, 10)), new GlyphOutlineCache(), undefined, data, new FontPrograms(KEPT_BYTES(data) - 1));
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
      const outlines = fontOutlines(source, outlineFont(fontAt(source, number)), new GlyphOutlineCache(), undefined, given, programs);
      const status = inOperation(() => outlines.program());
      return status.kind === 'drawable' ? kindOf(inOperation(() => outlines.outline(glyphA(fontAt(source, number))))) : status.kind;
    };
    expect([statusOf(10, data), statusOf(20, data), statusOf(30, data.slice())]).toStrictEqual(['outline', 'outline', 'not-kept']);
    expect(programs.size).toBe(KEPT_BYTES(data) + LOOKUP_BYTES);
  });

  it('counts a replacement program that is a view of a larger buffer at the whole buffer, which the view keeps alive, pinning it when that fills the store exactly and refusing it a byte less', () => {
    const data = program(0);
    // The program 4,096 bytes into a buffer with 4,096 bytes after it.
    const buffer = new Uint8Array(data.length + 8192);
    buffer.set(data, 4096);
    const view = buffer.subarray(4096, 4096 + data.length);
    const counted = 1024 + buffer.length;
    const source = fontDocument([missingFont(10), missingDescriptor(11)]);
    const pinnedIn = (maxBytes: number) => {
      const programs = new FontPrograms<KeptProgram>(maxBytes);
      const status = inOperation(() => fontOutlines(source, outlineFont(fontAt(source, 10)), new GlyphOutlineCache(), undefined, view, programs).program());
      return { status, size: programs.size };
    };
    expect([pinnedIn(counted), pinnedIn(counted - 1)]).toStrictEqual([
      { status: { kind: 'drawable' }, size: counted },
      {
        status: {
          kind: 'not-kept',
          detail: `the program fontProvider gave counts ${String(counted)} bytes, which does not fit the ${String(counted - 1)} bytes held for font programs`,
        },
        size: 0,
      },
    ]);
  });

  it('counts a buffer once for all the replacement programs that lie in it, and an equal buffer again', () => {
    const data = program(0);
    const buffer = new Uint8Array(2 * data.length);
    buffer.set(data, 0);
    buffer.set(data, data.length);
    const source = fontDocument([missingFont(10), missingDescriptor(11), missingFont(20), missingDescriptor(21), missingFont(30), missingDescriptor(31)]);
    const programs = new FontPrograms<KeptProgram>();
    const sizeAfter = (number: number, given: Uint8Array) => {
      const status = inOperation(() =>
        fontOutlines(source, outlineFont(fontAt(source, number)), new GlyphOutlineCache(), undefined, given, programs).program(),
      );
      return { status: status.kind, size: programs.size };
    };
    expect([
      sizeAfter(10, buffer.subarray(0, data.length)),
      sizeAfter(20, buffer.subarray(data.length)),
      sizeAfter(30, buffer.slice().subarray(0, data.length)),
    ]).toStrictEqual([
      { status: 'drawable', size: 1024 + buffer.length },
      { status: 'drawable', size: 2 * 1024 + buffer.length },
      { status: 'drawable', size: 3 * 1024 + 2 * buffer.length },
    ]);
  });

  it('never drops a replacement program for a program the document embeds, which is not kept when it does not fit beside it', () => {
    const given = program(0);
    const embedded = program(100);
    const source = fontDocument([missingFont(10), missingDescriptor(11), ...trueTypeFont(20, 100), streamObject(100, embedded)]);
    // Room for either program alone, and for the replacement with its lookups, not for both programs.
    const programs = new FontPrograms<KeptProgram>(KEPT_BYTES(embedded) + LOOKUP_BYTES);
    const replaced = fontOutlines(source, outlineFont(fontAt(source, 10)), new GlyphOutlineCache(), undefined, given, programs);
    expect(inOperation(() => replaced.program())).toStrictEqual({ kind: 'drawable' });
    const own = fontOutlines(source, outlineFont(fontAt(source, 20)), new GlyphOutlineCache(), undefined, undefined, programs);
    expect(inOperation(() => own.program())).toStrictEqual({
      kind: 'not-kept',
      detail: `the font program counts ${String(KEPT_BYTES(embedded))} bytes, which does not fit the ${String(KEPT_BYTES(embedded) + LOOKUP_BYTES)} bytes held for font programs beside the ${String(KEPT_BYTES(given))} bytes of the programs fontProvider gave`,
    });
    expect(programs.size).toBe(KEPT_BYTES(given));
    expect(inOperation(() => kindOf(replaced.outline(glyphA(fontAt(source, 10)))))).toBe('outline');
    expect(programs.size).toBe(KEPT_BYTES(given) + LOOKUP_BYTES);
  });
});

// A Type 0 font, object `number`, whose CIDFontType0 descendant embeds no program, which a replacement program draws.
const missingType0 = (number: number): TestObject => ({
  number,
  body: `<</Type/Font/Subtype/Type0/BaseFont/Missing/Encoding/Identity-H/DescendantFonts[<</Type/Font/Subtype/CIDFontType0/BaseFont/Missing/CIDSystemInfo<</Registry(Adobe)/Ordering(Identity)/Supplement 0>>/FontDescriptor ${String(number + 1)} 0 R>>]>>`,
});

const BOX = [0, 0, 500, 700] as const;

// The bytes of the CFF INDEX at `at` (Adobe Technical Note #5176, 5): a Card16 count, 2 bytes alone when it is 0, else an OffSize, count + 1 offsets of that size, and the data, whose length is the last offset less 1.
const indexLength = (data: Uint8Array, at: number): number => {
  const count = (data[at] ?? 0) * 256 + (data[at + 1] ?? 0);
  if (count === 0) {
    return 2;
  }
  const size = data[at + 2] ?? 0;
  const last = at + 3 + count * size;
  let offset = 0;
  for (let index = 0; index < size; index++) {
    offset = offset * 256 + (data[last + index] ?? 0);
  }
  return 3 + (count + 1) * size + offset - 1;
};

// The count of a store after the program of `number` asks whether it can be drawn, given `data` in place of its own.
// The charges of successive reads, with the bytes the store counts after them.
interface Charges {
  readonly charges: ReadonlyArray<number>;
  readonly size: number;
}

// A kind of result, or of program status, with the bytes the store counts after it.
interface Counted {
  readonly kind: string;
  readonly size: number;
}

const countWith = (source: DocumentInternals, number: number, data: Uint8Array): Counted => {
  const programs = new FontPrograms<KeptProgram>();
  const outlines = fontOutlines(source, outlineFont(fontAt(source, number)), new GlyphOutlineCache(), undefined, data, programs);
  return { kind: inOperation(() => outlines.program()).kind, size: programs.size };
};

describe('what a kept program is counted for', () => {
  it('counts a CID-keyed CFF program its data, 58 bytes for each glyph of its charset and 1,024 for each Font DICT', () => {
    const data = syntheticCffTable({
      name: 'Cid',
      characters: [],
      glyphs: [{ advance: 0 }, { advance: 500, box: BOX, cid: 5 }, { advance: 500, box: BOX, cid: 6, fd: 1 }, { advance: 500, box: BOX, cid: 9 }],
      keying: { kind: 'cid', fontDicts: [{}, {}] },
    }).bytes;
    const source = fontDocument([missingType0(10), missingDescriptor(11)]);
    expect(countWith(source, 10, data)).toStrictEqual({ kind: 'drawable', size: 1024 + data.length + 4 * 58 + 2 * 1024 });
  });

  it('counts a name-keyed CFF program its glyph names too, 80 bytes for each glyph and the bytes of its String INDEX', () => {
    const table = syntheticCffTable({
      name: 'Named',
      characters: [],
      glyphs: [{ advance: 0 }, { advance: 500, box: BOX, sid: 34 }, { advance: 500, box: BOX, sid: 35 }, { advance: 500, box: BOX }],
    });
    const data = table.bytes;
    const source = fontDocument([missingFont(10), missingDescriptor(11)]);
    expect(countWith(source, 10, data)).toStrictEqual({
      kind: 'drawable',
      size: 1024 + data.length + 4 * 58 + 1024 + 4 * 80 + indexLength(data, table.layout.topDict[1]),
    });
  });

  it('does not pin a name-keyed CFF program a Type 0 font cannot use', () => {
    const data = syntheticCffTable({ name: 'Named', characters: [], glyphs: [{ advance: 0 }, { advance: 500, box: BOX, sid: 34 }] }).bytes;
    const source = fontDocument([missingType0(10), missingDescriptor(11)]);
    expect(countWith(source, 10, data)).toStrictEqual({ kind: 'cannot-draw', size: 0 });
  });

  it('counts the post names a simple TrueType font selects through, 80 bytes and a byte per character for each, while they fit', () => {
    // No cmap subtable, so A is found by its post name: .notdef, A and B, 9 characters.
    const data = syntheticTrueType({
      name: 'Named',
      glyphs: [{ advance: 500 }, { advance: 500, box: BOX }, { advance: 500, box: BOX }],
      characters: [],
      cmapSubtables: [],
      post: { names: [0, 'A', 'B'] },
    });
    const names = 3 * 80 + 9;
    const read = (maxBytes: number): Counted => {
      const source = fontDocument([...trueTypeFont(10, 100), streamObject(100, data)]);
      const programs = new FontPrograms<KeptProgram>(maxBytes);
      const outlines = fontOutlines(source, outlineFont(fontAt(source, 10)), new GlyphOutlineCache(), undefined, undefined, programs);
      return { kind: inOperation(() => kindOf(outlines.outline(glyphA(fontAt(source, 10))))), size: programs.size };
    };
    expect(read(KEPT_BYTES(data) + names)).toStrictEqual({ kind: 'outline', size: KEPT_BYTES(data) + names });
    expect(read(KEPT_BYTES(data) + names - 1)).toStrictEqual({
      kind: `not-kept: the font program with its post names counts ${String(KEPT_BYTES(data) + names)} bytes, which does not fit the ${String(KEPT_BYTES(data) + names - 1)} bytes held for font programs`,
      size: KEPT_BYTES(data),
    });
  });

  it('keeps a glyph refused for a glyph-outline limit while it fits, a byte for each glyph of the program and 4,096 for the first error of the limit, and reads it again, charged again, when it does not', () => {
    // Glyph 1 is a box and glyph k + 1 places glyph k, so A, glyph 19, passes the 16 levels of composites glyph-outline-depth allows after 17 component records, 17 × 16 bytes.
    const chain = Array.from({ length: 18 }, (_, index): SyntheticGlyph => ({ advance: 300, components: [{ glyph: index + 1 }] }));
    const data = syntheticTrueType({ name: 'Deep', glyphs: [{ advance: 500 }, { advance: 300, box: [0, 0, 200, 300] }, ...chain], characters: [[0x41, 19]] });
    const refusal = 20 + 4096;
    const reads = (maxBytes: number): Charges => {
      const source = fontDocument([...trueTypeFont(10, 100), streamObject(100, data)]);
      const programs = new FontPrograms<KeptProgram>(maxBytes);
      const outlines = fontOutlines(source, outlineFont(fontAt(source, 10)), new GlyphOutlineCache(), undefined, undefined, programs);
      inOperation(() => outlines.program());
      const charges = [0, 1].map(() => charged(() => outlines.outline(glyphA(fontAt(source, 10)))));
      return { charges, size: programs.size };
    };
    expect(reads(KEPT_BYTES(data) + LOOKUP_BYTES + refusal)).toStrictEqual({ charges: [272, 0], size: KEPT_BYTES(data) + LOOKUP_BYTES + refusal });
    expect(reads(KEPT_BYTES(data) + LOOKUP_BYTES + refusal - 1)).toStrictEqual({ charges: [272, 272], size: KEPT_BYTES(data) + LOOKUP_BYTES });
  });

  it('does not keep a program whose decoded data passes the bytes the store holds, when the document allows more', () => {
    const data = program(0);
    const source = fontDocument([...trueTypeFont(10, 100), streamObject(100, data)]);
    const programs = new FontPrograms<KeptProgram>(data.length - 1);
    const outlines = fontOutlines(source, outlineFont(fontAt(source, 10)), new GlyphOutlineCache(), undefined, undefined, programs);
    expect(inOperation(() => outlines.program())).toStrictEqual({
      kind: 'not-kept',
      detail: `the decoded font program passes the ${String(data.length - 1)} bytes held for font programs`,
    });
    // The verdict is kept for the font, too large for the store itself, so that the stream is not decoded again.
    expect(programs.size).toBe(0);
    expect(charged(() => outlines.program())).toBe(0);
  });
});

// A simple font, object `number`, whose descriptor names the FontFile3 Type1C stream `stream`, a CFF program whose glyph A is SID 34; WinAnsiEncoding selects A by name.
const cffFont = (number: number, stream: number): ReadonlyArray<TestObject> => [
  {
    number,
    body: `<</Type/Font/Subtype/Type1/BaseFont/Shared/Encoding/WinAnsiEncoding/FirstChar 65/LastChar 65/Widths[500]/FontDescriptor ${String(number + 1)} 0 R>>`,
  },
  { number: number + 1, body: `<</Type/FontDescriptor/FontName/Shared/Flags 32/Ascent 800/Descent -200/FontFile3 ${String(stream)} 0 R>>` },
];

const cffData = syntheticCffTable({ name: 'Shared', characters: [], glyphs: [{ advance: 0 }, { advance: 500, box: BOX, sid: 34 }] }).bytes;

// Fonts 10, 20 and 30 naming three streams of the same program, the third stream's dictionary holding the `entries` given the bytes one program is counted for, in a store with room for two programs and a byte less than a third: the charges of reading A, B and, after C is read, B again, and the bytes the store counts after them.
// C's read drops A, the least recently used, once it is counted; when C's stream states a decoded length that needs B's room too, B is dropped before C is decoded and read again, charged its data.
const rereads = (kind: 'truetype' | 'cff', entries: (kept: number) => string, options: LoadOptions = {}): Charges => {
  const bytes = kind === 'truetype' ? program(0) : cffData;
  const font = kind === 'truetype' ? trueTypeFont : cffFont;
  const dictionary = kind === 'truetype' ? '' : '/Subtype/Type1C';
  const stream = (number: number, extra: string): TestObject => ({ number, body: streamBody(`${dictionary}${extra}`, latin1Text(bytes)) });
  const one = new FontPrograms<KeptProgram>();
  const alone = fontDocument([...font(10, 100), stream(100, '')], options);
  inOperation(() => fontOutlines(alone, outlineFont(fontAt(alone, 10)), new GlyphOutlineCache(), undefined, undefined, one).program());
  const objects = [...font(10, 100), ...font(20, 200), ...font(30, 300), stream(100, ''), stream(200, ''), stream(300, entries(one.size))];
  const source = fontDocument(objects, options);
  const programs = new FontPrograms<KeptProgram>(3 * one.size - 1);
  const cache = new GlyphOutlineCache();
  const [a, b, c] = [10, 20, 30].map(number => fontOutlines(source, outlineFont(fontAt(source, number)), cache, undefined, undefined, programs));
  const charges = [a, b].map(outlines => programCharge(outlines));
  expect(programCharge(c)).toBeGreaterThan(bytes.length);
  return { charges: [...charges, programCharge(b)], size: programs.size };
};

// The dictionary entry `entry` stating a decoded length of twice what one program is counted for, which needs the room of both programs kept.
const overstated =
  (entry: string) =>
  (kept: number): string =>
    `/${entry} ${String(2 * kept)}`;

// The dictionary entries `entries`, whatever one program is counted for.
const stating = (entries: string) => (): string => entries;

describe('room made before a program is decoded', () => {
  const data = program(0);
  const kept = KEPT_BYTES(data);

  it('drops only what counting the program needs when its stream states no decoded length, or states its own', () => {
    const plain = rereads('truetype', stating(''));
    const first = plain.charges[0] ?? 0;
    expect(first).toBeGreaterThan(data.length);
    expect(plain).toStrictEqual({ charges: [first, first, 0], size: 2 * kept });
    expect(rereads('truetype', stating(`/Length1 ${String(data.length)}`))).toStrictEqual({ charges: [first, first, 0], size: 2 * kept });
  });

  it('drops the programs a stated Length1 needs room for before the program is decoded, even when it overstates', () => {
    const first = rereads('truetype', stating('')).charges[0] ?? 0;
    expect(rereads('truetype', overstated('Length1'))).toStrictEqual({ charges: [first, first, data.length], size: 2 * kept });
  });

  it('ignores a stated length past the document maxDecodedBytes, which the decode cannot produce', () => {
    // Room for B is needed when the length is 2 × data + 1,024 or more; the document allows exactly that.
    const limit = 2 * data.length + 1024;
    const at = rereads('truetype', stating(`/Length1 ${String(limit)}`), { maxDecodedBytes: limit });
    const past = rereads('truetype', stating(`/Length1 ${String(limit + 1)}`), { maxDecodedBytes: limit });
    expect([at.charges[2], past.charges[2]]).toStrictEqual([data.length, 0]);
  });

  it('reads DL, not Length1, from a FontFile3 stream, and Length1, not DL, from a FontFile2 stream', () => {
    expect([rereads('cff', overstated('DL')).charges[2], rereads('cff', overstated('Length1')).charges[2]]).toStrictEqual([cffData.length, 0]);
    expect([rereads('truetype', overstated('Length1')).charges[2], rereads('truetype', overstated('DL')).charges[2]]).toStrictEqual([data.length, 0]);
  });
});

// Font 10, whose program's glyph 1 is one contour of `points` points; A selects glyph 2, which places glyph 1 `twice` or once, B glyph 3, which places it once, C glyph 1 itself, and D glyph 4, which places glyph 3. Returned with the program's data and the store's count and the charges of `drawn`, A and B by default, after C, in a store of `maxBytes`.
const reuse = (points: number, twice: boolean) => {
  const contour = Array.from({ length: points }, (_, index) => [(index % 50) * 10, (index * 7) % 300, index % 3 !== 1] as const);
  const data = syntheticTrueType({
    name: 'Reused',
    glyphs: [
      { advance: 500 },
      { advance: 500, contours: [contour] },
      { advance: 500, components: twice ? [{ glyph: 1 }, { glyph: 1, offset: [400, 0] }] : [{ glyph: 1 }] },
      { advance: 500, components: [{ glyph: 1, offset: [0, 300] }] },
      { advance: 500, components: [{ glyph: 3, offset: [100, 0] }] },
    ],
    characters: [
      [0x41, 2],
      [0x42, 3],
      [0x43, 1],
      [0x44, 4],
    ],
  });
  const source = fontDocument([
    {
      number: 10,
      body: '<</Type/Font/Subtype/TrueType/BaseFont/Reused/Encoding/WinAnsiEncoding/FirstChar 65/LastChar 68/Widths[500 500 500 500]/FontDescriptor 11 0 R>>',
    },
    { number: 11, body: '<</Type/FontDescriptor/FontName/Reused/Flags 32/Ascent 800/Descent -200/FontFile2 100 0 R>>' },
    streamObject(100, data),
  ]);
  const glyphOf = (character: string): FontGlyph => {
    const result = inOperation(() => fontAt(source, 10).glyphs(latin1Bytes(character), Number.POSITIVE_INFINITY, { checks: 0 }));
    const [glyph] = result.kind === 'glyphs' ? result.glyphs : [];
    if (glyph === undefined) {
      throw new Error(`${character} does not split`);
    }
    return glyph;
  };
  // The bytes the store counts after C, then after `drawn`, with the charges of `drawn`.
  const counts = (maxBytes: number, drawn: ReadonlyArray<string> = ['A', 'B']) => {
    const programs = new FontPrograms<KeptProgram>(maxBytes);
    const outlines = fontOutlines(source, outlineFont(fontAt(source, 10)), new GlyphOutlineCache(), undefined, undefined, programs);
    expect(inOperation(() => outlines.outline(glyphOf('C')).kind)).toBe('outline');
    const before = programs.size;
    const charges = drawn.map(character =>
      charged(() => {
        expect(outlines.outline(glyphOf(character)).kind).toBe('outline');
      }),
    );
    return { sizes: [before, programs.size], charges };
  };
  return { data, counts };
};

// C, glyph 1 drawn alone, keeps nothing for reuse: the program counts 1,024 bytes and its data, and its (3, 1) subtable 72 bytes for each of its 5 segments, A, B, C, D and the closing 0xFFFF. Glyph 1 kept for reuse counts 16 units for its entry and one for each point, 56 bytes a unit.
describe('component glyphs a kept TrueType program keeps for reuse', () => {
  it('counts a component kept for reuse in the store, keeping it when it fits exactly and reading it again, charged again, when it does not', () => {
    const points = 40;
    const { data, counts } = reuse(points, true);
    const plain = counts(Number.MAX_SAFE_INTEGER).sizes[0] ?? 0;
    expect(plain).toBe(KEPT_BYTES(data) + 5 * 72);
    const reused = (16 + points) * 56;
    // Kept: A reads glyph 1's 40 points once, copies them twice and holds the 80 points of its own outline, with 2 component records; B copies them once and holds its 40, with 1 record.
    expect(counts(plain + reused)).toStrictEqual({ sizes: [plain, plain + reused], charges: [16 * (5 * points + 2), 16 * (2 * points + 1)] });
    // Not kept: every placement reads glyph 1 again.
    expect(counts(plain + reused - 1)).toStrictEqual({ sizes: [plain, plain], charges: [16 * (6 * points + 2), 16 * (3 * points + 1)] });
  });

  it('counts each component kept for reuse inside a component, as well as the component itself', () => {
    const points = 40;
    const { data, counts } = reuse(points, true);
    const plain = KEPT_BYTES(data) + 5 * 72;
    // D reads glyph 1 inside glyph 3 and keeps both, each of 40 points; it holds glyph 1's points read, copied into glyph 3, copied into D and in D's outline, with 2 component records.
    expect(counts(Number.MAX_SAFE_INTEGER, ['D'])).toStrictEqual({ sizes: [plain, plain + 2 * (16 + points) * 56], charges: [16 * (4 * points + 2)] });
  });

  it('counts nothing for a component past MAX_REUSED_POINTS, which is not kept however much room the store has', () => {
    // 65,520 points and the entry's 16 units fill MAX_REUSED_POINTS exactly; a point more passes it. A copies or reads glyph 1 once, B again.
    const results = [65_520, 65_521].map(points => {
      const { data, counts } = reuse(points, false);
      return { points, plain: KEPT_BYTES(data) + 5 * 72, ...counts(Number.MAX_SAFE_INTEGER) };
    });
    expect(results.map(({ points, plain, sizes, charges }) => ({ points, sizes: sizes.map(size => size - plain), charges }))).toStrictEqual([
      { points: 65_520, sizes: [0, 65_536 * 56], charges: [16 * (3 * 65_520 + 1), 16 * (2 * 65_520 + 1)] },
      { points: 65_521, sizes: [0, 0], charges: [16 * (3 * 65_521 + 1), 16 * (3 * 65_521 + 1)] },
    ]);
  });
});
