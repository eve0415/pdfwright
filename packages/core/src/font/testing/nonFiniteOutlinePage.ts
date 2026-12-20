import type { TestObject } from '../../testing/pdfBuilder.ts';
import type { SyntheticCffOptions } from '../../testing/syntheticCff.ts';

import { latin1Text, streamBody } from '../../testing/pdfBuilder.ts';
import { charstringPowerOfTwo, dictNumber, syntheticCffTable } from '../../testing/syntheticCff.ts';
import { textPdfBytes } from '../../testing/textPdf.ts';

const numbers = (...values: ReadonlyArray<number>): Array<number> => values.flatMap(dictNumber);

// 2^1023, pushed as a product of integers (Adobe Technical Note #5177, 4.5), and a square of 100 units drawn with rmoveto (21), rlineto (5) and endchar (14).
const HALF = charstringPowerOfTwo(1023);
const SQUARE = [...numbers(0, 0), 21, ...numbers(100, 0), 5, ...numbers(0, 100), 5, ...numbers(-100, 0), 5, 14];

// A name-keyed CFF program whose glyphs after .notdef are A, B and C (SIDs 34 to 36) as far as `glyphs` gives them.
const program = (glyphs: ReadonlyArray<ReadonlyArray<number>>, options: Partial<SyntheticCffOptions> = {}): Uint8Array =>
  syntheticCffTable({
    name: 'Overflow',
    characters: [],
    glyphs: [{ advance: 0 }, ...glyphs.map((data, index) => ({ advance: 500, sid: 34 + index, data }))],
    ...options,
  }).bytes;

// The programs of fonts F1, F2 and F3, in each of which glyph A has a point no double holds: in F1 two lines of 2^1023 add up to it in the charstring, in F2 a Top DICT FontMatrix of 10^305 maps the square there, and in F3 the seac form of endchar places accent C, drawn from x = 2^1023, 2^1023 further right over base B (Adobe Technical Note #5177, Appendix C).
const PROGRAMS = [
  program([[...numbers(0, 0), 21, ...HALF, ...numbers(0), 5, ...HALF, ...numbers(0), 5, ...numbers(0, 100), 5, 14]]),
  program([SQUARE], { topFontMatrix: false, extraDict: { top: [...numbers(1e305, 1e305, -1e305, 1e305, 0, 0), 12, 7] } }),
  program([[...HALF, ...numbers(0, 66, 67), 14], SQUARE, [...HALF, ...numbers(0), 21, ...numbers(0, 100), 5, 14]]),
];

// Font F(n) is object 10n, its descriptor 10n + 1 and its FontFile3 program, Subtype Type1C, 10n + 2.
const fontObjects = (bytes: Uint8Array, index: number): Array<TestObject> => {
  const base = 10 * (index + 1);
  return [
    {
      number: base,
      body: `<</Type/Font/Subtype/Type1/BaseFont/Overflow/Encoding/WinAnsiEncoding/FirstChar 65/LastChar 65/Widths[500]/FontDescriptor ${String(base + 1)} 0 R>>`,
    },
    { number: base + 1, body: `<</Type/FontDescriptor/FontName/Overflow/Flags 32/Ascent 800/Descent -200/FontFile3 ${String(base + 2)} 0 R>>` },
    { number: base + 2, body: streamBody('/Subtype/Type1C', latin1Text(bytes)) },
  ];
};

/** A page of 40 by 30 points that fills A in fonts F1, F2 and F3 shows each A again in render mode 7 and fills the page under that clip, where glyph A has an outline point no double holds in each font, for a different reason. */
export const nonFiniteOutlinePage = (): Uint8Array<ArrayBuffer> =>
  Uint8Array.from(
    textPdfBytes({
      pages: [
        {
          content:
            '0 0 1 rg BT /F1 10 Tf 2 6 Td (A) Tj /F2 10 Tf (A) Tj /F3 10 Tf (A) Tj 7 Tr 2 10 Td /F1 10 Tf (A) Tj /F2 10 Tf (A) Tj /F3 10 Tf (A) Tj ET 0 0 40 30 re f',
          mediaBox: '0 0 40 30',
          resources: '/Font<</F1 10 0 R/F2 20 0 R/F3 30 0 R>>',
        },
      ],
      objects: PROGRAMS.flatMap(fontObjects),
    }),
  );
