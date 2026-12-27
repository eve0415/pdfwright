import type { AffineMatrix } from '../geometry/transform.ts';
import type { Item, PathGeometry, RasterBounds, RasterItem, SpotColor } from '../model/illustratorDocument.ts';
import type { ConvertPageToItemsOptions, PageItems, PagePlacement, PlacedItems, RefusedConstruct } from './pageItems.ts';
import type { TestObject } from '@pdfwright/core/testing';

import { InvalidArgumentError, ResourceLimitError, createBudget, loadDocument, pdfArray, pdfDate, pdfReal, pdfReference, pt } from '@pdfwright/core';
import { buildPdf, latin1Text, streamBody } from '@pdfwright/core/testing';
import { describe, expect, it } from 'vitest';

import { dcJpeg } from '../../../core/src/testing/jpegFixture.ts';
import { IllustratorResourceLimitError } from '../error/illustratorResourceLimitError.ts';
import { readIllustratorPdf } from '../read/readIllustratorPdf.ts';
import { decodeZstandard } from '../testing/decodeZstandard.ts';
import { writeIllustratorPdf } from '../writeIllustratorPdf.ts';

import { convertPageToItems } from './convertPageToItems.ts';

interface SourcePage {
  readonly content: string;
  readonly resources?: string;
  readonly objects?: ReadonlyArray<TestObject>;
}

// A one-page PDF of 200 by 100 points: the catalog is object 1, the page tree 2, the page 3 and its content 4, so the page's own objects are numbered from 5.
const sourcePdf = ({ content, resources = '', objects = [] }: SourcePage): Uint8Array =>
  buildPdf([
    {
      xref: 'classic',
      trailer: '/Root 1 0 R',
      objects: [
        { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
        { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
        { number: 3, body: `<</Type/Page/Parent 2 0 R/MediaBox[0 0 200 100]/Contents 4 0 R/Resources<<${resources}>>>>` },
        { number: 4, body: streamBody('', content) },
        ...objects,
      ],
    },
  ]).bytes;

const rectangle = (left: number, bottom: number, right: number, top: number): PathGeometry => ({
  subpaths: [
    {
      start: [left, bottom],
      segments: [
        { kind: 'line', to: [right, bottom] },
        { kind: 'line', to: [right, top] },
        { kind: 'line', to: [left, top] },
      ],
    },
  ],
});

const date = pdfDate({ year: 2026, month: 12, day: 20, hour: 12, minute: 0, second: 0, offset: 'Z' });
const write = (items: ReadonlyArray<Item>): Uint8Array =>
  writeIllustratorPdf({ artboards: [{ width: 600, height: 800 }], layers: [{ name: 'Art', items }], lastModified: date });

const AT_ORIGIN: PagePlacement = { matrix: [1, 0, 0, 1, 0, 0], clip: rectangle(0, 0, 200, 100) };

// Converts the page and writes every placement through the public writer, so that a test fails where a write throws.
const convertDocument = (document: ReturnType<typeof loadDocument>, options: Partial<ConvertPageToItemsOptions> = {}): PageItems => {
  const result = convertPageToItems(document, 0, { placements: [AT_ORIGIN], ...options });
  for (const { item } of result.placements) {
    write(item === undefined ? [] : [item]);
  }
  return result;
};
const convert = (page: SourcePage, options: Partial<ConvertPageToItemsOptions> = {}): PageItems => convertDocument(loadDocument(sourcePdf(page)), options);

// The data of an image or soft mask as ASCIIHexDecode text, so that each sample can be read in the fixture.
const hex = (values: ReadonlyArray<number>): string => `${values.map(value => value.toString(16).padStart(2, '0')).join('')}>`;
const imageObject = (number: number, entries: string, data: ReadonlyArray<number>): TestObject => ({
  number,
  body: streamBody(`/Type/XObject/Subtype/Image/Filter/ASCIIHexDecode${entries}`, hex(data)),
});

// A 2 by 3 CMYK image whose six pixels differ in every component, so that any permutation of rows, columns or components gives other samples: pixel p, counted along the rows from the top left, holds 16p, 16p + 1, 16p + 2 and 16p + 3.
const PIXELS = [0, 1, 2, 3, 4, 5];
const cmykOf = (order: ReadonlyArray<number>): Array<number> => order.flatMap(pixel => [16 * pixel, 16 * pixel + 1, 16 * pixel + 2, 16 * pixel + 3]);
// Its soft mask, 2 by 3 and as distinct: pixel p at 10 (p + 1).
const alphaOf = (order: ReadonlyArray<number>): Array<number> => order.map(pixel => 10 * (pixel + 1));
const CMYK_IMAGE = '/Width 2/Height 3/ColorSpace/DeviceCMYK/BitsPerComponent 8';
const SOFT_MASK = imageObject(6, '/Width 2/Height 3/ColorSpace/DeviceGray/BitsPerComponent 8', alphaOf(PIXELS));

// A page drawing image object 5, with `entries` and `data`, under `matrix` and the operators before it, with further resources and objects.
interface Drawn {
  readonly matrix?: string;
  readonly before?: string;
  readonly resources?: string;
  readonly objects?: ReadonlyArray<TestObject>;
}
const drawn = (
  entries: string,
  data: ReadonlyArray<number>,
  { matrix = '20 0 0 30 10 40', before = '', resources = '', objects = [] }: Drawn = {},
): SourcePage => ({
  content: `q ${before} ${matrix} cm /I Do Q`,
  resources: `/XObject<</I 5 0 R>>${resources}`,
  objects: [imageObject(5, entries, data), ...objects],
});
const withState = (state: string): Drawn => ({ before: '/G gs', resources: `/ExtGState<</G<<${state}>>>>` });
const CMYK_PAGE = drawn(`${CMYK_IMAGE}/SMask 6 0 R`, cmykOf(PIXELS), { objects: [SOFT_MASK] });
const softMasked = (mask: TestObject): SourcePage => drawn(`${CMYK_IMAGE}/SMask 6 0 R`, cmykOf(PIXELS), { objects: [mask] });

const opaque = (pixels: number): Uint8Array => new Uint8Array(pixels).fill(255);
const AT_10_40 = { x: 10, y: 40, width: 20, height: 30 };
const raster = (color: RasterItem['color'], alpha: Uint8Array, bounds: RasterBounds = AT_10_40, size: readonly [number, number] = [2, 3]): RasterItem => ({
  kind: 'raster',
  width: size[0],
  height: size[1],
  bounds,
  color,
  alpha,
});
const cmykRaster = (
  samples: ReadonlyArray<number>,
  alpha: ReadonlyArray<number> = Array.from({ length: samples.length / 4 }, () => 255),
  bounds?: RasterBounds,
  size?: readonly [number, number],
): RasterItem => raster({ space: 'cmyk', samples: new Uint8Array(samples) }, new Uint8Array(alpha), bounds, size);
const placed = (
  items: ReadonlyArray<Item>,
  refused: PlacedItems['refused'] = [],
  approximated: PlacedItems['approximated'] = [],
): ReadonlyArray<PlacedItems> => [{ item: { kind: 'clipGroup', clip: AT_ORIGIN.clip, items }, refused, approximated }];
const refusedAs = (construct: RefusedConstruct): ReadonlyArray<PlacedItems> => [{ item: undefined, refused: [{ construct, count: 1 }], approximated: [] }];

// Gold, a spot whose components are exact in binary, so that tint × component is exact too.
const GOLD_FUNCTION = '<</FunctionType 2/Domain[0 1]/C0[0 0 0 0]/C1[0 0.25 0.75 0.125]/N 1>>';
const GOLD: SpotColor = { name: 'Gold', alternate: { space: 'cmyk', components: [0, 0.25, 0.75, 0.125] } };
const separation = (colorant = 'Gold', alternate = `/DeviceCMYK ${GOLD_FUNCTION}`): string => `[/Separation/${colorant}${alternate}]`;
const ONE_BY_ONE = '/Width 1/Height 1/BitsPerComponent 8';
const BLACK_PAGE = drawn(`${ONE_BY_ONE}/ColorSpace/DeviceCMYK`, [0, 0, 0, 255]);
const BLACK_RASTER = cmykRaster([0, 0, 0, 255], [255], AT_10_40, [1, 1]);
const GOLD_PAGE = drawn(`${ONE_BY_ONE}/ColorSpace${separation()}`, [255]);
const GOLD_RASTER = raster({ space: 'spot', spot: GOLD, samples: new Uint8Array([255]) }, new Uint8Array([255]), AT_10_40, [1, 1]);
const CMYK_RASTER = cmykRaster(cmykOf(PIXELS));

// Image `number` with `entries` and no filter, its data `length` bytes each `byte(index)`, so that the rows decode to exactly that many bytes.
const unfiltered = (number: number, entries: string, length: number, byte: (index: number) => number): TestObject => ({
  number,
  body: streamBody(`/Type/XObject/Subtype/Image${entries}`, latin1Text(Uint8Array.from({ length }, (_, index) => byte(index)))),
});
const sampled = (length: number, byte: (index: number) => number): Array<number> => Array.from({ length }, (_, index) => byte(index));
// A 256 by 256 image mask whose bytes 0x0f paint the first four samples of every eight, in black: 65,536 bytes of alpha and 262,144 of samples, from 8,192 bytes of rows.
const MASK_PAGE: SourcePage = {
  content: 'q 0 0 0 1 k 20 0 0 30 10 40 cm /I Do Q',
  resources: '/XObject<</I 5 0 R>>',
  objects: [unfiltered(5, '/Width 256/Height 256/ImageMask true', 8192, () => 0x0f)],
};
const MASK_RASTER = cmykRaster(
  sampled(4 * 65_536, index => (index % 4 === 3 ? 255 : 0)),
  sampled(65_536, index => (index % 8 < 4 ? 255 : 0)),
  AT_10_40,
  [256, 256],
);
// A 128 by 128 CMYK image of 65,536 bytes of rows, byte i at i mod 251, under a soft mask of 16,384 bytes of rows, byte i at 7i mod 256: 16,384 bytes of alpha and 65,536 of samples.
const colour = (index: number): number => index % 251;
const shade = (index: number): number => (7 * index) % 256;
const SOFT_MASKED_PAGE: SourcePage = {
  content: 'q 20 0 0 30 10 40 cm /I Do Q',
  resources: '/XObject<</I 5 0 R>>',
  objects: [
    unfiltered(5, '/Width 128/Height 128/ColorSpace/DeviceCMYK/BitsPerComponent 8/SMask 6 0 R', 65_536, colour),
    unfiltered(6, '/Width 128/Height 128/ColorSpace/DeviceGray/BitsPerComponent 8', 16_384, shade),
  ],
};
const SOFT_MASKED_RASTER = cmykRaster(sampled(65_536, colour), sampled(16_384, shade), AT_10_40, [128, 128]);

// The placements of a page drawing one black pixel by a matrix, and an image mask `width` pixels across 0.00001 pt.
const blackPixel = (matrix: string) => convert(drawn(`${ONE_BY_ONE}/ColorSpace/DeviceCMYK`, [0, 0, 0, 255], { matrix })).placements;
const narrowMask = (width: number) =>
  convert({
    content: 'q 0 0 0 1 k 0.00001 0 0 30 10 40 cm /I Do Q',
    resources: '/XObject<</I 5 0 R>>',
    objects: [unfiltered(5, `/ImageMask true/BitsPerComponent 1/Width ${String(width)}/Height 1`, Math.ceil(width / 8), () => 0)],
  }).placements;

// Each image row, as a page whose image converts to `kept` and the nearest page whose image the row refuses.
const ROWS: ReadonlyArray<{
  readonly case: string;
  readonly construct: RefusedConstruct;
  readonly converts: SourcePage;
  readonly kept: Item;
  readonly refuses: SourcePage;
}> = [
  {
    case: 'an inline image, against the same samples as an image XObject',
    construct: 'inline-image',
    converts: BLACK_PAGE,
    kept: BLACK_RASTER,
    refuses: { content: 'q 20 0 0 30 10 40 cm BI /W 1 /H 1 /CS /CMYK /BPC 8 /F /AHx ID 000000ff> EI Q' },
  },
  {
    case: 'a JPXDecode image, against one behind ASCIIHexDecode alone',
    construct: 'image-data',
    converts: BLACK_PAGE,
    kept: BLACK_RASTER,
    refuses: {
      content: 'q 20 0 0 30 10 40 cm /I Do Q',
      resources: '/XObject<</I 5 0 R>>',
      objects: [{ number: 5, body: streamBody(`/Type/XObject/Subtype/Image/Filter/JPXDecode${ONE_BY_ONE}/ColorSpace/DeviceCMYK`, '\u0000') }],
    },
  },
  {
    case: 'an image whose data ends inside its last row, against one that holds it',
    construct: 'image-data',
    converts: drawn('/Width 1/Height 2/BitsPerComponent 8/ColorSpace/DeviceCMYK', [0, 0, 0, 255, 0, 0, 0, 128]),
    kept: cmykRaster([0, 0, 0, 255, 0, 0, 0, 128], [255, 255], AT_10_40, [1, 2]),
    refuses: drawn('/Width 1/Height 2/BitsPerComponent 8/ColorSpace/DeviceCMYK', [0, 0, 0, 255, 0, 0, 0]),
  },
  {
    case: 'a 16-bit image, against an 8-bit one',
    construct: 'image-samples',
    converts: BLACK_PAGE,
    kept: BLACK_RASTER,
    refuses: drawn('/Width 1/Height 1/BitsPerComponent 16/ColorSpace/DeviceCMYK', [0, 0, 0, 0, 0, 0, 255, 255]),
  },
  {
    case: 'a Decode array mapping code 1 to 0.5 / 255, against one mapping each code c to 1 − c / 255',
    construct: 'image-samples',
    converts: drawn(`${ONE_BY_ONE}/ColorSpace/DeviceCMYK/Decode[1 0 1 0 1 0 1 0]`, [255, 254, 1, 0]),
    kept: cmykRaster([0, 1, 254, 255], [255], AT_10_40, [1, 1]),
    refuses: drawn(`${ONE_BY_ONE}/ColorSpace/DeviceCMYK/Decode[0 0.5 0 1 0 1 0 1]`, [1, 0, 0, 255]),
  },
  {
    case: 'an Indexed code past hival, against hival itself',
    construct: 'image-samples',
    converts: drawn(`${ONE_BY_ONE}/ColorSpace[/Indexed/DeviceCMYK 1<00000000000000ff>]`, [1]),
    kept: BLACK_RASTER,
    refuses: drawn(`${ONE_BY_ONE}/ColorSpace[/Indexed/DeviceCMYK 1<00000000000000ff>]`, [2]),
  },
  {
    case: 'an Indexed table one byte short of (hival + 1) × 4, against one that holds it',
    construct: 'color-space',
    converts: drawn(`${ONE_BY_ONE}/ColorSpace[/Indexed/DeviceCMYK 1<00000000000000ff>]`, [1]),
    kept: BLACK_RASTER,
    refuses: drawn(`${ONE_BY_ONE}/ColorSpace[/Indexed/DeviceCMYK 1<00000000000000>]`, [1]),
  },
  {
    case: 'an Indexed space of hival 256, against one of hival 255, each with a full table',
    construct: 'color-space',
    converts: drawn(`${ONE_BY_ONE}/ColorSpace[/Indexed/DeviceCMYK 255<${'00'.repeat(1023)}ff>]`, [255]),
    kept: BLACK_RASTER,
    refuses: drawn(`${ONE_BY_ONE}/ColorSpace[/Indexed/DeviceCMYK 256<${'00'.repeat(1027)}ff>]`, [255]),
  },
  {
    case: 'an image mask painted at K 0.3, which is no whole number of 255ths, against K 0.2, 51 of them',
    construct: 'image-samples',
    converts: drawn('/Width 1/Height 1/ImageMask true', [0], { before: '0 0 0 0.2 k' }),
    kept: cmykRaster([0, 0, 0, 51], [255], AT_10_40, [1, 1]),
    refuses: drawn('/Width 1/Height 1/ImageMask true', [0], { before: '0 0 0 0.3 k' }),
  },
  {
    case: 'an image mask with Decode [0 0.5], against Decode [1 0], which paints where a sample is 1',
    construct: 'image-samples',
    converts: drawn('/Width 2/Height 1/ImageMask true/Decode[1 0]', [0x80], { before: '0 0 0 1 k' }),
    kept: cmykRaster([0, 0, 0, 255, 0, 0, 0, 255], [255, 0], AT_10_40, [2, 1]),
    refuses: drawn('/Width 2/Height 1/ImageMask true/Decode[0 0.5]', [0x80], { before: '0 0 0 1 k' }),
  },
  {
    case: 'a 16-bit soft mask, against an 8-bit one',
    construct: 'image-samples',
    converts: CMYK_PAGE,
    kept: cmykRaster(cmykOf(PIXELS), alphaOf(PIXELS)),
    refuses: softMasked(
      imageObject(
        6,
        '/Width 2/Height 3/ColorSpace/DeviceGray/BitsPerComponent 16',
        alphaOf(PIXELS).flatMap(alpha => [alpha, 0]),
      ),
    ),
  },
  {
    case: 'an image with a colour-key Mask, against one with a soft mask',
    construct: 'image-alpha',
    converts: CMYK_PAGE,
    kept: cmykRaster(cmykOf(PIXELS), alphaOf(PIXELS)),
    refuses: drawn(`${CMYK_IMAGE}/Mask[0 0 0 0 0 0 0 0]`, cmykOf(PIXELS)),
  },
  {
    case: 'a soft mask with a Matte, against one without',
    construct: 'image-alpha',
    converts: CMYK_PAGE,
    kept: cmykRaster(cmykOf(PIXELS), alphaOf(PIXELS)),
    refuses: softMasked(imageObject(6, '/Width 2/Height 3/ColorSpace/DeviceGray/BitsPerComponent 8/Matte[0 0 0 0]', alphaOf(PIXELS))),
  },
  {
    case: 'a soft mask of 3 by 2 under a 2 by 3 image, against one of 2 by 3',
    construct: 'image-alpha',
    converts: CMYK_PAGE,
    kept: cmykRaster(cmykOf(PIXELS), alphaOf(PIXELS)),
    refuses: softMasked(imageObject(6, '/Width 3/Height 2/ColorSpace/DeviceGray/BitsPerComponent 8', alphaOf(PIXELS))),
  },
  {
    case: 'an image turned by 45 degrees, against one turned by 90',
    construct: 'image-transform',
    converts: drawn(CMYK_IMAGE, cmykOf(PIXELS), { matrix: '0 20 -30 0 50 10' }),
    kept: cmykRaster(cmykOf([1, 3, 5, 0, 2, 4]), undefined, { x: 20, y: 10, width: 30, height: 20 }, [3, 2]),
    refuses: drawn(CMYK_IMAGE, cmykOf(PIXELS), { matrix: '20 20 -20 20 50 10' }),
  },
  {
    case: 'an overprinting image, against one that knocks out',
    construct: 'image-overprint',
    converts: drawn(CMYK_IMAGE, cmykOf(PIXELS), withState('/op false/OPM 1')),
    kept: CMYK_RASTER,
    refuses: drawn(CMYK_IMAGE, cmykOf(PIXELS), withState('/op true/OPM 1')),
  },
  {
    case: 'an image composited SoftLight, against one composited Multiply',
    construct: 'blend-mode',
    converts: drawn(CMYK_IMAGE, cmykOf(PIXELS), withState('/BM/Multiply')),
    kept: { kind: 'group', opacity: 1, isolated: true, blendMode: 'Multiply', items: [CMYK_RASTER] },
    refuses: drawn(CMYK_IMAGE, cmykOf(PIXELS), withState('/BM/SoftLight')),
  },
  {
    case: 'a DeviceRGB image, against a DeviceCMYK one',
    construct: 'color-space',
    converts: BLACK_PAGE,
    kept: BLACK_RASTER,
    refuses: drawn(`${ONE_BY_ONE}/ColorSpace/DeviceRGB`, [0, 0, 0]),
  },
  {
    case: 'a DeviceGray image, against a DeviceCMYK one',
    construct: 'color-space',
    converts: BLACK_PAGE,
    kept: BLACK_RASTER,
    refuses: drawn(`${ONE_BY_ONE}/ColorSpace/DeviceGray`, [0]),
  },
  {
    case: 'a Lab image, against a DeviceCMYK one',
    construct: 'color-space',
    converts: BLACK_PAGE,
    kept: BLACK_RASTER,
    refuses: drawn(`${ONE_BY_ONE}/ColorSpace[/Lab<</WhitePoint[0.9505 1 1.089]>>]`, [0, 128, 128]),
  },
  {
    case: 'a Separation image with a DeviceRGB alternate, against a DeviceCMYK one',
    construct: 'color-space',
    converts: GOLD_PAGE,
    kept: GOLD_RASTER,
    refuses: drawn(`${ONE_BY_ONE}/ColorSpace${separation('Gold', '/DeviceRGB <</FunctionType 2/Domain[0 1]/C0[1 1 1]/C1[1 0.5 0]/N 1>>')}`, [255]),
  },
  {
    case: 'a Separation image of the colorant All, against one of Gold',
    construct: 'color-space',
    converts: GOLD_PAGE,
    kept: GOLD_RASTER,
    refuses: drawn(`${ONE_BY_ONE}/ColorSpace${separation('All')}`, [255]),
  },
  {
    case: 'a Separation image of the colorant None, against one of Gold',
    construct: 'color-space',
    converts: GOLD_PAGE,
    kept: GOLD_RASTER,
    refuses: drawn(`${ONE_BY_ONE}/ColorSpace${separation('None')}`, [255]),
  },
  {
    case: 'a Separation image whose colorant name holds a C0 control, against one that does not',
    construct: 'spot-name',
    converts: GOLD_PAGE,
    kept: GOLD_RASTER,
    refuses: drawn(`${ONE_BY_ONE}/ColorSpace${separation('Go#01ld')}`, [255]),
  },
];

// A page drawing an 8 by 8 DCTDecode image of `components` components in DeviceCMYK; every data unit of its frame holds only a DC coefficient of 0, so every sample decodes to 128.
const dct = (components: number): SourcePage => {
  const frame = dcJpeg({
    width: 8,
    height: 8,
    sampling: Array.from({ length: components }, () => 0x11),
    differences: Array.from({ length: components }, () => 0),
  });
  return {
    content: 'q 20 0 0 30 10 40 cm /I Do Q',
    resources: '/XObject<</I 5 0 R>>',
    objects: [
      {
        number: 5,
        body: streamBody(
          '/Type/XObject/Subtype/Image/Filter/DCTDecode/Width 8/Height 8/BitsPerComponent 8/ColorSpace/DeviceCMYK',
          String.fromCharCode(...frame),
        ),
      },
    ],
  };
};

// A fill of Gold whose alternate at tint 1.0 is `fill`, then the Gold image of `GOLD_PAGE`.
const goldFill = (fill: string): SourcePage => ({
  ...GOLD_PAGE,
  content: `/F cs 1 scn 150 0 10 10 re f q 20 0 0 30 10 40 cm /I Do Q`,
  resources: `/XObject<</I 5 0 R>>/ColorSpace<</F ${separation('Gold', `/DeviceCMYK <</FunctionType 2/Domain[0 1]/C0[0 0 0 0]/C1[${fill}]/N 1>>`)}>>`,
});

// The CMYK image at alpha constant `alpha`, under a clip.
const clipped = (alpha: string): SourcePage => ({
  ...drawn(CMYK_IMAGE, cmykOf(PIXELS), withState(`/ca ${alpha}`)),
  content: `5 5 50 50 re W n q /G gs 20 0 0 30 10 40 cm /I Do Q`,
});

// An ICCBased space of four components, object 8, as DefaultCMYK of the dictionaries `onPage` and `onForm` say, and a page drawing a square and the 1 by 1 image, object 5, inside form 6. ISO 32000-1:2008, 8.6.5.6 takes the Default space of the current resource dictionary, the form's, and renderers disagree where the page's differs, so both name one object.
const DEFAULT_CMYK = '/ColorSpace<</DefaultCMYK 8 0 R>>';
const defaulted = (onPage: boolean, onForm: boolean, space = '/DeviceCMYK', colour = '0 0 0 1 k'): SourcePage => ({
  content: '/F Do',
  resources: `/XObject<</F 6 0 R>>${onPage ? DEFAULT_CMYK : ''}`,
  objects: [
    imageObject(5, `${ONE_BY_ONE}/ColorSpace${space}`, space === '/DeviceCMYK' ? [0, 0, 0, 255] : [255]),
    {
      number: 6,
      body: streamBody(
        `/Type/XObject/Subtype/Form/BBox[0 0 200 100]/Resources<</XObject<</I 5 0 R>>/ColorSpace<<${onForm ? '/DefaultCMYK 8 0 R' : ''}/S ${separation()}>>>>`,
        `${colour} 0 0 5 5 re f q 20 0 0 30 10 40 cm /I Do Q`,
      ),
    },
    { number: 7, body: streamBody('/N 4', '') },
    { number: 8, body: '[/ICCBased 7 0 R]' },
  ],
});
const IN_FORM = (items: ReadonlyArray<Item>): Item => ({ kind: 'clipGroup', clip: rectangle(0, 0, 200, 100), items });
const BLACK_SQUARE: Item = { kind: 'path', geometry: rectangle(0, 0, 5, 5), fill: { paint: { kind: 'process', cmyk: [0, 0, 0, 1] } } };

// The item inside `clips` clipping groups of the page, and the page of `BLACK_PAGE`'s image painting `paint` under as many clips.
const nested = (clips: number, item: Item): Item =>
  Array.from({ length: clips }).reduce<Item>(inner => ({ kind: 'clipGroup', clip: rectangle(0, 0, 200, 100), items: [inner] }), item);
const under = (clips: number, paint: string): SourcePage => ({ ...BLACK_PAGE, content: `${'0 0 200 100 re W n '.repeat(clips)}${paint}` });

// A 1 by 3 Indexed image of two entries, and a 1 by 3 soft mask of `data` under Decode [0 0.5].
const INDEXED_1_BY_3 = '/Width 1/Height 3/BitsPerComponent 8/ColorSpace[/Indexed/DeviceCMYK 1<00000000000000ff>]';
const halfMask = (data: ReadonlyArray<number>): Drawn => ({
  objects: [imageObject(6, '/Width 1/Height 3/ColorSpace/DeviceGray/BitsPerComponent 8/Decode[0 0.5]', data)],
});

describe('convertPageToItems images', () => {
  it.each(ROWS)('converts or refuses as $construct: $case', ({ construct, converts, kept, refuses }) => {
    expect(convert(converts).placements).toStrictEqual(placed([kept]));
    expect(convert(refuses).placements).toStrictEqual(refusedAs(construct));
  });

  // A first row holding a code with no byte refuses the samples only once the data holds every row; data that ends early, even a row after it, is refused as such first.
  it.each([
    { case: 'an Indexed image whose first row holds a code past hival', whole: drawn(INDEXED_1_BY_3, [2, 1, 1]), early: drawn(INDEXED_1_BY_3, [2, 1]) },
    {
      case: 'a soft mask whose first row holds a code Decode [0 0.5] maps to 0.5 / 255',
      whole: drawn(`${INDEXED_1_BY_3}/SMask 6 0 R`, [1, 1, 1], halfMask([1, 0, 0])),
      early: drawn(`${INDEXED_1_BY_3}/SMask 6 0 R`, [1, 1, 1], halfMask([1, 0])),
    },
  ])('refuses $case as image-samples, and as image-data where the data ends a row after it', ({ whole, early }) => {
    expect(convert(whole).placements).toStrictEqual(refusedAs('image-samples'));
    expect(convert(early).placements).toStrictEqual(refusedAs('image-data'));
  });

  describe('samples', () => {
    it.each([
      // Codes 0 to 3 of 2 bits under Decode [1 0]: tints 1, 2/3, 1/3 and 0, so 255, 170, 85 and 0.
      { bits: 2, data: [0b0001_1011], width: 4, samples: [255, 170, 85, 0] },
      // Codes 0, 5, 10 and 15 of 4 bits under Decode [1 0]: 255 − 17c.
      { bits: 4, data: [0x05, 0xaf], width: 4, samples: [255, 170, 85, 0] },
      // Codes 1, 0, 1 of 1 bit, padded to a byte: 0, 255, 0.
      { bits: 1, data: [0b1010_0000], width: 3, samples: [0, 255, 0] },
    ])('expands a $bits-bit Separation image under Decode [1 0] to ink amounts', ({ bits, data, width, samples }) => {
      expect(
        convert(drawn(`/Width ${String(width)}/Height 1/BitsPerComponent ${String(bits)}/Decode[1 0]/ColorSpace${separation()}`, data)).placements,
      ).toStrictEqual(placed([raster({ space: 'spot', spot: GOLD, samples: new Uint8Array(samples) }, opaque(width), AT_10_40, [width, 1])]));
    });

    it('decodes each component of a pixel by its own pair of Decode', () => {
      const entries = '/Width 2/Height 1/BitsPerComponent 4/Decode[1 0 0 1 0 1 1 0]/ColorSpace/DeviceCMYK';
      expect(convert(drawn(entries, [0x12, 0x34, 0x56, 0x78])).placements).toStrictEqual(
        placed([cmykRaster([238, 34, 51, 187, 170, 102, 119, 119], undefined, AT_10_40, [2, 1])]),
      );
    });

    it('looks the codes of a 2-bit Indexed image up in its table, under a Decode that reverses the indices', () => {
      // Decode [3 0] reads code c as index 3 − c.
      const table = '<000000ff 00ff0000 ff000000 0000ff00>';
      expect(
        convert(drawn(`/Width 4/Height 1/BitsPerComponent 2/Decode[3 0]/ColorSpace[/Indexed/DeviceCMYK 3${table}]`, [0b0001_1011])).placements,
      ).toStrictEqual(placed([cmykRaster([0, 0, 255, 0, 255, 0, 0, 0, 0, 255, 0, 0, 0, 0, 0, 255], [255, 255, 255, 255], AT_10_40, [4, 1])]));
    });

    it('converts an image in a four-component ICCBased space, or Indexed over one, as its components, listed as icc-profile-dropped', () => {
      const profile: TestObject = { number: 7, body: streamBody('/N 4', '') };
      expect(convert(drawn(`${ONE_BY_ONE}/ColorSpace[/ICCBased 7 0 R]`, [1, 2, 3, 4], { objects: [profile] })).placements).toStrictEqual(
        placed([cmykRaster([1, 2, 3, 4], [255], AT_10_40, [1, 1])], [], [{ approximation: 'icc-profile-dropped', count: 1 }]),
      );
      expect(convert(drawn(`${ONE_BY_ONE}/ColorSpace[/Indexed[/ICCBased 7 0 R] 0<01020304>]`, [0], { objects: [profile] })).placements).toStrictEqual(
        placed([cmykRaster([1, 2, 3, 4], [255], AT_10_40, [1, 1])], [], [{ approximation: 'icc-profile-dropped', count: 1 }]),
      );
      // A Range to 2 admits components the model cannot hold.
      expect(
        convert(
          drawn(`${ONE_BY_ONE}/ColorSpace[/ICCBased 7 0 R]`, [1, 2, 3, 4], { objects: [{ number: 7, body: streamBody('/N 4/Range[0 2 0 2 0 2 0 2]', '') }] }),
        ).placements,
      ).toStrictEqual(refusedAs('color-space'));
    });

    it.each<[string, SourcePage, ReadonlyArray<number>, ReadonlyArray<PlacedItems>]>([
      [
        'Decode array',
        drawn(`${ONE_BY_ONE}/ColorSpace/DeviceCMYK/Decode 7 0 R`, [255, 254, 1, 0]),
        [1, 0, 1, 0, 1, 0, 1, 0],
        placed([cmykRaster([0, 1, 254, 255], [255], AT_10_40, [1, 1])]),
      ],
      [
        'Range of an ICCBased space',
        drawn(`${ONE_BY_ONE}/ColorSpace[/ICCBased 6 0 R]`, [1, 2, 3, 4], { objects: [{ number: 6, body: streamBody('/N 4/Range 7 0 R', '') }] }),
        [0, 1, 0, 1, 0, 1, 0, 1],
        placed([cmykRaster([1, 2, 3, 4], [255], AT_10_40, [1, 1])], [], [{ approximation: 'icc-profile-dropped', count: 1 }]),
      ],
    ])('reads the numbers of a %s that an edit gives as exact lengths', (_, page, numbers, expected) => {
      const document = loadDocument(sourcePdf({ ...page, objects: [...(page.objects ?? []), { number: 7, body: '[]' }] }));
      document.set(pdfReference(7, 0), pdfArray(numbers.map(number => pdfReal(pt(number)))));
      const reloaded = loadDocument(document.save().toBytes());
      expect([convertDocument(document).placements, convertDocument(reloaded).placements]).toStrictEqual([expected, expected]);
    });

    it('converts a DCTDecode CMYK image as its frame decodes and refuses one whose frame has one component under DeviceCMYK', () => {
      expect(convert(dct(4)).placements).toStrictEqual(
        placed([
          cmykRaster(
            Array.from({ length: 256 }, () => 128),
            undefined,
            AT_10_40,
            [8, 8],
          ),
        ]),
      );
      expect(convert(dct(1)).placements).toStrictEqual(refusedAs('image-data'));
    });

    it('converts a Separation image with a DeviceGray alternate as a spot of 0 0 0 1−g at tint 1.0', () => {
      // g = 1 − 0.75t, so the black is 0.75t, linear from no ink.
      const grey = separation('Grey', '/DeviceGray<</FunctionType 2/Domain[0 1]/C0[1]/C1[0.25]/N 1>>');
      expect(convert(drawn(`/Width 2/Height 1/BitsPerComponent 8/ColorSpace${grey}`, [255, 64])).placements).toStrictEqual(
        placed([
          raster(
            { space: 'spot', spot: { name: 'Grey', alternate: { space: 'cmyk', components: [0, 0, 0, 0.75] } }, samples: new Uint8Array([255, 64]) },
            opaque(2),
            AT_10_40,
            [2, 1],
          ),
        ]),
      );
    });

    it('converts a Separation image through a linear tint transform exactly and lists one through a non-linear transform, against the full-tint alternate', () => {
      expect(convert(drawn(`/Width 2/Height 1/BitsPerComponent 8/ColorSpace${separation()}`, [0, 128])).placements).toStrictEqual(
        placed([raster({ space: 'spot', spot: GOLD, samples: new Uint8Array([0, 128]) }, opaque(2), AT_10_40, [2, 1])]),
      );
      // t ↦ (0, t², 0.75t, 0.125t) gives the alternate at 1.0 of Gold, and 0.25 t² differs from 0.25 t at every tint but 0 and 1.
      const squared = {
        number: 7,
        body: streamBody('/FunctionType 4/Domain[0 1]/Range[0 1 0 1 0 1 0 1]', '{ dup dup mul 0.25 mul exch dup 0.75 mul exch 0.125 mul 0 4 1 roll }'),
      };
      const curved = (data: ReadonlyArray<number>): SourcePage =>
        drawn(`/Width ${String(data.length)}/Height 1/BitsPerComponent 1/ColorSpace${separation('Gold', '/DeviceCMYK 7 0 R')}`, data, { objects: [squared] });
      // A 1-bit image reads only tints 0 and 1, where the two transforms agree.
      expect(convert(curved([0b1000_0000])).placements).toStrictEqual(
        placed([raster({ space: 'spot', spot: GOLD, samples: new Uint8Array([255]) }, opaque(1), AT_10_40, [1, 1])]),
      );
      const twoBit = (data: ReadonlyArray<number>): SourcePage =>
        drawn(`/Width 2/Height 1/BitsPerComponent 2/ColorSpace${separation('Gold', '/DeviceCMYK 7 0 R')}`, data, { objects: [squared] });
      // A 2-bit image holding only codes 0 and 3 is judged at tints 0 and 1 alone, though codes 1 and 2 would read tints where the transforms differ.
      expect(convert(twoBit([0b0011_0000])).placements).toStrictEqual(
        placed([raster({ space: 'spot', spot: GOLD, samples: new Uint8Array([0, 255]) }, opaque(2), AT_10_40, [2, 1])]),
      );
      expect(convert(twoBit([0b0001_0000])).placements).toStrictEqual(
        placed(
          [raster({ space: 'spot', spot: GOLD, samples: new Uint8Array([0, 85]) }, opaque(2), AT_10_40, [2, 1])],
          [],
          [{ approximation: 'tint-transform-linearized', count: 1 }],
        ),
      );
    });
  });

  describe('orientations', () => {
    // The image of `CMYK_PAGE`, 2 by 3 with a soft mask, under each quarter turn and mirror: the pixels of the raster, top row first, its size and its bounds.
    it.each([
      { case: 'upright', matrix: '20 0 0 30 10 40', order: [0, 1, 2, 3, 4, 5], size: [2, 3], bounds: AT_10_40 },
      { case: 'mirrored across', matrix: '-20 0 0 30 30 40', order: [1, 0, 3, 2, 5, 4], size: [2, 3], bounds: AT_10_40 },
      { case: 'mirrored down', matrix: '20 0 0 -30 10 70', order: [4, 5, 2, 3, 0, 1], size: [2, 3], bounds: AT_10_40 },
      { case: 'turned a half', matrix: '-20 0 0 -30 30 70', order: [5, 4, 3, 2, 1, 0], size: [2, 3], bounds: AT_10_40 },
      {
        case: 'turned a quarter anticlockwise',
        matrix: '0 20 -30 0 50 10',
        order: [1, 3, 5, 0, 2, 4],
        size: [3, 2],
        bounds: { x: 20, y: 10, width: 30, height: 20 },
      },
      {
        case: 'turned a quarter clockwise',
        matrix: '0 -20 30 0 20 30',
        order: [4, 2, 0, 5, 3, 1],
        size: [3, 2],
        bounds: { x: 20, y: 10, width: 30, height: 20 },
      },
      {
        case: 'turned and mirrored about the rising diagonal',
        matrix: '0 20 30 0 20 10',
        order: [5, 3, 1, 4, 2, 0],
        size: [3, 2],
        bounds: { x: 20, y: 10, width: 30, height: 20 },
      },
      {
        case: 'turned and mirrored about the falling diagonal',
        matrix: '0 -20 -30 0 50 30',
        order: [0, 2, 4, 1, 3, 5],
        size: [3, 2],
        bounds: { x: 20, y: 10, width: 30, height: 20 },
      },
    ] satisfies ReadonlyArray<{
      readonly case: string;
      readonly matrix: string;
      readonly order: ReadonlyArray<number>;
      readonly size: readonly [number, number];
      readonly bounds: RasterBounds;
    }>)('permutes the samples and alpha of an image $case', ({ matrix, order, size, bounds }) => {
      expect(convert(drawn(`${CMYK_IMAGE}/SMask 6 0 R`, cmykOf(PIXELS), { matrix, objects: [SOFT_MASK] })).placements).toStrictEqual(
        placed([cmykRaster(cmykOf(order), alphaOf(order), bounds, size)]),
      );
    });

    it('converts an image whose off-axis terms move a corner by exactly 0.01 pt and refuses one just over, upright and turned a quarter', () => {
      expect(convert(drawn(CMYK_IMAGE, cmykOf(PIXELS), { matrix: '20 0.01 0 30 10 40' })).placements).toStrictEqual(placed([CMYK_RASTER]));
      expect(convert(drawn(CMYK_IMAGE, cmykOf(PIXELS), { matrix: '20 0.0100001 0 30 10 40' })).placements).toStrictEqual(refusedAs('image-transform'));
      expect(convert(drawn(CMYK_IMAGE, cmykOf(PIXELS), { matrix: '0.01 20 -30 0 50 10' })).placements).toStrictEqual(
        placed([cmykRaster(cmykOf([1, 3, 5, 0, 2, 4]), undefined, { x: 20, y: 10, width: 30, height: 20 }, [3, 2])]),
      );
      expect(convert(drawn(CMYK_IMAGE, cmykOf(PIXELS), { matrix: '0.0100001 20 -30 0 50 10' })).placements).toStrictEqual(refusedAs('image-transform'));
      // Turned a quarter as Math.cos and Math.sin give it.
      const [a, b, c, d] = [Math.cos(Math.PI / 2), Math.sin(Math.PI / 2), -Math.sin(Math.PI / 2), Math.cos(Math.PI / 2)];
      expect(
        convert(drawn(CMYK_IMAGE, cmykOf(PIXELS), { matrix: '20 0 0 30 0 0' }), {
          placements: [{ matrix: [a, b, c, d, 100, 0], clip: rectangle(0, 0, 100, 200) }],
        }).placements[0]?.item?.items,
      ).toStrictEqual([cmykRaster(cmykOf([1, 3, 5, 0, 2, 4]), undefined, { x: 70, y: 0, width: 30, height: 20 }, [3, 2])]);
    });

    it('refuses an image with a side the page writes as 0 at five digits, 0.000005 long, against one of 0.0000051', () => {
      expect(blackPixel('0.0000051 0 0 30 10 40')).toStrictEqual(
        placed([cmykRaster([0, 0, 0, 255], [255], { x: 10, y: 40, width: 0.0000051, height: 30 }, [1, 1])]),
      );
      expect(blackPixel('0.000005 0 0 30 10 40')).toStrictEqual(refusedAs('image-transform'));
      expect(blackPixel('20 0 0 0.000005 10 40')).toStrictEqual(refusedAs('image-transform'));
    });

    // 0.00001 pt over 200,100 pixels is 4.998e-11 pt a pixel, which the native copy's ten digits round to 0, and over 199,900 pixels 5.003e-11.
    it('refuses an image drawn so small that the native copy writes its scale as 0, against one of fewer pixels as long', () => {
      expect(narrowMask(199_900)[0]?.refused).toStrictEqual([]);
      expect(narrowMask(200_100)).toStrictEqual(refusedAs('image-transform'));
    });

    it('refuses an image drawn 1e15 wide as off-canvas, not throwing on its scale, against one drawn inside the canvas', () => {
      expect(convert(BLACK_PAGE).placements).toStrictEqual(placed([BLACK_RASTER]));
      expect(convert(drawn(`${ONE_BY_ONE}/ColorSpace/DeviceCMYK`, [0, 0, 0, 255], { matrix: '1000000000000000 0 0 30 10 40' })).placements).toStrictEqual(
        refusedAs('off-canvas'),
      );
    });

    it('shares one sample and alpha array between every placement drawing an image the same way, and permutes once for each other way', () => {
      const document = loadDocument(sourcePdf(CMYK_PAGE));
      const turns: ReadonlyArray<AffineMatrix> = [
        [1, 0, 0, 1, 0, 0],
        [-1, 0, 0, 1, 200, 0],
        [0, 1, -1, 0, 100, 0],
        [-1, 0, 0, -1, 200, 100],
      ];
      // An outline inside the page box under every turn, so that each placement holds the raster alone.
      const placements = Array.from({ length: 200 }, (_, at): PagePlacement => ({
        matrix: turns[at % 4] ?? [1, 0, 0, 1, 0, 0],
        clip: rectangle(1, 1, 99, 99),
      }));
      const rasters = convertPageToItems(document, 0, { placements }).placements.map(({ item }) => {
        const [first, ...rest] = item?.items ?? [];
        if (first?.kind !== 'raster' || first.color.space !== 'cmyk' || rest.length > 0) {
          throw new Error('expected the raster alone');
        }
        return [first.color.samples, first.alpha] as const;
      });
      for (const [at, [samples, alpha]] of rasters.entries()) {
        expect(samples).toBe(rasters[at % 4]?.[0]);
        expect(alpha).toBe(rasters[at % 4]?.[1]);
      }
      expect(new Set(rasters.slice(0, 4).map(([samples]) => samples)).size).toBe(4);
      expect(new Set(rasters.slice(0, 4).map(([, alpha]) => alpha)).size).toBe(4);
    });
  });

  describe('image masks', () => {
    it.each([
      {
        case: 'a process colour, as constant CMYK samples',
        before: '0 0.2 0.4 1 k',
        color: { space: 'cmyk', samples: new Uint8Array([0, 51, 102, 255, 0, 51, 102, 255]) },
      },
      { case: 'a spot at full tint, with no samples', before: '/S cs 1 scn', color: { space: 'spot', spot: GOLD } },
      { case: 'a spot at tint 0.2, as samples of 51', before: '/S cs 0.2 scn', color: { space: 'spot', spot: GOLD, samples: new Uint8Array([51, 51]) } },
    ] satisfies ReadonlyArray<{ readonly case: string; readonly before: string; readonly color: RasterItem['color'] }>)(
      'paints an image mask in $case, with the mask as alpha',
      ({ before, color }) => {
        expect(convert(drawn('/Width 2/Height 1/ImageMask true', [0x40], { before, resources: `/ColorSpace<</S ${separation()}>>` })).placements).toStrictEqual(
          placed([raster(color, new Uint8Array([255, 0]), AT_10_40, [2, 1])]),
        );
      },
    );

    it('refuses an image mask painted in DeviceRGB under colour-space', () => {
      expect(convert(drawn('/Width 1/Height 1/ImageMask true', [0], { before: '1 0 0 rg' })).placements).toStrictEqual(refusedAs('color-space'));
    });
  });

  it('refuses the later of a fill and an image of one colorant with different alternates at tint 1.0, and converts both with the same', () => {
    const square = { kind: 'path', geometry: rectangle(150, 0, 160, 10), fill: { paint: { kind: 'spot', spot: GOLD, tint: 1 } } } as const;
    expect(convert(goldFill('0 0.25 0.75 0.125')).placements).toStrictEqual(placed([square, GOLD_RASTER]));
    expect(convert(goldFill('0 0.25 0.75 0.25')).placements).toStrictEqual([
      {
        item: {
          kind: 'clipGroup',
          clip: AT_ORIGIN.clip,
          items: [
            { ...square, fill: { paint: { kind: 'spot', spot: { ...GOLD, alternate: { space: 'cmyk', components: [0, 0.25, 0.75, 0.25] } }, tint: 1 } } },
          ],
        },
        refused: [{ construct: 'spot-identity', count: 1 }],
        approximated: [],
      },
    ]);
  });

  it.each([
    { case: 'a transfer function', state: '/TR<</FunctionType 2/Domain[0 1]/C0[1]/C1[0]/N 1>>', construct: 'transfer-function' },
    { case: 'a soft mask in the graphics state', state: '/SMask<</S/Alpha/G 7 0 R>>', construct: 'soft-mask' },
  ] satisfies ReadonlyArray<{ readonly case: string; readonly state: string; readonly construct: RefusedConstruct }>)(
    'refuses an image under $case',
    ({ state, construct }) => {
      const group: TestObject = {
        number: 7,
        body: streamBody('/Type/XObject/Subtype/Form/BBox[0 0 200 100]/Group<</S/Transparency>>', '0 g 0 0 200 100 re f'),
      };
      expect(convert(drawn(CMYK_IMAGE, cmykOf(PIXELS), { ...withState(state), objects: [group] })).placements).toStrictEqual(refusedAs(construct));
    },
  );

  it('converts an image under 24 nested clips and refuses one under 25 as nesting-depth, where a fill under 25 converts', () => {
    // A raster spends two levels, its q and the image operator's, and a path one; with the placement's clipping group they fill the page's 27.
    const image = 'q 20 0 0 30 10 40 cm /I Do Q';
    expect(convert(under(24, image)).placements).toStrictEqual(placed([nested(24, BLACK_RASTER)]));
    expect(convert(under(25, image)).placements).toStrictEqual(refusedAs('nesting-depth'));
    expect(convert(under(25, '0 0 0 1 k 0 0 5 5 re f')).placements).toStrictEqual(placed([nested(25, BLACK_SQUARE)]));
  });

  it('puts an image at alpha constant 0.5 alone in a group of that opacity inside its clip, and drops one at alpha constant 0', () => {
    expect(convert(clipped('0.5')).placements).toStrictEqual(
      placed([{ kind: 'clipGroup', clip: rectangle(5, 5, 55, 55), items: [{ kind: 'group', opacity: 0.5, items: [CMYK_RASTER] }] }]),
    );
    expect(convert(clipped('0')).placements).toStrictEqual([{ item: undefined, refused: [], approximated: [] }]);
  });

  it('writes a raster that reads back with its samples, alpha and bounds', () => {
    const placement: PagePlacement = { matrix: [0, 1, -1, 0, 300, 50], clip: rectangle(200, 50, 300, 250) };
    const { placements } = convert(CMYK_PAGE, { placements: [placement] });
    const file = write(placements[0]?.item === undefined ? [] : [placements[0].item]);
    const [group] = readIllustratorPdf(file, { zstandard: decodeZstandard }).document.layers[0]?.items ?? [];
    // x' = 300 − y, y' = 50 + x: the image's box from 10 40 to 30 70 lands on 230 60 to 260 80, turned a quarter.
    expect(group?.kind === 'clipGroup' ? group.items : []).toStrictEqual([
      { ...cmykRaster(cmykOf([1, 3, 5, 0, 2, 4]), alphaOf([1, 3, 5, 0, 2, 4]), { x: 230, y: 60, width: 30, height: 20 }, [3, 2]), locked: false },
    ]);
  });

  it('reads each image once however many placements and paints draw it, so that one placement and 200 charge the same', () => {
    // The image drawn twice, and a fill.
    const page: SourcePage = { ...CMYK_PAGE, content: 'q 20 0 0 30 10 40 cm /I Do Q q 20 0 0 30 100 40 cm /I Do Q 0 0 0 1 k 0 0 5 5 re f' };
    const processed = (count: number): number => {
      const document = loadDocument(sourcePdf(page));
      const budget = createBudget([document]);
      const placements = Array.from({ length: count }, (_, at): PagePlacement => ({
        matrix: [1, 0, 0, 1, 0, 200 * at],
        clip: rectangle(0, 200 * at, 200, 200 * at + 100),
      }));
      budget.run(() => convertPageToItems(document, 0, { placements }));
      return budget.processedBytes.spent;
    };
    expect([processed(1), processed(200)]).toStrictEqual([6035, 6035]);
  });

  it('builds a tint transform once for every image whose Separation space reads it from one object, so that 200 such images charge the reads of their own data alone', () => {
    // A Type 4 transform of about 2,000 operators that gives Gold's alternate: t ↦ (0, 0.25t, 0.75t, 0.125t), after adding and taking away 1 a thousand times.
    const transform = {
      number: 7,
      body: streamBody(
        '/FunctionType 4/Domain[0 1]/Range[0 1 0 1 0 1 0 1]',
        `{ ${'1 add 1 sub '.repeat(1000)}dup 0.25 mul exch dup 0.75 mul exch 0.125 mul 0 4 1 roll }`,
      ),
    };
    const processed = (count: number): number => {
      const images = Array.from({ length: count }, (_, at) =>
        imageObject(10 + at, `${ONE_BY_ONE}/ColorSpace${separation('Gold', '/DeviceCMYK 7 0 R')}`, [at % 256]),
      );
      const page: SourcePage = {
        content: images.map(({ number }) => `q 20 0 0 30 10 40 cm /I${String(number)} Do Q`).join(' '),
        resources: `/XObject<<${images.map(({ number }) => `/I${String(number)} ${String(number)} 0 R`).join('')}>>`,
        objects: [transform, ...images],
      };
      const document = loadDocument(sourcePdf(page));
      const budget = createBudget([document]);
      budget.run(() => convertPageToItems(document, 0, { placements: [AT_ORIGIN] }));
      return budget.processedBytes.spent;
    };
    expect([processed(1), processed(200)]).toStrictEqual([42_442, 650_234]);
  });

  describe('maxTintEvaluationBytes', () => {
    // Gold's alternate through a calculator program, t ↦ (0, 0.25t, 0.75t, 0.125t), as object 7.
    const PROGRAM = '{ dup 0.25 mul exch dup 0.75 mul exch 0.125 mul 0 4 1 roll }';
    const GOLD_PROGRAM = { number: 7, body: streamBody('/FunctionType 4/Domain[0 1]/Range[0 1 0 1 0 1 0 1]', PROGRAM) };
    // A stitching function over object 7 below tint 0.5 and Gold's Type 2 function above it: an evaluation counts 64, one for each of the two subfunctions, and the costlier of them, 64 and the program's bytes, not both.
    const STITCHED = `<</FunctionType 3/Domain[0 1]/Functions[7 0 R ${GOLD_FUNCTION}]/Bounds[0.5]/Encode[0 0.5 0.5 1]>>`;
    const STITCHED_WEIGHT = 64 + 2 + 64 + PROGRAM.length;
    // The evaluations and the program's bytes, which the call decodes once for both transforms and counts at 37 bytes each, the byte and the 36 a calculator program holds besides it.
    const DISTINCT_COUNTED = 5 * STITCHED_WEIGHT + 37 * PROGRAM.length;
    // Images 10 and 11, 2 by 1, each with its own direct colour space and stitching function, so that nothing they read is kept between them: each transform is evaluated at tint 1.0 and at the levels its image holds but 255, which is tint 1.0, five evaluations in all.
    const DISTINCT_PAGE: SourcePage = {
      content: 'q 20 0 0 30 10 40 cm /I10 Do Q q 20 0 0 30 100 40 cm /I11 Do Q',
      resources: '/XObject<</I10 10 0 R/I11 11 0 R>>',
      objects: [
        GOLD_PROGRAM,
        imageObject(10, `/Width 2/Height 1/BitsPerComponent 8/ColorSpace${separation('Gold', `/DeviceCMYK ${STITCHED}`)}`, [0, 128]),
        imageObject(11, `/Width 2/Height 1/BitsPerComponent 8/ColorSpace${separation('Gold', `/DeviceCMYK ${STITCHED}`)}`, [64, 255]),
      ],
    };

    it('counts each evaluation of a direct stitching function at 64, one for each subfunction and its costliest subfunction, five of them and the program decoded once within what they count and throwing one byte short', () => {
      expect(convert(DISTINCT_PAGE, { maxTintEvaluationBytes: DISTINCT_COUNTED }).placements).toStrictEqual(
        placed([
          raster({ space: 'spot', spot: GOLD, samples: new Uint8Array([0, 128]) }, opaque(2), AT_10_40, [2, 1]),
          raster({ space: 'spot', spot: GOLD, samples: new Uint8Array([64, 255]) }, opaque(2), { x: 100, y: 40, width: 20, height: 30 }, [2, 1]),
        ]),
      );
      const past = (): PageItems => convert(DISTINCT_PAGE, { maxTintEvaluationBytes: DISTINCT_COUNTED - 1 });
      expect(past).toThrow(ResourceLimitError);
      expect(past).toThrow(expect.objectContaining({ illustratorReason: 'max-tint-evaluation-bytes' }));
    });

    // `count` 1 by 1 images at levels 0 to count − 1 whose Separation space is object 8, a direct stitching function over a Type 4 transform of about 2,000 operators at object 7 that gives Gold's alternate after adding and taking away 1 a thousand times.
    const LONG_PROGRAM = `{ ${'1 add 1 sub '.repeat(1000)}dup 0.25 mul exch dup 0.75 mul exch 0.125 mul 0 4 1 roll }`;
    const LONG_WEIGHT = 64 + 1 + 64 + LONG_PROGRAM.length;
    const sharedSpace = (count: number): SourcePage => {
      const images = Array.from({ length: count }, (_, at) => imageObject(10 + at, `${ONE_BY_ONE}/ColorSpace 8 0 R`, [at]));
      return {
        content: images.map(({ number }) => `q 20 0 0 30 10 40 cm /I${String(number)} Do Q`).join(' '),
        resources: `/XObject<<${images.map(({ number }) => `/I${String(number)} ${String(number)} 0 R`).join('')}>>`,
        objects: [
          { number: 7, body: streamBody('/FunctionType 4/Domain[0 1]/Range[0 1 0 1 0 1 0 1]', LONG_PROGRAM) },
          { number: 8, body: separation('Gold', '/DeviceCMYK <</FunctionType 3/Domain[0 1]/Functions[7 0 R]/Bounds[]/Encode[0 1]>>') },
          ...images,
        ],
      };
    };

    // The processed bytes a conversion of `count` such images charges, within exactly the bytes count + 1 evaluations and the program, decoded once at 37 bytes a byte, count.
    const processedShared = (count: number): number => {
      const document = loadDocument(sourcePdf(sharedSpace(count)));
      const budget = createBudget([document]);
      budget.run(() =>
        convertPageToItems(document, 0, { placements: [AT_ORIGIN], maxTintEvaluationBytes: (count + 1) * LONG_WEIGHT + 37 * LONG_PROGRAM.length }),
      );
      return budget.processedBytes.spent;
    };
    const pastShared = (): PageItems => convert(sharedSpace(200), { maxTintEvaluationBytes: 201 * LONG_WEIGHT + 37 * LONG_PROGRAM.length - 1 });

    it('builds a direct transform once for every image whose space is one object, so that 200 images evaluate it 201 times and charge the reads of their own data alone', () => {
      expect([processedShared(1), processedShared(200)]).toStrictEqual([44_652, 539_014]);
      expect(pastShared).toThrow(ResourceLimitError);
      expect(pastShared).toThrow(expect.objectContaining({ illustratorReason: 'max-tint-evaluation-bytes' }));
    });

    // A 1 by 1 image at tint 1.0 whose transform stitches Type 0 functions at objects 7, 8 and 9, 2 samples of Gold's alternate each with data that decodes to 100, 200 and 300 bytes from ASCIIHexDecode text twice as long, and Gold's Type 2 function last, the only one its one evaluation, at tint 1.0, runs.
    const SAMPLED_PAGE = drawn(
      `${ONE_BY_ONE}/ColorSpace${separation('Gold', `/DeviceCMYK <</FunctionType 3/Domain[0 1]/Functions[7 0 R 8 0 R 9 0 R ${GOLD_FUNCTION}]/Bounds[0.25 0.5 0.75]/Encode[0 1 0 1 0 1 0 1]>>`)}`,
      [255],
      {
        objects: (
          [
            [7, 100],
            [8, 200],
            [9, 300],
          ] as const
        ).map(([number, bytes]) => ({
          number,
          body: streamBody(
            '/FunctionType 0/Domain[0 1]/Range[0 1 0 1 0 1 0 1]/Size[2]/BitsPerSample 8/Filter/ASCIIHexDecode',
            hex([0, 0, 0, 0, 0, 64, 191, 32, ...Array.from({ length: bytes - 8 }, () => 7)]),
          ),
        })),
      },
    );
    // The decoded bytes of the three streams, each counted once, and the one evaluation: 64, one for each of the four subfunctions and the costliest of them, 64 and 300.
    const SAMPLED_DECODED = 100 + 200 + 300;
    const SAMPLED_COUNTED = SAMPLED_DECODED + 64 + 4 + 64 + 300;

    // The reason of the ResourceLimitError a conversion of `page` throws within `maxTintEvaluationBytes`, the document loaded with `load`, and the reason of its cause where that is one too.
    const refusal = (
      page: SourcePage,
      maxTintEvaluationBytes: number,
      load: { readonly maxDecodedBytes?: number } = {},
    ): { readonly reason: string; readonly cause: unknown } => {
      try {
        convertDocument(loadDocument(sourcePdf(page), load), { maxTintEvaluationBytes });
      } catch (error: unknown) {
        if (error instanceof ResourceLimitError) {
          const reason = error instanceof IllustratorResourceLimitError ? error.illustratorReason : error.reason;
          return { reason, cause: error.cause instanceof ResourceLimitError ? error.cause.reason : error.cause };
        }
        throw error;
      }
      return expect.fail('the conversion did not throw');
    };

    it('counts the decoded data of every subfunction stream a stitching transform holds besides its evaluations, passing within what they count and throwing one byte short', () => {
      expect(convert(SAMPLED_PAGE, { maxTintEvaluationBytes: SAMPLED_COUNTED }).placements).toStrictEqual(placed([GOLD_RASTER]));
      expect(refusal(SAMPLED_PAGE, SAMPLED_COUNTED - 1)).toStrictEqual({ reason: 'max-tint-evaluation-bytes', cause: undefined });
    });

    it('decodes each subfunction stream capped at the allowance left, refusing the stream past it from its decode', () => {
      expect(refusal(SAMPLED_PAGE, SAMPLED_DECODED)).toStrictEqual({ reason: 'max-tint-evaluation-bytes', cause: undefined });
      expect(refusal(SAMPLED_PAGE, SAMPLED_DECODED - 1)).toStrictEqual({ reason: 'max-tint-evaluation-bytes', cause: 'max-decoded-bytes' });
    });

    it("leaves a refusal of the document's maxDecodedBytes, smaller than the allowance left, as the decode throws it", () => {
      expect(refusal(SAMPLED_PAGE, SAMPLED_COUNTED, { maxDecodedBytes: 299 })).toStrictEqual({ reason: 'max-decoded-bytes', cause: undefined });
    });

    // A 1 by 1 image at tint 1.0 whose transform stitches Gold's calculator program at object 7, whose data decodes from ASCIIHexDecode text and whose FunctionType is object 12, and Gold's Type 2 function last, the only one its one evaluation, at tint 1.0, runs.
    const CALCULATOR_PAGE = drawn(
      `${ONE_BY_ONE}/ColorSpace${separation('Gold', `/DeviceCMYK <</FunctionType 3/Domain[0 1]/Functions[7 0 R ${GOLD_FUNCTION}]/Bounds[0.5]/Encode[0 1 0 1]>>`)}`,
      [255],
      {
        objects: [
          {
            number: 7,
            body: streamBody(
              '/FunctionType 12 0 R/Domain[0 1]/Range[0 1 0 1 0 1 0 1]/Filter/ASCIIHexDecode',
              hex(Array.from(PROGRAM, character => character.charCodeAt(0))),
            ),
          },
          { number: 12, body: '4' },
        ],
      },
    );
    // The program's decoded bytes at 37 each, the byte and the 36 a calculator program holds besides it, and the one evaluation: 64, one for each of the two subfunctions and the costliest of them, 64 and the program's bytes.
    const CALCULATOR_DECODED = 37 * PROGRAM.length;
    const CALCULATOR_COUNTED = CALCULATOR_DECODED + 64 + 2 + 64 + PROGRAM.length;

    it('counts a calculator subfunction stream a stitching transform holds at 37 bytes for each decoded byte besides its evaluations, passing within what they count and throwing one byte short', () => {
      expect(convert(CALCULATOR_PAGE, { maxTintEvaluationBytes: CALCULATOR_COUNTED }).placements).toStrictEqual(placed([GOLD_RASTER]));
      expect(refusal(CALCULATOR_PAGE, CALCULATOR_COUNTED - 1)).toStrictEqual({ reason: 'max-tint-evaluation-bytes', cause: undefined });
    });

    it('decodes a calculator subfunction stream capped at what the allowance left counts for at 37 bytes a byte, refusing it from its decode past that', () => {
      expect(refusal(CALCULATOR_PAGE, CALCULATOR_DECODED)).toStrictEqual({ reason: 'max-tint-evaluation-bytes', cause: undefined });
      expect(refusal(CALCULATOR_PAGE, CALCULATOR_DECODED - 1)).toStrictEqual({ reason: 'max-tint-evaluation-bytes', cause: 'max-decoded-bytes' });
      // An allowance under 37, which counts for no byte of the program.
      expect(refusal(CALCULATOR_PAGE, 36)).toStrictEqual({ reason: 'max-tint-evaluation-bytes', cause: 'max-decoded-bytes' });
      // What the program and the evaluation count with the program at one byte a byte, as a sampled stream's data counts.
      expect(refusal(CALCULATOR_PAGE, 2 * PROGRAM.length + 64 + 2 + 64)).toStrictEqual({ reason: 'max-tint-evaluation-bytes', cause: 'max-decoded-bytes' });
    });

    it.each([-1, 1.5, Number.POSITIVE_INFINITY])('refuses a maxTintEvaluationBytes of %s', maxTintEvaluationBytes => {
      const refused = (): PageItems => convert(GOLD_PAGE, { maxTintEvaluationBytes });
      expect(refused).toThrow(InvalidArgumentError);
      expect(refused).toThrow(expect.objectContaining({ argument: 'options.maxTintEvaluationBytes' }));
    });
  });

  describe('maxRasterBytes', () => {
    it('allocates the 4 samples and 1 alpha of a 1 by 1 CMYK image within 5 bytes and throws at 4', () => {
      expect(convert(BLACK_PAGE, { maxRasterBytes: 5 }).placements).toStrictEqual(placed([BLACK_RASTER]));
      const past = (): PageItems => convert(BLACK_PAGE, { maxRasterBytes: 4 });
      expect(past).toThrow(ResourceLimitError);
      expect(past).toThrow(expect.objectContaining({ illustratorReason: 'max-raster-bytes' }));
    });

    it('counts a plane for each colour an image mask is painted in, 2 + 8 + 8 bytes for a 2 by 1 mask in two colours', () => {
      const twice = drawn('/Width 2/Height 1/ImageMask true', [0x40], { before: '0 0 0 1 k' });
      const page: SourcePage = { ...twice, content: `${twice.content} 0 0 0.2 1 k q 20 0 0 30 100 40 cm /I Do Q` };
      expect(convert(page, { maxRasterBytes: 18 }).placements).toStrictEqual(
        placed([
          cmykRaster([0, 0, 0, 255, 0, 0, 0, 255], [255, 0], AT_10_40, [2, 1]),
          cmykRaster([0, 0, 51, 255, 0, 0, 51, 255], [255, 0], { x: 100, y: 40, width: 20, height: 30 }, [2, 1]),
        ]),
      );
      const past = (): PageItems => convert(page, { maxRasterBytes: 17 });
      expect(past).toThrow(ResourceLimitError);
      expect(past).toThrow(expect.objectContaining({ illustratorReason: 'max-raster-bytes' }));
    });

    it('counts the planes of each orientation an image is permuted into, 30 bytes for a 2 by 3 image and its soft mask drawn upright and 60 drawn mirrored too', () => {
      const page: SourcePage = { ...CMYK_PAGE, content: 'q 20 0 0 30 10 40 cm /I Do Q q -20 0 0 30 130 40 cm /I Do Q' };
      expect(convert(page, { maxRasterBytes: 60 }).placements).toStrictEqual(
        placed([
          cmykRaster(cmykOf(PIXELS), alphaOf(PIXELS)),
          cmykRaster(cmykOf([1, 0, 3, 2, 5, 4]), alphaOf([1, 0, 3, 2, 5, 4]), { x: 110, y: 40, width: 20, height: 30 }),
        ]),
      );
      const past = (): PageItems => convert(page, { maxRasterBytes: 59 });
      expect(past).toThrow(ResourceLimitError);
      expect(past).toThrow(expect.objectContaining({ illustratorReason: 'max-raster-bytes' }));
      expect(convert(CMYK_PAGE, { maxRasterBytes: 30 }).placements).toStrictEqual(placed([cmykRaster(cmykOf(PIXELS), alphaOf(PIXELS))]));
    });

    // Each plane is reserved before its rows are read, so one byte short of the planes up to it the call throws max-raster-bytes even where maxProcessedBytes, one byte short of those rows, would refuse the rows; at the planes up to it the rows are read and refused.
    it.each([
      { case: 'the alpha of an image mask', page: MASK_PAGE, kept: MASK_RASTER, planes: 327_680, through: 65_536, rows: 8192 },
      { case: 'the alpha of a soft mask', page: SOFT_MASKED_PAGE, kept: SOFT_MASKED_RASTER, planes: 81_920, through: 16_384, rows: 16_384 },
      { case: 'the samples of a colour image', page: SOFT_MASKED_PAGE, kept: SOFT_MASKED_RASTER, planes: 81_920, through: 81_920, rows: 65_536 },
    ])('reserves $case before reading its rows', ({ page, kept, planes, through, rows }) => {
      expect(convert(page, { maxRasterBytes: planes }).placements).toStrictEqual(placed([kept]));
      const reserved =
        (maxRasterBytes: number): (() => PageItems) =>
        () =>
          convert(page, { maxRasterBytes, maxProcessedBytes: rows - 1 });
      expect(reserved(through - 1)).toThrow(ResourceLimitError);
      expect(reserved(through - 1)).toThrow(expect.objectContaining({ illustratorReason: 'max-raster-bytes' }));
      expect(reserved(through)).toThrow(ResourceLimitError);
      expect(reserved(through)).toThrow(expect.objectContaining({ reason: 'max-processed-bytes' }));
    });

    // A 2 by 2 image mask whose data ends after its first row, a 1 by 2 image whose 1 by 2 soft mask does, or a 1 by 2 image whose own data does, followed by an image J at x 100 whose planes take `limit` bytes.
    const ONE_AT_100 = {
      next: imageObject(7, `${ONE_BY_ONE}/ColorSpace/DeviceCMYK`, [0, 0, 0, 255]),
      kept: cmykRaster([0, 0, 0, 255], [255], { x: 100, y: 40, width: 20, height: 30 }, [1, 1]),
      limit: 5,
    };
    it.each([
      { case: 'an image mask', image: imageObject(5, '/Width 2/Height 2/ImageMask true', [0x40]), objects: [], ...ONE_AT_100 },
      {
        case: 'a soft mask',
        image: imageObject(5, '/Width 1/Height 2/ColorSpace/DeviceCMYK/BitsPerComponent 8/SMask 6 0 R', [0, 0, 0, 255, 0, 0, 0, 255]),
        objects: [imageObject(6, '/Width 1/Height 2/ColorSpace/DeviceGray/BitsPerComponent 8', [128])],
        ...ONE_AT_100,
      },
      // The image's 2 bytes of alpha and 8 of samples are reserved before its rows are read, so J's 10 bytes of planes are the least the call can pass with.
      {
        case: 'a colour image',
        image: imageObject(5, '/Width 1/Height 2/ColorSpace/DeviceCMYK/BitsPerComponent 8', [0, 0, 0, 255]),
        objects: [],
        next: imageObject(7, '/Width 2/Height 1/BitsPerComponent 8/ColorSpace/DeviceCMYK', [0, 0, 0, 255, 255, 0, 0, 0]),
        kept: cmykRaster([0, 0, 0, 255, 255, 0, 0, 0], [255, 255], { x: 100, y: 40, width: 20, height: 30 }, [2, 1]),
        limit: 10,
      },
    ])('refuses $case whose data ends early as image-data and gives its planes back to the next image', ({ image, objects, next, kept, limit }) => {
      const page: SourcePage = {
        content: 'q 0 0 0 1 k 20 0 0 30 10 40 cm /I Do Q q 20 0 0 30 100 40 cm /J Do Q',
        resources: '/XObject<</I 5 0 R/J 7 0 R>>',
        objects: [image, ...objects, next],
      };
      expect(convert(page, { maxRasterBytes: limit }).placements).toStrictEqual(placed([kept], [{ construct: 'image-data', count: 1 }]));
      const past = (): PageItems => convert(page, { maxRasterBytes: limit - 1 });
      expect(past).toThrow(ResourceLimitError);
      expect(past).toThrow(expect.objectContaining({ illustratorReason: 'max-raster-bytes' }));
    });

    // 1 by 2 CMYK pixels, 8 bytes of samples and 2 of alpha, which a quarter turn permutes into as many again.
    it('permutes nothing for a turned image off the canvas, as for an upright one', () => {
      const image = '/Width 1/Height 2/BitsPerComponent 8/ColorSpace/DeviceCMYK';
      const samples = [1, 2, 3, 4, 5, 6, 7, 8];
      const at = (matrix: string, maxRasterBytes: number) => convert(drawn(image, samples, { matrix }), { maxRasterBytes }).placements;
      expect(at('20 0 0 30 90000 0', 10)).toStrictEqual(refusedAs('off-canvas'));
      expect(at('0 20 -30 0 90000 0', 10)).toStrictEqual(refusedAs('off-canvas'));
      expect(at('0 20 -30 0 50 10', 18)[0]?.refused).toStrictEqual([]);
      expect(() => at('0 20 -30 0 50 10', 17)).toThrow(expect.objectContaining({ illustratorReason: 'max-raster-bytes' }));
    });

    it('reads no image under more nested clips than any placement writes', () => {
      const deep = under(40, 'q 20 0 0 30 10 40 cm /I Do Q');
      expect(convert(deep, { maxRasterBytes: 1 }).placements).toStrictEqual(refusedAs('nesting-depth'));
      // An image whose data ends early is refused for its depth too.
      expect(convert({ ...deep, objects: [imageObject(5, CMYK_IMAGE, [1, 2, 3])] }).placements).toStrictEqual(refusedAs('nesting-depth'));
    });

    it.each([-1, 1.5, Number.POSITIVE_INFINITY])('refuses a maxRasterBytes of %s', maxRasterBytes => {
      const refused = (): PageItems => convert(BLACK_PAGE, { maxRasterBytes });
      expect(refused).toThrow(InvalidArgumentError);
      expect(refused).toThrow(expect.objectContaining({ argument: 'options.maxRasterBytes' }));
    });
  });

  it.each([
    { image: 'a DeviceCMYK image', colorSpace: '/DeviceCMYK', data: [0, 0, 0, 255], approximated: [{ approximation: 'blending-space-dropped', count: 1 }] },
    // Its plate is not converted (ISO 32000-1:2008, 11.7.3).
    { image: 'no Separation image', colorSpace: separation(), data: [255], approximated: [] },
  ])('lists $image in an isolated DeviceRGB group as blending-space-dropped', ({ colorSpace, data, approximated }) => {
    const page: SourcePage = {
      content: '/F Do',
      resources: '/XObject<</F 6 0 R>>',
      objects: [
        imageObject(5, `${ONE_BY_ONE}/ColorSpace${colorSpace}`, data),
        {
          number: 6,
          body: streamBody(
            '/Type/XObject/Subtype/Form/BBox[0 0 200 100]/Group<</S/Transparency/I true/CS/DeviceRGB>>/Resources<</XObject<</I 5 0 R>>>>',
            'q 20 0 0 30 10 40 cm /I Do Q',
          ),
        },
      ],
    };
    expect(convert(page).placements[0]?.approximated).toStrictEqual(approximated);
  });

  describe('Default colour spaces', () => {
    it('lists a DeviceCMYK image under an ICCBased DefaultCMYK as icc-profile-dropped, as it does a fill', () => {
      expect(convert(defaulted(true, true)).placements).toStrictEqual(
        placed([IN_FORM([BLACK_SQUARE, BLACK_RASTER])], [], [{ approximation: 'icc-profile-dropped', count: 2 }]),
      );
    });

    // ISO 32000-1:2008, 8.6.3: a space without parameters may be written as an array of its family's name alone.
    it.each(['[/DeviceCMYK]', '[/Indexed[/DeviceCMYK]255 7 0 R]'])('converts an image in %s as in the name, under a DefaultCMYK and without one', space => {
      const image = (defaults: string): SourcePage =>
        drawn(`${ONE_BY_ONE}/ColorSpace${space}`, space === '[/DeviceCMYK]' ? [0, 0, 0, 255] : [1], {
          resources: defaults,
          objects: [
            { number: 7, body: streamBody('', latin1Text(Uint8Array.from({ length: 1024 }, (_, at) => (at === 7 ? 255 : 0)))) },
            { number: 8, body: '[/ICCBased 9 0 R]' },
            { number: 9, body: streamBody('/N 4', '') },
          ],
        });
      expect([convert(image('')).placements, convert(image(DEFAULT_CMYK)).placements]).toStrictEqual([
        placed([BLACK_RASTER]),
        placed([BLACK_RASTER], [], [{ approximation: 'icc-profile-dropped', count: 1 }]),
      ]);
    });

    it('converts a Separation image whose alternate, and one whose soft mask, is in a device space written as an array', () => {
      const gold = (alternate: string) => convert(drawn(`${ONE_BY_ONE}/ColorSpace${separation('Gold', `${alternate} ${GOLD_FUNCTION}`)}`, [128])).placements;
      expect(gold('[/DeviceCMYK]')).toStrictEqual(placed([raster({ space: 'spot', spot: GOLD, samples: Uint8Array.of(128) }, opaque(1), undefined, [1, 1])]));
      const mask = imageObject(6, '/Width 2/Height 3/ColorSpace[/DeviceGray]/BitsPerComponent 8', alphaOf(PIXELS));
      expect(convert(softMasked(mask)).placements).toStrictEqual(placed([cmykRaster(cmykOf(PIXELS), alphaOf(PIXELS))]));
    });

    it('refuses a DeviceCMYK image and a fill as default-color-space where the form gives a DefaultCMYK the page does not', () => {
      expect(convert(defaulted(false, true)).placements).toStrictEqual([
        { item: undefined, refused: [{ construct: 'default-color-space', count: 2 }], approximated: [] },
      ]);
    });

    // Glyph a draws the image and a square in DeviceCMYK. The font's Resources alone give the DefaultCMYK, or the page's too.
    it.each([
      { from: 'the font alone', onPage: '', refused: [{ construct: 'default-color-space', count: 2 }], approximated: [] },
      { from: 'the font and the page', onPage: DEFAULT_CMYK, refused: [], approximated: [{ approximation: 'icc-profile-dropped', count: 2 }] },
    ] as const)('judges an image and a fill of a Type 3 glyph alike under a DefaultCMYK of $from', ({ onPage, refused, approximated }) => {
      const [converted] = convert({
        content: 'BT /T3 1 Tf (a) Tj ET',
        resources: `/Font<</T3 6 0 R>>${onPage}`,
        objects: [
          imageObject(5, `${ONE_BY_ONE}/ColorSpace/DeviceCMYK`, [0, 0, 0, 255]),
          {
            number: 6,
            body: `<</Type/Font/Subtype/Type3/FontBBox[0 0 200 100]/FontMatrix[1 0 0 1 0 0]/CharProcs<</a 7 0 R>>/Encoding<</Differences[97/a]>>/FirstChar 97/LastChar 97/Widths[1]/Resources<</XObject<</I 5 0 R>>${DEFAULT_CMYK}>>>>`,
          },
          { number: 7, body: streamBody('', '1 0 d0 q 20 0 0 30 10 40 cm /I Do Q 0 0 0 1 k 50 40 20 30 re f') },
          { number: 8, body: '[/ICCBased 9 0 R]' },
          { number: 9, body: streamBody('/N 4', '') },
        ],
      }).placements;
      expect([converted?.refused, converted?.approximated]).toStrictEqual([refused, approximated]);
    });

    it('refuses a Separation image and fill whose DeviceCMYK alternate a DefaultCMYK replaces as colour-space', () => {
      expect(convert(defaulted(true, true, separation(), '/S cs 1 scn')).placements).toStrictEqual([
        { item: undefined, refused: [{ construct: 'color-space', count: 2 }], approximated: [] },
      ]);
    });
  });
});
