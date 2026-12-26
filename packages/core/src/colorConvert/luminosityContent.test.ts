import { describe, expect, it } from 'vitest';

import { UnsupportedFeatureError } from '../error/unsupportedFeatureError.ts';
import { inOperationOf } from '../testing/inOperation.ts';
import { latin1Bytes, latin1Text } from '../testing/pdfBuilder.ts';

import { rewriteDeviceRgbLuminosity as rewriteDeviceRgbLuminosityRaw } from './luminosityContent.ts';

const rewriteDeviceRgbLuminosity = inOperationOf((content: string) => latin1Text(rewriteDeviceRgbLuminosityRaw(latin1Bytes(content))));

describe('the content of a luminosity mask group', () => {
  // ISO 32000-1:2008, 8.6.8, Table 74: cs and CS look RGB and G up in the ColorSpace resources, whose spaces have no conversion to gray here.
  it.each(['/RGB cs 1 0 0 sc', '/G CS 1 SC'])('is refused where %s selects a ColorSpace resource', content => {
    expect(() => rewriteDeviceRgbLuminosity(content)).toThrow(UnsupportedFeatureError);
  });

  it('takes DeviceRGB colours to gray and keeps DeviceGray ones', () => {
    expect(rewriteDeviceRgbLuminosity('/DeviceRGB cs 1 0 0 sc /DeviceGray CS 0.5 SC')).toBe('/DeviceGray cs 0.3 g /DeviceGray CS 0.5 SC');
  });
});
