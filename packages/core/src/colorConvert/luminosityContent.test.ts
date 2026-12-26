import { describe, expect, it } from 'vitest';

import { readContent } from '../content/contentOperations.ts';
import { UnsupportedFeatureError } from '../error/unsupportedFeatureError.ts';
import { inOperationOf } from '../testing/inOperation.ts';
import { latin1Bytes, latin1Text } from '../testing/pdfBuilder.ts';
import { readInlineImage } from '../testing/readInlineImage.ts';

import { deviceRgbLuminosity, rewriteDeviceRgbLuminosity as rewriteDeviceRgbLuminosityRaw } from './luminosityContent.ts';
import { grayInlineImage } from './luminosityInline.ts';

const rewriteDeviceRgbLuminosity = inOperationOf((content: string) => latin1Text(rewriteDeviceRgbLuminosityRaw(latin1Bytes(content))));

// ISO 32000-1:2008, 8.9.5.2: a component that Decode maps outside the range of its space takes the nearest value in it, as a renderer also takes one that an operator gives.
describe('the luminosity of components outside 0 to 1', () => {
  it('is that of the nearest colour in the range', () => {
    expect([deviceRgbLuminosity([2, -1, 0.5]), deviceRgbLuminosity([1, 0, 0.5])]).toStrictEqual([0.355, 0.355]);
  });

  it('is what rg, sc and the Decode array of an inline image give', () => {
    const [operation] = readContent(latin1Bytes('BI /W 1 /H 1 /BPC 8 /CS /RGB /D [0 2 0 1 0 1] ID\n\u00FF\0\0\nEI'), 32);
    if (operation?.inlineImage === undefined) {
      throw new Error('source inline image is missing');
    }
    const image = inOperationOf(grayInlineImage)(operation.inlineImage, deviceRgbLuminosity, 1024);
    expect([
      rewriteDeviceRgbLuminosity('2 0 0 rg -1 0 0 RG /DeviceRGB cs 2 -1 0 sc'),
      image === null ? undefined : readInlineImage(image).samples,
    ]).toStrictEqual(['0.3 g 0 G /DeviceGray cs 0.3 g', Uint8Array.of(77)]);
  });
});

describe('the content of a luminosity mask group', () => {
  // ISO 32000-1:2008, 8.6.8, Table 74: cs and CS look RGB and G up in the ColorSpace resources, whose spaces have no conversion to gray here.
  it.each(['/RGB cs 1 0 0 sc', '/G CS 1 SC'])('is refused where %s selects a ColorSpace resource', content => {
    expect(() => rewriteDeviceRgbLuminosity(content)).toThrow(UnsupportedFeatureError);
  });

  it('takes DeviceRGB colours to gray and keeps DeviceGray ones', () => {
    expect(rewriteDeviceRgbLuminosity('/DeviceRGB cs 1 0 0 sc /DeviceGray CS 0.5 SC')).toBe('/DeviceGray cs 0.3 g /DeviceGray CS 0.5 SC');
  });
});
