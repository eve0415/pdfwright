import { UnsupportedFeatureError } from '@pdfwright/core';

import { clippedMessage } from './nativeMessage.ts';

export const unsupported = (message: string, offset: number): UnsupportedFeatureError =>
  new UnsupportedFeatureError(`${clippedMessage(message)} at native byte ${String(offset)}`);
