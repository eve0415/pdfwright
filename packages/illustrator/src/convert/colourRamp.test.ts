import type { RampPoint } from './colourRamp.ts';

import { describe, expect, it } from 'vitest';

import { rampStops } from './colourRamp.ts';

const TOLERANCE = 1 / 1024;

// The first component at an offset of stops between which it runs evenly.
const valueAt = (stops: ReadonlyArray<RampPoint>, offset: number): number => {
  const next = stops.findIndex(stop => stop.offset > offset);
  const [from, to] = [stops[next === -1 ? stops.length - 1 : Math.max(0, next - 1)], stops[next === -1 ? stops.length - 1 : next]];
  const [low = 0, high = 0] = [from?.components[0], to?.components[0]];
  const length = (to?.offset ?? 0) - (from?.offset ?? 0);
  return length === 0 ? low : low + ((high - low) * (offset - (from?.offset ?? 0))) / length;
};

const curve = (t: number): number => t * t * t;

describe('rampStops', () => {
  it('gives an even run two stops, over the part of t the shading shows', () => {
    expect(rampStops({ at: t => [t, 1 - t], breaks: [0, 1], parts: 64 }, 0.25, 0.75)).toStrictEqual([
      { offset: 0, components: [0.25, 0.75] },
      { offset: 1, components: [0.75, 0.25] },
    ]);
  });

  it('keeps every colour of a curve within a quarter of an 8-bit level', () => {
    const stops = rampStops({ at: t => [curve(t)], breaks: [], parts: 64 }, 0, 1) ?? [];
    expect(stops.length).toBeLessThan(40);
    for (let index = 0; index <= 64; index++) {
      expect(Math.abs(valueAt(stops, index / 64) - curve(index / 64))).toBeLessThanOrEqual(TOLERANCE + 1e-12);
    }
  });

  it('gives a jump two stops at its break, and a bend one', () => {
    const jump = rampStops({ at: t => [t < 0.5 ? 0 : 1], breaks: [0.5], parts: 64 }, 0, 1);
    expect(jump?.map(({ offset, components }) => [offset, ...components])).toStrictEqual([
      [0, 0],
      [0.5, 0],
      [0.5, 1],
      [1, 1],
    ]);
    const bend = rampStops({ at: t => [t < 0.5 ? t : 0.5], breaks: [0.5], parts: 64 }, 0, 1);
    expect(bend?.map(({ offset }) => Math.round(offset * 1000))).toStrictEqual([0, 500, 1000]);
  });

  it('gives none for colours that take more than 256 stops or 65,536 evaluations', () => {
    expect(rampStops({ at: t => [Math.floor(t * 256) % 2], breaks: [], parts: 256 }, 0, 1)).toBeUndefined();
    let evaluations = 0;
    const breaks = Array.from({ length: 1100 }, (_, index) => index / 1100);
    const counted = (): ReadonlyArray<number> => {
      evaluations++;
      return [0];
    };
    expect(rampStops({ at: counted, breaks, parts: 64 }, 0, 1)).toBeUndefined();
    expect(evaluations).toBe(0);
  });
});
