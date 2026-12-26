import type { TestObject } from '../../testing/pdfBuilder.ts';
import type { RenderedPage } from '../renderPage.ts';

import { describe, expect, it, vi } from 'vitest';

import { createBudget } from '../../document/budget.ts';
import { loadDocument } from '../../document/loadDocument.ts';
import { streamBody } from '../../testing/pdfBuilder.ts';
import { textPdfBytes } from '../../testing/textPdf.ts';
import { renderPage } from '../renderPage.ts';

const PPI_72 = { kind: 'resolution', pixelsPerInch: 72 } as const;

// A Type 3 font, object 100, selected by the Font entry of a graphics state rather than by a Font resource, whose glyph a fills its 1,000 units square in the colour `paint` sets, or draws `paint` alone when `fill` is empty, with `resources` as the font's ColorSpace and Pattern resources; at 4 points it covers the 4 by 3 page. The page's Font entry is `font`.
const glyphPage = (paint: string, resources: string, font: string, objects: ReadonlyArray<TestObject> = [], fill = ' 0 0 1000 1000 re f'): Uint8Array =>
  textPdfBytes({
    pages: [{ content: 'BT /GS0 gs (a) Tj ET', resources: `/ExtGState<</GS0<</Font[100 0 R 4]>>>>${font}`, entries: '/CropBox[0 0 4 3]' }],
    objects: [
      {
        number: 100,
        body: `<</Type/Font/Subtype/Type3/FontBBox[0 0 1000 1000]/FontMatrix[0.001 0 0 0.001 0 0]/CharProcs<</a 101 0 R>>/Encoding<</Type/Encoding/Differences[97/a]>>/FirstChar 97/LastChar 97/Widths[1000]/Resources<<${resources}>>>>`,
      },
      { number: 101, body: streamBody('', `1000 0 d0 ${paint}${fill}`) },
      ...objects,
    ],
  });

const render = (bytes: Uint8Array): RenderedPage => renderPage(loadDocument(bytes), 0, { size: PPI_72 });

// The page's Font entry refers to object 102, which does not parse; one that lists the font as /T3; and one that lists 2,000 names, which parsing charges.
const UNREADABLE_FONTS = '/Font 102 0 R';
const BROKEN: TestObject = { number: 102, body: '<</T3' };
const NAMED_FONTS = '/Font<</T3 100 0 R>>';
const LARGE_FONTS: TestObject = { number: 102, body: `<<${Array.from({ length: 2000 }, (_, index) => `/F${String(index)} 100 0 R`).join('')}>>` };

// Each pixel's four bytes.
const pixels = (page: RenderedPage): Array<string> =>
  Array.from({ length: page.width * page.height }, (_, index) => page.rgba.subarray(index * 4, index * 4 + 4).join());
const RED = Array.from({ length: 12 }, () => '255,0,0,255');

// An ICCBased space with N 3 whose profile does not parse, so that the space raises icc-profile-unusable and paints in its Alternate DeviceRGB.
const UNUSABLE_PROFILE: TestObject = { number: 103, body: streamBody('/N 3/Alternate/DeviceRGB', 'not a profile') };

// The processed bytes the glyph page charges, with the page's Font entry `font` and LARGE_FONTS among its objects.
const spent = (font: string, paint = '/CS0 cs 1 0 0 sc', resources = '/ColorSpace<</CS0/DeviceRGB>>'): number => {
  const document = loadDocument(glyphPage(paint, resources, font, [LARGE_FONTS]));
  const budget = createBudget([document]);
  budget.run(() => renderPage(document, 0, { size: PPI_72 }));
  return budget.processedBytes.spent;
};

// The pixels of a page and the kind and detail of each warning.
const shown = (page: RenderedPage) => ({ pixels: pixels(page), warnings: page.warnings.map(({ kind, detail }) => ({ kind, detail })) });

describe('the name of a colour space in a Type 3 glyph', () => {
  it('draws a glyph that names a ColorSpace resource with no object number when the Font resources of the page cannot be read, with no warning', () => {
    const page = render(glyphPage('/CS0 cs 1 0 0 sc', '/ColorSpace<</CS0/DeviceRGB>>', UNREADABLE_FONTS, [BROKEN]));
    expect({ pixels: pixels(page), warnings: page.warnings }).toStrictEqual({ pixels: RED, warnings: [] });
  });

  // The Font resources are read, and charged, only to name the font in a warning, and no warning is raised.
  it('charges the same for the page whether or not its Font resources list 2,000 fonts, when the space raises no warning', () => {
    expect(spent('/Font 102 0 R')).toBe(spent(''));
  });

  it('names the font by its resource name and reference in the warning of a space it cannot use, or by its reference alone when the Font resources cannot be read', () => {
    const named = render(glyphPage('/CS0 cs 1 0 0 sc', '/ColorSpace<</CS0[/ICCBased 103 0 R]>>', NAMED_FONTS, [UNUSABLE_PROFILE]));
    const unnamed = render(glyphPage('/CS0 cs 1 0 0 sc', '/ColorSpace<</CS0[/ICCBased 103 0 R]>>', UNREADABLE_FONTS, [UNUSABLE_PROFILE, BROKEN]));
    const namedFont: unknown = expect.stringMatching(/^colour space \/CS0, which has no object number, in the glyph procedures of font \/T3 \(100 0 R\): /u);
    const fontReference: unknown = expect.stringMatching(/^colour space \/CS0, which has no object number, in the glyph procedures of font 100 0 R: /u);
    expect([shown(named), shown(unnamed)]).toStrictEqual([
      {
        pixels: RED,
        warnings: [
          {
            kind: 'icc-profile-unusable',
            detail: namedFont,
          },
        ],
      },
      {
        pixels: RED,
        warnings: [
          {
            kind: 'icc-profile-unusable',
            detail: fontReference,
          },
        ],
      },
    ]);
  });

  it('names the font by its reference alone in the warning of a shading pattern with no object number when the Font resources cannot be read', () => {
    // A stencil mask painted in a shading pattern is drawn in the pattern's flat colour, with a warning that names the pattern.
    const pattern =
      '/Pattern<</P0<</PatternType 2/Shading<</ShadingType 2/ColorSpace/DeviceRGB/Coords[0 0 1 0]/Function<</FunctionType 2/Domain[0 1]/C0[1 0 0]/C1[1 0 0]/N 1>>>>>>>>';
    const page = render(
      glyphPage('/Pattern cs /P0 scn 1000 0 0 1000 0 0 cm BI /W 1 /H 1 /IM true /BPC 1 ID \u0000 EI', pattern, UNREADABLE_FONTS, [BROKEN], ''),
    );
    expect({ pixels: pixels(page), warnings: page.warnings }).toStrictEqual({
      pixels: RED,
      warnings: [
        {
          kind: 'shading-approximated',
          detail:
            'the shading pattern /P0, which has no object number, in the glyph procedures of font 100 0 R is drawn in one flat colour where it fills a stencil mask',
        },
      ],
    });
  });
});

// A form, object `number`, that fills the 4 by 3 page in the colour `paint` sets, with `colorSpaces` as its ColorSpace resources and `patterns` as its Pattern resources.
const form = (number: number, paint: string, colorSpaces: string, patterns = ''): TestObject => ({
  number,
  body: streamBody(`/Type/XObject/Subtype/Form/BBox[0 0 4 3]/Resources<</ColorSpace<<${colorSpaces}>>/Pattern<<${patterns}>>>>`, `${paint} 0 0 4 3 re f`),
});

// A shading resource /Sh0 with no object number, red over its Domain, in DeviceRGB.
const SHADING = '/Sh0<</ShadingType 2/ColorSpace/DeviceRGB/Coords[0 0 1 0]/Extend[true true]/Function<</FunctionType 2/Domain[0 1]/C0[1 0 0]/C1[1 0 0]/N 1>>>>';

// A form, object `number`, whose content is `/Sh0 sh`, with `colorSpaces` as its ColorSpace resources and SHADING as its Shading resources.
const shadingForm = (number: number, colorSpaces: string): TestObject => ({
  number,
  body: streamBody(`/Type/XObject/Subtype/Form/BBox[0 0 4 3]/Resources<</ColorSpace<<${colorSpaces}>>/Shading<<${SHADING}>>>>`, '/Sh0 sh'),
});

// A page that draws `drawn` of the forms Fm1, object 100, and Fm2, object 101.
const formsPage = (drawn: string, first: TestObject, second: TestObject, objects: ReadonlyArray<TestObject> = []): RenderedPage =>
  render(
    textPdfBytes({
      pages: [{ content: drawn, resources: '/XObject<</Fm1 100 0 R/Fm2 101 0 R>>', entries: '/CropBox[0 0 4 3]' }],
      objects: [first, second, ...objects],
    }),
  );

const unusableDefault = (subject: string) => ({
  kind: 'default-space-unusable',
  detail: `colour space ${subject}: the Default space for DeviceRGB is not a colour space of 3 components`,
});

describe('the name of a Default space', () => {
  it('names a Default space with no object number by the stream whose resources list it, so that those of two forms give two warnings', () => {
    const page = formsPage('/Fm1 Do /Fm2 Do', form(100, '1 0 0 rg', '/DefaultRGB/DeviceGray'), form(101, '1 0 0 rg', '/DefaultRGB/DeviceCMYK'));
    expect({ pixels: pixels(page), warnings: page.warnings }).toStrictEqual({
      pixels: RED,
      warnings: [
        unusableDefault('/DefaultRGB, which has no object number, in form /Fm1 (100 0 R)'),
        unusableDefault('/DefaultRGB, which has no object number, in form /Fm2 (101 0 R)'),
      ],
    });
  });

  it('gives one warning for a Default space with no object number in a form drawn twice', () => {
    expect(formsPage('/Fm1 Do /Fm1 Do', form(100, '1 0 0 rg', '/DefaultRGB/DeviceGray'), form(101, '', '')).warnings).toStrictEqual([
      unusableDefault('/DefaultRGB, which has no object number, in form /Fm1 (100 0 R)'),
    ]);
  });

  it('gives one warning for one indirect Default space that two forms list', () => {
    const page = formsPage('/Fm1 Do /Fm2 Do', form(100, '1 0 0 rg', '/DefaultRGB 102 0 R'), form(101, '1 0 0 rg', '/DefaultRGB 102 0 R'), [
      { number: 102, body: '/DeviceGray' },
    ]);
    expect(page.warnings).toStrictEqual([unusableDefault('/DefaultRGB (102 0 R)')]);
  });

  it('names the Default space of the shading of a shading pattern with no object number by the stream whose resources list it', () => {
    const pattern =
      '/P0<</PatternType 2/Shading<</ShadingType 2/ColorSpace/DeviceRGB/Coords[0 0 1 0]/Function<</FunctionType 2/Domain[0 1]/C0[1 0 0]/C1[1 0 0]/N 1>>>>>>';
    const page = formsPage(
      '/Fm1 Do /Fm2 Do',
      form(100, '/Pattern cs /P0 scn', '/DefaultRGB/DeviceGray', pattern),
      form(101, '/Pattern cs /P0 scn', '/DefaultRGB/DeviceCMYK', pattern),
    );
    expect(page.warnings.filter(({ kind }) => kind === 'default-space-unusable')).toStrictEqual([
      unusableDefault('/DefaultRGB, which has no object number, in form /Fm1 (100 0 R)'),
      unusableDefault('/DefaultRGB, which has no object number, in form /Fm2 (101 0 R)'),
    ]);
  });

  it('names the Default space of a shading that sh paints by the stream whose resources list it', () => {
    const page = formsPage('/Fm1 Do /Fm2 Do', shadingForm(100, '/DefaultRGB/DeviceGray'), shadingForm(101, '/DefaultRGB/DeviceCMYK'));
    expect({ pixels: pixels(page), defaults: page.warnings.filter(({ kind }) => kind === 'default-space-unusable') }).toStrictEqual({
      pixels: RED,
      defaults: [
        unusableDefault('/DefaultRGB, which has no object number, in form /Fm1 (100 0 R)'),
        unusableDefault('/DefaultRGB, which has no object number, in form /Fm2 (101 0 R)'),
      ],
    });
  });

  it('names a Default space with no object number in a Type 3 glyph by the font alone when the Font resources of the page cannot be read', () => {
    const page = render(glyphPage('1 0 0 rg', '/ColorSpace<</DefaultRGB/DeviceGray>>', UNREADABLE_FONTS, [BROKEN]));
    expect({ pixels: pixels(page), warnings: page.warnings }).toStrictEqual({
      pixels: RED,
      warnings: [unusableDefault('/DefaultRGB, which has no object number, in the glyph procedures of font 100 0 R')],
    });
  });

  // The Default space is usable, so no warning names it, and the Font resources are not read.
  it('charges the same for a page whose device colour is replaced by a Default space with no object number, whether or not its Font resources list 2,000 fonts', () => {
    const paint = '1 0 0 rg';
    const resources = '/ColorSpace<</DefaultRGB[/CalRGB<</WhitePoint[0.9505 1 1.089]>>]>>';
    expect(spent('/Font 102 0 R', paint, resources)).toBe(spent('', paint, resources));
  });
});

describe('the stream a warning names when the resources that name it cannot be read', () => {
  it('names the font by its reference alone for an inline image in a Type 3 glyph, and draws its placeholder', () => {
    const page = render(glyphPage('1000 0 0 1000 0 0 cm BI /W 1 /H 1 /BPC 8 /CS /G /F /JPXDecode ID a EI', '', UNREADABLE_FONTS, [BROKEN], ''));
    expect({ pixels: pixels(page), warnings: page.warnings }).toStrictEqual({
      pixels: Array.from({ length: 12 }, () => '128,128,128,255'),
      warnings: [
        {
          kind: 'image-not-drawn',
          detail: 'an inline image in the glyph procedures of font 100 0 R is not drawn: its JPXDecode filter is not decoded',
        },
      ],
    });
  });

  it('draws a shading with no object number that sh paints in a Type 3 glyph, with no warning to name it by', () => {
    const page = render(glyphPage('/Sh0 sh', `/Shading<<${SHADING}>>`, UNREADABLE_FONTS, [BROKEN], ''));
    expect({ pixels: pixels(page), warnings: page.warnings }).toStrictEqual({ pixels: RED, warnings: [] });
  });

  it('names the font by its reference alone for a soft mask with no group in a Type 3 glyph, and draws the paint under it', () => {
    const page = render(glyphPage('/Sm gs 1 0 0 rg', '/ExtGState<</Sm<</SMask<</S/Luminosity>>>>>>', UNREADABLE_FONTS, [BROKEN]));
    expect({ pixels: pixels(page), warnings: page.warnings }).toStrictEqual({
      pixels: RED,
      warnings: [
        {
          kind: 'transparency-approximated',
          detail: 'a soft mask with no group is not applied in the glyph procedures of font 100 0 R, and the paints under it are drawn unmasked',
        },
      ],
    });
  });
});

// How many names of more than 256 bytes are decoded while a page fills itself red `fills` times in what `resources` and `paint` choose, with the page's pixels and warnings.
const drawn = (paint: string, resources: string, objects: ReadonlyArray<TestObject>, fills: number) => {
  const document = loadDocument(
    textPdfBytes({ pages: [{ content: `${paint} ${'0 0 4 3 re f '.repeat(fills)}`, resources, entries: '/CropBox[0 0 4 3]' }], objects }),
  );
  using spell = vi.spyOn(String, 'fromCharCode');
  const page = renderPage(document, 0, { size: PPI_72 });
  return { long: spell.mock.calls.filter(bytes => bytes.length > 256).length, shown: shown(page) };
};

describe('a long resource name', () => {
  const NAME = 'N'.repeat(5000);
  const TILING: TestObject = {
    number: 100,
    body: streamBody('/PatternType 1/PaintType 1/TilingType 1/BBox[0 0 1 1]/XStep 1/YStep 1/Resources<<>>', '1 0 0 rg 0 0 1 1 re f'),
  };
  const SHADED: TestObject = {
    number: 100,
    body: '<</PatternType 2/Shading<</ShadingType 2/ColorSpace/DeviceRGB/Coords[0 0 1 0]/Extend[true true]/Function<</FunctionType 2/Domain[0 1]/C0[1 0 0]/C1[1 0 0]/N 1>>>>>>',
  };

  it.each([
    { kind: 'colour space', paint: `/${NAME} cs 1 0 0 sc`, resources: `/ColorSpace<</${NAME}/DeviceRGB>>`, objects: [] },
    { kind: 'tiling pattern', paint: `/Pattern cs /${NAME} scn`, resources: `/Pattern<</${NAME} 100 0 R>>`, objects: [TILING] },
    { kind: 'shading pattern', paint: `/Pattern cs /${NAME} scn`, resources: `/Pattern<</${NAME} 100 0 R>>`, objects: [SHADED] },
  ])('of a $kind is decoded no more often for twenty fills than for two, where none is warned of', ({ paint, resources, objects }) => {
    const two = drawn(paint, resources, objects, 2);
    const twenty = drawn(paint, resources, objects, 20);
    expect([two.shown, twenty.shown, twenty.long]).toStrictEqual([{ pixels: RED, warnings: [] }, { pixels: RED, warnings: [] }, two.long]);
  });

  // A page that selects a direct dictionary, whose read is not kept, `states` times.
  const blended = (states: number) =>
    drawn(
      `1 0 0 rg ${'/GS0 gs '.repeat(states)}`,
      '/ExtGState 100 0 R',
      [
        { number: 100, body: '<</GS0<</BM 101 0 R>>>>' },
        { number: 101, body: `/${NAME}` },
      ],
      1,
    );

  it('of a blend mode is decoded no more often for twenty gs operators than for two', () => {
    const two = blended(2);
    const twenty = blended(20);
    expect([two.shown.pixels, twenty.shown, twenty.long]).toStrictEqual([RED, two.shown, two.long]);
  });

  it('of a font that cannot be drawn is decoded no more often for twenty strings than for two', () => {
    const FONT: TestObject = { number: 100, body: `<</Type/Font/Subtype/TrueType/BaseFont/${NAME}/FirstChar 97/LastChar 97/Widths[1000]>>` };
    const strings = (count: number) => drawn(`BT /F0 4 Tf ${'(a) Tj '.repeat(count)}ET`, '/Font<</F0 100 0 R>>', [FONT], 0);
    const two = strings(2);
    const twenty = strings(20);
    expect([two.shown.warnings, twenty.shown.warnings, twenty.long]).toStrictEqual([
      [{ kind: 'font-not-drawn', detail: NAME.slice(0, 256) }],
      two.shown.warnings,
      two.long,
    ]);
  });

  it('is quoted by its first 256 bytes in the detail of a warning, which is cut to 256 characters', () => {
    const { shown: page } = drawn(`/${NAME} cs 1 0 0 sc`, `/ColorSpace<</${NAME}[/ICCBased 103 0 R]>>`, [UNUSABLE_PROFILE], 1);
    expect(page).toStrictEqual({ pixels: RED, warnings: [{ kind: 'icc-profile-unusable', detail: `colour space /${NAME}`.slice(0, 256) }] });
  });
});
