import type { DocumentInternals } from '../../document/documentInternals.ts';
import type { LoadedDocument } from '../../document/loadDocument.ts';
import type { FontModel } from '../../font/fontModel.ts';
import type { TestObject } from '../../testing/pdfBuilder.ts';
import type { FontProvider, GlyphShape } from './drawText.ts';

import { describe, expect, it } from 'vitest';

import { internalsOf } from '../../document/documentInternals.ts';
import { loadDocument } from '../../document/loadDocument.ts';
import { currentMeter } from '../../document/operation.ts';
import { FontCache } from '../../font/loadFont.ts';
import { pdfReference } from '../../object/pdfObject.ts';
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

// Draws A in fonts read from one document through one TextDrawer, which a test drives through `draw`, each font named by its object number; the fonts are read before the first draw.
const drawing = <T>(
  source: DocumentInternals,
  numbers: ReadonlyArray<number>,
  provider: FontProvider | undefined,
  run: (draw: (number: number) => GlyphShape['kind'], drawer: TextDrawer) => T,
): T =>
  inOperation(() => {
    const fonts = new FontCache(source, undefined, 'least-recently-used');
    const glyphs = new Map(
      numbers.map(number => {
        const font: FontModel = fonts.font(pdfReference(number, 0), `${String(number)}.0`);
        const split = font.glyphs(latin1Bytes('A'), Number.POSITIVE_INFINITY, { checks: 0 });
        const [glyph] = split.kind === 'glyphs' ? split.glyphs : [];
        if (glyph === undefined) {
          throw new Error(`A does not split in font ${String(number)}`);
        }
        return [number, { font, glyph }] as const;
      }),
    );
    const drawer = new TextDrawer(source, provider, () => undefined);
    const draw = (number: number): GlyphShape['kind'] => {
      const shown = glyphs.get(number);
      if (shown === undefined) {
        throw new Error(`font ${String(number)} was not read`);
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
