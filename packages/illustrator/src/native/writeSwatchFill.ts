import type { ProcessSwatch } from '../model/illustratorDocument.ts';
import type { NativeWriter } from './nativeWriter.ts';

import { formatNativeNumber } from '../syntax/formatNativeNumber.ts';

/** Writes the fill paint of a named process swatch at full tint, `c m y k (name) 0 0 Xk`, as files saved by Illustrator at compatibility 17 do before a raster that tints the swatch and in their palette. */
export const writeSwatchFill = (writer: NativeWriter, { name, cmyk }: ProcessSwatch): void => {
  writer.line(...cmyk.map(component => formatNativeNumber(component)), { utf8: name }, '0 0 Xk');
};
