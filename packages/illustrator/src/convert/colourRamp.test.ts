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
const steep = (t: number): number => t ** 0.1;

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

  it('follows a curve that starts almost upright', () => {
    const stops = rampStops({ at: t => [steep(t)], breaks: [], parts: 8 }, 0, 1) ?? [];
    for (let index = 1; index <= 1000; index++) {
      expect(Math.abs(valueAt(stops, index / 1000) - steep(index / 1000))).toBeLessThanOrEqual(TOLERANCE + 1e-9);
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

  it('finds a jump no break names, and gives a jump at either end the colour of the end itself', () => {
    const hidden = rampStops({ at: t => [t < 0.3 ? 0 : 1], breaks: [], parts: 256 }, 0, 1) ?? [];
    expect(hidden.map(({ components }) => components[0])).toStrictEqual([0, 0, 1, 1]);
    expect(hidden[1]?.offset).toBe(hidden[2]?.offset);
    expect(Math.abs((hidden[1]?.offset ?? 0) - 0.3)).toBeLessThan(1e-5);
    const ends = rampStops({ at: t => [t === 0 || t === 1 ? 1 : 0], breaks: [], parts: 8 }, 0, 1);
    expect(ends?.map(({ offset, components }) => [offset, ...components])).toStrictEqual([
      [0, 1],
      [0, 0],
      [1, 0],
      [1, 1],
    ]);
  });

  it('gives a jump one offset where the function takes the colour before it at the break', () => {
    const stops = rampStops({ at: t => [t <= 0.5 ? 1 : 0], breaks: [0.5], parts: 8 }, 0, 1);
    expect(stops?.map(({ offset, components }) => [offset, ...components])).toStrictEqual([
      [0, 1],
      [0.5, 1],
      [0.5, 0],
      [1, 0],
    ]);
  });

  it('counts breaks named again once', () => {
    const breaks = Array.from({ length: 40_000 }, (_, index) => (index % 100) / 100);
    expect(rampStops({ at: t => [t], breaks, parts: 8 }, 0, 1)).toHaveLength(2);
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
