import type { ColorSource } from '../../color/createColorTransform.ts';
import type { ColorSpaceUse } from '../../content/interpreter.ts';
import type { TestObject } from '../../testing/pdfBuilder.ts';
import type { TextPdf } from '../../testing/textPdf.ts';
import type { RenderedPage, RenderPageOptions } from '../renderPage.ts';
import type { RenderWarning } from './renderWarnings.ts';

import { describe, expect, it } from 'vitest';

import { createColorTransform } from '../../color/createColorTransform.ts';
import { srgbColorSource } from '../../color/srgbSource.ts';
import { createBudget } from '../../document/budget.ts';
import { internalsOf } from '../../document/documentInternals.ts';
import { loadDocument } from '../../document/loadDocument.ts';
import { currentMeter } from '../../document/operation.ts';
import { parseIccProfile } from '../../icc/iccProfile.ts';
import { pdfName, pdfReference } from '../../object/pdfObject.ts';
import { gammaCurveTag, iccProfileBytes, xyzTag } from '../../testing/iccProfileBytes.ts';
import { inOperation } from '../../testing/inOperation.ts';
import { streamBody } from '../../testing/pdfBuilder.ts';
import { textPdfBytes } from '../../testing/textPdf.ts';
import { defaultCmykProfile } from '../colour/defaultCmykProfile.ts';
import { RenderColours } from '../colour/renderColour.ts';
import { renderPage } from '../renderPage.ts';

import { PaintColours } from './paintColour.ts';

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

// `count` fills, each in a ColorSpace resource naming a family of its own that does not exist, so that each raises a colour warning with a detail of its own; the detail of the truncation warning, which counts the warnings the page did not keep.
const truncation = (count: number): string | undefined => {
  const names = Array.from({ length: count }, (_, index) => String(index));
  const page = render({
    pages: [
      {
        content: names.map(name => `/C${name} cs 0 0 1 1 re f`).join(' '),
        resources: `/ColorSpace<<${names.map(name => `/C${name}/Family${name}`).join('')}>>`,
        entries: SMALL,
      },
    ],
  });
  return page.warnings.find(warning => warning.kind === 'warnings-truncated')?.detail;
};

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

  it('forwards the colour resolver warnings it records, at most 1,024, each once', () => {
    // The page keeps 256 of them and counts the rest: 768 of 1,024, and still 768 of 1,025, since the resolver records no warning past 1,024.
    expect([truncation(1024), truncation(1025)]).toStrictEqual([
      '768 further warnings were not kept past the first 256',
      '768 further warnings were not kept past the first 256',
    ]);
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

// The warning of a shading or pattern drawn flat, `object` naming it as the detail does.
const flat = (kind: 'shading-approximated' | 'pattern-approximated', object: string): RenderWarning => ({
  kind,
  detail: `${object} is drawn in one flat colour`,
});
const AXIAL_BODY = '<</ShadingType 2/ColorSpace/DeviceRGB/Coords[0 0 4 0]/Domain[0 4]/Function<</FunctionType 2/Domain[0 4]/C0[1 0 0]/C1[0 0 1]/N 1>>>>';
const shadingForm = (number: number, content: string, resources: string): TestObject => ({
  number,
  body: streamBody(`/Type/XObject/Subtype/Form/BBox[0 0 4 3]/Resources<<${resources}>>`, content),
});

describe('what the warnings of shadings and patterns name', () => {
  it('names two shading objects by their Shading resource names and references, so that their details differ', () => {
    const page = shaded([axial(), { number: 103, body: axial().body }], '/S1 sh /S2 sh /S1 sh');
    expect(page.warnings).toStrictEqual([flat('shading-approximated', 'the shading /S1 (100 0 R)'), flat('shading-approximated', 'the shading /S2 (103 0 R)')]);
  });

  it('warns once for the shadings with no object number of each content stream, naming the first and the stream', () => {
    const page = render({
      pages: [{ content: '/D1 sh /D2 sh /Fm1 Do', resources: `/Shading<</D1 ${AXIAL_BODY}/D2 ${AXIAL_BODY}>>/XObject<</Fm1 100 0 R>>`, entries: SMALL }],
      objects: [shadingForm(100, '/D3 sh /D1 sh', `/Shading<</D3 ${AXIAL_BODY}/D1 ${AXIAL_BODY}>>`)],
    });
    expect(page.warnings).toStrictEqual([
      { kind: 'shading-approximated', detail: "the shadings with no object number in the page's content, the first /D1, are drawn in one flat colour" },
      { kind: 'shading-approximated', detail: 'the shadings with no object number in form /Fm1 (100 0 R), the first /D3, are drawn in one flat colour' },
    ]);
  });

  it('names two shading patterns of one shading by their names and references', () => {
    const page = shaded([axial(), shadingPattern(104), shadingPattern(105)], `${fillWith('P1')} /P2 scn 0 0 1 1 re f`);
    expect(page.warnings).toStrictEqual([
      flat('shading-approximated', 'the shading pattern /P1 (104 0 R)'),
      flat('shading-approximated', 'the shading pattern /P2 (105 0 R)'),
    ]);
  });

  it('warns once for the shading patterns with no object number of a content stream, naming the first and the stream', () => {
    const page = render({
      pages: [
        {
          content: '/Pattern cs /Q1 scn 1 1 2 1 re f /Q2 scn 0 0 1 1 re f',
          resources: '/Pattern<</Q1<</PatternType 2/Shading 100 0 R>>/Q2<</PatternType 2/Shading 100 0 R>>>>',
          entries: SMALL,
        },
      ],
      objects: [axial()],
    });
    expect(page.warnings).toStrictEqual([flat('shading-approximated', "the shading pattern /Q1, which has no object number, in the page's content")]);
  });

  it('names two tiling patterns by their names and references', () => {
    const page = tiled('/Pattern cs /P1 scn 0 1 1 1 re f /U cs 0.2 0.4 0.6 /P2 scn 2 1 1 1 re f');
    expect(page.warnings).toStrictEqual([
      flat('pattern-approximated', 'the tiling pattern /P1 (100 0 R)'),
      flat('pattern-approximated', 'the tiling pattern /P2 (101 0 R)'),
    ]);
  });
});

const stitching = (number: number, entries: string): TestObject => ({ number, body: `<</FunctionType 3/Domain[0 1]/Bounds[]/Encode[0 1]${entries}>>` });
const FUNCTION_SHADING = (functionBody: string): TestObject => ({
  number: 100,
  body: `<</ShadingType 2/ColorSpace/DeviceGray/Coords[0 0 4 0]/Function ${functionBody}>>`,
});
const program = (number: number, source: string, domain = '[0 1]'): TestObject => ({
  number,
  body: streamBody(`/FunctionType 4/Domain${domain}/Range[0 1]`, source),
});
// Seventeen stitching functions in a chain below the shading's, past the nesting of 16.
const chain: ReadonlyArray<TestObject> = Array.from({ length: 18 }, (_, index) =>
  index === 17 ? { number: 101 + index, body: '<</FunctionType 2/Domain[0 1]/N 1>>' } : stitching(101 + index, `/Functions[${String(102 + index)} 0 R]`),
);

// A red square at the column 0 of row 2 before the shading, which an unskipped one over the clip 1 1 2 1 would draw into the columns 1 and 2 of row 1, and a blue one after.
const around = (objects: ReadonlyArray<TestObject>, shadingPaints: number): RenderedPage =>
  render({
    pages: [
      {
        content: `1 0 0 rg 0 0 1 1 re f 1 1 2 1 re W n ${'/S1 sh '.repeat(shadingPaints)}`,
        resources: '/Shading<</S1 100 0 R>>',
        entries: SMALL,
      },
    ],
    objects,
  });

// A stitching function of `count` functions, `items` being their objects or references.
const level = (count: number, items: string): string =>
  `<</FunctionType 3/Domain[0 1]/Functions[${items}]/Bounds[${Array.from({ length: count - 1 }, (_, index) => String((index + 1) / count)).join(' ')}]/Encode[${'0 1 '.repeat(count)}]>>`;

describe('a shading whose Function is past a limit that bounds one function', () => {
  const RED_SQUARE = cover([255, 0, 0], [0], [2]);

  // The Function of each is evaluated at the middle of the Domain [0 1], so a stack past 100 values is met at the evaluation, not the build.
  it.each([
    ['function-cycle', [FUNCTION_SHADING('101 0 R'), stitching(101, '/Functions[101 0 R]')]],
    ['function-depth', [FUNCTION_SHADING('101 0 R'), ...chain]],
    ['calculator-tokens', [FUNCTION_SHADING('101 0 R'), program(101, `{${'1 pop '.repeat(5001)}}`)]],
    ['calculator-procedure-depth', [FUNCTION_SHADING('101 0 R'), program(101, `${'{ '.repeat(17)}${'} '.repeat(17)}`)]],
    ['calculator-stack-values', [FUNCTION_SHADING('101 0 R'), program(101, `{${' 1'.repeat(100)}}`)]],
    [
      'sampled-function-entries',
      [FUNCTION_SHADING('101 0 R'), { number: 101, body: streamBody('/FunctionType 0/Domain[0 1 0 1]/Range[0 1]/Size[4097 4097]/BitsPerSample 8', '') }],
    ],
  ] as const)('skips only the paint of a shading past %s, with that reason', (reason, objects) => {
    const page = around(objects, 1);
    expect([ink(page), reasons(page)]).toStrictEqual([RED_SQUARE, [{ kind: 'paint-not-drawn', reason }]]);
  });

  // A stitching function of 256 stitching functions of 256 exponential functions each, `mids` of them present; the function objects are 1 + mids + 256 × mids.
  const LEAF = '<</FunctionType 2/Domain[0 1]/N 1>>';
  const tree = (mids: number): ReadonlyArray<TestObject> => {
    return [
      FUNCTION_SHADING('101 0 R'),
      { number: 101, body: level(mids, Array.from({ length: mids }, (_, index) => `${String(102 + index)} 0 R`).join(' ')) },
      ...Array.from({ length: mids }, (_, index): TestObject => ({ number: 102 + index, body: level(256, LEAF.repeat(256)) })),
    ];
  };

  it('draws a shading of 65,536 function objects and skips one of 65,537, with function-objects', () => {
    expect(ink(around(tree(255), 1))).toStrictEqual([...cover([0, 0, 0], [1, 2], [1]), ...RED_SQUARE]);
    const page = around(tree(256), 1);
    expect([ink(page), reasons(page)]).toStrictEqual([RED_SQUARE, [{ kind: 'paint-not-drawn', reason: 'function-objects' }]]);
  });

  it('skips only the paint of a shading pattern past one', () => {
    const pattern: TestObject = { number: 104, body: '<</PatternType 2/Shading 100 0 R>>' };
    const cyclic = [FUNCTION_SHADING('101 0 R'), stitching(101, '/Functions[101 0 R]'), pattern];
    const filled = render({
      pages: [
        { content: '1 0 0 rg 0 0 1 1 re f /Pattern cs /P1 scn 1 1 2 1 re f 0 0 1 rg 3 2 1 1 re f', resources: '/Pattern<</P1 104 0 R>>', entries: SMALL },
      ],
      objects: cyclic,
    });
    expect([ink(filled), reasons(filled)]).toStrictEqual([
      [...cover([0, 0, 255], [3], [0]), ...cover([255, 0, 0], [0], [2])],
      [
        { kind: 'shading-approximated', reason: undefined },
        { kind: 'paint-not-drawn', reason: 'function-cycle' },
      ],
    ]);
  });

  it('skips only the paint of a path in a Separation space whose tint transform is past one', () => {
    const tinted = render({
      pages: [
        {
          content: '/Spot cs 0.5 scn 0 0 1 1 re f /Fine cs 0.5 scn 1 0 1 1 re f',
          resources: '/ColorSpace<</Spot[/Separation/Spot/DeviceRGB 101 0 R]/Fine[/Separation/Spot/DeviceRGB 102 0 R]>>',
          entries: SMALL,
        },
      ],
      objects: [stitching(101, '/Functions[101 0 R]'), { number: 102, body: '<</FunctionType 2/Domain[0 1]/C0[1 0 0]/C1[0 0 1]/N 1>>' }],
    });
    // The pixel of the second paint is the tint 0.5 between red and blue: 128, 0, 128.
    expect([ink(tinted), reasons(tinted)]).toStrictEqual([cover([128, 0, 128], [1], [2]), [{ kind: 'paint-not-drawn', reason: 'function-cycle' }]]);
  });
});

// An axial shading in DeviceRGB whose Function is an array of the functions `items`, and a constant exponential function of `value`.
const RGB_ARRAY_SHADING = (items: string): TestObject => ({
  number: 100,
  body: `<</ShadingType 2/ColorSpace/DeviceRGB/Coords[0 0 4 0]/Function[${items}]>>`,
});
const constant = (value: number): string => `<</FunctionType 2/Domain[0 1]/C0[${String(value)}]/C1[${String(value)}]/N 1>>`;

// The first function is a stitching function of 255 stitching functions, the first 254 of 256 constant functions each and the last of `last`, so 1 + 255 + 254 × 256 + last = 65,280 + last function objects; the other two are one each.
const combined = (last: number): ReadonlyArray<TestObject> => [
  RGB_ARRAY_SHADING(`101 0 R ${constant(0.4)}${constant(0.6)}`),
  { number: 101, body: level(255, Array.from({ length: 255 }, (_, index) => `${String(102 + index)} 0 R`).join(' ')) },
  ...Array.from({ length: 255 }, (_, index): TestObject => {
    const count = index === 254 ? last : 256;
    return { number: 102 + index, body: level(count, constant(0.2).repeat(count)) };
  }),
];

describe('a shading whose Function is an array', () => {
  const RED_SQUARE = cover([255, 0, 0], [0], [2]);
  // 0.2, 0.4 and 0.6 are 51, 102 and 153.
  const DRAWN = [...cover(MIDDLE, [1, 2], [1]), ...RED_SQUARE];

  // ISO 32000-1:2008, 8.7.4.5.3, Table 80: an array holds one function for each colour component, so DeviceRGB takes three.
  it('draws an array of one function for each component and skips one of two or four', () => {
    expect(ink(around([RGB_ARRAY_SHADING(`${constant(0.2)}${constant(0.4)}${constant(0.6)}`)], 1))).toStrictEqual(DRAWN);
    for (const items of [`${constant(0.2)}${constant(0.4)}`, `${constant(0.2)}${constant(0.4)}${constant(0.6)}${constant(0.8)}`]) {
      const page = around([RGB_ARRAY_SHADING(items)], 1);
      expect([ink(page), reasons(page)]).toStrictEqual([RED_SQUARE, [{ kind: 'paint-not-drawn', reason: undefined }]]);
    }
  });

  it('skips an array of the wrong length without building its functions', () => {
    // Four functions that name themselves would fail with function-cycle if they were built.
    const cyclic = around([RGB_ARRAY_SHADING('101 0 R 101 0 R 101 0 R 101 0 R'), stitching(101, '/Functions[101 0 R]')], 1);
    expect([ink(cyclic), reasons(cyclic)]).toStrictEqual([RED_SQUARE, [{ kind: 'paint-not-drawn', reason: undefined }]]);
  });

  it('draws an array of 65,536 function objects in all and skips one of 65,537, though each function holds fewer, with function-objects', () => {
    expect(ink(around(combined(254), 1))).toStrictEqual(DRAWN);
    const page = around(combined(255), 1);
    expect([ink(page), reasons(page)]).toStrictEqual([RED_SQUARE, [{ kind: 'paint-not-drawn', reason: 'function-objects' }]]);
  });
});

// A stitching function of `count` exponential subfunctions on [0 1], and a shading that names it.
const wide = (count: number): ReadonlyArray<TestObject> => [
  FUNCTION_SHADING('101 0 R'),
  {
    number: 101,
    body: `<</FunctionType 3/Domain[0 1]/Functions[${Array.from({ length: count }, () => '<</FunctionType 2/Domain[0 1]/N 1>>').join('')}]/Bounds[${Array.from({ length: count - 1 }, (_, index) => String((index + 1) / count)).join(' ')}]/Encode[${'0 1 '.repeat(count)}]>>`,
  },
];

// The processed bytes renderPage charges for `paints` paints of the shading made of `objects`, or what a cap of `cap` bytes throws.
const spent = (objects: ReadonlyArray<TestObject>, paints: number, cap: number = Number.MAX_SAFE_INTEGER): number => {
  const document = loadDocument(
    textPdfBytes({ pages: [{ content: `1 1 2 1 re W n ${'/S1 sh '.repeat(paints)}`, resources: '/Shading<</S1 100 0 R>>', entries: SMALL }], objects }),
  );
  const budget = createBudget([document]);
  budget.run(() => renderPage(document, 0, { size: PPI_72, maxProcessedBytes: cap }));
  return budget.processedBytes.spent;
};

// The processed bytes each paint of the shading made of `objects` charges after the first.
const perPaint = (objects: ReadonlyArray<TestObject>): number => (spent(objects, 3) - spent(objects, 1)) / 2;

describe('the Function of a shading painted again', () => {
  // One evaluation of an exponential function with no C0 charges 192 for the evaluation and 96 for its output: 288; of a stitching function of 100 exponential subfunctions, 192, 16 for the stitching function, 5 for each subfunction and 96 for the costliest of them: 804.
  // Reading the objects of the stitching function once charges one byte for each of its 101 objects and one for each of the 100 entries of its Functions array, which a paint after the first does not charge again.
  it('is built and costed once for each shading, and each paint charges one evaluation', () => {
    const exponential = [FUNCTION_SHADING('101 0 R'), { number: 101, body: '<</FunctionType 2/Domain[0 1]/N 1>>' }];
    expect(perPaint(wide(100)) - perPaint(exponential)).toBe(804 - 288);
  });

  it('ends the call past the cap on processed bytes, at the cap and one past it', () => {
    const objects = wide(100);
    const first = spent(objects, 1);
    const three = spent(objects, 3);
    expect(spent(objects, 3, three)).toBe(three);
    expect(() => spent(objects, 3, three - 1)).toThrow(expect.objectContaining({ reason: 'max-processed-bytes' }));
    expect(() => spent(objects, 1, first - 1)).toThrow(expect.objectContaining({ reason: 'max-processed-bytes' }));
  });

  // A shading with no Function is skipped before anything is built, charging nothing.
  const NONE: ReadonlyArray<TestObject> = [{ number: 100, body: '<</ShadingType 2/ColorSpace/DeviceGray/Coords[0 0 4 0]>>' }];

  it('charges a failed evaluation for each paint after a build that failed, without building again', () => {
    const cyclic = [FUNCTION_SHADING('101 0 R'), stitching(101, '/Functions[101 0 R]')];
    expect(perPaint(cyclic) - perPaint(NONE)).toBe(512);
  });

  it('charges a failed evaluation for each paint after the first, without evaluating again', () => {
    const stack = [FUNCTION_SHADING('101 0 R'), program(101, `{${' 1'.repeat(100)}}`)];
    expect(perPaint(stack) - perPaint(NONE)).toBe(512);
  });

  it('evaluates a shading again after the document changes the function it names', () => {
    const document = loadDocument(
      textPdfBytes({
        pages: [{ content: '1 1 2 1 re W n /S1 sh BT /F1 10 Tf (A) Tj ET /S1 sh', resources: '/Shading<</S1 100 0 R>>/Font<</F1 102 0 R>>', entries: SMALL }],
        objects: [
          FUNCTION_SHADING('101 0 R'),
          { number: 101, body: '<</FunctionType 2/Domain[0 1]/C0[0.2]/C1[0.2]/N 1>>' },
          { number: 102, body: '<</Type/Font/Subtype/TrueType/BaseFont/Missing/FirstChar 65/LastChar 65/Widths[500]>>' },
          { number: 103, body: '<</FunctionType 2/Domain[0 1]/C0[0.8]/C1[0.8]/N 1>>' },
        ],
      }),
    );
    // Asked for a program between the two paints, the provider replaces the function by the one of object 103, which leaves the shading object as it was.
    const page = renderPage(document, 0, {
      size: PPI_72,
      fontProvider: () => {
        document.set({ kind: 'reference', objectNumber: 101, generation: 0 }, { kind: 'reference', objectNumber: 103, generation: 0 });
        return undefined;
      },
    });
    // 0.8 × 255 is 204, which the second paint draws over the 51 of the first and over the box between them.
    expect(ink(page)).toStrictEqual(cover([204, 204, 204], [1, 2], [1]));
  });

  // Each shading's function is one exponential function, whose reading charges one byte, once for each time it is built.
  it.each([
    [64, 0],
    [65, 1],
  ])('keeps the functions of the last 64 shadings: %i shadings painted, then the first again, charge %i bytes more than the last again', (count, extra) => {
    const names = Array.from({ length: count }, (_, index) => `S${String(index).padStart(2, '0')}`);
    const painted = (again: string): number => {
      const objects = names.flatMap((_, index): Array<TestObject> => [
        { number: 100 + 2 * index, body: `<</ShadingType 2/ColorSpace/DeviceGray/Coords[0 0 4 0]/Function ${String(101 + 2 * index)} 0 R>>` },
        { number: 101 + 2 * index, body: '<</FunctionType 2/Domain[0 1]/N 1>>' },
      ]);
      const resources = names.map((name, index) => `/${name} ${String(100 + 2 * index)} 0 R`).join('');
      const document = loadDocument(
        textPdfBytes({
          pages: [
            { content: `1 1 2 1 re W n ${names.map(name => `/${name} sh`).join(' ')} /${again} sh`, resources: `/Shading<<${resources}>>`, entries: SMALL },
          ],
          objects,
        }),
      );
      const budget = createBudget([document]);
      budget.run(() => renderPage(document, 0, { size: PPI_72 }));
      return budget.processedBytes.spent;
    };
    expect(painted('S00') - painted(names[count - 1] ?? '')).toBe(extra);
  });
});

// A PDF value as a test writes it, so that the test can estimate what holding it takes apart from how the code under test holds it.
type Model =
  | { readonly kind: 'number'; readonly value: number }
  | { readonly kind: 'array'; readonly items: ReadonlyArray<Model> }
  | { readonly kind: 'dictionary'; readonly entries: ReadonlyArray<readonly [string, Model]> };

const num = (value: number): Model => ({ kind: 'number', value });
const arr = (...items: ReadonlyArray<Model>): Model => ({ kind: 'array', items });
const dict = (...entries: ReadonlyArray<readonly [string, Model]>): Model => ({ kind: 'dictionary', entries });
const repeated = (count: number, value: number): Array<Model> => Array.from({ length: count }, () => num(value));

const written = (model: Model): string => {
  switch (model.kind) {
    case 'number':
      return String(model.value);
    case 'array':
      return `[${model.items.map(written).join(' ')}]`;
    case 'dictionary':
      return `<<${model.entries.map(([key, value]) => `/${key} ${written(value)}`).join('')}>>`;
  }
};

// 8 bytes for each number and for each array entry and dictionary value, and a byte for each byte of a key.
const estimate = (model: Model): number => {
  switch (model.kind) {
    case 'number':
      return 8;
    case 'array':
      return model.items.reduce((sum, item) => sum + 8 + estimate(item), 0);
    case 'dictionary':
      return model.entries.reduce((sum, [key, value]) => sum + key.length + 8 + estimate(value), 0);
  }
};

const exponential = (outputs: number): Model =>
  dict(['FunctionType', num(2)], ['Domain', arr(num(0), num(1))], ['C0', arr(...repeated(outputs, 0))], ['C1', arr(...repeated(outputs, 1))], ['N', num(1)]);

const stitchingModel = (functions: ReadonlyArray<Model>): Model =>
  dict(
    ['FunctionType', num(3)],
    ['Domain', arr(num(0), num(1))],
    ['Functions', arr(...functions)],
    ['Bounds', arr(...functions.slice(1).map((_, index) => num((index + 1) / functions.length)))],
    ['Encode', arr(...functions.flatMap(() => [num(0), num(1)]))],
  );

const GRAY = { space: pdfName('DeviceGray'), resourceName: undefined, components: [], pattern: undefined } as const satisfies ColorSpaceUse;

// The bytes the shading functions kept for a call are counted as holding after the shadings numbered `painted` are drawn flat in turn, from a document of `objects`.
const keptBytes = (objects: ReadonlyArray<TestObject>, painted: ReadonlyArray<number>): number =>
  inOperation(() => {
    const internals = internalsOf(loadDocument(textPdfBytes({ pages: [{ content: '' }], objects })));
    if (internals === undefined) {
      throw new Error('the document has no internals');
    }
    const paints = new PaintColours(new RenderColours(internals), internals, () => undefined);
    for (const number of painted) {
      paints.shadingColour(pdfReference(number, 0), GRAY, undefined, false);
    }
    return paints.keptBytes;
  });

// An axial shading, object `number`, whose Function entry is `functionEntry`.
const axialShading = (number: number, functionEntry: string): TestObject => ({
  number,
  body: `<</ShadingType 2/ColorSpace/DeviceGray/Coords[0 0 1 0]/Function ${functionEntry}>>`,
});

// Shading `number` and its exponential function of `outputs` outputs, object `number + 1`, whose C0 and C1 are the arrays `number + 2` and `number + 3`, with a string of `pad` bytes beside them, which the count includes a byte for each byte of.
const padded = (number: number, outputs: number, pad: number): Array<TestObject> => [
  axialShading(number, `${String(number + 1)} 0 R`),
  { number: number + 1, body: `<</FunctionType 2/Domain[0 1]/C0 ${String(number + 2)} 0 R/C1 ${String(number + 3)} 0 R/N 1/Pad(${'x'.repeat(pad)})>>` },
  { number: number + 2, body: `[${'0 '.repeat(outputs)}]` },
  { number: number + 3, body: `[${'1 '.repeat(outputs)}]` },
];
const LIMIT = 16_777_216;

describe('what the kept functions of shadings are counted as holding', () => {
  it('counts at least the estimate of what each shape of function reads', () => {
    const sampledDictionary = dict(
      ['FunctionType', num(0)],
      ['Domain', arr(num(0), num(1))],
      ['Range', arr(...repeated(2000, 1))],
      ['Size', arr(num(2))],
      ['BitsPerSample', num(8)],
      ['Decode', arr(...repeated(2000, 1))],
    );
    const sampled = '\u0000'.repeat(2000);
    const calculatorDictionary = dict(['FunctionType', num(4)], ['Domain', arr(num(0), num(1))], ['Range', arr(num(0), num(1))]);
    const calculator = `{${'0 add '.repeat(1000)}}`;
    const streamOf = (model: Model, data: string): string => streamBody(written(model).slice(2, -2), data);
    const shapes = [
      {
        name: 'an exponential function whose C0 and C1 hold 2,000 numbers each',
        model: exponential(2000),
        objects: [],
        entry: written(exponential(2000)),
        data: 0,
      },
      {
        name: 'a stitching function of 500 exponential functions',
        model: stitchingModel(Array.from({ length: 500 }, () => exponential(1))),
        objects: [],
        entry: written(stitchingModel(Array.from({ length: 500 }, () => exponential(1)))),
        data: 0,
      },
      {
        name: 'a stitching function of 20 exponential functions of 200 outputs',
        model: stitchingModel(Array.from({ length: 20 }, () => exponential(200))),
        objects: [],
        entry: written(stitchingModel(Array.from({ length: 20 }, () => exponential(200)))),
        data: 0,
      },
      {
        name: 'a sampled function whose Range and Decode hold 2,000 numbers each',
        model: sampledDictionary,
        objects: [{ number: 101, body: streamOf(sampledDictionary, sampled) }],
        entry: '101 0 R',
        data: sampled.length,
      },
      {
        name: 'a calculator program of 2,000 words',
        model: calculatorDictionary,
        objects: [{ number: 101, body: streamOf(calculatorDictionary, calculator) }],
        entry: '101 0 R',
        data: calculator.length,
      },
    ];
    const rows = shapes.map(({ name, model, objects, entry, data }) => ({
      name,
      counted: keptBytes([axialShading(100, entry), ...objects], [100]),
      estimate: estimate(model) + data,
    }));
    expect(rows.filter(row => row.counted < row.estimate)).toStrictEqual([]);
  });

  it('keeps functions counted at 16 MiB, and functions counted one byte more alone, dropping those kept before', () => {
    const base = keptBytes(padded(100, 52_000, 0), [100]);
    const pad = LIMIT - base;
    expect([
      pad > 0,
      keptBytes(padded(100, 52_000, pad), [100]),
      keptBytes(padded(100, 52_000, pad + 1), [100]),
      keptBytes([...padded(110, 1, 0), ...padded(100, 52_000, pad)], [110, 100]),
      keptBytes([...padded(110, 1, 0), ...padded(100, 52_000, pad + 1)], [110, 100]),
    ]).toStrictEqual([true, LIMIT, LIMIT + 1, LIMIT, LIMIT + 1]);
  });

  it('builds the functions of a shading counted past 16 MiB once however often it is painted', () => {
    // A stitching function of 8 exponential functions that each name the arrays 102 and 103 of 6,600 numbers, counted once for each of them: more than 16 MiB, in objects the document keeps parsed.
    // One evaluation charges 192, 16 for the stitching function, 5 for each subfunction and 96 for each of the 6,600 outputs of the costliest: 633,848, all that a paint after the first charges when nothing is built again.
    const subfunctions = Array.from({ length: 8 }, () => '<</FunctionType 2/Domain[0 1]/C0 102 0 R/C1 103 0 R/N 1>>').join('');
    const objects: Array<TestObject> = [
      axialShading(100, '101 0 R'),
      {
        number: 101,
        body: `<</FunctionType 3/Domain[0 1]/Functions[${subfunctions}]/Bounds[0.125 0.25 0.375 0.5 0.625 0.75 0.875]/Encode[${'0 1 '.repeat(8)}]>>`,
      },
      { number: 102, body: `[${'0 '.repeat(6600)}]` },
      { number: 103, body: `[${'1 '.repeat(6600)}]` },
    ];
    const charged = inOperation(() => {
      const internals = internalsOf(loadDocument(textPdfBytes({ pages: [{ content: '' }], objects })));
      if (internals === undefined) {
        throw new Error('the document has no internals');
      }
      const paints = new PaintColours(new RenderColours(internals), internals, () => undefined);
      const each = [0, 1, 2].map(() => {
        const before = currentMeter().used;
        paints.shadingColour(pdfReference(100, 0), GRAY, undefined, false);
        return currentMeter().used - before;
      });
      return [paints.keptBytes > LIMIT, ...each.slice(1)];
    });
    expect(charged).toStrictEqual([true, 633_848, 633_848]);
  });

  it('keeps the functions of a shading under its reference, so that the shading parsed again builds nothing', () => {
    // The same shading read from a second load of the file is another dictionary under the same reference; drawing it charges one evaluation of the exponential function, 192 and 96 for its output.
    const objects = [axialShading(100, '101 0 R'), { number: 101, body: '<</FunctionType 2/Domain[0 1]/C0[0]/C1[1]/N 1>>' }];
    const bytes = textPdfBytes({ pages: [{ content: '' }], objects });
    const charged = inOperation(() => {
      const internals = internalsOf(loadDocument(bytes));
      const other = internalsOf(loadDocument(bytes));
      if (internals === undefined || other === undefined) {
        throw new Error('the document has no internals');
      }
      const reference = pdfReference(100, 0);
      const first = internals.objects.deref(reference);
      const again = other.objects.deref(reference);
      const paints = new PaintColours(new RenderColours(internals), internals, () => undefined);
      paints.shadingColour(first, GRAY, undefined, false, reference);
      const before = currentMeter().used;
      paints.shadingColour(again, GRAY, undefined, false, reference);
      return [first === again, currentMeter().used - before];
    });
    expect(charged).toStrictEqual([false, 288]);
  });

  it('keeps two shadings counted at 16 MiB together, and drops the first for one byte more', () => {
    const first = keptBytes(padded(100, 26_000, 0), [100]);
    const second = keptBytes(padded(110, 26_000, 0), [110]);
    const pad = LIMIT - first - second;
    expect([
      pad > 0,
      keptBytes([...padded(100, 26_000, 0), ...padded(110, 26_000, pad)], [100, 110]),
      keptBytes([...padded(100, 26_000, 0), ...padded(110, 26_000, pad + 1)], [100, 110]),
    ]).toStrictEqual([true, LIMIT, second + pad + 1]);
  });
});
