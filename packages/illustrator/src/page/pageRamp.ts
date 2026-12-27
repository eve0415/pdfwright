import type { XY } from '../geometry/rampExtent.ts';
import type { Coordinate, Gradient, GradientStop } from '../model/illustratorDocument.ts';

import { coordinateNumber, writtenNumber } from '../geometry/coordinateNumber.ts';
import { nativeLinear } from '../syntax/gradientRamp.ts';

/** The ends of a shading and the stops along it, which the page paints a gradient by. */
export type PageRamp = { readonly stops: ReadonlyArray<GradientStop> } & (
  | { readonly kind: 'axial'; readonly start: readonly [Coordinate, Coordinate]; readonly end: readonly [Coordinate, Coordinate] }
  | {
      readonly kind: 'radial';
      readonly start: readonly [Coordinate, Coordinate, Coordinate];
      readonly end: readonly [Coordinate, Coordinate, Coordinate];
    }
);

// core places a stop to the nearest 1/100,000 of a shading.
const place = (stop: GradientStop | undefined): number | undefined => (stop === undefined ? undefined : Math.round(stop.offset * 100_000));

const numbers = ([x, y]: readonly [Coordinate, Coordinate]): XY => [coordinateNumber(x), coordinateNumber(y)];

/**
 * The shading of a gradient, from the ramp the native copy holds, so that a gradient read back is drawn alike.
 * ISO 32000-1:2008, 7.10.4: of two stops at one end of a shading only the inner one shows, also past that end, so where two stops share an end the shading goes on one ramp length past it, and the outer colour with it. The centre of a radial gradient has nothing before it.
 */
export const pageRamp = ({ shape, stops }: Gradient): PageRamp => {
  const before = shape.kind === 'linear' && place(stops[1]) === 0 ? 1 : 0;
  const after = place(stops.at(-2)) === 100_000 ? 1 : 0;
  const total = before + 1 + after;
  const placed = total === 1 ? stops : stops.map(stop => ({ ...stop, offset: (before + stop.offset) / total }));
  if (shape.kind === 'radial') {
    return {
      kind: 'radial',
      start: [...shape.center, 0],
      end: [...shape.center, after === 0 ? shape.radius : coordinateNumber(shape.radius) * total],
      stops: placed,
    };
  }
  const native = nativeLinear(shape.start, shape.end);
  if (total === 1) {
    return { kind: 'axial', start: native.start, end: native.end, stops };
  }
  const [x0, y0] = numbers(native.start);
  const [x1, y1] = numbers(native.end);
  const [dx, dy] = [x1 - x0, y1 - y0];
  return { kind: 'axial', start: [x0 - before * dx, y0 - before * dy], end: [x1 + after * dx, y1 + after * dy], stops: placed };
};

/** Whether the ends of a shading are one place as the page writes them, which paints nothing (ISO 32000-1:2008, 8.7.4.5.3 and 8.7.4.5.4). */
export const rampVanishes = ({ start, end }: PageRamp, fractionDigits: number): boolean => {
  const written = (value: Coordinate | undefined): number | undefined => (value === undefined ? undefined : writtenNumber(value, fractionDigits));
  return start.every((value, index) => written(value) === written(end[index]));
};
