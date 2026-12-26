import type { LoadedDocument } from '../../document/loadDocument.ts';
import type { CMapProvider } from '../../font/cmap/cmapProvider.ts';
import type { MissingFont } from '../../font/glyph/fontProvider.ts';
import type { ReadonlyPdfDirectObject } from '../../object/pdfObject.ts';
import type { TestObject } from '../../testing/pdfBuilder.ts';
import type { SyntheticGlyph } from '../../testing/syntheticTrueType.ts';
import type { FontGlyphOutline, GlyphOutlineFont, GlyphOutlineReader, GlyphOutlineReaderOptions } from './glyphOutlineReader.ts';
import type { PaintGlyphOutline, WalkGeometryOptions } from './walkGeometry.ts';

import { describe, expect, it } from 'vitest';

import { createBudget } from '../../document/budget.ts';
import { loadDocument } from '../../document/loadDocument.ts';
import { InvalidArgumentError } from '../../error/invalidArgumentError.ts';
import { ResourceLimitError } from '../../error/resourceLimitError.ts';
import { writtenForm } from '../../font/writtenForm.ts';
import { pdfName, pdfReference, pdfString } from '../../object/pdfObject.ts';
import { ownedCopy } from '../../object/publicObject.ts';
import { withOperation } from '../../operation/operation.ts';
import { latin1Text, streamBody } from '../../testing/pdfBuilder.ts';
import { dictNumber, syntheticCffTable } from '../../testing/syntheticCff.ts';
import { syntheticTrueType } from '../../testing/syntheticTrueType.ts';
import { textPdfBytes } from '../../testing/textPdf.ts';

import { createGlyphOutlineReader, DirectKeys } from './glyphOutlineReader.ts';
import { walkGeometry } from './walkGeometry.ts';

// A square of side `size` from the origin, as a TrueType contour of on-curve points.
const square = (size: number): SyntheticGlyph => ({
  advance: 600,
  box: [0, 0, size, size],
  contours: [
    [
      [0, 0, true],
      [size, 0, true],
      [size, size, true],
      [0, size, true],
    ],
  ],
});

// A polygon of `points` on-curve points.
const polygon = (points: number): SyntheticGlyph => ({
  advance: 600,
  box: [0, 0, 100, 499],
  contours: [Array.from({ length: points }, (_, index) => [(index % 2) * 100, Math.floor(index / 2) % 500, true] as const)],
});

// Five glyphs whose outlines all differ, .notdef a square of 100 and glyph n a square of 100 × (n + 1), so that a code given another glyph gives another outline; at 2,048 units to the em, so that glyph space differs from font units.
const GLYPHS: ReadonlyArray<SyntheticGlyph> = [square(100), square(200), square(300), square(400), square(500)];
const PROGRAM = syntheticTrueType({
  name: 'Reader',
  unitsPerEm: 2048,
  glyphs: GLYPHS,
  characters: [
    [0x41, 1],
    [0x42, 2],
    [0x43, 3],
    [0x44, 4],
  ],
});

// Adobe Technical Note #5177, Appendix A: a Type 2 charstring that draws a square of side `size` from the origin with rmoveto, three rlineto and endchar.
const cffSquare = (size: number): Array<number> => [
  ...[0, 0].flatMap(dictNumber),
  21,
  ...[size, 0].flatMap(dictNumber),
  5,
  ...[0, size].flatMap(dictNumber),
  5,
  ...[-size, 0].flatMap(dictNumber),
  5,
  14,
];

// A name-keyed CFF program whose glyphs after .notdef are A, B and C (SIDs 34 to 36), squares of 200, 300 and 400.
const NAME_KEYED_CFF = syntheticCffTable({
  name: 'Reader',
  characters: [],
  glyphs: [{ advance: 500, data: cffSquare(100) }, ...[200, 300, 400].map((size, index) => ({ advance: 500, sid: 34 + index, data: cffSquare(size) }))],
}).bytes;

// A CID-keyed CFF program whose glyphs 1 to 3 have CIDs 3, 1 and 2, squares of 200, 300 and 400, so that a CID read as a glyph index gives another outline.
const CID_KEYED_CFF = syntheticCffTable({
  name: 'Reader',
  characters: [],
  keying: { kind: 'cid', fontDicts: [{}] },
  glyphs: [{ advance: 500, data: cffSquare(100) }, ...[3, 1, 2].map((cid, index) => ({ advance: 500, cid, data: cffSquare(200 + 100 * index) }))],
}).bytes;

// The descriptor 122 of every font below, embedding the stream 123 under `file`, or nothing.
const descriptor = (flags: number, file?: string): TestObject => ({
  number: 122,
  body: `<</Type/FontDescriptor/FontName/Reader/Flags ${String(flags)}/Ascent 800/Descent -200${file === undefined ? '' : `/${file} 123 0 R`}>>`,
});
const programStream = (bytes: Uint8Array, dictionary = ''): TestObject => ({ number: 123, body: streamBody(dictionary, latin1Text(bytes)) });

const SIMPLE_TRUETYPE =
  '<</Type/Font/Subtype/TrueType/BaseFont/Reader/Encoding/WinAnsiEncoding/FirstChar 65/LastChar 69/Widths[600 600 600 600 600]/FontDescriptor 122 0 R>>';

// A simple TrueType font, object 120, embedding `program`, or none.
const simpleTrueType = (program?: Uint8Array): ReadonlyArray<TestObject> => [
  { number: 120, body: SIMPLE_TRUETYPE },
  descriptor(32, program === undefined ? undefined : 'FontFile2'),
  ...(program === undefined ? [] : [programStream(program)]),
];

// A Type 0 font, object 120, under `encoding`, with the CIDFont 121 of `descendant` entries, whose descriptor embeds `program` under `file`.
const type0 = (encoding: string, descendant: string, file: string, program: Uint8Array, dictionary = ''): ReadonlyArray<TestObject> => [
  { number: 120, body: `<</Type/Font/Subtype/Type0/BaseFont/Reader/Encoding${encoding}/DescendantFonts[121 0 R]>>` },
  {
    number: 121,
    body: `<</Type/Font/BaseFont/Reader/CIDSystemInfo<</Registry(Adobe)/Ordering(Identity)/Supplement 0>>/FontDescriptor 122 0 R${descendant}>>`,
  },
  descriptor(4, file),
  programStream(program, dictionary),
];

// An embedded CMap, object 124, with one-byte codes <00> to <80> and two-byte codes <8140> to <9FFC>: <41> selects CID 1, <8141> CID 3, and <8120>, a code of no range, consumed whole as two bytes (ISO 32000-1:2008, 9.7.6.3), CID 2 by a notdef range; every other valid code CID 0.
const MIXED_CMAP: TestObject = {
  number: 124,
  body: streamBody(
    '/Type/CMap/CMapName/Reader-H',
    [
      '/CIDInit /ProcSet findresource begin 12 dict begin begincmap',
      '/CIDSystemInfo <</Registry (Adobe) /Ordering (Identity) /Supplement 0>> def /CMapName /Reader-H def /CMapType 1 def',
      '2 begincodespacerange <00> <80> <8140> <9FFC> endcodespacerange',
      '2 begincidchar <41> 1 <8141> 3 endcidchar',
      '1 beginnotdefrange <8120> <8120> 2 endnotdefrange',
      'endcmap CMapName currentdict /CMap defineresource pop end end',
    ].join('\n'),
  ),
};

const FONT = pdfReference(120, 0);
const READ: WalkGeometryOptions = { glyphOutlines: 'read' };

const pageOf = (content: string, objects: ReadonlyArray<TestObject>, resources = '/Font<</F1 120 0 R>>'): Uint8Array =>
  textPdfBytes({ pages: [{ content: `BT /F1 10 Tf ${content} ET`, resources }], objects });

// Each code walkGeometry gives a glyph of on the page, with the glyph's outline, in the order the codes are first shown; every glyph of one code must have the same outline.
const walkedOutlines = (document: LoadedDocument, options: WalkGeometryOptions = READ): Map<number, PaintGlyphOutline | undefined> => {
  const outlines = new Map<number, PaintGlyphOutline | undefined>();
  walkGeometry(
    document,
    0,
    item => {
      for (const { code, outline } of item.operation === 'clip' ? (item.clip.glyphs ?? []) : (item.glyphs ?? [])) {
        if (outlines.has(code)) {
          expect(outlines.get(code)).toStrictEqual(outline);
        }
        outlines.set(code, outline);
      }
      return undefined;
    },
    { ...READ, ...options },
  );
  return outlines;
};

// What the reader and walkGeometry give for the codes the page shows, each on a document of its own, with the outlines' glyph indices, which must all differ.
const agreement = (
  bytes: Uint8Array,
  font: (document: LoadedDocument) => GlyphOutlineFont,
  options: GlyphOutlineReaderOptions = {},
): readonly [ReadonlyArray<readonly [number, FontGlyphOutline]>, ReadonlyArray<readonly [number, PaintGlyphOutline | undefined]>] => {
  const walked = walkedOutlines(loadDocument(bytes), options);
  const document = loadDocument(bytes);
  const read = createGlyphOutlineReader(document, options)(font(document), walked.keys());
  return [[...read], [...walked]];
};

const glyphsOf = (outlines: ReadonlyArray<readonly [number, FontGlyphOutline | undefined]>): ReadonlyArray<unknown> =>
  outlines.map(([code, outline]) => [code, outline?.kind === 'outline' ? [outline.glyph, outline.program] : outline]);

// The font `name` of page 0's Resources, F1 by default, a font dictionary written directly there, as LoadedDocument.read gives it.
const directFont = (document: LoadedDocument, name = 'F1'): GlyphOutlineFont => {
  const page = document.read(pdfReference(3, 0));
  const resources = page.kind === 'dictionary' ? page.entries.get(pdfName('Resources').bytes) : undefined;
  const fonts = resources?.kind === 'dictionary' ? resources.entries.get(pdfName('Font').bytes) : undefined;
  const font: ReadonlyPdfDirectObject | undefined = fonts?.kind === 'dictionary' ? fonts.entries.get(pdfName(name).bytes) : undefined;
  if (font?.kind !== 'dictionary') {
    throw new Error(`the page has no direct font ${name}`);
  }
  return font;
};

// The Font entry of object 128, a font dictionary written directly there.
const heldFont = (document: LoadedDocument): GlyphOutlineFont => {
  const holder = document.read(pdfReference(128, 0));
  const font = holder.kind === 'dictionary' ? holder.entries.get(pdfName('Font').bytes) : undefined;
  if (font?.kind !== 'dictionary') {
    throw new Error('object 128 holds no font');
  }
  return font;
};

// The size of the map `call` gives, or the reason of the ResourceLimitError it throws.
const sizeOrReason = (call: () => ReadonlyMap<number, FontGlyphOutline>): number | string => {
  try {
    return call().size;
  } catch (error: unknown) {
    if (error instanceof ResourceLimitError) {
      return error.reason;
    }
    throw error;
  }
};

// The message of the InvalidArgumentError `call` throws, or `accepted`.
const refused = (call: () => void): string => {
  try {
    call();
  } catch (error: unknown) {
    if (error instanceof InvalidArgumentError) {
      return error.message;
    }
    throw error;
  }
  return 'accepted';
};

describe('agreement with walkGeometry', () => {
  it.each<readonly [string, Uint8Array, ReadonlyArray<unknown>]>([
    // WinAnsiEncoding names A to D, which the program's cmap maps to glyphs 1 to 4 (ISO 32000-1:2008, 9.6.6.4); E, which it does not map, gives .notdef.
    [
      'a simple TrueType font',
      pageOf('(ABCDEA) Tj', simpleTrueType(PROGRAM)),
      [65, 66, 67, 68, 69].map((code, index) => [code, [index === 4 ? 0 : index + 1, 'embedded']]),
    ],
    [
      'a name-keyed CFF font in FontFile3 Type1C',
      pageOf('(CAB) Tj', [
        {
          number: 120,
          body: '<</Type/Font/Subtype/Type1/BaseFont/Reader/Encoding/WinAnsiEncoding/FirstChar 65/LastChar 67/Widths[500 500 500]/FontDescriptor 122 0 R>>',
        },
        descriptor(32, 'FontFile3'),
        programStream(NAME_KEYED_CFF, '/Subtype/Type1C'),
      ]),
      [
        [67, [3, 'embedded']],
        [65, [1, 'embedded']],
        [66, [2, 'embedded']],
      ],
    ],
    [
      'a CID-keyed CFF font in FontFile3 CIDFontType0C',
      pageOf('<000100020003> Tj', type0('/Identity-H', '/Subtype/CIDFontType0', 'FontFile3', CID_KEYED_CFF, '/Subtype/CIDFontType0C')),
      [
        [1, [2, 'embedded']],
        [2, [3, 'embedded']],
        [3, [1, 'embedded']],
      ],
    ],
    [
      // CID 99 is past the program's last glyph, which gives .notdef.
      'a CIDFontType2 font under an Identity CIDToGIDMap, with a CID past the last glyph',
      pageOf('<0003000100630004> Tj', type0('/Identity-H', '/Subtype/CIDFontType2/CIDToGIDMap/Identity', 'FontFile2', PROGRAM)),
      [
        [3, [3, 'embedded']],
        [1, [1, 'embedded']],
        [99, [0, 'embedded']],
        [4, [4, 'embedded']],
      ],
    ],
    [
      // The map gives CID 1 glyph 4, CID 2 glyph 3 and CID 3 glyph 1, two bytes each from CID 0 (ISO 32000-1:2008, Table 117).
      'a CIDFontType2 font under a stream CIDToGIDMap',
      pageOf('<000100020003> Tj', [
        ...type0('/Identity-H', '/Subtype/CIDFontType2/CIDToGIDMap 125 0 R', 'FontFile2', PROGRAM),
        { number: 125, body: streamBody('', latin1Text(Uint8Array.of(0, 0, 0, 4, 0, 3, 0, 1))) },
      ]),
      [
        [1, [4, 'embedded']],
        [2, [3, 'embedded']],
        [3, [1, 'embedded']],
      ],
    ],
    [
      // <8199> is a valid code mapped to no CID, which gives CID 0 (9.7.6.3).
      'a Type 0 font under an embedded CMap of one- and two-byte codes, with an invalid code consumed whole',
      pageOf('<8120418141819941> Tj', [...type0(' 124 0 R', '/Subtype/CIDFontType2/CIDToGIDMap/Identity', 'FontFile2', PROGRAM), MIXED_CMAP]),
      [
        [0x81_20, [2, 'embedded']],
        [0x41, [1, 'embedded']],
        [0x81_41, [3, 'embedded']],
        [0x81_99, [0, 'embedded']],
      ],
    ],
  ])('gives what the walk gives each glyph for %s', (_, bytes, glyphs) => {
    const [read, walked] = agreement(bytes, () => FONT);
    expect(read).toStrictEqual(walked);
    expect(glyphsOf(read)).toStrictEqual(glyphs);
  });

  it('gives what the walk gives each glyph for a font written directly in the page resources, read through LoadedDocument.read', () => {
    const bytes = textPdfBytes({
      pages: [{ content: 'BT /F1 10 Tf (BAD) Tj ET', resources: `/Font<</F1 ${SIMPLE_TRUETYPE}>>` }],
      objects: [descriptor(32, 'FontFile2'), programStream(PROGRAM)],
    });
    const [read, walked] = agreement(bytes, directFont);
    expect(read).toStrictEqual(walked);
    expect(glyphsOf(read)).toStrictEqual([
      [66, [2, 'embedded']],
      [65, [1, 'embedded']],
      [68, [4, 'embedded']],
    ]);
  });

  it('gives not-embedded for a font that embeds no program, and the program fontProvider gives, as the walk does', () => {
    const bytes = pageOf('(BA) Tj', simpleTrueType());
    const [without, walkedWithout] = agreement(bytes, () => FONT);
    const [provided, walkedProvided] = agreement(bytes, () => FONT, { fontProvider: () => PROGRAM });
    expect([without, provided]).toStrictEqual([walkedWithout, walkedProvided]);
    expect([glyphsOf(without), glyphsOf(provided)]).toStrictEqual([
      [
        [66, { kind: 'unavailable', reason: 'not-embedded' }],
        [65, { kind: 'unavailable', reason: 'not-embedded' }],
      ],
      [
        [66, [2, 'provided']],
        [65, [1, 'provided']],
      ],
    ]);
  });

  it('gives type3 for every code of a Type 3 font, where the walk gives its text no glyphs', () => {
    const bytes = pageOf('(AB) Tj', [
      {
        number: 120,
        body: '<</Type/Font/Subtype/Type3/FontBBox[0 0 1000 1000]/FontMatrix[0.001 0 0 0.001 0 0]/CharProcs<</A 121 0 R/B 121 0 R>>/Encoding<</Differences[65/A/B]>>/FirstChar 65/LastChar 66/Widths[1000 1000]>>',
      },
      { number: 121, body: streamBody('', '1000 0 0 0 1000 1000 d1 0 0 1000 1000 re f') },
    ]);
    const paints: Array<unknown> = [];
    walkGeometry(
      loadDocument(bytes),
      0,
      item => {
        paints.push(item.operation === 'clip' ? item.operation : item.glyphs);
        return undefined;
      },
      READ,
    );
    const read = createGlyphOutlineReader(loadDocument(bytes))(FONT, [65, 66, 67]);
    expect([paints.length > 0, paints.every(glyphs => glyphs === undefined), [...read]]).toStrictEqual([
      true,
      true,
      [
        [65, { kind: 'unavailable', reason: 'type3' }],
        [66, { kind: 'unavailable', reason: 'type3' }],
        [67, { kind: 'unavailable', reason: 'type3' }],
      ],
    ]);
  });
});

// A program whose glyph A is a square of 900, in place of PROGRAM's 200, as object 125, to replace the program stream 123 with.
const OTHER_PROGRAM = syntheticTrueType({ name: 'Reader', unitsPerEm: 2048, glyphs: [square(100), square(900)], characters: [[0x41, 1]] });
const OTHER_STREAM: TestObject = { number: 125, body: streamBody('', latin1Text(OTHER_PROGRAM)) };
// An object no font reads.
const UNRELATED: TestObject = { number: 126, body: '<</Unrelated true>>' };

// The processed bytes `call` charges in a budget of its own.
const charged = (document: LoadedDocument, call: () => void): number => {
  const budget = createBudget([document]);
  budget.run(call);
  return budget.processedBytes.spent;
};

// The side of a square outline: its third point's x.
const side = (outline: FontGlyphOutline | undefined): number | string | undefined => (outline?.kind === 'outline' ? outline.path.points[2] : outline?.reason);

describe('codes', () => {
  const mixed = pageOf('(A) Tj', [...type0(' 124 0 R', '/Subtype/CIDFontType2/CIDToGIDMap/Identity', 'FontFile2', PROGRAM), MIXED_CMAP]);

  it.each([-1, 1.5, Number.NaN, 4_294_967_296])('refuses the code %s before reading anything', code => {
    const document = loadDocument(mixed);
    const read = createGlyphOutlineReader(document);
    const budget = createBudget([document]);
    expect(() => budget.run(() => read(FONT, [65, code]))).toThrow(InvalidArgumentError);
    expect(() => budget.run(() => read(FONT, [65, code]))).toThrow(expect.objectContaining({ reason: 'glyph-code', argument: 'codes' }));
    expect(budget.processedBytes.spent).toBe(0);
  });

  it('accepts 4,294,967,295, the largest four-byte code, which the mixed CMap reads as no code', () => {
    expect([...createGlyphOutlineReader(loadDocument(mixed))(FONT, [4_294_967_295])]).toStrictEqual([
      [4_294_967_295, { kind: 'unavailable', reason: 'not-a-code' }],
    ]);
  });

  it('accepts 65,536 codes and refuses the 65,537th', () => {
    const read = createGlyphOutlineReader(loadDocument(pageOf('(A) Tj', simpleTrueType(PROGRAM))));
    const codes = Array.from({ length: 65_536 }, (_, index) => index);
    expect(read(FONT, codes).size).toBe(65_536);
    expect(() => read(FONT, [...codes, 0])).toThrow(InvalidArgumentError);
    expect(() => read(FONT, [...codes, 0])).toThrow(expect.objectContaining({ reason: 'glyph-code' }));
  });

  it('reads a code of a simple font as one byte: 255 a code, 256 not', () => {
    const read = createGlyphOutlineReader(loadDocument(pageOf('(A) Tj', simpleTrueType(PROGRAM))));
    expect(glyphsOf([...read(FONT, [255, 256])])).toStrictEqual([
      [255, [0, 'embedded']],
      [256, { kind: 'unavailable', reason: 'not-a-code' }],
    ]);
  });

  it('gives not-a-code for 0x4142, which the mixed CMap reads as two one-byte codes, and reads 0x41 as one', () => {
    expect(glyphsOf([...createGlyphOutlineReader(loadDocument(mixed))(FONT, [0x41_42, 0x41])])).toStrictEqual([
      [0x41_42, { kind: 'unavailable', reason: 'not-a-code' }],
      [0x41, [1, 'embedded']],
    ]);
  });

  it('reads the shorter of two valid readings of one number', () => {
    // <41> and <0041> are both valid; <41> selects CID 1 and <0041> CID 3.
    const cmap: TestObject = {
      number: 124,
      body: streamBody(
        '/Type/CMap/CMapName/Reader-H',
        [
          '/CIDInit /ProcSet findresource begin 12 dict begin begincmap',
          '/CIDSystemInfo <</Registry (Adobe) /Ordering (Identity) /Supplement 0>> def /CMapName /Reader-H def /CMapType 1 def',
          '2 begincodespacerange <41> <41> <0000> <00FF> endcodespacerange',
          '2 begincidchar <41> 1 <0041> 3 endcidchar',
          'endcmap CMapName currentdict /CMap defineresource pop end end',
        ].join('\n'),
      ),
    };
    const bytes = pageOf('(A) Tj', [...type0(' 124 0 R', '/Subtype/CIDFontType2/CIDToGIDMap/Identity', 'FontFile2', PROGRAM), cmap]);
    expect(glyphsOf([...createGlyphOutlineReader(loadDocument(bytes))(FONT, [0x41])])).toStrictEqual([[0x41, [1, 'embedded']]]);
  });

  it('gives each distinct code once, in the order the codes first came', () => {
    const read = createGlyphOutlineReader(loadDocument(pageOf('(A) Tj', simpleTrueType(PROGRAM))));
    expect([...read(FONT, [66, 65, 66]).keys()]).toStrictEqual([66, 65]);
  });

  it('gives font-unreadable for every code of a Type 0 font whose predefined Encoding CMap is not supplied, where the walk shows its text no glyph', () => {
    const bytes = pageOf('<0041> Tj', type0('/UniJIS-UTF16-H', '/Subtype/CIDFontType2/CIDToGIDMap/Identity', 'FontFile2', PROGRAM));
    const paints: Array<unknown> = [];
    const walk = walkGeometry(
      loadDocument(bytes),
      0,
      item => {
        paints.push(item.operation === 'clip' ? item.operation : [item.operation, item.glyphs]);
        return undefined;
      },
      READ,
    );
    expect([paints, walk.warnings[0]?.code, [...createGlyphOutlineReader(loadDocument(bytes))(FONT, [0x41, 0x30_42])]]).toStrictEqual([
      [['text-fill', []]],
      'cmap-unavailable',
      [
        [0x41, { kind: 'unavailable', reason: 'font-unreadable' }],
        [0x30_42, { kind: 'unavailable', reason: 'font-unreadable' }],
      ],
    ]);
  });

  it('splits the codes of one call under one count of codespace checks', () => {
    // 100 four-byte codespace ranges, <FF000000> to <FF630000>, none of which any code below 65,536 falls in, so that each code is checked against every range at each length: 1,000 codes stay under the 10,000,000 checks a call may take, and 65,536 do not.
    const ranges = Array.from({ length: 100 }, (_, index) => {
      const bytes = `FF${index.toString(16).padStart(2, '0').toUpperCase()}0000`;
      return `<${bytes}> <${bytes}>`;
    });
    const cmap: TestObject = {
      number: 124,
      body: streamBody(
        '/Type/CMap/CMapName/Reader-H',
        [
          '/CIDInit /ProcSet findresource begin 12 dict begin begincmap',
          '/CIDSystemInfo <</Registry (Adobe) /Ordering (Identity) /Supplement 0>> def /CMapName /Reader-H def /CMapType 1 def',
          `100 begincodespacerange ${ranges.join(' ')} endcodespacerange`,
          'endcmap CMapName currentdict /CMap defineresource pop end end',
        ].join('\n'),
      ),
    };
    const bytes = pageOf('<FF000000> Tj', [...type0(' 124 0 R', '/Subtype/CIDFontType2/CIDToGIDMap/Identity', 'FontFile2', PROGRAM), cmap]);
    const read = createGlyphOutlineReader(loadDocument(bytes));
    const few = Array.from({ length: 1000 }, (_, index) => index);
    const all = Array.from({ length: 65_536 }, (_, index) => index);
    expect(read(FONT, few).size).toBe(1000);
    expect(() => read(FONT, all)).toThrow(ResourceLimitError);
    expect(() => read(FONT, all)).toThrow(expect.objectContaining({ reason: 'codespace-checks' }));
  });

  it('gives font-unreadable for every code of a value that is not a font dictionary', () => {
    const read = createGlyphOutlineReader(loadDocument(pageOf('(A) Tj', [{ number: 120, body: '42' }])));
    expect([...read(FONT, [65, 300])]).toStrictEqual([
      [65, { kind: 'unavailable', reason: 'font-unreadable' }],
      [300, { kind: 'unavailable', reason: 'font-unreadable' }],
    ]);
  });
});

describe('what the reader keeps between calls', () => {
  const objects = [...simpleTrueType(PROGRAM), OTHER_STREAM, UNRELATED];
  const bytes = pageOf('(A) Tj', objects);

  it('decodes the program at the first call and not at the next, and again in a new reader', () => {
    const document = loadDocument(bytes);
    const read = createGlyphOutlineReader(document);
    const first = charged(document, () => read(FONT, [65]));
    const repeat = charged(document, () => read(FONT, [66]));
    const again = charged(document, () => createGlyphOutlineReader(document)(FONT, [66]));
    // The first call parses the font's objects and decodes the program; the next reads the font's model again, but not the program, and charges its outline's 4 points at 16 bytes each, 64, among the 192; a new reader decodes the program again.
    expect([first, repeat, again]).toStrictEqual([6332, 192, 1156]);
  });

  it('keeps the program across an edit of an object no font reads and an object added', () => {
    const document = loadDocument(bytes);
    const read = createGlyphOutlineReader(document);
    read(FONT, [65]);
    document.set(pdfReference(126, 0), document.get(pdfReference(126, 0)));
    const afterSet = charged(document, () => read(FONT, [66]));
    document.object({ kind: 'null' });
    const afterObject = charged(document, () => read(FONT, [67]));
    // The repeat figure, 192, and a processed byte for the one entry of the document's edit log that the check of each call reads.
    expect([afterSet, afterObject]).toStrictEqual([193, 193]);
  });

  it('reads a program added at the number its descriptor named while it named no object, as the walk of the edited document does', () => {
    // The descriptor 122 names 123, which the file does not hold, so the font embeds no program; the next object added takes 123.
    const bytes = pageOf('(A) Tj', simpleTrueType(PROGRAM).slice(0, 2));
    const document = loadDocument(bytes);
    const read = createGlyphOutlineReader(document);
    const before = read(FONT, [65]).get(65);
    const added = document.object(loadDocument(pageOf('(A) Tj', simpleTrueType(PROGRAM))).get(pdfReference(123, 0)));
    const after = read(FONT, [65]).get(65);
    expect([added.objectNumber, before, after, side(after)]).toStrictEqual([
      123,
      { kind: 'unavailable', reason: 'not-embedded' },
      walkedOutlines(document).get(65),
      97.65625,
    ]);
  });

  it('reads the new program after an edit replaces the program stream', () => {
    const document = loadDocument(bytes);
    const read = createGlyphOutlineReader(document);
    const before = side(read(FONT, [65]).get(65));
    document.set(pdfReference(123, 0), document.get(pdfReference(125, 0)));
    const after = side(read(FONT, [65]).get(65));
    // At 2,048 units to the em, a square of 200 is 97.65625 glyph space units and one of 900 439.453125.
    expect([before, after]).toStrictEqual([97.65625, 439.453125]);
  });
});

// A simple TrueType font written directly with a Pad entry of `pad`, an integer or a string, so that each pad gives another written form.
const padded = (pad: number | string): string => SIMPLE_TRUETYPE.replace(/>>$/u, `/Pad ${typeof pad === 'number' ? String(pad) : `(${pad})`}>>`);
// The fonts of array 129, written directly, as LoadedDocument.read gives them.
const arrayFonts = (document: LoadedDocument): ReadonlyArray<GlyphOutlineFont> => {
  const array = document.read(pdfReference(129, 0));
  return (array.kind === 'array' ? array.items : []).flatMap(item => (item.kind === 'dictionary' ? [item] : []));
};

// A reader of a document whose array 129 holds `fonts`, each embedding PROGRAM, and the figure `call` charges after the reader read each of them once for A, in order.
const chargedAfterEach = (fonts: ReadonlyArray<string>, call: (read: GlyphOutlineReader, fonts: ReadonlyArray<GlyphOutlineFont>) => void): number => {
  const document = loadDocument(textPdfBytes({ pages: [], objects: [...simpleTrueType(PROGRAM).slice(1), { number: 129, body: `[${fonts.join(' ')}]` }] }));
  const read = createGlyphOutlineReader(document);
  const given = arrayFonts(document);
  for (const font of given) {
    read(font, [65]);
  }
  return charged(document, () => {
    call(read, given);
  });
};

describe('the bounds of what the reader keeps', () => {
  it('keeps what it read of 1,024 fonts, and reads the first again once 1,025 were read', () => {
    const figures = [1024, 1025].map(count => {
      const objects = [...simpleTrueType(PROGRAM).slice(1), ...Array.from({ length: count }, (_, index) => ({ number: 1000 + index, body: SIMPLE_TRUETYPE }))];
      const document = loadDocument(textPdfBytes({ pages: [], objects }));
      const read = createGlyphOutlineReader(document);
      for (let index = 0; index < count; index++) {
        read(pdfReference(1000 + index, 0), [65]);
      }
      return charged(document, () => read(pdfReference(1000, 0), [65]));
    });
    // A's 4 points at 16 bytes each, 64; once the reads of the first font were dropped, which drops its program, the program decoded again and A's outline read again, 1,156.
    expect(figures).toStrictEqual([64, 1156]);
  });

  it('keeps the key of the first of 1,024 direct forms, and gives it a new key once 1,025 were keyed', () => {
    const keys = [1024, 1025].map(count => {
      const document = loadDocument(
        textPdfBytes({ pages: [], objects: [{ number: 129, body: `[${Array.from({ length: count }, (_, index) => padded(index)).join(' ')}]` }] }),
      );
      const forms = arrayFonts(document).map(font => ownedCopy(font));
      return withOperation([], { maxProcessedBytes: Number.MAX_SAFE_INTEGER, maxImageBytes: Number.MAX_SAFE_INTEGER }, () => {
        const directKeys = new DirectKeys();
        for (const form of forms) {
          directKeys.keyOf(form);
        }
        const [first] = forms;
        return first === undefined ? undefined : directKeys.keyOf(first);
      });
    });
    expect(keys).toStrictEqual(['direct:glyph-outlines:0', 'direct:glyph-outlines:1025']);
  });

  it('drops the least recently used of 1,024 direct forms, not the oldest one that has been used since', () => {
    const document = loadDocument(
      textPdfBytes({ pages: [], objects: [{ number: 129, body: `[${Array.from({ length: 1025 }, (_, index) => padded(index)).join(' ')}]` }] }),
    );
    const forms = arrayFonts(document).map(font => ownedCopy(font));
    const keys = withOperation([], { maxProcessedBytes: Number.MAX_SAFE_INTEGER, maxImageBytes: Number.MAX_SAFE_INTEGER }, () => {
      const directKeys = new DirectKeys();
      const keyOf = (index: number): string | undefined => {
        const form = forms[index];
        return form === undefined ? undefined : directKeys.keyOf(form);
      };
      for (let index = 0; index < 1024; index++) {
        keyOf(index);
      }
      keyOf(0);
      keyOf(1024);
      return [keyOf(0), keyOf(1)];
    });
    expect(keys).toStrictEqual(['direct:glyph-outlines:0', 'direct:glyph-outlines:1025']);
  });

  it('reads a direct font again once 1,025 direct fonts were read, as the reads of 1,024 fonts are kept', () => {
    const figures = [1024, 1025].map(count =>
      chargedAfterEach(
        Array.from({ length: count }, (_, index) => padded(index)),
        (read, fonts) => {
          const [first] = fonts;
          if (first !== undefined) {
            read(first, [65]);
          }
        },
      ),
    );
    // Each direct form takes a key of its own, so the reads of the first font are dropped at the 1,025th font as for fonts by reference, whether or not its key is kept.
    expect(figures).toStrictEqual([64, 1156]);
  });

  it('keeps the key of a direct font whose written form is 4,194,304 bytes, and not of one a byte longer', () => {
    // Each call charges the walk that writes the form a processed byte for each step past MAX_COMPARED_FONT_STEPS, about one for each byte of the pad, and A's 64; a font given a new key reads A's outline again, 128 more beside the form's extra byte.
    const forms: Array<number | undefined> = [];
    const figures = [4_194_154, 4_194_155].map(pad =>
      chargedAfterEach([padded('a'.repeat(pad))], (read, fonts) => {
        const [font] = fonts;
        if (font !== undefined) {
          forms.push(writtenForm(ownedCopy(font), Number.MAX_SAFE_INTEGER).bytes?.length);
          read(font, [65]);
        }
      }),
    );
    expect([forms, figures]).toStrictEqual([
      [4_194_304, 4_194_305],
      [4_190_237, 4_190_366],
    ]);
  });

  it('keeps the keys of two direct fonts whose written forms are 4,194,304 bytes together, and drops the first for a byte more', () => {
    // The first font, kept, is charged A's 64; dropped, it takes a new key and reads A's outline again, 128 more.
    const forms: Array<number> = [];
    const figures = [4_193_997, 4_193_998].map(pad =>
      chargedAfterEach([padded('a'.repeat(10)), padded('a'.repeat(pad))], (read, fonts) => {
        forms.push(fonts.reduce((total, font) => total + (writtenForm(ownedCopy(font), Number.MAX_SAFE_INTEGER).bytes?.length ?? 0), 0));
        const [first] = fonts;
        if (first !== undefined) {
          read(first, [65]);
        }
      }),
    );
    expect([forms, figures]).toStrictEqual([
      [4_194_304, 4_194_305],
      [64, 192],
    ]);
  });
});

// Four fonts 140 to 143 that embed no program, of BaseFont F140 to F143, and the program a provider gives each, whose glyph A is a square of 200, 300, 400 and 500.
const PROVIDED_FONTS = [140, 141, 142, 143] as const;
const providedObjects: ReadonlyArray<TestObject> = PROVIDED_FONTS.flatMap(number => [
  {
    number,
    body: `<</Type/Font/Subtype/TrueType/BaseFont/F${String(number)}/Encoding/WinAnsiEncoding/FirstChar 65/LastChar 65/Widths[600]/FontDescriptor ${String(number + 10)} 0 R>>`,
  },
  { number: number + 10, body: `<</Type/FontDescriptor/FontName/F${String(number)}/Flags 32/Ascent 800/Descent -200>>` },
]);
const providedPrograms = new Map(
  PROVIDED_FONTS.map((number, index) => [
    `F${String(number)}`,
    syntheticTrueType({ name: `F${String(number)}`, unitsPerEm: 1000, glyphs: [square(100), square(200 + 100 * index)], characters: [[0x41, 1]] }),
  ]),
);
const provideByName = ({ name }: MissingFont): Uint8Array | undefined => (name === undefined ? undefined : providedPrograms.get(name));

describe('fontProvider', () => {
  it('releases the programs it gave at the end of every call, so that a font asked for after others gives what the walk of it alone gives', () => {
    // Room for three of the four programs: the bytes the store counts for one, times three.
    const one = createGlyphOutlineReader(loadDocument(textPdfBytes({ pages: [], objects: providedObjects })), { fontProvider: provideByName });
    expect(side(one(pdfReference(140, 0), [65]).get(65))).toBe(200);
    const maxFontBytes = 3 * (providedPrograms.get('F140')?.buffer.byteLength ?? 0) + 3 * 1024;
    const options = { fontProvider: provideByName, maxFontBytes };
    const read = createGlyphOutlineReader(loadDocument(textPdfBytes({ pages: [], objects: providedObjects })), options);
    const order = [140, 141, 142, 143, 140, 143];
    const results = order.map(number => read(pdfReference(number, 0), [65]).get(65));
    const alone = order.map(number =>
      walkedOutlines(
        loadDocument(
          textPdfBytes({
            pages: [{ content: `BT /F${String(number)} 10 Tf (A) Tj ET`, resources: `/Font<</F${String(number)} ${String(number)} 0 R>>` }],
            objects: providedObjects,
          }),
        ),
        options,
      ).get(65),
    );
    expect(results).toStrictEqual(alone);
    expect(results.map(outline => [side(outline), outline?.kind === 'outline' ? outline.program : undefined])).toStrictEqual([
      [200, 'provided'],
      [300, 'provided'],
      [400, 'provided'],
      [500, 'provided'],
      [200, 'provided'],
      [500, 'provided'],
    ]);
  });

  it('asks for a direct font read again at each call once per call, and draws from what it gives at every call', () => {
    const bytes = textPdfBytes({
      pages: [
        {
          content: 'BT /F1 10 Tf (A) Tj ET',
          resources: `/Font<</F1 <</Type/Font/Subtype/TrueType/BaseFont/F140/FirstChar 65/LastChar 65/Widths[600]/FontDescriptor 150 0 R>>>>`,
        },
      ],
      objects: providedObjects,
    });
    const document = loadDocument(bytes);
    let asked = 0;
    const read = createGlyphOutlineReader(document, {
      fontProvider: font => {
        asked++;
        return provideByName(font);
      },
    });
    const results = Array.from({ length: 10 }, () => read(directFont(document), [65]).get(65));
    expect([asked, results.map(outline => (outline?.kind === 'outline' ? [side(outline), outline.program] : outline))]).toStrictEqual([
      10,
      Array.from({ length: 10 }, () => [200, 'provided']),
    ]);
  });

  it('refuses a call of the reader from inside the provider, and is asked once per call for the font it was asked for', () => {
    const asked: Array<string | undefined> = [];
    const nested: Array<unknown> = [];
    const read = createGlyphOutlineReader(loadDocument(textPdfBytes({ pages: [], objects: providedObjects })), {
      fontProvider: font => {
        asked.push(font.name);
        if (nested.length === 0) {
          try {
            nested.push(read(pdfReference(141, 0), [65]));
          } catch (error: unknown) {
            nested.push(error);
          }
        }
        return provideByName(font);
      },
    });
    const results = [0, 1, 2, 3].map(() => side(read(pdfReference(140, 0), [65]).get(65)));
    expect([asked, results, nested.length]).toStrictEqual([['F140', 'F140', 'F140', 'F140'], [200, 200, 200, 200], 1]);
    expect(nested[0]).toBeInstanceOf(InvalidArgumentError);
    expect(nested[0]).toStrictEqual(expect.objectContaining({ reason: 'glyph-outline-reentry' }));
  });

  it('throws the refusal of a call from inside the provider out of the outer call, and reads again afterwards', () => {
    let nest = true;
    const read = createGlyphOutlineReader(loadDocument(textPdfBytes({ pages: [], objects: providedObjects })), {
      fontProvider: font => {
        if (nest) {
          read(pdfReference(141, 0), [65]);
        }
        return provideByName(font);
      },
    });
    expect(() => read(pdfReference(140, 0), [65])).toThrow(InvalidArgumentError);
    expect(() => read(pdfReference(140, 0), [65])).toThrow(expect.objectContaining({ reason: 'glyph-outline-reentry' }));
    nest = false;
    expect(side(read(pdfReference(140, 0), [65]).get(65))).toBe(200);
  });

  it('throws what it throws, unwrapped', () => {
    const sentinel = new Error('a sentinel');
    const read = createGlyphOutlineReader(loadDocument(textPdfBytes({ pages: [], objects: providedObjects })), {
      fontProvider: () => {
        throw sentinel;
      },
    });
    let thrown: unknown;
    try {
      read(pdfReference(140, 0), [65]);
    } catch (error: unknown) {
      thrown = error;
    }
    expect(thrown).toBe(sentinel);
  });
});

describe('direct fonts', () => {
  // F1 and F2 are equal but for their descriptor: F1's embeds PROGRAM, whose A is a square of 200, F2's 127 embeds OTHER_PROGRAM, whose A is a square of 900; object 128 holds a copy of F1.
  const f1 = SIMPLE_TRUETYPE;
  const f2 = SIMPLE_TRUETYPE.replace('/FontDescriptor 122 0 R', '/FontDescriptor 127 0 R');
  const bytes = textPdfBytes({
    pages: [{ content: 'BT /F1 10 Tf (A) Tj ET', resources: `/Font<</F1 ${f1}/F2 ${f2}>>` }],
    objects: [
      descriptor(32, 'FontFile2'),
      programStream(PROGRAM),
      OTHER_STREAM,
      { number: 127, body: '<</Type/FontDescriptor/FontName/Reader/Flags 32/Ascent 800/Descent -200/FontFile2 125 0 R>>' },
      { number: 128, body: `<</Font ${f1}>>` },
    ],
  });
  it('gives two dictionaries that name different programs their own outlines', () => {
    const document = loadDocument(bytes);
    const read = createGlyphOutlineReader(document);
    expect([side(read(directFont(document, 'F1'), [65]).get(65)), side(read(directFont(document, 'F2'), [65]).get(65))]).toStrictEqual([97.65625, 439.453125]);
  });

  it('shares what it keeps between equal dictionaries held by different objects, and reads a dictionary of one entry changed anew', () => {
    const document = loadDocument(bytes);
    const read = createGlyphOutlineReader(document);
    const first = read(directFont(document, 'F1'), [65]).get(65);
    const copy = heldFont(document);
    const other = directFont(document, 'F2');
    const same = directFont(document, 'F1');
    const repeat = charged(document, () => read(same, [67]));
    let shared: FontGlyphOutline | undefined;
    const equal = charged(document, () => {
      shared = read(copy, [65]).get(65);
    });
    const changed = charged(document, () => read(other, [66]));
    // The copy is given the value the outline cache keeps for F1's A, charged its 4 points alone at 16 bytes each, and F2 decodes its own program.
    expect([shared === first, repeat, equal, changed]).toStrictEqual([true, 192, 64, 3219]);
  });
});

describe('ToUnicode', () => {
  it('charges a font with no ToUnicode, one of 1,000 entries and one that is not a CMap the same', () => {
    const entries = Array.from({ length: 1000 }, (_, index) => `<${index.toString(16).padStart(4, '0')}> <0041>`);
    const toUnicode = `1 begincodespacerange <0000> <FFFF> endcodespacerange 1000 beginbfchar ${entries.join(' ')} endbfchar`;
    const figures = [undefined, toUnicode, 'not a CMap'].map(stream => {
      const objects = [
        { number: 120, body: SIMPLE_TRUETYPE.replace('>>', stream === undefined ? '/NoUnicode 130 0 R>>' : '/ToUnicode 130 0 R>>') },
        ...simpleTrueType(PROGRAM).slice(1),
        { number: 130, body: streamBody('', stream ?? '') },
      ];
      const document = loadDocument(pageOf('(A) Tj', objects));
      return charged(document, () => createGlyphOutlineReader(document)(FONT, [65]));
    });
    expect(figures).toStrictEqual([6606, 6606, 6606]);
  });

  it('asks the CMap provider for no UCS2 map of a Type 0 font of an ordering, where the walk asks for one', () => {
    const files: Readonly<Record<string, string>> = {
      'UniJIS-UTF16-H':
        '/CIDSystemInfo 3 dict dup begin /Registry (Adobe) def /Ordering (Japan1) def /Supplement 6 def end def 1 begincodespacerange <0000> <FFFF> endcodespacerange 1 begincidchar <0041> 1 endcidchar',
    };
    const recording = (asked: Array<string>): CMapProvider => ({
      cmap: name => {
        asked.push(name);
        const file = files[name];
        return file === undefined ? undefined : new TextEncoder().encode(file);
      },
    });
    const bytes = pageOf('<0041> Tj', [
      { number: 120, body: '<</Type/Font/Subtype/Type0/BaseFont/Reader/Encoding/UniJIS-UTF16-H/DescendantFonts[121 0 R]>>' },
      {
        number: 121,
        body: '<</Type/Font/Subtype/CIDFontType2/BaseFont/Reader/CIDSystemInfo<</Registry(Adobe)/Ordering(Japan1)/Supplement 6>>/CIDToGIDMap/Identity/FontDescriptor 122 0 R>>',
      },
      descriptor(4, 'FontFile2'),
      programStream(PROGRAM),
    ]);
    const walkedAsked: Array<string> = [];
    const readAsked: Array<string> = [];
    walkGeometry(loadDocument(bytes), 0, () => undefined, { ...READ, cmapProvider: recording(walkedAsked) });
    const read = createGlyphOutlineReader(loadDocument(bytes), { cmapProvider: recording(readAsked) })(FONT, [0x41]);
    expect([walkedAsked, readAsked, glyphsOf([...read])]).toStrictEqual([
      ['UniJIS-UTF16-H', 'Adobe-Japan1-UCS2'],
      ['UniJIS-UTF16-H'],
      [[0x41, [1, 'embedded']]],
    ]);
  });
});

describe('bounds', () => {
  const bytes = pageOf('(AB) Tj', simpleTrueType(PROGRAM));
  // The first call's figure, with the outlines of A and B, 4 points each; what the call holds at most, with no parsed object kept; and what the store counts for the program of 964 bytes, with its tables.
  const FIRST = 6524;
  const HELD = 11_841;
  const PROGRAM_COUNT = 2348;

  it('runs under a budget of exactly what the call charges, and refuses it one byte below', () => {
    expect(
      [FIRST, FIRST - 1].map(maxProcessedBytes => {
        const document = loadDocument(bytes);
        return sizeOrReason(() => createBudget([document], { maxProcessedBytes }).run(() => createGlyphOutlineReader(document)(FONT, [65, 66])));
      }),
    ).toStrictEqual([2, 'max-processed-bytes']);
  });

  it('runs under a maxProcessedBytes of exactly what the call charges, and refuses one byte below', () => {
    expect(
      [FIRST, FIRST - 1].map(maxProcessedBytes => sizeOrReason(() => createGlyphOutlineReader(loadDocument(bytes), { maxProcessedBytes })(FONT, [65, 66]))),
    ).toStrictEqual([2, 'max-processed-bytes']);
  });

  it('holds at most a maxHeldBytes of its figure, and refuses one byte below', () => {
    expect(
      [HELD, HELD - 1].map(maxHeldBytes =>
        sizeOrReason(() => createGlyphOutlineReader(loadDocument(bytes, { parsedObjectCacheBytes: 0 }), { maxHeldBytes })(FONT, [65, 66])),
      ),
    ).toStrictEqual([2, 'max-held-bytes']);
  });

  it('drops what it kept from an earlier call where the call needs the room, under the maxHeldBytes one call of either font needs', () => {
    // Font 160 is font 120 with the descriptor 127, which embeds OTHER_PROGRAM; reading either font alone holds 12,433 bytes at most.
    const both = pageOf('(A) Tj', [
      ...simpleTrueType(PROGRAM),
      OTHER_STREAM,
      { number: 127, body: '<</Type/FontDescriptor/FontName/Reader/Flags 32/Ascent 800/Descent -200/FontFile2 125 0 R>>' },
      { number: 160, body: SIMPLE_TRUETYPE.replace('/FontDescriptor 122 0 R', '/FontDescriptor 127 0 R') },
    ]);
    const alone = [120, 160].map(font =>
      [12_433, 12_432].map(maxHeldBytes =>
        sizeOrReason(() => createGlyphOutlineReader(loadDocument(both, { parsedObjectCacheBytes: 0 }), { maxHeldBytes })(pdfReference(font, 0), [65])),
      ),
    );
    const read = createGlyphOutlineReader(loadDocument(both, { parsedObjectCacheBytes: 0 }), { maxHeldBytes: 12_433 });
    expect([alone, [120, 160, 120].map(font => side(read(pdfReference(font, 0), [65]).get(65)))]).toStrictEqual([
      [
        [1, 'max-held-bytes'],
        [1, 'max-held-bytes'],
      ],
      [97.65625, 439.453125, 97.65625],
    ]);
  });

  it('drops what it kept where a program the call reads or the edits of the document do not fit beside it', () => {
    // Font 170 embeds a program padded to 66,372 bytes, whose glyph A is a square of 700; a call reading it alone holds 70,324 bytes at most, one reading font 120 alone 12,641.
    const large = syntheticTrueType({
      name: 'Large',
      unitsPerEm: 1000,
      glyphs: [square(100), square(700)],
      characters: [[0x41, 1]],
      extraTables: [['zzzz', Array.from({ length: 65_536 }, () => 0)]],
    });
    const bytes = pageOf('(A) Tj', [
      ...simpleTrueType(PROGRAM),
      UNRELATED,
      { number: 170, body: SIMPLE_TRUETYPE.replace('/FontDescriptor 122 0 R', '/FontDescriptor 172 0 R') },
      { number: 172, body: '<</Type/FontDescriptor/FontName/Large/Flags 32/Ascent 800/Descent -200/FontFile2 173 0 R>>' },
      { number: 173, body: streamBody('', latin1Text(large)) },
    ]);
    const LARGE = pdfReference(170, 0);
    const alone = [70_324, 70_323].map(maxHeldBytes =>
      sizeOrReason(() => createGlyphOutlineReader(loadDocument(bytes, { parsedObjectCacheBytes: 0 }), { maxHeldBytes })(LARGE, [65])),
    );
    // Font 120's program, kept, gives way to the large one as it is read.
    const first = createGlyphOutlineReader(loadDocument(bytes, { parsedObjectCacheBytes: 0 }), { maxHeldBytes: 70_324 });
    const smallThenLarge = [FONT, LARGE].map(font => side(first(font, [65]).get(65)));
    // Under 100,000 bytes the large program is kept after its call; an edit of 60,000 bytes then leaves no room for it, and it is dropped as the next call starts, which reads font 120 in the room left.
    const document = loadDocument(bytes, { parsedObjectCacheBytes: 0 });
    const second = createGlyphOutlineReader(document, { maxHeldBytes: 100_000 });
    const largeFirst = side(second(LARGE, [65]).get(65));
    document.set(pdfReference(126, 0), pdfString(new Uint8Array(60_000)));
    const afterEdit = side(second(FONT, [65]).get(65));
    expect([alone, smallThenLarge, [largeFirst, afterEdit]]).toStrictEqual([
      [1, 'max-held-bytes'],
      [97.65625, 700],
      [700, 97.65625],
    ]);
  });

  it('counts the copies the result holds: once for each the outline cache keeps, and each other every time', () => {
    // WinAnsiEncoding names A, a and Agrave, which the cmap maps to glyph 1 of 4,000 points, and C and c, which it maps to glyph 2 of 60,000 points, past what the outline cache keeps with its copy.
    const large = syntheticTrueType({
      name: 'Reader',
      unitsPerEm: 1000,
      glyphs: [square(100), polygon(4000), polygon(60_000)],
      characters: [
        [0x41, 1],
        [0x61, 1],
        [0xc0, 1],
        [0x43, 2],
        [0x63, 2],
      ],
    });
    const widths = Array.from({ length: 128 }, () => '600').join(' ');
    const largeBytes = pageOf('(A) Tj', [
      {
        number: 120,
        body: `<</Type/Font/Subtype/TrueType/BaseFont/Reader/Encoding/WinAnsiEncoding/FirstChar 65/LastChar 192/Widths[${widths}]/FontDescriptor 122 0 R>>`,
      },
      descriptor(32, 'FontFile2'),
      programStream(large),
    ]);
    const under = (maxHeldBytes: number, codes: ReadonlyArray<number>): ReadonlyMap<number, FontGlyphOutline> =>
      createGlyphOutlineReader(loadDocument(largeBytes, { parsedObjectCacheBytes: 0 }), { maxHeldBytes })(FONT, codes);
    // Each copy of glyph 2 counts 320 bytes and 64 a point, 3,840,320, so that a second code of it adds as much.
    const notKept = [
      [3_842_304, [0x43]],
      [7_682_624, [0x43, 0x63]],
    ] as const;
    expect(notKept.flatMap(([held, codes]) => [held, held - 1].map(maxHeldBytes => sizeOrReason(() => under(maxHeldBytes, codes))))).toStrictEqual([
      1,
      'max-held-bytes',
      2,
      'max-held-bytes',
    ]);
    // The three codes of glyph 1 share the copy the cache keeps while the bound leaves room for one copy beside the cache; one byte below, counting the copy makes the cache drop it, and the next code reads another.
    const shared = [801_050, 801_049].map(maxHeldBytes => {
      const read = under(maxHeldBytes, [0x41, 0x61, 0xc0]);
      return read.get(0x41) === read.get(0x61) && read.get(0x61) === read.get(0xc0);
    });
    expect(shared).toStrictEqual([true, false]);
  });

  it('gives the outline under a maxFontBytes of what the program counts, and not-kept one below', () => {
    expect(
      [PROGRAM_COUNT, PROGRAM_COUNT - 1].map(maxFontBytes => side(createGlyphOutlineReader(loadDocument(bytes), { maxFontBytes })(FONT, [65]).get(65))),
    ).toStrictEqual([97.65625, 'not-kept']);
  });

  it('gives outlines of exactly maxPathPoints points, and refuses one point more', () => {
    expect([8, 7].map(maxPathPoints => sizeOrReason(() => createGlyphOutlineReader(loadDocument(bytes), { maxPathPoints })(FONT, [65, 66])))).toStrictEqual([
      2,
      'max-path-points',
    ]);
  });
});

describe('shouldStop', () => {
  const bytes = pageOf('(AB) Tj', simpleTrueType(PROGRAM));

  it('stops a call while the document asks to stop, reading nothing, and gives the whole result once it no longer does', () => {
    let stop = false;
    const document = loadDocument(bytes, { shouldStop: () => stop });
    const read = createGlyphOutlineReader(document);
    stop = true;
    expect(() => read(FONT, [65, 66])).toThrow(ResourceLimitError);
    expect(() => read(FONT, [65, 66])).toThrow(expect.objectContaining({ reason: 'stopped' }));
    stop = false;
    // The first call's figure: nothing was read or kept before the stop.
    const spent = charged(document, () => {
      expect(glyphsOf([...read(FONT, [65, 66])])).toStrictEqual([
        [65, [1, 'embedded']],
        [66, [2, 'embedded']],
      ]);
    });
    expect(spent).toBe(6524);
  });

  it('stops before the next code once a fontProvider that gives no program sets the flag', () => {
    let stop = false;
    const document = loadDocument(textPdfBytes({ pages: [], objects: providedObjects }), { shouldStop: () => stop });
    const asked: Array<string | undefined> = [];
    // The provider is asked at the first code, after its answer is charged, and a code whose outline is not-embedded charges nothing, so only the check before the second code can stop the call.
    const read = createGlyphOutlineReader(document, {
      fontProvider: font => {
        asked.push(font.name);
        stop = true;
        return undefined;
      },
    });
    let thrown: unknown;
    try {
      read(pdfReference(140, 0), [65, 66]);
    } catch (error: unknown) {
      thrown = error;
    }
    expect([thrown instanceof ResourceLimitError, thrown instanceof ResourceLimitError ? thrown.reason : thrown, asked]).toStrictEqual([
      true,
      'stopped',
      ['F140'],
    ]);
  });
});

describe('arguments', () => {
  const bytes = pageOf('(A) Tj', simpleTrueType(PROGRAM));
  it('refuses each option outside its type, naming the call and the option', () => {
    const options: ReadonlyArray<object> = [
      { fontProvider: 'program' },
      { maxFontBytes: -1 },
      { cmapProvider: {} },
      { maxProcessedBytes: 1.5 },
      { maxPathPoints: -1 },
      { maxHeldBytes: '1' },
      { maxPathPoints: 0, maxHeldBytes: null },
    ];
    expect(options.map(given => refused(() => createGlyphOutlineReader(loadDocument(bytes), Object.fromEntries(Object.entries(given)))))).toStrictEqual([
      expect.stringMatching(/^createGlyphOutlineReader: fontProvider /u),
      expect.stringMatching(/^createGlyphOutlineReader: maxFontBytes /u),
      expect.stringMatching(/^createGlyphOutlineReader: cmapProvider /u),
      expect.stringMatching(/^createGlyphOutlineReader: maxProcessedBytes /u),
      expect.stringMatching(/^createGlyphOutlineReader: maxPathPoints /u),
      expect.stringMatching(/^createGlyphOutlineReader: maxHeldBytes /u),
      expect.stringMatching(/^createGlyphOutlineReader: maxHeldBytes /u),
    ]);
  });

  it('refuses a font that is neither a reference nor a dictionary', () => {
    const read = createGlyphOutlineReader(loadDocument(bytes));
    expect([
      // @ts-expect-error A caller without type checking can pass a name as the font.
      refused(() => read({ kind: 'name', bytes: new Uint8Array(1) }, [65])),
      refused(() => read({ kind: 'reference', objectNumber: -1, generation: 0 }, [65])),
      refused(() => read(FONT, [65])),
    ]).toStrictEqual([expect.stringMatching(/^createGlyphOutlineReader: font /u), expect.stringMatching(/^createGlyphOutlineReader: font /u), 'accepted']);
  });

  it('refuses codes that are not iterable with glyph-code, naming codes', () => {
    const read = createGlyphOutlineReader(loadDocument(bytes));
    // @ts-expect-error A caller without type checking can pass a number as the codes.
    expect(() => read(FONT, 65)).toThrow(InvalidArgumentError);
    // @ts-expect-error A caller without type checking can pass a number as the codes.
    expect(() => read(FONT, 65)).toThrow(expect.objectContaining({ reason: 'glyph-code', argument: 'codes' }));
  });

  it('refuses a document this library did not load', () => {
    const document = loadDocument(bytes);
    expect(() => createGlyphOutlineReader({ ...document })).toThrow(InvalidArgumentError);
  });
});
