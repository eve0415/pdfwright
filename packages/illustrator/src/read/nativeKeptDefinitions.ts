import type { DashPattern, Item, SpotColor } from '../model/illustratorDocument.ts';
import type { GradientRead } from './nativeGradients.ts';
import type { LayerState } from './nativeGraphicState.ts';

import { IllustratorParseError } from '../error/illustratorParseError.ts';
import { sameAlternate } from '../model/spotAlternate.ts';
import { pageColorantBytes, spotNameKey } from '../model/spotName.ts';

import { DASH_LENGTH_BYTES } from './nativeHeld.ts';
import { visitPaints } from './visitPaints.ts';

/** The spots and dash patterns retained items paint with and, for a gradient, the stops that every path it fills shares, which are not walked for each path. */
type KeptDefinitions = Set<DashPattern | SpotColor | GradientRead['stops']>;

// Walks the retained items once: returns the definitions they use, and records whether they paint registration and each process swatch with its definition's offset.
const noteKeptPaints = (items: ReadonlyArray<Item<Uint8Array>>, state: LayerState): KeptDefinitions => {
  const { registration, work } = state;
  const kept: KeptDefinitions = new Set();
  visitPaints(items, {
    path: (paint, stroke) => {
      if (paint.kind === 'spot') {
        kept.add(paint.spot);
      } else if (paint.kind === 'gradient') {
        kept.add(paint.gradient.stops);
      } else if (paint.kind === 'registration') {
        registration.painted = true;
      }
      if (stroke?.dash !== undefined) {
        kept.add(stroke.dash);
      }
    },
    raster: color => {
      if (color.space === 'spot') {
        kept.add(color.spot);
      } else if (color.space === 'process') {
        const { offset, bytes } = state.swatches.get(color.swatch) ?? { offset: 0, bytes: 0 };
        work.hold(bytes);
        registration.keptSwatches.set(color.swatch, offset);
      }
    },
  });
  return kept;
};

// Each retained spot name with the bytes of its native literal, which give the page colorant for a name that is not UTF-8, and its alternate.
export type SpotAlternates = Map<string, { readonly bytes: string; readonly alternate: SpotColor['alternate'] }>;

// Checks each spot of the retained items against those of its name retained before it, and records it with its definition's offset. What the layer's lines held is given back but for the definitions retained.
export const checkKeptDefinitions = (items: ReadonlyArray<Item<Uint8Array>>, state: LayerState, spots: SpotAlternates): void => {
  const { registration, work } = state;
  work.release(state.lineBytes);
  state.lineBytes = 0;
  const kept = noteKeptPaints(items, state);
  if (state.spots.size === 0 && state.dashes.size === 0) {
    return;
  }
  const check = (spot: SpotColor, offset: number): void => {
    // Before the page is read, a spot's page colorant bytes are the bytes of its native literal, and the writer holds one name to one set of them.
    const bytes = spotNameKey(pageColorantBytes(spot));
    const earlier = spots.get(spot.name);
    if (earlier === undefined) {
      spots.set(spot.name, { bytes, alternate: spot.alternate });
    } else if (earlier.bytes !== bytes) {
      throw new IllustratorParseError('native spot names have conflicting colorant bytes', offset, 'native-spot-identity');
    } else if (!sameAlternate(earlier.alternate, spot.alternate)) {
      throw new IllustratorParseError('native spot colorant bytes have conflicting definitions', offset, 'native-spot-identity');
    }
    registration.keptSpots.set(spot, offset);
  };
  // An entire group can be discarded after its paints are read. Check only retained paints, in the order their definitions appear.
  for (const { value } of state.dashes.values()) {
    if (kept.has(value)) {
      work.hold(DASH_LENGTH_BYTES * value.array.length);
    }
  }
  for (const [definition, { offset, bytes }] of state.spots) {
    if (!('stops' in definition)) {
      if (kept.has(definition)) {
        work.hold(bytes);
        check(definition, offset);
      }
    } else if (kept.has(definition.stops) && !registration.keptGradients.has(definition)) {
      // Spots found consistent once stay so, since the definitions kept for their names never change.
      registration.keptGradients.add(definition);
      for (const [spot, at] of definition.spotOffsets) {
        check(spot, at);
      }
    }
  }
};
