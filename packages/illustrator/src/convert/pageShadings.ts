import type { GradientStop, SpotColor } from '../model/illustratorDocument.ts';
import type { RampPoint } from './colourRamp.ts';
import type { ImageReads } from './pageImages.ts';
import type { Approximation, RefusedConstruct } from './pageItems.ts';
import type { LoadedDocument, ReadonlyPdfDictionary, ReadonlyPdfDirectObject } from '@pdfwright/core';
import type { PaintShading } from '@pdfwright/core/inspect';

import { ParseError, UnsupportedFeatureError, pdfName } from '@pdfwright/core';

import { rampStops } from './colourRamp.ts';
import { deviceCmyk } from './colours.ts';
import { modelOf, numbersOf, plainFamily, referenceKey, resolve } from './pageImages.ts';

/** An axial shading, or a radial one, in its own space, with its colours as the stops of a gradient along it (ISO 32000-1:2008, 8.7.4.5.3 and 8.7.4.5.4). */
export interface PageShading {
  readonly coords:
    | { readonly kind: 'axial'; readonly start: readonly [number, number]; readonly end: readonly [number, number] }
    | { readonly kind: 'radial'; readonly start: readonly [number, number, number]; readonly end: readonly [number, number, number] };
  /** Whether the colours go on past the start and the end. */
  readonly extend: readonly [boolean, boolean];
  /** Whether a colour shows where the shading paints nothing, which no gradient holds. */
  readonly background: boolean;
  /** The shading's BBox, its corners in order. */
  readonly box: readonly [x0: number, y0: number, x1: number, y1: number] | undefined;
  readonly stops: ReadonlyArray<GradientStop>;
  /** The spot of the stops, undefined for process colours. */
  readonly spot: SpotColor | undefined;
  readonly approximations: ReadonlyArray<Approximation>;
}

export type ShadingRefusal = Extract<RefusedConstruct, 'shading' | 'color-space' | 'spot-name' | 'default-color-space'>;

const key = (name: string): Uint8Array => pdfName(name).bytes;
const SHADING_TYPE = key('ShadingType');
const COLOR_SPACE = key('ColorSpace');
const COORDS = key('Coords');
const DOMAIN = key('Domain');
const EXTEND = key('Extend');
const FUNCTION = key('Function');
const BACKGROUND = key('Background');
const BBOX = key('BBox');

const unit = (component: number): number => Math.min(1, Math.max(0, component));

interface StopColours {
  readonly components: number;
  readonly stop: (point: RampPoint) => GradientStop;
  readonly spot?: SpotColor;
  /** The approximations made in stops from the lowest tint to the highest. */
  readonly approximations: (tints: ReadonlyArray<number>) => ReadonlyArray<Approximation>;
}

// Stops in a device family `deviceCmyk` maps, component by component, so that an even run of one colour is an even run of the other.
const processStop =
  (family: 'DeviceCMYK' | 'DeviceGray') =>
  ({ offset, components }: RampPoint): GradientStop => ({
    offset,
    color: {
      kind: 'process',
      cmyk: deviceCmyk(
        family,
        components.map(component => unit(component)),
      ) ?? [0, 0, 0, 0],
    },
  });

// How a shading's ColorSpace gives the colours of stops.
const stopColours = (document: LoadedDocument, reads: ImageReads, entry: ReadonlyPdfDirectObject | undefined): StopColours | 'color-space' | 'spot-name' => {
  if (plainFamily(document, resolve(document, entry)) === 'DeviceGray') {
    return { components: 1, stop: processStop('DeviceGray'), approximations: () => [] };
  }
  const model = modelOf(document, reads, entry);
  if (typeof model === 'string') {
    return model === 'spot-name' ? model : 'color-space';
  }
  // ISO 32000-1:2008, 8.7.4.3, Table 78: the ColorSpace of a shading with a Function is not Indexed.
  if (model.kind === 'indexed') {
    return 'color-space';
  }
  if (model.kind === 'cmyk') {
    return {
      components: 4,
      stop: processStop('DeviceCMYK'),
      approximations: () => (model.icc ? ['icc-profile-dropped'] : []),
    };
  }
  const { spot, transform } = model;
  return {
    components: 1,
    spot,
    stop: ({ offset, components: [tint = 0] }) => ({ offset, color: { kind: 'spot', spot, tint: unit(tint) } }),
    approximations: tints => {
      // Every tint between two stops is shown, so each 8-bit level the stops span is judged beside the stops' own tints.
      const levels = tints.map(tint => Math.round(unit(tint) * 255));
      const [low, high] = [Math.min(...levels), Math.max(...levels)];
      return tints.every(tint => transform.linearAtTint(reads, unit(tint))) &&
        Array.from({ length: high - low + 1 }, (_, index) => low + index).every(level => transform.linearAt(reads, level))
        ? []
        : ['tint-transform-linearized'];
    },
  };
};

const coordsOf = (type: number | undefined, coords: ReadonlyArray<number>): PageShading['coords'] | undefined => {
  const [a = 0, b = 0, c = 0, d = 0, e = 0, f = 0] = coords;
  if (type === 2 && coords.length === 4) {
    return { kind: 'axial', start: [a, b], end: [c, d] };
  }
  return type === 3 && coords.length === 6 && c >= 0 && f >= 0 ? { kind: 'radial', start: [a, b, c], end: [d, e, f] } : undefined;
};

const readShading = (document: LoadedDocument, reads: ImageReads, dictionary: ReadonlyPdfDictionary, pattern: boolean): PageShading | ShadingRefusal => {
  const numbers = (name: Uint8Array): ReadonlyArray<number> | undefined => numbersOf(document, dictionary.get(name));
  const type = resolve(document, dictionary.get(SHADING_TYPE));
  const coords = coordsOf(type?.kind === 'integer' ? type.value : undefined, numbers(COORDS) ?? []);
  const entry = dictionary.get(FUNCTION);
  const [start = 0, end = 1] = numbers(DOMAIN) ?? [];
  if (coords === undefined || entry === undefined || start === end) {
    return 'shading';
  }
  const flags = resolve(document, dictionary.get(EXTEND));
  const [first, last] = flags?.kind === 'array' ? flags.items.map(item => resolve(document, item)) : [];
  const extend = [first?.kind === 'boolean' && first.value, last?.kind === 'boolean' && last.value] as const;
  const colours = stopColours(document, reads, dictionary.get(COLOR_SPACE));
  if (typeof colours === 'string') {
    return colours;
  }
  const ramp = reads.shadingFunction(entry, colours.components);
  // Table 80: a component outside the range of the colour space is the nearest within it, which bends the ramp there.
  const points = ramp === undefined ? undefined : rampStops({ ...ramp, at: t => ramp.at(t).map(component => unit(component)) }, start, end);
  if (points === undefined) {
    return 'shading';
  }
  const [x0, y0, x1, y1] = numbers(BBOX) ?? [];
  return {
    coords,
    extend,
    // ISO 32000-1:2008, 8.7.4.3, Table 78: sh leaves the Background out.
    background: pattern && resolve(document, dictionary.get(BACKGROUND)) !== undefined,
    box:
      x0 === undefined || y0 === undefined || x1 === undefined || y1 === undefined
        ? undefined
        : [Math.min(x0, x1), Math.min(y0, y1), Math.max(x0, x1), Math.max(y0, y1)],
    stops: points.map(point => colours.stop(point)),
    spot: colours.spot,
    approximations: colours.approximations(points.map(({ components: [tint = 0] }) => tint)),
  };
};

/** The shadings of a page's paints, each read once however many paints show it. */
export class PageShadings {
  private readonly document: LoadedDocument;
  private readonly reads: ImageReads;
  // By the object number and generation of a shading, and by the walk's one copy of a direct one, for a pattern and for `sh`.
  private readonly indirect = new Map<string, PageShading | ShadingRefusal>();
  private readonly direct = new WeakMap<object, PageShading | ShadingRefusal>();

  constructor(document: LoadedDocument, reads: ImageReads) {
    this.document = document;
    this.reads = reads;
  }

  /** The shading as a gradient, or the construct that refuses it. */
  read({ shading, pattern, composited, substitute }: PaintShading): PageShading | ShadingRefusal {
    // ISO 32000-1:2008, 11.6.7: the pattern would be a group of its own inside the paint, which renderers leave out.
    if (composited) {
      return 'shading';
    }
    // ISO 32000-1:2008, 8.6.5.6: a Default space replaces the device space of a shading as it does an image's. Four ICCBased components are held as they are, while a Separation's alternate replaced so is no device space the model holds.
    if (substitute === 'unknown') {
      return 'default-color-space';
    }
    const read = shading.kind === 'reference' ? this.shared(`${referenceKey(shading)} ${String(pattern)}`, shading, pattern) : this.own(shading, pattern);
    if (typeof read === 'string' || substitute === undefined) {
      return read;
    }
    return substitute.family === 'ICCBased' && substitute.components === 4 && read.spot === undefined
      ? { ...read, approximations: ['icc-profile-dropped'] }
      : 'color-space';
  }

  private shared(name: string, shading: ReadonlyPdfDirectObject, pattern: boolean): PageShading | ShadingRefusal {
    let known = this.indirect.get(name);
    if (known === undefined) {
      known = this.parse(shading, pattern);
      this.indirect.set(name, known);
    }
    return known;
  }

  private own(shading: ReadonlyPdfDirectObject, pattern: boolean): PageShading | ShadingRefusal {
    let known = this.direct.get(shading);
    if (known === undefined) {
      known = this.parse(shading, pattern);
      this.direct.set(shading, known);
    }
    return known;
  }

  private parse(shading: ReadonlyPdfDirectObject, pattern: boolean): PageShading | ShadingRefusal {
    try {
      const object = resolve(this.document, shading);
      return object?.kind === 'dictionary' ? readShading(this.document, this.reads, object.entries, pattern) : 'shading';
    } catch (error: unknown) {
      if (error instanceof ParseError || error instanceof UnsupportedFeatureError) {
        return 'shading';
      }
      throw error;
    }
  }
}
