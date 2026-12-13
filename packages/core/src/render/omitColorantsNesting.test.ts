import type { LoadOptions } from '../document/loadDocument.ts';
import type { TestObject } from '../testing/pdfBuilder.ts';
import type { RenderWarning } from './page/renderWarnings.ts';
import type { ColorantName, RenderPageOptions } from './renderPage.ts';

import { describe, expect, it } from 'vitest';

import { createBudget } from '../document/budget.ts';
import { loadDocument } from '../document/loadDocument.ts';
import { ResourceLimitError } from '../error/resourceLimitError.ts';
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

// The reason of the ResourceLimitError that drawing `spec` throws, or `drawn` when it draws.
const limitMet = (spec: Spec, omitColorants?: ReadonlyArray<ColorantName>): string => {
  try {
    charged(spec, omitColorants);
    return 'drawn';
  } catch (error: unknown) {
    if (error instanceof ResourceLimitError) {
      return error.reason;
    }
    throw error;
  }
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

// A decodable image of one sample, 1, in `space`, as object `number`; an Indexed space's lookup <00ff> maps it to its base's tint 1, Spot's red.
const sample = (number: number, space: string, data = '\u0001'): TestObject => ({
  number,
  body: streamBody(`/Type/XObject/Subtype/Image/Width 1/Height 1/ColorSpace ${space}/BitsPerComponent 8`, data),
});

// The decodable image, object 110, in `space`, over columns 1 to 3 of rows 1 to 4.
const samplePage = (space: string, objects: ReadonlyArray<TestObject> = [], data?: string): Spec => ({
  content: 'q 3 0 0 4 1 1 cm /Im Do Q',
  resources: '/XObject<</Im 110 0 R>>',
  objects: [sample(110, space, data), ...objects],
});

// Indexed spaces nested `levels` deep, each the base of the one above it, the innermost over `inner`, so that `inner` is `levels` levels below the outermost.
const indexed = (levels: number, inner: string): string => Array.from({ length: levels }).reduce<string>(space => `[/Indexed ${space} 1<00ff>]`, inner);

// A Separation space of the colorant `name` whose alternate is `alternate`, with a tint transform of one output.
const separation = (name: string, alternate: string): string => `[/Separation/${name} ${alternate}<</FunctionType 2/Domain[0 1]/C0[0]/C1[1]/N 1>>]`;

const symbols = new Map([
  ['g', [0, 255, 0, 255]],
  ['p', [128, 128, 128, 255]],
  ['b', [126, 223, 126, 255]],
  ['r', [255, 0, 0, 255]],
]);

// One letter for each pixel, rows top to bottom: `g` the green ground, `p` the grey placeholder, `b` the ground under a part of a grey box and `r` red, each opaque.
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

const RED_SQUARE = grid('gggggggggg', 'grrrgggggg', 'grrrgggggg', 'grrrgggggg', 'grrrgggggg', 'gggggggggg');

describe('a space whose base is in a named colorant', () => {
  it.each([
    ['an Indexed space over a named Separation written in it', `[/Indexed ${SPOT} 1<00ff>]`],
    ['an Indexed space over a named Separation that is an indirect object', '[/Indexed 100 0 R 1<00ff>]'],
    ['an Indexed space whose family is an indirect object, over a named Separation', '[131 0 R 100 0 R 1<00ff>]'],
  ])('leaves out an image in %s', (_name, space) => {
    const spec = samplePage(space, [{ number: 131, body: '/Indexed' }]);
    expect(drawn(spec, ['Spot'])).toStrictEqual(NOTHING);
    expect(drawn(spec)).toStrictEqual({ rgba: RED_SQUARE, warnings: [] });
  });

  it.each([
    ['written in it', SPOT],
    ['that is an indirect object', '100 0 R'],
  ])('leaves out an inline image in an Indexed space written I over a named Separation %s, as one written Indexed', (_name, base) => {
    // ISO 32000-1:2008, 8.9.7, Table 94: an inline image may write Indexed as I.
    const inline = (family: string): Spec => ({
      content: `q 3 0 0 4 1 1 cm BI /W 1 /H 1 /BPC 8 /CS [/${family} ${base} 1<00ff>] ID \u0001 EI Q`,
      resources: '',
      objects: [],
    });
    expect(drawn(inline('I'), ['Spot'])).toStrictEqual(NOTHING);
    expect(drawn(inline('Indexed'), ['Spot'])).toStrictEqual(NOTHING);
    expect(drawn(inline('I'))).toStrictEqual({ rgba: RED_SQUARE, warnings: [] });
  });

  it('leaves out a JPXDecode inline image in an Indexed space written I over a named Separation written in it before reading it', () => {
    // The JPXDecode filter would draw a grey placeholder before the space is resolved, so the image is left out only by the decision made before it is read.
    const inline: Spec = { content: `q 3 0 0 4 1 1 cm BI /W 1 /H 1 /BPC 8 /CS [/I ${SPOT} 1<00ff>] /F /JPXDecode ID x EI Q`, resources: '', objects: [] };
    expect(drawn(inline, ['Spot'])).toStrictEqual(NOTHING);
    expect(drawn(inline).warnings.map(warning => warning.kind)).toStrictEqual(['image-not-drawn']);
  });
});

describe('alternates', () => {
  it.each([
    ['a Separation space whose alternate is a named Separation that is an indirect object', separation('Outer', '100 0 R'), '\u0001'],
    ['a Separation space whose alternate is a named Separation written in it', separation('Outer', SPOT), '\u0001'],
    ['a DeviceN space whose alternate is a named Separation', '[/DeviceN[/Outer/Inner]100 0 R 132 0 R]', '\u0001\u0001'],
    ['an Indexed space over a Separation space whose alternate is a named Separation', `[/Indexed ${separation('Outer', '100 0 R')} 1<00ff>]`, '\u0001'],
  ])('draws an image in %s as without the option, since an alternate is never left out', (_name, space, data) => {
    // Object 132 is a tint transform of two inputs that gives the first.
    const spec = samplePage(space, [{ number: 132, body: streamBody('/FunctionType 4/Domain[0 1 0 1]/Range[0 1]', '{ pop }') }], data);
    const unset = drawn(spec);
    expect(unset.rgba).not.toStrictEqual(NOTHING.rgba);
    expect(drawn(spec, ['Spot'])).toStrictEqual(unset);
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
  ] as const)('draws an image in %s as without the option', (_name, space, names) => {
    const spec = jpxPage(space, [{ number: 130, body: '<< garbage' }]);
    expect(drawn(spec, names)).toStrictEqual(PLACEHOLDER);
  });
});

describe('Indexed bases 32 levels deep', () => {
  // The colour resolver nests spaces 32 levels deep, so a named Separation 32 levels below the image's space leaves it out, and one 33 levels below is resolved as without the option, whether the decision is made before the image is read, from a Separation written in the space, or as its space is resolved, from one that is an indirect object.
  it.each([
    ['written in the space', SPOT],
    ['that is an indirect object', '100 0 R'],
  ])('leaves out an image whose named Separation, %s, is 32 levels below its space, and not one 33 levels below', (_name, inner) => {
    expect(drawn(samplePage(indexed(32, inner)), ['Spot'])).toStrictEqual(NOTHING);
    // 33 levels end the call with ResourceLimitError color-space-depth as the space is resolved, with the option as without it.
    const deeper = samplePage(indexed(33, inner));
    expect(limitMet(deeper, ['Spot'])).toBe('color-space-depth');
    expect(limitMet(deeper)).toBe('color-space-depth');
  });

  it('leaves out a JPXDecode image whose named Separation, written in the space, is 32 levels below its space, before its placeholder is drawn', () => {
    expect(drawn(jpxPage(indexed(32, SPOT)), ['Spot'])).toStrictEqual(NOTHING);
    expect(drawn(jpxPage(indexed(32, SPOT)))).toStrictEqual(PLACEHOLDER);
  });
});

// An uncoloured tiling pattern, object `number`, whose cell paints one square of four, drawn in one flat colour.
const tiling = (number: number): TestObject => ({
  number,
  body: streamBody('/PatternType 1/PaintType 2/TilingType 1/BBox[0 0 2 2]/XStep 2/YStep 2/Resources<<>>', '0 0 1 1 re f'),
});

// A Type 3 font, object 160, whose glyph a, object 161, is set with d1 and fills its square, 4 by 4 points from the origin under FontMatrix 0.01 at size 1.
const D1_FONT: ReadonlyArray<TestObject> = [
  {
    number: 160,
    body: '<</Type/Font/Subtype/Type3/FontBBox[0 0 400 400]/FontMatrix[0.01 0 0 0.01 0 0]/CharProcs<</a 161 0 R>>/Encoding<</Type/Encoding/Differences[97/a]>>/FirstChar 97/LastChar 97/Widths[400]/Resources<<>>>>',
  },
  { number: 161, body: streamBody('', '400 0 0 0 400 400 d1 0 0 400 400 re f') },
];

// The fill of an uncoloured tiling pattern in a Pattern space whose underlying space nests `inner` `levels` Indexed levels below it.
const tilingPage = (inner: string, levels: number): Spec => ({
  content: '/V cs 1 /T scn 0 0 10 6 re f',
  resources: `/ColorSpace<</V[/Pattern ${indexed(levels, inner)}]>>/Pattern<</T 110 0 R>>`,
  objects: [tiling(110)],
});

// The d1 glyph shown in that pattern, over a Pattern space whose underlying space nests Spot `levels` Indexed levels below it.
const glyphPage = (levels: number): Spec => ({
  content: 'BT /T0 1 Tf /V cs 1 /T scn 1 1 Td (a) Tj ET',
  resources: `/ColorSpace<</V[/Pattern ${indexed(levels, SPOT)}]>>/Font<</T0 160 0 R>>/Pattern<</T 110 0 R>>`,
  objects: [tiling(110), ...D1_FONT],
});

// A fill under a soft mask with no group, which cannot be applied, in a shading pattern whose shading's ColorSpace nests Spot `levels` Indexed levels below it.
const shadingPage = (levels: number): Spec => ({
  content: '/M gs /Pattern cs /H scn 0 0 10 6 re f',
  resources: '/Pattern<</H 110 0 R>>/ExtGState<</M<</SMask<</S/Luminosity>>>>>>',
  objects: [
    {
      number: 110,
      body: `<</PatternType 2/Shading<</ShadingType 2/ColorSpace ${indexed(levels, SPOT)}/Coords[0 0 10 0]/Function<</FunctionType 2/Domain[0 1]/C0[1]/C1[1]/N 1>>>>>>`,
    },
  ],
});

describe('Pattern spaces whose underlying space nests Indexed bases', () => {
  // The colour resolver counts a Pattern space's underlying space as one level below it, so a named Separation 31 levels below the underlying space is 32 levels down and leaves an uncoloured tiling pattern's paint out, and one 32 levels below it ends the call with ResourceLimitError color-space-depth, with the option as without it. Without the option, 31 levels end the call too, since the Separation's alternate DeviceRGB is one level further down.
  it.each([
    ['written in the space', SPOT],
    ['that is an indirect object', '100 0 R'],
  ])(
    'leaves out a fill in an uncoloured tiling pattern whose named Separation, %s, is 31 levels below the underlying space, and not one 32 levels below',
    (_name, inner) => {
      expect(drawn(tilingPage(inner, 31), ['Spot'])).toStrictEqual(NOTHING);
      expect(limitMet(tilingPage(inner, 31))).toBe('color-space-depth');
      expect(limitMet(tilingPage(inner, 32), ['Spot'])).toBe('color-space-depth');
      expect(limitMet(tilingPage(inner, 32))).toBe('color-space-depth');
    },
  );

  it('leaves out a d1 glyph shown in an uncoloured tiling pattern whose named Separation is 31 levels below the underlying space, and not one 32 levels below', () => {
    expect(drawn(glyphPage(31), ['Spot'])).toStrictEqual(NOTHING);
    expect(limitMet(glyphPage(31))).toBe('color-space-depth');
    expect(limitMet(glyphPage(32), ['Spot'])).toBe('color-space-depth');
    expect(limitMet(glyphPage(32))).toBe('color-space-depth');
  });

  it("decides a shading pattern by its shading's ColorSpace at the level of a paint's own space, before the paint is drawn", () => {
    // The shading's ColorSpace is resolved as a space of its own, so a named Separation 32 levels below it leaves the fill out, before the soft mask that cannot be applied is warned of; 33 levels end the call with the option as without it.
    expect(drawn(shadingPage(32), ['Spot'])).toStrictEqual(NOTHING);
    expect(limitMet(shadingPage(32))).toBe('color-space-depth');
    expect(limitMet(shadingPage(33), ['Spot'])).toBe('color-space-depth');
  });

  it("decides one space object at its own level as a paint's space and as a Pattern space's underlying space", () => {
    // Object 120 nests a named Separation 32 levels below it: the fill in it is left out, and the fill of the uncoloured tiling pattern over it, where the Separation is 33 levels down, ends the call.
    const spec: Spec = {
      content: '/S cs 1 scn 0 0 10 6 re f /V cs 1 /T scn 0 0 10 6 re f',
      resources: '/ColorSpace<</S 120 0 R/V[/Pattern 120 0 R]>>/Pattern<</T 110 0 R>>',
      objects: [{ number: 120, body: indexed(32, SPOT) }, tiling(110)],
    };
    expect(drawn({ ...spec, content: '/S cs 1 scn 0 0 10 6 re f' }, ['Spot'])).toStrictEqual(NOTHING);
    expect(limitMet(spec, ['Spot'])).toBe('color-space-depth');
  });
});

describe('images drawn as a placeholder before their colour space is read', () => {
  // An image that draws its placeholder before its space is resolved is left out only when its colorant names are written in its space, as the space a ColorSpace resource or an indirect ColorSpace names; a name behind a reference inside the space is never read for it, so it draws the placeholder as without the option.
  it.each([
    ['whose ColorSpace is an indirect object holding the Indexed space over a named Separation written in it', '120 0 R', NOTHING],
    ['in an Indexed space whose named Separation base is an indirect object', '[/Indexed 100 0 R 1<00ff>]', PLACEHOLDER],
  ])('draws a JPXDecode image %s', (_name, space, expected) => {
    const spec = jpxPage(space, [{ number: 120, body: `[/Indexed ${SPOT} 1<00ff>]` }]);
    expect(drawn(spec, ['Spot'])).toStrictEqual(expected);
    expect(drawn(spec)).toStrictEqual(PLACEHOLDER);
  });

  it('draws an image whose dictionary is damaged, in an Indexed space whose named Separation base is an indirect object, as its placeholder, as without the option', () => {
    // The image has no Width, so reading its dictionary draws the placeholder with image-damaged.
    const spec: Spec = {
      content: 'q 3 0 0 4 1 1 cm /Im Do Q',
      resources: '/XObject<</Im 110 0 R>>',
      objects: [{ number: 110, body: streamBody('/Type/XObject/Subtype/Image/Height 1/ColorSpace[/Indexed 100 0 R 1<00ff>]/BitsPerComponent 8', '\u0001') }],
    };
    const unset = drawn(spec);
    expect({ rgba: unset.rgba, kinds: unset.warnings.map(warning => warning.kind) }).toStrictEqual({ rgba: PLACEHOLDER.rgba, kinds: ['image-damaged'] });
    expect(drawn(spec, ['Spot'])).toStrictEqual(unset);
  });
});

interface Reads {
  readonly reads: number;
  readonly processed: number;
}

// A cache of 64 bytes keeps no parsed object of these, so every read of an object parses it again, which beforeRead sees, and what a paint reads is counted however often it reads one object.
const reads = (paints: number, omitColorants?: ReadonlyArray<ColorantName>): Reads => {
  // Object 120 is a Separation space of a colorant of 127 bytes whose alternate, object 121, starts a chain of 34 Separation spaces, each the alternate of the one before, more than the colour resolver nests; the image in it, object 111, is outside the page, so its space is never resolved, and the image of object 200 on the page is parsed between its paints.
  const chain = Array.from({ length: 34 }, (_, level): TestObject => ({
    number: 121 + level,
    body: separation(`L${String(level)}`, level === 33 ? '/DeviceGray' : `${String(122 + level)} 0 R`),
  }));
  const spec: Spec = {
    content: Array.from({ length: paints }, () => 'q 3 0 0 4 20 20 cm /Im Do Q q 3 0 0 4 1 1 cm /G Do Q').join(' '),
    resources: '/XObject<</Im 111 0 R/G 200 0 R>>',
    objects: [{ number: 120, body: separation('L'.repeat(127), '121 0 R') }, ...chain, sample(111, '120 0 R'), sample(200, '/DeviceGray')],
  };
  let count = 0;
  const result = charged(
    spec,
    omitColorants,
    {},
    {
      parsedObjectCacheBytes: 64,
      beforeRead: () => {
        count++;
      },
    },
  );
  return { reads: count, processed: result.processed };
};

describe('paints of one space again and again', () => {
  it.each([10, 200])('reads and charges %i paints of a space that is never resolved as without the option', paints => {
    expect(reads(paints, ['Absent'])).toStrictEqual(reads(paints));
  });

  it('reads the same number of objects for each further paint as without the option', () => {
    expect(reads(200, ['Absent']).reads - reads(10, ['Absent']).reads).toBe(reads(200).reads - reads(10).reads);
  });
});

describe('a document edited while the page is drawn', () => {
  it('decides a space again once an object it reads is edited', () => {
    // Object 120 is a DeviceN space whose one colorant is named by object 125, Other at first. A font with no program makes renderPage ask fontProvider for it between the two images, and fontProvider makes object 125 Spot, so that the second image, in the same space, is left out as its space is resolved again.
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
        { number: 110, body: streamBody('/Type/XObject/Subtype/Image/Width 1/Height 1/ColorSpace 120 0 R/BitsPerComponent 8', 'ÿ') },
        { number: 111, body: streamBody('/Type/XObject/Subtype/Image/Width 1/Height 1/ColorSpace 120 0 R/BitsPerComponent 8', 'ÿ') },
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
      rgba: grid('gggggggggg', 'grrrgggggg', 'grrrgggggg', 'grrrgggggg', 'grrrgggggg', 'bggggggggg'),
      warnings: [{ kind: 'font-not-drawn', detail: 'Helvetica: not-embedded: the font embeds no program; fontProvider gave no program' }],
    });
  });
});

describe('an empty list of names and names the page does not use', () => {
  it('read nothing of the space of an image outside the page, as without the option', () => {
    // The image is placed outside the CropBox, so its colour space is never resolved; its alternate, object 120, is an indirect object.
    const spec: Spec = {
      content: 'q 3 0 0 4 20 20 cm /Im Do Q',
      resources: '/XObject<</Im 110 0 R>>',
      objects: [jpx(110, separation('Outer', '120 0 R')), { number: 120, body: OTHER }],
    };
    const unset = charged(spec);
    expect(unset.rgba).toStrictEqual(NOTHING.rgba);
    expect(charged(spec, [])).toStrictEqual(unset);
    expect(charged(spec, ['Third'])).toStrictEqual(unset);
  });
});
