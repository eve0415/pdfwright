import type { ColorSource } from '../../color/createColorTransform.ts';
import type { TestObject } from '../../testing/pdfBuilder.ts';
import type { TextPdf } from '../../testing/textPdf.ts';
import type { RenderedPage, RenderPageOptions } from '../renderPage.ts';

import { describe, expect, it } from 'vitest';

import { createColorTransform } from '../../color/createColorTransform.ts';
import { srgbColorSource } from '../../color/srgbSource.ts';
import { loadDocument } from '../../document/loadDocument.ts';
import { parseIccProfile } from '../../icc/iccProfile.ts';
import { gammaCurveTag, iccProfileBytes, xyzTag } from '../../testing/iccProfileBytes.ts';
import { streamBody } from '../../testing/pdfBuilder.ts';
import { textPdfBytes } from '../../testing/textPdf.ts';
import { defaultCmykProfile } from '../colour/defaultCmykProfile.ts';
import { renderPage } from '../renderPage.ts';

type Rgb = readonly [red: number, green: number, blue: number];
type Ink = readonly [column: number, row: number, red: number, green: number, blue: number, alpha: number];

// A 4 by 3 pixel page at 72 pixels per inch: the point (x, y) is the device point (x, 3 - y).
const SMALL = '/CropBox[0 0 4 3]';
const PPI_72 = { kind: 'resolution', pixelsPerInch: 72 } as const;

const render = (input: TextPdf, options: RenderPageOptions = {}): RenderedPage =>
  renderPage(loadDocument(textPdfBytes(input)), 0, { size: PPI_72, ...options });

// Every pixel that is not opaque white, in reading order: the whole output of a page that is mostly paper.
const ink = (page: RenderedPage): Array<Ink> => {
  const found: Array<Ink> = [];
  for (let index = 0; index < page.width * page.height; index++) {
    const [red = -1, green = -1, blue = -1, alpha = -1] = page.rgba.subarray(index * 4, index * 4 + 4);
    if (red !== 255 || green !== 255 || blue !== 255 || alpha !== 255) {
      found.push([index % page.width, Math.floor(index / page.width), red, green, blue, alpha]);
    }
  }
  return found;
};

// The warnings of a page, each detail that holds `fragment` shortened to it: a comparison then names the kind, the reason and the part of the sentence that matters, without freezing the rest of it.
const warned = (page: RenderedPage, fragment: string): Array<{ kind: string; detail: string; reason?: string }> =>
  page.warnings.map(({ kind, detail, reason }) => {
    const shown = detail.includes(fragment) ? fragment : detail;
    return reason === undefined ? { kind, detail: shown } : { kind, detail: shown, reason };
  });

// The kind and the reason of each warning of a page, for a warning whose detail is free text.
const reasons = (page: RenderedPage): Array<{ kind: string; reason: string | undefined }> => page.warnings.map(({ kind, reason }) => ({ kind, reason }));

// The opaque pixels of `colour` at each of `columns` in each of `rows`, in reading order.
const cover = ([red, green, blue]: Rgb, columns: ReadonlyArray<number>, rows: ReadonlyArray<number>): Array<Ink> =>
  rows.flatMap(row => columns.map((column): Ink => [column, row, red, green, blue, 255]));

const hex = (bytes: Uint8Array): string => [...bytes].map(byte => byte.toString(16).padStart(2, '0')).join('');

const iccStream = (number: number, components: number, bytes: Uint8Array): TestObject => ({
  number,
  body: streamBody(`/N ${String(components)}/Filter/ASCIIHexDecode`, `${hex(bytes)}>`),
});

const outputIntent = (profile: number): string =>
  `/OutputIntents[<</Type/OutputIntent/S/GTS_PDFX/OutputConditionIdentifier(Test)/DestOutputProfile ${String(profile)} 0 R>>]`;

// A colour converted from device values to sRGB by the transform the resolver documents (relative colorimetric with black point compensation), built here from the profile or calibrated source directly rather than through the resolver.
const transformed = (source: ColorSource, components: ReadonlyArray<number>): Rgb => {
  const transform = createColorTransform(source, srgbColorSource().profile, { intent: 'relativeColorimetric', blackPointCompensation: true });
  const output = new Float64Array(3);
  transform.convert(Float64Array.from(components), output);
  const [red = 0, green = 0, blue = 0] = output;
  return [Math.round(red * 255), Math.round(green * 255), Math.round(blue * 255)];
};

// An ICC lut8Type table of four input channels and three Lab output channels (ICC.1:2022, 10.10), two grid points a channel and identity curves, whose Lab values are affine in the inks.
const cmykProfile = (lab: (c: number, m: number, y: number, k: number) => Rgb): Uint8Array => {
  const tag = new Uint8Array(48 + 4 * 256 + 16 * 3 + 3 * 256);
  tag.set([0x6d, 0x66, 0x74, 0x31]);
  tag[8] = 4;
  tag[9] = 3;
  tag[10] = 2;
  // The matrix of the table is the identity, e1, e5 and e9 as 1.0 in s15Fixed16.
  for (const offset of [12, 28, 44]) {
    tag[offset + 1] = 1;
  }
  for (let channel = 0; channel < 4; channel++) {
    for (let value = 0; value < 256; value++) {
      tag[48 + channel * 256 + value] = value;
    }
  }
  let at = 48 + 4 * 256;
  // The first input channel varies slowest.
  for (let node = 0; node < 16; node++) {
    const [lightness, a, b] = lab(node >> 3, (node >> 2) & 1, (node >> 1) & 1, node & 1);
    // ICC.1:2022, 10.10, 6.3.4.2: the 8-bit L* is L* × 255 / 100 and a* and b* are 128 + a* and 128 + b*.
    for (const value of [(lightness * 255) / 100, 128 + a, 128 + b]) {
      tag[at++] = Math.min(255, Math.max(0, Math.round(value)));
    }
  }
  for (let channel = 0; channel < 3; channel++) {
    for (let value = 0; value < 256; value++) {
      tag[at + channel * 256 + value] = value;
    }
  }
  return iccProfileBytes({ profileClass: 'prtr', colorSpace: 'CMYK', pcs: 'Lab ', tags: [['A2B0', tag]] });
};

describe('colour through the page', () => {
  // ICCBased RGB with distinct colorants (the sRGB primaries adapted to D50) and a different gamma in each channel.
  const rgbProfile = iccProfileBytes({
    profileClass: 'mntr',
    colorSpace: 'RGB ',
    pcs: 'XYZ ',
    tags: [
      ['rXYZ', xyzTag([0.4361, 0.2225, 0.0139])],
      ['gXYZ', xyzTag([0.3851, 0.7169, 0.0971])],
      ['bXYZ', xyzTag([0.1431, 0.0606, 0.7141])],
      ['rTRC', gammaCurveTag(1.8)],
      ['gTRC', gammaCurveTag(2.2)],
      ['bTRC', gammaCurveTag(2.6)],
    ],
  });
  const grayProfile = iccProfileBytes({ profileClass: 'mntr', colorSpace: 'GRAY', pcs: 'XYZ ', tags: [['kTRC', gammaCurveTag(1.8)]] });
  // Tint transforms: tint 0.3 of a magenta ramp, and two tints swapped into red and green.
  const magenta = '<</FunctionType 2/Domain[0 1]/C0[0 0 0 0]/C1[0 1 0 0]/N 1>>';
  const swap: TestObject = { number: 102, body: streamBody('/FunctionType 4/Domain[0 1 0 1]/Range[0 1 0 1 0 1]', '{exch 0}') };
  const calRgb = {
    whitePoint: { x: 0.9505, y: 1, z: 1.089 },
    gamma: [1.8, 2.2, 2.4],
    matrix: [0.4124, 0.2126, 0.0193, 0.3576, 0.7152, 0.1192, 0.1805, 0.0722, 0.9505],
  } as const;
  const resources = `/ColorSpace<</I[/Indexed/DeviceRGB 2<ff000000ff003366cc>]/M[/Separation/Spot/DeviceCMYK ${magenta}]/N[/DeviceN[/A/B]/DeviceRGB 102 0 R]/CR[/CalRGB<</WhitePoint[0.9505 1 1.089]/Gamma[1.8 2.2 2.4]/Matrix[0.4124 0.2126 0.0193 0.3576 0.7152 0.1192 0.1805 0.0722 0.9505]>>]/L[/Lab<</WhitePoint[0.9505 1 1.089]>>]/IR[/ICCBased 100 0 R]/IG[/ICCBased 101 0 R]>>`;
  const objects = [iccStream(100, 3, rgbProfile), iccStream(101, 1, grayProfile), swap];

  interface Family {
    readonly name: string;
    readonly colour: string;
    readonly expected: Rgb;
  }
  const families: ReadonlyArray<Family> = [
    // 0.3 × 255 is exactly 76.5, which rounds to 77.
    { name: 'DeviceGray', colour: '0.3 g', expected: [77, 77, 77] },
    // 0.2 × 255 is 51, 0.4 × 255 is 102 and 0.6 × 255 is 153.
    { name: 'DeviceRGB', colour: '0.2 0.4 0.6 rg', expected: [51, 102, 153] },
    // LittleCMS 2.16 transicc through the built-in profile, relative colorimetric with black point compensation, CMYK 30 60 10 5 %: 171.2257 115.5564 158.8327.
    { name: 'DeviceCMYK', colour: '0.3 0.6 0.1 0.05 k', expected: [171, 116, 159] },
    { name: 'CalRGB', colour: '/CR cs 0.3 0.6 0.1 sc', expected: transformed({ kind: 'calRGB', ...calRgb }, [0.3, 0.6, 0.1]) },
    // transicc of XYZ from cmsLab2XYZ under the D65 white, adapted to D50, for L* 50 a* 30 b* -20: 153.4708 100.9066 153.3424.
    { name: 'Lab', colour: '/L cs 50 30 -20 sc', expected: [153, 101, 153] },
    {
      name: 'ICCBased of three components',
      colour: '/IR cs 0.3 0.6 0.1 sc',
      expected: transformed({ kind: 'icc', profile: parseIccProfile(rgbProfile) }, [0.3, 0.6, 0.1]),
    },
    // transicc of that gray profile, gray 76.5: 95.0117 95.0311 95.0117.
    { name: 'ICCBased of one component', colour: '/IG cs 0.3 sc', expected: [95, 95, 95] },
    // Entry 2 is the bytes 33 66 cc, which are 51, 102 and 204 as device RGB.
    { name: 'Indexed', colour: '/I cs 2 sc', expected: [51, 102, 204] },
    // Magenta at 0.3 is CMYK 0 0.3 0 0, which the built-in profile converts to 248.6031 193.4747 217.1712 by transicc.
    { name: 'Separation', colour: '/M cs 0.3 sc', expected: [249, 193, 217] },
    // The calculator function swaps the tints 0.25 and 0.6 into red 0.6 and green 0.25, which are 153 and 63.75 and so 64.
    { name: 'DeviceN', colour: '/N cs 0.25 0.6 sc', expected: [153, 64, 0] },
  ];

  it.each(families)('fills with $name through the right colour space and the paint components', ({ colour, expected }) => {
    const page = render({ pages: [{ content: `${colour} 1 1 2 1 re f`, resources, entries: SMALL }], objects });
    // The rectangle covers the columns 1 and 2 of row 1, whole pixels.
    expect([ink(page), page.warnings]).toStrictEqual([cover(expected, [1, 2], [1]), []]);
  });

  it('separates the families it is tested with', () => {
    expect(new Set(families.map(({ expected }) => expected.join(' '))).size).toBe(families.length);
  });

  it('strokes with the stroke colour of each space, not the fill colour', () => {
    // Three horizontal lines of width 1 across the page, each covering a whole row, with a fill colour that none of them takes.
    const page = render({
      pages: [
        {
          content: '0 g 1 w 0 0.5 m 4 0.5 l /I CS 2 SCN S 0 1.5 m 4 1.5 l /M CS 0.3 SCN S 0 2.5 m 4 2.5 l 0.2 0.4 0.6 RG S',
          resources,
          entries: SMALL,
        },
      ],
      objects,
    });
    // The line at y 0.5 covers y 0 to 1, which is the bottom row 2, y 1.5 the row 1 and y 2.5 the row 0.
    expect([ink(page), page.warnings]).toStrictEqual([
      [...cover([51, 102, 153], [0, 1, 2, 3], [0]), ...cover([249, 193, 217], [0, 1, 2, 3], [1]), ...cover([51, 102, 204], [0, 1, 2, 3], [2])],
      [],
    ]);
  });

  it('fills and strokes one path in the fill space and the stroke space', () => {
    // The rectangle 2 2 4 4 with a stroke of width 2 covers the points 1 to 7, a ring over the fill, which shows alone in the hole at 3 to 5: the columns and rows 3 and 4 of the 8 by 8 pixel page.
    const page = render({
      pages: [{ content: '/I cs 2 sc /M CS 0.3 SCN 2 w 2 2 4 4 re B', resources, entries: '/CropBox[0 0 8 8]' }],
      objects,
    });
    const expected: Array<Ink> = [];
    for (let row = 1; row <= 6; row++) {
      for (let column = 1; column <= 6; column++) {
        const hole = column >= 3 && column <= 4 && row >= 3 && row <= 4;
        expected.push([column, row, ...(hole ? ([51, 102, 204] as const) : ([249, 193, 217] as const)), 255]);
      }
    }
    expect([ink(page), page.warnings]).toStrictEqual([expected, []]);
  });
});

describe('Indexed lookups shorter than their entries', () => {
  it('reads the missing bytes as 0 and forwards one warning', () => {
    // hival 2 over DeviceRGB needs 9 bytes and the lookup holds 6: entry 1 is 00ff00, within it, and entry 2 is past it, 000000.
    const page = render({
      pages: [
        {
          content: '/J cs 1 sc 0 1 1 1 re f 2 sc 2 1 1 1 re f 2 sc 3 1 1 1 re f',
          resources: '/ColorSpace<</J[/Indexed/DeviceRGB 2<ff000000ff00>]>>',
          entries: SMALL,
        },
      ],
    });
    expect(ink(page)).toStrictEqual([
      [0, 1, 0, 255, 0, 255],
      [2, 1, 0, 0, 0, 255],
      [3, 1, 0, 0, 0, 255],
    ]);
    expect(warned(page, '6 of the 9 bytes')).toStrictEqual([{ kind: 'indexed-lookup-short', detail: '6 of the 9 bytes' }]);
  });

  it('reads the byte a lookup holds of an entry cut short', () => {
    // 7 of 9 bytes: entry 2 is 33 00 00, so its red is 51.
    const page = render({
      pages: [{ content: '/K cs 2 sc 1 1 2 1 re f', resources: '/ColorSpace<</K[/Indexed/DeviceRGB 2<ff000000ff0033>]>>', entries: SMALL }],
    });
    expect(ink(page)).toStrictEqual(cover([51, 0, 0], [1, 2], [1]));
    expect(warned(page, '7 of the 9 bytes')).toStrictEqual([{ kind: 'indexed-lookup-short', detail: '7 of the 9 bytes' }]);
  });

  it('warns of nothing when the lookup holds every entry', () => {
    const page = render({
      pages: [{ content: '/J cs 2 sc 1 1 2 1 re f', resources: '/ColorSpace<</J[/Indexed/DeviceRGB 2<ff000000ff003366cc>]>>', entries: SMALL }],
    });
    expect([ink(page), page.warnings]).toStrictEqual([cover([51, 102, 204], [1, 2], [1]), []]);
  });
});

describe('colour warnings with a reason', () => {
  const garbage: TestObject = { number: 100, body: streamBody('/N 3', 'this is not a profile') };

  it('forwards the reason of an ICCBased stream that is not a profile, once however many paints use it', () => {
    // The space is converted as DeviceRGB, as its N says, and three paints use it.
    const page = render({
      pages: [
        {
          content: '/B cs 0.2 0.4 0.6 sc 0 1 1 1 re f 1 1 1 1 re f 2 1 1 1 re f',
          resources: '/ColorSpace<</B[/ICCBased 100 0 R]>>',
          entries: SMALL,
        },
      ],
      objects: [garbage],
    });
    expect(ink(page)).toStrictEqual(cover([51, 102, 153], [0, 1, 2], [1]));
    expect(reasons(page)).toStrictEqual([{ kind: 'icc-profile-unusable', reason: 'truncated' }]);
  });

  it('forwards the reason of an output intent that is not a profile, once however many paints use DeviceCMYK', () => {
    const page = render({
      pages: [{ content: '0.3 0.6 0.1 0.05 k 0 1 1 1 re f 1 1 1 1 re f 2 1 1 1 re f', entries: SMALL }],
      objects: [garbage],
      catalog: outputIntent(100),
    });
    // The intent is ignored, so DeviceCMYK takes the built-in profile's 171 116 159.
    expect(ink(page)).toStrictEqual(cover([171, 116, 159], [0, 1, 2], [1]));
    expect(reasons(page)).toStrictEqual([{ kind: 'output-intent-unusable', reason: 'truncated' }]);
  });
});

describe('the output intent and the default CMYK profile', () => {
  // Two CMYK profiles whose Lab values are affine in the inks and differ from each other and from the built-in profile.
  const first = cmykProfile((c, m, y, k) => [95 - 20 * c - 20 * m - 10 * y - 45 * k, 40 * m - 30 * c, 50 * y - 20 * c]);
  const second = cmykProfile((c, m, y, k) => [90 - 30 * c - 10 * m - 20 * y - 30 * k, 20 + 30 * c - 40 * m, 50 * y - 30]);
  const cmyk = [0.3, 0.6, 0.1, 0.05];
  const builtIn: Rgb = [171, 116, 159];
  const viaFirst = transformed({ kind: 'icc', profile: parseIccProfile(first) }, cmyk);
  const viaSecond = transformed({ kind: 'icc', profile: parseIccProfile(second) }, cmyk);
  const paint = `${cmyk.join(' ')} k 1 1 2 1 re f`;

  const fillOf = (options: RenderPageOptions, intent: boolean): Array<Ink> => {
    const page = render(
      { pages: [{ content: paint, entries: SMALL }], objects: [iccStream(100, 4, first)], catalog: intent ? outputIntent(100) : '' },
      options,
    );
    expect(page.warnings).toStrictEqual([]);
    return ink(page);
  };

  it('converts the built-in profile, the output intent and the default profile to three different colours', () => {
    // The built-in value is the one LittleCMS transicc gives for the built-in profile.
    expect(transformed({ kind: 'icc', profile: defaultCmykProfile() }, cmyk)).toStrictEqual(builtIn);
    expect(new Set([builtIn, viaFirst, viaSecond].map(colour => colour.join(' '))).size).toBe(3);
  });

  it('converts DeviceCMYK through the built-in profile where there is no output intent', () => {
    expect(fillOf({}, false)).toStrictEqual(cover(builtIn, [1, 2], [1]));
  });

  it('converts DeviceCMYK through the output intent by default and with honour', () => {
    expect(fillOf({}, true)).toStrictEqual(cover(viaFirst, [1, 2], [1]));
    expect(fillOf({ outputIntent: 'honour' }, true)).toStrictEqual(cover(viaFirst, [1, 2], [1]));
  });

  it('ignores the output intent when told to', () => {
    expect(fillOf({ outputIntent: 'ignore' }, true)).toStrictEqual(cover(builtIn, [1, 2], [1]));
  });

  it('converts DeviceCMYK through the given default profile where no output intent applies', () => {
    expect(fillOf({ defaultCmykProfile: second }, false)).toStrictEqual(cover(viaSecond, [1, 2], [1]));
    expect(fillOf({ defaultCmykProfile: second, outputIntent: 'ignore' }, true)).toStrictEqual(cover(viaSecond, [1, 2], [1]));
  });

  it('prefers an honoured output intent to the given default profile', () => {
    expect(fillOf({ defaultCmykProfile: second }, true)).toStrictEqual(cover(viaFirst, [1, 2], [1]));
  });
});

// The Type 2 function on [0 4] gives C0 + t × (C1 - C0): at t 2 it is 0.4 + 2 × (0.3 - 0.4) = 0.2, 0.2 + 2 × (0.3 - 0.2) = 0.4 and 0 + 2 × 0.3 = 0.6, which are 51, 102 and 153; at t 0.5 it would be 0.35, 0.25 and 0.15.
const RAMP = '<</FunctionType 2/Domain[0 4]/C0[0.4 0.2 0]/C1[0.3 0.3 0.3]/N 1>>';
const MIDDLE: Rgb = [51, 102, 153];
const GREY: Rgb = [128, 128, 128];
const FLAT = 'one flat colour';
const SHADING_WARNING = { kind: 'shading-approximated', detail: FLAT } as const;
const PATTERN_WARNING = { kind: 'pattern-approximated', detail: FLAT } as const;

const axial = (entries = ''): TestObject => ({
  number: 100,
  body: `<</ShadingType 2/ColorSpace/DeviceRGB/Coords[0 0 4 0]/Domain[0 4]/Function ${RAMP}${entries}>>`,
});
const mesh = (type: 4 | 5 | 6 | 7, entries = ''): TestObject => ({
  number: 100,
  body: streamBody(
    `/ShadingType ${String(type)}/ColorSpace/DeviceRGB/BitsPerCoordinate 8/BitsPerComponent 8/BitsPerFlag 8/VerticesPerRow 2/Decode[0 4 0 3 0 1 0 1 0 1]${entries}`,
    '',
  ),
});
// A function-based shading on [0 4 0 2], whose function gives (0.2x, 0.6, 0.2y): at the centre (2, 1) that is 0.4, 0.6 and 0.2, which are 102, 153 and 51, where the centre of [0 1 0 1] would give 0.1, 0.6 and 0.1.
const FUNCTION_BASED: ReadonlyArray<TestObject> = [
  { number: 100, body: '<</ShadingType 1/ColorSpace/DeviceRGB/Domain[0 4 0 2]/Function 101 0 R>>' },
  { number: 101, body: streamBody('/FunctionType 4/Domain[0 4 0 2]/Range[0 1 0 1 0 1]', '{exch 0.2 mul exch 0.2 mul 0.6 exch}') },
];
const shaded = (objects: ReadonlyArray<TestObject>, content: string): RenderedPage =>
  render({ pages: [{ content, resources: '/Shading<</S1 100 0 R/S2 103 0 R>>/Pattern<</P1 104 0 R/P2 105 0 R>>', entries: SMALL }], objects });
const shadingPattern = (number: number): TestObject => ({ number, body: '<</PatternType 2/Shading 100 0 R>>' });
const fillWith = (name: string): string => `/Pattern cs /${name} scn 1 1 2 1 re f`;

describe('shadings drawn flat', () => {
  it('fills the clip of sh with an axial shading at the middle of its Domain', () => {
    const page = shaded([axial()], '1 1 2 1 re W n /S1 sh');
    expect([ink(page), warned(page, FLAT)]).toStrictEqual([cover(MIDDLE, [1, 2], [1]), [SHADING_WARNING]]);
  });

  it('fills the whole page with sh where no clip narrows it', () => {
    const page = shaded([axial()], '/S1 sh');
    expect(ink(page)).toStrictEqual(cover(MIDDLE, [0, 1, 2, 3], [0, 1, 2]));
  });

  it('draws sh only inside the BBox, in the space of the current matrix, and within the clip', () => {
    // ISO 32000-1:2008, 8.7.4.2: the BBox [0.5 0.5 2 1] under the matrix 2 0 0 2 is the points 1 to 4 across and 1 to 2 up: the columns 1 to 3 of row 1.
    const scaled = shaded([axial('/BBox[0.5 0.5 2 1]')], '2 0 0 2 0 0 cm /S1 sh');
    expect(ink(scaled)).toStrictEqual(cover(MIDDLE, [1, 2, 3], [1]));
    // The clip 0 0 3 3 and the BBox [1 0 4 2] meet in the points 1 to 3 across and 0 to 2 up: the columns 1 and 2 of rows 1 and 2.
    const clipped = shaded([axial('/BBox[1 0 4 2]')], '0 0 3 3 re W n /S1 sh');
    expect(ink(clipped)).toStrictEqual(cover(MIDDLE, [1, 2], [1, 2]));
  });

  it('fills with a function-based shading at the centre of its Domain rectangle', () => {
    const page = shaded(FUNCTION_BASED, '1 1 2 1 re W n /S1 sh');
    expect([ink(page), warned(page, FLAT)]).toStrictEqual([cover([102, 153, 51], [1, 2], [1]), [SHADING_WARNING]]);
  });

  it.each([4, 5, 6, 7] as const)('fills with a Type %i mesh shading in grey, whatever its Background', type => {
    // ISO 32000-1:2008, 8.7.4.5.1, Table 78: Background applies only to a shading pattern, so sh ignores it.
    const page = shaded([mesh(type, '/Background[0.6 0.2 0.4]')], '1 1 2 1 re W n /S1 sh');
    expect([ink(page), warned(page, FLAT)]).toStrictEqual([cover(GREY, [1, 2], [1]), [SHADING_WARNING]]);
  });

  it('warns once for each shading object however many times sh paints it', () => {
    const second: TestObject = { number: 103, body: axial().body };
    const page = shaded([axial(), second], '1 1 2 1 re W n /S1 sh /S1 sh /S1 sh');
    expect(warned(page, FLAT)).toStrictEqual([SHADING_WARNING]);
    const both = shaded([axial(), second], '1 1 2 1 re W n /S1 sh /S2 sh /S1 sh');
    expect(warned(both, FLAT)).toStrictEqual([SHADING_WARNING, SHADING_WARNING]);
  });
});

describe('shading patterns drawn flat', () => {
  it('fills the shape with an axial shading at the middle of its Domain', () => {
    const page = shaded([axial(), shadingPattern(104)], fillWith('P1'));
    expect([ink(page), warned(page, FLAT)]).toStrictEqual([cover(MIDDLE, [1, 2], [1]), [SHADING_WARNING]]);
  });

  it('fills the shape with a mesh shading in its Background', () => {
    // Background [0.6 0.2 0.4] is 153, 51 and 102; 0.2 × 255 is 51.
    const page = shaded([mesh(4, '/Background[0.6 0.2 0.4]'), shadingPattern(104)], fillWith('P1'));
    expect([ink(page), warned(page, FLAT)]).toStrictEqual([cover([153, 51, 102], [1, 2], [1]), [SHADING_WARNING]]);
  });

  it('fills the shape with a mesh shading without a Background in grey', () => {
    const page = shaded([mesh(4), shadingPattern(104)], fillWith('P1'));
    expect([ink(page), warned(page, FLAT)]).toStrictEqual([cover(GREY, [1, 2], [1]), [SHADING_WARNING]]);
  });

  it('fills the shape with a mesh shading whose Background has another number of components in grey', () => {
    const page = shaded([mesh(6, '/Background[0.6 0.2]'), shadingPattern(104)], fillWith('P1'));
    expect(ink(page)).toStrictEqual(cover(GREY, [1, 2], [1]));
  });

  it('fills with a function-based shading at the centre of its Domain rectangle', () => {
    const page = shaded([...FUNCTION_BASED, shadingPattern(104)], fillWith('P1'));
    expect(ink(page)).toStrictEqual(cover([102, 153, 51], [1, 2], [1]));
  });

  it('warns once for each pattern object however many paints use it', () => {
    const objects = [axial(), shadingPattern(104), shadingPattern(105)];
    const same = shaded(objects, `${fillWith('P1')} 0 0 1 1 re f /P1 scn 3 2 1 1 re f`);
    expect(warned(same, FLAT)).toStrictEqual([SHADING_WARNING]);
    const two = shaded(objects, `${fillWith('P1')} /P2 scn 3 2 1 1 re f /P1 scn 0 0 1 1 re f`);
    expect(warned(two, FLAT)).toStrictEqual([SHADING_WARNING, SHADING_WARNING]);
  });
});

// The cell of a tiling pattern paints a red square where it is coloured, which a flat drawing leaves out.
const tiling = (number: number, paintType: 1 | 2): TestObject => ({
  number,
  body: streamBody(
    `/PatternType 1/PaintType ${String(paintType)}/TilingType 1/BBox[0 0 2 2]/XStep 2/YStep 2/Resources<<>>`,
    paintType === 1 ? '1 0 0 rg 0 0 1 1 re f' : '0 0 1 1 re f',
  ),
});
const tiled = (content: string): RenderedPage =>
  render({
    pages: [{ content, resources: '/Pattern<</P1 100 0 R/P2 101 0 R>>/ColorSpace<</U[/Pattern/DeviceRGB]>>', entries: SMALL }],
    objects: [tiling(100, 1), tiling(101, 2)],
  });

describe('tiling patterns drawn flat', () => {
  it('fills the shape of a coloured pattern in grey, without its cell content', () => {
    const page = tiled('/Pattern cs /P1 scn 1 1 2 1 re f');
    expect([ink(page), warned(page, FLAT)]).toStrictEqual([cover(GREY, [1, 2], [1]), [PATTERN_WARNING]]);
  });

  it('fills the shape of an uncoloured pattern in the colour scn gave in its base space', () => {
    // ISO 32000-1:2008, 8.7.3.3: the components before the pattern name are the colour in the base space.
    const page = tiled('/U cs 0.2 0.4 0.6 /P2 scn 1 1 2 1 re f');
    expect([ink(page), warned(page, FLAT)]).toStrictEqual([cover(MIDDLE, [1, 2], [1]), [PATTERN_WARNING]]);
  });

  it('fills the shape of an uncoloured pattern in the colour of each paint, warning once for the pattern', () => {
    const page = tiled('/U cs 0.2 0.4 0.6 /P2 scn 0 1 1 1 re f 0.6 0.4 0.2 /P2 scn 1 1 1 1 re f 0.4 0.6 0.2 /P2 scn 2 1 1 1 re f');
    expect([ink(page), warned(page, FLAT)]).toStrictEqual([
      [...cover(MIDDLE, [0], [1]), ...cover([153, 102, 51], [1], [1]), ...cover([102, 153, 51], [2], [1])],
      [PATTERN_WARNING],
    ]);
  });

  it('warns once for each pattern object however many paints use it', () => {
    const page = tiled('/Pattern cs /P1 scn 0 1 1 1 re f 1 1 1 1 re f /U cs 0.2 0.4 0.6 /P2 scn 2 1 1 1 re f 3 1 1 1 re f');
    expect([ink(page), warned(page, FLAT)]).toStrictEqual([
      [...cover(GREY, [0, 1], [1]), ...cover(MIDDLE, [2, 3], [1])],
      [PATTERN_WARNING, PATTERN_WARNING],
    ]);
  });
});
