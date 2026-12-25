import type { DocumentInternals } from '../../document/documentInternals.ts';
import type { LoadedDocument } from '../../document/loadDocument.ts';
import type { FontModel } from '../../font/fontModel.ts';
import type { FontProvider } from '../../font/glyph/fontProvider.ts';
import type { TestObject } from '../../testing/pdfBuilder.ts';
import type { GlyphShape } from './drawText.ts';

import { describe, expect, it } from 'vitest';

import { internalsOf } from '../../document/documentInternals.ts';
import { loadDocument } from '../../document/loadDocument.ts';
import { drawFont, outlineFont } from '../../font/drawFont.ts';
import { FontCache } from '../../font/fontCache.ts';
import { fontOutlines } from '../../font/glyph/fontOutlines.ts';
import { GlyphOutlineCache } from '../../font/glyph/glyphOutlineCache.ts';
import { pdfReference } from '../../object/pdfObject.ts';
import { currentMeter } from '../../operation/operation.ts';
import { inOperation } from '../../testing/inOperation.ts';
import { buildPdf, latin1Bytes, latin1Text, streamBody } from '../../testing/pdfBuilder.ts';
import { syntheticTrueType } from '../../testing/syntheticTrueType.ts';

import { TextDrawer } from './drawText.ts';

// A TrueType program whose glyph for A is a box of 500 by 700 units.
const data = syntheticTrueType({
  name: 'Bound',
  glyphs: [{ advance: 500 }, { advance: 500, box: [0, 0, 500, 700] }],
  characters: [[0x41, 1]],
});

// What the program is counted for once A is drawn from it: 1,024 bytes, its data, and its (3, 1) cmap subtable lookups, 72 bytes for each of its 2 segments.
const WITH_LOOKUPS = 1024 + data.length + 2 * 72;

// Font `index`, object 100 + index, a simple TrueType font named F<index> with no program.
const filler = (index: number): TestObject => ({
  number: 100 + index,
  body: `<</Type/Font/Subtype/TrueType/BaseFont/F${String(index)}/Encoding/WinAnsiEncoding/FirstChar 65/LastChar 65/Widths[500]>>`,
});

const fillerKey = (index: number): string => `${String(100 + index)}.0`;

// Object 10, a simple TrueType font whose descriptor 11 embeds the program as FontFile2 in stream 12.
const EMBEDDED: ReadonlyArray<TestObject> = [
  { number: 10, body: '<</Type/Font/Subtype/TrueType/BaseFont/Embedded/Encoding/WinAnsiEncoding/FirstChar 65/LastChar 65/Widths[500]/FontDescriptor 11 0 R>>' },
  { number: 11, body: '<</Type/FontDescriptor/FontName/Embedded/Flags 32/Ascent 800/Descent -200/FontFile2 12 0 R>>' },
  { number: 12, body: streamBody('', latin1Text(data)) },
];

// Object 20, a simple TrueType font named Provided with no program, for which fontProvider is asked; Flags 32 makes A select its glyph through the (3, 1) subtable.
const PROVIDED: TestObject = {
  number: 20,
  body: '<</Type/Font/Subtype/TrueType/BaseFont/Provided/Encoding/WinAnsiEncoding/FirstChar 65/LastChar 65/Widths[500]/FontDescriptor 21 0 R>>',
};
const PROVIDED_DESCRIPTOR: TestObject = { number: 21, body: '<</Type/FontDescriptor/FontName/Provided/Flags 32/Ascent 800/Descent -200>>' };

// Object `number`, a Type 0 font named `name` with no program, whose descendant, `number` + 1, with descriptor `number` + 2, names CIDSystemInfo 9.
const orderingFont = (number: number, name: string): ReadonlyArray<TestObject> => [
  { number, body: `<</Type/Font/Subtype/Type0/BaseFont/${name}/Encoding/Identity-H/DescendantFonts[${String(number + 1)} 0 R]>>` },
  {
    number: number + 1,
    body: `<</Type/Font/Subtype/CIDFontType2/BaseFont/${name}/CIDSystemInfo 9 0 R/FontDescriptor ${String(number + 2)} 0 R/DW 500>>`,
  },
  { number: number + 2, body: `<</Type/FontDescriptor/FontName/${name}/Flags 4/Ascent 800/Descent -200>>` },
];

// The two-byte code an orderingFont shows, CID 1 through Identity-H.
const ORDERING_CODE = '\u0000\u0001';

// The request fontProvider is given for the orderingFont named `name` when CIDSystemInfo 9 has an Ordering of `length` Os, serialized.
const orderingRequest = (name: string, length: number): string =>
  JSON.stringify({ name, subtype: 'Type0', reason: 'not-embedded', flags: 4, ordering: 'O'.repeat(length) });

// Object 30, a font with no program whose Differences array holds 4 entries: the code 65, then three names of 2, 3 and 1 characters, 6 in all.
const DIFFERENCES: TestObject = {
  number: 30,
  body: '<</Type/Font/Subtype/Type1/BaseFont/Different/Encoding<</Differences[65/Aa/Bbb/C]>>/FirstChar 65/LastChar 67/Widths[500 500 500]>>',
};

// A document and its internals.
interface Opened {
  readonly document: LoadedDocument;
  readonly source: DocumentInternals;
}

// A document holding `fillers` filler fonts beside `objects`, with its internals.
const documentOf = (fillers: number, objects: ReadonlyArray<TestObject>): Opened => {
  const document = loadDocument(
    buildPdf([
      {
        xref: 'classic',
        objects: [
          { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
          { number: 2, body: '<</Type/Pages/Kids[]/Count 0>>' },
          ...objects,
          ...Array.from({ length: fillers }, (_, index) => filler(index)),
        ],
        trailer: '/Root 1 0 R',
      },
    ]).bytes,
  );
  const source = internalsOf(document);
  if (source === undefined) {
    throw new Error('the document has no internals');
  }
  return { document, source };
};

// Draws A, or another of the one-byte `characters`, in fonts read from one document through one TextDrawer made with renderPage's `keptStateScaleBytes`, the default when undefined, which a test drives through `draw`, each font named by its object number and read under the key `keyOf` gives it, its object number and generation by default; the fonts are read before the first draw.
const drawing = <T>(
  source: DocumentInternals,
  numbers: ReadonlyArray<number>,
  provider: FontProvider | undefined,
  run: (draw: (number: number, character?: string) => GlyphShape['kind'], drawer: TextDrawer) => T,
  {
    keptStateScaleBytes,
    characters = ['A'],
    keyOf = number => `${String(number)}.0`,
  }: { readonly keptStateScaleBytes?: number; readonly characters?: ReadonlyArray<string>; readonly keyOf?: (number: number) => string } = {},
): T =>
  inOperation(() => {
    const fonts = new FontCache(source, undefined, 'least-recently-used');
    const glyphs = new Map(
      numbers.flatMap(number => {
        const font: FontModel = fonts.font(pdfReference(number, 0), keyOf(number));
        return characters.map(character => {
          const split = font.glyphs(latin1Bytes(character), Number.POSITIVE_INFINITY, { checks: 0 });
          const [glyph] = split.kind === 'glyphs' ? split.glyphs : [];
          if (glyph === undefined) {
            throw new Error(`${character} does not split in font ${String(number)}`);
          }
          return [`${String(number)}${character}`, { font: drawFont(font), glyph }] as const;
        });
      }),
    );
    const drawer = new TextDrawer(source, provider, () => undefined, undefined, keptStateScaleBytes);
    const draw = (number: number, character = 'A'): GlyphShape['kind'] => {
      const shown = glyphs.get(`${String(number)}${character}`);
      if (shown === undefined) {
        throw new Error(`${character} of font ${String(number)} was not read`);
      }
      return drawer.shape({ ...shown, matrix: [1, 0, 0, 1, 0, 0], positionKnown: true }).kind;
    };
    return run(draw, drawer);
  });

const range = (from: number, to: number): Array<number> => Array.from({ length: to - from }, (_, index) => from + index);

// The processed bytes `run` charges.
const chargeOf = (run: () => void): number => {
  const before = currentMeter().used;
  run();
  return currentMeter().used - before;
};

// Draws a glyph of fonts 20 and 30, orderingFonts named A and Bb whose descendants both name CIDSystemInfo 9, of an Ordering of `length` Os, and gives the request fontProvider is asked with for each, serialized, and what was charged from the start of its draw until it is asked.
const requestsAndCharges = (length: number): ReadonlyArray<readonly [string, number]> => {
  const { source } = documentOf(0, [
    { number: 9, body: `<</Registry(Adobe)/Ordering(${'O'.repeat(length)})/Supplement 0>>` },
    ...orderingFont(20, 'A'),
    ...orderingFont(30, 'Bb'),
  ]);
  const requests: Array<readonly [string, number]> = [];
  let start = 0;
  const provider: FontProvider = font => {
    requests.push([JSON.stringify(font), currentMeter().used - start]);
    return undefined;
  };
  drawing(
    source,
    [20, 30],
    provider,
    draw => {
      for (const number of [20, 30]) {
        start = currentMeter().used;
        draw(number, ORDERING_CODE);
      }
    },
    { characters: [ORDERING_CODE] },
  );
  return requests;
};

const encodedFont = (number: number, encoding: string): TestObject => ({
  number,
  body: `<</Type/Font/Subtype/Type1/BaseFont/Different/Encoding ${encoding}/FirstChar 65/LastChar 65/Widths[500]>>`,
});

describe('the fonts whose entries a TextDrawer keeps', () => {
  it('keeps the entries of 1,024 fonts, and drops the one used least recently for the 1,025th', () => {
    const { source } = documentOf(1025, []);
    const kept = drawing(
      source,
      range(0, 1025).map(index => 100 + index),
      undefined,
      (draw, drawer) => {
        for (const index of range(0, 1024)) {
          draw(100 + index);
        }
        const full = drawer.keptFonts;
        // Drawing font 0 again makes it the most recently used, so font 1, not font 0, is dropped for font 1,024.
        draw(100);
        const used = drawer.keptFonts;
        draw(100 + 1024);
        return [full, used, drawer.keptFonts];
      },
    );
    expect(kept).toStrictEqual([range(0, 1024).map(fillerKey), [...range(1, 1024), 0].map(fillerKey), [...range(2, 1024), 0, 1024].map(fillerKey)]);
  });

  it('keeps the order of use when a font is drawn again after another font is made, and when the font last used is drawn again', () => {
    const { source } = documentOf(3, []);
    const orders = drawing(source, [100, 101, 102], undefined, (draw, drawer) => {
      draw(100);
      draw(101);
      // Font 100 moves behind 101, and font 102 is made behind it; drawing 100 again must move it behind 102, though it was the last font drawn before 102 was made.
      draw(100);
      draw(102);
      draw(100);
      const behind = drawer.keptFonts;
      // Drawing the last font again changes nothing.
      draw(100);
      return [behind, drawer.keptFonts];
    });
    expect(orders).toStrictEqual([
      [fillerKey(1), fillerKey(2), fillerKey(0)],
      [fillerKey(1), fillerKey(2), fillerKey(0)],
    ]);
  });

  it('charges an entry made while 1,024 are kept 1 for each entry of its Differences array, and one made beside fewer nothing', () => {
    const { source } = documentOf(1024, [DIFFERENCES]);
    const fonts = [...range(0, 1024).map(index => 100 + index), 30];
    // The font is drawn after 1,023 fillers, beside which its entry is the 1,024th, and after 1,024, which it is made in place of one of; then again once 1,024 fillers drawn after it have dropped its entry.
    const charged = (fillers: number): number =>
      drawing(source, fonts, undefined, draw => {
        for (const index of range(0, fillers)) {
          draw(100 + index);
        }
        return chargeOf(() => draw(30));
      });
    const remade = drawing(source, fonts, undefined, (draw, drawer) => {
      draw(30);
      for (const index of range(0, 1024)) {
        draw(100 + index);
      }
      const dropped = !drawer.keptFonts.includes('30.0');
      return [dropped, chargeOf(() => draw(30))];
    });
    expect([charged(1023), charged(1024), remade]).toStrictEqual([0, 4, [true, 4]]);
  });

  // Each Differences array holds 7 entries, of which codes past 255 and a code given again select nothing: a direct array in a direct Encoding dictionary (font 31), one in the indirect Encoding dictionary 32 (font 33), and the indirect array 34 in a direct Encoding dictionary (font 35).
  it('charges an entry made in place of another 1 for each entry of its Differences array as the font writes it, whether the array or its dictionary is direct or indirect', () => {
    const array = '[300/a/b 65/C 65/D]';
    const objects = [
      encodedFont(31, `<</Differences${array}>>`),
      { number: 32, body: `<</Differences${array}>>` },
      encodedFont(33, '32 0 R'),
      { number: 34, body: array },
      encodedFont(35, '<</Differences 34 0 R>>'),
    ];
    const { source } = documentOf(1024, objects);
    const charged = (number: number): number =>
      drawing(source, [...range(0, 1024).map(index => 100 + index), number], undefined, draw => {
        for (const index of range(0, 1024)) {
          draw(100 + index);
        }
        return chargeOf(() => draw(number));
      });
    expect([charged(31), charged(33), charged(35)]).toStrictEqual([7, 7, 7]);
  });

  it('draws a font from the program fontProvider gave once its entry is made again, without asking the provider or counting the program again', () => {
    const { source } = documentOf(1024, [PROVIDED, PROVIDED_DESCRIPTOR]);
    const asked: Array<string | undefined> = [];
    const given = Uint8Array.from(data);
    const provider: FontProvider = font => {
      asked.push(font.name);
      return font.name === 'Provided' ? given : undefined;
    };
    const result = drawing(source, [20, ...range(0, 1024).map(index => 100 + index)], provider, (draw, drawer) => {
      const first = draw(20);
      for (const index of range(0, 1024)) {
        draw(100 + index);
      }
      const dropped = !drawer.keptFonts.includes('20.0');
      const bytes = drawer.programBytes;
      const charge = chargeOf(() => draw(20));
      return { first, dropped, bytes, again: draw(20), charge, after: drawer.programBytes };
    });
    expect(result).toStrictEqual({ first: 'outline', dropped: true, bytes: WITH_LOOKUPS, again: 'outline', charge: 0, after: WITH_LOOKUPS });
    expect(asked.filter(name => name === 'Provided')).toStrictEqual(['Provided']);
  });
});

describe('what fontProvider gave', () => {
  // Descriptor 23 differs from the font's descriptor 21 in its Flags, which the request carries.
  it('takes the answer given for a font identity for each copy made of its model, though an edit changed what the request would carry', () => {
    const document = loadDocument(
      buildPdf([
        {
          xref: 'classic',
          objects: [
            { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
            { number: 2, body: '<</Type/Pages/Kids[]/Count 0>>' },
            PROVIDED,
            PROVIDED_DESCRIPTOR,
            { number: 23, body: '<</Type/FontDescriptor/FontName/Provided/Flags 4/Ascent 800/Descent -200>>' },
          ],
          trailer: '/Root 1 0 R',
        },
      ]).bytes,
    );
    const source = internalsOf(document);
    if (source === undefined) {
      throw new Error('the document has no internals');
    }
    const asked: Array<string | undefined> = [];
    const result = inOperation(() => {
      const model = new FontCache(source, undefined, 'least-recently-used').font(pdfReference(20, 0), '20.0');
      const split = model.glyphs(latin1Bytes('A'), Number.POSITIVE_INFINITY, { checks: 0 });
      const [glyph] = split.kind === 'glyphs' ? split.glyphs : [];
      if (glyph === undefined) {
        throw new Error('A does not split');
      }
      const drawer = new TextDrawer(
        source,
        font => {
          asked.push(font.name);
          return undefined;
        },
        () => undefined,
      );
      const draw = (): GlyphShape['kind'] => drawer.shape({ font: drawFont(model), glyph, matrix: [1, 0, 0, 1, 0, 0], positionKnown: true }).kind;
      const first = draw();
      document.set(pdfReference(21, 0), document.get(pdfReference(23, 0)));
      drawer.refresh();
      return [first, draw()];
    });
    expect([result, asked]).toStrictEqual([['box', 'box'], ['Provided']]);
  });

  it('charges the first request of each font key 256 bytes plus two for each code unit of its serialized fields before asking, also when fonts share one Ordering', () => {
    // Serialized, the request of A is ["A","Type0","not-embedded","4","O…"], 35 code units beside the Os, and that of Bb 36: 256 + 2 × (35 + 1) = 328 and 256 + 2 × (36 + 1) = 330 for one O, and 2,000 more each for 1,001.
    expect([requestsAndCharges(1), requestsAndCharges(1001)]).toStrictEqual([
      [
        [orderingRequest('A', 1), 328],
        [orderingRequest('Bb', 1), 330],
      ],
      [
        [orderingRequest('A', 1001), 2328],
        [orderingRequest('Bb', 1001), 2330],
      ],
    ]);
  });

  it('keeps the bytes of a program it draws from, and of a program it cannot draw only the note, which a font entry made again takes', () => {
    const { source } = documentOf(1024, [PROVIDED, PROVIDED_DESCRIPTOR]);
    const notes: Array<string> = [];
    // The bytes the answers hold after the first entry, the shape of A then and once the 1,024 fillers made the entry again, and the details of the warnings.
    const kept = (given: Uint8Array) =>
      inOperation(() => {
        const fonts = new FontCache(source, undefined, 'least-recently-used');
        const shown = (number: number) => {
          const font = fonts.font(pdfReference(number, 0), `${String(number)}.0`);
          const split = font.glyphs(latin1Bytes('A'), Number.POSITIVE_INFINITY, { checks: 0 });
          const [glyph] = split.kind === 'glyphs' ? split.glyphs : [];
          if (glyph === undefined) {
            throw new Error(`A does not split in font ${String(number)}`);
          }
          return { font: drawFont(font), glyph, matrix: [1, 0, 0, 1, 0, 0] as const, positionKnown: true };
        };
        notes.length = 0;
        const drawer = new TextDrawer(
          source,
          () => given,
          (_kind, subject, detail) => {
            if (subject === '20.0') {
              notes.push(detail);
            }
          },
        );
        const first = drawer.shape(shown(20)).kind;
        const bytes = drawer.providedBytes;
        for (const index of range(0, 1024)) {
          drawer.shape(shown(100 + index));
        }
        const again = drawer.keptFonts.includes('20.0') ? 'kept' : drawer.shape(shown(20)).kind;
        return { bytes, first, again, notes: [...notes] };
      });
    const refused = latin1Bytes('not a font program');
    expect([kept(Uint8Array.from(data)), kept(refused)]).toStrictEqual([
      { bytes: data.length, first: 'outline', again: 'outline', notes: [] },
      {
        bytes: 0,
        first: 'box',
        again: 'box',
        notes: [expect.stringContaining('fontProvider gave cannot be drawn'), expect.stringContaining('fontProvider gave cannot be drawn')],
      },
    ]);
  });

  it('counts the bytes of every program it draws from for a font key, the first answer and one asked for after an edit changed the request', () => {
    // Descriptor 23 differs from the font's descriptor 21 only in its Flags, 34 against 32, which the request carries.
    const { document, source } = documentOf(0, [
      PROVIDED,
      PROVIDED_DESCRIPTOR,
      { number: 23, body: '<</Type/FontDescriptor/FontName/Provided/Flags 34/Ascent 800/Descent -200>>' },
    ]);
    const asked: Array<number | undefined> = [];
    const result = inOperation(() => {
      // A copy of the program for each request, so that the two answers hold different buffers.
      const drawer = new TextDrawer(
        source,
        font => {
          asked.push(font.flags);
          return Uint8Array.from(data);
        },
        () => undefined,
      );
      // A of font 20 through a model read now, whose identity is its own.
      const draw = (): GlyphShape['kind'] => {
        const model = new FontCache(source, undefined, 'least-recently-used').font(pdfReference(20, 0), '20.0');
        const split = model.glyphs(latin1Bytes('A'), Number.POSITIVE_INFINITY, { checks: 0 });
        const [glyph] = split.kind === 'glyphs' ? split.glyphs : [];
        if (glyph === undefined) {
          throw new Error('A does not split');
        }
        return drawer.shape({ font: drawFont(model), glyph, matrix: [1, 0, 0, 1, 0, 0], positionKnown: true }).kind;
      };
      const first = draw();
      const afterFirst = drawer.providedBytes;
      document.set(pdfReference(21, 0), document.get(pdfReference(23, 0)));
      drawer.refresh();
      return { shapes: [first, draw()], bytes: [afterFirst, drawer.providedBytes] };
    });
    // The program is 808 bytes, so the two answers hold 1,616.
    expect([result, asked, data.length]).toStrictEqual([{ shapes: ['outline', 'outline'], bytes: [808, 1616] }, [32, 34], 808]);
  });
});

describe('the font programs a TextDrawer keeps across a change of object revision', () => {
  it('drops the programs read from the document and keeps those fontProvider gave', () => {
    const { document, source } = documentOf(0, [...EMBEDDED, PROVIDED, PROVIDED_DESCRIPTOR]);
    const given = Uint8Array.from(data);
    const sizes = drawing(
      source,
      [10, 20],
      () => given,
      (draw, drawer) => {
        expect([draw(10), draw(20)]).toStrictEqual(['outline', 'outline']);
        const both = drawer.programBytes;
        // Setting the provided font's descriptor to itself changes the object revision and nothing the fonts read.
        document.set(pdfReference(21, 0), document.get(pdfReference(21, 0)));
        drawer.refresh();
        return [both, drawer.programBytes];
      },
    );
    // Each program counts its 1,024 bytes, its data and its lookups; the provider's Uint8Array has a buffer of its own, counted as the data.
    expect(sizes).toStrictEqual([2 * WITH_LOOKUPS, WITH_LOOKUPS]);
  });
});

describe('the bounds keptStateScaleBytes scales', () => {
  it('keeps the entries of the scaled count of fonts, and drops the one used least recently for one more', () => {
    // At keptStateScaleBytes 4,194,304, 2^25 / 8, the entries of 128 fonts are kept (1,024 / 8).
    const { source } = documentOf(129, []);
    const kept = drawing(
      source,
      range(0, 129).map(index => 100 + index),
      undefined,
      (draw, drawer) => {
        for (const index of range(0, 128)) {
          draw(100 + index);
        }
        const full = drawer.keptFonts;
        draw(100);
        draw(100 + 128);
        return [full, drawer.keptFonts];
      },
      { keptStateScaleBytes: 4_194_304 },
    );
    expect(kept).toStrictEqual([range(0, 128).map(fillerKey), [...range(2, 128), 0, 128].map(fillerKey)]);
  });

  // A TrueType program whose glyphs for A and B are boxes, each outline a move, three lines and a close over 4 points: counted in the outline cache at 96 bytes, 2 for each of the 3 characters of its key, 0#1 or 0#2, 512 and its arrays, 5 verbs and 4 points of 16 bytes, 683 in all, beside the font, which counts 128 and 2 for each of the 4 characters of its key, 10.0.
  const twoBoxes = syntheticTrueType({
    name: 'Boxes',
    glyphs: [{ advance: 500 }, { advance: 500, box: [0, 0, 500, 700] }, { advance: 500, box: [0, 0, 400, 600] }],
    characters: [
      [0x41, 1],
      [0x42, 2],
    ],
  });
  const boxes: ReadonlyArray<TestObject> = [
    {
      number: 10,
      body: '<</Type/Font/Subtype/TrueType/BaseFont/Boxes/Encoding/WinAnsiEncoding/FirstChar 65/LastChar 66/Widths[500 500]/FontDescriptor 11 0 R>>',
    },
    { number: 11, body: '<</Type/FontDescriptor/FontName/Boxes/Flags 32/Ascent 800/Descent -200/FontFile2 12 0 R>>' },
    { number: 12, body: streamBody('', latin1Text(twoBoxes)) },
  ];

  it('keeps outlines that count the scaled bound of the outline cache, and reads again, charged again, one evicted for an outline a byte past it', () => {
    // The outline cache holds keptStateScaleBytes / 8 bytes: 1,502, the font and the two outlines, at keptStateScaleBytes 12,016, and 1,501 at 12,008. A, B and A again: reading a box outline charges 137 bytes, recorded from the implementation, as B's first draw shows, and the third draw charges it again only where B evicted A.
    const { source } = documentOf(0, boxes);
    const drawn = (keptStateScaleBytes: number): Array<number> =>
      drawing(
        source,
        [10],
        undefined,
        draw => {
          draw(10, 'A');
          return [chargeOf(() => draw(10, 'B')), chargeOf(() => draw(10, 'A'))];
        },
        { keptStateScaleBytes, characters: ['A', 'B'] },
      );
    expect([drawn(12_016), drawn(12_008)]).toStrictEqual([
      [137, 0],
      [137, 137],
    ]);
  });

  // The charges of drawing B and then A, after A is drawn, the catalog set to itself to change the object revision, and A drawn again, at `keptStateScaleBytes`.
  const drawnAfterEdit = (keptStateScaleBytes: number): Array<number> => {
    const { document, source } = documentOf(0, boxes);
    return drawing(
      source,
      [10],
      undefined,
      (draw, drawer) => {
        draw(10, 'A');
        document.set(pdfReference(1, 0), document.get(pdfReference(1, 0)));
        drawer.refresh();
        draw(10, 'A');
        return [chargeOf(() => draw(10, 'B')), chargeOf(() => draw(10, 'A'))];
      },
      { keptStateScaleBytes, characters: ['A', 'B'] },
    );
  };

  it('holds the outline cache made again after a change of object revision to the scaled bound', () => {
    // As before the change, B evicts A at 12,008 and not at 12,016.
    expect([drawnAfterEdit(12_016), drawnAfterEdit(12_008)]).toStrictEqual([
      [137, 0],
      [137, 137],
    ]);
  });
});

describe('the instances of a font a TextDrawer keeps entries and outlines for', () => {
  it('keeps them under the font key for the first identity, also after an edit of an object the font did not read, and under the key and identity serial for a later identity, apart from the first', () => {
    const { source } = documentOf(0, [...EMBEDDED, { number: 40, body: '1' }]);
    const result = inOperation(() => {
      const fonts = new FontCache(source, undefined, 'least-recently-used');
      const drawer = new TextDrawer(source, undefined, () => undefined);
      const glyphOf = (font: FontModel): GlyphShape => {
        const split = font.glyphs(latin1Bytes('A'), 1, { checks: 0 });
        const [glyph] = split.kind === 'glyphs' ? split.glyphs : [];
        if (glyph === undefined) {
          throw new Error('A does not split');
        }
        return drawer.shape({ font: drawFont(font), glyph, matrix: [1, 0, 0, 1, 0, 0], positionKnown: true });
      };
      // The bytes an outline cache of its own counts once it holds the outline of A in `font`, which count 2 for each character of its key.
      const outlineBytes = (font: FontModel): number => {
        const split = font.glyphs(latin1Bytes('A'), 1, { checks: 0 });
        const cache = new GlyphOutlineCache();
        if (split.kind === 'glyphs' && split.glyphs[0] !== undefined) {
          fontOutlines(source, outlineFont(font), cache).outline(split.glyphs[0]);
        }
        return cache.size;
      };
      const first = fonts.font(pdfReference(10, 0), '10.0');
      glyphOf(first);
      const afterFirst = drawer.keptFonts;
      source.objects.set(pdfReference(40, 0), { kind: 'integer', value: 2 });
      drawer.refresh();
      const unrelated = fonts.font(pdfReference(10, 0), '10.0');
      glyphOf(unrelated);
      const afterUnrelated = drawer.keptFonts;
      source.objects.set(pdfReference(10, 0), source.objects.get(pdfReference(10, 0)));
      drawer.refresh();
      glyphOf(first);
      const edited = fonts.font(pdfReference(10, 0), '10.0');
      const shape = glyphOf(edited);
      return [afterFirst, unrelated === first, afterUnrelated, drawer.keptFonts, shape.kind, outlineBytes(edited) - outlineBytes(first)];
    });
    expect(result).toStrictEqual([['10.0'], true, ['10.0'], ['10.0', '10.0@1'], 'outline', 2 * '@1'.length]);
  });
});

describe('the outlines a TextDrawer keeps of a font whose key is long', () => {
  // A TrueType program whose glyphs 1 to 20, for A to T, are boxes, each outline counted at 581 bytes beside its key: 512 and its arrays, 5 verbs and 4 points of 16 bytes.
  const LETTERS = Array.from({ length: 20 }, (_, index) => String.fromCodePoint(0x41 + index));
  const letterBoxes = syntheticTrueType({
    name: 'Letters',
    glyphs: [{ advance: 500 }, ...LETTERS.map(() => ({ advance: 500, box: [0, 0, 500, 700] as const }))],
    characters: LETTERS.map((_, index) => [0x41 + index, index + 1] as const),
  });
  const letters: ReadonlyArray<TestObject> = [
    {
      number: 10,
      body: `<</Type/Font/Subtype/TrueType/BaseFont/Letters/Encoding/WinAnsiEncoding/FirstChar 65/LastChar 84/Widths[${LETTERS.map(() => '500').join(' ')}]/FontDescriptor 11 0 R>>`,
    },
    { number: 11, body: '<</Type/FontDescriptor/FontName/Letters/Flags 32/Ascent 800/Descent -200/FontFile2 12 0 R>>' },
    { number: 12, body: streamBody('', latin1Text(letterBoxes)) },
  ];
  // The key of a font written directly in the resources of object 3 under a resource name of 60,000 bytes, which the key holds in hexadecimal: 120,011 characters.
  const LONG_KEY = `direct:3.0:${'41'.repeat(60_000)}`;

  // The charge of drawing A again after A to T are drawn, at `keptStateScaleBytes`, in the font read under `key`.
  const redrawn = (keptStateScaleBytes: number, key: string): number => {
    const { source } = documentOf(0, letters);
    return drawing(
      source,
      [10],
      undefined,
      draw => {
        for (const character of LETTERS) {
          draw(10, character);
        }
        return chargeOf(() => draw(10, 'A'));
      },
      { keptStateScaleBytes, characters: LETTERS, keyOf: () => key },
    );
  };

  it('counts the key once for the font, so that the outline cache at the default keptStateScaleBytes keeps the outlines of 20 glyphs as under a short key', () => {
    expect([redrawn(33_554_432, LONG_KEY), redrawn(33_554_432, '10.0')]).toStrictEqual([0, 0]);
  });

  it('keeps the 20 outlines in an outline cache that counts exactly the font and their entries, and drops the first in one a byte smaller', () => {
    // The cache holds keptStateScaleBytes / 8 bytes. The font counts 128 and 2 for each character of its key, 240,150; the entries of glyphs 1 to 9 count 96, 2 for each of the 3 characters of their keys and 581, and those of 10 to 20 2 more, 13,682 in all: 253,832 bytes, at keptStateScaleBytes 2,030,656. Drawing A again charges 137 where T evicted it.
    expect([redrawn(2_030_656, LONG_KEY), redrawn(2_030_648, LONG_KEY)]).toStrictEqual([0, 137]);
  });
});
