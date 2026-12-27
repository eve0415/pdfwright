import type { MaskColour } from './pageDraws.ts';
import type { ImageReads, PageImage } from './pageImages.ts';
import type { Approximation, RefusedConstruct } from './pageItems.ts';
import type { GeometryPaint } from '@pdfwright/core/inspect';

import { TINT_TOLERANCE, convertColour, paintedColour } from './colours.ts';

// The 8-bit sample of a component from 0 to 1, or undefined where it lies further than the tolerance from one of the 256 levels a raster holds.
const sampleOf = (component: number): number | undefined => {
  const level = Math.round(component * 255);
  return Math.abs(component - level / 255) <= TINT_TOLERANCE ? level : undefined;
};

/** The colours the image masks of a page are painted in. */
export class MaskColours {
  private readonly reads: ImageReads;
  // The samples of each colour an image mask is painted in.
  private readonly maskColours = new WeakMap<PageImage, Map<string, Uint8Array>>();

  constructor(reads: ImageReads) {
    this.reads = reads;
  }

  /** The colour of an image mask's paint as constant samples, made once for each mask and colour, with the approximations made in the raster's colour. */
  colourOf(
    paint: GeometryPaint,
    image: PageImage,
    approximations: ReadonlyArray<Approximation>,
  ): { readonly mask: MaskColour | undefined; readonly approximations: ReadonlyArray<Approximation> } | { readonly construct: RefusedConstruct } {
    if (image.colour.kind !== 'mask') {
      return { mask: undefined, approximations };
    }
    const colour = paintedColour(paint);
    if (colour === undefined) {
      return { construct: 'color-unresolved' };
    }
    const converted = convertColour(paint, colour);
    if ('construct' in converted) {
      return converted;
    }
    const { paint: fill } = converted;
    const levels: Array<number> = [];
    for (const component of fill.kind === 'process' ? fill.cmyk : [fill.tint ?? 1]) {
      const level = sampleOf(component);
      if (level === undefined) {
        return { construct: 'image-samples' };
      }
      levels.push(level);
    }
    // A spot at full tint is a raster with no samples, which the writer draws at full tint.
    if (fill.kind === 'spot' && levels[0] === 255) {
      return { mask: { space: 'spot', spot: fill.spot, samples: undefined }, approximations: converted.approximations };
    }
    const samples = this.constantSamples(image, `${fill.kind} ${levels.join(' ')}`, levels);
    return { mask: fill.kind === 'spot' ? { space: 'spot', spot: fill.spot, samples } : { space: 'cmyk', samples }, approximations: converted.approximations };
  }

  // A plane of the image's size repeating `levels`, made once for each image mask and colour.
  private constantSamples(image: PageImage, key: string, levels: ReadonlyArray<number>): Uint8Array {
    let colours = this.maskColours.get(image);
    if (colours === undefined) {
      colours = new Map();
      this.maskColours.set(image, colours);
    }
    let samples = colours.get(key);
    if (samples === undefined) {
      samples = this.reads.allocate(image.width * image.height * levels.length, 'image mask samples');
      for (let at = 0; at < samples.length; at++) {
        samples[at] = levels[at % levels.length] ?? 0;
      }
      colours.set(key, samples);
    }
    return samples;
  }
}
