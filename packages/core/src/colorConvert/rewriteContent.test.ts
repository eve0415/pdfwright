import type { ColorSource } from '../color/createColorTransform.ts';
import type { LoadedDocument } from '../document/loadDocument.ts';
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
import { PdfDictionaryEntries } from '../object/pdfDictionaryEntries.ts';
import { pdfDictionary, pdfName, pdfReference } from '../object/pdfObject.ts';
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

// A document of one page whose resources hold the entries `resources`, where object 5 is the ICC profile stream of Display P3, object 6 an image mask and object 7 a gray image.
const pageWith = (resources: string): LoadedDocument =>
  loadDocument(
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

// What `content` becomes on the page of `pageWith`.
const rewrite = (content: string, resources = '', options: Omit<RewriteColorOptions, 'sourceRgbProfile' | 'outputProfile'> = {}) => {
  const document = pageWith(resources);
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

  it.each([
    { entry: ' /I true', written: ' /I true' },
    { entry: ' /Interpolate true', written: ' /I true' },
    { entry: ' /I false', written: '' },
  ])('writes$written for$entry in a converted inline image', ({ entry, written }) => {
    const [image, plain] = [entry, ''].map(given => latin1Text(rewrite(`BI /W 1 /H 1 /BPC 8 /CS /RGB${given} ID abc EI`).bytes));
    expect(image).toBe(plain?.replace('/CS /CMYK', `/CS /CMYK${written}`));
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

// ISO 32000-1:2008, 8.6.5.8: the rendering intent is that in force when an object is painted.
describe('the rendering intent that content is painted with', () => {
  const RESOURCES = '/ExtGState<</Abs<</RI/AbsoluteColorimetric>>/On<</OP true/op true/OPM 1>>>>/ColorSpace<</CS[/ICCBased 5 0 R]>>';
  const text = (content: string, options = {}): string => latin1Text(rewrite(content, RESOURCES, options).bytes);
  const absolute = (color: string): string => text(`/AbsoluteColorimetric ri ${color}`).slice('/AbsoluteColorimetric ri '.length);
  const path = '0 0 10 10 re B';
  const FILL = '1 0 0 rg';
  const STROKE = '/CS CS .2 .4 .6 SC';

  it.each([
    { name: 'ri', change: '/AbsoluteColorimetric ri' },
    { name: 'the RI of a graphics state', change: '/Abs gs' },
  ])('converts colours set before it again after $name', ({ change }) => {
    expect(absolute(FILL)).not.toBe(text(FILL));
    const stroke = absolute(STROKE).replace('/DeviceCMYK CS ', '');
    expect(text(`${FILL} ${STROKE} ${change} ${path}`)).toBe(`${text(FILL)} ${text(STROKE)} ${change}\n${absolute(FILL)}\n${stroke} ${path}`);
  });

  it('converts the lookup of an inline image with the one in force', () => {
    const image = 'BI /W 1 /H 1 /BPC 8 /CS [/Indexed/DeviceRGB 0<E6E6FF>] ID \u0000 EI';
    const converted = text(image, { intent: 'absoluteColorimetric' });
    expect(converted).not.toBe(text(image));
    expect(text(`/AbsoluteColorimetric ri ${image}`)).toBe(`/AbsoluteColorimetric ri ${converted}`);
  });

  // ISO 32000-1:2008, 8.9.5, Table 89: the Intent entry of an image "shall override" the rendering intent of the graphics state.
  it.each([
    { space: 'DeviceRGB', cs: '/RGB', data: '\u00E6\u00E6\u00FF' },
    { space: 'an Indexed space', cs: '[/Indexed/DeviceRGB 0<E6E6FF>]', data: '\0' },
  ])('converts an inline image in $space with its own, unless one is chosen', ({ cs, data }) => {
    const image = (intent: string): string => `BI /W 1 /H 1 /BPC 8 /CS ${cs}${intent} ID\n${data}\nEI`;
    const own = image(' /Intent /AbsoluteColorimetric');
    const bare = (content: string, options = {}): string => text(content, options).replace(' /Intent /AbsoluteColorimetric', '');
    const absolutely = text(image(''), { intent: 'absoluteColorimetric' });
    const relatively = text(image(''));
    expect(absolutely).not.toBe(relatively);
    expect([bare(own), bare(own, { intent: 'relativeColorimetric' })]).toStrictEqual([absolutely, relatively]);
  });

  it('keeps the colour and the intent that Q restores', () => {
    const changed = `/AbsoluteColorimetric ri\n${absolute(FILL)} ${path} Q`;
    expect(text(`${FILL} q /AbsoluteColorimetric ri ${path} Q /RelativeColorimetric ri ${path}`)).toBe(
      `${text(FILL)} q ${changed} /RelativeColorimetric ri ${path}`,
    );
  });

  it.each([
    { name: 'exact black', color: '0 0 0 rg', options: {} },
    { name: 'a DeviceCMYK colour set after a converted one', color: `${FILL} 0 1 0 0 k`, options: {} },
    { name: 'a colour converted with a chosen intent', color: FILL, options: { intent: 'perceptual' } },
    { name: 'a colour converted with the intent selected again', color: `${FILL} /RelativeColorimetric ri`, options: {}, change: '/RelativeColorimetric ri' },
  ])('leaves $name as it is', ({ color, options, change = '/AbsoluteColorimetric ri' }) => {
    expect(text(`${color} ${change} ${path}`, options)).toBe(`${text(color, options)} ${change} ${path}`);
  });

  it('takes the zero components that overprint mode 1 goes by from the colour converted last', () => {
    // This teal has a zero component under the absolute intent alone.
    const color = '0 .7 .8 rg';
    expect([text(color), absolute(color)]).toStrictEqual([expect.not.stringMatching(/(?:^| )0 /u), expect.stringMatching(/(?:^| )0 /u)]);
    expect(text(`/On gs ${color} /AbsoluteColorimetric ri 0 0 1 1 re f`)).toBe(
      `/On gs ${text(color)} /AbsoluteColorimetric ri\n${absolute(color)} /PWOPM0 gs\n0 0 1 1 re f\n/PWOPM1 gs`,
    );
  });
});

// ISO 32000-1:2008, 8.6.7: overprint mode 1 leaves the ink below a component written as 0.
describe('paths under overprint mode 1', () => {
  const resources = '/ExtGState<</On<</OP true/op true/OPM 1>>>>';

  it('brackets a colour with a component that converts to less than half of the last digit written, which the content holds as 0', () => {
    const result = rewrite('/On gs 0 0.675 0.975 rg 0 0 10 10 re f', resources);
    expect(latin1Text(result.bytes)).toMatch(/^\/On gs 0\.68001 0\.18777 0 0\.0001 k \/PWOPM0 gs\n0 0 10 10 re f\n\/PWOPM1 gs$/u);
  });

  // Table 58: OPM holds for a whole operator. The converted red needs mode 0, and mode 0 would paint the plates that the zeros of a DeviceCMYK colour leave.
  it.each([
    { name: 'a DeviceCMYK stroke', content: '1 0 0 rg 0 0 0 1 K', paint: '0 0 10 10 re B' },
    { name: 'a DeviceCMYK fill under text', content: '0 0 0 1 k 1 0 0 RG 2 Tr', paint: '(a) Tj' },
    { name: 'the initial colour of a DeviceCMYK space', content: '1 0 0 rg /DeviceCMYK CS', paint: '0 0 10 10 re b*' },
    { name: 'components in a DeviceCMYK space of the resources', content: '1 0 0 rg /C CS .1 0 .1 .1 SC', paint: '0 0 10 10 re b' },
    { name: 'an uncoloured pattern given in DeviceCMYK', content: '1 0 0 rg /P CS .1 .1 .1 0 /T SCN', paint: '0 0 10 10 re B*' },
  ])('refuses one operator that overprints converted red and $name', ({ content, paint }) => {
    const spaces = `${resources}/ColorSpace<</C/DeviceCMYK/P[/Pattern/DeviceCMYK]>>`;
    expect(() => rewrite(`/On gs ${content} ${paint}`, spaces)).toThrow(expect.objectContaining({ name: 'ValidationError', reason: 'overprint-mode-change' }));
  });

  it.each([
    { name: 'a DeviceCMYK stroke without a zero component', state: 'On', content: '.1 .1 .1 1 K', paint: 'B', bracketed: true },
    { name: 'a DeviceCMYK stroke that is not overprinted', state: 'Fill', content: '0 0 0 1 K', paint: 'B', bracketed: true },
    { name: 'a DeviceCMYK stroke that the operator does not paint', state: 'On', content: '0 0 0 1 K', paint: 'f', bracketed: true },
    { name: 'a DeviceGray stroke set after a DeviceCMYK one', state: 'On', content: '0 0 0 1 K 0 G', paint: 'B', bracketed: true },
    { name: 'a converted fill that is not overprinted', state: 'Stroke', content: '0 0 0 1 K', paint: 'B', bracketed: false },
  ])('brackets converted red painted beside $name with overprint mode 0: $bracketed', ({ state, content, paint, bracketed }) => {
    const states = '/ExtGState<</On<</OP true/op true/OPM 1>>/Fill<</OP false/op true/OPM 1>>/Stroke<</OP true/op false/OPM 1>>>>';
    const red = latin1Text(rewrite('1 0 0 rg').bytes);
    const path = `0 0 10 10 re ${paint}`;
    expect(latin1Text(rewrite(`/${state} gs 1 0 0 rg ${content} ${path}`, states).bytes)).toBe(
      `/${state} gs ${red} ${content} ${bracketed ? `/PWOPM0 gs\n${path}\n/PWOPM1 gs` : path}`,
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
    rewrite(inline(2, ' /F /DCT'), `/ColorSpace<</C1${space}>>`).newInlineImages.map(image => [image.name, image.keptProfile?.bytes]);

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

const WIDE_RGB = '[/ICCBased 5 0 R]';
const selected = (name: string, resources: string): string => latin1Text(rewrite(`/${name} cs 0 1 0 sc /${name} CS 0 1 0 SC`, resources).bytes);

// ISO 32000-1:2008, 8.6.8, Table 74: cs and CS take a device space or Pattern by name and look any other name up in the ColorSpace resources; 8.9.7, Table 94: the names G, RGB and CMYK abbreviate a device space only in an inline image.
describe('ColorSpace resources named like the abbreviation of a device space', () => {
  it.each(['RGB', 'G', 'CMYK', 'Lab', 'I'])('are what cs and CS select by /%s', name => {
    expect(selected(name, `/ColorSpace<</${name} ${WIDE_RGB}>>`)).toBe(selected('C1', `/ColorSpace<</C1 ${WIDE_RGB}>>`));
  });

  it('are not what an inline image selects by /RGB', () => {
    const image = `BI /W 2 /H 2 /BPC 8 /CS /RGB ID\n${latin1Text(Uint8Array.of(18, 128, 192, 255, 0, 64, 0, 200, 57, 240, 90, 10))}\nEI`;
    expect(latin1Text(rewrite(image, `/ColorSpace<</RGB ${WIDE_RGB}>>`).bytes)).toBe(latin1Text(rewrite(image).bytes));
  });

  it.each([
    { name: 'RGB', family: 'DeviceRGB', operands: '0 1 0' },
    { name: 'G', family: 'DeviceGray', operands: '0.5' },
    { name: 'CMYK', family: 'DeviceCMYK', operands: '0 1 0 0' },
  ])('leave /$name a spelling of $family where there is none', ({ name, family, operands }) => {
    const options = { deviceGray: 'promote-to-cmyk' } as const;
    const [short, full] = [name, family].map(space =>
      latin1Text(rewrite(`/${space} cs ${operands} sc`, '', options).bytes).replace(`/${name} `, `/${family} `),
    );
    expect(short).toBe(full);
  });
});

// The names the images of `content` take beside a category that holds `held`, and how often the content asks for that category.
const named = (content: string, held: ReadonlyArray<string>): { readonly names: ReadonlyArray<string>; readonly lookups: number } => {
  const category = pdfReference(9, 0);
  let lookups = 0;
  const { newInlineImages } = rewriteContentColors(pageWith(''), latin1Bytes(content), {
    resources: new PdfDictionaryEntries([[pdfName('XObject').bytes, category]]),
    options: { sourceRgbProfile: source, outputProfile: destination },
    lookUp: value => {
      if (value !== category) {
        return value;
      }
      lookups++;
      return pdfDictionary(new PdfDictionaryEntries(held.map(name => [pdfName(name).bytes, pdfReference(6, 0)] as const)));
    },
  });
  return { names: newInlineImages.map(image => image.name), lookups };
};

describe('the names of the image XObjects that inline images move to', () => {
  const small = 'BI /W 1 /H 1 /BPC 8 /CS /RGB ID\nabc\nEI';
  const jpeg = 'BI /W 1 /H 1 /BPC 8 /CS /RGB /F /DCT ID\nabc\nEI';
  it('are not looked for by images that stay inline', () => {
    expect(named(`${small} ${small} ${small}`, ['PWIM0', 'PWIM1'])).toStrictEqual({ names: [], lookups: 0 });
  });

  // The index starts at the number of images converted before, those that stay inline included, and passes over the names held; a name written another way is no index.
  it('skip those the category holds, which is read once for all the images of a content', () => {
    expect(named([small, jpeg, jpeg, small, jpeg].join(' '), ['PWIM1', 'PWIM02', 'PWIM4', 'PWIM5'])).toStrictEqual({
      names: ['PWIM2', 'PWIM3', 'PWIM6'],
      lookups: 1,
    });
  });
});
