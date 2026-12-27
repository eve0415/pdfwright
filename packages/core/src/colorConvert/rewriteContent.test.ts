import type { ColorSource } from '../color/createColorTransform.ts';
import type { RewriteColorOptions } from './rewriteContent.ts';

import { describe, expect, it } from 'vitest';

import displayP3Bytes from '../../../../tests/fixtures/icc/DisplayP3-v4.icc?icc-bytes';
import destinationBytes from '../../../../tests/fixtures/icc/fogra28l.icc?icc-bytes';
import sourceBytes from '../../../../tests/fixtures/icc/sRGB.icm?icc-bytes';
import { createColorTransform } from '../color/createColorTransform.ts';
import { readContent } from '../content/contentOperations.ts';
import { loadDocument } from '../document/loadDocument.ts';
import { deflateZlib } from '../flate/deflate.ts';
import { inflateZlib } from '../flate/inflate.ts';
import { parseIccProfile } from '../icc/iccProfile.ts';
import { heldContiguousBytes } from '../object/streamBytes.ts';
import { inOperationOf } from '../testing/inOperation.ts';
import { buildPdf, latin1Bytes, latin1Text, streamBody } from '../testing/pdfBuilder.ts';
import { readInlineImage } from '../testing/readInlineImage.ts';
import { seededBytes } from '../testing/seededBytes.ts';

import { encodeAscii85 } from './inlineAscii85.ts';
import { rewriteContentColors as rewriteContentColorsRaw } from './rewriteContent.ts';

const rewriteContentColors = inOperationOf(rewriteContentColorsRaw);

const source = parseIccProfile(sourceBytes);
const destination = parseIccProfile(destinationBytes);

// What `content` becomes on a page whose resources hold the entries `resources`, where object 5 is the ICC profile stream of Display P3, object 6 an image mask and object 7 a gray image.
const rewrite = (content: string, resources = '', options: Omit<RewriteColorOptions, 'sourceRgbProfile' | 'outputProfile'> = {}) => {
  const document = loadDocument(
    buildPdf([
      {
        xref: 'classic',
        trailer: '/Root 1 0 R',
        objects: [
          { number: 1, body: '<</Type/Catalog/Pages 2 0 R>>' },
          { number: 2, body: '<</Type/Pages/Kids[3 0 R]/Count 1>>' },
          { number: 3, body: `<</Type/Page/Parent 2 0 R/MediaBox[0 0 100 100]/Contents 4 0 R/Resources<<${resources}>>>>` },
          { number: 4, body: streamBody('', '') },
          { number: 5, body: streamBody('/N 3', latin1Text(displayP3Bytes)) },
          { number: 6, body: streamBody('/Type/XObject/Subtype/Image/Width 8/Height 1/ImageMask true/BitsPerComponent 1', '\u000F') },
          { number: 7, body: streamBody('/Type/XObject/Subtype/Image/Width 8/Height 1/ColorSpace/DeviceGray/BitsPerComponent 1', '\u000F') },
        ],
      },
    ]).bytes,
  );
  return rewriteContentColors(document, latin1Bytes(content), {
    resources: document.page(0).resources(),
    options: { sourceRgbProfile: source, outputProfile: destination, ...options },
    overprintNames: { off: 'PWOPM0', on: 'PWOPM1' },
  });
};

const convertedRow = (samples: Uint8Array, from: ColorSource): Uint8Array => {
  const { convertRow8, inputChannels } = createColorTransform(from, destination, { intent: 'relativeColorimetric', blackPointCompensation: true });
  const pixels = samples.length / inputChannels;
  const output = new Uint8Array(pixels * 4);
  convertRow8(samples, output, pixels);
  return output;
};
const rgbRow = (rgb: Uint8Array): Uint8Array => convertedRow(rgb, { kind: 'icc', profile: source });

// A 32 by 32 image converts to exactly 4,096 bytes of CMYK samples; its first 940 pixels are noise from the seed and the rest are black, which sets how far the samples compress.
const noisyImage = (seed: number): Uint8Array => {
  const pixels = new Uint8Array(32 * 32 * 3);
  pixels.set(seededBytes(940 * 3, seed));
  return pixels;
};

describe('inline image conversion', () => {
  it('writes a converted inline image whose zlib data holds white space, EI and white space so that it reads back whole', () => {
    // These pixels convert to samples whose zlib data holds that run, which ends filtered inline data early when written as raw bytes (inlineImageData.ts).
    const pixels = Uint8Array.of(18, 128, 192, 0, 0, 64, 0, 0, 57, 0, 0, 0);
    expect(latin1Text(deflateZlib(rgbRow(pixels)))).toMatch(/[\0\t\n\f\r ]EI[\0\t\n\f\r ]/u);
    const result = rewrite(`BI /W 4 /H 1 /BPC 8 /CS /RGB ID\n${latin1Text(pixels)}\nEI`);
    expect(readInlineImage(result.bytes)).toStrictEqual({ operators: ['BI'], warnings: [], samples: rgbRow(pixels) });
  });

  // 8.9.7 asks for no white space before EI, and the second image has some before its own.
  it.each([
    ['RunLengthDecode', 'RL', '\u0002\u0012\u0080\u00C0\u0080'],
    ['FlateDecode', 'Fl', latin1Text(deflateZlib(Uint8Array.of(18, 128, 192)))],
  ])('converts the operators between an inline %s image that EI follows directly and a later image', (_, filter, data) => {
    const result = rewrite(`BI /W 1 /H 1 /BPC 8 /CS /RGB /F /${filter} ID ${data}EI 1 0 0 rg 0 0 9 9 re f BI /W 1 /H 1 /BPC 8 /CS /G ID A\nEI`);
    expect([...readContent(result.bytes, 32)].map(({ operator }) => operator)).toStrictEqual(['BI', 'k', 're', 'f', 'BI']);
    expect(readInlineImage(result.bytes).samples).toStrictEqual(rgbRow(Uint8Array.of(18, 128, 192)));
  });

  // 8.9.6.2: an image mask is painted with the nonstroking colour; of a key written twice, the last value holds.
  it.each([
    ['ImageMask true and then false', '/IM true /ImageMask false', []],
    ['ImageMask false and then true', '/ImageMask false /IM true', ['P']],
  ])('counts a pattern as painted by an inline image with %s accordingly', (_, masks, patterns) => {
    const result = rewrite(`/Pattern cs /P scn BI ${masks} /W 8 /H 1 /BPC 1 /CS /G ID A\nEI`);
    expect(result.patternUses.map(name => latin1Text(name))).toStrictEqual(patterns);
  });

  it('keeps a converted inline image inline when it writes 4,096 bytes between ID and EI', () => {
    const pixels = noisyImage(15);
    const result = rewrite(`BI /W 32 /H 32 /BPC 8 /CS /RGB ID\n${latin1Text(pixels)}\nEI`);
    expect(result.newInlineImages).toStrictEqual([]);
    expect([...readContent(result.bytes, 32)][0]?.inlineImage?.data).toHaveLength(4096);
    expect(readInlineImage(result.bytes)).toStrictEqual({ operators: ['BI'], warnings: [], samples: rgbRow(pixels) });
  });

  it('moves a converted inline image to an XObject when it would write 4,097 bytes between ID and EI', () => {
    const pixels = noisyImage(5);
    const result = rewrite(`BI /W 32 /H 32 /BPC 8 /CS /RGB ID\n${latin1Text(pixels)}\nEI`);
    expect(latin1Text(result.bytes)).toBe('/PWIM0 Do');
    expect(result.newInlineImages.map(image => [image.name, image.width, image.height, image.bits])).toStrictEqual([['PWIM0', 32, 32, 8]]);
    const data = heldContiguousBytes(result.newInlineImages[0]?.data ?? new Uint8Array());
    expect(encodeAscii85(data)).toHaveLength(4097);
    expect(inflateZlib(data).data).toStrictEqual(rgbRow(pixels));
  });

  it.each(['/BPC 1 /IM true', '/ImageMask true'])('leaves an image mask with %s as it is and converts the colour it paints with', mask => {
    const image = `BI /W 8 /H 1 ${mask} ID \u000F EI`;
    const text = latin1Text(rewrite(`1 0 0 rg ${image}`).bytes);
    expect(text).toMatch(/^(?:[\d.]+ ){4}k BI /u);
    expect(text.slice(text.indexOf('BI '))).toBe(image);
  });
});

// ISO 32000-1:2008, 8.6.7: in overprint mode 1 a zero DeviceCMYK component leaves the ink below, and converted red has one, while the RGB red had none.
describe('image masks under overprint mode 1', () => {
  const resources = '/ExtGState<</On<</OP true/op true/OPM 1>>/Stroke<</OP true/op false/OPM 1>>>>/XObject<</Mask 6 0 R/Image 7 0 R>>';
  const inlineMask = 'BI /W 8 /H 1 /IM true ID \u000F EI';
  const red = latin1Text(rewrite('1 0 0 rg').bytes);

  // 8.9.6.2: an image mask paints with the nonstroking colour, and any other image with colours of its own.
  it.each([
    { paint: '/Mask Do', state: 'On', bracketed: true },
    { paint: inlineMask, state: 'On', bracketed: true },
    { paint: '0 0 10 10 re f', state: 'On', bracketed: true },
    { paint: '/Image Do', state: 'On', bracketed: false },
    { paint: '/Missing Do', state: 'On', bracketed: false },
    { paint: '/Mask Do', state: 'Stroke', bracketed: false },
    { paint: inlineMask, state: 'Stroke', bracketed: false },
  ])('brackets $paint after the state $state with overprint mode 0: $bracketed', ({ paint, state, bracketed }) => {
    const result = rewrite(`/${state} gs 1 0 0 rg ${paint} 0 g`, resources);
    expect([latin1Text(result.bytes), result.overprintAdjustments]).toStrictEqual([
      `/${state} gs ${red} ${bracketed ? `/PWOPM0 gs\n${paint}\n/PWOPM1 gs` : paint} 0 g`,
      bracketed ? 1 : 0,
    ]);
  });

  it.each(['/Mask Do', inlineMask])('refuses %s when overprintMode is refuse', paint => {
    expect(() => rewrite(`/On gs 1 0 0 rg ${paint}`, resources, { overprintMode: 'refuse' })).toThrow(
      expect.objectContaining({ name: 'ValidationError', reason: 'overprint-mode-change' }),
    );
  });
});

// ISO 32000-1:2008, 8.9.7: an inline image can name a colour space of the ColorSpace resources.
describe('inline images in a colour space of the resources', () => {
  const WHITE_POINT = '/WhitePoint[0.9505 1 1.089]';
  const whitePoint = { x: 0.9505, y: 1, z: 1.089 };
  const CAL_RGB = `[/CalRGB<<${WHITE_POINT}/Gamma[1.8 2 2.2]>>]`;
  const CAL_GRAY = `[/CalGray<<${WHITE_POINT}/Gamma 1.8>>]`;
  const calRgb = { kind: 'calRGB', whitePoint, gamma: [1.8, 2, 2.2], matrix: [1, 0, 0, 0, 1, 0, 0, 0, 1] } as const satisfies ColorSource;
  const calGray = { kind: 'calGray', whitePoint, gamma: 1.8 } as const satisfies ColorSource;
  const samples = Uint8Array.of(200, 40, 90, 16, 128, 240);
  const inline = (width: number, entries = ''): string => `BI /W ${String(width)} /H 1 /BPC 8 /CS /C1${entries} ID\n${latin1Text(samples)}\nEI`;

  it.each([
    { space: '/DeviceRGB', width: 2, from: { kind: 'icc', profile: source } },
    { space: '/C2/C2/DeviceRGB', width: 2, from: { kind: 'icc', profile: source } },
    { space: `/DeviceRGB/DefaultRGB${CAL_RGB}`, width: 2, from: calRgb },
    { space: '[/ICCBased 5 0 R]', width: 2, from: { kind: 'icc', profile: parseIccProfile(displayP3Bytes) } },
    { space: CAL_RGB, width: 2, from: calRgb },
    { space: CAL_GRAY, width: 6, from: calGray },
  ] as const)('converts the samples when the space is $space', ({ space, width, from }) => {
    const result = rewrite(inline(width), `/ColorSpace<</C1${space}>>`);
    expect(result.inlineImages).toBe(1);
    expect(readInlineImage(result.bytes)).toStrictEqual({ operators: ['BI'], warnings: [], samples: convertedRow(samples, from) });
  });

  it('maps gray samples through a Decode array of one component', () => {
    const inverted = samples.map(value => 255 - value);
    const result = rewrite(inline(6, ' /D [1 0]'), `/ColorSpace<</C1${CAL_GRAY}>>`);
    expect(readInlineImage(result.bytes).samples).toStrictEqual(convertedRow(inverted, calGray));
  });

  it.each([
    { space: '/DeviceGray', options: {} },
    { space: '/DeviceCMYK', options: {} },
    { space: CAL_GRAY, options: { iccGray: 'keep' } },
    { space: '[/Indexed/DeviceRGB 1<000000FFFFFF>]', options: {} },
  ] as const)('leaves the image as it is when the space is $space with options $options', ({ space, options }) => {
    const content = inline(6);
    const result = rewrite(content, `/ColorSpace<</C1${space}>>`, options);
    expect([latin1Text(result.bytes), result.inlineImages]).toStrictEqual([content, 0]);
  });

  it('refuses a name the resources lack', () => {
    expect(() => rewrite(inline(2))).toThrow(expect.objectContaining({ name: 'ValidationError', reason: 'color-space' }));
  });

  // The names, and the profile kept with each, of the image XObjects that a JPEG in the space moves to; the data is not read.
  const keptJpeg = (space: string): ReadonlyArray<unknown> =>
    rewrite(inline(2, ' /F /DCT'), `/ColorSpace<</C1${space}>>`).newInlineImages.map(image => [image.name, image.keptProfile]);

  it('moves a kept JPEG to an image XObject tagged with the ICC profile of its space, and leaves one that a calibrated space tags', () => {
    expect([keptJpeg('/DeviceRGB'), keptJpeg('[/ICCBased 5 0 R]'), keptJpeg(CAL_RGB), keptJpeg(CAL_GRAY)]).toStrictEqual([
      [['PWIM0', sourceBytes]],
      [['PWIM0', displayP3Bytes]],
      [],
      [],
    ]);
  });

  it.each([
    [CAL_RGB, 'refuse'],
    [CAL_GRAY, 'transcode'],
  ] as const)('refuses a JPEG in %s when compressedRgbImages is %s', (space, compressedRgbImages) => {
    expect(() => rewrite(inline(2, ' /F /DCT'), `/ColorSpace<</C1${space}>>`, { compressedRgbImages })).toThrow(
      expect.objectContaining({ name: 'UnsupportedFeatureError', reason: 'compressed-rgb-image' }),
    );
  });
});
