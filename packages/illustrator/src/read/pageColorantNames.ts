import type { Fill, GradientPaint, GradientStopColor, IllustratorDocument, Item, Paint, SpotColor } from '../model/illustratorDocument.ts';

import { decodeSpotName, pageColorantBytes, spotNameKey } from '../model/spotName.ts';

const encoder = new TextEncoder();

// Illustrator on a Japanese system writes a page colorant name in Shift_JIS while the native copy holds it in UTF-8; a runtime without the decoder pairs no such name.
// One decoder serves every colorant of a call, made at the first colorant and remembered as missing when the runtime has none; a fatal decoder starts afresh on each decode, so a colorant that is not Shift_JIS leaves no state for the next.
const shiftJisDecoder = (): ((bytes: Uint8Array) => string | undefined) => {
  let decoder: TextDecoder | null | undefined;
  return bytes => {
    if (decoder === undefined) {
      try {
        decoder = new TextDecoder('shift_jis', { fatal: true, ignoreBOM: false });
      } catch {
        decoder = null;
      }
    }
    if (decoder === null) {
      return undefined;
    }
    try {
      return decoder.decode(bytes);
    } catch {
      return undefined;
    }
  };
};

// A name of printable ASCII has one spelling in UTF-8, Shift_JIS and the lossy UTF-8 decoding alike, so only another name can be spelled otherwise on the page.
const spelledOnlyInAscii = (name: string): boolean => /^[\u0020-\u007e]*$/u.test(name);

type Stops = GradientPaint['gradient']['stops'];

// Many paths can share the stops of one gradient, so `walked` keeps the stops already read.
const spotsOf = (items: ReadonlyArray<Item<Uint8Array>>, found: Map<string, SpotColor>, walked: Set<Stops>): void => {
  const paint = (value: Paint | GradientPaint | undefined): void => {
    if (value?.kind === 'spot') {
      found.set(value.spot.name, value.spot);
    } else if (value?.kind === 'gradient' && !walked.has(value.gradient.stops)) {
      walked.add(value.gradient.stops);
      for (const stop of value.gradient.stops) {
        paint(stop.color);
      }
    }
  };
  for (const item of items) {
    if (item.kind === 'path') {
      paint(item.fill?.paint);
      paint(item.stroke?.paint);
    } else if (item.kind === 'raster') {
      if (item.color.space === 'spot') {
        found.set(item.color.spot.name, item.color.spot);
      }
    } else {
      spotsOf(item.items, found, walked);
    }
  }
};

// `rewritten` keeps the stops already given their bytes, so that the paths that shared a gradient's stops still share them.
const withBytes = (items: ReadonlyArray<Item<Uint8Array>>, pairs: ReadonlyMap<string, Uint8Array>, rewritten: Map<Stops, Stops>): Array<Item<Uint8Array>> => {
  const spot = (value: SpotColor): SpotColor => {
    const nameBytes = pairs.get(value.name);
    return nameBytes === undefined ? value : { ...value, nameBytes };
  };
  const paint = (value: Paint): Paint => (value.kind === 'spot' ? { ...value, spot: spot(value.spot) } : value);
  const stopColor = (value: GradientStopColor): GradientStopColor => (value.kind === 'spot' ? { ...value, spot: spot(value.spot) } : value);
  const fill = (value: Fill): Fill => {
    if (value.paint.kind !== 'gradient') {
      return { ...value, paint: paint(value.paint) };
    }
    const { gradient } = value.paint;
    let stops = rewritten.get(gradient.stops);
    if (stops === undefined) {
      stops = gradient.stops.map(stop => ({ ...stop, color: stopColor(stop.color) }));
      rewritten.set(gradient.stops, stops);
    }
    return { ...value, paint: { ...value.paint, gradient: { ...gradient, stops } } };
  };
  return items.map((item): Item<Uint8Array> => {
    if (item.kind === 'path') {
      return {
        ...item,
        ...(item.fill === undefined ? null : { fill: fill(item.fill) }),
        ...(item.stroke === undefined ? null : { stroke: { ...item.stroke, paint: paint(item.stroke.paint) } }),
      };
    }
    if (item.kind === 'raster') {
      return item.color.space === 'spot' ? { ...item, color: { ...item.color, spot: spot(item.color.spot) } } : item;
    }
    return { ...item, items: withBytes(item.items, pairs, rewritten) };
  });
};

/**
 * Gives each spot whose native name is not printable ASCII the page colorant that spells it, when the page does not hold the name in UTF-8: the one page colorant that no other spot names whose bytes decode to the name as Shift_JIS, or as UTF-8 with invalid sequences, C0 controls and U+007F replaced by U+FFFD. A spot with no such colorant, or with several, keeps no `nameBytes`.
 */
export const withPageColorantBytes = (
  document: IllustratorDocument<Uint8Array>,
  pageSpotColorants: () => ReadonlyArray<Uint8Array>,
): IllustratorDocument<Uint8Array> => {
  const spots = new Map<string, SpotColor>();
  const walked = new Set<Stops>();
  for (const layer of document.layers) {
    spotsOf(layer.items, spots, walked);
  }
  const wanted = [...spots.values()].filter(spot => spot.nameBytes === undefined && !spelledOnlyInAscii(spot.name));
  if (wanted.length === 0) {
    return document;
  }
  const page = pageSpotColorants();
  const onPage = new Set(page.map(spotNameKey));
  const taken = new Set([...spots.values()].map(spot => spotNameKey(pageColorantBytes(spot))));
  const decodeShiftJis = shiftJisDecoder();
  // Each colorant that no spot names is decoded once by each rule and listed once under each name it gives, so a spot's candidates are read without another pass over the page.
  const candidatesOf = new Map<string, Array<Uint8Array>>();
  for (const bytes of page) {
    if (taken.has(spotNameKey(bytes))) {
      continue;
    }
    const shiftJis = decodeShiftJis(bytes);
    const { name } = decodeSpotName(bytes);
    for (const decoded of shiftJis === undefined || shiftJis === name ? [name] : [shiftJis, name]) {
      const listed = candidatesOf.get(decoded);
      if (listed === undefined) {
        candidatesOf.set(decoded, [bytes]);
      } else {
        listed.push(bytes);
      }
    }
  }
  const claims = new Map<string, Array<string>>();
  for (const spot of wanted) {
    if (onPage.has(spotNameKey(encoder.encode(spot.name)))) {
      continue;
    }
    const candidates = candidatesOf.get(spot.name) ?? [];
    const [only] = candidates;
    if (only !== undefined && candidates.length === 1) {
      const key = spotNameKey(only);
      claims.set(key, [...(claims.get(key) ?? []), spot.name]);
    }
  }
  const pairs = new Map<string, Uint8Array>();
  for (const bytes of page) {
    const [name, ...others] = claims.get(spotNameKey(bytes)) ?? [];
    if (name !== undefined && others.length === 0) {
      pairs.set(name, bytes);
    }
  }
  if (pairs.size === 0) {
    return document;
  }
  const rewritten = new Map<Stops, Stops>();
  return { ...document, layers: document.layers.map(layer => ({ ...layer, items: withBytes(layer.items, pairs, rewritten) })) };
};
