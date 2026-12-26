import type { LoadedDocument } from '../document/loadDocument.ts';
import type { TestObject } from '../testing/pdfBuilder.ts';
import type { InterpretOptions } from './interpretOptions.ts';

import { describe, expect, it } from 'vitest';

import { internalsOf } from '../document/documentInternals.ts';
import { loadDocument } from '../document/loadDocument.ts';
import { ResourceLimitError } from '../error/resourceLimitError.ts';
import { MAX_FONT_CACHE_BYTES } from '../font/boundedFonts.ts';
import { FontCache } from '../font/fontCache.ts';
import { pdfArray, pdfInteger, pdfReference } from '../object/pdfObject.ts';
import { withOperation } from '../operation/operation.ts';
import { streamBody } from '../testing/pdfBuilder.ts';
import { textPdfBytes } from '../testing/textPdf.ts';

import { interpretPage } from './interpreter.ts';

// What a shown string's own arrays count while it is shown: 16 bytes a byte of the string, and, when its glyphs are kept for a paint, 49 a glyph and 256 for the arrays.
const arrays = (bytes: number, glyphs?: number): number => 16 * bytes + (glyphs === undefined ? 0 : 49 * glyphs + 256);

// The bytes held at each paint, or with `peak` the most held since the paint before it, and after the interpretation, with a draw handler, without which the line style a renderer alone needs is not read; `onPaint` runs after each paint is noted, with the document and the number of paints so far. With `uncountedFonts`, fonts are read through a cache made without a count, so that only the interpretation's own holders are counted.
const heldAtPaints = (
  page: { readonly content: string; readonly resources: string; readonly objects: ReadonlyArray<TestObject> },
  options: Pick<InterpretOptions, 'maxKeptGraphicsStates'> & { readonly uncountedFonts?: boolean } = {},
  onPaint?: (document: LoadedDocument, paints: number) => void,
  measure: 'current' | 'peak' = 'current',
): ReadonlyArray<number> => {
  const document = loadDocument(textPdfBytes({ pages: [{ content: page.content, resources: page.resources }], objects: page.objects }));
  const parts = internalsOf(document);
  if (parts === undefined) {
    throw new Error('the document has no internals');
  }
  let current = 0;
  let peak = 0;
  const seen: Array<number> = [];
  const { uncountedFonts = false, ...interpretOptions } = options;
  withOperation([document], parts, () =>
    interpretPage(parts, 0, {
      ...interpretOptions,
      ...(uncountedFonts ? { fonts: new FontCache(parts, undefined, 'least-recently-used') } : null),
      held: {
        reserve: bytes => {
          current += bytes;
          peak = Math.max(peak, current);
        },
        release: bytes => {
          current -= bytes;
        },
      },
      paint: () => {
        seen.push(measure === 'peak' ? peak : current);
        peak = current;
        onPaint?.(document, seen.length);
        return undefined;
      },
      draw: () => undefined,
    }),
  );
  return [...seen, current];
};

// A page drawing form F, object 110, whose content is `form`.
const page = (content: string, form: string) => ({
  content,
  resources: '/XObject<</F 110 0 R>>',
  objects: [{ number: 110, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 10 10]/Resources<<>>', form) }],
});

// ExtGStates G0, G1 and so on, objects 10, 11 and so on, each naming the lengths array, object 5, so that each keeps a copy of it.
const states = (count: number, lengths: string, content: string) => ({
  content,
  resources: `/ExtGState<<${Array.from({ length: count }, (_, index) => `/G${String(index)} ${String(10 + index)} 0 R`).join('')}>>`,
  objects: [{ number: 5, body: `[${lengths}]` }, ...Array.from({ length: count }, (_, index) => ({ number: 10 + index, body: '<</D[5 0 R 0]>>' }))],
});

// A page showing glyph a of Type 3 font T3, object 114, whose procedure, object 115, is `procedure`.
const glyph = (procedure: string) => ({
  content: 'BT /T3 10 Tf (a) Tj ET',
  resources: '/Font<</T3 114 0 R>>',
  objects: [
    {
      number: 114,
      body: '<</Type/Font/Subtype/Type3/FontBBox[0 0 1000 1000]/FontMatrix[0.001 0 0 0.001 0 0]/CharProcs<</a 115 0 R>>/Encoding<</Differences[97/a]>>/FirstChar 97/LastChar 97/Widths[1000]/Resources<<>>>>',
    },
    { number: 115, body: streamBody('', procedure) },
  ],
});

// The most bytes a font cache made with a count holds while a page is interpreted through it, what it holds once the page is interpreted, and once its maker gives them back.
const heldByFonts = (page: { readonly content: string; readonly resources: string; readonly objects: ReadonlyArray<TestObject> }): ReadonlyArray<number> => {
  const document = loadDocument(textPdfBytes({ pages: [{ content: page.content, resources: page.resources }], objects: page.objects }));
  const parts = internalsOf(document);
  if (parts === undefined) {
    throw new Error('the document has no internals');
  }
  let current = 0;
  let peak = 0;
  const fonts = new FontCache(parts, undefined, 'least-recently-used', 'all', {
    metrics: {
      reserve: bytes => {
        current += bytes;
        peak = Math.max(peak, current);
      },
      release: bytes => {
        current -= bytes;
      },
    },
  });
  withOperation([document], parts, () => interpretPage(parts, 0, { fonts, paint: () => undefined, draw: () => undefined }));
  const held = current;
  fonts.releaseHeld();
  return [peak, held, current];
};

// A page showing `string` in Type 0 font F, object 120, over the Identity-H CMap and CIDFont object 121, whose entries beside its type, names and CIDSystemInfo are `metrics`.
const composite = (content: string, metrics = '') => ({
  content,
  resources: '/Font<</F 120 0 R>>',
  objects: [
    { number: 120, body: '<</Type/Font/Subtype/Type0/BaseFont/Test/Encoding/Identity-H/DescendantFonts[121 0 R]>>' },
    { number: 121, body: `<</Type/Font/Subtype/CIDFontType2/BaseFont/Test/CIDSystemInfo<</Registry(Adobe)/Ordering(Identity)/Supplement 0>>${metrics}>>` },
  ],
});

// A string of 2-byte codes, written in hexadecimal.
const codes = (values: ReadonlyArray<number>): string => `<${values.map(value => value.toString(16).padStart(4, '0')).join('')}>`;
const upTo = (count: number): Array<number> => Array.from({ length: count }, (_, index) => index);

// Empty arrays that make a Type 3 font count 0.55 of what the font cache keeps, at the 296 bytes it counts for each, so that two such fonts are not kept together.
const BIG = Math.ceil((0.55 * MAX_FONT_CACHE_BYTES) / 296);

// Type 3 fonts A and B, objects 130 and 131, each showing code 65 by procedure 132 and padded with BIG empty arrays, so that selecting B drops A from the font cache while a saved graphics state still selects A.
const type3Pair = (content: string) => {
  const font = `<</Type/Font/Subtype/Type3/FontBBox[0 0 1000 1000]/FontMatrix[0.001 0 0 0.001 0 0]/CharProcs<</a 132 0 R>>/Encoding<</Differences[65/a]>>/FirstChar 65/LastChar 65/Widths[500]/Pad[${'[]'.repeat(BIG)}]>>`;
  return {
    content,
    resources: '/Font<</A 130 0 R/B 131 0 R>>',
    objects: [
      { number: 130, body: font },
      { number: 131, body: font },
      { number: 132, body: streamBody('', '500 0 d0 0 0 100 100 re f') },
    ],
  };
};

// The bytes held at each paint of a page showing the string of 2-byte codes `values` in font F after `before`, then `after`, with fonts read through a cache made without a count.
const shownCodes = (values: ReadonlyArray<number>, before = '', after = ''): ReadonlyArray<number> =>
  heldAtPaints(composite(`BT /F 1 Tf ${before}${codes(values)} Tj ET${after}`), { uncountedFonts: true });

// The bytes held at each paint of a page showing `string` in Helvetica, font F, object 120, with fonts read through a cache made without a count.
const shownHelvetica = (string: string): ReadonlyArray<number> =>
  heldAtPaints(
    {
      content: `BT /F 1 Tf (${string}) Tj ET`,
      resources: '/Font<</F 120 0 R>>',
      objects: [{ number: 120, body: '<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>' }],
    },
    { uncountedFonts: true },
  );

// The bytes held at each paint of a page showing `string` in Type 3 font A once B has dropped it from the font cache while a saved graphics state selects it, with fonts read through a cache made without a count.
const droppedType3 = (string: string): ReadonlyArray<number> =>
  heldAtPaints(type3Pair(`BT /A 1 Tf ET q BT /B 1 Tf ET Q BT 0 0 Td (${string}) Tj ET`), { uncountedFonts: true });

// What the font cache holds for a page showing one code in font F, whose CIDFont holds `metrics`.
const lookupsOf = (metrics: string): ReadonlyArray<number> => heldByFonts(composite('BT /F 1 Tf <0041> Tj ET', metrics));

// The bytes held at the paint of a page showing one code in font F, whose CIDFont holds `metrics`, through the font cache the interpretation makes for itself, and after the call.
const ownLookupsOf = (metrics: string): ReadonlyArray<number> => heldAtPaints(composite('BT /F 1 Tf <0041> Tj ET', metrics));

// What the font cache holds for a page selecting font F twice, whose CIDFont holds `metrics` and names descriptor 122, which does not parse, so that each Tf loads the font again after building its lookups, and the load fails.
const failingLookupsOf = (metrics: string): ReadonlyArray<number> =>
  heldByFonts({
    ...composite('BT /F 1 Tf <0041> Tj /F 1 Tf <0041> Tj ET', `${metrics}/FontDescriptor 122 0 R`),
    objects: [...composite('', `${metrics}/FontDescriptor 122 0 R`).objects, { number: 122, body: '<</Type/FontDescriptor' }],
  });

// The most bytes the interpretation holds while it shows the string of 2-byte codes `values` in font F under `maxGlyphs`, what it holds after the call, and the reason of the ResourceLimitError it throws, with fonts read through a cache made without a count.
const refusedCodes = (values: ReadonlyArray<number>, maxGlyphs: number): ReadonlyArray<unknown> => {
  const page = composite(`BT /F 1 Tf ${codes(values)} Tj ET`);
  const document = loadDocument(textPdfBytes({ pages: [{ content: page.content, resources: page.resources }], objects: page.objects }));
  const parts = internalsOf(document);
  if (parts === undefined) {
    throw new Error('the document has no internals');
  }
  let current = 0;
  let peak = 0;
  const held = {
    reserve: (bytes: number) => {
      current += bytes;
      peak = Math.max(peak, current);
    },
    release: (bytes: number) => {
      current -= bytes;
    },
  };
  try {
    withOperation([document], parts, () => interpretPage(parts, 0, { fonts: new FontCache(parts, undefined, 'least-recently-used'), maxGlyphs, held }));
    return [peak, current, undefined];
  } catch (error: unknown) {
    return [peak, current, error instanceof ResourceLimitError ? error.reason : error];
  }
};

describe('what the interpretation holds', () => {
  it('holds the operands before a Do while its form runs, beside the form operator’s own', () => {
    expect([heldAtPaints(page('[[] []] /F Do', '0 0 1 1 re 7 f')), heldAtPaints(page('[[] []] [[] [] []] /F Do', '0 0 1 1 re 7 8 f'))]).toStrictEqual([
      [1249, 0],
      [2433, 0],
    ]);
  });

  it('holds the operands before a glyph procedure’s first operator while it reads how the procedure describes the glyph, before the glyph is painted', () => {
    // The string of one code that shows the glyph stays held beside them while its procedure runs.
    expect([
      heldAtPaints(glyph('[[] []] 1000 0 d0 0 0 500 700 re f'), {}, undefined, 'peak'),
      heldAtPaints(glyph('[[] []] [[] [] []] 1000 0 d0 0 0 500 700 re f'), {}, undefined, 'peak'),
    ]).toStrictEqual([
      [1345 + arrays(1, 1), 1345 + arrays(1, 1), 0],
      [2433 + arrays(1, 1), 2433 + arrays(1, 1), 0],
    ]);
  });

  it('counts one copy of a shared dash array for each indirect ExtGState that selects it, until the interpretation ends', () => {
    // Each gs reads its ExtGState again, and selecting one again whose lengths agree copies nothing.
    expect([
      heldAtPaints(states(2, '1 2 3', '/G0 gs /G1 gs /G0 gs 0 0 m 1 1 l S'), { maxKeptGraphicsStates: 0 }),
      heldAtPaints(states(3, '1 2 3 4.5 5 6', '/G0 gs /G1 gs /G2 gs /G1 gs 0 0 m 1 1 l S'), { maxKeptGraphicsStates: 0 }),
    ]).toStrictEqual([
      [960, 0],
      [1728, 0],
    ]);
  });

  it('counts another copy when an ExtGState is selected again with a length that changed, and keeps the first counted', () => {
    // The edit after the first stroke changes the last length of object 5 and keeps its count, so the second selection of G0 copies the first two lengths and then the new one.
    const edited = heldAtPaints(states(1, '1 2 3', '/G0 gs 0 0 m 1 1 l S /G0 gs 0 0 m 1 1 l S'), { maxKeptGraphicsStates: 0 }, (document, paints) => {
      if (paints === 1) {
        document.set(pdfReference(5, 0), pdfArray([pdfInteger(1), pdfInteger(2), pdfInteger(4)]));
      }
    });
    expect(edited).toStrictEqual([480, 960, 0]);
  });

  it('holds the glyphs a composite font makes for one string past the codes it keeps until the string is done, each distinct code once', () => {
    // The operand of each string is held at its paint too, 16, 320 and a byte a byte, and its own arrays. The font keeps the glyphs of 16,384 codes; each further distinct code is 720 bytes, and the first 256 more for the string's map.
    expect([shownCodes(upTo(16_384)), shownCodes(upTo(16_385)), shownCodes([...upTo(16_386), 16_385])]).toStrictEqual([
      [16 + 320 + 32_768 + arrays(32_768, 16_384), 0],
      [16 + 320 + 32_770 + arrays(32_770, 16_385) + 256 + 720, 0],
      [16 + 320 + 32_774 + arrays(32_774, 16_387) + 256 + 2 * 720, 0],
    ]);
  });

  it('holds a shown string’s glyph slots, a byte of the string each, and its text matrices, a glyph each, until the string is done', () => {
    // The kept glyphs of Helvetica count in its font cache, so each string holds its operand, 16 + 320 and a byte a byte, its slots at 16 bytes a byte, and its text matrices and positions at 49 bytes a glyph and 256 for the two arrays.
    // In the Type 0 font each glyph takes two bytes of the string, so its slots count twice its glyphs and its text matrices once.
    expect([shownHelvetica('abc'), shownHelvetica('abcdefg'), shownCodes(upTo(3))]).toStrictEqual([
      [16 + 320 + 3 + 16 * 3 + 49 * 3 + 256, 0],
      [16 + 320 + 7 + 16 * 7 + 49 * 7 + 256, 0],
      [16 + 320 + 6 + 16 * 6 + 49 * 3 + 256, 0],
    ]);
  });

  it('holds the glyphs a composite font makes for one string that a text clip keeps until the interpretation ends', () => {
    // In mode 0 the glyphs are given back once the string is painted; in mode 7 the string paints nothing and its clip keeps them past the fill, while the string's own arrays are given back.
    expect([
      shownCodes(upTo(16_385), '0 Tr ', ' 0 0 1 1 re f'),
      shownCodes(upTo(16_385), '7 Tr ', ' 0 0 1 1 re f'),
      shownCodes(upTo(16_386), '7 Tr ', ' 0 0 1 1 re f'),
    ]).toStrictEqual([
      [16 + 320 + 32_770 + arrays(32_770, 16_385) + 256 + 720, 0, 0],
      [256 + 720, 0],
      [256 + 2 * 720, 0],
    ]);
  });

  it('holds the glyphs a Type 3 font the font cache dropped makes for one string until its glyph procedures are done, each distinct code once', () => {
    // The model the cache keeps counts its glyphs in the cache instead, so the string holds only its operand and its own arrays.
    const kept = heldAtPaints(type3Pair('BT /A 1 Tf 0 0 Td (A) Tj ET'), { uncountedFonts: true });
    // Each distinct code is 512 bytes, the first 256 more for the string's map. A glyph of code 65 makes its text paint and its procedure's fill, and one of code 66, which has no procedure, its text paint alone.
    const aba = 16 + 320 + 3 + arrays(3, 3) + 256 + 2 * 512;
    expect([kept, droppedType3('A'), droppedType3('ABA')]).toStrictEqual([
      [16 + 320 + 1 + arrays(1, 1), 16 + 320 + 1 + arrays(1, 1), 0],
      [16 + 320 + 1 + arrays(1, 1) + 256 + 512, 16 + 320 + 1 + arrays(1, 1) + 256 + 512, 0],
      [aba, aba, aba, aba, aba, 0],
    ]);
  });

  it('keeps the W and W2 lookups a composite font builds counted in its font cache until the cache gives them back, a range of CIDs as one entry', () => {
    // Each lookup is 1,024 bytes beside its entries, 144 for each entry of W and 192 for each of W2; a font without one of them builds an empty lookup.
    const counted = [1024 + 4 * 144 + 1024, 1024 + 7 * 144 + 1024, 1024 + 1024 + 2 * 192, 1024 + 1024 + 3 * 192];
    expect([
      lookupsOf('/W[1[500 600 700] 10 2000 800]'),
      lookupsOf('/W[1[500 600 700 800 900] 10 2000 800 3000 4000 900]'),
      lookupsOf('/W2[1[-1000 250 772] 10 20 -950 500 880]'),
      lookupsOf('/W2[1[-1000 250 772 -900 300 800] 10 20 -950 500 880]'),
    ]).toStrictEqual(counted.map(bytes => [bytes, bytes, 0]));
  });

  it('counts the W lookups of the font cache it makes for itself while the page is interpreted, and gives them back when it ends', () => {
    // The string's operand, 16, 320 and a byte a byte, and its own arrays, beside the lookups.
    expect([ownLookupsOf('/W[1[500]]'), ownLookupsOf('/W[1[500 600]]')]).toStrictEqual([
      [16 + 320 + 2 + arrays(2, 1) + 1024 + 144 + 1024, 0],
      [16 + 320 + 2 + arrays(2, 1) + 1024 + 2 * 144 + 1024, 0],
    ]);
  });

  it('gives back the W and W2 lookups of a load that fails, at each read of the font', () => {
    expect([failingLookupsOf('/W[1[500]]'), failingLookupsOf('/W[1[500 600]]')]).toStrictEqual([
      [1024 + 144 + 1024, 0, 0],
      [1024 + 2 * 144 + 1024, 0, 0],
    ]);
  });

  it('gives back the glyphs a split made for its string when the split throws', () => {
    // Under maxGlyphs of 16,385 the split makes the glyph of code 16,384 for the string, then refuses the next; under 16,386 the string is shown. With no handler its glyphs are not kept, so its own arrays are its slots alone.
    expect([refusedCodes(upTo(16_386), 16_385), refusedCodes(upTo(16_386), 16_386)]).toStrictEqual([
      [16 + 320 + 32_772 + arrays(32_772) + 256 + 720, 0, 'max-glyphs'],
      [16 + 320 + 32_772 + arrays(32_772) + 256 + 2 * 720, 0, undefined],
    ]);
  });
});

// What kept.clips holds at each paint of `content` and after the interpretation, with the page's `resources`, the document's `objects`, the copies a caller keeps and a bound on the clipping paths' bytes.
const clipsAtPaints = (
  content: string,
  resources?: string,
  objects: ReadonlyArray<TestObject> = [],
  { clipCopies, maxClipPathBytes }: { readonly clipCopies?: { readonly node: number; readonly point: number }; readonly maxClipPathBytes?: number } = {},
): ReadonlyArray<number> => {
  const document = loadDocument(textPdfBytes({ pages: [{ content, ...(resources === undefined ? null : { resources }) }], objects }));
  const parts = internalsOf(document);
  if (parts === undefined) {
    throw new Error('the document has no internals');
  }
  let current = 0;
  const seen: Array<number> = [];
  const count = {
    reserve: (bytes: number): void => {
      current += bytes;
    },
    release: (bytes: number): void => {
      current -= bytes;
    },
  };
  const uncounted = { reserve: (): void => undefined, release: (): void => undefined };
  withOperation([document], parts, () =>
    interpretPage(parts, 0, {
      ...(maxClipPathBytes === undefined ? null : { maxClipPathBytes }),
      kept: { clips: count, content: uncounted, fonts: uncounted, ...(clipCopies === undefined ? null : { clipCopies }) },
      paint: () => {
        seen.push(current);
        return undefined;
      },
      draw: () => undefined,
    }),
  );
  return [...seen, current];
};

describe('the clipping paths kept, through kept.clips', () => {
  it('takes a rectangle clip of 69 bytes, 5 verbs and 4 points, and gives back what each Q drops before the paint after it', () => {
    // ISO 32000-1:2008, 8.4.2 and 8.5.4: Q restores the clipping path the q saved. The n that ends each clip is itself a paint, made before its clip is kept.
    expect(clipsAtPaints('q 0 0 1 1 re W n 0 g 0 0 1 1 re f Q 0 0 1 1 re f')).toStrictEqual([0, 69, 0, 0]);
    expect(clipsAtPaints('q 0 0 1 1 re W n q 0 0 1 1 re W n 0 0 1 1 re f Q 0 0 1 1 re f Q 0 0 1 1 re f')).toStrictEqual([0, 69, 138, 69, 0, 0]);
  });

  it('takes the glyphs a clipping text mode adds, CLIP_GLYPH_HEAP_BYTES each, and their font once, before the text object ends', () => {
    // ISO 32000-1:2008, 9.3.6: the glyphs of a string shown in mode 7 are added to the clip that ET sets, so the paint of the string shown after them in mode 0 sees them held; the font's counted bytes are taken at the first glyph of the text object, and the clip ET makes of them is given back when the stream ends.
    const font = '/Font<</F 100 0 R>>';
    const objects = [{ number: 100, body: '<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>' }];
    // What the content interpreter counts for Helvetica's draw font, DrawFont `counted`.
    const fontBytes = 1171;
    expect([
      clipsAtPaints('BT /F 1 Tf 7 Tr (A) Tj 0 Tr (A) Tj ET', font, objects),
      clipsAtPaints('BT /F 1 Tf 7 Tr (AB) Tj 0 Tr (A) Tj ET', font, objects),
      clipsAtPaints('BT /F 1 Tf 7 Tr (AB) Tj (A) Tj 0 Tr (A) Tj ET', font, objects),
    ]).toStrictEqual([
      [164 + fontBytes, 0],
      [2 * 164 + fontBytes, 0],
      [3 * 164 + fontBytes, 0],
    ]);
  });
});

describe('the copies a caller keeps of the clipping paths, through kept.clips', () => {
  // 1,000 bytes a node and 10 a point, so that a node's share and a point's share cannot stand in for each other.
  const copies = { clipCopies: { node: 1000, point: 10 } };

  it('takes the figure of a node and of each of its points with the node, and gives them back when Q drops it', () => {
    // A rectangle is 5 verbs and 4 points, 69 bytes; a triangle closed by h is 4 verbs and 3 points, 52 bytes (8.5.2.1, Table 59).
    expect([
      clipsAtPaints('q 0 0 1 1 re W n 0 g 0 0 1 1 re f Q 0 0 1 1 re f', undefined, [], copies),
      clipsAtPaints('q 0 0 m 1 0 l 0 1 l h W n 0 g 0 0 1 1 re f Q 0 0 1 1 re f', undefined, [], copies),
      clipsAtPaints('q 0 0 1 1 re W n q 0 0 m 1 0 l 0 1 l h W n 0 0 1 1 re f Q 0 0 1 1 re f Q 0 0 1 1 re f', undefined, [], copies),
    ]).toStrictEqual([
      [0, 69 + 1000 + 40, 0, 0],
      [0, 52 + 1000 + 30, 0, 0],
      [0, 69 + 1000 + 40, 69 + 1000 + 40 + 52 + 1000 + 30, 69 + 1000 + 40, 0, 0],
    ]);
  });

  it("takes a form BBox node's figures while the form runs, and gives them back when it ends", () => {
    // 8.10.1: Do clips the form by its BBox, a rectangle of 4 points under the form's matrix, and restores the state after it.
    const objects = [{ number: 100, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 2 2]', '0 0 1 1 re f') }];
    expect(clipsAtPaints('/Fm Do 0 0 1 1 re f', '/XObject<</Fm 100 0 R>>', objects, copies)).toStrictEqual([69 + 1000 + 40, 0, 0]);
    // 8.4.2: a Q after the form restores the clip its q saved, so the page's clip node goes back too, after the form's own node has gone.
    expect(clipsAtPaints('q 0 0 1 1 re W n /Fm Do Q 0 0 1 1 re f', '/XObject<</Fm 100 0 R>>', objects, copies)).toStrictEqual([0, 2 * (69 + 1000 + 40), 0, 0]);
  });

  it('counts each glyph of a text clip as four points, for its matrix and the fields that name it, from the ET that makes the node', () => {
    // 9.3.6: the glyphs are kept from their show, and become a node at ET; the stream's end drops it.
    const font = '/Font<</F 100 0 R>>';
    const objects = [{ number: 100, body: '<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>' }];
    const fontBytes = 1171;
    expect(clipsAtPaints('BT /F 1 Tf 7 Tr (AB) Tj 0 Tr (A) Tj ET 0 0 1 1 re f', font, objects, copies)).toStrictEqual([
      2 * 164 + fontBytes,
      2 * 164 + fontBytes + 1000 + 2 * 4 * 10,
      0,
    ]);
  });

  it('keeps the copies out of maxClipPathBytes, which counts what the interpreter keeps alone', () => {
    const content = 'q 0 0 1 1 re W n 0 0 1 1 re f Q';
    expect(clipsAtPaints(content, undefined, [], { ...copies, maxClipPathBytes: 69 })).toStrictEqual([0, 69 + 1000 + 40, 0]);
    const past = (): ReadonlyArray<number> => clipsAtPaints(content, undefined, [], { ...copies, maxClipPathBytes: 68 });
    expect(past).toThrow(ResourceLimitError);
    expect(past).toThrow(expect.objectContaining({ reason: 'clip-paths' }));
  });
});
