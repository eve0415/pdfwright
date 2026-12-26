import type { Rgba } from '../../testing/imagePage.ts';
import type { TestObject } from '../../testing/pdfBuilder.ts';

import { describe, expect, it } from 'vitest';

import { decodeJpeg } from '../../jpeg/decodeJpeg.ts';
import { gammaCurveTag, iccProfileBytes } from '../../testing/iccProfileBytes.ts';
import { CLEAR, imageObject, PLACEHOLDER, renderImagePage, rgbaRows, streamObject } from '../../testing/imagePage.ts';
import { AC_EOB, DC_CATEGORIES, dcBits, dcJpeg, dht, dqt, entropyBytes, jpeg, Q_EIGHT, sof, sos } from '../../testing/jpegFixture.ts';

// Every page here is drawn at 72 pixels per inch on a transparent background, so that one point is one pixel and a pixel an image covers whole holds the colour drawn with the alpha drawn: source alpha 255 × 255 × a / 255 over nothing composites to alpha a and the colour itself.

// 2 by 2 RGB samples, rows top to bottom.
const COLOURS = [
  [200, 100, 50],
  [30, 60, 90],
  [120, 180, 240],
  [250, 10, 130],
] as const;
const SAMPLES = Uint8Array.from(COLOURS.flat());

const withAlpha = ([red, green, blue]: readonly [number, number, number], alpha: number): Rgba => [red, green, blue, alpha];

// Image 100, the 2 by 2 RGB samples with the entries `entries`, drawn at its size beside `objects`.
const drawMasked = (entries: string, objects: ReadonlyArray<TestObject>, samples: Uint8Array = SAMPLES) =>
  renderImagePage({
    width: 2,
    height: 2,
    content: '2 0 0 2 0 0 cm /Im1 Do',
    objects: [imageObject(100, `/Width 2/Height 2/ColorSpace/DeviceRGB/BitsPerComponent 8${entries}`, samples), ...objects],
  });

// The colour 200 100 50 at `alpha`, clear where it is 0.
const orange = (alpha: number): Rgba => (alpha === 0 ? CLEAR : [200, 100, 50, alpha]);

const softMask = (number: number, entries: string, data: Uint8Array): TestObject =>
  streamObject(number, `/Type/XObject/Subtype/Image/ColorSpace/DeviceGray${entries}`, data);

// The detail of image /Im1's warning when its data or its mask's is damaged and the rows after the damage are not drawn.
const ROWS_NOT_DRAWN: unknown = expect.stringMatching(/^image \/Im1 \(100 0 R\) is damaged: the rows after its damage are not drawn: /u);

// Image 101, a 2 by 2 soft mask in `space` whose four samples are 255, 77, 0 and 200.
const maskIn = (space: string): TestObject =>
  streamObject(101, `/Type/XObject/Subtype/Image/Width 2/Height 2${space}/BitsPerComponent 8`, Uint8Array.of(255, 77, 0, 200));

describe('soft masks', () => {
  it('takes each sample alpha from an SMask of the image size (ISO 32000-1:2008, 11.6.5.3)', () => {
    // A sample of alpha 0 adds nothing, so its pixel stays clear.
    const page = drawMasked('/SMask 101 0 R', [softMask(101, '/Width 2/Height 2/BitsPerComponent 8', Uint8Array.of(255, 77, 0, 200))]);
    expect([...page.rgba]).toStrictEqual(rgbaRows([withAlpha(COLOURS[0], 255), withAlpha(COLOURS[1], 77)], [CLEAR, withAlpha(COLOURS[3], 200)]));
    expect(page.warnings).toStrictEqual([]);
  });

  it('repeats decoded grey rows with their own alpha when enlarged and mirrored', () => {
    const page = renderImagePage({
      width: 2,
      height: 4,
      content: '-2 0 0 4 2 0 cm /Im1 Do',
      objects: [
        imageObject(100, '/Width 2/Height 2/ColorSpace/DeviceGray/BitsPerComponent 2/Decode[1 0]/SMask 101 0 R', Uint8Array.of(0x10, 0xb0)),
        softMask(101, '/Width 2/Height 2/BitsPerComponent 8', Uint8Array.of(255, 77, 0, 200)),
      ],
    });
    const top: Array<Rgba> = [
      [170, 170, 170, 77],
      [255, 255, 255, 255],
    ];
    const bottom: Array<Rgba> = [[0, 0, 0, 200], CLEAR];
    expect([...page.rgba]).toStrictEqual(rgbaRows(top, top, bottom, bottom));
    expect(page.warnings).toStrictEqual([]);
  });

  it('reads the same cropped columns from byte RGB samples and a soft mask', () => {
    // The page shows source columns 2 and 3, with one more column on each side in the sampling window.
    const page = renderImagePage({
      width: 2,
      height: 1,
      content: '6 0 0 1 -2 0 cm /Im1 Do',
      objects: [
        imageObject(
          100,
          '/Width 6/Height 1/ColorSpace/DeviceRGB/BitsPerComponent 8/SMask 101 0 R',
          Uint8Array.from({ length: 18 }, (_, i) => 10 * i),
        ),
        softMask(101, '/Width 6/Height 1/BitsPerComponent 8', Uint8Array.of(1, 2, 113, 201, 5, 6)),
      ],
    });
    expect([...page.rgba]).toStrictEqual(
      rgbaRows([
        [60, 70, 80, 113],
        [90, 100, 110, 201],
      ]),
    );
  });

  it('removes the Matte the colours were blended with, in each component, clamped to the codes', () => {
    // The Matte 0.2 0.6 1 is the codes m = 51, 153 and 255, and a stored component c′ of a sample of alpha a is c = m + (c′ − m) × 255 / a.
    // Alpha 77, c′ 100 120 230: 51 + 49 × 255 / 77 = 213.27 → 213, 153 − 33 × 255 / 77 = 43.71 → 44, 255 − 25 × 255 / 77 = 172.21 → 172.
    // Alpha 200, c′ 240 200 250: 51 + 189 × 1.275 = 291.98, clamped to 255; 153 + 47 × 1.275 = 212.93 → 213; 255 − 5 × 1.275 = 248.63 → 249.
    // Alpha 255 keeps its colour, and alpha 0 draws nothing. Ignoring the Matte would draw the stored colours.
    const stored = Uint8Array.of(200, 100, 50, 100, 120, 230, 120, 180, 240, 240, 200, 250);
    const page = drawMasked('/SMask 101 0 R', [softMask(101, '/Width 2/Height 2/BitsPerComponent 8/Matte[0.2 0.6 1]', Uint8Array.of(255, 77, 0, 200))], stored);
    expect([...page.rgba]).toStrictEqual(
      rgbaRows(
        [
          [200, 100, 50, 255],
          [213, 44, 172, 77],
        ],
        [CLEAR, [255, 213, 249, 200]],
      ),
    );
    expect(page.warnings).toStrictEqual([]);
  });

  it("maps the Matte onto codes through the image's Decode, not its colour space's ranges, before removing it", () => {
    // ISO 32000-1:2008, 8.9.5.2 and 11.6.5.3: a grey image with Decode [1 0] maps code c onto 1 − c / 255, so its Matte 0.2 is the code 255 × (0.2 − 1) / (0 − 1) = 204.
    // Sample 0, code 100 at alpha 255, keeps its code: grey 255 − 100 = 155. Sample 1, code 150 at alpha 102, is 204 + (150 − 204) × 255 / 102 = 69, grey 255 − 69 = 186.
    // Through DeviceGray's range [0 1] the Matte would be the code 51, and sample 1 51 + 99 × 2.5 = 298.5, clamped to 255, grey 0.
    const page = renderImagePage({
      width: 2,
      height: 1,
      content: '2 0 0 1 0 0 cm /Im1 Do',
      objects: [
        imageObject(100, '/Width 2/Height 1/ColorSpace/DeviceGray/BitsPerComponent 8/Decode[1 0]/SMask 101 0 R', Uint8Array.of(100, 150)),
        softMask(101, '/Width 2/Height 1/BitsPerComponent 8/Matte[0.2]', Uint8Array.of(255, 102)),
      ],
    });
    expect([...page.rgba]).toStrictEqual(
      rgbaRows([
        [155, 155, 155, 255],
        [186, 186, 186, 102],
      ]),
    );
    expect(page.warnings).toStrictEqual([]);
  });

  it('rounds the alpha of a 16-bit SMask to the nearest level rather than taking its high byte', () => {
    // s / 65535 × 255 rounded: 0x0081 is 0.502, alpha 1, where its high byte is 0; 0xFF00 is 254.008, alpha 254, where its high byte is 255; 0x4CCD is 76.502, alpha 77, where its high byte is 76.
    const page = drawMasked('/SMask 101 0 R', [
      softMask(101, '/Width 2/Height 2/BitsPerComponent 16', Uint8Array.of(0x00, 0x81, 0xff, 0x00, 0x4c, 0xcd, 0xff, 0xff)),
    ]);
    expect([...page.rgba]).toStrictEqual(
      rgbaRows([withAlpha(COLOURS[0], 1), withAlpha(COLOURS[1], 254)], [withAlpha(COLOURS[2], 77), withAlpha(COLOURS[3], 255)]),
    );
  });

  it('reduces an SMask of another size onto its own grid and ignores its Matte', () => {
    // A 1 by 1 image drawn 4 by 4 under a 4 by 4 SMask: each pixel centre falls on one mask cell, so each pixel has the image's colour and that cell's alpha.
    // Removing the Matte 0 0 0 would draw 200 × 255 / 50 and so on, clamped to 255, where the mask is 50.
    const mask = [0, 50, 100, 150, 200, 250, 30, 60, 90, 120, 180, 210, 240, 15, 45, 75];
    const page = renderImagePage({
      width: 4,
      height: 4,
      content: '4 0 0 4 0 0 cm /Im1 Do',
      objects: [
        imageObject(100, '/Width 1/Height 1/ColorSpace/DeviceRGB/BitsPerComponent 8/SMask 101 0 R', Uint8Array.of(200, 100, 50)),
        softMask(101, '/Width 4/Height 4/BitsPerComponent 8/Matte[0 0 0]', Uint8Array.from(mask)),
      ],
    });
    expect([...page.rgba]).toStrictEqual(rgbaRows(...[0, 1, 2, 3].map(row => mask.slice(row * 4, row * 4 + 4).map(orange))));
    expect(page.warnings).toStrictEqual([]);
  });

  it("composites each pixel over the backdrop at the paint's alpha × coverage × the pixel's alpha / 255", () => {
    // The backdrop is the opaque fill 0 51 255, the paint's alpha round(0.3 × 255) = 77, and the clip x 0 to 1.5 covers the second pixel by half, coverage 128; the SMask gives the samples 200 100 50 and 30 60 90 the alphas 255 and 200.
    // Over an opaque backdrop B a channel is (C × s + B × (65025 − s)) / 65025 rounded half up, with s = 77 × coverage × alpha / 255 unrounded.
    // First pixel: s = 77 × 255 = 19,635, so red is 200 × 19,635 / 65,025 = 60.39 → 60, green (100 × 19,635 + 51 × 45,390) / 65,025 = 65.80 → 66 and blue 193.10 → 193.
    // Second pixel: s = 77 × 128 × 200 / 255 = 7,730.2, so red is 3.57 → 4, green 52.07 → 52 and blue 235.38 → 235.
    const page = renderImagePage({
      width: 2,
      height: 1,
      content: '0 0.2 1 rg 0 0 2 1 re f /Faint gs 0 0 1.5 1 re W n 2 0 0 1 0 0 cm /Im1 Do',
      resources: '/XObject<</Im1 100 0 R>>/ExtGState<</Faint<</ca 0.3>>>>',
      objects: [
        imageObject(100, '/Width 2/Height 1/ColorSpace/DeviceRGB/BitsPerComponent 8/SMask 101 0 R', Uint8Array.of(200, 100, 50, 30, 60, 90)),
        softMask(101, '/Width 2/Height 1/BitsPerComponent 8', Uint8Array.of(255, 200)),
      ],
    });
    expect([...page.rgba]).toStrictEqual(
      rgbaRows([
        [60, 66, 193, 255],
        [4, 52, 235, 255],
      ]),
    );
    expect(page.warnings).toStrictEqual([]);
  });

  it('multiplies the alpha an SMask of another size gives by the alpha of the rows an image read before its data ends', () => {
    // A 1 by 4 grey image drawn into one pixel, so one cell takes all four rows; its data holds only row 0, 77, so the cell has a quarter of its weight, alpha 255 / 4 = 63.75 → 64, and colour 77.
    // The 1 by 1 SMask of 204 is reduced onto a grid of its own, and the pixel's alpha is 64 × 204 / 255 = 51.2 → 51; the mask's alpha alone would be 204.
    const page = renderImagePage({
      width: 1,
      height: 1,
      content: '1 0 0 1 0 0 cm /Im1 Do',
      objects: [
        imageObject(100, '/Width 1/Height 4/ColorSpace/DeviceGray/BitsPerComponent 8/SMask 101 0 R', Uint8Array.of(77)),
        softMask(101, '/Width 1/Height 1/BitsPerComponent 8', Uint8Array.of(204)),
      ],
    });
    expect([...page.rgba]).toStrictEqual(rgbaRows([[77, 77, 77, 51]]));
    expect(page.warnings).toStrictEqual([{ kind: 'image-damaged', detail: ROWS_NOT_DRAWN, reason: 'image-truncated' }]);
  });

  // The details of image /Im1's warning when its soft mask's data ends before its first row, and when its mask stream's does.
  const SOFT_MASK_ENDS = 'image /Im1 (100 0 R) is damaged: its soft mask: the data ends at row 0';
  const MASK_ENDS = 'image /Im1 (100 0 R) is damaged: its mask: the data ends at row 0';
  // The 2 by 2 image is drawn at its size, so the placeholder covers all four pixels; drawn through a mask none of whose rows is read, every pixel would be clear.
  it.each([
    // A mask of the image's size is read row by row with it: its first row needs two bytes and the data holds one.
    [
      'an SMask of its size whose data ends inside its first row',
      '/SMask 101 0 R',
      softMask(101, '/Width 2/Height 2/BitsPerComponent 8', Uint8Array.of(200)),
      { detail: SOFT_MASK_ENDS, reason: 'image-truncated' },
    ],
    // A mask of another size is read after the image's rows: its first row needs four bytes and the data holds three.
    [
      'an SMask of another size whose data ends inside its first row',
      '/SMask 101 0 R',
      softMask(101, '/Width 4/Height 4/BitsPerComponent 8', Uint8Array.of(200, 200, 200)),
      { detail: SOFT_MASK_ENDS, reason: 'image-truncated' },
    ],
    // FlateDecode data whose zlib header has a compression method of 0 rather than 8 (RFC 1950, 2.2) fails as the first row is read, with an error that carries no reason.
    // DCTDecode data is opened by reading its JPEG headers, before any row, and data that does not start with the SOI marker fails there (ITU-T T.81, B.2.1).
    [
      'an SMask of its size whose DCTDecode data has no start of image',
      '/SMask 101 0 R',
      softMask(101, '/Width 2/Height 2/BitsPerComponent 8/Filter/DCTDecode', Uint8Array.of(0, 0, 0, 0)),
      { detail: 'image /Im1 (100 0 R) is damaged: its soft mask: invalid JPEG: missing start of image', reason: 'image-invalid' },
    ],
    [
      'an SMask of its size whose FlateDecode data is damaged before its first row',
      '/SMask 101 0 R',
      softMask(101, '/Width 2/Height 2/BitsPerComponent 8/Filter/FlateDecode', Uint8Array.of(0x70, 0x01, 0, 0)),
      { detail: 'image /Im1 (100 0 R) is damaged: its soft mask: invalid zlib header', reason: 'stream-data' },
    ],
    [
      'an SMask of another size whose FlateDecode data is damaged before its first row',
      '/SMask 101 0 R',
      softMask(101, '/Width 4/Height 4/BitsPerComponent 8/Filter/FlateDecode', Uint8Array.of(0x70, 0x01, 0, 0)),
      { detail: 'image /Im1 (100 0 R) is damaged: its soft mask: invalid zlib header', reason: 'stream-data' },
    ],
    // A stencil Mask stream of another size: its first row needs one byte and the data holds none.
    [
      'a Mask stream of another size whose data ends before its first row',
      '/Mask 101 0 R',
      streamObject(101, '/Type/XObject/Subtype/Image/ImageMask true/Width 4/Height 4', new Uint8Array(0)),
      { detail: MASK_ENDS, reason: 'image-truncated' },
    ],
  ] as const)(
    'draws the placeholder for %s, as for an image whose own data is damaged before its first row, naming the mask',
    (_name, entry, mask, warning) => {
      const page = drawMasked(entry, [mask]);
      expect([...page.rgba]).toStrictEqual(rgbaRows([PLACEHOLDER, PLACEHOLDER], [PLACEHOLDER, PLACEHOLDER]));
      expect(page.warnings).toStrictEqual([{ kind: 'image-damaged', ...warning }]);
    },
  );

  it('leaves the rows after the damage of an SMask of its size transparent, naming the soft mask', () => {
    // The SMask's data holds its row 0 only, the alphas 255 and 77, so the image's row 1 is not drawn.
    const page = drawMasked('/SMask 101 0 R', [softMask(101, '/Width 2/Height 2/BitsPerComponent 8', Uint8Array.of(255, 77))]);
    expect([...page.rgba]).toStrictEqual(rgbaRows([withAlpha(COLOURS[0], 255), withAlpha(COLOURS[1], 77)], [CLEAR, CLEAR]));
    expect(page.warnings).toStrictEqual([
      {
        kind: 'image-damaged',
        detail: 'image /Im1 (100 0 R) is damaged: the rows after its damage are not drawn: its soft mask: the data ends at row 1',
        reason: 'image-truncated',
      },
    ]);
  });

  it("reports both the image's own data and its SMask of another size ending early", () => {
    // The image's data holds its row 0 only, so its row 1 is not drawn; the 4 by 4 SMask's holds its rows 0 and 1, which reduce onto the top row of its 2 by 2 grid.
    // Each top cell averages four samples: (200 + 100 + 100 + 0) / 4 = 100 and (60 + 20 + 40 + 0) / 4 = 30.
    const page = drawMasked(
      '/SMask 101 0 R',
      [softMask(101, '/Width 4/Height 4/BitsPerComponent 8', Uint8Array.of(200, 100, 60, 20, 100, 0, 40, 0))],
      SAMPLES.subarray(0, 6),
    );
    expect([...page.rgba]).toStrictEqual(rgbaRows([withAlpha(COLOURS[0], 100), withAlpha(COLOURS[1], 30)], [CLEAR, CLEAR]));
    expect(page.warnings).toStrictEqual([
      {
        kind: 'image-damaged',
        detail: 'image /Im1 (100 0 R) is damaged: the rows after its damage are not drawn: the data ends at row 1',
        reason: 'image-truncated',
      },
      {
        kind: 'image-damaged',
        detail: 'image /Im1 (100 0 R) is damaged: the rows after its damage are not drawn: its soft mask: the data ends at row 2',
        reason: 'image-truncated',
      },
    ]);
  });

  it('keeps the alpha of the rows an SMask of another size read before its data ends, in a cell short of its weight', () => {
    // A 1 by 1 RGB image drawn into one pixel under a 1 by 4 SMask whose data holds its row 0 only, 255: the mask's four rows reduce onto one cell, which has a quarter of its weight, alpha 255 / 4 = 63.75 → 64.
    // Dropping the cell the damage left short would leave the pixel clear.
    const page = renderImagePage({
      width: 1,
      height: 1,
      content: '1 0 0 1 0 0 cm /Im1 Do',
      objects: [
        imageObject(100, '/Width 1/Height 1/ColorSpace/DeviceRGB/BitsPerComponent 8/SMask 101 0 R', Uint8Array.of(200, 100, 50)),
        softMask(101, '/Width 1/Height 4/BitsPerComponent 8', Uint8Array.of(255)),
      ],
    });
    expect([...page.rgba]).toStrictEqual(rgbaRows([orange(64)]));
    expect(page.warnings).toStrictEqual([
      {
        kind: 'image-damaged',
        detail: 'image /Im1 (100 0 R) is damaged: the rows after its damage are not drawn: its soft mask: the data ends at row 1',
        reason: 'image-truncated',
      },
    ]);
  });

  // ISO 32000-1:2008, 11.6.5.3, Table 145: an SMask's ColorSpace shall be DeviceGray. The 2 by 2 mask's four samples 255, 77, 0 and 200, read as grey codes through its own Decode, give the image those alphas.
  const READ_AS_GREY = rgbaRows([withAlpha(COLOURS[0], 255), withAlpha(COLOURS[1], 77)], [CLEAR, withAlpha(COLOURS[3], 200)]);
  const GREY_PROFILE = iccProfileBytes({ profileClass: 'mntr', colorSpace: 'GRAY', pcs: 'XYZ ', tags: [['kTRC', gammaCurveTag(1.8)]] });
  const READ_AS_GREY_WARNING = {
    kind: 'image-damaged',
    detail: "image /Im1 (100 0 R) is damaged: its soft mask's ColorSpace is not DeviceGray, so its samples are read as grey (11.6.5.3)",
  };

  it.each([
    ['no ColorSpace', ''],
    ['DeviceGray written as an array of its name', '/ColorSpace[/DeviceGray]'],
  ])('takes alpha from an SMask with %s, with no warning', (_name, space) => {
    const page = drawMasked('/SMask 101 0 R', [maskIn(space)]);
    expect({ rgba: [...page.rgba], warnings: page.warnings }).toStrictEqual({ rgba: READ_AS_GREY, warnings: [] });
  });

  it.each([
    ['CalGray', '/ColorSpace[/CalGray<</WhitePoint[0.9505 1 1.089]/Gamma 2.2>>]'],
    ['ICCBased with N 1', '/ColorSpace[/ICCBased 102 0 R]'],
    ['Separation', '/ColorSpace[/Separation/Spot/DeviceRGB<</FunctionType 2/Domain[0 1]/C0[1 1 1]/C1[1 0 0]/N 1>>]'],
    ['Separation of the colorant None', '/ColorSpace[/Separation/None/DeviceGray<</FunctionType 2/Domain[0 1]/C0[1]/C1[0]/N 1>>]'],
    ['DeviceN of one colorant', '/ColorSpace[/DeviceN[/Spot]/DeviceGray<</FunctionType 2/Domain[0 1]/C0[1]/C1[0]/N 1>>]'],
    // A space that paints nothing still has its one component (ISO 32000-1:2008, 8.6.6.4 and 8.6.6.5), however its family name or colorants are reached.
    ['DeviceN of the one colorant None', '/ColorSpace[/DeviceN[/None]/DeviceGray<</FunctionType 2/Domain[0 1]/C0[1]/C1[0]/N 1>>]'],
    ['DeviceN of the one colorant None held in an indirect array', '/ColorSpace[/DeviceN 105 0 R/DeviceGray<</FunctionType 2/Domain[0 1]/C0[1]/C1[0]/N 1>>]'],
    ['Separation of the colorant None named through an indirect object', '/ColorSpace[104 0 R/None/DeviceGray<</FunctionType 2/Domain[0 1]/C0[1]/C1[0]/N 1>>]'],
  ])('reads the samples of an SMask whose ColorSpace is %s, a space of one component, as grey codes with one warning', (_name, space) => {
    // Converted through the space, the samples would give other alphas: CalGray of gamma 2.2 makes 77 about 18, and the Separation's sRGB red has no grey.
    const page = drawMasked('/SMask 101 0 R', [
      maskIn(space),
      streamObject(102, '/N 1', GREY_PROFILE),
      { number: 104, body: '/Separation' },
      { number: 105, body: '[/None]' },
    ]);
    expect({ rgba: [...page.rgba], warnings: page.warnings }).toStrictEqual({ rgba: READ_AS_GREY, warnings: [READ_AS_GREY_WARNING] });
  });

  it("keeps the warning of damage to the image's own data beside that of its soft mask's ColorSpace", () => {
    // The image's data holds its row 0 only, so its row 1 is not drawn; each warning has a subject of its own, so neither hides the other.
    const page = drawMasked('/SMask 101 0 R', [maskIn('/ColorSpace[/CalGray<</WhitePoint[0.9505 1 1.089]>>]')], SAMPLES.subarray(0, 6));
    expect({ rgba: [...page.rgba], warnings: page.warnings }).toStrictEqual({
      rgba: rgbaRows([withAlpha(COLOURS[0], 255), withAlpha(COLOURS[1], 77)], [CLEAR, CLEAR]),
      warnings: [
        READ_AS_GREY_WARNING,
        {
          kind: 'image-damaged',
          detail: 'image /Im1 (100 0 R) is damaged: the rows after its damage are not drawn: the data ends at row 1',
          reason: 'image-truncated',
        },
      ],
    });
  });

  // The placeholder's warning, for a soft mask whose samples give no alpha to take.
  const NO_ALPHA = {
    kind: 'image-damaged',
    detail: "image /Im1 (100 0 R) is damaged: its soft mask's ColorSpace is not DeviceGray or another space of one colour component (11.6.5.3)",
    reason: 'image-invalid',
  };

  it.each([
    ['DeviceRGB', '/ColorSpace/DeviceRGB', []],
    ['Lab, of three components', '/ColorSpace[/Lab<</WhitePoint[0.9505 1 1.089]>>]', []],
    ['DeviceN of two colorants', '/ColorSpace[/DeviceN[/A/B]/DeviceGray 103 0 R]', []],
    // A DeviceN space of two None colorants paints nothing, as one of one does, but has two components.
    ['DeviceN of two colorants None', '/ColorSpace[/DeviceN[/None/None]/DeviceGray 103 0 R]', []],
    [
      'Indexed on a Separation of the colorant None',
      '/ColorSpace[/Indexed[/Separation/None/DeviceGray<</FunctionType 2/Domain[0 1]/C0[1]/C1[0]/N 1>>] 1<00FF>]',
      [],
    ],
    // An Indexed space has one component, but its samples are indices into a lookup rather than values.
    ['Indexed', '/ColorSpace[/Indexed/DeviceGray 1<00FF>]', []],
    ['Pattern', '/ColorSpace/Pattern', []],
    // The resolver warns of a space it cannot read, before the image's warning.
    [
      'a Separation space with no colorant name',
      '/ColorSpace[/Separation]',
      [{ kind: 'colour-space-unreadable', detail: 'colour space Separation: a Separation space has no colorant names' }],
    ],
  ] as const)('draws the placeholder for an SMask whose ColorSpace is %s', (_name, space, before) => {
    // Taking alpha from the samples of a 2 by 2 mask of three components would draw the image through its first four bytes.
    const page = drawMasked('/SMask 101 0 R', [
      streamObject(101, `/Type/XObject/Subtype/Image/Width 2/Height 2${space}/BitsPerComponent 8`, Uint8Array.of(255, 77, 0, 200, 9, 9, 9, 9, 9, 9, 9, 9)),
      streamObject(103, '/FunctionType 4/Domain[0 1 0 1]/Range[0 1]', new TextEncoder().encode('{pop}')),
    ]);
    expect({ rgba: [...page.rgba], warnings: page.warnings }).toStrictEqual({
      rgba: rgbaRows([PLACEHOLDER, PLACEHOLDER], [PLACEHOLDER, PLACEHOLDER]),
      warnings: [...before, NO_ALPHA],
    });
  });

  it.each([
    // ISO 32000-1:2008, 8.9.5, Table 89: a JPXDecode image may omit BitsPerComponent, so the mask's filter is judged before its grid is read.
    ['a JPXDecode SMask with no BitsPerComponent', '/SMask 101 0 R', '/Width 2/Height 2/ColorSpace/DeviceGray/Filter/JPXDecode', "its soft mask's JPXDecode"],
    ['a JBIG2Decode Mask stream with no Width', '/Mask 101 0 R', '/ImageMask true/Height 2/Filter/JBIG2Decode', "its mask's JBIG2Decode"],
  ])('draws the placeholder for %s, as for an image whose own filter is not decoded', (_name, entry, mask, filter) => {
    const page = drawMasked(entry, [streamObject(101, `/Type/XObject/Subtype/Image${mask}`, Uint8Array.of(1, 2, 3, 4))]);
    expect([...page.rgba]).toStrictEqual(rgbaRows([PLACEHOLDER, PLACEHOLDER], [PLACEHOLDER, PLACEHOLDER]));
    expect(page.warnings).toStrictEqual([{ kind: 'image-not-drawn', detail: `image /Im1 (100 0 R) is not drawn: ${filter} filter is not decoded` }]);
  });

  it('ignores the Matte of the SMask of an Indexed image, whose samples are indices rather than colours', () => {
    // The lookup holds 10 20 30, 200 60 90 and 40 230 120. The sample is index 1 and the SMask gives it alpha 128, so the pixel is entry 1 at alpha 128.
    // Removing the Matte 0 from the index would give 0 + (1 − 0) × 255 / 128 = 1.99 → 2, entry 2.
    const page = renderImagePage({
      width: 1,
      height: 1,
      content: '1 0 0 1 0 0 cm /Im1 Do',
      objects: [
        imageObject(100, '/Width 1/Height 1/ColorSpace[/Indexed/DeviceRGB 2<0a141ec83c5a28e678>]/BitsPerComponent 8/SMask 101 0 R', Uint8Array.of(1)),
        softMask(101, '/Width 1/Height 1/BitsPerComponent 8/Matte[0]', Uint8Array.of(128)),
      ],
    });
    expect([...page.rgba]).toStrictEqual(rgbaRows([[200, 60, 90, 128]]));
    expect(page.warnings).toStrictEqual([]);
  });

  it('uses the SMask of an image that also has a Mask (ISO 32000-1:2008, 8.9.5, Table 89)', () => {
    // The Mask stream is all ones, which would paint nothing.
    const page = drawMasked('/SMask 101 0 R/Mask 102 0 R', [
      softMask(101, '/Width 2/Height 2/BitsPerComponent 8', Uint8Array.of(255, 77, 0, 200)),
      streamObject(102, '/Type/XObject/Subtype/Image/ImageMask true/Width 2/Height 2', Uint8Array.of(0xc0, 0xc0)),
    ]);
    expect([...page.rgba]).toStrictEqual(rgbaRows([withAlpha(COLOURS[0], 255), withAlpha(COLOURS[1], 77)], [CLEAR, withAlpha(COLOURS[3], 200)]));
  });
});

// The warning of damage beside the placeholder, and of damage after which the rows are not drawn.
const plain = (why: string) => ({ kind: 'image-damaged', detail: `image /Im1 (100 0 R) is damaged: ${why}`, reason: 'image-truncated' });
const rowsAfter = (why: string) => plain(`the rows after its damage are not drawn: ${why}`);

describe('damage to both an image and its mask', () => {
  // A 2 by 4 grey image drawn at its size beside a 2 by 4 SMask, read row by row in step, each image row before the mask's; each stream's data holds its first `rows` rows.
  const GREYS = [10, 20, 30, 40, 50, 60, 70, 80];
  const ALPHAS = [255, 200, 150, 100, 90, 60, 30, 250];
  const IMAGE = '/Width 2/Height 4/ColorSpace/DeviceGray/BitsPerComponent 8';
  const drawCut = (imageRows: number, maskRows: number, clip = '') =>
    renderImagePage({
      width: 2,
      height: 4,
      content: `${clip}2 0 0 4 0 0 cm /Im1 Do`,
      objects: [
        imageObject(100, `${IMAGE}/SMask 101 0 R`, Uint8Array.from(GREYS.slice(0, imageRows * 2))),
        softMask(101, '/Width 2/Height 4/BitsPerComponent 8', Uint8Array.from(ALPHAS.slice(0, maskRows * 2))),
      ],
    });
  const FIRST: ReadonlyArray<Rgba> = [
    [10, 10, 10, 255],
    [20, 20, 20, 200],
  ];
  const SECOND: ReadonlyArray<Rgba> = [
    [30, 30, 30, 150],
    [40, 40, 40, 100],
  ];
  const NONE: ReadonlyArray<Rgba> = [CLEAR, CLEAR];
  const GREY: ReadonlyArray<Rgba> = [PLACEHOLDER, PLACEHOLDER];

  it.each([
    ['row 0', 'row 0', 0, 0, rgbaRows(GREY, GREY, GREY, GREY), [plain('the data ends at row 0'), plain('its soft mask: the data ends at row 0')]],
    ['row 0', 'row 2', 0, 2, rgbaRows(GREY, GREY, GREY, GREY), [plain('the data ends at row 0'), plain('its soft mask: the data ends at row 2')]],
    ['row 2', 'row 0', 2, 0, rgbaRows(GREY, GREY, GREY, GREY), [plain('its soft mask: the data ends at row 0'), plain('the data ends at row 2')]],
    // At row 2 the image's row is read first, so its damage is found first.
    ['row 2', 'row 2', 2, 2, rgbaRows(FIRST, SECOND, NONE, NONE), [rowsAfter('the data ends at row 2'), rowsAfter('its soft mask: the data ends at row 2')]],
    ['row 2', 'row 1', 2, 1, rgbaRows(FIRST, NONE, NONE, NONE), [rowsAfter('its soft mask: the data ends at row 1'), rowsAfter('the data ends at row 2')]],
    ['row 2', 'row 3', 2, 3, rgbaRows(FIRST, SECOND, NONE, NONE), [rowsAfter('the data ends at row 2'), rowsAfter('its soft mask: the data ends at row 3')]],
    ['row 0', 'no row', 0, 4, rgbaRows(GREY, GREY, GREY, GREY), [plain('the data ends at row 0')]],
    ['row 2', 'no row', 2, 4, rgbaRows(FIRST, SECOND, NONE, NONE), [rowsAfter('the data ends at row 2')]],
  ] as const)(
    'draws the rows before the first damage and reports each damage, for an image whose data ends at %s and an SMask of its size whose data ends at %s',
    (_image, _mask, imageRows, maskRows, rgba, warnings) => {
      const page = drawCut(imageRows, maskRows);
      expect({ rgba: [...page.rgba], warnings: page.warnings }).toStrictEqual({ rgba, warnings });
    },
  );

  it.each([
    [1, [plain('the data ends at row 0'), plain('its soft mask: the data ends at row 1')]],
    [2, [plain('the data ends at row 0')]],
  ] as const)(
    "reads the mask on after the image's damage only to the row after the last one its covered pixels reach, finding the damage of a mask whose data holds %i rows",
    (maskRows, warnings) => {
      // The clip leaves the image's top row of pixels, whose centres fall in sample row 0: the rows read are row 0 and the one after it (windowSpan), so a mask whose data ends at row 1 is found damaged and one whose data ends at row 2 is not.
      const page = drawCut(0, maskRows, '0 3 2 1 re W n ');
      expect({ rgba: [...page.rgba], warnings: page.warnings }).toStrictEqual({ rgba: rgbaRows(GREY, NONE, NONE, NONE), warnings });
    },
  );

  it("reports the damage of a Mask stream of the image's size beside the image's own, naming the mask", () => {
    const page = renderImagePage({
      width: 2,
      height: 4,
      content: '2 0 0 4 0 0 cm /Im1 Do',
      objects: [
        imageObject(100, `${IMAGE}/Mask 101 0 R`, new Uint8Array(0)),
        streamObject(101, '/Type/XObject/Subtype/Image/ImageMask true/Width 2/Height 4', new Uint8Array(0)),
      ],
    });
    expect({ rgba: [...page.rgba], warnings: page.warnings }).toStrictEqual({
      rgba: rgbaRows(GREY, GREY, GREY, GREY),
      warnings: [plain('the data ends at row 0'), plain('its mask: the data ends at row 0')],
    });
  });

  it.each([
    // The 4 by 4 SMask is read after the image's rows, on a grid of its own, whether or not any row of the image was read.
    ['its data ends at row 0 and its mask at row 0', 0, 0, [plain('the data ends at row 0'), plain('its soft mask: the data ends at row 0')]],
    ['its data ends at row 0 and its mask at row 2', 0, 2, [plain('the data ends at row 0'), plain('its soft mask: the data ends at row 2')]],
    ['its data ends at row 1 and its mask at row 0', 1, 0, [plain('the data ends at row 1'), plain('its soft mask: the data ends at row 0')]],
  ] as const)('draws the placeholder and reports each damage for an image with an SMask of another size when %s', (_name, imageRows, maskRows, warnings) => {
    const page = drawMasked(
      '/SMask 101 0 R',
      [softMask(101, '/Width 4/Height 4/BitsPerComponent 8', new Uint8Array(maskRows * 4).fill(200))],
      SAMPLES.subarray(0, imageRows * 6),
    );
    expect({ rgba: [...page.rgba], warnings: page.warnings }).toStrictEqual({ rgba: rgbaRows(GREY, GREY), warnings });
  });

  it("reports the image's damage before its first row beside a limit its SMask of another size meets as it is opened", () => {
    // The 8 by 8 JPEG mask's 70,000 entropy-coded bytes pass its 16 × 64 + 65,536 = 66,560 decoding steps as it is opened, after the image's rows.
    const mask = jpeg(
      [Q_EIGHT, DC_CATEGORIES, AC_EOB, sof({ height: 8, width: 8, components: [[1, 0x11, 0]] }), sos([[1, 0x00]])],
      Array.from({ length: 70_000 }, () => 0),
    );
    const page = drawMasked('/SMask 101 0 R', [softMask(101, '/Width 8/Height 8/BitsPerComponent 8/Filter/DCTDecode', mask)], new Uint8Array(0));
    expect({ rgba: [...page.rgba], warnings: page.warnings }).toStrictEqual({
      rgba: rgbaRows(GREY, GREY),
      warnings: [
        plain('the data ends at row 0'),
        {
          kind: 'image-over-limit',
          detail: 'image /Im1 (100 0 R) is not drawn: its soft mask: JPEG decoding exceeds maxDecodeSteps',
          reason: 'max-decode-steps',
        },
      ],
    });
  });

  // JPEG data that does not start with the SOI marker fails as its headers are read, when the stream is opened (ITU-T T.81, B.2.1). The other stream's data is empty, damage of its own were it read.
  const NO_SOI = Uint8Array.of(0, 0, 0, 0);
  const EMPTY = new Uint8Array(0);
  it.each([
    ['the image', '/Filter/DCTDecode', NO_SOI, '', EMPTY, 'invalid JPEG: missing start of image'],
    ['its SMask of its size', '', EMPTY, '/Filter/DCTDecode', NO_SOI, 'its soft mask: invalid JPEG: missing start of image'],
  ] as const)('draws the placeholder without reading the other stream when %s cannot be opened', (_name, imageFilter, imageData, maskFilter, maskData, why) => {
    const page = renderImagePage({
      width: 2,
      height: 4,
      content: '2 0 0 4 0 0 cm /Im1 Do',
      objects: [
        imageObject(100, `${IMAGE}${imageFilter}/SMask 101 0 R`, imageData),
        softMask(101, `/Width 2/Height 4/BitsPerComponent 8${maskFilter}`, maskData),
      ],
    });
    expect({ rgba: [...page.rgba], warnings: page.warnings }).toStrictEqual({
      rgba: rgbaRows(GREY, GREY, GREY, GREY),
      warnings: [{ kind: 'image-damaged', detail: `image /Im1 (100 0 R) is damaged: ${why}`, reason: 'image-invalid' }],
    });
  });
});

describe('Mask streams', () => {
  it.each([
    // The bits 0 1 over 1 0 are 0x40 0x80: a decoded 0 paints (ISO 32000-1:2008, 8.9.6.3), so the samples at the top left and bottom right are drawn.
    ['paints where the decoded mask sample is 0', '', [true, false, false, true]],
    // Decode [1 0] maps the bit 1 to 0, so the other two are drawn.
    ['paints where Decode [1 0] maps the mask sample to 0', '/Decode[1 0]', [false, true, true, false]],
  ] as const)('%s', (_name, decode, painted) => {
    const page = drawMasked('/Mask 101 0 R', [
      streamObject(101, `/Type/XObject/Subtype/Image/ImageMask true/Width 2/Height 2${decode}`, Uint8Array.of(0x40, 0x80)),
    ]);
    const pixels = COLOURS.map((colour, index) => (painted[index] === true ? withAlpha(colour, 255) : CLEAR));
    expect([...page.rgba]).toStrictEqual(rgbaRows(pixels.slice(0, 2), pixels.slice(2)));
    expect(page.warnings).toStrictEqual([]);
  });

  it('reduces a Mask stream of another size onto its own grid', () => {
    // A 1 by 1 image drawn 2 by 2 under a 2 by 2 stencil whose bits 1 0 over 0 1 paint the top right and bottom left.
    const page = renderImagePage({
      width: 2,
      height: 2,
      content: '2 0 0 2 0 0 cm /Im1 Do',
      objects: [
        imageObject(100, '/Width 1/Height 1/ColorSpace/DeviceRGB/BitsPerComponent 8/Mask 101 0 R', Uint8Array.of(200, 100, 50)),
        streamObject(101, '/Type/XObject/Subtype/Image/ImageMask true/Width 2/Height 2', Uint8Array.of(0x80, 0x40)),
      ],
    });
    expect([...page.rgba]).toStrictEqual(rgbaRows([CLEAR, [200, 100, 50, 255]], [[200, 100, 50, 255], CLEAR]));
  });
});

describe('colour key masks', () => {
  it('masks each sample whose raw components all lie in the ranges, compared before Decode (ISO 32000-1:2008, 8.9.6.4)', () => {
    // The key masks red 100 to 120, any green and blue 40 to 60, inclusive. Top row: 120 0 40 is masked at both limits, 121 0 40 is one past red's maximum and 99 0 40 one below its minimum.
    // Bottom row: 100 9 60 is masked at red's minimum and blue's maximum, 100 9 61 is one past blue's maximum and 110 9 39 one below blue's minimum.
    // The samples drawn are inverted by Decode [1 0 1 0 1 0]: 255 − each component. Compared after Decode, no sample would be masked.
    const page = renderImagePage({
      width: 3,
      height: 2,
      content: '3 0 0 2 0 0 cm /Im1 Do',
      objects: [
        imageObject(
          100,
          '/Width 3/Height 2/ColorSpace/DeviceRGB/BitsPerComponent 8/Decode[1 0 1 0 1 0]/Mask[100 120 0 255 40 60]',
          Uint8Array.of(120, 0, 40, 121, 0, 40, 99, 0, 40, 100, 9, 60, 100, 9, 61, 110, 9, 39),
        ),
      ],
    });
    expect([...page.rgba]).toStrictEqual(rgbaRows([CLEAR, [134, 255, 215, 255], [156, 255, 215, 255]], [CLEAR, [155, 246, 194, 255], [145, 246, 216, 255]]));
    expect(page.warnings).toStrictEqual([]);
  });

  it('ignores a colour key that is not two numbers for each component, with a warning', () => {
    const page = drawMasked('/Mask[0 255 0 255]', []);
    expect([...page.rgba]).toStrictEqual(
      rgbaRows([withAlpha(COLOURS[0], 255), withAlpha(COLOURS[1], 255)], [withAlpha(COLOURS[2], 255), withAlpha(COLOURS[3], 255)]),
    );
    expect(page.warnings).toStrictEqual([
      { kind: 'image-damaged', detail: 'image /Im1 (100 0 R) is damaged: its colour key Mask is not two numbers for each colour component, so it is ignored' },
    ]);
  });
});

describe('mask entries ignored as written', () => {
  // Every sample of the 2 by 2 image drawn opaque, as with no mask.
  const UNMASKED = rgbaRows([withAlpha(COLOURS[0], 255), withAlpha(COLOURS[1], 255)], [withAlpha(COLOURS[2], 255), withAlpha(COLOURS[3], 255)]);
  const SMASK_IGNORED = { kind: 'image-damaged', detail: 'image /Im1 (100 0 R) is damaged: its SMask is not a stream, so it is ignored' };
  const MASK_IGNORED = {
    kind: 'image-damaged',
    detail: 'image /Im1 (100 0 R) is damaged: its Mask is neither a stream nor an array of numbers, so it is ignored',
  };

  it.each([
    // ISO 32000-1:2008, 8.9.5, Table 89: Mask is a stream or an array, SMask a stream.
    ['a colour key holding a name', '/Mask[/a 1 0 255 0 255]', MASK_IGNORED],
    ['a Mask that is a number', '/Mask 5', MASK_IGNORED],
    ['an SMask that is a number', '/SMask 5', SMASK_IGNORED],
    ['an SMask that is a name', '/SMask/None', SMASK_IGNORED],
    [
      'an SMask that is a dictionary and not a stream',
      '/SMask<</Type/XObject/Subtype/Image/Width 2/Height 2/ColorSpace/DeviceGray/BitsPerComponent 8>>',
      SMASK_IGNORED,
    ],
  ] as const)('draws the image without %s, with a warning', (_name, entry, warning) => {
    const page = drawMasked(entry, []);
    expect([...page.rgba]).toStrictEqual(UNMASKED);
    expect(page.warnings).toStrictEqual([warning]);
  });

  it('draws the image without an SMask that is a number and a Mask that is a name, with a warning of each', () => {
    const page = drawMasked('/SMask 5/Mask/Foo', []);
    expect({ rgba: [...page.rgba], warnings: page.warnings }).toStrictEqual({ rgba: UNMASKED, warnings: [SMASK_IGNORED, MASK_IGNORED] });
  });

  it('draws through the Mask stream of an image whose SMask is not a stream, with a warning', () => {
    // The stencil's bits 0 1 over 1 0 paint the top left and bottom right samples (8.9.6.3).
    const page = drawMasked('/SMask 5/Mask 101 0 R', [
      streamObject(101, '/Type/XObject/Subtype/Image/ImageMask true/Width 2/Height 2', Uint8Array.of(0x40, 0x80)),
    ]);
    expect([...page.rgba]).toStrictEqual(rgbaRows([withAlpha(COLOURS[0], 255), CLEAR], [CLEAR, withAlpha(COLOURS[3], 255)]));
    expect(page.warnings).toStrictEqual([SMASK_IGNORED]);
  });

  it("draws through a soft mask whose Matte is not one number for each of the image's components, its colours left as stored, with a warning", () => {
    // The DeviceRGB image has three components and the Matte two (11.6.5.3, Table 146), so the stored colours are drawn at the mask's alphas; removing a Matte of 0.2 and 0.6 would change them.
    const page = drawMasked('/SMask 101 0 R', [softMask(101, '/Width 2/Height 2/BitsPerComponent 8/Matte[0.2 0.6]', Uint8Array.of(255, 77, 0, 200))]);
    expect([...page.rgba]).toStrictEqual(rgbaRows([withAlpha(COLOURS[0], 255), withAlpha(COLOURS[1], 77)], [CLEAR, withAlpha(COLOURS[3], 200)]));
    expect(page.warnings).toStrictEqual([
      { kind: 'image-damaged', detail: "image /Im1 (100 0 R) is damaged: its soft mask's Matte is not one number for each colour component, so it is ignored" },
    ]);
  });
});

describe('a JPEG with a Matte drawn reduced eightfold', () => {
  // A 64 by 64 DC-only grey JPEG of 8 by 8 flat blocks, each a different grey, and a soft mask of its size whose alpha is flat over each block and not symmetric about the middle.
  const differences = Array.from({ length: 64 }, (_, index) => ((index * 29) % 23) - 11);
  const JPEG = dcJpeg({ width: 64, height: 64, differences });
  const samples = Uint8Array.from([...decodeJpeg(JPEG).rows()].flatMap(row => [...row]));
  const alpha = Uint8Array.from({ length: 64 * 64 }, (_, index) => 40 + (((Math.floor(index / 512) * 8 + Math.floor((index % 64) / 8)) * 53) % 216));
  const SMASK = streamObject(101, '/Type/XObject/Subtype/Image/Width 64/Height 64/ColorSpace/DeviceGray/BitsPerComponent 8/Matte[0.3]', alpha);
  const draw = (filter: string, data: Uint8Array, mask: string) =>
    renderImagePage({
      width: 8,
      height: 8,
      content: '8 0 0 8 0 0 cm /Im1 Do',
      objects: [imageObject(100, `/Width 64/Height 64/ColorSpace/DeviceGray/BitsPerComponent 8${filter}${mask}`, data), SMASK],
    });

  it('removes the Matte as the same samples behind FlateDecode do, rather than decoding the JPEG at an eighth of its size apart from its mask', () => {
    // An eighth-scale decode gives 8 by 8 samples where the mask has 64 by 64, so their rows could not be read together and the Matte, which ISO 32000-1:2008, 11.6.5.3 removes sample by sample beside the mask, would stay blended in.
    const jpeg = draw('/Filter/DCTDecode', JPEG, '/SMask 101 0 R');
    const flate = draw('', samples, '/SMask 101 0 R');
    expect([...jpeg.rgba]).toStrictEqual([...flate.rgba]);
    expect(jpeg.warnings).toStrictEqual([]);
    // The Matte changes what is drawn, so the comparison is not of two renders that ignore it.
    const unmatted = renderImagePage({
      width: 8,
      height: 8,
      content: '8 0 0 8 0 0 cm /Im1 Do',
      objects: [
        imageObject(100, '/Width 64/Height 64/ColorSpace/DeviceGray/BitsPerComponent 8/SMask 102 0 R', samples),
        streamObject(102, '/Type/XObject/Subtype/Image/Width 64/Height 64/ColorSpace/DeviceGray/BitsPerComponent 8', alpha),
      ],
    });
    expect([...jpeg.rgba]).not.toStrictEqual([...unmatted.rgba]);
  });
});

// An 8 by 8 image over one pixel, whose one cell spans all of its samples.
const drawOnePixel = (filter: string, data: Uint8Array, entries: string) =>
  renderImagePage({
    width: 1,
    height: 1,
    content: '/Im1 Do',
    objects: [imageObject(100, `/Width 8/Height 8/BitsPerComponent 8${filter}${entries}`, data)],
  });

describe('a JPEG whose samples a colour key or a lookup reads, drawn reduced eightfold', () => {
  // One block of 8 by 8 grey samples, DC 0 and 1,020 at the first horizontal frequency, so that each row falls from 255 to 0 with a mean of about 128, which no sample is near.
  const JPEG = jpeg(
    [
      dqt(0, [8, 4, ...Array.from({ length: 62 }, () => 1)]),
      DC_CATEGORIES,
      // The code 0 for a coefficient of 8 bits after no zeros, and 10 for the end of the block.
      dht(0x10, [1, 1], [0x08, 0x00]),
      sof({ height: 8, width: 8, components: [[1, 0x11, 0]] }),
      sos([[1, 0x00]]),
    ],
    entropyBytes(`${dcBits(0)}0${'1'.repeat(8)}10`),
  );
  const samples = Uint8Array.from([...decodeJpeg(JPEG).rows()].flatMap(row => [...row]));
  // Red below 100, green from 100 to 160 and blue above.
  const lookup = Array.from({ length: 256 }, (_, index) => (index < 100 ? 'ff0000' : index <= 160 ? '00ff00' : '0000ff')).join('');

  it.each([
    // The three brightest columns of the eight, 255, 255 and 229, are keyed out, and the mean of the other five is 57.
    { read: 'a colour key', entries: '/ColorSpace/DeviceGray/Mask[200 255]', rgba: [57, 57, 57, 159] },
    // Four columns select blue and four red, and none green, which the mean would select.
    { read: 'an Indexed lookup', entries: `/ColorSpace[/Indexed/DeviceRGB 255<${lookup}>]`, rgba: [128, 0, 128, 255] },
  ])('reads each sample by $read, as the same samples with no filter are read, rather than the mean of a block', ({ entries, rgba }) => {
    const page = drawOnePixel('/Filter/DCTDecode', JPEG, entries);
    expect([[...page.rgba], [...drawOnePixel('', samples, entries).rgba], page.warnings]).toStrictEqual([rgba, rgba, []]);
  });
});

// 16 by 8 samples drawn over one pixel, a reduction past the eightfold one at which a JPEG may be decoded at an eighth of its size: the left half red and opaque, the right half blue and clear, so that only red shows, at half alpha.
const HALVES = Uint8Array.from({ length: 128 }, (_, index) => (index % 16 < 8 ? 0 : 255));
const LOOKUP = `/ColorSpace[/Indexed/DeviceRGB 255<ff0000${'00ff00'.repeat(254)}0000ff>]`;
const HALF_CLEAR = [127, -255];
// The same mask in a progressive frame of one DC scan, which keeps 256 bytes of coefficients at full scale and 4 at an eighth.
const PROGRESSIVE_HALF_CLEAR = jpeg(
  [Q_EIGHT, DC_CATEGORIES, sof({ height: 8, width: 16, components: [[1, 0x11, 0]], marker: 0xc2 }), sos([[1, 0x00]], [0, 0, 0])],
  entropyBytes(HALF_CLEAR.map(dcBits).join('')),
);
const halfClear = (entries: string, data: Uint8Array, mask: Uint8Array, maxCoefficientBytes: number) => {
  const page = renderImagePage({
    width: 1,
    height: 1,
    content: '/Im1 Do',
    objects: [
      imageObject(100, `/Width 16/Height 8/BitsPerComponent 8${entries}/SMask 101 0 R`, data),
      softMask(101, '/Width 16/Height 8/BitsPerComponent 8/Filter/DCTDecode', mask),
    ],
    render: { maxCoefficientBytes },
  });
  return { rgba: [...page.rgba], warnings: page.warnings };
};

describe('a mask behind DCTDecode', () => {
  // A 16 by 16 grey JPEG of four flat blocks of 8 by 8, 188 and 68 over 28 and 228.
  const MASK = dcJpeg({ width: 16, height: 16, differences: [60, -120, -40, 200] });
  const TOP = [orange(188), orange(188), orange(68), orange(68)];
  const BOTTOM = [orange(28), orange(28), orange(228), orange(228)];
  const ALPHAS = rgbaRows(TOP, TOP, BOTTOM, BOTTOM);
  // An image of `width` by 16 samples of 200 100 50 over 4 by 4 pixels, a reduction too small for the JPEG to be decoded at an eighth of its size, under the JPEG as a soft mask whose dictionary holds `entries`.
  const masked = (width: number, entries: string) => {
    const page = renderImagePage({
      width: 4,
      height: 4,
      content: '4 0 0 4 0 0 cm /Im1 Do',
      objects: [
        imageObject(
          100,
          `/Width ${String(width)}/Height 16/ColorSpace/DeviceRGB/BitsPerComponent 8/SMask 101 0 R`,
          Uint8Array.from(Array.from({ length: 16 * width }, () => [200, 100, 50]).flat()),
        ),
        softMask(101, `${entries}/Filter/DCTDecode`, MASK),
      ],
    });
    return { rgba: [...page.rgba], warnings: page.warnings };
  };

  it.each([1, 2, 4, 8, 16])('gives alpha from its 8-bit samples when its BitsPerComponent is %i, beside an image of its size and of another', bits => {
    const entries = `/Width 16/Height 16/BitsPerComponent ${String(bits)}`;
    const expected = { rgba: ALPHAS, warnings: [] };
    expect([masked(16, entries), masked(17, entries)]).toStrictEqual([expected, expected]);
  });

  it('is reduced by the size of its frame when its Width and Height give another, as an image is', () => {
    const expected = { rgba: ALPHAS, warnings: [] };
    expect([masked(16, '/Width 1/Height 1/BitsPerComponent 8'), masked(16, '/Width 2/Height 40/BitsPerComponent 8')]).toStrictEqual([expected, expected]);
  });

  it.each([
    { image: 'an Indexed JPEG', entries: `${LOOKUP}/Filter/DCTDecode`, data: dcJpeg({ width: 16, height: 8, differences: [-128, 255] }) },
    { image: 'unfiltered Indexed samples', entries: LOOKUP, data: HALVES },
    {
      image: 'unfiltered DeviceRGB samples',
      entries: '/ColorSpace/DeviceRGB',
      data: Uint8Array.from([...HALVES].flatMap(value => [255 - value, 0, value])),
    },
  ])('leaves the colour under its clear samples out of the average of $image, which is read at full scale', ({ entries, data }) => {
    const mask = dcJpeg({ width: 16, height: 8, differences: HALF_CLEAR });
    expect(halfClear(entries, data, mask, 1)).toStrictEqual({ rgba: [255, 0, 0, 128], warnings: [] });
  });

  it('is read at full scale beside such an image up to maxCoefficientBytes, and past it at an eighth of its size, where it fits, rather than refused', () => {
    expect(halfClear(LOOKUP, HALVES, PROGRESSIVE_HALF_CLEAR, 256)).toStrictEqual({ rgba: [255, 0, 0, 128], warnings: [] });
    const smaller = [255, 4].map(limit => halfClear(LOOKUP, HALVES, PROGRESSIVE_HALF_CLEAR, limit));
    expect(smaller.map(({ rgba, warnings }) => ({ alpha: rgba[3], warnings }))).toStrictEqual([
      { alpha: 128, warnings: [] },
      { alpha: 128, warnings: [] },
    ]);
    const detail: unknown = expect.stringMatching(/^image \/Im1 \(100 0 R\) is not drawn: /u);
    const refused = halfClear(LOOKUP, HALVES, PROGRESSIVE_HALF_CLEAR, 3);
    expect(refused).toStrictEqual({
      rgba: [...PLACEHOLDER],
      warnings: [{ kind: 'image-over-limit', detail, reason: 'max-coefficient-bytes' }],
    });
  });

  it('draws the placeholder for a stencil mask, whose samples are one bit each, and for an image it masks', () => {
    const stencil = renderImagePage({
      width: 1,
      height: 1,
      content: '1 0 0 rg /Im1 Do',
      objects: [imageObject(100, '/Width 16/Height 16/ImageMask true/BitsPerComponent 1/Filter/DCTDecode', MASK)],
    });
    const explicit = drawMasked('/Mask 101 0 R', [
      streamObject(101, '/Type/XObject/Subtype/Image/Width 16/Height 16/ImageMask true/BitsPerComponent 1/Filter/DCTDecode', MASK),
    ]);
    expect([[...stencil.rgba], stencil.warnings, [...explicit.rgba], explicit.warnings]).toStrictEqual([
      [...PLACEHOLDER],
      [
        {
          kind: 'image-not-drawn',
          detail: 'image /Im1 (100 0 R) is not drawn: its DCTDecode samples are 8 bits each, not 1, as a stencil mask needs',
        },
      ],
      [...PLACEHOLDER, ...PLACEHOLDER, ...PLACEHOLDER, ...PLACEHOLDER],
      [
        {
          kind: 'image-not-drawn',
          detail: "image /Im1 (100 0 R) is not drawn: its mask's DCTDecode samples are 8 bits each, not 1, as a stencil mask needs",
        },
      ],
    ]);
  });
});

describe('a JPEG whose frame is taller than its Height', () => {
  it("reduces an SMask of the dictionary's size onto its own grid, since its rows part from the frame's, rather than reading it row by row beside them", () => {
    // The image's dictionary and its SMask are 8 by 8, but its frame is 8 by 16, two flat data units of 138 over 113: its rows are the frame's, 16, which the mask's 8 cannot be read beside.
    // Drawn over 8 by 8 pixels, device row y shows two frame rows, 138 for rows 0 to 3 and 113 below, at the alpha of mask row y, 255 − 20y.
    const page = renderImagePage({
      width: 8,
      height: 8,
      content: '8 0 0 8 0 0 cm /Im1 Do',
      objects: [
        imageObject(
          100,
          '/Width 8/Height 8/ColorSpace/DeviceGray/BitsPerComponent 8/Filter/DCTDecode/SMask 101 0 R',
          dcJpeg({ width: 8, height: 16, differences: [10, -25] }),
        ),
        softMask(
          101,
          '/Width 8/Height 8/BitsPerComponent 8',
          Uint8Array.from({ length: 64 }, (_, index) => 255 - 20 * Math.floor(index / 8)),
        ),
      ],
    });
    expect({ rgba: [...page.rgba], warnings: page.warnings }).toStrictEqual({
      rgba: rgbaRows(
        ...Array.from({ length: 8 }, (_, y) => Array.from({ length: 8 }, () => withAlpha(y < 4 ? [138, 138, 138] : [113, 113, 113], 255 - 20 * y))),
      ),
      warnings: [],
    });
  });
});
