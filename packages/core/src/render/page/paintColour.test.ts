import type { ColorSource } from '../../color/createColorTransform.ts';
import type { ColorSpaceUse } from '../../content/interpreter.ts';
import type { TestObject } from '../../testing/pdfBuilder.ts';
import type { TextPdf } from '../../testing/textPdf.ts';
import type { RenderedPage, RenderPageOptions } from '../renderPage.ts';
import type { RenderWarning } from '../renderWarnings.ts';

import { describe, expect, it, vi } from 'vitest';

import { createColorTransform } from '../../color/createColorTransform.ts';
import { srgbColorSource } from '../../color/srgbSource.ts';
import { createBudget } from '../../document/budget.ts';
import { internalsOf } from '../../document/documentInternals.ts';
import { loadDocument } from '../../document/loadDocument.ts';
import { countedObject } from '../../function/functionCost.ts';
import { parseIccProfile } from '../../icc/iccProfile.ts';
import { IDENTITY } from '../../number/matrix.ts';
import { dictionaryOf } from '../../object/objectValues.ts';
import { pdfName, pdfReference } from '../../object/pdfObject.ts';
import { currentMeter } from '../../operation/operation.ts';
import {
  gammaCurveTag,
  iccProfileBytes,
  lut16Tag,
  parametricCurveTag,
  rgbProfileWithCurve,
  withMalformedCopyright,
  xyzTag,
} from '../../testing/iccProfileBytes.ts';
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

// Fills in the colour space B of the page `drawnIn` draws, on both sides of the threshold of the curves below.
const fills = '/B cs 0.5 0.75 0.1875 sc 0 1 1 1 re f 1 0.5 0.25 sc 1 1 1 1 re f';

// The page that `content` draws with B an ICCBased space of `profile`.
const drawnIn = (profile: Uint8Array, content: string, components = 3): RenderedPage =>
  render({ pages: [{ content, resources: '/ColorSpace<</B[/ICCBased 100 0 R]>>', entries: SMALL }], objects: [iccStream(100, components, profile)] });

// A Gray profile of exponent 1.5 with `tags` beside its grayTRC tag.
const grayWith = (tags: ReadonlyArray<readonly [string, Uint8Array]>) =>
  iccProfileBytes({ profileClass: 'mntr', colorSpace: 'GRAY', pcs: 'XYZ ', tags: [['kTRC', gammaCurveTag(1.5)], ...tags] });

describe('profiles that a transform reads only in part', () => {
  it('draws through a profile whose copyright tag is malformed as through the sound profile, with no warning', () => {
    const sound = rgbProfileWithCurve(gammaCurveTag(1.5));
    const page = drawnIn(withMalformedCopyright(sound), fills);
    expect([ink(page), page.warnings]).toStrictEqual([ink(drawnIn(sound, fills)), []]);
    expect(ink(page)).not.toStrictEqual(ink(drawnIn(rgbProfileWithCurve(gammaCurveTag(2.2)), fills)));
  });

  // ICC.1:2022, 10.18, Table 68: type 3 with g = 2, a = 1, b = -0.25 and d = 0.125 gives (x - 0.25)², 0 where x - 0.25 is negative.
  it('draws through a parametric curve whose power takes a negative base', () => {
    const page = drawnIn(rgbProfileWithCurve(parametricCurveTag(3, [2, 1, -0.25, 0.5, 0.125])), fills);
    const linear = '/B cs 0.0625 0.25 0 sc 0 1 1 1 re f 0.5625 0.0625 0 sc 1 1 1 1 re f';
    expect([ink(page), page.warnings]).toStrictEqual([ink(drawnIn(rgbProfileWithCurve(gammaCurveTag(1)), linear)), []]);
  });

  it('draws through the grayTRC tag of a Gray profile that also holds RGB TRC tags', () => {
    const both = grayWith([
      ['rTRC', gammaCurveTag(3)],
      ['gTRC', gammaCurveTag(3)],
      ['bTRC', gammaCurveTag(3)],
    ]);
    const fill = '/B cs 0.5 sc 0 1 1 1 re f';
    const page = drawnIn(both, fill, 1);
    expect([ink(page), page.warnings]).toStrictEqual([ink(drawnIn(grayWith([]), fill, 1)), []]);
  });
});

// ICC.1:2022, 10.10: lut16Type writes L* 100 as FF00h and a* and b* 0 as 8000h, so each ink takes 15,000 off a lightness that is L* 100 for no ink and about L* 31 for full ink.
it('draws full ink of a CMY profile as black and no ink as white', () => {
  const corners = Array.from({ length: 8 }, (_, bits) => [0xff_00 - 15_000 * ((bits & 1) + ((bits >> 1) & 1) + (bits >> 2)), 0x80_00, 0x80_00]).flat();
  const profile = iccProfileBytes({ profileClass: 'prtr', colorSpace: 'CMY ', pcs: 'Lab ', tags: [['A2B0', lut16Tag(3, 3, corners)]] });
  const page = drawnIn(profile, '/B cs 1 1 1 sc 0 0 4 3 re f 0 0 0 sc 1 1 1 1 re f');
  const gray = drawnIn(profile, '0 g 0 0 4 3 re f 1 g 1 1 1 1 re f');
  expect([ink(page), page.warnings]).toStrictEqual([ink(gray), []]);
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

// The colour of the RAMP shading at shading x, which a shading of type 2 over Coords [0 0 4 0] and Domain [0 4] samples at the nearest of 257 values of t: C0 + t (C1 − C0), each component clamped to 0 to 1 as it is converted.
const rampAt = (x: number): Rgb => {
  // The sample k of 256 intervals is t = (0 × (256 − k) + 4 k) / 256 = 4 k / 256.
  const t = (4 * Math.floor((x / 4) * 256 + 0.5)) / 256;
  const [red, green, blue] = [0.4 + t * (0.3 - 0.4), 0.2 + t * (0.3 - 0.2), t * 0.3].map(value => Math.round(Math.min(1, Math.max(0, value)) * 255));
  return [red ?? 0, green ?? 0, blue ?? 0];
};
// The pixels at each of `columns` in each of `rows`, each in the colour `at` gives the centre of its column.
const shadedCover = (at: (x: number) => Rgb, columns: ReadonlyArray<number>, rows: ReadonlyArray<number>): Array<Ink> =>
  rows.flatMap(row => columns.map((column): Ink => [column, row, ...at(column + 0.5), 255]));

describe('shadings sh paints', () => {
  it('fills the clip of sh with an axial shading along its axis', () => {
    const page = shaded([axial()], '1 1 2 1 re W n /S1 sh');
    expect([ink(page), page.warnings]).toStrictEqual([shadedCover(rampAt, [1, 2], [1]), []]);
  });

  it('fills the whole page with sh where no clip narrows it', () => {
    const page = shaded([axial()], '/S1 sh');
    expect(ink(page)).toStrictEqual(shadedCover(rampAt, [0, 1, 2, 3], [0, 1, 2]));
  });

  it('draws sh only inside the BBox, in the space of the current matrix, and within the clip', () => {
    // ISO 32000-1:2008, 8.7.4.2: the BBox [0.5 0.5 2 1] under the matrix 2 0 0 2 is the points 1 to 4 across and 1 to 2 up: the columns 1 to 3 of row 1, where shading x is page x / 2.
    const scaled = shaded([axial('/BBox[0.5 0.5 2 1]')], '2 0 0 2 0 0 cm /S1 sh');
    expect(ink(scaled)).toStrictEqual(shadedCover(x => rampAt(x / 2), [1, 2, 3], [1]));
    // The clip 0 0 3 3 and the BBox [1 0 4 2] meet in the points 1 to 3 across and 0 to 2 up: the columns 1 and 2 of rows 1 and 2.
    const clipped = shaded([axial('/BBox[1 0 4 2]')], '0 0 3 3 re W n /S1 sh');
    expect(ink(clipped)).toStrictEqual(shadedCover(rampAt, [1, 2], [1, 2]));
  });

  it('fills with a function-based shading over its Domain rectangle', () => {
    // The pixel centres (1.5, 1.5) and (2.5, 1.5) are samples of the Function: 0.3, 0.6 and 0.3, and 0.5, 0.6 and 0.3.
    const page = shaded(FUNCTION_BASED, '1 1 2 1 re W n /S1 sh');
    expect([ink(page), page.warnings]).toStrictEqual([[...cover([77, 153, 77], [1], [1]), ...cover([128, 153, 77], [2], [1])], []]);
  });

  it.each([4, 5, 6, 7] as const)('draws nothing of a Type %i mesh shading with no data, whatever its Background', type => {
    // ISO 32000-1:2008, 8.7.4.5.1, Table 78: Background applies only to a shading pattern, so sh ignores it.
    const page = shaded([mesh(type, '/Background[0.6 0.2 0.4]')], '1 1 2 1 re W n /S1 sh');
    expect([ink(page), page.warnings]).toStrictEqual([[], []]);
  });
});

describe('shading patterns', () => {
  it('fills the shape with an axial shading along its axis', () => {
    const page = shaded([axial(), shadingPattern(104)], fillWith('P1'));
    expect([ink(page), page.warnings]).toStrictEqual([shadedCover(rampAt, [1, 2], [1]), []]);
  });

  it('fills the shape of a mesh shading with no data in its Background', () => {
    // Background [0.6 0.2 0.4] is 153, 51 and 102; 0.2 × 255 is 51.
    const page = shaded([mesh(4, '/Background[0.6 0.2 0.4]'), shadingPattern(104)], fillWith('P1'));
    expect([ink(page), page.warnings]).toStrictEqual([cover([153, 51, 102], [1, 2], [1]), []]);
  });

  it('draws nothing of a mesh shading with no data and no Background', () => {
    const page = shaded([mesh(4), shadingPattern(104)], fillWith('P1'));
    expect([ink(page), page.warnings]).toStrictEqual([[], []]);
  });

  it('ignores a Background that has another number of components', () => {
    const page = shaded([mesh(6, '/Background[0.6 0.2]'), shadingPattern(104)], fillWith('P1'));
    expect(ink(page)).toStrictEqual([]);
  });

  it('fills with a function-based shading over its Domain rectangle', () => {
    const page = shaded([...FUNCTION_BASED, shadingPattern(104)], fillWith('P1'));
    expect(ink(page)).toStrictEqual([...cover([77, 153, 77], [1], [1]), ...cover([128, 153, 77], [2], [1])]);
  });

  it('warns once for each pattern object drawn flat however many paints draw it so', () => {
    // A path filled and stroked as one object draws a shading pattern in its flat colour, the Function at the middle of the Domain.
    const objects = [axial(), shadingPattern(104), shadingPattern(105)];
    const same = shaded(objects, `/Pattern cs /P1 scn 1 1 2 1 re B 0 0 1 1 re B /P1 scn 3 2 1 1 re B`);
    expect(warned(same, FLAT)).toStrictEqual([SHADING_WARNING]);
    const two = shaded(objects, `/Pattern cs /P1 scn 1 1 2 1 re B /P2 scn 3 2 1 1 re B /P1 scn 0 0 1 1 re B`);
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

const RED: Rgb = [255, 0, 0];

describe('tiling patterns', () => {
  // Each cell paints the first of every 2 columns and of every 2 rows from the page's origin: columns 0 and 2 of device row 2.
  it('fills the shape of a coloured pattern with its cell', () => {
    const page = tiled('/Pattern cs /P1 scn 0 0 4 1 re f');
    expect([ink(page), page.warnings]).toStrictEqual([cover(RED, [0, 2], [2]), []]);
  });

  it('fills the shape of an uncoloured pattern with its cell in the colour scn gave in its base space', () => {
    // ISO 32000-1:2008, 8.7.3.3: the components before the pattern name are the colour in the base space.
    const page = tiled('/U cs 0.2 0.4 0.6 /P2 scn 0 0 4 1 re f');
    expect([ink(page), page.warnings]).toStrictEqual([cover(MIDDLE, [0, 2], [2]), []]);
  });

  it('fills the shape of an uncoloured pattern in the colour of each paint', () => {
    const page = tiled('/U cs 0.2 0.4 0.6 /P2 scn 0 0 1 1 re f 0.6 0.4 0.2 /P2 scn 2 0 1 1 re f');
    expect([ink(page), page.warnings]).toStrictEqual([[...cover(MIDDLE, [0], [2]), ...cover([153, 102, 51], [2], [2])], []]);
  });

  it('draws a pattern a path is filled with and stroked with as one object in its flat colour, warning once for each pattern object however many paints use it', () => {
    // A stroke of width 0 covers the pixels its path runs through at full ink, the fill the rest of each square.
    const page = tiled('0 0 0 RG 0 w /Pattern cs /P1 scn 0 1 1 1 re B 1 1 1 1 re B /U cs 0.2 0.4 0.6 /P2 scn 2 1 1 1 re B 3 1 1 1 re B');
    expect(warned(page, FLAT)).toStrictEqual([PATTERN_WARNING, PATTERN_WARNING]);
  });
});

// The warning of a shading or pattern drawn flat, `object` naming it as the detail does.
const flat = (kind: 'shading-approximated' | 'pattern-approximated', object: string): RenderWarning => ({
  kind,
  detail: `${object} is drawn in one flat colour where a path is filled and stroked with it as one object`,
});
const shadingForm = (number: number, content: string, resources: string): TestObject => ({
  number,
  body: streamBody(`/Type/XObject/Subtype/Form/BBox[0 0 4 3]/Resources<<${resources}>>`, content),
});

describe('what the warnings of shadings and patterns name', () => {
  it('names two shading patterns of one shading by their names and references', () => {
    const page = shaded([axial(), shadingPattern(104), shadingPattern(105)], '/Pattern cs /P1 scn 1 1 2 1 re B /P2 scn 0 0 1 1 re B');
    expect(page.warnings).toStrictEqual([
      flat('shading-approximated', 'the shading pattern /P1 (104 0 R)'),
      flat('shading-approximated', 'the shading pattern /P2 (105 0 R)'),
    ]);
  });

  it('warns once for the shading patterns with no object number of a content stream, naming the first and the stream', () => {
    const page = render({
      pages: [
        {
          content: '/Pattern cs /Q1 scn 1 1 2 1 re B /Q2 scn 0 0 1 1 re B',
          resources: '/Pattern<</Q1<</PatternType 2/Shading 100 0 R>>/Q2<</PatternType 2/Shading 100 0 R>>>>',
          entries: SMALL,
        },
      ],
      objects: [axial()],
    });
    expect(page.warnings).toStrictEqual([flat('shading-approximated', "the shading pattern /Q1, which has no object number, in the page's content")]);
  });

  it('warns once for the shading patterns with no object number of each content stream, so that the page and a form give two warnings', () => {
    const pattern = '<</PatternType 2/Shading 100 0 R>>';
    const page = render({
      pages: [
        {
          content: '/Pattern cs /Q1 scn 0 0 1 1 re B /Fm1 Do',
          resources: `/Pattern<</Q1 ${pattern}>>/XObject<</Fm1 101 0 R>>`,
          entries: SMALL,
        },
      ],
      objects: [axial(), shadingForm(101, '/Pattern cs /Q2 scn 2 0 1 1 re B', `/Pattern<</Q2 ${pattern}>>`)],
    });
    expect(page.warnings).toStrictEqual([
      flat('shading-approximated', "the shading pattern /Q1, which has no object number, in the page's content"),
      flat('shading-approximated', 'the shading pattern /Q2, which has no object number, in form /Fm1 (101 0 R)'),
    ]);
  });

  it('names two tiling patterns by their names and references', () => {
    const page = tiled('/Pattern cs /P1 scn 0 1 1 1 re B /U cs 0.2 0.4 0.6 /P2 scn 2 1 1 1 re B');
    expect(page.warnings).toStrictEqual([
      flat('pattern-approximated', 'the tiling pattern /P1 (100 0 R)'),
      flat('pattern-approximated', 'the tiling pattern /P2 (101 0 R)'),
    ]);
  });
});

// A Separation space with no alternate space or tint transform, which cannot be read.
const BROKEN_SEPARATION = '[/Separation/A/DeviceGray]';
const BROKEN = 'a Separation space has no usable alternate space or tint transform';
const unreadable = (space: string): RenderWarning => ({ kind: 'colour-space-unreadable', detail: `colour space ${space}: ${BROKEN}` });

// The warning of a space refused for what it counts, named as `space`.
const refused = (space: string): RenderWarning => ({
  kind: 'colour-space-unreadable',
  detail: `colour space ${space}: the colour space counts more than 16777216 bytes`,
  reason: 'color-space-bytes',
});
// A form that fills with the space it lists as `name`, object 100.
const form = (number: number, name: string): TestObject => shadingForm(number, `/${name} cs 0 sc 0 0 1 1 re f`, `/ColorSpace<</${name} 100 0 R>>`);

describe('what colour warnings name', () => {
  it('names each space refused for what it counts by its resource name and reference, so that two give two warnings and a space used again none', () => {
    // A and B each read the function dictionary 102, which holds a string of 16 MiB and so counts more than the 16 MiB a space may: each is refused, and A painted again is not read again.
    const page = render({
      pages: [
        {
          content: '/A cs 0 sc 0 0 1 1 re f /B cs 0 sc 1 0 1 1 re f /A cs 0 sc 2 0 1 1 re f',
          resources: '/ColorSpace<</A 100 0 R/B 101 0 R>>',
          entries: SMALL,
        },
      ],
      objects: [
        { number: 100, body: '[/Separation/A/DeviceGray 102 0 R]' },
        { number: 101, body: '[/Separation/B/DeviceGray 102 0 R]' },
        { number: 102, body: `<</FunctionType 2/Domain[0 1]/C0[0]/C1[0]/N 1/Pad(${'x'.repeat(16 * 1024 * 1024)})>>` },
      ],
    });
    expect([ink(page), page.warnings]).toStrictEqual([[], [refused('/A (100 0 R)'), refused('/B (101 0 R)')]]);
  });

  it('names an indirect space by the name each content stream lists it under, once for each name', () => {
    // Object 100 is /A on the page and in form 103, and /B in form 104: the form listing it as /A resolves it again and raises the page's warning again, which is kept once.
    const page = render({
      pages: [
        { content: '/A cs 0 sc 0 0 1 1 re f /Fm1 Do /Fm2 Do', resources: '/ColorSpace<</A 100 0 R>>/XObject<</Fm1 103 0 R/Fm2 104 0 R>>', entries: SMALL },
      ],
      objects: [{ number: 100, body: BROKEN_SEPARATION }, form(103, 'A'), form(104, 'B')],
    });
    expect(page.warnings).toStrictEqual([unreadable('/A (100 0 R)'), unreadable('/B (100 0 R)')]);
  });

  it('names a space with no object number by its resource name and the content stream that lists it, so that two streams give two warnings', () => {
    const page = render({
      pages: [{ content: '/A cs 0 sc 0 0 1 1 re f /Fm1 Do', resources: `/ColorSpace<</A${BROKEN_SEPARATION}>>/XObject<</Fm1 100 0 R>>`, entries: SMALL }],
      objects: [shadingForm(100, '/A cs 0 sc 0 0 1 1 re f', `/ColorSpace<</A${BROKEN_SEPARATION}>>`)],
    });
    expect(page.warnings).toStrictEqual([
      unreadable("/A, which has no object number, in the page's content"),
      unreadable('/A, which has no object number, in form /Fm1 (100 0 R)'),
    ]);
  });

  it('names a Default space that replaces a device space by its key and reference', () => {
    // DefaultGray cannot be read, so 0.5 g paints DeviceGray's grey; both warnings name the Default space rather than DeviceGray.
    const page = render({
      pages: [{ content: '0.5 g 0 0 1 1 re f', resources: '/ColorSpace<</DefaultGray 100 0 R>>', entries: SMALL }],
      objects: [{ number: 100, body: BROKEN_SEPARATION }],
    });
    expect(page.warnings).toStrictEqual([
      unreadable('/DefaultGray (100 0 R)'),
      { kind: 'default-space-unusable', detail: 'colour space /DefaultGray (100 0 R): the Default space for DeviceGray is not a colour space of 1 components' },
    ]);
  });

  it('names a space written directly in a shading by its family, the shading then drawing nothing', () => {
    const page = render({
      pages: [{ content: '/S1 sh', resources: '/Shading<</S1 100 0 R>>', entries: SMALL }],
      objects: [{ number: 100, body: `<</ShadingType 2/ColorSpace${BROKEN_SEPARATION}/Coords[0 0 4 0]/Function<</FunctionType 2/Domain[0 1]/N 1>>>>` }],
    });
    expect(page.warnings).toStrictEqual([unreadable('Separation')]);
  });

  it('names a space whose tint transform fails as its colours are converted, after it was resolved', () => {
    // The calculator function pops two values from a stack holding one.
    const page = render({
      pages: [{ content: '/S cs 0.3 sc 0 0 1 1 re f', resources: '/ColorSpace<</S[/Separation/Spot/DeviceRGB 100 0 R]>>', entries: SMALL }],
      objects: [{ number: 100, body: streamBody('/FunctionType 4/Domain[0 1]/Range[0 1 0 1 0 1]', '{pop pop 0 0 0}') }],
    });
    expect(
      page.warnings.map(({ kind, detail }) => [kind, detail.startsWith("colour space /S, which has no object number, in the page's content: ")]),
    ).toStrictEqual([['tint-transform-failed', true]]);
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

  // The Function of each is evaluated at its samples across the Domain [0 1], so a stack past 100 values is met at the evaluation, not the build.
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

  // Each function object counts 3,072 bytes once built, so the build passes the 4 MiB it may count long before it builds 65,536 of them.
  it('skips a shading of 65,536 function objects with shading-function-bytes, before the limit on function objects is met', () => {
    const page = around(tree(255), 1);
    expect([ink(page), reasons(page)]).toStrictEqual([RED_SQUARE, [{ kind: 'paint-not-drawn', reason: 'shading-function-bytes' }]]);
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
      [{ kind: 'paint-not-drawn', reason: 'function-cycle' }],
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

  it('skips an array of 65,536 function objects in all with shading-function-bytes, before the limit on function objects is met', () => {
    const page = around(combined(254), 1);
    expect([ink(page), reasons(page)]).toStrictEqual([RED_SQUARE, [{ kind: 'paint-not-drawn', reason: 'shading-function-bytes' }]]);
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
  it('is built and costed once for each shading, and each paint after the first charges one evaluation', () => {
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

  // Each shading's function is one exponential function of 6 values, whose reading charges one byte and one for each value, once for each time it is built, and a build evaluates it at the 257 samples, 288 each, and converts them, 32 each, where a paint of a kept shading charges one evaluation: 1 + 6 + 256 × 288 + 257 × 32 = 81,959 bytes more.
  it.each([
    [64, 0],
    [65, 81_959],
  ])('keeps the samples of the last 64 shadings: %i shadings painted, then the first again, charge %i bytes more than the last again', (count, extra) => {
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

const GRAY = { space: pdfName('DeviceGray'), resourceName: undefined, components: [], pattern: undefined } as const satisfies ColorSpaceUse;

// An axial shading, object `number`, whose Function entry is `functionEntry`.
const axialShading = (number: number, functionEntry: string): TestObject => ({
  number,
  body: `<</ShadingType 2/ColorSpace/DeviceGray/Coords[0 0 1 0]/Function ${functionEntry}>>`,
});

// How many objects a second paint of a shading pattern whose arrays each end in `extra` references looks up.
const lookupsOf = (shading: (tail: string) => string, extra: number): number =>
  inOperation(() => {
    const tail = '101 0 R '.repeat(extra);
    const internals = internalsOf(
      loadDocument(
        textPdfBytes({
          pages: [{ content: '' }],
          objects: [
            { number: 100, body: shading(tail) },
            { number: 101, body: '1' },
            { number: 102, body: streamBody('/FunctionType 4/Domain[0 1 0 1]/Range[0 1]', '{ mul }') },
          ],
        }),
      ),
    );
    if (internals === undefined) {
      throw new Error('the document has no internals');
    }
    const paints = new PaintColours(new RenderColours(internals), internals, () => undefined);
    const pattern = { toPage: IDENTITY, named: () => ({ subject: '', object: '' }) };
    paints.shadingPaint(pdfReference(100, 0), GRAY, undefined, pattern);
    using lookups = vi.spyOn(internals.objects, 'deref');
    paints.shadingPaint(pdfReference(100, 0), GRAY, undefined, pattern);
    return lookups.mock.calls.length;
  });

// Shadings whose arrays end in `tail`.
const longGrid = (tail: string): string =>
  `<</ShadingType 1/ColorSpace/DeviceGray/Domain[0 1 0 1 ${tail}]/Matrix[1 0 0 1 0 0 ${tail}]/BBox[0 0 1 1 ${tail}]/Background[0 ${tail}]/Function 102 0 R>>`;
const longAxial = (tail: string): string =>
  `<</ShadingType 2/ColorSpace/DeviceGray/Coords[0 0 1 0]/Domain[0 1 ${tail}]/Function<</FunctionType 2/Domain[0 1]/N 1>>>>`;
const longMesh = (tail: string): string =>
  streamBody(`/ShadingType 4/ColorSpace/DeviceGray/BitsPerCoordinate 8/BitsPerComponent 8/BitsPerFlag 8/Decode[0 1 0 1 0 1 ${tail}]`, '');

describe('the samples of a shading kept for the call', () => {
  it('keeps the samples of a shading under its reference, so that the shading parsed again builds and evaluates nothing', () => {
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
      paints.shadingPaint(first, GRAY, undefined, undefined, reference);
      const before = currentMeter().used;
      paints.shadingPaint(again, GRAY, undefined, undefined, reference);
      return [first === again, currentMeter().used - before];
    });
    expect(charged).toStrictEqual([false, 288]);
  });

  it('converts the samples of a shading once for each space it is painted in, charging 32 bytes for each, and gives a paint in the same space again the same colours', () => {
    // A function-based shading, 1,089 samples, of a calculator function. DefaultGray replaces the DeviceGray of the resources that hold it by a grey of gamma 3.
    const objects: ReadonlyArray<TestObject> = [
      { number: 100, body: '<</ShadingType 1/ColorSpace/DeviceGray/Function 101 0 R>>' },
      { number: 101, body: streamBody('/FunctionType 4/Domain[0 1 0 1]/Range[0 1]', '{ mul }') },
      { number: 102, body: '<</ColorSpace<</DefaultGray[/CalGray<</WhitePoint[0.9505 1 1.089]/Gamma 3>>]>>>>' },
    ];
    const paints = inOperation(() => {
      const internals = internalsOf(loadDocument(textPdfBytes({ pages: [{ content: '' }], objects })));
      if (internals === undefined) {
        throw new Error('the document has no internals');
      }
      const resources = dictionaryOf(internals.objects.deref(pdfReference(102, 0)));
      const colours = new PaintColours(new RenderColours(internals), internals, () => undefined);
      return [undefined, undefined, resources, resources, undefined].map(used => {
        const before = currentMeter().used;
        const paint = colours.shadingPaint(pdfReference(100, 0), GRAY, used, undefined);
        const grid = paint !== undefined && paint !== 'omitted' && paint.plan.kind === 'function' ? paint.plan.grid : undefined;
        return { grid, charged: currentMeter().used - before };
      });
    });
    const [first, second, third, fourth, fifth] = paints;
    // The first paint also reads the function; each later one charges one evaluation, and those whose space differs from the last one's the conversion.
    const evaluation = second?.charged ?? 0;
    expect(paints.slice(1).map(({ charged }) => charged - evaluation)).toStrictEqual([0, 1089 * 32, 0, 1089 * 32]);
    expect([second?.grid === first?.grid, fourth?.grid === third?.grid]).toStrictEqual([true, true]);
    // The sample at the middle of both inputs is 0.25: 64 of 255 as DeviceGray, and darker through the gamma.
    const middle = 544 * 3;
    expect([first?.grid?.[middle], fifth?.grid?.[middle], (third?.grid?.[middle] ?? 255) < 64]).toStrictEqual([64, 64, true]);
  });

  it('reads no more of the arrays of a shading than their entries take, however long they are', () => {
    for (const shading of [longGrid, longAxial, longMesh]) {
      expect(lookupsOf(shading, 1000)).toBe(lookupsOf(shading, 1));
    }
  });

  it('keeps the samples of 64 shadings, dropping the oldest and what it counts to keep a 65th', () => {
    // Each entry holds 257 outputs of one exponential function, one for each sample, its cost and the sRGB of each sample, counted at 768 + 8 × 258 + 3 × 257 = 3,603 bytes, under a reference, which adds nothing.
    const numbers = Array.from({ length: 65 }, (_, index) => 100 + 2 * index);
    const objects = numbers.flatMap(number => [
      axialShading(number, `${String(number + 1)} 0 R`),
      { number: number + 1, body: '<</FunctionType 2/Domain[0 1]/C0[0]/C1[1]/N 1>>' },
    ]);
    const kept = inOperation(() => {
      const internals = internalsOf(loadDocument(textPdfBytes({ pages: [{ content: '' }], objects })));
      if (internals === undefined) {
        throw new Error('the document has no internals');
      }
      const paints = new PaintColours(new RenderColours(internals), internals, () => undefined);
      return numbers.map(number => {
        paints.shadingPaint(pdfReference(number, 0), GRAY, undefined, undefined);
        return paints.keptBytes;
      });
    });
    expect([kept[63], kept[64]]).toStrictEqual([64 * 3603, 64 * 3603]);
  });

  it('drops a kept shading to make room for one whose entry would take the kept colours past 4 MiB', () => {
    // Two shadings that are not indirect objects, each kept under its parsed dictionary, which holds an array of 16,000 numbers no reader uses: each entry counts more than half of 4 MiB, so the second drops the first.
    const body = `<</ShadingType 2/ColorSpace/DeviceGray/Coords[0 0 4 0]/Extra[${'0 '.repeat(16_000)}]/Function<</FunctionType 2/Domain[0 1]/C0[0]/C1[1]/N 1>>>>`;
    const outcome = inOperation(() => {
      const internals = internalsOf(
        loadDocument(
          textPdfBytes({
            pages: [{ content: '' }],
            objects: [
              { number: 100, body },
              { number: 110, body },
            ],
          }),
        ),
      );
      if (internals === undefined) {
        throw new Error('the document has no internals');
      }
      const paints = new PaintColours(new RenderColours(internals), internals, () => undefined);
      const shading = (number: number) => {
        const object = internals.objects.deref(pdfReference(number, 0));
        if (object === undefined) {
          throw new Error('the shading cannot be read');
        }
        return object;
      };
      const first = shading(100);
      const entry = 3603 + countedObject(first).bytes;
      paints.shadingPaint(first, GRAY, undefined, undefined, undefined);
      const afterFirst = paints.keptBytes;
      paints.shadingPaint(shading(110), GRAY, undefined, undefined, undefined);
      return { half: 2 * entry > 4_194_304, kept: [afterFirst, paints.keptBytes], entry };
    });
    expect(outcome).toStrictEqual({ half: true, kept: [outcome.entry, outcome.entry], entry: outcome.entry });
  });
});
