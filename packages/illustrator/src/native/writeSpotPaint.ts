import type { SpotColor } from '../model/illustratorDocument.ts';
import type { NativeWriter } from './nativeWriter.ts';

import { spotNameBytes } from '../model/spotName.ts';

import { formatNativeNumber } from './formatNativeNumber.ts';

/** Writes a spot fill, stroke or full-tint palette swatch. */
export const writeSpotPaint = (writer: NativeWriter, spot: SpotColor, tint: number, channel: 'fill' | 'stroke'): void => {
  const { alternate } = spot;
  const components = alternate.components.map(formatNativeNumber);
  const name = { literalBytes: spotNameBytes(spot) };
  const inverseTint = formatNativeNumber(1 - tint);
  if (alternate.space === 'rgb') {
    writer.line(...alternate.nativeCmyk.map(formatNativeNumber), ...components, name, inverseTint, '1', channel === 'fill' ? 'Xx' : 'XX');
  } else {
    writer.line(...components, name, inverseTint, channel === 'fill' ? 'x' : 'X');
  }
};
