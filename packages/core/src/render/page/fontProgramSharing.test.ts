import type { LoadedDocument } from '../../document/loadDocument.ts';
import type { TestObject } from '../../testing/pdfBuilder.ts';
import type { RenderPageOptions } from '../renderPage.ts';

import { describe, expect, it } from 'vitest';

import { createBudget } from '../../document/budget.ts';
import { loadDocument } from '../../document/loadDocument.ts';
import { latin1Text, streamBody } from '../../testing/pdfBuilder.ts';
import { syntheticTrueType } from '../../testing/syntheticTrueType.ts';
import { textPdfBytes } from '../../testing/textPdf.ts';
import { renderPage } from '../renderPage.ts';

const PPI_72 = { kind: 'resolution', pixelsPerInch: 72 } as const;

// A TrueType program whose glyph for A is a tall box and for B a short one, padded with a table of `padding` zeros no reader looks at.
const program = (padding: number): Uint8Array =>
  syntheticTrueType({
    name: 'Shared',
    glyphs: [{ advance: 500 }, { advance: 500, box: [0, 0, 500, 700] }, { advance: 500, box: [0, 0, 500, 300] }],
    characters: [
      [0x41, 1],
      [0x42, 2],
    ],
    extraTables: padding === 0 ? [] : [['zzzz', Array.from({ length: padding }, () => 0)]],
  });

// `base` with a further table of `length` zeros, the table directory moved down by one record; findTable reads the directory in any order.
const withTable = (base: Uint8Array, length: number): Uint8Array => {
  const view = new DataView(base.buffer, base.byteOffset, base.byteLength);
  const count = view.getUint16(4);
  const result = new Uint8Array(base.length + 16 + length);
  const out = new DataView(result.buffer);
  result.set(base.subarray(0, 12));
  out.setUint16(4, count + 1);
  for (let index = 0; index < count; index++) {
    const record = 12 + 16 * index;
    result.set(base.subarray(record, record + 16), record);
    out.setUint32(record + 8, view.getUint32(record + 8) + 16);
  }
  const added = 12 + 16 * count;
  result.set([0x7a, 0x7a, 0x7a, 0x7a], added);
  out.setUint32(added + 8, base.length + 16);
  out.setUint32(added + 12, length);
  result.set(base.subarray(added), added + 16);
  return result;
};

// A simple TrueType font, object `number`, whose descriptor `number + 1` with `flags` names the FontFile2 stream `stream`, with the Encoding `encoding`, none when it is empty; Flags 32 makes it nonsymbolic, so codes select glyphs by name through the (3, 1) subtable, and Flags 4 without an Encoding symbolic, so codes select glyphs through the (3, 0) subtable from 0xF000 (ISO 32000-1:2008, 9.6.6.4).
const trueTypeFont = (number: number, stream: number, encoding = '/WinAnsiEncoding', flags = 32): ReadonlyArray<TestObject> => [
  {
    number,
    body: `<</Type/Font/Subtype/TrueType/BaseFont/Shared${encoding === '' ? '' : `/Encoding${encoding}`}/FirstChar 65/LastChar 65/Widths[500]/FontDescriptor ${String(number + 1)} 0 R>>`,
  },
  { number: number + 1, body: `<</Type/FontDescriptor/FontName/Shared/Flags ${String(flags)}/Ascent 800/Descent -200/FontFile2 ${String(stream)} 0 R>>` },
];

const streamObject = (number: number, data: Uint8Array): TestObject => ({ number, body: streamBody('', latin1Text(data)) });

// A simple TrueType font, object `number`, with no program, for which fontProvider is asked.
const missingFont = (number: number): TestObject => ({
  number,
  body: `<</Type/Font/Subtype/TrueType/BaseFont/Missing${String(number)}/Encoding/WinAnsiEncoding/FirstChar 65/LastChar 65/Widths[500]>>`,
});

// A page showing A in each font of `fonts`, named /F0, /F1 and so on, 6 points apart.
const page = (fonts: ReadonlyArray<number>, objects: ReadonlyArray<TestObject>): LoadedDocument =>
  loadDocument(
    textPdfBytes({
      pages: [
        {
          content: `0 0 1 rg BT 1 1 Td ${fonts.map((_, index) => `/F${String(index)} 10 Tf (A) Tj 1 0 Td`).join(' ')} ET`,
          resources: `/Font<<${fonts.map((number, index) => `/F${String(index)} ${String(number)} 0 R`).join('')}>>`,
          entries: `/CropBox[0 0 ${String(6 * fonts.length + 2)} 10]`,
        },
      ],
      objects,
    }),
  );

// The processed bytes renderPage charges for the page of `document`.
const spent = (document: LoadedDocument, options: RenderPageOptions = {}): number => {
  const budget = createBudget([document]);
  budget.run(() => renderPage(document, 0, { size: PPI_72, ...options }));
  return budget.processedBytes.spent;
};

describe('a font program shared by several font dictionaries', () => {
  it('is read once in a call, however many fonts name its stream', () => {
    const short = program(0);
    const long = program(1000);
    // `count` fonts naming one stream: the difference in charge between the long and the short program is what the long one's extra bytes add to one read.
    const added = (count: number): number => {
      const fonts = Array.from({ length: count }, (_, index) => 100 + 2 * index);
      const objects = (data: Uint8Array): ReadonlyArray<TestObject> => [...fonts.flatMap(number => trueTypeFont(number, 90)), streamObject(90, data)];
      return spent(page(fonts, objects(long))) - spent(page(fonts, objects(short)));
    };
    const once = added(1);
    expect(once).toBeGreaterThanOrEqual(long.length - short.length);
    expect(added(3)).toBe(once);
  });

  it('selects the glyphs of each font through its own encoding and flags', () => {
    // The (3, 1) subtable maps A to the tall box and the (3, 0) subtable 0xF041 to the short one: the page draws a tall box for F0, nonsymbolic, and a short one for F1, symbolic, whether or not the fonts share a stream.
    const data = syntheticTrueType({
      name: 'Shared',
      glyphs: [{ advance: 500 }, { advance: 500, box: [0, 0, 500, 700] }, { advance: 500, box: [0, 0, 500, 300] }],
      characters: [],
      cmapSubtables: [
        { platform: 3, encoding: 1, format: 4, mappings: [[0x41, 1]] },
        { platform: 3, encoding: 0, format: 4, mappings: [[0xf0_41, 2]] },
      ],
    });
    const shared = page([100, 102], [...trueTypeFont(100, 90), ...trueTypeFont(102, 90, '', 4), streamObject(90, data)]);
    const separate = page([100, 102], [...trueTypeFont(100, 90), ...trueTypeFont(102, 91, '', 4), streamObject(90, data), streamObject(91, data)]);
    const alike = page([100, 102], [...trueTypeFont(100, 90), ...trueTypeFont(102, 90), streamObject(90, data)]);
    const drawn = renderPage(shared, 0, { size: PPI_72 });
    expect(drawn.warnings).toStrictEqual([]);
    expect([...drawn.rgba]).toStrictEqual([...renderPage(separate, 0, { size: PPI_72 }).rgba]);
    expect([...drawn.rgba]).not.toStrictEqual([...renderPage(alike, 0, { size: PPI_72 }).rgba]);
  });

  it('is read again once after the object revision changes during the call', () => {
    const short = program(0);
    const long = program(1000);
    // F0 and F1 name the stream before the missing font, whose provider sets an object to itself when `edits` is set, and F3 after it.
    const added = (edits: boolean): number => {
      const charge = (data: Uint8Array): number => {
        const document = page(
          [100, 102, 80, 104],
          [...trueTypeFont(100, 90), ...trueTypeFont(102, 90), missingFont(80), ...trueTypeFont(104, 90), streamObject(90, data)],
        );
        let calls = 0;
        const total = spent(document, {
          fontProvider: () => {
            calls++;
            if (edits) {
              const font = { kind: 'reference', objectNumber: 80, generation: 0 } as const;
              document.set(font, document.get(font));
            }
            return undefined;
          },
        });
        expect(calls).toBe(1);
        return total;
      };
      return charge(long) - charge(short);
    };
    // Without the change the stream is read once; with it, its data is read again, the document having kept the object itself.
    const once = added(false);
    expect(once).toBeGreaterThanOrEqual(long.length - short.length);
    expect(added(true)).toBe(once + long.length - short.length);
  });
});

describe('programs fontProvider gives', () => {
  // A program of 21,000,000 bytes, counted with its objects 21,001,024 bytes and its cmap lookups, 3 segments of 72 bytes, 21,001,240: one fits the default 25,165,824 bytes held for font programs, two do not.
  const large = withTable(program(0), 21_000_000 - program(0).length - 16);

  it('counts one Uint8Array given for several fonts once', () => {
    let calls = 0;
    const drawn = renderPage(page([80, 82], [missingFont(80), missingFont(82)]), 0, {
      size: PPI_72,
      fontProvider: () => {
        calls++;
        return large;
      },
    });
    expect(calls).toBe(2);
    expect(drawn.warnings).toStrictEqual([]);
  });

  it('charges the length of one Uint8Array given for several fonts once, and that of a copy or of a program it cannot keep for each font', () => {
    const fonts = [80, 82, 84];
    const document = page(fonts, fonts.map(missingFont));
    // The first call parses the objects the document then keeps.
    spent(document);
    // What a program 1,000 bytes longer adds to the charge of the page.
    const added = (programOf: (padding: number) => Uint8Array, given: (data: Uint8Array) => Uint8Array = data => data): number => {
      const charge = (padding: number): number => {
        const data = programOf(padding);
        return spent(document, { fontProvider: () => given(data) });
      };
      return charge(1016) - charge(16);
    };
    expect([added(program), added(program, data => data.slice()), added(padding => new Uint8Array(padding))]).toStrictEqual([1000, 3000, 3000]);
  });

  it('does not keep a program that does not fit beside those kept, drawing its font as boxes, and does not ask for it again after the object revision changes', () => {
    const document = page([80, 82, 84, 82], [missingFont(80), missingFont(82), missingFont(84)]);
    const asked: Array<string | undefined> = [];
    const drawn = renderPage(document, 0, {
      size: PPI_72,
      fontProvider: font => {
        asked.push(font.name);
        if (font.name === 'Missing84') {
          const object = { kind: 'reference', objectNumber: 84, generation: 0 } as const;
          document.set(object, document.get(object));
          return undefined;
        }
        return large.slice();
      },
    });
    // Missing82 is shown again after the revision change, so its font is read again, without asking the provider.
    expect(asked).toStrictEqual(['Missing80', 'Missing82', 'Missing84']);
    const notKept: unknown = expect.stringMatching(
      /^Missing82: not-embedded: .*; the program fontProvider gave is not kept: the program fontProvider gave counts 21001024 bytes, which does not fit the 25165824 bytes held for font programs beside the 21001240 bytes/u,
    );
    const noProgram: unknown = expect.stringMatching(/^Missing84: not-embedded: .*; fontProvider gave no program$/u);
    expect(drawn.warnings).toStrictEqual([
      { kind: 'font-not-drawn', detail: notKept },
      { kind: 'font-not-drawn', detail: noProgram },
    ]);
  });
});
