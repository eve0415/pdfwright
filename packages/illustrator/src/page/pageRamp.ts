import type { Coordinate, Gradient, GradientStop, PathItem } from '../model/illustratorDocument.ts';

import { coordinateNumber, writtenNumber } from '../geometry/coordinateNumber.ts';

import { measureItems } from './pageItems.ts';

type Place = readonly [Coordinate, Coordinate];
type Circle = readonly [Coordinate, Coordinate, Coordinate];

/** The ends of a shading and the stops along it, which the page paints a gradient by. */
export type PageRamp = { readonly stops: ReadonlyArray<GradientStop> } & (
  | { readonly kind: 'axial'; readonly start: Place; readonly end: Place }
  | { readonly kind: 'radial'; readonly start: Circle; readonly end: Circle }
);

// core places a stop to the nearest 1/100,000 of a shading.
const place = (stop: GradientStop | undefined): number | undefined => (stop === undefined ? undefined : Math.round(stop.offset * 100_000));

/**
 * The shading of a gradient, between the ends it gives.
 * ISO 32000-1:2008, 7.10.4: of two stops at one end of a shading only the inner one shows, also past that end, so where two stops share an end the shading goes on past the ramp, and the outer colour with it.
 * It is made two or four ramps long, which keeps the ramp's own ends at whole parts of it. A linear gradient goes on past both ends then, since a stop near the other end can come to share it at the smaller scale; the centre of a radial gradient has nothing before it.
 */
export const pageRamp = ({ shape, stops }: Gradient): PageRamp => {
  const last = place(stops.at(-2)) === 100_000;
  if (shape.kind === 'radial') {
    const { center, radius } = shape;
    return {
      kind: 'radial',
      start: [...center, 0],
      end: [...center, last ? coordinateNumber(radius) * 2 : radius],
      stops: last ? stops.map(stop => ({ ...stop, offset: stop.offset / 2 })) : stops,
    };
  }
  const { start, end } = shape;
  if (!last && place(stops[1]) !== 0) {
    return { kind: 'axial', start, end, stops };
  }
  const [x0, y0, x1, y1] = [coordinateNumber(start[0]), coordinateNumber(start[1]), coordinateNumber(end[0]), coordinateNumber(end[1])];
  const [dx, dy] = [x1 - x0, y1 - y0];
  return {
    kind: 'axial',
    start: [x0 - dx, y0 - dy],
    end: [x1 + 2 * dx, y1 + 2 * dy],
    stops: stops.map(stop => ({ ...stop, offset: (1 + stop.offset) / 4 })),
  };
};

/** Whether a path is a line along an axis, or a point, as the page writes it, a clip of which leaves a shading nothing to paint (ISO 32000-1:2008, 8.7.4.2). */
export const clipVanishes = (item: PathItem, fractionDigits: number): boolean => {
  const [, written] = measureItems([item], fractionDigits)[0]?.marks[0] ?? [];
  return written === undefined || written.bounds.minX === written.bounds.maxX || written.bounds.minY === written.bounds.maxY;
};

/** Whether the ends of a gradient are one place as the page writes them, between which a shading paints nothing (ISO 32000-1:2008, 8.7.4.5.3 and 8.7.4.5.4). */
export const rampVanishes = ({ shape }: Gradient, fractionDigits: number): boolean => {
  const written = (value: Coordinate): number => writtenNumber(value, fractionDigits);
  return shape.kind === 'radial'
    ? written(shape.radius) === 0
    : written(shape.start[0]) === written(shape.end[0]) && written(shape.start[1]) === written(shape.end[1]);
};
