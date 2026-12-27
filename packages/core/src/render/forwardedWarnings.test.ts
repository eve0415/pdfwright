import type { TestObject, TestSection } from '../testing/pdfBuilder.ts';
import type { RenderedPage } from './renderPage.ts';

import { describe, expect, it } from 'vitest';

import { loadDocument } from '../document/loadDocument.ts';
import { buildPdf, streamBody } from '../testing/pdfBuilder.ts';
import { textPdfBytes } from '../testing/textPdf.ts';
import { loadMisplaced, unreadableContentDocument, unreadableResourcesDocument } from '../testing/unreadableContent.ts';

import { renderPage } from './renderPage.ts';

interface Spec {
  readonly content: string;
  readonly resources?: string;
  readonly objects?: ReadonlyArray<TestObject>;
  readonly maxRenderBytes?: number;
}

// The page box is 10 by 6 points, so one point is one pixel.
const render = ({ content, resources, objects = [], maxRenderBytes }: Spec): RenderedPage =>
  renderPage(
    loadDocument(
      textPdfBytes({
        pages: [resources === undefined ? { content, entries: '/CropBox[0 0 10 6]' } : { content, resources, entries: '/CropBox[0 0 10 6]' }],
        objects,
      }),
    ),
    0,
    maxRenderBytes === undefined ? { size: { kind: 'resolution', pixelsPerInch: 72 } } : { size: { kind: 'resolution', pixelsPerInch: 72 }, maxRenderBytes },
  );

// Every pixel that is not opaque white, in reading order.
const ink = (page: RenderedPage): Array<readonly [column: number, row: number, red: number, green: number, blue: number, alpha: number]> => {
  const found = [];
  for (let index = 0; index < page.width * page.height; index++) {
    const [red = -1, green = -1, blue = -1, alpha = -1] = page.rgba.subarray(index * 4, index * 4 + 4);
    if (red !== 255 || green !== 255 || blue !== 255 || alpha !== 255) {
      found.push([index % page.width, Math.floor(index / page.width), red, green, blue, alpha] as const);
    }
  }
  return found;
};

describe('warnings forwarded from the interpreter', () => {
  describe('a font that cannot be read', () => {
    // The Encoding name is not a predefined encoding, so the font is reported unreadable and is still drawn, from boxes, because it embeds no program.
    const BAD_ENCODING = 'Type/Font/Subtype/TrueType/BaseFont/Helvetica/Encoding/NoSuchEncoding';

    it('joins the font-not-drawn the renderer gives the same indirect font, so that the font has one warning', () => {
      const page = render({
        content: 'BT /F1 10 Tf (A) Tj ET',
        resources: '/Font<</F1 100 0 R>>',
        objects: [{ number: 100, body: `<</${BAD_ENCODING}>>` }],
      });
      expect(page.warnings).toStrictEqual([{ kind: 'font-not-drawn', detail: 'Helvetica: not-embedded: the font embeds no program' }]);
    });

    it('joins the font-not-drawn the renderer gives the same direct font', () => {
      const page = render({ content: 'BT /F1 10 Tf (A) Tj ET', resources: `/Font<</F1<</${BAD_ENCODING}>>>>` });
      expect(page.warnings).toStrictEqual([{ kind: 'font-not-drawn', detail: 'Helvetica: not-embedded: the font embeds no program' }]);
    });

    it('reports the embedded Type 1 program of a font with a direct descriptor', () => {
      const page = render({
        content: 'BT /F 10 Tf (A) Tj ET',
        resources: '/Font<</F 100 0 R>>',
        objects: [
          { number: 100, body: '<</Type/Font/Subtype/Type1/BaseFont/Foo/FontDescriptor<</Type/FontDescriptor/FontName/Foo/Flags 32/FontFile 101 0 R>>>>' },
          { number: 101, body: streamBody('', '%!PS-AdobeFont-1.0') },
        ],
      });
      expect(page.warnings).toStrictEqual([{ kind: 'font-not-drawn', detail: 'Foo: type1: the font embeds a Type 1 program, which is not read' }]);
    });

    it('keeps the warnings of two fonts apart, each one warning', () => {
      const page = render({
        content: 'BT /F1 10 Tf (A) Tj /F2 10 Tf (A) Tj ET',
        resources: '/Font<</F1 100 0 R/F2 101 0 R>>',
        objects: [
          { number: 100, body: `<</${BAD_ENCODING}>>` },
          { number: 101, body: `<</${BAD_ENCODING}>>` },
        ],
      });
      expect(page.warnings.map(({ kind }) => kind)).toStrictEqual(['font-not-drawn', 'font-not-drawn']);
    });

    it('is one warning when the font is also missing its Encoding CMap', () => {
      // Neither the Encoding CMap nor a descendant font is available, which the interpreter reports as two warnings of the one font.
      const page = render({
        content: 'BT /F1 10 Tf <82a0> Tj ET',
        resources: '/Font<</F1 100 0 R>>',
        objects: [{ number: 100, body: '<</Type/Font/Subtype/Type0/BaseFont/X/Encoding/90ms-RKSJ-H>>' }],
      });
      expect(page.warnings).toStrictEqual([{ kind: 'font-not-drawn', detail: 'font 100.0: the predefined CMap 90ms-RKSJ-H is not available' }]);
    });
  });

  describe('a font set by a graphics state', () => {
    const BAD_ENCODING = '<</Type/Font/Subtype/TrueType/BaseFont/Helvetica/Encoding/NoSuchEncoding>>';
    const NO_CMAP =
      '<</Type/Font/Subtype/Type0/BaseFont/X/Encoding/90ms-RKSJ-H/DescendantFonts[<</Type/Font/Subtype/CIDFontType2/BaseFont/X/CIDSystemInfo<</Registry(Adobe)/Ordering(Japan1)/Supplement 2>>/FontDescriptor<</Type/FontDescriptor/FontName/X/Flags 4/Ascent 800/Descent -200>>>>]>>';

    it('reports a Type 0 font whose Encoding CMap is unavailable, from a direct graphics state', () => {
      const page = render({
        content: 'BT /G gs <82a0> Tj ET',
        resources: `/ExtGState<</G<</Type/ExtGState/Font[${NO_CMAP} 10]>>>>`,
      });
      expect(page.warnings).toStrictEqual([
        { kind: 'font-not-drawn', detail: 'font direct:3.0:ExtGState:47: the predefined CMap 90ms-RKSJ-H is not available' },
      ]);
    });

    it('reports a Type 0 font whose Encoding CMap is unavailable, from an indirect graphics state', () => {
      const page = render({
        content: 'BT /G gs <82a0> Tj ET',
        resources: '/ExtGState<</G 100 0 R>>',
        objects: [{ number: 100, body: `<</Type/ExtGState/Font[${NO_CMAP} 10]>>` }],
      });
      expect(page.warnings).toStrictEqual([
        { kind: 'font-not-drawn', detail: 'font direct:100.0:ExtGState:: the predefined CMap 90ms-RKSJ-H is not available' },
      ]);
    });

    it('gives a font with an Encoding that cannot be read one warning, from a direct graphics state', () => {
      const page = render({
        content: 'BT /G gs (A) Tj ET',
        resources: `/ExtGState<</G<</Type/ExtGState/Font[${BAD_ENCODING} 10]>>>>`,
      });
      expect(page.warnings).toStrictEqual([{ kind: 'font-not-drawn', detail: 'Helvetica: not-embedded: the font embeds no program' }]);
    });

    it('gives a font with an Encoding that cannot be read one warning, from an indirect graphics state', () => {
      const page = render({
        content: 'BT /G gs (A) Tj ET',
        resources: '/ExtGState<</G 100 0 R>>',
        objects: [{ number: 100, body: `<</Type/ExtGState/Font[${BAD_ENCODING} 10]>>` }],
      });
      expect(page.warnings).toStrictEqual([{ kind: 'font-not-drawn', detail: 'Helvetica: not-embedded: the font embeds no program' }]);
    });
  });

  describe('with a text paint whose glyphs are all skipped', () => {
    // 300 boxes at a character spacing that stacks them, none of which fits maxRenderBytes, warn once, so the warnings of the missing XObjects, which are added after the page is drawn, are kept.
    it('keeps the warnings forwarded after drawing', () => {
      const page = render({
        content: `/Im9 Do BT /F1 10 Tf 2 2 Td -10 Tc (${'A'.repeat(300)}) Tj ET /Im8 Do`,
        resources: '/Font<</F1<</Type/Font/Subtype/Type1/BaseFont/NoSuch>>>>',
        maxRenderBytes: 0,
      });
      expect(page.warnings).toStrictEqual([
        { kind: 'font-not-drawn', detail: 'NoSuch: not-embedded: the font embeds no program' },
        {
          kind: 'paint-not-drawn',
          detail: '300 glyphs of paint 0 are not drawn, the first is glyph 0: The live render buffers exceed the render byte limit.',
          reason: 'max-render-bytes',
        },
        { kind: 'content-unreadable', detail: 'Do at offset 5 of content stream 0: the XObject resource Im9 is not defined' },
        { kind: 'content-unreadable', detail: 'Do at offset 349 of content stream 0: the XObject resource Im8 is not defined' },
      ]);
    });
  });

  describe('past the most warnings a page keeps', () => {
    // 300 image XObjects, each its own object, give 300 renderer warnings, more than the 256 a page keeps, before the missing XObject is forwarded.
    // The interpreter never reads the data of an image, so these streams are not JPEG 2000 codestreams.
    const images = Array.from({ length: 300 }, (_, index) => ({
      number: 100 + index,
      body: streamBody('/Type/XObject/Subtype/Image/Width 1/Height 1/ColorSpace/DeviceGray/BitsPerComponent 8/Filter/JPXDecode', 'A'),
    }));

    it('keeps the forwarded warning in place of the renderer warning added last', () => {
      const page = render({
        content: `/Nope Do ${images.map((_, index) => `/I${String(index)} Do`).join(' ')}`,
        resources: `/XObject<<${images.map(({ number }, index) => `/I${String(index)} ${String(number)} 0 R`).join('')}>>`,
        objects: images,
      });
      expect([page.warnings.map(({ kind }) => kind), page.warnings.slice(255)]).toStrictEqual([
        [...Array.from({ length: 255 }, () => 'image-not-drawn'), 'content-unreadable', 'warnings-truncated'],
        [
          { kind: 'content-unreadable', detail: 'Do at offset 6 of content stream 0: the XObject resource Nope is not defined' },
          { kind: 'warnings-truncated', detail: '45 further warnings were not kept past the first 256' },
        ],
      ]);
    });
  });

  describe('objects with no identity of their own', () => {
    it('keeps the missing XObject before 300 inline images, which are one warning', () => {
      const image = 'q 4 0 0 4 1 1 cm BI /W 1 /H 1 /CS /G /BPC 8 /F /JPXDecode ID A EI Q';
      const page = render({ content: `/Nope Do ${Array.from({ length: 300 }, () => image).join(' ')}` });
      expect(page.warnings).toStrictEqual([
        { kind: 'image-not-drawn', detail: "an inline image in the page's content is not drawn: its JPXDecode filter is not decoded" },
        { kind: 'content-unreadable', detail: 'Do at offset 6 of content stream 0: the XObject resource Nope is not defined' },
      ]);
    });

    it('keeps the font-not-drawn of a Type 3 font whose d1 glyph procedures hold inline image masks, which are one warning for the font', () => {
      const procedure = streamBody('', '10 0 0 0 1 1 d1 BI /W 1 /H 1 /IM true /BPC 1 /F /JPXDecode ID A EI');
      const page = render({
        content: `BT /T3 1 Tf (${'ab'.repeat(150)}) Tj ET`,
        resources: '/Font<</T3 100 0 R>>',
        objects: [
          // A FontMatrix of three numbers is reported, and the font is drawn with the default matrix.
          {
            number: 100,
            body: '<</Type/Font/Subtype/Type3/FontBBox[0 0 1000 1000]/FontMatrix[1 0 0]/CharProcs<</a 101 0 R/b 102 0 R>>/Encoding<</Differences[97/a/b]>>/FirstChar 97/LastChar 98/Widths[10 10]>>',
          },
          { number: 101, body: procedure },
          { number: 102, body: procedure },
        ],
      });
      expect(page.warnings).toStrictEqual([
        {
          kind: 'image-not-drawn',
          detail: 'an inline image in the glyph procedures of font /T3 (100 0 R) is not drawn: its JPXDecode filter is not decoded',
        },
        { kind: 'font-not-drawn', detail: 'font 100.0: the Type 3 FontMatrix is not an array of six numbers' },
      ]);
    });
  });

  describe('a missing resource', () => {
    it('is one warning for the same XObject named twice, and the first offset is kept', () => {
      const page = render({ content: '/Missing Do /Missing Do' });
      expect(page.warnings).toStrictEqual([
        { kind: 'content-unreadable', detail: 'Do at offset 9 of content stream 0: the XObject resource Missing is not defined' },
      ]);
    });

    it('is one warning for each name', () => {
      const page = render({ content: '/Missing Do /Other Do /Missing Do /Other Do' });
      expect(page.warnings).toStrictEqual([
        { kind: 'content-unreadable', detail: 'Do at offset 9 of content stream 0: the XObject resource Missing is not defined' },
        { kind: 'content-unreadable', detail: 'Do at offset 19 of content stream 0: the XObject resource Other is not defined' },
      ]);
    });

    it('is one warning for each category of one name', () => {
      const page = render({ content: '/Missing Do /Missing sh /Missing gs /Missing Do /Missing sh' });
      expect(page.warnings.map(({ detail }) => detail)).toStrictEqual([
        'Do at offset 9 of content stream 0: the XObject resource Missing is not defined',
        'sh at offset 21 of content stream 0: the Shading resource Missing is not defined',
        'gs at offset 33 of content stream 0: the ExtGState resource Missing is not defined',
      ]);
    });

    it('is one warning for each resource of the wrong type and each operator given wrong operands, however often', () => {
      // X is an XObject that is not a stream, Y one that is neither a form nor an image, G a graphics state that is not a dictionary and F one whose Font entry has no size.
      const page = render({
        content: '/X Do /X Do /G gs /G gs /F gs /F gs BT [/N] TJ [/N] TJ ET [(a)] scn [(b)] scn /Y Do /Y Do 8 Tr 9 Tr',
        resources: '/XObject<</X 7/Y 100 0 R>>/ExtGState<</G 7/F<</Font[1]>>>>',
        objects: [{ number: 100, body: streamBody('', '0 0 4 6 re f') }],
      });
      expect(page.warnings.map(({ detail }) => detail)).toStrictEqual([
        'Do at offset 3 of content stream 0: the XObject resource X is not a stream',
        'gs at offset 15 of content stream 0: the ExtGState resource G is not a dictionary',
        'gs at offset 27 of content stream 0: the Font entry is not [font size]',
        'TJ at offset 44 of content stream 0: a TJ element is neither a string nor a number',
        'scn at offset 64 of content stream 0',
        'Do at offset 81 of content stream 0: the XObject Y is neither a form nor an image',
        'Tr at offset 92 of content stream 0: 8 is not a text rendering mode',
      ]);
    });

    it('is one warning for text shown with no font set, however often', () => {
      const page = render({ content: 'BT (A) Tj (B) Tj ET' });
      expect(page.warnings).toStrictEqual([{ kind: 'content-unreadable', detail: 'Tj at offset 7 of content stream 0: no font is set' }]);
    });
  });

  describe('an operator skipped for its operands', () => {
    it('leaves what it would draw undrawn, and says so', () => {
      // One operand short: re takes x y width height.
      const page = render({ content: '1 0 0 rg 0 0 4 re f' });
      expect([ink(page), page.warnings]).toStrictEqual([[], [{ kind: 'content-unreadable', detail: 're at offset 15 of content stream 0' }]]);
    });

    it('draws the same rectangle given its four operands, with no warning', () => {
      const page = render({ content: '1 0 0 rg 0 0 4 6 re f' });
      expect([ink(page).length, page.warnings]).toStrictEqual([24, []]);
    });

    it('is one warning for an operator however often it is skipped', () => {
      const page = render({ content: '0 0 4 re 0 0 5 re 0 0 6 re' });
      expect(page.warnings).toStrictEqual([{ kind: 'content-unreadable', detail: 're at offset 6 of content stream 0' }]);
    });

    it('is one warning for each operator', () => {
      const page = render({ content: '0 0 4 re 1 0 rg 0 0 5 re 1 rg' });
      expect(page.warnings.map(({ detail }) => detail)).toStrictEqual(['re at offset 6 of content stream 0', 'rg at offset 13 of content stream 0']);
    });
  });
});

describe('reasons of forwarded warnings', () => {
  it('gives each warning forwarded from the interpreter the reason of the error behind it', () => {
    // The font is not drawn because no glyph is shown with it, so its warning is the interpreter's alone.
    expect(renderPage(unreadableContentDocument(), 0).warnings).toStrictEqual([
      { kind: 'content-unreadable', detail: 'content stream 0 cannot be read: invalid zlib header', reason: 'stream-data' },
      { kind: 'content-unreadable', detail: 'content stream 1 cannot be read: the JBIG2Decode filter is not supported for decoding', reason: 'stream-filter' },
      { kind: 'content-unreadable', detail: 'content stream 3 cannot be read: object 7 is not at its cross-reference offset', reason: 'xref-entry-offset' },
      { kind: 'content-unreadable', detail: 'an object cannot be read: object 8 is not at its cross-reference offset', reason: 'xref-entry-offset' },
      { kind: 'content-unreadable', detail: 'an object cannot be read: unexpected keyword endobj' },
      {
        kind: 'content-unreadable',
        detail: 'Do at offset 15 of content stream 2: the stream cannot be read: the JBIG2Decode filter is not supported for decoding',
        reason: 'stream-filter',
      },
      {
        kind: 'content-unreadable',
        detail: 'Do at offset 21 of content stream 2: the stream cannot be read: a stream filter is not a name',
        reason: 'stream-filter',
      },
      {
        kind: 'content-unreadable',
        detail: 'the optional content configuration reads 1 objects that cannot be read, the first: object 12 is not at its cross-reference offset',
        reason: 'xref-entry-offset',
      },
      { kind: 'font-not-drawn', detail: 'font 15.0: object 14 is not at its cross-reference offset', reason: 'xref-entry-offset' },
      { kind: 'content-unreadable', detail: 'Tj at offset 80 of content stream 2: no font is set' },
    ]);
  });

  it('gives the warning forwarded for Resources that cannot be read the reason of the error behind it', () => {
    expect(renderPage(unreadableResourcesDocument(), 0).warnings).toStrictEqual([
      { kind: 'content-unreadable', detail: 'the Resources of the page cannot be read: invalid zlib header', reason: 'stream-data' },
    ]);
  });
});

// A 10 by 10 point page whose Contents is [5 0 R 6 0 R]: object 5 is `first`, and stream 6 fills the lower half of the page red.
const contentsAfterItem = (first: string) =>
  [
    {
      xref: 'classic',
      objects: [
        { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
        { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
        { number: 3, body: '<</Type/Page/Parent 2 0 R/MediaBox[0 0 10 10]/Contents[5 0 R 6 0 R]>>' },
        { number: 5, body: first },
        { number: 6, body: streamBody('', '1 0 0 rg 0 0 10 5 re f') },
      ],
      trailer: '/Root 1 0 R',
    },
  ] as const satisfies Array<TestSection>;

// Five white rows above five red rows, in RGBA.
const LOWER_HALF_RED = new Uint8ClampedArray(10 * 10 * 4).map((_, index) => (index >= 10 * 5 * 4 && (index % 4 === 1 || index % 4 === 2) ? 0 : 255));

const RENDER_OPTIONS = { size: { kind: 'resolution', pixelsPerInch: 72 } } as const;

describe('an item of Contents that cannot be read', () => {
  // ISO 32000-1:2008, 7.8.2: the page's content is the concatenation of its streams, so the streams after one that cannot be read are still drawn.
  it('is left out with its own warning, and the streams after it are drawn', () => {
    const page = renderPage(loadDocument(buildPdf(contentsAfterItem('<</A [ 1 2')).bytes), 0, RENDER_OPTIONS);
    expect([page.rgba, page.warnings]).toStrictEqual([
      LOWER_HALF_RED,
      [{ kind: 'content-unreadable', detail: 'content stream 0 cannot be read: unexpected keyword endobj' }],
    ]);
  });

  it('is left out with the reason of the error behind it under headerValidation on-read, and the streams after it are drawn', () => {
    // Object 5 would fill the page green, but its cross-reference entry points one byte past its header.
    const page = renderPage(loadMisplaced(contentsAfterItem(streamBody('', '0 1 0 rg 0 0 10 10 re f')), [5]), 0, RENDER_OPTIONS);
    expect([page.rgba, page.warnings]).toStrictEqual([
      LOWER_HALF_RED,
      [{ kind: 'content-unreadable', detail: 'content stream 0 cannot be read: object 5 is not at its cross-reference offset', reason: 'xref-entry-offset' }],
    ]);
  });
});
