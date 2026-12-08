import type { LoadOptions } from '../document/loadDocument.ts';
import type { TestObject } from '../testing/pdfBuilder.ts';
import type { RenderWarning } from './page/renderWarnings.ts';
import type { ColorantName, RenderPageOptions } from './renderPage.ts';

import { describe, expect, it } from 'vitest';

import { createBudget } from '../document/budget.ts';
import { loadDocument } from '../document/loadDocument.ts';
import { pdfName, pdfReference } from '../object/pdfObject.ts';
import { streamBody } from '../testing/pdfBuilder.ts';
import { textPdfBytes } from '../testing/textPdf.ts';

import { renderPage } from './renderPage.ts';

// Drawn at 72 pixels per inch, the 10 by 6 point CropBox is 10 by 6 pixels.
const PPI_72 = { kind: 'resolution', pixelsPerInch: 72 } as const;

interface Charged {
  readonly rgba: Array<number>;
  readonly warnings: ReadonlyArray<RenderWarning>;
  readonly processed: number;
}

interface Spec {
  readonly content: string;
  readonly resources: string;
  readonly objects: ReadonlyArray<TestObject>;
}

// The colorant Spot paints red at tint 1, through DeviceRGB; Other is another colorant.
const SPOT = '[/Separation/Spot/DeviceRGB<</FunctionType 2/Domain[0 1]/C0[1 1 1]/C1[1 0 0]/N 1>>]';
const OTHER = '[/Separation/Other/DeviceRGB<</FunctionType 2/Domain[0 1]/C0[1 1 1]/C1[0 0 1]/N 1>>]';
const GROUND = '0 1 0 rg 0 0 10 6 re f';

// A cache of parsed objects too small to keep more than a few of them, so that an object read again after other objects are parsed is parsed and charged again.
const SMALL_CACHE = { parsedObjectCacheBytes: 1000 } as const satisfies LoadOptions;

// A clip, set in q, whose cubic spans 10^12 device pixels, past the depth to which a curve is flattened, so that it is not built and no paint under it is drawn; the scale is undone after it.
const HUGE_CLIP = 'q 1000000 0 0 1000000 0 0 cm 0 0 m 1000000 0 1000000 1000000 0 1 c h W n 0.000001 0 0 0.000001 0 0 cm';

// What renderPage draws, warns of and charges for the page `spec` over the green ground, with Spot as object 100 and Other as object 101, loaded afresh with `load` so that no object is parsed beforehand.
const charged = (
  { content, resources, objects }: Spec,
  omitColorants?: ReadonlyArray<ColorantName>,
  options: RenderPageOptions = {},
  load: LoadOptions = {},
): Charged => {
  const bytes = textPdfBytes({
    pages: [{ content: `${GROUND} ${content}`, resources, entries: '/CropBox[0 0 10 6]' }],
    objects: [{ number: 100, body: SPOT }, { number: 101, body: OTHER }, ...objects],
  });
  const document = loadDocument(bytes, load);
  const budget = createBudget([document]);
  const page = budget.run(() =>
    renderPage(document, 0, omitColorants === undefined ? { size: PPI_72, ...options } : { size: PPI_72, ...options, omitColorants }),
  );
  return { rgba: [...page.rgba], warnings: page.warnings, processed: budget.processedBytes.spent };
};

const drawn = (spec: Spec, omitColorants?: ReadonlyArray<ColorantName>): Pick<Charged, 'rgba' | 'warnings'> => {
  const { rgba, warnings } = charged(spec, omitColorants);
  return { rgba, warnings };
};

// An image of one sample behind a JPXDecode filter, which cannot be decoded, so that drawing it draws a grey placeholder with an image-not-drawn warning before its colour space is resolved, and leaving it out draws and warns of nothing.
const jpx = (number: number, space: string): TestObject => ({
  number,
  body: streamBody(`/Type/XObject/Subtype/Image/Width 1/Height 1/ColorSpace ${space}/BitsPerComponent 8/Filter/JPXDecode`, 'x'),
});

// The JPXDecode image, object 110, in `space`, over columns 1 to 3 of rows 1 to 4.
const jpxPage = (space: string, objects: ReadonlyArray<TestObject> = []): Spec => ({
  content: 'q 3 0 0 4 1 1 cm /Im Do Q',
  resources: '/XObject<</Im 110 0 R>>',
  objects: [jpx(110, space), ...objects],
});

// A Separation space of the colorant `name` whose alternate is `alternate`, with a tint transform of one output.
const separation = (name: string, alternate: string): string => `[/Separation/${name} ${alternate}<</FunctionType 2/Domain[0 1]/C0[0]/C1[1]/N 1>>]`;

// Separation spaces nested `levels` deep, each the alternate of the one above it, the innermost on `inner`.
const nested = (levels: number, inner: string): string =>
  Array.from({ length: levels }, (_, level) => level).reduce((space, level) => separation(`L${String(level)}`, space), inner);

const symbols = new Map([
  ['g', [0, 255, 0, 255]],
  ['p', [128, 128, 128, 255]],
  ['b', [126, 223, 126, 255]],
]);

// One letter for each pixel, rows top to bottom: `g` the green ground, `p` the grey placeholder and `b` the ground under a part of a grey box, each opaque.
const grid = (...rows: ReadonlyArray<string>): Array<number> =>
  rows.flatMap(row =>
    Array.from(row).flatMap(symbol => {
      const pixel = symbols.get(symbol);
      if (pixel === undefined) {
        throw new RangeError(`no pixel for ${symbol}`);
      }
      return pixel;
    }),
  );

const NOTHING = { rgba: grid('gggggggggg', 'gggggggggg', 'gggggggggg', 'gggggggggg', 'gggggggggg', 'gggggggggg'), warnings: [] };
const PLACEHOLDER = {
  rgba: grid('gggggggggg', 'gpppgggggg', 'gpppgggggg', 'gpppgggggg', 'gpppgggggg', 'gggggggggg'),
  warnings: [{ kind: 'image-not-drawn', detail: 'image /Im (110 0 R) is not drawn: its JPXDecode filter is not decoded' }],
};

describe('a space whose base or alternate is in a named colorant', () => {
  it.each([
    ['an Indexed space over a named Separation', '[/Indexed 100 0 R 1<00ff>]'],
    ['a Separation space whose alternate is a named Separation', separation('Outer', '100 0 R')],
    ['a DeviceN space whose alternate is a named Separation', '[/DeviceN[/Outer/Inner]100 0 R<</FunctionType 2/Domain[0 1 0 1]/C0[0]/C1[1]/N 1>>]'],
    ['an Indexed space over a Separation space whose alternate is a named Separation', `[/Indexed ${separation('Outer', '100 0 R')} 1<00ff>]`],
  ])('leaves out an image in %s before reading it', (_name, space) => {
    expect(drawn(jpxPage(space), ['Spot'])).toStrictEqual(NOTHING);
    expect(drawn(jpxPage(space))).toStrictEqual(PLACEHOLDER);
  });

  it.each([
    ['a Separation space whose colorant is None', separation('None', '100 0 R'), ['Spot']],
    ['a Separation space whose colorant is All', separation('All', '100 0 R'), ['Spot']],
    ['a DeviceN space of None components alone', '[/DeviceN[/None/None]100 0 R<</FunctionType 2/Domain[0 1 0 1]/C0[0]/C1[1]/N 1>>]', ['Spot']],
    ['a Separation space whose colorant is None, with None named', separation('None', '/DeviceGray'), ['None']],
    ['a space of a family that is neither Separation nor DeviceN', '[/Foo[/Spot]/DeviceRGB<</FunctionType 2/Domain[0 1]/C0[1 1 1]/C1[1 0 0]/N 1>>]', ['Spot']],
    [
      'a DeviceN space whose colorant names are not all names',
      '[/DeviceN[/Spot 5]/DeviceRGB<</FunctionType 2/Domain[0 1 0 1]/C0[1 1 1]/C1[1 0 0]/N 1>>]',
      ['Spot'],
    ],
    ['a Separation space whose alternate cannot be read', separation('Other', '130 0 R'), ['Spot']],
  ] as const)('draws an image in %s, which the colour resolver does not leave out for a named alternate', (_name, space, names) => {
    // The colour resolver paints Separation None and All, and a DeviceN space of None components alone, without reading the alternate (ISO 32000-1:2008, 8.6.6.4 and 8.6.6.5), and gives up on a space that is not a Separation or DeviceN space with names, so drawing the image is what decides.
    const spec = jpxPage(space, [{ number: 130, body: '<< garbage' }]);
    expect(drawn(spec, names)).toStrictEqual(PLACEHOLDER);
  });
});

describe('alternates nested 32 levels deep', () => {
  // The colour resolver follows alternates 32 levels deep, so a named Separation 32 levels below the image's space leaves it out, and one 33 levels below is left for drawing to decide.
  it('leaves out an image whose named Separation is 32 levels below its space', () => {
    expect(drawn(jpxPage(nested(32, '100 0 R')), ['Spot'])).toStrictEqual(NOTHING);
  });

  it('draws an image whose named Separation is 33 levels below its space', () => {
    expect(drawn(jpxPage(nested(33, '100 0 R')), ['Spot'])).toStrictEqual(PLACEHOLDER);
  });

  it.each([
    ['first', 'q 3 0 0 4 1 1 cm /Im Do Q q 3 0 0 4 6 1 cm /Deep Do Q'],
    ['second', 'q 3 0 0 4 6 1 cm /Deep Do Q q 3 0 0 4 1 1 cm /Im Do Q'],
  ] as const)('decides a space met %s 20 levels down and then 40 levels down by how deep it is met each time', (_order, content) => {
    // Object 120 is a space whose named Separation is 20 levels below it; /Im paints in it, and /Deep, object 111, in 120 nested 20 levels deeper still, 40 levels above the named Separation.
    const spec: Spec = {
      content,
      resources: '/XObject<</Im 110 0 R/Deep 111 0 R>>',
      objects: [{ number: 120, body: nested(20, '100 0 R') }, jpx(110, '120 0 R'), jpx(111, nested(20, '120 0 R'))],
    };
    expect(drawn(spec, ['Spot'])).toStrictEqual({
      rgba: grid('gggggggggg', 'ggggggpppg', 'ggggggpppg', 'ggggggpppg', 'ggggggpppg', 'gggggggggg'),
      warnings: [{ kind: 'image-not-drawn', detail: 'image /Deep (111 0 R) is not drawn: its JPXDecode filter is not decoded' }],
    });
  });

  it('leaves out a second fill in a space 32 levels above its named Separation from what the first kept, though the cache has dropped the Separation', () => {
    // Both fills paint in the space the graphics state holds, object 120, whose named Separation, object 100, is 32 levels below it; parsing the image between them drops object 100 from a cache of 1,000 bytes, so deciding the second fill again would parse object 100 again.
    const spec: Spec = {
      content: '/T cs 1 scn 0 0 2 2 re f q 3 0 0 4 1 1 cm /Im Do Q 8 0 2 2 re f',
      resources: '/ColorSpace<</T 120 0 R>>/XObject<</Im 110 0 R>>',
      objects: [{ number: 120, body: nested(32, '100 0 R') }, jpx(110, '/DeviceGray')],
    };
    expect(charged(spec, ['Spot'], {}, SMALL_CACHE)).toStrictEqual({ ...PLACEHOLDER, processed: 96_965 });
  });
});

describe('a space that cannot be decided', () => {
  it('draws each of two images in a space whose alternate cannot be read, and reads the alternate once more than without the option', () => {
    // Object 120's alternate, object 130, cannot be parsed, so the space is not left out and each image draws its placeholder.
    const objects = [{ number: 120, body: separation('Outer', '130 0 R') }, { number: 130, body: '<< garbage' }, jpx(110, '120 0 R'), jpx(111, '120 0 R')];
    const once: Spec = { content: 'q 3 0 0 4 1 1 cm /Im Do Q', resources: '/XObject<</Im 110 0 R/Im2 111 0 R>>', objects };
    const twice: Spec = { ...once, content: 'q 3 0 0 4 1 1 cm /Im Do Q q 3 0 0 4 6 1 cm /Im2 Do Q' };
    expect(drawn(twice, ['Spot'])).toStrictEqual({
      rgba: grid('gggggggggg', 'gpppggpppg', 'gpppggpppg', 'gpppggpppg', 'gpppggpppg', 'gggggggggg'),
      warnings: [
        { kind: 'image-not-drawn', detail: 'image /Im (110 0 R) is not drawn: its JPXDecode filter is not decoded' },
        { kind: 'image-not-drawn', detail: 'image /Im2 (111 0 R) is not drawn: its JPXDecode filter is not decoded' },
      ],
    });
    // The second image's space is decided from what the first kept, so it costs no more than without the option.
    expect(charged(twice, ['Spot']).processed - charged(once, ['Spot']).processed).toBe(charged(twice).processed - charged(once).processed);
  });

  it('reads the colorant names of a space nested past 32 levels once, and its alternates once for each paint, under a clip that cannot be built', () => {
    // Object 120 is a DeviceN space of Spot and Other, objects 51 and 52, whose alternate, object 121, nests 16 levels over object 122, which nests 17 more, so that no answer is kept for it. The clip, a cubic too large to flatten, is not built, so neither the text nor the path under it is drawn or has its space resolved, and each is decided again from the objects, which a cache of 1,000 bytes drops between reads: the text, in render mode 1, decides only its stroke, and the path takes what object 120's names decide from what the text kept.
    const spec: Spec = {
      content: `${HUGE_CLIP} BT /F 8 Tf 1 Tr /D CS 1 1 SCN 1 1 Td (A) Tj ET 0 0 m 4 4 l S Q`,
      resources: '/ColorSpace<</D 120 0 R>>/Font<</F 140 0 R>>',
      objects: [
        { number: 120, body: '[/DeviceN[51 0 R 52 0 R]121 0 R<</FunctionType 2/Domain[0 1 0 1]/C0[0]/C1[1]/N 1>>]' },
        { number: 121, body: nested(16, '122 0 R') },
        { number: 122, body: nested(17, '/DeviceGray') },
        { number: 51, body: '/Spot' },
        { number: 52, body: '/Other' },
        { number: 140, body: '<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>' },
      ],
    };
    expect(charged(spec, ['Spot'], {}, SMALL_CACHE)).toStrictEqual({
      rgba: NOTHING.rgba,
      warnings: [
        {
          kind: 'paint-not-drawn',
          detail: 'paint 2 is not drawn: A cubic exceeds the flattening depth at a tolerance of one tenth of a pixel.',
          reason: 'flatten-depth',
        },
      ],
      processed: 177_506,
    });
  });
});

describe('a document edited while the page is drawn', () => {
  it('decides a space again once an object it reads is edited', () => {
    // Object 120 is a DeviceN space whose one colorant is named by object 125, Other at first. A font with no program makes renderPage ask fontProvider for it between the two images, and fontProvider makes object 125 Spot, so that the second image, in the same space, is left out.
    const bytes = textPdfBytes({
      pages: [
        {
          content: `${GROUND} q 3 0 0 4 1 1 cm /Im Do Q BT /F 1 Tf 0 g 0 0 Td (A) Tj ET q 3 0 0 4 6 1 cm /Im2 Do Q`,
          resources: '/XObject<</Im 110 0 R/Im2 111 0 R>>/Font<</F 140 0 R>>',
          entries: '/CropBox[0 0 10 6]',
        },
      ],
      objects: [
        { number: 120, body: '[/DeviceN[125 0 R]/DeviceRGB<</FunctionType 2/Domain[0 1]/C0[1 1 1]/C1[1 0 0]/N 1>>]' },
        { number: 125, body: '/Other' },
        jpx(110, '120 0 R'),
        jpx(111, '120 0 R'),
        { number: 140, body: '<</Type/Font/Subtype/Type1/BaseFont/Helvetica>>' },
      ],
    });
    const document = loadDocument(bytes);
    const page = renderPage(document, 0, {
      size: PPI_72,
      omitColorants: ['Spot'],
      fontProvider: () => {
        document.set(pdfReference(125, 0), pdfName('Spot'));
        return undefined;
      },
    });
    // The text's grey box covers a part of the bottom left pixel.
    expect({ rgba: [...page.rgba], warnings: page.warnings }).toStrictEqual({
      rgba: grid('gggggggggg', 'gpppgggggg', 'gpppgggggg', 'gpppgggggg', 'gpppgggggg', 'bggggggggg'),
      warnings: [
        { kind: 'image-not-drawn', detail: 'image /Im (110 0 R) is not drawn: its JPXDecode filter is not decoded' },
        { kind: 'font-not-drawn', detail: 'Helvetica: not-embedded: the font embeds no program; fontProvider gave no program' },
      ],
    });
  });
});

describe('an empty list of names', () => {
  it('reads nothing of the space of an image outside the page, as without the option', () => {
    // The image is placed outside the CropBox, so its colour space is never resolved; its alternate, object 120, is an indirect object.
    const spec: Spec = {
      content: 'q 3 0 0 4 20 20 cm /Im Do Q',
      resources: '/XObject<</Im 110 0 R>>',
      objects: [jpx(110, separation('Outer', '120 0 R')), { number: 120, body: OTHER }],
    };
    const unset = charged(spec);
    expect(unset.rgba).toStrictEqual(NOTHING.rgba);
    expect(charged(spec, [])).toStrictEqual(unset);
    // Names, even of no colorant on the page, have the image's space decided, which parses and charges its alternate, object 120.
    expect(charged(spec, ['Third']).processed - unset.processed).toBe(3045);
  });
});
