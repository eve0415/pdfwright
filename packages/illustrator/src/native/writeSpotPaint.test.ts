import type { SpotColor } from '../model/illustratorDocument.ts';

import { expect, it } from 'vitest';

import { createNativeWriter } from './nativeWriter.ts';
import { writeSpotPaint } from './writeSpotPaint.ts';

it('rounds both component sets of an RGB spot to native precision', () => {
  const spot: SpotColor = {
    name: 'Periwinkle 24',
    alternate: {
      space: 'rgb',
      nativeCmyk: [Number.MIN_VALUE, 4.9e-11, 5.1e-11, 1],
      components: [5e-11, Number.MIN_VALUE, 0.7246139857141],
    },
  };
  const writer = createNativeWriter();
  writeSpotPaint(writer, spot, 0.3125, 'fill');
  writeSpotPaint(writer, spot, 1, 'stroke');
  expect(new TextDecoder().decode(writer.finish())).toBe(
    '0 0 0.0000000001 1 0 0 0.7246139857 (Periwinkle 24) 0.6875 1 Xx\r0 0 0.0000000001 1 0 0 0.7246139857 (Periwinkle 24) 0 1 XX\r',
  );
});
