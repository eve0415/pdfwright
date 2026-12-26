import type { CompositeTarget } from '../render/page/pageRender.ts';

import { compositeBand, compositeColours, compositeKnockout } from '../render/composite.ts';

/** A page's RGBA buffer as a compositing target, for tests of code that paints into one. */
export const pageTarget = (rgba: Uint8ClampedArray, width: number, height: number): CompositeTarget => ({
  width,
  height,
  box: { left: 0, top: 0, right: width, bottom: height },
  partialPage: undefined,
  composite: (band, coverage, colour) => {
    compositeBand(rgba, width, band, coverage, colour);
  },
  knockout: (fill, stroke) => {
    compositeKnockout(rgba, width, fill, stroke);
  },
  compositeColours: (band, coverage, colours, alpha) => {
    compositeColours(rgba, width, band, coverage, colours, alpha);
  },
});
