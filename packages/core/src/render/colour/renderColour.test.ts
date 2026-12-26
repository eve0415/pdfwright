import type { DocumentInternals } from '../../document/documentInternals.ts';
import type { LoadedDocument } from '../../document/loadDocument.ts';
import type { IccProfile } from '../../icc/iccProfile.ts';
import type { PdfDictionaryEntries } from '../../object/pdfDictionaryEntries.ts';
import type { PdfObject } from '../../object/pdfObject.ts';
import type { TestObject } from '../../testing/pdfBuilder.ts';
import type { TextPdf } from '../../testing/textPdf.ts';
import type { RenderedPage } from '../renderPage.ts';
import type { ColourMode, RenderColourWarning, RenderColoursOptions, RenderSpace } from './renderColour.ts';

import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';

import publishedCmykBytes from '../../../../../tests/fixtures/icc/CGATS001Compat-v2-micro.icc?icc-bytes';
import displayP3Bytes from '../../../../../tests/fixtures/icc/DisplayP3-v4.icc?icc-bytes';
import fograBytes from '../../../../../tests/fixtures/icc/fogra28l.icc?icc-bytes';
import rec2020Bytes from '../../../../../tests/fixtures/icc/Rec2020-v4.icc?icc-bytes';
import syntheticBytes from '../../../../../tests/fixtures/icc/synthetic-cmyk.icc?icc-bytes';
import { createColorTransform } from '../../color/createColorTransform.ts';
import { srgbColorSource } from '../../color/srgbSource.ts';
import { interpretPage } from '../../content/interpreter.ts';
import { internalsOf } from '../../document/documentInternals.ts';
import { loadDocument } from '../../document/loadDocument.ts';
import { InvalidArgumentError } from '../../error/invalidArgumentError.ts';
import { InvalidProfileError } from '../../error/invalidProfileError.ts';
import { ParseError } from '../../error/parseError.ts';
import { ResourceLimitError } from '../../error/resourceLimitError.ts';
import { deflateZlib } from '../../flate/deflate.ts';
import { parseIccProfile } from '../../icc/iccProfile.ts';
import { pdfArray, pdfInteger, pdfName, pdfReference, pdfString } from '../../object/pdfObject.ts';
import { currentMeter } from '../../operation/operation.ts';
import { writeGtsPdfxOutputIntent } from '../../pdfx/writeOutputIntent.ts';
import { gammaCurveTag, iccProfileBytes, matrixLutTag, rawIccProfileBytes, sampledCurveTag, xyzTag } from '../../testing/iccProfileBytes.ts';
import { inOperation } from '../../testing/inOperation.ts';
import { buildPdf, latin1Bytes, latin1Text, streamBody } from '../../testing/pdfBuilder.ts';
import { textPdfBytes } from '../../testing/textPdf.ts';
import { loadMisplaced } from '../../testing/unreadableContent.ts';
import { renderPage } from '../renderPage.ts';

import { defaultCmykProfile } from './defaultCmykProfile.ts';
import { OmittedColorants } from './omittedColorants.ts';
import { chargedFunction, RenderColours, rowCacheSlots } from './renderColour.ts';

// LittleCMS 2.16 values below come from `transicc -i <profile> -o tests/fixtures/icc/sRGB2014.icc -t 1 -b -n` (relative colorimetric with black point compensation), CMYK entered in percent and RGB and gray from 0 to 255, each rounded to the nearest level.
// CMYK 30 60 10 5 through each candidate profile, and the formula of ISO 32000-1:2008, 10.3.5 (R = 1 − min(1, C + K) and so on), differ by more than two levels in some channel between any two of them.
const C1 = '0.3 0.6 0.1 0.05';
// transicc -i tests/fixtures/icc/CGATS001Compat-v2-micro.icc: 171.2257 115.5564 158.8327.
const C1_BUILT_IN = [171, 116, 159];
// transicc -i tests/fixtures/icc/fogra28l.icc: 175.9066 112.2724 156.4786.
const C1_FOGRA = [176, 112, 156];
// transicc -i tests/fixtures/icc/synthetic-cmyk.icc: 167.1167 99.4125 133.0584.
const C1_SYNTHETIC = [167, 99, 133];
// transicc -i tests/fixtures/icc/DisplayP3-v4.icc, RGB 76.5 153 25.5: 36.4280 155.2412 0.0000.
const P3_COLOUR = [36, 155, 0];
// transicc -i tests/fixtures/icc/Rec2020-v4.icc, RGB 76.5 153 25.5: 0.0000 169.8755 0.0000.
const REC2020_COLOUR = [0, 170, 0];
// CMYK 0 30 0 0 through the built-in profile, transicc: 248.6031 193.4747 217.1712; at 0 70 0 0, a tint read backwards, it is far darker.
const MAGENTA_30_BUILT_IN = [249, 193, 217];

// CalRGB under a D65 white with gammas 1.8, 2.2 and 2.4 and the matrix of the sRGB primaries, whose columns sum to the white.
const CAL_RGB = '[/CalRGB<</WhitePoint[0.9505 1 1.089]/Gamma[1.8 2.2 2.4]/Matrix[0.4124 0.2126 0.0193 0.3576 0.7152 0.1192 0.1805 0.0722 0.9505]>>]';
// An abstract profile of Lab data whose A2B0 maps each Lab colour to itself.
const labDataProfile = iccProfileBytes({
  profileClass: 'spac',
  colorSpace: 'Lab ',
  pcs: 'Lab ',
  tags: [['A2B0', matrixLutTag('mAB ', [1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0])]],
});
const hex = (bytes: Uint8Array): string => [...bytes].map(byte => byte.toString(16).padStart(2, '0')).join('');
const iccStream = (number: number, components: number, bytes: Uint8Array, entries = ''): TestObject => ({
  number,
  body: streamBody(`/N ${String(components)}${entries}/Filter/ASCIIHexDecode`, `${hex(bytes)}>`),
});
// What an ICCBased space counts for reading its array, [/ICCBased n 0 R], the array and its 2 values with 8 bytes of name, and its profile stream's dictionary of N, Filter and Length as `iccStream` writes it: 352 bytes for the dictionary, 64 and a byte of name for each key and 160 and a byte of name for each value.
const ICC_SPACE = 160 + 160 + 8 + 160;
const ICC_STREAM = 352 + 3 * 64 + (1 + 6 + 6) + 3 * 160 + 14;
const outputIntents = (...intents: ReadonlyArray<readonly [subtype: string, profile: number]>): string =>
  `/OutputIntents[${intents.map(([subtype, profile]) => `<</Type/OutputIntent/S/${subtype}/OutputConditionIdentifier(Test)/DestOutputProfile ${String(profile)} 0 R>>`).join(' ')}]`;

interface Painted {
  readonly space: RenderSpace;
  readonly components: ReadonlyArray<number>;
}

// The fill space and colour of each fill a page paints, resolved as a renderer resolves them, with the warnings resolving gave.
const paintsOf = (
  input: TextPdf,
  options?: RenderColoursOptions,
): { readonly paints: Array<Painted>; readonly warnings: ReadonlyArray<RenderColourWarning>; readonly colours: RenderColours } =>
  inOperation(() => {
    const document = loadDocument(textPdfBytes(input));
    const internals = internalsOf(document);
    if (internals === undefined) {
      throw new Error('the document has no internals');
    }
    const colours = new RenderColours(internals, options);
    const paints: Array<Painted> = [];
    interpretPage(internals, 0, {
      paint: event => {
        const [use] = event.colorSpaces;
        // The page's own paints, not those of a tiling pattern's cell.
        if (use !== undefined && event.context.sources.length === 1) {
          paints.push({ space: colours.resolve(use.space, event.resources), components: use.components });
        }
        return undefined;
      },
    });
    return { paints, warnings: colours.warnings, colours };
  });

const rgb = (value: number): Array<number> => [(value >> 16) & 0xff, (value >> 8) & 0xff, value & 0xff];
// A paint's colour, converted inside an operation, as a renderer converts it, since tint transforms charge it.
const shown = ({ space, components }: Painted): Array<number> | string =>
  space.kind === 'colour' ? inOperation(() => rgb(space.toSrgb(components))) : space.kind;

// Each fill of `content` against the page resources and objects, as sRGB levels or the kind of space that paints no colour.
const fills = (
  content: string,
  resources = '',
  objects: ReadonlyArray<TestObject> = [],
  catalog = '',
  options?: RenderColoursOptions,
): Array<Array<number> | string> => paintsOf({ pages: [{ content, resources }], objects, catalog }, options).paints.map(shown);

// Pattern spaces nested `depth` deep through indirect objects, ending in DeviceRGB.
const nested = (depth: number): Array<TestObject> =>
  Array.from({ length: depth }, (_, level) => ({
    number: 100 + level,
    body: level === depth - 1 ? '[/Pattern/DeviceRGB]' : `[/Pattern ${String(101 + level)} 0 R]`,
  }));

// The space of the one fill of a page whose colour space is P, nested `depth` deep.
const nestedSpace = (depth: number): RenderSpace | undefined =>
  paintsOf({ pages: [{ content: '/P cs 0 0 1 1 re f', resources: '/ColorSpace<</P 100 0 R>>' }], objects: nested(depth) }).paints[0]?.space;

const converter = (
  content: string,
  resources = '',
  objects: ReadonlyArray<TestObject> = [],
  options?: RenderColoursOptions,
): Extract<RenderSpace, { kind: 'colour' }> => {
  const space = paintsOf({ pages: [{ content, resources }], objects }, options).paints[0]?.space;
  if (space?.kind !== 'colour') {
    throw new Error('the space converts no colours');
  }
  return space;
};
const row = (
  space: Extract<RenderSpace, { kind: 'colour' }>,
  decode: ReadonlyArray<number> | undefined,
  bits: number,
  samples: ReadonlyArray<number>,
): Array<Array<number>> => {
  const pixels = samples.length / space.components;
  // Alpha bytes start at 7 and must stay so.
  const output = new Uint8Array(pixels * 4).fill(7);
  inOperation(() => {
    space.rows(decode, bits)(Uint8Array.from(samples), output, pixels);
  });
  return Array.from({ length: pixels }, (_, pixel) => [...output.subarray(pixel * 4, pixel * 4 + 4)]);
};

// The slot of a row converter's cache that a key of up to four sample bytes falls in.
const slot = (key: number): number => Math.imul(key, 0x9e_37_79_b1) >>> 16;

// The processed bytes converting each tint in `space` charges, in one operation.
const charges = (space: Extract<RenderSpace, { kind: 'colour' }>, tints: ReadonlyArray<number>): Array<number> =>
  inOperation(() =>
    tints.map(tint => {
      const before = currentMeter().used;
      space.toSrgb([tint]);
      return currentMeter().used - before;
    }),
  );

// `count` copies of `value`, spaced.
const numbers = (count: number, value: number): string => Array.from({ length: count }, () => String(value)).join(' ');
// What converting each colour in `space` charges the operation, in turn: a colour the space has kept converted charges nothing.
const chargesOf = (space: Extract<RenderSpace, { kind: 'colour' }>, colours: ReadonlyArray<ReadonlyArray<number>>): Array<number> =>
  inOperation(() =>
    colours.map(colour => {
      const before = currentMeter().used;
      space.toSrgb(colour);
      return currentMeter().used - before;
    }),
  );
// A DeviceN space of `count` colorants over DeviceGray, painted once, whose tint transform keeps the first tint, or for more colorants than a calculator's stack holds, is an exponential function of one input that fails for more.
const deviceN = (count: number, options?: RenderColoursOptions): Extract<RenderSpace, { kind: 'colour' }> =>
  converter(
    '/D cs 0 0 1 1 re f',
    `/ColorSpace<</D[/DeviceN[${Array.from({ length: count }, (_, index) => `/C${String(index)}`).join('')}]/DeviceGray 100 0 R]>>`,
    [
      {
        number: 100,
        body:
          count < 100
            ? streamBody(`/FunctionType 4/Domain[${numbers(2 * count, 1)}]/Range[0 1]`, `{${'pop '.repeat(count - 1)}}`)
            : '<</FunctionType 2/Domain[0 1]/C0[0]/C1[1]/N 1>>',
      },
    ],
    options,
  );

// A Separation space over DeviceGray whose type 2 tint transform gives the tint itself.
const MAGENTA = '[/Separation/Magenta/DeviceGray<</FunctionType 2/Domain[0 1]/C0[0]/C1[1]/N 1>>]';

// What converting A's first colour again charges, after `inA` colours in A, 512 by default, and `inB` in B, two spaces of one resolver painting MAGENTA.
const firstColourCharge = (inB: number, inA = 512, options?: RenderColoursOptions): number => {
  const { paints } = paintsOf(
    {
      pages: [{ content: '/A cs 0 sc 0 0 1 1 re f /B cs 0 sc 0 0 1 1 re f', resources: `/ColorSpace<</A${MAGENTA}/B${MAGENTA}>>` }],
    },
    options,
  );
  const [a, b] = paints.map(paint => paint.space);
  if (a?.kind !== 'colour' || b?.kind !== 'colour') {
    throw new Error('the spaces convert no colours');
  }
  for (let index = 0; index < inA; index++) {
    chargesOf(a, [[index / 10_000]]);
  }
  for (let index = 0; index < inB; index++) {
    chargesOf(b, [[index / 10_000]]);
  }
  return chargesOf(a, [[0]])[0] ?? -1;
};

// Eight tints whose key is 64 characters: 10,000,000 + `index`, then seven of 1,000,000.
const spelledTints = (index: number): Array<number> => [10_000_000 + index, ...Array.from({ length: 7 }, () => 1_000_000)];
// `count` tints, 10,000,000 and then 1,000,000s, whose key is 8 + 8 × (`count` − 1) characters.
const longTints = (count: number): Array<number> => [10_000_000, ...Array.from({ length: count - 1 }, () => 1_000_000)];
// The first seven of spelledTints(7) and `last`.
const eighth = (last: number): Array<number> => [...spelledTints(7).slice(0, 7), last];

describe('colour spaces', () => {
  it('converts device colours with no characterisation as sRGB, its grey axis and the built-in CMYK profile', () => {
    // 0.2 × 255 is 51, 0.4 × 255 is 102 and 0.6 × 255 is 153.
    expect(fills(`0.2 g 0 0 1 1 re f 0.2 0.4 0.6 rg 0 0 1 1 re f ${C1} k 0 0 1 1 re f`)).toStrictEqual([[51, 51, 51], [51, 102, 153], C1_BUILT_IN]);
  });

  it('converts CalGray, CalRGB and Lab through their dictionaries', () => {
    // LittleCMS 2.16, cmsCreateGrayProfile and cmsCreateRGBProfile from the same white point, gammas and primaries (the matrix columns as xyY), into sRGB2014.icc relative colorimetric with black point compensation: gray 0.3 gives 75.1868 75.2062 75.1868; RGB 0.3 0.6 0.1 gives 94.9883 154.4202 12.8366.
    // Lab: XYZ under the D65 white by cmsLab2XYZ, as ISO 32000-1:2008, 8.6.5.4 decodes it, adapted to D50 by cmsAdaptToIlluminant (Bradford), then from cmsCreateXYZProfile into sRGB2014.icc: 50 30 -20 gives 153.4708 100.9066 153.3424, and 50 60 -60 gives 163.3385 76.8677 222.5875. Taking the values as D50 L*a*b* instead gives 156.0817 99.6109 153.7860 for the first (transicc -i *Lab).
    const resources = `/ColorSpace<</CG[/CalGray<</WhitePoint[0.9505 1 1.089]/Gamma 2.2>>]/CR${CAL_RGB}/L[/Lab<</WhitePoint[0.9505 1 1.089]>>]/L50[/Lab<</WhitePoint[0.9642 1 0.8249]>>]>>`;
    expect(
      fills(
        '/CG cs 0.3 sc 0 0 1 1 re f /CR cs 0.3 0.6 0.1 sc 0 0 1 1 re f /L cs 50 30 -20 sc 0 0 1 1 re f 50 60 -60 sc 0 0 1 1 re f /L50 cs 50 30 -20 sc 0 0 1 1 re f',
        resources,
      ),
    ).toStrictEqual([
      [75, 75, 75],
      [95, 154, 13],
      [153, 101, 153],
      [163, 77, 223],
      [156, 100, 154],
    ]);
  });

  it('converts ICCBased spaces of one, three and four components through their profiles', () => {
    const gray = iccProfileBytes({ profileClass: 'mntr', colorSpace: 'GRAY', pcs: 'XYZ ', tags: [['kTRC', gammaCurveTag(1.8)]] });
    const objects = [iccStream(100, 1, gray), iccStream(101, 3, displayP3Bytes), iccStream(102, 4, fograBytes)];
    // That gray profile written to a file, transicc gray 76.5: 95.0117 95.0311 95.0117.
    expect(
      fills(
        '/G1 cs 0.3 sc 0 0 1 1 re f /P3 cs 0.3 0.6 0.1 sc 0 0 1 1 re f /F cs 0.3 0.6 0.1 0.05 sc 0 0 1 1 re f',
        '/ColorSpace<</G1[/ICCBased 100 0 R]/P3[/ICCBased 101 0 R]/F[/ICCBased 102 0 R]>>',
        objects,
      ),
    ).toStrictEqual([[95, 95, 95], P3_COLOUR, C1_FOGRA]);
  });

  it('takes the components of an ICCBased space of Lab data, within their Range, in the Lab encoding of the profile', () => {
    // A Lab-to-Lab profile whose A2B0 is the identity, with the Range its Lab data takes: transicc -i on it gives 156.0817 99.6109 153.7860 for 50 30 -20 and 174.2802 70.6732 223.4397 for 50 60 -60, as D50 L*a*b* does. Read as device values from 0 to 1, L* 50 would be white.
    expect(
      fills('/L cs 50 30 -20 sc 0 0 1 1 re f 50 60 -60 sc 0 0 1 1 re f', '/ColorSpace<</L[/ICCBased 100 0 R]>>', [
        iccStream(100, 3, labDataProfile, '/Range[0 100 -128 127 -128 127]'),
      ]),
    ).toStrictEqual([
      [156, 100, 154],
      [174, 71, 223],
    ]);
  });

  it('clips each component of an ICCBased space to its Range at both ends', () => {
    // Display P3 under Range 0.2 to 0.8: 0.5 0.1 0.5 is 0.5 0.2 0.5 and 0.5 0.9 0.5 is 0.5 0.8 0.5, which transicc -i gives as 138.1401 44.2957 131.3307 and 99.5564 206.4552 118.6576; unclipped they would be 139 5 132 and 82 233 114.
    expect(
      fills('/P cs 0.5 0.1 0.5 sc 0 0 1 1 re f 0.5 0.9 0.5 sc 0 0 1 1 re f', '/ColorSpace<</P[/ICCBased 100 0 R]>>', [
        iccStream(100, 3, displayP3Bytes, '/Range[0.2 0.8 0.2 0.8 0.2 0.8]'),
      ]),
    ).toStrictEqual([
      [138, 44, 131],
      [100, 206, 119],
    ]);
  });

  it('takes the range of Lab values for an ICCBased space of Lab data with no Range', () => {
    // The same Lab-to-Lab profile with no Range draws as with Range 0 to 100 and -128 to 127, both for a colour and for Indexed entries 80 9e 6c over it; read on 0 to 1, 50 30 -20 would clip to 1 1 0, L* 1, and draw 6 3 4.
    const resources = '/ColorSpace<</L[/ICCBased 100 0 R]/I[/Indexed[/ICCBased 100 0 R]0<809e6c>]>>';
    expect(
      fills('/L cs 50 30 -20 sc 0 0 1 1 re f 50 60 -60 sc 0 0 1 1 re f /I cs 0 sc 0 0 1 1 re f', resources, [iccStream(100, 3, labDataProfile)]),
    ).toStrictEqual([
      [156, 100, 154],
      [174, 71, 223],
      [157, 100, 154],
    ]);
  });

  it('converts each Indexed entry in its base, rounding the index and holding it within 0 to hival', () => {
    // ISO 32000-1:2008, 8.6.6.3: entries ff0000, 00ff00 and 3366cc; 1.6 rounds to 2, -1 and 9 are held at 0 and 2.
    const resources = '/ColorSpace<</I[/Indexed/DeviceRGB 2<ff000000ff003366cc>]>>';
    const { paints } = paintsOf({ pages: [{ content: '/I cs 1 sc 0 0 1 1 re f', resources }] });
    const [painted] = paints;
    const space = painted?.space;
    expect(space?.kind === 'colour' ? [1, 1.6, 1.4, -1, 9].map(index => rgb(space.toSrgb([index]))) : space?.kind).toStrictEqual([
      [0, 255, 0],
      [51, 102, 204],
      [0, 255, 0],
      [255, 0, 0],
      [51, 102, 204],
    ]);
  });

  it('scales Indexed entries to the ranges of the base', () => {
    // A Lab base: bytes 80 80 80 are L* 50.19608 and a* and b* 0.39216 on the default ranges -100 to 100, which transicc -i *Lab gives as 120.3191 119.1829 118.7432.
    const lab = '/ColorSpace<</I[/Indexed[/Lab<</WhitePoint[0.9642 1 0.8249]>>]0<808080>]/J[/Indexed[/ICCBased 100 0 R]0<809e6c>]>>';
    // An ICCBased base of Lab data with Range 0 to 100 and -128 to 127: bytes 80 9e 6c are L* 50.19608, a* 30 and b* -20, which transicc -i on the Lab-to-Lab profile gives as 156.6109 100.1012 154.3074.
    expect(fills('/I cs 0 sc 0 0 1 1 re f /J cs 0 sc 0 0 1 1 re f', lab, [iccStream(100, 3, labDataProfile, '/Range[0 100 -128 127 -128 127]')])).toStrictEqual(
      [
        [120, 119, 119],
        [157, 100, 154],
      ],
    );
  });

  it('evaluates Separation and DeviceN tint transforms into their alternate spaces', () => {
    const resources =
      '/ColorSpace<</M[/Separation/Spot/DeviceCMYK<</FunctionType 2/Domain[0 1]/C0[0 0 0 0]/C1[0 1 0 0]/N 1>>]/N2[/DeviceN[/Cyan/Spot]/DeviceRGB 100 0 R]/NN[/DeviceN[/None/Spot]/DeviceRGB 100 0 R]>>';
    // The calculator function swaps the two tints into red and green: tints 0.25 and 0.6 give RGB 0.6 0.25 0, which is 153 and 63.75.
    const swap = { number: 100, body: streamBody('/FunctionType 4/Domain[0 1 0 1]/Range[0 1 0 1 0 1]', '{exch 0}') };
    expect(fills('/M cs 0.3 sc 0 0 1 1 re f /N2 cs 0.25 0.6 sc 0 0 1 1 re f /NN cs 0.25 0.6 sc 0 0 1 1 re f', resources, [swap])).toStrictEqual([
      MAGENTA_30_BUILT_IN,
      [153, 64, 0],
      [153, 64, 0],
    ]);
  });

  it('paints All as the grey of every colorant at the tint and None as nothing', () => {
    // ISO 32000-1:2008, 8.6.6.4: the alternate and tint transform of All and None are ignored; tint 0.2 of every colorant is grey 0.8, 204, where the tint transform would give magenta. 8.6.6.5: a DeviceN space of None components alone paints nothing, and so does an Indexed space over None.
    const magenta = '<</FunctionType 2/Domain[0 1]/C0[0 0 0 0]/C1[0 1 0 0]/N 1>>';
    const resources = `/ColorSpace<</A[/Separation/All/DeviceCMYK ${magenta}]/N[/Separation/None/DeviceCMYK ${magenta}]/NN[/DeviceN[/None/None]/DeviceCMYK ${magenta}]/IN[/Indexed[/Separation/None/DeviceCMYK ${magenta}]0<00>]>>`;
    expect(fills('/A cs 0.2 sc 0 0 1 1 re f /N cs 1 sc 0 0 1 1 re f /NN cs 1 1 sc 0 0 1 1 re f /IN cs 0 sc 0 0 1 1 re f', resources)).toStrictEqual([
      [204, 204, 204],
      'none',
      'none',
      'none',
    ]);
  });

  it('reports a Pattern space with the space of an uncoloured pattern', () => {
    const { paints } = paintsOf({
      pages: [
        {
          content: '/Pattern cs /P scn 0 0 1 1 re f /U cs 0.2 0.4 0.6 /P scn 0 0 1 1 re f',
          resources: '/ColorSpace<</U[/Pattern/DeviceRGB]>>/Pattern<</P 100 0 R>>',
        },
      ],
      objects: [{ number: 100, body: streamBody('/PatternType 1/PaintType 2/TilingType 1/BBox[0 0 1 1]/XStep 1/YStep 1/Resources<<>>', '0 0 1 1 re f') }],
    });
    const [coloured, uncoloured] = paints;
    expect(coloured?.space).toStrictEqual({ kind: 'pattern', underlying: undefined });
    const underlying = uncoloured?.space.kind === 'pattern' ? uncoloured.space.underlying : undefined;
    expect(typeof underlying === 'object' ? rgb(underlying.toSrgb([0.2, 0.4, 0.6])) : underlying).toStrictEqual([51, 102, 153]);
  });
});

describe('entries of a function that are null', () => {
  // Object 77 is not in the file and object 78 is null; C0 is 1 and C1 is 0, where a function without them would give the tint.
  it.each(['', '/Range null', '/Range 77 0 R', '/Range 78 0 R'])('paints through a tint transform with "%s" as through one without the entry', entry => {
    const { paints, warnings } = paintsOf({
      pages: [
        {
          content: '/A cs 1 sc 0 0 1 1 re f',
          resources: `/ColorSpace<</A[/Separation/Magenta/DeviceGray<</FunctionType 2/Domain[0 1]/C0[1]/C1[0]/N 1${entry}>>]>>`,
        },
      ],
      objects: [{ number: 78, body: 'null' }],
    });
    expect([paints.map(shown), warnings]).toStrictEqual([[[0, 0, 0]], []]);
  });

  it.each([77, 78])('gives a transfer function the default of an entry that names object %i', number => {
    const objects: ReadonlyArray<TestObject> = [
      { number: 78, body: 'null' },
      { number: 79, body: `<</FunctionType 2/Domain[0 1]/C0[1]/C1 ${String(number)} 0 R/N 1>>` },
    ];
    const output = inOperation(() => {
      const internals = internalsOf(loadDocument(textPdfBytes({ pages: [{ content: '' }], objects })));
      if (internals === undefined) {
        throw new Error('the document has no internals');
      }
      return chargedFunction(internals, pdfReference(79, 0), 4_194_304).fn([0.25]);
    });
    expect(output).toStrictEqual([1]);
  });
});

describe('precedence', () => {
  const fogra = iccStream(100, 4, fograBytes);
  const synthetic = iccStream(101, 4, syntheticBytes);

  it('converts DeviceCMYK through the output intent, whatever its subtype, before the built-in profile', () => {
    expect(fills(`${C1} k 0 0 1 1 re f`, '', [fogra], outputIntents(['GTS_PDFX', 100]))).toStrictEqual([C1_FOGRA]);
    expect(fills(`${C1} k 0 0 1 1 re f`, '', [fogra], outputIntents(['GTS_PDFA1', 100]))).toStrictEqual([C1_FOGRA]);
  });

  it('takes the first GTS_PDFX output intent, else the first with a profile', () => {
    expect(fills(`${C1} k 0 0 1 1 re f`, '', [fogra, synthetic], outputIntents(['GTS_PDFA1', 101], ['GTS_PDFX', 100]))).toStrictEqual([C1_FOGRA]);
    expect(fills(`${C1} k 0 0 1 1 re f`, '', [fogra, synthetic], outputIntents(['GTS_PDFA1', 101], ['ISO_PDFE1', 100]))).toStrictEqual([C1_SYNTHETIC]);
  });

  it('converts DeviceCMYK through DefaultCMYK before the output intent', () => {
    expect(fills(`${C1} k 0 0 1 1 re f`, '/ColorSpace<</DefaultCMYK[/ICCBased 101 0 R]>>', [fogra, synthetic], outputIntents(['GTS_PDFX', 100]))).toStrictEqual(
      [C1_SYNTHETIC],
    );
  });

  it('converts an ICCBased space through its own profile, not the output intent', () => {
    expect(fills(`/S cs ${C1} sc 0 0 1 1 re f`, '/ColorSpace<</S[/ICCBased 101 0 R]>>', [fogra, synthetic], outputIntents(['GTS_PDFX', 100]))).toStrictEqual([
      C1_SYNTHETIC,
    ]);
  });

  it('applies DefaultCMYK to the base of an Indexed space and the alternate of a Separation space', () => {
    // Entry 0 is CMYK 4d 99 1a 0d, 30.19608 60 10.19608 5.09804 percent, which transicc -i tests/fixtures/icc/synthetic-cmyk.icc gives as 166.5953 99.1984 132.5564.
    const resources =
      '/ColorSpace<</DefaultCMYK[/ICCBased 101 0 R]/I[/Indexed/DeviceCMYK 0<4d991a0d>]/M[/Separation/Spot/DeviceCMYK<</FunctionType 2/Domain[0 1]/C0[0 0 0 0]/C1[0.3 0.6 0.1 0.05]/N 1>>]>>';
    expect(fills('/I cs 0 sc 0 0 1 1 re f /M cs 1 sc 0 0 1 1 re f', resources, [synthetic])).toStrictEqual([[167, 99, 133], C1_SYNTHETIC]);
  });

  it('converts DeviceRGB through DefaultRGB, else an RGB output intent, and leaves DeviceCMYK to the built-in profile', () => {
    const p3 = iccStream(100, 3, displayP3Bytes);
    expect(fills(`0.3 0.6 0.1 rg 0 0 1 1 re f ${C1} k 0 0 1 1 re f`, '', [p3], outputIntents(['GTS_PDFX', 100]))).toStrictEqual([P3_COLOUR, C1_BUILT_IN]);
    // DefaultRGB as the CalRGB space above gives its colour, 95 154 13, not the P3 colour.
    expect(fills('0.3 0.6 0.1 rg 0 0 1 1 re f', `/ColorSpace<</DefaultRGB${CAL_RGB}>>`, [p3], outputIntents(['GTS_PDFX', 100]))).toStrictEqual([[95, 154, 13]]);
  });

  it('converts DeviceGray through DefaultGray, else a Gray output intent', () => {
    const gray = iccStream(100, 1, iccProfileBytes({ profileClass: 'mntr', colorSpace: 'GRAY', pcs: 'XYZ ', tags: [['kTRC', gammaCurveTag(1.8)]] }));
    // The gray profile gives 95 for 0.3, as above; CalGray of gamma 2.2 gives 75.
    expect(fills('0.3 g 0 0 1 1 re f', '', [gray], outputIntents(['GTS_PDFX', 100]))).toStrictEqual([[95, 95, 95]]);
    expect(
      fills('0.3 g 0 0 1 1 re f', '/ColorSpace<</DefaultGray[/CalGray<</WhitePoint[0.9505 1 1.089]/Gamma 2.2>>]>>', [gray], outputIntents(['GTS_PDFX', 100])),
    ).toStrictEqual([[75, 75, 75]]);
  });
});

describe('fallbacks', () => {
  it('falls back to the Alternate of an ICCBased profile the parser refuses, with a warning', () => {
    // The published copy of the built-in profile, whose desc tag runs into the next tag.
    const { paints, warnings } = paintsOf({
      pages: [{ content: '/B cs 0.3 0.6 0.1 0.05 sc 0 0 1 1 re f', resources: '/ColorSpace<</B[/ICCBased 100 0 R]>>' }],
      objects: [iccStream(100, 4, publishedCmykBytes, '/Alternate[/ICCBased 101 0 R]'), iccStream(101, 4, syntheticBytes)],
    });
    expect(paints.map(shown)).toStrictEqual([C1_SYNTHETIC]);
    expect(warnings.map(warning => [warning.kind, warning.reason])).toStrictEqual([['icc-profile-unusable', 'tag-overlap']]);
  });

  it('falls back to the device space of N components, through the output intent but not the Default space', () => {
    const objects = [iccStream(100, 4, publishedCmykBytes), iccStream(101, 4, fograBytes), iccStream(102, 4, syntheticBytes)];
    expect(fills(`/B cs ${C1} sc 0 0 1 1 re f`, '/ColorSpace<</B[/ICCBased 100 0 R]/DefaultCMYK[/ICCBased 102 0 R]>>', objects)).toStrictEqual([C1_BUILT_IN]);
    expect(fills(`/B cs ${C1} sc 0 0 1 1 re f`, '/ColorSpace<</B[/ICCBased 100 0 R]>>', objects, outputIntents(['GTS_PDFX', 101]))).toStrictEqual([C1_FOGRA]);
    // An Alternate that is a device space is not replaced by the Default space either.
    expect(
      fills(`/A cs ${C1} sc 0 0 1 1 re f`, '/ColorSpace<</A[/ICCBased 103 0 R]/DefaultCMYK[/ICCBased 102 0 R]>>', [
        ...objects,
        iccStream(103, 4, publishedCmykBytes, '/Alternate/DeviceCMYK'),
      ]),
    ).toStrictEqual([C1_BUILT_IN]);
  });

  it('falls back when N disagrees with the profile', () => {
    const { paints, warnings } = paintsOf({
      pages: [{ content: '/B cs 0.2 0.4 0.6 sc 0 0 1 1 re f', resources: '/ColorSpace<</B[/ICCBased 100 0 R]>>' }],
      objects: [iccStream(100, 3, fograBytes)],
    });
    expect(paints.map(shown)).toStrictEqual([[51, 102, 153]]);
    expect(warnings.map(warning => warning.kind)).toStrictEqual(['icc-profile-unusable']);
  });

  it('ignores an unusable output intent or Default space, with a warning', () => {
    const damaged = paintsOf({
      pages: [{ content: `${C1} k 0 0 1 1 re f` }],
      objects: [iccStream(100, 4, publishedCmykBytes)],
      catalog: outputIntents(['GTS_PDFX', 100]),
    });
    expect([damaged.paints.map(shown), damaged.warnings.map(warning => warning.kind)]).toStrictEqual([[C1_BUILT_IN], ['output-intent-unusable']]);
    const wrongCount = paintsOf({ pages: [{ content: `${C1} k 0 0 1 1 re f`, resources: '/ColorSpace<</DefaultCMYK/DeviceRGB>>' }] });
    expect([wrongCount.paints.map(shown), wrongCount.warnings.map(warning => warning.kind)]).toStrictEqual([[C1_BUILT_IN], ['default-space-unusable']]);
  });

  it('converts a calibrated space without a WhitePoint as the device space, with a warning', () => {
    const { paints, warnings } = paintsOf({
      pages: [{ content: '/C cs 0.2 0.4 0.6 sc 0 0 1 1 re f', resources: '/ColorSpace<</C[/CalRGB<</Gamma[2.2 2.2 2.2]>>]>>' }],
    });
    expect([paints.map(shown), warnings.map(warning => warning.kind)]).toStrictEqual([[[51, 102, 153]], ['calibrated-space-unusable']]);
  });

  it('charges each tint transform evaluation what the content interpreter charges for it, and a colour converted before nothing', () => {
    // M's type 2 function of four outputs charges 192 bytes for the evaluation and 96 for each output, 576. F's calculator function of 15 bytes, with a Domain and Range of four pairs, charges 192, 3 for each byte and 16 for each pair, 301, and 512 more as it fails.
    const spot = converter(
      '/M cs 0.3 sc 0 0 1 1 re f',
      '/ColorSpace<</M[/Separation/Spot/DeviceCMYK<</FunctionType 2/Domain[0 1]/C0[0 0 0 0]/C1[0 1 0 0]/N 1>>]>>',
    );
    const failing = converter('/F cs 0.3 sc 0 0 1 1 re f', '/ColorSpace<</F[/Separation/Spot/DeviceRGB 100 0 R]>>', [
      { number: 100, body: streamBody('/FunctionType 4/Domain[0 1]/Range[0 1 0 1 0 1]', '{pop pop 0 0 0}') },
    ]);
    expect([charges(spot, [0.3, 0.3, 0.4]), charges(failing, [0.3, 0.6])]).toStrictEqual([
      [576, 0, 576],
      [813, 813],
    ]);
  });

  it('takes the minimum of each alternate component where a tint transform fails, warning once', () => {
    // The calculator function pops two values from a stack holding one.
    const resources = '/ColorSpace<</S[/Separation/Spot/DeviceRGB 100 0 R]>>';
    const { paints, warnings } = paintsOf({
      pages: [{ content: '/S cs 0.3 sc 0 0 1 1 re f 0.6 sc 0 0 1 1 re f', resources }],
      objects: [{ number: 100, body: streamBody('/FunctionType 4/Domain[0 1]/Range[0 1 0 1 0 1]', '{pop pop 0 0 0}') }],
    });
    expect([paints.map(shown), warnings.map(warning => warning.kind)]).toStrictEqual([
      [
        [0, 0, 0],
        [0, 0, 0],
      ],
      ['tint-transform-failed'],
    ]);
  });

  it('pads a short Indexed lookup with zeros, with a warning, and warns of no lookup of the length its entries use', () => {
    // hival 2 over DeviceRGB needs 9 bytes: J holds 6, entries 0 and 1, K 7, the first byte of entry 2, and L all 9.
    const { paints, warnings } = paintsOf({
      pages: [
        {
          content: '/J cs 1 sc 0 0 1 1 re f 2 sc 0 0 1 1 re f /K cs 2 sc 0 0 1 1 re f /L cs 2 sc 0 0 1 1 re f',
          resources:
            '/ColorSpace<</J[/Indexed/DeviceRGB 2<ff000000ff00>]/K[/Indexed/DeviceRGB 2<ff000000ff0033>]/L[/Indexed/DeviceRGB 2<ff000000ff003366cc>]>>',
        },
      ],
    });
    expect([paints.map(shown), warnings.map(warning => warning.kind)]).toStrictEqual([
      [
        [0, 255, 0],
        [0, 0, 0],
        [51, 0, 0],
        [51, 102, 204],
      ],
      ['indexed-lookup-short', 'indexed-lookup-short'],
    ]);
  });

  it('reports a space it cannot read as unreadable, with a warning', () => {
    // An unknown family, and an Indexed space whose hival is not an integer.
    const { paints, warnings } = paintsOf({
      pages: [
        { content: '/X cs 0.5 sc 0 0 1 1 re f /I cs 0 sc 0 0 1 1 re f', resources: '/ColorSpace<</X[/Unknown]/I[/Indexed/DeviceRGB 1.5<ff000000ff00>]>>' },
      ],
    });
    expect([paints.map(shown), warnings.map(warning => warning.kind)]).toStrictEqual([
      ['unreadable', 'unreadable'],
      ['colour-space-unreadable', 'colour-space-unreadable'],
    ]);
  });

  it('resolves colour spaces nested 32 deep and refuses 33', () => {
    // The outermost Pattern space is level 0, so 32 spaces put DeviceRGB at level 32.
    expect(nestedSpace(32)?.kind).toBe('pattern');
    expect(() => nestedSpace(33)).toThrow(expect.objectContaining({ reason: 'color-space-depth' }));
    expect(() => nestedSpace(33)).toThrow(ResourceLimitError);
  });
});

// A stream of `dictionary` whose data, FlateDecode-compressed, decodes to `length` zero bytes.
const zeroStream = (number: number, dictionary: string, length: number): TestObject => ({
  number,
  body: streamBody(`${dictionary}/Filter/FlateDecode`, latin1Text(deflateZlib(new Uint8Array(length)))),
});

// The space of each fill of a page painting `count` Lab spaces in turn and then the first again.
const labTurns = (count: number, options?: RenderColoursOptions): Array<RenderSpace> => {
  const names = Array.from({ length: count }, (_, index) => `L${String(index)}`);
  return paintsOf(
    {
      pages: [
        {
          content: [...names, 'L0'].map(name => `/${name} cs 50 0 0 sc 0 0 1 1 re f`).join(' '),
          resources: `/ColorSpace<<${names.map(name => `/${name}[/Lab<</WhitePoint[0.9642 1 0.8249]>>]`).join('')}>>`,
        },
      ],
    },
    options,
  ).paints.map(paint => paint.space);
};

// What the resolver keeps counted after a P3 ICCBased space and then 256 unknown families, each a name of `length` bytes.
const keptAfterNames = (length: number): number => {
  const names = Array.from({ length: 256 }, (_, index) => `N${String(index)}`.padEnd(length, 'x'));
  return paintsOf({
    pages: [
      {
        content: ['P', ...names.map((_, index) => `F${String(index)}`)].map(name => `/${name} cs 0 0 1 1 re f`).join(' '),
        resources: `/ColorSpace<</P[/ICCBased 100 0 R]${names.map((name, index) => `/F${String(index)}/${name}`).join('')}>>`,
      },
    ],
    objects: [iccStream(100, 3, displayP3Bytes)],
  }).colours.keptBytes;
};

// What a sampled function's dictionary of FunctionType, Domain, Range, Size, BitsPerSample and Length is counted as holding: 352 bytes, 64 and a byte of name for each key and 160 for each of the 11 values and array entries.
const FUNCTION_DICTIONARY = 352 + 6 * 64 + (12 + 6 + 5 + 4 + 13 + 6) + 11 * 160;

// What the resolver keeps counted for the Separation space over DeviceGray whose tint transform is object 100, written as `body`.
const separationKept = (body: string): number =>
  paintsOf({
    pages: [{ content: '/S cs 0.3 sc 0 0 1 1 re f', resources: '/ColorSpace<</S[/Separation/S/DeviceGray 100 0 R]>>' }],
    objects: [{ number: 100, body }],
  }).colours.keptBytes;

// A sampled function of `size` zero samples from 0 to 1.
const sampled = (number: number, size: number): TestObject =>
  zeroStream(number, `/FunctionType 0/Domain[0 1]/Range[0 1]/Size[${String(size)}]/BitsPerSample 8`, size);

describe('edges of the rules', () => {
  it('clamps device and ICCBased components to their ranges, NaN to the minimum', () => {
    const gray = converter('0 g 0 0 1 1 re f');
    expect([1.5, -1, Number.NaN].map(value => rgb(gray.toSrgb([value])))).toStrictEqual([
      [255, 255, 255],
      [0, 0, 0],
      [0, 0, 0],
    ]);
    const p3 = converter('/P cs 1 1 1 sc 0 0 1 1 re f', '/ColorSpace<</P[/ICCBased 100 0 R]>>', [iccStream(100, 3, displayP3Bytes)]);
    expect(p3.toSrgb([1.5, 1.5, 1.5])).toBe(p3.toSrgb([1, 1, 1]));
  });

  it('clamps Lab components to L* 0 to 100 and the a* and b* Range, and refuses a WhitePoint whose Y is not 1', () => {
    // transicc -i *Lab: 50 100 -20 gives 249.8872 0.0000 156.8482, and 100 50 0 gives 255.0000 216.1479 255.0000.
    const resources = '/ColorSpace<</L[/Lab<</WhitePoint[0.9642 1 0.8249]>>]/W[/Lab<</WhitePoint[0.9642 0.9 0.8249]>>]>>';
    expect(fills('/L cs 50 150 -20 sc 0 0 1 1 re f 150 50 0 sc 0 0 1 1 re f /W cs 50 0 0 sc 0 0 1 1 re f', resources)).toStrictEqual([
      [250, 0, 157],
      [255, 216, 255],
      'unreadable',
    ]);
  });

  it('converts CalGray without a Gamma as gamma 1', () => {
    // Y 0.3 under a D50 white is the sRGB grey 1.055 × 0.3^(1/2.4) − 0.055, 0.58386, which is 148.88 of 255.
    expect(fills('/C cs 0.3 sc 0 0 1 1 re f', '/ColorSpace<</C[/CalGray<</WhitePoint[0.9642 1 0.8249]>>]>>')).toStrictEqual([[149, 149, 149]]);
  });

  it('takes a Default space that names its own family as that family', () => {
    expect(fills(`${C1} k 0 0 1 1 re f`, '/ColorSpace<</DefaultCMYK/DeviceCMYK>>')).toStrictEqual([C1_BUILT_IN]);
  });

  it('applies the Default space to the underlying space of a Pattern space', () => {
    const { paints } = paintsOf({ pages: [{ content: '/P cs /T scn 0 0 1 1 re f', resources: `/ColorSpace<</DefaultRGB${CAL_RGB}/P[/Pattern/DeviceRGB]>>` }] });
    const space = paints[0]?.space;
    const underlying = space?.kind === 'pattern' ? space.underlying : undefined;
    expect(typeof underlying === 'object' ? rgb(underlying.toSrgb([0.3, 0.6, 0.1])) : underlying).toStrictEqual([95, 154, 13]);
  });

  it('takes the first output intent with a profile, and warns once of a damaged one for every device family', () => {
    // The GTS_PDFX intent has no DestOutputProfile, so the GTS_PDFA1 intent's FOGRA28L profile applies.
    const first = `/OutputIntents[<</Type/OutputIntent/S/GTS_PDFX/OutputConditionIdentifier(Test)>> <</Type/OutputIntent/S/GTS_PDFA1/OutputConditionIdentifier(Test)/DestOutputProfile 100 0 R>>]`;
    expect(fills(`${C1} k 0 0 1 1 re f`, '', [iccStream(100, 4, fograBytes)], first)).toStrictEqual([C1_FOGRA]);
    const damaged = paintsOf({
      pages: [{ content: `${C1} k 0 0 1 1 re f 0.2 0.4 0.6 rg 0 0 1 1 re f 0.2 g 0 0 1 1 re f` }],
      objects: [{ number: 100, body: streamBody('/N 4', 'not a profile') }],
      catalog: outputIntents(['GTS_PDFX', 100]),
    });
    expect(damaged.warnings.map(warning => warning.kind)).toStrictEqual(['output-intent-unusable']);
  });

  it('reads an Indexed space of hival 255 and refuses hival 256', () => {
    // 256 entries of 3 bytes, the last one ff 80 00.
    const lookup = `${'000000'.repeat(255)}ff8000`;
    expect(
      fills(
        '/I cs 255 sc 0 0 1 1 re f /J cs 0 sc 0 0 1 1 re f',
        `/ColorSpace<</I[/Indexed/DeviceRGB 255<${lookup}>]/J[/Indexed/DeviceRGB 256<${lookup}000000>]>>`,
      ),
    ).toStrictEqual([[255, 128, 0], 'unreadable']);
  });

  it('refuses Separation and DeviceN spaces without colorants, an alternate space or a tint transform', () => {
    const resources =
      '/ColorSpace<</A[/DeviceN[]/DeviceGray<</FunctionType 2/Domain[0 1]/C0[0]/C1[1]/N 1>>]/B[/DeviceN[/A]5<</FunctionType 2/Domain[0 1]/C0[0]/C1[1]/N 1>>]/C[/Separation/S/DeviceGray]>>';
    expect(fills('/A cs 0.5 sc 0 0 1 1 re f /B cs 0.5 sc 0 0 1 1 re f /C cs 0.5 sc 0 0 1 1 re f', resources)).toStrictEqual([
      'unreadable',
      'unreadable',
      'unreadable',
    ]);
  });

  it('refuses an ICCBased space of N 2 and falls back past an Alternate of another component count', () => {
    // Object 101 is not a profile; its Alternate has four components where N is 3, so DeviceRGB applies.
    const resources = '/ColorSpace<</A[/ICCBased 100 0 R]/B[/ICCBased 101 0 R]>>';
    expect(
      fills('/A cs 0.5 0.5 sc 0 0 1 1 re f /B cs 0.2 0.4 0.6 sc 0 0 1 1 re f', resources, [
        iccStream(100, 2, displayP3Bytes),
        { number: 101, body: streamBody('/N 3/Alternate/DeviceCMYK', 'not a profile') },
      ]),
    ).toStrictEqual(['unreadable', [51, 102, 153]]);
  });

  it('expands the abbreviations an inline image may use for a family', () => {
    const colours = inOperation(() => {
      const internals = internalsOf(loadDocument(textPdfBytes({ pages: [{ content: '' }] })));
      if (internals === undefined) {
        throw new Error('the document has no internals');
      }
      const resolver = new RenderColours(internals);
      const gray = resolver.resolve(pdfName('G'), undefined);
      const indexed = resolver.resolve(pdfArray([pdfName('I'), pdfName('RGB'), pdfInteger(1), pdfString(Uint8Array.of(0xff, 0, 0, 0, 0xff, 0))]), undefined);
      return [gray, indexed].map((space, index) => (space.kind === 'colour' ? rgb(space.toSrgb([index === 0 ? 0.2 : 1])) : space.kind));
    });
    expect(colours).toStrictEqual([
      [51, 51, 51],
      [0, 255, 0],
    ]);
  });
});

// What the resolver keeps counted, resolving with no resources `count` CalGray spaces, then a space refused for what it counts, `blackSeparation(refusedLength)`, then one CalGray space more: after the spaces, after the refused one and after the last; and what one CalGray space alone counts.
const keptAroundRefused = (
  count: number,
  refusedLength = 16 * 1024 * 1024,
  options?: RenderColoursOptions,
): { readonly kept: ReadonlyArray<number>; readonly one: number } =>
  inOperation(() => {
    const objects: Array<TestObject> = Array.from({ length: count + 1 }, (_, index) => ({
      number: 100 + index,
      body: `[/CalGray<</WhitePoint[0.9505 1 1.089]/Gamma ${(1 + index / 1000).toFixed(3)}>>]`,
    }));
    objects.push({ number: 9000, body: blackSeparation(refusedLength) });
    const internals = internalsOf(loadDocument(textPdfBytes({ pages: [{ content: '' }], objects })));
    if (internals === undefined) {
      throw new Error('the document has no internals');
    }
    const space = (number: number): PdfObject | undefined => internals.objects.deref(pdfReference(number, 0));
    const alone = new RenderColours(internals, options);
    alone.resolve(space(100), undefined);
    const colours = new RenderColours(internals, options);
    for (let index = 0; index < count; index++) {
      colours.resolve(space(100 + index), undefined);
    }
    const kept = [colours.keptBytes];
    colours.resolve(space(9000), undefined);
    kept.push(colours.keptBytes);
    colours.resolve(space(100 + count), undefined);
    kept.push(colours.keptBytes);
    return { kept, one: alone.keptBytes };
  });

// What the resolver keeps counted for a Lab space whose WhitePoint is `whitePoint`, where objects 21 and 22 are each the number 0.95.
const labKept = (whitePoint: string): number =>
  paintsOf({
    pages: [{ content: '/L cs 50 0 0 sc 0 0 1 1 re f', resources: `/ColorSpace<</L[/Lab<</WhitePoint[${whitePoint}]>>]>>` }],
    objects: [
      { number: 21, body: '0.95' },
      { number: 22, body: '0.95' },
    ],
  }).colours.keptBytes;

// The spaces of the fills of a page painting Separation spaces A, B and A again over DeviceGray, whose sampled tint transforms hold `first` and `second` samples, and what the resolver keeps counted.
const separationTurns = (first: number, second: number, options?: RenderColoursOptions) => {
  const { paints, colours } = paintsOf(
    {
      pages: [
        {
          content: '/A cs 0 sc 0 0 1 1 re f /B cs 0 sc 0 0 1 1 re f /A cs 0 sc 0 0 1 1 re f',
          resources: '/ColorSpace<</A[/Separation/A/DeviceGray 100 0 R]/B[/Separation/B/DeviceGray 101 0 R]>>',
        },
      ],
      objects: [sampled(100, first), sampled(101, second)],
    },
    options,
  );
  return { spaces: paints.map(paint => paint.space), bytes: colours.keptBytes };
};

describe('kept spaces', () => {
  it('counts an object a space reads twice once, and two objects it reads once each', () => {
    // A Lab space whose WhitePoint names object 21 twice counts it once, 160 bytes for the number, more than the same space with the numbers written in it, where naming objects 21 and 22 counts each.
    const direct = labKept('0.95 1 0.95');
    expect([labKept('21 0 R 1 21 0 R') - direct, labKept('21 0 R 1 22 0 R') - direct]).toStrictEqual([160, 320]);
  });

  it('counts an Indexed space as at least what it read, its whole lookup stream, though it keeps only the bytes its entries use', () => {
    // 20 spaces of one entry over DeviceRGB, each lookup a stream of 65,536 bytes: each keeps 3 bytes of lookup and a 4-byte colour, but counts what it read, its array of 5 values and 16 bytes of names, 816 bytes, the lookup stream's dictionary of Filter and Length, 823, and the 65,536 bytes decoded. DeviceRGB, kept by name, holds nothing.
    const objects = Array.from({ length: 20 }, (_, index) => zeroStream(100 + index, '', 65_536));
    const names = objects.map((_, index) => `I${String(index)}`);
    const { paints, colours } = paintsOf({
      pages: [
        {
          content: names.map(name => `/${name} cs 0 sc 0 0 1 1 re f`).join(' '),
          resources: `/ColorSpace<<${names.map((name, index) => `/${name}[/Indexed/DeviceRGB 0 ${String(100 + index)} 0 R]`).join('')}>>`,
        },
      ],
      objects,
    });
    expect(paints.map(shown)).toStrictEqual(names.map(() => [0, 0, 0]));
    expect(colours.keptBytes).toBe(20 * (816 + 823 + 65_536));
  });

  it('counts a refused space among the 256 kept, dropping them all first when they are full', () => {
    // After 255 spaces the refused one takes the 256th place, so the next space drops all of them; after 256 the refused one drops them all first, and the next space is kept beside it.
    const [under, full] = [keptAroundRefused(255), keptAroundRefused(256)];
    expect([under.kept, full.kept]).toStrictEqual([
      [255 * under.one, 255 * under.one, under.one],
      [256 * full.one, 0, full.one],
    ]);
  });

  it('keeps no conversion of a Default space it does not use, so a space naming the same profile counts it', () => {
    // DefaultCMYK names a three-component profile of 480 bytes, which DeviceCMYK cannot use, though DeviceCMYK counts what it read: the array, ICC_SPACE, the stream's dictionary, ICC_STREAM, and the profile. The ICCBased space then parses the profile for itself, counting what it read, the profile at twice its bytes among it.
    const { paints, warnings, colours } = paintsOf({
      pages: [
        { content: `${C1} k 0 0 1 1 re f /P cs 0.3 0.6 0.1 sc 0 0 1 1 re f`, resources: '/ColorSpace<</DefaultCMYK[/ICCBased 100 0 R]/P[/ICCBased 100 0 R]>>' },
      ],
      objects: [iccStream(100, 3, displayP3Bytes)],
    });
    expect(paints.map(shown)).toStrictEqual([C1_BUILT_IN, P3_COLOUR]);
    expect(warnings.map(warning => warning.kind)).toStrictEqual(['default-space-unusable']);
    expect(displayP3Bytes.length).toBe(480);
    expect(colours.keptBytes).toBe(2 * (ICC_SPACE + ICC_STREAM + 480));
  });

  it('counts an object that spaces nested in a Default space read for each of them', () => {
    // DefaultGray is object 110, a DeviceN space of one colorant over 111, a DeviceN space over 112, a DeviceN space over DeviceGray; 111 and 112 name the array of 1,000 colorants in object 100, each building its tints from it, and every level's tint transform is the exponential function 101, which builds 3,072 bytes and is counted as 2,135, and which fails for 1,000 tints, so that the colour is black. DeviceGray counts what reading its Default read: 110, 111 and 112, 968, 807 and 817 bytes, 100 for each of the two spaces that read it, 160 bytes and 161 for each name, and 101 for each of the three.
    const colorants = 160 + 1000 * 161;
    const { paints, colours } = paintsOf({
      pages: [{ content: '0.5 g 0 0 1 1 re f', resources: '/ColorSpace<</DefaultGray 110 0 R>>' }],
      objects: [
        { number: 100, body: `[${'/a'.repeat(1000)}]` },
        { number: 101, body: '<</FunctionType 2/Domain[0 1]/C0[0]/C1[1]/N 1>>' },
        { number: 110, body: '[/DeviceN[/b]111 0 R 101 0 R]' },
        { number: 111, body: '[/DeviceN 100 0 R 112 0 R 101 0 R]' },
        { number: 112, body: '[/DeviceN 100 0 R/DeviceGray 101 0 R]' },
      ],
    });
    expect([paints.map(shown), colours.keptBytes]).toStrictEqual([[[0, 0, 0]], 968 + 807 + 817 + 2 * colorants + 3 * 2135]);
  });

  it('keeps the first 256 characters of a warning', () => {
    // Family names of 227, 228 and 65,000 bytes: the first warning is 256 characters whole, and the others are cut to 256.
    const families = [
      ['A', 227],
      ['B', 228],
      ['C', 65_000],
    ] as const;
    const { colours } = paintsOf({
      pages: [
        {
          content: families.map(([letter]) => `/${letter} cs 0 0 1 1 re f`).join(' '),
          resources: `/ColorSpace<<${families.map(([letter, length]) => `/${letter}/${letter.repeat(length)}`).join('')}>>`,
        },
      ],
    });
    expect(colours.warnings.map(warning => warning.detail)).toStrictEqual([
      `${'A'.repeat(227)} is not a colour space family`,
      `${'B'.repeat(228)} is not a colour space famil`,
      'C'.repeat(256),
    ]);
  });

  it('keeps no space under a name longer than 127 bytes', () => {
    // A P3 ICCBased space, counted as ICC_SPACE + ICC_STREAM + 480 bytes, then 256 unknown families: names of 127 bytes are kept, so the 256th drops what was kept, and names of 128 bytes are not.
    expect([keptAfterNames(127), keptAfterNames(128)]).toStrictEqual([0, ICC_SPACE + ICC_STREAM + 480]);
  });

  it('records each warning once and at most 1,024 warnings', () => {
    // A missing space, resolved three times, warns once; 1,025 unknown families, each kept by its name, warn of the first 1,024.
    const { colours } = paintsOf({ pages: [{ content: '' }] });
    const details = inOperation(() => {
      for (let turn = 0; turn < 3; turn++) {
        colours.resolve(pdfReference(999, 0), undefined);
      }
      for (let index = 0; index < 1025; index++) {
        colours.resolve(pdfName(`F${String(index)}`), undefined);
      }
      return colours.warnings.map(warning => warning.detail);
    });
    expect(details).toStrictEqual([
      'the colour space is missing',
      ...Array.from({ length: 1023 }, (_, index) => `F${String(index)} is not a colour space family`),
    ]);
  });

  it('counts neither the output intent nor the ColorSpace dictionary of the resources against a space', () => {
    // DeviceCMYK, kept by name, reads an indirect ColorSpace dictionary with no DefaultCMYK and converts through the output intent, which live as long as the resources and the resolver.
    const { paints, colours } = paintsOf({
      pages: [{ content: `${C1} k 0 0 1 1 re f`, resources: '/ColorSpace 101 0 R' }],
      objects: [
        iccStream(100, 4, fograBytes),
        { number: 101, body: `<<${Array.from({ length: 100 }, (_, index) => `/P${String(index)}[/ICCBased 100 0 R]`).join('')}>>` },
      ],
      catalog: outputIntents(['GTS_PDFX', 100]),
    });
    expect([paints.map(shown), colours.keptBytes]).toStrictEqual([[C1_FOGRA], 0]);
  });

  it('counts a profile that several kept spaces share once', () => {
    // Three spaces, each its own array, name one profile of 480 bytes: A counts what it read, the profile at twice its bytes among it, and B and C, which find the profile kept, count their array and the stream's dictionary.
    const { paints, colours } = paintsOf({
      pages: [
        {
          content: ['A', 'B', 'C'].map(name => `/${name} cs 0.3 0.6 0.1 sc 0 0 1 1 re f`).join(' '),
          resources: '/ColorSpace<</A[/ICCBased 100 0 R]/B[/ICCBased 100 0 R]/C[/ICCBased 100 0 R]>>',
        },
      ],
      objects: [iccStream(100, 3, displayP3Bytes)],
    });
    expect(paints.map(shown)).toStrictEqual([P3_COLOUR, P3_COLOUR, P3_COLOUR]);
    expect(colours.keptBytes).toBe(ICC_SPACE + ICC_STREAM + 480 + 2 * (ICC_SPACE + ICC_STREAM));
  });

  it('counts what the base of an Indexed space and the alternate of a Separation space hold in the space that uses them', () => {
    // The base, a Separation space with a sampled function of 1,000 unfiltered samples, holds its function object, 3,072 bytes, the 2,542 its dictionary is counted as (FUNCTION_DICTIONARY below) and its 1,000 bytes, and is kept as well; the Indexed space adds its 2 lookup bytes and 2 four-byte colours.
    const indexed = paintsOf({
      pages: [{ content: '/I cs 1 sc 0 0 1 1 re f', resources: '/ColorSpace<</I[/Indexed[/Separation/S/DeviceGray 100 0 R]1<00ff>]>>' }],
      objects: [{ number: 100, body: streamBody('/FunctionType 0/Domain[0 1]/Range[0 1]/Size[1000]/BitsPerSample 8', '\u0000'.repeat(1000)) }],
    });
    // The alternate, an Indexed space of 2 entries over DeviceRGB, holds 6 lookup bytes and 8 of colours but counts what it read, its array of 4 values and a string of 6 bytes, with 16 bytes of names, 918 bytes, and is kept as well; the Separation space adds its direct exponential function object, 3,072 bytes, and the 2,135 bytes its values are counted as: 352 for the dictionary, 64 and a byte of name for each of its 5 keys, and 160 for each of its 9 values and array entries.
    const separation = paintsOf({
      pages: [
        {
          content: '/S cs 1 sc 0 0 1 1 re f',
          resources: '/ColorSpace<</S[/Separation/S[/Indexed/DeviceRGB 1<ff000000ff00>]<</FunctionType 2/Domain[0 1]/C0[0]/C1[1]/N 1>>]>>',
        },
      ],
    });
    expect([indexed.paints.map(shown), indexed.colours.keptBytes, separation.paints.map(shown), separation.colours.keptBytes]).toStrictEqual([
      [[0, 0, 0]],
      6614 + (6614 + 2 + 8),
      [[0, 255, 0]],
      918 + (918 + 3072 + 2135),
    ]);
  });

  it('counts a space that found its profile kept as it counts alone when the space starts the cache anew', () => {
    // A names the 480-byte profile, 255 Lab spaces fill the 256 kept spaces, and B, naming the profile again, is the 257th: B finds the profile kept, the cache is cleared, and B, keeping the profile afresh, counts what it counts alone, ICC_SPACE + ICC_STREAM + 480 bytes, as A did.
    const labs = Array.from({ length: 255 }, (_, index) => `L${String(index)}`);
    const { paints, colours } = paintsOf({
      pages: [
        {
          content: ['A', ...labs, 'B'].map(name => `/${name} cs ${name.startsWith('L') ? '50 0 0' : '0.3 0.6 0.1'} sc 0 0 1 1 re f`).join(' '),
          resources: `/ColorSpace<</A[/ICCBased 100 0 R]${labs.map(name => `/${name}[/Lab<</WhitePoint[0.9642 1 0.8249]>>]`).join('')}/B[/ICCBased 100 0 R]>>`,
        },
      ],
      objects: [iccStream(100, 3, displayP3Bytes)],
    });
    expect([paints.map(shown)[256], colours.keptBytes]).toStrictEqual([P3_COLOUR, ICC_SPACE + ICC_STREAM + 480]);
  });

  it('keeps a colour converted by the components of its space alone', () => {
    // A third component, which a DeviceN space of two colorants ignores, finds the colour kept for the first two.
    const space = deviceN(2);
    const [miss = 0, ...rest] = chargesOf(space, [
      [0.3, 0.6, 9],
      [0.3, 0.6, 7],
    ]);
    expect([miss > 0, rest]).toStrictEqual([true, [0]]);
  });

  it('keeps colours whose keys hold 32,768 characters in all and drops them all for one more', () => {
    // 512 colours of 8 tints whose keys are 64 characters each, 8 + 7 × 7 digits and 7 spaces, fill the bound exactly, so the first is still kept; a 513th drops them all, so the first is converted again, and the two are then kept together.
    const space = deviceN(8);
    expect(spelledTints(0).join(' ')).toHaveLength(64);
    const [miss = 0, ...rest] = chargesOf(space, [
      ...Array.from({ length: 512 }, (_, index) => spelledTints(index)),
      spelledTints(0),
      spelledTints(512),
      spelledTints(0),
      spelledTints(512),
    ]);
    expect([miss > 0, rest]).toStrictEqual([true, [...Array.from({ length: 511 }, () => miss), 0, miss, miss, 0]]);
  });

  it('keeps 1,024 colours for all its spaces together and drops them all for one more', () => {
    // A and B are Separation spaces whose type 2 tint transform of one output charges 288 bytes for each colour it converts: 512 colours in A and 512 in B fill the bound, so A's first is still kept, and a 513th in B drops every colour, A's among them.
    expect([firstColourCharge(512), firstColourCharge(513)]).toStrictEqual([0, 288]);
  });

  it('keeps a colour whose key holds 32,768 characters and converts one whose key holds more each time', () => {
    // 4,096 tints spelled in 7 digits and one in 8, with 4,095 spaces, are 32,768 characters; 4,097 tints are 32,776.
    expect([longTints(4096).join(' '), longTints(4097).join(' ')].map(key => key.length)).toStrictEqual([32_768, 32_776]);
    const kept = chargesOf(deviceN(4096), [longTints(4096), longTints(4096)]);
    const converted = chargesOf(deviceN(4097), [longTints(4097), longTints(4097)]);
    expect([kept[0] ?? 0, kept[1] ?? 0, converted[0] ?? 0, converted[1] ?? 0].map(charge => charge > 0)).toStrictEqual([true, false, true, true]);
  });

  it('counts an unfiltered function stream as its own length, not the file it lies in', () => {
    // A sampled function of 1,000 unfiltered samples: its function object, 3,072 bytes, its dictionary, 2,542 bytes, and its 1,000 bytes.
    const { colours } = paintsOf({
      pages: [{ content: '/S cs 0.3 sc 0 0 1 1 re f', resources: '/ColorSpace<</S[/Separation/S/DeviceGray 100 0 R]>>' }],
      objects: [{ number: 100, body: streamBody('/FunctionType 0/Domain[0 1]/Range[0 1]/Size[1000]/BitsPerSample 8', '\u0000'.repeat(1000)) }],
    });
    expect(colours.keptBytes).toBe(3072 + FUNCTION_DICTIONARY + 1000);
  });

  it('drops what it kept when an edit stores another object under a reference it read, or a new catalog', () => {
    // The first edit replaces object 100, the ICCBased space's Display P3 profile, with object 101's Rec. 2020 profile, and object 102, the output intent's FOGRA28L profile, with object 103's synthetic one; the second writes a new catalog whose output intent embeds FOGRA28L again.
    const document = loadDocument(
      textPdfBytes({
        pages: [{ content: `/P cs 0.3 0.6 0.1 sc 0 0 1 1 re f ${C1} k 0 0 1 1 re f`, resources: '/ColorSpace<</P[/ICCBased 100 0 R]>>' }],
        objects: [iccStream(100, 3, displayP3Bytes), iccStream(101, 3, rec2020Bytes), iccStream(102, 4, fograBytes), iccStream(103, 4, syntheticBytes)],
        catalog: outputIntents(['GTS_PDFX', 102]),
      }),
    );
    const internals = internalsOf(document);
    if (internals === undefined) {
      throw new Error('the document has no internals');
    }
    const draw = (colours: RenderColours): Array<Array<number> | string> =>
      inOperation(() => {
        const shownColours: Array<Array<number> | string> = [];
        interpretPage(internals, 0, {
          paint: event => {
            const [use] = event.colorSpaces;
            if (use !== undefined) {
              shownColours.push(shown({ space: colours.resolve(use.space, event.resources), components: use.components }));
            }
            return undefined;
          },
        });
        return shownColours;
      });
    const colours = new RenderColours(internals);
    const before = draw(colours);
    inOperation(() => {
      for (const [from, to] of [
        [101, 100],
        [103, 102],
      ] as const) {
        const replacement = internals.objects.deref(pdfReference(from, 0));
        if (replacement !== undefined) {
          internals.objects.set(pdfReference(to, 0), replacement);
        }
      }
    });
    const edited = draw(colours);
    writeGtsPdfxOutputIntent(document, { outputProfile: fograBytes, outputConditionIdentifier: 'Test', info: 'Test condition', existing: 'replace' });
    expect([before, edited, draw(colours)]).toStrictEqual([[P3_COLOUR, C1_FOGRA], [REC2020_COLOUR, C1_SYNTHETIC], draw(new RenderColours(internals))]);
    expect(draw(colours)).toStrictEqual([REC2020_COLOUR, C1_FOGRA]);
  });

  it('keeps 256 spaces and drops them all for the 257th', () => {
    const kept = labTurns(256);
    expect(kept[256]).toBe(kept[0]);
    const dropped = labTurns(257);
    expect(dropped[257]).not.toBe(dropped[0]);
  });

  it('counts the function objects a tint transform builds, as the content interpreter counts them', () => {
    // A stitching function of 2,000 direct exponential subfunctions builds 2,001 function objects, each counted as 3,072 bytes, and its values are counted as 5,231,671 bytes: 352 for each of its 2,001 dictionaries, 64 and a byte of name for each of their 10,005 keys, and 160 for each of their 24,006 other values and array entries. It reads no stream, and DeviceGray holds nothing.
    const subfunctions = Array.from({ length: 2000 }, () => '<</FunctionType 2/Domain[0 1]/C0[0]/C1[1]/N 1>>').join('');
    const bounds = Array.from({ length: 1999 }, (_, index) => String((index + 1) / 2000)).join(' ');
    const encode = Array.from({ length: 2000 }, () => '0 1').join(' ');
    const { colours } = paintsOf({
      pages: [{ content: '/S cs 0.3 sc 0 0 1 1 re f', resources: '/ColorSpace<</S[/Separation/S/DeviceGray 100 0 R]>>' }],
      objects: [{ number: 100, body: `<</FunctionType 3/Domain[0 1]/Functions[${subfunctions}]/Bounds[${bounds}]/Encode[${encode}]>>` }],
    });
    expect([2001 * 352 + 10_005 * 64 + (12 + 6 + 9 + 6 + 6) + 2000 * (12 + 6 + 2 + 2 + 1) + 24_006 * 160, colours.keptBytes]).toStrictEqual([
      5_231_671,
      2001 * 3072 + 5_231_671,
    ]);
  });

  it('counts the values of the objects a tint transform reads, however long their arrays', () => {
    // An exponential function whose C0 and C1 hold 1,000 numbers each: 3,072 bytes and its dictionary, 1,815 bytes besides 320 for each pair of numbers. A sampled function of Size [2] and 1 bit whose Range and Decode hold 1,000 numbers each, for 500 outputs: 3,072 bytes, its dictionary, 2,452 bytes besides 320 for each pair of numbers, and its 125 bytes of samples.
    expect([
      separationKept(`<</FunctionType 2/Domain[0 1]/C0[${numbers(1000, 0)}]/C1[${numbers(1000, 1)}]/N 1>>`),
      separationKept(
        streamBody(`/FunctionType 0/Domain[0 1]/Range[${numbers(1000, 1)}]/Size[2]/BitsPerSample 1/Decode[${numbers(1000, 1)}]`, '\u0000'.repeat(125)),
      ),
    ]).toStrictEqual([3072 + 1815 + 320 * 1000, 3072 + 2452 + 320 * 1000 + 125]);
  });

  it('counts an array that several function objects name once for each of them, since each copies it', () => {
    // A stitching function, object 100, of three direct exponential functions whose C0 and C1 are objects 101 and 102, arrays of 1,000 numbers counted as 160,160 bytes each. Four function objects, 3,072 bytes each; object 100, 8,556 bytes: its dictionary and keys, 711, its other values and array entries, 2,400, and each subfunction's dictionary, keys and values, 1,815; and objects 101 and 102 for each of the three subfunctions.
    const subfunctions = Array.from({ length: 3 }, () => '<</FunctionType 2/Domain[0 1]/C0 101 0 R/C1 102 0 R/N 1>>').join('');
    const { colours } = paintsOf({
      pages: [{ content: '/S cs 0.3 sc 0 0 1 1 re f', resources: '/ColorSpace<</S[/Separation/S/DeviceGray 100 0 R]>>' }],
      objects: [
        { number: 100, body: `<</FunctionType 3/Domain[0 1]/Functions[${subfunctions}]/Bounds[0.25 0.5]/Encode[0 1 0 1 0 1]>>` },
        { number: 101, body: `[${numbers(1000, 0)}]` },
        { number: 102, body: `[${numbers(1000, 1)}]` },
      ],
    });
    expect(colours.keptBytes).toBe(4 * 3072 + 8556 + 3 * 2 * 160_160);
  });

  it('counts a calculator program as its function object, 23 bytes for each byte of the program and its decoded data', () => {
    // A program of 12,002 bytes, compressed: 3,072 + 23 × 12,002 + 12,002 bytes, and its dictionary, 2,158 bytes.
    const program = `{${'0 add '.repeat(2000)}}`;
    const { colours } = paintsOf({
      pages: [{ content: '/S cs 0.3 sc 0 0 1 1 re f', resources: '/ColorSpace<</S[/Separation/S/DeviceGray 100 0 R]>>' }],
      objects: [
        {
          number: 100,
          body: streamBody('/FunctionType 4/Domain[0 1]/Range[0 1]/Filter/FlateDecode', latin1Text(deflateZlib(new TextEncoder().encode(program)))),
        },
      ],
    });
    expect(program.length).toBe(12_002);
    expect(colours.keptBytes).toBe(3072 + 24 * 12_002 + 2158);
  });

  it('keeps spaces that hold 16 MiB in all and drops them all for one byte more', () => {
    // Separation spaces A and B over DeviceGray, which is kept by name and holds nothing, painted A, B, A; each sampled tint transform holds its function object, counted as 3,072 bytes, its dictionary, FUNCTION_DICTIONARY and 241 bytes for its Filter, and its decoded samples, so that A holds 8 MiB and B 8 MiB, or 8 MiB and one byte.
    const half = 8 * 1024 * 1024;
    const samples = half - 3072 - FUNCTION_DICTIONARY - 241;
    const turns = (second: number) => separationTurns(samples, second);
    const kept = turns(samples);
    expect(kept.spaces[2]).toBe(kept.spaces[0]);
    expect(kept.bytes).toBe(2 * half);
    // B's extra byte drops A, and A, kept again, drops B.
    const dropped = turns(samples + 1);
    expect(dropped.spaces[2]).not.toBe(dropped.spaces[0]);
    expect(dropped.bytes).toBe(half);
  });
  it('counts the profiles a space would keep when it compares the kept bytes with their bound', () => {
    // A holds 8 MiB and B, sized below, the rest of 16 MiB but for 2,018 or 2,019 bytes; P, an ICCBased space, counts what it read besides its profile, ICC_SPACE + ICC_STREAM − 480 bytes, and the profile it would keep, 960, which passes the bound by one byte or meets it.
    const half = 8 * 1024 * 1024;
    const tint = 3072 + FUNCTION_DICTIONARY + 241;
    const kept = (missing: number): number =>
      paintsOf({
        pages: [
          {
            content: '/A cs 0 sc 0 0 1 1 re f /B cs 0 sc 0 0 1 1 re f /P cs 0.3 0.6 0.1 sc 0 0 1 1 re f',
            resources: '/ColorSpace<</A[/Separation/A/DeviceGray 100 0 R]/B[/Separation/B/DeviceGray 101 0 R]/P[/ICCBased 102 0 R]>>',
          },
        ],
        objects: [sampled(100, half - tint), sampled(101, half - missing - tint), iccStream(102, 3, displayP3Bytes)],
      }).colours.keptBytes;
    expect([ICC_SPACE + ICC_STREAM - 480 + 960, kept(2019), kept(2018)]).toStrictEqual([2019, 2 * half, 2019]);
  });
});

// The compressed data of `length` zero bytes, compressed once for every stream that holds it.
const deflatedZeros = new Map<number, string>();
const zeros = (length: number): string => {
  let data = deflatedZeros.get(length);
  if (data === undefined) {
    data = latin1Text(deflateZlib(new Uint8Array(length)));
    deflatedZeros.set(length, data);
  }
  return data;
};
// A sampled function of `size` zero samples from 0 to 1, its data FlateDecode-compressed.
const sharedSampled = (number: number, size: number): TestObject => ({
  number,
  body: streamBody(`/FunctionType 0/Domain[0 1]/Range[0 1]/Size[${String(size)}]/BitsPerSample 8/Filter/FlateDecode`, zeros(size)),
});
// The colours of two fills in a Separation space over DeviceGray whose sampled tint transform holds `samples` zeros, the warnings and what the resolver keeps counted.
const separationOf = (samples: number, options?: RenderColoursOptions) => {
  const { paints, warnings, colours } = paintsOf(
    {
      pages: [{ content: '/S cs 0 sc 0 0 1 1 re f /S cs 0 sc 0 0 1 1 re f', resources: '/ColorSpace<</S[/Separation/S/DeviceGray 100 0 R]>>' }],
      objects: [sharedSampled(100, samples)],
    },
    options,
  );
  return { shown: paints.map(shown), warnings, bytes: colours.keptBytes };
};
// The colour 0.5 g paints, and the kind and reason of each warning, when DefaultGray is a Separation space whose sampled tint transform holds `samples` zeros.
const defaultGrayOf = (samples: number) => {
  const { paints, warnings } = paintsOf({
    pages: [{ content: '0.5 g 0 0 1 1 re f', resources: '/ColorSpace<</DefaultGray[/Separation/S/DeviceGray 100 0 R]>>' }],
    objects: [sharedSampled(100, samples)],
  });
  return [paints.map(shown), warnings.map(warning => [warning.kind, warning.reason])];
};
// [/Separation/S/DeviceGray<<…>>(…)] with a string of `length` bytes, whose tint transform, an exponential function from 0 to 0, paints black. Reading it counts 3,052 + length bytes: 160 for the array, 170, 161 and 170 for its names, 2,135 for the function's dictionary, and 256 and a byte for each byte of the string.
const blackSeparation = (length: number): string => `[/Separation/S/DeviceGray<</FunctionType 2/Domain[0 1]/C0[0]/C1[0]/N 1>>(${'x'.repeat(length)})]`;
const BLACK_SEPARATION = 3052;
// The colours a page paints and the kind and reason of each warning.
const paintedWith = (input: TextPdf) => {
  const { paints, warnings } = paintsOf(input);
  return [paints.map(shown), warnings.map(warning => [warning.kind, warning.reason])];
};

// What 0.5 g paints, and the warnings, when DefaultGray, object 100 or given directly, is `blackSeparation(length)`.
const overriddenGrayOf = (length: number, indirect: boolean) =>
  paintedWith({
    pages: [
      {
        content: '0.5 g 0 0 1 1 re f',
        resources: indirect ? '/ColorSpace<</DefaultGray 100 0 R>>' : `/ColorSpace<</DefaultGray${blackSeparation(length)}>>`,
      },
    ],
    objects: indirect ? [{ number: 100, body: blackSeparation(length) }] : [],
  });
// What 0.5 paints, and the warnings, in an ICCBased space whose profile, 4 bytes, is unusable and whose Alternate, object 101, is `blackSeparation(length)`.
const alternateOf = (length: number) =>
  paintedWith({
    pages: [{ content: '/P cs 0.5 sc 0 0 1 1 re f', resources: '/ColorSpace<</P[/ICCBased 100 0 R]>>' }],
    objects: [
      { number: 100, body: streamBody('/N 1/Alternate 101 0 R', '0000') },
      { number: 101, body: blackSeparation(length) },
    ],
  });
const REFUSED: RenderColourWarning = {
  kind: 'colour-space-unreadable',
  detail: 'the colour space counts more than 16777216 bytes',
  reason: 'color-space-bytes',
};

// What the resolver keeps counted after resolving `space` against no resources, in a document whose object 12 is the name DeviceRGB.
const keptAfterNaming = (space: PdfObject): number =>
  inOperation(() => {
    const internals = internalsOf(loadDocument(textPdfBytes({ pages: [{ content: '' }], objects: [{ number: 12, body: '/DeviceRGB' }] })));
    if (internals === undefined) {
      throw new Error('the document has no internals');
    }
    const colours = new RenderColours(internals);
    colours.resolve(space, undefined);
    return colours.keptBytes;
  });

describe('spaces past the bound', () => {
  const cap = 16 * 1024 * 1024;
  // A sampled tint transform counted as its function object, 3,072 bytes, its dictionary with a Filter, FUNCTION_DICTIONARY + 241 bytes, and its samples.
  const tint = 3072 + FUNCTION_DICTIONARY + 241;

  it('keeps a space that counts 16 MiB and refuses one that counts a byte more, or whose lookup alone does, as unreadable', () => {
    // An Indexed space whose lookup stream decodes to 16 MiB counts more than 16 MiB with its array and the stream's dictionary.
    const indexed = paintsOf({
      pages: [{ content: '/I cs 0 sc 0 0 1 1 re f', resources: '/ColorSpace<</I[/Indexed/DeviceRGB 0 100 0 R]>>' }],
      objects: [zeroStream(100, '', cap)],
    });
    expect([
      separationOf(cap - tint),
      separationOf(cap - tint + 1),
      { shown: indexed.paints.map(shown), warnings: indexed.warnings, bytes: indexed.colours.keptBytes },
    ]).toStrictEqual([
      {
        shown: [
          [0, 0, 0],
          [0, 0, 0],
        ],
        warnings: [],
        bytes: cap,
      },
      { shown: ['unreadable', 'unreadable'], warnings: [REFUSED], bytes: 0 },
      { shown: ['unreadable'], warnings: [REFUSED], bytes: 0 },
    ]);
  });

  it('stops building a tint transform at the function whose samples take what it has read past 16 MiB', () => {
    // A stitching function of 30 sampled functions of 4 MiB each: what the space has read passes 16 MiB with the samples of the fourth. A function whose samples decode to more than maxDecodedBytes, 16 MiB, ends the operation when it is decoded: as the fifth it is never decoded, and as the fourth it is.
    const quarter = 4 * 1024 * 1024;
    const resolvedWith = (oversized: number) =>
      paintsOf({
        pages: [{ content: '/S cs 0 sc 0 0 1 1 re f', resources: '/ColorSpace<</S[/Separation/S/DeviceGray 100 0 R]>>' }],
        objects: [
          {
            number: 100,
            body: `<</FunctionType 3/Domain[0 1]/Functions[${Array.from({ length: 30 }, (_, index) => `${String(101 + index)} 0 R`).join(' ')}]/Bounds[${Array.from({ length: 29 }, (_, index) => String((index + 1) / 30)).join(' ')}]/Encode[${numbers(60, 0)}]>>`,
          },
          ...Array.from({ length: 30 }, (_, index) => sharedSampled(101 + index, index === oversized ? cap + 1 : quarter)),
        ],
      });
    const fifth = resolvedWith(4);
    expect([fifth.paints.map(shown), fifth.warnings, fifth.colours.keptBytes]).toStrictEqual([['unreadable'], [REFUSED], 0]);
    expect(() => resolvedWith(3)).toThrow(expect.objectContaining({ reason: 'max-decoded-bytes' }));
    expect(() => resolvedWith(3)).toThrow(ResourceLimitError);
  });

  it('stops building a space at the stream whose data takes what it has read past 16 MiB, before reading its Alternate', () => {
    // An ICCBased space whose profile stream decodes to 16 MiB of zeros, which is no profile, falls back to its Alternate, an Indexed space whose lookup decodes to more than maxDecodedBytes and ends the operation when it is decoded; with a profile stream of 1,000 zeros it is.
    const resolvedWith = (profile: number) =>
      paintsOf({
        pages: [{ content: '/P cs 0 0 0 sc 0 0 1 1 re f', resources: '/ColorSpace<</P[/ICCBased 100 0 R]>>' }],
        objects: [zeroStream(100, '/N 3/Alternate[/Indexed/DeviceRGB 0 101 0 R]', profile), zeroStream(101, '', cap + 1)],
      });
    const refused = resolvedWith(cap);
    expect([refused.paints.map(shown), refused.warnings, refused.colours.keptBytes]).toStrictEqual([['unreadable'], [REFUSED], 0]);
    expect(() => resolvedWith(1000)).toThrow(expect.objectContaining({ reason: 'max-decoded-bytes' }));
  });

  it('drops the kept spaces as soon as they and the space being built count more than 16 MiB, though that space is then refused', () => {
    // A counts 8 MiB and is kept; B, which counts a byte more than 16 MiB, drops A while it is built, so that nothing is kept once B is refused, where A or B counting 8 MiB less keeps A.
    const keptAfter = (second: number): number =>
      paintsOf({
        pages: [
          {
            content: '/A cs 0 sc 0 0 1 1 re f /B cs 0 sc 0 0 1 1 re f',
            resources: '/ColorSpace<</A[/Separation/A/DeviceGray 100 0 R]/B[/Separation/B/DeviceGray 101 0 R]>>',
          },
        ],
        objects: [sharedSampled(100, cap / 2 - tint), sharedSampled(101, second)],
      }).colours.keptBytes;
    expect([keptAfter(cap - tint + 1), keptAfter(cap / 2 - tint - 4096)]).toStrictEqual([0, cap / 2 + (cap / 2 - 4096)]);
  });

  it('keeps a space that its own reading counts past the bound under its key, so that resolving it again reads none of it', () => {
    // Object 12 is an array of one string of 16 MiB, counted at 160 bytes for the array, 256 for the string and a byte for each of its bytes: 16,777,632 bytes. The document's parsed array, which its cache serves to every read, counts each read of its items, which counting it reads once.
    const outcome = inOperation(() => {
      const internals = internalsOf(
        loadDocument(textPdfBytes({ pages: [{ content: '' }], objects: [{ number: 12, body: `[(${'x'.repeat(16 * 1024 * 1024)})]` }] })),
      );
      if (internals === undefined) {
        throw new Error('the document has no internals');
      }
      const space = internals.objects.deref(pdfReference(12, 0));
      if (space?.kind !== 'array') {
        throw new Error('object 12 is not an array');
      }
      const { items } = space;
      let reads = 0;
      Object.defineProperty(space, 'items', {
        get: () => {
          reads++;
          return items;
        },
      });
      const colours = new RenderColours(internals);
      const first = colours.resolve(pdfReference(12, 0), undefined).kind;
      const readsAfterFirst = reads;
      const second = colours.resolve(pdfReference(12, 0), undefined).kind;
      return { kinds: [first, second], reads: [readsAfterFirst, reads], warnings: colours.warnings };
    });
    expect(outcome).toStrictEqual({ kinds: ['unreadable', 'unreadable'], reads: [1, 1], warnings: [REFUSED] });
  });

  it('counts a space read through a reference to a name at the name object it read', () => {
    // Object 12 is the name DeviceRGB, counted at 160 bytes and a byte for each of its 9 bytes; the same name given directly reads no object.
    expect([keptAfterNaming(pdfReference(12, 0)), keptAfterNaming(pdfName('DeviceRGB'))]).toStrictEqual([169, 0]);
  });

  it('ignores a Default space, indirect or direct, whose own object takes what reading it counts past the bound, so that the device space converts', () => {
    const ignored = [
      [[128, 128, 128]],
      [
        ['colour-space-unreadable', 'color-space-bytes'],
        ['default-space-unusable', undefined],
      ],
    ];
    expect([
      overriddenGrayOf(cap - BLACK_SEPARATION, true),
      overriddenGrayOf(cap - BLACK_SEPARATION + 1, true),
      overriddenGrayOf(cap - BLACK_SEPARATION + 1, false),
    ]).toStrictEqual([[[[0, 0, 0]], []], ignored, ignored]);
  });

  it('converts an ICCBased space whose profile cannot be used through the device space when reading its Alternate takes what it counts past the bound', () => {
    // The space [/ICCBased 100 0 R] counts ICC_SPACE bytes, its profile stream's dictionary of N, Alternate and Length 1,040 bytes and its 4 bytes of data, which are no profile, before its Alternate, object 101, is read.
    const before = ICC_SPACE + 352 + 3 * 64 + (1 + 9 + 6) + 3 * 160 + 4;
    expect([alternateOf(cap - before - BLACK_SEPARATION), alternateOf(cap - before - BLACK_SEPARATION + 1)]).toStrictEqual([
      [[[0, 0, 0]], [['icc-profile-unusable', 'truncated']]],
      [
        [[128, 128, 128]],
        [
          ['icc-profile-unusable', 'truncated'],
          ['colour-space-unreadable', 'color-space-bytes'],
        ],
      ],
    ]);
  });

  it('takes what a refused Alternate read out of the count of the space around it, so that the Indexed space holding it is not refused and paints its lookup', () => {
    // The outer ICCBased space, N 1 with no usable profile, converts through its Alternate, an Indexed space over an ICCBased base of N 3, also with no usable profile, whose own Alternate counts more than 16 MiB and is refused: the base converts as DeviceRGB, and entry 0 of the lookup, ff 00 00, paints red.
    // Were the refused Alternate's bytes left in the count, the Indexed space would pass the bound as well and be refused, and the outer space would convert 0 as DeviceGray, black.
    expect(
      paintedWith({
        pages: [{ content: '/P cs 0 sc 0 0 1 1 re f', resources: '/ColorSpace<</P[/ICCBased 110 0 R]>>' }],
        objects: [
          { number: 110, body: streamBody('/N 1/Alternate 111 0 R', '0000') },
          { number: 111, body: '[/Indexed 100 0 R 0 102 0 R]' },
          { number: 100, body: '[/ICCBased 103 0 R]' },
          { number: 103, body: streamBody('/N 3/Alternate 101 0 R', '0000') },
          { number: 101, body: blackSeparation(cap + 1) },
          { number: 102, body: streamBody('', '\u00ff\u0000\u0000') },
        ],
      }),
    ).toStrictEqual([
      [[255, 0, 0]],
      [
        ['icc-profile-unusable', 'truncated'],
        ['colour-space-unreadable', 'color-space-bytes'],
      ],
    ]);
  });

  it('refuses a Default space past the bound alone, so that the device space ignores it', () => {
    // DefaultGray is a Separation space whose sampled tint transform, all zeros, paints black: counted at 16 MiB it is used, and a byte more it is refused and 0.5 g paints sRGB grey.
    expect([defaultGrayOf(cap - tint), defaultGrayOf(cap - tint + 1)]).toStrictEqual([
      [[[0, 0, 0]], []],
      [
        [[128, 128, 128]],
        [
          ['colour-space-unreadable', 'color-space-bytes'],
          ['default-space-unusable', undefined],
        ],
      ],
    ]);
  });
});

// A PDF object as the sweep below builds it, written by `written` and walked by `estimate`, apart from the code under test.
type Model =
  | { readonly kind: 'number'; readonly value: number }
  | { readonly kind: 'name'; readonly value: string }
  | { readonly kind: 'string'; readonly bytes: Uint8Array }
  | { readonly kind: 'array'; readonly items: ReadonlyArray<Model> }
  | { readonly kind: 'dictionary'; readonly entries: ReadonlyArray<readonly [string, Model]>; readonly data?: Uint8Array }
  | { readonly kind: 'reference'; readonly number: number };
const num = (value: number): Model => ({ kind: 'number', value });
const nm = (value: string): Model => ({ kind: 'name', value });
const arr = (...items: ReadonlyArray<Model>): Model => ({ kind: 'array', items });
const ref = (number: number): Model => ({ kind: 'reference', number });
const dict = (entries: ReadonlyArray<readonly [string, Model]>, data?: Uint8Array): Model =>
  data === undefined ? { kind: 'dictionary', entries } : { kind: 'dictionary', entries, data };
const repeated = (count: number, value: number): Array<Model> => Array.from({ length: count }, () => num(value));
const written = (model: Model): string => {
  switch (model.kind) {
    case 'number':
      return String(model.value);
    case 'name':
      return `/${model.value}`;
    case 'string':
      return `<${hex(model.bytes)}>`;
    case 'array':
      return `[${model.items.map(written).join(' ')}]`;
    case 'reference':
      return `${String(model.number)} 0 R`;
    case 'dictionary': {
      const entries = model.entries.map(([key, value]) => `/${key} ${written(value)}`).join('');
      return model.data === undefined ? `<<${entries}>>` : streamBody(`${entries}/Filter/FlateDecode`, latin1Text(deflateZlib(model.data)));
    }
  }
};
// The samples of each curv tag an ICC profile holds, at 2 bytes each, once for each offset and size its tag records name (ICC.1:2022, 7.3.1 and 10.6).
const curveSamples = (data: Uint8Array): number => {
  if (data.length < 132 || latin1Text(data.subarray(36, 40)) !== 'acsp') {
    return 0;
  }
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const elements = new Set<string>();
  let bytes = 0;
  for (let index = 0; index < view.getUint32(128); index++) {
    const offset = view.getUint32(136 + index * 12);
    const element = `${String(offset)}:${String(view.getUint32(140 + index * 12))}`;
    if (!elements.has(element) && latin1Text(data.subarray(offset, offset + 4)) === 'curv') {
      elements.add(element);
      bytes += 2 * view.getUint32(offset + 8);
    }
  }
  return bytes;
};
// An estimate of what holding `model` takes, apart from how the code under test holds it: 8 bytes for each number and each array entry and dictionary value, a byte for each byte of a name, string or key, the decoded bytes of each stream and the samples of each curve an ICC profile in it holds, each indirect object walked once except an array a dictionary names, walked once for each dictionary naming it, as each function built from one copies its arrays.
const estimate = (model: Model, objects: ReadonlyMap<number, Model>, walked: Set<number>): number => {
  switch (model.kind) {
    case 'number':
      return 8;
    case 'name':
      return model.value.length;
    case 'string':
      return model.bytes.length;
    case 'array':
      return model.items.reduce((sum, item) => sum + 8 + estimate(item, objects, walked), 0);
    case 'reference': {
      const target = objects.get(model.number);
      if (target === undefined || walked.has(model.number)) {
        return 0;
      }
      walked.add(model.number);
      return estimate(target, objects, walked);
    }
    case 'dictionary':
      return model.entries.reduce(
        (sum, [key, value]) => {
          const target = value.kind === 'reference' ? objects.get(value.number) : undefined;
          return sum + key.length + 8 + estimate(target?.kind === 'array' ? target : value, objects, walked);
        },
        (model.data?.length ?? 0) + (model.data === undefined ? 0 : curveSamples(model.data)),
      );
  }
};
interface Shape {
  readonly name: string;
  readonly spaces: ReadonlyArray<readonly [string, Model]>;
  readonly objects: ReadonlyMap<number, Model>;
  readonly content: string;
}
const separation = (name: string, transform: Model): Model => arr(nm('Separation'), nm(name), nm('DeviceGray'), transform);
const exponential = (outputs: number): Model =>
  dict([
    ['FunctionType', num(2)],
    ['Domain', arr(num(0), num(1))],
    ['C0', arr(...repeated(outputs, 0))],
    ['C1', arr(...repeated(outputs, 1))],
    ['N', num(1)],
  ]);
const stitching = (functions: ReadonlyArray<Model>): Model =>
  dict([
    ['FunctionType', num(3)],
    ['Domain', arr(num(0), num(1))],
    ['Functions', arr(...functions)],
    ['Bounds', arr(...functions.slice(1).map((_, index) => num((index + 1) / functions.length)))],
    ['Encode', arr(...functions.flatMap(() => [num(0), num(1)]))],
  ]);
const calculator = (inputs: number, program: string): Model =>
  dict(
    [
      ['FunctionType', num(4)],
      ['Domain', arr(...repeated(2 * inputs, 1))],
      ['Range', arr(num(0), num(1))],
    ],
    new TextEncoder().encode(program),
  );
const colorants = (count: number): Model => arr(...Array.from({ length: count }, (_, index) => nm(`C${String(index)}`)));
const iccObject = (bytes: Uint8Array, components: number, alternate?: Model): Model =>
  dict(
    alternate === undefined
      ? [['N', num(components)]]
      : [
          ['N', num(components)],
          ['Alternate', alternate],
        ],
    bytes,
  );
const brokenProfile = new Uint8Array(480).fill(0x55);
// An RGB matrix and TRC profile whose rTRC, gTRC, bTRC and kTRC name one curv of `samples` samples.
const sharedCurveProfile = (samples: number): Uint8Array => {
  const curve = sampledCurveTag(Array.from({ length: samples }, (_, index) => Math.round((index * 0xff_ff) / (samples - 1))));
  const colorants: ReadonlyArray<readonly [string, Uint8Array]> = [
    ['rXYZ', xyzTag([0.4361, 0.2225, 0.0139])],
    ['gXYZ', xyzTag([0.3851, 0.7169, 0.0971])],
    ['bXYZ', xyzTag([0.1431, 0.0606, 0.7141])],
    ['wtpt', xyzTag([0.9642, 1, 0.8249])],
  ];
  const start = 132 + 8 * 12;
  const curveOffset = start + 4 * 20;
  return rawIccProfileBytes({
    profileClass: 'mntr',
    colorSpace: 'RGB ',
    pcs: 'XYZ ',
    length: curveOffset + curve.length,
    tags: [
      ...colorants.map(([signature], index) => ({ signature, offset: start + index * 20, size: 20 })),
      ...['rTRC', 'gTRC', 'bTRC', 'kTRC'].map(signature => ({ signature, offset: curveOffset, size: curve.length })),
    ],
    data: [...colorants.map(([, data], index): readonly [number, Uint8Array] => [start + index * 20, data]), [curveOffset, curve]],
  });
};
// Each space painted once in the order given, a Default space instead by a paint of its family.
const painted = (spaces: ReadonlyArray<readonly [string, Model]>): string =>
  spaces.map(([name]) => (name === 'DefaultCMYK' ? '0 0 0 1 k 0 0 1 1 re f' : `/${name} cs 0 0 1 1 re f`)).join(' ');
const shape = (name: string, spaces: ReadonlyArray<readonly [string, Model]>, objects: ReadonlyArray<readonly [number, Model]>): Shape => ({
  name,
  spaces,
  objects: new Map(objects),
  content: painted(spaces),
});
const SHAPES: ReadonlyArray<Shape> = [
  shape(
    'Indexed spaces with lookup streams of 65,536 bytes',
    [0, 1, 2].map(index => [`I${String(index)}`, arr(nm('Indexed'), nm('DeviceRGB'), num(255), ref(100 + index))]),
    [0, 1, 2].map(index => [100 + index, dict([], new Uint8Array(65_536))]),
  ),
  shape(
    'sampled functions with Range and Decode of 2,000 numbers',
    [0, 1].map(index => [`S${String(index)}`, separation(`S${String(index)}`, ref(100 + index))]),
    [0, 1].map(index => [
      100 + index,
      dict(
        [
          ['FunctionType', num(0)],
          ['Domain', arr(num(0), num(1))],
          ['Range', arr(...repeated(2000, 1))],
          ['Size', arr(num(2))],
          ['BitsPerSample', num(1)],
          ['Decode', arr(...repeated(2000, 1))],
        ],
        new Uint8Array(250),
      ),
    ]),
  ),
  shape(
    'exponential functions with C0 and C1 of 5,000 numbers',
    [0, 1].map(index => [`S${String(index)}`, separation(`S${String(index)}`, ref(100 + index))]),
    [0, 1].map(index => [100 + index, exponential(5000)]),
  ),
  shape('a stitching function of 500 subfunctions', [['S', separation('S', ref(100))]], [[100, stitching(Array.from({ length: 500 }, () => exponential(1)))]]),
  shape(
    'a stitching function of 50 subfunctions naming one C0 and one C1 of 1,000 numbers',
    [['S', separation('S', ref(100))]],
    [
      [
        100,
        stitching(
          Array.from({ length: 50 }, () =>
            dict([
              ['FunctionType', num(2)],
              ['Domain', arr(num(0), num(1))],
              ['C0', ref(101)],
              ['C1', ref(102)],
              ['N', num(1)],
            ]),
          ),
        ),
      ],
      [101, arr(...repeated(1000, 0))],
      [102, arr(...repeated(1000, 1))],
    ],
  ),
  shape(
    'a stitching function of 10 stitching functions of 20',
    [['S', separation('S', ref(100))]],
    [[100, stitching(Array.from({ length: 10 }, () => stitching(Array.from({ length: 20 }, () => exponential(1)))))]],
  ),
  shape('a calculator program of 2,000 words', [['S', separation('S', ref(100))]], [[100, calculator(1, `{${'0 add '.repeat(1000)}}`)]]),
  shape(
    'DeviceN spaces of 2, 32 and 2,000 colorants',
    [
      ['N2', arr(nm('DeviceN'), colorants(2), nm('DeviceGray'), ref(100))],
      ['N32', arr(nm('DeviceN'), colorants(32), nm('DeviceGray'), ref(101))],
      ['N2000', arr(nm('DeviceN'), colorants(2000), nm('DeviceGray'), exponential(1))],
    ],
    [
      [100, calculator(2, '{pop}')],
      [101, calculator(32, `{${'pop '.repeat(31)}}`)],
    ],
  ),
  shape(
    'ICCBased spaces whose profiles name one curve for every TRC tag',
    [0, 1].map(index => [`P${String(index)}`, arr(nm('ICCBased'), ref(100 + index))]),
    [0, 1].map(index => [100 + index, iccObject(sharedCurveProfile(20_000 + index), 3)]),
  ),
  shape(
    'ICCBased spaces sharing one profile',
    ['A', 'B', 'C'].map(name => [name, arr(nm('ICCBased'), ref(100))]),
    [[100, iccObject(displayP3Bytes, 3)]],
  ),
  shape(
    'ICCBased spaces of profiles of their own',
    [0, 1, 2].map(index => [`P${String(index)}`, arr(nm('ICCBased'), ref(100 + index))]),
    [0, 1, 2].map(index => [100 + index, iccObject(displayP3Bytes, 3)]),
  ),
  shape(
    'a Default space and an Alternate space that are not used',
    [
      ['DefaultCMYK', arr(nm('ICCBased'), ref(100))],
      ['B', arr(nm('ICCBased'), ref(101))],
    ],
    [
      [100, iccObject(displayP3Bytes, 3)],
      [101, iccObject(brokenProfile, 3, ref(102))],
      [102, arr(nm('Indexed'), nm('DeviceRGB'), num(255), ref(103))],
      [103, dict([], new Uint8Array(65_536))],
    ],
  ),
];

describe('the bound on what kept spaces hold', () => {
  it('counts at least the estimate of what each shape of space reads', () => {
    // For each shape, the bytes the resolver counts for its kept spaces against the test's own estimate of the numbers, names, strings and stream data they read.
    const rows = SHAPES.map(({ name, spaces, objects, content }) => {
      const { colours } = paintsOf({
        pages: [{ content, resources: `/ColorSpace<<${spaces.map(([key, space]) => `/${key} ${written(space)}`).join('')}>>` }],
        objects: [...objects].map(([number, model]) => ({ number, body: written(model) })),
      });
      const walked = new Set<number>();
      return { name, counted: colours.keptBytes, estimate: spaces.reduce((sum, [, space]) => sum + estimate(space, objects, walked), 0) };
    });
    expect(rows.filter(row => row.counted < row.estimate)).toStrictEqual([]);
  });
});

describe('the built-in profile', () => {
  it('parses without warnings and with the corrected desc tag', () => {
    const profile = defaultCmykProfile();
    expect([
      profile.header.profileClass,
      profile.header.colorSpace,
      profile.header.pcs,
      profile.description,
      profile.copyright,
      profile.warnings,
    ]).toStrictEqual(['input', 'CMYK', 'Lab', 'uCMY', 'CC0', []]);
  });
});

describe('black point compensation', () => {
  // A grid of CMYK colours, 0, 0.3, 0.7 and 1 on each axis.
  const grid = Array.from({ length: 256 }, (_, index) => [0, 1, 2, 3].map(axis => [0, 0.3, 0.7, 1][Math.floor(index / 4 ** axis) % 4] ?? 0));
  const converted = (profile: IccProfile, compensation: boolean): Array<Array<number>> => {
    const transform = createColorTransform({ kind: 'icc', profile }, srgbColorSource().profile, {
      intent: 'relativeColorimetric',
      blackPointCompensation: compensation,
    });
    return grid.map(colour => {
      const output = new Float64Array(3);
      transform.convert(Float64Array.from(colour), output);
      return [...output];
    });
  };

  it('changes nothing for the built-in profile, whose black is sRGB black, and changes FOGRA28L colours', () => {
    const builtIn = defaultCmykProfile();
    const fogra = parseIccProfile(fograBytes);
    expect(converted(builtIn, true)).toStrictEqual(converted(builtIn, false));
    expect(converted(fogra, true)).not.toStrictEqual(converted(fogra, false));
  });
});

// The pixel of entry `index` of a 16-entry lookup whose entry i is i × 17, 255 − i × 17 and 0.
const entry = (index: number): Array<number> => [index * 17, 255 - index * 17, 0, 7];

// An ICCBased profile stream, object 100, of four bytes that are no profile, with `entries` in its dictionary.
const unusableProfile = (entries: string): TestObject => ({ number: 100, body: streamBody(entries, '0000') });

describe('sample rows', () => {
  it('maps samples through Decode before converting them', () => {
    const gray = converter('0 g 0 0 1 1 re f');
    // ISO 32000-1:2008, 8.9.5.2: 1-bit samples with Decode [1 0] are white for 0 and black for 1; 2-bit sample 1 with Decode [0 1] is 1/3, 85.
    expect([row(gray, [1, 0], 1, [0, 1]), row(gray, [0, 1], 2, [1])]).toStrictEqual([
      [
        [255, 255, 255, 7],
        [0, 0, 0, 7],
      ],
      [[85, 85, 85, 7]],
    ]);
  });

  it('maps samples through the default Decode, 0 to 2^n − 1 for an Indexed space and the component ranges otherwise', () => {
    // 8-bit samples 0, 1 and 2 are indices 0, 1 and 2, where Decode [0 hival] would map sample 2 to 2 × 2 / 255, index 0; a DeviceGray sample of 51 is 0.2.
    const indexed = converter('/I cs 0 sc 0 0 1 1 re f', '/ColorSpace<</I[/Indexed/DeviceRGB 2<ff000000ff003366cc>]>>');
    expect(row(indexed, undefined, 8, [0, 1, 2])).toStrictEqual([
      [255, 0, 0, 7],
      [0, 255, 0, 7],
      [51, 102, 204, 7],
    ]);
    expect(row(converter('0 g 0 0 1 1 re f'), undefined, 8, [51])).toStrictEqual([[51, 51, 51, 7]]);
  });

  it('maps 1, 2 and 4-bit Indexed samples through the default Decode, 0 to 2^n − 1', () => {
    // 16 entries, entry i being i × 17, 255 − i × 17 and 0; Decode [0 2^n] would map 1-bit sample 1 to index 2, 2-bit sample 2 to 3 and 4-bit sample 8 to 9.
    const lookup = Array.from(
      { length: 16 },
      (_, entry) => `${(entry * 17).toString(16).padStart(2, '0')}${(255 - entry * 17).toString(16).padStart(2, '0')}00`,
    ).join('');
    const indexed = converter('/I cs 0 sc 0 0 1 1 re f', `/ColorSpace<</I[/Indexed/DeviceRGB 15<${lookup}>]>>`);
    expect([row(indexed, undefined, 1, [0, 1]), row(indexed, undefined, 2, [1, 2, 3]), row(indexed, undefined, 4, [7, 8, 15])]).toStrictEqual([
      [entry(0), entry(1)],
      [entry(1), entry(2), entry(3)],
      [entry(7), entry(8), entry(15)],
    ]);
  });

  it('maps Indexed samples through a Decode given for them rather than the default', () => {
    // Decode [3 0] at 2 bits maps samples 0, 1 and 3 to indices 3, 2 and 0, where the default would keep them.
    const indexed = converter('/I cs 0 sc 0 0 1 1 re f', '/ColorSpace<</I[/Indexed/DeviceRGB 3<ff000000ff000000ff3366cc>]>>');
    expect(row(indexed, [3, 0], 2, [0, 1, 3])).toStrictEqual([
      [51, 102, 204, 7],
      [0, 0, 255, 7],
      [255, 0, 0, 7],
    ]);
  });

  it('reads Indexed samples as indices', () => {
    const indexed = converter('/I cs 0 sc 0 0 1 1 re f', '/ColorSpace<</I[/Indexed/DeviceRGB 2<ff000000ff003366cc>]>>');
    expect(row(indexed, [0, 3], 2, [2, 0, 3])).toStrictEqual([
      [51, 102, 204, 7],
      [255, 0, 0, 7],
      [51, 102, 204, 7],
    ]);
  });

  describe('row cache slots', () => {
    it.each([
      [undefined, 65_536],
      [0, 64],
      [32, 64],
      [33, 128],
      [64, 128],
      [65, 256],
      [32_767, 65_536],
      [32_768, 65_536],
      [1e9, 65_536],
    ])('keeps a cache of the power of two at least twice %s pixels, from 64 to 65,536 slots: %s', (pixels, slots) => {
      expect(rowCacheSlots(pixels)).toBe(slots);
    });

    it('converts alike through the smallest and the largest cache, calling beforeConversion before each colour it converts and not for a colour its cache holds', () => {
      const space = converter('1 0 0 rg 0 0 1 1 re f');
      // 200 distinct colours, each twice in a row, so that a cache of 64 slots must convert some again on the second pass while one of 65,536 need not.
      const colours = Array.from({ length: 200 }, (_, index) => [index, (index * 7) % 256, 255 - index]);
      const samples = Uint8Array.from([...colours, ...colours].flat());
      const run = (pixels: number | undefined) => {
        let conversions = 0;
        const output = new Uint8Array((samples.length / 3) * 4);
        space.rows(undefined, 8, pixels)(samples, output, samples.length / 3, () => {
          conversions++;
        });
        return { output: [...output], conversions };
      };
      const small = run(1);
      const large = run(undefined);
      expect(small.output).toStrictEqual(large.output);
      expect(large.conversions).toBeLessThan(small.conversions);
      expect(small.conversions).toBeLessThanOrEqual(400);
      const repeated = Uint8Array.from([10, 20, 30, 10, 20, 30, 10, 20, 30]);
      let once = 0;
      space.rows(undefined, 8, 1)(repeated, new Uint8Array(12), 3, () => {
        once++;
      });
      expect(once).toBe(1);
    });
  });

  describe('readsIndices', () => {
    const INDEXED = '[/Indexed/DeviceRGB 1<ff000000ff00>]';
    const indexedAlternate = '/N 1/Alternate[/Indexed/DeviceRGB 1<ff000000ff00>]';

    it.each([
      ['an Indexed space named directly', converter('/I cs 0 sc 0 0 1 1 re f', `/ColorSpace<</I${INDEXED}>>`)],
      ['an Indexed space as DefaultGray', converter('0 g 0 0 1 1 re f', `/ColorSpace<</DefaultGray${INDEXED}>>`)],
      [
        'the Indexed Alternate of an ICCBased space whose profile is unusable',
        converter('/C cs 0 sc 0 0 1 1 re f', '/ColorSpace<</C[/ICCBased 100 0 R]>>', [unusableProfile(indexedAlternate)]),
      ],
    ])('is true for %s, whose default Decode is 0 to 2^n − 1', (_, space) => {
      expect(space.readsIndices).toBe(true);
      // 2-bit sample 1 is index 1, green, where a component value would map to 1/3 of the range.
      expect(row(space, undefined, 2, [0, 1])).toStrictEqual([
        [255, 0, 0, 7],
        [0, 255, 0, 7],
      ]);
    });

    it.each([
      ['DeviceRGB', converter('1 0 0 rg 0 0 1 1 re f')],
      ['an ICCBased RGB space', converter('/C cs 1 0 0 sc 0 0 1 1 re f', '/ColorSpace<</C[/ICCBased 100 0 R]>>', [iccStream(100, 3, displayP3Bytes)])],
      ['a Separation space', converter('/S cs 1 sc 0 0 1 1 re f', `/ColorSpace<</S${MAGENTA}>>`)],
      [
        'the Alternate of an ICCBased space whose profile is unusable, when it is not Indexed',
        converter('/C cs 0 sc 0 0 1 1 re f', '/ColorSpace<</C[/ICCBased 100 0 R]>>', [unusableProfile('/N 1/Alternate/DeviceGray')]),
      ],
    ])('is false for %s', (_, space) => {
      expect(space.readsIndices).toBe(false);
    });
  });

  it('converts CMYK samples as paints of the same colour are converted', () => {
    const cmyk = converter(`${C1} k 0 0 1 1 re f`);
    // 77 153 26 13 are 0.302 0.6 0.102 0.051; the samples repeat, so the second comes from the cache.
    const samples = [77, 153, 26, 13, 255, 0, 0, 0, 77, 153, 26, 13];
    const exact = (offset: number): Array<number> => [...rgb(cmyk.toSrgb(samples.slice(offset, offset + 4).map(sample => sample / 255))), 7];
    expect(row(cmyk, [0, 1, 0, 1, 0, 1, 0, 1], 8, samples)).toStrictEqual([exact(0), exact(4), exact(8)]);
  });

  it('converts samples that share a cache slot each as itself', () => {
    const rgbSpace = converter('0 0 0 rg 0 0 1 1 re f');
    // Two RGB colours whose keys red × 65,536 + green × 256 + blue fall in one of the 65,536 slots, found by search.
    const first = 0x12_34_56;
    let second = first + 1;
    while (slot(second) !== slot(first)) {
      second++;
    }
    const samples = [first, second, first].flatMap(key => [(key >> 16) & 0xff, (key >> 8) & 0xff, key & 0xff]);
    expect(row(rgbSpace, [0, 1, 0, 1, 0, 1], 8, samples)).toStrictEqual(
      [first, second, first].map(key => [(key >> 16) & 0xff, (key >> 8) & 0xff, key & 0xff, 7]),
    );
  });

  it('converts DeviceN samples of more than four components', () => {
    // Five tints whose function outputs the last three as RGB.
    const space = converter('/N cs 0 0 0 0 0 sc 0 0 1 1 re f', '/ColorSpace<</N[/DeviceN[/A/B/C/D/E]/DeviceRGB 100 0 R]>>', [
      { number: 100, body: streamBody('/FunctionType 4/Domain[0 1 0 1 0 1 0 1 0 1]/Range[0 1 0 1 0 1]', '{5 -2 roll pop pop}') },
    ]);
    expect(row(space, [0, 1, 0, 1, 0, 1, 0, 1, 0, 1], 8, [9, 9, 51, 102, 153])).toStrictEqual([[51, 102, 153, 7]]);
  });

  it('converts a first all-zero CMYK pixel and keys that a base of 255 would join, each as itself', () => {
    // 0 0 1 0 and 0 0 0 255 are one key in base 255 but not in base 256; a cache started at colour 0 would take the zero pixel's slot as black.
    const cmyk = converter(`${C1} k 0 0 1 1 re f`);
    const samples = [0, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 255];
    const exact = [0, 4, 8].map(offset => [...rgb(cmyk.toSrgb(samples.slice(offset, offset + 4).map(sample => sample / 255))), 7]);
    expect(row(cmyk, [0, 1, 0, 1, 0, 1, 0, 1], 8, samples)).toStrictEqual(exact);
  });

  it('reads a sample above 2^n − 1 as 2^n − 1', () => {
    expect(row(converter('0 g 0 0 1 1 re f'), [0, 1], 1, [2, 3])).toStrictEqual([
      [255, 255, 255, 7],
      [255, 255, 255, 7],
    ]);
  });

  it('refuses a pixel count, bit depth or Decode it cannot use', () => {
    const gray = converter('0 g 0 0 1 1 re f');
    for (const pixels of [-1, Number.NaN, 1.5]) {
      expect(() => {
        gray.rows([0, 1], 8)(new Uint8Array(4), new Uint8Array(16), pixels);
      }).toThrow(InvalidArgumentError);
    }
    for (const [decode, bits] of [
      [[0, 1], 3],
      [[0, 1, 0, 1], 8],
      [[0, Number.NaN], 8],
    ] as const) {
      expect(() => gray.rows(decode, bits)).toThrow(InvalidArgumentError);
    }
  });

  it('refuses buffers too short for the pixels', () => {
    const gray = converter('0 g 0 0 1 1 re f');
    const convert = gray.rows([0, 1], 8);
    expect(() => {
      convert(new Uint8Array(2), new Uint8Array(12), 3);
    }).toThrow(InvalidArgumentError);
    expect(() => {
      convert(new Uint8Array(3), new Uint8Array(8), 3);
    }).toThrow(InvalidArgumentError);
  });

  describe('properties', () => {
    it('converts every CMYK and RGB sample row as the paints of its colours convert', async () => {
      const cmyk = converter(`${C1} k 0 0 1 1 re f`, '', []);
      const p3 = converter('/P cs 0 0 0 sc 0 0 1 1 re f', '/ColorSpace<</P[/ICCBased 100 0 R]>>', [iccStream(100, 3, displayP3Bytes)]);
      const byte = fc.integer({ min: 0, max: 255 });
      await fc.assert(
        fc.property(fc.array(fc.tuple(byte, byte, byte, byte), { minLength: 1, maxLength: 16 }), pixels => {
          for (const [space, width] of [
            [cmyk, 4],
            [p3, 3],
          ] as const) {
            const samples = pixels.flatMap(pixel => pixel.slice(0, width));
            const expected = pixels.map(pixel => [...rgb(space.toSrgb(pixel.slice(0, width).map(sample => sample / 255))), 7]);
            expect(row(space, Array.from({ length: width }, () => [0, 1]).flat(), 8, samples)).toStrictEqual(expected);
          }
        }),
      );
    });
  });
});

// The sRGB levels a profile gives a colour under the options the resolver converts with, each channel rounded to the nearest level.
const through = (profile: IccProfile, colour: ReadonlyArray<number>): Array<number> => {
  const transform = createColorTransform({ kind: 'icc', profile }, srgbColorSource().profile, {
    intent: 'relativeColorimetric',
    blackPointCompensation: true,
  });
  const output = new Float64Array(3);
  transform.convert(Float64Array.from(colour), output);
  return [...output].map(value => Math.round(value * 255));
};

describe('options', () => {
  const fogra = parseIccProfile(fograBytes);
  const synthetic = parseIccProfile(syntheticBytes);
  const fograStream = iccStream(100, 4, fograBytes);
  const syntheticStream = iccStream(101, 4, syntheticBytes);
  const grayStream = iccStream(103, 1, iccProfileBytes({ profileClass: 'mntr', colorSpace: 'GRAY', pcs: 'XYZ ', tags: [['kTRC', gammaCurveTag(1.8)]] }));
  const p3Stream = iccStream(102, 3, displayP3Bytes);
  const cmyk = [0.3, 0.6, 0.1, 0.05];
  const expectedFogra = through(fogra, cmyk);
  const expectedSynthetic = through(synthetic, cmyk);
  const expectedBuiltIn = through(defaultCmykProfile(), cmyk);
  const paintC1 = `${C1} k 0 0 1 1 re f`;
  // DeviceCMYK, DeviceRGB and DeviceGray fills.
  const allFamilies = `${paintC1} 0.2 0.4 0.6 rg 0 0 1 1 re f 0.2 g 0 0 1 1 re f`;
  const p3Colour = through(parseIccProfile(displayP3Bytes), [0.2, 0.4, 0.6]);
  const unconverted = [
    [51, 102, 153],
    [51, 51, 51],
  ];

  it('picks a DeviceCMYK value the three profiles convert to three different colours', () => {
    expect(new Set([expectedFogra, expectedSynthetic, expectedBuiltIn].map(colour => colour.join(' '))).size).toBe(3);
  });

  it('converts DeviceCMYK through the output intent, else the given profile, else the built-in profile', () => {
    const objects = [fograStream, syntheticStream];
    expect([
      fills(paintC1, '', objects, outputIntents(['GTS_PDFX', 100]), { defaultCmykProfile: synthetic }),
      fills(paintC1, '', objects, outputIntents(['GTS_PDFX', 101]), { defaultCmykProfile: fogra }),
      fills(paintC1, '', objects, outputIntents(['GTS_PDFX', 100]), { outputIntent: 'honour', defaultCmykProfile: synthetic }),
      fills(paintC1, '', [], '', { defaultCmykProfile: synthetic }),
      fills(paintC1, '', [], '', { defaultCmykProfile: fogra }),
      fills(paintC1, '', [], '', {}),
    ]).toStrictEqual([[expectedFogra], [expectedSynthetic], [expectedFogra], [expectedSynthetic], [expectedFogra], [expectedBuiltIn]]);
  });

  it('converts DeviceCMYK through DefaultCMYK before the output intent and the given profile', () => {
    expect(
      fills(paintC1, '/ColorSpace<</DefaultCMYK[/ICCBased 101 0 R]>>', [fograStream, syntheticStream], outputIntents(['GTS_PDFX', 100]), {
        defaultCmykProfile: fogra,
      }),
    ).toStrictEqual([expectedSynthetic]);
    expect(fills(paintC1, '/ColorSpace<</DefaultCMYK[/ICCBased 101 0 R]>>', [syntheticStream], '', { defaultCmykProfile: fogra })).toStrictEqual([
      expectedSynthetic,
    ]);
  });

  it('honours an RGB and a Gray output intent by default, and reads none for any device family when it is ignored', () => {
    const objects = [fograStream, p3Stream, grayStream];
    const ignored = { outputIntent: 'ignore' } as const;
    expect(fills('0.2 0.4 0.6 rg 0 0 1 1 re f', '', objects, outputIntents(['GTS_PDFX', 102]))).toStrictEqual([p3Colour]);
    expect(p3Colour).not.toStrictEqual(unconverted[0]);
    // The Gray intent's gamma 1.8 profile gives 95 for 0.3, as above, so it moves 0.2 off the 51 of an unconverted grey.
    expect(fills('0.2 g 0 0 1 1 re f', '', objects, outputIntents(['GTS_PDFX', 103]))).not.toStrictEqual([unconverted[1]]);
    expect(fills(allFamilies, '', objects, outputIntents(['GTS_PDFX', 100]), ignored)).toStrictEqual([expectedBuiltIn, ...unconverted]);
    expect(fills(allFamilies, '', objects, outputIntents(['GTS_PDFX', 102]), ignored)).toStrictEqual([expectedBuiltIn, ...unconverted]);
    expect(fills(allFamilies, '', objects, outputIntents(['GTS_PDFX', 103]), ignored)).toStrictEqual([expectedBuiltIn, ...unconverted]);
    expect(fills(allFamilies, '', objects, outputIntents(['GTS_PDFX', 100]), { ...ignored, defaultCmykProfile: synthetic })).toStrictEqual([
      expectedSynthetic,
      ...unconverted,
    ]);
  });

  it('gives no output intent warning when the output intent is ignored, however damaged it is', () => {
    const objects = [{ number: 100, body: streamBody('/N 4', 'not a profile') }];
    const catalog = outputIntents(['GTS_PDFX', 100]);
    const honoured = paintsOf({ pages: [{ content: allFamilies }], objects, catalog });
    const ignored = paintsOf({ pages: [{ content: allFamilies }], objects, catalog }, { outputIntent: 'ignore' });
    expect([honoured.warnings.map(warning => warning.kind), ignored.warnings, ignored.paints.map(shown)]).toStrictEqual([
      ['output-intent-unusable'],
      [],
      [expectedBuiltIn, ...unconverted],
    ]);
  });

  it('throws what building a transform from a given profile that cannot convert DeviceCMYK throws', () => {
    const options = { defaultCmykProfile: parseIccProfile(displayP3Bytes) };
    expect(() => paintsOf({ pages: [{ content: paintC1 }] }, options)).toThrow(InvalidProfileError);
    expect(() => paintsOf({ pages: [{ content: paintC1 }] }, options)).toThrow(expect.objectContaining({ reason: 'channel-mismatch' }));
  });
});

// The object numbered `number`, parsed.
const objectAt = (internals: DocumentInternals, number: number): PdfObject => {
  const object = internals.objects.deref(pdfReference(number, 0));
  if (object === undefined) {
    throw new Error('the object is missing');
  }
  return object;
};

describe('chargedFunction', () => {
  // Object 100 is a stitching function of two parts, both the exponential function 101, the second encoded backwards, so that 0.2 gives 0.4 and 0.6 gives 0.8.
  const functionObjects: ReadonlyArray<TestObject> = [
    { number: 100, body: '<</FunctionType 3/Domain[0 1]/Functions[101 0 R 101 0 R]/Bounds[0.5]/Encode[0 1 1 0]>>' },
    { number: 101, body: '<</FunctionType 2/Domain[0 1]/C0[0]/C1[1]/N 1>>' },
  ];
  // Builds `value` from the objects above, each parsed before, and gives what the build charged, the evaluation cost and the outputs at 0.2 and 0.6.
  const built = (
    value: (internals: DocumentInternals) => PdfObject,
  ): { readonly charged: number; readonly cost: number; readonly outputs: Array<Array<number>> } =>
    inOperation(() => {
      const internals = internalsOf(loadDocument(textPdfBytes({ pages: [{ content: '' }], objects: functionObjects })));
      if (internals === undefined) {
        throw new Error('the document has no internals');
      }
      const object = value(internals);
      internals.objects.deref(pdfReference(100, 0));
      internals.objects.deref(pdfReference(101, 0));
      const before = currentMeter().used;
      const { fn, cost } = chargedFunction(internals, object, 4_194_304);
      return { charged: currentMeter().used - before, cost, outputs: [fn([0.2]), fn([0.6])] };
    });

  it('charges a direct function what its object counts before its build, and one evaluation as the content interpreter does', () => {
    // 101 counts 2,135: its dictionary 352; its keys 343, 64 each and their 12, 6, 2, 2 and 1 bytes; and its values 1,440, 160 each for 2, Domain and its 2 numbers, C0 and C1 and a number each, and N. The walk of the evaluation cost charges 1 for its one function object. An evaluation charges 192 and 96 for its one output.
    expect(built(internals => objectAt(internals, 101))).toStrictEqual({
      charged: 2135 + 1,
      cost: 288,
      outputs: [[0.2], [0.6]],
    });
  });

  it('charges an object read through a reference what it counts, and a function object named twice once, since the reader builds it once', () => {
    // 100 counts 2,951: its dictionary 352, its keys 359 and its 14 values 2,240, 160 each for 3, Domain and 2 numbers, Functions and 2 references, Bounds and a number, Encode and 4 numbers; 101 counts 2,135, read once; and the walk of the evaluation cost charges 4, for 100, its 2 subfunctions and 101 once. An evaluation charges 192, 16 for the stitching function and 5 for each of its 2 subfunctions, and 288 − 192 for the costlier one.
    expect(built(() => pdfReference(100, 0))).toStrictEqual({ charged: 2951 + 2135 + 4, cost: 192 + 16 + 10 + 96, outputs: [[0.4], [0.8]] });
  });

  it('charges an array that two subfunctions name as C1 what it counts each time the reader reads it', () => {
    // 100 stitches the exponential functions 101 and 102, which both name the array 103 as C1, so that 0.25 gives 0.5 and 0.75 gives 0.625.
    const objects: ReadonlyArray<TestObject> = [
      { number: 100, body: '<</FunctionType 3/Domain[0 1]/Functions[101 0 R 102 0 R]/Bounds[0.5]/Encode[0 1 0 1]>>' },
      { number: 101, body: '<</FunctionType 2/Domain[0 1]/C0[0]/C1 103 0 R/N 1>>' },
      { number: 102, body: '<</FunctionType 2/Domain[0 1]/C0[0.5]/C1 103 0 R/N 2>>' },
      { number: 103, body: '[1]' },
    ];
    const result = inOperation(() => {
      const internals = internalsOf(loadDocument(textPdfBytes({ pages: [{ content: '' }], objects })));
      if (internals === undefined) {
        throw new Error('the document has no internals');
      }
      for (const { number } of objects) {
        internals.objects.deref(pdfReference(number, 0));
      }
      const before = currentMeter().used;
      const { fn } = chargedFunction(internals, pdfReference(100, 0), 4_194_304);
      return { charged: currentMeter().used - before, outputs: [fn([0.25]), fn([0.75])] };
    });
    // 100 counts 2,951; 101 and 102 1,975 each, 2,135 less the 160 of the array C1 names; and 103, an array and its number, 320 each of the 2 times it is read; and 5 for the walk of the evaluation cost, for 100, its 2 subfunctions, 101 and 102.
    // The function reader charges the second read of the one number of 103 besides, 128 bytes.
    expect(result).toStrictEqual({ charged: 2951 + 2 * 1975 + 2 * 320 + 5 + 128, outputs: [[0.5], [0.625]] });
  });

  it('throws a ParseError for a function object it cannot read', () => {
    expect(() => built(() => pdfReference(999, 0))).toThrow(ParseError);
    expect(() => built(() => pdfReference(999, 0))).toThrow(expect.objectContaining({ offset: 0, reason: undefined }));
  });
});

interface SpaceUse {
  readonly space: PdfObject | undefined;
  readonly resources: PdfDictionaryEntries | undefined;
  readonly components: ReadonlyArray<number>;
}

// Runs `work` in one operation over the fill space of each paint of the page and a resolver of the document, the spaces not yet resolved.
const withUses = <T>(
  input: TextPdf,
  work: (uses: ReadonlyArray<SpaceUse>, colours: RenderColours, internals: DocumentInternals) => T,
  options?: RenderColoursOptions,
): T =>
  inOperation(() => {
    const internals = internalsOf(loadDocument(textPdfBytes(input)));
    if (internals === undefined) {
      throw new Error('the document has no internals');
    }
    const uses: Array<SpaceUse> = [];
    interpretPage(internals, 0, {
      paint: event => {
        const [use] = event.colorSpaces;
        if (use !== undefined) {
          uses.push({ space: use.space, resources: event.resources, components: use.components });
        }
        return undefined;
      },
    });
    return work(uses, new RenderColours(internals, options), internals);
  });

// `use` resolved in `mode` and its colour converted, as sRGB levels or the kind of space that paints no colour.
const shownIn = (colours: RenderColours, mode: ColourMode, use: SpaceUse | undefined): Array<number> | string => {
  colours.mode = mode;
  const space = colours.resolve(use?.space, use?.resources);
  return space.kind === 'colour' ? rgb(space.toSrgb(use?.components ?? [])) : space.kind;
};

// Each fill of `content` resolved in device mode, as `fills` gives them in page mode.
const deviceFills = (content: string, resources = '', objects: ReadonlyArray<TestObject> = [], catalog = ''): Array<Array<number> | string> =>
  withUses({ pages: [{ content, resources }], objects, catalog }, (uses, colours) => uses.map(use => shownIn(colours, 'device-luminosity', use)));

// A gray profile of gamma 1.8, which gives 0.3 as 95.
const grayProfile = iccProfileBytes({ profileClass: 'mntr', colorSpace: 'GRAY', pcs: 'XYZ ', tags: [['kTRC', gammaCurveTag(1.8)]] });

// After `count` Lab spaces resolved in page mode and then in device mode, whether L0 in device mode is the space kept for it in page mode, and whether L0 in page mode still is.
const turns = (count: number): Array<boolean> =>
  withUses(
    {
      pages: [
        {
          content: Array.from({ length: count }, (_, index) => `/L${String(index)} cs 50 0 0 sc 0 0 1 1 re f`).join(' '),
          resources: `/ColorSpace<<${Array.from({ length: count }, (_, index) => `/L${String(index)}[/Lab<</WhitePoint[0.9642 1 0.8249]>>]`).join('')}>>`,
        },
      ],
    },
    (uses, colours) => {
      const [first] = uses;
      colours.mode = 'page';
      const kept = colours.resolve(first?.space, first?.resources);
      for (const mode of ['page', 'device-luminosity'] as const) {
        colours.mode = mode;
        for (const use of uses) {
          colours.resolve(use.space, use.resources);
        }
      }
      colours.mode = 'device-luminosity';
      const device = colours.resolve(first?.space, first?.resources);
      colours.mode = 'page';
      return [device === kept, colours.resolve(first?.space, first?.resources) === kept];
    },
  );

// What converting MAGENTA's first colour again in page mode charges, after 512 colours in page mode and `inDevice` in device mode, its tint transform charging 288 bytes for each colour it converts.
const firstCharge = (inDevice: number): number =>
  withUses({ pages: [{ content: '/A cs 0 sc 0 0 1 1 re f', resources: `/ColorSpace<</A${MAGENTA}>>` }] }, (uses, colours) => {
    const [use] = uses;
    colours.mode = 'page';
    const page = colours.resolve(use?.space, use?.resources);
    colours.mode = 'device-luminosity';
    const device = colours.resolve(use?.space, use?.resources);
    if (page.kind !== 'colour' || device.kind !== 'colour' || page === device) {
      throw new Error('the modes share a space');
    }
    for (let index = 0; index < 512; index++) {
      page.toSrgb([index / 10_000]);
    }
    for (let index = 0; index < inDevice; index++) {
      device.toSrgb([index / 10_000]);
    }
    const before = currentMeter().used;
    page.toSrgb([0]);
    return currentMeter().used - before;
  });

// A DeviceCMYK fill with the operands of sc given.
const cmykFill = (operands: string): string => `/DeviceCMYK cs ${operands} sc 0 0 1 1 re f `;

describe('device mode', () => {
  it('converts device colours without the output intent: grey to equal levels, RGB as written and CMYK by NOTE 3 of 11.5.3', () => {
    // CMYK 0.5 0.2 0.1 0.25 is ((1 − 0.5) × 0.75, 0.8 × 0.75, 0.9 × 0.75) = (0.375, 0.6, 0.675), 95.6 153 172.1 of 255; 1 − min(1, C + K) would give 64 140 166.
    const content = '0.3 g 0 0 1 1 re f 0.3 0.6 0.1 rg 0 0 1 1 re f 0.5 0.2 0.1 0.25 k 0 0 1 1 re f';
    const gray = iccStream(100, 1, grayProfile);
    const p3 = iccStream(101, 3, displayP3Bytes);
    const fogra = iccStream(102, 4, fograBytes);
    expect([gray, p3, fogra].map(intent => fills(content, '', [intent], outputIntents(['GTS_PDFX', intent.number]))[intent.number - 100])).toStrictEqual([
      [95, 95, 95],
      P3_COLOUR,
      fills('0.5 0.2 0.1 0.25 k 0 0 1 1 re f', '', [fogra], outputIntents(['GTS_PDFX', 102]))[0],
    ]);
    expect(fills('0.5 0.2 0.1 0.25 k 0 0 1 1 re f', '', [fogra], outputIntents(['GTS_PDFX', 102]))[0]).not.toStrictEqual([96, 153, 172]);
    expect([gray, p3, fogra].map(intent => deviceFills(content, '', [intent], outputIntents(['GTS_PDFX', intent.number])))).toStrictEqual(
      Array.from({ length: 3 }, () => [
        [77, 77, 77],
        [77, 153, 26],
        [96, 153, 172],
      ]),
    );
  });

  it('converts DeviceCMYK without the built-in profile or the caller profile', () => {
    expect(fills(`${C1} k 0 0 1 1 re f`)).toStrictEqual([C1_BUILT_IN]);
    // (0.7 × 0.95, 0.4 × 0.95, 0.9 × 0.95) = (0.665, 0.38, 0.855): 169.6 96.9 218.0.
    expect(deviceFills(`${C1} k 0 0 1 1 re f`)).toStrictEqual([[170, 97, 218]]);
    const options = { defaultCmykProfile: parseIccProfile(syntheticBytes) };
    expect(
      withUses(
        { pages: [{ content: `${C1} k 0 0 1 1 re f` }] },
        (uses, colours) => [shownIn(colours, 'page', uses[0]), shownIn(colours, 'device-luminosity', uses[0])],
        options,
      ),
    ).toStrictEqual([C1_SYNTHETIC, [170, 97, 218]]);
  });

  it('converts a DeviceCMYK colour of fewer than four components with each component it lacks 0', () => {
    // sc and scn pass the converter the operands they were given. Each prefix of 0.2 0.4 0.6 lacks one more component, which is 0 and not 1: C 0.2 alone is (0.8, 1, 1), and a K of 1 would leave no white.
    expect(deviceFills(['', '0.2', '0.2 0.4', '0.2 0.4 0.6', '0.2 0.4 0.6 0.5'].map(cmykFill).join(''))).toStrictEqual([
      [255, 255, 255],
      [204, 255, 255],
      [204, 153, 255],
      [204, 153, 102],
      [102, 77, 51],
    ]);
  });

  it('clamps each CMYK component to 0 to 1 before it multiplies them', () => {
    // C 2 and K 2 clamp to 1 and give black; multiplied as written, (1 − 2)(1 − 2) would give red 1.
    expect(deviceFills('2 0 0 2 k 0 0 1 1 re f 1.5 -0.5 0.3 rg 0 0 1 1 re f')).toStrictEqual([
      [0, 0, 0],
      [255, 0, 77],
    ]);
  });

  it('converts image samples in the mode their space was resolved in', () => {
    // Samples 128 51 26 64 are C 0.502, M 0.2, Y 0.102 and K 0.251: (0.498 × 0.749, 0.8 × 0.749, 0.898 × 0.749) = 95.1 152.8 171.5.
    const rows = withUses({ pages: [{ content: '0 0 0 1 k 0 0 1 1 re f' }] }, (uses, colours) => {
      colours.mode = 'device-luminosity';
      const device = colours.resolve(uses[0]?.space, uses[0]?.resources);
      colours.mode = 'page';
      return [device, colours.resolve(uses[0]?.space, uses[0]?.resources)];
    });
    const [device, page] = rows;
    if (device?.kind !== 'colour' || page?.kind !== 'colour') {
      throw new Error('the spaces convert no colours');
    }
    expect([row(device, undefined, 8, [128, 51, 26, 64]), row(page, undefined, 8, [0, 0, 0, 0])]).toStrictEqual([[[95, 153, 172, 7]], [[255, 255, 255, 7]]]);
    expect(row(page, undefined, 8, [128, 51, 26, 64])).not.toStrictEqual([[95, 153, 172, 7]]);
  });

  it('applies a Default space in device mode, and the device conversion to the base of an Indexed space and the alternate of a Separation space', () => {
    // DefaultRGB as CAL_RGB gives 0.3 0.6 0.1 as 95 154 13; the Indexed entry 80 33 1a 40 and the Separation at tint 1 are CMYK.
    const resources =
      '/ColorSpace<</I[/Indexed/DeviceCMYK 0<80331a40>]/M[/Separation/Spot/DeviceCMYK<</FunctionType 2/Domain[0 1]/C0[0 0 0 0]/C1[0.5 0.2 0.1 0.25]/N 1>>]>>';
    expect(deviceFills('/I cs 0 sc 0 0 1 1 re f /M cs 1 sc 0 0 1 1 re f', resources)).toStrictEqual([
      [95, 153, 172],
      [96, 153, 172],
    ]);
    expect(deviceFills('0.3 0.6 0.1 rg 0 0 1 1 re f', `/ColorSpace<</DefaultRGB${CAL_RGB}>>`)).toStrictEqual([[95, 154, 13]]);
  });

  it('keeps the spaces of each mode apart, a colour resolved in either order giving its own mode', () => {
    const resources = '/ColorSpace<</I[/Indexed/DeviceCMYK 0<80331a40>]>>';
    const content = `${C1} k 0 0 1 1 re f /I cs 0 sc 0 0 1 1 re f`;
    const pageFirst = withUses({ pages: [{ content, resources }] }, (uses, colours) =>
      uses.flatMap(use => [shownIn(colours, 'page', use), shownIn(colours, 'device-luminosity', use), shownIn(colours, 'page', use)]),
    );
    const deviceFirst = withUses({ pages: [{ content, resources }] }, (uses, colours) =>
      uses.flatMap(use => [shownIn(colours, 'device-luminosity', use), shownIn(colours, 'page', use), shownIn(colours, 'device-luminosity', use)]),
    );
    const indexedPage = fills('/I cs 0 sc 0 0 1 1 re f', resources)[0];
    expect([pageFirst, deviceFirst]).toStrictEqual([
      [C1_BUILT_IN, [170, 97, 218], C1_BUILT_IN, indexedPage, [95, 153, 172], indexedPage],
      [[170, 97, 218], C1_BUILT_IN, [170, 97, 218], [95, 153, 172], indexedPage, [95, 153, 172]],
    ]);
  });

  it('counts the spaces of both modes against one bound of 256 kept spaces', () => {
    // 128 Lab spaces in each mode fill the 256 kept, so L0 in page mode is still the space kept; 129 in each drop them all.
    expect([turns(128), turns(129)]).toStrictEqual([
      [false, true],
      [false, false],
    ]);
  });

  it('keeps 1,024 colours for the spaces of both modes together and drops them all for one more', () => {
    // 512 colours in page mode and 512 in device mode fill the bound, so page mode's first is still kept, and a 513th in device mode drops every colour.
    expect([firstCharge(512), firstCharge(513)]).toStrictEqual([0, 288]);
  });
});

interface ReadGroup {
  readonly mode: ColourMode;
  readonly colourSpace: string;
  readonly backdrop: Array<number>;
  readonly backdropReading: string;
}

// The group of a luminosity soft mask whose Group dictionary has CS `space` and whose BC is `backdrop`, each written as PDF and left out when undefined, read against the page's resources, with the kinds of the warnings reading it raised.
const readGroup = (
  space: string | undefined,
  backdrop: string | undefined,
  resources = '',
  objects: ReadonlyArray<TestObject> = [],
  catalog = '',
): { readonly group: ReadGroup; readonly warnings: Array<string> } =>
  withUses(
    {
      pages: [{ content: '0 0 1 1 re f', resources }],
      objects: [...objects, { number: 200, body: `<<${space === undefined ? '' : `/CS ${space}`}${backdrop === undefined ? '' : `/BC ${backdrop}`}>>` }],
      catalog,
    },
    (uses, colours, internals) => {
      const holder = objectAt(internals, 200);
      const entries = holder.kind === 'dictionary' ? holder.entries : undefined;
      const group = colours.luminosityGroup(entries?.get(pdfName('CS').bytes), uses[0]?.resources, entries?.get(pdfName('BC').bytes));
      return { group: { ...group, backdrop: rgb(group.backdrop) }, warnings: colours.warnings.map(warning => warning.kind) };
    },
  );

// The group `readGroup` reads.
const groupOf = (space: string | undefined, backdrop: string | undefined, resources = '', objects: ReadonlyArray<TestObject> = [], catalog = ''): ReadGroup =>
  readGroup(space, backdrop, resources, objects, catalog).group;

describe('luminosity groups', () => {
  const p3 = iccStream(100, 3, displayP3Bytes);
  const p3Intent = outputIntents(['GTS_PDFX', 100]);

  it('reads a device group space with no Default space in device mode, its BC converted without the output intent', () => {
    expect([
      groupOf('/DeviceGray', '[0.3]', '', [iccStream(100, 1, grayProfile)], p3Intent),
      groupOf('/DeviceRGB', '[0.3 0.6 0.1]', '', [p3], p3Intent),
      groupOf('/DeviceCMYK', '[0.5 0.2 0.1 0.25]', '', [iccStream(100, 4, fograBytes)], p3Intent),
    ]).toStrictEqual([
      { mode: 'device-luminosity', colourSpace: 'usable', backdrop: [77, 77, 77], backdropReading: 'read' },
      { mode: 'device-luminosity', colourSpace: 'usable', backdrop: [77, 153, 26], backdropReading: 'read' },
      { mode: 'device-luminosity', colourSpace: 'usable', backdrop: [96, 153, 172], backdropReading: 'read' },
    ]);
  });

  it('reads a device group space that a Default space replaces in page mode, and one whose Default cannot be used in device mode', () => {
    expect([
      groupOf('/DeviceRGB', '[0.3 0.6 0.1]', `/ColorSpace<</DefaultRGB${CAL_RGB}>>`),
      groupOf('/DeviceRGB', '[0.3 0.6 0.1]', '/ColorSpace<</DefaultRGB/DeviceGray>>'),
      groupOf('/DeviceRGB', '[0.3 0.6 0.1]', '/ColorSpace<</DefaultRGB/DeviceRGB>>', [p3], p3Intent),
    ]).toStrictEqual([
      { mode: 'page', colourSpace: 'usable', backdrop: [95, 154, 13], backdropReading: 'read' },
      { mode: 'device-luminosity', colourSpace: 'usable', backdrop: [77, 153, 26], backdropReading: 'read' },
      { mode: 'device-luminosity', colourSpace: 'usable', backdrop: [77, 153, 26], backdropReading: 'read' },
    ]);
  });

  it('reads ICCBased, CalGray and CalRGB group spaces in page mode', () => {
    expect([
      groupOf('[/ICCBased 100 0 R]', '[0.3 0.6 0.1]', '', [p3]),
      groupOf('[/CalGray<</WhitePoint[0.9505 1 1.089]/Gamma 2.2>>]', '[0.3]'),
      groupOf(CAL_RGB, '[0.3 0.6 0.1]'),
    ]).toStrictEqual([
      { mode: 'page', colourSpace: 'usable', backdrop: P3_COLOUR, backdropReading: 'read' },
      { mode: 'page', colourSpace: 'usable', backdrop: [75, 75, 75], backdropReading: 'read' },
      { mode: 'page', colourSpace: 'usable', backdrop: [95, 154, 13], backdropReading: 'read' },
    ]);
  });

  it('reads a group with no CS, or one of an excluded family, the wrong kind or no colours, in device mode as DeviceGray, BC its first item', () => {
    const spaces = [
      undefined,
      '/Pattern',
      '[/Indexed/DeviceRGB 0<ff0000>]',
      MAGENTA,
      '[/DeviceN[/A/B]/DeviceRGB<</FunctionType 2/Domain[0 1 0 1]/C0[0 0 0]/C1[1 1 1]/N 1>>]',
      '[/Lab<</WhitePoint[0.9642 1 0.8249]>>]',
      '/Unknown',
      '5',
      '[5]',
      '[/ICCBased 100 0 R]',
    ];
    const read = spaces.map(space => groupOf(space, '[0.7 0.2 0.2]', '', [iccStream(100, 2, grayProfile)]));
    expect(read).toStrictEqual(
      spaces.map(space => ({
        mode: 'device-luminosity',
        colourSpace: space === undefined ? 'absent' : 'unusable',
        backdrop: [179, 179, 179],
        backdropReading: 'read',
      })),
    );
  });

  it('reads a CS that is null as absent', () => {
    expect(groupOf('null', undefined)).toStrictEqual({ mode: 'device-luminosity', colourSpace: 'absent', backdrop: [0, 0, 0], backdropReading: 'absent' });
  });

  it('reads BC only to as many items as the space has components', () => {
    // A name past the components is never read.
    expect(
      [groupOf('/DeviceGray', '[0.7 /X]'), groupOf('/DeviceRGB', '[0.7 0.2 0.3 /X]'), groupOf(undefined, '[0.7 /X]')].map(group => [
        group.backdrop,
        group.backdropReading,
      ]),
    ).toStrictEqual([
      [[179, 179, 179], 'read'],
      [[179, 51, 77], 'read'],
      [[179, 179, 179], 'read'],
    ]);
  });

  it('gives the initial colour of the space for a BC that is absent, and flags one shorter, not an array or holding a non-number', () => {
    // The initial colour of DeviceCMYK is 0 0 0 1, black; all components 0 there would be white.
    expect(
      [
        groupOf('/DeviceCMYK', undefined),
        groupOf('/DeviceGray', undefined),
        groupOf('/DeviceRGB', 'null'),
        groupOf('/DeviceRGB', '[0.7 0.2]'),
        groupOf('/DeviceRGB', '[0.7]'),
        groupOf('/DeviceRGB', '0.7'),
        groupOf('/DeviceRGB', '[0.7 /X 0.2]'),
        groupOf('/DeviceCMYK', '[0 0 0]'),
        groupOf('/DeviceRGB', '999 0 R'),
      ].map(group => [group.backdrop, group.backdropReading]),
    ).toStrictEqual([
      [[0, 0, 0], 'absent'],
      [[0, 0, 0], 'absent'],
      [[0, 0, 0], 'absent'],
      [[0, 0, 0], 'ignored'],
      [[0, 0, 0], 'ignored'],
      [[0, 0, 0], 'ignored'],
      [[0, 0, 0], 'ignored'],
      [[0, 0, 0], 'ignored'],
      [[0, 0, 0], 'absent'],
    ]);
  });

  it('gives a BC that is absent all components 0 for an ICCBased space of 4 components, and 0 0 0 1 for a DeviceCMYK that a Default space replaces', () => {
    // ISO 32000-1:2008, 8.6.5.5 and Table 74. An ICCBased N 4 space whose profile cannot be used converts as the page's DeviceCMYK, through the built-in profile, where 0 0 0 0 is paper white. The DefaultCMYK profile converts 0 0 0 1 to its black and 0 0 0 0 to white; each backdrop is that of the BC written out.
    const fogra = [iccStream(100, 4, fograBytes)];
    const replaced = '/ColorSpace<</DefaultCMYK[/ICCBased 100 0 R]>>';
    const backdrops = [
      groupOf('[/ICCBased 100 0 R]', undefined, '', [{ number: 100, body: streamBody('/N 4', '0000') }]),
      groupOf('[/ICCBased 100 0 R]', undefined, '', fogra),
      groupOf('/DeviceCMYK', undefined, replaced, fogra),
      groupOf('/DeviceCMYK', '[0 0 0 1]', replaced, fogra),
      groupOf('/DeviceCMYK', '[0 0 0 0]', replaced, fogra),
    ].map(group => [group.mode, group.backdropReading, group.backdrop]);
    expect(backdrops).toStrictEqual([
      ['page', 'absent', [255, 255, 255]],
      ['page', 'absent', [255, 255, 255]],
      ['page', 'absent', [32, 30, 31]],
      ['page', 'read', [32, 30, 31]],
      ['page', 'read', [255, 255, 255]],
    ]);
  });

  // ISO 32000-1:2008, 11.5.3, NOTE 3: the device CMYK conversion clamps each component to 0 to 1 before it multiplies by 1 - K, so K = -0.5 is 0 and C = 0.5 gives (0.5, 1, 1), that is 128 for 127.5 and 255 twice; an unclamped K would give 1.5 and a red of 191.
  it('clamps the K of a CMYK BC to 0 before it scales the other components', () => {
    expect(groupOf('/DeviceCMYK', '[0.5 0 0 -0.5]')).toStrictEqual({
      mode: 'device-luminosity',
      colourSpace: 'usable',
      backdrop: [128, 255, 255],
      backdropReading: 'read',
    });
  });

  it('clamps BC components to the ranges of the space', () => {
    expect([groupOf('/DeviceRGB', '[1.5 -0.5 0.3]'), groupOf('/DeviceCMYK', '[-1 2 0 0]')].map(group => group.backdrop)).toStrictEqual([
      [255, 0, 77],
      [255, 0, 255],
    ]);
  });
});

describe('luminosity group errors', () => {
  it('propagates a ParseError from reading CS, and from reading the family of a CS array', () => {
    expect(() => groupOf('300 0 R', '[0.7]', '', [{ number: 300, body: '<</A' }])).toThrow(ParseError);
    expect(() => groupOf('300 0 R', '[0.7]', '', [{ number: 300, body: '<</A' }])).toThrow(expect.objectContaining({ offset: 281 }));
    expect(() => groupOf('[300 0 R]', '[0.7]', '', [{ number: 300, body: '<</A' }])).toThrow(ParseError);
    expect(() => groupOf('[300 0 R]', '[0.7]', '', [{ number: 300, body: '<</A' }])).toThrow(expect.objectContaining({ offset: 281 }));
  });

  it('ignores a BC it cannot read', () => {
    expect(groupOf('/DeviceGray', '300 0 R', '', [{ number: 300, body: '<</A' }])).toStrictEqual({
      mode: 'device-luminosity',
      colourSpace: 'usable',
      backdrop: [0, 0, 0],
      backdropReading: 'ignored',
    });
  });
});

describe('luminosity groups in another mode', () => {
  it('reads a group in its own mode whatever the mode is, and leaves the mode as it was, after a throw too', () => {
    // An ICCBased space of N 4 whose profile cannot be used falls back to DeviceCMYK as the page converts it, through the built-in profile; DefaultRGB nests Pattern spaces 40 deep, past the 32 a space may nest.
    const read = withUses(
      {
        pages: [{ content: '0 0 1 1 re f', resources: '/ColorSpace<</DefaultRGB 100 0 R>>' }],
        objects: [...nested(40), { number: 300, body: streamBody('/N 4', '0000') }, { number: 200, body: `<</A[/ICCBased 300 0 R]/B[${C1}]>>` }],
      },
      (uses, colours, internals) => {
        const holder = objectAt(internals, 200);
        const entries = holder.kind === 'dictionary' ? holder.entries : undefined;
        colours.mode = 'device-luminosity';
        const group = colours.luminosityGroup(entries?.get(pdfName('A').bytes), uses[0]?.resources, entries?.get(pdfName('B').bytes));
        const after = colours.mode;
        // DeviceRGB is resolved in device mode first, where its Default space throws.
        colours.mode = 'page';
        let thrown: unknown;
        try {
          colours.luminosityGroup(pdfName('DeviceRGB'), uses[0]?.resources, undefined);
        } catch (error: unknown) {
          // The class and the reason that tells the failure apart.
          thrown = error instanceof ResourceLimitError ? error.reason : error;
        }
        return { group: { ...group, backdrop: rgb(group.backdrop) }, after, afterThrow: colours.mode, thrown };
      },
    );
    expect(read).toStrictEqual({
      group: { mode: 'page', colourSpace: 'usable', backdrop: C1_BUILT_IN, backdropReading: 'read' },
      after: 'device-luminosity',
      afterThrow: 'page',
      thrown: 'color-space-depth',
    });
  });

  it('raises no warning for an excluded family, and each warning resolving the space raises once, though it is resolved in both modes', () => {
    // DefaultRGB is an ICCBased space whose profile cannot be used and whose Alternate is CAL_RGB: it replaces DeviceRGB by another conversion, so it is resolved in device mode and then in page mode, warning of the profile each time.
    expect([
      readGroup('/Pattern', '[0.7]').warnings,
      readGroup('[/Lab<</WhitePoint[0.9642 1 0.8249]>>]', '[0.7]').warnings,
      readGroup('[/ICCBased 100 0 R]', '[0.7]', '', [iccStream(100, 2, grayProfile)]).warnings,
      readGroup('/DeviceRGB', '[0.3 0.6 0.1]', '/ColorSpace<</DefaultRGB/DeviceGray>>').warnings,
      readGroup('/DeviceRGB', '[0.3 0.6 0.1]', '/ColorSpace<</DefaultRGB[/ICCBased 100 0 R]>>', [
        { number: 100, body: streamBody(`/N 3/Alternate${CAL_RGB}`, '0000') },
      ]),
    ]).toStrictEqual([
      [],
      [],
      ['colour-space-unreadable'],
      ['default-space-unusable'],
      { group: { mode: 'page', colourSpace: 'usable', backdrop: [95, 154, 13], backdropReading: 'read' }, warnings: ['icc-profile-unusable'] },
    ]);
  });
});

describe('bounds scaled by keptStateScaleBytes', () => {
  // At keptStateScaleBytes 524,288, 2^25 / 64, the resolver keeps 262,144 bytes (16 MiB / 64) in at most 4 spaces (256 / 64), and 16 converted colours (1,024 / 64) whose keys hold at most 512 characters (32,768 / 64).
  const small = { keptStateScaleBytes: 524_288 } as const;
  const cap = 262_144;
  // A sampled tint transform counted as its function object, 3,072 bytes, its dictionary with a Filter, FUNCTION_DICTIONARY + 241 bytes, and its samples.
  const tint = 3072 + FUNCTION_DICTIONARY + 241;

  it('keeps a space that counts the scaled bound and refuses one that counts a byte more, naming the scaled bound', () => {
    expect([separationOf(cap - tint, small), separationOf(cap - tint + 1, small)]).toStrictEqual([
      {
        shown: [
          [0, 0, 0],
          [0, 0, 0],
        ],
        warnings: [],
        bytes: 262_144,
      },
      {
        shown: ['unreadable', 'unreadable'],
        warnings: [{ kind: 'colour-space-unreadable', detail: 'the colour space counts more than 262144 bytes', reason: 'color-space-bytes' }],
        bytes: 0,
      },
    ]);
  });

  it('keeps spaces that hold the scaled bound in all and drops them all for one byte more', () => {
    // A and B each hold half the bound, 131,072 bytes, or B one byte more, so that A, painted again, is still kept, or B's extra byte drops A and A, kept again, drops B.
    const half = 131_072;
    const outcome = (second: number) => {
      const { spaces, bytes } = separationTurns(half - tint, second, small);
      return [spaces[2] === spaces[0], bytes];
    };
    expect([outcome(half - tint), outcome(half - tint + 1)]).toStrictEqual([
      [true, 262_144],
      [false, 131_072],
    ]);
  });

  it('drops the kept spaces as soon as they and the space being built count more than the scaled bound, though that space is then refused', () => {
    // A counts half the bound and is kept; B, which counts a byte more than the bound, drops A while it is built, so that nothing is kept once B is refused, where B counting 4,096 bytes less than half keeps A beside it.
    const keptAfter = (second: number): number =>
      paintsOf(
        {
          pages: [
            {
              content: '/A cs 0 sc 0 0 1 1 re f /B cs 0 sc 0 0 1 1 re f',
              resources: '/ColorSpace<</A[/Separation/A/DeviceGray 100 0 R]/B[/Separation/B/DeviceGray 101 0 R]>>',
            },
          ],
          objects: [sharedSampled(100, 131_072 - tint), sharedSampled(101, second)],
        },
        small,
      ).colours.keptBytes;
    expect([keptAfter(cap - tint + 1), keptAfter(131_072 - tint - 4096)]).toStrictEqual([0, 131_072 + 131_072 - 4096]);
  });

  it('counts the profiles a space would keep when it compares the kept bytes with the scaled bound', () => {
    // A holds half the bound and B the rest but for 2,018 or 2,019 bytes; P, an ICCBased space, counts 2,019 bytes with the profile it would keep, which passes the bound by one byte, dropping A and B, or meets it.
    const half = 131_072;
    const kept = (missing: number): number =>
      paintsOf(
        {
          pages: [
            {
              content: '/A cs 0 sc 0 0 1 1 re f /B cs 0 sc 0 0 1 1 re f /P cs 0.3 0.6 0.1 sc 0 0 1 1 re f',
              resources: '/ColorSpace<</A[/Separation/A/DeviceGray 100 0 R]/B[/Separation/B/DeviceGray 101 0 R]/P[/ICCBased 102 0 R]>>',
            },
          ],
          objects: [sampled(100, half - tint), sampled(101, half - missing - tint), iccStream(102, 3, displayP3Bytes)],
        },
        small,
      ).colours.keptBytes;
    expect([kept(2019), kept(2018)]).toStrictEqual([262_144, 2019]);
  });

  it('keeps the scaled count of spaces and drops them all for one more', () => {
    const kept = labTurns(4, small);
    const dropped = labTurns(5, small);
    expect([kept[4] === kept[0], dropped[5] === dropped[0]]).toStrictEqual([true, false]);
  });

  it('counts a refused space among the scaled count of spaces kept, dropping them all first when they are full', () => {
    // A space of 3,052 + 262,144 bytes is refused; after 3 spaces it takes the 4th place, so the next space drops all of them, and after 4 it drops them all first.
    const [under, full] = [keptAroundRefused(3, cap, small), keptAroundRefused(4, cap, small)];
    expect([under.kept, full.kept]).toStrictEqual([
      [3 * under.one, 3 * under.one, under.one],
      [4 * full.one, 0, full.one],
    ]);
  });

  it('keeps the scaled count of converted colours for all its spaces together and drops them all for one more', () => {
    // 8 colours in A and 8 in B fill the 16, so A's first is still kept; a 9th in B drops every colour, and A's first is converted again for the 288 bytes its tint transform charges.
    expect([firstColourCharge(8, 8, small), firstColourCharge(9, 8, small)]).toStrictEqual([0, 288]);
  });

  it('keeps colours whose keys hold the scaled count of characters in all and drops them all for one more', () => {
    // 7 colours whose keys are 64 characters each and an 8th of 64 fill the 512, so the first is still kept; an 8th of 65, its last tint spelled in 8 digits, makes 513 and drops them all, so the first is converted again. Each conversion charges 426 bytes, recorded from the implementation.
    expect([eighth(1_000_000), eighth(10_000_000)].map(key => key.join(' ').length)).toStrictEqual([64, 65]);
    const after = (last: number): Array<number> =>
      chargesOf(deviceN(8, small), [...Array.from({ length: 7 }, (_, index) => spelledTints(index)), eighth(last), spelledTints(0), eighth(last)]);
    expect([after(1_000_000), after(10_000_000)]).toStrictEqual([
      [...Array.from({ length: 8 }, () => 426), 0, 0],
      [...Array.from({ length: 8 }, () => 426), 426, 0],
    ]);
  });

  it('keeps a colour whose key holds the scaled count of characters and converts one whose key holds one more each time', () => {
    // 64 tints, one spelled in 8 digits and 63 in 7, with 63 spaces, are 512 characters; with the first spelled in 9 digits they are 513. Each conversion charges 1,994 bytes, recorded from the implementation.
    const longer = [100_000_000, ...longTints(64).slice(1)];
    expect([longTints(64).join(' '), longer.join(' ')].map(key => key.length)).toStrictEqual([512, 513]);
    const space = deviceN(64, small);
    expect([chargesOf(space, [longTints(64), longTints(64)]), chargesOf(space, [longer, longer])]).toStrictEqual([
      [1994, 0],
      [1994, 1994],
    ]);
  });

  // The colours of two fills in a Separation space whose alternate is a Display P3 ICCBased space, object 102, and whose tint transform, object 101, is a sampled function of 84,436 samples of three outputs, all zeros, with `entry` in its dictionary; the warnings; and what the resolver keeps counted.
  const iccSeparationOf = (entry: string) => {
    const { paints, warnings, colours } = paintsOf(
      {
        pages: [
          {
            content: '/S cs 0 sc 0 0 1 1 re f /S cs 0 sc 0 0 1 1 re f',
            resources: '/ColorSpace<</S[/Separation/S[/ICCBased 102 0 R]101 0 R]>>',
          },
        ],
        objects: [
          zeroStream(101, `/FunctionType 0/Domain[0 1]/Range[0 1 0 1 0 1]/Size[84436]/BitsPerSample 8${entry}`, 3 * 84_436),
          iccStream(102, 3, displayP3Bytes),
        ],
      },
      small,
    );
    return { shown: paints.map(shown), warnings, bytes: colours.keptBytes };
  };

  it('counts the profile a space names when it compares the space alone with the scaled bound', () => {
    // A string of one byte in the tint transform's dictionary makes the space and its profile count 262,144 bytes, the bound, and one of two bytes a byte more, which refuses it, though the space without its profile counts less than the bound.
    expect([iccSeparationOf('/X(a)'), iccSeparationOf('/X(ab)')]).toStrictEqual([
      {
        shown: [
          [0, 0, 0],
          [0, 0, 0],
        ],
        warnings: [],
        bytes: 262_144,
      },
      {
        shown: ['unreadable', 'unreadable'],
        warnings: [{ kind: 'colour-space-unreadable', detail: 'the colour space counts more than 262144 bytes', reason: 'color-space-bytes' }],
        bytes: 0,
      },
    ]);
  });
});

describe('counts of entries the resolver keeps that scale to 0, kept at 1', () => {
  it('keeps one space at keptStateScaleBytes 131,071, where 256 spaces scale to 0, and resolves it again once another is resolved after it', () => {
    // 256 × 131,071 / 2^25 = 0.99, kept at 1; the kept bytes there, 65,535, hold a Lab space.
    const once = labTurns(1, { keptStateScaleBytes: 131_071 });
    const twice = labTurns(2, { keptStateScaleBytes: 131_071 });
    expect([once.length, once[1] === once[0], twice.length, twice[2] === twice[0]]).toStrictEqual([2, true, 3, false]);
  });

  it('keeps one converted colour at keptStateScaleBytes 32,767, where 1,024 colours scale to 0, and converts it again once another is converted after it', () => {
    // 1,024 × 32,767 / 2^25 = 0.99, kept at 1. A's first colour converted again charges nothing while it is the one kept, and the 288 bytes its tint transform charges once B's colour has dropped it.
    expect([firstColourCharge(0, 1, { keptStateScaleBytes: 32_767 }), firstColourCharge(1, 1, { keptStateScaleBytes: 32_767 })]).toStrictEqual([0, 288]);
  });
});

// A DeviceN space, object 5, whose six colorants alternate the names 7 0 R and 8 0 R, over DeviceGray with a calculator tint transform that keeps the first tint. Each name is 1,000 bytes long, past the 127 bytes up to which the parser shares one array among equal names, so that each parse gives bytes of its own, and counts 1,160 bytes, so that what reading the space counts, 7,635 bytes with each name once, passes the 7,093 bytes its parts name; and a document keeping at most 1,024 bytes of parsed objects, each name costing 40 bytes for each of its 1,001 source bytes and 128 more, keeps neither once another object is parsed, so that reading either name parses it again.
const ALTERNATING_NAMES: ReadonlyArray<TestObject> = [
  { number: 5, body: '[/DeviceN[7 0 R 8 0 R 7 0 R 8 0 R 7 0 R 8 0 R]/DeviceGray 9 0 R]' },
  { number: 7, body: `/${'C'.repeat(1000)}` },
  { number: 8, body: `/${'M'.repeat(1000)}` },
  { number: 9, body: streamBody('/FunctionType 4/Domain[0 1 0 1 0 1 0 1 0 1 0 1]/Range[0 1]', '{pop pop pop pop pop}') },
];

// The fill of a page in ALTERNATING_NAMES's space at tints 0.2 to 0 and 1, resolved with the options `options` gives for the document, in a document keeping `parsedObjectCacheBytes` of parsed objects, with the warnings, what the resolver keeps counted and how often each object was parsed while the space was resolved, each parse first given to `parsing`.
const alternatingNamesFill = (
  parsedObjectCacheBytes: number,
  options: (internals: DocumentInternals) => RenderColoursOptions = () => ({}),
  parsing: (objectNumber: number, objects: DocumentInternals['objects']) => void = () => undefined,
) =>
  inOperation(() => {
    const parses = new Map<number, number>();
    let resolving = false;
    let objects: DocumentInternals['objects'] | undefined;
    const document = loadDocument(
      textPdfBytes({ pages: [{ content: '/X cs 0.2 0.4 0.6 0.8 0 1 sc 0 0 1 1 re f', resources: '/ColorSpace<</X 5 0 R>>' }], objects: ALTERNATING_NAMES }),
      {
        parsedObjectCacheBytes,
        beforeRead: read => {
          if (resolving && read.kind === 'object' && objects !== undefined) {
            parses.set(read.objectNumber, (parses.get(read.objectNumber) ?? 0) + 1);
            parsing(read.objectNumber, objects);
          }
        },
      },
    );
    const internals = internalsOf(document);
    if (internals === undefined) {
      throw new Error('the document has no internals');
    }
    objects = internals.objects;
    const colours = new RenderColours(internals, options(internals));
    const paints: Array<Painted> = [];
    interpretPage(internals, 0, {
      paint: event => {
        const [use] = event.colorSpaces;
        if (use !== undefined) {
          resolving = true;
          paints.push({ space: colours.resolve(use.space, event.resources), components: use.components });
          resolving = false;
        }
        return undefined;
      },
    });
    return { shown: paints.map(shown), warnings: colours.warnings, bytes: colours.keptBytes, parses: [parses.get(7), parses.get(8)] };
  });

// alternatingNamesFill at `keptStateScaleBytes`, in a document keeping at most 1,024 bytes of parsed objects and in one keeping 8 MiB, which keeps every object parsed.
const alternatingNamesAt = (keptStateScaleBytes: number) => [
  alternatingNamesFill(1024, () => ({ keptStateScaleBytes })),
  alternatingNamesFill(8 * 1024 * 1024, () => ({ keptStateScaleBytes })),
];

// Options leaving out the colorant Y, whose OmittedColorants records each callback the resolver passes it, which gives the bytes of the colorant names the resolver holds.
const listingNames =
  (lists: Array<() => ReadonlyArray<Uint8Array>>) =>
  (internals: DocumentInternals): RenderColoursOptions => {
    const omitting = new OmittedColorants([latin1Bytes('Y')], internals);
    const omission = omitting.omission.bind(omitting);
    omitting.omission = (family, names, colorants) => {
      lists.push(colorants);
      return omission(family, names, colorants);
    };
    return { omitColorants: omitting };
  };

describe('objects a space reads through a reference', () => {
  it('holds one object for each reference a space reads, however often the document parses it again', () => {
    // A copy the document parsed again holds bytes of its own.
    const lists: Array<() => ReadonlyArray<Uint8Array>> = [];
    const result = alternatingNamesFill(1024, listingNames(lists));
    const held = lists.map(list => {
      const names = list();
      const [first, second] = names;
      return names.map(bytes => (bytes === first ? 'first' : bytes === second ? 'second' : 'another'));
    });
    expect({ ...result, held }).toStrictEqual({
      shown: [[51, 51, 51]],
      warnings: [],
      bytes: 7635,
      parses: [3, 3],
      held: [['first', 'second', 'first', 'second', 'first', 'second']],
    });
  });

  it('keeps such a space at the bytes it counts and refuses it a byte below, whether or not the document parses its objects again', () => {
    // keptStateScaleBytes 2n bounds what a space counts at n bytes (KEPT_SPACE_BYTES, 16 MiB, scaled by keptStateScaleBytes / 32 MiB); the space counts 7,635 bytes, each name once, though the first document parses each name three times and the second once.
    const kept = { shown: [[51, 51, 51]], warnings: [], bytes: 7635 };
    const refused = {
      shown: ['unreadable'],
      warnings: [{ kind: 'colour-space-unreadable', detail: 'the colour space counts more than 7634 bytes', reason: 'color-space-bytes' }],
      bytes: 0,
    };
    expect([alternatingNamesAt(2 * 7635), alternatingNamesAt(2 * 7635 - 1)]).toStrictEqual([
      [
        { ...kept, parses: [3, 3] },
        { ...kept, parses: [1, 1] },
      ],
      [
        { ...refused, parses: [3, 3] },
        { ...refused, parses: [1, 1] },
      ],
    ]);
  });

  it('reads a reference again once an edit made while the space is built changes the object revision', () => {
    // As object 8 is first parsed, an edit sets object 7 to the name Y, so that the colorants read after it name Y where they name 7 0 R, and Y, 161 bytes, counts beside the two names read before it.
    const lists: Array<() => ReadonlyArray<Uint8Array>> = [];
    let edited = false;
    const result = alternatingNamesFill(1024, listingNames(lists), (objectNumber, objects) => {
      if (objectNumber === 8 && !edited) {
        edited = true;
        objects.set(pdfReference(7, 0), pdfName('Y'));
      }
    });
    expect({ ...result, names: lists.map(list => list().map(bytes => latin1Text(bytes))) }).toStrictEqual({
      shown: [[51, 51, 51]],
      warnings: [],
      bytes: 7796,
      parses: [1, 1],
      names: [['C'.repeat(1000), 'M'.repeat(1000), 'Y', 'M'.repeat(1000), 'Y', 'M'.repeat(1000)]],
    });
  });
});

// Data that FlateDecode refuses for its zlib header (RFC 1950, 2.2).
const NOT_DEFLATE = 'not deflate data at all';
const CS0 = "colour space /CS0, which has no object number, in the page's content: ";
const CS1 = "colour space /CS1, which has no object number, in the page's content: ";
const DEFAULT_RGB = "colour space /DefaultRGB, which has no object number, in the page's content: ";
const DEFAULT_GRAY = "colour space /DefaultGray, which has no object number, in the page's content: ";
const INDEXED = 'an Indexed space has no usable base, hival or lookup';
const NO_PROFILE = 'an ICCBased space has no profile stream with N of 1, 3 or 4';
const NO_TINT = 'a Separation space has no usable alternate space or tint transform';
const MISPLACED_9 = 'object 9 is not at its cross-reference offset';
// A type 2 tint transform from one tint to DeviceCMYK magenta.
const TINT = '<</FunctionType 2/Domain[0 1]/C0[0 0 0 0]/C1[0 1 0 0]/N 1>>';
const D65 = '[0.9505 1 1.089]';

// A 10 by 10 page whose content is `content`, under the resources `resources` and the catalog entries `catalog`, with `objects` beside it.
const onePage = (resources: string, content: string, objects: ReadonlyArray<TestObject>, catalog = ''): Array<TestObject> => [
  { number: 1, body: `<</Type/Catalog/Pages 2 0 R${catalog}>>` },
  { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
  { number: 3, body: `<</Type/Page/Parent 2 0 R/MediaBox[0 0 10 10]/Resources<<${resources}>>/Contents 4 0 R>>` },
  { number: 4, body: streamBody('', content) },
  ...objects,
];
// The page's objects loaded under headerValidation on-read with the cross-reference entries of `misplaced` one byte past their objects, so that reading one fails with `xref-entry-offset`.
const misplacedIn =
  (objects: ReadonlyArray<TestObject>, misplaced: ReadonlyArray<number>): (() => LoadedDocument) =>
  () =>
    loadMisplaced([{ xref: 'classic', objects, trailer: '/Root 1 0 R' }], misplaced);
// The page's objects with `packed` in object stream 20, whose data is not the Flate data its Filter names.
const packedIn =
  (objects: ReadonlyArray<TestObject>, packed: ReadonlyArray<TestObject>): (() => LoadedDocument) =>
  () =>
    loadDocument(
      buildPdf([{ xref: 'stream', objects, objectStreams: [{ number: 20, members: packed, dictionary: '/Filter/FlateDecode' }], trailer: '/Root 1 0 R' }])
        .bytes,
    );
const FIT = { size: { kind: 'fit', width: 10, height: 10 } } as const;
// The warnings of the page as the renderer names its colour spaces, with those the content interpreter raises after them.
const warningsIn = (load: () => LoadedDocument): RenderedPage['warnings'] => renderPage(load(), 0, FIT).warnings;
// Fills the page with CS0 at the colour `colour`.
const fillCs0 = (colour: string): string => `/CS0 cs ${colour} sc 0 0 10 10 re f`;
const cs0 = (space: string): string => `/ColorSpace<</CS0${space}>>`;

describe('the reasons of colour warnings', () => {
  it.each([
    [
      'an Indexed lookup that is misplaced',
      misplacedIn(onePage(cs0('[/Indexed/DeviceRGB 1 9 0 R]'), fillCs0('1'), [{ number: 9, body: '<ff000000ff00>' }]), [9]),
      [{ kind: 'colour-space-unreadable', detail: `${CS0}${INDEXED}`, reason: 'xref-entry-offset' }],
    ],
    [
      'an Indexed lookup that does not inflate',
      misplacedIn(onePage(cs0('[/Indexed/DeviceRGB 1 9 0 R]'), fillCs0('1'), [{ number: 9, body: streamBody('/Filter/FlateDecode', NOT_DEFLATE) }]), []),
      [{ kind: 'colour-space-unreadable', detail: `${CS0}${INDEXED}`, reason: 'stream-data' }],
    ],
    [
      'an Indexed lookup through a filter that is not decoded',
      misplacedIn(onePage(cs0('[/Indexed/DeviceRGB 1 9 0 R]'), fillCs0('1'), [{ number: 9, body: streamBody('/Filter/JBIG2Decode', 'xxxxxx') }]), []),
      [{ kind: 'colour-space-unreadable', detail: `${CS0}${INDEXED}`, reason: 'stream-filter' }],
    ],
    [
      'an Indexed hival that is misplaced',
      misplacedIn(onePage(cs0('[/Indexed/DeviceRGB 9 0 R<ff0000>]'), fillCs0('0'), [{ number: 9, body: '0' }]), [9]),
      [{ kind: 'colour-space-unreadable', detail: `${CS0}${INDEXED}`, reason: 'xref-entry-offset' }],
    ],
    [
      'an ICCBased profile stream that is misplaced',
      misplacedIn(onePage(cs0('[/ICCBased 9 0 R]'), fillCs0('1 0 0'), [iccStream(9, 3, fograBytes)]), [9]),
      [
        { kind: 'colour-space-unreadable', detail: `${CS0}${NO_PROFILE}`, reason: 'xref-entry-offset' },
        { kind: 'content-unreadable', detail: `an object cannot be read: ${MISPLACED_9}`, reason: 'xref-entry-offset' },
      ],
    ],
    [
      'an ICCBased profile stream that does not inflate',
      misplacedIn(onePage(cs0('[/ICCBased 9 0 R]'), fillCs0('1 0 0'), [{ number: 9, body: streamBody('/N 3/Filter/FlateDecode', NOT_DEFLATE) }]), []),
      [{ kind: 'icc-profile-unusable', detail: `${CS0}the stream cannot be decoded: invalid zlib header`, reason: 'stream-data' }],
    ],
    [
      'an ICCBased N that is misplaced',
      misplacedIn(
        onePage(cs0('[/ICCBased 9 0 R]'), fillCs0('1 0 0'), [
          { number: 9, body: streamBody('/N 10 0 R', 'x') },
          { number: 10, body: '3' },
        ]),
        [10],
      ),
      [
        { kind: 'colour-space-unreadable', detail: `${CS0}${NO_PROFILE}`, reason: 'xref-entry-offset' },
        { kind: 'content-unreadable', detail: 'an object cannot be read: object 10 is not at its cross-reference offset', reason: 'xref-entry-offset' },
      ],
    ],
    [
      'a Separation tint transform that is misplaced',
      misplacedIn(onePage(cs0('[/Separation/Spot/DeviceCMYK 9 0 R]'), fillCs0('1'), [{ number: 9, body: TINT }]), [9]),
      [{ kind: 'colour-space-unreadable', detail: `${CS0}${NO_TINT}`, reason: 'xref-entry-offset' }],
    ],
    [
      'a Separation tint transform that does not inflate',
      misplacedIn(
        onePage(cs0('[/Separation/Spot/DeviceCMYK 9 0 R]'), fillCs0('1'), [
          { number: 9, body: streamBody('/FunctionType 0/Domain[0 1]/Range[0 1 0 1 0 1 0 1]/Size[2]/BitsPerSample 8/Filter/FlateDecode', NOT_DEFLATE) },
        ]),
        [],
      ),
      [{ kind: 'colour-space-unreadable', detail: `${CS0}${NO_TINT}`, reason: 'stream-data' }],
    ],
    [
      'a Separation alternate space that is misplaced, which the warning of the missing space reports',
      misplacedIn(onePage(cs0(`[/Separation/Spot 9 0 R${TINT}]`), fillCs0('1'), [{ number: 9, body: '/DeviceCMYK' }]), [9]),
      [
        { kind: 'colour-space-unreadable', detail: `${CS0}the colour space is missing`, reason: 'xref-entry-offset' },
        { kind: 'colour-space-unreadable', detail: `${CS0}${NO_TINT}` },
      ],
    ],
    [
      'an alternate space that is misplaced inside a Default space, which the warning of the missing space reports',
      misplacedIn(onePage(`/ColorSpace<</DefaultGray[/Separation/Spot 9 0 R${TINT}]>>`, '0.5 g 0 0 10 10 re f', [{ number: 9, body: '/DeviceCMYK' }]), [9]),
      [
        { kind: 'colour-space-unreadable', detail: `${DEFAULT_GRAY}the colour space is missing`, reason: 'xref-entry-offset' },
        { kind: 'colour-space-unreadable', detail: `${DEFAULT_GRAY}${NO_TINT}` },
        { kind: 'default-space-unusable', detail: `${DEFAULT_GRAY}the Default space for DeviceGray is not a colour space of 1 components` },
      ],
    ],
    [
      'a CalRGB dictionary that is misplaced',
      misplacedIn(onePage(cs0('[/CalRGB 9 0 R]'), fillCs0('1 0 0'), [{ number: 9, body: `<</WhitePoint${D65}>>` }]), [9]),
      [{ kind: 'calibrated-space-unusable', detail: `${CS0}CalRGB has no WhitePoint of three numbers`, reason: 'xref-entry-offset' }],
    ],
    [
      'a CalRGB dictionary in an object stream that does not inflate',
      packedIn(onePage(cs0('[/CalRGB 9 0 R]'), fillCs0('1 0 0'), []), [{ number: 9, body: `<</WhitePoint${D65}>>` }]),
      [{ kind: 'calibrated-space-unusable', detail: `${CS0}CalRGB has no WhitePoint of three numbers`, reason: 'stream-data' }],
    ],
    [
      'a CalRGB WhitePoint that is misplaced',
      misplacedIn(onePage(cs0('[/CalRGB<</WhitePoint 9 0 R>>]'), fillCs0('1 0 0'), [{ number: 9, body: D65 }]), [9]),
      [{ kind: 'calibrated-space-unusable', detail: `${CS0}CalRGB has no WhitePoint of three numbers`, reason: 'xref-entry-offset' }],
    ],
    [
      'a CalGray WhitePoint item that is misplaced',
      misplacedIn(onePage(cs0('[/CalGray<</WhitePoint[0.9505 9 0 R 1.089]>>]'), fillCs0('1'), [{ number: 9, body: '1' }]), [9]),
      [{ kind: 'calibrated-space-unusable', detail: `${CS0}CalGray has no WhitePoint of three numbers`, reason: 'xref-entry-offset' }],
    ],
    [
      'a Lab dictionary that is misplaced',
      misplacedIn(onePage(cs0('[/Lab 9 0 R]'), fillCs0('50 0 0'), [{ number: 9, body: `<</WhitePoint${D65}>>` }]), [9]),
      [
        { kind: 'colour-space-unreadable', detail: `${CS0}a Lab space has no WhitePoint with positive X and Z and Y of 1`, reason: 'xref-entry-offset' },
        { kind: 'content-unreadable', detail: `an object cannot be read: ${MISPLACED_9}`, reason: 'xref-entry-offset' },
      ],
    ],
    [
      'a Lab WhitePoint that is misplaced',
      misplacedIn(onePage(cs0('[/Lab<</WhitePoint 9 0 R>>]'), fillCs0('50 0 0'), [{ number: 9, body: D65 }]), [9]),
      [{ kind: 'colour-space-unreadable', detail: `${CS0}a Lab space has no WhitePoint with positive X and Z and Y of 1`, reason: 'xref-entry-offset' }],
    ],
    [
      'a DefaultRGB profile stream that is misplaced, whose Default space warning has no reason of its own',
      misplacedIn(onePage('/ColorSpace<</DefaultRGB[/ICCBased 9 0 R]>>', '1 0 0 rg 0 0 10 10 re f', [iccStream(9, 3, fograBytes)]), [9]),
      [
        { kind: 'colour-space-unreadable', detail: `${DEFAULT_RGB}${NO_PROFILE}`, reason: 'xref-entry-offset' },
        { kind: 'default-space-unusable', detail: `${DEFAULT_RGB}the Default space for DeviceRGB is not a colour space of 3 components` },
      ],
    ],
    [
      'a DefaultRGB profile stream that does not inflate',
      misplacedIn(
        onePage('/ColorSpace<</DefaultRGB[/ICCBased 9 0 R]>>', '1 0 0 rg 0 0 10 10 re f', [
          { number: 9, body: streamBody('/N 3/Filter/FlateDecode', NOT_DEFLATE) },
        ]),
        [],
      ),
      [{ kind: 'icc-profile-unusable', detail: `${DEFAULT_RGB}the stream cannot be decoded: invalid zlib header`, reason: 'stream-data' }],
    ],
    [
      'an output intent profile that is misplaced',
      misplacedIn(onePage('', `${C1} k 0 0 10 10 re f`, [iccStream(9, 4, fograBytes)], outputIntents(['GTS_PDFX', 9])), [9]),
      [{ kind: 'output-intent-unusable', detail: MISPLACED_9, reason: 'xref-entry-offset' }],
    ],
    [
      'an output intent profile that does not inflate',
      misplacedIn(
        onePage('', `${C1} k 0 0 10 10 re f`, [{ number: 9, body: streamBody('/N 4/Filter/FlateDecode', NOT_DEFLATE) }], outputIntents(['GTS_PDFX', 9])),
        [],
      ),
      [{ kind: 'output-intent-unusable', detail: 'the stream cannot be decoded: invalid zlib header', reason: 'stream-data' }],
    ],
  ])('warns of %s with the reason of the read that failed', (_name, load, warnings) => {
    expect(warningsIn(load)).toStrictEqual(warnings);
  });

  it('gives no reason for an Indexed space whose hival is out of range, which warns with the detail of an unreadable lookup', () => {
    expect(warningsIn(misplacedIn(onePage(cs0('[/Indexed/DeviceRGB 300<ff0000>]'), fillCs0('0'), []), []))).toStrictEqual([
      { kind: 'colour-space-unreadable', detail: `${CS0}${INDEXED}` },
    ]);
  });

  it('gives the reason only to the space whose read failed, of two on one page', () => {
    const resources = '/ColorSpace<</CS0[/Indexed/DeviceRGB 1 9 0 R]/CS1[/Indexed/DeviceRGB 300<ff0000>]>>';
    const content = '/CS0 cs 0 sc 0 0 5 5 re f /CS1 cs 0 sc 5 5 5 5 re f';
    expect(warningsIn(misplacedIn(onePage(resources, content, [{ number: 9, body: '<ff000000ff00>' }]), [9]))).toStrictEqual([
      { kind: 'colour-space-unreadable', detail: `${CS0}${INDEXED}`, reason: 'xref-entry-offset' },
      { kind: 'colour-space-unreadable', detail: `${CS1}${INDEXED}` },
    ]);
  });

  it('lends no reason to an Indexed warning from a misplaced Gamma of its base, which falls back to 1 and draws', () => {
    // ISO 32000-1:2008, 8.6.5.2: Gamma defaults to 1, so a CalGray space whose Gamma cannot be read is drawn.
    const calGray = `[/CalGray<</WhitePoint${D65}/Gamma 9 0 R>>]`;
    const gamma = [{ number: 9, body: '2.2' }];
    expect([
      warningsIn(misplacedIn(onePage(cs0(calGray), fillCs0('1'), gamma), [9])),
      warningsIn(misplacedIn(onePage(cs0(`[/Indexed${calGray} 300<00ff>]`), fillCs0('1'), gamma), [9])),
    ]).toStrictEqual([[], [{ kind: 'colour-space-unreadable', detail: `${CS0}${INDEXED}` }]]);
  });

  it('draws a page whose output intent profile is misplaced as the same page with no output intent', () => {
    // ISO 32000-1:2008, 14.11.5: the profile converts the page's CMYK only where it can be read, and FOGRA28L gives C1 another colour than the built-in profile.
    const content = `${C1} k 0 0 10 10 re f`;
    const pixels = (catalog: string, misplaced: ReadonlyArray<number>): Array<number> =>
      Array.from(renderPage(misplacedIn(onePage('', content, [iccStream(9, 4, fograBytes)], catalog), misplaced)(), 0, FIT).rgba);
    const none = pixels('', []);
    expect([pixels(outputIntents(['GTS_PDFX', 9]), [9]), pixels(outputIntents(['GTS_PDFX', 9]), []).slice(0, 4)]).toStrictEqual([none, [...C1_FOGRA, 255]]);
    expect(none.slice(0, 4)).toStrictEqual([...C1_BUILT_IN, 255]);
  });
});
