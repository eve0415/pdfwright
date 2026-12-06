import type { TestObject } from '../../testing/pdfBuilder.ts';
import type { RenderedPage } from '../renderPage.ts';

import { describe, expect, it } from 'vitest';

import { createBudget } from '../../document/budget.ts';
import { loadDocument } from '../../document/loadDocument.ts';
import { streamBody } from '../../testing/pdfBuilder.ts';
import { textPdfBytes } from '../../testing/textPdf.ts';
import { renderPage } from '../renderPage.ts';

const PPI_72 = { kind: 'resolution', pixelsPerInch: 72 } as const;

// A Type 3 font, object 100, selected by the Font entry of a graphics state rather than by a Font resource, whose glyph a fills its 1,000 units square in the colour `paint` sets, with `resources` as the font's ColorSpace and Pattern resources; at 4 points it covers the 4 by 3 page. The page's Font entry is `font`.
const glyphPage = (paint: string, resources: string, font: string, objects: ReadonlyArray<TestObject> = []): Uint8Array =>
  textPdfBytes({
    pages: [{ content: 'BT /GS0 gs (a) Tj ET', resources: `/ExtGState<</GS0<</Font[100 0 R 4]>>>>${font}`, entries: '/CropBox[0 0 4 3]' }],
    objects: [
      {
        number: 100,
        body: `<</Type/Font/Subtype/Type3/FontBBox[0 0 1000 1000]/FontMatrix[0.001 0 0 0.001 0 0]/CharProcs<</a 101 0 R>>/Encoding<</Type/Encoding/Differences[97/a]>>/FirstChar 97/LastChar 97/Widths[1000]/Resources<<${resources}>>>>`,
      },
      { number: 101, body: streamBody('', `1000 0 d0 ${paint} 0 0 1000 1000 re f`) },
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
const spent = (font: string): number => {
  const document = loadDocument(glyphPage('/CS0 cs 1 0 0 sc', '/ColorSpace<</CS0/DeviceRGB>>', font, [LARGE_FONTS]));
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
    const pattern =
      '/Pattern<</P0<</PatternType 2/Shading<</ShadingType 2/ColorSpace/DeviceRGB/Coords[0 0 1 0]/Function<</FunctionType 2/Domain[0 1]/C0[1 0 0]/C1[1 0 0]/N 1>>>>>>>>';
    const page = render(glyphPage('/Pattern cs /P0 scn', pattern, UNREADABLE_FONTS, [BROKEN]));
    expect({ pixels: pixels(page), warnings: page.warnings }).toStrictEqual({
      pixels: RED,
      warnings: [
        {
          kind: 'shading-approximated',
          detail: 'the shading pattern /P0, which has no object number, in the glyph procedures of font 100 0 R is drawn in one flat colour',
        },
      ],
    });
  });
});
