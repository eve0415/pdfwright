import type { IllustratorDocument, Item, Paint, ProcessSwatch, RasterSamples, SpotColor } from './illustratorDocument.ts';

import { isUint8Array } from '@pdfwright/core/codec';

import { PROCESS_PLATES, swatchNameKey, swatchPlate } from './processSwatch.ts';
import { complementHasInk } from './rasterPlanes.ts';

/** The colours a document paints with, as its native header and palette list them. */
export interface DocumentColors {
  readonly spots: ReadonlyArray<SpotColor>;
  /** The process swatches that rasters tint, in the order of their names' UTF-8 bytes. */
  readonly swatches: ReadonlyArray<ProcessSwatch>;
  readonly process: ReadonlyArray<string>;
  /** Whether a path paints registration, on a visible layer or not, so that the header and the palette list the registration swatch. */
  readonly registration: boolean;
}

const ALL_PLATES = (1 << PROCESS_PLATES.length) - 1;

// The native copy names a spot or swatch by `name` in UTF-8, and lists each kind in the order of those bytes.
const inNameOrder = <T>(named: ReadonlyMap<string, T>): Array<T> =>
  [...named].toSorted(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0)).map(([, value]) => value);

export const documentColors = (document: IllustratorDocument): DocumentColors => {
  const spots = new Map<string, SpotColor>();
  const swatches = new Map<string, ProcessSwatch>();
  const used = new Set<string>();
  let registration = false;
  const paint = (value: Paint, visible: boolean): void => {
    if (value.kind === 'spot') {
      spots.set(swatchNameKey(value.spot.name), value.spot);
    } else if (value.kind === 'registration') {
      registration = true;
      // Registration puts its tint on every plate (ISO 32000-1:2008, 8.6.6.4).
      if (visible && (value.tint ?? 1) > 0) {
        for (const plate of PROCESS_PLATES) {
          used.add(plate);
        }
      }
    } else if (visible) {
      for (const [index, component] of value.cmyk.entries()) {
        if (component > 0) {
          used.add(PROCESS_PLATES[index] ?? '');
        }
      }
    }
  };
  // Sample `index` belongs to plate `index % 4`, and only whether each plate has a nonzero sample is read, so the scan ends once all four have.
  const scanRaster = (samples: RasterSamples): void => {
    if (!isUint8Array(samples)) {
      for (const [index, plate] of PROCESS_PLATES.entries()) {
        if (samples.nonzero[index] === true) {
          used.add(plate);
        }
      }
      return;
    }
    let seen = 0;
    for (const [bit, plate] of PROCESS_PLATES.entries()) {
      if (used.has(plate)) {
        seen |= 1 << bit;
      }
    }
    for (let index = 0; index < samples.length && seen !== ALL_PLATES; index++) {
      if ((samples[index] ?? 0) > 0) {
        seen |= 1 << (index & 3);
      }
    }
    for (const [bit, plate] of PROCESS_PLATES.entries()) {
      if ((seen & (1 << bit)) !== 0) {
        used.add(plate);
      }
    }
  };
  const visit = (items: ReadonlyArray<Item>, visible: boolean): void => {
    for (const item of items) {
      switch (item.kind) {
        case 'path': {
          if (item.fill?.paint.kind === 'gradient') {
            for (const stop of item.fill.paint.gradient.stops) {
              paint(stop.color, visible);
            }
          } else if (item.fill !== undefined) {
            paint(item.fill.paint, visible);
          }
          if (item.stroke !== undefined) {
            paint(item.stroke.paint, visible);
          }
          break;
        }
        case 'raster': {
          if (item.color.space === 'spot') {
            spots.set(swatchNameKey(item.color.spot.name), item.color.spot);
          } else if (item.color.space === 'process') {
            const { swatch, samples, samplesAre } = item.color;
            swatches.set(swatchNameKey(swatch.name), swatch);
            const plate = swatchPlate(swatch.cmyk);
            // Ink amounts put ink where a sample is above 0, and their complements where one is below 255, which a plane does not record, so a plane of complements that is not all 0 is read only for a plate not yet listed: inflated in full once to check the stream, and again up to its first sample below 255.
            if (
              visible &&
              plate !== undefined &&
              !used.has(plate) &&
              (samplesAre === 'complement'
                ? complementHasInk(samples)
                : isUint8Array(samples)
                  ? samples.some(sample => sample > 0)
                  : samples.nonzero[0] === true)
            ) {
              used.add(plate);
            }
          } else if (item.color.space === 'gray') {
            // Files saved by Illustrator 28 to 31 list Black even for a white image.
            if (visible) {
              used.add('Black');
            }
          } else if (visible) {
            scanRaster(item.color.samples);
          }
          break;
        }
        case 'clipGroup':
        case 'group': {
          visit(item.items, visible);
          break;
        }
        default: {
          break;
        }
      }
    }
  };
  for (const layer of document.layers) {
    visit(layer.items, layer.visible !== false);
  }
  return {
    spots: inNameOrder(spots),
    swatches: inNameOrder(swatches),
    process: PROCESS_PLATES.filter(name => used.has(name)),
    registration,
  };
};
