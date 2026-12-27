import type { LoadedDocument } from '../../document/loadDocument.ts';
import type { OpenTypeFont } from '../../font/fontFile/parseOpenTypeFont.ts';
import type { TestObject } from '../../testing/pdfBuilder.ts';
import type { SyntheticGlyph } from '../../testing/syntheticTrueType.ts';
import type { GeometryClip, GeometryPaint, PaintGlyph, PaintGlyphOutline, WalkGeometryOptions } from './walkGeometry.ts';

import { describe, expect, it } from 'vitest';

import { transformPoint } from '../../content/matrix.ts';
import { createBudget } from '../../document/budget.ts';
import { loadDocument } from '../../document/loadDocument.ts';
import { createDocument } from '../../document/pdfDocument.ts';
import { rect } from '../../document/rect.ts';
import { InvalidArgumentError } from '../../error/invalidArgumentError.ts';
import { ResourceLimitError } from '../../error/resourceLimitError.ts';
import { embedFont } from '../../font/embed/embedFont.ts';
import { parseOpenTypeFont } from '../../font/fontFile/parseOpenTypeFont.ts';
import { pt } from '../../length/length.ts';
import { pdfReference } from '../../object/pdfObject.ts';
import { HeldBytes } from '../../operation/heldBytes.ts';
import { latin1Text, streamBody } from '../../testing/pdfBuilder.ts';
import { charstringPowerOfTwo, dictNumber, syntheticCff, syntheticCffTable } from '../../testing/syntheticCff.ts';
import { i16, syntheticTrueType, u16 } from '../../testing/syntheticTrueType.ts';
import { textPdfBytes } from '../../testing/textPdf.ts';

import { walkGeometry, walkGeometryHeld } from './walkGeometry.ts';

// Glyph 1 is one contour of the points (0, 0), (200, 0) and (200, 100) with an xMin of 0, written as bytes, whose box writes a left side bearing of −50 to hmtx, so that it is drawn moved by −50 (the glyf chapter's phantom points); glyph 2 is a square with a square counter wound the other way; glyph 3 places glyph 2 scaled by 0.5 and moved by (100, 50); glyph 4 has no contour.
const SHIFTED = [...i16(1, 0, 0, 200, 100), ...u16(2, 0), 0x01, 0x01, 0x01, ...i16(0, 200, 0), ...i16(0, 0, 100)];
const GLYPHS: ReadonlyArray<SyntheticGlyph> = [
  { advance: 1024 },
  { advance: 600, box: [-50, 0, 150, 100], data: SHIFTED },
  {
    advance: 900,
    box: [0, 0, 800, 800],
    contours: [
      [
        [0, 0, true],
        [800, 0, true],
        [800, 800, true],
        [0, 800, true],
      ],
      [
        [200, 200, true],
        [200, 600, true],
        [600, 600, true],
        [600, 200, true],
      ],
    ],
  },
  { advance: 900, box: [100, 50, 500, 450], components: [{ glyph: 2, offset: [100, 50], transform: 'scale', values: [0.5] }] },
  { advance: 512 },
];
// At 2,048 units to the em, so that glyph space, 1,000 units to the em, differs from font units.
const PROGRAM = syntheticTrueType({
  name: 'Outlines',
  unitsPerEm: 2048,
  glyphs: GLYPHS,
  characters: [
    [0x41, 1],
    [0x42, 2],
    [0x43, 3],
    [0x20, 4],
  ],
});

// Adobe Technical Note #5177, Appendix A: a Type 2 charstring of integer operands and the operators rmoveto, rlineto, rrcurveto and endchar.
const OPERATORS = { rmoveto: 21, rlineto: 5, rrcurveto: 8, endchar: 14 } as const;
const charstring = (...tokens: ReadonlyArray<number | keyof typeof OPERATORS>): Array<number> =>
  tokens.flatMap(token => (typeof token === 'number' ? dictNumber(token) : [OPERATORS[token]]));

// Glyph 1 is a square of 400 with a counter of a line and a curve.
const CFF_PROGRAM = syntheticCff({
  name: 'OutlinesCff',
  unitsPerEm: 1000,
  glyphs: [
    { advance: 500, data: charstring(0, 0, 'rmoveto', 100, 0, 'rlineto', 0, 100, 'rlineto', 'endchar') },
    {
      advance: 500,
      data: charstring(
        0,
        0,
        'rmoveto',
        400,
        0,
        'rlineto',
        0,
        400,
        'rlineto',
        -400,
        0,
        'rlineto',
        100,
        -300,
        'rmoveto',
        0,
        200,
        'rlineto',
        100,
        50,
        100,
        -50,
        0,
        -200,
        'rrcurveto',
        'endchar',
      ),
    },
  ],
  characters: [[0x41, 1]],
});

// A Type 0 font, object 120, with a CIDFontType2 descendant whose CIDToGIDMap is Identity, the descriptor 122 and the program stream 123; `encoding` and `extra` complete the font and the descendant.
const type0Objects = (program: Uint8Array, encoding = '/Identity-H', extra = ''): ReadonlyArray<TestObject> => [
  { number: 120, body: `<</Type/Font/Subtype/Type0/BaseFont/Outlines/Encoding${encoding}/DescendantFonts[121 0 R]>>` },
  {
    number: 121,
    body: `<</Type/Font/Subtype/CIDFontType2/BaseFont/Outlines/CIDSystemInfo<</Registry(Adobe)/Ordering(Identity)/Supplement 0>>/CIDToGIDMap/Identity/FontDescriptor 122 0 R${extra}>>`,
  },
  { number: 122, body: '<</Type/FontDescriptor/FontName/Outlines/Flags 4/Ascent 800/Descent -200/FontFile2 123 0 R>>' },
  { number: 123, body: streamBody('', latin1Text(program)) },
];

// A simple font, object 120, of `subtype`, whose descriptor 122 holds the stream 123 of `program` under `file`, with `dictionary` in the stream's dictionary, or no program.
const simpleObjects = (
  subtype: string,
  program?: { readonly file: string; readonly bytes: Uint8Array; readonly dictionary?: string },
): ReadonlyArray<TestObject> => [
  {
    number: 120,
    body: `<</Type/Font/Subtype/${subtype}/BaseFont/Outlines/Encoding/WinAnsiEncoding/FirstChar 65/LastChar 67/Widths[500 500 600]/FontDescriptor 122 0 R>>`,
  },
  {
    number: 122,
    body: `<</Type/FontDescriptor/FontName/Outlines/Flags 32/Ascent 800/Descent -200${program === undefined ? '' : `/${program.file} 123 0 R`}>>`,
  },
  ...(program === undefined ? [] : [{ number: 123, body: streamBody(program.dictionary ?? '', latin1Text(program.bytes)) }]),
];

const pageOf = (content: string, objects: ReadonlyArray<TestObject>): Uint8Array =>
  textPdfBytes({ pages: [{ content, resources: '/Font<</F1 120 0 R>>' }], objects });

const READ: WalkGeometryOptions = { glyphOutlines: 'read' };

interface Walked {
  readonly items: ReadonlyArray<GeometryPaint | GeometryClip>;
  readonly glyphs: ReadonlyArray<PaintGlyph>;
}

const walk = (document: LoadedDocument, options: WalkGeometryOptions = READ): Walked => {
  const items: Array<GeometryPaint | GeometryClip> = [];
  walkGeometry(
    document,
    0,
    item => {
      items.push(item);
      return undefined;
    },
    options,
  );
  const glyphs = items.flatMap(item => (item.operation === 'clip' ? (item.clip.glyphs ?? []) : (item.glyphs ?? [])));
  return { items, glyphs };
};

const walked = (bytes: Uint8Array, options?: WalkGeometryOptions): Walked => walk(loadDocument(bytes), options);

// Rounds away the error of the products that map a point, so that literal values can be compared.
const rounded = (value: number): number => Math.round(value * 1e9) / 1e9;

// A glyph's segments and its outline mapped to the page by its matrix, as pairs of rounded coordinates; an outline that is not given, as it is.
const onPage = ({ matrix, outline }: PaintGlyph): PaintGlyphOutline | readonly [string, ReadonlyArray<readonly [number, number]>] | undefined => {
  if (outline?.kind !== 'outline') {
    return outline;
  }
  const { segments, points } = outline.path;
  const mapped: Array<readonly [number, number]> = [];
  for (let at = 0; at < points.length; at += 2) {
    const [x, y] = transformPoint(matrix, points[at] ?? Number.NaN, points[at + 1] ?? Number.NaN);
    mapped.push([rounded(x), rounded(y)]);
  }
  return [segments, mapped];
};

// Each glyph's outline kind, or the reason it is unavailable.
const outcomes = (bytes: Uint8Array, options?: WalkGeometryOptions): ReadonlyArray<unknown> =>
  walked(bytes, options).glyphs.map(({ outline }) => (outline?.kind === 'unavailable' ? outline.reason : outline?.kind));

describe('placement', () => {
  it('maps the outline of a glyph in glyph space to the page by its matrix, under a rotated text matrix and a scaling CTM', () => {
    // Trm = [25 0 0 25 0 0] × [0 1 −1 0 100 200] × [2 0 0 4 0 0] = [0 100 −50 0 200 800] (ISO 32000-1:2008, 9.4.4), and glyph space is 1/1000 of text space (9.2.4): x' = 200 − 0.05y, y' = 800 + 0.1x.
    // Glyph 1's points, moved by the left side bearing −50 and scaled by 1000/2048, are (−24.4140625, 0), (73.2421875, 0) and (73.2421875, 48.828125); font units, no move, or the CTM taken before Tm give other numbers.
    const { glyphs } = walked(pageOf('2 0 0 4 0 0 cm BT /F1 25 Tf 0 1 -1 0 100 200 Tm <0001> Tj ET', type0Objects(PROGRAM)));
    expect(glyphs.map(glyph => onPage(glyph))).toStrictEqual([
      [
        'mllh',
        [
          [200, 797.55859375],
          [200, 807.32421875],
          [197.55859375, 807.32421875],
        ],
      ],
    ]);
  });

  it('places an outline of vertical writing at its origin 0, moved from the text position by the position vector', () => {
    // ISO 32000-1:2008, 9.7.4.3: DW 1000 and DW2 [880 −1000] give v = (500, 880), so at size 10 the origin 0 lies (−5, −8.8) from the position 100 200.
    const { glyphs } = walked(pageOf('BT /F1 10 Tf 100 200 Td <0001> Tj ET', type0Objects(PROGRAM, '/Identity-V', '/DW2[880 -1000]')));
    expect(glyphs.map(glyph => onPage(glyph))).toStrictEqual([
      [
        'mllh',
        [
          [94.755859375, 191.2],
          [95.732421875, 191.2],
          [95.732421875, 191.68828125],
        ],
      ],
    ]);
  });

  it('gives the glyph its index in the program, the program it was read from, and frozen values', () => {
    const { glyphs } = walked(pageOf('BT /F1 10 Tf <00010003> Tj ET', type0Objects(PROGRAM)));
    expect(
      glyphs.map(({ outline }) => [
        outline?.kind === 'outline' ? [outline.glyph, outline.program] : outline,
        Object.isFrozen(outline),
        outline?.kind === 'outline' && Object.isFrozen(outline.path) && Object.isFrozen(outline.path.points),
      ]),
    ).toStrictEqual([
      [[1, 'embedded'], true, true],
      [[3, 'embedded'], true, true],
    ]);
  });
});

// The outlines a PDF written with show gives for `text`, beside glyphOutline of the font it was written from for the glyphs textGlyphs lists, in glyph space: font units × 1000 / unitsPerEm.
const shownOutlines = (program: Uint8Array, text: string): readonly [ReadonlyArray<unknown>, ReadonlyArray<unknown>] => {
  const font: OpenTypeFont = parseOpenTypeFont(program);
  const document = createDocument();
  const embedded = embedFont(document, font);
  document.addPage({ mediaBox: rect(pt(0), pt(0), pt(200), pt(100)) }).draw(content => {
    content.text(shown => {
      shown.font(embedded, 10);
      shown.matrix(1, 0, 0, 1, 20, 30);
      shown.show(text);
    });
  });
  const scale = 1000 / font.unitsPerEm;
  const read = walked(document.save().toBytes()).glyphs.map(({ outline }) =>
    outline?.kind === 'outline' ? { segments: outline.path.segments, points: [...outline.path.points] } : outline,
  );
  const source = font.textGlyphs(text, 10).map(({ glyphId }) => {
    const outline = font.glyphOutline(glyphId);
    return outline === undefined ? { segments: '', points: [] } : { segments: outline.segments, points: outline.points.map(value => value * scale) };
  });
  return [read, source];
};

describe('outlines of a PDF written with show', () => {
  it('gives the outlines glyphOutline gives the source TrueType font, a composite and a glyph of no contour among them', () => {
    const [read, source] = shownOutlines(PROGRAM, 'AB C');
    expect(read).toStrictEqual(source);
    expect(read.map(outline => (typeof outline === 'object' && outline !== null && 'segments' in outline ? outline.segments : outline))).toStrictEqual([
      'mllh',
      'mlllhmlllh',
      '',
      'mlllhmlllh',
    ]);
  });

  it('gives the outlines glyphOutline gives the source CFF font, from the subset show embeds', () => {
    const [read, source] = shownOutlines(CFF_PROGRAM, 'A');
    expect([read, read]).toStrictEqual([
      source,
      [{ segments: 'mlllhmlch', points: [0, 0, 400, 0, 400, 400, 0, 400, 100, 100, 100, 300, 200, 350, 300, 300, 300, 100] }],
    ]);
  });
});

// A walk's glyphs' outcomes, with whether it is complete and its warnings' codes.
const walkedWhole = (bytes: Uint8Array, options: WalkGeometryOptions = READ): readonly [ReadonlyArray<unknown>, boolean, ReadonlyArray<string>] => {
  const glyphs: Array<PaintGlyph> = [];
  const result = walkGeometry(
    loadDocument(bytes),
    0,
    item => {
      glyphs.push(...(item.operation === 'clip' ? (item.clip.glyphs ?? []) : (item.glyphs ?? [])));
      return undefined;
    },
    options,
  );
  return [
    glyphs.map(({ outline }) => (outline?.kind === 'unavailable' ? outline.reason : outline?.kind)),
    result.complete,
    result.warnings.map(({ code }) => code),
  ];
};

const point = (x: number, y: number, on = true): readonly [number, number, boolean] => [x, y, on];

// A CMap that maps the code <0041> to CID 1 and uses UniJIS-UTF16-H, which is not supplied, for every other code.
const PARTIAL_CMAP: TestObject = {
  number: 124,
  body: streamBody('/Type/CMap', '/UniJIS-UTF16-H usecmap 1 begincodespacerange <0000> <FFFF> endcodespacerange 1 begincidchar <0041> 1 endcidchar'),
};

// A TrueType program whose glyphs 1 and 2, for A and B, are each one contour from 32,770 stored points: 1 + 1 + 2 × 32,766 + 2 = 65,536 points for glyph 1, with the on-curve points implied between consecutive off-curve ones, and 1 + 2 × 32,767 + 2 = 65,537 for glyph 2.
const LARGE_PROGRAM = syntheticTrueType({
  name: 'Outlines',
  unitsPerEm: 1000,
  glyphs: [
    { advance: 500 },
    {
      advance: 500,
      contours: [[point(0, 0), point(1, 0), ...Array.from({ length: 32_767 }, (_, index) => point(index + 2, 10, false)), point(32_770, 0)]],
    },
    { advance: 500, contours: [[point(0, 0), ...Array.from({ length: 32_768 }, (_, index) => point(index + 1, 10, false)), point(32_770, 0)]] },
  ],
  characters: [
    [0x41, 1],
    [0x42, 2],
  ],
});

// Every number a value holds, through its arrays and objects.
const numbersIn = (value: unknown, seen = new Set<unknown>()): Array<number> => {
  if (typeof value === 'number') {
    return [value];
  }
  if (typeof value !== 'object' || value === null || seen.has(value)) {
    return [];
  }
  seen.add(value);
  return Object.values(value).flatMap(item => numbersIn(item, seen));
};

// A walk's glyphs' outcomes, whether it is complete, its warnings' codes, and the numbers given to `visit` that are not finite.
const walkedFinite = (bytes: Uint8Array): readonly [ReadonlyArray<unknown>, boolean, ReadonlyArray<string>, ReadonlyArray<number>] => {
  const items: Array<GeometryPaint | GeometryClip> = [];
  const result = walkGeometry(
    loadDocument(bytes),
    0,
    item => {
      items.push(item);
      return undefined;
    },
    READ,
  );
  const glyphs = items.flatMap(item => (item.operation === 'clip' ? (item.clip.glyphs ?? []) : (item.glyphs ?? [])));
  return [
    glyphs.map(({ outline }) => (outline?.kind === 'unavailable' ? outline.reason : outline?.kind)),
    result.complete,
    result.warnings.map(({ code }) => code),
    numbersIn(items).filter(value => !Number.isFinite(value)),
  ];
};

// 2^1023, pushed as a product of integers (Adobe Technical Note #5177, 4.5).
const HALF = charstringPowerOfTwo(1023);
const CFF_SQUARE = charstring(0, 0, 'rmoveto', 100, 0, 'rlineto', 0, 100, 'rlineto', 'endchar');

// A name-keyed CFF program, FontFile3 with Subtype Type1C, whose glyphs after .notdef are A, B and C (SIDs 34 to 36) as far as `data` gives them.
const bareCff = (data: ReadonlyArray<ReadonlyArray<number>>, extra: Partial<Parameters<typeof syntheticCffTable>[0]> = {}): Uint8Array =>
  syntheticCffTable({
    name: 'Outlines',
    characters: [],
    glyphs: [{ advance: 0 }, ...data.map((glyph, index) => ({ advance: 500, sid: 34 + index, data: glyph }))],
    ...extra,
  }).bytes;

describe('outlines with points past what a double holds', () => {
  it.each([
    // Two lines of 2^1023 to the right end at infinity in the charstring itself.
    [
      'a charstring whose lines add up past the largest double',
      bareCff([[...charstring(0, 0, 'rmoveto'), ...HALF, ...charstring(0, 'rlineto'), ...HALF, ...charstring(0, 'rlineto', 0, 100, 'rlineto', 'endchar')]]),
    ],
    // A finite square under a FontMatrix of 10^305 maps to infinity, and to 0 × infinity, NaN, where the matrix is applied (ISO 32000-1:2008, 9.2.4).
    [
      'a FontMatrix that maps a finite square past it',
      bareCff([CFF_SQUARE], { topFontMatrix: false, extraDict: { top: [...[1e305, 1e305, -1e305, 1e305, 0, 0].flatMap(dictNumber), 12, 7] } }),
    ],
    // The seac form of endchar places the accent C, drawn from x = 2^1023, 2^1023 further right (Adobe Technical Note #5177, Appendix C), with B as its base.
    [
      'a seac accent placed past it',
      bareCff([[...HALF, ...charstring(0, 66, 67, 'endchar')], CFF_SQUARE, [...HALF, ...charstring(0, 'rmoveto', 0, 100, 'rlineto', 'endchar')]]),
    ],
  ])('gives the glyph of %s, painted and clipping, as damaged, adding no warning and giving visit no number that is not finite', (_, program) => {
    const page = pageOf(
      'BT /F1 10 Tf 5 5 Td (A) Tj 7 Tr (A) Tj ET',
      simpleObjects('Type1', { file: 'FontFile3', bytes: program, dictionary: '/Subtype/Type1C' }),
    );
    expect(walkedFinite(page)).toStrictEqual([['damaged', 'damaged'], true, [], []]);
  });

  it('gives the outline of a seac glyph whose accent stays within the doubles', () => {
    const program = bareCff([[...charstring(0, 0, 66, 67, 'endchar')], CFF_SQUARE, [...HALF, ...charstring(0, 'rmoveto', 0, 100, 'rlineto', 'endchar')]]);
    const page = pageOf(
      'BT /F1 10 Tf 5 5 Td (A) Tj 7 Tr (A) Tj ET',
      simpleObjects('Type1', { file: 'FontFile3', bytes: program, dictionary: '/Subtype/Type1C' }),
    );
    expect(walkedFinite(page)).toStrictEqual([['outline', 'outline'], true, [], []]);
  });
});

describe('unavailable outlines', () => {
  it('gives each reason the renderer draws a box for, adding no warning and leaving the walk complete', () => {
    const cases: ReadonlyArray<readonly [string, ReadonlyArray<TestObject>]> = [
      ['(A) Tj', simpleObjects('Type1')],
      ['(A) Tj', simpleObjects('Type1', { file: 'FontFile', bytes: new TextEncoder().encode('%!PS-AdobeFont-1.0') })],
      ['(A) Tj', simpleObjects('Type1', { file: 'FontFile3', bytes: Uint8Array.of(2, 0, 5, 0, 0), dictionary: '/Subtype/Type1C' })],
      ['(A) Tj', simpleObjects('Type1', { file: 'FontFile3', bytes: new TextEncoder().encode('not a font program') })],
      ['(A) Tj', simpleObjects('TrueType', { file: 'FontFile2', bytes: new TextEncoder().encode('not a font program') })],
      ['<00410042> Tj', [...type0Objects(PROGRAM, ' 124 0 R'), PARTIAL_CMAP]],
    ];
    expect(cases.map(([shown, objects]) => walkedWhole(pageOf(`BT /F1 10 Tf ${shown} ET`, objects)))).toStrictEqual([
      [['not-embedded'], true, []],
      [['type1'], true, []],
      [['cff2'], true, []],
      [['unsupported-program'], true, []],
      [['damaged'], true, []],
      // walkPaints warns of the CMap it cannot read, whatever glyphOutlines is.
      [['outline', 'cid-unknown'], true, ['cmap-unavailable']],
    ]);
    expect(walkedWhole(pageOf('BT /F1 10 Tf <00410042> Tj ET', [...type0Objects(PROGRAM, ' 124 0 R'), PARTIAL_CMAP]), {})).toStrictEqual([
      [undefined, undefined],
      true,
      ['cmap-unavailable'],
    ]);
  });

  it('gives every glyph of one reason the same frozen value', () => {
    const { glyphs } = walked(pageOf('BT /F1 10 Tf (AB) Tj (A) Tj ET', simpleObjects('Type1')));
    const [first] = glyphs;
    expect([glyphs.length, glyphs.every(({ outline }) => outline === first?.outline), Object.isFrozen(first?.outline)]).toStrictEqual([3, true, true]);
  });

  it('gives an outline of 65,536 points, and outline-limit for one of 65,537', () => {
    const { glyphs } = walked(pageOf('BT /F1 10 Tf (AB) Tj ET', simpleObjects('TrueType', { file: 'FontFile2', bytes: LARGE_PROGRAM })));
    expect(glyphs.map(({ outline }) => (outline?.kind === 'outline' ? outline.path.points.length / 2 : outline))).toStrictEqual([
      65_536,
      { kind: 'unavailable', reason: 'outline-limit' },
    ]);
  });

  it('gives not-kept under a maxFontBytes one below what the program counts, and the outline at it', () => {
    const bytes = pageOf('BT /F1 10 Tf <0001> Tj ET', type0Objects(PROGRAM));
    const held = new HeldBytes({ maxBytes: 2 ** 40, reason: 'max-held-bytes', call: 'walkGeometry' });
    walkGeometryHeld(loadDocument(bytes), 0, () => undefined, READ, held);
    const counted = held.accounts.find(({ holder }) => holder === 'The glyph outline programs')?.peakBytes ?? 0;
    expect([
      counted > PROGRAM.length,
      outcomes(bytes, { ...READ, maxFontBytes: counted }),
      outcomes(bytes, { ...READ, maxFontBytes: counted - 1 }),
    ]).toStrictEqual([true, ['outline'], ['not-kept']]);
  });
});

// The glyphs of each text paint and text clip of a walk, as the outcome of each glyph's outline, or undefined where it gives no glyphs, with whether the walk is complete, its warnings' codes, how often it asked fontProvider for a program and what it was charged.
const clipWalk = (bytes: Uint8Array, options: WalkGeometryOptions = READ) => {
  const document = loadDocument(bytes);
  const budget = createBudget([document]);
  const shown: Array<readonly [string, ReadonlyArray<string | undefined> | undefined]> = [];
  let asked = 0;
  const fontProvider = (): Uint8Array => {
    asked++;
    return PROGRAM;
  };
  const result = budget.run(() =>
    walkGeometry(
      document,
      0,
      item => {
        const glyphs = item.operation === 'clip' ? item.clip.glyphs : item.glyphs;
        shown.push([item.operation, glyphs?.map(({ outline }) => (outline?.kind === 'unavailable' ? outline.reason : outline?.kind))]);
        return undefined;
      },
      { ...options, fontProvider },
    ),
  );
  return { shown, complete: result.complete, warnings: result.warnings.map(({ code }) => code), asked, charged: budget.processedBytes.spent };
};

// ISO 32000-1:2008, 9.3.6: the outlines of every string shown in modes 4 to 7 are in the clip, so those of the strings that can be read alone are not its area.
describe('outlines of text clips with a string that cannot be read', () => {
  it('reads, asks for and charges no outline for such a clip, where the string before it can be read, and does for one without such a string', () => {
    const lost = pageOf('BT 7 Tr (A) Tj /F1 10 Tf (A) Tj ET', simpleObjects('Type1'));
    const { charged, ...walkedLost } = clipWalk(lost);
    expect(walkedLost).toStrictEqual({ shown: [['clip', undefined]], complete: false, warnings: ['resource-missing', 'font-unreadable'], asked: 0 });
    expect(charged).toBe(clipWalk(lost, {}).charged);
    // The string with no font set is in mode 3, which adds nothing to the clip.
    const read = pageOf('BT 3 Tr (A) Tj 7 Tr /F1 10 Tf (A) Tj ET', simpleObjects('Type1'));
    const { charged: readCharged, ...walkedRead } = clipWalk(read);
    expect(walkedRead).toStrictEqual({ shown: [['clip', ['outline']]], complete: false, warnings: ['resource-missing'], asked: 1 });
    expect(readCharged).toBeGreaterThan(clipWalk(read, {}).charged);
  });

  it('gives a code whose CID is not known its reason in the text paint, and the clip of the same string no glyphs', () => {
    const { shown, complete, warnings } = clipWalk(pageOf('BT /F1 10 Tf 4 Tr <00410042> Tj ET', [...type0Objects(PROGRAM, ' 124 0 R'), PARTIAL_CMAP]));
    expect([shown, complete, warnings]).toStrictEqual([
      [
        ['text-fill', ['outline', 'cid-unknown']],
        ['clip', undefined],
      ],
      false,
      ['cmap-unavailable', 'font-unreadable'],
    ]);
  });
});

describe('fontProvider', () => {
  it('reads the program it gives for a font that embeds none, asking once for the font across shows', () => {
    const asked: Array<unknown> = [];
    const { glyphs } = walked(pageOf('BT /F1 10 Tf (A) Tj (AB) Tj ET', simpleObjects('Type1')), {
      ...READ,
      fontProvider: font => {
        asked.push(font);
        return PROGRAM;
      },
    });
    expect([asked, glyphs.map(({ outline }) => (outline?.kind === 'outline' ? [outline.glyph, outline.program] : outline))]).toStrictEqual([
      [{ name: 'Outlines', subtype: 'Type1', reason: 'not-embedded', flags: 32, ordering: undefined }],
      [
        [1, 'provided'],
        [1, 'provided'],
        [2, 'provided'],
      ],
    ]);
  });

  it('ends the walk with what the provider throws, unchanged, an Error or not', () => {
    const bytes = pageOf('BT /F1 10 Tf (A) Tj ET', simpleObjects('Type1'));
    // Whether the walk throws `value` itself.
    const throwsItself = (value: unknown): boolean => {
      try {
        walked(bytes, {
          ...READ,
          fontProvider: () => {
            throw value;
          },
        });
      } catch (error: unknown) {
        return error === value;
      }
      return false;
    };
    expect([throwsItself(new RangeError('no program')), throwsItself({ reason: 'not an error' }), throwsItself('a string')]).toStrictEqual([true, true, true]);
  });

  it('gives the program it gave for the glyphs read after an edit made during the walk', () => {
    // Object 130 is set to itself at the first paint, which changes the document's object revision and leaves the font as it was.
    const document = loadDocument(pageOf('BT /F1 10 Tf (A) Tj (A) Tj ET', [...simpleObjects('TrueType'), { number: 130, body: '<</Unrelated true>>' }]));
    const glyphs = editedWalk(
      document,
      () => {
        document.set(pdfReference(130, 0), document.get(pdfReference(130, 0)));
      },
      { ...READ, fontProvider: () => PROGRAM },
    );
    expect(glyphs.map(({ outline }) => (outline?.kind === 'outline' ? [outline.glyph, outline.program] : outline))).toStrictEqual([
      [1, 'provided'],
      [1, 'provided'],
    ]);
  });

  it('is not asked under glyphOutlines none', () => {
    const asked: Array<unknown> = [];
    walked(pageOf('BT /F1 10 Tf (A) Tj ET', simpleObjects('Type1')), { fontProvider: font => void asked.push(font) });
    expect(asked).toStrictEqual([]);
  });
});

describe('sharing', () => {
  it('gives the uses of one glyph, of paints and of a text clip, the same outline while the cache keeps it', () => {
    const { items, glyphs } = walked(pageOf('BT /F1 10 Tf 6 Tr <00010001> Tj <0001> Tj ET', type0Objects(PROGRAM)));
    const [first] = glyphs;
    expect([
      items.map(item => item.operation),
      glyphs.length,
      glyphs.every(({ outline }) => outline === first?.outline),
      first?.outline?.kind === 'outline' ? first.outline.path.segments : undefined,
    ]).toStrictEqual([['text-fill', 'text-stroke', 'text-fill', 'text-stroke', 'clip'], 9, true, 'mllh']);
  });

  it('leaves every outline undefined under glyphOutlines none, the default', () => {
    const page = pageOf('BT /F1 10 Tf 6 Tr <0001> Tj ET', type0Objects(PROGRAM));
    expect([walked(page, {}).glyphs.map(({ outline }) => outline), walked(page, { glyphOutlines: 'none' }).glyphs.map(({ outline }) => outline)]).toStrictEqual(
      [
        [undefined, undefined, undefined],
        [undefined, undefined, undefined],
      ],
    );
  });
});

// The processed bytes a walk of `bytes` spends.
const spent = (bytes: Uint8Array, options: WalkGeometryOptions): number => {
  const document = loadDocument(bytes);
  const budget = createBudget([document]);
  budget.run(() => walkGeometry(document, 0, () => undefined, options));
  return budget.processedBytes.spent;
};

// What reading the outlines of the glyphs `codes` select adds to a walk's processed bytes.
const extra = (codes: string): number => {
  const bytes = pageOf(`BT /F1 10 Tf <${codes}> Tj ET`, type0Objects(PROGRAM));
  return spent(bytes, READ) - spent(bytes, {});
};

describe('bounds and charges', () => {
  it("counts each use of a glyph's outline against maxPathPoints, at its points and one below", () => {
    const bytes = pageOf('BT /F1 10 Tf <0001> Tj ET', type0Objects(PROGRAM));
    const refused = (options: WalkGeometryOptions): string => {
      try {
        walked(bytes, options);
      } catch (error: unknown) {
        if (error instanceof ResourceLimitError) {
          return error.reason;
        }
        throw error;
      }
      return 'walked';
    };
    expect([refused({ ...READ, maxPathPoints: 3 }), refused({ ...READ, maxPathPoints: 2 }), refused({ maxPathPoints: 0 })]).toStrictEqual([
      'walked',
      'max-path-points',
      'walked',
    ]);
  });

  it('charges 16 bytes for each point of an outline at each use, a use from the cache included', () => {
    // Glyph 1's 3 points, at 16 bytes each, for each of the two uses beyond the first.
    expect(extra('000100010001') - extra('0001')).toBe(96);
  });
});

const ledger = (): HeldBytes => new HeldBytes({ maxBytes: 2 ** 40, reason: 'max-held-bytes', call: 'walkGeometry' });
const heldBy = (held: HeldBytes, holder: string): number | undefined => held.accounts.find(account => account.holder === holder)?.rawBytes;
const uncached = (bytes: Uint8Array): LoadedDocument => loadDocument(bytes, { parsedObjectCacheBytes: 0 });

const refusal = (bytes: Uint8Array, maxHeldBytes: number): string | readonly [string, string | undefined] => {
  try {
    walkGeometry(uncached(bytes), 0, () => undefined, { ...READ, maxHeldBytes });
  } catch (error: unknown) {
    if (error instanceof ResourceLimitError) {
      return [error.reason, /^(.+?) would hold more than /u.exec(error.message)?.[1]];
    }
    throw error;
  }
  return 'walked';
};

describe('held bytes', () => {
  // Two uses of glyph 1, of 3 points: 352 bytes for each glyph and its outline copy once, 320 bytes and 64 for each point, 512; a clip event is no paint event, so the paint's count stays until the fill. The two text clips use the copy three times, two in one clip, and count it once.
  it("counts a text paint's outline copies once beside its glyphs until the next paint, and a text clip's once over the walk's clips until the walk ends", () => {
    const held = ledger();
    const seen: Array<readonly [string, number | undefined, number | undefined]> = [];
    walkGeometryHeld(
      uncached(pageOf('BT /F1 10 Tf <00010001> Tj 7 Tr <00010001> Tj ET BT /F1 10 Tf 7 Tr <0001> Tj ET 0 0 1 1 re f', type0Objects(PROGRAM))),
      0,
      item => void seen.push([item.operation, heldBy(held, 'The text glyphs'), heldBy(held, 'The text clip outlines')]),
      READ,
      held,
    );
    expect([seen, heldBy(held, 'The text glyphs'), heldBy(held, 'The text clip outlines')]).toStrictEqual([
      [
        ['text-fill', 1216, 0],
        ['clip', 1216, 512],
        ['clip', 1216, 512],
        ['fill', 0, 512],
      ],
      0,
      0,
    ]);
  });

  // Glyphs 1 to 3, of 3, 8 and 8 points: the text glyphs hold 3 × 352 and the copies 512, 832 and 832, 3,232 bytes, the outline cache counts the outlines with their copies at 1.1 times, and the program store the program with what reading it parsed.
  it('walks a page under a maxHeldBytes of its peak and refuses it one byte below', () => {
    const bytes = pageOf('BT /F1 10 Tf <000100020003> Tj ET', type0Objects(PROGRAM));
    const held = ledger();
    walkGeometryHeld(uncached(bytes), 0, () => undefined, READ, held);
    const peaks = Object.fromEntries(
      ['The glyph outline cache', 'The glyph outline programs', 'The text glyphs'].map(holder => [
        holder,
        held.accounts.find(account => account.holder === holder)?.peakBytes,
      ]),
    );
    expect([held.peakBytes, peaks, refusal(bytes, held.peakBytes), refusal(bytes, held.peakBytes - 1)]).toStrictEqual([
      27_836,
      { 'The glyph outline cache': 4484, 'The glyph outline programs': 3328, 'The text glyphs': 3232 },
      'walked',
      ['max-held-bytes', 'The text glyphs'],
    ]);
  });

  // Glyph 1 of LARGE_PROGRAM, of 65,536 points: one copy, 320 bytes and 64 for each point, passes the 4 MiB the outline cache keeps, so every use reads another copy that is counted on its own. The paint holds 2 × 352 for its glyphs and 2 × (320 + 65,536 × 64) for its two copies, 8,389,952 bytes, and the clip its two copies, 8,389,248.
  it('counts an outline copy the cache cannot keep at each use, and gives each use another object', () => {
    const held = ledger();
    const seen: Array<readonly [string, number | undefined, number | undefined]> = [];
    const outlines: Array<PaintGlyphOutline | undefined> = [];
    walkGeometryHeld(
      uncached(pageOf('BT /F1 10 Tf (AA) Tj 7 Tr (AA) Tj ET 0 0 1 1 re f', simpleObjects('TrueType', { file: 'FontFile2', bytes: LARGE_PROGRAM }))),
      0,
      item => {
        seen.push([item.operation, heldBy(held, 'The text glyphs'), heldBy(held, 'The text clip outlines')]);
        outlines.push(...(item.operation === 'clip' ? [] : (item.glyphs ?? [])).map(({ outline }) => outline));
      },
      READ,
      held,
    );
    expect([seen, outlines.length, outlines[0] !== outlines[1]]).toStrictEqual([
      [
        ['text-fill', 8_389_952, 0],
        ['clip', 8_389_952, 8_389_248],
        ['fill', 0, 8_389_248],
      ],
      2,
      true,
    ]);
  });
});

// A TrueType program whose glyph 1 is a square of 400 units at 1,000 units to the em, which an edit during a walk puts in place of PROGRAM.
const SQUARE = syntheticTrueType({
  name: 'Outlines',
  unitsPerEm: 1000,
  glyphs: [{ advance: 500 }, { advance: 500, contours: [[point(0, 0), point(400, 0), point(400, 400), point(0, 400)]] }],
  characters: [[0x41, 1]],
});

// The glyphs of the text paints a walk of `document` gives, with `edit` made as the first paint is visited.
const editedWalk = (document: LoadedDocument, edit: () => void, options: WalkGeometryOptions, held?: HeldBytes): ReadonlyArray<PaintGlyph> => {
  const glyphs: Array<PaintGlyph> = [];
  walkGeometryHeld(
    document,
    0,
    item => {
      if (glyphs.length === 0) {
        edit();
      }
      glyphs.push(...(item.operation === 'clip' ? [] : (item.glyphs ?? [])));
      return undefined;
    },
    options,
    held ?? ledger(),
  );
  return glyphs;
};

describe('an edit during the walk', () => {
  // Glyph 1 shown three times, with the program stream 123 replaced by the stream of SQUARE, object 125, at the first paint. What was read before the edit is given back at it, so each holder peaks at one revision's count: the outline cache at SQUARE's outline with its copy, 1,397, above PROGRAM's 1,316, and the program store at PROGRAM, 1,984, above SQUARE.
  it('reads the outlines after the edit from the new program, sharing them, and drops what was read before it', () => {
    const document = uncached(
      pageOf('BT /F1 10 Tf <0001> Tj <0001> Tj <0001> Tj ET', [...type0Objects(PROGRAM), { number: 125, body: streamBody('', latin1Text(SQUARE)) }]),
    );
    const held = ledger();
    const glyphs = editedWalk(
      document,
      () => {
        document.set(pdfReference(123, 0), document.get(pdfReference(125, 0)));
      },
      READ,
      held,
    );
    const peaks = ['The glyph outline cache', 'The glyph outline programs'].map(holder => held.accounts.find(account => account.holder === holder)?.peakBytes);
    expect([glyphs.map(({ outline }) => (outline?.kind === 'outline' ? [outline.path.segments, [...outline.path.points]] : outline)), peaks]).toStrictEqual([
      [
        ['mllh', [-24.4140625, 0, 73.2421875, 0, 73.2421875, 48.828125]],
        ['mlllh', [0, 0, 400, 0, 400, 400, 0, 400]],
        ['mlllh', [0, 0, 400, 0, 400, 400, 0, 400]],
      ],
      [1397, 1984],
    ]);
    expect(glyphs[1]?.outline).toBe(glyphs[2]?.outline);
  });
});

describe('options', () => {
  const page = pageOf('BT /F1 10 Tf (A) Tj ET', simpleObjects('Type1'));
  const refused = (options: unknown): string => {
    try {
      walkGeometry(loadDocument(page), 0, () => undefined, Object.fromEntries(Object.entries(options ?? {})));
    } catch (error: unknown) {
      if (error instanceof InvalidArgumentError) {
        return error.message;
      }
      throw error;
    }
    return 'accepted';
  };

  it('refuses a glyphOutlines, fontProvider or maxFontBytes outside its type, naming the call and the option', () => {
    expect(
      [{ glyphOutlines: 'all' }, { fontProvider: 'program' }, { maxFontBytes: -1 }, { maxFontBytes: 1.5 }, { glyphOutlines: 'read', maxFontBytes: 0 }].map(
        options => refused(options),
      ),
    ).toStrictEqual([
      expect.stringMatching(/^walkGeometry: glyphOutlines /u),
      expect.stringMatching(/^walkGeometry: fontProvider /u),
      expect.stringMatching(/^walkGeometry: maxFontBytes /u),
      expect.stringMatching(/^walkGeometry: maxFontBytes /u),
      'accepted',
    ]);
  });
});
