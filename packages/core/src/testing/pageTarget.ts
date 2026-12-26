import type { CompositeTarget } from '../render/page/pageRender.ts';

import { compositeBand, compositeColours, compositeKnockout } from '../render/composite.ts';

/** A page's RGBA buffer as a compositing target, for tests of code that paints into one. */
export const pageTarget = (rgba: Uint8ClampedArray, width: number, height: number): CompositeTarget => {
  const raster = { rgba, box: { left: 0, top: 0, right: width, bottom: height } };
  return {
    width,
    height,
    box: raster.box,
    partialPage: undefined,
    composite: (band, coverage, colour) => {
      compositeBand(raster, band, coverage, colour);
    },
    knockout: (fill, stroke) => {
      compositeKnockout(raster, fill, stroke);
    },
    compositeColours: (band, coverage, colours, alpha) => {
      compositeColours(raster, band, coverage, colours, alpha);
    },
  };
};
