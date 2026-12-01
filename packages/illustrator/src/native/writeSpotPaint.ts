import type { SpotColor } from '../model/illustratorDocument.ts';
import type { NativeWriter } from './nativeWriter.ts';

import { spotNameBytes } from '../model/spotName.ts';

import { formatNativeNumber } from './formatNativeNumber.ts';

/** Writes a native spot component without rounding or using exponent notation. */
export const formatSpotComponent = (component: number): string => {
  const [mantissa = '', exponent] = String(component).split('e-');
  return exponent === undefined ? mantissa : `0.${'0'.repeat(Number(exponent) - 1)}${mantissa.replace('.', '')}`;
};

/** Writes a spot fill, stroke or full-tint palette swatch. */
export const writeSpotPaint = (writer: NativeWriter, spot: SpotColor, tint: number, channel: 'fill' | 'stroke'): void => {
  const { alternate } = spot;
  const name = { literalBytes: spotNameBytes(spot) };
  const inverseTint = formatNativeNumber(1 - tint);
  if (alternate.space === 'rgb') {
    writer.line(
      ...alternate.nativeCmyk.map(formatSpotComponent),
      ...alternate.components.map(formatSpotComponent),
      name,
      inverseTint,
      '1',
      channel === 'fill' ? 'Xx' : 'XX',
    );
  } else {
    writer.line(...alternate.components.map(component => formatNativeNumber(component)), name, inverseTint, channel === 'fill' ? 'x' : 'X');
  }
};
