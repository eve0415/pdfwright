import type { Rgba } from '../../testing/imagePage.ts';
import type { RenderWarning } from '../page/renderWarnings.ts';

import { describe, expect, it } from 'vitest';

import { loadDocument } from '../../document/loadDocument.ts';
import { deflateZlib } from '../../flate/deflate.ts';
import { PdfDictionaryEntries } from '../../object/pdfDictionaryEntries.ts';
import { pdfName, pdfReference } from '../../object/pdfObject.ts';
import { CLEAR, grey, imageObject, PLACEHOLDER, renderImagePage, rgbaRows, streamObject } from '../../testing/imagePage.ts';
import { buildPdf, latin1Bytes, latin1Text, streamBody } from '../../testing/pdfBuilder.ts';
import { textPdfBytes } from '../../testing/textPdf.ts';
import { renderPage } from '../renderPage.ts';

const PPI_72 = { kind: 'resolution', pixelsPerInch: 72 } as const;

// The page box is 8 by 6 points, so one point is one pixel and device row r covers the page's y from 5 - r to 6 - r.
const render = (content: string) =>
  renderPage(
    loadDocument(
      textPdfBytes({
        pages: [
          {
            content,
            resources: '/XObject<</Im1 100 0 R/Im2 101 0 R/Mk 102 0 R/Fm1 103 0 R>>/ExtGState<</Faint<</ca 0.3/CA 0.6>>>>',
            entries: '/CropBox[0 0 8 6]',
          },
        ],
        // The interpreter never reads the data of an image, so these streams are not JPEG 2000 codestreams.
        objects: [
          { number: 100, body: streamBody('/Type/XObject/Subtype/Image/Width 1/Height 1/ColorSpace/DeviceGray/BitsPerComponent 8/Filter/JPXDecode', 'zzzz') },
          { number: 101, body: streamBody('/Type/XObject/Subtype/Image/Width 1/Height 1/ColorSpace/DeviceGray/BitsPerComponent 8/Filter/JPXDecode', 'yyyy') },
          { number: 102, body: streamBody('/Type/XObject/Subtype/Image/Width 1/Height 1/ImageMask true/BitsPerComponent 1/Filter/JPXDecode', 'xxxx') },
          {
            number: 103,
            body: streamBody(
              '/Type/XObject/Subtype/Form/BBox[0 0 8 6]',
              'BI /W 1 /H 1 /BPC 8 /CS /G /F /JPXDecode ID zzzz EI 1 0 0 1 2 0 cm BI /W 1 /H 1 /BPC 8 /CS /G /F /JPXDecode ID zzzz EI',
            ),
          },
        ],
      }),
    ),
    0,
    { size: PPI_72 },
  );

const INLINE = 'BI /W 1 /H 1 /BPC 8 /CS /G /F /JPXDecode ID zzzz EI';
const INLINE_MASK = 'BI /W 1 /H 1 /IM true /BPC 1 /F /JPXDecode ID zzzz EI';

// The warning of an image XObject, named as the details name it.
const imageWarning = (name: string): RenderWarning => ({
  kind: 'image-not-drawn',
  detail: `image ${name} is not drawn: its JPXDecode filter is not decoded`,
});

// The warning of the inline images of one content stream.
const inlineWarning = (stream: string): RenderWarning => ({
  kind: 'image-not-drawn',
  detail: `an inline image in ${stream} is not drawn: its JPXDecode filter is not decoded`,
});

const IMAGES = [
  ['an image XObject', '/Im1 Do'],
  ['an inline image', INLINE],
] as const;

const MASKS = [
  ['an image mask XObject', '/Mk Do'],
  ['an inline image mask', INLINE_MASK],
] as const;

// Over white paper with alpha 255, a pixel of coverage c (0 to 255) is 255 - 127 × c / 255 rounded, since the placeholder is 128 on a backdrop of 255.
// Over black with alpha 77, a pixel of full coverage is 128 × 77 / 255 = 38.65, which is 39.
const symbols = new Map([
  ['.', [255, 255, 255, 255]],
  // Coverage 255: 255 - 127 = 128.
  ['G', [128, 128, 128, 255]],
  ['#', [0, 0, 0, 255]],
  ['M', [39, 39, 39, 255]],
  // Red over black with alpha 77: 255 × 77 / 255 = 77 in red, 0 in green and blue.
  ['R', [77, 0, 0, 255]],
  ['r', [255, 0, 0, 255]],
]);

// One letter for each pixel, rows top to bottom.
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

const notDrawn = (count: number): Array<{ readonly kind: string; readonly detail: unknown }> => {
  const detail: unknown = expect.stringContaining('its JPXDecode filter is not decoded');
  return Array.from({ length: count }, () => ({ kind: 'image-not-drawn', detail }));
};

describe('placeholder geometry', () => {
  describe.each(IMAGES)('%s', (_name, draw) => {
    it('fills the unit square under a quarter-turn matrix inside a clip that cuts it', () => {
      // ISO 32000-1:2008, 8.9.4: 0 2 -3 0 5 1 sends (x, y) to (5 - 3y, 1 + 2x), so the unit square is the rectangle from x 2 to 5 and y 1 to 3.
      // The device matrix turns y down from 6, so that is device x 2 to 5 and device y 3 to 5: rows 3 and 4, columns 2 to 4.
      // The clip is x 3 to 8, so columns 3 and 4 stay and column 2 is cut away.
      const page = render(`q 3 0 5 6 re W n 0 2 -3 0 5 1 cm ${draw} Q`);
      expect([...page.rgba]).toStrictEqual(
        grid(
          //
          '........',
          '........',
          '........',
          '...GG...',
          '...GG...',
          '........',
        ),
      );
      expect(page.warnings).toStrictEqual(notDrawn(1));
    });

    it('fills a mirrored square the same way, by the nonzero rule', () => {
      // -3 0 0 2 6 1 sends (x, y) to (6 - 3x, 1 + 2y): the rectangle from x 3 to 6 and y 1 to 3, traversed the opposite way round, so device columns 3 to 5, rows 3 and 4.
      const page = render(`-3 0 0 2 6 1 cm ${draw}`);
      expect([...page.rgba]).toStrictEqual(
        grid(
          //
          '........',
          '........',
          '........',
          '...GGG..',
          '...GGG..',
          '........',
        ),
      );
    });

    it('paints the pixels of a skewed parallelogram whose centres it covers, inside a clip that cuts it', () => {
      // ISO 32000-1:2008, 10.6.4: only the pixels whose centres lie within the image's region are painted, with no averaging over the pixel's area.
      // 3 0 1 2 1 1 sends (x, y) to (1 + 3x + y, 1 + 2y): the corners (1, 1), (4, 1), (5, 3) and (2, 3), with sides x = 1 + (y - 1) / 2 and x = 4 + (y - 1) / 2.
      // Device row 4 has its centres at page y 1.5, where the sides are at x 1.25 and 4.25: the centres x 1.5, 2.5 and 3.5 of columns 1 to 3 lie inside.
      // Device row 3 has its centres at page y 2.5, where the sides are at x 1.75 and 4.75: columns 2 to 4.
      // The clip is x 2 to 5, which removes column 1.
      const page = render(`q 2 0 3 6 re W n 3 0 1 2 1 1 cm ${draw} Q`);
      expect([...page.rgba]).toStrictEqual(
        grid(
          //
          '........',
          '........',
          '........',
          '..GGG...',
          '..GG....',
          '........',
        ),
      );
    });

    it('paints the centres on a left or top side of a rectangle turned an eighth of a turn, and not those on a right or bottom side', () => {
      // 2 2 -1 1 3 1 sends (x, y) to (3 + 2x - y, 1 + 2x + y): the corners (3, 1), (5, 3), (4, 4) and (2, 2), a rectangle of area 4 whose sides run along y = x - 2, x + y = 8, y = x and x + y = 4.
      // The pixel centres (cx + 0.5, cy + 0.5) of the page: (3.5, 2.5) lies inside, and six lie on a side. On the device grid, whose rows run downwards, y = x and x + y = 4 are the rectangle's left sides and y = x - 2 and x + y = 8 its right sides.
      // So (2.5, 1.5) on x + y = 4, (2.5, 2.5) on y = x and (3.5, 3.5) on y = x are painted, and (3.5, 1.5) on y = x - 2, (4.5, 2.5) on y = x - 2 and (4.5, 3.5) on x + y = 8 are not: 4 pixels, the area.
      // Device rows are 5 - cy, so cy 3, 2 and 1 are rows 2, 3 and 4.
      const page = render(`2 2 -1 1 3 1 cm ${draw}`);
      expect([...page.rgba]).toStrictEqual(
        grid(
          //
          '........',
          '........',
          '...G....',
          '..GG....',
          '..G.....',
          '........',
        ),
      );
    });
  });

  describe.each(MASKS)('%s', (_name, draw) => {
    it('is the grey placeholder at the fill alpha, not the fill colour', () => {
      // The page is black, the fill colour red, and ca 0.3 with CA 0.6: the placeholder is grey 128 at the fill alpha round(0.3 × 255) = 77, so the pixel is 128 × 77 / 255 = 38.65, which is 39, in all three channels.
      // The stroke alpha 0.6 is not used (it would give 77), nor is the fill colour: 1 0 0 would show red.
      // 2 0 0 3 3 1 cm is the rectangle from x 3 to 5 and y 1 to 4: columns 3 and 4, device rows 2 to 4.
      const page = render(`0 g 0 0 8 6 re f 1 0 0 rg /Faint gs q 2 0 0 3 3 1 cm ${draw} Q`);
      expect([...page.rgba]).toStrictEqual(
        grid(
          //
          '########',
          '########',
          '###MM###',
          '###MM###',
          '###MM###',
          '########',
        ),
      );
      expect(page.warnings).toStrictEqual(notDrawn(1));
    });
  });
});

// A stencil mask of one sample, 0 where it paints (ISO 32000-1:2008, 8.9.6.2): the byte 'x' is 0x78, whose first bit is 0.
const STENCILS = [
  ['an image mask XObject', '/Mk Do'],
  ['an inline image mask', 'BI /W 1 /H 1 /IM true /BPC 1 ID x EI'],
] as const;

// The fill colours of a stencil mask that need resolving: a coloured tiling pattern, drawn in one flat grey with a warning; an uncoloured one, drawn in the colour scn gives it; a shading pattern whose shading cannot be read; and a shading pattern whose Function names itself.
const renderStencil = (content: string) =>
  renderPage(
    loadDocument(
      textPdfBytes({
        pages: [
          {
            content,
            resources:
              '/XObject<</Mk 102 0 R>>/ColorSpace<</Cs1[/Pattern/DeviceRGB]>>/ExtGState<</Faint<</ca 0.3/CA 0.6>>>>/Pattern<</Tile 110 0 R/Unreadable 111 0 R/Cyclic 113 0 R/Plain 116 0 R>>',
            entries: '/CropBox[0 0 8 6]',
          },
        ],
        objects: [
          { number: 102, body: streamBody('/Type/XObject/Subtype/Image/Width 1/Height 1/ImageMask true/BitsPerComponent 1', 'x') },
          { number: 110, body: streamBody('/PatternType 1/PaintType 1/TilingType 1/BBox[0 0 1 1]/XStep 1/YStep 1/Resources<<>>', '0 g 0 0 1 1 re f') },
          { number: 111, body: '<</PatternType 2/Shading 112 0 R>>' },
          { number: 112, body: '<</ShadingType 9/ColorSpace/DeviceGray>>' },
          { number: 113, body: '<</PatternType 2/Shading 114 0 R>>' },
          { number: 114, body: '<</ShadingType 2/ColorSpace/DeviceGray/Coords[0 0 8 0]/Function 115 0 R>>' },
          { number: 115, body: '<</FunctionType 3/Domain[0 1]/Functions[115 0 R]/Bounds[]/Encode[0 1]>>' },
          { number: 116, body: streamBody('/PatternType 1/PaintType 2/TilingType 1/BBox[0 0 1 1]/XStep 1/YStep 1/Resources<<>>', '0 0 1 1 re f') },
        ],
      }),
    ),
    0,
    { size: PPI_72 },
  );

describe('stencil mask fill colour', () => {
  // 2 0 0 3 3 1 cm is the rectangle from x 3 to 5 and y 1 to 4: columns 3 and 4, device rows 2 to 4.
  // The mask is one sample that paints, so it covers its whole rectangle with the fill colour, and every pixel is that colour over the backdrop at the paint's alpha.
  describe.each(STENCILS)('%s', (_name, draw) => {
    it('paints its fill colour at the fill alpha over the backdrop', () => {
      // The page is black and the fill colour red under ca 0.3 and CA 0.6: the fill alpha is round(0.3 × 255) = 77, so each channel is the colour times 77 / 255 over black: red is 255 × 77 / 255 = 77, green and blue 0.
      // The stroke alpha 0.6 would give 153, and the grey placeholder 128 × 77 / 255 = 39 in every channel.
      const page = renderStencil(`0 g 0 0 8 6 re f 1 0 0 rg /Faint gs q 2 0 0 3 3 1 cm ${draw} Q`);
      expect([...page.rgba]).toStrictEqual(
        grid(
          //
          '########',
          '########',
          '###RR###',
          '###RR###',
          '###RR###',
          '########',
        ),
      );
      expect(page.warnings).toStrictEqual([]);
    });

    it('paints the flat grey of a coloured tiling pattern with the pattern warning alone', () => {
      // A stencil mask painted in a coloured tiling pattern is drawn in sRGB 128 128 128 whatever the cell holds, which is black here.
      const page = renderStencil(`/Pattern cs /Tile scn q 2 0 0 3 3 1 cm ${draw} Q`);
      expect([...page.rgba]).toStrictEqual(
        grid(
          //
          '........',
          '........',
          '...GG...',
          '...GG...',
          '...GG...',
          '........',
        ),
      );
      expect(page.warnings).toStrictEqual([
        { kind: 'pattern-approximated', detail: 'the tiling pattern /Tile (110 0 R) is drawn in one flat colour where it fills a stencil mask' },
      ]);
    });

    it('paints the colour scn gives an uncoloured tiling pattern, not the grey of a coloured one', () => {
      // The pattern cell holds a black square, and the colour 1 0 0 in the pattern's base space DeviceRGB is red.
      const page = renderStencil(`/Cs1 cs 1 0 0 /Plain scn q 2 0 0 3 3 1 cm ${draw} Q`);
      expect([...page.rgba]).toStrictEqual(
        grid(
          //
          '........',
          '........',
          '...rr...',
          '...rr...',
          '...rr...',
          '........',
        ),
      );
      expect(page.warnings).toStrictEqual([
        { kind: 'pattern-approximated', detail: 'the tiling pattern /Plain (116 0 R) is drawn in one flat colour where it fills a stencil mask' },
      ]);
    });

    it.each([
      ['Unreadable', 'the ShadingType is not 1 to 7', undefined],
      ['Cyclic', 'PDF function refers to itself', 'function-cycle'],
    ] as const)('draws nothing, with the resolver warnings alone, under the %s pattern, whose colour cannot be resolved', (pattern, why, reason) => {
      const page = renderStencil(`/Pattern cs /${pattern} scn q 2 0 0 3 3 1 cm ${draw} Q`);
      expect([...page.rgba]).toStrictEqual(grid('........', '........', '........', '........', '........', '........'));
      expect(page.warnings).toStrictEqual([
        reason === undefined
          ? { kind: 'paint-not-drawn', detail: `paint 0 is not drawn: ${why}` }
          : { kind: 'paint-not-drawn', detail: `paint 0 is not drawn: ${why}`, reason },
      ]);
    });
  });

  it('warns of the tiling pattern for a mask it is drawn flat in, and not for a path it fills with its cell', () => {
    const page = renderStencil('/Pattern cs /Tile scn q 2 0 0 3 3 1 cm /Mk Do Q 0 0 1 1 re f');
    expect(page.warnings).toStrictEqual([
      { kind: 'pattern-approximated', detail: 'the tiling pattern /Tile (110 0 R) is drawn in one flat colour where it fills a stencil mask' },
    ]);
  });
});

describe('warnings', () => {
  it('warns once for an image XObject drawn three times', () => {
    const page = render('q /Im1 Do Q q 1 0 0 1 2 0 cm /Im1 Do Q q 1 0 0 1 4 0 cm /Im1 Do Q');
    expect([...page.rgba]).toStrictEqual(
      grid(
        //
        '........',
        '........',
        '........',
        '........',
        '........',
        'G.G.G...',
      ),
    );
    expect(page.warnings).toStrictEqual([imageWarning('/Im1 (100 0 R)')]);
  });

  it('warns once for each of two image XObjects, each named by its resource name and reference', () => {
    const page = render('/Im1 Do 1 0 0 1 2 0 cm /Im2 Do 1 0 0 1 2 0 cm /Im1 Do');
    expect([...page.rgba]).toStrictEqual(
      grid(
        //
        '........',
        '........',
        '........',
        '........',
        '........',
        'G.G.G...',
      ),
    );
    expect(page.warnings).toStrictEqual([imageWarning('/Im1 (100 0 R)'), imageWarning('/Im2 (101 0 R)')]);
  });

  it('warns once for each of an image and an image mask drawn from separate XObjects', () => {
    const page = render('/Im1 Do 1 0 0 1 2 0 cm /Mk Do 1 0 0 1 2 0 cm /Mk Do /Im1 Do');
    expect([...page.rgba]).toStrictEqual(
      grid(
        //
        '........',
        '........',
        '........',
        '........',
        '........',
        'G.G.G...',
      ),
    );
    expect(page.warnings).toStrictEqual([imageWarning('/Im1 (100 0 R)'), imageWarning('/Mk (102 0 R)')]);
  });

  it('warns once for one inline image', () => {
    const page = render(`1 0 0 1 3 2 cm ${INLINE}`);
    expect([...page.rgba]).toStrictEqual(
      grid(
        //
        '........',
        '........',
        '........',
        '...G....',
        '........',
        '........',
      ),
    );
    expect(page.warnings).toStrictEqual([inlineWarning("the page's content")]);
  });

  it('warns once for the several inline images of one content stream', () => {
    // An inline image has no identity beyond its place in the content, so the inline images of one stream are one subject.
    const page = render(`${INLINE} 1 0 0 1 2 0 cm ${INLINE} 1 0 0 1 2 0 cm ${INLINE}`);
    expect([...page.rgba]).toStrictEqual(
      grid(
        //
        '........',
        '........',
        '........',
        '........',
        '........',
        'G.G.G...',
      ),
    );
    expect(page.warnings).toStrictEqual([inlineWarning("the page's content")]);
  });

  it('warns once for the inline image masks of one content stream', () => {
    const page = render(`${INLINE_MASK} 1 0 0 1 2 0 cm ${INLINE_MASK}`);
    expect(page.warnings).toStrictEqual([inlineWarning("the page's content")]);
  });

  it('names an image by the name its resources give it when the page is drawn again after they change', () => {
    const document = loadDocument(
      textPdfBytes({
        pages: [{ content: '/Im1 Do /Im9 Do', resources: '/XObject 50 0 R', entries: '/CropBox[0 0 8 6]' }],
        objects: [
          { number: 50, body: '<</Im1 100 0 R>>' },
          { number: 100, body: streamBody('/Type/XObject/Subtype/Image/Width 1/Height 1/ColorSpace/DeviceGray/BitsPerComponent 8/Filter/JPXDecode', 'zzzz') },
        ],
      }),
    );
    const before = renderPage(document, 0, { size: PPI_72 }).warnings.filter(({ kind }) => kind === 'image-not-drawn');
    document.set(pdfReference(50, 0), { kind: 'dictionary', entries: new PdfDictionaryEntries([[pdfName('Im9').bytes, pdfReference(100, 0)]]) });
    const after = renderPage(document, 0, { size: PPI_72 }).warnings.filter(({ kind }) => kind === 'image-not-drawn');
    expect([before, after]).toStrictEqual([[imageWarning('/Im1 (100 0 R)')], [imageWarning('/Im9 (100 0 R)')]]);
  });

  it('names the appearance of an annotation that holds inline images, and a form it draws by the name its own resources give it', () => {
    const document = loadDocument(
      textPdfBytes({
        pages: [{ content: '', entries: '/CropBox[0 0 8 6]/Annots[100 0 R]' }],
        objects: [
          { number: 100, body: '<</Type/Annot/Subtype/Square/Rect[0 0 8 6]/F 4/AP<</N 101 0 R>>>>' },
          { number: 101, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 8 6]/Resources<</XObject<</Fm2 102 0 R>>>>', `${INLINE} /Fm2 Do`) },
          { number: 102, body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 8 6]', INLINE) },
        ],
      }),
    );
    expect(renderPage(document, 0, { size: PPI_72 }).warnings).toStrictEqual([
      inlineWarning('the appearance of annotation 0'),
      inlineWarning('form /Fm2 (102 0 R)'),
    ]);
  });

  it('warns once for the inline images of each content stream, naming the form that holds them', () => {
    const page = render(`${INLINE} /Fm1 Do ${INLINE} /Fm1 Do`);
    expect(page.warnings).toStrictEqual([inlineWarning("the page's content"), inlineWarning('form /Fm1 (103 0 R)')]);
  });

  it('warns of each entry an inline image ignores as written when the stream that holds it has a name longer than a warning keeps', () => {
    // The direct Type 3 font /F followed by 126 x's is keyed by its name in hex, 254 characters, so the subject naming its glyph procedures passes the 256 code points a warning keeps; its d0 glyph draws a grey inline image whose Decode has 4 numbers and whose colour key Mask has 4, each ignored, and then drawn as the placeholder, since 3 data bytes are missing.
    const name = `F${'x'.repeat(126)}`;
    const font =
      '<</Type/Font/Subtype/Type3/FontBBox[0 0 1000 1000]/FontMatrix[0.001 0 0 0.001 0 0]/CharProcs<</a 101 0 R>>/Encoding<</Type/Encoding/Differences[97/a]>>/FirstChar 97/LastChar 97/Widths[1000]>>';
    const document = loadDocument(
      textPdfBytes({
        pages: [{ content: `BT /${name} 2 Tf (a) Tj ET`, resources: `/Font<</${name} ${font}>>`, entries: '/CropBox[0 0 2 2]' }],
        objects: [
          { number: 101, body: streamBody('', '1000 0 d0 q 1000 0 0 1000 0 0 cm BI /W 2 /H 2 /CS /G /BPC 8 /F /AHx /D [0 1 0 1] /Mask [0 0 0 0] ID 80> EI Q') },
        ],
      }),
    );
    // A detail is cut to its first 256 code points.
    const damaged = (why: string): RenderWarning => ({
      kind: 'image-damaged',
      detail: `an inline image in the glyph procedures of font /${name} is damaged: ${why}`.slice(0, 256),
    });
    const page = renderPage(document, 0, { size: PPI_72 });
    expect(page.warnings).toStrictEqual([
      damaged('its Decode array is not two numbers for each colour component, so the default Decode is used'),
      damaged('its colour key Mask is not two numbers for each colour component, so it is ignored'),
      { ...damaged('the data ends at row 0'), reason: 'image-truncated' },
    ]);
  });
});

// A grey image /Im1 of `height` rows whose data holds only its first row, the sample 77, with no filter, drawn by `content` on a page 1 point wide and `pages` tall at 72 pixels per inch on a transparent background.
const drawFirstRow = (height: number, pages: number, content: string) =>
  renderImagePage({
    width: 1,
    height: pages,
    content,
    objects: [imageObject(100, `/Width 1/Height ${String(height)}/ColorSpace/DeviceGray/BitsPerComponent 8`, Uint8Array.of(77))],
  });

describe('data that ends after its first row', () => {
  const detail: unknown = expect.stringMatching(/^image \/Im1 \(100 0 R\) is damaged: the rows after its damage are not drawn: /u);
  const DAMAGED = { kind: 'image-damaged', detail, reason: 'image-truncated' };

  it('draws the one row read and leaves the row after it undrawn, rather than the placeholder', () => {
    // A 1 by 2 image drawn at its size: row 0 is read and drawn, and the data ends at row 1, which stays transparent.
    const page = drawFirstRow(2, 2, '1 0 0 2 0 0 cm /Im1 Do');
    expect([...page.rgba]).toStrictEqual(rgbaRows([grey(77)], [CLEAR]));
    expect(page.warnings).toStrictEqual([DAMAGED]);
  });

  it('spreads the one row read over the whole cell of a reduced image', () => {
    // A 1 by 4 image drawn into one pixel, so one cell takes all four rows: the data ends at row 1, so the cell holds one row of four, alpha 255 / 4 = 63.75 → 64, in the colour of that row.
    const page = drawFirstRow(4, 1, '1 0 0 1 0 0 cm /Im1 Do');
    expect([...page.rgba]).toStrictEqual(rgbaRows([[77, 77, 77, 64]]));
    expect(page.warnings).toStrictEqual([DAMAGED]);
  });
});

// A calculator function that pops one value more than its inputs (ISO 32000-1:2008, 7.10.5), so that every evaluation fails with calculator-stack-underflow and the colour takes the minimum of each DeviceRGB component, black, with one tint-transform-failed warning.
const failing = (inputs: number) =>
  streamObject(
    101,
    `/FunctionType 4/Domain[${Array.from({ length: inputs }, () => '0 1').join(' ')}]/Range[0 1 0 1 0 1]`,
    new TextEncoder().encode(`{${' pop'.repeat(inputs + 1)} 0 0 0}`),
  );
const BLACK = [0, 0, 0, 255] as const;
const kinds = (page: { readonly warnings: ReadonlyArray<{ readonly kind: string; readonly reason?: string }> }) =>
  page.warnings.map(({ kind, reason }) => [kind, reason]);

describe("the order of an image's warnings and its colour space's", () => {
  it('reports a tint transform that fails as the converter of one component is built before the damage that leaves no row of the image read', () => {
    // The converter of a Separation image of 8 bits converts the 256 codes as it is built, before the first row is read; the data holds no row, so the image is drawn as the placeholder.
    const page = renderImagePage({
      width: 2,
      height: 1,
      content: '2 0 0 1 0 0 cm /Im1 Do',
      objects: [imageObject(100, '/Width 2/Height 1/ColorSpace[/Separation/Spot/DeviceRGB 101 0 R]/BitsPerComponent 8', new Uint8Array(0)), failing(1)],
    });
    expect({ rgba: [...page.rgba], warnings: kinds(page) }).toStrictEqual({
      rgba: rgbaRows([PLACEHOLDER, PLACEHOLDER]),
      warnings: [
        ['tint-transform-failed', 'calculator-stack-underflow'],
        ['image-damaged', 'image-truncated'],
      ],
    });
  });

  it("reports a tint transform that fails on a row's colours before the damage after that row", () => {
    // A DeviceN image of two colorants converts each colour of its rows as they are read; the data holds row 0 of 2, so row 0 is drawn black and row 1 is left undrawn.
    const page = renderImagePage({
      width: 2,
      height: 2,
      content: '2 0 0 2 0 0 cm /Im1 Do',
      objects: [
        imageObject(100, '/Width 2/Height 2/ColorSpace[/DeviceN[/A/B]/DeviceRGB 101 0 R]/BitsPerComponent 8', Uint8Array.of(40, 90, 200, 10)),
        failing(2),
      ],
    });
    expect({ rgba: [...page.rgba], warnings: kinds(page) }).toStrictEqual({
      rgba: rgbaRows([BLACK, BLACK], [CLEAR, CLEAR]),
      warnings: [
        ['tint-transform-failed', 'calculator-stack-underflow'],
        ['image-damaged', 'image-truncated'],
      ],
    });
  });
});

describe('samples at the boundary between two cells', () => {
  it('takes the sample on the device right of a pixel centre that lies on the boundary, however far from the page the image extends', () => {
    // A 2 by 1 image 36,028,798 points wide, its boundary between the red and the blue sample at x = 0.5, the centre of the one pixel: the products of the matrix are rounded at 2^-3, so only the boundary's tolerance decides the pixel, which takes the sample on its right.
    const page = renderImagePage({
      width: 1,
      height: 1,
      content: 'q 36028798 0 0 1 -18014398.5 0 cm /Im1 Do Q',
      objects: [imageObject(100, '/Width 2/Height 1/ColorSpace/DeviceRGB/BitsPerComponent 8', Uint8Array.of(255, 0, 0, 0, 0, 255))],
    });
    expect([...page.rgba]).toStrictEqual(rgbaRows([[0, 0, 255, 255]]));
    expect(page.warnings).toStrictEqual([]);
  });
});

describe('an image drawn under a matrix that maps the unit square to a point', () => {
  it('skips the paint with paint-not-drawn and draws what follows it', () => {
    const page = renderImagePage({
      width: 4,
      height: 4,
      content: 'q 0 0 0 0 1 1 cm /Im1 Do Q 0 0 1 rg 2 2 1 1 re f',
      objects: [imageObject(100, '/Width 1/Height 1/ColorSpace/DeviceGray/BitsPerComponent 8', Uint8Array.of(77))],
    });
    expect(page.warnings.map(({ kind, reason }) => [kind, reason])).toStrictEqual([['paint-not-drawn', undefined]]);
    expect(page.warnings[0]?.detail).toMatch(/^paint 0 is not drawn: /u);
    const BLUE: Rgba = [0, 0, 255, 255];
    expect([...page.rgba]).toStrictEqual(
      rgbaRows([CLEAR, CLEAR, CLEAR, CLEAR], [CLEAR, CLEAR, BLUE, CLEAR], [CLEAR, CLEAR, CLEAR, CLEAR], [CLEAR, CLEAR, CLEAR, CLEAR]),
    );
  });
});

describe('an image whose loaded segment is detached', () => {
  it('draws it as damaged, with the reason of the InvalidArgumentError the read throws', () => {
    // The image's object starts its own segment, so detaching that segment after a first render, which parsed the page, its content and the image's dictionary, leaves only the image's data to read from it.
    const pdf = buildPdf([
      {
        xref: 'classic',
        objects: [
          { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
          { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
          { number: 3, body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 10 10]/Resources<</XObject<</Im1 6 0 R>>>>/Contents 5 0 R>>' },
          { number: 5, body: streamBody('', '10 0 0 10 0 0 cm /Im1 Do') },
          { number: 6, body: streamBody('/Type/XObject/Subtype/Image/Width 2/Height 2/ColorSpace/DeviceRGB/BitsPerComponent 8', 'ÿ\u0000\u0000'.repeat(4)) },
        ],
        trailer: '/Root 1 0 R',
      },
    ]);
    const at = pdf.offsets.get(6) ?? 0;
    const image = pdf.bytes.slice(at);
    const document = loadDocument([pdf.bytes.slice(0, at), image]);
    expect(renderPage(document, 0, { size: PPI_72 }).warnings).toStrictEqual([]);
    image.buffer.transfer();
    expect(renderPage(document, 0, { size: PPI_72 }).warnings).toStrictEqual([
      {
        kind: 'image-damaged',
        detail: 'image /Im1 (6 0 R) is damaged: an input buffer was detached or resized below the retained byte range',
        reason: 'detached-input',
      },
    ]);
  });
});

describe('where the data of an inline image ends', () => {
  const RED: Rgba = [255, 0, 0, 255];
  // 7.4.3 to 7.4.5, 7.2.2 and 8.9.7: each image holds the EI that ends it only after its last sample, and Ghostscript 10.05.1, MuPDF 1.25.1 and Poppler 25.03 paint the pixel after it.
  it.each([
    [
      'Flate data that stores EI and printable samples',
      '/W 21 /CS /G /F /Fl',
      `${latin1Text(deflateZlib(latin1Bytes('AEI ABCDEFGHIJKLMNOPQ'), { level: 0 }))}\nEI Q`,
      grey(0x41),
    ],
    ['run-length data that holds EI and printable samples', '/W 21 /CS /G /F /RL', '\u0014AEI ABCDEFGHIJKLMNOPQ\u0080\nEI Q', grey(0x41)],
    ['ASCII base-85 data with a line that is EI', '/W 4 /CS /G /F /A85', '!!! EI ~>\nEI Q', grey(0)],
    ['samples before an EI that a name follows', '/W 1 /CS /RGB', '\u0011\u0022\u0033\nEI/AbsoluteColorimetric ri Q', [0x11, 0x22, 0x33, 255] as const],
    ['samples in a space the resources name, the last a line feed', '/W 1 /CS /Z', '\u00FD\u0040\nEI Q', [0xfd, 0x40, 0x0a, 255] as const],
  ])('draws %s and the paint after it', (_, parameters, rest, first) => {
    const page = renderImagePage({
      width: 2,
      height: 1,
      resources: '/ColorSpace<</Z/DeviceRGB>>',
      // One unit for each sample of the row, the second and later of which the red pixel covers.
      content: `q ${/\d+/u.exec(parameters)?.[0] ?? ''} 0 0 1 0 0 cm BI ${parameters} /H 1 /BPC 8 ID ${rest} 1 0 0 rg 1 0 1 1 re f`,
    });
    expect({ rgba: [...page.rgba], warnings: page.warnings }).toStrictEqual({ rgba: rgbaRows([first, RED]), warnings: [] });
  });
});
