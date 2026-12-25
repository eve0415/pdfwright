import type { LoadedDocument } from '../document/loadDocument.ts';
import type { PagePaint } from '../inspect/paints/walkPaints.ts';
import type { TestObject } from '../testing/pdfBuilder.ts';

import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import { createBudget } from '../document/budget.ts';
import { internalsOf } from '../document/documentInternals.ts';
import { loadDocument } from '../document/loadDocument.ts';
import { ResourceLimitError } from '../error/resourceLimitError.ts';
import { MAX_FONT_CACHE_BYTES } from '../font/boundedFonts.ts';
import { FontCache } from '../font/fontCache.ts';
import { fontDocument } from '../font/testing/fontDocument.ts';
import { walkPaints } from '../inspect/paints/walkPaints.ts';
import { pdfReference } from '../object/pdfObject.ts';
import { currentMeter } from '../operation/operation.ts';
import { inOperation, inOperationOf } from '../testing/inOperation.ts';
import { streamBody } from '../testing/pdfBuilder.ts';
import { textPdfBytes } from '../testing/textPdf.ts';

import { interpretPage as interpretPageRaw } from './interpreter.ts';

const interpretPage = inOperationOf(interpretPageRaw);

// The bytes the font cache counts for each empty array a font dictionary holds unread.
const PAD_ARRAY_BYTES = 296;
// Empty arrays that make a font count 0.55 of what the cache keeps, so that two such fonts cannot be kept together and one is kept alone; the reserve of dropped fonts that states hold keeps as much as the cache.
const BIG = Math.ceil((0.55 * MAX_FONT_CACHE_BYTES) / PAD_ARRAY_BYTES);
const HALF = Math.ceil((0.5 * MAX_FONT_CACHE_BYTES) / PAD_ARRAY_BYTES);

// A Type 3 font showing A by procedure `procedure`, advancing `width` thousandths, with `pad` empty arrays no reader looks at.
const type3Font = (procedure: number, width: number, pad: number, extra = ''): string =>
  `<</Type/Font/Subtype/Type3/FontBBox[0 0 1000 1000]/FontMatrix[0.001 0 0 0.001 0 0]/CharProcs<</a ${String(procedure)} 0 R>>/Encoding<</Differences[65/a]>>/FirstChar 65/LastChar 65/Widths[${String(width)}]${extra}${pad === 0 ? '' : `/Pad[${'[]'.repeat(pad)}]`}>>`;

// Fonts A to E are objects 10 to 14, each drawing its glyph by its own procedure, 50 to 54, in a colour and with an advance of its own; font T, object 16, draws its glyph by procedure 56, which selects B, C and D, each in a saved state of its own, before it fills. Procedure 59 is a colour no font uses until an edit.
const NAMES = ['A', 'B', 'C', 'D', 'E', 'T'] as const;
type Name = (typeof NAMES)[number];
const NUMBERS = { A: 10, B: 11, C: 12, D: 13, E: 14, T: 16 } as const satisfies Record<Name, number>;
const procedure = (index: number): string => streamBody('', `${String(500 + 50 * index)} 0 d0 0.${String(index + 1)} 0 0 rg 0 0 100 100 re f`);
const SELECTING_PROCEDURE = '700 0 d0 q BT /B 1 Tf ET q BT /C 1 Tf ET q BT /D 1 Tf ET Q Q Q 0 0.5 0 rg 0 0 100 100 re f';
const FIXED_OBJECTS: ReadonlyArray<TestObject> = [
  ...[0, 1, 2, 3, 4].map(index => ({ number: 50 + index, body: procedure(index) })),
  { number: 56, body: streamBody('', SELECTING_PROCEDURE) },
  { number: 59, body: streamBody('', '900 0 d0 0 0 1 rg 0 0 100 100 re f') },
  // Form F shows A in the font of the state that draws it; form Fp fills with pattern P, whose cell does the same.
  { number: 25, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 1000 1000]', 'BT 0 0 Td (A) Tj ET') },
  { number: 31, body: streamBody('/Type/Pattern/PatternType 1/PaintType 1/TilingType 1/BBox[0 0 1000 1000]/XStep 1000/YStep 1000', 'BT 0 0 Td (A) Tj ET') },
  { number: 32, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 1000 1000]', '/Pattern cs /P scn 0 0 10 10 re f') },
];
const FONT_RESOURCES = NAMES.map(name => `/${name} ${String(NUMBERS[name])} 0 R`).join('');
const OTHER_RESOURCES = '/XObject<</F 25 0 R/Fp 32 0 R/Fo 27 0 R>>/Pattern<</P 31 0 R>>';

// The font dictionaries of A to E and T with the pads given, 0 where none is given.
const fontObjects = (pads: Partial<Record<Name, number>>): ReadonlyArray<TestObject> =>
  NAMES.map((name, index) => ({
    number: NUMBERS[name],
    body: name === 'T' ? type3Font(56, 700, pads.T ?? 0) : type3Font(50 + index, 500 + 50 * index, pads[name] ?? 0),
  }));

interface Extra {
  // Further entries of the page's Font subdictionary, and whether that subdictionary is object 20 rather than written in the page.
  readonly fonts?: string;
  readonly indirectFonts?: boolean;
  readonly resources?: string;
  readonly objects?: ReadonlyArray<TestObject>;
}

// A document of one page whose fonts carry the pads given.
const documentOf = (
  content: string,
  pads: Partial<Record<Name, number>>,
  { fonts = '', indirectFonts = false, resources = '', objects = [] }: Extra = {},
): LoadedDocument =>
  loadDocument(
    textPdfBytes({
      pages: [{ content, resources: `/Font ${indirectFonts ? '20 0 R' : `<<${FONT_RESOURCES}${fonts}>>`}${OTHER_RESOURCES}${resources}` }],
      objects: [...fontObjects(pads), ...FIXED_OBJECTS, ...(indirectFonts ? [{ number: 20, body: `<<${FONT_RESOURCES}${fonts}>>` }] : []), ...objects],
    }),
  );

// A paint as text, without its sequence, which a skipped draw moves.
const described = (paint: PagePaint): string => {
  const { sequence: _, ...rest } = paint;
  return JSON.stringify(rest);
};

// An ExtGState whose Font array holds `font` at size 1.
const graphicsState = (font: string): string => `<</Font[${font} 1]>>`;

// The distinct paints, in order of their text.
const distinct = (paints: ReadonlyArray<string>): ReadonlyArray<string> => [...new Set(paints)].toSorted();

interface Walk {
  readonly paints: ReadonlyArray<string>;
  readonly spent: number;
  readonly complete: boolean;
  readonly warnings: ReadonlyArray<string>;
}

// Walks the page, calling `visit` with each paint first, and gives the paints, the processed bytes charged, completeness and the warnings.
const walk = (document: LoadedDocument, forms: 'every-draw' | 'once-per-state' = 'every-draw', visit: (paint: PagePaint) => void = () => undefined): Walk => {
  const budget = createBudget([document]);
  const paints: Array<string> = [];
  const result = budget.run(() =>
    walkPaints(
      document,
      0,
      paint => {
        visit(paint);
        paints.push(described(paint));
        return undefined;
      },
      { forms },
    ),
  );
  return {
    paints,
    spent: budget.processedBytes.spent,
    complete: result.complete,
    warnings: result.warnings.map(warning => `${warning.code}: ${warning.detail}`),
  };
};

// The bytes a font cache counts for font A with `pad` empty arrays when it drops it, read in a document of its own, beside B with the pad of 0.55 of what the cache keeps, which drops it: the count the cache charges as a Tf selects A again.
const countedAtDrop = (pad: number): number =>
  inOperation(() => {
    const cache = new FontCache(
      fontDocument([
        { number: 10, body: type3Font(50, 500, pad) },
        { number: 11, body: type3Font(51, 550, BIG) },
      ]),
      undefined,
      'least-recently-used',
    );
    const counts: Array<number> = [];
    cache.onDrop((_, bytes) => {
      counts.push(bytes);
    });
    cache.font(pdfReference(10, 0), '10.0');
    cache.font(pdfReference(11, 0), '11.0');
    return counts.length === 1 ? (counts[0] ?? 0) : -1;
  });

// The processed bytes parsing object 10 written as `body` charges, in a document of its own, and loading a font from it once parsed.
const parsedOf = (body: string): number => {
  const document = fontDocument([{ number: 10, body }]);
  return inOperation(() => {
    const meter = currentMeter();
    const start = meter.used;
    document.objects.deref(pdfReference(10, 0));
    return meter.used - start;
  });
};
const loadedOf = (body: string): number => {
  const document = fontDocument([{ number: 10, body }]);
  const cache = new FontCache(document, undefined, 'least-recently-used');
  return inOperation(() => {
    document.objects.deref(pdfReference(10, 0));
    const meter = currentMeter();
    const start = meter.used;
    cache.font(pdfReference(10, 0), '10.0');
    return meter.used - start;
  });
};
// Font A with BIG empty arrays.
const BIG_A = { parsed: parsedOf(type3Font(50, 500, BIG)), loaded: loadedOf(type3Font(50, 500, BIG)) };

// Selects A outside, then B, C and D each in a saved state of its own, so that the cache drops A, B and C while states hold them.
const NESTED = 'BT /A 1 Tf ET q BT /B 1 Tf ET q BT /C 1 Tf ET q BT /D 1 Tf 0 0 Td (A) Tj ET Q Q Q';

// Sets font A, object 10, to null, or to a font drawing its glyph by procedure 59, at the first paint.
const editAtFirstPaint = (document: LoadedDocument, value: 'null' | 'edited'): (() => void) => {
  let edited = false;
  return () => {
    if (!edited) {
      edited = true;
      document.set(pdfReference(10, 0), value === 'null' ? { kind: 'null' } : document.get(pdfReference(30, 0)));
    }
  };
};
// Font A as a simple font, whose glyph advances 600 thousandths.
const SIMPLE_A = '<</Type/Font/Subtype/Type1/BaseFont/Helvetica/FirstChar 65/LastChar 65/Widths[600]>>';
const EDITED_A: TestObject = { number: 30, body: type3Font(59, 900, 0) };
const GREEN_FILL = '0 1 0 rg 0 0 1 1 re f';
// Font A as a Type 0 font over CIDFontType2 object 104, whose glyph <0041> advances 500 thousandths horizontally and the default 1000 vertically, in the writing mode of `cmap`.
const type0A = (cmap: 'Identity-H' | 'Identity-V', pad: number): string =>
  `<</Type/Font/Subtype/Type0/BaseFont/Test/Encoding/${cmap}/DescendantFonts[104 0 R]${pad === 0 ? '' : `/Pad[${'[]'.repeat(pad)}]`}>>`;
const CID_FONT: TestObject = {
  number: 104,
  body: '<</Type/Font/Subtype/CIDFontType2/BaseFont/Test/CIDSystemInfo<</Registry(Adobe)/Ordering(Identity)/Supplement 0>>/DW 1000/W[65[500]]>>',
};

// The writing mode and text matrix of each string shown in font A, object 10, on a page whose A is `a`, editing A to object 30 at the first paint when `edited` is given.
const textInA = (content: string, a: string, pads: Partial<Record<Name, number>>, edited?: string): ReadonlyArray<string> => {
  const document = loadDocument(
    textPdfBytes({
      pages: [{ content, resources: `/Font<<${FONT_RESOURCES}>>${OTHER_RESOURCES}` }],
      objects: [
        ...fontObjects(pads).filter(object => object.number !== 10),
        { number: 10, body: a },
        ...FIXED_OBJECTS,
        CID_FONT,
        ...(edited === undefined ? [] : [{ number: 30, body: edited }]),
      ],
    }),
  );
  const parts = internalsOf(document);
  const shown: Array<string> = [];
  const edit = editAtFirstPaint(document, 'edited');
  if (parts !== undefined) {
    interpretPage(parts, 0, {
      paint: () => {
        if (edited !== undefined) {
          edit();
        }
      },
      text: event => {
        if (event.font.key === '10.0') {
          shown.push(`${String(event.font.writingMode)} ${JSON.stringify(event.textMatrix)}`);
        }
      },
    });
  }
  return shown;
};

// A page that selects A, then five times B and C in a saved state, showing A after it; each gs written as long as the Tf it stands for, since the content's bytes are charged.
const alternating = (b: string, c: string): string => `BT /A 1 Tf ET ${`q BT ${b} 0 0 Td (A) Tj ${c} (A) Tj ET Q BT 0 0 Td (A) Tj ET `.repeat(5)}`;

// A page that selects A; form Fo, object 27, takes pattern P for fill, whose parent state holds A, selects B and draws form Y, object 28, which takes P for stroke, whose parent state holds B, selects C, and then `steps` times fills and strokes with P, whose cell shows A, and shows A in C. Each of A, B and C counts 0.55 of what the cache keeps, so each read pushes the oldest of the other two out of the reserve.
const cyclePage = (steps: number, pad: number): LoadedDocument =>
  documentOf('BT /A 1 Tf ET /Fo Do', pad === 0 ? {} : { A: pad, B: pad, C: pad }, {
    objects: [
      {
        number: 27,
        body: streamBody(
          '/Type/XObject/Subtype/Form/BBox[0 0 1000 1000]/Resources<</Pattern<</P 31 0 R>>/Font<</B 11 0 R>>/XObject<</Y 28 0 R>>>>',
          '/Pattern cs /P scn BT /B 1 Tf ET /Y Do',
        ),
      },
      {
        number: 28,
        body: streamBody(
          '/Type/XObject/Subtype/Form/BBox[0 0 1000 1000]/Resources<</Pattern<</P 31 0 R>>/Font<</C 12 0 R>>>>',
          `/Pattern CS /P SCN BT /C 1 Tf ET ${'0 0 10 10 re f 0 0 10 10 re S BT 0 0 Td (A) Tj ET '.repeat(steps)}`,
        ),
      },
    ],
  });

// The clip events of a page with font A a Type 0 font of BIG empty arrays, interpreted with maxClipPathBytes at `bytes`, or the reason of the ResourceLimitError that ends it.
const clipsAt = (content: string, bytes: number): number | string => {
  const document = loadDocument(
    textPdfBytes({
      pages: [{ content, resources: `/Font<<${FONT_RESOURCES}>>${OTHER_RESOURCES}` }],
      objects: [
        ...fontObjects({ B: BIG, C: BIG, D: BIG }).filter(object => object.number !== 10),
        { number: 10, body: type0A('Identity-H', BIG) },
        ...FIXED_OBJECTS,
        CID_FONT,
      ],
    }),
  );
  const parts = internalsOf(document);
  let clips = 0;
  try {
    if (parts !== undefined) {
      interpretPage(parts, 0, {
        maxClipPathBytes: bytes,
        draw: event => {
          if (event.kind === 'clip') {
            clips += 1;
          }
        },
      });
    }
  } catch (error: unknown) {
    return error instanceof ResourceLimitError ? error.reason : String(error);
  }
  return clips;
};

// For each text clip of a page that shows A in mode 7 in a released font, whether it is lost and how many glyphs it has. Font A is object 10 with the body `a`, set to null before it is read again when `edited` says.
const clipsOfReleased = (a: string, edited: boolean): ReadonlyArray<readonly [boolean, number]> => {
  const document = loadDocument(
    textPdfBytes({
      pages: [{ content: `${NESTED} BT 7 Tr 0 0 Td (AA) Tj ET`, resources: `/Font<<${FONT_RESOURCES}>>${OTHER_RESOURCES}` }],
      objects: [...fontObjects({ B: BIG, C: BIG, D: BIG }).filter(object => object.number !== 10), { number: 10, body: a }, ...FIXED_OBJECTS, CID_FONT],
    }),
  );
  const parts = internalsOf(document);
  const clips: Array<readonly [boolean, number]> = [];
  const edit = editAtFirstPaint(document, 'null');
  if (parts !== undefined) {
    interpretPage(parts, 0, {
      lostTextClips: 'keep',
      paint: () => {
        if (edited) {
          edit();
        }
      },
      draw: event => {
        if (event.kind === 'clip' && event.clip.kind === 'glyphs') {
          clips.push([event.clip.lost, event.clip.glyphs.length]);
        }
      },
    });
  }
  return clips;
};

describe('fonts that saved graphics states select', () => {
  it('draws a font the cache dropped from the reserve with no read, however often states alternate with another font', () => {
    const content = `BT /A 1 Tf ET ${'q BT /B 1 Tf 0 0 Td (A) Tj ET Q BT 0 0 Td (A) Tj ET '.repeat(20)}`;
    const padded = walk(documentOf(content, { A: BIG, B: BIG }));
    expect([padded.spent, padded.paints, padded.warnings]).toStrictEqual([8_247_001, walk(documentOf(content, {})).paints, []]);
  });

  it('stops holding the font of the state it leaves before Tf loads the next, so that the load cannot push a font still held out of the reserve', () => {
    const content = `BT /A 1 Tf ET ${'q BT /B 1 Tf 0 0 Td (A) Tj /C 1 Tf (A) Tj ET Q BT 0 0 Td (A) Tj ET '.repeat(5)}`;
    const padded = walk(documentOf(content, { A: HALF, B: BIG, C: BIG }));
    expect([padded.spent, padded.paints, padded.warnings]).toStrictEqual([85_904_008, walk(documentOf(content, {})).paints, []]);
  });

  it('stops holding the font of the state it leaves before gs loads the next', () => {
    const extra = { resources: '/ExtGState<</GB<</Font[11 0 R 1]>>/GC<</Font[12 0 R 1]>>>>' };
    const pads = { A: HALF, B: BIG, C: BIG };
    const padded = walk(documentOf(alternating('/GB  gs', '/GC  gs'), pads, extra));
    const selectedByTf = walk(documentOf(alternating('/B 1 Tf', '/C 1 Tf'), pads, extra));
    expect([padded.spent, padded.paints, padded.warnings]).toStrictEqual([
      selectedByTf.spent,
      walk(documentOf(alternating('/GB  gs', '/GC  gs'), {}, extra)).paints,
      [],
    ]);
  });

  it('reads a font the reserve released again at its next use, charged nothing past what the Tf that selected it charged, and draws it as a fresh load does', () => {
    const pads = { A: BIG, B: BIG, C: BIG, D: BIG };
    // Padded to the length of the content that selects A again, since the content's bytes are charged.
    const restored = walk(documentOf(`${NESTED} BT ${' '.repeat(8)}0 0 Td (A) Tj ET`, pads));
    const selected = walk(documentOf(`${NESTED} BT /A 1 Tf 0 0 Td (A) Tj ET`, pads));
    // The Tf selecting A again is charged A's count, parsing A's dictionary, which B, C and D pushed out of the document's cache of parsed objects, and loading A; the read again makes the same parse and load, which the Tf that selected A was charged.
    expect([selected.spent - restored.spent, restored.paints, restored.warnings]).toStrictEqual([
      countedAtDrop(BIG) + BIG_A.parsed + BIG_A.loaded,
      selected.paints,
      [],
    ]);
    expect(restored.paints).toStrictEqual(walk(documentOf(`${NESTED} BT 0 0 Td (A) Tj ET`, {})).paints);
  });

  it('keeps a released font read again for the state that selected it, so that it is read again only once the reserve releases it again', () => {
    const pads = { A: BIG, B: BIG, C: BIG, D: BIG };
    // After A is read again, B pushes it out of the cache in a saved state, and the reserve keeps it for the state that selected it, as it keeps a font selected again by Tf.
    const after = 'q BT /B 1 Tf ET Q BT 0 0 Td (A) Tj ET';
    const restored = walk(documentOf(`${NESTED} BT ${' '.repeat(8)}0 0 Td (A) Tj ET ${after}`, pads));
    const selected = walk(documentOf(`${NESTED} BT /A 1 Tf 0 0 Td (A) Tj ET ${after}`, pads));
    expect([selected.spent - restored.spent, restored.paints]).toStrictEqual([countedAtDrop(BIG) + BIG_A.parsed + BIG_A.loaded, selected.paints]);
  });

  it('charges the first read again of a released font past what the Tf that selected it charged, when another read parsed its dictionary first', () => {
    const pads = { A: BIG, B: BIG, C: BIG, D: BIG };
    // gs G parses A's dictionary, object 10, before the Tf that selects A, which is then charged only loading A; the page that writes spaces in place of the gs parses the dictionary at that Tf.
    const extra = { resources: '/ExtGState<</G 10 0 R>>' };
    const parsedFirst = walk(documentOf(`/G gs ${NESTED} BT ${' '.repeat(8)}0 0 Td (A) Tj ET`, pads, extra));
    const parsedAtTf = walk(documentOf(`      ${NESTED} BT ${' '.repeat(8)}0 0 Td (A) Tj ET`, pads, extra));
    // Each page parses A's dictionary once before the read again; only the read again after gs is charged parsing it again.
    expect([parsedFirst.spent - parsedAtTf.spent, parsedFirst.paints, parsedFirst.warnings]).toStrictEqual([BIG_A.parsed, parsedAtTf.paints, []]);
  });

  it('charges each later read of a released font the count Tf charges, so that three selections whose reads push one another out of the reserve cannot read again uncharged', () => {
    const single = walk(cyclePage(10, BIG));
    const double = walk(cyclePage(20, BIG));
    // Each step reads A, B and C again, each charged its count at its drop beside its load: 27,716,752 processed bytes a step.
    expect([single.spent, double.spent]).toStrictEqual([261_827_334, 538_994_856]);
    expect([double.paints, double.warnings]).toStrictEqual([walk(cyclePage(20, 0)).paints, []]);
  });

  // The font X written directly, as an entry of the page's Font subdictionary written in the page or in object 20, or in the Font array of ExtGState G, object 21; each is selected, then pushed out of the reserve, then shown by the restored state or selected again.
  const directCases = [
    {
      name: 'in a Font subdictionary written in the page',
      select: '/X 1 Tf',
      extra: (pad: number): Extra => ({ fonts: `/X ${type3Font(50, 500, pad)}` }),
      reparsed: 0,
    },
    {
      name: 'in a Font subdictionary that is an object',
      select: '/X 1 Tf',
      extra: (pad: number): Extra => ({ fonts: `/X ${type3Font(50, 500, pad)}`, indirectFonts: true }),
      reparsed: 0,
    },
    {
      name: 'in the Font array of an ExtGState that is an object',
      select: '/G gs',
      extra: (pad: number): Extra => ({ resources: '/ExtGState<</G 21 0 R>>', objects: [{ number: 21, body: `<</Font[${type3Font(50, 500, pad)} 1]>>` }] }),
      reparsed: parsedOf(`<</Font[${type3Font(50, 500, BIG)} 1]>>`),
    },
  ] as const;

  it.each(directCases)(
    'reads a font written directly $name again where it was found, once the reserve released it, charged nothing past what the selection charged',
    ({ select, extra, reparsed }) => {
      const nested = NESTED.replace('/A 1 Tf', select);
      const pads = { B: BIG, C: BIG, D: BIG };
      const restored = walk(documentOf(`${nested} BT ${' '.repeat(select.length + 1)}0 0 Td (A) Tj ET`, pads, extra(BIG)));
      const selected = walk(documentOf(`${nested} BT ${select} 0 0 Td (A) Tj ET`, pads, extra(BIG)));
      const unpadded = walk(documentOf(`${nested} BT 0 0 Td (A) Tj ET`, {}, extra(0)));
      // Selecting X again is charged X's count, loading X, and parsing again the ExtGState that is an object, which B, C and D pushed out of the document's cache of parsed objects, where the Font subdictionaries are kept with the page's resources; the read again makes the same parse and load, which the selection was charged.
      expect([selected.spent - restored.spent, restored.paints, restored.warnings]).toStrictEqual([
        countedAtDrop(BIG) + BIG_A.loaded + reparsed,
        unpadded.paints,
        [],
      ]);
    },
  );

  it('reads a released font whose record the cache forgot again, charged nothing past what the Tf that selected it charged, where Tf reading it again is charged its load', () => {
    // 19,136 fonts of empty dictionaries, each selected once, so that the cache forgets the records of the fonts dropped first.
    const names = Array.from({ length: 19_136 }, (_, index) => `z${index.toString(36).padStart(4, '0')}`);
    const extra = { fonts: names.map(name => `/${name}<<>>`).join('') };
    const forgetting = NESTED.replace('Q Q Q', `BT ${names.map(name => `/${name} 1 Tf`).join(' ')} ET Q Q Q`);
    const pads = { A: BIG, B: BIG, C: BIG, D: BIG };
    const restored = walk(documentOf(`${forgetting} BT ${' '.repeat(8)}0 0 Td (A) Tj ET`, pads, extra));
    const selected = walk(documentOf(`${forgetting} BT /A 1 Tf 0 0 Td (A) Tj ET`, pads, extra));
    expect([selected.spent - restored.spent, restored.paints, restored.warnings]).toStrictEqual([
      BIG_A.parsed + BIG_A.loaded,
      walk(documentOf(`${forgetting} BT 0 0 Td (A) Tj ET`, {}, extra)).paints,
      [],
    ]);
  }, 120_000);

  // Font X written directly, drawn by procedure 50, and another font X written directly, drawn by procedure 54, which only the resources of the stream drawn inside hold.
  const otherX = `/X ${type3Font(54, 700, 0)}`;
  const PUSH_OUT = 'q BT /B 1 Tf ET q BT /C 1 Tf ET q BT /D 1 Tf ET Q Q Q';
  const scopeCases = [
    {
      name: 'a form whose resources name another font X, which shows text in the font of the state drawing it',
      content: 'BT /X 1 Tf ET /Fo Do',
      fonts: (pad: number): string => `/X ${type3Font(50, 500, pad)}`,
      form: `/Font<<${otherX}/B 11 0 R/C 12 0 R/D 13 0 R>>`,
    },
    {
      name: 'a form that selects X from its own resources and restores it',
      content: '/Fo Do',
      fonts: (): string => otherX,
      form: (pad: number): string => `/Font<</X ${type3Font(50, 500, pad)}/B 11 0 R/C 12 0 R/D 13 0 R>>`,
      selects: true,
    },
    {
      name: 'a Type 3 font X whose own resources name another font X, and whose procedure pushes X out before the next glyph',
      content: 'BT /X 1 Tf 0 0 Td (AA) Tj ET',
      fonts: (pad: number): string => `/X ${type3Font(56, 700, pad, `/Resources<</Font<<${otherX}/B 11 0 R/C 12 0 R/D 13 0 R>>>>`)}`,
      form: '',
    },
  ] as const;

  it.each(scopeCases)('reads a released font written directly where the stream that selected it found it, in $name', ({ content, fonts, form, ...rest }) => {
    const page = (pad: number): LoadedDocument => {
      const formResources = typeof form === 'string' ? form : form(pad);
      const formContent = `${'selects' in rest ? 'BT /X 1 Tf ET ' : ''}${PUSH_OUT} BT 0 0 Td (A) Tj ET`;
      return documentOf(content, pad === 0 ? {} : { B: BIG, C: BIG, D: BIG }, {
        fonts: fonts(pad),
        objects: [{ number: 27, body: streamBody(`/Type/XObject/Subtype/Form/BBox[0 0 1000 1000]/Resources<<${formResources}>>`, formContent) }],
      });
    };
    expect(walk(page(BIG)).paints).toStrictEqual(walk(page(0)).paints);
  });

  it('reads a released Type 3 font again for the next glyph after a procedure of its own pushed it out', () => {
    const content = 'BT /T 1 Tf 0 0 Td (AA) Tj ET';
    const padded = walk(documentOf(content, { T: BIG, B: BIG, C: BIG, D: BIG }));
    // The charge takes in one read of T again, for the second glyph, charged nothing past what the Tf that selected T charged.
    expect([padded.paints, padded.warnings, padded.spent]).toStrictEqual([walk(documentOf(content, {})).paints, [], 60_370_837]);
  });

  it('reads the font a tiling cell inherits from a form again after the reserve released it', () => {
    const content = `${NESTED} /Fp Do`;
    const padded = walk(documentOf(content, { A: BIG, B: BIG, C: BIG, D: BIG }));
    expect([padded.paints, padded.warnings]).toStrictEqual([walk(documentOf(content, {})).paints, []]);
  });

  it('warns that a released font cannot be read when an edit made it unreadable, and shows nothing of each string in it', () => {
    const content = `${NESTED} BT 0 0 Td (A) Tj (A) Tj ET ${GREEN_FILL}`;
    const document = documentOf(content, { A: BIG, B: BIG, C: BIG, D: BIG });
    const edited = walk(document, 'every-draw', editAtFirstPaint(document, 'null'));
    expect([edited.paints, edited.complete, edited.warnings]).toStrictEqual([
      walk(documentOf(`${NESTED} ${GREEN_FILL}`, {})).paints,
      false,
      ['font-unreadable: font 10.0: the font is not defined', 'font-unreadable: font 10.0: the font is not defined'],
    ]);
  });

  it('leaves the text position unknown after a string in a released font that cannot be read again', () => {
    const document = documentOf(`${NESTED} BT 0 0 Td (A) Tj /B 1 Tf (A) Tj ET`, { A: BIG, B: BIG, C: BIG, D: BIG });
    const parts = internalsOf(document);
    const known: Array<boolean> = [];
    const edit = editAtFirstPaint(document, 'null');
    if (parts !== undefined) {
      interpretPage(parts, 0, {
        paint: () => {
          edit();
        },
        text: event => {
          known.push(event.positionKnown);
        },
      });
    }
    expect(known).toStrictEqual([true, false]);
  });

  // ISO 32000-1:2008, 9.3.6: a mode other than 3 has no effect on a Type 3 font, so its text adds nothing to the clip whether the font can be read or not.
  it('marks the clip of a string whose released font cannot be read again as lost, but for a font that was a Type 3 font', () => {
    const type0 = type0A('Identity-H', BIG);
    const type3 = type3Font(50, 500, BIG);
    expect([clipsOfReleased(type0, true), clipsOfReleased(type0, false), clipsOfReleased(type3, true), clipsOfReleased(type3, false)]).toStrictEqual([
      [[true, 0]],
      [[false, 1]],
      [],
      [],
    ]);
  });

  it('warns that a released font written directly is no longer named where it was found when an edit sets its resource to null', () => {
    const fonts = `/X ${type3Font(50, 500, BIG)}`;
    const document = documentOf(
      `${NESTED.replace('/A 1 Tf', '/X 1 Tf')} BT 0 0 Td (A) Tj ET`,
      { B: BIG, C: BIG, D: BIG },
      {
        fonts,
        indirectFonts: true,
        objects: [{ number: 34, body: `<<${FONT_RESOURCES}/X null>>` }],
      },
    );
    let edited = false;
    const result = walk(document, 'every-draw', () => {
      if (!edited) {
        edited = true;
        document.set(pdfReference(20, 0), document.get(pdfReference(34, 0)));
      }
    });
    expect([result.complete, result.warnings.map(warning => warning.replace(/font \S+: /u, 'font …: '))]).toStrictEqual([
      false,
      ['font-unreadable: font …: the Font resource X no longer names the font'],
    ]);
  });

  it.each([
    { edit: 'another font', value: '<</Font[11 0 R 1]>>' },
    { edit: 'the same font with a size that is not a number', value: `<</Font[${type3Font(50, 500, 0)} /Size]>>` },
  ])('warns that a released font written directly is no longer named where it was found when an edit gives $edit there', ({ value }) => {
    const extra = {
      resources: '/ExtGState<</G 21 0 R>>',
      objects: [
        { number: 21, body: `<</Font[${type3Font(50, 500, BIG)} 1]>>` },
        { number: 33, body: value },
      ],
    };
    const content = `${NESTED.replace('/A 1 Tf', '/G gs')} BT 0 0 Td (A) Tj ET`;
    const document = documentOf(content, { B: BIG, C: BIG, D: BIG }, extra);
    let edited = false;
    const result = walk(document, 'every-draw', () => {
      if (!edited) {
        edited = true;
        document.set(pdfReference(21, 0), document.get(pdfReference(33, 0)));
      }
    });
    expect([result.complete, result.warnings.map(warning => warning.replace(/font \S+: /u, 'font …: '))]).toStrictEqual([
      false,
      ['font-unreadable: font …: the ExtGState resource G no longer names the font'],
    ]);
  });

  it('draws a released font as an edit made before or after its release left it, and a held one as it was selected', () => {
    const pads = { A: BIG, B: BIG, C: BIG, D: BIG };
    const afterRelease = `${NESTED} BT 0 0 Td (A) Tj ET`;
    const beforeRelease = `BT /A 1 Tf ET ${GREEN_FILL} q BT /B 1 Tf ET q BT /C 1 Tf ET q BT /D 1 Tf 0 0 Td (A) Tj ET Q Q Q BT 0 0 Td (A) Tj ET`;
    const walkEdited = (content: string, padsOf: Partial<Record<Name, number>>): ReadonlyArray<string> => {
      const document = documentOf(content, padsOf, { objects: [EDITED_A] });
      return walk(document, 'every-draw', editAtFirstPaint(document, 'edited')).paints;
    };
    // The page walked with font A as the edit leaves it from the start.
    const fresh = (content: string): ReadonlyArray<string> => {
      const document = loadDocument(
        textPdfBytes({
          pages: [{ content, resources: `/Font<<${FONT_RESOURCES}>>${OTHER_RESOURCES}` }],
          objects: [...fontObjects({}).filter(object => object.number !== 10), { number: 10, body: type3Font(59, 900, 0) }, ...FIXED_OBJECTS],
        }),
      );
      return walk(document).paints;
    };
    expect([walkEdited(afterRelease, pads), walkEdited(beforeRelease, pads), walkEdited(beforeRelease, {})]).toStrictEqual([
      fresh(afterRelease),
      fresh(beforeRelease),
      walk(documentOf(beforeRelease, {})).paints,
    ]);
  });

  it('draws each of two states that selected one font before and after an edit as the font it selected, once both are released', () => {
    // A is selected, an equal copy of it is set at the fill, A is selected again in a saved state, read again with a new identity, and both are pushed out before each state shows A.
    const content = `BT /A 1 Tf ET ${GREEN_FILL} q BT /A 1 Tf ET ${NESTED.replace('BT /A 1 Tf ET ', '')} BT 0 0 Td (A) Tj ET Q BT 0 0 Td (A) Tj ET`;
    const walkCopying = (pad: number, forms: 'every-draw' | 'once-per-state'): Walk => {
      const pads = { A: pad, B: pad, C: pad, D: pad };
      const document = documentOf(content, pads, { objects: [{ number: 30, body: type3Font(50, 500, pad) }] });
      return walk(document, forms, editAtFirstPaint(document, 'edited'));
    };
    const padded = walkCopying(BIG, 'every-draw');
    expect([padded.paints, padded.warnings, distinct(walkCopying(BIG, 'once-per-state').paints)]).toStrictEqual([
      walkCopying(0, 'every-draw').paints,
      [],
      distinct(padded.paints),
    ]);
  });

  it('reports the kind of the font a released selection reads again after an edit made it a font of another kind', () => {
    // A, a Type 3 font, is set to a simple font at the first paint, after the reserve released it; the restored state strokes in mode 1 under stroke and fill alphas that differ.
    const content = `${NESTED} /GA gs 1 Tr BT 0 0 Td (A) Tj ET`;
    const extra = { resources: '/ExtGState<</GA<</CA 0.5/ca 0.25>>>>', objects: [{ number: 30, body: SIMPLE_A }] };
    const walkEdited = (forms: 'every-draw' | 'once-per-state'): ReadonlyArray<string> => {
      const document = documentOf(content, { A: BIG, B: BIG, C: BIG, D: BIG }, extra);
      return walk(document, forms, editAtFirstPaint(document, 'edited')).paints;
    };
    const fresh = loadDocument(
      textPdfBytes({
        pages: [{ content, resources: `/Font<<${FONT_RESOURCES}>>${OTHER_RESOURCES}${extra.resources}` }],
        objects: [...fontObjects({}).filter(object => object.number !== 10), { number: 10, body: SIMPLE_A }, ...FIXED_OBJECTS],
      }),
    );
    const everyDraw = walkEdited('every-draw');
    expect([everyDraw, distinct(walkEdited('once-per-state'))]).toStrictEqual([walk(fresh).paints, distinct(everyDraw)]);
  });

  it.each([
    { array: '[-1000 <0041>]', expected: ['1 [1,0,0,1,0,1]'] },
    { array: '[<0041> -1000 <0041>]', expected: ['1 [1,0,0,1,0,0]', '1 [1,0,0,1,0,0]'] },
  ])('moves by each number of $array along the writing mode of a released font read again after an edit made it vertical', ({ array, expected }) => {
    const content = `${NESTED} BT 0 0 Td ${array} TJ ET`;
    const pads = { A: BIG, B: BIG, C: BIG, D: BIG };
    const released = textInA(content, type0A('Identity-H', BIG), pads, type0A('Identity-V', 0));
    const horizontal = textInA(content, type0A('Identity-H', 0), {});
    expect([released, textInA(content, type0A('Identity-V', 0), {})]).toStrictEqual([expected, expected]);
    expect(horizontal).not.toStrictEqual(expected);
  });

  it('leaves the text position unknown after a TJ number in a released font that cannot be read again', () => {
    const document = documentOf(`${NESTED} BT 0 0 Td [-1000] TJ /B 1 Tf (A) Tj ET`, { A: BIG, B: BIG, C: BIG, D: BIG });
    const parts = internalsOf(document);
    const known: Array<boolean> = [];
    const edit = editAtFirstPaint(document, 'null');
    if (parts !== undefined) {
      interpretPage(parts, 0, {
        paint: () => {
          edit();
        },
        text: event => {
          known.push(event.positionKnown);
        },
      });
    }
    expect(known).toStrictEqual([true, false]);
  });

  it('counts the font of a text clip shown in a released font read again against maxClipPathBytes, as a Tf selecting it again does', () => {
    // The glyph's 164 bytes and the 2,335 font A counts: 768, 4 for its key 10.0 and 4 for its BaseFont, 389 for its Subtype, 776 for its CIDSystemInfo kept as its Ordering, and 394 for its Encoding Identity-H.
    const bound = 164 + 2335;
    // The first read of A again, for the restored state, is charged only past what the Tf that selected A charged; the clip still counts the font it gives.
    const restored = `${NESTED} BT ${' '.repeat(8)}7 Tr 0 0 Td <0041> Tj ET`;
    const selected = `${NESTED} BT /A 1 Tf 7 Tr 0 0 Td <0041> Tj ET`;
    expect([restored, selected].flatMap(content => [clipsAt(content, bound), clipsAt(content, bound - 1)])).toStrictEqual([1, 'clip-paths', 1, 'clip-paths']);
  });

  it('draws a form again once per state when the released font of its state fails to be read again, as on every draw', () => {
    // Font A is set at the fill to a font whose Widths cannot be parsed; each draw of F reads A again and fails, and a failed read may succeed at the next.
    const content = `BT /A 1 Tf ET q BT /B 1 Tf ET q BT /C 1 Tf ET q BT /D 1 Tf ET Q Q Q ${GREEN_FILL} /F Do /F Do`;
    const objects: ReadonlyArray<TestObject> = [
      { number: 30, body: '<</Type/Font/Subtype/Type1/BaseFont/Helvetica/FirstChar 65/LastChar 65/Widths 150 0 R>>' },
      { number: 150, body: '[667 (unterminated' },
    ];
    const walkFailing = (forms: 'every-draw' | 'once-per-state'): Walk => {
      const document = documentOf(content, { A: BIG, B: BIG, C: BIG, D: BIG }, { objects });
      return walk(document, forms, editAtFirstPaint(document, 'edited'));
    };
    const everyDraw = walkFailing('every-draw');
    expect(walkFailing('once-per-state')).toStrictEqual(everyDraw);
    expect(everyDraw.warnings.filter(warning => warning.startsWith('font-unreadable'))).toStrictEqual([
      'font-unreadable: font 10.0: unterminated literal string',
      'font-unreadable: font 10.0: unterminated literal string',
    ]);
  });

  it.each([
    { kind: 'a simple font', body: SIMPLE_A },
    { kind: 'a Type 3 font', body: EDITED_A.body },
  ])('gives the paint handler the font each text paint shows, once the reserve released its selection and an edit made it $kind', ({ body }) => {
    // D's glyph is painted after A, B and C are pushed out; at that first paint A is edited, so the restored state reads A again with a new identity, which the selection does not take.
    const document = documentOf(`${NESTED} BT 0 0 Td (A) Tj ET`, { A: BIG, B: BIG, C: BIG, D: BIG }, { objects: [{ number: 30, body }] });
    const parts = internalsOf(document);
    const edit = editAtFirstPaint(document, 'edited');
    const paints: Array<readonly [unknown, unknown]> = [];
    const shown: Array<unknown> = [];
    if (parts !== undefined) {
      interpretPage(parts, 0, {
        paint: (event, font) => {
          edit();
          if (event.kind === 'text') {
            paints.push([font, event.state.font?.selection.model]);
          }
        },
        text: event => {
          shown.push(event.font);
        },
      });
    }
    expect([paints.map(([font], index) => font !== undefined && font === shown[index]), paints.map(([, model]) => model === undefined)]).toStrictEqual([
      [true, true],
      [false, true],
    ]);
  });

  it('gives the paint handler the font a text paint in a pattern colour shows, once the reserve released its selection and an edit made it a simple font', () => {
    // As above, but the restored state fills with pattern P, so that the final A is painted in the pattern's colour.
    const document = documentOf(
      `${NESTED} /Pattern cs /P scn BT 0 0 Td (A) Tj ET`,
      { A: BIG, B: BIG, C: BIG, D: BIG },
      { objects: [{ number: 30, body: SIMPLE_A }] },
    );
    const parts = internalsOf(document);
    const edit = editAtFirstPaint(document, 'edited');
    const paints: Array<readonly [unknown, unknown, boolean]> = [];
    const shown: Array<unknown> = [];
    if (parts !== undefined) {
      interpretPage(parts, 0, {
        paint: (event, font) => {
          edit();
          if (event.kind === 'text') {
            paints.push([font, event.state.font?.selection.model, event.colorSpaces.some(space => space.pattern !== undefined)]);
          }
        },
        text: event => {
          shown.push(event.font);
        },
      });
    }
    expect([
      paints.map(([font], index) => font !== undefined && font === shown[index]),
      paints.map(([, model]) => model === undefined),
      paints.map(([, , inPattern]) => inPattern),
    ]).toStrictEqual([
      [true, true],
      [false, true],
      [false, true],
    ]);
  });

  it('touches no cache entry when a restored state draws a font the cache keeps, so that the next load drops the font used least recently by selection', () => {
    const pad = Math.ceil((0.45 * MAX_FONT_CACHE_BYTES) / PAD_ARRAY_BYTES);
    const content = 'BT /A 1 Tf ET q BT /B 1 Tf ET Q BT 0 0 Td (A) Tj ET q BT /C 1 Tf ET Q BT /A 1 Tf 0 0 Td (A) Tj ET';
    expect(walk(documentOf(content, { A: pad, B: pad, C: pad })).spent).toBe(17_679_822);
  });

  it('draws a form again once per state when the font of its state was released and edited since its last draw', () => {
    const content = `BT /A 1 Tf ET q ${GREEN_FILL} /F Do q BT /B 1 Tf ET q BT /C 1 Tf ET q BT /D 1 Tf ET Q Q Q /F Do Q`;
    const walkOnce = (forms: 'every-draw' | 'once-per-state'): ReadonlyArray<string> => {
      const document = documentOf(content, { A: BIG, B: BIG, C: BIG, D: BIG }, { objects: [EDITED_A] });
      return distinct(walk(document, forms, editAtFirstPaint(document, 'edited')).paints);
    };
    const everyDraw = walkOnce('every-draw');
    const unedited = walk(documentOf(content, {})).paints;
    expect([walkOnce('once-per-state'), everyDraw.some(paint => !unedited.includes(paint))]).toStrictEqual([everyDraw, true]);
  });

  describe('properties', () => {
    // What a page does between two fills: save or restore a state; select a font by Tf, or by ExtGState G, object 21, whose Font array holds font X written directly; show A; draw form F, which shows A in the state's font; draw form Fs, which selects font Y written directly in its own resources and shows A in it after pushing it out; show AA in Type 3 font T, whose procedure selects B, C and D; push the fonts held so far out, selecting B, C and D each in a saved state of its own; draw F, push the fonts out and draw F again; or edit a font or G at a fill of its own.
    type Step =
      | 'q'
      | 'Q'
      | 'gs'
      | 'show'
      | 'form'
      | 'selectingForm'
      | 'type3'
      | 'push'
      | 'redraw'
      | { readonly select: 'A' | 'B' | 'C' | 'D' | 'E' }
      | { readonly edit: 'A' | 'B' | 'C' | 'D'; readonly to: 'equal' | 'procedure' | 'simple' }
      | { readonly edit: 'G'; readonly to: 'equal' | 'other' };
    const STEP_CONTENT = {
      q: 'q',
      Q: 'Q',
      gs: '/G gs',
      show: 'BT 0 0 Td (A) Tj ET',
      form: '/F Do',
      selectingForm: '/Fs Do',
      type3: 'BT /T 1 Tf 0 0 Td (AA) Tj ET',
      push: PUSH_OUT,
      redraw: `/F Do ${PUSH_OUT} /F Do`,
    } as const satisfies Record<Exclude<Step, object>, string>;
    // Edits are rare, so that most sequences compare whole with the page drawn when the cache drops nothing.
    const step: fc.Arbitrary<Step> = fc.oneof(
      { arbitrary: fc.constantFrom<Step>('q', 'Q', 'gs', 'show', 'form', 'selectingForm', 'type3', 'push', 'redraw'), weight: 9 },
      { arbitrary: fc.record({ select: fc.constantFrom('A', 'B', 'C', 'D', 'E') }), weight: 4 },
      // An equal edit writes the value again as a new object, which a later read takes as a new font all the same; the others change the procedure the glyph is drawn by, make the font a simple font, or make G name font B.
      { arbitrary: fc.record({ edit: fc.constantFrom('A', 'B', 'C', 'D'), to: fc.constantFrom('equal', 'procedure', 'simple') }), weight: 1 },
      { arbitrary: fc.record({ edit: fc.constant('G'), to: fc.constantFrom('equal', 'other') }), weight: 1 },
    );
    const EDITABLE = { A: 0, B: 1, C: 2, D: 3 } as const;
    // The object an edit sets and the object holding the value it sets: 70 + i an equal copy of font i, 80 + i font i drawing its glyph by procedure 59, 90 + i font i as a simple font; 75 an equal copy of G and 85 G naming font B.
    const editObjects = (edit: Extract<Step, { readonly edit: string }>): [number, number] =>
      edit.edit === 'G'
        ? [21, edit.to === 'equal' ? 75 : 85]
        : [10 + EDITABLE[edit.edit], { equal: 70, procedure: 80, simple: 90 }[edit.to] + EDITABLE[edit.edit]];
    const isEdit = (each: Step): each is Extract<Step, { readonly edit: string }> => typeof each === 'object' && 'edit' in each;

    // The page's content and its objects, with the objects edits set holding from the start the values `edits` set.
    const documentFor = (steps: ReadonlyArray<Step>, pad: number, edits: ReadonlyArray<Extract<Step, { readonly edit: string }>> = []): LoadedDocument => {
      const content = steps
        .map(each => (typeof each === 'string' ? STEP_CONTENT[each] : 'select' in each ? `BT /${each.select} 1 Tf ET` : GREEN_FILL))
        .join(' ');
      const values: ReadonlyArray<TestObject> = [
        ...fontObjects({ A: pad, B: pad, C: pad, D: pad, E: pad, T: pad }),
        { number: 21, body: graphicsState(type3Font(54, 700, pad)) },
        ...[0, 1, 2, 3].flatMap(index => [
          { number: 70 + index, body: type3Font(50 + index, 500 + 50 * index, pad) },
          { number: 80 + index, body: type3Font(59, 900, pad) },
          { number: 90 + index, body: SIMPLE_A },
        ]),
        { number: 75, body: graphicsState(type3Font(54, 700, pad)) },
        { number: 85, body: graphicsState('11 0 R') },
      ];
      const set = new Map(edits.map(edit => editObjects(edit)));
      const objects = values.map(({ number, body }) => {
        const from = set.get(number);
        return { number, body: from === undefined ? body : (values.find(value => value.number === from)?.body ?? body) };
      });
      return loadDocument(
        textPdfBytes({
          pages: [{ content, resources: `/Font<<${FONT_RESOURCES}>>${OTHER_RESOURCES.replace('>>/Pattern', '/Fs 26 0 R>>/Pattern')}/ExtGState<</G 21 0 R>>` }],
          objects: [
            ...objects,
            ...FIXED_OBJECTS,
            {
              number: 26,
              body: streamBody(
                `/Type/XObject/Subtype/Form/BBox[0 0 1000 1000]/Resources<</Font<</Y ${type3Font(53, 650, pad)}/B 11 0 R/C 12 0 R/D 13 0 R>>>>`,
                `BT /Y 1 Tf ET ${PUSH_OUT} BT 0 0 Td (A) Tj ET`,
              ),
            },
          ],
        }),
        { maxProcessedBytes: Number.MAX_SAFE_INTEGER },
      );
    };

    // Walks the page, making each edit at its own fill, the only fills the page's own content makes.
    const walkEditing = (document: LoadedDocument, steps: ReadonlyArray<Step>, forms: 'every-draw' | 'once-per-state'): Walk => {
      const edits = steps.filter(each => isEdit(each));
      let fills = 0;
      return walk(document, forms, paint => {
        if (paint.operation !== 'fill' || paint.sources.length !== 1) {
          return;
        }
        const edit = edits[fills++];
        if (edit !== undefined) {
          const [number, from] = editObjects(edit);
          document.set(pdfReference(number, 0), document.get(pdfReference(from, 0)));
        }
      });
    };

    it('draws what a page whose fonts the cache never drops draws, and as many paints once per state as on every draw, whatever states select and edits change', async () => {
      await fc.assert(
        fc.property(fc.array(step, { minLength: 1, maxLength: 12 }), steps => {
          const padded = walkEditing(documentFor(steps, BIG), steps, 'every-draw');
          const once = walkEditing(documentFor(steps, BIG), steps, 'once-per-state');
          const uncapped = walkEditing(documentFor(steps, 0), steps, 'every-draw');
          const changing = steps.filter(each => isEdit(each) && each.to !== 'equal');
          // A font the reserve released is drawn as the edit left it, as a walk of the edited page draws it, and a font a state still holds as it was selected; with no such edit, as the page draws it when the cache drops nothing.
          const unexplained = (): ReadonlyArray<string> => {
            const edited = new Set([
              ...uncapped.paints,
              ...walk(
                documentFor(
                  steps,
                  0,
                  changing.filter(each => isEdit(each)),
                ),
              ).paints,
            ]);
            return padded.paints.filter(paint => !edited.has(paint));
          };
          const [actual, expected]: [unknown, unknown] =
            changing.length === 0
              ? [
                  [padded.paints, padded.warnings, padded.complete],
                  [uncapped.paints, uncapped.warnings, uncapped.complete],
                ]
              : [unexplained(), []];
          expect([distinct(once.paints), actual]).toStrictEqual([distinct(padded.paints), expected]);
        }),
      );
    }, 300_000);
  });
});
